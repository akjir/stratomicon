# Stratomicon Tile Shell: Visual Architecture Guide

**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

Visual guide to Stratomicon's **Tile App Shell**: workspaces, BSP splits, per-window drawers, mobile layouts, and plugin isolation.

- **Normative specs:** [UI Framework](../specs/strat-ui-framework-spec.md), [STRAT-PLUGIN](../specs/strat-plugin-spec.md), [UI Design Language](../specs/strat-ui-design-spec.md), [`ADR-0002`](../decisions/0002-tile-shell-and-plugin-window-isolation.md).
- **Full API reference:** [Shell and Plugin API Reference](shell-and-plugin-api-reference.md).

## 1. Three Outer Regions and Per-Window Mini-Shells

Instead of one fixed editor surrounded by global sidebars, Stratomicon behaves like an in-app tiling window manager:

- **Region A (Ribbon):** Pins a non-draggable **Fast Switcher** trigger at top-left (click anchors beside Ribbon; `Alt+P` / `Alt+Shift+P` opens centered), launches plugin windows with open counts, hosts Core bottom utilities (`app-log`), supports zone-scoped drag reordering (`device` `app.ribbon_order`, cleared on plugin disable), and anchors **Vault switcher** and **Settings**. On phones (`< 640px`), Region A shifts to a **Bottom Navigation Bar**.
- **Region B (Top Bar):** Hosts Workspaces `1..5` (expandable via `+` to `9`, with context menus and up to 8 layout presets), passive **Active Window Title** (with mobile prev/next cycle controls), right-side plugin status pills and HTTP SSE connection pill, icon-only layout controls (Tiled/Maximized, Balance splits, Pinned vs Auto header toggle), `?` shortcuts, theme toggle, and desktop OS window controls.
- **Region C (Tiling Stage):** Arranges any combination of plugin windows side by side. Transient feedback appears as bottom-right floating **Undo toasts** (no global bottom status bar).

![Stratomicon Tile App Shell and per-window mini-shell](../assets/app-shell-layout.svg)

## 2. Single-Window vs Multi-Window Plugins

Every window plugin declares `window_mode multi` or `window_mode single` in `plugin.nom`:

```mermaid
flowchart TD
    Click["User clicks a plugin icon in Region A (Ribbon)"] --> Mode{"Plugin window_mode?"}

    Mode -->|"multi (e.g. Documents, Media viewer, Task board)"| Modifier{"Ctrl+Click or 0 open?"}
    Modifier -->|"Yes"| SpawnMulti["Spawn a NEW independent window\nin the active workspace"]
    SpawnMulti --> Split["Auto-split focused tile\nalong its longest axis"]
    Modifier -->|"No (plain click, >= 1 open)"| FocusMulti["Focus sole window across WS 1..9,\nor active-WS / global MRU on entry,\nthen cycle (WS 1..9, BSP order)"]

    Mode -->|"single (e.g. Gallery, Diagnostic logs)"| Exists{"Does an instance\nalready exist?"}
    Exists -->|"No (0 open)"| SpawnSingle["Spawn the 1 allowed instance\nin the active workspace"]
    Exists -->|"Yes (click or Ctrl+Click)"| SwitchWs["Focus existing window\n(switching WS if needed;\nnever creates a duplicate)"]
```

- **Multi-window (`multi`):** Tile two **Documents (`app-docs`)** windows side by side (live-synced via `DocumentStore`), pair **Documents** with local **Graph (`app-graph`)**, or open multiple **Media (`app-media`)** / **PDF (`app-pdf`)** viewers via file routing (`placement none`).
- **Single-window (`single`):** Vault-wide hubs (**Gallery (`app-gallery`, `requires app-media`)**) and global streams (**Diagnostic logs (`app-log`)**) stay capped at one live instance movable across workspaces `1..9`.

## 3. Window Tiling & 6-Zone Drag-and-Drop

