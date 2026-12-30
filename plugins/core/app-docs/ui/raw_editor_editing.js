// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free editing, indentation, formatting, and config helpers for the Raw `.nom` editor.
 */

export const DEFAULT_EDITOR_TAB_WIDTH = 4;
export const MAX_EDITOR_TAB_WIDTH = 8;
export const MIN_EDITOR_TAB_WIDTH = 1;
export const DEFAULT_EDITOR_CONFIG = Object.freeze({
    autoFormat: true,
    autoIndent: true,
    tabWidth: DEFAULT_EDITOR_TAB_WIDTH,
    wordWrap: false,
});

/**
 * @typedef {{
 *   autoFormat: boolean,
 *   autoIndent: boolean,
 *   tabWidth: number,
 *   wordWrap: boolean,
 * }} EditorConfig
 */

/**
 * @typedef {{
 *   changed: boolean,
 *   nextText: string,
 *   selectionEnd: number,
 *   selectionStart: number,
 * }} RawTextEditResult
 */

/**
 * Auto-outdents a closing brace `}` when typed on a whitespace-only indented line.
 * Returns `null` when normal character insertion should run instead.
 * @param {string} text Current raw `.nom` source text.
 * @param {number} rawStart Caret start offset.
 * @param {number} rawEnd Caret end offset.
 * @param {number} [tabWidth] Configured spaces per indentation level.
 * @param {boolean} [autoIndent] Whether smart auto-indent is enabled.
 * @returns {RawTextEditResult | null}
 */
export function applyRawCloseBraceEdit(
    text,
    rawStart,
    rawEnd,
    tabWidth = DEFAULT_EDITOR_TAB_WIDTH,
    autoIndent = true
) {
    if (!autoIndent) {
        return null;
    }
    const source = typeof text === "string" ? text : "";
    const start = clampOffset(rawStart, source.length);
    const end = clampOffset(rawEnd, source.length);
    if (start !== end) {
        return null;
    }
    const lineStart = findLineStart(source, start);
    const prefix = source.slice(lineStart, start);
    if (prefix.length === 0 || !isHorizontalWhitespaceOnly(prefix)) {
        return null;
    }
    const width = normalizeTabWidth(tabWidth);
    const removeCount = countOutdentChars(prefix, width);
    if (removeCount === 0) {
        return null;
    }
    const reducedIndent = prefix.slice(0, prefix.length - removeCount);
    const nextText = `${source.slice(0, lineStart)}${reducedIndent}}${source.slice(end)}`;
    const nextCaret = lineStart + reducedIndent.length + 1;
    return {
        changed: true,
        nextText,
        selectionEnd: nextCaret,
        selectionStart: nextCaret,
    };
}

/**
 * Inserts a brace-aware auto-indented newline on `Enter` in Raw Edit mode.
 * Returns `null` when `autoIndent` is disabled so default browser behavior applies.
 * @param {string} text Current raw `.nom` source text.
 * @param {number} rawStart Selection start offset.
 * @param {number} rawEnd Selection end offset.
 * @param {number} [tabWidth] Configured spaces per indentation level.
 * @param {boolean} [autoIndent] Whether smart auto-indent is enabled.
 * @returns {RawTextEditResult | null}
 */
export function applyRawEnterEdit(
    text,
    rawStart,
    rawEnd,
    tabWidth = DEFAULT_EDITOR_TAB_WIDTH,
    autoIndent = true
) {
    if (!autoIndent) {
        return null;
    }
    const source = typeof text === "string" ? text : "";
    const start = clampOffset(rawStart, source.length);
    const end = Math.max(start, clampOffset(rawEnd, source.length));
    const lineStart = findLineStart(source, start);
    const lineEnd = findLineEnd(source, end);
    const beforeCaret = source.slice(lineStart, start);
    const afterCaret = source.slice(end, lineEnd);
    const baseIndent = extractLeadingWhitespace(beforeCaret);
    const indentUnit = " ".repeat(normalizeTabWidth(tabWidth));
    const opensBlock = beforeCaret.trimEnd().endsWith("{");

    if (opensBlock && afterCaret.trimStart().startsWith("}")) {
        const leadingSpacesBeforeClose = afterCaret.length - afterCaret.trimStart().length;
        const inserted = `\n${baseIndent}${indentUnit}\n${baseIndent}`;
        const nextText =
            source.slice(0, start) + inserted + source.slice(end + leadingSpacesBeforeClose);
        const caret = start + 1 + baseIndent.length + indentUnit.length;
        return {
            changed: true,
            nextText,
            selectionEnd: caret,
            selectionStart: caret,
        };
    }

    const nextIndent = opensBlock ? `${baseIndent}${indentUnit}` : baseIndent;
    const inserted = `\n${nextIndent}`;
    const nextText = `${source.slice(0, start)}${inserted}${source.slice(end)}`;
    const caret = start + inserted.length;
    return {
        changed: true,
        nextText,
        selectionEnd: caret,
        selectionStart: caret,
    };
}

