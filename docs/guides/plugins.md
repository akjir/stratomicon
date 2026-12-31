# Stratomicon Plugin Development and Tile App Shell Guide

This practical guide walks through Stratomicon's **Tile App Shell** from a plugin's viewpoint: how plugins are isolated, how they interact with Shell abstractions and `context.ui`, how to build **single-window** and **multi-window** Tile Window plugins with opt-in drawers, how to author `.nom` block handlers and zero-code declarative views, and how to package `.nomp` archives.

For a complete visual map of every capability a plugin can use and how each runtime delivers it, see the [Plugin Capabilities and Delivery Guide](plugin-capabilities-overview.md). For a non-expert visual tour of workspaces, BSP tiling, flat DOM projection, and mobile layouts, see the [Tile Shell Visual Architecture Guide](tile-shell-architecture.md). For an exact function-by-function specification of every `context.*`, `shell.*`, `windowShell.*`, `context.ui.*`, handler, event, and `plugin-bridge/1` contract, see the [Shell and Plugin API Reference](shell-and-plugin-api-reference.md). Normative contracts live in the authoritative specifications:

- [UI Framework](../specs/strat-ui-framework-spec.md) (3-region Tile Shell, flat BSP projection, `WindowShell`, `context.shell`, shortcuts, `version: 2` session state)
- [Plugin Runtime](../specs/strat-plugin-spec.md) (`plugin_spec 0.5.0`, 4 Tile Shell regions with per-slot `entry`/`styles`, `window_mode single | multi`, permissions, `<iframe sandbox="allow-scripts">` + `plugin-bridge/1` RPC, WASM ABI v2, `.nom` handlers)
- [UI Design Language](../specs/strat-ui-design-spec.md) (`STRAT-UI-*` Tier 2 CSS tokens, container queries, Framed Block Card standard)
- [UI Kit](../specs/strat-ui-kit-spec.md) and [UI Kit Developer Guide](ui-kit.md) (`context.ui` safe-DOM builders, tokens, overlays, drag, shortcuts)
- [Document](../specs/strat-document-spec.md), [Config](../specs/strat-config-spec.md), [Core State & Events](../specs/strat-core-state-events-spec.md), and [Diagnostic Logging](../specs/strat-logging-spec.md)

## 1. Visual Overview: Shell Regions and Plugin Isolation

Stratomicon's App Shell (`frontend/`) provides a domain-neutral three-region window frame (**Region A: Ribbon**, **Region B: Top Bar**, **Region C: Tiling Stage**) plus Shell-owned overlays (Vault switcher, Settings, Fast Switcher, context menus, dialogs, and bottom-right Undo toasts).

![Stratomicon Tile App Shell and per-window mini-shell](../assets/app-shell-layout.svg)

Every plugin (including mandatory Core `app-docs`, `app-sync`, and `app-log`, and optional Core `app-media`, `app-gallery`, `app-graph`, `app-pdf`, and `app-table`) interacts with Stratomicon strictly through frozen abstractions and libraries, never touching Shell DOM, `fetch()`, or Tauri IPC directly:

![Plugin isolation architecture and uniform abstraction layers](../assets/plugin-isolation-architecture.svg)

### Comparing the Four Plugin Execution Models

| Model | Example | Where Code Runs | Technical Isolation | Window Support |
| :--- | :--- | :--- | :--- | :--- |
| **Declarative-Only** | `task-tracker` | Host built-in renderer (0 JS, 0 WASM) | `DataModelOnly` (`Low` risk) | Multi-window (`table`, `list`, `board`) |
| **External JS UI** | `mock-external` | Dedicated `<iframe sandbox="allow-scripts">` per window | `IframeSandbox` (`Medium (Sandboxed UI)`): opaque `"null"` origin, SHA-256 CSP, `connect-src 'none'`, `plugin-bridge/1` RPC | `window_mode single` or `multi` + in-frame `windowShell` drawers + all 7 `context.ui` namespaces |
| **Sandboxed WASM** | `app-pdf` / external compute | Pure-Rust `wasmi` ABI v2 interpreter | `WasmSandbox` (`High (WASM)`): fuel + 16 MiB RAM cap + streaming file slices; hash-pinned user approval for External | Invoked by file/UI handlers or sync hooks |
| **Verified Core** | `app-docs`, `app-sync`, `app-log`, `app-media`, `app-gallery`, `app-graph`, `app-pdf`, `app-table` | App Shell realm (compile-time SHA-256 whitelisted) | `CoreIntegrated` (first-party verified); uses the **exact same public plugin APIs** with zero Shell hardcodes | `app-docs` (`multi`), `app-sync` (`top_bar` + `settings`), `app-log` (`single`), `app-media` (`multi` viewer `placement none` + `window_slot` file/block handlers), `app-gallery` (`single`, `requires app-media`), `app-graph` (`multi` interactive link graph), `app-pdf` (`multi` viewer `placement none` + `window_slot` file handler + optional WASM toolkit), `app-table` (`.nom` table & query block handlers) |

