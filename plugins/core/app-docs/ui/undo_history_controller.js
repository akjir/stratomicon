// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Bounded per-entity multi-action Undo/Redo history controller (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`)
 * with vault-generation isolation and optional Core ChangeGroup wrapping for `app-docs`.
 */

import {
    cloneNomFile,
    nomFilesEqual,
    sanitizeRestoredFileAgainstTombstones,
} from "./editor_model.js";

const MAX_TRACKED_ENTITIES = 20;
const MAX_UNDO_ENTRIES_PER_ENTITY = 50;

/**
 * @typedef {{
 *   afterFile: NomFile,
 *   beforeFile: NomFile,
 *   changeGroupId: string | null,
 *   entityId: string,
 *   label: string,
 * }} UndoMutationEntry
 */

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseUndoController} AppBaseUndoController
 */

/**
 * Creates a bounded per-entity Undo/Redo controller for `app-docs`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseUndoController}
 */
export function createUndoHistoryController(runtime, controllers) {
    /** @type {Map<string, { redoStack: Array<UndoMutationEntry>, undoStack: Array<UndoMutationEntry> }>} */
    const stacksByEntity = new Map();
    let trackedGeneration = runtime.state.vaultGeneration;
    /** @type {Promise<void>} */
    let stepQueueTail = Promise.resolve();

    const ensureGenerationFresh = () => {
        if (runtime.state.vaultGeneration !== trackedGeneration) {
            stacksByEntity.clear();
            trackedGeneration = runtime.state.vaultGeneration;
        }
    };

    const touchEntityLru = (entityId, bucket) => {
        stacksByEntity.delete(entityId);
        stacksByEntity.set(entityId, bucket);
        while (stacksByEntity.size > MAX_TRACKED_ENTITIES) {
            const oldestKey = stacksByEntity.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            stacksByEntity.delete(oldestKey);
        }
    };

    const getEntityStack = (entityId, createIfMissing = false) => {
        ensureGenerationFresh();
        if (typeof entityId !== "string" || entityId.length === 0) {
            return null;
        }
        let bucket = stacksByEntity.get(entityId) ?? null;
        if (bucket === null && createIfMissing) {
            bucket = { redoStack: [], undoStack: [] };
            touchEntityLru(entityId, bucket);
        }
        return bucket;
    };

    const resolveEditablePaneEntityId = (paneId) => {
        ensureGenerationFresh();
        const pane = runtime.getPane(paneId);
        if (pane === null || pane.activeDetail === null || !pane.editMode || pane.rawMode) {
            return null;
        }
        return pane.activeDetail.file.entity.id;
    };

    const isStillActiveTarget = (paneId, capturedGeneration, expectedEntityId) => {
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        const currentPane = runtime.getPane(paneId);
        return (
            currentPane !== null &&
            currentPane.activeDetail !== null &&
            currentPane.editMode &&
            !currentPane.rawMode &&
            currentPane.activeDetail.file.entity.id === expectedEntityId
        );
    };

    const flushInlineEditsBeforeStep = async (pane) => {
        const targetPaneId = pane.paneId;
        if (pane.inlineTarget !== null && typeof controllers.inline?.ensureInlineCommitted === "function") {
            return await controllers.inline.ensureInlineCommitted(targetPaneId);
        }
        const isDirtyInline =
            pane.inlineTarget !== null ||
            Boolean(controllers.save?.isStructuredDirty?.(targetPaneId)) ||
            Boolean(controllers.save?.isTitleDirty?.(targetPaneId)) ||
            Boolean(controllers.save?.isTagsDirty?.(targetPaneId)) ||
            Boolean(controllers.save?.isAliasesDirty?.(targetPaneId));
        if (isDirtyInline && typeof controllers.inline?.commitInlineEdit === "function") {
            return await controllers.inline.commitInlineEdit(targetPaneId);
        }
        if (runtime.state.inFlightSavePromise !== null && typeof controllers.save?.waitForInFlightSave === "function") {
            await controllers.save.waitForInFlightSave();
        }
        return true;
    };

    const executeStep = async (direction, paneId) => {
        if (runtime.disposed) {
            return false;
        }
        const entityId = resolveEditablePaneEntityId(paneId);
        const pane = runtime.getPane(paneId);
        if (entityId === null || pane === null) {
            return false;
        }
        const capturedGeneration = runtime.state.vaultGeneration;
        const targetPaneId = pane.paneId;

        const flushed = await flushInlineEditsBeforeStep(pane);
        if (!flushed || !isStillActiveTarget(targetPaneId, capturedGeneration, entityId)) {
            return false;
        }

        const bucket = getEntityStack(entityId, false);
        if (bucket === null) {
            return false;
        }
        touchEntityLru(entityId, bucket);
        const sourceStack = direction === "undo" ? bucket.undoStack : bucket.redoStack;
        const targetStack = direction === "undo" ? bucket.redoStack : bucket.undoStack;
        const entry = sourceStack.pop() ?? null;
        if (entry === null) {
            return false;
        }
        const candidateTargetFile = direction === "undo" ? entry.beforeFile : entry.afterFile;
        const actionVerb = direction === "undo" ? "Undid" : "Redid";
        const label = entry.label || "document change";

        let changeGroupId = null;
        if (
            typeof runtime.transport?.beginChangeGroup === "function" &&
            typeof runtime.transport?.finishChangeGroup === "function"
        ) {
            try {
                const group = await runtime.transport.beginChangeGroup({
                    origin: "user",
                    plannedCount: 1,
                    title: `${actionVerb} ${label}`,
                });
                changeGroupId = group?.changeGroupId ?? null;
            } catch {
                changeGroupId = null;
            }
        }

        if (!isStillActiveTarget(targetPaneId, capturedGeneration, entityId)) {
            if (changeGroupId !== null) {
                try {
                    await runtime.transport.cancelChangeGroup?.(changeGroupId, "context_changed");
                } catch {
                    // Best-effort change group cancellation.
                }
            }
            if (
                !runtime.disposed &&
                runtime.state.vaultGeneration === capturedGeneration &&
                stacksByEntity.get(entityId) === bucket
            ) {
                sourceStack.push(entry);
            }
            return false;
        }

        const livePane = runtime.getPane(targetPaneId);
        const preSaveOnDiskFile = cloneNomFile(livePane.activeDetail.file);
        const nextFile = sanitizeRestoredFileAgainstTombstones(
            candidateTargetFile,
            preSaveOnDiskFile
        );

        const saved = await controllers.save.saveStructuredEntity(
            nextFile,
            `${actionVerb} ${label}.`,
            null,
            targetPaneId,
            { changeGroupId, skipUndoRecord: true }
        );
        if (changeGroupId !== null) {
            try {
                if (saved && !runtime.disposed && runtime.state.vaultGeneration === capturedGeneration) {
                    await runtime.transport.finishChangeGroup?.(changeGroupId);
                } else {
                    await runtime.transport.cancelChangeGroup?.(
                        changeGroupId,
                        saved ? "context_changed" : "save_failed"
                    );
                }
            } catch {
                // Best-effort change group finalization.
            }
        }
        if (
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration ||
            stacksByEntity.get(entityId) !== bucket
        ) {
            return false;
        }
        if (!saved) {
            sourceStack.push(entry);
            return false;
        }

        const postSavePane = runtime.getPane(targetPaneId);
        const postSaveFile =
            postSavePane?.activeDetail?.file?.entity?.id === entityId
                ? cloneNomFile(postSavePane.activeDetail.file)
                : cloneNomFile(nextFile);
        const syncedEntry =
            direction === "undo"
                ? {
                      ...entry,
                      afterFile: preSaveOnDiskFile,
                      beforeFile: postSaveFile,
                  }
                : {
                      ...entry,
                      afterFile: postSaveFile,
                      beforeFile: preSaveOnDiskFile,
                  };
        targetStack.push(syncedEntry);
        while (targetStack.length > MAX_UNDO_ENTRIES_PER_ENTITY) {
            targetStack.shift();
        }
        return true;
    };

    const runStep = (direction, paneId) => {
        const task = stepQueueTail.then(
            () => executeStep(direction, paneId),
            () => executeStep(direction, paneId)
        );
        stepQueueTail = task.then(
            () => {},
            () => {}
        );
        return task;
    };

    return {
        canRedo(paneId) {
            const entityId = resolveEditablePaneEntityId(paneId);
            const bucket = entityId !== null ? getEntityStack(entityId, false) : null;
            return Boolean(bucket && bucket.redoStack.length > 0);
        },
        canUndo(paneId) {
            const entityId = resolveEditablePaneEntityId(paneId);
            const bucket = entityId !== null ? getEntityStack(entityId, false) : null;
            return Boolean(bucket && bucket.undoStack.length > 0);
        },
        clearAll() {
            stacksByEntity.clear();
            trackedGeneration = runtime.state.vaultGeneration;
        },
        clearEntity(entityId) {
            if (typeof entityId === "string" && entityId.length > 0) {
                stacksByEntity.delete(entityId);
            }
        },
        recordMutation(entry) {
            if (!entry?.entityId || !entry.beforeFile || !entry.afterFile) {
                return;
            }
            if (nomFilesEqual(entry.beforeFile, entry.afterFile)) {
                return;
            }
            const bucket = getEntityStack(entry.entityId, true);
            if (bucket === null) {
                return;
            }
            touchEntityLru(entry.entityId, bucket);
            bucket.undoStack.push({
                afterFile: cloneNomFile(entry.afterFile),
                beforeFile: cloneNomFile(entry.beforeFile),
                changeGroupId: entry.changeGroupId ?? null,
                entityId: entry.entityId,
                label: String(entry.label ?? "document change").trim() || "document change",
            });
            while (bucket.undoStack.length > MAX_UNDO_ENTRIES_PER_ENTITY) {
                bucket.undoStack.shift();
            }
            bucket.redoStack.length = 0;
        },
        redo: (paneId) => runStep("redo", paneId),
        undo: (paneId) => runStep("undo", paneId),
    };
}
