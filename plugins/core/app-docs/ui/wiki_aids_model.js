// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure models for `app-docs` wiki authoring aids:
 * - Unlinked mention term collection, occurrence-level AST scanning, and lossless right-to-left link conversion
 * - Prose-focused document word count and reading time calculations
 */

import { cloneNomFile, extractTitleFromRelativePath } from "./editor_model.js";
import { collectLinkableInlineRanges, parseInline } from "./inline.js";
import { getEntityAliases } from "./nom_ast_helpers.js";
import { computeUtf8ByteLength } from "./workspace_helpers.js";

export const DEFAULT_WORDS_PER_MINUTE = 200;
export const MAX_MENTION_TERM_BYTES = 1024;
export const MAX_MENTION_TERMS = 16;
export const MIN_MENTION_TERM_LENGTH = 2;

const BLOCK_WORD_STATS_CACHE = new WeakMap();
const INLINE_BLOCK_DIRECTIVES = new Set([
    "callout",
    "heading",
    "list",
    "properties",
    "text",
]);
const NUMBER_FORMATTER = new Intl.NumberFormat("en-US");
const PROSE_BLOCK_DIRECTIVES = new Set(["callout", "heading", "list", "text"]);
const SNIPPET_CONTEXT_CHARS = 36;
const WORD_CHAR_PATTERN = /[\p{L}\p{N}_]/u;
const WORD_TOKEN_PATTERN = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu;

/**
 * @typedef {{
 *   argIndex: number,
 *   blockDirective: string,
 *   blockId: string,
 *   endOffset: number,
 *   fieldName: string,
 *   fieldOccurrenceIndex: number,
 *   key: string,
 *   matchedTerm: string,
 *   matchedText: string,
 *   snippetAfter: string,
 *   snippetBefore: string,
 *   snippetMatch: string,
 *   sourceEntityId: string,
 *   sourceRelativePath: string,
 *   sourceTitlePlain: string,
 *   startOffset: number,
 * }} UnlinkedMentionOccurrence
 */

/**
 * @typedef {{
 *   charCount: number,
 *   childRefs: Array<unknown>,
 *   childrenRef: Array<NomBlockMember> | null,
 *   directive: string,
 *   dynamicLinks: Array<{ id: string, title: string }>,
 *   trackedFields: Array<{
 *     argIndex: number,
 *     argListRef: Array<NomArgToken> | null,
 *     argRef: NomArgToken | null,
 *     childIndex: number,
 *     fieldName: string,
 *     value: string,
 *   }>,
 *   wordCount: number,
 * }} BlockWordCacheEntry
 */

/**
 * @typedef {{
 *   blockCount: number,
 *   charCount: number,
 *   headingCount: number,
 *   readingMinutes: number,
 *   wordCount: number,
 * }} DocumentWordStats
 */

/**
 * Applies one or more verified unlinked-mention occurrences to a cloned `NomFile` AST, converting
 * each matching plain-text slice into a canonical `[[entityId]]` or `[[entityId|label]]` interlink.
 * Re-verifies exact offsets and linkability against `collectLinkableInlineRanges` right-to-left per field.
 * @param {NomFile} sourceFile Source entity `NomFile` AST (never mutated).
 * @param {string} targetEntityId Canonical Base62 ID of the linked target entity.
 * @param {string} targetTitle Filename-stem title of the linked target entity.
 * @param {Array<UnlinkedMentionOccurrence>} mentions Verified mention occurrences targeting `sourceFile`.
 * @returns {{ appliedCount: number, changed: boolean, file: NomFile }}
 */
