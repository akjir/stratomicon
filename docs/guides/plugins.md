# Stratomicon Plugin Development and App Shell Guide

This guide explains how plugins integrate with Stratomicon's six-region App Shell, which panels and surfaces plugins can populate, the rules governing ownership and isolation, and how to build, package, and verify reference Core and External plugins. Normative contracts live in [`docs/specs/ui-framework.md`](../specs/ui-framework.md), [`docs/specs/plugin-package.md`](../specs/plugin-package.md), [`docs/specs/config.md`](../specs/config.md), [`docs/specs/core-state-events.md`](../specs/core-state-events.md), and [`docs/specs/logging.md`](../specs/logging.md).

## 1. Visual Overview of the Six-Region App Shell

Stratomicon's App Shell (`frontend/`) provides a domain-neutral six-region window frame plus a Settings modal. Plugins render workspace UI strictly inside shell-managed containers without modifying shell chrome directly.

![Stratomicon six-region App Shell and plugin slot map](../assets/app-shell-layout.svg)

Plain-text layout map (Regions `1` to `6`):

```text
+------+-------------------+-------------------------------------+------------------+-----------+
| [| ] | left_panel.header | 6. Titlebar center                  | right_panel.hdr  | _  []  X  |
| top  | [icon1] [icon2]   | tabs:true  -> [Tab1][Tab2][+] [v]   | [icon1] [icon2]  | (desktop) |
| btn  | + OS drag         | tabs:false -> Title + slot  [ |]    | + OS drag        |           |
+------+-------------------+-------------------------------------+------------------+-----------+
|  4.  | 2. Left panel     || 5. Central Viewport               || 3. Right panel               |
| Rib- | (active Viewport  || (single active Viewport plugin    || (active Viewport             |
| bon  |  plugin scope)    ||  or file-handler Web Component)   ||  plugin scope)               |
|      |                   ||                                   ||                              |
| top: | left_panel (body) || viewport (#viewport-host)         || right_panel (body)           |
| App  |                   ||                                   ||                              |
| App  |                   || [lazy file_handler Web Component] ||                              |
| ---- | ----------------- ||                                   || ---------------------------- |
| Core | left_panel_footer ||   min width preserved: 280px      || right_panel_footer           |
| only | (optional)        ||                                   || (optional)                   |
| ---- +-------------------++-----------------------------------++------------------------------+
| Vlt  |                    Resize handles (180..640px, session-only)                           |
| Gear |                                                                                        |
+------+----------------------------------------------------------------------------------------+
| 1. Status bar | shell.setStatus + Undo | status_bar (left) | status_bar (right) | Transport   |
+---------------+------------------------+-------------------+--------------------+-------------+
```

### Ownership and Scoping Flow

```mermaid
flowchart LR
    Manifest["plugin.nom"] --> Loader["stratomicon-plugin + CoreApi"]
    Loader --> Kind{"Plugin UI type"}
    Kind -->|"Shell UI module"| Activate["activate(context)"]
    Kind -->|"file_handler + ui.tag_name only"| Lazy["Lazy mount via shell.fileViews"]

    Activate --> Global["Global surfaces (always visible while active)"]
    Activate --> Owned["Active-Viewport scoped surfaces"]

    Global --> Ribbon["Region 4: ribbon (top) / Core ribbon_bottom"]
    Global --> Status["Region 1: status_bar (left / right)"]
    Global --> Settings["Settings modal: settings"]

    Owned --> VP["Region 5: viewport (one active owner)"]
    VP -->|"when plugin owns active viewport"| LP["Region 2: left_panel + left_panel_footer"]
    VP -->|"when plugin owns active viewport"| RP["Region 3: right_panel + right_panel_footer"]
    VP -->|"when plugin owns active viewport"| TB["Region 6: titlebar (tabs / title / slot)"]
```

## 2. Shell Regions, Panels, and Registration Reference

