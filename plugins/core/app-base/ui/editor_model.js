// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free editing, inline formatting, autocomplete matching, and validation helpers.
 */

import { isValidIdentifier } from "./inline.js";
import {
    hasInvalidPathSegmentCharacter,
    isWindowsReservedDeviceName,
} from "./workspace_helpers.js";

export const MAX_HEADING_LEVEL = 6;
export const MAX_NUMBERED_HEADING_LEVEL = 3;
export const MAX_QUERY_LIMIT = 200;
export const MIN_HEADING_LEVEL = 1;
export const MIN_QUERY_LIMIT = 1;

const ALLOWED_CALLOUT_TONES = new Set(["info", "note", "warn"]);
const ALLOWED_DOCUMENT_KINDS = new Set(["note", "template"]);
const BACKSLASH_PATTERN = /\\/g;
const DEFAULT_AUTOCOMPLETE_LIMIT = 8;
const INLINE_FORMAT_SPECS = new Map([
    ["bold", { delimiter: "**", placeholder: "bold" }],
    ["code", { delimiter: "`", placeholder: "code" }],
    ["italic", { delimiter: "*", placeholder: "italic" }],
]);
const LEADING_HASH_PATTERN = /^#+/;
const MAX_DOCUMENT_FILENAME_TITLE_BYTES = 200;
const TRIM_EDGE_SLASHES_PATTERN = /^\/+|\/+$/g;

/**
 * Generates the next unused `blk-<n>` identifier within a document's block list.
 * @param {Array<{ id: string }>} blocks Existing document blocks.
 * @returns {string}
 */
export function allocateNextBlockId(blocks) {
    const usedIds = new Set(blocks.map((block) => block.id));
    let counter = blocks.length + 1;
    while (usedIds.has(`blk-${counter}`)) {
        counter += 1;
    }
    return `blk-${counter}`;
}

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
 * preserving the document's parent folder prefix.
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
 * Produces a deep mutable copy of a structured document DTO or block array.
 * @template T
 * @param {T} document Source document DTO.
 * @returns {T}
 */
export function cloneDocument(document) {
    return JSON.parse(JSON.stringify(document));
}

/**
 * Computes hierarchical decimal heading numbers (`H1` to `H3`) for all `heading` blocks in document order.
 * @param {Array<NomBlock> | null | undefined} blocks Ordered document building blocks.
 * @returns {Map<string, string | null>}
 */
export function computeHeadingNumbers(blocks) {
    const numbers = new Map();
    if (!Array.isArray(blocks)) {
        return numbers;
    }

    const counters = { level1: 0, level2: 0, level3: 0 };
    for (const block of blocks) {
        if (block?.type !== "heading" || typeof block.id !== "string") {
            continue;
        }
        const level = Number(block.level);
        const supportsNumbering =
            block.numbered === true &&
            Number.isSafeInteger(level) &&
            level >= MIN_HEADING_LEVEL &&
            level <= MAX_NUMBERED_HEADING_LEVEL;
        if (!supportsNumbering) {
            numbers.set(block.id, null);
            continue;
        }
        const label = advanceHeadingCounters(counters, level, block.continuous !== false);
        numbers.set(block.id, label);
    }
    return numbers;
}

/**
 * Creates a default building block DTO for the requested block type.
 * @param {string} blockType Block type identifier.
 * @param {string} blockId Newly allocated stable block ID.
 * @returns {NomBlock}
 */
export function createDefaultBlock(blockType, blockId) {
    if (blockType === "heading") {
        return {
            continuous: true,
            id: blockId,
            level: 2,
            numbered: false,
            text: "",
            type: "heading",
        };
    }
    if (blockType === "properties") {
        return {
            entries: [{ key: "status", value: "open" }],
            id: blockId,
            type: "properties",
        };
    }
    if (blockType === "checklist") {
        return {
            id: blockId,
            items: [{ done: false, text: "New checklist item" }],
            type: "checklist",
        };
    }
    if (blockType === "callout") {
        return {
            body: "Callout text",
            heading: "Note",
            id: blockId,
            tone: "info",
            type: "callout",
        };
    }
    if (blockType === "query") {
        return {
            filterKind: "note",
            filterPropertyKey: null,
            filterPropertyValue: null,
            filterTag: null,
            filterTemplate: null,
            heading: "Matching documents",
            id: blockId,
            limit: 20,
            type: "query",
        };
    }
    if (blockType === "custom") {
        return {
            blockType: "custom_block",
            entries: [{ arguments: ["value"], keyword: "entry" }],
            id: blockId,
            type: "custom",
        };
    }
    return {
        body: "",
        id: blockId,
        type: "text",
    };
}

