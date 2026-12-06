// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane inline display-mode editing lifecycle, blur coordination, and quick block/tag actions for `app-base`.
 */

import {
    cloneNomFile,
    createBlockForEntity,
    duplicateBlock,
    moveBlock,
    nomFilesEqual,
    parseTagsInput,
} from "./editor_model.js";
import { getEntityTags, setEntityTags } from "./nom_ast_helpers.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseInlineController} AppBaseInlineController
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the inline editing controller for an active `app-base` workspace instance.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseInlineController}
 */
export function createInlineController(runtime, controllers) {
    return {
        cancelInlineEdit: (paneId) => cancelInlineEdit(runtime, controllers, paneId),
        clearPendingInlineBlur: (paneId) => clearPendingInlineBlur(runtime, paneId),
        commitInlineEdit: (paneId) => commitInlineEdit(runtime, controllers, paneId),
        commitInlineTags: (rawTags, fromBlur = false, paneId) =>
            commitInlineTags(runtime, controllers, rawTags, fromBlur, paneId),
        handleCapturePointerDown: (event) => handleCapturePointerDown(runtime, event),
        handleCapturePointerUp: () => handleCapturePointerUp(runtime),
        handleDisplayAddBlock: (blockDirective, insertAfterIndex = null, paneId) =>
            handleDisplayAddBlock(runtime, controllers, blockDirective, insertAfterIndex, paneId),
        handleInlineFocusOut: (editorRoot, event, commitAction, paneId) =>
            handleInlineFocusOut(runtime, editorRoot, event, commitAction, paneId),
        handleInputFile: (updatedFile, paneId) =>
            handleInputFile(runtime, controllers, updatedFile, paneId),
        handleMutateBlock: (blockIndex, updatedBlock, paneId) =>
            handleMutateBlock(runtime, controllers, blockIndex, updatedBlock, paneId),
        handleMutateFile: (updatedFile, paneId) =>
            handleMutateFile(runtime, controllers, updatedFile, paneId),
        handleQuickDuplicateBlock: (blockIndex, paneId) =>
            handleQuickDuplicateBlock(runtime, controllers, blockIndex, paneId),
        handleQuickMoveBlock: (blockIndex, delta, paneId) =>
            handleQuickMoveBlock(runtime, controllers, blockIndex, delta, paneId),
        handleQuickRemoveBlock: (blockIndex, paneId) =>
            handleQuickRemoveBlock(runtime, controllers, blockIndex, paneId),
        handleQuickRemoveTag: (tagToRemove, paneId) =>
            handleQuickRemoveTag(runtime, controllers, tagToRemove, paneId),
        startInlineEdit: (nextTarget, paneId) =>
            startInlineEdit(runtime, controllers, nextTarget, paneId),
    };
}

