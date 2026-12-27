# ADR-0002: Tile Window Shell, Pure Plugin Core, and Isolated Plugin Abstractions

**Status:** Accepted
**Date:** 2026-12-24
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Related Specifications:** [UI Framework 0.2.0](../specs/strat-ui-framework-spec-0.2.0.md), [STRAT-PLUGIN 0.4.0](../specs/strat-plugin-spec-0.4.0.md), [STRAT-UI-KIT 0.1.0](../specs/strat-ui-kit-spec-0.1.0.md), [UI Design Language 0.1.0](../specs/strat-ui-design-spec-0.1.0.md), [STRAT-CONFIG 0.9.0](../specs/strat-config-spec-0.9.0.md)

## 1. Context

Stratomicon's initial seven-region App Shell (`Status bar`, `Left panel`, `Right panel`, `Ribbon`, `Viewport`, `Titlebar`, `Bottom panel`) locked the workspace to one active viewport at a time (at most a 2-pane horizontal split inside a single plugin) and shared global side panels and titlebar tabs across that single active owner. That architecture created four structural limitations:

1. **No cross-plugin side-by-side workflows:** Users could not tile a `.nom` document workspace beside a declarative Kanban board, a diagnostic log console, or an external sandboxed plugin window.
2. **Legacy Core coupling:** Earlier `app-base` (now `app-docs`) and `app-log` injected hardcoded host DOM IDs (`paneElementId`, `tabElementId`, `elementId`), owned a special 2-pane split protocol (`setViewportSplit`, `setTabsState`), and declarative views hardcoded `activateViewport("nom-workspace")`.
3. **Weak external plugin ergonomics inside strict isolation:** External JS UI plugins ran inside `<iframe sandbox="allow-scripts">` with zero UI kit components, no per-window drawer coordination, and separate disconnected iframes per shell slot.
4. **Heavy chrome on small screens and tiled layouts:** Seven fixed outer regions consumed horizontal and vertical space on narrow tiles and mobile screens.

An interactive prototype (`prototypes/tile-ui/`) validated a Binary Space Partitioning (BSP) tiling window manager with a minimal three-region outer skeleton, per-window container-responsive mini-shells, and explicit single-window vs multi-window plugin launch semantics.

## 2. Decision

On branch `tile-ui`, Stratomicon discards the legacy seven-region App Shell completely and adopts the **Tile Window Shell** as the sole production UI architecture:

1. **Three-Region Outer Skeleton:**
   - **Region A (Ribbon):** Vertical far-left launcher rail (`44px`) on desktop and tablet that moves to a `54px` Bottom Navigation Bar below `640px` (`5A`). Hosts registered plugin window-type launchers (with multi-window counts), Core bottom-placed utility launchers (`placement bottom`, such as `app-log`), Balance splits, and permanently anchored Shell-owned Vault switcher and Settings controls.
   - **Region B (Top Bar):** Compact single header strip (`38px` desktop, `44px` mobile) containing fixed-expandable Workspaces `1..5` expandable via `+` up to `9` with double-click rename (`2B`), the Active Window Fast Switcher pill (`4A`), Tiled/Maximized/Auto-max toggle, Pinned/Hover-reveal window header toggle (`6B`), frameless Tauri OS drag spacer, right-aligned Top Bar plugin status pills (`8A`), `?` shortcuts trigger, theme toggle, and pinned desktop OS window controls.
   - **Region C (Tiling Stage):** Flat-projected BSP tiling area hosting one window instance per leaf tile (`3A`, center drop swaps windows; each tiled window shows one active view with Back/Forward history and zero internal document tabs). Global Status bar is removed and replaced by Top Bar status pills plus bottom-right transient floating toast notices with inline `Undo` actions (`8A`).
2. **Zero-Reparent Flat DOM Projection:**
   - The BSP split tree exists strictly in JavaScript state (`tiling/bsp_tree.js` + `tiling/layout_solver.js`). Every live `WindowShell` mounts as a direct flat child of `.tile-stage-windows` positioned with integer-exact coordinates.
   - Background workspace windows and non-focused windows in Maximum Mode remain mounted with `visibility: hidden`, `pointer-events: none`, `inert = true`, and `aria-hidden = "true"`. Splitting, dragging, swapping, maximizing, or switching workspaces never reparents DOM nodes and therefore never reloads sandboxed external `<iframe>` plugins or resets editor scroll/caret state.
   - Shell layout persists in `workspace_state.json` (`shell` slice, `version: 2`) as flat arrays of workspaces, BSP nodes, and windows (constant JSON depth `<= 8`, well within `MAX_WORKSPACE_STATE_JSON_DEPTH = 16`).
3. **Per-Window Container-Responsive Mini-Shell:**
   - Each window instance is an isolated container (`isolation: isolate`, CSS container queries on `tile-window-frame` and `tile-window-body`) with always-visible `pinned` headers on desktop by default (`6B`, toggleable to Hyprland-style `auto` hover-reveal and persisted in `app.window_header_mode`, or automatic `touch-bar` on coarse-pointer/mobile devices).
   - Plugins opt into per-window Left, Right, and Bottom drawers through `windowContext.windowShell.registerDrawerView(...)`. Drawers automatically dock inline with internal resize handles on wide tiles (`>= 760px` dual, `>= 520px` single) and collapse into window-scoped slide-over overlays on narrow tiles (`< 520px`).
