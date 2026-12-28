// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Context menu builders for building blocks, text inputs, raw `.nom` editors, and general workspace surfaces.
 */

import { computeHeadingNumbers } from "./editor_model.js";
import { inlineToDisplayText } from "./inline.js";
import { formatListBlockDisplayText } from "./list_block_component.js";
import {
    findBlockRule,
    findBlockRulesForEntityNode,
    formatDirectiveLabel,
    getBlockDirectFields,
    getBlockFieldString,
} from "./nom_ast_helpers.js";
import { isRawModeLocked } from "./raw_editor.js";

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
 * Builds context menu items for one building block card in Edit mode.
 * @param {string} blockId Target block ID.
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, pane: AppBasePaneRuntime, paneId: string, selectedText?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildBlockMenuItems(blockId, context) {
    const { actions, clipboardInfo = null, pane, paneId, state } = context;
    const selectedText = typeof context.selectedText === "string" ? context.selectedText : "";
    const activeEntity = pane.draftFile?.entity ?? pane.activeDetail?.file.entity ?? null;
    if (activeEntity === null) {
        return buildWorkspaceMenuItems(context);
    }
    const blockIndex = activeEntity.blocks.findIndex((block) => block.id === blockId);
    if (blockIndex === -1) {
        return buildWorkspaceMenuItems(context);
    }

    const targetBlock = activeEntity.blocks[blockIndex];
    const isBlockSupported =
        findBlockRule(state.activeSchema, activeEntity.directive, targetBlock.directive) !== null;
    const totalBlocks = activeEntity.blocks.length;
    const quickAddDirective = resolveQuickAddBlockDirective(state.activeSchema, activeEntity);
    const hasBlockClipboard = Boolean(
        clipboardInfo?.hasContent &&
            Array.isArray(clipboardInfo.types) &&
            clipboardInfo.types.includes("stratomicon/nom-blocks")
    );
    const pasteAsItems =
        typeof actions.resolvePasteAsItems === "function"
            ? actions.resolvePasteAsItems({
                  insertIndex: blockIndex + 1,
                  paneId,
                  surface: "nom-editor",
              })
            : [];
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
    if (isBlockSupported) {
        items.push({
            label: "Edit block",
            onSelect: () => actions.startInlineBlock(blockId, paneId),
        });
    }
    items.push(
        {
            label: "Copy block link",
            onSelect: () => actions.copyInterlink(`[[${activeEntity.id}:${blockId}]]`),
        },
        { type: "separator" },
        {
            label: "Cut block",
            onSelect: () => actions.cutBlock?.(blockIndex, paneId),
            shortcut: "Ctrl+X",
        },
        {
            label: "Copy block",
            onSelect: () => actions.copyBlock?.(blockIndex, paneId),
            shortcut: "Ctrl+C",
        }
    );
    if (hasBlockClipboard) {
        items.push(
            {
                label: "Paste block above",
                onSelect: () => actions.pasteBlock?.(blockIndex, paneId),
            },
            {
                label: "Paste block below",
                onSelect: () => actions.pasteBlock?.(blockIndex + 1, paneId),
                shortcut: "Ctrl+V",
            }
        );
    }
    if (pasteAsItems.length > 0) {
        items.push({
            children: pasteAsItems,
            label: "Paste as",
        });
    }
    items.push(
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
        }
    );
    if (quickAddDirective !== null) {
        if (typeof actions.openBlockInsertPicker === "function") {
            items.push(
                {
                    label: "Insert block above...",
                    onSelect: () => actions.openBlockInsertPicker(blockId, blockIndex, "above", paneId),
                },
                {
                    label: "Insert block below...",
                    onSelect: () => actions.openBlockInsertPicker(blockId, blockIndex, "below", paneId),
                }
            );
        } else {
            items.push({
                label: `Add ${formatDirectiveLabel(quickAddDirective).toLowerCase()} below`,
                onSelect: () => actions.addBlock(quickAddDirective, blockIndex, paneId),
            });
        }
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
 * Builds inline formatting and selection context menu items for text inputs and textareas.
 * Read-only fields omit formatting controls and expose only copy and select-all actions.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target text field.
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: string, selectedText?: string, state?: AppBaseState }} context Action callbacks and selection text.
 * @returns {Array<ContextMenuItem>}
 */
