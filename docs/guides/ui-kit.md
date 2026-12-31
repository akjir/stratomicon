# Stratomicon UI Kit Developer Guide (`context.ui`)

This practical guide shows plugin authors how to build safe, responsive, Stratomicon-native user interfaces using the built-in `stratomicon-ui` library (`context.ui` v`1.0.0`) inside both **verified Core Tile Windows** and **isolated External `<iframe sandbox="allow-scripts">` Tile Windows**.

For normative rules, see [`docs/specs/strat-ui-kit-spec.md`](../specs/strat-ui-kit-spec.md), [`docs/specs/strat-ui-design-spec.md`](../specs/strat-ui-design-spec.md), and [`docs/specs/strat-ui-framework-spec.md`](../specs/strat-ui-framework-spec.md). For the exact signature of every function across all Shell and Plugin APIs, see [Shell and Plugin API Reference](shell-and-plugin-api-reference.md).

## 1. Visual Overview: How `context.ui` Fits Inside a Tile Window

![Inside a Tile Window: mini-shell anatomy, STRAT-UI tokens, context.ui, and z-index tiers](../assets/window-mini-shell-and-ui-kit.svg)

Every plugin entrypoint receives a deeply frozen `context.ui` namespace (`ShellPluginContext` in Core `activate(context)`, sandboxed `<iframe>` `context.ui` in External plugins, `NomPluginContext` in `.nom` entity/block handlers, and `PluginFileHostContext` in file handlers), backed by host-loaded `stratomicon-ui/stratomicon-ui.css` (which automatically honors Dark/Light/System polarity and reduced-motion `html[data-motion="reduce"]` across both Core and External iframes):

> [!NOTE]
> Stratomicon uses **one single fixed interface CSS scale** (`--topbar-height: 38px`, `--ribbon-width: 44px`, `14px` body baseline). There is no interface density toggle and the host never sets `data-density` on `<html>`; only `data-theme="light"` and `data-motion="reduce"` / `"no-preference"` exist on `<html>`. Do not add `html[data-density]` or `:root[data-density]` selectors in plugin stylesheets (`strat-plugin check` rejects them as `css_removed_host_density`).

| Namespace | Available In | Use When You Need |
| :--- | :--- | :--- |
| `context.ui.components` | Host Views, Core, External iframe, Handlers | 25 ready-made safe-DOM builders: buttons, icon buttons, inputs (`size: "sm"`), search inputs (`createSearchInput`), selects (`size: "sm"`), textareas, toggles, fields, schema-driven config forms (`createConfigForm`), badges, status pills (`createStatusPill`), banners, cards, Archetype 5 framed cards, key-value metadata lists (`createKeyValueList`), interactive/removable chip lists (`createChipList`), list rows, toolbars (`compact: true`), sections, surfaces, empty states (`compact: true`), ARIA tabs/segmented strips (`createTabs`), determinate/indeterminate progress bars (`createProgressBar`), responsive windowed virtual grids (`createVirtualGrid`), and windowed virtual lists (`createVirtualList`). |
| `context.ui.theme` | Host Views, Core, External iframe, Handlers | 30 canonical Tier 2 token names (`UI_TOKENS`, including `backdrop` and `scrim`), z-index tiers (`UI_Z_INDEX`), validated plugin class scoping (`createStyleScope`), polarity checks (`getActiveTheme`), `tokenVar`, and live camelCase computed tokens for Canvas/SVG/Shadow DOM (`readThemeSnapshot`, `readToken`). |
| `context.ui.dom` | Host Views, Core, External iframe, Handlers | 16 safe helpers: `createElement` (blocking executable tags and unsafe/ARIA-overriding attributes), `appendChildren`, `replaceChildrenSafe`, `composeClasses`, `createSvgIcon`, `createKbdBadge`, Shadow-DOM-safe `isEditableTarget`, `readBoundingRect`, `clampNumber`, `SVG_NAMESPACE`, plus `createDisposableScope`, `observeTileVisibility`, `defineNomElement`, `patchNomBlockFields`, `formatByteSize`, and `splitVaultPath`. |
| `context.ui.overlays` | Core, External iframe, Handlers | `confirm`, `prompt`, multi-action `choose`, `showCustomModal`, `showShortcutsModal`, and anchored `showPopover` (delegating `confirm`/`prompt` to host `shell` when present, or rendering safe-DOM local overlays inside the window). |
| `context.ui.selection` | Core, External iframe, Handlers | Single click, `Shift` range, `Ctrl` toggle, keyboard cursor navigation, marquee hit-testing, and ordered selected-ID extraction. |
| `context.ui.shortcuts` | Core, External iframe, Handlers | Shadow-DOM-safe (`composedPath()[0]`) window- and modal-guarded keyboard shortcuts that export formatted sections for `overlays.showShortcutsModal`. |
| `context.ui.pointerDrag` | Core, External iframe, Handlers | Pointer-capture drag-and-drop with ghost pill, vertical/horizontal edge auto-scroll, `Escape` cancel, click suppression, and opt-in `Ctrl` copy mode. |

