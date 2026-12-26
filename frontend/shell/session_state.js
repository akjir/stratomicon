// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * App Shell workspace and plugin session state coordinator (`version: 2`).
 *
 * Manages debounced batch persistence, vault-epoch safety, flat BSP layout serialization,
 * fault-tolerant plugin state restoration, and sandboxed `context.state` capabilities.
 */

import {
    captureSinglePluginPayload,
    cloneJsonValue,
    cloneNullPrototypePluginMap,
    createEmptyWorkspaceSnapshot,
    DEFAULT_SESSION_STATE_DEBOUNCE_MS,
    isPluginLoadedAndActive,
    isUnsafeObjectKey,
    isValidWorkspaceStateEntry,
    mergePersistedBatchIntoSnapshot,
    normalizeEntryVersion,
    persistBatchToTransport,
    SHELL_WORKSPACE_STATE_VERSION,
} from "./session_persistence.js";
import {
    isActivatingVault,
    prepareSessionForOpenVault,
    resetSavedSessionState,
    restoreAllPendingSessionPlugins,
    restoreSessionPlugin,
} from "./session_restore.js";

export { DEFAULT_SESSION_STATE_DEBOUNCE_MS, SHELL_WORKSPACE_STATE_VERSION };

/**
 * Creates the Shell session state coordinator managing Tile Shell and plugin state persistence.
 * @param {{
 *   debounceMs?: number,
 *   emit: (eventName: string, payload?: unknown) => void,
 *   ensureDefaultWindowOpen: () => void,
 *   reconcileShellView: () => void,
 *   settingsController: ShellSettingsController,
 *   state: ShellHostState,
 *   workspaceStore: TileWorkspaceStore,
 * }} options Coordinator dependencies.
 */
