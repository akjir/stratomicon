// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Fault-isolated Fractal Tile Shell layout and plugin provider restoration and reset routines
 * for the App Shell workspace session state coordinator (`version: 2`).
 */

import {
    cloneJsonValue,
    cloneNullPrototypePluginMap,
    createNullPrototypePluginMap,
    formatSessionStateError,
    isPlainRecord,
    isPluginLoadedAndActive,
    isValidWorkspaceStateEntry,
    loadWorkspaceSnapshotFromTransport,
    SHELL_WORKSPACE_STATE_VERSION,
} from "./shell_session_persistence.js";

/**
 * @typedef {{
 *   activatingVault: boolean,
 *   cachedSnapshot: WorkspaceStateSnapshot | null,
 *   cachedVaultEpoch: number,
 *   debounceTimer: ReturnType<typeof setTimeout> | null,
 *   dirtyPlugins: Set<string>,
 *   dirtyShell: boolean,
 *   disposed: boolean,
 *   enabled: boolean,
 *   inFlightFlush: Promise<boolean> | null,
 *   pendingManualPayloads: Map<string, WorkspaceStatePayload>,
 *   providers: Map<string, any>,
 *   queuedFlush: Promise<boolean> | null,
 *   queuedFlushKeepalive: boolean,
 *   restoreDepth: number,
 * }} SessionRuntimeState
 */

/**
 * @typedef {{
 *   clearDebounceTimer: () => void,
 *   ensureDefaultWindowOpen: () => void,
 *   logPluginWarning: (pluginId: string, eventName: string, fields: Record<string, unknown>) => void,
 *   logUiWarning: (eventName: string, fields: Record<string, unknown>) => void,
 *   reconcileShellView: () => void,
 *   settingsController: ShellSettingsController,
 *   state: ShellHostState,
 *   workspaceStore: TileWorkspaceStore,
 * }} SessionRestoreDeps
 */

/**
 * Applies saved flat `version: 2` Tile Shell layout (workspaces, BSP trees, window records,
 * and drawer states) for the open vault, falling back cleanly to a default window when empty,
 * incompatible, or disabled.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 */
export function applyShellLayoutState(runtime, deps) {
    const { ensureDefaultWindowOpen, logUiWarning, reconcileShellView, state, workspaceStore } =
        deps;
    runtime.restoreDepth += 1;
    try {
        workspaceStore.resetToEmpty();
        const entry = runtime.enabled ? (runtime.cachedSnapshot?.shell ?? null) : null;
        let restored = false;
        let savedWindowCount = 0;

        if (runtime.enabled && entry !== null) {
            if (
                isValidWorkspaceStateEntry(entry) &&
                entry.version === SHELL_WORKSPACE_STATE_VERSION &&
                isPlainRecord(entry.data)
            ) {
                savedWindowCount = Array.isArray(entry.data.windows) ? entry.data.windows.length : 0;
                restored = workspaceStore.hydrateState(entry.data, {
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
        reconcileShellView();
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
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
    runtime.activatingVault = true;
    const targetEpoch = state.activeVaultEpoch;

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
    if (runtime.disposed || state.activeVaultEpoch !== targetEpoch) {
        runtime.activatingVault = false;
        return;
    }
    runtime.enabled = Boolean(snapshot.enabled);
    state.restoreWorkspaceState = runtime.enabled;
    runtime.cachedSnapshot = snapshot;
    runtime.cachedVaultEpoch = targetEpoch;
    settingsController.setRestoreWorkspaceState?.(runtime.enabled, state.vaultSnapshot !== null);
    applyShellLayoutState(runtime, deps);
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
        ensureDefaultWindowOpen,
        reconcileShellView,
        state,
        workspaceStore,
    } = deps;
    const targetEpoch = state.activeVaultEpoch;
    clearDebounceTimer();
    const cleared =
        typeof state.transport?.clearWorkspaceState === "function"
            ? Boolean((await state.transport.clearWorkspaceState())?.saved)
            : true;
    if (
        !cleared ||
        runtime.disposed ||
        state.vaultSnapshot === null ||
        state.activeVaultEpoch !== targetEpoch ||
        runtime.cachedVaultEpoch !== targetEpoch
    ) {
        return false;
    }

    runtime.dirtyShell = false;
    runtime.dirtyPlugins.clear();
    runtime.pendingManualPayloads.clear();
    if (runtime.cachedSnapshot !== null) {
        runtime.cachedSnapshot = {
            ...runtime.cachedSnapshot,
            plugins: createNullPrototypePluginMap(),
            shell: null,
        };
    }

    runtime.restoreDepth += 1;
    try {
        workspaceStore.resetToEmpty();
        ensureDefaultWindowOpen();
        reconcileShellView();
        for (const [pluginId, provider] of [...runtime.providers.entries()]) {
            if (provider.isAlive()) {
                await runProviderReset(pluginId, provider, deps.logPluginWarning);
            }
            if (
                runtime.disposed ||
                state.vaultSnapshot === null ||
                state.activeVaultEpoch !== targetEpoch ||
                runtime.cachedVaultEpoch !== targetEpoch
            ) {
                return false;
            }
        }
        reconcileShellView();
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
    runtime.activatingVault = false;
    if (runtime.disposed || state.vaultSnapshot === null) {
        return;
    }
    const targetEpoch = state.activeVaultEpoch;
    const pluginIds = [...runtime.providers.keys()];
    for (const pluginId of pluginIds) {
        await restoreSessionPlugin(runtime, deps, pluginId);
    }
    if (runtime.disposed || state.vaultSnapshot === null || state.activeVaultEpoch !== targetEpoch) {
        return;
    }
    if (workspaceStore.getAllWindows().length === 0) {
        ensureDefaultWindowOpen();
    }
    reconcileShellView();
}

/**
 * Restores one registered plugin provider for the active vault epoch with full fault isolation.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @returns {Promise<boolean>}
 */
export async function restoreSessionPlugin(runtime, deps, pluginId) {
    const { logPluginWarning, state } = deps;
    const provider = runtime.providers.get(pluginId);
    if (!provider || !provider.isAlive() || runtime.disposed || state.vaultSnapshot === null) {
        return false;
    }
    const targetEpoch = state.activeVaultEpoch;
    if (provider.restoredVaultEpoch === targetEpoch) {
        return provider.lastRestoreSucceeded;
    }
    provider.restoredVaultEpoch = targetEpoch;
    provider.lastRestoreSucceeded = false;

    const entry =
        runtime.enabled &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins &&
        Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
            ? runtime.cachedSnapshot.plugins[pluginId]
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
            await state.transport.pluginClearWorkspaceState(pluginId, targetEpoch);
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
