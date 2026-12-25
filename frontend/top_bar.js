// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Region B (Top Bar) controller: fixed-expandable Hyprland workspace strip (1..5 -> 9) with
 * drag-drop targets and inline rename, Active Window Fast Switcher pill, layout mode & window
 * header visibility toggles, frameless OS drag zone, plugin `top_bar` status pills, keyboard
 * shortcuts trigger, theme toggle, and pinned desktop OS window controls.
 */

import { sortByOrderThenId } from "./shell_dom.js";
import { createShellIcon } from "./shell_icons.js";
import { MAX_WORKSPACES } from "./tile_types.js";

/**
 * Creates the Region B Top Bar controller bound to static skeleton containers in `index.html`.
 * @param {{ container: HTMLElement, documentObject: Document, onExpandWorkspaces: () => void, onOpenFastSwitcher: () => void, onOpenShortcuts: () => void, onRenameWorkspace: (workspaceId: number, currentLabel: string | null) => void, onSwitchWorkspace: (workspaceId: number) => void, onToggleHeaderVisibility: () => void, onToggleMaximizeMode: () => void, onToggleTheme: () => void, store: TileWorkspaceStore }} options Controller dependencies.
 */
export function createTopBar(options) {
    const {
        container,
        documentObject,
        onExpandWorkspaces,
        onOpenFastSwitcher,
        onOpenShortcuts,
        onRenameWorkspace,
        onSwitchWorkspace,
        onToggleHeaderVisibility,
        onToggleMaximizeMode,
        onToggleTheme,
        store,
    } = options;

    const workspaceStrip =
        container.querySelector("#tile-workspace-strip") ??
        createChild(documentObject, "div", "tile-workspace-strip");
    const addWorkspaceBtn =
        container.querySelector("#tile-ws-add-btn") ??
        createChild(documentObject, "button", "tile-ws-add-btn");
    const switcherPill =
        container.querySelector("#tile-active-window-pill") ??
        createChild(documentObject, "button", "tile-active-window-pill");
    const modeToggleBtn =
        container.querySelector("#tile-mode-toggle-btn") ??
        createChild(documentObject, "button", "tile-topbar-pill-btn");
    const headerModeBtn =
        container.querySelector("#tile-header-mode-btn") ??
        createChild(documentObject, "button", "tile-topbar-pill-btn tile-topbar-desktop-only");
    const pluginStatusSlot =
        container.querySelector("#topbar-status-slot") ??
        createChild(documentObject, "div", "tile-topbar-status-slot");
    const transportBadge = /** @type {HTMLElement | null} */ (
        container.querySelector("#transport-badge")
    );
    const shortcutsBtn =
        container.querySelector("#tile-shortcuts-btn") ??
        createChild(documentObject, "button", "tile-topbar-icon-btn");
    const themeBtn =
        container.querySelector("#tile-theme-btn") ??
        createChild(documentObject, "button", "tile-topbar-icon-btn");
    const windowControls = /** @type {HTMLElement | null} */ (
        container.querySelector("#window-controls")
    );
    const windowMaximizeButton = /** @type {HTMLButtonElement | null} */ (
        container.querySelector("#window-maximize-button")
    );

    const abortController = new AbortController();
    const disposers = [];
    /** @type {Map<number, { countSpan: HTMLSpanElement, element: HTMLButtonElement, isActive: boolean | null, label: string | null, nameSpan: HTMLSpanElement, numSpan: HTMLSpanElement, occupied: boolean | null, title: string, windowCount: number }>} */
    const workspacePills = new Map();

    let lastAddWorkspaceHidden = /** @type {boolean | null} */ (null);
    let lastHeaderPinned = /** @type {boolean | null} */ (null);
    let lastModeKey = "";
    let lastShowCustomControls = /** @type {boolean | null} */ (null);
    let lastSwitcherKey = "";
    let lastThemeIcon = "";
    let lastTransportText = /** @type {string | null} */ (null);
    let lastTransportTone = "";
    let lastWindowMaximized = /** @type {boolean | null} */ (null);

    const bind = (target, eventName, handler) => {
        if (!target || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler);
        disposers.push(() => target.removeEventListener(eventName, handler));
    };

    if (addWorkspaceBtn.childNodes.length === 0) {
        addWorkspaceBtn.appendChild(createShellIcon(documentObject, "plus", "ui-icon-xs"));
    }
    if (shortcutsBtn.childNodes.length === 0) {
        shortcutsBtn.appendChild(createShellIcon(documentObject, "keyboard", "ui-icon-xs"));
    }

    bind(addWorkspaceBtn, "click", onExpandWorkspaces);
    bind(switcherPill, "click", onOpenFastSwitcher);
    bind(modeToggleBtn, "click", onToggleMaximizeMode);
    bind(headerModeBtn, "click", onToggleHeaderVisibility);
    bind(shortcutsBtn, "click", onOpenShortcuts);
    bind(themeBtn, "click", onToggleTheme);

    const getOrCreateWorkspacePill = (workspaceId) => {
        let entry = workspacePills.get(workspaceId);
        if (entry) {
            return entry;
        }
        const pill = documentObject.createElement("button");
        pill.type = "button";
        pill.className = "tile-ws-pill";
        pill.dataset.workspaceId = String(workspaceId);
        pill.dataset.workspaceDropTarget = String(workspaceId);
        pill.setAttribute("role", "tab");

        const numSpan = createSpan(documentObject, "tile-ws-num", String(workspaceId));
        const nameSpan = createSpan(documentObject, "tile-ws-name", "");
        const countSpan = createSpan(documentObject, "tile-ws-count", "");
        pill.appendChild(numSpan);

        pill.addEventListener("click", () => onSwitchWorkspace(workspaceId), {
            signal: abortController.signal,
        });
        pill.addEventListener(
            "dblclick",
            () => onRenameWorkspace(workspaceId, store.getWorkspace(workspaceId)?.label ?? null),
            { signal: abortController.signal }
        );

        entry = {
            countSpan,
            element: pill,
            isActive: null,
            label: null,
            nameSpan,
            numSpan,
            occupied: null,
            title: "",
            windowCount: 0,
        };
        workspacePills.set(workspaceId, entry);
        return entry;
    };

    const renderStatusItems = (topBarItems) => {
        const sorted = sortByOrderThenId(Array.isArray(topBarItems) ? topBarItems : []);
        /** @type {Array<HTMLElement>} */
        const desiredContainers = [];
        for (const item of sorted) {
            if (item?.container) {
                desiredContainers.push(item.container);
            }
        }
        reconcileElementChildren(pluginStatusSlot, desiredContainers);
        const shouldHide = desiredContainers.length === 0;
        if (pluginStatusSlot.hidden !== shouldHide) {
            pluginStatusSlot.hidden = shouldHide;
        }
    };

    const syncWindowControls = (windowState) => {
        const showCustomControls = Boolean(
            windowState?.available && windowState?.frameMode === "custom"
        );
        if (windowControls && lastShowCustomControls !== showCustomControls) {
            windowControls.hidden = !showCustomControls;
            lastShowCustomControls = showCustomControls;
        }
        if (windowMaximizeButton) {
            const maximized = Boolean(windowState?.maximized);
            if (lastWindowMaximized !== maximized) {
                windowMaximizeButton.setAttribute(
                    "aria-label",
                    maximized ? "Restore window" : "Maximize window"
                );
                windowMaximizeButton.setAttribute("title", maximized ? "Restore" : "Maximize");
                windowMaximizeButton.replaceChildren(
                    createShellIcon(
                        documentObject,
                        maximized ? "window-restore" : "window-maximize",
                        "ui-icon-xs"
                    )
                );
                lastWindowMaximized = maximized;
            }
        }
    };

    const render = (renderContext) => {
        const { policy, theme, topBarItems, windowState } = renderContext;
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const visibleCount = store.getVisibleWorkspaceCount();

        /** @type {Map<number, number>} */
        const windowCountsByWorkspace = new Map();
        for (const record of store.getAllWindows()) {
            windowCountsByWorkspace.set(
                record.workspaceId,
                (windowCountsByWorkspace.get(record.workspaceId) ?? 0) + 1
            );
        }

        /** @type {Array<HTMLButtonElement>} */
        const visiblePillElements = [];
        for (let id = 1; id <= visibleCount; id += 1) {
            const workspace = store.getWorkspace(id);
            const windowCount = windowCountsByWorkspace.get(id) ?? 0;
            const isActive = id === activeWorkspaceId;
            const occupied = windowCount > 0;
            const label = workspace?.label ?? null;
            const title = label
                ? `Workspace ${id}: ${label} (Ctrl+${id} / Alt+${id}; double-click to rename)`
                : `Workspace ${id} (Ctrl+${id} / Alt+${id}; double-click to rename)`;

            const entry = getOrCreateWorkspacePill(id);
            if (entry.occupied !== occupied) {
                entry.element.dataset.occupied = occupied ? "true" : "false";
                entry.occupied = occupied;
            }
            if (entry.isActive !== isActive) {
                entry.element.setAttribute("aria-selected", String(isActive));
                entry.isActive = isActive;
            }
            if (entry.title !== title) {
                entry.element.title = title;
                entry.title = title;
            }

            const hadLabel = Boolean(entry.label);
            const hasLabel = Boolean(label);
            const hadCount = entry.windowCount > 0;
            const hasCount = windowCount > 0;
            if (entry.label !== label) {
                entry.nameSpan.textContent = label ?? "";
                entry.label = label;
            }
            if (entry.windowCount !== windowCount) {
                entry.countSpan.textContent = hasCount ? String(windowCount) : "";
                entry.windowCount = windowCount;
            }
            if (hadLabel !== hasLabel || hadCount !== hasCount) {
                /** @type {Array<HTMLElement>} */
                const desiredChildren = [entry.numSpan];
                if (hasLabel) {
                    desiredChildren.push(entry.nameSpan);
                }
                if (hasCount) {
                    desiredChildren.push(entry.countSpan);
                }
                reconcileElementChildren(entry.element, desiredChildren);
            }
            visiblePillElements.push(entry.element);
        }
        reconcileElementChildren(workspaceStrip, visiblePillElements);

        const nextAddWorkspaceHidden = visibleCount >= MAX_WORKSPACES;
        if (lastAddWorkspaceHidden !== nextAddWorkspaceHidden) {
            addWorkspaceBtn.hidden = nextAddWorkspaceHidden;
            lastAddWorkspaceHidden = nextAddWorkspaceHidden;
        }

        const activeWorkspace = store.getActiveWorkspace();
        const openWindows = store.getWorkspaceWindows(activeWorkspaceId);
        const focusedRecord = activeWorkspace?.focusedWindowId
            ? store.getWindow(activeWorkspace.focusedWindowId)
            : null;
        const switcherIcon = focusedRecord ? focusedRecord.icon : "grid";
        const switcherTitle = focusedRecord ? focusedRecord.title : "Empty workspace";
        const switcherCounter = focusedRecord
            ? `${Math.max(1, openWindows.findIndex((item) => item.windowId === focusedRecord.windowId) + 1)}/${openWindows.length}`
            : "0";
        const switcherKey = `${switcherIcon}\0${switcherTitle}\0${switcherCounter}`;
        if (switcherKey !== lastSwitcherKey) {
            switcherPill.replaceChildren(
                createShellIcon(documentObject, switcherIcon, "ui-icon-xs"),
                createSpan(documentObject, "tile-active-window-title", switcherTitle),
                createSpan(documentObject, "tile-active-window-counter", switcherCounter)
            );
            lastSwitcherKey = switcherKey;
        }

        const isMaximized = policy.effectiveMode !== "tiled";
        const isAutoMax = policy.effectiveMode === "maximized-auto";
        const modeLabel = isAutoMax
            ? policy.autoMaximizeReason === "mobile"
                ? "Mobile max"
                : "Auto-max"
            : policy.effectiveMode === "maximized-user"
              ? "Maximized"
              : "Tiled";
        const modeKey = `${isMaximized ? "1" : "0"}\0${isAutoMax ? "1" : "0"}\0${modeLabel}`;
        if (modeKey !== lastModeKey) {
            modeToggleBtn.setAttribute("aria-pressed", String(isMaximized));
            modeToggleBtn.dataset.autoMax = isAutoMax ? "true" : "false";
            modeToggleBtn.replaceChildren(
                createShellIcon(documentObject, isMaximized ? "maximize" : "grid", "ui-icon-xs"),
                createSpan(documentObject, "tile-topbar-pill-label", modeLabel)
            );
            lastModeKey = modeKey;
        }

        const headerPinned = store.getHeaderVisibility() === "pinned";
        if (headerPinned !== lastHeaderPinned) {
            headerModeBtn.setAttribute("aria-pressed", String(headerPinned));
            headerModeBtn.replaceChildren(
                createShellIcon(documentObject, headerPinned ? "eye" : "eye-off", "ui-icon-xs"),
                createSpan(
                    documentObject,
                    "tile-topbar-pill-label",
                    headerPinned ? "Headers pinned" : "Auto headers"
                )
            );
            lastHeaderPinned = headerPinned;
        }

        const themeIcon = theme === "light" ? "moon" : "sun";
        if (themeIcon !== lastThemeIcon) {
            themeBtn.replaceChildren(createShellIcon(documentObject, themeIcon, "ui-icon-xs"));
            lastThemeIcon = themeIcon;
        }

        if (topBarItems !== undefined) {
            renderStatusItems(topBarItems);
        }
        if (windowState !== undefined) {
            syncWindowControls(windowState);
        }
    };

    return {
        dispose() {
            abortController.abort();
            workspacePills.clear();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
        },
        render,
        renderStatusItems,
        setTransportBadge(text, isError = false) {
            if (!transportBadge) {
                return;
            }
            const nextText = String(text ?? "");
            const nextTone = isError ? "error" : "info";
            if (lastTransportText !== nextText) {
                transportBadge.textContent = nextText;
                lastTransportText = nextText;
            }
            if (lastTransportTone !== nextTone) {
                transportBadge.dataset.tone = nextTone;
                lastTransportTone = nextTone;
            }
        },
        syncWindowControls,
    };
}

