// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure `STRAT-DOC-013` fixed-block and locked-document-structure policy helpers over
 * `NOM Base 1.0.0` header `attributes` (`fixed=all`, `fixed=top`, `fixed=bottom`, `fixed=lock`).
 */

export const BLOCK_FIXED_MODES = Object.freeze(["top", "bottom", "lock"]);
export const ENTITY_FIXED_ALL = "all";

const BLOCK_FIXED_MODE_SET = new Set(BLOCK_FIXED_MODES);
const FIXED_ATTRIBUTE_KEY = "fixed";
const FORBIDDEN_ATTRIBUTE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_HEADER_ATTRIBUTES = 16;

/**
 * @typedef {"bottom" | "lock" | "top"} BlockFixedMode
 * @typedef {{
 *   allowedGapRange: { max: number, min: number } | null,
 *   blockCount: number,
 *   defaultAppendGap: number | null,
 *   enforced: boolean,
 *   entityFixedAll: boolean,
 *   hasAllowedGap: boolean,
 *   hasAnyFixedBlock: boolean,
 *   maxAllowedGap: number,
 *   minAllowedGap: number,
 * }} FixedBlockPolicy
 * @typedef {{
 *   canCut: boolean,
 *   canDelete: boolean,
 *   canDrag: boolean,
 *   canInsertAbove: boolean,
 *   canInsertBelow: boolean,
 *   canMoveDown: boolean,
 *   canMoveUp: boolean,
 *   canPinFromDocument: boolean,
 *   fixedMode: BlockFixedMode | null,
 *   isEnforcedFixed: boolean,
 *   isTemplate: boolean,
 * }} BlockActionCapabilities
 */

/**
 * Returns true when Top-Level Block at `blockIndex` may be removed or cut in visual Edit mode.
 * @param {NomEntity | null | undefined} entity Active root entity AST.
 * @param {number} blockIndex Zero-based block index.
 * @returns {boolean}
 */
export function canDeleteOrCutBlock(entity, blockIndex) {
    const blocks = Array.isArray(entity?.blocks) ? entity.blocks : [];
    if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
        return false;
    }
    if (isTemplateEntity(entity)) {
        return true;
    }
    if (getEntityFixedMode(entity) === ENTITY_FIXED_ALL) {
        return false;
    }
    return getBlockFixedMode(blocks[blockIndex]) === null;
}

/**
 * Returns true when inserting blocks at gap `gapIndex` (`0..=blocks.length`) is allowed.
 * @param {NomEntity | null | undefined} entity Active root entity AST.
 * @param {number} gapIndex Insertion gap index (`0` = before first block, `N` = after last block).
 * @returns {boolean}
 */
export function canInsertAtGap(entity, gapIndex) {
    const policy = computeFixedBlockPolicy(entity);
    if (!Number.isInteger(gapIndex) || gapIndex < 0 || gapIndex > policy.blockCount) {
        return false;
    }
    if (!policy.enforced) {
        return true;
    }
    return policy.hasAllowedGap && gapIndex >= policy.minAllowedGap && gapIndex <= policy.maxAllowedGap;
}

/**
 * Returns true when moving the block at `blockIndex` by signed offset `delta` is allowed.
 * @param {NomEntity | null | undefined} entity Active root entity AST.
 * @param {number} blockIndex Zero-based source block index.
 * @param {number} delta Signed index offset.
 * @returns {boolean}
 */
export function canMoveBlockByDelta(entity, blockIndex, delta) {
    if (!Number.isInteger(blockIndex) || !Number.isInteger(delta) || delta === 0) {
        return false;
    }
    return canMoveBlockToIndex(entity, blockIndex, blockIndex + delta);
}

/**
 * Returns true when moving `entity.blocks[sourceIndex]` to `destIndex` obeys `STRAT-DOC-013`.
 * @param {NomEntity | null | undefined} entity Active root entity AST.
 * @param {number} sourceIndex Zero-based source block index.
 * @param {number} destIndex Zero-based destination block index.
 * @returns {boolean}
 */