| Region | Slot ID (`plugin.nom`) | Registration API (`context.shell`) | Visibility Scope | Ordering Rule | Restrictions |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Status bar** | `status_bar` | `registerStatusItem(spec)` | Global (all active plugins) | `order` asc, then ASCII `id` | Splits by `align: "left" \| "right"` (default `"right"`). Shell owns status text, Undo, and transport badge. |
| **2. Left panel** | `left_panel` | `registerPanelView("left", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Header tabs render in Region 6. Auto-hides and disables toggle if active plugin registers zero views and zero footers. |
| **2. Left footer** | `left_panel_footer` | `registerPanelFooter("left", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Hidden automatically when active plugin registers no left footer items. |
| **3. Right panel** | `right_panel` | `registerPanelView("right", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Symmetric to Left panel. Header shares top chrome with desktop window controls when open. |
| **3. Right footer** | `right_panel_footer` | `registerPanelFooter("right", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Hidden automatically when active plugin registers no right footer items. |
| **4. Ribbon (main)** | `ribbon` | `registerRibbonAction(spec)` | Global (all active plugins) | `order` asc, then ASCII `id` | Default `placement: "top"`. Place one app-level icon per workspace or major view. |
| **4. Ribbon (bottom)** | `ribbon_bottom` | `registerRibbonAction({ placement: "bottom", ... })` | Global (Core plugins only) | `order` asc, then ASCII `id` | **Core-only.** Requires `origin "core"` AND an explicit `ui_slot` declaring `region "ribbon_bottom"` in `plugin.nom`. |
| **5. Viewport** | `viewport` | `registerViewport(spec)` | Single active owner | Default flag, then `order`, then `id` | Replaces `#viewport-host`. Switching viewports runs the previous cleanup handle and swaps Regions 2, 3, and 6. |
| **6. Titlebar** | `titlebar` | `setTabsState`, `setTitlebarTitle`, `registerTitlebarItem` | Active Viewport plugin only | `order` asc, then ASCII `id` | Tab strip (`tabs: true` or non-null `setTabsState`) hides `#titlebar-surface-header` (including titlebar items). Inactive plugin calls are ignored. |
| **Settings modal** | `settings` | `registerSettingsSection(spec)` | Global (Settings modal) | Alphabetical by `title` | Cannot reserve `"appearance"`, `"file_handling"`, `"server"`, or `"plugins"`. Core merges into top list; External renders under **Plugin options**. |

## 3. Rules Plugins Must Follow

### Active-Viewport Ownership and Implicit Activation

1. **Single Viewport owner:** Exactly one registered Viewport is mounted inside `#viewport-host` at any time. Its owning plugin exclusively populates `left_panel`, `left_panel_footer`, `right_panel`, `right_panel_footer`, `viewport`, and `titlebar`.
2. **No cross-plugin panel leakage:** Views, footers, tabs, titles, and titlebar items registered by inactive plugins stay detached while another plugin owns the active Viewport. Calling `shell.setTabsState(...)` or `shell.setTitlebarTitle(...)` from an inactive plugin is a no-op.
3. **Last-selected panel memory:** The shell remembers the last selected Left panel view and Right panel view per plugin ID (`default: true` selects the initial tab; otherwise the first view by `order`, then `id`).
4. **Implicit surface activation:** Plugins do not need to declare `ui_slot` entries in `plugin.nom` before calling `registerPanelView`, `registerPanelFooter`, `registerViewport`, `registerRibbonAction` (`placement: "top"`), `registerStatusItem`, `registerTitlebarItem`, or `registerSettingsSection`. Declaring `ui_slot` blocks in `plugin.nom` is still recommended so **Settings -> Plugins** displays the plugin's UI regions accurately and the loader knows to activate the UI module eagerly.
5. **Core-only `ribbon_bottom` enforcement:** External plugins cannot declare `region "ribbon_bottom"` (rejected at registry load with `PluginError::OriginMismatch`) and cannot call `registerRibbonAction({ placement: "bottom", ... })` (throws in `shell_plugins.js`). Shell-owned **Vault switcher** and **Settings** stay pinned below `ribbon_bottom`.

### Side-Panel Availability, Resizing, and Responsive Rules

1. **Automatic disabling when unused:** If the active Viewport plugin contributes neither views nor footers to `"left"` (or `"right"`), the shell hides that panel, its Titlebar header, and its resize handle, and disables its toggle button (`[| ]` or `[ |]`).
2. **Cross-plugin open/closed persistence:** Disabling an unused panel never overwrites `app.left_panel_open` or `app.right_panel_open` in `config.nom`. Switching from Plugin A (Left panel open) to Plugin C (no Left panel) hides the panel; switching next to Plugin B (uses Left panel) restores it open.
3. **Skeleton-owned resizing (desktop `> 900px`):** The shell owns `#left-panel-resize-handle` and `#right-panel-resize-handle` (`180px` to `640px`, default `260px` left / `264px` right, always reserving at least `280px` for the central Viewport). Users can drag handles or use keyboard controls (`ArrowLeft`/`ArrowRight` by `16px`, `Shift` by `48px`, `Home`/`End`, `Enter` or double-click to reset, `Escape` to cancel). Resized widths are **session-only** and are never written to `config.nom`. Plugins must not mutate `--left-panel-width` or `--right-panel-width`.
4. **Compact and Android drawer mode (`<= 900px` or Android):** Both side panels start collapsed on launch without mutating `config.nom`, open as mutually exclusive slide-over drawers (`min(270px, calc(100vw - 42px))`), and close when tapping the Viewport. Resize handles and desktop window controls hide automatically.

### Titlebar Modes (Tabbed vs Single-Surface)

- **Tabbed Viewport (`tabs: true` or non-null `setTabsState`):** Shows `#tab-strip`, `+` (`onNewTab`), and `v` tab-list popover. Provide `{ activeTabId, tabs: [{ id, title, tooltip }], onActivate, onClose, onContextMenu, onNewTab }` via `shell.setTabsState(...)`. Clicking a tab invokes `onActivate(tabId)`; middle-clicking or clicking `×` invokes `onClose(tabId)`; right-clicking a tab invokes `onContextMenu(tabId, event)` so plugins never inspect Shell tab DOM directly.
- **Single-surface Viewport (`tabs: false` and `tabsState === null`):** Hides tab controls and displays `#titlebar-surface-header`, showing the Viewport title (updatable via `shell.setTitlebarTitle(title)`) plus any widgets registered via `shell.registerTitlebarItem(...)`.
- **Important:** `#titlebar-plugin-slot` lives inside `#titlebar-surface-header`, so `registerTitlebarItem(...)` items display only in single-surface (`tabs: false`) mode.

### Settings Modal Placement

- Register a settings page with `shell.registerSettingsSection({ id, title, mount, onActivate })`.
- Reserved shell tab IDs (`"appearance"`, `"file_handling"`, `"server"`, `"plugins"`) throw if reused.
- Core plugins (`origin: "core"`) merge alphabetically by `title` into the top Settings navigation list alongside built-in shell tabs.
- External plugins (`origin: "external"`) render alphabetically by `title` under **Plugin options** (the section hides when no external plugin registers settings).
- Every active plugin with a registered settings section automatically gets a gear shortcut button on its row in **Settings -> Plugins**.

### Security, Capabilities, Styling, and Lifecycle Teardown

1. **Zero direct I/O or transport bypass:** Never call `fetch()`, `EventSource`, or `window.__TAURI__`. Every UI plugin and file-handler Web Component receives a frozen, capability-scoped proxy built by `frontend/plugin_sandbox.js` with `pluginId` pinned to its verified manifest ID and all Shell-admin operations removed:
   - `context.config`: `get(scope, key?)`, `setOption(key, value, scope?)`, `removeOption(key, scope?)` (requires `config:read` / `config:write`; writes are restricted strictly to `plugin "<own_id>"` in `config.nom`, except verified Core module owners `app-base` -> `editor` and `app-log` -> `logging`).
   - `context.files`: `moveVaultFile(oldRelativePath, newRelativePath)`, `renameFolder(oldRelativePath, newName)` (requires `file:write`).
   - `context.log`: `debug`, `info`, `warn`, `error`, `event` (always available to active plugins and file-handler Web Components; core stamps verified `PLUGIN:<id>`).
   - `context.transport`: frozen `ScopedPluginTransport` exposing only operations allowed by the plugin's manifest permissions (plus read-only `hasEventStream` and own-plugin `resolvePluginAssetUrl`).

#### Permission Enforcement Matrix

Every manifest permission is enforced at both the frontend sandbox (`frontend/plugin_sandbox.js` / `frontend/shell_plugins.js`) and the Rust backend (`stratomicon-plugin` / `stratomicon-core` `CoreApi`):

| Manifest permission | Origin restriction | Rust backend gate | Frontend sandbox / Shell gate | Unlocks |
| :--- | :--- | :--- | :--- | :--- |
| `config:read` | Core or External | `CoreApi::plugin_get_config_*` | `context.config.get` / `pluginGetConfig` | Read module and plugin sections in `config.nom` (and WASM payload injection). |
| `config:write` | Core or External | `CoreApi::plugin_set_config_option` / `plugin_remove_config_option` | `context.config.setOption` / `removeOption` | Mutate own `plugin "<id>"` scope (plus Core-owned `app-base` -> `editor`, `app-log` -> `logging`). |
| `file:read` | Core or External | `CoreApi::plugin_read_vault_file_base64` | `openVaultFile`, `listDocuments`, `listVaultFiles`, `readVaultFileBase64`, `resolveVaultFileUrl`, `openFileExternally` | Read vault `.nom` documents, listings, raw assets, and binary previews. |
| `file:write` | Core or External | `CoreApi::plugin_move_vault_file`, `plugin_rename_folder`, `plugin_save_raw_text_file` | `context.files.*`, `createDocument`, `saveDocument`, `saveRawNomFile`, `saveRawTextFile`, `deleteDocument`, `createFolder` | Create, edit, move, rename, or delete vault files and folders. |
| `sync:rules` | Core or External | `PluginRegistry::sync_rules_for`, `CoreApi::plugin_get_sync_rules_for` | `getSyncRulesFor` / `pluginGetSyncRulesFor` | Contribute and query file-type synchronization rules. |
| `wasm:execute` | Core or External (External requires opt-in approval) | `PluginRegistry::invoke_command` (`PluginTrustPolicy` + `wasm_approved`) | `invokePluginCommand` (own `pluginId` only) | Execute declared sandboxed `wasmi` guest commands. |
| `log:read` | **Core-only** (`OriginMismatch` for External) | `CoreApi::plugin_get_logs` | `pluginGetLogs` | Read the full unified diagnostic log buffer. |
| `log:manage` | **Core-only** (`OriginMismatch` for External) | `CoreApi::plugin_clear_logs` | `pluginClearLogs` | Clear memory buffer and delete local daily log files. |
| *(none required)* | Core or External | `CoreApi::record_plugin_log` (rate-limited, sanitized) | `context.log.*` / `pluginLogEvent` | Emit structured log events stamped `PLUGIN:<own_id>`. |

2. **Shell surface and event boundaries:**
   - `shell.emit` blocks reserved `core:*` and shell lifecycle topics (`config:changed`, `file-handlers:changed`, `panel-view:changed`, `panel:toggled`, `plugins:changed`, `theme:changed`, `vault:opened`, `viewport:changed`).
   - Core-only host actions (`openVault`, `openVaultSwitcher`, `rebuildIndex`, `setTheme`, `toggleTheme`) throw for External plugins.
   - Custom global DOM IDs (`elementId`, `paneElementId`, `tabElementId`) are accepted only from verified Core plugins; duplicate viewport IDs and duplicate settings section IDs are rejected; External `default: true` viewports cannot displace an active Core default viewport.
   - Non-Core plugins may call `setStatus`, `setPanelOpen`, `activatePanelView`, `showContextMenu`, and `closeSettings` only while owning the active Viewport, may call `activateViewport` only for their own viewports, and may call `openSettings(tabId)` only for their own settings section (or without a tab ID).
   - Check `shell.isModalOpen()` before acting on document-level `keydown` shortcuts or plugin-container `contextmenu` handlers so Shell modals are never disrupted.
3. **Safe DOM construction only:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function`. Build nodes inside your mounted `container` with `context.documentObject.createElement(...)`, `textContent`, and `replaceChildren(...)`.
4. **Theme and icon reuse:** Style UI strictly with Stratomicon CSS custom properties (`--bg`, `--workspace-bg`, `--chrome-bg`, `--surface`, `--surface-alt`, `--surface-hover`, `--border`, `--border-subtle`, `--text`, `--text-muted`, `--accent`, `--accent-soft`, `--success`, `--warn`, `--danger`, `--radius`, `--radius-sm`, `--font-sans`, `--font-mono`) so Dark and Light modes stay consistent. Keep plugin-specific CSS classes inside your plugin's own stylesheet rather than relying on another plugin's classes. Request shell SVG icons via `shell.createIcon(name, extraClass)` using canonical tokens (`arrow-left`, `arrow-right`, `check`, `chevron-down`, `collapse-all`, `copy`, `edit`, `file-plus`, `file-text`, `folder`, `folder-move`, `folder-plus`, `help-circle`, `links-in`, `links-out`, `logs`, `more-vertical`, `outline`, `panel-left`, `panel-right`, `plug`, `refresh`, `search`, `search-text`, `settings`, `template`, `vault`, `vault-manage`, `workspace`).
5. **Reusable shell utilities:** Use `shell.showContextMenu(clientX, clientY, items)` for context menus, `shell.setStatus(message, tone, undoHandler)` (`"info" | "success" | "error"`) for transient notices, `shell.getPlatformCapabilities()` to gate desktop-only actions (`revealInExplorerSupported`, `folderPickerSupported`), and `shell.on(topic, handler)` to react to shell events (`viewport:changed`, `panel:toggled`, `panel-view:changed`, `theme:changed`, `vault:opened`, `config:changed`, `plugins:changed`) and `core:*` reactive domain events (`core:document:*`, `core:file:*`, `core:folder:*`, `core:vault:*`, `core:config:changed`, `core:plugins:changed`, `core:resync`).
6. **Deterministic teardown and async guards:** Every `register*` call and `shell.on(...)` returns an unregister callback, and every `mount(container)` callback may return a cleanup function or `{ dispose() }`. `activate(context)` MUST return `{ dispose() }` that:
   - aborts an `AbortController` so post-`await` callbacks skip DOM/state mutations after unload or vault switches,
   - clears all timers and listeners, and
   - invokes every disposer returned by `shell.register*` and `shell.on(...)`.
   As a safety net, the App Shell also tracks every `register*` and `shell.on` disposer per plugin and revokes all remaining slots, listeners, and `<link data-plugin-style>` stylesheets in a `try/finally` block on unload even if plugin `dispose()` throws.

## 4. How to Build a Shell UI Plugin (Step-by-Step)

### Step 1: Declare `plugin.nom`

Choose one of two UI entry models:

- **Shell UI plugin** (contributes Viewports, side panels, Ribbon actions, Status bar items, or Settings): export `activate(context)` from `ui.entry` and declare matching `ui_slot` blocks (omit `ui.tag_name`).
- **File-handler-only Web Component plugin** (renders a specific non-`.nom` extension inside an existing workspace, like `pdf`): declare `file_handler` and `ui { entry ... tag_name ... }` with zero `ui_slot` blocks. The shell leaves it lazy until a matching file opens, then mounts `<tag_name>` via `shell.fileViews.mountPluginHostView(...)` and passes `PluginFileHostContext` containing a capability-scoped `transport`, `config`, and plugin-attributed `log` pinned strictly to the handler plugin's own manifest permissions.

Example `plugin.nom` for a Shell UI plugin using Ribbon, Viewport, Left panel, optional Left footer, Right panel, Status bar, and Settings:

```nom
plugin "board-view" {
    name "Board view"
    version "0.1.0"
    description "Displays vault tasks as a column board with filter and details side panels."
    origin "external"
    permissions "config:read" "config:write"

    ui {
        entry "ui/board-view.js"
        styles "ui/board-view.css"
    }

    ui_slot "board-ribbon" {
        region "ribbon"
        title "Board view"
        icon "outline"
        order 40
    }

    ui_slot "board-main" {
        region "viewport"
        title "Board view"
        tabs false
        order 40
    }

    ui_slot "board-filters" {
        region "left_panel"
        title "Filters"
        icon "search"
        default true
        order 10
    }

    ui_slot "board-filter-footer" {
        region "left_panel_footer"
        title "Filter summary"
        order 10
    }

    ui_slot "board-inspector" {
        region "right_panel"
        title "Inspector"
        icon "file-text"
        default true
        order 10
    }

    ui_slot "board-status" {
        region "status_bar"
        title "Board status"
        align "right"
        order 50
    }

    ui_slot "board-settings" {
        region "settings"
        title "Board view"
        order 50
    }
}
```

### Step 2: Implement `activate(context)` and `dispose()`

```js
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Example Author

const VIEWPORT_ID = "board-view:main";

export async function activate(context) {
    const { config, documentObject, log, shell } = context;
    const lifecycle = new AbortController();
    const disposers = [];

    // 1. Region 4 (Ribbon): global app icon activating this plugin's Viewport.
    disposers.push(
        shell.registerRibbonAction({
            icon: "outline",
            id: "board-ribbon",
            isActive: () => shell.getActiveViewportId() === VIEWPORT_ID,
            onClick: () => shell.activateViewport(VIEWPORT_ID),
            order: 40,
            title: "Board view",
            tooltip: "Open Board view",
        })
    );

    // 2. Region 2 (Left panel + optional footer): visible only while VIEWPORT_ID is active.
    disposers.push(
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
        })
    );

    // 3. Region 3 (Right panel): visible only while VIEWPORT_ID is active.
    disposers.push(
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
        })
    );

    // 4. Region 5 (Viewport) + Region 6 (single-surface Titlebar slot).
    disposers.push(
        shell.registerTitlebarItem({
            id: "board-refresh",
            mount(container) {
                const button = documentObject.createElement("button");
                button.type = "button";
                button.className = "btn btn-xs btn-subtle";
                button.textContent = "Refresh";
                container.replaceChildren(button);
                return () => container.replaceChildren();
            },
            order: 10,
        }),
        shell.registerViewport({
            default: false,
            id: VIEWPORT_ID,
            mount(container) {
                const root = documentObject.createElement("section");
                root.className = "board-view-surface";
                const heading = documentObject.createElement("h2");
                heading.textContent = "Board view";
                root.appendChild(heading);
                container.replaceChildren(root);
                shell.setTitlebarTitle("Board view");
                return () => container.replaceChildren();
            },
            order: 40,
            tabs: false,
            title: "Board view",
        })
    );

    // 5. Region 1 (Status bar) and Settings modal (Plugin options).
    disposers.push(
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
                info.textContent = "Options persist in plugin \"board-view\" inside config.nom.";
                container.replaceChildren(info);
                return () => container.replaceChildren();
            },
            title: "Board view",
        })
    );

    // 6. Reactive core events, scoped config reads, and plugin-attributed logging.
    disposers.push(
        shell.on("core:document:updated", () => {
            if (!lifecycle.signal.aborted) {
                void log.debug("board.document_updated");
            }
        })
    );

    const savedOption = await config.get({ kind: "plugin", name: context.plugin.id }, "compact");
    if (!lifecycle.signal.aborted) {
        void log.info("board.activated", { compact: String(Boolean(savedOption)) });
    }

    return {
        dispose() {
            lifecycle.abort();
            for (const disposeEntry of disposers) {
                disposeEntry();
            }
            disposers.length = 0;
        },
    };
}
```

## 5. Reference Core Plugin: `pdf` (`plugins/core/pdf/`)

Reference first-party optional Core plugin demonstrating the complete file-handler Web Component and WASM pipeline:
`plugin.nom` -> `stratomicon-plugin` -> `wasmi` sandbox -> `stratomicon-core` -> Tauri IPC / `stratomicon-plugin://` -> `transport.js` -> vanilla Web Component.

