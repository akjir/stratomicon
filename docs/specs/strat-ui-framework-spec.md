# Stratomicon UI Framework and App Shell Specification

**Version:** 0.32.0
**Status:** Active (Internal Architecture)
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This specification defines Stratomicon's **Tile App Shell** (`frontend/`) across **Windows, Linux, and Android** (iOS architecturally considered via Tauri v2, untested; macOS out of scope):
- Three-region outer chrome, BSP tiling with flat zero-reparent DOM projection, and per-window container-responsive mini-shells.
- Single- vs multi-window plugin lifecycle, uniform Core/External isolation, entity-blind routing, and `version: 2` session persistence.

- **Related specs:** [UI Design Language](strat-ui-design-spec.md) (tokens, contrast, radii, z-index, block archetypes), [UI Kit](strat-ui-kit-spec.md) (`context.ui`), [STRAT-PLUGIN](strat-plugin-spec.md) (manifests, permissions, `plugin-bridge/1` RPC).
- **Guides & API reference:** [Tile Shell Visual Guide](../guides/tile-shell-architecture.md), [Plugin Guide](../guides/plugins.md), [Shell and Plugin API Reference](../guides/shell-and-plugin-api-reference.md).

## 1. Core Architectural Invariants

1. **Three-Region Outer Skeleton:** The Shell owns three structural regions (**Region A: Ribbon**, **Region B: Top Bar**, **Region C: Tiling Stage**) plus Shell overlays (Vault switcher/manager, Settings, Fast Switcher & Command Palette, `#startup-error-screen`, context menus, dialogs/popovers, bottom-right Undo toasts). The legacy seven-region shell is discarded.
2. **100% Pure Core Plugins & Zero Shell Hardcodes:** `frontend/` holds zero hardcoded Core plugin routing or domain entity/block assumptions (keeping only a one-way legacy session alias migrating `app-base` -> `app-docs`). All Core plugins register exclusively via public `context.shell`, `windowShell`, `context.settings`, `context.ui`, and `context.state` abstractions; Core-only DOM ID injection (`paneElementId`, `tabElementId`, `elementId`) is forbidden.
3. **Bare Skeleton Independence (`STRATOMICON_DISABLE_APP_PLUGINS=1`):** Excluding mandatory `required true` Core plugins leaves a functional bare Tile Shell supporting Workspaces `1..9`, Vault switching/management, Settings, External plugins, Declarative views, and Top Bar chrome without errors.
4. **Zero-Reparent Flat DOM Projection:** Logical BSP trees live only in JS state (`tiling/bsp_tree.js`, `tiling/layout_solver.js`). Every live `WindowShell` mounts as a direct child of `.tile-stage-windows` at integer pixel coordinates. Background workspaces and hidden Maximum Mode tiles stay mounted with `visibility: hidden; pointer-events: none; inert = true; aria-hidden = "true"`. Splitting, dragging, swapping, moving, or maximizing NEVER reparents DOM nodes and NEVER reloads sandboxed external `<iframe>` plugins.
5. **Single Active View per Tile Window (No Internal Tabs):** Each BSP leaf hosts one window with one active view plus Back/Forward history (zero Shell window tab stacks and zero internal document tabs in `app-docs`). Side-by-side work spawns additional tiled windows; dropping onto a tile's center zone (`0.24..0.76`) swaps windows.
6. **Isolation with Freedom:** External JS UI plugins run inside `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256 CSP, `connect-src 'none'`, zero host DOM/token/Tauri access) over authenticated `plugin-bridge/1` `MessageChannel` RPC, receiving host `stratomicon-ui.css`, safe-DOM `context.ui` (25 builders), theme/motion sync, Command Palette actions, `windowShell` header/drawer coordination, and in-place crash-card `"Retry plugin"` (`handle.retry()`). Verified Core plugins (`origin core`, build-time SHA-256 whitelisted) execute in the Shell realm (`CoreIntegrated`) using the same public abstractions; declarative plugins execute zero JS (`DataModelOnly`).

## 2. Three-Region Outer Shell Skeleton

![Tile App Shell three-region layout and per-window mini-shell](../assets/app-shell-layout.svg)

### 2.1 Region A: Ribbon (`frontend/tiling/ribbon_bar.js`, `frontend/tiling/ribbon_drag.js`)

- **Placement:** Far-left `44px` vertical rail (`data-ribbon-placement="left"`) at `>= 640px`; `54px` **Bottom Navigation Bar** (`data-ribbon-placement="bottom"`) with compact labels below `640px`.
- **Pinned Fast Switcher Trigger (`#tile-ribbon-top` / `#tile-ribbon-switcher-btn`):** Non-draggable leading button separated by a subtle divider. Click opens Fast Switcher anchored beside the Ribbon (bottom sheet at `< 720px`); `Alt+P` / `Alt+Shift+P` opens centered.
- **Top Launcher List:** Sorted by `device`-bucket `global:app.ribbon_order` then default `(order, id)`. Lists registered `window` types (`placement == "top"`, `ribbonVisible !== false`), `ribbon_action` items, and active zero-code declarative views (`shell/declarative_views.js`). `placement == "none"` windows (e.g. `app-media:viewer`, `app-pdf:viewer`) omit Ribbon icons and open via file routing or explicit launch. Multi-window icons show count badges (`2`, `3`, ...); single-window icons show an active dot/bar.
- **Zone-Scoped Drag Reordering (`ribbon_drag.js`):**
  - Reorders icons within `#tile-ribbon-actions` (top) or `#tile-ribbon-bottom-plugins` (Core bottom) on both vertical rail and mobile bottom bar (`6px` threshold, `.tile-drag-ghost`, `--accent` line, `240ms` post-drop click suppression, `Escape`/`blur`/unload cancel). Static buttons (`Switcher`, `Vault`, `Settings`) are never draggable.
  - Persists `window:<plugin_id>:<type_id>` and `action:<plugin_id>:<action_id>` in `device` `global:app.ribbon_order` (`settings.json`), surviving restarts, vault switches, and `app.restore_workspace_state = false`.
  - Disabling a plugin (directly, via `DisabledByDependency`, or policy change) deletes its entries from `app.ribbon_order` so re-enabling restores default `(order, id)` placement; vault switches preserve order for unloaded external plugins.
