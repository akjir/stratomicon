// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Runtime state, monotonic request generation guards, incremental delta polling, retained log
 * file browsing, lock/index diagnostics loading, memory trimming, and reactive event handling
 * for the core `app-log` plugin (`0.10.0`).
 */

import { formatLogError, normalizeViewerPreferences } from "./log_filter_model.js";
import { normalizeLoggingConfig } from "./log_settings_view.js";

const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;
const LOG_REFRESH_DEBOUNCE_MS = 80;
const POLL_INTERVAL_MS = 2000;

/**
 * @typedef {{ enabled: boolean, includePlugins: boolean, level: string }} LoggingConfiguration
 * @typedef {{ confirmClear: boolean, timestampMode: "local" | "relative" | "utc", wrapLines: boolean }} LogViewerPreferences
 * @typedef {{ crashCount: number, errorCount: number, warningCount: number }} LogAlertCounts
 * @typedef {{ sync: () => void }} SettingsSyncHandle
 * @typedef {{
 *   clearSelection?: () => void,
 *   isMounted: () => boolean,
 *   isVisible?: () => boolean,
 *   registerPluginIds: (pluginIds: Iterable<string>) => void,
 *   render: () => void,
 *   syncDiagnostics?: () => void,
 *   trimHiddenSurface?: () => void,
 * }} ViewerSyncHandle
 * @typedef {{
 *   activeClearCount: number,
 *   alertCounts: LogAlertCounts,
 *   alertPillMounted: boolean,
 *   bridgeDiagnostics: Readonly<BridgeDiagnosticsSnapshot> | null,
 *   clearRequestGeneration: number,
 *   configRequestGeneration: number,
 *   diagnosticsProbeErrors: { bridge: string | null, index: string | null, lock: string | null },
 *   diagnosticsRequestGeneration: number,
 *   dirtyWhileHidden: boolean,
 *   disposed: boolean,
 *   filesRequestGeneration: number,
 *   hiddenTileTrimTimerId: ReturnType<typeof setTimeout> | null,
 *   historicalSnapshot: LogSnapshot | null,
 *   indexHealth: IndexHealthSnapshot | null,
 *   knownPlugins: Array<PluginDescriptor>,
 *   latestObservedLogEventRevision: number,
 *   lockTelemetry: LockTelemetrySnapshot | null,
 *   loggingConfiguration: LoggingConfiguration,
 *   loggingEnabled: boolean,
 *   markerSequence: number,
 *   pendingSelfClearEvents: number,
 *   pollTimerId: ReturnType<typeof setInterval> | null,
 *   preferencesLoaded: boolean,
 *   preferencesRequestGeneration: number,
 *   refreshTimerId: ReturnType<typeof setTimeout> | null,
 *   retainedFiles: Array<LogFileSummary>,
 *   selectedFileName: string | null,
 *   snapshot: LogSnapshot | null,
 *   snapshotRequestGeneration: number,
 *   untaggedUpdateDuringClear: boolean,
 *   viewerHidden: boolean,
 *   viewerPreferences: LogViewerPreferences,
 * }} AppLogRuntimeState
 * @typedef {{
 *   abortCleanup: (() => void) | null,
 *   context: ShellPluginContext,
 *   disposers: Array<() => void>,
 *   emittingLoggingChanged: boolean,
 *   globalObject: StratomiconGlobalObject,
 *   onAlertsChanged: (() => void) | null,
 *   pluginId: string,
 *   settingsController: SettingsSyncHandle | null,
 *   shell: Readonly<ShellPluginApi>,
 *   signal: AbortSignal | null,
 *   state: AppLogRuntimeState,
 *   transport: Readonly<ScopedPluginTransport>,
 *   viewerController: ViewerSyncHandle | null,
 *   windowTypeId: string,
 * }} AppLogRuntimeInternal
 */

/**
 * Creates the disposal-safe coordination runtime for `app-log` (`0.10.0`).
 * @param {{ context: ShellPluginContext, globalObject: StratomiconGlobalObject, windowTypeId: string }} options Runtime dependencies.
 */
