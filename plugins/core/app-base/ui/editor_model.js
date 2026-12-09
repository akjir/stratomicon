// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free editing, inline formatting, canonical `NOM-ADDR-001` autocomplete matching,
 * heading numbering, and Layer 1 `.nom` AST validation helpers.
 */

import { validateNomStringControl } from "./block_ui_helpers.js";
import {
    allocateBase62BlockId,
    cloneNomAst,
    findBlockRule,
    getBlockFieldBool,
    getBlockFieldInt,
    isValidBlockId,
    isValidDirectiveName,
    nomAstEqual,
    scaffoldBlockFromRule,
} from "./nom_ast_helpers.js";
import {
    hasInvalidPathSegmentCharacter,
    isWindowsReservedDeviceName,
} from "./workspace_helpers.js";

export const MAX_HEADING_LEVEL = 6;
export const MAX_NUMBERED_HEADING_LEVEL = 3;
export const MIN_HEADING_LEVEL = 1;

const BACKSLASH_PATTERN = /\\/g;
const DEFAULT_AUTOCOMPLETE_LIMIT = 8;
const INLINE_FORMAT_SPECS = new Map([
    ["bold", { delimiter: "**", placeholder: "bold" }],
    ["code", { delimiter: "`", placeholder: "code" }],
    ["italic", { delimiter: "*", placeholder: "italic" }],
]);
const LEADING_HASH_PATTERN = /^#+/;
const MAX_ENTITY_FILENAME_TITLE_BYTES = 200;
const TRIM_EDGE_SLASHES_PATTERN = /^\/+|\/+$/g;

/**
 * Applies minimal `.nom` inline formatting (`bold`, `italic`, `code`, or `link`) to a text range.
 * Toggles delimiters off when the active selection is already wrapped by matching markers.
 * @param {string} text Current raw field text.
 * @param {number} rawSelectionStart Selection start index.
 * @param {number} rawSelectionEnd Selection end index.
 * @param {"bold" | "code" | "italic" | "link"} formatKind Inline formatting action.
 * @returns {{ selectionEnd: number, selectionStart: number, text: string }}
 */
export function applyInlineFormat(text, rawSelectionStart, rawSelectionEnd, formatKind) {
    const source = typeof text === "string" ? text : "";
    const start = clampOffset(rawSelectionStart, source.length);
    const end = Math.max(start, clampOffset(rawSelectionEnd, source.length));

    if (formatKind === "link") {
        const selectedText = source.slice(start, end);
        const token = selectedText.length > 0 ? `[[${selectedText}` : "[[";
        const nextText = `${source.slice(0, start)}${token}${source.slice(end)}`;
        const nextCursor = start + token.length;
        return {
            selectionEnd: nextCursor,
            selectionStart: nextCursor,
            text: nextText,
        };
    }

    const spec = INLINE_FORMAT_SPECS.get(formatKind);
    if (!spec) {
        return {
            selectionEnd: end,
            selectionStart: start,
            text: source,
        };
    }

    const delimiter = spec.delimiter;
    const delimiterLength = delimiter.length;
    const hasLeadingDelimiter =
        start >= delimiterLength &&
        source.slice(start - delimiterLength, start) === delimiter;
    const hasTrailingDelimiter =
        source.slice(end, end + delimiterLength) === delimiter;

    if (end > start && hasLeadingDelimiter && hasTrailingDelimiter) {
        const unwrapped =
            source.slice(0, start - delimiterLength) +
            source.slice(start, end) +
            source.slice(end + delimiterLength);
        return {
            selectionEnd: end - delimiterLength,
            selectionStart: start - delimiterLength,
            text: unwrapped,
        };
    }

    const selectedText = source.slice(start, end);
    const innerText = selectedText.length > 0 ? selectedText : spec.placeholder;
    const wrapped =
        source.slice(0, start) +
        delimiter +
        innerText +
        delimiter +
        source.slice(end);
    const nextStart = start + delimiterLength;
    return {
        selectionEnd: nextStart + innerText.length,
        selectionStart: nextStart,
        text: wrapped,
    };
}

/**
 * Builds a renamed relative `.nom` path from `currentRelativePath` and `nextTitle`,
 * preserving the entity's parent folder prefix.
 * @param {string} currentRelativePath Current normalized relative `.nom` path.
 * @param {string} nextTitle Validated or raw target filename stem.
 * @returns {string}
 */