/**
 * Cancels the active inline edit in `paneId` and reverts disk state when autosave already persisted draft edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function cancelInlineEdit(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null) {
        return;
    }
    autocomplete.close();
    const wasTitleEdit = pane.inlineTarget?.kind === "title";
    const originFile = pane.inlineOriginFile;
    const needsDiskRevert =
        !wasTitleEdit &&
        (pane.inlineAutoSaved || state.inFlightSavePromise !== null) &&
        originFile !== null;
    pane.inlineTarget = null;
    pane.draftTitle = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;

    if (needsDiskRevert) {
        pane.draftFile = cloneNomFile(originFile);
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        void revertInlineEditToOrigin(controllers, pane, originFile);
        return;
    }
    pane.draftFile = cloneNomFile(pane.activeDetail.file);
    controllers.renderer.renderActiveWorkspace(pane.paneId);
    controllers.save.setNotice("Canceled inline edit.", "info");
}

/**
 * Clears any pending deferred inline blur commit task and timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
function clearPendingInlineBlur(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            clearPaneBlurState(pane);
        }
        return;
    }
    clearPaneBlurState(runtime.getPane(paneId));
}

/**
 * Clears deferred blur task and timer fields on one pane.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
function clearPaneBlurState(pane) {
    pane.inlineBlurState.pendingTask = null;
    if (pane.inlineBlurState.pendingTimerId !== null) {
        clearTimeout(pane.inlineBlurState.pendingTimerId);
        pane.inlineBlurState.pendingTimerId = null;
    }
}

/**
 * Commits the currently active inline title or building-block edit in `paneId` to disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
async function commitInlineEdit(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    if (pane.isCommittingInline) {
        return true;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null || pane.draftFile === null) {
        return false;
    }
    pane.isCommittingInline = true;
    try {
        autocomplete.close();
        if (state.inFlightSavePromise !== null) {
            await controllers.save.waitForInFlightSave();
        }
        if (pane.activeDetail === null || pane.draftFile === null) {
            return false;
        }
        if (pane.inlineTarget?.kind === "title") {
            return await controllers.save.commitTitleRename(pane.paneId);
        }
        if (!controllers.save.isStructuredDirty(pane.paneId)) {
            pane.inlineTarget = null;
            pane.draftTitle = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace(pane.paneId);
            return true;
        }
        return await controllers.save.saveStructuredEntity(
            pane.draftFile,
            "Saved changes to .nom file.",
            null,
            pane.paneId
        );
    } finally {
        pane.isCommittingInline = false;
    }
}

/**
 * Parses and appends tags entered in the inline tags editor of `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} rawTags Raw comma or space-separated tag input.
 * @param {boolean} fromBlur Whether triggered by focus loss instead of explicit submit.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function commitInlineTags(runtime, controllers, rawTags, fromBlur = false, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane.isCommittingInline) {
        return;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null) {
        return;
    }
    const addedTags = parseTagsInput(rawTags);
    if (addedTags.length === 0) {
        if (fromBlur) {
            pane.inlineTarget = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace(pane.paneId);
        } else {
            cancelInlineEdit(runtime, controllers, pane.paneId);
        }
        return;
    }
    pane.isCommittingInline = true;
    try {
        if (runtime.state.inFlightSavePromise !== null) {
            await controllers.save.waitForInFlightSave();
        }
        if (pane.activeDetail === null) {
            return;
        }
        const nextFile = cloneNomFile(pane.activeDetail.file);
        const mergedTags = getEntityTags(nextFile.entity.fields);
        const existingSet = new Set(mergedTags);
        for (const tag of addedTags) {
            if (!existingSet.has(tag)) {
                existingSet.add(tag);
                mergedTags.push(tag);
            }
        }
        setEntityTags(nextFile.entity, mergedTags);
        await controllers.save.saveStructuredEntity(
            nextFile,
            "Updated entity tags.",
            null,
            pane.paneId
        );
    } finally {
        pane.isCommittingInline = false;
    }
}

/**
 * Commits any currently open inline edit target in `pane` before switching to a new inline target.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
async function commitPriorInlineTarget(runtime, controllers, pane) {
    if (pane.inlineTarget?.kind === "title") {
        if (controllers.save.isTitleDirty(pane.paneId)) {
            return commitInlineEdit(runtime, controllers, pane.paneId);
        }
        pane.draftTitle = null;
        return true;
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        await commitInlineTags(runtime, controllers, rawTags, true, pane.paneId);
        return true;
    }
    if (pane.inlineTarget !== null && controllers.save.isStructuredDirty(pane.paneId)) {
        return commitInlineEdit(runtime, controllers, pane.paneId);
    }
    return true;
}

/**
 * Commits any currently active inline edit in `pane` before performing a quick block or tag mutation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
async function ensureInlineCommitted(runtime, controllers, pane) {
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
    }
    if (pane.inlineTarget?.kind === "title") {
        if (controllers.save.isTitleDirty(pane.paneId)) {
            return commitInlineEdit(runtime, controllers, pane.paneId);
        }
        pane.inlineTarget = null;
        pane.draftTitle = null;
        return true;
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        await commitInlineTags(runtime, controllers, rawTags, true, pane.paneId);
        return true;
    }
    if (pane.inlineTarget !== null && controllers.save.isStructuredDirty(pane.paneId)) {
        return commitInlineEdit(runtime, controllers, pane.paneId);
    }
    return true;
}

/**
 * Executes a deferred inline blur commit on `pane` when focus truly left the editor and its overlays.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
function flushPendingInlineBlur(runtime, pane) {
    const { documentObject, shell } = runtime;
    const task = pane.inlineBlurState.pendingTask;
    clearPaneBlurState(pane);
    if (task === null) {
        return;
    }
    if (
        !pane.editMode ||
        pane.rawMode ||
        pane.isCommittingInline ||
        pane.inlineTarget !== task.targetReference ||
        shell.isContextMenuOpen()
    ) {
        return;
    }
    const activeElement = documentObject.activeElement ?? null;
    if (
        activeElement !== task.sourceTarget &&
        isInsideEditorOrOverlay(runtime, activeElement, task.editorRoot)
    ) {
        return;
    }
    task.commitAction();
}

/**
 * Records pointer-down state during capture so clicks inside inline overlays do not prematurely blur.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {MouseEvent} event Capture-phase mouse down event.
 */