### Window Cardinality, Drag Zones, and Entity-Blind Routing

![Tile 6-zone drag-and-drop, window cardinality, and entity-blind routing](../assets/tile-interactions-and-window-modes.svg)

### Lifecycle Flow: From `plugin.nom` to Live Tiled Windows

```mermaid
sequenceDiagram
    participant Manifest as plugin.nom (plugin_spec 0.5.0)
    participant Core as stratomicon-plugin + CoreApi
    participant Shell as Tile App Shell
    participant Win as WindowShell (Core DOM or Sandboxed iframe)

    Manifest->>Core: Parse, verify SHA-256 & trust policy
    Core->>Shell: PluginDescriptorDto (uiSlots, permissions, declarativeViews)
    Shell->>Win: activate(context) [Core direct | External via plugin-bridge/1]
    Win->>Shell: shell.mountWindowSlot("board-main", mount)
    Shell->>Shell: Add launcher to Region A (Ribbon) + Fast Switcher
    Note over Shell,Win: User clicks Ribbon icon (or restores workspace_state.json)
    Shell->>Win: mount(windowContext { container, signal, windowId, windowShell, workspaceId })
    Win->>Win: windowShell.setTitle("...") + registerDrawerView("left"|"right"|"bottom", ...)
    Note over Shell,Win: Drag / split / swap / maximize / switch workspace -> ZERO DOM reparent, ZERO iframe reload
    Shell->>Win: Close window or disable plugin -> windowContext.signal.abort() + dispose()
```

## 2. Essential Plugin Rules (Quick Checklist)

1. **Choose `window_mode` Intentionally:**
   - Declare `window_mode multi` (default) when users benefit from opening multiple independent side-by-side instances (editors, boards, browsers, inspectors).
   - Declare `window_mode single` when the plugin represents one global singleton tool (diagnostic log stream, media controller, global monitor). The Shell enforces at most 1 live instance across workspaces `1..9`.
2. **Use Per-Window Drawers Instead of Global Sidebars:** Register side or bottom panels dynamically on each window instance with `windowContext.windowShell.registerDrawerView("left" | "right" | "bottom", spec)`. The Shell automatically renders toggle buttons only for sides you use and switches between inline docked panes (`>= 520px`) and window-scoped slide-over overlays (`< 520px`).
3. **Zero Direct I/O & Strict Capability Proxies:** Never call `fetch()`, `EventSource`, or `window.__TAURI__`. Use the frozen injected namespaces: `context.shell`, `windowContext.windowShell`, `context.ui` (all 7 safe-DOM namespaces in both Core and External iframes), `context.transport`, `context.settings`, `context.files`, `context.state`, `context.log` (rate-limited at `128/s`, stamped `PLUGIN:<id>`), `context.systemFs` (desktop Tauri IPC only, hash-pinned user approval; `cancelJob` enabled for any `system_fs:*`), `context.thumbnails` (central OS-docked + WASM `thumbnail_provider` visual thumbnails with animated raster support and strict error propagation), `context.previews` (pure-data Tier B file/folder metadata previews), and `context.signal`. Interactive host actions (`notify`, `openEntity`, `openVaultFile`, `openSettings`, `showConfirm`, `showPrompt`, `copyText`, non-Core `focusWindow`/`spawnWindow`) require active focus without modal occlusion, and external `openFileExternally` requires declared+approved `os:launch` plus user activation.
4. **Safe DOM & Tier 2 Design Tokens Only:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function`. Build UI with `context.ui` or `createElement`/`textContent`/`replaceChildren`, style strictly with `STRAT-UI` Tier 2 CSS custom properties (no hardcoded UI colors), prefix plugin selectors with `<plugin_id>-*`, and request icons via `shell.createIcon(name, extraClass)` or `context.ui.dom.createSvgIcon`.
5. **Entity-Blind Collaboration & Authoritative File/Link Routing:** To open a `.nom` document, vault file, or external link from any plugin or declarative view, call `shell.openEntity(entityId, blockId)`, `await shell.openVaultFile(relativePath, { newWindow?, siblings? })`, or `await shell.openExternalLink(kind, target, options?)`. Never assume `"app-docs"` or hardcode another plugin's ID; `openVaultFile` follows `CoreApi::open_vault_file` (`Settings -> File handling`, `file_handler.window_slot`, `external_open`, and `vault_file_host` fallback), and `openExternalLink` honors `link-handling` overrides and `link_handler.window_slot` targets.
6. **Deterministic Per-Window & Plugin Teardown:** Use `context.ui.dom.createDisposableScope(signal)` (with `scope.add`, `scope.on`, `scope.timeout`, `scope.debounce`, `scope.guardAsync`) and `context.ui.dom.observeTileVisibility(container, { trimDelayMs, onTrim, onRestore, signal })` for hidden-tile memory trimming; use `context.shell.watchVault(...)` and `context.settings.watch(...)` for coalesced reactive updates; and return cleanup disposers from both `mount()` and `activate()`. For zero-code plugin settings, declare `auto_form true` and `storage_bucket device | vault_local | vault_shared` on `config_section` in `plugin.nom` to render a native schema-driven `createConfigForm` section inside Host Settings without loading plugin JS or spawning an iframe.

## 3. Authoring Workflow with `strat-plugin` CLI

Stratomicon ships the standalone `strat-plugin` binary (`crates/stratomicon-plugin-cli`) for scaffolding, host-parity validation, deterministic `.nomp` packaging, schema inspection, and local vault hot-mirroring without needing Tauri, `axum`, or `stratomicon-core`:

```bash
# Build the CLI once (or run directly via `cargo run -p stratomicon-plugin-cli -- ...`)
cargo build -p stratomicon-plugin-cli --bin strat-plugin