Every workspace (`1..9`) stores a **Binary Space Partitioning (BSP) tree**:
- Each **Split node** divides a box horizontally (`row`) or vertically (`column`) at a draggable `ratio` (`0.15..0.85`).
- Each **Leaf node** holds **one window** with one active view and Back/Forward history (no Shell window tabs or internal `app-docs` tabs).

Dragging a window header grip (or `Alt+Drag` anywhere inside) reveals six live drop zones plus the `16px` outer perimeter dock:

![Tile 6-zone drag-and-drop, window cardinality, and entity-blind routing](../assets/tile-interactions-and-window-modes.svg)

- **Resize & history:** Drag split gutters, resize by keyboard (`Alt+Ctrl+Arrow`), duplicate (`Alt+D`), double-click a gutter or press `Alt+B` (**Balance**) to reset `50/50`, and undo/redo layout with `Alt+Z` / `Alt+Shift+Z`.
- **Optional hover-to-focus & anti-flicker focus invariants:** Enable **Focus window on hover** (`app.window_hover_focus`, off by default) in `Settings -> Appearance` to focus tiled windows on desktop mouse entry (using a `2 px` deadband, `28 ms` dwell, and rAF commit without interrupting drags, overlays, stationary shifts, or Maximum Mode). Across all focus modes, `WindowShell` excludes `<iframe>` nodes from `lastFocusedDescendant`, suppresses recursive focus callbacks during programmatic focus changes, transfers focus to the next tile before blurring the outgoing tile, and runs an always-on `150 ms` oscillation damper (`shell.window.focus_oscillation_damped`) for rapid non-explicit bouncebacks while explicit clicks and shortcuts always win immediately.

## 4. Zero-Reparent Flat DOM Projection (No Iframe Reloads)

Reparenting an `<iframe>` forces browsers and WebViews to destroy and reload it. Stratomicon avoids reloads via **Zero-Reparent Flat DOM Projection**:

![Logical BSP tree projected onto a flat zero-reparent DOM stage](../assets/bsp-flat-dom-projection.svg)

1. The split tree lives strictly in JS memory (`tiling/bsp_tree.js`, `tiling/workspace_store.js`).
2. `tiling/layout_solver.js` computes integer pixel boxes `(left, top, width, height)` for the active workspace.
3. Every open window mounts as a **flat direct child** of `.tile-stage-windows`; hidden windows get `visibility: hidden` and `inert = true`.
4. Splits, swaps, drags, maximizes, and workspace switches update CSS coordinates only, preserving editor scroll/caret and sandboxed `<iframe>` state.
5. On disk (`state/workspace.json`, `version: 2`), flat `nodes[]` / `windows[]` arrays keep JSON nesting depth `<= 8`.

## 5. Inside Each Window: Container-Responsive Mini-Shell

Each window applies `isolation: isolate; contain: layout paint;` and adapts to **its own tile width** via CSS Container Queries. Overlay drawers and Shell modals mark occluded surfaces `inert` for clean keyboard focus trapping:

![Inside a Tile Window: mini-shell anatomy, STRAT-UI tokens, context.ui, and z-index tiers](../assets/window-mini-shell-and-ui-kit.svg)

```mermaid
flowchart LR
    TileWidth["Tile Window Width"] --> W760{"Width >= 760px?"}
    W760 -->|"Yes"| Both["Left + Right drawers dock inline\n(center stays >= 250px)"]
    W760 -->|"No"| W520{"Width >= 520px?"}
    W520 -->|"Yes"| One["1 side drawer docks inline\n(opening opposite closes first)"]
    W520 -->|"No"| Overlay["Narrow tile (< 520px):\nDrawers open as window-scoped overlays\nwith local scrim (sibling tiles stay clickable!)"]

    HeaderWidth["Window Header Width"] --> H460{"Width <= 459px?"}
    H460 -->|"Yes"| Compact1["Hide grip, subtitle, max & bottom toggle"]
    Compact1 --> H320{"Width <= 319px?"}
    H320 -->|"Yes"| Compact2["Hide L/R drawer toggles (all in ⋮ menu)"]
```

