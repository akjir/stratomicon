// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM helpers for the Raw `.nom` line-number gutter, error-range highlight overlay,
 * scroll synchronization, and Raw mode lock state.
 */

export const RAW_EDITOR_LINE_HEIGHT_PX = 21;

const LINE_NUMBER_IN_MESSAGE_PATTERN = /\(line\s+(\d+)\)/i;

/**
 * @typedef {{
 *   errorEndLine: number,
 *   errorStartLine: number,
 *   lineCount: number,
 * }} RawLineNumbersCache
 */

/**
 * @typedef {{
 *   lineNumber: number,
 *   marked: string,
 *   prefix: string,
 *   suffix: string,
 * }} RawHighlightLineSegment
 */

/**
 * Builds the framed Raw `.nom` editor DOM with a synchronized line-number gutter and highlight backdrop.
 * @param {Document} documentObject DOM document factory.
 * @returns {{
 *   rawEditorBackdrop: HTMLDivElement,
 *   rawEditorFrame: HTMLDivElement,
 *   rawEditorHighlights: HTMLDivElement,
 *   rawEditorStage: HTMLDivElement,
 *   rawLineNumbers: HTMLDivElement,
 *   rawLineNumbersList: HTMLDivElement,
 *   rawNomEditor: HTMLTextAreaElement,
 * }}
 */
export function buildRawEditorDom(documentObject) {
    const rawEditorFrame = documentObject.createElement("div");
    rawEditorFrame.className = "raw-editor-frame";
    rawEditorFrame.id = "raw-editor-frame";

    const rawLineNumbers = documentObject.createElement("div");
    rawLineNumbers.className = "raw-line-numbers";
    rawLineNumbers.id = "raw-line-numbers";
    rawLineNumbers.setAttribute("aria-hidden", "true");

    const rawLineNumbersList = documentObject.createElement("div");
    rawLineNumbersList.className = "raw-line-numbers-list";
    rawLineNumbersList.id = "raw-line-numbers-list";
    rawLineNumbers.appendChild(rawLineNumbersList);

    const rawEditorStage = documentObject.createElement("div");
    rawEditorStage.className = "raw-editor-stage";
    rawEditorStage.id = "raw-editor-stage";

    const rawEditorBackdrop = documentObject.createElement("div");
    rawEditorBackdrop.className = "raw-editor-backdrop";
    rawEditorBackdrop.id = "raw-editor-backdrop";
    rawEditorBackdrop.setAttribute("aria-hidden", "true");

    const rawEditorHighlights = documentObject.createElement("div");
    rawEditorHighlights.className = "raw-editor-highlights";
    rawEditorHighlights.id = "raw-editor-highlights";
    rawEditorBackdrop.appendChild(rawEditorHighlights);

    const rawNomEditor = documentObject.createElement("textarea");
    rawNomEditor.id = "raw-nom-editor";
    rawNomEditor.className = "raw-nom-editor";
    rawNomEditor.setAttribute("spellcheck", "false");
    rawNomEditor.setAttribute("wrap", "off");
    rawNomEditor.setAttribute("aria-label", "Raw .nom source");
    rawNomEditor.setAttribute("aria-invalid", "false");

    rawEditorStage.appendChild(rawEditorBackdrop);
    rawEditorStage.appendChild(rawNomEditor);
    rawEditorFrame.appendChild(rawLineNumbers);
    rawEditorFrame.appendChild(rawEditorStage);

    return {
        rawEditorBackdrop,
        rawEditorFrame,
        rawEditorHighlights,
        rawEditorStage,
        rawLineNumbers,
        rawLineNumbersList,
        rawNomEditor,
    };
}

/**
 * Counts the number of lines in `text` in a single pass, returning at least `1`.
 * @param {string} text Raw `.nom` source text.
 * @returns {number}
 */
export function computeLineCount(text) {
    const source = typeof text === "string" ? text : "";
    let count = 1;
    let searchFrom = 0;
    while (searchFrom < source.length) {
        const newlineIndex = source.indexOf("\n", searchFrom);
        if (newlineIndex === -1) {
            break;
        }
        count += 1;
        searchFrom = newlineIndex + 1;
    }
    return count;
}

/**
 * Returns true when Raw mode must stay locked because the active `.nom` file has an unresolved error.
 * @param {{ activeInvalidNom?: OpenedInvalidNomFile | null, activeNomDiagnostic?: NomDiagnostic | null } | null | undefined} state Shared workspace state.
 * @param {boolean} [isDirty] True when the raw editor buffer differs from the last saved source.
 * @returns {boolean}
 */
