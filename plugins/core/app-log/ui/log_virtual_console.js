// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Virtualized diagnostic log console window calculations, safe-DOM row rendering,
 * and auto-follow scroll synchronization for the core `app-log` plugin.
 */

const DEFAULT_VIRTUAL_VIEWPORT_PX = 600;
const LOG_ROW_STRIDE_PX = 24;
const SCROLL_END_PROXIMITY_PX = 24;
const VIRTUAL_OVERSCAN_ROWS = 16;
const VIRTUAL_WINDOW_THRESHOLD = 80;

/**
 * @typedef {{
 *   autoFollow: boolean,
 *   filteredLines: Array<LogLineEntry>,
 *   lastVirtualRange: { endIndex: number, startIndex: number, totalCount: number } | null,
 * }} VirtualConsoleState
 */

/**
 * Returns the CSS class string styling a single log line row by severity or header status.
 * @param {{ isHeader?: boolean, level?: string | null }} entry Parsed log line entry.
 * @returns {string}
 */
export function classifyRowClassName(entry) {
    if (entry.isHeader) {
        return "log-line-row log-line-header";
    }
    switch (entry.level) {
        case "crash":
            return "log-line-row log-line-crash";
        case "error":
            return "log-line-row log-line-error";
        case "warn":
            return "log-line-row log-line-warn";
        case "debug":
            return "log-line-row log-line-debug";
        default:
            return "log-line-row";
    }
}

/**
 * Computes the target bottom `scrollTop` offset for a virtualized log list of `lineCount` rows.
 * @param {number} lineCount Number of filtered log lines.
 * @param {number} viewportHeight Visible console viewport height in pixels.
 * @returns {number}
 */
export function computeVirtualScrollTarget(lineCount, viewportHeight) {
    const safeLineCount = Number.isFinite(lineCount) && lineCount > 0 ? lineCount : 0;
    const safeViewportHeight =
        Number.isFinite(viewportHeight) && viewportHeight > 0
            ? viewportHeight
            : DEFAULT_VIRTUAL_VIEWPORT_PX;
    return Math.max(0, safeLineCount * LOG_ROW_STRIDE_PX - safeViewportHeight);
}

/**
 * Computes the bounded virtualized row slice `[startIndex, endIndex)` for a scroll position.
 * @param {number} totalCount Total filtered log line count.
 * @param {number} scrollTop Target or measured vertical scroll offset in pixels.
 * @param {number} viewportHeight Visible console viewport height in pixels.
 * @returns {{ endIndex: number, startIndex: number, totalCount: number }}
 */
