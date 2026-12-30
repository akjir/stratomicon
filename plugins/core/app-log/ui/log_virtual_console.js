// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Virtualized diagnostic log console window calculations, structured safe-DOM row rendering,
 * selected-row navigation, and auto-follow scroll synchronization for `app-log` (`0.10.0`).
 */

import { formatLogTimestamp, parseLogEntry } from "./log_filter_model.js";

const DEFAULT_VIRTUAL_VIEWPORT_PX = 600;
const DEFAULT_WRAPPED_CHARS_PER_LINE = 96;
const LOG_ROW_STRIDE_PX = 24;
const MAX_ESTIMATED_WRAP_LINES = 8;
const MAX_WRAPPED_WINDOW_ROWS = 120;
const MIN_WRAPPED_CHARS_PER_LINE = 32;
const SCROLL_END_PROXIMITY_PX = 24;
const VIRTUAL_OVERSCAN_ROWS = 16;
const VIRTUAL_WINDOW_THRESHOLD = 80;
const WRAPPED_CHAR_WIDTH_PX = 7.5;
const WRAPPED_CONTINUATION_LINE_PX = 18;

/**
 * @typedef {{
 *   autoFollow: boolean,
 *   filteredLines: Array<LogLineEntry>,
 *   lastVirtualRange: { endIndex: number, startIndex: number, totalCount: number } | null,
 *   selectedLineKey?: string | null,
 *   timestampMode?: "local" | "relative" | "utc",
 *   wrapLines?: boolean,
 * }} VirtualConsoleState
 */

/**
 * Returns the CSS class string styling a single log line row by severity, header status,
 * marker highlight, selection state, and line-wrap mode.
 * @param {{ isHeader?: boolean, level?: string | null }} entry Parsed log line entry.
 * @param {{ isMarker?: boolean, selected?: boolean, wrapLines?: boolean }} [options] Optional presentation flags.
 * @returns {string}
 */
export function classifyRowClassName(entry, options = {}) {
    let baseClass = "log-line-row";
    if (entry.isHeader) {
        baseClass = "log-line-row log-line-header";
    } else if (options.isMarker) {
        baseClass = "log-line-row log-line-marker";
    } else {
        switch (entry.level) {
            case "crash":
                baseClass = "log-line-row log-line-crash";
                break;
            case "error":
                baseClass = "log-line-row log-line-error";
                break;
            case "warn":
                baseClass = "log-line-row log-line-warn";
                break;
            case "debug":
                baseClass = "log-line-row log-line-debug";
                break;
            default:
                break;
        }
    }
    if (options.wrapLines) {
        baseClass += " log-line-wrapped";
    }
    if (options.selected) {
        baseClass += " log-line-selected";
    }
    return baseClass;
}

/**
 * Builds a stable row selection identity key for a log line entry.
 * @param {LogLineEntry | null | undefined} entry Log line entry.
 * @returns {string | null}
 */
export function computeLogLineKey(entry) {
    if (!entry) {
        return null;
    }
    const seq = typeof entry.seq === "number" && entry.seq > 0 ? entry.seq : 0;
    return `${seq}:${entry.text}`;
}

/**
 * Computes the target bottom `scrollTop` offset for a virtualized log list of `lineCount` rows.
 * @param {number} lineCount Number of filtered log lines.
 * @param {number} viewportHeight Visible console viewport height in pixels.
 * @param {number} [verticalPaddingPx] Optional measured vertical padding (top + bottom) in pixels.
 * @returns {number}
 */
export function computeVirtualScrollTarget(lineCount, viewportHeight, verticalPaddingPx = 0) {
    const safeLineCount = Number.isFinite(lineCount) && lineCount > 0 ? lineCount : 0;
    const safeViewportHeight =
        Number.isFinite(viewportHeight) && viewportHeight > 0
            ? viewportHeight
            : DEFAULT_VIRTUAL_VIEWPORT_PX;
    const safePadding =
        Number.isFinite(verticalPaddingPx) && verticalPaddingPx > 0 ? verticalPaddingPx : 0;
    return Math.max(0, safeLineCount * LOG_ROW_STRIDE_PX + safePadding - safeViewportHeight);
}

