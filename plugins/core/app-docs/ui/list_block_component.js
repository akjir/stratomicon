// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.4.0` `<stratomicon-list-block>` Web Component renderer and pure
 * list nesting, marker formatting, and plain-text copy helpers (`STRAT-DOC 0.3.0`).
 */

import {
    attachInlineKeyHandlers,
    bindInlineEditTrigger,
    preventMouseDownFocusLoss,
    resolveEntityLookup,
} from "./block_ui_helpers.js";
import { inlineToDisplayText, renderInlineFragment } from "./inline.js";
import {
    getBlockFieldString,
    getBlockFieldsByName,
    setBlockDirectField,
} from "./nom_ast_helpers.js";

export const MAX_LIST_DEPTH = 6;
export const MAX_LIST_ITEMS = 256;
export const MIN_LIST_DEPTH = 0;

const LIST_STYLE_OPTIONS = Object.freeze([
    { label: "Bulleted", value: "unordered" },
    { label: "Numbered", value: "ordered" },
]);
/** @type {ReadonlyArray<readonly [number, string]>} */
const ROMAN_NUMERAL_TABLE = Object.freeze([
    [1000, "m"],
    [900, "cm"],
    [500, "d"],
    [400, "cd"],
    [100, "c"],
    [90, "xc"],
    [50, "l"],
    [40, "xl"],
    [10, "x"],
    [9, "ix"],
    [5, "v"],
    [4, "iv"],
    [1, "i"],
]);
const UNORDERED_MARKERS = Object.freeze(["\u2022", "\u25e6", "\u25aa"]);

/**
 * Formats a `list` block into indented plain display text with resolved interlink labels.
 * @param {NomBlock} block List block AST node.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {string}
 */
export function formatListBlockDisplayText(block, entityLookup) {
    const items = getBlockFieldsByName(block, "item");
    if (items.length === 0) {
        return "";
    }
    const isOrdered = resolveListStyle(block) === "ordered";
    /** @type {Array<number>} */
    const counters = [];
    /** @type {Array<string>} */
    const lines = [];
    let previousDepth = -1;

    for (const itemField of items) {
        const rawDepth = readListItemDepth(itemField);
        const depth = clampEffectiveDepth(rawDepth, previousDepth);
        previousDepth = depth;
        const displayText = inlineToDisplayText(itemField.arguments?.[1]?.value ?? "", entityLookup);
        const indent = "  ".repeat(depth);
        if (isOrdered) {
            counters.length = depth + 1;
            counters[depth] = (counters[depth] ?? 0) + 1;
            lines.push(`${indent}${counters[depth]}. ${displayText}`.trimEnd());
        } else {
            lines.push(`${indent}- ${displayText}`.trimEnd());
        }
    }
    return lines.join("\n");
}

/**
 * Renders the `<stratomicon-list-block>` resting nested `<ul>`/`<ol>` tree or inline list editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderListBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildListBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildListBlockResting(documentObject, block, nom));
}

/**
 * Builds an editor action icon button (`Outdent` or `Indent`) that preserves inline focus.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ ariaLabel: string, disabled: boolean, fallbackText: string, iconName: string, onClick: () => void, title: string }} spec Button configuration.
 * @returns {HTMLButtonElement}
 */
function buildDepthActionButton(documentObject, nom, spec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs btn-ghost list-editor-depth-btn";
    button.disabled = spec.disabled;
    button.setAttribute("aria-label", spec.ariaLabel);
    button.title = spec.title;
    if (typeof nom.createIcon === "function") {
        const iconNode = nom.createIcon(spec.iconName, "ui-icon-xs");
        if (iconNode) {
            button.appendChild(iconNode);
        } else {
            button.textContent = spec.fallbackText;
        }
    } else {
        button.textContent = spec.fallbackText;
    }
    preventMouseDownFocusLoss(button);
    button.addEventListener("click", spec.onClick);
    return button;
}

