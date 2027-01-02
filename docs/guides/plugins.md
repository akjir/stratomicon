# Stratomicon Plugin Development and Tile App Shell Guide

This practical guide walks through Stratomicon's **Tile App Shell** from a plugin's viewpoint: execution models, `strat-plugin` CLI workflows, building **single-window** and **multi-window** Tile Window plugins with opt-in drawers, authoring `.nom` block handlers and declarative views, and packaging `.nomp` archives.

Related documentation:

- [Plugin Capabilities and Delivery Guide](plugin-capabilities-overview.md): visual map of all capabilities and the four runtime delivery channels.
- [Shell and Plugin API Reference](shell-and-plugin-api-reference.md): behavioral contracts, clamps, authorization rules, and Core-vs-External deltas.
- [Tile Shell Visual Architecture Guide](tile-shell-architecture.md) and [UI Kit Developer Guide](ui-kit.md): BSP tiling, flat DOM projection, and `context.ui` patterns.
- Normative specs: [STRAT-PLUGIN](../specs/strat-plugin-spec.md), [UI Framework](../specs/strat-ui-framework-spec.md), [UI Design](../specs/strat-ui-design-spec.md), [UI Kit](../specs/strat-ui-kit-spec.md), [Document](../specs/strat-document-spec.md), [Config](../specs/strat-config-spec.md), [Core State & Events](../specs/strat-core-state-events-spec.md), and [Diagnostic Logging](../specs/strat-logging-spec.md).

## 1. Visual Overview: Shell Regions and Plugin Isolation

Stratomicon's App Shell (`frontend/`) provides a domain-neutral three-region frame (**Region A: Ribbon**, **Region B: Top Bar**, **Region C: Tiling Stage**) plus Shell-owned overlays (Vault switcher, Settings, Fast Switcher, context menus, dialogs, and Undo toasts).

![Stratomicon Tile App Shell and per-window mini-shell](../assets/app-shell-layout.svg)

Every plugin (mandatory Core, optional Core, and External) interacts strictly through frozen abstractions and libraries, never touching Shell DOM, `fetch()`, or Tauri IPC directly:

![Plugin isolation architecture and uniform abstraction layers](../assets/plugin-isolation-architecture.svg)

### Comparing the Four Plugin Execution Models

| Model | Example | Where Code Runs | Technical Isolation | Window Support |
| :--- | :--- | :--- | :--- | :--- |
| **Declarative-Only** | `task-tracker` | Host built-in renderer (0 JS, 0 WASM) | `DataModelOnly` (`Low` risk) | Multi-window (`table`, `list`, `board`) |
| **External JS UI** | `mock-external` | Dedicated `<iframe sandbox="allow-scripts">` per surface | `IframeSandbox` (`Medium (Sandboxed UI)`): opaque `"null"` origin, SHA-256 CSP, `connect-src 'none'`, `plugin-bridge/1` RPC | `window_mode single` or `multi` + in-frame `windowShell` drawers + all 7 `context.ui` namespaces |
| **Sandboxed WASM** | `app-pdf` / external compute | Pure-Rust `wasmi` ABI v2 interpreter | `WasmSandbox` (`High (WASM)`): fuel + `16 MiB` RAM cap + streaming slices; hash-pinned approval for External | Invoked by file/UI/thumbnail handlers or sync hooks |
| **Verified Core** | `app-docs`, `app-sync`, `app-log`, `app-media`, `app-gallery`, `app-graph`, `app-pdf`, `app-screenshot`, `app-table` | App Shell realm (compile-time SHA-256 whitelisted) | `CoreIntegrated`; uses the exact same public plugin APIs with zero Shell hardcodes | See Section 6 bundled reference table |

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
    Note over Shell,Win: User clicks Ribbon icon (or restores state/workspace.json)
    Shell->>Win: mount(windowContext { container, signal, windowId, windowShell, workspaceId })
    Win->>Win: windowShell.setTitle("...") + registerDrawerView("left"|"right"|"bottom", ...)
    Note over Shell,Win: Drag / split / swap / maximize / switch workspace -> ZERO DOM reparent, ZERO iframe reload
    Shell->>Win: Close window or disable plugin -> windowContext.signal.abort() + dispose()
