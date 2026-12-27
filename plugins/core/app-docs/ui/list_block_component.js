// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.4.0` `<stratomicon-list-block>` Web Component renderer and pure
 * heterogeneous list nesting, Doc2Flow marker computation, live checkbox toggle, and plain-text
 * copy helpers (`STRAT-DOC 0.3.0`).
 */

import {
    attachInlineKeyHandlers,
    bindInlineEditTrigger,
    preventMouseDownFocusLoss,
    resolveEntityLookup,
} from "./block_ui_helpers.js";
import { inlineToDisplayText, renderInlineFragment } from "./inline.js";
import { cloneNomAst, getBlockFieldsByName } from "./nom_ast_helpers.js";

/**
 * @typedef {"bullet" | "checked" | "ordered" | "unchecked"} ListItemKind
 * @typedef {{
 *   generation: number,
 *   isDisposed: boolean,
 *   itemVersions: Map<number, number>,
 *   liveBlock: NomBlock | null,
 * }} ListHostState
 * @typedef {{
 *   depth: number,
 *   kind: ListItemKind,
 *   marker: string | null,
 * }} ListRowVisual
 */

export const MAX_LIST_DEPTH = 6;
export const MAX_LIST_ITEMS = 256;
export const MIN_LIST_DEPTH = 0;