export function canMoveBlockToIndex(entity, sourceIndex, destIndex) {
    const blocks = Array.isArray(entity?.blocks) ? entity.blocks : [];
    const blockCount = blocks.length;
    if (
        !Number.isInteger(sourceIndex) ||
        !Number.isInteger(destIndex) ||
        sourceIndex < 0 ||
        sourceIndex >= blockCount ||
        destIndex < 0 ||
        destIndex >= blockCount ||
        sourceIndex === destIndex
    ) {
        return false;
    }
    if (isTemplateEntity(entity)) {
        return true;
    }
    const policy = computeFixedBlockPolicy(entity);
    if (policy.entityFixedAll || !policy.hasAllowedGap) {
        return false;
    }
    if (getBlockFixedMode(blocks[sourceIndex]) !== null) {
        return false;
    }
    const targetGap = destIndex < sourceIndex ? destIndex : destIndex + 1;
    return targetGap >= policy.minAllowedGap && targetGap <= policy.maxAllowedGap;
}

/**
 * Returns true when visual Edit mode permits setting `nextMode` (`"top" | "bottom" | "lock" | null`)
 * on `entity.blocks[blockIndex]` (`STRAT-DOC-013` #4: full control on templates, one-way lock on
 * currently unfixed blocks in non-`fixed=all` documents).
 * @param {NomEntity | null | undefined} entity Active root entity AST.
 * @param {number} blockIndex Zero-based block index.
 * @param {BlockFixedMode | null} nextMode Desired fixed mode (`null` to clear).
 * @returns {boolean}
 */
export function canSetBlockFixedMode(entity, blockIndex, nextMode) {
    const blocks = Array.isArray(entity?.blocks) ? entity.blocks : [];
    if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
        return false;
    }
    if (nextMode !== null && !BLOCK_FIXED_MODE_SET.has(nextMode)) {
        return false;
    }
    if (isTemplateEntity(entity)) {
        return true;
    }
    if (getEntityFixedMode(entity) === ENTITY_FIXED_ALL) {
        return false;
    }
    return getBlockFixedMode(blocks[blockIndex]) === null && nextMode !== null;
}

/**
 * Safely clones a header `attributes` map, omitting prototype keys and optionally stripping `fixed`
 * (or only edge `fixed=top` / `fixed=bottom`). Returns `null` when the result is empty.
 * @param {Record<string, string> | null | undefined} attributes Source header attributes map.
 * @param {{ stripEdgeFixed?: boolean, stripFixed?: boolean }} [options] Optional filter flags.
 * @returns {Record<string, string> | null}
 */
export function cloneHeaderAttributes(attributes, options = {}) {
    if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
        return null;
    }
    const stripFixed = Boolean(options.stripFixed);
    const stripEdgeFixed = Boolean(options.stripEdgeFixed);
    /** @type {Record<string, string>} */
    const copy = {};
    let count = 0;
    for (const [key, value] of Object.entries(attributes)) {
        if (FORBIDDEN_ATTRIBUTE_KEYS.has(key) || typeof value !== "string") {
            continue;
        }
        if (key === FIXED_ATTRIBUTE_KEY) {
            if (stripFixed) {
                continue;
            }
            if (stripEdgeFixed && (value === "top" || value === "bottom")) {
                continue;
            }
        }
        defineSafeStringProperty(copy, key, value);
        count += 1;
    }
    return count > 0 ? copy : null;
}

/**
 * Computes the complete `STRAT-DOC-013` fixed-block gap and layout policy for `entity` in one `O(N)` pass.
 * Template entities report declared blueprint flags while keeping all gaps and moves unrestricted.
 * @param {NomEntity | null | undefined} entity Root entity AST node.
 * @returns {FixedBlockPolicy}
 */
