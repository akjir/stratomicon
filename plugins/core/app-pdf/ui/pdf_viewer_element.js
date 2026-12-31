// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-pdf-viewer>` Web Component providing the embedded `file_handler` fallback
 * surface for `app-pdf` when hosted inline inside a `vault_file_host` surface.
 */

import {
    APP_PDF_VIEWER_WINDOW_TYPE_ID,
    collectVaultPdfFiles,
    extractParentFolder,
} from "./pdf_model.js";
import { createPdfViewportController } from "./pdf_viewport.js";

export const PDF_VIEWER_TAG_NAME = "stratomicon-pdf-viewer";

const MODULE_HTML_ELEMENT =
    typeof globalThis.HTMLElement === "function" ? globalThis.HTMLElement : null;

/**
 * @typedef {{
 *   abortCleanup: (() => void) | null,
 *   context: PluginFileHostContext | null,
 *   controller: ReturnType<typeof createPdfViewportController> | null,
 *   generation: number,
 *   knownVaultPaths: Array<string>,
 * }} EmbeddedPdfViewerState
 */

/** @type {WeakMap<object, EmbeddedPdfViewerState>} */
const VIEWER_STATES = new WeakMap();

/** @type {Readonly<ShellPluginApi> | null} */
let activeShellHandle = null;

/**
 * Registers the active Tile App Shell handle so the embedded viewer can hand off to a dedicated
 * `PDF viewer` Tile Window and open newly created toolkit outputs via `shell.openVaultFile`.
 * @param {Readonly<ShellPluginApi> | null} shellApi Active Shell API or `null` on teardown.
 */
export function setPdfViewerActiveShellHandle(shellApi) {
    activeShellHandle = shellApi ?? null;
}

/**
 * Default `<stratomicon-pdf-viewer>` custom element class exported for registration and unit tests.
 */
export const StratomiconPdfViewer = buildPdfViewerClass(
    MODULE_HTML_ELEMENT ?? /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (class {}))
);

/**
 * Registers `<stratomicon-pdf-viewer>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerPdfViewerElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(PDF_VIEWER_TAG_NAME)) {
        return;
    }
    if (MODULE_HTML_ELEMENT !== null && rawBaseElement === MODULE_HTML_ELEMENT) {
        registry.define(PDF_VIEWER_TAG_NAME, StratomiconPdfViewer);
        return;
    }
    registry.define(
        PDF_VIEWER_TAG_NAME,
        buildPdfViewerClass(
            /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement))
        )
    );
}

/**
 * Creates a `<stratomicon-pdf-viewer>` custom element class bound to `BaseElement`.
 * @param {typeof HTMLElement} BaseElement Base `HTMLElement` constructor for the target realm.
 */
function buildPdfViewerClass(BaseElement) {
    return class StratomiconPdfViewerElement extends BaseElement {
        /**
         * Receives the frozen plugin host context from `mountPluginHostView` with single-render mount.
         * @param {PluginFileHostContext} pluginContext Scoped file-handler context.
         */
        setPluginContext(pluginContext) {
            mountPdfViewerIntoHost(this, pluginContext);
        }

        /**
         * Releases event listeners, abort subscriptions, iframe sources, and Blob URLs on detach.
         */
        disconnectedCallback() {
            disposePdfViewerHost(this);
        }

        /**
         * Reclaims active PDF preview frames and Blob URLs while preserving the path for restore.
         */
        trimMemory() {
            VIEWER_STATES.get(this)?.controller?.trimMemory();
        }
    };
}

/**
 * Disposes an active `<stratomicon-pdf-viewer>` host instance cleanly.
 * @param {HTMLElement} host Custom element host.
 */
function disposePdfViewerHost(host) {
    const state = VIEWER_STATES.get(host);
    if (!state) {
        return;
    }
    state.generation += 1;
    if (typeof state.abortCleanup === "function") {
        state.abortCleanup();
        state.abortCleanup = null;
    }
    if (state.controller !== null) {
        state.controller.dispose();
        state.controller = null;
    }
    if (typeof host.replaceChildren === "function") {
        host.replaceChildren();
    }
    state.context = null;
    state.knownVaultPaths = [];
}

/**
 * Loads sibling PDFs in the same folder and all known vault paths for collision-free toolkit writes.
 * @param {PluginFileHostContext} pluginContext Active plugin context.
 * @param {string} relativePath Current vault-relative PDF path.
 * @returns {Promise<{ knownPaths: Array<string>, siblings: Array<VaultFileEntry> }>}
 */
async function loadSameFolderSiblings(pluginContext, relativePath) {
    const transport = pluginContext?.transport;
    if (typeof transport?.listVaultFiles !== "function") {
        return { knownPaths: [], siblings: [] };
    }
    try {
        const vaultFiles = await transport.listVaultFiles();
        const knownPaths = Array.isArray(vaultFiles)
            ? vaultFiles
                  .filter((entry) => typeof entry?.relativePath === "string")
                  .map((entry) => entry.relativePath)
            : [];
        const pdfs = collectVaultPdfFiles(vaultFiles);
        const parentFolder = extractParentFolder(relativePath);
        return {
            knownPaths,
            siblings: pdfs.filter((entry) => extractParentFolder(entry.relativePath) === parentFolder),
        };
    } catch {
        return { knownPaths: [], siblings: [] };
    }
}

