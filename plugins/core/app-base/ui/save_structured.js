// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Structured `.nom` entity persistence, inline autosave scheduling, title rename commits, and
 * pre-navigation flush guards for `app-base`.
 */

import {
    applyEntityDetailCatalogDelta,
    applyEntityMovedCatalogDelta,
    commitCatalogDeltaUi,
} from "./catalog_store.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import {
    buildRenamedRelativePath,
    cloneNomFile,
    nomFilesEqual,
    parseTagsInput,
    validateDraftNomFile,
    validateEntityFilenameTitle,
} from "./editor_model.js";
import { syncSiblingPaneAfterEntitySave } from "./save_entity_lifecycle.js";
import {
    clearAutoSaveTimer,
    getActiveEntityTitle,
    isRawDirty,
    isRevisionConflictError,
    isStructuredDirty,
    isTitleDirty,
    recordEntityRevision,
    refreshStatsBar,
    reportRevisionConflict,
    resolveEntityExpectedRevision,
    runSerializedSave,
    setNotice,
    waitForInFlightSave,
} from "./save_queue.js";
import { saveActiveRawTextFile } from "./save_raw.js";
import { formatErrorMessage, uncollapseAncestorFolders } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseInlineTarget} AppBaseInlineTarget
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Renames the active `.nom` document file in `paneId` from the inline title editor while preserving its stable ID.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function commitTitleRename(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null) {
        return false;
    }
    const rawTitle =
        typeof pane.draftTitle === "string"
            ? pane.draftTitle
            : getActiveEntityTitle(runtime, pane.paneId);
    const validation = validateEntityFilenameTitle(rawTitle);
    if (!validation.valid) {
        setNotice(runtime, controllers, validation.message, "error");
        return false;
    }
    const nextRelativePath = buildRenamedRelativePath(
        pane.activeDetail.relativePath,
        validation.trimmed
    );
    if (nextRelativePath === pane.activeDetail.relativePath) {
        pane.inlineTarget = null;
        pane.draftTitle = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        return true;
    }
    const targetEntityId = pane.activeDetail.file.entity.id;
    const capturedGeneration = runtime.state.vaultGeneration;
    return runSerializedSave(runtime, () =>
        persistTitleRename(
            runtime,
            controllers,
            pane,
            targetEntityId,
            nextRelativePath,
            capturedGeneration
        )
    );
}

/**
 * Flushes any active unsaved edits in `paneId` before switching documents, tabs, or view modes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function ensureActiveChangesSaved(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane === null ||
        (pane.activeVaultFile === null &&
            ((pane.activeDetail === null && pane.activeInvalidNom === null) || !pane.editMode))
    ) {
        return true;
    }
    clearAutoSaveTimer(runtime, pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await waitForInFlightSave(runtime);
    }
    if (pane.activeVaultFile !== null) {
        if (pane.activeVaultFile.kind === "raw_text" && pane.rawTextEditor?.isDirty()) {
            return saveActiveRawTextFile(
                runtime,
                controllers,
                { fromAutoSave: false },
                pane.paneId
            );
        }
        return true;
    }
    if ((pane.activeDetail === null && pane.activeInvalidNom === null) || !pane.editMode) {
        return true;
    }
    if (pane.rawMode) {
        return ensureRawChangesSaved(runtime, controllers, pane);
    }
    if (pane.activeDetail === null) {
        return true;
    }
    if (pane.inlineTarget?.kind === "title") {
        if (!isTitleDirty(runtime, pane.paneId)) {
            pane.inlineTarget = null;
            pane.draftTitle = null;
            return true;
        }
        return controllers.inline.commitInlineEdit(pane.paneId);
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        await controllers.inline.commitInlineTags(rawTags, true, pane.paneId);
        return true;
    }
    if (!isStructuredDirty(runtime, pane.paneId)) {
        return true;
    }
    const saved = await controllers.inline.commitInlineEdit(pane.paneId);
    if (!saved) {
        setNotice(runtime, controllers, "Fix validation errors before switching files.", "error");
    }
    return saved;
}

/**
 * Immediately runs any scheduled autosave appropriate for `paneId` (or `"all"` visible panes).
 * Skips Raw `.nom` Edit mode, which persists strictly through explicit Save actions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 * @returns {Promise<void>}
 */