export function applyUnlinkedMentionLinksToFile(sourceFile, targetEntityId, targetTitle, mentions) {
    const clonedFile = cloneNomFile(sourceFile);
    if (
        !clonedFile?.entity ||
        !Array.isArray(clonedFile.entity.blocks) ||
        typeof targetEntityId !== "string" ||
        targetEntityId.length === 0 ||
        !Array.isArray(mentions) ||
        mentions.length === 0
    ) {
        return { appliedCount: 0, changed: false, file: clonedFile };
    }

    /** @type {Map<string, Array<UnlinkedMentionOccurrence>>} */
    const groupedByField = new Map();
    for (const mention of mentions) {
        if (
            !mention ||
            typeof mention.blockId !== "string" ||
            typeof mention.fieldName !== "string" ||
            !Number.isInteger(mention.fieldOccurrenceIndex) ||
            mention.fieldOccurrenceIndex < 0 ||
            !Number.isInteger(mention.argIndex) ||
            mention.argIndex < 0
        ) {
            continue;
        }
        const groupKey = `${mention.blockId}\x1f${mention.fieldName}\x1f${mention.fieldOccurrenceIndex}\x1f${mention.argIndex}`;
        let group = groupedByField.get(groupKey);
        if (group === undefined) {
            group = [];
            groupedByField.set(groupKey, group);
        }
        group.push(mention);
    }

    /** @type {Map<string, NomBlock>} */
    const blocksById = new Map();
    for (const block of clonedFile.entity.blocks) {
        if (block && typeof block.id === "string" && isInlineCapableCoreBlock(block.directive)) {
            blocksById.set(block.id, block);
        }
    }

    let appliedCount = 0;
    for (const group of groupedByField.values()) {
        const sample = group[0];
        const block = blocksById.get(sample.blockId);
        if (!block) {
            continue;
        }
        const targetArg = resolveMutableBlockFieldStringArg(
            block,
            sample.fieldName,
            sample.fieldOccurrenceIndex,
            sample.argIndex
        );
        if (targetArg === null) {
            continue;
        }
        const originalValue = targetArg.value;
        const linkableRanges = collectLinkableInlineRanges(originalValue);
        const descending = [...group].sort((left, right) => {
            if (right.startOffset !== left.startOffset) {
                return right.startOffset - left.startOffset;
            }
            return right.endOffset - left.endOffset;
        });

        let updatedValue = originalValue;
        let lastAcceptedStart = originalValue.length + 1;
        for (const mention of descending) {
            const { endOffset, matchedText, startOffset } = mention;
            if (
                !Number.isInteger(startOffset) ||
                !Number.isInteger(endOffset) ||
                startOffset < 0 ||
                endOffset <= startOffset ||
                endOffset > originalValue.length ||
                endOffset > lastAcceptedStart
            ) {
                continue;
            }
            if (originalValue.slice(startOffset, endOffset) !== matchedText) {
                continue;
            }
            if (!isRangeInsideLinkable(startOffset, endOffset, linkableRanges)) {
                continue;
            }
            const replacement = buildReplacementLinkToken(targetEntityId, targetTitle, matchedText);
            updatedValue =
                updatedValue.slice(0, startOffset) + replacement + updatedValue.slice(endOffset);
            lastAcceptedStart = startOffset;
            appliedCount += 1;
        }
        if (updatedValue !== originalValue) {
            targetArg.kind = "quoted";
            targetArg.value = updatedValue;
        }
    }

    return {
        appliedCount,
        changed: appliedCount > 0,
        file: clonedFile,
    };
}

/**
 * Builds the canonical interlink token for replacing `matchedText` with a link to `targetEntityId`.
 * Exact stem matches use dynamic `[[targetEntityId]]`; aliases or differing casing preserve display
 * text via `[[targetEntityId|label]]`.
 * @param {string} targetEntityId Canonical Base62 entity ID.
 * @param {string} targetTitle Filename-stem title of the target entity.
 * @param {string} matchedText Exact matched substring from the source document.
 * @returns {string}
 */
export function buildReplacementLinkToken(targetEntityId, targetTitle, matchedText) {
    if (matchedText === targetTitle) {
        return `[[${targetEntityId}]]`;
    }
    const sanitizedLabel = sanitizeLinkLabel(matchedText);
    if (sanitizedLabel.length === 0 || sanitizedLabel === targetTitle) {
        return `[[${targetEntityId}]]`;
    }
    return `[[${targetEntityId}|${sanitizedLabel}]]`;
}

/**
 * Collects normalized, deduplicated, longest-first search terms from a document's filename stem
 * and `aliases` field for FTS5 candidate lookup and unlinked mention matching.
 * @param {EntityDetail | null | undefined} detail Active entity detail.
 * @param {NomFile | null | undefined} [activeFile] Optional live draft `NomFile` overriding aliases.
 * @returns {Array<string>}
 */
export function collectMentionSearchTerms(detail, activeFile = null) {
    if (!detail) {
        return [];
    }
    const rawCandidates = [];
    const stemTitle =
        typeof detail.title === "string" && detail.title.trim().length > 0
            ? detail.title
            : extractTitleFromRelativePath(detail.relativePath ?? "");
    if (stemTitle.trim().length > 0) {
        rawCandidates.push(stemTitle);
    }
    const entityFields = activeFile?.entity?.fields ?? detail.file?.entity?.fields ?? [];
    for (const alias of getEntityAliases(entityFields)) {
        rawCandidates.push(alias);
    }
    return normalizeSearchTerms(rawCandidates);
}

/**
 * Counts visible prose words, characters, headings, and estimated reading minutes for a `.nom` document.
 * Counts `text`, `heading`, `callout`, and `list` blocks while excluding `properties`,
 * `code`, `divider`, and namespaced `::` plugin blocks.
 * @param {NomFile | null | undefined} file Active or draft `.nom` file AST.
 * @param {Map<string, { id: string, titlePlain: string }> | null} [entityLookup] Indexed entity title lookup.
 * @returns {DocumentWordStats}
 */
