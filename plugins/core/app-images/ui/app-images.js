// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-images` plugin entry point for Stratomicon.
 *
 * Provides:
 * - Multi-window `Image viewer` Tile Window (`app-images:viewer`, `window_mode multi`, `placement none`, no Ribbon icon)
 * - Viewer-only `Settings -> Images` preference section (`images-settings`)
 * - Embedded `<stratomicon-image-viewer>` `file_handler` fallback custom element
 * - `.nom` `app-images::image` `<stratomicon-image-block>` `block_handler` custom element
 * - Unified `trimPluginMemory()` and `disposePluginRuntime()` lifecycle hooks
 */

import {
    registerImageBlockElement,
    setBlockActiveShellHandle,
} from "./image_block_element.js";
import {
    APP_IMAGES_BLOCK_DIRECTIVE,
    APP_IMAGES_PLUGIN_ID,
    APP_IMAGES_SETTINGS_SECTION_ID,
    APP_IMAGES_VIEWER_WINDOW_TYPE_ID,
    DEFAULT_IMAGE_PREFERENCES,
    DEFAULT_ZOOM_PERCENT,
    IMAGE_EXTENSIONS,
    MAX_ZOOM_PERCENT,
    MIN_ZOOM_PERCENT,
    formatByteSize,
    normalizeImagePreferences,
    normalizeZoomPercent,
    readPluginPreferences,
} from "./image_model.js";
import { createImagesSettingsController } from "./image_settings_view.js";
import { disposeAllImageLoaders, trimAllImageMemory } from "./image_source_loader.js";
import {
    StratomiconImageViewer,
    registerImageViewerElement,
    setViewerActiveShellHandle,
} from "./image_viewer_element.js";
import { createImageViewerWorkspaceController } from "./image_viewer_workspace.js";

registerImageViewerElement(globalThis);
registerImageBlockElement(globalThis);

let activeActivationCount = 0;

export {
    APP_IMAGES_BLOCK_DIRECTIVE,
    APP_IMAGES_PLUGIN_ID,
    APP_IMAGES_SETTINGS_SECTION_ID,
    APP_IMAGES_VIEWER_WINDOW_TYPE_ID,
    DEFAULT_ZOOM_PERCENT,
    IMAGE_EXTENSIONS,
    MAX_ZOOM_PERCENT,
    MIN_ZOOM_PERCENT,
    StratomiconImageViewer,
    formatByteSize,
    normalizeZoomPercent,
};