function handleCapturePointerDown(runtime, event) {
    runtime.pointerState.pointerDown = true;
    runtime.pointerState.pointerDownTarget = event.target ?? null;
}

/**
 * Clears capture-phase pointer state and flushes any deferred inline blur commit across panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function handleCapturePointerUp(runtime) {
    runtime.pointerState.pointerDown = false;
    runtime.pointerState.pointerDownTarget = null;
    for (const pane of [runtime.panes.left, runtime.panes.right]) {
        if (pane.inlineBlurState.pendingTask !== null) {
            schedulePendingInlineBlur(runtime, pane);
        }
    }
}

/**
 * Inserts a new building block into `paneId`'s display draft and activates inline editing on it.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} blockDirective Block directive identifier.
 * @param {number | null} insertAfterIndex Optional index after which to insert.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleDisplayAddBlock(
    runtime,
    controllers,
    blockDirective,
    insertAfterIndex = null,
    paneId
) {
    const pane = runtime.getPane(paneId);
    if (pane.activeDetail === null || !pane.editMode) {
        return;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
        if (pane.activeDetail === null) {
            return;
        }
    }
    if (
        pane.inlineTarget !== null &&
        (controllers.save.isTitleDirty(pane.paneId) ||
            controllers.save.isStructuredDirty(pane.paneId))
    ) {
        const committed = await commitInlineEdit(runtime, controllers, pane.paneId);
        if (!committed) {
            return;
        }
    }
    const originFile = cloneNomFile(pane.activeDetail.file);
    const draft = cloneNomFile(pane.activeDetail.file);
    const newBlock = createBlockForEntity(
        runtime.state.activeSchema,
        draft.entity.directive,
        blockDirective,
        draft
    );
    if (
        Number.isSafeInteger(insertAfterIndex) &&
        insertAfterIndex >= 0 &&
        insertAfterIndex < draft.entity.blocks.length
    ) {
        draft.entity.blocks.splice(insertAfterIndex + 1, 0, newBlock);
    } else {
        draft.entity.blocks.push(newBlock);
    }
    pane.draftFile = draft;
    pane.draftTitle = null;
    pane.inlineOriginFile = originFile;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.inlineTarget = { blockId: newBlock.id, focusHint: null, kind: "block" };
    controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
    controllers.explorer.scrollToBlock(newBlock.id, pane.paneId);
}

/**
 * Schedules an inline commit when focus moves outside `editorRoot`, autocomplete, and context menus.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {HTMLElement} editorRoot Active inline editor root element.
 * @param {FocusEvent} event Focus-out event.
 * @param {() => void} commitAction Commit callback to run if focus leaves.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function handleInlineFocusOut(runtime, editorRoot, event, commitAction, paneId) {
    const pane = runtime.getPane(paneId);
    const { pointerState, shell } = runtime;
    const targetReference = pane.inlineTarget;
    if (
        targetReference === null ||
        !pane.editMode ||
        pane.rawMode ||
        pane.isCommittingInline ||
        shell.isContextMenuOpen()
    ) {
        return;
    }
    const relatedTarget = event.relatedTarget ?? null;
    if (isInsideEditorOrOverlay(runtime, relatedTarget, editorRoot)) {
        return;
    }
    if (
        relatedTarget === null &&
        pointerState.pointerDown &&
        isInsideEditorOrOverlay(runtime, pointerState.pointerDownTarget, editorRoot)
    ) {
        return;
    }

    pane.inlineBlurState.pendingTask = {
        commitAction,
        editorRoot,
        sourceTarget: event.target ?? null,
        targetReference,
    };
    if (pointerState.pointerDown) {
        return;
    }
    schedulePendingInlineBlur(runtime, pane);
}

/**
 * Updates `paneId`'s working draft `NomFile` on live input from an entity view and schedules autosave.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomFile} updatedFile Updated working draft `NomFile`.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function handleInputFile(runtime, controllers, updatedFile, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane.activeDetail === null || !pane.editMode) {
        return;
    }
    pane.draftFile = updatedFile;
    controllers.save.scheduleAutoSave(pane.paneId);
}

/**
 * Replaces one Top-Level Block in `paneId` from a direct block Web Component mutation and persists it.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index.
 * @param {NomBlock} updatedBlock Updated block AST node.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleMutateBlock(runtime, controllers, blockIndex, updatedBlock, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane.activeDetail === null ||
        (pane.editMode && !(await ensureInlineCommitted(runtime, controllers, pane)))
    ) {
        return;
    }
    const nextFile = cloneNomFile(pane.activeDetail.file);
    if (blockIndex < 0 || blockIndex >= nextFile.entity.blocks.length) {
        return;
    }
    nextFile.entity.blocks[blockIndex] = updatedBlock;
    await controllers.save.saveStructuredEntity(
        nextFile,
        "Saved changes to .nom file.",
        null,
        pane.paneId
    );
}

/**
 * Commits a direct full-file AST mutation from an entity Web Component (such as entity-level metadata changes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomFile} updatedFile Updated `NomFile` AST.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleMutateFile(runtime, controllers, updatedFile, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane.activeDetail === null ||
        (pane.editMode && !(await ensureInlineCommitted(runtime, controllers, pane)))
    ) {
        return;
    }
    await controllers.save.saveStructuredEntity(
        updatedFile,
        "Saved changes to .nom file.",
        null,
        pane.paneId
    );
}

/**
 * Duplicates a building block in place in `paneId` and persists the updated entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index to duplicate.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleQuickDuplicateBlock(runtime, controllers, blockIndex, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane.activeDetail === null ||
        !pane.editMode ||
        !(await ensureInlineCommitted(runtime, controllers, pane))
    ) {
        return;
    }
    const duplicated = duplicateBlock(pane.activeDetail.file, blockIndex);
    if (duplicated === null) {
        return;
    }
    const nextFile = cloneNomFile(pane.activeDetail.file);
    nextFile.entity.blocks = duplicated.blocks;
    pane.highlightedBlockId = null;
    await controllers.save.saveStructuredEntity(
        nextFile,
        `Duplicated block as :${duplicated.insertedBlockId}.`,
        null,
        pane.paneId
    );
}

/**
 * Reorders a building block by `delta` in `paneId` and restores inline editing when the moved block was active.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based source block index.
 * @param {number} delta Signed index offset.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleQuickMoveBlock(runtime, controllers, blockIndex, delta, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane.activeDetail === null || !pane.editMode) {
        return;
    }
    const activeEditingBlockId =
        pane.inlineTarget?.kind === "block" ? pane.inlineTarget.blockId : null;
    if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
        return;
    }
    const moved = moveBlock(pane.activeDetail.file.entity.blocks, blockIndex, delta);
    if (moved === null) {
        return;
    }
    const nextFile = cloneNomFile(pane.activeDetail.file);
    nextFile.entity.blocks = moved.blocks;
    const movedBlockId = nextFile.entity.blocks[moved.movedIndex].id;
    pane.highlightedBlockId = null;
    const saved = await controllers.save.saveStructuredEntity(
        nextFile,
        "Reordered building blocks.",
        null,
        pane.paneId
    );
    if (saved && activeEditingBlockId === movedBlockId && pane.activeDetail !== null) {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
        pane.inlineOriginFile = cloneNomFile(pane.activeDetail.file);
        pane.inlineAutoSaved = false;
        pane.inlineTarget = { blockId: movedBlockId, focusHint: null, kind: "block" };
        controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
    }
}

/**
 * Removes a building block (or cancels an unsaved newly added block) in `paneId` with undo support.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index to remove.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleQuickRemoveBlock(runtime, controllers, blockIndex, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane.activeDetail === null || !pane.editMode) {
        return;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
        if (pane.activeDetail === null) {
            return;
        }
    }
    const editingBlockId =
        pane.inlineTarget?.kind === "block" ? pane.inlineTarget.blockId : null;
    const savedBlockAtIndex = pane.activeDetail.file.entity.blocks[blockIndex] ?? null;

    if (editingBlockId !== null && savedBlockAtIndex?.id !== editingBlockId) {
        const isUnsavedDraftBlock =
            pane.draftFile?.entity.blocks?.[blockIndex]?.id === editingBlockId;
        if (isUnsavedDraftBlock) {
            cancelInlineEdit(runtime, controllers, pane.paneId);
            return;
        }
    }

    if (
        editingBlockId !== savedBlockAtIndex?.id &&
        !(await ensureInlineCommitted(runtime, controllers, pane))
    ) {
        return;
    }
    const previousSnapshot = cloneNomFile(pane.activeDetail.file);
    const nextFile = cloneNomFile(pane.activeDetail.file);
    const removed = nextFile.entity.blocks.splice(blockIndex, 1)[0];
    if (!removed) {
        return;
    }
    if (pane.highlightedBlockId === removed.id) {
        pane.highlightedBlockId = null;
    }
    await controllers.save.saveStructuredEntity(
        nextFile,
        `Removed block :${removed.id}.`,
        previousSnapshot,
        pane.paneId
    );
}

/**
 * Removes one tag from `paneId`'s active entity and persists the change.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} tagToRemove Tag identifier without leading `#`.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleQuickRemoveTag(runtime, controllers, tagToRemove, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane.activeDetail === null ||
        !pane.editMode ||
        !(await ensureInlineCommitted(runtime, controllers, pane))
    ) {
        return;
    }
    const nextFile = cloneNomFile(pane.activeDetail.file);
    const remainingTags = getEntityTags(nextFile.entity.fields).filter(
        (tag) => tag !== tagToRemove
    );
    setEntityTags(nextFile.entity, remainingTags);
    await controllers.save.saveStructuredEntity(
        nextFile,
        `Removed tag #${tagToRemove}.`,
        null,
        pane.paneId
    );
}

/**
 * Returns true when `candidateNode` sits inside the active inline editor, autocomplete popover, or context menu.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {EventTarget | Node | null | undefined} candidateNode Node receiving focus or pointer input.
 * @param {HTMLElement} editorRoot Active inline editor container.
 * @returns {boolean}
 */
