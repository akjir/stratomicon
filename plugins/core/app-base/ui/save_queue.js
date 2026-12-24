// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * FIFO serialized save queue, per-pane persistence timer clearing, dirty-state predicates,
 * toast notification reporting with generation-guarded Undo, and Top Bar stats formatting for `app-base`.
 */

import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile, extractTitleFromRelativePath, nomFilesEqual } from "./editor_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Clears any pending debounced autosave timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 */
export function clearAutoSaveTimer(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            pane.document?.clearAutoSaveTimer();
            if (pane.autoSaveTimerId !== null) {
                clearTimeout(pane.autoSaveTimerId);
                pane.autoSaveTimerId = null;
            }
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    if (
        pane.document !== null &&
        (pane.document.refCount <= 1 || pane.editMode || pane.activeVaultFile?.kind === "raw_text")
    ) {
        pane.document.clearAutoSaveTimer();
    }
    if (pane.autoSaveTimerId !== null) {
        clearTimeout(pane.autoSaveTimerId);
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
                clearTimeout(pane.rawValidationTimerId);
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
        clearTimeout(pane.rawValidationTimerId);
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
        isTagsDirty(runtime, pane.paneId)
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
 * Updates the Status Bar vault summary text from the latest index statistics.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function refreshStatsBar(runtime) {
    const statsNode = runtime.elements.statsNode;
    if (!statsNode) {
        return;
    }
    const stats = runtime.state.stats;
    if (stats === null) {
        statsNode.textContent = "Index not loaded";
        return;
    }
    const brokenSuffix = stats.brokenLinkCount > 0 ? ` · ${stats.brokenLinkCount} broken` : "";
    statsNode.textContent =
        `${stats.entityCount} entities · ${stats.blockCount} blocks · ` +
        `${stats.linkCount} links${brokenSuffix}`;
}

/**
 * Surfaces an OCC `revision_conflict` error via the existing conflict banner and error notice
 * without overwriting or discarding unsaved local edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {unknown} error Caught transport rejection.
 * @param {{ entityId?: string | null, relativePath?: string | null }} targetInfo Conflicted file identity.
 * @returns {string}
 */
export function reportRevisionConflict(runtime, controllers, pane, error, targetInfo) {
    const currentRevision =
        typeof error === "object" && error !== null && Object.hasOwn(error, "currentRevision")
            ? /** @type {{ currentRevision?: string | null }} */ (error).currentRevision
            : undefined;
    const expectedRevision =
        typeof error === "object" && error !== null && Object.hasOwn(error, "expectedRevision")
            ? /** @type {{ expectedRevision?: string | null }} */ (error).expectedRevision
            : (pane.document?.revision ?? pane.activeDetail?.revision ?? null);
    const deleted = currentRevision === null;
    const message = deleted
        ? "This file was deleted outside the editor. Unsaved local edits are preserved."
        : "This file changed outside the editor. Unsaved local edits are preserved.";
    const doc = pane.document ?? null;
    if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
        if (doc.status === DOCUMENT_STATES.SAVING) {
            doc.transition({
                currentRevision,
                deleted,
                entityId: targetInfo.entityId ?? null,
                expectedRevision,
                message,
                relativePath: targetInfo.relativePath ?? null,
                saveSeq: doc.saveSeq,
                type: DOCUMENT_EVENTS.SAVE_CONFLICT,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        } else {
            if (doc.status === DOCUMENT_STATES.CLEAN || doc.status === DOCUMENT_STATES.ERROR) {
                doc.transition({
                    sourceViewId: pane.viewId,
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
    } else {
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
            const restored = cloneNomFile(undoSnapshot);
            void controllers.save.saveStructuredEntity(
                restored,
                "Restored removed block.",
                null,
                paneId
            );
        };
    }
    const safeTone =
        tone === "error" || tone === "success" || tone === "warn" ? tone : "info";
    runtime.shell.notify(message, safeTone, undoCallback);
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
