// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context menu builders for file explorer rows, non-`.nom` vault files, folders, bookmarks, tags,
 * and empty drawer space.
 */

import { collectBookmarkGroupPaths, findBookmarkItem } from "./bookmarks_model.js";
import { getCachedTagTreeKeys } from "./tags_model.js";
import { hasAnyExpandedFolder, parentFolderPath } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

function canPasteIntoFilesTree(clipboardInfo) {
    if (!clipboardInfo?.hasContent || !Array.isArray(clipboardInfo.types)) {
        return false;
    }
    return (
        clipboardInfo.types.includes("stratomicon/vault-files") ||
        clipboardInfo.types.includes("stratomicon/system-fs-entries")
    );
}

/**
 * Builds context menu items for a `.nom` entity entry in the left drawer tree or search list.
 * @param {string} entityId Target entity ID.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, clipboardInfo?: Readonly<ClipboardInfo> | null, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildFileMenuItems(entityId, context) {
    const { actions, canRevealInExplorer, clipboardInfo = null, paneId, state } = context;
    const summary = state.entityLookup.get(entityId) ?? null;
    const relativePath = summary?.relativePath ?? null;
    const folderPath = relativePath ? parentFolderPath(relativePath) : "";
    const isBookmarked = findBookmarkItem(state.bookmarks, "entity", entityId) !== null;
    const isTemplate = summary?.directive === "template";
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            actionId: "app-docs:entity-open",
            label: "Open",
            onSelect: () => actions.openEntity(entityId, paneId),
            shortLabel: "Open",
        },
        {
            actionId: "app-docs:entity-open-new-window",
            label: "Open in new window",
            onSelect: () => actions.openEntityInNewWindow(entityId, "auto", paneId),
            shortLabel: "New window",
        },
        {
            actionId: "app-docs:entity-open-right",
            label: "Open to the right",
            onSelect: () => actions.openEntityInNewWindow(entityId, "right", paneId),
            shortLabel: "Open right",
        },
    ];
    if (isTemplate && typeof actions.createFromTemplateById === "function") {
        items.push({
            actionId: "app-docs:template-create-from",
            label: "Create from template...",
            onSelect: () => actions.createFromTemplateById?.(entityId, paneId),
            shortLabel: "Use template",
        });
    }
    items.push(
        { type: "separator" },
        {
            actionId: "app-docs:entity-bookmark",
            label: isBookmarked ? "Edit bookmark..." : "Add to bookmarks...",
            onSelect: () =>
                actions.bookmarkTarget?.(
                    {
                        defaultTitle: summary?.titlePlain || relativePath || entityId,
                        kind: "entity",
                        target: entityId,
                    },
                    paneId
                ),
            shortLabel: "Bookmark",
        }
    );
    if (isBookmarked) {
        items.push({
            actionId: "app-docs:entity-remove-bookmark",
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.("entity", entityId),
            shortLabel: "Unbookmark",
        });
    }
    items.push(
        { type: "separator" },
        {
            actionId: "app-docs:entity-rename",
            disabled: relativePath === null,
            label: "Rename",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.startInlineFileRename(relativePath, paneId);
                }
            },
            shortLabel: "Rename",
        },
        {
            actionId: "app-docs:entity-cut",
            disabled: relativePath === null,
            label: "Cut",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.cutVaultEntry?.({ entityId, isFolder: false, relativePath }, paneId);
                }
            },
            shortLabel: "Cut",
            shortcut: "Ctrl+X",
        },
        {
            actionId: "app-docs:entity-copy",
            disabled: relativePath === null,
            label: "Copy",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.copyVaultEntry?.({ entityId, isFolder: false, relativePath }, paneId);
                }
            },
            shortLabel: "Copy",
            shortcut: "Ctrl+C",
        },
        {
            actionId: "app-docs:folder-paste",
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.(folderPath, paneId),
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
        },
        {
            actionId: "app-docs:entity-copy-interlink",
            label: "Copy interlink",
            onSelect: () => actions.copyInterlink(`[[${entityId}]]`),
            shortLabel: "Copy link",
        }
    );
    if (!isTemplate && typeof actions.saveAsTemplate === "function") {
        items.push({
            actionId: "app-docs:entity-save-as-template",
            label: "Save as template...",
            onSelect: () => actions.saveAsTemplate?.(entityId, paneId),
            shortLabel: "Save template",
        });
    }
    if (canRevealInExplorer && relativePath !== null) {
        items.push({
            actionId: "app-docs:reveal-in-explorer",
            label: "Reveal in system explorer",
            onSelect: () => actions.revealInExplorer(relativePath),
            shortLabel: "Reveal",
        });
    }
    items.push(
        { type: "separator" },
        {
            actionId: "app-docs:new-empty-file",
            label: "New empty file",
            onSelect: () => actions.createEmptyFile(folderPath, paneId),
            shortLabel: "New file",
        },
        {
            actionId: "app-docs:new-plain-text-file",
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.(folderPath, paneId),
            shortLabel: "New text",
        },
        {
            actionId: "app-docs:new-folder",
            label: "New folder",
            onSelect: () => actions.openFolderDrawer(folderPath, paneId),
            shortLabel: "New folder",
        },
        { type: "separator" },
        {
            actionId: "app-docs:entity-delete",
            danger: true,
            label: "Delete",
            onSelect: () => actions.deleteEntity(entityId),
            shortLabel: "Delete",
        }
    );
    return items;
}

/**
 * Builds context menu items for a folder row in the left drawer tree.
 * @param {string} folderPath Normalized relative folder path.
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildFolderMenuItems(folderPath, context) {
    const { actions, clipboardInfo = null, paneId, state } = context;
    const isCollapsed = !state.expandedFolders.has(folderPath);
    const hasFolders = (state.fileTree?.folders?.length ?? 0) > 0;
    const allCollapsed = hasFolders && !hasAnyExpandedFolder(state.expandedFolders, state.fileTree);
    const isBookmarked = findBookmarkItem(state.bookmarks, "folder", folderPath) !== null;
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            actionId: "app-docs:new-empty-file",
            label: "New empty file",
            onSelect: () => actions.createEmptyFile(folderPath, paneId),
            shortLabel: "New file",
        },
        {
            actionId: "app-docs:new-plain-text-file",
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.(folderPath, paneId),
            shortLabel: "New text",
        },
        {
            actionId: "app-docs:new-entity-drawer",
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", folderPath, paneId),
            shortLabel: "New entity",
        },
        {
            actionId: "app-docs:new-from-template",
            label: "New from template...",
            onSelect: () => actions.newFromTemplate?.(folderPath, paneId),
            shortLabel: "Template",
        },
        {
            actionId: "app-docs:new-folder",
            label: "New subfolder",
            onSelect: () => actions.openFolderDrawer(folderPath, paneId),
            shortLabel: "Subfolder",
        },
        { type: "separator" },
        {
            actionId: "app-docs:folder-bookmark",
            label: isBookmarked ? "Edit folder bookmark..." : "Add folder to bookmarks...",
            onSelect: () =>
                actions.bookmarkTarget?.(
                    { defaultTitle: folderPath, kind: "folder", target: folderPath },
                    paneId
                ),
            shortLabel: "Bookmark",
        },
    ];
    if (isBookmarked) {
        items.push({
            actionId: "app-docs:folder-remove-bookmark",
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.("folder", folderPath),
            shortLabel: "Unbookmark",
        });
    }
    items.push(
        { type: "separator" },
        {
            actionId: "app-docs:folder-cut",
            label: "Cut",
            onSelect: () =>
                actions.cutVaultEntry?.({ isFolder: true, relativePath: folderPath }, paneId),
            shortLabel: "Cut",
            shortcut: "Ctrl+X",
        },
        {
            actionId: "app-docs:folder-copy",
            label: "Copy",
            onSelect: () =>
                actions.copyVaultEntry?.({ isFolder: true, relativePath: folderPath }, paneId),
            shortLabel: "Copy",
            shortcut: "Ctrl+C",
        },
        {
            actionId: "app-docs:folder-paste",
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.(folderPath, paneId),
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
        },
        { type: "separator" },
        {
            actionId: "app-docs:folder-rename",
            label: "Rename",
            onSelect: () => actions.startInlineFolderRename(folderPath, paneId),
            shortLabel: "Rename",
        },
        {
            actionId: "app-docs:folder-move",
            label: "Move folder...",
            onSelect: () => actions.moveFolder?.(folderPath, paneId),
            shortLabel: "Move",
        },
        { type: "separator" },
        {
            actionId: "app-docs:folder-toggle-collapse",
            label: isCollapsed ? "Expand folder" : "Collapse folder",
            onSelect: () => actions.toggleFolder(folderPath),
            shortLabel: isCollapsed ? "Expand" : "Collapse",
        },
        {
            actionId: "app-docs:folder-toggle-collapse-all",
            disabled: !hasFolders,
            label: allCollapsed ? "Expand all folders" : "Collapse all folders",
            onSelect: () => actions.toggleCollapseAllFolders(),
            shortLabel: allCollapsed ? "Expand all" : "Collapse all",
        },
        { type: "separator" },
        {
            actionId: "app-docs:folder-delete",
            danger: true,
            label: "Delete folder",
            onSelect: () => actions.deleteFolder?.(folderPath, paneId),
            shortLabel: "Delete",
        }
    );
    return items;
}

/**
 * Builds context menu items for a multi-selected group of files and/or folders in the Left Files tree.
 * @param {ReadonlyArray<{ displayName?: string, entityId?: string | null, kind: "file" | "folder", relativePath: string }>} selectedEntries Ordered selected tree entries.
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string }} context Workspace callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildMultiSelectionTreeMenuItems(selectedEntries, context) {
    const { actions, paneId } = context;
    const count = selectedEntries.length;
    const itemsLabel = count === 1 ? "1 item" : `${count} items`;
    return [
        {
            actionId: "app-docs:tree-batch-cut",
            label: `Cut ${itemsLabel}`,
            onSelect: () => actions.cutVaultEntries?.(selectedEntries, paneId),
            shortLabel: "Cut",
            shortcut: "Ctrl+X",
        },
        {
            actionId: "app-docs:tree-batch-copy",
            label: `Copy ${itemsLabel}`,
            onSelect: () => actions.copyVaultEntries?.(selectedEntries, paneId),
            shortLabel: "Copy",
            shortcut: "Ctrl+C",
        },
        {
            actionId: "app-docs:tree-batch-move",
            label: `Move ${itemsLabel}...`,
            onSelect: () => actions.moveSelectedTreeEntries?.(selectedEntries, paneId),
            shortLabel: "Move",
        },
        { type: "separator" },
        {
            actionId: "app-docs:tree-select-all",
            label: "Select all",
            onSelect: () => actions.selectAllTreeItems?.(paneId),
            shortLabel: "Select all",
            shortcut: "Ctrl+A",
        },
        {
            actionId: "app-docs:tree-clear-selection",
            label: "Clear selection",
            onSelect: () => actions.clearTreeSelection?.(paneId),
            shortLabel: "Clear",
            shortcut: "Esc",
        },
        { type: "separator" },
        {
            actionId: "app-docs:tree-batch-delete",
            danger: true,
            label: `Delete ${itemsLabel}`,
            onSelect: () => actions.deleteSelectedTreeEntries?.(selectedEntries, paneId),
            shortLabel: "Delete",
            shortcut: "Del",
        },
    ];
}

/**
 * Builds context menu items for empty space in the left drawer file explorer.
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildSidebarEmptyMenuItems(context) {
    const { actions, clipboardInfo = null, paneId, state } = context;
    const hasFolders = (state.fileTree?.folders?.length ?? 0) > 0;
    const allCollapsed = hasFolders && !hasAnyExpandedFolder(state.expandedFolders, state.fileTree);
    return [
        {
            actionId: "app-docs:new-empty-file",
            label: "New empty file",
            onSelect: () => actions.createEmptyFile("", paneId),
            shortLabel: "New file",
        },
        {
            actionId: "app-docs:new-plain-text-file",
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.("", paneId),
            shortLabel: "New text",
        },
        {
            actionId: "app-docs:new-folder",
            label: "New folder",
            onSelect: () => actions.openFolderDrawer("", paneId),
            shortLabel: "New folder",
        },
        {
            actionId: "app-docs:new-entity-drawer",
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", "", paneId),
            shortLabel: "New entity",
        },
        {
            actionId: "app-docs:new-from-template",
            label: "New from template...",
            onSelect: () => actions.newFromTemplate?.("", paneId),
            shortLabel: "Template",
        },
        { type: "separator" },
        {
            actionId: "app-docs:folder-paste",
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.("", paneId),
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
        },
        { type: "separator" },
        {
            actionId: "app-docs:folder-toggle-collapse-all",
            disabled: !hasFolders,
            label: allCollapsed ? "Expand all folders" : "Collapse all folders",
            onSelect: () => actions.toggleCollapseAllFolders(),
            shortLabel: allCollapsed ? "Expand all" : "Collapse all",
        },
    ];
}

/**
 * Builds context menu items for a non-`.nom` vault file entry in the left drawer tree.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, clipboardInfo?: Readonly<ClipboardInfo> | null, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildVaultFileMenuItems(relativePath, context) {
    const { actions, canRevealInExplorer, clipboardInfo = null, paneId, state } = context;
    const folderPath = parentFolderPath(relativePath);
    const isBookmarked = findBookmarkItem(state.bookmarks, "file", relativePath) !== null;
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            actionId: "app-docs:vault-file-open",
            label: "Open",
            onSelect: () => actions.openVaultFile(relativePath, paneId),
            shortLabel: "Open",
        },
        {
            actionId: "app-docs:vault-file-open-new-window",
            label: "Open in new window",
            onSelect: () => actions.openVaultFileInNewWindow(relativePath, "auto", paneId),
            shortLabel: "New window",
        },
        {
            actionId: "app-docs:vault-file-open-right",
            label: "Open to the right",
            onSelect: () => actions.openVaultFileInNewWindow(relativePath, "right", paneId),
            shortLabel: "Open right",
        },
        { type: "separator" },
        {
            actionId: "app-docs:vault-file-bookmark",
            label: isBookmarked ? "Edit bookmark..." : "Add to bookmarks...",
            onSelect: () =>
                actions.bookmarkTarget?.(
                    { defaultTitle: relativePath, kind: "file", target: relativePath },
                    paneId
                ),
            shortLabel: "Bookmark",
        },
    ];
    if (isBookmarked) {
        items.push({
            actionId: "app-docs:vault-file-remove-bookmark",
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.("file", relativePath),
            shortLabel: "Unbookmark",
        });
    }
    items.push(
        { type: "separator" },
        {
            actionId: "app-docs:vault-file-rename",
            label: "Rename",
            onSelect: () => actions.startInlineFileRename(relativePath, paneId),
            shortLabel: "Rename",
        },
        {
            actionId: "app-docs:vault-file-cut",
            label: "Cut",
            onSelect: () => actions.cutVaultEntry?.({ isFolder: false, relativePath }, paneId),
            shortLabel: "Cut",
            shortcut: "Ctrl+X",
        },
        {
            actionId: "app-docs:vault-file-copy",
            label: "Copy",
            onSelect: () => actions.copyVaultEntry?.({ isFolder: false, relativePath }, paneId),
            shortLabel: "Copy",
            shortcut: "Ctrl+C",
        },
        {
            actionId: "app-docs:folder-paste",
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.(folderPath, paneId),
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
        }
    );
    if (canRevealInExplorer) {
        items.push({
            actionId: "app-docs:reveal-in-explorer",
            label: "Reveal in system explorer",
            onSelect: () => actions.revealInExplorer(relativePath),
            shortLabel: "Reveal",
        });
    }
    items.push(
        { type: "separator" },
        {
            actionId: "app-docs:new-empty-file",
            label: "New empty file",
            onSelect: () => actions.createEmptyFile(folderPath, paneId),
            shortLabel: "New file",
        },
        {
            actionId: "app-docs:new-plain-text-file",
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.(folderPath, paneId),
            shortLabel: "New text",
        },
        {
            actionId: "app-docs:new-folder",
            label: "New folder",
            onSelect: () => actions.openFolderDrawer(folderPath, paneId),
            shortLabel: "New folder",
        },
        { type: "separator" },
        {
            actionId: "app-docs:vault-file-delete",
            danger: true,
            label: "Delete",
            onSelect: () => actions.deleteVaultFile?.(relativePath, paneId),
            shortLabel: "Delete",
        }
    );
    return items;
}

/**
 * Builds context menu items for a bookmark group row in the Left drawer Bookmarks tree.
 * @param {string} groupPath Normalized bookmark group path.
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildBookmarkGroupMenuItems(groupPath, context) {
    const { actions, paneId, state } = context;
    const isCollapsed = state.collapsedBookmarkGroups.has(groupPath);
    const allGroups = collectBookmarkGroupPaths(state.bookmarks);
    const allCollapsed =
        allGroups.length > 0 &&
        allGroups.every((path) => state.collapsedBookmarkGroups.has(path));
    return [
        {
            actionId: "app-docs:bookmark-group-new-subgroup",
            label: "New subgroup...",
            onSelect: () => actions.createBookmarkGroup?.(groupPath, paneId),
            shortLabel: "Subgroup",
        },
        {
            actionId: "app-docs:bookmark-group-rename",
            label: "Rename group...",
            onSelect: () => actions.renameBookmarkGroup?.(groupPath, paneId),
            shortLabel: "Rename",
        },
        { type: "separator" },
        {
            actionId: "app-docs:bookmark-group-toggle",
            label: isCollapsed ? "Expand group" : "Collapse group",
            onSelect: () => actions.toggleBookmarkGroup?.(groupPath),
            shortLabel: isCollapsed ? "Expand" : "Collapse",
        },
        {
            actionId: "app-docs:bookmark-group-toggle-all",
            disabled: allGroups.length === 0,
            label: allCollapsed ? "Expand all groups" : "Collapse all groups",
            onSelect: () => actions.toggleCollapseAllBookmarkGroups?.(),
            shortLabel: allCollapsed ? "Expand all" : "Collapse all",
        },
        { type: "separator" },
        {
            actionId: "app-docs:bookmark-group-delete",
            danger: true,
            label: "Delete group...",
            onSelect: () => actions.deleteBookmarkGroup?.(groupPath, paneId),
            shortLabel: "Delete",
        },
    ];
}

/**
 * Builds context menu items for one bookmark leaf row in the Left drawer Bookmarks tree.
 * @param {"entity" | "file" | "folder"} kind Target kind.
 * @param {string} target Normalized target entity ID or relative path.
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildBookmarkItemMenuItems(kind, target, context) {
    const { actions, paneId } = context;
    /** @type {Array<ContextMenuItem>} */
    const items = [];
    if (kind === "folder") {
        items.push({
            actionId: "app-docs:bookmark-reveal-folder",
            label: "Reveal in Files",
            onSelect: () => actions.revealFolderInFiles?.(target, paneId),
            shortLabel: "Reveal",
        });
    } else {
        items.push(
            {
                actionId: "app-docs:bookmark-open",
                label: "Open",
                onSelect: () => actions.openBookmarkTarget?.({ kind, target }, false, paneId),
                shortLabel: "Open",
            },
            {
                actionId: "app-docs:bookmark-open-new-window",
                label: "Open in new window",
                onSelect: () => actions.openBookmarkTarget?.({ kind, target }, true, paneId),
                shortLabel: "New window",
            }
        );
    }
    items.push(
        { type: "separator" },
        {
            actionId: "app-docs:bookmark-edit",
            label: "Edit bookmark...",
            onSelect: () => actions.bookmarkTarget?.({ kind, target }, paneId),
            shortLabel: "Edit",
        },
        {
            actionId: "app-docs:bookmark-remove",
            danger: true,
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.(kind, target),
            shortLabel: "Remove",
        }
    );
    return items;
}

