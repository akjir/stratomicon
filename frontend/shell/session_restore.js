// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Fault-isolated Tile Shell layout and plugin provider restoration and reset routines
 * for the App Shell workspace session state coordinator (`version: 2`).
 */

import {
    cloneJsonValue,
    cloneNullPrototypePluginMap,
    collectLiveWindowIdsForPlugin,
    createNullPrototypePluginMap,
    formatSessionStateError,
    isPlainRecord,
    isPluginLoadedAndActive,
    isUnsafeObjectKey,
    isValidWorkspaceStateEntry,
    loadWorkspaceSnapshotFromTransport,
    packPluginStateEntry,
    persistSinglePluginSlice,
    SHELL_WORKSPACE_STATE_VERSION,
    unpackPluginStateEntry,
} from "./session_persistence.js";

/**
 * @typedef {{
 *   activatingVaultEpoch: number,
 *   activatingVaultToken: number,
 *   activationTokenCounter: number,
 *   cachedSnapshot: WorkspaceStateSnapshot | null,
 *   cachedVaultEpoch: number,
 *   debounceTimer: ReturnType<typeof setTimeout> | null,
 *   dirtyPlugins: Set<string>,
 *   dirtyShell: boolean,
 *   dirtyWindowKeys: Map<string, Set<string>>,
 *   disposed: boolean,
 *   enabled: boolean,
 *   flushGeneration: number,
 *   inFlightFlush: Promise<boolean> | null,
 *   inFlightManualPayloads: Map<string, WorkspaceStatePayload>,
 *   inFlightWindowPayloads: Map<string, Map<string, WorkspaceStatePayload | null>>,
 *   pendingManualPayloads: Map<string, WorkspaceStatePayload>,
 *   pendingWindowPayloads: Map<string, Map<string, WorkspaceStatePayload | null>>,
 *   preparingVaultToken: number,
 *   providers: Map<string, any>,
 *   prunedWindowKeys: Set<string>,
 *   queuedFlush: Promise<boolean> | null,
 *   restoreDepth: number,
 *   windowProviders: Map<string, Map<string, any>>,
 *   writeQueueTail: Promise<void> | null,
 * }} SessionRuntimeState
 */

/**
 * @typedef {{
 *   clearDebounceTimer: () => void,
 *   emit?: (eventName: string, payload?: unknown) => void,
 *   enqueueSerializedWrite: <T>(operation: () => Promise<T> | T) => Promise<T>,
 *   ensureDefaultWindowOpen: () => void,
 *   logPluginWarning: (pluginId: string, eventName: string, fields: Record<string, unknown>) => void,
 *   logUiWarning: (eventName: string, fields: Record<string, unknown>) => void,
 *   reconcileShellView?: () => void,
 *   settingsController: ShellSettingsController,
 *   state: ShellHostState,
 *   workspaceStore: TileWorkspaceStore,
 * }} SessionRestoreDeps
 */

const LEGACY_PLUGIN_STATE_SOURCES = Object.freeze(
    new Map([
        ["app-docs", "app-base"],
        ["app-pdf", "pdf"],
    ])
);
const LEGACY_WINDOW_PLUGIN_ALIASES = Object.freeze(
    new Map([
        ["app-base", "app-docs"],
        ["pdf", "app-pdf"],
    ])
);
const LEGACY_WINDOW_TYPE_ALIASES = Object.freeze(
    new Map([["app-base:nom-workspace", "app-docs:documents"]])
);

/**
 * Rewrites renamed legacy plugin and window type IDs inside a persisted flat `version: 2` shell layout.
 * @param {Record<string, any>} rawShellData Persisted flat shell layout record.
 * @returns {Record<string, any>}
 */