- **Opt-in drawers:** Toggle icons (`[L]`, `[R]`, `[B]`) appear only when views are registered on that side. New windows inherit the latest Shell-toggled open/closed state per side for their window type; multi-view tab bars adapt between labels and icon grids (`Arrow`/`Home`/`End`) while keeping mounted views alive.
- **Window headers (`6B`):** Desktop defaults to always-visible `31px` `pinned` headers (`Alt+H` or Top Bar eye icon switches to `auto` hover-reveal via a `14px` top sensor). Touch devices and Android always use a `40px` `touch-bar`.
- **Overlays, Settings, Actions, radial editor & cut dimming:** Modals/scrims use `--backdrop`/`--scrim`, all boolean UI toggles use `.skit-toggle` pill switches (`role="switch"`, `@media (forced-colors: active)`), and controls render `:focus-visible` rings. The Settings modal (`min(920px, 92vw) x min(680px, 88vh)`, scrollable `.settings-nav` with `scrollbar-gutter: stable`) organizes into 3 sidebar groups: **General** (`Appearance`, `Vault & storage`, `Files & links`, `Context menu`, `Actions`, `Local server`, `Plugins`), **Core plugins**, and **Plugin options**. `Vault & storage` hosts `Rebuild SQLite index`, workspace session, vault watcher, vault exclusions, image tag storage, thumbnails, and disposable caches; `Actions` provides a searchable, filterable catalog of built-in and plugin actions with shortcut collision badges, close-before-run global execution, and expandable copyable metadata. `Settings -> Context menu` offers a container-responsive radial pie editor (`<= 620px` single-column + `"Discard changes"`), and `app-docs` dims cut items with `.is-clipboard-cut` (`opacity: 0.5`).

## 6. Responsive Layout: Desktop, Tablet, and Mobile (`< 640px`)

```mermaid
flowchart LR
    D1["Wide Desktop >= 1600px\nLeft 44px Ribbon + 38px Top Bar\nMulti-column BSP (8px gap)"]
    --> D2["Desktop 1024..1599px\nLeft 44px Ribbon + 38px Top Bar\nStandard BSP (6px gap)"]
    --> D3["Tablet 720..1023px\nLeft 44px Ribbon\nUp to 2-column tiling"]
    --> D4["Compact < 720px\nAuto-Max Mode engages\n1 focused window full-stage +\nRibbon Fast Switcher"]
    --> D5["Mobile < 640px / Android\nRegion A moves to 54px Bottom Bar\n44px Top Bar + prev/next cycle\n40px touch headers + Android Back"]
```

## 7. Plugin Isolation & Pure Core Plugins

Guiding rule: **"as isolated as necessary, with as much freedom as possible."** No plugin touches Shell DOM, `fetch()`, or Tauri IPC directly:

![Plugin isolation architecture and uniform abstraction layers](../assets/plugin-isolation-architecture.svg)

