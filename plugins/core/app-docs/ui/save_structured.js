// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Structured `.nom` entity persistence, inline autosave scheduling, title rename commits, and
 * pre-navigation flush guards for `app-base`.
 */

import {
    SLOW_DOCS_OP_WARN_MS,
    logDocsDiagnostic,
    measureDurationMs,
    nowPerformanceMs,
    scheduleRuntimeTimer,
} from "./app_docs_runtime.js";
import {
    applyEntityDetailCatalogDelta,
    applyEntityMovedCatalogDelta,
    commitCatalogDeltaUi,
} from "./catalog_store.js";
import { getPanesForDocument } from "./document_pane_sync.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import {
    buildRenamedRelativePath,
    cloneNomFile,
    nomFilesEqual,
    parseTagsInput,
    validateDraftNomFile,
    validateEntityFilenameTitle,
} from "./editor_model.js";
import { tryExecuteStructuredPatch } from "./entity_patch_diff.js";
import { buildTextButton } from "./panel_dom.js";
import { syncSiblingPaneAfterEntitySave } from "./save_entity_lifecycle.js";
import {
    beginDocumentSave,
    clearAutoSaveTimer,
    getActiveEntityTitle,
    isPaneMounted,
    isRawDirty,
    isStructuredDirty,
    isTitleDirty,
    recordEntityRevision,
    resolveCommittedEntityFile,
    resolveEntityExpectedRevision,
    runSerializedSave,
    setNotice,
    settleDocumentSaveError,
    waitForInFlightSave,
} from "./save_queue.js";
import { saveActiveRawTextFile } from "./save_raw.js";
import { uncollapseAncestorFolders } from "./workspace_helpers.js";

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
        controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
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
    if (pane.inlineTarget?.kind === "aliases") {
        const rawAlias =
            pane.viewport?.displayPane?.querySelector?.(".inline-alias-input")?.value ?? "";
        return controllers.inline.commitInlineAliases(rawAlias, true, pane.paneId);
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        return controllers.inline.commitInlineTags(rawTags, true, pane.paneId);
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
    paneId,
    saveOptions = {}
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
            capturedRevision,
            saveOptions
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
        const preferredPaneId = pane.paneId;
        doc.scheduleAutoSave(runtime.autoSaveDebounceMs, () => {
            const activePane = resolveAutoSavePaneForDocument(runtime, doc, preferredPaneId);
            if (activePane !== null) {
                void flushPaneAutoSave(runtime, controllers, activePane);
            }
        });
        return;
    }
    pane.autoSaveTimerId = scheduleRuntimeTimer(
        runtime,
        () => {
            pane.autoSaveTimerId = null;
            void flushPaneAutoSave(runtime, controllers, pane);
        },
        runtime.autoSaveDebounceMs
    );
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
        pane.inlineTarget?.kind === "title" ||
        pane.inlineTarget?.kind === "insert_block"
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
    if (typeof runtime.shell.showDialog !== "function") {
        setNotice(
            runtime,
            controllers,
            "Unsaved raw .nom changes. Press Save or Revert before leaving.",
            "error"
        );
        return false;
    }
    return promptUnsavedRawDialog(runtime, controllers, pane);
}

