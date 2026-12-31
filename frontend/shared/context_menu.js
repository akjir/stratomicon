// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable safe-DOM custom context menu controller with cascading submenus owned by the App Shell.
 */

import { budgetContextMenuItems, normalizeMenuItems } from "./context_menu_budget.js";
import { restoreFocusSafely } from "./dom.js";
import { createShellIcon } from "./icons.js";

const ESTIMATED_ITEM_HEIGHT_PX = 30;
const ESTIMATED_MENU_WIDTH_PX = 220;
const MAX_SUBMENU_DEPTH = 4;
const MENU_MARGIN_PX = 8;
const SUBMENU_OVERLAP_PX = 2;

export { budgetContextMenuItems };

/**
 * Creates a reusable, leak-free custom context menu attached to `documentObject.body`.
 * @param {{ documentObject: Document, globalObject?: StratomiconGlobalObject, onError?: ((topic: string, error: unknown) => void) | null, onOpenStateChange?: (isOpen: boolean) => void }} options Controller options.
 * @returns {ContextMenuController & { closeForOwner: (ownerPluginId: string | null) => void, open: (clientX: number, clientY: number, items: ContextMenuItem[], ownerPluginId?: string | null) => void }}
 */
export function createContextMenu(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const onError = typeof options.onError === "function" ? options.onError : null;
    const onOpenStateChange =
        typeof options.onOpenStateChange === "function" ? options.onOpenStateChange : null;

    const reportError = (topic, error) => {
        if (onError === null) {
            return;
        }
        try {
            onError(topic, error);
        } catch {
            // Isolate diagnostic reporter failures from context menu execution.
        }
    };

    const rootMenuElement = documentObject.createElement("div");
    rootMenuElement.className = "context-menu";
    rootMenuElement.tabIndex = -1;
    rootMenuElement.setAttribute("role", "menu");
    rootMenuElement.setAttribute("aria-label", "Context menu");
    rootMenuElement.hidden = true;
    if (documentObject.body) {
        documentObject.body.appendChild(rootMenuElement);
    }

    /** @type {{ ownerPluginId: string | null, panels: Array<{ actionEntries: Array<{ button: HTMLButtonElement, children: Array<ContextMenuItem> | null, item: ContextMenuItem }>, activeIndex: number, element: HTMLElement, parentButton: HTMLButtonElement | null }>, previousActiveElement: HTMLElement | null }} */
    const state = {
        ownerPluginId: null,
        panels: [],
        previousActiveElement: null,
    };

    const closeSubmenusFrom = (startDepth) => {
        while (state.panels.length > startDepth) {
            const popped = state.panels.pop();
            if (!popped) {
                break;
            }
            if (popped.parentButton) {
                popped.parentButton.setAttribute("aria-expanded", "false");
            }
            if (popped.element !== rootMenuElement && popped.element.parentNode) {
                popped.element.parentNode.removeChild(popped.element);
            }
        }
    };

    const closeInternal = (restoreFocus) => {
        const wasOpen = !rootMenuElement.hidden;
        closeSubmenusFrom(0);
        state.ownerPluginId = null;
        rootMenuElement.hidden = true;
        rootMenuElement.replaceChildren();
        const restoreTarget = state.previousActiveElement;
        state.previousActiveElement = null;
        if (wasOpen && restoreFocus && restoreTarget !== null) {
            restoreFocusSafely(restoreTarget);
        }
        if (wasOpen) {
            onOpenStateChange?.(false);
        }
    };

    const close = () => closeInternal(true);

    const closeForOwner = (ownerPluginId) => {
        if (
            !rootMenuElement.hidden &&
            typeof ownerPluginId === "string" &&
            ownerPluginId.length > 0 &&
            state.ownerPluginId === ownerPluginId
        ) {
            close();
        }
    };

    const highlightPanelIndex = (panel, nextIndex) => {
        if (!panel || panel.actionEntries.length === 0) {
            if (panel) {
                panel.activeIndex = -1;
            }
            return;
        }
        panel.activeIndex = nextIndex;
        panel.actionEntries.forEach((entry, index) => {
            entry.button.classList.toggle("context-menu-item-active", index === nextIndex);
        });
        const activeEntry = panel.actionEntries[nextIndex] ?? null;
        if (activeEntry !== null && typeof activeEntry.button.focus === "function") {
            activeEntry.button.focus();
        }
    };

    const openSubmenu = (parentDepth, parentButton, childItems, focusFirst) => {
        const nextDepth = parentDepth + 1;
        if (nextDepth >= MAX_SUBMENU_DEPTH) {
            return null;
        }
        const cleanedChildren = normalizeMenuItems(childItems);
        if (cleanedChildren.length === 0) {
            return null;
        }
        closeSubmenusFrom(nextDepth);

        const submenuElement = documentObject.createElement("div");
        submenuElement.className = "context-menu context-menu-submenu";
        submenuElement.tabIndex = -1;
        submenuElement.setAttribute("role", "menu");
        submenuElement.setAttribute("aria-label", parentButton.textContent || "Submenu");
        if (documentObject.body) {
            documentObject.body.appendChild(submenuElement);
        }

        const panel = populateMenuPanel(submenuElement, cleanedChildren, nextDepth, parentButton);
        state.panels.push(panel);
        parentButton.setAttribute("aria-expanded", "true");
        positionSubmenuPanel(submenuElement, parentButton, cleanedChildren.length, globalObject);
        if (focusFirst && panel.actionEntries.length > 0) {
            highlightPanelIndex(panel, 0);
        }
        return panel;
    };

    const populateMenuPanel = (panelElement, cleanedItems, depth, parentButton) => {
        const fragment = documentObject.createDocumentFragment();
        const actionEntries = [];

        for (const item of cleanedItems) {
            if (item.type === "separator") {
                const divider = documentObject.createElement("div");
                divider.className = "context-menu-separator";
                divider.setAttribute("role", "separator");
                fragment.appendChild(divider);
                continue;
            }

            const cleanedChildren = hasSubmenuChildren(item, depth)
                ? normalizeMenuItems(item.children)
                : null;
            const hasChildren = cleanedChildren !== null && cleanedChildren.length > 0;
            const actionIndex = actionEntries.length;

            const button = buildMenuItemButton(documentObject, item, hasChildren, () => {
                if (item.disabled) {
                    return;
                }
                if (hasChildren) {
                    openSubmenu(depth, button, cleanedChildren, true);
                    return;
                }
                close();
                if (typeof item.onSelect === "function") {
                    try {
                        item.onSelect();
                    } catch (error) {
                        reportError(`context_menu.select:${item.actionId ?? item.label ?? ""}`, error);
                    }
                }
            });

            if (!item.disabled) {
                button.addEventListener("focus", () => {
                    const currentPanel = state.panels[depth] ?? null;
                    if (currentPanel) {
                        currentPanel.activeIndex = actionIndex;
                    }
                });
                button.addEventListener("mouseenter", () => {
                    const currentPanel = state.panels[depth] ?? null;
                    if (!currentPanel) {
                        return;
                    }
                    highlightPanelIndex(currentPanel, actionIndex);
                    if (hasChildren) {
                        openSubmenu(depth, button, cleanedChildren, false);
                    } else {
                        closeSubmenusFrom(depth + 1);
                    }
                });
                actionEntries.push({
                    button,
                    children: hasChildren ? cleanedChildren : null,
                    item,
                });
            }
            fragment.appendChild(button);
        }

        panelElement.replaceChildren(fragment);
        return {
            actionEntries,
            activeIndex: -1,
            element: panelElement,
            parentButton,
        };
    };

    /**
     * @param {number} clientX
     * @param {number} clientY
     * @param {Array<ContextMenuItem>} rawItems
     * @param {string | null} [ownerPluginId]
     */
    const open = (clientX, clientY, rawItems, ownerPluginId = null) => {
        const cleanedItems = normalizeMenuItems(rawItems);
        if (cleanedItems.length === 0) {
            closeInternal(false);
            return;
        }

        const wasHidden = rootMenuElement.hidden;
        if (wasHidden) {
            const activeElement = /** @type {HTMLElement | null} */ (
                documentObject.activeElement ?? null
            );
            state.previousActiveElement =
                activeElement !== null && !containsNode(activeElement) ? activeElement : null;
        }
        closeSubmenusFrom(0);
        state.ownerPluginId =
            typeof ownerPluginId === "string" && ownerPluginId.length > 0 ? ownerPluginId : null;
        const rootPanel = populateMenuPanel(rootMenuElement, cleanedItems, 0, null);
        state.panels = [rootPanel];
        rootMenuElement.hidden = false;
        positionContextMenu(rootMenuElement, clientX, clientY, cleanedItems.length, globalObject);
        if (typeof rootMenuElement.focus === "function") {
            rootMenuElement.focus({ preventScroll: true });
        }
        if (wasHidden) {
            onOpenStateChange?.(true);
        }
    };

    const containsNode = (node) => {
        if (node === null || node === undefined) {
            return false;
        }
        if (rootMenuElement.contains(node)) {
            return true;
        }
        return state.panels.some((panel) => panel.element.contains(node));
    };

    const handlePointerDown = (event) => {
        if (rootMenuElement.hidden || containsNode(event.target)) {
            return;
        }
        close();
    };

    const handleKeyDown = (event) => {
        if (event.defaultPrevented || rootMenuElement.hidden || state.panels.length === 0) {
            return;
        }
        if (event.ctrlKey || event.altKey || event.metaKey) {
            return;
        }
        const stopHandledEvent = () => {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
        };
        const activeDepth = state.panels.length - 1;
        const activePanel = state.panels[activeDepth];
        if (event.key === "Escape" || event.key === "Tab") {
            stopHandledEvent();
            closeInternal(true);
            return;
        }
        if (event.key === "ArrowDown" && activePanel.actionEntries.length > 0) {
            stopHandledEvent();
            highlightPanelIndex(activePanel, (activePanel.activeIndex + 1) % activePanel.actionEntries.length);
            return;
        }
        if (event.key === "ArrowUp" && activePanel.actionEntries.length > 0) {
            stopHandledEvent();
            const nextIndex =
                activePanel.activeIndex <= 0
                    ? activePanel.actionEntries.length - 1
                    : activePanel.activeIndex - 1;
            highlightPanelIndex(activePanel, nextIndex);
            return;
        }
        if (event.key === "Home" && activePanel.actionEntries.length > 0) {
            stopHandledEvent();
            highlightPanelIndex(activePanel, 0);
            return;
        }
        if (event.key === "End" && activePanel.actionEntries.length > 0) {
            stopHandledEvent();
            highlightPanelIndex(activePanel, activePanel.actionEntries.length - 1);
            return;
        }
        if (event.key === "ArrowRight") {
            let activeIndex = activePanel.activeIndex;
            if (activeIndex < 0 && documentObject.activeElement) {
                activeIndex = activePanel.actionEntries.findIndex(
                    (entry) => entry.button === documentObject.activeElement
                );
            }
            const activeEntry = activePanel.actionEntries[activeIndex] ?? null;
            if (activeEntry && activeEntry.children) {
                activePanel.activeIndex = activeIndex;
                stopHandledEvent();
                openSubmenu(activeDepth, activeEntry.button, activeEntry.children, true);
            }
            return;
        }
        if (event.key === "ArrowLeft" && activeDepth > 0) {
            stopHandledEvent();
            const parentButton = activePanel.parentButton;
            closeSubmenusFrom(activeDepth);
            if (parentButton && typeof parentButton.focus === "function") {
                parentButton.focus();
            }
            return;
        }
        if ((event.key === "Enter" || event.key === " ") && activePanel.activeIndex >= 0) {
            const activeEntry = activePanel.actionEntries[activePanel.activeIndex] ?? null;
            if (!activeEntry) {
                return;
            }
            stopHandledEvent();
            triggerButtonActivation(activeEntry.button);
        }
    };

    const handleDismissEvent = () => {
        if (!rootMenuElement.hidden) {
            close();
        }
    };

    const handleScrollDismiss = (event) => {
        if (rootMenuElement.hidden || containsNode(event?.target)) {
            return;
        }
        close();
    };

    documentObject.addEventListener("mousedown", handlePointerDown, true);
    documentObject.addEventListener("keydown", handleKeyDown, true);
    documentObject.addEventListener("scroll", handleScrollDismiss, { capture: true, passive: true });
    if (typeof globalObject.addEventListener === "function") {
        globalObject.addEventListener("resize", handleDismissEvent);
        globalObject.addEventListener("blur", handleDismissEvent);
    }

    return {
        close,
        closeForOwner,
        containsNode,
        dispose() {
            closeInternal(false);
            documentObject.removeEventListener("mousedown", handlePointerDown, true);
            documentObject.removeEventListener("keydown", handleKeyDown, true);
            documentObject.removeEventListener("scroll", handleScrollDismiss, true);
            if (typeof globalObject.removeEventListener === "function") {
                globalObject.removeEventListener("resize", handleDismissEvent);
                globalObject.removeEventListener("blur", handleDismissEvent);
            }
            if (rootMenuElement.parentNode) {
                rootMenuElement.parentNode.removeChild(rootMenuElement);
            }
        },
        isOpen() {
            return !rootMenuElement.hidden;
        },
        open,
    };
}

