// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free lossless `NOM Base 1.0.0` AST accessors, `ActiveSchema` introspection/scaffolding,
 * Base62 ID allocation, and `STRAT-DOC-008` client-side template instantiation helpers.
 */

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE62_ENTITY_ID_PATTERN = /^[0-9A-Za-z]{10}$/;
const BLOCK_ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;
const DEFAULT_BLOCK_ID_LENGTH = 6;
const DIRECTIVE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_ADDRESS_BLOCK_DEPTH = 7;
const MAX_ID_ATTEMPTS = 1024;
const UNBIASED_BASE62_LIMIT = 248;

let fallbackEntropyCounter = 1;

/**
 * Allocates a fresh Base62 `<block_id>` unused by any live block (at any depth) or `deleted` tombstone.
 * @param {NomFile | null | undefined} file Enclosing `.nom` file AST.
 * @param {Set<string> | null} [extraUsedIds] Optional additional reserved IDs.
 * @returns {string}
 */
export function allocateBase62BlockId(file, extraUsedIds = null) {
    const usedIds = collectUsedBlockIds(file);
    if (extraUsedIds instanceof Set) {
        for (const existingId of extraUsedIds) {
            usedIds.add(existingId);
        }
    }
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
        const candidate = generateRandomBase62(DEFAULT_BLOCK_ID_LENGTH);
        if (!usedIds.has(candidate)) {
            return candidate;
        }
    }
    let fallbackIndex = usedIds.size + 1;
    while (usedIds.has(`b${fallbackIndex}`)) {
        fallbackIndex += 1;
    }
    return `b${fallbackIndex}`;
}

/**
 * Produces a deep mutable clone of any JSON-serializable `.nom` AST node or array.
 * @template T
 * @param {T} node Source `.nom` file, entity, block, or field node.
 * @returns {T}
 */
