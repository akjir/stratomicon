// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane runtime state factory, reset, folder-rename path rewrite, and right-to-left promotion
 * transfer helpers for `app-base`.
 */

import { parentFolderPath, rewriteFolderPrefix } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseTransferredPaneState} AppBaseTransferredPaneState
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
        document: null,
        documentKey: null,
        documentUnsubscribe: null,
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
        loadSequence: 0,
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
        viewId: `pane:${paneId}`,
        viewport: null,
    };
}

/**
 * Returns true when `pane` holds no open `.nom` entity, invalid `.nom`, or non-`.nom` vault file.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {boolean}
 */
export function isPaneRuntimeEmpty(pane) {
    return (
        pane.activeDetail === null &&
        pane.activeVaultFile === null &&
        pane.activeInvalidNom === null
    );
}

/**
 * Clears timers, plugin hosts, and document/file state on one viewport pane without detaching its DOM container.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
export function resetPaneRuntimeState(pane) {
    if (pane.documentUnsubscribe !== null) {
        pane.documentUnsubscribe();
        pane.documentUnsubscribe = null;
    }
    if (pane.document !== null) {
        const previousDoc = pane.document;
        pane.document = null;
        pane.documentKey = null;
        previousDoc.release(pane.viewId);
    }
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
    pane.loadSequence += 1;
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
 * Rewrites `pane`'s active vault file, invalid `.nom`, and `.nom` detail paths when inside a renamed folder.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @param {{ hideMoveForm?: boolean }} [options] Optional UI behavior flags.
 * @returns {{ docChanged: boolean, fileChanged: boolean, invalidNomChanged: boolean }}
 */
export function rewritePanePathsForFolderRename(pane, oldFolderPath, newFolderPath, options = {}) {
    let fileChanged = false;
    let invalidNomChanged = false;
    let docChanged = false;

    if (pane.activeVaultFile !== null) {
        const rewrittenFilePath = rewriteFolderPrefix(
            pane.activeVaultFile.relativePath,
            oldFolderPath,
            newFolderPath
        );
        if (rewrittenFilePath !== null) {
            const nextActiveFile = {
                ...pane.activeVaultFile,
                relativePath: rewrittenFilePath,
            };
            if ("folderPath" in nextActiveFile) {
                nextActiveFile.folderPath = parentFolderPath(rewrittenFilePath);
            }
            pane.activeVaultFile = nextActiveFile;
            pane.document?.updateMetadata({
                relativePath: rewrittenFilePath,
                vaultFile: nextActiveFile,
            });
            fileChanged = true;
        }
    }

    if (pane.activeInvalidNom !== null) {
        const rewrittenInvalidPath = rewriteFolderPrefix(
            pane.activeInvalidNom.relativePath,
            oldFolderPath,
            newFolderPath
        );
        if (rewrittenInvalidPath !== null) {
            pane.activeInvalidNom = {
                ...pane.activeInvalidNom,
                relativePath: rewrittenInvalidPath,
            };
            pane.document?.updateMetadata({
                invalidNom: pane.activeInvalidNom,
                relativePath: rewrittenInvalidPath,
            });
            if (pane.viewport) {
                pane.viewport.docPathButton.textContent = rewrittenInvalidPath;
            }
            invalidNomChanged = true;
        }
    }

    if (pane.activeDetail !== null) {
        const rewrittenDocPath = rewriteFolderPrefix(
            pane.activeDetail.relativePath,
            oldFolderPath,
            newFolderPath
        );
        if (rewrittenDocPath !== null) {
            pane.activeDetail = {
                ...pane.activeDetail,
                relativePath: rewrittenDocPath,
            };
            pane.document?.updateMetadata({
                detail: pane.activeDetail,
                relativePath: rewrittenDocPath,
            });
            if (pane.viewport) {
                pane.viewport.docPathButton.textContent = rewrittenDocPath;
                pane.viewport.movePathInput.value = rewrittenDocPath;
                if (options.hideMoveForm) {
                    pane.viewport.moveFileForm.hidden = true;
                }
            }
            docChanged = true;
        }
    }

    return { docChanged, fileChanged, invalidNomChanged };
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

/**
 * Copies loaded document, raw buffer, mode, and conflict state from `sourcePane` to `targetPane`
 * when collapsing a split promotes the right pane into the primary left pane.
 * Returns any preserved unsaved buffers and conflict text so the caller can restore them cleanly.
 * @param {AppBasePaneRuntime} sourcePane Pane being promoted (typically `"right"`).
 * @param {AppBasePaneRuntime} targetPane Destination pane (typically `"left"`).
 * @returns {AppBaseTransferredPaneState}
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
    const sourceRawTextDirty = Boolean(
        sourcePane.activeVaultFile?.kind === "raw_text" && sourcePane.rawTextEditor?.isDirty()
    );
    const sourceExternalChangeMessage =
        sourcePane.externalChangeConflict !== null
            ? (sourcePane.externalChangeConflict.message ??
              sourcePane.viewport?.externalChangeMessage?.textContent ??
              "This file changed outside the editor. Unsaved local edits are preserved.")
            : null;

    const sourceDocument = sourcePane.document;
    // Retain on target BEFORE resetting either pane so shared DocumentInstance refCount never hits zero.
    if (sourceDocument !== null) {
        sourceDocument.retain(targetPane.viewId);
    }

    resetPaneRuntimeState(targetPane);
    targetPane.document = sourceDocument;
    targetPane.documentKey = sourceDocument?.key ?? null;
    targetPane.activeDetail = sourcePane.activeDetail;
    targetPane.activeInvalidNom = sourcePane.activeInvalidNom;
    targetPane.activeLayer2Validation = sourcePane.activeLayer2Validation;
    targetPane.activeNomDiagnostic = sourcePane.activeNomDiagnostic;
    targetPane.activeRulesetErrors = sourcePane.activeRulesetErrors;
    targetPane.activeVaultFile = sourcePane.activeVaultFile;
    targetPane.draftFile = sourcePane.draftFile;
    targetPane.draftTitle = sourcePane.draftTitle;
    targetPane.editMode = sourcePane.editMode;
    targetPane.externalChangeConflict =
        sourcePane.externalChangeConflict !== null
            ? {
                  ...sourcePane.externalChangeConflict,
                  message: sourceExternalChangeMessage ?? undefined,
              }
            : null;
    targetPane.highlightedBlockId = sourcePane.highlightedBlockId;
    targetPane.inlineAutoSaved = false;
    targetPane.inlineOriginFile = null;
    targetPane.inlineTarget = null;
    targetPane.lastSavedRawSource = sourcePane.lastSavedRawSource;
    targetPane.rawMode = sourcePane.rawMode;

    resetPaneRuntimeState(sourcePane);
    return {
        preservedExternalChangeMessage: sourceExternalChangeMessage,
        preservedRawText: sourceRawText,
        preservedRawTextDirty: sourceRawTextDirty,
        preservedRawTextFileContent: sourceRawTextFileContent,
    };
}