# 1. Scaffold a new plugin (`window-multi`, `window-single`, `block-handler`, or `declarative`)
strat-plugin init board-view --template window-multi --dir ./board-view

# 2. Validate manifest, rulesets, declarative views, vendor SHA-256, CSS tokens, JS imports/cycles, and repo hygiene
strat-plugin check ./board-view

# 3. Mirror strictly canonical runtime files into a test vault (`--check` enabled by default; pass `--no-check` to bypass lint gate)
strat-plugin dev ./board-view --vault /path/to/vault --once

# 4. Inspect trust profile, compiled rulesets, and declarative views as JSON
strat-plugin inspect ./board-view --json

# 5. Pack a deterministic, round-trip verified `.nomp` archive (`./scripts/pack-plugin.sh` delegates here)
strat-plugin pack ./board-view --out ./dist/board-view-0.1.0.nomp
```

### Live Development Mode, State-Preserving Hot-Reload, and Bridge Inspector

- **In-memory `DEV` mode (`devMode` / `devTrustActive`):** Unpacked external development plugins loaded in dev mode display a **`DEV`** badge in **Settings -> Plugins** along with a notice explaining that dev session trust is held in memory only and survives live code edits without writing to `settings.json`.
- **State-preserving live hot-reload (`Reload plugins`):** Clicking **Reload plugins** invokes `reloadExternalPlugins()` (`reload_external_plugins` IPC / `POST /api/plugins/reload`) to re-scan external plugins and recompute `packageSha256`. When an already-active external plugin changes its `packageSha256`, the Tile App Shell flushes live `windowShell.registerStateProvider` / `context.state` values, snapshots open tiled window geometry (`windowId`, BSP split ratios, workspace assignment, and drawer state), swaps the sandboxed iframe cleanly, and restores every open window and its saved state in place. Disabling a plugin (`active === false`) still closes and unregisters its windows completely.
- **Debugging live RPCs and denials in `app-log`:** Enable diagnostic logging and open the **Diagnostic logs** window, then switch the central toolbar toggle from **Logs** to **Bridge inspector** (or open the Right **Diagnostics** drawer's **Plugin bridge** card) to inspect active sandbox iframe counts, live `req/s` vs `120/s` limits, `context.state` byte usage vs `64 KiB` quota, open `blob:` object URL handles, registered commands/clipboard/drop targets, and every RPC error or silent capability denial (`permission_denied`, `not_interactive`, `missing_user_activation`, `rate_limit_exceeded`).

## 4. Step-by-Step: Building a Tile Window Plugin

### Step 1: Declare `plugin.nom` (`plugin_spec 0.5.0`)

Choose the manifest shape matching your plugin:

- **Tile Window plugin** (Windows, Top Bar status pills, Ribbon actions, Settings): export `activate(context)` from `ui.entry` and declare `ui_slot` blocks using the four Tile Shell regions (`window`, `top_bar`, `ribbon_action`, `settings`).
- **Handler-only Web Component plugin** (lazy `file_handler` without `window_slot`, or `.nom` `entity_handler`/`block_handler` like `stratomicon-mermaid`): omit `ui_slot` blocks so the Shell loads the module lazily with `?v=<sha12>` only when a matching file, entity, or block opens.
- **Declarative-only plugin** (`task-tracker`): ship only `ruleset_file` and `view_file` blocks (zero JS, zero WASM). Every view automatically becomes a `window_mode multi` Tile Window!

Example `NOM 1.0.0` (`STRAT-PLUGIN 0.5.0`, `plugin_spec 0.5.0`) manifest for a multi-window Board plugin with Top Bar status, Settings, a `STRAT-RULESET 0.5.0` schema, and device-local config:

```text
NOM 1.0.0

