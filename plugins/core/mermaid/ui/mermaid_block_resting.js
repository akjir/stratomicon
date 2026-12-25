// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Resting Display/Edit card renderer and shared SVG mounting helpers for `<stratomicon-mermaid-block>`.
 * Renders the framed header strip, clipboard copy button, Shadow DOM-isolated SVG canvas,
 * syntax-error fallback card, and optional caption while preserving `NOM-EXT-001` AST fields.
 */

import { renderMermaidDiagram } from "./mermaid_engine.js";
import { sanitizeMermaidSvg } from "./mermaid_svg_sanitize.js";

export const SANDBOX_ASSET_PATH = "ui/mermaid-sandbox.html";

const COPY_FEEDBACK_DURATION_MS = 1500;
const SHADOW_SVG_STYLES =
    ":host{display:block;width:100%;}svg.mermaid-block-svg{display:block;max-width:100%;height:auto;margin:0 auto;}";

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

/**
 * Builds the resting Display / Edit view showing header strip, rendered SVG canvas, and optional caption.
 * @param {Document} documentObject DOM document factory.
 * @param {NomBlock} block Block AST node.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLDivElement}
 */
export function buildRestingView(documentObject, block, state, renderGeneration) {
    const nom = state.pluginContext.nom;
    nom.onRegisterCardChrome?.("framed");
    const readOnly = Boolean(nom.readOnly);
    const sourceText = getBlockFieldString(block, "body", "");
    const captionText = getBlockFieldString(block, "caption", "").trim();

    const wrapper = documentObject.createElement("div");
    wrapper.className = "mermaid-block-resting";
    wrapper.appendChild(buildRestingHeader(documentObject, sourceText, nom, state, renderGeneration));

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
 * Clears an active Copy button reset timer on `state`.
 * @param {MermaidHostState} state Per-host lifecycle state.
 */
export function clearCopyFeedbackTimer(state) {
    if (state.copyFeedbackTimerId !== null) {
        clearTimeout(state.copyFeedbackTimerId);
        state.copyFeedbackTimerId = null;
    }
}

/**
 * Reads the first string argument of direct field `fieldName` on `block` or returns `fallback`.
 * @param {NomBlock} block Target block AST node.
 * @param {string} fieldName Direct field identifier.
 * @param {string} fallback Default string when absent.
 * @returns {string}
 */
export function getBlockFieldString(block, fieldName, fallback) {
    for (const member of block?.children ?? []) {
        if (member.kind === "field" && member.name === fieldName) {
            return String(member.arguments?.[0]?.value ?? fallback);
        }
    }
    return fallback;
}

/**
 * Mounts a sanitized Mermaid `<svg>` inside an open `ShadowRoot` when supported by the runtime DOM
 * so `<style>` rules and `@keyframes` inside rendered SVGs cannot escape into the host App Shell.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLDivElement} canvas Destination canvas container.
 * @param {Element} svgElement Sanitized `<svg>` element.
 */
export function mountSanitizedSvg(documentObject, canvas, svgElement) {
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
 * Builds the resting card header strip with the `Mermaid` badge and optional Copy button.
 * @param {Document} documentObject DOM document factory.
 * @param {string} sourceText Verbatim Mermaid source text.
 * @param {NomHandlerViewContext} nom Block view context.
 * @param {MermaidHostState} state Per-host lifecycle state.
 * @param {number} renderGeneration Monotonic render generation token.
 * @returns {HTMLDivElement}
 */
function buildRestingHeader(documentObject, sourceText, nom, state, renderGeneration) {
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
    return header;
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
        const reason = rendered.error ?? "Failed to render Mermaid diagram.";
        if (reason !== "Diagram render aborted.") {
            void pluginContext.log?.warn?.("mermaid.render_failed", { reason });
        }
        canvas.replaceChildren(buildErrorFallback(documentObject, reason, source));
        return;
    }
    const sanitized = sanitizeMermaidSvg(
        documentObject,
        rendered.svg,
        pluginContext.nom.globalObject ?? globalThis
    );
    if (!sanitized.ok || sanitized.svgElement === null) {
        const reason = sanitized.error ?? "Rendered diagram failed SVG safety checks.";
        void pluginContext.log?.warn?.("mermaid.sanitize_failed", { reason });
        canvas.replaceChildren(buildErrorFallback(documentObject, reason, source));
        return;
    }
    mountSanitizedSvg(documentObject, canvas, sanitized.svgElement);
}