/**
 * Applies `Tab` (indent / insert spaces) or `Shift+Tab` (outdent) on a raw `.nom` text buffer.
 * @param {string} text Current raw `.nom` source text.
 * @param {number} rawStart Selection start offset.
 * @param {number} rawEnd Selection end offset.
 * @param {number} [tabWidth] Configured spaces per indentation level.
 * @param {boolean} [outdent] True for `Shift+Tab` outdenting.
 * @returns {RawTextEditResult}
 */
export function applyRawTabEdit(
    text,
    rawStart,
    rawEnd,
    tabWidth = DEFAULT_EDITOR_TAB_WIDTH,
    outdent = false
) {
    const source = typeof text === "string" ? text : "";
    const start = clampOffset(rawStart, source.length);
    const end = Math.max(start, clampOffset(rawEnd, source.length));
    const width = normalizeTabWidth(tabWidth);
    const indentUnit = " ".repeat(width);

    if (outdent) {
        return outdentSelectedLines(source, start, end, width);
    }
    const selectedText = source.slice(start, end);
    if (start !== end && selectedText.includes("\n")) {
        return indentSelectedLines(source, start, end, indentUnit);
    }
    const nextText = `${source.slice(0, start)}${indentUnit}${source.slice(end)}`;
    const caret = start + indentUnit.length;
    return {
        changed: true,
        nextText,
        selectionEnd: caret,
        selectionStart: caret,
    };
}

/**
 * Formats `.nom` source text in a single quote-aware, comment-preserving pass using `tabWidth` spaces.
 * @param {string} rawText Candidate raw `.nom` text.
 * @param {number} [tabWidth] Configured spaces per indentation level (`1..=8`).
 * @returns {string}
 */
export function formatRawNomText(rawText, tabWidth = DEFAULT_EDITOR_TAB_WIDTH) {
    const source = typeof rawText === "string" ? rawText : "";
    const width = normalizeTabWidth(tabWidth);
    const entries = collectFormattedEntries(source);
    return emitFormattedEntries(entries, width);
}

/**
 * Normalizes a raw `editor` settings object from the global `editor` domain into strict typed fields.
 * @param {Record<string, unknown> | null | undefined} rawSection Raw `editor` settings map.
 * @returns {EditorConfig}
 */
export function normalizeEditorConfig(rawSection) {
    if (!rawSection || typeof rawSection !== "object") {
        return { ...DEFAULT_EDITOR_CONFIG };
    }
    const rawAutoFormat =
        typeof rawSection.auto_format === "boolean"
            ? rawSection.auto_format
            : typeof rawSection.autoFormat === "boolean"
              ? rawSection.autoFormat
              : DEFAULT_EDITOR_CONFIG.autoFormat;
    const rawAutoIndent =
        typeof rawSection.auto_indent === "boolean"
            ? rawSection.auto_indent
            : typeof rawSection.autoIndent === "boolean"
              ? rawSection.autoIndent
              : DEFAULT_EDITOR_CONFIG.autoIndent;
    const rawTabWidth =
        rawSection.tab_width !== undefined ? rawSection.tab_width : rawSection.tabWidth;
    const rawWordWrap =
        typeof rawSection.word_wrap === "boolean"
            ? rawSection.word_wrap
            : typeof rawSection.wordWrap === "boolean"
              ? rawSection.wordWrap
              : DEFAULT_EDITOR_CONFIG.wordWrap;
    return {
        autoFormat: rawAutoFormat,
        autoIndent: rawAutoIndent,
        tabWidth: normalizeTabWidth(rawTabWidth),
        wordWrap: rawWordWrap,
    };
}

