# Stratomicon UI Framework and App Shell Specification

**Version:** 0.15.0
**Status:** Active (Internal Architecture)
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This document specifies Stratomicon's **Tile App Shell** (`frontend/`), its three-region outer chrome, Binary Space Partitioning (BSP) tiling stage with flat zero-reparent DOM projection, per-window container-responsive mini-shell, single-window vs multi-window plugin lifecycle, uniform Core and External plugin isolation boundaries, entity-blind capability routing, disposable `version: 2` session persistence, and desktop/mobile adaptation across **Windows, Linux, and Android** (iOS architecturally considered via Tauri v2, untested; macOS out of scope).

For visual design tokens, contrast, radii, stacking tiers, and `.nom` block archetypes, see [UI Design Language](strat-ui-design-spec.md). For the built-in plugin UI library (`context.ui`), see [UI Kit](strat-ui-kit-spec.md). For normative plugin manifest, permission, and `<iframe sandbox="allow-scripts">` `plugin-bridge/1` RPC contracts, see [STRAT-PLUGIN](strat-plugin-spec.md). For non-expert visual walkthroughs and diagrams, see [`docs/guides/tile-shell-architecture.md`](../guides/tile-shell-architecture.md) and [`docs/guides/plugins.md`](../guides/plugins.md).

## 1. Core Architectural Invariants

1. **Three-Region Outer Skeleton:** The App Shell owns only three structural regions (**Region A: Ribbon**, **Region B: Top Bar**, **Region C: Tiling Stage**) plus Shell-owned overlays (Vault switcher/manager, Settings modal, Fast Switcher and Unified Command Palette, `#startup-error-screen` recovery overlay, context menus, confirmation/prompt/custom dialogs, and bottom-right Undo toasts). The legacy seven-region shell (`Status bar`, global `Left panel`, global `Right panel`, global `Bottom panel`, global `Titlebar` tabs, single-active `Viewport`) is discarded.
2. **100% Pure Core Plugins and Zero Shell Hardcodes:** `frontend/` contains zero hardcoded Core plugin routing or domain entity/block assumptions (retaining only a one-way legacy session-state alias table migrating saved `app-base` entries into `app-docs` on upgrade). `plugins/core/app-docs/`, `plugins/core/app-sync/`, `plugins/core/app-log/`, `plugins/core/app-images/`, `plugins/core/app-gallery/`, and `plugins/core/app-pdf/` register exclusively through the same public `context.shell`, `windowContext.windowShell`, `context.ui`, and `context.state` abstractions exposed to every plugin. No Core-only DOM ID injection (`paneElementId`, `tabElementId`, `elementId`) exists.
3. **Bare Skeleton Independence (`STRATOMICON_DISABLE_APP_PLUGINS=1`):** Excluding mandatory `required true` Core shell plugins yields a fully functional bare Tile Shell where Workspaces `1..9`, Vault creation/switching/management, Settings, External plugins, Declarative views, and Top Bar chrome continue operating without errors.
4. **Zero-Reparent Flat DOM Projection:** Logical BSP split trees live strictly in JavaScript state (`tiling/bsp_tree.js`, `tiling/layout_solver.js`). Every live `WindowShell` mounts as a direct flat child of `.tile-stage-windows` positioned via integer-exact coordinates. Background workspaces and non-focused windows in Maximum Mode remain mounted with `visibility: hidden; pointer-events: none; inert = true; aria-hidden = "true"`. Splitting, dragging, swapping, moving across workspaces, or maximizing NEVER reparents DOM nodes and NEVER reloads sandboxed external `<iframe>` plugins.
5. **Single Active View per Tile Window (No Internal Tabs):** Each BSP leaf hosts exactly one window instance with one active view plus per-window Back/Forward navigation history (no Shell-level window tab stacking and no internal document tab bar inside `app-docs`). Opening multiple documents side-by-side spawns additional tiled windows. Dropping a dragged window onto a tile's center zone (`0.24..0.76`) swaps the two windows.
6. **Isolation with Freedom:** External JS UI plugins execute strictly inside `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256-pinned CSP, `connect-src 'none'`, zero host DOM/token/Tauri access) over authenticated `plugin-bridge/1` `MessageChannel` RPC, while still receiving host-injected `stratomicon-ui.css`, safe-DOM `context.ui` (19 builders), synchronized theme and reduced-motion datasets, Command Palette registration, full `windowShell` header and drawer coordination, and in-place crash-card `"Retry plugin"` / `handle.retry()` recovery without reparenting the tile. Verified Core plugins (`origin core`, compile-time SHA-256 whitelisted) execute directly in the App Shell realm (`CoreIntegrated`) for zero-latency editing while obeying the exact same public plugin abstractions. Declarative-only plugins execute zero JavaScript (`DataModelOnly`).

## 2. Three-Region Outer Shell Skeleton

![Tile App Shell three-region layout and per-window mini-shell](../assets/app-shell-layout.svg)

### 2.1 Region A: Ribbon (`frontend/tiling/ribbon_bar.js`, `frontend/tiling/ribbon_drag.js`)

- **Desktop / Tablet (`>= 640px`):** Fixed far-left vertical launcher rail (`44px` wide, `data-ribbon-placement="left"`).
- **Mobile (`< 640px`):** Automatically relocates into a `54px` **Bottom Navigation Bar** (`data-ribbon-placement="bottom"`) with compact text labels, reclaiming reading width and improving thumb reach.
- **Pinned Fast Switcher Trigger (`#tile-ribbon-top` / `#tile-ribbon-switcher-btn`):** Permanently anchored at the top-left of the vertical Ribbon (and far-left leading edge of the mobile Bottom Bar), visually separated from plugin icons by a subtle divider and never draggable or reorderable. Clicking it opens the **Fast Switcher** anchored directly beside the Ribbon trigger on desktop/tablet (and as a bottom sheet on `< 720px` mobile); opening via keyboard shortcuts (`Alt+P` or `Alt+Shift+P`) opens the Fast Switcher / **Unified Command Palette** centered.
- **Top Launcher List:** Sorted by persisted `device_only` `app.ribbon_order` first and then deterministically by default `(order, id)`. Renders one launcher per registered `window` type (with `placement == "top"` and `ribbonVisible !== false`) and `ribbon_action`, plus every active zero-code declarative `.nom` view (`shell/declarative_views.js`). Window types declaring `placement == "none"` (`ribbonVisible: false`, such as `app-images:viewer`) omit a Ribbon icon and open via authoritative file-handler routing or explicit launch. Multi-window launchers display an open-window counter badge (`2`, `3`, ...) and active-workspace focus accent; single-window launchers display an active highlight dot/bar when open.
- **Zone-Scoped Drag-and-Drop Reordering (`frontend/tiling/ribbon_drag.js`):**
  - Users drag plugin icons within their zone (top launchers/actions within `#tile-ribbon-actions`, Core-only bottom plugins within `#tile-ribbon-bottom-plugins`) on both the vertical left rail and the horizontal mobile bottom bar (`6px` activation threshold, `.tile-drag-ghost` pill, `--accent` insertion line, `240ms` post-drop click suppression, `Escape`/`blur`/unload cancellation). Static anchored Shell buttons (`Switcher`, `Vault`, `Settings`) are never draggable.
  - Reordered positions persist in `device_only` `app.ribbon_order` (`window:<plugin_id>:<type_id>` and `action:<plugin_id>:<action_id>`) inside `config.nom`, surviving restarts, vault switches, and `app.restore_workspace_state = false`.
  - Disabling a plugin (directly, via `DisabledByDependency` cascade, or by tightening external/WASM policy) atomically deletes its saved entries from `app.ribbon_order` so re-enabling it returns it to default `(order, id)` placement after any remaining custom-ordered items; switching vaults unloads external plugins without disabling them and preserves their saved order.
