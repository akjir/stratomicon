// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Responsive windowed virtual-scroll grid component (`createVirtualGrid`) rendering strictly the
 * visible row slice (`[startIndex..endIndex]`) with `ResizeObserver` column recalculation,
 * `requestAnimationFrame` scroll coalescing, mounted cell DOM-node reuse, and `DocumentFragment`
 * full-rebuild batching.
 */

import { filterStringAttrs } from "./components_controls.js";
import {
    clampNumber,
    composeClasses,
    createElement,
    readBoundingRect,
} from "./dom_helpers.js";

const DEFAULT_FALLBACK_COLUMNS = 3;
const DEFAULT_FALLBACK_VISIBLE_ROWS = 4;
const DEFAULT_GAP = 12;
const DEFAULT_ITEM_HEIGHT = 160;
const DEFAULT_MIN_COLUMN_WIDTH = 180;
const DEFAULT_OVERSCAN_ROWS = 2;

/**
 * Builds a responsive windowed virtual grid that renders only visible rows plus overscan rows,
 * reusing mounted cell DOM nodes across incremental scrolls and recalculating column count on resize.
 * @template [T=unknown]
 * @param {Document} documentObject DOM document factory.
 * @param {UiVirtualGridOptions<T>} options Virtual grid configuration and cell renderer.
 * @returns {UiVirtualGridHandle<T>}
 */