export function countDocumentWords(file, entityLookup = null) {
    const blocks = Array.isArray(file?.entity?.blocks) ? file.entity.blocks : [];
    let wordCount = 0;
    let charCount = 0;
    let headingCount = 0;

    for (const block of blocks) {
        if (!block || typeof block.directive !== "string") {
            continue;
        }
        if (block.directive === "heading") {
            headingCount += 1;
        }
        if (block.directive.includes("::") || !PROSE_BLOCK_DIRECTIVES.has(block.directive)) {
            continue;
        }
        const blockStats = getOrComputeBlockWordStats(block, entityLookup);
        charCount += blockStats.charCount;
        wordCount += blockStats.wordCount;
    }

    const readingMinutes =
        wordCount === 0 ? 0 : Math.max(1, Math.round(wordCount / DEFAULT_WORDS_PER_MINUTE));
    return {
        blockCount: blocks.length,
        charCount,
        headingCount,
        readingMinutes,
        wordCount,
    };
}

/**
 * Scans one candidate source document for occurrence-level unlinked plain-text mentions of `terms`
 * inside inline-capable core `STRAT-DOC` blocks (`text`, `heading`, `callout`, `list`,
 * `properties`), strictly skipping existing links, inline code, URLs, `code`/`divider`, metadata,
 * and namespaced `::` plugin blocks.
 * @param {EntityDetail | null | undefined} sourceDetail Candidate source entity detail.
 * @param {string} targetEntityId Canonical Base62 ID of the active target entity.
 * @param {string} targetTitle Filename-stem title of the active target entity.
 * @param {Array<string>} terms Search terms (filename stem + aliases).
 * @returns {Array<UnlinkedMentionOccurrence>}
 */
export function findUnlinkedMentionsInEntity(sourceDetail, targetEntityId, targetTitle, terms) {
    void targetTitle;
    const sourceEntity = sourceDetail?.file?.entity ?? null;
    if (
        !sourceDetail ||
        !sourceEntity ||
        typeof sourceEntity.id !== "string" ||
        sourceEntity.id.length === 0 ||
        sourceEntity.id === targetEntityId
    ) {
        return [];
    }
    const normalizedTerms = normalizeSearchTerms(terms);
    if (normalizedTerms.length === 0) {
        return [];
    }
    const compiledTerms = normalizedTerms.map((term) => compileMentionTerm(term));
    const sourceTitlePlain =
        typeof sourceDetail.title === "string" && sourceDetail.title.trim().length > 0
            ? sourceDetail.title
            : extractTitleFromRelativePath(sourceDetail.relativePath ?? "") || sourceEntity.id;
    const sourceRelativePath =
        typeof sourceDetail.relativePath === "string" ? sourceDetail.relativePath : "";

    /** @type {Array<UnlinkedMentionOccurrence>} */
    const occurrences = [];
    const blocks = Array.isArray(sourceEntity.blocks) ? sourceEntity.blocks : [];
    for (const block of blocks) {
        if (!block || typeof block.id !== "string" || !isInlineCapableCoreBlock(block.directive)) {
            continue;
        }
        for (const fieldRef of extractBlockInlineFieldRefs(block)) {
            const fieldMatches = scanFieldForUnlinkedMentions(fieldRef.value, compiledTerms);
            for (const match of fieldMatches) {
                const snippet = buildMentionSnippet(
                    fieldRef.value,
                    match.startOffset,
                    match.endOffset
                );
                occurrences.push({
                    argIndex: fieldRef.argIndex,
                    blockDirective: block.directive,
                    blockId: block.id,
                    endOffset: match.endOffset,
                    fieldName: fieldRef.fieldName,
                    fieldOccurrenceIndex: fieldRef.fieldOccurrenceIndex,
                    key: `${sourceEntity.id}:${block.id}:${fieldRef.fieldName}:${fieldRef.fieldOccurrenceIndex}:${match.startOffset}:${match.endOffset}`,
                    matchedTerm: match.matchedTerm,
                    matchedText: match.matchedText,
                    snippetAfter: snippet.after,
                    snippetBefore: snippet.before,
                    snippetMatch: snippet.match,
                    sourceEntityId: sourceEntity.id,
                    sourceRelativePath,
                    sourceTitlePlain,
                    startOffset: match.startOffset,
                });
            }
        }
    }
    return occurrences;
}

/**
 * Formats a subtle human-readable word count label (`0 words`, `1 word`, `1,240 words`).
 * @param {number} wordCount Non-negative integer word count.
 * @returns {string}
 */
export function formatWordCountLabel(wordCount) {
    const safeCount = Number.isFinite(wordCount) && wordCount > 0 ? Math.floor(wordCount) : 0;
    return safeCount === 1 ? "1 word" : `${NUMBER_FORMATTER.format(safeCount)} words`;
}