export function buildRenamedRelativePath(currentRelativePath, nextTitle) {
    const trimmedTitle = typeof nextTitle === "string" ? nextTitle.trim() : "";
    const normalizedPath =
        typeof currentRelativePath === "string"
            ? currentRelativePath
                  .replace(BACKSLASH_PATTERN, "/")
                  .replace(TRIM_EDGE_SLASHES_PATTERN, "")
            : "";
    const lastSlash = normalizedPath.lastIndexOf("/");
    const fileName = `${trimmedTitle}.nom`;
    if (lastSlash === -1) {
        return fileName;
    }
    const parentFolder = normalizedPath.slice(0, lastSlash);
    return parentFolder.length > 0 ? `${parentFolder}/${fileName}` : fileName;
}

/**
 * Produces a deep mutable copy of a `NomFile` or nested AST node.
 * @template T
 * @param {T} file Source `.nom` file AST.
 * @returns {T}
 */
export function cloneNomFile(file) {
    return cloneNomAst(file);
}

/**
 * Computes hierarchical decimal heading numbers (`H1` to `H3`) for all `heading` blocks in entity order.
 * @param {Array<NomBlock> | null | undefined} blocks Ordered Top-Level Blocks.
 * @returns {Map<string, string | null>}
 */
export function computeHeadingNumbers(blocks) {
    const numbers = new Map();
    if (!Array.isArray(blocks)) {
        return numbers;
    }

    const counters = { level1: 0, level2: 0, level3: 0 };
    for (const block of blocks) {
        if (block?.directive !== "heading" || typeof block.id !== "string") {
            continue;
        }
        const level = getBlockFieldInt(block, "level", 2);
        const numbered = getBlockFieldBool(block, "numbered", false);
        const continuous = getBlockFieldBool(block, "continuous", true);
        const supportsNumbering =
            numbered &&
            Number.isSafeInteger(level) &&
            level >= MIN_HEADING_LEVEL &&
            level <= MAX_NUMBERED_HEADING_LEVEL;
        if (!supportsNumbering) {
            numbers.set(block.id, null);
            continue;
        }
        const label = advanceHeadingCounters(counters, level, continuous);
        numbers.set(block.id, label);
    }
    return numbers;
}

/**
 * Scaffolds a new Top-Level `NomBlock` for `blockDirective` inside `entityDirective` using `activeSchema`.
 * Allocates a collision-free Base62 `<block_id>` avoiding all live blocks and `deleted` tombstones.
 * @param {ActiveSchema | null | undefined} activeSchema Active compiled ruleset schema.
 * @param {string} entityDirective Enclosing root `<entity_directive>`.
 * @param {string} blockDirective Target Top-Level `<block_directive>`.
 * @param {NomFile | null | undefined} file Enclosing `.nom` file AST.
 * @returns {NomBlock}
 */
export function createBlockForEntity(activeSchema, entityDirective, blockDirective, file) {
    const blockId = allocateBase62BlockId(file);
    const blockRule = findBlockRule(activeSchema, entityDirective, blockDirective);
    return scaffoldBlockFromRule(blockRule, blockId, blockDirective);
}

/**
 * Clones one Top-Level Block with a fresh Base62 ID (avoiding live IDs and `deleted` tombstones)
 * and inserts it immediately after `blockIndex`.
 * @param {NomFile} file Enclosing `.nom` file AST.
 * @param {number} blockIndex Zero-based index of the block to duplicate.
 * @returns {{ blocks: Array<NomBlock>, insertedBlockId: string, insertedIndex: number } | null}
 */
export function duplicateBlock(file, blockIndex) {
    const blocks = file?.entity?.blocks;
    if (!Array.isArray(blocks) || !Number.isFinite(blockIndex)) {
        return null;
    }
    if (blockIndex < 0 || blockIndex >= blocks.length) {
        return null;
    }

    const nextBlocks = cloneNomAst(blocks);
    const nextBlockId = allocateBase62BlockId(file);
    const duplicated = cloneNomAst(nextBlocks[blockIndex]);
    duplicated.id = nextBlockId;
    duplicated.modified = null;
    const insertedIndex = blockIndex + 1;
    nextBlocks.splice(insertedIndex, 0, duplicated);
    return {
        blocks: nextBlocks,
        insertedBlockId: nextBlockId,
        insertedIndex,
    };
}

/**
 * Extracts an active unclosed `[[...` canonical `NOM-ADDR-001` interlink trigger ending at `cursorOffset`.
 * Recognizes `[[<entityId>:<blockQuery>` for block deep-link lookup.
 * @param {string} text Field text content.
 * @param {number} rawCursorOffset Active caret offset.
 * @returns {{ blockQuery: string | null, entityQuery: string, isBlockLookup: boolean, query: string, triggerStart: number } | null}
 */
