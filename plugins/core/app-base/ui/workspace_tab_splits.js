// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free tab closing, reordering, entity/file purging, and path-rewrite mutations across
 * all mounted windows in `WorkspaceTabState`.
 */

import { normalizeVaultRelativePath, rewriteFolderPrefix } from "./workspace_helpers.js";
import {
    createEmptyTab,
    ensureWindowPane,
    findTabLocation,
    getActiveTab,
} from "./workspace_tab_primitives.js";

/**
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 * @typedef {import("./workspace_types.js").WorkspaceTabPane} WorkspaceTabPane
 * @typedef {import("./workspace_types.js").WorkspaceTabState} WorkspaceTabState
 */

/**
 * Closes every tab in the target window except `keepTabId` without touching sibling windows.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} keepTabId Tab ID to retain.
 * @param {string | null} [paneId] Optional target window ID.
 * @returns {boolean}
 */
export function closeOtherTabs(workspace, keepTabId, paneId = null) {
    const location = findTabLocation(workspace, keepTabId);
    if (location === null) {
        return false;
    }
    if (paneId !== null && location.paneId !== paneId) {
        return false;
    }
    location.pane.tabs = [location.tab];
    location.pane.activeTabId = location.tab.id;
    return true;
}

/**
 * Closes a tab by ID within its owning window, preserving one fresh empty tab when the last tab closes.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} tabId Target tab ID.
 * @param {string | null} [paneId] Optional constraining window ID.
 * @returns {{ closedActive: boolean, nextActiveTab: WorkspaceTab | null, paneId: string | null }}
 */
export function closeTab(workspace, tabId, paneId = null) {
    const location = findTabLocation(workspace, tabId);
    if (location === null || (paneId !== null && location.paneId !== paneId)) {
        return {
            closedActive: false,
            nextActiveTab: getActiveTab(workspace),
            paneId: null,
        };
    }

    const { index: tabIndex, pane, paneId: owningPaneId } = location;
    const closedActive = pane.activeTabId === tabId;
    pane.tabs.splice(tabIndex, 1);

    if (pane.tabs.length === 0) {
        const replacement = createEmptyTab(workspace);
        pane.tabs.push(replacement);
        pane.activeTabId = replacement.id;
        return {
            closedActive: true,
            nextActiveTab: replacement,
            paneId: owningPaneId,
        };
    }

    if (closedActive) {
        const nextIndex = Math.max(0, tabIndex - 1);
        pane.activeTabId = pane.tabs[nextIndex].id;
    }

    return {
        closedActive,
        nextActiveTab: getActiveTab(workspace, owningPaneId),
        paneId: owningPaneId,
    };
}

/**
 * Reorders `tabId` inside its window or moves it into another mounted `targetPaneId` at `targetIndex`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} tabId Tab ID being moved.
 * @param {string} targetPaneId Destination window ID.
 * @param {number} targetIndex Target insertion index before removal adjustment.
 * @returns {{ moved: boolean, sourceActiveChanged: boolean, sourcePaneId: string | null, targetPaneId: string }}
 */
export function moveTabBetweenPanes(workspace, tabId, targetPaneId, targetIndex) {
    const location = findTabLocation(workspace, tabId);
    if (location === null || typeof targetPaneId !== "string" || targetPaneId.length === 0) {
        return {
            moved: false,
            sourceActiveChanged: false,
            sourcePaneId: null,
            targetPaneId: typeof targetPaneId === "string" ? targetPaneId : "",
        };
    }

    const { index: sourceIndex, pane: sourcePane, paneId: sourcePaneId, tab: movingTab } = location;
    const rawTargetIndex = Number.isInteger(targetIndex) ? targetIndex : 0;

    if (sourcePaneId === targetPaneId) {
        const clampedTarget = Math.max(0, Math.min(sourcePane.tabs.length, rawTargetIndex));
        const adjustedIndex = sourceIndex < clampedTarget ? clampedTarget - 1 : clampedTarget;
        if (adjustedIndex === sourceIndex) {
            return {
                moved: false,
                sourceActiveChanged: false,
                sourcePaneId,
                targetPaneId,
            };
        }
        sourcePane.tabs.splice(sourceIndex, 1);
        sourcePane.tabs.splice(adjustedIndex, 0, movingTab);
        return {
            moved: true,
            sourceActiveChanged: false,
            sourcePaneId,
            targetPaneId,
        };
    }

    const targetPane = ensureWindowPane(workspace, targetPaneId);
    const sourceWasActive = sourcePane.activeTabId === tabId;
    sourcePane.tabs.splice(sourceIndex, 1);
    const clampedInsert = Math.max(0, Math.min(targetPane.tabs.length, rawTargetIndex));
    targetPane.tabs.splice(clampedInsert, 0, movingTab);
    targetPane.activeTabId = movingTab.id;

    if (sourcePane.tabs.length === 0) {
        const replacement = createEmptyTab(workspace);
        sourcePane.tabs.push(replacement);
        sourcePane.activeTabId = replacement.id;
    } else if (sourceWasActive) {
        sourcePane.activeTabId = sourcePane.tabs[Math.max(0, sourceIndex - 1)].id;
    }

    workspace.focusedPaneId = targetPaneId;
    return {
        moved: true,
        sourceActiveChanged: sourceWasActive,
        sourcePaneId,
        targetPaneId,
    };
}

