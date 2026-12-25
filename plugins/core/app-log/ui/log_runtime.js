// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Runtime state, monotonic snapshot request generation tracking, polling and debounce timers,
 * config/clear handlers, and reactive shell/core event subscriptions for the core `app-log` plugin.
 */

import { formatLogError } from "./log_filter_model.js";
import { normalizeLoggingConfig } from "./log_settings_view.js";

const LOG_REFRESH_DEBOUNCE_MS = 80;
const POLL_INTERVAL_MS = 2000;

/**
 * @typedef {{ enabled: boolean, includePlugins: boolean, level: string }} LoggingConfiguration
 * @typedef {{ sync: () => void }} SettingsSyncHandle
 * @typedef {{ clearSelection?: () => void, isMounted: () => boolean, registerPluginIds: (pluginIds: Iterable<string>) => void, render: () => void }} ViewerSyncHandle
 * @typedef {{ disposed: boolean, loggingConfiguration: LoggingConfiguration, loggingEnabled: boolean, pollTimerId: ReturnType<typeof setInterval> | null, refreshTimerId: ReturnType<typeof setTimeout> | null, snapshot: LogSnapshot | null, snapshotRequestGeneration: number }} AppLogRuntimeState
 * @typedef {{ abortCleanup: (() => void) | null, context: ShellPluginContext, disposers: Array<() => void>, emittingLoggingChanged: boolean, globalObject: StratomiconGlobalObject, pluginId: string, settingsController: SettingsSyncHandle | null, shell: Readonly<ShellPluginApi>, signal: AbortSignal | null, state: AppLogRuntimeState, transport: Readonly<ScopedPluginTransport>, viewerController: ViewerSyncHandle | null, windowTypeId: string }} AppLogRuntimeInternal
 */

/**
 * Creates the disposal-safe coordination runtime for `app-log`.
 * @param {{ context: ShellPluginContext, globalObject: StratomiconGlobalObject, windowTypeId: string }} options Runtime dependencies.
 * @returns {{ addDisposer: (disposer: () => void) => void, applyLoggingConfigSection: (loggingSection: Record<string, unknown> | null | undefined) => void, attachControllers: (controllers: { settingsController: SettingsSyncHandle, viewerController: ViewerSyncHandle }) => void, bindAbortSignal: (signal: AbortSignal | null | undefined) => void, dispose: () => void, getLoggingConfiguration: () => LoggingConfiguration, getSnapshot: () => LogSnapshot | null, handleClearLogs: () => Promise<void>, handleUpdateLoggingOption: (key: string, value: boolean | string, successMessage: string) => Promise<void>, handleViewerMounted: () => void, handleViewerRefresh: () => void, handleViewerUnmounted: () => void, isDisposed: () => boolean, isLoggingEnabled: () => boolean, readLoggingConfigSection: () => Promise<Record<string, unknown> | null>, refreshSettingsStatus: () => Promise<void>, registerEventSubscriptions: () => void, syncKnownPlugins: () => Promise<boolean> }}
 */