export function extractLinkTrigger(text, rawCursorOffset) {
    if (typeof text !== "string" || !Number.isFinite(rawCursorOffset)) {
        return null;
    }
    const cursorOffset = clampOffset(rawCursorOffset, text.length);
    const beforeCursor = text.slice(0, cursorOffset);
    const triggerStart = beforeCursor.lastIndexOf("[[");
    if (triggerStart === -1) {
        return null;
    }

    const fragment = beforeCursor.slice(triggerStart + 2);
    if (
        fragment.includes("]]") ||
        fragment.includes("[[") ||
        fragment.includes("\n") ||
        fragment.includes("\r") ||
        fragment.includes("|")
    ) {
        return null;
    }

    const colonIndex = fragment.indexOf(":");
    if (colonIndex !== -1) {
        return {
            blockQuery: fragment.slice(colonIndex + 1),
            entityQuery: fragment.slice(0, colonIndex),
            isBlockLookup: true,
            query: fragment,
            triggerStart,
        };
    }

    return {
        blockQuery: null,
        entityQuery: fragment,
        isBlockLookup: false,
        query: fragment,
        triggerStart,
    };
}

/**
 * Extracts the display title (filename stem without `.nom`) from a relative vault path.
 * @param {string} relativePath Relative `.nom` path inside the vault.
 * @returns {string}
 */
export function extractTitleFromRelativePath(relativePath) {
    if (typeof relativePath !== "string" || relativePath.length === 0) {
        return "";
    }
    const normalized = relativePath
        .replace(BACKSLASH_PATTERN, "/")
        .replace(TRIM_EDGE_SLASHES_PATTERN, "");
    const lastSlash = normalized.lastIndexOf("/");
    const baseName = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    if (baseName.toLowerCase().endsWith(".nom")) {
        return baseName.slice(0, -4);
    }
    return baseName;
}

/**
 * Filters and ranks canonical `NOM-ADDR-001` interlink autocomplete suggestions for entities or blocks.
 * @param {Array<EntitySummary>} entities Indexed vault entity summaries.
 * @param {Array<NomBlock>} activeBlocks Blocks of the currently open entity.
 * @param {string | null} activeEntityId Currently open entity ID.
 * @param {{ blockQuery: string | null, entityQuery: string, isBlockLookup: boolean }} trigger Active trigger.
 * @param {number} [rawLimit] Maximum suggestions to return.
 * @returns {Array<{ blockId: string | null, entityId: string, label: string, subtitle: string }>}
 */
export function filterLinkCandidates(
    entities,
    activeBlocks,
    activeEntityId,
    trigger,
    rawLimit = DEFAULT_AUTOCOMPLETE_LIMIT
) {
    const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.floor(rawLimit)
            : DEFAULT_AUTOCOMPLETE_LIMIT;

    if (trigger.isBlockLookup) {
        if (activeEntityId === null || trigger.entityQuery !== activeEntityId) {
            return [];
        }
        return rankBlockCandidates(activeBlocks, activeEntityId, trigger.blockQuery ?? "", limit);
    }

    return rankEntityCandidates(entities, trigger.entityQuery ?? "", limit);
}

/**
 * Replaces an active `[[...` trigger span with a canonical `[[<entityId>]]` or `[[<entityId>:<blockId>]]` token.
 * @param {string} text Field text content.
 * @param {number} rawTriggerStart Start index of `[[`.
 * @param {number} rawCursorOffset Caret offset at insertion time.
 * @param {string} targetEntityId Selected 10-char Base62 entity ID.
 * @param {string | null} targetBlockId Optional selected block ID or path.
 * @returns {{ cursorOffset: number, text: string }}
 */
export function insertLinkSuggestion(
    text,
    rawTriggerStart,
    rawCursorOffset,
    targetEntityId,
    targetBlockId
) {
    const source = typeof text === "string" ? text : "";
    const triggerStart = clampOffset(rawTriggerStart, source.length);
    const cursorOffset = Math.max(triggerStart, clampOffset(rawCursorOffset, source.length));
    const trailingOffset = source.startsWith("]]", cursorOffset) ? cursorOffset + 2 : cursorOffset;
    const token = targetBlockId
        ? `[[${targetEntityId}:${targetBlockId}]]`
        : `[[${targetEntityId}]]`;
    const nextText = `${source.slice(0, triggerStart)}${token}${source.slice(trailingOffset)}`;
    return {
        cursorOffset: triggerStart + token.length,
        text: nextText,
    };
}

