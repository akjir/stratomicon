// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Structured inline building-block editor controls for Display mode.
 */

import {
    MAX_HEADING_LEVEL,
    MAX_NUMBERED_HEADING_LEVEL,
    MAX_QUERY_LIMIT,
    MIN_HEADING_LEVEL,
    MIN_QUERY_LIMIT,
} from "./editor_model.js";
import { isValidIdentifier } from "./inline.js";
import { autoSizeTextarea } from "./views.js";

const CALLOUT_TONE_OPTIONS = [
    { label: "Info", value: "info" },
    { label: "Note", value: "note" },
    { label: "Warning", value: "warn" },
];
const HEADING_LEVEL_OPTIONS = Object.freeze([
    { label: "H1", value: "1" },
    { label: "H2", value: "2" },
    { label: "H3", value: "3" },
    { label: "H4", value: "4" },
    { label: "H5", value: "5" },
    { label: "H6", value: "6" },
]);
const HEADING_NUMBERING_NOTE = "Numbering applies to H1 to H3.";
const QUERY_KIND_OPTIONS = [
    { label: "Any kind", value: "" },
    { label: "Notes only", value: "note" },
    { label: "Templates only", value: "template" },
];

/**
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {{ focusHint?: { entryIndex?: number, field?: string } | null, templates: Array<DocumentSummary> }} BlockEditorOptions
 */

/**
 * Builds the structured inline editor body for one building block and returns its root element, focus target, and active-field format handler.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable draft block DTO.
 * @param {BlockEditorOptions} options Rendering options.
 * @param {AppBaseDisplayCallbacks} callbacks Editor interaction callbacks.
 * @returns {{ applyFormat: ((formatKind: "bold" | "code" | "italic" | "link") => void) | null, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
export function buildBlockEditorBody(documentObject, block, options, callbacks) {
    if (block.type === "heading") {
        return buildHeadingEditor(documentObject, block, callbacks);
    }
    if (block.type === "properties") {
        return buildPropertiesEditor(documentObject, block, options, callbacks);
    }
    if (block.type === "checklist") {
        return buildChecklistEditor(documentObject, block, options, callbacks);
    }
    if (block.type === "callout") {
        return buildCalloutEditor(documentObject, block, options, callbacks);
    }
    if (block.type === "query") {
        return buildQueryEditor(documentObject, block, options, callbacks);
    }
    if (block.type === "custom") {
        return buildCustomEditor(documentObject, block, options, callbacks);
    }
    return buildTextEditor(documentObject, block, callbacks);
}

/**
 * Updates the invalid visual state on an identifier input field.
 * @param {HTMLInputElement} inputElement Target input element.
 * @param {boolean} allowEmpty Whether an empty trimmed value is valid.
 */
function applyIdentifierValidity(inputElement, allowEmpty) {
    const trimmed = inputElement.value.trim();
    const isValid = (allowEmpty && trimmed.length === 0) || isValidIdentifier(trimmed);
    inputElement.setAttribute("aria-invalid", String(!isValid));
    if (isValid) {
        inputElement.classList.remove("input-invalid");
    } else {
        inputElement.classList.add("input-invalid");
    }
}

/**
 * Applies inline keyboard commit (`Enter` or `Ctrl+Enter`) and cancel (`Escape`) handlers.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target input element.
 * @param {boolean} multiline Whether `Ctrl+Enter` commits instead of `Enter`.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 */
function attachInlineKeyHandlers(inputElement, multiline, callbacks) {
    inputElement.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.key === "Escape") {
            event.preventDefault();
            callbacks.onCancelInline();
            return;
        }
        const isCommitCombo = multiline
            ? event.key === "Enter" && (event.ctrlKey || event.metaKey)
            : event.key === "Enter" && !event.shiftKey;
        if (isCommitCombo) {
            event.preventDefault();
            callbacks.onCommitInline();
        }
    });
}

