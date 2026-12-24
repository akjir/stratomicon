# Stratomicon UI Framework and App Shell Specification (Working Draft)

**Version:** 0.2.0-draft
**Status:** Working Draft (replaces [UI Framework 0.1.0](strat-ui-framework-spec-0.1.0.md) seven-region layout with the Fractal Tile Window Shell)
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This document specifies Stratomicon's **Fractal Tile App Shell** (`frontend/`), its three-region outer chrome, Binary Space Partitioning (BSP) tiling stage with flat zero-reparent DOM projection, per-window container-responsive mini-shell, single-window vs multi-window plugin lifecycle, uniform Core and External plugin isolation boundaries, entity-blind capability routing, disposable `version: 2` session persistence, and desktop/mobile adaptation across **Windows, Linux, and Android** (iOS architecturally considered via Tauri v2, untested; macOS out of scope).

For visual design tokens, contrast, radii, stacking tiers, and `.nom` block archetypes, see [UI Design Language 0.1.0-draft](strat-ui-design-spec-0.1.0-draft.md). For the built-in plugin UI library (`context.ui`), see [UI Kit 0.1.0-draft](strat-ui-kit-spec-0.1.0-draft.md). For normative plugin manifest, permission, and `<iframe sandbox="allow-scripts">` `plugin-bridge/1` RPC contracts, see [STRAT-PLUGIN 0.4.0-draft](strat-plugin-spec-0.4.0-draft.md). For non-expert visual walkthroughs and diagrams, see [`docs/guides/tile-shell-architecture.md`](../guides/tile-shell-architecture.md) and [`docs/guides/plugins.md`](../guides/plugins.md).

## 1. Core Architectural Invariants

