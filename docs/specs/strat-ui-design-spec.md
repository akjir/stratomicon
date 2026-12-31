# Stratomicon UI Design Language Specification

**Version:** 0.14.0
**Status:** Active (companion visual design specification to [UI Framework](strat-ui-framework-spec.md))
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Normative Rule Prefix:** `STRAT-UI-*`
**Baseline Scope:** App Shell theme host, Core workspace surfaces, and Core or External UI plugins across Windows, Linux, and Android

This specification defines Stratomicon's independent visual design language (`STRAT-UI`). It is self-contained and domain-neutral, establishing the three-tier token architecture, neutral surface plane hierarchy, figure-ground polarity rules, semantic signal pairings, optical contrast guarantees, typographic scale, concentric corner geometry, planar elevation and stacking tiers, spatial rhythm, deterministic interaction states, utilitarian motion timings, monochrome stroke iconography, shared interface primitives, and entity-blind `.nom` block card standards.

## Table of Contents

- [1. Scope, Design Principles, and Conformance](#1-scope-design-principles-and-conformance)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions and Rule Identifiers (`STRAT-UI-001`)](#12-normative-conventions-and-rule-identifiers-strat-ui-001)
  - [1.3 Conformance Roles (`STRAT-UI-002`)](#13-conformance-roles-strat-ui-002)
- [2. Three-Tier Design Token Architecture (`STRAT-UI-003`)](#2-three-tier-design-token-architecture-strat-ui-003)
- [3. Color System, Surface Planes, and Optical Contrast](#3-color-system-surface-planes-and-optical-contrast)
  - [3.1 Neutral Surface Planes and Structural Borders (`STRAT-UI-004`)](#31-neutral-surface-planes-and-structural-borders-strat-ui-004)
  - [3.2 Foreground Ink and Paired Semantic Signals (`STRAT-UI-005`)](#32-foreground-ink-and-paired-semantic-signals-strat-ui-005)
  - [3.3 Contrast Guarantees and Solid-Fill Boundary (`STRAT-UI-006`)](#33-contrast-guarantees-and-solid-fill-boundary-strat-ui-006)
- [4. Typographic System (`STRAT-UI-007`)](#4-typographic-system-strat-ui-007)
- [5. Geometry, Depth Planes, and Layering](#5-geometry-depth-planes-and-layering)
  - [5.1 Corner Geometry and Concentric Nesting Rule (`STRAT-UI-008`)](#51-corner-geometry-and-concentric-nesting-rule-strat-ui-008)
  - [5.2 Depth Planes, Floating Elevation, and Stacking Tiers (`STRAT-UI-009`)](#52-depth-planes-floating-elevation-and-stacking-tiers-strat-ui-009)
- [6. Spatial Grid, Region Geometry, and Zero-Shift Stability (`STRAT-UI-010`)](#6-spatial-grid-region-geometry-and-zero-shift-stability-strat-ui-010)
- [7. Interactive States, Motion, and Iconography](#7-interactive-states-motion-and-iconography)
  - [7.1 Deterministic State Model and Drag Feedback (`STRAT-UI-011`)](#71-deterministic-state-model-and-drag-feedback-strat-ui-011)
  - [7.2 Utilitarian Motion Scale and Monochrome Iconography (`STRAT-UI-012`)](#72-utilitarian-motion-scale-and-monochrome-iconography-strat-ui-012)
- [8. Shared Interface Primitives and `.nom` Block Archetypes](#8-shared-interface-primitives-and-nom-block-archetypes)
  - [8.1 Shared App Shell UI Primitives (`STRAT-UI-013`)](#81-shared-app-shell-ui-primitives-strat-ui-013)
  - [8.2 Canonical `.nom` Block Card Archetypes and Framed Block Standard (`STRAT-UI-014`)](#82-canonical-nom-block-card-archetypes-and-framed-block-standard-strat-ui-014)
- [9. Responsive Adaptation and Style Encapsulation](#9-responsive-adaptation-and-style-encapsulation)
  - [9.1 Breakpoints, Container Queries, Pointer Accessibility, and Safe Areas (`STRAT-UI-015`)](#91-breakpoints-container-queries-pointer-accessibility-and-safe-areas-strat-ui-015)
  - [9.2 Stylesheet Ownership, Shadow DOM, and Live Theme Sync (`STRAT-UI-016`)](#92-stylesheet-ownership-shadow-dom-and-live-theme-sync-strat-ui-016)
- [10. Unified UX, Minimalism, Accessibility, and UI Kit Adoption](#10-unified-ux-minimalism-accessibility-and-ui-kit-adoption)
  - [10.1 Control Height Alignment, Action Hierarchy, and Surface Minimalism (`STRAT-UI-017`)](#101-control-height-alignment-action-hierarchy-and-surface-minimalism-strat-ui-017)
  - [10.2 Drawer, Inspector, Search, and Overlay UX Contract (`STRAT-UI-018`)](#102-drawer-inspector-search-and-overlay-ux-contract-strat-ui-018)
  - [10.3 `stratomicon-ui` Adoption Mandate for Host Views and Plugins (`STRAT-UI-019`)](#103-stratomicon-ui-adoption-mandate-for-host-views-and-plugins-strat-ui-019)
- [Appendix A: Normative Rule ID Index (`STRAT-UI-TRACE-001`)](#appendix-a-normative-rule-id-index-strat-ui-trace-001)
- [Appendix B: Conformance Verification Checklist *(Informative)*](#appendix-b-conformance-verification-checklist-informative)

## 1. Scope, Design Principles, and Conformance

`STRAT-UI` governs visual representation, semantic styling, spatial geometry, state feedback, and block presentation across the App Shell and all Core or External UI plugins. Window slot topology, lifecycle isolation, and JavaScript host APIs remain governed by [UI Framework 0.2.0](strat-ui-framework-spec.md).

### 1.1 Design Principles

Stratomicon's visual language is built from seven foundational principles:

1. **Tonal Plane Hierarchy Over Ornament:** Spatial depth across resting surfaces is communicated through discrete neutral luminance planes and `1px` structural contours rather than decorative gradients or ambient shadows. Drop shadows are reserved exclusively for floating overlays and active drag states.
2. **Polarity-Aware Figure-Ground Balance:** Dark and Light themes operate as independent, calibrated luminance systems rather than naive color inversions. Dark mode recesses the central reading canvas below surrounding chrome to reduce sustained luminance glare; Light mode raises the reading canvas to high luminance framed by lower-luminance neutral chrome.
3. **Three-Tier Semantic Indirection:** Raw color swatches, font lists, and geometric literals never appear directly inside component or plugin rules. Visual styling flows strictly through three layers: Reference Palette -> Semantic Role Tokens -> Scoped Surface Bindings.
4. **Paired Semantic Signals and Contrast Rigor:** Every semantic signal (`Accent`, `Positive`, `Caution`, `Critical`, `Provenance`) pairs a high-legibility foreground ink role with a translucent tinted surface role, constrained by deterministic WCAG 2.1 Level AA luminance contrast thresholds.
5. **Concentric Geometric Containment:** Nested containers compute inner corner radii from outer radii minus border thickness (`R_inner = max(0, R_outer - B)`), preventing sub-pixel corner bleed and eliminating double borders.
6. **Quiet Reading Surface and Zero-Shift Transitions:** Flowing prose and headings render borderless at rest, structured and embedded content renders inside a single unified frame, and switching between read-only Display mode and Edit mode preserves exact horizontal and vertical alignment without reflow.
7. **Entity-Blind Extensibility and Zero-Build Portability:** Every semantic role binds directly to native CSS custom properties with zero preprocessor or bundler dependency. Visual container contracts (such as framed block cards) operate through generic host hooks so first-party and third-party surfaces maintain visual parity without hardcoding domain or plugin identifiers into the Shell or core workspace.

### 1.2 Normative Conventions and Rule Identifiers (`STRAT-UI-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` provide guidance and verification checklists without overriding normative rules.

This specification depends normatively on:

- **[UI Framework](strat-ui-framework-spec.md):** Three-region Tile App Shell skeleton, CSS ownership boundaries, `shell.createIcon`, `shell.nomViews`, `nom.onRegisterCardChrome`, `theme:changed` propagation, and Shadow DOM isolation.
- **[UI Kit](strat-ui-kit-spec.md):** Built-in `stratomicon-ui` (`context.ui`) safe-DOM components, `.skit-*` shared stylesheet ownership, Tier 2 token readers, and plugin style scoping.
- **[STRAT-DOC](strat-document-spec.md):** Core default blocks (`text`, `heading` H1 to H6 with H1 to H3 decimal numbering, `properties`, `callout` tones, verbatim `code`, unified heterogeneous `list`, `divider`) and minimal inline markup (`bold`, `italic`, `strikethrough`, `highlight`, `code`, internal and external `links`).
- **[STRAT-PLUGIN](strat-plugin-spec.md):** Plugin stylesheet scoping, `block_handler`/`entity_handler` lifecycle, and inactive-plugin fallback states.

Cohesive normative rules carry chapter-independent identifiers of the form `STRAT-UI-*`, indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-ui-trace-001). Moving or renumbering sections MUST NOT alter locked Rule IDs, and Rule IDs MUST NOT be reassigned to unrelated semantics.

### 1.3 Conformance Roles (`STRAT-UI-002`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Theme Host** | Declare all Tier 1 palette values and Tier 2 semantic CSS custom properties for Dark (`:root`) and Light (`html[data-theme="light"]`) in the modular Theme Host stylesheets (`frontend/styles/tokens.css` and companion `frontend/styles/*.css` sheets), own shared Shell primitives and host views, and enforce responsive drawer, accessibility, and safe-area geometry. | Sections 2, 3, 4, 5, 6, 7, 8.1, 9, 10 |
| **Core Workspace Surface** | Render document headers, resting and editing block cards, entity-blind `.block-card-framed` chrome, borderless prose and headings, accent-rail callouts, source frames, and fallback notices (baseline: `app-docs`) in compliance with token, zero-shift, and minimalism invariants. | Sections 2, 3, 4, 5, 6, 7, 8.2, 9, 10 |
| **Extension UI Surface** | Consume Tier 2 semantic tokens exclusively across Core or External UI plugins, adopt `context.ui.components` and canonical block archetypes, keep selectors strictly plugin-prefixed, and synchronize cleanly on `theme:changed`. | Sections 2, 3, 4, 5, 7, 8, 9, 10 |
| **Isolated Embedded Renderer** | Synchronize Shadow DOM or sandboxed `<iframe>` visual trees with active host polarity (`"dark"` or `"light"` via `context.nom.theme` / `theme:changed`) using matching polarity presets or live computed Tier 2 tokens, avoid single-polarity hardcoding, and encapsulate generated styles inside `ShadowRoot`. | Sections 3, 7.2, 8.2, 9.2 |

## 2. Three-Tier Design Token Architecture (`STRAT-UI-003`)

All visual properties resolve through a strict unidirectional three-tier pipeline:

```mermaid
flowchart LR
    T1["Tier 1: Reference Palette\nRaw neutral & chromatic values\n(Theme Host root blocks only)"]
    T2["Tier 2: Semantic Role Tokens\nPublic CSS custom properties\n(Surface planes, ink, signals, geometry, type)"]
    T3["Tier 3: Scoped Surface Bindings\nShell & plugin component selectors\n(Local layout & component rules)"]
    T1 --> T2 --> T3
```

1. **Tier 1 (Reference Palette):** Concrete color, shadow, and native font values for Dark and Light polarities. Tier 1 literals MUST be declared ONLY inside `:root` and `html[data-theme="light"]` in the Theme Host token stylesheet (`frontend/styles/tokens.css`), with platform startup chrome matching the Dark recessed plane value (`#0f1318`) where a pre-WebView launch background is required. Replacing a Tier 1 palette changes appearance globally without modifying any Tier 2 role name or Tier 3 component selector.
2. **Tier 2 (Semantic Role Tokens):** The stable public CSS custom property API exposed to the entire App Shell and all plugins. Components and plugins MUST express surfaces, borders, foreground ink, semantic signals, corner radii, elevation shadows, and font families strictly through Tier 2 tokens.
3. **Tier 3 (Scoped Surface Bindings):** Component-specific rules and local variables scoped to their owning stylesheet. Plugins MUST NOT override or redefine Tier 2 tokens on `:root`, `html`, or `html[data-theme="light"]`.
4. **Polarity Selection Contract:** Dark polarity is the default root token set (`:root`, `color-scheme: dark`). Light polarity activates exclusively via `html[data-theme="light"]` (`color-scheme: light`). Persisted theme preference (`global.theme` = `dark` | `light` | `system` in [STRAT-CONFIG](strat-config-spec.md)) resolves `system` against OS `prefers-color-scheme` and toggles the `data-theme="light"` attribute on `<html>` without loading duplicate stylesheets.
5. **Single Fixed Interface Scale (No Density Modes):** Stratomicon defines one fixed interface CSS scale (`--topbar-height: 38px`, `--ribbon-width: 44px`, `14px` root body font size, `1.5` line height). Global interface density toggles (such as `comfortable` vs `compact` or `app.ui_density`) do not exist, and the host never emits `data-density` on `<html>` in either the App Shell or external sandboxed plugin iframes. The only host visual state attributes synchronized on `<html>` are `data-theme="light"` (absent in Dark mode) and `data-motion="reduce"` / `"no-preference"`. Plugins MUST NOT declare `html[data-density]` or `:root[data-density]` selectors (rejected by `strat-plugin check` with `css_removed_host_density`).

## 3. Color System, Surface Planes, and Optical Contrast

### 3.1 Neutral Surface Planes and Structural Borders (`STRAT-UI-004`)

Stratomicon organizes neutral interface backgrounds into four discrete tonal planes (`Plane 0` through `Plane 3`), two polarity-aware layout aliases (`Workspace Canvas` and `Frame Chrome`), and two contour weights (`Structural` and `Hairline`). The built-in baseline Tier 1 realization uses a cool-slate neutral family:

- **Dark Polarity Luminance Progression:** Surface luminance rises monotonically from `Plane 0` (`#0f1318`) -> `Plane 1` (`#161b22`) -> `Plane 2` (`#1c232d`) -> `Plane 3` (`#232c39`), lifting contained cards and interactive targets gently above the recessed reading canvas.
- **Light Polarity Luminance Distribution:** `Plane 1` (`#ffffff`) anchors the primary reading sheet at peak luminance, `Plane 2` (`#f7f9fc`) differentiates contained cards and structured bodies, `Plane 0` (`#f1f4f8`) frames peripheral chrome and recessed input wells, and `Plane 3` (`#eef2f8`) marks interactive hover feedback.

| Abstract Role | CSS Token | Dark (`:root`) | Light (`[data-theme="light"]`) | Normative Usage |
| :--- | :--- | :--- | :--- | :--- |
| **Plane 0 (Recessed)** | `--bg` | `#0f1318` | `#f1f4f8` | Deepest neutral plane: Dark reading canvas, Light peripheral chrome, and recessed modal input wells. |
| **Plane 1 (Base)** | `--surface` | `#161b22` | `#ffffff` | Primary sheet plane: Light reading canvas, Dark peripheral chrome, modals, dialogs, popovers, context menus, active edit cards, text inputs, and framed block header/footer bars. |
| **Plane 2 (Contained)** | `--surface-alt` | `#1c232d` | `#f7f9fc` | Inset content plane: resting contained cards, framed block bodies, secondary buttons, pills, tags, framed header chips, metadata strips, and source editor line-number gutters. |
| **Plane 3 (Interactive Hover)** | `--surface-hover` | `#232c39` | `#eef2f8` | Transient hover fill for neutral ghost/icon controls, menu rows, inactive filter pills, and inline-editable targets. |
| **Alias: Workspace Canvas** | `--workspace-bg` | `var(--bg)` (`#0f1318`) | `var(--surface)` (`#ffffff`) | Tiled window central surface and primary document reading scroll canvas. |
| **Alias: Frame Chrome** | `--chrome-bg` | `var(--surface)` (`#161b22`) | `var(--bg)` (`#f1f4f8`) | Peripheral shell chrome (Top Bar, Ribbon, per-window headers and drawers) and inactive toggle-switch tracks. |
| **Border: Structural** | `--border` | `#2a3442` | `#d5dde8` | Primary `1px` outer contour for region dividers, framed block cards, inputs, secondary buttons, tabs, dialogs, and popovers. |
| **Border: Hairline** | `--border-subtle` | `rgba(152, 164, 181, 0.14)` | `rgba(24, 32, 44, 0.08)` | Secondary `1px` internal separator for framed block header/footer seams, document header rules, chip contours, and menu dividers. |
| **Overlay: Modal Backdrop** | `--backdrop` | `rgba(0, 0, 0, 0.54)` | `rgba(15, 23, 42, 0.32)` | Polarity-aware Shell dimming backdrop for full-viewport modals, dialogs, Settings, Vault manager, and Fast Switcher overlays (`modals.css`, `overlays.css`). |
| **Overlay: Window Scrim** | `--scrim` | `rgba(0, 0, 0, 0.34)` | `rgba(15, 23, 42, 0.18)` | Polarity-aware Shell dimming scrim for narrow-tile window-scoped slide-over drawers (`.tile-drawer-scrim` in `window_shell.css`). |

**Figure-Ground Polarity Invariant:** Dark polarity recesses the reading canvas (`--workspace-bg: var(--bg)`) below surrounding chrome (`--chrome-bg: var(--surface)`) to minimize sustained glare. Light polarity inverts this assignment intentionally so the reading canvas sits at pure white (`--workspace-bg: var(--surface)`) framed by cool neutral chrome (`--chrome-bg: var(--bg)`). Full-viewport surfaces MUST bind their root background to `var(--workspace-bg)` rather than referencing `var(--bg)` or `var(--surface)` directly.

### 3.2 Foreground Ink and Paired Semantic Signals (`STRAT-UI-005`)

All foreground text, icons, and status communication resolve through two neutral ink roles, one control-glyph token, and five paired semantic signals.

**Signal Pairing Model:** Each semantic signal consists of an opaque **Signal Ink** token (used for text, icons, borders, and accent rails) paired with a translucent **Signal Tint** token (`0.11` to `0.15` alpha, used for containers, halos, and tinted button fills). Translucent tints harmonize automatically over any underlying neutral plane (`Plane 0` through `Plane 2`) without multiplying per-plane palette tokens:

| Abstract Role | CSS Token | Dark (`:root`) | Light (`[data-theme="light"]`) | Normative Semantic Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **Ink: Primary** | `--text` | `#e8edf4` | `#161e2a` | Primary reading prose, titles, labels, active values, and verbatim source text. |
| **Ink: Secondary** | `--text-muted` | `#93a1b5` | `#5a677a` | Secondary metadata, resting monochrome icons, captions, placeholders, line numbers, header chips, and H5/H6 headings. |
| **Signal: Accent Ink** | `--accent` | `#5e9ff8` | `#2260c4` | Primary interactive emphasis: focus contours, active tabs/pills, inline interlinks, checked switches/boxes, drag markers, and informational callout rails. |
| **Signal: Accent Tint** | `--accent-soft` | `rgba(94, 159, 248, 0.15)` | `rgba(34, 96, 196, 0.11)` | Tinted primary buttons, focus halos, active selection containers, drop-zone tints, and informational callout fills. |
| **Signal: Positive Ink** | `--success` | `#46be8a` | `#157347` | Confirmed positive outcomes: copy confirmations, clean/saved status indicators, and positive status messages. |
| **Signal: Positive Tint** | `--success-soft` | `rgba(70, 190, 138, 0.14)` | `rgba(21, 115, 71, 0.11)` | Tinted container for positive status banners and confirmation actions. |
| **Signal: Caution Ink** | `--warn` | `#e3aa4f` | `#8f5808` | Non-fatal warnings: unsaved raw badges, Layer 2 validation warnings, caution callout rails, warning log rows, and unsupported/disabled-plugin notices. |
| **Signal: Caution Tint** | `--warn-soft` | `rgba(227, 170, 79, 0.15)` | `rgba(143, 88, 8, 0.12)` | Tinted container for warning banners, caution callouts, and fallback notice panels. |
| **Signal: Critical Ink** | `--danger` | `#f27474` | `#b42c2c` | Destructive operations and hard errors: delete confirmations, broken interlinks, syntax/render failures, invalid input borders, and error/crash rows. |
| **Signal: Critical Tint** | `--danger-soft` | `rgba(242, 116, 116, 0.15)` | `rgba(198, 57, 57, 0.11)` | Tinted container for error banners, invalid focus halos, error range highlights, and destructive hover fills. |
| **Signal: Provenance Ink** | `--template` | `#ae89fa` | `#6942bf` | Distinct categorical identity reserved for `.nom` template entities and template provenance markers. |
| **Signal: Provenance Tint** | `--template-soft` | `rgba(174, 137, 250, 0.15)` | `rgba(105, 66, 191, 0.11)` | Tinted container for template pills and provenance badges. |
| **Solid Ink: On Accent** | `--on-accent` | `#0f1318` | `#ffffff` | Polarity-matched high-contrast foreground ink for solid `--accent` surfaces (`.btn-accent-solid`, `.shell-dialog-btn-primary`, checked toggle thumbs). |
| **Solid Ink: On Danger** | `--on-danger` | `#0f1318` | `#ffffff` | Polarity-matched high-contrast foreground ink for solid `--danger` surfaces (`.shell-dialog-btn-danger`). |
| **Control Glyph** | `--select-chevron` | SVG stroke `#93a1b5` | SVG stroke `#5a677a` | Theme-synchronized chevron glyph reserved exclusively for `.select-input`. |

**No Literal UI Color Leakage Invariant:** Plugin stylesheets MUST NOT hardcode hex, `rgb()`, `rgba()`, or `hsl()` values for interface chrome, cards, borders, text, or icons. Shell overlays bind strictly to polarity-aware `--backdrop` and `--scrim` tokens (`STRAT-UI-004`, `STRAT-UI-009` #3). The only permitted literal colors outside `frontend/styles/tokens.css` root polarity blocks are (a) an explicit physical-page media backing (such as `#ffffff` behind rendered fixed-layout document pages) and (b) fallback modal scrim translucency inside isolated plugin UI-kit surfaces where `--backdrop` is unavailable.

### 3.3 Contrast Guarantees and Solid-Fill Boundary (`STRAT-UI-006`)

All foreground-on-surface text pairings MUST satisfy WCAG 2.1 Level AA luminance contrast (`>= 4.5:1` for standard text below `18px` bold or `24px` regular; `>= 3.0:1` for large headings and non-text UI boundaries or icons).

**Verified Baseline Contrast Matrix (computed against opaque Tier 2 planes):**

| Foreground Role | Dark on `--bg` | Dark on `--surface` | Dark on `--surface-alt` | Dark on `--surface-hover` | Light on `--bg` | Light on `--surface` | Light on `--surface-alt` | Light on `--surface-hover` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `--text` | `15.84:1` | `14.70:1` | `13.45:1` | `11.97:1` | `15.19:1` | `16.76:1` | `15.89:1` | `14.91:1` |
| `--text-muted` | `7.11:1` | `6.59:1` | `6.03:1` | `5.37:1` | `5.21:1` | `5.74:1` | `5.45:1` | `5.11:1` |
| `--accent` | `6.91:1` | `6.42:1` | `5.87:1` | `5.23:1` | `5.38:1` | `5.94:1` | `5.63:1` | `5.28:1` |
| `--success` | `7.98:1` | `7.41:1` | `6.77:1` | `6.03:1` | `5.32:1` | `5.87:1` | `5.57:1` | `5.23:1` |
| `--warn` | `8.99:1` | `8.34:1` | `7.63:1` | `6.79:1` | `5.34:1` | `5.89:1` | `5.58:1` | `5.24:1` |
| `--danger` | `6.68:1` | `6.20:1` | `5.67:1` | `5.05:1` | `5.70:1` | `6.29:1` | `5.97:1` | `5.60:1` |
| `--template` | `6.89:1` | `6.39:1` | `5.84:1` | `5.20:1` | `6.08:1` | `6.70:1` | `6.36:1` | `5.97:1` |

> [!NOTE]
> **WCAG 2.1 AA Compliance & Solid-Fill Buttons:**
> 1. Every Tier 2 foreground and semantic signal token (`--text`, `--text-muted`, `--accent`, `--success`, `--warn`, `--danger`, `--template`) meets WCAG 2.1 Level AA (`>= 5.05:1` across all four neutral surface planes in both Dark and Light polarities, with Light `--danger` `#b42c2c` achieving `5.36:1` over `--surface` + `--danger-soft` and `>= 5.09:1` over `--surface-alt` + `--danger-soft`).
> 2. Solid filled action buttons (`.btn-accent-solid`, `.shell-dialog-btn-primary`, `.shell-dialog-btn-danger`) bind their foreground to polarity-matched `--on-accent` / `--on-danger` (`#0f1318` over bright Dark accents/danger: `6.91:1` / `6.68:1`; `#ffffff` over deep Light accents/danger: `5.94:1` / `6.29:1`), preserving WCAG AA contrast in both polarities and across `:hover` states. Routine non-confirmation controls SHOULD still prefer tinted-container buttons (`.btn-primary`, `.btn-danger`).

## 4. Typographic System (`STRAT-UI-007`)

Stratomicon binds typography exclusively to native OS sans-serif and monospace stacks via `--font-sans` (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`) and `--font-mono` (`ui-monospace, "JetBrains Mono", "Cascadia Code", monospace`). This eliminates network font latency and preserves native glyph hinting across Windows, Linux, and Android.

| Stratomicon Type Role | Family Token | Size | Weight | Line Height | Ink & Normative Usage |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **Document Title** | `--font-sans` | `28px` | `700` | `1.26` | `--text`, `letter-spacing: -0.015em`; root document heading derived from filename stem. |
| **Section H1** | `--font-sans` | `20px` | `650` | `1.32` | `--text`; top-level document section heading (inline heading editors use `20px / 600`). |
| **View Heading** | `--font-sans` | `18px` | `600` | `1.32` | `--text`; primary title inside dedicated full-viewport plugin views. |
| **Section H2** | `--font-sans` | `17px` | `620` | `1.32` | `--text`; second-level document section heading. |
| **Section H3 / Dialog Title** | `--font-sans` | `15px` | `600` | `1.32` | `--text`; third-level document section heading, modal dialog titles, and media viewer headers. |
| **Prose Body** | `--font-sans` | `15px` | `400` | `1.68` | `--text`; flowing document paragraphs; list rows use `15px / 1.56`; callout prose uses `14.5px / 1.62`. |
| **Interface Body / Section H4** | `--font-sans` | `14px` | `400` (`600` H4) | `1.50` (`1.32` H4) | `--text`; root shell baseline body text and fourth-level document headings. |
| **Control Label / Section H5** | `--font-sans` | `13px` | `400` to `600` | `1.40` (`1.32` H5) | `--text` for buttons, menu items, and bar titles (`600`); `--text-muted` for fifth-level headings (`600`). |
| **Monospace Source** | `--font-mono` | `13px` | `400` | `1.55` | `--text`; verbatim code blocks, schema/diagram source editors, and raw `.nom` editors (fixed `21px` line height where synchronized with a line-number gutter). |
| **Secondary Caption / Section H6** | `--font-sans` | `12px` to `12.5px` | `400` to `600` | `1.45` (`1.32` H6) | `--text-muted`; helper notes, compact labels, tag chips, framed block captions, `.btn-xs`, and sixth-level headings (`12px / 600`). |
| **Micro Chip / Badge** | `--font-mono` or `--font-sans` | `11px` | `500` to `600` | `1.35` | `--text-muted`; pills, counters, Top Bar status metadata, framed block identity chips, compact header actions, shortcut badges, and block ID chips. |
| **Inline Emphasis** | `--font-mono` / `inherit` | `0.9em` / `0.92em` | `inherit` | `inherit` | Inline `code` (`0.9em` on `--surface-alt` with `1px solid var(--border-subtle)`) and inline interlinks (`0.92em`, `--accent` on `--accent-soft`). |

**Typographic Invariants:**

1. **Tabular Numerals:** Dynamic or vertically aligned numeric indicators (H1 to H3 decimal heading numbers, source line numbers, diagnostic line/column badges, counters, and selection counts) MUST declare `font-variant-numeric: tabular-nums`.
2. **Strict Sentence Case:** All UI titles, headings, buttons, badges, tooltips, menu labels, and descriptions MUST use Sentence case (capitalize only the first word plus proper nouns and technical acronyms such as `WebDAV`, `MCP`, `SQLite`, `ID`, `URL`, `WASM`).
3. **LTR Isolation for Code and Schemas:** Verbatim code views, structured source editors, and raw `.nom` editors MUST declare `direction: ltr; unicode-bidi: isolate; tab-size: 4;` (or a configurable tab-width variable where editor preferences apply).

## 5. Geometry, Depth Planes, and Layering

### 5.1 Corner Geometry and Concentric Nesting Rule (`STRAT-UI-008`)

Corner radii follow a restrained, functional six-step scale suited to dense workspace interfaces:

| Shape Step | Token / Value | Normative Usage |
| :--- | :---: | :--- |
| **Sharp** | `0` | Flush inner panes inside framed containers, split pane edges, and full-bleed viewport regions. |
| **Micro** | `4px` | Header identity chips, block ID chips, shortcut badges, inline code spans, inline interlink pills, compact diagnostic rows, and `24px` icon actions. |
| **Control** | `var(--radius-sm)` (`6px`) | Buttons, icon buttons, text/select inputs, raw source frames, and nested notice banners. |
| **Concentric Inner** | `calc(var(--radius) - 1px)` (`7px`) | Flush inner wrapper seated directly inside a `1px`-bordered `Container` frame. |
| **Container** | `var(--radius)` (`8px`) | Block cards, framed block cards, modal dialogs, context menus, popovers, and view containers. |
| **Capsule / Circle** | `999px` / `50%` | Status/filter pills, counter badges, tag chips, toggle-switch tracks and thumbs, status dots, and drag insertion bars. |

**Concentric Containment Formula:** Whenever a zero-inset inner surface sits flush inside a bordered container of outer radius `R_outer` and border thickness `B`, the inner surface MUST compute its radius as `R_inner = max(0, R_outer - B)` (for standard `1px`-bordered `Container` cards, `border-radius: calc(var(--radius) - 1px); overflow: hidden;`). This guarantees concentric arcs with zero sub-pixel gap or corner bleed. Padded interactive rows nested inside `Container` overlays (such as `.context-menu-item` inside `5px` menu padding) step inside `var(--radius-sm)` (for example `5px`) so highlight corners stay visually inset relative to the parent frame.

### 5.2 Depth Planes, Floating Elevation, and Stacking Tiers (`STRAT-UI-009`)

1. **Resting Plane (Zero Shadow):** Resting panels, cards, inputs, toolbars, and framed blocks MUST NOT apply drop shadows. Structural hierarchy is established solely through surface plane transitions (`Plane 0` to `Plane 2`) and `1px` borders (`--border` / `--border-subtle`).
2. **Floating Plane (`--shadow-popover`):** Floating context menus, popovers, dialogs, compact mobile slide-over drawers, and actively dragged cards MUST apply `box-shadow: var(--shadow-popover)` (`0 10px 28px rgba(0, 0, 0, 0.42)` in Dark; `0 10px 26px rgba(15, 23, 42, 0.14)` in Light).
3. **Modal Backdrop & Window Scrim Plane (`--backdrop` / `--scrim`):** All full-viewport Shell modal overlays (`.shell-overlay-backdrop`, Settings, Vault manager, Fast Switcher, and confirmation dialogs) dim background surfaces with uniform fast `var(--backdrop)` (`rgba(0, 0, 0, 0.54)` in Dark; `rgba(15, 23, 42, 0.32)` in Light) with zero `backdrop-filter` GPU readback, while window-scoped slide-over drawers (`.tile-drawer-scrim`) use the lighter polarity-aware `var(--scrim)` token (`rgba(0, 0, 0, 0.34)` in Dark; `rgba(15, 23, 42, 0.18)` in Light).
4. **Canonical Z-Index Stacking Tiers:** All positioned overlays MUST stay within their assigned stacking tier so Host menus and confirmation dialogs never render beneath workspace or plugin surfaces:

| Stacking Tier | Z-Index Band | Owner | Canonical Surfaces |
| :--- | :---: | :--- | :--- |
| **Tier 0 (Local)** | `-1` to `4` | Local component internals | Hidden background tiles (`-1`), `.tile-stage` / `.tile-window-surface` / docked `.tile-drawer` (`0`), `.tile-window-body` (`1`), focused `.tile-window` (`2`), source highlight backdrop (`0`), active input/textarea (`1`), inline bar overlay (`2`). |
| **Tier 1 (Tile & Window)** | `6` to `40` | Tile Stage & per-window mini-shell | Drawer resize handles (`6`), window-scoped `.tile-drawer-scrim` (`9`), slide-over `.tile-drawer-left` / `.tile-drawer-right` (`10`), `.tile-window-hover-sensor` (`14`), `.tile-window-header` (`15`), `.tile-stage-gutters` (`20`), `.tile-drop-preview` (`40`). |
| **Tier 2 (Extension Overlay)** | `1000` to `1200` | Active workspace plugins & `stratomicon-ui` | Inline autocomplete popups (`1000`), `.skit-popover`, `.skit-modal-backdrop`, and `.skit-drag-ghost` (`1200`). |
| **Tier 3 (Host Modal & Switcher)** | `1220` to `1260` | Built-in App Shell modals and switcher | `.vault-modal-overlay`, `.settings-modal-overlay`, and `.tile-switcher-backdrop` Fast Switcher (`1220`), `.confirm-modal-overlay` (`1240`), `.vault-switcher-popover` (`1260`). |
| **Tier 4 (Priority Top)** | `1300` to `2000` | Top-priority App Shell overlays | `.tile-drag-ghost`, `.tile-action-menu`, and `.context-menu` (`1300`), `.context-menu-submenu` (`1310`), `.tile-toast-host` and `.shell-popover` (`1320`), `.shell-overlay-backdrop` (`shell.showConfirm` / `showPrompt` / `showDialog`, `1350`), `#startup-splash` (`2000`). |

## 6. Spatial Grid, Region Geometry, and Zero-Shift Stability (`STRAT-UI-010`)

Layout spacing follows a single fixed interface scale on a **`4px` base spatial grid** (`4`, `8`, `12`, `16`, `20`, `24`, `36`, `44px`) supplemented by `2px` optical micro-steps (`2`, `6`, `10`, `14px`) for compact interactive chrome and `1px`-border compensation (there are no alternate global density modes or `html[data-density]` overrides).

| Region / Structural Surface | Token or Normative Metric | Layout Constraints |
| :--- | :--- | :--- |
| **Top Bar (Region B)** | `--topbar-height: 38px` (`44px` on mobile `< 640px`) | Full width; workspace strip `1..5 -> 9`, Active Window Fast Switcher pill, layout/header toggles, right status pills, and desktop OS window controls. |
| **Ribbon (Region A)** | `--ribbon-width: 44px` (`54px` bottom bar at `< 640px`) | Fixed far-left vertical rail on `>= 640px` hosting `32px x 32px` launcher targets with open-window count badges; shifts to bottom horizontal navigation bar below `640px`. |
| **Tiling Stage (Region C)** | `--tile-gap: 6px` (`8px` on wide `>= 1600px`), `--tile-padding: 6px` | Flat-projected BSP leaves (`min-width >= 280px`, `min-height >= 180px` default) separated by `6px` split resize gutters (ratio clamped `[0.15, 0.85]`). |
| **Window Header (Per-Window)** | `height: 31px` (`40px` `touch-bar` on coarse-pointer/mobile) | Always visible on desktop (`pinned` default), hover-reveal via `14px` top hover sensor (`auto` mode), or always-visible `40px` bar on touch devices; compacts via `@container tile-window-frame` at `<= 459px` and `<= 319px`. |
| **Per-Window Opt-In Drawers** | Default `228px` Left, `236px` Right (`160px..360px`), `160px` Bottom (`100px..340px`) | Docked inline when tile width allows (`>= 760px` dual, `>= 520px` single, preserving `>= 250px` central surface); automatically converts to window-scoped slide-over overlay on narrow tiles (`< 520px`). |
| **Document Scroll Canvas** | `padding: 20px 36px 44px` (`14px 20px 32px` on narrow tiles) | Inner reading canvas centers at `max-width: 912px`. |
| **Block Stack Rhythm** | Vertical stack `gap: 14px` | Outer drag gutter (`width: 30px`, `right: 100%`) sits outside the block left edge so resting content coordinates never shift. |
| **Fixed-Height Diagnostic Strip** | `height: 34px` (`min-height: 34px; max-height: 34px`) | Inline source-editor diagnostic overlays mount `position: absolute; inset: 0;` within this reserved band for zero vertical reflow. |

**Zero-Layout-Shift Mode Transition Invariant:** Switching a document between read-only **Display** mode and **Edit** mode MUST preserve identical horizontal and vertical coordinates for the document title, metadata chips, and every resting block surface. Edit-only affordances (such as reorder handles or chip removal triggers) MUST reside in outer gutters or reveal in place without displacing resting text.

## 7. Interactive States, Motion, and Iconography

### 7.1 Deterministic State Model and Drag Feedback (`STRAT-UI-011`)

Every interactive control MUST express distinct, predictable state transitions strictly through Tier 2 tokens:

| State | Normative Visual Treatment |
| :--- | :--- |
| **Hover** | Neutral buttons, menu items, and inline-editable surfaces shift background to `var(--surface-hover)` and foreground to `var(--text)`. Bordered controls (`.btn`, `.select-input`, `.toggle-switch`) shift `border-color` to `var(--accent)`. Solid accent controls apply `filter: brightness(1.08)` (`1.1` on inline interlinks). All hover rules MUST be gated by `:not(:disabled)`. |
| **Active / Selected / Pressed** | Tinted accent state (`background: var(--accent-soft); border-color: var(--accent); color: var(--accent);`), or solid accent track (`background: var(--accent)`) on checked toggle switches (`aria-checked="true"`). |
| **Focus (`:focus` / `:focus-visible`)** | Inputs, active edit cards, and framed containers apply `border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); outline: none;`. Interactive controls across the App Shell (including Settings radial menu editor slices, breadcrumbs, and center button) and Core plugins (including `app-docs` chips, handles, headings, inline-editable surfaces, links, and tree controls) apply consistent `:focus-visible` keyboard focus rings (`outline: 2px solid var(--accent); outline-offset: 2px;` or `1px..2px` on compact inline controls). |
| **Invalid / Error** | Replaces accent focus styling with `border-color: var(--danger)` and `box-shadow: 0 0 0 2px var(--danger-soft)` (`.input-invalid` and invalid editor frames). |
| **Disabled** | Reduces opacity into the `0.35` to `0.45` range (`0.35` icon buttons, `0.40` menu items, `0.42` standard buttons, `0.45` selects, toggle switches, and disabled framed actions) with `cursor: default` or `not-allowed`. |
| **Clipboard Cut (`.is-clipboard-cut`)** | Cut files, folders, and `.nom` blocks in `app-docs` apply `.is-clipboard-cut { opacity: 0.5; }` across explorer tree rows and document block cards until the cut item is consumed (`clipboard:consumed`) or replaced (`clipboard:changed`). |
| **Dragging & Drop Target** | Dragged block cards elevate with `opacity: 0.9; border-color: var(--accent); box-shadow: var(--shadow-popover); transition: none;`. Drop insertion markers render a `3px` capsule bar in `var(--accent)` ringed by `0 0 0 2px var(--accent-soft)`. External OS drag-over outlines the target pane with `2px dashed var(--accent); outline-offset: -4px;`. |

### 7.2 Utilitarian Motion Scale and Monochrome Iconography (`STRAT-UI-012`)

1. **Low-Latency Utilitarian Motion:** Transitions MUST stay fast, deterministic, and functional (`ease` timing function, zero spring overshoot or decorative bounce):
   - **Micro (`90ms ease`):** Context menu row hover and active highlight transitions.
   - **Interactive (`100ms` to `120ms ease`):** Buttons, icon buttons, tabs, filter pills, drag-handle reveals, inline-editable targets, and quiet add-block triggers.
   - **Container / State (`140ms ease`):** Block card border/background transitions, toggle-switch thumb travel, and stale live-preview dimming (`opacity: 0.45`).
   - Routine interactive transitions SHOULD NOT exceed `160ms`. Theme Host stylesheets (`frontend/styles/tokens.css`) enforce universal reduced-motion suppression across both `@media (prefers-reduced-motion: reduce)` (matching `html:not([data-motion="no-preference"]) *`, `*::before`, and `*::after`) and explicit `html[data-motion="reduce"]` (`app.reduced_motion` in [STRAT-CONFIG](strat-config-spec.md)), collapsing all transitions (`transition: none !important`) and animations (`animation-duration: 0.001ms !important; animation-iteration-count: 1 !important`). Built-in UI kit components (`.skit-*`) mirror both rules so Core views and sandboxed external iframes stay synchronized.
2. **Monochrome Stroke Iconography:** All UI icons MUST be created via `shell.createIcon(name, extraClass)` (defined in `frontend/shared/icons.js`), `context.ui.dom.createSvgIcon`, or match their exact stroke geometry:
   - `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `stroke-width="1.8"`, `stroke-linecap="round"`, `stroke-linejoin="round"` (dotted reorder grips MAY use `fill="currentColor"` with `stroke="none"`).
   - Standard optical sizes: `16px x 16px` (`.ui-icon` default toolbar, ribbon, and menu size), `14px x 14px` (`.ui-icon-xs` compact metadata and drag grips), and `13px x 13px` (framed block header action icons).
   - Multi-color icon packs MUST NOT be used inside workspace chrome; multi-tone geometry is reserved exclusively for the Host application emblem.

## 8. Shared Interface Primitives and `.nom` Block Archetypes

### 8.1 Shared App Shell UI Primitives (`STRAT-UI-013`)

Host surfaces and plugins SHOULD reuse shared App Shell classes (or mirror their exact geometry inside isolated components) so controls remain uniform across every workspace:

| Primitive | Canonical Classes / Surface Contract | Normative Visual Metrics |
| :--- | :--- | :--- |
| **Buttons** | `.btn` (secondary outlined), `.btn-xs` (compact), `.btn-primary` (tinted accent), `.btn-accent-solid` (solid accent), `.btn-danger` (tinted critical), `.btn-ghost` (borderless transparent), `.btn-ghost-danger` | `padding: 6px 11px` (`3px 8px` for `.btn-xs`), `border-radius: var(--radius-sm)`, `font-size: 13px` (`12px` for `.btn-xs`). |
| **Icon Controls** | `.icon-btn`, `.icon-tab-btn`, `.icon-btn-sm` | `30px x 30px` (`26px x 26px` compact), `border-radius: var(--radius-sm)`, transparent at rest, `--surface-hover` on hover, `--accent` on `--accent-soft` when active tab. |
| **Inputs & Selects** | `.text-input`, `.select-input`, `.text-area`, `.mono-input`, `.input-invalid` | `padding: 7px 9px`, `border-radius: var(--radius-sm)`, `1px solid var(--border)` on `var(--surface)`; `.select-input` reserves `padding-right: 30px` for `var(--select-chevron)`. |
| **Pills & Chips** | `.pill`, `.count-pill`, `.tag-chip`, `.shortcut-badge` | Capsule (`999px`) for tags and counters (`padding: 2px 8px` to `9px`, `11px` to `12px` `--text-muted` on `--surface-alt`); `4px` micro radius for monospace metadata and shortcut chips. |
| **Toggle Switch** | `.toggle-switch` + `.toggle-switch-thumb` | `38px x 22px` capsule track (`--chrome-bg` off, `--accent` on), `16px` circular white thumb translating `16px` in `140ms ease`. |
| **Context Menu** | `.context-menu`, `.context-menu-item`, `.context-menu-separator` (via `shell.showContextMenu`) | `min-width: 196px`, `max-width: 280px`, `padding: 5px`, `border-radius: var(--radius)`, `--surface` with `var(--shadow-popover)`, items `padding: 6px 10px` (`5px` radius), max submenu depth `4`. |
| **Dialogs & Popovers** | `.shell-dialog` (`-sm` `400px`, `-md` `560px`, `-lg` `760px`), `.shell-popover` (`180px` to `320px`) via `shell.show*` | `padding: 18px 20px`, `gap: 14px`, `border-radius: var(--radius)`, `1px solid var(--border)` on `--surface` with `var(--shadow-popover)`; right-aligned action footer (`gap: 8px`). |

### 8.2 Canonical `.nom` Block Card Archetypes and Framed Block Standard (`STRAT-UI-014`)

Every Top-Level `.nom` building block rendered inside a document workspace MUST conform to one of six canonical visual archetypes. These archetypes are entity-blind and govern built-in blocks and external plugin blocks equally:

| # | Archetype | Applicable Block Category | Outer `.block-card` State | Resting Visual Role |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Borderless Prose** | Flowing narrative text, unified heterogeneous lists (bullets, ordered items, interactive task checkboxes), and horizontal dividers | `background: transparent; border-color: transparent; padding: 2px 0;` | Calm flowing document text, lists, and hairline dividers with zero card chrome at rest. |
| 2 | **Borderless Heading** | Hierarchical section headings (H1 to H6) | `background: transparent; border-color: transparent; padding: 0 2px;` + level margins (`H1: 20px 0 4px` to `H6: 6px 0 1px`) | Typographic hierarchy with tabular H1 to H3 numbering and zero box chrome. |
| 3 | **Standard Contained Card** | Key-value properties, generic `ActiveSchema` forms, and all active inline editors (`.block-card-editing`) | Resting: `1px solid var(--border-subtle)`, `padding: 12px 16px`, `--surface-alt`. Editing: `1px solid var(--accent)`, `--surface`, `0 0 0 2px var(--accent-soft)`. | Structured property blocks, schema-generated forms, and every block while actively edited. |
| 4 | **Accent-Rail Callout** | Semantic callouts (`info`, `warn`, `note`) | Standard card + `border-left-width: 3px` (`info`: `--accent`/`--accent-soft`; `warn`: `--warn`/`--warn-soft`; `note`: `--text-muted`/`--surface`). | Semantic highlight containers differentiated by left accent rail and soft fill. |
| 5 | **Canonical Framed Block Card (Standard)** | Verbatim code blocks and all structured, visual, diagrammatic, tabular, or embedded plugin blocks | `.block-card-code` or `.block-card-framed:not(.block-card-editing)`: `background: var(--surface-alt); border: 1px solid var(--border); padding: 0; border-radius: var(--radius);` | **Single-frame flush container with `--surface` header bar, monospace identity chip, compact right action(s), and `--surface-alt` body.** |
| 6 | **Unsupported / Disabled-Plugin Notice** | Unrecognized or inactive `block_handler` with `blockRule === null` | `.block-card-unsupported`: `1px dashed var(--warn)`, `--surface-alt`, `padding: 10px 12px`, `border-radius: var(--radius)` | Distinct caution notice identifying the inactive plugin or missing directive prefix while displaying lossless Layer 1 raw fields below. |

#### Normative Specification of Archetype 5: Canonical Framed Block Card

Archetype 5 is the **mandatory visual standard** for all framed building blocks in Stratomicon (verbatim code blocks and every Core or External plugin rendering structured syntax, diagrams, visualizations, math, tables, or embedded media inside a document):

```text
+----------------------------------------------------------------------+  <- Outer .block-card.block-card-framed (1px solid --border, radius 8px, bg --surface-alt, padding 0)
| [ Identity / Syntax ]                                   [icon] Copy  |  <- Header strip (bg --surface, min-height 32px, padding 4px 10px, border-bottom 1px --border-subtle)
+----------------------------------------------------------------------+
|                                                                      |  <- Body / Canvas (inherits --surface-alt, padding 12px 14px, overflow-x auto)
|   Verbatim source, rendered vector graphic, table, or embedded view  |
|                                                                      |
+----------------------------------------------------------------------+
|                    Optional caption / footer strip                   |  <- Optional footer (bg --surface, border-top 1px --border-subtle, padding 6px 14px 10px, 12.5px --text-muted)
+----------------------------------------------------------------------+
```

1. **Entity-Blind Host Opt-In:** Plugin block handlers MUST activate the framed outer chrome in resting view by calling `nom.onRegisterCardChrome?.("framed")` and MUST revert to `nom.onRegisterCardChrome?.("default")` when entering inline edit mode so `.block-card-editing` renders standard padded edit chrome. The core workspace MUST NOT hardcode optional plugin block directive names into CSS selectors or JS conditionals.
2. **Single-Frame Invariant (Zero Double Borders):**
   - The outer `.block-card-framed:not(.block-card-editing)` owns the sole `1px solid var(--border)` outer border, `border-radius: var(--radius)` (`8px`), `background: var(--surface-alt)`, and `padding: 0`.
   - The outer `.block-card` MUST NOT set `overflow: hidden`, so `.block-drag-gutter` (`right: 100%`) remains visible and interactive in Edit mode.
   - The inner resting wrapper MUST NOT draw its own border or opaque background (`border: none; background: transparent;`), and MUST apply `border-radius: calc(var(--radius) - 1px); overflow: hidden;` so header and footer corners nest concentrically inside the outer border (`STRAT-UI-008`).
3. **Header Strip Anatomy:**
   - Layout: `display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; padding: 4px 10px;`.
   - Surface and seam: `background: var(--surface); border-bottom: 1px solid var(--border-subtle);`.
   - Left identity chip (language, syntax, or block label): `font-family: var(--font-mono); font-size: 11px; font-weight: 500; letter-spacing: 0.02em; color: var(--text-muted); padding: 1px 6px; border-radius: 4px; background: var(--surface-alt); border: 1px solid var(--border-subtle); max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`.
   - Right action controls (such as `Copy`): `.btn.btn-xs.btn-ghost` styled with `margin-left: auto; display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-muted);` and `13px x 13px` icon geometry. Confirmed copy feedback shifts to `color: var(--success); background: var(--success-soft);`.
4. **Body and Optional Footer Anatomy:**
   - Body inherits `--surface-alt` directly from the outer card with `padding: 12px 14px; min-width: 0; max-width: 100%; overflow-x: auto;`.
   - Optional caption or footer strip mirrors the header surface (`background: var(--surface); border-top: 1px solid var(--border-subtle); padding: 6px 14px 10px; font-size: 12.5px; color: var(--text-muted);`).
5. **Interaction State Parity:**
   - Hover on resting `.block-card-framed` preserves `background: var(--surface-alt); border-color: var(--border);` without border flicker.
   - Highlighted state (`.block-card-highlighted`) applies `border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft);`.
   - Dragging state (`.block-card-dragging`) applies `border-color: var(--accent); box-shadow: var(--shadow-popover);`.
   - Drag handle alignment uses `.block-drag-gutter { padding-top: 8px; }` so the grip centers vertically against the `32px` header strip.

## 9. Responsive Adaptation and Style Encapsulation

### 9.1 Breakpoints, Container Queries, Pointer Accessibility, and Safe Areas (`STRAT-UI-015`)

| Condition / Breakpoint | Normative Layout Adaptation |
| :--- | :--- |
| **Wide Desktop (`>= 1600px`)** | Multi-column BSP tiling (`8px` tile gap), left `44px` Ribbon, `38px` Top Bar, custom or native desktop OS chrome, pinned (default) or hover-reveal `31px` window headers. |
| **Desktop (`1024px..1599px`)** | Standard BSP tiling (`6px` tile gap), left `44px` Ribbon, `38px` Top Bar. |
| **Tablet (`720px..1023px`)** | Up to 2-column tiling (`auto-max` engages if active tile width falls below threshold), left `44px` Ribbon, `38px` Top Bar. |
| **Narrow / Mobile (`< 720px` and `< 640px` / Android)** | Below `720px`, stage enters automatic **Maximum Mode** (`data-layout-mode="auto-max"`) showing the focused window full-stage while keeping Fast Switcher (`4A`) one tap away. Below `640px`, Left Ribbon moves to a `54px` **Bottom Navigation Bar** (`data-ribbon-placement="bottom"`) with compact labels and a Fast Switcher trigger, Top Bar grows to `44px`, and Fast Switcher opens as a bottom sheet. Soft-keyboard height shrinkage uses hysteresis (`< 720px` width or sustained resize) to avoid layout flicker while typing. |
| **Per-Window & Settings Container Queries (`tile-window-frame` / `tile-window-body` / `.radial-editor-workspace`)** | `>= 760px`: Left + Right drawers may dock simultaneously (`>= 250px` center). `520px..759px`: one side drawer docks at a time. `< 520px`: Left and Right drawers render as window-scoped slide-over overlays over a local `.tile-drawer-scrim` (`--scrim`). Window header compacts progressively at `<= 459px` (hides drag grip, subtitle, maximize button, and bottom drawer toggle) and `<= 319px` (hides Left and Right drawer toggles); all hidden actions remain accessible via the overflow `⋮` menu. Document canvas compacts via `@container tile-window-body (max-width: 560px)`. In `Settings -> Context menu`, the radial menu editor collapses `.radial-editor-workspace` to a single column at `@container (max-width: 620px)` (with `@media (max-width: 780px)` fallback), scales `.radial-editor-canvas` fluidly (`width: min(320px, 100%); aspect-ratio: 1;`), and provides a `"Discard changes"` toolbar control for unsaved draft edits. |
| **Coarse / Non-Hover Pointer (`@media (hover: none)` / `pointer: coarse`)** | Window headers switch automatically to always-visible `40px` `touch-bar` mode regardless of `app.window_header_mode`. Hover-revealed affordances MUST remain directly visible and actionable without pointer hover (tag chip removal buttons remain visible; block drag gutters set `pointer-events: auto` with reorder handles visible at `opacity: 0.65`). |
| **Mobile Viewport & Safe Areas** | `.tile-app-shell` MUST declare `height: 100dvh` (with `100vh` fallback) and pad all four edges with `env(safe-area-inset-*, 0px)`. |

### 9.2 Stylesheet Ownership, Shadow DOM, and Live Theme Sync (`STRAT-UI-016`)

1. **Strict Ownership Boundaries:** The modular Theme Host stylesheets (`frontend/styles/tokens.css`, `tile_shell.css`, `window_shell.css`, `primitives.css`, `overlays.css`, `modals.css`, `views.css`, linked in order by `frontend/index.html`) define Tier 1/2 tokens, three-region Tile App Shell chrome, per-window mini-shell chrome, host fallback surfaces, and host shell primitives; the built-in UI kit stylesheet (`frontend/stratomicon-ui/stratomicon-ui.css`, linked immediately after `frontend/styles/*.css` and injected into sandboxed external plugin iframes) owns shared `.skit-*` plugin UI kit component rules consuming Tier 2 tokens exclusively within `z-index <= 1200` ([UI Kit 0.1.0](strat-ui-kit-spec.md)). Every plugin MUST place all plugin-specific selectors inside its own declared `ui.styles` stylesheet and MUST NOT depend on internal selectors owned by another plugin. External and optional Core plugins MUST prefix all custom selectors with `<plugin_id>-*` (for example via `context.ui.theme.createStyleScope`); mandatory Core surfaces (`app-docs`, `app-sync`, `app-log`, **Core Workspace Surface** role in `STRAT-UI-002`) own their canonical document, sync, and diagnostic selectors (`.block-card*`, `.sync-*`, `.log-*`) exclusively inside their own `ui.styles` files.
2. **Shadow DOM Encapsulation for Generated Visuals:** Any plugin injecting third-party or generated SVG/HTML visual trees MUST mount that output inside a `ShadowRoot` so generated `<style>` rules, `@keyframes`, or element selectors cannot leak into the App Shell Light DOM.
3. **Live Theme Synchronization (`theme:changed`):** Surfaces styled purely via Tier 2 CSS custom properties update automatically when `html[data-theme="light"]` toggles and SHOULD NOT destroy active DOM editors on polarity-only changes. Plugins whose embedded renderers require explicit theme parameters or computed colors (such as vector diagram engines or `<canvas>` renderers) MUST synchronize with active host polarity (`context.nom.theme` `"dark"` or `"light"` via matching polarity presets or live computed Tier 2 values from `document.documentElement`) on mount and re-render cleanly on `theme:changed` / `updateNomContext` while preserving active editor focus and caret state.

## 10. Unified UX, Minimalism, Accessibility, and UI Kit Adoption

### 10.1 Control Height Alignment, Action Hierarchy, and Surface Minimalism (`STRAT-UI-017`)

Host views (`frontend/views/`) and all Core or External plugin interfaces MUST maintain consistent control sizing, restrained action hierarchy, and clean visual containment:

1. **Two-Baseline Control Height System (Zero Mixed-Height Rows):**
   - **Compact Toolbar Baseline (`28px`):** Controls placed inside window headers, view toolbars, filter bars, and compact drawer controls MUST align to a `28px` baseline using `.skit-input-sm`, `.skit-select-sm`, `.skit-search-input-sm`, `.skit-toolbar-compact`, and `.btn-xs` / `.skit-btn-xs`.
   - **Standard Form Baseline (`34px`):** Controls inside Settings forms, dialogs, and full-width editors align to the `34px` form baseline (`.skit-input`, `.skit-select`, `.skit-btn`, `.text-input`, `.select-input`, `.btn`).
   - Toolbars and settings rows MUST NOT mix `28px` and `34px` sibling controls on the same horizontal row.
2. **Restrained Action Hierarchy:**
   - Each view, toolbar, or dialog MUST display at most one primary/accent call-to-action (`.btn-primary` / `.skit-btn-primary` or `.btn-accent-solid` / `.skit-btn-solid`).
   - Destructive actions (`Delete`, `Clear`, `Reset`) MUST live inside overflow `More` menus or require explicit confirmation (`shell.showConfirm` / `overlays.confirm`) rather than sitting permanently inline in red chrome.
   - External open or reveal actions (`Open externally`, `Reveal in folder`) MUST stay secondary/neutral rather than competing with the primary workspace action.
3. **Single-Seam Containment and Zero Duplicate Chrome:**
   - Window-level actions (`Back`, `Forward`, `Refresh`, `Export`, `More`) MUST live in `WindowShell.setHeaderActions` rather than being duplicated in a second view toolbar below the header; canvas or media viewport controls live in a single compact toolbar or auto-hiding upright HUD.
   - Collapsible cards, disclosures, and framed panels MUST NOT stack redundant borders or duplicate status badges across collapsed and expanded states.
   - Scrollable Settings and Drawer panes MUST NOT create nested vertical scroll traps inside child cards or sections unless the nested surface is an explicitly bounded virtualized list/grid or verbatim source viewer.
   - Focused Tile Windows MUST express active focus through a single `1px solid var(--accent)` contour without double outlines or stacked focus shadows.

### 10.2 Drawer, Inspector, Search, and Overlay UX Contract (`STRAT-UI-018`)

1. **Canonical Drawer, Inspector, and Search Patterns:**
   - Drawers and inspectors containing interactive filter or tag text `<input>` controls MUST retain persistent incremental DOM handles across async refreshes and MUST NOT call `replaceChildren` over the active input container while the user is typing.
   - Structured read-only metadata panes MUST render semantic `<dl>` key-value lists via `context.ui.components.createKeyValueList`.
   - Interactive or removable tag collections MUST render via `context.ui.components.createChipList`.
   - Search and filter boxes MUST render via `context.ui.components.createSearchInput` (providing consistent search iconography, hidden-when-empty clear button, and `Escape` clearing that stops propagation when non-empty).
   - Drawer and narrow-panel empty states MUST use `context.ui.components.createEmptyState({ compact: true })`.
2. **Mandatory Overlay, Disclosure, and Keyboard Accessibility:**
   - Modal dialogs MUST bind `aria-labelledby` to their heading element (`role="dialog"` / `role="alertdialog"`).
   - Prompt validation errors MUST mark the input with `.input-invalid` / `.skit-input-invalid`, announce the error inside a `role="alert"` container, and clear the invalid state on subsequent user input.
   - Popovers MUST save prior focus before opening, restore focus cleanly to the triggering control on dismissal, and track ancestor scroll containers to reposition or dismiss cleanly.
   - Search palettes and filter pickers with keyboard result navigation MUST implement WAI-ARIA combobox semantics (`role="combobox"`, `aria-controls`, `aria-expanded`, `aria-activedescendant`).
   - Context menus MUST support `Home` and `End` keyboard jumps alongside `ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`/`Enter`/`Escape`.
   - Drawer and split-gutter resize separators MUST expose `tabIndex = 0` (`role="separator"`) with `Arrow` incremental resizing and `Enter` reset to default size/ratio.
   - Expandable disclosure cards MUST NOT nest interactive controls inside `<button aria-expanded>`; place the `<button aria-expanded>` toggle as a sibling alongside row action buttons.
   - Every interactive surface MUST provide a visible `:focus-visible` indicator, and text inputs MUST retain Forced-Colors-compatible focus rings (`outline: 2px solid transparent` alongside box-shadow focus halos so Windows High Contrast / `forced-colors: active` renders a visible focus contour).

### 10.3 `stratomicon-ui` Adoption Mandate for Host Views and Plugins (`STRAT-UI-019`)

1. **Mandatory Kit Reuse:** Both Host Views (`frontend/views/`, allowed by `FRONTEND_LAYER_ALLOWED_DEPS` to import `frontend/stratomicon-ui/`) and Core or External plugins (`context.ui.components`, 25 builders across 7 frozen namespaces) MUST consume `stratomicon-ui` builders and `.skit-*` primitives rather than hand-rolling duplicate toggles, badges, banners, section headers, search inputs, key-value metadata lists, chip lists, status pills, tabs, toolbars, empty states, or virtualized lists/grids.
2. **Performance, Visibility Gating, and Render Hygiene:**
   - Media, canvas, PDF, and high-frequency views MUST observe tile visibility via `context.ui.dom.observeTileVisibility` (pausing background playback/animation immediately on hide and releasing heavy buffers after the grace delay) and implement `trimMemory()`.
   - Scrollable surfaces, tile viewports, and virtualized containers MUST apply `contain: layout paint` to bound browser reflow and repaint cost.
   - Views reacting to container dimension changes MUST coalesce `ResizeObserver` callbacks through `requestAnimationFrame`.
   - Stylesheets MUST NOT animate layout-triggering CSS properties (`left`, `top`, `width`, `height`) and MUST NOT apply `backdrop-filter`.
   - Embedded `.nom` video blocks (`app-media::video`) MUST render a lightweight click-to-load poster facade (using optional `poster` or central `context.thumbnails`) and MUST NOT eagerly preload `<video>` streams at document load time.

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

Before merging a new App Shell surface or Core/External UI plugin, verify:

1. **Semantic tokens only:** Zero hardcoded UI color values or font stacks outside `frontend/styles/tokens.css` root polarity blocks; visually verified in both Dark (`:root`) and Light (`html[data-theme="light"]`) modes (including `--danger: #b42c2c` WCAG AA contrast).
2. **`stratomicon-ui` adoption and height alignment:** Host views and plugins reuse `context.ui.components` (25 builders) and `.skit-*` primitives, keep `28px` compact toolbar rows separate from `34px` forms, limit views/dialogs to one primary CTA, keep destructive controls in overflow menus or behind confirmation, and avoid duplicate window-header vs toolbar buttons.
3. **Intentional block archetype:** Flowing prose, lists, and dividers use Borderless Prose; headings use Borderless Heading; key-value and schema forms use Standard Contained Card; verbatim code, diagrams, visualizations, tables, and embedded media adopt Archetype 5 (**Canonical Framed Block Card**) via `nom.onRegisterCardChrome?.("framed")` at rest and `"default"` while editing with zero double borders.
4. **Zero layout shift and render hygiene:** Resting geometry stays aligned across Display and Edit modes; outer drag gutters are never clipped by `overflow: hidden` on `.block-card`; scrollable views set `contain: layout paint`; no `backdrop-filter` or layout-property CSS transitions; `ResizeObserver` callbacks coalesce via rAF; media/high-frequency views wire `observeTileVisibility` and `trimMemory()`.
5. **Accessible states, overlays, and copy:** Persistent drawer inputs preserve focus across async updates, dialogs set `aria-labelledby`, search palettes expose combobox ARIA, separators support keyboard resize, disclosures avoid nested interactive buttons, `:focus-visible` and Forced-Colors-safe focus rings apply everywhere, strict Sentence case on all UI strings, and `tabular-nums` on dynamic numeric counters.
6. **Isolation and live polarity sync:** Plugin selectors use a unique plugin prefix, generated SVG/HTML mounts inside `ShadowRoot`, and polarity switches update live without resetting active text editors.
