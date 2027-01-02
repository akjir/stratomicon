// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `<stratomicon-media-viewer>` Web Component providing the embedded `file_handler` fallback
 * surface for `app-media` when hosted inline inside a `vault_file_host` surface.
 */

import { createAudioViewportController } from "./audio_viewport.js";
import { createImageViewportController } from "./image_viewport.js";
import {
    APP_MEDIA_VIEWER_WINDOW_TYPE_ID,
    buildCompanionSubtitleTracks,
    collectVaultMediaFiles,
    extractMediaErrorCode,
    extractParentFolder,
    getMediaKind,
    metadataPreferenceForMediaKind,
    metadataSettingKeyForMediaKind,
    readPluginPreferences,
} from "./media_model.js";
import { resolveNextSiblingAfterDeletion } from "./media_viewport_shared.js";
import { createVideoViewportController } from "./video_viewport.js";

export const MEDIA_VIEWER_TAG_NAME = "stratomicon-media-viewer";

const MODULE_HTML_ELEMENT =
    typeof globalThis.HTMLElement === "function" ? globalThis.HTMLElement : null;

/** @type {WeakMap<object, { abortCleanup: (() => void) | null, context: PluginFileHostContext | null, controller: (ReturnType<typeof createAudioViewportController> | ReturnType<typeof createImageViewportController> | ReturnType<typeof createVideoViewportController>) | null, generation: number, viewportKind: "audio" | "image" | "video" | null }>} */
const VIEWER_STATES = new WeakMap();

/** @type {Readonly<ShellPluginApi> | null} */
let activeShellHandle = null;
/**
 * @type {{
 *   getPreferences: () => import("./media_model.js").MediaPreferences,
 *   onUpdatePreference: (key: string, value: boolean) => Promise<void> | void,
 * } | null}
 */
let activePreferencesBridge = null;

/**
 * Registers the active Tile App Shell handle so the embedded viewer can hand off to a dedicated
 * `Media viewer` Tile Window when `app-media` is active.
 * @param {Readonly<ShellPluginApi> | null} shellApi Active Shell API or `null` on teardown.
 */
export function setViewerActiveShellHandle(shellApi) {
    activeShellHandle = shellApi ?? null;
}

/**
 * Registers the active `app-media` preference bridge so embedded `<stratomicon-media-viewer>`
 * instances inherit and persist `vault_shared` metadata bar toggles seamlessly.
 * @param {{
 *   getPreferences: () => import("./media_model.js").MediaPreferences,
 *   onUpdatePreference: (key: string, value: boolean) => Promise<void> | void,
 * } | null} bridge Active preference bridge or `null` on teardown.
 */
export function setViewerPreferencesBridge(bridge) {
    activePreferencesBridge = bridge ?? null;
}

/**
 * Default `<stratomicon-media-viewer>` element class exported for direct unit testing and registration.
 */
export const StratomiconMediaViewer = buildMediaViewerClass(
    MODULE_HTML_ELEMENT ?? /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (class {}))
);

/**
 * Registers `<stratomicon-media-viewer>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerMediaViewerElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(MEDIA_VIEWER_TAG_NAME)) {
        return;
    }
    if (MODULE_HTML_ELEMENT !== null && rawBaseElement === MODULE_HTML_ELEMENT) {
        registry.define(MEDIA_VIEWER_TAG_NAME, StratomiconMediaViewer);
        return;
    }
    registry.define(
        MEDIA_VIEWER_TAG_NAME,
        buildMediaViewerClass(
            /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement))
        )
    );
}

/**
 * Creates a `<stratomicon-media-viewer>` custom element class bound to `BaseElement`.
 * @param {typeof HTMLElement} BaseElement Base `HTMLElement` constructor for the target realm.
 */
