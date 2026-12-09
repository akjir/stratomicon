// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context-sensitive menu item resolver for the core `app-base` workspace plugin.
 */

import { computeHeadingNumbers } from "./editor_model.js";
import { inlineToDisplayText } from "./inline.js";
import {
    findBlockRulesForEntity,
    formatDirectiveLabel,
    getBlockDirectFields,
    getBlockFieldString,
} from "./nom_ast_helpers.js";
import { isRawModeLocked } from "./raw_editor.js";
import { collectFolderPaths, getPaneTabs, parentFolderPath } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

const NON_TEXT_INPUT_TYPES = new Set([
    "button",
    "checkbox",
    "file",
    "radio",
    "reset",
    "submit",
]);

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

    if (!state.workspace.split) {
        items.push({
            label: "Split right",
            onSelect: () => actions.splitPane("left", tabId),
            shortcut: "Ctrl+\\",
        });
        if (paneTabs.length > 1) {
            items.push({
                label: "Move to right pane",
                onSelect: () => actions.moveTabToPane("left", tabId, "right"),
            });
        }
    } else {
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

    if (tab?.entityId) {
        const summary = state.entityLookup.get(tab.entityId) ?? null;
        const relativePath = summary?.relativePath ?? null;
        items.push(
            { type: "separator" },
            {
                label: "Copy interlink",
                onSelect: () => actions.copyInterlink(`[[${tab.entityId}]]`),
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
    } else if (tab?.vaultFilePath) {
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
    return items;
}

/**
 * Resolves context-sensitive menu items for a right-clicked DOM node inside `app-base`.
 * @param {EventTarget | Node | null} targetNode Event target node.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: ViewportPaneId, selectedText?: string, state: AppBaseState }} context Active workspace state and action callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function resolveContextMenuItems(targetNode, context) {
    const startNode = /** @type {Node | null} */ (targetNode);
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
                node.classList?.contains("nom-link") && Boolean(node.dataset?.linkTargetId)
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

    const sidebarFilesElement = findClosestAncestor(
        startNode,
        (node) => node.id === "sidebar-files-pane"
    );
    if (sidebarFilesElement !== null) {
        return buildSidebarEmptyMenuItems(context);
    }

    return buildWorkspaceMenuItems(context);
}

/**
 * Builds context menu items for one building block card in Edit mode.
 * @param {string} blockId Target block ID.
 * @param {{ actions: AppBaseContextMenuActions, pane: AppBasePaneRuntime, paneId: ViewportPaneId, selectedText?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildBlockMenuItems(blockId, context) {
    const { actions, pane, paneId, state } = context;
    const selectedText = typeof context.selectedText === "string" ? context.selectedText : "";
    const activeEntity = pane.draftFile?.entity ?? pane.activeDetail?.file.entity ?? null;
    if (activeEntity === null) {
        return buildWorkspaceMenuItems(context);
    }
    const blockIndex = activeEntity.blocks.findIndex((block) => block.id === blockId);
    if (blockIndex === -1) {
        return buildWorkspaceMenuItems(context);
    }

    const totalBlocks = activeEntity.blocks.length;
    const quickAddDirective = resolveQuickAddBlockDirective(state.activeSchema, activeEntity.directive);
    /** @type {Array<ContextMenuItem>} */
    const items = [];
    if (selectedText.length > 0) {
        items.push(
            {
                label: "Copy",
                onSelect: () => actions.copyText(selectedText, "selection"),
                shortcut: "Ctrl+C",
            },
            { type: "separator" }
        );
    }
    items.push(
        {
            label: "Edit block",
            onSelect: () => actions.startInlineBlock(blockId, paneId),
        },
        {
            label: "Copy block link",
            onSelect: () => actions.copyInterlink(`[[${activeEntity.id}:${blockId}]]`),
        },
        { type: "separator" },
        {
            disabled: blockIndex === 0,
            label: "Move up",
            onSelect: () => actions.moveBlock(blockIndex, -1, paneId),
        },
        {
            disabled: blockIndex === totalBlocks - 1,
            label: "Move down",
            onSelect: () => actions.moveBlock(blockIndex, 1, paneId),
        },
        {
            label: "Duplicate block",
            onSelect: () => actions.duplicateBlock(blockIndex, paneId),
        }
    );
    if (quickAddDirective !== null) {
        items.push({
            label: `Add ${formatDirectiveLabel(quickAddDirective).toLowerCase()} below`,
            onSelect: () => actions.addBlock(quickAddDirective, blockIndex, paneId),
        });
    }
    items.push(
        { type: "separator" },
        {
            danger: true,
            label: "Remove block",
            onSelect: () => actions.removeBlock(blockIndex, paneId),
        }
    );
    return items;
}

/**
 * Builds context menu items for a `.nom` entity entry in the left panel tree or search list.
 * @param {string} entityId Target entity ID.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildFileMenuItems(entityId, context) {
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
function buildFolderMenuItems(folderPath, context) {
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
 * Builds inline formatting and selection context menu items for text inputs and textareas.
 * Read-only fields omit formatting controls and expose only copy and select-all actions.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target text field.
 * @param {{ actions: AppBaseContextMenuActions, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: ViewportPaneId, selectedText?: string, state?: AppBaseState }} context Action callbacks and selection text.
 * @returns {Array<ContextMenuItem>}
 */
function buildInputMenuItems(inputElement, context) {
    const { actions } = context;
    const selectedText = typeof context.selectedText === "string" ? context.selectedText : "";
    const selectAllItem = {
        label: "Select all",
        onSelect: () => {
            if (typeof inputElement.focus === "function") {
                inputElement.focus();
            }
            if (
                typeof inputElement.setSelectionRange === "function" &&
                typeof inputElement.value === "string"
            ) {
                inputElement.setSelectionRange(0, inputElement.value.length);
            }
        },
    };
    if (
        inputElement.classList?.contains("raw-nom-editor") ||
        inputElement.id === "raw-nom-editor"
    ) {
        return buildRawEditorMenuItems(inputElement, selectAllItem, selectedText, context);
    }
    if (isReadOnlyInput(inputElement)) {
        return [
            {
                disabled: selectedText.length === 0,
                label: "Copy",
                onSelect: () => actions.copyText(selectedText, "selection"),
                shortcut: "Ctrl+C",
            },
            selectAllItem,
        ];
    }
    if (isPlainUnformattedInput(inputElement)) {
        return selectedText.length > 0
            ? [
                  {
                      label: "Copy",
                      onSelect: () => actions.copyText(selectedText, "selection"),
                      shortcut: "Ctrl+C",
                  },
                  selectAllItem,
              ]
            : [selectAllItem];
    }
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            label: "Bold",
            onSelect: () => actions.applyInlineFormat(inputElement, "bold"),
            shortcut: "Ctrl+B",
        },
        {
            label: "Italic",
            onSelect: () => actions.applyInlineFormat(inputElement, "italic"),
            shortcut: "Ctrl+I",
        },
        {
            label: "Inline code",
            onSelect: () => actions.applyInlineFormat(inputElement, "code"),
            shortcut: "Ctrl+E",
        },
        {
            label: "Insert interlink",
            onSelect: () => actions.applyInlineFormat(inputElement, "link"),
            shortcut: "Ctrl+L",
        },
        { type: "separator" },
    ];
    if (selectedText.length > 0) {
        items.push({
            label: "Copy",
            onSelect: () => actions.copyText(selectedText, "selection"),
            shortcut: "Ctrl+C",
        });
    }
    items.push(selectAllItem);
    return items;
}

