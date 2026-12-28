// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure visual-row geometry and batched mirror measurement helpers for soft word wrapping
 * in the Raw `.nom` editor.
 */

import { normalizeTabWidth } from "./raw_editor_editing.js";

export const RAW_EDITOR_LINE_HEIGHT_PX = 21;
export const RAW_WRAP_CONTINUATION_GLYPH = "\u21AA";

const FAST_PATH_SAFETY_RATIO = 0.85;
const MAX_WRAP_ROW_CACHE_ENTRIES = 2_048;
const MEASURE_PROBE_TEXT = "MMMMMMMMMM";
const RAW_EDITOR_HORIZONTAL_PADDING_PX = 18;

/**
 * @typedef {{
 *   charWidthPx: number,
 *   lineRowsByText: Map<string, number>,
 *   measureWidthPx: number,
 *   tabWidth: number,
 * }} RawWrapMeasureCache
 */

/**
 * Returns the pixel height occupied by 1-based `lineNumber`, accounting for wrapped visual rows.
 * @param {number} lineNumber One-based logical line number.
 * @param {Array<number> | null | undefined} [visualRowCounts] Per-line visual row counts when wrap is enabled.
 * @returns {number}
 */
export function computeVisualLineHeightPx(lineNumber, visualRowCounts = null) {
    if (!Number.isFinite(lineNumber) || lineNumber < 1) {
        return RAW_EDITOR_LINE_HEIGHT_PX;
    }
    if (!Array.isArray(visualRowCounts) || visualRowCounts.length === 0) {
        return RAW_EDITOR_LINE_HEIGHT_PX;
    }
    const index = Math.floor(lineNumber) - 1;
    const rawRows = index < visualRowCounts.length ? visualRowCounts[index] : 1;
    const rows = Number.isFinite(rawRows) && rawRows >= 1 ? Math.floor(rawRows) : 1;
    return rows * RAW_EDITOR_LINE_HEIGHT_PX;
}

/**
 * Returns the pixel top offset of 1-based `lineNumber`, summing wrapped visual rows of preceding lines.
 * @param {number} lineNumber One-based logical line number.
 * @param {Array<number> | null | undefined} [visualRowCounts] Per-line visual row counts when wrap is enabled.
 * @returns {number}
 */
export function computeVisualLineTopPx(lineNumber, visualRowCounts = null) {
    const normalizedLine = Number.isFinite(lineNumber) ? Math.max(1, Math.floor(lineNumber)) : 1;
    if (normalizedLine === 1) {
        return 0;
    }
    if (!Array.isArray(visualRowCounts) || visualRowCounts.length === 0) {
        return (normalizedLine - 1) * RAW_EDITOR_LINE_HEIGHT_PX;
    }
    const precedingCount = normalizedLine - 1;
    const boundedCount = Math.min(precedingCount, visualRowCounts.length);
    let totalRows = 0;
    for (let index = 0; index < boundedCount; index += 1) {
        const rawRows = visualRowCounts[index];
        totalRows += Number.isFinite(rawRows) && rawRows >= 1 ? Math.floor(rawRows) : 1;
    }
    if (precedingCount > boundedCount) {
        totalRows += precedingCount - boundedCount;
    }
    return totalRows * RAW_EDITOR_LINE_HEIGHT_PX;
}

/**
 * Creates a mutable per-pane measurement cache keyed by content width and tab width.
 * @returns {RawWrapMeasureCache}
 */
export function createRawWrapMeasureCache() {
    return {
        charWidthPx: 0,
        lineRowsByText: new Map(),
        measureWidthPx: 0,
        tabWidth: 0,
    };
}

/**
 * Measures the exact wrapped visual row count (`>= 1`) for every logical line in `text` using a
 * single batched DOM layout pass on `viewport.rawWrapMeasure` with a fast path for short ASCII lines.
 * Returns `null` when the textarea has zero measurable width (for example while hidden or headless).
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {string} text Current raw `.nom` source text.
 * @param {number} tabWidth Configured spaces per tab stop (`1..=8`).
 * @param {RawWrapMeasureCache | null | undefined} [measureCache] Optional reusable per-pane cache.
 * @returns {Array<number> | null}
 */