export function createShellSessionStateController(options) {
    const {
        emit,
        ensureDefaultWindowOpen,
        reconcileShellView,
        settingsController,
        state,
        workspaceStore,
    } = options;
    const rawDebounceMs = options.debounceMs;
    const debounceMs =
        typeof rawDebounceMs === "number" && Number.isFinite(rawDebounceMs) && rawDebounceMs >= 0
            ? rawDebounceMs
            : DEFAULT_SESSION_STATE_DEBOUNCE_MS;

    /** @type {import("./session_restore.js").SessionRuntimeState} */
    const runtime = {
        activatingVaultEpoch: -1,
        activatingVaultToken: 0,
        activationTokenCounter: 0,
        cachedSnapshot: null,
        cachedVaultEpoch: -1,
        debounceTimer: null,
        dirtyPlugins: new Set(),
        dirtyShell: false,
        disposed: false,
        enabled: state.restoreWorkspaceState !== false,
        flushGeneration: 0,
        inFlightFlush: null,
        inFlightManualPayloads: new Map(),
        pendingManualPayloads: new Map(),
        preparingVaultToken: 0,
        providers: new Map(),
        queuedFlush: null,
        restoreDepth: 0,
        writeQueueTail: null,
    };

    const isRestoring = () => runtime.restoreDepth > 0;

    const clearDebounceTimer = () => {
        if (runtime.debounceTimer !== null) {
            clearTimeout(runtime.debounceTimer);
            runtime.debounceTimer = null;
        }
    };

    const enqueueSerializedWrite = (operation) => {
        const prior = runtime.writeQueueTail;
        const run =
            prior === null
                ? new Promise((resolve, reject) => {
                      try {
                          Promise.resolve(operation()).then(resolve, reject);
                      } catch (error) {
                          reject(error);
                      }
                  })
                : prior.then(
                      () => operation(),
                      () => operation()
                  );
        const settled = run.then(
            () => undefined,
            () => undefined
        );
        runtime.writeQueueTail = settled;
        void settled.then(() => {
            if (runtime.writeQueueTail === settled) {
                runtime.writeQueueTail = null;
            }
        });
        return run;
    };

    const logUiWarning = (eventName, fields) => {
        if (typeof state.transport?.logEvent !== "function") {
            return;
        }
        void state.transport.logEvent("warn", "ui", eventName, fields, null).catch(() => {});
    };

    const logPluginWarning = (pluginId, eventName, fields) => {
        if (typeof state.transport?.pluginLogEvent === "function") {
            void state.transport
                .pluginLogEvent(pluginId, "warn", eventName, fields, null)
                .catch(() => {});
            return;
        }
        logUiWarning("shell.session_state.plugin_warning", { ...fields, plugin_id: pluginId });
    };

    const restoreDeps = {
        clearDebounceTimer,
        emit,
        enqueueSerializedWrite,
        ensureDefaultWindowOpen,
        logPluginWarning,
        logUiWarning,
        reconcileShellView,
        settingsController,
        state,
        workspaceStore,
    };

    const scheduleFlush = () => {
        if (runtime.disposed || !runtime.enabled || state.vaultSnapshot === null) {
            return;
        }
        clearDebounceTimer();
        runtime.debounceTimer = setTimeout(() => {
            runtime.debounceTimer = null;
            void flush();
        }, debounceMs);
    };

    const markShellDirty = () => {
        if (
            runtime.disposed ||
            !runtime.enabled ||
            isRestoring() ||
            isActivatingVault(runtime) ||
            state.vaultSnapshot === null
        ) {
            return;
        }
        runtime.dirtyShell = true;
        scheduleFlush();
    };

    const markPluginDirty = (pluginId) => {
        if (
            runtime.disposed ||
            !runtime.enabled ||
            isRestoring() ||
            isActivatingVault(runtime) ||
            state.vaultSnapshot === null
        ) {
            return;
        }
        runtime.dirtyPlugins.add(pluginId);
        scheduleFlush();
    };

    const executeFlush = async (keepalive = false) => {
        clearDebounceTimer();
        if (!runtime.enabled || state.vaultSnapshot === null || !state.transport) {
            runtime.dirtyShell = false;
            runtime.dirtyPlugins.clear();
            runtime.pendingManualPayloads.clear();
            return false;
        }
        const collected = collectPendingBatch(runtime, restoreDeps);
        if (collected === null) {
            return false;
        }
        const { batch, manualPayloads } = collected;
        for (const [pluginId, payload] of manualPayloads.entries()) {
            runtime.inFlightManualPayloads.set(pluginId, payload);
        }
        const activeTransport = state.transport;
        const targetEpoch = batch.expectedVaultEpoch;
        const flushGen = runtime.flushGeneration;
        try {
            const outcome = await persistBatchToTransport(activeTransport, batch, {
                keepalive,
                logPluginWarning,
                logUiWarning,
            });
            if (
                outcome.savedAny &&
                !runtime.disposed &&
                runtime.flushGeneration === flushGen &&
                state.activeVaultEpoch === targetEpoch
            ) {
                runtime.cachedSnapshot = mergePersistedBatchIntoSnapshot(
                    runtime.cachedSnapshot,
                    runtime.cachedVaultEpoch,
                    { plugins: outcome.savedPlugins, shell: outcome.savedShell },
                    targetEpoch
                );
            }
            return outcome.savedAny;
        } finally {
            for (const [pluginId, payload] of manualPayloads.entries()) {
                if (runtime.inFlightManualPayloads.get(pluginId) === payload) {
                    runtime.inFlightManualPayloads.delete(pluginId);
                }
            }
        }
    };

    const flush = (flushOptions = {}) => {
        clearDebounceTimer();
        const keepalive = Boolean(flushOptions?.keepalive);
        const immediate = Boolean(flushOptions?.immediate);
        const captureAll = Boolean(flushOptions?.captureAll);
        if (
            (immediate || keepalive || captureAll) &&
            runtime.enabled &&
            !runtime.disposed &&
            state.vaultSnapshot !== null
        ) {
            emit("session-state:flush", { captureAll });
        }
        if (keepalive) {
            return executeFlush(true);
        }
        if (runtime.queuedFlush !== null) {
            return runtime.queuedFlush;
        }
        const isBusy = runtime.writeQueueTail !== null;
        /** @type {Promise<boolean> | null} */
        let flushPromise = null;
        flushPromise = enqueueSerializedWrite(() => {
            if (flushPromise !== null && runtime.queuedFlush === flushPromise) {
                runtime.queuedFlush = null;
            }
            const current = executeFlush(false);
            runtime.inFlightFlush = current;
            return current.finally(() => {
                if (runtime.inFlightFlush === current) {
                    runtime.inFlightFlush = null;
                }
            });
        });
        if (isBusy) {
            runtime.queuedFlush = flushPromise;
        }
        return flushPromise;
    };

    const captureAndFlushAll = async () => {
        if (runtime.disposed || !runtime.enabled || state.vaultSnapshot === null) {
            return false;
        }
        runtime.dirtyShell = true;
        for (const [pluginId, provider] of runtime.providers.entries()) {
            if (provider.isAlive()) {
                runtime.dirtyPlugins.add(pluginId);
            }
        }
        return flush({ captureAll: true, immediate: true });
    };

    const setEnabled = (nextEnabled) => {
        const normalized = Boolean(nextEnabled);
        const wasEnabled = runtime.enabled;
        runtime.enabled = normalized;
        state.restoreWorkspaceState = normalized;
        if (!normalized) {
            clearDebounceTimer();
            runtime.dirtyShell = false;
            runtime.dirtyPlugins.clear();
            runtime.pendingManualPayloads.clear();
            runtime.inFlightManualPayloads.clear();
            runtime.cachedSnapshot = null;
            runtime.cachedVaultEpoch = -1;
            runtime.flushGeneration += 1;
        } else if (
            state.vaultSnapshot !== null &&
            (runtime.cachedSnapshot === null || runtime.cachedVaultEpoch !== state.activeVaultEpoch)
        ) {
            runtime.cachedSnapshot = createEmptyWorkspaceSnapshot(true, state.activeVaultEpoch);
            runtime.cachedVaultEpoch = state.activeVaultEpoch;
        }
        settingsController.setRestoreWorkspaceState?.(normalized, state.vaultSnapshot !== null);
        if (wasEnabled !== normalized) {
            emit("session-state:changed", { enabled: normalized });
        }
    };

    const clearVaultContext = () => {
        clearDebounceTimer();
        runtime.dirtyShell = false;
        runtime.dirtyPlugins.clear();
        runtime.pendingManualPayloads.clear();
        runtime.inFlightManualPayloads.clear();
        runtime.cachedSnapshot = null;
        runtime.cachedVaultEpoch = -1;
        runtime.flushGeneration += 1;
        runtime.activationTokenCounter += 1;
        runtime.activatingVaultToken = 0;
        runtime.preparingVaultToken = 0;
        runtime.activatingVaultEpoch = -1;
        for (const provider of runtime.providers.values()) {
            provider.restoredVaultEpoch = -1;
            provider.lastRestoreSucceeded = false;
        }
    };

    return {
        captureAndFlushAll,
        clearVaultContext,
        createPluginStateApi: (plugin, registrationDisposers, isAlive) =>
            buildPluginStateApi(runtime, restoreDeps, {
                isAlive,
                isRestoring,
                markPluginDirty,
                plugin,
                registrationDisposers,
            }),
        dispose() {
            if (runtime.disposed) {
                return;
            }
            const finalCollected =
                runtime.enabled &&
                state.vaultSnapshot !== null &&
                state.transport !== null &&
                (runtime.dirtyShell || runtime.dirtyPlugins.size > 0)
                    ? collectPendingBatch(runtime, restoreDeps)
                    : null;
            const finalBatch = finalCollected?.batch ?? null;
            const finalTransport = state.transport;
            const priorFlush = runtime.writeQueueTail ?? runtime.queuedFlush ?? runtime.inFlightFlush;
            runtime.disposed = true;
            runtime.flushGeneration += 1;
            runtime.activationTokenCounter += 1;
            runtime.activatingVaultToken = 0;
            runtime.preparingVaultToken = 0;
            runtime.activatingVaultEpoch = -1;
            clearDebounceTimer();
            runtime.dirtyShell = false;
            runtime.dirtyPlugins.clear();
            runtime.pendingManualPayloads.clear();
            runtime.inFlightManualPayloads.clear();
            runtime.providers.clear();
            runtime.cachedSnapshot = null;
            runtime.cachedVaultEpoch = -1;
            if (finalBatch !== null && finalTransport !== null) {
                const persistFinalBatch = () =>
                    persistBatchToTransport(finalTransport, finalBatch, {
                        keepalive: true,
                        logPluginWarning,
                        logUiWarning,
                    });
                if (priorFlush !== null) {
                    void priorFlush.catch(() => false).then(persistFinalBatch);
                } else {
                    void persistFinalBatch();
                }
            }
        },
        flush,
        hasPendingChanges: () => runtime.dirtyShell || runtime.dirtyPlugins.size > 0,
        isEnabled: () => runtime.enabled,
        markShellDirty,
        prepareForOpenVault: () => prepareSessionForOpenVault(runtime, restoreDeps),
        resetSavedState: () => resetSavedSessionState(runtime, restoreDeps),
        restoreAllPendingPlugins: () => restoreAllPendingSessionPlugins(runtime, restoreDeps),
        setEnabled,
    };
}

