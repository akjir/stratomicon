// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Structured building-block and tag mutation actions (`add`, `duplicate`, `move`, `remove`, direct
 * block/file commits) with post-await entity and vault-generation guards for `app-base`.
 */

import { DOCUMENT_EVENTS } from "./document_state_machine.js";
import {
    cloneNomFile,
    createBlockForEntity,
    duplicateBlock,
    moveBlock,
} from "./editor_model.js";
import {
    cancelInlineEdit,
    clearPendingInlineBlur,
    ensureInlineCommitted,
    isPaneEntityStillActive,
} from "./inline_edit_session.js";
import {
    findBlockRule,
    formatDirectiveLabel,
    getEntityAliases,
    getEntityTags,
    setEntityAliases,
    setEntityTags,
} from "./nom_ast_helpers.js";
import {
    isValidNomBlockChildren,
    sanitizeIncomingEntityFile,
} from "./nom_draft_validation.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Inserts a new building block into `paneId`'s display draft after committing any active inline edit
 * (including unsaved inline tags) and activates inline editing on the new block.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} blockDirective Block directive identifier.
 * @param {number | null} insertAfterIndex Optional index after which to insert.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleDisplayAddBlock(
    runtime,
    controllers,
    blockDirective,
    insertAfterIndex = null,
    paneId
) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
        return;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        return;
    }
    const originFile = cloneNomFile(pane.activeDetail.file);
    const draft = cloneNomFile(pane.activeDetail.file);
    const blockRule = findBlockRule(
        runtime.state.activeSchema,
        draft.entity.directive,
        blockDirective
    );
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
    if (isZeroFieldClosedBlockRule(blockRule)) {
        pane.highlightedBlockId = null;
        const label = formatDirectiveLabel(blockDirective).toLowerCase();
        const saved = await controllers.save.saveStructuredEntity(
            draft,
            `Added ${label} block.`,
            originFile,
            pane.paneId
        );
        if (saved && isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
            controllers.explorer.scrollToBlock(newBlock.id, pane.paneId);
        }
        return;
    }
    pane.draftFile = draft;
    pane.document?.transition({
        draftFile: draft,
        sourceViewId: pane.viewId,
        type: DOCUMENT_EVENTS.LOCAL_EDIT,
        vaultGeneration: runtime.state.vaultGeneration,
    });
    pane.draftTitle = null;
    pane.inlineOriginFile = originFile;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.inlineTarget = { blockId: newBlock.id, focusHint: null, kind: "block" };
    controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
    controllers.explorer.scrollToBlock(newBlock.id, pane.paneId);
}

/**
 * Replaces one Top-Level Block in `paneId` from a direct block Web Component mutation and persists it.
 * Enforces strict block ownership via `expectedBlockId` (or `blockIndex`) and preserves the owned
 * block's stable `id` and `directive`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index.
 * @param {NomBlock} updatedBlock Updated block AST node.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {string | null} [expectedBlockId] Trusted host-captured block ID bound to the mounted block card.
 * @returns {Promise<boolean>}
 */
export async function handleMutateBlock(
    runtime,
    controllers,
    blockIndex,
    updatedBlock,
    paneId,
    expectedBlockId = null
) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !updatedBlock || typeof updatedBlock !== "object") {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (pane.editMode && !(await ensureInlineCommitted(runtime, controllers, pane))) {
        return false;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        return false;
    }
    const baseFile =
        pane.document?.isDirty() && pane.document.state.draftFile !== null
            ? pane.document.state.draftFile
            : pane.activeDetail.file;
    const nextFile = cloneNomFile(baseFile);
    const blocks = nextFile.entity.blocks;
    const pinnedBlockId =
        typeof expectedBlockId === "string" && expectedBlockId.length > 0 ? expectedBlockId : null;
    let targetIndex = -1;
    if (pinnedBlockId !== null) {
        targetIndex = blocks.findIndex((candidate) => candidate.id === pinnedBlockId);
    } else if (typeof updatedBlock.id === "string" && updatedBlock.id.length > 0) {
        targetIndex = blocks.findIndex((candidate) => candidate.id === updatedBlock.id);
    }
    if (
        pinnedBlockId === null &&
        targetIndex < 0 &&
        Number.isInteger(blockIndex) &&
        blockIndex >= 0 &&
        blockIndex < blocks.length
    ) {
        targetIndex = blockIndex;
    }
    if (targetIndex < 0 || targetIndex >= blocks.length) {
        return false;
    }
    const existingBlock = blocks[targetIndex];
    if (
        typeof updatedBlock.id === "string" &&
        updatedBlock.id.length > 0 &&
        updatedBlock.id !== existingBlock.id
    ) {
        return false;
    }
    if (
        updatedBlock.children !== undefined &&
        !isValidNomBlockChildren(updatedBlock.children)
    ) {
        return false;
    }
    blocks[targetIndex] = {
        ...existingBlock,
        children:
            updatedBlock.children !== undefined
                ? cloneNomFile(updatedBlock.children)
                : existingBlock.children,
        directive: existingBlock.directive,
        id: existingBlock.id,
    };
    return await controllers.save.saveStructuredEntity(
        nextFile,
        "Saved changes to .nom file.",
        null,
        pane.paneId
    );
}