export function createVirtualGrid(documentObject, options) {
    const safeOptions = options ?? {
        itemHeight: DEFAULT_ITEM_HEIGHT,
        renderItem: () => createElement(documentObject, "div"),
    };
    let itemHeightSpec = normalizeItemHeightSpec(safeOptions.itemHeight, DEFAULT_ITEM_HEIGHT);
    let minColumnWidth = resolvePositiveNumber(
        safeOptions.minColumnWidth,
        resolvePositiveNumber(safeOptions.itemWidth, DEFAULT_MIN_COLUMN_WIDTH)
    );
    let gap = normalizeNonNegativeNumber(safeOptions.gap, DEFAULT_GAP);
    let overscanRows = normalizeNonNegativeInt(safeOptions.overscanRows, DEFAULT_OVERSCAN_ROWS);
    const onEvictItem =
        typeof safeOptions.onEvictItem === "function" ? safeOptions.onEvictItem : null;
    const onMetricsChange =
        typeof safeOptions.onMetricsChange === "function" ? safeOptions.onMetricsChange : null;
    const renderItem =
        typeof safeOptions.renderItem === "function" ? safeOptions.renderItem : null;

    /** @type {Record<string, string>} */
    const requiredAttrs = { role: "grid" };
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }

    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
        className: composeClasses("skit-virtual-grid", safeOptions.className),
    });
    const spacer = createElement(documentObject, "div", { className: "skit-virtual-grid-spacer" });
    const viewport = createElement(documentObject, "div", { className: "skit-virtual-grid-items" });
    spacer.appendChild(viewport);
    root.appendChild(spacer);

    const emptyNode = buildEmptyStateNode(documentObject, safeOptions.emptyState);
    if (emptyNode !== null) {
        emptyNode.hidden = true;
        root.appendChild(emptyNode);
    }

    /** @type {Array<T>} */
    let items = Array.isArray(safeOptions.items) ? [...safeOptions.items] : [];
    let disposed = false;
    let lastGridAutoRows = "";
    let lastGridGap = "";
    let lastGridTemplateColumns = "";
    let lastSpacerHeight = "";
    let lastViewportTransform = "";
    /** @type {number | null} */
    let pendingScrollFrameId = null;
    let renderVersion = 1;
    let renderedVersion = 0;
    let renderedColumnCount = 0;
    let renderedGap = -1;
    let renderedItemHeight = 0;
    let scrollFrameScheduled = false;
    let visibleStartIndex = 0;
    let visibleEndIndex = -1;
    /** @type {UiVirtualGridMetrics | null} */
    let lastNotifiedMetrics = null;
    /** @type {Map<number, { item: T, node: Node }>} */
    const renderedCellEntries = new Map();
    /** @type {ResizeObserver | null} */
    let resizeObserver = null;

    const animationFrameHost = resolveAnimationFrameHost(documentObject);
    const localController = new AbortController();
    const externalSignal = isAbortSignalLike(safeOptions.signal) ? safeOptions.signal : null;

    const evictCellEntry = (index, entry) => {
        if (onEvictItem === null) {
            return;
        }
        try {
            onEvictItem(entry.item, index, /** @type {HTMLElement} */ (entry.node));
        } catch {
            // Isolate caller cell-teardown errors so remaining cells still evict cleanly.
        }
    };

    const evictAllMountedCells = () => {
        if (renderedCellEntries.size === 0) {
            return;
        }
        const entries = [...renderedCellEntries.entries()];
        renderedCellEntries.clear();
        for (const [index, entry] of entries) {
            evictCellEntry(index, entry);
        }
    };

    const notifyMetricsIfChanged = (metrics) => {
        if (onMetricsChange === null) {
            return;
        }
        if (
            lastNotifiedMetrics !== null &&
            lastNotifiedMetrics.columnCount === metrics.columnCount &&
            lastNotifiedMetrics.columnWidth === metrics.columnWidth &&
            lastNotifiedMetrics.gap === metrics.gap &&
            lastNotifiedMetrics.itemHeight === metrics.itemHeight &&
            lastNotifiedMetrics.rowCount === metrics.rowCount &&
            lastNotifiedMetrics.rowHeight === metrics.rowHeight
        ) {
            return;
        }
        const snapshot = {
            columnCount: metrics.columnCount,
            columnWidth: metrics.columnWidth,
            gap: metrics.gap,
            itemHeight: metrics.itemHeight,
            rowCount: metrics.rowCount,
            rowHeight: metrics.rowHeight,
        };
        lastNotifiedMetrics = snapshot;
        try {
            onMetricsChange({ ...snapshot });
        } catch {
            // Isolate caller metrics listener errors.
        }
    };

    const cancelPendingScrollFrame = () => {
        if (!scrollFrameScheduled) {
            return;
        }
        scrollFrameScheduled = false;
        const frameId = pendingScrollFrameId;
        pendingScrollFrameId = null;
        if (
            frameId !== null &&
            typeof animationFrameHost?.cancelAnimationFrame === "function"
        ) {
            animationFrameHost.cancelAnimationFrame(frameId);
        }
    };

    const readViewportWidth = () => {
        if (Number.isFinite(root.clientWidth) && root.clientWidth > 0) {
            return root.clientWidth;
        }
        const rect = readBoundingRect(root);
        if (rect !== null && Number.isFinite(rect.width) && rect.width > 0) {
            return rect.width;
        }
        return minColumnWidth * DEFAULT_FALLBACK_COLUMNS + gap * (DEFAULT_FALLBACK_COLUMNS - 1);
    };

    const readViewportHeight = (fallbackRowHeight) => {
        if (Number.isFinite(root.clientHeight) && root.clientHeight > 0) {
            return root.clientHeight;
        }
        const rect = readBoundingRect(root);
        if (rect !== null && Number.isFinite(rect.height) && rect.height > 0) {
            return rect.height;
        }
        return fallbackRowHeight * DEFAULT_FALLBACK_VISIBLE_ROWS;
    };

    const computeMetrics = () => {
        const viewportWidth = readViewportWidth();
        const columnCount = Math.max(
            1,
            Math.floor((viewportWidth + gap) / (minColumnWidth + gap))
        );
        const columnWidth = Math.max(1, (viewportWidth - gap * (columnCount - 1)) / columnCount);
        const itemHeight = resolveItemHeight(itemHeightSpec, columnWidth);
        const rowHeight = itemHeight + gap;
        const rowCount = items.length === 0 ? 0 : Math.ceil(items.length / columnCount);
        const totalHeight =
            rowCount === 0 ? 0 : rowCount * itemHeight + Math.max(0, rowCount - 1) * gap;
        return {
            columnCount,
            columnWidth,
            gap,
            itemHeight,
            rowCount,
            rowHeight,
            totalHeight,
        };
    };

    const applySpacerHeight = (nextHeight) => {
        if (lastSpacerHeight !== nextHeight) {
            lastSpacerHeight = nextHeight;
            spacer.style.height = nextHeight;
        }
    };

    const applyViewportGridStyles = (columnsText, autoRowsText, gapText, transformText) => {
        if (lastGridTemplateColumns !== columnsText) {
            lastGridTemplateColumns = columnsText;
            viewport.style.gridTemplateColumns = columnsText;
        }
        if (lastGridAutoRows !== autoRowsText) {
            lastGridAutoRows = autoRowsText;
            viewport.style.gridAutoRows = autoRowsText;
        }
        if (lastGridGap !== gapText) {
            lastGridGap = gapText;
            viewport.style.gap = gapText;
        }
        if (lastViewportTransform !== transformText) {
            lastViewportTransform = transformText;
            viewport.style.transform = transformText;
        }
    };

    const applyViewportTransform = (nextTransform) => {
        if (lastViewportTransform !== nextTransform) {
            lastViewportTransform = nextTransform;
            viewport.style.transform = nextTransform;
        }
    };

    const renderWindow = (force) => {
        if (disposed) {
            return;
        }
        const totalItems = items.length;
        if (totalItems === 0) {
            if (!force && renderedVersion === renderVersion && visibleEndIndex === -1) {
                return;
            }
            evictAllMountedCells();
            if (disposed) {
                return;
            }
            spacer.hidden = emptyNode !== null;
            applySpacerHeight("0px");
            applyViewportTransform("translateY(0px)");
            viewport.replaceChildren();
            if (emptyNode !== null) {
                emptyNode.hidden = false;
            }
            visibleStartIndex = 0;
            visibleEndIndex = -1;
            renderedVersion = renderVersion;
            renderedColumnCount = 0;
            renderedGap = gap;
            renderedItemHeight = 0;
            if (onMetricsChange !== null) {
                notifyMetricsIfChanged(computeMetrics());
            }
            return;
        }

        const metrics = computeMetrics();
        const viewportHeight = readViewportHeight(metrics.rowHeight);
        const maxScrollTop = Math.max(0, metrics.totalHeight - viewportHeight);
        const rawScrollTop = Number.isFinite(root.scrollTop) ? root.scrollTop : 0;
        const clampedScrollTop = clampNumber(rawScrollTop, 0, maxScrollTop);
        if (rawScrollTop > maxScrollTop) {
            root.scrollTop = clampedScrollTop;
        }

        const firstVisibleRow = Math.max(
            0,
            Math.min(metrics.rowCount - 1, Math.floor(clampedScrollTop / metrics.rowHeight))
        );
        const lastVisibleRow = Math.max(
            firstVisibleRow,
            Math.min(
                metrics.rowCount - 1,
                Math.floor((clampedScrollTop + viewportHeight - 1) / metrics.rowHeight)
            )
        );
        const startRow = Math.max(0, firstVisibleRow - overscanRows);
        const endRow = Math.min(metrics.rowCount - 1, lastVisibleRow + overscanRows);
        const startIndex = startRow * metrics.columnCount;
        const endIndex = Math.min(totalItems - 1, (endRow + 1) * metrics.columnCount - 1);

        if (
            !force &&
            renderedVersion === renderVersion &&
            renderedColumnCount === metrics.columnCount &&
            renderedItemHeight === metrics.itemHeight &&
            renderedGap === metrics.gap &&
            startIndex === visibleStartIndex &&
            endIndex === visibleEndIndex
        ) {
            notifyMetricsIfChanged(metrics);
            return;
        }

        const fullRebuild = force || renderedVersion !== renderVersion;
        if (fullRebuild) {
            evictAllMountedCells();
        } else {
            for (const [cachedIndex, cachedEntry] of [...renderedCellEntries.entries()]) {
                if (cachedIndex < startIndex || cachedIndex > endIndex) {
                    renderedCellEntries.delete(cachedIndex);
                    if (cachedEntry.node.parentNode === viewport) {
                        viewport.removeChild(cachedEntry.node);
                    }
                    evictCellEntry(cachedIndex, cachedEntry);
                }
            }
        }
        if (disposed) {
            return;
        }

        /** @type {Array<Node>} */
        const desiredNodes = [];
        /** @type {Map<number, { item: T, node: Node }>} */
        const newlyRenderedEntries = new Map();
        let committedNewlyRendered = false;
        try {
            if (renderItem !== null) {
                for (let index = startIndex; index <= endIndex; index += 1) {
                    const cachedEntry = renderedCellEntries.get(index);
                    if (cachedEntry !== undefined) {
                        desiredNodes.push(cachedEntry.node);
                        continue;
                    }
                    const currentItem = items[index];
                    const cellNode = renderItem(currentItem, index);
                    if (cellNode && typeof cellNode === "object" && "nodeType" in cellNode) {
                        newlyRenderedEntries.set(index, { item: currentItem, node: cellNode });
                        desiredNodes.push(cellNode);
                    }
                }
            }
            if (disposed) {
                for (const [index, entry] of newlyRenderedEntries.entries()) {
                    evictCellEntry(index, entry);
                }
                newlyRenderedEntries.clear();
                return;
            }
            for (const [index, entry] of newlyRenderedEntries.entries()) {
                renderedCellEntries.set(index, entry);
            }
            committedNewlyRendered = true;

            spacer.hidden = false;
            if (emptyNode !== null) {
                emptyNode.hidden = true;
            }
            applySpacerHeight(`${metrics.totalHeight}px`);
            applyViewportGridStyles(
                `repeat(${metrics.columnCount}, minmax(0, 1fr))`,
                `${metrics.itemHeight}px`,
                `${metrics.gap}px`,
                `translateY(${startRow * metrics.rowHeight}px)`
            );
            reconcileViewportCells(documentObject, viewport, desiredNodes, fullRebuild);
        } catch (error) {
            if (!committedNewlyRendered && newlyRenderedEntries.size > 0) {
                for (const [index, entry] of newlyRenderedEntries.entries()) {
                    evictCellEntry(index, entry);
                }
                newlyRenderedEntries.clear();
            }
            visibleStartIndex = 0;
            visibleEndIndex = -1;
            throw error;
        }

        visibleStartIndex = startIndex;
        visibleEndIndex = endIndex;
        renderedVersion = renderVersion;
        renderedColumnCount = metrics.columnCount;
        renderedItemHeight = metrics.itemHeight;
        renderedGap = metrics.gap;
        notifyMetricsIfChanged(metrics);
    };

    const scheduleRender = () => {
        if (disposed) {
            return;
        }
        if (typeof animationFrameHost?.requestAnimationFrame !== "function") {
            renderWindow(false);
            return;
        }
        if (scrollFrameScheduled) {
            return;
        }
        scrollFrameScheduled = true;
        let ranSynchronously = false;
        const frameId = animationFrameHost.requestAnimationFrame(() => {
            ranSynchronously = true;
            scrollFrameScheduled = false;
            pendingScrollFrameId = null;
            renderWindow(false);
        });
        if (!ranSynchronously && scrollFrameScheduled) {
            pendingScrollFrameId = frameId ?? null;
        }
    };

    const onScroll = () => {
        if (disposed || items.length === 0) {
            return;
        }
        scheduleRender();
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        cancelPendingScrollFrame();
        if (externalSignal !== null) {
            externalSignal.removeEventListener("abort", onExternalAbort);
        }
        if (resizeObserver !== null) {
            resizeObserver.disconnect();
            resizeObserver = null;
        }
        localController.abort();
        evictAllMountedCells();
        items = [];
        visibleStartIndex = 0;
        visibleEndIndex = -1;
        renderedColumnCount = 0;
        renderedGap = -1;
        renderedItemHeight = 0;
        lastNotifiedMetrics = null;
        viewport.replaceChildren();
    };

    const onExternalAbort = () => {
        dispose();
    };

    if (externalSignal?.aborted) {
        dispose();
    } else {
        if (externalSignal !== null) {
            externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
        root.addEventListener("scroll", onScroll, {
            passive: true,
            signal: localController.signal,
        });
        resizeObserver = attachOptionalResizeObserver(documentObject, root, () => {
            scheduleRender();
        });
        renderWindow(true);
    }

    return {
        dispose,
        getGridMetrics() {
            const { columnCount, columnWidth, gap: currentGap, itemHeight, rowCount, rowHeight } =
                computeMetrics();
            return {
                columnCount,
                columnWidth,
                gap: currentGap,
                itemHeight,
                rowCount,
                rowHeight,
            };
        },
        getVisibleRange() {
            return { endIndex: visibleEndIndex, startIndex: visibleStartIndex };
        },
        refresh() {
            if (disposed) {
                return;
            }
            cancelPendingScrollFrame();
            renderVersion += 1;
            renderWindow(true);
        },
        root,
        scrollToIndex(index, align = "start") {
            if (disposed || items.length === 0 || !Number.isFinite(index)) {
                return;
            }
            cancelPendingScrollFrame();
            const metrics = computeMetrics();
            const safeIndex = clampNumber(Math.floor(index), 0, items.length - 1);
            const targetRow = Math.floor(safeIndex / metrics.columnCount);
            const viewportHeight = readViewportHeight(metrics.rowHeight);
            const currentScrollTop =
                Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
            const rowTop = targetRow * metrics.rowHeight;
            const rowBottom = rowTop + metrics.itemHeight;
            const maxScrollTop = Math.max(0, metrics.totalHeight - viewportHeight);
            let targetScrollTop = rowTop;
            if (align === "center") {
                targetScrollTop = rowTop - Math.max(0, (viewportHeight - metrics.itemHeight) / 2);
            } else if (align === "end") {
                targetScrollTop = rowBottom - viewportHeight;
            } else if (align === "auto") {
                if (rowTop < currentScrollTop) {
                    targetScrollTop = rowTop;
                } else if (rowBottom > currentScrollTop + viewportHeight) {
                    targetScrollTop = rowBottom - viewportHeight;
                } else {
                    targetScrollTop = currentScrollTop;
                }
            }
            root.scrollTop = clampNumber(targetScrollTop, 0, maxScrollTop);
            renderWindow(false);
        },
        setItems(nextItems) {
            if (disposed) {
                return;
            }
            cancelPendingScrollFrame();
            items = Array.isArray(nextItems) ? [...nextItems] : [];
            const metrics = computeMetrics();
            const maxScrollTop =
                items.length === 0
                    ? 0
                    : Math.max(0, metrics.totalHeight - readViewportHeight(metrics.rowHeight));
            if (Number.isFinite(root.scrollTop) && root.scrollTop > maxScrollTop) {
                root.scrollTop = maxScrollTop;
            }
            renderVersion += 1;
            renderWindow(true);
        },
        setLayout(nextLayout) {
            if (disposed || !nextLayout || typeof nextLayout !== "object") {
                return;
            }
            if ("gap" in nextLayout) {
                gap = normalizeNonNegativeNumber(nextLayout.gap, gap);
            }
            if ("itemHeight" in nextLayout && nextLayout.itemHeight !== undefined) {
                itemHeightSpec = normalizeItemHeightSpec(nextLayout.itemHeight, itemHeightSpec);
            }
            if ("minColumnWidth" in nextLayout) {
                minColumnWidth = resolvePositiveNumber(nextLayout.minColumnWidth, minColumnWidth);
            } else if ("itemWidth" in nextLayout) {
                minColumnWidth = resolvePositiveNumber(nextLayout.itemWidth, minColumnWidth);
            }
            if ("overscanRows" in nextLayout) {
                overscanRows = normalizeNonNegativeInt(nextLayout.overscanRows, overscanRows);
            }
            cancelPendingScrollFrame();
            if (items.length === 0) {
                renderedGap = gap;
                if (onMetricsChange !== null) {
                    notifyMetricsIfChanged(computeMetrics());
                }
                return;
            }
            renderWindow(false);
        },
    };
}