/**
 * Builds Raw `.nom` editor context menu items for read-only and manual-save Raw Edit modes.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Raw `.nom` textarea element.
 * @param {ContextMenuItem} selectAllItem Reusable select-all menu item.
 * @param {string} selectedText Currently selected text inside the editor.
 * @param {{ actions: AppBaseContextMenuActions, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: ViewportPaneId }} context Workspace context.
 * @returns {Array<ContextMenuItem>}
 */
function buildRawEditorMenuItems(inputElement, selectAllItem, selectedText, context) {
    const { actions, pane, paneId } = context;
    const hasDiagnostic = Boolean(pane?.activeNomDiagnostic);
    if (isReadOnlyInput(inputElement)) {
        /** @type {Array<ContextMenuItem>} */
        const readOnlyItems = [
            {
                disabled: selectedText.length === 0,
                label: "Copy",
                onSelect: () => actions.copyText(selectedText, "selection"),
                shortcut: "Ctrl+C",
            },
            selectAllItem,
        ];
        if (hasDiagnostic) {
            readOnlyItems.push(
                { type: "separator" },
                {
                    label: "Go to error",
                    onSelect: () => actions.jumpToRawError(paneId),
                }
            );
        }
        return readOnlyItems;
    }

    const isDirty = Boolean(context.isRawDirty);
    /** @type {Array<ContextMenuItem>} */
    const editItems = [
        {
            disabled: !isDirty,
            label: "Save",
            onSelect: () => actions.saveRawEntity(paneId),
            shortcut: "Ctrl+S",
        },
        {
            label: "Format .nom",
            onSelect: () => actions.formatRawSource(paneId),
            shortcut: "Shift+Alt+F",
        },
        {
            disabled: !isDirty,
            label: "Revert changes",
            onSelect: () => actions.revertRawEntity(paneId),
        },
    ];
    if (hasDiagnostic) {
        editItems.push({
            label: "Go to error",
            onSelect: () => actions.jumpToRawError(paneId),
        });
    }
    editItems.push({ type: "separator" });
    if (selectedText.length > 0) {
        editItems.push({
            label: "Copy",
            onSelect: () => actions.copyText(selectedText, "selection"),
            shortcut: "Ctrl+C",
        });
    }
    editItems.push(
        selectAllItem,
        { type: "separator" },
        {
            label: "Editor settings",
            onSelect: () => actions.openEditorSettings(),
        }
    );
    return editItems;
}

