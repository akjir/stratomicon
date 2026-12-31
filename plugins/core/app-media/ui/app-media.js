// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-media` plugin entry point for Stratomicon.
 *
 * Provides:
 * - Multi-window `Media viewer` Tile Window (`app-media:viewer`, `window_mode multi`, `placement none`, no Ribbon icon)
 * - Viewer-only `Settings -> Media` preference section (`media-settings`)
 * - Embedded `<stratomicon-media-viewer>` `file_handler` fallback custom element
 * - `.nom` `app-media::image` (`<stratomicon-image-block>`) and `app-media::video` (`<stratomicon-video-block>`) `block_handler` custom elements
 * - Unified `trimPluginMemory()` and `disposePluginRuntime()` lifecycle hooks
 */

import {
    registerImageBlockElement,
    setBlockActiveShellHandle,
} from "./image_block_element.js";
import { disposeAllImageLoaders, trimAllImageMemory } from "./image_source_loader.js";
import {
    APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
    APP_MEDIA_PLUGIN_ID,
    APP_MEDIA_SETTINGS_SECTION_ID,
    APP_MEDIA_VIDEO_BLOCK_DIRECTIVE,
    APP_MEDIA_VIEWER_WINDOW_TYPE_ID,
    DEFAULT_MEDIA_PREFERENCES,
    DEFAULT_ZOOM_PERCENT,
    IMAGE_EXTENSIONS,
    MAX_ZOOM_PERCENT,
    MEDIA_EXTENSIONS,
    MIN_ZOOM_PERCENT,
    SUBTITLE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    formatByteSize,
    isSafeVaultImagePath,
    isSafeVaultVideoPath,
    normalizeMediaPreferences,
    normalizeZoomPercent,
    readPluginPreferences,
} from "./media_model.js";
import { createMediaSettingsController } from "./media_settings_view.js";
import {
    StratomiconMediaViewer,
    registerMediaViewerElement,
    setViewerActiveShellHandle,
} from "./media_viewer_element.js";
import { createMediaViewerWorkspaceController } from "./media_viewer_workspace.js";
import {
    registerVideoBlockElement,
    setVideoBlockActiveShellHandle,
} from "./video_block_element.js";
import { disposeAllVideoLoaders, trimAllVideoMemory } from "./video_source_loader.js";

registerMediaViewerElement(globalThis);
registerImageBlockElement(globalThis);
registerVideoBlockElement(globalThis);

let activeActivationCount = 0;

export {
    APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
    APP_MEDIA_PLUGIN_ID,
    APP_MEDIA_SETTINGS_SECTION_ID,
    APP_MEDIA_VIDEO_BLOCK_DIRECTIVE,
    APP_MEDIA_VIEWER_WINDOW_TYPE_ID,
    DEFAULT_ZOOM_PERCENT,
    IMAGE_EXTENSIONS,
    MAX_ZOOM_PERCENT,
    MEDIA_EXTENSIONS,
    MIN_ZOOM_PERCENT,
    StratomiconMediaViewer,
    VIDEO_EXTENSIONS,
    formatByteSize,
    normalizeZoomPercent,
};

/**
 * Activates the optional Core `app-media` plugin inside the Stratomicon Tile App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void, trimMemory: () => void }>}
 */