/**
 * Computes the bounded virtualized row slice `[startIndex, endIndex)` for a scroll position.
 * @param {number} totalCount Total filtered log line count.
 * @param {number} scrollTop Target or measured vertical scroll offset in pixels.
 * @param {number} viewportHeight Visible console viewport height in pixels.
 * @param {number} [verticalPaddingPx] Optional measured vertical padding (top + bottom) in pixels.
 * @returns {{ endIndex: number, startIndex: number, totalCount: number }}
 */
export function computeVirtualWindowRange(
    totalCount,
    scrollTop,
    viewportHeight,
    verticalPaddingPx = 0
) {
    const maxScrollTop = computeVirtualScrollTarget(totalCount, viewportHeight, verticalPaddingPx);
    const normalizedScrollTop = Number.isFinite(scrollTop) ? scrollTop : 0;
    const effectiveScrollTop = Math.max(0, Math.min(normalizedScrollTop, maxScrollTop));
    const firstVisible = Math.floor(effectiveScrollTop / LOG_ROW_STRIDE_PX);
    const visibleCount = Math.max(1, Math.ceil(viewportHeight / LOG_ROW_STRIDE_PX));
    const startIndex = Math.max(0, firstVisible - VIRTUAL_OVERSCAN_ROWS);
    const endIndex = Math.min(totalCount, firstVisible + visibleCount + VIRTUAL_OVERSCAN_ROWS);
    return { endIndex, startIndex, totalCount };
}

/**
 * Updates `autoFollow` and re-renders the virtualized slice in response to a console scroll event.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Mutable console scroll and virtualization state.
 * @param {() => void} notifyStateChanged State mutation callback.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional global scope for computed padding.
 */
export function handleConsoleScroll(
    documentObject,
    consoleBody,
    consoleState,
    notifyStateChanged,
    globalObject = null
) {
    const previousAutoFollow = consoleState.autoFollow;
    const virtualized = shouldVirtualizeConsole(consoleState);
    const verticalPadding = measureConsoleVerticalPadding(consoleBody, globalObject);
    let totalHeight;
    if (virtualized && consoleState.wrapLines) {
        const measuredScrollHeight = Number(consoleBody.scrollHeight) || 0;
        const estimatedHeight =
            computeEstimatedWrappedTotalHeight(
                consoleState.filteredLines,
                resolveWrappedCharsPerLine(consoleBody)
            ) + verticalPadding;
        totalHeight = measuredScrollHeight > 0 ? measuredScrollHeight : estimatedHeight;
    } else if (virtualized) {
        totalHeight = consoleState.filteredLines.length * LOG_ROW_STRIDE_PX + verticalPadding;
    } else {
        totalHeight = consoleBody.scrollHeight;
    }
    const viewportHeight = resolveConsoleViewportHeight(consoleBody);
    const distanceFromEnd = totalHeight - consoleBody.scrollTop - viewportHeight;
    consoleState.autoFollow = distanceFromEnd <= SCROLL_END_PROXIMITY_PX;
    if (consoleState.autoFollow !== previousAutoFollow) {
        notifyStateChanged();
    }
    if (virtualized) {
        renderVirtualizedConsoleWindow(
            documentObject,
            consoleBody,
            consoleState,
            false,
            null,
            globalObject
        );
    }
}

/**
 * Returns true when `lineCount` meets or exceeds the fixed-height row virtualization threshold.
 * @param {number} lineCount Number of filtered log lines.
 * @returns {boolean}
 */
export function isVirtualizedLineCount(lineCount) {
    return lineCount >= VIRTUAL_WINDOW_THRESHOLD;
}

/**
 * Renders filtered log rows into the console container using bounded row virtualization at or
 * above `VIRTUAL_WINDOW_THRESHOLD` rows (both fixed-height and estimated-height wrapped modes)
 * while preserving auto-follow scroll without clamping.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Console scroll and virtualization state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest log snapshot.
 * @param {Array<LogLineEntry>} filteredLines Filtered log line entries.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional global scope for computed padding.
 */
