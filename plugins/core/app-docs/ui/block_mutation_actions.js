// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Structured building-block and tag mutation actions (`add`, `move`, `remove`, direct
 * block/file commits) with post-await entity and vault-generation guards for `app-base`.
 */

import { DOCUMENT_EVENTS } from "./document_state_machine.js";
import {
    cloneNomFile,
    createBlockForEntity,
    moveBlock,
} from "./editor_model.js";
import {
    canDeleteOrCutBlock,
    canInsertAtGap,
    canMoveBlockByDelta,
    canSetBlockFixedMode,
    computeFixedBlockPolicy,
    formatBlockFixedLabel,
    getBlockActionCapabilities,
    resolveDefaultInsertGap,
    setBlockFixedMode,
} from "./fixed_blocks_model.js";
import {
    cancelInlineEdit,
    clearPendingInlineBlur,
    ensureInlineCommitted,
    isPaneEntityStillActive,
} from "./inline_edit_session.js";
import {
    allocateBase62BlockId,
    findBlockRule,
    findBlockRulesForEntityNode,
    formatDirectiveLabel,
    getEntityAliases,
    getEntityTags,
    scaffoldBlockFromRule,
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
    const hasExplicitIndex =
        Number.isSafeInteger(insertAfterIndex) &&
        insertAfterIndex >= -1 &&
        insertAfterIndex < draft.entity.blocks.length;
    const targetGap = hasExplicitIndex
        ? /** @type {number} */ (insertAfterIndex) + 1
        : resolveDefaultInsertGap(draft.entity);
    if (targetGap === null || !canInsertAtGap(draft.entity, targetGap)) {
        const policy = computeFixedBlockPolicy(draft.entity);
        controllers.save.setNotice(
            policy.entityFixedAll
                ? "Document structure is locked (fixed=all). Switch to Raw .nom mode to change layout."
                : "Cannot insert a block inside a fixed zone.",
            "info"
        );
        return;
    }
    const blockRule = resolveBlockRuleForEntity(
        runtime.state.activeSchema,
        draft.entity,
        blockDirective
    );
    const newBlock =
        blockRule !== null
            ? scaffoldBlockFromRule(blockRule, allocateBase62BlockId(draft), blockDirective)
            : createBlockForEntity(
                  runtime.state.activeSchema,
                  draft.entity.directive,
                  blockDirective,
                  draft
              );
    draft.entity.blocks.splice(targetGap, 0, newBlock);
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
            await awaitPaneDisplayRender(pane);
            if (isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
                controllers.explorer.scrollToBlock(newBlock.id, pane.paneId);
            }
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
    await awaitPaneDisplayRender(pane);
    if (isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        controllers.explorer.scrollToBlock(newBlock.id, pane.paneId);
    }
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
 * Opens (or toggles closed) the ephemeral inline block picker anchored above or below one block
 * in `paneId`, committing any active inline edit first.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} anchorBlockId Stable ID of the block anchoring the picker.
 * @param {number} blockIndex Fallback zero-based block index.
 * @param {"above" | "below"} [insertPosition] Side relative to the anchored block.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {{ allowToggleClose?: boolean }} [options] Toggle behavior options.
 * @returns {Promise<void>}
 */
