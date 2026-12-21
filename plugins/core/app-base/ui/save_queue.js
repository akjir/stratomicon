// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * FIFO serialized save queue, per-pane persistence timer clearing, dirty-state predicates,
 * status-bar reporting with generation-guarded Undo, and stats bar formatting for `app-base`.
 */

import { cloneNomFile, extractTitleFromRelativePath, nomFilesEqual } from "./editor_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Clears any pending debounced autosave timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
export function clearAutoSaveTimer(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            if (pane.autoSaveTimerId !== null) {
                clearTimeout(pane.autoSaveTimerId);
                pane.autoSaveTimerId = null;
            }
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane.autoSaveTimerId !== null) {
        clearTimeout(pane.autoSaveTimerId);
        pane.autoSaveTimerId = null;
    }
}

/**
 * Cancels any pending debounced Raw `.nom` live-validation timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
export function clearRawValidationTimer(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            if (pane.rawValidationTimerId !== null) {
                clearTimeout(pane.rawValidationTimerId);
                pane.rawValidationTimerId = null;
            }
            pane.rawValidationSeq += 1;
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane.rawValidationTimerId !== null) {
        clearTimeout(pane.rawValidationTimerId);
        pane.rawValidationTimerId = null;
    }
    pane.rawValidationSeq += 1;
}

/**
 * Returns the resolved filename-stem title for the active `.nom` entity in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {string}
 */
export function getActiveEntityTitle(runtime, paneId) {
    const detail = runtime.getPane(paneId).activeDetail;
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
 * @param {AppBasePaneRuntime | ViewportPaneId} [paneOrId] Target pane runtime or pane ID.
 * @returns {boolean}
 */
export function isPaneNomDirty(runtime, paneOrId) {
    const pane =
        typeof paneOrId === "string"
            ? runtime.getPane(paneOrId)
            : paneOrId
              ? paneOrId
              : runtime.getPane(null);
    if (!pane.editMode) {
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
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
export function isRawDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        (pane.activeDetail !== null || pane.activeInvalidNom !== null) &&
        pane.viewport !== null &&
        pane.viewport.rawNomEditor.value !== pane.lastSavedRawSource
    );
}

/**
 * Returns true when the structured draft in `paneId` differs from its persisted document snapshot.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
export function isStructuredDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        pane.activeDetail !== null &&
        pane.draftFile !== null &&
        !nomFilesEqual(pane.draftFile, pane.activeDetail.file)
    );
}

/**
 * Returns true when the inline tag editor in `paneId` is active and contains uncommitted text.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
export function isTagsDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane.activeDetail === null || pane.inlineTarget?.kind !== "tags") {
        return false;
    }
    const rawTags =
        pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
    return typeof rawTags === "string" && rawTags.trim().length > 0;
}

/**
 * Returns true when the inline entity title input in `paneId` differs from the active entity title.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
export function isTitleDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        pane.activeDetail !== null &&
        pane.inlineTarget?.kind === "title" &&
        typeof pane.draftTitle === "string" &&
        pane.draftTitle.trim() !== getActiveEntityTitle(runtime, pane.paneId)
    );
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
 * Publishes a status bar notice with a vault-generation-guarded Undo callback for block removals.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} message User-facing status message.
 * @param {string} [tone] Notice tone (`info`, `success`, `error`).
 * @param {NomFile | null} [undoFile] Optional pre-mutation file AST snapshot.
 * @param {ViewportPaneId} [paneId] Optional pane ID for undo restoration.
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
                runtime.shell.setStatus("Cannot undo changes from a previous vault.", "info", null);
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
    runtime.shell.setStatus(message, tone, undoCallback);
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