/**
 * Formats a concise hover tooltip summarizing word count, character count, and reading time.
 * @param {DocumentWordStats} stats Computed document word statistics.
 * @returns {string}
 */
export function formatWordCountTooltip(stats) {
    const wordsLabel = formatWordCountLabel(stats?.wordCount ?? 0);
    const charCount =
        Number.isFinite(stats?.charCount) && stats.charCount > 0 ? Math.floor(stats.charCount) : 0;
    const charsLabel =
        charCount === 1 ? "1 character" : `${NUMBER_FORMATTER.format(charCount)} characters`;
    const minutes =
        Number.isFinite(stats?.readingMinutes) && stats.readingMinutes > 0
            ? Math.floor(stats.readingMinutes)
            : 0;
    if (minutes === 0) {
        return `${wordsLabel} · ${charsLabel}`;
    }
    return `${wordsLabel} · ${charsLabel} · ~${minutes} min read`;
}

/**
 * Invalidates any cached per-block word/character statistics for `block` after an in-place edit.
 * @param {object | null | undefined} block Mutated building block AST node.
 */
export function invalidateBlockWordStats(block) {
    if (block && typeof block === "object") {
        BLOCK_WORD_STATS_CACHE.delete(block);
    }
}

/**
 * Appends countable visible text from one parsed inline span into `parts` and records any dynamic
 * unlabeled interlink targets whose titles depend on `entityLookup`.
 * Missing interlinks contribute only their target ID (1 word) rather than an error suffix.
 * @param {Array<string>} parts Output text chunk array.
 * @param {import("./inline.js").InlineSpan} span Parsed inline span.
 * @param {Map<string, { id: string, titlePlain: string }> | null} entityLookup Entity lookup map.
 * @param {Array<{ id: string, title: string }> | null} [dynamicLinks] Optional collector for dynamic interlink titles.
 */
function appendCountableSpanText(parts, span, entityLookup, dynamicLinks = null) {
    if (
        span.type === "bold" ||
        span.type === "highlight" ||
        span.type === "italic" ||
        span.type === "strikethrough"
    ) {
        if (Array.isArray(span.children)) {
            for (const child of span.children) {
                appendCountableSpanText(parts, child, entityLookup, dynamicLinks);
            }
        } else if (typeof span.text === "string") {
            parts.push(span.text);
        }
        return;
    }
    if (span.type === "link") {
        if (typeof span.label === "string" && span.label.length > 0) {
            parts.push(span.label);
            return;
        }
        const targetId = typeof span.targetId === "string" ? span.targetId : "";
        const resolved =
            entityLookup instanceof Map && targetId.length > 0
                ? (entityLookup.get(targetId) ?? null)
                : null;
        const resolvedTitle = resolved?.titlePlain ?? targetId;
        if (dynamicLinks !== null && targetId.length > 0) {
            dynamicLinks.push({ id: targetId, title: resolvedTitle });
        }
        parts.push(resolvedTitle);
        return;
    }
    if (span.type === "external_link") {
        parts.push(span.label ?? span.target ?? "");
        return;
    }
    parts.push(span.text ?? "");
}

/**
 * Builds a lowercased-index-to-raw-index mapping array for rare Unicode strings whose `.toLowerCase()`
 * UTF-16 length differs from the original string (for example `İ`).
 * @param {string} rawSlice Source substring.
 * @returns {Array<number>}
 */
function buildLowerToRawIndexMap(rawSlice) {
    /** @type {Array<number>} */
    const map = [];
    for (let rawOffset = 0; rawOffset < rawSlice.length; ) {
        const codePoint = rawSlice.codePointAt(rawOffset);
        const step = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
        const loweredChar = rawSlice.slice(rawOffset, rawOffset + step).toLowerCase();
        for (let unit = 0; unit < loweredChar.length; unit += 1) {
            map.push(rawOffset);
        }
        rawOffset += step;
    }
    map.push(rawSlice.length);
    return map;
}

/**
 * Builds a bounded single-line context snippet around `[startOffset, endOffset)` inside `rawValue`.
 * @param {string} rawValue Full field string.
 * @param {number} startOffset Match start UTF-16 offset.
 * @param {number} endOffset Match end UTF-16 offset.
 * @returns {{ after: string, before: string, match: string }}
 */
function buildMentionSnippet(rawValue, startOffset, endOffset) {
    const contextStart = Math.max(0, startOffset - SNIPPET_CONTEXT_CHARS);
    const contextEnd = Math.min(rawValue.length, endOffset + SNIPPET_CONTEXT_CHARS);
    const rawBefore = normalizeSnippetWhitespace(rawValue.slice(contextStart, startOffset));
    const rawMatch = normalizeSnippetWhitespace(rawValue.slice(startOffset, endOffset));
    const rawAfter = normalizeSnippetWhitespace(rawValue.slice(endOffset, contextEnd));
    return {
        after: contextEnd < rawValue.length ? `${rawAfter}...` : rawAfter,
        before: contextStart > 0 ? `...${rawBefore}` : rawBefore,
        match: rawMatch,
    };
}

