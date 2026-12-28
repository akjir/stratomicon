// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane Display/Edit and Raw mode toggles, external OS file handoff, and per-extension
 * external-open preference actions for `app-base`.
 */

import { isRawModeLocked } from "./raw_editor.js";
import { formatErrorMessage } from "./workspace_helpers.js";
import {
    getActiveWindowView,
    setActiveViewEditMode,
    setActiveViewRawMode,
} from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Updates the per-device always-open-externally preference for a binary file extension.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} extension File extension identifier.
 * @param {boolean} enabled Desired preference flag.
 * @param {HTMLInputElement | null | undefined} checkboxElement Optional checkbox to revert on failure.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleToggleAlwaysOpenExternally(
    runtime,
    controllers,
    extension,
    enabled,
    checkboxElement,
    paneId
) {
    const { shell } = runtime;
    if (typeof shell.fileViews.setAlwaysOpenExternally !== "function") {
        return;
    }
    try {
        await shell.fileViews.setAlwaysOpenExternally(extension, Boolean(enabled));
        for (const pane of runtime.getVisiblePanes()) {
            if (
                pane.activeVaultFile &&
                "extension" in pane.activeVaultFile &&
                pane.activeVaultFile.extension === extension
            ) {
                pane.activeVaultFile = {
                    ...pane.activeVaultFile,
                    alwaysOpenExternally: Boolean(enabled),
                };
            }
        }
        controllers.save.setNotice(
            enabled
                ? `Always open ${extension} files externally.`
                : `Cleared external-open preference for ${extension} files.`,
            "info"
        );
    } catch (error) {
        if (checkboxElement) {
            checkboxElement.checked = !enabled;
        }
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
    void paneId;
}

/**
 * Opens a vault file in the host operating system's default external application.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @returns {Promise<void>}
 */
export async function openExternalVaultFile(runtime, controllers, relativePath) {
    if (typeof runtime.transport.openFileExternally !== "function") {
        controllers.save.setNotice(
            "Opening files externally is unavailable in this environment.",
            "error"
        );
        return;
    }
    try {
        await runtime.transport.openFileExternally(relativePath);
        controllers.save.setNotice(`Opened ${relativePath} externally.`, "info");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Switches the active `.nom` document in `paneId` between read-only Display (`false`) and Edit (`true`) modes.
 * Persists pending changes before leaving Edit mode while preserving the active Raw toggle state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} nextEditMode Target editing flag (`false` for Display, `true` for Edit).
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function setEditMode(runtime, controllers, nextEditMode, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { autocomplete, state } = runtime;
    if (
        typeof nextEditMode !== "boolean" ||
        nextEditMode === pane.editMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null)
    ) {
        return;
    }
    const hadInlineTarget = pane.inlineTarget !== null;
    if (!nextEditMode) {
        const capturedGeneration = state.vaultGeneration;
        controllers.save.clearAutoSaveTimer(pane.paneId);
        controllers.save.clearRawValidationTimer(pane.paneId);
        controllers.inline.clearPendingInlineBlur(pane.paneId);
        autocomplete.close();
        if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
            return;
        }
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            (runtime.windows && runtime.windows.get(pane.paneId) !== pane)
        ) {
            return;
        }
        pane.inlineTarget = null;
        pane.draftTitle = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        pane.highlightedBlockId = null;
        const activeView = getActiveWindowView(state.workspace, pane.paneId);
        if (activeView !== null) {
            activeView.highlightedBlockId = null;
        }
        if (pane.viewport) {
            pane.viewport.moveFileForm.hidden = true;
        }
    }
    pane.editMode = nextEditMode;
    setActiveViewEditMode(state.workspace, nextEditMode, pane.paneId);
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        modeToggleOnly: !hadInlineTarget,
        syncRawText: pane.rawMode && !nextEditMode,
    });
    runtime.markSessionStateDirty();
}

/**
 * Toggles the active `.nom` document in `paneId` between rendered view (`false`) and Raw `.nom` source (`true`).
 * Refuses to deactivate Raw mode while a `.nom` syntax or validation error exists.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} nextRawMode Target raw source flag.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function setRawMode(runtime, controllers, nextRawMode, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { autocomplete, state } = runtime;
    if (
        typeof nextRawMode !== "boolean" ||
        nextRawMode === pane.rawMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null)
    ) {
        return;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.inline.clearPendingInlineBlur(pane.paneId);
    autocomplete.close();
    if (
        nextRawMode &&
        !pane.rawMode &&
        !pane.isPreservingDisplayScroll &&
        pane.viewport?.workspaceScroll &&
        Number.isFinite(pane.viewport.workspaceScroll.scrollTop)
    ) {
        const activeView = getActiveWindowView(state.workspace, pane.paneId);
        if (activeView !== null) {
            activeView.scrollTop = Math.max(0, Math.round(pane.viewport.workspaceScroll.scrollTop));
        }
    }

    const capturedGeneration = state.vaultGeneration;
    if (pane.editMode && !(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
        return;
    }
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        (runtime.windows && runtime.windows.get(pane.paneId) !== pane)
    ) {
        return;
    }
    if (
        !nextRawMode &&
        (isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId)) ||
            pane.activeDetail === null)
    ) {
        pane.rawMode = true;
        controllers.renderer.renderActiveWorkspace(pane.paneId, {
            scrollToError: true,
            syncRawText: false,
        });
        controllers.save.setNotice("Fix .nom syntax errors before leaving Raw mode.", "error");
        return;
    }

    pane.inlineTarget = null;
    pane.draftTitle = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.rawMode = nextRawMode;
    setActiveViewRawMode(state.workspace, nextRawMode, pane.paneId);
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        restoreActiveViewScroll: !nextRawMode,
        syncRawText: nextRawMode,
    });
    runtime.markSessionStateDirty();
}
