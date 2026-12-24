// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core `app-log` single-window diagnostic log viewer plugin entry point for Stratomicon.
 *
 * Contributes a conditional bottom Ribbon window launcher (`window_mode single`) when
 * `logging.enabled` is true, mounting the live virtualized console with Filter (left) and
 * Event detail (bottom) Window Shell drawers.
 */

import { APP_LOG_WINDOW_TYPE_ID, registerAppLogSlots } from "./log_registrations.js";
import { createAppLogRuntime } from "./log_runtime.js";
import { createDiagnosticsSettingsController } from "./log_settings_view.js";
import { createLogViewerController } from "./log_viewer.js";

/**
 * Activates the core `app-log` plugin inside the Stratomicon Tile App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void }>}
 */
export async function activate(context) {
    if (context.signal?.aborted) {
        return { dispose() {} };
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
        getSnapshot: () => runtime.getSnapshot(),
        onOpenLogs: () => {
            if (!runtime.isDisposed()) {
                shell.closeSettings();
                shell.spawnWindow(APP_LOG_WINDOW_TYPE_ID);
            }
        },
        onUpdateOption: (key, value, message) =>
            runtime.handleUpdateLoggingOption(key, value, message),
    });

    const viewerController = createLogViewerController({
        documentObject,
        getSnapshot: () => runtime.getSnapshot(),
        globalObject,
        onClearLogs: () => runtime.handleClearLogs(),
        onMounted: () => runtime.handleViewerMounted(),
        onRefresh: () => runtime.handleViewerRefresh(),
        onStateChanged: () => {
            if (!runtime.isDisposed()) {
                context.state?.markDirty();
            }
        },
        onUnmounted: () => runtime.handleViewerUnmounted(),
        shell,
    });

    runtime.attachControllers({ settingsController, viewerController });
    runtime.addDisposer(
        registerAppLogSlots({
            context,
            isLoggingEnabled: () => runtime.isLoggingEnabled(),
            onActivateSettings: () => {
                void runtime.refreshSettingsStatus();
            },
            settingsController,
            viewerController,
            windowTypeId: APP_LOG_WINDOW_TYPE_ID,
        })
    );
    runtime.registerEventSubscriptions();
    runtime.bindAbortSignal(context.signal);

    await runtime.syncKnownPlugins();
    if (runtime.isDisposed()) {
        return { dispose: runtime.dispose };
    }
    const initialLoggingSection = await runtime.readLoggingConfigSection();
    if (runtime.isDisposed()) {
        return { dispose: runtime.dispose };
    }
    runtime.applyLoggingConfigSection(initialLoggingSection);
    return { dispose: runtime.dispose };
}