- **Launch Policy (`1A`):**
  - `window_mode: "multi"`: Plain left-click spawns a new tiled window in the active workspace when `0` instances of that `typeId` exist; focuses the sole instance across workspaces `1..9` when `1` exists; and when `>= 2` instances exist, focuses the active workspace's MRU matching window (or global MRU across workspaces, breaking ties by Workspace `1..9` BSP order) when unfocused and cycles deterministically round-robin in `(Workspace 1..9, BSP leaf order)` sequence on repeated clicks. `Ctrl+Click` always spawns a new independent tiled window in the active workspace splitting the focused tile along its longest axis (and suppresses ribbon drag reordering). Empty Launchpad cards and Fast Switcher `Launch plugin` always spawn a new instance on the active workspace.
  - `window_mode: "single"`: Max 1 live instance across workspaces `1..9`; click, `Ctrl+Click`, or `spawnWindow` focuses the existing instance (switching workspace if needed) or spawns it if none exists.
- **Bottom Zone & Footer:** Core-only `placement: "bottom"` utilities (e.g. `app-log` when `logging.enabled == true`) sit above anchored **Vault switcher** and **Settings** controls.

### 2.2 Region B: Top Bar (`frontend/tiling/top_bar.js`)

Single compact strip (`38px` desktop, `44px` mobile):

- **Left Cluster (Workspaces `1..5 -> 9` & Presets):** Five workspaces visible on startup, expandable via `+` up to `MAX_WORKSPACES = 9` (`2B`). Occupied pills show counts; active highlights `--accent`; double-click renames inline (`<= 24` chars). Right-click opens workspace menu (`Rename workspace`, `Balance splits`, `Swap with workspace`, `Save layout preset`, `Apply`/`Delete` preset up to `MAX_LAYOUT_PRESETS = 8`, `Close all windows`). Pills expose `[data-workspace-drop-target="<id>"]` for window drops and `450 ms` hover-switch during cross-window data transfers.
- **Center Cluster:**
  - **Passive Active Window Title (`#tile-active-window-pill`):** Non-interactive `<icon> <title>` (no counter or button chrome), participating in frameless OS window drag/maximize (`app.window_frame == "custom"`).
  - **Mobile Cycle Controls:** Compact prev/next buttons (`.tile-mobile-cycle-btn`) below `720px` when multiple windows exist in the active workspace.
  - **Frameless OS Drag Spacer:** Initiates native drag (`startWindowDragging`) and double-click maximize (`toggleWindowMaximize`) on desktop Tauri custom frames.
