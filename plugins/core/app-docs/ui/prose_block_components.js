// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.4.0` prose building block Web Component renderers
 * (`text`, `heading`, `callout`, and `divider`).
 */

import {
    attachInlineKeyHandlers,
    bindInlineEditTrigger,
    createAppDocsToggle,
    resolveEntityLookup,
} from "./block_ui_helpers.js";
import {
    MAX_HEADING_LEVEL,
    MAX_NUMBERED_HEADING_LEVEL,
    MIN_HEADING_LEVEL,
} from "./editor_model.js";
import { hasSelectedText, renderInlineFragment } from "./inline.js";
import {
    getBlockFieldBool,
    getBlockFieldInt,
    getBlockFieldString,
    removeBlockDirectField,
    setBlockDirectField,
} from "./nom_ast_helpers.js";
import { autoSizeTextarea } from "./views.js";

const CALLOUT_TONE_OPTIONS = Object.freeze([
    { label: "Info", value: "info" },
    { label: "Note", value: "note" },
    { label: "Warning", value: "warn" },
]);
const HEADING_LEVEL_OPTIONS = Object.freeze([
    { label: "H1", value: "1" },
    { label: "H2", value: "2" },
    { label: "H3", value: "3" },
    { label: "H4", value: "4" },
    { label: "H5", value: "5" },
    { label: "H6", value: "6" },
]);
const HEADING_NUMBERING_NOTE = "Numbering applies to H1 to H3.";

