// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free lossless `NOM Base 1.0.0` AST query, mutation, identifier, and address helpers.
 */

const BASE62_ENTITY_ID_PATTERN = /^[0-9A-Za-z]{10}$/;
const BLOCK_ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;
const DIRECTIVE_SEGMENT_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
const MAX_ADDRESS_BLOCK_DEPTH = 7;
const MAX_DIRECTIVE_LENGTH = 64;

export const MAX_ENTITY_ALIAS_SCALARS = 128;
export const MAX_ENTITY_ALIASES = 64;

/**
 * Produces a deep mutable clone of any JSON-serializable `.nom` AST node or array.
 * @template T
 * @param {T} node Source `.nom` file, entity, block, or field node.
 * @returns {T}
 */
export function cloneNomAst(node) {
    if (typeof globalThis.structuredClone === "function") {
        try {
            return globalThis.structuredClone(node);
        } catch {
            // Fall through to JSON serialization when callers pass non-cloneable test stubs.
        }
    }
    return JSON.parse(JSON.stringify(node));
}

/**
 * Collects every live `<block_id>` (at any depth) and every `deleted` tombstone ID in `file`.
 * @param {NomFile | null | undefined} file Source `.nom` file AST.
 * @returns {Set<string>}
 */
export function collectUsedBlockIds(file) {
    /** @type {Set<string>} */
    const usedIds = new Set();
    if (!file || typeof file !== "object") {
        return usedIds;
    }
    for (const record of file.deleted ?? []) {
        if (typeof record?.blockId === "string" && record.blockId.length > 0) {
            usedIds.add(record.blockId);
        }
    }
    const stack = [...(file.entity?.blocks ?? [])];
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current) {
            continue;
        }
        if (typeof current.id === "string" && current.id.length > 0) {
            usedIds.add(current.id);
        }
        enqueueChildSubBlocks(current, stack);
    }
    return usedIds;
}

/**
 * Formats a snake_case, kebab-case, or `::`-qualified `.nom` directive name as a clean Sentence-case UI label.
 * @param {string | null | undefined} directive Lowercase `.nom` directive identifier.
 * @returns {string}
 */
