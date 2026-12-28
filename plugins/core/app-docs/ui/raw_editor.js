// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM helpers for the Raw `.nom` line-number gutter, error-range highlight overlay,
 * scroll synchronization, and Raw mode lock state.
 */

import { normalizeTabWidth } from "./raw_editor_editing.js";
import {
    RAW_EDITOR_LINE_HEIGHT_PX,
    RAW_WRAP_CONTINUATION_GLYPH,
    computeVisualLineHeightPx,
    computeVisualLineTopPx,
    visualRowCountsEqual,
} from "./raw_editor_wrap.js";

export { RAW_EDITOR_LINE_HEIGHT_PX } from "./raw_editor_wrap.js";

const LINE_NUMBER_IN_MESSAGE_PATTERN = /\(line\s+(\d+)\)/i;

/**
 * @typedef {{
 *   activeLine: number,
 *   errorEndLine: number,
 *   errorStartLine: number,
 *   lineCount: number,
 *   visualRowCounts?: Array<number> | null,
 *   wasWrapped?: boolean,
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
 * Builds the framed Raw `.nom` editor DOM with a fixed-height zero-shift top status/error bar,
 * synchronized line-number gutter, and highlight backdrop.
 * @param {Document} documentObject DOM document factory.
 * @param {string} [idPrefix] Optional DOM ID prefix for secondary split panes (`""` or `"right-"`).
 * @returns {{
 *   rawActiveLineHighlight: HTMLDivElement,
 *   rawAutoFormatIndicator: HTMLSpanElement,
 *   rawEditorBackdrop: HTMLDivElement,
 *   rawEditorBody: HTMLDivElement,
 *   rawEditorFrame: HTMLDivElement,
 *   rawEditorHighlights: HTMLDivElement,
 *   rawEditorStage: HTMLDivElement,
 *   rawEditorTopBar: HTMLDivElement,
 *   rawErrorBanner: HTMLDivElement,
 *   rawErrorJumpButton: HTMLButtonElement,
 *   rawErrorLocation: HTMLSpanElement,
 *   rawErrorMessage: HTMLSpanElement,
 *   rawLineNumbers: HTMLDivElement,
 *   rawLineNumbersList: HTMLDivElement,
 *   rawNomEditor: HTMLTextAreaElement,
 *   rawNote: HTMLSpanElement,
 *   rawStatusDot: HTMLSpanElement,
 *   rawStatusStrip: HTMLDivElement,
 *   rawWrapMeasure: HTMLDivElement,
 * }}
 */
