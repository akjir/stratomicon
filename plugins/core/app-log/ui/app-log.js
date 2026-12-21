// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core `app-log` diagnostic log viewer plugin entry point for Stratomicon.
 *
 * Renders a bottom ribbon button above the Vault switcher when `logging.enabled` is true
 * and opens the diagnostic console inside the central Viewport.
 */

import {
    APP_LOG_VIEWPORT_ID,
    createRibbonActionController,
    registerAppLogSlots,
} from "./log_registrations.js";
import { createAppLogRuntime } from "./log_runtime.js";
import { createDiagnosticsSettingsController } from "./log_settings_view.js";
import { createLogViewerController } from "./log_viewer.js";

/**
 * Activates the core `app-log` plugin inside the Stratomicon App Shell.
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
    const ribbonController = createRibbonActionController(shell, APP_LOG_VIEWPORT_ID);
    const runtime = createAppLogRuntime({
        context,
        globalObject,
        ribbonController,
        viewportId: APP_LOG_VIEWPORT_ID,
    });

    const settingsController = createDiagnosticsSettingsController({
        documentObject,
        getLoggingConfiguration: () => runtime.getLoggingConfiguration(),
        getSnapshot: () => runtime.getSnapshot(),
        onOpenLogs: () => {
            if (!runtime.isDisposed()) {
                shell.closeSettings?.();
                shell.activateViewport(APP_LOG_VIEWPORT_ID);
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
            viewportId: APP_LOG_VIEWPORT_ID,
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