export function isRawModeLocked(state, isDirty = false) {
    if (!state) {
        return false;
    }
    if (state.activeNomDiagnostic !== null && state.activeNomDiagnostic !== undefined) {
        return true;
    }
    return state.activeInvalidNom !== null && state.activeInvalidNom !== undefined && !isDirty;
}

/**
 * Synthesizes a line-level [`NomDiagnostic`] from a generic save error when structured spans are absent.
 * @param {unknown} error Caught error from a legacy transport save failure.
 * @param {string} text Current raw `.nom` source text.
 * @returns {NomDiagnostic}
 */
export function parseFallbackDiagnosticFromError(error, text) {
    const message =
        error instanceof Error && error.message.length > 0 ? error.message : "Invalid .nom syntax.";
    const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof /** @type {Record<string, unknown>} */ (error).code === "string"
            ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (error).code)
            : "nom_syntax_error";
    const lineCount = computeLineCount(text);
    const match = message.match(LINE_NUMBER_IN_MESSAGE_PATTERN);
    const parsedLine = match ? Number.parseInt(match[1], 10) : 1;
    const clampedLine = Number.isFinite(parsedLine)
        ? Math.max(1, Math.min(lineCount, parsedLine))
        : 1;
    const targetSlice = extractSingleLine(text, clampedLine);
    const trimmedStart = countLeadingSpaces(targetSlice.lineText);
    const spanEnd = Math.max(trimmedStart + 1, targetSlice.lineText.length);
    return {
        code,
        endColumn: spanEnd + 1,
        endLine: clampedLine,
        endOffset: targetSlice.lineStartOffset + Math.min(spanEnd, targetSlice.lineText.length),
        message,
        startColumn: trimmedStart + 1,
        startLine: clampedLine,
        startOffset: targetSlice.lineStartOffset + trimmedStart,
    };
}

/**
 * Maps a [`NomDiagnostic`] onto exact per-line prefix, marked, and suffix strings for safe-DOM rendering.
 * @param {string} text Current raw `.nom` editor text.
 * @param {NomDiagnostic | null | undefined} diagnostic Structured `.nom` diagnostic or `null`.
 * @returns {{ endLine: number, segments: Array<RawHighlightLineSegment>, startLine: number } | null}
 */
export function resolveLineHighlightSegments(text, diagnostic) {
    if (!diagnostic) {
        return null;
    }
    const source = typeof text === "string" ? text : "";
    const lineCount = computeLineCount(source);
    const startLine = clampPositiveInteger(diagnostic.startLine, 1, lineCount);
    const endLine = clampPositiveInteger(diagnostic.endLine, startLine, lineCount);
    const segments = [];
    let currentLine = 1;
    let lineStart = 0;

    while (currentLine <= endLine) {
        const newlineIndex = source.indexOf("\n", lineStart);
        const lineEnd = newlineIndex === -1 ? source.length : newlineIndex;
        if (currentLine >= startLine) {
            const rawLine = source.slice(lineStart, lineEnd);
            const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            segments.push(
                buildLineSegment(cleanLine, currentLine, startLine, endLine, diagnostic)
            );
        }
        if (newlineIndex === -1) {
            break;
        }
        lineStart = newlineIndex + 1;
        currentLine += 1;
    }

    return { endLine, segments, startLine };
}

/**
 * Scrolls the Raw `.nom` textarea so the diagnostic's starting line is clearly visible.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {NomDiagnostic | null | undefined} diagnostic Active diagnostic, if any.
 */
export function scrollRawErrorIntoView(viewport, diagnostic) {
    const textarea = viewport?.rawNomEditor ?? null;
    if (!textarea || !diagnostic) {
        return;
    }
    const targetLine = Math.max(1, Math.floor(Number(diagnostic.startLine) || 1));
    const lineTopPx = (targetLine - 1) * RAW_EDITOR_LINE_HEIGHT_PX;
    const viewportHeight = Number.isFinite(textarea.clientHeight) ? textarea.clientHeight : 0;
    const currentTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    const marginPx = RAW_EDITOR_LINE_HEIGHT_PX * 2;
    const isAboveView = lineTopPx < currentTop;
    const isBelowView =
        viewportHeight > 0 && lineTopPx + RAW_EDITOR_LINE_HEIGHT_PX > currentTop + viewportHeight;
    if (isAboveView || isBelowView) {
        const desiredTop = Math.max(0, lineTopPx - marginPx);
        textarea.scrollTop = desiredTop;
    }
    syncRawEditorScroll(viewport);
}