/**
 * Builds read-only copy and navigation context menu items for a building block in Display mode.
 * @param {string} blockId Target block ID.
 * @param {HTMLElement | null} linkElement Clicked `.nom-link` ancestor, if any.
 * @param {{ actions: AppBaseContextMenuActions, pane: AppBasePaneRuntime, paneId: ViewportPaneId, selectedText?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildReadOnlyBlockMenuItems(blockId, linkElement, context) {
    const { actions, pane, paneId, state } = context;
    const selectedText = typeof context.selectedText === "string" ? context.selectedText : "";
    const activeEntity = pane.activeDetail?.file.entity ?? pane.draftFile?.entity ?? null;
    if (activeEntity === null) {
        return buildWorkspaceMenuItems(context);
    }
    const block = activeEntity.blocks.find((candidate) => candidate.id === blockId) ?? null;
    if (block === null) {
        return buildWorkspaceMenuItems(context);
    }

    const headingNumbers = computeHeadingNumbers(activeEntity.blocks);
    const blockDisplayText = formatBlockDisplayText(
        block,
        state.entityLookup,
        headingNumbers.get(block.id) ?? null
    );
    /** @type {Array<ContextMenuItem>} */
    const items = [];
    if (selectedText.length > 0) {
        items.push({
            label: "Copy",
            onSelect: () => actions.copyText(selectedText, "selection"),
            shortcut: "Ctrl+C",
        });
    }
    if (linkElement !== null) {
        const linkDisplayText = linkElement.textContent ?? "";
        const targetId = linkElement.dataset.linkTargetId ?? "";
        const targetBlockId = linkElement.dataset.linkBlockId ?? null;
        if (linkDisplayText.length > 0) {
            items.push({
                label: "Copy link text",
                onSelect: () => actions.copyText(linkDisplayText, "link text"),
            });
        }
        if (targetId.length > 0) {
            items.push({
                label: "Open link",
                onSelect: () => actions.navigateLink(targetId, targetBlockId, paneId),
            });
        }
    }
    if (blockDisplayText.length > 0) {
        const isCodeBlock = block.directive === "code";
        items.push({
            label: isCodeBlock ? "Copy code" : "Copy text",
            onSelect: () => actions.copyText(blockDisplayText, isCodeBlock ? "code" : "text"),
        });
    }
    items.push(
        { type: "separator" },
        {
            label: "Switch to Edit mode",
            onSelect: () => actions.setEditMode(true, paneId),
        },
        {
            checked: pane.rawMode,
            disabled: isRawModeLocked(pane),
            label: "Raw .nom view",
            onSelect: () => actions.setRawMode(!pane.rawMode, paneId),
        }
    );
    return items;
}