export function buildRawEditorDom(documentObject, idPrefix = "") {
    const prefix = typeof idPrefix === "string" ? idPrefix : "";
    const elementId = (baseId) => `${prefix}${baseId}`;

    const rawEditorFrame = documentObject.createElement("div");
    rawEditorFrame.className = "raw-editor-frame";
    rawEditorFrame.id = elementId("raw-editor-frame");

    const topBarParts = buildRawEditorTopBarDom(documentObject, prefix);

    const rawEditorBody = documentObject.createElement("div");
    rawEditorBody.className = "raw-editor-body";
    rawEditorBody.id = elementId("raw-editor-body");

    const rawLineNumbers = documentObject.createElement("div");
    rawLineNumbers.className = "raw-line-numbers";
    rawLineNumbers.id = elementId("raw-line-numbers");
    rawLineNumbers.setAttribute("aria-hidden", "true");

    const rawLineNumbersList = documentObject.createElement("div");
    rawLineNumbersList.className = "raw-line-numbers-list";
    rawLineNumbersList.id = elementId("raw-line-numbers-list");
    rawLineNumbers.appendChild(rawLineNumbersList);

    const rawEditorStage = documentObject.createElement("div");
    rawEditorStage.className = "raw-editor-stage";
    rawEditorStage.id = elementId("raw-editor-stage");

    const rawEditorBackdrop = documentObject.createElement("div");
    rawEditorBackdrop.className = "raw-editor-backdrop";
    rawEditorBackdrop.id = elementId("raw-editor-backdrop");
    rawEditorBackdrop.setAttribute("aria-hidden", "true");

    const rawActiveLineHighlight = documentObject.createElement("div");
    rawActiveLineHighlight.className = "raw-active-line-highlight";
    rawActiveLineHighlight.id = elementId("raw-active-line-highlight");
    rawActiveLineHighlight.hidden = true;
    rawEditorBackdrop.appendChild(rawActiveLineHighlight);

    const rawEditorHighlights = documentObject.createElement("div");
    rawEditorHighlights.className = "raw-editor-highlights";
    rawEditorHighlights.id = elementId("raw-editor-highlights");
    rawEditorBackdrop.appendChild(rawEditorHighlights);

    const rawWrapMeasure = documentObject.createElement("div");
    rawWrapMeasure.className = "raw-wrap-measure";
    rawWrapMeasure.id = elementId("raw-wrap-measure");
    rawWrapMeasure.setAttribute("aria-hidden", "true");

    const rawNomEditor = documentObject.createElement("textarea");
    rawNomEditor.id = elementId("raw-nom-editor");
    rawNomEditor.className = "raw-nom-editor";
    rawNomEditor.setAttribute("spellcheck", "false");
    rawNomEditor.setAttribute("wrap", "off");
    rawNomEditor.setAttribute("aria-label", "Raw .nom source");
    rawNomEditor.setAttribute("aria-invalid", "false");

    rawEditorStage.appendChild(rawEditorBackdrop);
    rawEditorStage.appendChild(rawWrapMeasure);
    rawEditorStage.appendChild(rawNomEditor);
    rawEditorBody.appendChild(rawLineNumbers);
    rawEditorBody.appendChild(rawEditorStage);
    rawEditorFrame.appendChild(topBarParts.rawEditorTopBar);
    rawEditorFrame.appendChild(rawEditorBody);

    return {
        rawActiveLineHighlight,
        rawAutoFormatIndicator: topBarParts.rawAutoFormatIndicator,
        rawEditorBackdrop,
        rawEditorBody,
        rawEditorFrame,
        rawEditorHighlights,
        rawEditorStage,
        rawEditorTopBar: topBarParts.rawEditorTopBar,
        rawErrorBanner: topBarParts.rawErrorBanner,
        rawErrorJumpButton: topBarParts.rawErrorJumpButton,
        rawErrorLocation: topBarParts.rawErrorLocation,
        rawErrorMessage: topBarParts.rawErrorMessage,
        rawLineNumbers,
        rawLineNumbersList,
        rawNomEditor,
        rawNote: topBarParts.rawNote,
        rawStatusDot: topBarParts.rawStatusDot,
        rawStatusStrip: topBarParts.rawStatusStrip,
        rawWrapMeasure,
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
 * Focuses the Raw `.nom` textarea, selects the active diagnostic span, and scrolls it into view.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {NomDiagnostic | null | undefined} diagnostic Active diagnostic, if any.
 * @param {Array<number> | null | undefined} [visualRowCounts] Optional per-line visual row counts when wrap is enabled.
 * @returns {boolean}
 */
export function jumpToRawDiagnostic(viewport, diagnostic, visualRowCounts = null) {
    const textarea = viewport?.rawNomEditor ?? null;
    if (!textarea || !diagnostic) {
        return false;
    }
    const textLength = typeof textarea.value === "string" ? textarea.value.length : 0;
    const startOffset = clampPositiveInteger(diagnostic.startOffset ?? 0, 0, textLength);
    const endOffset = clampPositiveInteger(diagnostic.endOffset ?? startOffset, startOffset, textLength);
    if (typeof textarea.focus === "function") {
        textarea.focus();
    }
    if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(startOffset, endOffset);
    }
    scrollRawErrorIntoView(viewport, diagnostic, visualRowCounts);
    return true;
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
 * @param {Array<number> | null | undefined} [visualRowCounts] Optional per-line visual row counts when wrap is enabled.
 */
export function scrollRawErrorIntoView(viewport, diagnostic, visualRowCounts = null) {
    const textarea = viewport?.rawNomEditor ?? null;
    if (!textarea || !diagnostic) {
        return;
    }
    const targetLine = Math.max(1, Math.floor(Number(diagnostic.startLine) || 1));
    const lineTopPx = computeVisualLineTopPx(targetLine, visualRowCounts);
    const lineHeightPx = computeVisualLineHeightPx(targetLine, visualRowCounts);
    const viewportHeight = Number.isFinite(textarea.clientHeight) ? textarea.clientHeight : 0;
    const currentTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    const marginPx = RAW_EDITOR_LINE_HEIGHT_PX * 2;
    const isAboveView = lineTopPx < currentTop;
    const isBelowView = viewportHeight > 0 && lineTopPx + lineHeightPx > currentTop + viewportHeight;
    if (isAboveView || isBelowView) {
        const desiredTop = Math.max(0, lineTopPx - marginPx);
        textarea.scrollTop = desiredTop;
    }
    syncRawEditorScroll(viewport);
}

/**
 * Synchronizes the full logical-line active highlight band inside `.raw-editor-backdrop`
 * so single and soft-wrapped active logical lines remain visually grouped across all visual rows.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {number} activeLine One-based active caret line number (`0` when unfocused/omitted).
 * @param {Array<number> | null | undefined} [visualRowCounts] Optional per-line visual row counts when wrap is enabled.
 */
export function syncRawActiveLineHighlight(viewport, activeLine, visualRowCounts = null) {
    const band = viewport?.rawActiveLineHighlight ?? null;
    if (!band) {
        return;
    }
    const normalizedLine =
        Number.isFinite(activeLine) && activeLine >= 1 ? Math.floor(activeLine) : 0;
    if (normalizedLine === 0) {
        band.hidden = true;
        band.classList?.remove("raw-active-line-highlight-wrapped");
        if (band.dataset) {
            band.dataset.activeLine = "0";
            band.dataset.topPx = "0";
            band.dataset.wrapRows = "1";
        }
        return;
    }
    const topPx = computeVisualLineTopPx(normalizedLine, visualRowCounts);
    const heightPx = computeVisualLineHeightPx(normalizedLine, visualRowCounts);
    const rows = Math.max(1, Math.round(heightPx / RAW_EDITOR_LINE_HEIGHT_PX));
    band.hidden = false;
    if (band.style) {
        band.style.height = `${heightPx}px`;
    }
    band.classList?.toggle("raw-active-line-highlight-wrapped", rows > 1);
    if (band.dataset) {
        band.dataset.activeLine = String(normalizedLine);
        band.dataset.topPx = String(topPx);
        band.dataset.wrapRows = String(rows);
    }
}

/**
 * Synchronizes line-number gutter, active-line band, and highlight-overlay transforms with the Raw `.nom` textarea scroll offsets.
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
    if (viewport.rawActiveLineHighlight?.style && !viewport.rawActiveLineHighlight.hidden) {
        const activeTopPx = Number(viewport.rawActiveLineHighlight.dataset?.topPx ?? 0);
        const offsetPx = Number.isFinite(activeTopPx) ? activeTopPx - scrollTop : -scrollTop;
        viewport.rawActiveLineHighlight.style.transform = `translateY(${offsetPx}px)`;
    }
    if (viewport.rawEditorHighlights?.style) {
        viewport.rawEditorHighlights.style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
    }
}

/**
 * Synchronizes the CSS `--raw-tab-size` variable on the Raw editor frame so textarea and backdrop match.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {number} tabWidth Configured tab width in spaces (`1..=8`).
 */
export function syncRawEditorTabSize(viewport, tabWidth) {
    const normalized = normalizeTabWidth(tabWidth);
    const frameStyle = viewport?.rawEditorFrame?.style ?? null;
    if (frameStyle && typeof frameStyle.setProperty === "function") {
        frameStyle.setProperty("--raw-tab-size", String(normalized));
    }
}

/**
 * Updates the zero-shift in-frame error/warning overlay without altering frame or text layout geometry.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {NomDiagnostic | null | undefined} diagnostic Active structured Layer 1 `.nom` diagnostic or `null`.
 * @param {string | null} [fallbackMessage] Optional non-structured error message when `diagnostic` is absent.
 * @param {string | null} [layer2Notice] Optional non-blocking Layer 2 validation/ruleset notice when Layer 1 is valid.
 */
export function syncRawErrorOverlay(
    viewport,
    diagnostic,
    fallbackMessage = null,
    layer2Notice = null
) {
    const banner = viewport?.rawErrorBanner ?? null;
    if (!banner) {
        return;
    }
    const errorMessage =
        diagnostic?.message ?? (typeof fallbackMessage === "string" ? fallbackMessage : "");
    const warningMessage =
        errorMessage.length === 0 && typeof layer2Notice === "string" ? layer2Notice : "";
    const message = errorMessage || warningMessage;
    const isWarningOnly = errorMessage.length === 0 && warningMessage.length > 0;

    if (!message) {
        banner.hidden = true;
        banner.title = "";
        banner.classList?.remove("raw-error-overlay-warning");
        if (viewport.rawErrorLocation) {
            viewport.rawErrorLocation.textContent = "";
            viewport.rawErrorLocation.hidden = true;
        }
        if (viewport.rawErrorMessage) {
            viewport.rawErrorMessage.textContent = "";
        } else {
            banner.textContent = "";
        }
        if (viewport.rawErrorJumpButton) {
            viewport.rawErrorJumpButton.hidden = true;
        }
        return;
    }

    banner.classList?.toggle("raw-error-overlay-warning", isWarningOnly);
    const hasCoordinates =
        !isWarningOnly &&
        diagnostic !== null &&
        diagnostic !== undefined &&
        Number.isFinite(diagnostic.startLine) &&
        Number.isFinite(diagnostic.startColumn);
    if (viewport.rawErrorLocation) {
        viewport.rawErrorLocation.textContent = isWarningOnly
            ? "Schema"
            : hasCoordinates
              ? `Line ${diagnostic.startLine}, Col ${diagnostic.startColumn}`
              : "Error";
        viewport.rawErrorLocation.hidden = false;
    }
    if (viewport.rawErrorMessage) {
        viewport.rawErrorMessage.textContent = message;
    } else {
        banner.textContent = message;
    }
    if (viewport.rawErrorJumpButton) {
        viewport.rawErrorJumpButton.hidden = !hasCoordinates;
    }
    banner.title = message;
    banner.hidden = false;
}

/**
 * Renders or clears the exact error-line and `<mark>` error-range highlight inside the Raw editor backdrop.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {string} text Current raw `.nom` editor text.
 * @param {NomDiagnostic | null | undefined} diagnostic Active `.nom` diagnostic or `null`.
 * @param {Array<number> | null | undefined} [visualRowCounts] Optional per-line visual row counts when wrap is enabled.
 */
export function syncRawErrorHighlight(
    documentObject,
    viewport,
    text,
    diagnostic,
    visualRowCounts = null
) {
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
        spacer.style.height = `${computeVisualLineTopPx(resolved.startLine, visualRowCounts)}px`;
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
 * Updates the synchronized Raw `.nom` line-number gutter, wrapped continuation markers, and active/error states.
 * Uses incremental append/remove and range diffs when the gutter is already mounted, avoiding
 * full `lineCount` DOM rebuilds on single-line edits or caret movements.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {string} text Current raw `.nom` editor text.
 * @param {NomDiagnostic | null | undefined} diagnostic Active `.nom` diagnostic or `null`.
 * @param {RawLineNumbersCache | null | undefined} [cache] Optional mutable cache avoiding redundant rebuilds.
 * @param {number} [activeLine] Optional one-based active caret line number (`0` when unfocused/omitted).
 * @param {number | null} [precomputedLineCount] Optional precomputed line count from a single-pass scan.
 * @param {Array<number> | null | undefined} [visualRowCounts] Optional per-line visual row counts when wrap is enabled.
 */
export function syncRawLineNumbers(
    documentObject,
    viewport,
    text,
    diagnostic,
    cache = null,
    activeLine = 0,
    precomputedLineCount = null,
    visualRowCounts = null
) {
    if (!viewport?.rawLineNumbersList) {
        return;
    }
    const listElement = viewport.rawLineNumbersList;
    const lineCount =
        Number.isSafeInteger(precomputedLineCount) && precomputedLineCount >= 1
            ? precomputedLineCount
            : computeLineCount(text);
    const isWrapped = Array.isArray(visualRowCounts) && visualRowCounts.length > 0;
    const effectiveRowCounts = isWrapped ? visualRowCounts : null;
    const errorStartLine = diagnostic
        ? clampPositiveInteger(diagnostic.startLine, 1, lineCount)
        : 0;
    const errorEndLine = diagnostic
        ? clampPositiveInteger(diagnostic.endLine, errorStartLine, lineCount)
        : 0;
    const normalizedActiveLine =
        Number.isFinite(activeLine) && activeLine >= 1 && activeLine <= lineCount
            ? Math.floor(activeLine)
            : 0;
    const currentChildCount = listElement.childNodes?.length ?? 0;
    const previousWrapped = Boolean(cache?.wasWrapped);

    syncRawActiveLineHighlight(viewport, normalizedActiveLine, effectiveRowCounts);

    if (
        cache !== null &&
        cache !== undefined &&
        cache.lineCount === lineCount &&
        cache.errorStartLine === errorStartLine &&
        cache.errorEndLine === errorEndLine &&
        previousWrapped === isWrapped &&
        (!isWrapped || visualRowCountsEqual(cache.visualRowCounts, effectiveRowCounts)) &&
        currentChildCount === lineCount
    ) {
        updateActiveLineClass(listElement, cache.activeLine ?? 0, normalizedActiveLine);
        cache.activeLine = normalizedActiveLine;
        syncRawEditorScroll(viewport);
        return;
    }

    if (
        cache !== null &&
        cache !== undefined &&
        isWrapped &&
        previousWrapped &&
        currentChildCount > 0 &&
        cache.lineCount === currentChildCount
    ) {
        const previousActiveLine = cache.activeLine ?? 0;
        if (previousActiveLine >= 1 && previousActiveLine <= currentChildCount) {
            /** @type {HTMLElement | undefined} */ (
                listElement.childNodes[previousActiveLine - 1]
            )?.classList?.remove("raw-line-number-active");
        }
        if (lineCount < currentChildCount) {
            for (let count = currentChildCount; count > lineCount; count -= 1) {
                const tailNode = listElement.childNodes[listElement.childNodes.length - 1];
                if (tailNode) {
                    listElement.removeChild(tailNode);
                }
            }
        }
        const survivingCount = Math.min(currentChildCount, lineCount);
        updateErrorLineRange(
            listElement,
            survivingCount,
            cache.errorStartLine ?? 0,
            cache.errorEndLine ?? 0,
            errorStartLine,
            errorEndLine
        );
        const previousRows = cache.visualRowCounts ?? null;
        for (let lineNumber = 1; lineNumber <= survivingCount; lineNumber += 1) {
            const nextRows = resolveLineVisualRows(effectiveRowCounts, lineNumber);
            const prevRows = resolveLineVisualRows(previousRows, lineNumber);
            if (nextRows !== prevRows) {
                const node = /** @type {HTMLElement | undefined} */ (
                    listElement.childNodes[lineNumber - 1]
                );
                if (node) {
                    applyLineNumberWrapState(documentObject, node, lineNumber, nextRows);
                }
            }
        }
        if (lineCount > currentChildCount) {
            const delta = lineCount - currentChildCount;
            if (delta === 1) {
                listElement.appendChild(
                    createLineNumberNode(
                        documentObject,
                        lineCount,
                        normalizedActiveLine,
                        errorStartLine,
                        errorEndLine,
                        resolveLineVisualRows(effectiveRowCounts, lineCount)
                    )
                );
            } else {
                const fragment = documentObject.createDocumentFragment();
                for (let lineNumber = currentChildCount + 1; lineNumber <= lineCount; lineNumber += 1) {
                    fragment.appendChild(
                        createLineNumberNode(
                            documentObject,
                            lineNumber,
                            normalizedActiveLine,
                            errorStartLine,
                            errorEndLine,
                            resolveLineVisualRows(effectiveRowCounts, lineNumber)
                        )
                    );
                }
                listElement.appendChild(fragment);
            }
        }
        if (normalizedActiveLine >= 1 && normalizedActiveLine <= survivingCount) {
            /** @type {HTMLElement | undefined} */ (
                listElement.childNodes[normalizedActiveLine - 1]
            )?.classList?.add("raw-line-number-active");
        }
        cache.activeLine = normalizedActiveLine;
        cache.lineCount = lineCount;
        cache.errorStartLine = errorStartLine;
        cache.errorEndLine = errorEndLine;
        cache.visualRowCounts = effectiveRowCounts ? effectiveRowCounts.slice() : null;
        if (viewport.rawLineNumbers?.dataset) {
            viewport.rawLineNumbers.dataset.lineCount = String(lineCount);
        }
        syncRawEditorScroll(viewport);
        return;
    }

    if (
        cache !== null &&
        cache !== undefined &&
        !isWrapped &&
        !previousWrapped &&
        currentChildCount > 0 &&
        cache.lineCount === currentChildCount
    ) {
        const previousActiveLine = cache.activeLine ?? 0;
        const previousErrorStart = cache.errorStartLine ?? 0;
        const previousErrorEnd = cache.errorEndLine ?? 0;
        if (previousActiveLine >= 1 && previousActiveLine <= currentChildCount) {
            /** @type {HTMLElement | undefined} */ (
                listElement.childNodes[previousActiveLine - 1]
            )?.classList?.remove("raw-line-number-active");
        }
        if (lineCount < currentChildCount) {
            for (let count = currentChildCount; count > lineCount; count -= 1) {
                const tailNode = listElement.childNodes[listElement.childNodes.length - 1];
                if (tailNode) {
                    listElement.removeChild(tailNode);
                }
            }
        }
        const survivingCount = Math.min(currentChildCount, lineCount);
        updateErrorLineRange(
            listElement,
            survivingCount,
            previousErrorStart,
            previousErrorEnd,
            errorStartLine,
            errorEndLine
        );
        if (lineCount > currentChildCount) {
            const delta = lineCount - currentChildCount;
            if (delta === 1) {
                listElement.appendChild(
                    createLineNumberNode(
                        documentObject,
                        lineCount,
                        normalizedActiveLine,
                        errorStartLine,
                        errorEndLine,
                        1
                    )
                );
            } else {
                const fragment = documentObject.createDocumentFragment();
                for (let lineNumber = currentChildCount + 1; lineNumber <= lineCount; lineNumber += 1) {
                    fragment.appendChild(
                        createLineNumberNode(
                            documentObject,
                            lineNumber,
                            normalizedActiveLine,
                            errorStartLine,
                            errorEndLine,
                            1
                        )
                    );
                }
                listElement.appendChild(fragment);
            }
        }
        if (normalizedActiveLine >= 1 && normalizedActiveLine <= survivingCount) {
            /** @type {HTMLElement | undefined} */ (
                listElement.childNodes[normalizedActiveLine - 1]
            )?.classList?.add("raw-line-number-active");
        }
        cache.activeLine = normalizedActiveLine;
        cache.lineCount = lineCount;
        cache.errorStartLine = errorStartLine;
        cache.errorEndLine = errorEndLine;
        cache.visualRowCounts = null;
        cache.wasWrapped = false;
        if (viewport.rawLineNumbers?.dataset) {
            viewport.rawLineNumbers.dataset.lineCount = String(lineCount);
        }
        syncRawEditorScroll(viewport);
        return;
    }

    if (cache !== null && cache !== undefined) {
        cache.activeLine = normalizedActiveLine;
        cache.lineCount = lineCount;
        cache.errorStartLine = errorStartLine;
        cache.errorEndLine = errorEndLine;
        cache.visualRowCounts = effectiveRowCounts ? effectiveRowCounts.slice() : null;
        cache.wasWrapped = isWrapped;
    }

    const fragment = documentObject.createDocumentFragment();
    for (let lineNumber = 1; lineNumber <= lineCount; lineNumber += 1) {
        fragment.appendChild(
            createLineNumberNode(
                documentObject,
                lineNumber,
                normalizedActiveLine,
                errorStartLine,
                errorEndLine,
                isWrapped ? resolveLineVisualRows(effectiveRowCounts, lineNumber) : 1
            )
        );
    }

    listElement.replaceChildren(fragment);
    if (viewport.rawLineNumbers?.dataset) {
        viewport.rawLineNumbers.dataset.lineCount = String(lineCount);
    }
    syncRawEditorScroll(viewport);
}

/**
 * Builds the fixed-height top status bar and absolute in-frame error overlay inside `.raw-editor-frame`.
 * @param {Document} documentObject DOM document factory.
 * @param {string} idPrefix DOM ID prefix for primary or split panes.
 * @returns {{
 *   rawAutoFormatIndicator: HTMLSpanElement,
 *   rawEditorTopBar: HTMLDivElement,
 *   rawErrorBanner: HTMLDivElement,
 *   rawErrorJumpButton: HTMLButtonElement,
 *   rawErrorLocation: HTMLSpanElement,
 *   rawErrorMessage: HTMLSpanElement,
 *   rawNote: HTMLSpanElement,
 *   rawStatusDot: HTMLSpanElement,
 *   rawStatusStrip: HTMLDivElement,
 * }}
 */
function buildRawEditorTopBarDom(documentObject, idPrefix) {
    const elementId = (baseId) => `${idPrefix}${baseId}`;

    const rawEditorTopBar = documentObject.createElement("div");
    rawEditorTopBar.className = "raw-editor-top-bar";
    rawEditorTopBar.id = elementId("raw-editor-top-bar");

    const rawStatusStrip = documentObject.createElement("div");
    rawStatusStrip.className = "raw-status-strip";
    rawStatusStrip.id = elementId("raw-status-strip");

    const statusLeft = documentObject.createElement("div");
    statusLeft.className = "raw-status-left";
    const rawStatusDot = documentObject.createElement("span");
    rawStatusDot.className = "raw-status-dot";
    rawStatusDot.setAttribute("aria-hidden", "true");
    const rawNote = documentObject.createElement("span");
    rawNote.className = "muted-note raw-status-text";
    rawNote.id = elementId("raw-mode-note");
    rawNote.textContent = "Read-only .nom source. Switch to Edit mode to make changes.";
    statusLeft.append(rawStatusDot, rawNote);

    const rawAutoFormatIndicator = documentObject.createElement("span");
    rawAutoFormatIndicator.className = "raw-status-tag";
    rawAutoFormatIndicator.id = elementId("raw-autoformat-indicator");
    rawAutoFormatIndicator.textContent = "Auto-format on";
    rawAutoFormatIndicator.hidden = true;

    rawStatusStrip.append(statusLeft, rawAutoFormatIndicator);

    const rawErrorBanner = documentObject.createElement("div");
    rawErrorBanner.className = "raw-error-overlay";
    rawErrorBanner.id = elementId("raw-error-banner");
    rawErrorBanner.setAttribute("role", "alert");
    rawErrorBanner.hidden = true;

    const errorDot = documentObject.createElement("span");
    errorDot.className = "raw-error-dot";
    errorDot.setAttribute("aria-hidden", "true");

    const rawErrorLocation = documentObject.createElement("span");
    rawErrorLocation.className = "raw-error-loc-badge";
    rawErrorLocation.id = elementId("raw-error-location");
    rawErrorLocation.hidden = true;

    const rawErrorMessage = documentObject.createElement("span");
    rawErrorMessage.className = "raw-error-message";
    rawErrorMessage.id = elementId("raw-error-message");

    const rawErrorJumpButton = documentObject.createElement("button");
    rawErrorJumpButton.type = "button";
    rawErrorJumpButton.className = "btn btn-xs raw-error-jump-btn";
    rawErrorJumpButton.id = elementId("raw-error-jump-button");
    rawErrorJumpButton.textContent = "Go to error";
    rawErrorJumpButton.hidden = true;

    rawErrorBanner.append(errorDot, rawErrorLocation, rawErrorMessage, rawErrorJumpButton);
    rawEditorTopBar.append(rawStatusStrip, rawErrorBanner);

    return {
        rawAutoFormatIndicator,
        rawEditorTopBar,
        rawErrorBanner,
        rawErrorJumpButton,
        rawErrorLocation,
        rawErrorMessage,
        rawNote,
        rawStatusDot,
        rawStatusStrip,
    };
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
 * Updates one `.raw-line-number` gutter cell to match `visualRows` (`1` plain row, or `>= 2` rows
 * with a primary line number and `↪` continuation markers linked by the vertical rail).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} lineElement Target gutter cell.
 * @param {number} lineNumber One-based logical line number.
 * @param {number} visualRows Visual row span (`>= 1`).
 */
function applyLineNumberWrapState(documentObject, lineElement, lineNumber, visualRows) {
    const rows = Number.isFinite(visualRows) && visualRows > 1 ? Math.floor(visualRows) : 1;
    if (rows === 1) {
        lineElement.classList?.remove("raw-line-number-wrapped");
        lineElement.removeAttribute?.("data-wrap-rows");
        if (lineElement.style) {
            lineElement.style.height = "";
        }
        lineElement.textContent = String(lineNumber);
        return;
    }
    lineElement.classList?.add("raw-line-number-wrapped");
    lineElement.setAttribute?.("data-wrap-rows", String(rows));
    if (lineElement.style) {
        lineElement.style.height = `${rows * RAW_EDITOR_LINE_HEIGHT_PX}px`;
    }
    const primaryRow = documentObject.createElement("span");
    primaryRow.className = "raw-line-number-row raw-line-number-primary";
    primaryRow.textContent = String(lineNumber);
    const children = [primaryRow];
    for (let rowIndex = 1; rowIndex < rows; rowIndex += 1) {
        const continuationRow = documentObject.createElement("span");
        continuationRow.className = "raw-line-number-row raw-line-number-continuation";
        continuationRow.setAttribute("aria-hidden", "true");
        continuationRow.textContent = RAW_WRAP_CONTINUATION_GLYPH;
        children.push(continuationRow);
    }
    lineElement.replaceChildren(...children);
}

/**
 * Creates a single `.raw-line-number` gutter `<div>` for `lineNumber`.
 * @param {Document} documentObject DOM document factory.
 * @param {number} lineNumber One-based line number.
 * @param {number} activeLine One-based active caret line number (`0` if none).
 * @param {number} errorStartLine Inclusive diagnostic start line (`0` if none).
 * @param {number} errorEndLine Inclusive diagnostic end line (`0` if none).
 * @param {number} [visualRows] Visual row span (`1` when unwrapped).
 * @returns {HTMLDivElement}
 */
function createLineNumberNode(
    documentObject,
    lineNumber,
    activeLine,
    errorStartLine,
    errorEndLine,
    visualRows = 1
) {
    const lineElement = documentObject.createElement("div");
    const isErrorLine =
        errorStartLine > 0 && lineNumber >= errorStartLine && lineNumber <= errorEndLine;
    const isActiveLine = activeLine === lineNumber;
    const classes = ["raw-line-number"];
    if (isActiveLine) {
        classes.push("raw-line-number-active");
    }
    if (isErrorLine) {
        classes.push("raw-line-number-error");
    }
    lineElement.className = classes.join(" ");
    lineElement.setAttribute("data-line", String(lineNumber));
    if (isErrorLine) {
        lineElement.setAttribute("data-error-line", "true");
    }
    applyLineNumberWrapState(documentObject, lineElement, lineNumber, visualRows);
    return lineElement;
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

/**
 * Resolves the positive visual row count for 1-based `lineNumber` from `visualRowCounts`.
 * @param {Array<number> | null | undefined} visualRowCounts Optional per-line visual row counts.
 * @param {number} lineNumber One-based logical line number.
 * @returns {number}
 */
function resolveLineVisualRows(visualRowCounts, lineNumber) {
    if (!Array.isArray(visualRowCounts) || lineNumber < 1 || lineNumber > visualRowCounts.length) {
        return 1;
    }
    const rawRows = visualRowCounts[lineNumber - 1];
    return Number.isFinite(rawRows) && rawRows >= 1 ? Math.floor(rawRows) : 1;
}

/**
 * Updates the `.raw-line-number-active` highlight class in O(1) without rebuilding gutter DOM nodes.
 * @param {HTMLElement} listElement Line numbers list container.
 * @param {number} previousLine Previous active 1-based line number (`0` if none).
 * @param {number} nextLine Next active 1-based line number (`0` if none).
 */
function updateActiveLineClass(listElement, previousLine, nextLine) {
    if (previousLine === nextLine) {
        return;
    }
    if (previousLine >= 1 && previousLine <= listElement.childNodes.length) {
        /** @type {HTMLElement | undefined} */ (
            listElement.childNodes[previousLine - 1]
        )?.classList?.remove("raw-line-number-active");
    }
    if (nextLine >= 1 && nextLine <= listElement.childNodes.length) {
        /** @type {HTMLElement | undefined} */ (
            listElement.childNodes[nextLine - 1]
        )?.classList?.add("raw-line-number-active");
    }
}

/**
 * Diffs `.raw-line-number-error` classes and `data-error-line` attributes in place across existing gutter nodes.
 * @param {HTMLElement} listElement Line numbers list container.
 * @param {number} survivingCount Number of existing gutter rows still present.
 * @param {number} previousStart Previous inclusive error start line (`0` if none).
 * @param {number} previousEnd Previous inclusive error end line (`0` if none).
 * @param {number} nextStart Next inclusive error start line (`0` if none).
 * @param {number} nextEnd Next inclusive error end line (`0` if none).
 */
function updateErrorLineRange(
    listElement,
    survivingCount,
    previousStart,
    previousEnd,
    nextStart,
    nextEnd
) {
    if (previousStart === nextStart && previousEnd === nextEnd) {
        return;
    }
    if (previousStart > 0 && previousEnd >= previousStart) {
        const clearEnd = Math.min(previousEnd, survivingCount);
        for (let lineNumber = previousStart; lineNumber <= clearEnd; lineNumber += 1) {
            if (nextStart > 0 && lineNumber >= nextStart && lineNumber <= nextEnd) {
                continue;
            }
            const node = /** @type {HTMLElement | undefined} */ (
                listElement.childNodes[lineNumber - 1]
            );
            node?.classList?.remove("raw-line-number-error");
            node?.removeAttribute?.("data-error-line");
        }
    }
    if (nextStart > 0 && nextEnd >= nextStart) {
        const applyEnd = Math.min(nextEnd, survivingCount);
        for (let lineNumber = nextStart; lineNumber <= applyEnd; lineNumber += 1) {
            if (previousStart > 0 && lineNumber >= previousStart && lineNumber <= previousEnd) {
                continue;
            }
            const node = /** @type {HTMLElement | undefined} */ (
                listElement.childNodes[lineNumber - 1]
            );
            node?.classList?.add("raw-line-number-error");
            node?.setAttribute?.("data-error-line", "true");
        }
    }
}
