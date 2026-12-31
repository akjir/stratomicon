// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * FIFO serialized save queue, per-pane persistence timer clearing, dirty-state predicates,
 * and toast notification reporting with generation-guarded Undo for `app-base`.
 */

import { cancelRuntimeTimer } from "./app_docs_runtime.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import {
    cloneNomFile,
    extractTitleFromRelativePath,
    nomFilesEqual,
    sanitizeRestoredFileAgainstTombstones,
} from "./editor_model.js";
import { formatErrorMessage } from "./workspace_helpers.js";

/**
 * @typedef {import("./document_store.js").DocumentInstance} DocumentInstance
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Prepares `doc` for a serialized persistence call, moving `Clean`/`Conflict` to `Dirty` when
 * permitted and validating that `SAVE_STARTED` is accepted before invoking backend transport.
 * @param {DocumentInstance | null} doc Target shared document instance (or null when unmanaged).
 * @param {{
 *   allowConflictResolve?: boolean,
 *   draftFields?: { draftFile?: NomFile | null, draftRawNom?: string | null, draftRawText?: string | null },
 *   expectedRevision: string | null,
 *   sourceViewId?: string | null,
 *   vaultGeneration: number,
 * }} options Save start options.
 * @returns {{ accepted: boolean, saveSeq: number }}
 */
export function beginDocumentSave(doc, options) {
    if (doc === null) {
        return { accepted: true, saveSeq: 0 };
    }
    if (doc.status === DOCUMENT_STATES.CLOSED) {
        return { accepted: false, saveSeq: 0 };
    }
    const draftFields = options.draftFields ?? {};
    if (doc.status === DOCUMENT_STATES.CONFLICT) {
        if (!options.allowConflictResolve) {
            return { accepted: false, saveSeq: 0 };
        }
        doc.transition({
            ...draftFields,
            sourceViewId: options.sourceViewId ?? null,
            type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
            vaultGeneration: options.vaultGeneration,
        });
    } else if (doc.status === DOCUMENT_STATES.CLEAN) {
        doc.transition({
            ...draftFields,
            sourceViewId: options.sourceViewId ?? null,
            type: DOCUMENT_EVENTS.LOCAL_EDIT,
            vaultGeneration: options.vaultGeneration,
        });
    }
    const started = doc.transition({
        expectedRevision: options.expectedRevision,
        sourceViewId: options.sourceViewId ?? null,
        type: DOCUMENT_EVENTS.SAVE_STARTED,
        vaultGeneration: options.vaultGeneration,
    });
    if (!started.accepted) {
        return { accepted: false, saveSeq: 0 };
    }
    return { accepted: true, saveSeq: started.saveSeq };
}

/**
 * Clears pending debounced autosave timers (`"all"` clears all shared `DocumentInstance` and
 * fallback pane timers; a single pane ID clears only that pane's unmanaged fallback timer so
 * sibling pane close or tab switch never kills a shared document's autosave timer).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 */
