// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party `STRAT-PLUGIN 0.3.0` `<stratomicon-code-block>` Web Component renderer.
 * Displays verbatim monospace code with an optional language label and clipboard copy action.
 */

import {
    attachInlineKeyHandlers,
    bindInlineEditTrigger,
    preventMouseDownFocusLoss,
    validateNomStringControl,
} from "./block_ui_helpers.js";
import {
    getBlockFieldString,
    removeBlockDirectField,
    setBlockDirectField,
} from "./nom_ast_helpers.js";
import { autoSizeTextarea } from "./views.js";

/** @type {WeakMap<HTMLElement, { copyFeedbackTimerId: ReturnType<typeof setTimeout> | null, generation: number, isDisposed: boolean }>} */
const CODE_BLOCK_HOST_STATES = new WeakMap();
const COPY_FEEDBACK_DURATION_MS = 1500;
const MAX_CODE_LANGUAGE_SCALARS = 64;
let nextErrorCaptionSequence = 0;

/**
 * Clears active copy-feedback timers and marks `host` disposed when unmounted from the DOM.
 * @param {HTMLElement} host Custom element host node.
 */
export function disposeCodeBlockHost(host) {
    const state = CODE_BLOCK_HOST_STATES.get(host);
    if (!state) {
        return;
    }
    state.isDisposed = true;
    state.generation += 1;
    clearFeedbackTimer(state);
    CODE_BLOCK_HOST_STATES.delete(host);
}

/**
 * Renders the `<stratomicon-code-block>` resting verbatim view or inline editor.
 * @param {HTMLElement} host Custom element host node.
 * @param {NomPluginContext} pluginContext Frozen plugin + `.nom` context.
 */
export function renderCodeBlockView(host, pluginContext) {
    const documentObject = host.ownerDocument;
    const nom = pluginContext.nom;
    const block = nom.block;
    const hostState = getOrCreateHostState(host);
    clearFeedbackTimer(hostState);
    hostState.isDisposed = false;
    hostState.generation += 1;
    const renderGeneration = hostState.generation;

    if (!block) {
        host.replaceChildren();
        return;
    }
    if (nom.isEditing && !nom.readOnly) {
        nom.onRegisterCardChrome?.("default");
        const { bodyTextarea, wrapper } = buildCodeBlockEditor(documentObject, block, nom);
        host.replaceChildren(wrapper);
        autoSizeTextarea(bodyTextarea);
        return;
    }
    nom.onRegisterCardChrome?.("framed");
    host.replaceChildren(
        buildCodeBlockResting(documentObject, block, nom, hostState, renderGeneration)
    );
}

/**
 * Applies field-level validity styling, accessible error caption text, and `aria-describedby`
 * attributes from a `NOM Base 1.0.0` string check.
 * @param {HTMLInputElement | HTMLTextAreaElement} control Target input or textarea element.
 * @param {HTMLDivElement} errorCaption Associated inline error caption element.
 * @param {{ message: string | null, ok: boolean }} validation Validation outcome.
 */
function applyControlValidationState(control, errorCaption, validation) {
    control.classList?.toggle("input-invalid", !validation.ok);
    if (validation.ok) {
        control.removeAttribute?.("aria-invalid");
        control.removeAttribute?.("aria-describedby");
        control.title = "";
        errorCaption.textContent = "";
        errorCaption.hidden = true;
        return;
    }
    const errorMessage = validation.message ?? "Invalid value.";
    control.setAttribute?.("aria-invalid", "true");
    control.setAttribute?.("aria-describedby", errorCaption.id);
    control.title = errorMessage;
    errorCaption.textContent = errorMessage;
    errorCaption.hidden = false;
}

/**
 * Builds the verbatim `body` textarea group with inline validation feedback and autosave gating.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable code block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {{ bodyTextarea: HTMLTextAreaElement, group: HTMLDivElement }}
 */
function buildBodyFieldGroup(documentObject, block, nom) {
    const group = documentObject.createElement("div");
    group.className = "field-stack-compact";
    const errorCaption = buildFieldErrorCaption(documentObject, "body");

    const bodyTextarea = documentObject.createElement("textarea");
    bodyTextarea.className = "text-area block-auto-textarea code-body-area";
    bodyTextarea.rows = 3;
    bodyTextarea.placeholder = "Write or paste code...";
    bodyTextarea.setAttribute("aria-label", "Code block body");
    bodyTextarea.setAttribute("autocapitalize", "off");
    bodyTextarea.setAttribute("autocomplete", "off");
    bodyTextarea.setAttribute("autocorrect", "off");
    bodyTextarea.setAttribute("spellcheck", "false");
    bodyTextarea.setAttribute("wrap", "off");
    bodyTextarea.value = getBlockFieldString(block, "body", "");
    applyControlValidationState(
        bodyTextarea,
        errorCaption,
        validateNomStringControl(bodyTextarea.value)
    );
    bodyTextarea.addEventListener("input", () => {
        const validation = validateNomStringControl(bodyTextarea.value);
        applyControlValidationState(bodyTextarea, errorCaption, validation);
        autoSizeTextarea(bodyTextarea);
        if (!validation.ok) {
            return;
        }
        setBlockDirectField(block, "body", [{ kind: "quoted", value: bodyTextarea.value }]);
        nom.onDirtyChange?.();
    });
    attachInlineKeyHandlers(bodyTextarea, true, nom);
    group.append(bodyTextarea, errorCaption);
    return { bodyTextarea, group };
}