const ITEM_KIND_OPTIONS = Object.freeze([
    Object.freeze({ label: "Bullet", value: "bullet" }),
    Object.freeze({ label: "Numbered", value: "ordered" }),
    Object.freeze({ label: "Task", value: "task" }),
]);
/** @type {WeakMap<HTMLElement, ListHostState>} */
const LIST_HOST_STATES = new WeakMap();
/** @type {ReadonlyArray<Readonly<{ ariaLabel: string, kind: "bullet" | "ordered" | "unchecked", label: string }>>} */
const QUICK_ADD_KINDS = Object.freeze([
    Object.freeze({ ariaLabel: "Add bullet item", kind: "bullet", label: "+ Bullet" }),
    Object.freeze({ ariaLabel: "Add numbered item", kind: "ordered", label: "+ Numbered" }),
    Object.freeze({ ariaLabel: "Add task item", kind: "unchecked", label: "+ Task" }),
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
const VALID_ITEM_KINDS = new Set(["bullet", "checked", "ordered", "unchecked"]);

/**
 * Disposes tracked live checkbox toggle state when `<stratomicon-list-block>` unmounts.
 * @param {HTMLElement} host Custom element host node.
 */
export function disposeListBlockHost(host) {
    const state = LIST_HOST_STATES.get(host);
    if (!state) {
        return;
    }
    state.isDisposed = true;
    state.generation += 1;
    state.liveBlock = null;
    state.itemVersions.clear();
    LIST_HOST_STATES.delete(host);
}

/**
 * Formats a unified `list` block into indented plain display text with resolved interlink labels,
 * Doc2Flow hierarchical ordered markers, and Markdown task syntax (`- [ ]` / `- [x]`).
 * @param {NomBlock} block List block AST node.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {string}
 */
export function formatListBlockDisplayText(block, entityLookup) {
    const items = getBlockFieldsByName(block, "item");
    if (items.length === 0) {
        return "";
    }
    const visuals = computeListRowVisuals(items);
    /** @type {Array<string>} */
    const lines = [];

    for (let index = 0; index < items.length; index += 1) {
        const { depth, kind, marker } = visuals[index];
        const displayText = inlineToDisplayText(readListItemText(items[index]), entityLookup);
        const indent = "  ".repeat(depth);
        if (kind === "ordered") {
            lines.push(`${indent}${marker ?? "1."} ${displayText}`.trimEnd());
        } else if (kind === "checked") {
            lines.push(`${indent}- [x] ${displayText}`.trimEnd());
        } else if (kind === "unchecked") {
            lines.push(`${indent}- [ ] ${displayText}`.trimEnd());
        } else {
            lines.push(`${indent}- ${displayText}`.trimEnd());
        }
    }
    return lines.join("\n");
}

/**
 * Renders the `<stratomicon-list-block>` resting heterogeneous list or inline item editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderListBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    const hostState = getOrCreateListHostState(host);
    hostState.isDisposed = false;
    hostState.generation += 1;
    hostState.itemVersions.clear();
    const renderGeneration = hostState.generation;

    if (!block) {
        hostState.liveBlock = null;
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        hostState.liveBlock = null;
        host.replaceChildren(buildListBlockEditor(documentObject, block, nom));
        return;
    }
    hostState.liveBlock = cloneNomAst(block);
    host.replaceChildren(
        buildListBlockResting(documentObject, block, nom, hostState, renderGeneration)
    );
}

/**
 * Appends a new typed `item` row to `block` inheriting the last item's depth when present.
 * @param {NomBlock} block Mutable list block AST.
 * @param {"bullet" | "ordered" | "unchecked"} itemKind New item kind.
 * @param {NomHandlerViewContext} nom Block view context.
 */
function appendQuickAddListItem(block, itemKind, nom) {
    const liveItems = getBlockFieldsByName(block, "item");
    if (liveItems.length >= MAX_LIST_ITEMS) {
        return;
    }
    const nextDepth =
        liveItems.length > 0 ? readListItemDepth(liveItems[liveItems.length - 1]) : MIN_LIST_DEPTH;
    block.children.push({
        arguments: [
            { kind: "bare", value: String(nextDepth) },
            { kind: "bare", value: itemKind },
            { kind: "quoted", value: "" },
        ],
        kind: "field",
        name: "item",
    });
    nom.onDirtyChange?.();
    nom.onRerender?.({ entryIndex: liveItems.length, field: "text" });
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
 * Builds the inline editor for a unified `list` block (`item <depth> <kind> "<text>"`),
 * preserving all unrecognized fields and nested sub-blocks untouched (`NOM-EXT-001`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable list block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildListBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const controlsRow = documentObject.createElement("div");
    controlsRow.className = "list-controls-row";
    const hint = documentObject.createElement("span");
    hint.className = "muted-note list-editor-hint";
    hint.textContent = "Tab / Shift+Tab to indent, Shift+Enter to add item";
    controlsRow.appendChild(hint);
    wrapper.appendChild(controlsRow);

    const items = getBlockFieldsByName(block, "item");
    const visuals = computeListRowVisuals(items);
    /** @type {{ focusTarget: HTMLElement | null, lastFocusedInput: HTMLInputElement | null }} */
    const tracker = { focusTarget: null, lastFocusedInput: null };

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        wrapper.appendChild(
            buildListEditorRow(
                documentObject,
                block,
                items,
                itemIndex,
                visuals[itemIndex],
                nom,
                tracker
            )
        );
    }

    const { firstAddButton, footerRow } = buildListQuickAddRow(documentObject, block, items, nom);
    wrapper.appendChild(footerRow);

    nom.onRegisterFormatHandler?.((formatKind) => {
        if (tracker.lastFocusedInput !== null) {
            nom.onApplyFormat?.(tracker.lastFocusedInput, formatKind);
        }
    });
    const resolvedFocusTarget = tracker.focusTarget ?? firstAddButton;
    if (resolvedFocusTarget !== null) {
        nom.onRegisterFocusTarget?.(resolvedFocusTarget);
    }
    return wrapper;
}

/**
 * Builds the resting heterogeneous list with aligned markers, vertical indent guides, and live
 * task checkboxes in Display and Edit modes without mutating stored AST.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block List block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {ListHostState} hostState Live per-host toggle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLDivElement}
 */
function buildListBlockResting(documentObject, block, nom, hostState, renderGeneration) {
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

    const visuals = computeListRowVisuals(items);
    const listRoot = documentObject.createElement("ul");
    listRoot.className = "list-block-list";
    listRoot.setAttribute("role", "list");

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        listRoot.appendChild(
            buildRestingListRow(
                documentObject,
                items[itemIndex],
                itemIndex,
                visuals[itemIndex],
                readOnly,
                lookup,
                renderOptions,
                nom,
                hostState,
                renderGeneration
            )
        );
    }
    container.appendChild(listRoot);
    return container;
}

/**
 * Builds the live left marker slot for an editable list row (bullet, ordered numeral, or checkbox).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLDivElement} row Enclosing editor row element.
 * @param {NomField} itemField Target `item` field AST.
 * @param {ListRowVisual} visual Computed row visual descriptor.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLSpanElement}
 */
function buildListEditorMarker(documentObject, row, itemField, visual, nom) {
    const marker = documentObject.createElement("span");
    if (isTaskItemKind(visual.kind)) {
        marker.className = "list-editor-marker list-editor-marker-checkbox";
        const checkbox = documentObject.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "checkbox-control";
        checkbox.checked = visual.kind === "checked";
        checkbox.setAttribute("aria-label", "Toggle list task");
        checkbox.addEventListener("change", () => {
            ensureListFieldArgs(itemField);
            const nextKind = checkbox.checked ? "checked" : "unchecked";
            itemField.arguments[1] = { kind: "bare", value: nextKind };
            row.dataset.listKind = nextKind;
            row.classList.toggle("list-editor-row-done", checkbox.checked);
            nom.onDirtyChange?.();
        });
        marker.appendChild(checkbox);
        return marker;
    }
    marker.className = "list-editor-marker";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = visual.marker ?? UNORDERED_MARKERS[0];
    return marker;
}

/**
 * Builds one editable indented list item row bound to `items[itemIndex]`.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Enclosing list block AST.
 * @param {Array<NomField>} items All `item` fields inside `block`.
 * @param {number} itemIndex Zero-based index into `items`.
 * @param {ListRowVisual} visual Computed depth, kind, and marker for `itemIndex`.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ focusTarget: HTMLElement | null, lastFocusedInput: HTMLInputElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildListEditorRow(documentObject, block, items, itemIndex, visual, nom, tracker) {
    const itemField = items[itemIndex];
    const depth = readListItemDepth(itemField);
    const kind = visual.kind;
    const canOutdent = depth > MIN_LIST_DEPTH;
    const canIndent = canIndentListItem(items, itemIndex);

    const row = documentObject.createElement("div");
    row.className =
        kind === "checked"
            ? "field-row list-editor-row list-editor-row-done"
            : "field-row list-editor-row";
    row.dataset.listDepth = String(depth);
    row.dataset.listKind = kind;
    row.style?.setProperty?.("--list-depth", String(depth));

    row.appendChild(buildListEditorMarker(documentObject, row, itemField, visual, nom));

    const kindSelect = documentObject.createElement("select");
    kindSelect.className = "select-input list-item-kind-select";
    kindSelect.setAttribute("aria-label", "List item type");
    const activeOptionValue = toEditorKindOptionValue(kind);
    for (const optionSpec of ITEM_KIND_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = activeOptionValue === optionSpec.value;
        kindSelect.appendChild(option);
    }
    kindSelect.value = activeOptionValue;
    kindSelect.addEventListener("change", () => {
        ensureListFieldArgs(itemField);
        const currentKind = readListItemKind(itemField);
        /** @type {ListItemKind} */
        let nextKind = "bullet";
        if (kindSelect.value === "ordered") {
            nextKind = "ordered";
        } else if (kindSelect.value === "task") {
            nextKind = isTaskItemKind(currentKind) ? currentKind : "unchecked";
        }
        itemField.arguments[1] = { kind: "bare", value: nextKind };
        nom.onDirtyChange?.();
        nom.onRerender?.({ entryIndex: itemIndex, field: "kind" });
    });
    row.appendChild(kindSelect);

    const textInput = documentObject.createElement("input");
    textInput.type = "text";
    textInput.className = "text-input";
    textInput.placeholder = "List item (supports **bold** and [[entityId]])";
    textInput.setAttribute("aria-label", "List item text");
    textInput.value = readListItemText(itemField);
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
        itemField.arguments[2] = { kind: "quoted", value: nextValue };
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

    if (tracker.focusTarget === null) {
        tracker.focusTarget = textInput;
    }
    if (tracker.lastFocusedInput === null) {
        tracker.lastFocusedInput = textInput;
    }
    if (nom.focusHint?.entryIndex === itemIndex) {
        tracker.focusTarget = nom.focusHint.field === "kind" ? kindSelect : textInput;
        tracker.lastFocusedInput = textInput;
    }
    return row;
}

