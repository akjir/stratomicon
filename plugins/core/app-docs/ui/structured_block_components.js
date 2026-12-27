// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.4.0` structured building block Web Component renderer (`properties`).
 */

import {
    attachInlineKeyHandlers,
    preventMouseDownFocusLoss,
    resolveEntityLookup,
} from "./block_ui_helpers.js";
import { hasSelectedText, renderInlineFragment } from "./inline.js";
import { getBlockDirectFields, isValidDirectiveName } from "./nom_ast_helpers.js";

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
    if (tracker.focusTarget !== null) {
        nom.onRegisterFocusTarget?.(tracker.focusTarget);
    }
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
            nom.onRerender?.(null);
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
