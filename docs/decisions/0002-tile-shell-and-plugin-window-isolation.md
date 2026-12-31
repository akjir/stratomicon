# ADR-0002: Tile Window Shell, Pure Plugin Core, and Isolated Plugin Abstractions

**Status:** Accepted
**Date:** 2026-12-24
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Related Specifications:** [UI Framework](../specs/strat-ui-framework-spec.md), [STRAT-PLUGIN](../specs/strat-plugin-spec.md), [STRAT-UI-KIT](../specs/strat-ui-kit-spec.md), [UI Design Language](../specs/strat-ui-design-spec.md), [STRAT-CONFIG](../specs/strat-config-spec.md)

## 1. Context

Stratomicon's initial seven-region App Shell (`Status bar`, `Left/Right/Bottom panel`, `Ribbon`, `Viewport`, `Titlebar`) locked the UI to one active viewport at a time with shared global chrome, creating four limitations:

1. **No cross-plugin tiling:** Users could not place `.nom` notes beside a Kanban board, log console, or external sandboxed plugin.
2. **Legacy Core coupling:** Earlier `app-base` (now `app-docs`) and `app-log` injected hardcoded host DOM IDs (`paneElementId`, `tabElementId`, `elementId`), owned a special 2-pane split protocol, and declarative views hardcoded `activateViewport("nom-workspace")`.
3. **Weak external ergonomics:** Sandboxed `<iframe sandbox="allow-scripts">` plugins lacked UI kit components, per-window drawer coordination, and unified window frames.
4. **Heavy chrome on small screens:** Seven outer regions consumed excessive space on narrow tiles and mobile viewports.

Prototype `prototypes/tile-ui/` validated a Binary Space Partitioning (BSP) tiling shell with three outer regions, per-window mini-shells, and single- vs multi-window plugin modes.

## 2. Decision

On branch `tile-ui`, Stratomicon replaces the seven-region shell with the **Tile Window Shell**:

### 2.1 Three-Region Outer Skeleton
- **Region A (Ribbon):** `44px` left rail moving to a `54px` Bottom Navigation Bar at `< 640px` (`5A`). Hosts plugin launchers (with multi-window counts), Core bottom utilities (`placement bottom`), and anchored Vault switcher and Settings controls.
- **Region B (Top Bar):** `38px` desktop / `44px` mobile bar with Workspaces `1..5` (expandable to `9`, double-click rename, `2B`), Fast Switcher (`4A`), Tiled/Maximized/Auto-max toggle, Pinned/Hover-reveal header toggle (`6B`), frameless OS drag spacer, right-aligned plugin status pills (`8A`), `?` shortcuts, theme toggle, and desktop OS controls.
- **Region C (Tiling Stage):** Flat-projected BSP stage with one window per leaf (`3A`, center drop swaps; one active view + Back/Forward history, zero internal tabs). Top Bar pills and bottom-right Undo toasts (`8A`) replace the global Status bar.

### 2.2 Zero-Reparent Flat DOM Projection
- The BSP tree lives only in JS (`tiling/bsp_tree.js`, `tiling/layout_solver.js`); every live `WindowShell` mounts as a flat child of `.tile-stage-windows` at integer coordinates.
- Hidden background workspace and Maximum Mode windows keep `visibility: hidden`, `pointer-events: none`, `inert = true`, `aria-hidden = "true"`. Layout operations never reparent DOM nodes, preserving `<iframe>` state and editor scroll/caret positions.
- `state/workspace.json` (`shell`, `version: 2`) saves flat `nodes[]`/`windows[]` arrays (`depth <= 8`, within `MAX_WORKSPACE_STATE_JSON_DEPTH = 16`).

### 2.3 Container-Responsive Per-Window Mini-Shell & Cardinality (`1A`)
- Each window enforces `isolation: isolate` and container queries (`tile-window-frame`, `tile-window-body`) with `pinned` desktop headers (`6B`, toggleable to `auto` via `app.window_header_mode`, or `touch-bar` on touch/mobile).
- Opt-in L/R/B drawers (`registerDrawerView`) dock inline on wide tiles (`>= 760px` dual, `>= 520px` single) and open as window-scoped overlays at `< 520px`.
- `STRAT-PLUGIN 0.4.0` (`plugin_spec 0.4.0`) defines four regions (`window`, `top_bar`, `ribbon_action`, `settings`) with `window_mode multi` (spawns new tile) vs `single` (max 1 live instance across all workspaces).

### 2.4 100% Pure Core Plugins & Isolation with Freedom
- Mandatory (`app-docs`, `app-sync`, `app-log`) and Optional (`app-media`, `app-gallery`, `app-pdf`, etc.) Core plugins use public abstractions only (`context.shell`, `windowShell`, `context.ui`, `context.transport`, `context.settings`, `context.files`, `context.state`, `context.log`, `context.signal`); Core DOM ID injection and `"nom-workspace"` hardcodes are removed.
- Entity-blind routing: `shell.openEntity` targets `nom_entity_host`; `shell.openVaultFile` (`shell/file_routing.js`) resolves `CoreApi::open_vault_file` (`file_handler.window_slot`, `external_open`, `vault_file_host`). `app-docs` shares vault-level `DocumentStore` across tiled windows with zero internal document tabs.
- External JS UI plugins stay inside `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256 CSP, `connect-src 'none'`, `plugin-bridge/1` RPC) while receiving `stratomicon-ui.css`, safe-DOM `context.ui`, and `windowShell.*` drawer/header sync. Verified Core runs in Shell realm (`CoreIntegrated`, SHA-256 whitelisted); declarative plugins run zero JS (`DataModelOnly`); WASM runs in `wasmi` ABI v2 (`WasmSandbox`).

## 3. Consequences

### Positive
- Cross-plugin tiling across up to 9 workspaces with zero iframe reloads.
- True architectural symmetry: Core plugins hold zero UI backdoors and disable cleanly (`STRATOMICON_DISABLE_APP_PLUGINS=1` or per-plugin toggles).
- Lean manifest (`4` regions vs `11`), uniform per-window drawers, and full mobile adaptation (`< 640px` bottom bar, touch headers, `⋮` menu, `< 720px` auto-max).

### Trade-offs and Migration Notes
- Breaking `plugin_spec 0.3.0` -> `0.4.0`: legacy seven-region manifests reject cleanly (`unsupported_plugin_spec`) without shims.
- Legacy `state/workspace.json` `version: 1` entries are ignored on upgrade and replaced by `version: 2`.
- Legacy `app.left_panel_open` / `app.right_panel_open` are replaced by `app.window_header_mode` (`pinned` | `auto`).