/**
 * Activates the optional Core `app-images` plugin inside the Stratomicon Tile App Shell.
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

    let disposed = false;
    let preferencesGeneration = 0;
    /** @type {import("./image_model.js").ImagePreferences} */
    let preferences = { ...DEFAULT_IMAGE_PREFERENCES };
    /** @type {Array<() => void>} */
    const disposers = [];

    activeActivationCount += 1;
    setViewerActiveShellHandle(shell);
    setBlockActiveShellHandle(shell);

    const workspaceController = createImageViewerWorkspaceController({
        context,
        documentObject,
        getPreferences: () => preferences,
        globalObject,
        onStateChanged: () => {
            if (!disposed) {
                context.state?.markDirty();
            }
        },
    });

    const settingsController = createImagesSettingsController({
        documentObject,
        getPreferences: () => preferences,
        onUpdatePreference: async (key, value, successMessage) => {
            if (disposed || typeof context.config?.setOption !== "function") {
                return;
            }
            preferencesGeneration += 1;
            const requestGeneration = preferencesGeneration;
            try {
                const updatedSection = await context.config.setOption(key, value, {
                    kind: "plugin",
                    name: APP_IMAGES_PLUGIN_ID,
                });
                if (disposed || requestGeneration !== preferencesGeneration) {
                    return;
                }
                if (updatedSection && typeof updatedSection === "object") {
                    preferences = normalizeImagePreferences(
                        /** @type {Record<string, unknown>} */ (updatedSection)
                    );
                } else {
                    preferences = normalizeImagePreferences({
                        ...preferences,
                        [key]: value,
                    });
                }
                workspaceController.applyPreferences(preferences);
                settingsController.sync();
                shell.notify(successMessage, "success");
            } catch (error) {
                if (!disposed) {
                    const reason =
                        typeof error?.message === "string" && error.message.length > 0
                            ? error.message
                            : "Could not save image preference.";
                    void context.log?.warn?.("images.preference_save_failed", {
                        key,
                        reason,
                    });
                    settingsController.sync();
                    shell.notify(reason, "error");
                }
            }
        },
    });

    const refreshPreferences = async () => {
        if (disposed || typeof context.config?.get !== "function") {
            return;
        }
        preferencesGeneration += 1;
        const requestGeneration = preferencesGeneration;
        const loaded = await readPluginPreferences(context.config);
        if (disposed || requestGeneration !== preferencesGeneration || loaded === null) {
            return;
        }
        preferences = loaded;
        workspaceController.applyPreferences(preferences);
        settingsController.sync();
    };

    if (typeof shell.registerSettingsSection === "function") {
        disposers.push(
            shell.registerSettingsSection({
                id: APP_IMAGES_SETTINGS_SECTION_ID,
                mount: (container) => settingsController.mount(container),
                onActivate: () => {
                    void refreshPreferences();
                },
                order: 25,
                title: "Images",
            })
        );
    }

    disposers.push(
        shell.registerWindowType({
            default: false,
            description: "Inspect vault images with zoom, pan, rotation, flip, and backdrop controls.",
            icon: "image",
            id: APP_IMAGES_VIEWER_WINDOW_TYPE_ID,
            minHeight: 260,
            minWidth: 360,
            mount: (windowContext) => workspaceController.mount(windowContext),
            onOpenSystemFile: (payload) => workspaceController.openSystemFile(payload),
            onOpenVaultFile: (payload) => workspaceController.openVaultFile(payload),
            order: 20,
            placement: "none",
            ribbonVisible: false,
            title: "Image viewer",
            windowMode: "multi",
        })
    );

    if (typeof context.state?.registerProvider === "function") {
        disposers.push(
            context.state.registerProvider({
                capture: () => workspaceController.captureState(),
                resetToDefault: () => workspaceController.resetState(),
                restore: (saved) => workspaceController.applySavedState(saved),
                version: 1,
            })
        );
    }

    if (typeof shell.clipboard?.registerAction === "function") {
        disposers.push(
            shell.clipboard.registerAction({
                accepts: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
                icon: "image",
                id: "insert-image-block",
                label: "Insert image block",
                priority: 220,
                run: async (payload, surfaceContext) => {
                    if (disposed || typeof surfaceContext?.insertBlocks !== "function") {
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
                                    hasSupportedImageExtension(entry.relativePath)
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
                                const imported = await surfaceContext.importSystemFiles(hostPaths);
                                if (Array.isArray(imported)) {
                                    targetRelativePaths = imported.filter((path) =>
                                        hasSupportedImageExtension(path)
                                    );
                                }
                            }
                        }
                    }
                    if (disposed || targetRelativePaths.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const blocks = targetRelativePaths.map((relativePath) => {
                        const fileName = relativePath.split("/").pop() ?? relativePath;
                        const lastDot = fileName.lastIndexOf(".");
                        const stem = lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
                        return {
                            children: [],
                            directive: APP_IMAGES_BLOCK_DIRECTIVE,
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
    }

    if (typeof shell.on === "function") {
        disposers.push(
            shell.on("core:file:changed", (event) =>
                workspaceController.handleVaultFileEvent(event)
            ),
            shell.on("core:file:moved", (event) => workspaceController.handleVaultFileEvent(event)),
            shell.on("core:folder:renamed", (event) =>
                workspaceController.handleVaultFileEvent(event)
            ),
            shell.on("core:folder:deleted", (event) =>
                workspaceController.handleVaultFileEvent(event)
            ),
            shell.on("core:index:rebuilt", () =>
                void workspaceController.refreshVaultImages({ bustCache: true })
            ),
            shell.on("core:sync:completed", () =>
                void workspaceController.refreshVaultImages({ bustCache: true })
            ),
            shell.on("core:resync", () =>
                void workspaceController.refreshVaultImages({ bustCache: true })
            ),
            shell.on("core:vault:opened", () => void workspaceController.refreshVaultImages()),
            shell.on("core:vault:closed", () => workspaceController.handleVaultClosed()),
            shell.on("core:config:changed", (envelope) => {
                if (isRelevantConfigChangeEvent(envelope)) {
                    void refreshPreferences();
                }
            })
        );
    }

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        activeActivationCount = Math.max(0, activeActivationCount - 1);
        if (activeActivationCount === 0) {
            setViewerActiveShellHandle(null);
            setBlockActiveShellHandle(null);
        }
        workspaceController.dispose();
        for (const runDisposer of disposers) {
            if (typeof runDisposer === "function") {
                runDisposer();
            }
        }
        disposers.length = 0;
    };

    if (context.signal && typeof context.signal.addEventListener === "function") {
        context.signal.addEventListener("abort", dispose, { once: true });
        disposers.push(() => context.signal.removeEventListener("abort", dispose));
    }

    await refreshPreferences();
    return { dispose, trimMemory: trimPluginMemory };
}

/**
 * Tears down lazy managed image loaders on lazy-module unload, preserving live `Image viewer`
 * Tile Windows and shell handles whenever an `activate()` session remains active.
 */
export function disposePluginRuntime() {
    if (activeActivationCount > 0) {
        disposeAllImageLoaders("lazy");
        return;
    }
    setViewerActiveShellHandle(null);
    setBlockActiveShellHandle(null);
    disposeAllImageLoaders(null);
}

/**
 * Registers `<stratomicon-image-viewer>` and `<stratomicon-image-block>` on `globalObject`.
 * @param {StratomiconGlobalObject} [globalObject] Target window or test global scope.
 */
export function registerNomComponents(globalObject = globalThis) {
    registerImageViewerElement(globalObject);
    registerImageBlockElement(globalObject);
}

/**
 * Reclaims active Blob URLs and image decode buffers while preserving paths for visibility restore.
 */
export function trimPluginMemory() {
    trimAllImageMemory();
}

/**
 * Returns true when a `core:config:changed` event may affect `app-images` plugin preferences.
 * @param {any} envelope Raw `CoreEventEnvelope` or unwrapped config-changed event.
 * @returns {boolean}
 */
function isRelevantConfigChangeEvent(envelope) {
    const payload =
        envelope && typeof envelope === "object" && envelope.event ? envelope.event : envelope;
    if (!payload || typeof payload !== "object") {
        return true;
    }
    const scope = payload.scope;
    if (!scope || typeof scope !== "object") {
        return true;
    }
    if (scope.kind === "plugin" && scope.name === APP_IMAGES_PLUGIN_ID) {
        return true;
    }
    return Array.isArray(payload.keys) && payload.keys.length === 0;
}