/**
 * Precomputes lowercased term text and boundary metadata for linear substring scanning.
 * @param {string} term Normalized candidate search term.
 * @returns {{ endsWithWordChar: boolean, lower: string, raw: string, startsWithWordChar: boolean }}
 */
function compileMentionTerm(term) {
    const firstCodePoint = term.codePointAt(0);
    const lastCodePoint = readCodePointBefore(term, term.length);
    return {
        endsWithWordChar:
            lastCodePoint !== undefined && WORD_CHAR_PATTERN.test(String.fromCodePoint(lastCodePoint)),
        lower: term.toLowerCase(),
        raw: term,
        startsWithWordChar:
            firstCodePoint !== undefined &&
            WORD_CHAR_PATTERN.test(String.fromCodePoint(firstCodePoint)),
    };
}

/**
 * Counts Unicode word tokens in `text` using a single linear pass.
 * @param {string} text Visible text string.
 * @returns {number}
 */
function countWordsInText(text) {
    let count = 0;
    WORD_TOKEN_PATTERN.lastIndex = 0;
    while (WORD_TOKEN_PATTERN.exec(text) !== null) {
        count += 1;
    }
    return count;
}

/**
 * Extracts inline-capable string field references from one core `STRAT-DOC` building block.
 * @param {NomBlock} block Building block AST node.
 * @returns {Array<{ argIndex: number, fieldName: string, fieldOccurrenceIndex: number, value: string }>}
 */
function extractBlockInlineFieldRefs(block) {
    const children = Array.isArray(block?.children) ? block.children : [];
    /** @type {Array<{ argIndex: number, fieldName: string, fieldOccurrenceIndex: number, value: string }>} */
    const refs = [];
    /** @type {Map<string, number>} */
    const occurrenceCounts = new Map();

    for (const child of children) {
        if (!child || child.kind !== "field" || typeof child.name !== "string") {
            continue;
        }
        const occurrenceIndex = occurrenceCounts.get(child.name) ?? 0;
        occurrenceCounts.set(child.name, occurrenceIndex + 1);

        const argList = Array.isArray(child.arguments) ? child.arguments : [];
        const targetArgIndex = resolveInlineFieldArgIndex(
            block.directive,
            child.name,
            argList.length
        );
        if (targetArgIndex === -1) {
            continue;
        }
        const arg = argList[targetArgIndex] ?? null;
        if (
            (arg?.kind === "quoted" || arg?.kind === "bare") &&
            typeof arg.value === "string" &&
            arg.value.length > 0
        ) {
            refs.push({
                argIndex: targetArgIndex,
                fieldName: child.name,
                fieldOccurrenceIndex: occurrenceIndex,
                value: arg.value,
            });
        }
    }
    return refs;
}

/**
 * Returns cached per-block word and character counts from `BLOCK_WORD_STATS_CACHE` when the
 * block's children, inline field values, and dynamic link titles are unchanged, recomputing only
 * mutated blocks in a single pass.
 * @param {NomBlock} block Prose building block AST node.
 * @param {Map<string, { id: string, titlePlain: string }> | null} entityLookup Indexed entity lookup.
 * @returns {BlockWordCacheEntry}
 */
function getOrComputeBlockWordStats(block, entityLookup) {
    const children = Array.isArray(block.children) ? block.children : null;
    const cached = BLOCK_WORD_STATS_CACHE.get(block);
    if (cached !== undefined && isBlockWordCacheValid(cached, block, children, entityLookup)) {
        return cached;
    }

    /** @type {Array<unknown>} */
    const childRefs = children !== null ? children.slice() : [];
    /** @type {BlockWordCacheEntry["trackedFields"]} */
    const trackedFields = [];
    /** @type {Array<{ id: string, title: string }>} */
    const dynamicLinks = [];
    let charCount = 0;
    let wordCount = 0;

    for (let childIndex = 0; childIndex < childRefs.length; childIndex += 1) {
        const child = children[childIndex];
        if (!child || child.kind !== "field" || typeof child.name !== "string") {
            continue;
        }
        const argList = Array.isArray(child.arguments) ? child.arguments : null;
        const targetArgIndex = resolveInlineFieldArgIndex(
            block.directive,
            child.name,
            argList !== null ? argList.length : 0
        );
        if (targetArgIndex === -1) {
            continue;
        }
        const arg = argList !== null ? (argList[targetArgIndex] ?? null) : null;
        const isStringToken =
            (arg?.kind === "quoted" || arg?.kind === "bare") && typeof arg.value === "string";
        const value = isStringToken ? arg.value : "";
        trackedFields.push({
            argIndex: targetArgIndex,
            argListRef: argList,
            argRef: arg,
            childIndex,
            fieldName: child.name,
            value,
        });
        if (value.length === 0) {
            continue;
        }
        const visibleText = resolveInlineCountableText(value, entityLookup, dynamicLinks);
        const trimmed = visibleText.trim();
        if (trimmed.length === 0) {
            continue;
        }
        charCount += trimmed.length;
        wordCount += countWordsInText(trimmed);
    }

    /** @type {BlockWordCacheEntry} */
    const nextEntry = {
        charCount,
        childRefs,
        childrenRef: children,
        directive: block.directive,
        dynamicLinks,
        trackedFields,
        wordCount,
    };
    BLOCK_WORD_STATS_CACHE.set(block, nextEntry);
    return nextEntry;
}

