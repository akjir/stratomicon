// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane inline display-mode editing session lifecycle, deferred blur coordination, tag/title/block
 * commit transitions, and post-await entity guards for `app-base`.
 */

import { cancelRuntimeTimer, scheduleRuntimeTimer } from "./app_docs_runtime.js";
import { validateNomStringControl } from "./block_ui_helpers.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile, nomFilesEqual, parseTagsInput } from "./editor_model.js";
import {
    MAX_ENTITY_ALIASES,
    MAX_ENTITY_ALIAS_SCALARS,
    findBlockRuleForEntityNode,
    getEntityAliases,
    getEntityTags,
    setEntityAliases,
    setEntityTags,
} from "./nom_ast_helpers.js";
import {
    isValidNomBlockChildren,
    sanitizeIncomingEntityFile,
    sanitizeRestoredFileAgainstTombstones,
} from "./nom_draft_validation.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseInlineTarget} AppBaseInlineTarget
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Cancels the active inline edit in `paneId` and reverts disk state when autosave already persisted draft edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function cancelInlineEdit(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { autocomplete, state } = runtime;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null) {
        return;
    }
    autocomplete.close();
    if (pane.inlineTarget?.kind === "insert_block") {
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
        return;
    }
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
        if (pane.document !== null && pane.document.refCount <= 1) {
            pane.document.clearAutoSaveTimer();
        }
        pane.draftFile = cloneNomFile(originFile);
        controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
        void revertInlineEditToOrigin(runtime, controllers, pane, originFile);
        return;
    }
    const revertedDraft = cloneNomFile(pane.activeDetail.file);
    pane.draftFile = revertedDraft;
    if (pane.document !== null && pane.document.status === DOCUMENT_STATES.DIRTY) {
        const discarded = pane.document.transition({
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.DISCARD_REQUESTED,
            vaultGeneration: runtime.state.vaultGeneration,
        });
        if (discarded.accepted) {
            pane.document.transition({
                detail: pane.activeDetail,
                draftFile: revertedDraft,
                draftRawNom: null,
                lastSavedRawSource: pane.activeDetail.rawNom,
                loadSeq: discarded.loadSeq,
                renderViews: true,
                revision: pane.activeDetail.revision,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
        }
    }
    controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
    controllers.save.setNotice("Canceled inline edit.", "info");
}

/**
 * Clears any pending deferred inline blur commit task and timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 */
export function clearPendingInlineBlur(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            clearPaneBlurState(runtime, pane);
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane !== null) {
        clearPaneBlurState(runtime, pane);
    }
}

