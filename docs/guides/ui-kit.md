# Stratomicon UI Kit Developer Guide (`context.ui`)

This practical guide shows plugin authors how to build safe, responsive, Stratomicon-native user interfaces using the built-in `stratomicon-ui` library (`context.ui` v`1.0.0`) inside both **verified Core Tile Windows** and **isolated External `<iframe sandbox="allow-scripts">` Tile Windows**.

For normative rules, see [`docs/specs/strat-ui-kit-spec-0.1.0-draft.md`](../specs/strat-ui-kit-spec-0.1.0-draft.md), [`docs/specs/strat-ui-design-spec-0.1.0-draft.md`](../specs/strat-ui-design-spec-0.1.0-draft.md), and [`docs/specs/strat-ui-framework-spec-0.2.0-draft.md`](../specs/strat-ui-framework-spec-0.2.0-draft.md).

## 1. Visual Overview: How `context.ui` Fits Inside a Tile Window

```mermaid
flowchart TB
    subgraph Tile["Tile Window (WindowShell: isolation: isolate)"]
        Hdr["Window Header (31px / 40px touch)\nTitle, dirty dot, drawer toggles, overflow ⋮"]
        subgraph Body["Window Body (@container tile-window-body)"]
            LD["Optional Left Drawer\n(context.ui components)"]
            Center["Central Surface\n(context.ui components + custom <plugin_id>-* UI)"]
            RD["Optional Right Drawer\n(context.ui components)"]
        end
        BD["Optional Bottom Drawer\n(context.ui components)"]
    end

    Tokens["STRAT-UI Tier 2 CSS Tokens\n(--bg, --surface, --surface-alt, --accent, ...)"] --> Tile
    Skit["stratomicon-ui.css (.skit-*)\nLoaded on Host & Injected into External iframes"] --> Body
```

Every plugin entrypoint receives a deeply frozen `context.ui` namespace (`ShellPluginContext` in Core `activate(context)`, sandboxed `<iframe>` `context.ui` in External plugins, `NomPluginContext` in `.nom` entity/block handlers, and `PluginFileHostContext` in file handlers), backed by host-loaded `stratomicon-ui/stratomicon-ui.css`:

| Namespace | Available In | Use When You Need |
| :--- | :--- | :--- |
| `context.ui.components` | Core, External iframe, Handlers | Ready-made buttons, icon buttons, inputs, selects, textareas, toggles, fields, badges, banners, cards, Archetype 5 framed cards, list rows, toolbars, sections, surfaces, and empty states. |
| `context.ui.theme` | Core, External iframe, Handlers | Canonical Tier 2 token names (`UI_TOKENS`), z-index tiers (`UI_Z_INDEX`), validated plugin class scoping (`createStyleScope`), polarity checks (`getActiveTheme`), and live computed tokens for Canvas/SVG/Shadow DOM (`readThemeSnapshot`, `readToken`). |
| `context.ui.dom` | Core, External iframe, Handlers | Safe DOM node builders (`createElement`, `appendChildren`, `replaceChildrenSafe`, `composeClasses`, `createSvgIcon`, `createKbdBadge`, `isEditableTarget`, `readBoundingRect`, `clampNumber`). |
| `context.ui.overlays` | Core, External iframe, Handlers | `confirm`, `prompt`, multi-action `choose`, `showCustomModal`, `showShortcutsModal`, and anchored `showPopover` (delegating `confirm`/`prompt` to host `shell` when present, or rendering safe-DOM local overlays inside the window). |
| `context.ui.selection` | Core, External iframe, Handlers | Single click, `Shift` range, `Ctrl` toggle, keyboard cursor navigation, marquee hit-testing, and ordered selected-ID extraction. |
| `context.ui.shortcuts` | Core, External iframe, Handlers | Window- and modal-guarded keyboard shortcuts that export formatted sections for `overlays.showShortcutsModal`. |
| `context.ui.pointerDrag` | Core, Handlers | Pointer-capture drag-and-drop with ghost pill, vertical/horizontal edge auto-scroll, `Escape` cancel, click suppression, and opt-in `Ctrl` copy mode. |
| `context.ui.splitWorkspace` | Core, Handlers | Optional domain-agnostic internal tab and navigation-history state machine inside a plugin window's central surface. |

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

## 4. In-Window Tabbed State (`context.ui.splitWorkspace`)

Because outer window tiling is managed by the Fractal Tile Shell, plugins no longer project tabs into a global Titlebar. When a plugin wants internal tabs inside its own central surface (for example document tabs inside a workspace window), `context.ui.splitWorkspace` provides a pure, domain-agnostic tab and history state machine storing only generic `{ key, kind, title, tooltip, icon, data }` locations plus serialization helpers (`serializeSplitWorkspace` / `hydrateSplitWorkspace`).

## 5. Multi-Selection and Generalized Pointer Drag

- **Reorder-only drag (default):** Leave `enableCopyMode` unset (`false`). Holding `Control` does not toggle copy mode, and the ghost stays minimal unless your `resolveDropTarget` returns a `label`.
- **Move/Copy drag (opt-in):** Pass `enableCopyMode: true` (plus optional `modeLabels: { move: "Move", copy: "Copy" }`) to enable live `Control` toggling and `.skit-drag-ghost-copy` feedback.
- **Arbitrary zones:** Pass any `sourceZone` identifier (such as `"lane-todo"`, `"left"`, or `"sidebar"`).
- **Ordered selected IDs:** Call `ui.selection.getSelectedIds(selectionState, visibleIds)` to extract selected IDs in display order when starting a multi-item drag.

## 6. Security and Lifecycle Checklist

Before publishing a plugin built on `context.ui`:

1. Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `new Function`; pass plain text to `textContent` or `components.create*` options.
2. Never hardcode hex/RGB/HSL UI colors in plugin CSS; use Tier 2 tokens (`UI_TOKENS`) and `.skit-*` base classes.
3. Pass `windowContext.signal` (for per-window listeners) or `context.signal` (for plugin-wide listeners) to every `components.create*` event handler and `shortcuts.attach(...)`.
4. Call `overlay.dispose()` and `dragController.dispose()` inside your window or plugin cleanup hook.
5. Keep `z-index` on custom plugin overlays within `<= 1200` (`UI_Z_INDEX.extensionOverlay`) so Shell modals, Fast Switcher, toasts, and context menus always layer cleanly above plugin chrome.
