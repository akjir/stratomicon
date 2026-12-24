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

    const disposers = [];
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

    const renderStatusItems = (topBarItems) => {
        const sorted = sortByOrderThenId(Array.isArray(topBarItems) ? topBarItems : []);
        const fragment = documentObject.createDocumentFragment();
        for (const item of sorted) {
            if (item?.container) {
                fragment.appendChild(item.container);
            }
        }
        pluginStatusSlot.replaceChildren(fragment);
        pluginStatusSlot.hidden = sorted.length === 0;
    };

    const syncWindowControls = (windowState) => {
        const showCustomControls = Boolean(
            windowState?.available && windowState?.frameMode === "custom"
        );
        if (windowControls) {
            windowControls.hidden = !showCustomControls;
        }
        if (windowMaximizeButton) {
            const maximized = Boolean(windowState?.maximized);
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
        }
    };

    const render = (renderContext) => {
        const { policy, theme, topBarItems, windowState } = renderContext;
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const visibleCount = store.getVisibleWorkspaceCount();

        const wsFragment = documentObject.createDocumentFragment();
        for (let id = 1; id <= visibleCount; id += 1) {
            const workspace = store.getWorkspace(id);
            const windowCount = store.getWorkspaceWindows(id).length;
            const isActive = id === activeWorkspaceId;

            const pill = documentObject.createElement("button");
            pill.type = "button";
            pill.className = "tile-ws-pill";
            pill.dataset.workspaceId = String(id);
            pill.dataset.workspaceDropTarget = String(id);
            pill.dataset.occupied = windowCount > 0 ? "true" : "false";
            pill.setAttribute("role", "tab");
            pill.setAttribute("aria-selected", String(isActive));
            pill.title = workspace?.label
                ? `Workspace ${id}: ${workspace.label} (Ctrl+${id} / Alt+${id}; double-click to rename)`
                : `Workspace ${id} (Ctrl+${id} / Alt+${id}; double-click to rename)`;

            pill.appendChild(createSpan(documentObject, "tile-ws-num", String(id)));
            if (workspace?.label) {
                pill.appendChild(createSpan(documentObject, "tile-ws-name", workspace.label));
            }
            if (windowCount > 0) {
                pill.appendChild(createSpan(documentObject, "tile-ws-count", String(windowCount)));
            }
            pill.addEventListener("click", () => onSwitchWorkspace(id));
            pill.addEventListener("dblclick", () =>
                onRenameWorkspace(id, workspace?.label ?? null)
            );
            wsFragment.appendChild(pill);
        }
        workspaceStrip.replaceChildren(wsFragment);
        addWorkspaceBtn.hidden = visibleCount >= MAX_WORKSPACES;

        const activeWorkspace = store.getActiveWorkspace();
        const openWindows = store.getWorkspaceWindows(activeWorkspaceId);
        const focusedRecord = activeWorkspace?.focusedWindowId
            ? store.getWindow(activeWorkspace.focusedWindowId)
            : null;
        if (focusedRecord) {
            const position = Math.max(
                1,
                openWindows.findIndex((item) => item.windowId === focusedRecord.windowId) + 1
            );
            switcherPill.replaceChildren(
                createShellIcon(documentObject, focusedRecord.icon, "ui-icon-xs"),
                createSpan(documentObject, "tile-active-window-title", focusedRecord.title),
                createSpan(
                    documentObject,
                    "tile-active-window-counter",
                    `${position}/${openWindows.length}`
                )
            );
        } else {
            switcherPill.replaceChildren(
                createShellIcon(documentObject, "grid", "ui-icon-xs"),
                createSpan(documentObject, "tile-active-window-title", "Empty workspace"),
                createSpan(documentObject, "tile-active-window-counter", "0")
            );
        }

        const isMaximized = policy.effectiveMode !== "tiled";
        modeToggleBtn.setAttribute("aria-pressed", String(isMaximized));
        modeToggleBtn.dataset.autoMax =
            policy.effectiveMode === "maximized-auto" ? "true" : "false";
        const modeLabel =
            policy.effectiveMode === "maximized-auto"
                ? policy.autoMaximizeReason === "mobile"
                    ? "Mobile max"
                    : "Auto-max"
                : policy.effectiveMode === "maximized-user"
                  ? "Maximized"
                  : "Tiled";
        modeToggleBtn.replaceChildren(
            createShellIcon(documentObject, isMaximized ? "maximize" : "grid", "ui-icon-xs"),
            createSpan(documentObject, "tile-topbar-pill-label", modeLabel)
        );

        const headerPinned = store.getHeaderVisibility() === "pinned";
        headerModeBtn.setAttribute("aria-pressed", String(headerPinned));
        headerModeBtn.replaceChildren(
            createShellIcon(documentObject, headerPinned ? "eye" : "eye-off", "ui-icon-xs"),
            createSpan(
                documentObject,
                "tile-topbar-pill-label",
                headerPinned ? "Headers pinned" : "Auto headers"
            )
        );

        themeBtn.replaceChildren(
            createShellIcon(documentObject, theme === "light" ? "moon" : "sun", "ui-icon-xs")
        );

        if (topBarItems !== undefined) {
            renderStatusItems(topBarItems);
        }
        if (windowState !== undefined) {
            syncWindowControls(windowState);
        }
    };

    return {
        dispose() {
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
            transportBadge.textContent = String(text ?? "");
            transportBadge.dataset.tone = isError ? "error" : "info";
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