/**
 * Synchronizes line-number gutter and highlight-overlay transforms with the Raw `.nom` textarea scroll offsets.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 */
export function syncRawEditorScroll(viewport) {
    const textarea = viewport?.rawNomEditor ?? null;
    if (!textarea) {
        return;
    }
    const scrollTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    const scrollLeft = Number.isFinite(textarea.scrollLeft) ? textarea.scrollLeft : 0;
    if (viewport.rawLineNumbersList?.style) {
        viewport.rawLineNumbersList.style.transform = `translateY(${-scrollTop}px)`;
    }
    if (viewport.rawEditorHighlights?.style) {
        viewport.rawEditorHighlights.style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
    }
}

/**
 * Renders or clears the exact error-line and `<mark>` error-range highlight inside the Raw editor backdrop.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {string} text Current raw `.nom` editor text.
 * @param {NomDiagnostic | null | undefined} diagnostic Active `.nom` diagnostic or `null`.
 */
export function syncRawErrorHighlight(documentObject, viewport, text, diagnostic) {
    if (!viewport?.rawEditorHighlights || !viewport.rawNomEditor) {
        return;
    }
    const hasDiagnostic = diagnostic !== null && diagnostic !== undefined;
    viewport.rawEditorFrame?.classList?.toggle("raw-editor-frame-error", hasDiagnostic);
    viewport.rawNomEditor.setAttribute("aria-invalid", String(hasDiagnostic));

    const resolved = resolveLineHighlightSegments(text, diagnostic);
    if (resolved === null) {
        viewport.rawEditorHighlights.replaceChildren();
        syncRawEditorScroll(viewport);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    if (resolved.startLine > 1) {
        const spacer = documentObject.createElement("div");
        spacer.className = "raw-highlight-spacer";
        spacer.style.height = `${(resolved.startLine - 1) * RAW_EDITOR_LINE_HEIGHT_PX}px`;
        fragment.appendChild(spacer);
    }

    for (const segment of resolved.segments) {
        const lineElement = documentObject.createElement("div");
        lineElement.className = "raw-highlight-error-line";
        lineElement.setAttribute("data-error-line", String(segment.lineNumber));
        if (segment.prefix.length > 0) {
            lineElement.appendChild(documentObject.createTextNode(segment.prefix));
        }
        const mark = documentObject.createElement("mark");
        mark.className = "raw-error-mark";
        mark.setAttribute("data-error-code", diagnostic.code);
        mark.textContent = segment.marked;
        lineElement.appendChild(mark);
        if (segment.suffix.length > 0) {
            lineElement.appendChild(documentObject.createTextNode(segment.suffix));
        }
        fragment.appendChild(lineElement);
    }

    viewport.rawEditorHighlights.replaceChildren(fragment);
    syncRawEditorScroll(viewport);
}

/**
 * Updates the synchronized Raw `.nom` line-number gutter, marking lines covered by `diagnostic`.
 * Skips DOM rebuilding when line count and highlighted line range are unchanged.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {string} text Current raw `.nom` editor text.
 * @param {NomDiagnostic | null | undefined} diagnostic Active `.nom` diagnostic or `null`.
 * @param {RawLineNumbersCache | null | undefined} [cache] Optional mutable cache avoiding redundant rebuilds.
 */
export function syncRawLineNumbers(documentObject, viewport, text, diagnostic, cache = null) {
    if (!viewport?.rawLineNumbersList) {
        return;
    }
    const lineCount = computeLineCount(text);
    const errorStartLine = diagnostic
        ? clampPositiveInteger(diagnostic.startLine, 1, lineCount)
        : 0;
    const errorEndLine = diagnostic
        ? clampPositiveInteger(diagnostic.endLine, errorStartLine, lineCount)
        : 0;
    const currentChildCount = viewport.rawLineNumbersList.childNodes?.length ?? 0;

    if (
        cache !== null &&
        cache !== undefined &&
        cache.lineCount === lineCount &&
        cache.errorStartLine === errorStartLine &&
        cache.errorEndLine === errorEndLine &&
        currentChildCount === lineCount
    ) {
        syncRawEditorScroll(viewport);
        return;
    }

    if (cache !== null && cache !== undefined) {
        cache.lineCount = lineCount;
        cache.errorStartLine = errorStartLine;
        cache.errorEndLine = errorEndLine;
    }

    const fragment = documentObject.createDocumentFragment();
    for (let lineNumber = 1; lineNumber <= lineCount; lineNumber += 1) {
        const lineElement = documentObject.createElement("div");
        const isErrorLine =
            errorStartLine > 0 && lineNumber >= errorStartLine && lineNumber <= errorEndLine;
        lineElement.className = isErrorLine
            ? "raw-line-number raw-line-number-error"
            : "raw-line-number";
        lineElement.setAttribute("data-line", String(lineNumber));
        if (isErrorLine) {
            lineElement.setAttribute("data-error-line", "true");
        }
        lineElement.textContent = String(lineNumber);
        fragment.appendChild(lineElement);
    }

    viewport.rawLineNumbersList.replaceChildren(fragment);
    if (viewport.rawLineNumbers?.dataset) {
        viewport.rawLineNumbers.dataset.lineCount = String(lineCount);
    }
    syncRawEditorScroll(viewport);
}

/**
 * Slices one error line into prefix, highlighted error span, and suffix text without splitting surrogate pairs.
 * @param {string} lineText Normalized single-line text without line terminator.
 * @param {number} lineNumber One-based line index.
 * @param {number} startLine First highlighted line index.
 * @param {number} endLine Last highlighted line index.
 * @param {NomDiagnostic} diagnostic Structured diagnostic coordinates.
 * @returns {RawHighlightLineSegment}
 */
function buildLineSegment(lineText, lineNumber, startLine, endLine, diagnostic) {
    const rawStartColumn = lineNumber === startLine ? diagnostic.startColumn - 1 : 0;
    const rawEndColumn = lineNumber === endLine ? diagnostic.endColumn - 1 : lineText.length;
    const startIndex = Math.max(0, Math.min(lineText.length, Math.floor(rawStartColumn)));
    let endIndex = Math.max(startIndex, Math.min(lineText.length, Math.floor(rawEndColumn)));

    if (startIndex === endIndex && startIndex < lineText.length) {
        const codeUnit = lineText.charCodeAt(startIndex);
        const isHighSurrogate =
            codeUnit >= 0xd800 && codeUnit <= 0xdbff && startIndex + 1 < lineText.length;
        endIndex = startIndex + (isHighSurrogate ? 2 : 1);
    }

    const slice = lineText.slice(startIndex, endIndex);
    return {
        lineNumber,
        marked: slice.length > 0 ? slice : " ",
        prefix: lineText.slice(0, startIndex),
        suffix: lineText.slice(endIndex),
    };
}

/**
 * Clamps a numeric coordinate into the inclusive integer range `[minimum, maximum]`.
 * @param {unknown} rawValue Candidate numeric value.
 * @param {number} minimum Inclusive lower bound.
 * @param {number} maximum Inclusive upper bound.
 * @returns {number}
 */
function clampPositiveInteger(rawValue, minimum, maximum) {
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) {
        return minimum;
    }
    return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

/**
 * Counts leading ASCII spaces or tabs on a line so fallback highlights align with visible tokens.
 * @param {string} lineText Single-line text.
 * @returns {number}
 */
function countLeadingSpaces(lineText) {
    let index = 0;
    while (index < lineText.length && (lineText[index] === " " || lineText[index] === "\t")) {
        index += 1;
    }
    return index < lineText.length ? index : 0;
}

/**
 * Extracts one 1-based line and its UTF-16 start offset from `text`.
 * @param {string} text Source text.
 * @param {number} targetLine One-based target line number.
 * @returns {{ lineStartOffset: number, lineText: string }}
 */
function extractSingleLine(text, targetLine) {
    const source = typeof text === "string" ? text : "";
    let currentLine = 1;
    let lineStart = 0;
    while (currentLine < targetLine && lineStart < source.length) {
        const newlineIndex = source.indexOf("\n", lineStart);
        if (newlineIndex === -1) {
            return { lineStartOffset: source.length, lineText: "" };
        }
        lineStart = newlineIndex + 1;
        currentLine += 1;
    }
    const nextNewline = source.indexOf("\n", lineStart);
    const rawLine = nextNewline === -1 ? source.slice(lineStart) : source.slice(lineStart, nextNewline);
    const lineText = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    return { lineStartOffset: lineStart, lineText };
}