/**
 * Builds the structured editor for a `callout` block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomCalloutBlock} block Mutable callout block DTO.
 * @param {BlockEditorOptions} options Rendering options.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {{ applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
function buildCalloutEditor(documentObject, block, options, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const row = documentObject.createElement("div");
    row.className = "field-row";

    const toneSelect = documentObject.createElement("select");
    toneSelect.className = "select-input callout-tone-select";
    toneSelect.setAttribute("aria-label", "Callout tone");
    for (const optionSpec of CALLOUT_TONE_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = (block.tone ?? "info") === optionSpec.value;
        toneSelect.appendChild(option);
    }
    toneSelect.addEventListener("change", () => {
        block.tone = toneSelect.value;
        callbacks.onDirtyChange();
    });
    row.appendChild(toneSelect);

    const headingInput = documentObject.createElement("input");
    headingInput.type = "text";
    headingInput.className = "text-input";
    headingInput.placeholder = "Callout heading";
    headingInput.setAttribute("aria-label", "Callout heading");
    headingInput.value = block.heading ?? "";
    row.appendChild(headingInput);
    wrapper.appendChild(row);

    const bodyInput = documentObject.createElement("textarea");
    bodyInput.className = "text-area block-auto-textarea callout-body-area";
    bodyInput.rows = 1;
    bodyInput.placeholder = "Callout body (supports **bold**, *italic*, `code`, [[id]])";
    bodyInput.setAttribute("aria-label", "Callout body");
    bodyInput.value = block.body ?? "";

    let lastFocused = options.focusHint?.field === "heading" ? headingInput : bodyInput;
    const applyFormat = (formatKind) => {
        callbacks.onApplyFormat(lastFocused, formatKind);
    };

    wrapper.appendChild(bodyInput);

    const updateHeading = (nextValue) => {
        block.heading = nextValue;
        callbacks.onDirtyChange();
    };
    const updateBody = (nextValue) => {
        block.body = nextValue;
        autoSizeTextarea(bodyInput);
        callbacks.onDirtyChange();
    };

    callbacks.registerInlineField(headingInput, updateHeading);
    callbacks.registerInlineField(bodyInput, updateBody);
    headingInput.addEventListener("focus", () => {
        lastFocused = headingInput;
    });
    headingInput.addEventListener("input", () => updateHeading(headingInput.value));
    bodyInput.addEventListener("focus", () => {
        lastFocused = bodyInput;
    });
    bodyInput.addEventListener("input", () => updateBody(bodyInput.value));

    attachInlineKeyHandlers(headingInput, false, callbacks);
    attachInlineKeyHandlers(bodyInput, true, callbacks);

    const focusTarget = options.focusHint?.field === "heading" ? headingInput : bodyInput;
    return { applyFormat, element: wrapper, focusTarget };
}

/**
 * Builds the structured editor for a `checklist` block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomChecklistBlock} block Mutable checklist block DTO.
 * @param {BlockEditorOptions} options Rendering options.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {{ applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
function buildChecklistEditor(documentObject, block, options, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    let focusTarget = null;
    let lastFocusedInput = null;
    (block.items ?? []).forEach((item, itemIndex) => {
        const itemBox = documentObject.createElement("div");
        itemBox.className = "field-stack-compact";

        const row = documentObject.createElement("div");
        row.className = "field-row";

        const checkbox = documentObject.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "checkbox-control";
        checkbox.checked = Boolean(item.done);
        checkbox.setAttribute("aria-label", "Toggle checklist item");
        checkbox.addEventListener("change", () => {
            item.done = checkbox.checked;
            callbacks.onDirtyChange();
        });
        row.appendChild(checkbox);

        const textInput = documentObject.createElement("input");
        textInput.type = "text";
        textInput.className = "text-input";
        textInput.placeholder = "Checklist item (supports **bold** and [[id]])";
        textInput.setAttribute("aria-label", "Checklist item text");
        textInput.value = item.text ?? "";
        row.appendChild(textInput);

        const removeButton = buildRowRemoveButton(
            documentObject,
            "Remove checklist item",
            () => {
                block.items.splice(itemIndex, 1);
                callbacks.onDirtyChange();
                callbacks.onRerender();
            }
        );
        row.appendChild(removeButton);
        itemBox.appendChild(row);

        const updateItem = (nextValue) => {
            item.text = nextValue;
            callbacks.onDirtyChange();
        };
        callbacks.registerInlineField(textInput, updateItem);
        textInput.addEventListener("focus", () => {
            lastFocusedInput = textInput;
        });
        textInput.addEventListener("input", () => updateItem(textInput.value));
        attachInlineKeyHandlers(textInput, false, callbacks);
        textInput.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && event.shiftKey) {
                event.preventDefault();
                block.items.splice(itemIndex + 1, 0, { done: false, text: "" });
                callbacks.onDirtyChange();
                callbacks.onRerender({ entryIndex: itemIndex + 1, field: "text" });
            }
        });

        if (focusTarget === null || options.focusHint?.entryIndex === itemIndex) {
            focusTarget = textInput;
            lastFocusedInput = textInput;
        }
        wrapper.appendChild(itemBox);
    });

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add item";
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        block.items.push({ done: false, text: "" });
        callbacks.onDirtyChange();
        callbacks.onRerender({ entryIndex: block.items.length - 1, field: "text" });
    });
    footerRow.appendChild(addButton);
    wrapper.appendChild(footerRow);

    const applyFormat = (formatKind) => {
        if (lastFocusedInput !== null) {
            callbacks.onApplyFormat(lastFocusedInput, formatKind);
        }
    };

    return { applyFormat, element: wrapper, focusTarget };
}

/**
 * Builds the structured lossless editor for a `custom` block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomCustomBlock} block Mutable custom block DTO.
 * @param {BlockEditorOptions} options Rendering options.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {{ applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
function buildCustomEditor(documentObject, block, options, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const typeLabel = documentObject.createElement("label");
    typeLabel.className = "compact-label";
    const typeCaption = documentObject.createElement("span");
    typeCaption.textContent = "Custom block type";
    typeLabel.appendChild(typeCaption);

    const typeInput = documentObject.createElement("input");
    typeInput.type = "text";
    typeInput.className = "text-input mono-input";
    typeInput.placeholder = "lowercase_identifier";
    typeInput.value = block.blockType ?? "";
    applyIdentifierValidity(typeInput, false);
    typeInput.addEventListener("input", () => {
        block.blockType = typeInput.value.trim();
        applyIdentifierValidity(typeInput, false);
        callbacks.onDirtyChange();
    });
    attachInlineKeyHandlers(typeInput, false, callbacks);
    typeLabel.appendChild(typeInput);
    wrapper.appendChild(typeLabel);

    let focusTarget = typeInput;
    let lastFocusedArgumentsInput = null;
    (block.entries ?? []).forEach((entry, entryIndex) => {
        const row = documentObject.createElement("div");
        row.className = "field-row";

        const keywordInput = documentObject.createElement("input");
        keywordInput.type = "text";
        keywordInput.className = "text-input prop-key-input";
        keywordInput.placeholder = "keyword";
        keywordInput.value = entry.keyword ?? "";
        applyIdentifierValidity(keywordInput, false);
        keywordInput.addEventListener("input", () => {
            entry.keyword = keywordInput.value.trim();
            applyIdentifierValidity(keywordInput, false);
            callbacks.onDirtyChange();
        });
        attachInlineKeyHandlers(keywordInput, false, callbacks);
        row.appendChild(keywordInput);

        const argumentsInput = documentObject.createElement("input");
        argumentsInput.type = "text";
        argumentsInput.className = "text-input";
        argumentsInput.placeholder = "Arguments separated by | (supports [[id]])";
        argumentsInput.value = (entry.arguments ?? []).join(" | ");
        const updateArguments = (nextValue) => {
            entry.arguments = nextValue
                .split("|")
                .map((part) => part.trim())
                .filter((part) => part.length > 0);
            callbacks.onDirtyChange();
        };
        callbacks.registerInlineField(argumentsInput, updateArguments);
        argumentsInput.addEventListener("focus", () => {
            lastFocusedArgumentsInput = argumentsInput;
        });
        argumentsInput.addEventListener("input", () => updateArguments(argumentsInput.value));
        attachInlineKeyHandlers(argumentsInput, false, callbacks);
        row.appendChild(argumentsInput);

        const removeButton = buildRowRemoveButton(
            documentObject,
            "Remove directive",
            () => {
                block.entries.splice(entryIndex, 1);
                callbacks.onDirtyChange();
                callbacks.onRerender();
            }
        );
        row.appendChild(removeButton);
        wrapper.appendChild(row);

        if (lastFocusedArgumentsInput === null) {
            lastFocusedArgumentsInput = argumentsInput;
        }
        if (options.focusHint?.entryIndex === entryIndex) {
            focusTarget = options.focusHint?.field === "keyword" ? keywordInput : argumentsInput;
            lastFocusedArgumentsInput = argumentsInput;
        }
    });

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add directive";
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        block.entries.push({ arguments: [""], keyword: "entry" });
        callbacks.onDirtyChange();
        callbacks.onRerender({ entryIndex: block.entries.length - 1, field: "keyword" });
    });
    footerRow.appendChild(addButton);
    wrapper.appendChild(footerRow);

    const applyFormat = (formatKind) => {
        if (lastFocusedArgumentsInput !== null) {
            callbacks.onApplyFormat(lastFocusedArgumentsInput, formatKind);
        }
    };

    return { applyFormat, element: wrapper, focusTarget };
}

/**
 * Builds one labeled checkbox toggle control for the `heading` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {{ ariaLabel: string, checked: boolean, labelText: string, onChange: (checked: boolean) => void, title: string }} config Checkbox configuration.
 * @returns {{ checkbox: HTMLInputElement, label: HTMLLabelElement }}
 */