function migrateLegacyShellLayoutAliases(rawShellData) {
    if (!isPlainRecord(rawShellData)) {
        return rawShellData;
    }
    let changed = false;
    let migratedWindows = rawShellData.windows;
    if (Array.isArray(rawShellData.windows)) {
        migratedWindows = rawShellData.windows.map((entry) => {
            if (!isPlainRecord(entry)) {
                return entry;
            }
            const nextTypeId =
                typeof entry.typeId === "string"
                    ? (LEGACY_WINDOW_TYPE_ALIASES.get(entry.typeId) ?? entry.typeId)
                    : entry.typeId;
            const nextPluginId =
                typeof entry.pluginId === "string"
                    ? (LEGACY_WINDOW_PLUGIN_ALIASES.get(entry.pluginId) ?? entry.pluginId)
                    : entry.pluginId;
            if (nextTypeId === entry.typeId && nextPluginId === entry.pluginId) {
                return entry;
            }
            changed = true;
            return {
                ...entry,
                pluginId: nextPluginId,
                typeId: nextTypeId,
            };
        });
    }
    let migratedDrawerByType = rawShellData.lastDrawerOpenStateByType;
    let drawerMapChanged = false;
    if (isPlainRecord(rawShellData.lastDrawerOpenStateByType)) {
        const nextDrawerByType = Object.create(null);
        for (const [typeId, value] of Object.entries(rawShellData.lastDrawerOpenStateByType)) {
            if (isUnsafeObjectKey(typeId)) {
                drawerMapChanged = true;
                continue;
            }
            const canonicalTypeId = LEGACY_WINDOW_TYPE_ALIASES.get(typeId) ?? typeId;
            if (canonicalTypeId !== typeId) {
                drawerMapChanged = true;
                if (!Object.hasOwn(rawShellData.lastDrawerOpenStateByType, canonicalTypeId)) {
                    nextDrawerByType[canonicalTypeId] = value;
                }
            } else {
                nextDrawerByType[typeId] = value;
            }
        }
        if (drawerMapChanged) {
            migratedDrawerByType = nextDrawerByType;
            changed = true;
        }
    }
    if (!changed) {
        return rawShellData;
    }
    return drawerMapChanged
        ? {
              ...rawShellData,
              lastDrawerOpenStateByType: migratedDrawerByType,
              windows: migratedWindows,
          }
        : { ...rawShellData, windows: migratedWindows };
}

/**
 * Applies saved flat `version: 2` Tile Shell layout (workspaces, BSP trees, window records,
 * and drawer states) for the open vault, falling back cleanly to a default window when empty,
 * incompatible, or disabled.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 */