/**
 * Builds context menu items for empty space in the left panel file explorer.
 * @param {{ actions: AppBaseContextMenuActions, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildSidebarEmptyMenuItems(context) {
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
 * Builds context menu items for a non-`.nom` vault file entry in the left panel tree.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ actions: AppBaseContextMenuActions, canRevealInExplorer?: boolean, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildVaultFileMenuItems(relativePath, context) {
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
 * Builds general workspace context menu items for clicks outside specific items.
 * @param {{ actions: AppBaseContextMenuActions, pane: AppBasePaneRuntime, paneId: ViewportPaneId, selectedText?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
function buildWorkspaceMenuItems(context) {
    const { actions, pane, paneId } = context;
    const selectedText = typeof context.selectedText === "string" ? context.selectedText : "";
    /** @type {Array<ContextMenuItem>} */
    const items = [];
    if (selectedText.length > 0) {
        items.push(
            {
                label: "Copy",
                onSelect: () => actions.copyText(selectedText, "selection"),
                shortcut: "Ctrl+C",
            },
            { type: "separator" }
        );
    }
    items.push(
        { label: "New empty file", onSelect: () => actions.createEmptyFile("") },
        { label: "New folder", onSelect: () => actions.openFolderDrawer("") },
        { label: "New tab", onSelect: () => actions.newTab(paneId), shortcut: "Ctrl+T" },
        { label: "Go to file", onSelect: () => actions.openQuickSwitcher(), shortcut: "Ctrl+O" }
    );
    const hasNomFile = pane.activeDetail !== null || pane.activeInvalidNom !== null;
    if (hasNomFile) {
        const rawLocked = isRawModeLocked(pane);
        items.push({ type: "separator" });
        if (pane.activeDetail !== null && pane.editMode && !pane.rawMode) {
            const quickAddDirective = resolveQuickAddBlockDirective(
                context.state.activeSchema,
                pane.activeDetail.file.entity.directive
            );
            if (quickAddDirective !== null) {
                items.push({
                    label: `Add ${formatDirectiveLabel(quickAddDirective).toLowerCase()}`,
                    onSelect: () => actions.addBlock(quickAddDirective, null, paneId),
                });
            }
        }
        items.push(
            {
                checked: !pane.editMode,
                disabled: !pane.editMode,
                label: "Display mode",
                onSelect: () => actions.setEditMode(false, paneId),
            },
            {
                checked: pane.editMode,
                disabled: pane.editMode,
                label: "Edit mode",
                onSelect: () => actions.setEditMode(true, paneId),
            },
            {
                checked: pane.rawMode || rawLocked,
                disabled: rawLocked,
                label: "Raw .nom view",
                onSelect: () => actions.setRawMode(!pane.rawMode, paneId),
            }
        );
    }
    items.push(
        { type: "separator" },
        { label: "Switch color theme", onSelect: () => actions.toggleColorTheme() }
    );
    return items;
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

/**
 * Formats one building block into plain display text where interlinks use their rendered display text.
 * @param {NomBlock} block Building block AST node.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @param {string | null} headingNumber Precomputed hierarchical heading number or `null`.
 * @returns {string}
 */