function buildHeadingCheckboxControl(documentObject, config) {
    const label = documentObject.createElement("label");
    label.className = "heading-toggle-label";
    label.title = config.title;

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox-control";
    checkbox.checked = config.checked;
    checkbox.setAttribute("aria-label", config.ariaLabel);
    checkbox.addEventListener("change", () => {
        config.onChange(checkbox.checked);
    });
    label.appendChild(checkbox);

    const caption = documentObject.createElement("span");
    caption.textContent = config.labelText;
    label.appendChild(caption);
    return { checkbox, label };
}

/**
 * Builds the controls row (`H1` to `H6` level select, `Numbered`, `Continuous`, and H4..H6 note) for a `heading` editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHeadingBlock} block Mutable heading block DTO.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {HTMLDivElement}
 */
function buildHeadingControlsRow(documentObject, block, callbacks) {
    const controlsRow = documentObject.createElement("div");
    controlsRow.className = "heading-controls-row";

    const syncHeadingControls = () => {
        const currentLevel = Number.isSafeInteger(block.level) ? block.level : 2;
        const supportsNumbering =
            currentLevel >= MIN_HEADING_LEVEL && currentLevel <= MAX_NUMBERED_HEADING_LEVEL;
        const continuousEnabled = supportsNumbering && Boolean(block.numbered);

        numberedControl.checkbox.disabled = !supportsNumbering;
        numberedControl.label.classList.toggle("heading-toggle-label-disabled", !supportsNumbering);
        continuousControl.checkbox.disabled = !continuousEnabled;
        continuousControl.label.classList.toggle("heading-toggle-label-disabled", !continuousEnabled);
        numberingNote.hidden = supportsNumbering;
    };

    controlsRow.appendChild(
        buildHeadingLevelSelect(documentObject, block, () => {
            syncHeadingControls();
            callbacks.onDirtyChange();
        })
    );

    const numberedControl = buildHeadingCheckboxControl(documentObject, {
        ariaLabel: "Numbered heading",
        checked: Boolean(block.numbered),
        labelText: "Numbered",
        onChange: (checked) => {
            block.numbered = checked;
            syncHeadingControls();
            callbacks.onDirtyChange();
        },
        title: HEADING_NUMBERING_NOTE,
    });
    controlsRow.appendChild(numberedControl.label);

    const continuousControl = buildHeadingCheckboxControl(documentObject, {
        ariaLabel: "Continuous numbering",
        checked: block.continuous !== false,
        labelText: "Continuous",
        onChange: (checked) => {
            block.continuous = checked;
            callbacks.onDirtyChange();
        },
        title: "Continue numbering from previous headings, or uncheck to restart at 1.",
    });
    controlsRow.appendChild(continuousControl.label);

    const numberingNote = documentObject.createElement("span");
    numberingNote.className = "muted-note heading-numbering-note";
    numberingNote.textContent = HEADING_NUMBERING_NOTE;
    controlsRow.appendChild(numberingNote);

    syncHeadingControls();
    return controlsRow;
}