- **Right Cluster:**
  - **Global Media Link Pill (`#tile-media-link-pill`, `shell/media_link.js`, `shell/os_media_session.js`):** Hidden when idle; displays the single active audio/video session across all workspaces, `WindowShell` tiles, and embedded `.nom` blocks. Clicking the icon/title jumps to the owning workspace, tile, and document/block (exiting any competing fullscreen tile); transport controls provide Previous, Play/Pause, Next, and Stop/Dismiss. Starting any new media session automatically pauses any previously playing session, and active playback synchronizes with OS media controls (`navigator.mediaSession` on Windows/HTTP/Android plus native Linux MPRIS2 D-Bus `org.mpris.MediaPlayer2.stratomicon`).
  - **Plugin Status Pills (`region top_bar`, `8A`):** Compact indicators (e.g. `app-sync` sync/conflict pill) sorted by `(order, id)`.
  - **SSE Connection Pill:** In HTTP mode (`transport/http_sse.js`), shows clickable `Reconnecting...` / `Disconnected` pill triggering `reconnectNow()`; hidden when connected or on Tauri IPC.
  - **Workspace Layout Icon Group (`28x28`):** Single Tiled (`grid`) / Maximized (`--accent` `maximize`) / `Auto-max` (`--warn`) toggle (`Alt+M`), Balance splits (`Alt+B`, desktop/tablet), and Header visibility toggle (`6B`, `Alt+H`, neutral `eye` `pinned` vs `--accent` `eye-off` `auto`, persisted in `device` `global:app.window_header_mode`).
  - **Utility Icon Group:** Shortcuts (`?`) and Theme toggle (Dark/Light; `"system"` via Settings).
  - **Desktop OS Window Controls (`114px` = `3 x 38px`):** Minimize, Maximize/Restore, Close on desktop Tauri custom frames only.

### 2.3 Region C: Tiling Stage & Toasts (`frontend/tiling/stage.js`, `frontend/tiling/toasts.js`)

- **Flat Window Layer (`.tile-stage-windows`):** Direct flat parent of all live `WindowShell` roots across all workspaces.
- **Split Gutters (`.tile-stage-gutters`):** Projected from internal BSP splits (`6px` gap; `8px` at `>= 1600px`). Drag clamps ratio to `[0.15, 0.85]` respecting child minimums; double-click resets to `0.5`.
- **6-Zone Drop Preview (`.tile-drop-preview`):** Highlights outer `24%` edges (split), inner `24%..76%` center (swap, `3A`), `16px` perimeter dock, and workspace pills (move). `Alt+Drag` anywhere inside a window starts window drag.
- **Empty Launchpad (`.tile-empty-launchpad`):** Shown when a workspace has zero windows, displaying one-click launcher cards for registered Window Types.
- **Floating Toast Host (`.tile-toast-host`, `8A`):** Bottom-right transient notices (`info`, `success`, `warn`, `error`) with optional inline `Undo` actions.
- **External OS File Drop (`tauri://drag-*`):** Hit-tests `(clientX, clientY)` against visible `leafRects`; routes live hover, leave, and multi-file drops through `registerDropTarget` (`sourceOrigin: "os"`, `stratomicon/system-fs-entries`, withholding raw paths during hover) when the target window opts in, falling back cleanly to `windowShell.onExternalFileDrop` and `.is-external-drag-over` otherwise.
- **Cross-Window Typed Data Transfer (`shell/data_transfer.js`, `shared/data_transfer.js`):** Host-brokered typed drag-and-drop between Core windows, sandboxed External windows, and inbound OS file drags. Enforces explicit `windowShell.registerDropTarget` opt-in (default-deny), two-stage privacy (hover omits `payload`/`dataByType` and strips cross-plugin `samePluginMeta`; frozen `payload`/`dataByType` delivers only on accepted drop), multi-selection batches (`MAX_TRANSFER_ENTRIES = 256` with auto-inferred `itemCount` and ghost count), mutual exclusion with window/OS drags, `450 ms` workspace pill hover-switch (source iframe retains `.is-transfer-keepalive-hidden` without `inert`), and cancellation on `Escape`, blur, host modal, `vault_epoch` change, or source close.

### 2.4 Theme, Motion, Radial Menus, i18n, Recovery, and Android Back