export function createAppLogRuntime(options) {
    /** @type {AppLogRuntimeInternal} */
    const runtime = {
        abortCleanup: null,
        context: options.context,
        disposers: [],
        emittingLoggingChanged: false,
        globalObject: options.globalObject,
        pluginId: options.context.plugin?.id ?? "app-log",
        settingsController: null,
        shell: options.context.shell,
        signal: options.context.signal ?? null,
        state: {
            disposed: false,
            loggingConfiguration: { enabled: false, includePlugins: true, level: "info" },
            loggingEnabled: false,
            pollTimerId: null,
            refreshTimerId: null,
            snapshot: null,
            snapshotRequestGeneration: 0,
        },
        transport: options.context.transport,
        viewerController: null,
        windowTypeId: options.windowTypeId,
    };

    return {
        addDisposer: (disposer) => {
            if (typeof disposer !== "function") {
                return;
            }
            if (isRuntimeDisposed(runtime)) {
                disposer();
            } else {
                runtime.disposers.push(disposer);
            }
        },
        applyLoggingConfigSection: (section) => applyLoggingConfigSection(runtime, section),
        attachControllers: ({ settingsController, viewerController }) => {
            runtime.settingsController = settingsController;
            runtime.viewerController = viewerController;
        },
        bindAbortSignal: (signal) => bindAbortSignal(runtime, signal),
        dispose: () => disposeRuntime(runtime),
        getLoggingConfiguration: () => runtime.state.loggingConfiguration,
        getSnapshot: () => runtime.state.snapshot,
        handleClearLogs: () => handleClearLogs(runtime),
        handleUpdateLoggingOption: (key, value, message) =>
            handleUpdateLoggingOption(runtime, key, value, message),
        handleViewerMounted: () => {
            if (!isRuntimeDisposed(runtime)) {
                syncPluginsThenRefresh(runtime, true);
                startPolling(runtime);
            }
        },
        handleViewerRefresh: () => syncPluginsThenRefresh(runtime, false),
        handleViewerUnmounted: () => {
            clearLogRefreshTimer(runtime);
            stopPolling(runtime);
        },
        isDisposed: () => isRuntimeDisposed(runtime),
        isLoggingEnabled: () => runtime.state.loggingEnabled,
        readLoggingConfigSection: () => readLoggingConfigSection(runtime),
        refreshSettingsStatus: () => refreshSettingsStatus(runtime),
        registerEventSubscriptions: () => {
            if (!isRuntimeDisposed(runtime)) {
                registerShellEventListeners(runtime);
                registerCoreEventListeners(runtime);
            }
        },
        syncKnownPlugins: () => syncKnownPlugins(runtime),
    };
}

/**
 * Normalizes and applies a `logging` config section to runtime state when not disposed.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @param {Record<string, unknown> | null | undefined} loggingSection Raw `logging` section.
 * @param {{ emitChanged?: boolean, refreshViewer?: boolean }} [options] Event and refresh behavior flags.
 */
function applyLoggingConfigSection(runtime, loggingSection, options = {}) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    runtime.state.loggingConfiguration = normalizeLoggingConfig(loggingSection);
    applyLoggingEnabledState(runtime, runtime.state.loggingConfiguration.enabled, options);
}

/**
 * Synchronizes ribbon visibility, polling, settings view, and viewport fallback for enabled state.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @param {boolean} nextEnabled Target logging enabled state.
 * @param {{ emitChanged?: boolean, refreshViewer?: boolean }} [options] Event and refresh behavior flags.
 */
function applyLoggingEnabledState(runtime, nextEnabled, options = {}) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    const emitChanged = options.emitChanged !== false;
    const refreshViewer = options.refreshViewer !== false;
    const normalized = Boolean(nextEnabled);
    const changed = runtime.state.loggingEnabled !== normalized;
    runtime.state.loggingEnabled = normalized;
    runtime.state.loggingConfiguration.enabled = normalized;

    if (!normalized) {
        clearLogRefreshTimer(runtime);
        stopPolling(runtime);
        runtime.state.snapshotRequestGeneration += 1;
        runtime.state.snapshot = null;
        runtime.viewerController?.clearSelection?.();
        runtime.settingsController?.sync();
        if (changed) {
            runtime.shell.refreshRibbon?.();
            if (emitChanged) {
                emitLoggingChanged(runtime);
            }
        }
        const openWindows = runtime.shell.getOpenWindows?.() ?? [];
        for (const openWindow of openWindows) {
            if (openWindow.typeId === runtime.windowTypeId) {
                void runtime.shell.closeWindow(openWindow.windowId);
            }
        }
        return;
    }

    runtime.settingsController?.sync();
    if (changed) {
        runtime.shell.refreshRibbon?.();
        if (emitChanged) {
            emitLoggingChanged(runtime);
        }
    }
    if (runtime.viewerController?.isMounted()) {
        startPolling(runtime);
        if (refreshViewer) {
            scheduleLogRefresh(runtime);
        }
    }
}