plugin 9bRdVw3kLm 2026-12-24T00:00:00Z {
    plugin_spec 0.5.0
    id board-view
    name "Board view"
    version 0.1.0
    description "Displays vault tasks as tiled multi-window boards with per-window filter and inspector drawers."
    origin external
    permissions settings:read settings:write file:read

    ui ui-main 2026-12-24T00:00:00Z {
        entry "ui/board-view.js"
        styles "ui/board-view.css"
    }

    ui_slot slot-window 2026-12-24T00:00:00Z {
        id board-main
        region window
        title "Board view"
        icon columns
        window_mode multi
        min_width 320
        min_height 220
        order 40
    }

    ui_slot slot-top-bar 2026-12-24T00:00:00Z {
        id board-status
        region top_bar
        title "Board status"
        order 50
    }

    ui_slot slot-settings 2026-12-24T00:00:00Z {
        id board-settings
        region settings
        title "Board view"
        order 50
    }

    ruleset_file rs-board 2026-12-24T00:00:00Z {
        path "rulesets/board.nom"
    }

    config_section cfg-ui 2026-12-24T00:00:00Z {
        section ui
        storage_bucket device
        description "Device-local board view drawer defaults."
    }
}
```

### Step 2: Implement `activate(context)`, `windowShell` Drawers, and Teardown

Notice that the exact same code works both for verified Core plugins and for sandboxed external `<iframe sandbox="allow-scripts">` plugins:

```js
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Example Author

const WINDOW_TYPE_ID = "board-view:board-main";

