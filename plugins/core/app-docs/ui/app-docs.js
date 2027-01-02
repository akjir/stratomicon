// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Mandatory core `app-docs` visual documents workspace plugin entry point for Stratomicon.
 * Wires multi-window runtime state, controllers, Tile Shell registrations,
 * `context.signal` disposal, and `.nom` Custom Elements purely via `context.shell` and `context.transport`.
 */

import {
    bindGlobalWorkspaceListeners,
    buildContextMenuActions,
    registerEditorSettings,
    registerWorkspaceWindowType,
} from "./app_docs_registrations.js";
import {
    clearRemoteEntityBlocksCache,
    createWorkspaceRuntime,
    disposeWorkspaceRuntime,
} from "./app_docs_runtime.js";
import { registerCoreNomComponents } from "./block_components.js";
import { createBookmarksTagsController } from "./bookmarks_tags_controller.js";
import { createConflictController } from "./conflict_controller.js";
import { createExplorerController } from "./explorer_controller.js";
import { createHoverPreviewController } from "./hover_preview.js";
import { createInlineController } from "./inline_controller.js";
import { createNavigationController } from "./navigation_controller.js";
import { createReactiveSyncController } from "./reactive_sync.js";
import { createSaveController } from "./save_controller.js";
import { createUndoHistoryController } from "./undo_history_controller.js";
import { trimVaultFileTreeMemory } from "./views.js";
import { createWorkspaceRenderer } from "./workspace_renderer.js";
import {
    APP_BASE_STATE_VERSION,
    captureAppBaseWorkspaceState,
} from "./workspace_session_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 */

/**
 * Activates the core `app-docs` UI plugin inside the Stratomicon Tile App Shell.
 * Honors `context.signal` both when already aborted and on live unload abort.
 * @param {ShellPluginContext} context Host-supplied plugin context (`shell`, `transport`, `signal`, `documentObject`, `globalObject`).
 * @returns {{ dispose: () => void, trimMemory: () => void }}
 */
export function activate(context) {
    if (context?.signal?.aborted) {
        return { dispose() {}, trimMemory() {} };
    }

    const runtime = createWorkspaceRuntime(context);
    registerCoreNomComponents(runtime.globalObject);
    /** @type {Array<() => void>} */
    const disposers = [];

    /** @type {AppBaseControllers} */
    const controllers = {
        bookmarksTags: null,
        conflict: null,
        explorer: null,
        hoverPreview: null,
        inline: null,
        navigation: null,
        reactive: null,
        renderer: null,
        save: null,
        undo: null,
    };
    controllers.save = createSaveController(runtime, controllers);
    controllers.undo = createUndoHistoryController(runtime, controllers);
    controllers.inline = createInlineController(runtime, controllers);
    controllers.renderer = createWorkspaceRenderer(runtime, controllers);
    controllers.navigation = createNavigationController(runtime, controllers);
    controllers.explorer = createExplorerController(runtime, controllers);
    controllers.bookmarksTags = createBookmarksTagsController(runtime, controllers);
    runtime.setCreateStubLinkHandler?.((target) =>
        controllers.explorer.createStubEntityForLink(target)
    );
    controllers.reactive = createReactiveSyncController(runtime, controllers);
    controllers.conflict = createConflictController(runtime, controllers);
    controllers.hoverPreview = createHoverPreviewController(runtime, controllers);

    const contextMenuActions = buildContextMenuActions(runtime, controllers);
    runtime.contextMenuActions = contextMenuActions;
    registerEditorSettings(runtime, controllers, disposers);
    registerWorkspaceWindowType(runtime, controllers, disposers);

    bindGlobalWorkspaceListeners(runtime, controllers, contextMenuActions, disposers);
    controllers.reactive.registerCoreEventHandlers(disposers);
    if (typeof context.state?.registerProvider === "function") {
        disposers.push(
            context.state.registerProvider({
                autoRestore: false,
                capture: () => captureAppBaseWorkspaceState(runtime),
                resetToDefault: () => controllers.reactive.openDefaultInitialView(),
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

    const trimMemory = () => {
        if (isDisposed || runtime.disposed) {
            return;
        }
        controllers.hoverPreview?.trimMemory?.();
        if (typeof controllers.hoverPreview?.trimMemory !== "function") {
            controllers.hoverPreview?.close?.();
            controllers.hoverPreview?.clearCache?.();
        }
        clearRemoteEntityBlocksCache(runtime);
        runtime.thumbnails?.trimMemory?.();
        const visiblePanes = runtime.getVisiblePanes();
        /** @type {Set<string>} */
        const visibleEntityIds = new Set();
        for (const pane of visiblePanes) {
            const activeEntityId = pane.activeDetail?.file?.entity?.id ?? null;
            if (typeof activeEntityId === "string" && activeEntityId.length > 0) {
                visibleEntityIds.add(activeEntityId);
            }
        }
        controllers.undo?.trimMemory?.(visibleEntityIds);
        for (const pane of runtime.windows.values()) {
            const releaseDom = Boolean(
                pane.isTileHidden || pane.drawerContainers?.files?.hidden === true
            );
            if (
                trimVaultFileTreeMemory(pane.drawers?.files?.documentList, { releaseDom }) &&
                releaseDom
            ) {
                pane.pendingHiddenFileTreeRefresh = true;
            }
        }
        for (const pane of visiblePanes) {
            pane.activeDisplayView?.trimMemory?.();
            if (typeof pane.activePluginHost?.trimMemory === "function") {
                try {
                    pane.activePluginHost.trimMemory();
                } catch {
                    // Isolate plugin host trim errors.
                }
            }
            const hostElement = /** @type {(HTMLElement & { trimMemory?: () => void }) | null} */ (
                pane.activePluginHost?.element ?? null
            );
            if (hostElement !== null && typeof hostElement.trimMemory === "function") {
                try {
                    hostElement.trimMemory();
                } catch {
                    // Isolate mounted file-handler custom element trim errors.
                }
            }
        }
    };

    void controllers.save.refreshEditorConfig();
    void controllers.save.refreshHistoryConfig?.();
    const initialVault = runtime.shell.getVaultSnapshot();
    if (initialVault) {
        void controllers.reactive.applyVaultSnapshot(initialVault);
    } else {
        void controllers.save.refreshActiveSchema();
    }

    return { dispose, trimMemory };
}

/**
 * Registers all `app-docs` `STRAT-PLUGIN 0.4.0` entity and block Custom Elements into `globalObject`.
 * @param {StratomiconGlobalObject} [globalObject] Target host global scope.
 */
export function registerNomComponents(globalObject) {
    registerCoreNomComponents(globalObject);
}
