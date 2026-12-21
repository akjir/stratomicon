// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin facade assembling the `app-base` explorer tree, file actions, search, quick-switcher,
 * and right-panel inspector controller.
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
 * Creates the explorer, right-panel, quick-switcher, and drawer controller for `app-base`.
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
        createEmptyFileInFolder: (folderPath = "") =>
            createEmptyFileInFolder(runtime, controllers, folderPath),
        createFolderPath: (rawFolderPath) => createFolderPath(runtime, controllers, rawFolderPath),
        createFromTemplate: (templateDetail, paneId) =>
            createFromTemplate(runtime, controllers, templateDetail, paneId),
        handleCreateEntitySubmit: (event) =>
            handleCreateEntitySubmit(runtime, controllers, event),
        handleMoveEntitySubmit: (event, paneId) =>
            handleMoveEntitySubmit(runtime, controllers, event, paneId),
        moveFileToFolder: (sourceRelativePath, targetFolderPath) =>
            moveFileToFolder(runtime, controllers, sourceRelativePath, targetFolderPath),
        moveVaultFileToPath: (oldRelativePath, newRelativePath, options = {}) =>
            moveVaultFileToPath(runtime, controllers, oldRelativePath, newRelativePath, options),
        openCreateDrawer: (preset = "entity:document", folderPrefix = "") =>
            openCreateDrawer(runtime, preset, folderPrefix),
        openFolderDrawer: (folderPrefix = "") => openFolderDrawer(runtime, folderPrefix),
        openQuickSwitcher: () => openQuickSwitcher(runtime, controllers),
        rebuildLookupAndSelectors: () => rebuildLookupAndSelectors(runtime, controllers),
        renameVaultFolder: (oldFolderPath, newFolderName, options = {}) =>
            renameVaultFolder(runtime, controllers, oldFolderPath, newFolderName, options),
        renderFileTree: () => renderFileTree(runtime, controllers),
        revealFileInExplorer: (relativePath) =>
            revealFileInExplorer(runtime, controllers, relativePath),
        scrollToBlock: (blockId, paneId) => scrollToBlock(runtime, blockId, paneId),
        startInlineFileRename: (relativePath) =>
            startInlineFileRename(runtime, controllers, relativePath),
        startInlineFolderRename: (folderPath) =>
            startInlineFolderRename(runtime, controllers, folderPath),
        syncRightPanelViews: () => syncRightPanelViews(runtime, controllers),
        syncSearchFilters: () => syncSearchFilters(runtime, controllers),
        toggleCollapseAllFolders: () => toggleCollapseAllFolders(runtime, controllers),
        toggleFolderCollapsed: (folderPath) =>
            toggleFolderCollapsed(runtime, controllers, folderPath),
        updateQuickSwitcherList: () => updateQuickSwitcherList(runtime, controllers),
    };
}
