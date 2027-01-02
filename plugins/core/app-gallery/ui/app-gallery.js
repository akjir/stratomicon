// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-gallery` (`0.1.0`) plugin entry point for Stratomicon (`requires app-media`).
 *
 * Provides:
 * - Single-window `Gallery` Tile Window (`app-gallery:gallery`, `window_mode single`, Ribbon `placement top`)
 * - Vault-wide image overview, folder/format filters, metadata & CRUD details, and binary image import
 * - `Settings -> Gallery` preference section (`gallery-settings`)
 * - Authoritative image opening via `shell.openVaultFile(...)`
 * - Unified `trimPluginMemory()` and `disposePluginRuntime()` lifecycle hooks
 */

import { registerGalleryContextActions } from "./gallery_context_menu.js";
import {
    APP_GALLERY_PLUGIN_ID,
    APP_GALLERY_SETTINGS_SECTION_ID,
    APP_GALLERY_WINDOW_TYPE_ID,
    APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
    APP_MEDIA_VIDEO_BLOCK_DIRECTIVE,
    DEFAULT_GALLERY_PREFERENCES,
    IMAGE_EXTENSIONS,
    MEDIA_EXTENSIONS,
    VIDEO_EXTENSIONS,
    formatByteSize,
    normalizeGalleryPreferences,
    readGalleryPreferences,
} from "./gallery_model.js";
import { createGallerySettingsController } from "./gallery_settings_view.js";
import { disposeAllGalleryLoaders, trimAllGalleryMemory } from "./gallery_source_loader.js";
import { createGalleryWorkspaceController } from "./gallery_view.js";

const ACTIVE_WORKSPACE_CONTROLLERS = new Set();
let activeActivationCount = 0;

