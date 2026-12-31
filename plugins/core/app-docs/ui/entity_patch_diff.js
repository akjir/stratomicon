// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure deterministic diff classifier translating single-block or single-entity-field transitions
 * between two `NomFile` snapshots into granular `CoreApi` patch RPC invocations.
 */

import { cloneHeaderAttributes, headerAttributesEqual } from "./fixed_blocks_model.js";
import { nomAstEqual } from "./nom_ast_helpers.js";

const BLOCK_PATCH_METHODS = Object.freeze([
    "appendBlock",
    "deleteBlock",
    "insertBlockAfter",
    "moveBlock",
    "removeEntityField",
    "setEntityField",
    "updateBlock",
]);
const EMPTY_ARRAY = Object.freeze([]);

/**
 * Compares two Top-Level Block AST nodes for structural equality (`id`, `directive`, header
 * `attributes`, and recursive `children`), short-circuiting immediately on reference equality.
 * @param {NomBlock | null | undefined} left First block AST node.
 * @param {NomBlock | null | undefined} right Second block AST node.
 * @returns {boolean}
 */
export function blocksEqualShallowContent(left, right) {
    if (left === right) {
        return true;
    }
    if (!left || !right) {
        return false;
    }
    if (
        left.id !== right.id ||
        left.directive !== right.directive ||
        !headerAttributesEqual(left.attributes, right.attributes)
    ) {
        return false;
    }
    return blockMembersEqual(left.children, right.children);
}

/**
 * Classifies the minimal granular patch between `beforeFile` and `afterFile`, or returns `null`
 * when the change spans multiple blocks/fields or mutates entity metadata outside patch scope.
 * Fuses equality checking and block diff classification into a single linear traversal.
 * @param {NomFile | null | undefined} beforeFile Previous committed `NomFile`.
 * @param {NomFile | null | undefined} afterFile Next validated `NomFile`.
 * @returns {
 *   | { block: NewBlockInput, kind: "append_block" }
 *   | { afterBlockId: string, block: NewBlockInput, kind: "insert_block_after" }
 *   | { blockId: string, kind: "delete_block" }
 *   | { blockId: string, kind: "move_block", targetPosition: number }
 *   | { blockId: string, changes: BlockUpdatePatch, kind: "update_block" }
 *   | { field: string, kind: "set_entity_field", value: Array<NomArgToken> }
 *   | { field: string, kind: "remove_entity_field" }
 *   | null
 * }
 */
export function classifySingleEntityPatch(beforeFile, afterFile) {
    if (beforeFile === afterFile || !beforeFile?.entity || !afterFile?.entity) {
        return null;
    }
    if (
        beforeFile.entity.id !== afterFile.entity.id ||
        beforeFile.entity.directive !== afterFile.entity.directive ||
        !headerAttributesEqual(beforeFile.entity.attributes, afterFile.entity.attributes)
    ) {
        return null;
    }

    const beforeFields = Array.isArray(beforeFile.entity.fields) ? beforeFile.entity.fields : [];
    const afterFields = Array.isArray(afterFile.entity.fields) ? afterFile.entity.fields : [];
    const beforeBlocks = Array.isArray(beforeFile.entity.blocks) ? beforeFile.entity.blocks : [];
    const afterBlocks = Array.isArray(afterFile.entity.blocks) ? afterFile.entity.blocks : [];

    if (!fieldsListsEqual(beforeFields, afterFields)) {
        const fieldPatch = classifySingleFieldPatch(beforeFields, afterFields);
        if (fieldPatch === null) {
            return null;
        }
        return blocksListsEqual(beforeBlocks, afterBlocks) ? fieldPatch : null;
    }
    return classifySingleBlockPatch(beforeBlocks, afterBlocks);
}

/**
 * Returns true when `transport` exposes at least one Core entity-patch RPC method.
 * @param {Readonly<ScopedPluginTransport> | null | undefined} transport Candidate transport.
 * @returns {boolean}
 */
export function hasEntityPatchSupport(transport) {
    if (!transport) {
        return false;
    }
    return BLOCK_PATCH_METHODS.some((methodName) => typeof transport[methodName] === "function");
}