## 2. Quickstart: Building a Container-Responsive Tile Window

Combine `shell.registerWindowType`, `windowContext.windowShell`, `context.ui.components`, `context.ui.overlays`, and `windowContext.signal` so every window cleans up automatically when closed:

```js
export async function activate(context) {
    const { documentObject, globalObject, shell, signal, ui } = context;
    const { components, overlays, theme } = ui;
    const scope = theme.createStyleScope("board-view");

    const disposeWindowType = shell.registerWindowType({
        icon: "columns",
        id: "board-view:main",
        minHeight: 200,
        minWidth: 300,
        title: "Board",
        windowMode: "multi",
        mount(windowContext) {
            const { container, signal: winSignal, windowShell } = windowContext;
            const overlay = overlays.createOverlayService({
                documentObject,
                globalObject,
                shell,
            });

            async function promptNewItem() {
                const title = await overlay.prompt({
                    confirmLabel: "Create",
                    placeholder: "Item title",
                    title: "New item",
                    validate: (value) => (value.length === 0 ? "Title cannot be empty." : null),
                });
                if (title && !winSignal.aborted) {
                    windowShell.setTitle(`Board: ${title}`);
                    shell.notify(`Created "${title}".`, "success");
                }
            }

            const disposeDrawer = windowShell.registerDrawerView("left", {
                default: true,
                icon: "search",
                id: "filters",
                title: "Filters",
                mount(container) {
                    const search = components.createInput(documentObject, {
                        placeholder: "Filter board...",
                        signal: winSignal,
                        type: "search",
                    });
                    container.replaceChildren(search);
                    return () => container.replaceChildren();
                },
            });

            const root = components.createSurface(documentObject, {
                className: scope.className("window"),
                plane: "workspace",
                children: [
                    components.createToolbar(documentObject, {
                        left: [
                            components.createButton(documentObject, {
                                icon: shell.createIcon("file-plus"),
                                label: "New item",
                                onClick: () => void promptNewItem(),
                                signal: winSignal,
                                variant: "primary",
                            }),
                        ],
                        right: [
                            components.createBadge(documentObject, {
                                label: "Ready",
                                tone: "success",
                            }),
                        ],
                    }),
                    components.createEmptyState(documentObject, {
                        description: "Create your first item or drag this tile beside another window.",
                        title: "No items yet",
                    }),
                ],
            });
            container.replaceChildren(root);

            return () => {
                disposeDrawer();
                overlay.dispose();
                container.replaceChildren();
            };
        },
    });

    return {
        dispose() {
            disposeWindowType();
        },
    };
}
```

## 3. Extending with Custom Elements and Preserving Look & Feel

Plugins are never restricted to the built-in component list. Use three patterns so custom elements match Stratomicon's Dark and Light themes and narrow-tile container widths automatically:

### Pattern A: Layer `<plugin_id>-*` Classes and Container Queries onto `.skit-*` Primitives

Every builder accepts `className` and appends it alongside `.skit-*` base classes without overwriting base styles. Generate your class names with `ui.theme.createStyleScope("<plugin_id>")`:

```js
const scope = ui.theme.createStyleScope("board-view");

const laneCard = ui.components.createCard(documentObject, {
    className: scope.className("lane"),
    padding: "sm",
    header: [
        ui.dom.createElement(documentObject, "strong", { textContent: "In progress" }),
        ui.components.createBadge(documentObject, { label: "3", mono: true, tabular: true }),
    ],
    children: customCardNodes,
});
```