export async function flushPendingAutoSave(runtime, controllers, paneId) {
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            await flushPaneAutoSave(runtime, controllers, pane);
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane !== null) {
        await flushPaneAutoSave(runtime, controllers, pane);
    }
}

/**
 * Validates and persists a structured `.nom` entity update in `paneId` with optional undo support.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomFile} filePayload Structured `.nom` file AST object.
 * @param {string} successMessage Notice displayed upon successful save.
 * @param {NomFile | null} [undoFile] Optional snapshot used for an Undo action.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function saveStructuredEntity(
    runtime,
    controllers,
    filePayload,
    successMessage,
    undoFile = null,
    paneId
) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return false;
    }
    const targetEntityId = filePayload.entity.id;
    if (pane.activeDetail?.file.entity.id === targetEntityId) {
        clearAutoSaveTimer(runtime, pane.paneId);
    }
    const validation = validateDraftNomFile(filePayload);
    if (!validation.valid) {
        setNotice(runtime, controllers, validation.errors[0].message, "error");
        return false;
    }
    const payloadSnapshot = cloneNomFile(filePayload);
    const capturedGeneration = runtime.state.vaultGeneration;
    const capturedRevision = resolveEntityExpectedRevision(runtime, pane, targetEntityId);
    return runSerializedSave(runtime, () =>
        persistStructuredSnapshot(
            runtime,
            controllers,
            pane,
            payloadSnapshot,
            successMessage,
            undoFile,
            capturedGeneration,
            capturedRevision
        )
    );
}

/**
 * Schedules a debounced autosave flush after editing activity in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function scheduleAutoSave(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    clearAutoSaveTimer(runtime, pane.paneId);
    if (
        pane.externalChangeConflict?.revisionConflict ||
        pane.document?.status === DOCUMENT_STATES.CONFLICT
    ) {
        return;
    }
    const doc = pane.document ?? null;
    if (doc !== null) {
        if (doc.status === DOCUMENT_STATES.CLEAN || doc.status === DOCUMENT_STATES.ERROR) {
            doc.transition({
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOCAL_EDIT,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
        doc.scheduleAutoSave(runtime.autoSaveDebounceMs, () => {
            pane.autoSaveTimerId = null;
            void flushPaneAutoSave(runtime, controllers, pane);
        });
        pane.autoSaveTimerId = doc.autoSaveTimerId;
        return;
    }
    pane.autoSaveTimerId = setTimeout(() => {
        pane.autoSaveTimerId = null;
        void flushPaneAutoSave(runtime, controllers, pane);
    }, runtime.autoSaveDebounceMs);
}

/**
 * Persists the current inline display-mode draft in `pane` without leaving active inline editing.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
async function autoSaveInlineDraft(runtime, controllers, pane) {
    if (
        pane.externalChangeConflict?.revisionConflict ||
        pane.document?.status === DOCUMENT_STATES.CONFLICT ||
        pane.activeDetail === null ||
        pane.draftFile === null ||
        !pane.editMode ||
        pane.rawMode ||
        pane.inlineTarget?.kind === "title"
    ) {
        return false;
    }
    if (!isStructuredDirty(runtime, pane.paneId)) {
        return true;
    }
    const validation = validateDraftNomFile(pane.draftFile);
    if (!validation.valid) {
        return false;
    }
    const targetEntityId = pane.activeDetail.file.entity.id;
    const originInlineTarget = pane.inlineTarget;
    const payloadSnapshot = cloneNomFile(pane.draftFile);
    const capturedGeneration = runtime.state.vaultGeneration;

    return runSerializedSave(runtime, () =>
        persistInlineAutoSave(
            runtime,
            controllers,
            pane,
            targetEntityId,
            originInlineTarget,
            payloadSnapshot,
            capturedGeneration
        )
    );
}

/**
 * Builds a normalized `SAVE_SUCCEEDED` event payload for a committed `.nom` entity mutation.
 * @param {EntityDetail} saved Committed entity detail returned by core.
 * @param {NomFile | null} draftFile Working draft snapshot to retain after commit.
 * @param {boolean} hasPendingLocalEdits Whether newer local edits arrived while save was in flight.
 * @param {number} saveSeq Monotonic save sequence token.
 * @param {string} sourceViewId Originating pane view ID.
 * @param {number} vaultGeneration Active vault lifecycle generation.
 * @returns {import("./document_state_machine.js").DocumentTransitionEvent}
 */