export function computeFixedBlockPolicy(entity) {
    const blocks = Array.isArray(entity?.blocks) ? entity.blocks : [];
    const blockCount = blocks.length;
    const entityFixedAll = getEntityFixedMode(entity) === ENTITY_FIXED_ALL;
    const enforced = !isTemplateEntity(entity);

    let minAllowedGap = 0;
    let maxAllowedGap = blockCount;
    let hasAnyFixedBlock = false;

    for (let index = 0; index < blockCount; index += 1) {
        const mode = getBlockFixedMode(blocks[index]);
        if (mode === null) {
            continue;
        }
        hasAnyFixedBlock = true;
        if (mode === "top" && index + 1 > minAllowedGap) {
            minAllowedGap = index + 1;
        } else if (mode === "bottom" && index < maxAllowedGap) {
            maxAllowedGap = index;
        }
    }

    if (!enforced) {
        return {
            allowedGapRange: { max: blockCount, min: 0 },
            blockCount,
            defaultAppendGap: blockCount,
            enforced: false,
            entityFixedAll,
            hasAllowedGap: true,
            hasAnyFixedBlock,
            maxAllowedGap: blockCount,
            minAllowedGap: 0,
        };
    }

    const hasAllowedGap = !entityFixedAll && minAllowedGap <= maxAllowedGap;
    return {
        allowedGapRange: hasAllowedGap ? { max: maxAllowedGap, min: minAllowedGap } : null,
        blockCount,
        defaultAppendGap: hasAllowedGap ? maxAllowedGap : null,
        enforced: true,
        entityFixedAll,
        hasAllowedGap,
        hasAnyFixedBlock,
        maxAllowedGap,
        minAllowedGap,
    };
}

/**
 * Formats a recognized block `fixed` mode into Sentence-case UI badge text (`""` when unfixed).
 * @param {BlockFixedMode | null | undefined} fixedMode Block fixed mode.
 * @returns {string}
 */
export function formatBlockFixedLabel(fixedMode) {
    if (fixedMode === "top") {
        return "Pinned top";
    }
    if (fixedMode === "bottom") {
        return "Pinned bottom";
    }
    if (fixedMode === "lock") {
        return "Locked";
    }
    return "";
}

/**
 * Computes all visual Edit-mode structural action capabilities for `entity.blocks[blockIndex]`.
 * @param {NomEntity | null | undefined} entity Active root entity AST.
 * @param {number} blockIndex Zero-based block index.
 * @param {FixedBlockPolicy | null} [precomputedPolicy] Optional policy reused across a render pass.
 * @returns {BlockActionCapabilities}
 */
export function getBlockActionCapabilities(entity, blockIndex, precomputedPolicy = null) {
    const policy = precomputedPolicy ?? computeFixedBlockPolicy(entity);
    const blocks = Array.isArray(entity?.blocks) ? entity.blocks : [];
    const block =
        Number.isInteger(blockIndex) && blockIndex >= 0 && blockIndex < blocks.length
            ? blocks[blockIndex]
            : null;
    const isTemplate = !policy.enforced;
    const fixedMode = getBlockFixedMode(block);

    if (block === null) {
        return {
            canCut: false,
            canDelete: false,
            canDrag: false,
            canInsertAbove: false,
            canInsertBelow: false,
            canMoveDown: false,
            canMoveUp: false,
            canPinFromDocument: false,
            fixedMode: null,
            isEnforcedFixed: false,
            isTemplate,
        };
    }

    if (isTemplate) {
        return {
            canCut: true,
            canDelete: true,
            canDrag: policy.blockCount >= 2,
            canInsertAbove: true,
            canInsertBelow: true,
            canMoveDown: blockIndex < policy.blockCount - 1,
            canMoveUp: blockIndex > 0,
            canPinFromDocument: false,
            fixedMode,
            isEnforcedFixed: false,
            isTemplate: true,
        };
    }

    const isEnforcedFixed = policy.entityFixedAll || fixedMode !== null;
    const canInsertAbove =
        policy.hasAllowedGap &&
        blockIndex >= policy.minAllowedGap &&
        blockIndex <= policy.maxAllowedGap;
    const canInsertBelow =
        policy.hasAllowedGap &&
        blockIndex + 1 >= policy.minAllowedGap &&
        blockIndex + 1 <= policy.maxAllowedGap;
    const canMoveUp =
        !isEnforcedFixed &&
        policy.hasAllowedGap &&
        blockIndex > 0 &&
        blockIndex - 1 >= policy.minAllowedGap &&
        blockIndex - 1 <= policy.maxAllowedGap;
    const canMoveDown =
        !isEnforcedFixed &&
        policy.hasAllowedGap &&
        blockIndex < policy.blockCount - 1 &&
        blockIndex + 2 >= policy.minAllowedGap &&
        blockIndex + 2 <= policy.maxAllowedGap;
    const canDrag =
        !isEnforcedFixed &&
        policy.hasAllowedGap &&
        policy.blockCount >= 2 &&
        (policy.minAllowedGap < blockIndex || policy.maxAllowedGap > blockIndex + 1);

    return {
        canCut: !isEnforcedFixed,
        canDelete: !isEnforcedFixed,
        canDrag,
        canInsertAbove,
        canInsertBelow,
        canMoveDown,
        canMoveUp,
        canPinFromDocument: !policy.entityFixedAll && fixedMode === null,
        fixedMode,
        isEnforcedFixed,
        isTemplate: false,
    };
}

