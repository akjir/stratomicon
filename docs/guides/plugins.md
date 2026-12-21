# Stratomicon Plugin Development and App Shell Guide

This guide explains how plugins integrate with Stratomicon's seven-region App Shell, which panels and surfaces plugins can populate, the rules governing ownership and isolation, and how to build, package, and verify reference Core and External plugins. Normative contracts live in [`docs/specs/strat-ui-framework-spec-0.1.0.md`](../specs/strat-ui-framework-spec-0.1.0.md) ([`0.2.0-draft`](../specs/strat-ui-framework-spec-0.2.0-draft.md)), [`docs/specs/strat-ui-design-spec-0.1.0-draft.md`](../specs/strat-ui-design-spec-0.1.0-draft.md), [`docs/specs/strat-plugin-spec-0.3.0.md`](../specs/strat-plugin-spec-0.3.0.md), [`docs/specs/strat-document-spec-0.1.0.md`](../specs/strat-document-spec-0.1.0.md), [`docs/specs/strat-config-spec-0.8.0.md`](../specs/strat-config-spec-0.8.0.md), [`docs/specs/strat-core-state-events-spec-0.1.0.md`](../specs/strat-core-state-events-spec-0.1.0.md), and [`docs/specs/strat-logging-spec-0.1.0.md`](../specs/strat-logging-spec-0.1.0.md).

## 1. Visual Overview of the Seven-Region App Shell

Stratomicon's App Shell (`frontend/`) provides a domain-neutral seven-region window frame plus a Settings modal. Plugins render workspace UI strictly inside shell-managed containers without modifying shell chrome directly.

![Stratomicon seven-region App Shell and plugin slot map](../assets/app-shell-layout.svg)

Plain-text layout map (Regions `1` to `7`):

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
| App  |                   || [lazy file_handler Web Component] ||                              |
| App  |                   || min size: 280px x 180px           ||                              |
|      |                   ||===================================||                              |
| ---- |                   || 7. Bottom panel (active Viewport) ||                              |
| Core |                   || header (optional): [tab1] [tab2]  ||                              |
| only | ----------------- || body: resizable OR plugin-fixed   || ---------------------------- |
|      | left_panel_footer || dynamic show/hide: plugin only    || right_panel_footer           |
| ---- | (optional)        || (no Shell btn; terminals/tasks)   || (optional)                   |
| Vlt  +-------------------++-----------------------------------++------------------------------+
| Gear |   Side handles: 180..640px | Bottom handle: 120..480px or plugin-locked/sized          |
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
    VP -->|"when plugin owns active viewport"| BP["Region 7: bottom_panel"]
    VP -->|"when plugin owns active viewport"| TB["Region 6: titlebar (tabs / title / slot)"]