/**
 * Builds the inline editor for a `list` block (`style` + indented `item <depth> "<text>"` rows),
 * preserving all unrecognized fields and nested sub-blocks untouched (`NOM-EXT-001`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable list block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildListBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const currentStyle = resolveListStyle(block);
    const { controlsRow, styleSelect } = buildListControlsRow(
        documentObject,
        block,
        currentStyle,
        nom
    );
    wrapper.appendChild(controlsRow);

    const items = getBlockFieldsByName(block, "item");
    const markers = computeListRowMarkers(items, currentStyle);
    const tracker = { focusTarget: null, lastFocusedInput: null };

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        wrapper.appendChild(
            buildListEditorRow(
                documentObject,
                block,
                items,
                itemIndex,
                markers[itemIndex],
                nom,
                tracker
            )
        );
    }

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add item";
    addButton.disabled = items.length >= MAX_LIST_ITEMS;
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        if (items.length >= MAX_LIST_ITEMS) {
            return;
        }
        const nextDepth =
            items.length > 0 ? readListItemDepth(items[items.length - 1]) : MIN_LIST_DEPTH;
        block.children.push({
            arguments: [
                { kind: "bare", value: String(nextDepth) },
                { kind: "quoted", value: "" },
            ],
            kind: "field",
            name: "item",
        });
        nom.onDirtyChange?.();
        nom.onRerender?.({ entryIndex: items.length, field: "text" });
    });
    footerRow.appendChild(addButton);
    wrapper.appendChild(footerRow);

    nom.onRegisterFormatHandler?.((formatKind) => {
        if (tracker.lastFocusedInput !== null) {
            nom.onApplyFormat?.(tracker.lastFocusedInput, formatKind);
        }
    });
    const resolvedFocusTarget =
        nom.focusHint?.field === "style" ? styleSelect : (tracker.focusTarget ?? addButton);
    nom.onRegisterFocusTarget?.(resolvedFocusTarget);
    return wrapper;
}

/**
 * Builds the resting semantic nested `<ul>`/`<ol>` tree for a `list` block without mutating AST.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block List block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildListBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const lookup = resolveEntityLookup(nom);
    const renderOptions = {
        globalObject: nom.globalObject ?? null,
        onOpenExternalLink: nom.onOpenExternalLink ?? null,
    };
    const container = documentObject.createElement("div");
    container.className = "list-block-container";

    const items = getBlockFieldsByName(block, "item");
    if (items.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly ? "No list items" : "No list items yet. Click to add...";
        container.appendChild(empty);
        return container;
    }

    const style = resolveListStyle(block);
    const listTag = style === "ordered" ? "ol" : "ul";
    const rootList = documentObject.createElement(listTag);
    rootList.className =
        style === "ordered"
            ? "list-block-tree list-block-ordered"
            : "list-block-tree list-block-unordered";
    rootList.dataset.listStyle = style;

    /** @type {Array<HTMLElement>} */
    const listStack = [rootList];
    /** @type {Array<HTMLLIElement | undefined>} */
    const lastItemAtDepth = [];
    let previousDepth = -1;

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        const itemField = items[itemIndex];
        const depth = clampEffectiveDepth(readListItemDepth(itemField), previousDepth);
        if (depth > previousDepth && previousDepth >= 0) {
            const parentItem = lastItemAtDepth[previousDepth];
            if (parentItem) {
                const nestedList = documentObject.createElement(listTag);
                nestedList.className = "list-block-nested";
                nestedList.dataset.listDepth = String(depth);
                parentItem.appendChild(nestedList);
                listStack.push(nestedList);
            }
        } else if (depth < previousDepth) {
            listStack.length = depth + 1;
        }
        const targetList = listStack[listStack.length - 1] ?? rootList;
        const listItem = buildRestingListItem(
            documentObject,
            itemField,
            itemIndex,
            readOnly,
            lookup,
            renderOptions,
            nom
        );
        targetList.appendChild(listItem);
        lastItemAtDepth[depth] = listItem;
        previousDepth = depth;
    }

    container.appendChild(rootList);
    return container;
}

/**
 * Builds the top controls row (`Bulleted` / `Numbered` select + keyboard hint) for a `list` editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable list block AST.
 * @param {"ordered" | "unordered"} currentStyle Active list style.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {{ controlsRow: HTMLDivElement, styleSelect: HTMLSelectElement }}
 */
function buildListControlsRow(documentObject, block, currentStyle, nom) {
    const controlsRow = documentObject.createElement("div");
    controlsRow.className = "list-controls-row";

    const styleSelect = documentObject.createElement("select");
    styleSelect.className = "select-input list-style-select";
    styleSelect.setAttribute("aria-label", "List style");
    for (const optionSpec of LIST_STYLE_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = currentStyle === optionSpec.value;
        styleSelect.appendChild(option);
    }
    styleSelect.value = currentStyle;
    styleSelect.addEventListener("change", () => {
        const nextStyle = styleSelect.value === "ordered" ? "ordered" : "unordered";
        setBlockDirectField(block, "style", [{ kind: "bare", value: nextStyle }]);
        nom.onDirtyChange?.();
        nom.onRerender?.({ field: "style" });
    });
    controlsRow.appendChild(styleSelect);

    const hint = documentObject.createElement("span");
    hint.className = "muted-note list-editor-hint";
    hint.textContent = "Tab / Shift+Tab to indent, Shift+Enter to add item";
    controlsRow.appendChild(hint);
    return { controlsRow, styleSelect };
}

