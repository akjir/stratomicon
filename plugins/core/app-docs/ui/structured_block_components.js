// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.4.0` structured building block Web Component renderers
 * (`properties` and `checklist`).
 */

import {
    attachInlineKeyHandlers,
    bindInlineEditTrigger,
    preventMouseDownFocusLoss,
    resolveEntityLookup,
} from "./block_ui_helpers.js";
import { hasSelectedText, renderInlineFragment } from "./inline.js";
import {
    cloneNomAst,
    getBlockDirectFields,
    getBlockFieldsByName,
    isValidDirectiveName,
} from "./nom_ast_helpers.js";

/**
 * @typedef {{
 *   generation: number,
 *   isDisposed: boolean,
 *   itemVersions: Map<number, number>,
 *   liveBlock: NomBlock | null,
 * }} ChecklistHostState
 */

/** @type {WeakMap<HTMLElement, ChecklistHostState>} */
const CHECKLIST_HOST_STATES = new WeakMap();

/**
 * Disposes tracked live checklist toggle state when `<stratomicon-checklist-block>` unmounts.
 * @param {HTMLElement} host Custom element host node.
 */
export function disposeChecklistBlockHost(host) {
    const state = CHECKLIST_HOST_STATES.get(host);
    if (!state) {
        return;
    }
    state.isDisposed = true;
    state.generation += 1;
    state.liveBlock = null;
    state.itemVersions.clear();
    CHECKLIST_HOST_STATES.delete(host);
}

/**
 * Renders the `<stratomicon-checklist-block>` resting interactive checklist or inline item editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderChecklistBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    const hostState = getOrCreateChecklistHostState(host);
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
        host.replaceChildren(buildChecklistBlockEditor(documentObject, block, nom));
        return;
    }
    hostState.liveBlock = cloneNomAst(block);
    host.replaceChildren(
        buildChecklistBlockResting(documentObject, block, nom, hostState, renderGeneration)
    );
}

/**
 * Renders the `<stratomicon-properties-block>` resting grid or inline key-value editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderPropertiesBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildPropertiesBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildPropertiesBlockResting(documentObject, block, nom));
}

/**
 * Builds the inline editor for a `checklist` block (`item <bool> "<text>"`), preserving all
 * non-`item` fields and nested sub-blocks untouched.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable checklist block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildChecklistBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";
    const items = getBlockFieldsByName(block, "item");
    const tracker = { focusTarget: null, lastFocusedInput: null };

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        wrapper.appendChild(
            buildChecklistEditorRow(documentObject, block, items[itemIndex], itemIndex, nom, tracker)
        );
    }

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add item";
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        block.children.push({
            arguments: [
                { kind: "bare", value: "false" },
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
    nom.onRegisterFocusTarget?.(tracker.focusTarget ?? addButton);
    return wrapper;
}

/**
 * Builds the minimal resting `checklist` view with live checkboxes in Display and Edit modes.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Checklist block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {ChecklistHostState} hostState Live per-host toggle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLDivElement}
 */
function buildChecklistBlockResting(documentObject, block, nom, hostState, renderGeneration) {
    const readOnly = Boolean(nom.readOnly);
    const lookup = resolveEntityLookup(nom);
    const renderOptions = {
        globalObject: nom.globalObject ?? null,
        onOpenExternalLink: nom.onOpenExternalLink ?? null,
    };
    const container = documentObject.createElement("div");
    container.className = "checklist-container";

    const items = getBlockFieldsByName(block, "item");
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
    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        list.appendChild(
            buildRestingChecklistRow(
                documentObject,
                items[itemIndex],
                itemIndex,
                readOnly,
                lookup,
                renderOptions,
                nom,
                hostState,
                renderGeneration
            )
        );
    }
    container.appendChild(list);
    return container;
}