/**
 * Purges a deleted entity ID from all open tabs and history stacks across all mounted windows.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} entityId Deleted entity ID.
 * @returns {{ activeEntityChanged: boolean, activeTab: WorkspaceTab | null, touchedPanes: Array<string> }}
 */
export function removeEntityFromWorkspace(workspace, entityId) {
    const previousActiveEntityId = getActiveTab(workspace)?.entityId ?? null;
    /** @type {Array<string>} */
    const tabsToClose = [];
    /** @type {Set<string>} */
    const touchedSet = new Set();

    for (const [paneId, pane] of Object.entries(workspace.panes)) {
        collectDeletedTabsInPane(pane, paneId, entityId, tabsToClose, touchedSet);
    }
    for (const tabId of tabsToClose) {
        closeTab(workspace, tabId);
    }

    const activeTab = getActiveTab(workspace);
    return {
        activeEntityChanged: (activeTab?.entityId ?? null) !== previousActiveEntityId,
        activeTab,
        touchedPanes: Array.from(touchedSet),
    };
}

/**
 * Purges a deleted non-`.nom` or invalid-`.nom` vault file path from all open tabs across all windows.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} relativePath Deleted vault-relative file path.
 * @returns {{ activeTab: WorkspaceTab | null, removedAny: boolean, touchedPanes: Array<string> }}
 */
export function removeVaultFileFromWorkspace(workspace, relativePath) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    if (normalizedPath.length === 0) {
        return {
            activeTab: getActiveTab(workspace),
            removedAny: false,
            touchedPanes: [],
        };
    }
    /** @type {Array<string>} */
    const tabsToClose = [];
    /** @type {Set<string>} */
    const touchedSet = new Set();

    for (const [paneId, pane] of Object.entries(workspace.panes)) {
        collectDeletedVaultFileTabsInPane(pane, paneId, normalizedPath, tabsToClose, touchedSet);
    }
    for (const tabId of tabsToClose) {
        closeTab(workspace, tabId);
    }

    return {
        activeTab: getActiveTab(workspace),
        removedAny: tabsToClose.length > 0,
        touchedPanes: Array.from(touchedSet),
    };
}

/**
 * Updates `vaultFilePath` across all open tabs in every window nested under `oldFolderPath`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @returns {boolean}
 */
