// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free workspace tab opening helpers plus explicit named re-exports of multi-window
 * tab primitives, purge operations, and hierarchical vault file tree helpers.
 */

import {
    allocateUntitledEntityPath,
    buildVaultFileTree,
    collectAncestorFolders,
    collectFolderPaths,
    parentFolderPath,
    remapCollapsedFoldersForRename,
} from "./file_tree_model.js";
import { normalizeVaultRelativePath } from "./workspace_helpers.js";
import {
    MAX_OPEN_TABS,
    activateTab,
    canNavigateBack,
    canNavigateForward,
    countTotalOpenTabs,
    createEmptyTab,
    createEntityTab,
    createTabWorkspace,
    ensureWindowPane,
    findTabLocation,
    getActiveTab,
    getPaneTabs,
    navigateTabHistory,
    removeWindowPane,
    resolveWritablePaneId,
    setActiveTabEditMode,
    setActiveTabRawMode,
    setFocusedPane,
} from "./workspace_tab_primitives.js";
import {
    closeOtherTabs,
    closeTab,
    moveTabBetweenPanes,
    removeEntityFromWorkspace as removeEntityFromWorkspaceBase,
    removeVaultFileFromWorkspace,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
} from "./workspace_tab_splits.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_types.js").AppBaseExplorerController} AppBaseExplorerController
 * @typedef {import("./workspace_types.js").AppBaseExternalConflict} AppBaseExternalConflict
 * @typedef {import("./workspace_types.js").AppBaseInlineController} AppBaseInlineController
 * @typedef {import("./workspace_types.js").AppBaseInlineTarget} AppBaseInlineTarget
 * @typedef {import("./workspace_types.js").AppBaseNavigationController} AppBaseNavigationController
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseReactiveController} AppBaseReactiveController
 * @typedef {import("./workspace_types.js").AppBaseRendererController} AppBaseRendererController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseSaveController} AppBaseSaveController
 * @typedef {import("./workspace_types.js").AppBaseState} AppBaseState
 * @typedef {import("./workspace_types.js").VaultTreeFileEntry} VaultTreeFileEntry
 * @typedef {import("./workspace_types.js").VaultTreeFolder} VaultTreeFolder
 * @typedef {import("./workspace_types.js").VaultTreeRoot} VaultTreeRoot
 * @typedef {import("./workspace_types.js").VaultTreeVaultFile} VaultTreeVaultFile
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 * @typedef {import("./workspace_types.js").WorkspaceTabPane} WorkspaceTabPane
 * @typedef {import("./workspace_types.js").WorkspaceTabState} WorkspaceTabState
 */

export {
    MAX_OPEN_TABS,
    activateTab,
    allocateUntitledEntityPath,
    buildVaultFileTree,
    canNavigateBack,
    canNavigateForward,
    closeOtherTabs,
    closeTab,
    collectAncestorFolders,
    collectFolderPaths,
    countTotalOpenTabs,
    createTabWorkspace,
    ensureWindowPane,
    findTabLocation,
    getActiveTab,
    getPaneTabs,
    moveTabBetweenPanes,
    navigateTabHistory,
    parentFolderPath,
    remapCollapsedFoldersForRename,
    removeVaultFileFromWorkspace,
    removeWindowPane,
    setActiveTabEditMode,
    setActiveTabRawMode,
    setFocusedPane,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
};

/**
 * Opens an entity in the target window's active tab or in a newly appended tab.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} entityId Stable entity identifier.
 * @param {{ blockId?: string | null, inNewTab?: boolean, paneId?: string | null }} [options] Open behavior options.
 * @returns {{ opened: boolean, paneId: string | null, tab: WorkspaceTab | null }}
 */
export function openEntityInWorkspace(workspace, entityId, options = {}) {
    const blockId = options.blockId ?? null;
    const inNewTab = Boolean(options.inNewTab);
    const targetPaneId = resolveWritablePaneId(workspace, options.paneId ?? null);
    if (targetPaneId === null) {
        return { opened: false, paneId: null, tab: null };
    }

    const targetPane = ensureWindowPane(workspace, targetPaneId);
    if (inNewTab) {
        if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
            return { opened: false, paneId: targetPaneId, tab: null };
        }
        const nextTab = createEntityTab(workspace, entityId, blockId);
        targetPane.tabs.push(nextTab);
        targetPane.activeTabId = nextTab.id;
        workspace.focusedPaneId = targetPaneId;
        return { opened: true, paneId: targetPaneId, tab: nextTab };
    }

    const activeTab = getActiveTab(workspace, targetPaneId) ?? openNewEmptyTab(workspace, targetPaneId);
    if (activeTab === null) {
        return { opened: false, paneId: targetPaneId, tab: null };
    }
    workspace.focusedPaneId = targetPaneId;

    if (activeTab.entityId === entityId && activeTab.vaultFilePath === null) {
        activeTab.highlightedBlockId = blockId;
        return { opened: true, paneId: targetPaneId, tab: activeTab };
    }

    const truncatedHistory =
        activeTab.historyIndex >= 0
            ? activeTab.history.slice(0, activeTab.historyIndex + 1)
            : [];
    truncatedHistory.push(entityId);

    activeTab.entityId = entityId;
    activeTab.vaultFilePath = null;
    activeTab.highlightedBlockId = blockId;
    activeTab.history = truncatedHistory;
    activeTab.historyIndex = truncatedHistory.length - 1;
    activeTab.scrollTop = 0;
    return { opened: true, paneId: targetPaneId, tab: activeTab };
}