export function measureWrappedLineRows(
    documentObject,
    viewport,
    text,
    tabWidth,
    measureCache = null
) {
    const textarea = viewport?.rawNomEditor ?? null;
    const measureHost = viewport?.rawWrapMeasure ?? null;
    if (!textarea || !measureHost) {
        return null;
    }
    const contentWidthPx = readPositiveWidthPx(textarea.clientWidth);
    if (contentWidthPx <= 0) {
        return null;
    }
    const normalizedTabWidth = normalizeTabWidth(tabWidth);
    syncWrapContentWidthProperty(viewport, contentWidthPx);

    const cache = measureCache ?? createRawWrapMeasureCache();
    if (cache.measureWidthPx !== contentWidthPx || cache.tabWidth !== normalizedTabWidth) {
        cache.lineRowsByText.clear();
        cache.measureWidthPx = contentWidthPx;
        cache.tabWidth = normalizedTabWidth;
        cache.charWidthPx = measureMonospaceCharWidthPx(documentObject, measureHost);
    }

    const lines = splitLinesWithoutCr(text);
    const visualRowCounts = new Array(lines.length).fill(1);
    const innerContentPx = Math.max(0, contentWidthPx - RAW_EDITOR_HORIZONTAL_PADDING_PX);
    const safeFastPathCols =
        cache.charWidthPx > 0
            ? Math.max(0, Math.floor((innerContentPx / cache.charWidthPx) * FAST_PATH_SAFETY_RATIO))
            : 0;

    /** @type {Map<string, Array<number>>} */
    const uncachedCandidates = new Map();
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (line.length === 0) {
            continue;
        }
        const cachedRows = cache.lineRowsByText.get(line);
        if (cachedRows !== undefined) {
            visualRowCounts[index] = cachedRows;
            continue;
        }
        if (
            safeFastPathCols > 0 &&
            isFastSingleRowAsciiLine(line, normalizedTabWidth, safeFastPathCols)
        ) {
            continue;
        }
        let targetIndices = uncachedCandidates.get(line);
        if (targetIndices === undefined) {
            targetIndices = [];
            uncachedCandidates.set(line, targetIndices);
        }
        targetIndices.push(index);
    }

    if (uncachedCandidates.size > 0) {
        measureCandidateLinesInBatch(
            documentObject,
            measureHost,
            uncachedCandidates,
            visualRowCounts,
            cache.lineRowsByText
        );
    }
    return visualRowCounts;
}

/**
 * Resets a per-pane wrap measurement cache in place, releasing cached line strings across vault resets.
 * @param {RawWrapMeasureCache | null | undefined} measureCache Target per-pane cache.
 */
export function resetRawWrapMeasureCache(measureCache) {
    if (!measureCache) {
        return;
    }
    measureCache.charWidthPx = 0;
    measureCache.lineRowsByText.clear();
    measureCache.measureWidthPx = 0;
    measureCache.tabWidth = 0;
}

/**
 * Applies soft word-wrap frame classes and `<textarea wrap>` attributes on `viewport`.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {boolean} wordWrap Whether soft word wrap is enabled.
 */
export function syncRawEditorWrapMode(viewport, wordWrap) {
    const enabled = Boolean(wordWrap);
    const textarea = viewport?.rawNomEditor ?? null;
    viewport?.rawEditorFrame?.classList?.toggle("raw-editor-frame-wrap", enabled);
    if (textarea) {
        const wrapValue = enabled ? "soft" : "off";
        textarea.setAttribute("wrap", wrapValue);
        textarea.wrap = wrapValue;
        if (enabled && Number.isFinite(textarea.scrollLeft) && textarea.scrollLeft !== 0) {
            textarea.scrollLeft = 0;
        }
    }
    if (!enabled) {
        const frameStyle = viewport?.rawEditorFrame?.style ?? null;
        if (frameStyle && typeof frameStyle.removeProperty === "function") {
            frameStyle.removeProperty("--raw-wrap-content-width");
        }
    }
}

/**
 * Returns true when two optional per-line visual row count arrays hold identical values.
 * @param {Array<number> | null | undefined} left First row-count array.
 * @param {Array<number> | null | undefined} right Second row-count array.
 * @returns {boolean}
 */
export function visualRowCountsEqual(left, right) {
    if (left === right) {
        return true;
    }
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) {
            return false;
        }
    }
    return true;
}

/**
 * Returns true when `line` contains only printable ASCII or tabs and cannot exceed `maxCols`.
 * @param {string} line Single logical line without line endings.
 * @param {number} tabWidth Configured tab width in spaces (`1..=8`).
 * @param {number} maxCols Conservative single-row column bound.
 * @returns {boolean}
 */
function isFastSingleRowAsciiLine(line, tabWidth, maxCols) {
    if (line.length > maxCols) {
        return false;
    }
    let upperBoundCols = 0;
    for (let index = 0; index < line.length; index += 1) {
        const code = line.charCodeAt(index);
        if (code === 9) {
            upperBoundCols += tabWidth;
        } else if (code >= 32 && code <= 126) {
            upperBoundCols += 1;
        } else {
            return false;
        }
        if (upperBoundCols > maxCols) {
            return false;
        }
    }
    return true;
}

/**
 * Measures all unique candidate lines in one batched DOM write/read pass and clears `measureHost`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} measureHost Hidden width-matched mirror element.
 * @param {Map<string, Array<number>>} candidates Unique line text -> logical line indices.
 * @param {Array<number>} visualRowCounts Output visual row counts array mutated in place.
 * @param {Map<string, number>} lineRowsByText Bounded per-width measurement cache.
 */
