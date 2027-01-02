// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window runtime state factory, reset, and folder-rename path rewrite helpers for `app-docs`.
 */

import { cancelRuntimeTimer } from "./app_docs_runtime.js";
import { clearTreeSelection, createTreeSelectionState } from "./file_tree_selection.js";
import { syncRawActiveLineHighlight } from "./raw_editor.js";
import { createRawWrapMeasureCache, resetRawWrapMeasureCache } from "./raw_editor_wrap.js";
import { parentFolderPath, rewriteFolderPrefix } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime & {
 *   lastReportedActiveEntityKey?: string,
 *   lastShellDirty?: boolean | null,
 *   lastShellTitle?: string | null,
 *   pluginHostRenderSeq?: number,
 *   renamingFilePath?: string | null,
 *   renamingFolderPath?: string | null,
 * }} AppBasePaneRuntimeExtended
 */

/**
 * Creates a fresh monomorphic runtime state record for one mounted `app-docs` Tile Window.
 * @param {string} paneId Shell-assigned window ID.
 * @param {WindowShellApi | null} [windowShell] Frozen Window Shell capability handle.
 * @param {StratomiconUiApi["selection"] | null} [selectionApi] Optional UI kit selection engine.
 * @returns {AppBasePaneRuntimeExtended}
 */
export function createWorkspacePaneRuntime(paneId, windowShell = null, selectionApi = null) {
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
        backlinksFilter: "",
        blockDragController: null,
        bookmarksFilter: "",
        container: null,
        displayRenderPromise: null,
        displayRenderSeq: 0,
        displayTransitionSeq: 0,
        disposers: [],
        document: null,
        documentKey: null,
        documentUnsubscribe: null,
        draftFile: null,
        draftTitle: null,
        drawerContainers: {
            backlinks: null,
            bookmarks: null,
            files: null,
            history: null,
            outgoing: null,
            outline: null,
            search: null,
            tags: null,
        },
        drawers: {
            backlinks: null,
            bookmarks: null,
            files: null,
            history: null,
            outgoing: null,
            outline: null,
            search: null,
            tags: null,
        },
        editMode: false,
        externalChangeConflict: null,
        fileDragController: null,
        fileTreeCallbacks: null,
        fileTreeSelection: createTreeSelectionState(selectionApi),
        filterDirective: "all",
        headerActionsPromoted: false,
        highlightedBlockId: null,
        inlineAutoSaved: false,
        inlineBlurState: {
            pendingTask: null,
            pendingTimerId: null,
        },
        inlineOriginFile: null,
        inlineTarget: null,
        isApplyingTemplate: false,
        isCommittingInline: false,
        isPreservingDisplayScroll: false,
        isPrimaryDom: false,
        isTileHidden: false,
        lastReportedActiveEntityKey: "",
        lastSavedRawSource: "",
        lastShellDirty: null,
        lastShellIcon: null,
        lastShellSubtitle: null,
        lastShellTitle: null,
        loadSequence: 0,
        outgoingFilter: "",
        outlineFilter: "",
        outlineHeadingsOnly: false,
        paneId,
        pendingHiddenFileTreeRefresh: false,
        pendingHiddenLinksRefresh: false,
        pendingHiddenRightPanelRefresh: false,
        pluginHostRenderSeq: 0,
        rawLineNumbersCache: {
            activeLine: 0,
            errorEndLine: 0,
            errorStartLine: 0,
            lastCursorOffset: -1,
            lastDiagnostic: null,
            lastSelectionEnd: -1,
            lastText: null,
            lineCount: 0,
            visualRowCounts: null,
            wasWrapped: false,
        },
        rawMode: false,
        rawTextEditor: null,
        rawValidationSeq: 0,
        rawValidationTimerId: null,
        rawWrapMeasureCache: createRawWrapMeasureCache(),
        rawWrapResizeObserver: null,
        renamingFilePath: null,
        renamingFolderPath: null,
        renderedDisplayEntityId: null,
        searchHasMore: false,
        searchLoading: false,
        searchNextCursor: null,
        searchNextOffset: null,
        searchQuery: "",
        searchRequestSeq: 0,
        searchResults: [],
        searchTagFilter: "",
        searchTimerId: null,
        searchTotalCount: 0,
        tagsFilter: "",
        unlinkedMentionsCacheKey: null,
        unlinkedMentionsExpanded: true,
        unlinkedMentionsInFlightKey: null,
        unlinkedMentionsItems: [],
        unlinkedMentionsLinkingEntityIds: new Set(),
        unlinkedMentionsLoading: false,
        unlinkedMentionsRequestSeq: 0,
        unlinkedMentionsTermsKey: null,
        unlinkedMentionsTruncated: false,
        viewId: `win:${paneId}`,
        viewport: null,
        windowShell,
        wordCountPending: false,
        wordCountTimerId: null,
    };
}

/**
 * Returns true when `pane` holds no open `.nom` entity, invalid `.nom`, or non-`.nom` vault file.
 * @param {AppBasePaneRuntimeExtended} pane Target window runtime.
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
 * Clears timers, active drags, plugin hosts, rename state, and document/file state on one window
 * without detaching its DOM container.
 * @param {AppBasePaneRuntimeExtended} pane Target window runtime.
 * @param {import("./workspace_types.js").AppBaseRuntime | null} [runtime] Optional workspace runtime for scoped timer cancellation.
 */
