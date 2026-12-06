// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane runtime state factory, reset, and right-to-left promotion transfer helpers for `app-base`.
 */

/**
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates a fresh monomorphic runtime state record for one viewport pane (`"left"` or `"right"`).
 * @param {ViewportPaneId} paneId Pane slot identifier.
 * @returns {AppBasePaneRuntime}
 */
export function createWorkspacePaneRuntime(paneId) {
    return {
        activeDetail: null,
        activeDisplayView: null,
        activeInvalidNom: null,
        activeLayer2Validation: null,
        activeNomDiagnostic: null,
        activePluginHost: null,
        activeRulesetErrors: [],
        activeVaultFile: null,
        autoSaveTimerId: null,
        blockDragController: null,
        container: null,
        displayRenderPromise: null,
        displayRenderSeq: 0,
        disposers: [],
        draftFile: null,
        draftTitle: null,
        editMode: false,
        externalChangeConflict: null,
        highlightedBlockId: null,
        inlineAutoSaved: false,
        inlineBlurState: {
            pendingTask: null,
            pendingTimerId: null,
        },
        inlineOriginFile: null,
        inlineTarget: null,
        isCommittingInline: false,
        lastSavedRawSource: "",
        paneId,
        rawLineNumbersCache: {
            activeLine: 0,
            errorEndLine: 0,
            errorStartLine: 0,
            lineCount: 0,
        },
        rawMode: false,
        rawTextEditor: null,
        rawValidationSeq: 0,
        rawValidationTimerId: null,
        viewport: null,
    };
}

/**
 * Clears timers, plugin hosts, and document/file state on one viewport pane without detaching its DOM container.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
export function resetPaneRuntimeState(pane) {
    if (pane.autoSaveTimerId !== null) {
        clearTimeout(pane.autoSaveTimerId);
        pane.autoSaveTimerId = null;
    }
    if (pane.rawValidationTimerId !== null) {
        clearTimeout(pane.rawValidationTimerId);
        pane.rawValidationTimerId = null;
    }
    pane.rawValidationSeq += 1;
    pane.displayRenderSeq += 1;
    pane.displayRenderPromise = null;
    pane.inlineBlurState.pendingTask = null;
    if (pane.inlineBlurState.pendingTimerId !== null) {
        clearTimeout(pane.inlineBlurState.pendingTimerId);
        pane.inlineBlurState.pendingTimerId = null;
    }
    if (pane.activeDisplayView !== null) {
        pane.activeDisplayView.dispose();
        pane.activeDisplayView = null;
    }
    if (pane.activePluginHost !== null) {
        pane.activePluginHost.dispose();
        pane.activePluginHost = null;
    }
    pane.activeDetail = null;
    pane.activeInvalidNom = null;
    pane.activeLayer2Validation = null;
    pane.activeNomDiagnostic = null;
    pane.activeRulesetErrors = [];
    pane.activeVaultFile = null;
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.editMode = false;
    pane.externalChangeConflict = null;
    pane.highlightedBlockId = null;
    pane.inlineAutoSaved = false;
    pane.inlineOriginFile = null;
    pane.inlineTarget = null;
    pane.isCommittingInline = false;
    pane.lastSavedRawSource = "";
    pane.rawLineNumbersCache = {
        activeLine: 0,
        errorEndLine: 0,
        errorStartLine: 0,
        lineCount: 0,
    };
    pane.rawMode = false;
    pane.rawTextEditor = null;
    if (pane.viewport?.externalChangeBanner) {
        pane.viewport.externalChangeBanner.hidden = true;
    }
}

/**
 * Copies loaded document, raw buffer, mode, and conflict state from `sourcePane` to `targetPane`
 * when collapsing a split promotes the right pane into the primary left pane.
 * Returns any preserved unsaved Raw `.nom` editor text so the caller can restore it after rendering.
 * @param {AppBasePaneRuntime} sourcePane Pane being promoted (typically `"right"`).
 * @param {AppBasePaneRuntime} targetPane Destination pane (typically `"left"`).
 * @returns {{ preservedRawText: string | null, preservedRawTextFileContent: string | null }}
 */
export function transferPaneRuntimeState(sourcePane, targetPane) {
    const sourceRawText =
        sourcePane.viewport?.rawNomEditor &&
        (sourcePane.activeDetail !== null || sourcePane.activeInvalidNom !== null)
            ? sourcePane.viewport.rawNomEditor.value
            : null;
    const sourceRawTextFileContent =
        sourcePane.activeVaultFile?.kind === "raw_text" && sourcePane.rawTextEditor !== null
            ? sourcePane.rawTextEditor.getContent()
            : null;

    resetPaneRuntimeState(targetPane);
    targetPane.activeDetail = sourcePane.activeDetail;
    targetPane.activeInvalidNom = sourcePane.activeInvalidNom;
    targetPane.activeLayer2Validation = sourcePane.activeLayer2Validation;
    targetPane.activeNomDiagnostic = sourcePane.activeNomDiagnostic;
    targetPane.activeRulesetErrors = sourcePane.activeRulesetErrors;
    targetPane.activeVaultFile = sourcePane.activeVaultFile;
    targetPane.draftFile = sourcePane.draftFile;
    targetPane.draftTitle = sourcePane.draftTitle;
    targetPane.editMode = sourcePane.editMode;
    targetPane.externalChangeConflict = sourcePane.externalChangeConflict;
    targetPane.highlightedBlockId = sourcePane.highlightedBlockId;
    targetPane.inlineAutoSaved = false;
    targetPane.inlineOriginFile = null;
    targetPane.inlineTarget = null;
    targetPane.lastSavedRawSource = sourcePane.lastSavedRawSource;
    targetPane.rawMode = sourcePane.rawMode;

    resetPaneRuntimeState(sourcePane);
    return {
        preservedRawText: sourceRawText,
        preservedRawTextFileContent: sourceRawTextFileContent,
    };
}

/**
 * Updates visibility of Split right and Close pane header buttons across all mounted panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function syncPaneHeaderSplitButtons(runtime) {
    const isSplit = Boolean(runtime.state.workspace.split);
    for (const pane of runtime.getMountedPanes()) {
        const viewport = pane.viewport;
        if (!viewport) {
            continue;
        }
        if (viewport.splitViewportButton) {
            viewport.splitViewportButton.hidden = isSplit;
        }
        if (viewport.closeSplitPaneButton) {
            viewport.closeSplitPaneButton.hidden = !isSplit;
        }
    }
}