/**
 * Prompts the user to Save, Discard, or Cancel when leaving a dirty Raw `.nom` buffer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
function promptUnsavedRawDialog(runtime, controllers, pane) {
    pane.unsavedRawDialogHandle?.close?.();
    pane.unsavedRawDialogHandle = null;

    const { documentObject, shell } = runtime;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (outcome) => {
            if (settled) {
                return;
            }
            settled = true;
            pane.unsavedRawDialogHandle = null;
            resolve(outcome);
        };

        const body = documentObject.createElement("div");
        body.className = "unsaved-raw-dialog";
        const note = documentObject.createElement("p");
        note.className = "muted-note";
        note.textContent =
            "You have unsaved changes in the raw .nom editor. Save or discard them before continuing.";
        const actions = documentObject.createElement("div");
        actions.className = "inline-group unsaved-raw-actions";
        const saveButton = buildTextButton(
            documentObject,
            "Save",
            "btn btn-primary",
            "button",
            "raw-unsaved-save-button"
        );
        const discardButton = buildTextButton(
            documentObject,
            "Discard",
            "btn btn-danger",
            "button",
            "raw-unsaved-discard-button"
        );
        const cancelButton = buildTextButton(
            documentObject,
            "Cancel",
            "btn",
            "button",
            "raw-unsaved-cancel-button"
        );
        actions.append(saveButton, discardButton, cancelButton);
        body.append(note, actions);

        const dialogHandle = shell.showDialog({
            body: (dialogBody) => {
                dialogBody.appendChild(body);
                return () => finish(false);
            },
            title: "Unsaved raw .nom changes",
            width: "sm",
        });
        pane.unsavedRawDialogHandle = dialogHandle;

        saveButton.addEventListener("click", async () => {
            saveButton.disabled = true;
            discardButton.disabled = true;
            const saved = await controllers.save.saveRawEntity({ fromAutoSave: false }, pane.paneId);
            finish(Boolean(saved));
            dialogHandle?.close();
        });
        discardButton.addEventListener("click", () => {
            finish(true);
            controllers.save.revertRawEntity(pane.paneId);
            dialogHandle?.close();
        });
        cancelButton.addEventListener("click", () => {
            finish(false);
            dialogHandle?.close();
        });
    });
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
        pane.inlineTarget?.kind === "title" ||
        pane.inlineTarget?.kind === "insert_block"
    ) {
        return;
    }
    if (pane.inlineTarget?.kind === "aliases") {
        const rawAlias =
            pane.viewport?.displayPane?.querySelector?.(".inline-alias-input")?.value ?? "";
        if (typeof rawAlias === "string" && rawAlias.trim().length > 0) {
            await controllers.inline.commitInlineAliases(rawAlias, true, pane.paneId);
        }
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
    const targetRelativePath = pane.activeDetail.relativePath;
    const expectedRevision = resolveEntityExpectedRevision(runtime, pane, targetEntityId);
    const attempt = beginDocumentSave(doc, {
        allowConflictResolve: false,
        draftFields: { draftFile: pane.draftFile },
        expectedRevision,
        sourceViewId: pane.viewId,
        vaultGeneration: capturedGeneration,
    });
    if (!attempt.accepted) {
        return false;
    }
    const activeSaveSeq = attempt.saveSeq;
    const liveCommittedAutoSaveFile =
        resolveCommittedEntityFile(runtime, pane, targetEntityId, doc) ?? pane.activeDetail.file;
    const beforeAutoSaveFile = cloneNomFile(liveCommittedAutoSaveFile);
    const saveStartMs = nowPerformanceMs(runtime);
    try {
        const patched = await tryExecuteStructuredPatch(
            transport,
            beforeAutoSaveFile,
            payloadSnapshot,
            expectedRevision,
            null
        );
        const saved = patched ?? (await transport.saveEntity(payloadSnapshot, expectedRevision));
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        const durationMs = measureDurationMs(runtime, saveStartMs);
        logDocsDiagnostic(
            runtime,
            durationMs >= SLOW_DOCS_OP_WARN_MS ? "warn" : "trace",
            "docs.save_structured",
            null,
            {
                action: patched ? "autosave_patch" : "autosave",
                blockCount: Array.isArray(saved.file?.entity?.blocks)
                    ? saved.file.entity.blocks.length
                    : 0,
                duration_ms: durationMs,
                entityId: targetEntityId,
                paneId: pane.paneId,
                status: "ok",
            }
        );
        const paneOwnsTarget =
            isPaneMounted(runtime, pane) &&
            pane.activeDetail?.file.entity.id === targetEntityId;
        recordEntityRevision(state, saved);
        const hasPendingEdits =
            Boolean(doc?.dirtyWhileSaving) ||
            (paneOwnsTarget && pane.draftFile !== null && !nomFilesEqual(pane.draftFile, payloadSnapshot));
        /** @type {import("./document_state_machine.js").DocumentLifecycleState} */
        let nextStatus = DOCUMENT_STATES.CLEAN;
        if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
            // Preserve the live inline editor's draftFile object reference while inline editing remains active.
            const nextDraftFile =
                paneOwnsTarget &&
                originInlineTarget !== null &&
                pane.inlineTarget === originInlineTarget &&
                pane.draftFile !== null
                    ? pane.draftFile
                    : hasPendingEdits
                      ? paneOwnsTarget
                          ? pane.draftFile
                          : doc.state.draftFile
                      : cloneNomFile(saved.file);
            const committed = doc.transition(
                buildEntitySaveSucceededEvent(
                    saved,
                    nextDraftFile,
                    hasPendingEdits,
                    activeSaveSeq,
                    paneOwnsTarget ? pane.viewId : null,
                    capturedGeneration
                )
            );
            nextStatus = committed.toState;
        } else if (paneOwnsTarget) {
            pane.activeDetail = saved;
            pane.activeLayer2Validation = saved.validation ?? null;
            pane.activeRulesetErrors = saved.rulesetErrors ?? [];
            pane.lastSavedRawSource = saved.rawNom;
        }
        if (paneOwnsTarget && pane.viewport) {
            pane.viewport.rawNomEditor.value = saved.rawNom;
        }
        if (paneOwnsTarget && originInlineTarget !== null && pane.inlineTarget === originInlineTarget) {
            pane.inlineAutoSaved = true;
        }
        commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, saved));
        controllers.undo?.recordMutation({
            afterFile: saved.file,
            beforeFile: beforeAutoSaveFile,
            entityId: saved.file.entity.id,
            label: "block edit",
        });
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, saved);
        controllers.explorer.syncRightPanelViews();
        void controllers.explorer.refreshHistoryDrawer?.(pane.paneId);
        if (
            paneOwnsTarget &&
            pane.inlineTarget === originInlineTarget &&
            (nextStatus === DOCUMENT_STATES.DIRTY || isStructuredDirty(runtime, pane.paneId))
        ) {
            scheduleAutoSave(runtime, controllers, pane.paneId);
        } else if (!paneOwnsTarget && doc !== null && nextStatus === DOCUMENT_STATES.DIRTY) {
            const survivingPane = resolveAutoSavePaneForDocument(runtime, doc, null);
            if (survivingPane !== null) {
                scheduleAutoSave(runtime, controllers, survivingPane.paneId);
            }
        }
        return true;
    } catch (error) {
        const settled = settleDocumentSaveError(runtime, controllers, {
            activeSaveSeq,
            capturedGeneration,
            doc,
            entityId: targetEntityId,
            error,
            expectedRevision,
            pane,
            relativePath: targetRelativePath,
        });
        if (!settled.isConflict && settled.message.length > 0) {
            setNotice(runtime, controllers, settled.message, "error");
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
    capturedRevision,
    saveOptions = {}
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
    const liveCommittedFile = resolveCommittedEntityFile(runtime, pane, targetEntityId, doc);
    const beforeSnapshot = liveCommittedFile !== null ? cloneNomFile(liveCommittedFile) : null;
    const expectedRevision = resolveEntityExpectedRevision(
        runtime,
        pane,
        targetEntityId,
        capturedRevision
    );
    const attempt = beginDocumentSave(doc, {
        allowConflictResolve: true,
        draftFields: { draftFile: payloadSnapshot },
        expectedRevision,
        sourceViewId: pane.viewId,
        vaultGeneration: capturedGeneration,
    });
    if (!attempt.accepted) {
        return false;
    }
    const activeSaveSeq = attempt.saveSeq;
    const changeGroupId = saveOptions.changeGroupId ?? null;
    const saveStartMs = nowPerformanceMs(runtime);
    try {
        const patched = await tryExecuteStructuredPatch(
            transport,
            beforeSnapshot,
            payloadSnapshot,
            expectedRevision,
            changeGroupId
        );
        const saved =
            patched ??
            (changeGroupId !== null
                ? await transport.saveEntity(payloadSnapshot, expectedRevision, changeGroupId)
                : await transport.saveEntity(payloadSnapshot, expectedRevision));
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        const durationMs = measureDurationMs(runtime, saveStartMs);
        logDocsDiagnostic(
            runtime,
            durationMs >= SLOW_DOCS_OP_WARN_MS ? "warn" : "trace",
            "docs.save_structured",
            null,
            {
                action: patched ? "patch" : "save",
                blockCount: Array.isArray(saved.file?.entity?.blocks)
                    ? saved.file.entity.blocks.length
                    : 0,
                duration_ms: durationMs,
                entityId: targetEntityId,
                paneId: pane.paneId,
                status: "ok",
            }
        );
        const paneOwnsTarget =
            isPaneMounted(runtime, pane) &&
            pane.activeDetail?.file.entity.id === targetEntityId;
        recordEntityRevision(state, saved);
        const stillDirtyAfterSave = Boolean(doc?.dirtyWhileSaving);
        if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
            doc.transition(
                buildEntitySaveSucceededEvent(
                    saved,
                    stillDirtyAfterSave ? doc.state.draftFile : cloneNomFile(saved.file),
                    stillDirtyAfterSave,
                    activeSaveSeq,
                    paneOwnsTarget ? pane.viewId : null,
                    capturedGeneration
                )
            );
        }
        if (paneOwnsTarget) {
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
        if (paneOwnsTarget && !stillDirtyAfterSave) {
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        } else if (stillDirtyAfterSave && paneOwnsTarget) {
            scheduleAutoSave(runtime, controllers, pane.paneId);
        } else if (stillDirtyAfterSave && doc !== null) {
            const survivingPane = resolveAutoSavePaneForDocument(runtime, doc, null);
            if (survivingPane !== null) {
                scheduleAutoSave(runtime, controllers, survivingPane.paneId);
            }
        }
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, saved);
        if (!saveOptions.skipUndoRecord && beforeSnapshot !== null) {
            controllers.undo?.recordMutation({
                afterFile: saved.file,
                beforeFile: beforeSnapshot,
                changeGroupId,
                entityId: saved.file.entity.id,
                label: deriveUndoLabel(successMessage),
            });
        }
        void controllers.explorer.refreshHistoryDrawer?.(pane.paneId);
        setNotice(runtime, controllers, successMessage, "success", undoFile, pane.paneId);
        return true;
    } catch (error) {
        const settled = settleDocumentSaveError(runtime, controllers, {
            activeSaveSeq,
            capturedGeneration,
            doc,
            entityId: targetEntityId,
            error,
            expectedRevision,
            pane,
            relativePath:
                pane.activeDetail?.file.entity.id === targetEntityId
                    ? pane.activeDetail.relativePath
                    : (doc?.state.relativePath ?? null),
        });
        if (!settled.isConflict && settled.message.length > 0) {
            setNotice(runtime, controllers, settled.message, "error");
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
    const oldRelativePath = pane.activeDetail.relativePath;
    const expectedRevision = resolveEntityExpectedRevision(runtime, pane, targetEntityId);
    const attempt = beginDocumentSave(doc, {
        allowConflictResolve: false,
        expectedRevision,
        sourceViewId: pane.viewId,
        vaultGeneration: capturedGeneration,
    });
    if (!attempt.accepted) {
        return false;
    }
    const activeSaveSeq = attempt.saveSeq;
    try {
        const moved = await transport.moveEntity(
            targetEntityId,
            nextRelativePath,
            expectedRevision.length > 0 ? expectedRevision : null
        );
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        const paneOwnsTarget =
            isPaneMounted(runtime, pane) &&
            pane.activeDetail?.file.entity.id === targetEntityId;
        recordEntityRevision(state, moved);
        if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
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
                    paneOwnsTarget ? pane.viewId : null,
                    capturedGeneration
                )
            );
        } else if (paneOwnsTarget) {
            pane.activeDetail = moved;
            pane.activeLayer2Validation = moved.validation ?? null;
            pane.activeRulesetErrors = moved.rulesetErrors ?? [];
            pane.draftFile = cloneNomFile(moved.file);
            controllers.reactive.hideExternalChangeBanner(pane.paneId);
        }
        if (paneOwnsTarget) {
            pane.draftTitle = null;
            pane.inlineTarget = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
        }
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
        if (paneOwnsTarget) {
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
        const settled = settleDocumentSaveError(runtime, controllers, {
            activeSaveSeq,
            capturedGeneration,
            doc,
            entityId: targetEntityId,
            error,
            expectedRevision,
            pane,
            relativePath: oldRelativePath,
        });
        if (!settled.isConflict && settled.message.length > 0) {
            setNotice(runtime, controllers, settled.message, "error");
        }
        return false;
    }
}

