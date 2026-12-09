// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party optional Core `STRAT-PLUGIN 0.3.0` `<stratomicon-mermaid-block>` Web Component.
 * Renders `mermaid_diagram` blocks via an isolated hidden `<iframe>` sandbox, provides inline
 * editing with debounced live preview, preserves `NOM-EXT-001` extra fields, and exposes
 * `disposePluginRuntime()` / `trimPluginMemory()` for zero-footprint unload.
 */

import {
    acquireMermaidMount,
    disposeMermaidRuntime,
    releaseMermaidMount,
    renderMermaidDiagram,
    trimMermaidMemory,
} from "./mermaid_engine.js";
import { MAX_MERMAID_SOURCE_SCALARS, sanitizeMermaidSvg } from "./mermaid_svg_sanitize.js";

const COPY_FEEDBACK_DURATION_MS = 1500;
const LIVE_PREVIEW_DEBOUNCE_MS = 300;
const MAX_CAPTION_SCALARS = 256;
const MAX_NOM_SERIALIZED_STRING_BYTES = 65_534;
const SANDBOX_ASSET_PATH = "ui/mermaid-sandbox.html";
const SHADOW_SVG_STYLES =
    ":host{display:block;width:100%;}svg.mermaid-block-svg{display:block;max-width:100%;height:auto;margin:0 auto;}";
const TAG_NAME = "stratomicon-mermaid-block";

let nextErrorCaptionSequence = 0;

/**
 * @typedef {{
 *   abortCleanup: (() => void) | null,
 *   copyFeedbackTimerId: ReturnType<typeof setTimeout> | null,
 *   disposed: boolean,
 *   editorState: {
 *     block: NomBlock,
 *     previewElements: { canvas: HTMLDivElement, container: HTMLDivElement, errorBanner: HTMLDivElement },
 *     sourceArea: HTMLTextAreaElement,
 *   } | null,
 *   generation: number,
 *   mountAcquired: boolean,
 *   pluginContext: NomPluginContext | null,
 *   previewTimerId: ReturnType<typeof setTimeout> | null,
 * }} MermaidHostState
 */

/** @type {WeakMap<HTMLElement, MermaidHostState>} */
const HOST_STATES = new WeakMap();

/**
 * Tears down the isolated Mermaid sandbox iframe and cached SVG state when the plugin is disabled
 * or unloaded by the App Shell.
 */
export function disposePluginRuntime() {
    disposeMermaidRuntime();
}

/**
 * Registers `<stratomicon-mermaid-block>` in `globalObject.customElements` idempotently.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerNomComponents(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    const BaseElement = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement));
    if (typeof registry.get === "function" && registry.get(TAG_NAME)) {
        return;
    }

    class StratomiconMermaidBlock extends BaseElement {
        /**
         * Receives initial frozen plugin + `.nom` context from `mountNomPluginElement`.
         * @param {NomPluginContext} pluginContext Scoped plugin context.
         */
        setPluginContext(pluginContext) {
            const state = getOrCreateHostState(this);
            state.disposed = false;
            state.pluginContext = pluginContext;
            ensureMountAcquired(state);
            bindSignalAbortCleanup(this, state, pluginContext.signal ?? null);
            renderHost(this, state);
        }

        /**
         * Handles incremental `.nom` context updates without recreating the custom element.
         * Preserves active inline editor DOM, focus, and cursor when only `theme` changes.
         * @param {Readonly<NomHandlerViewContext>} nextNomContext Updated `.nom` view context.
         */
        updateNomContext(nextNomContext) {
            const state = getOrCreateHostState(this);
            if (!state.pluginContext) {
                return;
            }
            const previousNom = state.pluginContext.nom;
            state.disposed = false;
            state.pluginContext = Object.freeze({
                ...state.pluginContext,
                nom: nextNomContext,
            });
            ensureMountAcquired(state);
            if (isSameInlineEditSession(state, previousNom, nextNomContext)) {
                if ((previousNom?.theme ?? "dark") !== (nextNomContext?.theme ?? "dark")) {
                    clearPreviewTimer(state);
                    state.generation += 1;
                    void renderIntoPreview(
                        this.ownerDocument,
                        state.editorState.previewElements,
                        state.editorState.sourceArea.value,
                        state,
                        state.generation
                    );
                }
                return;
            }
            renderHost(this, state);
        }

        /**
         * Cancels timers, aborts stale renders, and releases the active sandbox mount reference.
         */
        disconnectedCallback() {
            disposeHostState(this);
        }
    }

    registry.define(TAG_NAME, StratomiconMermaidBlock);
}