/**
 * Attempts to persist `(beforeFile -> afterFile)` through the matching Core block- or field-patch
 * RPC (returning a refreshed `EntityDetail`), or returns `null` when full `saveEntity` is required.
 * @param {Readonly<ScopedPluginTransport>} transport Plugin-scoped transport.
 * @param {NomFile | null | undefined} beforeFile Previous committed `NomFile`.
 * @param {NomFile} afterFile Next validated `NomFile`.
 * @param {string} expectedRevision Expected OCC revision token.
 * @param {string | null} [changeGroupId] Optional active change group ID.
 * @returns {Promise<EntityDetail | null>}
 */
export async function tryExecuteStructuredPatch(
    transport,
    beforeFile,
    afterFile,
    expectedRevision,
    changeGroupId = null
) {
    if (
        !transport ||
        typeof transport.getEntity !== "function" ||
        typeof expectedRevision !== "string" ||
        expectedRevision.length === 0
    ) {
        return null;
    }
    const patch = classifySingleEntityPatch(beforeFile, afterFile);
    if (patch === null) {
        return null;
    }
    const entityId = afterFile.entity.id;
    const executed = await invokeClassifiedPatch(
        transport,
        entityId,
        expectedRevision,
        changeGroupId,
        patch
    );
    if (!executed) {
        return null;
    }
    return transport.getEntity(entityId);
}

function argTokensEqual(leftArgs, rightArgs) {
    if (leftArgs === rightArgs) {
        return true;
    }
    const leftList = Array.isArray(leftArgs) ? leftArgs : EMPTY_ARRAY;
    const rightList = Array.isArray(rightArgs) ? rightArgs : EMPTY_ARRAY;
    if (leftList.length !== rightList.length) {
        return false;
    }
    for (let index = 0; index < leftList.length; index += 1) {
        const leftToken = leftList[index];
        const rightToken = rightList[index];
        if (leftToken === rightToken) {
            continue;
        }
        if (
            !leftToken ||
            !rightToken ||
            leftToken.kind !== rightToken.kind ||
            leftToken.value !== rightToken.value
        ) {
            return false;
        }
    }
    return true;
}

function blockMemberEqual(left, right) {
    if (left === right) {
        return true;
    }
    if (!left || !right || left.kind !== right.kind) {
        return false;
    }
    if (left.kind === "field") {
        return left.name === right.name && argTokensEqual(left.arguments, right.arguments);
    }
    if (left.kind === "sub_block") {
        return (
            left.id === right.id &&
            left.directive === right.directive &&
            left.modified === right.modified &&
            headerAttributesEqual(left.attributes, right.attributes) &&
            blockMembersEqual(left.children, right.children)
        );
    }
    return nomAstEqual(left, right);
}

function blockMembersEqual(leftMembers, rightMembers) {
    if (leftMembers === rightMembers) {
        return true;
    }
    const leftList = Array.isArray(leftMembers) ? leftMembers : EMPTY_ARRAY;
    const rightList = Array.isArray(rightMembers) ? rightMembers : EMPTY_ARRAY;
    if (leftList.length !== rightList.length) {
        return false;
    }
    for (let index = 0; index < leftList.length; index += 1) {
        if (!blockMemberEqual(leftList[index], rightList[index])) {
            return false;
        }
    }
    return true;
}

function blocksListsEqual(leftBlocks, rightBlocks) {
    if (leftBlocks === rightBlocks) {
        return true;
    }
    if (leftBlocks.length !== rightBlocks.length) {
        return false;
    }
    for (let index = 0; index < leftBlocks.length; index += 1) {
        if (!blocksEqualShallowContent(leftBlocks[index], rightBlocks[index])) {
            return false;
        }
    }
    return true;
}

function classifyDeletedBlockFromPrefix(beforeBlocks, afterBlocks, prefixLen) {
    for (let index = prefixLen; index < afterBlocks.length; index += 1) {
        if (!blocksEqualShallowContent(beforeBlocks[index + 1], afterBlocks[index])) {
            return null;
        }
    }
    const deletedBlock = beforeBlocks[prefixLen];
    if (!deletedBlock?.id) {
        return null;
    }
    return {
        blockId: deletedBlock.id,
        kind: "delete_block",
    };
}

