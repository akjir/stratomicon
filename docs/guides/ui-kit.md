# Stratomicon UI Kit Developer Guide (`context.ui`)

This practical guide shows plugin authors how to build safe, responsive, Stratomicon-native user interfaces using the built-in `stratomicon-ui` library (`context.ui` v`1.0.0`) and how to extend it cleanly with custom elements that preserve Stratomicon's Dark and Light look and feel.

For normative rules, see [`docs/specs/strat-ui-kit-spec-0.1.0-draft.md`](../specs/strat-ui-kit-spec-0.1.0-draft.md), [`docs/specs/strat-ui-design-spec-0.1.0-draft.md`](../specs/strat-ui-design-spec-0.1.0-draft.md), and [`docs/specs/strat-ui-framework-spec-0.2.0-draft.md`](../specs/strat-ui-framework-spec-0.2.0-draft.md).

## 1. What `context.ui` Gives You

Every plugin entrypoint receives the exact same deeply frozen `context.ui` namespace (`ShellPluginContext` in `activate(context)`, `NomPluginContext` in `.nom` entity/block handlers, and `PluginFileHostContext` in file handlers), backed by host-loaded `stratomicon-ui/stratomicon-ui.css`:

| Namespace | Use when you need |
| :--- | :--- |
| `context.ui.components` | Ready-made buttons, icon buttons, inputs, selects, textareas, toggles, fields, badges, banners, cards, Archetype 5 framed cards, list rows, toolbars, sections, surfaces, and empty states. |
| `context.ui.theme` | Canonical Tier 2 token names (`UI_TOKENS`), z-index tiers (`UI_Z_INDEX`), validated plugin class scoping (`createStyleScope`), polarity checks (`getActiveTheme`), and live computed tokens for Canvas/SVG/Shadow DOM (`readThemeSnapshot`, `readToken`). |
| `context.ui.dom` | Safe DOM node builders (`createElement`, `appendChildren`, `replaceChildrenSafe`, `composeClasses`, `createSvgIcon`, `createKbdBadge`, `isEditableTarget`, `readBoundingRect`, `clampNumber`). |
| `context.ui.overlays` | `confirm`, `prompt`, multi-action `choose`, `showCustomModal`, `showShortcutsModal`, and anchored `showPopover` (delegating to `context.shell` when present, or falling back safely inside `.nom` and file handlers without `shell`). |
| `context.ui.selection` | Single click, `Shift` range, `Ctrl` toggle, keyboard cursor navigation, marquee hit-testing, and ordered selected-ID extraction. |
| `context.ui.pointerDrag` | Pointer-capture drag-and-drop with ghost pill, vertical/horizontal edge auto-scroll, `Escape` cancel, click suppression, and opt-in `Ctrl` copy mode. |
| `context.ui.shortcuts` | Viewport- and modal-guarded keyboard shortcuts that automatically export formatted sections for `overlays.showShortcutsModal`. |
| `context.ui.splitWorkspace` | Domain-agnostic dual-pane split and tabbed workspace state compatible with `shell.setTabsState(...)` and custom plugin tab/history state. |

## 2. Quickstart: Building a Plugin Viewport

Use `context.ui.components`, `context.ui.overlays`, `context.ui.shortcuts`, and `context.ui.theme` together with `context.signal` so all listeners tear down automatically on plugin unload:

```js
export async function activate(context) {
    const { documentObject, globalObject, shell, signal, ui } = context;
    const { components, overlays, shortcuts, theme } = ui;
    const scope = theme.createStyleScope("board-view");

    const overlay = overlays.createOverlayService({
        documentObject,
        globalObject,
        shell,
    });

    const shortcutManager = shortcuts.createShortcutManager({
        bindings: [
            {
                action: () => promptNewItem(),
                combo: "Ctrl+Shift+N",
                description: "Create new item",
                section: "Items",
            },
            {
                action: () =>
                    overlay.showShortcutsModal("Keyboard shortcuts", shortcutManager.getSections()),
                combo: "?",
                description: "Show keyboard shortcuts",
                section: "View",
            },
        ],
        isActive: () => shell.getActiveViewportId() === "board-vp",
        isSuspended: () => Boolean(shell.isModalOpen?.()) || overlay.isModalOpen(),
    });
    shortcutManager.attach(documentObject, signal);

    async function promptNewItem() {
        const title = await overlay.prompt({
            confirmLabel: "Create",
            placeholder: "Item title",
            title: "New item",
            validate: (value) => (value.length === 0 ? "Title cannot be empty." : null),
        });
        if (title) {
            shell.setStatus(`Created "${title}".`, "success");
        }
    }

    const disposeViewport = shell.registerViewport({
        id: "board-vp",
        title: "Board",
        mount({ container }) {
            const mountAbort = new AbortController();
            const root = components.createSurface(documentObject, {
                className: scope.className("viewport"),
                plane: "workspace",
                children: [
                    components.createToolbar(documentObject, {
                        left: [
                            components.createButton(documentObject, {
                                icon: shell.createIcon("file-plus"),
                                label: "New item",
                                onClick: () => promptNewItem(),
                                signal: mountAbort.signal,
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
                        description: "Create your first item or press ? for keyboard shortcuts.",
                        title: "No items yet",
                    }),
                ],
            });
            container.replaceChildren(root);
            return () => mountAbort.abort();
        },
    });

    return {
        dispose() {
            overlay.dispose();
            disposeViewport();
        },
    };
}
```

