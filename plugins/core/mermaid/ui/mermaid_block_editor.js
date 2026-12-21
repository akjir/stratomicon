// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Inline editor view, `NOM-LEX-001` field validation, and debounced live SVG preview for
 * `<stratomicon-mermaid-block>`. Preserves `NOM-EXT-001` unrecognized fields and refuses to mutate
 * the live block AST when candidate field values fail validation.
 */

import {
    SANDBOX_ASSET_PATH,
    getBlockFieldString,
    mountSanitizedSvg,
} from "./mermaid_block_resting.js";
import { renderMermaidDiagram } from "./mermaid_engine.js";
import { MAX_MERMAID_SOURCE_SCALARS, sanitizeMermaidSvg } from "./mermaid_svg_sanitize.js";

const LIVE_PREVIEW_DEBOUNCE_MS = 300;
const MAX_CAPTION_SCALARS = 256;
const MAX_NOM_TOKEN_BYTES = 65_536;

let nextErrorCaptionSequence = 0;

/**
 * @typedef {import("./mermaid_block_resting.js").MermaidHostState} MermaidHostState
 */

/**
 * Builds the inline Edit view with caption input, verbatim monospace source editor, and debounced live preview.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable block AST node.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLDivElement}
 */
export function buildEditorView(documentObject, block, state, renderGeneration) {
    const pluginContext = state.pluginContext;
    const nom = pluginContext.nom;
    nom.onRegisterCardChrome?.("default");
    nom.onRegisterCommitMode?.("ctrl-enter");

    const wrapper = documentObject.createElement("div");
    wrapper.className = "mermaid-block-editor field-stack";

    const captionField = buildCaptionFieldGroup(documentObject, block, nom);
    const previewElements = buildLivePreviewBox(documentObject);
    const sourceField = buildSourceFieldGroup(
        documentObject,
        block,
        nom,
        (nextSource) => {
            scheduleLivePreviewRender(
                documentObject,
                previewElements,
                nextSource,
                state,
                renderGeneration
            );
        }
    );

    wrapper.append(captionField.group, sourceField.group, previewElements.container);
    state.editorState = {
        block,
        previewElements,
        sourceArea: sourceField.sourceArea,
    };

    const initialFocus =
        nom.focusHint?.field === "caption" ? captionField.captionInput : sourceField.sourceArea;
    nom.onRegisterFocusTarget?.(initialFocus);

    void renderIntoPreview(
        documentObject,
        previewElements,
        sourceField.sourceArea.value,
        state,
        renderGeneration
    );
    return wrapper;
}

/**
 * Clears a pending debounced live-preview timer on `state`.
 * @param {MermaidHostState} state Per-host lifecycle state.
 */
export function clearPreviewTimer(state) {
    if (state.previewTimerId !== null) {
        clearTimeout(state.previewTimerId);
        state.previewTimerId = null;
    }
}

/**
 * Renders Mermaid `source` into the inline editor live-preview container while keeping the last
 * valid SVG visible on transient syntax errors during typing.
 * @param {Document} documentObject DOM document factory.
 * @param {{ canvas: HTMLDivElement, container: HTMLDivElement, errorBanner: HTMLDivElement }} previewElements Live preview DOM nodes.
 * @param {string} source Verbatim Mermaid diagram source.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {Promise<void>}
 */
