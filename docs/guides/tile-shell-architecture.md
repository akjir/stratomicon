# Stratomicon Fractal Tile Shell: Visual Architecture Guide

**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This guide explains Stratomicon's **Fractal Tile App Shell** visually from top to bottom so both non-experts and plugin developers can trace how workspaces, tiling splits, per-window drawers, mobile layouts, and plugin isolation fit together.

For normative contracts, see [UI Framework `0.2.0-draft`](../specs/strat-ui-framework-spec-0.2.0-draft.md), [STRAT-PLUGIN `0.4.0-draft`](../specs/strat-plugin-spec-0.4.0-draft.md), [UI Design Language `0.1.0-draft`](../specs/strat-ui-design-spec-0.1.0-draft.md), and [`ADR-0002`](../decisions/0002-fractal-tile-shell-and-plugin-window-isolation.md).

## 1. The Big Picture: Three Outer Regions and Per-Window Mini-Shells

Instead of locking you into one main editor surrounded by global sidebars, Stratomicon works like a fast tiling window manager inside the app:

- **Region A (Ribbon):** Launches plugin windows (shows open counts), hosts Core bottom utility icons (like Diagnostic logs), balances splits, and permanently anchors the **Vault switcher** and **Settings** buttons. On phones (`< 640px`), Region A moves to a **Bottom Navigation Bar**.
- **Region B (Top Bar):** Holds Workspaces `1..5` (expandable via `+` up to `9`), the **Active Window Fast Switcher** pill (`Ctrl+P` / `Ctrl+Tab`), Tiled vs Maximized mode toggle, Auto vs Pinned window header toggle, right-side plugin status pills (sync conflicts, vault stats), `?` shortcuts, theme toggle, and desktop OS window buttons.
- **Region C (Tiling Stage):** Arranges any combination of plugin windows side by side (for example, a `.nom` document workspace next to a Kanban task board and a live diagnostic log viewer). There is no global bottom status bar: temporary feedback appears as bottom-right floating **Undo toasts**.

![Stratomicon Fractal Tile App Shell and per-window mini-shell](../assets/app-shell-layout.svg)

## 2. Single-Window vs Multi-Window Plugins

Every window plugin declares in `plugin.nom` whether users may open multiple independent copies or only one shared copy (`window_mode multi` vs `window_mode single`):

```mermaid
flowchart TD
    Click["User clicks a plugin icon in Region A (Ribbon)"] --> Mode{"Plugin window_mode?"}

    Mode -->|"multi (e.g. Workspace, Task board, External)"| SpawnMulti["Spawn a NEW independent window\nin the active workspace"]
    SpawnMulti --> Split["Auto-split focused tile\nalong its longest axis"]
    Split --> Independent["New window gets its own windowId,\nits own drawers, and its own internal tabs"]

    Mode -->|"single (e.g. Diagnostic logs)"| Exists{"Does an instance\nalready exist?"}
    Exists -->|"No (0 open)"| SpawnSingle["Spawn the 1 allowed instance\nin the active workspace"]
    Exists -->|"Yes (in current WS)"| FocusHere["Focus the existing window\n(never creates a duplicate)"]
    Exists -->|"Yes (in another WS)"| SwitchWs["Switch to that workspace\nand focus the existing window"]
```

- **Why multi-window is useful:** You can tile two **Workspace (`app-base`)** windows side by side to compare or edit two notes at once (or edit the same `.nom` note in two views synced live through `DocumentStore`), or place two **Task board** windows side by side.
- **Why single-window is useful:** Utility tools like **Diagnostic logs (`app-log`)** represent one global live stream. Enforcing `window_mode single` prevents accidental duplicate consoles while letting you move that single window to any workspace (`1..9`).

## 3. How Fractal Tiling & 6-Zone Drag-and-Drop Work

Every workspace (`1..9`) stores a **Binary Space Partitioning (BSP) tree**:
- Each **Split node** divides a rectangle horizontally (`row`) or vertically (`column`) at a draggable `ratio` (`0.15..0.85`).
- Each **Leaf node** holds **exactly one window** (no Shell-level window tab stacks). Individual plugins such as `app-base` remain completely free to draw their own internal document tabs inside their central surface.

Dragging any window by its **header grip** (or holding `Alt+Drag` anywhere inside the window) reveals six live drop zones:

```text
  [ Top Bar Workspace Pills:  1   2   3   4   5  +  ]  <-- Zone 6: Drop here to move window to WS N

  +-------------------------------------------------+
  |                 TOP 24% (Split above)           |  <-- Zone 1: Split target tile vertically (above)
  +-----------+-------------------------+-----------+
  |           |                         |           |
  | LEFT 24%  |      CENTER 24%..76%    | RIGHT 24% |  <-- Zone 2 (Left) / Zone 3 (Right) split
  |  (Split   |       SWAP WINDOWS      |  (Split   |  <-- Zone 4 (Center): Swap dragged & target tiles
  |   left)   |                         |   right)  |
  +-----------+-------------------------+-----------+
  |                BOTTOM 24% (Split below)         |  <-- Zone 5: Split target tile vertically (below)
  +-------------------------------------------------+
```

Drag the thin **split gutter** between any two tiles to resize them, or double-click a gutter (or click **Balance** / `Alt+B`) to reset splits evenly to `50/50`.

## 4. Why Windows & Sandboxed Iframes Never Reload (Flat DOM Projection)

In web browsers and WebViews (Tauri), moving an `<iframe>` element from one parent container to another forces the browser to destroy and reload the iframe from scratch, wiping out its running state.

Stratomicon prevents this completely using **Zero-Reparent Flat DOM Projection**:

![Logical BSP tree projected onto a flat zero-reparent DOM stage](../assets/bsp-flat-dom-projection.svg)

1. The split tree lives only in pure JavaScript memory (`bsp_tree.js` + `workspace_store.js`).
2. `layout_solver.js` calculates exact integer pixel boxes `(left, top, width, height)` for the active workspace.
3. Every open window across all workspaces sits as a **flat direct child** inside `.tile-stage-windows`. Background workspace windows (and hidden windows in Maximum Mode) simply receive `visibility: hidden` and `inert = true`.
4. When you drag, swap, split, maximize, or switch workspaces, **no DOM node changes parent**. Only CSS coordinates update, so editors preserve caret/scroll position and sandboxed external `<iframe>` plugins never reload.
5. On disk (`workspace_state.json`, `version: 2`), the BSP tree saves as flat arrays (`nodes[]` and `windows[]`), keeping JSON nesting depth constant (`<= 8`) regardless of how deeply you split tiles.

## 5. Inside Each Window: Container-Responsive Mini-Shell

Every window is self-contained (`isolation: isolate`) and adapts to **its own tile width** using CSS Container Queries (not the whole browser width!):

```mermaid
flowchart LR
    TileWidth["Tile Window Width"] --> W760{"Width >= 760px?"}
    W760 -->|"Yes"| Both["Left + Right drawers dock inline\n(center stays >= 250px)"]
    W760 -->|"No"| W520{"Width >= 520px?"}
    W520 -->|"Yes"| One["1 side drawer docks inline\n(opening opposite closes first)"]
    W520 -->|"No"| Overlay["Narrow tile (< 520px):\nDrawers open as window-scoped overlays\nwith local scrim (sibling tiles stay clickable!)"]

    HeaderWidth["Window Header Width"] --> H460{"Width <= 459px?"}
    H460 -->|"Yes"| Compact1["Hide secondary badges"]
    Compact1 --> H320{"Width <= 319px?"}
    H320 -->|"Yes"| Compact2["Fold inline actions into ⋮ overflow menu"]
```

- **Opt-in drawers only:** If a plugin registers zero drawers (like a Task Board), zero drawer toggle buttons appear in its window header. If `app-base` registers Left (`Files`, `Search`) and Right (`Backlinks`, `Outgoing links`, `Outline`) drawers, `[L]` and `[R]` toggle icons appear automatically.
- **Minimal window headers (`6B`):** On desktop (`app.window_header_mode = auto`), resting tiles show only a clean `1px` border (`--accent` on the focused tile). Moving the mouse to the top `14px` edge reveals the `31px` header. Press `Alt+H` or click **Headers** in the Top Bar to pin headers permanently. On touch screens and Android, headers automatically switch to an always-visible `40px` `touch-bar`.

## 6. Responsive Layout: Desktop, Tablet, and Mobile (`< 640px`)

```mermaid
flowchart LR
    D1["Wide Desktop >= 1600px\nLeft 44px Ribbon + 38px Top Bar\nMulti-column BSP (8px gap)"]
    --> D2["Desktop 1024..1599px\nLeft 44px Ribbon + 38px Top Bar\nStandard BSP (6px gap)"]
    --> D3["Tablet 720..1023px\nLeft 44px Ribbon\nUp to 2-column tiling"]
    --> D4["Compact < 720px\nAuto-Max Mode engages\n1 focused window full-stage +\nFast Switcher pill"]
    --> D5["Mobile < 640px / Android\nRegion A moves to 54px Bottom Bar\n44px Top Bar + 40px touch headers\nFast Switcher bottom sheet"]
```