/**
 * Renders the `<stratomicon-callout-block>` resting tone box or inline callout editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderCalloutBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildCalloutBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildCalloutBlockResting(documentObject, block, nom));
}

/**
 * Renders the `<stratomicon-divider-block>` resting horizontal rule or compact edit action surface.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderDividerBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildDividerBlockEditor(documentObject, nom));
        return;
    }
    host.replaceChildren(buildDividerBlockResting(documentObject, nom));
}

/**
 * Renders the `<stratomicon-heading-block>` resting view (`H1` to `H6` + H1-H3 numbering) or editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderHeadingBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(
            buildHeadingBlockEditor(documentObject, block, nom, pluginContext.ui ?? null)
        );
        return;
    }
    host.replaceChildren(buildHeadingBlockResting(documentObject, block, nom));
}

/**
 * Renders the `<stratomicon-text-block>` resting view or inline editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderTextBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        host.replaceChildren(buildTextBlockEditor(documentObject, block, nom));
        return;
    }
    host.replaceChildren(buildTextBlockResting(documentObject, block, nom));
}

/**
 * Builds the inline editor for a `callout` block (`tone`, optional `heading`, `body`), preserving
 * all unrecognized extra fields and sub-blocks untouched.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable callout block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildCalloutBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const row = documentObject.createElement("div");
    row.className = "field-row";

    const toneSelect = documentObject.createElement("select");
    toneSelect.className = "select-input callout-tone-select";
    toneSelect.setAttribute("aria-label", "Callout tone");
    const currentTone = getBlockFieldString(block, "tone", "info");
    for (const optionSpec of CALLOUT_TONE_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = currentTone === optionSpec.value;
        toneSelect.appendChild(option);
    }
    toneSelect.addEventListener("change", () => {
        setBlockDirectField(block, "tone", [{ kind: "bare", value: toneSelect.value }]);
        nom.onDirtyChange?.();
    });
    row.appendChild(toneSelect);

    const headingInput = documentObject.createElement("input");
    headingInput.type = "text";
    headingInput.className = "text-input";
    headingInput.placeholder = "Callout heading";
    headingInput.setAttribute("aria-label", "Callout heading");
    headingInput.value = getBlockFieldString(block, "heading", "");
    row.appendChild(headingInput);
    wrapper.appendChild(row);

    const bodyInput = documentObject.createElement("textarea");
    bodyInput.className = "text-area block-auto-textarea callout-body-area";
    bodyInput.rows = 1;
    bodyInput.placeholder = "Callout body (supports **bold**, *italic*, `code`, [[entityId]])";
    bodyInput.setAttribute("aria-label", "Callout body");
    bodyInput.value = getBlockFieldString(block, "body", "");
    wrapper.appendChild(bodyInput);

    let lastFocused = nom.focusHint?.field === "heading" ? headingInput : bodyInput;
    const updateHeading = (nextValue) => {
        if (nextValue.trim().length === 0) {
            removeBlockDirectField(block, "heading");
        } else {
            setBlockDirectField(block, "heading", [{ kind: "quoted", value: nextValue }]);
        }
        nom.onDirtyChange?.();
    };
    const updateBody = (nextValue) => {
        setBlockDirectField(block, "body", [{ kind: "quoted", value: nextValue }]);
        autoSizeTextarea(bodyInput);
        nom.onDirtyChange?.();
    };

    nom.registerInlineField?.(headingInput, updateHeading);
    nom.registerInlineField?.(bodyInput, updateBody);
    headingInput.addEventListener("focus", () => {
        lastFocused = headingInput;
    });
    headingInput.addEventListener("input", () => updateHeading(headingInput.value));
    bodyInput.addEventListener("focus", () => {
        lastFocused = bodyInput;
    });
    bodyInput.addEventListener("input", () => updateBody(bodyInput.value));
    attachInlineKeyHandlers(headingInput, false, nom);
    attachInlineKeyHandlers(bodyInput, true, nom);

    nom.onRegisterFormatHandler?.((formatKind) => nom.onApplyFormat?.(lastFocused, formatKind));
    nom.onRegisterFocusTarget?.(nom.focusHint?.field === "heading" ? headingInput : bodyInput);
    return wrapper;
}

/**
 * Builds the minimal resting Display view for a `callout` block.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Callout block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildCalloutBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const lookup = resolveEntityLookup(nom);
    const renderOptions = {
        globalObject: nom.globalObject ?? null,
        onOpenExternalLink: nom.onOpenExternalLink ?? null,
    };
    const box = documentObject.createElement("div");
    box.className = readOnly
        ? "callout-resting-body"
        : "callout-resting-body inline-editable-surface";

    const headingText = getBlockFieldString(block, "heading", "");
    if (headingText.trim().length > 0) {
        const heading = documentObject.createElement("div");
        heading.className = "callout-heading";
        heading.appendChild(
            renderInlineFragment(
                documentObject,
                headingText,
                lookup,
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                renderOptions
            )
        );
        if (!readOnly) {
            heading.addEventListener("click", (event) => {
                event.stopPropagation();
                if (hasSelectedText(documentObject, nom.globalObject ?? null)) {
                    return;
                }
                nom.onStartEdit?.({ field: "heading" });
            });
        }
        box.appendChild(heading);
    }

    const bodyText = getBlockFieldString(block, "body", "");
    const body = documentObject.createElement("p");
    body.className = "callout-body";
    if (bodyText.trim().length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = readOnly ? "Empty callout" : "Click to write callout...";
        body.appendChild(placeholder);
    } else {
        body.appendChild(
            renderInlineFragment(
                documentObject,
                bodyText,
                lookup,
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                renderOptions
            )
        );
    }
    box.appendChild(body);
    if (!readOnly) {
        bindInlineEditTrigger(
            box,
            () => nom.onStartEdit?.({ field: "body" }),
            nom.globalObject ?? null
        );
    }
    return box;
}

/**
 * Builds the compact focusable edit preview for a `divider` block so keyboard `Enter`/`Escape`
 * and focus-out dismissal work cleanly alongside the block header toolbar.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildDividerBlockEditor(documentObject, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "divider-block-editor";
    wrapper.tabIndex = 0;
    wrapper.setAttribute("aria-label", "Divider block editor");

    const rule = documentObject.createElement("hr");
    rule.className = "divider-block-rule";
    wrapper.appendChild(rule);

    const caption = documentObject.createElement("span");
    caption.className = "muted-note divider-block-caption";
    caption.textContent = "Horizontal section divider.";
    wrapper.appendChild(caption);

    wrapper.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            nom.onCancelInline?.();
        } else if (event.key === "Enter") {
            event.preventDefault();
            nom.onCommitInline?.();
        }
    });
    nom.onRegisterFocusTarget?.(wrapper);
    return wrapper;
}

/**
 * Builds the borderless resting horizontal divider surface for Display and Edit modes.
 * @param {Document} documentObject DOM document factory.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildDividerBlockResting(documentObject, nom) {
    const readOnly = Boolean(nom.readOnly);
    const surface = documentObject.createElement("div");
    surface.className = readOnly
        ? "divider-block-surface"
        : "divider-block-surface divider-block-surface-editable";
    const rule = documentObject.createElement("hr");
    rule.className = "divider-block-rule";
    surface.appendChild(rule);
    if (!readOnly) {
        surface.setAttribute("aria-label", "Divider block");
        bindInlineEditTrigger(surface, () => nom.onStartEdit?.(null), nom.globalObject ?? null);
    }
    return surface;
}

/**
 * Builds the inline editor for a `heading` block (`level`, `text`, optional `numbered`, `continuous`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable heading block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional host `STRAT-UI` kit.
 * @returns {HTMLDivElement}
 */