- **Theme, Motion & Overlay Hygiene (`views/settings.js`, `shell/host_observers.js`):** Supports `global.theme = "dark" | "light" | "system"` (live OS `prefers-color-scheme`), polarity-aware `--backdrop`/`--scrim` tokens, consistent `:focus-visible` rings, and `app.reduced_motion = "system" | "reduce" | "no-preference"` (`data-motion="reduce"` across Shell, `stratomicon-ui`, and external iframes).
- **Radial Context Menus & Native Menu Suppression (`shared/radial_*.js`, `views/radial_menu_editor.js`, `shell/context_menu_host.js`, `plugin-host/sandbox_bootstrap.js`):** Kando-style pie menus configured in `Settings -> Context menu` via `device` `global:app.context_menu_mode` (`classic`, `radial_default` with `Shift+Right-Click` fallback, or `radial_trigger` via `global:app.radial_menu_trigger`) and `global:app.radial_marking_mode`. Container-responsive visual configurator (`@container (max-width: 620px)` single-column collapse + `"Discard changes"`) persists profiles in `device` `global:context-menus` (`MAX_CONTEXT_MENUS_BYTES = 128 KiB`, `<= 16` profiles, `8` slices/ring, `128` nodes/profile, depth `4`). Unhandled `contextmenu` events in both the host document and sandboxed external plugin `<iframe>` documents call `preventDefault()` by default (backed by a Linux `WebKitGTK` `connect_context_menu` guard in `stratomicon-app`) so native browser/WebKit menus never open where no Stratomicon action exists.
- **Live i18n (`shared/i18n.js`):** Zero-dependency `en`, `en-GB`, `de` catalog updating Shell chrome, Settings (`settings_nav.js` ARIA tablist), shortcuts, and notices live on `global.language` change.
- **Startup Recovery (`#startup-error-screen`, `shell/dom.js`):** Bootstrap failure replaces the splash with an accessible overlay offering `"Retry connection"` (in-flight locked) and `"Copy error details"`.
- **3-Group Settings Architecture (`views/settings.js`, `views/settings_nav.js`, `views/vault_storage_settings.js`, `views/actions_overview.js`):**
  - Modal sizes to `min(920px, 92vw) x min(680px, 88vh)` with a vertically scrollable `.settings-nav` ARIA tablist (`overflow-y: auto; scrollbar-gutter: stable; contain: layout paint;`). Every boolean toggle across Settings, toolbars, and drawers uses `.skit-toggle` pill/bubble switches (`createToggle`, `role="switch"`, `@media (forced-colors: active)`), reserving raw checkboxes strictly for `.nom` document task checklists.
  - Sidebar organizes into 3 groups:
    1. **General:** `Appearance`, `Vault & storage`, `Files & links`, `Context menu`, `Actions`, `Local server`, `Plugins`.
    2. **Core plugins:** Registered settings tabs for active verified Core plugins.
    3. **Plugin options:** Registered settings tabs (`ui_slot` `region settings` or `auto_form`) for active External plugins.
  - **`Vault & storage` (`vault_storage`):** Hosts `Rebuild SQLite index`, workspace session restore/reset, live vault watcher (`vault_watch_enabled`), vault exclusions (`core.excluded_paths`), image tag storage (`core.image_tag_storage`), thumbnail cache limits/clear, and disposable application caches (`LOCAL_CACHE` / `LOCAL_TEMP`).
  - **Central `Actions` Overview (`Settings -> Actions`):** Displays all built-in shell and active plugin actions with persistent focus-safe search, owner/context filters, duplicate shortcut collision badges, Ribbon/Clipboard/Command/Shortcut source kind indicators, close-before-run global execution (except `shell:open-settings`), and expandable copyable inspect metadata (`createKeyValueList`).
  - **`Settings -> Plugins` (`views/plugins.js`, `views/plugins_trust.js`):** Exposes `"Reload plugins"` and load/runtime error diagnostics on plugin cards.
- **Android Back & Focus Trapping (`shell/overlays.js`, `shared/dom.js`):** `window.__stratomiconHandleBack` dismisses layers top-down (context menu -> popover -> vault switcher -> tile menu -> Fast Switcher/Command Palette -> shortcuts -> Shell dialog -> external-plugins warning -> Settings -> Vault manager -> focused tile overlay drawers) and returns `true` when consumed. Host modals enforce `attachModalFocusTrap` with `inert` background isolation.

## 3. Per-Window Container-Responsive Mini-Shell (`frontend/tiling/window_shell.js`)

Each window wraps plugin content in `WindowShell` with `isolation: isolate` and CSS container queries (`container-name: tile-window-frame` and `tile-window-body`):

1. **Window Header (`31px` desktop / `40px` `touch-bar` mobile):**
   - Modes: `pinned` (desktop default), `auto` hover-reveal via `14px` top sensor (`.tile-window-hover-sensor`) or `:focus-within` with `1px` `--accent` focused border, and automatic `40px` `touch-bar` on coarse-pointer/mobile.
   - Contents: drag grip, icon, title, subtitle, dirty dot, optional mono badge, conditional L/R/B drawer toggles (rendered only if `>= 1` view registered on that side), plugin header actions, maximize/restore, `⋮` overflow menu (drawers, splits, flip, maximize, move to WS `1..N`, close), and close (`×`).
   - Compaction (`@container tile-window-frame`): `<= 459px` hides grip, subtitle, maximize, and bottom toggle into `⋮`; `<= 319px` also moves Left/Right toggles into `⋮`.
