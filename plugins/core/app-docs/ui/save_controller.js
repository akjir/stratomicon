// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin facade assembling the `app-base` save, autosave, raw-editor persistence, and catalog lifecycle controller.
 */

import {
    applyEditorConfig,
    refreshActiveSchema,
    refreshEditorConfig,
    refreshHistoryConfig,
    runCoalescedCatalogResync,
    syncSiblingPaneAfterEntitySave,
    toggleRawWordWrap,
} from "./save_entity_lifecycle.js";
import {
    clearAutoSaveTimer,
    clearRawValidationTimer,
    getActiveEntityTitle,
    isAliasesDirty,
    isPaneNomDirty,
    isRawDirty,
    isStructuredDirty,
    isTagsDirty,
    isTitleDirty,
    setNotice,
    waitForInFlightSave,
} from "./save_queue.js";
import { saveActiveRawTextFile, saveRawEntity } from "./save_raw.js";
import {
    clearRawError,
    formatRawBuffer,
    jumpToRawError,
    refreshRawMetrics,
    revertRawEntity,
    scheduleRawValidation,
    syncRawEditorVisuals,
} from "./save_raw_visuals.js";
import {
    commitTitleRename,
    ensureActiveChangesSaved,
    flushPendingAutoSave,
    saveStructuredEntity,
    scheduleAutoSave,
} from "./save_structured.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseSaveController} AppBaseSaveController
 */

/**
 * Creates the save and autosave persistence controller for an active `app-base` workspace instance.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseSaveController}
 */
export function createSaveController(runtime, controllers) {
    return {
        applyEditorConfig: (rawSection) => applyEditorConfig(runtime, controllers, rawSection),
        clearAutoSaveTimer: (paneId) => clearAutoSaveTimer(runtime, paneId),
        clearRawError: (paneId) => clearRawError(runtime, paneId),
        clearRawValidationTimer: (paneId) => clearRawValidationTimer(runtime, paneId),
        commitTitleRename: (paneId) => commitTitleRename(runtime, controllers, paneId),
        ensureActiveChangesSaved: (paneId) => ensureActiveChangesSaved(runtime, controllers, paneId),
        flushPendingAutoSave: (paneId) => flushPendingAutoSave(runtime, controllers, paneId),
        formatRawBuffer: (paneId) => formatRawBuffer(runtime, controllers, paneId),
        getActiveEntityTitle: (paneId) => getActiveEntityTitle(runtime, paneId),
        isAliasesDirty: (paneId) => isAliasesDirty(runtime, paneId),
        isPaneNomDirty: (paneId) => isPaneNomDirty(runtime, paneId),
        isRawDirty: (paneId) => isRawDirty(runtime, paneId),
        isStructuredDirty: (paneId) => isStructuredDirty(runtime, paneId),
        isTagsDirty: (paneId) => isTagsDirty(runtime, paneId),
        isTitleDirty: (paneId) => isTitleDirty(runtime, paneId),
        jumpToRawError: (paneId) => jumpToRawError(runtime, paneId),
        refreshActiveSchema: () => refreshActiveSchema(runtime, controllers),
        refreshCatalogAndStats: (preloadedSnapshot = null) =>
            runCoalescedCatalogResync(runtime, controllers, preloadedSnapshot),
        refreshEditorConfig: () => refreshEditorConfig(runtime, controllers),
        refreshHistoryConfig: () => refreshHistoryConfig(runtime),
        refreshRawMetrics: (paneId) => refreshRawMetrics(runtime, paneId),
        revertRawEntity: (paneId) => revertRawEntity(runtime, controllers, paneId),
        saveActiveRawTextFile: (saveOptions, paneId) =>
            saveActiveRawTextFile(runtime, controllers, saveOptions, paneId),
        saveRawEntity: (saveOptions, paneId) =>
            saveRawEntity(runtime, controllers, saveOptions, paneId),
        saveStructuredEntity: (
            filePayload,
            successMessage,
            undoFile = null,
            paneId,
            saveOptions = {}
        ) =>
            saveStructuredEntity(
                runtime,
                controllers,
                filePayload,
                successMessage,
                undoFile,
                paneId,
                saveOptions
            ),
        scheduleAutoSave: (paneId) => scheduleAutoSave(runtime, controllers, paneId),
        scheduleRawValidation: (paneId) => scheduleRawValidation(runtime, controllers, paneId),
        setNotice: (message, tone = "info", undoFile = null, paneId) =>
            setNotice(runtime, controllers, message, tone, undoFile, paneId),
        syncRawEditorVisuals: (options = {}, paneId) =>
            syncRawEditorVisuals(runtime, options, paneId),
        syncSiblingPaneAfterEntitySave: (sourcePane, savedDetail) =>
            syncSiblingPaneAfterEntitySave(runtime, controllers, sourcePane, savedDetail),
        toggleRawWordWrap: () => toggleRawWordWrap(runtime, controllers),
        waitForInFlightSave: () => waitForInFlightSave(runtime),
    };
}