4. **Explicit Single-Window vs Multi-Window Plugins (`1A`):**
   - `STRAT-PLUGIN 0.4.0` (`plugin_spec 0.4.0`) replaces legacy 7-region slots with four Tile Shell regions (`window`, `top_bar`, `ribbon_action`, `settings`).
   - `window` slots declare `window_mode multi` (default; Ribbon click spawns a new independent tiled window) or `window_mode single` (hard cap of 1 live instance across all workspaces; Ribbon click or `spawnWindow` focuses the existing instance and switches workspace if needed).
5. **100% Pure Core Plugins (Mandatory `app-docs`, `app-sync`, `app-log`; Optional `app-images`, `app-gallery`, `app-pdf`) with Zero Shell Hardcodes:**
   - Mandatory Core plugins `app-docs` (`window_mode multi`, `capabilities nom_entity_host vault_file_host`, `config_modules editor history`), `app-sync` (`top_bar` + `settings`, `permissions config:read config:write sync:manage`, `config_modules sync`), and `app-log` (`window_mode single`, `placement bottom`, `config_modules logging`), together with Optional Core plugins `app-images` (`required false`, `window_mode multi`, `placement none`, `file_handler.window_slot viewer`, `app-images::image` block), `app-gallery` (`required false`, `requires app-images`, `window_mode single`, `placement top`, vault image overview and import), and `app-pdf` (`required false`, `window_mode multi`, `placement none`, `file_handler.window_slot viewer`, Right `Inspector`/`Tools` drawers, optional WASM inspector + toolkit), interact with the Shell exclusively through the public plugin abstractions (`context.shell`, `windowContext.windowShell`, `context.ui`, `context.transport`, `context.config`, `context.files`, `context.state`, `context.log`, `context.signal`).
   - All Core-only DOM ID injection (`paneElementId`, `tabElementId`, `elementId`) and hardcoded `"nom-workspace"` references are removed from `frontend/`. Declarative views and plugins open `.nom` entities via entity-blind `shell.openEntity(entityId, blockId)` routed to any active window type declaring capability `nom_entity_host`, and open vault files via authoritative `shell.openVaultFile(relativePath, options?)` (`frontend/shell/file_routing.js`), which resolves `CoreApi::open_vault_file` (honoring `Settings -> File handling`, `file_handler.window_slot`, `external_open`, and `vault_file_host` fallback).
   - `app-docs` drops its legacy 2-pane split controller and internal document tabs; each spawned `app-docs` window hosts one active document or vault file view with per-window Back/Forward history and Left/Right drawers (including Version history) while sharing vault-level `DocumentStore` synchronization.
6. **Isolation with Freedom ("As Isolated as Necessary, As Free as Possible"):**
   - External JS UI plugins remain strictly isolated inside `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256-pinned CSP, `connect-src 'none'`, zero host DOM/token/Tauri access) over authenticated `plugin-bridge/1` `MessageChannel` RPC.
   - Inside that sandbox, external plugins receive host-injected `stratomicon-ui.css`, a safe-DOM `context.ui` library, and full `windowShell.*` drawer/header coordination (rendering drawers in the window's single sandboxed iframe while mirroring toggle controls and state to the host Window Header).
   - Verified Core plugins (`origin core`, compile-time SHA-256 whitelisted) execute in the main Shell realm (`CoreIntegrated`) for zero-latency native editing while respecting the exact same public Shell and UI Kit abstractions. Declarative-only plugins execute zero JavaScript (`DataModelOnly`). WASM modules execute in fuel-metered `wasmi` ABI v2 (`WasmSandbox`).

## 3. Consequences

### Positive
- Arbitrary cross-plugin tiling (`app-docs` beside `task-tracker`, `app-log`, or external sandboxed windows) across up to 9 workspaces with zero iframe reloads.
- True architectural symmetry: mandatory `app-docs`, `app-sync`, and `app-log` plus optional `app-images`, `app-gallery`, and `app-pdf` have zero privileged UI backdoors in `frontend/` and can be replaced or disabled cleanly (`STRATOMICON_DISABLE_APP_PLUGINS=1` or per-plugin toggles for optional Core plugins).
- Dramatically smaller, cleaner plugin manifest (`4` regions instead of `11`) and uniform per-window drawer ergonomics across Core and External plugins.
- Full mobile usability (`< 640px` bottom navigation bar, touch-bar headers, overflow `⋮` window menu, automatic Maximum Mode below `720px`).

### Trade-offs and Migration Notes
- Breaking change for `plugin.nom` manifests (`plugin_spec 0.3.0` -> `0.4.0`): legacy seven-region manifests are rejected cleanly (`unsupported_plugin_spec`) rather than carrying legacy compatibility shims.
- Legacy `workspace_state.json` `shell` entries (`version: 1`) are ignored cleanly on first launch of `tile-ui`, spawning the default workspace cleanly and persisting `version: 2` flat tile state.
- Legacy `app.left_panel_open` and `app.right_panel_open` defaults are removed in favor of `app.window_header_mode` (`pinned` | `auto`, default `pinned`).