/**
 * Normalizes a candidate tab width into an integer in `[1, 8]`, falling back to `4` for invalid values.
 * @param {unknown} rawValue Candidate numeric or string value.
 * @returns {number}
 */
export function normalizeTabWidth(rawValue) {
    const numeric = typeof rawValue === "string" ? Number.parseInt(rawValue, 10) : Number(rawValue);
    if (!Number.isFinite(numeric) || numeric < MIN_EDITOR_TAB_WIDTH) {
        return DEFAULT_EDITOR_TAB_WIDTH;
    }
    return Math.min(MAX_EDITOR_TAB_WIDTH, Math.floor(numeric));
}

/**
 * Maps a cursor offset from `previousText` onto the matching logical line and content column in `nextText`.
 * @param {string} previousText Source text prior to formatting or saving.
 * @param {number} previousOffset Previous caret offset.
 * @param {string} nextText Updated text after formatting or saving.
 * @returns {number}
 */
export function resolvePreservedCursorOffset(previousText, previousOffset, nextText) {
    const before = typeof previousText === "string" ? previousText : "";
    const after = typeof nextText === "string" ? nextText : "";
    const clampedPrevious = clampOffset(previousOffset, before.length);
    const beforeLines = before.split("\n");
    const targetLocation = locateLineAndContentColumn(beforeLines, clampedPrevious);

    const afterLines = after.split("\n");
    const targetLineIndex = Math.min(targetLocation.lineIndex, Math.max(0, afterLines.length - 1));
    let lineStartOffset = 0;
    for (let index = 0; index < targetLineIndex; index += 1) {
        lineStartOffset += afterLines[index].length + 1;
    }
    const targetLine = afterLines[targetLineIndex] ?? "";
    const nextIndentLen = extractLeadingWhitespace(targetLine).length;
    const nextColumn = targetLocation.wasInsideIndent
        ? Math.min(targetLocation.rawColumn, nextIndentLen)
        : Math.min(targetLine.length, nextIndentLen + targetLocation.contentColumn);
    return clampOffset(lineStartOffset + nextColumn, after.length);
}

/**
 * Clamps a numeric offset into `[0, maxLength]`.
 * @param {unknown} rawOffset Candidate caret offset.
 * @param {number} maxLength Inclusive upper bound.
 * @returns {number}
 */
function clampOffset(rawOffset, maxLength) {
    const parsed = Number(rawOffset);
    if (!Number.isFinite(parsed)) {
        return 0;
    }
    return Math.max(0, Math.min(maxLength, Math.floor(parsed)));
}

/**
 * Splits all raw lines into normalized blank, comment, and code entries.
 * @param {string} source Raw `.nom` source text.
 * @returns {Array<{ code?: string, comment?: string | null, kind: "blank" | "comment" | "line" }>}
 */
function collectFormattedEntries(source) {
    const entries = [];
    const rawLines = source.split("\n");
    for (const rawLine of rawLines) {
        const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        collectSingleLineEntries(cleanLine, entries);
    }
    return entries;
}

/**
 * Appends normalized blank, comment, or brace-split code entries for one source line.
 * @param {string} cleanLine Single line stripped of line terminators.
 * @param {Array<{ code?: string, comment?: string | null, kind: "blank" | "comment" | "line" }>} entries Output list.
 */
function collectSingleLineEntries(cleanLine, entries) {
    const { codeSlice, commentSlice } = splitCodeAndComment(cleanLine);
    const comment = commentSlice !== null ? commentSlice.trimEnd() : null;
    if (codeSlice.trim().length === 0) {
        entries.push(
            comment !== null ? { comment, kind: "comment" } : { kind: "blank" }
        );
        return;
    }
    const fragments = splitInlineBraces(codeSlice);
    const lastIndex = fragments.length - 1;
    for (let index = 0; index < fragments.length; index += 1) {
        const normalizedCode = normalizeCodeSpacing(fragments[index]);
        if (normalizedCode.length === 0) {
            continue;
        }
        entries.push({
            code: normalizedCode,
            comment: index === lastIndex ? comment : null,
            kind: "line",
        });
    }
}