export async function renderIntoPreview(
    documentObject,
    previewElements,
    source,
    state,
    renderGeneration
) {
    const pluginContext = state.pluginContext;
    if (!pluginContext || state.disposed || state.generation !== renderGeneration) {
        return;
    }
    if (source.trim().length === 0) {
        previewElements.errorBanner.hidden = true;
        previewElements.errorBanner.textContent = "";
        previewElements.canvas.classList?.remove("is-stale");
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = "Preview appears here when diagram source is entered.";
        previewElements.canvas.replaceChildren(empty);
        return;
    }

    const rendered = await renderMermaidDiagram({
        documentObject,
        globalObject: pluginContext.nom.globalObject ?? globalThis,
        sandboxUrl: pluginContext.resolveAssetUrl?.(SANDBOX_ASSET_PATH) ?? null,
        signal: pluginContext.signal ?? null,
        source,
        theme: pluginContext.nom.theme ?? "dark",
    });
    if (state.disposed || state.generation !== renderGeneration || pluginContext.signal?.aborted) {
        return;
    }
    if (!rendered.ok || typeof rendered.svg !== "string") {
        previewElements.errorBanner.textContent = rendered.error ?? "Mermaid syntax error.";
        previewElements.errorBanner.hidden = false;
        previewElements.canvas.classList?.add("is-stale");
        return;
    }
    const sanitized = sanitizeMermaidSvg(
        documentObject,
        rendered.svg,
        pluginContext.nom.globalObject ?? globalThis
    );
    if (!sanitized.ok || sanitized.svgElement === null) {
        previewElements.errorBanner.textContent = sanitized.error ?? "Could not sanitize SVG output.";
        previewElements.errorBanner.hidden = false;
        previewElements.canvas.classList?.add("is-stale");
        return;
    }
    previewElements.errorBanner.hidden = true;
    previewElements.errorBanner.textContent = "";
    previewElements.canvas.classList?.remove("is-stale");
    mountSanitizedSvg(documentObject, previewElements.canvas, sanitized.svgElement);
}

/**
 * Validates `value` against `NOM Base 1.0.0` (`NOM-LEX-001` forbidden scalars, `NOM-VAL-002`
 * `65_536`-byte `MAX_TOKEN_BYTES` serialized string limit) and an inclusive Unicode scalar ceiling.
 * @param {string} value Candidate field value.
 * @param {number} maxScalars Inclusive Unicode scalar ceiling.
 * @returns {{ message: string | null, ok: boolean }}
 */
export function validateNomStringValue(value, maxScalars) {
    if (typeof value !== "string") {
        return { message: "Value must be text.", ok: false };
    }
    let scalarCount = 0;
    let serializedBytes = 2;
    for (let index = 0; index < value.length; index += 1) {
        const codePoint = value.codePointAt(index);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint > 0xffff) {
            index += 1;
        }
        if (isForbiddenNomScalar(codePoint)) {
            return {
                message: "Contains unsupported control, BOM, or BiDi override characters.",
                ok: false,
            };
        }
        scalarCount += 1;
        if (scalarCount > maxScalars) {
            return { message: `Text must not exceed ${maxScalars} characters.`, ok: false };
        }
        serializedBytes += nomSerializedScalarBytes(codePoint);
        if (serializedBytes > MAX_NOM_TOKEN_BYTES) {
            return { message: "Text exceeds the 64 KiB NOM string limit.", ok: false };
        }
    }
    return { message: null, ok: true };
}

/**
 * Applies `aria-invalid`, `aria-describedby`, and inline validation error text to an input control.
 * @param {HTMLInputElement | HTMLTextAreaElement} control Target form control.
 * @param {HTMLDivElement} errorCaption Associated inline error element.
 * @param {{ message: string | null, ok: boolean }} validation Validation result.
 */
function applyValidationState(control, errorCaption, validation) {
    control.classList?.toggle("input-invalid", !validation.ok);
    if (validation.ok) {
        control.removeAttribute?.("aria-invalid");
        control.removeAttribute?.("aria-describedby");
        control.title = "";
        errorCaption.textContent = "";
        errorCaption.hidden = true;
        return;
    }
    const message = validation.message ?? "Invalid value.";
    control.setAttribute?.("aria-invalid", "true");
    control.setAttribute?.("aria-describedby", errorCaption.id);
    control.title = message;
    errorCaption.textContent = message;
    errorCaption.hidden = false;
}

/**
 * Attaches Enter / Ctrl+Enter commit and Escape cancel handlers while ignoring IME composition keys.
 * @param {HTMLInputElement | HTMLTextAreaElement} control Target input or textarea.
 * @param {boolean} multiline True when Ctrl+Enter / Cmd+Enter commits instead of Enter.
 * @param {NomHandlerViewContext} nom Block view context.
 */
function attachKeyHandlers(control, multiline, nom) {
    control.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            nom.onCancelInline?.();
            return;
        }
        const shouldCommit = multiline
            ? event.key === "Enter" && (event.ctrlKey || event.metaKey)
            : event.key === "Enter" && !event.shiftKey;
        if (shouldCommit) {
            event.preventDefault();
            nom.onCommitInline?.();
        }
    });
}