function formatBlockDisplayText(block, entityLookup, headingNumber) {
    if (block.directive === "code") {
        return getBlockFieldString(block, "body", "");
    }
    if (block.directive === "text") {
        return inlineToDisplayText(getBlockFieldString(block, "body", ""), entityLookup);
    }
    if (block.directive === "heading") {
        const text = inlineToDisplayText(getBlockFieldString(block, "text", ""), entityLookup);
        return headingNumber ? `${headingNumber} ${text}`.trim() : text;
    }
    if (block.directive === "callout") {
        return [
            inlineToDisplayText(getBlockFieldString(block, "heading", ""), entityLookup),
            inlineToDisplayText(getBlockFieldString(block, "body", ""), entityLookup),
        ]
            .filter((part) => part.length > 0)
            .join("\n");
    }
    if (block.directive === "checklist") {
        return getBlockDirectFields(block)
            .filter((field) => field.name === "item")
            .map((field) => inlineToDisplayText(field.arguments[1]?.value ?? "", entityLookup))
            .filter((line) => line.length > 0)
            .join("\n");
    }
    if (block.directive === "properties") {
        return getBlockDirectFields(block)
            .map(
                (field) =>
                    `${field.name}: ${inlineToDisplayText(field.arguments[0]?.value ?? "", entityLookup)}`
            )
            .join("\n");
    }
    return getBlockDirectFields(block)
        .map((field) => {
            const argsText = inlineToDisplayText(
                field.arguments.map((arg) => arg.value).join(" "),
                entityLookup
            );
            return argsText.length > 0 ? `${field.name} ${argsText}` : field.name;
        })
        .join("\n");
}

/**
 * Returns true when `inputElement` edits plain unformatted text (filename, relative vault path,
 * or verbatim code block fields) rather than inline-formatted `.nom` prose.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target input element.
 * @returns {boolean}
 */
function isPlainUnformattedInput(inputElement) {
    if (
        inputElement.dataset?.nomPlainInput === "true" ||
        inputElement.getAttribute?.("data-nom-plain-input") === "true" ||
        inputElement.classList?.contains("code-body-area") ||
        inputElement.classList?.contains("code-language-input") ||
        inputElement.classList?.contains("inline-title-input") ||
        inputElement.classList?.contains("tree-rename-input") ||
        inputElement.classList?.contains("move-path-input")
    ) {
        return true;
    }
    const id = inputElement.id ?? "";
    return (
        id === "create-title-input" ||
        id === "create-path-input" ||
        id === "create-folder-input" ||
        id === "move-path-input"
    );
}

/**
 * Returns true when `inputElement` is currently in read-only mode.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target input element.
 * @returns {boolean}
 */
function isReadOnlyInput(inputElement) {
    return (
        Boolean(inputElement.readOnly) ||
        inputElement.getAttribute?.("readonly") !== null
    );
}

/**
 * Returns true when `node` is a text-capable `<input>` or `<textarea>` rather than a checkbox or button input.
 * @param {HTMLElement} node Candidate DOM element.
 * @returns {boolean}
 */
function isTextInputElement(node) {
    if (node.tagName === "TEXTAREA") {
        return true;
    }
    if (node.tagName !== "INPUT") {
        return false;
    }
    const inputType = String(
        node.getAttribute?.("type") ?? /** @type {HTMLInputElement} */ (node).type ?? "text"
    ).toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
}

/**
 * Selects the default quick-add block directive allowed by `activeSchema` for `entityDirective`.
 * @param {ActiveSchema | null | undefined} activeSchema Active compiled ruleset schema.
 * @param {string} entityDirective Active root entity directive.
 * @returns {string | null}
 */
function resolveQuickAddBlockDirective(activeSchema, entityDirective) {
    const allowedRules = findBlockRulesForEntity(activeSchema, entityDirective);
    if (allowedRules.length === 0) {
        return null;
    }
    if (allowedRules.some((rule) => rule.directive === "heading")) {
        return "heading";
    }
    return allowedRules[0].directive;
}
