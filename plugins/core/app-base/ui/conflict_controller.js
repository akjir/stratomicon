// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unified OCC and multi-device Sync conflict resolution controller for `app-base`.
 * Coordinates conflict list hydration, status/sidebar indicators, safe-DOM comparison dialogs,
 * OCC `DocumentStateMachine` transitions (`Conflict -> Loading -> Clean` and `Conflict -> Dirty -> Clean`),
 * `resolveSyncConflict` execution, and split-view synchronization.
 */

import {
    buildOccBlockDiffs,
    buildUnifiedConflictList,
    formatNomBlockForDiff,
} from "./conflict_model.js";
import {
    renderConflictOverview,
    renderOccConflictDetail,
    renderSyncConflictDetail,
    syncConflictIndicatorButton,
} from "./conflict_view.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile } from "./editor_model.js";
import { isRevisionConflictError, recordEntityRevision, reportRevisionConflict } from "./save_queue.js";
import { formatErrorMessage, normalizeVaultRelativePath } from "./workspace_helpers.js";

/**
 * @typedef {import("./conflict_model.js").OccConflictComparisonModel} OccConflictComparisonModel
 * @typedef {import("./conflict_model.js").UnifiedConflictListItem} UnifiedConflictListItem
 * @typedef {import("./workspace_types.js").AppBaseConflictController} AppBaseConflictController
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the unified conflict inspection and resolution controller for one `app-base` activation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseConflictController}
 */
