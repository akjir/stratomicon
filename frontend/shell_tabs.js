// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Titlebar opt-in workspace tabs strip and tab-list popover controller for the App Shell.
 */

/**
 * Creates the titlebar tabs strip and popover controller bound to App Shell skeleton elements.
 * @param {{ addListener: (target: any, eventName: string, handler: Function, useCapture?: boolean) => void, documentObject: Document, elements: Record<string, any>, findViewport: (viewportId: string | null) => ShellViewportEntry | null, state: ShellHostState }} options Tabs controller dependencies.
 * @returns {{ closeTabListPopover: () => void, openTabListPopover: () => void, renderTabsBar: () => void }}
 */
export function createShellTabsController(options) {
    const { addListener, documentObject, elements, findViewport, state } = options;

    const closeTabListPopover = () => {
        state.tabListOpen = false;
        if (elements.tabListPopover) {
            elements.tabListPopover.hidden = true;
            elements.tabListPopover.replaceChildren();
        }
        if (elements.tabListButton) {
            elements.tabListButton.setAttribute("aria-expanded", "false");
        }
    };

    const renderTabsBar = () => {
        const activeViewport = findViewport(state.activeViewportId);
        const tabsEnabled = Boolean(activeViewport?.tabs) || state.tabsState !== null;
        toggleTabsChromeVisibility(elements, tabsEnabled);

        if (!tabsEnabled) {
            closeTabListPopover();
            if (elements.tabStrip) {
                elements.tabStrip.replaceChildren();
            }
            return;
        }

        const tabsState = state.tabsState;
        if (!elements.tabStrip) {
            return;
        }
        if (!tabsState) {
            elements.tabStrip.replaceChildren();
            return;
        }
        const fragment = documentObject.createDocumentFragment();
        for (const tab of tabsState.tabs ?? []) {
            fragment.appendChild(buildTabElement(documentObject, tab, tabsState));
        }
        elements.tabStrip.replaceChildren(fragment);
    };

    const openTabListPopover = () => {
        if (!elements.tabListPopover || !state.tabsState) {
            return;
        }
        const tabs = state.tabsState.tabs ?? [];
        const fragment = documentObject.createDocumentFragment();
        for (const tab of tabs) {
            fragment.appendChild(
                buildTabListItem(documentObject, tab, state, closeTabListPopover)
            );
        }
        elements.tabListPopover.replaceChildren(fragment);
        elements.tabListPopover.hidden = false;
        state.tabListOpen = true;
        if (elements.tabListButton) {
            elements.tabListButton.setAttribute("aria-expanded", "true");
        }
    };

    addListener(elements.newTabButton, "click", () => {
        if (typeof state.tabsState?.onNewTab === "function") {
            state.tabsState.onNewTab();
        }
    });

    addListener(elements.tabListButton, "click", (event) => {
        event.stopPropagation();
        if (state.tabListOpen) {
            closeTabListPopover();
        } else {
            openTabListPopover();
        }
    });

    addListener(documentObject, "mousedown", (event) => {
        if (!state.tabListOpen) {
            return;
        }
        const insidePopover = elements.tabListPopover?.contains?.(event.target);
        const onTrigger = elements.tabListButton?.contains?.(event.target);
        if (!insidePopover && !onTrigger) {
            closeTabListPopover();
        }
    });

    return {
        closeTabListPopover,
        openTabListPopover,
        renderTabsBar,
    };
}

/**
 * Creates a single workspace tab element with select, middle-click close, and close button actions.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellTabEntry} tab Tab descriptor from active viewport tabs state.
 * @param {ShellTabsState} tabsState Active viewport tabs state contract.
 * @returns {HTMLDivElement}
 */
function buildTabElement(documentObject, tab, tabsState) {
    const isActive = tab.id === tabsState.activeTabId;
    const tabElement = documentObject.createElement("div");
    tabElement.className = isActive ? "workspace-tab workspace-tab-active" : "workspace-tab";
    tabElement.setAttribute("data-tab-id", tab.id);

    const selectButton = documentObject.createElement("button");
    selectButton.type = "button";
    selectButton.className = "workspace-tab-button";
    selectButton.setAttribute("role", "tab");
    selectButton.setAttribute("aria-selected", String(isActive));
    selectButton.title = tab.tooltip || tab.title || "New tab";

    const titleSpan = documentObject.createElement("span");
    titleSpan.className = "workspace-tab-title";
    titleSpan.textContent = tab.title || "New tab";
    selectButton.appendChild(titleSpan);

    selectButton.addEventListener("click", () => {
        if (typeof tabsState.onActivate === "function") {
            tabsState.onActivate(tab.id);
        }
    });
    selectButton.addEventListener("auxclick", (event) => {
        if (event.button === 1 && typeof tabsState.onClose === "function") {
            event.preventDefault();
            tabsState.onClose(tab.id);
        }
    });
    tabElement.appendChild(selectButton);

    const closeButton = documentObject.createElement("button");
    closeButton.type = "button";
    closeButton.className = "workspace-tab-close";
    closeButton.textContent = "×";
    closeButton.title = "Close tab";
    closeButton.setAttribute("aria-label", `Close ${tab.title || "tab"}`);
    closeButton.addEventListener("click", (event) => {
        event.stopPropagation();
        if (typeof tabsState.onClose === "function") {
            tabsState.onClose(tab.id);
        }
    });
    tabElement.addEventListener("contextmenu", (event) => {
        if (typeof tabsState.onContextMenu === "function") {
            event.preventDefault();
            event.stopPropagation();
            tabsState.onContextMenu(tab.id, event);
        }
    });
    tabElement.appendChild(closeButton);
    return tabElement;
}

/**
 * Creates a single menuitem button inside the tab-list dropdown popover.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellTabEntry} tab Tab descriptor.
 * @param {ShellHostState} state Shared shell host state.
 * @param {() => void} onClosePopover Callback closing the popover before tab activation.
 * @returns {HTMLButtonElement}
 */
function buildTabListItem(documentObject, tab, state, onClosePopover) {
    const isActive = tab.id === state.tabsState.activeTabId;
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = isActive ? "tab-list-item tab-list-item-active" : "tab-list-item";
    button.setAttribute("role", "menuitem");
    button.textContent = tab.title || "New tab";
    button.addEventListener("click", () => {
        onClosePopover();
        if (typeof state.tabsState?.onActivate === "function") {
            state.tabsState.onActivate(tab.id);
        }
    });
    return button;
}

/**
 * Shows or hides the titlebar tabs strip versus the plain surface header title.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {boolean} tabsEnabled True when the active viewport exposes tabs.
 */
function toggleTabsChromeVisibility(elements, tabsEnabled) {
    if (elements.titlebarTabsGroup) {
        elements.titlebarTabsGroup.hidden = !tabsEnabled;
    }
    if (elements.tabListButton) {
        elements.tabListButton.hidden = !tabsEnabled;
    }
    if (elements.titlebarSurfaceHeader) {
        elements.titlebarSurfaceHeader.hidden = tabsEnabled;
    }
    if (elements.titlebarSurfaceTitle) {
        elements.titlebarSurfaceTitle.hidden = tabsEnabled;
    }
}
