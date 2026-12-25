// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Bounded per-entity multi-action Undo/Redo history controller (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`)
 * with vault-generation isolation and optional Core ChangeGroup wrapping for `app-docs`.
 */

import { cloneNomFile, nomFilesEqual } from "./editor_model.js";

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

    const ensureGenerationFresh = () => {
        if (runtime.state.vaultGeneration !== trackedGeneration) {
            stacksByEntity.clear();
            trackedGeneration = runtime.state.vaultGeneration;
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
            stacksByEntity.set(entityId, bucket);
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

    const runStep = async (direction, paneId) => {
        const entityId = resolveEditablePaneEntityId(paneId);
        const pane = runtime.getPane(paneId);
        if (entityId === null || pane === null) {
            return false;
        }
        const bucket = getEntityStack(entityId, false);
        if (bucket === null) {
            return false;
        }
        const sourceStack = direction === "undo" ? bucket.undoStack : bucket.redoStack;
        const targetStack = direction === "undo" ? bucket.redoStack : bucket.undoStack;
        const entry = sourceStack.pop() ?? null;
        if (entry === null) {
            return false;
        }
        const nextFile = cloneNomFile(direction === "undo" ? entry.beforeFile : entry.afterFile);
        const actionVerb = direction === "undo" ? "Undid" : "Redid";
        const label = entry.label || "document change";

        let changeGroupId = null;
        if (
            typeof runtime.transport.beginChangeGroup === "function" &&
            typeof runtime.transport.finishChangeGroup === "function"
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

        const saved = await controllers.save.saveStructuredEntity(
            nextFile,
            `${actionVerb} ${label}.`,
            null,
            pane.paneId,
            { changeGroupId, skipUndoRecord: true }
        );
        if (changeGroupId !== null) {
            try {
                if (saved) {
                    await runtime.transport.finishChangeGroup?.(changeGroupId);
                } else {
                    await runtime.transport.cancelChangeGroup?.(changeGroupId, "save_failed");
                }
            } catch {
                // Best-effort change group finalization.
            }
        }
        if (!saved) {
            sourceStack.push(entry);
            return false;
        }
        targetStack.push(entry);
        while (targetStack.length > MAX_UNDO_ENTRIES_PER_ENTITY) {
            targetStack.shift();
        }
        return true;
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
