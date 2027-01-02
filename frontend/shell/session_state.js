// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * App Shell workspace and plugin session state coordinator (`version: 2`).
 *
 * Manages debounced batch persistence, vault-epoch safety, flat BSP layout serialization,
 * fault-tolerant plugin state restoration, and sandboxed `context.state` capabilities.
 */

import { logShellDiagnostic, startShellPerfSpan } from "./diagnostics.js";
import {
    captureSinglePluginPayload,
    cloneJsonValue,
    cloneNullPrototypePluginMap,
    collectLiveWindowIdsForPlugin,
    createEmptyWorkspaceSnapshot,
    DEFAULT_SESSION_STATE_DEBOUNCE_MS,
    formatSessionStateError,
    isPluginLoadedAndActive,
    isUnsafeObjectKey,
    isValidWorkspaceStateEntry,
    mergePersistedBatchIntoSnapshot,
    normalizeEntryVersion,
    packPluginStateEntry,
    persistBatchToTransport,
    persistSinglePluginSlice,
    SHELL_WORKSPACE_STATE_VERSION,
    unpackPluginStateEntry,
} from "./session_persistence.js";
import {
    isActivatingVault,
    prepareSessionForOpenVault,
    resetSavedSessionState,
    restoreAllPendingSessionPlugins,
    restoreSessionPlugin,
    restoreSessionWindowProvider,
} from "./session_restore.js";