function isInsideEditorOrOverlay(runtime, candidateNode, editorRoot) {
    if (candidateNode === null || candidateNode === undefined) {
        return false;
    }
    const node = /** @type {Node} */ (candidateNode);
    return (
        editorRoot.contains(node) ||
        runtime.autocomplete.containsNode(node) ||
        runtime.shell.isNodeInContextMenu(node)
    );
}

/**
 * Returns true when leaving the current inline edit target in `pane` requires an asynchronous commit.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {boolean}
 */
function needsAsyncCommitForPriorTarget(controllers, pane) {
    if (pane.inlineTarget === null) {
        return false;
    }
    if (pane.inlineTarget.kind === "title") {
        if (controllers.save.isTitleDirty(pane.paneId)) {
            return true;
        }
        pane.draftTitle = null;
        return false;
    }
    if (pane.inlineTarget.kind === "tags") {
        return true;
    }
    return controllers.save.isStructuredDirty(pane.paneId);
}

/**
 * Reverts an already-autosaved inline edit in `pane` back to `originFile` on disk.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {NomFile} originFile File AST snapshot taken when inline editing started.
 * @returns {Promise<void>}
 */
async function revertInlineEditToOrigin(controllers, pane, originFile) {
    await controllers.save.waitForInFlightSave();
    if (pane.activeDetail === null || pane.activeDetail.file.entity.id !== originFile.entity.id) {
        return;
    }
    if (nomFilesEqual(originFile, pane.activeDetail.file)) {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        controllers.save.setNotice("Canceled inline edit.", "info");
        return;
    }
    await controllers.save.saveStructuredEntity(
        originFile,
        "Canceled inline edit.",
        null,
        pane.paneId
    );
}