1. **Three-Region Outer Skeleton:** The App Shell owns only three structural regions (**Region A: Ribbon**, **Region B: Top Bar**, **Region C: Tiling Stage**) plus Shell-owned overlays (Vault switcher/manager, Settings modal, Fast Switcher, context menus, confirmation/prompt/custom dialogs, and bottom-right Undo toasts). The legacy seven-region shell (`Status bar`, global `Left panel`, global `Right panel`, global `Bottom panel`, global `Titlebar` tabs, single-active `Viewport`) is discarded.
2. **100% Pure Plugin `app-base` and Zero Shell Hardcodes:** `frontend/` contains zero references to `"app-base"`, `"nom-workspace"`, or any domain-specific entity/block type. `plugins/core/app-base/` and `plugins/core/app-log/` register exclusively through the same public `context.shell`, `windowContext.windowShell`, `context.ui`, and `context.state` abstractions exposed to every plugin. No Core-only DOM ID injection (`paneElementId`, `tabElementId`, `elementId`) exists.
3. **Bare Skeleton Independence (`STRATOMICON_DISABLE_APP_PLUGINS=1`):** Excluding all `app-*` Core plugins yields a fully functional bare Tile Shell where Workspaces `1..9`, Vault creation/switching/management, Settings, External plugins, Declarative views, and Top Bar chrome continue operating without errors.
4. **Zero-Reparent Flat DOM Projection:** Logical BSP split trees live strictly in JavaScript state (`bsp_tree.js`, `layout_solver.js`). Every live `WindowShell` mounts as a direct flat child of `.tile-stage-windows` positioned via integer-exact coordinates. Background workspaces and non-focused windows in Maximum Mode remain mounted with `visibility: hidden; pointer-events: none; inert = true; aria-hidden = "true"`. Splitting, dragging, swapping, moving across workspaces, or maximizing NEVER reparents DOM nodes and NEVER reloads sandboxed external `<iframe>` plugins.
5. **Single Window per Tile Leaf:** Each BSP leaf hosts exactly one window instance (no Shell-level window tab stacking). Dropping a dragged window onto a tile's center zone (`0.24..0.76`) swaps the two windows. Individual plugins remain free to render internal tabs inside their own central surface (for example `app-base` document tabs).
6. **Isolation with Freedom:** External JS UI plugins execute strictly inside `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256-pinned CSP, `connect-src 'none'`, zero host DOM/token/Tauri access) over authenticated `plugin-bridge/1` `MessageChannel` RPC, while still receiving host-injected `stratomicon-ui.css`, safe-DOM `context.ui`, and full `windowShell` header and drawer coordination. Verified Core plugins (`origin core`, compile-time SHA-256 whitelisted) execute directly in the App Shell realm (`CoreIntegrated`) for zero-latency editing while obeying the exact same public plugin abstractions. Declarative-only plugins execute zero JavaScript (`DataModelOnly`).

## 2. Three-Region Outer Shell Skeleton

![Fractal Tile App Shell three-region layout and per-window mini-shell](../assets/app-shell-layout.svg)

### 2.1 Region A: Ribbon (`frontend/ribbon_bar.js`)

- **Desktop / Tablet (`>= 640px`):** Fixed far-left vertical launcher rail (`44px` wide, `data-ribbon-placement="left"`).
- **Mobile (`< 640px`):** Automatically relocates into a `54px` **Bottom Navigation Bar** (`data-ribbon-placement="bottom"`) with compact text labels and a dedicated Fast Switcher trigger, reclaiming reading width and improving thumb reach.
- **Top Launcher List:** Sorted deterministically by `(order, id)`. Renders one launcher per registered `window` type (with `placement == "top"`) and `ribbon_action`, plus every active zero-code declarative `.nom` view (`shell_declarative_views.js`). Multi-window launchers display an open-window counter badge (`2`, `3`, ...) and active-workspace focus accent; single-window launchers display an active highlight dot/bar when open.
- **Ribbon Launch Policy (`1A`):**
  - `window_mode: "multi"` (`singleton: false`): Click spawns a new independent window instance in the active workspace (splitting the focused tile along its longest axis). `Shift+Click` also spawns a new instance.
  - `window_mode: "single"` (`singleton: true`): Hard cap of at most 1 live instance across all workspaces (`1..9`). Click (and `Shift+Click` / `spawnWindow`) focuses the existing instance, switching to its workspace if needed; spawns the single instance only when none exists.
- **Utility & Core Bottom Zone:**
  - Core-only `placement: "bottom"` launchers (such as `app-log` when `logging.enabled == true`) mount directly above the anchored Shell footer controls.
  - Desktop Balance splits button (`Alt+B` / `Ctrl+Shift+B`) resets all split ratios in the active workspace to `0.5`.
- **Anchored Shell Footer (Always Present):** Vault switcher button (`Vault`, opening the Vault switcher popover and Vault manager) and Settings button (`Settings`, opening the Settings modal).

### 2.2 Region B: Top Bar (`frontend/top_bar.js`)

Single compact horizontal bar (`38px` desktop, `44px` mobile):

1. **Left Cluster (Workspaces `1..5 -> 9`):**
   - Five workspaces (`1..5`) are always visible on startup; clicking `+` expands workspaces up to `MAX_WORKSPACES = 9` (`2B`).
   - Occupied workspaces show a live indicator and window count; active workspace highlights with `--accent`.
   - Double-clicking a workspace pill renames it inline (`<= 24` chars, persisted in `workspace_state.json`).
   - Every workspace pill exposes `[data-workspace-drop-target="<id>"]` so dragging any window header onto a pill transfers that window into the target workspace cleanly.
2. **Center Cluster (Active Window & Layout Controls + Frameless OS Drag):**
   - **Active Window Fast Switcher Pill (`4A`):** Shows `<icon> <window title> (<position>/<total>)` in Maximum/Auto-max modes and quick switcher access on all sizes; clicking opens the Fast Switcher (`Ctrl+Tab` / `Ctrl+P` / `Alt+P`).
   - **Layout Mode Toggle:** Cycles Tiled vs Maximized mode (displaying `Auto-max` indicator when forced below `720px`).
   - **Header Visibility Toggle (`6B`):** Toggles desktop window headers between `auto` (`hover-reveal`) and `pinned` (persisted via `app.window_header_mode` in `config.nom`; hidden on touch devices where `touch-bar` is always active).
   - **Frameless OS Drag Spacer:** On desktop Tauri (`app.window_frame == "custom"`), empty space initiates native OS window dragging (`startWindowDragging`) and double-click toggles OS maximize (`toggleWindowMaximize`).
3. **Right Cluster (Status Pills, Utility Controls, OS Window Controls):**
   - **Plugin Top Bar Status Pills (`region top_bar`, `8A`):** Compact status/sync/conflict indicators (for example `app-base` Sync conflicts badge and Vault stats pill) sorted by `(order, id)`.
   - **Shortcuts (`?`)** and **Theme toggle (Dark / Light)**.
   - **Pinned Desktop OS Window Controls (`114px` = `3 x 38px`):** Minimize, Maximize/Restore, and Close controls displayed only on desktop Tauri with `app.window_frame == "custom"` (hidden in native frame mode, browser debug mode, and Android).

### 2.3 Region C: Tiling Stage & Transient Toasts (`frontend/tiling_stage.js`, `frontend/shell_toasts.js`)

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

## 3. Per-Window Container-Responsive Mini-Shell (`frontend/window_shell.js`)

Every tiled window instance wraps plugin content in a standardized `WindowShell` with `isolation: isolate` and CSS container queries (`container-name: tile-window-frame` on the outer frame, `container-name: tile-window-body` on the body):

1. **Window Header (`31px` desktop / `40px` `touch-bar` mobile):**
   - **Desktop `hover-reveal` (`app.window_header_mode == "auto"`):** Hidden at rest (`opacity: 0; pointer-events: none`), revealing smoothly on hover over a `14px` invisible top edge sensor (`.tile-window-hover-sensor`) or keyboard focus inside the header (`:focus-within`). Focused tile displays a subtle `1px` `--accent` border so active focus is always unmistakable at rest.
   - **Desktop `pinned` (`app.window_header_mode == "pinned"`):** Always visible above the body.
   - **Coarse-Pointer / Mobile (`touch-bar`):** Always visible `40px` bar with touch-friendly buttons.
   - **Header Contents:** Drag grip + icon + live title (`setTitle`) + dirty indicator dot (`setDirty`) + optional mono badge (`setHeaderBadge`) + conditional Left/Right/Bottom drawer toggle buttons (rendered ONLY when that window registers `>= 1` view on that side) + optional plugin header actions + maximize/restore + overflow `⋮` menu (drawer toggles, Split right, Split below, Flip split direction, Maximize/Restore, Move to WS `1..N`, Close window) + close button (`×`).
   - **Progressive Compaction (`@container tile-window-frame`):**
     - `<= 459px`: hides secondary header badge and inline quick-split controls (remaining accessible via `⋮`).
     - `<= 319px`: hides non-essential header buttons into `⋮`, keeping grip, title, `⋮`, and close accessible.
2. **Opt-In Per-Window Drawers (`left`, `right`, `bottom`):**
   - Plugins opt into drawers dynamically per window via `windowShell.registerDrawerView("left" | "right" | "bottom", { id, title, icon, order, default, mount(container, drawerCtx) })`.
   - Multi-view drawers automatically render a compact icon/tab switcher header inside the drawer.
   - **Container-Responsive Docked vs Overlay Switching (`window_shell.js` + `responsive_policy.js`):**
     - Tile width `>= 760px`: both Left and Right drawers may dock inline simultaneously (clamped so the central `.tile-window-surface` preserves `>= 250px`).
     - Tile width `520px..759px`: at most one side drawer docks inline at a time; opening the opposite side closes the first.
     - Tile width `< 520px`: Left and Right drawers automatically convert to **window-scoped slide-over overlays** (`position: absolute; z-index: 10`) dimmed by a local `.tile-drawer-scrim` scoped strictly to that single window (never dimming sibling tiles!).
   - Docked drawers include internal drag resize handles (`160px..360px` width for Left/Right, `110px..360px` height for Bottom).
3. **Iframe Focus Tracking:**
   - Host `window` `"blur"` detection paired with `WeakMap<HTMLIFrameElement, string>` AND authenticated `plugin-bridge/1` `"sandbox:focus"` messages ensure clicking inside a sandboxed external plugin iframe immediately updates the enclosing tile's focused state and active workspace MRU order.

## 4. Plugin Registration & Capability Abstractions (`context.shell` & `windowShell`)

All plugins (Core and External) interact strictly through frozen capability abstractions without touching Shell DOM, `fetch()`, or `window.__TAURI__`:

### 4.1 Global Shell API (`context.shell`)

| Method | Guard / Scope | Behavior |
| :--- | :--- | :--- |
| `registerWindowType(spec)` | Declared `region window` slot (or host declarative view) | Registers a spawnable Tile Window Type (`id`, `title`, `icon`, `windowMode: "single" \| "multi"`, `placement: "top" \| "bottom" \| "none"`, `capabilities`, `minWidth`, `minHeight`, `default`, `order`, `ribbonVisible`, `canRestore`, `onOpenEntity`, `mount(windowContext)`). |
| `registerTopBarStatusItem(spec)` | Declared `region top_bar` slot | Mounts a compact status/sync/conflict pill in the Top Bar right cluster (`id`, `title`, `order`, `mount(container)`). |
| `registerRibbonAction(spec)` | Declared `region ribbon_action` slot | Registers a standalone Ribbon utility button (`placement: "bottom"` Core-only). |
| `registerSettingsSection(spec)` | Declared `region settings` slot | Registers a custom section panel inside the Settings modal. |
| `spawnWindow(typeId, options?)` | Own window types for External; any registered type for Core | Spawns a window (or focuses the sole instance when `windowMode === "single"`), with optional `{ workspaceId, splitDirection, launchParams, focus }`. |
| `focusWindow(windowId)` / `closeWindow(windowId)` | Own windows for External; any for Core | Focuses (switching workspace if needed) or closes a window (honoring `onBeforeClose`). |
| `getOpenWindows()` / `getFocusedWindowId()` | Own windows filtered for External | Returns immutable window metadata snapshots. |
| `openEntity(entityId, blockId?, options?)` | Active plugin with `file:read` (or declarative view) | Entity-blind routing to an active Window Type declaring capability `nom_entity_host` (reusing focused/active-workspace host or spawning the default host). |
| `notify(message, tone?, undoHandler?)` | Active plugin | Displays a transient bottom-right toast (`tone: "info" \| "success" \| "warn" \| "error"`, optional `undoHandler` callback enabling the inline `Undo` button). |
| `showContextMenu(x, y, items)` / `showConfirm` / `showPrompt` / `showDialog` / `showPopover` | Focused window owner or active user intent | Renders Tier 4 Shell-managed overlays (`z-index: 1300..1350`). |
| `openSettings(tabId?)` / `closeSettings()` | Own section IDs for External | Opens or closes the Settings modal. |
| `copyText(text)` | User activation required for non-Core | Copies plain text via `shell_clipboard.js` (Tauri clipboard -> browser clipboard -> fallback). |
| `createIcon(name, extraClass?)` | All plugins | Creates safe monochrome `24x24` `1.8`-stroke SVG icons from the unified icon catalog (`frontend/shell_icons.js`). |
| `on(topic, fn)` / `emit(topic, payload)` | Reserved `core:*` / `vault:*` / `window:*` / `theme:changed` / `plugins:changed` read-only for plugins | Subscribes to reactive events and emits plugin-scoped custom topics. |
| `nomViews` / `fileViews` | Capability-checked | Entity-blind `.nom` entity/block Web Component host and non-`.nom` file-handler mount services. |

### 4.2 Per-Window Mini-Shell API (`windowContext.windowShell`)

Passed into `mount(windowContext)` alongside `{ container, signal, windowId, windowShell, workspaceId }`:

- `setTitle(title)`, `setDirty(dirty)`, `setHeaderBadge(text | null, tone?)`
- `setHeaderActions(elements)` (replaces optional inline plugin actions in the window header)
- `registerDrawerView(side, { id, title, icon, order?, default?, onActivate?, mount(container) })` -> disposer
- `setDrawerOpen(side, open)`, `activateDrawerView(side, viewId)`
- `getMetrics()` -> `{ width, height, sizeClass, drawerMode }`
- `focus()`, `close()`
- `onBeforeClose(async () => boolean)` -> disposer, `onExternalFileDrop(handler)` -> disposer

For sandboxed External JS UI plugins (`STRAT-PLUGIN-022`), `plugin_sandbox_bootstrap.js` provides the exact same `windowContext.windowShell` interface inside the `<iframe sandbox="allow-scripts">`, rendering opt-in drawers inside the iframe's local `.tile-window-body` (sharing in-memory JS state with its central canvas) while synchronizing header titles, badges, drawer toggle buttons, and open/close commands with the host `WindowShell` over `plugin-bridge/1`.

## 5. First-Party Core Plugins and Declarative Views on the Tile Shell

1. **`app-base` (100% Pure Multi-Window Core Plugin):**
   - Declares `region window` (`id nom-workspace`, `window_mode multi`, `capabilities nom_entity_host`, `default true`), `region top_bar` (`sync-conflicts`, `vault-stats`), and `region settings` (`editor-settings`).
   - Maintains shared vault-level services (`CatalogStore`, `DocumentStore`, `SaveQueue`, `ConflictController`, reactive event bridge) once per activation.
   - Each spawned `app-base` window owns its own independent internal document tab bar inside its central surface, its own Left drawers (`Files`, `Search`), its own Right drawers (`Backlinks`, `Outgoing links`, `Blocks outline`), its own Display/Edit/Raw state, and its own `DocumentStore.retain(windowId)` subscription so viewing the same `.nom` file in two tiled windows stays synchronized live.
2. **`app-log` (100% Pure Single-Window Core Plugin):**
   - Declares `region window` (`id log-viewer`, `window_mode single`, `placement bottom`) and `region settings` (`diagnostics-settings`).
   - Renders its virtualized diagnostic console in the central surface, a Left filter drawer (`Filter`), and a Bottom structured event detail drawer (`Event detail`).
3. **Zero-Code Declarative `.nom` Views (`shell_declarative_views.js`):**
   - Every validated `DeclarativeViewSpec` (`table`, `list`, `board`) from active plugins automatically registers as a `window_mode: "multi"` Tile Window Type (`declarative-view:<pluginId>:<viewId>`).
   - Clicking `open_entity` actions calls entity-blind `shell.openEntity(entityId, blockId)` without naming `app-base`.

## 6. Keyboard Shortcuts (`7A`)

Primary desktop bindings (`Ctrl`) pair with browser-safe `Alt` aliases (skipped while typing in editable inputs unless `Ctrl`/`Alt` navigation overrides apply, and suspended while host modals are open):

| Action | Desktop Primary | Browser-Safe Alias |
| :--- | :--- | :--- |
| Switch to workspace `1..9` | `Ctrl+1`..`9` | `Alt+1`..`9` |
| Move focused window to workspace `1..9` | `Ctrl+Shift+1`..`9` | `Alt+Shift+1`..`9` |
| Open Fast Switcher (MRU) | `Ctrl+Tab` / `Ctrl+P` | `Alt+P` |
| Toggle Maximum Mode | `Ctrl+M` | `Alt+M` |
| Split focused window (or flip direction) | `Ctrl+\` / `Ctrl+R` | `Alt+\` / `Alt+R` |
| Balance all split ratios (`0.5`) | `Ctrl+Shift+B` | `Alt+B` |
| Toggle window headers (`auto` / `pinned`) | None | `Alt+H` |
| Focus directional neighbor | None | `Alt+Arrow` |
| Swap with directional neighbor | None | `Alt+Shift+Arrow` |
| Toggle focused window Left / Right drawer | `Ctrl+[` / `Ctrl+]` | `Alt+[` / `Alt+]` |
| Resize or reset focused split gutter | `Arrow` / `Shift+Arrow` / `Enter` (`0`) | Same (on focused split gutter) |
| Close focused window | `Ctrl+Shift+W` | `Alt+Q` |
| Undo last workspace/window layout action | None | `Alt+Z` |
| Show keyboard shortcuts cheat sheet | `?` | `?` |

## 7. Disposable Per-Vault Session Persistence (`workspace_state.json`, `version: 2`)

Persisted inside `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json` when `app.restore_workspace_state == true` (debounced `450 ms`, flushed atomically on vault switch, hide, and exit):

- **Shell Slice (`shell.version = 2`):** Stores `{ activeWorkspaceId, headerVisibility, nextWindowSequence, version: 2, visibleWorkspaceCount, windows: [{ dirty, drawerState, icon, pluginId, title, typeId, windowId, workspaceId }], workspaces: [{ focusedWindowId, id, label, layoutMode, mruWindowIds, nodes: [...], rootNodeId }] }`.
- **Constant Depth Guarantee:** Flat `nodes` arrays keep maximum JSON nesting depth `<= 8` regardless of fractal BSP tree depth, strictly within Rust's `MAX_WORKSPACE_STATE_JSON_DEPTH = 16` and `MAX_SHELL_STATE_BYTES = 64 KiB`.
- **Graceful Degradation:** On restore, any saved window whose plugin or Window Type is currently disabled, missing, or returns `canRestore() === false` is pruned cleanly from its workspace BSP tree (promoting surviving siblings without leaving orphan splits). Legacy `version: 1` Shell slices are ignored cleanly, spawning the preferred `default` window type.
- **Per-Window Plugin State:** Plugins persist per-window state keyed by `windowId` inside their own `plugins.<plugin_id>` slice via `context.state.registerProvider(...)`, reconciling restored entities against the live vault catalog.
