// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free structured graph query parser, matcher, entity-field extractor, and dynamic
 * `selectFields` collector for the optional Core `app-graph` plugin.
 *
 * Supported query syntax (linear `O(L)` tokenizer, zero backtracking regexes):
 * - `tag:<prefix>` (hierarchical tag prefix)
 * - `path:<substring>` (relative path or folder substring)
 * - `directive:<name>` (entity directive substring or exact)
 * - `field:<name>` or `field:<name>=<value>` (entity-blind direct `.nom` field presence/match)
 * - `is:stub`, `is:orphan`, `is:invalid`, `is:warning`, `is:pinned`
 * - `degree:>N`, `degree:>=N`, `degree:<N`, `degree:<=N`, `degree:=N`, `degree:N`
 * - Leading `-` negation on any structured term or text phrase
 * - Quoted phrases (`"exact words"`, `field:status="in progress"`)
 */

/** @typedef {import("./graph_state.js").GraphColorGroupRule} GraphColorGroupRule */

/**
 * @typedef {{
 *   comparator?: "=" | "<" | "<=" | ">" | ">=",
 *   fieldName?: string,
 *   kind: "degree" | "directive" | "field" | "is" | "path" | "tag" | "text",
 *   negated: boolean,
 *   numericValue?: number,
 *   value: string,
 * }} GraphQueryTerm
 */

/**
 * @typedef {{
 *   isEmpty: boolean,
 *   referencedFields: Array<string>,
 *   terms: Array<GraphQueryTerm>,
 * }} ParsedGraphQuery
 */

export const MAX_DYNAMIC_SELECT_FIELDS = 64;
export const MAX_QUERY_LENGTH = 256;
export const MAX_QUERY_TERMS = 24;

const FIELD_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const IS_PREDICATES = new Set(["invalid", "orphan", "pinned", "stub", "warning"]);

/**
 * Collects the bounded, deduplicated `selectFields` list required by the current window state
 * (`"tags"` plus any lowercase `.nom` field names referenced by search, custom `field` groups,
 * or `colorBy === "field"`).
 * @param {{
 *   colorBy?: string,
 *   colorByField?: string,
 *   colorGroups?: ReadonlyArray<Pick<GraphColorGroupRule, "kind" | "value">>,
 *   searchQuery?: string,
 * }} windowState Active window state.
 * @returns {Array<string>}
 */
export function collectRequiredSelectFields(windowState) {
    /** @type {Set<string>} */
    const fieldSet = new Set(["tags"]);

    if (typeof windowState?.searchQuery === "string" && windowState.searchQuery.trim().length > 0) {
        const parsed = parseGraphSearchQuery(windowState.searchQuery);
        for (const fieldName of parsed.referencedFields) {
            if (fieldSet.size >= MAX_DYNAMIC_SELECT_FIELDS) {
                break;
            }
            fieldSet.add(fieldName);
        }
    }

    if (windowState?.colorBy === "field") {
        const normalizedColorField = normalizeNomFieldName(windowState.colorByField);
        if (normalizedColorField !== null && fieldSet.size < MAX_DYNAMIC_SELECT_FIELDS) {
            fieldSet.add(normalizedColorField);
        }
    }

    if (Array.isArray(windowState?.colorGroups)) {
        for (const rule of windowState.colorGroups) {
            if (fieldSet.size >= MAX_DYNAMIC_SELECT_FIELDS) {
                break;
            }
            if (rule?.kind !== "field") {
                continue;
            }
            const parsedFieldRule = parseFieldCriterionValue(rule.value);
            if (parsedFieldRule !== null) {
                fieldSet.add(parsedFieldRule.fieldName);
            }
        }
    }

    const extras = [...fieldSet].filter((name) => name !== "tags").sort();
    return ["tags", ...extras];
}

/**
 * Extracts a lowercase `fieldName -> string[]` lookup map from projected `NomField` entries.
 * @param {ReadonlyArray<NomField> | null | undefined} fields Projected direct entity fields.
 * @returns {Map<string, Array<string>>}
 */