### Layout

```text
plugins/core/pdf/
├── plugin.nom          # Manifest: .pdf handler, binary_atomic sync rules, UI + optional WASM
├── pdf_inspector.wasm  # Compiled wasm32-unknown-unknown artifact (optional at runtime)
├── ui/
│   ├── pdf-viewer.js   # Vanilla Web Component (<stratomicon-pdf-viewer>)
│   └── pdf-viewer.css
└── wasm/
    ├── Cargo.toml      # Zero-dependency standalone Rust WASM crate
    └── src/lib.rs      # Single-pass PDF header/version/page/trailer inspector
```

### Manifest and Sync Rules

- Registers `.pdf` (`application/pdf`) in `view` mode with priority `100`.
- Declares `permissions "config:read" "config:write" "file:read" "sync:rules" "wasm:execute"`.
- Configures declarative sync rules for binary PDFs:
  - `strategy "binary_atomic"`
  - `on_conflict "keep_both"`
  - `watch_external_changes "reload"`
  - `memory_authority "disk_first"`

### UI Component and Graceful Degradation

- `<stratomicon-pdf-viewer>` renders the PDF inside an embedded viewport (`<iframe>` fed through the safe `stratomicon-plugin://` vault asset protocol or base64 Blob URL fallback) and provides an `Open externally` header action.
- All backend calls go strictly through `context.transport.call(...)`.
- When `wasmEnabled` is `true`, the viewer calls `transport.call("invoke_plugin_command", { pluginId: "pdf", command: "inspect_pdf", payload: { relativePath } })` and displays PDF validity, version, estimated page count, and EOF marker status.
- When global WASM is disabled or `pdf_inspector.wasm` is absent, the PDF viewer continues rendering normally and replaces the metadata chips with a muted graceful degradation notice.