export function clearAutoSaveTimer(runtime, paneId) {
    if (paneId === "all") {
        for (const doc of runtime.documentStore?.listActive() ?? []) {
            doc.clearAutoSaveTimer();
        }
        for (const pane of runtime.getVisiblePanes()) {
            pane.document?.clearAutoSaveTimer();
            if (pane.autoSaveTimerId !== null) {
                cancelRuntimeTimer(runtime, pane.autoSaveTimerId);
                pane.autoSaveTimerId = null;
            }
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    if (pane.autoSaveTimerId !== null) {
        cancelRuntimeTimer(runtime, pane.autoSaveTimerId);
        pane.autoSaveTimerId = null;
    }
}

/**
 * Cancels any pending debounced Raw `.nom` live-validation timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 */
export function clearRawValidationTimer(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            if (pane.rawValidationTimerId !== null) {
                cancelRuntimeTimer(runtime, pane.rawValidationTimerId);
                pane.rawValidationTimerId = null;
            }
            pane.rawValidationSeq += 1;
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    if (pane.rawValidationTimerId !== null) {
        cancelRuntimeTimer(runtime, pane.rawValidationTimerId);
        pane.rawValidationTimerId = null;
    }
    pane.rawValidationSeq += 1;
}

/**
 * Returns the resolved filename-stem title for the active `.nom` entity in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {string}
 */
export function getActiveEntityTitle(runtime, paneId) {
    const detail = runtime.getPane(paneId)?.activeDetail ?? null;
    if (detail === null) {
        return "";
    }
    if (typeof detail.title === "string" && detail.title.length > 0) {
        return detail.title;
    }
    return extractTitleFromRelativePath(detail.relativePath);
}

/**
 * Returns the relative vault path of the active valid or invalid `.nom` file in `pane`.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {string | null}
 */
export function getActiveNomRelativePath(pane) {
    return pane.activeDetail?.relativePath ?? pane.activeInvalidNom?.relativePath ?? null;
}

/**
 * Returns true when the inline alias editor in `paneId` is active and contains uncommitted text.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function isAliasesDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || pane.inlineTarget?.kind !== "aliases") {
        return false;
    }
    const rawAlias =
        pane.viewport?.displayPane?.querySelector?.(".inline-alias-input")?.value ?? "";
    return typeof rawAlias === "string" && rawAlias.trim().length > 0;
}

/**
 * Returns true when `pane` is still mounted in `runtime.windows` (or when `runtime.windows` is
 * omitted by lightweight unit-test mocks).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime | null | undefined} pane Candidate viewport pane runtime.
 * @returns {boolean}
 */
export function isPaneMounted(runtime, pane) {
    if (!pane) {
        return false;
    }
    return !runtime.windows || runtime.windows.get(pane.paneId) === pane;
}

/**
 * Returns true when `pane` holds any unsaved `.nom` edits (Raw, structured draft, inline title, or inline tags).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime | string} [paneOrId] Target window runtime or window ID.
 * @returns {boolean}
 */
export function isPaneNomDirty(runtime, paneOrId) {
    const pane =
        typeof paneOrId === "string"
            ? runtime.getPane(paneOrId)
            : paneOrId
              ? paneOrId
              : runtime.getPane(null);
    if (pane === null || !pane.editMode) {
        return false;
    }
    if (pane.rawMode) {
        return isRawDirty(runtime, pane.paneId);
    }
    return (
        isStructuredDirty(runtime, pane.paneId) ||
        isTitleDirty(runtime, pane.paneId) ||
        isTagsDirty(runtime, pane.paneId) ||
        isAliasesDirty(runtime, pane.paneId)
    );
}

/**
 * Returns true when the Raw `.nom` editor in `paneId` contains text differing from the last saved source.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function isRawDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        pane !== null &&
        (pane.activeDetail !== null || pane.activeInvalidNom !== null) &&
        pane.viewport !== null &&
        pane.viewport.rawNomEditor.value !== pane.lastSavedRawSource
    );
}

/**
 * Returns true when `error` is a structured OCC `revision_conflict` rejection.
 * @param {unknown} error Caught transport rejection.
 * @returns {boolean}
 */
export function isRevisionConflictError(error) {
    return (
        typeof error === "object" &&
        error !== null &&
        /** @type {{ code?: unknown }} */ (error).code === "revision_conflict"
    );
}

/**
 * Returns true when the structured draft in `paneId` differs from its persisted document snapshot.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function isStructuredDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        pane !== null &&
        pane.activeDetail !== null &&
        pane.draftFile !== null &&
        !nomFilesEqual(pane.draftFile, pane.activeDetail.file)
    );
}

/**
 * Returns true when the inline tag editor in `paneId` is active and contains uncommitted text.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function isTagsDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || pane.inlineTarget?.kind !== "tags") {
        return false;
    }
    const rawTags =
        pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
    return typeof rawTags === "string" && rawTags.trim().length > 0;
}

/**
 * Returns true when the inline entity title input in `paneId` differs from the active entity title.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {boolean}
 */
export function isTitleDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        pane !== null &&
        pane.activeDetail !== null &&
        pane.inlineTarget?.kind === "title" &&
        typeof pane.draftTitle === "string" &&
        pane.draftTitle.trim() !== getActiveEntityTitle(runtime, pane.paneId)
    );
}

/**
 * Records the latest known on-disk revision for an entity detail in shared vault state.
 * @param {import("./workspace_types.js").AppBaseState} state Shared workspace state.
 * @param {EntityDetail | null | undefined} detail Loaded or saved entity detail.
 */
export function recordEntityRevision(state, detail) {
    const entityId = detail?.file?.entity?.id;
    const revision = detail?.revision;
    if (
        typeof entityId === "string" &&
        entityId.length > 0 &&
        typeof revision === "string" &&
        revision.length > 0
    ) {
        state?.entityRevisions?.set(entityId, revision);
    }
}

/**
 * Surfaces an OCC `revision_conflict` error via the existing conflict banner and error notice
 * without overwriting or discarding unsaved local edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime | null} pane Target viewport pane runtime (may be null if origin closed).
 * @param {unknown} error Caught transport rejection.
 * @param {{
 *   doc?: DocumentInstance | null,
 *   entityId?: string | null,
 *   expectedRevision?: string | null,
 *   relativePath?: string | null,
 *   saveSeq?: number,
 * }} targetInfo Conflicted file identity and optional shared document handle.
 * @returns {string}
 */