function classifyInsertedBlockFromPrefix(beforeBlocks, afterBlocks, prefixLen) {
    for (let index = prefixLen; index < beforeBlocks.length; index += 1) {
        if (!blocksEqualShallowContent(beforeBlocks[index], afterBlocks[index + 1])) {
            return null;
        }
    }
    const insertedIndex = prefixLen;
    const addedBlock = afterBlocks[insertedIndex];
    const addedAttributes = cloneHeaderAttributes(addedBlock.attributes);
    /** @type {NewBlockInput} */
    const blockInput = {
        children: Array.isArray(addedBlock.children) ? addedBlock.children : [],
        directive: addedBlock.directive,
        id: addedBlock.id || null,
    };
    if (addedAttributes !== null) {
        blockInput.attributes = addedAttributes;
    }
    if (insertedIndex === afterBlocks.length - 1) {
        return {
            block: blockInput,
            kind: "append_block",
        };
    }
    if (insertedIndex > 0) {
        return {
            afterBlockId: afterBlocks[insertedIndex - 1].id,
            block: blockInput,
            kind: "insert_block_after",
        };
    }
    return null;
}

function classifyMovedBlockInWindow(beforeBlocks, afterBlocks, windowStart, windowEnd) {
    if (!hasDistinctBlockIds(beforeBlocks)) {
        return null;
    }
    // Case 1: block at windowStart moved forward to windowEnd.
    if (blocksEqualShallowContent(beforeBlocks[windowStart], afterBlocks[windowEnd])) {
        let matchesForward = true;
        for (let index = windowStart; index < windowEnd; index += 1) {
            if (!blocksEqualShallowContent(beforeBlocks[index + 1], afterBlocks[index])) {
                matchesForward = false;
                break;
            }
        }
        if (matchesForward) {
            return {
                blockId: beforeBlocks[windowStart].id,
                kind: "move_block",
                targetPosition: windowEnd,
            };
        }
    }
    // Case 2: block at windowEnd moved backward to windowStart.
    if (blocksEqualShallowContent(beforeBlocks[windowEnd], afterBlocks[windowStart])) {
        let matchesBackward = true;
        for (let index = windowStart; index < windowEnd; index += 1) {
            if (!blocksEqualShallowContent(beforeBlocks[index], afterBlocks[index + 1])) {
                matchesBackward = false;
                break;
            }
        }
        if (matchesBackward) {
            return {
                blockId: beforeBlocks[windowEnd].id,
                kind: "move_block",
                targetPosition: windowStart,
            };
        }
    }
    return null;
}

function classifySingleBlockPatch(beforeBlocks, afterBlocks) {
    if (beforeBlocks === afterBlocks) {
        return null;
    }
    const beforeLength = beforeBlocks.length;
    const afterLength = afterBlocks.length;
    const lengthDelta = afterLength - beforeLength;
    if (lengthDelta < -1 || lengthDelta > 1) {
        return null;
    }

    const minLength = Math.min(beforeLength, afterLength);
    let prefixLen = 0;
    while (
        prefixLen < minLength &&
        blocksEqualShallowContent(beforeBlocks[prefixLen], afterBlocks[prefixLen])
    ) {
        prefixLen += 1;
    }

    if (lengthDelta === 1) {
        return classifyInsertedBlockFromPrefix(beforeBlocks, afterBlocks, prefixLen);
    }
    if (lengthDelta === -1) {
        return classifyDeletedBlockFromPrefix(beforeBlocks, afterBlocks, prefixLen);
    }
    if (prefixLen === beforeLength) {
        return null;
    }

    let windowEnd = beforeLength - 1;
    while (
        windowEnd > prefixLen &&
        blocksEqualShallowContent(beforeBlocks[windowEnd], afterBlocks[windowEnd])
    ) {
        windowEnd -= 1;
    }

    if (windowEnd === prefixLen) {
        const beforeBlock = beforeBlocks[prefixLen];
        const afterBlock = afterBlocks[prefixLen];
        if (beforeBlock.id !== afterBlock.id) {
            return null;
        }
        const attributesChanged = !headerAttributesEqual(
            beforeBlock.attributes,
            afterBlock.attributes
        );
        /** @type {BlockUpdatePatch} */
        const changes = {
            children: afterBlock.children,
            directive:
                afterBlock.directive !== beforeBlock.directive ? afterBlock.directive : null,
        };
        if (attributesChanged) {
            changes.attributes = cloneHeaderAttributes(afterBlock.attributes) ?? {};
        }
        return {
            blockId: afterBlock.id,
            changes,
            kind: "update_block",
        };
    }

    return classifyMovedBlockInWindow(beforeBlocks, afterBlocks, prefixLen, windowEnd);
}

