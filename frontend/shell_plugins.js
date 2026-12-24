// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * UI plugin lifecycle manager (loading, reconciling, mid-load revocation/teardown, and unloading).
 */

import {
    disposeAllLazyPluginRuntimes,
    disposeExternalLazyPluginRuntimes,
    disposeLazyPluginRuntime,
    disposeStaleLazyPluginRuntimes,
    trimLazyPluginRuntimes,
} from "./lazy_plugin_runtime.js";
import { activateSandboxedExternalPlugin } from "./plugin_iframe_host.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginFilesApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "./plugin_sandbox.js";
import { purgePluginStylesheets } from "./plugin_style_registry.js";
import { createShellDeclarativeViewsManager } from "./shell_declarative_views.js";
import {
    appendPackageVersionQuery,
    createPluginLogApi,
    formatShellError,
    isPluginActive,
    removeOrphanPluginStylesheets,
    runCleanup,
    shouldActivateUiPlugin,
    sortPluginsForLoad,
} from "./shell_dom.js";
import { createShellApiForPlugin as buildShellApiForPlugin } from "./shell_plugin_api.js";
import { STRATOMICON_UI } from "./stratomicon-ui/index.js";

const MAX_MID_LOAD_RECONCILE_RETRIES = 4;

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
        documentObject,
        ensureDefaultWindowOpen,
        overlayController,
        reconcileShellView,
        renderRibbon,
        renderTopBar,
        state,
        workspaceStore,
    } = context;
    const runtimeState = /** @type {PluginSessionHostState} */ (state);
    const declarativeViews = createShellDeclarativeViewsManager(context);

    const createShellApiForPlugin = (plugin, registrationDisposers = new Set(), signal = null) =>
        buildShellApiForPlugin(context, plugin, registrationDisposers, signal);

    const refreshSurfacesAfterUnload = () => {
        if (state.vaultSnapshot !== null && workspaceStore.getAllWindows().length === 0) {
            ensureDefaultWindowOpen();
        }
        reconcileShellView();
        renderRibbon();
        renderTopBar();
    };

    const unloadPluginById = (pluginId) => {
        const handle = state.loadedPlugins.get(pluginId);
        const disposedLazy = disposeLazyPluginRuntime(pluginId);
        const disposedDeclarative = declarativeViews.unloadPluginById(pluginId);
        purgePluginStylesheets(documentObject, pluginId);
        if (!handle) {
            const removedWindows = workspaceStore.unloadPluginWindows(pluginId) > 0;
            return disposedLazy || disposedDeclarative || removedWindows;
        }
        state.loadedPlugins.delete(pluginId);
        overlayController?.closeForOwner(pluginId);
        try {
            handle.abortController?.abort();
        } catch {
            // Continue plugin disposal even if an abort listener throws.
        }
        try {
            runCleanup(handle.dispose);
        } catch {
            // Always run host-tracked teardown even when plugin dispose() throws.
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
        for (const [pluginId, descriptor] of [...state.pluginDescriptors.entries()]) {
            if (descriptor?.origin !== "core") {
                state.pluginDescriptors.delete(pluginId);
            }
        }
        let removedAny = declarativeViews.unloadExternal();
        for (const [pluginId, handle] of [...state.loadedPlugins.entries()]) {
            if (handle.origin !== "core") {
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        const disposedLazyIds = disposeExternalLazyPluginRuntimes();
        for (const pluginId of disposedLazyIds) {
            purgePluginStylesheets(documentObject, pluginId);
        }
        if (removedAny) {
            refreshSurfacesAfterUnload();
        }
    };

    const unloadAllPlugins = () => {
        runtimeState.pluginSessionGeneration = (runtimeState.pluginSessionGeneration ?? 0) + 1;
        runtimeState.externalPluginSessionGeneration =
            (runtimeState.externalPluginSessionGeneration ?? 0) + 1;
        declarativeViews.unloadAll();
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
        state.pluginDescriptors.clear();
        refreshSurfacesAfterUnload();
    };

    const loadUiPlugins = async (plugins, loadOptions = {}) => {
        if (runtimeState.disposed) {
            return;
        }
        syncPluginDescriptors(state, plugins);
        declarativeViews.reconcile(plugins);
        const candidates = sortPluginsForLoad(plugins);
        for (const plugin of candidates) {
            if (runtimeState.disposed) {
                return;
            }
            await loadSingleUiPlugin(context, plugin, createShellApiForPlugin, 0);
        }
        if (!runtimeState.disposed) {
            if (
                !loadOptions.skipDefaultWindow &&
                state.vaultSnapshot !== null &&
                workspaceStore.getAllWindows().length === 0
            ) {
                ensureDefaultWindowOpen();
            }
            reconcileShellView();
        }
    };

    const reconcileUiPlugins = async (plugins, reconcileOptions = {}) => {
        if (runtimeState.disposed) {
            return;
        }
        const pluginList = Array.isArray(plugins) ? plugins : [];
        syncPluginDescriptors(state, pluginList);
        const {
            activeAnyIds,
            activePackageShaById,
            activeUiIds,
            hostPermKeysById,
            packageShaById,
        } = collectActivePluginMetadata(documentObject, pluginList);

        let removedAny = declarativeViews.unloadExternal();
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
                removedAny = unloadPluginById(pluginId) || removedAny;
            }
        }
        const disposedLazyIds = disposeStaleLazyPluginRuntimes(activePackageShaById);
        for (const pluginId of disposedLazyIds) {
            purgePluginStylesheets(documentObject, pluginId);
        }
        removeOrphanPluginStylesheets(documentObject, activeAnyIds);
        await loadUiPlugins(pluginList, reconcileOptions);
        if (removedAny && !runtimeState.disposed) {
            if (!reconcileOptions.skipDefaultWindow) {
                refreshSurfacesAfterUnload();
            } else {
                reconcileShellView();
                renderRibbon();
                renderTopBar();
            }
        }
    };

    return {
        createShellApiForPlugin,
        loadUiPlugins,
        reconcileUiPlugins,
        trimLazyPluginRuntimes,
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
    if (typeof plugin.ui?.styles !== "string" || !documentObject.head) {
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
        if (shouldActivateUiPlugin(plugin)) {
            activeUiIds.add(plugin.id);
            hostPermKeysById.set(plugin.id, serializeHostPermissionsKey(plugin));
            packageShaById.set(plugin.id, plugin.packageSha256 ?? null);
        }
        if (isPluginActive(plugin)) {
            activeAnyIds.add(plugin.id);
            activePackageShaById.set(plugin.id, plugin.packageSha256 ?? null);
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
    if (!latest || !shouldActivateUiPlugin(latest)) {
        return false;
    }
    if ((latest.packageSha256 ?? null) !== (plugin.packageSha256 ?? null)) {
        return false;
    }
    return serializeHostPermissionsKey(latest) === captured.initialHostPermissionsKey;
}

/**
 * Dynamically imports and activates a single eligible UI plugin module under a scoped capability
 * context, aborting and re-reconciling cleanly if host permissions, package hash, or vault/host
 * lifecycle state change mid-load.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {(pluginDescriptor: PluginDescriptor, disposers: Set<(() => void) & { isRevocation?: boolean }>, signal?: AbortSignal | null) => Readonly<ShellPluginApi>} createShellApiForPlugin Shell API factory.
 * @param {number} retryDepth Bounded mid-load re-reconcile recursion depth.
 * @returns {Promise<void>}
 */
async function loadSingleUiPlugin(context, plugin, createShellApiForPlugin, retryDepth) {
    const {
        autoSaveDebounceMs,
        documentObject,
        ensureDefaultWindowOpen,
        globalObject,
        importPluginModule,
        notify,
        overlayController,
        reconcileShellView,
        sessionStateController,
        state,
        workspaceStore,
    } = context;
    const runtimeState = /** @type {PluginSessionHostState} */ (state);

    if (
        runtimeState.disposed ||
        state.loadedPlugins.has(plugin.id) ||
        state.loadingPlugins.has(plugin.id) ||
        !shouldActivateUiPlugin(plugin)
    ) {
        return;
    }
    const rawEntryUrl =
        typeof state.transport?.resolvePluginAssetUrl === "function"
            ? state.transport.resolvePluginAssetUrl(plugin.id, plugin.ui.entry)
            : null;
    const entryUrl = appendPackageVersionQuery(rawEntryUrl, plugin.packageSha256);
    if (!entryUrl) {
        return;
    }

    state.loadingPlugins.add(plugin.id);
    const isCore = plugin.origin === "core";
    /** @type {HTMLLinkElement | null} */
    let styleLink = null;
    /** @type {Set<(() => void) & { isRevocation?: boolean }>} */
    const registrationDisposers = new Set();
    const abortController = new AbortController();
    const captured = {
        initialExternalGen: runtimeState.externalPluginSessionGeneration ?? 0,
        initialHostPermissionsKey: serializeHostPermissionsKey(plugin),
        initialSessionGen: runtimeState.pluginSessionGeneration ?? 0,
    };
    const isStillEligible = () => isPluginLoadStillEligible(runtimeState, plugin, captured);
    let staleTeardown = false;

    try {
        if (!isCore) {
            const isContextAlive = () => !abortController.signal.aborted && isStillEligible();
            const activated = activateSandboxedExternalPlugin(
                context,
                plugin,
                createShellApiForPlugin,
                registrationDisposers,
                abortController,
                isContextAlive
            );
            if (!isStillEligible()) {
                staleTeardown = true;
                teardownStalePluginActivation(
                    overlayController,
                    plugin.id,
                    abortController,
                    activated.dispose,
                    registrationDisposers,
                    null
                );
            } else {
                state.loadedPlugins.set(plugin.id, {
                    abortController,
                    dispose: activated.dispose,
                    hostPermissionsKey: captured.initialHostPermissionsKey,
                    origin: plugin.origin ?? "external",
                    packageSha256: plugin.packageSha256 ?? null,
                    registrationDisposers,
                    styleLink: null,
                });
            }
        } else {
            styleLink = attachPluginStylesheet(documentObject, state.transport, plugin);
            const loadedModule = /** @type {{ activate?: (context: ShellPluginContext) => Promise<{ dispose?: (() => void) | { dispose: () => void } } | null | undefined> | { dispose?: (() => void) | { dispose: () => void } } | null | undefined } | null} */ (
                await importPluginModule(entryUrl)
            );
            if (!isStillEligible()) {
                staleTeardown = true;
                teardownStalePluginActivation(
                    overlayController,
                    plugin.id,
                    abortController,
                    null,
                    registrationDisposers,
                    styleLink
                );
            } else if (!loadedModule || typeof loadedModule.activate !== "function") {
                abortController.abort();
                overlayController?.closeForOwner(plugin.id);
                removeStylesheetLink(styleLink);
            } else {
                const scopedTransport = createScopedPluginTransport(state.transport, plugin);
                let stateRevoked = false;
                const revokeStateCapability = () => {
                    stateRevoked = true;
                };
                /** @type {(() => void) & { isRevocation?: boolean }} */ (
                    revokeStateCapability
                ).isRevocation = true;
                registrationDisposers.add(revokeStateCapability);
                const isContextAlive = () => !stateRevoked && !abortController.signal.aborted;
                const pluginContext = Object.freeze({
                    autoSaveDebounceMs,
                    config: createScopedPluginConfigApi(scopedTransport, plugin),
                    documentObject,
                    files: createScopedPluginFilesApi(scopedTransport, plugin),
                    globalObject,
                    importPluginModule,
                    log: createPluginLogApi(scopedTransport, plugin.id),
                    plugin,
                    shell: createShellApiForPlugin(
                        plugin,
                        registrationDisposers,
                        abortController.signal
                    ),
                    signal: abortController.signal,
                    state: sessionStateController
                        ? sessionStateController.createPluginStateApi(
                              plugin,
                              registrationDisposers,
                              isContextAlive
                          )
                        : undefined,
                    systemFs: createScopedPluginSystemFsApi(state.transport, plugin),
                    transport: scopedTransport,
                    ui: STRATOMICON_UI,
                });
                const activated = await loadedModule.activate(pluginContext);
                if (!isStillEligible()) {
                    staleTeardown = true;
                    teardownStalePluginActivation(
                        overlayController,
                        plugin.id,
                        abortController,
                        activated?.dispose ?? null,
                        registrationDisposers,
                        styleLink
                    );
                } else {
                    state.loadedPlugins.set(plugin.id, {
                        abortController,
                        dispose: activated?.dispose ?? null,
                        hostPermissionsKey: captured.initialHostPermissionsKey,
                        origin: plugin.origin ?? "core",
                        packageSha256: plugin.packageSha256 ?? null,
                        registrationDisposers,
                        styleLink,
                    });
                }
            }
        }
    } catch (error) {
        teardownStalePluginActivation(
            overlayController,
            plugin.id,
            abortController,
            null,
            registrationDisposers,
            styleLink
        );
        if (!runtimeState.disposed) {
            notify(`Failed to load UI plugin ${plugin.id}: ${formatShellError(error)}`, "error");
        }
    } finally {
        state.loadingPlugins.delete(plugin.id);
    }

    if (!staleTeardown || runtimeState.disposed) {
        return;
    }
    const latest = state.pluginDescriptors.get(plugin.id);
    if (
        latest &&
        shouldActivateUiPlugin(latest) &&
        !state.loadedPlugins.has(plugin.id) &&
        !state.loadingPlugins.has(plugin.id) &&
        retryDepth < MAX_MID_LOAD_RECONCILE_RETRIES
    ) {
        await loadSingleUiPlugin(context, latest, createShellApiForPlugin, retryDepth + 1);
    }
    if (!runtimeState.disposed) {
        if (state.vaultSnapshot !== null && workspaceStore.getAllWindows().length === 0) {
            ensureDefaultWindowOpen();
        }
        reconcileShellView();
    }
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
 * Computes a deterministic key representing a plugin's currently approved host permissions.
 * @param {PluginDescriptor | null | undefined} plugin Plugin descriptor DTO.
 * @returns {string}
 */
function serializeHostPermissionsKey(plugin) {
    const list = Array.isArray(plugin?.approvedHostPermissions)
        ? [...plugin.approvedHostPermissions].sort()
        : [];
    return list.join(",");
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
 * Tears down an aborted, failed, or superseded mid-load plugin activation cleanly, closing any
 * overlays opened by the plugin during activation before disposing registrations and stylesheets.
 * @param {ShellOverlayController | undefined} overlayController Shell overlay controller.
 * @param {string} pluginId Plugin identifier being torn down.
 * @param {AbortController} abortController Per-activation abort controller.
 * @param {unknown} disposeHandle Optional dispose handle returned by `activate()`.
 * @param {Set<(() => void) & { isRevocation?: boolean }>} registrationDisposers Host-tracked disposers.
 * @param {HTMLLinkElement | null} styleLink Mounted stylesheet link element.
 */
function teardownStalePluginActivation(
    overlayController,
    pluginId,
    abortController,
    disposeHandle,
    registrationDisposers,
    styleLink
) {
    overlayController?.closeForOwner(pluginId);
    try {
        abortController.abort();
    } catch {
        // Continue mid-load teardown even if an abort listener throws.
    }
    try {
        runCleanup(disposeHandle);
    } catch {
        // Ensure host-tracked disposers still run on stale mid-load deactivation.
    } finally {
        runAllTrackedDisposers(registrationDisposers);
        removeStylesheetLink(styleLink);
    }
}
