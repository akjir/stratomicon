// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * App Shell workspace and plugin session state coordinator.
 *
 * Manages debounced batch persistence, vault-epoch safety, fault-tolerant shell and plugin state
 * restoration, desktop side-panel width preservation, and sandboxed `context.state` capabilities.
 */

import {
    buildActiveSideViewsSnapshot,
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
} from "./shell_session_persistence.js";
import {
    prepareSessionForOpenVault,
    resetSavedSessionState,
    restoreAllPendingSessionPlugins,
    restoreSessionPlugin,
} from "./shell_session_restore.js";

export { DEFAULT_SESSION_STATE_DEBOUNCE_MS, SHELL_WORKSPACE_STATE_VERSION };

/**
 * Creates the Shell session state coordinator managing Shell and plugin state persistence.
 * @param {{
 *   activateDefaultViewport: (excludedViewportId?: string | null) => boolean,
 *   activateViewport: (viewportId: string) => boolean,
 *   debounceMs?: number,
 *   emit: (eventName: string, payload?: unknown) => void,
 *   findViewport: (viewportId: string | null) => ShellViewportEntry | null,
 *   isCompactViewport: () => boolean,
 *   panelResizeController: { clampToContainer: () => void, getPanelWidth: (side: "left" | "right") => number, resetPanelWidths: () => void, setPanelWidth: (side: "left" | "right", width: number) => number },
 *   settingsController: ShellSettingsController,
 *   state: ShellHostState,
 *   syncActivePluginSurfaces: () => void,
 * }} options Coordinator dependencies.
 * @returns {{
 *   captureAndFlushAll: () => Promise<boolean>,
 *   clearVaultContext: () => void,
 *   createPluginStateApi: (plugin: PluginDescriptor, registrationDisposers: Set<() => void>, isAlive: () => boolean) => Readonly<PluginStateApi>,
 *   dispose: () => void,
 *   flush: (flushOptions?: { immediate?: boolean, keepalive?: boolean }) => Promise<boolean>,
 *   hasPendingChanges: () => boolean,
 *   isEnabled: () => boolean,
 *   markShellDirty: () => void,
 *   prepareForOpenVault: () => Promise<void>,
 *   resetSavedState: () => Promise<boolean>,
 *   restoreAllPendingPlugins: () => Promise<void>,
 *   setEnabled: (enabled: boolean) => void,
 * }}
 */
