// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-image-viewer>` Web Component providing the embedded `file_handler` fallback
 * surface for `app-images` when hosted inline inside a `vault_file_host` surface.
 */

import {
    APP_IMAGES_VIEWER_WINDOW_TYPE_ID,
    collectVaultMediaFiles,
    extractParentFolder,
    getMediaKind,
    readPluginPreferences,
} from "./image_model.js";
import { createImageViewportController } from "./image_viewport.js";
import { createVideoViewportController } from "./video_viewport.js";

export const IMAGE_VIEWER_TAG_NAME = "stratomicon-image-viewer";

const MODULE_HTML_ELEMENT =
    typeof globalThis.HTMLElement === "function" ? globalThis.HTMLElement : null;

/** @type {WeakMap<object, { abortCleanup: (() => void) | null, context: PluginFileHostContext | null, controller: (ReturnType<typeof createImageViewportController> | ReturnType<typeof createVideoViewportController>) | null, generation: number, viewportKind: "image" | "video" | null }>} */
const VIEWER_STATES = new WeakMap();

/** @type {Readonly<ShellPluginApi> | null} */
let activeShellHandle = null;

/**
 * Registers the active Tile App Shell handle so the embedded viewer can hand off to a dedicated
 * `Image viewer` Tile Window when `app-images` is active.
 * @param {Readonly<ShellPluginApi> | null} shellApi Active Shell API or `null` on teardown.
 */
export function setViewerActiveShellHandle(shellApi) {
    activeShellHandle = shellApi ?? null;
}

/**
 * Default `<stratomicon-image-viewer>` element class exported for direct unit testing and registration.
 */
export const StratomiconImageViewer = buildImageViewerClass(
    MODULE_HTML_ELEMENT ?? /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (class {}))
);

/**
 * Registers `<stratomicon-image-viewer>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerImageViewerElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(IMAGE_VIEWER_TAG_NAME)) {
        return;
    }
    if (MODULE_HTML_ELEMENT !== null && rawBaseElement === MODULE_HTML_ELEMENT) {
        registry.define(IMAGE_VIEWER_TAG_NAME, StratomiconImageViewer);
        return;
    }
    registry.define(
        IMAGE_VIEWER_TAG_NAME,
        buildImageViewerClass(
            /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement))
        )
    );
}

/**
 * Creates a `<stratomicon-image-viewer>` custom element class bound to `BaseElement`.
 * @param {typeof HTMLElement} BaseElement Base `HTMLElement` constructor for the target realm.
 */
function buildImageViewerClass(BaseElement) {
    return class StratomiconImageViewerElement extends BaseElement {
        /**
         * Receives the frozen plugin host context from `mountPluginHostView`.
         * @param {PluginFileHostContext} pluginContext Scoped file-handler context.
         */
        setPluginContext(pluginContext) {
            mountViewerIntoHost(this, pluginContext);
        }

        /**
         * Releases event listeners, abort subscriptions, and managed Blob URLs on detach.
         */
        disconnectedCallback() {
            disposeViewerHost(this);
        }

        /**
         * Reclaims active Blob URLs and decode buffers while preserving the loaded path for restore.
         */
        trimMemory() {
            VIEWER_STATES.get(this)?.controller?.trimMemory();
        }
    };
}

/**
 * Disposes an active `<stratomicon-image-viewer>` host instance cleanly.
 * @param {HTMLElement} host Custom element host.
 */
function disposeViewerHost(host) {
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
    state.viewportKind = null;
    if (typeof host.replaceChildren === "function") {
        host.replaceChildren();
    }
    state.context = null;
}

/**
 * Loads sibling images in the same vault folder for Prev/Next navigation inside the embedded viewer.
 * @param {PluginFileHostContext} pluginContext Active plugin context.
 * @param {string} relativePath Current vault-relative image path.
 * @returns {Promise<Array<VaultFileEntry>>}
 */
async function loadSameFolderSiblings(pluginContext, relativePath) {
    const transport = pluginContext?.transport;
    if (typeof transport?.listVaultFiles !== "function") {
        return [];
    }
    try {
        const vaultFiles = await transport.listVaultFiles();
        const mediaFiles = collectVaultMediaFiles(vaultFiles);
        const parentFolder = extractParentFolder(relativePath);
        return mediaFiles.filter((entry) => extractParentFolder(entry.relativePath) === parentFolder);
    } catch {
        return [];
    }
}

