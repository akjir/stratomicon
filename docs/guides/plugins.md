# Stratomicon Plugin Development and App Shell Guide

This practical guide walks through integrating plugins with Stratomicon's seven-region App Shell, authoring Shell UI and `.nom` block-handler plugins, building and packaging `.nomp` archives, and verifying reference Core and External plugins. Normative contracts live in the authoritative specifications rather than being duplicated here:

- [UI Framework `0.2.0-draft`](../specs/strat-ui-framework-spec-0.2.0-draft.md) (seven regions, active-Viewport scoping, `shell.*` guards, reserved event topics, 64 monochrome icons)
- [UI Design Language `0.1.0-draft`](../specs/strat-ui-design-spec-0.1.0-draft.md) (`STRAT-UI-*` Tier 2 CSS tokens, states, Framed Block Card standard)
- [UI Kit `0.1.0-draft`](../specs/strat-ui-kit-spec-0.1.0-draft.md) and [UI Kit Developer Guide](ui-kit.md) (`context.ui` v`1.0.0` safe-DOM builders, overlays, drag, shortcuts, split workspace)
- [Plugin Runtime `0.4.0-draft`](../specs/strat-plugin-spec-0.4.0-draft.md) (`plugin.nom`, full permission enforcement matrix including desktop `system_fs:*`/`os:launch`, risk levels, WASM ABI v2, `.nom` handler precedence)
- [Document `0.2.0-draft`](../specs/strat-document-spec-0.2.0-draft.md), [Config `0.9.0-draft`](../specs/strat-config-spec-0.9.0-draft.md), [Core State & Events `0.2.0-draft`](../specs/strat-core-state-events-spec-0.2.0-draft.md), and [Diagnostic Logging `0.2.0-draft`](../specs/strat-logging-spec-0.2.0-draft.md)

## 1. Visual Overview of the Seven-Region App Shell

Stratomicon's App Shell (`frontend/`) provides a domain-neutral seven-region window frame plus a Settings modal. Plugins render workspace UI strictly inside shell-managed containers without modifying shell chrome directly.

![Stratomicon seven-region App Shell and plugin slot map](../assets/app-shell-layout.svg)

```mermaid
flowchart LR
    Manifest["plugin.nom"] --> Loader["stratomicon-plugin + CoreApi"]
    Loader --> Kind{"Plugin UI type"}
    Kind -->|"Shell UI module"| Activate["activate(context)"]
    Kind -->|"file_handler / block_handler only"| Lazy["Lazy mount via shell.fileViews / shell.nomViews"]

    Activate --> Global["Global surfaces (always visible while active)"]
    Activate --> Owned["Active-Viewport scoped surfaces"]

    Global --> Ribbon["Region 4: ribbon (top) / Core ribbon_bottom"]
    Global --> Status["Region 1: status_bar (left / right)"]
    Global --> Settings["Settings modal: settings"]

    Owned --> VP["Region 5: viewport (one active owner)"]
    VP -->|"when plugin owns active viewport"| LP["Region 2: left_panel + left_panel_footer"]
    VP -->|"when plugin owns active viewport"| RP["Region 3: right_panel + right_panel_footer"]
    VP -->|"when plugin owns active viewport"| BP["Region 7: bottom_panel"]
    VP -->|"when plugin owns active viewport"| TB["Region 6: titlebar (tabs / title / slot)"]
```

## 2. Essential Plugin Rules (Quick Checklist)