/**
 * Validates and appends a single trimmed alias entered in the inline aliases editor of `paneId`.
 * Preserves commas and colons verbatim without splitting, enforces Layer 1 string controls and
 * `STRAT-DOC` alias bounds (`1..=128` Unicode scalars, max `64` aliases), and deduplicates
 * case-insensitively.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} rawAlias Raw single alias input.
 * @param {boolean} [fromBlur] Whether triggered by focus loss instead of explicit submit.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function commitInlineAliases(
    runtime,
    controllers,
    rawAlias,
    fromBlur = false,
    paneId
) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.isCommittingInline) {
        return false;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null) {
        return false;
    }
    const trimmedAlias = typeof rawAlias === "string" ? rawAlias.trim() : "";
    if (trimmedAlias.length === 0) {
        if (fromBlur) {
            pane.inlineTarget = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
        } else {
            cancelInlineEdit(runtime, controllers, pane.paneId);
        }
        return true;
    }
    const validation = validateNomStringControl(trimmedAlias, MAX_ENTITY_ALIAS_SCALARS);
    if (!validation.ok) {
        controllers.save.setNotice(
            `Invalid alias: ${validation.message ?? "Check alias length and characters."}`,
            "error"
        );
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    pane.isCommittingInline = true;
    try {
        if (runtime.state.inFlightSavePromise !== null) {
            await controllers.save.waitForInFlightSave();
        }
        if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
            return false;
        }
        const nextFile = cloneNomFile(pane.activeDetail.file);
        const existingAliases = getEntityAliases(nextFile.entity.fields);
        const normalizedCandidate = trimmedAlias.toLowerCase();
        if (existingAliases.some((entry) => entry.toLowerCase() === normalizedCandidate)) {
            pane.inlineTarget = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
            controllers.save.setNotice("Alias already exists.", "info");
            return true;
        }
        if (existingAliases.length >= MAX_ENTITY_ALIASES) {
            controllers.save.setNotice(
                `A document can have at most ${MAX_ENTITY_ALIASES} aliases.`,
                "error"
            );
            return false;
        }
        existingAliases.push(trimmedAlias);
        setEntityAliases(nextFile.entity, existingAliases);
        return await controllers.save.saveStructuredEntity(
            nextFile,
            "Updated entity aliases.",
            null,
            pane.paneId
        );
    } finally {
        pane.isCommittingInline = false;
    }
}

/**
 * Commits the currently active inline title or building-block edit in `paneId` to disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function commitInlineEdit(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    if (pane === null) {
        return false;
    }
    if (pane.isCommittingInline) {
        return true;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null || pane.draftFile === null) {
        return false;
    }
    if (pane.inlineTarget?.kind === "insert_block") {
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
        return true;
    }
    const capturedGeneration = state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    pane.isCommittingInline = true;
    try {
        autocomplete.close();
        if (state.inFlightSavePromise !== null) {
            await controllers.save.waitForInFlightSave();
        }
        if (
            !isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId) ||
            pane.draftFile === null
        ) {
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
            controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
            return true;
        }
        const commitFile = resolveMergedDraftForCommit(pane);
        return await controllers.save.saveStructuredEntity(
            commitFile,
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
 * @param {boolean} [fromBlur] Whether triggered by focus loss instead of explicit submit.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function commitInlineTags(runtime, controllers, rawTags, fromBlur = false, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.isCommittingInline) {
        return false;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (pane.activeDetail === null) {
        return false;
    }
    const addedTags = parseTagsInput(rawTags);
    if (addedTags.length === 0) {
        if (fromBlur) {
            pane.inlineTarget = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
            controllers.renderer.renderActiveWorkspace(pane.paneId, { inlineTransitionOnly: true });
        } else {
            cancelInlineEdit(runtime, controllers, pane.paneId);
        }
        return true;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    pane.isCommittingInline = true;
    try {
        if (runtime.state.inFlightSavePromise !== null) {
            await controllers.save.waitForInFlightSave();
        }
        if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
            return false;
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
        return await controllers.save.saveStructuredEntity(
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
 * Commits any currently active inline edit in `pane` before performing a quick block or tag mutation.
 * Re-verifies vault generation and active entity identity after awaiting so callers never dereference `null`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
export async function ensureInlineCommitted(runtime, controllers, pane) {
    if (pane.activeDetail === null) {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    clearPendingInlineBlur(runtime, pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await controllers.save.waitForInFlightSave();
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        return false;
    }
    if (pane.inlineTarget?.kind === "insert_block") {
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        return true;
    }
    if (pane.inlineTarget?.kind === "title") {
        if (controllers.save.isTitleDirty(pane.paneId)) {
            const committed = await commitInlineEdit(runtime, controllers, pane.paneId);
            return (
                committed &&
                isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
            );
        }
        pane.inlineTarget = null;
        pane.draftTitle = null;
        return true;
    }
    if (pane.inlineTarget?.kind === "aliases") {
        const rawAlias =
            pane.viewport?.displayPane?.querySelector?.(".inline-alias-input")?.value ?? "";
        const committed = await commitInlineAliases(runtime, controllers, rawAlias, true, pane.paneId);
        return (
            committed &&
            isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
        );
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        const committed = await commitInlineTags(runtime, controllers, rawTags, true, pane.paneId);
        return (
            committed &&
            isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
        );
    }
    if (pane.inlineTarget !== null && controllers.save.isStructuredDirty(pane.paneId)) {
        const committed = await commitInlineEdit(runtime, controllers, pane.paneId);
        return (
            committed &&
            isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
        );
    }
    return true;
}

/**
 * Records pointer-down state during capture so clicks inside inline overlays do not prematurely blur.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {MouseEvent} event Capture-phase mouse down event.
 */
