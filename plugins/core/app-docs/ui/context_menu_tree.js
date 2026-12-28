// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context menu builders for file explorer rows, non-`.nom` vault files, folders, bookmarks, tags,
 * and empty drawer space.
 */

import { collectBookmarkGroupPaths, findBookmarkItem } from "./bookmarks_model.js";
import { buildHierarchicalTagTree, collectTagTreeKeys } from "./tags_model.js";
import { collectFolderPaths, parentFolderPath } from "./workspace_model.js";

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
        { label: "Open", onSelect: () => actions.openEntity(entityId, paneId) },
        {
            label: "Open in new window",
            onSelect: () => actions.openEntityInNewWindow(entityId, "auto", paneId),
        },
        {
            label: "Open to the right",
            onSelect: () => actions.openEntityInNewWindow(entityId, "right", paneId),
        },
    ];
    if (isTemplate && typeof actions.createFromTemplateById === "function") {
        items.push({
            label: "Create from template...",
            onSelect: () => actions.createFromTemplateById?.(entityId, paneId),
        });
    }
    items.push(
        { type: "separator" },
        {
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
        }
    );
    if (isBookmarked) {
        items.push({
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.("entity", entityId),
        });
    }
    items.push(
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
            label: "Cut",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.cutVaultEntry?.({ entityId, isFolder: false, relativePath }, paneId);
                }
            },
            shortcut: "Ctrl+X",
        },
        {
            disabled: relativePath === null,
            label: "Copy",
            onSelect: () => {
                if (relativePath !== null) {
                    actions.copyVaultEntry?.({ entityId, isFolder: false, relativePath }, paneId);
                }
            },
            shortcut: "Ctrl+C",
        },
        {
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.(folderPath, paneId),
            shortcut: "Ctrl+V",
        },
        { label: "Copy interlink", onSelect: () => actions.copyInterlink(`[[${entityId}]]`) }
    );
    if (!isTemplate && typeof actions.saveAsTemplate === "function") {
        items.push({
            label: "Save as template...",
            onSelect: () => actions.saveAsTemplate?.(entityId, paneId),
        });
    }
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
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildFolderMenuItems(folderPath, context) {
    const { actions, clipboardInfo = null, paneId, state } = context;
    const isCollapsed = state.collapsedFolders.has(folderPath);
    const allFolderPaths = collectFolderPaths(state.fileTree);
    const allCollapsed =
        allFolderPaths.length > 0 &&
        allFolderPaths.every((path) => state.collapsedFolders.has(path));
    const isBookmarked = findBookmarkItem(state.bookmarks, "folder", folderPath) !== null;
    /** @type {Array<ContextMenuItem>} */
    const items = [
        { label: "New empty file", onSelect: () => actions.createEmptyFile(folderPath, paneId) },
        {
            label: "New plain text file",
            onSelect: () => actions.createPlainTextFile?.(folderPath, paneId),
        },
        {
            label: "New entity or from template",
            onSelect: () => actions.openCreateDrawer("entity:document", folderPath, paneId),
        },
        {
            label: "New from template...",
            onSelect: () => actions.newFromTemplate?.(folderPath, paneId),
        },
        { label: "New subfolder", onSelect: () => actions.openFolderDrawer(folderPath, paneId) },
        { type: "separator" },
        {
            label: isBookmarked ? "Edit folder bookmark..." : "Add folder to bookmarks...",
            onSelect: () =>
                actions.bookmarkTarget?.(
                    { defaultTitle: folderPath, kind: "folder", target: folderPath },
                    paneId
                ),
        },
    ];
    if (isBookmarked) {
        items.push({
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.("folder", folderPath),
        });
    }
    items.push(
        { type: "separator" },
        {
            label: "Cut",
            onSelect: () =>
                actions.cutVaultEntry?.({ isFolder: true, relativePath: folderPath }, paneId),
            shortcut: "Ctrl+X",
        },
        {
            label: "Copy",
            onSelect: () =>
                actions.copyVaultEntry?.({ isFolder: true, relativePath: folderPath }, paneId),
            shortcut: "Ctrl+C",
        },
        {
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.(folderPath, paneId),
            shortcut: "Ctrl+V",
        },
        { type: "separator" },
        { label: "Rename", onSelect: () => actions.startInlineFolderRename(folderPath, paneId) },
        { label: "Move folder...", onSelect: () => actions.moveFolder?.(folderPath, paneId) },
        { type: "separator" },
        {
            label: isCollapsed ? "Expand folder" : "Collapse folder",
            onSelect: () => actions.toggleFolder(folderPath),
        },
        {
            disabled: allFolderPaths.length === 0,
            label: allCollapsed ? "Expand all folders" : "Collapse all folders",
            onSelect: () => actions.toggleCollapseAllFolders(),
        },
        { type: "separator" },
        {
            danger: true,
            label: "Delete folder",
            onSelect: () => actions.deleteFolder?.(folderPath, paneId),
        }
    );
    return items;
}