/**
 * Returns true when the next non-comment entry after `startIndex` begins a Top-Level Block header.
 * @param {Array<{ code?: string, kind: string }>} entries Parsed formatter entries.
 * @param {number} startIndex Index of the current comment entry.
 * @returns {boolean}
 */
function commentPrecedesBlock(entries, startIndex) {
    for (let index = startIndex + 1; index < entries.length; index += 1) {
        const candidate = entries[index];
        if (candidate.kind === "comment") {
            continue;
        }
        if (candidate.kind === "blank") {
            return false;
        }
        return Boolean(candidate.code?.endsWith("{"));
    }
    return false;
}

/**
 * Counts how many leading characters (1 tab or up to `tabWidth` spaces) to strip when outdenting.
 * @param {string} lineText Line text or leading whitespace slice.
 * @param {number} tabWidth Spaces per indentation level.
 * @returns {number}
 */
function countOutdentChars(lineText, tabWidth) {
    if (lineText.startsWith("\t")) {
        return 1;
    }
    let count = 0;
    while (count < tabWidth && count < lineText.length && lineText[count] === " ") {
        count += 1;
    }
    return count;
}

/**
 * Emits formatted LF-delimited `.nom` text from parsed entries using `tabWidth`-space indentation.
 * @param {Array<{ code?: string, comment?: string | null, kind: "blank" | "comment" | "line" }>} entries Parsed entries.
 * @param {number} tabWidth Spaces per indentation level.
 * @returns {string}
 */
function emitFormattedEntries(entries, tabWidth) {
    const indentUnit = " ".repeat(tabWidth);
    const lines = [];
    const state = {
        depth: 0,
        hasEmitted: false,
        pendingBlank: false,
        previousOpenedBrace: false,
        previousWasComment: false,
    };

    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry.kind === "blank") {
            if (state.hasEmitted) {
                state.pendingBlank = true;
            }
            continue;
        }
        if (entry.kind === "comment") {
            emitFormattedComment(lines, state, indentUnit, entry.comment ?? "", commentPrecedesBlock(entries, index));
            continue;
        }
        emitFormattedCodeLine(lines, state, indentUnit, entry.code ?? "", entry.comment ?? null);
    }
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/**
 * Appends one formatted code line with optional trailing comment and updates nesting state.
 * @param {Array<string>} lines Output line accumulator.
 * @param {{ depth: number, hasEmitted: boolean, pendingBlank: boolean, previousOpenedBrace: boolean, previousWasComment: boolean }} state Mutable emitter state.
 * @param {string} indentUnit Precomputed space indent for one level.
 * @param {string} code Normalized code text.
 * @param {string | null} comment Optional trailing comment.
 */
function emitFormattedCodeLine(lines, state, indentUnit, code, comment) {
    if (code === "}") {
        state.depth = Math.max(0, state.depth - 1);
        state.pendingBlank = false;
        const suffix = comment !== null ? ` ${comment}` : "";
        lines.push(`${indentUnit.repeat(state.depth)}${code}${suffix}`);
        state.hasEmitted = true;
        state.previousOpenedBrace = false;
        state.previousWasComment = false;
        return;
    }

    const needsBlockGap =
        state.depth === 1 &&
        code.endsWith("{") &&
        state.hasEmitted &&
        !state.previousOpenedBrace &&
        !state.previousWasComment;
    if ((state.pendingBlank || needsBlockGap) && state.hasEmitted && !state.previousOpenedBrace) {
        lines.push("");
    }
    state.pendingBlank = false;
    const suffix = comment !== null ? ` ${comment}` : "";
    lines.push(`${indentUnit.repeat(state.depth)}${code}${suffix}`);
    const openedBrace = code.endsWith("{");
    if (openedBrace) {
        state.depth += 1;
    }
    state.hasEmitted = true;
    state.previousOpenedBrace = openedBrace;
    state.previousWasComment = false;
}

/**
 * Appends one formatted standalone `#` comment line at the current nesting depth.
 * @param {Array<string>} lines Output line accumulator.
 * @param {{ depth: number, hasEmitted: boolean, pendingBlank: boolean, previousOpenedBrace: boolean, previousWasComment: boolean }} state Mutable emitter state.
 * @param {string} indentUnit Precomputed space indent for one level.
 * @param {string} commentText Trimmed comment text.
 * @param {boolean} precedesBlock Whether this comment introduces a `block` directive.
 */