2. **Opt-In Drawers (`left`, `right`, `bottom`):**
   - Registered via `windowShell.registerDrawerView(...)`; inactive views stay mounted (`hidden = true`) to retain inputs and scroll state.
   - **Latest Toggle Inheritance:** `TileWorkspaceStore` tracks latest Shell-toggled `{ leftOpen, rightOpen, bottomOpen }` per `typeId` (`MAX_TRACKED_DRAWER_TYPES = 128`). Only explicit Shell toggles (header buttons, `⋮` menu, `Alt+[`/`Alt+]`/`Alt+/`, overlay dismiss) update tracked flags; programmatic `setDrawerOpen`, resizes, tab switches, window focus/close, Undo/Redo, and presets never overwrite them. New windows inherit tracked open/closed flags with default sizes and tabs.
   - **Adaptive Tabs:** Multi-view `.tile-drawer-tabs` switches between icon+label (`data-tab-mode="full"`) and auto-fitting icon grid (`data-tab-mode="icon-only"` with tooltips) with roving `tabindex` (`ArrowLeft`/`ArrowRight`/`Home`/`End`). External iframe drawers wrap tabs with matching keyboard navigation.
   - **Docked vs Overlay (`tiling/responsive_policy.js`):** `>= 760px` allows dual inline docking (preserving `>= 250px` center); `520px..759px` docks one side at a time; `< 520px` switches L/R drawers to window-scoped slide-over overlays (`z-index: 10`) with a local `.tile-drawer-scrim` (sibling tiles stay interactive). Docked resize bounds: `160px..360px` L/R, `100px..340px` Bottom.
3. **Desktop Hover-to-Focus, Anti-Flicker Focus Invariants, & Iframe Focus Tracking:**
   - Opt-in via `device` `global:app.window_hover_focus` (default `false`, `"Focus window on hover"` in `Settings -> Appearance`). Active only in Desktop Tiled Mode on trusted primary fine-pointer mouse movement (`pointerType === "mouse"`, `isTrusted !== false`, `isPrimary !== false`, zero pressed buttons, changed coords past `HOVER_FOCUS_DEADBAND_PX = 2`, focused OS window, geometric bounds agreement with `resolveWindowAtPoint`, zero active programmatic focus transition), cancelling pending dwell on `pointerout` across tile/iframe boundaries and committing focus after a `28 ms` dwell (`HOVER_FOCUS_DWELL_MS`) and rAF flush with `preventScroll: true`.
   - Disabled in Maximum Mode, Android, mobile/coarse-pointer viewports, during any open overlay/drag/transfer, and on stationary coordinates after layout shifts or overlay dismissal.
   - **WindowShell anti-flicker focus invariants (`tiling/window_shell.js`, `tiling/stage.js`, `shell/host_observers.js`):**
     - Exclude `<iframe>` elements from `lastFocusedDescendant` (`!isIframeElement(...)`) so re-focusing a tile never bounces focus back into a nested iframe unexpectedly.
     - Suppress recursive `focusin` and `window` `blur` re-entry during programmatic focus/blur transitions (`suppressingProgrammaticFocusDepth` / `programmaticFocusDepth`).
     - Execute focus-B-before-blur-A transfers in `applyFocusChange`: mark and focus the incoming tile before unfocusing the previous tile so intermediate `document.body` blurs never trigger false focus switches.
     - Run an always-on universal `100 ms` focus-switch rate limit (`FOCUS_SWITCH_MIN_INTERVAL_MS = 100`) and `150 ms` non-explicit oscillation damper (`createFocusOscillationBreaker`): block any window-to-window focus switch across all triggers (`hover-pointermove`, `focusin`, `window-blur-iframe`, `sandbox`, `pointerdown`, `window-header`, `keyboard-spatial`, `keyboard-cycle`, `fast-switcher`, `file-route`, `media-link`, `api`, `window-action`) within `100 ms` of the previous committed focus switch, and after `FOCUS_OSCILLATION_STREAK_THRESHOLD = 2` non-explicit 2-window bouncebacks or 3-window revisit cycles within `250 ms`, damp further non-explicit switches for `150 ms` and emit `WARN` `shell.window.focus_oscillation_damped` (including compact `pointer_info` on hover triggers).
     - Enforce stationary-mouse hover immunity in `tiling/stage.js` and `plugin-host/sandbox_bootstrap.js`: require at least two trusted primary mouse `pointermove` samples inside the same target tile with `>= 4 px` Euclidean displacement from that tile's entry anchor (`HOVER_MOTION_CONFIRM_PX = 4`), adaptively drop zero-delta (`movementX === 0 && movementY === 0`) synthetic move events once real pointer motion has been observed, and reset hover motion state on focus switches, layout changes, scroll, resize, pointerdown, and pointer leave so a stationary cursor never triggers hover focus while explicit keyboard shortcuts continue switching focus normally (subject to the `100 ms` rate limit).
   - Host `window` `"blur"` + `WeakMap<HTMLIFrameElement, string>`, trusted `plugin-bridge/1` `"sandbox:hover"` / `"sandbox:hover-leave"` (validated against live iframe bounds, rate-limited, host-verified for intra-tile motion, and translated into host coordinates for desktop hover-to-focus when `app.window_hover_focus` is enabled), and `"sandbox:focus"` keep tile focus and MRU order synced for external plugins without weakening isolation.