/**
 * Mounts or replaces the interactive viewport inside `host` for `pluginContext`.
 * @param {HTMLElement} host Custom element host.
 * @param {PluginFileHostContext} pluginContext Frozen file-handler context.
 */
function mountViewerIntoHost(host, pluginContext) {
    disposeViewerHost(host);
    let state = VIEWER_STATES.get(host);
    if (!state) {
        state = {
            abortCleanup: null,
            context: null,
            controller: null,
            generation: 0,
            viewportKind: null,
        };
        VIEWER_STATES.set(host, state);
    }
    state.generation += 1;
    const mountGeneration = state.generation;
    state.context = pluginContext;

    const signal = pluginContext?.signal ?? null;
    if (signal?.aborted) {
        return;
    }
    if (signal && typeof signal.addEventListener === "function") {
        const handleAbort = () => disposeViewerHost(host);
        signal.addEventListener("abort", handleAbort, { once: true });
        state.abortCleanup = () => signal.removeEventListener("abort", handleAbort);
    }

    const activeFile = pluginContext?.file ?? { fileName: "", relativePath: "", sizeBytes: 0 };
    const globalObject =
        /** @type {StratomiconGlobalObject} */ (host.ownerDocument?.defaultView ?? globalThis);
    /** @type {Array<VaultFileEntry>} */
    let currentSiblings = [];
    /** @type {import("./image_model.js").ImagePreferences | null} */
    let loadedPreferences = null;

    const openInWindowHandler =
        activeShellHandle &&
        (typeof activeShellHandle.openVaultFile === "function" ||
            typeof activeShellHandle.spawnWindow === "function")
            ? (relativePath) => {
                  if (typeof activeShellHandle?.openVaultFile === "function") {
                      void activeShellHandle.openVaultFile(relativePath, { newWindow: true });
                      return;
                  }
                  activeShellHandle?.spawnWindow(APP_IMAGES_VIEWER_WINDOW_TYPE_ID, {
                      launchParams: { relativePath },
                  });
              }
            : null;

    const mountControllerForFile = (fileDescriptor) => {
        const targetKind = getMediaKind(
            fileDescriptor?.relativePath ?? fileDescriptor?.fileName ?? "",
            fileDescriptor?.mimeType ?? ""
        );
        if (state.controller !== null && state.viewportKind === targetKind) {
            state.controller.loadFile(fileDescriptor);
            return;
        }
        if (state.controller !== null) {
            state.controller.dispose();
            state.controller = null;
        }
        const sharedOptions = {
            container: host,
            documentObject: host.ownerDocument,
            file: fileDescriptor,
            files: pluginContext?.files ?? null,
            globalObject,
            isInteractionBlocked: () =>
                Boolean(
                    activeShellHandle?.isModalOpen?.() || activeShellHandle?.isContextMenuOpen?.()
                ),
            loaderScope: /** @type {"lazy"} */ ("lazy"),
            onNavigateSibling: (nextRelativePath) => {
                const matched = currentSiblings.find(
                    (entry) => entry.relativePath === nextRelativePath
                );
                mountControllerForFile(
                    matched ?? {
                        fileName: nextRelativePath.split("/").pop() ?? nextRelativePath,
                        relativePath: nextRelativePath,
                        sizeBytes: 0,
                    }
                );
            },
            onOpenInWindow: openInWindowHandler,
            preferences: loadedPreferences,
            siblings: currentSiblings,
            signal,
            transport: pluginContext?.transport ?? null,
        };
        state.viewportKind = targetKind;
        state.controller =
            targetKind === "video"
                ? createVideoViewportController(sharedOptions)
                : createImageViewportController(sharedOptions);
    };

    mountControllerForFile(activeFile);

    void readPluginPreferences(pluginContext?.settings).then((preferences) => {
        if (preferences === null || state.generation !== mountGeneration || signal?.aborted) {
            return;
        }
        loadedPreferences = preferences;
        state.controller?.applyPreferences(preferences);
    });

    void loadSameFolderSiblings(pluginContext, activeFile.relativePath).then((siblings) => {
        if (state.generation !== mountGeneration || signal?.aborted) {
            return;
        }
        currentSiblings = siblings;
        state.controller?.setSiblings(siblings);
    });
}