function createChild(documentObject, tagName, className) {
    const node = documentObject.createElement(tagName);
    node.className = className;
    return node;
}

function createSpan(documentObject, className, text) {
    const span = documentObject.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
}

function reconcileElementChildren(parent, desiredChildren) {
    const currentChildren = parent.children;
    if (currentChildren.length === desiredChildren.length) {
        let allMatch = true;
        for (let index = 0; index < desiredChildren.length; index += 1) {
            if (currentChildren[index] !== desiredChildren[index]) {
                allMatch = false;
                break;
            }
        }
        if (allMatch) {
            return;
        }
    }

    const desiredSet = new Set(desiredChildren);
    for (const existing of [...parent.childNodes]) {
        if (!desiredSet.has(existing)) {
            parent.removeChild(existing);
        }
    }

    if (typeof parent.insertBefore === "function") {
        for (let index = 0; index < desiredChildren.length; index += 1) {
            const desiredNode = desiredChildren[index];
            const currentAtIndex = parent.children[index] ?? null;
            if (currentAtIndex === desiredNode) {
                continue;
            }
            parent.insertBefore(desiredNode, currentAtIndex);
        }
        return;
    }

    // Fallback for minimal mock DOM implementations without insertBefore.
    const remaining = parent.children;
    let prefixMatches = true;
    for (let index = 0; index < remaining.length; index += 1) {
        if (remaining[index] !== desiredChildren[index]) {
            prefixMatches = false;
            break;
        }
    }
    if (prefixMatches) {
        for (let index = remaining.length; index < desiredChildren.length; index += 1) {
            parent.appendChild(desiredChildren[index]);
        }
        return;
    }
    for (const desiredNode of desiredChildren) {
        parent.appendChild(desiredNode);
    }
}