In `ui/board-view.css`, adapt to the tile's own width using `@container` and Tier 2 tokens only (never hardcode hex/RGB colors):

```css
.board-view-window {
    container-type: inline-size;
}

.board-view-lane {
    min-width: 240px;
    border-color: var(--border);
}

@container (max-width: 520px) {
    .board-view-lane {
        min-width: 100%;
    }
}
```

### Pattern B: Build Custom `.nom` Framed Block Cards (`STRAT-UI-014`)

Inside a `.nom` `block_handler` Web Component (where `context.shell` is not present), combine `nom.onRegisterCardChrome?.("framed")` with `ui.components.createFramedCard(..., { embeddedInBlockCard: true })` to get exact Archetype 5 parity with zero double borders:

```js
const framed = context.ui.components.createFramedCard(doc, {
    actions: [
        context.ui.components.createButton(doc, {
            label: "Copy",
            onClick: () => copySource(),
            signal: context.signal,
            size: "xs",
            variant: "ghost",
        }),
    ],
    body: customPreviewNode,
    chip: "chart",
    embeddedInBlockCard: true,
    footer: captionText || null,
});
context.nom.onRegisterCardChrome?.("framed");
```

Switch back to `context.nom.onRegisterCardChrome?.("default")` when entering inline edit mode.

### Pattern C: Live Tokens for `<canvas>`, SVG, or `ShadowRoot` Renderers

For custom visuals that cannot use CSS custom properties directly, read all Tier 2 tokens in a single batched call via `ui.theme.readThemeSnapshot(documentObject, globalObject)` on mount and whenever `theme:changed` or `updateNomContext` fires:

```js
function drawChart(canvas, documentObject, globalObject, ui) {
    const { theme, tokens } = ui.theme.readThemeSnapshot(documentObject, globalObject);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = tokens.surfaceAlt;
    ctx.strokeStyle = tokens.accent;
    // Use `theme` ("dark" | "light") if preset adjustments are needed.
}
```

## 4. Search, Metadata, Chips, Status Pills, Config Forms, Tabs, Virtual Lists/Grids, Selection, and Drag