function buildEntitySaveSucceededEvent(
    saved,
    draftFile,
    hasPendingLocalEdits,
    saveSeq,
    sourceViewId,
    vaultGeneration
) {
    return {
        detail: saved,
        draftFile,
        entityId: saved.file.entity.id,
        hasPendingLocalEdits,
        indexStatus: saved.indexStatus ?? saved.stats?.indexStatus ?? "current",
        invalidNom: null,
        kind: "nom_entity",
        lastSavedRawSource: saved.rawNom,
        layer2Validation: saved.validation ?? null,
        nomDiagnostic: null,
        relativePath: saved.relativePath,
        revision: saved.revision,
        rulesetErrors: saved.rulesetErrors ?? [],
        saveSeq,
        sourceViewId,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
        vaultFile: null,
        vaultGeneration,
    };
}

/**
 * Guards leaving a dirty Raw Edit buffer in `pane` without auto-saving so changes only persist via Save.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
async function ensureRawChangesSaved(runtime, controllers, pane) {
    if (!isRawDirty(runtime, pane.paneId)) {
        return true;
    }
    setNotice(
        runtime,
        controllers,
        "Unsaved raw .nom changes. Press Save or Revert before leaving.",
        "error"
    );
    return false;
}

/**
 * Flushes scheduled autosave work for one viewport pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<void>}
 */
async function flushPaneAutoSave(runtime, controllers, pane) {
    clearAutoSaveTimer(runtime, pane.paneId);
    if (
        pane.externalChangeConflict?.revisionConflict ||
        pane.document?.status === DOCUMENT_STATES.CONFLICT
    ) {
        return;
    }
    if (pane.activeVaultFile?.kind === "raw_text") {
        if (pane.rawTextEditor?.isDirty()) {
            await saveActiveRawTextFile(
                runtime,
                controllers,
                { fromAutoSave: true },
                pane.paneId
            );
        }
        return;
    }
    if (
        (pane.activeDetail === null && pane.activeInvalidNom === null) ||
        !pane.editMode ||
        pane.rawMode ||
        pane.activeDetail === null ||
        pane.inlineTarget?.kind === "title"
    ) {
        return;
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        if (parseTagsInput(rawTags).length > 0) {
            await controllers.inline.commitInlineTags(rawTags, true, pane.paneId);
        }
        return;
    }
    await autoSaveInlineDraft(runtime, controllers, pane);
}

/**
 * Runs the serialized backend save for an inline display-mode autosave snapshot in `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} targetEntityId Entity ID captured before queuing.
 * @param {AppBaseInlineTarget} originInlineTarget Inline edit target captured before queuing.
 * @param {NomFile} payloadSnapshot Cloned `NomFile` payload to persist.
 * @param {number} capturedGeneration Vault lifecycle generation captured before queuing.
 * @returns {Promise<boolean>}
 */