/**
 * Subscribes runtime disposal to the host plugin `AbortSignal` with `{ once: true }`.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @param {AbortSignal | null | undefined} signal Host plugin lifecycle abort signal.
 */
function bindAbortSignal(runtime, signal) {
    if (!signal) {
        return;
    }
    runtime.signal = signal;
    if (signal.aborted) {
        disposeRuntime(runtime);
        return;
    }
    if (typeof signal.addEventListener === "function") {
        const handleAbort = () => disposeRuntime(runtime);
        signal.addEventListener("abort", handleAbort, { once: true });
        runtime.abortCleanup = () => signal.removeEventListener?.("abort", handleAbort);
    }
}

/**
 * Cancels any pending debounced log refresh timer.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function clearLogRefreshTimer(runtime) {
    if (runtime.state.refreshTimerId === null) {
        return;
    }
    const timerId = runtime.state.refreshTimerId;
    runtime.state.refreshTimerId = null;
    resolveTimerHost(runtime.globalObject, "clearTimeout").clearTimeout(timerId);
}

/**
 * Idempotently disposes timers, ribbon actions, abort listener, and registered slots/listeners.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function disposeRuntime(runtime) {
    if (runtime.state.disposed) {
        return;
    }
    runtime.state.disposed = true;
    runtime.state.snapshotRequestGeneration += 1;
    runtime.abortCleanup?.();
    runtime.abortCleanup = null;
    clearLogRefreshTimer(runtime);
    stopPolling(runtime);
    for (const dispose of runtime.disposers) {
        if (typeof dispose === "function") {
            dispose();
        }
    }
    runtime.disposers.length = 0;
}

/**
 * Emits `logging:changed` once while guarding against self-reentrant listener cascades.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function emitLoggingChanged(runtime) {
    if (isRuntimeDisposed(runtime) || runtime.emittingLoggingChanged) {
        return;
    }
    runtime.emittingLoggingChanged = true;
    try {
        runtime.shell.emit?.("logging:changed", { ...runtime.state.loggingConfiguration });
    } finally {
        runtime.emittingLoggingChanged = false;
    }
}

/**
 * Clears in-memory and on-disk diagnostic logs while invalidating older in-flight snapshot reads.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @returns {Promise<void>}
 */
async function handleClearLogs(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.transport?.pluginClearLogs !== "function") {
        return;
    }
    clearLogRefreshTimer(runtime);
    runtime.state.snapshotRequestGeneration += 1;
    runtime.state.snapshot = null;
    runtime.viewerController?.clearSelection?.();
    runtime.settingsController?.sync();
    try {
        const clearedSnapshot = await runtime.transport.pluginClearLogs(runtime.pluginId);
        if (isRuntimeDisposed(runtime)) {
            return;
        }
        runtime.state.snapshotRequestGeneration += 1;
        runtime.state.snapshot = clearedSnapshot;
        runtime.viewerController?.clearSelection?.();
        runtime.viewerController?.render();
        runtime.settingsController?.sync();
        runtime.shell.notify("Cleared diagnostic log buffer and local log files.", "success");
    } catch (error) {
        if (!isRuntimeDisposed(runtime)) {
            runtime.shell.notify(formatLogError(error), "error");
        }
    }
}

/**
 * Refreshes known plugin IDs and re-renders the mounted viewer after plugin roster changes.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function handlePluginsChanged(runtime) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    void syncKnownPlugins(runtime).then(() => {
        if (!isRuntimeDisposed(runtime) && runtime.viewerController?.isMounted()) {
            runtime.viewerController.render();
        }
    });
}

/**
 * Persists a single `logging` module config option and refreshes viewer/settings state safely.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @param {string} key Logging config key.
 * @param {boolean | string} value New option value.
 * @param {string} successMessage Sentence-case status notification on success.
 * @returns {Promise<void>}
 */
