// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free editing, inline formatting, canonical `NOM-ADDR-001` autocomplete matching,
 * heading numbering, and Layer 1 `.nom` AST validation helpers.
 */

import {
    allocateBase62BlockId,
    cloneNomAst,
    findBlockRule,
    getBlockFieldBool,
    getBlockFieldInt,
    getEntityAliases,
    isValidEntityId,
    nomAstEqual,
    scaffoldBlockFromRule,
} from "./nom_ast_helpers.js";
import { validateEntityFilenameTitle } from "./nom_draft_validation.js";
import { normalizeTagString } from "./tags_model.js";
import {
    computeUtf8ByteLength,
    normalizeVaultRelativePath,
    validateVaultFolderName,
} from "./workspace_helpers.js";

export {
    buildRenamedRelativePath,
    extractTitleFromRelativePath,
    sanitizeRestoredFileAgainstTombstones,
    validateDraftNomFile,
    validateEntityFilenameTitle,
} from "./nom_draft_validation.js";

export const MAX_HEADING_LEVEL = 6;
export const MAX_NUMBERED_HEADING_LEVEL = 3;
export const MIN_HEADING_LEVEL = 1;

const CANDIDATE_COLLATOR = new Intl.Collator();
const DEFAULT_AUTOCOMPLETE_LIMIT = 8;
const INLINE_FORMAT_SPECS = new Map([
    ["bold", { delimiter: "**", placeholder: "bold" }],
    ["code", { delimiter: "`", placeholder: "code" }],
    ["highlight", { delimiter: "==", placeholder: "highlight" }],
    ["italic", { delimiter: "*", placeholder: "italic" }],
    ["strikethrough", { delimiter: "~~", placeholder: "strikethrough" }],
]);
const MAX_RELATIVE_PATH_BYTES = 1024;
const NOM_EXTENSION = ".nom";

/**
 * Applies `.nom` inline formatting (`bold`, `italic`, `strikethrough`, `highlight`, `code`, or `link`) to a text range.
 * Toggles delimiters off when the active selection is already wrapped by matching markers.
 * @param {string} text Current raw field text.
 * @param {number} rawSelectionStart Selection start index.
 * @param {number} rawSelectionEnd Selection end index.
 * @param {"bold" | "code" | "highlight" | "italic" | "link" | "strikethrough"} formatKind Inline formatting action.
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
 * Builds a one-click stub-entity creation candidate for an unresolved `[[<query>` trigger.
 * Bare queries target vault root (`<Title>.nom`); explicit slash-separated prefixes target
 * `<folder>/<Title>.nom`. Returns `null` for empty/invalid paths, exact existing entity IDs,
 * or case-insensitive collisions with existing vault files or entities.
 * @param {string} rawQuery Raw text typed after `[[`.
 * @param {Array<EntitySummary> | null | undefined} entities Indexed vault entity summaries.
 * @param {Array<VaultFileEntry> | null | undefined} [vaultFiles] Optional discovered vault file entries.
 * @returns {{ blockId: null, entityId: null, kind: "create", label: string, relativePath: string, subtitle: string, title: string } | null}
 */