function buildPluginStateApi(runtime, restoreDeps, context) {
    const { isAlive, isRestoring, markPluginDirty, plugin, registrationDisposers } = context;
    const { enqueueSerializedWrite, logPluginWarning, state } = restoreDeps;
    const pluginId = plugin.id;
    const isCore = plugin.origin === "core";

    return Object.freeze({
        clear(expectedVaultEpoch = null) {
            if (!isAlive() || runtime.disposed || state.vaultSnapshot === null) {
                return Promise.resolve(false);
            }
            const requestedEpoch =
                expectedVaultEpoch !== undefined && expectedVaultEpoch !== null
                    ? expectedVaultEpoch
                    : null;
            const targetEpoch = requestedEpoch ?? state.activeVaultEpoch;
            if (state.activeVaultEpoch !== targetEpoch) {
                return Promise.resolve(false);
            }
            runtime.dirtyPlugins.delete(pluginId);
            runtime.pendingManualPayloads.delete(pluginId);
            runtime.inFlightManualPayloads.delete(pluginId);
            if (typeof state.transport?.pluginClearWorkspaceState !== "function") {
                return Promise.resolve(false);
            }
            return enqueueSerializedWrite(async () => {
                if (
                    !isAlive() ||
                    runtime.disposed ||
                    state.vaultSnapshot === null ||
                    state.activeVaultEpoch !== targetEpoch ||
                    typeof state.transport?.pluginClearWorkspaceState !== "function"
                ) {
                    return false;
                }
                const result = await state.transport.pluginClearWorkspaceState(
                    pluginId,
                    targetEpoch
                );
                if (
                    !runtime.disposed &&
                    result?.saved &&
                    state.activeVaultEpoch === targetEpoch &&
                    runtime.cachedVaultEpoch === targetEpoch &&
                    runtime.cachedSnapshot?.plugins &&
                    Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
                ) {
                    const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
                    delete nextPlugins[pluginId];
                    runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
                }
                return Boolean(result?.saved);
            });
        },
        isEnabled: () => runtime.enabled,
        async load() {
            if (
                !isAlive() ||
                runtime.disposed ||
                !runtime.enabled ||
                state.vaultSnapshot === null
            ) {
                return null;
            }
            const manualEntry =
                runtime.pendingManualPayloads.get(pluginId) ??
                runtime.inFlightManualPayloads.get(pluginId) ??
                null;
            if (manualEntry) {
                const clonedPending = cloneJsonValue(manualEntry.data);
                if (clonedPending.ok) {
                    return {
                        data: clonedPending.value,
                        updatedUtc: null,
                        version: manualEntry.version,
                    };
                }
            }
            if (
                runtime.cachedSnapshot !== null &&
                runtime.cachedVaultEpoch === state.activeVaultEpoch
            ) {
                const cachedEntry =
                    runtime.cachedSnapshot.plugins &&
                    Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
                        ? runtime.cachedSnapshot.plugins[pluginId]
                        : null;
                if (!isValidWorkspaceStateEntry(cachedEntry)) {
                    return null;
                }
                const cloned = cloneJsonValue(cachedEntry.data);
                return cloned.ok
                    ? {
                          data: cloned.value,
                          updatedUtc: cachedEntry.updatedUtc ?? null,
                          version: cachedEntry.version,
                      }
                    : null;
            }
            if (typeof state.transport?.pluginGetWorkspaceState !== "function") {
                return null;
            }
            const targetEpoch = state.activeVaultEpoch;
            const loaded = await state.transport.pluginGetWorkspaceState(pluginId);
            if (
                !isAlive() ||
                runtime.disposed ||
                !runtime.enabled ||
                state.vaultSnapshot === null ||
                state.activeVaultEpoch !== targetEpoch
            ) {
                return null;
            }
            return isValidWorkspaceStateEntry(loaded) ? loaded : null;
        },
        markDirty() {
            if (!isAlive()) {
                return;
            }
            markPluginDirty(pluginId);
        },
        registerProvider(provider) {
            if (!isAlive() || runtime.disposed) {
                return () => {};
            }
            if (
                !provider ||
                typeof provider.capture !== "function" ||
                typeof provider.restore !== "function"
            ) {
                throw new Error(
                    `Plugin ${pluginId} state provider must define capture() and restore() functions.`
                );
            }
            const record = {
                capture: provider.capture,
                isAlive,
                isCore,
                lastRestoreSucceeded: false,
                resetToDefault:
                    typeof provider.resetToDefault === "function" ? provider.resetToDefault : null,
                restore: provider.restore,
                restoredVaultEpoch: -1,
                version: normalizeEntryVersion(provider.version),
            };
            runtime.providers.set(pluginId, record);

            let unregistered = false;
            const unregister = () => {
                if (unregistered) {
                    return;
                }
                unregistered = true;
                if (runtime.providers.get(pluginId) === record) {
                    runtime.providers.delete(pluginId);
                    runtime.dirtyPlugins.delete(pluginId);
                    runtime.pendingManualPayloads.delete(pluginId);
                    runtime.inFlightManualPayloads.delete(pluginId);
                }
                registrationDisposers.delete(unregister);
            };
            registrationDisposers.add(unregister);

            const autoRestore = provider.autoRestore !== false;
            if (
                autoRestore &&
                !isActivatingVault(runtime) &&
                state.vaultSnapshot !== null &&
                runtime.cachedSnapshot !== null &&
                runtime.cachedVaultEpoch === state.activeVaultEpoch
            ) {
                const expectedEpoch = state.activeVaultEpoch;
                queueMicrotask(() => {
                    if (
                        !unregistered &&
                        !runtime.disposed &&
                        isAlive() &&
                        !isActivatingVault(runtime) &&
                        state.activeVaultEpoch === expectedEpoch
                    ) {
                        void restoreSessionPlugin(runtime, restoreDeps, pluginId, expectedEpoch);
                    }
                });
            }
            return unregister;
        },
        runRestore() {
            if (!isAlive()) {
                return Promise.resolve(false);
            }
            return restoreSessionPlugin(
                runtime,
                restoreDeps,
                pluginId,
                state.activeVaultEpoch,
                { allowDuringVaultOpened: true }
            );
        },
        save(data, saveOptions = {}) {
            if (
                !isAlive() ||
                runtime.disposed ||
                !runtime.enabled ||
                state.vaultSnapshot === null
            ) {
                return Promise.resolve(false);
            }
            const cloned = cloneJsonValue(data);
            if (!cloned.ok) {
                logPluginWarning(pluginId, "plugin.session_state.capture_failed", {
                    reason: "non_serializable_data",
                });
                return Promise.resolve(false);
            }
            const version = normalizeEntryVersion(saveOptions?.version);
            if (saveOptions?.immediate === false) {
                if (isRestoring() || isActivatingVault(runtime)) {
                    return Promise.resolve(false);
                }
                runtime.pendingManualPayloads.set(pluginId, { data: cloned.value, version });
                markPluginDirty(pluginId);
                return Promise.resolve(true);
            }
            if (typeof state.transport?.pluginSaveWorkspaceState !== "function") {
                return Promise.resolve(false);
            }
            const requestedEpoch =
                saveOptions?.expectedVaultEpoch !== undefined &&
                saveOptions?.expectedVaultEpoch !== null
                    ? saveOptions.expectedVaultEpoch
                    : null;
            const targetEpoch = requestedEpoch ?? state.activeVaultEpoch;
            if (state.activeVaultEpoch !== targetEpoch) {
                return Promise.resolve(false);
            }
            runtime.dirtyPlugins.delete(pluginId);
            runtime.pendingManualPayloads.delete(pluginId);
            const inFlightPayload = { data: cloned.value, version };
            runtime.inFlightManualPayloads.set(pluginId, inFlightPayload);
            return enqueueSerializedWrite(async () => {
                try {
                    if (
                        !isAlive() ||
                        runtime.disposed ||
                        !runtime.enabled ||
                        state.vaultSnapshot === null ||
                        state.activeVaultEpoch !== targetEpoch ||
                        typeof state.transport?.pluginSaveWorkspaceState !== "function"
                    ) {
                        return false;
                    }
                    const result = await state.transport.pluginSaveWorkspaceState(
                        pluginId,
                        version,
                        cloned.value,
                        targetEpoch
                    );
                    if (
                        !runtime.disposed &&
                        result?.saved &&
                        state.activeVaultEpoch === targetEpoch &&
                        runtime.cachedSnapshot !== null &&
                        runtime.cachedVaultEpoch === targetEpoch
                    ) {
                        const nextPlugins = cloneNullPrototypePluginMap(
                            runtime.cachedSnapshot.plugins
                        );
                        if (!isUnsafeObjectKey(pluginId)) {
                            nextPlugins[pluginId] = {
                                data: cloned.value,
                                updatedUtc: null,
                                version,
                            };
                        }
                        runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
                    }
                    return Boolean(result?.saved);
                } finally {
                    if (runtime.inFlightManualPayloads.get(pluginId) === inFlightPayload) {
                        runtime.inFlightManualPayloads.delete(pluginId);
                    }
                }
            });
        },
    });
}