/**
 * Builds the quick-add footer row (`+ Bullet`, `+ Numbered`, `+ Task`) for the list editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable list block AST.
 * @param {Array<NomField>} items Snapshot of `item` fields inside `block`.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {{ firstAddButton: HTMLButtonElement | null, footerRow: HTMLDivElement }}
 */
function buildListQuickAddRow(documentObject, block, items, nom) {
    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group list-quick-add-row";
    const isAtCapacity = items.length >= MAX_LIST_ITEMS;
    /** @type {HTMLButtonElement | null} */
    let firstAddButton = null;

    for (const spec of QUICK_ADD_KINDS) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-xs btn-subtle";
        button.textContent = spec.label;
        button.dataset.listAddKind = spec.kind;
        button.setAttribute("aria-label", spec.ariaLabel);
        button.disabled = isAtCapacity;
        preventMouseDownFocusLoss(button);
        button.addEventListener("click", () => {
            appendQuickAddListItem(block, spec.kind, nom);
        });
        if (firstAddButton === null) {
            firstAddButton = button;
        }
        footerRow.appendChild(button);
    }
    return { firstAddButton, footerRow };
}

/**
 * Builds one resting list `<li>` with aligned marker or live checkbox, vertical indent guide,
 * inline-formatted text, and Edit-mode click-to-edit trigger.
 * @param {Document} documentObject DOM document factory.
 * @param {NomField} itemField Target `item` field AST.
 * @param {number} itemIndex Zero-based item index.
 * @param {ListRowVisual} visual Computed depth, kind, and marker for `itemIndex`.
 * @param {boolean} readOnly True in Display mode.
 * @param {Map<string, EntitySummary>} lookup Indexed entity lookup map.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink?: NomHandlerViewContext["onOpenExternalLink"] | null }} renderOptions Inline render options.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {ListHostState} hostState Per-host live checkbox state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLLIElement}
 */