async function persistInlineAutoSave(
    runtime,
    controllers,
    pane,
    targetEntityId,
    originInlineTarget,
    payloadSnapshot,
    capturedGeneration
) {
    const { state, transport } = runtime;
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        pane.activeDetail?.file.entity.id !== targetEntityId ||
        !pane.editMode ||
        pane.rawMode ||
        pane.inlineTarget !== originInlineTarget
    ) {
        return false;
    }
    const doc =
        pane.document?.state.entityId === targetEntityId
            ? pane.document
            : (runtime.documentStore?.findByEntityId(targetEntityId) ?? null);
    if (doc !== null && (doc.status === DOCUMENT_STATES.CONFLICT || doc.status === DOCUMENT_STATES.CLOSED)) {
        return false;
    }
    let activeSaveSeq = 0;
    try {
        const expectedRevision = resolveEntityExpectedRevision(runtime, pane, targetEntityId);
        if (doc !== null) {
            if (doc.status === DOCUMENT_STATES.CLEAN) {
                doc.transition({
                    draftFile: pane.draftFile,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.LOCAL_EDIT,
                    vaultGeneration: capturedGeneration,
                });
            }
            const started = doc.transition({
                expectedRevision,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.SAVE_STARTED,
                vaultGeneration: capturedGeneration,
            });
            if (!started.accepted) {
                return false;
            }
            activeSaveSeq = started.saveSeq;
        }
        const saved = await transport.saveEntity(payloadSnapshot, expectedRevision);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            pane.activeDetail?.file.entity.id !== targetEntityId
        ) {
            return false;
        }
        recordEntityRevision(state, saved);
        state.stats = saved.stats;
        const hasPendingEdits =
            Boolean(doc?.dirtyWhileSaving) ||
            (pane.draftFile !== null && !nomFilesEqual(pane.draftFile, payloadSnapshot));
        /** @type {import("./document_state_machine.js").DocumentLifecycleState} */
        let nextStatus = DOCUMENT_STATES.CLEAN;
        if (doc !== null) {
            // Preserve the live inline editor's draftFile object reference while inline editing remains active.
            const nextDraftFile =
                originInlineTarget !== null && pane.inlineTarget === originInlineTarget && pane.draftFile !== null
                    ? pane.draftFile
                    : hasPendingEdits
                      ? pane.draftFile
                      : cloneNomFile(saved.file);
            const committed = doc.transition(
                buildEntitySaveSucceededEvent(
                    saved,
                    nextDraftFile,
                    hasPendingEdits,
                    activeSaveSeq,
                    pane.viewId,
                    capturedGeneration
                )
            );
            nextStatus = committed.toState;
        } else {
            pane.activeDetail = saved;
            pane.activeLayer2Validation = saved.validation ?? null;
            pane.activeRulesetErrors = saved.rulesetErrors ?? [];
            pane.lastSavedRawSource = saved.rawNom;
        }
        if (pane.viewport) {
            pane.viewport.rawNomEditor.value = saved.rawNom;
        }
        if (originInlineTarget !== null && pane.inlineTarget === originInlineTarget) {
            pane.inlineAutoSaved = true;
        }
        commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, saved));
        refreshStatsBar(runtime);
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, saved);
        controllers.explorer.syncRightPanelViews();
        if (
            pane.activeDetail?.file.entity.id === targetEntityId &&
            pane.inlineTarget === originInlineTarget &&
            (nextStatus === DOCUMENT_STATES.DIRTY || isStructuredDirty(runtime, pane.paneId))
        ) {
            scheduleAutoSave(runtime, controllers, pane.paneId);
        }
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            if (isRevisionConflictError(error)) {
                reportRevisionConflict(runtime, controllers, pane, error, {
                    entityId: targetEntityId,
                    relativePath: pane.activeDetail?.relativePath ?? null,
                });
            } else {
                doc?.transition({
                    code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                    message: formatErrorMessage(error),
                    saveSeq: activeSaveSeq,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.SAVE_FAILED,
                    vaultGeneration: capturedGeneration,
                });
                setNotice(runtime, controllers, formatErrorMessage(error), "error");
            }
        }
        return false;
    }
}

/**
 * Runs the serialized backend save for a structured `.nom` entity mutation in `pane`.
 * Safely persists on disk even if `pane` switched to another entity in the same vault, while
 * only updating `pane`'s active draft/view when `pane` still displays `payloadSnapshot.entity.id`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {NomFile} payloadSnapshot Cloned `NomFile` payload.
 * @param {string} successMessage Notice shown on success.
 * @param {NomFile | null} undoFile Optional pre-mutation `NomFile` snapshot for undo.
 * @param {number} capturedGeneration Vault lifecycle generation captured before queuing.
 * @param {string} capturedRevision Base entity revision captured before queuing.
 * @returns {Promise<boolean>}
 */
