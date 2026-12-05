# Stratomicon App Window and UI Plugin Framework Specification (v1)

This document defines Stratomicon's six-region vanilla App Shell window layout, Obsidian-aligned desktop Titlebar and Right panel chrome, plugin GUI framework slots, and the mandatory pure-UI Core Base plugin (`app-base`).

Status: **v1**. The frontend uses pure vanilla HTML, CSS, and ES-module JavaScript with a custom minimal UI library and vanilla Web Components for plugin UIs.

## 1. Canonical Window Regions (1 to 6)

The App Shell (`frontend/`) renders a domain-neutral six-region skeleton. No workspace business UI (file explorer, search, document editor, backlinks, outline) is hardcoded into the shell. For a practical plugin walkthrough covering every registration API, icon token, CSS theme variable, and teardown pattern, see [`docs/guides/plugins.md`](../guides/plugins.md).

![Stratomicon six-region App Shell and plugin slot map](../assets/app-shell-layout.svg)

| # | UI name | Slot ID | Owner | Responsibility |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Status bar** | `status_bar` | Shell + plugins | Full-width bottom strip for shell messages, undo actions, plugin status items, and transport/version metadata. |
| 2 | **Left panel** | `left_panel` | Shell container + plugins | Collapsible left side panel with top plugin icon bar (`header`), active view body (`body`), and optional bottom bar (`footer`). |
| 3 | **Right panel** | `right_panel` | Shell container + plugins | Collapsible right side panel symmetric to `left_panel`; its top icon bar shares the top chrome band with pinned desktop window controls when open. |
| 4 | **Ribbon** | `ribbon` | Shell frame + plugins | Far-left vertical icon bar with Left panel toggle (`top`), plugin app entries (`actions`), and shell-owned Vault switcher + Settings (`bottom`). |
| 5 | **Viewport** | `viewport` | Plugin-replaceable surface | Central workspace area completely replaceable by plugins (document workspace, file viewers, or custom views). |
| 6 | **Titlebar** | `titlebar` | Shell chrome + opt-in tabs | Top window band hosting OS drag regions, desktop window controls, Right panel toggle, and opt-in shell tabs when requested by the active Viewport plugin. |

## 2. Obsidian-Aligned Chrome for Titlebar (6) and Right Panel (3)

On desktop (Windows and Linux), the top chrome band maintains a fixed height (`--header-height: 38px`) across the full window width:

- **Left-toggle cell (`ribbon` top):** Left panel toggle button (`[| ]`).
- **Left panel header (`left_panel.header`):** Visible when Left panel is open. Renders plugin view icons registered for `left_panel` plus OS drag space.
- **Titlebar center (`titlebar.center`):**
  - When the active Viewport plugin declares `tabs true`: displays the shell tab strip, `+` new-tab button, OS drag space, tab-list dropdown (`v`), and Right panel toggle (`[ |]`).
  - When the active Viewport plugin declares `tabs false`: hides the tab strip, `+`, and `v` controls while retaining the view title (updatable via `setTitlebarTitle`), the active plugin's `titlebar` slot items (`registerTitlebarItem`, hidden while tabbed mode is active), OS drag space, and Right panel toggle (`[ |]`).
- **Right panel header (`right_panel.header`):** Visible when Right panel is open. Separated from `titlebar.center` by a full-height vertical divider; renders plugin view icons registered for `right_panel` plus OS drag space.
- **Pinned Desktop Window Controls (`titlebar.window`):** Single Minimize, Maximize/Restore, and Close group pinned at the top-right corner of the window frame:
  - When Right panel is open, window controls sit on the right edge of `right_panel.header`.
  - When Right panel is collapsed, `right_panel.header` hides and window controls sit directly next to `[v]` and `[ |]` in `titlebar`.
- **Platform Adaptation:**
  - **Windows and Linux (Tauri desktop):** Frameless custom Titlebar (`decorations: false`) is enabled by default, controlled by `section "app" { option "window_frame" "custom" | "native" }` in `config.nom`. Double-clicking drag regions toggles maximize/restore.
  - **Android (Tauri mobile):** Desktop window controls and OS window dragging are omitted; `left_panel` and `right_panel` start collapsed without mutating persisted `config.nom` preferences, open as mutually exclusive slide-over drawers, and dismiss on viewport tap. Custom `stratomicon-plugin` assets resolve through `http://stratomicon-plugin.localhost` and Core plugins materialize atomically from the compiled binary bundle into app-local storage before SHA-256 whitelist verification.
  - **Standalone browser mode (`stratomicon-server --frontend-dir`):** Desktop window controls and OS dragging are hidden automatically.