/**
 * Moves a Top-Level Block by `delta` positions and returns a deep-cloned reordered block array.
 * Returns `null` when indices are invalid, out of range, or `delta` is zero.
 * @param {Array<NomBlock>} blocks Existing entity blocks.
 * @param {number} blockIndex Source zero-based block index.
 * @param {number} delta Index offset (`-1` or `1`).
 * @returns {{ blocks: Array<NomBlock>, movedIndex: number } | null}
 */
export function moveBlock(blocks, blockIndex, delta) {
    if (
        !Array.isArray(blocks) ||
        !Number.isInteger(blockIndex) ||
        !Number.isInteger(delta) ||
        delta === 0
    ) {
        return null;
    }
    const targetIndex = blockIndex + delta;
    if (
        blockIndex < 0 ||
        blockIndex >= blocks.length ||
        targetIndex < 0 ||
        targetIndex >= blocks.length
    ) {
        return null;
    }

    const nextBlocks = cloneNomAst(blocks);
    const movedBlock = nextBlocks.splice(blockIndex, 1)[0];
    nextBlocks.splice(targetIndex, 0, movedBlock);
    return {
        blocks: nextBlocks,
        movedIndex: targetIndex,
    };
}

/**
 * Compares two `NomFile` ASTs for exact structural equality.
 * @param {NomFile | null} leftFile First `.nom` file AST.
 * @param {NomFile | null} rightFile Second `.nom` file AST.
 * @returns {boolean}
 */
export function nomFilesEqual(leftFile, rightFile) {
    return nomAstEqual(leftFile, rightFile);
}

/**
 * Parses a comma-separated tag input into normalized unique tag strings.
 * @param {string} rawTags Raw user tag string.
 * @returns {Array<string>}
 */
export function parseTagsInput(rawTags) {
    if (typeof rawTags !== "string") {
        return [];
    }
    const seen = new Set();
    const tags = [];
    for (const part of rawTags.split(",")) {
        const cleaned = part.trim().replace(LEADING_HASH_PATTERN, "").trim();
        if (cleaned.length === 0 || seen.has(cleaned)) {
            continue;
        }
        seen.add(cleaned);
        tags.push(cleaned);
    }
    return tags;
}

/**
 * Validates a structured draft `NomFile` against Layer 1 structural constraints before persistence.
 * @param {NomFile} file Candidate `.nom` file AST.
 * @returns {{ errors: Array<{ blockId: string | null, field: string, message: string }>, valid: boolean }}
 */
export function validateDraftNomFile(file) {
    /** @type {Array<{ blockId: string | null, field: string, message: string }>} */
    const errors = [];
    if (typeof file !== "object" || file === null || typeof file.entity !== "object" || file.entity === null) {
        return {
            errors: [{ blockId: null, field: "entity", message: "Entity payload is missing." }],
            valid: false,
        };
    }

    if (!isValidDirectiveName(file.entity.directive)) {
        errors.push({
            blockId: null,
            field: "directive",
            message: "Entity directive must be a valid lowercase identifier.",
        });
    }

    validateFieldList(file.entity.fields ?? [], null, errors);

    const seenTopIds = new Set();
    for (const block of file.entity.blocks ?? []) {
        validateBlockNode(block, seenTopIds, errors);
    }

    return {
        errors,
        valid: errors.length === 0,
    };
}

/**
 * Validates an entity's filename-stem title against cross-platform `.nom` filename rules.
 * @param {unknown} rawTitle Candidate `.nom` filename title.
 * @returns {{ message: string | null, trimmed: string, valid: boolean }}
 */
