# Stratomicon UI Design Language Specification

**Version:** 0.17.0
**Status:** Active (companion visual design specification to [UI Framework](strat-ui-framework-spec.md))
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Normative Rule Prefix:** `STRAT-UI-*`
**Baseline Scope:** App Shell theme host, Core workspace surfaces, and Core or External UI plugins across Windows, Linux, and Android

This specification defines Stratomicon's domain-neutral visual design language (`STRAT-UI`), covering tokens, neutral surface planes, contrast, typography, geometry, elevation, interaction states, motion, icons, `.nom` block archetypes, responsive rules, and UX/kit mandates.

### Quick-Reference Card

| Dimension | Normative Baseline |
| :--- | :--- |
| **Tokens** | 3-tier (`tokens.css` Tier 1 -> 30 Tier 2 CSS vars -> scoped Tier 3); Dark (`:root`) & Light (`html[data-theme="light"]`); zero literal UI colors in plugins |
| **Scale** | Single fixed `4px` grid (no `data-density`); `28px` compact toolbar vs `34px` form baseline; `14px` UI / `15px` prose body |
| **Radii & Depth** | `0`, `4px`, `6px` (`--radius-sm`), `7px` (`R_outer - B`), `8px` (`--radius`), `999px`; flat resting planes, `--shadow-popover` floating only |
| **Z-Index Tiers** | Tier 0 (`-1..4`), Tier 1 Tile (`6..40`), Tier 2 Extension (`1000..1200`), Tier 3 Host Modal (`1220..1260`), Tier 4 Priority (`1300..2000`) |
| **Motion & Icons** | `90ms`..`140ms ease` (`<= 160ms`), universal reduced-motion suppression, `24x24` `1.8`-stroke monochrome SVGs (`16`/`14`/`13px`) |
| **Rule IDs** | `STRAT-UI-001`..`019`, trace index `STRAT-UI-TRACE-001` ([Appendix A](#appendix-a-normative-rule-id-index-strat-ui-trace-001)) |

## 1. Scope, Design Principles, and Conformance

`STRAT-UI` governs visual styling, geometry, states, and `.nom` block presentation across the App Shell and all plugins. Window topology, lifecycle isolation, and JS host APIs live in [UI Framework](strat-ui-framework-spec.md).

### 1.1 Design Principles

1. **Tonal Planes Over Ornament:** Resting depth uses neutral luminance planes and `1px` borders; drop shadows apply only to floating overlays and drags.
2. **Polarity-Aware Figure-Ground:** Dark mode recesses the reading canvas below chrome; Light mode elevates the canvas to pure white framed by neutral chrome.
3. **Three-Tier Indirection:** Styling flows strictly Reference Palette -> Semantic Role Tokens -> Scoped Surface Bindings.
4. **Paired Signals & Contrast:** Every signal (`Accent`, `Positive`, `Caution`, `Critical`, `Provenance`) pairs opaque ink with translucent tint under WCAG 2.1 AA.
5. **Concentric Containment:** Flush inner containers compute `R_inner = max(0, R_outer - B)` for zero corner bleed and zero double borders.
6. **Quiet Surface & Zero Shift:** Prose and headings sit borderless at rest; structured blocks use one frame; Display <-> Edit causes zero layout shift.
7. **Entity-Blind & Zero-Build:** Native CSS custom properties with zero bundler; generic hooks (`onRegisterCardChrome`) preserve parity without plugin hardcodes.

### 1.2 Normative Conventions and Rule Identifiers (`STRAT-UI-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

Normative dependencies:
- **[UI Framework](strat-ui-framework-spec.md):** Tile App Shell, CSS ownership, `shell.createIcon`, `shell.nomViews`, `nom.onRegisterCardChrome`, `theme:changed`, Shadow DOM isolation.
- **[UI Kit](strat-ui-kit-spec.md):** `stratomicon-ui` (`context.ui`) builders, `.skit-*` stylesheet, Tier 2 readers, style scoping.
- **[STRAT-DOC](strat-document-spec.md):** Core blocks (`text`, `heading` H1..H6 with H1..H3 numbering, `properties`, `callout`, `code`, unified `list`, `divider`) and minimal inline markup.
- **[STRAT-PLUGIN](strat-plugin-spec.md):** Plugin stylesheet scoping, handler lifecycle, inactive-plugin fallbacks.

Rule IDs (`STRAT-UI-*`) are immutable and indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-ui-trace-001).

### 1.3 Conformance Roles (`STRAT-UI-002`)

| Role | Responsibility | Required Sections |
| :--- | :--- | :--- |
| **Theme Host** | Declare Dark (`:root`) & Light (`html[data-theme="light"]`) Tier 1/2 tokens in `frontend/styles/tokens.css`, own Shell primitives and host views, enforce responsive/a11y/safe-area geometry. | 2, 3, 4, 5, 6, 7, 8.1, 9, 10 |
| **Core Workspace Surface** | Render document headers, resting/editing cards, entity-blind `.block-card-framed`, borderless prose/headings, callouts, source frames, and fallback notices (`app-docs`). | 2, 3, 4, 5, 6, 7, 8.2, 9, 10 |
| **Extension UI Surface** | Use Tier 2 tokens exclusively across Core/External plugins, adopt `context.ui.components` and block archetypes, prefix selectors, sync on `theme:changed`. | 2, 3, 4, 5, 7, 8, 9, 10 |
| **Isolated Embedded Renderer** | Sync Shadow DOM or sandboxed `<iframe>` trees with host polarity (`context.nom.theme` / `theme:changed`), avoid single-polarity hardcoding, encapsulate styles in `ShadowRoot`. | 3, 7.2, 8.2, 9.2 |

## 2. Three-Tier Design Token Architecture (`STRAT-UI-003`)

```mermaid
flowchart LR
    T1["Tier 1: Reference Palette\nRaw neutral & chromatic values\n(Theme Host root blocks only)"]
    T2["Tier 2: Semantic Role Tokens\nPublic CSS custom properties\n(Surface planes, ink, signals, geometry, type)"]
    T3["Tier 3: Scoped Surface Bindings\nShell & plugin component selectors\n(Local layout & component rules)"]
    T1 --> T2 --> T3
```

1. **Tier 1 (Reference Palette):** Color, shadow, and font literals MUST reside ONLY in `:root` and `html[data-theme="light"]` inside `frontend/styles/tokens.css` (pre-WebView launch chrome matches Dark `#0f1318`).
2. **Tier 2 (Semantic Role Tokens):** Stable CSS custom properties used by Shell and plugins for surfaces, borders, inks, signals, radii, shadows, and fonts.
3. **Tier 3 (Scoped Surface Bindings):** Owning-stylesheet rules. Plugins MUST NOT override Tier 2 tokens on `:root`, `html`, or `html[data-theme="light"]`.
4. **Polarity Contract:** Dark is default (`:root`, `color-scheme: dark`); Light activates via `html[data-theme="light"]` (`color-scheme: light`). `global.theme` (`dark` | `light` | `system`, [STRAT-CONFIG](strat-config-spec.md)) resolves `system` via `prefers-color-scheme`.
5. **Single Fixed Scale (No Density Modes):** Fixed scale (`--topbar-height: 38px`, `--ribbon-width: 44px`, `14px` body, `1.5` line height). The host sets only `data-theme="light"` and `data-motion="reduce"` / `"no-preference"` on `<html>`; never declare `html[data-density]` or `:root[data-density]` (`strat-plugin check` rejects `css_removed_host_density`).

## 3. Color System, Surface Planes, and Optical Contrast

### 3.1 Neutral Surface Planes and Structural Borders (`STRAT-UI-004`)

- **Dark luminance rises monotonically:** `Plane 0` (`#0f1318`) -> `Plane 1` (`#161b22`) -> `Plane 2` (`#1c232d`) -> `Plane 3` (`#232c39`).
- **Light luminance distribution:** `Plane 1` (`#ffffff`) reading sheets, `Plane 2` (`#f7f9fc`) contained cards, `Plane 0` (`#f1f4f8`) chrome/wells, `Plane 3` (`#eef2f8`) hover.

| Abstract Role | CSS Token | Dark (`:root`) | Light (`[data-theme="light"]`) | Normative Usage |
| :--- | :--- | :--- | :--- | :--- |
| **Plane 0 (Recessed)** | `--bg` | `#0f1318` | `#f1f4f8` | Dark reading canvas, Light chrome, recessed modal wells. |
| **Plane 1 (Base)** | `--surface` | `#161b22` | `#ffffff` | Light canvas, Dark chrome, modals, popovers, menus, edit cards, inputs, framed header/footer bars. |
| **Plane 2 (Contained)** | `--surface-alt` | `#1c232d` | `#f7f9fc` | Resting contained cards, framed bodies, secondary buttons, pills, tags, header chips, gutters. |
| **Plane 3 (Hover)** | `--surface-hover` | `#232c39` | `#eef2f8` | Hover fill for ghost/icon controls, menu rows, filter pills, inline targets. |
| **Workspace Canvas** | `--workspace-bg` | `var(--bg)` (`#0f1318`) | `var(--surface)` (`#ffffff`) | Tiled window central surface and reading canvas. |
| **Frame Chrome** | `--chrome-bg` | `var(--surface)` (`#161b22`) | `var(--bg)` (`#f1f4f8`) | Top Bar, Ribbon, window headers/drawers, off toggle tracks. |
| **Border: Structural** | `--border` | `#2a3442` | `#d5dde8` | `1px` outer contour for dividers, framed cards, inputs, buttons, tabs, dialogs, popovers. |
| **Border: Hairline** | `--border-subtle` | `rgba(152, 164, 181, 0.14)` | `rgba(24, 32, 44, 0.08)` | `1px` internal seam for framed headers/footers, document rules, chips, menu dividers. |
| **Overlay: Backdrop** | `--backdrop` | `rgba(0, 0, 0, 0.54)` | `rgba(15, 23, 42, 0.32)` | Full-viewport Shell modal dimming (`modals.css`, `overlays.css`). |
| **Overlay: Scrim** | `--scrim` | `rgba(0, 0, 0, 0.34)` | `rgba(15, 23, 42, 0.18)` | Narrow-tile window overlay drawer scrim (`.tile-drawer-scrim`, `window_shell.css`). |

**Figure-Ground Invariant:** Dark recesses `--workspace-bg` (`--bg`) below `--chrome-bg` (`--surface`); Light lifts `--workspace-bg` (`--surface`) above `--chrome-bg` (`--bg`). Full-viewport surfaces MUST bind root backgrounds to `var(--workspace-bg)`.

### 3.2 Foreground Ink and Paired Semantic Signals (`STRAT-UI-005`)

Each semantic signal pairs an opaque **Signal Ink** token with a translucent **Signal Tint** token (`0.11`..`0.15` alpha):

| Abstract Role | CSS Token | Dark (`:root`) | Light (`[data-theme="light"]`) | Normative Semantic Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **Ink: Primary** | `--text` | `#e8edf4` | `#161e2a` | Prose, titles, labels, active values, verbatim source. |
| **Ink: Secondary** | `--text-muted` | `#93a1b5` | `#5a677a` | Metadata, resting icons, captions, placeholders, line numbers, header chips, H5/H6. |
| **Accent Ink** | `--accent` | `#5e9ff8` | `#2260c4` | Focus contours, active tabs/pills, interlinks, checked switches, drag bars, info callout rails. |
| **Accent Tint** | `--accent-soft` | `rgba(94, 159, 248, 0.15)` | `rgba(34, 96, 196, 0.11)` | Tinted primary buttons, focus halos, selection fills, drop zones, info callout fills. |
| **Positive Ink** | `--success` | `#46be8a` | `#157347` | Copy confirmations, saved/clean indicators, positive notices. |
| **Positive Tint** | `--success-soft` | `rgba(70, 190, 138, 0.14)` | `rgba(21, 115, 71, 0.11)` | Positive banners and confirmation fills. |
| **Caution Ink** | `--warn` | `#e3aa4f` | `#8f5808` | Unsaved badges, Layer 2 warnings, caution rails, warning logs, disabled-plugin notices. |
| **Caution Tint** | `--warn-soft` | `rgba(227, 170, 79, 0.15)` | `rgba(143, 88, 8, 0.12)` | Warning banners, caution callouts, fallback notice panels. |
| **Critical Ink** | `--danger` | `#f27474` | `#b42c2c` | Delete confirms, broken links, syntax/render errors, invalid borders, error/crash rows. |
| **Critical Tint** | `--danger-soft` | `rgba(242, 116, 116, 0.15)` | `rgba(198, 57, 57, 0.11)` | Error banners, invalid focus halos, error ranges, destructive hover fills. |
| **Provenance Ink** | `--template` | `#ae89fa` | `#6942bf` | `.nom` template entities and template provenance markers. |
| **Provenance Tint** | `--template-soft` | `rgba(174, 137, 250, 0.15)` | `rgba(105, 66, 191, 0.11)` | Template pills and provenance badges. |
| **On Accent** | `--on-accent` | `#0f1318` | `#ffffff` | Ink on solid `--accent` (`.btn-accent-solid`, `.shell-dialog-btn-primary`, checked thumbs). |
| **On Danger** | `--on-danger` | `#0f1318` | `#ffffff` | Ink on solid `--danger` (`.shell-dialog-btn-danger`). |
| **Control Glyph** | `--select-chevron` | SVG stroke `#93a1b5` | SVG stroke `#5a677a` | Chevron glyph reserved for `.select-input`. |

**No Literal UI Color Leakage:**
- Plugins MUST NOT hardcode hex, `rgb()`, `rgba()`, or `hsl()` for UI chrome, cards, borders, text, or icons; Shell overlays use `--backdrop` and `--scrim`.
- Only permitted literals outside `tokens.css`: (a) physical-page media backing (e.g. `#ffffff` behind fixed-layout pages) and (b) fallback modal scrim where `--backdrop` is unavailable.

### 3.3 Contrast Guarantees and Solid-Fill Boundary (`STRAT-UI-006`)

All text pairings MUST satisfy WCAG 2.1 Level AA (`>= 4.5:1` text `< 18px` bold / `< 24px` regular; `>= 3.0:1` large headings and non-text UI boundaries/icons).

| Foreground Role | Dark `--bg` | Dark `--surface` | Dark `--surface-alt` | Dark `--surface-hover` | Light `--bg` | Light `--surface` | Light `--surface-alt` | Light `--surface-hover` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `--text` | `15.84:1` | `14.70:1` | `13.45:1` | `11.97:1` | `15.19:1` | `16.76:1` | `15.89:1` | `14.91:1` |
| `--text-muted` | `7.11:1` | `6.59:1` | `6.03:1` | `5.37:1` | `5.21:1` | `5.74:1` | `5.45:1` | `5.11:1` |
| `--accent` | `6.91:1` | `6.42:1` | `5.87:1` | `5.23:1` | `5.38:1` | `5.94:1` | `5.63:1` | `5.28:1` |
| `--success` | `7.98:1` | `7.41:1` | `6.77:1` | `6.03:1` | `5.32:1` | `5.87:1` | `5.57:1` | `5.23:1` |
| `--warn` | `8.99:1` | `8.34:1` | `7.63:1` | `6.79:1` | `5.34:1` | `5.89:1` | `5.58:1` | `5.24:1` |
| `--danger` | `6.68:1` | `6.20:1` | `5.67:1` | `5.05:1` | `5.70:1` | `6.29:1` | `5.97:1` | `5.60:1` |
| `--template` | `6.89:1` | `6.39:1` | `5.84:1` | `5.20:1` | `6.08:1` | `6.70:1` | `6.36:1` | `5.97:1` |

> [!NOTE]
> - Every Tier 2 foreground/signal token exceeds WCAG 2.1 AA (`>= 5.05:1` across all planes; Light `--danger` `#b42c2c` reaches `5.36:1` on `--surface` + `--danger-soft` and `>= 5.09:1` on `--surface-alt` + `--danger-soft`).
> - Solid action buttons (`.btn-accent-solid`, `.shell-dialog-btn-primary`, `.shell-dialog-btn-danger`) use `--on-accent` / `--on-danger` (`6.91:1` / `6.68:1` Dark; `5.94:1` / `6.29:1` Light). Routine controls SHOULD prefer tinted buttons (`.btn-primary`, `.btn-danger`).

## 4. Typographic System (`STRAT-UI-007`)

Native OS stacks only: `--font-sans` (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`) and `--font-mono` (`ui-monospace, "JetBrains Mono", "Cascadia Code", monospace`).

| Type Role | Family | Size | Weight | Line Height | Ink & Usage |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **Document Title** | `--font-sans` | `28px` | `700` | `1.26` | `--text`, `-0.015em`; filename-stem heading. |
| **Section H1** | `--font-sans` | `20px` | `650` | `1.32` | `--text`; H1 heading (inline edit `20px / 600`). |
| **View Heading** | `--font-sans` | `18px` | `600` | `1.32` | `--text`; full-viewport plugin view title. |
| **Section H2** | `--font-sans` | `17px` | `620` | `1.32` | `--text`; H2 heading. |
| **Section H3 / Dialog** | `--font-sans` | `15px` | `600` | `1.32` | `--text`; H3, modal titles, media headers. |
| **Prose Body** | `--font-sans` | `15px` | `400` | `1.68` | `--text`; paragraphs (lists `15px / 1.56`; callouts `14.5px / 1.62`). |
| **Interface Body / H4** | `--font-sans` | `14px` | `400` (`600` H4) | `1.50` (`1.32`) | `--text`; shell baseline and H4. |
| **Control / H5** | `--font-sans` | `13px` | `400`..`600` | `1.40` (`1.32`) | `--text` controls/titles (`600`); `--text-muted` H5 (`600`). |
| **Monospace Source** | `--font-mono` | `13px` | `400` | `1.55` | `--text`; code/schema/raw `.nom` editors (`21px` with gutter). |
| **Caption / H6** | `--font-sans` | `12px`..`12.5px` | `400`..`600` | `1.45` (`1.32`) | `--text-muted`; hints, tags, captions, `.btn-xs`, H6 (`12px / 600`). |
| **Micro Chip / Badge** | `--font-mono` / `sans` | `11px` | `500`..`600` | `1.35` | `--text-muted`; pills, counters, status, chips, shortcuts, block IDs. |
| **Inline Emphasis** | `--font-mono` / `inherit` | `0.9em` / `0.92em` | `inherit` | `inherit` | Inline `code` (`0.9em`, `--surface-alt`, `--border-subtle`), interlinks (`0.92em`, `--accent`, `--accent-soft`). |

**Invariants:**
1. **Tabular Numerals:** Dynamic/aligned numbers (H1..H3 numbering, line numbers, diagnostics, counters) MUST set `font-variant-numeric: tabular-nums`.
2. **Sentence Case:** All UI copy MUST use Sentence case (first word + proper nouns/acronyms: `WebDAV`, `MCP`, `SQLite`, `ID`, `URL`, `WASM`).
3. **LTR Code Isolation:** Verbatim code and raw `.nom` editors MUST set `direction: ltr; unicode-bidi: isolate; tab-size: 4;`.

## 5. Geometry, Depth Planes, and Layering

### 5.1 Corner Geometry and Concentric Nesting Rule (`STRAT-UI-008`)

| Shape Step | Token / Value | Normative Usage |
| :--- | :---: | :--- |
| **Sharp** | `0` | Flush inner panes, split edges, full-bleed viewports. |
| **Micro** | `4px` | Header/block chips, shortcut badges, inline code/links, compact diagnostics, `24px` icons. |
| **Control** | `var(--radius-sm)` (`6px`) | Buttons, icon buttons, inputs/selects, raw source frames, nested banners. |
| **Concentric Inner** | `calc(var(--radius) - 1px)` (`7px`) | Flush inner wrapper inside a `1px`-bordered `Container`. |
| **Container** | `var(--radius)` (`8px`) | Block cards, framed cards, modals, context menus, popovers, view containers. |
| **Capsule / Circle** | `999px` / `50%` | Pills, counters, tags, toggle tracks/thumbs, status dots, drag bars. |

**Concentric Formula:** Flush inner surfaces inside a bordered container (`R_outer`, border `B`) MUST compute `R_inner = max(0, R_outer - B)` (`calc(var(--radius) - 1px); overflow: hidden;`). Padded menu items step inside `var(--radius-sm)` (e.g. `5px`).

### 5.2 Depth Planes, Floating Elevation, and Stacking Tiers (`STRAT-UI-009`)

1. **Resting Plane:** Zero drop shadows on resting panels, cards, inputs, toolbars, or framed blocks.
2. **Floating Plane:** Overlays, menus, dialogs, mobile slide-over drawers, and dragged cards apply `box-shadow: var(--shadow-popover)` (`0 10px 28px rgba(0, 0, 0, 0.42)` Dark; `0 10px 26px rgba(15, 23, 42, 0.14)` Light).
3. **Overlay Dimming:** Full-viewport Shell modals use `var(--backdrop)` (zero `backdrop-filter`); window-scoped drawers use `var(--scrim)`.
4. **Canonical Z-Index Stacking Tiers:**

| Stacking Tier | Band | Owner | Canonical Surfaces |
| :--- | :---: | :--- | :--- |
| **Tier 0 (Local)** | `-1`..`4` | Internals | Hidden tiles (`-1`), `.tile-stage`/surface/docked `.tile-drawer` (`0`), `.tile-window-body` (`1`), focused `.tile-window` (`2`), backdrop (`0`), active input (`1`), inline bar (`2`). |
| **Tier 1 (Tile & Window)** | `6`..`40` | Tile Stage | Drawer handles (`6`), `.tile-drawer-scrim` (`9`), overlay `.tile-drawer-left`/`right` (`10`), `.tile-window-hover-sensor` (`14`), `.tile-window-header` (`15`), `.tile-stage-gutters` (`20`), `.tile-drop-preview` (`40`). |
| **Tier 2 (Extension)** | `1000`..`1200` | Plugins & UI Kit | Autocomplete (`1000`), `.skit-popover`, `.skit-modal-backdrop`, `.skit-drag-ghost` (`1200`). |
| **Tier 3 (Host Modal)** | `1220`..`1260` | Shell modals | `.vault-modal-overlay`, `.settings-modal-overlay`, `.tile-switcher-backdrop` (`1220`), `.confirm-modal-overlay` (`1240`), `.vault-switcher-popover` (`1260`). |
| **Tier 4 (Priority Top)** | `1300`..`2000` | Top Shell overlays | `.tile-drag-ghost`, `.tile-action-menu`, `.context-menu` (`1300`), `.context-menu-submenu` (`1310`), `.tile-toast-host`, `.shell-popover` (`1320`), `.shell-overlay-backdrop` (`1350`), `#startup-splash` (`2000`). |

## 6. Spatial Grid, Region Geometry, and Zero-Shift Stability (`STRAT-UI-010`)

Single fixed **`4px` spatial grid** (`4..44px`) plus `2px` micro-steps (`2`, `6`, `10`, `14px`), with zero density modes:

| Region / Surface | Token / Metric | Layout Constraints |
| :--- | :--- | :--- |
| **Top Bar (Region B)** | `--topbar-height: 38px` (`44px` `< 640px`) | Workspaces `1..5 -> 9`, passive window title, layout/header toggles, status pills, OS buttons. |
| **Ribbon (Region A)** | `--ribbon-width: 44px` (`54px` bottom `< 640px`) | `32px x 32px` targets with open counts; bottom navigation bar below `640px`. |
| **Tiling Stage (Region C)** | `--tile-gap: 6px` (`8px` `>= 1600px`), `--tile-padding: 6px` | BSP leaves (`>= 280x180px`), `6px` gutters (ratio `[0.15, 0.85]`). |
| **Window Header** | `31px` desktop (`40px` `touch-bar` mobile) | `pinned` default, `auto` (`14px` top sensor), or `touch-bar`; compacts at `<= 459px` and `<= 319px`. |
| **Per-Window Drawers** | `228px` L, `236px` R (`160..360px`), `160px` B (`100..340px`) | Inline `>= 760px` (dual) / `>= 520px` (single, `>= 250px` center); overlay `< 520px`. |
| **Document Canvas** | `padding: 20px 36px 44px` (`14px 20px 32px` narrow) | Centered column `max-width: 912px`. |
| **Block Stack Rhythm** | Vertical `gap: 14px` | Outer drag gutter (`width: 30px`, `right: 100%`) prevents content shift. |
| **Diagnostic Strip** | Fixed `height: 34px` (`min/max-height: 34px`) | Absolute overlay inside reserved band for zero reflow. |

**Zero-Layout-Shift Invariant:** Display <-> Edit preserves identical coordinates for title, metadata chips, and resting blocks; edit affordances stay in outer gutters or reveal in place.

## 7. Interactive States, Motion, and Iconography

### 7.1 Deterministic State Model and Drag Feedback (`STRAT-UI-011`)

| State | Normative Visual Treatment |
| :--- | :--- |
| **Hover** | Neutral targets -> `--surface-hover` / `--text`; bordered controls -> `border-color: var(--accent)`; solid accents -> `brightness(1.08)` (`1.1` interlinks). Always gate with `:not(:disabled)`. |
| **Active / Selected** | `--accent-soft` fill + `--accent` border/ink, or solid `--accent` track (`aria-checked="true"`). |
| **Focus (`:focus` / `:focus-visible`)** | Inputs/edit cards/frames: `border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); outline: none;`. Interactive Shell & Core controls (including radial editor, chips, handles, links, trees): `:focus-visible` `outline: 2px solid var(--accent); outline-offset: 1px..2px;`. |
| **Invalid / Error** | `border-color: var(--danger)` + `box-shadow: 0 0 0 2px var(--danger-soft)` (`.input-invalid`). |
| **Disabled** | Opacity `0.35`..`0.45` (`0.35` icon, `0.40` menu, `0.42` button, `0.45` select/switch/framed action), `default`/`not-allowed` cursor. |
| **Clipboard Cut** | `.is-clipboard-cut { opacity: 0.5; }` on cut files, folders, and `.nom` blocks until `clipboard:consumed` / `clipboard:changed`. |
| **Drag & Drop** | Dragged cards: `opacity: 0.9; border-color: var(--accent); box-shadow: var(--shadow-popover); transition: none;`. Drop bar: `3px` `--accent` capsule + `2px` `--accent-soft` ring. External OS drag-over: `2px dashed var(--accent); outline-offset: -4px;`. |

### 7.2 Utilitarian Motion Scale and Monochrome Iconography (`STRAT-UI-012`)

- **Motion (`ease`, zero bounce, `<= 160ms`):** Micro `90ms` (menus), Interactive `100ms`..`120ms` (buttons, tabs, pills, handles, inline targets), Container `140ms` (card borders, toggle thumbs, stale preview `opacity: 0.45`).
- **Reduced Motion:** `tokens.css` sets `transition: none !important` and `animation-duration: 0.001ms !important; animation-iteration-count: 1 !important` across both `@media (prefers-reduced-motion: reduce)` (`html:not([data-motion="no-preference"])`) and `html[data-motion="reduce"]` (`app.reduced_motion`), mirrored by `.skit-*`.
- **Monochrome Stroke Icons:** Use `shell.createIcon` (`frontend/shared/icons.js`), `context.ui.dom.createSvgIcon`, or exact geometry: `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `stroke-width="1.8"`, `round` caps/joins (dotted grips MAY use `fill="currentColor"`). Sizes: `16px` (`.ui-icon`), `14px` (`.ui-icon-xs`), `13px` (framed actions). Multi-color icons are reserved for the Host emblem.

## 8. Shared Interface Primitives and `.nom` Block Archetypes

### 8.1 Shared App Shell UI Primitives (`STRAT-UI-013`)

| Primitive | Canonical Classes | Normative Metrics |
| :--- | :--- | :--- |
| **Buttons** | `.btn`, `.btn-xs`, `.btn-primary`, `.btn-accent-solid`, `.btn-danger`, `.btn-ghost`, `.btn-ghost-danger` | `6px 11px` (`3px 8px` `-xs`), `var(--radius-sm)`, `13px` (`12px` `-xs`). |
| **Icon Controls** | `.icon-btn`, `.icon-tab-btn`, `.icon-btn-sm` | `30px` (`26px` `-sm`), `var(--radius-sm)`, `--surface-hover` hover, `--accent`/`--accent-soft` active. |
| **Inputs & Selects** | `.text-input`, `.select-input`, `.text-area`, `.mono-input`, `.input-invalid` | `7px 9px`, `var(--radius-sm)`, `1px solid --border` on `--surface`; `.select-input` `padding-right: 30px` (`--select-chevron`). |
| **Pills & Chips** | `.pill`, `.count-pill`, `.tag-chip`, `.shortcut-badge` | `999px` capsule (`2px 8px..9px`, `11..12px` `--text-muted` on `--surface-alt`); `4px` micro for mono/shortcuts. |
| **Toggle Switch** | `.skit-toggle` + `.skit-toggle-thumb` (legacy alias `.toggle-switch` + `.toggle-switch-thumb`) | Universal `role="switch"` pill/bubble toggle (`38px x 22px` track `--chrome-bg` / `--accent`, `16px` thumb translating `16px` in `140ms`, `@media (forced-colors: active)` `forced-color-adjust: none` with `Canvas`/`ButtonText`/`Highlight`/`HighlightText`). Mandatory for ALL boolean toggles across Settings, toolbars, and drawers; raw `<input type="checkbox">` is reserved strictly for `.nom` document task checklists. |
| **Context Menu** | `.context-menu`, `.context-menu-item`, `.context-menu-separator` | `196..280px`, `5px` padding, `var(--radius)`, `--surface` + `--shadow-popover`, items `6px 10px` (`5px` radius), max depth `4`. |
| **Dialogs & Popovers** | `.shell-dialog` (`-sm` `400px`, `-md` `560px`, `-lg` `760px`), `.shell-popover` (`180..320px`) | `18px 20px`, `gap: 14px`, `var(--radius)`, `1px solid --border`, `--surface` + `--shadow-popover`; right-aligned footer (`gap: 8px`). |

### 8.2 Canonical `.nom` Block Card Archetypes and Framed Block Standard (`STRAT-UI-014`)

| # | Archetype | Applicable Blocks | Outer `.block-card` State | Resting Role |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Borderless Prose** | `text`, unified `list`, `divider` | `transparent` bg/border, `2px 0` padding | Flowing text, lists, hairline dividers. |
| 2 | **Borderless Heading** | `heading` (H1..H6) | `transparent` bg/border, `0 2px` + margins (`H1: 20px 0 4px`..`H6: 6px 0 1px`) | Hierarchy with tabular H1..H3 numbering. |
| 3 | **Standard Contained Card** | `properties`, `ActiveSchema` forms, active editors (`.block-card-editing`) | Resting: `1px --border-subtle`, `12px 16px`, `--surface-alt`. Edit: `1px --accent`, `--surface`, `2px --accent-soft`. | Properties, schema forms, editing blocks. |
| 4 | **Accent-Rail Callout** | `callout` (`info`, `warn`, `note`) | Card + `border-left-width: 3px` (`info`: `--accent`/`-soft`; `warn`: `--warn`/`-soft`; `note`: `--text-muted`/`--surface`). | Semantic highlight containers. |
| 5 | **Canonical Framed Block Card** | `code` and visual/diagram/table/embedded plugin blocks | `.block-card-code` / `.block-card-framed:not(.block-card-editing)`: `--surface-alt`, `1px --border`, `padding: 0`, `var(--radius)`. | **Flush frame: `--surface` header, mono chip, right actions, `--surface-alt` body.** |
| 6 | **Unsupported / Disabled Notice** | Unrecognized or inactive `block_handler` (`blockRule === null`) | `.block-card-unsupported`: `1px dashed --warn`, `--surface-alt`, `10px 12px`, `var(--radius)`. | Caution notice + lossless Layer 1 fields. |

#### Archetype 5: Canonical Framed Block Card

```text
+----------------------------------------------------------------------+  <- Outer .block-card-framed (1px --border, 8px, --surface-alt, padding 0)
| [ Identity / Syntax ]                                   [icon] Copy  |  <- Header (--surface, min-height 32px, 4px 10px, border-bottom --border-subtle)
+----------------------------------------------------------------------+
|   Verbatim source, rendered vector graphic, table, or embedded view  |  <- Body (--surface-alt, 12px 14px, overflow-x auto)
+----------------------------------------------------------------------+
|                    Optional caption / footer strip                   |  <- Footer (--surface, border-top --border-subtle, 6px 14px 10px, 12.5px --text-muted)
+----------------------------------------------------------------------+
```

1. **Entity-Blind Opt-In:** Call `nom.onRegisterCardChrome?.("framed")` at rest and `"default"` on edit; never hardcode optional directive names in core workspace.
2. **Single Frame (Zero Double Borders):** Outer `.block-card-framed:not(.block-card-editing)` owns the sole `1px solid var(--border)` (`8px`, `--surface-alt`, `padding: 0`) without `overflow: hidden` (keeping `.block-drag-gutter` visible). Inner wrapper draws zero border/bg and sets `border-radius: calc(var(--radius) - 1px); overflow: hidden;` (`STRAT-UI-008`).
3. **Header Strip:** `min-height: 32px; padding: 4px 10px; gap: 8px; background: var(--surface); border-bottom: 1px solid var(--border-subtle);`. Chip: `--font-mono`, `11px/500`, `--text-muted`, `1px 6px`, `4px`, `--surface-alt`, `1px --border-subtle`, `max-width: 60%` ellipsis. Actions: `.btn.btn-xs.btn-ghost`, `11px`, `13px` icons (`--success`/`--success-soft` on copy).
4. **Body & Footer:** Body inherits `--surface-alt` (`padding: 12px 14px; min-width: 0; max-width: 100%; overflow-x: auto;`). Optional footer: `--surface`, `border-top: 1px solid --border-subtle`, `6px 14px 10px`, `12.5px` `--text-muted`.
5. **States:** Resting hover keeps `--surface-alt`/`--border`; `.block-card-highlighted` adds `--accent` + `2px --accent-soft`; `.block-card-dragging` adds `--accent` + `--shadow-popover`; `.block-drag-gutter { padding-top: 8px; }` aligns grip to the `32px` header.

## 9. Responsive Adaptation and Style Encapsulation

### 9.1 Breakpoints, Container Queries, Pointer Accessibility, and Safe Areas (`STRAT-UI-015`)

| Breakpoint / Condition | Normative Adaptation |
| :--- | :--- |
| **Wide Desktop (`>= 1600px`)** | Multi-column BSP (`8px` gap), `44px` left Ribbon, `38px` Top Bar, `31px` pinned/auto headers. |
| **Desktop (`1024px..1599px`)** | Standard BSP (`6px` gap), `44px` left Ribbon, `38px` Top Bar. |
| **Tablet (`720px..1023px`)** | Up to 2-column tiling (`auto-max` below tile threshold), `44px` Ribbon, `38px` Top Bar. |
| **Narrow / Mobile (`< 720px`, `< 640px` / Android)** | `< 720px`: `data-layout-mode="auto-max"` + Fast Switcher (`4A`). `< 640px`: `54px` bottom Ribbon (`data-ribbon-placement="bottom"`), `44px` Top Bar, bottom-sheet Switcher. Hysteresis avoids soft-keyboard flicker. |
| **Container Queries** | `tile-window-frame`: `>= 760px` dual inline drawers (`>= 250px` center), `520..759px` single inline, `< 520px` overlay drawers with `--scrim`; headers hide grip/subtitle/max/bottom at `<= 459px` and L/R toggles at `<= 319px` (all in `⋮`). `tile-window-body (max-width: 560px)` compacts document canvas. Radial editor `.radial-editor-workspace` collapses to 1 column at `@container (max-width: 620px)` (`@media (max-width: 780px)` fallback), fluid `.radial-editor-canvas` (`min(320px, 100%); aspect-ratio: 1;`), with `"Discard changes"`. |
| **Coarse / Non-Hover (`hover: none`, `pointer: coarse`)** | `40px` `touch-bar` headers; hover-only controls stay visible (tag remove buttons visible; block gutters `pointer-events: auto`, handles `opacity: 0.65`). |
| **Viewport & Safe Areas** | `.tile-app-shell` sets `height: 100dvh` (`100vh` fallback) and `env(safe-area-inset-*, 0px)` padding. |

### 9.2 Stylesheet Ownership, Shadow DOM, and Live Theme Sync (`STRAT-UI-016`)

1. **Ownership:** Theme Host sheets (`tokens.css`, `tile_shell.css`, `window_shell.css`, `primitives.css`, `overlays.css`, `modals.css`, `views.css`) own tokens/chrome; `stratomicon-ui.css` owns `.skit-*` (`z-index <= 1200`, [UI Kit](strat-ui-kit-spec.md)). Plugins put rules in `ui.styles` without depending on other plugins' selectors. External/optional Core plugins prefix `<plugin_id>-*` (`createStyleScope`); mandatory Core (`app-docs`, `app-sync`, `app-log`) own `.block-card*`, `.sync-*`, `.log-*`.
2. **Shadow DOM:** Generated or third-party SVG/HTML trees MUST mount inside a `ShadowRoot` so `<style>`/`@keyframes` cannot leak.
3. **Live Polarity Sync (`theme:changed`):** Pure Tier 2 CSS updates automatically without destroying editors; embedded renderers needing computed colors sync with `context.nom.theme` (`"dark"`/`"light"`) on mount and `theme:changed` / `updateNomContext` while preserving focus/caret.

## 10. Unified UX, Minimalism, Accessibility, and UI Kit Adoption

### 10.1 Control Height Alignment, Action Hierarchy, and Surface Minimalism (`STRAT-UI-017`)

- **Two Height Baselines (Zero Mixed Rows):** Align window headers, toolbars, filter bars, and compact drawers to **`28px`** (`.skit-input-sm`, `.skit-select-sm`, `.skit-search-input-sm`, `.skit-toolbar-compact`, `.btn-xs`/`.skit-btn-xs`); align Settings forms, dialogs, and full-width editors to **`34px`** (`.skit-input`, `.skit-select`, `.skit-btn`, `.text-input`, `.select-input`, `.btn`). Never mix `28px` and `34px` on one row.
- **Restrained Actions:** Max 1 primary CTA per view/toolbar/dialog; keep destructive actions (`Delete`, `Clear`, `Reset`) in overflow menus or behind confirmation (`shell.showConfirm` / `overlays.confirm`); keep external open/reveal neutral.
- **Single-Seam Containment:** Put window actions (`Back`, `Forward`, `Refresh`, `Export`, `More`) in `WindowShell.setHeaderActions` instead of duplicating in a second toolbar; avoid stacked borders, duplicate badges, and nested vertical scroll traps (except bounded virtual lists/grids or source viewers); focus tiles with a single `1px solid var(--accent)` contour.

### 10.2 Drawer, Inspector, Search, and Overlay UX Contract (`STRAT-UI-018`)

- **Persistent Handles & Canonical Widgets:** Retain `<input>` DOM handles across async drawer refreshes (never `replaceChildren` over active inputs); use `createKeyValueList` (`<dl>`), `createChipList`, `createSearchInput` (hidden-when-empty clear + non-empty `Escape`), and `createEmptyState({ compact: true })`.
- **Dialogs, Settings Modal, Popovers & Menus:** Bind `aria-labelledby` on `role="dialog"`/`"alertdialog"`; size the Settings modal to `min(920px, 92vw) x min(680px, 88vh)` with a vertically scrollable `.settings-nav` (`overflow-y: auto; scrollbar-gutter: stable; contain: layout paint;`); mark prompt errors `.input-invalid`/`.skit-input-invalid` + `role="alert"` and clear on input; restore popover trigger focus and track ancestor scroll; support `Home`/`End` in context menus.
- **Combobox, Separators, Disclosures & Contrast:** Implement WAI-ARIA combobox (`role="combobox"`, `aria-controls`, `aria-expanded`, `aria-activedescendant`) on search palettes; make resize separators focusable (`tabIndex = 0`, `role="separator"`, `Arrow`/`Enter`); keep disclosure `<button aria-expanded>` sibling to row actions (no nested controls); provide `:focus-visible` everywhere plus `outline: 2px solid transparent` on inputs for `forced-colors: active`.

### 10.3 `stratomicon-ui` Adoption Mandate for Host Views and Plugins (`STRAT-UI-019`)

- **Mandatory Kit Reuse & Universal Switches:** Host Views (`frontend/views/`) and Core/External plugins (`context.ui.components`, 25 builders, 7 frozen namespaces) MUST adopt `stratomicon-ui` builders and `.skit-*` primitives instead of hand-rolling toggles, badges, banners, section headers, search inputs, KV/chip lists, status pills, tabs, toolbars, empty states, or virtual lists/grids. Every boolean UI toggle across Settings, toolbars, and drawers MUST render as a pill/bubble switch (`createToggle` / `.skit-toggle`, `role="switch"`, `@media (forced-colors: active)`); raw checkboxes stay reserved strictly for `.nom` document task checklists.
- **Visibility, Render & Media Security Hygiene:** Media, canvas, PDF, and high-frequency views MUST wire `observeTileVisibility` (immediate pause on hide, buffer trim after grace delay) and `trimMemory()` (including `defineNomElement` `trimMemory()` delegation on `.nom` elements). Apply `contain: layout paint` to scrollable/virtual containers, coalesce `ResizeObserver` via rAF, forbid layout-property CSS transitions (`left`/`top`/`width`/`height`) and `backdrop-filter`, bound raster media canvases to `8192` px max edge and `33,554,432` px max area (`~128 MiB` RGBA), set `referrerPolicy="no-referrer"` on embedded PDF frames, and render `.nom` `app-media::video` and `app-media::audio` blocks as click-to-load facades (optional `poster` or `context.thumbnails` for video, zero eager `<video>`/`<audio>` preload).

## Appendix A: Normative Rule ID Index (`STRAT-UI-TRACE-001`)

| Rule ID | Section | Summary |
| :--- | :--- | :--- |
| `STRAT-UI-001` | [1.2](#12-normative-conventions-and-rule-identifiers-strat-ui-001) | Normative keywords, companion dependencies, and Rule ID immutability. |
| `STRAT-UI-002` | [1.3](#13-conformance-roles-strat-ui-002) | Conformance roles across Theme Host, Core workspace, Extension plugins, and isolated renderers. |
| `STRAT-UI-003` | [2](#2-three-tier-design-token-architecture-strat-ui-003) | Three-tier Reference / Semantic / Scoped Binding token architecture and polarity attribute contract. |
| `STRAT-UI-004` | [3.1](#31-neutral-surface-planes-and-structural-borders-strat-ui-004) | Neutral surface planes (`Plane 0` to `Plane 3`), structural/hairline borders, and figure-ground polarity. |
| `STRAT-UI-005` | [3.2](#32-foreground-ink-and-paired-semantic-signals-strat-ui-005) | Neutral ink roles, paired semantic signal ink/tint roles, and prohibition of literal UI colors in plugins. |
| `STRAT-UI-006` | [3.3](#33-contrast-guarantees-and-solid-fill-boundary-strat-ui-006) | WCAG 2.1 AA contrast baseline matrix across all neutral planes and solid-fill guidance. |
| `STRAT-UI-007` | [4](#4-typographic-system-strat-ui-007) | Native OS font stacks, typographic scale, tabular numerals, Sentence case, and LTR code isolation. |
| `STRAT-UI-008` | [5.1](#51-corner-geometry-and-concentric-nesting-rule-strat-ui-008) | Corner geometry scale and concentric `R_inner = max(0, R_outer - B)` inner nesting formula. |
| `STRAT-UI-009` | [5.2](#52-depth-planes-floating-elevation-and-stacking-tiers-strat-ui-009) | Flat resting planes, floating `--shadow-popover` elevation, uniform `--backdrop`/`--scrim`, and five z-index tiers. |
| `STRAT-UI-010` | [6](#6-spatial-grid-region-geometry-and-zero-shift-stability-strat-ui-010) | `4px` spatial grid, region proportions, reading canvas bounds, and zero-shift Display/Edit alignment. |
| `STRAT-UI-011` | [7.1](#71-deterministic-state-model-and-drag-feedback-strat-ui-011) | Hover, active, focus, invalid, disabled, and drag/drop visual state rules. |
| `STRAT-UI-012` | [7.2](#72-utilitarian-motion-scale-and-monochrome-iconography-strat-ui-012) | `90ms` to `140ms` utilitarian motion scale, universal reduced-motion suppression, and `24x24` monochrome stroke icons. |
| `STRAT-UI-013` | [8.1](#81-shared-app-shell-ui-primitives-strat-ui-013) | Shared App Shell buttons, icon controls, inputs, pills, switches, context menus, dialogs, and popovers. |
| `STRAT-UI-014` | [8.2](#82-canonical-nom-block-card-archetypes-and-framed-block-standard-strat-ui-014) | Six entity-blind `.nom` block card archetypes and the mandatory Framed Block Card standard. |
| `STRAT-UI-015` | [9.1](#91-breakpoints-container-queries-pointer-accessibility-and-safe-areas-strat-ui-015) | Desktop, tablet, `< 720px` auto-max, `< 640px` bottom Ribbon, per-window container queries, `hover: none`, and safe-area adaptation. |
| `STRAT-UI-016` | [9.2](#92-stylesheet-ownership-shadow-dom-and-live-theme-sync-strat-ui-016) | Stylesheet ownership isolation, Shadow DOM encapsulation, and live `theme:changed` sync. |
| `STRAT-UI-017` | [10.1](#101-control-height-alignment-action-hierarchy-and-surface-minimalism-strat-ui-017) | `28px` vs `34px` control height alignment, single-CTA action hierarchy, and single-seam containment. |
| `STRAT-UI-018` | [10.2](#102-drawer-inspector-search-and-overlay-ux-contract-strat-ui-018) | Persistent drawer DOM handles, canonical kit widgets, and overlay/combobox/disclosure/separator accessibility. |
| `STRAT-UI-019` | [10.3](#103-stratomicon-ui-adoption-mandate-for-host-views-and-plugins-strat-ui-019) | Mandatory `stratomicon-ui` adoption (25 builders), tile visibility gating, `contain: layout paint`, rAF resize, and lazy video facades. |
| `STRAT-UI-TRACE-001` | [Appendix A](#appendix-a-normative-rule-id-index-strat-ui-trace-001) | Normative Rule ID Index. |

## Appendix B: Conformance Verification Checklist *(Informative)*

| Area | Pre-Merge Gate | Reference |
| :--- | :--- | :--- |
| **Tokens & Polarity** | Zero literal UI colors/fonts outside `tokens.css`; verified in Dark & Light (including Light `--danger: #b42c2c`). | `STRAT-UI-003`..`006` |
| **Kit & Height Alignment** | Reuse `context.ui.components` / `.skit-*`; separate `28px` toolbars from `34px` forms; max 1 primary CTA; destructive actions behind menu/confirm; no duplicate header actions. | `STRAT-UI-017`, `019` |
| **Block Archetypes** | Match Archetypes 1..6; framed blocks call `onRegisterCardChrome("framed")` at rest and `"default"` on edit with zero double borders. | `STRAT-UI-008`, `014` |
| **Zero Shift & Render** | Display <-> Edit preserves coordinates; `.block-card` avoids `overflow: hidden`; `contain: layout paint`, rAF `ResizeObserver`, `observeTileVisibility`/`trimMemory()`, zero `backdrop-filter`/layout transitions. | `STRAT-UI-010`, `019` |
| **Accessibility & Copy** | Persistent drawer inputs, dialog `aria-labelledby`, combobox/separator/disclosure ARIA, `:focus-visible` + Forced-Colors rings, Sentence case, `tabular-nums`. | `STRAT-UI-007`, `011`, `018` |
| **Isolation & Sync** | `<plugin_id>-*` selectors, `ShadowRoot` for generated SVG/HTML, live `theme:changed` without editor reset. | `STRAT-UI-016` |