/**
 * Appends and activates a new empty `New tab` in `paneId` (defaulting to focused window) when below [`MAX_OPEN_TABS`].
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string | null} [paneId] Optional target window ID.
 * @returns {WorkspaceTab | null}
 */
export function openNewEmptyTab(workspace, paneId = null) {
    if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
        return null;
    }
    const targetPaneId = resolveWritablePaneId(workspace, paneId);
    if (targetPaneId === null) {
        return null;
    }
    const targetPane = ensureWindowPane(workspace, targetPaneId);
    const nextTab = createEmptyTab(workspace);
    targetPane.tabs.push(nextTab);
    targetPane.activeTabId = nextTab.id;
    workspace.focusedPaneId = targetPaneId;
    return nextTab;
}

/**
 * Opens a non-`.nom` vault file in the target window's active tab or a new tab.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} relativePath Normalized relative vault file path.
 * @param {{ inNewTab?: boolean, paneId?: string | null }} [options] Open behavior options.
 * @returns {{ opened: boolean, paneId: string | null, tab: WorkspaceTab | null }}
 */
export function openVaultFileInWorkspace(workspace, relativePath, options = {}) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    const targetPaneId = resolveWritablePaneId(workspace, options.paneId ?? null);
    if (normalizedPath.length === 0 || targetPaneId === null) {
        return { opened: false, paneId: targetPaneId, tab: null };
    }

    const targetPane = ensureWindowPane(workspace, targetPaneId);
    if (Boolean(options.inNewTab)) {
        if (countTotalOpenTabs(workspace) >= MAX_OPEN_TABS) {
            return { opened: false, paneId: targetPaneId, tab: null };
        }
        const nextTab = createEmptyTab(workspace);
        nextTab.vaultFilePath = normalizedPath;
        targetPane.tabs.push(nextTab);
        targetPane.activeTabId = nextTab.id;
        workspace.focusedPaneId = targetPaneId;
        return { opened: true, paneId: targetPaneId, tab: nextTab };
    }

    const activeTab = getActiveTab(workspace, targetPaneId) ?? openNewEmptyTab(workspace, targetPaneId);
    if (activeTab === null) {
        return { opened: false, paneId: targetPaneId, tab: null };
    }
    workspace.focusedPaneId = targetPaneId;
    if (activeTab.vaultFilePath !== normalizedPath || activeTab.entityId !== null) {
        activeTab.scrollTop = 0;
    }
    activeTab.entityId = null;
    activeTab.highlightedBlockId = null;
    activeTab.vaultFilePath = normalizedPath;
    return { opened: true, paneId: targetPaneId, tab: activeTab };
}

/**
 * Purges a deleted entity ID from all open tabs and history stacks across mounted windows,
 * reporting panes whose active tab changed separately from background-only touched panes.
 * @param {WorkspaceTabState} workspace Multi-window tab workspace state.
 * @param {string} entityId Deleted entity ID.
 * @returns {{ activeChangedPanes: Array<string>, activeEntityChanged: boolean, activeTab: WorkspaceTab | null, touchedPanes: Array<string> }}
 */
export function removeEntityFromWorkspace(workspace, entityId) {
    /** @type {Map<string, { activeTabId: string, entityId: string | null }>} */
    const beforeActiveByPane = new Map();
    for (const [paneId, pane] of Object.entries(workspace.panes)) {
        const activeTab = getActiveTab(workspace, paneId);
        beforeActiveByPane.set(paneId, {
            activeTabId: pane.activeTabId,
            entityId: activeTab?.entityId ?? null,
        });
    }
    const result = removeEntityFromWorkspaceBase(workspace, entityId);
    /** @type {Array<string>} */
    const activeChangedPanes = [];
    for (const paneId of result.touchedPanes) {
        const before = beforeActiveByPane.get(paneId);
        const pane = workspace.panes[paneId];
        const afterActiveTab = getActiveTab(workspace, paneId);
        if (
            !before ||
            !pane ||
            pane.activeTabId !== before.activeTabId ||
            (afterActiveTab?.entityId ?? null) !== before.entityId
        ) {
            activeChangedPanes.push(paneId);
        }
    }
    return {
        ...result,
        activeChangedPanes,
    };
}
