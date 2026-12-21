// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stateless safe-DOM chrome builders, slot renderers, and layout synchronizers for the App Shell.
 */

import { normalizeViewportPaneId, sortByOrderThenId } from "./shell_dom_queries.js";
import { createShellIcon } from "./shell_icons.js";

/**
 * Builds the fallback skeleton viewport element shown when no viewport plugin is active.
 * @param {Document} documentObject DOM document factory.
 * @returns {HTMLDivElement}
 */
export function buildEmptySkeletonViewport(documentObject) {
    const empty = documentObject.createElement("div");
    empty.className = "shell-empty-viewport";
    const heading = documentObject.createElement("h2");
    heading.className = "shell-empty-heading";
    heading.textContent = "No viewport plugin active";
    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent =
        "Stratomicon shell is running in skeleton mode. Open Settings or Switch vault from the ribbon.";
    empty.appendChild(heading);
    empty.appendChild(note);
    return empty;
}

/**
 * Builds one side-panel icon tab button element for a registered plugin panel view.
 * @param {Document} documentObject DOM document factory.
 * @param {"left" | "right"} side Target panel side.
 * @param {ShellPanelViewEntry} view Registered panel view descriptor.
 * @param {boolean} isSelected True when this view is currently selected.
 * @param {(side: "left" | "right", viewId: string) => boolean} onActivate Panel activation callback.
 * @returns {HTMLButtonElement}
 */
export function buildPanelTabButton(documentObject, side, view, isSelected, onActivate) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "icon-tab-btn";
    button.setAttribute("role", "tab");
    button.setAttribute("data-panel-side", side);
    button.setAttribute("data-panel-view-id", view.id);
    if (view.tabElementId) {
        button.id = view.tabElementId;
    }
    button.setAttribute("aria-selected", String(isSelected));
    button.setAttribute("aria-pressed", String(isSelected));
    button.setAttribute("aria-label", view.title);
    button.title = view.title;
    button.appendChild(createShellIcon(documentObject, view.icon || "plug"));
    button.addEventListener("click", () => onActivate(side, view.id));
    return button;
}

/**
 * Removes any `<link data-plugin-style="...">` elements belonging to plugins no longer active.
 * @param {Document} documentObject DOM document root.
 * @param {Set<string>} activePluginIds Set of currently active plugin identifiers.
 */
export function removeOrphanPluginStylesheets(documentObject, activePluginIds) {
    const head = documentObject?.head;
    if (!head || !head.childNodes) {
        return;
    }
    for (const node of Array.from(head.childNodes)) {
        const element = /** @type {Element} */ (node);
        const pluginId = element?.getAttribute?.("data-plugin-style") ?? null;
        if (typeof pluginId !== "string" || pluginId.length === 0 || activePluginIds.has(pluginId)) {
            continue;
        }
        if (node.parentNode && typeof node.parentNode.removeChild === "function") {
            node.parentNode.removeChild(node);
        }
    }
}

/**
 * Renders one sorted group of ribbon icon buttons into `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Target ribbon container element.
 * @param {Array<ShellRibbonActionEntry>} entries Registered ribbon action entries.
 * @param {() => void} onAfterClick Callback invoked after an action click to refresh active states.
 */
export function renderRibbonActionGroup(documentObject, container, entries, onAfterClick) {
    const sorted = sortByOrderThenId(entries);
    const fragment = documentObject.createDocumentFragment();
    for (const entry of sorted) {
        fragment.appendChild(buildRibbonActionButton(documentObject, entry, onAfterClick));
    }
    container.replaceChildren(fragment);
}

/**
 * Renders side-panel icon tab buttons and visibility-toggled view containers in a single reflow.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} tabsContainer Panel tab strip container.
 * @param {HTMLElement | null | undefined} bodyContainer Panel body host container.
 * @param {"left" | "right"} side Target panel side.
 * @param {Array<ShellPanelViewEntry>} views Ordered panel view descriptors.
 * @param {string | null} activeId Currently active view identifier.
 * @param {(side: "left" | "right", viewId: string) => boolean} onActivate Tab activation callback.
 */