/**
 * Commits a direct full-file AST mutation from an entity Web Component (such as entity-level metadata changes).
 * Enforces structural validity and strict entity ownership (`entity.id`, `entity.directive`, `nomVersion`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomFile} updatedFile Updated `NomFile` AST.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function handleMutateFile(runtime, controllers, updatedFile, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || pane.rawMode) {
        return false;
    }
    const initialSanitized = sanitizeIncomingEntityFile(pane.activeDetail.file, updatedFile);
    if (initialSanitized === null) {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (pane.editMode && !(await ensureInlineCommitted(runtime, controllers, pane))) {
        return false;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        return false;
    }
    const sanitizedFile = sanitizeIncomingEntityFile(pane.activeDetail.file, initialSanitized);
    if (sanitizedFile === null) {
        return false;
    }
    return await controllers.save.saveStructuredEntity(
        sanitizedFile,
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
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleQuickDuplicateBlock(runtime, controllers, blockIndex, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
        return;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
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
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleQuickMoveBlock(runtime, controllers, blockIndex, delta, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    const activeEditingBlockId =
        pane.inlineTarget?.kind === "block" ? pane.inlineTarget.blockId : null;
    if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
        return;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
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
    if (
        saved &&
        activeEditingBlockId === movedBlockId &&
        isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
    ) {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
        pane.document?.updateMetadata({ draftFile: pane.draftFile });
        pane.inlineOriginFile = cloneNomFile(pane.activeDetail.file);
        pane.inlineAutoSaved = false;
        pane.inlineTarget = { blockId: movedBlockId, focusHint: null, kind: "block" };
        controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
    }
}

/**
 * Removes one alias from `paneId`'s active document entity and persists the change.
 * When the last alias is removed, omits the `aliases` field completely (`removeEntityField`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} aliasToRemove Exact alias string to remove.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleQuickRemoveAlias(runtime, controllers, aliasToRemove, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
        return;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        return;
    }
    const nextFile = cloneNomFile(pane.activeDetail.file);
    const remainingAliases = getEntityAliases(nextFile.entity.fields).filter(
        (alias) => alias !== aliasToRemove
    );
    setEntityAliases(nextFile.entity, remainingAliases);
    await controllers.save.saveStructuredEntity(
        nextFile,
        `Removed alias "${aliasToRemove}".`,
        null,
        pane.paneId
    );
}

/**
 * Removes a building block (or cancels an unsaved newly added block) in `paneId` with undo support.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index to remove.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleQuickRemoveBlock(runtime, controllers, blockIndex, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
        if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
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
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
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
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleQuickRemoveTag(runtime, controllers, tagToRemove, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
        return;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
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
 * Returns true when `blockRule` declares zero named/wildcard fields and closed zero sub-blocks
 * (such as `divider`), so adding the block persists immediately without an empty inline editor.
 * @param {BlockRule | null} blockRule Active compiled block rule.
 * @returns {boolean}
 */
function isZeroFieldClosedBlockRule(blockRule) {
    return (
        blockRule !== null &&
        (blockRule.fields?.length ?? 0) === 0 &&
        (blockRule.anyField === null || blockRule.anyField === undefined) &&
        blockRule.subBlocksMode === "closed" &&
        (blockRule.subBlockRefs?.length ?? 0) === 0
    );
}