/**
 * Builds the structured editor for a `heading` block with level selector, numbering toggles, and inline text field.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHeadingBlock} block Mutable heading block DTO.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {{ applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
function buildHeadingEditor(documentObject, block, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";
    wrapper.appendChild(buildHeadingControlsRow(documentObject, block, callbacks));

    const textInput = documentObject.createElement("input");
    textInput.type = "text";
    textInput.className = "text-input heading-text-input";
    textInput.placeholder = "Heading text (supports **bold**, *italic*, `code`, [[id]])";
    textInput.setAttribute("aria-label", "Heading text");
    textInput.value = block.text ?? "";

    const updateText = (nextValue) => {
        block.text = nextValue;
        callbacks.onDirtyChange();
    };
    callbacks.registerInlineField(textInput, updateText);
    textInput.addEventListener("input", () => updateText(textInput.value));
    attachInlineKeyHandlers(textInput, false, callbacks);
    wrapper.appendChild(textInput);

    const applyFormat = (formatKind) => {
        callbacks.onApplyFormat(textInput, formatKind);
    };
    return { applyFormat, element: wrapper, focusTarget: textInput };
}

/**
 * Builds the `H1` to `H6` level dropdown for a `heading` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHeadingBlock} block Mutable heading block DTO.
 * @param {() => void} onLevelChanged Callback invoked after updating `block.level`.
 * @returns {HTMLSelectElement}
 */