async function persistStructuredSnapshot(
    runtime,
    controllers,
    pane,
    payloadSnapshot,
    successMessage,
    undoFile,
    capturedGeneration,
    capturedRevision
) {
    const { state, transport } = runtime;
    const targetEntityId = payloadSnapshot.entity.id;
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        return false;
    }
    const doc =
        pane.document?.state.entityId === targetEntityId
            ? pane.document
            : (runtime.documentStore?.findByEntityId(targetEntityId) ?? null);
    let activeSaveSeq = 0;
    try {
        const expectedRevision = resolveEntityExpectedRevision(
            runtime,
            pane,
            targetEntityId,
            capturedRevision
        );
        if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
            if (doc.status === DOCUMENT_STATES.CONFLICT) {
                doc.transition({
                    draftFile: payloadSnapshot,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
                    vaultGeneration: capturedGeneration,
                });
            } else if (doc.status === DOCUMENT_STATES.CLEAN) {
                doc.transition({
                    draftFile: payloadSnapshot,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.LOCAL_EDIT,
                    vaultGeneration: capturedGeneration,
                });
            }
            const started = doc.transition({
                expectedRevision,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.SAVE_STARTED,
                vaultGeneration: capturedGeneration,
            });
            if (started.accepted) {
                activeSaveSeq = started.saveSeq;
            }
        }
        const saved = await transport.saveEntity(payloadSnapshot, expectedRevision);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        recordEntityRevision(state, saved);
        state.stats = saved.stats;
        const stillDirtyAfterSave = Boolean(doc?.dirtyWhileSaving);
        if (doc !== null && activeSaveSeq > 0) {
            doc.transition(
                buildEntitySaveSucceededEvent(
                    saved,
                    stillDirtyAfterSave ? doc.state.draftFile : cloneNomFile(saved.file),
                    stillDirtyAfterSave,
                    activeSaveSeq,
                    pane.viewId,
                    capturedGeneration
                )
            );
        }
        if (pane.activeDetail?.file.entity.id === targetEntityId) {
            if (doc === null) {
                pane.activeDetail = saved;
                pane.activeLayer2Validation = saved.validation ?? null;
                pane.activeRulesetErrors = saved.rulesetErrors ?? [];
                pane.draftFile = cloneNomFile(saved.file);
                controllers.reactive.hideExternalChangeBanner(pane.paneId);
            }
            if (!stillDirtyAfterSave) {
                pane.draftTitle = null;
                pane.inlineTarget = null;
                pane.inlineOriginFile = null;
                pane.inlineAutoSaved = false;
            }
        }
        commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, saved));
        refreshStatsBar(runtime);
        if (pane.activeDetail?.file.entity.id === targetEntityId && !stillDirtyAfterSave) {
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        } else if (stillDirtyAfterSave && pane.activeDetail?.file.entity.id === targetEntityId) {
            scheduleAutoSave(runtime, controllers, pane.paneId);
        }
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, saved);
        setNotice(runtime, controllers, successMessage, "success", undoFile, pane.paneId);
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            if (isRevisionConflictError(error)) {
                const conflictPane =
                    pane.activeDetail?.file.entity.id === targetEntityId
                        ? pane
                        : (runtime
                              .getVisiblePanes()
                              .find(
                                  (candidate) =>
                                      candidate.activeDetail?.file.entity.id === targetEntityId
                              ) ?? null);
                if (conflictPane !== null) {
                    reportRevisionConflict(runtime, controllers, conflictPane, error, {
                        entityId: targetEntityId,
                        relativePath: conflictPane.activeDetail?.relativePath ?? null,
                    });
                } else {
                    if (doc !== null && activeSaveSeq > 0) {
                        doc.transition({
                            currentRevision: /** @type {{ currentRevision?: string | null }} */ (error)?.currentRevision,
                            expectedRevision: capturedRevision,
                            saveSeq: activeSaveSeq,
                            type: DOCUMENT_EVENTS.SAVE_CONFLICT,
                            vaultGeneration: capturedGeneration,
                        });
                    }
                    setNotice(
                        runtime,
                        controllers,
                        "This file changed outside the editor. Reload before retrying.",
                        "error"
                    );
                }
            } else {
                if (doc !== null && activeSaveSeq > 0) {
                    doc.transition({
                        code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                        message: formatErrorMessage(error),
                        saveSeq: activeSaveSeq,
                        sourceViewId: pane.viewId,
                        type: DOCUMENT_EVENTS.SAVE_FAILED,
                        vaultGeneration: capturedGeneration,
                    });
                }
                setNotice(runtime, controllers, formatErrorMessage(error), "error");
            }
        }
        return false;
    }
}