### Building and Testing the WASM Module

Run unit tests for the PDF inspector crate:

```bash
cargo test --manifest-path plugins/core/pdf/wasm/Cargo.toml
```

Build the release WebAssembly module and copy it into `plugins/core/pdf/pdf_inspector.wasm`:

```bash
rustup target add wasm32-unknown-unknown
./scripts/build-plugin-wasm.sh
```

Direct Cargo command:

```bash
cargo build --manifest-path plugins/core/pdf/wasm/Cargo.toml --target wasm32-unknown-unknown --target-dir build/wasm --release
cp build/wasm/wasm32-unknown-unknown/release/stratomicon_pdf_inspector.wasm plugins/core/pdf/pdf_inspector.wasm
```

### Packaging as a `.nomp` Archive

Bundle the runtime files (`plugin.nom`, `ui/`, `pdf_inspector.wasm`) into a standalone `.nomp` runtime plugin package under `dist/plugins/`:

```bash
./scripts/pack-plugin.sh plugins/core/pdf
```

## 6. Reference External Example Plugin: `mock-external` (`plugins/examples/mock-external/`)

Minimal pure vanilla JS external plugin example for verifying Stratomicon's external plugin discovery, locked startup state, security warning confirmation dialog, scoped config persistence, and clean teardown.

