// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin facade assembling the `app-base` multi-window navigation, tile split, and loader controller.
 */

import {
    loadActiveViewFromBackend,
    loadVaultFileIntoActiveView,
    openEntityById,
    openVaultFileByPath,
} from "./pane_loader.js";
import {
    handleToggleAlwaysOpenExternally,
    openExternalVaultFile,
    setEditMode,
    setRawMode,
} from "./pane_mode_actions.js";
import {
    deleteEntityById,
    handleNavigateHistory,
    handleNavigateLink,
    handleNewEmptyWindow,
    handleSplitPane,
    openEntityInNewWindow,
    openVaultFileInNewWindow,
    refreshHistoryButtons,
    syncWindowShellMeta,
} from "./window_controller.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseNavigationController} AppBaseNavigationController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the navigation, tiled window spawning, and vault-file routing controller for `app-base`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseNavigationController}
 */
export function createNavigationController(runtime, controllers) {
    return {
        deleteEntityById: (targetId, options = {}) =>
            deleteEntityById(runtime, controllers, targetId, options),
        handleNavigateHistory: (delta, paneId) =>
            handleNavigateHistory(runtime, controllers, delta, paneId),
        handleNavigateLink: (targetId, blockId, paneId, inNewWindow = false) =>
            handleNavigateLink(runtime, controllers, targetId, blockId, paneId, inNewWindow),
        handleNewEmptyWindow: (sourcePaneId = null) =>
            handleNewEmptyWindow(runtime, controllers, sourcePaneId),
        handleSplitPane: (sourcePaneId = null, placement = "right") =>
            handleSplitPane(runtime, controllers, sourcePaneId, placement),
        handleToggleAlwaysOpenExternally: (extension, enabled, checkboxElement, paneId) =>
            handleToggleAlwaysOpenExternally(
                runtime,
                controllers,
                extension,
                enabled,
                checkboxElement,
                paneId
            ),
        loadActiveViewFromBackend: (paneId, announceBlock = false, loadOptions = {}) =>
            loadActiveViewFromBackend(runtime, controllers, paneId, announceBlock, loadOptions),
        loadVaultFileIntoActiveView: (relativePath, paneId, loadOptions = {}) =>
            loadVaultFileIntoActiveView(runtime, controllers, relativePath, paneId, loadOptions),
        openEntityById: (entityId, blockId, openOptions = {}) =>
            openEntityById(runtime, controllers, entityId, blockId, openOptions),
        openEntityInNewWindow: (
            entityId,
            placement = "auto",
            sourcePaneId,
            blockId = null,
            announceBlock = false
        ) =>
            openEntityInNewWindow(
                runtime,
                controllers,
                entityId,
                placement,
                sourcePaneId,
                blockId,
                announceBlock
            ),
        openExternalVaultFile: (relativePath) =>
            openExternalVaultFile(runtime, controllers, relativePath),
        openVaultFileByPath: (relativePath, openOptions = {}) =>
            openVaultFileByPath(runtime, controllers, relativePath, openOptions),
        openVaultFileInNewWindow: (relativePath, placement = "auto", sourcePaneId) =>
            openVaultFileInNewWindow(runtime, controllers, relativePath, placement, sourcePaneId),
        refreshHistoryButtons: (paneId) => refreshHistoryButtons(runtime, paneId),
        setEditMode: (nextEditMode, paneId) =>
            setEditMode(runtime, controllers, nextEditMode, paneId),
        setRawMode: (nextRawMode, paneId) => setRawMode(runtime, controllers, nextRawMode, paneId),
        syncWindowShellMeta: (paneId) => syncWindowShellMeta(runtime, controllers, paneId),
        toggleEditMode: (paneId) => {
            const pane = runtime.getPane(paneId);
            if (!pane) {
                return Promise.resolve();
            }
            return setEditMode(runtime, controllers, !pane.editMode, pane.paneId);
        },
        toggleRawMode: (paneId) => {
            const pane = runtime.getPane(paneId);
            if (!pane) {
                return Promise.resolve();
            }
            return setRawMode(runtime, controllers, !pane.rawMode, pane.paneId);
        },
    };
}
