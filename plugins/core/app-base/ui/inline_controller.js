// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Inline display-mode editing lifecycle, blur coordination, and quick block/tag actions for `app-base`.
 */

import {
    allocateNextBlockId,
    cloneDocument,
    createDefaultBlock,
    documentsEqual,
    duplicateBlock,
    moveBlock,
    parseTagsInput,
} from "./editor_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseInlineController} AppBaseInlineController
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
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
        cancelInlineEdit: () => cancelInlineEdit(runtime, controllers),
        clearPendingInlineBlur: () => clearPendingInlineBlur(runtime),
        commitInlineEdit: () => commitInlineEdit(runtime, controllers),
        commitInlineTags: (rawTags, fromBlur = false) =>
            commitInlineTags(runtime, controllers, rawTags, fromBlur),
        handleCapturePointerDown: (event) => handleCapturePointerDown(runtime, event),
        handleCapturePointerUp: () => handleCapturePointerUp(runtime),
        handleDisplayAddBlock: (blockType, insertAfterIndex = null) =>
            handleDisplayAddBlock(runtime, controllers, blockType, insertAfterIndex),
        handleInlineFocusOut: (editorRoot, event, commitAction) =>
            handleInlineFocusOut(runtime, editorRoot, event, commitAction),
        handleQuickDuplicateBlock: (blockIndex) =>
            handleQuickDuplicateBlock(runtime, controllers, blockIndex),
        handleQuickMoveBlock: (blockIndex, delta) =>
            handleQuickMoveBlock(runtime, controllers, blockIndex, delta),
        handleQuickRemoveBlock: (blockIndex) =>
            handleQuickRemoveBlock(runtime, controllers, blockIndex),
        handleQuickRemoveTag: (tagToRemove) =>
            handleQuickRemoveTag(runtime, controllers, tagToRemove),
        handleToggleChecklist: (blockIndex, itemIndex) =>
            handleToggleChecklist(runtime, controllers, blockIndex, itemIndex),
        startInlineEdit: (nextTarget) => startInlineEdit(runtime, controllers, nextTarget),
    };
}

/**
 * Cancels the active inline edit and reverts disk state when autosave already persisted draft edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function cancelInlineEdit(runtime, controllers) {
    const { autocomplete, state } = runtime;
    controllers.save.clearAutoSaveTimer();
    clearPendingInlineBlur(runtime);
    if (state.activeDetail === null) {
        return;
    }
    autocomplete.close();
    const wasTitleEdit = state.inlineTarget?.kind === "title";
    const originDocument = state.inlineOriginDocument;
    const needsDiskRevert =
        !wasTitleEdit &&
        (state.inlineAutoSaved || state.inFlightSavePromise !== null) &&
        originDocument !== null;
    state.inlineTarget = null;
    state.draftTitle = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;

    if (needsDiskRevert) {
        state.draftDocument = cloneDocument(originDocument);
        controllers.renderer.renderActiveWorkspace();
        void revertInlineEditToOrigin(runtime, controllers, originDocument);
        return;
    }
    state.draftDocument = cloneDocument(state.activeDetail.document);
    controllers.renderer.renderActiveWorkspace();
    controllers.save.setNotice("Canceled inline edit.", "info");
}

/**
 * Clears any pending deferred inline blur commit task and timer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function clearPendingInlineBlur(runtime) {
    const { inlineBlurState } = runtime;
    inlineBlurState.pendingTask = null;
    if (inlineBlurState.pendingTimerId !== null) {
        clearTimeout(inlineBlurState.pendingTimerId);
        inlineBlurState.pendingTimerId = null;
    }
}

/**
 * Commits the currently active inline title or building-block edit to disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function commitInlineEdit(runtime, controllers) {
    const { autocomplete, state } = runtime;
    if (state.isCommittingInline) {
        return true;
    }
    controllers.save.clearAutoSaveTimer();
    clearPendingInlineBlur(runtime);
    if (state.activeDetail === null || state.draftDocument === null) {
        return false;
    }
    state.isCommittingInline = true;
    try {
        autocomplete.close();
        if (state.inFlightSavePromise !== null) {
            await controllers.save.waitForInFlightSave();
        }
        if (state.activeDetail === null || state.draftDocument === null) {
            return false;
        }
        if (state.inlineTarget?.kind === "title") {
            return await controllers.save.commitTitleRename();
        }
        if (!controllers.save.isStructuredDirty()) {
            state.inlineTarget = null;
            state.draftTitle = null;
            state.inlineOriginDocument = null;
            state.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace();
            return true;
        }
        return await controllers.save.saveStructuredDocument(
            state.draftDocument,
            "Saved changes to .nom file."
        );
    } finally {
        state.isCommittingInline = false;
    }
}

/**
 * Parses and appends tags entered in the inline tags editor.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} rawTags Raw comma or space-separated tag input.
 * @param {boolean} fromBlur Whether triggered by focus loss instead of explicit submit.
 * @returns {Promise<void>}
 */