export async function handleOpenInlineBlockPicker(
    runtime,
    controllers,
    anchorBlockId,
    blockIndex,
    insertPosition = "above",
    paneId,
    options = {}
) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode || pane.rawMode) {
        return;
    }
    clearPendingInlineBlur(runtime, pane.paneId);
    const position = insertPosition === "below" ? "below" : "above";
    const allowToggleClose = options.allowToggleClose !== false;
    if (
        allowToggleClose &&
        pane.inlineTarget?.kind === "insert_block" &&
        pane.inlineTarget.anchorBlockId === anchorBlockId &&
        (pane.inlineTarget.insertPosition ?? "above") === position
    ) {
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        return;
    }

    if (pane.inlineTarget?.kind !== "insert_block") {
        const capturedGeneration = runtime.state.vaultGeneration;
        const expectedEntityId = pane.activeDetail.file.entity.id;
        if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
            return;
        }
        if (
            !isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId) ||
            !pane.editMode ||
            pane.rawMode
        ) {
            return;
        }
    }

    const activeEntity = pane.activeDetail.file.entity;
    const allowedRules = findBlockRulesForEntityNode(runtime.state.activeSchema, activeEntity);
    if (allowedRules.length === 0) {
        return;
    }
    const resolvedIndex = resolveAnchorBlockIndex(activeEntity.blocks, anchorBlockId, blockIndex);
    if (resolvedIndex === -1) {
        return;
    }
    const capabilities = getBlockActionCapabilities(activeEntity, resolvedIndex);
    if (!capabilities.canInsertAbove && !capabilities.canInsertBelow) {
        return;
    }
    const effectivePosition =
        position === "above"
            ? capabilities.canInsertAbove
                ? "above"
                : "below"
            : capabilities.canInsertBelow
              ? "below"
              : "above";
    if (pane.draftFile === null) {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
    }
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.inlineTarget = {
        anchorBlockId: activeEntity.blocks[resolvedIndex].id,
        insertAfterIndex: resolvedIndex,
        insertPosition: effectivePosition,
        kind: "insert_block",
    };
    controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: true });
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
    if (!canMoveBlockByDelta(pane.activeDetail.file.entity, blockIndex, delta)) {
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
    if (!canDeleteOrCutBlock(pane.activeDetail.file.entity, blockIndex)) {
        controllers.save.setNotice(
            "Fixed blocks cannot be removed in visual Edit mode. Switch to Raw .nom mode to unlock.",
            "info"
        );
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
 * Confirms a block type selected from the active ephemeral inline block picker in `paneId`,
 * resolving the live anchor index and delegating insertion to `handleDisplayAddBlock`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} blockDirective Selected block directive identifier.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleSelectInlineBlockPicker(runtime, controllers, blockDirective, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane === null ||
        pane.activeDetail === null ||
        !pane.editMode ||
        pane.rawMode ||
        pane.inlineTarget?.kind !== "insert_block"
    ) {
        return;
    }
    clearPendingInlineBlur(runtime, pane.paneId);
    const pickerTarget = pane.inlineTarget;
    const blocks = pane.activeDetail.file.entity.blocks;
    const resolvedAnchorIndex = resolveAnchorBlockIndex(
        blocks,
        pickerTarget.anchorBlockId ?? null,
        pickerTarget.insertAfterIndex ?? -1
    );
    const insertAfterIndex =
        resolvedAnchorIndex === -1
            ? null
            : pickerTarget.insertPosition === "below"
              ? resolvedAnchorIndex
              : resolvedAnchorIndex - 1;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    const targetGap =
        insertAfterIndex === null
            ? resolveDefaultInsertGap(pane.activeDetail.file.entity)
            : insertAfterIndex + 1;
    if (targetGap === null || !canInsertAtGap(pane.activeDetail.file.entity, targetGap)) {
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        return;
    }
    await handleDisplayAddBlock(runtime, controllers, blockDirective, insertAfterIndex, pane.paneId);
}