```

## 2. Essential Plugin Rules (Quick Checklist)

1. **Choose `window_mode` Intentionally:** Use `multi` (default) when side-by-side instances help (editors, boards, viewers); use `single` for one global tool across workspaces `1..9` (logs, gallery).
2. **Use Per-Window Drawers Instead of Global Sidebars:** Register panels via `windowShell.registerDrawerView("left" | "right" | "bottom", spec)`. The Shell renders toggle buttons only for registered sides and auto-switches docked (`>= 520px`) vs overlay (`< 520px`).
3. **Zero Direct I/O & Capability Proxies:** Never call `fetch()`, `EventSource`, or `window.__TAURI__`. Use injected `context.shell`, `windowShell`, `context.ui`, `context.transport`, `context.settings`, `context.files`, `context.secrets`, `context.state`, `context.log` (`128/s`, `PLUGIN:<id>`), `context.systemFs` (desktop Tauri IPC + hash-pinned approval), `context.thumbnails`, `context.previews`, and `context.signal`.
4. **Authorization & User Activation:** Interactive host actions require per-frame `isAuthorizedInteractive` (active visible frame, no occluding modal). External OS launches (`openExternalLink`, `openSystemFile`, `openFileExternally`, `systemFs` launch/mount ops) and `copyText` also require active `userActivation`.
5. **Safe DOM, Universal Switches & Tier 2 Tokens Only:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function`. Build with `context.ui` or `createElement`/`textContent`/`replaceChildren`, use `context.ui.components.createToggle` (`.skit-toggle`, `role="switch"`, `@media (forced-colors: active)`) for all boolean toggles across Settings, toolbars, and drawers (raw checkboxes stay reserved for `.nom` document task checklists), use Tier 2 `STRAT-UI` CSS variables only, prefix classes with `<plugin_id>-*`, and fetch icons via `shell.createIcon` or `context.ui.dom.createSvgIcon`.
6. **Entity-Blind Collaboration:** Call `shell.openEntity(...)`, `await shell.openVaultFile(...)`, `await shell.openSystemFile(...)`, or `await shell.openExternalLink(...)`. Never hardcode `"app-docs"` or sibling plugin IDs.
7. **Deterministic Teardown, Memory Hygiene & Media Security:** Use `context.ui.dom.createDisposableScope(signal)`, `observeTileVisibility(...)`, `defineNomElement` `trimMemory()`, `shell.watchVault(...)`, `settings.watch(...)`, `contain: layout paint`, and rAF-coalesced `ResizeObserver`. For media/document viewers, configure `context.files.createMediaUrlPool` with `maxBase64Bytes` and `validateDecodedBytes` magic-byte checks (blocking active XML/HTML/unverified SVG blobs), bound raster canvases to `8192` px per edge and `33,554,432` px total area, and set `referrerPolicy = "no-referrer"` on preview iframes. Declare `config_section { auto_form true storage_bucket device | vault_local | vault_shared }` for native Host Settings forms without loading JS.

## 3. Authoring Workflow with `strat-plugin` CLI

Stratomicon ships the standalone `strat-plugin` binary (`crates/stratomicon-plugin-cli`) for scaffolding, host-parity linting, inspection, hot-mirroring, and deterministic `.nomp` packaging (used under the hood by `./scripts/pack-plugin.sh`):