## 3. Symmetric Side Panels (2 and 3), Active-Plugin Scoping, and Ribbon (4)

Both `left_panel` and `right_panel` expose identical structure to plugins and share skeleton-owned sizing, active-plugin scoping, and cross-plugin open/closed persistence:

1. **Active Viewport Plugin Ownership & Implicit Usage:** The active Viewport plugin exclusively populates `left_panel`, `right_panel`, `left_panel_footer`, `right_panel_footer`, `viewport`, and `titlebar` (tabs and titlebar plugin items). Plugins do not need to declare panel usage, `tabs: true`, or `ui_slot` blocks ahead of time: simply registering a panel view/footer, supplying `setTabsState(...)`, or calling `registerSettingsSection(...)` activates that surface automatically (only the Core-only `ribbon_bottom` slot requires an explicit manifest `ui_slot` declaration for privilege enforcement). Views and titlebar updates registered by inactive plugins never leak into the active view.
2. **Automatic Side-Panel Disabling & Cross-Plugin Open State:** When the active Viewport plugin (or bare skeleton mode with no active Viewport plugin) contributes no views or footers to `left_panel` or `right_panel`, the App Shell hides that panel, its header, and its resize handle and disables (grays out) its toggle button without mutating the persisted cross-plugin open/closed preference (`app.left_panel_open`, `app.right_panel_open` in `config.nom`). Switching from Plugin A (open) to Plugin C (no panel) hides the panel, and switching from Plugin C to Plugin B (uses panel) restores it open; if closed in Plugin A, switching through Plugin C to Plugin B keeps it closed.
3. **Header (`left_panel.header` / `right_panel.header`):** Active plugin's icon tabs ordered by `order` then `id`, remembering the last selected view per plugin.
4. **Body (`left_panel.body` / `right_panel.body`):** Mounted container for the active plugin's panel view.
5. **Optional Footer (`left_panel_footer` / `right_panel_footer`):** Customizable bottom bar populated by the active plugin; automatically hidden when the active plugin contributes no footer items for that side.
6. **Skeleton Resize Handles & State Persistence:** Each visible panel exposes an inner-edge vertical separator handle (`#left-panel-resize-handle` and `#right-panel-resize-handle`) owned directly by the App Shell skeleton (`frontend/panel_resize.js`). Dragging toward the center viewport widens the panel; dragging away narrows it (`180px` to `640px`, preserving a minimum `280px` central viewport; double-click or `Enter` resets to default width; `Escape` cancels an active drag; hidden in compact `<= 900px` overlay drawer mode). Resized panel widths are session-only and are never persisted, whereas open/closed panel state persists cross-plugin in `config.nom` (`app.left_panel_open`, `app.right_panel_open`) and restores on launch.

Region 4 (`ribbon`) serves as the plugin app bar in the middle (`actions`), where `app-base` and other plugins register one icon per app-style workspace or view, and permanently anchors **Vault switcher** (hover tooltip displaying the active vault name, clicking opens an Obsidian-aligned quick vault switcher popover with active-vault checkmark and `Manage vaults...`, which opens the two-column Manage vaults popup modal featuring the known-vault list with `⋮` context actions for Copy vault ID, Rename, Move, Reveal in system explorer, and Remove from list, enlarged `128px` Stratomicon crystal SVG emblem matching the desktop/mobile app icons, app name, version, Create new vault, Open folder as vault, and placeholder language selector, dismissed via backdrop click or `Escape` with no close buttons) and **Settings** (built-in Appearance/Window frame, File handling, Local server, and unified alphabetical Plugins manager merged alphabetically with Core plugin settings sections, plus a **Plugin options** group rendered only when non-Core plugins register settings via `shell.registerSettingsSection`) at the bottom so recovery, vault selection, and plugin administration remain accessible even when running the bare App Shell skeleton without any UI plugins. Directly above the Vault switcher, Region 4 reserves a Core-only bottom slot (`ribbon_bottom`) accessible exclusively to verified Core plugins declaring `region "ribbon_bottom"` in `plugin.nom`.