/**
 * Builds one editable checklist item row bound directly to a `NomField` (`item <bool> "<text>"`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Enclosing checklist block AST.
 * @param {NomField} itemField Target `item` field member.
 * @param {number} itemIndex Zero-based item index among `item` fields.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ focusTarget: HTMLElement | null, lastFocusedInput: HTMLInputElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildChecklistEditorRow(documentObject, block, itemField, itemIndex, nom, tracker) {
    const itemBox = documentObject.createElement("div");
    itemBox.className = "field-stack-compact";
    const row = documentObject.createElement("div");
    row.className = "field-row";

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox-control";
    checkbox.checked = itemField.arguments?.[0]?.value === "true";
    checkbox.setAttribute("aria-label", "Toggle checklist item");
    checkbox.addEventListener("change", () => {
        ensureChecklistFieldArgs(itemField);
        itemField.arguments[0] = { kind: "bare", value: checkbox.checked ? "true" : "false" };
        nom.onDirtyChange?.();
    });
    row.appendChild(checkbox);

    const textInput = documentObject.createElement("input");
    textInput.type = "text";
    textInput.className = "text-input";
    textInput.placeholder = "Checklist item (supports **bold** and [[entityId]])";
    textInput.setAttribute("aria-label", "Checklist item text");
    textInput.value = itemField.arguments?.[1]?.value ?? "";
    row.appendChild(textInput);

    const removeButton = buildRowRemoveButton(documentObject, "Remove checklist item", () => {
        const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (itemField));
        if (memberIndex !== -1) {
            block.children.splice(memberIndex, 1);
            nom.onDirtyChange?.();
            nom.onRerender?.(itemIndex > 0 ? { entryIndex: itemIndex - 1, field: "text" } : null);
        }
    });
    row.appendChild(removeButton);
    itemBox.appendChild(row);

    const updateText = (nextValue) => {
        ensureChecklistFieldArgs(itemField);
        itemField.arguments[1] = { kind: "quoted", value: nextValue };
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(textInput, updateText);
    textInput.addEventListener("focus", () => {
        tracker.lastFocusedInput = textInput;
    });
    textInput.addEventListener("input", () => updateText(textInput.value));
    attachInlineKeyHandlers(textInput, false, nom);
    textInput.addEventListener("keydown", (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Enter" && event.shiftKey) {
            event.preventDefault();
            const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (itemField));
            const insertAt = memberIndex === -1 ? block.children.length : memberIndex + 1;
            block.children.splice(insertAt, 0, {
                arguments: [
                    { kind: "bare", value: "false" },
                    { kind: "quoted", value: "" },
                ],
                kind: "field",
                name: "item",
            });
            nom.onDirtyChange?.();
            nom.onRerender?.({ entryIndex: itemIndex + 1, field: "text" });
        }
    });

    if (tracker.focusTarget === null || nom.focusHint?.entryIndex === itemIndex) {
        tracker.focusTarget = textInput;
        tracker.lastFocusedInput = textInput;
    }
    return itemBox;
}

/**
 * Builds the inline editor for a `properties` block (`any_field <key> "<value>"`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable properties block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildPropertiesBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";
    const entries = getBlockDirectFields(block);
    const tracker = { focusTarget: null, lastFocusedValueInput: null };

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        wrapper.appendChild(
            buildPropertyEditorRow(documentObject, block, entries[entryIndex], entryIndex, nom, tracker)
        );
    }

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add property";
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        block.children.push({
            arguments: [{ kind: "quoted", value: "" }],
            kind: "field",
            name: "",
        });
        nom.onDirtyChange?.();
        nom.onRerender?.({ entryIndex: entries.length, field: "key" });
    });
    footerRow.appendChild(addButton);
    wrapper.appendChild(footerRow);

    nom.onRegisterFormatHandler?.((formatKind) => {
        if (tracker.lastFocusedValueInput !== null) {
            nom.onApplyFormat?.(tracker.lastFocusedValueInput, formatKind);
        }
    });
    nom.onRegisterFocusTarget?.(tracker.focusTarget ?? addButton);
    return wrapper;
}

/**
 * Builds the minimal resting `properties` definition list view.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Properties block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildPropertiesBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const lookup = resolveEntityLookup(nom);
    const renderOptions = {
        globalObject: nom.globalObject ?? null,
        onOpenExternalLink: nom.onOpenExternalLink ?? null,
    };
    const container = documentObject.createElement("div");
    container.className = "properties-container";

    const entries = getBlockDirectFields(block);
    if (entries.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly ? "No properties" : "No properties yet. Click to add...";
        container.appendChild(empty);
        return container;
    }

    const grid = documentObject.createElement("dl");
    grid.className = "properties-grid";
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        const entry = entries[entryIndex];
        const keyNode = documentObject.createElement("dt");
        keyNode.textContent = entry.name;
        if (!readOnly) {
            keyNode.className = "inline-editable-cell";
            keyNode.addEventListener("click", (event) => {
                event.stopPropagation();
                if (hasSelectedText(documentObject, nom.globalObject ?? null)) {
                    return;
                }
                nom.onStartEdit?.({ entryIndex, field: "key" });
            });
        }

        const valueNode = documentObject.createElement("dd");
        const rawValue = entry.arguments?.[0]?.value ?? "";
        if (rawValue.trim().length === 0) {
            const placeholder = documentObject.createElement("span");
            placeholder.className = "inline-placeholder";
            placeholder.textContent = "Empty";
            valueNode.appendChild(placeholder);
        } else {
            valueNode.appendChild(
                renderInlineFragment(
                    documentObject,
                    rawValue,
                    lookup,
                    (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                    renderOptions
                )
            );
        }
        if (!readOnly) {
            valueNode.className = "inline-editable-cell";
            valueNode.addEventListener("click", (event) => {
                event.stopPropagation();
                if (hasSelectedText(documentObject, nom.globalObject ?? null)) {
                    return;
                }
                nom.onStartEdit?.({ entryIndex, field: "value" });
            });
        }
        grid.appendChild(keyNode);
        grid.appendChild(valueNode);
    }
    container.appendChild(grid);
    return container;
}

/**
 * Builds one editable `<key> "<value>"` property row inside a `properties` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Enclosing properties block AST.
 * @param {NomField} entryField Direct field statement.
 * @param {number} entryIndex Zero-based property index.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ focusTarget: HTMLElement | null, lastFocusedValueInput: HTMLInputElement | null }} tracker Focus tracker.
 * @returns {HTMLDivElement}
 */