async function commitInlineTags(runtime, controllers, rawTags, fromBlur = false) {
    const { state } = runtime;
    controllers.save.clearAutoSaveTimer();
    clearPendingInlineBlur(runtime);
    if (state.activeDetail === null) {
        return;
    }
    const addedTags = parseTagsInput(rawTags);
    if (addedTags.length === 0) {
        if (fromBlur) {
            state.inlineTarget = null;
            state.inlineOriginDocument = null;
            state.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace();
        } else {
            cancelInlineEdit(runtime, controllers);
        }
        return;
    }
    const nextDocument = cloneDocument(state.activeDetail.document);
    const existingSet = new Set(nextDocument.tags);
    for (const tag of addedTags) {
        if (!existingSet.has(tag)) {
            existingSet.add(tag);
            nextDocument.tags.push(tag);
        }
    }
    await controllers.save.saveStructuredDocument(nextDocument, "Updated document tags.");
}

/**
 * Commits any currently open inline edit target before switching to a new inline target.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function commitPriorInlineTarget(runtime, controllers) {
    const { elements, state } = runtime;
    if (state.inlineTarget?.kind === "title") {
        if (controllers.save.isTitleDirty()) {
            return commitInlineEdit(runtime, controllers);
        }
        state.draftTitle = null;
        return true;
    }
    if (state.inlineTarget?.kind === "tags") {
        const rawTags =
            elements.viewport?.displayTagsSlot?.querySelector?.(".inline-tag-input")?.value ?? "";
        await commitInlineTags(runtime, controllers, rawTags, true);
        return true;
    }
    if (state.inlineTarget !== null && controllers.save.isStructuredDirty()) {
        return commitInlineEdit(runtime, controllers);
    }
    return true;
}

/**
 * Commits any currently active inline edit before performing a quick block or tag mutation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function ensureInlineCommitted(runtime, controllers) {
    const { elements, state } = runtime;
    controllers.save.clearAutoSaveTimer();
    clearPendingInlineBlur(runtime);
    if (state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
    }
    if (state.inlineTarget?.kind === "title") {
        if (controllers.save.isTitleDirty()) {
            return commitInlineEdit(runtime, controllers);
        }
        state.inlineTarget = null;
        state.draftTitle = null;
        return true;
    }
    if (state.inlineTarget?.kind === "tags") {
        const rawTags =
            elements.viewport?.displayTagsSlot?.querySelector?.(".inline-tag-input")?.value ?? "";
        await commitInlineTags(runtime, controllers, rawTags, true);
        return true;
    }
    if (state.inlineTarget !== null && controllers.save.isStructuredDirty()) {
        return commitInlineEdit(runtime, controllers);
    }
    return true;
}

/**
 * Executes a deferred inline blur commit when focus truly left the editor and its overlays.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function flushPendingInlineBlur(runtime) {
    const { documentObject, inlineBlurState, shell, state } = runtime;
    const task = inlineBlurState.pendingTask;
    clearPendingInlineBlur(runtime);
    if (task === null) {
        return;
    }
    if (
        !state.editMode ||
        state.rawMode ||
        state.isCommittingInline ||
        state.inlineTarget !== task.targetReference ||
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
    runtime.inlineBlurState.pointerDown = true;
    runtime.inlineBlurState.pointerDownTarget = event.target ?? null;
}

/**
 * Clears capture-phase pointer state and flushes any deferred inline blur commit.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function handleCapturePointerUp(runtime) {
    runtime.inlineBlurState.pointerDown = false;
    runtime.inlineBlurState.pointerDownTarget = null;
    if (runtime.inlineBlurState.pendingTask !== null) {
        schedulePendingInlineBlur(runtime);
    }
}

/**
 * Inserts a new building block into the display draft and activates inline editing on it.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} blockType Block type identifier.
 * @param {number | null} insertAfterIndex Optional index after which to insert.
 * @returns {Promise<void>}
 */