function emitFormattedComment(lines, state, indentUnit, commentText, precedesBlock) {
    const needsBlockGap =
        state.depth === 1 &&
        precedesBlock &&
        state.hasEmitted &&
        !state.previousOpenedBrace &&
        !state.previousWasComment;
    if ((state.pendingBlank || needsBlockGap) && state.hasEmitted && !state.previousOpenedBrace) {
        lines.push("");
    }
    state.pendingBlank = false;
    lines.push(`${indentUnit.repeat(state.depth)}${commentText}`);
    state.hasEmitted = true;
    state.previousOpenedBrace = false;
    state.previousWasComment = true;
}

/**
 * Extracts leading ASCII spaces and tabs from a single line.
 * @param {string} lineText Single line string.
 * @returns {string}
 */
function extractLeadingWhitespace(lineText) {
    let index = 0;
    while (index < lineText.length && (lineText[index] === " " || lineText[index] === "\t")) {
        index += 1;
    }
    return lineText.slice(0, index);
}

/**
 * Finds the exclusive end offset of the line containing `offset`.
 * @param {string} text Source text.
 * @param {number} offset Character offset.
 * @returns {number}
 */
function findLineEnd(text, offset) {
    const newlineIndex = text.indexOf("\n", offset);
    return newlineIndex === -1 ? text.length : newlineIndex;
}

/**
 * Finds the inclusive start offset of the line containing `offset`.
 * @param {string} text Source text.
 * @param {number} offset Character offset.
 * @returns {number}
 */
function findLineStart(text, offset) {
    if (offset <= 0) {
        return 0;
    }
    const previousNewline = text.lastIndexOf("\n", offset - 1);
    return previousNewline === -1 ? 0 : previousNewline + 1;
}

/**
 * Resolves the inclusive line-block range covering `[start, end]`, excluding trailing line starts.
 * @param {string} source Source text.
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @returns {{ blockEnd: number, blockStart: number }}
 */
function findSelectedLineBlockRange(source, start, end) {
    const blockStart = findLineStart(source, start);
    const effectiveEnd = end > start && source[end - 1] === "\n" ? end - 1 : end;
    const blockEnd = findLineEnd(source, effectiveEnd);
    return { blockEnd, blockStart };
}

/**
 * Indents every line overlapped by `[start, end]` with `indentUnit` and preserves selection bounds.
 * @param {string} source Source text.
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @param {string} indentUnit Space indent string.
 * @returns {RawTextEditResult}
 */
function indentSelectedLines(source, start, end, indentUnit) {
    const { blockEnd, blockStart } = findSelectedLineBlockRange(source, start, end);
    const lines = source.slice(blockStart, blockEnd).split("\n");
    const indented = lines.map((line) => `${indentUnit}${line}`).join("\n");
    const totalAdded = lines.length * indentUnit.length;
    const nextText = `${source.slice(0, blockStart)}${indented}${source.slice(blockEnd)}`;
    return {
        changed: true,
        nextText,
        selectionEnd: end + totalAdded,
        selectionStart: start + indentUnit.length,
    };
}

/**
 * Returns true when `text` consists exclusively of ASCII spaces and tabs.
 * @param {string} text Candidate string slice.
 * @returns {boolean}
 */
function isHorizontalWhitespaceOnly(text) {
    for (let index = 0; index < text.length; index += 1) {
        if (text[index] !== " " && text[index] !== "\t") {
            return false;
        }
    }
    return true;
}

/**
 * Locates a caret offset as line index, raw column, and column relative to first non-whitespace char.
 * @param {Array<string>} lines Lines split on `\n`.
 * @param {number} offset Clamped caret offset.
 * @returns {{ contentColumn: number, lineIndex: number, rawColumn: number, wasInsideIndent: boolean }}
 */
function locateLineAndContentColumn(lines, offset) {
    let consumed = 0;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const lineEndOffset = consumed + line.length;
        if (offset <= lineEndOffset || index === lines.length - 1) {
            const rawColumn = Math.max(0, offset - consumed);
            const indentLen = extractLeadingWhitespace(line).length;
            return {
                contentColumn: Math.max(0, rawColumn - indentLen),
                lineIndex: index,
                rawColumn,
                wasInsideIndent: rawColumn <= indentLen,
            };
        }
        consumed = lineEndOffset + 1;
    }
    return { contentColumn: 0, lineIndex: 0, rawColumn: 0, wasInsideIndent: true };
}