export function createConflictController(runtime, controllers) {
    /** @type {{ close: () => void } | null} */
    let activeDialogHandle = null;
    /** @type {HTMLElement | null} */
    let previouslyFocusedElement = null;

    let isReplacingDialog = false;

    const restoreSavedFocus = () => {
        if (
            previouslyFocusedElement !== null &&
            typeof previouslyFocusedElement.focus === "function"
        ) {
            const restoreTarget = previouslyFocusedElement;
            previouslyFocusedElement = null;
            restoreTarget.focus();
        }
    };

    const closeActiveDialog = () => {
        if (activeDialogHandle !== null) {
            const handle = activeDialogHandle;
            activeDialogHandle = null;
            handle.close();
        }
        if (!isReplacingDialog) {
            restoreSavedFocus();
        }
    };

    const syncIndicators = () => {
        const occCount = countUniqueOccConflicts(runtime);
        const totalCount = (runtime.state.syncConflicts?.length ?? 0) + occCount;
        syncConflictIndicatorButton(runtime.elements.syncConflictsStatusButton, totalCount);
        for (const pane of runtime.getVisiblePanes()) {
            syncConflictIndicatorButton(pane.drawers.files?.syncConflictsBanner, totalCount);
        }
    };

    const refreshSyncConflicts = async () => {
        if (runtime.disposed || typeof runtime.transport.listSyncConflicts !== "function") {
            runtime.state.syncConflicts = [];
            syncIndicators();
            return [];
        }
        const capturedGeneration = runtime.state.vaultGeneration;
        try {
            const reports = await runtime.transport.listSyncConflicts();
            if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                return [];
            }
            runtime.state.syncConflicts = Array.isArray(reports) ? reports : [];
            syncIndicators();
            return runtime.state.syncConflicts;
        } catch {
            if (!runtime.disposed && runtime.state.vaultGeneration === capturedGeneration) {
                syncIndicators();
            }
            return runtime.state.syncConflicts ?? [];
        }
    };

    /**
     * Opens a single active modal dialog via `shell.showDialog` or a safe-DOM fallback backdrop.
     * @param {string} title Modal heading text.
     * @param {(bodyHost: HTMLElement) => ({ firstFocusable: HTMLElement | null } | null)} mountBody Body mount function.
     */
    const openManagedDialog = (title, mountBody) => {
        if (activeDialogHandle !== null) {
            isReplacingDialog = true;
            const previous = activeDialogHandle;
            activeDialogHandle = null;
            previous.close();
            isReplacingDialog = false;
        } else {
            previouslyFocusedElement =
                /** @type {HTMLElement | null} */ (runtime.documentObject?.activeElement ?? null);
        }

        const handleDismiss = () => {
            if (isReplacingDialog) {
                return;
            }
            activeDialogHandle = null;
            restoreSavedFocus();
        };

        /** @type {HTMLElement | null} */
        let focusTarget = null;
        if (typeof runtime.shell.showDialog === "function") {
            activeDialogHandle = runtime.shell.showDialog({
                body(bodyHost) {
                    const mounted = mountBody(bodyHost);
                    focusTarget = mounted?.firstFocusable ?? null;
                    return handleDismiss;
                },
                title,
                width: "lg",
            });
        } else {
            activeDialogHandle = mountFallbackDialog(
                runtime.documentObject,
                title,
                (bodyHost) => {
                    const mounted = mountBody(bodyHost);
                    focusTarget = mounted?.firstFocusable ?? null;
                },
                handleDismiss
            );
        }
        if (focusTarget !== null && typeof focusTarget.focus === "function") {
            focusTarget.focus();
        }
    };

    const openConflictOverview = async () => {
        await refreshSyncConflicts();
        if (runtime.disposed) {
            return;
        }
        const items = buildUnifiedConflictList(
            runtime.getVisiblePanes(),
            runtime.state.syncConflicts ?? []
        );
        openManagedDialog("Conflict resolution", (bodyHost) =>
            renderConflictOverview(runtime.documentObject, runtime.ui, bodyHost, items, {
                onClose: () => closeActiveDialog(),
                onInspectItem: (item) => {
                    if (item.mode === "occ" && item.paneId !== null) {
                        void openOccConflictDialog(item.paneId, { fromOverview: true });
                    } else if (item.conflictId !== null) {
                        void openSyncConflictDialog(item.conflictId, { fromOverview: true });
                    }
                },
                onRefresh: () => void openConflictOverview(),
            })
        );
    };

    /**
     * Opens the unified OCC comparison and resolution dialog for the conflicted document in `paneId`.
     * @param {string} [paneId] Target window ID.
     * @param {{ fromOverview?: boolean }} [options] Dialog navigation options.
     */
    const openOccConflictDialog = async (paneId, options = {}) => {
        const pane = runtime.getPane(paneId);
        if (pane === null) {
            return;
        }
        const doc = pane.document ?? null;
        if (pane.externalChangeConflict === null && doc?.state.conflict === null) {
            return;
        }
        const capturedGeneration = runtime.state.vaultGeneration;
        const comparison = await buildLiveOccComparison(runtime, pane);
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }

        openManagedDialog(`Resolve editor conflict: ${comparison.relativePath}`, (bodyHost) =>
            renderOccConflictDetail(runtime.documentObject, runtime.ui, bodyHost, comparison, {
                fromOverview: Boolean(options.fromOverview),
                onAdoptDisk: async () => {
                    await executeOccAdoptDisk(runtime, controllers, pane, comparison);
                    syncIndicators();
                    closeActiveDialog();
                },
                onBack: () => void openConflictOverview(),
                onClose: () => closeActiveDialog(),
                onKeepLocalOnNewBase: async () => {
                    await executeOccKeepLocalOnNewBase(runtime, controllers, pane, comparison);
                    syncIndicators();
                    closeActiveDialog();
                },
                onManualMergeSave: async (mergedText) => {
                    await executeOccManualMergeSave(
                        runtime,
                        controllers,
                        pane,
                        comparison,
                        mergedText
                    );
                    syncIndicators();
                    closeActiveDialog();
                },
            })
        );
    };

    /**
     * Opens the unified multi-device Sync conflict comparison and resolution dialog for `conflictId`.
     * @param {string} conflictId Persisted sync conflict identifier.
     * @param {{ fromOverview?: boolean }} [options] Dialog navigation options.
     */
    const openSyncConflictDialog = async (conflictId, options = {}) => {
        if (runtime.disposed || typeof runtime.transport.getSyncConflict !== "function") {
            return;
        }
        const capturedGeneration = runtime.state.vaultGeneration;
        let detail = null;
        try {
            detail = await runtime.transport.getSyncConflict(conflictId);
        } catch (error) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
            return;
        }
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration || detail === null) {
            return;
        }

        openManagedDialog(`Resolve sync conflict: ${detail.report.relativePath}`, (bodyHost) =>
            renderSyncConflictDetail(runtime.documentObject, runtime.ui, bodyHost, detail, {
                fromOverview: Boolean(options.fromOverview),
                onBack: () => void openConflictOverview(),
                onClose: () => closeActiveDialog(),
                onRefreshDetail: async () => {
                    await openSyncConflictDialog(conflictId, options);
                },
                onResolve: async (resolutionChoice) => {
                    const result = await executeSyncResolution(
                        runtime,
                        controllers,
                        detail,
                        resolutionChoice
                    );
                    runtime.state.syncConflicts = (runtime.state.syncConflicts ?? []).filter(
                        (entry) => entry.conflictId !== conflictId
                    );
                    syncIndicators();
                    await reconcileOpenDocumentsAfterSyncResolution(
                        runtime,
                        controllers,
                        detail,
                        result
                    );
                    controllers.save.setNotice(
                        `Resolved sync conflict for ${result.relativePath}.`,
                        "success"
                    );
                    if (options.fromOverview && result.remainingConflictCount > 0) {
                        await openConflictOverview();
                    } else {
                        closeActiveDialog();
                    }
                    void refreshSyncConflicts();
                },
            })
        );
    };

    return {
        closeActiveDialog,
        dispose: closeActiveDialog,
        openConflictOverview,
        openOccConflictDialog,
        openSyncConflictDialog,
        refreshSyncConflicts,
        syncIndicators,
    };
}