function collectPendingBatch(runtime, deps) {
    const { logPluginWarning, state, workspaceStore } = deps;
    const shouldSendShell = runtime.dirtyShell;
    const pluginIds = [...runtime.dirtyPlugins];
    runtime.dirtyShell = false;
    runtime.dirtyPlugins.clear();

    /** @type {WorkspaceStatePayload | null} */
    const shellPayload = shouldSendShell
        ? { data: workspaceStore.serializeState(), version: SHELL_WORKSPACE_STATE_VERSION }
        : null;
    /** @type {Record<string, WorkspaceStatePayload>} */
    const pluginPayloads = Object.create(null);
    /** @type {Map<string, WorkspaceStatePayload>} */
    const manualPayloads = new Map();
    let pluginCount = 0;

    for (const pluginId of pluginIds) {
        const hadManualPayload = runtime.pendingManualPayloads.has(pluginId);
        if (isUnsafeObjectKey(pluginId)) {
            runtime.pendingManualPayloads.delete(pluginId);
            continue;
        }
        if (!hadManualPayload && !isPluginLoadedAndActive(state, pluginId)) {
            continue;
        }
        const captured = captureSinglePluginPayload(
            pluginId,
            runtime.providers,
            runtime.pendingManualPayloads,
            logPluginWarning
        );
        if (captured !== null) {
            pluginPayloads[pluginId] = captured;
            if (hadManualPayload) {
                manualPayloads.set(pluginId, captured);
            }
            pluginCount += 1;
        }
    }
    if (shellPayload === null && pluginCount === 0) {
        return null;
    }
    return {
        batch: {
            expectedVaultEpoch: state.activeVaultEpoch,
            plugins: pluginCount > 0 ? pluginPayloads : undefined,
            shell: shellPayload,
        },
        manualPayloads,
    };
}
