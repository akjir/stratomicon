// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Minimal-view and expanded-edit Display mode renderer for Stratomicon documents.
 */

import { buildBlockReorderHandle } from "./block_drag.js";
import { buildBlockEditorBody } from "./block_editors.js";
import {
    MAX_HEADING_LEVEL,
    MIN_HEADING_LEVEL,
    computeHeadingNumbers,
    extractTitleFromRelativePath,
} from "./editor_model.js";
import { hasSelectedText, renderInlineFragment } from "./inline.js";
import {
    createFormattingToolbar,
    describeQueryFilterPills,
    formatBlockTypeLabel,
    syncAutoSizeTextareas,
} from "./views.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 */

/**
 * Renders the document header (filename title and tags) and building-block stack in Display (read-only) or Edit mode.
 * @param {{ blocksContainer: HTMLElement, tagsContainer: HTMLElement, titleContainer: HTMLElement }} containers Display DOM targets.
 * @param {DocumentDetail} detail Saved document detail payload from core.
 * @param {NomDocument} draftDocument Mutable working draft document.
 * @param {{ draftTitle?: string | null, editingTarget: AppBaseInlineTarget | null, globalObject?: StratomiconGlobalObject | null, highlightedBlockId: string | null, readOnly?: boolean, templates: Array<DocumentSummary> }} viewState Active display UI state.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interactive inline-edit and persistence callbacks.
 * @returns {HTMLElement | null}
 */
export function renderDisplayWorkspace(
    containers,
    detail,
    draftDocument,
    viewState,
    documentLookup,
    callbacks
) {
    const documentObject = containers.blocksContainer.ownerDocument;
    const readOnly = Boolean(viewState.readOnly);
    const editingTarget = readOnly ? null : viewState.editingTarget;
    const activeDocument = editingTarget !== null ? draftDocument : detail.document;

    let focusTarget = renderInlineTitle(
        documentObject,
        containers.titleContainer,
        detail,
        viewState.draftTitle ?? null,
        editingTarget,
        readOnly,
        callbacks
    );

    const tagsFocus = renderInlineTags(
        documentObject,
        containers.tagsContainer,
        activeDocument,
        editingTarget,
        readOnly,
        callbacks
    );
    if (focusTarget === null && tagsFocus !== null) {
        focusTarget = tagsFocus;
    }

    const headingNumberMap = computeHeadingNumbers(activeDocument.blocks);
    const queryResultMap = buildQueryResultMap(detail.queryResults);
    const fragment = documentObject.createDocumentFragment();
    const totalBlocks = activeDocument.blocks.length;
    const normalizedViewState = {
        ...viewState,
        editingTarget,
        globalObject: viewState.globalObject ?? null,
        readOnly,
    };

    activeDocument.blocks.forEach((block, blockIndex) => {
        const rendered = buildDisplayBlockCard(
            documentObject,
            block,
            blockIndex,
            totalBlocks,
            detail.document.id,
            headingNumberMap,
            queryResultMap,
            normalizedViewState,
            documentLookup,
            callbacks
        );
        if (focusTarget === null && rendered.focusTarget !== null) {
            focusTarget = rendered.focusTarget;
        }
        fragment.appendChild(rendered.card);
    });

    if (totalBlocks === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note empty-blocks-hint";
        empty.textContent = readOnly
            ? "This document has no building blocks yet."
            : "This document has no building blocks yet. Add a block below to start writing.";
        fragment.appendChild(empty);
    }

    containers.blocksContainer.replaceChildren(fragment);
    syncAutoSizeTextareas(containers.blocksContainer);
    return focusTarget;
}

/**
 * Attaches click and Enter/F2 keyboard triggers to open inline editing on a resting block surface.
 * @param {HTMLElement} element Interactive surface element.
 * @param {() => void} onActivate Activation callback.
 */
function bindInlineEditTrigger(element, onActivate) {
    element.tabIndex = 0;
    element.addEventListener("click", (event) => {
        event.stopPropagation();
        onActivate();
    });
    element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === "F2") {
            event.preventDefault();
            event.stopPropagation();
            onActivate();
        }
    });
}

/**
 * Builds the compact top metadata and structural action bar shown only when a block is in expanded edit mode.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Building block DTO.
 * @param {number} blockIndex Position in document.
 * @param {number} totalBlocks Total blocks in document.
 * @param {string} documentId Active document ID.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @returns {HTMLDivElement}
 */
