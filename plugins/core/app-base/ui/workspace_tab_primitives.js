// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window workspace tab creation, dynamic window-slot lifecycle, lookup, activation,
 * history stepping, and mode setters for `app-base`.
 */

export const MAX_OPEN_TABS = 48;

/**
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 * @typedef {import("./workspace_types.js").WorkspaceTabPane} WorkspaceTabPane
 * @typedef {import("./workspace_types.js").WorkspaceTabState} WorkspaceTabState
 */

/**
 * Activates an existing workspace tab by ID within `paneId` (or whichever window holds `tabId`) and focuses it.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} tabId Target tab ID.
 * @param {string | null} [paneId] Optional constraining window ID.
 * @returns {boolean}
 */
export function activateTab(workspace, tabId, paneId = null) {
    const location = findTabLocation(workspace, tabId);
    if (location === null) {
        return false;
    }
    if (paneId !== null && location.paneId !== paneId) {
        return false;
    }
    location.pane.activeTabId = tabId;
    workspace.focusedPaneId = location.paneId;
    return true;
}

/**
 * Returns true when `tab` can step backward in its document navigation history.
 * @param {WorkspaceTab | null} tab Tab state.
 * @returns {boolean}
 */
export function canNavigateBack(tab) {
    return tab !== null && Number.isInteger(tab.historyIndex) && tab.historyIndex > 0;
}

/**
 * Returns true when `tab` can step forward in its document navigation history.
 * @param {WorkspaceTab | null} tab Tab state.
 * @returns {boolean}
 */
export function canNavigateForward(tab) {
    return (
        tab !== null &&
        Number.isInteger(tab.historyIndex) &&
        tab.historyIndex >= 0 &&
        tab.historyIndex < tab.history.length - 1
    );
}

/**
 * Returns the total count of open tabs across all mounted `app-base` windows.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @returns {number}
 */
export function countTotalOpenTabs(workspace) {
    let total = 0;
    for (const pane of Object.values(workspace.panes)) {
        total += pane.tabs.length;
    }
    return total;
}

/**
 * Creates a fresh empty tab record and increments `workspace.nextTabNumber`.
 * @param {{ nextTabNumber: number }} workspace Tab workspace state.
 * @returns {WorkspaceTab}
 */
export function createEmptyTab(workspace) {
    const tabId = `tab-${workspace.nextTabNumber}`;
    workspace.nextTabNumber += 1;
    return {
        editMode: false,
        entityId: null,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        id: tabId,
        rawMode: false,
        scrollTop: 0,
        vaultFilePath: null,
    };
}

/**
 * Creates a new tab pre-populated with one `.nom` entity and initial history entry.
 * @param {{ nextTabNumber: number }} workspace Tab workspace state.
 * @param {string} entityId Stable entity identifier.
 * @param {string | null} blockId Optional highlighted block identifier.
 * @returns {WorkspaceTab}
 */
export function createEntityTab(workspace, entityId, blockId) {
    const nextTab = createEmptyTab(workspace);
    nextTab.entityId = entityId;
    nextTab.vaultFilePath = null;
    nextTab.highlightedBlockId = blockId;
    nextTab.history = [entityId];
    nextTab.historyIndex = 0;
    return nextTab;
}

/**
 * Initializes a multi-window tab workspace state, optionally seeding `initialPaneId` with one empty tab.
 * @param {string | null} [initialPaneId] Optional initial window ID.
 * @returns {WorkspaceTabState}
 */
export function createTabWorkspace(initialPaneId = null) {
    /** @type {WorkspaceTabState} */
    const workspace = {
        focusedPaneId: null,
        nextTabNumber: 1,
        panes: Object.create(null),
    };
    if (typeof initialPaneId === "string" && initialPaneId.length > 0) {
        ensureWindowPane(workspace, initialPaneId);
    }
    return workspace;
}

/**
 * Ensures `paneId` exists in `workspace.panes` with at least one tab and a valid `activeTabId`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} paneId Target window ID.
 * @returns {WorkspaceTabPane}
 */
export function ensureWindowPane(workspace, paneId) {
    let pane = Object.hasOwn(workspace.panes, paneId) ? workspace.panes[paneId] : null;
    if (pane === null) {
        pane = { activeTabId: "", tabs: [] };
        workspace.panes[paneId] = pane;
    }
    if (pane.tabs.length === 0) {
        const replacement = createEmptyTab(workspace);
        pane.tabs.push(replacement);
        pane.activeTabId = replacement.id;
    } else if (!pane.tabs.some((tab) => tab.id === pane.activeTabId)) {
        pane.activeTabId = pane.tabs[0].id;
    }
    if (workspace.focusedPaneId === null || !Object.hasOwn(workspace.panes, workspace.focusedPaneId)) {
        workspace.focusedPaneId = paneId;
    }
    return pane;
}

/**
 * Removes `paneId` from `workspace.panes` when its Tile Window closes and updates `focusedPaneId`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} paneId Closed window ID.
 */