4. **4-Tier Presentation Modes (`shell/presentation_modes.js`):**
   - Orthogonal to workspace-wide Maximum Mode (`Alt+M`), every `WindowShell` supports four zero-reparent presentation tiers without reloading plugin DOM or iframes:
     - `normal`: Standard tiled or workspace-maximized window with header and drawers.
     - `pane-full` (`Alt+F`): Central pane fills 100% of its tile bounds, suppressing the WindowShell header and drawers while sibling tiles, Top Bar, and Ribbon remain visible.
     - `app-fullscreen` (`Alt+Shift+F`): Single tile covers 100% of the Stratomicon viewport, hiding Top Bar, Ribbon, sibling tiles, gutters, and WindowShell chrome while keeping the OS window normal.
     - `os-fullscreen` (`Alt+Ctrl+F` / `F11`): Same full-bleed single-tile presentation plus native OS display fullscreen via Tauri `window_set_fullscreen` (or browser Fullscreen API fallback), without overwriting saved normal window bounds.
   - Each window maintains a mode history stack so `Escape` (or `exitPresentationMode()`) steps back to the **previous mode** (e.g. `normal -> pane-full -> os-fullscreen -> Escape -> pane-full -> Escape -> normal`). Plugins decide independently how to render in each mode via `windowShell.onPresentationModeChange(...)`; verified Core plugins may pass `{ suppressShellExitControl: true }` when providing their own hover-reveal overlay UI, whereas external sandboxed plugins always keep the Shell's hover-reveal exit pill active.

## 4. Plugin Registration & Capability Abstractions (`context.shell` & `windowShell`)

All plugins interact strictly through frozen capability objects without touching Shell DOM, `fetch()`, or `window.__TAURI__`. See [Shell and Plugin API Reference](../guides/shell-and-plugin-api-reference.md) for exact function signatures, options, return types, and RPC payload schemas.

### 4.1 Global Shell API Summary (`context.shell`)