async function handleDisplayAddBlock(runtime, controllers, blockType, insertAfterIndex = null) {
    const { state } = runtime;
    if (state.activeDetail === null || !state.editMode) {
        return;
    }
    controllers.save.clearAutoSaveTimer();
    if (state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
        if (state.activeDetail === null) {
            return;
        }
    }
    if (
        state.inlineTarget !== null &&
        (controllers.save.isTitleDirty() || controllers.save.isStructuredDirty())
    ) {
        const committed = await commitInlineEdit(runtime, controllers);
        if (!committed) {
            return;
        }
    }
    const originDocument = cloneDocument(state.activeDetail.document);
    const draft = cloneDocument(state.activeDetail.document);
    const nextBlockId = allocateNextBlockId(draft.blocks);
    const newBlock = createDefaultBlock(blockType, nextBlockId);
    if (
        Number.isSafeInteger(insertAfterIndex) &&
        insertAfterIndex >= 0 &&
        insertAfterIndex < draft.blocks.length
    ) {
        draft.blocks.splice(insertAfterIndex + 1, 0, newBlock);
    } else {
        draft.blocks.push(newBlock);
    }
    state.draftDocument = draft;
    state.draftTitle = null;
    state.inlineOriginDocument = originDocument;
    state.inlineAutoSaved = false;
    state.highlightedBlockId = null;
    state.inlineTarget = { blockId: nextBlockId, focusHint: null, kind: "block" };
    controllers.renderer.renderActiveWorkspace({ focusInlineTarget: true });
    controllers.explorer.scrollToBlock(nextBlockId);
}

/**
 * Schedules an inline commit when focus moves outside `editorRoot`, autocomplete, and context menus.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {HTMLElement} editorRoot Active inline editor root element.
 * @param {FocusEvent} event Focus-out event.
 * @param {() => void} commitAction Commit callback to run if focus leaves.
 */
function handleInlineFocusOut(runtime, editorRoot, event, commitAction) {
    const { inlineBlurState, shell, state } = runtime;
    const targetReference = state.inlineTarget;
    if (
        targetReference === null ||
        !state.editMode ||
        state.rawMode ||
        state.isCommittingInline ||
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
        inlineBlurState.pointerDown &&
        isInsideEditorOrOverlay(runtime, inlineBlurState.pointerDownTarget, editorRoot)
    ) {
        return;
    }

    inlineBlurState.pendingTask = {
        commitAction,
        editorRoot,
        sourceTarget: event.target ?? null,
        targetReference,
    };
    if (inlineBlurState.pointerDown) {
        return;
    }
    schedulePendingInlineBlur(runtime);
}

/**
 * Duplicates a building block in place and persists the updated document.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index to duplicate.
 * @returns {Promise<void>}
 */
async function handleQuickDuplicateBlock(runtime, controllers, blockIndex) {
    const { state } = runtime;
    if (
        state.activeDetail === null ||
        !state.editMode ||
        !(await ensureInlineCommitted(runtime, controllers))
    ) {
        return;
    }
    const duplicated = duplicateBlock(state.activeDetail.document.blocks, blockIndex);
    if (duplicated === null) {
        return;
    }
    const nextDocument = cloneDocument(state.activeDetail.document);
    nextDocument.blocks = duplicated.blocks;
    state.highlightedBlockId = null;
    await controllers.save.saveStructuredDocument(
        nextDocument,
        `Duplicated block as #${duplicated.insertedBlockId}.`
    );
}