export function createAppLogRuntime(options) {
    /** @type {AppLogRuntimeInternal} */
    const runtime = {
        abortCleanup: null,
        context: options.context,
        disposers: [],
        emittingLoggingChanged: false,
        globalObject: options.globalObject,
        onAlertsChanged: null,
        pluginId: options.context.plugin?.id ?? "app-log",
        settingsController: null,
        shell: options.context.shell,
        signal: options.context.signal ?? null,
        state: {
            activeClearCount: 0,
            alertCounts: { crashCount: 0, errorCount: 0, warningCount: 0 },
            alertPillMounted: false,
            bridgeDiagnostics: null,
            clearRequestGeneration: 0,
            configRequestGeneration: 0,
            diagnosticsProbeErrors: { bridge: null, index: null, lock: null },
            diagnosticsRequestGeneration: 0,
            dirtyWhileHidden: false,
            disposed: false,
            filesRequestGeneration: 0,
            hiddenTileTrimTimerId: null,
            historicalSnapshot: null,
            indexHealth: null,
            knownPlugins: [],
            latestObservedLogEventRevision: 0,
            lockTelemetry: null,
            loggingConfiguration: { enabled: false, includePlugins: true, level: "info" },
            loggingEnabled: false,
            markerSequence: 0,
            pendingSelfClearEvents: 0,
            pollTimerId: null,
            preferencesLoaded: false,
            preferencesRequestGeneration: 0,
            refreshTimerId: null,
            retainedFiles: [],
            selectedFileName: null,
            snapshot: null,
            snapshotRequestGeneration: 0,
            untaggedUpdateDuringClear: false,
            viewerHidden: false,
            viewerPreferences: normalizeViewerPreferences(null),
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
        attachControllers: ({ onAlertsChanged, settingsController, viewerController }) => {
            runtime.onAlertsChanged = onAlertsChanged ?? null;
            runtime.settingsController = settingsController;
            runtime.viewerController = viewerController;
        },
        bindAbortSignal: (signal) => bindAbortSignal(runtime, signal),
        dispose: () => disposeRuntime(runtime),
        getActiveSnapshot: () =>
            runtime.state.selectedFileName !== null
                ? runtime.state.historicalSnapshot
                : runtime.state.snapshot,
        getAlertCounts: () => runtime.state.alertCounts,
        getBridgeDiagnostics: () => runtime.state.bridgeDiagnostics,
        getDiagnosticsProbeErrors: () => runtime.state.diagnosticsProbeErrors,
        getIndexHealth: () => runtime.state.indexHealth,
        getKnownPlugins: () => runtime.state.knownPlugins,
        getLiveSnapshot: () => runtime.state.snapshot,
        getLockTelemetry: () => runtime.state.lockTelemetry,
        getLoggingConfiguration: () => runtime.state.loggingConfiguration,
        getRetainedFiles: () => runtime.state.retainedFiles,
        getSelectedFileName: () => runtime.state.selectedFileName,
        getViewerPreferences: () => runtime.state.viewerPreferences,
        handleAlertsMounted: () => handleAlertsMounted(runtime),
        handleAlertsUnmounted: () => {
            runtime.state.alertPillMounted = false;
        },
        handleClearLogs: () => handleClearLogs(runtime),
        handleInsertMarker: (label) => handleInsertMarker(runtime, label),
        handleRebuildIndex: () => handleRebuildIndex(runtime),
        handleRefreshDiagnostics: () => loadDiagnostics(runtime),
        handleResetLockTelemetry: () => handleResetLockTelemetry(runtime),
        handleRevealLogsDirectory: () => handleRevealLogsDirectory(runtime),
        handleSelectLogFile: (fileName) => handleSelectLogFile(runtime, fileName),
        handleUpdateLoggingOption: (key, value, message) =>
            handleUpdateLoggingOption(runtime, key, value, message),
        handleUpdateViewerPreference: (key, value, message) =>
            handleUpdateViewerPreference(runtime, key, value, message),
        handleViewerHiddenTrim: () => handleViewerHiddenTrim(runtime),
        handleViewerMounted: () => {
            if (!isRuntimeDisposed(runtime)) {
                clearHiddenTileTrimTimer(runtime);
                runtime.state.viewerHidden = false;
                runtime.state.dirtyWhileHidden = false;
                ensureViewerPreferencesLoaded(runtime);
                syncPluginsThenRefresh(runtime, true);
                void loadRetainedFiles(runtime);
                startPolling(runtime);
            }
        },
        handleViewerRefresh: () => {
            if (runtime.state.selectedFileName !== null) {
                void handleSelectLogFile(runtime, runtime.state.selectedFileName);
            } else {
                syncPluginsThenRefresh(runtime, false);
            }
            void loadRetainedFiles(runtime);
        },
        handleViewerUnmounted: () => {
            clearHiddenTileTrimTimer(runtime);
            runtime.state.viewerHidden = false;
            runtime.state.dirtyWhileHidden = false;
            clearLogRefreshTimer(runtime);
            stopPolling(runtime);
        },
        handleViewerVisibilityChanged: (visible, visibilityOptions) =>
            handleViewerVisibilityChanged(runtime, visible, visibilityOptions),
        isDisposed: () => isRuntimeDisposed(runtime),
        isLoggingEnabled: () => runtime.state.loggingEnabled,
        isRevealSupported: () => isRevealSupported(runtime),
        readLoggingConfigSection: () => readLoggingConfigSection(runtime),
        refreshSettingsStatus: () => refreshSettingsStatus(runtime),
        registerEventSubscriptions: () => {
            if (!isRuntimeDisposed(runtime)) {
                registerShellEventListeners(runtime);
                registerCoreEventListeners(runtime);
            }
        },
        syncKnownPlugins: () => syncKnownPlugins(runtime),
        trimMemory: () => trimMemory(runtime),
    };
}

function applyLoggingConfigSection(runtime, loggingSection, options = {}) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    const previous = runtime.state.loggingConfiguration;
    const next = normalizeLoggingConfig(loggingSection);
    const configChanged =
        previous.enabled !== next.enabled ||
        previous.level !== next.level ||
        previous.includePlugins !== next.includePlugins;
    runtime.state.loggingConfiguration = next;
    applyLoggingEnabledState(runtime, next.enabled, { ...options, configChanged });
}

function applyLoggingEnabledState(runtime, nextEnabled, options = {}) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    const emitChanged = options.emitChanged !== false;
    const refreshViewer = options.refreshViewer !== false;
    const normalized = Boolean(nextEnabled);
    const enabledChanged = runtime.state.loggingEnabled !== normalized;
    const configChanged = enabledChanged || Boolean(options.configChanged);
    runtime.state.loggingEnabled = normalized;
    runtime.state.loggingConfiguration.enabled = normalized;

    if (!normalized) {
        runtime.state.loggingConfiguration.level = "info";
        clearHiddenTileTrimTimer(runtime);
        runtime.state.dirtyWhileHidden = false;
        clearLogRefreshTimer(runtime);
        stopPolling(runtime);
        runtime.state.clearRequestGeneration += 1;
        runtime.state.snapshotRequestGeneration += 1;
        runtime.state.filesRequestGeneration += 1;
        runtime.state.snapshot = null;
        runtime.state.historicalSnapshot = null;
        runtime.state.selectedFileName = null;
        runtime.state.retainedFiles = [];
        runtime.state.latestObservedLogEventRevision = 0;
        runtime.state.untaggedUpdateDuringClear = false;
        runtime.state.alertCounts = { crashCount: 0, errorCount: 0, warningCount: 0 };
        runtime.viewerController?.clearSelection?.();
        runtime.settingsController?.sync();
        runtime.onAlertsChanged?.();
        if (enabledChanged) {
            runtime.shell.refreshRibbon?.();
        }
        if (configChanged && emitChanged) {
            emitLoggingChanged(runtime);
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
    runtime.onAlertsChanged?.();
    if (enabledChanged) {
        runtime.shell.refreshRibbon?.();
    }
    if (configChanged && emitChanged) {
        emitLoggingChanged(runtime);
    }
    if (runtime.viewerController?.isMounted()) {
        if (configChanged && runtime.state.selectedFileName === null) {
            runtime.viewerController.render();
        }
        startPolling(runtime);
        if (refreshViewer) {
            scheduleLogRefresh(runtime);
        }
    } else if (runtime.state.alertPillMounted && runtime.state.snapshot === null) {
        void hydrateAlertCounts(runtime);
    }
}

function applyViewerPreferencesSection(runtime, rawSection) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    const nextPreferences = normalizeViewerPreferences(
        /** @type {Record<string, unknown> | null | undefined} */ (rawSection)
    );
    const changed =
        nextPreferences.confirmClear !== runtime.state.viewerPreferences.confirmClear ||
        nextPreferences.timestampMode !== runtime.state.viewerPreferences.timestampMode ||
        nextPreferences.wrapLines !== runtime.state.viewerPreferences.wrapLines;
    runtime.state.viewerPreferences = nextPreferences;
    runtime.state.preferencesLoaded = true;
    if (changed) {
        runtime.settingsController?.sync();
        if (runtime.viewerController?.isMounted()) {
            runtime.viewerController.render();
        }
    }
}

function handleAlertsMounted(runtime) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    runtime.state.alertPillMounted = true;
    if (runtime.state.loggingEnabled && runtime.state.snapshot === null) {
        void hydrateAlertCounts(runtime);
    }
}