export function renderConsoleLines(
    documentObject,
    consoleBody,
    consoleState,
    snapshot,
    filteredLines,
    globalObject = null
) {
    consoleState.filteredLines = filteredLines;
    const totalLines = snapshot?.lines?.length ?? 0;
    if (filteredLines.length === 0) {
        consoleState.lastVirtualRange = null;
        const empty = documentObject.createElement("div");
        empty.className = "log-console-empty";
        empty.textContent =
            totalLines === 0
                ? "No diagnostic log entries recorded yet."
                : "No log lines match the active level, source, or search filters.";
        consoleBody.replaceChildren(empty);
        return;
    }

    if (shouldVirtualizeConsole(consoleState)) {
        const verticalPadding = measureConsoleVerticalPadding(consoleBody, globalObject);
        if (consoleState.autoFollow) {
            const viewportHeight = resolveConsoleViewportHeight(consoleBody);
            const targetScrollTop = consoleState.wrapLines
                ? Math.max(
                      0,
                      computeEstimatedWrappedTotalHeight(
                          filteredLines,
                          resolveWrappedCharsPerLine(consoleBody)
                      ) +
                          verticalPadding -
                          viewportHeight
                  )
                : computeVirtualScrollTarget(
                      filteredLines.length,
                      viewportHeight,
                      verticalPadding
                  );
            renderVirtualizedConsoleWindow(
                documentObject,
                consoleBody,
                consoleState,
                true,
                targetScrollTop,
                globalObject
            );
            const measuredBottom = Math.max(
                0,
                (Number(consoleBody.scrollHeight) || 0) - viewportHeight
            );
            consoleBody.scrollTop = consoleState.wrapLines
                ? Math.max(targetScrollTop, measuredBottom)
                : targetScrollTop;
        } else {
            renderVirtualizedConsoleWindow(
                documentObject,
                consoleBody,
                consoleState,
                true,
                null,
                globalObject
            );
        }
        return;
    }

    renderPlainConsoleLines(documentObject, consoleBody, consoleState, filteredLines);
}

/**
 * Renders only the visible slice + overscan of `consoleState.filteredLines` bounded by spacers.
 * Supports both fixed-height single-line rows and estimated-height wrapped rows.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Console virtualization state.
 * @param {boolean} forceRender True when line contents changed even if slice bounds match.
 * @param {number | null} [explicitScrollTop] Optional target scroll offset applied before DOM clamping.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional global scope for computed padding.
 */
export function renderVirtualizedConsoleWindow(
    documentObject,
    consoleBody,
    consoleState,
    forceRender,
    explicitScrollTop = null,
    globalObject = null
) {
    const lines = consoleState.filteredLines;
    const totalCount = lines.length;
    const viewportHeight = resolveConsoleViewportHeight(consoleBody);
    const verticalPadding = measureConsoleVerticalPadding(consoleBody, globalObject);
    const scrollTop =
        explicitScrollTop !== null
            ? explicitScrollTop
            : Math.max(0, Number(consoleBody.scrollTop) || 0);

    let startIndex;
    let endIndex;
    let topSpacerPx;
    let bottomSpacerPx;
    if (consoleState.wrapLines) {
        const wrappedWindow = computeWrappedWindowLayout(
            lines,
            scrollTop,
            viewportHeight,
            verticalPadding,
            resolveWrappedCharsPerLine(consoleBody)
        );
        startIndex = wrappedWindow.startIndex;
        endIndex = wrappedWindow.endIndex;
        topSpacerPx = Math.round(wrappedWindow.topSpacerPx);
        bottomSpacerPx = Math.round(wrappedWindow.bottomSpacerPx);
    } else {
        const range = computeVirtualWindowRange(
            totalCount,
            scrollTop,
            viewportHeight,
            verticalPadding
        );
        startIndex = range.startIndex;
        endIndex = range.endIndex;
        topSpacerPx = startIndex * LOG_ROW_STRIDE_PX;
        bottomSpacerPx = (totalCount - endIndex) * LOG_ROW_STRIDE_PX;
    }

    const previous = consoleState.lastVirtualRange;
    if (
        !forceRender &&
        previous !== null &&
        previous.startIndex === startIndex &&
        previous.endIndex === endIndex &&
        previous.totalCount === totalCount
    ) {
        return;
    }
    consoleState.lastVirtualRange = { endIndex, startIndex, totalCount };

    const nowMs = Date.now();
    const fragment = documentObject.createDocumentFragment();
    if (topSpacerPx > 0) {
        fragment.appendChild(createSpacerElement(documentObject, topSpacerPx));
    }
    for (let index = startIndex; index < endIndex; index += 1) {
        fragment.appendChild(
            createLogRowElement(documentObject, lines[index], index, consoleState, nowMs)
        );
    }
    if (bottomSpacerPx > 0) {
        fragment.appendChild(createSpacerElement(documentObject, bottomSpacerPx));
    }
    consoleBody.replaceChildren(fragment);
}