export function createShellSessionStateController(options) {
    const {
        activateDefaultViewport,
        activateViewport,
        emit,
        findViewport,
        isCompactViewport,
        panelResizeController,
        settingsController,
        state,
        syncActivePluginSurfaces,
    } = options;
    const debounceMs =
        Number.isFinite(options.debounceMs) && options.debounceMs >= 0
            ? options.debounceMs
            : DEFAULT_SESSION_STATE_DEBOUNCE_MS;

    /** @type {import("./shell_session_restore.js").SessionRuntimeState} */
    const runtime = {
        activatingVault: false,
        cachedSnapshot: null,
        cachedVaultEpoch: -1,
        debounceTimer: null,
        dirtyPlugins: new Set(),
        dirtyShell: false,
        disposed: false,
        enabled: state.restoreWorkspaceState !== false,
        inFlightFlush: null,
        pendingManualPayloads: new Map(),
        pendingShellViewportData: null,
        preservedDesktopPanelWidths: null,
        providers: new Map(),
        queuedFlush: null,
        queuedFlushKeepalive: false,
        restoreDepth: 0,
    };

    const isRestoring = () => runtime.restoreDepth > 0;

    const clearDebounceTimer = () => {
        if (runtime.debounceTimer !== null) {
            clearTimeout(runtime.debounceTimer);
            runtime.debounceTimer = null;
        }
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
        activateDefaultViewport,
        activateViewport,
        clearDebounceTimer,
        findViewport,
        isCompactViewport,
        logPluginWarning,
        logUiWarning,
        panelResizeController,
        settingsController,
        state,
        syncActivePluginSurfaces,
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
        if (runtime.disposed || !runtime.enabled || isRestoring() || state.vaultSnapshot === null) {
            return;
        }
        runtime.dirtyShell = true;
        scheduleFlush();
    };

    const markPluginDirty = (pluginId) => {
        if (runtime.disposed || !runtime.enabled || isRestoring() || state.vaultSnapshot === null) {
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
        const batch = collectPendingBatch(runtime, restoreDeps);
        if (batch === null) {
            return false;
        }
        const activeTransport = state.transport;
        const targetEpoch = batch.expectedVaultEpoch;
        const outcome = await persistBatchToTransport(activeTransport, batch, {
            keepalive,
            logPluginWarning,
            logUiWarning,
        });
        if (outcome.savedAny) {
            runtime.cachedSnapshot = mergePersistedBatchIntoSnapshot(
                runtime.cachedSnapshot,
                runtime.cachedVaultEpoch,
                { plugins: outcome.savedPlugins, shell: outcome.savedShell },
                targetEpoch
            );
        }
        return outcome.savedAny;
    };

    const startFlush = (keepalive) => {
        const current = executeFlush(keepalive);
        runtime.inFlightFlush = current;
        return current.finally(() => {
            if (runtime.inFlightFlush === current) {
                runtime.inFlightFlush = null;
            }
        });
    };

    const flush = (flushOptions = {}) => {
        clearDebounceTimer();
        const keepalive = Boolean(flushOptions?.keepalive);
        if (keepalive) {
            return executeFlush(true);
        }
        if (runtime.inFlightFlush !== null) {
            runtime.queuedFlushKeepalive = runtime.queuedFlushKeepalive || keepalive;
            if (runtime.queuedFlush === null) {
                const prior = runtime.inFlightFlush;
                const nextRun = prior
                    .catch(() => false)
                    .then(() => {
                        if (runtime.queuedFlush === nextRun) {
                            runtime.queuedFlush = null;
                        }
                        const nextKeepalive = runtime.queuedFlushKeepalive;
                        runtime.queuedFlushKeepalive = false;
                        return startFlush(nextKeepalive);
                    });
                runtime.queuedFlush = nextRun;
            }
            return runtime.queuedFlush;
        }
        return startFlush(false);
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
        return flush({ immediate: true });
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
            runtime.pendingShellViewportData = null;
            runtime.cachedSnapshot = null;
            runtime.cachedVaultEpoch = -1;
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
        runtime.pendingShellViewportData = null;
        runtime.cachedSnapshot = null;
        runtime.cachedVaultEpoch = -1;
        runtime.preservedDesktopPanelWidths = null;
        runtime.activatingVault = false;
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
            const finalBatch =
                runtime.enabled &&
                state.vaultSnapshot !== null &&
                state.transport !== null &&
                (runtime.dirtyShell || runtime.dirtyPlugins.size > 0)
                    ? collectPendingBatch(runtime, restoreDeps)
                    : null;
            const finalTransport = state.transport;
            const priorFlush = runtime.queuedFlush ?? runtime.inFlightFlush;
            runtime.disposed = true;
            clearDebounceTimer();
            runtime.dirtyShell = false;
            runtime.dirtyPlugins.clear();
            runtime.pendingManualPayloads.clear();
            runtime.pendingShellViewportData = null;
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

/**
 * Builds the frozen per-plugin `context.state` capability API bound to `plugin.id`.
 * @param {import("./shell_session_restore.js").SessionRuntimeState} runtime Mutable session state.
 * @param {import("./shell_session_restore.js").SessionRestoreDeps} restoreDeps Restore dependencies.
 * @param {{ isAlive: () => boolean, isRestoring: () => boolean, markPluginDirty: (pluginId: string) => void, plugin: PluginDescriptor, registrationDisposers: Set<() => void> }} context Plugin API bindings.
 * @returns {Readonly<PluginStateApi>}
 */
function buildPluginStateApi(runtime, restoreDeps, context) {
    const { isAlive, isRestoring, markPluginDirty, plugin, registrationDisposers } = context;
    const { logPluginWarning, state } = restoreDeps;
    const pluginId = plugin.id;
    const isCore = plugin.origin === "core";

    return Object.freeze({
        async clear() {
            if (!isAlive() || runtime.disposed || state.vaultSnapshot === null) {
                return false;
            }
            runtime.dirtyPlugins.delete(pluginId);
            runtime.pendingManualPayloads.delete(pluginId);
            if (typeof state.transport?.pluginClearWorkspaceState !== "function") {
                return false;
            }
            const targetEpoch = state.activeVaultEpoch;
            const result = await state.transport.pluginClearWorkspaceState(pluginId, targetEpoch);
            if (
                !runtime.disposed &&
                result?.saved &&
                runtime.cachedVaultEpoch === targetEpoch &&
                runtime.cachedSnapshot?.plugins &&
                Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
            ) {
                const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
                delete nextPlugins[pluginId];
                runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
            }
            return Boolean(result?.saved);
        },
        isEnabled: () => runtime.enabled,
        async load() {
            if (!isAlive() || runtime.disposed || !runtime.enabled || state.vaultSnapshot === null) {
                return null;
            }
            if (runtime.cachedSnapshot !== null && runtime.cachedVaultEpoch === state.activeVaultEpoch) {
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
            const loaded = await state.transport.pluginGetWorkspaceState(pluginId);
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
                }
                runtime.dirtyPlugins.delete(pluginId);
                runtime.pendingManualPayloads.delete(pluginId);
                registrationDisposers.delete(unregister);
            };
            registrationDisposers.add(unregister);

            const autoRestore = provider.autoRestore !== false;
            if (
                autoRestore &&
                !runtime.activatingVault &&
                state.vaultSnapshot !== null &&
                runtime.cachedSnapshot !== null &&
                runtime.cachedVaultEpoch === state.activeVaultEpoch
            ) {
                queueMicrotask(() => {
                    if (!unregistered && !runtime.disposed && isAlive()) {
                        void restoreSessionPlugin(runtime, restoreDeps, pluginId);
                    }
                });
            }
            return unregister;
        },
        runRestore() {
            if (!isAlive()) {
                return Promise.resolve(false);
            }
            return restoreSessionPlugin(runtime, restoreDeps, pluginId);
        },
        async save(data, saveOptions = {}) {
            if (!isAlive() || runtime.disposed || !runtime.enabled || state.vaultSnapshot === null) {
                return false;
            }
            const cloned = cloneJsonValue(data);
            if (!cloned.ok) {
                logPluginWarning(pluginId, "plugin.session_state.capture_failed", {
                    reason: "non_serializable_data",
                });
                return false;
            }
            const version = normalizeEntryVersion(saveOptions?.version);
            if (saveOptions?.immediate === false) {
                if (isRestoring()) {
                    return false;
                }
                runtime.pendingManualPayloads.set(pluginId, { data: cloned.value, version });
                markPluginDirty(pluginId);
                return true;
            }
            if (typeof state.transport?.pluginSaveWorkspaceState !== "function") {
                return false;
            }
            runtime.dirtyPlugins.delete(pluginId);
            runtime.pendingManualPayloads.delete(pluginId);
            const targetEpoch = state.activeVaultEpoch;
            const result = await state.transport.pluginSaveWorkspaceState(
                pluginId,
                version,
                cloned.value,
                targetEpoch
            );
            if (
                !runtime.disposed &&
                result?.saved &&
                runtime.cachedSnapshot !== null &&
                runtime.cachedVaultEpoch === targetEpoch
            ) {
                const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
                if (!isUnsafeObjectKey(pluginId)) {
                    nextPlugins[pluginId] = { data: cloned.value, updatedUtc: null, version };
                }
                runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
            }
            return Boolean(result?.saved);
        },
    });
}

/**
 * Captures the current Shell layout payload including desktop panel widths.
 * @param {import("./shell_session_restore.js").SessionRuntimeState} runtime Mutable session state.
 * @param {import("./shell_session_restore.js").SessionRestoreDeps} deps Coordinator dependencies.
 * @returns {{ activeSideViews: Record<string, { left: string | null, right: string | null }>, activeViewportId: string | null, activeViewportPluginId: string | null, panelWidths: { left: number, right: number } | null }}
 */
function captureShellData(runtime, deps) {
    const { findViewport, isCompactViewport, panelResizeController, state } = deps;
    const activeViewport = findViewport(state.activeViewportId);
    const activeSideViews = buildActiveSideViewsSnapshot(state);
    let panelWidths = null;
    if (!isCompactViewport()) {
        const currentWidths = {
            left: panelResizeController.getPanelWidth("left"),
            right: panelResizeController.getPanelWidth("right"),
        };
        runtime.preservedDesktopPanelWidths = currentWidths;
        panelWidths = currentWidths;
    } else if (runtime.preservedDesktopPanelWidths !== null) {
        panelWidths = { ...runtime.preservedDesktopPanelWidths };
    }
    return {
        activeSideViews,
        activeViewportId: activeViewport?.id ?? null,
        activeViewportPluginId: activeViewport?.pluginId ?? null,
        panelWidths,
    };
}

/**
 * Drains pending Shell and plugin dirty flags into a single atomic batch payload, or returns `null`.
 * @param {import("./shell_session_restore.js").SessionRuntimeState} runtime Mutable session state.
 * @param {import("./shell_session_restore.js").SessionRestoreDeps} deps Coordinator dependencies.
 * @returns {WorkspaceStateBatchUpdate | null}
 */
function collectPendingBatch(runtime, deps) {
    const { logPluginWarning, state } = deps;
    const shouldSendShell = runtime.dirtyShell;
    const pluginIds = [...runtime.dirtyPlugins];
    runtime.dirtyShell = false;
    runtime.dirtyPlugins.clear();

    /** @type {WorkspaceStatePayload | null} */
    const shellPayload = shouldSendShell
        ? { data: captureShellData(runtime, deps), version: SHELL_WORKSPACE_STATE_VERSION }
        : null;
    /** @type {Record<string, WorkspaceStatePayload>} */
    const pluginPayloads = {};
    let pluginCount = 0;

    for (const pluginId of pluginIds) {
        if (!runtime.pendingManualPayloads.has(pluginId) && !isPluginLoadedAndActive(state, pluginId)) {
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
            pluginCount += 1;
        }
    }
    if (shellPayload === null && pluginCount === 0) {
        return null;
    }
    return {
        expectedVaultEpoch: state.activeVaultEpoch,
        plugins: pluginCount > 0 ? pluginPayloads : undefined,
        shell: shellPayload,
    };
}