async function handleUpdateLoggingOption(runtime, key, value, successMessage) {
    if (isRuntimeDisposed(runtime) || typeof runtime.context.config?.setOption !== "function") {
        return;
    }
    try {
        const updatedSection = await runtime.context.config.setOption(key, value, {
            kind: "module",
            name: "logging",
        });
        if (isRuntimeDisposed(runtime)) {
            return;
        }
        applyLoggingConfigSection(
            runtime,
            /** @type {Record<string, unknown> | null | undefined} */ (updatedSection),
            { emitChanged: false, refreshViewer: false }
        );
        if (runtime.state.loggingEnabled) {
            await refreshSnapshot(runtime, { silent: true });
            if (isRuntimeDisposed(runtime)) {
                return;
            }
        }
        runtime.settingsController?.sync();
        emitLoggingChanged(runtime);
        runtime.shell.notify(successMessage, "success");
    } catch (error) {
        if (isRuntimeDisposed(runtime)) {
            return;
        }
        runtime.shell.notify(formatLogError(error), "error");
        await refreshSettingsStatus(runtime);
    }
}

/**
 * Reloads known plugin IDs and logging configuration after a vault switch completes.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @returns {Promise<void>}
 */
async function handleVaultOpened(runtime) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    const [, section] = await Promise.all([
        syncKnownPlugins(runtime),
        readLoggingConfigSection(runtime),
    ]);
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    if (section !== null) {
        applyLoggingConfigSection(runtime, section, { refreshViewer: false });
    }
    if (runtime.state.loggingEnabled) {
        refreshIfViewerMounted(runtime);
    }
}

/**
 * Returns true when this runtime has been disposed or its host `AbortSignal` has aborted.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @returns {boolean}
 */
function isRuntimeDisposed(runtime) {
    return runtime.state.disposed || Boolean(runtime.signal?.aborted);
}

/**
 * Reads the current `logging` configuration section from core config.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function readLoggingConfigSection(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.context.config?.get !== "function") {
        return null;
    }
    try {
        const loggingSection = await runtime.context.config.get({ kind: "module", name: "logging" });
        if (isRuntimeDisposed(runtime)) {
            return null;
        }
        return /** @type {Record<string, unknown> | null} */ (loggingSection ?? null);
    } catch {
        return null;
    }
}

/**
 * Triggers a silent snapshot refresh when the runtime is active and the log viewer is mounted.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function refreshIfViewerMounted(runtime) {
    if (!isRuntimeDisposed(runtime) && runtime.viewerController?.isMounted()) {
        void refreshSnapshot(runtime, { silent: true });
    }
}

/**
 * Refreshes logging configuration and current log snapshot metadata for the Diagnostics settings pane.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @param {{ coalesceRefresh?: boolean }} [options] Optional refresh coalescing mode.
 * @returns {Promise<void>}
 */
async function refreshSettingsStatus(runtime, options = {}) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    const section = await readLoggingConfigSection(runtime);
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    if (section !== null) {
        applyLoggingConfigSection(runtime, section, { refreshViewer: false });
    }
    if (!runtime.state.loggingEnabled) {
        runtime.settingsController?.sync();
        return;
    }
    if (options.coalesceRefresh) {
        scheduleLogRefresh(runtime);
        runtime.settingsController?.sync();
        return;
    }
    await refreshSnapshot(runtime, { silent: true });
    if (!isRuntimeDisposed(runtime)) {
        runtime.settingsController?.sync();
    }
}

/**
 * Fetches the latest diagnostic log snapshot while discarding stale out-of-order or post-dispose responses.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @param {{ silent?: boolean }} [refreshOptions] Refresh presentation options.
 * @returns {Promise<LogSnapshot | null>}
 */