/**
 * Resolves a positive console viewport height for virtualization math, defaulting cleanly in headless mocks.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @returns {number}
 */
export function resolveConsoleViewportHeight(consoleBody) {
    const measured = Number(consoleBody?.clientHeight);
    return Number.isFinite(measured) && measured > 0 ? measured : DEFAULT_VIRTUAL_VIEWPORT_PX;
}

/**
 * Re-enables `autoFollow` and scrolls the console to the tail row without premature browser clamping.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Mutable console scroll and virtualization state.
 * @param {() => void} notifyStateChanged State mutation callback.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional global scope for computed padding.
 */
export function scrollConsoleToBottom(
    documentObject,
    consoleBody,
    consoleState,
    notifyStateChanged,
    globalObject = null
) {
    const wasAutoFollow = consoleState.autoFollow;
    consoleState.autoFollow = true;
    if (!wasAutoFollow) {
        notifyStateChanged();
    }
    if (shouldVirtualizeConsole(consoleState)) {
        const viewportHeight = resolveConsoleViewportHeight(consoleBody);
        const verticalPadding = measureConsoleVerticalPadding(consoleBody, globalObject);
        const targetScrollTop = consoleState.wrapLines
            ? Math.max(
                  0,
                  computeEstimatedWrappedTotalHeight(
                      consoleState.filteredLines,
                      resolveWrappedCharsPerLine(consoleBody)
                  ) +
                      verticalPadding -
                      viewportHeight
              )
            : computeVirtualScrollTarget(
                  consoleState.filteredLines.length,
                  viewportHeight,
                  verticalPadding
              );
        renderVirtualizedConsoleWindow(
            documentObject,
            consoleBody,
            consoleState,
            true,
            targetScrollTop,
            globalObject
        );
        const measuredBottom = Math.max(
            0,
            (Number(consoleBody.scrollHeight) || 0) - viewportHeight
        );
        consoleBody.scrollTop = consoleState.wrapLines
            ? Math.max(targetScrollTop, measuredBottom)
            : targetScrollTop;
        return;
    }
    consoleBody.scrollTop = consoleBody.scrollHeight;
}

/**
 * Scrolls a specific filtered row index into view and pauses `autoFollow` when navigating away from tail.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Mutable console scroll and virtualization state.
 * @param {number} rowIndex Target index in `consoleState.filteredLines`.
 * @param {() => void} notifyStateChanged State mutation callback.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional global scope for computed padding.
 */