/**
 * Creates one clickable menu item button without using HTML string interpolation.
 * @param {Document} documentObject DOM document factory.
 * @param {{ actionId?: string, checked?: boolean, danger?: boolean, disabled?: boolean, icon?: string, label: string, shortcut?: string }} item Menu item descriptor.
 * @param {boolean} hasSubmenu True when the item opens a cascading submenu.
 * @param {() => void} onActivate Click callback.
 * @returns {HTMLButtonElement}
 */
function buildMenuItemButton(documentObject, item, hasSubmenu, onActivate) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = item.danger
        ? "context-menu-item context-menu-item-danger"
        : "context-menu-item";
    button.setAttribute("role", "menuitem");
    if (typeof item.actionId === "string" && item.actionId.length > 0) {
        button.dataset.actionId = item.actionId;
    }
    button.disabled = Boolean(item.disabled);
    if (hasSubmenu) {
        button.setAttribute("aria-haspopup", "menu");
        button.setAttribute("aria-expanded", "false");
    }

    const mainSpan = documentObject.createElement("span");
    mainSpan.className = "context-menu-main";
    if (typeof item.icon === "string" && item.icon.length > 0) {
        mainSpan.appendChild(createShellIcon(documentObject, item.icon, "ui-icon-xs context-menu-icon"));
    }

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "context-menu-label";
    labelSpan.textContent = item.label;
    mainSpan.appendChild(labelSpan);
    button.appendChild(mainSpan);

    if (hasSubmenu) {
        button.appendChild(
            createShellIcon(documentObject, "chevron-right", "ui-icon-xs context-menu-submenu-chevron")
        );
    } else if (item.checked) {
        button.appendChild(createShellIcon(documentObject, "check", "ui-icon-xs context-menu-check"));
    } else if (typeof item.shortcut === "string" && item.shortcut.length > 0) {
        const shortcutSpan = documentObject.createElement("span");
        shortcutSpan.className = "context-menu-shortcut";
        shortcutSpan.textContent = item.shortcut;
        button.appendChild(shortcutSpan);
    }

    button.addEventListener("click", onActivate);
    return button;
}