/**
 * Builds one editable indented list item row bound to `items[itemIndex]`.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Enclosing list block AST.
 * @param {Array<NomField>} items All `item` fields inside `block`.
 * @param {number} itemIndex Zero-based index into `items`.
 * @param {string} markerLabel Visual bullet or ordered marker label.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ focusTarget: HTMLElement | null, lastFocusedInput: HTMLInputElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildListEditorRow(
    documentObject,
    block,
    items,
    itemIndex,
    markerLabel,
    nom,
    tracker
) {
    const itemField = items[itemIndex];
    const depth = readListItemDepth(itemField);
    const canOutdent = depth > MIN_LIST_DEPTH;
    const canIndent = canIndentListItem(items, itemIndex);

    const row = documentObject.createElement("div");
    row.className = "field-row list-editor-row";
    row.dataset.listDepth = String(depth);
    row.style?.setProperty?.("--list-depth", String(depth));

    const marker = documentObject.createElement("span");
    marker.className = "list-editor-marker";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = markerLabel;
    row.appendChild(marker);

    const textInput = documentObject.createElement("input");
    textInput.type = "text";
    textInput.className = "text-input";
    textInput.placeholder = "List item (supports **bold** and [[entityId]])";
    textInput.setAttribute("aria-label", "List item text");
    textInput.value = itemField.arguments?.[1]?.value ?? "";
    row.appendChild(textInput);

    const outdentButton = buildDepthActionButton(documentObject, nom, {
        ariaLabel: "Outdent list item",
        disabled: !canOutdent,
        fallbackText: "<-",
        iconName: "arrow-left",
        onClick: () => {
            if (!canOutdent) {
                return;
            }
            outdentListItemSubtree(items, itemIndex);
            nom.onDirtyChange?.();
            nom.onRerender?.({ entryIndex: itemIndex, field: "text" });
        },
        title: "Outdent (Shift+Tab)",
    });
    const indentButton = buildDepthActionButton(documentObject, nom, {
        ariaLabel: "Indent list item",
        disabled: !canIndent,
        fallbackText: "->",
        iconName: "arrow-right",
        onClick: () => {
            if (!canIndent) {
                return;
            }
            indentListItemSubtree(items, itemIndex);
            nom.onDirtyChange?.();
            nom.onRerender?.({ entryIndex: itemIndex, field: "text" });
        },
        title: "Indent (Tab)",
    });

    const removeButton = documentObject.createElement("button");
    removeButton.type = "button";
    removeButton.className = "btn btn-xs btn-ghost btn-ghost-danger";
    removeButton.setAttribute("aria-label", "Remove list item");
    removeButton.textContent = "Remove";
    preventMouseDownFocusLoss(removeButton);
    removeButton.addEventListener("click", () => {
        if (removeListItemAndNormalize(block, items, itemIndex)) {
            nom.onDirtyChange?.();
            nom.onRerender?.(
                items.length > 1 ? { entryIndex: Math.max(0, itemIndex - 1), field: "text" } : null
            );
        }
    });

    row.append(outdentButton, indentButton, removeButton);

    const updateText = (nextValue) => {
        ensureListFieldArgs(itemField);
        itemField.arguments[1] = { kind: "quoted", value: nextValue };
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(textInput, updateText);
    textInput.addEventListener("focus", () => {
        tracker.lastFocusedInput = textInput;
    });
    textInput.addEventListener("input", () => updateText(textInput.value));
    attachInlineKeyHandlers(textInput, false, nom);
    textInput.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        handleListItemKeyDown(event, textInput, block, items, itemIndex, nom);
    });

    if (tracker.focusTarget === null || nom.focusHint?.entryIndex === itemIndex) {
        tracker.focusTarget = textInput;
        tracker.lastFocusedInput = textInput;
    }
    return row;
}

/**
 * Builds one resting `<li>` node with inline-formatted text and Edit-mode click-to-edit trigger.
 * @param {Document} documentObject DOM document factory.
 * @param {NomField} itemField List item field AST.
 * @param {number} itemIndex Zero-based item index.
 * @param {boolean} readOnly True in Display mode.
 * @param {Map<string, EntitySummary>} lookup Indexed entity lookup map.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink?: NomHandlerViewContext["onOpenExternalLink"] | null }} renderOptions Inline render options.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLLIElement}
 */