/**
 * Reorders a building block by `delta` and restores inline editing when the moved block was active.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based source block index.
 * @param {number} delta Signed index offset.
 * @returns {Promise<void>}
 */
async function handleQuickMoveBlock(runtime, controllers, blockIndex, delta) {
    const { state } = runtime;
    if (state.activeDetail === null || !state.editMode) {
        return;
    }
    const activeEditingBlockId =
        state.inlineTarget?.kind === "block" ? state.inlineTarget.blockId : null;
    if (!(await ensureInlineCommitted(runtime, controllers))) {
        return;
    }
    const moved = moveBlock(state.activeDetail.document.blocks, blockIndex, delta);
    if (moved === null) {
        return;
    }
    const nextDocument = cloneDocument(state.activeDetail.document);
    nextDocument.blocks = moved.blocks;
    const movedBlockId = nextDocument.blocks[moved.movedIndex].id;
    state.highlightedBlockId = null;
    const saved = await controllers.save.saveStructuredDocument(
        nextDocument,
        "Reordered building blocks."
    );
    if (saved && activeEditingBlockId === movedBlockId) {
        state.draftDocument = cloneDocument(state.activeDetail.document);
        state.inlineOriginDocument = cloneDocument(state.activeDetail.document);
        state.inlineAutoSaved = false;
        state.inlineTarget = { blockId: movedBlockId, focusHint: null, kind: "block" };
        controllers.renderer.renderActiveWorkspace({ focusInlineTarget: true });
    }
}

/**
 * Removes a building block (or cancels an unsaved newly added block) with undo support.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index to remove.
 * @returns {Promise<void>}
 */
async function handleQuickRemoveBlock(runtime, controllers, blockIndex) {
    const { state } = runtime;
    if (state.activeDetail === null || !state.editMode) {
        return;
    }
    controllers.save.clearAutoSaveTimer();
    clearPendingInlineBlur(runtime);
    if (state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
        if (state.activeDetail === null) {
            return;
        }
    }
    const editingBlockId =
        state.inlineTarget?.kind === "block" ? state.inlineTarget.blockId : null;
    const savedBlockAtIndex = state.activeDetail.document.blocks[blockIndex] ?? null;

    if (editingBlockId !== null && savedBlockAtIndex?.id !== editingBlockId) {
        const isUnsavedDraftBlock =
            state.draftDocument?.blocks?.[blockIndex]?.id === editingBlockId;
        if (isUnsavedDraftBlock) {
            cancelInlineEdit(runtime, controllers);
            return;
        }
    }

    if (
        editingBlockId !== savedBlockAtIndex?.id &&
        !(await ensureInlineCommitted(runtime, controllers))
    ) {
        return;
    }
    const previousSnapshot = cloneDocument(state.activeDetail.document);
    const nextDocument = cloneDocument(state.activeDetail.document);
    const removed = nextDocument.blocks.splice(blockIndex, 1)[0];
    if (!removed) {
        return;
    }
    if (state.highlightedBlockId === removed.id) {
        state.highlightedBlockId = null;
    }
    await controllers.save.saveStructuredDocument(
        nextDocument,
        `Removed block #${removed.id}.`,
        previousSnapshot
    );
}

/**
 * Removes one tag from the active document and persists the change.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} tagToRemove Tag identifier without leading `#`.
 * @returns {Promise<void>}
 */
async function handleQuickRemoveTag(runtime, controllers, tagToRemove) {
    const { state } = runtime;
    if (
        state.activeDetail === null ||
        !state.editMode ||
        !(await ensureInlineCommitted(runtime, controllers))
    ) {
        return;
    }
    const nextDocument = cloneDocument(state.activeDetail.document);
    nextDocument.tags = nextDocument.tags.filter((tag) => tag !== tagToRemove);
    await controllers.save.saveStructuredDocument(nextDocument, `Removed tag #${tagToRemove}.`);
}

