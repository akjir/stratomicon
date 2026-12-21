// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * App Shell workspace and plugin session state coordinator.
 *
 * Manages debounced batch persistence, vault-epoch safety, fault-tolerant shell and plugin state
 * restoration, desktop side-panel width preservation, and sandboxed `context.state` capabilities.
 */

import { isPluginActive } from "./shell_dom.js";

export const DEFAULT_SESSION_STATE_DEBOUNCE_MS = 450;
export const SHELL_WORKSPACE_STATE_VERSION = 1;

const MAX_PLUGIN_STATE_VERSION = 1_000_000;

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

    /** @type {Map<string, any>} */
    const providers = new Map();
    /** @type {Set<string>} */
    const dirtyPlugins = new Set();
    /** @type {Map<string, WorkspaceStatePayload>} */
    const pendingManualPayloads = new Map();

    let enabled = state.restoreWorkspaceState !== false;
    let cachedSnapshot = null;
    let cachedVaultEpoch = -1;
    let dirtyShell = false;
    let preservedDesktopPanelWidths = null;
    let pendingShellViewportData = null;
    let restoreDepth = 0;
    let activatingVault = false;
    let debounceTimer = null;
    let inFlightFlush = null;
    let queuedFlush = null;
    let queuedFlushKeepalive = false;
    let disposed = false;

    const isRestoring = () => restoreDepth > 0;

    const clearDebounceTimer = () => {
        if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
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

    const scheduleFlush = () => {
        if (disposed || !enabled || state.vaultSnapshot === null) {
            return;
        }
        clearDebounceTimer();
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void flush();
        }, debounceMs);
    };

    const markShellDirty = () => {
        if (disposed || !enabled || isRestoring() || state.vaultSnapshot === null) {
            return;
        }
        dirtyShell = true;
        scheduleFlush();
    };

    const markPluginDirty = (pluginId) => {
        if (disposed || !enabled || isRestoring() || state.vaultSnapshot === null) {
            return;
        }
        dirtyPlugins.add(pluginId);
        scheduleFlush();
    };

    const captureShellData = () => {
        const activeViewport = findViewport(state.activeViewportId);
        const activeSideViews = buildActiveSideViewsSnapshot(state);
        let panelWidths = null;
        if (!isCompactViewport()) {
            const currentWidths = {
                left: panelResizeController.getPanelWidth("left"),
                right: panelResizeController.getPanelWidth("right"),
            };
            preservedDesktopPanelWidths = currentWidths;
            panelWidths = currentWidths;
        } else if (preservedDesktopPanelWidths !== null) {
            panelWidths = { ...preservedDesktopPanelWidths };
        }
        return {
            activeSideViews,
            activeViewportId: activeViewport?.id ?? null,
            activeViewportPluginId: activeViewport?.pluginId ?? null,
            panelWidths,
        };
    };

    const collectPendingBatch = () => {
        const shouldSendShell = dirtyShell;
        const pluginIds = [...dirtyPlugins];
        dirtyShell = false;
        dirtyPlugins.clear();

        /** @type {WorkspaceStatePayload | null} */
        const shellPayload = shouldSendShell
            ? { data: captureShellData(), version: SHELL_WORKSPACE_STATE_VERSION }
            : null;
        /** @type {Record<string, WorkspaceStatePayload>} */
        const pluginPayloads = {};
        let pluginCount = 0;

        for (const pluginId of pluginIds) {
            if (!pendingManualPayloads.has(pluginId) && !isPluginLoadedAndActive(state, pluginId)) {
                continue;
            }
            const captured = captureSinglePluginPayload(
                pluginId,
                providers,
                pendingManualPayloads,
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
    };

    const updateCacheFromBatch = (persistedBatch, targetEpoch) => {
        if (cachedSnapshot === null || cachedVaultEpoch !== targetEpoch) {
            return;
        }
        if (persistedBatch.shell) {
            cachedSnapshot = {
                ...cachedSnapshot,
                shell: {
                    data: persistedBatch.shell.data,
                    updatedUtc: null,
                    version: persistedBatch.shell.version,
                },
            };
        }
        if (persistedBatch.plugins && Object.keys(persistedBatch.plugins).length > 0) {
            const nextPlugins = cloneNullPrototypePluginMap(cachedSnapshot.plugins);
            for (const [pluginId, payload] of Object.entries(persistedBatch.plugins)) {
                if (isUnsafeObjectKey(pluginId)) {
                    continue;
                }
                nextPlugins[pluginId] = {
                    data: payload.data,
                    updatedUtc: null,
                    version: payload.version,
                };
            }
            cachedSnapshot = { ...cachedSnapshot, plugins: nextPlugins };
        }
    };

    const executeFlush = async (keepalive = false) => {
        clearDebounceTimer();
        if (!enabled || state.vaultSnapshot === null || !state.transport) {
            dirtyShell = false;
            dirtyPlugins.clear();
            pendingManualPayloads.clear();
            return false;
        }
        const batch = collectPendingBatch();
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
            updateCacheFromBatch(
                { plugins: outcome.savedPlugins, shell: outcome.savedShell },
                targetEpoch
            );
        }
        return outcome.savedAny;
    };

    const startFlush = (keepalive) => {
        const current = executeFlush(keepalive);
        inFlightFlush = current;
        return current.finally(() => {
            if (inFlightFlush === current) {
                inFlightFlush = null;
            }
        });
    };

    const flush = (flushOptions = {}) => {
        clearDebounceTimer();
        const keepalive = Boolean(flushOptions?.keepalive);
        if (inFlightFlush !== null) {
            queuedFlushKeepalive = queuedFlushKeepalive || keepalive;
            if (queuedFlush === null) {
                const prior = inFlightFlush;
                const nextRun = prior
                    .catch(() => false)
                    .then(() => {
                        if (queuedFlush === nextRun) {
                            queuedFlush = null;
                        }
                        const nextKeepalive = queuedFlushKeepalive;
                        queuedFlushKeepalive = false;
                        return startFlush(nextKeepalive);
                    });
                queuedFlush = nextRun;
            }
            return queuedFlush;
        }
        return startFlush(keepalive);
    };

    const runProviderReset = async (pluginId, provider) => {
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
    };

    const handleBrokenPluginState = async (pluginId, provider, targetEpoch, reason, error) => {
        const fields = error
            ? { error: formatSessionStateError(error), reason }
            : { reason };
        logPluginWarning(pluginId, "plugin.session_state.restore_failed", fields);
        await runProviderReset(pluginId, provider);
        if (cachedSnapshot?.plugins && Object.hasOwn(cachedSnapshot.plugins, pluginId)) {
            const nextPlugins = cloneNullPrototypePluginMap(cachedSnapshot.plugins);
            delete nextPlugins[pluginId];
            cachedSnapshot = { ...cachedSnapshot, plugins: nextPlugins };
        }
        if (typeof state.transport?.pluginClearWorkspaceState === "function") {
            try {
                await state.transport.pluginClearWorkspaceState(pluginId, targetEpoch);
            } catch {
                // Keep default UI active even if clearing a broken state entry fails transiently.
            }
        }
    };

    const restorePlugin = async (pluginId) => {
        const provider = providers.get(pluginId);
        if (!provider || !provider.isAlive() || disposed || state.vaultSnapshot === null) {
            return false;
        }
        const targetEpoch = state.activeVaultEpoch;
        if (provider.restoredVaultEpoch === targetEpoch) {
            return provider.lastRestoreSucceeded;
        }
        provider.restoredVaultEpoch = targetEpoch;
        provider.lastRestoreSucceeded = false;

        const entry =
            enabled &&
            cachedVaultEpoch === targetEpoch &&
            cachedSnapshot?.plugins &&
            Object.hasOwn(cachedSnapshot.plugins, pluginId)
                ? cachedSnapshot.plugins[pluginId]
                : null;

        restoreDepth += 1;
        try {
            if (!enabled || !isValidWorkspaceStateEntry(entry)) {
                await runProviderReset(pluginId, provider);
                return false;
            }
            const cloned = cloneJsonValue(entry.data);
            if (!cloned.ok) {
                await handleBrokenPluginState(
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
            if (disposed || !provider.isAlive() || state.activeVaultEpoch !== targetEpoch) {
                return false;
            }
            if (outcome === false) {
                await handleBrokenPluginState(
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
            if (!disposed && provider.isAlive() && state.activeVaultEpoch === targetEpoch) {
                await handleBrokenPluginState(
                    pluginId,
                    provider,
                    targetEpoch,
                    "restore_threw",
                    error
                );
            }
            return false;
        } finally {
            restoreDepth = Math.max(0, restoreDepth - 1);
        }
    };

    const applyShellLayoutState = () => {
        restoreDepth += 1;
        try {
            preservedDesktopPanelWidths = null;
            pendingShellViewportData = null;
            panelResizeController.resetPanelWidths();
            state.activeLeftViewsByPlugin.clear();
            state.activeRightViewsByPlugin.clear();

            const entry = enabled ? (cachedSnapshot?.shell ?? null) : null;
            if (!enabled || entry === null) {
                syncActivePluginSurfaces();
                return;
            }
            if (
                !isValidWorkspaceStateEntry(entry) ||
                entry.version !== SHELL_WORKSPACE_STATE_VERSION ||
                !isPlainRecord(entry.data)
            ) {
                logUiWarning("shell.session_state.invalid_shell_state", {
                    version: String(entry?.version ?? ""),
                });
                syncActivePluginSurfaces();
                return;
            }

            const shellData = /** @type {Record<string, any>} */ (entry.data);
            applySavedPanelWidths(shellData.panelWidths, {
                isCompactViewport,
                panelResizeController,
                setPreservedWidths: (widths) => {
                    preservedDesktopPanelWidths = widths;
                },
            });
            applySavedSideViews(state, shellData.activeSideViews);
            pendingShellViewportData = shellData;
            syncActivePluginSurfaces();
        } finally {
            restoreDepth = Math.max(0, restoreDepth - 1);
        }
    };

    const applySavedShellViewport = () => {
        const shellData = pendingShellViewportData;
        pendingShellViewportData = null;
        restoreDepth += 1;
        try {
            if (!enabled || shellData === null) {
                activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
                syncActivePluginSurfaces();
                return;
            }
            applySavedViewport(shellData, {
                activateDefaultViewport,
                activateViewport,
                findViewport,
                logUiWarning,
                state,
            });
            syncActivePluginSurfaces();
        } finally {
            restoreDepth = Math.max(0, restoreDepth - 1);
        }
    };

    const prepareForOpenVault = async () => {
        clearDebounceTimer();
        dirtyShell = false;
        dirtyPlugins.clear();
        pendingManualPayloads.clear();
        pendingShellViewportData = null;
        activatingVault = true;
        const targetEpoch = state.activeVaultEpoch;

        for (const provider of providers.values()) {
            provider.restoredVaultEpoch = -1;
            provider.lastRestoreSucceeded = false;
        }

        const snapshot = await loadWorkspaceSnapshotFromTransport(
            state.transport,
            state.restoreWorkspaceState,
            targetEpoch,
            logUiWarning
        );
        if (disposed || state.activeVaultEpoch !== targetEpoch) {
            activatingVault = false;
            return;
        }
        enabled = Boolean(snapshot.enabled);
        state.restoreWorkspaceState = enabled;
        cachedSnapshot = snapshot;
        cachedVaultEpoch = targetEpoch;
        settingsController.setRestoreWorkspaceState?.(enabled, state.vaultSnapshot !== null);
        applyShellLayoutState();
    };

    const restoreAllPendingPlugins = async () => {
        activatingVault = false;
        if (disposed || state.vaultSnapshot === null) {
            return;
        }
        const targetEpoch = state.activeVaultEpoch;
        const pluginIds = [...providers.keys()];
        for (const pluginId of pluginIds) {
            await restorePlugin(pluginId);
        }
        if (disposed || state.vaultSnapshot === null || state.activeVaultEpoch !== targetEpoch) {
            return;
        }
        applySavedShellViewport();
    };

    const captureAndFlushAll = async () => {
        if (disposed || !enabled || state.vaultSnapshot === null) {
            return false;
        }
        dirtyShell = true;
        for (const [pluginId, provider] of providers.entries()) {
            if (provider.isAlive()) {
                dirtyPlugins.add(pluginId);
            }
        }
        return flush({ immediate: true });
    };

    const setEnabled = (nextEnabled) => {
        const normalized = Boolean(nextEnabled);
        const wasEnabled = enabled;
        enabled = normalized;
        state.restoreWorkspaceState = normalized;
        if (!normalized) {
            clearDebounceTimer();
            dirtyShell = false;
            dirtyPlugins.clear();
            pendingManualPayloads.clear();
            pendingShellViewportData = null;
            cachedSnapshot = null;
            cachedVaultEpoch = -1;
        } else if (
            state.vaultSnapshot !== null &&
            (cachedSnapshot === null || cachedVaultEpoch !== state.activeVaultEpoch)
        ) {
            cachedSnapshot = createEmptyWorkspaceSnapshot(true, state.activeVaultEpoch);
            cachedVaultEpoch = state.activeVaultEpoch;
        }
        settingsController.setRestoreWorkspaceState?.(normalized, state.vaultSnapshot !== null);
        if (wasEnabled !== normalized) {
            emit("session-state:changed", { enabled: normalized });
        }
    };

    const clearVaultContext = () => {
        clearDebounceTimer();
        dirtyShell = false;
        dirtyPlugins.clear();
        pendingManualPayloads.clear();
        pendingShellViewportData = null;
        cachedSnapshot = null;
        cachedVaultEpoch = -1;
        preservedDesktopPanelWidths = null;
        activatingVault = false;
        for (const provider of providers.values()) {
            provider.restoredVaultEpoch = -1;
            provider.lastRestoreSucceeded = false;
        }
    };

    const resetSavedState = async () => {
        clearDebounceTimer();
        dirtyShell = false;
        dirtyPlugins.clear();
        pendingManualPayloads.clear();
        pendingShellViewportData = null;
        preservedDesktopPanelWidths = null;
        if (cachedSnapshot !== null) {
            cachedSnapshot = {
                ...cachedSnapshot,
                plugins: createNullPrototypePluginMap(),
                shell: null,
            };
        }
        const cleared =
            typeof state.transport?.clearWorkspaceState === "function"
                ? Boolean((await state.transport.clearWorkspaceState())?.saved)
                : true;
        restoreDepth += 1;
        try {
            panelResizeController.resetPanelWidths();
            state.activeLeftViewsByPlugin.clear();
            state.activeRightViewsByPlugin.clear();
            for (const [pluginId, provider] of [...providers.entries()]) {
                if (provider.isAlive()) {
                    await runProviderReset(pluginId, provider);
                }
            }
            activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
            syncActivePluginSurfaces();
        } finally {
            restoreDepth = Math.max(0, restoreDepth - 1);
        }
        return cleared;
    };

    const createPluginStateApi = (plugin, registrationDisposers, isAlive) => {
        const pluginId = plugin.id;
        const isCore = plugin.origin === "core";

        return Object.freeze({
            async clear() {
                if (!isAlive() || disposed || state.vaultSnapshot === null) {
                    return false;
                }
                dirtyPlugins.delete(pluginId);
                pendingManualPayloads.delete(pluginId);
                if (cachedSnapshot?.plugins && Object.hasOwn(cachedSnapshot.plugins, pluginId)) {
                    const nextPlugins = cloneNullPrototypePluginMap(cachedSnapshot.plugins);
                    delete nextPlugins[pluginId];
                    cachedSnapshot = { ...cachedSnapshot, plugins: nextPlugins };
                }
                if (typeof state.transport?.pluginClearWorkspaceState !== "function") {
                    return false;
                }
                const result = await state.transport.pluginClearWorkspaceState(
                    pluginId,
                    state.activeVaultEpoch
                );
                return Boolean(result?.saved);
            },
            isEnabled: () => enabled,
            async load() {
                if (!isAlive() || disposed || !enabled || state.vaultSnapshot === null) {
                    return null;
                }
                if (cachedSnapshot !== null && cachedVaultEpoch === state.activeVaultEpoch) {
                    const cachedEntry =
                        cachedSnapshot.plugins && Object.hasOwn(cachedSnapshot.plugins, pluginId)
                            ? cachedSnapshot.plugins[pluginId]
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
                if (!isAlive() || disposed) {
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
                        typeof provider.resetToDefault === "function"
                            ? provider.resetToDefault
                            : null,
                    restore: provider.restore,
                    restoredVaultEpoch: -1,
                    version: normalizeEntryVersion(provider.version),
                };
                providers.set(pluginId, record);

                let unregistered = false;
                const unregister = () => {
                    if (unregistered) {
                        return;
                    }
                    unregistered = true;
                    if (providers.get(pluginId) === record) {
                        providers.delete(pluginId);
                    }
                    dirtyPlugins.delete(pluginId);
                    pendingManualPayloads.delete(pluginId);
                    registrationDisposers.delete(unregister);
                };
                registrationDisposers.add(unregister);

                const autoRestore = provider.autoRestore !== false;
                if (
                    autoRestore &&
                    !activatingVault &&
                    state.vaultSnapshot !== null &&
                    cachedSnapshot !== null &&
                    cachedVaultEpoch === state.activeVaultEpoch
                ) {
                    queueMicrotask(() => {
                        if (!unregistered && !disposed && isAlive()) {
                            void restorePlugin(pluginId);
                        }
                    });
                }
                return unregister;
            },
            runRestore() {
                if (!isAlive()) {
                    return Promise.resolve(false);
                }
                return restorePlugin(pluginId);
            },
            async save(data, saveOptions = {}) {
                if (!isAlive() || disposed || !enabled || state.vaultSnapshot === null) {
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
                    pendingManualPayloads.set(pluginId, { data: cloned.value, version });
                    markPluginDirty(pluginId);
                    return true;
                }
                if (typeof state.transport?.pluginSaveWorkspaceState !== "function") {
                    return false;
                }
                const targetEpoch = state.activeVaultEpoch;
                const result = await state.transport.pluginSaveWorkspaceState(
                    pluginId,
                    version,
                    cloned.value,
                    targetEpoch
                );
                if (result?.saved && cachedSnapshot !== null && cachedVaultEpoch === targetEpoch) {
                    const nextPlugins = cloneNullPrototypePluginMap(cachedSnapshot.plugins);
                    if (!isUnsafeObjectKey(pluginId)) {
                        nextPlugins[pluginId] = { data: cloned.value, updatedUtc: null, version };
                    }
                    cachedSnapshot = {
                        ...cachedSnapshot,
                        plugins: nextPlugins,
                    };
                }
                return Boolean(result?.saved);
            },
        });
    };

    return {
        captureAndFlushAll,
        clearVaultContext,
        createPluginStateApi,
        dispose() {
            if (disposed) {
                return;
            }
            const finalBatch =
                enabled &&
                state.vaultSnapshot !== null &&
                state.transport !== null &&
                (dirtyShell || dirtyPlugins.size > 0)
                    ? collectPendingBatch()
                    : null;
            const finalTransport = state.transport;
            const priorFlush = queuedFlush ?? inFlightFlush;
            disposed = true;
            clearDebounceTimer();
            dirtyShell = false;
            dirtyPlugins.clear();
            pendingManualPayloads.clear();
            pendingShellViewportData = null;
            providers.clear();
            cachedSnapshot = null;
            cachedVaultEpoch = -1;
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
        hasPendingChanges: () => dirtyShell || dirtyPlugins.size > 0,
        isEnabled: () => enabled,
        markShellDirty,
        prepareForOpenVault,
        resetSavedState,
        restoreAllPendingPlugins,
        setEnabled,
    };
}

/**
 * Invokes `activateDefaultViewport()` defensively so startup never fails even if a viewport throws.
 * @param {(excludedViewportId?: string | null) => boolean} activateDefaultViewport Fallback activator.
 * @param {(eventName: string, fields: Record<string, unknown>) => void} logUiWarning Diagnostic logger.
 */
function activateDefaultViewportSafely(activateDefaultViewport, logUiWarning) {
    try {
        activateDefaultViewport();
    } catch (error) {
        logUiWarning("shell.session_state.default_viewport_failed", {
            error: formatSessionStateError(error),
        });
    }
}

/**
 * Restores desktop panel widths clamped to container bounds while skipping compact/Android layouts.
 * @param {unknown} rawPanelWidths Candidate saved `{ left, right }` widths.
 * @param {{ isCompactViewport: () => boolean, panelResizeController: { clampToContainer: () => void, setPanelWidth: (side: "left" | "right", width: number) => number }, setPreservedWidths: (widths: { left: number, right: number }) => void }} context Width apply context.
 */
function applySavedPanelWidths(rawPanelWidths, context) {
    if (!isPlainRecord(rawPanelWidths)) {
        return;
    }
    const leftWidth = rawPanelWidths.left;
    const rightWidth = rawPanelWidths.right;
    const hasLeft = typeof leftWidth === "number" && Number.isFinite(leftWidth);
    const hasRight = typeof rightWidth === "number" && Number.isFinite(rightWidth);
    if (!hasLeft && !hasRight) {
        return;
    }
    if (hasLeft && hasRight) {
        context.setPreservedWidths({
            left: Math.round(leftWidth),
            right: Math.round(rightWidth),
        });
    }
    if (context.isCompactViewport()) {
        return;
    }
    if (hasLeft) {
        context.panelResizeController.setPanelWidth("left", leftWidth);
    }
    if (hasRight) {
        context.panelResizeController.setPanelWidth("right", rightWidth);
    }
    context.panelResizeController.clampToContainer();
}

/**
 * Restores active left and right side-panel view IDs only for currently active plugins and registered views.
 * @param {ShellHostState} state Shared shell host state.
 * @param {unknown} rawActiveSideViews Candidate saved side-view map.
 */
function applySavedSideViews(state, rawActiveSideViews) {
    if (!isPlainRecord(rawActiveSideViews)) {
        return;
    }
    for (const [pluginId, rawEntry] of Object.entries(rawActiveSideViews)) {
        if (!isPlainRecord(rawEntry) || !isPluginLoadedAndActive(state, pluginId)) {
            continue;
        }
        if (
            typeof rawEntry.left === "string" &&
            state.leftViews.some((view) => view.pluginId === pluginId && view.id === rawEntry.left)
        ) {
            state.activeLeftViewsByPlugin.set(pluginId, rawEntry.left);
        }
        if (
            typeof rawEntry.right === "string" &&
            state.rightViews.some(
                (view) => view.pluginId === pluginId && view.id === rawEntry.right
            )
        ) {
            state.activeRightViewsByPlugin.set(pluginId, rawEntry.right);
        }
    }
}

/**
 * Restores the previously active viewport or falls back deterministically to the default viewport.
 * @param {Record<string, any>} shellData Validated Shell state data object.
 * @param {{ activateDefaultViewport: (excludedViewportId?: string | null) => boolean, activateViewport: (viewportId: string) => boolean, findViewport: (viewportId: string | null) => ShellViewportEntry | null, logUiWarning: (eventName: string, fields: Record<string, unknown>) => void, state: ShellHostState }} context Viewport restore context.
 */
function applySavedViewport(shellData, context) {
    const { activateDefaultViewport, activateViewport, findViewport, logUiWarning, state } = context;
    const viewportId =
        typeof shellData.activeViewportId === "string" && shellData.activeViewportId.length > 0
            ? shellData.activeViewportId
            : null;
    if (viewportId === null) {
        activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
        return;
    }
    const target = findViewport(viewportId);
    const savedPluginId =
        typeof shellData.activeViewportPluginId === "string" &&
        shellData.activeViewportPluginId.length > 0
            ? shellData.activeViewportPluginId
            : null;
    const fallbackReason = resolveViewportFallbackReason(target, savedPluginId, state);
    if (fallbackReason !== null) {
        logUiWarning("shell.session_state.viewport_fallback", {
            reason: fallbackReason,
            viewport_id: viewportId,
        });
        activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
        return;
    }
    try {
        if (activateViewport(target.id)) {
            return;
        }
        logUiWarning("shell.session_state.viewport_fallback", {
            reason: "activate_returned_false",
            viewport_id: viewportId,
        });
    } catch (error) {
        logUiWarning("shell.session_state.viewport_fallback", {
            error: formatSessionStateError(error),
            reason: "mount_threw",
            viewport_id: viewportId,
        });
    }
    activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
}

/**
 * Collects per-plugin active left and right panel view selections for serialization.
 * @param {ShellHostState} state Shared shell host state.
 * @returns {Record<string, { left: string | null, right: string | null }>}
 */
function buildActiveSideViewsSnapshot(state) {
    /** @type {Record<string, { left: string | null, right: string | null }>} */
    const snapshot = {};
    const pluginIds = new Set([
        ...state.activeLeftViewsByPlugin.keys(),
        ...state.activeRightViewsByPlugin.keys(),
    ]);
    for (const pluginId of pluginIds) {
        if (!isPluginLoadedAndActive(state, pluginId)) {
            continue;
        }
        snapshot[pluginId] = {
            left: state.activeLeftViewsByPlugin.get(pluginId) ?? null,
            right: state.activeRightViewsByPlugin.get(pluginId) ?? null,
        };
    }
    return snapshot;
}

/**
 * Captures and JSON-validates one dirty plugin's state payload without propagating plugin errors.
 * @param {string} pluginId Target plugin identifier.
 * @param {Map<string, any>} providers Registered provider map.
 * @param {Map<string, WorkspaceStatePayload>} pendingManualPayloads Deferred manual save map.
 * @param {(pluginId: string, eventName: string, fields: Record<string, unknown>) => void} logPluginWarning Logger callback.
 * @returns {WorkspaceStatePayload | null}
 */
function captureSinglePluginPayload(pluginId, providers, pendingManualPayloads, logPluginWarning) {
    if (pendingManualPayloads.has(pluginId)) {
        const manual = pendingManualPayloads.get(pluginId);
        pendingManualPayloads.delete(pluginId);
        return manual ?? null;
    }
    const provider = providers.get(pluginId);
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
            logPluginWarning(pluginId, "plugin.session_state.capture_failed", {
                reason: "non_serializable_data",
            });
            return null;
        }
        return { data: cloned.value, version: provider.version };
    } catch (error) {
        logPluginWarning(pluginId, "plugin.session_state.capture_failed", {
            error: formatSessionStateError(error),
            reason: "capture_threw",
        });
        return null;
    }
}

/**
 * Validates JSON serializability and deep-clones `value` into pure JSON data.
 * @param {unknown} value Candidate JSON value.
 * @returns {{ ok: boolean, value: unknown }}
 */
function cloneJsonValue(value) {
    if (value === undefined) {
        return { ok: false, value: null };
    }
    try {
        const encoded = JSON.stringify(value);
        if (typeof encoded !== "string") {
            return { ok: false, value: null };
        }
        return { ok: true, value: JSON.parse(encoded) };
    } catch {
        return { ok: false, value: null };
    }
}

/**
 * Clones a plugin workspace state entry map into a null-prototype dictionary, filtering unsafe keys.
 * @param {unknown} source Candidate plugin entry map.
 * @returns {Record<string, WorkspaceStateEntry>}
 */
function cloneNullPrototypePluginMap(source) {
    const map = createNullPrototypePluginMap();
    if (!isPlainRecord(source)) {
        return map;
    }
    for (const [key, value] of Object.entries(source)) {
        if (!isUnsafeObjectKey(key)) {
            map[key] = /** @type {WorkspaceStateEntry} */ (value);
        }
    }
    return map;
}

/**
 * Creates an empty null-prototype workspace state snapshot for `targetEpoch`.
 * @param {boolean} isEnabled Effective `restore_workspace_state` flag.
 * @param {number} targetEpoch Active vault epoch.
 * @returns {WorkspaceStateSnapshot}
 */
function createEmptyWorkspaceSnapshot(isEnabled, targetEpoch) {
    return {
        enabled: isEnabled,
        plugins: createNullPrototypePluginMap(),
        shell: null,
        vaultEpoch: targetEpoch,
        vaultId: null,
    };
}

/**
 * Creates an empty null-prototype map for per-plugin workspace state entries.
 * @returns {Record<string, WorkspaceStateEntry>}
 */
function createNullPrototypePluginMap() {
    return Object.create(null);
}

/**
 * Formats an unknown error cleanly into a short diagnostic string.
 * @param {unknown} error Caught rejection or exception.
 * @returns {string}
 */
function formatSessionStateError(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "unknown_error";
}

/**
 * Returns true when `value` is a non-null plain object record.
 * @param {unknown} value Candidate object value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns true when `pluginId` is currently loaded and active according to shell descriptors.
 * @param {ShellHostState} state Shared shell host state.
 * @param {string} pluginId Plugin identifier.
 * @returns {boolean}
 */
function isPluginLoadedAndActive(state, pluginId) {
    const descriptor = state.pluginDescriptors.get(pluginId);
    if (descriptor) {
        return isPluginActive(descriptor);
    }
    return state.loadedPlugins.has(pluginId);
}

/**
 * Returns true when `key` is a reserved JavaScript prototype property name.
 * @param {string} key Candidate object property name.
 * @returns {boolean}
 */
function isUnsafeObjectKey(key) {
    return key === "__proto__" || key === "constructor" || key === "prototype";
}

/**
 * Returns true when `error` signals that the active vault closed or changed epoch.
 * @param {unknown} error Caught transport rejection.
 * @returns {boolean}
 */
function isVaultLifecycleAbortError(error) {
    const code =
        typeof error === "object" && error !== null && "code" in error
            ? /** @type {{ code?: unknown }} */ (error).code
            : null;
    return code === "stale_vault_epoch" || code === "vault_not_open";
}

/**
 * Returns true when `entry` is a well-formed workspace state entry with a positive integer version.
 * @param {unknown} entry Candidate entry DTO.
 * @returns {entry is WorkspaceStateEntry}
 */
function isValidWorkspaceStateEntry(entry) {
    return (
        isPlainRecord(entry) &&
        Number.isInteger(/** @type {any} */ (entry).version) &&
        /** @type {any} */ (entry).version >= 1 &&
        /** @type {any} */ (entry).version <= MAX_PLUGIN_STATE_VERSION &&
        "data" in entry
    );
}

/**
 * Loads the active vault's workspace state snapshot defensively from the backend transport.
 * @param {StratomiconTransport | null} transport Active backend transport.
 * @param {boolean} fallbackEnabled Fallback enabled flag when backend endpoint is absent.
 * @param {number} targetEpoch Active vault epoch.
 * @param {(eventName: string, fields: Record<string, unknown>) => void} logUiWarning Diagnostic logger.
 * @returns {Promise<WorkspaceStateSnapshot>}
 */
async function loadWorkspaceSnapshotFromTransport(
    transport,
    fallbackEnabled,
    targetEpoch,
    logUiWarning
) {
    if (typeof transport?.getWorkspaceState !== "function") {
        return createEmptyWorkspaceSnapshot(fallbackEnabled !== false, targetEpoch);
    }
    try {
        const snapshot = await transport.getWorkspaceState();
        if (isPlainRecord(snapshot)) {
            return {
                enabled: snapshot.enabled !== false,
                plugins: cloneNullPrototypePluginMap(snapshot.plugins),
                shell: isValidWorkspaceStateEntry(snapshot.shell) ? snapshot.shell : null,
                vaultEpoch: Number.isFinite(snapshot.vaultEpoch) ? snapshot.vaultEpoch : targetEpoch,
                vaultId: typeof snapshot.vaultId === "string" ? snapshot.vaultId : null,
            };
        }
    } catch (error) {
        logUiWarning("shell.session_state.load_failed", {
            error: formatSessionStateError(error),
        });
    }
    return createEmptyWorkspaceSnapshot(fallbackEnabled !== false, targetEpoch);
}

/**
 * Normalizes a positive integer state schema version, falling back to `1`.
 * @param {unknown} rawVersion Candidate schema version number.
 * @returns {number}
 */
function normalizeEntryVersion(rawVersion) {
    if (
        typeof rawVersion === "number" &&
        Number.isInteger(rawVersion) &&
        rawVersion >= 1 &&
        rawVersion <= MAX_PLUGIN_STATE_VERSION
    ) {
        return rawVersion;
    }
    return 1;
}

/**
 * Persists a prepared batch update atomically, isolating individual Shell and plugin slices if
 * one invalid, inactive, or oversized plugin causes the combined batch write to fail.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {WorkspaceStateBatchUpdate} batch Prepared batch payload.
 * @param {{ keepalive: boolean, logPluginWarning: (pluginId: string, eventName: string, fields: Record<string, unknown>) => void, logUiWarning: (eventName: string, fields: Record<string, unknown>) => void }} options Persistence callbacks and options.
 * @returns {Promise<{ savedAny: boolean, savedPlugins: Record<string, WorkspaceStatePayload>, savedShell: WorkspaceStatePayload | null }>}
 */
async function persistBatchToTransport(transport, batch, options) {
    const { keepalive, logPluginWarning, logUiWarning } = options;
    const requestOptions = keepalive ? { keepalive: true } : undefined;
    if (typeof transport.saveWorkspaceStateBatch === "function") {
        try {
            const result = await transport.saveWorkspaceStateBatch(batch, requestOptions);
            if (!result?.saved) {
                return { savedAny: false, savedPlugins: {}, savedShell: null };
            }
            return {
                savedAny: true,
                savedPlugins: batch.plugins ?? {},
                savedShell: batch.shell ?? null,
            };
        } catch (error) {
            if (isVaultLifecycleAbortError(error)) {
                return { savedAny: false, savedPlugins: {}, savedShell: null };
            }
            logUiWarning("shell.session_state.batch_fallback", {
                error: formatSessionStateError(error),
            });
            return persistEntriesIndividually(
                transport,
                batch,
                requestOptions,
                logPluginWarning,
                logUiWarning
            );
        }
    }
    return persistEntriesIndividually(
        transport,
        batch,
        requestOptions,
        logPluginWarning,
        logUiWarning
    );
}

/**
 * Persists Shell and each plugin slice independently so one faulty plugin cannot block sibling saves.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {WorkspaceStateBatchUpdate} batch Prepared batch payload.
 * @param {{ keepalive?: boolean } | undefined} requestOptions Optional transport request options.
 * @param {(pluginId: string, eventName: string, fields: Record<string, unknown>) => void} logPluginWarning Plugin logger.
 * @param {(eventName: string, fields: Record<string, unknown>) => void} logUiWarning Shell logger.
 * @returns {Promise<{ savedAny: boolean, savedPlugins: Record<string, WorkspaceStatePayload>, savedShell: WorkspaceStatePayload | null }>}
 */
async function persistEntriesIndividually(
    transport,
    batch,
    requestOptions,
    logPluginWarning,
    logUiWarning
) {
    /** @type {Record<string, WorkspaceStatePayload>} */
    const savedPlugins = {};
    /** @type {WorkspaceStatePayload | null} */
    let savedShell = null;
    let savedAny = false;

    if (batch.shell) {
        try {
            const shellResult = await persistSingleShellSlice(transport, batch, requestOptions);
            if (shellResult) {
                savedShell = batch.shell;
                savedAny = true;
            }
        } catch (error) {
            if (isVaultLifecycleAbortError(error)) {
                return { savedAny, savedPlugins, savedShell };
            }
            logUiWarning("shell.session_state.save_failed", {
                error: formatSessionStateError(error),
            });
        }
    }

    if (batch.plugins) {
        for (const [pluginId, payload] of Object.entries(batch.plugins)) {
            if (!payload) {
                continue;
            }
            try {
                const pluginResult = await persistSinglePluginSlice(
                    transport,
                    pluginId,
                    payload,
                    batch.expectedVaultEpoch,
                    requestOptions
                );
                if (pluginResult) {
                    savedPlugins[pluginId] = payload;
                    savedAny = true;
                }
            } catch (error) {
                if (isVaultLifecycleAbortError(error)) {
                    return { savedAny, savedPlugins, savedShell };
                }
                logPluginWarning(pluginId, "plugin.session_state.save_failed", {
                    error: formatSessionStateError(error),
                });
            }
        }
    }
    return { savedAny, savedPlugins, savedShell };
}

/**
 * Saves one plugin workspace state slice via direct endpoint or single-entry batch fallback.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {string} pluginId Target plugin ID.
 * @param {WorkspaceStatePayload} payload Serialized plugin state payload.
 * @param {number | null | undefined} expectedVaultEpoch Expected active vault epoch.
 * @param {{ keepalive?: boolean } | undefined} requestOptions Optional request flags.
 * @returns {Promise<boolean>}
 */
async function persistSinglePluginSlice(
    transport,
    pluginId,
    payload,
    expectedVaultEpoch,
    requestOptions
) {
    if (typeof transport.pluginSaveWorkspaceState === "function") {
        const result = await transport.pluginSaveWorkspaceState(
            pluginId,
            payload.version,
            payload.data,
            expectedVaultEpoch,
            requestOptions
        );
        return Boolean(result?.saved);
    }
    if (typeof transport.saveWorkspaceStateBatch === "function") {
        const result = await transport.saveWorkspaceStateBatch(
            { expectedVaultEpoch, plugins: { [pluginId]: payload } },
            requestOptions
        );
        return Boolean(result?.saved);
    }
    return false;
}

/**
 * Saves the Shell workspace state slice via direct endpoint or single-entry batch fallback.
 * @param {StratomiconTransport} transport Active transport adapter.
 * @param {WorkspaceStateBatchUpdate} batch Source batch containing `shell`.
 * @param {{ keepalive?: boolean } | undefined} requestOptions Optional request flags.
 * @returns {Promise<boolean>}
 */
async function persistSingleShellSlice(transport, batch, requestOptions) {
    if (!batch.shell) {
        return false;
    }
    if (typeof transport.saveShellWorkspaceState === "function") {
        const result = await transport.saveShellWorkspaceState(
            batch.shell.version,
            batch.shell.data,
            batch.expectedVaultEpoch,
            requestOptions
        );
        return Boolean(result?.saved);
    }
    if (typeof transport.saveWorkspaceStateBatch === "function") {
        const result = await transport.saveWorkspaceStateBatch(
            { expectedVaultEpoch: batch.expectedVaultEpoch, shell: batch.shell },
            requestOptions
        );
        return Boolean(result?.saved);
    }
    return false;
}

/**
 * Returns a non-null fallback reason when a saved viewport target cannot be restored safely.
 * @param {ShellViewportEntry | null} target Resolved viewport entry.
 * @param {string | null} savedPluginId Optional saved owning plugin ID.
 * @param {ShellHostState} state Shared shell host state.
 * @returns {string | null}
 */
function resolveViewportFallbackReason(target, savedPluginId, state) {
    if (target === null) {
        return "viewport_not_registered";
    }
    if (!isPluginLoadedAndActive(state, target.pluginId)) {
        return "plugin_inactive";
    }
    if (savedPluginId !== null && target.pluginId !== savedPluginId) {
        return "plugin_mismatch";
    }
    if (typeof target.canRestore === "function") {
        try {
            if (target.canRestore() === false) {
                return "viewport_not_restorable";
            }
        } catch {
            return "can_restore_threw";
        }
    }
    return null;
}
