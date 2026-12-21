// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free split/close/move/purge/path-rewrite mutations on `WorkspaceTabState`.
 */

import { normalizeVaultRelativePath, rewriteFolderPrefix } from "./workspace_helpers.js";
import {
    MAX_OPEN_TABS,
    countTotalOpenTabs,
    createEmptyTab,
    ensurePrimaryPaneNonEmpty,
    findTabLocation,
    getActiveTab,
    resolveReadablePaneId,
} from "./workspace_tab_primitives.js";

/**
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 * @typedef {import("./workspace_types.js").WorkspaceTabPane} WorkspaceTabPane
 * @typedef {import("./workspace_types.js").WorkspaceTabState} WorkspaceTabState
 */

/**
 * Closes every tab in the target pane except `keepTabId` without touching the sibling split pane.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} keepTabId Tab ID to retain.
 * @param {ViewportPaneId | null} [paneId] Optional target pane ID.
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
 * Closes an entire split pane (`"left"` or `"right"`), promoting `"right"` into `"left"` when `"left"` closes.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId} paneId Pane slot to close.
 * @returns {{ closed: boolean, promotedRightToLeft: boolean }}
 */
export function closeSplitPane(workspace, paneId) {
    if (!workspace.split || (paneId !== "left" && paneId !== "right")) {
        return { closed: false, promotedRightToLeft: false };
    }
    if (paneId === "left") {
        workspace.panes.left.tabs = workspace.panes.right.tabs;
        workspace.panes.left.activeTabId = workspace.panes.right.activeTabId;
        workspace.panes.right.tabs = [];
        workspace.panes.right.activeTabId = "";
        workspace.split = false;
        workspace.focusedPaneId = "left";
        ensurePrimaryPaneNonEmpty(workspace);
        return { closed: true, promotedRightToLeft: true };
    }
    workspace.panes.right.tabs = [];
    workspace.panes.right.activeTabId = "";
    workspace.split = false;
    workspace.focusedPaneId = "left";
    ensurePrimaryPaneNonEmpty(workspace);
    return { closed: true, promotedRightToLeft: false };
}

/**
 * Closes a tab by ID, collapsing the split when a split pane empties or preserving one empty tab when unsplit.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Target tab ID.
 * @param {ViewportPaneId | null} [paneId] Optional constraining pane ID.
 * @returns {{ closedActive: boolean, collapsedSplit: boolean, nextActiveTab: WorkspaceTab | null, paneId: ViewportPaneId | null, promotedRightToLeft: boolean }}
 */
export function closeTab(workspace, tabId, paneId = null) {
    const location = findTabLocation(workspace, tabId);
    if (location === null || (paneId !== null && location.paneId !== paneId)) {
        return {
            closedActive: false,
            collapsedSplit: false,
            nextActiveTab: getActiveTab(workspace),
            paneId: null,
            promotedRightToLeft: false,
        };
    }

    const { index: tabIndex, pane, paneId: owningPaneId } = location;
    const closedActive = pane.activeTabId === tabId;
    pane.tabs.splice(tabIndex, 1);

    if (pane.tabs.length === 0) {
        if (workspace.split) {
            const collapse = closeSplitPane(workspace, owningPaneId);
            return {
                closedActive: true,
                collapsedSplit: true,
                nextActiveTab: getActiveTab(workspace, "left"),
                paneId: owningPaneId,
                promotedRightToLeft: collapse.promotedRightToLeft,
            };
        }
        const replacement = createEmptyTab(workspace);
        pane.tabs.push(replacement);
        pane.activeTabId = replacement.id;
        return {
            closedActive: true,
            collapsedSplit: false,
            nextActiveTab: replacement,
            paneId: "left",
            promotedRightToLeft: false,
        };
    }

    if (closedActive) {
        const nextIndex = Math.max(0, tabIndex - 1);
        pane.activeTabId = pane.tabs[nextIndex].id;
    }

    return {
        closedActive,
        collapsedSplit: false,
        nextActiveTab: getActiveTab(workspace, owningPaneId),
        paneId: owningPaneId,
        promotedRightToLeft: false,
    };
}

/**
 * Moves or reorders `tabId` into `targetPaneId` at `targetIndex`, opening or collapsing a vertical split as needed.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} tabId Tab ID being moved.
 * @param {ViewportPaneId} targetPaneId Destination pane ID (`"left"` or `"right"`).
 * @param {number} targetIndex Target insertion index before removal adjustment.
 * @returns {{ collapsed: boolean, moved: boolean, openedSplit: boolean, promotedRightToLeft: boolean, sourceActiveChanged: boolean, sourcePaneId: ViewportPaneId | null, targetPaneId: ViewportPaneId }}
 */