In **Settings -> File handling** (`frontend/file_handling_view.js`), users inspect and override handlers for known non-`.nom` extensions only (`.nom` remains strictly native). Registered active plugins are selected automatically unless overridden to **Open externally** (`external`), **None** (`none`), or another active plugin (`plugin:<id>`), persisted per device in `config.nom` (`section "file_handling"`) separately from vault WebDAV sync rules. In the binary fallback view (`frontend/file_views.js`), the metadata card displays the full relative **Folder** path (for example `notes/daily/friday`, or `Vault root` for root files), **Size**, **Detected type**, **Open externally**, and an **Always open externally** checkbox for known extensions.

In **Settings -> Plugins** (`frontend/plugins_view.js`), Core and External plugins appear together in one unified list sorted alphabetically by display title:

- Two top-level toggle switches control **Allow external plugins** (`plugins.allow_external`, showing the active vault's external plugins folder path `<vault>/.stratomicon/plugins` directly below the switch and gating enablement behind a security warning confirmation dialog) and **Allow WASM execution** (`plugins.wasm_enabled`), persisted directly in `config.nom`.
- External plugins detected in `<vault>/.stratomicon/plugins` at vault startup appear immediately in the unified list with their toggle switch locked disabled until **Allow external plugins** is enabled.
- A top search bar (`Search plugins...`) filters the unified list in place.
- Each plugin renders as a compact row (title, one-line description, gear icon button opening the plugin's Settings tab when active, and right-aligned toggle switch locked on for `required true` Core plugins). Clicking the row background outside interactive controls expands the card downward to show origin, risk level, status, declared WASM support mode (`None`, `Optional`, or `Required`), plugin ID/version, permissions, handled extensions, UI regions, and external WASM approve/revoke controls (driven strictly by explicit `wasmApproved` state and hidden while `allow_external` is off or status is `disabled_by_external_policy`).
- Disabling any non-required Core or External plugin immediately unloads its UI module, disposes mounted custom elements (such as `<stratomicon-pdf-viewer>` and its Blob URLs), strips `<link data-plugin-style="<id>">` tags from `document.head`, unmounts registered shell slots, and falls open file tabs back to `BinaryUnsupported` (or restores them when re-enabled).

## 4. Declarative `plugin.nom` Extensions

Manifests remain backward-compatible with v1 (`plugins/core/pdf/plugin.nom`). Additional fields support GUI framework plugins:

- **`required true | false`** (top-level boolean directive, default `false`): Marks a bundled Core plugin as mandatory and always active. External plugins (`origin "external"`) declaring `required true` are rejected with `PluginError::OriginMismatch`.
- **Optional `ui.tag_name`:** Inside `ui { ... }`, `tag_name` is required only for file-handler-only Web Component plugins (plugins declaring `file_handler` without `ui_slot` blocks); general shell UI plugins can omit both `tag_name` and `ui_slot` blocks and register views, panels, tabs, and settings directly at runtime.
- **`ui_slot "<slot_id>" { ... }` blocks** (depth 2 inside `plugin "<id>"`, up to `MAX_MANIFEST_UI_SLOTS = 32` per plugin):
  - `region` (required): `"status_bar"`, `"left_panel"`, `"left_panel_footer"`, `"right_panel"`, `"right_panel_footer"`, `"ribbon"`, `"ribbon_bottom"` (Core-only), `"settings"`, `"viewport"`, or `"titlebar"`.
  - `title` (required): Sentence-case display label or tooltip.
  - `icon` (optional): Validated lowercase icon token identifier.
  - `tag_name` (optional): Validated custom HTML element tag name.
  - `tabs` (optional boolean, default `false`): Enables shell Titlebar tabs when `region "viewport"` is active.
  - `default` (optional boolean, default `false`): Marks the preferred initial contribution for its region.
  - `order` (optional `u32`, default `100`): Deterministic sort weight (lower sorts first).
  - `align` (optional): `"left"` or `"right"` (used by `status_bar` and footer bars).

External plugins declaring `ribbon_bottom`, `log:read`, or `log:manage` are rejected at registry load time (`PluginError::OriginMismatch`), and `frontend/shell_plugins.js` rejects `registerRibbonAction({ placement: "bottom", ... })` for any plugin that is not a verified Core plugin declaring `ribbon_bottom`.

Every activated UI plugin receives `context.log` (`debug`, `info`, `warn`, `error`, `event`) for structured diagnostic events attributed strictly to its verified `PLUGIN:<id>` tag, `context.config` (manifest-checked `config:read`/`config:write` mediation), `context.files` (`moveVaultFile` and `renameFolder`, enforced by both `plugin_sandbox.js` and `CoreApi` against manifest `file:write` permission), a frozen capability-scoped `context.transport` proxy, and `shell.getPlatformCapabilities()` for read-only platform feature detection.

Plugins declaring `ui` or `ui_slot` blocks without `wasm` classify as `RiskLevel::Medium` (`inspectable_script`).

### 4.1 Frontend Plugin Sandbox and Shell Permission Enforcement

The App Shell enforces defense-in-depth permission boundaries across every loaded UI plugin and file-handler Web Component (`frontend/plugin_sandbox.js`, `frontend/shell_plugins.js`, `frontend/file_views.js`):

- **Scoped Transport (`createScopedPluginTransport`):** Every plugin receives a frozen `ScopedPluginTransport` proxy that pins `pluginId` on all plugin-attributed routes (`pluginGetConfig`, `pluginSetConfigOption`, `pluginRemoveConfigOption`, `pluginGetLogs`, `pluginClearLogs`, `pluginLogEvent`, `pluginMoveVaultFile`, `pluginRenameFolder`, `pluginReadVaultFileBase64`, `pluginSaveRawTextFile`, `pluginGetSyncRulesFor`, `invokePluginCommand`, `resolvePluginAssetUrl`), enforces manifest permissions (`config:read`, `config:write`, `file:read`, `file:write`, `log:read`, `log:manage`, `sync:rules`, `wasm:execute`) and verified `core` origin, exposes read-only `hasEventStream`, and strips all Shell-admin methods (trust policy, plugin enablement, vault lifecycle, server lifecycle, unscoped config/log mutations, native file/folder pickers, and desktop window controls). Privileged commands (`set_global_wasm_enabled`, `set_plugin_wasm_approval`, etc.) are also excluded from `transport.call(...)`.
- **File-Handler Web Component Privilege Separation:** When a Viewport plugin (such as `app-base`) mounts a file-handler Web Component through `shell.fileViews.mountPluginHostView`, the App Shell resolves the target handler's own verified descriptor from host state and builds a fresh scoped `transport`, `config`, and plugin-attributed `log` for `PluginFileHostContext`. Mounted Web Components never inherit the caller plugin's permissions (such as `app-base`'s `file:write`).
- **Shell Surface and Event Guards:**
  - `shell.emit` rejects reserved `core:*` topics and shell lifecycle topics (`config:changed`, `file-handlers:changed`, `panel-view:changed`, `panel:toggled`, `plugins:changed`, `theme:changed`, `vault:opened`, `viewport:changed`).
  - Core-only global host actions (`openVault`, `openVaultSwitcher`, `rebuildIndex`, `setTheme`, `toggleTheme`) throw for non-Core plugins.
  - Custom global DOM IDs (`elementId`, `paneElementId`, `tabElementId`) are honored only for verified Core plugins and ignored for External plugins.
  - Duplicate viewport IDs and duplicate settings section IDs are rejected; External `registerViewport({ default: true })` cannot displace an active Core default viewport.
  - `setStatus`, `setPanelOpen`, `activatePanelView`, `showContextMenu`, `activateViewport`, `openSettings`, and `closeSettings` enforce active-owner / own-resource guards for non-Core plugins.
  - `shell.isModalOpen()` reports whether a Shell modal overlay (Settings, Vault manager, External plugins warning) is open so plugins suspend global shortcuts and scoped context menus cleanly; titlebar tab right-clicks route through `ShellTabsState.onContextMenu(tabId, event)` without plugins inspecting Shell tab DOM.
- **Host-Tracked Teardown and Load Locking:** The plugin manager tracks every `register*` and `shell.on` disposer per plugin, runs them in reverse order inside a `try/finally` block on unload (even when plugin `dispose()` throws or omits manual cleanup), cleans up stylesheets when `activate()` is missing or fails, and guards concurrent reloads with an in-flight `loadingPlugins` set.
- **CSS Ownership Isolation:** `frontend/styles.css` holds only Shell chrome and host fallback rules (including standalone `.raw-text-editor`); Core plugins own all plugin-specific selectors inside their own stylesheets (`app-base.css`, `app-log.css`, `pdf-viewer.css`).

## 5. Mandatory Core Base Plugin (`plugins/core/app-base/`)

`app-base` is a pure vanilla JS/CSS first-party Core plugin (`origin "core"`, `required true`, zero WASM) loaded through the exact same runtime discovery and asset protocol (`stratomicon-plugin://plugins/app-base/...` or `/api/plugins/app-base/assets/...`) as `plugins/core/pdf/`.

All domain processing stays inside `stratomicon-core` behind `CoreApi`; `app-base` communicates strictly through `context.transport` and `context.shell`:

- **`viewport` (`nom-workspace`, `tabs true`, `default true`):** Tabbed `.nom` workspace with a single mode toggle button (labeled `Edit` in Display mode and `Display` in Edit mode), an independent `Raw` source toggle button, and an always-visible two-step `Delete` button. Existing `.nom` documents open in read-only **Display** mode (clean, readable layout with selectable text, inline interlinks whose display text copies cleanly, interactive checklist checkboxes, and no add-tag, add-block, reorder, or move controls); newly created documents open in **Edit** mode, sharing identical header, tag-pill, and resting block metrics to avoid layout shift while enabling inline filename-as-title renaming, borderless `heading` blocks, tag/block editing with debounced auto-save, drag handles, and path moves. Toggling **Raw** displays a framed `.nom` source view with a fixed-height (`34px`) in-frame top status/error bar, synchronized line-number gutter with active-line highlight, and error highlight backdrop: read-only (selectable/copyable) in Display mode, and manual-save only in Edit mode (`Save` button / `Ctrl+S`, `Format` button / `Shift+Alt+F`, `Revert` button, fixed-width `Saved`/`Unsaved` badge, clickable `Spaces: N` indicator opening Settings -> **Editor**, selection count, and dedicated Raw Edit context menu). Raw `.nom` Edit mode never auto-saves on input debounce, focus loss, visibility hide, or mode/tab switches (blocking unsaved leave until `Save` or `Revert`), while live error evaluation runs continuously without modifying layout geometry: syntax diagnostics render inside an absolute full-bleed overlay over the reserved `34px` top bar (displaying a line/column badge, message, and clickable `Go to error` jump button) so zero layout shift occurs and line 1 stays unobstructed. Raw Edit supports `Tab` (default `4` spaces, configurable `1..=8`), `Shift+Tab`, multi-line indent/outdent, brace-aware `Enter` and `}` auto-indent, and configurable auto-formatting on save while preserving cursor line and scroll position. Whenever a `.nom` file is invalid (on open, reload, external corruption, or edit), the workspace forces **Raw** mode, highlights both the affected line numbers and the exact error character range (`<mark class="raw-error-mark">`), and locks the **Raw** toggle button and `Raw .nom view` context-menu item until all errors are fixed; explicit `Save` (`Ctrl+S`) permits saving faulty `.nom` files. Also hosts view sub-header navigation (history back/forward, kind/ID chips), New tab screen, and core-managed vault file hosting (`.nom`, local `external_open` OS handoff, plugin-handled files like `pdf`, raw UTF-8 text with auto-save, and binary fallback showing full relative `Folder` plus `Always open externally` for known extensions).
- **`settings` (`editor-settings`):** Registers the **Editor** section inside Settings (`shell.registerSettingsSection`, sorted alphabetically with built-in and Core sections) configuring `section "editor"` in `config.nom`: **Tab width** (`1` to `8` spaces, default `4`), **Auto-format `.nom` on save** (default enabled), **Smart auto-indent** (default enabled), and a Raw edit shortcuts reference card.
- **`left_panel`:** `files` (vault file/folder tree with hidden file extensions in display labels and tabs, `ERR` error badges for unindexed invalid `.nom` files that open directly in locked Raw mode, pointer drag-and-drop file moves onto folders or vault root via `file:write`-checked `plugin_move_vault_file`, inline extension-free file renaming and inline folder renaming via `Rename` context menu or `F2` backed by `file:write`-checked `plugin_rename_folder`, desktop-only `Reveal in system explorer` right-click action gated by `revealInExplorerSupported`, no `Move` context-menu entry, plus create drawers and toolbar) and `search` (full-text and kind filter search).
- **`right_panel` (Obsidian-style separate icon views):** `backlinks` (incoming backlinks with filter), `outgoing-links` (outgoing interlinks with filter), and `blocks-outline` (clickable blocks outline with filter).
- **`ribbon` (`workspace`, `default true`):** Single Workspace app icon activating `nom-workspace` with active-state highlighting, leaving the ribbon clear for other plugins to place their own app icons; file creation, template creation, and search live in `left_panel`.
- **`status_bar`:** Vault index summary (`docs · blocks · links`).

Without `app-base` (or if another plugin replaces `viewport`), the App Shell operates cleanly as a minimal GUI framework skeleton with functioning Titlebar window controls, disabled unused panel toggles, Vault switcher, and shell Settings.

To launch `stratomicon-app` (or `stratomicon-server --frontend-dir frontend`) directly in bare App Shell skeleton mode without loading any `app-*` Core plugins (`app-base`, `app-log`, and any future `app-*` Core plugins, while keeping non-`app-` Core plugins such as `pdf` and any vault External plugins active), set `STRATOMICON_DISABLE_APP_PLUGINS=1` (also accepts `true`, `yes`, or `on`, case-insensitive):

```bash
STRATOMICON_DISABLE_APP_PLUGINS=1 cargo run -p stratomicon-app
```

## 6. Core Diagnostic Log Viewer Plugin (`plugins/core/app-log/`)

`app-log` is a mandatory pure vanilla JS/CSS first-party Core plugin (`origin "core"`, `required true`, permissions `config:read`, `config:write`, `log:read`, `log:manage`, zero WASM) authorized in `stratomicon-app`'s compile-time Core plugin SHA-256 whitelist:

- **`settings` (`diagnostics-settings`):** Registers the **Diagnostics** section inside Settings (`shell.registerSettingsSection`) controlling core `section "logging"` options in `config.nom`. When `app-log` is not loaded, no Diagnostics or logging UI controls appear in Settings, while `section "logging"` remains editable directly in `config.nom`.
- **`ribbon_bottom` (`log-ribbon`, icon `logs`):** Mounts directly above the Vault switcher inside `#ribbon-bottom-actions` only when `logging.enabled` is true in `config.nom`. Disabling logging removes the button and exits the log viewer back to the default Viewport.
- **`viewport` (`app-log:log-viewer`, `tabs false`):** Renders session metadata, entry/warning/error counters, minimum level selector, Core subsystem and plugin filter pills, text search, Copy filtered/Copy all, Scroll to bottom with auto-follow, and Clear log controls backed by `CoreApi` ([`docs/specs/logging.md`](logging.md)). Because `app-log` registers no `left_panel` or `right_panel` views, both side panels hide and their toggle buttons disable while viewing logs without altering persisted open/closed panel preferences.

## 7. Reactive Core Event Delivery and Vault Lifecycle Teardown

The App Shell maintains a single `transport.subscribeEvents(...)` stream (Tauri IPC `stratomicon://core-event` or HTTP SSE `GET /api/events`) and re-broadcasts normalized envelopes to UI plugins through `shell.on(...)` (`core:event`, `core:vault:closing`, `core:vault:closed`, `core:vault:opened`, `core:vault:registry_changed`, `core:document:created`, `core:document:updated`, `core:document:moved`, `core:document:deleted`, `core:folder:created`, `core:folder:renamed`, `core:file:changed`, `core:file:moved`, `core:index:rebuilt`, `core:config:changed`, `core:plugins:changed`, `core:logs:updated`, `core:logs:cleared`, and `core:resync`). See [`docs/specs/core-state-events.md`](core-state-events.md).

- **Vault transition cleanup:** On `vault_closed`, the App Shell disposes every loaded external UI plugin (removing its `<link data-plugin-style>` tags and slot registrations) and resets vault context before incoming vault plugins activate on `vault_opened`.
- **Dirty-draft protection (`app-base`):** Coalesced reactive refreshes update the file tree, search panel, backlinks, outline, and status bar automatically when documents, folders, or vault files change via HTTP API, MCP, or future sync/watchers. Active open documents reload automatically when clean; unsaved local edits are preserved behind a non-destructive reload banner (`#external-change-banner`).
- **Reactive log console (`app-log`):** Reacts to `core:logs:updated`, `core:logs:cleared`, `core:config:changed`, and `core:plugins:changed`, keeping interval polling strictly as a fallback when `transport.hasEventStream` is false.