export function extractNodeFieldMap(fields) {
    /** @type {Map<string, Array<string>>} */
    const map = new Map();
    if (!Array.isArray(fields) || fields.length === 0) {
        return map;
    }
    for (const field of fields) {
        if (!field || typeof field.name !== "string") {
            continue;
        }
        const fieldName = field.name.trim().toLowerCase();
        if (fieldName.length === 0 || !Array.isArray(field.arguments)) {
            continue;
        }
        let values = map.get(fieldName);
        if (!values) {
            values = [];
            map.set(fieldName, values);
        }
        for (const argument of field.arguments) {
            const text = extractArgumentValueText(argument).trim();
            if (text.length > 0) {
                values.push(text);
            }
        }
    }
    return map;
}

/**
 * Evaluates a `field` criterion (`fieldName` or `fieldName=value`) against a node's field map.
 * @param {ReadonlyMap<string, ReadonlyArray<string>>} fieldValuesByName Extracted node field map.
 * @param {string} criterionValue Normalized criterion (`"status"` or `"status=done"`).
 * @returns {boolean}
 */
export function matchesFieldCriterion(fieldValuesByName, criterionValue) {
    const parsed = parseFieldCriterionValue(criterionValue);
    if (parsed === null) {
        return false;
    }
    const values = fieldValuesByName.get(parsed.fieldName);
    if (!values || values.length === 0) {
        return false;
    }
    if (parsed.expectedValueLower === null) {
        return true;
    }
    for (const candidate of values) {
        if (candidate.toLowerCase() === parsed.expectedValueLower) {
            return true;
        }
    }
    return false;
}

/**
 * Evaluates a parsed structured search query against one enriched graph node (conjunctive AND
 * across all terms).
 * @param {{
 *   degree: number,
 *   directive: string,
 *   displayLabel: string,
 *   fieldValuesByName: ReadonlyMap<string, ReadonlyArray<string>>,
 *   folderPath: string,
 *   id: string,
 *   isOrphan: boolean,
 *   isStub: boolean,
 *   relativePath: string,
 *   tagsLower: ReadonlyArray<string>,
 *   validationErrorCount: number,
 *   validationWarningCount: number,
 * }} node Candidate graph node.
 * @param {ParsedGraphQuery} parsedQuery Parsed query from `parseGraphSearchQuery`.
 * @param {{ pinnedIds?: ReadonlySet<string> | null }} [options] Optional runtime flags.
 * @returns {boolean}
 */
export function matchesParsedGraphQuery(node, parsedQuery, options = {}) {
    if (!parsedQuery || parsedQuery.isEmpty) {
        return true;
    }
    const pinnedIds = options.pinnedIds ?? null;
    for (const term of parsedQuery.terms) {
        const matched = evaluateQueryTerm(node, term, pinnedIds);
        if (term.negated ? matched : !matched) {
            return false;
        }
    }
    return true;
}

/**
 * Normalizes and validates a lowercase `.nom` field identifier, returning `null` when invalid.
 * @param {unknown} rawName Candidate field name.
 * @returns {string | null}
 */
export function normalizeNomFieldName(rawName) {
    if (typeof rawName !== "string") {
        return null;
    }
    const normalized = rawName.trim().toLowerCase();
    return FIELD_NAME_PATTERN.test(normalized) ? normalized : null;
}

/**
 * Parses a `field` group rule value (`"status"` or `"status=done"`) into validated parts.
 * @param {unknown} rawValue Candidate rule value.
 * @returns {{ expectedValue: string | null, expectedValueLower: string | null, fieldName: string, normalized: string } | null}
 */
export function parseFieldCriterionValue(rawValue) {
    if (typeof rawValue !== "string") {
        return null;
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
        return null;
    }
    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex < 0) {
        const fieldName = normalizeNomFieldName(trimmed);
        if (fieldName === null) {
            return null;
        }
        return {
            expectedValue: null,
            expectedValueLower: null,
            fieldName,
            normalized: fieldName,
        };
    }
    const fieldName = normalizeNomFieldName(trimmed.slice(0, equalsIndex));
    if (fieldName === null) {
        return null;
    }
    const expectedValue = trimmed.slice(equalsIndex + 1).trim();
    if (expectedValue.length === 0) {
        return {
            expectedValue: null,
            expectedValueLower: null,
            fieldName,
            normalized: fieldName,
        };
    }
    return {
        expectedValue,
        expectedValueLower: expectedValue.toLowerCase(),
        fieldName,
        normalized: `${fieldName}=${expectedValue}`,
    };
}

/**
 * Parses a raw user search string into bounded structured terms and referenced `.nom` fields.
 * @param {unknown} rawQuery Raw search input text.
 * @returns {ParsedGraphQuery}
 */
