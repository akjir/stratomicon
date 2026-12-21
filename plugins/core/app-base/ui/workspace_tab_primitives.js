// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core dual-pane workspace tab creation, lookup, activation, history stepping, and mode setters.
 */

export const MAX_OPEN_TABS = 24;

/**
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 * @typedef {import("./workspace_types.js").WorkspaceTabPane} WorkspaceTabPane
 * @typedef {import("./workspace_types.js").WorkspaceTabState} WorkspaceTabState
 */

/**
 * Activates an existing workspace tab by ID within `paneId` (or whichever pane holds `tabId`) and focuses that pane.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Target tab ID.
 * @param {ViewportPaneId | null} [paneId] Optional constraining pane ID.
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
 * Returns the total count of open tabs across both `"left"` and `"right"` panes.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @returns {number}
 */
export function countTotalOpenTabs(workspace) {
    return workspace.panes.left.tabs.length + workspace.panes.right.tabs.length;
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
 * Initializes an unsplit workspace containing one fresh empty `New tab` in the left pane.
 * @returns {WorkspaceTabState}
 */
export function createTabWorkspace() {
    /** @type {WorkspaceTabState} */
    const workspace = {
        focusedPaneId: "left",
        nextTabNumber: 1,
        panes: {
            left: { activeTabId: "", tabs: [] },
            right: { activeTabId: "", tabs: [] },
        },
        split: false,
    };
    const initialTab = createEmptyTab(workspace);
    workspace.panes.left.tabs.push(initialTab);
    workspace.panes.left.activeTabId = initialTab.id;
    return workspace;
}

/**
 * Ensures the primary left pane always contains at least one tab and a valid `activeTabId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 */
export function ensurePrimaryPaneNonEmpty(workspace) {
    const leftPane = workspace.panes.left;
    if (leftPane.tabs.length === 0) {
        const replacement = createEmptyTab(workspace);
        leftPane.tabs.push(replacement);
        leftPane.activeTabId = replacement.id;
        return;
    }
    if (!leftPane.tabs.some((tab) => tab.id === leftPane.activeTabId)) {
        leftPane.activeTabId = leftPane.tabs[0].id;
    }
}

/**
 * Locates `tabId` across visible workspace panes, returning its pane ID, pane record, index, and tab object.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Target tab ID.
 * @returns {{ index: number, pane: WorkspaceTabPane, paneId: ViewportPaneId, tab: WorkspaceTab } | null}
 */
export function findTabLocation(workspace, tabId) {
    const paneIds = workspace.split
        ? /** @type {const} */ (["left", "right"])
        : /** @type {const} */ (["left"]);
    for (const paneId of paneIds) {
        const pane = workspace.panes[paneId];
        const index = pane.tabs.findIndex((tab) => tab.id === tabId);
        if (index !== -1) {
            return { index, pane, paneId, tab: pane.tabs[index] };
        }
    }
    return null;
}

/**
 * Returns the active tab in `paneId` (defaulting to `workspace.focusedPaneId`), or `null` when unavailable.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
 * @returns {WorkspaceTab | null}
 */
export function getActiveTab(workspace, paneId = null) {
    const resolvedPaneId = resolveReadablePaneId(workspace, paneId);
    const pane = workspace.panes[resolvedPaneId];
    return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? null;
}

/**
 * Returns the ordered tab array belonging to `paneId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @returns {Array<WorkspaceTab>}
 */
export function getPaneTabs(workspace, paneId) {
    if (paneId !== "left" && paneId !== "right") {
        return [];
    }
    return workspace.panes[paneId].tabs;
}

/**
 * Steps backward (`-1`) or forward (`1`) through the active tab's navigation history in `paneId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {number} delta History offset (`-1` or `1`).
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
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
 * Resolves a readable pane ID constrained to active panes (`"right"` falls back to `"left"` when unsplit).
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} paneId Candidate pane ID.
 * @returns {ViewportPaneId}
 */
export function resolveReadablePaneId(workspace, paneId) {
    const candidate = paneId === "left" || paneId === "right" ? paneId : workspace.focusedPaneId;
    if (candidate === "right" && !workspace.split) {
        return "left";
    }
    return candidate === "right" ? "right" : "left";
}

/**
 * Resolves a destination pane ID where explicit `"right"` is allowed even before split opens.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} paneId Candidate pane ID.
 * @returns {ViewportPaneId}
 */
export function resolveWritablePaneId(workspace, paneId) {
    if (paneId === "left" || paneId === "right") {
        return paneId;
    }
    return workspace.split && workspace.focusedPaneId === "right" ? "right" : "left";
}

/**
 * Updates the active tab's persisted editing mode (`false` for Display, `true` for Edit) in `paneId`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {boolean} editMode Target editing flag.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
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
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {boolean} rawMode Target raw source flag.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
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
 * Sets the focused pane ID when valid (`"right"` requires an active split).
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @returns {boolean}
 */
export function setFocusedPane(workspace, paneId) {
    if (paneId !== "left" && paneId !== "right") {
        return false;
    }
    if (paneId === "right" && !workspace.split) {
        return false;
    }
    workspace.focusedPaneId = paneId;
    return true;
}