/**
 * Sets or clears `block.attributes.fixed` on `blockIndex` in `paneId` per `STRAT-DOC-013` #4
 * (full control on `template` entities; one-way lock on unfixed blocks in non-`fixed=all` documents).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based Top-Level Block index.
 * @param {"bottom" | "lock" | "top" | null} nextMode Target fixed mode (`null` to clear on templates).
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function handleSetBlockFixedMode(runtime, controllers, blockIndex, nextMode, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode || pane.rawMode) {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    const activeEditingBlockId =
        pane.inlineTarget?.kind === "block" ? pane.inlineTarget.blockId : null;
    if (!(await ensureInlineCommitted(runtime, controllers, pane))) {
        return false;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        return false;
    }
    const currentEntity = pane.activeDetail.file.entity;
    if (!canSetBlockFixedMode(currentEntity, blockIndex, nextMode)) {
        controllers.save.setNotice(
            "Fixed constraints on documents can only be changed or removed in Raw .nom mode.",
            "info"
        );
        return false;
    }
    const nextFile = cloneNomFile(pane.activeDetail.file);
    const targetBlock = nextFile.entity.blocks[blockIndex];
    if (!targetBlock) {
        return false;
    }
    if (!setBlockFixedMode(targetBlock, nextMode)) {
        controllers.save.setNotice(
            "Block already has the maximum of 16 header attributes.",
            "error"
        );
        return false;
    }
    const notice =
        nextMode === null
            ? "Cleared fixed block constraint."
            : `Marked block as ${formatBlockFixedLabel(nextMode).toLowerCase()}.`;
    const saved = await controllers.save.saveStructuredEntity(nextFile, notice, null, pane.paneId);
    if (
        saved &&
        activeEditingBlockId === targetBlock.id &&
        isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
    ) {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
        pane.document?.updateMetadata({ draftFile: pane.draftFile });
        pane.inlineOriginFile = cloneNomFile(pane.activeDetail.file);
        pane.inlineAutoSaved = false;
        pane.inlineTarget = { blockId: targetBlock.id, focusHint: null, kind: "block" };
        controllers.renderer.renderActiveWorkspace(pane.paneId, { focusInlineTarget: false });
    }
    return Boolean(saved);
}

/**
 * Awaits the active display render promise on `pane` (ignoring mount rejections) so newly added
 * block cards exist in the DOM before scrolling to them.
 * @param {import("./workspace_types.js").AppBasePaneRuntime} pane Target window runtime.
 * @returns {Promise<void>}
 */
async function awaitPaneDisplayRender(pane) {
    const pendingRender = pane.displayRenderPromise ?? null;
    if (pendingRender !== null && typeof pendingRender.then === "function") {
        try {
            await pendingRender;
        } catch {
            // Render errors are handled by display_view; caller re-checks pane state.
        }
    }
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

/**
 * Resolves the live zero-based index of `anchorBlockId` inside `blocks`, falling back to `fallbackIndex`.
 * @param {Array<NomBlock>} blocks Ordered Top-Level Blocks.
 * @param {string | null} anchorBlockId Stable block identifier.
 * @param {number} fallbackIndex Fallback index captured before async work.
 * @returns {number}
 */
function resolveAnchorBlockIndex(blocks, anchorBlockId, fallbackIndex) {
    if (!Array.isArray(blocks) || blocks.length === 0) {
        return -1;
    }
    if (typeof anchorBlockId === "string" && anchorBlockId.length > 0) {
        const matchedIndex = blocks.findIndex((candidate) => candidate.id === anchorBlockId);
        if (matchedIndex !== -1) {
            return matchedIndex;
        }
    }
    if (
        Number.isSafeInteger(fallbackIndex) &&
        fallbackIndex >= 0 &&
        fallbackIndex < blocks.length
    ) {
        return fallbackIndex;
    }
    return -1;
}

/**
 * Resolves the compiled `BlockRule` for `blockDirective` inside `entity`, supporting template
 * entities targeting another entity directive.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {NomEntity} entity Active root entity AST node.
 * @param {string} blockDirective Target block directive.
 * @returns {BlockRule | null}
 */
function resolveBlockRuleForEntity(schema, entity, blockDirective) {
    const allowedRules = findBlockRulesForEntityNode(schema, entity);
    for (const rule of allowedRules) {
        if (rule.directive === blockDirective) {
            return rule;
        }
    }
    return findBlockRule(schema, entity.directive, blockDirective);
}