async function hydrateAlertCounts(runtime) {
    if (
        isRuntimeDisposed(runtime) ||
        !runtime.state.loggingEnabled ||
        runtime.state.snapshot !== null ||
        runtime.viewerController?.isMounted() ||
        typeof runtime.transport?.pluginGetLogs !== "function"
    ) {
        return;
    }
    const requestGeneration = runtime.state.snapshotRequestGeneration;
    try {
        const snapshot = await runtime.transport.pluginGetLogs(runtime.pluginId);
        if (
            isRuntimeDisposed(runtime) ||
            !runtime.state.loggingEnabled ||
            runtime.state.snapshot !== null ||
            runtime.viewerController?.isMounted() ||
            requestGeneration !== runtime.state.snapshotRequestGeneration
        ) {
            return;
        }
        updateAlertCountsFromSnapshot(runtime, snapshot);
    } catch {
        // Non-fatal: startup alert hydration is best-effort.
    }
}

async function handleInsertMarker(runtime, customLabel = null) {
    if (isRuntimeDisposed(runtime)) {
        return false;
    }
    if (!runtime.state.loggingEnabled) {
        runtime.shell.notify("Enable diagnostic logging before inserting a marker.", "info");
        return false;
    }
    if (!runtime.state.loggingConfiguration.includePlugins) {
        runtime.shell.notify(
            "Enable Include plugin logs in Settings to record diagnostic markers.",
            "warn"
        );
        return false;
    }
    const logApi = runtime.context.log;
    if (typeof logApi?.info !== "function") {
        return false;
    }
    runtime.state.markerSequence += 1;
    const markerIndex = runtime.state.markerSequence;
    const trimmedLabel = typeof customLabel === "string" ? customLabel.trim() : "";
    const message = trimmedLabel.length > 0 ? trimmedLabel : `Marker #${markerIndex}`;
    try {
        const result = await logApi.info(
            "diagnostic.marker",
            { marker: String(markerIndex) },
            message
        );
        if (isRuntimeDisposed(runtime)) {
            return false;
        }
        if (result?.recorded) {
            if (runtime.viewerController?.isMounted() && runtime.state.selectedFileName === null) {
                scheduleLogRefresh(runtime);
            }
            runtime.shell.notify(`Inserted diagnostic marker: ${message}.`, "success");
            return true;
        }
        runtime.shell.notify(
            "Marker was filtered out by the active minimum log level.",
            "info"
        );
        return false;
    } catch (error) {
        if (!isRuntimeDisposed(runtime)) {
            runtime.shell.notify(formatLogError(error), "error");
        }
        return false;
    }
}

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

function clearHiddenTileTrimTimer(runtime) {
    if (runtime.state.hiddenTileTrimTimerId === null) {
        return;
    }
    const timerId = runtime.state.hiddenTileTrimTimerId;
    runtime.state.hiddenTileTrimTimerId = null;
    resolveTimerHost(runtime.globalObject, "clearTimeout").clearTimeout(timerId);
}

function clearLogRefreshTimer(runtime) {
    if (runtime.state.refreshTimerId === null) {
        return;
    }
    const timerId = runtime.state.refreshTimerId;
    runtime.state.refreshTimerId = null;
    resolveTimerHost(runtime.globalObject, "clearTimeout").clearTimeout(timerId);
}

function disposeRuntime(runtime) {
    if (runtime.state.disposed) {
        return;
    }
    runtime.state.disposed = true;
    runtime.state.clearRequestGeneration += 1;
    runtime.state.snapshotRequestGeneration += 1;
    runtime.state.configRequestGeneration += 1;
    runtime.state.preferencesRequestGeneration += 1;
    runtime.state.filesRequestGeneration += 1;
    runtime.state.diagnosticsRequestGeneration += 1;
    runtime.state.activeClearCount = 0;
    runtime.state.latestObservedLogEventRevision = 0;
    runtime.state.pendingSelfClearEvents = 0;
    runtime.state.untaggedUpdateDuringClear = false;
    runtime.abortCleanup?.();
    runtime.abortCleanup = null;
    clearHiddenTileTrimTimer(runtime);
    clearLogRefreshTimer(runtime);
    stopPolling(runtime);
    for (const dispose of runtime.disposers) {
        if (typeof dispose === "function") {
            dispose();
        }
    }
    runtime.disposers.length = 0;
}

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

function ensureViewerPreferencesLoaded(runtime) {
    if (runtime.state.preferencesLoaded) {
        return;
    }
    runtime.state.preferencesLoaded = true;
    void readViewerPreferencesSection(runtime);
}

async function handleClearLogs(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.transport?.pluginClearLogs !== "function") {
        return;
    }
    clearLogRefreshTimer(runtime);
    if (runtime.state.activeClearCount === 0) {
        runtime.state.latestObservedLogEventRevision = 0;
        runtime.state.untaggedUpdateDuringClear = false;
    }
    runtime.state.activeClearCount += 1;
    let clearReleased = false;
    const releaseActiveClear = () => {
        if (!clearReleased) {
            clearReleased = true;
            runtime.state.activeClearCount = Math.max(0, runtime.state.activeClearCount - 1);
        }
    };
    const clearGeneration = ++runtime.state.clearRequestGeneration;
    runtime.state.snapshotRequestGeneration += 1;
    runtime.state.snapshot = null;
    runtime.state.historicalSnapshot = null;
    runtime.state.selectedFileName = null;
    runtime.state.alertCounts = { crashCount: 0, errorCount: 0, warningCount: 0 };
    runtime.state.pendingSelfClearEvents += 1;
    runtime.viewerController?.clearSelection?.();
    runtime.settingsController?.sync();
    runtime.onAlertsChanged?.();
    try {
        const clearedSnapshot = await runtime.transport.pluginClearLogs(runtime.pluginId);
        releaseActiveClear();
        if (
            isRuntimeDisposed(runtime) ||
            clearGeneration !== runtime.state.clearRequestGeneration
        ) {
            return;
        }
        runtime.state.snapshotRequestGeneration += 1;
        const clearedRevision = Number(clearedSnapshot?.revision);
        const hasNewerObservedRevision =
            Number.isFinite(clearedRevision) &&
            runtime.state.latestObservedLogEventRevision > clearedRevision;
        const needsCatchUpRefresh =
            runtime.state.untaggedUpdateDuringClear || hasNewerObservedRevision;
        if (runtime.state.activeClearCount === 0) {
            runtime.state.latestObservedLogEventRevision = 0;
            runtime.state.untaggedUpdateDuringClear = false;
        }
        runtime.state.snapshot = clearedSnapshot;
        if (!hasNewerObservedRevision) {
            updateAlertCountsFromSnapshot(runtime, clearedSnapshot);
        }
        runtime.viewerController?.clearSelection?.();
        runtime.viewerController?.render();
        runtime.settingsController?.sync();
        void loadRetainedFiles(runtime);
        if (needsCatchUpRefresh && runtime.state.selectedFileName === null) {
            scheduleLogRefresh(runtime);
        }
        runtime.shell.notify("Cleared diagnostic log buffer and local log files.", "success");
    } catch (error) {
        releaseActiveClear();
        runtime.state.pendingSelfClearEvents = Math.max(
            0,
            runtime.state.pendingSelfClearEvents - 1
        );
        if (runtime.state.activeClearCount === 0) {
            runtime.state.latestObservedLogEventRevision = 0;
            runtime.state.untaggedUpdateDuringClear = false;
        }
        if (!isRuntimeDisposed(runtime)) {
            runtime.shell.notify(formatLogError(error), "error");
            if (runtime.state.loggingEnabled && runtime.state.selectedFileName === null) {
                scheduleLogRefresh(runtime);
            }
        }
    } finally {
        releaseActiveClear();
    }
}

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