export function validateEntityFilenameTitle(rawTitle) {
    if (typeof rawTitle !== "string") {
        return {
            message: "File name must not be empty.",
            trimmed: "",
            valid: false,
        };
    }
    const trimmed = rawTitle.trim();
    if (trimmed.length === 0) {
        return {
            message: "File name must not be empty.",
            trimmed: "",
            valid: false,
        };
    }
    if (trimmed.length > MAX_ENTITY_FILENAME_TITLE_BYTES) {
        return {
            message: "File name is too long.",
            trimmed,
            valid: false,
        };
    }
    if (trimmed.startsWith(".")) {
        return {
            message: "File name must not start with a dot.",
            trimmed,
            valid: false,
        };
    }
    if (trimmed.endsWith(".")) {
        return {
            message: "File name must not end with a dot.",
            trimmed,
            valid: false,
        };
    }
    if (hasInvalidPathSegmentCharacter(trimmed)) {
        return {
            message: "File name contains invalid filename characters.",
            trimmed,
            valid: false,
        };
    }
    if (isWindowsReservedDeviceName(trimmed)) {
        return {
            message: "File name uses a reserved system name.",
            trimmed,
            valid: false,
        };
    }
    if (computeUtf8ByteLength(trimmed) > MAX_ENTITY_FILENAME_TITLE_BYTES) {
        return {
            message: "File name is too long.",
            trimmed,
            valid: false,
        };
    }
    return {
        message: null,
        trimmed,
        valid: true,
    };
}

/**
 * Advances hierarchical heading counters for one numbered heading (`H1` to `H3`) and returns its decimal label.
 * @param {{ level1: number, level2: number, level3: number }} counters Mutable entity-order heading counters.
 * @param {number} level Heading level (`1`, `2`, or `3`).
 * @param {boolean} isContinuous Whether to continue from previous counters (`true`) or restart at `1`.
 * @returns {string}
 */
function advanceHeadingCounters(counters, level, isContinuous) {
    if (level === 1) {
        counters.level1 = isContinuous ? counters.level1 + 1 : 1;
        counters.level2 = 0;
        counters.level3 = 0;
        return `${counters.level1}.`;
    }
    if (level === 2) {
        counters.level2 = isContinuous ? counters.level2 + 1 : 1;
        counters.level3 = 0;
        return `${counters.level1}.${counters.level2}`;
    }
    counters.level3 = isContinuous ? counters.level3 + 1 : 1;
    return `${counters.level1}.${counters.level2}.${counters.level3}`;
}

/**
 * Clamps a numeric text offset safely within `[0, maxLength]`.
 * @param {number} rawOffset Candidate offset.
 * @param {number} maxLength Maximum valid offset.
 * @returns {number}
 */
function clampOffset(rawOffset, maxLength) {
    if (!Number.isFinite(rawOffset)) {
        return maxLength;
    }
    return Math.max(0, Math.min(maxLength, Math.floor(rawOffset)));
}

/**
 * Computes a rank score for matching `needle` against candidate strings (`0` is best, `-1` no match).
 * @param {string} needle Lowercase search query.
 * @param {string} primary Primary field (such as ID).
 * @param {string} secondary Secondary field (such as title).
 * @param {string} tertiary Tertiary field (such as relative path).
 * @returns {number}
 */
function computeMatchScore(needle, primary, secondary, tertiary) {
    if (needle.length === 0) {
        return 0;
    }
    if (primary === needle || secondary === needle) {
        return 0;
    }
    if (primary.startsWith(needle) || secondary.startsWith(needle)) {
        return 1;
    }
    if (primary.includes(needle) || secondary.includes(needle)) {
        return 2;
    }
    if (tertiary.includes(needle)) {
        return 3;
    }
    return -1;
}

/**
 * Computes UTF-8 byte length of `text` in a single allocation-free linear scan.
 * @param {string} text Candidate string.
 * @returns {number}
 */
function computeUtf8ByteLength(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const codePoint = text.codePointAt(index);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint <= 0x7f) {
            bytes += 1;
        } else if (codePoint <= 0x7ff) {
            bytes += 2;
        } else if (codePoint <= 0xffff) {
            bytes += 3;
        } else {
            bytes += 4;
            index += 1;
        }
    }
    return bytes;
}

/**
 * Filters and ranks block candidates inside the currently open entity for canonical deep links.
 * @param {Array<NomBlock>} activeBlocks Blocks of the open entity.
 * @param {string} activeEntityId Open entity ID.
 * @param {string} rawBlockQuery Query typed after `:`.
 * @param {number} limit Maximum candidates.
 * @returns {Array<{ blockId: string, entityId: string, label: string, subtitle: string }>}
 */
function rankBlockCandidates(activeBlocks, activeEntityId, rawBlockQuery, limit) {
    const needle = rawBlockQuery.trim().toLowerCase();
    const ranked = [];

    for (const block of activeBlocks ?? []) {
        const blockId = String(block.id ?? "");
        const blockDirective = String(block.directive ?? "block");
        const score = computeMatchScore(needle, blockId.toLowerCase(), blockDirective.toLowerCase(), "");
        if (score === -1) {
            continue;
        }
        ranked.push({
            candidate: {
                blockId,
                entityId: activeEntityId,
                label: `:${blockId}`,
                subtitle: `${blockDirective} block in current entity`,
            },
            score,
        });
    }

    ranked.sort((left, right) => {
        if (left.score !== right.score) {
            return left.score - right.score;
        }
        return left.candidate.blockId.localeCompare(right.candidate.blockId);
    });
    return ranked.slice(0, limit).map((entry) => entry.candidate);
}