const DEFAULT_PER_PLUGIN_STATE_QUOTA_BYTES = 65_536;
const DEFAULT_TOTAL_STATE_QUOTA_BYTES = 262_144;
const UTF8_ENCODER = new TextEncoder();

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
        dirtyWindowKeys: new Map(),
        disposed: false,
        enabled: state.restoreWorkspaceState !== false,
        flushGeneration: 0,
        inFlightFlush: null,
        inFlightManualPayloads: new Map(),
        inFlightWindowPayloads: new Map(),
        pendingManualPayloads: new Map(),
        pendingWindowPayloads: new Map(),
        preparingVaultToken: 0,
        providers: new Map(),
        prunedWindowKeys: new Set(),
        queuedFlush: null,
        restoreDepth: 0,
        windowProviders: new Map(),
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
        logShellDiagnostic(state, "warn", "ui", eventName, fields, null);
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

    const markWindowDirty = (pluginId, windowId) => {
        if (
            runtime.disposed ||
            !runtime.enabled ||
            isRestoring() ||
            isActivatingVault(runtime) ||
            state.vaultSnapshot === null ||
            isUnsafeObjectKey(pluginId) ||
            isUnsafeObjectKey(windowId) ||
            windowId.length === 0
        ) {
            return;
        }
        let dirtySet = runtime.dirtyWindowKeys.get(pluginId);
        if (!dirtySet) {
            dirtySet = new Set();
            runtime.dirtyWindowKeys.set(pluginId, dirtySet);
        }
        dirtySet.add(windowId);
        runtime.dirtyPlugins.add(pluginId);
        scheduleFlush();
    };

    const executeFlush = async (keepalive = false) => {
        clearDebounceTimer();
        if (!runtime.enabled || state.vaultSnapshot === null || !state.transport) {
            runtime.dirtyShell = false;
            runtime.dirtyPlugins.clear();
            runtime.dirtyWindowKeys.clear();
            runtime.pendingManualPayloads.clear();
            runtime.pendingWindowPayloads.clear();
            return false;
        }
        const collected = collectPendingBatch(runtime, restoreDeps);
        if (collected === null) {
            return false;
        }
        const { batch, manualPayloads, windowPayloads } = collected;
        for (const [pluginId, payload] of manualPayloads.entries()) {
            runtime.inFlightManualPayloads.set(pluginId, payload);
        }
        for (const [pluginId, winMap] of windowPayloads.entries()) {
            let inflightMap = runtime.inFlightWindowPayloads.get(pluginId);
            if (!inflightMap) {
                inflightMap = new Map();
                runtime.inFlightWindowPayloads.set(pluginId, inflightMap);
            }
            for (const [windowId, payload] of winMap.entries()) {
                inflightMap.set(windowId, payload);
            }
        }
        const activeTransport = state.transport;
        const targetEpoch = batch.expectedVaultEpoch;
        const flushGen = runtime.flushGeneration;
        const perfSpan = startShellPerfSpan(state, "ui", "shell.perf.session_flush");
        let savedAny = false;
        try {
            const outcome = await persistBatchToTransport(activeTransport, batch, {
                keepalive,
                logPluginWarning,
                logUiWarning,
            });
            savedAny = outcome.savedAny;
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
            perfSpan.end(() => ({
                keepalive,
                plugin_count: batch.plugins ? Object.keys(batch.plugins).length : 0,
                saved: savedAny,
                shell_dirty: Boolean(batch.shell),
            }));
            for (const [pluginId, payload] of manualPayloads.entries()) {
                if (runtime.inFlightManualPayloads.get(pluginId) === payload) {
                    runtime.inFlightManualPayloads.delete(pluginId);
                }
            }
            for (const [pluginId, winMap] of windowPayloads.entries()) {
                const inflightMap = runtime.inFlightWindowPayloads.get(pluginId);
                if (!inflightMap) {
                    continue;
                }
                for (const [windowId, payload] of winMap.entries()) {
                    if (inflightMap.get(windowId) === payload) {
                        inflightMap.delete(windowId);
                    }
                }
                if (inflightMap.size === 0) {
                    runtime.inFlightWindowPayloads.delete(pluginId);
                }
            }
        }
    };

    const flush = (flushOptions = {}) => {
        clearDebounceTimer();
        const keepalive = Boolean(flushOptions?.keepalive);
        const immediate = Boolean(flushOptions?.immediate);
        const captureAll = Boolean(flushOptions?.captureAll);
        /** @type {Array<Promise<unknown>>} */
        const flushBarriers = [];
        if (
            (immediate || keepalive || captureAll) &&
            runtime.enabled &&
            !runtime.disposed &&
            state.vaultSnapshot !== null
        ) {
            emit("session-state:flush", {
                captureAll,
                registerBarrier: !keepalive
                    ? (promise) => {
                          if (promise && typeof promise.then === "function") {
                              flushBarriers.push(promise);
                          }
                      }
                    : undefined,
            });
        }
        if (keepalive) {
            return executeFlush(true);
        }
        const runSerializedFlush = () => {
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
        if (flushBarriers.length > 0) {
            return Promise.allSettled(flushBarriers).then(() => runSerializedFlush());
        }
        return runSerializedFlush();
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
        for (const [pluginId, providerMap] of runtime.windowProviders.entries()) {
            for (const [windowId, provider] of providerMap.entries()) {
                if (provider.isAlive()) {
                    let dirtySet = runtime.dirtyWindowKeys.get(pluginId);
                    if (!dirtySet) {
                        dirtySet = new Set();
                        runtime.dirtyWindowKeys.set(pluginId, dirtySet);
                    }
                    dirtySet.add(windowId);
                    runtime.dirtyPlugins.add(pluginId);
                }
            }
        }
        return flush({ captureAll: true, immediate: true });
    };

    const loadWindowState = async (pluginId, windowId) => {
        if (
            runtime.disposed ||
            !runtime.enabled ||
            state.vaultSnapshot === null ||
            typeof pluginId !== "string" ||
            pluginId.length === 0 ||
            typeof windowId !== "string" ||
            windowId.length === 0 ||
            isUnsafeObjectKey(pluginId) ||
            isUnsafeObjectKey(windowId)
        ) {
            return null;
        }
        const pendingMap = runtime.pendingWindowPayloads.get(pluginId);
        if (pendingMap && pendingMap.has(windowId)) {
            const pendingEntry = pendingMap.get(windowId) ?? null;
            if (pendingEntry === null) {
                return null;
            }
            const cloned = cloneJsonValue(pendingEntry.data);
            return cloned.ok
                ? { data: cloned.value, updatedUtc: null, version: pendingEntry.version }
                : null;
        }
        const inflightMap = runtime.inFlightWindowPayloads.get(pluginId);
        if (inflightMap && inflightMap.has(windowId)) {
            const inflightEntry = inflightMap.get(windowId) ?? null;
            if (inflightEntry === null) {
                return null;
            }
            const cloned = cloneJsonValue(inflightEntry.data);
            return cloned.ok
                ? { data: cloned.value, updatedUtc: null, version: inflightEntry.version }
                : null;
        }
        if (
            runtime.cachedSnapshot !== null &&
            runtime.cachedVaultEpoch === state.activeVaultEpoch
        ) {
            const rawPluginEntry =
                runtime.cachedSnapshot.plugins &&
                Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
                    ? runtime.cachedSnapshot.plugins[pluginId]
                    : null;
            const unpacked = unpackPluginStateEntry(rawPluginEntry);
            const windowEntry = Object.hasOwn(unpacked.windowStates, windowId)
                ? unpacked.windowStates[windowId]
                : null;
            if (!isValidWorkspaceStateEntry(windowEntry)) {
                return null;
            }
            const cloned = cloneJsonValue(windowEntry.data);
            return cloned.ok
                ? {
                      data: cloned.value,
                      updatedUtc: windowEntry.updatedUtc ?? null,
                      version: windowEntry.version,
                  }
                : null;
        }
        if (typeof state.transport?.pluginGetWorkspaceState !== "function") {
            return null;
        }
        const targetEpoch = state.activeVaultEpoch;
        const loaded = await state.transport.pluginGetWorkspaceState(pluginId);
        if (
            runtime.disposed ||
            !runtime.enabled ||
            state.vaultSnapshot === null ||
            state.activeVaultEpoch !== targetEpoch
        ) {
            return null;
        }
        const unpacked = unpackPluginStateEntry(loaded);
        const windowEntry = Object.hasOwn(unpacked.windowStates, windowId)
            ? unpacked.windowStates[windowId]
            : null;
        if (!isValidWorkspaceStateEntry(windowEntry)) {
            return null;
        }
        const cloned = cloneJsonValue(windowEntry.data);
        return cloned.ok
            ? {
                  data: cloned.value,
                  updatedUtc: windowEntry.updatedUtc ?? null,
                  version: windowEntry.version,
              }
            : null;
    };

    const saveWindowState = (pluginId, windowId, entry, saveOptions = {}) => {
        if (
            runtime.disposed ||
            !runtime.enabled ||
            state.vaultSnapshot === null ||
            typeof pluginId !== "string" ||
            pluginId.length === 0 ||
            typeof windowId !== "string" ||
            windowId.length === 0 ||
            isUnsafeObjectKey(pluginId) ||
            isUnsafeObjectKey(windowId)
        ) {
            return Promise.resolve(false);
        }
        const pruneKey = `${pluginId}\0${windowId}`;
        if (
            runtime.prunedWindowKeys.has(pruneKey) &&
            typeof workspaceStore?.getWindow === "function" &&
            workspaceStore.getWindow(windowId) === null
        ) {
            return Promise.resolve(false);
        }
        const rawData =
            entry && typeof entry === "object" && "data" in entry ? entry.data : undefined;
        const cloned = cloneJsonValue(rawData);
        if (!cloned.ok) {
            logPluginWarning(pluginId, "plugin.window_state.capture_failed", {
                reason: "non_serializable_data",
                window_id: windowId,
            });
            return Promise.resolve(false);
        }
        const version = normalizeEntryVersion(entry?.version);
        const requestedEpoch =
            saveOptions?.expectedVaultEpoch !== undefined &&
            saveOptions?.expectedVaultEpoch !== null
                ? saveOptions.expectedVaultEpoch
                : null;
        const targetEpoch = requestedEpoch ?? state.activeVaultEpoch;
        if (state.activeVaultEpoch !== targetEpoch) {
            return Promise.resolve(false);
        }
        const payload = { data: cloned.value, version };
        if (saveOptions?.immediate === false) {
            if (isRestoring() || isActivatingVault(runtime)) {
                return Promise.resolve(false);
            }
            let pendingMap = runtime.pendingWindowPayloads.get(pluginId);
            if (!pendingMap) {
                pendingMap = new Map();
                runtime.pendingWindowPayloads.set(pluginId, pendingMap);
            }
            pendingMap.set(windowId, payload);
            markPluginDirty(pluginId);
            return Promise.resolve(true);
        }

        const existingPending = runtime.pendingWindowPayloads.get(pluginId);
        if (existingPending) {
            existingPending.delete(windowId);
            if (existingPending.size === 0) {
                runtime.pendingWindowPayloads.delete(pluginId);
            }
        }
        runtime.dirtyWindowKeys.get(pluginId)?.delete(windowId);
        let inflightMap = runtime.inFlightWindowPayloads.get(pluginId);
        if (!inflightMap) {
            inflightMap = new Map();
            runtime.inFlightWindowPayloads.set(pluginId, inflightMap);
        }
        inflightMap.set(windowId, payload);

        return enqueueSerializedWrite(async () => {
            try {
                if (
                    runtime.disposed ||
                    !runtime.enabled ||
                    state.vaultSnapshot === null ||
                    state.activeVaultEpoch !== targetEpoch ||
                    state.transport === null
                ) {
                    return false;
                }
                if (
                    runtime.prunedWindowKeys.has(pruneKey) &&
                    typeof workspaceStore?.getWindow === "function" &&
                    workspaceStore.getWindow(windowId) === null
                ) {
                    return false;
                }
                const merged = buildMergedPluginEnvelopePayload(runtime, restoreDeps, pluginId, {
                    windowOverrides: new Map([[windowId, payload]]),
                });
                if (merged === null) {
                    return false;
                }
                const saved = await persistSinglePluginSlice(
                    state.transport,
                    pluginId,
                    merged,
                    targetEpoch,
                    undefined
                );
                if (!runtime.disposed && saved && state.activeVaultEpoch === targetEpoch) {
                    if (
                        runtime.cachedSnapshot === null ||
                        runtime.cachedVaultEpoch !== targetEpoch
                    ) {
                        runtime.cachedSnapshot = createEmptyWorkspaceSnapshot(true, targetEpoch);
                        runtime.cachedVaultEpoch = targetEpoch;
                    }
                    const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
                    nextPlugins[pluginId] = {
                        data: merged.data,
                        updatedUtc: null,
                        version: merged.version,
                    };
                    runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
                }
                return saved;
            } finally {
                const liveInflight = runtime.inFlightWindowPayloads.get(pluginId);
                if (liveInflight?.get(windowId) === payload) {
                    liveInflight.delete(windowId);
                    if (liveInflight.size === 0) {
                        runtime.inFlightWindowPayloads.delete(pluginId);
                    }
                }
            }
        });
    };

    const clearWindowState = (pluginId, windowId, clearOptions = {}) => {
        if (
            runtime.disposed ||
            state.vaultSnapshot === null ||
            typeof pluginId !== "string" ||
            pluginId.length === 0 ||
            typeof windowId !== "string" ||
            windowId.length === 0 ||
            isUnsafeObjectKey(pluginId) ||
            isUnsafeObjectKey(windowId)
        ) {
            return Promise.resolve(false);
        }
        const requestedEpoch =
            clearOptions?.expectedVaultEpoch !== undefined &&
            clearOptions?.expectedVaultEpoch !== null
                ? clearOptions.expectedVaultEpoch
                : null;
        const targetEpoch = requestedEpoch ?? state.activeVaultEpoch;
        if (state.activeVaultEpoch !== targetEpoch) {
            return Promise.resolve(false);
        }
        const existingPending = runtime.pendingWindowPayloads.get(pluginId);
        if (existingPending) {
            existingPending.delete(windowId);
            if (existingPending.size === 0) {
                runtime.pendingWindowPayloads.delete(pluginId);
            }
        }
        runtime.dirtyWindowKeys.get(pluginId)?.delete(windowId);
        let inflightMap = runtime.inFlightWindowPayloads.get(pluginId);
        if (!inflightMap) {
            inflightMap = new Map();
            runtime.inFlightWindowPayloads.set(pluginId, inflightMap);
        }
        inflightMap.set(windowId, null);

        return enqueueSerializedWrite(async () => {
            try {
                if (
                    runtime.disposed ||
                    state.vaultSnapshot === null ||
                    state.activeVaultEpoch !== targetEpoch ||
                    state.transport === null
                ) {
                    return false;
                }
                const merged = buildMergedPluginEnvelopePayload(runtime, restoreDeps, pluginId, {
                    forceEmptyEnvelope: false,
                    windowOverrides: new Map([[windowId, null]]),
                });
                let saved = false;
                if (merged !== null) {
                    saved = await persistSinglePluginSlice(
                        state.transport,
                        pluginId,
                        merged,
                        targetEpoch,
                        undefined
                    );
                } else if (typeof state.transport.pluginClearWorkspaceState === "function") {
                    const result = await state.transport.pluginClearWorkspaceState(
                        pluginId,
                        targetEpoch
                    );
                    saved = Boolean(result?.saved);
                } else {
                    const emptyEnvelope = packPluginStateEntry(null, null, null, {
                        forceEmptyEnvelope: true,
                    });
                    if (emptyEnvelope !== null) {
                        saved = await persistSinglePluginSlice(
                            state.transport,
                            pluginId,
                            emptyEnvelope,
                            targetEpoch,
                            undefined
                        );
                    }
                }
                if (
                    !runtime.disposed &&
                    saved &&
                    state.activeVaultEpoch === targetEpoch &&
                    runtime.cachedSnapshot !== null &&
                    runtime.cachedVaultEpoch === targetEpoch
                ) {
                    const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
                    if (merged !== null) {
                        nextPlugins[pluginId] = {
                            data: merged.data,
                            updatedUtc: null,
                            version: merged.version,
                        };
                    } else {
                        delete nextPlugins[pluginId];
                    }
                    runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
                }
                return saved;
            } finally {
                const liveInflight = runtime.inFlightWindowPayloads.get(pluginId);
                if (liveInflight?.get(windowId) === null) {
                    liveInflight.delete(windowId);
                    if (liveInflight.size === 0) {
                        runtime.inFlightWindowPayloads.delete(pluginId);
                    }
                }
            }
        });
    };

    const pruneWindowState = (pluginId, windowId) => {
        if (
            runtime.disposed ||
            typeof pluginId !== "string" ||
            pluginId.length === 0 ||
            typeof windowId !== "string" ||
            windowId.length === 0 ||
            isUnsafeObjectKey(pluginId) ||
            isUnsafeObjectKey(windowId)
        ) {
            return;
        }
        runtime.prunedWindowKeys.add(`${pluginId}\0${windowId}`);
        runtime.dirtyWindowKeys.get(pluginId)?.delete(windowId);
        const providerMap = runtime.windowProviders.get(pluginId);
        if (providerMap) {
            providerMap.delete(windowId);
            if (providerMap.size === 0) {
                runtime.windowProviders.delete(pluginId);
            }
        }

        const hadPending = runtime.pendingWindowPayloads.get(pluginId)?.has(windowId) ?? false;
        const hadInflight = runtime.inFlightWindowPayloads.get(pluginId)?.has(windowId) ?? false;
        let hadCachedWindowState = false;
        if (
            runtime.cachedSnapshot !== null &&
            runtime.cachedVaultEpoch === state.activeVaultEpoch &&
            runtime.cachedSnapshot.plugins &&
            Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
        ) {
            const unpacked = unpackPluginStateEntry(runtime.cachedSnapshot.plugins[pluginId]);
            if (Object.hasOwn(unpacked.windowStates, windowId)) {
                hadCachedWindowState = true;
                delete unpacked.windowStates[windowId];
                const nextPayload = packPluginStateEntry(
                    unpacked.pluginState,
                    unpacked.windowStates,
                    collectLiveWindowIdsForPlugin(workspaceStore, pluginId),
                    { forceEmptyEnvelope: true }
                );
                const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
                if (nextPayload !== null) {
                    nextPlugins[pluginId] = {
                        data: nextPayload.data,
                        updatedUtc: null,
                        version: nextPayload.version,
                    };
                } else {
                    delete nextPlugins[pluginId];
                }
                runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
            }
        }
        if (!hadPending && !hadInflight && !hadCachedWindowState) {
            return;
        }
        let pendingMap = runtime.pendingWindowPayloads.get(pluginId);
        if (!pendingMap) {
            pendingMap = new Map();
            runtime.pendingWindowPayloads.set(pluginId, pendingMap);
        }
        pendingMap.set(windowId, null);
        markPluginDirty(pluginId);
    };

    const registerWindowStateProvider = (pluginId, windowId, provider, isAlive = () => true) => {
        const makeNoopHandle = () => {
            const noop = () => {};
            /** @type {any} */ (noop).dispose = noop;
            /** @type {any} */ (noop).markDirty = () => {};
            return /** @type {WindowStateProviderHandle} */ (noop);
        };
        if (
            runtime.disposed ||
            typeof pluginId !== "string" ||
            pluginId.length === 0 ||
            typeof windowId !== "string" ||
            windowId.length === 0 ||
            isUnsafeObjectKey(pluginId) ||
            isUnsafeObjectKey(windowId)
        ) {
            return makeNoopHandle();
        }
        if (
            !provider ||
            typeof provider.capture !== "function" ||
            typeof provider.restore !== "function"
        ) {
            throw new Error(
                `Window state provider for ${pluginId} (${windowId}) must define capture() and restore() functions.`
            );
        }
        const aliveCheck = typeof isAlive === "function" ? isAlive : () => true;
        if (!aliveCheck()) {
            return makeNoopHandle();
        }
        runtime.prunedWindowKeys.delete(`${pluginId}\0${windowId}`);
        const record = {
            capture: provider.capture,
            isAlive: aliveCheck,
            lastRestoreSucceeded: false,
            resetToDefault:
                typeof provider.resetToDefault === "function" ? provider.resetToDefault : null,
            restore: provider.restore,
            restoredVaultEpoch: -1,
            version: normalizeEntryVersion(provider.version),
        };
        let providerMap = runtime.windowProviders.get(pluginId);
        if (!providerMap) {
            providerMap = new Map();
            runtime.windowProviders.set(pluginId, providerMap);
        }
        providerMap.set(windowId, record);

        let unregistered = false;
        const unregister = () => {
            if (unregistered) {
                return;
            }
            unregistered = true;
            const liveMap = runtime.windowProviders.get(pluginId);
            if (liveMap?.get(windowId) === record) {
                liveMap.delete(windowId);
                if (liveMap.size === 0) {
                    runtime.windowProviders.delete(pluginId);
                }
            }
        };
        /** @type {any} */ (unregister).dispose = unregister;
        /** @type {any} */ (unregister).markDirty = () => {
            if (!unregistered && aliveCheck()) {
                markWindowDirty(pluginId, windowId);
            }
        };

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
                    aliveCheck() &&
                    !isActivatingVault(runtime) &&
                    state.activeVaultEpoch === expectedEpoch
                ) {
                    void restoreSessionWindowProvider(
                        runtime,
                        restoreDeps,
                        pluginId,
                        windowId,
                        expectedEpoch,
                        { resetWhenMissing: false }
                    );
                }
            });
        }
        return /** @type {WindowStateProviderHandle} */ (unregister);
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
            runtime.dirtyWindowKeys.clear();
            runtime.pendingManualPayloads.clear();
            runtime.inFlightManualPayloads.clear();
            runtime.pendingWindowPayloads.clear();
            runtime.inFlightWindowPayloads.clear();
            runtime.prunedWindowKeys.clear();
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
        runtime.dirtyWindowKeys.clear();
        runtime.pendingManualPayloads.clear();
        runtime.inFlightManualPayloads.clear();
        runtime.pendingWindowPayloads.clear();
        runtime.inFlightWindowPayloads.clear();
        runtime.prunedWindowKeys.clear();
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
        for (const providerMap of runtime.windowProviders.values()) {
            for (const provider of providerMap.values()) {
                provider.restoredVaultEpoch = -1;
                provider.lastRestoreSucceeded = false;
            }
        }
    };

    const getDiagnosticsSnapshot = () => {
        /** @type {Map<string, number>} */
        const plugins = new Map();
        const isCurrentCache =
            runtime.cachedSnapshot !== null &&
            runtime.cachedVaultEpoch === state.activeVaultEpoch;
        const candidateIds = new Set();
        if (isCurrentCache && runtime.cachedSnapshot?.plugins) {
            for (const pluginId of Object.keys(runtime.cachedSnapshot.plugins)) {
                if (!isUnsafeObjectKey(pluginId)) {
                    candidateIds.add(pluginId);
                }
            }
        }
        for (const pluginId of runtime.pendingManualPayloads.keys()) {
            candidateIds.add(pluginId);
        }
        for (const pluginId of runtime.inFlightManualPayloads.keys()) {
            candidateIds.add(pluginId);
        }
        for (const pluginId of runtime.pendingWindowPayloads.keys()) {
            candidateIds.add(pluginId);
        }
        for (const pluginId of runtime.inFlightWindowPayloads.keys()) {
            candidateIds.add(pluginId);
        }
        let totalBytes = isCurrentCache && runtime.cachedSnapshot?.shell
            ? measureJsonUtf8Bytes(runtime.cachedSnapshot.shell.data)
            : 0;
        for (const pluginId of candidateIds) {
            const hasPendingOrInflight =
                runtime.pendingManualPayloads.has(pluginId) ||
                runtime.inFlightManualPayloads.has(pluginId) ||
                runtime.pendingWindowPayloads.has(pluginId) ||
                runtime.inFlightWindowPayloads.has(pluginId);
            const rawEntry = hasPendingOrInflight
                ? buildMergedPluginEnvelopePayload(runtime, restoreDeps, pluginId, {
                      forceEmptyEnvelope: false,
                  })
                : isCurrentCache &&
                    runtime.cachedSnapshot?.plugins &&
                    Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
                  ? runtime.cachedSnapshot.plugins[pluginId]
                  : null;
            const bytes = rawEntry ? measureJsonUtf8Bytes(rawEntry.data) : 0;
            if (bytes > 0) {
                plugins.set(pluginId, bytes);
                totalBytes += bytes;
            }
        }
        return {
            perPluginQuotaBytes: DEFAULT_PER_PLUGIN_STATE_QUOTA_BYTES,
            plugins,
            totalBytes,
            totalQuotaBytes: DEFAULT_TOTAL_STATE_QUOTA_BYTES,
        };
    };

    return {
        captureAndFlushAll,
        clearVaultContext,
        clearWindowState,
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
            runtime.dirtyWindowKeys.clear();
            runtime.pendingManualPayloads.clear();
            runtime.inFlightManualPayloads.clear();
            runtime.pendingWindowPayloads.clear();
            runtime.inFlightWindowPayloads.clear();
            runtime.prunedWindowKeys.clear();
            runtime.providers.clear();
            runtime.windowProviders.clear();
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
        getDiagnosticsSnapshot,
        hasPendingChanges: () => runtime.dirtyShell || runtime.dirtyPlugins.size > 0,
        isEnabled: () => runtime.enabled,
        loadWindowState,
        markShellDirty,
        prepareForOpenVault: () => prepareSessionForOpenVault(runtime, restoreDeps),
        pruneWindowState,
        registerWindowStateProvider,
        resetSavedState: () => resetSavedSessionState(runtime, restoreDeps),
        restoreAllPendingPlugins: () => restoreAllPendingSessionPlugins(runtime, restoreDeps),
        saveWindowState,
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
                    state.activeVaultEpoch !== targetEpoch
                ) {
                    return false;
                }
                const remainingWindowPayload = buildMergedPluginEnvelopePayload(
                    runtime,
                    restoreDeps,
                    pluginId,
                    {
                        forceEmptyEnvelope: false,
                        pluginStateOverride: null,
                    }
                );
                let saved = false;
                if (remainingWindowPayload !== null && state.transport !== null) {
                    saved = await persistSinglePluginSlice(
                        state.transport,
                        pluginId,
                        remainingWindowPayload,
                        targetEpoch,
                        undefined
                    );
                } else if (typeof state.transport?.pluginClearWorkspaceState === "function") {
                    const result = await state.transport.pluginClearWorkspaceState(
                        pluginId,
                        targetEpoch
                    );
                    saved = Boolean(result?.saved);
                } else {
                    return false;
                }
                if (
                    !runtime.disposed &&
                    saved &&
                    state.activeVaultEpoch === targetEpoch &&
                    runtime.cachedVaultEpoch === targetEpoch &&
                    runtime.cachedSnapshot?.plugins &&
                    Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
                ) {
                    const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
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
                return saved;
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
                const rawCachedEntry =
                    runtime.cachedSnapshot.plugins &&
                    Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
                        ? runtime.cachedSnapshot.plugins[pluginId]
                        : null;
                const cachedEntry = unpackPluginStateEntry(rawCachedEntry).pluginState;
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
            const unpackedLoaded = unpackPluginStateEntry(loaded).pluginState;
            return isValidWorkspaceStateEntry(unpackedLoaded) ? unpackedLoaded : null;
        },
        markDirty() {
            if (!isAlive()) {
                return;
            }
            const windowProviderMap = runtime.windowProviders.get(pluginId);
            if (windowProviderMap && windowProviderMap.size > 0) {
                let dirtySet = runtime.dirtyWindowKeys.get(pluginId);
                if (!dirtySet) {
                    dirtySet = new Set();
                    runtime.dirtyWindowKeys.set(pluginId, dirtySet);
                }
                for (const [windowId, provider] of windowProviderMap.entries()) {
                    if (provider.isAlive()) {
                        dirtySet.add(windowId);
                    }
                }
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
                    const payloadToPersist =
                        buildMergedPluginEnvelopePayload(runtime, restoreDeps, pluginId, {
                            forceEmptyEnvelope: false,
                            pluginStateOverride: { data: cloned.value, version },
                        }) ?? { data: cloned.value, version };
                    const result = await state.transport.pluginSaveWorkspaceState(
                        pluginId,
                        payloadToPersist.version,
                        payloadToPersist.data,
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
                                data: payloadToPersist.data,
                                updatedUtc: null,
                                version: payloadToPersist.version,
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

function buildMergedPluginEnvelopePayload(runtime, deps, pluginId, mergeOptions = {}) {
    const { state, workspaceStore } = deps;
    const rawCached =
        runtime.cachedSnapshot !== null &&
        runtime.cachedVaultEpoch === state.activeVaultEpoch &&
        runtime.cachedSnapshot.plugins &&
        Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
            ? runtime.cachedSnapshot.plugins[pluginId]
            : null;
    const unpacked = unpackPluginStateEntry(rawCached);
    const windowStates = unpacked.windowStates;
    let hadWindowMutation = unpacked.isEnvelope || Object.keys(windowStates).length > 0;

    const inflightMap = runtime.inFlightWindowPayloads.get(pluginId);
    if (inflightMap) {
        for (const [windowId, entry] of inflightMap.entries()) {
            if (isUnsafeObjectKey(windowId)) {
                continue;
            }
            hadWindowMutation = true;
            if (entry === null) {
                delete windowStates[windowId];
            } else {
                windowStates[windowId] = { data: entry.data, updatedUtc: null, version: entry.version };
            }
        }
    }
    const pendingMap = runtime.pendingWindowPayloads.get(pluginId);
    if (pendingMap) {
        for (const [windowId, entry] of pendingMap.entries()) {
            if (isUnsafeObjectKey(windowId)) {
                continue;
            }
            hadWindowMutation = true;
            if (entry === null) {
                delete windowStates[windowId];
            } else {
                windowStates[windowId] = { data: entry.data, updatedUtc: null, version: entry.version };
            }
        }
    }
    if (mergeOptions.windowOverrides instanceof Map) {
        for (const [windowId, entry] of mergeOptions.windowOverrides.entries()) {
            if (isUnsafeObjectKey(windowId)) {
                continue;
            }
            hadWindowMutation = true;
            if (entry === null) {
                delete windowStates[windowId];
            } else {
                windowStates[windowId] = { data: entry.data, updatedUtc: null, version: entry.version };
            }
        }
    }

    const nextPluginState = Object.hasOwn(mergeOptions, "pluginStateOverride")
        ? mergeOptions.pluginStateOverride
        : unpacked.pluginState;

    const liveWindowIds = collectLiveWindowIdsForPlugin(workspaceStore, pluginId);
    return packPluginStateEntry(nextPluginState, windowStates, liveWindowIds, {
        forceEmptyEnvelope: Boolean(mergeOptions.forceEmptyEnvelope && hadWindowMutation),
    });
}

function captureSingleWindowProviderPayload(pluginId, windowId, provider, logPluginWarning) {
    if (!provider || !provider.isAlive()) {
        return null;
    }
    try {
        const captured = provider.capture();
        if (captured === undefined) {
            return null;
        }
        const cloned = cloneJsonValue(captured);
        if (!cloned.ok) {
            logPluginWarning(pluginId, "plugin.window_state.capture_failed", {
                reason: "non_serializable_data",
                window_id: windowId,
            });
            return null;
        }
        return { data: cloned.value, version: provider.version };
    } catch (error) {
        logPluginWarning(pluginId, "plugin.window_state.capture_failed", {
            error: formatSessionStateError(error),
            reason: "capture_threw",
            window_id: windowId,
        });
        return null;
    }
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
    /** @type {Map<string, Map<string, WorkspaceStatePayload | null>>} */
    const windowPayloads = new Map();
    let pluginCount = 0;

    for (const pluginId of pluginIds) {
        const hadManualPayload = runtime.pendingManualPayloads.has(pluginId);
        const pendingWindowMap = runtime.pendingWindowPayloads.get(pluginId) ?? null;
        const dirtyWinIds = runtime.dirtyWindowKeys.get(pluginId) ?? null;
        runtime.dirtyWindowKeys.delete(pluginId);
        const hasPendingWindowWork =
            (pendingWindowMap !== null && pendingWindowMap.size > 0) ||
            (dirtyWinIds !== null && dirtyWinIds.size > 0);

        if (isUnsafeObjectKey(pluginId)) {
            runtime.pendingManualPayloads.delete(pluginId);
            runtime.pendingWindowPayloads.delete(pluginId);
            continue;
        }
        if (!hadManualPayload && !hasPendingWindowWork && !isPluginLoadedAndActive(state, pluginId)) {
            continue;
        }

        const capturedPluginState = captureSinglePluginPayload(
            pluginId,
            runtime.providers,
            runtime.pendingManualPayloads,
            logPluginWarning
        );

        /** @type {Map<string, WorkspaceStatePayload | null>} */
        const capturedWindowOverrides = new Map();
        const providerMap = runtime.windowProviders.get(pluginId) ?? null;
        if (dirtyWinIds !== null && providerMap !== null) {
            for (const windowId of dirtyWinIds) {
                if (pendingWindowMap?.has(windowId)) {
                    continue;
                }
                const winProvider = providerMap.get(windowId);
                const capturedWindow = captureSingleWindowProviderPayload(
                    pluginId,
                    windowId,
                    winProvider,
                    logPluginWarning
                );
                if (capturedWindow !== null) {
                    capturedWindowOverrides.set(windowId, capturedWindow);
                }
            }
        }
        if (pendingWindowMap !== null && pendingWindowMap.size > 0) {
            runtime.pendingWindowPayloads.delete(pluginId);
            for (const [windowId, entry] of pendingWindowMap.entries()) {
                capturedWindowOverrides.set(windowId, entry);
            }
        }

        if (capturedWindowOverrides.size > 0) {
            const merged = buildMergedPluginEnvelopePayload(runtime, deps, pluginId, {
                forceEmptyEnvelope: true,
                ...(capturedPluginState !== null ? { pluginStateOverride: capturedPluginState } : {}),
                windowOverrides: capturedWindowOverrides,
            });
            if (merged !== null) {
                pluginPayloads[pluginId] = merged;
                if (hadManualPayload && capturedPluginState !== null) {
                    manualPayloads.set(pluginId, capturedPluginState);
                }
                windowPayloads.set(pluginId, capturedWindowOverrides);
                pluginCount += 1;
            }
            continue;
        }

        if (capturedPluginState !== null) {
            const merged = buildMergedPluginEnvelopePayload(runtime, deps, pluginId, {
                forceEmptyEnvelope: false,
                pluginStateOverride: capturedPluginState,
            });
            if (merged !== null) {
                pluginPayloads[pluginId] = merged;
                if (hadManualPayload) {
                    manualPayloads.set(pluginId, capturedPluginState);
                }
                pluginCount += 1;
            }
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
        windowPayloads,
    };
}

function measureJsonUtf8Bytes(value) {
    try {
        const serialized = JSON.stringify(value);
        return typeof serialized === "string" ? UTF8_ENCODER.encode(serialized).byteLength : 0;
    } catch {
        return 0;
    }
}