Full reference: [Tile App Shell API (`context.shell`)](../guides/shell-and-plugin-api-reference.md#3-tile-app-shell-api-contextshell).

| Capability Group | Primary Methods | Isolation & Routing Contract |
| :--- | :--- | :--- |
| **Slot registration** | `mountWindowSlot`, `registerTopBarStatusItem`, `registerRibbonAction`, `registerSettingsSection` | Guarded by declared `plugin.nom` slots (`window`, `top_bar`, `ribbon_action`, `settings`); `placement: "bottom"` is Core-only. |
| **Actions & commands** | `registerAction`, `registerCommand`, `listActions` | Zero extra manifest permissions. External IDs auto-prefix `<plugin_id>:` (`MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32`), route via host `"shell:command-run"`, and revoke on unload. |
| **Window lifecycle** | `spawnWindow`, `focusWindow`, `closeWindow`, `getOpenWindows`, `getFocusedWindowId` | External plugins see and control only own window types/instances; Core may address any registered type/window. Honors `window_mode single`, `onBeforeClose`, and `onCaptureCloseState`. |
| **Entity-blind routing** | `openEntity`, `openVaultFile`, `openSystemFile`, `openExternalLink` | Routes `.nom` entities to `nom_entity_host`, vault files via `CoreApi::open_vault_file` (`file_handler.window_slot` / `external_open` / `vault_file_host`), desktop files via revocable `/system-file/<token>` grants, and `url`/reveal-only `local_path` links via `link_routing.js`. |
| **Overlays & UX** | `openContextMenu`, `showContextMenu`, `showConfirm`, `showPrompt`, `showDialog`, `showPopover`, `notify`, `isModalOpen`, `openSettings`, `closeSettings` | Tier 4 Shell overlays (`z-index: 1300..1350`). `openContextMenu` merges contextual plugin actions and dispatches classic or radial menus (`context_menu_host.js`), translating iframe coordinates over `plugin-bridge/1`. |
| **Clipboard, media & events** | `copyText`, `clipboard`, `media`, `createIcon`, `on`, `emit`, `nomViews`, `fileViews` | `copyText` requires user activation for non-Core; `media.{registerSession,getActiveSession}` coordinates global single-active playback, Top Bar Media Link, and OS media controls (external plugins restricted to own `windowId` and `<= 8` sessions); `createIcon` emits `24x24` `1.8`-stroke SVGs; `core:*`/`vault:*`/`window:*`/`theme:changed`/`plugins:changed` are read-only for plugins. |

### 4.2 Per-Window Mini-Shell API Summary (`windowContext.windowShell`)

Full reference: [Per-Window Mini-Shell API (`windowContext` and `windowShell`)](../guides/shell-and-plugin-api-reference.md#4-per-window-mini-shell-api-windowcontext-and-windowshell).

| Capability Group | Methods | Behavior |
| :--- | :--- | :--- |
| **Header & metrics** | `setTitle`, `setSubtitle`, `setIcon`, `setDirty`, `setHeaderBadge`, `setHeaderActions`, `getMetrics`, `focus`, `close` | Updates host window header chrome and reads `{ width, height, sizeClass, drawerMode }`. |
| **Opt-in drawers** | `registerDrawerView`, `setDrawerOpen`, `activateDrawerView` | Mounts persistent views into `left`/`right`/`bottom` drawers; returns disposer. |
| **Lifecycle & state** | `onBeforeClose`, `onCaptureCloseState`, `onExternalFileDrop`, `registerStateProvider` | Intercepts close, saves undo-close snapshot, accepts OS file drops, and persists per-`windowId` disposable session state (pruned on close, preserved across vault switch/shutdown). |
| **Presentation modes** | `getPresentationMode`, `setPresentationMode`, `exitPresentationMode`, `onPresentationModeChange` | Cycles zero-reparent `normal`, `pane-full`, `app-fullscreen`, and `os-fullscreen` modes with per-window previous-mode `Escape` history; external plugins keep the Shell exit pill active. |
| **Transfers & clipboard** | `startDrag`, `registerDropTarget`, `registerClipboardTarget` | Host-brokered typed drag-and-drop (`MAX_DROP_TARGETS_PER_WINDOW = 8`, opt-in `Ctrl` copy mode) and unified Shell clipboard target registration. |

External sandboxed plugins (`STRAT-PLUGIN-022`, `STRAT-PLUGIN-024`) receive the identical `windowShell` API via `plugin-host/sandbox_bootstrap.js` and `sandbox_transfer.js`, rendering drawers locally inside the iframe while syncing header metadata, drawer toggles, close/drop hooks, and cross-window transfers over `plugin-bridge/1`.

## 5. Core Plugins and Declarative Views on the Tile Shell

Authoritative crate/plugin versions live in [`docs/codebase-map.md`](../codebase-map.md#12-crates-plugins-and-specs-version-matrix); full per-plugin feature guides live in [`docs/guides/plugins.md`](../guides/plugins.md#6-bundled-reference-plugins).

| Surface | Tier & Mode | Placement & Slots | Core Responsibilities & Tile Shell Integration |
| :--- | :--- | :--- | :--- |
| **`app-docs`** | Mandatory Core (`multi`) | `top` (`default true`), `settings` (`editor`) | Primary `.nom` workspace (`nom_entity_host`, `vault_file_host`). Shared `DocumentStore`/`CatalogStore`; hides paired companion `.xmp` sidecars across Files and Quick Switcher; per-window Back/Forward history, L/R drawers (`Files`, `Bookmarks`, `Tags`, `Search` / `Backlinks`, `Outgoing`, `Outline`, `History`), `.is-clipboard-cut` dimming, cross-window and inbound OS multi-selection `stratomicon/vault-files` + `stratomicon/system-fs-entries` drag-and-drop into folders, and `vault_shared` bookmarks. |
| **`app-sync`** | Mandatory Core (no window) | `top_bar` (`sync-status`), `settings` (`sync`) | WebDAV settings (`vault_shared` retention + `vault_local` credentials/URL), Top Bar sync/conflict pill, manual sync, and Conflict Center (`shell.showDialog`) synced via `app-sync:*` events. |
| **`app-log`** | Mandatory Core (`single`) | `bottom` (Core-only), `settings` (`diagnostics-settings`) | Virtualized diagnostic log console with `Filter` (Left), `Event detail` (Bottom), and `Diagnostics` (Right) drawers plus `device` config. |
| **`app-media`** | Optional Core (`multi`) | `none` (`file_handler.window_slot viewer`), `settings` (`Media`) | Unified image, byte-range HTML5 video, and audio viewports (`media_{viewport_shared,transport_shared,visual_stage}.js`) with full-space Image `Fit` (scaling both down and up across all 4 orientations and resizes with desktop wheel zoom), hover-reveal overlay UI in `pane-full`/`app-fullscreen`/`os-fullscreen`, non-destructive vector markup/crop export (canvas bounds `8192` px max edge / `33,554,432` px max area), Media Link single-playback coordination with background workspace playback (default keep playing; optional `video_pause_on_background`), Right XMP `Inspector`, read-only `onOpenSystemFile`, and `namespace app-media` `.nom` blocks (`app-media::image`, lazy click-to-load `app-media::video` and `app-media::audio`). |
| **`app-gallery`** | Optional Core (`single`) | `top`, `settings` (`Gallery`), `requires app-media` | Unified vault Images + Videos `createVirtualGrid` overview, L/R drawers (`Folders & filters`, `Details` with batch XMP tags & `Copy .nom block`), Settings link to `Settings -> Vault & storage` (`vault_storage`), and vault media import routing opens through `shell.openVaultFile`. |
| **`app-graph`** | Optional Core (`multi`) | `top` | Interactive global & local N-hop link graph synced to `shell:active-entity-changed` with L/R drawers (`Filters and groups`, `Physics and layout`, `Inspector`) and `vault_shared` `Record` presets. |
| **`app-pdf`** | Optional Core (`multi`) | `none` (`file_handler.window_slot viewer`) | Vault & read-only `onOpenSystemFile` PDF viewer (`referrerPolicy="no-referrer"` frames, plus embedded fallback) with Right `Inspector`/`Tools` drawers backed by optional `wasmi` ABI v2 inspection and transforms. |
| **`app-screenshot`** | Optional Core (`ribbon_action`) | `top` (`capture`), `settings` (`Screenshot`), `requires app-media` | Shell-wide screenshot tool (`Alt+Shift+S`): frozen selection overlay (region, Tile Window, fullscreen, aspect lock), vault PNG save, timed bottom-right preview card with OS PNG clipboard Copy, and `mode: "edit"` handoff into `app-media:viewer`. |
| **`app-table`** | Optional Core (no `ui_slot`) | `.nom` `block_handler` only | Zero-WASM `namespace app-table` `.nom` blocks (`app-table::table` static tables, `app-table::query` live query tables) under strict external-plugin parity. |
| **Declarative views** | External / zero-code (`multi`) | Auto `top` (`declarative-view:<plugin>:<view>`) | Native `table`/`list`/`board` renderers (`frontend/declarative/`) with Kanban drag-and-drop, roving keyboard navigation, entity-blind `shell.openEntity`, and persisted per-window filter/sort state. |

## 6. Keyboard Shortcuts (`7A`)

Shell shortcuts use dedicated `Alt+` bindings (keeping `Ctrl+` free for editors; suspended while host modals are open):

| Action | Shortcut |
| :--- | :--- |
| Switch to workspace `1..9` | `Alt+1`..`9` |
| Move focused window to workspace `1..9` | `Alt+Shift+1`..`9` |
| Open Fast Switcher (MRU; type `>` for commands) | `Alt+P` |
| Open Unified Command Palette | `Alt+Shift+P` |
| Toggle Maximum Mode | `Alt+M` |
| Toggle Window Full (`pane-full`) / App Fullscreen / OS Fullscreen | `Alt+F` / `Alt+Shift+F` / `Alt+Ctrl+F` (`F11`) |
| Step back one presentation mode (mode history) | `Escape` |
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

## 7. Disposable Per-Vault Session Persistence (`state/workspace.json`, `version: 2`)

Persisted in `<LOCAL_APP_DATA>/vaults/<vault_id>/state/workspace.json` when `app.restore_workspace_state == true` (`450 ms` debounce; atomic flush on vault switch, hide, and exit):

- **Shell Slice (`shell.version = 2`):** Stores `{ activeWorkspaceId, headerVisibility, lastDrawerOpenStateByType, nextWindowSequence, presets, version: 2, visibleWorkspaceCount, windows, workspaces }`. `lastDrawerOpenStateByType` maps `typeId` -> `{ bottomOpen, leftOpen, rightOpen }` from explicit Shell toggles; `presets` stores up to `MAX_LAYOUT_PRESETS = 8` workspace BSP templates.
- **Constant Depth Guarantee:** Flat `nodes[]` arrays keep JSON depth `<= 8`, within `MAX_WORKSPACE_STATE_JSON_DEPTH = 16` and `MAX_SHELL_STATE_BYTES = 64 KiB`.
- **Graceful Degradation:** Missing/disabled window types or `canRestore() === false` windows prune cleanly from the BSP tree (promoting surviving siblings). Legacy `version: 1` slices are ignored cleanly and replaced by the default window type.
- **Per-Window Plugin & Declarative State:** Plugins store per-`windowId` state under `plugins.<plugin_id>` via `context.state.registerProvider(...)` and reconcile against the live catalog; declarative views persist per-window filter/sort state alongside layout state.