function buildPropertyEditorRow(documentObject, block, entryField, entryIndex, nom, tracker) {
    const entryContainer = documentObject.createElement("div");
    entryContainer.className = "field-stack-compact";
    const row = documentObject.createElement("div");
    row.className = "field-row";

    const keyInput = documentObject.createElement("input");
    keyInput.type = "text";
    keyInput.className = "text-input prop-key-input";
    keyInput.placeholder = "property_key";
    keyInput.title = "ASCII letters, digits, hyphens, or underscores (starting with a letter or underscore)";
    keyInput.setAttribute("aria-label", "Property key");
    keyInput.value = entryField.name ?? "";
    keyInput.classList.toggle("input-invalid", !isValidDirectiveName(keyInput.value.trim()));
    keyInput.addEventListener("input", () => {
        entryField.name = keyInput.value.trim();
        keyInput.classList.toggle("input-invalid", !isValidDirectiveName(entryField.name));
        nom.onDirtyChange?.();
    });
    attachInlineKeyHandlers(keyInput, false, nom);
    row.appendChild(keyInput);

    const valueInput = documentObject.createElement("input");
    valueInput.type = "text";
    valueInput.className = "text-input";
    valueInput.placeholder = "Value (supports **bold** and [[entityId]])";
    valueInput.setAttribute("aria-label", "Property value");
    valueInput.value = entryField.arguments?.[0]?.value ?? "";
    row.appendChild(valueInput);

    const removeButton = buildRowRemoveButton(documentObject, "Remove property", () => {
        const memberIndex = block.children.indexOf(/** @type {NomBlockMember} */ (entryField));
        if (memberIndex !== -1) {
            block.children.splice(memberIndex, 1);
            nom.onDirtyChange?.();
            nom.onRerender?.(entryIndex > 0 ? { entryIndex: entryIndex - 1, field: "key" } : null);
        }
    });
    row.appendChild(removeButton);
    entryContainer.appendChild(row);

    const updateValue = (nextValue) => {
        entryField.arguments = [{ kind: "quoted", value: nextValue }];
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(valueInput, updateValue);
    valueInput.addEventListener("focus", () => {
        tracker.lastFocusedValueInput = valueInput;
    });
    valueInput.addEventListener("input", () => updateValue(valueInput.value));
    attachInlineKeyHandlers(valueInput, false, nom);

    if (tracker.focusTarget === null) {
        tracker.focusTarget = valueInput;
    }
    if (tracker.lastFocusedValueInput === null) {
        tracker.lastFocusedValueInput = valueInput;
    }
    if (nom.focusHint?.entryIndex === entryIndex) {
        tracker.focusTarget = nom.focusHint?.field === "key" ? keyInput : valueInput;
        tracker.lastFocusedValueInput = valueInput;
    }
    return entryContainer;
}

/**
 * Builds one resting checklist `<li>` with a live checkbox that mutates against the latest live
 * block state (preserving rapid toggles) and reverts if `onMutateBlock` fails or rejects.
 * @param {Document} documentObject DOM document factory.
 * @param {NomField} itemField Target `item` field member.
 * @param {number} itemIndex Zero-based item index.
 * @param {boolean} readOnly Whether Display mode is active.
 * @param {Map<string, EntitySummary>} lookup Indexed entity lookup map.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink?: NomHandlerViewContext["onOpenExternalLink"] | null }} renderOptions Inline render options.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {ChecklistHostState} hostState Live per-host toggle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLLIElement}
 */
function buildRestingChecklistRow(
    documentObject,
    itemField,
    itemIndex,
    readOnly,
    lookup,
    renderOptions,
    nom,
    hostState,
    renderGeneration
) {
    const initialDone = itemField.arguments?.[0]?.value === "true";
    const itemText = itemField.arguments?.[1]?.value ?? "";
    const listItem = documentObject.createElement("li");
    listItem.className = initialDone ? "checklist-row checklist-row-done" : "checklist-row";

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox-control";
    checkbox.checked = initialDone;
    checkbox.setAttribute("aria-label", "Toggle checklist item");
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", () => {
        handleRestingChecklistToggle(
            checkbox,
            listItem,
            itemIndex,
            nom,
            hostState,
            renderGeneration
        );
    });
    listItem.appendChild(checkbox);

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = readOnly ? "checklist-text" : "checklist-text inline-editable-surface";
    if (itemText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = "Empty item";
        labelSpan.appendChild(placeholder);
    } else {
        labelSpan.appendChild(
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
            labelSpan,
            () => nom.onStartEdit?.({ entryIndex: itemIndex, field: "text" }),
            nom.globalObject ?? null
        );
    }
    listItem.appendChild(labelSpan);
    return listItem;
}

