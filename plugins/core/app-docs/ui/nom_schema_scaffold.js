// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure `ActiveSchema` introspection, Base62 ID allocation, rule-driven `.nom` scaffolding,
 * and `STRAT-DOC-008` client-side template instantiation helpers.
 */

import {
    cloneNomAst,
    collectUsedBlockIds,
    getDirectFieldString,
    getEntityTags,
    isValidDirectiveName,
    setDirectField,
} from "./nom_ast_queries.js";

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DEFAULT_BLOCK_ID_LENGTH = 6;
const DEFAULT_NON_EMPTY_PLACEHOLDER = "value";
const MAX_ID_ATTEMPTS = 1024;
const MAX_PLACEHOLDER_STRING_LENGTH = 65_534;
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
        return { kind: "quoted", value: buildDefaultStringPlaceholder(slot?.lengthRange ?? null) };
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
        const firstValue =
            Array.isArray(slot?.enumValues) && slot.enumValues.length > 0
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
 * Returns every compiled `BlockRule` permitted for a template authoring entity, combining rules
 * permitted on `"template"` with rules permitted on the template's `target_entity` directive.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {NomEntity | null | undefined} entity Active entity AST node.
 * @returns {Array<BlockRule>}
 */
export function findBlockRulesForEntityNode(schema, entity) {
    if (!entity?.directive) {
        return [];
    }
    if (entity.directive !== "template") {
        return findBlockRulesForEntity(schema, entity.directive);
    }
    const targetDirective = getDirectFieldString(entity.fields, "target_entity", "document");
    const combined = new Map();
    for (const rule of findBlockRulesForEntity(schema, targetDirective)) {
        combined.set(rule.directive, rule);
    }
    for (const rule of findBlockRulesForEntity(schema, "template")) {
        if (!combined.has(rule.directive)) {
            combined.set(rule.directive, rule);
        }
    }
    return [...combined.values()];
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

    const supportsTemplateProvenance =
        targetDirective === "document" ||
        (targetRule?.fields ?? []).some(
            (fieldRule) =>
                fieldRule?.name === "template" &&
                fieldRule.fixedArgs?.[0]?.primitiveType === "entity_id"
        );
    if (supportsTemplateProvenance) {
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
    } else {
        const starterRepeatable = findStarterRepeatableFieldRule(blockRule, children.length === 0);
        if (starterRepeatable !== null) {
            children.push({
                arguments: scaffoldArgumentsForFieldRule(starterRepeatable),
                kind: "field",
                name: starterRepeatable.name,
            });
        }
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
 * Builds a bounded placeholder string satisfying `lengthRange.min` and `lengthRange.max` when `min > 0`.
 * @param {LengthRange | null} lengthRange Optional compiled string length bounds.
 * @returns {string}
 */
function buildDefaultStringPlaceholder(lengthRange) {
    const minLength =
        Number.isSafeInteger(lengthRange?.min) && lengthRange.min > 0
            ? Math.min(lengthRange.min, MAX_PLACEHOLDER_STRING_LENGTH)
            : 0;
    if (minLength === 0) {
        return "";
    }
    const maxLength =
        Number.isSafeInteger(lengthRange?.max) && lengthRange.max >= minLength
            ? Math.min(lengthRange.max, MAX_PLACEHOLDER_STRING_LENGTH)
            : minLength;
    if (
        DEFAULT_NON_EMPTY_PLACEHOLDER.length >= minLength &&
        DEFAULT_NON_EMPTY_PLACEHOLDER.length <= maxLength
    ) {
        return DEFAULT_NON_EMPTY_PLACEHOLDER;
    }
    if (minLength < DEFAULT_NON_EMPTY_PLACEHOLDER.length) {
        return DEFAULT_NON_EMPTY_PLACEHOLDER.slice(0, minLength);
    }
    return "x".repeat(minLength);
}

/**
 * Returns the single optional repeatable field rule eligible for a starter row when scaffolding a
 * newly added block (such as `checklist.item` or `list.item` whose fixed slots all declare defaults).
 * @param {BlockRule | SubBlockRule | null | undefined} blockRule Compiled block or sub-block rule.
 * @param {boolean} hasNoRequiredFields True when zero required fields were scaffolded.
 * @returns {FieldRule | null}
 */
function findStarterRepeatableFieldRule(blockRule, hasNoRequiredFields) {
    const fields = blockRule?.fields;
    if (!Array.isArray(fields) || fields.length === 0) {
        return null;
    }
    if (hasNoRequiredFields && fields.length === 1 && fields[0].maxOccurrences > 1) {
        return fields[0];
    }
    /** @type {FieldRule | null} */
    let candidate = null;
    for (const fieldRule of fields) {
        if (!fieldRule || fieldRule.minOccurrences > 0 || fieldRule.maxOccurrences <= 1) {
            continue;
        }
        if (candidate !== null) {
            return null;
        }
        candidate = fieldRule;
    }
    if (
        candidate === null ||
        candidate.restArg !== null ||
        !Array.isArray(candidate.fixedArgs) ||
        candidate.fixedArgs.length === 0
    ) {
        return null;
    }
    const allHaveDefaults = candidate.fixedArgs.every(
        (slot) => slot.optional || (slot.defaultValue !== null && slot.defaultValue !== undefined)
    );
    return allHaveDefaults ? candidate : null;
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