/**
 * Toggles one checklist item's completion flag and persists the document.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index.
 * @param {number} itemIndex Zero-based checklist item index.
 * @returns {Promise<void>}
 */
async function handleToggleChecklist(runtime, controllers, blockIndex, itemIndex) {
    const { state } = runtime;
    if (
        state.activeDetail === null ||
        (state.editMode && !(await ensureInlineCommitted(runtime, controllers)))
    ) {
        return;
    }
    const clone = cloneDocument(state.activeDetail.document);
    const block = clone.blocks[blockIndex];
    if (!block || block.type !== "checklist" || !block.items[itemIndex]) {
        return;
    }
    block.items[itemIndex].done = !block.items[itemIndex].done;
    await controllers.save.saveStructuredDocument(clone, "Checklist updated.");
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
 * Returns true when leaving the current inline edit target requires an asynchronous commit before switching.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {boolean}
 */
function needsAsyncCommitForPriorTarget(runtime, controllers) {
    const { state } = runtime;
    if (state.inlineTarget === null) {
        return false;
    }
    if (state.inlineTarget.kind === "title") {
        if (controllers.save.isTitleDirty()) {
            return true;
        }
        state.draftTitle = null;
        return false;
    }
    if (state.inlineTarget.kind === "tags") {
        return true;
    }
    return controllers.save.isStructuredDirty();
}

/**
 * Reverts an already-autosaved inline edit back to `originDocument` on disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomDocument} originDocument Document snapshot taken when inline editing started.
 * @returns {Promise<void>}
 */
async function revertInlineEditToOrigin(runtime, controllers, originDocument) {
    const { state } = runtime;
    await controllers.save.waitForInFlightSave();
    if (state.activeDetail === null || state.activeDetail.document.id !== originDocument.id) {
        return;
    }
    if (documentsEqual(originDocument, state.activeDetail.document)) {
        state.draftDocument = cloneDocument(state.activeDetail.document);
        controllers.renderer.renderActiveWorkspace();
        controllers.save.setNotice("Canceled inline edit.", "info");
        return;
    }
    await controllers.save.saveStructuredDocument(originDocument, "Canceled inline edit.");
}

/**
 * Schedules a zero-delay timer to flush the pending inline blur task after focus settles.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function schedulePendingInlineBlur(runtime) {
    const { inlineBlurState } = runtime;
    if (inlineBlurState.pendingTask === null) {
        return;
    }
    if (inlineBlurState.pendingTimerId !== null) {
        clearTimeout(inlineBlurState.pendingTimerId);
    }
    inlineBlurState.pendingTimerId = setTimeout(() => {
        inlineBlurState.pendingTimerId = null;
        flushPendingInlineBlur(runtime);
    }, 0);
}

/**
 * Commits any prior inline target and opens inline editing on `nextTarget`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBaseInlineTarget} nextTarget Inline target descriptor (`title`, `tags`, or `block`).
 * @returns {Promise<void>}
 */
async function startInlineEdit(runtime, controllers, nextTarget) {
    const { state } = runtime;
    if (state.activeDetail === null || !state.editMode) {
        return;
    }
    controllers.save.clearAutoSaveTimer();
    clearPendingInlineBlur(runtime);
    if (state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
        if (state.activeDetail === null) {
            return;
        }
    }
    if (
        needsAsyncCommitForPriorTarget(runtime, controllers) &&
        !(await commitPriorInlineTarget(runtime, controllers))
    ) {
        return;
    }
    state.draftDocument = cloneDocument(state.activeDetail.document);
    state.draftTitle =
        nextTarget?.kind === "title" ? controllers.save.getActiveDocumentTitle() : null;
    state.inlineOriginDocument = cloneDocument(state.activeDetail.document);
    state.inlineAutoSaved = false;
    state.highlightedBlockId = null;
    state.inlineTarget = nextTarget;
    controllers.renderer.renderActiveWorkspace({ focusInlineTarget: true });
}
