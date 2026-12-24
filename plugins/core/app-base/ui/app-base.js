// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Mandatory core `app-base` visual workspace plugin entry point for Stratomicon.
 * Wires runtime state, controllers, App Shell regions, `context.signal` disposal, and `.nom`
 * Custom Elements purely via `context.shell` and `context.transport`.
 */

import {
    bindGlobalWorkspaceListeners,
    bindQuickSwitcherListeners,
    buildContextMenuActions,
    registerEditorSettings,
    registerLeftPanelViews,
    registerRibbonActions,
    registerRightPanelViews,
    registerStatusItems,
    registerViewport,
} from "./app_base_registrations.js";
import { createWorkspaceRuntime, disposeWorkspaceRuntime } from "./app_base_runtime.js";
import { registerCoreNomComponents } from "./block_components.js";
import { createConflictController } from "./conflict_controller.js";
import { createExplorerController } from "./explorer_controller.js";
import { createInlineController } from "./inline_controller.js";
import { createNavigationController } from "./navigation_controller.js";
import { createReactiveSyncController } from "./reactive_sync.js";
import { createSaveController } from "./save_controller.js";
import { createWorkspaceRenderer } from "./workspace_renderer.js";
import {
    APP_BASE_STATE_VERSION,
    captureAppBaseWorkspaceState,
} from "./workspace_session_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 */

/**
 * Activates the core `app-base` UI plugin inside the Stratomicon App Shell.
 * Honors `context.signal` both when already aborted and on live unload abort.
 * @param {ShellPluginContext} context Host-supplied plugin context (`shell`, `transport`, `signal`, `documentObject`, `globalObject`).
 * @returns {{ dispose: () => void }}
 */
export function activate(context) {
    if (context?.signal?.aborted) {
        return { dispose() {} };
    }

    const runtime = createWorkspaceRuntime(context);
    registerCoreNomComponents(runtime.globalObject);
    /** @type {Array<() => void>} */
    const disposers = [];

    /** @type {AppBaseControllers} */
    const controllers = {
        conflict: null,
        explorer: null,
        inline: null,
        navigation: null,
        reactive: null,
        renderer: null,
        save: null,
    };
    controllers.save = createSaveController(runtime, controllers);
    controllers.inline = createInlineController(runtime, controllers);
    controllers.renderer = createWorkspaceRenderer(runtime, controllers);
    controllers.navigation = createNavigationController(runtime, controllers);
    controllers.explorer = createExplorerController(runtime, controllers);
    controllers.reactive = createReactiveSyncController(runtime, controllers);
    controllers.conflict = createConflictController(runtime, controllers);

    const contextMenuActions = buildContextMenuActions(runtime, controllers);
    runtime.contextMenuActions = contextMenuActions;
    registerStatusItems(runtime, controllers, disposers);
    registerEditorSettings(runtime, controllers, disposers);
    registerLeftPanelViews(runtime, controllers, disposers);
    registerRightPanelViews(runtime, controllers, disposers);
    registerRibbonActions(runtime, disposers);
    registerViewport(runtime, controllers, disposers);

    bindQuickSwitcherListeners(runtime, controllers, disposers);
    bindGlobalWorkspaceListeners(runtime, controllers, contextMenuActions, disposers);
    controllers.reactive.registerCoreEventHandlers(disposers);
    if (typeof context.state?.registerProvider === "function") {
        disposers.push(
            context.state.registerProvider({
                autoRestore: false,
                capture: () => captureAppBaseWorkspaceState(runtime),
                resetToDefault: () => controllers.reactive.openDefaultInitialTab(),
                restore: (saved) => controllers.reactive.restoreSavedWorkspaceState(saved),
                version: APP_BASE_STATE_VERSION,
            })
        );
    }

    let isDisposed = false;
    const dispose = () => {
        if (isDisposed) {
            return;
        }
        isDisposed = true;
        if (typeof context.signal?.removeEventListener === "function") {
            context.signal.removeEventListener("abort", dispose);
        }
        disposeWorkspaceRuntime(runtime, controllers, disposers);
    };
    if (typeof context.signal?.addEventListener === "function") {
        context.signal.addEventListener("abort", dispose, { once: true });
    }

    void controllers.save.refreshEditorConfig();
    const initialVault = runtime.shell.getVaultSnapshot();
    if (initialVault) {
        void controllers.reactive.applyVaultSnapshot(initialVault);
    } else {
        void controllers.save.refreshActiveSchema();
    }

    return { dispose };
}

/**
 * Registers all `app-base` `STRAT-PLUGIN 0.3.0` entity and block Custom Elements into `globalObject`.
 * @param {StratomiconGlobalObject} [globalObject] Target host global scope.
 */
export function registerNomComponents(globalObject) {
    registerCoreNomComponents(globalObject);
}