export {
    APP_GALLERY_PLUGIN_ID,
    APP_GALLERY_SETTINGS_SECTION_ID,
    APP_GALLERY_WINDOW_TYPE_ID,
    APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
    APP_MEDIA_VIDEO_BLOCK_DIRECTIVE,
    IMAGE_EXTENSIONS,
    MEDIA_EXTENSIONS,
    VIDEO_EXTENSIONS,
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
    /** @type {Map<string, { generation: number, value: boolean | string }>} */
    const inFlightPreferencesByKey = new Map();
    let preferencesGeneration = 0;
    /** @type {import("./gallery_model.js").GalleryPreferences} */
    let preferences = { ...DEFAULT_GALLERY_PREFERENCES };

    activeActivationCount += 1;
    scope.add(() => {
        activeActivationCount = Math.max(0, activeActivationCount - 1);
    });

    /**
     * Merges a normalized settings snapshot with any newer in-flight local preference writes so
     * concurrent multi-key saves and `settings.watch` echoes never clobber pending GUI toggles.
     * @param {Record<string, unknown> | import("./gallery_model.js").GalleryPreferences | null | undefined} rawSection Base section snapshot.
     * @returns {import("./gallery_model.js").GalleryPreferences}
     */
    const mergeWithInFlightPreferences = (rawSection) => {
        const merged = { ...normalizeGalleryPreferences(rawSection) };
        const pendingGridSize = inFlightPreferencesByKey.get("gallery_grid_size");
        if (pendingGridSize !== undefined) {
            merged.galleryGridSize = normalizeGalleryPreferences({
                gallery_grid_size: pendingGridSize.value,
            }).galleryGridSize;
        }
        const pendingImportFolder = inFlightPreferencesByKey.get("import_folder");
        if (pendingImportFolder !== undefined) {
            merged.importFolder = normalizeGalleryPreferences({
                import_folder: pendingImportFolder.value,
            }).importFolder;
        }
        const pendingShowCardInfo = inFlightPreferencesByKey.get("show_card_info");
        if (pendingShowCardInfo !== undefined && typeof pendingShowCardInfo.value === "boolean") {
            merged.showCardInfo = pendingShowCardInfo.value;
        }
        const pendingShowToolbar = inFlightPreferencesByKey.get("show_toolbar");
        if (pendingShowToolbar !== undefined && typeof pendingShowToolbar.value === "boolean") {
            merged.showToolbar = pendingShowToolbar.value;
        }
        return merged;
    };

    /**
     * Persists one `app-gallery` setting with per-key generation ordering (`import_folder` targets
     * `vault_shared` when a vault is open; display options stay in `device`).
     * @param {string} key Canonical snake_case setting key.
     * @param {boolean | string} value Validated scalar value.
     * @param {string | null} [successMessage] Optional toast message (omitted for silent GUI toggles).
     */
    const updatePreference = async (key, value, successMessage = null) => {
        if (!scope.isAlive() || typeof context.settings?.set !== "function") {
            return;
        }
        preferencesGeneration += 1;
        const requestGeneration = preferencesGeneration;
        inFlightPreferencesByKey.set(key, { generation: requestGeneration, value });
        const bucket =
            key === "import_folder"
                ? typeof shell.getVaultSnapshot === "function" && shell.getVaultSnapshot() === null
                    ? "device"
                    : "vault_shared"
                : "device";
        try {
            const snapshot = await context.settings.set(key, value, {
                bucket,
            });
            const activeEntry = inFlightPreferencesByKey.get(key);
            if (!scope.isAlive() || activeEntry?.generation !== requestGeneration) {
                return;
            }
            inFlightPreferencesByKey.delete(key);
            const updatedEntries =
                snapshot && typeof snapshot === "object"
                    ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                    : null;
            const baseSection =
                updatedEntries && typeof updatedEntries === "object"
                    ? /** @type {Record<string, unknown>} */ (updatedEntries)
                    : { ...preferences, [key]: value };
            preferences = mergeWithInFlightPreferences(baseSection);
            workspaceController.applyPreferences(preferences);
            settingsController.sync();
            if (typeof successMessage === "string" && successMessage.length > 0) {
                shell.notify(successMessage, "success");
            }
        } catch (error) {
            if (inFlightPreferencesByKey.get(key)?.generation === requestGeneration) {
                inFlightPreferencesByKey.delete(key);
            }
            if (scope.isAlive()) {
                const safeCode = extractSafeErrorCode(error);
                const notifyMessage =
                    typeof error?.message === "string" && error.message.length > 0
                        ? error.message
                        : "Could not save gallery preference.";
                void Promise.resolve(
                    context.log?.warn?.(
                        "gallery.preference_save_failed",
                        { code: safeCode, key },
                        "Could not save gallery preference."
                    )
                ).catch(() => {});
                settingsController.sync();
                if (typeof successMessage === "string" && successMessage.length > 0) {
                    shell.notify(notifyMessage, "error");
                }
            }
        }
    };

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
        onUpdatePreference: (key, value) => updatePreference(key, value, null),
    });
    ACTIVE_WORKSPACE_CONTROLLERS.add(workspaceController);
    scope.add(() => {
        ACTIVE_WORKSPACE_CONTROLLERS.delete(workspaceController);
        workspaceController.dispose();
    });

    const settingsController = createGallerySettingsController({
        documentObject,
        getPreferences: () => preferences,
        onInvalidInput: (message) => {
            if (scope.isAlive()) {
                shell.notify(message, "warn");
            }
        },
        onOpenFileHandlingSettings: () => {
            if (scope.isAlive() && typeof shell.openSettings === "function") {
                shell.openSettings("vault_storage");
            }
        },
        onOpenGallery: () => {
            if (scope.isAlive()) {
                shell.closeSettings();
                shell.spawnWindow(APP_GALLERY_WINDOW_TYPE_ID);
            }
        },
        onUpdatePreference: (key, value, successMessage) =>
            updatePreference(key, value, successMessage),
        ui: context.ui ?? null,
    });

    const applyPreferencesSection = (rawSection) => {
        preferencesGeneration += 1;
        preferences = mergeWithInFlightPreferences(rawSection);
        workspaceController.applyPreferences(preferences);
        settingsController.sync();
    };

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
        preferences = mergeWithInFlightPreferences(loaded);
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
    scope.add(registerGalleryContextActions(shell));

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
                    extensions: [...MEDIA_EXTENSIONS],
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
            context.settings.watch((entries) => {
                if (!scope.isAlive()) {
                    return;
                }
                if (entries && typeof entries === "object") {
                    applyPreferencesSection(entries);
                } else {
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
 * Reclaims active thumbnail Blob URLs, decode buffers, and pane filter caches while preserving paths for restore.
 */
export function trimPluginMemory() {
    for (const controller of ACTIVE_WORKSPACE_CONTROLLERS) {
        controller.trimMemory?.();
    }
    trimAllGalleryMemory();
}

/**
 * Extracts a safe sanitized error code token without exposing raw OS paths or error text.
 * @param {unknown} error Caught failure value.
 * @returns {string}
 */
function extractSafeErrorCode(error) {
    if (error && typeof error === "object") {
        const candidate = /** @type {{ code?: unknown, name?: unknown }} */ (error);
        if (typeof candidate.code === "string" && candidate.code.trim().length > 0) {
            return candidate.code.trim().slice(0, 64);
        }
        if (typeof candidate.name === "string" && candidate.name.trim().length > 0) {
            return candidate.name.trim().slice(0, 64);
        }
    }
    return "unknown";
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
