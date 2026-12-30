// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin facade assembling the `app-base` inline display-mode editing and block/tag mutation controller.
 */

import {
    handleDisplayAddBlock,
    handleMutateBlock,
    handleMutateFile,
    handleOpenInlineBlockPicker,
    handleQuickMoveBlock,
    handleQuickRemoveAlias,
    handleQuickRemoveBlock,
    handleQuickRemoveTag,
    handleSelectInlineBlockPicker,
    handleSetBlockFixedMode,
} from "./block_mutation_actions.js";
import {
    cancelInlineEdit,
    clearPendingInlineBlur,
    commitInlineAliases,
    commitInlineEdit,
    commitInlineTags,
    ensureInlineCommitted,
    handleCapturePointerDown,
    handleCapturePointerUp,
    handleInlineFocusOut,
    handleInputBlock,
    handleInputFile,
    startInlineEdit,
} from "./inline_edit_session.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseInlineController} AppBaseInlineController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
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
        commitInlineAliases: (rawAlias, fromBlur = false, paneId) =>
            commitInlineAliases(runtime, controllers, rawAlias, fromBlur, paneId),
        commitInlineEdit: (paneId) => commitInlineEdit(runtime, controllers, paneId),
        commitInlineTags: (rawTags, fromBlur = false, paneId) =>
            commitInlineTags(runtime, controllers, rawTags, fromBlur, paneId),
        ensureInlineCommitted: (paneId) => {
            const pane = runtime.getPane(paneId);
            return pane !== null
                ? ensureInlineCommitted(runtime, controllers, pane)
                : Promise.resolve(false);
        },
        handleCapturePointerDown: (event) => handleCapturePointerDown(runtime, event),
        handleCapturePointerUp: () => handleCapturePointerUp(runtime),
        handleDisplayAddBlock: (blockDirective, insertAfterIndex = null, paneId) =>
            handleDisplayAddBlock(runtime, controllers, blockDirective, insertAfterIndex, paneId),
        handleInlineFocusOut: (editorRoot, event, commitAction, paneId) =>
            handleInlineFocusOut(runtime, editorRoot, event, commitAction, paneId),
        handleInputBlock: (blockIndex, updatedBlock, paneId, expectedBlockId = null) =>
            handleInputBlock(runtime, controllers, blockIndex, updatedBlock, paneId, expectedBlockId),
        handleInputFile: (updatedFile, paneId) =>
            handleInputFile(runtime, controllers, updatedFile, paneId),
        handleMutateBlock: (blockIndex, updatedBlock, paneId, expectedBlockId = null) =>
            handleMutateBlock(runtime, controllers, blockIndex, updatedBlock, paneId, expectedBlockId),
        handleMutateFile: (updatedFile, paneId) =>
            handleMutateFile(runtime, controllers, updatedFile, paneId),
        handleOpenInlineBlockPicker: (
            anchorBlockId,
            blockIndex,
            insertPosition = "above",
            paneId,
            options = {}
        ) =>
            handleOpenInlineBlockPicker(
                runtime,
                controllers,
                anchorBlockId,
                blockIndex,
                insertPosition,
                paneId,
                options
            ),
        handleQuickMoveBlock: (blockIndex, delta, paneId) =>
            handleQuickMoveBlock(runtime, controllers, blockIndex, delta, paneId),
        handleQuickRemoveAlias: (aliasToRemove, paneId) =>
            handleQuickRemoveAlias(runtime, controllers, aliasToRemove, paneId),
        handleQuickRemoveBlock: (blockIndex, paneId) =>
            handleQuickRemoveBlock(runtime, controllers, blockIndex, paneId),
        handleQuickRemoveTag: (tagToRemove, paneId) =>
            handleQuickRemoveTag(runtime, controllers, tagToRemove, paneId),
        handleSelectInlineBlockPicker: (blockDirective, paneId) =>
            handleSelectInlineBlockPicker(runtime, controllers, blockDirective, paneId),
        handleSetBlockFixedMode: (blockIndex, nextMode, paneId) =>
            handleSetBlockFixedMode(runtime, controllers, blockIndex, nextMode, paneId),
        startInlineEdit: (nextTarget, paneId) =>
            startInlineEdit(runtime, controllers, nextTarget, paneId),
    };
}