## 3. Extending with Custom Elements and Preserving Look & Feel

Plugins are never restricted to the built-in component list. Use three simple patterns so custom elements match Stratomicon's Dark and Light themes automatically:

### Pattern A: Layer `<plugin_id>-*` Classes onto `.skit-*` Primitives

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

In `ui/board-view.css`, customize layout and spacing using Tier 2 tokens only (never hardcode hex/RGB colors):

```css
.board-view-lane {
    min-width: 280px;
    max-width: 340px;
    border-color: var(--border);
}

.board-view-lane-drop {
    border-color: var(--accent);
    background: var(--accent-soft);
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

## 4. Domain-Agnostic Split Workspace (`context.ui.splitWorkspace`)

`splitWorkspace` stores only generic locations (`key`, `kind`, `title`, `tooltip`, `icon`, `data`) and delegates all domain-specific tab state to your hooks:

```js
const workspace = ui.splitWorkspace.createSplitWorkspace(
    { key: "view:inbox", kind: "list", title: "Inbox", icon: "list" },
    {
        createTabState: () => ({ filter: "", sortBy: "updated" }),
        cloneTabState: (state) => ({ ...state }),
        onNavigateTab: (tab, _location, reason) => {
            if (reason === "navigate") {
                tab.state.filter = "";
            }
        },
        tabIdPrefix: "my-plugin-tab",
    }
);

// Remember arbitrary per-history state (scroll position, focused card ID, etc.).
ui.splitWorkspace.setHistoryState(workspace, "left", { focusedId: "card-7", scrollTop: 240 });

// Project directly to shell.setTabsState(...) with custom dirty/icon/closable badges.
shell.setTabsState(
    ui.splitWorkspace.buildShellTabsPayload(workspace, {
        mapTab: (tab) => ({ dirty: Boolean(tab.state.hasUnsavedDraft) }),
        onActivate: (paneId, tabId) => {
            ui.splitWorkspace.activateTab(workspace, paneId, tabId);
            render();
        },
        onClose: (paneId, tabId) => {
            const { splitChanged } = ui.splitWorkspace.closeTab(workspace, paneId, tabId);
            if (splitChanged) {
                shell.setViewportSplit(workspace.split);
            }
            render();
        },
        onMoveTab: (moveRequest) => {
            const { splitChanged } = ui.splitWorkspace.moveTab(workspace, moveRequest);
            if (splitChanged) {
                shell.setViewportSplit(workspace.split, { focusPane: workspace.focusedPaneId });
            }
            render();
        },
        onNewTab: (paneId) => {
            ui.splitWorkspace.openTab(workspace, paneId);
            render();
        },
    })
);
// Persist and restore split tabs cleanly with `context.state.registerProvider(...)`.
context.state.registerProvider({
    version: 1,
    capture: () => ui.splitWorkspace.serializeSplitWorkspace(workspace),
    restore(entry) {
        const hydrated = ui.splitWorkspace.hydrateSplitWorkspace(entry?.data, defaultLocation, {
            reconcileLocation: (location) => (isKnownView(location.key) ? location : null),
        });
        if (!hydrated) {
            return false;
        }
        workspace = hydrated;
        shell.setViewportSplit(workspace.split, { focusPane: workspace.focusedPaneId });
        render();
        return true;
    },
    resetToDefault() {
        workspace = createDefaultWorkspace();
        shell.setViewportSplit(false);
        render();
    },
});
```

## 5. Multi-Selection and Generalized Pointer Drag

- **Reorder-only drag (default):** Leave `enableCopyMode` unset (`false`). Holding `Control` does not toggle copy mode, and the ghost stays minimal unless your `resolveDropTarget` returns a `label`.
- **Move/Copy drag (opt-in):** Pass `enableCopyMode: true` (plus optional `modeLabels: { move: "Move", copy: "Copy" }`) to enable live `Control` toggling and `.skit-drag-ghost-copy` feedback.
- **Arbitrary zones:** Pass any `sourceZone` identifier (such as `"lane-todo"`, `"left"`, or `"sidebar"`).
- **Ordered selected IDs:** Call `ui.selection.getSelectedIds(selectionState, visibleIds)` to extract selected IDs in display order when starting a multi-item drag.

## 6. Security and Lifecycle Checklist

Before publishing a plugin built on `context.ui`:

1. Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or `new Function`; pass plain text to `textContent` or `components.create*` options.
2. Never hardcode hex/RGB/HSL UI colors in plugin CSS; use Tier 2 tokens (`UI_TOKENS`) and `.skit-*` base classes.
3. Pass `context.signal` (or a per-mount child `AbortController.signal`) to every `components.create*` event handler and `shortcuts.attach(...)`.
4. Call `overlay.dispose()` and `dragController.dispose()` inside your plugin's `dispose()` hook.
5. Keep `z-index` on custom plugin overlays within `<= 1200` (`UI_Z_INDEX.extensionOverlay`) so Shell modals and context menus always layer cleanly above plugin chrome.