export async function activate(context) {
    if (context.signal?.aborted) {
        return { dispose() {}, trimMemory() {} };
    }

    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const shell = context.shell;
    registerNomComponents(globalObject);

    const scope = createPluginScope(context.ui, context.signal ?? null);
    let preferencesGeneration = 0;
    /** @type {import("./media_model.js").MediaPreferences} */
    let preferences = { ...DEFAULT_MEDIA_PREFERENCES };

    activeActivationCount += 1;
    setViewerActiveShellHandle(shell);
    setBlockActiveShellHandle(shell);
    setVideoBlockActiveShellHandle(shell);
    scope.add(() => {
        activeActivationCount = Math.max(0, activeActivationCount - 1);
        if (activeActivationCount === 0) {
            setViewerActiveShellHandle(null);
            setBlockActiveShellHandle(null);
            setVideoBlockActiveShellHandle(null);
        }
    });

    const workspaceController = createMediaViewerWorkspaceController({
        context,
        documentObject,
        getPreferences: () => preferences,
        globalObject,
        onStateChanged: () => {
            if (scope.isAlive()) {
                context.state?.markDirty();
            }
        },
    });
    scope.add(() => workspaceController.dispose());

    const settingsController = createMediaSettingsController({
        documentObject,
        getPreferences: () => preferences,
        onUpdatePreference: async (key, value, successMessage) => {
            if (!scope.isAlive() || typeof context.settings?.set !== "function") {
                return;
            }
            preferencesGeneration += 1;
            const requestGeneration = preferencesGeneration;
            try {
                const snapshot = await context.settings.set(key, value, {
                    bucket: "device",
                });
                if (!scope.isAlive() || requestGeneration !== preferencesGeneration) {
                    return;
                }
                const updatedEntries =
                    snapshot && typeof snapshot === "object"
                        ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                        : null;
                if (updatedEntries && typeof updatedEntries === "object") {
                    preferences = normalizeMediaPreferences(
                        /** @type {Record<string, unknown>} */ (updatedEntries)
                    );
                } else {
                    preferences = normalizeMediaPreferences({
                        ...preferences,
                        [key]: value,
                    });
                }
                workspaceController.applyPreferences(preferences);
                settingsController.sync();
                shell.notify(successMessage, "success");
            } catch (error) {
                if (scope.isAlive()) {
                    const reason =
                        typeof error?.message === "string" && error.message.length > 0
                            ? error.message
                            : "Could not save media preference.";
                    void context.log?.warn?.("media.preference_save_failed", {
                        key,
                        reason,
                    });
                    settingsController.sync();
                    shell.notify(reason, "error");
                }
            }
        },
        ui: context.ui ?? null,
    });

    const refreshPreferences = async () => {
        if (!scope.isAlive() || typeof context.settings?.get !== "function") {
            return;
        }
        preferencesGeneration += 1;
        const requestGeneration = preferencesGeneration;
        const loaded = await readPluginPreferences(context.settings);
        if (!scope.isAlive() || requestGeneration !== preferencesGeneration || loaded === null) {
            return;
        }
        preferences = loaded;
        workspaceController.applyPreferences(preferences);
        settingsController.sync();
    };

    if (typeof shell.registerSettingsSection === "function") {
        scope.add(
            shell.registerSettingsSection({
                id: APP_MEDIA_SETTINGS_SECTION_ID,
                mount: (container) => settingsController.mount(container),
                onActivate: () => {
                    void refreshPreferences();
                },
                order: 25,
                title: "Media",
            })
        );
    }

    scope.add(
        shell.mountWindowSlot(APP_MEDIA_VIEWER_WINDOW_TYPE_ID, {
            mount: (windowContext) => workspaceController.mount(windowContext),
            onOpenSystemFile: (payload) => workspaceController.openSystemFile(payload),
            onOpenVaultFile: (payload) => workspaceController.openVaultFile(payload),
            ribbonVisible: false,
        })
    );

    if (typeof context.state?.registerProvider === "function") {
        scope.add(
            context.state.registerProvider({
                capture: () => workspaceController.captureState(),
                resetToDefault: () => workspaceController.resetState(),
                restore: (saved) => workspaceController.applySavedState(saved),
                version: 1,
            })
        );
    }

    if (typeof shell.clipboard?.registerAction === "function") {
        scope.add(
            shell.clipboard.registerAction({
                accepts: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
                icon: "image",
                id: "insert-image-block",
                label: "Insert image block",
                priority: 220,
                run: async (payload, surfaceContext) => {
                    if (!scope.isAlive() || typeof surfaceContext?.insertBlocks !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    /** @type {Array<string>} */
                    let targetRelativePaths = [];
                    const vaultEntries =
                        payload?.dataByType?.["stratomicon/vault-files"]?.entries ?? null;
                    const hasSupportedImageExtension = (candidatePath) => {
                        if (typeof candidatePath !== "string" || candidatePath.length === 0) {
                            return false;
                        }
                        const lower = candidatePath.toLowerCase();
                        const dotIndex = lower.lastIndexOf(".");
                        return dotIndex >= 0 && IMAGE_EXTENSIONS.has(lower.slice(dotIndex));
                    };
                    if (Array.isArray(vaultEntries) && vaultEntries.length > 0) {
                        targetRelativePaths = vaultEntries
                            .filter(
                                (entry) =>
                                    entry &&
                                    !entry.isDir &&
                                    typeof entry.relativePath === "string" &&
                                    isSafeVaultImagePath(entry.relativePath)
                            )
                            .map((entry) => entry.relativePath);
                    } else {
                        const systemEntries =
                            payload?.dataByType?.["stratomicon/system-fs-entries"]?.entries ?? null;
                        if (
                            Array.isArray(systemEntries) &&
                            systemEntries.length > 0 &&
                            typeof surfaceContext.importSystemFiles === "function"
                        ) {
                            const hostPaths = systemEntries
                                .filter(
                                    (entry) =>
                                        entry &&
                                        !entry.isDir &&
                                        typeof entry.path === "string" &&
                                        hasSupportedImageExtension(entry.path)
                                )
                                .map((entry) => entry.path);
                            if (hostPaths.length > 0) {
                                const capturedEpoch = shell.getVaultEpoch?.() ?? null;
                                const imported = await surfaceContext.importSystemFiles(hostPaths);
                                if (
                                    !scope.isAlive() ||
                                    (capturedEpoch !== null &&
                                        (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
                                ) {
                                    return { accepted: false, consumeCut: false, effect: "none" };
                                }
                                if (Array.isArray(imported)) {
                                    targetRelativePaths = imported.filter((path) =>
                                        isSafeVaultImagePath(path)
                                    );
                                }
                            }
                        }
                    }
                    if (!scope.isAlive() || targetRelativePaths.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const blocks = targetRelativePaths.map((relativePath) => {
                        const fileName = relativePath.split("/").pop() ?? relativePath;
                        const lastDot = fileName.lastIndexOf(".");
                        const stem = lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
                        return {
                            children: [],
                            directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
                            fields: {
                                caption: stem,
                                src: relativePath,
                            },
                        };
                    });
                    const inserted = await surfaceContext.insertBlocks(blocks);
                    return {
                        accepted: Boolean(inserted),
                        consumeCut: false,
                        effect: "copy",
                    };
                },
                surfaces: ["nom-editor"],
                whenHints: { allImages: true },
            })
        );
        scope.add(
            shell.clipboard.registerAction({
                accepts: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
                icon: "video",
                id: "insert-video-block",
                label: "Insert video block",
                priority: 220,
                run: async (payload, surfaceContext) => {
                    if (!scope.isAlive() || typeof surfaceContext?.insertBlocks !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    /** @type {Array<string>} */
                    let targetRelativePaths = [];
                    const vaultEntries =
                        payload?.dataByType?.["stratomicon/vault-files"]?.entries ?? null;
                    const hasSupportedVideoExtension = (candidatePath) => {
                        if (typeof candidatePath !== "string" || candidatePath.length === 0) {
                            return false;
                        }
                        const lower = candidatePath.toLowerCase();
                        const dotIndex = lower.lastIndexOf(".");
                        return dotIndex >= 0 && VIDEO_EXTENSIONS.has(lower.slice(dotIndex));
                    };
                    if (Array.isArray(vaultEntries) && vaultEntries.length > 0) {
                        targetRelativePaths = vaultEntries
                            .filter(
                                (entry) =>
                                    entry &&
                                    !entry.isDir &&
                                    typeof entry.relativePath === "string" &&
                                    isSafeVaultVideoPath(entry.relativePath)
                            )
                            .map((entry) => entry.relativePath);
                    } else {
                        const systemEntries =
                            payload?.dataByType?.["stratomicon/system-fs-entries"]?.entries ?? null;
                        if (
                            Array.isArray(systemEntries) &&
                            systemEntries.length > 0 &&
                            typeof surfaceContext.importSystemFiles === "function"
                        ) {
                            const hostPaths = systemEntries
                                .filter(
                                    (entry) =>
                                        entry &&
                                        !entry.isDir &&
                                        typeof entry.path === "string" &&
                                        hasSupportedVideoExtension(entry.path)
                                )
                                .map((entry) => entry.path);
                            if (hostPaths.length > 0) {
                                const capturedEpoch = shell.getVaultEpoch?.() ?? null;
                                const imported = await surfaceContext.importSystemFiles(hostPaths);
                                if (
                                    !scope.isAlive() ||
                                    (capturedEpoch !== null &&
                                        (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
                                ) {
                                    return { accepted: false, consumeCut: false, effect: "none" };
                                }
                                if (Array.isArray(imported)) {
                                    targetRelativePaths = imported.filter((path) =>
                                        isSafeVaultVideoPath(path)
                                    );
                                }
                            }
                        }
                    }
                    if (!scope.isAlive() || targetRelativePaths.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const blocks = targetRelativePaths.map((relativePath) => {
                        const fileName = relativePath.split("/").pop() ?? relativePath;
                        const lastDot = fileName.lastIndexOf(".");
                        const stem = lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
                        return {
                            children: [],
                            directive: APP_MEDIA_VIDEO_BLOCK_DIRECTIVE,
                            fields: {
                                caption: stem,
                                src: relativePath,
                            },
                        };
                    });
                    const inserted = await surfaceContext.insertBlocks(blocks);
                    return {
                        accepted: Boolean(inserted),
                        consumeCut: false,
                        effect: "copy",
                    };
                },
                surfaces: ["nom-editor"],
                whenHints: { allVideos: true },
            })
        );
    }

    if (typeof shell.watchVault === "function") {
        scope.add(
            shell.watchVault(
                {
                    debounceMs: 0,
                    extensions: [...MEDIA_EXTENSIONS, ...SUBTITLE_EXTENSIONS],
                    signal: scope.signal,
                },
                (batch) => {
                    if (scope.isAlive()) {
                        handleVaultWatchBatch(workspaceController, batch);
                    }
                }
            )
        );
    } else if (typeof shell.on === "function") {
        scope.add(
            shell.on("core:file:changed", (event) =>
                workspaceController.handleVaultFileEvent(event)
            )
        );
        scope.add(
            shell.on("core:file:moved", (event) => workspaceController.handleVaultFileEvent(event))
        );
        scope.add(
            shell.on("core:folder:renamed", (event) =>
                workspaceController.handleVaultFileEvent(event)
            )
        );
        scope.add(
            shell.on("core:folder:deleted", (event) =>
                workspaceController.handleVaultFileEvent(event)
            )
        );
        scope.add(
            shell.on("core:index:rebuilt", () =>
                void workspaceController.refreshVaultMedia({ bustCache: true })
            )
        );
        scope.add(
            shell.on("core:sync:completed", () =>
                void workspaceController.refreshVaultMedia({ bustCache: true })
            )
        );
        scope.add(
            shell.on("core:resync", () =>
                void workspaceController.refreshVaultMedia({ bustCache: true })
            )
        );
        scope.add(
            shell.on("core:vault:opened", () => void workspaceController.refreshVaultMedia())
        );
        scope.add(shell.on("core:vault:closed", () => workspaceController.handleVaultClosed()));
    }

    if (typeof shell.on === "function") {
        scope.add(
            shell.on("core:file-tags:updated", (envelope) => {
                if (scope.isAlive()) {
                    workspaceController.handleVaultFileTagsUpdated(envelope);
                }
            })
        );
    }

    if (typeof context.settings?.watch === "function") {
        scope.add(
            context.settings.watch(() => {
                if (scope.isAlive()) {
                    void refreshPreferences();
                }
            })
        );
    } else if (typeof shell.on === "function") {
        scope.add(
            shell.on("core:settings:changed", (envelope) => {
                if (isRelevantSettingsChangeEvent(envelope)) {
                    void refreshPreferences();
                }
            })
        );
    }

    await refreshPreferences();
    return { dispose: scope.dispose, trimMemory: trimPluginMemory };
}

/**
 * Tears down lazy managed media loaders on lazy-module unload, preserving live `Media viewer`
 * Tile Windows and shell handles whenever an `activate()` session remains active.
 */
export function disposePluginRuntime() {
    if (activeActivationCount > 0) {
        disposeAllImageLoaders("lazy");
        disposeAllVideoLoaders("lazy");
        return;
    }
    setViewerActiveShellHandle(null);
    setBlockActiveShellHandle(null);
    setVideoBlockActiveShellHandle(null);
    disposeAllImageLoaders(null);
    disposeAllVideoLoaders(null);
}

/**
 * Registers `<stratomicon-media-viewer>`, `<stratomicon-image-block>`, and `<stratomicon-video-block>`
 * on `globalObject`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerNomComponents(globalObject = globalThis) {
    registerMediaViewerElement(globalObject);
    registerImageBlockElement(globalObject);
    registerVideoBlockElement(globalObject);
}

/**
 * Reclaims active Blob URLs, image decode buffers, and video player buffers while preserving
 * paths and playback timestamps for visibility restore.
 */
export function trimPluginMemory() {
    trimAllImageMemory();
    trimAllVideoMemory();
}

/**
 * Creates a disposable plugin lifecycle scope using `ui.dom.createDisposableScope` when present,
 * falling back to a minimal abort-bound scope for bare unit-test mocks.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 * @param {AbortSignal | null} parentSignal Optional parent lifecycle signal.
 */
function createPluginScope(ui, parentSignal) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal);
    }
    const controller = new AbortController();
    /** @type {Set<() => void>} */
    const disposers = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    /** @type {(() => void) | null} */
    let parentCleanup = null;
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        parentCleanup?.();
        parentCleanup = null;
        controller.abort();
        for (const runDisposer of [...disposers].reverse()) {
            runDisposer();
        }
        disposers.clear();
    };
    if (disposed) {
        controller.abort();
    } else if (parentSignal && typeof parentSignal.addEventListener === "function") {
        parentSignal.addEventListener("abort", dispose, { once: true });
        parentCleanup = () => parentSignal.removeEventListener("abort", dispose);
    }
    return {
        add(disposer) {
            if (typeof disposer !== "function") {
                return () => {};
            }
            if (disposed) {
                disposer();
                return () => {};
            }
            disposers.add(disposer);
            return () => {
                if (disposers.delete(disposer)) {
                    disposer();
                }
            };
        },
        dispose,
        isAlive: () => !disposed && !controller.signal.aborted,
        signal: controller.signal,
    };
}

/**
 * Routes one coalesced `shell.watchVault` lifecycle batch into the media viewer workspace controller.
 * @param {ReturnType<typeof createMediaViewerWorkspaceController>} workspaceController Active workspace controller.
 * @param {Readonly<PluginVaultWatchBatch>} batch Coalesced vault lifecycle batch.
 */
function handleVaultWatchBatch(workspaceController, batch) {
    if (batch.kind === "vault_opened") {
        void workspaceController.refreshVaultMedia();
        return;
    }
    if (batch.kind === "vault_closed") {
        workspaceController.handleVaultClosed();
        return;
    }
    if (batch.kind === "full") {
        for (const envelope of batch.events) {
            const eventType = envelope?.event?.type ?? null;
            if (
                eventType === "vault_file_moved" ||
                eventType === "folder_renamed" ||
                eventType === "folder_deleted"
            ) {
                workspaceController.handleVaultFileEvent(envelope);
            }
        }
        void workspaceController.refreshVaultMedia({ bustCache: batch.bustCache });
        return;
    }
    if (batch.events.length > 0) {
        for (const envelope of batch.events) {
            workspaceController.handleVaultFileEvent(envelope);
        }
        return;
    }
    for (const relativePath of batch.changedPaths) {
        workspaceController.handleVaultFileEvent({ relativePath, type: "vault_file_changed" });
    }
}

/**
 * Returns true when a `core:settings:changed` event may affect `app-media` plugin preferences.
 * @param {any} envelope Raw `CoreEventEnvelope` or unwrapped settings-changed event.
 * @returns {boolean}
 */
function isRelevantSettingsChangeEvent(envelope) {
    const payload =
        envelope && typeof envelope === "object" && envelope.event ? envelope.event : envelope;
    if (!payload || typeof payload !== "object") {
        return true;
    }
    const scope = payload.scope;
    if (!scope || typeof scope !== "object") {
        return true;
    }
    if (scope.kind === "plugin" && scope.name === APP_MEDIA_PLUGIN_ID) {
        return true;
    }
    return Array.isArray(payload.keys) && payload.keys.length === 0;
}