function buildHeadingLevelSelect(documentObject, block, onLevelChanged) {
    const levelSelect = documentObject.createElement("select");
    levelSelect.className = "select-input heading-level-select";
    levelSelect.setAttribute("aria-label", "Heading level");

    const normalizedLevel =
        Number.isSafeInteger(block.level) &&
        block.level >= MIN_HEADING_LEVEL &&
        block.level <= MAX_HEADING_LEVEL
            ? block.level
            : 2;
    const selectedValue = String(normalizedLevel);
    for (const optionSpec of HEADING_LEVEL_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = selectedValue === optionSpec.value;
        levelSelect.appendChild(option);
    }
    levelSelect.value = selectedValue;

    levelSelect.addEventListener("change", () => {
        const parsedLevel = Number.parseInt(levelSelect.value, 10);
        if (
            Number.isSafeInteger(parsedLevel) &&
            parsedLevel >= MIN_HEADING_LEVEL &&
            parsedLevel <= MAX_HEADING_LEVEL
        ) {
            block.level = parsedLevel;
            onLevelChanged();
        }
    });
    return levelSelect;
}

/**
 * Builds the structured editor for a `properties` block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomPropertiesBlock} block Mutable properties block DTO.
 * @param {BlockEditorOptions} options Rendering options.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {{ applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
function buildPropertiesEditor(documentObject, block, options, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    let focusTarget = null;
    let lastFocusedValueInput = null;
    (block.entries ?? []).forEach((entry, entryIndex) => {
        const entryContainer = documentObject.createElement("div");
        entryContainer.className = "field-stack-compact";

        const row = documentObject.createElement("div");
        row.className = "field-row";

        const keyInput = documentObject.createElement("input");
        keyInput.type = "text";
        keyInput.className = "text-input prop-key-input";
        keyInput.placeholder = "property_key";
        keyInput.title = "Lowercase letters, digits, hyphens, or underscores";
        keyInput.setAttribute("aria-label", "Property key");
        keyInput.value = entry.key ?? "";
        applyIdentifierValidity(keyInput, false);
        keyInput.addEventListener("input", () => {
            entry.key = keyInput.value.trim();
            applyIdentifierValidity(keyInput, false);
            callbacks.onDirtyChange();
        });
        attachInlineKeyHandlers(keyInput, false, callbacks);
        row.appendChild(keyInput);

        const valueInput = documentObject.createElement("input");
        valueInput.type = "text";
        valueInput.className = "text-input";
        valueInput.placeholder = "Value (supports **bold** and [[id]])";
        valueInput.setAttribute("aria-label", "Property value");
        valueInput.value = entry.value ?? "";
        row.appendChild(valueInput);

        const removeButton = buildRowRemoveButton(
            documentObject,
            "Remove property",
            () => {
                block.entries.splice(entryIndex, 1);
                callbacks.onDirtyChange();
                callbacks.onRerender();
            }
        );
        row.appendChild(removeButton);
        entryContainer.appendChild(row);

        const updateValue = (nextValue) => {
            entry.value = nextValue;
            callbacks.onDirtyChange();
        };
        callbacks.registerInlineField(valueInput, updateValue);
        valueInput.addEventListener("focus", () => {
            lastFocusedValueInput = valueInput;
        });
        valueInput.addEventListener("input", () => updateValue(valueInput.value));
        attachInlineKeyHandlers(valueInput, false, callbacks);

        if (focusTarget === null) {
            focusTarget = valueInput;
        }
        if (lastFocusedValueInput === null) {
            lastFocusedValueInput = valueInput;
        }
        if (options.focusHint?.entryIndex === entryIndex) {
            focusTarget = options.focusHint?.field === "key" ? keyInput : valueInput;
            lastFocusedValueInput = valueInput;
        }

        wrapper.appendChild(entryContainer);
    });

    const footerRow = documentObject.createElement("div");
    footerRow.className = "inline-group";
    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs btn-subtle";
    addButton.textContent = "Add property";
    preventMouseDownFocusLoss(addButton);
    addButton.addEventListener("click", () => {
        block.entries.push({ key: "", value: "" });
        callbacks.onDirtyChange();
        callbacks.onRerender({ entryIndex: block.entries.length - 1, field: "key" });
    });
    footerRow.appendChild(addButton);
    wrapper.appendChild(footerRow);

    const applyFormat = (formatKind) => {
        if (lastFocusedValueInput !== null) {
            callbacks.onApplyFormat(lastFocusedValueInput, formatKind);
        }
    };

    return { applyFormat, element: wrapper, focusTarget };
}

/**
 * Builds the structured editor for a live `query` building block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomQueryBlock} block Mutable query block DTO.
 * @param {BlockEditorOptions} options Rendering options.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {{ applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
function buildQueryEditor(documentObject, block, options, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const headingInput = documentObject.createElement("input");
    headingInput.type = "text";
    headingInput.className = "text-input";
    headingInput.placeholder = "Query heading (supports [[id]])";
    headingInput.setAttribute("aria-label", "Query heading");
    headingInput.value = block.heading ?? "";

    const updateHeading = (nextValue) => {
        block.heading = nextValue;
        callbacks.onDirtyChange();
    };
    callbacks.registerInlineField(headingInput, updateHeading);
    headingInput.addEventListener("input", () => updateHeading(headingInput.value));
    attachInlineKeyHandlers(headingInput, false, callbacks);
    wrapper.appendChild(headingInput);

    const grid = documentObject.createElement("div");
    grid.className = "query-edit-grid";

    grid.appendChild(buildQueryKindSelect(documentObject, block, callbacks));
    grid.appendChild(buildQueryTemplateSelect(documentObject, block, options.templates ?? [], callbacks));
    grid.appendChild(
        createLabeledInput(documentObject, {
            initialValue: block.filterTag ?? "",
            labelText: "Tag",
            onChange: (value) => {
                block.filterTag = value.trim() || null;
                callbacks.onDirtyChange();
            },
            placeholder: "e.g. task",
        }, callbacks)
    );
    grid.appendChild(
        createLabeledInput(documentObject, {
            allowEmptyIdentifier: true,
            initialValue: block.filterPropertyKey ?? "",
            labelText: "Property key",
            onChange: (value) => {
                block.filterPropertyKey = value.trim() || null;
                callbacks.onDirtyChange();
            },
            placeholder: "e.g. status",
            validateIdentifier: true,
        }, callbacks)
    );
    grid.appendChild(
        createLabeledInput(documentObject, {
            initialValue: block.filterPropertyValue ?? "",
            labelText: "Property value",
            onChange: (value) => {
                block.filterPropertyValue = value.trim() || null;
                callbacks.onDirtyChange();
            },
            placeholder: "e.g. open",
        }, callbacks)
    );
    grid.appendChild(buildQueryLimitInput(documentObject, block, callbacks));

    wrapper.appendChild(grid);
    const applyFormat = (formatKind) => {
        callbacks.onApplyFormat(headingInput, formatKind);
    };
    return { applyFormat, element: wrapper, focusTarget: headingInput };
}

/**
 * Builds the `Kind` dropdown inside a `query` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomQueryBlock} block Mutable query block DTO.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {HTMLLabelElement}
 */