export function computeVirtualWindowRange(totalCount, scrollTop, viewportHeight) {
    const maxScrollTop = computeVirtualScrollTarget(totalCount, viewportHeight);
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
 */
export function handleConsoleScroll(documentObject, consoleBody, consoleState, notifyStateChanged) {
    const previousAutoFollow = consoleState.autoFollow;
    const virtualized = isVirtualizedLineCount(consoleState.filteredLines.length);
    const totalHeight = virtualized
        ? consoleState.filteredLines.length * LOG_ROW_STRIDE_PX
        : consoleBody.scrollHeight;
    const viewportHeight = resolveConsoleViewportHeight(consoleBody);
    const distanceFromEnd = totalHeight - consoleBody.scrollTop - viewportHeight;
    consoleState.autoFollow = distanceFromEnd <= SCROLL_END_PROXIMITY_PX;
    if (consoleState.autoFollow !== previousAutoFollow) {
        notifyStateChanged();
    }
    if (virtualized) {
        renderVirtualizedConsoleWindow(documentObject, consoleBody, consoleState, false);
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
 * Renders filtered log rows into the console container using fixed-height row virtualization
 * at or above `VIRTUAL_WINDOW_THRESHOLD` rows while preserving auto-follow scroll without clamping.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Console scroll and virtualization state.
 * @param {{ lines?: Array<LogLineEntry> } | null | undefined} snapshot Latest log snapshot.
 * @param {Array<LogLineEntry>} filteredLines Filtered log line entries.
 */
export function renderConsoleLines(
    documentObject,
    consoleBody,
    consoleState,
    snapshot,
    filteredLines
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

    if (isVirtualizedLineCount(filteredLines.length)) {
        if (consoleState.autoFollow) {
            const viewportHeight = resolveConsoleViewportHeight(consoleBody);
            const targetScrollTop = computeVirtualScrollTarget(
                filteredLines.length,
                viewportHeight
            );
            renderVirtualizedConsoleWindow(
                documentObject,
                consoleBody,
                consoleState,
                true,
                targetScrollTop
            );
            consoleBody.scrollTop = targetScrollTop;
        } else {
            renderVirtualizedConsoleWindow(documentObject, consoleBody, consoleState, true);
        }
        return;
    }

    renderPlainConsoleLines(documentObject, consoleBody, consoleState, filteredLines);
}

/**
 * Renders only the visible slice + overscan of `consoleState.filteredLines` bounded by spacers.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Console virtualization state.
 * @param {boolean} forceRender True when line contents changed even if slice bounds match.
 * @param {number | null} [explicitScrollTop] Optional target scroll offset applied before DOM clamping.
 */
export function renderVirtualizedConsoleWindow(
    documentObject,
    consoleBody,
    consoleState,
    forceRender,
    explicitScrollTop = null
) {
    const lines = consoleState.filteredLines;
    const totalCount = lines.length;
    const viewportHeight = resolveConsoleViewportHeight(consoleBody);
    const scrollTop =
        explicitScrollTop !== null
            ? explicitScrollTop
            : Math.max(0, Number(consoleBody.scrollTop) || 0);
    const range = computeVirtualWindowRange(totalCount, scrollTop, viewportHeight);

    const previous = consoleState.lastVirtualRange;
    if (
        !forceRender &&
        previous !== null &&
        previous.startIndex === range.startIndex &&
        previous.endIndex === range.endIndex &&
        previous.totalCount === range.totalCount
    ) {
        return;
    }
    consoleState.lastVirtualRange = range;

    const fragment = documentObject.createDocumentFragment();
    if (range.startIndex > 0) {
        fragment.appendChild(createSpacerElement(documentObject, range.startIndex));
    }
    for (let index = range.startIndex; index < range.endIndex; index += 1) {
        const entry = lines[index];
        const row = documentObject.createElement("div");
        row.className = classifyRowClassName(entry);
        row.textContent = entry.text;
        fragment.appendChild(row);
    }
    if (range.endIndex < totalCount) {
        fragment.appendChild(createSpacerElement(documentObject, totalCount - range.endIndex));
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
 */
export function scrollConsoleToBottom(
    documentObject,
    consoleBody,
    consoleState,
    notifyStateChanged
) {
    const wasAutoFollow = consoleState.autoFollow;
    consoleState.autoFollow = true;
    if (!wasAutoFollow) {
        notifyStateChanged();
    }
    if (isVirtualizedLineCount(consoleState.filteredLines.length)) {
        const viewportHeight = resolveConsoleViewportHeight(consoleBody);
        const targetScrollTop = computeVirtualScrollTarget(
            consoleState.filteredLines.length,
            viewportHeight
        );
        renderVirtualizedConsoleWindow(
            documentObject,
            consoleBody,
            consoleState,
            true,
            targetScrollTop
        );
        consoleBody.scrollTop = targetScrollTop;
        return;
    }
    consoleBody.scrollTop = consoleBody.scrollHeight;
}

/**
 * Creates a non-interactive spacer element preserving virtualized scroll height for omitted rows.
 * @param {Document} documentObject DOM factory.
 * @param {number} rowCount Number of omitted rows represented by this spacer.
 * @returns {HTMLDivElement}
 */
function createSpacerElement(documentObject, rowCount) {
    const spacer = documentObject.createElement("div");
    spacer.className = "log-console-spacer";
    spacer.setAttribute("aria-hidden", "true");
    spacer.style.height = `${rowCount * LOG_ROW_STRIDE_PX}px`;
    return spacer;
}

/**
 * Renders all filtered rows directly without virtualization spacers for compact log buffers.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} consoleBody Scrollable console container.
 * @param {VirtualConsoleState} consoleState Mutable console scroll state.
 * @param {Array<LogLineEntry>} filteredLines Filtered log line entries.
 */
function renderPlainConsoleLines(documentObject, consoleBody, consoleState, filteredLines) {
    consoleState.lastVirtualRange = null;
    const fragment = documentObject.createDocumentFragment();
    for (const entry of filteredLines) {
        const row = documentObject.createElement("div");
        row.className = classifyRowClassName(entry);
        row.textContent = entry.text;
        fragment.appendChild(row);
    }
    consoleBody.replaceChildren(fragment);

    if (consoleState.autoFollow) {
        consoleBody.scrollTop = consoleBody.scrollHeight;
    }
}