export function handleCapturePointerDown(runtime, event) {
    runtime.pointerState.pointerDown = true;
    runtime.pointerState.pointerDownTarget = event.target ?? null;
}

/**
 * Clears capture-phase pointer state and flushes any deferred inline blur commit across panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function handleCapturePointerUp(runtime) {
    runtime.pointerState.pointerDown = false;
    runtime.pointerState.pointerDownTarget = null;
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.inlineBlurState.pendingTask !== null) {
            schedulePendingInlineBlur(runtime, pane);
        }
    }
}

/**
 * Schedules an inline commit when focus moves outside `editorRoot`, autocomplete, and context menus.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {HTMLElement} editorRoot Active inline editor root element.
 * @param {FocusEvent} event Focus-out event.
 * @param {() => void} commitAction Commit callback to run if focus leaves.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function handleInlineFocusOut(runtime, editorRoot, event, commitAction, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { pointerState, shell } = runtime;
    const targetReference = pane.inlineTarget;
    if (
        targetReference === null ||
        !pane.editMode ||
        pane.rawMode ||
        pane.isCommittingInline ||
        editorRoot?.isConnected === false ||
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
 * Updates one Top-Level Block in `paneId`'s working draft `NomFile` on live input from a block
 * view (such as an isolated external block handler) without re-rendering and schedules autosave.
 * Enforces strict block ownership via `expectedBlockId` (or `blockIndex`) and preserves the owned
 * block's stable `id` and `directive`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index.
 * @param {NomBlock} updatedBlock Updated block AST node.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {string | null} [expectedBlockId] Trusted host-captured block ID bound to the mounted block card.
 */
export function handleInputBlock(
    runtime,
    controllers,
    blockIndex,
    updatedBlock,
    paneId,
    expectedBlockId = null
) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode || pane.rawMode) {
        return;
    }
    if (!updatedBlock || typeof updatedBlock !== "object") {
        return;
    }
    if (pane.draftFile === null) {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
    }
    const blocks = pane.draftFile.entity.blocks;
    const pinnedBlockId =
        typeof expectedBlockId === "string" && expectedBlockId.length > 0 ? expectedBlockId : null;
    const activeInlineBlockId =
        pane.inlineTarget?.kind === "block" && typeof pane.inlineTarget.blockId === "string"
            ? pane.inlineTarget.blockId
            : null;
    let targetIndex = -1;
    if (pinnedBlockId !== null) {
        targetIndex = blocks.findIndex((candidate) => candidate.id === pinnedBlockId);
    } else if (activeInlineBlockId !== null) {
        targetIndex = blocks.findIndex((candidate) => candidate.id === activeInlineBlockId);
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
        return;
    }
    const existingBlock = blocks[targetIndex];
    if (
        typeof updatedBlock.id === "string" &&
        updatedBlock.id.length > 0 &&
        updatedBlock.id !== existingBlock.id
    ) {
        return;
    }
    if (
        updatedBlock.children !== undefined &&
        !isValidNomBlockChildren(updatedBlock.children)
    ) {
        return;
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
    pane.document?.transition({
        draftFile: pane.draftFile,
        sourceViewId: pane.viewId,
        type: DOCUMENT_EVENTS.LOCAL_EDIT,
        vaultGeneration: runtime.state.vaultGeneration,
    });
    controllers.save.scheduleAutoSave(pane.paneId);
    controllers.navigation.syncWindowShellMeta(pane.paneId);
    controllers.renderer?.syncWordCount?.(pane.paneId, { debounced: true });
}

