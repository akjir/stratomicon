// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-gallery` (`0.1.0`) plugin entry point for Stratomicon (`requires app-images`).
 *
 * Provides:
 * - Single-window `Gallery` Tile Window (`app-gallery:gallery`, `window_mode single`, Ribbon `placement top`)
 * - Vault-wide image overview, folder/format filters, metadata & CRUD details, and binary image import
 * - `Settings -> Gallery` preference section (`gallery-settings`)
 * - Authoritative image opening via `shell.openVaultFile(...)`
 * - Unified `trimPluginMemory()` and `disposePluginRuntime()` lifecycle hooks
 */

import {
    APP_GALLERY_PLUGIN_ID,
    APP_GALLERY_SETTINGS_SECTION_ID,
    APP_GALLERY_WINDOW_TYPE_ID,
    APP_IMAGES_BLOCK_DIRECTIVE,
    DEFAULT_GALLERY_PREFERENCES,
    formatByteSize,
    normalizeGalleryPreferences,
    readGalleryPreferences,
} from "./gallery_model.js";
import { createGallerySettingsController } from "./gallery_settings_view.js";
import { disposeAllGalleryLoaders, trimAllGalleryMemory } from "./gallery_source_loader.js";
import { createGalleryWorkspaceController } from "./gallery_view.js";

let activeActivationCount = 0;

export {
    APP_GALLERY_PLUGIN_ID,
    APP_GALLERY_SETTINGS_SECTION_ID,
    APP_GALLERY_WINDOW_TYPE_ID,
    APP_IMAGES_BLOCK_DIRECTIVE,
    formatByteSize,
};

/**
 * Activates the optional Core `app-gallery` plugin inside the Stratomicon Tile App Shell.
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

    let disposed = false;
    let preferencesGeneration = 0;
    /** @type {import("./gallery_model.js").GalleryPreferences} */
    let preferences = { ...DEFAULT_GALLERY_PREFERENCES };
    /** @type {Array<() => void>} */
    const disposers = [];

    activeActivationCount += 1;

    const workspaceController = createGalleryWorkspaceController({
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

    const settingsController = createGallerySettingsController({
        documentObject,
        getPreferences: () => preferences,
        onInvalidInput: (message) => {
            if (!disposed) {
                shell.notify(message, "warn");
            }
        },
        onOpenGallery: () => {
            if (!disposed) {
                shell.closeSettings();
                shell.spawnWindow(APP_GALLERY_WINDOW_TYPE_ID);
            }
        },
        onUpdatePreference: async (key, value, successMessage) => {
            if (disposed || typeof context.config?.setOption !== "function") {
                return;
            }
            preferencesGeneration += 1;
            const requestGeneration = preferencesGeneration;
            try {
                const updatedSection = await context.config.setOption(key, value, {
                    kind: "plugin",
                    name: APP_GALLERY_PLUGIN_ID,
                });
                if (disposed || requestGeneration !== preferencesGeneration) {
                    return;
                }
                if (updatedSection && typeof updatedSection === "object") {
                    preferences = normalizeGalleryPreferences(
                        /** @type {Record<string, unknown>} */ (updatedSection)
                    );
                } else {
                    preferences = normalizeGalleryPreferences({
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
                            : "Could not save gallery preference.";
                    void context.log?.warn?.("gallery.preference_save_failed", {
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
        const loaded = await readGalleryPreferences(context.config);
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
                id: APP_GALLERY_SETTINGS_SECTION_ID,
                mount: (container) => settingsController.mount(container),
                onActivate: () => {
                    void refreshPreferences();
                },
                order: 26,
                title: "Gallery",
            })
        );
    }

    disposers.push(
        shell.registerWindowType({
            default: false,
            description: "Browse, filter, organize, and import vault images.",
            icon: "gallery",
            id: APP_GALLERY_WINDOW_TYPE_ID,
            minHeight: 260,
            minWidth: 360,
            mount: (windowContext) => workspaceController.mount(windowContext),
            order: 20,
            placement: "top",
            title: "Gallery",
            windowMode: "single",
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
 * Tears down all managed Gallery thumbnail loaders when no `activate()` session remains active.
 */
export function disposePluginRuntime() {
    if (activeActivationCount > 0) {
        return;
    }
    disposeAllGalleryLoaders();
}

/**
 * Reclaims active thumbnail Blob URLs and decode buffers while preserving paths for restore.
 */
export function trimPluginMemory() {
    trimAllGalleryMemory();
}

/**
 * Returns true when a `core:config:changed` event may affect `app-gallery` plugin preferences.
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
    if (scope.kind === "plugin" && scope.name === APP_GALLERY_PLUGIN_ID) {
        return true;
    }
    return Array.isArray(payload.keys) && payload.keys.length === 0;
}