/**
 * Returns true when `item` declares nested submenu children within allowed depth.
 * @param {ContextMenuItem} item Menu item descriptor.
 * @param {number} depth Current panel nesting depth.
 * @returns {boolean}
 */
function hasSubmenuChildren(item, depth) {
    return (
        item.type !== "separator" &&
        depth + 1 < MAX_SUBMENU_DEPTH &&
        Array.isArray(item.children) &&
        item.children.length > 0
    );
}

/**
 * Positions `menuElement` near `(clientX, clientY)` while keeping it inside viewport bounds.
 * @param {HTMLElement} menuElement Floating menu element.
 * @param {number} rawClientX Pointer viewport X coordinate.
 * @param {number} rawClientY Pointer viewport Y coordinate.
 * @param {number} itemCount Number of rendered items.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 */
function positionContextMenu(menuElement, rawClientX, rawClientY, itemCount, globalObject) {
    const clientX = Number.isFinite(rawClientX) ? rawClientX : MENU_MARGIN_PX;
    const clientY = Number.isFinite(rawClientY) ? rawClientY : MENU_MARGIN_PX;
    const rawInnerWidth = globalObject.innerWidth;
    const rawInnerHeight = globalObject.innerHeight;
    const viewportWidth =
        typeof rawInnerWidth === "number" && Number.isFinite(rawInnerWidth) ? rawInnerWidth : 1024;
    const viewportHeight =
        typeof rawInnerHeight === "number" && Number.isFinite(rawInnerHeight) ? rawInnerHeight : 768;

    const { menuHeight, menuWidth } = measureMenuDimensions(menuElement, itemCount);
    const clampedLeft = Math.max(
        MENU_MARGIN_PX,
        Math.min(clientX, Math.max(MENU_MARGIN_PX, viewportWidth - menuWidth - MENU_MARGIN_PX))
    );
    const clampedTop = Math.max(
        MENU_MARGIN_PX,
        Math.min(clientY, Math.max(MENU_MARGIN_PX, viewportHeight - menuHeight - MENU_MARGIN_PX))
    );

    menuElement.style.left = `${Math.round(clampedLeft)}px`;
    menuElement.style.top = `${Math.round(clampedTop)}px`;
}