See [UI Framework `0.2.0-draft`](../specs/strat-ui-framework-spec-0.2.0-draft.md) and [Plugin Runtime `0.4.0-draft` Section 4.3](../specs/strat-plugin-spec-0.4.0-draft.md#43-capability-permissions-and-defense-in-depth-enforcement-strat-plugin-013) for complete normative tables. Keep these practical invariants in mind:

1. **Active-Viewport Ownership:** Only the active Viewport plugin populates `left_panel`, `left_panel_footer`, `right_panel`, `right_panel_footer`, `bottom_panel`, `viewport`, and `titlebar`. Unused side panels auto-hide without altering `app.left_panel_open`/`app.right_panel_open` in `config.nom`. Region 7 (`bottom_panel`) has no Shell toggle button; its owning plugin controls visibility and sizing per [UI Framework Section 3](../specs/strat-ui-framework-spec-0.2.0-draft.md#3-symmetric-side-panels-2-and-3-bottom-panel-7-active-plugin-scoping-and-ribbon-4) (currently unused by bundled Core plugins).
2. **Capabilities and Zero Direct I/O:** Never call `fetch()`, `EventSource`, or `window.__TAURI__`. Use the frozen capability-scoped proxies injected into `activate(context)` and handler contexts: `context.config` (own `<plugin_id>_config` scope), `context.files` (`file:write`), `context.log` (`CoreApi::plugin_log_event`, rate-limited at `128/s`, stamped `PLUGIN:<id>`), `context.state` (disposable per-vault session state), `context.systemFs` (desktop Tauri IPC only, hash-pinned user approval), `context.transport`, and `context.ui` ([UI Kit Guide](ui-kit.md)). Verified Core plugins receive these proxies directly in the Shell realm, while all external JavaScript UI plugins execute inside a dedicated `<iframe sandbox="allow-scripts">` (opaque origin, strict CSP, no host DOM, session tokens, or direct Tauri IPC) communicating exclusively over host-enforced `plugin-bridge/1` `MessageChannel` RPC (`STRAT-PLUGIN-022`). Settings -> Plugins transparently displays each plugin's execution model, technical isolation level, code auditability, trust requirement, and remaining risks (granted permissions and in-panel UI spoofing).
3. **Safe DOM & Design Tokens Only:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function`. Build UI with `context.ui` or `createElement`/`textContent`/`replaceChildren`, style strictly with `STRAT-UI` Tier 2 CSS custom properties (no hardcoded UI colors), prefix plugin CSS classes with `<plugin_id>-*`, and request monochrome icons via `shell.createIcon(name, extraClass)` (64 icons in `frontend/shell_icons.js`).
4. **Modal & Active-Owner Respect:** Check `shell.isModalOpen()` before acting on global `keydown` shortcuts or container `contextmenu` handlers. Non-Core plugins are restricted by active-owner / own-resource guards on `activateDefaultViewport`, `copyText`, `setStatus`, `setPanelOpen`, `activatePanelView`, `showContextMenu`, `showConfirm`, `showPrompt`, `showDialog`, `showPopover`, `activateViewport`, `setViewportSplit`, `setFocusedViewportPane`, `openSettings`, and `closeSettings`.
5. **Deterministic Teardown:** Subscribe to host-owned `context.signal` (`AbortSignal`), guard every post-`await` resume against `context.signal.aborted`, clear all timers/listeners, and return `{ dispose() }` invoking every unregister callback.

## 3. Step-by-Step: Building a Shell UI Plugin

### Step 1: Declare `plugin.nom`

Choose the entry model matching your plugin:

- **Shell UI plugin** (Viewports, side panels, Ribbon actions, Status items, Settings): export `activate(context)` from `ui.entry` and declare `ui_slot` blocks (omit `ui.tag_name`).
- **Handler-only Web Component plugin** (lazy file handler like `pdf`, or `.nom` `entity_handler`/`block_handler` like `mermaid`): omit `ui_slot` blocks so the Shell loads the module lazily with `?v=<sha12>` only when a matching file, entity, or block opens. Ruleset-only plugins work immediately inside `app-base` via its `ActiveSchema`-driven generic view (`schema_form_view.js`).

Example `NOM 1.0.0` (`STRAT-PLUGIN 0.4.0-draft`, `plugin_spec 0.3.0`) manifest declaring Ribbon, Viewport, Left/Right panels, Left footer, Status bar, Settings, a `STRAT-RULESET 0.5.0` schema file, and a `config_section` policy:

```text
NOM 1.0.0

plugin 9bRdVw3kLm 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id board-view
    name "Board view"
    version 0.1.0
    description "Displays vault tasks as a column board with filter and details side panels."
    origin external
    permissions config:read config:write

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board-view.js"
        styles "ui/board-view.css"
    }

    ui_slot slot-ribbon 2026-12-06T00:00:00Z {
        id board-ribbon
        region ribbon
        title "Board view"
        icon outline
        order 40
    }

    ui_slot slot-viewport 2026-12-06T00:00:00Z {
        id board-main
        region viewport
        title "Board view"
        tabs false
        order 40
    }

    ui_slot slot-left 2026-12-06T00:00:00Z {
        id board-filters
        region left_panel
        title "Filters"
        icon search
        default true
        order 10
    }

    ui_slot slot-left-footer 2026-12-06T00:00:00Z {
        id board-filter-footer
        region left_panel_footer
        title "Filter summary"
        order 10
    }

    ui_slot slot-right 2026-12-06T00:00:00Z {
        id board-inspector
        region right_panel
        title "Inspector"
        icon file-text
        default true
        order 10
    }

    ui_slot slot-status 2026-12-06T00:00:00Z {
        id board-status
        region status_bar
        title "Board status"
        align right
        order 50
    }

    ui_slot slot-settings 2026-12-06T00:00:00Z {
        id board-settings
        region settings
        title "Board view"
        order 50
    }

    ruleset_file rs-board 2026-12-06T00:00:00Z {
        path "rulesets/board.nom"
    }

    config_section cfg-ui 2026-12-06T00:00:00Z {
        section ui
        tier_policy device_only
        description "Device-local board view panel visibility toggles."
    }
}
```

### Step 2: Implement `activate(context)` and `dispose()`

```js
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Example Author