export function renderSidePanelElements(
    documentObject,
    tabsContainer,
    bodyContainer,
    side,
    views,
    activeId,
    onActivate
) {
    if (tabsContainer) {
        const fragment = documentObject.createDocumentFragment();
        for (const view of views) {
            fragment.appendChild(
                buildPanelTabButton(documentObject, side, view, view.id === activeId, onActivate)
            );
        }
        tabsContainer.replaceChildren(fragment);
    }
    if (!bodyContainer) {
        return;
    }
    const bodyFragment = documentObject.createDocumentFragment();
    for (const view of views) {
        view.container.hidden = view.id !== activeId;
        bodyFragment.appendChild(view.container);
    }
    bodyContainer.replaceChildren(bodyFragment);
}

/**
 * Mounts an ordered list of `{ container }` slot items into a host container in a single reflow.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} hostContainer Destination host element.
 * @param {Array<{ container: HTMLElement }>} items Ordered slot descriptors.
 */
export function renderSlotContainers(documentObject, hostContainer, items) {
    const fragment = documentObject.createDocumentFragment();
    for (const item of items) {
        fragment.appendChild(item.container);
    }
    hostContainer.replaceChildren(fragment);
}

/**
 * Renders registered status bar plugin items split across left and right status bar slots.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {Array<ShellStatusItemEntry>} statusItems Registered status item descriptors.
 */
export function renderStatusBarItems(documentObject, elements, statusItems) {
    const sorted = sortByOrderThenId(statusItems);
    const leftFragment = documentObject.createDocumentFragment();
    const rightFragment = documentObject.createDocumentFragment();
    let rightCount = 0;

    for (const item of sorted) {
        if (item.align === "left") {
            leftFragment.appendChild(item.container);
        } else {
            rightFragment.appendChild(item.container);
            rightCount += 1;
        }
    }
    elements.statusBarLeftSlot?.replaceChildren(leftFragment);
    elements.statusBarRightSlot?.replaceChildren(rightFragment);
    if (elements.statusPluginSeparator) {
        elements.statusPluginSeparator.hidden = rightCount === 0;
    }
}

/**
 * Synchronizes collapsed CSS classes, toggle buttons, headers, and resize handles for both side panels.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {{ leftAvailable: boolean, leftVisible: boolean, rightAvailable: boolean, rightVisible: boolean }} layout Computed panel availability and visibility state.
 */
export function syncPanelLayoutElements(elements, layout) {
    if (elements.appShell) {
        elements.appShell.classList.toggle("left-panel-collapsed", !layout.leftVisible);
        elements.appShell.classList.toggle("right-panel-collapsed", !layout.rightVisible);
    }
    syncPanelToggleButton(
        elements.leftPanelToggleButton,
        "left",
        layout.leftAvailable,
        layout.leftVisible
    );
    syncPanelToggleButton(
        elements.rightPanelToggleButton,
        "right",
        layout.rightAvailable,
        layout.rightVisible
    );
    if (elements.leftPanelHeader) {
        elements.leftPanelHeader.hidden = !layout.leftVisible;
    }
    if (elements.leftPanelResizeHandle) {
        elements.leftPanelResizeHandle.hidden = !layout.leftVisible;
    }
    if (elements.rightPanelHeader) {
        elements.rightPanelHeader.hidden = !layout.rightVisible;
    }
    if (elements.rightPanelResizeHandle) {
        elements.rightPanelResizeHandle.hidden = !layout.rightVisible;
    }
}

/**
 * Synchronizes a side-panel toggle button's enabled, aria-pressed, and tooltip states.
 * @param {HTMLButtonElement | null | undefined} button Panel toggle button element.
 * @param {"left" | "right"} side Target side panel.
 * @param {boolean} available True when the active viewport plugin contributes views or footers to `side`.
 * @param {boolean} visible True when the side panel is currently expanded and visible.
 */
export function syncPanelToggleButton(button, side, available, visible) {
    if (!button) {
        return;
    }
    const lowerSide = side === "left" ? "left" : "right";
    const capitalizedSide = side === "left" ? "Left" : "Right";
    button.disabled = !available;
    if (available) {
        if (typeof button.removeAttribute === "function") {
            button.removeAttribute("disabled");
            button.removeAttribute("aria-disabled");
        }
        button.setAttribute("aria-pressed", String(visible));
        const label = `Toggle ${lowerSide} panel`;
        button.title = label;
        button.setAttribute("aria-label", label);
    } else {
        button.setAttribute("disabled", "");
        button.setAttribute("aria-disabled", "true");
        button.setAttribute("aria-pressed", "false");
        const label = `${capitalizedSide} panel unavailable for this view`;
        button.title = label;
        button.setAttribute("aria-label", label);
    }
}