function buildBlockEditorHeader(
    documentObject,
    block,
    blockIndex,
    totalBlocks,
    documentId,
    callbacks
) {
    const header = documentObject.createElement("div");
    header.className = "block-card-header block-editor-header";

    const identityGroup = documentObject.createElement("div");
    identityGroup.className = "inline-group";

    const typeBadge = documentObject.createElement("span");
    typeBadge.className = "pill";
    typeBadge.textContent = formatBlockTypeLabel(block);
    identityGroup.appendChild(typeBadge);

    const idButton = documentObject.createElement("button");
    idButton.type = "button";
    idButton.className = "block-id-chip block-id-button";
    idButton.textContent = `#${block.id}`;
    idButton.title = `Copy [[${documentId}#${block.id}]]`;
    preventMouseDownFocusLoss(idButton);
    idButton.addEventListener("click", (event) => {
        event.stopPropagation();
        callbacks.onCopyDeepLink(block.id);
    });
    identityGroup.appendChild(idButton);
    header.appendChild(identityGroup);

    const actions = documentObject.createElement("div");
    actions.className = "block-editor-tools";

    const upButton = documentObject.createElement("button");
    upButton.type = "button";
    upButton.className = "btn btn-xs btn-ghost";
    upButton.textContent = "Up";
    upButton.disabled = blockIndex === 0;
    preventMouseDownFocusLoss(upButton);
    upButton.addEventListener("click", () => callbacks.onQuickMoveBlock(blockIndex, -1));
    actions.appendChild(upButton);

    const downButton = documentObject.createElement("button");
    downButton.type = "button";
    downButton.className = "btn btn-xs btn-ghost";
    downButton.textContent = "Down";
    downButton.disabled = blockIndex === totalBlocks - 1;
    preventMouseDownFocusLoss(downButton);
    downButton.addEventListener("click", () => callbacks.onQuickMoveBlock(blockIndex, 1));
    actions.appendChild(downButton);

    const duplicateButton = documentObject.createElement("button");
    duplicateButton.type = "button";
    duplicateButton.className = "btn btn-xs btn-ghost";
    duplicateButton.textContent = "Duplicate";
    preventMouseDownFocusLoss(duplicateButton);
    duplicateButton.addEventListener("click", () => callbacks.onQuickDuplicateBlock(blockIndex));
    actions.appendChild(duplicateButton);

    const removeButton = documentObject.createElement("button");
    removeButton.type = "button";
    removeButton.className = "btn btn-xs btn-ghost btn-ghost-danger";
    removeButton.textContent = "Remove";
    preventMouseDownFocusLoss(removeButton);
    removeButton.addEventListener("click", () => callbacks.onQuickRemoveBlock(blockIndex));
    actions.appendChild(removeButton);

    header.appendChild(actions);
    return header;
}

/**
 * Builds one Display block card with a minimal resting view and an uncluttered expanded edit state.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Building block DTO.
 * @param {number} blockIndex Position in document.
 * @param {number} totalBlocks Total blocks in document.
 * @param {string} documentId Active document ID.
 * @param {Map<string, string | null>} headingNumberMap Precomputed hierarchical heading labels.
 * @param {Map<string, Array<DocumentSummary>>} queryResultMap Evaluated SQLite query outputs.
 * @param {{ editingTarget: AppBaseInlineTarget | null, globalObject?: StratomiconGlobalObject | null, highlightedBlockId: string | null, readOnly?: boolean, templates: Array<DocumentSummary> }} viewState Active display state.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Display and inline editing callbacks.
 * @returns {{ card: HTMLElement, focusTarget: HTMLElement | null }}
 */
