// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable safe-DOM custom context menu controller with cascading submenus owned by the App Shell.
 */

import { restoreFocusSafely } from "./dom.js";
import { createShellIcon } from "./icons.js";

const DEFAULT_OVERFLOW_LABEL = "More";
const DEFAULT_MAX_TOP_LEVEL_ITEMS = 16;
const ESTIMATED_ITEM_HEIGHT_PX = 30;
const ESTIMATED_MENU_WIDTH_PX = 220;
const MAX_SUBMENU_DEPTH = 4;
const MENU_MARGIN_PX = 8;
const SUBMENU_OVERLAP_PX = 2;

/**
 * Normalizes separators, flattens items nested past `maxDepth`, strips decorative separators when
 * tight against `maxItems`, and folds excess top-level items into a `"More"` overflow submenu while
 * staying strictly within `maxItems` total nodes and `maxDepth` nesting depth.
 * @param {ReadonlyArray<ContextMenuItem> | null | undefined} rawItems Candidate context menu items.
 * @param {{ maxDepth?: number, maxItems?: number, maxTopLevelItems?: number, overflowLabel?: string }} [options] Budget parameters.
 * @returns {Array<ContextMenuItem>}
 */
export function budgetContextMenuItems(rawItems, options = {}) {
    const maxDepth =
        typeof options.maxDepth === "number" && Number.isFinite(options.maxDepth)
            ? Math.max(1, Math.min(MAX_SUBMENU_DEPTH, Math.floor(options.maxDepth)))
            : MAX_SUBMENU_DEPTH;
    const maxItems =
        typeof options.maxItems === "number" && Number.isFinite(options.maxItems)
            ? Math.max(1, Math.floor(options.maxItems))
            : 32;
    const maxTopLevelItems =
        typeof options.maxTopLevelItems === "number" && Number.isFinite(options.maxTopLevelItems)
            ? Math.max(2, Math.min(maxItems, Math.floor(options.maxTopLevelItems)))
            : Math.min(DEFAULT_MAX_TOP_LEVEL_ITEMS, maxItems);
    const overflowLabel =
        typeof options.overflowLabel === "string" && options.overflowLabel.trim().length > 0
            ? options.overflowLabel.trim()
            : DEFAULT_OVERFLOW_LABEL;

    const MAX_TRAVERSAL_DEPTH = 16;
    const MAX_TRAVERSAL_NODES = 512;
    const visitedArrays = new WeakSet();
    let visitedNodeCount = 0;

    const flattenAtDepth = (items, depth, rawDepth = 1) => {
        if (!Array.isArray(items) || rawDepth > MAX_TRAVERSAL_DEPTH || visitedArrays.has(items)) {
            return [];
        }
        visitedArrays.add(items);
        /** @type {Array<ContextMenuItem>} */
        const out = [];
        try {
            for (const item of items) {
                if (visitedNodeCount >= MAX_TRAVERSAL_NODES) {
                    break;
                }
                if (!item || typeof item !== "object") {
                    continue;
                }
                visitedNodeCount += 1;
                if (item.type === "separator") {
                    out.push({ type: "separator" });
                    continue;
                }
                if (Array.isArray(item.children)) {
                    if (item.children.length === 0) {
                        if (typeof item.onSelect === "function") {
                            const leaf = { ...item };
                            delete leaf.children;
                            out.push(leaf);
                        }
                        continue;
                    }
                    if (depth >= maxDepth) {
                        const flattenedLeaves = flattenAtDepth(item.children, depth, rawDepth + 1);
                        for (const child of flattenedLeaves) {
                            if (child.type !== "separator") {
                                out.push(child);
                            }
                        }
                        continue;
                    }
                    const normalizedChildren = normalizeMenuItems(
                        flattenAtDepth(item.children, depth + 1, rawDepth + 1)
                    );
                    if (normalizedChildren.length === 0) {
                        continue;
                    }
                    out.push({
                        ...item,
                        children: normalizedChildren,
                    });
                    continue;
                }
                out.push({ ...item });
            }
        } finally {
            visitedArrays.delete(items);
        }
        return normalizeMenuItems(out);
    };

    const countNodes = (items) => {
        let total = 0;
        for (const item of items) {
            total += 1;
            if (Array.isArray(item.children) && item.children.length > 0) {
                total += countNodes(item.children);
            }
        }
        return total;
    };

    const stripAllSeparators = (items) => {
        /** @type {Array<ContextMenuItem>} */
        const out = [];
        for (const item of items) {
            if (item.type === "separator") {
                continue;
            }
            if (Array.isArray(item.children) && item.children.length > 0) {
                const strippedChildren = stripAllSeparators(item.children);
                if (strippedChildren.length > 0) {
                    out.push({ ...item, children: strippedChildren });
                }
            } else {
                out.push(item);
            }
        }
        return out;
    };

    const trimToBudget = (items, remaining) => {
        /** @type {Array<ContextMenuItem>} */
        const out = [];
        for (const item of items) {
            if (remaining.count <= 0) {
                break;
            }
            if (item.type === "separator") {
                if (out.length === 0 || out[out.length - 1].type === "separator" || remaining.count <= 1) {
                    continue;
                }
                remaining.count -= 1;
                out.push(item);
                continue;
            }
            remaining.count -= 1;
            if (Array.isArray(item.children) && item.children.length > 0) {
                const trimmedChildren = trimToBudget(item.children, remaining);
                if (trimmedChildren.length > 0) {
                    out.push({ ...item, children: trimmedChildren });
                } else {
                    remaining.count += 1;
                }
            } else {
                out.push(item);
            }
        }
        while (out.length > 0 && out[out.length - 1].type === "separator") {
            out.pop();
            remaining.count += 1;
        }
        return out;
    };

    let normalized = flattenAtDepth(rawItems, 1);
    if (countNodes(normalized) > maxItems) {
        normalized = stripAllSeparators(normalized);
    }

    if (maxDepth >= 2 && normalized.length > maxTopLevelItems) {
        const directLimit = Math.max(1, maxTopLevelItems - 1);
        const leading = normalizeMenuItems(normalized.slice(0, directLimit));
        const overflowRaw = normalizeMenuItems(flattenAtDepth(normalized.slice(directLimit), 2));
        if (overflowRaw.length > 0) {
            const folded = [
                ...leading,
                {
                    children: overflowRaw,
                    label: overflowLabel,
                },
            ];
            normalized =
                countNodes(folded) > maxItems ? stripAllSeparators(folded) : folded;
        }
    }

    if (countNodes(normalized) <= maxItems) {
        return normalized;
    }
    return trimToBudget(normalized, { count: maxItems });
}