/**
 * Synchronizes focused CSS classes and `data-focused` attributes across left and right viewport and titlebar panes.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {ViewportPaneId} focusedPaneId Currently focused pane identifier (`"left"` or `"right"`).
 */
export function syncViewportFocusElements(elements, focusedPaneId) {
    const isRightFocused = focusedPaneId === "right";
    if (elements.viewportPaneLeft) {
        elements.viewportPaneLeft.classList.toggle("viewport-pane-focused", !isRightFocused);
        elements.viewportPaneLeft.setAttribute("data-focused", String(!isRightFocused));
    }
    if (elements.viewportPaneRight) {
        elements.viewportPaneRight.classList.toggle("viewport-pane-focused", isRightFocused);
        elements.viewportPaneRight.setAttribute("data-focused", String(isRightFocused));
    }
    if (elements.titlebarPaneLeft) {
        elements.titlebarPaneLeft.classList.toggle("titlebar-pane-focused", !isRightFocused);
        elements.titlebarPaneLeft.setAttribute("data-focused", String(!isRightFocused));
    }
    if (elements.titlebarPaneRight) {
        elements.titlebarPaneRight.classList.toggle("titlebar-pane-focused", isRightFocused);
        elements.titlebarPaneRight.setAttribute("data-focused", String(isRightFocused));
    }
}

/**
 * Synchronizes vertical split classes, right pane visibility, split divider visibility, and focus markers.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {boolean} split True when vertical viewport split is active.
 * @param {ViewportPaneId} focusedPaneId Currently focused pane identifier.
 */
export function syncViewportSplitElements(elements, split, focusedPaneId) {
    const isSplit = Boolean(split);
    if (elements.appShell) {
        elements.appShell.classList.toggle("viewport-split", isSplit);
    }
    if (elements.viewportPaneRight) {
        elements.viewportPaneRight.hidden = !isSplit;
    }
    if (elements.viewportSplitResizeHandle) {
        elements.viewportSplitResizeHandle.hidden = !isSplit;
    }
    if (elements.titlebarPaneRight) {
        elements.titlebarPaneRight.hidden = !isSplit;
    }
    if (!isSplit && elements.viewportSplitDropOverlay) {
        elements.viewportSplitDropOverlay.hidden = true;
    }
    syncViewportFocusElements(elements, isSplit ? normalizeViewportPaneId(focusedPaneId) : "left");
}

/**
 * Synchronizes custom window frame classes and maximize/restore chrome elements with `windowState`.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {{ available?: boolean, frameMode?: string, maximized?: boolean }} windowState Current window state.
 */
export function syncWindowChromeElements(documentObject, elements, windowState) {
    const showCustomControls = Boolean(windowState.available) && windowState.frameMode === "custom";
    if (elements.windowControls) {
        elements.windowControls.hidden = !showCustomControls;
    }
    if (elements.appShell) {
        elements.appShell.classList.toggle("window-custom-frame", showCustomControls);
        elements.appShell.classList.toggle("window-maximized", Boolean(windowState.maximized));
    }
    if (elements.windowMaximizeButton) {
        const label = windowState.maximized ? "Restore window" : "Maximize window";
        elements.windowMaximizeButton.title = windowState.maximized ? "Restore" : "Maximize";
        elements.windowMaximizeButton.setAttribute("aria-label", label);
        const iconName = windowState.maximized ? "window-restore" : "window-maximize";
        elements.windowMaximizeButton.replaceChildren(
            createShellIcon(documentObject, iconName, "ui-icon-xs")
        );
    }
}

/**
 * Creates a single ribbon icon button element for one registered action entry.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellRibbonActionEntry} entry Registered ribbon action descriptor.
 * @param {() => void} onAfterClick Callback invoked after an action click.
 * @returns {HTMLButtonElement}
 */
function buildRibbonActionButton(documentObject, entry, onAfterClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "icon-btn";
    button.setAttribute("data-ribbon-action-id", entry.id);
    button.setAttribute("data-plugin-id", entry.pluginId);
    if (entry.elementId) {
        button.id = entry.elementId;
    }
    button.title = entry.tooltip || entry.title;
    button.setAttribute("aria-label", entry.title);
    if (typeof entry.isActive === "function") {
        button.setAttribute("aria-pressed", String(Boolean(entry.isActive())));
    }
    button.appendChild(createShellIcon(documentObject, entry.icon || "plug"));
    button.addEventListener("click", () => {
        if (typeof entry.onClick === "function") {
            entry.onClick();
            onAfterClick();
        }
    });
    return button;
}
