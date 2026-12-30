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
    IMAGE_EXTENSIONS,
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

    const scope = createPluginScope(context.ui, context.signal ?? null);
    let preferencesGeneration = 0;
    /** @type {import("./gallery_model.js").GalleryPreferences} */
    let preferences = { ...DEFAULT_GALLERY_PREFERENCES };

    activeActivationCount += 1;
    scope.add(() => {
        activeActivationCount = Math.max(0, activeActivationCount - 1);
    });

    const workspaceController = createGalleryWorkspaceController({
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

    const settingsController = createGallerySettingsController({
        documentObject,
        getPreferences: () => preferences,
        onInvalidInput: (message) => {
            if (scope.isAlive()) {
                shell.notify(message, "warn");
            }
        },
        onOpenGallery: () => {
            if (scope.isAlive()) {
                shell.closeSettings();
                shell.spawnWindow(APP_GALLERY_WINDOW_TYPE_ID);
            }
        },
        onUpdatePreference: async (key, value, successMessage) => {
            if (!scope.isAlive() || typeof context.settings?.set !== "function") {
                return;
            }
            preferencesGeneration += 1;
            const requestGeneration = preferencesGeneration;
            const bucket =
                key === "import_folder"
                    ? typeof shell.getVaultSnapshot === "function" &&
                      shell.getVaultSnapshot() === null
                        ? "device"
                        : "vault_shared"
                    : "device";
            try {
                const snapshot = await context.settings.set(key, value, {
                    bucket,
                });
                if (!scope.isAlive() || requestGeneration !== preferencesGeneration) {
                    return;
                }
                const updatedEntries =
                    snapshot && typeof snapshot === "object"
                        ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                        : null;
                if (updatedEntries && typeof updatedEntries === "object") {
                    preferences = normalizeGalleryPreferences(
                        /** @type {Record<string, unknown>} */ (updatedEntries)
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
                if (scope.isAlive()) {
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
        ui: context.ui ?? null,
    });

    const refreshPreferences = async () => {
        if (!scope.isAlive() || typeof context.settings?.get !== "function") {
            return;
        }
        preferencesGeneration += 1;
        const requestGeneration = preferencesGeneration;
        const loaded = await readGalleryPreferences(context.settings);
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

    scope.add(
        shell.mountWindowSlot(APP_GALLERY_WINDOW_TYPE_ID, (windowContext) =>
            workspaceController.mount(windowContext)
        )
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

    if (typeof shell.watchVault === "function") {
        scope.add(
            shell.watchVault(
                {
                    debounceMs: 0,
                    extensions: [...IMAGE_EXTENSIONS],
                    signal: scope.signal,
                },
                (batch) => {
                    if (scope.isAlive()) {
                        handleVaultWatchBatch(workspaceController, batch, refreshPreferences);
                    }
                }
            )
        );
    } else if (typeof shell.on === "function") {
        /** @type {Array<[string, (event?: any) => void]>} */
        const fallbackTopics = [
            ["core:file:changed", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:file:moved", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:folder:renamed", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:folder:deleted", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:index:rebuilt", () => void workspaceController.refreshVaultImages({ bustCache: true })],
            ["core:sync:completed", () => void workspaceController.refreshVaultImages({ bustCache: true })],
            ["core:resync", () => void workspaceController.refreshVaultImages({ bustCache: true })],
            ["core:vault:opened", () => {
                void refreshPreferences();
                void workspaceController.refreshVaultImages();
            }],
            ["core:vault:closed", () => {
                workspaceController.handleVaultClosed();
                void refreshPreferences();
            }],
        ];
        for (const [topic, handler] of fallbackTopics) {
            scope.add(shell.on(topic, handler));
        }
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
 * Routes one coalesced `shell.watchVault` lifecycle batch into the Gallery workspace controller.
 * @param {ReturnType<typeof createGalleryWorkspaceController>} workspaceController Active workspace controller.
 * @param {Readonly<PluginVaultWatchBatch>} batch Coalesced vault lifecycle batch.
 * @param {() => Promise<void>} refreshPreferences Reloads effective device and vault_shared preferences.
 */
function handleVaultWatchBatch(workspaceController, batch, refreshPreferences) {
    if (batch.kind === "vault_opened") {
        void refreshPreferences();
        void workspaceController.refreshVaultImages();
        return;
    }
    if (batch.kind === "vault_closed") {
        workspaceController.handleVaultClosed();
        void refreshPreferences();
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
        void workspaceController.refreshVaultImages({ bustCache: batch.bustCache });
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
 * Returns true when a `core:settings:changed` event may affect `app-gallery` plugin preferences.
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
    if (scope.kind === "plugin" && scope.name === APP_GALLERY_PLUGIN_ID) {
        return true;
    }
    return Array.isArray(payload.keys) && payload.keys.length === 0;
}