function buildMediaViewerClass(BaseElement) {
    return class StratomiconMediaViewerElement extends BaseElement {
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
 * Disposes an active `<stratomicon-media-viewer>` host instance cleanly.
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
 * Loads sibling media files and full vault listing (for companion `.vtt` tracks) inside the embedded viewer.
 * @param {PluginFileHostContext} pluginContext Active plugin context.
 * @param {string} relativePath Current vault-relative media path.
 * @returns {Promise<{ siblings: Array<VaultFileEntry>, vaultFiles: Array<VaultFileEntry> }>}
 */
async function loadSameFolderMediaAndSubtitles(pluginContext, relativePath) {
    const transport = pluginContext?.transport;
    if (typeof transport?.listVaultFiles !== "function") {
        return { siblings: [], vaultFiles: [] };
    }
    try {
        const vaultFiles = await transport.listVaultFiles();
        const mediaFiles = collectVaultMediaFiles(vaultFiles);
        const parentFolder = extractParentFolder(relativePath);
        return {
            siblings: mediaFiles.filter(
                (entry) => extractParentFolder(entry.relativePath) === parentFolder
            ),
            vaultFiles,
        };
    } catch {
        return { siblings: [], vaultFiles: [] };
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
    /** @type {Array<VaultFileEntry>} */
    let currentVaultFiles = [];
    /** @type {import("./media_model.js").MediaPreferences | null} */
    let loadedPreferences = null;
    let userToggledShowMeta = false;

    const persistEmbeddedMetadataToggle = (mediaKind, nextShowMeta) => {
        const settingKey = metadataSettingKeyForMediaKind(mediaKind);
        if (activePreferencesBridge !== null) {
            void Promise.resolve(
                activePreferencesBridge.onUpdatePreference(settingKey, nextShowMeta)
            ).catch((error) => {
                if (state.generation === mountGeneration && !signal?.aborted) {
                    void pluginContext?.log?.warn?.(
                        "media.preference_save_failed",
                        {
                            code: extractMediaErrorCode(error),
                            key: settingKey,
                        },
                        "Failed to save media metadata toggle preference."
                    );
                }
            });
            return;
        }
        if (typeof pluginContext?.settings?.set !== "function") {
            return;
        }
        if (
            typeof activeShellHandle?.getVaultSnapshot === "function" &&
            activeShellHandle.getVaultSnapshot() === null
        ) {
            return;
        }
        void Promise.resolve(
            pluginContext.settings.set(settingKey, nextShowMeta, { bucket: "vault_shared" })
        ).catch((error) => {
            if (state.generation === mountGeneration && !signal?.aborted) {
                void pluginContext?.log?.warn?.(
                    "media.preference_save_failed",
                    {
                        code: extractMediaErrorCode(error),
                        key: settingKey,
                    },
                    "Failed to save media metadata toggle preference."
                );
            }
        });
    };

    const openInWindowHandler =
        activeShellHandle &&
        (typeof activeShellHandle.openVaultFile === "function" ||
            typeof activeShellHandle.spawnWindow === "function")
            ? (relativePath) => {
                  if (typeof activeShellHandle?.openVaultFile === "function") {
                      void activeShellHandle.openVaultFile(relativePath, { newWindow: true });
                      return;
                  }
                  activeShellHandle?.spawnWindow(APP_MEDIA_VIEWER_WINDOW_TYPE_ID, {
                      launchParams: { relativePath },
                  });
              }
            : null;

    const renderDeletedEmptyNotice = (deletedPath) => {
        if (state.controller !== null) {
            state.controller.dispose();
            state.controller = null;
        }
        state.viewportKind = null;
        const documentObject = host.ownerDocument;
        const root = documentObject.createElement("div");
        root.className = "app-media-viewer-root";
        const empty = documentObject.createElement("div");
        empty.className = "app-media-viewer-empty";
        const title = documentObject.createElement("div");
        title.className = "app-media-viewer-empty-title";
        title.textContent = "Media file deleted";
        const copy = documentObject.createElement("p");
        copy.className = "app-media-viewer-empty-copy";
        copy.textContent = deletedPath
            ? `${deletedPath} was removed from the vault.`
            : "This media file was removed from the vault.";
        empty.append(title, copy);
        root.appendChild(empty);
        host.replaceChildren(root);
    };

    const handleEmbeddedFileDeleted = (deletedPath) => {
        if (state.generation !== mountGeneration || signal?.aborted) {
            return;
        }
        const nextSibling = resolveNextSiblingAfterDeletion(currentSiblings, deletedPath);
        currentSiblings = currentSiblings.filter((entry) => entry.relativePath !== deletedPath);
        currentVaultFiles = currentVaultFiles.filter((entry) => entry.relativePath !== deletedPath);
        if (nextSibling !== null) {
            mountControllerForFile(nextSibling);
            state.controller?.setSiblings(currentSiblings);
            return;
        }
        renderDeletedEmptyNotice(deletedPath);
    };

    const mountControllerForFile = (fileDescriptor) => {
        const targetKind = getMediaKind(
            fileDescriptor?.relativePath ?? fileDescriptor?.fileName ?? "",
            fileDescriptor?.mimeType ?? ""
        );
        if (state.controller !== null && state.viewportKind === targetKind) {
            state.controller.loadFile(
                fileDescriptor,
                targetKind === "video"
                    ? {
                          subtitleTracks: buildCompanionSubtitleTracks(
                              currentVaultFiles,
                              fileDescriptor?.relativePath
                          ),
                      }
                    : undefined
            );
            return;
        }
        if (state.controller !== null) {
            state.controller.dispose();
            state.controller = null;
        }
        const effectivePreferences =
            activePreferencesBridge !== null
                ? activePreferencesBridge.getPreferences()
                : loadedPreferences;
        const initialShowMeta = metadataPreferenceForMediaKind(effectivePreferences, targetKind);
        userToggledShowMeta = false;
        const sharedOptions = {
            container: host,
            documentObject: host.ownerDocument,
            file: fileDescriptor,
            files: pluginContext?.files ?? null,
            globalObject,
            initialShowMeta,
            isInteractionBlocked: () =>
                Boolean(
                    activeShellHandle?.isModalOpen?.() || activeShellHandle?.isContextMenuOpen?.()
                ),
            loaderScope: /** @type {"lazy"} */ ("lazy"),
            log: pluginContext?.log ?? null,
            onFileDeleted: handleEmbeddedFileDeleted,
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
            onShowMetaChange: (nextShowMeta) => {
                if (state.generation !== mountGeneration || signal?.aborted) {
                    return;
                }
                userToggledShowMeta = true;
                persistEmbeddedMetadataToggle(targetKind, Boolean(nextShowMeta));
            },
            preferences: effectivePreferences,
            shell: activeShellHandle,
            siblings: currentSiblings,
            signal,
            subtitleTracks:
                targetKind === "video"
                    ? buildCompanionSubtitleTracks(currentVaultFiles, fileDescriptor?.relativePath)
                    : [],
            transport: pluginContext?.transport ?? null,
            ui: pluginContext?.ui ?? null,
        };
        state.viewportKind = targetKind;
        state.controller =
            targetKind === "audio"
                ? createAudioViewportController(sharedOptions)
                : targetKind === "video"
                  ? createVideoViewportController(sharedOptions)
                  : createImageViewportController(sharedOptions);
    };

    mountControllerForFile(activeFile);

    const capturedPreferencesEpoch = activeShellHandle?.getVaultEpoch?.() ?? null;
    void readPluginPreferences(pluginContext?.settings).then((preferences) => {
        if (
            preferences === null ||
            state.generation !== mountGeneration ||
            signal?.aborted ||
            (capturedPreferencesEpoch !== null &&
                (activeShellHandle?.getVaultEpoch?.() ?? null) !== capturedPreferencesEpoch)
        ) {
            return;
        }
        loadedPreferences = preferences;
        state.controller?.applyPreferences(preferences);
        if (
            !userToggledShowMeta &&
            activePreferencesBridge === null &&
            state.viewportKind !== null
        ) {
            state.controller?.setShowMeta?.(
                metadataPreferenceForMediaKind(preferences, state.viewportKind)
            );
        }
    });

    void loadSameFolderMediaAndSubtitles(pluginContext, activeFile.relativePath).then(
        ({ siblings, vaultFiles }) => {
            if (state.generation !== mountGeneration || signal?.aborted) {
                return;
            }
            currentSiblings = siblings;
            currentVaultFiles = vaultFiles;
            state.controller?.setSiblings(siblings);
            if (state.viewportKind === "video") {
                /** @type {{ setSubtitleTracks?: (tracks: Array<any>) => void } | null} */ (
                    state.controller
                )?.setSubtitleTracks?.(
                    buildCompanionSubtitleTracks(vaultFiles, state.controller?.getCurrentRelativePath?.())
                );
            }
        }
    );
}