export function moveTabBetweenPanes(workspace, tabId, targetPaneId, targetIndex) {
    const location = findTabLocation(workspace, tabId);
    if (location === null || (targetPaneId !== "left" && targetPaneId !== "right")) {
        return {
            collapsed: false,
            moved: false,
            openedSplit: false,
            promotedRightToLeft: false,
            sourceActiveChanged: false,
            sourcePaneId: null,
            targetPaneId: targetPaneId === "right" ? "right" : "left",
        };
    }

    const { index: sourceIndex, pane: sourcePane, paneId: sourcePaneId, tab: movingTab } = location;
    const rawTargetIndex = Number.isInteger(targetIndex) ? targetIndex : 0;

    if (sourcePaneId === targetPaneId) {
        const clampedTarget = Math.max(0, Math.min(sourcePane.tabs.length, rawTargetIndex));
        const adjustedIndex = sourceIndex < clampedTarget ? clampedTarget - 1 : clampedTarget;
        if (adjustedIndex === sourceIndex) {
            return {
                collapsed: false,
                moved: false,
                openedSplit: false,
                promotedRightToLeft: false,
                sourceActiveChanged: false,
                sourcePaneId,
                targetPaneId,
            };
        }
        sourcePane.tabs.splice(sourceIndex, 1);
        sourcePane.tabs.splice(adjustedIndex, 0, movingTab);
        return {
            collapsed: false,
            moved: true,
            openedSplit: false,
            promotedRightToLeft: false,
            sourceActiveChanged: false,
            sourcePaneId,
            targetPaneId,
        };
    }

    if (!workspace.split && targetPaneId === "right") {
        return openRightSplitFromMove(workspace, sourcePane, sourceIndex, sourcePaneId, tabId, movingTab);
    }

    return transferTabAcrossSplitPanes(
        workspace,
        sourcePane,
        sourceIndex,
        sourcePaneId,
        tabId,
        movingTab,
        targetPaneId,
        rawTargetIndex
    );
}

/**
 * Purges a deleted entity ID from all open tabs and history stacks across both panes cleanly.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} entityId Deleted entity ID.
 * @returns {{ activeEntityChanged: boolean, activeTab: WorkspaceTab | null, collapsedSplit: boolean, promotedRightToLeft: boolean, touchedPanes: Array<ViewportPaneId> }}
 */
export function removeEntityFromWorkspace(workspace, entityId) {
    const previousActiveEntityId = getActiveTab(workspace)?.entityId ?? null;
    /** @type {Array<string>} */
    const tabsToClose = [];
    /** @type {Set<ViewportPaneId>} */
    const touchedSet = new Set();

    collectDeletedTabsInPane(workspace.panes.right, "right", entityId, tabsToClose, touchedSet);
    collectDeletedTabsInPane(workspace.panes.left, "left", entityId, tabsToClose, touchedSet);

    const { collapsedSplit, promotedRightToLeft } = closeCollectedTabs(workspace, tabsToClose);
    const activeTab = getActiveTab(workspace);
    return {
        activeEntityChanged: (activeTab?.entityId ?? null) !== previousActiveEntityId,
        activeTab,
        collapsedSplit,
        promotedRightToLeft,
        touchedPanes: Array.from(touchedSet),
    };
}

/**
 * Purges a deleted non-`.nom` or invalid-`.nom` vault file path from all open tabs across both panes cleanly.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {string} relativePath Deleted vault-relative file path.
 * @returns {{ activeTab: WorkspaceTab | null, collapsedSplit: boolean, promotedRightToLeft: boolean, removedAny: boolean, touchedPanes: Array<ViewportPaneId> }}
 */
export function removeVaultFileFromWorkspace(workspace, relativePath) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    if (normalizedPath.length === 0) {
        return {
            activeTab: getActiveTab(workspace),
            collapsedSplit: false,
            promotedRightToLeft: false,
            removedAny: false,
            touchedPanes: [],
        };
    }
    /** @type {Array<string>} */
    const tabsToClose = [];
    /** @type {Set<ViewportPaneId>} */
    const touchedSet = new Set();

    collectDeletedVaultFileTabsInPane(
        workspace.panes.right,
        "right",
        normalizedPath,
        tabsToClose,
        touchedSet
    );
    collectDeletedVaultFileTabsInPane(
        workspace.panes.left,
        "left",
        normalizedPath,
        tabsToClose,
        touchedSet
    );

    const { collapsedSplit, promotedRightToLeft } = closeCollectedTabs(workspace, tabsToClose);
    return {
        activeTab: getActiveTab(workspace),
        collapsedSplit,
        promotedRightToLeft,
        removedAny: tabsToClose.length > 0,
        touchedPanes: Array.from(touchedSet),
    };
}