```

## 2. Shell Regions, Panels, and Registration Reference

| Region | Slot ID (`plugin.nom`) | Registration API (`context.shell`) | Visibility Scope | Ordering Rule | Restrictions |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Status bar** | `status_bar` | `registerStatusItem(spec)` | Global (all active plugins) | `order` asc, then ASCII `id` | Splits by `align: "left" \| "right"` (default `"right"`). Shell owns status text, Undo, and transport badge. |
| **2. Left panel** | `left_panel` | `registerPanelView("left", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Full-height left column. Header tabs render in Region 6. Auto-hides and disables toggle if active plugin registers zero views and zero footers. |
| **2. Left footer** | `left_panel_footer` | `registerPanelFooter("left", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Hidden automatically when active plugin registers no left footer items. |
| **3. Right panel** | `right_panel` | `registerPanelView("right", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Full-height right column symmetric to Left panel. Header shares top chrome with desktop window controls when open. |
| **3. Right footer** | `right_panel_footer` | `registerPanelFooter("right", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Hidden automatically when active plugin registers no right footer items. |
| **4. Ribbon (main)** | `ribbon` | `registerRibbonAction(spec)` | Global (all active plugins) | `order` asc, then ASCII `id` | Default `placement: "top"`. Place one app-level icon per workspace or major view. |
| **4. Ribbon (bottom)** | `ribbon_bottom` | `registerRibbonAction({ placement: "bottom", ... })` | Global (Core plugins only) | `order` asc, then ASCII `id` | **Core-only.** Requires `origin core` AND an explicit `ui_slot` declaring `region ribbon_bottom` in `plugin.nom`. |
| **5. Viewport** | `viewport` | `registerViewport(spec)`, `setViewportSplit`, `setFocusedViewportPane`, `getFocusedViewportPane`, `isViewportSplit`, `getViewportLayout` | Single active owner (up to 2 split panes) | Default flag, then `order`, then `id` | Mounts `{ container, paneId }` inside `#viewport-pane-left-host` (and `#viewport-pane-right-host` when `splittable: true` and split is active). Switching viewports runs all mounted pane cleanup handles, collapses split, and swaps Regions 2, 3, 6, and 7. |
| **6. Titlebar** | `titlebar` | `setTabsState`, `setTitlebarTitle`, `registerTitlebarItem` | Active Viewport plugin only | `order` asc, then ASCII `id` | Tab strip (`tabs: true` or non-null `setTabsState`) splits in sync with vertical viewport split (`#tab-strip` / `#tab-strip-right`), supports pointer tab drag-and-drop (`onMoveTab`), and hides `#titlebar-surface-header`. Inactive plugin calls are ignored. |
| **7. Bottom panel** | `bottom_panel` | `registerPanelView("bottom", spec)` | Active Viewport plugin only | `order` asc, then ASCII `id` | Sits between Regions 2 and 3 directly below Region 5 and above Region 1. Optional multi-view header tab bar, no separate footer. **No Shell toggle button**: the plugin dynamically shows/hides it via `setPanelOpen("bottom", ...)` and chooses user-resizable (`120..480px`) or plugin-locked/designed sizing. Currently unused by bundled Core plugins (intended for IDE terminals or TierTask task creation). |
| **Settings modal** | `settings` | `registerSettingsSection(spec)` | Global (Settings modal) | Alphabetical by `title` | Cannot reserve `"appearance"`, `"file_handling"`, `"server"`, or `"plugins"`. Core merges into top list; External renders under **Plugin options**. |

## 3. Rules Plugins Must Follow

### Active-Viewport Ownership and Implicit Activation

1. **Single Viewport owner:** Exactly one registered Viewport is mounted inside `#viewport-host` at any time. Its owning plugin exclusively populates `left_panel`, `left_panel_footer`, `right_panel`, `right_panel_footer`, `bottom_panel`, `viewport`, and `titlebar`.
2. **No cross-plugin panel leakage:** Views, footers, tabs, titles, and titlebar items registered by inactive plugins stay detached while another plugin owns the active Viewport. Calling `shell.setTabsState(...)` or `shell.setTitlebarTitle(...)` from an inactive plugin is a no-op.
3. **Last-selected panel memory:** The shell remembers the last selected Left panel view, Right panel view, and Bottom panel view per plugin ID (`default: true` selects the initial tab; otherwise the first view by `order`, then `id`).
4. **Implicit surface activation:** Plugins do not need to declare `ui_slot` entries in `plugin.nom` before calling `registerPanelView`, `registerPanelFooter`, `registerViewport`, `registerRibbonAction` (`placement: "top"`), `registerStatusItem`, `registerTitlebarItem`, or `registerSettingsSection`. Declaring `ui_slot` blocks in `plugin.nom` is still recommended so **Settings -> Plugins** displays the plugin's UI regions accurately and the loader knows to activate the UI module eagerly.
5. **Core-only `ribbon_bottom` enforcement:** External plugins cannot declare `region ribbon_bottom` (rejected at parse/load with `PluginError::OriginMismatch`) and cannot call `registerRibbonAction({ placement: "bottom", ... })` (throws in `shell_plugins.js`). Shell-owned **Vault switcher** and **Settings** stay pinned below `ribbon_bottom`.

### Side-Panel and Bottom-Panel Availability, Resizing, and Responsive Rules

1. **Automatic side-panel disabling (`left`, `right`):** If the active Viewport plugin contributes neither views nor footers to `"left"` or `"right"`, the shell hides that panel, its Titlebar header, and its resize handle, and disables its toggle button (`[| ]` or `[ |]`).
2. **Cross-plugin side-panel open persistence:** Disabling an unused side panel never overwrites `app.left_panel_open` or `app.right_panel_open` in `config.nom`. Switching from Plugin A (panel open) to Plugin C (no panel) hides the panel; switching next to Plugin B (uses panel) restores it open.
3. **Plugin-managed dynamic visibility for Bottom panel (`bottom`, no Shell button):** Like the side panels, `bottom_panel` can be dynamically shown and hidden via `shell.setPanelOpen("bottom", true | false)` (and queried via `shell.isPanelOpen("bottom")` / `panel:toggled`), and auto-hides whenever the active Viewport plugin registers zero bottom views. However, the App Shell exposes **no toggle button** for `bottom_panel` and persists no global `section "app"` flag for it; the plugin itself provides its own trigger (button, command, or shortcut) and persists any open/closed preference inside its own `plugin "<id>"` scope in `config.nom`.
4. **Skeleton-owned resizing and plugin-locked Bottom sizing (desktop `> 900px`):**
   - **Side panels (`left`, `right`):** The shell owns `#left-panel-resize-handle` and `#right-panel-resize-handle` (`180px` to `640px`, default `260px` left / `264px` right, reserving at least `280px` central Viewport width). Dragging and keyboard controls (`ArrowLeft`/`ArrowRight` by `16px`, `Shift` by `48px`, `Home`/`End`, `Enter` or double-click to reset, `Escape` to cancel) update `--left-panel-width` and `--right-panel-width` (persisted per vault on desktop inside disposable `workspace_state.json` when `app.restore_workspace_state` is enabled, never in `config.nom`). Plugins must not mutate those CSS properties directly.
   - **Bottom panel (`bottom`):** Supports both user resizing (`resizable: true`, default: top-edge `#bottom-panel-resize-handle` from `120px` to `480px`, default `220px`, keyboard `ArrowUp`/`ArrowDown` `16px`/`48px`, `Home`/`End`, `Enter`/double-click reset, `Escape` cancel, session-only `--bottom-panel-height`) **and** plugin-locked or plugin-designed sizing (`resizable: false`, hiding the handle and rendering the plugin's declared or intrinsic design height). In both modes, the App Shell clamps the height so the central Viewport preserves at least `180px` height.
5. **Compact and Android drawer mode (`<= 900px` or Android):** Left and Right panels start collapsed on launch without mutating `config.nom`, while Bottom panel stays plugin-toggled. All three open as mutually exclusive slide-over drawers or a bottom sheet (`min(270px, calc(100vw - 42px))` for side drawers), and tapping the visible Viewport dismisses any open drawer/sheet (emitting `panel:toggled`). Resize handles and desktop window controls hide automatically.
6. **Bottom panel implementation status:** Region 7 (`bottom_panel`) is currently unused by bundled Core plugins (`app-base`, `app-log`, `mermaid`, `pdf`); its runtime wiring in `stratomicon-plugin` and `frontend/` follows [`docs/specs/strat-ui-framework-spec-0.1.0.md`](../specs/strat-ui-framework-spec-0.1.0.md).

### Titlebar Modes (Tabbed vs Single-Surface) and Vertical Viewport Split

- **Pane-aware Viewport mounting:** Every `shell.registerViewport({ id, title, tabs, splittable, mount({ container, paneId }), onFocusPane?(paneId) })` receives a frozen `{ container, paneId }` context (`"left"` or `"right"`). Non-splittable viewports (`splittable: false`, default) mount only `"left"`. Splittable viewports (`splittable: true`) control vertical splits directly via `shell.setViewportSplit(true | false, { focusPane?, ratio? })`, `shell.setFocusedViewportPane("left" | "right")`, `shell.getFocusedViewportPane()`, `shell.isViewportSplit()`, and `shell.getViewportLayout()`. Avoid duplicate DOM element IDs across `"left"` and `"right"` panes (for example, prefix right-pane IDs with `"right-"` or scope selectors to `container`).
- **Tabbed Viewport (`tabs: true` or non-null `setTabsState`):** Shows `#tab-strip` (and `#tab-strip-right` during a vertical split), per-pane `+` (`onNewTab(paneId)`), and per-pane `v` tab-list popovers. Provide `{ panes: { left: { activeTabId, tabs }, right?: { activeTabId, tabs } | null }, onActivate(paneId, tabId), onClose(paneId, tabId), onContextMenu(paneId, tabId, event), onMoveTab({ sourcePaneId, tabId, targetIndex, targetPaneId }), onNewTab(paneId) }` via `shell.setTabsState(...)` (legacy flat tab objects throw `TypeError`). Clicking a tab focuses its pane and invokes `onActivate(paneId, tabId)`; middle-clicking or clicking `×` invokes `onClose(paneId, tabId)` without stealing focus; right-clicking invokes `onContextMenu(paneId, tabId, event)`; dragging a tab emits `onMoveTab(...)` for within-pane reorder, cross-pane move, or dropping onto the right half of an unsplit splittable viewport.
- **Single-surface Viewport (`tabs: false` and `tabsState === null`):** Hides tab controls and displays `#titlebar-surface-header` (and `#titlebar-surface-header-right` when split), showing the per-pane Viewport title (updatable via `shell.setTitlebarTitle(title, paneId?)`) plus any widgets registered via `shell.registerTitlebarItem({ id, mount, order?, pane?: "left" | "right" })`.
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
   - `context.files`: `copyVaultFile`, `deleteVaultFile`, `deleteFolder`, `moveFolder`, `moveVaultFile`, and `renameFolder` (requires `file:write`).
   - `context.log`: `debug`, `info`, `warn`, `error`, `event` (always available to active plugins and file-handler Web Components; core stamps verified `PLUGIN:<id>`).
   - `context.state`: `isEnabled`, `load`, `save`, `clear`, `markDirty`, `registerProvider`, `runRestore` (always available to active UI plugins; persists disposable non-synced per-vault JSON session state inside `workspace_state.json` under `<plugin_id>` with bounded quotas and automatic fallback when `app.restore_workspace_state` is enabled).
   - `context.transport`: frozen `ScopedPluginTransport` exposing only operations allowed by the plugin's manifest permissions (plus read-only `hasEventStream`, pinned own-plugin workspace state calls, and own-plugin `resolvePluginAssetUrl`).
   - `context.ui`: deeply frozen built-in `stratomicon-ui` (`version: "1.0.0"`) UI kit namespace (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `splitWorkspace`, `theme`) backed by `frontend/stratomicon-ui/` and host-loaded `stratomicon-ui/stratomicon-ui.css` (`.skit-*` classes). Injected into `activate(context)`, `.nom` handler Web Components, and file-handler Web Components. See [`docs/guides/ui-kit.md`](ui-kit.md) for practical recipes and [`docs/specs/strat-ui-kit-spec-0.1.0-draft.md`](../specs/strat-ui-kit-spec-0.1.0-draft.md) for normative contracts.

#### Permission Enforcement Matrix

Every manifest permission is enforced at both the frontend sandbox (`frontend/plugin_sandbox.js` / `frontend/shell_plugins.js`) and the Rust backend (`stratomicon-plugin` / `stratomicon-core` `CoreApi`):

| Manifest permission | Origin restriction | Rust backend gate | Frontend sandbox / Shell gate | Unlocks |
| :--- | :--- | :--- | :--- | :--- |
| `config:read` | Core or External | `CoreApi::plugin_get_config_*` | `context.config.get` / `pluginGetConfig` | Read module and plugin sections in `config.nom` (and WASM payload injection). |
| `config:write` | Core or External | `CoreApi::plugin_set_config_option` / `plugin_remove_config_option` | `context.config.setOption` / `removeOption` | Mutate own `plugin "<id>"` scope (plus Core-owned `app-base` -> `editor`, `app-log` -> `logging`). |
| `file:read` | Core or External | `CoreApi::plugin_read_vault_file_base64` | `openVaultFile`, `listEntities`, `getEntity`, `listVaultFiles`, `readVaultFileBase64`, `resolveVaultFileUrl`, `openFileExternally` | Read vault `.nom` entities, listings, raw assets, and binary previews. |
| `file:write` | Core or External | `CoreApi::plugin_move_vault_file`, `plugin_rename_folder`, `plugin_save_raw_text_file` | `context.files.*`, `createEntity`, `saveEntity`, `saveRawNomFile`, `saveRawTextFile`, `deleteEntity`, `createFolder` | Create, edit, move, rename, or delete vault files and folders. |
| `sync:rules` | Core or External | `PluginRegistry::sync_rules_for`, `CoreApi::plugin_get_sync_rules_for` | `getSyncRulesFor` / `pluginGetSyncRulesFor` | Contribute and query file-type synchronization rules. |
| `wasm:execute` | Core or External (External requires opt-in approval) | `PluginRegistry::invoke_command` (`PluginTrustPolicy` + `wasm_approved`) | `invokePluginCommand` (own `pluginId` only) | Execute declared sandboxed `wasmi` guest commands. |
| `log:read` | **Core-only** (`OriginMismatch` for External) | `CoreApi::plugin_get_logs` | `pluginGetLogs` | Read the full unified diagnostic log buffer. |
| `log:manage` | **Core-only** (`OriginMismatch` for External) | `CoreApi::plugin_clear_logs` | `pluginClearLogs` | Clear memory buffer and delete local daily log files. |
| *(none required)* | Core or External | `CoreApi::record_plugin_log` (rate-limited, sanitized) | `context.log.*` / `pluginLogEvent` | Emit structured log events stamped `PLUGIN:<own_id>`. |
| *(none required)* | Core or External | `CoreApi::plugin_{get,save,clear}_workspace_state` (active check, `256 KiB` Core / `64 KiB` External quota) | `context.state.*` / `plugin{Get,Save,Clear}WorkspaceState` | Persist and restore disposable per-vault plugin UI session state under `plugins.<own_id>` (zero secrets). |

2. **Shell surface and event boundaries:**
   - `shell.emit` blocks reserved `core:*` and shell lifecycle topics (`config:changed`, `file-handlers:changed`, `panel-view:changed`, `panel:toggled`, `plugins:changed`, `session-state:changed`, `shell:external-file-drop`, `theme:changed`, `vault:opened`, `viewport:changed`, `viewport:focus-changed`, `viewport:split-changed`, `viewport:split-ratio-changed`).
   - Core-only host actions (`openVault`, `openVaultSwitcher`, `rebuildIndex`, `setTheme`, `toggleTheme`) throw for External plugins.
   - Custom global DOM IDs (`elementId`, `paneElementId`, `tabElementId`) are accepted only from verified Core plugins; duplicate viewport IDs and duplicate settings section IDs are rejected; External `default: true` viewports cannot displace an active Core default viewport.
   - Non-Core plugins may call `setStatus`, `setPanelOpen`, `activatePanelView`, `showContextMenu`, `setViewportSplit`, `setFocusedViewportPane`, and `closeSettings` only while owning the active Viewport, may call `activateViewport` only for their own viewports, and may call `openSettings(tabId)` only for their own settings section (or without a tab ID).
   - Check `shell.isModalOpen()` before acting on document-level `keydown` shortcuts or plugin-container `contextmenu` handlers so Shell modals are never disrupted.
3. **Safe DOM construction only:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function`. Build nodes inside your mounted `container` with `context.documentObject.createElement(...)`, `textContent`, and `replaceChildren(...)`.
4. **Theme, design system, and icon reuse:** Follow [`docs/specs/strat-ui-design-spec-0.1.0-draft.md`](../specs/strat-ui-design-spec-0.1.0-draft.md) (`STRAT-UI-*`) for color roles, tonal surface hierarchy, typography, concentric shapes, states, and canonical block card archetypes. Style UI strictly with Stratomicon CSS custom properties (`--bg`, `--workspace-bg`, `--chrome-bg`, `--surface`, `--surface-alt`, `--surface-hover`, `--border`, `--border-subtle`, `--text`, `--text-muted`, `--accent`, `--accent-soft`, `--success`, `--success-soft`, `--warn`, `--warn-soft`, `--danger`, `--danger-soft`, `--template`, `--template-soft`, `--shadow-popover`, `--radius`, `--radius-sm`, `--font-sans`, `--font-mono`) so Dark and Light modes stay consistent. Keep plugin-specific CSS classes inside your plugin's own stylesheet rather than relying on another plugin's classes. Request shell SVG icons via `shell.createIcon(name, extraClass)` using canonical tokens (`arrow-left`, `arrow-right`, `check`, `chevron-down`, `close`, `collapse-all`, `copy`, `edit`, `file-plus`, `file-text`, `folder`, `folder-move`, `folder-plus`, `help-circle`, `links-in`, `links-out`, `logs`, `more-vertical`, `outline`, `panel-left`, `panel-right`, `plug`, `refresh`, `search`, `search-text`, `settings`, `split-vertical`, `template`, `vault`, `vault-manage`, `workspace`).
5. **Reusable shell utilities and `context.ui`:** Use `context.ui` (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `splitWorkspace`, `theme`; walkthrough in [`docs/guides/ui-kit.md`](ui-kit.md)) for composable `STRAT-UI` widgets, style scoping, live token snapshots, domain-agnostic dual-pane workspaces, selection, pointer drag-and-drop, optional-shell overlays, and shortcut controllers styled automatically via `stratomicon-ui.css`. Use `shell.showContextMenu(clientX, clientY, items)` for context menus, `shell.setStatus(message, tone, undoHandler)` (`"info" | "success" | "error"`) for transient notices, `shell.getPlatformCapabilities()` to gate desktop-only actions (`revealInExplorerSupported`, `folderPickerSupported`), `shell.nomViews` to resolve and mount `.nom` `entity_handler`/`block_handler` Web Components, `transport.getActiveSchema()` to inspect active `STRAT-RULESET 0.5.0` rules, and `shell.on(topic, handler)` to react to shell events (`viewport:changed`, `viewport:focus-changed`, `viewport:split-changed`, `panel:toggled`, `panel-view:changed`, `theme:changed`, `vault:opened`, `config:changed`, `plugins:changed`) and `core:*` reactive domain events (`core:entity:*`, `core:file:*`, `core:folder:*`, `core:vault:*`, `core:config:changed`, `core:plugins:changed`, `core:resync`).
6. **Deterministic teardown and async guards:** Every `register*` call and `shell.on(...)` returns an unregister callback, and every `mount(container)` callback may return a cleanup function or `{ dispose() }`. The host also injects a read-only `context.signal` (`AbortSignal`) that aborts automatically on unload or cancelled activation. `activate(context)` MUST return `{ dispose() }` that:
   - guards post-`await` callbacks with `context.signal.aborted` (or a child `AbortController`) so unloaded callbacks skip DOM/state mutations after unload or vault switches,
   - clears all timers and listeners (for example passing `{ signal: context.signal }` to `addEventListener`), and
   - invokes every disposer returned by `shell.register*` and `shell.on(...)`.
   As a safety net, the App Shell aborts `context.signal` and runs all tracked `register*` and `shell.on` disposers plus `<link data-plugin-style>` removal in a `try/finally` block on unload even if plugin `dispose()` throws.

## 4. How to Build a Shell UI Plugin (Step-by-Step)

### Step 1: Declare `plugin.nom`

Choose one of two UI entry models:

- **Shell UI plugin** (contributes Viewports, side panels, Ribbon actions, Status bar items, or Settings): export `activate(context)` from `ui.entry` and declare matching `ui_slot` blocks (omit `ui.tag_name`).
- **Handler-only Web Component plugin** (renders a specific non-`.nom` extension or `.nom` entity/block inside an existing workspace, like `pdf`): declare `file_handler`, `entity_handler`, or `block_handler` plus `ui { entry ... tag_name ... }` with zero `ui_slot` blocks. The shell leaves it lazy at startup until a matching file, entity, or block opens, then imports its hash-scoped module URL (`?v=<sha12>`), mounts `<tag_name>`, and passes a capability-scoped host context pinned strictly to the handler plugin's own manifest permissions.

- **`.nom` entity/block handler plugin (`STRAT-PLUGIN 0.3.0`):** Declare `ruleset_file` (optional when overriding existing directives) plus `entity_handler` and/or `block_handler` blocks pointing to custom Web Component tag names, and omit `ui.tag_name`. Ruleset-only plugins that omit `ui` and handler blocks still work immediately inside `app-base` through its `ActiveSchema`-driven generic view (`schema_form_view.js`).

Example `NOM 1.0.0` (`STRAT-PLUGIN 0.3.0`) `plugin.nom` for a Shell UI plugin using Ribbon, Viewport, Left panel, optional Left footer, Right panel, Bottom panel, Status bar, Settings, a `STRAT-RULESET 0.5.0` schema file, custom `.nom` entity/block handlers, and a `config_section` tier policy:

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

### Step 3: Persist Disposable Per-Vault Session State (`context.state`)

Use `context.state.registerProvider(...)` to persist ephemeral per-vault UI state (active view, filters, open tabs, scroll offsets) separately from durable preferences in `config.nom`. Never store secrets, tokens, or unsaved document buffers in `context.state`:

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

Call `context.state.markDirty()` whenever user interaction changes restorable state (the Shell debounces and batches writes every `450 ms` and flushes before vault switches, page hide, or app exit). If a Viewport requires a runtime precondition before restoring (for example a feature toggle), pass `canRestore: () => isFeatureEnabled` to `shell.registerViewport(...)`. If `restore(entry)` returns `false`, throws, or rejects, the Shell logs a warning, calls `resetToDefault()`, clears only your plugin's broken entry, and isolates sibling plugins.

## 5. Blueprint: Authoring `.nom` Block-Handler Plugins (Optional Core and External)

Follow this reusable blueprint (codified in [`docs/decisions/0001-plugin-tiers-and-vendored-assets.md`](../decisions/0001-plugin-tiers-and-vendored-assets.md)) whenever integrating an external tool, rendering engine, or custom `.nom` building block without bloating `STRAT-DOC` (`app-base/rulesets/document.nom`).

### 5.1 Three-Tier Plugin Classification

1. **Tier 1 (Mandatory Core, `origin core`, `required true`):** Essential app skeleton plugins (`app-base`, `app-log`). Only Tier 1 `app-base` owns unprefixed `STRAT-DOC` directives (`document`, `template`, `text`, `heading`, `properties`, `checklist`, `callout`, `code`).
2. **Tier 2 (Optional Core, `origin core`, `required false`):** First-party bundled extensions (`mermaid`, `pdf`) that users can enable or disable freely in **Settings -> Plugins**, remain lazy until used, and stay outside `STRAT-DOC`.
3. **Tier 3 (External, `origin external`):** User-installed plugins under `<vault>/.stratomicon/plugins/` (unpacked directory or `.nomp` archive), gated by **Allow external plugins** and strict `<plugin_id>_*` namespace rules (`STRAT-RULESET-010`).

### 5.2 Directive Naming and Portability

- Every Optional Core (Tier 2) and External (Tier 3) building block or entity MUST use `<plugin_id>_<noun>` naming (for example `mermaid_diagram`, `acme_kanban`) rather than unprefixed `STRAT-DOC` names.
- Never add optional or external blocks to `docs/specs/strat-document-spec-*.md` or `plugins/core/app-base/rulesets/document.nom`. Ship a dedicated `rulesets/<domain>.nom` (`STRAT-RULESET 0.5.0`) declared via `ruleset_file` in `plugin.nom`.
- Because Tier 2 and Tier 3 plugins share the exact same `plugin.nom`, `ruleset_file`, `block_handler`, and `.nomp` packaging format, an Optional Core plugin can be packaged with `./scripts/pack-plugin.sh` and distributed externally without changing any `.nom` document data.

### 5.3 Vendoring Offline Third-Party Assets (`vendor/`)

Plugins that bundle third-party browser libraries MUST work 100% offline with zero CDN fetches or build steps:

1. Place verbatim upstream distribution files strictly under `<plugin-root>/vendor/` (never inside `frontend/` or `plugins/core/app-base/`). Prefer ESM split chunks over monolithic multi-megabyte bundles so every single file stays well below `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`) and total runtime files stay below `MAX_ARCHIVE_ENTRIES` (`512`).
2. Bundle the upstream license text (for example `vendor/LICENSE-<pkg>`) and a machine-readable `vendor/THIRD_PARTY_NOTICES.json` listing `name`, `version`, GPL-3.0-compatible `spdxLicense` (`0BSD`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `MIT`, `MPL-2.0`), `licenseFile`, `https://` `sourceUrl`, and exact lowercase SHA-256 digests for every non-manifest/non-license file in `vendor/`.
3. Verify integrity and caps with `python3 scripts/check-rules.py` (which enforces `THIRD_PARTY_NOTICES.json` SHA-256 matches, SPDX allowlist, and size/file-count caps automatically).

### 5.4 Zero-Footprint Isolated Runtime and Lazy Teardown

WebViews retain imported ES modules in the main document's ES Module Map for the lifetime of the window. Any plugin bundling a heavy third-party JS runtime (above ~100 KiB):

1. MUST NOT import its heavy runtime from `ui/<entry>.js` in the main App Shell realm.
2. MUST execute the runtime inside an on-demand hidden sandboxed `<iframe>` (`sandbox="allow-scripts allow-same-origin"`, off-viewport with `visibility: hidden`, never `display: none` when SVG `getBBox()` layout measurement is required), authenticating via a per-iframe 128-bit cryptographic nonce and communicating over a private `MessageChannel` `MessagePort`.
3. MUST export `disposePluginRuntime()` and `trimPluginMemory()` from `ui.entry`:
   - `frontend/lazy_plugin_runtime.js` tracks lazy `file_handler`, `entity_handler`, and `block_handler` modules exporting these hooks.
   - Disabling the plugin, reloading on `packageSha256` change, or unloading the shell invokes `disposePluginRuntime()`, closing the `MessagePort`, navigating `iframe.src = "about:blank"`, detaching the `<iframe>`, and clearing caches so WebView GC reclaims 100% of the runtime heap.
   - Background `visibilitychange` memory trimming, vault close, and zero-mounted-block idle timers invoke `trimPluginMemory()`.
4. MUST sanitize any markup returned from the sandbox (for example `DOMParser` `image/svg+xml` + explicit tag/attribute/CSS allowlist sanitization + `document.importNode`) before mounting into the workspace DOM without `innerHTML`.

### 5.5 `NomPluginContext` Contract and Unsupported-Block Fallbacks

Mounted `.nom` `entity_handler` and `block_handler` Web Components receive a frozen `NomPluginContext`:

- `context.signal`: Per-mount `AbortSignal` aborted synchronously before `disconnectedCallback()` and `disposePluginRuntime()` on unmount, tab switch, `vault_epoch` change, or plugin disablement.
- `context.resolveAssetUrl(relativePath)`: Resolves a plugin-contained asset URL pinned to `plugin.id` and `?v=<sha12>` (`packageSha256`).
- `context.nom.theme`: Active App Shell theme (`"dark"` or `"light"`), propagated in place via `updateNomContext` when `theme:changed` fires so active inline editors preserve input DOM nodes, focus, and cursor position.
- `context.nom.onRegisterCardChrome("framed" | "default")`: Opts a resting block card into the canonical Framed Block Card standard ([`docs/specs/strat-ui-design-spec-0.1.0-draft.md`](../specs/strat-ui-design-spec-0.1.0-draft.md#82-canonical-nom-block-card-archetypes-and-framed-block-standard-strat-ui-014), matching `code` blocks with a single outer border, flush `--surface` header, `--surface-alt` body/chip, and zero double borders) while keeping standard padded `.block-card-editing` chrome in Edit mode.
- `context.nom.onRegisterCommitMode("ctrl-enter" | "enter")`: Synchronizes the inline editor footer `Done` button tooltip for multiline editors.
- `data-nom-plain-input="true"`: HTML attribute on verbatim `<input>`/`<textarea>` controls suppressing prose formatting items (`Bold`, `Italic`, `Inline code`, `Insert interlink`) in right-click context menus.
- **Zero-exfiltration sandbox & SVG encapsulation:** Isolated render `<iframe>` HTML pages MUST declare `<meta http-equiv="Content-Security-Policy">` blocking outbound network, image, media, and form fetches, guard queued renders with a monotonic runtime generation against post-dispose respawns, sanitize returned SVG/CSS on the host (normalizing CSS comments and CSS backslash escapes, scoping internal SVG `id` attributes uniquely per mount, and handling HTML5 `<br>`/`<hr>` `<foreignObject>` labels cleanly), and mount SVGs inside an open `ShadowRoot` to trap `<style>` and `@keyframes`.
- **Disabled and unsupported blocks:** When a plugin is disabled or absent, `app-base` never loses `.nom` content (`NOM-EXT-001`). Instead, `schema_form_view.js` queries `shell.nomViews.resolveInactiveBlockHandler` / `resolveInactiveEntityHandler` and displays a distinct dashed notice banner identifying the disabled plugin (name, ID, status badge, and one-click **Open plugin settings** button) or missing `<plugin_id>` prefix above the preserved raw fields.

### 5.6 Reference Optional Core Block Plugin: `mermaid` (`plugins/core/mermaid/`)

First-party optional Core plugin (`origin core`, `required false`, zero manifest permissions, zero WASM, zero `ui_slot`s) implementing this blueprint for [Mermaid](https://mermaid.js.org/):

```text
plugins/core/mermaid/
├── plugin.nom                  # Manifest: rulesets/mermaid.nom + block_handler mermaid_diagram
├── README.md                   # Schema and offline vendor reproduction instructions
├── rulesets/
│   └── mermaid.nom             # STRAT-RULESET 0.5.0: mermaid_diagram (body, optional caption)
├── ui/
│   ├── mermaid-block.js        # <stratomicon-mermaid-block> (Shadow DOM SVG + disposePluginRuntime/trimPluginMemory)
│   ├── mermaid-block.css       # Theme-token styles (.mermaid-block-*)
│   ├── mermaid_engine.js       # On-demand hidden iframe + MessageChannel + monotonic generation guard + LRU cache
│   ├── mermaid_svg_sanitize.js # Pure DOMParser SVG/CSS sanitizer (escape decoding, HTML5 <br>, per-mount ID scoping)
│   ├── mermaid-sandbox.html    # Isolated render realm HTML (strict zero-exfiltration CSP, zero inline scripts)
│   └── mermaid-sandbox.js      # Lazy vendor/mermaid.esm.min.mjs loader + DOMPurify tag restrictions inside iframe realm
└── vendor/
    ├── THIRD_PARTY_NOTICES.json # SHA-256 manifest for all 110 vendored ESM files
    ├── LICENSE-mermaid          # MIT license for mermaid@12.4.1
    ├── mermaid.esm.min.mjs
    └── chunks/mermaid.esm.min/
```

Package `mermaid` as a standalone `.nomp` archive using:

```bash
./scripts/pack-plugin.sh plugins/core/mermaid
```

## 6. Reference Core Plugin: `pdf` (`plugins/core/pdf/`)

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
- When `wasmEnabled` is `true`, the viewer calls `transport.call("invoke_plugin_command", { pluginId: "pdf", command: "inspect_pdf", payload: { relativePath } })` (the `wasmi` ABI v2 guest streams the PDF in fixed `64 KiB` chunks via `stratomicon_host::{file_size, read_file_slice}` with `O(1)` RAM) and displays PDF validity, version, estimated page count, and EOF marker status.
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

## 7. Reference External Example Plugin: `mock-external` (`plugins/examples/mock-external/`)

Minimal pure vanilla JS external plugin example (with `STRAT-PLUGIN 0.3.0` `plugin.nom` and a bundled `STRAT-RULESET 0.5.0` schema in `rulesets/config.nom`) for verifying Stratomicon's external plugin discovery, locked startup state, security warning confirmation dialog, active-plugin ruleset compilation, scoped config persistence, and clean teardown.

This plugin stays outside `plugins/core/` and is never included in Stratomicon's Core SHA-256 whitelist.

### Manual Testing Steps

1. Locate the active vault's external plugins folder in **Settings -> Plugins** under **Allow external plugins** (`<vault>/.stratomicon/plugins`, created automatically when creating or opening a vault).
2. Copy this directory into the vault's external plugins folder (unpacked directory format):

   ```bash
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
