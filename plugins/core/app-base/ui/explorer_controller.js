// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin facade assembling the `app-base` per-window explorer tree, file actions, search,
 * quick-switcher, and right-drawer inspector controller.
 */

import {
    createEmptyFileInFolder,
    createFolderPath,
    createFromTemplate,
    handleCreateEntitySubmit,
    handleMoveEntitySubmit,
    openCreateDrawer,
    openFolderDrawer,
    rebuildLookupAndSelectors,
    renderFileTree,
    toggleCollapseAllFolders,
    toggleFolderCollapsed,
} from "./explorer_tree_controller.js";
import {
    cancelInlineFileRename,
    cancelInlineFolderRename,
    commitInlineFileRename,
    commitInlineFolderRename,
    moveFileToFolder,
    moveVaultFileToPath,
    renameVaultFolder,
    revealFileInExplorer,
    startInlineFileRename,
    startInlineFolderRename,
} from "./file_actions.js";
import {
    applySearchAndFilter,
    closeQuickSwitcher,
    copyInterlinkToken,
    copyPlainText,
    openQuickSwitcher,
    scrollToBlock,
    syncRightPanelViews,
    syncSearchFilters,
    updateQuickSwitcherList,
} from "./search_inspector_controller.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseExplorerController} AppBaseExplorerController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the explorer, right-drawer, quick-switcher, and drawer controller for `app-base`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseExplorerController}
 */
export function createExplorerController(runtime, controllers) {
    return {
        applySearchAndFilter: () => applySearchAndFilter(runtime, controllers),
        cancelInlineFileRename: () => cancelInlineFileRename(runtime, controllers),
        cancelInlineFolderRename: () => cancelInlineFolderRename(runtime, controllers),
        closeQuickSwitcher: () => closeQuickSwitcher(runtime),
        commitInlineFileRename: (relativePath, rawNextDisplayName, options = {}) =>
            commitInlineFileRename(runtime, controllers, relativePath, rawNextDisplayName, options),
        commitInlineFolderRename: (folderPath, rawNextFolderName, options = {}) =>
            commitInlineFolderRename(runtime, controllers, folderPath, rawNextFolderName, options),
        copyInterlinkToken: (token) => copyInterlinkToken(runtime, controllers, token),
        copyPlainText: (text, label = "text") => copyPlainText(runtime, controllers, text, label),
        createEmptyFileInFolder: (folderPath = "", paneId) =>
            createEmptyFileInFolder(runtime, controllers, folderPath, paneId),
        createFolderPath: (rawFolderPath, paneId) =>
            createFolderPath(runtime, controllers, rawFolderPath, paneId),
        createFromTemplate: (templateDetail, paneId) =>
            createFromTemplate(runtime, controllers, templateDetail, paneId),
        handleCreateEntitySubmit: (event, paneId) =>
            handleCreateEntitySubmit(runtime, controllers, event, paneId),
        handleMoveEntitySubmit: (event, paneId) =>
            handleMoveEntitySubmit(runtime, controllers, event, paneId),
        moveFileToFolder: (sourceRelativePath, targetFolderPath) =>
            moveFileToFolder(runtime, controllers, sourceRelativePath, targetFolderPath),
        moveVaultFileToPath: (oldRelativePath, newRelativePath, options = {}) =>
            moveVaultFileToPath(runtime, controllers, oldRelativePath, newRelativePath, options),
        openCreateDrawer: (preset = "entity:document", folderPrefix = "", paneId) =>
            openCreateDrawer(runtime, preset, folderPrefix, paneId),
        openFolderDrawer: (folderPrefix = "", paneId) =>
            openFolderDrawer(runtime, folderPrefix, paneId),
        openQuickSwitcher: () => openQuickSwitcher(runtime, controllers),
        rebuildLookupAndSelectors: () => rebuildLookupAndSelectors(runtime, controllers),
        renameVaultFolder: (oldFolderPath, newFolderName, options = {}) =>
            renameVaultFolder(runtime, controllers, oldFolderPath, newFolderName, options),
        renderFileTree: (paneId) => renderFileTree(runtime, controllers, paneId),
        revealFileInExplorer: (relativePath) =>
            revealFileInExplorer(runtime, controllers, relativePath),
        scrollToBlock: (blockId, paneId) => scrollToBlock(runtime, blockId, paneId),
        startInlineFileRename: (relativePath, paneId) =>
            startInlineFileRename(runtime, controllers, relativePath, paneId),
        startInlineFolderRename: (folderPath, paneId) =>
            startInlineFolderRename(runtime, controllers, folderPath, paneId),
        syncRightPanelViews: (paneId) => syncRightPanelViews(runtime, controllers, paneId),
        syncSearchFilters: (paneId) => syncSearchFilters(runtime, controllers, paneId),
        toggleCollapseAllFolders: () => toggleCollapseAllFolders(runtime, controllers),
        toggleFolderCollapsed: (folderPath) =>
            toggleFolderCollapsed(runtime, controllers, folderPath),
        updateQuickSwitcherList: () => updateQuickSwitcherList(runtime, controllers),
    };
}