/**
 * Runs the serialized backend move for an inline filename-stem title rename in `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} targetEntityId Active entity ID.
 * @param {string} nextRelativePath Target vault-relative `.nom` path.
 * @param {number} capturedGeneration Vault lifecycle generation captured before queuing.
 * @returns {Promise<boolean>}
 */
async function persistTitleRename(
    runtime,
    controllers,
    pane,
    targetEntityId,
    nextRelativePath,
    capturedGeneration
) {
    const { state, transport } = runtime;
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        pane.activeDetail?.file.entity.id !== targetEntityId
    ) {
        return false;
    }
    const doc =
        pane.document?.state.entityId === targetEntityId
            ? pane.document
            : (runtime.documentStore?.findByEntityId(targetEntityId) ?? null);
    let activeSaveSeq = 0;
    try {
        const oldRelativePath = pane.activeDetail.relativePath;
        const expectedRevision = resolveEntityExpectedRevision(runtime, pane, targetEntityId);
        if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
            if (doc.status === DOCUMENT_STATES.CLEAN) {
                doc.transition({
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.LOCAL_EDIT,
                    vaultGeneration: capturedGeneration,
                });
            }
            const started = doc.transition({
                expectedRevision,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.SAVE_STARTED,
                vaultGeneration: capturedGeneration,
            });
            if (started.accepted) {
                activeSaveSeq = started.saveSeq;
            }
        }
        const moved = await transport.moveEntity(
            targetEntityId,
            nextRelativePath,
            expectedRevision.length > 0 ? expectedRevision : null
        );
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            pane.activeDetail?.file.entity.id !== targetEntityId
        ) {
            return false;
        }
        recordEntityRevision(state, moved);
        state.stats = moved.stats;
        if (doc !== null && activeSaveSeq > 0) {
            runtime.documentStore?.rekey(doc, {
                entityId: moved.file.entity.id,
                kind: "nom_entity",
                relativePath: moved.relativePath,
            });
            doc.transition(
                buildEntitySaveSucceededEvent(
                    moved,
                    cloneNomFile(moved.file),
                    false,
                    activeSaveSeq,
                    pane.viewId,
                    capturedGeneration
                )
            );
        } else {
            pane.activeDetail = moved;
            pane.activeLayer2Validation = moved.validation ?? null;
            pane.activeRulesetErrors = moved.rulesetErrors ?? [];
            pane.draftFile = cloneNomFile(moved.file);
            controllers.reactive.hideExternalChangeBanner(pane.paneId);
        }
        pane.draftTitle = null;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        uncollapseAncestorFolders(state.collapsedFolders, moved.relativePath);
        commitCatalogDeltaUi(
            runtime,
            controllers,
            applyEntityMovedCatalogDelta(state, {
                detail: moved,
                entityId: moved.file.entity.id,
                newRelativePath: moved.relativePath,
                oldRelativePath,
                title: moved.title,
            })
        );
        refreshStatsBar(runtime);
        if (pane.activeDetail?.file.entity.id === targetEntityId) {
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        }
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, moved);
        setNotice(
            runtime,
            controllers,
            `Renamed file to ${moved.relativePath}. Stable ID ${moved.file.entity.id} and all interlinks preserved.`,
            "success"
        );
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            if (isRevisionConflictError(error)) {
                reportRevisionConflict(runtime, controllers, pane, error, {
                    entityId: targetEntityId,
                    relativePath: pane.activeDetail?.relativePath ?? null,
                });
            } else {
                if (doc !== null && activeSaveSeq > 0) {
                    doc.transition({
                        code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                        message: formatErrorMessage(error),
                        saveSeq: activeSaveSeq,
                        sourceViewId: pane.viewId,
                        type: DOCUMENT_EVENTS.SAVE_FAILED,
                        vaultGeneration: capturedGeneration,
                    });
                }
                setNotice(runtime, controllers, formatErrorMessage(error), "error");
            }
        }
        return false;
    }
}