/**
 * Verifies in O(children + trackedFields + dynamicLinks) reference checks whether `cached` still
 * matches `block` and `entityLookup` without parsing inline syntax or running word regexes.
 * @param {BlockWordCacheEntry} cached Cached per-block stats entry.
 * @param {NomBlock} block Candidate block AST node.
 * @param {Array<NomBlockMember> | null} children Current `block.children` reference.
 * @param {Map<string, { id: string, titlePlain: string }> | null} entityLookup Indexed entity lookup.
 * @returns {boolean}
 */
function isBlockWordCacheValid(cached, block, children, entityLookup) {
    if (cached.directive !== block.directive || cached.childrenRef !== children) {
        return false;
    }
    const childCount = children !== null ? children.length : 0;
    if (cached.childRefs.length !== childCount) {
        return false;
    }
    for (let index = 0; index < childCount; index += 1) {
        if (children[index] !== cached.childRefs[index]) {
            return false;
        }
    }
    for (let index = 0; index < cached.trackedFields.length; index += 1) {
        const tracked = cached.trackedFields[index];
        const child = children !== null ? children[tracked.childIndex] : null;
        if (
            !child ||
            child.kind !== "field" ||
            child.name !== tracked.fieldName ||
            child.arguments !== tracked.argListRef
        ) {
            return false;
        }
        const arg =
            tracked.argListRef !== null ? (tracked.argListRef[tracked.argIndex] ?? null) : null;
        const currentValue =
            (arg?.kind === "quoted" || arg?.kind === "bare") && typeof arg.value === "string"
                ? arg.value
                : "";
        if (arg !== tracked.argRef || currentValue !== tracked.value) {
            return false;
        }
    }
    for (let index = 0; index < cached.dynamicLinks.length; index += 1) {
        const link = cached.dynamicLinks[index];
        const currentTitle =
            (entityLookup instanceof Map ? entityLookup.get(link.id)?.titlePlain : null) ??
            link.id;
        if (currentTitle !== link.title) {
            return false;
        }
    }
    return true;
}

/**
 * Returns true when `directive` is one of the 6 inline-capable mandatory core `STRAT-DOC` blocks.
 * Strictly excludes namespaced `::` plugin blocks, `code`, and `divider`.
 * @param {unknown} directive Block directive name.
 * @returns {boolean}
 */
function isInlineCapableCoreBlock(directive) {
    return (
        typeof directive === "string" &&
        !directive.includes("::") &&
        INLINE_BLOCK_DIRECTIVES.has(directive)
    );
}

/**
 * Returns true when `[startOffset, endOffset)` sits completely inside one linkable inline range.
 * @param {number} startOffset Inclusive UTF-16 start offset.
 * @param {number} endOffset Exclusive UTF-16 end offset.
 * @param {Array<{ end: number, start: number }>} linkableRanges Sorted linkable ranges.
 * @returns {boolean}
 */
function isRangeInsideLinkable(startOffset, endOffset, linkableRanges) {
    for (const range of linkableRanges) {
        if (startOffset >= range.start && endOffset <= range.end) {
            return true;
        }
        if (range.start > startOffset) {
            break;
        }
    }
    return false;
}

/**
 * Returns true when `[startOffset, endOffset)` satisfies Unicode word-boundary rules inside `rawValue`.
 * @param {string} rawValue Full source field value.
 * @param {number} startOffset Candidate match start UTF-16 offset.
 * @param {number} endOffset Candidate match end UTF-16 offset.
 * @param {{ endsWithWordChar: boolean, startsWithWordChar: boolean }} compiledTerm Compiled term metadata.
 * @returns {boolean}
 */
