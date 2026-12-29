// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure deterministic diff classifier translating single-block or single-entity-field transitions
 * between two `NomFile` snapshots into granular `CoreApi` patch RPC invocations.
 */

import { cloneHeaderAttributes, headerAttributesEqual } from "./fixed_blocks_model.js";

const BLOCK_PATCH_METHODS = Object.freeze([
    "appendBlock",
    "deleteBlock",
    "insertBlockAfter",
    "moveBlock",
    "removeEntityField",
    "setEntityField",
    "updateBlock",
]);

/**
 * Classifies the minimal granular patch between `beforeFile` and `afterFile`, or returns `null`
 * when the change spans multiple blocks/fields or mutates entity metadata outside patch scope.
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
    if (!beforeFile?.entity || !afterFile?.entity) {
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

    const fieldsEqual = fieldsListsEqual(beforeFields, afterFields);
    const blocksEqual = blocksListsEqual(beforeBlocks, afterBlocks);
    if (fieldsEqual && blocksEqual) {
        return null;
    }
    if (!fieldsEqual && !blocksEqual) {
        return null;
    }
    if (!fieldsEqual) {
        return classifySingleFieldPatch(beforeFields, afterFields);
    }
    return classifySingleBlockPatch(beforeBlocks, afterBlocks);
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

function classifySingleBlockPatch(beforeBlocks, afterBlocks) {
    if (afterBlocks.length === beforeBlocks.length + 1) {
        return classifyInsertedBlock(beforeBlocks, afterBlocks);
    }
    if (afterBlocks.length === beforeBlocks.length - 1) {
        return classifyDeletedBlock(beforeBlocks, afterBlocks);
    }
    if (afterBlocks.length !== beforeBlocks.length) {
        return null;
    }
    const sameIdOrder = beforeBlocks.every(
        (beforeBlock, index) => beforeBlock.id === afterBlocks[index].id
    );
    if (sameIdOrder) {
        let changedIndex = -1;
        for (let index = 0; index < beforeBlocks.length; index += 1) {
            if (!blocksEqualShallowContent(beforeBlocks[index], afterBlocks[index])) {
                if (changedIndex !== -1) {
                    return null;
                }
                changedIndex = index;
            }
        }
        if (changedIndex === -1) {
            return null;
        }
        const beforeBlock = beforeBlocks[changedIndex];
        const afterBlock = afterBlocks[changedIndex];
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
    return classifyMovedBlock(beforeBlocks, afterBlocks);
}

function classifyDeletedBlock(beforeBlocks, afterBlocks) {
    let beforeIndex = 0;
    let afterIndex = 0;
    let deletedBlock = null;
    while (beforeIndex < beforeBlocks.length && afterIndex < afterBlocks.length) {
        if (
            beforeBlocks[beforeIndex].id === afterBlocks[afterIndex].id &&
            blocksEqualShallowContent(beforeBlocks[beforeIndex], afterBlocks[afterIndex])
        ) {
            beforeIndex += 1;
            afterIndex += 1;
            continue;
        }
        if (deletedBlock !== null) {
            return null;
        }
        deletedBlock = beforeBlocks[beforeIndex];
        beforeIndex += 1;
    }
    if (deletedBlock === null && beforeIndex === beforeBlocks.length - 1) {
        deletedBlock = beforeBlocks[beforeIndex];
    }
    if (deletedBlock === null || !deletedBlock.id) {
        return null;
    }
    return {
        blockId: deletedBlock.id,
        kind: "delete_block",
    };
}

function classifyInsertedBlock(beforeBlocks, afterBlocks) {
    let beforeIndex = 0;
    let afterIndex = 0;
    let insertedIndex = -1;
    while (beforeIndex < beforeBlocks.length && afterIndex < afterBlocks.length) {
        if (
            beforeBlocks[beforeIndex].id === afterBlocks[afterIndex].id &&
            blocksEqualShallowContent(beforeBlocks[beforeIndex], afterBlocks[afterIndex])
        ) {
            beforeIndex += 1;
            afterIndex += 1;
            continue;
        }
        if (insertedIndex !== -1) {
            return null;
        }
        insertedIndex = afterIndex;
        afterIndex += 1;
    }
    if (insertedIndex === -1 && afterIndex === afterBlocks.length - 1) {
        insertedIndex = afterIndex;
    }
    if (insertedIndex === -1) {
        return null;
    }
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

function classifyMovedBlock(beforeBlocks, afterBlocks) {
    const beforeMap = new Map(beforeBlocks.map((block) => [block.id, block]));
    if (beforeMap.size !== beforeBlocks.length) {
        return null;
    }
    for (const afterBlock of afterBlocks) {
        const beforeBlock = beforeMap.get(afterBlock.id);
        if (!beforeBlock || !blocksEqualShallowContent(beforeBlock, afterBlock)) {
            return null;
        }
    }
    for (let sourceIndex = 0; sourceIndex < beforeBlocks.length; sourceIndex += 1) {
        const candidateId = beforeBlocks[sourceIndex].id;
        const targetPosition = afterBlocks.findIndex((block) => block.id === candidateId);
        if (targetPosition === -1 || targetPosition === sourceIndex) {
            continue;
        }
        const reordered = beforeBlocks.filter((block) => block.id !== candidateId);
        reordered.splice(targetPosition, 0, beforeBlocks[sourceIndex]);
        if (reordered.every((block, idx) => block.id === afterBlocks[idx].id)) {
            return {
                blockId: candidateId,
                kind: "move_block",
                targetPosition,
            };
        }
    }
    return null;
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

function blocksEqualShallowContent(left, right) {
    if (!left || !right) {
        return false;
    }
    return (
        left.id === right.id &&
        left.directive === right.directive &&
        headerAttributesEqual(left.attributes, right.attributes) &&
        JSON.stringify(left.children ?? []) === JSON.stringify(right.children ?? [])
    );
}

function blocksListsEqual(leftBlocks, rightBlocks) {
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

function fieldsListsEqual(leftFields, rightFields) {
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

function singleFieldEqual(left, right) {
    if (left === null || right === null) {
        return left === right;
    }
    return (
        left.name === right.name &&
        JSON.stringify(left.arguments ?? []) === JSON.stringify(right.arguments ?? [])
    );
}