function buildQueryKindSelect(documentObject, block, callbacks) {
    const label = documentObject.createElement("label");
    label.className = "compact-label";
    const caption = documentObject.createElement("span");
    caption.textContent = "Document kind";
    label.appendChild(caption);

    const select = documentObject.createElement("select");
    select.className = "select-input";
    for (const optionSpec of QUERY_KIND_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = (block.filterKind ?? "") === optionSpec.value;
        select.appendChild(option);
    }
    select.addEventListener("change", () => {
        block.filterKind = select.value || null;
        callbacks.onDirtyChange();
    });
    label.appendChild(select);
    return label;
}

/**
 * Builds the bounded `Limit` numeric input inside a `query` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {NomQueryBlock} block Mutable query block DTO.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {HTMLLabelElement}
 */
function buildQueryLimitInput(documentObject, block, callbacks) {
    const label = documentObject.createElement("label");
    label.className = "compact-label";
    const caption = documentObject.createElement("span");
    caption.textContent = `Limit (${MIN_QUERY_LIMIT} to ${MAX_QUERY_LIMIT})`;
    label.appendChild(caption);

    const input = documentObject.createElement("input");
    input.type = "number";
    input.min = String(MIN_QUERY_LIMIT);
    input.max = String(MAX_QUERY_LIMIT);
    input.className = "text-input";
    input.value = String(Number.isFinite(block.limit) ? block.limit : 20);
    input.addEventListener("input", () => {
        const parsed = Number.parseInt(input.value, 10);
        block.limit = Number.isFinite(parsed) ? parsed : 0;
        const isValid =
            Number.isInteger(block.limit) &&
            block.limit >= MIN_QUERY_LIMIT &&
            block.limit <= MAX_QUERY_LIMIT;
        input.setAttribute("aria-invalid", String(!isValid));
        if (isValid) {
            input.classList.remove("input-invalid");
        } else {
            input.classList.add("input-invalid");
        }
        callbacks.onDirtyChange();
    });
    attachInlineKeyHandlers(input, false, callbacks);
    label.appendChild(input);
    return label;
}