function buildDisplayBlockCard(
    documentObject,
    block,
    blockIndex,
    totalBlocks,
    documentId,
    headingNumberMap,
    queryResultMap,
    viewState,
    documentLookup,
    callbacks
) {
    const readOnly = Boolean(viewState.readOnly);
    const isBlockEditing =
        !readOnly &&
        viewState.editingTarget?.kind === "block" &&
        viewState.editingTarget.blockId === block.id;
    const isHighlighted = viewState.highlightedBlockId === block.id;

    const card = documentObject.createElement("section");
    const classNames = ["block-card"];
    if (isHighlighted) {
        classNames.push("block-card-highlighted");
    }
    if (isBlockEditing) {
        classNames.push("block-card-editing");
    } else {
        classNames.push(readOnly ? "block-card-readonly" : "block-card-resting");
        classNames.push(`block-card-${block.type}`);
        if (block.type === "callout") {
            classNames.push(`callout-${block.tone ?? "info"}`);
        } else if (block.type === "heading") {
            const headingLevel = normalizeHeadingLevel(block.level);
            classNames.push(`heading-level-${headingLevel}`);
            card.setAttribute("data-heading-level", String(headingLevel));
        }
    }
    card.className = classNames.join(" ");
    card.dataset.blockId = block.id;
    if (!readOnly && typeof callbacks.onStartBlockDrag === "function") {
        card.appendChild(
            buildBlockReorderHandle(documentObject, {
                blockId: block.id,
                blockIndex,
                cardElement: card,
                onKeyboardMove: (delta) => callbacks.onQuickMoveBlock(blockIndex, delta),
                onStartDrag: (event, cardElement, sourceIndex) =>
                    callbacks.onStartBlockDrag(event, cardElement, sourceIndex),
            })
        );
    }

    if (isBlockEditing) {
        card.dataset.inlineEditorRoot = "block";
        card.addEventListener("focusout", (event) => {
            callbacks.onInlineFocusOut(card, event, () => callbacks.onCommitInline());
        });
        card.addEventListener("keydown", (event) => {
            if (!event.defaultPrevented && event.key === "Escape") {
                event.preventDefault();
                callbacks.onCancelInline();
            }
        });

        card.appendChild(
            buildBlockEditorHeader(
                documentObject,
                block,
                blockIndex,
                totalBlocks,
                documentId,
                callbacks
            )
        );

        const editorResult = buildBlockEditorBody(
            documentObject,
            block,
            {
                focusHint: viewState.editingTarget?.focusHint ?? null,
                templates: viewState.templates,
            },
            callbacks
        );
        card.appendChild(editorResult.element);
        card.appendChild(
            buildInlineEditorFooter(
                documentObject,
                block.type,
                editorResult.applyFormat,
                callbacks
            )
        );
        return { card, focusTarget: editorResult.focusTarget };
    }

    if (!readOnly) {
        card.addEventListener("click", () => {
            callbacks.onStartInlineBlock(block.id, null);
        });
    }
    const bodyElement = buildRestingBlockBody(
        documentObject,
        block,
        blockIndex,
        headingNumberMap,
        queryResultMap,
        documentLookup,
        callbacks,
        { globalObject: viewState.globalObject ?? null, readOnly }
    );
    card.appendChild(bodyElement);
    return { card, focusTarget: null };
}

/**
 * Builds the single compact bottom control row shown below an active inline block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {string} blockType Active block type identifier.
 * @param {((formatKind: "bold" | "code" | "italic" | "link") => void) | null} applyFormat Optional formatting action callback.
 * @param {AppBaseDisplayCallbacks} callbacks Inline commit and cancel callbacks.
 * @returns {HTMLDivElement}
 */
function buildInlineEditorFooter(documentObject, blockType, applyFormat, callbacks) {
    const footer = documentObject.createElement("div");
    footer.className = "inline-editor-footer";

    if (typeof applyFormat === "function") {
        footer.appendChild(createFormattingToolbar(documentObject, applyFormat));
    }

    const buttons = documentObject.createElement("div");
    buttons.className = "inline-group";
    const cancelButton = documentObject.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "btn btn-xs btn-subtle";
    cancelButton.textContent = "Cancel";
    cancelButton.title = "Cancel (Esc)";
    preventMouseDownFocusLoss(cancelButton);
    cancelButton.addEventListener("click", () => callbacks.onCancelInline());
    buttons.appendChild(cancelButton);

    const doneButton = documentObject.createElement("button");
    doneButton.type = "button";
    doneButton.className = "btn btn-xs btn-primary";
    doneButton.textContent = "Done";
    doneButton.title =
        blockType === "text" || blockType === "callout"
            ? "Done (Ctrl+Enter)"
            : "Done (Enter)";
    preventMouseDownFocusLoss(doneButton);
    doneButton.addEventListener("click", () => callbacks.onCommitInline());
    buttons.appendChild(doneButton);

    footer.appendChild(buttons);
    return footer;
}

/**
 * Indexes evaluated SQLite query block outputs by block ID.
 * @param {Array<QueryBlockResult>} queryResults Evaluated query outputs.
 * @returns {Map<string, Array<DocumentSummary>>}
 */
function buildQueryResultMap(queryResults) {
    const map = new Map();
    for (const entry of queryResults ?? []) {
        map.set(entry.blockId, entry.documents ?? []);
    }
    return map;
}