/**
 * Builds context menu items for empty space in the Left drawer Bookmarks pane.
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildBookmarksEmptyMenuItems(context) {
    const { actions, paneId, state } = context;
    const allGroups = collectBookmarkGroupPaths(state.bookmarks);
    const allCollapsed =
        allGroups.length > 0 &&
        allGroups.every((path) => state.collapsedBookmarkGroups.has(path));
    return [
        {
            actionId: "app-docs:bookmark-active",
            label: "Bookmark active file...",
            onSelect: () => actions.bookmarkActiveView?.(paneId),
            shortLabel: "Bookmark",
        },
        {
            actionId: "app-docs:bookmark-group-new",
            label: "New bookmark group...",
            onSelect: () => actions.createBookmarkGroup?.("", paneId),
            shortLabel: "New group",
        },
        { type: "separator" },
        {
            actionId: "app-docs:bookmark-group-toggle-all",
            disabled: allGroups.length === 0,
            label: allCollapsed ? "Expand all groups" : "Collapse all groups",
            onSelect: () => actions.toggleCollapseAllBookmarkGroups?.(),
            shortLabel: allCollapsed ? "Expand all" : "Collapse all",
        },
    ];
}

/**
 * Builds context menu items for a hierarchical tag row in the Left drawer Tags tree.
 * @param {string} tagKey Lowercase canonical tag key.
 * @param {string} tagPath Display tag path (without leading `#`).
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildTagNodeMenuItems(tagKey, tagPath, context) {
    const { actions, paneId, state } = context;
    const isCollapsed = state.collapsedTagKeys.has(tagKey);
    const allTagKeys = getCachedTagTreeKeys(state);
    const allCollapsed =
        allTagKeys.length > 0 && allTagKeys.every((key) => state.collapsedTagKeys.has(key));
    return [
        {
            actionId: "app-docs:tag-filter-search",
            label: "Filter in Search",
            onSelect: () => actions.filterTagInSearch?.(tagPath, paneId),
            shortLabel: "Filter tag",
        },
        {
            actionId: "app-docs:tag-copy",
            label: "Copy tag",
            onSelect: () => actions.copyText(`#${tagPath}`, "tag"),
            shortLabel: "Copy tag",
        },
        { type: "separator" },
        {
            actionId: "app-docs:tag-toggle",
            label: isCollapsed ? "Expand tag" : "Collapse tag",
            onSelect: () => actions.toggleTagNode?.(tagKey),
            shortLabel: isCollapsed ? "Expand" : "Collapse",
        },
        {
            actionId: "app-docs:tag-toggle-all",
            disabled: allTagKeys.length === 0,
            label: allCollapsed ? "Expand all tags" : "Collapse all tags",
            onSelect: () => actions.toggleCollapseAllTags?.(),
            shortLabel: allCollapsed ? "Expand all" : "Collapse all",
        },
    ];
}

/**
 * Builds context menu items for empty space in the Left drawer Tags pane.
 * @param {{ actions: AppBaseContextMenuActions, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildTagsEmptyMenuItems(context) {
    const { actions, state } = context;
    const allTagKeys = getCachedTagTreeKeys(state);
    const allCollapsed =
        allTagKeys.length > 0 && allTagKeys.every((key) => state.collapsedTagKeys.has(key));
    return [
        {
            actionId: "app-docs:tag-toggle-all",
            disabled: allTagKeys.length === 0,
            label: allCollapsed ? "Expand all tags" : "Collapse all tags",
            onSelect: () => actions.toggleCollapseAllTags?.(),
            shortLabel: allCollapsed ? "Expand all" : "Collapse all",
        },
    ];
}
