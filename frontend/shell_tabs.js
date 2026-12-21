// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Dual-pane Titlebar workspace tabs strips, per-pane tab-list popover, and tab drag-and-drop controller
 * for the App Shell.
 */

import { createShellIcon } from "./shell_icons.js";
import { createShellTabDragController } from "./shell_tab_drag.js";

const TAB_LIST_ESTIMATED_HEIGHT_PX = 240;
const TAB_LIST_ESTIMATED_WIDTH_PX = 220;
const TAB_LIST_GAP_PX = 4;
const TAB_LIST_MARGIN_PX = 8;

/**
 * Validates that a plugin-supplied `ShellTabsState` conforms to the pane-aware `{ panes: { left, right? } }` contract.
 * @param {unknown} candidate Candidate tabs state payload.
 */
export function assertValidShellTabsState(candidate) {
    if (candidate === null) {
        return;
    }
    const candidateObject = /** @type {Record<string, any> | null} */ (
        typeof candidate === "object" ? candidate : null
    );
    const panes = candidateObject?.panes ?? null;
    if (
        candidateObject === null ||
        typeof panes !== "object" ||
        panes === null ||
        typeof panes.left !== "object" ||
        panes.left === null ||
        !Array.isArray(panes.left.tabs)
    ) {
        throw new TypeError(
            "shell.setTabsState expects null or { panes: { left: { activeTabId, tabs }, right? }, ... }."
        );
    }
    if (
        panes.right !== undefined &&
        panes.right !== null &&
        (typeof panes.right !== "object" || !Array.isArray(panes.right.tabs))
    ) {
        throw new TypeError(
            "shell.setTabsState panes.right must be null, undefined, or { activeTabId, tabs }."
        );
    }
}

/**
 * Creates the dual-pane titlebar tabs strip, popover, and drag controller bound to App Shell skeleton elements.
 * @param {{
 *   addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void,
 *   documentObject: Document,
 *   elements: Record<string, any>,
 *   findViewport: (viewportId: string | null) => ShellViewportEntry | null,
 *   focusViewportPane: (paneId: ViewportPaneId) => boolean,
 *   globalObject?: StratomiconGlobalObject,
 *   state: ShellHostState,
 * }} options Tabs controller dependencies.
 * @returns {{ closeTabListPopover: () => void, dispose: () => void, openTabListPopover: (paneId?: ViewportPaneId) => void, renderTabsBar: () => void }}
 */