/**
 * Builds the inline editor for a `code` block (optional `language` input + verbatim `body` textarea),
 * preserving all unrecognized extra fields and sub-blocks untouched (`NOM-EXT-001`).
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable code block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {{ bodyTextarea: HTMLTextAreaElement, wrapper: HTMLDivElement }}
 */
function buildCodeBlockEditor(documentObject, block, nom) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "field-stack";

    const languageField = buildLanguageFieldGroup(documentObject, block, nom);
    const bodyField = buildBodyFieldGroup(documentObject, block, nom);
    wrapper.append(languageField.group, bodyField.group);

    const initialFocus =
        nom.focusHint?.field === "language" ? languageField.languageInput : bodyField.bodyTextarea;
    nom.onRegisterFocusTarget?.(initialFocus);
    return { bodyTextarea: bodyField.bodyTextarea, wrapper };
}

/**
 * Builds the top resting header strip holding the optional language label and right-aligned Copy button.
 * @param {Document} documentObject DOM document factory.
 * @param {string} languageText Trimmed optional language label.
 * @param {string} bodyText Verbatim code block body text.
 * @param {boolean} readOnly True in Display mode.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ copyFeedbackTimerId: ReturnType<typeof setTimeout> | null, generation: number, isDisposed: boolean }} hostState Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {HTMLDivElement}
 */
function buildCodeBlockHeader(
    documentObject,
    languageText,
    bodyText,
    readOnly,
    nom,
    hostState,
    renderGeneration
) {
    const header = documentObject.createElement("div");
    header.className = "code-block-header";
    if (languageText.length > 0) {
        const languageBadge = documentObject.createElement("span");
        languageBadge.className = readOnly
            ? "code-block-language"
            : "code-block-language inline-editable-surface";
        languageBadge.textContent = languageText;
        if (!readOnly) {
            bindInlineEditTrigger(
                languageBadge,
                () => nom.onStartEdit?.({ field: "language" }),
                nom.globalObject ?? null
            );
        }
        header.appendChild(languageBadge);
    }
    header.appendChild(
        buildCopyButton(documentObject, bodyText, nom, hostState, renderGeneration)
    );
    return header;
}

/**
 * Builds the resting verbatim `<pre><code>` surface (or empty placeholder).
 * @param {Document} documentObject DOM document factory.
 * @param {string} bodyText Verbatim code block body text.
 * @param {boolean} readOnly True in Display mode.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {HTMLPreElement}
 */
function buildCodeBlockPre(documentObject, bodyText, readOnly, nom) {
    const preElement = documentObject.createElement("pre");
    preElement.className = readOnly
        ? "code-block-pre"
        : "code-block-pre inline-editable-surface";
    preElement.tabIndex = 0;
    if (bodyText.length === 0) {
        const placeholder = documentObject.createElement("span");
        placeholder.className = "inline-placeholder";
        placeholder.textContent = readOnly ? "Empty code block" : "Click to write code...";
        preElement.appendChild(placeholder);
    } else {
        const codeElement = documentObject.createElement("code");
        codeElement.className = "code-block-content";
        codeElement.textContent = bodyText;
        preElement.appendChild(codeElement);
    }
    if (!readOnly) {
        bindInlineEditTrigger(
            preElement,
            () => nom.onStartEdit?.({ field: "body" }),
            nom.globalObject ?? null
        );
    }
    return preElement;
}

/**
 * Builds the resting `code` block container combining header and verbatim `<pre><code>` body.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Code block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ copyFeedbackTimerId: ReturnType<typeof setTimeout> | null, generation: number, isDisposed: boolean }} hostState Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render token guarding async timer/DOM updates.
 * @returns {HTMLDivElement}
 */