- **Ribbon Launch Policy (`1A`):**
  - `window_mode: "multi"` (`singleton: false`): Click spawns a new independent window instance in the active workspace (splitting the focused tile along its longest axis). `Shift+Click` also spawns a new instance.
  - `window_mode: "single"` (`singleton: true`): Hard cap of at most 1 live instance across all workspaces (`1..9`). Click (and `Shift+Click` / `spawnWindow`) focuses the existing instance, switching to its workspace if needed; spawns the single instance only when none exists.
- **Utility & Core Bottom Zone:**
  - Core-only `placement: "bottom"` launchers (such as `app-log` when `logging.enabled == true`) mount directly above the anchored Shell footer controls.
- **Anchored Shell Footer (Always Present):** Vault switcher button (`Vault`, opening the Vault switcher popover and Vault manager) and Settings button (`Settings`, opening the Settings modal).

### 2.2 Region B: Top Bar (`frontend/tiling/top_bar.js`)

Single compact horizontal bar (`38px` desktop, `44px` mobile):

1. **Left Cluster (Workspaces `1..5 -> 9` and Presets):**
   - Five workspaces (`1..5`) are always visible on startup; clicking `+` expands workspaces up to `MAX_WORKSPACES = 9` (`2B`).
   - Occupied workspaces show a live indicator and window count; active workspace highlights with `--accent`.
   - Double-clicking a workspace pill renames it inline (`<= 24` chars, persisted in `workspace_state.json`).
   - Right-clicking a workspace pill opens a workspace context menu (`Rename workspace`, `Balance splits`, `Swap with workspace`, `Save layout preset`, `Apply layout preset` / delete saved preset up to `MAX_LAYOUT_PRESETS = 8`, and `Close all windows`).
   - Every workspace pill exposes `[data-workspace-drop-target="<id>"]` so dragging any window header onto a pill transfers that window into the target workspace cleanly, and hovering an inactive workspace pill for `450 ms` during a cross-window data transfer switches to that workspace while keeping the transfer session active.
2. **Center Cluster (Passive Active Window Title, Mobile Cycle & Frameless OS Drag):**
   - **Passive Active Window Title (`#tile-active-window-pill`):** Displays `<icon> <window title>` (without a window counter or button chrome) blended quietly into the Top Bar. Because it is non-interactive, clicking or double-clicking it participates naturally in frameless desktop OS window dragging/maximize (`app.window_frame == "custom"`). Fast Switcher (`Alt+P`) and the **Unified Command Palette** (`Alt+Shift+P` or typing `>` inside Fast Switcher, backed by `shell/command_registry.js`) open centered from keyboard shortcuts or anchored next to the pinned Ribbon top-left trigger when clicked.
   - **Mobile Prev/Next Window Cycle Controls:** On compact/mobile viewports (`< 720px`) with multiple windows in the active workspace, compact prev/next buttons (`.tile-mobile-cycle-btn`) beside the active window title cycle directly between open tiles without opening the switcher sheet.
   - **Frameless OS Drag Spacer:** On desktop Tauri (`app.window_frame == "custom"`), empty space initiates native OS window dragging (`startWindowDragging`) and double-click toggles OS maximize (`toggleWindowMaximize`).