/**
 * Reclaims idle sandbox iframe memory and cached SVGs on background visibility hide or vault close.
 */
export function trimPluginMemory() {
    trimMermaidMemory();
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
 * Subscribes once to `signal` so host teardown aborts pending timers and releases mount count immediately.
 * @param {HTMLElement} host Custom element host.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {AbortSignal | null} signal Per-mount abort signal.
 */
function bindSignalAbortCleanup(host, state, signal) {
    if (typeof state.abortCleanup === "function") {
        state.abortCleanup();
        state.abortCleanup = null;
    }
    if (!signal || typeof signal.addEventListener !== "function") {
        return;
    }
    if (signal.aborted) {
        disposeHostState(host);
        return;
    }
    const onAbort = () => disposeHostState(host);
    signal.addEventListener("abort", onAbort, { once: true });
    state.abortCleanup = () => signal.removeEventListener("abort", onAbort);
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
        if (captionInput.value.trim().length === 0) {
            removeBlockDirectField(block, "caption");
        } else {
            setBlockDirectField(block, "caption", captionInput.value);
        }
        if (validation.ok) {
            nom.onDirtyChange?.();
        }
    });
    attachKeyHandlers(captionInput, false, nom);
    group.append(captionInput, errorCaption);
    return { captionInput, group };
}

/**
 * Builds the Copy source button for the resting header strip.
 * @param {Document} documentObject DOM document factory.
 * @param {string} sourceText Verbatim Mermaid body text.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLButtonElement | null}
 */
function buildCopyButton(documentObject, sourceText, nom, state, renderGeneration) {
    if (typeof nom.onCopyText !== "function") {
        return null;
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs btn-ghost mermaid-block-copy-btn";
    button.disabled = sourceText.length === 0;
    button.setAttribute("aria-label", "Copy diagram source");
    button.title = "Copy diagram source";

    const syncLabel = (copied) => {
        button.classList?.toggle("mermaid-block-copy-btn-copied", copied);
        button.replaceChildren();
        if (typeof nom.createIcon === "function") {
            button.appendChild(nom.createIcon(copied ? "check" : "copy", "mermaid-block-copy-icon"));
        }
        const label = documentObject.createElement("span");
        label.textContent = copied ? "Copied" : "Copy";
        button.appendChild(label);
    };
    syncLabel(false);

    button.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
        event.stopPropagation();
        if (sourceText.length === 0 || state.disposed) {
            return;
        }
        void Promise.resolve(nom.onCopyText?.(sourceText, "diagram source")).then((copied) => {
            if (!copied || state.disposed || state.generation !== renderGeneration) {
                return;
            }
            syncLabel(true);
            clearCopyFeedbackTimer(state);
            state.copyFeedbackTimerId = setTimeout(() => {
                state.copyFeedbackTimerId = null;
                if (!state.disposed && state.generation === renderGeneration) {
                    syncLabel(false);
                }
            }, COPY_FEEDBACK_DURATION_MS);
        });
    });
    return button;
}

/**
 * Builds the inline Edit view with caption input, verbatim monospace source editor, and debounced live preview.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Mutable block AST node.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLDivElement}
 */