- **Search inputs (`createSearchInput`):** Pass `placeholder`, optional `size: "md" | "sm"` (`28px` compact toolbar baseline per `STRAT-UI-017`), `debounceMs`, `clearLabel`, `onInput`, `onChange`, `onClear`, and `signal`. Renders a monochrome search icon, a clear button hidden while empty, and non-empty `Escape` clearing that stops propagation cleanly. Returns `{ root, input, clearButton, getValue, setValue, focus, dispose }`.
- **Key-value metadata lists (`createKeyValueList`):** Pass `items: [{ label, value, tone?, mono?, tabular?, title?, onCopy?, copyValue?, copyLabel? }]`, optional `compact: true`, and `signal` to render semantic `<dl class="skit-kv-list">` drawer/inspector metadata without hand-rolled grids (`STRAT-UI-018`). Returns `{ root, setItems }`.
- **Interactive and removable chip lists (`createChipList`):** Pass `items: [{ id, label, tone?, active?, count?, removable?, removeLabel?, title? }]`, optional `maxVisible` (`+N` overflow indicator), `emptyLabel`, `onSelect`, `onRemove`, and `signal`. Returns `{ root, setItems }`.
- **Status pills (`createStatusPill`):** Pass `label`, optional `tone` (`"neutral" | "accent" | "success" | "warn" | "danger"`), optional tabular `count`, and optional `onClick` (renders `<button type="button">` when interactive or `<span>` otherwise). Returns `{ root, setLabel, setCount, setTone }`.
- **Compact toolbar and drawer baselines (`STRAT-UI-017`, `STRAT-UI-018`):** Pass `size: "sm"` on `createInput`, `createSelect`, and `createSearchInput` alongside `compact: true` on `createToolbar` to align all compact toolbar rows to `28px`, and pass `compact: true` on `createEmptyState` and `createKeyValueList` inside drawers and narrow inspector panes.
- **Schema-driven config forms (`createConfigForm`):** Pass a `STRAT-RULESET` `blockRule` directly (or `activeSchema` + `directive`) to auto-generate typed `.skit-*` controls across all 13 `STRAT-RULESET` primitive types with live client-side validation, inline `.skit-field-error` feedback, defaults, optional `showResetButton`, optional `debounceMs`, and optional `bindSettings: { settings, bucket?, global?, view?, debounceMs? }` hydration/persistence/watch binding (which also renders an automatic `"Synced with vault"`, `"This vault (local)"`, or `"This device"` scope badge). Returns `{ root, getValues, setValues, validate, isValid, resetToDefaults, dispose }`.
- **ARIA tabs and segmented controls (`createTabs`):** Pass `tabs: [{ id, label, icon?, badge?, disabled? }]`, optional `variant: "tabs" | "segmented"`, `activeId`, `onChange(id)`, and `signal`. Supports roving `tabindex` (`ArrowLeft`/`ArrowRight`/`Home`/`End`, skipping disabled tabs) and returns `{ root, getActiveId, setActiveId, dispose }`.
- **Progress bars (`createProgressBar`):** Pass `value: number | null` (`null`/`undefined` renders indeterminate sweep, frozen cleanly under `prefers-reduced-motion` and `html[data-motion="reduce"]`), optional `max` (default `100`), `tone` (`"accent" | "success" | "warn" | "danger"`), and `label`. Returns `{ root, setValue, setLabel, setTone }`.
- **Windowed virtual grids (`createVirtualGrid`):** Pass `items`, `itemHeight` (a positive pixel number or `(columnWidth) => number`), `minColumnWidth` (or `itemWidth`, default `180`), optional `gap` (default `12`), `overscanRows` (default `2`), `renderItem(item, index)`, optional `onEvictItem(item, index, node)` for per-cell resource cleanup, optional `onMetricsChange(metrics)`, `emptyState`, and `signal` to render only visible rows with responsive `ResizeObserver` column recalculation, `requestAnimationFrame` scroll coalescing, and mounted cell DOM-node reuse. Returns `{ root, setItems, setLayout, scrollToIndex, refresh, getVisibleRange, getGridMetrics, dispose }`.
- **Windowed virtual lists (`createVirtualList`):** Pass `items`, `itemHeight` (default `32`), `renderItem(item, index)`, optional `overscan` (default `4`), `emptyState`, and `signal` to render only visible rows via one spacer, `transform: translateY(...)`, `requestAnimationFrame` scroll coalescing, and row DOM-node reuse across incremental scrolls. Returns `{ root, setItems, scrollToIndex, refresh, getVisibleRange, dispose }`.
- **Reorder-only drag (default):** Leave `enableCopyMode` unset (`false`). Holding `Control` does not toggle copy mode, and the ghost stays minimal unless your `resolveDropTarget` returns a `label`.
- **Move/Copy drag (opt-in):** Pass `enableCopyMode: true` (plus optional `modeLabels: { move: "Move", copy: "Copy" }`) to enable live `Control` toggling and `.skit-drag-ghost-copy` feedback.
- **Arbitrary zones:** Pass any `sourceZone` identifier (such as `"lane-todo"`, `"left"`, or `"sidebar"`).
- **Ordered selected IDs:** Call `ui.selection.getSelectedIds(selectionState, visibleIds)` to extract selected IDs in display order when starting a multi-item drag.

## 5. Security and Lifecycle Checklist

Before publishing a plugin built on `context.ui`:

1. Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `new Function`; pass plain text to `textContent` or `components.create*` options.
2. Never hardcode hex/RGB/HSL UI colors in plugin CSS; use Tier 2 tokens (`UI_TOKENS`) and `.skit-*` base classes.
3. Pass `windowContext.signal` (for per-window listeners) or `context.signal` (for plugin-wide listeners) to every `components.create*` event handler and `shortcuts.attach(...)`.
4. Call `dispose()` on stateful helpers (`overlay`, `dragController`, `configForm`, `tabs`, `virtualGrid`, `virtualList`) inside your window or plugin cleanup hook.
5. Keep `z-index` on custom plugin overlays within `<= 1200` (`UI_Z_INDEX.extensionOverlay`) so Shell modals, Fast Switcher, toasts, and context menus always layer cleanly above plugin chrome.