function buildRestingListItem(
    documentObject,
    itemField,
    itemIndex,
    readOnly,
    lookup,
    renderOptions,
    nom
) {
    const listItem = documentObject.createElement("li");
    listItem.className = "list-block-item";
    const itemText = itemField.arguments?.[1]?.value ?? "";
    const textSpan = documentObject.createElement("span");
    textSpan.className = readOnly
        ? "list-block-item-text"
        : "list-block-item-text inline-editable-surface";
    if (itemText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = "Empty item";
        textSpan.appendChild(placeholder);
    } else {
        textSpan.appendChild(
            renderInlineFragment(
                documentObject,
                itemText,
                lookup,
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                renderOptions
            )
        );
    }
    if (!readOnly) {
        bindInlineEditTrigger(
            textSpan,
            () => nom.onStartEdit?.({ entryIndex: itemIndex, field: "text" }),
            nom.globalObject ?? null
        );
    }
    listItem.appendChild(textSpan);
    return listItem;
}

/**
 * Returns true when `items[itemIndex]` and all contiguous deeper descendants can be indented by
 * `+1` without skipping a depth level or exceeding `MAX_LIST_DEPTH`.
 * @param {Array<NomField>} items All `item` fields inside the list block.
 * @param {number} itemIndex Zero-based target item index.
 * @returns {boolean}
 */
function canIndentListItem(items, itemIndex) {
    if (itemIndex <= 0 || itemIndex >= items.length) {
        return false;
    }
    const currentDepth = readListItemDepth(items[itemIndex]);
    if (currentDepth >= MAX_LIST_DEPTH || currentDepth > readListItemDepth(items[itemIndex - 1])) {
        return false;
    }
    for (let cursor = itemIndex + 1; cursor < items.length; cursor += 1) {
        const childDepth = readListItemDepth(items[cursor]);
        if (childDepth <= currentDepth) {
            break;
        }
        if (childDepth >= MAX_LIST_DEPTH) {
            return false;
        }
    }
    return true;
}

/**
 * Clamps a candidate item depth so displayed nesting never skips an intermediate list level.
 * @param {number} rawDepth Stored or parsed depth in `[MIN_LIST_DEPTH, MAX_LIST_DEPTH]`.
 * @param {number} previousDepth Effective depth of the preceding item (`-1` before item 0).
 * @returns {number}
 */
function clampEffectiveDepth(rawDepth, previousDepth) {
    const maxAllowed = Math.min(MAX_LIST_DEPTH, previousDepth + 1);
    return Math.max(MIN_LIST_DEPTH, Math.min(maxAllowed, rawDepth));
}

/**
 * Computes visual bullet or hierarchical ordered marker labels for every row in the list editor.
 * @param {Array<NomField>} items All `item` fields inside the list block.
 * @param {"ordered" | "unordered"} style Active list marker style.
 * @returns {Array<string>}
 */
function computeListRowMarkers(items, style) {
    /** @type {Array<string>} */
    const markers = new Array(items.length);
    /** @type {Array<number>} */
    const counters = [];
    let previousDepth = -1;

    for (let index = 0; index < items.length; index += 1) {
        const depth = clampEffectiveDepth(readListItemDepth(items[index]), previousDepth);
        previousDepth = depth;
        if (style === "ordered") {
            counters.length = depth + 1;
            counters[depth] = (counters[depth] ?? 0) + 1;
            markers[index] = formatOrderedEditorMarker(depth, counters[depth]);
        } else {
            markers[index] = UNORDERED_MARKERS[depth % UNORDERED_MARKERS.length];
        }
    }
    return markers;
}

/**
 * Ensures a `list` `item` field always carries `[intDepthToken, stringTextToken]`.
 * @param {NomField} itemField Target `item` field node.
 */
function ensureListFieldArgs(itemField) {
    if (!Array.isArray(itemField.arguments)) {
        itemField.arguments = [];
    }
    if (!itemField.arguments[0]) {
        itemField.arguments[0] = { kind: "bare", value: "0" };
    }
    if (!itemField.arguments[1]) {
        itemField.arguments[1] = { kind: "quoted", value: "" };
    }
}