export async function activate(context) {
    const { documentObject, log, settings, shell, signal, ui } = context;
    if (signal?.aborted) {
        return { dispose() {} };
    }
    const disposers = [];
    const windowStates = new Map();

    disposers.push(
        shell.mountWindowSlot("board-main", (windowContext) => {
            const { container, signal: winSignal, windowId, windowShell } = windowContext;
            const localState = windowStates.get(windowId) ?? { filterText: "", selectedId: null };
            windowStates.set(windowId, localState);

            windowShell.setTitle("Board view");

            const disposeLeftDrawer = windowShell.registerDrawerView("left", {
                default: true,
                icon: "search",
                id: "board-filters",
                order: 10,
                title: "Filters",
                mount(container) {
                    const input = ui.components.createInput(documentObject, {
                        onInput: (event) => {
                            localState.filterText = event.target.value;
                            context.state.markDirty();
                        },
                        placeholder: "Filter cards...",
                        signal: winSignal,
                        type: "search",
                        value: localState.filterText,
                    });
                    container.replaceChildren(input);
                    return () => container.replaceChildren();
                },
            });

            const disposeRightDrawer = windowShell.registerDrawerView("right", {
                default: true,
                icon: "file-text",
                id: "board-inspector",
                order: 10,
                title: "Inspector",
                mount(container) {
                    const note = ui.components.createEmptyState(documentObject, {
                        description: "Select a card to inspect its fields.",
                        title: "No card selected",
                    });
                        container.replaceChildren(note);
                        return () => container.replaceChildren();
                    },
                });

                const openSampleButton = ui.components.createButton(documentObject, {
                    label: "Open linked note",
                    onClick: () => {
                        void shell.openEntity("4wElC0mE1a");
                    },
                    signal: winSignal,
                    variant: "primary",
                });
                const root = ui.components.createSurface(documentObject, {
                    children: [openSampleButton],
                    className: "board-view-surface",
                    plane: "workspace",
                });
                container.replaceChildren(root);

                return () => {
                    disposeLeftDrawer();
                    disposeRightDrawer();
                    container.replaceChildren();
                    windowStates.delete(windowId);
                };
            },
        }),
        shell.registerTopBarStatusItem({
            id: "board-status",
            order: 50,
            title: "Board status",
            mount(container) {
                const badge = ui.components.createBadge(documentObject, {
                    label: "Board ready",
                    tone: "neutral",
                });
                container.replaceChildren(badge);
                return () => container.replaceChildren();
            },
        }),
        shell.registerSettingsSection({
            id: "board-settings",
            order: 50,
            title: "Board view",
            mount(container) {
                const info = documentObject.createElement("p");
                info.className = "muted-note";
                info.textContent =
                    "Options persist in this plugin's isolated settings space (local settings.json or synced .stratomicon/config.nom).";
                container.replaceChildren(info);
                return () => container.replaceChildren();
            },
        }),
        shell.on("core:entity:updated", () => {
            if (!signal?.aborted) {
                void log.debug("board.entity_updated");
            }
        })
    );

    const savedOption = await settings.get("showBadges");
    if (!signal?.aborted) {
        void log.info("board.activated", { showBadges: String(Boolean(savedOption)) });
    }

    return {
        dispose() {
            for (const disposeEntry of disposers) {
                disposeEntry();
            }
            disposers.length = 0;
        },
    };
}
```

### Step 3: Persist Per-Window Disposable Session State (`context.state`)

Because the Shell preserves each window's `windowId` across restarts inside `workspace_state.json` (`version: 2`), multi-window plugins simply key their per-window UI state by `windowId`:

```js
disposers.push(
    context.state.registerProvider({
        version: 1,
        capture() {
            const serialized = {};
            for (const [windowId, state] of windowStates.entries()) {
                serialized[windowId] = {
                    filterText: state.filterText,
                    selectedId: state.selectedId,
                };
            }
            return { windows: serialized };
        },
        restore(entry) {
            if (!entry || entry.version !== 1 || !entry.data?.windows) {
                return false;
            }
            for (const [windowId, saved] of Object.entries(entry.data.windows)) {
                windowStates.set(windowId, {
                    filterText: typeof saved.filterText === "string" ? saved.filterText : "",
                    selectedId: typeof saved.selectedId === "string" ? saved.selectedId : null,
                });
            }
            return true;
        },
        resetToDefault() {
            windowStates.clear();
        },
    })
);
```

Call `context.state.markDirty()` on restorable UI changes (debounced `450 ms` and flushed on vault switch, hide, and exit). Never store secrets, tokens, or unsaved document buffers in `context.state`.

## 5. Blueprint: Authoring `.nom` Block-Handler Plugins

Follow [`ADR-0001`](../decisions/0001-plugin-tiers-and-vendored-assets.md) when adding custom `.nom` building blocks without extending `STRAT-DOC`:

1. **Three-Tier Naming & Optional Core Parity:** Only mandatory Core `app-docs` owns unprefixed `STRAT-DOC` directives (`document`, `template`, `text`, `heading`, `properties`, `callout`, `code`, `list`, `divider`). Every Optional Core plugin (`app-media`: `app-media::image` / `app-media::video`, `app-table`: `app-table::table` / `app-table::query`) and External plugin (`stratomicon-mermaid`: `stratomicon-mermaid::diagram`) MUST declare `namespace <plugin_id>` and `<plugin_id>::<noun>` directive names in its own `rulesets/<domain>.nom` (`STRAT-RULESET 0.5.0`), enforced identically by `stratomicon-plugin` (`InvalidDirectiveNamespace`) and `stratomicon-core` (`RulesetOrigin::External`). Disabling the plugin removes its ruleset and block handler so existing blocks render read-only in Display mode while remaining losslessly editable in Raw `.nom` mode.
2. **Offline Vendored Assets (`vendor/`):** Place verbatim upstream ESM chunks under `<plugin-root>/vendor/` with upstream license files and `vendor/THIRD_PARTY_NOTICES.json` pinning lowercase SHA-256 digests and GPL-3.0-compatible SPDX licenses (`0BSD`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `MIT`, `MPL-2.0`), checked automatically by `python3 scripts/check-rules.py`.
3. **Zero-Footprint Heavy Runtime Isolation:** Keep libraries `> 100 KiB` out of the main App Shell ES Module Map by running them inside an on-demand hidden sandboxed `<iframe>`, exporting `disposePluginRuntime()` and `trimPluginMemory()`, sanitizing returned SVG/CSS to a bounded fixed point, and mounting output inside an open `ShadowRoot`.
4. **Framed Block Card Parity & Single Interface Scale (`STRAT-UI-003`, `STRAT-UI-014`):** Call `context.nom.onRegisterCardChrome("framed")` at rest and `"default"` while editing, propagate `theme:changed` in place via `updateNomContext`, rely on `app-docs`'s `schema_fallback_cards.js` for lossless disabled/uninstalled notices, and style for Stratomicon's single fixed interface scale (only `html[data-theme="light"]` and `html[data-motion="reduce"]` exist; never write `html[data-density]` rules).

## 6. Bundled Reference Plugins

### Mandatory Core Multi-Window Documents Workspace: `app-docs` (`plugins/core/app-docs/`)

- **100% pure plugin:** Declares `required true`, `permissions clipboard:read clipboard:write file:read file:write settings:read settings:write`, `global_read_domains core editor global history`, `global_write_domains editor history`, `region window` (`id documents`, `window_mode multi`, `capabilities nom_entity_host vault_file_host`, `default true`), and `region settings` (`editor`), storing `Record` bookmarks in `vault_shared` alongside synced `editor.*` and `vault_local` `history.*`. Zero hardcoded references in `frontend/`.
- **Shared vault services + independent window instances:** Maintains shared `CatalogStore`, `DocumentStore`, and `SaveQueue` once per activation. Each tiled `app-docs` window hosts one active document or vault file view with Back/Forward history (no internal document tabs), Left drawers (`Files` with full `PluginFilesApi` CRUD hiding paired `.xmp` sidecars, `Bookmarks`, `Tags` unifying `.nom` documents and XMP-tagged vault images up to depth `32`, `Search`), and Right drawers (`Backlinks`, `Outgoing links`, `Outline`, `History` with diff/source preview and OCC restore). Editing uses granular block/field patching and Core ChangeGroups for multi-action Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`), and opening the same `.nom` file in two tiled `app-docs` windows stays synchronized live through `DocumentStore.retain(windowId)`.