function buildHeadingBlockEditor(documentObject, block, nom, ui = null) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";
    wrapper.appendChild(buildHeadingControlsRow(documentObject, block, nom, ui));

    const textInput = documentObject.createElement("input");
    textInput.type = "text";
    textInput.className = "text-input heading-text-input";
    textInput.placeholder = "Heading text (supports **bold**, *italic*, `code`, [[entityId]])";
    textInput.setAttribute("aria-label", "Heading text");
    textInput.value = getBlockFieldString(block, "text", "");

    const updateText = (nextValue) => {
        setBlockDirectField(block, "text", [{ kind: "quoted", value: nextValue }]);
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(textInput, updateText);
    textInput.addEventListener("input", () => updateText(textInput.value));
    attachInlineKeyHandlers(textInput, false, nom);
    wrapper.appendChild(textInput);

    nom.onRegisterFormatHandler?.((formatKind) => nom.onApplyFormat?.(textInput, formatKind));
    nom.onRegisterFocusTarget?.(textInput);
    return wrapper;
}

/**
 * Builds the minimal resting `<h1..h6>` heading element with optional H1-H3 decimal numbering.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Heading block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLHeadingElement}
 */
function buildHeadingBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const level = clampHeadingLevel(getBlockFieldInt(block, "level", 2));
    const heading = /** @type {HTMLHeadingElement} */ (documentObject.createElement(`h${level}`));
    heading.className = "heading-block-title";

    if (typeof nom.headingNumberLabel === "string" && nom.headingNumberLabel.length > 0) {
        const numberSpan = documentObject.createElement("span");
        numberSpan.className = "heading-block-number";
        numberSpan.textContent = nom.headingNumberLabel;
        heading.appendChild(numberSpan);
    }

    const headingText = getBlockFieldString(block, "text", "");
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
                resolveEntityLookup(nom),
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                {
                    globalObject: nom.globalObject ?? null,
                    onOpenExternalLink: nom.onOpenExternalLink ?? null,
                }
            )
        );
    }

    if (!readOnly) {
        bindInlineEditTrigger(heading, () => nom.onStartEdit?.(null), nom.globalObject ?? null);
    }
    return heading;
}

/**
 * Builds one bubble toggle control (`role="switch"`, `.skit-toggle`) for the `heading` block editor.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host `STRAT-UI` kit.
 * @param {{ ariaLabel: string, checked: boolean, labelText: string, onChange: (checked: boolean) => void, title: string }} spec Toggle configuration.
 * @returns {{ button: HTMLButtonElement & { checked: boolean }, root: HTMLElement, setDisabled: (disabled: boolean) => void }}
 */
function buildHeadingToggle(documentObject, ui, spec) {
    const toggle = createAppDocsToggle(documentObject, ui, {
        ariaLabel: spec.ariaLabel,
        checked: spec.checked,
        className: "heading-toggle-label",
        label: spec.labelText,
        onChange: spec.onChange,
        preventFocusLoss: true,
        title: spec.title,
    });
    return {
        button: toggle.button,
        root: toggle.root,
        setDisabled: toggle.setDisabled,
    };
}

/**
 * Builds the `H1` to `H6` level select and `Numbered` / `Continuous` toggles for a `heading` editor,
 * omitting canonical defaults (`numbered false` and `continuous true`) per `STRAT-DOC-005`.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable heading block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional host `STRAT-UI` kit.
 * @returns {HTMLDivElement}
 */
