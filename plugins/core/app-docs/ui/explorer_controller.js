// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin facade assembling the `app-base` per-window explorer tree, file actions, search,
 * quick-switcher, and right-drawer inspector controller.
 */

import {
    clearPaneTreeSelection,
    createEmptyFileInFolder,
    createFolderPath,
    createStubEntityForLink,
    handleCreateEntitySubmit,
    handleMoveEntitySubmit,
    openCreateDrawer,
    openFolderDrawer,
    promptMovePaneTreeSelection,
    rebuildLookupAndSelectors,
    renderFileTree,
    selectAllPaneTreeItems,
    syncCreateDrawerTemplateDefaults,
    toggleCollapseAllFolders,
    toggleFolderCollapsed,
} from "./explorer_tree_controller.js";
import {
    cancelInlineFileRename,
    cancelInlineFolderRename,
    commitInlineFileRename,
    commitInlineFolderRename,
    copyFileToFolder,
    copyFolderToFolder,
    createPlainTextFileInFolder,
    deleteFolderByPath,
    deleteVaultFileByPath,
    moveFileToFolder,
    moveFolderToFolder,
    moveVaultFileToPath,
    promptMoveFolder,
    renameVaultFolder,
    revealFileInExplorer,
    startInlineFileRename,
    startInlineFolderRename,
} from "./file_actions.js";
import {
    copyEntriesToFolder,
    deleteSelectedEntries,
    moveEntriesToFolder,
    promptMoveSelectedEntries,
} from "./file_batch_actions.js";
import { refreshHistoryDrawer } from "./history_drawer_view.js";
import {
    applySearchAndFilter,
    closeQuickSwitcher,
    copyInterlinkToken,
    copyPlainText,
    openQuickSwitcher,
    scrollToBlock,
    syncRightPanelViews,
    syncSearchFilters,
    toggleOutlineHeadingsOnly,
    updateQuickSwitcherList,
} from "./search_inspector_controller.js";
import { applyTemplateQuickById } from "./template_apply_flow.js";
import {
    closeActiveTemplateDialog,
    createFromTemplateWithDialog,
    openApplyTemplateDialog,
    openNewFromTemplateDialog,
    openSaveAsTemplateDialog,
} from "./template_dialogs.js";
import {
    invalidateUnlinkedMentions,
    syncUnlinkedMentions,
} from "./unlinked_mentions_controller.js";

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
        applySearchAndFilter: (paneId) => applySearchAndFilter(runtime, controllers, paneId),
        applyTemplateQuickById: (templateId, paneId) =>
            applyTemplateQuickById(runtime, controllers, templateId, paneId),
        cancelInlineFileRename: () => cancelInlineFileRename(runtime, controllers),
        cancelInlineFolderRename: () => cancelInlineFolderRename(runtime, controllers),
        clearTreeSelection: (paneId) => clearPaneTreeSelection(runtime, controllers, paneId),
        closeQuickSwitcher: () => closeQuickSwitcher(runtime),
        closeTemplateDialog: () => closeActiveTemplateDialog(runtime),
        commitInlineFileRename: (relativePath, rawNextDisplayName, options = {}) =>
            commitInlineFileRename(runtime, controllers, relativePath, rawNextDisplayName, options),
        commitInlineFolderRename: (folderPath, rawNextFolderName, options = {}) =>
            commitInlineFolderRename(runtime, controllers, folderPath, rawNextFolderName, options),
        copyEntriesToFolder: (entries, targetFolderPath) =>
            copyEntriesToFolder(runtime, controllers, entries, targetFolderPath),
        copyFileToFolder: (sourceRelativePath, targetFolderPath, options = {}) =>
            copyFileToFolder(runtime, controllers, sourceRelativePath, targetFolderPath, options),
        copyFolderToFolder: (sourceFolderPath, targetParentFolderPath, options = {}) =>
            copyFolderToFolder(
                runtime,
                controllers,
                sourceFolderPath,
                targetParentFolderPath,
                options
            ),
        copyInterlinkToken: (token) => copyInterlinkToken(runtime, controllers, token),
        copyPlainText: (text, label = "text") => copyPlainText(runtime, controllers, text, label),
        createEmptyFileInFolder: (folderPath = "", paneId) =>
            createEmptyFileInFolder(runtime, controllers, folderPath, paneId),
        createFolderPath: (rawFolderPath, paneId) =>
            createFolderPath(runtime, controllers, rawFolderPath, paneId),
        createFromTemplate: (templateDetail, paneId) =>
            createFromTemplateWithDialog(runtime, controllers, templateDetail, paneId),
        createPlainTextFileInFolder: (folderPath = "", paneId) =>
            createPlainTextFileInFolder(runtime, controllers, folderPath, paneId),
        createStubEntityForLink: (target) => createStubEntityForLink(runtime, controllers, target),
        deleteFolderByPath: (folderPath, options = {}) =>
            deleteFolderByPath(runtime, controllers, folderPath, options),
        deleteSelectedEntries: (entries, paneId) =>
            deleteSelectedEntries(runtime, controllers, entries, paneId),
        deleteVaultFileByPath: (relativePath, options = {}) =>
            deleteVaultFileByPath(runtime, controllers, relativePath, options),
        handleCreateEntitySubmit: (event, paneId) =>
            handleCreateEntitySubmit(runtime, controllers, event, paneId),
        handleMoveEntitySubmit: (event, paneId) =>
            handleMoveEntitySubmit(runtime, controllers, event, paneId),
        invalidateUnlinkedMentions: (changedEntityId = null, options = {}) =>
            invalidateUnlinkedMentions(runtime, controllers, changedEntityId, options),
        moveEntriesToFolder: (entries, targetFolderPath) =>
            moveEntriesToFolder(runtime, controllers, entries, targetFolderPath),
        moveFileToFolder: (sourceRelativePath, targetFolderPath, options = {}) =>
            moveFileToFolder(runtime, controllers, sourceRelativePath, targetFolderPath, options),
        moveFolderToFolder: (sourceFolderPath, targetParentFolderPath, options = {}) =>
            moveFolderToFolder(
                runtime,
                controllers,
                sourceFolderPath,
                targetParentFolderPath,
                options
            ),
        moveVaultFileToPath: (oldRelativePath, newRelativePath, options = {}) =>
            moveVaultFileToPath(runtime, controllers, oldRelativePath, newRelativePath, options),
        openApplyTemplateDialog: (paneId, options = {}) =>
            openApplyTemplateDialog(runtime, controllers, paneId, options),
        openCreateDrawer: (preset = "entity:document", folderPrefix = "", paneId) =>
            openCreateDrawer(runtime, preset, folderPrefix, paneId),
        openFolderDrawer: (folderPrefix = "", paneId) =>
            openFolderDrawer(runtime, folderPrefix, paneId),
        openNewFromTemplateDialog: (options = {}) =>
            openNewFromTemplateDialog(runtime, controllers, options),
        openQuickSwitcher: () => openQuickSwitcher(runtime, controllers),
        openSaveAsTemplateDialog: (options = {}) =>
            openSaveAsTemplateDialog(runtime, controllers, options),
        promptMoveFolder: (folderPath) => promptMoveFolder(runtime, controllers, folderPath),
        promptMoveSelectedEntries: (entries, paneId) =>
            promptMoveSelectedEntries(runtime, controllers, entries, paneId),
        promptMoveTreeSelection: (paneId) =>
            promptMovePaneTreeSelection(runtime, controllers, paneId),
        rebuildIndex: async () => {
            for (const pane of runtime.getVisiblePanes()) {
                if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
                    return;
                }
            }
            await runtime.shell.rebuildIndex();
        },
        rebuildLookupAndSelectors: () => rebuildLookupAndSelectors(runtime, controllers),
        refreshHistoryDrawer: (paneId) => refreshHistoryDrawer(runtime, controllers, paneId),
        refreshUnlinkedMentions: (paneId, options = {}) =>
            syncUnlinkedMentions(runtime, controllers, paneId, options),
        renameVaultFolder: (oldFolderPath, newFolderName, options = {}) =>
            renameVaultFolder(runtime, controllers, oldFolderPath, newFolderName, options),
        renderFileTree: (paneId) => renderFileTree(runtime, controllers, paneId),
        revealFileInExplorer: (relativePath) =>
            revealFileInExplorer(runtime, controllers, relativePath),
        scrollToBlock: (blockId, paneId) => scrollToBlock(runtime, blockId, paneId),
        selectAllTreeItems: (paneId) => selectAllPaneTreeItems(runtime, controllers, paneId),
        startInlineFileRename: (relativePath, paneId) =>
            startInlineFileRename(runtime, controllers, relativePath, paneId),
        startInlineFolderRename: (folderPath, paneId) =>
            startInlineFolderRename(runtime, controllers, folderPath, paneId),
        syncCreateDrawerTemplateDefaults: (paneId) =>
            syncCreateDrawerTemplateDefaults(runtime, paneId),
        syncRightPanelViews: (paneId) => {
            syncRightPanelViews(runtime, controllers, paneId);
            void syncUnlinkedMentions(runtime, controllers, paneId);
        },
        syncSearchFilters: (paneId) => syncSearchFilters(runtime, controllers, paneId),
        toggleCollapseAllFolders: () => toggleCollapseAllFolders(runtime, controllers),
        toggleFolderCollapsed: (folderPath) =>
            toggleFolderCollapsed(runtime, controllers, folderPath),
        toggleOutlineHeadingsOnly: (paneId) =>
            toggleOutlineHeadingsOnly(runtime, controllers, paneId),
        updateQuickSwitcherList: () => updateQuickSwitcherList(runtime, controllers),
    };
}