export function parseGraphSearchQuery(rawQuery) {
    if (typeof rawQuery !== "string") {
        return { isEmpty: true, referencedFields: [], terms: [] };
    }
    const bounded = rawQuery.trim().slice(0, MAX_QUERY_LENGTH);
    if (bounded.length === 0) {
        return { isEmpty: true, referencedFields: [], terms: [] };
    }

    const rawTokens = tokenizeSearchInput(bounded);
    /** @type {Array<GraphQueryTerm>} */
    const terms = [];
    /** @type {Set<string>} */
    const referencedFields = new Set();

    for (const token of rawTokens) {
        if (terms.length >= MAX_QUERY_TERMS) {
            break;
        }
        const parsedTerm = parseSingleToken(token);
        if (parsedTerm === null) {
            continue;
        }
        terms.push(parsedTerm);
        if (
            parsedTerm.kind === "field" &&
            typeof parsedTerm.fieldName === "string" &&
            referencedFields.size < MAX_DYNAMIC_SELECT_FIELDS
        ) {
            referencedFields.add(parsedTerm.fieldName);
        }
    }

    return {
        isEmpty: terms.length === 0,
        referencedFields: [...referencedFields].sort(),
        terms,
    };
}

function evaluateQueryTerm(node, term, pinnedIds) {
    switch (term.kind) {
        case "tag": {
            const prefix = term.value;
            const prefixSlash = `${prefix}/`;
            for (const tagLower of node.tagsLower) {
                if (tagLower === prefix || tagLower.startsWith(prefixSlash)) {
                    return true;
                }
            }
            return false;
        }
        case "path": {
            const normalizedPath = node.relativePath.toLowerCase();
            const normalizedFolder = node.folderPath.toLowerCase();
            return normalizedPath.includes(term.value) || normalizedFolder.includes(term.value);
        }
        case "directive": {
            const directiveLower = node.directive.toLowerCase();
            return directiveLower === term.value || directiveLower.includes(term.value);
        }
        case "field": {
            if (!term.fieldName) {
                return false;
            }
            const values = node.fieldValuesByName.get(term.fieldName);
            if (!values || values.length === 0) {
                return false;
            }
            if (term.value.length === 0) {
                return true;
            }
            for (const candidate of values) {
                if (candidate.toLowerCase().includes(term.value)) {
                    return true;
                }
            }
            return false;
        }
        case "is": {
            if (term.value === "stub") {
                return node.isStub;
            }
            if (term.value === "orphan") {
                return node.isOrphan;
            }
            if (term.value === "invalid") {
                return node.validationErrorCount > 0;
            }
            if (term.value === "warning") {
                return node.validationWarningCount > 0;
            }
            if (term.value === "pinned") {
                return pinnedIds !== null && pinnedIds.has(node.id);
            }
            return false;
        }
        case "degree": {
            const target = term.numericValue ?? 0;
            if (term.comparator === ">") {
                return node.degree > target;
            }
            if (term.comparator === ">=") {
                return node.degree >= target;
            }
            if (term.comparator === "<") {
                return node.degree < target;
            }
            if (term.comparator === "<=") {
                return node.degree <= target;
            }
            return node.degree === target;
        }
        case "text": {
            const needle = term.value;
            if (
                node.displayLabel.toLowerCase().includes(needle) ||
                node.relativePath.toLowerCase().includes(needle) ||
                node.directive.toLowerCase().includes(needle)
            ) {
                return true;
            }
            for (const tagLower of node.tagsLower) {
                if (tagLower.includes(needle)) {
                    return true;
                }
            }
            for (const values of node.fieldValuesByName.values()) {
                for (const candidate of values) {
                    if (candidate.toLowerCase().includes(needle)) {
                        return true;
                    }
                }
            }
            return false;
        }
        default:
            return false;
    }
}

function extractArgumentValueText(argument) {
    if (typeof argument === "string") {
        return argument;
    }
    if (argument && typeof argument === "object") {
        const record = /** @type {Record<string, unknown>} */ (argument);
        if (typeof record.value === "string") {
            return record.value;
        }
        if (typeof record.raw === "string") {
            return record.raw;
        }
    }
    return "";
}

