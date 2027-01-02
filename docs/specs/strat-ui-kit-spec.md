# Stratomicon UI Kit Specification

**Version:** 0.21.0
**Status:** Active (runtime namespace `context.ui` v`1.0.0`)
**Normative Rule Prefix:** `STRAT-UIKIT-*`
**Runtime Namespace:** `context.ui` (`STRATOMICON_UI`, runtime version `1.0.0`)

This specification defines **Stratomicon UI Kit (`stratomicon-ui`)**, the zero-dependency vanilla ES-module UI library (`frontend/stratomicon-ui/`) injected as a deeply frozen `context.ui` namespace across Core plugins, sandboxed External `<iframe sandbox="allow-scripts">` plugins, `.nom` handlers, and file-handler Web Components.

### Quick-Reference Card

| Dimension | Contract Summary |
| :--- | :--- |
| **Runtime & Source** | `context.ui` v`1.0.0` from single canonical `frontend/stratomicon-ui/` + `.skit-*` stylesheet (`z-index <= 1200`) |
| **7 Frozen Namespaces** | `components` (25 builders), `dom` (17 helpers), `theme` (30 `UI_TOKENS` + `UI_Z_INDEX`), `overlays`, `selection`, `shortcuts`, `pointerDrag` |
| **Security & Hygiene** | Zero HTML sinks, blocked executable tags, attribute filtering, SVG shape allowlist, `Number.isFinite` bounds, `AbortSignal`/`dispose()` |
| **Normative Rules** | `STRAT-UIKIT-001`..`009` (`STRAT-UIKIT-010` retired), trace index `STRAT-UIKIT-TRACE-001` ([Appendix A](#appendix-a-normative-rule-id-index-strat-uikit-trace-001)) |
| **Companion Docs** | [UI Design Language](strat-ui-design-spec.md), [UI Framework](strat-ui-framework-spec.md), [UI Kit Guide](../guides/ui-kit.md), [API Reference](../guides/shell-and-plugin-api-reference.md#5-built-in-ui-kit-contextui--stratomicon-ui-v100) |

## 1. Scope, Principles, and Conformance

`STRAT-UIKIT` governs the runtime API, security boundaries, extensibility guarantees, and `.skit-*` stylesheet of `frontend/stratomicon-ui/`. Window topology and sandboxing live in [UI Framework](strat-ui-framework-spec.md); visual tokens, contrast, radii, z-index, and block archetypes live in [UI Design Language](strat-ui-design-spec.md).

### 1.1 Design Principles

1. **Zero Boilerplate, Zero Lock-In:** Builders return standard DOM elements (`HTMLElement` / `SVGElement` or handles exposing `root`) styled with `.skit-*` base classes while preserving caller `className`, children, and custom Web Components.
2. **Look-and-Feel Preservation:** Every `.skit-*` selector uses `STRAT-UI` Tier 2 CSS tokens so Dark/Light/System themes and reduced-motion preferences apply automatically.
3. **Domain-Agnostic Primitives:** Zero file-manager, document-editor, or concrete `.nom` entity assumptions inside `frontend/stratomicon-ui/`.
4. **Fail-Closed Security & Teardown:** HTML sinks, inline handlers, unsafe URL/`style` attributes, prototype keys, and mutable globals are forbidden; stateful controllers support `AbortSignal` / `dispose()`.
5. **Single Host-Loaded Package:** Plugins never bundle `stratomicon-ui`. The Shell links `stratomicon-ui.css` after `frontend/styles/*.css` and injects one deeply frozen `STRATOMICON_UI` namespace.

### 1.2 Normative Conventions and Dependencies (`STRAT-UIKIT-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001).

Normative dependencies:
- **[UI Framework](strat-ui-framework-spec.md):** Context injection (`ShellPluginContext`, `WindowMountContext`, `NomPluginContext`, `PluginFileHostContext`), `WindowShellApi`, `ShellOverlayController`, CSS ownership.
- **[UI Design Language](strat-ui-design-spec.md):** `STRAT-UI-003`..`019` (Tier 2 tokens including Light `--danger: #b42c2c`, WCAG AA contrast, typography, radii, z-index tiers, reduced motion, `24x24` `1.8`-stroke icons, primitives, Archetype 5 framed cards, `28px`/`34px` alignment, drawer/overlay UX, kit adoption).
- **[STRAT-PLUGIN](strat-plugin-spec.md):** `<plugin_id>` syntax (`[a-z][a-z0-9-]{0,31}`), stylesheet isolation, iframe UI kit parity, teardown.

Rule IDs (`STRAT-UIKIT-*`) are immutable once assigned and indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-uikit-trace-001).

### 1.3 Frozen Namespace Injection and Module Isolation (`STRAT-UIKIT-002`)

1. **Subtree Isolation:** Modules under `frontend/stratomicon-ui/` MUST import ONLY sibling modules inside `frontend/stratomicon-ui/` with zero circular imports, zero Tauri IPC, zero `fetch()`, and zero imports from `shell/`, `transport/`, `plugin-host/`, or `plugins/`.
2. **Deep Immutability:** `STRATOMICON_UI` (`createStratomiconUiApi()`) MUST be deeply `Object.freeze`d across top level, all seven sub-namespaces (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `theme`), and static tables (`UI_TOKENS`, `UI_Z_INDEX`).
3. **Universal Context Delivery:** The Shell MUST attach frozen `context.ui` to:
   - `ShellPluginContext` (`frontend/shell/plugins.js`, Core plugins),
   - External `<iframe sandbox="allow-scripts">` contexts (`frontend/plugin-host/sandbox_bootstrap.js` + `sandbox_ui_adapter.js`, receiving host-injected `stratomicon-ui.css` and all 7 canonical namespaces including all 25 builders and RPC-delegated `overlays`),
   - `NomPluginContext` (`frontend/plugin-host/nom_views.js`), and
   - `PluginFileHostContext` (`frontend/plugin-host/file_views.js`).
4. **Runtime Version:** `context.ui.version` (`STRATOMICON_UI_VERSION`) MUST report SemVer `"1.0.0"`.
5. **Static Contract Parity:** All exports MUST match `types/frontend/stratomicon_ui.d.ts` with zero `tsc --noEmit -p jsconfig.json` errors and zero global typedef collisions.

## 2. Security, DOM Safety, and Visual Conformance

### 2.1 Safe DOM Construction and Prototype Hardening (`STRAT-UIKIT-003`)

1. **Forbidden Sinks:** Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `document.writeln`, `iframe.srcdoc`, `Range.createContextualFragment`, `eval`, `new Function`, string timers, or `console.log`/`console.info`.
2. **Element & Attribute Filtering:**
   - `dom.createElement` MUST throw `RangeError` for empty tags or active/embedded/foreign tags (`applet`, `base`, `embed`, `iframe`, `link`, `math`, `meta`, `noscript`, `object`, `script`, `style`, `svg`, `template`; use `dom.createSvgIcon` for SVG).
   - `dom.createElement`, `dom.createSvgIcon`, and all `components.create*` builders MUST copy only own string attributes (`Object.hasOwn`, `typeof value === "string"`), trim keys before `setAttribute`, and silently drop keys whose trimmed lowercase name is empty, contains whitespace/control chars, starts with `"on"`, or matches `"action"`, `"class"`, `"data"`, `"formaction"`, `"href"`, `"is"`, `"ping"`, `"poster"`, `"src"`, `"srcdoc"`, `"srcset"`, `"style"`, `"xlink:href"`, `"xml:base"`, `"xmlns"`, `"__proto__"`, `"constructor"`, or `"prototype"`.
3. **SVG Shape Allowlist:** `dom.createSvgIcon` MUST emit only `circle`, `ellipse`, `g`, `line`, `path`, `polygon`, `polyline`, `rect` via `createElementNS("http://www.w3.org/2000/svg", tag)` (fallback `createElement` in mocks); drop `script`, `foreignObject`, `use`, `image`, `animate`, `iframe`.
4. **Text-Safe Composition:** Strings in `children`, `label`, `title`, `message`, `body`, `footer`, `badge`, `appendChildren`, and `replaceChildrenSafe` MUST become text nodes (`textContent`/`createTextNode`).
5. **Finite Bounds:** Numeric geometry, scroll offsets, selection deltas, progress bounds (`value`, `max`), virtual list/grid dimensions (`itemHeight`, `itemWidth`, `minColumnWidth`, `gap`, `overscan`, `overscanRows`, `scrollToIndex`), and `debounceMs` MUST be validated with `Number.isFinite()`.

### 2.2 Stylesheet Ownership, Token Compliance, and Extensibility (`STRAT-UIKIT-004`)

1. **Load Order & Prefix:** `frontend/index.html` loads `stratomicon-ui/stratomicon-ui.css` immediately after `styles/*.css`. All selectors use `.skit-*` (plus `body.skit-is-dragging` and `html[data-motion="reduce"] .skit-*`).
2. **Tier 2 Token Exclusivity (`STRAT-UI-003`, `005`):** Zero literal hex, `rgb()`, or `hsl()` colors, zero `:root`/`html` Tier 2 redefinitions, zero `!important`. Only permitted literal `rgba(...)` is the local modal backdrop fallback (`rgba(0, 0, 0, 0.56)`).
3. **Stacking Ceiling (`STRAT-UI-009`):** `.skit-popover`, `.skit-modal-backdrop`, and `.skit-drag-ghost` MUST stay at `z-index <= 1200` (`UI_Z_INDEX.extensionOverlay`) below Host modals (`1220`), confirms (`1240`), context menus (`1300`), and `shell.show*` (`1320`/`1350`).
4. **Geometry, Iconography, Selectors & Reduced Motion (`STRAT-UI-008`, `011`..`014`, `017`..`019`):**
   - **Radii:** `4px` (`.skit-kbd`, `.skit-chip`, `.skit-drag-ghost-mode`), `calc(var(--radius-sm) - 2px)` (segmented tab), `var(--radius-sm)` (controls, inputs, banners, drag ghost, rows, segmented track), `calc(var(--radius) - 1px)` (`.skit-framed-inner`), `var(--radius)` (dialogs, popovers, cards, `.skit-framed`), `999px`/`50%` (badges, toggle, tab badge, progress track/fill).
   - **Dialogs & Icons:** `.skit-dialog-sm` (`400px`), `-md` (`560px`), `-lg` (`760px`); `.skit-icon` `16px` (`-sm` `14px`, `-xs` `13px`), `stroke: currentColor`, `stroke-width: 1.8`, `fill: none`.
   - **Component Selectors:** `.skit-tabs` / `.skit-tabs-segmented` (`.skit-tab` active `--accent` + `2px` underline, `opacity: 0.42` disabled, tabular `.skit-tab-badge`); `.skit-progress` (`6px` track, tone fills, `@keyframes skit-progress-indeterminate`); `.skit-toggle` / `.toggle-switch` (`role="switch"` pill track + `.skit-toggle-thumb`, plus `@media (forced-colors: active)` `forced-color-adjust: none` using `Canvas`/`ButtonText`/`Highlight`/`HighlightText`); `.skit-virtual-list` / `.skit-virtual-grid` (`contain: layout paint`, `will-change: transform` items layer); `28px` compact modifiers (`.skit-input-sm`, `.skit-select-sm`, `.skit-search-input-sm`, `.skit-toolbar-compact`, `.skit-empty-state-compact`); canonical inspector/chip/pill classes (`.skit-kv-list`, `.skit-chip-list`, `.skit-status-pill`, Forced-Colors-safe focus rings); `.skit-config-form*`.
   - **States & Motion:** Guard hovers with `:not(:disabled)`, apply `:focus-visible` (`--accent`/`--accent-soft`), `--danger`/`--danger-soft` on `.skit-input-invalid`, `brightness(1.08)` on solid button hovers, and disable transitions plus freeze `.skit-progress-indeterminate` (`animation: none; width: 40%; transform: none`) under BOTH `@media (prefers-reduced-motion: reduce)` AND `html[data-motion="reduce"]` (synced into external iframes).
5. **Non-Destructive Extension:** Builders compose caller `className` alongside `.skit-*` via `dom.composeClasses` without replacing base classes; plugins layer `<plugin_id>-*` classes from `theme.createStyleScope`.

## 3. Normative Namespace Contracts

### 3.1 Safe DOM and Geometry (`context.ui.dom`, `STRAT-UIKIT-005`)

17 frozen exports:

| Export | Contract |
| :--- | :--- |
| `SVG_NAMESPACE` | `"http://www.w3.org/2000/svg"`. |
| `createElement(doc, tag, opts?)` | Safe HTML element with `className`, `type`, `textContent`, `value`, `placeholder`, `title`, `hidden`, `disabled`, filtered `attrs`, text-safe `children`. |
| `createSvgIcon(doc, shapes, opts?)` | Allowlisted monochrome `<svg class="skit-icon ...">` (`size`: `"md" \| "sm" \| "xs"`, `className`, `viewBox`, `fill`, `strokeWidth`). |
| `createKbdBadge(doc, keyLabel)` | Builds `<kbd class="skit-kbd">`. |
| `appendChildren(doc, parent, children)` | Flattens iterables (`MAX_CHILD_DEPTH = 16`, cycle-safe), batches multi-node/text inserts via `DocumentFragment`. |
| `preserveScrollPosition(target, mutate, opts?)` | Captures scrolled ancestors (depth `<= 64`, cycle-safe), temporarily locks descendant `minHeight` during `mutate()`, and restores inline `minHeight` plus scroll offsets in `finally`. |
| `replaceChildrenSafe(doc, parent, children, opts?)` | Atomically replaces children with safe nodes and text nodes while preserving ancestor scroll offsets by default (`preserveScroll: false` opts out). |
| `composeClasses(...inputs)` | Flattens, trims, and deduplicates CSS class tokens in insertion order. |
| `isEditableTarget(target)` | `true` for `INPUT`, `SELECT`, `TEXTAREA`, `isContentEditable`, or text child of editable element. |
| `readBoundingRect(el)` | Returns finite `{ bottom, height, left, right, top, width }` or `null`. |
| `clampNumber(val, min, max)` | Clamps finite numbers safely (guards non-finite or inverted bounds). |
| `createDisposableScope(parentSignal?)` | Leak-safe scope (`add`, `on`, `timeout`, `debounce`, `guardAsync`, `isAlive`, `signal`, `dispose`). |
| `observeTileVisibility(target, opts?)` | Observes `stratomicon:tile-visibility` with `15_000 ms` grace timer for `onTrim`/`onRestore` (Core & iframe parity). |
| `defineNomElement(tag, spec, globalObj?)` | Idempotent `.nom` `block_handler`/`entity_handler`/`file_handler` Custom Element with `WeakMap` state, `AbortSignal`, auto `chrome: "framed" \| "default"` (`"default"` in `mode === "edit"`), `commitMode`, `setPluginContext`/`updateNomContext`, and error-isolated `trimMemory()` delegation to `mounted.trimMemory()` and `spec.trimMemory(host, context)`. |
| `patchNomBlockFields(block, updates)` | Losslessly patches direct `NomBlock` fields while preserving unknown `NOM-EXT-001` fields, order, and `children`. |
| `formatByteSize(rawBytes)` | Formats non-negative byte counts in binary units (`B`..`TB`). |
| `splitVaultPath(rawRelativePath)` | Splits normalized vault path into `{ directory, extension, fileName, stem }`. |

### 3.2 Theme Tokens, Stacking Tiers, and Style Scoping (`context.ui.theme`, `STRAT-UIKIT-006`)

7 frozen exports:

| Export | Contract |
| :--- | :--- |
| `UI_TOKENS` | Frozen map of all 30 `STRAT-UI` Tier 2 CSS tokens: `accent`, `accentSoft`, `backdrop`, `bg`, `border`, `borderSubtle`, `chromeBg`, `danger`, `dangerSoft`, `fontMono`, `fontSans`, `onAccent`, `onDanger`, `radius`, `radiusSm`, `scrim`, `selectChevron`, `shadowPopover`, `success`, `successSoft`, `surface`, `surfaceAlt`, `surfaceHover`, `template`, `templateSoft`, `text`, `textMuted`, `warn`, `warnSoft`, `workspaceBg` (synced with `UI_THEME_PALETTES`, Light `--danger: #b42c2c`). |
| `UI_Z_INDEX` | Frozen stacking constants: `local: 1`, `workspace: 20`, `extensionOverlay: 1200`, `hostModal: 1220`, `priorityTop: 1300`. |
| `createStyleScope(prefix)` | Normalizes/validates `prefix` against `[a-z][a-z0-9-]{0,31}` (`RangeError` otherwise); returns frozen `{ prefix, className(...parts), extend(el, ...parts), varName(suffix) }` emitting `<plugin_id>-*` classes (parts `[a-z0-9][a-z0-9_-]{0,63}`, skipping invalid) and `--<plugin_id>-*` vars (`RangeError` on invalid suffix). |
| `getActiveTheme(doc)` | Returns `"light"` when `data-theme="light"` on `documentElement`, else `"dark"`. |
| `readToken(doc, keyOrVar, globalObj?)` | Reads one allowlisted Tier 2 computed token (`""` if unlisted or no `getComputedStyle`). |
| `readThemeSnapshot(doc, globalObj?)` | Single batched `getComputedStyle(documentElement)` returning deeply frozen `{ theme, tokens }` for `<canvas>`/SVG/`ShadowRoot`. |
| `tokenVar(keyOrVar)` | Returns `"var(--<token>)"` for allowlisted Tier 2 keys/vars (`RangeError` otherwise). |

### 3.3 Composable UI Components (`context.ui.components`, `STRAT-UIKIT-007`)

25 safe-DOM builders implementing `STRAT-UI-013`, `014`, `017`, `018`, `019` across Host Views (`frontend/views/`), Core plugins, and external sandboxed iframes (`sandbox_kit_entry.js` + `sandbox_ui_adapter.js`). Every interactive builder accepts optional `signal?: AbortSignal` (safely ignoring `null`/`undefined`) and `className`/`attrs`:

| Builder | Return | Purpose & Key Options |
| :--- | :--- | :--- |
| `createBadge` | `HTMLElement` | Capsule pill (`.skit-badge`) or `4px` mono chip (`mono: true`, `.skit-chip`), `tone` (`neutral`/`accent`/`success`/`warn`/`danger`/`template`), `tabular`. |
| `createBanner` | `HTMLElement` | Paired Ink/Tint notice (`.skit-banner`, `role="alert"` for `danger`, else `"status"`), `tone` (`info`/`success`/`warn`/`danger`), `title`, `message`, `children`, `actions`. |
| `createButton` | `HTMLButtonElement` | `.skit-btn` (`type="button"`), `variant` (`default`/`primary`/`solid`/`danger`/`danger-solid`/`ghost`/`ghost-danger`), `size` (`md`/`xs`), `icon`, `label`, `pressed`, `ariaLabel`, `disabled`, `onClick`, `signal`. |
| `createCard` | `HTMLElement` | Flat `Plane 2` `.skit-card` with `padding` (`md`/`sm`/`none`), `interactive`, `selected`, `header`/`children`/`footer`. |
| `createChipList` | `{ root, setItems }` | `role="list"` `.skit-chip-list` for `items: UiChipItem[]` (`id`, `label`, `tone?`, `active?`, `count?`, `removable?`, `removeLabel?`, `title?`), `maxVisible` (`+N`), `emptyLabel`, `onSelect`, `onRemove`, `signal`. |
| `createConfigForm` | `{ dispose, getValues, isValid, resetToDefaults, root, setValues, validate }` | Projects `STRAT-RULESET` `BlockRule` (`blockRule` or `activeSchema` + `directive`) across all 13 primitive types with validation, `.skit-field-error`, defaults, `showResetButton`, `debounceMs`, and `bindSettings` (with automatic scope badge). |
| `createEmptyState` | `HTMLElement` | `.skit-empty-state` with `compact: true` (drawers/narrow panes), `icon`, `title`, `description`, `actions`. |
| `createField` | `{ errorNode, labelNode, root, setError }` | Labeled `.skit-field` binding `<label for>` to `control.id`, optional `hint`, `setError(msg)` toggling `.skit-input-invalid`. |
| `createFramedCard` | `{ actionsNode, bodyNode, chipNode, footerNode, headerNode, root, setChip, setFooter }` | `STRAT-UI-014` Archetype 5 Framed Card (`--surface` `32px` header, `11px` mono chip, actions, `--surface-alt` body, optional footer). `embeddedInBlockCard: true` emits `.skit-framed-embedded` (zero outer border) for `onRegisterCardChrome("framed")`. |
| `createIconButton` | `HTMLButtonElement` | Square `.skit-icon-btn` (`30px` or `26px` `size: "sm"`), `activeTab`, `pressed`, `ariaLabel`, `icon`, `onClick`, `signal`. |
| `createInput` | `HTMLInputElement` | `.skit-input` (`type` allowlist: `text`, `search`, `number`, `url`, `email`, `password`), `size: "md" \| "sm"` (`28px`), `mono`, `invalid`, `readOnly`, `onInput`, `onChange`, `signal`. |
| `createKeyValueList` | `{ root, setItems }` | Semantic `<dl class="skit-kv-list">` (`compact: true`) for `items: [{ label, value, tone?, mono?, tabular?, title?, onCopy?, copyValue?, copyLabel? }]`, `signal`. |
| `createListRow` | `HTMLElement` | `role="option"` `.skit-list-row` with `leading`, `title`, `subtitle`, `trailing`, `selected`, `cursor`, `disabled`, `onClick`, `signal`. |
| `createProgressBar` | `{ root, setLabel, setTone, setValue }` | `role="progressbar"` (`.skit-progress`) supporting determinate `value` (`0..max`, default `max = 100`) or indeterminate (`null`/`undefined`), `tone` (`accent`/`success`/`warn`/`danger`), `label`, `ariaLabel`. |
| `createSearchInput` | `{ clearButton, dispose, focus, getValue, input, root, setValue }` | `.skit-search-input` (`size: "md" \| "sm"` `28px`), search icon, `debounceMs`, hidden-when-empty clear button, non-empty `Escape` clear (stops propagation), `onInput`/`onChange`/`onClear`, `signal`. |
| `createSection` | `{ bodyNode, headerNode, root }` | Titled `.skit-section` with `title`, `description`, `actions`, `children`. |
| `createSelect` | `HTMLSelectElement` | WebKitGTK-safe `.skit-select` from `{ value, label, disabled? }[]`, `size: "md" \| "sm"` (`28px`), `onChange`, `signal`. |
| `createStatusPill` | `{ root, setCount, setLabel, setTone }` | `.skit-status-pill` (`<button>` if `onClick`, else `<span>`) with tone dot (`neutral`/`accent`/`success`/`warn`/`danger`), `label`, finite tabular `count`, `ariaLabel`, `title`, `signal`. |
| `createSurface` | `HTMLElement` | `.skit-surface` selecting `plane`: `"workspace"` (`--workspace-bg`), `"chrome"` (`--chrome-bg`), `"surface"`, or `"contained"` (`--surface-alt`). |
| `createTabs` | `{ dispose, getActiveId, root, setActiveId }` | `role="tablist"` `.skit-tabs` (`variant: "tabs" \| "segmented"`), deduplicated `tabs`, roving `tabindex` + `ArrowLeft`/`ArrowRight`/`Home`/`End` skipping disabled tabs, `signal`. |
| `createTextarea` | `HTMLTextAreaElement` | `.skit-textarea` supporting `mono`, `ltrCode` (`direction: ltr; unicode-bidi: isolate; tab-size: 4`), `invalid`, `rows`, `readOnly`, `onInput`, `signal`. |
| `createToggle` | `{ button, isChecked, root, setChecked, setDisabled }` | Universal pill/bubble toggle switch (`role="switch"`, `.skit-toggle` + `.skit-toggle-thumb`, `@media (forced-colors: active)`) syncing `disabled`/`aria-disabled`, `label`, `description`, `checked`, `onChange`, `signal`. Mandatory for all boolean UI toggles across Settings, toolbars, and drawers (reserving raw checkboxes strictly for `.nom` document task checklists). |
| `createToolbar` | `HTMLElement` | `role="toolbar"` `.skit-toolbar` (`compact: true`) with `left`, `center`, `right` slots. |
| `createVirtualGrid` | `{ dispose, getGridMetrics, getVisibleRange, refresh, root, scrollToIndex, setItems, setLayout }` | Windowed `role="grid"` (`.skit-virtual-grid`): responsive `ResizeObserver` columns (`colWidth = minColumnWidth ?? itemWidth ?? 180`), static or callback `itemHeight`, error-isolated `onEvictItem`, `onMetricsChange`, `setLayout`, passive rAF scroll, DOM-node reuse, `DocumentFragment` rebuilds, `emptyState`, `signal`. |
| `createVirtualList` | `{ dispose, getVisibleRange, refresh, root, scrollToIndex, setItems }` | Windowed `role="list"` (`.skit-virtual-list`): visible range + `overscan` (default `4`), `itemHeight` (default `32`, `>= 1`), spacer + `translateY`, passive rAF scroll, row reuse, `DocumentFragment` rebuilds, `ResizeObserver`, `emptyState`, `scrollToIndex(index, align?)`, `signal`. |

#### Stateful Data & Form Builder Invariants

| Builder | Normative Behavioral Contract |
| :--- | :--- |
| **`createTabs`** | Skip invalid/duplicate `tab.id`; bind `role="tab"`, `data-tab-id`, `aria-selected`, roving `tabindex` (`"0"` active enabled, `"-1"` others), and `disabled` + `aria-disabled="true"`. Initial active selects enabled `activeId` else first enabled (or `null`). `ArrowLeft`/`ArrowRight`/`Home`/`End` wrap across enabled tabs, move focus, and emit `onChange` once per change; `setActiveId` updates silently. `dispose()`/`signal` detaches all listeners. |
| **`createProgressBar`** | Clamp finite `value` to `[0, max]` (invalid/non-positive `max` -> `100`), set `aria-valuenow` + rounded 2-decimal `fill.style.width`, remove `.skit-progress-indeterminate`. For `null`/`undefined`/non-finite `value`, remove `aria-valuenow`, clear width, add `.skit-progress-indeterminate`. `setLabel` updates `textContent`, toggles `.skit-progress-header.hidden`, and syncs track `aria-label` unless explicit `options.ariaLabel` was given. |
| **`createVirtualList`** | Defensive copy `[...items]`; compute `[startIndex..endIndex]` with `overscan`; skip redundant rebuilds when range and version match; coalesce passive `"scroll"` via rAF (sync fallback); reuse surviving row nodes on scroll and batch full rebuilds via `DocumentFragment`. When empty, skip scroll layout reads, set spacer `"0px"`, show `emptyState`. Clamp `scrollTop` on shrink; ignore non-finite/disposed `scrollToIndex`. `dispose()`/`signal` cancels rAF, disconnects `ResizeObserver`, aborts listeners, clears caches/DOM. |
| **`createVirtualGrid`** | `colWidth = minColumnWidth ?? itemWidth ?? 180` (`>= 1`), `columnCount = max(1, floor((viewportWidth + gap) / (colWidth + gap)))`, `rowHeight = itemHeight + gap`, `rowCount = ceil(items.length / columnCount)`, exposed via `getGridMetrics()`. Render visible rows + `overscanRows` (default `2`) with passive rAF scroll, surviving cell reuse, and `DocumentFragment` rebuilds. Invoke `onEvictItem` on scroll-out, rebuild, empty transition, and `dispose()`. Clamp `scrollTop` on shrink/resize; full cleanup on `dispose()`/`signal`. |
| **`createConfigForm`** | Resolve rule via `blockRule` or `directive` in `activeSchema`, skipping prototype keys via `Object.hasOwn`. Map all 13 `STRAT-RULESET 0.5.0` primitives (`bool` -> toggle, `enum` -> select, `int`/`float` -> numeric input, strings/IDs/dates/URLs -> text input). Validate client-side (`intRange`, `floatRange`, `lengthRange`, `enumValues`) before emitting `onChange` or `bindSettings.settings.set`. With `bindSettings`, show scope badge (`"Synced with vault"`, `"This vault (local)"`, `"This device"`), hydrate untouched fields without clobbering dirty edits, persist via `set`/`setBatch`, watch without echo-writes, and clear timers/watchers on `dispose()`/`signal`. |

Declarative `.nom` view renderers (`frontend/declarative/*.js`) consume these exact builders (`createBadge`, `createBanner`, `createButton`, `createCard`, `createEmptyState`, `createInput`, `createListRow`, `createToolbar`, `dom.replaceChildrenSafe`) for token fidelity and XSS safety.

### 3.4 Overlays (`context.ui.overlays`, `STRAT-UIKIT-008`)

`context.ui.overlays.createOverlayService({ documentObject, globalObject?, shell? })`:

- **Optional Shell Delegation:** Delegates `confirm`, `prompt`, `showCustomModal`, and `showPopover` to `options.shell` when present (Tier 4 stacking); otherwise renders safe-DOM local fallback overlays in Tier 2 (`z-index: 1200`), allowing `.nom`/file handlers without `context.shell` to use the exact same API.
- **Methods:** `choose`, `confirm`, `prompt`, `showCustomModal`, `showShortcutsModal`, `showPopover`, `closePopover`, `closeAll`, `isModalOpen`, `isPopoverOpen`, `dispose`.
- **Contracts:**
  - `choose(spec)` honors `defaultFocus`, `ArrowLeft`/`ArrowRight` cycling, optional `applyToAllLabel`, and resolves strictly to `{ actionId: string, applyToAll: boolean } | null`.
  - Dialog widths normalize strictly to `"sm" | "md" | "lg"` (default `"md"`).
  - Popovers default `placement: "bottom"`, `align: "start"`, clamp within viewport (`POPOVER_GAP_PX = 6`, `POPOVER_MARGIN_PX = 8`, fallback `220px x 210px`), guard invalid `spec.mount`, and support synchronous close inside `mount`.
  - Stacked local overlays handle `Escape` top-most first (`stopImmediatePropagation()`), dismissing an open popover before any underlying modal.
  - `dispose()` closes local overlays, runs cleanups, aborts listeners, settles pending local promises (`null`/`false`), and renders subsequent opens inert.

### 3.5 Selection, Pointer Drag, and Shortcuts (`STRAT-UIKIT-009`)

| Sub-Namespace | Normative Contract |
| :--- | :--- |
| **`context.ui.selection`** | Pure DOM-free state machine over opaque string IDs: `createSelectionState`, `selectSingle`, `toggleItem`, `selectRange`, `selectAll`, `clearSelection`, `getSelectedIds`, `moveCursor`, `reconcileSelection`, `computeNormalizedRect`, `selectByMarqueeRect`. |
| **`context.ui.pointerDrag`** | `createPointerDragController`: defers `setPointerCapture` past `6px`, offsets ghost `(14px, 12px)`, batches reads before writes, suppresses post-drag clicks (`250ms`), manages `body.skit-is-dragging`, cancels on `Escape`/blur/`pointercancel`, uses `{ passive: true }` `pointermove`. `enableCopyMode` defaults to `false` (reorder-only; opt-in `true` enables live `Control` Move/Copy toggle + `.skit-drag-ghost-copy`). Accepts arbitrary `sourceZone`, passes defensive `[...session.items]` to `resolveDropTarget`, and supports 2D edge auto-scroll (`40px` zone, `14px` step). |
| **`context.ui.shortcuts`** | `createShortcutManager({ bindings, guardOverlays?, ignoreWhenHidden?, isActive?, isSuspended?, shell? })`: defaults `isActive: () => true`, `isSuspended: () => false`, `ignoreWhenHidden: true`, `guardOverlays: true` when `shell` is given (auto-bound in sandboxed iframes). `O(1)` key bucketing, skips IME (`isComposing`, `"Process"`) and prevented events, guards editable targets unless `allowInInput: true`, handles shifted punctuation (`+`, `/`, `?`). `buildShortcutSections` / `getSections()` feed `overlays.showShortcutsModal`; `formatShortcutKey` maps key names to compact glyphs (`"←"`, `"↵"`, `"+"`). |

### 3.6 Reserved Rule Identifier (`STRAT-UIKIT-010`)

`STRAT-UIKIT-010` previously covered `splitWorkspace`, removed when Stratomicon adopted multi-window BSP tiling (`1` active view + Back/Forward history per window). The identifier stays retired for Rule ID immutability, leaving 7 frozen namespaces (`components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `theme`).

## 4. Compatibility and Current Baseline

- **Additive `1.0.0` Runtime:** `STRATOMICON_UI_VERSION` (`context.ui.version`) remains `"1.0.0"` with full backward compatibility across all 7 frozen namespaces, 25 `components` builders, 17 `dom` helpers, 30 `UI_TOKENS`, and `.skit-*` classes.
- **Feature Detection:** Plugins targeting older hosts MAY feature-detect newer builders (`typeof context.ui.components.createVirtualGrid === "function"`) before calling them.
- **Lifecycle Teardown:** Always pass `context.signal` / `windowContext.signal` or call `dispose()` on stateful builders (`createConfigForm`, `createSearchInput`, `createTabs`, `createVirtualGrid`, `createVirtualList`, overlays, drag controllers) so timers, watchers, rAF loops, and `ResizeObserver` handles release on unload.
- **Automatic Motion & Polarity Sync:** Rely exclusively on `.skit-*` classes and Tier 2 tokens; `data-theme="light"` and `data-motion="reduce"` synchronize automatically across Host Views, Core plugins, and external sandboxed iframes.

## Appendix A: Normative Rule ID Index (`STRAT-UIKIT-TRACE-001`)

| Rule ID | Section | Summary |
| :--- | :--- | :--- |
| `STRAT-UIKIT-001` | [1.2](#12-normative-conventions-and-dependencies-strat-uikit-001) | Normative keywords, companion dependencies, and Rule ID immutability. |
| `STRAT-UIKIT-002` | [1.3](#13-frozen-namespace-injection-and-module-isolation-strat-uikit-002) | Subtree isolation, deep immutability, universal `context.ui` injection (7 namespaces), version, and `types/frontend/stratomicon_ui.d.ts` parity. |
| `STRAT-UIKIT-003` | [2.1](#21-safe-dom-construction-and-prototype-hardening-strat-uikit-003) | Forbidden sinks, blocked tags, attribute trimming/filtering, SVG shape allowlist, text-safe children, and finite bounds. |
| `STRAT-UIKIT-004` | [2.2](#22-stylesheet-ownership-token-compliance-and-extensibility-strat-uikit-004) | `.skit-*` stylesheet load order, Tier 2 token exclusivity, `<= 1200` z-index ceiling, `STRAT-UI` metrics, `html[data-motion="reduce"]` parity, and non-destructive extension. |
| `STRAT-UIKIT-005` | [3.1](#31-safe-dom-and-geometry-contextuidom-strat-uikit-005) | Safe DOM construction, class composition, SVG icons, keycaps, editable-target checks, and 17 `dom` helpers. |
| `STRAT-UIKIT-006` | [3.2](#32-theme-tokens-stacking-tiers-and-style-scoping-contextuitheme-strat-uikit-006) | Frozen `UI_TOKENS` (30 tokens including `backdrop` and `scrim`) / `UI_Z_INDEX`, validated `createStyleScope`, active polarity, and batched computed token snapshots. |
| `STRAT-UIKIT-007` | [3.3](#33-composable-ui-components-contextuicomponents-strat-uikit-007) | 25 composable safe-DOM builders including `AbortSignal` teardown, compact options (`size: "sm"`, `compact: true`), `createSearchInput`, `createKeyValueList`, `createChipList`, `createStatusPill`, `createFramedCard`, `createConfigForm`, `createTabs`, `createProgressBar`, `createVirtualGrid`, and `createVirtualList`. |
| `STRAT-UIKIT-008` | [3.4](#34-overlays-contextuioverlays-strat-uikit-008) | Optional-shell overlay controller, `{ actionId, applyToAll }` choices, `"bottom"` popover default, width allowlist, and disposal. |
| `STRAT-UIKIT-009` | [3.5](#35-selection-pointer-drag-and-shortcuts-strat-uikit-009) | Selection engine, generalized pointer drag (opt-in copy mode, 2D auto-scroll), and layout-safe shortcuts with section export. |
| `STRAT-UIKIT-010` | [3.6](#36-reserved-rule-identifier-strat-uikit-010) | Retired identifier (removed `splitWorkspace` in favor of Tile Shell multi-window tiling). |
| `STRAT-UIKIT-TRACE-001` | [Appendix A](#appendix-a-normative-rule-id-index-strat-uikit-trace-001) | Normative Rule ID Index. |