async function handleRebuildIndex(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.shell.rebuildIndex !== "function") {
        return;
    }
    try {
        await runtime.shell.rebuildIndex();
        if (isRuntimeDisposed(runtime)) {
            return;
        }
        await loadDiagnostics(runtime);
        if (!isRuntimeDisposed(runtime)) {
            runtime.shell.notify("Rebuilt local SQLite vault index.", "success");
        }
    } catch (error) {
        if (!isRuntimeDisposed(runtime)) {
            runtime.shell.notify(formatLogError(error), "error");
        }
    }
}

async function handleResetLockTelemetry(runtime) {
    if (
        isRuntimeDisposed(runtime) ||
        typeof runtime.transport?.pluginResetLockTelemetry !== "function"
    ) {
        return;
    }
    const requestGeneration = ++runtime.state.diagnosticsRequestGeneration;
    try {
        const resetSnapshot = await runtime.transport.pluginResetLockTelemetry(runtime.pluginId);
        if (
            isRuntimeDisposed(runtime) ||
            requestGeneration !== runtime.state.diagnosticsRequestGeneration
        ) {
            return;
        }
        runtime.state.lockTelemetry = resetSnapshot;
        runtime.viewerController?.syncDiagnostics?.();
        runtime.shell.notify("Reset core lock telemetry counters.", "success");
    } catch (error) {
        if (!isRuntimeDisposed(runtime)) {
            runtime.shell.notify(formatLogError(error), "error");
        }
    }
}

async function handleRevealLogsDirectory(runtime) {
    if (
        isRuntimeDisposed(runtime) ||
        typeof runtime.transport?.pluginRevealLogsDirectory !== "function"
    ) {
        return;
    }
    try {
        await runtime.transport.pluginRevealLogsDirectory(runtime.pluginId);
    } catch (error) {
        if (!isRuntimeDisposed(runtime)) {
            runtime.shell.notify(formatLogError(error), "error");
        }
    }
}

async function handleSelectLogFile(runtime, fileName) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    if (!fileName) {
        runtime.state.selectedFileName = null;
        runtime.state.historicalSnapshot = null;
        runtime.viewerController?.clearSelection?.();
        runtime.viewerController?.render();
        await refreshSnapshot(runtime, { forceFull: true, silent: true });
        return;
    }
    if (typeof runtime.transport?.pluginReadLogFile !== "function") {
        return;
    }
    const requestGeneration = ++runtime.state.snapshotRequestGeneration;
    runtime.state.selectedFileName = fileName;
    runtime.viewerController?.clearSelection?.();
    try {
        const content = await runtime.transport.pluginReadLogFile(runtime.pluginId, fileName);
        if (
            isRuntimeDisposed(runtime) ||
            requestGeneration !== runtime.state.snapshotRequestGeneration
        ) {
            return;
        }
        runtime.state.historicalSnapshot = buildHistoricalSnapshot(content);
        runtime.viewerController?.registerPluginIds(content.pluginSources ?? []);
        runtime.viewerController?.render();
    } catch (error) {
        if (
            !isRuntimeDisposed(runtime) &&
            requestGeneration === runtime.state.snapshotRequestGeneration
        ) {
            runtime.state.selectedFileName = null;
            runtime.state.historicalSnapshot = null;
            runtime.viewerController?.render();
            runtime.shell.notify(formatLogError(error), "error");
        }
    }
}

async function handleUpdateLoggingOption(runtime, key, value, successMessage) {
    if (isRuntimeDisposed(runtime) || typeof runtime.context.settings?.set !== "function") {
        return;
    }
    const requestGeneration = ++runtime.state.configRequestGeneration;
    try {
        const snapshot = await runtime.context.settings.set(key, value, {
            bucket: "device",
            global: "logging",
        });
        if (
            isRuntimeDisposed(runtime) ||
            requestGeneration !== runtime.state.configRequestGeneration
        ) {
            return;
        }
        const updatedEntries =
            snapshot && typeof snapshot === "object"
                ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                : null;
        applyLoggingConfigSection(
            runtime,
            updatedEntries && typeof updatedEntries === "object"
                ? /** @type {Record<string, unknown>} */ (updatedEntries)
                : {
                      enabled:
                          key === "enabled"
                              ? Boolean(value)
                              : runtime.state.loggingConfiguration.enabled,
                      include_plugins:
                          key === "include_plugins"
                              ? Boolean(value)
                              : runtime.state.loggingConfiguration.includePlugins,
                      level:
                          key === "enabled" && !value
                              ? "info"
                              : key === "level"
                                ? String(value)
                                : runtime.state.loggingConfiguration.level,
                  },
            { emitChanged: false, refreshViewer: false }
        );
        if (runtime.state.loggingEnabled) {
            await refreshSnapshot(runtime, { forceFull: true, silent: true });
            if (isRuntimeDisposed(runtime)) {
                return;
            }
            void loadRetainedFiles(runtime);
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

async function handleUpdateViewerPreference(runtime, key, value, successMessage) {
    if (isRuntimeDisposed(runtime) || typeof runtime.context.settings?.set !== "function") {
        return;
    }
    const requestGeneration = ++runtime.state.preferencesRequestGeneration;
    try {
        const snapshot = await runtime.context.settings.set(key, value, {
            bucket: "device",
        });
        if (
            isRuntimeDisposed(runtime) ||
            requestGeneration !== runtime.state.preferencesRequestGeneration
        ) {
            return;
        }
        const updatedEntries =
            snapshot && typeof snapshot === "object"
                ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                : null;
        if (updatedEntries && typeof updatedEntries === "object") {
            runtime.state.viewerPreferences = normalizeViewerPreferences(
                /** @type {Record<string, unknown>} */ (updatedEntries)
            );
        } else {
            runtime.state.viewerPreferences = normalizeViewerPreferences({
                confirm_clear:
                    key === "confirm_clear" ? value : runtime.state.viewerPreferences.confirmClear,
                timestamp_mode:
                    key === "timestamp_mode"
                        ? value
                        : runtime.state.viewerPreferences.timestampMode,
                wrap_lines: key === "wrap_lines" ? value : runtime.state.viewerPreferences.wrapLines,
            });
        }
        runtime.settingsController?.sync();
        if (runtime.viewerController?.isMounted()) {
            runtime.viewerController.render();
        }
        runtime.shell.notify(successMessage, "success");
    } catch (error) {
        if (!isRuntimeDisposed(runtime)) {
            runtime.settingsController?.sync();
            runtime.shell.notify(formatLogError(error), "error");
        }
    }
}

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
        runtime.state.selectedFileName = null;
        runtime.state.historicalSnapshot = null;
        refreshIfViewerMounted(runtime, true);
        void loadRetainedFiles(runtime);
    }
}

function handleViewerHiddenTrim(runtime) {
    if (!isRuntimeDisposed(runtime) && runtime.state.viewerHidden) {
        trimHiddenViewerMemory(runtime);
    }
}

function handleViewerVisibilityChanged(runtime, visible, visibilityOptions = {}) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    clearHiddenTileTrimTimer(runtime);
    runtime.state.viewerHidden = !visible;
    if (!visible) {
        clearLogRefreshTimer(runtime);
        stopPolling(runtime);
        if (!visibilityOptions?.managedTrim) {
            runtime.state.hiddenTileTrimTimerId = resolveTimerHost(
                runtime.globalObject,
                "setTimeout"
            ).setTimeout(() => {
                runtime.state.hiddenTileTrimTimerId = null;
                handleViewerHiddenTrim(runtime);
            }, HIDDEN_TILE_TRIM_DELAY_MS);
        }
        return;
    }
    if (!runtime.state.loggingEnabled) {
        return;
    }
    startPolling(runtime);
    const needsRestore =
        runtime.state.dirtyWhileHidden ||
        (runtime.state.selectedFileName !== null
            ? runtime.state.historicalSnapshot === null
            : runtime.state.snapshot === null);
    if (!needsRestore) {
        return;
    }
    runtime.state.dirtyWhileHidden = false;
    if (runtime.state.selectedFileName !== null) {
        void handleSelectLogFile(runtime, runtime.state.selectedFileName);
    } else {
        void refreshSnapshot(runtime, {
            forceFull: runtime.state.snapshot === null,
            silent: true,
        });
        void loadRetainedFiles(runtime);
    }
}