export function createShellTabsController(options) {
    const {
        addListener,
        documentObject,
        elements,
        findViewport,
        focusViewportPane,
        globalObject,
        state,
    } = options;

    const tabDragController = createShellTabDragController({
        documentObject,
        elements,
        globalObject,
        isSplit: () => state.viewportSplit,
        isSplittable: () => Boolean(findViewport(state.activeViewportId)?.splittable),
    });

    const closeTabListPopover = () => {
        state.tabListPane = null;
        if (elements.tabListPopover) {
            elements.tabListPopover.hidden = true;
            elements.tabListPopover.replaceChildren();
        }
        elements.tabListButton?.setAttribute("aria-expanded", "false");
        elements.tabListButtonRight?.setAttribute("aria-expanded", "false");
    };

    const renderPaneStrip = (paneId, paneTabsState, tabsEnabled) => {
        const stripElements = resolvePaneChromeElements(elements, paneId);
        togglePaneTabsChromeVisibility(stripElements, tabsEnabled);

        if (!tabsEnabled || !stripElements.tabStrip) {
            stripElements.tabStrip?.replaceChildren();
            return;
        }
        if (!paneTabsState || !Array.isArray(paneTabsState.tabs)) {
            stripElements.tabStrip.replaceChildren();
            return;
        }
        const fragment = documentObject.createDocumentFragment();
        const tabs = paneTabsState.tabs;
        for (let i = 0; i < tabs.length; i += 1) {
            fragment.appendChild(
                buildTabElement({
                    documentObject,
                    focusViewportPane,
                    index: i,
                    paneId,
                    paneTabsState,
                    tab: tabs[i],
                    tabDragController,
                    tabsState: state.tabsState,
                })
            );
        }
        stripElements.tabStrip.replaceChildren(fragment);
    };

    const renderTabsBar = () => {
        tabDragController.cancel();
        const activeViewport = findViewport(state.activeViewportId);
        const tabsEnabled = Boolean(activeViewport?.tabs) || state.tabsState !== null;
        const leftPaneState = state.tabsState?.panes?.left ?? null;
        const rightPaneState = state.viewportSplit ? (state.tabsState?.panes?.right ?? null) : null;

        renderPaneStrip("left", leftPaneState, tabsEnabled);
        renderPaneStrip("right", rightPaneState, state.viewportSplit && tabsEnabled);

        if (!tabsEnabled || (state.tabListPane === "right" && !state.viewportSplit)) {
            closeTabListPopover();
        }
    };

    const openTabListPopover = (paneId = "left") => {
        const resolvedPaneId = paneId === "right" && state.viewportSplit ? "right" : "left";
        const paneTabsState = state.tabsState?.panes?.[resolvedPaneId] ?? null;
        if (!elements.tabListPopover || !paneTabsState) {
            return;
        }
        const tabs = paneTabsState.tabs ?? [];
        const fragment = documentObject.createDocumentFragment();
        for (const tab of tabs) {
            fragment.appendChild(
                buildTabListItem({
                    documentObject,
                    focusViewportPane,
                    onClosePopover: closeTabListPopover,
                    paneId: resolvedPaneId,
                    paneTabsState,
                    state,
                    tab,
                })
            );
        }
        elements.tabListPopover.replaceChildren(fragment);
        elements.tabListPopover.setAttribute("data-tab-list-pane", resolvedPaneId);
        positionTabListPopover(elements, resolvedPaneId, globalObject);
        elements.tabListPopover.hidden = false;
        state.tabListPane = resolvedPaneId;
        elements.tabListButton?.setAttribute("aria-expanded", String(resolvedPaneId === "left"));
        elements.tabListButtonRight?.setAttribute(
            "aria-expanded",
            String(resolvedPaneId === "right")
        );
    };

    const bindPaneChromeButtons = (paneId) => {
        const stripElements = resolvePaneChromeElements(elements, paneId);
        addListener(stripElements.newTabButton, "click", () => {
            if (paneId === "right" && !state.viewportSplit) {
                return;
            }
            focusViewportPane(paneId);
            if (typeof state.tabsState?.onNewTab === "function") {
                state.tabsState.onNewTab(paneId);
            }
        });
        addListener(stripElements.tabListButton, "click", (event) => {
            event.stopPropagation();
            if (paneId === "right" && !state.viewportSplit) {
                return;
            }
            if (state.tabListPane === paneId) {
                closeTabListPopover();
            } else {
                openTabListPopover(paneId);
            }
        });
    };

    bindPaneChromeButtons("left");
    bindPaneChromeButtons("right");

    addListener(documentObject, "mousedown", (event) => {
        if (state.tabListPane === null) {
            return;
        }
        const insidePopover = elements.tabListPopover?.contains?.(event.target);
        const onLeftTrigger = elements.tabListButton?.contains?.(event.target);
        const onRightTrigger = elements.tabListButtonRight?.contains?.(event.target);
        if (!insidePopover && !onLeftTrigger && !onRightTrigger) {
            closeTabListPopover();
        }
    });

    addListener(
        documentObject,
        "keydown",
        (event) => {
            if (state.tabListPane === null || event.key !== "Escape") {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            closeTabListPopover();
        },
        true
    );

    return {
        closeTabListPopover,
        dispose() {
            closeTabListPopover();
            tabDragController.dispose();
        },
        openTabListPopover,
        renderTabsBar,
    };
}

/**
 * Creates a single workspace tab element with select, pointer drag, middle-click close,
 * close button, and context menu actions scoped to `paneId`.
 * @param {{
 *   documentObject: Document,
 *   focusViewportPane: (paneId: ViewportPaneId) => boolean,
 *   index: number,
 *   paneId: ViewportPaneId,
 *   paneTabsState: ShellTabPaneState,
 *   tab: ShellTabEntry,
 *   tabDragController: ReturnType<typeof createShellTabDragController>,
 *   tabsState: ShellTabsState,
 * }} options Tab rendering options.
 * @returns {HTMLDivElement}
 */
function buildTabElement(options) {
    const {
        documentObject,
        focusViewportPane,
        index,
        paneId,
        paneTabsState,
        tab,
        tabDragController,
        tabsState,
    } = options;
    const isActive = tab.id === paneTabsState.activeTabId;
    const isClosable = tab.closable !== false;
    const isDirty = Boolean(tab.dirty);
    const tabElement = documentObject.createElement("div");
    const tabClasses = ["workspace-tab"];
    if (isActive) {
        tabClasses.push("workspace-tab-active");
    }
    if (isDirty) {
        tabClasses.push("workspace-tab-dirty");
    }
    tabElement.className = tabClasses.join(" ");
    tabElement.setAttribute("data-tab-id", tab.id);
    tabElement.setAttribute("data-pane-id", paneId);
    if (isDirty) {
        tabElement.setAttribute("data-tab-dirty", "true");
    }

    const selectButton = documentObject.createElement("button");
    selectButton.type = "button";
    selectButton.className = "workspace-tab-button";
    selectButton.setAttribute("role", "tab");
    selectButton.setAttribute("aria-selected", String(isActive));
    selectButton.title = tab.tooltip || tab.title || "New tab";

    const iconName = typeof tab.icon === "string" ? tab.icon.trim() : "";
    if (iconName.length > 0) {
        selectButton.appendChild(
            createShellIcon(documentObject, iconName, "ui-icon-xs workspace-tab-icon")
        );
    }

    const titleSpan = documentObject.createElement("span");
    titleSpan.className = "workspace-tab-title";
    titleSpan.textContent = tab.title || "New tab";
    selectButton.appendChild(titleSpan);

    if (isDirty) {
        const dirtyIndicator = documentObject.createElement("span");
        dirtyIndicator.className = "workspace-tab-dirty-indicator";
        dirtyIndicator.setAttribute("aria-hidden", "true");
        selectButton.appendChild(dirtyIndicator);
    }

    tabElement.appendChild(selectButton);

    /** @type {HTMLButtonElement | null} */
    let closeButton = null;
    if (isClosable) {
        closeButton = documentObject.createElement("button");
        closeButton.type = "button";
        closeButton.className = "workspace-tab-close";
        closeButton.textContent = "×";
        closeButton.title = "Close tab";
        closeButton.setAttribute("aria-label", `Close ${tab.title || "tab"}`);
        closeButton.addEventListener("click", (event) => {
            event.stopPropagation();
            if (typeof tabsState.onClose === "function") {
                tabsState.onClose(paneId, tab.id);
            }
        });
    }
    tabElement.addEventListener("click", (event) => {
        if (isInsideCloseButton(event.target, closeButton)) {
            return;
        }
        if (tabDragController.shouldSuppressClick(tabElement)) {
            return;
        }
        focusViewportPane(paneId);
        if (typeof tabsState.onActivate === "function") {
            tabsState.onActivate(paneId, tab.id);
        }
    });
    tabElement.addEventListener("auxclick", (event) => {
        if (isClosable && event.button === 1 && typeof tabsState.onClose === "function") {
            event.preventDefault();
            tabsState.onClose(paneId, tab.id);
        }
    });
    tabElement.addEventListener("contextmenu", (event) => {
        if (typeof tabsState.onContextMenu === "function") {
            event.preventDefault();
            event.stopPropagation();
            tabsState.onContextMenu(paneId, tab.id, event);
        }
    });
    if (typeof tabsState.onMoveTab === "function") {
        tabElement.addEventListener("pointerdown", (event) => {
            if (isInsideCloseButton(event.target, closeButton)) {
                return;
            }
            tabDragController.beginDrag(event, {
                onMoveTab: tabsState.onMoveTab,
                sourceIndex: index,
                sourcePaneId: paneId,
                sourceTabCount: paneTabsState.tabs.length,
                tabElement,
                tabId: tab.id,
                title: tab.title || "New tab",
            });
        });
    }
    if (closeButton !== null) {
        tabElement.appendChild(closeButton);
    }
    return tabElement;
}

/**
 * Creates a single menuitem button inside the per-pane tab-list dropdown popover.
 * @param {{
 *   documentObject: Document,
 *   focusViewportPane: (paneId: ViewportPaneId) => boolean,
 *   onClosePopover: () => void,
 *   paneId: ViewportPaneId,
 *   paneTabsState: ShellTabPaneState,
 *   state: ShellHostState,
 *   tab: ShellTabEntry,
 * }} options Menu item options.
 * @returns {HTMLButtonElement}
 */
function buildTabListItem(options) {
    const { documentObject, focusViewportPane, onClosePopover, paneId, paneTabsState, state, tab } =
        options;
    const isActive = tab.id === paneTabsState.activeTabId;
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isActive ? "tab-list-item tab-list-item-active" : "tab-list-item";
    button.setAttribute("role", "menuitem");
    button.setAttribute("data-pane-id", paneId);
    button.textContent = tab.title || "New tab";
    button.addEventListener("click", () => {
        onClosePopover();
        focusViewportPane(paneId);
        if (typeof state.tabsState?.onActivate === "function") {
            state.tabsState.onActivate(paneId, tab.id);
        }
    });
    return button;
}

/**
 * Returns true when `target` is the close button or a descendant inside it.
 * @param {EventTarget | Node | null | undefined} target Event target node.
 * @param {HTMLElement | null} closeButton Tab close button element.
 * @returns {boolean}
 */
function isInsideCloseButton(target, closeButton) {
    if (!target || closeButton === null) {
        return false;
    }
    return target === closeButton || Boolean(closeButton.contains?.(/** @type {Node} */ (target)));
}

/**
 * Positions the tab-list popover beneath the triggering pane's tab-list button, clamping both
 * horizontal and vertical coordinates within viewport bounds.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {ViewportPaneId} paneId Owning pane identifier.
 * @param {StratomiconGlobalObject | null | undefined} [globalObject] Window or global scope.
 */
function positionTabListPopover(elements, paneId, globalObject = globalThis) {
    const popover = elements.tabListPopover;
    const trigger = paneId === "right" ? elements.tabListButtonRight : elements.tabListButton;
    if (!popover?.style || !trigger || typeof trigger.getBoundingClientRect !== "function") {
        return;
    }
    const triggerRect = trigger.getBoundingClientRect();
    if (!Number.isFinite(triggerRect?.right) || triggerRect.right <= 0) {
        popover.style.left = "";
        popover.style.right = "";
        popover.style.top = "";
        return;
    }
    const popoverRect =
        typeof popover.getBoundingClientRect === "function"
            ? popover.getBoundingClientRect()
            : null;
    const popoverWidth =
        popoverRect && Number.isFinite(popoverRect.width) && popoverRect.width > 0
            ? popoverRect.width
            : TAB_LIST_ESTIMATED_WIDTH_PX;
    const popoverHeight =
        popoverRect && Number.isFinite(popoverRect.height) && popoverRect.height > 0
            ? popoverRect.height
            : TAB_LIST_ESTIMATED_HEIGHT_PX;
    const viewportWidth =
        Number.isFinite(globalObject?.innerWidth) && globalObject.innerWidth > 0
            ? globalObject.innerWidth
            : 1024;
    const viewportHeight =
        Number.isFinite(globalObject?.innerHeight) && globalObject.innerHeight > 0
            ? globalObject.innerHeight
            : 768;

    const maxLeft = Math.max(TAB_LIST_MARGIN_PX, viewportWidth - popoverWidth - TAB_LIST_MARGIN_PX);
    const leftPx = Math.max(
        TAB_LIST_MARGIN_PX,
        Math.min(Math.round(triggerRect.right - popoverWidth), Math.round(maxLeft))
    );
    popover.style.left = `${leftPx}px`;
    popover.style.right = "auto";
    if (Number.isFinite(triggerRect.bottom) && triggerRect.bottom > 0) {
        const maxTop = Math.max(
            TAB_LIST_MARGIN_PX,
            viewportHeight - popoverHeight - TAB_LIST_MARGIN_PX
        );
        const topPx = Math.max(
            TAB_LIST_MARGIN_PX,
            Math.min(Math.round(triggerRect.bottom + TAB_LIST_GAP_PX), Math.round(maxTop))
        );
        popover.style.top = `${topPx}px`;
    }
}

/**
 * Resolves the titlebar DOM elements belonging to either the `"left"` or `"right"` pane.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {ViewportPaneId} paneId Target pane identifier.
 * @returns {{ newTabButton: any, surfaceHeader: any, surfaceTitle: any, tabListButton: any, tabStrip: any, tabsGroup: any }}
 */
function resolvePaneChromeElements(elements, paneId) {
    if (paneId === "right") {
        return {
            newTabButton: elements.newTabButtonRight,
            surfaceHeader: elements.titlebarSurfaceHeaderRight,
            surfaceTitle: elements.titlebarSurfaceTitleRight,
            tabListButton: elements.tabListButtonRight,
            tabStrip: elements.tabStripRight,
            tabsGroup: elements.titlebarTabsGroupRight,
        };
    }
    return {
        newTabButton: elements.newTabButton,
        surfaceHeader: elements.titlebarSurfaceHeader,
        surfaceTitle: elements.titlebarSurfaceTitle,
        tabListButton: elements.tabListButton,
        tabStrip: elements.tabStrip,
        tabsGroup: elements.titlebarTabsGroup,
    };
}

/**
 * Shows or hides one pane's titlebar tabs strip versus its plain surface header title.
 * @param {{ surfaceHeader: any, surfaceTitle: any, tabListButton: any, tabsGroup: any }} stripElements Pane titlebar elements.
 * @param {boolean} tabsEnabled True when the active viewport exposes tabs in this pane.
 */
function togglePaneTabsChromeVisibility(stripElements, tabsEnabled) {
    if (stripElements.tabsGroup) {
        stripElements.tabsGroup.hidden = !tabsEnabled;
    }
    if (stripElements.tabListButton) {
        stripElements.tabListButton.hidden = !tabsEnabled;
    }
    if (stripElements.surfaceHeader) {
        stripElements.surfaceHeader.hidden = tabsEnabled;
    }
    if (stripElements.surfaceTitle) {
        stripElements.surfaceTitle.hidden = tabsEnabled;
    }
}
