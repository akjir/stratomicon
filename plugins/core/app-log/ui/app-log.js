// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core `app-log` (`0.10.0`) single-window diagnostic log viewer plugin entry point for Stratomicon.
 *
 * Contributes a conditional bottom Ribbon window launcher (`window_mode single`), conditional Top
 * Bar error/crash status pill (`log-alerts`), Settings -> Diagnostics pane, and live/historical
 * virtualized console with Filter (left), Event detail (bottom), and Diagnostics (right) drawers.
 */

import { APP_LOG_WINDOW_TYPE_ID, registerAppLogSlots } from "./log_registrations.js";
import { createAppLogRuntime } from "./log_runtime.js";
import { createDiagnosticsSettingsController } from "./log_settings_view.js";
import { createLogViewerController } from "./log_viewer.js";

/**
 * Activates the core `app-log` plugin inside the Stratomicon Tile App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void, trimMemory: () => void }>}
 */
export async function activate(context) {
    if (context.signal?.aborted) {
        return { dispose() {}, trimMemory() {} };
    }

    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const shell = context.shell;
    const runtime = createAppLogRuntime({
        context,
        globalObject,
        windowTypeId: APP_LOG_WINDOW_TYPE_ID,
    });

    const settingsController = createDiagnosticsSettingsController({
        documentObject,
        getLoggingConfiguration: () => runtime.getLoggingConfiguration(),
        getRetainedFileCount: () => runtime.getRetainedFiles().length,
        getSnapshot: () => runtime.getLiveSnapshot(),
        getViewerPreferences: () => runtime.getViewerPreferences(),
        isRevealSupported: () => runtime.isRevealSupported(),
        onOpenLogs: () => {
            if (!runtime.isDisposed()) {
                shell.closeSettings();
                shell.spawnWindow(APP_LOG_WINDOW_TYPE_ID);
            }
        },
        onRevealLogsDirectory: () => runtime.handleRevealLogsDirectory(),
        onUpdateOption: (key, value, message) =>
            runtime.handleUpdateLoggingOption(key, value, message),
        onUpdatePreference: (key, value, message) =>
            runtime.handleUpdateViewerPreference(key, value, message),
        ui: context.ui ?? null,
    });

    const viewerController = createLogViewerController({
        documentObject,
        getDiagnosticsProbeErrors: () => runtime.getDiagnosticsProbeErrors(),
        getIndexHealth: () => runtime.getIndexHealth(),
        getKnownPlugins: () => runtime.getKnownPlugins(),
        getLockTelemetry: () => runtime.getLockTelemetry(),
        getLoggingConfiguration: () => runtime.getLoggingConfiguration(),
        getRetainedFiles: () => runtime.getRetainedFiles(),
        getSelectedFileName: () => runtime.getSelectedFileName(),
        getSnapshot: () => runtime.getActiveSnapshot(),
        getViewerPreferences: () => runtime.getViewerPreferences(),
        globalObject,
        isRevealSupported: () => runtime.isRevealSupported(),
        onClearLogs: () => runtime.handleClearLogs(),
        onHiddenTileTrim: () => runtime.handleViewerHiddenTrim(),
        onInsertMarker: (label) => runtime.handleInsertMarker(label),
        onMounted: () => runtime.handleViewerMounted(),
        onRebuildIndex: () => runtime.handleRebuildIndex(),
        onRefresh: () => runtime.handleViewerRefresh(),
        onRefreshDiagnostics: () => runtime.handleRefreshDiagnostics(),
        onResetLockTelemetry: () => runtime.handleResetLockTelemetry(),
        onRevealLogsDirectory: () => runtime.handleRevealLogsDirectory(),
        onSelectFile: (fileName) => runtime.handleSelectLogFile(fileName),
        onStateChanged: () => {
            if (!runtime.isDisposed()) {
                context.state?.markDirty();
            }
        },
        onUnmounted: () => runtime.handleViewerUnmounted(),
        onUpdateCaptureLevel: (level) =>
            runtime.handleUpdateLoggingOption(
                "level",
                level,
                "Updated diagnostic log capture level."
            ),
        onUpdateWrapLines: (wrapLines) =>
            runtime.handleUpdateViewerPreference(
                "wrap_lines",
                wrapLines,
                wrapLines
                    ? "Enabled line wrapping in log viewer."
                    : "Disabled line wrapping in log viewer."
            ),
        onVisibilityChanged: (visible, visibilityOptions) =>
            runtime.handleViewerVisibilityChanged(visible, visibilityOptions),
        shell,
        ui: context.ui ?? null,
    });

    const slotRegistration = registerAppLogSlots({
        context,
        documentObject,
        getAlertCounts: () => runtime.getAlertCounts(),
        isLoggingEnabled: () => runtime.isLoggingEnabled(),
        onActivateSettings: () => {
            void runtime.refreshSettingsStatus();
        },
        onAlertsMounted: () => runtime.handleAlertsMounted(),
        onAlertsUnmounted: () => runtime.handleAlertsUnmounted(),
        onCopyDiagnosticReport: () => viewerController.copyDiagnosticReport(),
        onInsertMarker: () => runtime.handleInsertMarker(),
        onOpenErrorAlerts: () => {
            if (runtime.isDisposed()) {
                return;
            }
            viewerController.setQuickErrorFilter();
            shell.spawnWindow(APP_LOG_WINDOW_TYPE_ID);
        },
        settingsController,
        viewerController,
        windowTypeId: APP_LOG_WINDOW_TYPE_ID,
    });

    runtime.attachControllers({
        onAlertsChanged: slotRegistration.syncAlertPill,
        settingsController,
        viewerController,
    });
    runtime.addDisposer(slotRegistration.dispose);
    runtime.registerEventSubscriptions();
    runtime.bindAbortSignal(context.signal);

    await runtime.syncKnownPlugins();
    if (runtime.isDisposed()) {
        return { dispose: runtime.dispose, trimMemory: runtime.trimMemory };
    }
    const initialLoggingSection = await runtime.readLoggingConfigSection();
    if (runtime.isDisposed()) {
        return { dispose: runtime.dispose, trimMemory: runtime.trimMemory };
    }
    runtime.applyLoggingConfigSection(initialLoggingSection);
    return { dispose: runtime.dispose, trimMemory: runtime.trimMemory };
}