function isRevealSupported(runtime) {
    if (typeof runtime.transport?.pluginRevealLogsDirectory !== "function") {
        return false;
    }
    const caps = runtime.shell.getPlatformCapabilities?.();
    if (!caps) {
        return false;
    }
    return Boolean(caps.revealInExplorerSupported);
}

function isRuntimeDisposed(runtime) {
    return runtime.state.disposed || Boolean(runtime.signal?.aborted);
}

async function loadDiagnostics(runtime) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    const requestGeneration = ++runtime.state.diagnosticsRequestGeneration;
    const probeCall = async (fn) => {
        try {
            return { error: null, ok: true, value: await fn() };
        } catch (error) {
            return { error: formatLogError(error), ok: false, value: null };
        }
    };
    const lockPromise =
        typeof runtime.transport?.pluginGetLockTelemetry === "function"
            ? probeCall(() => runtime.transport.pluginGetLockTelemetry(runtime.pluginId))
            : Promise.resolve({ error: null, ok: true, value: null });
    const indexPromise =
        typeof runtime.transport?.getIndexHealth === "function"
            ? probeCall(() => runtime.transport.getIndexHealth())
            : Promise.resolve({ error: null, ok: true, value: null });
    const bridgePromise =
        typeof runtime.shell?.getBridgeDiagnosticsSnapshot === "function"
            ? probeCall(() => Promise.resolve(runtime.shell.getBridgeDiagnosticsSnapshot()))
            : Promise.resolve({ error: null, ok: true, value: null });
    const [lockResult, indexResult, bridgeResult] = await Promise.all([
        lockPromise,
        indexPromise,
        bridgePromise,
    ]);
    if (
        isRuntimeDisposed(runtime) ||
        requestGeneration !== runtime.state.diagnosticsRequestGeneration
    ) {
        return;
    }
    if (lockResult.ok && lockResult.value !== null) {
        runtime.state.lockTelemetry = lockResult.value;
    }
    if (indexResult.ok) {
        runtime.state.indexHealth = indexResult.value;
    }
    if (bridgeResult.ok) {
        runtime.state.bridgeDiagnostics = bridgeResult.value;
    }
    runtime.state.diagnosticsProbeErrors = {
        bridge: bridgeResult.ok ? null : bridgeResult.error,
        index: indexResult.ok ? null : indexResult.error,
        lock: lockResult.ok ? null : lockResult.error,
    };
    runtime.viewerController?.syncDiagnostics?.();
}

async function loadRetainedFiles(runtime) {
    if (
        isRuntimeDisposed(runtime) ||
        !runtime.state.loggingEnabled ||
        typeof runtime.transport?.pluginListLogFiles !== "function"
    ) {
        return;
    }
    const requestGeneration = ++runtime.state.filesRequestGeneration;
    try {
        const files = await runtime.transport.pluginListLogFiles(runtime.pluginId);
        if (
            isRuntimeDisposed(runtime) ||
            requestGeneration !== runtime.state.filesRequestGeneration
        ) {
            return;
        }
        runtime.state.retainedFiles = Array.isArray(files) ? files : [];
        runtime.settingsController?.sync();
        if (runtime.viewerController?.isMounted()) {
            runtime.viewerController.render();
        }
    } catch {
        // Non-fatal: retained file listing is best-effort.
    }
}

async function readLoggingConfigSection(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.context.settings?.get !== "function") {
        return null;
    }
    const requestGeneration = ++runtime.state.configRequestGeneration;
    try {
        const loggingSection = await runtime.context.settings.get(null, { global: "logging" });
        if (
            isRuntimeDisposed(runtime) ||
            requestGeneration !== runtime.state.configRequestGeneration
        ) {
            return null;
        }
        return /** @type {Record<string, unknown> | null} */ (loggingSection ?? null);
    } catch {
        return null;
    }
}

async function readViewerPreferencesSection(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.context.settings?.get !== "function") {
        return;
    }
    const requestGeneration = ++runtime.state.preferencesRequestGeneration;
    try {
        const rawSection = await runtime.context.settings.get(null);
        if (
            isRuntimeDisposed(runtime) ||
            requestGeneration !== runtime.state.preferencesRequestGeneration
        ) {
            return;
        }
        applyViewerPreferencesSection(runtime, rawSection);
    } catch {
        // Keep safe defaults when plugin preferences scope does not exist yet.
    }
}

function refreshIfViewerMounted(runtime, forceFull = false) {
    if (!isRuntimeDisposed(runtime) && runtime.viewerController?.isMounted()) {
        void refreshSnapshot(runtime, { forceFull, silent: true });
    }
}

async function refreshSettingsStatus(runtime, options = {}) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    ensureViewerPreferencesLoaded(runtime);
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
    void loadRetainedFiles(runtime);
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