/**
 * Updates `paneId`'s working draft `NomFile` on live input from an entity view and schedules autosave.
 * Enforces structural validity, strict entity ownership, and rejects writes while `pane.rawMode` is active.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomFile} updatedFile Updated working draft `NomFile`.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function handleInputFile(runtime, controllers, updatedFile, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode || pane.rawMode) {
        return;
    }
    const sanitizedFile = sanitizeIncomingEntityFile(pane.activeDetail.file, updatedFile);
    if (sanitizedFile === null) {
        return;
    }
    pane.draftFile = sanitizedFile;
    pane.document?.transition({
        draftFile: sanitizedFile,
        sourceViewId: pane.viewId,
        type: DOCUMENT_EVENTS.LOCAL_EDIT,
        vaultGeneration: runtime.state.vaultGeneration,
    });
    controllers.save.scheduleAutoSave(pane.paneId);
    controllers.navigation?.syncWindowShellMeta?.(pane.paneId);
    controllers.renderer?.syncWordCount?.(pane.paneId, { debounced: true });
}

/**
 * Returns true when `runtime` is live on `capturedGeneration` and `pane` still displays `expectedEntityId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {number} capturedGeneration Vault generation captured prior to awaiting.
 * @param {string} expectedEntityId Entity identifier captured prior to awaiting.
 * @returns {boolean}
 */
export function isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId) {
    return (
        !runtime.disposed &&
        runtime.state.vaultGeneration === capturedGeneration &&
        pane.activeDetail !== null &&
        pane.activeDetail.file.entity.id === expectedEntityId
    );
}

/**
 * Commits any prior inline target in `paneId` and opens inline editing on `nextTarget`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBaseInlineTarget} nextTarget Inline target descriptor (`title`, `tags`, or `block`).
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function startInlineEdit(runtime, controllers, nextTarget, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return;
    }
    if (
        nextTarget?.kind === "block" &&
        !isBlockInlineEditable(runtime, pane, nextTarget.blockId ?? null)
    ) {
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
    if (
        needsAsyncCommitForPriorTarget(controllers, pane) &&
        !(await commitPriorInlineTarget(runtime, controllers, pane))
    ) {
        return;
    }
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)) {
        return;
    }
    const sharedDraft =
        pane.document !== null &&
        pane.document.state.draftFile !== null &&
        pane.document.state.draftFile !== pane.activeDetail.file
            ? pane.document.state.draftFile
            : null;
    if (sharedDraft !== null) {
        pane.draftFile = sharedDraft;
    } else {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
        pane.document?.updateMetadata({ draftFile: pane.draftFile });
    }
    pane.draftTitle =
        nextTarget?.kind === "title"
            ? controllers.save.getActiveEntityTitle(pane.paneId)
            : null;
    pane.inlineOriginFile = cloneNomFile(pane.draftFile);
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.inlineTarget = nextTarget;
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        focusInlineTarget: true,
        inlineTransitionOnly: true,
    });
}

/**
 * Returns true when `blockId` in `pane` is backed by an active schema rule or `block_handler`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Active pane runtime.
 * @param {string | null} blockId Candidate target block ID.
 * @returns {boolean}
 */
function isBlockInlineEditable(runtime, pane, blockId) {
    if (typeof blockId !== "string" || blockId.length === 0) {
        return true;
    }
    const activeFile =
        pane.document?.state?.draftFile ?? pane.draftFile ?? pane.activeDetail?.file ?? null;
    const entity = activeFile?.entity ?? null;
    if (!entity || !Array.isArray(entity.blocks)) {
        return true;
    }
    const targetBlock = entity.blocks.find((candidate) => candidate.id === blockId) ?? null;
    if (targetBlock === null) {
        return true;
    }
    const blockRule = findBlockRuleForEntityNode(
        runtime.state.activeSchema,
        entity,
        targetBlock.directive
    );
    const hasBlockHandler = Boolean(
        runtime.shell.nomViews?.resolveBlockHandler?.(entity.directive, targetBlock.directive)
    );
    return hasBlockHandler || blockRule !== null;
}