function attachOptionalResizeObserver(documentObject, target, onResize) {
    const viewObject = /** @type {{ ResizeObserver?: typeof ResizeObserver } | null} */ (
        documentObject?.defaultView ?? null
    );
    const ResizeObserverCtor =
        typeof viewObject?.ResizeObserver === "function"
            ? viewObject.ResizeObserver
            : typeof globalThis?.ResizeObserver === "function"
              ? globalThis.ResizeObserver
              : null;
    if (ResizeObserverCtor === null) {
        return null;
    }
    try {
        const observer = new ResizeObserverCtor(onResize);
        observer.observe(target);
        return observer;
    } catch {
        // Ignore ResizeObserver restrictions in minimal DOM environments.
        return null;
    }
}

function buildEmptyStateNode(documentObject, emptyState) {
    if (emptyState === undefined || emptyState === null) {
        return null;
    }
    if (typeof emptyState === "string") {
        if (emptyState.length === 0) {
            return null;
        }
        return createElement(documentObject, "div", {
            className: "skit-virtual-grid-empty",
            textContent: emptyState,
        });
    }
    if (typeof emptyState === "object" && "nodeType" in emptyState) {
        const wrapper = createElement(documentObject, "div", {
            className: "skit-virtual-grid-empty",
        });
        wrapper.appendChild(emptyState);
        return wrapper;
    }
    return null;
}