export function buildInputMenuItems(inputElement, context) {
    const { actions, clipboardInfo = null, paneId } = context;
    const selectedText = typeof context.selectedText === "string" ? context.selectedText : "";
    const hasClipboardContent = Boolean(clipboardInfo?.hasContent);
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
    const isPlain = isPlainUnformattedInput(inputElement);
    const pasteAsItems =
        typeof actions.resolvePasteAsItems === "function"
            ? actions.resolvePasteAsItems({
                  inputElement,
                  paneId,
                  surface: "text-input",
              })
            : [];
    const buildClipboardInputItems = () => {
        /** @type {Array<ContextMenuItem>} */
        const clipItems = [];
        if (selectedText.length > 0) {
            clipItems.push(
                {
                    label: "Cut",
                    onSelect: () => actions.cutInputSelection?.(inputElement),
                    shortcut: "Ctrl+X",
                },
                {
                    label: "Copy",
                    onSelect: () => actions.copyText(selectedText, "selection"),
                    shortcut: "Ctrl+C",
                }
            );
        }
        if (hasClipboardContent && typeof actions.pasteIntoInput === "function") {
            clipItems.push({
                label: "Paste",
                onSelect: () => actions.pasteIntoInput?.(inputElement, isPlain),
                shortcut: "Ctrl+V",
            });
        }
        if (pasteAsItems.length > 0) {
            clipItems.push({
                children: pasteAsItems,
                label: "Paste as",
            });
        }
        return clipItems;
    };
    if (isPlain) {
        const plainItems = buildClipboardInputItems();
        plainItems.push(selectAllItem);
        return plainItems;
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
            label: "Strikethrough",
            onSelect: () => actions.applyInlineFormat(inputElement, "strikethrough"),
            shortcut: "Ctrl+Shift+X",
        },
        {
            label: "Highlight",
            onSelect: () => actions.applyInlineFormat(inputElement, "highlight"),
            shortcut: "Ctrl+Shift+H",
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
        ...buildClipboardInputItems(),
        selectAllItem,
    ];
    return items;
}

/**
 * Builds read-only copy and navigation context menu items for a building block in Display mode.
 * @param {string} blockId Target block ID.
 * @param {HTMLElement | null} linkElement Clicked `.nom-link` or `.nom-external-link` ancestor, if any.
 * @param {{ actions: AppBaseContextMenuActions, pane: AppBasePaneRuntime, paneId: string, selectedText?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildReadOnlyBlockMenuItems(blockId, linkElement, context) {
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
        const externalKind = linkElement.dataset.externalLinkKind ?? "";
        const externalTarget = linkElement.dataset.externalLinkTarget ?? "";
        if (
            (externalKind === "url" || externalKind === "local_path") &&
            externalTarget.length > 0
        ) {
            const isLocalPath = externalKind === "local_path";
            items.push(
                {
                    label: isLocalPath ? "Reveal in file manager" : "Open link",
                    onSelect: () =>
                        actions.openExternalLink?.(
                            externalKind,
                            externalTarget,
                            linkDisplayText.length > 0 && linkDisplayText !== externalTarget
                                ? linkDisplayText
                                : null
                        ),
                },
                {
                    label: isLocalPath ? "Copy path" : "Copy URL",
                    onSelect: () => actions.copyText(externalTarget, isLocalPath ? "path" : "URL"),
                }
            );
            if (linkDisplayText.length > 0 && linkDisplayText !== externalTarget) {
                items.push({
                    label: "Copy link text",
                    onSelect: () => actions.copyText(linkDisplayText, "link text"),
                });
            }
        } else {
            const targetId = linkElement.dataset.linkTargetId ?? "";
            const targetBlockId = linkElement.dataset.linkBlockId ?? null;
            if (linkDisplayText.length > 0) {
                items.push({
                    label: "Copy link text",
                    onSelect: () => actions.copyText(linkDisplayText, "link text"),
                });
            }
            if (targetId.length > 0) {
                items.push(
                    {
                        label: "Open link",
                        onSelect: () => actions.navigateLink(targetId, targetBlockId, paneId, false),
                    },
                    {
                        label: "Open link in new window",
                        onSelect: () => actions.navigateLink(targetId, targetBlockId, paneId, true),
                    }
                );
            }
        }
    }
    if (blockDisplayText.length > 0) {
        const isCodeBlock = block.directive === "code";
        items.push({
            label: isCodeBlock ? "Copy code" : "Copy text",
            onSelect: () => actions.copyText(blockDisplayText, isCodeBlock ? "code" : "text"),
        });
    }
    const blockIndex = activeEntity.blocks.findIndex((candidate) => candidate.id === blockId);
    if (blockIndex >= 0 && typeof actions.copyBlock === "function") {
        items.push({
            label: "Copy block",
            onSelect: () => actions.copyBlock?.(blockIndex, paneId),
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
 * Builds general workspace context menu items for clicks outside specific items.
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, pane: AppBasePaneRuntime, paneId: string, selectedText?: string, state: AppBaseState }} context Workspace state and callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildWorkspaceMenuItems(context) {
    const { actions, clipboardInfo = null, pane, paneId } = context;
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
        { label: "New empty file", onSelect: () => actions.createEmptyFile("", paneId) },
        { label: "New folder", onSelect: () => actions.openFolderDrawer("", paneId) },
        { label: "New window", onSelect: () => actions.newWindow(paneId) },
        { label: "Go to file", onSelect: () => actions.openQuickSwitcher(), shortcut: "Ctrl+O" }
    );
    const hasNomFile = pane.activeDetail !== null || pane.activeInvalidNom !== null;
    if (hasNomFile) {
        const rawLocked = isRawModeLocked(pane);
        items.push({ type: "separator" });
        if (pane.activeDetail !== null && !pane.rawMode) {
            const activeEntity = pane.draftFile?.entity ?? pane.activeDetail.file.entity;
            if (pane.editMode) {
                const quickAddDirective = resolveQuickAddBlockDirective(
                    context.state.activeSchema,
                    activeEntity
                );
                if (quickAddDirective !== null) {
                    items.push({
                        label: `Add ${formatDirectiveLabel(quickAddDirective).toLowerCase()}`,
                        onSelect: () => actions.addBlock(quickAddDirective, null, paneId),
                    });
                }
                if (
                    clipboardInfo?.hasContent &&
                    Array.isArray(clipboardInfo.types) &&
                    clipboardInfo.types.includes("stratomicon/nom-blocks") &&
                    typeof actions.pasteBlock === "function"
                ) {
                    items.push({
                        label: "Paste block",
                        onSelect: () => actions.pasteBlock?.(null, paneId),
                        shortcut: "Ctrl+V",
                    });
                }
                const workspacePasteAs =
                    typeof actions.resolvePasteAsItems === "function"
                        ? actions.resolvePasteAsItems({
                              insertIndex: null,
                              paneId,
                              surface: "nom-editor",
                          })
                        : [];
                if (workspacePasteAs.length > 0) {
                    items.push({
                        children: workspacePasteAs,
                        label: "Paste as",
                    });
                }
            }
            const isEmptyNonTemplate =
                activeEntity.directive !== "template" && (activeEntity.blocks?.length ?? 0) === 0;
            if (
                activeEntity.directive !== "template" &&
                (pane.editMode || isEmptyNonTemplate) &&
                typeof actions.applyTemplate === "function"
            ) {
                items.push({
                    label: "Apply template...",
                    onSelect: () => actions.applyTemplate?.(paneId),
                });
            }
        }
        if (pane.activeDetail !== null && typeof actions.saveAsTemplate === "function") {
            items.push({
                label: "Save as template...",
                onSelect: () => actions.saveAsTemplate?.(pane.activeDetail?.file.entity.id, paneId),
            });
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
 * Returns true when `node` is a text-capable `<input>` or `<textarea>` rather than a checkbox or button input.
 * @param {HTMLElement} node Candidate DOM element.
 * @returns {boolean}
 */