```bash
# Build once (or run via `cargo run -p stratomicon-plugin-cli -- ...`)
cargo build -p stratomicon-plugin-cli --bin strat-plugin

# 1. Scaffold (`window-multi`, `window-single`, `block-handler`, or `declarative`)
strat-plugin init board-view --template window-multi --dir ./board-view

# 2. Validate manifest, rulesets, views, vendor SHA-256, CSS tokens, JS imports/cycles, and hygiene
strat-plugin check ./board-view

# 3. Mirror canonical runtime files into a test vault (`--check` enabled by default)
strat-plugin dev ./board-view --vault /path/to/vault --once

# 4. Inspect trust profile, compiled rulesets, and declarative views as JSON
strat-plugin inspect ./board-view --json

# 5. Pack a deterministic, round-trip verified `.nomp` archive (`./scripts/pack-plugin.sh` delegates here)
strat-plugin pack ./board-view --out ./dist/board-view-0.1.0.nomp
```

### Live `DEV` Mode, State-Preserving Hot-Reload, and Bridge Inspector

- **In-memory `DEV` mode (`--dev-plugin <dir>`):** Loaded dev checkouts show a **`DEV`** badge in **Settings -> Plugins**; dev session trust stays strictly in memory and survives live code edits without writing to `settings.json`.
- **State-preserving hot-reload (`Reload plugins`):** Invokes `reloadExternalPlugins()` (`reload_external_plugins` IPC / `POST /api/plugins/reload`). When an active external plugin's `packageSha256` changes, the Shell flushes `windowShell.registerStateProvider` / `context.state`, snapshots tiled BSP geometry and drawers, swaps the iframe, and restores windows in place. Disabling a plugin closes its windows.
- **Bridge Inspector (`app-log`):** Switch the **Diagnostic logs** central toggle to **Bridge inspector** (or open the Right **Diagnostics** drawer) to inspect iframe counts, live `req/s`, `context.state` bytes vs `64 KiB`, open `blob:` handles, registrations, and RPC/denial events (`permission_denied`, `not_interactive`, `missing_user_activation`, `rate_limit_exceeded`).

## 4. Step-by-Step: Building a Tile Window Plugin

### Step 1: Declare `plugin.nom` (`plugin_spec 0.5.0`)

Pick the manifest shape matching your plugin:

- **Tile Window plugin:** Export `activate(context)` from `ui.entry` (or per-slot `ui_slot.entry`) and declare `ui_slot` blocks (`window`, `top_bar`, `ribbon_action`, `settings`).
- **Handler-only Web Component plugin:** Omit `ui_slot` blocks so the Shell loads the module lazily with `?v=<sha12>` only when a matching file, entity, or block opens.
- **Declarative-only plugin (`task-tracker`):** Ship only `ruleset_file` and `view_file` blocks (0 JS, 0 WASM); every view becomes a `window_mode multi` Tile Window automatically.

```text
NOM 1.0.0

plugin 9bRdVw3kLm 2026-12-24T00:00:00Z {
    plugin_spec 0.5.0
    id board-view
    name "Board view"
    version 0.1.0
    description "Displays vault tasks as tiled multi-window boards with per-window drawers."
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

The exact same code runs in both Verified Core plugins and sandboxed External `<iframe sandbox="allow-scripts">` plugins:

```js
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Example Author