export function scrollRowIndexIntoView(
    documentObject,
    consoleBody,
    consoleState,
    rowIndex,
    notifyStateChanged,
    globalObject = null
) {
    const totalCount = consoleState.filteredLines.length;
    if (rowIndex < 0 || rowIndex >= totalCount) {
        return;
    }
    const wasAutoFollow = consoleState.autoFollow;
    const isTailRow = rowIndex === totalCount - 1;
    if (!isTailRow && consoleState.autoFollow) {
        consoleState.autoFollow = false;
        notifyStateChanged();
    } else if (wasAutoFollow !== consoleState.autoFollow) {
        notifyStateChanged();
    }

    if (shouldVirtualizeConsole(consoleState)) {
        const viewportHeight = resolveConsoleViewportHeight(consoleBody);
        const verticalPadding = measureConsoleVerticalPadding(consoleBody, globalObject);
        let centeredTop;
        if (consoleState.wrapLines) {
            const wrappedLayout = computeWrappedWindowLayout(
                consoleState.filteredLines,
                0,
                viewportHeight,
                verticalPadding,
                resolveWrappedCharsPerLine(consoleBody)
            );
            const rowTop = wrappedLayout.offsets[rowIndex];
            const rowHeight = wrappedLayout.offsets[rowIndex + 1] - rowTop;
            centeredTop = Math.max(
                0,
                Math.min(
                    wrappedLayout.maxScrollTop,
                    rowTop - Math.floor(viewportHeight / 2) + Math.round(rowHeight / 2)
                )
            );
        } else {
            const maxScrollTop = computeVirtualScrollTarget(
                totalCount,
                viewportHeight,
                verticalPadding
            );
            centeredTop = Math.max(
                0,
                Math.min(
                    maxScrollTop,
                    rowIndex * LOG_ROW_STRIDE_PX - Math.floor(viewportHeight / 2) + LOG_ROW_STRIDE_PX
                )
            );
        }
        renderVirtualizedConsoleWindow(
            documentObject,
            consoleBody,
            consoleState,
            true,
            centeredTop,
            globalObject
        );
        consoleBody.scrollTop = centeredTop;
        return;
    }

    renderPlainConsoleLines(documentObject, consoleBody, consoleState, consoleState.filteredLines);
    const matchingRow = consoleBody.querySelector?.(`[data-line-index="${rowIndex}"]`) ?? null;
    if (matchingRow && typeof matchingRow.scrollIntoView === "function") {
        matchingRow.scrollIntoView({ block: "nearest" });
    }
}

/**
 * Builds one safe-DOM row element with structured cells for canonical log entries and exact
 * fallback text for headers or non-canonical entries.
 * @param {Document} documentObject DOM factory.
 * @param {LogLineEntry} entry Log line entry.
 * @param {number} index Row index inside `filteredLines`.
 * @param {VirtualConsoleState} consoleState Active viewer state.
 * @param {number} nowMs Reference epoch milliseconds.
 * @returns {HTMLDivElement}
 */
function createLogRowElement(documentObject, entry, index, consoleState, nowMs) {
    const row = documentObject.createElement("div");
    const rowKey = computeLogLineKey(entry);
    const selected = Boolean(consoleState.selectedLineKey && rowKey === consoleState.selectedLineKey);
    const parsed = parseLogEntry(entry);
    const isMarker = !parsed.isHeader && parsed.event === "diagnostic.marker";
    row.className = classifyRowClassName(
        { isHeader: parsed.isHeader, level: parsed.level },
        {
            isMarker,
            selected,
            wrapLines: Boolean(consoleState.wrapLines),
        }
    );
    row.dataset.lineIndex = String(index);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(selected));

    if (parsed.isHeader || !parsed.hasCanonicalPrefix || !parsed.timestampUtc || !parsed.level || !parsed.sourceLabel) {
        row.textContent = entry.text;
        return row;
    }

    const formattedTime = formatLogTimestamp(
        parsed.timestampUtc,
        consoleState.timestampMode ?? "utc",
        nowMs
    );
    const timeSpan = documentObject.createElement("span");
    timeSpan.className = "log-cell-time";
    timeSpan.textContent = formattedTime;

    const levelSpan = documentObject.createElement("span");
    levelSpan.className = `log-cell-level log-cell-level-${parsed.level}`;
    levelSpan.textContent = `[${parsed.level.toUpperCase()}]`;

    const sourceSpan = documentObject.createElement("span");
    sourceSpan.className = parsed.sourceLabel.startsWith("PLUGIN:")
        ? "log-cell-source log-cell-source-plugin"
        : "log-cell-source";
    sourceSpan.textContent = `[${parsed.sourceLabel}]`;

    const bodyText = parsed.rawBody ?? parsed.event ?? "";
    const bodySpan = documentObject.createElement("span");
    bodySpan.className = "log-cell-body";
    bodySpan.textContent = bodyText;

    row.append(
        timeSpan,
        documentObject.createTextNode(" "),
        levelSpan,
        documentObject.createTextNode(" "),
        sourceSpan,
        documentObject.createTextNode(" "),
        bodySpan
    );
    return row;
}