/**
 * Splits the workspace by duplicating `sourceTabId` (or the active tab of `sourcePaneId`) into the opposite pane.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {ViewportPaneId | null} [sourcePaneId] Pane owning the tab to duplicate.
 * @param {string | null} [sourceTabId] Optional explicit tab ID to duplicate.
 * @returns {{ opened: boolean, paneId: ViewportPaneId, splitChanged: boolean, tab: WorkspaceTab | null }}
 */
export function splitPaneWithTab(workspace, sourcePaneId = null, sourceTabId = null) {
    const resolvedSourcePaneId = resolveReadablePaneId(workspace, sourcePaneId);
    const targetPaneId = !workspace.split
        ? "right"
        : resolvedSourcePaneId === "left"
          ? "right"
          : "left";
    if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
        return { opened: false, paneId: targetPaneId, splitChanged: false, tab: null };
    }
    const sourcePane = workspace.panes[resolvedSourcePaneId];
    const sourceTab =
        (sourceTabId ? sourcePane.tabs.find((tab) => tab.id === sourceTabId) : null) ??
        getActiveTab(workspace, resolvedSourcePaneId);
    const clonedTab = createEmptyTab(workspace);
    if (sourceTab !== null) {
        clonedTab.entityId = sourceTab.entityId;
        clonedTab.vaultFilePath = sourceTab.vaultFilePath;
        clonedTab.highlightedBlockId = sourceTab.highlightedBlockId;
        clonedTab.history = sourceTab.entityId ? [sourceTab.entityId] : [];
        clonedTab.historyIndex = sourceTab.entityId ? 0 : -1;
    }
    const splitChanged = !workspace.split;
    workspace.split = true;
    workspace.panes[targetPaneId].tabs.push(clonedTab);
    workspace.panes[targetPaneId].activeTabId = clonedTab.id;
    workspace.focusedPaneId = targetPaneId;
    return {
        opened: true,
        paneId: targetPaneId,
        splitChanged,
        tab: clonedTab,
    };
}

/**
 * Updates `vaultFilePath` across all open tabs in both panes nested under `oldFolderPath`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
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
    const leftUpdated = rewriteFolderPrefixInPane(workspace.panes.left, normalizedOld, normalizedNew);
    const rightUpdated = rewriteFolderPrefixInPane(workspace.panes.right, normalizedOld, normalizedNew);
    return leftUpdated || rightUpdated;
}

/**
 * Updates `vaultFilePath` across all open tabs in both panes matching `oldRelativePath`.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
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
    const leftUpdated = rewriteVaultFilePathInPane(workspace.panes.left, normalizedOld, normalizedNew);
    const rightUpdated = rewriteVaultFilePathInPane(workspace.panes.right, normalizedOld, normalizedNew);
    return leftUpdated || rightUpdated;
}

/**
 * Closes a list of tab IDs and aggregates split-collapse / right-to-left promotion flags.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {Array<string>} tabsToClose Tab identifiers to close.
 * @returns {{ collapsedSplit: boolean, promotedRightToLeft: boolean }}
 */
function closeCollectedTabs(workspace, tabsToClose) {
    let collapsedSplit = false;
    let promotedRightToLeft = false;
    for (const tabId of tabsToClose) {
        const closed = closeTab(workspace, tabId);
        if (closed.collapsedSplit) {
            collapsedSplit = true;
            promotedRightToLeft = promotedRightToLeft || closed.promotedRightToLeft;
        }
    }
    return { collapsedSplit, promotedRightToLeft };
}

/**
 * Collects tab IDs matching `deletedEntityId` and scrubs history across one pane's tabs.
 * @param {WorkspaceTabPane} pane Pane tab container.
 * @param {ViewportPaneId} paneId Pane identifier.
 * @param {string} deletedEntityId Deleted entity identifier.
 * @param {Array<string>} tabsToClose Mutable list of tab IDs to close.
 * @param {Set<ViewportPaneId>} touchedSet Mutable set of affected pane IDs.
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
 * @param {WorkspaceTabPane} pane Pane tab container.
 * @param {ViewportPaneId} paneId Pane identifier.
 * @param {string} deletedRelativePath Normalized deleted relative file path.
 * @param {Array<string>} tabsToClose Mutable list of tab IDs to close.
 * @param {Set<ViewportPaneId>} touchedSet Mutable set of affected pane IDs.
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
 * Opens a right split pane by moving one tab out of an unsplit left pane that holds at least two tabs.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {WorkspaceTabPane} sourcePane Source left pane.
 * @param {number} sourceIndex Tab index in `sourcePane`.
 * @param {ViewportPaneId} sourcePaneId Source pane ID.
 * @param {string} tabId Tab ID being moved.
 * @param {WorkspaceTab} movingTab Tab object being moved.
 * @returns {{ collapsed: boolean, moved: boolean, openedSplit: boolean, promotedRightToLeft: boolean, sourceActiveChanged: boolean, sourcePaneId: ViewportPaneId, targetPaneId: ViewportPaneId }}
 */
