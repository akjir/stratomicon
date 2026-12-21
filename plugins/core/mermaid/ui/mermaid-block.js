// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * First-party optional Core `STRAT-PLUGIN 0.3.0` `<stratomicon-mermaid-block>` Web Component entry.
 * Coordinates custom-element lifecycle, mount accounting, and in-place theme updates while delegating
 * resting view rendering to `mermaid_block_resting.js` and inline editing to `mermaid_block_editor.js`.
 */

import {
    buildEditorView,
    clearPreviewTimer,
    renderIntoPreview,
} from "./mermaid_block_editor.js";
import { buildRestingView, clearCopyFeedbackTimer } from "./mermaid_block_resting.js";
import {
    acquireMermaidMount,
    disposeMermaidRuntime,
    releaseMermaidMount,
    trimMermaidMemory,
} from "./mermaid_engine.js";

/** @type {WeakMap<HTMLElement, import("./mermaid_block_resting.js").MermaidHostState>} */
const HOST_STATES = new WeakMap();
const TAG_NAME = "stratomicon-mermaid-block";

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
         * Cancels timers, aborts stale renders, and releases the active sandbox mount reference.
         */
        disconnectedCallback() {
            disposeHostState(this);
        }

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
 * Subscribes once to `signal` so host teardown aborts pending timers and releases mount count immediately.
 * @param {HTMLElement} host Custom element host.
 * @param {import("./mermaid_block_resting.js").MermaidHostState} state Per-host lifecycle state.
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
 * @param {import("./mermaid_block_resting.js").MermaidHostState} state Per-host lifecycle state.
 */
function ensureMountAcquired(state) {
    if (!state.mountAcquired) {
        state.mountAcquired = true;
        acquireMermaidMount();
    }
}

/**
 * Returns or initializes the per-host lifecycle state entry in `HOST_STATES`.
 * @param {HTMLElement} host Custom element host.
 * @returns {import("./mermaid_block_resting.js").MermaidHostState}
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
 * Returns true when an incoming `.nom` context update stays in inline Edit mode on the same block
 * so the active `<textarea>` and caption `<input>` DOM nodes, focus, and cursor stay intact.
 * @param {import("./mermaid_block_resting.js").MermaidHostState} state Per-host lifecycle state.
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
 * Renders either the inline editor or resting view for `host` under a fresh monotonic generation token.
 * @param {HTMLElement} host Custom element host.
 * @param {import("./mermaid_block_resting.js").MermaidHostState} state Per-host lifecycle state.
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