/**
 * Fetches live disk state for a pane currently in OCC `Conflict` state and builds a side-by-side comparison model.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Conflicted pane runtime.
 * @returns {Promise<OccConflictComparisonModel>}
 */
async function buildLiveOccComparison(runtime, pane) {
    const doc = pane.document ?? null;
    const conflict = pane.externalChangeConflict ?? doc?.state.conflict ?? null;
    const entityId = conflict?.entityId ?? pane.activeDetail?.file?.entity?.id ?? null;
    const relativePath =
        conflict?.relativePath ??
        pane.activeDetail?.relativePath ??
        pane.activeInvalidNom?.relativePath ??
        pane.activeVaultFile?.relativePath ??
        "Unknown file";
    const isNom = pane.activeDetail !== null || pane.activeInvalidNom !== null || relativePath.endsWith(".nom");
    const expectedRevision =
        doc?.state.conflict?.expectedRevision ??
        doc?.revision ??
        pane.activeDetail?.revision ??
        (pane.activeVaultFile && "revision" in pane.activeVaultFile
            ? pane.activeVaultFile.revision
            : null);

    let localText = null;
    if (pane.activeVaultFile?.kind === "raw_text") {
        localText = pane.rawTextEditor?.getContent() ?? pane.activeVaultFile.content ?? "";
    } else if (pane.rawMode && pane.viewport?.rawNomEditor) {
        localText = pane.viewport.rawNomEditor.value;
    } else if (pane.draftFile !== null) {
        localText = formatNomFileDraftForPreview(pane.draftFile);
    } else if (pane.activeDetail !== null) {
        localText = pane.activeDetail.rawNom;
    } else if (pane.activeInvalidNom !== null) {
        localText = pane.activeInvalidNom.rawNom;
    }

    let deletedOnDisk = Boolean(conflict?.deleted);
    let currentDiskRevision = doc?.state.conflict?.currentRevision ?? null;
    let diskText = null;
    /** @type {NomFile | null} */
    let diskFile = null;

    try {
        if (entityId !== null && typeof runtime.transport.getEntity === "function") {
            const liveEntity = await runtime.transport.getEntity(entityId);
            deletedOnDisk = false;
            currentDiskRevision = liveEntity.revision;
            diskText = liveEntity.rawNom;
            diskFile = liveEntity.file;
        } else if (typeof runtime.transport.openVaultFile === "function") {
            const opened = await runtime.transport.openVaultFile(relativePath);
            deletedOnDisk = false;
            if (opened.kind === "nom_entity") {
                currentDiskRevision = opened.detail.revision;
                diskText = opened.detail.rawNom;
                diskFile = opened.detail.file;
            } else if (opened.kind === "invalid_nom") {
                currentDiskRevision = opened.revision;
                diskText = opened.rawNom;
            } else if (opened.kind === "raw_text") {
                currentDiskRevision = opened.revision;
                diskText = opened.content;
            }
        }
    } catch (error) {
        const code = /** @type {{ code?: string }} */ (error)?.code ?? "";
        if (code === "entity_not_found" || code === "file_not_found") {
            deletedOnDisk = true;
            currentDiskRevision = null;
            diskText = null;
        }
    }

    const blockDiffs =
        isNom && pane.draftFile !== null && diskFile !== null
            ? buildOccBlockDiffs(pane.draftFile, diskFile)
            : [];

    return {
        blockDiffs,
        currentDiskRevision,
        deletedOnDisk,
        diskText,
        entityId,
        expectedRevision,
        isNom,
        localText,
        paneId: pane.paneId,
        relativePath,
    };
}