/**
 * Builds context menu items for empty space in the left drawer file explorer.
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, paneId?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildSidebarEmptyMenuItems(context) {
    const { actions, clipboardInfo = null, paneId, state } = context;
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
        {
            label: "New from template...",
            onSelect: () => actions.newFromTemplate?.("", paneId),
        },
        { type: "separator" },
        {
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.("", paneId),
            shortcut: "Ctrl+V",
        },
        { type: "separator" },
        {
            disabled: allFolderPaths.length === 0,
            label: allCollapsed ? "Expand all folders" : "Collapse all folders",
            onSelect: () => actions.toggleCollapseAllFolders(),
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
            label: isBookmarked ? "Edit bookmark..." : "Add to bookmarks...",
            onSelect: () =>
                actions.bookmarkTarget?.(
                    { defaultTitle: relativePath, kind: "file", target: relativePath },
                    paneId
                ),
        },
    ];
    if (isBookmarked) {
        items.push({
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.("file", relativePath),
        });
    }
    items.push(
        { type: "separator" },
        {
            label: "Rename",
            onSelect: () => actions.startInlineFileRename(relativePath, paneId),
        },
        {
            label: "Cut",
            onSelect: () => actions.cutVaultEntry?.({ isFolder: false, relativePath }, paneId),
            shortcut: "Ctrl+X",
        },
        {
            label: "Copy",
            onSelect: () => actions.copyVaultEntry?.({ isFolder: false, relativePath }, paneId),
            shortcut: "Ctrl+C",
        },
        {
            disabled: !canPasteIntoFilesTree(clipboardInfo),
            label: "Paste",
            onSelect: () => actions.pasteIntoFolder?.(folderPath, paneId),
            shortcut: "Ctrl+V",
        }
    );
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
            label: "New subgroup...",
            onSelect: () => actions.createBookmarkGroup?.(groupPath, paneId),
        },
        {
            label: "Rename group...",
            onSelect: () => actions.renameBookmarkGroup?.(groupPath, paneId),
        },
        { type: "separator" },
        {
            label: isCollapsed ? "Expand group" : "Collapse group",
            onSelect: () => actions.toggleBookmarkGroup?.(groupPath),
        },
        {
            disabled: allGroups.length === 0,
            label: allCollapsed ? "Expand all groups" : "Collapse all groups",
            onSelect: () => actions.toggleCollapseAllBookmarkGroups?.(),
        },
        { type: "separator" },
        {
            danger: true,
            label: "Delete group...",
            onSelect: () => actions.deleteBookmarkGroup?.(groupPath, paneId),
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
            label: "Reveal in Files",
            onSelect: () => actions.revealFolderInFiles?.(target, paneId),
        });
    } else {
        items.push(
            {
                label: "Open",
                onSelect: () => actions.openBookmarkTarget?.({ kind, target }, false, paneId),
            },
            {
                label: "Open in new window",
                onSelect: () => actions.openBookmarkTarget?.({ kind, target }, true, paneId),
            }
        );
    }
    items.push(
        { type: "separator" },
        {
            label: "Edit bookmark...",
            onSelect: () => actions.bookmarkTarget?.({ kind, target }, paneId),
        },
        {
            danger: true,
            label: "Remove from bookmarks",
            onSelect: () => actions.removeBookmark?.(kind, target),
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
            label: "Bookmark active file...",
            onSelect: () => actions.bookmarkActiveView?.(paneId),
        },
        {
            label: "New bookmark group...",
            onSelect: () => actions.createBookmarkGroup?.("", paneId),
        },
        { type: "separator" },
        {
            disabled: allGroups.length === 0,
            label: allCollapsed ? "Expand all groups" : "Collapse all groups",
            onSelect: () => actions.toggleCollapseAllBookmarkGroups?.(),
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
    const allTagKeys = collectTagTreeKeys(buildHierarchicalTagTree(state.allEntities));
    const allCollapsed =
        allTagKeys.length > 0 && allTagKeys.every((key) => state.collapsedTagKeys.has(key));
    return [
        {
            label: "Filter in Search",
            onSelect: () => actions.filterTagInSearch?.(tagPath, paneId),
        },
        {
            label: "Copy tag",
            onSelect: () => actions.copyText(`#${tagPath}`, "tag"),
        },
        { type: "separator" },
        {
            label: isCollapsed ? "Expand tag" : "Collapse tag",
            onSelect: () => actions.toggleTagNode?.(tagKey),
        },
        {
            disabled: allTagKeys.length === 0,
            label: allCollapsed ? "Expand all tags" : "Collapse all tags",
            onSelect: () => actions.toggleCollapseAllTags?.(),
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
    const allTagKeys = collectTagTreeKeys(buildHierarchicalTagTree(state.allEntities));
    const allCollapsed =
        allTagKeys.length > 0 && allTagKeys.every((key) => state.collapsedTagKeys.has(key));
    return [
        {
            disabled: allTagKeys.length === 0,
            label: allCollapsed ? "Expand all tags" : "Collapse all tags",
            onSelect: () => actions.toggleCollapseAllTags?.(),
        },
    ];
}