/**
 * @param {AbortSignal | null | undefined} signal
 * @returns {signal is AbortSignal}
 */
function isAbortSignalLike(signal) {
    return (
        signal !== null &&
        signal !== undefined &&
        typeof signal === "object" &&
        typeof signal.aborted === "boolean" &&
        typeof signal.addEventListener === "function" &&
        typeof signal.removeEventListener === "function"
    );
}

/**
 * Normalizes an `itemHeight` option (`number | ((columnWidth: number) => number)`).
 * @param {unknown} candidate Raw itemHeight option.
 * @param {number | ((columnWidth: number) => number)} fallback Fallback height spec.
 * @returns {number | ((columnWidth: number) => number)}
 */
function normalizeItemHeightSpec(candidate, fallback) {
    if (typeof candidate === "function") {
        return /** @type {(columnWidth: number) => number} */ (candidate);
    }
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 1) {
        return candidate;
    }
    return fallback;
}

/**
 * Normalizes a non-negative integer value with fallback.
 * @param {unknown} candidate Candidate integer.
 * @param {number} fallback Fallback integer.
 * @returns {number}
 */
function normalizeNonNegativeInt(candidate, fallback) {
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
        ? Math.floor(candidate)
        : fallback;
}

/**
 * Normalizes a finite non-negative number with fallback.
 * @param {unknown} candidate Candidate number.
 * @param {number} fallback Fallback number.
 * @returns {number}
 */
