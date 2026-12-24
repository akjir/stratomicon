// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context menu builders for per-window workspace tabs, file explorer rows, folders, and empty drawer space.
 */

import { collectFolderPaths, getPaneTabs, parentFolderPath } from "./workspace_model.js";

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
        { label: "Open", onSelect: () => actions.openEntity(entityId, false, paneId) },
        { label: "Open in new tab", onSelect: () => actions.openEntity(entityId, true, paneId) },
        {
            label: "Open to the right",
            onSelect: () => actions.openEntityToSide(entityId, "right", paneId),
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
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", folderPath, paneId),
        },
        { label: "New subfolder", onSelect: () => actions.openFolderDrawer(folderPath, paneId) },
        { type: "separator" },
        { label: "Rename", onSelect: () => actions.startInlineFolderRename(folderPath, paneId) },
        { type: "separator" },
        {
            label: isCollapsed ? "Expand folder" : "Collapse folder",
            onSelect: () => actions.toggleFolder(folderPath),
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
 * Builds context menu items for a workspace tab inside `paneId`.
 * @param {string} paneId Window ID owning the right-clicked tab.
 * @param {string} tabId Target tab ID.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildTabMenuItems(paneId, tabId, context) {
    const { actions, canRevealInExplorer, state } = context;
    const paneTabs = getPaneTabs(state.workspace, paneId);
    const tab = paneTabs.find((entry) => entry.id === tabId) ?? null;
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            label: "Close tab",
            onSelect: () => actions.closeTab(paneId, tabId),
            shortcut: "Ctrl+W",
        },
        {
            disabled: paneTabs.length <= 1,
            label: "Close other tabs",
            onSelect: () => actions.closeOtherTabs(paneId, tabId),
        },
        {
            label: "New tab",
            onSelect: () => actions.newTab(paneId),
            shortcut: "Ctrl+T",
        },
        { type: "separator" },
        {
            label: "Split right",
            onSelect: () => actions.splitPane(paneId, tabId, "right"),
            shortcut: "Ctrl+\\",
        },
        {
            label: "Split below",
            onSelect: () => actions.splitPane(paneId, tabId, "bottom"),
        },
        {
            label: "Close window",
            onSelect: () => actions.closeWindow(paneId),
            shortcut: "Ctrl+Shift+W",
        },
    ];

    appendTabTargetActions(items, state, tab, canRevealInExplorer, paneId, actions);
    return items;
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
        { label: "Open", onSelect: () => actions.openVaultFile(relativePath, false, paneId) },
        {
            label: "Open in new tab",
            onSelect: () => actions.openVaultFile(relativePath, true, paneId),
        },
        {
            label: "Open to the right",
            onSelect: () => actions.openVaultFileToSide(relativePath, "right", paneId),
        },
        { type: "separator" },
        {
            label: "Rename",
            onSelect: () => actions.startInlineFileRename(relativePath, paneId),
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
        { label: "New folder", onSelect: () => actions.openFolderDrawer(folderPath, paneId) }
    );
    return items;
}

/**
 * Appends entity or vault-file actions (interlink, rename, explorer reveal) onto a tab menu.
 * @param {Array<ContextMenuItem>} items Output menu item array.
 * @param {AppBaseState} state Workspace state.
 * @param {{ entityId?: string | null, vaultFilePath?: string | null } | null} tab Target tab entry.
 * @param {boolean | undefined} canRevealInExplorer Whether desktop system explorer reveal is supported.
 * @param {string} paneId Owning window ID.
 * @param {AppBaseContextMenuActions} actions Action callbacks.
 */
function appendTabTargetActions(items, state, tab, canRevealInExplorer, paneId, actions) {
    if (tab?.entityId) {
        const entityId = tab.entityId;
        const summary = state.entityLookup.get(entityId) ?? null;
        const relativePath = summary?.relativePath ?? null;
        items.push(
            { type: "separator" },
            {
                label: "Copy interlink",
                onSelect: () => actions.copyInterlink(`[[${entityId}]]`),
            },
            {
                disabled: relativePath === null,
                label: "Rename",
                onSelect: () => {
                    if (relativePath !== null) {
                        actions.startInlineFileRename(relativePath, paneId);
                    }
                },
            }
        );
        if (canRevealInExplorer && relativePath !== null) {
            items.push({
                label: "Reveal in system explorer",
                onSelect: () => actions.revealInExplorer(relativePath),
            });
        }
        return;
    }
    if (tab?.vaultFilePath) {
        const vaultFilePath = tab.vaultFilePath;
        items.push(
            { type: "separator" },
            {
                label: "Rename",
                onSelect: () => actions.startInlineFileRename(vaultFilePath, paneId),
            }
        );
        if (canRevealInExplorer) {
            items.push({
                label: "Reveal in system explorer",
                onSelect: () => actions.revealInExplorer(vaultFilePath),
            });
        }
    }
}