export function removeWindowPane(workspace, paneId) {
    if (Object.hasOwn(workspace.panes, paneId)) {
        delete workspace.panes[paneId];
    }
    if (workspace.focusedPaneId === paneId) {
        const remainingIds = Object.keys(workspace.panes);
        workspace.focusedPaneId = remainingIds.length > 0 ? remainingIds[0] : null;
    }
}

/**
 * Locates `tabId` across all windows in `workspace`, returning its window ID, pane record, index, and tab object.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} tabId Target tab ID.
 * @returns {{ index: number, pane: WorkspaceTabPane, paneId: string, tab: WorkspaceTab } | null}
 */
export function findTabLocation(workspace, tabId) {
    for (const [paneId, pane] of Object.entries(workspace.panes)) {
        const index = pane.tabs.findIndex((tab) => tab.id === tabId);
        if (index !== -1) {
            return { index, pane, paneId, tab: pane.tabs[index] };
        }
    }
    return null;
}

/**
 * Returns the active tab in `paneId` (defaulting to `workspace.focusedPaneId`), or `null` when unavailable.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string | null} [paneId] Optional target window ID.
 * @returns {WorkspaceTab | null}
 */
export function getActiveTab(workspace, paneId = null) {
    const resolvedPaneId = resolveReadablePaneId(workspace, paneId);
    if (resolvedPaneId === null) {
        return null;
    }
    const pane = workspace.panes[resolvedPaneId];
    return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? null;
}

/**
 * Returns the ordered tab array belonging to `paneId`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} paneId Target window ID.
 * @returns {Array<WorkspaceTab>}
 */
export function getPaneTabs(workspace, paneId) {
    if (typeof paneId !== "string" || !Object.hasOwn(workspace.panes, paneId)) {
        return [];
    }
    return workspace.panes[paneId].tabs;
}

/**
 * Steps backward (`-1`) or forward (`1`) through the active tab's navigation history in `paneId`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {number} delta History offset (`-1` or `1`).
 * @param {string | null} [paneId] Optional target window ID.
 * @returns {string | null}
 */
export function navigateTabHistory(workspace, delta, paneId = null) {
    const activeTab = getActiveTab(workspace, paneId);
    if (activeTab === null || !Number.isInteger(delta) || delta === 0) {
        return null;
    }
    const nextIndex = activeTab.historyIndex + delta;
    if (nextIndex < 0 || nextIndex >= activeTab.history.length) {
        return null;
    }
    activeTab.historyIndex = nextIndex;
    activeTab.entityId = activeTab.history[nextIndex];
    activeTab.vaultFilePath = null;
    activeTab.highlightedBlockId = null;
    activeTab.scrollTop = 0;
    return activeTab.entityId;
}

/**
 * Resolves a readable window ID from an explicit candidate, `focusedPaneId`, or first registered window.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string | null} paneId Candidate window ID.
 * @returns {string | null}
 */
export function resolveReadablePaneId(workspace, paneId) {
    if (typeof paneId === "string" && Object.hasOwn(workspace.panes, paneId)) {
        return paneId;
    }
    if (
        typeof workspace.focusedPaneId === "string" &&
        Object.hasOwn(workspace.panes, workspace.focusedPaneId)
    ) {
        return workspace.focusedPaneId;
    }
    const keys = Object.keys(workspace.panes);
    return keys.length > 0 ? keys[0] : null;
}

/**
 * Resolves a writable window ID, preserving an explicit non-empty `paneId` even if not yet initialized.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string | null} paneId Candidate window ID.
 * @returns {string | null}
 */
export function resolveWritablePaneId(workspace, paneId) {
    if (typeof paneId === "string" && paneId.length > 0) {
        return paneId;
    }
    return resolveReadablePaneId(workspace, null);
}

/**
 * Updates the active tab's persisted editing mode (`false` for Display, `true` for Edit) in `paneId`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {boolean} editMode Target editing flag.
 * @param {string | null} [paneId] Optional target window ID.
 */
export function setActiveTabEditMode(workspace, editMode, paneId = null) {
    if (typeof editMode !== "boolean") {
        return;
    }
    const activeTab = getActiveTab(workspace, paneId);
    if (activeTab !== null) {
        activeTab.editMode = editMode;
    }
}

/**
 * Updates the active tab's persisted raw source mode (`false` for rendered view, `true` for Raw `.nom`) in `paneId`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {boolean} rawMode Target raw source flag.
 * @param {string | null} [paneId] Optional target window ID.
 */
export function setActiveTabRawMode(workspace, rawMode, paneId = null) {
    if (typeof rawMode !== "boolean") {
        return;
    }
    const activeTab = getActiveTab(workspace, paneId);
    if (activeTab !== null) {
        activeTab.rawMode = rawMode;
    }
}

/**
 * Sets `workspace.focusedPaneId` when `paneId` exists in `workspace.panes`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} paneId Target window ID.
 * @returns {boolean}
 */
export function setFocusedPane(workspace, paneId) {
    if (typeof paneId !== "string" || !Object.hasOwn(workspace.panes, paneId)) {
        return false;
    }
    workspace.focusedPaneId = paneId;
    return true;
}