const VIEWPORT_ID = "board-view:main";

export async function activate(context) {
    const { config, documentObject, log, shell, signal } = context;
    if (signal?.aborted) {
        return { dispose() {} };
    }
    const disposers = [];

    disposers.push(
        shell.registerRibbonAction({
            icon: "outline",
            id: "board-ribbon",
            isActive: () => shell.getActiveViewportId() === VIEWPORT_ID,
            onClick: () => shell.activateViewport(VIEWPORT_ID),
            order: 40,
            title: "Board view",
            tooltip: "Open Board view",
        }),
        shell.registerPanelView("left", {
            default: true,
            icon: "search",
            id: "board-filters",
            mount(container) {
                const label = documentObject.createElement("p");
                label.className = "muted-note";
                label.textContent = "Board filters";
                container.replaceChildren(label);
                return () => container.replaceChildren();
            },
            order: 10,
            title: "Filters",
        }),
        shell.registerPanelFooter("left", {
            id: "board-filter-footer",
            mount(container) {
                const count = documentObject.createElement("span");
                count.textContent = "0 filters active";
                container.replaceChildren(count);
                return () => container.replaceChildren();
            },
            order: 10,
        }),
        shell.registerPanelView("right", {
            default: true,
            icon: "file-text",
            id: "board-inspector",
            mount(container) {
                const note = documentObject.createElement("p");
                note.className = "muted-note";
                note.textContent = "Select a card to inspect details.";
                container.replaceChildren(note);
                return () => container.replaceChildren();
            },
            order: 10,
            title: "Inspector",
        }),
        shell.registerTitlebarItem({
            id: "board-refresh",
            mount(container) {
                const button = documentObject.createElement("button");
                button.type = "button";
                button.className = "btn btn-xs btn-ghost";
                button.textContent = "Refresh";
                container.replaceChildren(button);
                return () => container.replaceChildren();
            },
            order: 10,
        }),
        shell.registerViewport({
            default: false,
            id: VIEWPORT_ID,
            mount({ container, paneId }) {
                const root = documentObject.createElement("section");
                root.className = "board-view-surface";
                root.dataset.paneId = paneId;
                const heading = documentObject.createElement("h2");
                heading.textContent = "Board view";
                root.appendChild(heading);
                container.replaceChildren(root);
                shell.setTitlebarTitle("Board view", paneId);
                return () => container.replaceChildren();
            },
            order: 40,
            splittable: false,
            tabs: false,
            title: "Board view",
        }),
        shell.registerStatusItem({
            align: "right",
            id: "board-status",
            mount(container) {
                const badge = documentObject.createElement("span");
                badge.className = "status-meta";
                badge.textContent = "Board ready";
                container.replaceChildren(badge);
                return () => container.replaceChildren();
            },
            order: 50,
        }),
        shell.registerSettingsSection({
            id: "board-view-settings",
            mount(container) {
                const info = documentObject.createElement("p");
                info.className = "muted-note";
                info.textContent = "Options persist in board-view_config inside config.nom.";
                container.replaceChildren(info);
                return () => container.replaceChildren();
            },
            title: "Board view",
        }),
        shell.on("core:entity:updated", () => {
            if (!signal?.aborted) {
                void log.debug("board.entity_updated");
            }
        })
    );

    const savedOption = await config.get({ kind: "plugin", name: context.plugin.id }, "compact");
    if (!signal?.aborted) {
        void log.info("board.activated", { compact: String(Boolean(savedOption)) });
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

### Step 3: Persist Disposable Per-Vault Session State (`context.state`)

Use `context.state.registerProvider(...)` for ephemeral per-vault UI state (active view, filters, open tabs, scroll offsets) rather than `config.nom`. Never store secrets, tokens, or unsaved document buffers in `context.state`:

```js
disposers.push(
    context.state.registerProvider({
        version: 1,
        capture() {
            return {
                filterText: state.filterText,
                selectedColumnId: state.selectedColumnId,
            };
        },
        restore(entry) {
            if (!entry || entry.version !== 1 || !entry.data || typeof entry.data !== "object") {
                return false;
            }
            state.filterText = typeof entry.data.filterText === "string" ? entry.data.filterText : "";
            state.selectedColumnId =
                typeof entry.data.selectedColumnId === "string" ? entry.data.selectedColumnId : null;
            renderBoard();
            return true;
        },
        resetToDefault() {
            state.filterText = "";
            state.selectedColumnId = null;
            renderBoard();
        },
    })
);
```

Call `context.state.markDirty()` on restorable UI changes (debounced `450 ms` and flushed on vault switch, hide, and exit). For conditional viewports, pass `canRestore: () => isFeatureEnabled` to `shell.registerViewport(...)`.

## 4. Blueprint: Authoring `.nom` Block-Handler Plugins

Follow this blueprint (codified in [`ADR-0001`](../decisions/0001-plugin-tiers-and-vendored-assets.md)) when adding custom `.nom` building blocks without extending `STRAT-DOC`:

1. **Three-Tier Classification & Naming:** Only Tier 1 mandatory Core `app-base` owns unprefixed `STRAT-DOC` directives (`document`, `template`, `text`, `heading`, `properties`, `checklist`, `callout`, `code`). Every Tier 2 Optional Core (`mermaid`, `pdf`) and Tier 3 External plugin MUST use `<plugin_id>_<noun>` directive names in its own `rulesets/<domain>.nom` (`STRAT-RULESET 0.5.0`).
2. **Offline Vendored Assets (`vendor/`):** Place verbatim upstream ESM chunks under `<plugin-root>/vendor/` with upstream license files and `vendor/THIRD_PARTY_NOTICES.json` pinning lowercase SHA-256 digests and GPL-3.0-compatible SPDX licenses (`0BSD`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `MIT`, `MPL-2.0`), checked automatically by `python3 scripts/check-rules.py`.
3. **Zero-Footprint Heavy Runtime Isolation:** Keep libraries `> 100 KiB` out of the main App Shell ES Module Map by running them inside an on-demand hidden sandboxed `<iframe>` (`sandbox="allow-scripts allow-same-origin"`, strict zero-exfiltration CSP, `MessageChannel` nonce auth), exporting `disposePluginRuntime()` and `trimPluginMemory()`, sanitizing returned SVG/CSS to a bounded fixed point (`DOMParser` + allowlist + presentation-attribute URL check + per-mount ID scoping), and mounting output inside an open `ShadowRoot`.
4. **Framed Block Card Parity (`STRAT-UI-014`):** Call `context.nom.onRegisterCardChrome("framed")` at rest and `"default"` while editing, propagate `theme:changed` in place via `updateNomContext` without destroying active inputs, and rely on `app-base`'s `schema_fallback_cards.js` for lossless disabled/uninstalled notices.

### Reference Optional Core Block Plugin: `mermaid` (`plugins/core/mermaid/`)

Optional Core plugin (`origin core`, `required false`, zero permissions, zero WASM, zero `ui_slot`s):

```text
plugins/core/mermaid/
├── plugin.nom                    # Manifest: rulesets/mermaid.nom + block_handler mermaid_diagram
├── README.md                     # Schema and offline vendor reproduction instructions
├── rulesets/mermaid.nom          # STRAT-RULESET 0.5.0: mermaid_diagram (body, optional caption)
├── ui/
│   ├── mermaid-block.js          # <stratomicon-mermaid-block> host + disposePluginRuntime/trimPluginMemory
│   ├── mermaid_block_resting.js  # Framed resting card, Shadow DOM SVG mount, copy action
│   ├── mermaid_block_editor.js   # Inline editor, NOM-LEX-001 validation, debounced live preview
│   ├── mermaid-block.css         # Theme-token styles (.mermaid-block-*)
│   ├── mermaid_engine.js         # Hidden iframe + MessageChannel + AbortSignal + generation guard + LRU cache
│   ├── mermaid_svg_sanitize.js   # DOMParser allowlist + presentation-attribute URL check
│   ├── mermaid_css_sanitize.js   # Bounded fixed-point CSS sanitizer
│   ├── mermaid_svg_id_scope.js   # Per-mount SVG ID & CSS selector scoping
│   ├── mermaid-sandbox.html      # Zero-exfiltration CSP render realm
│   └── mermaid-sandbox.js        # Lazy vendor/mermaid.esm.min.mjs loader + DOMPurify restrictions
└── vendor/                       # THIRD_PARTY_NOTICES.json, LICENSE-mermaid, mermaid@12.4.1 ESM chunks
```

Package `mermaid` as a standalone `.nomp` archive with `./scripts/pack-plugin.sh plugins/core/mermaid`.

## 5. Reference Core Plugin: `pdf` (`plugins/core/pdf/`)

Optional Core file-handler Web Component + optional `wasmi` ABI v2 plugin:

```text
plugins/core/pdf/
├── plugin.nom              # .pdf handler (priority 100, mode view), sync rules, optional WASM
├── pdf_inspector.wasm      # Compiled wasm32-unknown-unknown artifact (optional at runtime)
├── ui/
│   ├── pdf-viewer.js       # <stratomicon-pdf-viewer> + disposePluginRuntime/trimPluginMemory
│   └── pdf-viewer.css
└── wasm/
    ├── Cargo.toml          # Zero-dependency standalone Rust WASM crate
    └── src/{lib,abi,pdf,json}.rs
```

- Declares `permissions config:read config:write file:read sync:rules wasm:execute` and declarative `sync` rules (`strategy binary_atomic`, `on_conflict keep_both`, `watch_external_changes reload`, `memory_authority disk_first`).
- `<stratomicon-pdf-viewer>` renders via `stratomicon-plugin://` (or Blob fallback) and invokes `inspect_pdf` when WASM is enabled (`stratomicon_host::{file_size, read_file_slice}` streaming in `64 KiB` chunks), degrading gracefully when WASM is off or absent.

Build, test, and package commands:

```bash
cargo test --manifest-path plugins/core/pdf/wasm/Cargo.toml
rustup target add wasm32-unknown-unknown
./scripts/build-plugin-wasm.sh
./scripts/pack-plugin.sh plugins/core/pdf
```

## 6. Reference External Example Plugin: `mock-external` (`plugins/examples/mock-external/`)

Minimal pure vanilla JS external plugin example (`STRAT-PLUGIN 0.4.0-draft`, `plugin_spec 0.3.0`, bundled `STRAT-RULESET 0.5.0` schema in `rulesets/config.nom`) excluded from the Core SHA-256 whitelist.

Manual verification:

1. Copy unpacked directory or `.nomp` archive into `<vault>/.stratomicon/plugins/`:

   ```bash
   cp -r plugins/examples/mock-external "<vault>/.stratomicon/plugins/mock-external"
   # Or packaged:
   ./scripts/pack-plugin.sh plugins/examples/mock-external "<vault>/.stratomicon/plugins/mock-external-0.1.0.nomp"
   ```

2. Open the vault with **Allow external plugins** disabled and verify **Mock external plugin** appears locked (`External`, `External off`, `Sandboxed iframe`) with no **Plugin options** tab.
3. Click **Allow external plugins**, verify the warning modal shows `<vault>/.stratomicon/plugins` and distinguishes declarative-only plugins, sandboxed external JS UI plugins (`plugin-bridge/1` RPC + remaining permission/phishing risks), and isolated WASM modules, test **Cancel** (stays off), then confirm **Allow external plugins**.
4. Expand **Mock external plugin** and verify **Execution model** (`Isolated iframe context`), **Technical isolation** (`Medium (Sandboxed iframe + RPC)`), **Code auditability** (`Plain-text script`), **Trust requirement** (`Explicit user trust required`), and risk label (`Medium (Sandboxed UI)`) appear accurately, then verify **Plugin options -> Mock external** renders inside a sandboxed `<iframe>` and **Record test ping** persists to `mock-external_config` in `config.nom` and logs under `PLUGIN:mock-external`.
5. Toggle **Allow external plugins** off and confirm immediate clean unmount back to `External off`.

## 7. Zero-Code Declarative Views Example: `task-tracker` (`plugins/examples/task-tracker/`)

Plugins that ship only `plugin.nom`, `STRAT-RULESET 0.5.0` schemas (`ruleset_file`), and `NOM Base 1.0.0` declarative views (`view_file`) require **zero JavaScript and zero WASM** and remain classified as `DeclarativeOnly` (`Low` risk, `DataModelOnly` isolation, `DeclarativeData` auditability):

```text
plugins/examples/task-tracker/
├── plugin.nom              # Declares ruleset_file + three view_file entries (no ui, no wasm)
├── README.md
├── rulesets/tasks.nom      # STRAT-RULESET 0.5.0 schema for task-tracker_task
└── views/
    ├── task-board.nom      # Kanban board grouped by status (todo, in_progress, review, done)
    ├── task-table.nom      # Sortable table using all 6 safe-DOM cell renderers
    └── task-list.nom       # Compact open-task list ordered by modified timestamp
```

Minimal declarative board view (`views/task-board.nom`, strictly `NOM Base 1.0.0`):

```text
NOM 1.0.0

view 7vIwTskBd1 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id tasks-board
    title "Task board"
    view_type board
    icon columns
    order 10
    page_size 100
    group_by status
    group_order todo in_progress review done

    source src001 2026-12-23T00:00:00Z {
        target entities
        entity_type task-tracker_task

        filter flt001 {
            field archived
            op neq
            value true
        }

        sort srt001 {
            by field
            field due_date
            direction asc
        }
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Task"
        renderer text
    }

    column col002 2026-12-23T00:00:00Z {
        field priority
        label "Priority"
        renderer badge
    }

    action act001 2026-12-23T00:00:00Z {
        kind open_entity
        label "Open task"
    }

    action act002 2026-12-23T00:00:00Z {
        kind create_entity
        label "New task"
        entity_type task-tracker_task
        target_folder "tasks"
    }

    action act003 2026-12-23T00:00:00Z {
        kind set_entity_field
        label "Mark done"
        field status
        value done
    }
}
```

Install into a vault to try it:

```bash
cp -r plugins/examples/task-tracker "<vault>/.stratomicon/plugins/task-tracker"
# Or package as a .nomp archive:
./scripts/pack-plugin.sh plugins/examples/task-tracker "<vault>/.stratomicon/plugins/task-tracker-0.1.0.nomp"
```

When external plugins are enabled, the App Shell automatically mounts **Task board**, **Task table**, and **Task list** in the ribbon using the built-in `stratomicon-ui` renderer and Step 14 Query Engine without executing external plugin code.