/**
 * Formats a positive integer into lowercase alphabetical list lettering (`a`, `b`, ..., `z`, `aa`).
 * @param {number} count One-based item ordinal.
 * @returns {string}
 */
function formatLowerAlpha(count) {
    let remaining = count;
    let output = "";
    while (remaining > 0) {
        remaining -= 1;
        output = String.fromCharCode(97 + (remaining % 26)) + output;
        remaining = Math.floor(remaining / 26);
    }
    return output || "a";
}

/**
 * Formats a positive integer into lowercase Roman numerals for ordered nested list previews.
 * @param {number} count One-based item ordinal.
 * @returns {string}
 */
function formatLowerRoman(count) {
    let remaining = count;
    let output = "";
    for (const [value, symbol] of ROMAN_NUMERAL_TABLE) {
        while (remaining >= value) {
            output += symbol;
            remaining -= value;
        }
    }
    return output || String(count);
}

/**
 * Formats an ordered marker matching the CSS `decimal` / `lower-alpha` / `lower-roman` cycle.
 * @param {number} depth Zero-based effective nesting depth.
 * @param {number} count One-based ordinal at `depth`.
 * @returns {string}
 */
function formatOrderedEditorMarker(depth, count) {
    const cycle = depth % 3;
    if (cycle === 1) {
        return `${formatLowerAlpha(count)}.`;
    }
    if (cycle === 2) {
        return `${formatLowerRoman(count)}.`;
    }
    return `${count}.`;
}

/**
 * Handles `Tab`, `Shift+Tab`, `Shift+Enter`, and empty-item `Backspace` shortcuts in a list row.
 * @param {KeyboardEvent} event Keyboard event.
 * @param {HTMLInputElement} textInput Active item text input.
 * @param {NomBlock} block Enclosing list block AST.
 * @param {Array<NomField>} items All `item` fields inside `block`.
 * @param {number} itemIndex Zero-based item index.
 * @param {NomHandlerViewContext} nom Block view context.
 */
function handleListItemKeyDown(event, textInput, block, items, itemIndex, nom) {
    if (event.isComposing || event.keyCode === 229) {
        return;
    }
    if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
        const depth = readListItemDepth(items[itemIndex]);
        if (event.shiftKey) {
            if (depth > MIN_LIST_DEPTH) {
                event.preventDefault();
                outdentListItemSubtree(items, itemIndex);
                nom.onDirtyChange?.();
                nom.onRerender?.({ entryIndex: itemIndex, field: "text" });
            }
            return;
        }
        if (canIndentListItem(items, itemIndex)) {
            event.preventDefault();
            indentListItemSubtree(items, itemIndex);
            nom.onDirtyChange?.();
            nom.onRerender?.({ entryIndex: itemIndex, field: "text" });
        }
        return;
    }
    if (event.key === "Enter" && event.shiftKey) {
        event.preventDefault();
        if (items.length >= MAX_LIST_ITEMS) {
            return;
        }
        const itemField = items[itemIndex];
        const depth = readListItemDepth(itemField);
        const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (itemField));
        const insertAt = memberIndex === -1 ? block.children.length : memberIndex + 1;
        block.children.splice(insertAt, 0, {
            arguments: [
                { kind: "bare", value: String(depth) },
                { kind: "quoted", value: "" },
            ],
            kind: "field",
            name: "item",
        });
        nom.onDirtyChange?.();
        nom.onRerender?.({ entryIndex: itemIndex + 1, field: "text" });
        return;
    }
    if (
        event.key === "Backspace" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        textInput.value.length === 0 &&
        (textInput.selectionStart ?? 0) === 0 &&
        (textInput.selectionEnd ?? 0) === 0
    ) {
        const depth = readListItemDepth(items[itemIndex]);
        if (depth > MIN_LIST_DEPTH) {
            event.preventDefault();
            outdentListItemSubtree(items, itemIndex);
            nom.onDirtyChange?.();
            nom.onRerender?.({ entryIndex: itemIndex, field: "text" });
            return;
        }
        if (items.length > 1) {
            event.preventDefault();
            if (removeListItemAndNormalize(block, items, itemIndex)) {
                nom.onDirtyChange?.();
                nom.onRerender?.({ entryIndex: Math.max(0, itemIndex - 1), field: "text" });
            }
        }
    }
}

/**
 * Increments the nesting depth of `items[itemIndex]` and its contiguous deeper descendants by `+1`
 * (clamped at `MAX_LIST_DEPTH`).
 * @param {Array<NomField>} items All `item` fields inside the list block.
 * @param {number} itemIndex Zero-based root item index.
 */