async function refreshSnapshot(runtime, refreshOptions = {}) {
    if (isRuntimeDisposed(runtime) || typeof runtime.transport?.pluginGetLogs !== "function") {
        return null;
    }
    const requestGeneration = ++runtime.state.snapshotRequestGeneration;
    const previousSnapshot = runtime.state.snapshot;
    const canUseDelta =
        !refreshOptions.forceFull &&
        runtime.state.selectedFileName === null &&
        previousSnapshot !== null &&
        typeof previousSnapshot.latestSeq === "number" &&
        previousSnapshot.latestSeq > 0 &&
        typeof runtime.transport?.pluginGetLogsSince === "function";

    try {
        /** @type {LogSnapshot} */
        let snapshot;
        if (canUseDelta) {
            const delta = await runtime.transport.pluginGetLogsSince(
                runtime.pluginId,
                previousSnapshot.latestSeq
            );
            if (
                isRuntimeDisposed(runtime) ||
                requestGeneration !== runtime.state.snapshotRequestGeneration
            ) {
                return null;
            }
            if (delta.reset) {
                snapshot = buildSnapshotFromDeltaReset(delta);
            } else {
                snapshot = mergeLogDelta(previousSnapshot, delta);
            }
        } else {
            snapshot = await runtime.transport.pluginGetLogs(runtime.pluginId);
            if (
                isRuntimeDisposed(runtime) ||
                requestGeneration !== runtime.state.snapshotRequestGeneration
            ) {
                return null;
            }
        }

        const changed =
            previousSnapshot === null ||
            previousSnapshot.revision !== snapshot.revision ||
            previousSnapshot.lines.length !== snapshot.lines.length ||
            previousSnapshot.latestSeq !== snapshot.latestSeq;
        runtime.state.snapshot = snapshot;
        updateAlertCountsFromSnapshot(runtime, snapshot);
        runtime.viewerController?.registerPluginIds(snapshot.pluginSources ?? []);
        if ((changed || !refreshOptions.silent) && runtime.state.selectedFileName === null) {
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

function registerCoreEventListeners(runtime) {
    const resetSnapshotAndSelection = (refreshAfter) => {
        if (isRuntimeDisposed(runtime)) {
            return;
        }
        clearLogRefreshTimer(runtime);
        runtime.state.clearRequestGeneration += 1;
        runtime.state.snapshotRequestGeneration += 1;
        runtime.state.snapshot = null;
        runtime.state.historicalSnapshot = null;
        runtime.state.selectedFileName = null;
        runtime.state.latestObservedLogEventRevision = 0;
        runtime.state.untaggedUpdateDuringClear = false;
        runtime.state.alertCounts = { crashCount: 0, errorCount: 0, warningCount: 0 };
        runtime.viewerController?.clearSelection?.();
        runtime.settingsController?.sync();
        runtime.onAlertsChanged?.();
        if (runtime.viewerController?.isMounted()) {
            runtime.viewerController.render();
            if (refreshAfter && runtime.state.loggingEnabled) {
                refreshIfViewerMounted(runtime, true);
            }
        }
    };

    const hasSettingsWatch = typeof runtime.context.settings?.watch === "function";
    if (hasSettingsWatch) {
        runtime.disposers.push(
            runtime.context.settings.watch(
                (section) => {
                    if (isRuntimeDisposed(runtime)) {
                        return;
                    }
                    if (section && typeof section === "object") {
                        applyLoggingConfigSection(runtime, section, { refreshViewer: false });
                        if (runtime.state.loggingEnabled) {
                            void loadRetainedFiles(runtime);
                            scheduleLogRefresh(runtime);
                        }
                        runtime.settingsController?.sync();
                        return;
                    }
                    void refreshSettingsStatus(runtime, { coalesceRefresh: true });
                },
                { global: "logging" }
            ),
            runtime.context.settings.watch(() => {
                if (!isRuntimeDisposed(runtime)) {
                    void readViewerPreferencesSection(runtime);
                }
            })
        );
    }

    runtime.disposers.push(
        runtime.shell.on("core:logs:updated", (envelope) => {
            if (isRuntimeDisposed(runtime)) {
                return;
            }
            const eventPayload = envelope?.event ?? null;
            let eventRevision = Number.NaN;
            if (eventPayload && typeof eventPayload === "object") {
                const nextError = Number(eventPayload.errorCount ?? eventPayload.error_count);
                const nextWarn = Number(eventPayload.warningCount ?? eventPayload.warning_count);
                const nextCrash = Number(eventPayload.crashCount ?? eventPayload.crash_count);
                if (Number.isFinite(nextError) || Number.isFinite(nextWarn) || Number.isFinite(nextCrash)) {
                    const resolvedError = Number.isFinite(nextError)
                        ? nextError
                        : runtime.state.alertCounts.errorCount;
                    const resolvedCrash = Number.isFinite(nextCrash)
                        ? nextCrash
                        : resolvedError === 0
                          ? 0
                          : runtime.state.alertCounts.crashCount;
                    runtime.state.alertCounts = {
                        crashCount: resolvedCrash,
                        errorCount: resolvedError,
                        warningCount: Number.isFinite(nextWarn)
                            ? nextWarn
                            : runtime.state.alertCounts.warningCount,
                    };
                    runtime.onAlertsChanged?.();
                }
                eventRevision = Number(eventPayload.revision);
                if (
                    runtime.state.activeClearCount > 0 &&
                    Number.isFinite(eventRevision) &&
                    eventRevision > runtime.state.latestObservedLogEventRevision
                ) {
                    runtime.state.latestObservedLogEventRevision = eventRevision;
                }
                if (
                    Number.isFinite(eventRevision) &&
                    runtime.state.snapshot !== null &&
                    eventRevision <= runtime.state.snapshot.revision
                ) {
                    return;
                }
            }
            if (runtime.state.activeClearCount > 0) {
                if (!Number.isFinite(eventRevision)) {
                    runtime.state.untaggedUpdateDuringClear = true;
                }
                return;
            }
            if (runtime.state.selectedFileName === null) {
                scheduleLogRefresh(runtime);
            }
        }),
        runtime.shell.on("core:logs:cleared", () => {
            if (isRuntimeDisposed(runtime)) {
                return;
            }
            if (runtime.state.pendingSelfClearEvents > 0) {
                runtime.state.pendingSelfClearEvents -= 1;
                return;
            }
            resetSnapshotAndSelection(true);
        }),
        runtime.shell.on("core:plugins:changed", () => handlePluginsChanged(runtime)),
        runtime.shell.on("core:vault:closed", () => resetSnapshotAndSelection(false)),
        runtime.shell.on("core:resync", () => {
            if (!isRuntimeDisposed(runtime)) {
                void syncKnownPlugins(runtime).then(() => {
                    if (!isRuntimeDisposed(runtime)) {
                        void refreshSettingsStatus(runtime, { coalesceRefresh: true });
                        void readViewerPreferencesSection(runtime);
                    }
                });
            }
        })
    );
    if (!hasSettingsWatch) {
        runtime.disposers.push(
            runtime.shell.on("core:settings:changed", (envelope) => {
                if (isRuntimeDisposed(runtime)) {
                    return;
                }
                const payload =
                    envelope && typeof envelope === "object" && envelope.event
                        ? envelope.event
                        : envelope;
                const scopeKind = payload?.scope?.kind ?? null;
                const scopeName = payload?.scope?.name ?? null;
                const keys = Array.isArray(payload?.keys) ? payload.keys : [];
                if (scopeKind === "plugin" && scopeName === runtime.pluginId) {
                    void readViewerPreferencesSection(runtime);
                    return;
                }
                if (
                    scopeName === null ||
                    (scopeKind === "global" && scopeName === "logging") ||
                    keys.length === 0
                ) {
                    void refreshSettingsStatus(runtime, { coalesceRefresh: true });
                    if (scopeName === null || keys.length === 0) {
                        void readViewerPreferencesSection(runtime);
                    }
                }
            })
        );
    }
}

function registerShellEventListeners(runtime) {
    runtime.disposers.push(
        runtime.shell.on("logging:changed", (payload) => {
            if (runtime.emittingLoggingChanged) {
                return;
            }
            if (payload && typeof payload === "object" && typeof payload.enabled === "boolean") {
                applyLoggingConfigSection(
                    runtime,
                    {
                        enabled: payload.enabled,
                        include_plugins:
                            typeof payload.includePlugins === "boolean"
                                ? payload.includePlugins
                                : typeof payload.include_plugins === "boolean"
                                  ? payload.include_plugins
                                  : runtime.state.loggingConfiguration.includePlugins,
                        level:
                            typeof payload.level === "string"
                                ? payload.level
                                : runtime.state.loggingConfiguration.level,
                    },
                    {
                        emitChanged: false,
                        refreshViewer: false,
                    }
                );
            }
            if (runtime.state.loggingEnabled) {
                scheduleLogRefresh(runtime);
            }
        }),
        runtime.shell.on("plugins:changed", () => handlePluginsChanged(runtime)),
        runtime.shell.on("vault:opened", () => handleVaultOpened(runtime))
    );
}

function resolveTimerHost(globalObject, methodName) {
    return typeof globalObject?.[methodName] === "function" ? globalObject : globalThis;
}

function scheduleLogRefresh(runtime) {
    if (
        isRuntimeDisposed(runtime) ||
        !runtime.viewerController?.isMounted() ||
        !runtime.state.loggingEnabled ||
        runtime.state.selectedFileName !== null
    ) {
        return;
    }
    if (runtime.state.viewerHidden) {
        runtime.state.dirtyWhileHidden = true;
        return;
    }
    if (runtime.state.refreshTimerId !== null) {
        return;
    }
    const callback = () => {
        runtime.state.refreshTimerId = null;
        if (
            runtime.state.loggingEnabled &&
            runtime.state.selectedFileName === null &&
            !runtime.state.viewerHidden
        ) {
            refreshIfViewerMounted(runtime, false);
        }
    };
    runtime.state.refreshTimerId = resolveTimerHost(runtime.globalObject, "setTimeout").setTimeout(
        callback,
        LOG_REFRESH_DEBOUNCE_MS
    );
}

function startPolling(runtime) {
    stopPolling(runtime);
    if (
        isRuntimeDisposed(runtime) ||
        !runtime.viewerController?.isMounted() ||
        runtime.state.viewerHidden ||
        !runtime.state.loggingEnabled ||
        runtime.transport?.hasEventStream ||
        typeof runtime.globalObject.setInterval !== "function"
    ) {
        return;
    }
    runtime.state.pollTimerId = runtime.globalObject.setInterval(() => {
        if (isRuntimeDisposed(runtime) || runtime.state.viewerHidden) {
            stopPolling(runtime);
            return;
        }
        if (runtime.state.selectedFileName === null) {
            void refreshSnapshot(runtime, { silent: true });
        }
    }, POLL_INTERVAL_MS);
}

function stopPolling(runtime) {
    if (runtime.state.pollTimerId === null) {
        return;
    }
    const timerId = runtime.state.pollTimerId;
    runtime.state.pollTimerId = null;
    resolveTimerHost(runtime.globalObject, "clearInterval").clearInterval(timerId);
}

async function syncKnownPlugins(runtime) {
    if (isRuntimeDisposed(runtime) || typeof runtime.transport?.listPlugins !== "function") {
        return false;
    }
    try {
        const descriptors = await runtime.transport.listPlugins();
        if (isRuntimeDisposed(runtime)) {
            return false;
        }
        const pluginList = Array.isArray(descriptors) ? descriptors : [];
        runtime.state.knownPlugins = pluginList;
        const pluginIds = [];
        for (const descriptor of pluginList) {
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

function syncPluginsThenRefresh(runtime, silent) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    void syncKnownPlugins(runtime).then(() =>
        isRuntimeDisposed(runtime) ? null : refreshSnapshot(runtime, { silent })
    );
}

function trimHiddenViewerMemory(runtime) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    clearLogRefreshTimer(runtime);
    runtime.state.snapshotRequestGeneration += 1;
    runtime.state.snapshot = null;
    runtime.state.historicalSnapshot = null;
    runtime.state.retainedFiles = [];
    runtime.state.indexHealth = null;
    runtime.state.lockTelemetry = null;
    runtime.state.bridgeDiagnostics = null;
    runtime.state.dirtyWhileHidden = true;
    runtime.viewerController?.trimHiddenSurface?.();
}

function trimMemory(runtime) {
    if (isRuntimeDisposed(runtime)) {
        return;
    }
    if (runtime.viewerController?.isMounted()) {
        if (runtime.state.viewerHidden) {
            trimHiddenViewerMemory(runtime);
        }
        return;
    }
    runtime.state.snapshotRequestGeneration += 1;
    runtime.state.snapshot = null;
    runtime.state.historicalSnapshot = null;
    runtime.state.selectedFileName = null;
    runtime.state.retainedFiles = [];
    runtime.state.indexHealth = null;
    runtime.state.lockTelemetry = null;
    runtime.state.bridgeDiagnostics = null;
}

function buildHistoricalSnapshot(content) {
    const lines = Array.isArray(content.lines) ? content.lines : [];
    let minimumLevel = "info";
    for (const entry of lines) {
        if (entry?.isHeader) {
            continue;
        }
        if (entry?.level === "trace") {
            minimumLevel = "trace";
            break;
        }
        if (entry?.level === "debug") {
            minimumLevel = "debug";
        }
    }
    return {
        activeFileName: content.fileName,
        activeFilePath: content.filePath ?? null,
        bufferBytes: content.sizeBytes,
        crashCount: content.crashCount ?? 0,
        diskWriteErrors: 0,
        droppedRateLimitedCount: 0,
        enabled: true,
        errorCount: content.errorCount ?? 0,
        headerSummary: content.headerSummary || `Archive: ${content.fileName}`,
        includePlugins: true,
        lastWriteError: null,
        latestSeq: 0,
        lines,
        maxFileBytes: 0,
        maxLines: 0,
        metadata: {
            appVersion: "",
            includePlugins: true,
            minimumLevel,
            platform: "",
            runtimeMode: "",
            sessionId: "",
            sessionStartUtc: "",
            vaultId: "",
        },
        minimumLevel,
        pluginSources: Array.isArray(content.pluginSources) ? content.pluginSources : [],
        prunedCount: 0,
        rateLimitedPlugins: {},
        revision: 0,
        totalEntries: content.totalEntries ?? 0,
        truncated: Boolean(content.truncated),
        warningCount: content.warningCount ?? 0,
    };
}

function buildSnapshotFromDeltaReset(delta) {
    return {
        activeFileName: delta.activeFileName,
        activeFilePath: delta.activeFilePath ?? null,
        bufferBytes: delta.bufferBytes ?? 0,
        crashCount: delta.crashCount ?? 0,
        diskWriteErrors: delta.diskWriteErrors ?? 0,
        droppedRateLimitedCount: delta.droppedRateLimitedCount ?? 0,
        enabled: Boolean(delta.enabled),
        errorCount: delta.errorCount ?? 0,
        headerSummary: delta.headerSummary,
        includePlugins: Boolean(delta.includePlugins),
        lastWriteError: delta.lastWriteError ?? null,
        latestSeq: delta.latestSeq ?? 0,
        lines: Array.isArray(delta.lines) ? delta.lines : [],
        maxFileBytes: delta.maxFileBytes ?? 2 * 1024 * 1024,
        maxLines: delta.maxLines ?? 5000,
        metadata: delta.metadata,
        minimumLevel: delta.minimumLevel,
        pluginSources: Array.isArray(delta.pluginSources) ? delta.pluginSources : [],
        prunedCount: delta.prunedCount ?? 0,
        rateLimitedPlugins: delta.rateLimitedPlugins ?? {},
        revision: delta.revision,
        totalEntries: delta.totalEntries,
        warningCount: delta.warningCount,
    };
}

function mergeLogDelta(previousSnapshot, delta) {
    const appended = Array.isArray(delta.lines) ? delta.lines : [];
    const maxLines =
        typeof delta.maxLines === "number" && delta.maxLines > 0
            ? delta.maxLines
            : previousSnapshot.maxLines ?? 5000;
    let combinedLines = previousSnapshot.lines;
    if (appended.length > 0) {
        const previousLatestSeq =
            typeof previousSnapshot.latestSeq === "number" ? previousSnapshot.latestSeq : 0;
        /** @type {Array<LogLineEntry>} */
        const freshLines = [];
        for (const entry of appended) {
            if (
                !(
                    typeof entry?.seq === "number" &&
                    entry.seq > 0 &&
                    entry.seq <= previousLatestSeq
                )
            ) {
                freshLines.push(entry);
            }
        }
        if (freshLines.length > 0) {
            const prevLines = previousSnapshot.lines;
            const prevLength = prevLines.length;
            const totalLength = prevLength + freshLines.length;
            if (maxLines > 0 && totalLength > maxLines) {
                const dropCount = totalLength - maxLines;
                if (dropCount >= prevLength) {
                    combinedLines = freshLines.slice(dropCount - prevLength);
                } else {
                    const keepPrevCount = prevLength - dropCount;
                    const nextLines = new Array(keepPrevCount + freshLines.length);
                    for (let index = 0; index < keepPrevCount; index += 1) {
                        nextLines[index] = prevLines[dropCount + index];
                    }
                    for (let index = 0; index < freshLines.length; index += 1) {
                        nextLines[keepPrevCount + index] = freshLines[index];
                    }
                    combinedLines = nextLines;
                }
            } else {
                const nextLines = new Array(totalLength);
                for (let index = 0; index < prevLength; index += 1) {
                    nextLines[index] = prevLines[index];
                }
                for (let index = 0; index < freshLines.length; index += 1) {
                    nextLines[prevLength + index] = freshLines[index];
                }
                combinedLines = nextLines;
            }
        }
    }
    return {
        ...previousSnapshot,
        activeFileName: delta.activeFileName || previousSnapshot.activeFileName,
        activeFilePath:
            delta.activeFilePath !== undefined
                ? delta.activeFilePath
                : previousSnapshot.activeFilePath,
        bufferBytes: delta.bufferBytes ?? previousSnapshot.bufferBytes,
        crashCount: delta.crashCount ?? previousSnapshot.crashCount,
        diskWriteErrors: delta.diskWriteErrors ?? previousSnapshot.diskWriteErrors ?? 0,
        droppedRateLimitedCount:
            delta.droppedRateLimitedCount ?? previousSnapshot.droppedRateLimitedCount,
        enabled: delta.enabled ?? previousSnapshot.enabled,
        errorCount: delta.errorCount ?? previousSnapshot.errorCount,
        headerSummary: delta.headerSummary || previousSnapshot.headerSummary,
        includePlugins: delta.includePlugins ?? previousSnapshot.includePlugins,
        lastWriteError:
            delta.lastWriteError !== undefined
                ? delta.lastWriteError
                : (previousSnapshot.lastWriteError ?? null),
        latestSeq: delta.latestSeq ?? previousSnapshot.latestSeq,
        lines: combinedLines,
        maxFileBytes: delta.maxFileBytes ?? previousSnapshot.maxFileBytes,
        maxLines: delta.maxLines ?? previousSnapshot.maxLines,
        metadata: delta.metadata ?? previousSnapshot.metadata,
        minimumLevel: delta.minimumLevel || previousSnapshot.minimumLevel,
        pluginSources: Array.isArray(delta.pluginSources)
            ? delta.pluginSources
            : previousSnapshot.pluginSources,
        prunedCount: delta.prunedCount ?? previousSnapshot.prunedCount,
        rateLimitedPlugins: delta.rateLimitedPlugins ?? previousSnapshot.rateLimitedPlugins,
        revision: delta.revision ?? previousSnapshot.revision,
        totalEntries: delta.totalEntries ?? previousSnapshot.totalEntries,
        warningCount: delta.warningCount ?? previousSnapshot.warningCount,
    };
}

function updateAlertCountsFromSnapshot(runtime, snapshot) {
    const nextCrash = Number(snapshot?.crashCount ?? 0);
    const nextError = Number(snapshot?.errorCount ?? 0);
    const nextWarn = Number(snapshot?.warningCount ?? 0);
    const previous = runtime.state.alertCounts;
    if (
        previous.crashCount !== nextCrash ||
        previous.errorCount !== nextError ||
        previous.warningCount !== nextWarn
    ) {
        runtime.state.alertCounts = {
            crashCount: nextCrash,
            errorCount: nextError,
            warningCount: nextWarn,
        };
        runtime.onAlertsChanged?.();
    }
}