export function buildCreateStubLinkCandidate(rawQuery, entities, vaultFiles = null) {
    const target = parseCreateStubTargetPath(rawQuery);
    if (target === null) {
        return null;
    }
    const trimmedQuery = rawQuery.trim();
    const targetLower = target.relativePath.toLowerCase();
    for (const summary of entities ?? []) {
        if (
            summary?.id === trimmedQuery ||
            pathsMatchCaseInsensitive(summary?.relativePath, target.relativePath, targetLower)
        ) {
            return null;
        }
    }
    for (const file of vaultFiles ?? []) {
        if (pathsMatchCaseInsensitive(file?.relativePath, target.relativePath, targetLower)) {
            return null;
        }
    }
    return {
        blockId: null,
        entityId: null,
        kind: "create",
        label: `Create "${target.title}"`,
        relativePath: target.relativePath,
        subtitle: `Create document · ${target.relativePath}`,
        title: target.title,
    };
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
 * Clones one or more Top-Level `NomBlock` AST nodes with collision-free fresh Base62 IDs
 * (recursively refreshing nested sub-block IDs and avoiding live IDs + `deleted` tombstones)
 * and inserts them at `insertIndex` in `file.entity.blocks`.
 * @param {NomFile} file Enclosing `.nom` file AST.
 * @param {ReadonlyArray<NomBlock>} rawBlocks Source block AST nodes to clone and insert.
 * @param {number} [insertIndex] Zero-based insertion position (defaults to end of `blocks`).
 * @returns {{ blocks: Array<NomBlock>, insertedBlockIds: Array<string>, insertedIndex: number } | null}
 */
export function insertClonedBlocksAt(file, rawBlocks, insertIndex) {
    const existingBlocks = file?.entity?.blocks;
    if (!Array.isArray(existingBlocks) || !Array.isArray(rawBlocks) || rawBlocks.length === 0) {
        return null;
    }
    const nextBlocks = cloneNomAst(existingBlocks);
    const boundedIndex = Number.isFinite(insertIndex)
        ? Math.max(0, Math.min(nextBlocks.length, Math.trunc(insertIndex)))
        : nextBlocks.length;
    const allocatedIds = new Set();
    const collectExistingIds = (blocks) => {
        for (const block of blocks ?? []) {
            if (typeof block?.id === "string" && block.id.length > 0) {
                allocatedIds.add(block.id);
            }
            if (Array.isArray(block?.children)) {
                for (const child of block.children) {
                    if (child?.kind === "sub_block") {
                        if (typeof child.id === "string" && child.id.length > 0) {
                            allocatedIds.add(child.id);
                        }
                        if (Array.isArray(child.children)) {
                            collectExistingIds(
                                child.children.filter((grand) => grand?.kind === "sub_block")
                            );
                        }
                    }
                }
            }
        }
    };
    collectExistingIds(nextBlocks);
    for (const tombstone of file?.deleted ?? []) {
        if (typeof tombstone?.blockId === "string") {
            allocatedIds.add(tombstone.blockId);
        }
    }

    const nextUniqueId = () => {
        for (let attempt = 0; attempt < 64; attempt += 1) {
            const candidate = allocateBase62BlockId(file);
            if (!allocatedIds.has(candidate)) {
                allocatedIds.add(candidate);
                return candidate;
            }
        }
        const fallback = allocateBase62BlockId(file);
        allocatedIds.add(fallback);
        return fallback;
    };

    const refreshSubBlockIds = (children) => {
        if (!Array.isArray(children)) {
            return;
        }
        for (const child of children) {
            if (child && typeof child === "object" && child.kind === "sub_block") {
                child.id = nextUniqueId();
                child.modified = null;
                refreshSubBlockIds(child.children);
            }
        }
    };

    /** @type {Array<NomBlock>} */
    const clonedBlocks = [];
    /** @type {Array<string>} */
    const insertedBlockIds = [];
    for (const rawBlock of rawBlocks) {
        if (!rawBlock || typeof rawBlock !== "object" || typeof rawBlock.directive !== "string") {
            continue;
        }
        const cloned = cloneNomAst(rawBlock);
        const freshId = nextUniqueId();
        cloned.id = freshId;
        cloned.modified = null;
        refreshSubBlockIds(cloned.children);
        clonedBlocks.push(cloned);
        insertedBlockIds.push(freshId);
    }
    if (clonedBlocks.length === 0) {
        return null;
    }
    nextBlocks.splice(boundedIndex, 0, ...clonedBlocks);
    return {
        blocks: nextBlocks,
        insertedBlockIds,
        insertedIndex: boundedIndex,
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
    if (colonIndex !== -1 && isValidEntityId(fragment.slice(0, colonIndex))) {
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
 * Filters and ranks canonical `NOM-ADDR-001` interlink autocomplete suggestions for entities or blocks.
 * @param {Array<EntitySummary>} entities Indexed vault entity summaries.
 * @param {Array<NomBlock>} activeBlocks Blocks of the currently open entity.
 * @param {string | null} activeEntityId Currently open entity ID.
 * @param {{ blockQuery: string | null, entityQuery: string, isBlockLookup: boolean }} trigger Active trigger.
 * @param {number} [rawLimit] Maximum suggestions to return.
 * @param {Array<NomBlock> | null} [remoteBlocks] Optional blocks loaded for another entity.
 * @param {string | null} [remoteEntityLabel] Optional display label for the remote target entity.
 * @returns {Array<{ blockId: string | null, entityId: string, label: string, matchedAlias: string | null, subtitle: string }>}
 */
export function filterLinkCandidates(
    entities,
    activeBlocks,
    activeEntityId,
    trigger,
    rawLimit = DEFAULT_AUTOCOMPLETE_LIMIT,
    remoteBlocks = null,
    remoteEntityLabel = null
) {
    const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.floor(rawLimit)
            : DEFAULT_AUTOCOMPLETE_LIMIT;

    if (trigger.isBlockLookup) {
        if (activeEntityId !== null && trigger.entityQuery === activeEntityId) {
            return rankBlockCandidates(
                activeBlocks,
                activeEntityId,
                trigger.blockQuery ?? "",
                limit,
                "current entity"
            );
        }
        if (Array.isArray(remoteBlocks) && trigger.entityQuery.length > 0) {
            return rankBlockCandidates(
                remoteBlocks,
                trigger.entityQuery,
                trigger.blockQuery ?? "",
                limit,
                remoteEntityLabel || trigger.entityQuery
            );
        }
        return [];
    }

    return rankEntityCandidates(entities, trigger.entityQuery ?? "", limit);
}

/**
 * Replaces an active `[[...` trigger span with a canonical `[[<entityId>]]`,
 * `[[<entityId>:<blockId>]]`, or labeled `[[<address>|<label>]]` token.
 * @param {string} text Field text content.
 * @param {number} rawTriggerStart Start index of `[[`.
 * @param {number} rawCursorOffset Caret offset at insertion time.
 * @param {string} targetEntityId Selected 10-char Base62 entity ID.
 * @param {string | null} targetBlockId Optional selected block ID or path.
 * @param {string | null} [rawLabel] Optional explicit display label (sanitized for `NOM-ADDR-001` framing).
 * @returns {{ cursorOffset: number, text: string }}
 */
export function insertLinkSuggestion(
    text,
    rawTriggerStart,
    rawCursorOffset,
    targetEntityId,
    targetBlockId,
    rawLabel = null
) {
    const source = typeof text === "string" ? text : "";
    const triggerStart = clampOffset(rawTriggerStart, source.length);
    const cursorOffset = Math.max(triggerStart, clampOffset(rawCursorOffset, source.length));
    const trailingOffset = source.startsWith("]]", cursorOffset) ? cursorOffset + 2 : cursorOffset;
    const address = targetBlockId ? `${targetEntityId}:${targetBlockId}` : targetEntityId;
    const safeLabel = sanitizeInterlinkLabel(rawLabel);
    const token = safeLabel.length > 0 ? `[[${address}|${safeLabel}]]` : `[[${address}]]`;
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
        const cleaned = normalizeTagString(part);
        if (cleaned.length === 0 || seen.has(cleaned)) {
            continue;
        }
        seen.add(cleaned);
        tags.push(cleaned);
    }
    return tags;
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
 * Compares two candidate rank pairs by score ascending, then collator key ascending.
 * @param {number} leftScore First candidate score.
 * @param {string} leftKey First candidate tie-break label or ID.
 * @param {number} rightScore Second candidate score.
 * @param {string} rightKey Second candidate tie-break label or ID.
 * @returns {number}
 */
function compareRankedCandidates(leftScore, leftKey, rightScore, rightKey) {
    if (leftScore !== rightScore) {
        return leftScore - rightScore;
    }
    return CANDIDATE_COLLATOR.compare(leftKey, rightKey);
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
 * Inserts a ranked candidate into a bounded ascending top-`limit` array in `O(limit)` time.
 * Preserves input-order stability when score and collator key tie.
 * @template T
 * @param {Array<{ candidate: T, compareKey: string, score: number }>} topEntries Bounded sorted candidate buffer.
 * @param {{ candidate: T, compareKey: string, score: number }} entry Candidate entry to insert.
 * @param {number} limit Maximum retained entries.
 */
function insertTopRankedCandidate(topEntries, entry, limit) {
    let insertIndex = topEntries.length;
    while (
        insertIndex > 0 &&
        compareRankedCandidates(
            entry.score,
            entry.compareKey,
            topEntries[insertIndex - 1].score,
            topEntries[insertIndex - 1].compareKey
        ) < 0
    ) {
        insertIndex -= 1;
    }
    if (insertIndex >= limit) {
        return;
    }
    topEntries.splice(insertIndex, 0, entry);
    if (topEntries.length > limit) {
        topEntries.pop();
    }
}

/**
 * Parses and validates a `[[<query>` forward-link target into a vault-relative `.nom` path and stem title.
 * Bare titles always resolve to vault root; explicit `/` folder segments are validated individually.
 * @param {unknown} rawQuery Raw text typed after `[[`.
 * @returns {{ relativePath: string, title: string } | null}
 */
function parseCreateStubTargetPath(rawQuery) {
    if (typeof rawQuery !== "string") {
        return null;
    }
    const trimmed = rawQuery.trim();
    if (trimmed.length === 0 || trimmed.includes("\\")) {
        return null;
    }
    const withoutLeadingSlash = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
    if (withoutLeadingSlash.length === 0 || withoutLeadingSlash.endsWith("/")) {
        return null;
    }
    const segments = withoutLeadingSlash.split("/");
    /** @type {Array<string>} */
    const folderSegments = [];
    for (let index = 0; index < segments.length - 1; index += 1) {
        const folderCheck = validateVaultFolderName(segments[index]);
        if (!folderCheck.valid) {
            return null;
        }
        folderSegments.push(folderCheck.trimmed);
    }
    let rawStem = segments[segments.length - 1].trim();
    if (rawStem.toLowerCase().endsWith(NOM_EXTENSION)) {
        rawStem = rawStem.slice(0, -NOM_EXTENSION.length).trim();
    }
    const stemCheck = validateEntityFilenameTitle(rawStem);
    if (!stemCheck.valid) {
        return null;
    }
    const title = stemCheck.trimmed;
    const relativePath =
        folderSegments.length > 0
            ? `${folderSegments.join("/")}/${title}${NOM_EXTENSION}`
            : `${title}${NOM_EXTENSION}`;
    if (computeUtf8ByteLength(relativePath) > MAX_RELATIVE_PATH_BYTES) {
        return null;
    }
    return { relativePath, title };
}

/**
 * Compares `rawPath` against a normalized target path case-insensitively while avoiding regex
 * normalization allocations on already-normalized vault paths.
 * @param {unknown} rawPath Candidate existing entity or vault file path.
 * @param {string} targetPath Normalized proposed target path.
 * @param {string} targetLower Lowercased `targetPath`.
 * @returns {boolean}
 */
function pathsMatchCaseInsensitive(rawPath, targetPath, targetLower) {
    if (typeof rawPath !== "string" || rawPath.length === 0) {
        return false;
    }
    if (rawPath === targetPath) {
        return true;
    }
    const firstCode = rawPath.charCodeAt(0);
    const lastCode = rawPath.charCodeAt(rawPath.length - 1);
    const isTrimmedClean =
        firstCode > 0x20 &&
        lastCode > 0x20 &&
        firstCode !== 0x2f &&
        lastCode !== 0x2f &&
        !rawPath.includes("\\");
    if (isTrimmedClean) {
        return rawPath.toLowerCase() === targetLower;
    }
    const normalized = normalizeVaultRelativePath(rawPath);
    return normalized.length > 0 && normalized.toLowerCase() === targetLower;
}

/**
 * Filters and ranks block candidates inside an entity for canonical deep links.
 * @param {Array<NomBlock>} blocks Candidate blocks of the target entity.
 * @param {string} targetEntityId Target entity ID.
 * @param {string} rawBlockQuery Query typed after `:`.
 * @param {number} limit Maximum candidates.
 * @param {string} [entityLabel] Human-readable subtitle suffix identifying the entity.
 * @returns {Array<{ blockId: string, entityId: string, label: string, matchedAlias: null, subtitle: string }>}
 */
function rankBlockCandidates(
    blocks,
    targetEntityId,
    rawBlockQuery,
    limit,
    entityLabel = "current entity"
) {
    if (limit <= 0) {
        return [];
    }
    const needle = rawBlockQuery.trim().toLowerCase();
    /** @type {Array<{ candidate: { blockId: string, entityId: string, label: string, matchedAlias: null, subtitle: string }, compareKey: string, score: number }>} */
    const topEntries = [];

    for (const block of blocks ?? []) {
        const blockId = String(block.id ?? "");
        const blockDirective = String(block.directive ?? "block");
        const score = computeMatchScore(needle, blockId.toLowerCase(), blockDirective.toLowerCase(), "");
        if (score === -1) {
            continue;
        }
        if (
            topEntries.length === limit &&
            compareRankedCandidates(
                score,
                blockId,
                topEntries[limit - 1].score,
                topEntries[limit - 1].compareKey
            ) >= 0
        ) {
            continue;
        }
        insertTopRankedCandidate(
            topEntries,
            {
                candidate: {
                    blockId,
                    entityId: targetEntityId,
                    label: `:${blockId}`,
                    matchedAlias: null,
                    subtitle: `${blockDirective} block in ${entityLabel}`,
                },
                compareKey: blockId,
                score,
            },
            limit
        );
    }

    return topEntries.map((entry) => entry.candidate);
}

/**
 * Filters and ranks vault entities for `[[...` interlink autocomplete across IDs, titles, aliases, and paths.
 * @param {Array<EntitySummary>} entities Vault entity summaries.
 * @param {string} rawQuery Query typed after `[[`.
 * @param {number} limit Maximum candidates.
 * @returns {Array<{ blockId: null, entityId: string, label: string, matchedAlias: string | null, subtitle: string }>}
 */
function rankEntityCandidates(entities, rawQuery, limit) {
    if (limit <= 0) {
        return [];
    }
    const needle = rawQuery.trim().toLowerCase();
    /** @type {Array<{ candidate: { blockId: null, entityId: string, label: string, matchedAlias: string | null, subtitle: string }, compareKey: string, score: number }>} */
    const topEntries = [];

    for (const summary of entities ?? []) {
        const id = String(summary.id ?? "");
        const title = String(summary.titlePlain || id);
        const relativePath = String(summary.relativePath ?? "");
        const { matchedAlias, score } =
            needle.length === 0
                ? { matchedAlias: null, score: 0 }
                : scoreEntityLinkCandidate(
                      needle,
                      id.toLowerCase(),
                      title.toLowerCase(),
                      getEntityAliases(summary.fields),
                      relativePath.toLowerCase()
                  );
        if (score === -1) {
            continue;
        }
        if (
            topEntries.length === limit &&
            compareRankedCandidates(
                score,
                title,
                topEntries[limit - 1].score,
                topEntries[limit - 1].compareKey
            ) >= 0
        ) {
            continue;
        }
        const baseMeta = `${id} · ${relativePath}`;
        insertTopRankedCandidate(
            topEntries,
            {
                candidate: {
                    blockId: null,
                    entityId: id,
                    label: title,
                    matchedAlias,
                    subtitle: matchedAlias !== null ? `aka ${matchedAlias} · ${baseMeta}` : baseMeta,
                },
                compareKey: title,
                score,
            },
            limit
        );
    }

    return topEntries.map((entry) => entry.candidate);
}

/**
 * Sanitizes an optional explicit interlink label so `[`, `]`, `|`, and line/control breaks never
 * corrupt `[[<node_address>|<label>]]` framing (`NOM-ADDR-001`).
 * @param {string | null | undefined} rawLabel Candidate explicit display label.
 * @returns {string}
 */
function sanitizeInterlinkLabel(rawLabel) {
    if (typeof rawLabel !== "string" || rawLabel.length === 0) {
        return "";
    }
    let output = "";
    let previousSpace = false;
    for (let index = 0; index < rawLabel.length; index += 1) {
        const character = rawLabel[index];
        const code = rawLabel.charCodeAt(index);
        if (character === "[" || character === "]" || character === "|") {
            continue;
        }
        if (character === "\n" || character === "\r" || character === "\t") {
            if (!previousSpace && output.length > 0) {
                output += " ";
                previousSpace = true;
            }
            continue;
        }
        if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
            continue;
        }
        output += character;
        previousSpace = character === " ";
    }
    return output.trim();
}

/**
 * Computes an entity autocomplete rank score (`0` = exact ID/title, `1` = exact alias,
 * `2` = prefix ID/title, `3` = prefix alias, `4` = substring ID/title, `5` = substring alias,
 * `6` = substring path, `-1` = no match) and the best matched alias when an alias drove the match.
 * @param {string} needle Lowercased search query.
 * @param {string} idLower Lowercased entity ID.
 * @param {string} titleLower Lowercased filename-stem title.
 * @param {Array<string>} aliases Ordered entity aliases.
 * @param {string} pathLower Lowercased relative vault path.
 * @returns {{ matchedAlias: string | null, score: number }}
 */
function scoreEntityLinkCandidate(needle, idLower, titleLower, aliases, pathLower) {
    if (needle.length === 0) {
        return { matchedAlias: null, score: 0 };
    }
    if (idLower === needle || titleLower === needle) {
        return { matchedAlias: null, score: 0 };
    }
    let primaryScore = -1;
    if (idLower.startsWith(needle) || titleLower.startsWith(needle)) {
        primaryScore = 2;
    } else if (idLower.includes(needle) || titleLower.includes(needle)) {
        primaryScore = 4;
    }

    let bestAliasScore = -1;
    /** @type {string | null} */
    let bestAlias = null;
    for (const alias of aliases) {
        const aliasLower = alias.toLowerCase();
        let aliasScore = -1;
        if (aliasLower === needle) {
            aliasScore = 1;
        } else if (aliasLower.startsWith(needle)) {
            aliasScore = 3;
        } else if (aliasLower.includes(needle)) {
            aliasScore = 5;
        }
        if (aliasScore !== -1 && (bestAliasScore === -1 || aliasScore < bestAliasScore)) {
            bestAliasScore = aliasScore;
            bestAlias = alias;
        }
    }

    const pathScore = pathLower.includes(needle) ? 6 : -1;
    let bestScore = primaryScore;
    if (bestAliasScore !== -1 && (bestScore === -1 || bestAliasScore < bestScore)) {
        bestScore = bestAliasScore;
    }
    if (pathScore !== -1 && (bestScore === -1 || pathScore < bestScore)) {
        bestScore = pathScore;
    }
    const matchedAlias =
        bestAlias !== null && (primaryScore === -1 || bestAliasScore < primaryScore)
            ? bestAlias
            : null;
    return { matchedAlias, score: bestScore };
}