| Execution Model | Isolation Boundary | Runtime Capabilities |
| :--- | :--- | :--- |
| **External JS UI** | `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256 CSP, `connect-src 'none'`) | `stratomicon-ui.css`, all 7 `context.ui` namespaces (25 builders), slim non-window bootstrap for `top_bar`/`settings`/handler iframes, `8 MiB` `ByteBoundedLruMap` asset/graph caches, theme/motion sync, Command Palette actions, `windowShell` drawers via `plugin-bridge/1`, in-place crash-card `"Retry plugin"`. |
| **Declarative-only** (`task-tracker`) | Zero JS, zero WASM | Native multi-window `.nom` views with Kanban drag-and-drop, keyboard navigation, and persisted filter/sort state. |
| **Sandboxed WASM** (`app-pdf`, external) | Fuel-metered, memory-capped `wasmi` ABI v2 | Streaming host file slices; hash-pinned user approval for external binaries. |
| **Verified Core** (3 mandatory + 5 optional) | Build-time SHA-256 whitelist (`crates/stratomicon-app/build.rs`) | Shell-realm speed using identical `context.shell`, `windowShell`, `context.ui`, and `context.state` APIs with zero hardcoded hooks in `frontend/`. |

### Example: Entity-Blind Routing Without Hardcoding `app-docs`

```mermaid
sequenceDiagram
    participant Board as Task board (task-tracker)
    participant Shell as Tile App Shell
    participant Notes as Any plugin with capability "nom_entity_host" (e.g. app-docs)

    Board->>Shell: shell.openEntity("4wElC0mE1a", "blk01")
    Note over Shell: Shell never checks "app-docs" or "documents"!<br/>It searches registered window types for capability "nom_entity_host".
    alt Existing nom_entity_host window is open
        Shell->>Shell: Focus existing window (preferring active workspace)
        Shell->>Notes: onOpenEntity({ entityId, blockId, newWindow, windowId })
    else No nom_entity_host window open yet
        Shell->>Shell: Spawn preferred default nom_entity_host window
        Shell->>Notes: mount(windowContext) -> onOpenEntity({ entityId, blockId, newWindow, windowId })
    end
    Notes->>Notes: Open document view & scroll to block
```

With `STRATOMICON_DISABLE_APP_PLUGINS=1`, mandatory Core plugins (`app-docs`, `app-sync`, `app-log`) are excluded (optional Core plugins toggle in `Settings -> Plugins`) and the bare Tile Shell keeps running Workspaces `1..9`, Vault switching, Settings, External plugins, and Declarative views.

## 8. Frontend Module Structure and Enforced Layer DAG

`frontend/` organizes vanilla ES modules into five unidirectional dependency ranks (zero circular SCCs):
- **Enforced DAG:** `scripts/check-rules.py` validates `FRONTEND_LAYER_ALLOWED_DEPS` across `stratomicon-ui/`, `transport/`, `shared/`, `declarative/`, `tiling/`, `views/`, `plugin-host/`, `shell/`, and `app.js`.
- **Styles & types:** Ordered CSS cascade (`frontend/styles/*.css` + `frontend/stratomicon-ui/stratomicon-ui.css`) paired with `types/frontend/*.d.ts`, `jsconfig.json`, and `jsconfig.strict.json`.
- **Verification:** Node unit test suites plus zero-dependency headless Chromium CDP smoke tests (`scripts/run-frontend-e2e.mjs`).

![Stratomicon frontend layered architecture and enforced module DAG](../assets/frontend-module-architecture.svg)

## 9. Keyboard Shortcuts Quick Reference

| Action | Shortcut |
| :--- | :--- |
| Switch / move focused window to workspace `1..9` | `Alt+1..9` / `Alt+Shift+1..9` |
| Fast Switcher (`>` for commands) / Command Palette | `Alt+P` / `Alt+Shift+P` |
| Toggle Maximum Mode / Pinned vs Auto headers | `Alt+M` / `Alt+H` |
| Split right / below / flip split / duplicate / balance | `Alt+\` / `Alt+Shift+\` / `Alt+R` / `Alt+D` / `Alt+B` |
| Focus / swap / resize neighboring tile | `Alt+Arrow` / `Alt+Shift+Arrow` / `Alt+Ctrl+Arrow` |
| Toggle Left / Right / Bottom drawer | `Alt+[` / `Alt+]` / `Alt+/` |
| Resize or reset focused split gutter | `Arrow` / `Shift+Arrow` / `Enter` (`0`) |
| Drag window anywhere / Close / Undo / Redo / Help | `Alt+Drag` / `Alt+Q` / `Alt+Z` / `Alt+Shift+Z` / `?` |