/**
 * Computes total estimated height in pixels for a wrapped log buffer.
 * @param {readonly LogLineEntry[]} lines Filtered log line entries.
 * @param {number} charsPerLine Estimated character capacity per wrapped line.
 * @returns {number}
 */
function computeEstimatedWrappedTotalHeight(lines, charsPerLine) {
    let totalHeight = 0;
    for (let index = 0; index < lines.length; index += 1) {
        totalHeight += estimateWrappedRowHeight(lines[index], charsPerLine);
    }
    return totalHeight;
}

/**
 * Computes bounded wrapped-row window offsets, spacer heights, and slice bounds using estimated
 * per-line heights so large wrapped buffers cap rendered DOM nodes cleanly.
 * @param {readonly LogLineEntry[]} lines Filtered log line entries.
 * @param {number} scrollTop Current or target scrollTop in pixels.
 * @param {number} viewportHeight Visible console viewport height in pixels.
 * @param {number} verticalPaddingPx Measured vertical padding in pixels.
 * @param {number} charsPerLine Estimated character capacity per wrapped line.
 * @returns {{
 *   bottomSpacerPx: number,
 *   endIndex: number,
 *   maxScrollTop: number,
 *   offsets: Float64Array,
 *   startIndex: number,
 *   topSpacerPx: number,
 * }}
 */
function computeWrappedWindowLayout(
    lines,
    scrollTop,
    viewportHeight,
    verticalPaddingPx,
    charsPerLine
) {
    const totalCount = lines.length;
    const offsets = new Float64Array(totalCount + 1);
    for (let index = 0; index < totalCount; index += 1) {
        offsets[index + 1] = offsets[index] + estimateWrappedRowHeight(lines[index], charsPerLine);
    }
    const totalContentHeight = offsets[totalCount];
    const maxScrollTop = Math.max(0, totalContentHeight + verticalPaddingPx - viewportHeight);
    const normalizedScrollTop = Number.isFinite(scrollTop) ? scrollTop : 0;
    const effectiveScrollTop = Math.max(0, Math.min(normalizedScrollTop, maxScrollTop));
    const firstVisible = findFirstRowAtOffset(offsets, totalCount, effectiveScrollTop);
    const visibleBottom = effectiveScrollTop + viewportHeight;
    let lastVisible = firstVisible;
    while (lastVisible < totalCount && offsets[lastVisible] < visibleBottom) {
        lastVisible += 1;
    }
    let startIndex = Math.max(0, firstVisible - VIRTUAL_OVERSCAN_ROWS);
    let endIndex = Math.min(totalCount, lastVisible + VIRTUAL_OVERSCAN_ROWS);
    if (endIndex - startIndex > MAX_WRAPPED_WINDOW_ROWS) {
        if (effectiveScrollTop >= maxScrollTop - SCROLL_END_PROXIMITY_PX) {
            startIndex = Math.max(0, endIndex - MAX_WRAPPED_WINDOW_ROWS);
        } else {
            endIndex = Math.min(totalCount, startIndex + MAX_WRAPPED_WINDOW_ROWS);
        }
    }
    return {
        bottomSpacerPx: Math.max(0, totalContentHeight - offsets[endIndex]),
        endIndex,
        maxScrollTop,
        offsets,
        startIndex,
        topSpacerPx: offsets[startIndex],
    };
}

/**
 * Estimates wrapped height for one log entry based on its character length and viewport width.
 * @param {LogLineEntry | null | undefined} entry Log line entry.
 * @param {number} charsPerLine Estimated characters fitting on one wrapped row.
 * @returns {number}
 */
function estimateWrappedRowHeight(entry, charsPerLine) {
    const textLength = typeof entry?.text === "string" ? entry.text.length : 0;
    const wrappedLines = Math.max(
        1,
        Math.min(MAX_ESTIMATED_WRAP_LINES, Math.ceil(Math.max(1, textLength) / charsPerLine))
    );
    return LOG_ROW_STRIDE_PX + (wrappedLines - 1) * WRAPPED_CONTINUATION_LINE_PX;
}