function classifySingleFieldPatch(beforeFields, afterFields) {
    const beforeCounts = new Map();
    const afterCounts = new Map();
    for (const field of beforeFields) {
        beforeCounts.set(field.name, (beforeCounts.get(field.name) ?? 0) + 1);
    }
    for (const field of afterFields) {
        afterCounts.set(field.name, (afterCounts.get(field.name) ?? 0) + 1);
    }
    // Only patch single-occurrence fields unambiguously.
    for (const count of beforeCounts.values()) {
        if (count > 1) {
            return null;
        }
    }
    for (const count of afterCounts.values()) {
        if (count > 1) {
            return null;
        }
    }
    const beforeByName = new Map(beforeFields.map((field) => [field.name, field]));
    const afterByName = new Map(afterFields.map((field) => [field.name, field]));
    const allNames = new Set([...beforeByName.keys(), ...afterByName.keys()]);
    /** @type {Array<string>} */
    const changedNames = [];
    for (const name of allNames) {
        const prev = beforeByName.get(name) ?? null;
        const next = afterByName.get(name) ?? null;
        if (!singleFieldEqual(prev, next)) {
            changedNames.push(name);
        }
    }
    if (changedNames.length !== 1) {
        return null;
    }
    const targetName = changedNames[0];
    const nextField = afterByName.get(targetName) ?? null;
    if (nextField === null) {
        return {
            field: targetName,
            kind: "remove_entity_field",
        };
    }
    return {
        field: targetName,
        kind: "set_entity_field",
        value: Array.isArray(nextField.arguments) ? nextField.arguments : [],
    };
}

function fieldsListsEqual(leftFields, rightFields) {
    if (leftFields === rightFields) {
        return true;
    }
    if (leftFields.length !== rightFields.length) {
        return false;
    }
    for (let index = 0; index < leftFields.length; index += 1) {
        if (!singleFieldEqual(leftFields[index], rightFields[index])) {
            return false;
        }
    }
    return true;
}

function hasDistinctBlockIds(blocks) {
    const seenIds = new Set();
    for (let index = 0; index < blocks.length; index += 1) {
        const id = blocks[index]?.id;
        if (typeof id !== "string" || id.length === 0 || seenIds.has(id)) {
            return false;
        }
        seenIds.add(id);
    }
    return true;
}

async function invokeClassifiedPatch(transport, entityId, expectedRevision, changeGroupId, patch) {
    const common = {
        changeGroupId: changeGroupId ?? null,
        entityId,
        expectedRevision,
    };
    switch (patch.kind) {
        case "append_block":
            if (typeof transport.appendBlock !== "function") {
                return false;
            }
            await transport.appendBlock({ ...common, block: patch.block });
            return true;
        case "insert_block_after":
            if (typeof transport.insertBlockAfter !== "function") {
                return false;
            }
            await transport.insertBlockAfter({
                ...common,
                afterBlockId: patch.afterBlockId,
                block: patch.block,
            });
            return true;
        case "update_block":
            if (typeof transport.updateBlock !== "function") {
                return false;
            }
            await transport.updateBlock({
                ...common,
                blockId: patch.blockId,
                changes: patch.changes,
            });
            return true;
        case "move_block":
            if (typeof transport.moveBlock !== "function") {
                return false;
            }
            await transport.moveBlock({
                ...common,
                blockId: patch.blockId,
                targetPosition: patch.targetPosition,
            });
            return true;
        case "delete_block":
            if (typeof transport.deleteBlock !== "function") {
                return false;
            }
            await transport.deleteBlock({ ...common, blockId: patch.blockId });
            return true;
        case "set_entity_field":
            if (typeof transport.setEntityField !== "function") {
                return false;
            }
            await transport.setEntityField({
                ...common,
                field: patch.field,
                value: patch.value,
            });
            return true;
        case "remove_entity_field":
            if (typeof transport.removeEntityField !== "function") {
                return false;
            }
            await transport.removeEntityField({ ...common, field: patch.field });
            return true;
        default:
            return false;
    }
}

function singleFieldEqual(left, right) {
    if (left === right) {
        return true;
    }
    if (left === null || right === null || !left || !right) {
        return false;
    }
    return left.name === right.name && argTokensEqual(left.arguments, right.arguments);
}
