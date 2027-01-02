# Stratomicon UI Kit Developer Guide (`context.ui`)

Practical recipes for building safe, responsive, Stratomicon-native interfaces with `stratomicon-ui` (`context.ui` v`1.0.0`) inside **verified Core** and **isolated External `<iframe sandbox="allow-scripts">`** Tile Windows.

- **Normative specs:** [`STRAT-UI-KIT`](../specs/strat-ui-kit-spec.md), [`STRAT-UI`](../specs/strat-ui-design-spec.md), [`UI Framework`](../specs/strat-ui-framework-spec.md).
- **Full API reference:** [Shell and Plugin API Reference](shell-and-plugin-api-reference.md#5-built-in-ui-kit-contextui--stratomicon-ui-v100).

## 1. Visual Overview: `context.ui` Inside a Tile Window

![Inside a Tile Window: mini-shell anatomy, STRAT-UI tokens, context.ui, and z-index tiers](../assets/window-mini-shell-and-ui-kit.svg)

Every entrypoint (`ShellPluginContext`, External sandbox `<iframe>`, `NomPluginContext`, `PluginFileHostContext`) receives a deeply frozen `context.ui` backed by host-loaded `stratomicon-ui.css` with automatic Dark/Light/System theme and `html[data-motion="reduce"]` sync.

> [!NOTE]
> Stratomicon uses **one fixed CSS scale** (`--topbar-height: 38px`, `--ribbon-width: 44px`, `14px` body). The host never sets `data-density` on `<html>`; only `data-theme="light"` and `data-motion="reduce"` / `"no-preference"` exist. Never declare `html[data-density]` or `:root[data-density]` (`css_removed_host_density`).

| Namespace | Scope | Key Capabilities ([Spec](../specs/strat-ui-kit-spec.md#3-normative-namespace-contracts)) |
| :--- | :--- | :--- |
| `context.ui.components` | Host Views, Core, External, Handlers | 25 safe-DOM builders: buttons, icon buttons, inputs/selects (`size: "sm"`), `createSearchInput`, textareas, toggles, fields, `createConfigForm`, badges, `createStatusPill`, banners, cards, framed cards, `createKeyValueList`, `createChipList`, list rows, toolbars (`compact`), sections, surfaces, empty states (`compact`), `createTabs`, `createProgressBar`, `createVirtualGrid`, `createVirtualList`. |
| `context.ui.theme` | Host Views, Core, External, Handlers | 30 Tier 2 `UI_TOKENS` (including `backdrop`, `scrim`), `UI_Z_INDEX`, `createStyleScope`, `getActiveTheme`, `tokenVar`, `readThemeSnapshot`, `readToken`. |
| `context.ui.dom` | Host Views, Core, External, Handlers | 17 safe helpers: `createElement`, `appendChildren`, `preserveScrollPosition`, `replaceChildrenSafe`, `composeClasses`, `createSvgIcon`, `createKbdBadge`, `isEditableTarget`, `readBoundingRect`, `clampNumber`, `SVG_NAMESPACE`, `createDisposableScope`, `observeTileVisibility`, `defineNomElement`, `patchNomBlockFields`, `formatByteSize`, `splitVaultPath`. |
| `context.ui.overlays` | Core, External, Handlers | `confirm`, `prompt`, `choose`, `showCustomModal`, `showShortcutsModal`, `showPopover` (delegates to host `shell` or falls back to local Tier 2 overlays). |
| `context.ui.selection` | Core, External, Handlers | Pure state machine: click, `Shift` range, `Ctrl` toggle, cursor moves, marquee hit-test, ordered IDs. |
| `context.ui.shortcuts` | Core, External, Handlers | Shadow-DOM-safe (`composedPath()[0]`) modal-guarded shortcuts exporting sections for `showShortcutsModal`. |
| `context.ui.pointerDrag` | Core, External, Handlers | Pointer-capture drag-and-drop with ghost pill, 2D auto-scroll, `Escape` cancel, click suppression, opt-in `Ctrl` copy mode. |

## 2. Quickstart: Building a Container-Responsive Tile Window

Combine `shell.registerWindowType`, `windowContext.windowShell`, `context.ui.components`, `context.ui.overlays`, and `windowContext.signal` for automatic teardown on close:

```js
export async function activate(context) {
    const { documentObject, globalObject, shell, ui } = context;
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
            const overlay = overlays.createOverlayService({ documentObject, globalObject, shell });

            async function promptNewItem() {
                const title = await overlay.prompt({
                    confirmLabel: "Create",
                    placeholder: "Item title",
                    title: "New item",
                    validate: (v) => (v.length === 0 ? "Title cannot be empty." : null),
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
                mount(drawerContainer) {
                    const search = components.createSearchInput(documentObject, {
                        placeholder: "Filter board...",
                        signal: winSignal,
                        size: "sm",
                    });
                    drawerContainer.replaceChildren(search.root);
                    return () => {
                        search.dispose();
                        drawerContainer.replaceChildren();
                    };
                },
            });

            const root = components.createSurface(documentObject, {
                className: scope.className("window"),
                plane: "workspace",
                children: [
                    components.createToolbar(documentObject, {
                        compact: true,
                        left: [
                            components.createButton(documentObject, {
                                icon: shell.createIcon("file-plus"),
                                label: "New item",
                                onClick: () => void promptNewItem(),
                                signal: winSignal,
                                size: "xs",
                                variant: "primary",
                            }),
                        ],
                        right: [
                            components.createStatusPill(documentObject, {
                                label: "Ready",
                                tone: "success",
                            }).root,
                        ],
                    }),
                    components.createEmptyState(documentObject, {
                        description: "Create an item or tile beside another window.",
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

    return { dispose() { disposeWindowType(); } };
}
```

## 3. Custom Styling, Framed `.nom` Cards, and Canvas/SVG Renderers

### Pattern A: Scoped `<plugin_id>-*` Classes and Container Queries

Layer scoped classes from `ui.theme.createStyleScope("<plugin_id>")` alongside `.skit-*` base classes without overwriting them:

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

Adapt to tile width in `ui/board-view.css` using `@container` and Tier 2 tokens only:

```css
.board-view-window { container-type: inline-size; }
.board-view-lane { min-width: 240px; border-color: var(--border); }
@container (max-width: 520px) { .board-view-lane { min-width: 100%; } }
```

### Pattern B: `.nom` Framed Block Cards (`STRAT-UI-014`)

Pair `nom.onRegisterCardChrome?.("framed")` with `createFramedCard(..., { embeddedInBlockCard: true })` for zero double borders; call `onRegisterCardChrome?.("default")` in edit mode:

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

### Pattern C: Batched Live Tokens for `<canvas>`, SVG, or `ShadowRoot`

Read all Tier 2 tokens in one batched call on mount and on `theme:changed` / `updateNomContext`:

```js
function drawChart(canvas, documentObject, globalObject, ui) {
    const { tokens } = ui.theme.readThemeSnapshot(documentObject, globalObject);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = tokens.surfaceAlt;
    ctx.strokeStyle = tokens.accent;
}
```

## 4. Common Widget & Interaction Recipes

Full normative behavior: [`STRAT-UIKIT-007`](../specs/strat-ui-kit-spec.md#33-composable-ui-components-contextuicomponents-strat-uikit-007) and [`STRAT-UIKIT-009`](../specs/strat-ui-kit-spec.md#35-selection-pointer-drag-and-shortcuts-strat-uikit-009).

| Need | Builder / Helper | Key Options & Return Handle |
| :--- | :--- | :--- |
| **Boolean toggle switch (`STRAT-UI-013`, `019`)** | `createToggle` | Universal pill/bubble switch (`role="switch"`, `.skit-toggle` + `.skit-toggle-thumb`, `@media (forced-colors: active)` styling) for ALL boolean toggles across Settings, toolbars, and drawers; reserve raw `<input type="checkbox">` strictly for `.nom` document task checklists. Returns `{ root, button, isChecked, setChecked, setDisabled }`. |
| **Compact `28px` toolbar (`STRAT-UI-017`)** | `createToolbar`, `createInput`, `createSelect`, `createSearchInput` | `compact: true` on toolbars, `size: "sm"` on inputs/selects/search, `size: "xs"` buttons. |
| **Search box (`STRAT-UI-018`)** | `createSearchInput` | `placeholder`, `size`, `debounceMs`, `onInput`, `onClear`, `signal`. Built-in clear button + `Escape` clear. Returns `{ root, input, clearButton, getValue, setValue, focus, dispose }`. |
| **Inspector metadata (`STRAT-UI-018`)** | `createKeyValueList` | Semantic `<dl>` via `items` (`label`, `value`, `tone?`, `mono?`, `tabular?`, `onCopy?`) + `compact: true`. Returns `{ root, setItems }`. |
| **Tag/filter chips (`STRAT-UI-018`)** | `createChipList` | `items` (`id`, `label`, `tone?`, `active?`, `count?`, `removable?`), `maxVisible` (`+N`), `onSelect`, `onRemove`. Returns `{ root, setItems }`. |
| **Live status pill** | `createStatusPill` | `label`, `tone`, tabular `count`, optional `onClick` (`<button>` vs `<span>`). Returns `{ root, setLabel, setCount, setTone }`. |
| **Schema config form** | `createConfigForm` | `blockRule` (or `activeSchema` + `directive`), `showResetButton`, `debounceMs`, `bindSettings` (auto scope badge). Returns `{ root, getValues, setValues, validate, isValid, resetToDefaults, dispose }`. |
| **Tabs / segmented strip** | `createTabs` | `variant: "tabs" \| "segmented"`, `tabs`, `activeId`, `onChange`, roving `Arrow`/`Home`/`End`. Returns `{ root, getActiveId, setActiveId, dispose }`. |
| **Progress bar** | `createProgressBar` | `value: number \| null` (`null` = indeterminate, frozen under reduced motion), `max`, `tone`, `label`. Returns `{ root, setValue, setLabel, setTone }`. |
| **Large grids / lists** | `createVirtualGrid`, `createVirtualList` | Windowed rAF scroll, DOM-node reuse, `ResizeObserver` columns, `onEvictItem` cleanup, `emptyState`, `dispose()`. |
| **`.nom` elements & visibility** | `defineNomElement`, `observeTileVisibility` | `defineNomElement` forwards `trimMemory()` to `mounted.trimMemory()` and `spec.trimMemory(host, context)` (error-isolated); `observeTileVisibility` pauses hidden tiles and trims buffers after the `15_000 ms` grace timer. |
| **Reorder vs copy drag** | `pointerDrag.createPointerDragController` | Default `enableCopyMode: false`; pass `true` for live `Ctrl` Move/Copy toggle. Use any `sourceZone` and `selection.getSelectedIds(state, visibleIds)` for order. |

## 5. Security and Lifecycle Checklist

1. Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `new Function`; pass plain text to `textContent` or `components.create*`.
2. Never hardcode hex/RGB/HSL UI colors in plugin CSS; use Tier 2 tokens (`UI_TOKENS`) and `.skit-*` classes. Use `createToggle` (`.skit-toggle`, `role="switch"`) for all boolean controls outside `.nom` task checklists.
3. Pass `windowContext.signal` or `context.signal` to every builder listener and `shortcuts.attach(...)`.
4. Call `dispose()` on stateful handles (`overlay`, `dragController`, `search`, `configForm`, `tabs`, `virtualGrid`, `virtualList`) during cleanup, and wire `observeTileVisibility`, `trimMemory()`, `contain: layout paint`, and rAF-coalesced `ResizeObserver` for media/canvas/virtual surfaces.
5. Keep custom plugin overlay `z-index <= 1200` (`UI_Z_INDEX.extensionOverlay`) below Shell modals, switcher, toasts, and context menus, and bound raster canvases to `8192` px per edge and `33,554,432` px area (`~128 MiB` RGBA).