/**
 * Builds the minimal resting Display DOM body for one block without metadata clutter.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Building block DTO.
 * @param {number} blockIndex Position in document.
 * @param {Map<string, string | null>} headingNumberMap Precomputed hierarchical heading labels.
 * @param {Map<string, Array<DocumentSummary>>} queryResultMap Evaluated SQLite query outputs.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Display interaction callbacks.
 * @param {{ globalObject: StratomiconGlobalObject | null, readOnly: boolean }} renderOptions Read-only and host selection options.
 * @returns {HTMLElement}
 */
function buildRestingBlockBody(
    documentObject,
    block,
    blockIndex,
    headingNumberMap,
    queryResultMap,
    documentLookup,
    callbacks,
    renderOptions
) {
    if (block.type === "heading") {
        const headingNumber = headingNumberMap.get(block.id) ?? null;
        return buildRestingHeading(
            documentObject,
            block,
            headingNumber,
            documentLookup,
            callbacks,
            renderOptions
        );
    }
    if (block.type === "properties") {
        return buildRestingProperties(
            documentObject,
            block,
            documentLookup,
            callbacks,
            renderOptions
        );
    }
    if (block.type === "checklist") {
        return buildRestingChecklist(
            documentObject,
            block,
            blockIndex,
            documentLookup,
            callbacks,
            renderOptions
        );
    }
    if (block.type === "callout") {
        return buildRestingCallout(documentObject, block, documentLookup, callbacks, renderOptions);
    }
    if (block.type === "query") {
        const matchingDocuments = queryResultMap.get(block.id) ?? [];
        return buildRestingQuery(
            documentObject,
            block,
            matchingDocuments,
            documentLookup,
            callbacks,
            renderOptions
        );
    }
    if (block.type === "custom") {
        return buildRestingCustom(documentObject, block, documentLookup, callbacks, renderOptions);
    }

    const { readOnly } = renderOptions;
    const surface = documentObject.createElement("div");
    surface.className = readOnly ? "block-text-body" : "block-text-body inline-editable-surface";
    const bodyText = block.body ?? "";
    if (bodyText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = readOnly ? "Empty text block" : "Click to write...";
        surface.appendChild(placeholder);
    } else {
        surface.appendChild(
            renderInlineFragment(
                documentObject,
                bodyText,
                documentLookup,
                callbacks.onNavigateLink,
                renderOptions
            )
        );
    }
    if (!readOnly) {
        bindInlineEditTrigger(surface, () => callbacks.onStartInlineBlock(block.id, null));
    }
    return surface;
}

/**
 * Builds a minimal resting `callout` block body.
 * @param {Document} documentObject DOM document factory.
 * @param {NomCalloutBlock} block Callout block DTO.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @param {{ globalObject: StratomiconGlobalObject | null, readOnly: boolean }} renderOptions Read-only and host selection options.
 * @returns {HTMLDivElement}
 */
function buildRestingCallout(documentObject, block, documentLookup, callbacks, renderOptions) {
    const { readOnly } = renderOptions;
    const box = documentObject.createElement("div");
    box.className = readOnly
        ? "callout-resting-body"
        : "callout-resting-body inline-editable-surface";

    if ((block.heading ?? "").trim().length > 0) {
        const heading = documentObject.createElement("div");
        heading.className = "callout-heading";
        heading.appendChild(
            renderInlineFragment(
                documentObject,
                block.heading,
                documentLookup,
                callbacks.onNavigateLink,
                renderOptions
            )
        );
        if (!readOnly) {
            heading.addEventListener("click", (event) => {
                event.stopPropagation();
                callbacks.onStartInlineBlock(block.id, { field: "heading" });
            });
        }
        box.appendChild(heading);
    }

    const body = documentObject.createElement("p");
    body.className = "callout-body";
    if ((block.body ?? "").trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = readOnly ? "Empty callout" : "Click to write callout...";
        body.appendChild(placeholder);
    } else {
        body.appendChild(
            renderInlineFragment(
                documentObject,
                block.body ?? "",
                documentLookup,
                callbacks.onNavigateLink,
                renderOptions
            )
        );
    }
    box.appendChild(body);
    if (!readOnly) {
        bindInlineEditTrigger(box, () => callbacks.onStartInlineBlock(block.id, { field: "body" }));
    }
    return box;
}