function measureCandidateLinesInBatch(
    documentObject,
    measureHost,
    candidates,
    visualRowCounts,
    lineRowsByText
) {
    const entries = Array.from(candidates.entries());
    const fragment = documentObject.createDocumentFragment();
    /** @type {Array<HTMLDivElement>} */
    const probeNodes = [];
    for (const [lineText] of entries) {
        const probe = documentObject.createElement("div");
        probe.className = "raw-wrap-measure-line";
        probe.textContent = lineText;
        probeNodes.push(probe);
        fragment.appendChild(probe);
    }
    measureHost.replaceChildren(fragment);
    try {
        if (lineRowsByText.size + entries.length > MAX_WRAP_ROW_CACHE_ENTRIES) {
            lineRowsByText.clear();
        }
        for (let index = 0; index < entries.length; index += 1) {
            const [lineText, lineIndices] = entries[index];
            const heightPx = readElementHeightPx(probeNodes[index]);
            const rows =
                heightPx > 0 ? Math.max(1, Math.round(heightPx / RAW_EDITOR_LINE_HEIGHT_PX)) : 1;
            if (lineRowsByText.size < MAX_WRAP_ROW_CACHE_ENTRIES) {
                lineRowsByText.set(lineText, rows);
            }
            for (const targetIndex of lineIndices) {
                visualRowCounts[targetIndex] = rows;
            }
        }
    } finally {
        measureHost.replaceChildren();
    }
}

/**
 * Measures the average width of one monospace character inside `measureHost`, returning `0` when unavailable.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} measureHost Hidden width-matched mirror element.
 * @returns {number}
 */
function measureMonospaceCharWidthPx(documentObject, measureHost) {
    const probe = documentObject.createElement("span");
    probe.className = "raw-wrap-measure-probe";
    probe.textContent = MEASURE_PROBE_TEXT;
    measureHost.replaceChildren(probe);
    try {
        const widthPx = readElementWidthPx(probe);
        return widthPx > 0 ? widthPx / MEASURE_PROBE_TEXT.length : 0;
    } finally {
        measureHost.replaceChildren();
    }
}

/**
 * Reads a rendered element's height in pixels without assuming `getBoundingClientRect` exists in mocks.
 * @param {HTMLElement} element Measured DOM element.
 * @returns {number}
 */
function readElementHeightPx(element) {
    if (typeof element.getBoundingClientRect === "function") {
        const rect = element.getBoundingClientRect();
        if (Number.isFinite(rect?.height) && rect.height > 0) {
            return rect.height;
        }
    }
    const offsetHeight = Number(element.offsetHeight);
    return Number.isFinite(offsetHeight) && offsetHeight > 0 ? offsetHeight : 0;
}

/**
 * Reads a rendered element's width in pixels without assuming `getBoundingClientRect` exists in mocks.
 * @param {HTMLElement} element Measured DOM element.
 * @returns {number}
 */
function readElementWidthPx(element) {
    if (typeof element.getBoundingClientRect === "function") {
        const rect = element.getBoundingClientRect();
        if (Number.isFinite(rect?.width) && rect.width > 0) {
            return rect.width;
        }
    }
    const offsetWidth = Number(element.offsetWidth);
    return Number.isFinite(offsetWidth) && offsetWidth > 0 ? offsetWidth : 0;
}

/**
 * Normalizes a candidate pixel width to a positive finite number, or `0`.
 * @param {unknown} rawWidth Candidate element width.
 * @returns {number}
 */
function readPositiveWidthPx(rawWidth) {
    const parsed = Number(rawWidth);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Splits `text` on `\n` and strips trailing `\r` characters to match logical editor lines.
 * @param {string} text Raw `.nom` source text.
 * @returns {Array<string>}
 */
function splitLinesWithoutCr(text) {
    const source = typeof text === "string" ? text : "";
    const rawLines = source.split("\n");
    if (!source.includes("\r")) {
        return rawLines;
    }
    for (let index = 0; index < rawLines.length; index += 1) {
        if (rawLines[index].endsWith("\r")) {
            rawLines[index] = rawLines[index].slice(0, -1);
        }
    }
    return rawLines;
}

/**
 * Synchronizes `--raw-wrap-content-width` on `.raw-editor-frame` to the exact textarea inner width.
 * @param {Record<string, any> | null | undefined} viewport Viewport DOM references.
 * @param {number} contentWidthPx Measured `textarea.clientWidth` in pixels.
 */
function syncWrapContentWidthProperty(viewport, contentWidthPx) {
    const frameStyle = viewport?.rawEditorFrame?.style ?? null;
    if (frameStyle && typeof frameStyle.setProperty === "function") {
        frameStyle.setProperty("--raw-wrap-content-width", `${contentWidthPx}px`);
    }
}