async function refreshSnapshot(runtime, refreshOptions = {}) {
    if (isRuntimeDisposed(runtime) || typeof runtime.transport?.pluginGetLogs !== "function") {
        return null;
    }
    const requestGeneration = ++runtime.state.snapshotRequestGeneration;
    try {
        const snapshot = await runtime.transport.pluginGetLogs(runtime.pluginId);
        if (isRuntimeDisposed(runtime) || requestGeneration !== runtime.state.snapshotRequestGeneration) {
            return null;
        }
        const previousSnapshot = runtime.state.snapshot;
        const changed =
            previousSnapshot === null ||
            previousSnapshot.revision !== snapshot.revision ||
            previousSnapshot.lines.length !== snapshot.lines.length;
        runtime.state.snapshot = snapshot;
        runtime.viewerController?.registerPluginIds(snapshot.pluginSources ?? []);
        if (changed || !refreshOptions.silent) {
            runtime.viewerController?.render();
        }
        runtime.settingsController?.sync();
        return snapshot;
    } catch (error) {
        if (
            !isRuntimeDisposed(runtime) &&
            requestGeneration === runtime.state.snapshotRequestGeneration &&
            !refreshOptions.silent
        ) {
            runtime.shell.notify(formatLogError(error), "error");
        }
        return null;
    }
}

/**
 * Subscribes `app-log` to reactive `core:*` event stream notifications.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function registerCoreEventListeners(runtime) {
    const resetSnapshotAndSelection = (refreshAfter) => {
        if (isRuntimeDisposed(runtime)) {
            return;
        }
        clearLogRefreshTimer(runtime);
        runtime.state.snapshotRequestGeneration += 1;
        runtime.state.snapshot = null;
        runtime.viewerController?.clearSelection?.();
        runtime.settingsController?.sync();
        if (runtime.viewerController?.isMounted()) {
            runtime.viewerController.render();
            if (refreshAfter && runtime.state.loggingEnabled) {
                refreshIfViewerMounted(runtime);
            }
        }
    };

    runtime.disposers.push(
        runtime.shell.on("core:logs:updated", () => scheduleLogRefresh(runtime)),
        runtime.shell.on("core:logs:cleared", () => resetSnapshotAndSelection(true)),
        runtime.shell.on("core:config:changed", (envelope) => {
            const scopeName = envelope?.event?.scope?.name ?? null;
            if (!isRuntimeDisposed(runtime) && (scopeName === null || scopeName === "logging")) {
                void refreshSettingsStatus(runtime, { coalesceRefresh: true });
            }
        }),
        runtime.shell.on("core:plugins:changed", () => handlePluginsChanged(runtime)),
        runtime.shell.on("core:vault:closed", () => resetSnapshotAndSelection(false)),
        runtime.shell.on("core:resync", () => {
            if (!isRuntimeDisposed(runtime)) {
                void syncKnownPlugins(runtime).then(() =>
                    isRuntimeDisposed(runtime)
                        ? undefined
                        : refreshSettingsStatus(runtime, { coalesceRefresh: true })
                );
            }
        })
    );
}

/**
 * Subscribes `app-log` to local shell UI lifecycle and config notifications.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function registerShellEventListeners(runtime) {
    runtime.disposers.push(
        runtime.shell.on("config:changed", (payload) => {
            const loggingSection = payload?.modules?.logging;
            if (loggingSection && typeof loggingSection === "object") {
                applyLoggingConfigSection(runtime, loggingSection, { refreshViewer: false });
            }
            if (runtime.state.loggingEnabled) {
                scheduleLogRefresh(runtime);
            }
        }),
        runtime.shell.on("logging:changed", (payload) => {
            if (runtime.emittingLoggingChanged) {
                return;
            }
            if (typeof payload?.enabled === "boolean") {
                applyLoggingEnabledState(runtime, payload.enabled, {
                    emitChanged: false,
                    refreshViewer: false,
                });
            }
            if (runtime.state.loggingEnabled) {
                scheduleLogRefresh(runtime);
            }
        }),
        runtime.shell.on("plugins:changed", () => handlePluginsChanged(runtime)),
        runtime.shell.on("vault:opened", () => handleVaultOpened(runtime))
    );
}

/**
 * Resolves the timer host preserving method receiver binding on injected globals or `globalThis`.
 * @param {StratomiconGlobalObject} globalObject Host window/global scope.
 * @param {"clearInterval" | "clearTimeout" | "setTimeout"} methodName Timer method name.
 * @returns {StratomiconGlobalObject | typeof globalThis}
 */