/**
 * Builds the `Template` selector inside a `query` block editor populated from indexed vault templates.
 * @param {Document} documentObject DOM document factory.
 * @param {NomQueryBlock} block Mutable query block DTO.
 * @param {Array<DocumentSummary>} templates Indexed template documents.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {HTMLLabelElement}
 */
function buildQueryTemplateSelect(documentObject, block, templates, callbacks) {
    const label = documentObject.createElement("label");
    label.className = "compact-label";
    const caption = documentObject.createElement("span");
    caption.textContent = "Template";
    label.appendChild(caption);

    const select = documentObject.createElement("select");
    select.className = "select-input";

    const anyOption = documentObject.createElement("option");
    anyOption.value = "";
    anyOption.textContent = "Any template";
    select.appendChild(anyOption);

    const currentTemplate = block.filterTemplate ?? "";
    let matchedCurrent = currentTemplate.length === 0;
    for (const template of templates) {
        const option = documentObject.createElement("option");
        option.value = template.id;
        option.textContent = `${template.titlePlain || template.id} (${template.id})`;
        option.selected = currentTemplate === template.id;
        if (option.selected) {
            matchedCurrent = true;
        }
        select.appendChild(option);
    }

    if (!matchedCurrent) {
        const customOption = documentObject.createElement("option");
        customOption.value = currentTemplate;
        customOption.textContent = currentTemplate;
        customOption.selected = true;
        select.appendChild(customOption);
    }

    select.addEventListener("change", () => {
        block.filterTemplate = select.value || null;
        callbacks.onDirtyChange();
    });
    label.appendChild(select);
    return label;
}