/**
 * Creates a reusable, leak-free custom context menu attached to `documentObject.body`.
 * @param {{ documentObject: Document, globalObject?: StratomiconGlobalObject, onOpenStateChange?: (isOpen: boolean) => void }} options Controller options.
 * @returns {ContextMenuController & { closeForOwner: (ownerPluginId: string | null) => void, open: (clientX: number, clientY: number, items: ContextMenuItem[], ownerPluginId?: string | null) => void }}
 */
export function createContextMenu(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const onOpenStateChange =
        typeof options.onOpenStateChange === "function" ? options.onOpenStateChange : null;

    const rootMenuElement = documentObject.createElement("div");
    rootMenuElement.className = "context-menu";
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
                    } catch {
                        // Isolate context menu item selection failures.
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
 * Strips leading, trailing, and consecutive separators from candidate menu items.
 * @param {Array<ContextMenuItem> | null | undefined} rawItems Raw item list.
 * @returns {Array<ContextMenuItem>}
 */
function normalizeMenuItems(rawItems) {
    /** @type {Array<ContextMenuItem>} */
    const cleaned = [];
    for (const item of rawItems ?? []) {
        if (!item) {
            continue;
        }
        if (item.type === "separator") {
            if (cleaned.length === 0 || cleaned[cleaned.length - 1].type === "separator") {
                continue;
            }
            cleaned.push(item);
            continue;
        }
        cleaned.push(item);
    }
    while (cleaned.length > 0 && cleaned[cleaned.length - 1].type === "separator") {
        cleaned.pop();
    }
    return cleaned;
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