export function cloneNomAst(node) {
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
 * Builds a valid default `NomArgToken` for one `STRAT-RULESET 0.5.0` argument slot rule.
 * @param {ArgSlotRule} slot Argument slot rule descriptor.
 * @returns {NomArgToken}
 */
export function defaultArgTokenForSlot(slot) {
    const defaultValue = slot?.defaultValue ?? null;
    if (defaultValue !== null) {
        if (defaultValue.type === "string" || defaultValue.type === "url") {
            return { kind: "quoted", value: String(defaultValue.value ?? "") };
        }
        return { kind: "bare", value: String(defaultValue.value ?? "") };
    }
    const primitiveType = slot?.primitiveType ?? "string";
    if (primitiveType === "string") {
        return { kind: "quoted", value: "" };
    }
    if (primitiveType === "bool") {
        return { kind: "bare", value: "false" };
    }
    if (primitiveType === "int") {
        const minimum = slot?.intRange?.min ?? 0;
        return { kind: "bare", value: String(minimum) };
    }
    if (primitiveType === "float") {
        const minimum = slot?.floatRange?.min ?? 0;
        return { kind: "bare", value: String(minimum) };
    }
    if (primitiveType === "enum") {
        const firstValue = Array.isArray(slot?.enumValues) && slot.enumValues.length > 0
            ? slot.enumValues[0]
            : "value";
        return { kind: "bare", value: firstValue };
    }
    if (primitiveType === "date") {
        return { kind: "bare", value: "2026-01-01" };
    }
    if (primitiveType === "utc_timestamp") {
        return { kind: "bare", value: "2026-01-01T00:00:00Z" };
    }
    if (primitiveType === "semver") {
        return { kind: "bare", value: "0.1.0" };
    }
    if (primitiveType === "url") {
        return { kind: "quoted", value: "https://example.invalid" };
    }
    if (primitiveType === "entity_id" || primitiveType === "node_address") {
        return { kind: "bare", value: "0000000000" };
    }
    if (primitiveType === "ident") {
        return { kind: "bare", value: "value" };
    }
    return { kind: "quoted", value: "" };
}

/**
 * Resolves the highest-precedence `BlockRule` matching `(entityDirective, blockDirective)`.
 * Prefers explicit `appliesTo` over wildcard `*`.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string} entityDirective Enclosing root `<entity_directive>`.
 * @param {string} blockDirective Target Top-Level `<block_directive>`.
 * @returns {BlockRule | null}
 */
export function findBlockRule(schema, entityDirective, blockDirective) {
    if (!schema || !Array.isArray(schema.blockRules)) {
        return null;
    }
    /** @type {BlockRule | null} */
    let wildcardMatch = null;
    for (const rule of schema.blockRules) {
        if (!rule || rule.directive !== blockDirective) {
            continue;
        }
        if (matchesExplicitTarget(rule.appliesTo, entityDirective)) {
            return rule;
        }
        if (wildcardMatch === null && rule.appliesTo?.kind === "wildcard") {
            wildcardMatch = rule;
        }
    }
    return wildcardMatch;
}

/**
 * Returns every compiled `BlockRule` permitted inside `entityDirective`, obeying `blocksMode`
 * and `allowBlocks` when an `EntityRule` exists, deduplicated by `directive` (explicit > wildcard).
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string} entityDirective Enclosing root `<entity_directive>`.
 * @returns {Array<BlockRule>}
 */
export function findBlockRulesForEntity(schema, entityDirective) {
    if (!schema || !Array.isArray(schema.blockRules) || !entityDirective) {
        return [];
    }
    const entityRule = findEntityRule(schema, entityDirective);
    const closedAllowed =
        entityRule?.blocksMode === "closed"
            ? new Set((entityRule.allowBlocks ?? []).map((bound) => bound.directive))
            : null;

    /** @type {Map<string, { explicit: boolean, rule: BlockRule }>} */
    const chosen = new Map();
    for (const rule of schema.blockRules) {
        if (!rule || (closedAllowed !== null && !closedAllowed.has(rule.directive))) {
            continue;
        }
        const isExplicit = matchesExplicitTarget(rule.appliesTo, entityDirective);
        const isWildcard = rule.appliesTo?.kind === "wildcard";
        if (!isExplicit && !isWildcard) {
            continue;
        }
        const previous = chosen.get(rule.directive);
        if (!previous || (isExplicit && !previous.explicit)) {
            chosen.set(rule.directive, { explicit: isExplicit, rule });
        }
    }
    return Array.from(chosen.values(), (entry) => entry.rule);
}

/**
 * Resolves the compiled `EntityRule` matching root `entityDirective`, or `null` if unrecognized.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string} entityDirective Root `<entity_directive>` name.
 * @returns {EntityRule | null}
 */
export function findEntityRule(schema, entityDirective) {
    if (!schema || !Array.isArray(schema.entityRules) || !entityDirective) {
        return null;
    }
    for (const rule of schema.entityRules) {
        if (rule && rule.directive === entityDirective) {
            return rule;
        }
    }
    return null;
}

/**
 * Resolves the highest-precedence `SubBlockRule` matching `(parentRule, subBlockDirective)`.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {BlockRule | SubBlockRule | null | undefined} parentRule Enclosing parent block or sub-block rule.
 * @param {string} subBlockDirective Nested sub-block directive name.
 * @returns {SubBlockRule | null}
 */
export function findSubBlockRule(schema, parentRule, subBlockDirective) {
    if (!schema || !Array.isArray(schema.subBlockRules) || !parentRule || !subBlockDirective) {
        return null;
    }
    /** @type {SubBlockRule | null} */
    let wildcardMatch = null;
    for (const rule of schema.subBlockRules) {
        if (!rule || rule.directive !== subBlockDirective) {
            continue;
        }
        if (rule.isPluginPrivate && rule.namespace !== parentRule.namespace) {
            continue;
        }
        if (matchesExplicitTarget(rule.parents, parentRule.directive)) {
            return rule;
        }
        if (wildcardMatch === null && rule.parents?.kind === "wildcard") {
            wildcardMatch = rule;
        }
    }
    return wildcardMatch;
}

/**
 * Returns every compiled `SubBlockRule` permitted inside `parentRule`, obeying `subBlocksMode`
 * and `subBlockRefs`, deduplicated by `directive`.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {BlockRule | SubBlockRule | null | undefined} parentRule Enclosing parent rule.
 * @returns {Array<SubBlockRule>}
 */
export function findSubBlockRulesForParent(schema, parentRule) {
    if (!schema || !Array.isArray(schema.subBlockRules) || !parentRule) {
        return [];
    }
    const closedAllowed =
        parentRule.subBlocksMode === "closed"
            ? new Set((parentRule.subBlockRefs ?? []).map((bound) => bound.directive))
            : null;
    if (closedAllowed !== null && closedAllowed.size === 0) {
        return [];
    }

    /** @type {Map<string, { explicit: boolean, rule: SubBlockRule }>} */
    const chosen = new Map();
    for (const rule of schema.subBlockRules) {
        if (!rule || (closedAllowed !== null && !closedAllowed.has(rule.directive))) {
            continue;
        }
        if (rule.isPluginPrivate && rule.namespace !== parentRule.namespace) {
            continue;
        }
        const isExplicit = matchesExplicitTarget(rule.parents, parentRule.directive);
        const isWildcard = rule.parents?.kind === "wildcard";
        if (!isExplicit && !isWildcard) {
            continue;
        }
        const previous = chosen.get(rule.directive);
        if (!previous || (isExplicit && !previous.explicit)) {
            chosen.set(rule.directive, { explicit: isExplicit, rule });
        }
    }
    return Array.from(chosen.values(), (entry) => entry.rule);
}

/**
 * Formats a snake_case or kebab-case `.nom` directive name as a clean Sentence-case UI label.
 * @param {string | null | undefined} directive Lowercase `.nom` directive identifier.
 * @returns {string}
 */
export function formatDirectiveLabel(directive) {
    if (typeof directive !== "string" || directive.trim().length === 0) {
        return "Block";
    }
    const words = directive.trim().replace(/[_-]+/g, " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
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
 * Builds a `CreateEntityRequest` by instantiating `templateDetail` purely on the client side
 * (`STRAT-DOC-008`), allocating fresh Base62 IDs for every Top-Level Block and setting `template`.
 * @param {EntityDetail} templateDetail Loaded `.nom` template entity detail.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string} newTitle Filename-stem title for the new entity.
 * @param {string | null} [relativePath] Optional explicit relative vault `.nom` path.
 * @returns {CreateEntityRequest}
 */
export function instantiateTemplateRequest(templateDetail, schema, newTitle, relativePath = null) {
    const templateEntity = templateDetail.file.entity;
    const rawTargetDirective = getDirectFieldString(templateEntity.fields, "target_entity", "document");
    const targetDirective = isValidDirectiveName(rawTargetDirective) ? rawTargetDirective : "document";
    const targetRule = findEntityRule(schema, targetDirective);
    const fields = scaffoldFieldsFromRules(targetRule?.fields ?? []);

    if (targetDirective === "document") {
        setDirectField(fields, "template", [{ kind: "bare", value: templateEntity.id }]);
    }

    const templateTags = getEntityTags(templateEntity.fields);
    if (templateTags.length > 0) {
        setDirectField(
            fields,
            "tags",
            templateTags.map((tag) => ({ kind: "quoted", value: tag }))
        );
    }

    const allocatedIds = new Set();
    /** @type {Array<NomBlock>} */
    const blocks = [];
    for (const sourceBlock of templateEntity.blocks ?? []) {
        const cloned = cloneNomAst(sourceBlock);
        const freshId = allocateBase62BlockId(null, allocatedIds);
        allocatedIds.add(freshId);
        cloned.id = freshId;
        cloned.modified = null;
        blocks.push(cloned);
    }

    return {
        blocks,
        directive: targetDirective,
        fields,
        relativePath,
        title: newTitle,
    };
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
 * Returns true when `candidate` is a valid `NOM Base 1.0.0` lowercase `<directive_name>` or `<field_name>`.
 * @param {unknown} candidate Candidate directive string.
 * @returns {boolean}
 */
export function isValidDirectiveName(candidate) {
    return typeof candidate === "string" && DIRECTIVE_NAME_PATTERN.test(candidate);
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
    if (left === null || right === null || left === undefined || right === undefined) {
        return false;
    }
    return JSON.stringify(left) === JSON.stringify(right);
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
 * Scaffolds a new Top-Level or Nested `NomBlock` conforming to `blockRule` (or an empty block if unknown).
 * @param {BlockRule | SubBlockRule | null | undefined} blockRule Compiled block or sub-block rule.
 * @param {string} blockId Newly allocated unique `<block_id>`.
 * @param {string} [fallbackDirective] Directive name when `blockRule` is null.
 * @returns {NomBlock}
 */
export function scaffoldBlockFromRule(blockRule, blockId, fallbackDirective = "text") {
    const directive = blockRule?.directive ?? fallbackDirective;
    const directFields = scaffoldFieldsFromRules(blockRule?.fields ?? []);
    /** @type {Array<NomBlockMember>} */
    const children = directFields.map((field) => ({
        arguments: field.arguments,
        kind: "field",
        name: field.name,
    }));

    if (
        children.length === 0 &&
        blockRule?.anyField !== null &&
        blockRule?.anyField !== undefined
    ) {
        const starterArgs = scaffoldArgumentsForFieldRule(blockRule.anyField);
        children.push({
            arguments: starterArgs,
            kind: "field",
            name: "status",
        });
    } else if (
        children.length === 0 &&
        Array.isArray(blockRule?.fields) &&
        blockRule.fields.length === 1 &&
        blockRule.fields[0].maxOccurrences > 1
    ) {
        const repeatableRule = blockRule.fields[0];
        children.push({
            arguments: scaffoldArgumentsForFieldRule(repeatableRule),
            kind: "field",
            name: repeatableRule.name,
        });
    }

    return {
        children,
        directive,
        id: blockId,
        modified: null,
    };
}

/**
 * Scaffolds a `CreateEntityRequest` conforming to the active `EntityRule` for `directive`.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string} directive Target root `<entity_directive>`.
 * @param {string} title Filename-stem display title.
 * @param {string | null} [relativePath] Optional explicit vault-relative `.nom` path.
 * @returns {CreateEntityRequest}
 */
export function scaffoldEntityRequest(schema, directive, title, relativePath = null) {
    const entityRule = findEntityRule(schema, directive);
    const fields = scaffoldFieldsFromRules(entityRule?.fields ?? []);
    return {
        blocks: [],
        directive,
        fields,
        relativePath,
        title,
    };
}

/**
 * Scaffolds all required direct fields (`minOccurrences >= 1`) from an ordered list of `FieldRule`s.
 * @param {Array<FieldRule>} fieldRules Compiled direct field rules.
 * @returns {Array<NomField>}
 */
export function scaffoldFieldsFromRules(fieldRules) {
    /** @type {Array<NomField>} */
    const fields = [];
    for (const rule of fieldRules ?? []) {
        appendRequiredFieldOccurrences(fields, rule);
    }
    return fields;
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
 * Appends `rule.minOccurrences` scaffolded field statements into `fields`.
 * @param {Array<NomField>} fields Mutable output field list.
 * @param {FieldRule} rule Compiled field rule.
 */
function appendRequiredFieldOccurrences(fields, rule) {
    const requiredCount = Number.isSafeInteger(rule?.minOccurrences) ? rule.minOccurrences : 0;
    for (let count = 0; count < requiredCount; count += 1) {
        fields.push({
            arguments: scaffoldArgumentsForFieldRule(rule),
            name: rule.name,
        });
    }
}

/**
 * Consumes unbiased random bytes (`< 248`) from `buffer` into Base62 characters up to `length`.
 * @param {Uint8Array} buffer Random byte buffer.
 * @param {number} length Target output length.
 * @param {string} current Current accumulated string.
 * @returns {string}
 */
function appendUnbiasedBase62Bytes(buffer, length, current) {
    let output = current;
    for (let index = 0; index < buffer.length && output.length < length; index += 1) {
        if (buffer[index] < UNBIASED_BASE62_LIMIT) {
            output += BASE62_ALPHABET[buffer[index] % 62];
        }
    }
    return output;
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

/**
 * Generates an unbiased random Base62 string of `length` characters using `crypto.getRandomValues`
 * when available or a deterministic entropy fallback.
 * @param {number} length Required character count.
 * @returns {string}
 */
function generateRandomBase62(length) {
    const cryptoApi = globalThis.crypto;
    let output = "";
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const buffer = new Uint8Array(length * 2);
        while (output.length < length) {
            cryptoApi.getRandomValues(buffer);
            output = appendUnbiasedBase62Bytes(buffer, length, output);
        }
        return output;
    }
    let seed = (Date.now() ^ (fallbackEntropyCounter * 2654435761)) >>> 0;
    fallbackEntropyCounter += 1;
    while (output.length < length) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        output += BASE62_ALPHABET[seed % 62];
    }
    return output;
}

/**
 * Returns true when `selector` is an explicit directive list containing `directive`.
 * @param {TargetSelector | null | undefined} selector Target selector DTO.
 * @param {string} directive Candidate directive name.
 * @returns {boolean}
 */
function matchesExplicitTarget(selector, directive) {
    return (
        selector?.kind === "explicit" &&
        Array.isArray(selector.directives) &&
        selector.directives.includes(directive)
    );
}

/**
 * Builds the minimum required argument token list for one `FieldRule` or `WildcardFieldRule`.
 * @param {FieldRule | WildcardFieldRule} rule Compiled field rule.
 * @returns {Array<NomArgToken>}
 */
function scaffoldArgumentsForFieldRule(rule) {
    /** @type {Array<NomArgToken>} */
    const tokens = [];
    for (const slot of rule?.fixedArgs ?? []) {
        if (!slot.optional) {
            tokens.push(defaultArgTokenForSlot(slot));
        }
    }
    const restSlot = rule?.restArg ?? null;
    if (restSlot !== null) {
        const minimumRest = Number.isSafeInteger(restSlot.minArgs) ? restSlot.minArgs : 0;
        for (let count = 0; count < minimumRest; count += 1) {
            tokens.push(defaultArgTokenForSlot(restSlot));
        }
    }
    if (tokens.length === 0) {
        tokens.push({ kind: "quoted", value: "" });
    }
    return tokens;
}