function isValidMentionBoundary(rawValue, startOffset, endOffset, compiledTerm) {
    if (compiledTerm.startsWithWordChar && startOffset > 0) {
        const previousCodePoint = readCodePointBefore(rawValue, startOffset);
        if (
            previousCodePoint !== undefined &&
            WORD_CHAR_PATTERN.test(String.fromCodePoint(previousCodePoint))
        ) {
            return false;
        }
    }
    if (compiledTerm.endsWithWordChar && endOffset < rawValue.length) {
        const nextCodePoint = rawValue.codePointAt(endOffset);
        if (
            nextCodePoint !== undefined &&
            WORD_CHAR_PATTERN.test(String.fromCodePoint(nextCodePoint))
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Normalizes, validates, deduplicates (case-insensitively), and sorts candidate search terms
 * longest-first within `MAX_MENTION_TERMS` and `MAX_MENTION_TERM_BYTES`.
 * @param {Array<unknown>} rawTerms Candidate term strings.
 * @returns {Array<string>}
 */
function normalizeSearchTerms(rawTerms) {
    /** @type {Array<string>} */
    const filtered = [];
    /** @type {Set<string>} */
    const seenLower = new Set();

    for (const rawTerm of Array.isArray(rawTerms) ? rawTerms : []) {
        if (typeof rawTerm !== "string") {
            continue;
        }
        const trimmed = rawTerm.trim();
        if (
            trimmed.length < MIN_MENTION_TERM_LENGTH ||
            trimmed.includes("\0") ||
            trimmed.includes("\r") ||
            trimmed.includes("\n") ||
            trimmed.includes("[[") ||
            trimmed.includes("]]") ||
            computeUtf8ByteLength(trimmed) > MAX_MENTION_TERM_BYTES
        ) {
            continue;
        }
        const lowered = trimmed.toLowerCase();
        if (seenLower.has(lowered)) {
            continue;
        }
        seenLower.add(lowered);
        filtered.push(trimmed);
    }

    filtered.sort((left, right) => {
        if (right.length !== left.length) {
            return right.length - left.length;
        }
        return left.localeCompare(right);
    });
    return filtered.slice(0, MAX_MENTION_TERMS);
}

/**
 * Collapses embedded line breaks and tabs into single spaces for compact one-line drawer snippets.
 * @param {string} value Raw snippet slice.
 * @returns {string}
 */
function normalizeSnippetWhitespace(value) {
    return value.replace(/[\r\n\t]+/g, " ");
}

/**
 * Reads the Unicode scalar code point immediately preceding `offset` in `text`.
 * @param {string} text Source string.
 * @param {number} offset UTF-16 offset (`> 0`).
 * @returns {number | undefined}
 */
function readCodePointBefore(text, offset) {
    if (offset <= 0 || offset > text.length) {
        return undefined;
    }
    let cursor = offset - 1;
    const unit = text.charCodeAt(cursor);
    if (unit >= 0xdc00 && unit <= 0xdfff && cursor > 0) {
        const high = text.charCodeAt(cursor - 1);
        if (high >= 0xd800 && high <= 0xdbff) {
            cursor -= 1;
        }
    }
    return text.codePointAt(cursor);
}

/**
 * Resolves the zero-based string argument index for an inline-capable block field, or `-1` if skipped.
 * Supports both unified 3-arg `list` `item <depth> <kind> <text>` and legacy 2-arg `list` items.
 * @param {string} directive Block directive name.
 * @param {string} fieldName Direct field name.
 * @param {number} argCount Number of arguments present on the field statement.
 * @returns {number}
 */
function resolveInlineFieldArgIndex(directive, fieldName, argCount) {
    if (directive === "text") {
        return fieldName === "body" && argCount >= 1 ? 0 : -1;
    }
    if (directive === "heading") {
        return fieldName === "text" && argCount >= 1 ? 0 : -1;
    }
    if (directive === "callout") {
        return (fieldName === "heading" || fieldName === "body") && argCount >= 1 ? 0 : -1;
    }
    if (directive === "list") {
        if (fieldName !== "item") {
            return -1;
        }
        return argCount >= 3 ? 2 : argCount === 2 ? 1 : -1;
    }
    if (directive === "properties") {
        return argCount >= 1 ? 0 : -1;
    }
    return -1;
}

/**
 * Converts raw `.nom` inline text into countable visible prose text using `parseInline`.
 * @param {string} input Raw inline syntax string.
 * @param {Map<string, { id: string, titlePlain: string }> | null} entityLookup Indexed entity lookup.
 * @returns {string}
 */
function resolveInlineCountableText(input, entityLookup, dynamicLinks = null) {
    if (typeof input !== "string" || input.length === 0) {
        return "";
    }
    /** @type {Array<string>} */
    const parts = [];
    for (const span of parseInline(input)) {
        appendCountableSpanText(parts, span, entityLookup, dynamicLinks);
    }
    return parts.join("");
}

/**
 * Locates the mutable `NOM Base 1.0.0` string argument token matching `(fieldName, fieldOccurrenceIndex, argIndex)` on `block`.
 * @param {NomBlock} block Cloned target building block.
 * @param {string} fieldName Direct field name.
 * @param {number} fieldOccurrenceIndex Zero-based occurrence index among same-named fields.
 * @param {number} argIndex Zero-based argument slot index.
 * @returns {NomArgToken | null}
 */
function resolveMutableBlockFieldStringArg(block, fieldName, fieldOccurrenceIndex, argIndex) {
    const children = Array.isArray(block.children) ? block.children : [];
    let matchedOccurrence = 0;
    for (const child of children) {
        if (!child || child.kind !== "field" || child.name !== fieldName) {
            continue;
        }
        if (matchedOccurrence === fieldOccurrenceIndex) {
            const argList = Array.isArray(child.arguments) ? child.arguments : [];
            const expectedArgIndex = resolveInlineFieldArgIndex(
                block.directive,
                fieldName,
                argList.length
            );
            if (expectedArgIndex === -1 || expectedArgIndex !== argIndex) {
                return null;
            }
            const arg = argList[argIndex] ?? null;
            return (arg?.kind === "quoted" || arg?.kind === "bare") && typeof arg.value === "string"
                ? /** @type {NomArgToken} */ (arg)
                : null;
        }
        matchedOccurrence += 1;
    }
    return null;
}

/**
 * Sanitizes a custom interlink label so `[[id|label]]` never contains illegal delimiters or line breaks.
 * @param {string} rawLabel Matched source text.
 * @returns {string}
 */
function sanitizeLinkLabel(rawLabel) {
    return String(rawLabel ?? "")
        .replace(/[\r\n\0]+/g, " ")
        .replace(/\[\[/g, "[")
        .replace(/\]\]/g, "]")
        .trim();
}

/**
 * Scans one field string across its linkable inline ranges for non-overlapping, boundary-checked mentions.
 * @param {string} rawValue Source field value.
 * @param {Array<{ endsWithWordChar: boolean, lower: string, raw: string, startsWithWordChar: boolean }>} compiledTerms Longest-first compiled terms.
 * @returns {Array<{ endOffset: number, matchedTerm: string, matchedText: string, startOffset: number }>}
 */
function scanFieldForUnlinkedMentions(rawValue, compiledTerms) {
    const linkableRanges = collectLinkableInlineRanges(rawValue);
    if (linkableRanges.length === 0) {
        return [];
    }
    /** @type {Array<{ endOffset: number, matchedTerm: string, matchedText: string, startOffset: number }>} */
    const accepted = [];

    for (const range of linkableRanges) {
        const rawSlice = rawValue.slice(range.start, range.end);
        if (rawSlice.length < MIN_MENTION_TERM_LENGTH) {
            continue;
        }
        const lowerSlice = rawSlice.toLowerCase();
        const lowerToRaw =
            lowerSlice.length === rawSlice.length ? null : buildLowerToRawIndexMap(rawSlice);
        /** @type {Array<{ endOffset: number, matchedTerm: string, matchedText: string, startOffset: number }>} */
        const rangeCandidates = [];

        for (const term of compiledTerms) {
            const needle = term.lower;
            if (needle.length === 0 || needle.length > lowerSlice.length) {
                continue;
            }
            let searchFrom = 0;
            while (searchFrom <= lowerSlice.length - needle.length) {
                const lowerStart = lowerSlice.indexOf(needle, searchFrom);
                if (lowerStart === -1) {
                    break;
                }
                const lowerEnd = lowerStart + needle.length;
                if (
                    lowerToRaw !== null &&
                    ((lowerStart > 0 && lowerToRaw[lowerStart] === lowerToRaw[lowerStart - 1]) ||
                        (lowerEnd < lowerSlice.length &&
                            lowerToRaw[lowerEnd] === lowerToRaw[lowerEnd - 1]))
                ) {
                    searchFrom = lowerStart + 1;
                    continue;
                }
                const localRawStart = lowerToRaw === null ? lowerStart : lowerToRaw[lowerStart];
                const localRawEnd = lowerToRaw === null ? lowerEnd : lowerToRaw[lowerEnd];
                const startOffset = range.start + localRawStart;
                const endOffset = range.start + localRawEnd;
                if (
                    endOffset > startOffset &&
                    isValidMentionBoundary(rawValue, startOffset, endOffset, term)
                ) {
                    rangeCandidates.push({
                        endOffset,
                        matchedTerm: term.raw,
                        matchedText: rawValue.slice(startOffset, endOffset),
                        startOffset,
                    });
                }
                searchFrom = lowerStart + 1;
            }
        }

        rangeCandidates.sort((left, right) => {
            if (left.startOffset !== right.startOffset) {
                return left.startOffset - right.startOffset;
            }
            return right.endOffset - left.endOffset;
        });

        let lastEnd = -1;
        for (const candidate of rangeCandidates) {
            if (candidate.startOffset < lastEnd) {
                continue;
            }
            accepted.push(candidate);
            lastEnd = candidate.endOffset;
        }
    }

    return accepted;
}
