# Stratomicon Tile Shell: Visual Architecture Guide

**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This guide explains Stratomicon's **Tile App Shell** visually from top to bottom so both non-experts and plugin developers can trace how workspaces, tiling splits, per-window drawers, mobile layouts, and plugin isolation fit together.

For normative contracts, see [UI Framework](../specs/strat-ui-framework-spec.md), [STRAT-PLUGIN](../specs/strat-plugin-spec.md), [UI Design Language](../specs/strat-ui-design-spec.md), and [`ADR-0002`](../decisions/0002-tile-shell-and-plugin-window-isolation.md). For an exact function-by-function reference of all Shell and Plugin APIs, see [Shell and Plugin API Reference](shell-and-plugin-api-reference.md).

## 1. The Big Picture: Three Outer Regions and Per-Window Mini-Shells

Instead of locking you into one main editor surrounded by global sidebars, Stratomicon works like a fast tiling window manager inside the app:

- **Region A (Ribbon):** Pins a visually separated, non-draggable **Fast Switcher** trigger at the top-left (clicking opens Fast Switcher anchored beside the Ribbon on desktop/tablet; `Alt+P` / `Alt+Shift+P` opens it centered), launches plugin windows (shows open counts), hosts Core bottom utility icons (like Diagnostic logs), supports zone-scoped drag-and-drop icon reordering persisted in `device` `app.ribbon_order` (automatically deleting a plugin's saved position if disabled), and permanently anchors the **Vault switcher** and **Settings** buttons. On phones (`< 640px`), Region A moves to a **Bottom Navigation Bar**.
- **Region B (Top Bar):** Holds Workspaces `1..5` (expandable via `+` up to `9`, with right-click workspace menus and up to 8 saved layout presets), the understated passive **Active Window Title** (icon and title without window counter or button chrome) with mobile prev/next window cycle buttons, right-side plugin status pills (such as sync conflicts) and HTTP SSE connection status pill (shown on reconnect/disconnect), grouped icon-only workspace layout controls (Tiled/Maximized single toggle, Balance split ratios, and Pinned vs Auto window header toggle where default Pinned is neutral and Auto highlights with `--accent`), `?` shortcuts, theme toggle, and desktop OS window buttons.
- **Region C (Tiling Stage):** Arranges any combination of plugin windows side by side (for example, a `.nom` document workspace next to a Kanban task board and a live diagnostic log viewer). There is no global bottom status bar: temporary feedback appears as bottom-right floating **Undo toasts**.

![Stratomicon Tile App Shell and per-window mini-shell](../assets/app-shell-layout.svg)

## 2. Single-Window vs Multi-Window Plugins

Every window plugin declares in `plugin.nom` whether users may open multiple independent copies or only one shared copy (`window_mode multi` vs `window_mode single`):

```mermaid
flowchart TD
    Click["User clicks a plugin icon in Region A (Ribbon)"] --> Mode{"Plugin window_mode?"}

    Mode -->|"multi (e.g. Documents, Media viewer, Task board)"| SpawnMulti["Spawn a NEW independent window\nin the active workspace"]
    SpawnMulti --> Split["Auto-split focused tile\nalong its longest axis"]
    Split --> Independent["New window gets its own windowId,\nits own drawers, and its own active view"]

    Mode -->|"single (e.g. Gallery, Diagnostic logs)"| Exists{"Does an instance\nalready exist?"}
    Exists -->|"No (0 open)"| SpawnSingle["Spawn the 1 allowed instance\nin the active workspace"]
    Exists -->|"Yes (in current WS)"| FocusHere["Focus the existing window\n(never creates a duplicate)"]
    Exists -->|"Yes (in another WS)"| SwitchWs["Switch to that workspace\nand focus the existing window"]
```

- **Why multi-window is useful:** You can tile two **Documents (`app-docs`)** windows side by side to compare or edit two notes at once (or edit the same `.nom` note in two views synced live through `DocumentStore`), pair a **Documents** window beside a **Graph (`app-graph`)** local neighborhood window synced to the focused document, inspect multiple images, videos, or PDFs side by side in dedicated **Media viewer (`app-media`)** or **PDF viewer (`app-pdf`)** windows opened via file routing (`placement none`, no Ribbon icon), or place two **Task board** windows side by side.
- **Why single-window is useful:** Vault-wide hubs like **Gallery (`app-gallery`, `requires app-media`)** and global streams like **Diagnostic logs (`app-log`)** represent one workspace-wide view. Enforcing `window_mode single` prevents accidental duplicates while letting you move that single window to any workspace (`1..9`).

## 3. How Window Tiling & 6-Zone Drag-and-Drop Work

Every workspace (`1..9`) stores a **Binary Space Partitioning (BSP) tree**:
- Each **Split node** divides a rectangle horizontally (`row`) or vertically (`column`) at a draggable `ratio` (`0.15..0.85`).
- Each **Leaf node** holds **exactly one window** (no Shell-level window tab stacks and no internal document tabs in `app-docs`; each tiled `app-docs` window hosts one active view with Back/Forward history and opens additional documents in new tiled windows).

Dragging any window by its **header grip** (or holding `Alt+Drag` anywhere inside the window) reveals six live drop zones plus the `16px` outer stage perimeter dock:

![Tile 6-zone drag-and-drop, window cardinality, and entity-blind routing](../assets/tile-interactions-and-window-modes.svg)

Drag the thin **split gutter** between any two tiles to resize them, resize directly from the keyboard with `Alt+Ctrl+Arrow`, duplicate the focused window with `Alt+D`, double-click a gutter (or click **Balance** / `Alt+B`) to reset splits evenly to `50/50`, or step backward/forward through layout history with `Alt+Z` (Undo) and `Alt+Shift+Z` (Redo). Optional desktop hover-to-focus (`app.window_hover_focus`, off by default; enable **Focus window on hover** in `Settings -> Appearance`) automatically focuses tiled windows when moving the mouse pointer over them (without scrolling or stealing focus during drags, open menus/modals, stationary layout shifts, or Maximum Mode) so hotkeys act immediately on the pointed window.

## 4. Why Windows & Sandboxed Iframes Never Reload (Flat DOM Projection)

In web browsers and WebViews (Tauri), moving an `<iframe>` element from one parent container to another forces the browser to destroy and reload the iframe from scratch, wiping out its running state.

Stratomicon prevents this completely using **Zero-Reparent Flat DOM Projection**:

![Logical BSP tree projected onto a flat zero-reparent DOM stage](../assets/bsp-flat-dom-projection.svg)

1. The split tree lives only in pure JavaScript memory (`tiling/bsp_tree.js` + `tiling/workspace_store.js`).
2. `tiling/layout_solver.js` calculates exact integer pixel boxes `(left, top, width, height)` for the active workspace.
3. Every open window across all workspaces sits as a **flat direct child** inside `.tile-stage-windows`. Background workspace windows (and hidden windows in Maximum Mode) simply receive `visibility: hidden` and `inert = true`.
4. When you drag, swap, split, maximize, or switch workspaces, **no DOM node changes parent**. Only CSS coordinates update, so editors preserve caret/scroll position and sandboxed external `<iframe>` plugins never reload.
5. On disk (`workspace_state.json`, `version: 2`), the BSP tree saves as flat arrays (`nodes[]` and `windows[]`), keeping JSON nesting depth constant (`<= 8`) regardless of how deeply you split tiles.

## 5. Inside Each Window: Container-Responsive Mini-Shell

Every window is self-contained (`isolation: isolate; contain: layout paint;`) so plugin CSS and `position: fixed` elements cannot escape a tile or paint over Shell chrome, and adapts to **its own tile width** using CSS Container Queries (not the whole browser width!). When narrow-tile overlay drawers or Shell modals open, occluded surfaces are marked `inert` so keyboard focus stays trapped cleanly inside the active layer:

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

- **Opt-in drawers only:** If a plugin registers zero drawers (like a Task Board), zero drawer toggle buttons appear in its window header. If `app-docs` registers Left (`Files`, `Bookmarks`, `Tags`, `Search`) and Right (`Backlinks`, `Outgoing`, `Outline`, `History`) drawers, `[L]` and `[R]` toggle icons appear automatically. Newly opened windows inherit the latest Shell-toggled open/closed state per drawer side for their window type (leaving drawer sizes and active tabs at their defaults; programmatic plugin `setDrawerOpen` calls and window opens/closes do not overwrite the latest Shell toggle). Multi-view drawer tab bars adapt automatically between full icon+label tabs when space allows and an auto-fitting icon grid with tooltips when narrow so views are never clipped off-screen, with `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation. Mounted drawer views stay alive across tab switches so search queries and scroll positions persist.
- **Window headers (`6B`):** On desktop (`app.window_header_mode = pinned` by default), tiles show an always-visible `31px` header above the body. Press `Alt+H` or click the Top Bar window header icon (neutral `eye` when pinned, accent-highlighted `eye-off` in Auto mode; or select **Auto (hover-reveal)** in Settings) to switch to border-only resting tiles (`--accent` on the focused tile) where moving the mouse to the top `14px` edge reveals the `31px` header. On touch screens and Android, headers always switch automatically to an always-visible `40px` `touch-bar`.
- **Theme-aware overlays, keyboard focus, radial menu editor, and cut dimming:** Full-viewport Shell modals and narrow-tile drawer scrims use polarity-aware `--backdrop` and `--scrim` tokens (`tokens.css`), interactive controls across the Shell and Core plugins render consistent `:focus-visible` focus rings, `Settings -> Context menu` hosts a container-responsive radial pie editor (collapsing to one column at `<= 620px` with a `"Discard changes"` toolbar reset), and `app-docs` visually dims cut files, folders, and `.nom` blocks with `.is-clipboard-cut` (`opacity: 0.5`) until consumed or cleared.

## 6. Responsive Layout: Desktop, Tablet, and Mobile (`< 640px`)

```mermaid
flowchart LR
    D1["Wide Desktop >= 1600px\nLeft 44px Ribbon + 38px Top Bar\nMulti-column BSP (8px gap)"]
    --> D2["Desktop 1024..1599px\nLeft 44px Ribbon + 38px Top Bar\nStandard BSP (6px gap)"]
    --> D3["Tablet 720..1023px\nLeft 44px Ribbon\nUp to 2-column tiling"]
    --> D4["Compact < 720px\nAuto-Max Mode engages\n1 focused window full-stage +\nRibbon Fast Switcher"]
    --> D5["Mobile < 640px / Android\nRegion A moves to 54px Bottom Bar\n44px Top Bar + prev/next cycle\n40px touch headers + Android Back"]
```

## 7. Plugin Isolation & Why `app-docs` Is a 100% Pure Plugin

Stratomicon follows one guiding rule for plugins: **"as isolated as necessary, with as much freedom as possible."**

![Plugin isolation architecture and uniform abstraction layers](../assets/plugin-isolation-architecture.svg)

From a plugin's viewpoint, **no plugin ever touches Shell DOM, `fetch()`, or Tauri IPC directly**:

1. **External JS UI plugins** sit behind a hard `<iframe sandbox="allow-scripts">` wall (opaque `"null"` origin, SHA-256-pinned CSP, `connect-src 'none'`). Inside their window, they still get full visual freedom (`stratomicon-ui.css`, all 7 safe-DOM `context.ui` namespaces with 25 component builders, live theme/motion sync, Command Palette actions via `context.shell.registerCommand`, and `windowShell` drawers coordinated with the host window header over `plugin-bridge/1` RPC). If an external frame fails or crashes, an in-place crash card offers `"Retry plugin"` (`handle.retry()`) without disturbing BSP tile geometry.
2. **Declarative-only plugins** (`task-tracker`) execute zero JavaScript and zero WebAssembly; the Shell renders their `.nom` view definitions natively as multi-window tiles with Kanban board drag-and-drop, roving-tabindex keyboard row navigation, and persisted filter/sort state.
3. **Sandboxed WASM plugins** (`app-pdf` or external compute) run in a fuel-metered, memory-capped `wasmi` ABI v2 sandbox reading files only via streaming host slices, with hash-pinned user approval for external binaries.
4. **Verified Core plugins (`app-docs`, `app-sync`, `app-log` mandatory; `app-media`, `app-gallery`, `app-graph`, `app-pdf`, `app-table` optional)** are verified at build time by the SHA-256 Core whitelist (`crates/stratomicon-app/build.rs`) and run in the Shell realm for zero-latency 60fps typing. Crucially, Core plugins have **zero hardcoded hooks in `frontend/`**: they use the exact same `context.shell`, `windowShell`, `context.ui`, and `context.state` abstractions as any other plugin.

### Example: How Entity-Blind Routing Works Without Hardcoding `app-docs`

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

If you launch Stratomicon with `STRATOMICON_DISABLE_APP_PLUGINS=1`, mandatory Core `app-docs`, `app-log`, and `app-sync` are completely absent (while optional Core `app-media`, `app-gallery`, `app-graph`, `app-pdf`, and `app-table` are independently toggleable in Settings -> Plugins) and the bare Tile Shell still works cleanly with Workspaces `1..9`, Vault switching, Settings, External plugins, and Declarative views.

## 8. Frontend Module Structure and Enforced Layer DAG

The `frontend/` directory contains 142 vanilla ES-module JS files organized into five strict unidirectional dependency ranks (0 circular ES-module SCCs, verified automatically by `scripts/check-rules.py` via `FRONTEND_LAYER_ALLOWED_DEPS`, including `views/` consuming `shared/` and `stratomicon-ui/`), paired with an eight-file CSS cascade (`frontend/styles/*.css` + `frontend/stratomicon-ui/stratomicon-ui.css`), five ambient static type contracts (`types/frontend/*.d.ts` + `jsconfig.json` + `jsconfig.strict.json` with `strictNullChecks: true`), 90 Node test suites, and a zero-dependency headless Chromium CDP smoke suite (`scripts/run-frontend-e2e.mjs`):

![Stratomicon frontend layered architecture and enforced module DAG](../assets/frontend-module-architecture.svg)

## 9. Keyboard Shortcuts Quick Reference

| Action | Shortcut |
| :--- | :--- |
| Switch workspace `1..9` | `Alt+1` .. `Alt+9` |
| Move focused window to workspace `1..9` | `Alt+Shift+1` .. `9` |
| Fast Switcher (MRU window picker; type `>` for commands) | `Alt+P` |
| Unified Command Palette | `Alt+Shift+P` |
| Toggle Maximum Mode | `Alt+M` |
| Split window (right / below) / flip split direction | `Alt+\` / `Alt+Shift+\` / `Alt+R` |
| Duplicate focused window | `Alt+D` |
| Balance all split ratios (`50/50`) | `Alt+B` |
| Toggle Pinned vs Auto window headers | `Alt+H` |
| Focus / swap neighboring tile | `Alt+Arrow` / `Alt+Shift+Arrow` |
| Resize focused tile split directly | `Alt+Ctrl+Arrow` |
| Toggle focused window Left / Right / Bottom drawer | `Alt+[` / `Alt+]` / `Alt+/` |
| Resize or reset focused split gutter | `Arrow` / `Shift+Arrow` / `Enter` (`0`) |
| Drag window from anywhere inside tile | `Alt+Drag` |
| Close focused window | `Alt+Q` |
| Undo / Redo last layout action | `Alt+Z` / `Alt+Shift+Z` |
| Open shortcuts cheat sheet | `?` |