/**
 * Compares two structured document DTOs for exact structural equality.
 * @param {object | null} leftDocument First document DTO.
 * @param {object | null} rightDocument Second document DTO.
 * @returns {boolean}
 */
export function documentsEqual(leftDocument, rightDocument) {
    if (leftDocument === rightDocument) {
        return true;
    }
    if (leftDocument === null || rightDocument === null) {
        return false;
    }
    return JSON.stringify(leftDocument) === JSON.stringify(rightDocument);
}

/**
 * Clones one block with a fresh unique ID and inserts it immediately after `blockIndex`.
 * @param {Array<NomBlock>} blocks Existing document blocks.
 * @param {number} blockIndex Zero-based index of the block to duplicate.
 * @returns {{ blocks: Array<NomBlock>, insertedBlockId: string, insertedIndex: number } | null}
 */
export function duplicateBlock(blocks, blockIndex) {
    if (!Array.isArray(blocks) || !Number.isFinite(blockIndex)) {
        return null;
    }
    if (blockIndex < 0 || blockIndex >= blocks.length) {
        return null;
    }

    const nextBlocks = cloneDocument(blocks);
    const nextBlockId = allocateNextBlockId(nextBlocks);
    const duplicated = cloneDocument(nextBlocks[blockIndex]);
    duplicated.id = nextBlockId;
    const insertedIndex = blockIndex + 1;
    nextBlocks.splice(insertedIndex, 0, duplicated);
    return {
        blocks: nextBlocks,
        insertedBlockId: nextBlockId,
        insertedIndex,
    };
}

/**
 * Extracts an active unclosed `[[...` interlink autocomplete trigger ending at `cursorOffset`.
 * @param {string} text Field text content.
 * @param {number} rawCursorOffset Active caret offset.
 * @returns {{ blockQuery: string | null, documentQuery: string, isBlockLookup: boolean, query: string, triggerStart: number } | null}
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

    const hashIndex = fragment.indexOf("#");
    if (hashIndex !== -1) {
        return {
            blockQuery: fragment.slice(hashIndex + 1),
            documentQuery: fragment.slice(0, hashIndex),
            isBlockLookup: true,
            query: fragment,
            triggerStart,
        };
    }

    return {
        blockQuery: null,
        documentQuery: fragment,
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
 * Filters and ranks interlink autocomplete suggestions for documents or active document blocks.
 * @param {Array<{ id: string, relativePath: string, titlePlain: string }>} documents Indexed vault documents.
 * @param {Array<{ id: string, type: string }>} activeBlocks Blocks of the currently open document.
 * @param {string | null} activeDocumentId Currently open document ID.
 * @param {{ blockQuery: string | null, documentQuery: string, isBlockLookup: boolean }} trigger Active trigger.
 * @param {number} [rawLimit] Maximum suggestions to return.
 * @returns {Array<{ blockId: string | null, documentId: string, label: string, subtitle: string }>}
 */
export function filterLinkCandidates(
    documents,
    activeBlocks,
    activeDocumentId,
    trigger,
    rawLimit = DEFAULT_AUTOCOMPLETE_LIMIT
) {
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.floor(rawLimit)
        : DEFAULT_AUTOCOMPLETE_LIMIT;

    if (trigger.isBlockLookup) {
        if (activeDocumentId === null || trigger.documentQuery !== activeDocumentId) {
            return [];
        }
        return rankBlockCandidates(activeBlocks, activeDocumentId, trigger.blockQuery ?? "", limit);
    }

    return rankDocumentCandidates(documents, trigger.documentQuery ?? "", limit);
}