/**
 * Builds a compact row removal button that preserves inline focus on mousedown.
 * @param {Document} documentObject DOM document factory.
 * @param {string} ariaLabel Accessible label.
 * @param {() => void} onRemove Click handler.
 * @returns {HTMLButtonElement}
 */
function buildRowRemoveButton(documentObject, ariaLabel, onRemove) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs btn-ghost btn-ghost-danger";
    button.setAttribute("aria-label", ariaLabel);
    button.textContent = "Remove";
    preventMouseDownFocusLoss(button);
    button.addEventListener("click", onRemove);
    return button;
}

/**
 * Ensures a `checklist` `item` field always carries `[boolToken, stringToken]`.
 * @param {NomField} itemField Target `item` field node.
 */
function ensureChecklistFieldArgs(itemField) {
    if (!Array.isArray(itemField.arguments)) {
        itemField.arguments = [];
    }
    if (!itemField.arguments[0]) {
        itemField.arguments[0] = { kind: "bare", value: "false" };
    }
    if (!itemField.arguments[1]) {
        itemField.arguments[1] = { kind: "quoted", value: "" };
    }
}

/**
 * Returns or initializes per-host live toggle tracking state for a `<stratomicon-checklist-block>`.
 * @param {HTMLElement} host Custom element host node.
 * @returns {ChecklistHostState}
 */
function getOrCreateChecklistHostState(host) {
    let state = CHECKLIST_HOST_STATES.get(host);
    if (!state) {
        state = {
            generation: 0,
            isDisposed: false,
            itemVersions: new Map(),
            liveBlock: null,
        };
        CHECKLIST_HOST_STATES.set(host, state);
    }
    return state;
}

/**
 * Applies an optimistic checklist toggle against `hostState.liveBlock` and reverts UI and live state
 * if `nom.onMutateBlock` throws, returns `false`, or returns a rejected/`false` Promise.
 * @param {HTMLInputElement} checkbox Target checkbox element.
 * @param {HTMLLIElement} listItem Parent checklist row `<li>`.
 * @param {number} itemIndex Zero-based item index.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {ChecklistHostState} hostState Per-host live toggle state.
 * @param {number} renderGeneration Active render generation token.
 */
function handleRestingChecklistToggle(
    checkbox,
    listItem,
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
    ensureChecklistFieldArgs(targetItem);
    const previousDone = targetItem.arguments[0]?.value === "true";
    const nextDone = !previousDone;
    const toggleVersion = (hostState.itemVersions.get(itemIndex) ?? 0) + 1;
    hostState.itemVersions.set(itemIndex, toggleVersion);

    targetItem.arguments[0] = { kind: "bare", value: nextDone ? "true" : "false" };
    checkbox.checked = nextDone;
    listItem.classList.toggle("checklist-row-done", nextDone);

    const revertToggle = () => {
        if (
            hostState.isDisposed ||
            hostState.generation !== renderGeneration ||
            hostState.itemVersions.get(itemIndex) !== toggleVersion
        ) {
            return;
        }
        targetItem.arguments[0] = { kind: "bare", value: previousDone ? "true" : "false" };
        checkbox.checked = previousDone;
        listItem.classList.toggle("checklist-row-done", previousDone);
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