function indentListItemSubtree(items, itemIndex) {
    const baseDepth = readListItemDepth(items[itemIndex]);
    setListItemDepth(items[itemIndex], Math.min(MAX_LIST_DEPTH, baseDepth + 1));
    for (let cursor = itemIndex + 1; cursor < items.length; cursor += 1) {
        const childDepth = readListItemDepth(items[cursor]);
        if (childDepth <= baseDepth) {
            break;
        }
        setListItemDepth(items[cursor], Math.min(MAX_LIST_DEPTH, childDepth + 1));
    }
}

/**
 * Decrements the nesting depth of `items[itemIndex]` and its contiguous deeper descendants by `-1`
 * (clamped at `MIN_LIST_DEPTH`).
 * @param {Array<NomField>} items All `item` fields inside the list block.
 * @param {number} itemIndex Zero-based root item index.
 */
function outdentListItemSubtree(items, itemIndex) {
    const baseDepth = readListItemDepth(items[itemIndex]);
    if (baseDepth <= MIN_LIST_DEPTH) {
        return;
    }
    setListItemDepth(items[itemIndex], baseDepth - 1);
    for (let cursor = itemIndex + 1; cursor < items.length; cursor += 1) {
        const childDepth = readListItemDepth(items[cursor]);
        if (childDepth <= baseDepth) {
            break;
        }
        setListItemDepth(items[cursor], Math.max(MIN_LIST_DEPTH, childDepth - 1));
    }
}

/**
 * Reads and clamps an `item` field's integer nesting depth into `[MIN_LIST_DEPTH, MAX_LIST_DEPTH]`.
 * @param {NomField | null | undefined} itemField Target `item` field AST node.
 * @returns {number}
 */
function readListItemDepth(itemField) {
    const rawValue = itemField?.arguments?.[0]?.value ?? "0";
    const parsed = Number.parseInt(rawValue, 10);
    if (!Number.isSafeInteger(parsed) || String(parsed) !== rawValue) {
        return MIN_LIST_DEPTH;
    }
    return Math.max(MIN_LIST_DEPTH, Math.min(MAX_LIST_DEPTH, parsed));
}

/**
 * Removes `items[itemIndex]` from `block.children` and promotes its contiguous deeper subtree
 * uniformly so sibling and descendant relationships remain intact.
 * @param {NomBlock} block Mutable list block AST.
 * @param {Array<NomField>} items Snapshot of `item` fields prior to removal.
 * @param {number} itemIndex Zero-based index into `items`.
 * @returns {boolean}
 */
function removeListItemAndNormalize(block, items, itemIndex) {
    const targetField = items[itemIndex];
    if (!targetField) {
        return false;
    }
    const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (targetField));
    if (memberIndex === -1) {
        return false;
    }
    const removedDepth = readListItemDepth(targetField);
    block.children.splice(memberIndex, 1);

    const nextIndex = itemIndex + 1;
    if (nextIndex >= items.length) {
        return true;
    }
    const firstChildDepth = readListItemDepth(items[nextIndex]);
    if (firstChildDepth <= removedDepth) {
        return true;
    }
    const previousDepth = itemIndex > 0 ? readListItemDepth(items[itemIndex - 1]) : -1;
    const shift = Math.max(1, firstChildDepth - (previousDepth + 1));
    for (let cursor = nextIndex; cursor < items.length; cursor += 1) {
        const childDepth = readListItemDepth(items[cursor]);
        if (childDepth <= removedDepth) {
            break;
        }
        setListItemDepth(items[cursor], Math.max(MIN_LIST_DEPTH, childDepth - shift));
    }
    return true;
}

/**
 * Resolves the canonical list style (`"ordered"` or `"unordered"`) from `block`.
 * @param {NomBlock | null | undefined} block List block AST node.
 * @returns {"ordered" | "unordered"}
 */
function resolveListStyle(block) {
    return getBlockFieldString(block, "style", "unordered") === "ordered" ? "ordered" : "unordered";
}

/**
 * Writes an integer depth token into `itemField.arguments[0]`, preserving `arguments[1]`.
 * @param {NomField} itemField Target `item` field AST node.
 * @param {number} depth Clamped nesting depth (`0..=6`).
 */
function setListItemDepth(itemField, depth) {
    ensureListFieldArgs(itemField);
    itemField.arguments[0] = { kind: "bare", value: String(depth) };
}