/**
 * Builds a minimal resting `checklist` with live checkboxes in Display and Edit modes.
 * @param {Document} documentObject DOM document factory.
 * @param {NomChecklistBlock} block Checklist block DTO.
 * @param {number} blockIndex Position in document.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @param {{ globalObject: StratomiconGlobalObject | null, readOnly: boolean }} renderOptions Read-only and host selection options.
 * @returns {HTMLDivElement}
 */
function buildRestingChecklist(
    documentObject,
    block,
    blockIndex,
    documentLookup,
    callbacks,
    renderOptions
) {
    const { readOnly } = renderOptions;
    const container = documentObject.createElement("div");
    container.className = "checklist-container";

    const items = block.items ?? [];
    if (items.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly
            ? "No checklist items"
            : "No checklist items yet. Click to add...";
        container.appendChild(empty);
        return container;
    }

    const list = documentObject.createElement("ul");
    list.className = "checklist-list";

    items.forEach((item, itemIndex) => {
        const listItem = documentObject.createElement("li");
        listItem.className = item.done ? "checklist-row checklist-row-done" : "checklist-row";

        const checkbox = documentObject.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "checkbox-control";
        checkbox.checked = Boolean(item.done);
        checkbox.setAttribute("aria-label", "Toggle checklist item");
        checkbox.addEventListener("click", (event) => {
            event.stopPropagation();
        });
        checkbox.addEventListener("change", () =>
            callbacks.onToggleChecklist(blockIndex, itemIndex)
        );
        listItem.appendChild(checkbox);

        const labelSpan = documentObject.createElement("span");
        labelSpan.className = readOnly ? "checklist-text" : "checklist-text inline-editable-surface";
        if ((item.text ?? "").trim().length === 0) {
            const placeholder = documentObject.createElement("span");
            placeholder.className = "inline-placeholder";
            placeholder.textContent = "Empty item";
            labelSpan.appendChild(placeholder);
        } else {
            labelSpan.appendChild(
                renderInlineFragment(
                    documentObject,
                    item.text ?? "",
                    documentLookup,
                    callbacks.onNavigateLink,
                    renderOptions
                )
            );
        }
        if (!readOnly) {
            bindInlineEditTrigger(labelSpan, () =>
                callbacks.onStartInlineBlock(block.id, { entryIndex: itemIndex, field: "text" })
            );
        }
        listItem.appendChild(labelSpan);
        list.appendChild(listItem);
    });
    container.appendChild(list);
    return container;
}

/**
 * Builds a minimal resting `custom` block view.
 * @param {Document} documentObject DOM document factory.
 * @param {NomCustomBlock} block Custom block DTO.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @param {{ globalObject: StratomiconGlobalObject | null, readOnly: boolean }} renderOptions Read-only and host selection options.
 * @returns {HTMLElement}
 */
function buildRestingCustom(documentObject, block, documentLookup, callbacks, renderOptions) {
    const { readOnly } = renderOptions;
    const entries = block.entries ?? [];
    if (entries.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly ? "No directives" : "No directives yet. Click to edit...";
        return empty;
    }

    const definitionList = documentObject.createElement("dl");
    definitionList.className = "properties-grid";
    entries.forEach((entry, entryIndex) => {
        const term = documentObject.createElement("dt");
        term.textContent = entry.keyword;
        if (!readOnly) {
            term.className = "inline-editable-cell";
            term.addEventListener("click", (event) => {
                event.stopPropagation();
                callbacks.onStartInlineBlock(block.id, { entryIndex, field: "keyword" });
            });
        }

        const definition = documentObject.createElement("dd");
        definition.appendChild(
            renderInlineFragment(
                documentObject,
                (entry.arguments ?? []).join(" · "),
                documentLookup,
                callbacks.onNavigateLink,
                renderOptions
            )
        );
        if (!readOnly) {
            definition.className = "inline-editable-cell";
            definition.addEventListener("click", (event) => {
                event.stopPropagation();
                callbacks.onStartInlineBlock(block.id, { entryIndex, field: "arguments" });
            });
        }
        definitionList.appendChild(term);
        definitionList.appendChild(definition);
    });
    return definitionList;
}

/**
 * Builds a borderless resting `heading` element (`h1` to `h6`) with optional decimal numbering.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHeadingBlock} block Heading block DTO.
 * @param {string | null} headingNumber Computed hierarchical decimal label (`1.`, `1.1`, `1.1.1`) or `null`.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @param {{ globalObject: StratomiconGlobalObject | null, readOnly: boolean }} renderOptions Read-only and host selection options.
 * @returns {HTMLHeadingElement}
 */