## 7. Plugin Isolation & Why `app-base` Is a 100% Pure Plugin

Stratomicon follows one guiding rule for plugins: **"as isolated as necessary, with as much freedom as possible."**

![Plugin isolation architecture and uniform abstraction layers](../assets/plugin-isolation-architecture.svg)

From a plugin's viewpoint, **no plugin ever touches Shell DOM, `fetch()`, or Tauri IPC directly**:

1. **External JS UI plugins** sit behind a hard `<iframe sandbox="allow-scripts">` wall (opaque `"null"` origin, SHA-256-pinned CSP, `connect-src 'none'`). Inside their window, they still get full visual freedom (`stratomicon-ui.css`, safe-DOM `context.ui`, and `windowShell` drawers coordinated with the host window header over `plugin-bridge/1` RPC).
2. **Declarative-only plugins** (`task-tracker`) execute zero JavaScript and zero WebAssembly; the Shell renders their `.nom` view definitions natively as multi-window tiles.
3. **Sandboxed WASM plugins** (`pdf` or external compute) run in a fuel-metered, memory-capped `wasmi` ABI v2 sandbox reading files only via streaming host slices, with hash-pinned user approval for external binaries.
4. **Verified Core plugins (`app-base`, `app-log`, `mermaid`, `pdf`)** are verified at build time by the SHA-256 Core whitelist (`crates/stratomicon-app/build.rs`) and run in the Shell realm for zero-latency 60fps typing. Crucially, `app-base` has **zero hardcoded hooks in `frontend/`**: it uses the exact same `context.shell`, `windowShell`, `context.ui`, and `context.state` abstractions as any other plugin.

### Example: How Entity-Blind Routing Works Without Hardcoding `app-base`

```mermaid
sequenceDiagram
    participant Board as Task board (task-tracker)
    participant Shell as Fractal Tile App Shell
    participant Notes as Any plugin with capability "nom_entity_host" (e.g. app-base)

    Board->>Shell: shell.openEntity("4wElC0mE1a", "blk01")
    Note over Shell: Shell never checks "app-base" or "nom-workspace"!<br/>It searches registered window types for capability "nom_entity_host".
    alt Existing nom_entity_host window is open
        Shell->>Shell: Focus existing window (preferring active workspace)
        Shell->>Notes: onOpenEntity({ entityId, blockId, newWindow, windowId })
    else No nom_entity_host window open yet
        Shell->>Shell: Spawn preferred default nom_entity_host window
        Shell->>Notes: mount(windowContext) -> onOpenEntity({ entityId, blockId, newWindow, windowId })
    end
    Notes->>Notes: Open document tab & scroll to block
```

If you launch Stratomicon with `STRATOMICON_DISABLE_APP_PLUGINS=1`, `app-base` and `app-log` are completely absent and the bare Tile Shell still works cleanly with Workspaces `1..9`, Vault switching, Settings, External plugins, and Declarative views.

## 8. Keyboard Shortcuts Quick Reference

| Action | Desktop (`Ctrl`) | Browser-Safe (`Alt`) |
| :--- | :--- | :--- |
| Switch workspace `1..9` | `Ctrl+1` .. `Ctrl+9` | `Alt+1` .. `Alt+9` |
| Move focused window to workspace `1..9` | `Ctrl+Shift+1` .. `9` | `Alt+Shift+1` .. `9` |
| Fast Switcher (MRU window picker) | `Ctrl+Tab` / `Ctrl+P` | `Alt+P` |
| Toggle Maximum Mode | `Ctrl+M` | `Alt+M` |
| Split window / flip split direction | `Ctrl+\` / `Ctrl+R` | `Alt+\` / `Alt+R` |
| Balance all split ratios (`50/50`) | `Ctrl+Shift+B` | `Alt+B` |
| Toggle Auto vs Pinned window headers | None | `Alt+H` |
| Focus / swap neighboring tile | None | `Alt+Arrow` / `Alt+Shift+Arrow` |
| Toggle focused window Left / Right drawer | `Ctrl+[` / `Ctrl+]` | `Alt+[` / `Alt+]` |
| Resize or reset focused split gutter | `Arrow` / `Shift+Arrow` / `Enter` (`0`) | Same (on focused split gutter) |
| Drag window from anywhere inside tile | None | `Alt+Drag` |
| Close focused window | `Ctrl+Shift+W` | `Alt+Q` |
| Undo last layout action | None | `Alt+Z` |
| Open shortcuts cheat sheet | `?` | `?` |