/**
 * Collapses horizontal whitespace outside double-quoted strings to single ASCII spaces.
 * @param {string} rawCode Unquoted code fragment.
 * @returns {string}
 */
function normalizeCodeSpacing(rawCode) {
    let output = "";
    let inString = false;
    let escaped = false;
    let pendingSpace = false;

    for (let index = 0; index < rawCode.length; index += 1) {
        const character = rawCode[index];
        if (inString) {
            output += character;
            if (escaped) {
                escaped = false;
            } else if (character === "\\") {
                escaped = true;
            } else if (character === '"') {
                inString = false;
            }
            continue;
        }
        if (character === " " || character === "\t") {
            pendingSpace = output.length > 0;
            continue;
        }
        if (pendingSpace) {
            output += " ";
            pendingSpace = false;
        }
        if (character === '"') {
            inString = true;
        }
        output += character;
    }
    return output;
}

/**
 * Outdents every line overlapped by `[start, end]` by up to `tabWidth` spaces or one leading tab.
 * @param {string} source Source text.
 * @param {number} start Selection start offset.
 * @param {number} end Selection end offset.
 * @param {number} tabWidth Spaces per indentation level.
 * @returns {RawTextEditResult}
 */
function outdentSelectedLines(source, start, end, tabWidth) {
    const { blockEnd, blockStart } = findSelectedLineBlockRange(source, start, end);
    const lines = source.slice(blockStart, blockEnd).split("\n");
    const updatedLines = [];
    let firstLineRemoved = 0;
    let totalRemoved = 0;

    for (let index = 0; index < lines.length; index += 1) {
        const removed = countOutdentChars(lines[index], tabWidth);
        if (index === 0) {
            firstLineRemoved = removed;
        }
        totalRemoved += removed;
        updatedLines.push(lines[index].slice(removed));
    }

    if (totalRemoved === 0) {
        return {
            changed: false,
            nextText: source,
            selectionEnd: end,
            selectionStart: start,
        };
    }

    const nextText = `${source.slice(0, blockStart)}${updatedLines.join("\n")}${source.slice(blockEnd)}`;
    const nextStart = Math.max(blockStart, start - Math.min(firstLineRemoved, start - blockStart));
    const nextEnd = Math.max(nextStart, end - totalRemoved);
    return {
        changed: true,
        nextText,
        selectionEnd: nextEnd,
        selectionStart: nextStart,
    };
}

/**
 * Splits a single line into its code prefix and optional unquoted `#` trailing comment.
 * @param {string} line Single line without line terminators.
 * @returns {{ codeSlice: string, commentSlice: string | null }}
 */
function splitCodeAndComment(line) {
    let inString = false;
    let escaped = false;
    for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (character === "\\") {
                escaped = true;
            } else if (character === '"') {
                inString = false;
            }
            continue;
        }
        if (character === '"') {
            inString = true;
        } else if (character === "#") {
            return {
                codeSlice: line.slice(0, index),
                commentSlice: line.slice(index),
            };
        }
    }
    return { codeSlice: line, commentSlice: null };
}

/**
 * Splits unquoted inline `{` and `}` characters onto separate logical line fragments.
 * @param {string} code Code prefix without trailing comment.
 * @returns {Array<string>}
 */
function splitInlineBraces(code) {
    const fragments = [];
    let current = "";
    let inString = false;
    let escaped = false;

    for (let index = 0; index < code.length; index += 1) {
        const character = code[index];
        if (inString) {
            current += character;
            if (escaped) {
                escaped = false;
            } else if (character === "\\") {
                escaped = true;
            } else if (character === '"') {
                inString = false;
            }
            continue;
        }
        if (character === '"') {
            inString = true;
            current += character;
        } else if (character === "{") {
            if (current.trim().length > 0 && !current.endsWith(" ")) {
                current += " ";
            }
            fragments.push(`${current}{`);
            current = "";
        } else if (character === "}") {
            if (current.trim().length > 0) {
                fragments.push(current);
                current = "";
            }
            fragments.push("}");
        } else {
            current += character;
        }
    }
    if (current.trim().length > 0) {
        fragments.push(current);
    }
    return fragments;
}