export function isTextInputElement(node) {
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
 * Builds Raw `.nom` editor context menu items for read-only and manual-save Raw Edit modes.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Raw `.nom` textarea element.
 * @param {ContextMenuItem} selectAllItem Reusable select-all menu item.
 * @param {string} selectedText Currently selected text inside the editor.
 * @param {{ actions: AppBaseContextMenuActions, clipboardInfo?: Readonly<ClipboardInfo> | null, isRawDirty?: boolean, pane: AppBasePaneRuntime, paneId: string }} context Workspace context.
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
        editItems.push(
            {
                label: "Cut",
                onSelect: () => actions.cutInputSelection?.(inputElement),
                shortcut: "Ctrl+X",
            },
            {
                label: "Copy",
                onSelect: () => actions.copyText(selectedText, "selection"),
                shortcut: "Ctrl+C",
            }
        );
    }
    if (context.clipboardInfo?.hasContent && typeof actions.pasteIntoInput === "function") {
        editItems.push({
            label: "Paste",
            onSelect: () => actions.pasteIntoInput?.(inputElement, true),
            shortcut: "Ctrl+V",
        });
    }
    const rawPasteAs =
        typeof actions.resolvePasteAsItems === "function"
            ? actions.resolvePasteAsItems({
                  inputElement,
                  paneId,
                  surface: "raw-editor",
              })
            : [];
    if (rawPasteAs.length > 0) {
        editItems.push({
            children: rawPasteAs,
            label: "Paste as",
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
    if (block.directive === "divider") {
        return "";
    }
    if (block.directive === "list") {
        return formatListBlockDisplayText(block, entityLookup);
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
 * Selects the default quick-add block directive allowed by `activeSchema` for `activeEntity`.
 * @param {ActiveSchema | null | undefined} activeSchema Active compiled ruleset schema.
 * @param {NomEntity | null | undefined} activeEntity Active root entity AST node.
 * @returns {string | null}
 */
function resolveQuickAddBlockDirective(activeSchema, activeEntity) {
    const allowedRules = findBlockRulesForEntityNode(activeSchema, activeEntity);
    if (allowedRules.length === 0) {
        return null;
    }
    if (allowedRules.some((rule) => rule.directive === "heading")) {
        return "heading";
    }
    return allowedRules[0].directive;
}