function normalizeNonNegativeNumber(candidate, fallback) {
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
        ? candidate
        : fallback;
}

/**
 * Reconciles `viewport`'s child nodes against `desiredNodes`, preserving surviving DOM nodes in
 * place via `insertBefore` when available and batching full rebuilds with a `DocumentFragment`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} viewport Virtual grid items container.
 * @param {Array<Node>} desiredNodes Ordered visible cell nodes.
 * @param {boolean} fullRebuild True when cache was cleared (`setItems`, `refresh`, or first render).
 */
function reconcileViewportCells(documentObject, viewport, desiredNodes, fullRebuild) {
    if (fullRebuild || viewport.childNodes.length === 0 || typeof viewport.insertBefore !== "function") {
        const fragment = documentObject.createDocumentFragment();
        for (const node of desiredNodes) {
            fragment.appendChild(node);
        }
        viewport.replaceChildren(fragment);
        return;
    }

    let index = 0;
    while (index < desiredNodes.length) {
        const currentAtIndex = viewport.childNodes[index] ?? null;
        if (currentAtIndex === desiredNodes[index]) {
            index += 1;
            continue;
        }
        let runEnd = index + 1;
        while (runEnd < desiredNodes.length && desiredNodes[runEnd] !== currentAtIndex) {
            runEnd += 1;
        }
        if (runEnd - index === 1) {
            viewport.insertBefore(desiredNodes[index], currentAtIndex);
        } else {
            const fragment = documentObject.createDocumentFragment();
            for (let runIndex = index; runIndex < runEnd; runIndex += 1) {
                fragment.appendChild(desiredNodes[runIndex]);
            }
            if (currentAtIndex === null) {
                viewport.appendChild(fragment);
            } else {
                viewport.insertBefore(fragment, currentAtIndex);
            }
        }
        index = runEnd;
    }
    while (viewport.childNodes.length > desiredNodes.length) {
        const trailingNode = viewport.childNodes[viewport.childNodes.length - 1];
        if (!trailingNode) {
            break;
        }
        viewport.removeChild(trailingNode);
    }
}