export async function activate(context) {
    const { documentObject, log, settings, shell, signal, ui } = context;
    if (signal?.aborted) {
        return { dispose() {} };
    }
    const scope = ui.dom.createDisposableScope(signal);

    scope.add(
        shell.mountWindowSlot("board-main", (windowContext) => {
            const { container, signal: winSignal, windowShell } = windowContext;
            const winScope = ui.dom.createDisposableScope(winSignal);
            const localState = { filterText: "" };

            windowShell.setTitle("Board view");
            winScope.add(
                windowShell.registerStateProvider({
                    version: 1,
                    capture: () => ({ filterText: localState.filterText }),
                    restore(entry) {
                        if (!entry || entry.version !== 1) return false;
                        localState.filterText = String(entry.data?.filterText ?? "");
                        return true;
                    },
                    resetToDefault() {
                        localState.filterText = "";
                    },
                }),
                windowShell.registerDrawerView("left", {
                    default: true,
                    icon: "search",
                    id: "board-filters",
                    order: 10,
                    title: "Filters",
                    mount(drawerRoot) {
                        const input = ui.components.createSearchInput(documentObject, {
                            onInput: (val) => {
                                localState.filterText = val;
                                context.state.markDirty();
                            },
                            placeholder: "Filter cards...",
                            signal: winSignal,
                            value: localState.filterText,
                        });
                        drawerRoot.replaceChildren(input.root);
                        return () => {
                            input.dispose();
                            drawerRoot.replaceChildren();
                        };
                    },
                })
            );

            const openBtn = ui.components.createButton(documentObject, {
                label: "Open linked note",
                onClick: () => void shell.openEntity("4wElC0mE1a"),
                signal: winSignal,
                variant: "primary",
            });
            const root = ui.components.createSurface(documentObject, {
                children: [openBtn],
                className: "board-view-surface",
                plane: "workspace",
            });
            container.replaceChildren(root);

            return () => {
                winScope.dispose();
                container.replaceChildren();
            };
        }),
        shell.registerSettingsSection({
            id: "board-settings",
            order: 50,
            title: "Board view",
            mount(panel) {
                const note = documentObject.createElement("p");
                note.className = "muted-note";
                note.textContent = "Options persist in this plugin's isolated settings space.";
                panel.replaceChildren(note);
                return () => panel.replaceChildren();
            },
        }),
        shell.on("core:entity:updated", () => {
            if (scope.isAlive()) void log.debug("board.entity_updated");
        })
    );

    const showBadges = await settings.get("showBadges");
    if (scope.isAlive()) {
        void log.info("board.activated", { showBadges: String(Boolean(showBadges)) });
    }
    return { dispose: () => scope.dispose() };
}
```

### Step 3: Persisting Disposable Session State (`windowShell.registerStateProvider` / `context.state`)

Prefer `windowShell.registerStateProvider` (shown above) for per-window state:

- The Shell persists, duplicates, layout-Undoes, and prunes closed window slices automatically under `state/workspace.json` (`version: 2`).
- For plugin-global disposable state, call `context.state.registerProvider({ version, capture, restore, resetToDefault })` and `context.state.markDirty()` (`450 ms` Core / `150 ms` External debounce).
- Never store secrets, tokens, or unsaved document buffers in `context.state`; use `context.secrets` for credentials.

## 5. Blueprint: Authoring `.nom` Block-Handler Plugins

Follow [`ADR-0001`](../decisions/0001-plugin-tiers-and-vendored-assets.md) when adding custom `.nom` blocks without modifying `STRAT-DOC`:

1. **Three-Tier Naming & Optional Core Parity:** Only mandatory Core `app-docs` owns unprefixed `STRAT-DOC` directives (`document`, `template`, `text`, `heading`, `properties`, `callout`, `code`, `list`, `divider`). Every Optional Core (`app-media`, `app-table`) and External plugin MUST declare `namespace <plugin_id>` and `<plugin_id>::<noun>` directives, compiled under `RulesetOrigin::External`. Disabling the plugin renders existing blocks read-only in Display mode and lossless in Raw `.nom` mode.
2. **Offline Vendored Assets (`vendor/`):** Place verbatim upstream ESM files under `vendor/` with upstream licenses and `vendor/THIRD_PARTY_NOTICES.json` pinning lowercase SHA-256 digests and GPL-3.0-compatible SPDX licenses (`0BSD`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `MIT`, `MPL-2.0`), enforced by `strat-plugin check` and `scripts/check-rules.py`.
3. **Heavy Runtime Isolation:** Keep libraries `> 100 KiB` out of the main ES Module Map using an on-demand hidden sandboxed `<iframe>`, export `disposePluginRuntime()` and `trimPluginMemory()`, sanitize returned SVG/CSS to a bounded fixed point, and mount output inside an open `ShadowRoot`.
4. **Framed Block Card Parity & Single Interface Scale (`STRAT-UI-003`, `STRAT-UI-014`):** Call `context.nom.onRegisterCardChrome("framed")` at rest and `"default"` while editing, update theme in place via `updateNomContext`, and never write retired `html[data-density]` selectors (only `html[data-theme="light"]` and `html[data-motion="reduce"]` exist).

## 6. Bundled Reference Plugins

Authoritative plugin versions and module inventories live in [`docs/codebase-map.md`](../codebase-map.md#12-crates-plugins-and-specs-version-matrix) (Sections 1.2 and 4).

| Plugin ID | Origin | Required | Window Mode & Placement | Permissions | Role & Key Declarations | Manifest |
| :--- | :---: | :---: | :--- | :--- | :--- | :--- |
| `app-docs` | Core | Yes | `multi`, `top`, `default true` | `clipboard:read/write`, `file:read/write`, `settings:read/write` | Mandatory document workspace (`nom_entity_host`, `vault_file_host`), `STRAT-DOC` schemas/handlers, Left/Right drawers, `editor`/`history` Global Store ACLs, starter seeds. | [`plugin.nom`](../../plugins/core/app-docs/plugin.nom) |
| `app-sync` | Core | Yes | `top_bar` + `settings` | `settings:read/write`, `sync:manage` | Mandatory WebDAV sync status pill, `Settings -> Sync`, `sync` Global Store ACL, multi-device Conflict Center. | [`plugin.nom`](../../plugins/core/app-sync/plugin.nom) |
| `app-log` | Core | Yes | `single`, `bottom` (+ `top_bar`, `settings`) | `clipboard:write`, `log:read/manage`, `settings:read/write` | Mandatory diagnostic log console + **Bridge inspector**, multi-line selection/JSONL copy-export, `Perf`/`Slow >=50ms` quick filters, duration pills, `logging` Global Store ACL, filter/detail/diagnostics drawers. | [`plugin.nom`](../../plugins/core/app-log/plugin.nom) |
| `app-media` | Core | No | `multi`, `none` (+ `settings`) | `clipboard:read/write`, `file:read/write`, `settings:read/write` | Image (with non-destructive vector annotation + sibling PNG copy export, `8192` px / `33,554,432` px canvas bounds) + `<video>` + `<audio>` viewer (`file_handler` `window_slot viewer`, custom HUDs, XMP Inspector, system-file grants) + `app-media::image` / `app-media::video` / `app-media::audio` `.nom` blocks (`binary_atomic` sync). | [`plugin.nom`](../../plugins/core/app-media/plugin.nom) |
| `app-gallery` | Core | No | `single`, `top` (+ `settings`) | `clipboard:read/write`, `file:read/write`, `settings:read/write` | Unified Images + Videos gallery (`requires app-media`), virtual grid, XMP tag tree/batch editor, vault media import, links to `Settings -> Vault & storage` (`vault_storage`), routes opens via `shell.openVaultFile`. | [`plugin.nom`](../../plugins/core/app-gallery/plugin.nom) |
| `app-graph` | Core | No | `multi`, `top` (+ `settings`) | `clipboard:read/write`, `file:read`, `settings:read/write` | HiDPI Canvas 2D global/local N-hop link graph, color/filter groups, layout/physics drawers, shortest-path BFS, SVG/PNG export. | [`plugin.nom`](../../plugins/core/app-graph/plugin.nom) |
| `app-pdf` | Core | No | `multi`, `none` | `clipboard:write`, `file:read/write`, `settings:read/write`, `sync:rules`, `wasm:execute` | `.pdf` viewer (`window_slot viewer`, `referrerPolicy="no-referrer"` frames, system-file grants, Inspector/Tools drawers) + optional `wasmi` ABI v2 `pdf_toolkit.wasm` (`inspect_pdf`, `plan_pdf_transform`). | [`plugin.nom`](../../plugins/core/app-pdf/plugin.nom) |
| `app-screenshot` | Core | No | `ribbon_action`, `top` (+ `settings`) | `clipboard:write`, `file:read/write`, `settings:read/write` | Shell-wide screenshot tool (`requires app-media`, `Alt+Shift+S`): frozen selection overlay (region/tile/fullscreen), timed bottom-right preview card, OS PNG clipboard copy, and `mode: "edit"` handoff to `app-media:viewer`. | [`plugin.nom`](../../plugins/core/app-screenshot/plugin.nom) |
| `app-table` | Core | No | Zero `ui_slot` (block handlers only) | `clipboard:read/write`, `file:read` | Optional `.nom` `app-table::table` (live-preview static tables with Shell clipboard) and `app-table::query` (live `VaultQuery` tables with `view_ref` / `$self`). | [`plugin.nom`](../../plugins/core/app-table/plugin.nom) |
| `mock-external` | External | No | `multi`, `top` (+ `settings`) | `settings:read/write` | Reference sandboxed `<iframe sandbox="allow-scripts">` Tile Window plugin demonstrating drawers, `context.ui`, `vault_shared` settings, and `PLUGIN:mock-external` logs. | [`plugin.nom`](../../plugins/examples/mock-external/plugin.nom) |
| `task-tracker` | External | No | Zero JS (3 `view_file` `multi` tiles) | *(none)* | Reference zero-code `DeclarativeOnly` (`Low` risk) plugin defining `rulesets/tasks.nom` + `task-board`/`task-table`/`task-list` views opening entities via `shell.openEntity`. | [`plugin.nom`](../../plugins/examples/task-tracker/plugin.nom) |

Building and packing `app-pdf`'s optional WASM toolkit:

```bash
cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml
rustup target add wasm32-unknown-unknown
./scripts/build-plugin-wasm.sh
./scripts/pack-plugin.sh plugins/core/app-pdf
```

## 7. Plugin Dev SDK, Official Test Host, and Reusable CI

External plugin repositories can verify against the real host contracts without duplicating host mocks or TypeScript definitions:

- **Machine-readable contract:** [`docs/contracts/plugin-api-contract.json`](../contracts/plugin-api-contract.json) generates [`docs/contracts/plugin-api-overview.md`](../contracts/plugin-api-overview.md) and [`sdk/types/stratomicon-plugin-sdk.d.ts`](../../sdk/types/stratomicon-plugin-sdk.d.ts) via `python3 scripts/sync-plugin-api.py --write`.
- **Official Plugin Test Host (`createPluginTestHost`):** Import from `sdk/plugin-test-host/index.mjs` (or `<sdkDir>/test-host/index.mjs`). `createPluginTestHost({ pluginDir, testContext })` loads `plugin.nom` and `rulesets/*.nom`, matches Rust `strat-plugin inspect --json` SHA-256 digests, and boots the real Tile App Shell + sandbox runtime over Node `MessageChannel` (`mountWindow`, `openSettings` incl. `auto_form`, `mountNomBlock`, `mountNomEntity`, `mountFileHandler`, `runCommand`).
- **Dev SDK bundle:** `./scripts/build-plugin-sdk.sh [--version <X.Y.Z>]` creates a deterministic `dist/sdk/stratomicon-plugin-sdk-<version>.tar.gz` + `.sha256` archive with contracts, types, `stratomicon-ui/`, `test-host/index.mjs`, and `tools/check-plugin-hygiene.py`.
- **Reusable GitHub Workflow:** Pin by SemVer tag (omitting leading `v`):

```yaml
jobs:
  verify:
    uses: akjir/stratomicon/.github/workflows/plugin-verify.yml@<X.Y.Z>
    with:
      plugin_dir: "."
      stratomicon_ref: "<X.Y.Z>"
```