export function updateFolderPrefixInWorkspace(workspace, oldFolderPath, newFolderPath) {
    const normalizedOld = normalizeVaultRelativePath(oldFolderPath);
    const normalizedNew = normalizeVaultRelativePath(newFolderPath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    let updated = false;
    for (const pane of Object.values(workspace.panes)) {
        if (rewriteFolderPrefixInPane(pane, normalizedOld, normalizedNew)) {
            updated = true;
        }
    }
    return updated;
}

/**
 * Updates `vaultFilePath` across all open tabs in every window matching `oldRelativePath`.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} oldRelativePath Previous normalized relative path.
 * @param {string} newRelativePath Updated normalized relative path.
 * @returns {boolean}
 */
export function updateVaultFilePathInWorkspace(workspace, oldRelativePath, newRelativePath) {
    const normalizedOld = normalizeVaultRelativePath(oldRelativePath);
    const normalizedNew = normalizeVaultRelativePath(newRelativePath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    let updated = false;
    for (const pane of Object.values(workspace.panes)) {
        if (rewriteVaultFilePathInPane(pane, normalizedOld, normalizedNew)) {
            updated = true;
        }
    }
    return updated;
}

/**
 * Collects tab IDs matching `deletedEntityId` and scrubs history across one window's tabs.
 * @param {WorkspaceTabPane} pane Window tab container.
 * @param {string} paneId Window identifier.
 * @param {string} deletedEntityId Deleted entity identifier.
 * @param {Array<string>} tabsToClose Mutable list of tab IDs to close.
 * @param {Set<string>} touchedSet Mutable set of affected window IDs.
 */
function collectDeletedTabsInPane(pane, paneId, deletedEntityId, tabsToClose, touchedSet) {
    for (const tab of pane.tabs) {
        scrubHistoryForDeletedEntity(tab, deletedEntityId);
        if (tab.entityId === deletedEntityId) {
            tabsToClose.push(tab.id);
            touchedSet.add(paneId);
        }
    }
}

/**
 * Collects tab IDs whose normalized `vaultFilePath` matches `deletedRelativePath`.
 * @param {WorkspaceTabPane} pane Window tab container.
 * @param {string} paneId Window identifier.
 * @param {string} deletedRelativePath Normalized deleted relative file path.
 * @param {Array<string>} tabsToClose Mutable list of tab IDs to close.
 * @param {Set<string>} touchedSet Mutable set of affected window IDs.
 */
function collectDeletedVaultFileTabsInPane(pane, paneId, deletedRelativePath, tabsToClose, touchedSet) {
    for (const tab of pane.tabs) {
        if (normalizeVaultRelativePath(tab.vaultFilePath) === deletedRelativePath) {
            tabsToClose.push(tab.id);
            touchedSet.add(paneId);
        }
    }
}

/**
 * Rewrites `vaultFilePath` across all tabs in one window nested under `normalizedOld`.
 * @param {WorkspaceTabPane} pane Target window pane.
 * @param {string} normalizedOld Previous normalized folder prefix.
 * @param {string} normalizedNew Updated normalized folder prefix.
 * @returns {boolean}
 */
function rewriteFolderPrefixInPane(pane, normalizedOld, normalizedNew) {
    let updated = false;
    for (const tab of pane.tabs) {
        if (typeof tab.vaultFilePath !== "string" || tab.vaultFilePath.length === 0) {
            continue;
        }
        const rewritten = rewriteFolderPrefix(tab.vaultFilePath, normalizedOld, normalizedNew);
        if (rewritten !== null) {
            tab.vaultFilePath = rewritten;
            updated = true;
        }
    }
    return updated;
}

/**
 * Rewrites `vaultFilePath` across all tabs in one window matching `normalizedOld`.
 * @param {WorkspaceTabPane} pane Target window pane.
 * @param {string} normalizedOld Previous normalized relative path.
 * @param {string} normalizedNew Updated normalized relative path.
 * @returns {boolean}
 */
function rewriteVaultFilePathInPane(pane, normalizedOld, normalizedNew) {
    let updated = false;
    for (const tab of pane.tabs) {
        if (tab.vaultFilePath === normalizedOld) {
            tab.vaultFilePath = normalizedNew;
            updated = true;
        }
    }
    return updated;
}

/**
 * Removes all occurrences of `deletedEntityId` from one tab's navigation history while keeping `historyIndex` valid.
 * @param {WorkspaceTab} tab Target tab object.
 * @param {string} deletedEntityId Deleted entity identifier.
 */
function scrubHistoryForDeletedEntity(tab, deletedEntityId) {
    const nextHistory = [];
    let nextIndex = -1;

    for (let index = 0; index < tab.history.length; index += 1) {
        const entry = tab.history[index];
        if (entry === deletedEntityId) {
            continue;
        }
        if (nextHistory.length > 0 && nextHistory[nextHistory.length - 1] === entry) {
            if (index <= tab.historyIndex) {
                nextIndex = nextHistory.length - 1;
            }
            continue;
        }
        nextHistory.push(entry);
        if (index <= tab.historyIndex) {
            nextIndex = nextHistory.length - 1;
        }
    }

    tab.history = nextHistory;
    tab.historyIndex = nextHistory.length === 0 ? -1 : Math.max(0, nextIndex);
}
