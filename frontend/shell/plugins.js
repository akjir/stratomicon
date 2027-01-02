// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * UI plugin lifecycle manager (loading, reconciling, mid-load revocation/teardown, and unloading).
 */

import {
    appendPackageVersionQuery,
    createPluginLogApi,
    isPluginActive,
} from "../plugin-host/helpers.js";
import { evictPluginAssetCaches, trimPluginAssetCaches } from "../plugin-host/iframe_assets.js";
import { activateSandboxedExternalPlugin } from "../plugin-host/iframe_host.js";
import {
    disposeAllLazyPluginRuntimes,
    disposeExternalLazyPluginRuntimes,
    disposeLazyPluginRuntime,
    disposeStaleLazyPluginRuntimes,
    serializePluginHostPermissionsKey,
    trimLazyPluginRuntimes,
} from "../plugin-host/lazy_runtime.js";
import {
    createScopedPluginCacheApi,
    createScopedPluginFilesApi,
    createScopedPluginSecretsApi,
    createScopedPluginSettingsApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "../plugin-host/sandbox.js";
import { purgePluginStylesheets } from "../plugin-host/style_registry.js";
import {
    createScopedPluginPreviewsApi,
    createScopedPluginThumbnailsApi,
    trimAllThumbnailBindings,
} from "../plugin-host/thumbnails.js";
import { STRATOMICON_UI } from "../stratomicon-ui/index.js";
import { createShellAutoSettingsManager } from "./auto_settings.js";
import { createShellDeclarativeViewsManager } from "./declarative_views.js";
import { logShellDiagnostic, startShellPerfSpan } from "./diagnostics.js";
import {
    formatShellError,
    removeOrphanPluginStylesheets,
    runCleanup,
    shouldActivateUiPlugin,
    sortPluginsForLoad,
} from "./dom.js";
import { createShellApiForPlugin as buildShellApiForPlugin } from "./plugin_api.js";
import { createWindowTypeRegistrar } from "./plugin_registrars.js";

const MAX_MID_LOAD_RECONCILE_RETRIES = 4;
const MAX_SNAPSHOT_CLONE_DEPTH = 8;

/**
 * @typedef {ShellHostState & {
 *   disposed?: boolean,
 *   externalPluginSessionGeneration?: number,
 *   pluginSessionGeneration?: number,
 * }} PluginSessionHostState
 */

/**
 * Creates the UI plugin loader, reconciler, unloader, and per-plugin shell API factory.
 * @param {ShellPluginManagerContext} context Shell host state, controllers, and surface callbacks.
 * @returns {ShellPluginManager}
 */
export function createShellPluginManager(context) {
    const {
        contextMenu,
        documentObject,
        ensureDefaultWindowOpen,
        overlayController,
        reconcileShellView,
        state,
        workspaceStore,
    } = context;
    const runtimeState = /** @type {PluginSessionHostState} */ (state);
    const autoSettings = createShellAutoSettingsManager(context);
    const declarativeViews = createShellDeclarativeViewsManager(context);
    /** @type {Promise<void> | null} */
    let activeReconcilePromise = null;
    /** @type {{ mode: "load" | "reconcile", plugins: Array<PluginDescriptor>, prefetchCoreModules: boolean, skipDefaultWindow: boolean } | null} */
    let queuedReconcile = null;
    /** @type {Map<string, symbol>} */
    const loadingTokensByPluginId = new Map();

    /**
     * @param {PluginDescriptor} plugin
     * @param {Set<(() => void) & { isRevocation?: boolean }>} [registrationDisposers]
     * @param {AbortSignal | null} [signal]
     * @returns {Readonly<ShellPluginApi>}
     */
    const createShellApiForPlugin = (plugin, registrationDisposers = new Set(), signal = null) =>
        buildShellApiForPlugin(context, plugin, registrationDisposers, signal);

    const refreshSurfacesAfterUnload = () => {
        if (state.vaultSnapshot !== null && workspaceStore.getAllWindows().length === 0) {
            ensureDefaultWindowOpen();
        }
        reconcileShellView();
    };

    const unloadPluginById = (pluginId) => {
        const handle = state.loadedPlugins.get(pluginId);
        evictPluginAssetCaches(pluginId);
        const disposedLazy = disposeLazyPluginRuntime(pluginId);
        const disposedAutoSettings = autoSettings.unloadPluginById(pluginId);
        const disposedDeclarative = declarativeViews.unloadPluginById(pluginId);
        context.commandRegistry?.unregisterPluginCommands?.(pluginId);
        context.clipboardController?.unregisterPlugin?.(pluginId);
        context.mediaLinkController?.unregisterPlugin?.(pluginId);
        syncPluginRuntimeError(context, pluginId, null);
        purgePluginStylesheets(documentObject, pluginId);
        if (!handle) {
            closeOwnedTransientSurfaces(overlayController, contextMenu, pluginId);
            const removedWindows = workspaceStore.unloadPluginWindows(pluginId) > 0;
            return disposedLazy || disposedAutoSettings || disposedDeclarative || removedWindows;
        }
        state.loadedPlugins.delete(pluginId);
        try {
            closeOwnedTransientSurfaces(overlayController, contextMenu, pluginId);
            try {
                handle.abortController?.abort();
            } catch {
                // Continue plugin disposal even if an abort listener throws.
            }
            try {
                runCleanup(handle.dispose);
            } catch {
                // Always run host-tracked teardown even when plugin dispose() throws.
            }
        } finally {
            runAllTrackedDisposers(handle.registrationDisposers);
            workspaceStore.unloadPluginWindows(pluginId);
            removeStylesheetLink(handle.styleLink);
        }
        return true;
    };

    const unloadExternalUiPlugins = () => {
        runtimeState.externalPluginSessionGeneration =
            (runtimeState.externalPluginSessionGeneration ?? 0) + 1;
        if (queuedReconcile !== null) {
            queuedReconcile = {
                ...queuedReconcile,
                plugins: queuedReconcile.plugins.filter((entry) => entry?.origin === "core"),
            };
        }
        for (const [pluginId, descriptor] of [...state.pluginDescriptors.entries()]) {
            if (descriptor?.origin !== "core") {
                state.pluginDescriptors.delete(pluginId);
                syncPluginRuntimeError(context, pluginId, null);
            }
        }
        let removedAny = declarativeViews.unloadExternal();
        removedAny = autoSettings.unloadExternal() || removedAny;
        for (const [pluginId, handle] of [...state.loadedPlugins.entries()]) {
            if (handle.origin !== "core") {
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        const disposedLazyIds = disposeExternalLazyPluginRuntimes();
        for (const pluginId of disposedLazyIds) {
            context.clipboardController?.unregisterPlugin?.(pluginId);
            context.mediaLinkController?.unregisterPlugin?.(pluginId);
            purgePluginStylesheets(documentObject, pluginId);
        }
        if (removedAny) {
            refreshSurfacesAfterUnload();
        }
        trimPluginAssetCaches();
    };

    const unloadAllPlugins = () => {
        queuedReconcile = null;
        runtimeState.pluginSessionGeneration = (runtimeState.pluginSessionGeneration ?? 0) + 1;
        runtimeState.externalPluginSessionGeneration =
            (runtimeState.externalPluginSessionGeneration ?? 0) + 1;
        declarativeViews.unloadAll();
        autoSettings.unloadAll();
        context.mediaLinkController?.clearAll?.();
        for (const pluginId of [...state.loadedPlugins.keys()]) {
            unloadPluginById(pluginId);
        }
        for (const pluginId of [...state.pluginDescriptors.keys()]) {
            purgePluginStylesheets(documentObject, pluginId);
        }
        disposeAllLazyPluginRuntimes();
        removeOrphanPluginStylesheets(documentObject, new Set());
        state.loadedPlugins.clear();
        state.loadingPlugins.clear();
        loadingTokensByPluginId.clear();
        state.pluginDescriptors.clear();
        if (state.pluginRuntimeErrors instanceof Map && state.pluginRuntimeErrors.size > 0) {
            state.pluginRuntimeErrors.clear();
            context.settingsController?.setPluginRuntimeErrors?.(state.pluginRuntimeErrors);
        }
        refreshSurfacesAfterUnload();
    };

    const loadUiPluginsInternal = async (plugins, loadOptions = {}, shouldSyncDescriptors = true) => {
        if (runtimeState.disposed) {
            return;
        }
        const skipDefaultWindow = Boolean(loadOptions?.skipDefaultWindow);
        if (shouldSyncDescriptors) {
            syncPluginDescriptors(state, plugins);
        }
        const activeDescriptors = [...state.pluginDescriptors.values()];
        declarativeViews.reconcile(activeDescriptors);
        autoSettings.reconcile(activeDescriptors);
        const candidates = sortPluginsForLoad(activeDescriptors);
        const prefetchedModules = loadOptions?.prefetchCoreModules
            ? prefetchEligibleCorePluginModules(context, candidates)
            : null;
        for (const plugin of candidates) {
            if (runtimeState.disposed) {
                return;
            }
            const latestDescriptor = state.pluginDescriptors.get(plugin.id);
            if (!latestDescriptor || !shouldActivatePluginUi(latestDescriptor)) {
                continue;
            }
            await loadSingleUiPlugin(
                context,
                latestDescriptor,
                createShellApiForPlugin,
                loadingTokensByPluginId,
                0,
                skipDefaultWindow,
                prefetchedModules
            );
        }
        if (!runtimeState.disposed) {
            if (
                !skipDefaultWindow &&
                state.vaultSnapshot !== null &&
                workspaceStore.getAllWindows().length === 0
            ) {
                ensureDefaultWindowOpen();
            }
            reconcileShellView();
        }
    };

    const collectHotReloadPluginIds = (nextMeta) => {
        /** @type {Set<string>} */
        const hotReloadIds = new Set();
        for (const [pluginId, handle] of state.loadedPlugins.entries()) {
            const nextPermKey = nextMeta.hostPermKeysById.get(pluginId) ?? null;
            const permissionsChanged =
                nextPermKey !== null &&
                typeof handle.hostPermissionsKey === "string" &&
                handle.hostPermissionsKey !== nextPermKey;
            const nextPackageSha = nextMeta.packageShaById.get(pluginId) ?? null;
            const packageChanged =
                nextMeta.activeUiIds.has(pluginId) &&
                (handle.packageSha256 ?? null) !== nextPackageSha;
            if (packageChanged && !permissionsChanged && handle.origin !== "core") {
                hotReloadIds.add(pluginId);
            }
        }
        return hotReloadIds;
    };

    const executeReconcilePass = async (pluginList, reconcileOptions) => {
        if (runtimeState.disposed) {
            return;
        }
        const capturedVaultEpoch = state.activeVaultEpoch;
        const nextMeta = collectActivePluginMetadata(documentObject, pluginList);
        const hotReloadPluginIds = collectHotReloadPluginIds(nextMeta);

        if (hotReloadPluginIds.size > 0) {
            // Immediately apply revocations/disablements for non-hot-reloading plugins while
            // keeping the outgoing packageSha256 alive for hot-reloading plugins during state flush.
            syncPluginDescriptorsPreservingIds(state, pluginList, hotReloadPluginIds);
            await context.sessionStateController?.flush?.({
                captureAll: true,
                immediate: true,
            });
            if (runtimeState.disposed || state.activeVaultEpoch !== capturedVaultEpoch) {
                return;
            }
        }

        syncPluginDescriptors(state, pluginList);
        const activeDescriptors = [...state.pluginDescriptors.values()];
        const {
            activeAnyIds,
            activePackageShaById,
            activeUiIds,
            hostPermKeysById,
            packageShaById,
        } = collectActivePluginMetadata(documentObject, activeDescriptors);

        const activeHotReloadPluginIds = new Set();
        for (const pluginId of hotReloadPluginIds) {
            const handle = state.loadedPlugins.get(pluginId);
            const nextPackageSha = packageShaById.get(pluginId) ?? null;
            if (
                handle &&
                handle.origin !== "core" &&
                activeUiIds.has(pluginId) &&
                (handle.packageSha256 ?? null) !== nextPackageSha
            ) {
                activeHotReloadPluginIds.add(pluginId);
            }
        }

        /** @type {Record<string, any> | null} */
        let hotReloadLayoutSnapshot = null;
        if (activeHotReloadPluginIds.size > 0) {
            const openHotReloadWindows = workspaceStore
                .getAllWindows()
                .filter((record) => activeHotReloadPluginIds.has(record.pluginId));
            if (openHotReloadWindows.length > 0) {
                hotReloadLayoutSnapshot = workspaceStore.serializeState();
                /** @type {Map<string, unknown>} */
                const restoredStates = new Map();
                for (const record of openHotReloadWindows) {
                    const capturedCloseState =
                        context.getWindowShell?.(record.windowId)?.captureCloseState?.() ?? null;
                    if (capturedCloseState !== null && capturedCloseState !== undefined) {
                        restoredStates.set(record.windowId, capturedCloseState);
                    }
                }
                if (restoredStates.size > 0) {
                    hotReloadLayoutSnapshot.__restoredStates = restoredStates;
                }
            }
        }

        for (const [pluginId, handle] of [...state.loadedPlugins.entries()]) {
            const nextPermKey = hostPermKeysById.get(pluginId) ?? null;
            const permissionsChanged =
                nextPermKey !== null &&
                typeof handle.hostPermissionsKey === "string" &&
                handle.hostPermissionsKey !== nextPermKey;
            const nextPackageSha = packageShaById.get(pluginId) ?? null;
            const packageChanged =
                activeUiIds.has(pluginId) && (handle.packageSha256 ?? null) !== nextPackageSha;
            if (!activeUiIds.has(pluginId) || permissionsChanged || packageChanged) {
                unloadPluginById(pluginId);
            }
        }
        const disposedLazyIds = disposeStaleLazyPluginRuntimes(
            activePackageShaById,
            hostPermKeysById
        );
        for (const pluginId of disposedLazyIds) {
            context.clipboardController?.unregisterPlugin?.(pluginId);
            context.mediaLinkController?.unregisterPlugin?.(pluginId);
            purgePluginStylesheets(documentObject, pluginId);
        }
        if (state.pluginRuntimeErrors instanceof Map && state.pluginRuntimeErrors.size > 0) {
            for (const pluginId of [...state.pluginRuntimeErrors.keys()]) {
                if (!activeAnyIds.has(pluginId)) {
                    syncPluginRuntimeError(context, pluginId, null);
                }
            }
        }
        removeOrphanPluginStylesheets(documentObject, activeAnyIds);
        const loadOptionsForReconcile =
            hotReloadLayoutSnapshot !== null
                ? { ...reconcileOptions, skipDefaultWindow: true }
                : reconcileOptions;
        await loadUiPluginsInternal(pluginList, loadOptionsForReconcile, false);
        if (
            hotReloadLayoutSnapshot !== null &&
            !runtimeState.disposed &&
            state.activeVaultEpoch === capturedVaultEpoch
        ) {
            workspaceStore.hydrateState(hotReloadLayoutSnapshot, {
                preserveHeaderVisibility: true,
                preserveLastDrawerOpenState: true,
                preserveLiveWindowMeta: true,
            });
            if (
                !reconcileOptions?.skipDefaultWindow &&
                state.vaultSnapshot !== null &&
                workspaceStore.getAllWindows().length === 0
            ) {
                ensureDefaultWindowOpen();
            }
            reconcileShellView();
        }
    };

    const enqueuePluginPass = (mode, plugins, passOptions = {}) => {
        if (runtimeState.disposed) {
            return Promise.resolve();
        }
        const pluginList = Array.isArray(plugins) ? [...plugins] : [];
        const skipDefaultWindow = Boolean(passOptions?.skipDefaultWindow);
        const prefetchCoreModules =
            mode === "load" && Boolean(passOptions?.prefetchCoreModules);

        if (activeReconcilePromise !== null) {
            if (mode === "reconcile") {
                const queuedMeta = collectActivePluginMetadata(documentObject, pluginList);
                syncPluginDescriptorsPreservingIds(
                    state,
                    pluginList,
                    collectHotReloadPluginIds(queuedMeta)
                );
            } else {
                syncPluginDescriptors(state, pluginList);
            }
            const nextMode =
                queuedReconcile?.mode === "reconcile" || mode === "reconcile"
                    ? "reconcile"
                    : "load";
            queuedReconcile = {
                mode: nextMode,
                plugins: pluginList,
                prefetchCoreModules:
                    nextMode === "load" &&
                    Boolean(queuedReconcile?.prefetchCoreModules || prefetchCoreModules),
                skipDefaultWindow,
            };
            return activeReconcilePromise;
        }
        if (mode === "load") {
            syncPluginDescriptors(state, pluginList);
        }

        const runLoop = async () => {
            /** @type {{ mode: "load" | "reconcile", plugins: Array<PluginDescriptor>, prefetchCoreModules: boolean, skipDefaultWindow: boolean } | null} */
            let current = { mode, plugins: pluginList, prefetchCoreModules, skipDefaultWindow };
            while (current !== null && !runtimeState.disposed) {
                queuedReconcile = null;
                if (current.mode === "reconcile") {
                    await executeReconcilePass(current.plugins, {
                        skipDefaultWindow: current.skipDefaultWindow,
                    });
                } else {
                    await loadUiPluginsInternal(
                        current.plugins,
                        {
                            prefetchCoreModules: current.prefetchCoreModules,
                            skipDefaultWindow: current.skipDefaultWindow,
                        },
                        false
                    );
                }
                current = queuedReconcile;
            }
        };

        activeReconcilePromise = runLoop().finally(() => {
            activeReconcilePromise = null;
            queuedReconcile = null;
        });
        return activeReconcilePromise;
    };

    const loadUiPlugins = (plugins, loadOptions = {}) =>
        enqueuePluginPass("load", plugins, loadOptions);

    const reconcileUiPlugins = (plugins, reconcileOptions = {}) =>
        enqueuePluginPass("reconcile", plugins, reconcileOptions);

    const trimAllPluginRuntimes = () => {
        trimAllThumbnailBindings();
        trimLazyPluginRuntimes();
        for (const handle of state.loadedPlugins.values()) {
            if (typeof handle.trimMemory === "function") {
                try {
                    handle.trimMemory();
                } catch {
                    // Isolate plugin memory trim failures during idle cleanup.
                }
            }
        }
    };

    const getSandboxDiagnosticsSnapshot = async () => {
        /** @type {Map<string, { activeFrames: number, mediaBlobUrls: number, moduleBlobUrls: number, thumbnailBlobUrls: number, thumbnailPoolEntries: number }>} */
        const snapshotByPlugin = new Map();
        /** @type {Array<Promise<void>>} */
        const probes = [];
        for (const [pluginId, handle] of state.loadedPlugins.entries()) {
            if (typeof handle?.getSandboxDiagnostics !== "function") {
                continue;
            }
            const diagnostics = handle.getSandboxDiagnostics();
            const activeFrames = Array.isArray(diagnostics?.activeFrames)
                ? diagnostics.activeFrames.length
                : 0;
            const probePromise = (
                typeof diagnostics?.probeBlobCounts === "function"
                    ? diagnostics.probeBlobCounts().catch(() => ({
                          mediaBlobUrls: 0,
                          moduleBlobUrls: 0,
                          thumbnailBlobUrls: 0,
                          thumbnailPoolEntries: 0,
                      }))
                    : Promise.resolve({
                          mediaBlobUrls: 0,
                          moduleBlobUrls: 0,
                          thumbnailBlobUrls: 0,
                          thumbnailPoolEntries: 0,
                      })
            ).then((counts) => {
                snapshotByPlugin.set(pluginId, {
                    activeFrames,
                    mediaBlobUrls: counts.mediaBlobUrls ?? 0,
                    moduleBlobUrls: counts.moduleBlobUrls ?? 0,
                    thumbnailBlobUrls: counts.thumbnailBlobUrls ?? 0,
                    thumbnailPoolEntries: counts.thumbnailPoolEntries ?? 0,
                });
            });
            probes.push(probePromise);
        }
        if (probes.length > 0) {
            await Promise.all(probes);
        }
        return snapshotByPlugin;
    };

    return {
        createShellApiForPlugin,
        getSandboxDiagnosticsSnapshot,
        loadUiPlugins,
        reconcileUiPlugins,
        trimLazyPluginRuntimes: trimAllPluginRuntimes,
        unloadAllPlugins,
        unloadExternalUiPlugins,
        unloadPluginById,
    };
}

/**
 * Appends a plugin stylesheet `<link>` to `document.head` when declared and resolvable.
 * @param {Document} documentObject DOM document root.
 * @param {StratomiconTransport | null} transport Active backend transport adapter.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {HTMLLinkElement | null}
 */
function attachPluginStylesheet(documentObject, transport, plugin) {
    if (
        typeof plugin.ui?.styles !== "string" ||
        plugin.ui.styles.length === 0 ||
        !documentObject.head
    ) {
        return null;
    }
    const rawStyleUrl = transport?.resolvePluginAssetUrl?.(plugin.id, plugin.ui.styles) ?? null;
    const styleUrl = appendPackageVersionQuery(rawStyleUrl, plugin.packageSha256);
    if (!styleUrl) {
        return null;
    }
    const link = documentObject.createElement("link");
    link.setAttribute("rel", "stylesheet");
    link.setAttribute("href", styleUrl);
    link.setAttribute("data-plugin-style", plugin.id);
    documentObject.head.appendChild(link);
    return link;
}

/**
 * Returns a deep-cloned, frozen snapshot of `plugin` preserving all descriptor fields while
 * preventing plugins from mutating host `state.pluginDescriptors`.
 * @param {PluginDescriptor} plugin Verified plugin descriptor DTO.
 * @returns {Readonly<PluginDescriptor>}
 */
function cloneFrozenPluginSnapshot(plugin) {
    return /** @type {Readonly<PluginDescriptor>} */ (deepCloneAndFreeze(plugin, 0));
}

/**
 * Closes plugin-owned overlays and context menus while isolating any teardown error.
 * @param {ShellOverlayController | undefined} overlayController Shell overlay controller.
 * @param {ContextMenuController | undefined} contextMenu Shell context menu controller.
 * @param {string} pluginId Owning plugin identifier.
 */
function closeOwnedTransientSurfaces(overlayController, contextMenu, pluginId) {
    try {
        overlayController?.closeForOwner?.(pluginId);
    } catch {
        // Isolate overlay cleanup errors so plugin unload completes cleanly.
    }
    try {
        contextMenu?.closeForOwner?.(pluginId);
    } catch {
        // Isolate context menu cleanup errors so plugin unload completes cleanly.
    }
}

/**
 * Indexes active UI plugins, active plugin IDs, package hashes, and serialized host permission keys.
 * @param {Document} documentObject DOM document root.
 * @param {Array<PluginDescriptor>} pluginList Latest plugin descriptor list.
 * @returns {{ activeAnyIds: Set<string>, activePackageShaById: Map<string, string | null>, activeUiIds: Set<string>, hostPermKeysById: Map<string, string>, packageShaById: Map<string, string | null> }}
 */
function collectActivePluginMetadata(documentObject, pluginList) {
    const activeUiIds = new Set();
    const activeAnyIds = new Set();
    const activePackageShaById = new Map();
    const hostPermKeysById = new Map();
    const packageShaById = new Map();
    for (const plugin of pluginList) {
        if (shouldActivatePluginUi(plugin)) {
            activeUiIds.add(plugin.id);
            packageShaById.set(plugin.id, plugin.packageSha256 ?? null);
        }
        if (isPluginActive(plugin)) {
            activeAnyIds.add(plugin.id);
            activePackageShaById.set(plugin.id, plugin.packageSha256 ?? null);
            hostPermKeysById.set(plugin.id, serializePluginHostPermissionsKey(plugin));
        } else if (typeof plugin?.id === "string" && plugin.id.length > 0) {
            purgePluginStylesheets(documentObject, plugin.id);
        }
    }
    return {
        activeAnyIds,
        activePackageShaById,
        activeUiIds,
        hostPermKeysById,
        packageShaById,
    };
}

/**
 * Recursively clones and freezes bounded plain descriptor objects and arrays.
 * @param {unknown} value Candidate descriptor value.
 * @param {number} depth Current recursion depth.
 * @returns {unknown}
 */
function deepCloneAndFreeze(value, depth) {
    if (value === null || typeof value !== "object" || depth > MAX_SNAPSHOT_CLONE_DEPTH) {
        return value;
    }
    if (Array.isArray(value)) {
        return Object.freeze(value.map((item) => deepCloneAndFreeze(item, depth + 1)));
    }
    /** @type {Record<string, unknown>} */
    const copy = {};
    for (const [key, entryValue] of Object.entries(value)) {
        copy[key] = deepCloneAndFreeze(entryValue, depth + 1);
    }
    return Object.freeze(copy);
}

/**
 * Evaluates whether a mid-load UI plugin activation still matches the live host session, package
 * digest, active descriptor state, and approved host permission set.
 * @param {PluginSessionHostState} runtimeState Shared shell host state.
 * @param {PluginDescriptor} plugin Initial plugin descriptor captured before async import/activate.
 * @param {{ initialExternalGen: number, initialHostPermissionsKey: string, initialSessionGen: number }} captured Initial load invariants.
 * @returns {boolean}
 */
function isPluginLoadStillEligible(runtimeState, plugin, captured) {
    if (runtimeState.disposed) {
        return false;
    }
    if ((runtimeState.pluginSessionGeneration ?? 0) !== captured.initialSessionGen) {
        return false;
    }
    if (
        plugin.origin !== "core" &&
        (runtimeState.externalPluginSessionGeneration ?? 0) !== captured.initialExternalGen
    ) {
        return false;
    }
    const latest = runtimeState.pluginDescriptors.get(plugin.id);
    if (!latest || !shouldActivatePluginUi(latest)) {
        return false;
    }
    if ((latest.packageSha256 ?? null) !== (plugin.packageSha256 ?? null)) {
        return false;
    }
    return serializePluginHostPermissionsKey(latest) === captured.initialHostPermissionsKey;
}

/**
 * @typedef {Promise<{ error?: unknown, module?: unknown, ok: boolean }>} PrefetchedModuleOutcome
 */

/**
 * Dynamically imports and activates a single eligible UI plugin module under a scoped capability
 * context, aborting and re-reconciling cleanly if host permissions, package hash, or vault/host
 * lifecycle state change mid-load.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {(pluginDescriptor: PluginDescriptor, disposers: Set<(() => void) & { isRevocation?: boolean }>, signal?: AbortSignal | null) => Readonly<ShellPluginApi>} createShellApiForPlugin Shell API factory.
 * @param {Map<string, symbol>} loadingTokensByPluginId Per-plugin active load token registry.
 * @param {number} retryDepth Bounded mid-load re-reconcile recursion depth.
 * @param {boolean} [skipDefaultWindow] Whether to skip auto-opening a default window after retries.
 * @param {Map<string, PrefetchedModuleOutcome> | null} [prefetchedModules] Pass-scoped concurrent Core module prefetch map.
 * @returns {Promise<void>}
 */
async function loadSingleUiPlugin(
    context,
    plugin,
    createShellApiForPlugin,
    loadingTokensByPluginId,
    retryDepth,
    skipDefaultWindow = false,
    prefetchedModules = null
) {
    const {
        autoSaveDebounceMs,
        contextMenu,
        documentObject,
        ensureDefaultWindowOpen,
        globalObject,
        importPluginModule,
        notify,
        overlayController,
        sessionStateController,
        state,
        workspaceStore,
    } = context;
    const runtimeState = /** @type {PluginSessionHostState} */ (state);

    if (
        runtimeState.disposed ||
        state.loadedPlugins.has(plugin.id) ||
        state.loadingPlugins.has(plugin.id) ||
        !shouldActivatePluginUi(plugin)
    ) {
        return;
    }
    const isCore = plugin.origin === "core";
    const entryUrl = resolvePluginUiEntryUrl(state.transport, plugin);
    if (isCore ? !entryUrl : !entryUrl && !hasResolvableSlotEntryUrl(state.transport, plugin)) {
        return;
    }

    const captured = {
        initialExternalGen: runtimeState.externalPluginSessionGeneration ?? 0,
        initialHostPermissionsKey: serializePluginHostPermissionsKey(plugin),
        initialSessionGen: runtimeState.pluginSessionGeneration ?? 0,
    };
    const isStillEligible = () => isPluginLoadStillEligible(runtimeState, plugin, captured);
    if (!isStillEligible()) {
        return;
    }

    const loadToken = Symbol(`load:${plugin.id}`);
    state.loadingPlugins.add(plugin.id);
    loadingTokensByPluginId.set(plugin.id, loadToken);
    const perfSpan = startShellPerfSpan(state, "plugin", "shell.perf.plugin_load");
    /** @type {HTMLLinkElement | null} */
    let styleLink = null;
    /** @type {Set<(() => void) & { isRevocation?: boolean }>} */
    const registrationDisposers = new Set();
    const abortController = new AbortController();
    let staleTeardown = false;

    try {
        if (!isCore) {
            let stateRevoked = false;
            const revokeStateCapability = () => {
                stateRevoked = true;
            };
            /** @type {(() => void) & { isRevocation?: boolean }} */ (
                revokeStateCapability
            ).isRevocation = true;
            registrationDisposers.add(revokeStateCapability);
            const isContextAlive = () =>
                !stateRevoked && !abortController.signal.aborted && isStillEligible();
            const registerWindowType = createWindowTypeRegistrar(context, plugin);
            const activated = activateSandboxedExternalPlugin(
                context,
                plugin,
                createShellApiForPlugin,
                registrationDisposers,
                abortController,
                isContextAlive,
                registerWindowType
            );
            if (!isStillEligible()) {
                staleTeardown = true;
                teardownStalePluginActivation(
                    overlayController, contextMenu, plugin.id, abortController, activated.dispose,
                    registrationDisposers, null
                );
            } else {
                const activatedRecord = /** @type {{ dispose: () => void, getSandboxDiagnostics?: () => PluginSandboxDiagnostics, handles: Set<SandboxedIframeMountHandle>, trimMemory?: () => void }} */ (
                    activated
                );
                state.loadedPlugins.set(plugin.id, {
                    abortController,
                    dispose: activated.dispose,
                    getSandboxDiagnostics:
                        typeof activatedRecord?.getSandboxDiagnostics === "function"
                            ? activatedRecord.getSandboxDiagnostics
                            : null,
                    hostPermissionsKey: captured.initialHostPermissionsKey,
                    origin: plugin.origin ?? "external",
                    packageSha256: plugin.packageSha256 ?? null,
                    registrationDisposers,
                    styleLink: null,
                    trimMemory:
                        typeof activatedRecord?.trimMemory === "function"
                            ? activatedRecord.trimMemory
                            : null,
                });
                syncPluginRuntimeError(context, plugin.id, null);
            }
        } else if (entryUrl !== null) {
            styleLink = attachPluginStylesheet(documentObject, state.transport, plugin);
            const prefetchedOutcome =
                retryDepth === 0 && prefetchedModules?.has(entryUrl)
                    ? prefetchedModules.get(entryUrl)
                    : null;
            if (prefetchedOutcome) {
                prefetchedModules?.delete(entryUrl);
            }
            const rawLoadedModule = prefetchedOutcome
                ? await resolvePrefetchedModule(prefetchedOutcome)
                : await importPluginModule(entryUrl);
            const loadedModule = /** @type {{ activate?: (context: ShellPluginContext) => Promise<{ dispose?: (() => void) | { dispose: () => void } } | null | undefined> | { dispose?: (() => void) | { dispose: () => void } } | null | undefined } | null} */ (
                rawLoadedModule
            );
            if (!isStillEligible()) {
                staleTeardown = true;
                teardownStalePluginActivation(
                    overlayController, contextMenu, plugin.id, abortController, null,
                    registrationDisposers, styleLink
                );
            } else if (!loadedModule || typeof loadedModule.activate !== "function") {
                try {
                    abortController.abort();
                } catch {
                    // Continue invalid module cleanup even if an abort listener throws.
                }
                closeOwnedTransientSurfaces(overlayController, contextMenu, plugin.id);
                removeStylesheetLink(styleLink);
                syncPluginRuntimeError(
                    context,
                    plugin.id,
                    "UI plugin module does not export an activate(context) function."
                );
            } else {
                const getLivePluginDescriptor = () => state.pluginDescriptors.get(plugin.id) ?? null;
                const scopedTransport = createScopedPluginTransport(
                    state.transport,
                    plugin,
                    getLivePluginDescriptor
                );
                let stateRevoked = false;
                const revokeStateCapability = () => {
                    stateRevoked = true;
                };
                /** @type {(() => void) & { isRevocation?: boolean }} */ (
                    revokeStateCapability
                ).isRevocation = true;
                registrationDisposers.add(revokeStateCapability);
                const isContextAlive = () => !stateRevoked && !abortController.signal.aborted;
                const shellApi = createShellApiForPlugin(
                    plugin,
                    registrationDisposers,
                    abortController.signal
                );
                const pluginContext = Object.freeze({
                    autoSaveDebounceMs,
                    documentObject,
                    files: createScopedPluginFilesApi(scopedTransport, plugin, {
                        globalObject,
                        signal: abortController.signal,
                    }),
                    globalObject,
                    cache: createScopedPluginCacheApi(state.transport, plugin, {
                        getLiveDescriptor: getLivePluginDescriptor,
                        getVaultEpoch: () => state.activeVaultEpoch,
                    }),
                    importPluginModule,
                    log: createPluginLogApi(scopedTransport, plugin.id),
                    plugin: cloneFrozenPluginSnapshot(plugin),
                    previews: createScopedPluginPreviewsApi(
                        state.transport,
                        plugin,
                        getLivePluginDescriptor
                    ),
                    secrets: createScopedPluginSecretsApi(
                        state.transport,
                        plugin,
                        getLivePluginDescriptor
                    ),
                    settings: createScopedPluginSettingsApi(scopedTransport, plugin, {
                        getVaultEpoch: () => state.activeVaultEpoch,
                        onShellEvent: (eventName, handler) => shellApi.on(eventName, handler),
                        signal: abortController.signal,
                    }),
                    shell: shellApi,
                    signal: abortController.signal,
                    state: sessionStateController
                        ? sessionStateController.createPluginStateApi(
                              plugin,
                              registrationDisposers,
                              isContextAlive
                          )
                        : undefined,
                    systemFs: createScopedPluginSystemFsApi(
                        state.transport,
                        plugin,
                        () => state.pluginDescriptors.get(plugin.id) ?? null,
                        {
                            onJobProgress: (handler) => shellApi.on("system-fs:job-progress", handler),
                        }
                    ),
                    thumbnails: createScopedPluginThumbnailsApi(state.transport, plugin, {
                        globalObject,
                        signal: abortController.signal,
                    }),
                    transport: scopedTransport,
                    ui: STRATOMICON_UI,
                });
                const activated = await loadedModule.activate(pluginContext);
                if (!isStillEligible()) {
                    staleTeardown = true;
                    teardownStalePluginActivation(
                        overlayController, contextMenu, plugin.id, abortController,
                        activated?.dispose ?? null, registrationDisposers, styleLink
                    );
                } else {
                    const activatedRecord = /** @type {Record<string, any> | null | undefined} */ (
                        activated
                    );
                    state.loadedPlugins.set(plugin.id, {
                        abortController,
                        dispose: activatedRecord?.dispose ?? null,
                        hostPermissionsKey: captured.initialHostPermissionsKey,
                        origin: plugin.origin ?? "core",
                        packageSha256: plugin.packageSha256 ?? null,
                        registrationDisposers,
                        styleLink,
                        trimMemory:
                            typeof activatedRecord?.trimMemory === "function"
                                ? activatedRecord.trimMemory
                                : null,
                    });
                    syncPluginRuntimeError(context, plugin.id, null);
                }
            }
        }
    } catch (error) {
        teardownStalePluginActivation(
            overlayController, contextMenu, plugin.id, abortController, null,
            registrationDisposers, styleLink
        );
        const formattedError = formatShellError(error);
        syncPluginRuntimeError(context, plugin.id, formattedError);
        logShellDiagnostic(
            state,
            "error",
            "plugin",
            "plugin.ui.load_failed",
            { pluginId: plugin.id },
            formattedError
        );
        if (!runtimeState.disposed) {
            notify(`Failed to load UI plugin ${plugin.id}: ${formattedError}`, "error");
        }
    } finally {
        perfSpan.end(() => ({
            loaded: state.loadedPlugins.has(plugin.id),
            origin: plugin.origin ?? "unknown",
            plugin_id: plugin.id,
            stale: staleTeardown,
        }));
        if (loadingTokensByPluginId.get(plugin.id) === loadToken) {
            loadingTokensByPluginId.delete(plugin.id);
            state.loadingPlugins.delete(plugin.id);
        }
    }

    if (!staleTeardown || runtimeState.disposed) {
        return;
    }
    const latest = state.pluginDescriptors.get(plugin.id);
    if (
        latest &&
        shouldActivatePluginUi(latest) &&
        !state.loadedPlugins.has(plugin.id) &&
        !state.loadingPlugins.has(plugin.id) &&
        retryDepth < MAX_MID_LOAD_RECONCILE_RETRIES
    ) {
        await loadSingleUiPlugin(
            context,
            latest,
            createShellApiForPlugin,
            loadingTokensByPluginId,
            retryDepth + 1,
            skipDefaultWindow
        );
    }
    if (
        !runtimeState.disposed &&
        retryDepth === 0 &&
        !skipDefaultWindow &&
        state.vaultSnapshot !== null &&
        workspaceStore.getAllWindows().length === 0
    ) {
        ensureDefaultWindowOpen();
    }
}

/**
 * Starts ES-module imports concurrently for all eligible Core UI plugins in the current load pass
 * so WebKit resolves module graphs in parallel while `activate()` runs in topological order.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {Array<PluginDescriptor>} candidates Topologically sorted plugin descriptors.
 * @returns {Map<string, PrefetchedModuleOutcome>}
 */
function prefetchEligibleCorePluginModules(context, candidates) {
    const { importPluginModule, state } = context;
    /** @type {Map<string, PrefetchedModuleOutcome>} */
    const prefetched = new Map();
    if (typeof importPluginModule !== "function") {
        return prefetched;
    }
    for (const plugin of candidates) {
        const latest = state.pluginDescriptors.get(plugin.id);
        if (
            !latest ||
            latest.origin !== "core" ||
            state.loadedPlugins.has(latest.id) ||
            state.loadingPlugins.has(latest.id) ||
            !shouldActivatePluginUi(latest)
        ) {
            continue;
        }
        const entryUrl = resolvePluginUiEntryUrl(state.transport, latest);
        if (!entryUrl || prefetched.has(entryUrl)) {
            continue;
        }
        const outcomePromise = Promise.resolve()
            .then(() => importPluginModule(entryUrl))
            .then(
                (loadedModule) => ({ module: loadedModule, ok: true }),
                (error) => ({ error, ok: false })
            );
        prefetched.set(entryUrl, outcomePromise);
    }
    return prefetched;
}

/**
 * Detaches a plugin `<link>` element from its parent node when mounted.
 * @param {HTMLLinkElement | null | undefined} styleLink Plugin stylesheet link element.
 */
function removeStylesheetLink(styleLink) {
    if (styleLink && styleLink.parentNode) {
        styleLink.parentNode.removeChild(styleLink);
    }
}

/**
 * Returns true when at least one declared `uiSlots` entry declares a resolvable `entry` module path.
 * @param {StratomiconTransport | null | undefined} transport Active backend transport adapter.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {boolean}
 */
function hasResolvableSlotEntryUrl(transport, plugin) {
    if (
        !Array.isArray(plugin?.uiSlots) ||
        typeof transport?.resolvePluginAssetUrl !== "function"
    ) {
        return false;
    }
    for (const slot of plugin.uiSlots) {
        if (typeof slot?.entry === "string" && slot.entry.trim().length > 0) {
            const rawUrl = transport.resolvePluginAssetUrl(plugin.id, slot.entry.trim());
            if (appendPackageVersionQuery(rawUrl, plugin.packageSha256) !== null) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Resolves a plugin's cache-busted UI ES-module entry URL when declared and addressable.
 * @param {StratomiconTransport | null | undefined} transport Active backend transport adapter.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {string | null}
 */
function resolvePluginUiEntryUrl(transport, plugin) {
    const uiEntry = plugin.ui?.entry;
    const rawEntryUrl =
        typeof uiEntry === "string" &&
        uiEntry.trim().length > 0 &&
        typeof transport?.resolvePluginAssetUrl === "function"
            ? transport.resolvePluginAssetUrl(plugin.id, uiEntry.trim())
            : null;
    return appendPackageVersionQuery(rawEntryUrl, plugin.packageSha256);
}

/**
 * Returns true when an active plugin declares either a top-level `ui.entry` eligible for startup
 * activation or at least one `uiSlots` entry declaring a per-slot `entry` module path.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @returns {boolean}
 */
function shouldActivatePluginUi(plugin) {
    if (!isPluginActive(plugin)) {
        return false;
    }
    if (shouldActivateUiPlugin(plugin)) {
        return true;
    }
    return (
        Array.isArray(plugin.uiSlots) &&
        plugin.uiSlots.some(
            (slot) => typeof slot?.entry === "string" && slot.entry.trim().length > 0
        )
    );
}

/**
 * Unwraps a captured prefetch promise outcome, re-throwing the original import error on failure.
 * @param {PrefetchedModuleOutcome} outcomePromise Captured prefetch promise.
 * @returns {Promise<unknown>}
 */
async function resolvePrefetchedModule(outcomePromise) {
    const result = await outcomePromise;
    if (!result.ok) {
        throw result.error;
    }
    return result.module;
}

/**
 * Invokes capability revocations first and then every host-tracked registration disposer in
 * reverse order, isolating individual failures.
 * @param {Set<(() => void) & { isRevocation?: boolean }> | undefined} registrationDisposers Tracked disposer bucket.
 */
function runAllTrackedDisposers(registrationDisposers) {
    if (!registrationDisposers || registrationDisposers.size === 0) {
        return;
    }
    const snapshot = [...registrationDisposers];
    for (const disposer of snapshot) {
        if (disposer.isRevocation) {
            try {
                disposer();
            } catch {
                // Continue detaching remaining host registrations cleanly.
            }
        }
    }
    for (const disposer of snapshot.reverse()) {
        if (disposer.isRevocation) {
            continue;
        }
        try {
            disposer();
        } catch {
            // Continue detaching remaining host registrations cleanly.
        }
    }
    registrationDisposers.clear();
}

/**
 * Refreshes the verified descriptor map stored on shell host state from the latest plugin list.
 * @param {ShellHostState} state Shared shell host state.
 * @param {Array<PluginDescriptor> | null | undefined} plugins Latest plugin descriptor list.
 */
function syncPluginDescriptors(state, plugins) {
    if (!Array.isArray(plugins)) {
        return;
    }
    state.pluginDescriptors.clear();
    for (const descriptor of plugins) {
        if (descriptor && typeof descriptor.id === "string" && descriptor.id.length > 0) {
            state.pluginDescriptors.set(descriptor.id, descriptor);
        }
    }
}

/**
 * Updates `state.pluginDescriptors` from `plugins` while retaining the existing live descriptor
 * for `preservedIds` during a pre-unload hot-reload state flush.
 * @param {ShellHostState} state Shared shell host state.
 * @param {Array<PluginDescriptor>} plugins Next plugin descriptor list.
 * @param {Set<string>} preservedIds Hot-reloading plugin IDs whose outgoing descriptors remain active during flush.
 */
function syncPluginDescriptorsPreservingIds(state, plugins, preservedIds) {
    if (!Array.isArray(plugins)) {
        return;
    }
    /** @type {Map<string, PluginDescriptor>} */
    const preserved = new Map();
    for (const pluginId of preservedIds) {
        const existing = state.pluginDescriptors.get(pluginId);
        if (existing) {
            preserved.set(pluginId, existing);
        }
    }
    state.pluginDescriptors.clear();
    for (const descriptor of plugins) {
        if (!descriptor || typeof descriptor.id !== "string" || descriptor.id.length === 0) {
            continue;
        }
        state.pluginDescriptors.set(
            descriptor.id,
            preserved.get(descriptor.id) ?? descriptor
        );
    }
}

function syncPluginRuntimeError(context, pluginId, errorMessage) {
    const errors = context.state?.pluginRuntimeErrors;
    if (!(errors instanceof Map) || typeof pluginId !== "string" || pluginId.length === 0) {
        return;
    }
    const cleaned = typeof errorMessage === "string" ? errorMessage.trim() : "";
    if (cleaned.length === 0) {
        if (!errors.has(pluginId)) {
            return;
        }
        errors.delete(pluginId);
    } else {
        if (errors.get(pluginId) === cleaned) {
            return;
        }
        errors.set(pluginId, cleaned);
    }
    context.settingsController?.setPluginRuntimeErrors?.(errors);
}

/**
 * Tears down an aborted, failed, or superseded mid-load plugin activation cleanly, closing any
 * overlays or context menus opened by the plugin during activation before disposing registrations
 * and stylesheets.
 * @param {ShellOverlayController | undefined} overlayController Shell overlay controller.
 * @param {ContextMenuController | undefined} contextMenu Shell context menu controller.
 * @param {string} pluginId Plugin identifier being torn down.
 * @param {AbortController} abortController Per-activation abort controller.
 * @param {unknown} disposeHandle Optional dispose handle returned by `activate()`.
 * @param {Set<(() => void) & { isRevocation?: boolean }>} registrationDisposers Host-tracked disposers.
 * @param {HTMLLinkElement | null} styleLink Mounted stylesheet link element.
 */
function teardownStalePluginActivation(
    overlayController,
    contextMenu,
    pluginId,
    abortController,
    disposeHandle,
    registrationDisposers,
    styleLink
) {
    try {
        closeOwnedTransientSurfaces(overlayController, contextMenu, pluginId);
        try {
            abortController.abort();
        } catch {
            // Continue mid-load teardown even if an abort listener throws.
        }
        try {
            runCleanup(disposeHandle);
        } catch {
            // Ensure host-tracked disposers still run on stale mid-load deactivation.
        }
    } finally {
        runAllTrackedDisposers(registrationDisposers);
        removeStylesheetLink(styleLink);
    }
}
