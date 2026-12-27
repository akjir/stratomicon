// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Fault-isolated Tile Shell layout and plugin provider restoration and reset routines
 * for the App Shell workspace session state coordinator (`version: 2`).
 */

import {
    cloneJsonValue,
    cloneNullPrototypePluginMap,
    createNullPrototypePluginMap,
    formatSessionStateError,
    isPlainRecord,
    isPluginLoadedAndActive,
    isUnsafeObjectKey,
    isValidWorkspaceStateEntry,
    loadWorkspaceSnapshotFromTransport,
    SHELL_WORKSPACE_STATE_VERSION,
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
 *   disposed: boolean,
 *   enabled: boolean,
 *   flushGeneration: number,
 *   inFlightFlush: Promise<boolean> | null,
 *   inFlightManualPayloads: Map<string, WorkspaceStatePayload>,
 *   pendingManualPayloads: Map<string, WorkspaceStatePayload>,
 *   preparingVaultToken: number,
 *   providers: Map<string, any>,
 *   queuedFlush: Promise<boolean> | null,
 *   restoreDepth: number,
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
    runtime.pendingManualPayloads.clear();
    runtime.inFlightManualPayloads.clear();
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
    runtime.pendingManualPayloads.clear();
    runtime.inFlightManualPayloads.clear();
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
        runtime.pendingManualPayloads.clear();
        runtime.inFlightManualPayloads.clear();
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
    const entry =
        pluginsMap && Object.hasOwn(pluginsMap, pluginId)
            ? pluginsMap[pluginId]
            : pluginsMap && legacyAliasId !== null && Object.hasOwn(pluginsMap, legacyAliasId)
              ? pluginsMap[legacyAliasId]
              : null;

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

async function handleBrokenPluginState(
    runtime,
    deps,
    pluginId,
    provider,
    targetEpoch,
    reason,
    error
) {
    const { logPluginWarning, state } = deps;
    const fields = error ? { error: formatSessionStateError(error), reason } : { reason };
    logPluginWarning(pluginId, "plugin.session_state.restore_failed", fields);
    await runProviderReset(pluginId, provider, logPluginWarning);
    if (
        !runtime.disposed &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins &&
        Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
    ) {
        const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
        delete nextPlugins[pluginId];
        runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
    }
    if (
        !runtime.disposed &&
        state.activeVaultEpoch === targetEpoch &&
        typeof state.transport?.pluginClearWorkspaceState === "function"
    ) {
        try {
            await deps.enqueueSerializedWrite(async () => {
                if (
                    runtime.disposed ||
                    state.activeVaultEpoch !== targetEpoch ||
                    typeof state.transport?.pluginClearWorkspaceState !== "function"
                ) {
                    return;
                }
                await state.transport.pluginClearWorkspaceState(pluginId, targetEpoch);
            });
        } catch {
            // Keep default UI active even if clearing a broken state entry fails transiently.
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