/**
 * Builds a compact inline row-removal icon button without stealing active editor focus.
 * @param {Document} documentObject DOM document factory.
 * @param {string} ariaLabel Accessible label describing the removed row.
 * @param {() => void} onRemove Removal click handler.
 * @returns {HTMLButtonElement}
 */
function buildRowRemoveButton(documentObject, ariaLabel, onRemove) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn-icon inline-row-remove";
    button.textContent = "×";
    button.title = ariaLabel;
    button.setAttribute("aria-label", ariaLabel);
    preventMouseDownFocusLoss(button);
    button.addEventListener("click", onRemove);
    return button;
}

/**
 * Builds the structured editor for a `text` paragraph block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomTextBlock} block Mutable text block DTO.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {{ applyFormat: (formatKind: "bold" | "code" | "italic" | "link") => void, element: HTMLDivElement, focusTarget: HTMLElement | null }}
 */
function buildTextEditor(documentObject, block, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const textarea = documentObject.createElement("textarea");
    textarea.className = "text-area block-auto-textarea block-text-area";
    textarea.rows = 1;
    textarea.placeholder = "Write text with **bold**, *italic*, `code`, and [[document-id]]...";
    textarea.setAttribute("aria-label", "Text block body");
    textarea.value = block.body ?? "";

    const applyFormat = (formatKind) => {
        callbacks.onApplyFormat(textarea, formatKind);
    };
    wrapper.appendChild(textarea);

    const updateBody = (nextValue) => {
        block.body = nextValue;
        autoSizeTextarea(textarea);
        callbacks.onDirtyChange();
    };
    callbacks.registerInlineField(textarea, updateBody);
    textarea.addEventListener("input", () => updateBody(textarea.value));
    attachInlineKeyHandlers(textarea, true, callbacks);

    return { applyFormat, element: wrapper, focusTarget: textarea };
}

/**
 * Builds a labeled text input used inside query block filter grids.
 * @param {Document} documentObject DOM document factory.
 * @param {{ allowEmptyIdentifier?: boolean, initialValue: string, labelText: string, onChange: (nextValue: string) => void, placeholder?: string, validateIdentifier?: boolean }} config Field configuration.
 * @param {AppBaseDisplayCallbacks} callbacks Editor callbacks.
 * @returns {HTMLLabelElement}
 */
function createLabeledInput(documentObject, config, callbacks) {
    const label = documentObject.createElement("label");
    label.className = "compact-label";
    const caption = documentObject.createElement("span");
    caption.textContent = config.labelText;
    label.appendChild(caption);

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = config.validateIdentifier ? "text-input mono-input" : "text-input";
    input.placeholder = config.placeholder ?? "";
    input.value = config.initialValue;
    if (config.validateIdentifier) {
        applyIdentifierValidity(input, Boolean(config.allowEmptyIdentifier));
    }
    input.addEventListener("input", () => {
        if (config.validateIdentifier) {
            applyIdentifierValidity(input, Boolean(config.allowEmptyIdentifier));
        }
        config.onChange(input.value);
    });
    attachInlineKeyHandlers(input, false, callbacks);
    label.appendChild(input);
    return label;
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