/**
 * Resolves the animation-frame scheduler host (`documentObject.defaultView` or `globalThis`).
 * @param {Document} documentObject DOM document factory.
 * @returns {{ cancelAnimationFrame?: (id: number) => void, requestAnimationFrame?: (callback: FrameRequestCallback) => number } | null}
 */
function resolveAnimationFrameHost(documentObject) {
    const viewObject = /** @type {{ cancelAnimationFrame?: (id: number) => void, requestAnimationFrame?: (callback: FrameRequestCallback) => number } | null} */ (
        documentObject?.defaultView ?? null
    );
    if (typeof viewObject?.requestAnimationFrame === "function") {
        return viewObject;
    }
    if (typeof globalThis?.requestAnimationFrame === "function") {
        return globalThis;
    }
    return null;
}

/**
 * Evaluates a static or column-width-derived item height safely.
 * @param {number | ((columnWidth: number) => number)} spec Validated height spec.
 * @param {number} columnWidth Computed grid column width in pixels.
 * @returns {number}
 */
function resolveItemHeight(spec, columnWidth) {
    if (typeof spec === "function") {
        try {
            return resolvePositiveNumber(spec(columnWidth), DEFAULT_ITEM_HEIGHT);
        } catch {
            return DEFAULT_ITEM_HEIGHT;
        }
    }
    return resolvePositiveNumber(spec, DEFAULT_ITEM_HEIGHT);
}

/**
 * Resolves a finite number `>= 1` or returns `fallback`.
 * @param {unknown} candidate Candidate numeric dimension.
 * @param {number} fallback Fallback value when `candidate` is invalid.
 * @returns {number}
 */
function resolvePositiveNumber(candidate, fallback) {
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 1
        ? candidate
        : fallback;
}
