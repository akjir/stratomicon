// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable safe-DOM custom context menu controller owned by the Stratomicon App Shell.
 */

import { createShellIcon } from "./shell_icons.js";

const ESTIMATED_ITEM_HEIGHT_PX = 30;
const ESTIMATED_MENU_WIDTH_PX = 220;
const MENU_MARGIN_PX = 8;

/**
 * Creates a reusable, leak-free custom context menu attached to `documentObject.body`.
 * @param {{ documentObject: Document, globalObject?: StratomiconGlobalObject }} options Controller options.
 * @returns {ContextMenuController}
 */
export function createContextMenu(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;

    const menuElement = documentObject.createElement("div");
    menuElement.className = "context-menu";
    menuElement.setAttribute("role", "menu");
    menuElement.setAttribute("aria-label", "Context menu");
    menuElement.hidden = true;
    if (documentObject.body) {
        documentObject.body.appendChild(menuElement);
    }

    const state = {
        actionButtons: [],
        activeIndex: -1,
    };

    const close = () => {
        state.actionButtons = [];
        state.activeIndex = -1;
        menuElement.hidden = true;
        menuElement.replaceChildren();
    };

    const highlightIndex = (nextIndex) => {
        if (state.actionButtons.length === 0) {
            state.activeIndex = -1;
            return;
        }
        state.activeIndex = nextIndex;
        state.actionButtons.forEach((button, index) => {
            button.classList.toggle("context-menu-item-active", index === nextIndex);
        });
        const activeButton = state.actionButtons[nextIndex] ?? null;
        if (activeButton !== null && typeof activeButton.focus === "function") {
            activeButton.focus();
        }
    };

    const open = (clientX, clientY, rawItems) => {
        const cleanedItems = normalizeMenuItems(rawItems);
        if (cleanedItems.length === 0) {
            close();
            return;
        }

        const fragment = documentObject.createDocumentFragment();
        const actionButtons = [];

        for (const item of cleanedItems) {
            if (item.type === "separator") {
                const divider = documentObject.createElement("div");
                divider.className = "context-menu-separator";
                divider.setAttribute("role", "separator");
                fragment.appendChild(divider);
                continue;
            }

            const button = buildMenuItemButton(documentObject, item, () => {
                close();
                if (!item.disabled && typeof item.onSelect === "function") {
                    item.onSelect();
                }
            });
            if (!item.disabled) {
                actionButtons.push(button);
            }
            fragment.appendChild(button);
        }

        state.actionButtons = actionButtons;
        state.activeIndex = -1;
        menuElement.replaceChildren(fragment);
        menuElement.hidden = false;
        positionContextMenu(menuElement, clientX, clientY, cleanedItems.length, globalObject);
    };

    const handlePointerDown = (event) => {
        if (menuElement.hidden) {
            return;
        }
        if (menuElement.contains(event.target)) {
            return;
        }
        close();
    };

    const handleKeyDown = (event) => {
        if (menuElement.hidden) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
        } else if (event.key === "ArrowDown" && state.actionButtons.length > 0) {
            event.preventDefault();
            const nextIndex = (state.activeIndex + 1) % state.actionButtons.length;
            highlightIndex(nextIndex);
        } else if (event.key === "ArrowUp" && state.actionButtons.length > 0) {
            event.preventDefault();
            const nextIndex =
                state.activeIndex <= 0
                    ? state.actionButtons.length - 1
                    : state.activeIndex - 1;
            highlightIndex(nextIndex);
        } else if (
            (event.key === "Enter" || event.key === " ") &&
            state.activeIndex >= 0 &&
            state.actionButtons[state.activeIndex]
        ) {
            event.preventDefault();
            const activeButton = state.actionButtons[state.activeIndex];
            if (typeof activeButton.click === "function") {
                activeButton.click();
            } else {
                activeButton.dispatchEvent(
                    typeof Event === "function" ? new Event("click", { bubbles: true }) : { type: "click" }
                );
            }
        }
    };

    const handleDismissEvent = () => {
        if (!menuElement.hidden) {
            close();
        }
    };

    documentObject.addEventListener("mousedown", handlePointerDown, true);
    documentObject.addEventListener("keydown", handleKeyDown, true);
    documentObject.addEventListener("scroll", handleDismissEvent, true);
    if (typeof globalObject.addEventListener === "function") {
        globalObject.addEventListener("resize", handleDismissEvent);
        globalObject.addEventListener("blur", handleDismissEvent);
    }

    return {
        close,
        containsNode(node) {
            return node !== null && node !== undefined && menuElement.contains(node);
        },
        dispose() {
            close();
            documentObject.removeEventListener("mousedown", handlePointerDown, true);
            documentObject.removeEventListener("keydown", handleKeyDown, true);
            documentObject.removeEventListener("scroll", handleDismissEvent, true);
            if (typeof globalObject.removeEventListener === "function") {
                globalObject.removeEventListener("resize", handleDismissEvent);
                globalObject.removeEventListener("blur", handleDismissEvent);
            }
            if (menuElement.parentNode) {
                menuElement.parentNode.removeChild(menuElement);
            }
        },
        isOpen() {
            return !menuElement.hidden;
        },
        open,
    };
}

/**
 * Creates one clickable menu item button without using HTML string interpolation.
 * @param {Document} documentObject DOM document factory.
 * @param {{ checked?: boolean, danger?: boolean, disabled?: boolean, icon?: string, label: string, shortcut?: string }} item Menu item descriptor.
 * @param {() => void} onActivate Click callback.
 * @returns {HTMLButtonElement}
 */
function buildMenuItemButton(documentObject, item, onActivate) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = item.danger
        ? "context-menu-item context-menu-item-danger"
        : "context-menu-item";
    button.setAttribute("role", "menuitem");
    button.disabled = Boolean(item.disabled);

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

    if (item.checked) {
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
 * Strips leading, trailing, and consecutive separators from candidate menu items.
 * @param {Array<ContextMenuItem>} rawItems Raw item list.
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
    const viewportWidth = Number.isFinite(globalObject.innerWidth) ? globalObject.innerWidth : 1024;
    const viewportHeight = Number.isFinite(globalObject.innerHeight) ? globalObject.innerHeight : 768;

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