/**
 * Resolves an OCC conflict by discarding unsaved local edits and reloading disk state (`Conflict -> Loading -> Clean`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target pane runtime.
 * @param {OccConflictComparisonModel} comparison Live OCC comparison model.
 */
async function executeOccAdoptDisk(runtime, controllers, pane, comparison) {
    const doc = pane.document ?? null;
    if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
        doc.transition({
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.DISCARD_REQUESTED,
            vaultGeneration: runtime.state.vaultGeneration,
        });
    }
    if (comparison.isNom) {
        await controllers.reactive.reloadActiveEntityFromDisk({ force: true, paneId: pane.paneId });
    } else {
        await controllers.reactive.reloadActiveVaultFileFromDisk({
            force: true,
            paneId: pane.paneId,
        });
    }
    controllers.save.setNotice(`Adopted disk version of ${comparison.relativePath}.`, "info");
}

/**
 * Resolves an OCC conflict by adopting the current disk revision as the new OCC base (`Conflict -> Dirty`),
 * then saving local edits cleanly (`Dirty -> Saving -> Clean`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target pane runtime.
 * @param {OccConflictComparisonModel} comparison Live OCC comparison model.
 */
async function executeOccKeepLocalOnNewBase(runtime, controllers, pane, comparison) {
    const doc = pane.document ?? null;
    const baseRevision = comparison.currentDiskRevision;
    if (!comparison.deletedOnDisk && baseRevision === null) {
        throw new Error("Could not determine the current disk revision. Refresh and try again.");
    }

    if (comparison.entityId !== null && baseRevision !== null) {
        runtime.state.entityRevisions?.set(comparison.entityId, baseRevision);
    }

    if (pane.activeVaultFile?.kind === "raw_text") {
        const localContent = pane.rawTextEditor?.getContent() ?? comparison.localText ?? "";
        if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
            doc.transition({
                baseRevision,
                draftRawText: localContent,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
        if (baseRevision !== null && "revision" in pane.activeVaultFile) {
            pane.activeVaultFile.revision = baseRevision;
        }
        const saved = await controllers.save.saveActiveRawTextFile(
            { fromAutoSave: false },
            pane.paneId
        );
        if (!saved) {
            throw new Error("Saving local text edits failed. Check the file status and retry.");
        }
        return;
    }

    if (pane.rawMode && pane.viewport?.rawNomEditor) {
        const rawSource = pane.viewport.rawNomEditor.value;
        if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
            doc.transition({
                baseRevision,
                draftRawNom: rawSource,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
        if (pane.activeDetail !== null && baseRevision !== null) {
            pane.activeDetail = { ...pane.activeDetail, revision: baseRevision };
        }
        if (pane.activeInvalidNom !== null && baseRevision !== null) {
            pane.activeInvalidNom = { ...pane.activeInvalidNom, revision: baseRevision };
        }
        const saved = await controllers.save.saveRawEntity({ fromAutoSave: false }, pane.paneId);
        if (!saved) {
            throw new Error("Saving raw .nom edits failed. Fix any syntax or conflict errors.");
        }
        return;
    }

    if (pane.draftFile !== null && pane.activeDetail !== null) {
        const draftSnapshot = cloneNomFile(pane.draftFile);
        if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
            doc.transition({
                baseRevision,
                draftFile: draftSnapshot,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
        if (baseRevision !== null) {
            pane.activeDetail = { ...pane.activeDetail, revision: baseRevision };
        }
        const saved = await controllers.save.saveStructuredEntity(
            draftSnapshot,
            `Saved local edits to ${comparison.relativePath}.`,
            null,
            pane.paneId
        );
        if (!saved) {
            throw new Error("Saving local document edits failed. Review errors and try again.");
        }
    }
}

/**
 * Resolves an OCC conflict by saving user-edited manual merge content onto the current disk base revision.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target pane runtime.
 * @param {OccConflictComparisonModel} comparison Live OCC comparison model.
 * @param {string} mergedText User-edited merged text.
 */
async function executeOccManualMergeSave(runtime, controllers, pane, comparison, mergedText) {
    const doc = pane.document ?? null;
    const baseRevision = comparison.currentDiskRevision;
    if (baseRevision === null) {
        throw new Error("Cannot merge onto a missing disk file revision.");
    }

    if (pane.activeVaultFile?.kind === "raw_text") {
        if (pane.rawTextEditor?.textarea) {
            pane.rawTextEditor.textarea.value = mergedText;
        }
        if ("revision" in pane.activeVaultFile) {
            pane.activeVaultFile.revision = baseRevision;
        }
        if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
            doc.transition({
                baseRevision,
                draftRawText: mergedText,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
        const saved = await controllers.save.saveActiveRawTextFile(
            { fromAutoSave: false },
            pane.paneId
        );
        if (!saved) {
            throw new Error("Merged raw text could not be saved.");
        }
        return;
    }

    if (comparison.entityId !== null && typeof runtime.transport.saveRawNom === "function") {
        const capturedGeneration = runtime.state.vaultGeneration;
        let savedDetail = null;
        try {
            savedDetail = await runtime.transport.saveRawNom(
                comparison.entityId,
                mergedText,
                baseRevision
            );
        } catch (error) {
            if (isRevisionConflictError(error)) {
                reportRevisionConflict(runtime, controllers, pane, error, {
                    entityId: comparison.entityId,
                    relativePath: comparison.relativePath,
                });
            }
            throw new Error(formatErrorMessage(error));
        }
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }
        recordEntityRevision(runtime.state, savedDetail);
        if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
            if (doc.status === DOCUMENT_STATES.CONFLICT) {
                doc.transition({
                    baseRevision,
                    draftFile: cloneNomFile(savedDetail.file),
                    draftRawNom: savedDetail.rawNom,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
                    vaultGeneration: capturedGeneration,
                });
            } else if (doc.status === DOCUMENT_STATES.CLEAN) {
                doc.transition({
                    draftFile: cloneNomFile(savedDetail.file),
                    draftRawNom: savedDetail.rawNom,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.LOCAL_EDIT,
                    vaultGeneration: capturedGeneration,
                });
            }
            const started = doc.transition({
                expectedRevision: baseRevision,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.SAVE_STARTED,
                vaultGeneration: capturedGeneration,
            });
            if (started.accepted) {
                doc.transition({
                    detail: savedDetail,
                    draftFile: cloneNomFile(savedDetail.file),
                    entityId: savedDetail.file.entity.id,
                    hasPendingLocalEdits: false,
                    indexStatus: savedDetail.indexStatus ?? savedDetail.stats?.indexStatus ?? "current",
                    invalidNom: null,
                    kind: "nom_entity",
                    lastSavedRawSource: savedDetail.rawNom,
                    layer2Validation: savedDetail.validation ?? null,
                    nomDiagnostic: null,
                    relativePath: savedDetail.relativePath,
                    revision: savedDetail.revision,
                    rulesetErrors: savedDetail.rulesetErrors ?? [],
                    saveSeq: started.saveSeq,
                    sourceViewId: null,
                    type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
                    vaultFile: null,
                    vaultGeneration: capturedGeneration,
                });
            }
        } else {
            pane.activeDetail = savedDetail;
            pane.draftFile = cloneNomFile(savedDetail.file);
            pane.lastSavedRawSource = savedDetail.rawNom;
            controllers.reactive.hideExternalChangeBanner(pane.paneId);
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        }
        controllers.save.setNotice(`Saved merged changes to ${savedDetail.relativePath}.`, "success");
        return;
    }

    throw new Error("Manual merge save is unavailable for this document.");
}

/**
 * Invokes `transport.resolveSyncConflict` with strict live OCC revision protection.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {SyncConflictDetail} detail Active sync conflict detail.
 * @param {{ blockResolutions?: Record<string, SyncBlockMergeChoice> | null, mergedContent?: string | null, strategy: SyncConflictResolutionStrategy }} choice User resolution selection.
 * @returns {Promise<ResolveSyncConflictResult>}
 */
async function executeSyncResolution(runtime, controllers, detail, choice) {
    if (typeof runtime.transport.resolveSyncConflict !== "function") {
        throw new Error("Sync conflict resolution is unavailable in this transport.");
    }
    /** @type {ResolveSyncConflictRequest} */
    const request = {
        conflictId: detail.report.conflictId,
        expectedRevision: detail.currentLocalRevision,
        strategy: choice.strategy,
    };
    if (choice.mergedContent !== undefined && choice.mergedContent !== null) {
        request.mergedContent = choice.mergedContent;
    }
    if (choice.blockResolutions !== undefined && choice.blockResolutions !== null) {
        request.blockResolutions = choice.blockResolutions;
    }
    try {
        return await runtime.transport.resolveSyncConflict(request);
    } catch (error) {
        const message = formatErrorMessage(error);
        controllers.save.setNotice(message, "error");
        throw new Error(message);
    }
}

/**
 * Reconciles all open `DocumentInstance` records (including split views) matching a resolved sync conflict.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {SyncConflictDetail} detail Resolved conflict detail.
 * @param {ResolveSyncConflictResult} result Backend resolution outcome.
 */
async function reconcileOpenDocumentsAfterSyncResolution(runtime, controllers, detail, result) {
    const candidatePaths = new Set(
        [
            detail.report.relativePath,
            detail.report.localPath,
            detail.report.remotePath,
            result.relativePath,
        ]
            .filter((value) => typeof value === "string" && value.length > 0)
            .map((value) => normalizeVaultRelativePath(value))
    );
    const candidateEntityIds = new Set(
        [detail.report.entityId, result.entityId].filter(
            (value) => typeof value === "string" && value.length > 0
        )
    );

    const matchedDocs = new Set();
    for (const pane of runtime.getVisiblePanes()) {
        const doc = pane.document ?? null;
        if (doc === null || matchedDocs.has(doc)) {
            continue;
        }
        const docPath = normalizeVaultRelativePath(doc.state.relativePath);
        const docEntityId = doc.state.entityId;
        const matches =
            (docPath.length > 0 && candidatePaths.has(docPath)) ||
            (docEntityId !== null && candidateEntityIds.has(docEntityId));
        if (!matches) {
            continue;
        }
        matchedDocs.add(doc);

        if (result.revision === null) {
            for (const candidatePane of runtime.getVisiblePanes()) {
                if (candidatePane.document === doc) {
                    controllers.reactive.hideExternalChangeBanner(candidatePane.paneId);
                }
            }
            continue;
        }

        if (doc.status === DOCUMENT_STATES.CONFLICT) {
            doc.transition({
                sourceViewId: null,
                type: DOCUMENT_EVENTS.DISCARD_REQUESTED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        } else if (
            doc.status !== DOCUMENT_STATES.LOADING &&
            doc.status !== DOCUMENT_STATES.SAVING &&
            doc.status !== DOCUMENT_STATES.CLOSED
        ) {
            doc.transition({
                sourceViewId: null,
                type: DOCUMENT_EVENTS.RELOAD_REQUESTED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }

        const capturedGeneration = runtime.state.vaultGeneration;
        const loadSeq = doc.loadSeq;
        let settled = false;
        /** @type {unknown} */
        let lastError = null;
        if (
            (result.entityId !== null || doc.state.kind === "nom_entity") &&
            typeof runtime.transport.getEntity === "function"
        ) {
            const targetEntityId = result.entityId ?? doc.state.entityId;
            if (targetEntityId !== null) {
                try {
                    const refreshed = await runtime.transport.getEntity(targetEntityId);
                    if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                        return;
                    }
                    recordEntityRevision(runtime.state, refreshed);
                    runtime.documentStore?.rekey(doc, {
                        entityId: refreshed.file.entity.id,
                        kind: "nom_entity",
                        relativePath: refreshed.relativePath,
                    });
                    doc.transition({
                        detail: refreshed,
                        draftFile: cloneNomFile(refreshed.file),
                        entityId: refreshed.file.entity.id,
                        invalidNom: null,
                        kind: "nom_entity",
                        lastSavedRawSource: refreshed.rawNom,
                        layer2Validation: refreshed.validation ?? null,
                        loadSeq,
                        nomDiagnostic: null,
                        relativePath: refreshed.relativePath,
                        renderViews: true,
                        revision: refreshed.revision,
                        rulesetErrors: refreshed.rulesetErrors ?? [],
                        sourceViewId: null,
                        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                        vaultFile: null,
                        vaultGeneration: capturedGeneration,
                    });
                    settled = true;
                    continue;
                } catch (error) {
                    lastError = error;
                    // Fall through to openVaultFile when entity ID changed or file is non-.nom.
                }
            }
        }

        if (typeof runtime.transport.openVaultFile === "function") {
            try {
                const opened = await runtime.transport.openVaultFile(result.relativePath);
                if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                    return;
                }
                if (opened.kind === "nom_entity") {
                    recordEntityRevision(runtime.state, opened.detail);
                    runtime.documentStore?.rekey(doc, {
                        entityId: opened.detail.file.entity.id,
                        kind: "nom_entity",
                        relativePath: opened.detail.relativePath,
                    });
                    doc.transition({
                        detail: opened.detail,
                        draftFile: cloneNomFile(opened.detail.file),
                        entityId: opened.detail.file.entity.id,
                        invalidNom: null,
                        kind: "nom_entity",
                        lastSavedRawSource: opened.detail.rawNom,
                        layer2Validation: opened.detail.validation ?? null,
                        loadSeq,
                        nomDiagnostic: null,
                        relativePath: opened.detail.relativePath,
                        renderViews: true,
                        revision: opened.detail.revision,
                        rulesetErrors: opened.detail.rulesetErrors ?? [],
                        sourceViewId: null,
                        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                        vaultFile: null,
                        vaultGeneration: capturedGeneration,
                    });
                } else {
                    doc.transition({
                        detail: null,
                        draftFile: null,
                        entityId: null,
                        invalidNom: opened.kind === "invalid_nom" ? opened : null,
                        kind:
                            opened.kind === "invalid_nom"
                                ? "invalid_nom"
                                : opened.kind === "raw_text"
                                  ? "raw_text"
                                  : "vault_file",
                        lastSavedRawSource: opened.kind === "invalid_nom" ? opened.rawNom : "",
                        loadSeq,
                        nomDiagnostic: opened.kind === "invalid_nom" ? opened.diagnostic : null,
                        relativePath: opened.relativePath,
                        renderViews: true,
                        revision:
                            "revision" in opened && typeof opened.revision === "string"
                                ? opened.revision
                                : null,
                        sourceViewId: null,
                        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                        vaultFile: opened.kind === "invalid_nom" ? null : opened,
                        vaultGeneration: capturedGeneration,
                    });
                }
                settled = true;
            } catch (error) {
                lastError = error;
            }
        }
        if (
            !settled &&
            !runtime.disposed &&
            runtime.state.vaultGeneration === capturedGeneration &&
            doc.status === DOCUMENT_STATES.LOADING &&
            doc.loadSeq === loadSeq
        ) {
            doc.transition({
                code: /** @type {{ code?: string }} */ (lastError)?.code ?? null,
                loadSeq,
                message:
                    lastError !== null
                        ? formatErrorMessage(lastError)
                        : "Failed to reload document after sync conflict resolution.",
                type: DOCUMENT_EVENTS.LOAD_FAILED,
                vaultGeneration: capturedGeneration,
            });
        }
    }
}

/**
 * Counts distinct open OCC conflicts across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {number}
 */
function countUniqueOccConflicts(runtime) {
    const seen = new Set();
    for (const pane of runtime.getVisiblePanes()) {
        const conflict = pane.externalChangeConflict ?? pane.document?.state.conflict ?? null;
        if (conflict !== null) {
            seen.add(pane.documentKey ?? conflict.entityId ?? conflict.relativePath ?? pane.paneId);
        }
    }
    return seen.size;
}

/**
 * Formats an in-memory `NomFile` draft into readable `.nom` text for OCC preview when in Display mode.
 * @param {NomFile} file Draft `.nom` AST.
 * @returns {string}
 */
function formatNomFileDraftForPreview(file) {
    const lines = [
        `NOM ${file.nomVersion ?? "1.0.0"}`,
        "",
        `${file.entity.directive} ${file.entity.id} ${file.entity.modified ?? ""} {`,
    ];
    for (const field of file.entity.fields ?? []) {
        const args = (field.arguments ?? [])
            .map((token) =>
                token.kind === "quoted" ? JSON.stringify(token.value) : String(token.value)
            )
            .join(" ");
        lines.push(`    ${field.name} ${args}`);
    }
    for (const block of file.entity.blocks ?? []) {
        lines.push(formatNomBlockForDiff(block, 1));
    }
    lines.push("}");
    return `${lines.join("\n")}\n`;
}

/**
 * Mounts an accessible safe-DOM fallback modal when `shell.showDialog` is not provided by the host.
 * @param {Document} documentObject DOM document factory.
 * @param {string} title Modal heading text.
 * @param {(bodyHost: HTMLElement) => void} mountBody Body mount callback.
 * @returns {{ close: () => void }}
 */
function mountFallbackDialog(documentObject, title, mountBody, onDismiss = null) {
    const backdrop = documentObject.createElement("div");
    backdrop.className = "shell-overlay-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-label", title);

    const dialog = documentObject.createElement("div");
    dialog.className = "shell-dialog shell-dialog-lg";

    const header = documentObject.createElement("div");
    header.className = "shell-dialog-header";
    const heading = documentObject.createElement("h3");
    heading.className = "shell-dialog-title";
    heading.textContent = title;
    const hint = documentObject.createElement("span");
    hint.className = "shell-dialog-hint";
    hint.textContent = "Escape closes";
    header.append(heading, hint);

    const bodyHost = documentObject.createElement("div");
    bodyHost.className = "shell-dialog-body";
    dialog.append(header, bodyHost);
    backdrop.appendChild(dialog);

    if (documentObject.body) {
        documentObject.body.appendChild(backdrop);
    }
    mountBody(bodyHost);

    let closed = false;
    const handleKeyDown = (event) => {
        if (event.key === "Escape") {
            event.preventDefault?.();
            close();
        }
    };
    const handleBackdropClick = (event) => {
        if (event.target === backdrop) {
            close();
        }
    };
    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        documentObject.removeEventListener?.("keydown", handleKeyDown, true);
        backdrop.removeEventListener?.("mousedown", handleBackdropClick);
        if (backdrop.parentNode) {
            backdrop.parentNode.removeChild(backdrop);
        }
        if (typeof onDismiss === "function") {
            onDismiss();
        }
    };
    documentObject.addEventListener?.("keydown", handleKeyDown, true);
    backdrop.addEventListener?.("mousedown", handleBackdropClick);
    return { close };
}
