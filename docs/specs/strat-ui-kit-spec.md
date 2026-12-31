# Stratomicon UI Kit Specification

**Version:** 0.18.0
**Status:** Active (runtime namespace `context.ui` v`1.0.0`)
**Normative Rule Prefix:** `STRAT-UIKIT-*`
**Runtime Namespace:** `context.ui` (`STRATOMICON_UI`, runtime version `1.0.0`)

This specification defines **Stratomicon UI Kit (`stratomicon-ui`)**, the built-in, zero-dependency, domain-agnostic vanilla ES-module UI library (`frontend/stratomicon-ui/`) injected as a deeply frozen `context.ui` namespace into all Stratomicon UI plugins (both verified Core plugins in the App Shell realm and external JavaScript UI plugins inside isolated `<iframe sandbox="allow-scripts">` realms), `.nom` entity and block handler Web Components, and file-handler Web Components. It guarantees security, lifecycle safety, visual conformance with `STRAT-UI-*`, and effortless custom extension without coupling plugins to domain-specific assumptions.

## Table of Contents

- [1. Scope, Principles, and Conformance](#1-scope-principles-and-conformance)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions and Dependencies (`STRAT-UIKIT-001`)](#12-normative-conventions-and-dependencies-strat-uikit-001)
  - [1.3 Frozen Namespace Injection and Module Isolation (`STRAT-UIKIT-002`)](#13-frozen-namespace-injection-and-module-isolation-strat-uikit-002)
- [2. Security, DOM Safety, and Visual Conformance](#2-security-dom-safety-and-visual-conformance)
  - [2.1 Safe DOM Construction and Prototype Hardening (`STRAT-UIKIT-003`)](#21-safe-dom-construction-and-prototype-hardening-strat-uikit-003)
  - [2.2 Stylesheet Ownership, Token Compliance, and Extensibility (`STRAT-UIKIT-004`)](#22-stylesheet-ownership-token-compliance-and-extensibility-strat-uikit-004)
- [3. Normative Namespace Contracts](#3-normative-namespace-contracts)
  - [3.1 Safe DOM and Geometry (`context.ui.dom`, `STRAT-UIKIT-005`)](#31-safe-dom-and-geometry-contextuidom-strat-uikit-005)
  - [3.2 Theme Tokens, Stacking Tiers, and Style Scoping (`context.ui.theme`, `STRAT-UIKIT-006`)](#32-theme-tokens-stacking-tiers-and-style-scoping-contextuitheme-strat-uikit-006)
  - [3.3 Composable UI Components (`context.ui.components`, `STRAT-UIKIT-007`)](#33-composable-ui-components-contextuicomponents-strat-uikit-007)
  - [3.4 Overlays (`context.ui.overlays`, `STRAT-UIKIT-008`)](#34-overlays-contextuioverlays-strat-uikit-008)
  - [3.5 Selection, Pointer Drag, and Shortcuts (`STRAT-UIKIT-009`)](#35-selection-pointer-drag-and-shortcuts-strat-uikit-009)
  - [3.6 Reserved Rule Identifier (`STRAT-UIKIT-010`)](#36-reserved-rule-identifier-strat-uikit-010)
- [4. Backward Compatibility and Migration Notes (`0.1.0` to `0.10.0`)](#4-backward-compatibility-and-migration-notes-010-to-0100)
- [Appendix A: Normative Rule ID Index (`STRAT-UIKIT-TRACE-001`)](#appendix-a-normative-rule-id-index-strat-uikit-trace-001)

## 1. Scope, Principles, and Conformance

`STRAT-UIKIT` governs the runtime API, security boundaries, extensibility guarantees, and `.skit-*` stylesheet contract of `frontend/stratomicon-ui/`. Window slot topology and plugin sandboxing remain governed by [UI Framework 0.2.0](strat-ui-framework-spec.md), and visual tokens, contrast, radii, z-index tiers, and block card archetypes remain governed by [UI Design Language 0.1.0](strat-ui-design-spec.md).

For copy-paste walkthroughs and plugin extension recipes, see [`docs/guides/ui-kit.md`](../guides/ui-kit.md).

### 1.1 Design Principles

1. **Zero Boilerplate, Zero Lock-In:** Every builder returns standard DOM elements (`HTMLElement` / `SVGElement` or thin handles exposing `root`) styled with `.skit-*` base classes so plugins render Stratomicon-native interfaces immediately while remaining free to append custom classes, children, behaviors, or bespoke Web Components.
2. **Look-and-Feel Preservation:** Every `.skit-*` selector consumes `STRAT-UI` Tier 2 CSS custom properties exclusively so Dark, Light, and System polarity switches and reduced-motion preferences apply automatically without per-plugin theme plumbing.
3. **Domain-Agnostic Primitives:** No module in `frontend/stratomicon-ui/` may encode file-manager, document-editor, or concrete `.nom` entity assumptions. Plugin-specific state lives in caller-supplied hooks and opaque payloads.
4. **Fail-Closed Security and Deterministic Teardown:** HTML string sinks, inline event attributes, unsafe URL attributes, inline `style` attributes, prototype keys, and mutable global state are forbidden. Stateful controllers support `AbortSignal` or `dispose()` cleanup.
5. **Single Host-Loaded Package:** Plugins never bundle or vendor copies of `stratomicon-ui`. The App Shell links `frontend/stratomicon-ui/stratomicon-ui.css` directly after the ordered Theme Host stylesheets (`frontend/styles/*.css`) and injects one deeply frozen `STRATOMICON_UI` object into every plugin context.

### 1.2 Normative Conventions and Dependencies (`STRAT-UIKIT-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001).

This specification depends normatively on:

- **[UI Framework](strat-ui-framework-spec.md):** Tile App Shell plugin context injection (`ShellPluginContext`, `WindowMountContext`, `NomPluginContext`, `PluginFileHostContext`), `WindowShellApi`, `ShellOverlayController`, and CSS ownership boundaries.
- **[UI Design Language](strat-ui-design-spec.md):** `STRAT-UI-003` through `STRAT-UI-019` (Tier 2 tokens including Light `--danger: #b42c2c`, surface planes, WCAG AA contrast, typography, concentric radii, z-index tiers, deterministic states, universal reduced-motion suppression, `24x24` `1.8`-stroke iconography, shared primitives, Archetype 5 Canonical Framed Block Card, control height alignment, drawer/overlay UX, and `stratomicon-ui` adoption).
- **[STRAT-PLUGIN](strat-plugin-spec.md):** `<plugin_id>` syntax (`[a-z][a-z0-9-]{0,31}`), plugin stylesheet isolation, sandboxed `<iframe>` UI kit parity, and handler lifecycle teardown.

Rule IDs (`STRAT-UIKIT-*`) are immutable once assigned and indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-uikit-trace-001).

### 1.3 Frozen Namespace Injection and Module Isolation (`STRAT-UIKIT-002`)

1. **Strict Subtree Isolation:** Every module under `frontend/stratomicon-ui/` MUST import ONLY sibling modules inside `frontend/stratomicon-ui/` with zero circular ES-module imports, zero direct Tauri IPC calls, zero `fetch()` calls, and zero imports from `frontend/shell/*.js`, `frontend/transport/*.js`, `frontend/plugin-host/*.js`, or `plugins/`.
2. **Deep Immutability:** `STRATOMICON_UI` (`createStratomiconUiApi()`) MUST be frozen (`Object.freeze`) at the top level and across all seven sub-namespaces (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `theme`), plus static token/tier tables (`UI_TOKENS`, `UI_Z_INDEX`), preventing cross-plugin prototype or property tampering.
3. **Universal Context Delivery:** The App Shell MUST attach the frozen `STRATOMICON_UI` API as `context.ui` across:
   - `ShellPluginContext` (`frontend/shell/plugins.js`, direct frozen host instance for Core plugins),
   - Sandboxed external `<iframe>` plugin contexts (`frontend/plugin-host/sandbox_bootstrap.js`, receiving host-injected `stratomicon-ui.css` plus the single canonical `frontend/stratomicon-ui/` ES modules wrapped by `frontend/plugin-host/sandbox_ui_adapter.js` for all 7 namespaces: `components` [all 25 builders], `dom`, `overlays` [delegating confirm/prompt/dialog to host RPC while falling back to local safe-DOM modals when `validate` callbacks are provided], `pointerDrag`, `selection`, `shortcuts`, and `theme` over `plugin-bridge/1`),
   - `NomPluginContext` (`frontend/plugin-host/nom_views.js`), and
   - `PluginFileHostContext` (`frontend/plugin-host/file_views.js`).
4. **Runtime Version:** `context.ui.version` (`STRATOMICON_UI_VERSION`) MUST report a SemVer string (`"1.0.0"`).
5. **Static Contract Parity:** Every exported symbol, option shape, and return payload MUST match ambient `Ui*` and `StratomiconUi*` declarations in `types/frontend/stratomicon_ui.d.ts` (loaded via `types/frontend/*.d.ts` in `jsconfig.json`) with zero `tsc --noEmit -p jsconfig.json` errors and zero global name collisions with Core plugin typedefs.

## 2. Security, DOM Safety, and Visual Conformance

### 2.1 Safe DOM Construction and Prototype Hardening (`STRAT-UIKIT-003`)

1. **Forbidden Sinks:** Modules in `frontend/stratomicon-ui/` MUST NOT use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `document.writeln`, `iframe.srcdoc`, `Range.createContextualFragment`, `eval`, `new Function`, string timers, or `console.log`/`console.info`.
2. **Element & Attribute Filtering:**
   - `dom.createElement` MUST reject empty tag names and active, embedded, or foreign-namespace tags (`applet`, `base`, `embed`, `iframe`, `link`, `math`, `meta`, `noscript`, `object`, `script`, `style`, `svg`, `template`) by throwing `RangeError` (use `dom.createSvgIcon` for safe SVG shapes).
   - `dom.createElement`, `dom.createSvgIcon`, and all `components.create*` builders MUST copy only own string attributes (`Object.hasOwn` and `typeof value === "string"`), trim attribute keys before calling `setAttribute`, and silently drop any attribute whose trimmed lowercase name:
     - is empty or contains whitespace or control characters,
     - begins with `"on"` (inline event handlers),
     - equals `"action"`, `"class"`, `"data"`, `"formaction"`, `"href"`, `"is"`, `"ping"`, `"poster"`, `"src"`, `"srcdoc"`, `"srcset"`, `"style"`, `"xlink:href"`, `"xml:base"`, or `"xmlns"`, or
     - equals `"__proto__"`, `"constructor"`, or `"prototype"`.
3. **SVG Shape Allowlist:** `dom.createSvgIcon` MUST emit only elements drawn from `circle`, `ellipse`, `g`, `line`, `path`, `polygon`, `polyline`, and `rect` via `createElementNS("http://www.w3.org/2000/svg", tag)` (falling back to `createElement` in minimal DOM mocks). Active or external tags (`script`, `foreignObject`, `use`, `image`, `animate`, `iframe`) MUST be dropped.
4. **Text-Safe Child Composition:** String values passed via `children`, `label`, `title`, `message`, `body`, `footer`, `badge`, or `dom.appendChildren` / `dom.replaceChildrenSafe` MUST become text nodes (`textContent` / `createTextNode`), never parsed HTML.
5. **Finite Bounds:** Numeric geometry, scroll offsets, selection deltas, progress bar bounds (`value`, `max`), virtual list and virtual grid dimensions (`itemHeight`, `itemWidth`, `minColumnWidth`, `gap`, `overscan`, `overscanRows`, `scrollToIndex`), config-form debounce delays (`debounceMs`), and workspace limits MUST be validated via `Number.isFinite()` before arithmetic or slicing.

### 2.2 Stylesheet Ownership, Token Compliance, and Extensibility (`STRAT-UIKIT-004`)

1. **Load Order and Prefix Ownership:** `frontend/index.html` MUST load `stratomicon-ui/stratomicon-ui.css` directly after the ordered Theme Host stylesheets (`styles/*.css`). All library selectors MUST carry the `.skit-*` prefix (`body.skit-is-dragging` for active drag cursor lock; `html[data-motion="reduce"] .skit-*` for host reduced-motion overrides).
2. **Tier 2 Token Exclusivity (`STRAT-UI-003`, `STRAT-UI-005`):** `stratomicon-ui.css` MUST NOT declare literal hex (`#...`), `rgb()`, or `hsl()` UI colors, MUST NOT redefine Tier 2 tokens on `:root` or `html`, and MUST NOT use `!important`. The sole permitted literal `rgba(...)` value is the neutral modal backdrop scrim (`rgba(0, 0, 0, 0.56)`) per `STRAT-UI-009`.
3. **Stacking Tier Compliance (`STRAT-UI-009`):** All `.skit-*` floating elements (`.skit-popover`, `.skit-modal-backdrop`, `.skit-drag-ghost`) MUST stay at or below `z-index: 1200` (`UI_Z_INDEX.extensionOverlay`, Tier 2) so local plugin overlays and drag ghosts never obscure Host Settings/Vault modals (`1220`), Host confirmation dialogs (`1240`), Host context menus (`1300`), or Host-delegated `shell.show*` overlays (`1320`/`1350`).
4. **Geometry, Iconography, States, and Motion (`STRAT-UI-008`, `011`, `012`, `013`, `014`):**
   - Radii MUST follow `STRAT-UI-008`: `4px` (`.skit-kbd`, `.skit-chip`, `.skit-drag-ghost-mode`), `calc(var(--radius-sm) - 2px)` (`.skit-tabs-segmented .skit-tab`), `var(--radius-sm)` (controls, inputs, banners, drag ghost, list rows, `.skit-tabs-segmented`, top corners of `.skit-tab`), `calc(var(--radius) - 1px)` (`.skit-framed-inner`), `var(--radius)` (dialogs, popovers, cards, `.skit-framed`), and `999px`/`50%` (badges, toggle switch, `.skit-tab-badge`, `.skit-progress-track`, `.skit-progress-fill`).
   - Dialog width modifiers MUST match `STRAT-UI-013`: `.skit-dialog-sm` (`max-width: 400px`), `.skit-dialog-md` (`max-width: 560px`), and `.skit-dialog-lg` (`max-width: 760px`).
   - `.skit-icon` MUST match `STRAT-UI-012`: `16px x 16px`, `stroke: currentColor`, `stroke-width: 1.8`, `stroke-linecap: round`, `stroke-linejoin: round`, `fill: none`, with `.skit-icon-sm` (`14px`) and `.skit-icon-xs` (`13px`).
   - New component selectors MUST follow Tier 2 tokens and layout containment:
     - **Tabs & Segmented Controls:** `.skit-tabs` (`border-bottom: 1px solid var(--border-subtle)`, horizontal overflow scroll), `.skit-tab` (`--text-muted` resting, `--text` / `--surface-hover` on `:hover:not(:disabled)`, `--accent` text + `2px` bottom border when `[aria-selected="true"]`, `outline: 2px solid var(--accent)` on `:focus-visible`, `opacity: 0.42` when `:disabled`), `.skit-tab-badge` (`999px` pill with `font-variant-numeric: tabular-nums`, `--surface-alt` / `--text-muted` resting and `--accent-soft` / `--accent` when active), and `.skit-tabs-segmented` (`--chrome-bg` track + `--border` border, `--surface` / `--border` / `--text` active segment).
     - **Progress Bars:** `.skit-progress`, `.skit-progress-header`, `.skit-progress-label`, `.skit-progress-track` (`6px` height, `--border-subtle` border, `--surface-alt` background, `999px` radius), `.skit-progress-fill` (`--accent` default, `.skit-progress-success` -> `--success`, `.skit-progress-warn` -> `--warn`, `.skit-progress-danger` -> `--danger`), and `.skit-progress-indeterminate` (`@keyframes skit-progress-indeterminate` horizontal sweep).
     - **Virtual Lists & Virtual Grids:** `.skit-virtual-list` / `.skit-virtual-grid` (`position: relative; overflow-y: auto; contain: layout paint`), `.skit-virtual-list-spacer` / `.skit-virtual-grid-spacer`, `.skit-virtual-list-items` / `.skit-virtual-grid-items` (`position: absolute; top: 0; left: 0; right: 0; will-change: transform`, with `display: grid; align-content: start` on `.skit-virtual-grid-items`), and `.skit-virtual-list-empty` / `.skit-virtual-grid-empty`.
     - **Compact & Data Display Controls:** `.skit-input-sm`, `.skit-select-sm`, `.skit-search-input` / `.skit-search-input-sm`, `.skit-toolbar-compact`, and `.skit-empty-state-compact` implement the `28px` compact toolbar baseline (`STRAT-UI-017`); `.skit-kv-list` / `.skit-kv-list-compact`, `.skit-chip-list` / `.skit-chip-remove`, and `.skit-status-pill` / `.skit-status-pill-dot` implement the canonical drawer/inspector widgets (`STRAT-UI-018`) strictly with Tier 2 tokens and Forced-Colors-safe focus rings.
     - **Config Forms:** `.skit-config-form`, `.skit-config-form-fields`, `.skit-config-form-field-row`, `.skit-config-form-field-header`, `.skit-config-form-field-reset`, `.skit-config-form-actions` (`border-top: 1px solid var(--border-subtle)`), and `.skit-config-form-empty` (`color: var(--text-muted)`).
   - **Reduced-Motion Parity (`@media` and `html[data-motion="reduce"]`):** Interactive controls MUST guard hover states with `:not(:disabled)`, show visible `:focus-visible` or focus halos using `var(--accent)` / `var(--accent-soft)`, use `var(--danger)` / `var(--danger-soft)` for `.skit-input-invalid`, use `filter: brightness(1.08)` on solid accent/danger hovers, and disable all transitions and indeterminate animations under BOTH `@media (prefers-reduced-motion: reduce)` AND explicit user preference `html[data-motion="reduce"]` (covering `.skit-btn`, `.skit-icon-btn`, `.skit-input`, `.skit-select`, `.skit-textarea`, `.skit-toggle`, `.skit-toggle-thumb`, `.skit-card`, `.skit-list-row`, `.skit-tab`, `.skit-progress-fill`, and freezing `.skit-progress-indeterminate` at `animation: none; width: 40%; transform: none`). Because external sandbox iframes synchronize `data-motion` onto their iframe `documentElement`, these rules apply uniformly across Core and External plugins.
5. **Non-Destructive Plugin Extension Contract:** Every `components.create*` builder MUST compose caller-supplied `className` tokens alongside `.skit-*` base classes via `dom.composeClasses` rather than replacing base classes. Plugins extend elements by combining `.skit-*` base classes with `<plugin_id>-*` classes generated by `theme.createStyleScope("<plugin_id>")` and Tier 2 CSS custom properties.

## 3. Normative Namespace Contracts

### 3.1 Safe DOM and Geometry (`context.ui.dom`, `STRAT-UIKIT-005`)

`context.ui.dom` exports:

- `SVG_NAMESPACE` (`"http://www.w3.org/2000/svg"`).
- `appendChildren(documentObject, parent, children)`: Flattens nested arrays and non-string iterables (bounded by `MAX_CHILD_DEPTH = 16` with cycle protection) and batches nodes and text strings via `DocumentFragment` when appending multiple items.
- `clampNumber(value, minimum, maximum)`: Clamps finite values safely (guarding non-finite bounds or inverted bounds).
- `composeClasses(...inputs)`: Flattens string and array inputs, trims, and deduplicates space-separated CSS tokens in insertion order.
- `createElement(documentObject, tagName, options?)`: Creates safe HTML elements with optional `className`, `type`, `textContent`, `value`, `placeholder`, `title`, `hidden`, `disabled`, filtered `attrs`, and text-safe `children`.
- `createKbdBadge(documentObject, keyLabel)`: Builds `<kbd class="skit-kbd">`.
- `createSvgIcon(documentObject, shapes, options?)`: Builds an allowlisted monochrome inline `<svg class="skit-icon ...">` supporting `size` (`"md" | "sm" | "xs"`), `className`, `viewBox`, `fill`, and `strokeWidth`.
- `isEditableTarget(target)`: Returns `true` for `INPUT`, `SELECT`, `TEXTAREA`, `isContentEditable === true`, or direct text children whose `parentElement.isContentEditable === true`.
- `readBoundingRect(element)`: Returns finite `{ bottom, height, left, right, top, width }` or `null`.
- `replaceChildrenSafe(documentObject, parent, children)`: Atomically replaces children with safe nodes and text nodes.
- `createDisposableScope(parentSignal?)`: Creates a leak-safe resource scope (`add`, `on`, `timeout`, `debounce`, `guardAsync`, `isAlive`, `signal`, `dispose`) bound to an optional parent `AbortSignal`.
- `observeTileVisibility(target, options?)`: Observes `stratomicon:tile-visibility` events on a Tile Window surface with a default `15_000 ms` grace timer for `onTrim` and `onRestore` callbacks (works identically in Core windows and bridged external sandbox iframes).
- `defineNomElement(tagName, spec, globalObject?)`: Idempotently defines a Custom Element for `.nom` `block_handler`, `entity_handler`, or `file_handler` surfaces with managed `WeakMap` state, `AbortSignal` teardown, `chrome: "framed" | "default"` (automatically calling `onRegisterCardChrome("default")` whenever `context.nom.mode === "edit"` and `"framed"` at rest) and `commitMode` registration, and `setPluginContext`/`updateNomContext` dispatch.
- `patchNomBlockFields(block, fieldUpdates)`: Losslessly patches direct fields on a `NomBlock` AST while preserving unknown `NOM-EXT-001` fields, existing order, and `children` sub-blocks.
- `formatByteSize(rawBytes)`: Formats non-negative byte counts into concise binary units (`B`..`TB`).
- `splitVaultPath(rawRelativePath)`: Splits a normalized vault-relative path into `{ directory, extension, fileName, stem }`.

### 3.2 Theme Tokens, Stacking Tiers, and Style Scoping (`context.ui.theme`, `STRAT-UIKIT-006`)

`context.ui.theme` exports:

- `UI_TOKENS`: Frozen map of all 30 `STRAT-UI` Tier 2 CSS custom property names (`accent`, `accentSoft`, `backdrop`, `bg`, `border`, `borderSubtle`, `chromeBg`, `danger`, `dangerSoft`, `fontMono`, `fontSans`, `onAccent`, `onDanger`, `radius`, `radiusSm`, `scrim`, `selectChevron`, `shadowPopover`, `success`, `successSoft`, `surface`, `surfaceAlt`, `surfaceHover`, `template`, `templateSoft`, `text`, `textMuted`, `warn`, `warnSoft`, `workspaceBg`), synced with `UI_THEME_PALETTES` (including Light `--danger: #b42c2c` per `STRAT-UI-005`).
- `UI_Z_INDEX`: Frozen stacking tier constants (`local: 1`, `workspace: 20`, `extensionOverlay: 1200`, `hostModal: 1220`, `priorityTop: 1300`).
- `createStyleScope(prefix)`: Normalizes (`trim().toLowerCase()`) and validates `prefix` against `[a-z][a-z0-9-]{0,31}` (throwing `RangeError` otherwise) and returns a frozen `{ prefix, className(...parts), extend(element, ...parts), varName(suffix) }` helper so plugins safely attach `<plugin_id>-*` classes and `--<plugin_id>-*` Tier 3 CSS custom properties without overwriting `.skit-*` classes or colliding with Tier 2 tokens. `className` and `extend` lowercase and deduplicate parts matching `[a-z0-9][a-z0-9_-]{0,63}` (silently skipping invalid parts); `varName(suffix)` enforces `[a-z0-9][a-z0-9_-]{0,63}` (throwing `RangeError` otherwise).
- `getActiveTheme(documentObject)`: Returns `"light"` when `documentElement.getAttribute("data-theme") === "light"`, else `"dark"`.
- `readToken(documentObject, tokenKeyOrVar, globalObject?)`: Reads one allowlisted Tier 2 computed token value (returning `""` for unlisted names or missing `getComputedStyle`).
- `readThemeSnapshot(documentObject, globalObject?)`: Performs one batched `getComputedStyle(documentElement)` read and returns a deeply frozen `{ theme, tokens }` snapshot for `<canvas>`, SVG, and `ShadowRoot` renderers syncing on `theme:changed`.
- `tokenVar(tokenKeyOrVar)`: Returns `"var(--<token>)"` for an allowlisted Tier 2 token key or variable name (throwing `RangeError` otherwise).

### 3.3 Composable UI Components (`context.ui.components`, `STRAT-UIKIT-007`)

`context.ui.components` exports 25 composable safe-DOM builders implementing `STRAT-UI-013`, `STRAT-UI-014`, `STRAT-UI-017`, `STRAT-UI-018`, and `STRAT-UI-019` from a single canonical source (`frontend/stratomicon-ui/`) across Host Views (`frontend/views/`), Core plugins, and external sandboxed iframes (`frontend/plugin-host/sandbox_kit_entry.js` + `sandbox_ui_adapter.js`). Every interactive builder accepts optional `signal?: AbortSignal` for automatic listener disposal (ignoring `null`/`undefined` safely without throwing) and `className` / `attrs` for customization:

| Builder | Root / Return Handle | Purpose & Key Options |
| :--- | :--- | :--- |
| `createBadge` | `HTMLElement` | Capsule pill (`.skit-badge`) or `4px` monospace micro chip (`mono: true`, `.skit-chip`) with semantic `tone` (`neutral`, `accent`, `success`, `warn`, `danger`, `template`) and optional `tabular: true`. |
| `createBanner` | `HTMLElement` | Paired Ink/Tint alert/status notice (`.skit-banner`, `role="alert"` for `danger`, `role="status"` otherwise) with `tone` (`info`, `success`, `warn`, `danger`), `title`, `message`, `children`, and `actions`. |
| `createButton` | `HTMLButtonElement` | Themed action button (`.skit-btn`, `type="button"`) with `variant` (`default`, `primary`, `solid`, `danger`, `danger-solid`, `ghost`, `ghost-danger`), `size` (`md`, `xs`), optional `icon`, `label`, `pressed`, `ariaLabel`, `disabled`, `onClick`, `signal`. |
| `createCard` | `HTMLElement` | Flat `Plane 2` contained card (`.skit-card`) with `padding` (`md`, `sm`, `none`), `interactive`, `selected`, and `header` / `children` / `footer` slots. |
| `createChipList` | `{ root, setItems }` | Interactive or read-only `role="list"` chip collection (`.skit-chip-list`) supporting `items: UiChipItem[]` (`{ id, label, tone?, active?, count?, removable?, removeLabel?, title? }`), `maxVisible` (`+N` overflow indicator), `emptyLabel`, `ariaLabel`, `onSelect(id, item, event)` (`Enter`/`Space` and click), `onRemove(id, item, event)` (`.skit-chip-remove` button), and `signal`. |
| `createConfigForm` | `{ dispose, getValues, isValid, resetToDefaults, root, setValues, validate }` | Schema-driven configuration form (`.skit-config-form`) projecting a `STRAT-RULESET` `BlockRule` (direct via `blockRule` or resolved via `directive` inside `activeSchema`) into typed `.skit-*` controls across all 13 `STRAT-RULESET 0.5.0` primitive types with live client-side validation, inline `.skit-field-error` messages, schema defaults, optional per-field/form reset buttons (`showResetButton`), optional `debounceMs`, and optional `bindSettings` (`getAll`/`get`, `set`/`setBatch`, `watch`, automatic scope badge) integration. |
| `createEmptyState` | `HTMLElement` | Centered empty-state view (`.skit-empty-state`) with optional `compact: true` (`.skit-empty-state-compact` for drawers and narrow panes), `icon`, `title`, `description`, and `actions`. |
| `createField` | `{ errorNode, labelNode, root, setError }` | Labeled control wrapper (`.skit-field`) binding `<label for>` to `control.id` (or `options.id`), with optional `hint` and `setError(message)` toggling `.skit-input-invalid` on `control`. |
| `createFramedCard` | `{ actionsNode, bodyNode, chipNode, footerNode, headerNode, root, setChip, setFooter }` | `STRAT-UI-014` Archetype 5 Canonical Framed Card (`--surface` `32px` header, `11px` mono chip, right actions, `--surface-alt` body, optional `--surface` footer). Setting `embeddedInBlockCard: true` emits `.skit-framed-embedded` (zero outer border) for `.nom` block handlers invoking `nom.onRegisterCardChrome("framed")`. |
| `createIconButton` | `HTMLButtonElement` | Square monochrome icon button (`.skit-icon-btn`, `30px` or `26px` `size: "sm"`, optional `activeTab`, `pressed`, `ariaLabel`, `icon`, `onClick`, `signal`). |
| `createInput` | `HTMLInputElement` | Single-line input (`.skit-input`) allowlisting `type` in `text`, `search`, `number`, `url`, `email`, `password` (default `text`), optional `size: "md" \| "sm"` (`.skit-input-sm` `28px` compact baseline), `mono`, `invalid`, `readOnly`, `onInput`, `onChange`, `signal`. |
| `createKeyValueList` | `{ root, setItems }` | Semantic `<dl class="skit-kv-list">` metadata list supporting `compact: true` (`.skit-kv-list-compact`), `items: UiKeyValueItem[]` (`{ label, value, tone?, mono?, tabular?, title?, onCopy?, copyValue?, copyLabel? }`), and `signal`. |
| `createListRow` | `HTMLElement` | Selectable `role="option"` row (`.skit-list-row`) with `leading`, `title`, `subtitle`, `trailing`, `selected` (`data-selected`), `cursor` (`data-cursor`), `disabled`, `onClick`, `signal`. |
| `createProgressBar` | `{ root, setLabel, setTone, setValue }` | Accessible determinate or indeterminate progress bar (`.skit-progress`, `role="progressbar"` track with `aria-valuemin="0"`, `aria-valuemax`, and determinate `aria-valuenow`). Supports `value?: number \| null` (`null`/`undefined`/non-finite renders `.skit-progress-indeterminate`), `max?: number` (default `100`, finite `> 0`), `tone?: "accent" \| "success" \| "warn" \| "danger"`, `label`, and `ariaLabel`. |
| `createSearchInput` | `{ clearButton, dispose, focus, getValue, input, root, setValue }` | Search input wrapper (`.skit-search-input`) with monochrome search icon, optional `size: "md" \| "sm"` (`.skit-search-input-sm` `28px` compact baseline), optional `debounceMs`, hidden-when-empty clear button (`clearLabel`), non-empty `Escape` clearing with propagation stop, `onInput`, `onChange`, `onClear`, and `dispose()` / `signal` cleanup. |
| `createSection` | `{ bodyNode, headerNode, root }` | Titled panel/settings section (`.skit-section`) with `title`, `description`, `actions`, and `children`. |
| `createSelect` | `HTMLSelectElement` | WebKitGTK-safe themed dropdown (`.skit-select`) built from safe `{ value, label, disabled? }[]` option entries with optional `size: "md" \| "sm"` (`.skit-select-sm` `28px` compact baseline), `onChange`, and `signal`. |
| `createStatusPill` | `{ root, setCount, setLabel, setTone }` | Live semantic status indicator (`.skit-status-pill`, `<button type="button">` when `onClick` is supplied or `<span>` otherwise) with tone dot (`neutral`, `accent`, `success`, `warn`, `danger`), `label`, optional finite tabular `count`, `ariaLabel`, `title`, and `signal`. |
| `createSurface` | `HTMLElement` | Polarity-aware neutral surface wrapper (`.skit-surface`) selecting `plane`: `"workspace"` (`--workspace-bg`, default), `"chrome"` (`--chrome-bg`), `"surface"` (`--surface`), or `"contained"` (`--surface-alt`). |
| `createTabs` | `{ dispose, getActiveId, root, setActiveId }` | Accessible `role="tablist"` strip (`.skit-tabs`) supporting `variant?: "tabs" \| "segmented"` (`.skit-tabs-segmented`), deduplicated `tabs: UiTabItem[]` (`{ id, label, icon?, badge?, disabled? }`), `activeId`, `ariaLabel`, `onChange(id)`, roving `tabindex` + `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation skipping disabled tabs, and `dispose()` / `signal` cleanup. |
| `createTextarea` | `HTMLTextAreaElement` | Multiline textarea (`.skit-textarea`) supporting `mono`, `ltrCode` (`direction: ltr; unicode-bidi: isolate; tab-size: 4;`), `invalid`, `rows`, `readOnly`, `onInput`, `signal`. |
| `createToggle` | `{ button, isChecked, root, setChecked, setDisabled }` | Accessible `role="switch"` toggle (`.skit-toggle`) synchronizing `disabled` and `aria-disabled="true"` with optional `label`, `description`, `checked`, `disabled`, `onChange`, and `signal`. |
| `createToolbar` | `HTMLElement` | `role="toolbar"` strip (`.skit-toolbar`) with optional `compact: true` (`.skit-toolbar-compact`) and `left`, `center`, and `right` child slot groups. |
| `createVirtualGrid` | `{ dispose, getGridMetrics, getVisibleRange, refresh, root, scrollToIndex, setItems, setLayout }` | Responsive windowed `role="grid"` virtual-scroll container (`.skit-virtual-grid`) computing column count dynamically from container width (`ResizeObserver` + fallback width) using `colWidth = minColumnWidth ?? itemWidth ?? 180` and `cols = max(1, floor((viewportWidth + gap) / (colWidth + gap)))`, supporting static or column-width-derived `itemHeight: number \| ((columnWidth: number) => number)`, error-isolated `onEvictItem(item, index, node)` cell teardown (on scroll-out, rebuild, empty transition, and `dispose()`), `onMetricsChange(metrics)`, non-destructive `setLayout({ gap?, itemHeight?, minColumnWidth?, overscanRows? })`, passive `"scroll"` coalescing via `requestAnimationFrame`, mounted cell DOM-node reuse across incremental scrolls, batched `DocumentFragment` full rebuilds, `scrollToIndex`, `setItems`, `emptyState`, and `dispose()` / `signal` teardown. |
| `createVirtualList` | `{ dispose, getVisibleRange, refresh, root, scrollToIndex, setItems }` | Windowed `role="list"` virtual-scroll container (`.skit-virtual-list`) rendering only visible `[startIndex..endIndex]` items plus `overscan` (default `4`) for fixed-height rows (`itemHeight`, default `32`, `>= 1`) via a single height spacer, `transform: translateY(...)`, `requestAnimationFrame` scroll coalescing, incremental row DOM-node reuse, batched `DocumentFragment` full rebuilds, passive `"scroll"` listener, optional `ResizeObserver`, optional `emptyState` (`Node \| string \| null`), `scrollToIndex(index, align?)` (`"start" \| "center" \| "end" \| "auto"`), `setItems(nextItems)`, and `dispose()` / `signal` teardown. |

Normative behavioral invariants for the stateful data and form builders:

1. **`createTabs(documentObject, options)`:**
   - MUST skip invalid or duplicate `tab.id` entries, bind `role="tab"`, `data-tab-id`, `aria-selected`, and roving `tabindex` (`"0"` on active enabled tab, `"-1"` otherwise), and set both `disabled` and `aria-disabled="true"` on disabled tabs.
   - Initial selection MUST choose `options.activeId` when present and enabled, otherwise fall back to the first enabled tab (or `null` when no enabled tabs exist).
   - Keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`) MUST wrap across enabled tabs only, skip disabled tabs, move focus to the activated tab button, and invoke `onChange(id)` once per actual selection change. Programmatic `setActiveId(id)` MUST update selection attributes without emitting `onChange`.
   - Calling `dispose()` or aborting `options.signal` MUST detach click, keydown, and abort listeners deterministically.
2. **`createProgressBar(documentObject, options)`:**
   - MUST clamp finite `value` into `[0, max]` (default `max = 100`; non-finite or `<= 0` `max` falls back to `100`), set `aria-valuenow` and `fill.style.width` to the percentage rounded to 2 decimals, and remove `.skit-progress-indeterminate`.
   - When `value` is `null`, `undefined`, or non-finite, MUST remove `aria-valuenow`, clear `fill.style.width`, and apply `.skit-progress-indeterminate`.
   - `setLabel(nextLabel)` MUST update `.skit-progress-label` via `textContent`, toggle `.skit-progress-header.hidden`, and synchronize `aria-label` on `.skit-progress-track` unless an explicit non-empty `options.ariaLabel` was supplied.
3. **`createVirtualList(documentObject, options)`:**
   - MUST copy caller arrays defensively (`[...items]`), compute `startIndex = max(0, min(total - 1, firstVisible - overscan))` and `endIndex = min(total - 1, max(firstVisible, lastVisible) + overscan)`, skip redundant DOM rebuilds when neither the visible range nor the item version changed, coalesce passive `"scroll"` updates via `requestAnimationFrame` (falling back synchronously when `requestAnimationFrame` is unavailable), reuse surviving mounted row DOM nodes across incremental scrolls, and batch full rebuilds (`setItems`, `refresh`, or first render) into one `DocumentFragment` written via `viewport.replaceChildren(fragment)`.
   - When `items.length === 0`, MUST skip layout reads on scroll, reset spacer height to `"0px"`, clear viewport children, and reveal optional `.skit-virtual-list-empty`.
   - `setItems(nextItems)` MUST clamp `root.scrollTop` when the dataset shrinks and re-render visible rows immediately; `scrollToIndex(index, align)` MUST clamp finite indices into `[0, items.length - 1]` and ignore non-finite inputs or disposed lists.
   - MUST register `"scroll"` with `{ passive: true }`, cancel pending animation frames, disconnect any attached `ResizeObserver`, abort listeners, clear cached nodes and item references, and empty viewport DOM on `dispose()` or `options.signal` abort.
4. **`createVirtualGrid(documentObject, options)`:**
   - MUST compute `colWidth = minColumnWidth ?? itemWidth ?? 180` (validated finite `>= 1`), `columnCount = max(1, floor((viewportWidth + gap) / (colWidth + gap)))`, `rowHeight = itemHeight + gap`, and `rowCount = ceil(items.length / columnCount)`, exposing live `{ columnCount, columnWidth, gap, itemHeight, rowCount, rowHeight }` via `getGridMetrics()`.
   - MUST render only visible rows `[startRow..endRow]` plus `overscanRows` (default `2`), coalesce passive `"scroll"` events via `requestAnimationFrame` (with synchronous fallback), reuse surviving mounted cell DOM nodes across incremental scrolls and column recalculations, and batch full rebuilds (`setItems`, `refresh`, or first render) via `DocumentFragment`.
   - MUST clamp `root.scrollTop` when `setItems` shrinks the dataset or resize increases column count, display optional inert `emptyState` when empty, skip scroll layout reads when empty, and cancel pending animation frames, disconnect `ResizeObserver`, abort listeners, and clear caches on `dispose()` or `options.signal` abort.
5. **`createConfigForm(documentObject, options)`:**
   - MUST resolve the target rule from `options.blockRule` or by matching `options.directive` inside `options.activeSchema.blockRules` (or `rulesets[].blockRules`), skip prototype keys (`__proto__`, `constructor`, `prototype`) using `Object.hasOwn`, and map every primary fixed arg `primitiveType` to its safe `.skit-*` control (`bool` -> `createToggle`, `enum` -> `createSelect`, `int`/`float` -> numeric `createInput`, and `string`/`ident`/`url`/`date`/`semver`/`utc_timestamp`/`entity_id`/`node_address`/`any_scalar` -> `createInput`).
   - MUST validate every user change client-side against schema primitive syntax, `intRange`, `floatRange`, `lengthRange`, and `enumValues`, displaying inline `.skit-field-error` on failure and NEVER emitting invalid values to `onChange` or `bindSettings.settings.set`.
   - When `bindSettings` is provided, MUST render the storage bucket scope badge (`.skit-config-form-scope-badge`: `"Synced with vault"`, `"This vault (local)"`, or `"This device"`), hydrate untouched fields from `settings.getAll(...)` / `settings.get(null, ...)` without overwriting dirty user edits, persist valid user changes via `settings.set(fieldName, value, writeOptions)` (and form resets via `settings.setBatch(...)`), subscribe via `settings.watch(listener, watchOptions)` when available without echo-firing `set`, and cancel debounce timers plus unsubscribe `settings.watch` deterministically on `dispose()` or `options.signal` abort.

Built-in host surfaces, including the zero-code declarative `.nom` view renderer (`frontend/declarative/*.js`), consume these exact safe-DOM components (`createBadge`, `createBanner`, `createButton`, `createCard`, `createEmptyState`, `createInput`, `createListRow`, `createToolbar`, and `dom.replaceChildrenSafe`) so declarative tables, lists, and boards inherit dark/light token fidelity and XSS guarantees without introducing any framework or duplicate primitives.

### 3.4 Overlays (`context.ui.overlays`, `STRAT-UIKIT-008`)

`context.ui.overlays.createOverlayService(options)` accepts `{ documentObject, globalObject?, shell? }`:

1. **Optional Shell Delegation:** `options.shell` is OPTIONAL so `.nom` handlers and file-handler Web Components without `context.shell` invoke the exact same API cleanly. When `shell.showConfirm`, `shell.showPrompt`, `shell.showDialog`, or `shell.showPopover` is present, the service delegates to the App Shell (inheriting active-owner guards and Tier 4 stacking); otherwise it renders `STRAT-UI`-compliant safe-DOM local fallback overlays in Tier 2 (`z-index: 1200`).
2. **Methods:** `choose(spec)`, `confirm(spec)`, `prompt(spec)`, `showCustomModal(spec)`, `showShortcutsModal(title, sections)`, `showPopover(spec)`, `closePopover()`, `closeAll()`, `isModalOpen()`, `isPopoverOpen()`, and `dispose()`.
3. **Normative Contracts:**
   - `choose(spec)` reads `UiOverlayChoiceOption.defaultFocus` to set initial focus, supports `ArrowLeft`/`ArrowRight` button cycling and optional `applyToAllLabel`, and resolves strictly to `{ actionId: string, applyToAll: boolean } | null`.
   - Dialog widths MUST normalize strictly to `"sm" | "md" | "lg"` (default `"md"`).
   - Popovers MUST default `placement` to `"bottom"` and `align` to `"start"` (matching `frontend/shell/overlays.js`), clamp within viewport margins (`POPOVER_GAP_PX = 6`, `POPOVER_MARGIN_PX = 8`, fallback dimensions `220px x 210px` when layout rects are unavailable), guard missing/invalid `spec.mount`, and support synchronous close inside `mount`.
   - Stacked local modals MUST handle `Escape` top-most first using `stopImmediatePropagation()`, and an open local popover layered above a local modal MUST dismiss on `Escape` before closing any underlying modal.
   - `dispose()` MUST close active local overlays, run mount/body cleanups, abort internal listeners, and settle pending local promises (`null` / `false`); subsequent opens MUST return inert handles or settled promises.

### 3.5 Selection, Pointer Drag, and Shortcuts (`STRAT-UIKIT-009`)

1. **Selection (`context.ui.selection`):** Pure state machine (`createSelectionState`, `selectSingle`, `toggleItem`, `selectRange`, `selectAll`, `clearSelection`, `getSelectedIds`, `moveCursor`, `reconcileSelection`, `computeNormalizedRect`, `selectByMarqueeRect`) operating on opaque string IDs with no DOM dependency.
2. **Pointer Drag (`context.ui.pointerDrag.createPointerDragController`):**
   - Domain-agnostic pointer-capture drag controller deferring `setPointerCapture` until movement crosses `6px`, offsetting the floating ghost by `(14px, 12px)`, batching layout reads before DOM/transform writes, suppressing accidental post-drag clicks (`250ms`), applying and reliably clearing `body.skit-is-dragging` on drop, cancel, or `dispose()`, cancelling on `Escape`, window `blur`, or matching-`pointerId` `pointercancel`, and registering `pointermove` with `{ passive: true }`.
   - Copy mode (`enableCopyMode`) MUST default to `false` so reorder-only drags never toggle copy state on `Control` and omit the mode badge unless `showModeBadge: true` or `resolveDropTarget` provides a `label`. When `enableCopyMode: true`, `Control` toggles `"copy"` vs `"move"` live, applying `.skit-drag-ghost-copy` and configurable `modeLabels`.
   - `beginDrag` accepts an optional arbitrary `sourceZone?: string | null` (not restricted to `"left" | "right"`).
   - `resolveDropTarget` receives a defensive copy of `items` (`[...session.items]`) and supports both vertical (`scrollTop`) and horizontal (`scrollLeft`) edge auto-scrolling (`40px` edge zone, `14px` step).
3. **Shortcuts (`context.ui.shortcuts`):**
   - `createShortcutManager({ bindings, guardOverlays?, ignoreWhenHidden?, isActive?, isSuspended?, shell? })` defaults `isActive` to `() => true`, `isSuspended` to `() => false`, `ignoreWhenHidden` to `true` (skipping when the target/attached `document.visibilityState === "hidden"`), and `guardOverlays` to `true` whenever `shell` is supplied (automatically bound to `context.shell` inside sandboxed external iframes so open host modals and context menus suspend plugin shortcuts without manual checks). It buckets bindings in `O(1)` by normalized key, ignores IME composition (`isComposing`, `"Process"`) and already-prevented events, guards editable targets unless `allowInInput: true`, and supports layout-shifted non-letter punctuation (`+`, `/`, `?`) both with and without `Ctrl`/`Alt` modifiers whenever `shift` is not explicitly required.
   - `buildShortcutSections(bindings)` and `manager.getSections()` derive grouped `UiOverlayShortcutSection[]` directly from bindings declaring `section` and `description` (plus optional `note`), feeding `overlays.showShortcutsModal` without duplicating shortcut tables; `formatShortcutKey(keyName)` maps canonical DOM key identifiers to compact keycap labels (`"ArrowLeft"` -> `"←"`, `"Enter"` -> `"↵"`, `"plus"` -> `"+"`).

### 3.6 Reserved Rule Identifier (`STRAT-UIKIT-010`)

`STRAT-UIKIT-010` previously described an internal in-window tabbed/split workspace helper (`context.ui.splitWorkspace`). Because Stratomicon's Tile App Shell uses multi-window BSP tiling (`1` active view + Back/Forward history per tiled window) instead of nested internal document tabs, `splitWorkspace` is removed from `STRATOMICON_UI`, leaving seven frozen namespaces (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `theme`). The `STRAT-UIKIT-010` identifier remains retired to preserve rule-ID immutability.

## 4. Backward Compatibility and Migration Notes (`0.1.0` to `0.10.0`)

`STRAT-UIKIT 0.10.0` is a **purely additive** revision over `STRAT-UIKIT 0.1.0`:

1. **Zero Breaking Changes:** All 7 frozen namespaces (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `theme`), all original `context.ui.components` builders (expanded additively to 25 builders with `createSearchInput`, `createKeyValueList`, `createChipList`, and `createStatusPill`, plus `size: "sm"` and `compact: true` options), all 30 Tier 2 `UI_TOKENS` (adding `backdrop` and `scrim`), all `UI_Z_INDEX` constants, and all existing `.skit-*` CSS classes retain backward-compatible signatures, semantics, and security invariants.
2. **Runtime Version Compatibility:** `STRATOMICON_UI_VERSION` (`context.ui.version`) remains `"1.0.0"` for additive runtime compatibility. Plugins targeting mixed host versions MAY feature-detect new builders (`typeof context.ui.components.createVirtualList === "function"`) before invoking them.
3. **Adopting New Builders and Reduced Motion:**
   - Pass `context.signal` (or invoke `handle.dispose()` during teardown) when constructing `createConfigForm`, `createTabs`, `createVirtualGrid`, or `createVirtualList` so listeners, debounce timers, config watchers, animation frames, and `ResizeObserver` handles release cleanly on plugin unload.
   - Rely on `.skit-*` classes and Tier 2 CSS tokens instead of writing bespoke reduced-motion media queries; host `html[data-motion="reduce"]` rules now mirror `@media (prefers-reduced-motion: reduce)` across both Core plugins and sandboxed external iframes.
4. **Host Module Reference Updates *(Informative)*:** Frontend host source references moved from legacy flat paths to layered subdirectories without changing any plugin-facing `context.ui` contract:
   - `frontend/shell_plugins.js` -> `frontend/shell/plugins.js`
   - `frontend/shell_overlays.js` -> `frontend/shell/overlays.js`
   - `frontend/plugin_sandbox_bootstrap.js` -> `frontend/plugin-host/sandbox_bootstrap.js`
   - `frontend/nom_plugin_views.js` -> `frontend/plugin-host/nom_views.js`
   - `frontend/file_views.js` -> `frontend/plugin-host/file_views.js`
   - `frontend/declarative_view_*.js` -> `frontend/declarative/*.js`

## Appendix A: Normative Rule ID Index (`STRAT-UIKIT-TRACE-001`)

| Rule ID | Section | Summary |
| :--- | :--- | :--- |
| `STRAT-UIKIT-001` | [1.2](#12-normative-conventions-and-dependencies-strat-uikit-001) | Normative keywords, companion dependencies, and Rule ID immutability. |
| `STRAT-UIKIT-002` | [1.3](#13-frozen-namespace-injection-and-module-isolation-strat-uikit-002) | Subtree isolation, deep immutability, universal `context.ui` injection (7 namespaces), version, and `types/frontend/stratomicon_ui.d.ts` parity. |
| `STRAT-UIKIT-003` | [2.1](#21-safe-dom-construction-and-prototype-hardening-strat-uikit-003) | Forbidden sinks, blocked tags, attribute trimming/filtering, SVG shape allowlist, text-safe children, and finite bounds. |
| `STRAT-UIKIT-004` | [2.2](#22-stylesheet-ownership-token-compliance-and-extensibility-strat-uikit-004) | `.skit-*` stylesheet load order, Tier 2 token exclusivity, `<= 1200` z-index ceiling, `STRAT-UI` metrics, `html[data-motion="reduce"]` parity, and non-destructive extension. |
| `STRAT-UIKIT-005` | [3.1](#31-safe-dom-and-geometry-contextuidom-strat-uikit-005) | Safe DOM construction, class composition, SVG icons, keycaps, editable-target checks, and geometry helpers. |
| `STRAT-UIKIT-006` | [3.2](#32-theme-tokens-stacking-tiers-and-style-scoping-contextuitheme-strat-uikit-006) | Frozen `UI_TOKENS` (30 tokens including `backdrop` and `scrim`) / `UI_Z_INDEX`, validated `createStyleScope`, active polarity, and batched computed token snapshots. |
| `STRAT-UIKIT-007` | [3.3](#33-composable-ui-components-contextuicomponents-strat-uikit-007) | 25 composable safe-DOM component builders including `AbortSignal` teardown, compact options (`size: "sm"`, `compact: true`), `createSearchInput`, `createKeyValueList`, `createChipList`, `createStatusPill`, `createFramedCard`, `createConfigForm`, `createTabs`, `createProgressBar`, `createVirtualGrid`, and `createVirtualList`. |
| `STRAT-UIKIT-008` | [3.4](#34-overlays-contextuioverlays-strat-uikit-008) | Optional-shell overlay controller, `{ actionId, applyToAll }` choices, `"bottom"` popover default, width allowlist, and disposal. |
| `STRAT-UIKIT-009` | [3.5](#35-selection-pointer-drag-and-shortcuts-strat-uikit-009) | Selection engine, generalized pointer drag (opt-in copy mode, 2D auto-scroll), and layout-safe shortcuts with section export. |
| `STRAT-UIKIT-010` | [3.6](#36-reserved-rule-identifier-strat-uikit-010) | Retired identifier (removed `splitWorkspace` in favor of Tile Shell multi-window tiling). |
| `STRAT-UIKIT-TRACE-001` | [Appendix A](#appendix-a-normative-rule-id-index-strat-uikit-trace-001) | Normative Rule ID Index. |