3. **Right Cluster (Status Pills, SSE Connection Pill, Icon-Only Layout & Utility Controls, OS Window Controls):**
   - **Plugin Top Bar Status Pills (`region top_bar`, `8A`):** Compact status/sync/conflict indicators (for example `app-sync`'s live WebDAV sync and conflict status pill) sorted by `(order, id)`.
   - **SSE Connection Status Pill:** In HTTP transport mode (`transport/http_sse.js`), displays a clickable `Reconnecting...` or `Disconnected` status pill immediately before the icon control groups whenever `onConnectionStateChange` reports degraded connectivity; clicking triggers `reconnectNow()`. Hidden when connected or on Tauri IPC.
   - **Workspace Layout Icon Group (`.tile-topbar-icon-group`, icon-only `28x28` buttons):**
     - **Layout Mode Toggle (`Alt+M`):** Single icon-only button cycling Tiled (neutral `grid` icon, default) vs Maximized (`--accent`-highlighted `maximize` icon; displays `--warn` amber highlight when `Auto-max` engages below `720px` or on overflow).
     - **Balance Split Ratios (`Alt+B`):** Desktop/tablet icon-only button (`balance` icon, hidden on mobile `< 720px`) resetting all split ratios in the active workspace to `0.5`.
     - **Header Visibility Toggle (`6B`, `Alt+H`):** Desktop/tablet icon-only button (hidden on mobile `< 720px`) toggling desktop window headers between `pinned` (default, neutral `eye` icon, `aria-pressed="false"`) and `auto` (`hover-reveal`, `--accent`-highlighted `eye-off` icon, `aria-pressed="true"`, persisted via `app.window_header_mode` in `config.nom`).
   - **Global Utility Icon Group (`.tile-topbar-utility-group`, separated by `1px` vertical divider):** Icon-only **Shortcuts (`?`)** and **Theme toggle (Dark / Light; `"system"` follows OS `prefers-color-scheme` via Settings)**.
   - **Pinned Desktop OS Window Controls (`114px` = `3 x 38px`):** Minimize, Maximize/Restore, and Close controls displayed only on desktop Tauri with `app.window_frame == "custom"` (hidden in native frame mode, browser debug mode, and Android).

### 2.3 Region C: Tiling Stage & Transient Toasts (`frontend/tiling/stage.js`, `frontend/tiling/toasts.js`)

- **Flat Window Layer (`.tile-stage-windows`):** Direct flat container holding all live `WindowShell` root elements across all workspaces.
- **Interactive Split Gutters (`.tile-stage-gutters`):** Projected from internal BSP split nodes (`6px` desktop gap, `8px` wide `>= 1600px`). Dragging a gutter updates that split node's ratio clamped to `[0.15, 0.85]` while enforcing child minimum dimensions. Double-clicking a gutter resets its ratio to `0.5`.
- **Drop-Zone Preview Overlay (`.tile-drop-preview`):** Highlights exact 6-zone drop destinations during window drag:
  - Target tile edges (`left`, `right`, `top`, `bottom`, outer `24%` strip): splits that leaf on the dropped edge.
  - Target tile center (`24%..76%` inner box): **swaps** the dragged window and target window (`3A`).
  - Top Bar workspace pill: moves the window to the target workspace.
  - Dragging with `Alt+Drag` from anywhere inside a window initiates window drag identically to grabbing its header grip.
- **Empty Workspace Launchpad (`.tile-empty-launchpad`):** Displayed when the active workspace contains zero windows, offering one-click launcher cards for all registered Window Types.
- **Bottom-Right Floating Toast Host (`.tile-toast-host`, `8A`):** Replaces the removed global Status bar for transient operation notices (`info`, `success`, `warn`, `error`) with optional inline `Undo` actions (for example after closing or moving a window or balancing splits).
- **External OS File Drop (`tauri://drag-*`):** Host Tauri drag listeners hit-test `(clientX, clientY)` against active visible `leafRects` to highlight the target tile and forward dropped paths cleanly to the owning window or vault import handler.
- **Cross-Window Typed Data Transfer (`frontend/shell/data_transfer.js`, `frontend/shared/data_transfer.js`):** Host-brokered typed drag-and-drop between any two tiled windows (Core or sandboxed External `<iframe>`). Enforces explicit target opt-in via `windowShell.registerDropTarget` (strict default-deny), two-stage privacy (hover offers omit `payload` and strip `samePluginMeta` across different plugins; the frozen `payload` is delivered only after `onDragOver` accepts and the user drops), mutual exclusion with tile window dragging and OS external file drops, Top Bar workspace pill `450 ms` hover-switch (retaining a source iframe with `.is-transfer-keepalive-hidden` without `inert` until drop or cancel so pointer capture survives workspace switches), and deterministic cancellation on `Escape`, blur, host modal open, `vault_epoch` mismatch, or source window close.

### 2.4 Theme Polarity, Motion, Live i18n, Startup Recovery, and Android Back Stack

- **System Theme, Reduced Motion, Overlay Tokens, Focus Rings, and Radial Context Menu:** Settings (`frontend/views/settings.js`, `frontend/views/radial_menu_editor.js`, `shell/host_observers.js`) supports `global.theme = "dark" | "light" | "system"` (reacting live to OS `prefers-color-scheme`, pairing polarity-aware `--backdrop` and `--scrim` shell overlay tokens with consistent `:focus-visible` keyboard focus rings across Shell chrome and Core plugins), `app.reduced_motion = "system" | "reduce" | "no-preference"` (`data-motion="reduce"` disabling transitions and indeterminate animations across Shell CSS, `stratomicon-ui`, and sandboxed external iframes), and built-in Kando-style radial pie context menus (`shared/radial_layout.js`, `shared/radial_gesture.js`, `shared/radial_menu.js`, `shared/radial_menu_config.js`, `shell/context_menu_host.js`) configured in `Settings -> Context menu` via `device_only` `app.context_menu_mode` (`classic`, `radial_default` with `Shift+Right-Click` classic fallback, or `radial_trigger` keeping normal right-click classic and opening a custom radial menu via `app.radial_menu_trigger`), `app.radial_marking_mode` (single-stroke drag-release plus zig-zag/dwell submenu commits), and a container-responsive interactive visual radial menu configurator (`@container (max-width: 620px)` single-column collapse, fluid SVG ring canvas, and `"Discard changes"` toolbar reset for unsaved edits) persisted in bounded device-local `<app_local_data_dir>/context_menus.json` (`MAX_CONTEXT_MENUS_FILE_BYTES = 128 KiB`, up to `16` profiles, `8` slices/ring, depth `4`).
- **Live Internationalization (`frontend/shared/i18n.js`):** Zero-dependency translation catalog supporting `en`, `en-GB`, and `de` (`SUPPORTED_LANGUAGES`) that translates Shell chrome, modals, Settings (`settings_nav.js` ARIA tablist arrows), shortcuts, and notifications live when `global.language` changes without restarting the app.
- **Startup Recovery Screen (`#startup-error-screen`, `frontend/shell/dom.js`):** If initial transport or core bootstrap fails, the splash dismisses into a persistent accessible recovery overlay providing `"Retry connection"` (with in-flight locking) and `"Copy error details"` fallback instead of hanging on the splash icon.
- **Settings Vault Maintenance:** `Settings -> General` exposes the vault-level `"Rebuild SQLite index"` action alongside theme, motion, language, window header mode, and workspace restoration controls.
- **Android Hardware Back Dismissal Stack (`window.__stratomiconHandleBack`):** Registered by `shell/host.js` (`createAndroidBackHandler` in `shell/overlays.js`), dismissing the top-most active layer in deterministic order (context menu -> popover -> vault switcher -> tile overflow menu -> Fast Switcher / Command Palette -> shortcuts modal -> Shell dialog -> external-plugins warning -> Settings modal -> Vault subview / Vault manager -> focused tile narrow-width overlay drawers) and returning `true` when consumed or `false` to let Android handle exit.
- **Modal Focus Trapping and Plugin Diagnostics:** Host modals (Vault, Settings, Fast Switcher, Shortcuts, overlays) enforce `Tab` / `Shift+Tab` focus traps via `shared/dom.js` (`attachModalFocusTrap`) with `inert` background isolation. Settings -> Plugins (`views/plugins.js`, `views/plugins_trust.js`) exposes a `"Reload plugins"` action and surfaces plugin load/runtime error diagnostics directly on plugin cards.

## 3. Per-Window Container-Responsive Mini-Shell (`frontend/tiling/window_shell.js`)

Every tiled window instance wraps plugin content in a standardized `WindowShell` with `isolation: isolate` and CSS container queries (`container-name: tile-window-frame` on the outer frame, `container-name: tile-window-body` on the body):

1. **Window Header (`31px` desktop / `40px` `touch-bar` mobile):**
   - **Desktop `pinned` (`app.window_header_mode == "pinned"`, default):** Always visible above the body.
   - **Desktop `hover-reveal` (`app.window_header_mode == "auto"`):** Hidden at rest (`opacity: 0; pointer-events: none`), revealing smoothly on hover over a `14px` invisible top edge sensor (`.tile-window-hover-sensor`) or keyboard focus inside the header (`:focus-within`). Focused tile displays a subtle `1px` `--accent` border so active focus is always unmistakable at rest.
   - **Coarse-Pointer / Mobile (`touch-bar`):** Always visible `40px` bar with touch-friendly buttons.
   - **Header Contents:** Drag grip + icon (`setIcon`) + live title (`setTitle`) + optional subtitle (`setSubtitle`) + dirty indicator dot (`setDirty`) + optional mono badge (`setHeaderBadge`) + conditional Left/Right/Bottom drawer toggle buttons (rendered ONLY when that window registers `>= 1` view on that side) + optional plugin header actions + maximize/restore + overflow `⋮` menu (drawer toggles, Split right, Split below, Flip split direction, Maximize/Restore, Move to WS `1..N`, Close window) + close button (`×`).
   - **Progressive Compaction (`@container tile-window-frame`):**
     - `<= 459px`: hides `.tile-window-grip`, `.tile-window-subtitle`, `.tile-window-max-btn`, and `.tile-window-bottom-toggle` (remaining accessible via `⋮`).
     - `<= 319px`: hides `.tile-window-left-toggle` and `.tile-window-right-toggle` into `⋮`, keeping icon, title, badge, `⋮`, and close accessible.
2. **Opt-In Per-Window Drawers (`left`, `right`, `bottom`):**
   - Plugins opt into drawers dynamically per window via `windowShell.registerDrawerView("left" | "right" | "bottom", { id, title, icon, order, default, mount(container, drawerCtx) })`. Mounted drawer views remain alive across tab switches (`hidden = true` when inactive) to preserve input and scroll state.
   - **Per-Window-Type Latest Toggle Inheritance:** `TileWorkspaceStore` tracks the latest Shell-toggled drawer open/closed flags (`leftOpen`, `rightOpen`, `bottomOpen`) per window `typeId` (bounded by `MAX_TRACKED_DRAWER_TYPES = 128`). Only explicit Shell drawer toggles (header toggle buttons, window `⋮` action menu items, `Alt+[`/`Alt+]`/`Alt+/` shortcuts, and overlay scrim/dismiss closes) update the tracked state for the sides whose open state actually changed; programmatic plugin `windowShell.setDrawerOpen(...)` calls, drawer resizes, tab switches, window focus/close/open transitions, Undo/Redo, and layout presets never overwrite it. Newly spawned windows inherit the latest tracked open/closed flags for their `typeId` while starting with default drawer sizes and default active tabs.
   - Multi-view drawers automatically render an adaptive tab switcher header (`.tile-drawer-tabs`) that displays full icon+label tabs when all labels fit (`data-tab-mode="full"`), switches smoothly to an auto-fitting icon grid (`data-tab-mode="icon-only"`) with full `title`/`aria-label` tooltips when narrower so zero views are ever clipped or hidden, and supports WAI-ARIA roving `tabindex` with `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation. External sandboxed iframe drawers wrap tabs cleanly (`flex-wrap: wrap`) with identical keyboard navigation.
   - **Container-Responsive Docked vs Overlay Switching (`tiling/window_shell.js` + `tiling/responsive_policy.js`):**
     - Tile width `>= 760px`: both Left and Right drawers may dock inline simultaneously (clamped so the central `.tile-window-surface` preserves `>= 250px`).
     - Tile width `520px..759px`: at most one side drawer docks inline at a time; opening the opposite side closes the first.
     - Tile width `< 520px`: Left and Right drawers automatically convert to **window-scoped slide-over overlays** (`position: absolute; z-index: 10`) dimmed by a local `.tile-drawer-scrim` scoped strictly to that single window (never dimming sibling tiles!).
   - Docked drawers include internal drag resize handles (`160px..360px` width for Left/Right, `100px..340px` height for Bottom).
3. **Desktop Hover-to-Focus and Iframe Focus Tracking:**
   - Desktop hover-to-focus is opt-in via `device_only` `app.window_hover_focus` (default `false`, configurable in `Settings -> Appearance` as `"Focus window on hover"`). When enabled in **Desktop Tiled Mode** (`effectiveMode === "tiled"`, non-Android, fine pointer, non-mobile breakpoint), moving a mouse pointer (`pointerType === "mouse"`, zero pressed buttons, changed viewport coordinates, focused OS window) onto any visible tile window immediately transfers shell and DOM focus (`focusTile` with `preventScroll: true`) to that window so Shell `Alt+*` and window hotkeys act on the hovered window without clicking first.
   - Hover-to-focus is strictly disabled when `app.window_hover_focus` is `false` (default), in Maximum Mode (`maximized-user` and `maximized-auto`), on Android, on coarse-pointer/mobile viewports, during any active modal, context menu, popover, tile action menu, window/gutter/drawer drag, or cross-window transfer, and on stationary cursor coordinates after layout changes, swaps, workspace switches, overlay dismissal, or exiting Maximum Mode.
   - Host `window` `"blur"` detection paired with `WeakMap<HTMLIFrameElement, string>`, host-verified `pointerover` on tiled `<iframe>` elements, and authenticated `plugin-bridge/1` `"sandbox:focus"` messages keep enclosing tile focus and active workspace MRU order synchronized for sandboxed external plugins without weakening iframe isolation.

## 4. Plugin Registration & Capability Abstractions (`context.shell` & `windowShell`)

All plugins (Core and External) interact strictly through frozen capability abstractions without touching Shell DOM, `fetch()`, or `window.__TAURI__`:

### 4.1 Global Shell API (`context.shell`)

| Method | Guard / Scope | Behavior |
| :--- | :--- | :--- |
| `mountWindowSlot(slotId, mountOrOptions)` | Declared `region window` slot in `plugin.nom` | Registers a spawnable Tile Window slot directly from its `plugin.nom` metadata (`title`, `icon`, `windowMode`, `placement`, `capabilities`, `minWidth`, `minHeight`, `order`, `default`) with `mount(windowContext)` and optional lifecycle/routing hooks (`canRestore`, `findWindowForVaultFile`, `mobileLabel`, `ribbonVisible`, `onOpenEntity`, `onOpenLink`, `onOpenSystemFile`, `onOpenVaultFile`). |
| `registerTopBarStatusItem(spec)` | Declared `region top_bar` slot | Mounts a compact status/sync/conflict pill in the Top Bar right cluster (`id`, `title`, `order`, `mount(container)`). |
| `registerRibbonAction(spec)` | Declared `region ribbon_action` slot | Registers a standalone Ribbon utility button (`placement: "bottom"` Core-only). |
| `registerSettingsSection(spec)` | Declared `region settings` slot | Registers a custom section panel inside the Settings modal. |
| `registerAction(spec)` / `registerCommand(spec)` | Active plugin (zero extra manifest permissions) | Registers a global Command Palette command (`contexts: ["global"]`, default) or typed contextual action (`contexts`, `shortLabel`, `danger`, `menuGroup`, `menuOrder`, `routing: "focused_window" \| "spawn_or_focus"`, optional `windowTypeId`, declarative `whenContext`, Core-only `when`/`isDisabled`/`isChecked`/`resolveLabel`). External registrations are plugin-scoped and idempotent across sibling iframes (auto-prefixed with `<plugin_id>:`, sharing `MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32`), route deterministically to focused or newly spawned windows over host-only `"shell:command-run"`, and auto-revoke on unload. |
| `listActions(filter?)` | Active plugin (Core sees all; External filtered to own + built-in) | Returns immutable snapshots of registered global and contextual actions (`id`, `title`, `shortLabel`, `contexts`, `category`, `icon`, `danger`, `pluginId`). |
| `spawnWindow(typeId, options?)` | Own window types for External; any registered type for Core | Spawns a window (or focuses the sole instance when `windowMode === "single"`), with optional `{ workspaceId, split, launchParams, focus, title, icon }`. |
| `focusWindow(windowId)` / `closeWindow(windowId)` | Own windows for External; any for Core | Focuses (switching workspace if needed) or closes a window (honoring `onBeforeClose` and capturing close-restore state via `onCaptureCloseState`). |
| `getOpenWindows()` / `getFocusedWindowId()` | Own windows filtered for External | Returns immutable window metadata snapshots. |
| `openEntity(entityId, blockId?, options?)` | Active plugin with `file:read` (or declarative view) | Entity-blind routing to an active Window Type declaring capability `nom_entity_host` (reusing focused/active-workspace host or spawning the default host). |
| `openExternalLink(kind, target, options?)` | Active plugin | Authoritative external link routing (`frontend/shell/link_routing.js`, returning `Promise<boolean>`): validates `url` (`http://`/`https://` without userinfo) or `local_path` (absolute, home `~/`, or `file:///` without traversal or UNC), honors `Settings -> File handling` `link-handling` overrides, routes to an active plugin `link_handler` `window_slot` (`onOpenLink` / `"shell:open-link"`), launches web URLs in the OS browser or reveals local paths in the OS file manager (reveal-only), or notifies when disabled (`none`). |
| `openVaultFile(relativePath, options?)` | Active plugin with `file:read` | Authoritative unified Shell file routing (`frontend/shell/file_routing.js`, returning `Promise<boolean>`): resolves `CoreApi::open_vault_file` honoring `Settings -> File handling`, dispatches `external_open` directly to the OS without focusing `app-docs`, targets dedicated plugin windows when the matched `file_handler` declares `window_slot` (reusing a window matched by `findWindowForVaultFile` or spawning a new tile and delivering `{ newWindow, opened, relativePath, siblings, windowId }`), and falls back to `vault_file_host` (`app-docs`) for raw text, binary fallback, invalid `.nom`, and embedded file-handler elements. |
| `isModalOpen()` | Active plugin | Reports whether a Host Settings, Vault, Fast Switcher, or `shell.show*` modal overlay is currently active. |
| `notify(message, tone?, undoHandler?)` | Active plugin | Displays a transient bottom-right toast (`tone: "info" \| "success" \| "warn" \| "error"`, optional `undoHandler` callback enabling the inline `Undo` button). |
| `openContextMenu(spec)` / `showContextMenu(x, y, items)` / `showConfirm` / `showPrompt` / `showDialog` / `showPopover` | Focused window owner or active user intent | Renders Tier 4 Shell-managed overlays (`z-index: 1300..1350`). `openContextMenu({ clientX, clientY, context, items?, trigger? })` normalizes pointer/keyboard trigger modifiers, merges cross-plugin actions registered for `context` via `context_menu_resolver.js`, and routes through `context_menu_host.js` (`classic`, `radial_default` with `Shift+Right-Click` classic fallback, or `radial_trigger` custom radial pie menu backed by `context_menus.json`). Sandboxed external plugins invoke `shell.openContextMenu` over `plugin-bridge/1` with host-side iframe bounding-rect coordinate translation and clamping. |
| `openSettings(tabId?)` / `closeSettings()` | Own section IDs for External | Opens or closes the Settings modal. |
| `copyText(text)` | User activation required for non-Core | Copies plain text via `shared/clipboard.js` (Tauri clipboard -> browser clipboard -> fallback). |
| `createIcon(name, extraClass?)` | All plugins | Creates safe monochrome `24x24` `1.8`-stroke SVG icons from the unified icon catalog (`frontend/shared/icons.js`). |
| `on(topic, fn)` / `emit(topic, payload)` | Reserved `core:*` / `vault:*` / `window:*` / `theme:changed` / `plugins:changed` read-only for plugins | Subscribes to reactive events and emits plugin-scoped custom topics. |
| `nomViews` / `fileViews` | Capability-checked | Entity-blind `.nom` entity/block Web Component host and non-`.nom` file-handler mount services. |

### 4.2 Per-Window Mini-Shell API (`windowContext.windowShell`)

Passed into `mount(windowContext)` alongside `{ container, launchParams, signal, windowId, windowShell, workspaceId }`:

- `setTitle(title)`, `setSubtitle(subtitle)`, `setIcon(icon)`, `setDirty(dirty)`, `setHeaderBadge(text | null, tone?)`
- `setHeaderActions(elements)` (replaces optional inline plugin actions in the window header)
- `registerDrawerView(side, { id, title, icon, order?, default?, onActivate?, mount(container) })` -> disposer
- `setDrawerOpen(side, open)`, `activateDrawerView(side, viewId)`
- `getMetrics()` -> `{ width, height, sizeClass, drawerMode }`
- `focus()`, `close()`
- `onBeforeClose(async () => boolean)` -> disposer, `onCaptureCloseState(() => unknown)` -> disposer, `onExternalFileDrop(handler)` -> disposer
- `registerStateProvider({ version, capture, restore, resetToDefault? })` -> disposer (host-aggregated per-`windowId` disposable session state pruned on user window close, preserved across vault switch/shutdown, and isolated from `settings`/`top_bar` surfaces)
- `startDrag(pointerEvent, spec)` -> `Promise<WindowTransferResult>` (initiates a host-brokered cross-window typed drag session with optional `Ctrl` copy mode), `registerDropTarget({ accepts, onDragOver, onDrop, onDragLeave? })` -> disposer (explicit opt-in drop target, capped at `MAX_DROP_TARGETS_PER_WINDOW = 8`), `registerClipboardTarget(spec)` -> disposer

For sandboxed External JS UI plugins (`STRAT-PLUGIN-022`, `STRAT-PLUGIN-024`), `plugin-host/sandbox_bootstrap.js` and `plugin-host/sandbox_transfer.js` provide the exact same `windowContext.windowShell` interface inside the `<iframe sandbox="allow-scripts">`, rendering opt-in drawers inside the iframe's local `.tile-window-body` (sharing in-memory JS state with its central canvas) while synchronizing header titles, subtitles, icons, badges, drawer toggle buttons, close/drop hooks, cross-window typed transfers, and open/close commands with the host `WindowShell` over `plugin-bridge/1`.

## 5. First-Party Core Plugins and Declarative Views on the Tile Shell

1. **`app-docs` (100% Pure Multi-Window Core Plugin):**
   - Declares `region window` (`id documents`, `window_mode multi`, `capabilities nom_entity_host vault_file_host`, `default true`), `region settings` (`id editor`), and `config_modules editor history`.
   - Maintains shared vault-level services (`CatalogStore`, `DocumentStore`, `SaveQueue`, `UndoHistoryController`, `ConflictController`, reactive event bridge) once per activation.
   - Each spawned `app-docs` window hosts one active `.nom` entity, non-`.nom` vault file, or empty documents view with per-window Back/Forward history (zero internal tabs; opening multiple files uses additional tiled windows), its own Left drawers (`Files`, `Bookmarks`, `Tags`, `Search`), its own Right drawers (`Backlinks`, `Outgoing links`, `Blocks outline`, `Version history`), its own Display/Edit/Raw state, granular block/field patching (`entity_patch_diff.js`), unified Shell clipboard integration with `.is-clipboard-cut` (`opacity: 0.5`) visual dimming on cut files, folders, and `.nom` blocks across explorer trees and open editors (cleared automatically on `clipboard:changed` / `clipboard:consumed`), cross-window `stratomicon/vault-files` drag-and-drop via `windowShell.startDrag` / `registerDropTarget` (moving or `Ctrl`-copying files and folders between Files drawers, and dropping files onto a sibling window's central viewport to open them while rejecting folders), and its own `DocumentStore.retain(windowId)` subscription so viewing the same `.nom` file in two tiled windows stays synchronized live.
2. **`app-sync` (100% Pure Mandatory Core Plugin):**
   - Declares `region top_bar` (`id sync-status`), `region settings` (`id sync`), `permissions config:read config:write sync:manage`, and `config_modules sync`.
   - Owns WebDAV synchronization settings (`Settings -> Sync`), the live Top Bar sync/conflict status pill, manual sync triggering, and the multi-device Conflict Center (`shell.showDialog`), communicating with `app-docs` via public shell events (`app-sync:open-conflicts`, `app-sync:conflicts-updated`, `app-sync:conflict-resolved`).
3. **`app-log` (100% Pure Single-Window Mandatory Core Plugin):**
   - Declares `region window` (`id log-viewer`, `window_mode single`, `placement bottom`), `region settings` (`id diagnostics-settings`), and `config_modules logging`.
   - Renders its virtualized diagnostic console in the central surface, a Left filter drawer (`Filter`), a Bottom structured event detail drawer (`Event detail`), and a Right diagnostics drawer (`Diagnostics`).
4. **`app-images` (100% Pure Optional Core Multi-Window Image Viewer & `.nom` Block Plugin):**
   - Declares `required false` (authoritative version in [`docs/codebase-map.md`](../codebase-map.md#12-crates-and-plugins-version-matrix)), read-only `permissions config:read config:write file:read`, `region window` (`id viewer`, `window_mode multi`, `placement none`, no Ribbon icon), `region settings` (`id images-settings`, title `"Images"`), `file_handler fh-images` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, `.svg` with `window_slot viewer` plus embedded `<stratomicon-image-viewer>` fallback), `ruleset_file` (`rulesets/image.nom` under `namespace app-images`), `block_handler bh-image` (directive `app-images::image`, `applies_to *`, `<stratomicon-image-block>`), `config_section config` (`device_only`), and `sync` (`binary_atomic`).
   - Each spawned `app-images:viewer` Tile Window hosts a standalone image viewer with zoom (`10%..1600%`), fit/width/100%, cursor wheel zoom, drag pan, rotate, flip, reset, 4-mode backdrop, pixelated toggle, metadata info bar, Prev/Next sibling navigation, external open, and keyboard shortcuts.
   - Its `.nom` `app-images::image` block picks existing vault images (no inline import) and opens images via `shell.openVaultFile`. Disabling `app-images` removes `app-images::image` from `CompiledRegistry` and renders existing blocks strictly non-editable in Display mode while preserving Layer 1 `.nom` source in Raw mode.
5. **`app-gallery` (100% Pure Optional Core Single-Window Image Gallery & Import Plugin):**
   - Declares `required false`, `requires app-images`, `permissions config:read config:write file:read file:write`, `region window` (`id gallery`, `window_mode single`, `placement top`, `icon gallery`), `region settings` (`id gallery-settings`, title `"Gallery"`), and `config_section config` (`device_only`).
   - Provides the single-window vault-wide image overview (lazy thumbnail grid, Left `Folders & filters` drawer, Right `Details` drawer with metadata, `Copy .nom block` emitting `app-images::image`, and file CRUD) and owns all image imports (file picker, HTML5 drop, clipboard paste, Tauri OS external drop). Opening an image routes strictly through `shell.openVaultFile(path, { newWindow, siblings })`.
6. **Optional Core PDF Plugin (`app-pdf`):**
   - `app-pdf` (`required false`, `window_mode multi`, `placement none`, `file_handler.window_slot viewer`) renders PDFs in dedicated viewer Tile Windows (and `<stratomicon-pdf-viewer>` embedded fallback) with Right `WindowShell` `Inspector` and `Tools` drawers backed by optional `wasmi` ABI v2 inspection and non-destructive single-PDF transforms (`mermaid` moved to the standalone external plugin `stratomicon-mermaid`).
7. **Zero-Code Declarative `.nom` Views (`shell/declarative_views.js`, `frontend/declarative/`):**
   - Every validated `DeclarativeViewSpec` (`table`, `list`, `board`) from active plugins automatically registers as a `window_mode: "multi"` Tile Window Type (`declarative-view:<pluginId>:<viewId>`).
   - Clicking `open_entity` actions calls entity-blind `shell.openEntity(entityId, blockId)` without naming `app-docs`.
   - Kanban `board` views support pointer drag-and-drop across columns via `STRATOMICON_UI.pointerDrag` (updating the group-by field through OCC mutations), `table`/`list` views support roving-tabindex keyboard row navigation (`ArrowDown`, `ArrowUp`, `Home`, `End`, `Enter`), and per-window filter/sort state persists across restarts through `initialState` / `onStateChange` hooks in `workspace_state.json`.

## 6. Keyboard Shortcuts (`7A`)

Shell navigation, tiling, and window-shell actions use dedicated `Alt+` bindings without duplicate `Ctrl+` alternatives (keeping `Ctrl+` free for in-document and editor shortcuts; suspended while host modals are open):

| Action | Shortcut |
| :--- | :--- |
| Switch to workspace `1..9` | `Alt+1`..`9` |
| Move focused window to workspace `1..9` | `Alt+Shift+1`..`9` |
| Open Fast Switcher (MRU; type `>` for commands) | `Alt+P` |
| Open Unified Command Palette | `Alt+Shift+P` |
| Toggle Maximum Mode | `Alt+M` |
| Split focused window (right / below) | `Alt+\` / `Alt+Shift+\` |
| Duplicate focused window | `Alt+D` |
| Flip split direction (`row` / `column`) | `Alt+R` |
| Balance all split ratios (`0.5`) | `Alt+B` |
| Toggle window headers (`pinned` / `auto`) | `Alt+H` |
| Focus directional neighbor | `Alt+Arrow` |
| Swap with directional neighbor | `Alt+Shift+Arrow` |
| Resize focused tile split directly | `Alt+Ctrl+Arrow` |
| Toggle focused window Left / Right / Bottom drawer | `Alt+[` / `Alt+]` / `Alt+/` |
| Resize or reset focused split gutter | `Arrow` / `Shift+Arrow` / `Enter` (`0`) |
| Close focused window | `Alt+Q` |
| Undo / Redo last workspace or window layout action | `Alt+Z` / `Alt+Shift+Z` |
| Show keyboard shortcuts cheat sheet | `?` |

## 7. Disposable Per-Vault Session Persistence (`workspace_state.json`, `version: 2`)

Persisted inside `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json` when `app.restore_workspace_state == true` (debounced `450 ms`, flushed atomically on vault switch, hide, and exit):

- **Shell Slice (`shell.version = 2`):** Stores `{ activeWorkspaceId, headerVisibility, lastDrawerOpenStateByType, nextWindowSequence, presets: [...], version: 2, visibleWorkspaceCount, windows: [{ drawerState, icon, pluginId, subtitle, title, typeId, windowId, workspaceId }], workspaces: [{ focusedWindowId, id, label, layoutMode, mruWindowIds, nodes: [...], rootNodeId }] }`. `lastDrawerOpenStateByType` maps each `typeId` to its latest Shell-toggled `{ bottomOpen, leftOpen, rightOpen }` flags so newly spawned windows inherit the last click across restarts. Named layout `presets` store up to `MAX_LAYOUT_PRESETS = 8` reusable workspace BSP templates.
- **Constant Depth Guarantee:** Flat `nodes` arrays keep maximum JSON nesting depth `<= 8` regardless of BSP tree depth, strictly within Rust's `MAX_WORKSPACE_STATE_JSON_DEPTH = 16` and `MAX_SHELL_STATE_BYTES = 64 KiB`.
- **Graceful Degradation:** On restore, any saved window whose plugin or Window Type is currently disabled, missing, or returns `canRestore() === false` is pruned cleanly from its workspace BSP tree (promoting surviving siblings without leaving orphan splits). Legacy `version: 1` Shell slices are ignored cleanly, spawning the preferred `default` window type.
- **Per-Window Plugin and Declarative View State:** Plugins persist per-window state keyed by `windowId` inside their own `plugins.<plugin_id>` slice via `context.state.registerProvider(...)`, reconciling restored entities against the live vault catalog, and declarative view windows persist per-window filter/sort state cleanly alongside layout state.