/**
 * Schedules a zero-delay timer to flush the pending inline blur task on `pane` after focus settles.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
function schedulePendingInlineBlur(runtime, pane) {
    if (pane.inlineBlurState.pendingTask === null) {
        return;
    }
    if (pane.inlineBlurState.pendingTimerId !== null) {
        clearTimeout(pane.inlineBlurState.pendingTimerId);
    }
    pane.inlineBlurState.pendingTimerId = setTimeout(() => {
        pane.inlineBlurState.pendingTimerId = null;
        flushPendingInlineBlur(runtime, pane);
    }, 0);
}

/**
 * Commits any prior inline target in `paneId` and opens inline editing on `nextTarget`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBaseInlineTarget} nextTarget Inline target descriptor (`title`, `tags`, or `block`).
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function startInlineEdit(runtime, controllers, nextTarget, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane.activeDetail === null || !pane.editMode) {
        return;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
        if (pane.activeDetail === null) {
            return;
        }
    }
    if (
        needsAsyncCommitForPriorTarget(controllers, pane) &&
        !(await commitPriorInlineTarget(runtime, controllers, pane))
    ) {
        return;
    }
    pane.draftFile = cloneNomFile(pane.activeDetail.file);
    pane.draftTitle =
        nextTarget?.kind === "title"
            ? controllers.save.getActiveEntityTitle(pane.paneId)
            : null;
    pane.inlineOriginFile = cloneNomFile(pane.activeDetail.file);
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.inlineTarget = nextTarget;
    controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
}
