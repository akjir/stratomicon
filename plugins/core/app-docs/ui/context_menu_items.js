// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context-sensitive menu descriptor and item dispatcher for the Core `app-docs` workspace plugin.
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
    buildMultiSelectionTreeMenuItems,
    buildSidebarEmptyMenuItems,
    buildTagNodeMenuItems,
    buildTagsEmptyMenuItems,
    buildVaultFileMenuItems,
} from "./context_menu_tree.js";
import {
    pruneDescendantTreeSelections,
    resolveSelectedTreeEntries,
} from "./file_tree_selection.js";
import { collectRenderedSelectableKeys } from "./views.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

/**
 * Resolves both the typed Action Registry context descriptor and ordered default menu items for
 * a right-clicked DOM node inside `app-docs`.
 * @param {EventTarget | Node | null} targetNode Event target node.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, clipboardInfo?: Readonly<ClipboardInfo> | null, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: string, selectedText?: string, state: AppBaseState }} context Active workspace state and action callbacks.
 * @returns {{ context: ShellActionContext, items: Array<ContextMenuItem> }}
 */
export function resolveContextMenuDescriptor(targetNode, context) {
    const startNode = /** @type {Node | null} */ (targetNode);
    const windowId = typeof context?.paneId === "string" ? context.paneId : null;
    const bookmarkItemElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.bookmarkTarget && node.dataset?.bookmarkKind)
    );
    if (bookmarkItemElement !== null) {
        const bookmarkKind = /** @type {"entity" | "file" | "folder"} */ (
            bookmarkItemElement.dataset.bookmarkKind
        );
        const target = bookmarkItemElement.dataset.bookmarkTarget ?? "";
        return {
            context: {
                data: { bookmarkKind, target, windowId },
                kind: "bookmark",
                ownerData: { paneId: context.paneId },
            },
            items: buildBookmarkItemMenuItems(bookmarkKind, target, context),
        };
    }

    const bookmarkGroupElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.bookmarkGroupPath)
    );
    if (bookmarkGroupElement !== null) {
        const groupPath = bookmarkGroupElement.dataset.bookmarkGroupPath ?? "";
        return {
            context: {
                data: { groupPath, windowId },
                kind: "bookmark",
                ownerData: { paneId: context.paneId },
            },
            items: buildBookmarkGroupMenuItems(groupPath, context),
        };
    }

    const tagElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.tagPath && node.dataset?.tagKey)
    );
    if (tagElement !== null) {
        const tagKey = tagElement.dataset.tagKey ?? "";
        const tagPath = tagElement.dataset.tagPath ?? "";
        return {
            context: {
                data: { tagKey, tagPath, windowId },
                kind: "tag",
                ownerData: { paneId: context.paneId },
            },
            items: buildTagNodeMenuItems(tagKey, tagPath, context),
        };
    }

    const treeItemElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.getAttribute?.("data-tree-item-key"))
    );
    if (treeItemElement !== null) {
        const treeItemKey = treeItemElement.getAttribute("data-tree-item-key") ?? "";
        const selectedIds = context.pane?.fileTreeSelection?.selectedIds ?? null;
        if (selectedIds !== null && selectedIds.size > 1) {
            if (selectedIds.has(treeItemKey)) {
                const visibleKeys = collectRenderedSelectableKeys(
                    context.pane?.drawers?.files?.documentList
                );
                const selectedEntries = pruneDescendantTreeSelections(
                    resolveSelectedTreeEntries(
                        context.pane.fileTreeSelection,
                        context.state,
                        visibleKeys.length > 0 ? visibleKeys : null
                    )
                );
                if (selectedEntries.length > 1) {
                    return {
                        context: {
                            data: {
                                selectionCount: selectedEntries.length,
                                windowId,
                            },
                            kind: "vault-file",
                            ownerData: { paneId: context.paneId },
                        },
                        items: buildMultiSelectionTreeMenuItems(selectedEntries, context),
                    };
                }
            } else {
                context.actions.clearTreeSelection?.(context.paneId);
            }
        }
    }

    const fileElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.entityId)
    );
    if (fileElement !== null) {
        const entityId = fileElement.dataset.entityId ?? "";
        const summary = context.state?.entityLookup?.get(entityId) ?? null;
        return {
            context: {
                data: {
                    directive: summary?.directive ?? null,
                    entityId,
                    isTemplate: summary?.directive === "template",
                    relativePath: summary?.relativePath ?? null,
                    windowId,
                },
                kind: "nom-entity",
                ownerData: { paneId: context.paneId },
            },
            items: buildFileMenuItems(entityId, context),
        };
    }

    const vaultFileElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.vaultFilePath)
    );
    if (vaultFileElement !== null) {
        const relativePath = vaultFileElement.dataset.vaultFilePath ?? "";
        return {
            context: {
                data: {
                    extension: extractLowerExtension(relativePath),
                    relativePath,
                    windowId,
                },
                kind: "vault-file",
                ownerData: { paneId: context.paneId },
            },
            items: buildVaultFileMenuItems(relativePath, context),
        };
    }

    const folderElement = findClosestAncestor(
        startNode,
        (node) => Boolean(node.dataset?.folderPath)
    );
    if (folderElement !== null) {
        const folderPath = folderElement.dataset.folderPath ?? "";
        return {
            context: {
                data: { folderPath, windowId },
                kind: "vault-folder",
                ownerData: { paneId: context.paneId },
            },
            items: buildFolderMenuItems(folderPath, context),
        };
    }

    const inputElement = findClosestAncestor(startNode, isTextInputElement);
    if (inputElement !== null) {
        const textInput = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (inputElement);
        const isRawEditor = Boolean(
            textInput.classList?.contains("raw-nom-editor") || textInput.id === "raw-nom-editor"
        );
        const isReadOnly =
            Boolean(textInput.readOnly) || textInput.getAttribute?.("readonly") !== null;
        return {
            context: {
                data: {
                    editable: !isReadOnly,
                    rawEditor: isRawEditor,
                    readOnly: isReadOnly,
                    selectedText: typeof context.selectedText === "string" ? context.selectedText : "",
                    windowId,
                },
                kind: "text-input",
                ownerData: { inputElement: textInput, paneId: context.paneId },
            },
            items: buildInputMenuItems(textInput, context),
        };
    }

    const blockElement = findClosestAncestor(
        startNode,
        (node) => node.classList?.contains("block-card") && Boolean(node.dataset?.blockId)
    );
    if (blockElement !== null) {
        const blockId = blockElement.dataset.blockId ?? "";
        const linkElement = findClosestAncestor(
            startNode,
            (node) =>
                (node.classList?.contains("nom-link") && Boolean(node.dataset?.linkTargetId)) ||
                (node.classList?.contains("nom-external-link") &&
                    Boolean(node.dataset?.externalLinkTarget))
        );
        const activeEntity =
            context.pane?.draftFile?.entity ?? context.pane?.activeDetail?.file.entity ?? null;
        const blockIndex = activeEntity
            ? activeEntity.blocks.findIndex((block) => block.id === blockId)
            : -1;
        const targetBlock = blockIndex >= 0 && activeEntity ? activeEntity.blocks[blockIndex] : null;
        const items = context.pane?.editMode
            ? buildBlockMenuItems(blockId, context)
            : buildReadOnlyBlockMenuItems(blockId, linkElement, context);
        return {
            context: {
                data: {
                    blockCount: activeEntity?.blocks?.length ?? 0,
                    blockDirective: targetBlock?.directive ?? null,
                    blockId,
                    blockIndex,
                    editMode: Boolean(context.pane?.editMode),
                    entityId: activeEntity?.id ?? null,
                    rawMode: Boolean(context.pane?.rawMode),
                    selectedText: typeof context.selectedText === "string" ? context.selectedText : "",
                    windowId,
                },
                kind: "nom-block",
                ownerData: { paneId: context.paneId },
            },
            items,
        };
    }

    const sidebarBookmarksElement = findClosestAncestor(
        startNode,
        (node) => node.dataset?.appBaseDrawer === "bookmarks"
    );
    if (sidebarBookmarksElement !== null) {
        return {
            context: {
                data: { surface: "bookmarks-empty", windowId },
                kind: "workspace-surface",
                ownerData: { paneId: context.paneId },
            },
            items: buildBookmarksEmptyMenuItems(context),
        };
    }

    const sidebarTagsElement = findClosestAncestor(
        startNode,
        (node) => node.dataset?.appBaseDrawer === "tags"
    );
    if (sidebarTagsElement !== null) {
        return {
            context: {
                data: { surface: "tags-empty", windowId },
                kind: "workspace-surface",
                ownerData: { paneId: context.paneId },
            },
            items: buildTagsEmptyMenuItems(context),
        };
    }

    const sidebarFilesElement = findClosestAncestor(
        startNode,
        (node) => node.dataset?.appBaseDrawer === "files"
    );
    if (sidebarFilesElement !== null) {
        return {
            context: {
                data: { surface: "files-empty", windowId },
                kind: "workspace-surface",
                ownerData: { paneId: context.paneId },
            },
            items: buildSidebarEmptyMenuItems(context),
        };
    }

    return {
        context: {
            data: {
                editMode: Boolean(context.pane?.editMode),
                rawMode: Boolean(context.pane?.rawMode),
                surface: "workspace",
                windowId,
            },
            kind: "workspace-surface",
            ownerData: { paneId: context.paneId },
        },
        items: buildWorkspaceMenuItems(context),
    };
}

/**
 * Resolves context-sensitive menu items for a right-clicked DOM node inside `app-docs`.
 * @param {EventTarget | Node | null} targetNode Event target node.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, clipboardInfo?: Readonly<ClipboardInfo> | null, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: string, selectedText?: string, state: AppBaseState }} context Active workspace state and action callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function resolveContextMenuItems(targetNode, context) {
    return resolveContextMenuDescriptor(targetNode, context).items;
}

function extractLowerExtension(relativePath) {
    const fileName = relativePath.split("/").pop() ?? "";
    const dotIndex = fileName.lastIndexOf(".");
    return dotIndex > 0 ? fileName.slice(dotIndex + 1).toLowerCase() : "";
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