/**
 * Replaces an active `[[...` trigger span with a completed `[[doc-id]]` or `[[doc-id#block-id]]` token.
 * @param {string} text Field text content.
 * @param {number} rawTriggerStart Start index of `[[`.
 * @param {number} rawCursorOffset Caret offset at insertion time.
 * @param {string} targetDocumentId Selected document ID.
 * @param {string | null} targetBlockId Optional selected block ID.
 * @returns {{ cursorOffset: number, text: string }}
 */
export function insertLinkSuggestion(
    text,
    rawTriggerStart,
    rawCursorOffset,
    targetDocumentId,
    targetBlockId
) {
    const source = typeof text === "string" ? text : "";
    const triggerStart = clampOffset(rawTriggerStart, source.length);
    const cursorOffset = Math.max(triggerStart, clampOffset(rawCursorOffset, source.length));
    const trailingOffset = source.startsWith("]]", cursorOffset) ? cursorOffset + 2 : cursorOffset;
    const token = targetBlockId
        ? `[[${targetDocumentId}#${targetBlockId}]]`
        : `[[${targetDocumentId}]]`;
    const nextText = `${source.slice(0, triggerStart)}${token}${source.slice(trailingOffset)}`;
    return {
        cursorOffset: triggerStart + token.length,
        text: nextText,
    };
}

/**
 * Moves a block by `delta` positions and returns a deep-cloned reordered block array.
 * Returns `null` when indices are invalid, out of range, or `delta` is zero.
 * @param {Array<NomBlock>} blocks Existing document blocks.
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

    const nextBlocks = cloneDocument(blocks);
    const movedBlock = nextBlocks.splice(blockIndex, 1)[0];
    nextBlocks.splice(targetIndex, 0, movedBlock);
    return {
        blocks: nextBlocks,
        movedIndex: targetIndex,
    };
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
 * Validates a document's filename-stem title against cross-platform `.nom` filename rules.
 * @param {unknown} rawTitle Candidate document filename title.
 * @returns {{ message: string | null, trimmed: string, valid: boolean }}
 */