function buildRestingHeading(
    documentObject,
    block,
    headingNumber,
    documentLookup,
    callbacks,
    renderOptions
) {
    const { readOnly } = renderOptions;
    const level = normalizeHeadingLevel(block.level);
    const heading = /** @type {HTMLHeadingElement} */ (documentObject.createElement(`h${level}`));
    heading.className = "heading-block-title";

    if (headingNumber !== null) {
        const numberSpan = documentObject.createElement("span");
        numberSpan.className = "heading-block-number";
        numberSpan.textContent = headingNumber;
        heading.appendChild(numberSpan);
    }

    const headingText = block.text ?? "";
    if (headingText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = "Untitled heading";
        heading.appendChild(placeholder);
    } else {
        heading.appendChild(
            renderInlineFragment(
                documentObject,
                headingText,
                documentLookup,
                callbacks.onNavigateLink,
                renderOptions
            )
        );
    }

    if (!readOnly) {
        bindInlineEditTrigger(heading, () => callbacks.onStartInlineBlock(block.id, null));
    }
    return heading;
}

/**
 * Builds a minimal resting `properties` table without action button clutter.
 * @param {Document} documentObject DOM document factory.
 * @param {NomPropertiesBlock} block Properties block DTO.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @param {{ globalObject: StratomiconGlobalObject | null, readOnly: boolean }} renderOptions Read-only and host selection options.
 * @returns {HTMLDivElement}
 */
function buildRestingProperties(documentObject, block, documentLookup, callbacks, renderOptions) {
    const { readOnly } = renderOptions;
    const container = documentObject.createElement("div");
    container.className = "properties-container";

    const entries = block.entries ?? [];
    if (entries.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly ? "No properties" : "No properties yet. Click to add...";
        container.appendChild(empty);
        return container;
    }

    const grid = documentObject.createElement("dl");
    grid.className = "properties-grid";
    entries.forEach((entry, entryIndex) => {
        const keyNode = documentObject.createElement("dt");
        keyNode.textContent = entry.key;
        if (!readOnly) {
            keyNode.className = "inline-editable-cell";
            keyNode.addEventListener("click", (event) => {
                event.stopPropagation();
                callbacks.onStartInlineBlock(block.id, { entryIndex, field: "key" });
            });
        }

        const valueNode = documentObject.createElement("dd");
        if ((entry.value ?? "").trim().length === 0) {
            const placeholder = documentObject.createElement("span");
            placeholder.className = "inline-placeholder";
            placeholder.textContent = "Empty";
            valueNode.appendChild(placeholder);
        } else {
            valueNode.appendChild(
                renderInlineFragment(
                    documentObject,
                    entry.value ?? "",
                    documentLookup,
                    callbacks.onNavigateLink,
                    renderOptions
                )
            );
        }
        if (!readOnly) {
            valueNode.className = "inline-editable-cell";
            valueNode.addEventListener("click", (event) => {
                event.stopPropagation();
                callbacks.onStartInlineBlock(block.id, { entryIndex, field: "value" });
            });
        }
        grid.appendChild(keyNode);
        grid.appendChild(valueNode);
    });
    container.appendChild(grid);
    return container;
}

/**
 * Builds the minimal resting SQLite `query` block display with selectable heading and navigable document rows.
 * @param {Document} documentObject DOM document factory.
 * @param {NomQueryBlock} block Query block DTO.
 * @param {Array<DocumentSummary>} matchingDocuments Evaluated SQLite results.
 * @param {Map<string, DocumentSummary>} documentLookup Indexed document lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @param {{ globalObject: StratomiconGlobalObject | null, readOnly: boolean }} renderOptions Read-only and host selection options.
 * @returns {HTMLDivElement}
 */