export function formatDirectiveLabel(directive) {
    if (typeof directive !== "string" || directive.trim().length === 0) {
        return "Block";
    }
    const words = directive.trim().replace(/::|[_-]+/g, " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Formats a possibly `<namespace>::<local>` plugin directive as a clean UI label, stripping the
 * non-core namespace prefix when unique and appending ` (${namespace})` only on collisions.
 * @param {string | null | undefined} directive Lowercase `.nom` directive identifier.
 * @param {string | null | undefined} [namespace] Owning ruleset namespace (`"core"` or `<plugin_id>`).
 * @param {boolean} [disambiguate] True when multiple active rules share the same local label.
 * @returns {string}
 */
export function formatNamespacedDirectiveLabel(directive, namespace = null, disambiguate = false) {
    if (typeof directive !== "string" || directive.trim().length === 0) {
        return "Block";
    }
    const trimmed = directive.trim();
    const ns = typeof namespace === "string" ? namespace.trim() : "";
    if (ns.length > 0 && ns !== "core" && trimmed.startsWith(`${ns}::`)) {
        const localPart = trimmed.slice(ns.length + 2);
        if (localPart.length > 0) {
            const baseLabel = formatDirectiveLabel(localPart);
            return disambiguate ? `${baseLabel} (${ns})` : baseLabel;
        }
    }
    return formatDirectiveLabel(trimmed);
}

/**
 * Returns every direct `field` member of `block` in declaration order.
 * @param {NomBlock | null | undefined} block Target block AST node.
 * @returns {Array<NomField>}
 */
export function getBlockDirectFields(block) {
    /** @type {Array<NomField>} */
    const fields = [];
    for (const member of block?.children ?? []) {
        if (member?.kind === "field") {
            fields.push(member);
        }
    }
    return fields;
}

/**
 * Returns the first direct field named `fieldName` inside `block`, or `null`.
 * @param {NomBlock | null | undefined} block Target block AST node.
 * @param {string} fieldName Target `<field_name>`.
 * @returns {NomField | null}
 */
export function getBlockField(block, fieldName) {
    for (const member of block?.children ?? []) {
        if (member?.kind === "field" && member.name === fieldName) {
            return member;
        }
    }
    return null;
}

/**
 * Reads a boolean direct field value inside `block`, returning `fallback` when absent or invalid.
 * @param {NomBlock | null | undefined} block Target block AST node.
 * @param {string} fieldName Target `<field_name>`.
 * @param {boolean} fallback Default boolean value.
 * @returns {boolean}
 */
export function getBlockFieldBool(block, fieldName, fallback) {
    const field = getBlockField(block, fieldName);
    const token = field?.arguments?.[0] ?? null;
    if (token?.value === "true") {
        return true;
    }
    if (token?.value === "false") {
        return false;
    }
    return fallback;
}

/**
 * Reads an integer direct field value inside `block`, returning `fallback` when absent or non-integer.
 * @param {NomBlock | null | undefined} block Target block AST node.
 * @param {string} fieldName Target `<field_name>`.
 * @param {number} fallback Default integer value.
 * @returns {number}
 */
export function getBlockFieldInt(block, fieldName, fallback) {
    const field = getBlockField(block, fieldName);
    const raw = field?.arguments?.[0]?.value ?? "";
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) && String(parsed) === raw ? parsed : fallback;
}

/**
 * Reads the first argument string value of a direct field inside `block`, returning `fallback` when absent.
 * @param {NomBlock | null | undefined} block Target block AST node.
 * @param {string} fieldName Target `<field_name>`.
 * @param {string} [fallback] Default string value.
 * @returns {string}
 */
export function getBlockFieldString(block, fieldName, fallback = "") {
    const field = getBlockField(block, fieldName);
    const token = field?.arguments?.[0] ?? null;
    return typeof token?.value === "string" ? token.value : fallback;
}

/**
 * Returns every direct field named `fieldName` inside `block` in declaration order.
 * @param {NomBlock | null | undefined} block Target block AST node.
 * @param {string} fieldName Target `<field_name>`.
 * @returns {Array<NomField>}
 */
export function getBlockFieldsByName(block, fieldName) {
    /** @type {Array<NomField>} */
    const matches = [];
    for (const member of block?.children ?? []) {
        if (member?.kind === "field" && member.name === fieldName) {
            matches.push(member);
        }
    }
    return matches;
}

/**
 * Returns every direct nested `sub_block` member of `block` in declaration order.
 * @param {NomBlock | null | undefined} block Target block AST node.
 * @returns {Array<NomBlock>}
 */
export function getBlockSubBlocks(block) {
    /** @type {Array<NomBlock>} */
    const subBlocks = [];
    for (const member of block?.children ?? []) {
        if (member?.kind === "sub_block") {
            subBlocks.push(member);
        }
    }
    return subBlocks;
}

/**
 * Returns the first direct field named `fieldName` inside `fields`, or `null`.
 * @param {Array<NomField> | null | undefined} fields Direct entity or summary field list.
 * @param {string} fieldName Target `<field_name>`.
 * @returns {NomField | null}
 */
export function getDirectField(fields, fieldName) {
    for (const field of fields ?? []) {
        if (field?.name === fieldName) {
            return field;
        }
    }
    return null;
}

/**
 * Reads the first argument string value of `fieldName` inside `fields`, returning `fallback` if absent.
 * @param {Array<NomField> | null | undefined} fields Direct entity or summary field list.
 * @param {string} fieldName Target `<field_name>`.
 * @param {string} [fallback] Fallback string.
 * @returns {string}
 */
export function getDirectFieldString(fields, fieldName, fallback = "") {
    const field = getDirectField(fields, fieldName);
    const token = field?.arguments?.[0] ?? null;
    return typeof token?.value === "string" ? token.value : fallback;
}

/**
 * Extracts ordered string aliases from a direct `aliases` field on an entity or summary.
 * @param {Array<NomField> | null | undefined} fields Direct entity or summary field list.
 * @returns {Array<string>}
 */
export function getEntityAliases(fields) {
    const field = getDirectField(fields, "aliases");
    if (!field || !Array.isArray(field.arguments)) {
        return [];
    }
    const aliases = [];
    for (const token of field.arguments) {
        if (typeof token?.value === "string" && token.value.length > 0) {
            aliases.push(token.value);
        }
    }
    return aliases;
}

/**
 * Extracts ordered string tags from a direct `tags` field on an entity or summary.
 * @param {Array<NomField> | null | undefined} fields Direct entity or summary field list.
 * @returns {Array<string>}
 */
export function getEntityTags(fields) {
    const field = getDirectField(fields, "tags");
    if (!field || !Array.isArray(field.arguments)) {
        return [];
    }
    const tags = [];
    for (const token of field.arguments) {
        if (typeof token?.value === "string" && token.value.length > 0) {
            tags.push(token.value);
        }
    }
    return tags;
}

/**
 * Returns true when `candidate` is a valid `NOM-ID-002` block identifier (`1..=64` safe ASCII chars).
 * @param {unknown} candidate Candidate block identifier string.
 * @returns {boolean}
 */
export function isValidBlockId(candidate) {
    return typeof candidate === "string" && BLOCK_ID_PATTERN.test(candidate);
}

/**
 * Returns true when `candidate` is a valid `NOM Base 1.0.0` (`NOM-LEX-003`) `<directive_name>` or
 * `<field_name>` (`<seg>` or `<seg>::<seg>`, `1..=64` ASCII bytes, `<seg> = [a-zA-Z_][a-zA-Z0-9_-]*`).
 * @param {unknown} candidate Candidate directive string.
 * @returns {boolean}
 */
export function isValidDirectiveName(candidate) {
    if (
        typeof candidate !== "string" ||
        candidate.length === 0 ||
        candidate.length > MAX_DIRECTIVE_LENGTH
    ) {
        return false;
    }
    const separatorIndex = candidate.indexOf("::");
    if (separatorIndex === -1) {
        return DIRECTIVE_SEGMENT_PATTERN.test(candidate);
    }
    const namespacePart = candidate.slice(0, separatorIndex);
    const localPart = candidate.slice(separatorIndex + 2);
    return (
        DIRECTIVE_SEGMENT_PATTERN.test(namespacePart) && DIRECTIVE_SEGMENT_PATTERN.test(localPart)
    );
}

/**
 * Returns true when `candidate` is a strict `NOM-ID-001` 10-character Base62 `<entity_id>`.
 * @param {unknown} candidate Candidate entity identifier string.
 * @returns {boolean}
 */
export function isValidEntityId(candidate) {
    return typeof candidate === "string" && BASE62_ENTITY_ID_PATTERN.test(candidate);
}

/**
 * Returns true when two `.nom` AST nodes are structurally identical.
 * @param {unknown} left First AST node.
 * @param {unknown} right Second AST node.
 * @returns {boolean}
 */
export function nomAstEqual(left, right) {
    if (left === right) {
        return true;
    }
    if (
        left === null ||
        right === null ||
        typeof left !== "object" ||
        typeof right !== "object"
    ) {
        return false;
    }

    const leftIsArray = Array.isArray(left);
    if (leftIsArray !== Array.isArray(right)) {
        return false;
    }
    if (leftIsArray) {
        const rightArray = /** @type {Array<unknown>} */ (right);
        if (left.length !== rightArray.length) {
            return false;
        }
        for (let index = 0; index < left.length; index += 1) {
            if (!nomAstEqual(left[index], rightArray[index])) {
                return false;
            }
        }
        return true;
    }

    const leftObj = /** @type {Record<string, unknown>} */ (left);
    const rightObj = /** @type {Record<string, unknown>} */ (right);
    const leftKeys = Object.keys(leftObj);
    let leftDefinedCount = 0;
    for (let index = 0; index < leftKeys.length; index += 1) {
        const key = leftKeys[index];
        const leftValue = leftObj[key];
        if (leftValue === undefined) {
            continue;
        }
        leftDefinedCount += 1;
        if (!Object.hasOwn(rightObj, key) || !nomAstEqual(leftValue, rightObj[key])) {
            return false;
        }
    }
    const rightKeys = Object.keys(rightObj);
    let rightDefinedCount = 0;
    for (let index = 0; index < rightKeys.length; index += 1) {
        if (rightObj[rightKeys[index]] !== undefined) {
            rightDefinedCount += 1;
        }
    }
    return leftDefinedCount === rightDefinedCount;
}

/**
 * Parses a canonical `NOM-ADDR-001` node address (`<entity_id>[:<block_id>]*`, depth `0..=7`).
 * Returns `null` on any invalid segment or excessive depth.
 * @param {unknown} address Candidate canonical address string.
 * @returns {{ blockPath: string | null, entityId: string, segments: Array<string> } | null}
 */
export function parseNodeAddress(address) {
    if (typeof address !== "string" || address.length === 0) {
        return null;
    }
    const segments = address.split(":");
    if (segments.length === 0 || segments.length - 1 > MAX_ADDRESS_BLOCK_DEPTH) {
        return null;
    }
    const entityId = segments[0];
    if (!isValidEntityId(entityId)) {
        return null;
    }
    for (let index = 1; index < segments.length; index += 1) {
        if (!isValidBlockId(segments[index])) {
            return null;
        }
    }
    return {
        blockPath: segments.length > 1 ? segments.slice(1).join(":") : null,
        entityId,
        segments,
    };
}

/**
 * Removes every direct field named `fieldName` from `block.children`, preserving all other members.
 * @param {NomBlock} block Mutable target block AST node.
 * @param {string} fieldName Field name to remove.
 */
export function removeBlockDirectField(block, fieldName) {
    block.children = (block.children ?? []).filter(
        (member) => !(member?.kind === "field" && member.name === fieldName)
    );
}

/**
 * Removes every direct field named `fieldName` from `fields` in place.
 * @param {Array<NomField>} fields Mutable direct field array.
 * @param {string} fieldName Field name to remove.
 */
export function removeDirectField(fields, fieldName) {
    for (let index = fields.length - 1; index >= 0; index -= 1) {
        if (fields[index]?.name === fieldName) {
            fields.splice(index, 1);
        }
    }
}

/**
 * Updates the first direct field named `fieldName` inside `block.children` in place, or appends it
 * without touching any other fields or nested sub-blocks (`NOM-EXT-001`).
 * @param {NomBlock} block Mutable target block AST node.
 * @param {string} fieldName Target `<field_name>`.
 * @param {Array<NomArgToken>} argumentTokens Ordered replacement argument tokens.
 */
export function setBlockDirectField(block, fieldName, argumentTokens) {
    if (!Array.isArray(block.children)) {
        block.children = [];
    }
    for (const member of block.children) {
        if (member?.kind === "field" && member.name === fieldName) {
            member.arguments = argumentTokens;
            return;
        }
    }
    block.children.push({
        arguments: argumentTokens,
        kind: "field",
        name: fieldName,
    });
}

/**
 * Updates the first direct field named `fieldName` inside `fields` in place, or appends it.
 * @param {Array<NomField>} fields Mutable direct field list.
 * @param {string} fieldName Target `<field_name>`.
 * @param {Array<NomArgToken>} argumentTokens Ordered replacement argument tokens.
 */
export function setDirectField(fields, fieldName, argumentTokens) {
    for (const field of fields) {
        if (field?.name === fieldName) {
            field.arguments = argumentTokens;
            return;
        }
    }
    fields.push({ arguments: argumentTokens, name: fieldName });
}

/**
 * Updates or removes the direct `aliases` field on `entity` while preserving all other fields.
 * Trims entries, deduplicates case-insensitively (preserving first-seen casing), caps at
 * `MAX_ENTITY_ALIASES`, and removes the `aliases` field when empty (`NOM-GRAM-001`).
 * @param {NomEntity} entity Mutable root entity node.
 * @param {Array<string>} aliases Ordered alternate lookup names.
 */
export function setEntityAliases(entity, aliases) {
    if (!Array.isArray(entity.fields)) {
        entity.fields = [];
    }
    const cleaned = [];
    const seenLower = new Set();
    for (const rawAlias of aliases ?? []) {
        if (cleaned.length >= MAX_ENTITY_ALIASES) {
            break;
        }
        const trimmed = String(rawAlias ?? "").trim();
        if (trimmed.length === 0) {
            continue;
        }
        const folded = trimmed.toLowerCase();
        if (seenLower.has(folded)) {
            continue;
        }
        seenLower.add(folded);
        cleaned.push(trimmed);
    }
    if (cleaned.length === 0) {
        removeDirectField(entity.fields, "aliases");
        return;
    }
    setDirectField(
        entity.fields,
        "aliases",
        cleaned.map((alias) => ({ kind: "quoted", value: alias }))
    );
}

/**
 * Updates or removes the direct `tags` field on `entity` while preserving all other fields.
 * @param {NomEntity} entity Mutable root entity node.
 * @param {Array<string>} tags Ordered unique tag strings.
 */
export function setEntityTags(entity, tags) {
    if (!Array.isArray(entity.fields)) {
        entity.fields = [];
    }
    const cleaned = [];
    const seen = new Set();
    for (const rawTag of tags ?? []) {
        const trimmed = String(rawTag ?? "").trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
            seen.add(trimmed);
            cleaned.push(trimmed);
        }
    }
    if (cleaned.length === 0) {
        removeDirectField(entity.fields, "tags");
        return;
    }
    setDirectField(
        entity.fields,
        "tags",
        cleaned.map((tag) => ({ kind: "quoted", value: tag }))
    );
}

/**
 * Pushes direct nested sub-blocks of `block` onto `stack` for iterative traversal.
 * @param {NomBlock} block Current block node.
 * @param {Array<NomBlock>} stack Traversal stack.
 */
function enqueueChildSubBlocks(block, stack) {
    for (const member of block.children ?? []) {
        if (member?.kind === "sub_block") {
            stack.push(member);
        }
    }
}
