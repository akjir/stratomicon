// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context menu builders for workspace tabs, file explorer rows, folders, and empty sidebar space.
 */

import { collectFolderPaths, getPaneTabs, parentFolderPath } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

/**
 * Builds context menu items for a `.nom` entity entry in the left panel tree or search list.
 * @param {string} entityId Target entity ID.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildFileMenuItems(entityId, context) {
    const { actions, canRevealInExplorer, state } = context;
    const summary = state.entityLookup.get(entityId) ?? null;
    const relativePath = summary?.relativePath ?? null;
    const folderPath = relativePath ? parentFolderPath(relativePath) : "";
    /** @type {Array<ContextMenuItem>} */
    const items = [
        { label: "Open", onSelect: () => actions.openEntity(entityId, false) },
        { label: "Open in new tab", onSelect: () => actions.openEntity(entityId, true) },
        {
            label: "Open to the right",
            onSelect: () => actions.openEntity(entityId, true, "right"),
        },
        { type: "separator" },
        {
            disabled: relativePath === null,
            label: "Rename",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.startInlineFileRename(relativePath);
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
        { label: "New empty file", onSelect: () => actions.createEmptyFile(folderPath) },
        { label: "New folder", onSelect: () => actions.openFolderDrawer(folderPath) },
        { type: "separator" },
        { danger: true, label: "Delete", onSelect: () => actions.deleteEntity(entityId) }
    );
    return items;
}

/**
 * Builds context menu items for a folder row in the left panel tree.
 * @param {string} folderPath Normalized relative folder path.
 * @param {{ actions: AppBaseContextMenuActions, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildFolderMenuItems(folderPath, context) {
    const { actions, state } = context;
    const isCollapsed = state.collapsedFolders.has(folderPath);
    return [
        { label: "New empty file", onSelect: () => actions.createEmptyFile(folderPath) },
        {
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", folderPath),
        },
        { label: "New subfolder", onSelect: () => actions.openFolderDrawer(folderPath) },
        { type: "separator" },
        { label: "Rename", onSelect: () => actions.startInlineFolderRename(folderPath) },
        { type: "separator" },
        {
            label: isCollapsed ? "Expand folder" : "Collapse folder",
            onSelect: () => actions.toggleFolder(folderPath),
        },
    ];
}

/**
 * Builds context menu items for empty space in the left panel file explorer.
 * @param {{ actions: AppBaseContextMenuActions, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildSidebarEmptyMenuItems(context) {
    const { actions, state } = context;
    const allFolderPaths = collectFolderPaths(state.fileTree);
    const allCollapsed =
        allFolderPaths.length > 0 &&
        allFolderPaths.every((folderPath) => state.collapsedFolders.has(folderPath));
    return [
        { label: "New empty file", onSelect: () => actions.createEmptyFile("") },
        { label: "New folder", onSelect: () => actions.openFolderDrawer("") },
        {
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", ""),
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
 * @param {ViewportPaneId} paneId Pane owning the right-clicked tab.
 * @param {string} tabId Target tab ID.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildTabMenuItems(paneId, tabId, context) {
    const { actions, canRevealInExplorer, state } = context;
    const resolvedPaneId = paneId === "right" ? "right" : "left";
    const paneTabs = getPaneTabs(state.workspace, resolvedPaneId);
    const tab = paneTabs.find((entry) => entry.id === tabId) ?? null;
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            label: "Close tab",
            onSelect: () => actions.closeTab(resolvedPaneId, tabId),
            shortcut: "Ctrl+W",
        },
        {
            disabled: paneTabs.length <= 1,
            label: "Close other tabs",
            onSelect: () => actions.closeOtherTabs(resolvedPaneId, tabId),
        },
        {
            label: "New tab",
            onSelect: () => actions.newTab(resolvedPaneId),
            shortcut: "Ctrl+T",
        },
        { type: "separator" },
    ];

    appendTabSplitActions(items, state, resolvedPaneId, tabId, paneTabs.length, actions);
    appendTabTargetActions(items, state, tab, canRevealInExplorer, actions);
    return items;
}

/**
 * Builds context menu items for a non-`.nom` vault file entry in the left panel tree.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildVaultFileMenuItems(relativePath, context) {
    const { actions, canRevealInExplorer } = context;
    const folderPath = parentFolderPath(relativePath);
    /** @type {Array<ContextMenuItem>} */
    const items = [
        { label: "Open", onSelect: () => actions.openVaultFile(relativePath, false) },
        { label: "Open in new tab", onSelect: () => actions.openVaultFile(relativePath, true) },
        {
            label: "Open to the right",
            onSelect: () => actions.openVaultFile(relativePath, true, "right"),
        },
        { type: "separator" },
        {
            label: "Rename",
            onSelect: () => actions.startInlineFileRename(relativePath),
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
        { label: "New empty file", onSelect: () => actions.createEmptyFile(folderPath) },
        { label: "New folder", onSelect: () => actions.openFolderDrawer(folderPath) }
    );
    return items;
}

/**
 * Appends split-pane and move-to-pane actions onto a tab context menu list.
 * @param {Array<ContextMenuItem>} items Output menu item array.
 * @param {AppBaseState} state Workspace state.
 * @param {ViewportPaneId} resolvedPaneId Owning pane ID.
 * @param {string} tabId Target tab ID.
 * @param {number} tabCount Number of tabs in the owning pane.
 * @param {AppBaseContextMenuActions} actions Action callbacks.
 */
function appendTabSplitActions(items, state, resolvedPaneId, tabId, tabCount, actions) {
    if (!state.workspace.split) {
        items.push({
            label: "Split right",
            onSelect: () => actions.splitPane("left", tabId),
            shortcut: "Ctrl+\\",
        });
        if (tabCount > 1) {
            items.push({
                label: "Move to right pane",
                onSelect: () => actions.moveTabToPane("left", tabId, "right"),
            });
        }
        return;
    }
    items.push(
        resolvedPaneId === "left"
            ? {
                  label: "Move to right pane",
                  onSelect: () => actions.moveTabToPane("left", tabId, "right"),
              }
            : {
                  label: "Move to left pane",
                  onSelect: () => actions.moveTabToPane("right", tabId, "left"),
              },
        {
            label: "Close pane",
            onSelect: () => actions.closeSplitPane(resolvedPaneId),
        }
    );
}

/**
 * Appends entity or vault-file actions (interlink, rename, explorer reveal) onto a tab menu.
 * @param {Array<ContextMenuItem>} items Output menu item array.
 * @param {AppBaseState} state Workspace state.
 * @param {{ entityId?: string | null, vaultFilePath?: string | null } | null} tab Target tab entry.
 * @param {boolean | undefined} canRevealInExplorer Whether desktop system explorer reveal is supported.
 * @param {AppBaseContextMenuActions} actions Action callbacks.
 */
function appendTabTargetActions(items, state, tab, canRevealInExplorer, actions) {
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
                        actions.startInlineFileRename(relativePath);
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
                onSelect: () => actions.startInlineFileRename(vaultFilePath),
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