/**
 * Builds the optional caption input field group for inline Edit mode.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable block AST node.
 * @param {NomHandlerViewContext} nom Block view context.
 * @returns {{ captionInput: HTMLInputElement, group: HTMLDivElement }}
 */
function buildCaptionFieldGroup(documentObject, block, nom) {
    const group = documentObject.createElement("div");
    group.className = "field-stack-compact";
    const errorCaption = buildErrorCaption(documentObject, "caption");

    const captionInput = documentObject.createElement("input");
    captionInput.type = "text";
    captionInput.className = "text-input mermaid-caption-input";
    captionInput.placeholder = "Optional caption";
    captionInput.setAttribute("aria-label", "Mermaid diagram caption");
    captionInput.setAttribute("data-nom-plain-input", "true");
    captionInput.value = getBlockFieldString(block, "caption", "");
    applyValidationState(
        captionInput,
        errorCaption,
        validateNomStringValue(captionInput.value, MAX_CAPTION_SCALARS)
    );

    captionInput.addEventListener("input", () => {
        const validation = validateNomStringValue(captionInput.value, MAX_CAPTION_SCALARS);
        applyValidationState(captionInput, errorCaption, validation);
        if (!validation.ok) {
            return;
        }
        if (captionInput.value.trim().length === 0) {
            removeBlockDirectField(block, "caption");
        } else {
            setBlockDirectField(block, "caption", captionInput.value);
        }
        nom.onDirtyChange?.();
    });
    attachKeyHandlers(captionInput, false, nom);
    group.append(captionInput, errorCaption);
    return { captionInput, group };
}

/**
 * Creates a hidden inline field validation caption element with a unique DOM ID.
 * @param {Document} documentObject DOM document factory.
 * @param {string} fieldName Logical field key.
 * @returns {HTMLDivElement}
 */
function buildErrorCaption(documentObject, fieldName) {
    nextErrorCaptionSequence += 1;
    const caption = documentObject.createElement("div");
    caption.className = "mermaid-field-error";
    caption.id = `mermaid-field-error-${fieldName}-${nextErrorCaptionSequence}`;
    caption.setAttribute("role", "alert");
    caption.hidden = true;
    return caption;
}

/**
 * Builds the debounced live SVG preview container rendered beneath the inline editor textarea.
 * @param {Document} documentObject DOM document factory.
 * @returns {{ canvas: HTMLDivElement, container: HTMLDivElement, errorBanner: HTMLDivElement }}
 */
function buildLivePreviewBox(documentObject) {
    const container = documentObject.createElement("div");
    container.className = "mermaid-block-live-preview";

    const header = documentObject.createElement("div");
    header.className = "mermaid-block-preview-header";
    header.textContent = "Live preview";

    const errorBanner = documentObject.createElement("div");
    errorBanner.className = "mermaid-block-preview-error";
    errorBanner.setAttribute("role", "alert");
    errorBanner.hidden = true;

    const canvas = documentObject.createElement("div");
    canvas.className = "mermaid-block-preview-canvas";

    container.append(header, errorBanner, canvas);
    return { canvas, container, errorBanner };
}

/**
 * Builds the verbatim monospace Mermaid source `<textarea>` group with validation and live preview hook.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable block AST node.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {(nextSource: string) => void} onValidSourceChange Callback invoked when valid source changes.
 * @returns {{ group: HTMLDivElement, sourceArea: HTMLTextAreaElement }}
 */
function buildSourceFieldGroup(documentObject, block, nom, onValidSourceChange) {
    const group = documentObject.createElement("div");
    group.className = "field-stack-compact";
    const errorCaption = buildErrorCaption(documentObject, "body");

    const sourceArea = documentObject.createElement("textarea");
    sourceArea.className = "text-area mermaid-source-area";
    sourceArea.rows = 6;
    sourceArea.placeholder = "flowchart TD\n    A[Start] --> B[End]";
    sourceArea.setAttribute("aria-label", "Mermaid diagram source");
    sourceArea.setAttribute("data-nom-plain-input", "true");
    sourceArea.setAttribute("autocapitalize", "off");
    sourceArea.setAttribute("autocomplete", "off");
    sourceArea.setAttribute("autocorrect", "off");
    sourceArea.setAttribute("spellcheck", "false");
    sourceArea.setAttribute("wrap", "off");
    sourceArea.value = getBlockFieldString(block, "body", "");
    applyValidationState(
        sourceArea,
        errorCaption,
        validateNomStringValue(sourceArea.value, MAX_MERMAID_SOURCE_SCALARS)
    );

    sourceArea.addEventListener("input", () => {
        const validation = validateNomStringValue(sourceArea.value, MAX_MERMAID_SOURCE_SCALARS);
        applyValidationState(sourceArea, errorCaption, validation);
        if (!validation.ok) {
            return;
        }
        setBlockDirectField(block, "body", sourceArea.value);
        nom.onDirtyChange?.();
        onValidSourceChange(sourceArea.value);
    });
    attachKeyHandlers(sourceArea, true, nom);
    group.append(sourceArea, errorCaption);
    return { group, sourceArea };
}