function buildCodeBlockResting(documentObject, block, nom, hostState, renderGeneration) {
    const readOnly = Boolean(nom.readOnly);
    const languageText = getBlockFieldString(block, "language", "").trim();
    const bodyText = getBlockFieldString(block, "body", "");

    const container = documentObject.createElement("div");
    container.className = "code-block-resting";
    container.append(
        buildCodeBlockHeader(
            documentObject,
            languageText,
            bodyText,
            readOnly,
            nom,
            hostState,
            renderGeneration
        ),
        buildCodeBlockPre(documentObject, bodyText, readOnly, nom)
    );
    return container;
}

/**
 * Builds the top-right Copy button with icon, non-bubbling click handler, focus-loss prevention,
 * and transient `"Copied"` state.
 * @param {Document} documentObject DOM document factory.
 * @param {string} bodyText Verbatim code block body text.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ copyFeedbackTimerId: ReturnType<typeof setTimeout> | null, generation: number, isDisposed: boolean }} hostState Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render token guarding async timer/DOM updates.
 * @returns {HTMLButtonElement}
 */
function buildCopyButton(documentObject, bodyText, nom, hostState, renderGeneration) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs btn-ghost code-block-copy-btn";
    button.disabled = bodyText.length === 0;
    renderCopyButtonContent(documentObject, button, nom, false);
    preventMouseDownFocusLoss(button);

    button.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.key === "Enter" || event.key === "F2") {
            event.stopPropagation();
        }
    });
    button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (button.disabled) {
            return;
        }
        void handleCopyButtonClick(
            documentObject,
            button,
            bodyText,
            nom,
            hostState,
            renderGeneration
        );
    });
    return button;
}

/**
 * Builds a hidden live-region caption element surfacing field-level validation feedback on all input modes.
 * @param {Document} documentObject DOM document factory.
 * @param {string} fieldName Field role label used in the unique caption ID.
 * @returns {HTMLDivElement}
 */
function buildFieldErrorCaption(documentObject, fieldName) {
    nextErrorCaptionSequence += 1;
    const caption = documentObject.createElement("div");
    caption.id = `code-field-error-${fieldName}-${nextErrorCaptionSequence}`;
    caption.className = "code-field-error";
    caption.setAttribute("role", "alert");
    caption.setAttribute("aria-live", "polite");
    caption.hidden = true;
    return caption;
}

/**
 * Builds the optional `language` input group with inline validation feedback and autosave gating.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable code block AST.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {{ group: HTMLDivElement, languageInput: HTMLInputElement }}
 */
function buildLanguageFieldGroup(documentObject, block, nom) {
    const group = documentObject.createElement("div");
    group.className = "field-stack-compact";
    const errorCaption = buildFieldErrorCaption(documentObject, "language");

    const languageInput = documentObject.createElement("input");
    languageInput.type = "text";
    languageInput.className = "text-input code-language-input";
    languageInput.maxLength = MAX_CODE_LANGUAGE_SCALARS * 2;
    languageInput.placeholder = "Language (optional)";
    languageInput.setAttribute("aria-label", "Code language");
    languageInput.setAttribute("autocapitalize", "off");
    languageInput.setAttribute("autocomplete", "off");
    languageInput.setAttribute("autocorrect", "off");
    languageInput.setAttribute("spellcheck", "false");
    languageInput.value = getBlockFieldString(block, "language", "");
    applyControlValidationState(
        languageInput,
        errorCaption,
        validateNomStringControl(languageInput.value.trim(), MAX_CODE_LANGUAGE_SCALARS)
    );
    languageInput.addEventListener("input", () => {
        updateLanguageField(block, languageInput, errorCaption, nom);
    });
    attachInlineKeyHandlers(languageInput, false, nom);
    group.append(languageInput, errorCaption);
    return { group, languageInput };
}

/**
 * Cancels any pending `"Copied"` reset timer stored on `hostState`.
 * @param {{ copyFeedbackTimerId: ReturnType<typeof setTimeout> | null }} hostState Per-host lifecycle state.
 */
function clearFeedbackTimer(hostState) {
    if (hostState.copyFeedbackTimerId !== null) {
        clearTimeout(hostState.copyFeedbackTimerId);
        hostState.copyFeedbackTimerId = null;
    }
}

/**
 * Writes verbatim code text to the clipboard via `nom.onCopyText` (preferred) or Web Clipboard fallback.
 * @param {Document} documentObject DOM document factory.
 * @param {string} bodyText Verbatim code block body text.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {Promise<boolean>}
 */
async function copyCodeText(documentObject, bodyText, nom) {
    if (typeof nom.onCopyText === "function") {
        try {
            return Boolean(await nom.onCopyText(bodyText, "code"));
        } catch {
            return false;
        }
    }
    const clipboard =
        nom.globalObject?.navigator?.clipboard ??
        documentObject?.defaultView?.navigator?.clipboard ??
        null;
    if (typeof clipboard?.writeText === "function") {
        try {
            await clipboard.writeText(bodyText);
            return true;
        } catch {
            return false;
        }
    }
    return false;
}