function openRightSplitFromMove(workspace, sourcePane, sourceIndex, sourcePaneId, tabId, movingTab) {
    if (sourcePane.tabs.length <= 1) {
        return {
            collapsed: false,
            moved: false,
            openedSplit: false,
            promotedRightToLeft: false,
            sourceActiveChanged: false,
            sourcePaneId,
            targetPaneId: "right",
        };
    }
    const sourceWasActive = sourcePane.activeTabId === tabId;
    sourcePane.tabs.splice(sourceIndex, 1);
    if (sourceWasActive) {
        sourcePane.activeTabId = sourcePane.tabs[Math.max(0, sourceIndex - 1)].id;
    }
    workspace.split = true;
    workspace.panes.right.tabs = [movingTab];
    workspace.panes.right.activeTabId = movingTab.id;
    workspace.focusedPaneId = "right";
    return {
        collapsed: false,
        moved: true,
        openedSplit: true,
        promotedRightToLeft: false,
        sourceActiveChanged: sourceWasActive,
        sourcePaneId,
        targetPaneId: "right",
    };
}

/**
 * Rewrites `vaultFilePath` across all tabs in one pane nested under `normalizedOld`.
 * @param {WorkspaceTabPane} pane Target pane.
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
 * Rewrites `vaultFilePath` across all tabs in one pane matching `normalizedOld`.
 * @param {WorkspaceTabPane} pane Target pane.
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

/**
 * Transfers a tab between two existing split panes and collapses the split if the source pane empties.
 * @param {WorkspaceTabState} workspace Dual-pane tab workspace state.
 * @param {WorkspaceTabPane} sourcePane Source pane model.
 * @param {number} sourceIndex Tab index in `sourcePane`.
 * @param {ViewportPaneId} sourcePaneId Source pane ID.
 * @param {string} tabId Tab ID being moved.
 * @param {WorkspaceTab} movingTab Tab object being moved.
 * @param {ViewportPaneId} targetPaneId Target pane ID.
 * @param {number} rawTargetIndex Requested target insertion index.
 * @returns {{ collapsed: boolean, moved: boolean, openedSplit: boolean, promotedRightToLeft: boolean, sourceActiveChanged: boolean, sourcePaneId: ViewportPaneId, targetPaneId: ViewportPaneId }}
 */
function transferTabAcrossSplitPanes(
    workspace,
    sourcePane,
    sourceIndex,
    sourcePaneId,
    tabId,
    movingTab,
    targetPaneId,
    rawTargetIndex
) {
    const targetPane = workspace.panes[targetPaneId];
    const sourceWasActive = sourcePane.activeTabId === tabId;
    sourcePane.tabs.splice(sourceIndex, 1);
    const clampedInsert = Math.max(0, Math.min(targetPane.tabs.length, rawTargetIndex));
    targetPane.tabs.splice(clampedInsert, 0, movingTab);
    targetPane.activeTabId = movingTab.id;

    if (sourcePane.tabs.length === 0) {
        if (sourcePaneId === "left") {
            workspace.panes.left.tabs = targetPane.tabs;
            workspace.panes.left.activeTabId = movingTab.id;
            workspace.panes.right.tabs = [];
            workspace.panes.right.activeTabId = "";
            workspace.split = false;
            workspace.focusedPaneId = "left";
            return {
                collapsed: true,
                moved: true,
                openedSplit: false,
                promotedRightToLeft: true,
                sourceActiveChanged: true,
                sourcePaneId,
                targetPaneId: "left",
            };
        }
        workspace.panes.right.tabs = [];
        workspace.panes.right.activeTabId = "";
        workspace.split = false;
        workspace.focusedPaneId = "left";
        return {
            collapsed: true,
            moved: true,
            openedSplit: false,
            promotedRightToLeft: false,
            sourceActiveChanged: true,
            sourcePaneId,
            targetPaneId: "left",
        };
    }

    if (sourceWasActive) {
        sourcePane.activeTabId = sourcePane.tabs[Math.max(0, sourceIndex - 1)].id;
    }
    workspace.focusedPaneId = targetPaneId;
    return {
        collapsed: false,
        moved: true,
        openedSplit: false,
        promotedRightToLeft: false,
        sourceActiveChanged: sourceWasActive,
        sourcePaneId,
        targetPaneId,
    };
}