function resolveTimerHost(globalObject, methodName) {
    return typeof globalObject?.[methodName] === "function" ? globalObject : globalThis;
}

/**
 * Schedules a debounced log snapshot refresh when `core:logs:updated` arrives for a mounted viewer.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function scheduleLogRefresh(runtime) {
    if (
        isRuntimeDisposed(runtime) ||
        !runtime.viewerController?.isMounted() ||
        !runtime.state.loggingEnabled ||
        runtime.state.refreshTimerId !== null
    ) {
        return;
    }
    const callback = () => {
        runtime.state.refreshTimerId = null;
        if (runtime.state.loggingEnabled) {
            refreshIfViewerMounted(runtime);
        }
    };
    runtime.state.refreshTimerId = resolveTimerHost(runtime.globalObject, "setTimeout").setTimeout(
        callback,
        LOG_REFRESH_DEBOUNCE_MS
    );
}

/**
 * Starts fallback 2-second snapshot polling when no live event stream is available.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function startPolling(runtime) {
    stopPolling(runtime);
    if (
        isRuntimeDisposed(runtime) ||
        !runtime.viewerController?.isMounted() ||
        !runtime.state.loggingEnabled ||
        runtime.transport?.hasEventStream ||
        typeof runtime.globalObject.setInterval !== "function"
    ) {
        return;
    }
    runtime.state.pollTimerId = runtime.globalObject.setInterval(() => {
        if (isRuntimeDisposed(runtime)) {
            stopPolling(runtime);
            return;
        }
        void refreshSnapshot(runtime, { silent: true });
    }, POLL_INTERVAL_MS);
}

/**
 * Clears the active fallback polling interval if one is running.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 */
function stopPolling(runtime) {
    if (runtime.state.pollTimerId === null) {
        return;
    }
    const timerId = runtime.state.pollTimerId;
    runtime.state.pollTimerId = null;
    resolveTimerHost(runtime.globalObject, "clearInterval").clearInterval(timerId);
}

/**
 * Queries active plugin descriptors and registers their IDs into the viewer filter model.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @returns {Promise<boolean>}
 */
async function syncKnownPlugins(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.transport?.listPlugins !== "function") {
        return false;
    }
    try {
        const descriptors = await runtime.transport.listPlugins();
        if (isRuntimeDisposed(runtime)) {
            return false;
        }
        const pluginIds = [];
        for (const descriptor of descriptors ?? []) {
            if (typeof descriptor?.id === "string" && descriptor.id.length > 0) {
                pluginIds.push(descriptor.id);
            }
        }
        runtime.viewerController?.registerPluginIds(pluginIds);
        return true;
    } catch {
        return false;
    }
}

/**
 * Refreshes known plugin filters and then loads the latest diagnostic log snapshot when alive.
 * @param {AppLogRuntimeInternal} runtime Plugin runtime state.
 * @param {boolean} silent Whether snapshot fetch errors should suppress status banners.
 */
function syncPluginsThenRefresh(runtime, silent) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    void syncKnownPlugins(runtime).then(() =>
        isRuntimeDisposed(runtime) ? null : refreshSnapshot(runtime, { silent })
    );
}