function buildRestingQuery(
    documentObject,
    block,
    matchingDocuments,
    documentLookup,
    callbacks,
    renderOptions
) {
    const { globalObject, readOnly } = renderOptions;
    const wrapper = documentObject.createElement("div");
    wrapper.className = "query-results-box";

    const heading = documentObject.createElement("div");
    heading.className = readOnly ? "query-heading" : "query-heading inline-editable-surface";
    heading.title = describeQueryFilterPills(block).join(" · ");
    heading.appendChild(
        renderInlineFragment(
            documentObject,
            block.heading || "Query results",
            documentLookup,
            callbacks.onNavigateLink,
            renderOptions
        )
    );
    if (!readOnly) {
        bindInlineEditTrigger(heading, () => callbacks.onStartInlineBlock(block.id, null));
    }
    wrapper.appendChild(heading);

    if (matchingDocuments.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "No documents match this query.";
        wrapper.appendChild(empty);
        return wrapper;
    }

    const list = documentObject.createElement("div");
    list.className = "query-result-list";
    for (const summary of matchingDocuments) {
        const rowLink = documentObject.createElement("div");
        rowLink.className = "query-result-row";
        rowLink.setAttribute("role", "link");
        rowLink.tabIndex = 0;

        const titleSpan = documentObject.createElement("span");
        titleSpan.className = "query-result-title";
        titleSpan.textContent = summary.titlePlain || summary.id;
        rowLink.appendChild(titleSpan);

        const pathSpan = documentObject.createElement("span");
        pathSpan.className = "query-result-path";
        pathSpan.textContent = summary.relativePath;
        rowLink.appendChild(pathSpan);

        rowLink.addEventListener("click", (event) => {
            event.stopPropagation();
            if (hasSelectedText(documentObject, globalObject)) {
                return;
            }
            callbacks.onNavigateLink(summary.id, null);
        });
        rowLink.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                callbacks.onNavigateLink(summary.id, null);
            }
        });
        list.appendChild(rowLink);
    }
    wrapper.appendChild(list);
    return wrapper;
}

/**
 * Clamps or defaults a candidate heading level safely into `[MIN_HEADING_LEVEL, MAX_HEADING_LEVEL]`.
 * @param {unknown} rawLevel Candidate heading level.
 * @returns {number}
 */
function normalizeHeadingLevel(rawLevel) {
    const parsed = Number(rawLevel);
    if (
        Number.isSafeInteger(parsed) &&
        parsed >= MIN_HEADING_LEVEL &&
        parsed <= MAX_HEADING_LEVEL
    ) {
        return parsed;
    }
    return 2;
}

/**
 * Prevents pointer press on an inline editor button from blurring the active input before `click` fires.
 * @param {HTMLButtonElement} button Target inline action button.
 */
function preventMouseDownFocusLoss(button) {
    button.addEventListener("mousedown", (event) => {
        event.preventDefault();
    });
}

/**
 * Renders the document tags strip in read-only Display mode or inline-editable Edit mode.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Tags bar container.
 * @param {NomDocument} activeDocument Active document DTO.
 * @param {AppBaseInlineTarget | null} editingTarget Current inline editing target.
 * @param {boolean} readOnly Whether read-only Display mode is active.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @returns {HTMLElement | null}
 */
function renderInlineTags(
    documentObject,
    container,
    activeDocument,
    editingTarget,
    readOnly,
    callbacks
) {
    const fragment = documentObject.createDocumentFragment();
    const tags = activeDocument.tags ?? [];
    let focusTarget = null;

    for (const tag of tags) {
        const chip = documentObject.createElement("span");
        chip.className = readOnly ? "tag-chip tag-chip-readonly" : "tag-chip";

        const label = documentObject.createElement("span");
        label.textContent = `#${tag}`;
        chip.appendChild(label);

        if (!readOnly) {
            const removeButton = documentObject.createElement("button");
            removeButton.type = "button";
            removeButton.className = "tag-chip-remove";
            removeButton.textContent = "×";
            removeButton.title = `Remove tag ${tag}`;
            removeButton.setAttribute("aria-label", `Remove tag ${tag}`);
            removeButton.addEventListener("click", () => callbacks.onQuickRemoveTag(tag));
            chip.appendChild(removeButton);
        }
        fragment.appendChild(chip);
    }

    if (readOnly) {
        container.hidden = tags.length === 0;
        container.replaceChildren(fragment);
        return null;
    }

    container.hidden = false;
    if (editingTarget?.kind === "tags") {
        const form = documentObject.createElement("form");
        form.className = "inline-tag-form";
        form.dataset.inlineEditorRoot = "tags";

        const input = documentObject.createElement("input");
        input.type = "text";
        input.className = "text-input inline-tag-input";
        input.placeholder = "Add tags (comma-separated)";
        input.setAttribute("aria-label", "Add tags");
        input.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                callbacks.onCancelInline();
            }
        });
        form.addEventListener("focusout", (event) => {
            callbacks.onInlineFocusOut(form, event, () =>
                callbacks.onCommitInlineTags(input.value, true)
            );
        });
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            callbacks.onCommitInlineTags(input.value, false);
        });
        form.appendChild(input);

        const saveButton = documentObject.createElement("button");
        saveButton.type = "submit";
        saveButton.className = "btn btn-xs btn-primary";
        saveButton.textContent = "Add";
        preventMouseDownFocusLoss(saveButton);
        form.appendChild(saveButton);

        const cancelButton = documentObject.createElement("button");
        cancelButton.type = "button";
        cancelButton.className = "btn btn-xs btn-subtle";
        cancelButton.textContent = "Cancel";
        preventMouseDownFocusLoss(cancelButton);
        cancelButton.addEventListener("click", () => callbacks.onCancelInline());
        form.appendChild(cancelButton);

        fragment.appendChild(form);
        focusTarget = input;
    } else {
        const addTagButton = documentObject.createElement("button");
        addTagButton.type = "button";
        addTagButton.className = "tag-chip tag-chip-add";
        addTagButton.textContent = "+ Add tag";
        addTagButton.addEventListener("click", () => callbacks.onStartInlineTags());
        fragment.appendChild(addTagButton);
    }

    container.replaceChildren(fragment);
    return focusTarget;
}