function buildHeadingControlsRow(documentObject, block, nom, ui = null) {
    const controlsRow = documentObject.createElement("div");
    controlsRow.className = "heading-controls-row";

    const levelSelect = documentObject.createElement("select");
    levelSelect.className = "select-input heading-level-select";
    levelSelect.setAttribute("aria-label", "Heading level");
    const initialLevel = clampHeadingLevel(getBlockFieldInt(block, "level", 2));
    for (const optionSpec of HEADING_LEVEL_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        option.selected = String(initialLevel) === optionSpec.value;
        levelSelect.appendChild(option);
    }
    levelSelect.value = String(initialLevel);
    controlsRow.appendChild(levelSelect);

    const numberedControl = buildHeadingToggle(documentObject, ui, {
        ariaLabel: "Numbered heading",
        checked: getBlockFieldBool(block, "numbered", false),
        labelText: "Numbered",
        onChange: (checked) => {
            if (checked) {
                setBlockDirectField(block, "numbered", [{ kind: "bare", value: "true" }]);
            } else {
                removeBlockDirectField(block, "numbered");
            }
            syncControlStates();
            nom.onDirtyChange?.();
        },
        title: HEADING_NUMBERING_NOTE,
    });
    controlsRow.appendChild(numberedControl.root);

    const continuousControl = buildHeadingToggle(documentObject, ui, {
        ariaLabel: "Continuous numbering",
        checked: getBlockFieldBool(block, "continuous", true),
        labelText: "Continuous",
        onChange: (checked) => {
            if (checked) {
                removeBlockDirectField(block, "continuous");
            } else {
                setBlockDirectField(block, "continuous", [{ kind: "bare", value: "false" }]);
            }
            nom.onDirtyChange?.();
        },
        title: "Continue numbering from previous headings, or uncheck to restart at 1.",
    });
    controlsRow.appendChild(continuousControl.root);

    const numberingNote = documentObject.createElement("span");
    numberingNote.className = "muted-note heading-numbering-note";
    numberingNote.textContent = HEADING_NUMBERING_NOTE;
    controlsRow.appendChild(numberingNote);

    const syncControlStates = () => {
        const currentLevel = clampHeadingLevel(getBlockFieldInt(block, "level", 2));
        const supportsNumbering = currentLevel <= MAX_NUMBERED_HEADING_LEVEL;
        const isNumbered = getBlockFieldBool(block, "numbered", false);
        numberedControl.setDisabled(!supportsNumbering);
        numberedControl.root.classList.toggle("heading-toggle-label-disabled", !supportsNumbering);
        continuousControl.setDisabled(!(supportsNumbering && isNumbered));
        continuousControl.root.classList.toggle(
            "heading-toggle-label-disabled",
            !(supportsNumbering && isNumbered)
        );
        numberingNote.hidden = supportsNumbering;
    };

    levelSelect.addEventListener("change", () => {
        const parsed = Number.parseInt(levelSelect.value, 10);
        if (Number.isSafeInteger(parsed) && parsed >= MIN_HEADING_LEVEL && parsed <= MAX_HEADING_LEVEL) {
            setBlockDirectField(block, "level", [{ kind: "bare", value: String(parsed) }]);
            syncControlStates();
            nom.onDirtyChange?.();
        }
    });

    syncControlStates();
    return controlsRow;
}

/**
 * Builds the inline editor for a `text` block (`body`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable text block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildTextBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const textarea = documentObject.createElement("textarea");
    textarea.className = "text-area block-auto-textarea block-text-area";
    textarea.rows = 1;
    textarea.placeholder = "Write paragraph text (**bold**, *italic*, `code`, [[entityId]])";
    textarea.setAttribute("aria-label", "Text block body");
    textarea.value = getBlockFieldString(block, "body", "");

    const updateBody = (nextValue) => {
        setBlockDirectField(block, "body", [{ kind: "quoted", value: nextValue }]);
        autoSizeTextarea(textarea);
        nom.onDirtyChange?.();
    };
    nom.registerInlineField?.(textarea, updateBody);
    textarea.addEventListener("input", () => updateBody(textarea.value));
    attachInlineKeyHandlers(textarea, true, nom);
    wrapper.appendChild(textarea);

    nom.onRegisterFormatHandler?.((formatKind) => nom.onApplyFormat?.(textarea, formatKind));
    nom.onRegisterFocusTarget?.(textarea);
    return wrapper;
}

/**
 * Builds the minimal resting `text` paragraph surface.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Text block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLDivElement}
 */
function buildTextBlockResting(documentObject, block, nom) {
    const readOnly = Boolean(nom.readOnly);
    const surface = documentObject.createElement("div");
    surface.className = readOnly ? "block-text-body" : "block-text-body inline-editable-surface";

    const bodyText = getBlockFieldString(block, "body", "");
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
                resolveEntityLookup(nom),
                (targetId, blockPath) => nom.onNavigateEntity?.(targetId, blockPath),
                {
                    globalObject: nom.globalObject ?? null,
                    onOpenExternalLink: nom.onOpenExternalLink ?? null,
                }
            )
        );
    }
    if (!readOnly) {
        bindInlineEditTrigger(surface, () => nom.onStartEdit?.(null), nom.globalObject ?? null);
    }
    return surface;
}

/**
 * Clamps a heading level into `[MIN_HEADING_LEVEL, MAX_HEADING_LEVEL]`.
 * @param {number} rawLevel Candidate integer level.
 * @returns {number}
 */
function clampHeadingLevel(rawLevel) {
    if (!Number.isSafeInteger(rawLevel)) {
        return 2;
    }
    return Math.max(MIN_HEADING_LEVEL, Math.min(MAX_HEADING_LEVEL, rawLevel));
}
