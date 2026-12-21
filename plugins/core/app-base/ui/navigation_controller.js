// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin facade assembling the `app-base` dual-pane navigation, tab lifecycle, split, and pane loader controller.
 */

import {
    loadActiveTabFromBackend,
    loadVaultFileIntoActiveTab,
    openEntityById,
    openVaultFileByPath,
} from "./pane_loader.js";
import {
    handleToggleAlwaysOpenExternally,
    openExternalVaultFile,
    setEditMode,
    setRawMode,
} from "./pane_mode_actions.js";
import {
    collapseSplitInShell,
    handleCloseSplitPane,
    handleMoveTab,
    handleSplitPane,
} from "./split_controller.js";
import {
    deleteEntityById,
    handleActivateTab,
    handleCloseOtherTabs,
    handleCloseTab,
    handleNavigateHistory,
    handleNavigateLink,
    handleNewEmptyTab,
    pushTabsToShell,
    refreshHistoryButtons,
} from "./tab_controller.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseNavigationController} AppBaseNavigationController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the navigation, tab lifecycle, vertical split, and vault-file routing controller for `app-base`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseNavigationController}
 */
export function createNavigationController(runtime, controllers) {
    return {
        collapseSplitInShell: (promotedRightToLeft) =>
            collapseSplitInShell(runtime, controllers, promotedRightToLeft),
        deleteEntityById: (targetId) => deleteEntityById(runtime, controllers, targetId),
        handleActivateTab: (paneId, tabId) => handleActivateTab(runtime, controllers, paneId, tabId),
        handleCloseOtherTabs: (paneId, keepTabId) =>
            handleCloseOtherTabs(runtime, controllers, paneId, keepTabId),
        handleCloseSplitPane: (paneId) => handleCloseSplitPane(runtime, controllers, paneId),
        handleCloseTab: (paneId, tabId) => handleCloseTab(runtime, controllers, paneId, tabId),
        handleMoveTab: (moveRequest) => handleMoveTab(runtime, controllers, moveRequest),
        handleNavigateHistory: (delta, paneId) =>
            handleNavigateHistory(runtime, controllers, delta, paneId),
        handleNavigateLink: (targetId, blockId, paneId) =>
            handleNavigateLink(runtime, controllers, targetId, blockId, paneId),
        handleNewEmptyTab: (paneId) => handleNewEmptyTab(runtime, controllers, paneId),
        handleSplitPane: (sourcePaneId, sourceTabId = null) =>
            handleSplitPane(runtime, controllers, sourcePaneId, sourceTabId),
        handleToggleAlwaysOpenExternally: (extension, enabled, checkboxElement, paneId) =>
            handleToggleAlwaysOpenExternally(
                runtime,
                controllers,
                extension,
                enabled,
                checkboxElement,
                paneId
            ),
        loadActiveTabFromBackend: (paneId, announceBlock = false, loadOptions = {}) =>
            loadActiveTabFromBackend(runtime, controllers, paneId, announceBlock, loadOptions),
        loadVaultFileIntoActiveTab: (relativePath, paneId, loadOptions = {}) =>
            loadVaultFileIntoActiveTab(runtime, controllers, relativePath, paneId, loadOptions),
        openEntityById: (entityId, blockId, openOptions = {}) =>
            openEntityById(runtime, controllers, entityId, blockId, openOptions),
        openExternalVaultFile: (relativePath) =>
            openExternalVaultFile(runtime, controllers, relativePath),
        openVaultFileByPath: (relativePath, openOptions = {}) =>
            openVaultFileByPath(runtime, controllers, relativePath, openOptions),
        pushTabsToShell: () => pushTabsToShell(runtime, controllers),
        refreshHistoryButtons: (paneId) => refreshHistoryButtons(runtime, paneId),
        setEditMode: (nextEditMode, paneId) =>
            setEditMode(runtime, controllers, nextEditMode, paneId),
        setRawMode: (nextRawMode, paneId) => setRawMode(runtime, controllers, nextRawMode, paneId),
        toggleEditMode: (paneId) => {
            const pane = runtime.getPane(paneId);
            return setEditMode(runtime, controllers, !pane.editMode, pane.paneId);
        },
        toggleRawMode: (paneId) => {
            const pane = runtime.getPane(paneId);
            return setRawMode(runtime, controllers, !pane.rawMode, pane.paneId);
        },
    };
}