/**
 * Renders the filename-derived document title in read-only Display mode or inline-editable Edit mode.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Title container element.
 * @param {DocumentDetail} detail Active document detail payload containing `title` and `relativePath`.
 * @param {string | null} draftTitle Working draft filename stem while inline editing.
 * @param {AppBaseInlineTarget | null} editingTarget Current inline editing target.
 * @param {boolean} readOnly Whether read-only Display mode is active.
 * @param {AppBaseDisplayCallbacks} callbacks Interaction callbacks.
 * @returns {HTMLElement | null}
 */
function renderInlineTitle(
    documentObject,
    container,
    detail,
    draftTitle,
    editingTarget,
    readOnly,
    callbacks
) {
    const resolvedTitle =
        typeof detail.title === "string" && detail.title.length > 0
            ? detail.title
            : extractTitleFromRelativePath(detail.relativePath);

    if (!readOnly && editingTarget?.kind === "title") {
        const wrapper = documentObject.createElement("div");
        wrapper.className = "inline-title-editor";
        wrapper.dataset.inlineEditorRoot = "title";
        wrapper.addEventListener("focusout", (event) => {
            callbacks.onInlineFocusOut(wrapper, event, () => callbacks.onCommitInline());
        });

        const input = documentObject.createElement("input");
        input.type = "text";
        input.className = "text-input inline-title-input";
        input.value = typeof draftTitle === "string" ? draftTitle : resolvedTitle;
        input.placeholder = "Document name";
        input.setAttribute("aria-label", "Document name");

        input.addEventListener("input", () => {
            callbacks.onDraftTitleChange?.(input.value);
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                callbacks.onCommitInline();
            } else if (event.key === "Escape") {
                event.preventDefault();
                callbacks.onCancelInline();
            }
        });
        wrapper.appendChild(input);

        const controls = documentObject.createElement("div");
        controls.className = "inline-editor-footer";

        const actions = documentObject.createElement("div");
        actions.className = "inline-group";
        const cancelButton = documentObject.createElement("button");
        cancelButton.type = "button";
        cancelButton.className = "btn btn-xs btn-subtle";
        cancelButton.textContent = "Cancel";
        cancelButton.title = "Cancel (Esc)";
        preventMouseDownFocusLoss(cancelButton);
        cancelButton.addEventListener("click", () => callbacks.onCancelInline());
        actions.appendChild(cancelButton);

        const doneButton = documentObject.createElement("button");
        doneButton.type = "button";
        doneButton.className = "btn btn-xs btn-primary";
        doneButton.textContent = "Done";
        doneButton.title = "Done (Enter)";
        preventMouseDownFocusLoss(doneButton);
        doneButton.addEventListener("click", () => callbacks.onCommitInline());
        actions.appendChild(doneButton);

        controls.appendChild(actions);
        wrapper.appendChild(controls);
        container.replaceChildren(wrapper);
        return input;
    }

    const heading = documentObject.createElement("h1");
    heading.className = readOnly
        ? "doc-title doc-title-readonly"
        : "doc-title inline-editable-surface";
    heading.textContent = resolvedTitle;
    if (!readOnly) {
        bindInlineEditTrigger(heading, () => callbacks.onStartInlineTitle());
    }
    container.replaceChildren(heading);
    return null;
}