/**
 * Filters and ranks vault entities for `[[...` interlink autocomplete.
 * @param {Array<EntitySummary>} entities Vault entity summaries.
 * @param {string} rawQuery Query typed after `[[`.
 * @param {number} limit Maximum candidates.
 * @returns {Array<{ blockId: null, entityId: string, label: string, subtitle: string }>}
 */
function rankEntityCandidates(entities, rawQuery, limit) {
    const needle = rawQuery.trim().toLowerCase();
    const ranked = [];

    for (const summary of entities ?? []) {
        const id = String(summary.id ?? "");
        const title = String(summary.titlePlain || id);
        const relativePath = String(summary.relativePath ?? "");
        const score = computeMatchScore(
            needle,
            id.toLowerCase(),
            title.toLowerCase(),
            relativePath.toLowerCase()
        );
        if (score === -1) {
            continue;
        }
        ranked.push({
            candidate: {
                blockId: null,
                entityId: id,
                label: title,
                subtitle: `${id} · ${relativePath}`,
            },
            score,
        });
    }

    ranked.sort((left, right) => {
        if (left.score !== right.score) {
            return left.score - right.score;
        }
        return left.candidate.label.localeCompare(right.candidate.label);
    });
    return ranked.slice(0, limit).map((entry) => entry.candidate);
}

/**
 * Validates one `NomBlock` node and its direct children iteratively for Layer 1 well-formedness.
 * @param {NomBlock} block Block AST node.
 * @param {Set<string>} seenSiblingIds Sibling block ID set for duplicate checks.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 */
function validateBlockNode(block, seenSiblingIds, errors) {
    const blockId = String(block?.id ?? "");
    if (!isValidBlockId(blockId)) {
        errors.push({
            blockId: blockId || null,
            field: "id",
            message: `Block ID "${blockId}" is not a valid NOM Base block identifier.`,
        });
    } else if (seenSiblingIds.has(blockId)) {
        errors.push({
            blockId,
            field: "id",
            message: `Duplicate sibling block ID "${blockId}".`,
        });
    } else {
        seenSiblingIds.add(blockId);
    }

    if (!isValidDirectiveName(block?.directive)) {
        errors.push({
            blockId: blockId || null,
            field: "directive",
            message: `Block "${blockId}" directive must be a lowercase identifier.`,
        });
    }

    const childSiblingIds = new Set();
    for (const member of block?.children ?? []) {
        if (member?.kind === "field") {
            validateSingleField(member, blockId || null, errors);
        } else if (member?.kind === "sub_block") {
            validateBlockNode(member, childSiblingIds, errors);
        }
    }
}

/**
 * Validates an array of direct `NomField` statements.
 * @param {Array<NomField>} fields Direct field statements.
 * @param {string | null} blockId Enclosing block ID or `null` for root entity fields.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 */
function validateFieldList(fields, blockId, errors) {
    for (const field of fields) {
        validateSingleField(field, blockId, errors);
    }
}

/**
 * Validates a single Layer 1 `NomField` statement (valid field name and at least one argument token).
 * @param {NomField} field Direct field statement.
 * @param {string | null} blockId Enclosing block ID or `null` for root entity fields.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output error list.
 */
function validateSingleField(field, blockId, errors) {
    const fieldName = String(field?.name ?? "");
    if (!isValidDirectiveName(fieldName)) {
        errors.push({
            blockId,
            field: fieldName || "field",
            message: `Field name "${fieldName}" must be a lowercase identifier.`,
        });
    }
    if (!Array.isArray(field?.arguments) || field.arguments.length === 0) {
        errors.push({
            blockId,
            field: fieldName || "field",
            message: `Field "${fieldName}" must include at least one argument.`,
        });
        return;
    }
    for (const token of field.arguments) {
        if (token?.kind !== "quoted") {
            continue;
        }
        const validation = validateNomStringControl(token.value);
        if (!validation.ok) {
            errors.push({
                blockId,
                field: fieldName || "field",
                message: `Field "${fieldName}": ${validation.message}`,
            });
        }
    }
}