/**
 * Returns true when `codePoint` is rejected by `NOM Base 1.0.0` (`NOM-LEX-001`) string lexing/serialization.
 * @param {number} codePoint Unicode scalar or unpaired UTF-16 surrogate code point.
 * @returns {boolean}
 */
function isForbiddenNomScalar(codePoint) {
    if (codePoint <= 0x08 || codePoint === 0x0b || codePoint === 0x0c) {
        return true;
    }
    if (codePoint >= 0x0e && codePoint <= 0x1f) {
        return true;
    }
    if (codePoint >= 0x7f && codePoint <= 0x9f) {
        return true;
    }
    if (codePoint >= 0x202a && codePoint <= 0x202e) {
        return true;
    }
    if (codePoint >= 0x2066 && codePoint <= 0x2069) {
        return true;
    }
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
        return true;
    }
    return codePoint === 0xfeff;
}

/**
 * Returns the UTF-8 byte length occupied by one decoded scalar inside a serialized `.nom` `QuotedString`.
 * @param {number} codePoint Validated Unicode scalar value.
 * @returns {number}
 */
function nomSerializedScalarBytes(codePoint) {
    if (
        codePoint === 0x09 ||
        codePoint === 0x0a ||
        codePoint === 0x0d ||
        codePoint === 0x22 ||
        codePoint === 0x5c
    ) {
        return 2;
    }
    if (codePoint <= 0x7f) {
        return 1;
    }
    if (codePoint <= 0x7ff) {
        return 2;
    }
    if (codePoint <= 0xffff) {
        return 3;
    }
    return 4;
}

/**
 * Removes all direct fields named `fieldName` from `block.children` while preserving all other
 * fields and sub-blocks (`NOM-EXT-001`).
 * @param {NomBlock} block Mutable block AST node.
 * @param {string} fieldName Direct field identifier.
 */
function removeBlockDirectField(block, fieldName) {
    if (!Array.isArray(block.children)) {
        return;
    }
    block.children = block.children.filter(
        (member) => !(member.kind === "field" && member.name === fieldName)
    );
}

/**
 * Schedules a debounced (`300 ms`) live preview update while editing.
 * @param {Document} documentObject DOM document factory.
 * @param {{ canvas: HTMLDivElement, container: HTMLDivElement, errorBanner: HTMLDivElement }} previewElements Live preview DOM nodes.
 * @param {string} nextSource Updated Mermaid diagram source.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 */
function scheduleLivePreviewRender(
    documentObject,
    previewElements,
    nextSource,
    state,
    renderGeneration
) {
    clearPreviewTimer(state);
    state.previewTimerId = setTimeout(() => {
        state.previewTimerId = null;
        void renderIntoPreview(documentObject, previewElements, nextSource, state, renderGeneration);
    }, LIVE_PREVIEW_DEBOUNCE_MS);
}

/**
 * Updates an existing direct string field or appends it to `block.children` preserving sibling order.
 * @param {NomBlock} block Mutable block AST node.
 * @param {string} fieldName Direct field identifier.
 * @param {string} value Quoted string value.
 */
function setBlockDirectField(block, fieldName, value) {
    if (!Array.isArray(block.children)) {
        block.children = [];
    }
    for (const member of block.children) {
        if (member.kind === "field" && member.name === fieldName) {
            member.arguments = [{ kind: "quoted", value }];
            return;
        }
    }
    block.children.push({
        arguments: [{ kind: "quoted", value }],
        kind: "field",
        name: fieldName,
    });
}