export function validateDocumentFilenameTitle(rawTitle) {
    if (typeof rawTitle !== "string") {
        return {
            message: "Document name must not be empty.",
            trimmed: "",
            valid: false,
        };
    }
    const trimmed = rawTitle.trim();
    if (trimmed.length === 0) {
        return {
            message: "Document name must not be empty.",
            trimmed: "",
            valid: false,
        };
    }
    if (trimmed.length > MAX_DOCUMENT_FILENAME_TITLE_BYTES) {
        return {
            message: "Document name is too long.",
            trimmed,
            valid: false,
        };
    }
    if (trimmed.startsWith(".")) {
        return {
            message: "Document name must not start with a dot.",
            trimmed,
            valid: false,
        };
    }
    if (trimmed.endsWith(".")) {
        return {
            message: "Document name must not end with a dot.",
            trimmed,
            valid: false,
        };
    }
    if (hasInvalidPathSegmentCharacter(trimmed)) {
        return {
            message: "Document name contains invalid filename characters.",
            trimmed,
            valid: false,
        };
    }
    if (isWindowsReservedDeviceName(trimmed)) {
        return {
            message: "Document name uses a reserved system name.",
            trimmed,
            valid: false,
        };
    }
    if (computeUtf8ByteLength(trimmed) > MAX_DOCUMENT_FILENAME_TITLE_BYTES) {
        return {
            message: "Document name is too long.",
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
 * Validates a structured draft document against Draft v0.1 `.nom` rules before persistence.
 * @param {NomDocument} document Candidate structured document DTO.
 * @returns {{ errors: Array<{ blockId: string | null, field: string, message: string }>, valid: boolean }}
 */
export function validateDraftDocument(document) {
    const errors = [];
    if (typeof document !== "object" || document === null) {
        return {
            errors: [{ blockId: null, field: "document", message: "Document is missing." }],
            valid: false,
        };
    }

    if (!ALLOWED_DOCUMENT_KINDS.has(document.kind)) {
        errors.push({
            blockId: null,
            field: "kind",
            message: "Document kind must be note or template.",
        });
    }

    const seenBlockIds = new Set();
    for (const block of document.blocks ?? []) {
        validateSingleBlock(block, seenBlockIds, errors);
    }

    return {
        errors,
        valid: errors.length === 0,
    };
}

/**
 * Advances hierarchical heading counters for one numbered heading (`H1` to `H3`) and returns its decimal label.
 * @param {{ level1: number, level2: number, level3: number }} counters Mutable document-order heading counters.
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
 * Filters and ranks block candidates inside the currently open document for deep links.
 * @param {Array<{ id: string, type: string }>} activeBlocks Blocks of the open document.
 * @param {string} activeDocumentId Open document ID.
 * @param {string} rawBlockQuery Query typed after `#`.
 * @param {number} limit Maximum candidates.
 * @returns {Array<{ blockId: string, documentId: string, label: string, subtitle: string }>}
 */
function rankBlockCandidates(activeBlocks, activeDocumentId, rawBlockQuery, limit) {
    const needle = rawBlockQuery.trim().toLowerCase();
    const ranked = [];

    for (const block of activeBlocks ?? []) {
        const blockId = String(block.id ?? "");
        const blockType = String(block.type ?? "block");
        const score = computeMatchScore(needle, blockId.toLowerCase(), blockType.toLowerCase(), "");
        if (score === -1) {
            continue;
        }
        ranked.push({
            candidate: {
                blockId,
                documentId: activeDocumentId,
                label: `#${blockId}`,
                subtitle: `${blockType} block in current document`,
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
 * Filters and ranks vault documents for `[[...` interlink autocomplete.
 * @param {Array<{ id: string, relativePath: string, titlePlain: string }>} documents Vault document summaries.
 * @param {string} rawQuery Query typed after `[[`.
 * @param {number} limit Maximum candidates.
 * @returns {Array<{ blockId: null, documentId: string, label: string, subtitle: string }>}
 */
function rankDocumentCandidates(documents, rawQuery, limit) {
    const needle = rawQuery.trim().toLowerCase();
    const ranked = [];

    for (const summary of documents ?? []) {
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
                documentId: id,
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
 * Validates one `custom` block's type identifier and directive keywords.
 * @param {NomCustomBlock} block Custom block DTO.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output validation error list.
 */
function validateCustomBlock(block, errors) {
    if (!isValidIdentifier(String(block.blockType ?? "").trim())) {
        errors.push({
            blockId: block.id,
            field: "blockType",
            message: `Custom block #${block.id} type must be a lowercase identifier.`,
        });
    }
    for (const entry of block.entries ?? []) {
        if (!isValidIdentifier(String(entry.keyword ?? "").trim())) {
            errors.push({
                blockId: block.id,
                field: "keyword",
                message: `Custom block #${block.id} directive keyword must use lowercase letters, digits, hyphens, or underscores.`,
            });
            break;
        }
    }
}

/**
 * Validates one `heading` block's level range, text string, and boolean numbering flags.
 * @param {NomHeadingBlock} block Heading block DTO.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output validation error list.
 */
function validateHeadingBlock(block, errors) {
    const blockId = String(block.id ?? "");
    if (
        !Number.isSafeInteger(block.level) ||
        block.level < MIN_HEADING_LEVEL ||
        block.level > MAX_HEADING_LEVEL
    ) {
        errors.push({
            blockId,
            field: "level",
            message: `Heading block #${blockId} level must be an integer between ${MIN_HEADING_LEVEL} and ${MAX_HEADING_LEVEL}.`,
        });
    }
    if (typeof block.text !== "string") {
        errors.push({
            blockId,
            field: "text",
            message: `Heading block #${blockId} text must be a string.`,
        });
    }
    if (typeof block.numbered !== "boolean") {
        errors.push({
            blockId,
            field: "numbered",
            message: `Heading block #${blockId} numbered flag must be a boolean.`,
        });
    }
    if (typeof block.continuous !== "boolean") {
        errors.push({
            blockId,
            field: "continuous",
            message: `Heading block #${blockId} continuous flag must be a boolean.`,
        });
    }
}

/**
 * Validates one `properties` block's keys.
 * @param {NomPropertiesBlock} block Properties block DTO.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output validation error list.
 */
function validatePropertiesBlock(block, errors) {
    for (const entry of block.entries ?? []) {
        const trimmedKey = String(entry.key ?? "").trim();
        if (!isValidIdentifier(trimmedKey)) {
            errors.push({
                blockId: block.id,
                field: "propertyKey",
                message: `Property key in #${block.id} must use lowercase letters, digits, hyphens, or underscores.`,
            });
            break;
        }
    }
}

/**
 * Validates one `query` block's identifiers, property pair, and limit bounds.
 * @param {NomQueryBlock} block Query block DTO.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output validation error list.
 */
function validateQueryBlock(block, errors) {
    const limit = Number(block.limit);
    if (!Number.isInteger(limit) || limit < MIN_QUERY_LIMIT || limit > MAX_QUERY_LIMIT) {
        errors.push({
            blockId: block.id,
            field: "limit",
            message: `Query block #${block.id} limit must be an integer between ${MIN_QUERY_LIMIT} and ${MAX_QUERY_LIMIT}.`,
        });
    }

    const filterTemplate = typeof block.filterTemplate === "string" ? block.filterTemplate.trim() : "";
    if (filterTemplate.length > 0 && !isValidIdentifier(filterTemplate)) {
        errors.push({
            blockId: block.id,
            field: "filterTemplate",
            message: `Query block #${block.id} template ID must be a valid lowercase identifier.`,
        });
    }

    const filterKey = typeof block.filterPropertyKey === "string" ? block.filterPropertyKey.trim() : "";
    const filterValue =
        typeof block.filterPropertyValue === "string" ? block.filterPropertyValue.trim() : "";
    if (filterKey.length > 0 && !isValidIdentifier(filterKey)) {
        errors.push({
            blockId: block.id,
            field: "filterPropertyKey",
            message: `Query block #${block.id} property key must be a valid lowercase identifier.`,
        });
    }
    if (filterKey.length > 0 && filterValue.length === 0) {
        errors.push({
            blockId: block.id,
            field: "filterPropertyValue",
            message: `Query block #${block.id} property filter requires both a key and a value.`,
        });
    }
    if (filterKey.length === 0 && filterValue.length > 0) {
        errors.push({
            blockId: block.id,
            field: "filterPropertyKey",
            message: `Query block #${block.id} property filter requires a property key.`,
        });
    }
}

/**
 * Validates a single building block's ID, uniqueness, and type-specific invariants.
 * @param {NomBlock} block Building block DTO.
 * @param {Set<string>} seenBlockIds Previously observed block IDs in the document.
 * @param {Array<{ blockId: string | null, field: string, message: string }>} errors Output validation error list.
 */
function validateSingleBlock(block, seenBlockIds, errors) {
    const blockId = String(block?.id ?? "");
    if (!isValidIdentifier(blockId)) {
        errors.push({
            blockId: null,
            field: "id",
            message: "Block ID must use lowercase letters, digits, hyphens, or underscores.",
        });
    } else if (seenBlockIds.has(blockId)) {
        errors.push({
            blockId,
            field: "id",
            message: `Duplicate block ID #${blockId}.`,
        });
    } else {
        seenBlockIds.add(blockId);
    }

    if (block?.type === "heading") {
        validateHeadingBlock(block, errors);
    } else if (block?.type === "properties") {
        validatePropertiesBlock(block, errors);
    } else if (block?.type === "callout") {
        if (!ALLOWED_CALLOUT_TONES.has(block.tone ?? "info")) {
            errors.push({
                blockId,
                field: "tone",
                message: `Callout block #${blockId} tone must be info, note, or warn.`,
            });
        }
    } else if (block?.type === "query") {
        validateQueryBlock(block, errors);
    } else if (block?.type === "custom") {
        validateCustomBlock(block, errors);
    }
}