/**
 * Clears deferred blur task and timer fields on one pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
function clearPaneBlurState(runtime, pane) {
    pane.inlineBlurState.pendingTask = null;
    if (pane.inlineBlurState.pendingTimerId !== null) {
        cancelRuntimeTimer(runtime, pane.inlineBlurState.pendingTimerId);
        pane.inlineBlurState.pendingTimerId = null;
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
    if (pane.activeDetail === null) {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (pane.inlineTarget?.kind === "title") {
        if (controllers.save.isTitleDirty(pane.paneId)) {
            const committed = await commitInlineEdit(runtime, controllers, pane.paneId);
            return (
                committed &&
                isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
            );
        }
        pane.draftTitle = null;
        return true;
    }
    if (pane.inlineTarget?.kind === "aliases") {
        const rawAlias =
            pane.viewport?.displayPane?.querySelector?.(".inline-alias-input")?.value ?? "";
        const committed = await commitInlineAliases(runtime, controllers, rawAlias, true, pane.paneId);
        return (
            committed &&
            isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
        );
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        const committed = await commitInlineTags(runtime, controllers, rawTags, true, pane.paneId);
        return (
            committed &&
            isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
        );
    }
    if (pane.inlineTarget !== null && controllers.save.isStructuredDirty(pane.paneId)) {
        const committed = await commitInlineEdit(runtime, controllers, pane.paneId);
        return (
            committed &&
            isPaneEntityStillActive(runtime, pane, capturedGeneration, expectedEntityId)
        );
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
    clearPaneBlurState(runtime, pane);
    if (task === null) {
        return;
    }
    if (
        !pane.editMode ||
        pane.rawMode ||
        pane.isCommittingInline ||
        pane.inlineTarget !== task.targetReference ||
        task.editorRoot?.isConnected === false ||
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
    if (pane.inlineTarget === null || pane.inlineTarget.kind === "insert_block") {
        return false;
    }
    if (pane.inlineTarget.kind === "title") {
        if (controllers.save.isTitleDirty(pane.paneId)) {
            return true;
        }
        pane.draftTitle = null;
        return false;
    }
    if (pane.inlineTarget.kind === "aliases" || pane.inlineTarget.kind === "tags") {
        return true;
    }
    return controllers.save.isStructuredDirty(pane.paneId);
}

/**
 * Merges the active pane's edited block (resolved by stable `block.id`) into `doc.state.draftFile`
 * when concurrent split-view editors diverged across separate draft references.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {NomFile}
 */
function resolveMergedDraftForCommit(pane) {
    const sharedDraft = pane.document?.state.draftFile ?? null;
    if (
        sharedDraft === null ||
        pane.draftFile === null ||
        sharedDraft === pane.draftFile ||
        pane.inlineTarget?.kind !== "block" ||
        typeof pane.inlineTarget.blockId !== "string"
    ) {
        return pane.draftFile;
    }
    const editedBlockId = pane.inlineTarget.blockId;
    const editedBlock = pane.draftFile.entity.blocks.find((block) => block.id === editedBlockId);
    if (!editedBlock) {
        return pane.draftFile;
    }
    const targetIndex = sharedDraft.entity.blocks.findIndex((block) => block.id === editedBlockId);
    if (targetIndex < 0) {
        return pane.draftFile;
    }
    sharedDraft.entity.blocks[targetIndex] = editedBlock;
    pane.draftFile = sharedDraft;
    return sharedDraft;
}

/**
 * Reverts an already-autosaved inline edit in `pane` back to `originFile` on disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {NomFile} originFile File AST snapshot taken when inline editing started.
 * @returns {Promise<void>}
 */
async function revertInlineEditToOrigin(runtime, controllers, pane, originFile) {
    const capturedGeneration = runtime.state.vaultGeneration;
    await controllers.save.waitForInFlightSave();
    if (!isPaneEntityStillActive(runtime, pane, capturedGeneration, originFile.entity.id)) {
        return;
    }
    if (nomFilesEqual(originFile, pane.activeDetail.file)) {
        pane.draftFile = cloneNomFile(pane.activeDetail.file);
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        controllers.save.setNotice("Canceled inline edit.", "info");
        return;
    }
    const sanitizedOrigin = sanitizeRestoredFileAgainstTombstones(
        originFile,
        pane.activeDetail.file
    );
    await controllers.save.saveStructuredEntity(
        sanitizedOrigin,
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
        cancelRuntimeTimer(runtime, pane.inlineBlurState.pendingTimerId);
    }
    pane.inlineBlurState.pendingTimerId = scheduleRuntimeTimer(
        runtime,
        () => {
            pane.inlineBlurState.pendingTimerId = null;
            flushPendingInlineBlur(runtime, pane);
        },
        0
    );
}