### Optional Core Multi-Window Media Viewer & `.nom` Blocks: `app-media` (`plugins/core/app-media/`)

- Declares `required false` (authoritative versions in [`docs/codebase-map.md`](../codebase-map.md#12-crates-plugins-and-specs-version-matrix) Section 1.2), `permissions clipboard:read clipboard:write file:read file:write settings:read settings:write`, zero WASM, `region window` (`id viewer`, `window_mode multi`, `placement none`, no Ribbon icon), `region settings` (`id media-settings`, title `"Media"`), `file_handler fh-media` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, `.svg`, `.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mkv` with `window_slot viewer`), `ruleset_file` (`rulesets/media.nom` under `namespace app-media`), `block_handler bh-image` (directive `app-media::image`, `applies_to *`), `block_handler bh-video` (directive `app-media::video` with optional `poster`/`start`/`end`, `applies_to *`), `config_section` (`config`, `storage_bucket device`), and `sync` (`binary_atomic`).
- Provides the multi-window **Media viewer** Tile Window opened automatically by Shell file routing (image zoom `10%..1600%`, fit/width/100%, cursor wheel zoom, drag pan, rotate, flip, reset, 4 backdrops, pixelated toggle; HTML5 `<video>` byte-range streaming with an upright auto-hiding custom HUD outside the transformed video canvas, seek/buffered/A-B loop scrub bar, volume, playback speed `0.25×..3×`, companion WebVTT subtitles, PiP, fullscreen, frame stepping, timestamp copy, canvas PNG frame snapshot, fit/cover/zoom/pan, 90-degree rotation, flip H/V, playback resume, and optional auto-advance; persistent collapsible Right `Inspector` drawer for vault image/video metadata and live hierarchical XMP tag editing, mixed media Prev/Next sibling navigation, read-only host-granted `onOpenSystemFile` system media with deterministic teardown/navigation grant revocation, external open, keyboard shortcuts, `trimPluginMemory`), the embedded `<stratomicon-media-viewer>` fallback with `"Open in window"`, viewer-only `Settings -> Media`, and the `.nom` `<stratomicon-image-block>` and lazy click-to-load `<stratomicon-video-block>` Framed Block Card handlers (existing vault media pickers only; resting `Open` invokes `shell.openVaultFile`; disabling `app-media` turns existing `app-media::image` and `app-media::video` blocks read-only in Display mode).

### Optional Core Single-Window Unified Media Gallery & Import: `app-gallery` (`plugins/core/app-gallery/`)

- Declares `required false`, `requires app-media`, `permissions clipboard:read clipboard:write file:read file:write settings:read settings:write`, zero WASM, `region window` (`id gallery`, `window_mode single`, `placement top`, `icon gallery`), `region settings` (`id gallery-settings`, title `"Gallery"`), and `config_section` (`config`, `storage_bucket device`, persisting `gallery_grid_size` in `device` and `import_folder` in `vault_shared`, with a shortcut to `Settings -> File handling` for `core.image_tag_storage`).
- Provides the single-window **Gallery** unified vault Images + Videos overview (`createVirtualGrid` windowed thumbnail grid with full grid keyboard navigation, card tag pills, multi-select batch tag and CRUD toolbar, persistent Left `Folders & filters` drawer with collapsible `#tag/subtag` hierarchy tree, `Untagged` toggle, and multi-tag AND filtering, persistent Right `Details` drawer with `createKeyValueList` metadata, live single/batch XMP tag editor, `Copy .nom block` emitting `app-media::image` / `app-media::video`, and file CRUD) and owns vault media imports (file picker, HTML5 drag-and-drop, clipboard paste, and Tauri OS external drops). Opening any media item routes through `shell.openVaultFile(relativePath, { newWindow, siblings })`. Disabling `app-media` automatically transitions `app-gallery` to `DisabledByDependency`.

### Optional Core Multi-Window Interactive Link Graph: `app-graph` (`plugins/core/app-graph/`)

- Declares `required false`, zero WASM, `permissions clipboard:read clipboard:write file:read settings:read settings:write`, `region window` (`id graph`, `window_mode multi`, `placement top`, `icon graph`, `order 25`), `region settings` (`id graph-settings`, title `"Graph"`), Command Palette actions (`app-graph:open-global`, `app-graph:open-local`), and `config_section` (`config`, `storage_bucket device` for physics/display defaults plus `vault_shared` `Record` presets).
- Renders a HiDPI frustum-culled Canvas 2D global vault and local N-hop link graph synchronized live to `shell:active-entity-changed`, using `STRAT-UI` Tier 2 neutral defaults paired with directive/tag/folder/field/recency/validation/custom color & filter groups, `block_count == 0` stub and zero-link orphan visual encoding, Barnes-Hut / clustered / radial / hierarchical layout modes, directed/undirected shortest-path BFS, Back/Forward history, Left `Filters and groups` and `Physics and layout` drawers, Right `Inspector` drawer, and SVG/PNG export.

### Optional Core `.nom` Static & Live Query Tables: `app-table` (`plugins/core/app-table/`)

- Declares `required false`, zero WASM, zero `ui_slot`, `permissions file:read`, `ruleset_file` (`rulesets/table.nom` under `namespace app-table`), `block_handler bh-table` (`app-table::table`, `<stratomicon-table-block>`), and `block_handler bh-query` (`app-table::query`, `<stratomicon-query-table-block>`), enforcing strict external-plugin namespace parity.
- Provides Obsidian-style live-preview static/header-less Markdown tables (column/row grip menus with unified Shell clipboard Cut/Copy/Paste, inline formatting and canonical `[[...]]` links, Markdown import/export) and embedded live `VaultQuery` tables (`select_block_fields`, `$self` links, `view_ref` reuse, click-to-sort, quick filter, pagination, and reactive `onEvent` refresh).

### Mandatory Core Sync & Conflict Center: `app-sync` (`plugins/core/app-sync/`)

- Declares `required true`, `permissions settings:read settings:write sync:manage`, `global_read_domains global sync`, `global_write_domains sync`, `region top_bar` (`id sync-status`), and `region settings` (`id sync`).
- Owns WebDAV connection configuration and probing (`Settings -> Sync`, storing `tombstone_retention_days` in `vault_shared` and `webdav_*` in `vault_local`), the Top Bar live sync/conflict status pill, and the multi-device Conflict Center (inspecting block diffs and resolving conflicts).

### Mandatory Core Single-Window Diagnostics: `app-log` (`plugins/core/app-log/`)

- Declares `required true`, `permissions clipboard:write log:manage log:read settings:read settings:write`, `global_read_domains global logging`, `global_write_domains logging`, `config_section cfg-config` (`storage_bucket device`), `region window` (`id log-viewer`, `window_mode single`, `placement bottom`, `mobileLabel "Logs"`), `region top_bar` (`id log-alerts`), and `region settings` (`id diagnostics`).
- Mounts a central segmented view switcher (**Logs** | **Bridge inspector**) pairing the virtualized diagnostic console (incremental delta updates, retained file switching, Prev/Next error jumps, and `.log`/JSON export) with the live **Plugin bridge** inspector (per-plugin `DEV` badges, iframe counts, `req/s`, `context.state` quotas, open `blob:` handles, registrations, and a filterable RPC/denial event stream), plus a Left filter drawer (`Filter` with structured `event:`/`source:`/`level:`/`-exclude` search), a Bottom event detail drawer (`Event detail` with structured fields and copy actions), and a Right diagnostics drawer (`Diagnostics` with logger runtime telemetry, compact **Plugin bridge** summary metrics, SQLite index health, and `CoreBridge` lock metrics). Clicking the bottom Ribbon button or Top Bar alert pill focuses the single live instance across all workspaces.

### Optional Core Multi-Window PDF Viewer + WASM Toolkit: `app-pdf` (`plugins/core/app-pdf/`)

- Declares optional Core (`required false`, authoritative plugin and `stratomicon-pdf-toolkit` crate versions in [`docs/codebase-map.md`](../codebase-map.md#12-crates-plugins-and-specs-version-matrix) Section 1.2), `.pdf` `file_handler` with `window_slot viewer`, `region window` (`id viewer`, `window_mode multi`, `placement none`, no Ribbon icon), Right `WindowShell` drawers (`Inspector` and `Tools`), read-only host-granted `onOpenSystemFile` desktop PDF viewing with deterministic grant revocation, `<stratomicon-pdf-viewer>` embedded fallback, `sync` rules (`binary_atomic`), and optional `wasmi` ABI v2 binary (`pdf_toolkit.wasm`, commands `inspect_pdf` and `plan_pdf_transform`) streaming files in `64 KiB` slices via `stratomicon_host::{file_size, read_file_slice}` with non-destructive single-PDF transforms (extract, remove with object GC, split, rotate/reorder, edit or strip `/Info` metadata).
- Build, test, and package:

```bash
cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml
rustup target add wasm32-unknown-unknown
./scripts/build-plugin-wasm.sh
./scripts/pack-plugin.sh plugins/core/app-pdf
```

### Reference External Sandboxed Tile Window Plugin: `mock-external` (`plugins/examples/mock-external/`)

- Pure vanilla JS external plugin (`plugin_spec 0.5.0`, `origin external`, `rulesets/config.nom`) declaring a `window_mode multi` Tile Window (`mock-panel`) mounted via `shell.mountWindowSlot` with an opt-in Left drawer (`Sandbox info`), `windowShell.setTitle`, `context.ui` components, and a `settings` section (`mock-external-settings`).
- Install into `<vault>/.stratomicon/plugins/` (unpacked or via `./scripts/pack-plugin.sh plugins/examples/mock-external`) and enable **Allow external plugins** in Settings to test sandboxed `<iframe sandbox="allow-scripts">` execution, zero-reparent tiling across splits and workspaces, `vault_shared` settings persistence (`.stratomicon/config.nom`), and `PLUGIN:mock-external` logging.

### Reference Zero-Code Declarative Views: `task-tracker` (`plugins/examples/task-tracker/`)

- Ships only `plugin.nom` (version tracked in [`docs/codebase-map.md`](../codebase-map.md#12-crates-plugins-and-specs-version-matrix) Section 1.2), `rulesets/tasks.nom`, and three `NOM Base 1.0.0` `view_file` definitions (`task-board.nom`, `task-table.nom`, `task-list.nom`) with zero JS and zero WASM (`DeclarativeOnly`, `Low` risk).
- When external plugins are enabled, the Shell automatically registers **Task board**, **Task table**, and **Task list** as `window_mode multi` Tile Windows in Region A (Ribbon) so you can tile a Kanban board directly beside `.nom` documents. Clicking any task triggers `shell.openEntity(...)`, opening it inside any active `nom_entity_host` window cleanly.

## 7. Plugin Dev SDK, Official Test Host, and Reusable CI

External plugin repositories do not need to duplicate host `mock_dom.mjs`, TypeScript declarations, or repository verification scripts:

- **Machine-readable contract:** [`docs/contracts/plugin-api-contract.json`](../contracts/plugin-api-contract.json) defines `plugin_spec`, `stratomicon-ui`, `windowShell`, `context.*`, `plugin-bridge/1` RPC methods, permissions, and limits. Regenerate [`docs/contracts/plugin-api-overview.md`](../contracts/plugin-api-overview.md) and `sdk/types/stratomicon-plugin-sdk.d.ts` with `python3 scripts/sync-plugin-api.py --write`.
- **Official Plugin Test Host (`createPluginTestHost`):** Import `{ createPluginTestHost, loadPluginDescriptorFromDir, STRATOMICON_UI, createMockDocument }` from `sdk/plugin-test-host/index.mjs` (or `<sdkDir>/test-host/index.mjs` inside an extracted Dev SDK bundle). `createPluginTestHost({ pluginDir, testContext })` reads `plugin.nom` and `rulesets/*.nom` directly from disk, matches Rust `strat-plugin inspect --json` canonical SHA-256 digests, and boots the real Tile App Shell + `<iframe sandbox="allow-scripts">` runtime over Node `MessageChannel`, exposing `mountWindow`, `openSettings` (supporting both iframe `settings` slots and zero-code native `auto_form` tabs), `mountNomBlock`, `mountNomEntity`, `mountFileHandler`, and `runCommand`.
- **Versioned Dev SDK bundle:** Run `./scripts/build-plugin-sdk.sh [--version <X.Y.Z>]` to produce a byte-deterministic `dist/sdk/stratomicon-plugin-sdk-<version>.tar.gz` and `.sha256` archive containing `sdk-manifest.json`, `plugin-api-contract.json`, `plugin-api-overview.md`, `types/stratomicon-plugin-sdk.d.ts`, `stratomicon-ui/`, `test-host/index.mjs`, and zero-Rust `tools/check-plugin-hygiene.py`.
- **Reusable GitHub Workflow:** External plugin repos can validate manifests, rulesets, hygiene (`strat-plugin check`), `tsc`, Node tests, and `.nomp` packaging by pinning Stratomicon's reusable workflow by SemVer tag (omitting leading `v`):

```yaml
jobs:
  verify:
    uses: akjir/stratomicon/.github/workflows/plugin-verify.yml@<X.Y.Z>
    with:
      plugin_dir: "."
      stratomicon_ref: "<X.Y.Z>"
```