export function reportRevisionConflict(runtime, controllers, pane, error, targetInfo) {
    const currentRevision =
        typeof error === "object" && error !== null && Object.hasOwn(error, "currentRevision")
            ? /** @type {{ currentRevision?: string | null }} */ (error).currentRevision
            : undefined;
    const doc = targetInfo.doc ?? pane?.document ?? null;
    const expectedRevision =
        typeof error === "object" && error !== null && Object.hasOwn(error, "expectedRevision")
            ? /** @type {{ expectedRevision?: string | null }} */ (error).expectedRevision
            : (targetInfo.expectedRevision ?? doc?.revision ?? pane?.activeDetail?.revision ?? null);
    const deleted = currentRevision === null;
    const message = deleted
        ? "This file was deleted outside the editor. Unsaved local edits are preserved."
        : "This file changed outside the editor. Unsaved local edits are preserved.";
    if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
        if (doc.status === DOCUMENT_STATES.SAVING) {
            const effectiveSaveSeq =
                typeof targetInfo.saveSeq === "number" && targetInfo.saveSeq > 0
                    ? targetInfo.saveSeq
                    : doc.saveSeq;
            doc.transition({
                currentRevision,
                deleted,
                entityId: targetInfo.entityId ?? null,
                expectedRevision,
                message,
                relativePath: targetInfo.relativePath ?? null,
                saveSeq: effectiveSaveSeq,
                type: DOCUMENT_EVENTS.SAVE_CONFLICT,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        } else {
            if (doc.status === DOCUMENT_STATES.CLEAN || doc.status === DOCUMENT_STATES.ERROR) {
                doc.transition({
                    sourceViewId: pane?.viewId ?? null,
                    type: DOCUMENT_EVENTS.LOCAL_EDIT,
                    vaultGeneration: runtime.state.vaultGeneration,
                });
            }
            doc.transition({
                deleted,
                entityId: targetInfo.entityId ?? null,
                message,
                relativePath: targetInfo.relativePath ?? null,
                revision: deleted ? null : (currentRevision ?? null),
                revisionConflict: true,
                type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
    } else if (pane !== null) {
        controllers.reactive.showExternalChangeBanner(pane.paneId, message, {
            deleted,
            entityId: targetInfo.entityId ?? null,
            relativePath: targetInfo.relativePath ?? undefined,
            revisionConflict: true,
        });
    }
    setNotice(runtime, controllers, message, "error");
    return message;
}

/**
 * Resolves the latest live committed `NomFile` for `entityId` across `preferredDoc`,
 * `runtime.documentStore`, `pane`, and open sibling panes so queued serialized saves diff
 * against the most recently committed on-disk state rather than a stale pre-queue snapshot.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime | null | undefined} pane Preferred viewport pane runtime.
 * @param {string} entityId Target entity identifier.
 * @param {DocumentInstance | null} [preferredDoc] Optional pre-resolved shared document handle.
 * @returns {NomFile | null}
 */
export function resolveCommittedEntityFile(runtime, pane, entityId, preferredDoc = null) {
    if (
        preferredDoc?.state?.detail?.file?.entity?.id === entityId
    ) {
        return preferredDoc.state.detail.file;
    }
    if (pane?.document?.state?.detail?.file?.entity?.id === entityId) {
        return pane.document.state.detail.file;
    }
    const storedDetail = runtime.documentStore?.findByEntityId(entityId)?.state?.detail ?? null;
    if (storedDetail?.file?.entity?.id === entityId) {
        return storedDetail.file;
    }
    if (pane?.activeDetail?.file?.entity?.id === entityId) {
        return pane.activeDetail.file;
    }
    for (const candidate of runtime.getVisiblePanes()) {
        if (candidate.activeDetail?.file?.entity?.id === entityId) {
            return candidate.activeDetail.file;
        }
    }
    return null;
}

/**
 * Resolves the latest known expected revision for `entityId` across `pane`'s shared `DocumentInstance`,
 * `DocumentStore`, sibling panes, and the vault revision cache before issuing an entity write or move.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Preferred viewport pane runtime.
 * @param {string} entityId Target entity identifier.
 * @param {string | null} [fallbackRevision] Revision captured before entering the save queue.
 * @returns {string}
 */
export function resolveEntityExpectedRevision(runtime, pane, entityId, fallbackRevision = null) {
    if (
        pane.document?.state.entityId === entityId &&
        typeof pane.document.revision === "string" &&
        pane.document.revision.length > 0
    ) {
        return pane.document.revision;
    }
    const storedDoc = runtime.documentStore?.findByEntityId(entityId) ?? null;
    if (
        storedDoc !== null &&
        typeof storedDoc.revision === "string" &&
        storedDoc.revision.length > 0
    ) {
        return storedDoc.revision;
    }
    if (
        pane.activeDetail?.file.entity.id === entityId &&
        typeof pane.activeDetail.revision === "string" &&
        pane.activeDetail.revision.length > 0
    ) {
        return pane.activeDetail.revision;
    }
    const cached = runtime.state?.entityRevisions?.get(entityId);
    if (typeof cached === "string" && cached.length > 0) {
        return cached;
    }
    for (const candidate of runtime.getVisiblePanes()) {
        if (
            candidate.activeDetail?.file.entity.id === entityId &&
            typeof candidate.activeDetail.revision === "string" &&
            candidate.activeDetail.revision.length > 0
        ) {
            return candidate.activeDetail.revision;
        }
    }
    return typeof fallbackRevision === "string" ? fallbackRevision : "";
}

/**
 * Enqueues a persistence task onto a strict FIFO promise chain so overlapping callers never run concurrently.
 * @template T
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {() => Promise<T>} saveTask Asynchronous save work function.
 * @returns {Promise<T>}
 */
export function runSerializedSave(runtime, saveTask) {
    const { state } = runtime;
    const previousTail = state.saveQueueTail ?? Promise.resolve();
    const taskPromise = previousTail.then(
        () => saveTask(),
        () => saveTask()
    );
    /** @type {Promise<void>} */
    let nextTail = Promise.resolve();
    const finalize = () => {
        if (state.saveQueueTail === nextTail) {
            state.inFlightSavePromise = null;
        }
    };
    nextTail = taskPromise.then(finalize, finalize);
    state.saveQueueTail = nextTail;
    state.inFlightSavePromise = nextTail;
    return taskPromise;
}

/**
 * Publishes a shell toast notification with a vault-generation-guarded Undo callback for block removals.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} message User-facing status message.
 * @param {string} [tone] Notice tone (`info`, `success`, `error`, `warn`).
 * @param {NomFile | null} [undoFile] Optional pre-mutation file AST snapshot.
 * @param {string} [paneId] Optional window ID for undo restoration.
 */
export function setNotice(runtime, controllers, message, tone = "info", undoFile = null, paneId) {
    let undoCallback = null;
    if (undoFile !== null) {
        const capturedGeneration = runtime.state.vaultGeneration;
        const targetEntityId = undoFile.entity?.id ?? null;
        const undoSnapshot = cloneNomFile(undoFile);
        undoCallback = () => {
            if (
                runtime.disposed ||
                runtime.state.vaultGeneration !== capturedGeneration ||
                targetEntityId === null
            ) {
                runtime.shell.notify("Cannot undo changes from a previous vault.", "info", null);
                return;
            }
            const runUndo = async () => {
                if (runtime.state.inFlightSavePromise !== null) {
                    await waitForInFlightSave(runtime);
                }
                if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                    return;
                }
                let currentOnDiskFile = resolveCurrentOnDiskEntityFile(
                    runtime,
                    paneId,
                    targetEntityId
                );
                if (
                    currentOnDiskFile === null &&
                    typeof runtime.transport?.getEntity === "function"
                ) {
                    try {
                        const liveDetail = await runtime.transport.getEntity(targetEntityId);
                        if (
                            runtime.disposed ||
                            runtime.state.vaultGeneration !== capturedGeneration
                        ) {
                            return;
                        }
                        currentOnDiskFile = liveDetail?.file ?? null;
                    } catch {
                        // Fall back to snapshot when disk read fails transiently.
                    }
                }
                const restored = sanitizeRestoredFileAgainstTombstones(
                    undoSnapshot,
                    currentOnDiskFile
                );
                await controllers.save.saveStructuredEntity(
                    restored,
                    "Undid changes.",
                    null,
                    paneId,
                    { skipUndoRecord: true }
                );
            };
            void runUndo();
        };
    }
    const safeTone =
        tone === "error" || tone === "success" || tone === "warn" ? tone : "info";
    runtime.shell.notify(message, safeTone, undoCallback);
}

/**
 * Transitions a shared `DocumentInstance` out of `Saving` on rejection (`SAVE_CONFLICT` or
 * `SAVE_FAILED`) regardless of whether the originating pane switched tabs or closed mid-save.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{
 *   activeSaveSeq: number,
 *   capturedGeneration: number,
 *   doc: DocumentInstance | null,
 *   entityId?: string | null,
 *   error: unknown,
 *   expectedRevision?: string | null,
 *   messageOverride?: string | null,
 *   pane?: AppBasePaneRuntime | null,
 *   relativePath?: string | null,
 * }} options Rejection context.
 * @returns {{ isConflict: boolean, message: string }}
 */
export function settleDocumentSaveError(runtime, controllers, options) {
    const {
        activeSaveSeq,
        capturedGeneration,
        doc,
        entityId = null,
        error,
        expectedRevision = null,
        messageOverride = null,
        pane = null,
        relativePath = null,
    } = options;
    if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
        return { isConflict: false, message: "" };
    }
    if (isRevisionConflictError(error)) {
        const conflictPane = resolveConflictTargetPane(
            runtime,
            pane,
            doc,
            entityId,
            relativePath
        );
        const message = reportRevisionConflict(runtime, controllers, conflictPane, error, {
            doc,
            entityId,
            expectedRevision,
            relativePath:
                relativePath ??
                conflictPane?.activeDetail?.relativePath ??
                conflictPane?.activeInvalidNom?.relativePath ??
                conflictPane?.activeVaultFile?.relativePath ??
                null,
            saveSeq: activeSaveSeq,
        });
        void runtime.log?.warn?.("docs.save_conflict", {
            entityId: entityId ?? "",
            hasPath: Boolean(relativePath),
        });
        return { isConflict: true, message };
    }
    const message = messageOverride ?? formatErrorMessage(error);
    const errorCode = /** @type {{ code?: string }} */ (error)?.code ?? null;
    void runtime.log?.error?.("docs.save_failed", {
        code: errorCode ?? "unknown",
        entityId: entityId ?? "",
    });
    if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
        doc.transition({
            code: errorCode,
            message,
            saveSeq: activeSaveSeq,
            sourceViewId: pane?.viewId ?? null,
            type: DOCUMENT_EVENTS.SAVE_FAILED,
            vaultGeneration: capturedGeneration,
        });
    }
    return { isConflict: false, message };
}

/**
 * Waits until all queued serialized save tasks settle.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {Promise<void>}
 */
export async function waitForInFlightSave(runtime) {
    while (runtime.state.inFlightSavePromise !== null) {
        const pendingTail = runtime.state.inFlightSavePromise;
        try {
            await pendingTail;
        } catch {
            // Individual persistence calls report their own notices.
        }
        if (runtime.state.inFlightSavePromise === pendingTail) {
            break;
        }
    }
}

/**
 * Resolves the latest known persisted `NomFile` for `entityId` across `paneId`, `documentStore`,
 * and open panes so Undo restoration can retain active `NOM-SYNC-008` tombstones.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | undefined} paneId Preferred window ID.
 * @param {string} entityId Target entity identifier.
 * @returns {NomFile | null}
 */
function resolveCurrentOnDiskEntityFile(runtime, paneId, entityId) {
    const preferredPane = runtime.getPane(paneId);
    if (preferredPane?.activeDetail?.file?.entity?.id === entityId) {
        return preferredPane.activeDetail.file;
    }
    const storedDetail = runtime.documentStore?.findByEntityId(entityId)?.state?.detail ?? null;
    if (storedDetail?.file?.entity?.id === entityId) {
        return storedDetail.file;
    }
    for (const candidate of runtime.getVisiblePanes()) {
        if (candidate.activeDetail?.file?.entity?.id === entityId) {
            return candidate.activeDetail.file;
        }
    }
    return null;
}

/**
 * Resolves a live mounted pane still displaying the conflicted document (preferring `preferredPane`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime | null} preferredPane Originating viewport pane runtime.
 * @param {DocumentInstance | null} doc Shared document instance.
 * @param {string | null} entityId Target entity identifier.
 * @param {string | null} relativePath Target vault-relative file path.
 * @returns {AppBasePaneRuntime | null}
 */
function resolveConflictTargetPane(runtime, preferredPane, doc, entityId, relativePath) {
    const matchesTarget = (candidate) =>
        (doc !== null && candidate.document === doc) ||
        (entityId !== null && candidate.activeDetail?.file.entity.id === entityId) ||
        (relativePath !== null &&
            (getActiveNomRelativePath(candidate) === relativePath ||
                candidate.activeVaultFile?.relativePath === relativePath));
    if (preferredPane !== null && isPaneMounted(runtime, preferredPane) && matchesTarget(preferredPane)) {
        return preferredPane;
    }
    for (const candidate of runtime.getVisiblePanes()) {
        if (matchesTarget(candidate)) {
            return candidate;
        }
    }
    return null;
}