export function resetPaneRuntimeState(pane, runtime = null) {
    pane.blockDragController?.cancel();
    pane.fileDragController?.cancel();
    clearTreeSelection(pane.fileTreeSelection, runtime?.ui?.selection ?? null);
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
        cancelRuntimeTimer(runtime, pane.autoSaveTimerId);
        pane.autoSaveTimerId = null;
    }
    if (pane.rawValidationTimerId !== null) {
        cancelRuntimeTimer(runtime, pane.rawValidationTimerId);
        pane.rawValidationTimerId = null;
    }
    if (pane.wordCountTimerId !== null && pane.wordCountTimerId !== undefined) {
        cancelRuntimeTimer(runtime, pane.wordCountTimerId);
        pane.wordCountTimerId = null;
    }
    pane.wordCountPending = false;
    pane.rawValidationSeq += 1;
    pane.displayRenderSeq += 1;
    pane.displayTransitionSeq = (pane.displayTransitionSeq ?? 0) + 1;
    pane.pluginHostRenderSeq = (pane.pluginHostRenderSeq ?? 0) + 1;
    pane.loadSequence += 1;
    pane.displayRenderPromise = null;
    pane.inlineBlurState.pendingTask = null;
    if (pane.inlineBlurState.pendingTimerId !== null) {
        cancelRuntimeTimer(runtime, pane.inlineBlurState.pendingTimerId);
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
    pane.isApplyingTemplate = false;
    pane.isCommittingInline = false;
    pane.isPreservingDisplayScroll = false;
    pane.lastSavedRawSource = "";
    pane.lastShellDirty = null;
    pane.lastShellTitle = null;
    pane.pendingHiddenFileTreeRefresh = false;
    pane.pendingHiddenLinksRefresh = false;
    pane.pendingHiddenRightPanelRefresh = false;
    pane.rawLineNumbersCache = {
        activeLine: 0,
        errorEndLine: 0,
        errorStartLine: 0,
        lastCursorOffset: -1,
        lastDiagnostic: null,
        lastSelectionEnd: -1,
        lastText: null,
        lineCount: 0,
        visualRowCounts: null,
        wasWrapped: false,
    };
    pane.rawMode = false;
    pane.rawTextEditor = null;
    resetRawWrapMeasureCache(pane.rawWrapMeasureCache);
    pane.rawWrapResizeObserver?.disconnect?.();
    pane.rawWrapResizeObserver = null;
    syncRawActiveLineHighlight(pane.viewport, 0, null);
    pane.renamingFilePath = null;
    pane.renamingFolderPath = null;
    pane.renderedDisplayEntityId = null;
    pane.unlinkedMentionsCacheKey = null;
    pane.unlinkedMentionsInFlightKey = null;
    pane.unlinkedMentionsItems = [];
    pane.unlinkedMentionsLinkingEntityIds?.clear();
    pane.unlinkedMentionsLoading = false;
    pane.unlinkedMentionsRequestSeq = (pane.unlinkedMentionsRequestSeq ?? 0) + 1;
    pane.unlinkedMentionsTermsKey = null;
    pane.unlinkedMentionsTruncated = false;
    if (pane.viewport?.displayBlocks?.style) {
        pane.viewport.displayBlocks.style.minHeight = "";
    }
    if (pane.viewport?.externalChangeBanner) {
        pane.viewport.externalChangeBanner.hidden = true;
    }
}

/**
 * Rewrites `pane`'s active vault file, invalid `.nom`, and `.nom` detail paths when inside a renamed folder.
 * @param {AppBasePaneRuntimeExtended} pane Target window runtime.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @param {{ deferDocumentRekey?: boolean, hideMoveForm?: boolean }} [options] Optional UI and rekey behavior flags.
 * @returns {{ docChanged: boolean, fileChanged: boolean, invalidNomChanged: boolean, rewrittenPath: string | null }}
 */
export function rewritePanePathsForFolderRename(pane, oldFolderPath, newFolderPath, options = {}) {
    let fileChanged = false;
    let invalidNomChanged = false;
    let docChanged = false;
    /** @type {string | null} */
    let rewrittenPath = null;
    const deferDocumentRekey = Boolean(options.deferDocumentRekey);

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
            pane.document?.updateMetadata(
                deferDocumentRekey
                    ? { vaultFile: nextActiveFile }
                    : { relativePath: rewrittenFilePath, vaultFile: nextActiveFile }
            );
            if (
                pane.viewport?.viewHeaderEmptyTitle &&
                pane.activeDetail === null &&
                pane.activeInvalidNom === null
            ) {
                pane.viewport.viewHeaderEmptyTitle.textContent = rewrittenFilePath;
            }
            rewrittenPath = rewrittenFilePath;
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
            pane.document?.updateMetadata(
                deferDocumentRekey
                    ? { invalidNom: pane.activeInvalidNom }
                    : { invalidNom: pane.activeInvalidNom, relativePath: rewrittenInvalidPath }
            );
            if (pane.viewport) {
                pane.viewport.docPathButton.textContent = rewrittenInvalidPath;
                pane.viewport.docPathButton.title = rewrittenInvalidPath;
            }
            rewrittenPath = rewrittenInvalidPath;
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
            pane.document?.updateMetadata(
                deferDocumentRekey
                    ? { detail: pane.activeDetail }
                    : { detail: pane.activeDetail, relativePath: rewrittenDocPath }
            );
            if (pane.viewport) {
                pane.viewport.docPathButton.textContent = rewrittenDocPath;
                pane.viewport.docPathButton.title = pane.editMode
                    ? "Move or rename .nom file"
                    : rewrittenDocPath;
                pane.viewport.movePathInput.value = rewrittenDocPath;
                if (options.hideMoveForm) {
                    pane.viewport.moveFileForm.hidden = true;
                }
            }
            rewrittenPath = rewrittenDocPath;
            docChanged = true;
        }
    }

    return { docChanged, fileChanged, invalidNomChanged, rewrittenPath };
}