/**
 * Resolves an active mounted editing pane currently retaining `doc` when its shared autosave timer fires.
 * Prefers `preferredPaneId` when still eligible and falls back to any surviving retaining editing pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {import("./document_store.js").DocumentInstance} doc Shared document instance.
 * @param {string | null} preferredPaneId Originating window ID, if any.
 * @returns {AppBasePaneRuntime | null}
 */
function resolveAutoSavePaneForDocument(runtime, doc, preferredPaneId) {
    const candidates = getPanesForDocument(runtime, doc);
    const isEligible = (candidate) => {
        if (doc.state.kind === "raw_text") {
            return (
                candidate.activeVaultFile?.kind === "raw_text" &&
                Boolean(candidate.rawTextEditor?.isDirty())
            );
        }
        return (
            candidate.activeDetail !== null &&
            candidate.editMode &&
            !candidate.rawMode &&
            candidate.inlineTarget?.kind !== "title"
        );
    };
    if (preferredPaneId !== null) {
        const preferred = candidates.find(
            (candidate) => candidate.paneId === preferredPaneId && isEligible(candidate)
        );
        if (preferred) {
            return preferred;
        }
    }
    return candidates.find((candidate) => isEligible(candidate)) ?? null;
}

function deriveUndoLabel(successMessage) {
    const text = String(successMessage ?? "").trim().replace(/\.$/, "");
    if (text.length === 0) {
        return "document edit";
    }
    return text[0].toLowerCase() + text.slice(1);
}
