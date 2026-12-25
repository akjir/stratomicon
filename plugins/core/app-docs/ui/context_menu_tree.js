// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context menu builders for file explorer rows, non-`.nom` vault files, folders, and empty drawer space.
 */

import { collectFolderPaths, parentFolderPath } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

/**
 * Builds context menu items for a `.nom` entity entry in the left drawer tree or search list.
 * @param {string} entityId Target entity ID.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildFileMenuItems(entityId, context) {
    const { actions, canRevealInExplorer, paneId, state } = context;
    const summary = state.entityLookup.get(entityId) ?? null;
    const relativePath = summary?.relativePath ?? null;
    const folderPath = relativePath ? parentFolderPath(relativePath) : "";
    /** @type {Array<ContextMenuItem>} */
    const items = [
        { label: "Open", onSelect: () => actions.openEntity(entityId, paneId) },
        {
            label: "Open in new window",
            onSelect: () => actions.openEntityInNewWindow(entityId, "auto", paneId),
        },
        {
            label: "Open to the right",
            onSelect: () => actions.openEntityInNewWindow(entityId, "right", paneId),
        },
        { type: "separator" },
        {
            disabled: relativePath === null,
            label: "Rename",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.startInlineFileRename(relativePath, paneId);
                }
            },
        },
        {
            disabled: relativePath === null,
            label: "Duplicate",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.duplicateVaultFile?.(relativePath, paneId);
                }
            },
        },
        { label: "Copy interlink", onSelect: () => actions.copyInterlink(`[[${entityId}]]`) },
    ];
    if (canRevealInExplorer && relativePath !== null) {
        items.push({
            label: "Reveal in system explorer",
            onSelect: () => actions.revealInExplorer(relativePath),
        });
    }
    items.push(
        { type: "separator" },
        { label: "New empty file", onSelect: () => actions.createEmptyFile(folderPath, paneId) },
        {
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.(folderPath, paneId),
        },
        { label: "New folder", onSelect: () => actions.openFolderDrawer(folderPath, paneId) },
        { type: "separator" },
        { danger: true, label: "Delete", onSelect: () => actions.deleteEntity(entityId) }
    );
    return items;
}

/**
 * Builds context menu items for a folder row in the left drawer tree.
 * @param {string} folderPath Normalized relative folder path.
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildFolderMenuItems(folderPath, context) {
    const { actions, paneId, state } = context;
    const isCollapsed = state.collapsedFolders.has(folderPath);
    return [
        { label: "New empty file", onSelect: () => actions.createEmptyFile(folderPath, paneId) },
        {
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.(folderPath, paneId),
        },
        {
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", folderPath, paneId),
        },
        { label: "New subfolder", onSelect: () => actions.openFolderDrawer(folderPath, paneId) },
        { type: "separator" },
        { label: "Rename", onSelect: () => actions.startInlineFolderRename(folderPath, paneId) },
        { label: "Move folder...", onSelect: () => actions.moveFolder?.(folderPath, paneId) },
        { type: "separator" },
        {
            label: isCollapsed ? "Expand folder" : "Collapse folder",
            onSelect: () => actions.toggleFolder(folderPath),
        },
        { type: "separator" },
        {
            danger: true,
            label: "Delete folder",
            onSelect: () => actions.deleteFolder?.(folderPath, paneId),
        },
    ];
}

/**
 * Builds context menu items for empty space in the left drawer file explorer.
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildSidebarEmptyMenuItems(context) {
    const { actions, paneId, state } = context;
    const allFolderPaths = collectFolderPaths(state.fileTree);
    const allCollapsed =
        allFolderPaths.length > 0 &&
        allFolderPaths.every((folderPath) => state.collapsedFolders.has(folderPath));
    return [
        { label: "New empty file", onSelect: () => actions.createEmptyFile("", paneId) },
        {
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.("", paneId),
        },
        { label: "New folder", onSelect: () => actions.openFolderDrawer("", paneId) },
        {
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", "", paneId),
        },
        { type: "separator" },
        {
            disabled: allFolderPaths.length === 0,
            label: allCollapsed ? "Expand all folders" : "Collapse all folders",
            onSelect: () => actions.toggleCollapseAllFolders(),
        },
        { label: "Rebuild SQLite index", onSelect: () => actions.rebuildIndex() },
    ];
}

/**
 * Builds context menu items for a non-`.nom` vault file entry in the left drawer tree.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildVaultFileMenuItems(relativePath, context) {
    const { actions, canRevealInExplorer, paneId } = context;
    const folderPath = parentFolderPath(relativePath);
    /** @type {Array<ContextMenuItem>} */
    const items = [
        { label: "Open", onSelect: () => actions.openVaultFile(relativePath, paneId) },
        {
            label: "Open in new window",
            onSelect: () => actions.openVaultFileInNewWindow(relativePath, "auto", paneId),
        },
        {
            label: "Open to the right",
            onSelect: () => actions.openVaultFileInNewWindow(relativePath, "right", paneId),
        },
        { type: "separator" },
        {
            label: "Rename",
            onSelect: () => actions.startInlineFileRename(relativePath, paneId),
        },
        {
            label: "Duplicate",
            onSelect: () => actions.duplicateVaultFile?.(relativePath, paneId),
        },
    ];
    if (canRevealInExplorer) {
        items.push({
            label: "Reveal in system explorer",
            onSelect: () => actions.revealInExplorer(relativePath),
        });
    }
    items.push(
        { type: "separator" },
        { label: "New empty file", onSelect: () => actions.createEmptyFile(folderPath, paneId) },
        {
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.(folderPath, paneId),
        },
        { label: "New folder", onSelect: () => actions.openFolderDrawer(folderPath, paneId) },
        { type: "separator" },
        {
            danger: true,
            label: "Delete",
            onSelect: () => actions.deleteVaultFile?.(relativePath, paneId),
        }
    );
    return items;
}
