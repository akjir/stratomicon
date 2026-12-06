// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane inline display-mode editing lifecycle, blur coordination, and quick block/tag actions for `app-base`.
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
        handleDisplayAddBlock: (blockType, insertAfterIndex = null, paneId) =>
            handleDisplayAddBlock(runtime, controllers, blockType, insertAfterIndex, paneId),
        handleInlineFocusOut: (editorRoot, event, commitAction, paneId) =>
            handleInlineFocusOut(runtime, editorRoot, event, commitAction, paneId),
        handleQuickDuplicateBlock: (blockIndex, paneId) =>
            handleQuickDuplicateBlock(runtime, controllers, blockIndex, paneId),
        handleQuickMoveBlock: (blockIndex, delta, paneId) =>
            handleQuickMoveBlock(runtime, controllers, blockIndex, delta, paneId),
        handleQuickRemoveBlock: (blockIndex, paneId) =>
            handleQuickRemoveBlock(runtime, controllers, blockIndex, paneId),
        handleQuickRemoveTag: (tagToRemove, paneId) =>
            handleQuickRemoveTag(runtime, controllers, tagToRemove, paneId),
        handleToggleChecklist: (blockIndex, itemIndex, paneId) =>
            handleToggleChecklist(runtime, controllers, blockIndex, itemIndex, paneId),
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
    const originDocument = pane.inlineOriginDocument;
    const needsDiskRevert =
        !wasTitleEdit &&
        (pane.inlineAutoSaved || state.inFlightSavePromise !== null) &&
        originDocument !== null;
    pane.inlineTarget = null;
    pane.draftTitle = null;
    pane.inlineOriginDocument = null;
    pane.inlineAutoSaved = false;

    if (needsDiskRevert) {
        pane.draftDocument = cloneDocument(originDocument);
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        void revertInlineEditToOrigin(runtime, controllers, pane, originDocument);
        return;
    }
    pane.draftDocument = cloneDocument(pane.activeDetail.document);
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
    if (pane.activeDetail === null || pane.draftDocument === null) {
        return false;
    }
    pane.isCommittingInline = true;
    try {
        autocomplete.close();
        if (state.inFlightSavePromise !== null) {
            await controllers.save.waitForInFlightSave();
        }
        if (pane.activeDetail === null || pane.draftDocument === null) {
            return false;
        }
        if (pane.inlineTarget?.kind === "title") {
            return await controllers.save.commitTitleRename(pane.paneId);
        }
        if (!controllers.save.isStructuredDirty(pane.paneId)) {
            pane.inlineTarget = null;
            pane.draftTitle = null;
            pane.inlineOriginDocument = null;
            pane.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace(pane.paneId);
            return true;
        }
        return await controllers.save.saveStructuredDocument(
            pane.draftDocument,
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
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null) {
        return;
    }
    const addedTags = parseTagsInput(rawTags);
    if (addedTags.length === 0) {
        if (fromBlur) {
            pane.inlineTarget = null;
            pane.inlineOriginDocument = null;
            pane.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace(pane.paneId);
        } else {
            cancelInlineEdit(runtime, controllers, pane.paneId);
        }
        return;
    }
    const nextDocument = cloneDocument(pane.activeDetail.document);
    const existingSet = new Set(nextDocument.tags);
    for (const tag of addedTags) {
        if (!existingSet.has(tag)) {
            existingSet.add(tag);
            nextDocument.tags.push(tag);
        }
    }
    await controllers.save.saveStructuredDocument(
        nextDocument,
        "Updated document tags.",
        null,
        pane.paneId
    );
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
            pane.viewport?.displayTagsSlot?.querySelector?.(".inline-tag-input")?.value ?? "";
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
            pane.viewport?.displayTagsSlot?.querySelector?.(".inline-tag-input")?.value ?? "";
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
 * @param {string} blockType Block type identifier.
 * @param {number | null} insertAfterIndex Optional index after which to insert.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleDisplayAddBlock(
    runtime,
    controllers,
    blockType,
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
    const originDocument = cloneDocument(pane.activeDetail.document);
    const draft = cloneDocument(pane.activeDetail.document);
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
    pane.draftDocument = draft;
    pane.draftTitle = null;
    pane.inlineOriginDocument = originDocument;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.inlineTarget = { blockId: nextBlockId, focusHint: null, kind: "block" };
    controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
    controllers.explorer.scrollToBlock(nextBlockId, pane.paneId);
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
 * Duplicates a building block in place in `paneId` and persists the updated document.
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
    const duplicated = duplicateBlock(pane.activeDetail.document.blocks, blockIndex);
    if (duplicated === null) {
        return;
    }
    const nextDocument = cloneDocument(pane.activeDetail.document);
    nextDocument.blocks = duplicated.blocks;
    pane.highlightedBlockId = null;
    await controllers.save.saveStructuredDocument(
        nextDocument,
        `Duplicated block as #${duplicated.insertedBlockId}.`,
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
    const moved = moveBlock(pane.activeDetail.document.blocks, blockIndex, delta);
    if (moved === null) {
        return;
    }
    const nextDocument = cloneDocument(pane.activeDetail.document);
    nextDocument.blocks = moved.blocks;
    const movedBlockId = nextDocument.blocks[moved.movedIndex].id;
    pane.highlightedBlockId = null;
    const saved = await controllers.save.saveStructuredDocument(
        nextDocument,
        "Reordered building blocks.",
        null,
        pane.paneId
    );
    if (saved && activeEditingBlockId === movedBlockId && pane.activeDetail !== null) {
        pane.draftDocument = cloneDocument(pane.activeDetail.document);
        pane.inlineOriginDocument = cloneDocument(pane.activeDetail.document);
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
    const savedBlockAtIndex = pane.activeDetail.document.blocks[blockIndex] ?? null;

    if (editingBlockId !== null && savedBlockAtIndex?.id !== editingBlockId) {
        const isUnsavedDraftBlock =
            pane.draftDocument?.blocks?.[blockIndex]?.id === editingBlockId;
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
    const previousSnapshot = cloneDocument(pane.activeDetail.document);
    const nextDocument = cloneDocument(pane.activeDetail.document);
    const removed = nextDocument.blocks.splice(blockIndex, 1)[0];
    if (!removed) {
        return;
    }
    if (pane.highlightedBlockId === removed.id) {
        pane.highlightedBlockId = null;
    }
    await controllers.save.saveStructuredDocument(
        nextDocument,
        `Removed block #${removed.id}.`,
        previousSnapshot,
        pane.paneId
    );
}

/**
 * Removes one tag from `paneId`'s active document and persists the change.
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
    const nextDocument = cloneDocument(pane.activeDetail.document);
    nextDocument.tags = nextDocument.tags.filter((tag) => tag !== tagToRemove);
    await controllers.save.saveStructuredDocument(
        nextDocument,
        `Removed tag #${tagToRemove}.`,
        null,
        pane.paneId
    );
}

/**
 * Toggles one checklist item's completion flag in `paneId` and persists the document.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index.
 * @param {number} itemIndex Zero-based checklist item index.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleToggleChecklist(runtime, controllers, blockIndex, itemIndex, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane.activeDetail === null ||
        (pane.editMode && !(await ensureInlineCommitted(runtime, controllers, pane)))
    ) {
        return;
    }
    const clone = cloneDocument(pane.activeDetail.document);
    const block = clone.blocks[blockIndex];
    if (!block || block.type !== "checklist" || !block.items[itemIndex]) {
        return;
    }
    block.items[itemIndex].done = !block.items[itemIndex].done;
    await controllers.save.saveStructuredDocument(clone, "Checklist updated.", null, pane.paneId);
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
 * Reverts an already-autosaved inline edit in `pane` back to `originDocument` on disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {NomDocument} originDocument Document snapshot taken when inline editing started.
 * @returns {Promise<void>}
 */
async function revertInlineEditToOrigin(runtime, controllers, pane, originDocument) {
    await controllers.save.waitForInFlightSave();
    if (pane.activeDetail === null || pane.activeDetail.document.id !== originDocument.id) {
        return;
    }
    if (documentsEqual(originDocument, pane.activeDetail.document)) {
        pane.draftDocument = cloneDocument(pane.activeDetail.document);
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        controllers.save.setNotice("Canceled inline edit.", "info");
        return;
    }
    await controllers.save.saveStructuredDocument(
        originDocument,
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
    pane.draftDocument = cloneDocument(pane.activeDetail.document);
    pane.draftTitle =
        nextTarget?.kind === "title"
            ? controllers.save.getActiveDocumentTitle(pane.paneId)
            : null;
    pane.inlineOriginDocument = cloneDocument(pane.activeDetail.document);
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.inlineTarget = nextTarget;
    controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
}