/**
 * Mounts or replaces the interactive PDF viewport inside `host` for `pluginContext`.
 * @param {HTMLElement} host Custom element host.
 * @param {PluginFileHostContext} pluginContext Frozen file-handler context.
 */
function mountPdfViewerIntoHost(host, pluginContext) {
    disposePdfViewerHost(host);
    let state = VIEWER_STATES.get(host);
    if (!state) {
        state = {
            abortCleanup: null,
            context: null,
            controller: null,
            generation: 0,
            knownVaultPaths: [],
        };
        VIEWER_STATES.set(host, state);
    }
    state.generation += 1;
    const mountGeneration = state.generation;
    state.context = pluginContext ?? null;

    if (!pluginContext || pluginContext.signal?.aborted) {
        disposePdfViewerHost(host);
        return;
    }

    const signal = pluginContext.signal ?? null;
    if (signal && typeof signal.addEventListener === "function") {
        const handleAbort = () => disposePdfViewerHost(host);
        signal.addEventListener("abort", handleAbort, { once: true });
        state.abortCleanup = () => signal.removeEventListener("abort", handleAbort);
    }

    const activeFile = pluginContext.file ?? { fileName: "", relativePath: "", sizeBytes: 0 };
    const globalObject =
        /** @type {StratomiconGlobalObject} */ (host.ownerDocument?.defaultView ?? globalThis);
    /** @type {Array<VaultFileEntry>} */
    let currentSiblings = [];

    const platformCaps = activeShellHandle?.getPlatformCapabilities?.() ?? null;
    const controller = createPdfViewportController({
        container: host,
        documentObject: host.ownerDocument ?? globalThis.document,
        externalOpenSupported: platformCaps?.externalOpenSupported !== false,
        file: activeFile,
        files: pluginContext.files ?? null,
        getKnownVaultPaths: () => state.knownVaultPaths,
        getVaultEpoch: () => activeShellHandle?.getVaultEpoch?.() ?? null,
        globalObject,
        inlinePanels: true,
        loaderScope: "lazy",
        log: pluginContext.log,
        notify: (message, tone) => activeShellHandle?.notify?.(message, tone),
        onCopySummary: (summaryText) => {
            if (typeof activeShellHandle?.copyText === "function") {
                void activeShellHandle
                    .copyText(summaryText)
                    .then((copied) => {
                        activeShellHandle?.notify?.(
                            copied ? "Copied PDF inspection summary." : "Could not copy PDF summary.",
                            copied ? "success" : "warn"
                        );
                    })
                    .catch(() => {
                        activeShellHandle?.notify?.("Could not copy PDF summary.", "warn");
                    });
            }
        },
        onFileCreated: (record) => {
            if (!state.knownVaultPaths.includes(record.relativePath)) {
                state.knownVaultPaths.push(record.relativePath);
            }
        },
        onNavigateSibling: (nextRelativePath) => {
            const matched = currentSiblings.find(
                (entry) => entry.relativePath === nextRelativePath
            );
            controller.loadFile(
                matched ?? {
                    fileName: nextRelativePath.split("/").pop() ?? nextRelativePath,
                    relativePath: nextRelativePath,
                    sizeBytes: 0,
                }
            );
        },
        onOpenCreatedFile: (createdPath) => {
            if (typeof activeShellHandle?.openVaultFile === "function") {
                void activeShellHandle.openVaultFile(createdPath, { newWindow: true });
            } else {
                controller.loadFile({
                    fileName: createdPath.split("/").pop() ?? createdPath,
                    relativePath: createdPath,
                    sizeBytes: 0,
                });
            }
        },
        onOpenFileHandlingSettings:
            typeof activeShellHandle?.openSettings === "function"
                ? () => activeShellHandle?.openSettings("file_handling")
                : null,
        onOpenInWindow:
            activeShellHandle &&
            (typeof activeShellHandle.openVaultFile === "function" ||
                typeof activeShellHandle.spawnWindow === "function")
                ? (relativePath) => {
                      if (typeof activeShellHandle?.openVaultFile === "function") {
                          void activeShellHandle.openVaultFile(relativePath, { newWindow: true });
                      } else {
                          activeShellHandle?.spawnWindow?.(APP_PDF_VIEWER_WINDOW_TYPE_ID, {
                              launchParams: { relativePath },
                          });
                      }
                  }
                : null,
        revealSupported: platformCaps?.revealInExplorerSupported !== false,
        signal,
        transport: pluginContext.transport ?? null,
        ui: pluginContext.ui ?? null,
        wasmEnabled: Boolean(pluginContext.wasmEnabled),
    });
    state.controller = controller;

    void loadSameFolderSiblings(pluginContext, activeFile.relativePath).then((loaded) => {
        if (state.generation !== mountGeneration || signal?.aborted) {
            return;
        }
        state.knownVaultPaths = loaded.knownPaths;
        currentSiblings = loaded.siblings;
        controller.setSiblings(loaded.siblings);
    });
}