/**
 * Returns the recognized `STRAT-DOC-013` block `fixed` mode (`"top" | "bottom" | "lock"`) or `null`.
 * Unrecognized `fixed` values return `null` so unknown future extensions degrade gracefully.
 * @param {NomBlock | null | undefined} block Top-Level Block AST node.
 * @returns {BlockFixedMode | null}
 */
export function getBlockFixedMode(block) {
    const attributes = block?.attributes;
    if (!attributes || typeof attributes !== "object" || !Object.hasOwn(attributes, FIXED_ATTRIBUTE_KEY)) {
        return null;
    }
    const rawValue = attributes[FIXED_ATTRIBUTE_KEY];
    return typeof rawValue === "string" && BLOCK_FIXED_MODE_SET.has(/** @type {BlockFixedMode} */ (rawValue))
        ? /** @type {BlockFixedMode} */ (rawValue)
        : null;
}

/**
 * Returns `"all"` when `entity` declares `fixed=all`, otherwise `null`.
 * @param {NomEntity | null | undefined} entity Root entity AST node.
 * @returns {"all" | null}
 */
export function getEntityFixedMode(entity) {
    const attributes = entity?.attributes;
    if (!attributes || typeof attributes !== "object" || !Object.hasOwn(attributes, FIXED_ATTRIBUTE_KEY)) {
        return null;
    }
    return attributes[FIXED_ATTRIBUTE_KEY] === ENTITY_FIXED_ALL ? ENTITY_FIXED_ALL : null;
}

/**
 * Compares two optional header `attributes` maps for order-independent equality, treating `undefined`,
 * `null`, and empty `{}` as equal.
 * @param {Record<string, string> | null | undefined} left First attributes map.
 * @param {Record<string, string> | null | undefined} right Second attributes map.
 * @returns {boolean}
 */
