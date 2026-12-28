// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context-sensitive menu item dispatcher for the core `app-base` workspace plugin.
 */

import {
    buildBlockMenuItems,
    buildInputMenuItems,
    buildReadOnlyBlockMenuItems,
    buildWorkspaceMenuItems,
    isTextInputElement,
} from "./context_menu_editor.js";
import {
    buildBookmarkGroupMenuItems,
    buildBookmarkItemMenuItems,
    buildBookmarksEmptyMenuItems,
    buildFileMenuItems,
    buildFolderMenuItems,
    buildSidebarEmptyMenuItems,
    buildTagNodeMenuItems,
    buildTagsEmptyMenuItems,
    buildVaultFileMenuItems,
} from "./context_menu_tree.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

/**
 * Resolves context-sensitive menu items for a right-clicked DOM node inside `app-base`.
 * @param {EventTarget | Node | null} targetNode Event target node.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, clipboardInfo?: Readonly<ClipboardInfo> | null, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: string, selectedText?: string, state: AppBaseState }} context Active workspace state and action callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function resolveContextMenuItems(targetNode, context) {
    const startNode = /** @type {Node | null} */ (targetNode);
    const bookmarkItemElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.bookmarkTarget && node.dataset?.bookmarkKind)
    );
    if (bookmarkItemElement !== null) {
        return buildBookmarkItemMenuItems(
            /** @type {"entity" | "file" | "folder"} */ (bookmarkItemElement.dataset.bookmarkKind),
            bookmarkItemElement.dataset.bookmarkTarget,
            context
        );
    }

    const bookmarkGroupElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.bookmarkGroupPath)
    );
    if (bookmarkGroupElement !== null) {
        return buildBookmarkGroupMenuItems(bookmarkGroupElement.dataset.bookmarkGroupPath, context);
    }

    const tagElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.tagPath && node.dataset?.tagKey)
    );
    if (tagElement !== null) {
        return buildTagNodeMenuItems(tagElement.dataset.tagKey, tagElement.dataset.tagPath, context);
    }

    const fileElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.entityId)
    );
    if (fileElement !== null) {
        return buildFileMenuItems(fileElement.dataset.entityId, context);
    }

    const vaultFileElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.vaultFilePath)
    );
    if (vaultFileElement !== null) {
        return buildVaultFileMenuItems(vaultFileElement.dataset.vaultFilePath, context);
    }

    const folderElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.folderPath)
    );
    if (folderElement !== null) {
        return buildFolderMenuItems(folderElement.dataset.folderPath, context);
    }

    const inputElement = findClosestAncestor(startNode, isTextInputElement);
    if (inputElement !== null) {
        return buildInputMenuItems(
            /** @type {HTMLInputElement | HTMLTextAreaElement} */ (inputElement),
            context
        );
    }

    const blockElement = findClosestAncestor(
        startNode,
        (node) => node.classList?.contains("block-card") && Boolean(node.dataset?.blockId)
    );
    if (blockElement !== null) {
        const linkElement = findClosestAncestor(
            startNode,
            (node) =>
                (node.classList?.contains("nom-link") && Boolean(node.dataset?.linkTargetId)) ||
                (node.classList?.contains("nom-external-link") &&
                    Boolean(node.dataset?.externalLinkTarget))
        );
        if (!context.pane.editMode) {
            return buildReadOnlyBlockMenuItems(
                blockElement.dataset.blockId,
                linkElement,
                context
            );
        }
        return buildBlockMenuItems(blockElement.dataset.blockId, context);
    }

    const sidebarBookmarksElement = findClosestAncestor(
        startNode,
        (node) => node.dataset?.appBaseDrawer === "bookmarks"
    );
    if (sidebarBookmarksElement !== null) {
        return buildBookmarksEmptyMenuItems(context);
    }

    const sidebarTagsElement = findClosestAncestor(
        startNode,
        (node) => node.dataset?.appBaseDrawer === "tags"
    );
    if (sidebarTagsElement !== null) {
        return buildTagsEmptyMenuItems(context);
    }

    const sidebarFilesElement = findClosestAncestor(
        startNode,
        (node) => node.dataset?.appBaseDrawer === "files"
    );
    if (sidebarFilesElement !== null) {
        return buildSidebarEmptyMenuItems(context);
    }

    return buildWorkspaceMenuItems(context);
}

/**
 * Walks upward from `startNode` through `parentNode` links to find the nearest matching element.
 * @param {Node | null} startNode Starting DOM node.
 * @param {(node: HTMLElement) => boolean} predicate Element matcher predicate.
 * @returns {HTMLElement | null}
 */
function findClosestAncestor(startNode, predicate) {
    let current = startNode;
    while (current !== null && current !== undefined) {
        if (current.nodeType === 1) {
            const element = /** @type {HTMLElement} */ (current);
            if (predicate(element)) {
                return element;
            }
        }
        current = current.parentNode ?? null;
    }
    return null;
}
