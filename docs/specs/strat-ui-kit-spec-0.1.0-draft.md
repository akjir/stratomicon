# Stratomicon UI Kit Specification (Working Draft)

**Version:** 0.1.0-draft
**Status:** Working Draft (companion library specification to [UI Framework 0.2.0-draft](strat-ui-framework-spec-0.2.0-draft.md) and [UI Design Language 0.1.0-draft](strat-ui-design-spec-0.1.0-draft.md))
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
  - [3.6 Domain-Agnostic Tabbed & Split Workspace State (`context.ui.splitWorkspace`, `STRAT-UIKIT-010`)](#36-domain-agnostic-tabbed--split-workspace-state-contextuisplitworkspace-strat-uikit-010)
- [Appendix A: Normative Rule ID Index (`STRAT-UIKIT-TRACE-001`)](#appendix-a-normative-rule-id-index-strat-uikit-trace-001)

## 1. Scope, Principles, and Conformance

`STRAT-UIKIT` governs the runtime API, security boundaries, extensibility guarantees, and `.skit-*` stylesheet contract of `frontend/stratomicon-ui/`. Window slot topology and plugin sandboxing remain governed by [UI Framework 0.2.0-draft](strat-ui-framework-spec-0.2.0-draft.md), and visual tokens, contrast, radii, z-index tiers, and block card archetypes remain governed by [UI Design Language 0.1.0-draft](strat-ui-design-spec-0.1.0-draft.md).

For copy-paste walkthroughs and plugin extension recipes, see [`docs/guides/ui-kit.md`](../guides/ui-kit.md).

### 1.1 Design Principles

1. **Zero Boilerplate, Zero Lock-In:** Every builder returns standard DOM elements (`HTMLElement` / `SVGElement` or thin handles exposing `root`) styled with `.skit-*` base classes so plugins render Stratomicon-native interfaces immediately while remaining free to append custom classes, children, behaviors, or bespoke Web Components.
2. **Look-and-Feel Preservation:** Every `.skit-*` selector consumes `STRAT-UI` Tier 2 CSS custom properties exclusively so Dark and Light polarity switches apply automatically without per-plugin theme plumbing.
3. **Domain-Agnostic Primitives:** No module in `frontend/stratomicon-ui/` may encode file-manager, document-editor, or concrete `.nom` entity assumptions. Plugin-specific state lives in caller-supplied hooks and opaque payloads.
4. **Fail-Closed Security and Deterministic Teardown:** HTML string sinks, inline event attributes, unsafe URL attributes, inline `style` attributes, prototype keys, and mutable global state are forbidden. Stateful controllers support `AbortSignal` or `dispose()` cleanup.
5. **Single Host-Loaded Package:** Plugins never bundle or vendor copies of `stratomicon-ui`. The App Shell links `frontend/stratomicon-ui/stratomicon-ui.css` directly after the ordered Theme Host stylesheets (`frontend/styles/*.css`) and injects one deeply frozen `STRATOMICON_UI` object into every plugin context.

### 1.2 Normative Conventions and Dependencies (`STRAT-UIKIT-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec-1.0.0.md#12-normative-conventions-and-rule-identifiers-nom-meta-001).

This specification depends normatively on:

- **[UI Framework 0.2.0-draft](strat-ui-framework-spec-0.2.0-draft.md):** Fractal Tile App Shell plugin context injection (`ShellPluginContext`, `WindowMountContext`, `NomPluginContext`, `PluginFileHostContext`), `WindowShellApi`, `ShellOverlayController`, and CSS ownership boundaries.
- **[UI Design Language 0.1.0-draft](strat-ui-design-spec-0.1.0-draft.md):** `STRAT-UI-003` through `STRAT-UI-016` (Tier 2 tokens, surface planes, WCAG AA contrast, typography, concentric radii, z-index tiers, deterministic states, utilitarian motion, `24x24` `1.8`-stroke iconography, shared primitives, and Archetype 5 Canonical Framed Block Card).
- **[STRAT-PLUGIN 0.4.0-draft](strat-plugin-spec-0.4.0-draft.md):** `<plugin_id>` syntax (`[a-z][a-z0-9-]{0,31}`), plugin stylesheet isolation, and handler lifecycle teardown.

Rule IDs (`STRAT-UIKIT-*`) are immutable once assigned and indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-uikit-trace-001).

### 1.3 Frozen Namespace Injection and Module Isolation (`STRAT-UIKIT-002`)

1. **Strict Subtree Isolation:** Every module under `frontend/stratomicon-ui/` MUST import ONLY sibling modules inside `frontend/stratomicon-ui/` with zero circular ES-module imports, zero direct Tauri IPC calls, zero `fetch()` calls, and zero imports from `frontend/shell_*.js`, `frontend/transport*.js`, or `plugins/`.
2. **Deep Immutability:** `STRATOMICON_UI` (`createStratomiconUiApi()`) MUST be frozen (`Object.freeze`) at the top level and across every sub-namespace (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `splitWorkspace`, `theme`), plus static token/tier tables (`UI_TOKENS`, `UI_Z_INDEX`), preventing cross-plugin prototype or property tampering.
3. **Universal Context Delivery:** The App Shell MUST attach the frozen `STRATOMICON_UI` API as `context.ui` across:
   - `ShellPluginContext` (`frontend/shell_plugins.js`, direct frozen host instance for Core plugins),
   - Sandboxed external `<iframe>` plugin contexts (`frontend/plugin_sandbox_bootstrap.js`, receiving host-injected `stratomicon-ui.css` plus frozen sandbox-local `components`, `dom`, `overlays` [delegating confirm/prompt to host RPC], `selection`, `shortcuts`, and `theme` namespaces over `plugin-bridge/1`),
   - `NomPluginContext` (`frontend/nom_plugin_views.js`), and
   - `PluginFileHostContext` (`frontend/file_views.js`).
4. **Runtime Version:** `context.ui.version` (`STRATOMICON_UI_VERSION`) MUST report a SemVer string (`"1.0.0"`).
5. **Static Contract Parity:** Every exported symbol, option shape, and return payload MUST match ambient `Ui*` and `StratomiconUi*` declarations in `frontend/types/stratomicon_ui.d.ts` (loaded via `frontend/types/*.d.ts` in `jsconfig.json`) with zero `tsc --noEmit -p jsconfig.json` errors and zero global name collisions with Core plugin typedefs.

## 2. Security, DOM Safety, and Visual Conformance

### 2.1 Safe DOM Construction and Prototype Hardening (`STRAT-UIKIT-003`)

1. **Forbidden Sinks:** Modules in `frontend/stratomicon-ui/` MUST NOT use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `document.writeln`, `iframe.srcdoc`, `Range.createContextualFragment`, `eval`, `new Function`, string timers, or `console.log`/`console.info`.
2. **Attribute Filtering:** `dom.createElement`, `dom.createSvgIcon`, and all `components.create*` builders MUST copy only own string attributes (`Object.hasOwn` and `typeof value === "string"`), trim attribute keys before calling `setAttribute`, and silently drop any attribute whose trimmed lowercase name:
   - is empty or contains whitespace,
   - begins with `"on"` (inline event handlers),
   - equals `"action"`, `"formaction"`, `"href"`, `"ping"`, `"poster"`, `"src"`, `"srcdoc"`, `"style"`, or `"xlink:href"`, or
   - equals `"__proto__"`, `"constructor"`, or `"prototype"`.
3. **SVG Shape Allowlist:** `dom.createSvgIcon` MUST emit only elements drawn from `circle`, `ellipse`, `g`, `line`, `path`, `polygon`, `polyline`, and `rect` via `createElementNS("http://www.w3.org/2000/svg", tag)` (falling back to `createElement` in minimal DOM mocks). Active or external tags (`script`, `foreignObject`, `use`, `image`, `animate`, `iframe`) MUST be dropped.
4. **Text-Safe Child Composition:** String values passed via `children`, `label`, `title`, `message`, `body`, `footer`, or `dom.appendChildren` / `dom.replaceChildrenSafe` MUST become text nodes (`textContent` / `createTextNode`), never parsed HTML.
5. **Finite Bounds:** Numeric geometry, scroll offsets, selection deltas, and workspace limits MUST be validated via `Number.isFinite()` before arithmetic or slicing.

### 2.2 Stylesheet Ownership, Token Compliance, and Extensibility (`STRAT-UIKIT-004`)

1. **Load Order and Prefix Ownership:** `frontend/index.html` MUST load `stratomicon-ui/stratomicon-ui.css` directly after the ordered Theme Host stylesheets (`styles/*.css`). All library selectors MUST carry the `.skit-*` prefix (`body.skit-is-dragging` for active drag cursor lock).
2. **Tier 2 Token Exclusivity (`STRAT-UI-003`, `STRAT-UI-005`):** `stratomicon-ui.css` MUST NOT declare literal hex (`#...`), `rgb()`, or `hsl()` UI colors, MUST NOT redefine Tier 2 tokens on `:root` or `html`, and MUST NOT use `!important`. The sole permitted literal `rgba(...)` value is the neutral modal backdrop scrim (`rgba(0, 0, 0, 0.56)`) per `STRAT-UI-009`.
3. **Stacking Tier Compliance (`STRAT-UI-009`):** All `.skit-*` floating elements (`.skit-popover`, `.skit-modal-backdrop`, `.skit-drag-ghost`) MUST stay at or below `z-index: 1200` (`UI_Z_INDEX.extensionOverlay`, Tier 2) so local plugin overlays and drag ghosts never obscure Host Settings/Vault modals (`1220`), Host confirmation dialogs (`1240`), Host context menus (`1300`), or Host-delegated `shell.show*` overlays (`1320`/`1350`).
4. **Geometry, Iconography, States, and Motion (`STRAT-UI-008`, `011`, `012`, `013`, `014`):**
   - Radii MUST follow `STRAT-UI-008`: `4px` (`.skit-kbd`, `.skit-chip`, `.skit-drag-ghost-mode`), `var(--radius-sm)` (controls, inputs, banners, drag ghost, list rows), `calc(var(--radius) - 1px)` (`.skit-framed-inner`), `var(--radius)` (dialogs, popovers, cards, `.skit-framed`), and `999px`/`50%` (badges, toggle switch).
   - Dialog width modifiers MUST match `STRAT-UI-013`: `.skit-dialog-sm` (`max-width: 400px`), `.skit-dialog-md` (`max-width: 560px`), and `.skit-dialog-lg` (`max-width: 760px`).
   - `.skit-icon` MUST match `STRAT-UI-012`: `16px x 16px`, `stroke: currentColor`, `stroke-width: 1.8`, `stroke-linecap: round`, `stroke-linejoin: round`, `fill: none`, with `.skit-icon-sm` (`14px`) and `.skit-icon-xs` (`13px`).
   - Interactive controls MUST guard hover states with `:not(:disabled)`, show visible `:focus-visible` or focus halos using `var(--accent)` / `var(--accent-soft)`, use `var(--danger)` / `var(--danger-soft)` for `.skit-input-invalid`, use `filter: brightness(1.08)` on solid accent/danger hovers, and honor `@media (prefers-reduced-motion: reduce)`.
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

### 3.2 Theme Tokens, Stacking Tiers, and Style Scoping (`context.ui.theme`, `STRAT-UIKIT-006`)

`context.ui.theme` exports:

- `UI_TOKENS`: Frozen map of all 25 `STRAT-UI` Tier 2 CSS custom property names (`accent`, `accentSoft`, `bg`, `border`, `borderSubtle`, `chromeBg`, `danger`, `dangerSoft`, `fontMono`, `fontSans`, `radius`, `radiusSm`, `shadowPopover`, `success`, `successSoft`, `surface`, `surfaceAlt`, `surfaceHover`, `template`, `templateSoft`, `text`, `textMuted`, `warn`, `warnSoft`, `workspaceBg`).
- `UI_Z_INDEX`: Frozen stacking tier constants (`local: 1`, `workspace: 20`, `extensionOverlay: 1200`, `hostModal: 1220`, `priorityTop: 1300`).
- `createStyleScope(prefix)`: Normalizes (`trim().toLowerCase()`) and validates `prefix` against `[a-z][a-z0-9-]{0,31}` (throwing `RangeError` otherwise) and returns a frozen `{ prefix, className(...parts), extend(element, ...parts), varName(suffix) }` helper so plugins safely attach `<plugin_id>-*` classes and `--<plugin_id>-*` Tier 3 CSS custom properties without overwriting `.skit-*` classes or colliding with Tier 2 tokens. `className` and `extend` lowercase and deduplicate parts matching `[a-z0-9][a-z0-9_-]{0,63}` (silently skipping invalid parts); `varName(suffix)` enforces `[a-z0-9][a-z0-9_-]{0,63}` (throwing `RangeError` otherwise).
- `getActiveTheme(documentObject)`: Returns `"light"` when `documentElement.getAttribute("data-theme") === "light"`, else `"dark"`.
- `readToken(documentObject, tokenKeyOrVar, globalObject?)`: Reads one allowlisted Tier 2 computed token value (returning `""` for unlisted names or missing `getComputedStyle`).
- `readThemeSnapshot(documentObject, globalObject?)`: Performs one batched `getComputedStyle(documentElement)` read and returns a deeply frozen `{ theme, tokens }` snapshot for `<canvas>`, SVG, and `ShadowRoot` renderers syncing on `theme:changed`.
- `tokenVar(tokenKeyOrVar)`: Returns `"var(--<token>)"` for an allowlisted Tier 2 token key or variable name (throwing `RangeError` otherwise).

### 3.3 Composable UI Components (`context.ui.components`, `STRAT-UIKIT-007`)

`context.ui.components` exports 16 composable safe-DOM builders implementing `STRAT-UI-013` and `STRAT-UI-014`. Every interactive builder accepts optional `signal?: AbortSignal` for automatic listener disposal (ignoring `null`/`undefined` safely without throwing) and `className` / `attrs` for customization:

| Builder | Root / Return Handle | Purpose & Key Options |
| :--- | :--- | :--- |
| `createBadge` | `HTMLElement` | Capsule pill (`.skit-badge`) or `4px` monospace micro chip (`mono: true`, `.skit-chip`) with semantic `tone` (`neutral`, `accent`, `success`, `warn`, `danger`, `template`) and optional `tabular: true`. |
| `createBanner` | `HTMLElement` | Paired Ink/Tint alert/status notice (`.skit-banner`, `role="alert"` for `danger`, `role="status"` otherwise) with `tone` (`info`, `success`, `warn`, `danger`), `title`, `message`, `children`, and `actions`. |
| `createButton` | `HTMLButtonElement` | Themed action button (`.skit-btn`, `type="button"`) with `variant` (`default`, `primary`, `solid`, `danger`, `danger-solid`, `ghost`, `ghost-danger`), `size` (`md`, `xs`), optional `icon`, `label`, `pressed`, `ariaLabel`, `disabled`, `onClick`, `signal`. |
| `createCard` | `HTMLElement` | Flat `Plane 2` contained card (`.skit-card`) with `padding` (`md`, `sm`, `none`), `interactive`, `selected`, and `header` / `children` / `footer` slots. |
| `createEmptyState` | `HTMLElement` | Centered empty-state view (`.skit-empty-state`) with optional `icon`, `title`, `description`, and `actions`. |
| `createField` | `{ errorNode, labelNode, root, setError }` | Labeled control wrapper (`.skit-field`) binding `<label for>` to `control.id` (or `options.id`), with optional `hint` and `setError(message)` toggling `.skit-input-invalid` on `control`. |
| `createFramedCard` | `{ actionsNode, bodyNode, chipNode, footerNode, headerNode, root, setChip, setFooter }` | `STRAT-UI-014` Archetype 5 Canonical Framed Card (`--surface` `32px` header, `11px` mono chip, right actions, `--surface-alt` body, optional `--surface` footer). Setting `embeddedInBlockCard: true` emits `.skit-framed-embedded` (zero outer border) for `.nom` block handlers invoking `nom.onRegisterCardChrome("framed")`. |
| `createIconButton` | `HTMLButtonElement` | Square monochrome icon button (`.skit-icon-btn`, `30px` or `26px` `size: "sm"`, optional `activeTab`, `pressed`, `ariaLabel`, `icon`, `onClick`, `signal`). |
| `createInput` | `HTMLInputElement` | Single-line input (`.skit-input`) allowlisting `type` in `text`, `search`, `number`, `url`, `email` (default `text`), optional `mono`, `invalid`, `readOnly`, `onInput`, `onChange`, `signal`. |
| `createListRow` | `HTMLElement` | Selectable `role="option"` row (`.skit-list-row`) with `leading`, `title`, `subtitle`, `trailing`, `selected` (`data-selected`), `cursor` (`data-cursor`), `disabled`, `onClick`, `signal`. |
| `createSection` | `{ bodyNode, headerNode, root }` | Titled panel/settings section (`.skit-section`) with `title`, `description`, `actions`, and `children`. |
| `createSelect` | `HTMLSelectElement` | WebKitGTK-safe themed dropdown (`.skit-select`) built from safe `{ value, label, disabled? }[]` option entries with `onChange` and `signal`. |
| `createSurface` | `HTMLElement` | Polarity-aware neutral surface wrapper (`.skit-surface`) selecting `plane`: `"workspace"` (`--workspace-bg`, default), `"chrome"` (`--chrome-bg`), `"surface"` (`--surface`), or `"contained"` (`--surface-alt`). |
| `createTextarea` | `HTMLTextAreaElement` | Multiline textarea (`.skit-textarea`) supporting `mono`, `ltrCode` (`direction: ltr; unicode-bidi: isolate; tab-size: 4;`), `invalid`, `rows`, `readOnly`, `onInput`, `signal`. |
| `createToggle` | `{ button, isChecked, root, setChecked, setDisabled }` | Accessible `role="switch"` toggle (`.skit-toggle`) synchronizing `disabled` and `aria-disabled="true"` with optional `label`, `description`, `checked`, `disabled`, `onChange`, and `signal`. |
| `createToolbar` | `HTMLElement` | `role="toolbar"` strip (`.skit-toolbar`) with `left`, `center`, and `right` child slot groups. |

Built-in host surfaces, including the zero-code declarative `.nom` view renderer (`frontend/declarative_view_*.js`), consume these exact safe-DOM components (`createBadge`, `createBanner`, `createButton`, `createCard`, `createEmptyState`, `createInput`, `createListRow`, `createToolbar`, and `dom.replaceChildrenSafe`) so declarative tables, lists, and boards inherit dark/light token fidelity and XSS guarantees without introducing any framework or duplicate primitives.

### 3.4 Overlays (`context.ui.overlays`, `STRAT-UIKIT-008`)

`context.ui.overlays.createOverlayService(options)` accepts `{ documentObject, globalObject?, shell? }`:

1. **Optional Shell Delegation:** `options.shell` is OPTIONAL so `.nom` handlers and file-handler Web Components without `context.shell` invoke the exact same API cleanly. When `shell.showConfirm`, `shell.showPrompt`, `shell.showDialog`, or `shell.showPopover` is present, the service delegates to the App Shell (inheriting active-owner guards and Tier 4 stacking); otherwise it renders `STRAT-UI`-compliant safe-DOM local fallback overlays in Tier 2 (`z-index: 1200`).
2. **Methods:** `choose(spec)`, `confirm(spec)`, `prompt(spec)`, `showCustomModal(spec)`, `showShortcutsModal(title, sections)`, `showPopover(spec)`, `closePopover()`, `closeAll()`, `isModalOpen()`, `isPopoverOpen()`, and `dispose()`.
3. **Normative Contracts:**
   - `choose(spec)` reads `UiOverlayChoiceOption.defaultFocus` to set initial focus, supports `ArrowLeft`/`ArrowRight` button cycling and optional `applyToAllLabel`, and resolves strictly to `{ actionId: string, applyToAll: boolean } | null`.
   - Dialog widths MUST normalize strictly to `"sm" | "md" | "lg"` (default `"md"`).
   - Popovers MUST default `placement` to `"bottom"` and `align` to `"start"` (matching `frontend/shell_overlays.js`), clamp within viewport margins (`POPOVER_GAP_PX = 6`, `POPOVER_MARGIN_PX = 8`, fallback dimensions `220px x 210px` when layout rects are unavailable), guard missing/invalid `spec.mount`, and support synchronous close inside `mount`.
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
   - `createShortcutManager({ bindings, isActive?, isSuspended? })` defaults `isActive` to `() => true` and `isSuspended` to `() => false`, buckets bindings in `O(1)` by normalized key, ignores IME composition (`isComposing`, `"Process"`) and already-prevented events, guards editable targets unless `allowInInput: true`, and supports layout-shifted non-letter punctuation (`+`, `/`, `?`) both with and without `Ctrl`/`Alt` modifiers whenever `shift` is not explicitly required.
   - `buildShortcutSections(bindings)` and `manager.getSections()` derive grouped `UiOverlayShortcutSection[]` directly from bindings declaring `section` and `description` (plus optional `note`), feeding `overlays.showShortcutsModal` without duplicating shortcut tables; `formatShortcutKey(keyName)` maps canonical DOM key identifiers to compact keycap labels (`"ArrowLeft"` -> `"←"`, `"Enter"` -> `"↵"`, `"plus"` -> `"+"`).

### 3.6 Domain-Agnostic Tabbed & Split Workspace State (`context.ui.splitWorkspace`, `STRAT-UIKIT-010`)

`context.ui.splitWorkspace` provides a pure, domain-agnostic tab and navigation-history state machine usable inside any plugin's Tile Window central surface (for single-pane internal document tabs or optional in-window dual-pane layouts, independent of outer Shell fractal tiling):

1. **Zero Domain Leakage:** Locations use `{ key, kind?, title?, tooltip?, icon?, data? }` (defaulting `kind` to `"default"` and `title` to `defaultTitle` / `"Tab"`, preserving cloned object, array, or `null` `data`). Tabs store `{ id, location, history, historyIndex, historyStates, state }` with zero hardcoded file-manager or document fields. No-op same-pane `moveTab` calls (`clampedIndex === sourceIndex`) return `{ moved: false, splitChanged: false }` without mutating active tab or focus state.
2. **Plugin Hooks & Bounds:** `createSplitWorkspace(initialLocation, options?)` accepts optional `tabIdPrefix` (default `"skit-tab"`), `defaultTitle` (default `"Tab"`), `maxTabsPerPane` (clamped `1..=64`, default `32`), `maxHistoryEntries` (clamped `1..=256`, default `64`), `createTabState`, `cloneTabState`, `cloneLocationData`, `isSameLocation`, and `onNavigateTab(tab, location, reason)` (`"navigate" | "back" | "forward" | "reuse"`), stored out-of-band in a `WeakMap` to keep state objects monomorphic and serializable.
3. **History State, Serialization, and Shell Tab Mapping:**
   - `getHistoryState(workspace, paneId)` and `setHistoryState(workspace, paneId, state)` attach arbitrary per-history-entry state (scroll position, focused ID, active filter) to each history step.
   - `serializeSplitWorkspace(workspace, options?)` produces a JSON-safe snapshot of panes, tabs, active tabs, focused pane, split flag, and bounded navigation history (supporting optional `serializeLocationData` and `serializeTabState` hooks while preserving `null` and array `data`).
   - `hydrateSplitWorkspace(snapshot, defaultLocation, options?)` reconstructs a valid split workspace from a serialized snapshot using `defaultLocation` and optional `reconcileLocation`, `hydrateTabState`, and `createSplitWorkspace` options: prunes invalid or unresolvable tabs, guarantees `tab.history[tab.historyIndex]` matches `tab.location` after history pruning, collapses an empty split pane automatically (promoting surviving right-pane tabs into `"left"` when `"left"` empties), and returns `null` when zero tabs survive so callers fall back cleanly to their default workspace.
   - `buildShellTabsPayload(workspace, callbacks)` supports an optional `mapTab(tab, paneId)` projection for `closable`, `dirty`, `icon`, `kind`, `title`, and `tooltip` while always pinning `id` to `tab.id`.
   - Exports: `activateTab`, `buildShellTabsPayload`, `canGoBack`, `canGoForward`, `closeOtherTabs`, `closeSplit`, `closeTab`, `createSplitWorkspace`, `getActiveTab`, `getHistoryState`, `getOppositePaneId`, `getPane`, `goBack`, `goForward`, `hydrateSplitWorkspace`, `moveTab`, `navigateTab`, `openSplit`, `openTab`, `serializeSplitWorkspace`, `setHistoryState`.

## Appendix A: Normative Rule ID Index (`STRAT-UIKIT-TRACE-001`)

| Rule ID | Section | Summary |
| :--- | :--- | :--- |
| `STRAT-UIKIT-001` | [1.2](#12-normative-conventions-and-dependencies-strat-uikit-001) | Normative keywords, companion dependencies, and Rule ID immutability. |
| `STRAT-UIKIT-002` | [1.3](#13-frozen-namespace-injection-and-module-isolation-strat-uikit-002) | Subtree isolation, deep immutability, universal `context.ui` injection, version, and `frontend/types/stratomicon_ui.d.ts` parity. |
| `STRAT-UIKIT-003` | [2.1](#21-safe-dom-construction-and-prototype-hardening-strat-uikit-003) | Forbidden sinks, attribute trimming/filtering, SVG shape allowlist, text-safe children, and finite bounds. |
| `STRAT-UIKIT-004` | [2.2](#22-stylesheet-ownership-token-compliance-and-extensibility-strat-uikit-004) | `.skit-*` stylesheet load order, Tier 2 token exclusivity, `<= 1200` z-index ceiling, `STRAT-UI` metrics, and non-destructive extension. |
| `STRAT-UIKIT-005` | [3.1](#31-safe-dom-and-geometry-contextuidom-strat-uikit-005) | Safe DOM construction, class composition, SVG icons, keycaps, editable-target checks, and geometry helpers. |
| `STRAT-UIKIT-006` | [3.2](#32-theme-tokens-stacking-tiers-and-style-scoping-contextuitheme-strat-uikit-006) | Frozen `UI_TOKENS`/`UI_Z_INDEX`, validated `createStyleScope`, active polarity, and batched computed token snapshots. |
| `STRAT-UIKIT-007` | [3.3](#33-composable-ui-components-contextuicomponents-strat-uikit-007) | 16 composable safe-DOM component builders including `AbortSignal` teardown and Archetype 5 `createFramedCard`. |
| `STRAT-UIKIT-008` | [3.4](#34-overlays-contextuioverlays-strat-uikit-008) | Optional-shell overlay controller, `{ actionId, applyToAll }` choices, `"bottom"` popover default, width allowlist, and disposal. |
| `STRAT-UIKIT-009` | [3.5](#35-selection-pointer-drag-and-shortcuts-strat-uikit-009) | Selection engine, generalized pointer drag (opt-in copy mode, 2D auto-scroll), and layout-safe shortcuts with section export. |
| `STRAT-UIKIT-010` | [3.6](#36-domain-agnostic-tabbed--split-workspace-state-contextuisplitworkspace-strat-uikit-010) | Domain-agnostic tabbed & split workspace state, opaque plugin tab/history state, configurable bounds, and `mapTab` shell projection. |
| `STRAT-UIKIT-TRACE-001` | [Appendix A](#appendix-a-normative-rule-id-index-strat-uikit-trace-001) | Normative Rule ID Index. |