/**
 * Positions a cascading submenu beside `parentButton`, flipping left when near the right viewport edge.
 * @param {HTMLElement} submenuElement Floating submenu element.
 * @param {HTMLElement} parentButton Triggering menu item button.
 * @param {number} itemCount Number of rendered child items.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 */
function positionSubmenuPanel(submenuElement, parentButton, itemCount, globalObject) {
    const rawInnerWidth = globalObject.innerWidth;
    const rawInnerHeight = globalObject.innerHeight;
    const viewportWidth =
        typeof rawInnerWidth === "number" && Number.isFinite(rawInnerWidth) ? rawInnerWidth : 1024;
    const viewportHeight =
        typeof rawInnerHeight === "number" && Number.isFinite(rawInnerHeight) ? rawInnerHeight : 768;
    const parentRect =
        typeof parentButton.getBoundingClientRect === "function"
            ? parentButton.getBoundingClientRect()
            : { left: MENU_MARGIN_PX, right: MENU_MARGIN_PX + ESTIMATED_MENU_WIDTH_PX, top: MENU_MARGIN_PX };
    const { menuHeight, menuWidth } = measureMenuDimensions(submenuElement, itemCount);

    const openRightLeft = parentRect.right - SUBMENU_OVERLAP_PX;
    const fitsRight = openRightLeft + menuWidth + MENU_MARGIN_PX <= viewportWidth;
    const preferredLeft = fitsRight
        ? openRightLeft
        : parentRect.left - menuWidth + SUBMENU_OVERLAP_PX;
    const clampedLeft = Math.max(
        MENU_MARGIN_PX,
        Math.min(preferredLeft, Math.max(MENU_MARGIN_PX, viewportWidth - menuWidth - MENU_MARGIN_PX))
    );
    const clampedTop = Math.max(
        MENU_MARGIN_PX,
        Math.min(parentRect.top - 5, Math.max(MENU_MARGIN_PX, viewportHeight - menuHeight - MENU_MARGIN_PX))
    );

    submenuElement.style.left = `${Math.round(clampedLeft)}px`;
    submenuElement.style.top = `${Math.round(clampedTop)}px`;
}