export function applyShellLayoutState(runtime, deps) {
    const { ensureDefaultWindowOpen, logUiWarning, state, workspaceStore } = deps;
    runtime.restoreDepth += 1;
    try {
        const entry = runtime.enabled ? (runtime.cachedSnapshot?.shell ?? null) : null;
        let restored = false;
        let savedWindowCount = 0;

        if (runtime.enabled && entry !== null) {
            if (
                isValidWorkspaceStateEntry(entry) &&
                entry.version === SHELL_WORKSPACE_STATE_VERSION &&
                isPlainRecord(entry.data)
            ) {
                const shellData = migrateLegacyShellLayoutAliases(entry.data);
                savedWindowCount = Array.isArray(shellData.windows) ? shellData.windows.length : 0;
                restored = workspaceStore.hydrateState(shellData, {
                    isWindowEligible: (_item, typeSpec) =>
                        isPluginLoadedAndActive(state, typeSpec.pluginId),
                    preserveHeaderVisibility: true,
                });
            } else {
                logUiWarning("shell.session_state.invalid_shell_state", {
                    version: String(entry?.version ?? ""),
                });
            }
        }

        if (!restored) {
            workspaceStore.resetToEmpty();
        }
        if (workspaceStore.getAllWindows().length === 0) {
            if (savedWindowCount > 0) {
                logUiWarning("shell.session_state.window_fallback", {
                    dropped_windows: savedWindowCount,
                });
            }
            ensureDefaultWindowOpen();
        }
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
}

/**
 * Returns true while a vault open/hydration activation token is in progress.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @returns {boolean}
 */
export function isActivatingVault(runtime) {
    return runtime.activatingVaultToken !== 0;
}

/**
 * Loads the active vault's workspace state snapshot and applies Tile Shell layout before `vault:opened`.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @returns {Promise<void>}
 */
export async function prepareSessionForOpenVault(runtime, deps) {
    const { clearDebounceTimer, logUiWarning, settingsController, state } = deps;
    clearDebounceTimer();
    runtime.dirtyShell = false;
    runtime.dirtyPlugins.clear();
    runtime.dirtyWindowKeys.clear();
    runtime.pendingManualPayloads.clear();
    runtime.inFlightManualPayloads.clear();
    runtime.pendingWindowPayloads.clear();
    runtime.inFlightWindowPayloads.clear();
    runtime.prunedWindowKeys.clear();
    runtime.flushGeneration += 1;

    runtime.activationTokenCounter += 1;
    const activationToken = runtime.activationTokenCounter;
    const targetEpoch = state.activeVaultEpoch;
    runtime.activatingVaultToken = activationToken;
    runtime.preparingVaultToken = activationToken;
    runtime.activatingVaultEpoch = targetEpoch;

    for (const provider of runtime.providers.values()) {
        provider.restoredVaultEpoch = -1;
        provider.lastRestoreSucceeded = false;
    }
    for (const providerMap of runtime.windowProviders.values()) {
        for (const provider of providerMap.values()) {
            provider.restoredVaultEpoch = -1;
            provider.lastRestoreSucceeded = false;
        }
    }

    const snapshot = await loadWorkspaceSnapshotFromTransport(
        state.transport,
        state.restoreWorkspaceState,
        targetEpoch,
        logUiWarning
    );
    if (
        runtime.disposed ||
        state.activeVaultEpoch !== targetEpoch ||
        runtime.activatingVaultToken !== activationToken
    ) {
        if (runtime.preparingVaultToken === activationToken) {
            runtime.preparingVaultToken = 0;
        }
        if (runtime.activatingVaultToken === activationToken) {
            runtime.activatingVaultToken = 0;
            runtime.activatingVaultEpoch = -1;
        }
        return;
    }
    runtime.enabled = Boolean(snapshot.enabled);
    state.restoreWorkspaceState = runtime.enabled;
    runtime.cachedSnapshot = snapshot;
    runtime.cachedVaultEpoch = targetEpoch;
    settingsController.setRestoreWorkspaceState?.(runtime.enabled, state.vaultSnapshot !== null);
    applyShellLayoutState(runtime, deps);
    if (runtime.preparingVaultToken === activationToken) {
        runtime.preparingVaultToken = 0;
    }
}

/**
 * Clears persisted workspace state for the active vault and resets Tile Shell & plugins cleanly.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @returns {Promise<boolean>}
 */
export async function resetSavedSessionState(runtime, deps) {
    const {
        clearDebounceTimer,
        enqueueSerializedWrite,
        ensureDefaultWindowOpen,
        state,
        workspaceStore,
    } = deps;
    if (runtime.disposed || state.vaultSnapshot === null) {
        return false;
    }
    const targetEpoch = state.activeVaultEpoch;
    clearDebounceTimer();
    runtime.dirtyShell = false;
    runtime.dirtyPlugins.clear();
    runtime.dirtyWindowKeys.clear();
    runtime.pendingManualPayloads.clear();
    runtime.inFlightManualPayloads.clear();
    runtime.pendingWindowPayloads.clear();
    runtime.inFlightWindowPayloads.clear();
    runtime.prunedWindowKeys.clear();
    runtime.flushGeneration += 1;

    const cleared = await enqueueSerializedWrite(async () => {
        if (
            runtime.disposed ||
            state.vaultSnapshot === null ||
            state.activeVaultEpoch !== targetEpoch
        ) {
            return false;
        }
        clearDebounceTimer();
        runtime.dirtyShell = false;
        runtime.dirtyPlugins.clear();
        runtime.dirtyWindowKeys.clear();
        runtime.pendingManualPayloads.clear();
        runtime.inFlightManualPayloads.clear();
        runtime.pendingWindowPayloads.clear();
        runtime.inFlightWindowPayloads.clear();
        runtime.prunedWindowKeys.clear();
        const result =
            typeof state.transport?.clearWorkspaceState === "function"
                ? Boolean((await state.transport.clearWorkspaceState())?.saved)
                : true;
        if (
            !result ||
            runtime.disposed ||
            state.vaultSnapshot === null ||
            state.activeVaultEpoch !== targetEpoch
        ) {
            return false;
        }
        if (runtime.cachedSnapshot !== null && runtime.cachedVaultEpoch === targetEpoch) {
            runtime.cachedSnapshot = {
                ...runtime.cachedSnapshot,
                plugins: createNullPrototypePluginMap(),
                shell: null,
            };
        }
        return true;
    });
    if (
        !cleared ||
        runtime.disposed ||
        state.vaultSnapshot === null ||
        state.activeVaultEpoch !== targetEpoch
    ) {
        return false;
    }

    runtime.restoreDepth += 1;
    try {
        workspaceStore.resetToEmpty();
        ensureDefaultWindowOpen();
        deps.emit?.("session-state:reset", { vaultEpoch: targetEpoch });
        for (const [pluginId, provider] of [...runtime.providers.entries()]) {
            if (provider.isAlive()) {
                await runProviderReset(pluginId, provider, deps.logPluginWarning);
            }
            if (
                runtime.disposed ||
                state.vaultSnapshot === null ||
                state.activeVaultEpoch !== targetEpoch
            ) {
                return false;
            }
        }
        for (const [pluginId, providerMap] of [...runtime.windowProviders.entries()]) {
            for (const provider of [...providerMap.values()]) {
                if (provider.isAlive()) {
                    await runProviderReset(pluginId, provider, deps.logPluginWarning);
                }
                if (
                    runtime.disposed ||
                    state.vaultSnapshot === null ||
                    state.activeVaultEpoch !== targetEpoch
                ) {
                    return false;
                }
            }
        }
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
    return true;
}

/**
 * Restores all registered plugin providers for the active vault after `vault:opened` completes.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @returns {Promise<void>}
 */
export async function restoreAllPendingSessionPlugins(runtime, deps) {
    const { ensureDefaultWindowOpen, reconcileShellView, state, workspaceStore } = deps;
    if (runtime.disposed || state.vaultSnapshot === null || runtime.preparingVaultToken !== 0) {
        return;
    }
    const targetEpoch = state.activeVaultEpoch;
    if (runtime.activatingVaultToken !== 0) {
        if (runtime.activatingVaultEpoch !== targetEpoch) {
            return;
        }
        runtime.activatingVaultToken = 0;
        runtime.activatingVaultEpoch = -1;
    }
    const pluginIds = [...runtime.providers.keys()];
    for (const pluginId of pluginIds) {
        if (
            runtime.disposed ||
            state.vaultSnapshot === null ||
            state.activeVaultEpoch !== targetEpoch ||
            isActivatingVault(runtime)
        ) {
            return;
        }
        await restoreSessionPlugin(runtime, deps, pluginId, targetEpoch);
    }
    const windowPluginEntries = [...runtime.windowProviders.entries()];
    for (const [pluginId, providerMap] of windowPluginEntries) {
        for (const windowId of [...providerMap.keys()]) {
            if (
                runtime.disposed ||
                state.vaultSnapshot === null ||
                state.activeVaultEpoch !== targetEpoch ||
                isActivatingVault(runtime)
            ) {
                return;
            }
            await restoreSessionWindowProvider(runtime, deps, pluginId, windowId, targetEpoch, {
                resetWhenMissing: true,
            });
        }
    }
    if (
        runtime.disposed ||
        state.vaultSnapshot === null ||
        state.activeVaultEpoch !== targetEpoch ||
        isActivatingVault(runtime)
    ) {
        return;
    }
    if (workspaceStore.getAllWindows().length === 0) {
        ensureDefaultWindowOpen();
    }
    reconcileShellView?.();
}

/**
 * Restores one registered plugin provider for the active vault epoch with full fault isolation.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @param {number} [expectedEpoch] Expected vault epoch for this restore pass.
 * @param {{ allowDuringVaultOpened?: boolean }} [restoreOptions] Restore gating options.
 * @returns {Promise<boolean>}
 */
export async function restoreSessionPlugin(
    runtime,
    deps,
    pluginId,
    expectedEpoch = deps.state.activeVaultEpoch,
    restoreOptions = {}
) {
    const { logPluginWarning, state } = deps;
    const allowDuringVaultOpened = Boolean(restoreOptions?.allowDuringVaultOpened);
    const provider = runtime.providers.get(pluginId);
    if (
        !provider ||
        !provider.isAlive() ||
        runtime.disposed ||
        state.vaultSnapshot === null ||
        runtime.preparingVaultToken !== 0 ||
        (!allowDuringVaultOpened && isActivatingVault(runtime)) ||
        state.activeVaultEpoch !== expectedEpoch
    ) {
        return false;
    }
    const targetEpoch = expectedEpoch;
    if (provider.restoredVaultEpoch === targetEpoch) {
        return provider.lastRestoreSucceeded;
    }
    provider.restoredVaultEpoch = targetEpoch;
    provider.lastRestoreSucceeded = false;

    const pluginsMap =
        runtime.enabled &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins
            ? runtime.cachedSnapshot.plugins
            : null;
    const legacyAliasId = LEGACY_PLUGIN_STATE_SOURCES.get(pluginId) ?? null;
    const rawEntry =
        pluginsMap && Object.hasOwn(pluginsMap, pluginId)
            ? pluginsMap[pluginId]
            : pluginsMap && legacyAliasId !== null && Object.hasOwn(pluginsMap, legacyAliasId)
              ? pluginsMap[legacyAliasId]
              : null;
    const entry = unpackPluginStateEntry(rawEntry).pluginState;

    runtime.restoreDepth += 1;
    try {
        if (!runtime.enabled || !isValidWorkspaceStateEntry(entry)) {
            await runProviderReset(pluginId, provider, logPluginWarning);
            return false;
        }
        const cloned = cloneJsonValue(entry.data);
        if (!cloned.ok) {
            await handleBrokenPluginState(
                runtime,
                deps,
                pluginId,
                provider,
                targetEpoch,
                "invalid_entry_data",
                null
            );
            return false;
        }
        const outcome = await provider.restore({
            data: cloned.value,
            version: entry.version,
        });
        if (runtime.disposed || !provider.isAlive() || state.activeVaultEpoch !== targetEpoch) {
            return false;
        }
        if (outcome === false) {
            await handleBrokenPluginState(
                runtime,
                deps,
                pluginId,
                provider,
                targetEpoch,
                "restore_returned_false",
                null
            );
            return false;
        }
        provider.lastRestoreSucceeded = true;
        return true;
    } catch (error) {
        if (!runtime.disposed && provider.isAlive() && state.activeVaultEpoch === targetEpoch) {
            await handleBrokenPluginState(
                runtime,
                deps,
                pluginId,
                provider,
                targetEpoch,
                "restore_threw",
                error
            );
        }
        return false;
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
}

/**
 * Restores one registered per-window state provider for `(pluginId, windowId)` at `expectedEpoch`
 * with fault isolation, resetting and clearing only that broken `windowId` entry on failure.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @param {string} windowId Target window identifier.
 * @param {number} [expectedEpoch] Expected vault epoch for this restore pass.
 * @param {{ allowDuringVaultOpened?: boolean, resetWhenMissing?: boolean }} [restoreOptions] Restore gating options.
 * @returns {Promise<boolean>}
 */
export async function restoreSessionWindowProvider(
    runtime,
    deps,
    pluginId,
    windowId,
    expectedEpoch = deps.state.activeVaultEpoch,
    restoreOptions = {}
) {
    const { logPluginWarning, state } = deps;
    const allowDuringVaultOpened = Boolean(restoreOptions?.allowDuringVaultOpened);
    const resetWhenMissing = Boolean(restoreOptions?.resetWhenMissing);
    const provider = runtime.windowProviders.get(pluginId)?.get(windowId) ?? null;
    if (
        !provider ||
        !provider.isAlive() ||
        runtime.disposed ||
        state.vaultSnapshot === null ||
        runtime.preparingVaultToken !== 0 ||
        (!allowDuringVaultOpened && isActivatingVault(runtime)) ||
        state.activeVaultEpoch !== expectedEpoch
    ) {
        return false;
    }
    const targetEpoch = expectedEpoch;
    if (provider.restoredVaultEpoch === targetEpoch) {
        return provider.lastRestoreSucceeded;
    }
    provider.restoredVaultEpoch = targetEpoch;
    provider.lastRestoreSucceeded = false;

    const pluginsMap =
        runtime.enabled &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins
            ? runtime.cachedSnapshot.plugins
            : null;
    const rawPluginEntry =
        pluginsMap && Object.hasOwn(pluginsMap, pluginId) ? pluginsMap[pluginId] : null;
    const unpacked = unpackPluginStateEntry(rawPluginEntry);
    const entry =
        !isUnsafeObjectKey(windowId) && Object.hasOwn(unpacked.windowStates, windowId)
            ? unpacked.windowStates[windowId]
            : null;

    runtime.restoreDepth += 1;
    try {
        if (!runtime.enabled) {
            await runProviderReset(pluginId, provider, logPluginWarning);
            return false;
        }
        if (!isValidWorkspaceStateEntry(entry)) {
            if (resetWhenMissing) {
                await runProviderReset(pluginId, provider, logPluginWarning);
            }
            return false;
        }
        const cloned = cloneJsonValue(entry.data);
        if (!cloned.ok) {
            await handleBrokenWindowState(
                runtime,
                deps,
                pluginId,
                windowId,
                provider,
                targetEpoch,
                "invalid_entry_data",
                null
            );
            return false;
        }
        const outcome = await provider.restore({
            data: cloned.value,
            version: entry.version,
        });
        if (runtime.disposed || !provider.isAlive() || state.activeVaultEpoch !== targetEpoch) {
            return false;
        }
        if (outcome === false) {
            await handleBrokenWindowState(
                runtime,
                deps,
                pluginId,
                windowId,
                provider,
                targetEpoch,
                "restore_returned_false",
                null
            );
            return false;
        }
        provider.lastRestoreSucceeded = true;
        return true;
    } catch (error) {
        if (!runtime.disposed && provider.isAlive() && state.activeVaultEpoch === targetEpoch) {
            await handleBrokenWindowState(
                runtime,
                deps,
                pluginId,
                windowId,
                provider,
                targetEpoch,
                "restore_threw",
                error
            );
        }
        return false;
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
}

async function handleBrokenPluginState(
    runtime,
    deps,
    pluginId,
    provider,
    targetEpoch,
    reason,
    error
) {
    const { logPluginWarning, state, workspaceStore } = deps;
    const fields = error ? { error: formatSessionStateError(error), reason } : { reason };
    logPluginWarning(pluginId, "plugin.session_state.restore_failed", fields);
    await runProviderReset(pluginId, provider, logPluginWarning);
    /** @type {WorkspaceStatePayload | null} */
    let remainingWindowPayload = null;
    if (
        !runtime.disposed &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins &&
        Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
    ) {
        const unpacked = unpackPluginStateEntry(runtime.cachedSnapshot.plugins[pluginId]);
        const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
        if (Object.keys(unpacked.windowStates).length > 0) {
            remainingWindowPayload = packPluginStateEntry(
                null,
                unpacked.windowStates,
                collectLiveWindowIdsForPlugin(workspaceStore, pluginId)
            );
        }
        if (remainingWindowPayload !== null) {
            nextPlugins[pluginId] = {
                data: remainingWindowPayload.data,
                updatedUtc: null,
                version: remainingWindowPayload.version,
            };
        } else {
            delete nextPlugins[pluginId];
        }
        runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
    }
    if (!runtime.disposed && state.activeVaultEpoch === targetEpoch) {
        try {
            await deps.enqueueSerializedWrite(async () => {
                if (runtime.disposed || state.activeVaultEpoch !== targetEpoch) {
                    return;
                }
                if (remainingWindowPayload !== null && state.transport !== null) {
                    await persistSinglePluginSlice(
                        state.transport,
                        pluginId,
                        remainingWindowPayload,
                        targetEpoch,
                        undefined
                    );
                } else if (typeof state.transport?.pluginClearWorkspaceState === "function") {
                    await state.transport.pluginClearWorkspaceState(pluginId, targetEpoch);
                }
            });
        } catch {
            // Keep default UI active even if clearing a broken state entry fails transiently.
        }
    }
}

async function handleBrokenWindowState(
    runtime,
    deps,
    pluginId,
    windowId,
    provider,
    targetEpoch,
    reason,
    error
) {
    const { logPluginWarning, state, workspaceStore } = deps;
    const fields = error
        ? { error: formatSessionStateError(error), reason, window_id: windowId }
        : { reason, window_id: windowId };
    logPluginWarning(pluginId, "plugin.window_state.restore_failed", fields);
    await runProviderReset(pluginId, provider, logPluginWarning);

    /** @type {WorkspaceStatePayload | null} */
    let remainingPayload = null;
    if (
        !runtime.disposed &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins &&
        Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
    ) {
        const unpacked = unpackPluginStateEntry(runtime.cachedSnapshot.plugins[pluginId]);
        delete unpacked.windowStates[windowId];
        remainingPayload = packPluginStateEntry(
            unpacked.pluginState,
            unpacked.windowStates,
            collectLiveWindowIdsForPlugin(workspaceStore, pluginId)
        );
        const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
        if (remainingPayload !== null) {
            nextPlugins[pluginId] = {
                data: remainingPayload.data,
                updatedUtc: null,
                version: remainingPayload.version,
            };
        } else {
            delete nextPlugins[pluginId];
        }
        runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
    }
    if (!runtime.disposed && state.activeVaultEpoch === targetEpoch) {
        try {
            await deps.enqueueSerializedWrite(async () => {
                if (runtime.disposed || state.activeVaultEpoch !== targetEpoch) {
                    return;
                }
                if (remainingPayload !== null && state.transport !== null) {
                    await persistSinglePluginSlice(
                        state.transport,
                        pluginId,
                        remainingPayload,
                        targetEpoch,
                        undefined
                    );
                } else if (typeof state.transport?.pluginClearWorkspaceState === "function") {
                    await state.transport.pluginClearWorkspaceState(pluginId, targetEpoch);
                }
            });
        } catch {
            // Keep default UI active even if clearing a broken window state entry fails transiently.
        }
    }
}

async function runProviderReset(pluginId, provider, logPluginWarning) {
    if (typeof provider.resetToDefault !== "function") {
        return;
    }
    try {
        await provider.resetToDefault();
    } catch (error) {
        logPluginWarning(pluginId, "plugin.session_state.reset_failed", {
            error: formatSessionStateError(error),
        });
    }
}