function buildEditorView(documentObject, block, state, renderGeneration) {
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
 * Returns true when an incoming `.nom` context update stays in inline Edit mode on the same block
 * so the active `<textarea>` and caption `<input>` DOM nodes, focus, and cursor stay intact.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {Readonly<NomHandlerViewContext>} previousNom Previous `.nom` view context.
 * @param {Readonly<NomHandlerViewContext>} nextNom Next `.nom` view context.
 * @returns {boolean}
 */
function isSameInlineEditSession(state, previousNom, nextNom) {
    return Boolean(
        state.editorState !== null &&
            previousNom?.isEditing &&
            !previousNom?.readOnly &&
            nextNom?.isEditing &&
            !nextNom?.readOnly &&
            state.editorState.block === nextNom.block
    );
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
 * Builds the syntax/sanitization error notice paired with verbatim source fallback.
 * @param {Document} documentObject DOM document factory.
 * @param {string} errorMessage Concise failure note.
 * @param {string} sourceText Verbatim Mermaid source.
 * @returns {HTMLDivElement}
 */
function buildErrorFallback(documentObject, errorMessage, sourceText) {
    const box = documentObject.createElement("div");
    box.className = "mermaid-block-error";
    box.setAttribute("role", "alert");

    const title = documentObject.createElement("div");
    title.className = "mermaid-block-error-title";
    title.textContent = "Mermaid syntax error";

    const detail = documentObject.createElement("p");
    detail.className = "mermaid-block-error-message";
    detail.textContent = errorMessage;

    const pre = documentObject.createElement("pre");
    pre.className = "mermaid-block-fallback-source";
    const code = documentObject.createElement("code");
    code.textContent = sourceText;
    pre.appendChild(code);

    box.append(title, detail, pre);
    return box;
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
 * Builds the resting Display / Edit view showing header strip, rendered SVG canvas, and optional caption.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Block AST node.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLDivElement}
 */
function buildRestingView(documentObject, block, state, renderGeneration) {
    const nom = state.pluginContext.nom;
    nom.onRegisterCardChrome?.("framed");
    const readOnly = Boolean(nom.readOnly);
    const sourceText = getBlockFieldString(block, "body", "");
    const captionText = getBlockFieldString(block, "caption", "").trim();

    const wrapper = documentObject.createElement("div");
    wrapper.className = "mermaid-block-resting";

    const header = documentObject.createElement("div");
    header.className = "mermaid-block-header";
    const badge = documentObject.createElement("span");
    badge.className = "mermaid-block-label";
    badge.textContent = "Mermaid";
    header.appendChild(badge);

    const copyButton = buildCopyButton(documentObject, sourceText, nom, state, renderGeneration);
    if (copyButton !== null) {
        header.appendChild(copyButton);
    }
    wrapper.appendChild(header);

    const canvas = documentObject.createElement("div");
    canvas.className = "mermaid-block-canvas";
    wrapper.appendChild(canvas);

    if (sourceText.trim().length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "inline-placeholder";
        empty.textContent = readOnly
            ? "Empty Mermaid diagram"
            : "Click to write a Mermaid diagram...";
        canvas.appendChild(empty);
    } else {
        const loading = documentObject.createElement("span");
        loading.className = "mermaid-block-loading";
        loading.textContent = "Rendering diagram...";
        canvas.appendChild(loading);
        void renderIntoRestingCanvas(documentObject, canvas, sourceText, state, renderGeneration);
    }

    if (captionText.length > 0) {
        const caption = documentObject.createElement("div");
        caption.className = "mermaid-block-caption";
        caption.textContent = captionText;
        wrapper.appendChild(caption);
    }
    return wrapper;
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
        setBlockDirectField(block, "body", sourceArea.value);
        if (validation.ok) {
            nom.onDirtyChange?.();
            onValidSourceChange(sourceArea.value);
        }
    });
    attachKeyHandlers(sourceArea, true, nom);
    group.append(sourceArea, errorCaption);
    return { group, sourceArea };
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
 * Clears an active Copy button reset timer on `state`.
 * @param {MermaidHostState} state Per-host lifecycle state.
 */
function clearCopyFeedbackTimer(state) {
    if (state.copyFeedbackTimerId !== null) {
        clearTimeout(state.copyFeedbackTimerId);
        state.copyFeedbackTimerId = null;
    }
}

/**
 * Clears a pending debounced live-preview timer on `state`.
 * @param {MermaidHostState} state Per-host lifecycle state.
 */
function clearPreviewTimer(state) {
    if (state.previewTimerId !== null) {
        clearTimeout(state.previewTimerId);
        state.previewTimerId = null;
    }
}

/**
 * Disposes timers, abort listeners, and active sandbox mount accounting for one host element.
 * @param {HTMLElement} host Custom element host.
 */
function disposeHostState(host) {
    const state = HOST_STATES.get(host);
    if (!state) {
        return;
    }
    state.disposed = true;
    state.editorState = null;
    state.generation += 1;
    clearCopyFeedbackTimer(state);
    clearPreviewTimer(state);
    if (typeof state.abortCleanup === "function") {
        state.abortCleanup();
        state.abortCleanup = null;
    }
    if (state.mountAcquired) {
        state.mountAcquired = false;
        releaseMermaidMount();
    }
}

/**
 * Acquires the sandbox mount reference at most once while this element is live.
 * @param {MermaidHostState} state Per-host lifecycle state.
 */
function ensureMountAcquired(state) {
    if (!state.mountAcquired) {
        state.mountAcquired = true;
        acquireMermaidMount();
    }
}

/**
 * Reads the first string argument of direct field `fieldName` on `block` or returns `fallback`.
 * @param {NomBlock} block Target block AST node.
 * @param {string} fieldName Direct field identifier.
 * @param {string} fallback Default string when absent.
 * @returns {string}
 */
function getBlockFieldString(block, fieldName, fallback) {
    for (const member of block?.children ?? []) {
        if (member.kind === "field" && member.name === fieldName) {
            return String(member.arguments?.[0]?.value ?? fallback);
        }
    }
    return fallback;
}

/**
 * Returns or initializes the per-host lifecycle state entry in `HOST_STATES`.
 * @param {HTMLElement} host Custom element host.
 * @returns {MermaidHostState}
 */
function getOrCreateHostState(host) {
    let state = HOST_STATES.get(host);
    if (!state) {
        state = {
            abortCleanup: null,
            copyFeedbackTimerId: null,
            disposed: false,
            editorState: null,
            generation: 0,
            mountAcquired: false,
            pluginContext: null,
            previewTimerId: null,
        };
        HOST_STATES.set(host, state);
    }
    return state;
}

/**
 * Mounts a sanitized Mermaid `<svg>` inside an open `ShadowRoot` when supported by the runtime DOM
 * so `<style>` rules and `@keyframes` inside rendered SVGs cannot escape into the host App Shell.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLDivElement} canvas Destination canvas container.
 * @param {Element} svgElement Sanitized `<svg>` element.
 */
function mountSanitizedSvg(documentObject, canvas, svgElement) {
    const shadowHost = documentObject.createElement("div");
    shadowHost.className = "mermaid-svg-host";
    if (typeof shadowHost.attachShadow === "function") {
        const shadowRoot = shadowHost.attachShadow({ mode: "open" });
        const styleElement = documentObject.createElement("style");
        styleElement.textContent = SHADOW_SVG_STYLES;
        shadowRoot.appendChild(styleElement);
        shadowRoot.appendChild(svgElement);
        canvas.replaceChildren(shadowHost);
        return;
    }
    canvas.replaceChildren(svgElement);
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
 * Renders either the inline editor or resting view for `host` under a fresh monotonic generation token.
 * @param {HTMLElement} host Custom element host.
 * @param {MermaidHostState} state Per-host lifecycle state.
 */
function renderHost(host, state) {
    clearCopyFeedbackTimer(state);
    clearPreviewTimer(state);
    state.editorState = null;
    state.generation += 1;
    const renderGeneration = state.generation;
    const block = state.pluginContext?.nom?.block ?? null;
    if (!block) {
        host.replaceChildren();
        return;
    }
    const documentObject = host.ownerDocument;
    if (state.pluginContext.nom.isEditing && !state.pluginContext.nom.readOnly) {
        host.replaceChildren(buildEditorView(documentObject, block, state, renderGeneration));
        return;
    }
    host.replaceChildren(buildRestingView(documentObject, block, state, renderGeneration));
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
async function renderIntoPreview(documentObject, previewElements, source, state, renderGeneration) {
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
 * Renders Mermaid `source` into the resting diagram canvas or mounts a clean syntax-error fallback.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLDivElement} canvas Resting canvas element.
 * @param {string} source Verbatim Mermaid diagram source.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {Promise<void>}
 */
async function renderIntoRestingCanvas(documentObject, canvas, source, state, renderGeneration) {
    const pluginContext = state.pluginContext;
    if (!pluginContext || state.disposed || state.generation !== renderGeneration) {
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
        canvas.replaceChildren(
            buildErrorFallback(
                documentObject,
                rendered.error ?? "Failed to render Mermaid diagram.",
                source
            )
        );
        return;
    }
    const sanitized = sanitizeMermaidSvg(
        documentObject,
        rendered.svg,
        pluginContext.nom.globalObject ?? globalThis
    );
    if (!sanitized.ok || sanitized.svgElement === null) {
        canvas.replaceChildren(
            buildErrorFallback(
                documentObject,
                sanitized.error ?? "Rendered diagram failed SVG safety checks.",
                source
            )
        );
        return;
    }
    mountSanitizedSvg(documentObject, canvas, sanitized.svgElement);
}

/**
 * Schedules a debounced (`300 ms`) live preview update while editing.
 * @param {Document} documentObject DOM document factory.
 * @param {{ canvas: HTMLDivElement, container: HTMLDivElement, errorBanner: HTMLDivElement }} previewElements Live preview DOM nodes.
 * @param {string} nextSource Updated Mermaid diagram source.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 */
function scheduleLivePreviewRender(documentObject, previewElements, nextSource, state, renderGeneration) {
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

/**
 * Validates `value` against `NOM Base 1.0.0` quoted-string rules (64 KiB serialized UTF-8 cap,
 * zero unpaired surrogates, zero control characters except `\n` and `\t`) plus optional scalar limit.
 * @param {string} value Candidate field value.
 * @param {number} maxScalars Inclusive Unicode scalar ceiling.
 * @returns {{ message: string | null, ok: boolean }}
 */
function validateNomStringValue(value, maxScalars) {
    let serializedBytes = 0;
    let scalarCount = 0;
    for (let index = 0; index < value.length; index += 1) {
        const unit = value.charCodeAt(index);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const nextUnit = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
            if (nextUnit < 0xdc00 || nextUnit > 0xdfff) {
                return { message: "Text contains an unpaired UTF-16 surrogate.", ok: false };
            }
            serializedBytes += 4;
            scalarCount += 1;
            index += 1;
            continue;
        }
        if (unit >= 0xdc00 && unit <= 0xdfff) {
            return { message: "Text contains an unpaired UTF-16 surrogate.", ok: false };
        }
        if (unit === 0x0a || unit === 0x09 || unit === 0x22 || unit === 0x5c) {
            serializedBytes += 2;
        } else if (unit < 0x20 || unit === 0x7f) {
            return { message: "Text contains an unsupported control character.", ok: false };
        } else if (unit <= 0x7f) {
            serializedBytes += 1;
        } else if (unit <= 0x7ff) {
            serializedBytes += 2;
        } else {
            serializedBytes += 3;
        }
        scalarCount += 1;
    }
    if (scalarCount > maxScalars) {
        return { message: `Text must not exceed ${maxScalars} characters.`, ok: false };
    }
    if (serializedBytes > MAX_NOM_SERIALIZED_STRING_BYTES) {
        return { message: "Text exceeds the 64 KiB NOM string limit.", ok: false };
    }
    return { message: null, ok: true };
}