function parseDegreeToken(rawValue, negated) {
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
        return null;
    }
    /** @type {"=" | "<" | "<=" | ">" | ">="} */
    let comparator = "=";
    let digits = trimmed;
    if (trimmed.startsWith(">=")) {
        comparator = ">=";
        digits = trimmed.slice(2);
    } else if (trimmed.startsWith("<=")) {
        comparator = "<=";
        digits = trimmed.slice(2);
    } else if (trimmed.startsWith(">")) {
        comparator = ">";
        digits = trimmed.slice(1);
    } else if (trimmed.startsWith("<")) {
        comparator = "<";
        digits = trimmed.slice(1);
    } else if (trimmed.startsWith("=")) {
        comparator = "=";
        digits = trimmed.slice(1);
    }
    if (!/^\d{1,6}$/.test(digits)) {
        return null;
    }
    return {
        comparator,
        kind: /** @type {"degree"} */ ("degree"),
        negated,
        numericValue: Number.parseInt(digits, 10),
        value: trimmed,
    };
}

/**
 * Parses one bounded token into a typed `GraphQueryTerm`, or `null` if invalid/empty.
 * @param {string} rawToken Token text.
 * @returns {GraphQueryTerm | null}
 */
function parseSingleToken(rawToken) {
    let working = rawToken.trim();
    if (working.length === 0) {
        return null;
    }
    let negated = false;
    if (working.startsWith("-") && working.length > 1) {
        negated = true;
        working = working.slice(1);
    }
    if (working.startsWith('"') && working.endsWith('"') && working.length >= 2) {
        const unquoted = working.slice(1, -1).trim().toLowerCase();
        return unquoted.length > 0 ? { kind: "text", negated, value: unquoted } : null;
    }

    const colonIndex = working.indexOf(":");
    if (colonIndex > 0) {
        const prefix = working.slice(0, colonIndex).toLowerCase();
        const rawOperand = stripQuotes(working.slice(colonIndex + 1).trim());
        const operandLower = rawOperand.toLowerCase();

        if (prefix === "tag") {
            const cleanTag = operandLower.replace(/^#+/, "").replace(/\/+$/, "");
            return cleanTag.length > 0 ? { kind: "tag", negated, value: cleanTag } : null;
        }
        if (prefix === "path") {
            const cleanPath = operandLower.replace(/\\/g, "/");
            return cleanPath.length > 0 ? { kind: "path", negated, value: cleanPath } : null;
        }
        if (prefix === "directive") {
            return operandLower.length > 0
                ? { kind: "directive", negated, value: operandLower }
                : null;
        }
        if (prefix === "is") {
            return IS_PREDICATES.has(operandLower)
                ? { kind: "is", negated, value: operandLower }
                : null;
        }
        if (prefix === "degree") {
            return parseDegreeToken(operandLower, negated);
        }
        if (prefix === "field") {
            const equalsIndex = rawOperand.indexOf("=");
            if (equalsIndex < 0) {
                const fieldName = normalizeNomFieldName(rawOperand);
                return fieldName !== null
                    ? { fieldName, kind: "field", negated, value: "" }
                    : null;
            }
            const fieldName = normalizeNomFieldName(rawOperand.slice(0, equalsIndex));
            if (fieldName === null) {
                return null;
            }
            const expectedValue = stripQuotes(rawOperand.slice(equalsIndex + 1).trim()).toLowerCase();
            return { fieldName, kind: "field", negated, value: expectedValue };
        }
    }

    const textValue = stripQuotes(working).toLowerCase();
    return textValue.length > 0 ? { kind: "text", negated, value: textValue } : null;
}

function stripQuotes(value) {
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return value.slice(1, -1);
    }
    return value;
}

/**
 * Splits a search query string into whitespace-delimited tokens while keeping quoted substrings
 * (including `field:status="in progress"`) intact in a single linear `O(L)` pass.
 * @param {string} input Bounded query string.
 * @returns {Array<string>}
 */
function tokenizeSearchInput(input) {
    /** @type {Array<string>} */
    const tokens = [];
    let current = "";
    let inQuotes = false;

    for (let index = 0; index < input.length; index += 1) {
        const ch = input[index];
        if (ch === '"') {
            inQuotes = !inQuotes;
            current += ch;
            continue;
        }
        if (!inQuotes && (ch === " " || ch === "\t" || ch === "\n" || ch === "\r")) {
            if (current.length > 0) {
                tokens.push(current);
                current = "";
            }
            continue;
        }
        current += ch;
    }
    if (current.length > 0) {
        tokens.push(current);
    }
    return tokens;
}