This plugin stays outside `plugins/core/` and is never included in Stratomicon's Core SHA-256 whitelist.

### Manual Testing Steps

1. Locate the active vault's external plugins folder in **Settings -> Plugins** under **Allow external plugins** (`<vault>/.stratomicon/plugins`).
2. Copy this directory into the vault's external plugins folder (unpacked directory format):

   ```bash
   mkdir -p "<vault>/.stratomicon/plugins"
   cp -r plugins/examples/mock-external "<vault>/.stratomicon/plugins/mock-external"
   ```

   Or package it as a `.nomp` archive and copy the archive instead:

   ```bash
   ./scripts/pack-plugin.sh plugins/examples/mock-external "<vault>/.stratomicon/plugins/mock-external-0.1.0.nomp"
   ```

3. Open (or reopen) the vault with **Allow external plugins** disabled:
   - Verify **Mock external plugin** appears immediately in **Settings -> Plugins** with `External` and `External off` badges and a disabled toggle switch.
   - Verify **Plugin options -> Mock external** does not appear yet.
4. Click **Allow external plugins**:
   - Verify the security warning dialog (`Allow external plugins?`) opens and displays the active vault's `.stratomicon/plugins` path.
   - Click **Cancel** (or press `Escape`) and confirm **Allow external plugins** stays OFF.
   - Click **Allow external plugins** again and confirm **Allow external plugins**.
5. Verify **Mock external plugin** becomes active and **Plugin options -> Mock external** appears in Settings:
   - Click **Record test ping** to verify persistence in `plugin "mock-external"` inside `config.nom` and diagnostic logging under `PLUGIN:mock-external`.
6. Toggle **Allow external plugins** OFF:
   - Verify no warning dialog appears when disabling.
   - Verify **Mock external** unmounts from Settings immediately and returns to the locked `External off` state.