/**
 * Returns or initializes the per-host lifecycle state record tracked in `CODE_BLOCK_HOST_STATES`.
 * @param {HTMLElement} host Custom element host node.
 * @returns {{ copyFeedbackTimerId: ReturnType<typeof setTimeout> | null, generation: number, isDisposed: boolean }}
 */
function getOrCreateHostState(host) {
    let state = CODE_BLOCK_HOST_STATES.get(host);
    if (!state) {
        state = {
            copyFeedbackTimerId: null,
            generation: 0,
            isDisposed: false,
        };
        CODE_BLOCK_HOST_STATES.set(host, state);
    }
    return state;
}

/**
 * Executes the Copy button click, updating button feedback and scheduling reset when still mounted.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLButtonElement} button Copy button element.
 * @param {string} bodyText Verbatim code block body text.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ copyFeedbackTimerId: ReturnType<typeof setTimeout> | null, generation: number, isDisposed: boolean }} hostState Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render token.
 */
async function handleCopyButtonClick(
    documentObject,
    button,
    bodyText,
    nom,
    hostState,
    renderGeneration
) {
    const copied = await copyCodeText(documentObject, bodyText, nom);
    if (!copied || !isRenderActive(button, hostState, renderGeneration)) {
        return;
    }
    renderCopyButtonContent(documentObject, button, nom, true);
    scheduleCopyFeedbackReset(documentObject, button, nom, hostState, renderGeneration);
}

/**
 * Returns true when `button` is still mounted and belongs to the active render generation of `hostState`.
 * @param {HTMLButtonElement} button Copy button element.
 * @param {{ generation: number, isDisposed: boolean }} hostState Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render token.
 * @returns {boolean}
 */
function isRenderActive(button, hostState, renderGeneration) {
    return (
        !hostState.isDisposed &&
        hostState.generation === renderGeneration &&
        button.isConnected !== false
    );
}

/**
 * Synchronizes the Copy button's icon, label, CSS modifier, and accessible metadata.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLButtonElement} button Copy button element.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {boolean} copied True while displaying transient `"Copied"` feedback.
 */
function renderCopyButtonContent(documentObject, button, nom, copied) {
    const labelText = copied ? "Copied" : "Copy";
    const accessibleLabel = copied ? "Copied" : "Copy code";
    button.classList.toggle("code-block-copy-btn-copied", copied);
    button.setAttribute("aria-label", accessibleLabel);
    button.title = accessibleLabel;

    const fragment = documentObject.createDocumentFragment();
    if (typeof nom.createIcon === "function") {
        const iconNode = nom.createIcon(copied ? "check" : "copy", "code-block-copy-icon");
        if (iconNode) {
            fragment.appendChild(iconNode);
        }
    }
    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "code-block-copy-label";
    labelSpan.textContent = labelText;
    fragment.appendChild(labelSpan);
    button.replaceChildren(fragment);
}

/**
 * Schedules a bounded timer restoring `"Copy"` button visuals after transient `"Copied"` feedback.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLButtonElement} button Copy button element.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {{ copyFeedbackTimerId: ReturnType<typeof setTimeout> | null, generation: number, isDisposed: boolean }} hostState Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render token.
 */
function scheduleCopyFeedbackReset(documentObject, button, nom, hostState, renderGeneration) {
    clearFeedbackTimer(hostState);
    hostState.copyFeedbackTimerId = setTimeout(() => {
        hostState.copyFeedbackTimerId = null;
        if (!isRenderActive(button, hostState, renderGeneration)) {
            return;
        }
        renderCopyButtonContent(documentObject, button, nom, false);
    }, COPY_FEEDBACK_DURATION_MS);
}

/**
 * Validates and updates or removes the optional `language` direct field on `block`.
 * @param {NomBlock} block Mutable code block AST.
 * @param {HTMLInputElement} languageInput Language input element.
 * @param {HTMLDivElement} errorCaption Associated inline error caption element.
 * @param {NomHandlerViewContext} nom Block view context.
 */
function updateLanguageField(block, languageInput, errorCaption, nom) {
    const trimmed = languageInput.value.trim();
    const validation = validateNomStringControl(trimmed, MAX_CODE_LANGUAGE_SCALARS);
    applyControlValidationState(languageInput, errorCaption, validation);
    if (!validation.ok) {
        return;
    }
    if (trimmed.length === 0) {
        removeBlockDirectField(block, "language");
    } else {
        setBlockDirectField(block, "language", [{ kind: "quoted", value: trimmed }]);
    }
    nom.onDirtyChange?.();
}
