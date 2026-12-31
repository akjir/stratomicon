// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Editor OCC conflict resolution controller for `app-docs`.
 * Coordinates per-document OCC `DocumentStateMachine` transitions via `shell.showDialog`
 * and reconciles open documents when `app-sync` resolves multi-device sync conflicts.
 */

import {
    evictRemoteEntityBlocksCache,
    logDocsDiagnostic,
} from "./app_docs_runtime.js";
import {
    buildOccBlockDiffs,
    buildOccConflictList,
    formatNomBlockForDiff,
} from "./conflict_model.js";
import {
    renderOccConflictDetail,
    renderOccConflictOverview,
    syncConflictIndicatorButton,
} from "./conflict_view.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile } from "./editor_model.js";
import { isRevisionConflictError, recordEntityRevision, reportRevisionConflict } from "./save_queue.js";
import { formatErrorMessage, normalizeVaultRelativePath } from "./workspace_helpers.js";

/**
 * @typedef {import("./conflict_model.js").OccConflictComparisonModel} OccConflictComparisonModel
 * @typedef {import("./workspace_types.js").AppBaseConflictController} AppBaseConflictController
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the Editor OCC conflict controller for one `app-docs` activation.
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
        const totalCount = occCount + (runtime.state.syncConflictCount ?? 0);
        for (const pane of runtime.getVisiblePanes()) {
            syncConflictIndicatorButton(pane.drawers.files?.syncConflictsBanner, totalCount);
        }
    };

    const openManagedDialog = (title, mountBody) => {
        if (typeof runtime.shell.showDialog !== "function") {
            return;
        }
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
        activeDialogHandle = runtime.shell.showDialog({
            body(bodyHost) {
                const mounted = mountBody(bodyHost);
                focusTarget = mounted?.firstFocusable ?? null;
                return handleDismiss;
            },
            title,
            width: "lg",
        });
        if (focusTarget !== null && typeof focusTarget.focus === "function") {
            focusTarget.focus();
        }
    };

    const openConflictOverview = async () => {
        if (runtime.disposed) {
            return;
        }
        const items = buildOccConflictList(runtime.getVisiblePanes());
        if (items.length === 0 && (runtime.state.syncConflictCount ?? 0) > 0) {
            runtime.shell.emit("app-sync:open-conflicts", {});
            return;
        }
        openManagedDialog("Editor conflicts", (bodyHost) =>
            renderOccConflictOverview(runtime.documentObject, runtime.ui, bodyHost, items, {
                onClose: () => closeActiveDialog(),
                onInspectItem: (item) => {
                    void openOccConflictDialog(item.paneId, { fromOverview: true });
                },
                onOpenSyncConflicts: () => {
                    closeActiveDialog();
                    runtime.shell.emit("app-sync:open-conflicts", {});
                },
                syncConflictCount: runtime.state.syncConflictCount ?? 0,
            })
        );
    };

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

    const handleSyncConflictResolved = async (payload) => {
        if (runtime.disposed || !payload || typeof payload !== "object") {
            return;
        }
        if (Number.isFinite(payload.remainingConflictCount)) {
            runtime.state.syncConflictCount = Math.max(0, payload.remainingConflictCount);
            syncIndicators();
        }
        await reconcileOpenDocumentsAfterSyncResolution(runtime, controllers, payload);
    };

    const setSyncConflictCount = (count) => {
        runtime.state.syncConflictCount =
            Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
        syncIndicators();
    };

    return {
        closeActiveDialog,
        dispose: closeActiveDialog,
        handleSyncConflictResolved,
        openConflictOverview,
        openOccConflictDialog,
        setSyncConflictCount,
        syncIndicators,
    };
}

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
    const isNom =
        pane.activeDetail !== null || pane.activeInvalidNom !== null || relativePath.endsWith(".nom");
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
        if (code === "entity_not_found" || code === "file_not_found" || code === "path_excluded") {
            deletedOnDisk = true;
            currentDiskRevision = null;
            diskText = null;
        } else {
            logDocsDiagnostic(runtime, "warn", "docs.conflict_failed", error, {
                action: "inspect_conflict",
                entityId,
                paneId: pane.paneId,
                relativePath,
            });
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
            logDocsDiagnostic(runtime, "error", "docs.conflict_failed", error, {
                action: "manual_merge_save",
                entityId: comparison.entityId,
                paneId: pane.paneId,
                relativePath: comparison.relativePath,
            });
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
        evictRemoteEntityBlocksCache(runtime, savedDetail.file.entity.id);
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
                    indexStatus:
                        savedDetail.indexStatus ?? savedDetail.stats?.indexStatus ?? "current",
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
        }
        controllers.save.setNotice(`Saved merged changes to ${savedDetail.relativePath}.`, "success");
        return;
    }

    throw new Error("Manual merge save is unavailable for this document.");
}

async function reconcileOpenDocumentsAfterSyncResolution(runtime, controllers, payload) {
    const candidatePaths = new Set(
        [payload.sourcePath, payload.localPath, payload.remotePath, payload.relativePath]
            .filter((value) => typeof value === "string" && value.length > 0)
            .map((value) => normalizeVaultRelativePath(value))
    );
    const candidateEntityIds = new Set(
        [payload.entityId].filter((value) => typeof value === "string" && value.length > 0)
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

        if (payload.revision === null) {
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
        let lastError = null;
        if (
            (payload.entityId !== null || doc.state.kind === "nom_entity") &&
            typeof runtime.transport.getEntity === "function"
        ) {
            const targetEntityId = payload.entityId ?? doc.state.entityId;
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
                }
            }
        }

        if (
            typeof payload.relativePath === "string" &&
            typeof runtime.transport.openVaultFile === "function"
        ) {
            try {
                const opened = await runtime.transport.openVaultFile(payload.relativePath);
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
            logDocsDiagnostic(runtime, "error", "docs.conflict_failed", lastError, {
                action: "sync_conflict_reconcile",
                entityId: payload.entityId ?? doc.state.entityId ?? undefined,
                relativePath: payload.relativePath ?? doc.state.relativePath ?? undefined,
            });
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