/**
 * Measures rendered menu box dimensions with deterministic fallback estimates for headless DOMs.
 * @param {HTMLElement} menuElement Menu container element.
 * @param {number} itemCount Number of rendered items.
 * @returns {{ menuHeight: number, menuWidth: number }}
 */
function measureMenuDimensions(menuElement, itemCount) {
    const measured =
        typeof menuElement.getBoundingClientRect === "function"
            ? menuElement.getBoundingClientRect()
            : null;
    const menuWidth =
        measured && Number.isFinite(measured.width) && measured.width > 0
            ? measured.width
            : ESTIMATED_MENU_WIDTH_PX;
    const menuHeight =
        measured && Number.isFinite(measured.height) && measured.height > 0
            ? measured.height
            : itemCount * ESTIMATED_ITEM_HEIGHT_PX + 12;
    return { menuHeight, menuWidth };
}

/**
 * Activates a focused menu button across real browsers and lightweight test DOMs.
 * @param {HTMLButtonElement} button Menu item button element.
 */
function triggerButtonActivation(button) {
    if (typeof button.click === "function") {
        button.click();
    } else {
        button.dispatchEvent(
            typeof Event === "function"
                ? new Event("click", { bubbles: true })
                : /** @type {Event} */ ({ type: "click" })
        );
    }
}