/**
 * Binary-searches cumulative row offsets for the first row intersecting `targetOffset`.
 * @param {Float64Array} offsets Monotonic prefix-sum row offsets of length `totalCount + 1`.
 * @param {number} totalCount Number of rows.
 * @param {number} targetOffset Target vertical pixel offset.
 * @returns {number}
 */
function findFirstRowAtOffset(offsets, totalCount, targetOffset) {
    if (totalCount <= 0 || targetOffset <= 0) {
        return 0;
    }
    let low = 0;
    let high = totalCount - 1;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (offsets[mid + 1] <= targetOffset) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    return low;
}

/**
 * Resolves estimated wrapped character capacity from `consoleBody.clientWidth`.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @returns {number}
 */
function resolveWrappedCharsPerLine(consoleBody) {
    const measuredWidth = Number(consoleBody?.clientWidth);
    if (Number.isFinite(measuredWidth) && measuredWidth > 0) {
        return Math.max(
            MIN_WRAPPED_CHARS_PER_LINE,
            Math.floor((measuredWidth - 24) / WRAPPED_CHAR_WIDTH_PX)
        );
    }
    return DEFAULT_WRAPPED_CHARS_PER_LINE;
}

/**
 * Creates a non-interactive spacer element preserving virtualized scroll height for omitted rows.
 * @param {Document} documentObject DOM factory.
 * @param {number} heightPx Spacer height in pixels.
 * @returns {HTMLDivElement}
 */
function createSpacerElement(documentObject, heightPx) {
    const spacer = documentObject.createElement("div");
    spacer.className = "log-console-spacer";
    spacer.setAttribute("aria-hidden", "true");
    spacer.style.height = `${Math.max(0, Math.round(heightPx))}px`;
    return spacer;
}

/**
 * Measures the console container's computed vertical padding (`paddingTop + paddingBottom`) when
 * `getComputedStyle` is available in a browser, returning `0` in headless mocks.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {StratomiconGlobalObject | null} globalObject Host global scope.
 * @returns {number}
 */
function measureConsoleVerticalPadding(consoleBody, globalObject) {
    const getComputedStyleFn =
        typeof globalObject?.getComputedStyle === "function"
            ? globalObject.getComputedStyle
            : typeof globalThis.getComputedStyle === "function"
              ? globalThis.getComputedStyle
              : null;
    if (!getComputedStyleFn || !consoleBody) {
        return 0;
    }
    try {
        const computed = getComputedStyleFn(consoleBody);
        const top = Number.parseFloat(computed?.paddingTop ?? "0");
        const bottom = Number.parseFloat(computed?.paddingBottom ?? "0");
        const total = (Number.isFinite(top) ? top : 0) + (Number.isFinite(bottom) ? bottom : 0);
        return total > 0 ? total : 0;
    } catch {
        return 0;
    }
}

/**
 * Renders all filtered rows directly without virtualization spacers for compact or wrapped log buffers.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Mutable console scroll state.
 * @param {Array<LogLineEntry>} filteredLines Filtered log line entries.
 */
function renderPlainConsoleLines(documentObject, consoleBody, consoleState, filteredLines) {
    consoleState.lastVirtualRange = null;
    const nowMs = Date.now();
    const fragment = documentObject.createDocumentFragment();
    for (let index = 0; index < filteredLines.length; index += 1) {
        fragment.appendChild(
            createLogRowElement(documentObject, filteredLines[index], index, consoleState, nowMs)
        );
    }
    consoleBody.replaceChildren(fragment);

    if (consoleState.autoFollow) {
        consoleBody.scrollTop = consoleBody.scrollHeight;
    }
}

/**
 * Returns true when bounded viewport virtualization should be active for the current console state.
 * @param {VirtualConsoleState} consoleState Active console state.
 * @returns {boolean}
 */
function shouldVirtualizeConsole(consoleState) {
    return isVirtualizedLineCount(consoleState.filteredLines.length);
}