function buildRestingListRow(
    documentObject,
    itemField,
    itemIndex,
    visual,
    readOnly,
    lookup,
    renderOptions,
    nom,
    hostState,
    renderGeneration
) {
    const { depth, kind, marker } = visual;
    const isDone = kind === "checked";
    const listRow = documentObject.createElement("li");
    listRow.className = isDone ? "list-block-row list-block-row-done" : "list-block-row";
    listRow.dataset.listDepth = String(depth);
    listRow.dataset.listKind = kind;
    if (depth > 0) {
        listRow.style?.setProperty?.("--list-depth", String(depth));
    }

    const markerSpan = documentObject.createElement("span");
    if (isTaskItemKind(kind)) {
        markerSpan.className = "list-block-marker list-block-marker-checkbox";
        const checkbox = documentObject.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "checkbox-control";
        checkbox.checked = isDone;
        checkbox.setAttribute("aria-label", "Toggle list task");
        checkbox.addEventListener("click", (event) => event.stopPropagation());
        checkbox.addEventListener("change", () => {
            handleRestingListCheckboxToggle(
                checkbox,
                listRow,
                itemIndex,
                nom,
                hostState,
                renderGeneration
            );
        });
        markerSpan.appendChild(checkbox);
    } else if (kind === "ordered") {
        markerSpan.className = "list-block-marker list-block-marker-ordered";
        markerSpan.setAttribute("aria-hidden", "true");
        markerSpan.textContent = marker ?? "1.";
    } else {
        markerSpan.className = "list-block-marker list-block-marker-bullet";
        markerSpan.setAttribute("aria-hidden", "true");
        markerSpan.textContent = marker ?? UNORDERED_MARKERS[0];
    }
    listRow.appendChild(markerSpan);

    const itemText = readListItemText(itemField);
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
    listRow.appendChild(textSpan);
    return listRow;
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
 * Computes effective clamped depths, normalized item kinds, and Doc2Flow hierarchical markers
 * across all rows in a single `O(N)` pass. Ordered sibling counters survive nested children of
 * any kind and reset when a non-ordered sibling occurs at the same depth.
 * @param {Array<NomField>} items All `item` fields inside the list block.
 * @returns {Array<ListRowVisual>}
 */
function computeListRowVisuals(items) {
    /** @type {Array<ListRowVisual>} */
    const visuals = new Array(items.length);
    /** @type {Array<number>} */
    const orderedCounters = [];
    let previousDepth = -1;

    for (let index = 0; index < items.length; index += 1) {
        const itemField = items[index];
        const depth = clampEffectiveDepth(readListItemDepth(itemField), previousDepth);
        if (depth < previousDepth) {
            orderedCounters.length = depth + 1;
        } else if (depth > previousDepth) {
            orderedCounters.length = depth + 1;
            orderedCounters[depth] = 0;
        }

        const kind = readListItemKind(itemField);
        /** @type {string | null} */
        let marker = null;
        if (kind === "ordered") {
            orderedCounters[depth] = (orderedCounters[depth] ?? 0) + 1;
            marker = formatOrderedMarker(depth, orderedCounters[depth]);
        } else {
            orderedCounters[depth] = 0;
            if (kind === "bullet") {
                marker = UNORDERED_MARKERS[depth % UNORDERED_MARKERS.length];
            }
        }

        visuals[index] = { depth, kind, marker };
        previousDepth = depth;
    }
    return visuals;
}

/**
 * Ensures a `list` `item` field always carries `[intDepthToken, enumKindToken, stringTextToken]`.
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
        itemField.arguments[1] = { kind: "bare", value: "bullet" };
    }
    if (!itemField.arguments[2]) {
        itemField.arguments[2] = { kind: "quoted", value: "" };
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
 * Formats an ordered marker following Doc2Flow's `depth % 3` (`decimal`, `lower-alpha`, `lower-roman`) cycle.
 * @param {number} depth Zero-based effective nesting depth.
 * @param {number} count One-based ordinal at `depth`.
 * @returns {string}
 */
function formatOrderedMarker(depth, count) {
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
 * Returns or initializes per-host live checkbox tracking state for a `<stratomicon-list-block>`.
 * @param {HTMLElement} host Custom element host node.
 * @returns {ListHostState}
 */
function getOrCreateListHostState(host) {
    let state = LIST_HOST_STATES.get(host);
    if (!state) {
        state = {
            generation: 0,
            isDisposed: false,
            itemVersions: new Map(),
            liveBlock: null,
        };
        LIST_HOST_STATES.set(host, state);
    }
    return state;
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
        if (getBlockFieldsByName(block, "item").length >= MAX_LIST_ITEMS) {
            return;
        }
        const itemField = items[itemIndex];
        const depth = readListItemDepth(itemField);
        const nextKind = spawnKindForItem(readListItemKind(itemField));
        const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (itemField));
        const insertAt = memberIndex === -1 ? block.children.length : memberIndex + 1;
        block.children.splice(insertAt, 0, {
            arguments: [
                { kind: "bare", value: String(depth) },
                { kind: "bare", value: nextKind },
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
 * Applies an optimistic resting task toggle against `hostState.liveBlock` (preserving rapid
 * multi-item toggles) and reverts checkbox state, kind dataset, and done class if `onMutateBlock`
 * throws, returns `false`, or returns a rejected/`false` Promise.
 * @param {HTMLInputElement} checkbox Target checkbox element.
 * @param {HTMLLIElement} listRow Parent list row `<li>`.
 * @param {number} itemIndex Zero-based item index.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {ListHostState} hostState Per-host live toggle state.
 * @param {number} renderGeneration Active render generation token.
 */
function handleRestingListCheckboxToggle(
    checkbox,
    listRow,
    itemIndex,
    nom,
    hostState,
    renderGeneration
) {
    if (hostState.isDisposed || hostState.generation !== renderGeneration || !hostState.liveBlock) {
        return;
    }
    const liveItems = getBlockFieldsByName(hostState.liveBlock, "item");
    const targetItem = liveItems[itemIndex];
    if (!targetItem) {
        return;
    }
    ensureListFieldArgs(targetItem);
    const previousKind = readListItemKind(targetItem);
    if (!isTaskItemKind(previousKind)) {
        return;
    }
    const previousChecked = previousKind === "checked";
    const nextChecked = !previousChecked;
    const nextKind = nextChecked ? "checked" : "unchecked";
    const toggleVersion = (hostState.itemVersions.get(itemIndex) ?? 0) + 1;
    hostState.itemVersions.set(itemIndex, toggleVersion);

    targetItem.arguments[1] = { kind: "bare", value: nextKind };
    checkbox.checked = nextChecked;
    listRow.dataset.listKind = nextKind;
    listRow.classList.toggle("list-block-row-done", nextChecked);

    const revertToggle = () => {
        if (
            hostState.isDisposed ||
            hostState.generation !== renderGeneration ||
            hostState.itemVersions.get(itemIndex) !== toggleVersion
        ) {
            return;
        }
        targetItem.arguments[1] = { kind: "bare", value: previousKind };
        checkbox.checked = previousChecked;
        listRow.dataset.listKind = previousKind;
        listRow.classList.toggle("list-block-row-done", previousChecked);
    };

    const payload = cloneNomAst(hostState.liveBlock);
    /** @type {unknown} */
    let mutationResult;
    try {
        mutationResult = nom.onMutateBlock?.(payload);
    } catch {
        revertToggle();
        return;
    }
    if (mutationResult === false) {
        revertToggle();
        return;
    }
    if (
        mutationResult !== null &&
        typeof mutationResult === "object" &&
        typeof (/** @type {{ then?: unknown }} */ (mutationResult).then) === "function"
    ) {
        void /** @type {Promise<unknown>} */ (mutationResult).then(
            (resolved) => {
                if (resolved === false) {
                    revertToggle();
                }
            },
            () => {
                revertToggle();
            }
        );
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
 * Returns true when `kind` represents a checkable task item (`"unchecked"` or `"checked"`).
 * @param {ListItemKind} kind Normalized list item kind.
 * @returns {boolean}
 */
function isTaskItemKind(kind) {
    return kind === "unchecked" || kind === "checked";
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
 * Reads and validates an `item` field's kind enum (`"bullet"`, `"ordered"`, `"unchecked"`, `"checked"`).
 * @param {NomField | null | undefined} itemField Target `item` field AST node.
 * @returns {ListItemKind}
 */
function readListItemKind(itemField) {
    const rawKind = itemField?.arguments?.[1]?.value ?? "bullet";
    return VALID_ITEM_KINDS.has(rawKind) ? /** @type {ListItemKind} */ (rawKind) : "bullet";
}

/**
 * Reads an `item` field's inline-formatted text string from `arg 3`.
 * @param {NomField | null | undefined} itemField Target `item` field AST node.
 * @returns {string}
 */
function readListItemText(itemField) {
    return itemField?.arguments?.[2]?.value ?? "";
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
 * Writes a clamped integer depth token onto `itemField` without disturbing kind or text arguments.
 * @param {NomField} itemField Target `item` field AST node.
 * @param {number} nextDepth Clamped depth in `[MIN_LIST_DEPTH, MAX_LIST_DEPTH]`.
 */
function setListItemDepth(itemField, nextDepth) {
    ensureListFieldArgs(itemField);
    itemField.arguments[0] = {
        kind: "bare",
        value: String(Math.max(MIN_LIST_DEPTH, Math.min(MAX_LIST_DEPTH, nextDepth))),
    };
}

/**
 * Resolves the kind inherited by a newly spawned sibling row (`checked` spawns `"unchecked"`).
 * @param {ListItemKind} sourceKind Active row's item kind.
 * @returns {"bullet" | "ordered" | "unchecked"}
 */
function spawnKindForItem(sourceKind) {
    if (sourceKind === "ordered") {
        return "ordered";
    }
    if (isTaskItemKind(sourceKind)) {
        return "unchecked";
    }
    return "bullet";
}

/**
 * Maps a stored `ListItemKind` to the 3-way inline editor type selector value.
 * @param {ListItemKind} kind Stored list item kind.
 * @returns {"bullet" | "ordered" | "task"}
 */
function toEditorKindOptionValue(kind) {
    if (kind === "ordered") {
        return "ordered";
    }
    if (isTaskItemKind(kind)) {
        return "task";
    }
    return "bullet";
}