export function headerAttributesEqual(left, right) {
    const leftEntries = collectSafeAttributeEntries(left);
    const rightEntries = collectSafeAttributeEntries(right);
    if (leftEntries.length !== rightEntries.length) {
        return false;
    }
    for (const [key, value] of leftEntries) {
        if (
            !right ||
            !Object.hasOwn(right, key) ||
            right[key] !== value
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Returns true when `entity` is a `template` blueprint entity (structurally unrestricted in Edit mode).
 * @param {NomEntity | null | undefined} entity Root entity AST node.
 * @returns {boolean}
 */
export function isTemplateEntity(entity) {
    return entity?.directive === "template";
}

/**
 * Merges `incomingAttributes` onto `targetEntity.attributes` in place (overwriting colliding keys,
 * preserving unrelated existing keys, and enforcing `NOM-VAL-002` `MAX_HEADER_ATTRIBUTES = 16`).
 * @param {NomEntity} targetEntity Mutable target entity AST node.
 * @param {Record<string, string> | null | undefined} incomingAttributes Source attributes to merge.
 * @param {{ excludeFixed?: boolean }} [options] Optional exclusion options.
 */
export function mergeEntityHeaderAttributes(targetEntity, incomingAttributes, options = {}) {
    const base = cloneHeaderAttributes(targetEntity.attributes) ?? {};
    const incoming = cloneHeaderAttributes(incomingAttributes, {
        stripFixed: Boolean(options.excludeFixed),
    });
    if (incoming !== null) {
        for (const [key, value] of Object.entries(incoming)) {
            defineSafeStringProperty(base, key, value);
        }
    }
    const keys = Object.keys(base);
    if (keys.length > MAX_HEADER_ATTRIBUTES) {
        throw new Error(
            `Header attributes must not exceed ${MAX_HEADER_ATTRIBUTES} entries.`
        );
    }
    if (keys.length > 0) {
        targetEntity.attributes = base;
    } else {
        delete targetEntity.attributes;
    }
}

/**
 * Resolves the default insertion gap for bottom-bar block addition and untargeted workspace paste
 * (`maxAllowedGap`, or `null` when zero insertion gaps are allowed).
 * @param {NomEntity | null | undefined} entity Active root entity AST.
 * @returns {number | null}
 */
export function resolveDefaultInsertGap(entity) {
    return computeFixedBlockPolicy(entity).defaultAppendGap;
}

/**
 * Sets or clears `block.attributes.fixed` on a mutable `NomBlock` AST node while preserving all
 * other header attributes and deleting `block.attributes` when empty. Returns `false` when adding
 * `fixed` would exceed `MAX_HEADER_ATTRIBUTES`.
 * @param {NomBlock} block Mutable Top-Level Block AST node.
 * @param {BlockFixedMode | null} nextMode New fixed mode (`null` to remove `fixed`).
 * @returns {boolean}
 */
export function setBlockFixedMode(block, nextMode) {
    if (nextMode !== null && !BLOCK_FIXED_MODE_SET.has(nextMode)) {
        return false;
    }
    const nextAttributes = cloneHeaderAttributes(block.attributes, { stripFixed: true }) ?? {};
    if (nextMode !== null) {
        if (Object.keys(nextAttributes).length >= MAX_HEADER_ATTRIBUTES) {
            return false;
        }
        defineSafeStringProperty(nextAttributes, FIXED_ATTRIBUTE_KEY, nextMode);
    }
    if (Object.keys(nextAttributes).length > 0) {
        block.attributes = nextAttributes;
    } else {
        delete block.attributes;
    }
    return true;
}

/**
 * Sets or clears `entity.attributes.fixed = "all"` on a mutable `NomEntity` AST node while preserving
 * all other header attributes and deleting `entity.attributes` when empty. Returns `false` when
 * adding `fixed` would exceed `MAX_HEADER_ATTRIBUTES`.
 * @param {NomEntity} entity Mutable root entity AST node.
 * @param {boolean} locked True to set `fixed=all`, false to remove `fixed`.
 * @returns {boolean}
 */
export function setEntityFixedAll(entity, locked) {
    const nextAttributes = cloneHeaderAttributes(entity.attributes, { stripFixed: true }) ?? {};
    if (locked) {
        if (Object.keys(nextAttributes).length >= MAX_HEADER_ATTRIBUTES) {
            return false;
        }
        defineSafeStringProperty(nextAttributes, FIXED_ATTRIBUTE_KEY, ENTITY_FIXED_ALL);
    }
    if (Object.keys(nextAttributes).length > 0) {
        entity.attributes = nextAttributes;
    } else {
        delete entity.attributes;
    }
    return true;
}

/**
 * Removes `fixed` (or only edge `fixed=top` / `fixed=bottom` when `edgeOnly` is true) from a
 * mutable `NomBlock` AST node while preserving all other attributes and omitting empty maps.
 * @param {NomBlock} block Mutable Top-Level Block AST node.
 * @param {{ edgeOnly?: boolean }} [options] Optional strip scope.
 */
export function stripFixedAttributeFromBlock(block, options = {}) {
    if (!block || typeof block !== "object" || !block.attributes) {
        return;
    }
    const cleaned = cloneHeaderAttributes(block.attributes, {
        stripEdgeFixed: Boolean(options.edgeOnly),
        stripFixed: !options.edgeOnly,
    });
    if (cleaned !== null) {
        block.attributes = cleaned;
    } else {
        delete block.attributes;
    }
}

/**
 * Collects safe own string entries from an optional header attributes map.
 * @param {Record<string, string> | null | undefined} attributes Candidate map.
 * @returns {Array<[string, string]>}
 */
function collectSafeAttributeEntries(attributes) {
    if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
        return [];
    }
    /** @type {Array<[string, string]>} */
    const entries = [];
    for (const [key, value] of Object.entries(attributes)) {
        if (!FORBIDDEN_ATTRIBUTE_KEYS.has(key) && typeof value === "string") {
            entries.push([key, value]);
        }
    }
    return entries;
}

/**
 * Defines a normal enumerable own data property without invoking prototype setters (`P-PROTO-SAFE`).
 * @param {Record<string, string>} target Target plain object.
 * @param {string} key Attribute key.
 * @param {string} value Attribute value.
 */
function defineSafeStringProperty(target, key, value) {
    Object.defineProperty(target, key, {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
    });
}
