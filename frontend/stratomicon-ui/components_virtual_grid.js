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
    const itemHeight =
        typeof safeOptions.itemHeight === "number" &&
        Number.isFinite(safeOptions.itemHeight) &&
        safeOptions.itemHeight >= 1
            ? safeOptions.itemHeight
            : DEFAULT_ITEM_HEIGHT;
    const minColumnWidth = resolvePositiveNumber(
        safeOptions.minColumnWidth,
        resolvePositiveNumber(safeOptions.itemWidth, DEFAULT_MIN_COLUMN_WIDTH)
    );
    const gap =
        typeof safeOptions.gap === "number" &&
        Number.isFinite(safeOptions.gap) &&
        safeOptions.gap >= 0
            ? safeOptions.gap
            : DEFAULT_GAP;
    const overscanRows =
        typeof safeOptions.overscanRows === "number" &&
        Number.isFinite(safeOptions.overscanRows) &&
        safeOptions.overscanRows >= 0
            ? Math.floor(safeOptions.overscanRows)
            : DEFAULT_OVERSCAN_ROWS;
    const rowHeight = itemHeight + gap;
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
    /** @type {number | null} */
    let pendingScrollFrameId = null;
    let renderVersion = 1;
    let renderedVersion = 0;
    let renderedColumnCount = 0;
    let scrollFrameScheduled = false;
    let visibleStartIndex = 0;
    let visibleEndIndex = -1;
    /** @type {Map<number, Node>} */
    const renderedCellNodes = new Map();
    /** @type {ResizeObserver | null} */
    let resizeObserver = null;

    const animationFrameHost = resolveAnimationFrameHost(documentObject);
    const localController = new AbortController();
    const externalSignal = isAbortSignalLike(safeOptions.signal) ? safeOptions.signal : null;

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

    const readViewportHeight = () => {
        if (Number.isFinite(root.clientHeight) && root.clientHeight > 0) {
            return root.clientHeight;
        }
        const rect = readBoundingRect(root);
        if (rect !== null && Number.isFinite(rect.height) && rect.height > 0) {
            return rect.height;
        }
        return rowHeight * DEFAULT_FALLBACK_VISIBLE_ROWS;
    };

    const computeMetrics = () => {
        const viewportWidth = readViewportWidth();
        const columnCount = Math.max(
            1,
            Math.floor((viewportWidth + gap) / (minColumnWidth + gap))
        );
        const columnWidth = Math.max(1, (viewportWidth - gap * (columnCount - 1)) / columnCount);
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

    const renderWindow = (force) => {
        if (disposed) {
            return;
        }
        const totalItems = items.length;
        if (totalItems === 0) {
            if (!force && renderedVersion === renderVersion && visibleEndIndex === -1) {
                return;
            }
            renderedCellNodes.clear();
            visibleStartIndex = 0;
            visibleEndIndex = -1;
            renderedVersion = renderVersion;
            renderedColumnCount = 0;
            spacer.hidden = emptyNode !== null;
            spacer.style.height = "0px";
            viewport.style.transform = "translateY(0px)";
            viewport.replaceChildren();
            if (emptyNode !== null) {
                emptyNode.hidden = false;
            }
            return;
        }

        const metrics = computeMetrics();
        const viewportHeight = readViewportHeight();
        const maxScrollTop = Math.max(0, metrics.totalHeight - viewportHeight);
        if (Number.isFinite(root.scrollTop) && root.scrollTop > maxScrollTop) {
            root.scrollTop = maxScrollTop;
        }
        const scrollTop = Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;

        const firstVisibleRow = Math.max(
            0,
            Math.min(metrics.rowCount - 1, Math.floor(scrollTop / rowHeight))
        );
        const lastVisibleRow = Math.max(
            firstVisibleRow,
            Math.min(metrics.rowCount - 1, Math.floor((scrollTop + viewportHeight - 1) / rowHeight))
        );
        const startRow = Math.max(0, firstVisibleRow - overscanRows);
        const endRow = Math.min(metrics.rowCount - 1, lastVisibleRow + overscanRows);
        const startIndex = startRow * metrics.columnCount;
        const endIndex = Math.min(totalItems - 1, (endRow + 1) * metrics.columnCount - 1);

        if (
            !force &&
            renderedVersion === renderVersion &&
            renderedColumnCount === metrics.columnCount &&
            startIndex === visibleStartIndex &&
            endIndex === visibleEndIndex
        ) {
            return;
        }

        const fullRebuild = force || renderedVersion !== renderVersion;
        if (fullRebuild) {
            renderedCellNodes.clear();
        } else {
            for (const [cachedIndex, cachedNode] of [...renderedCellNodes.entries()]) {
                if (cachedIndex < startIndex || cachedIndex > endIndex) {
                    renderedCellNodes.delete(cachedIndex);
                    if (cachedNode.parentNode === viewport) {
                        viewport.removeChild(cachedNode);
                    }
                }
            }
        }

        visibleStartIndex = startIndex;
        visibleEndIndex = endIndex;
        renderedVersion = renderVersion;
        renderedColumnCount = metrics.columnCount;

        spacer.hidden = false;
        if (emptyNode !== null) {
            emptyNode.hidden = true;
        }
        spacer.style.height = `${metrics.totalHeight}px`;
        viewport.style.gridTemplateColumns = `repeat(${metrics.columnCount}, minmax(0, 1fr))`;
        viewport.style.gridAutoRows = `${itemHeight}px`;
        viewport.style.gap = `${gap}px`;
        viewport.style.transform = `translateY(${startRow * rowHeight}px)`;

        /** @type {Array<Node>} */
        const desiredNodes = [];
        if (renderItem !== null) {
            for (let index = startIndex; index <= endIndex; index += 1) {
                const cachedNode = renderedCellNodes.get(index);
                if (cachedNode !== undefined) {
                    desiredNodes.push(cachedNode);
                    continue;
                }
                const cellNode = renderItem(items[index], index);
                if (cellNode && typeof cellNode === "object" && "nodeType" in cellNode) {
                    renderedCellNodes.set(index, cellNode);
                    desiredNodes.push(cellNode);
                }
            }
        }
        reconcileViewportCells(documentObject, viewport, desiredNodes, fullRebuild);
    };

    const onScroll = () => {
        if (disposed || items.length === 0) {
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
        renderedCellNodes.clear();
        items = [];
        visibleStartIndex = 0;
        visibleEndIndex = -1;
        renderedColumnCount = 0;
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
            renderWindow(false);
        });
        renderWindow(true);
    }

    return {
        dispose,
        getGridMetrics() {
            const { columnCount, columnWidth, rowCount } = computeMetrics();
            return {
                columnCount,
                columnWidth,
                gap,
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
            const viewportHeight = readViewportHeight();
            const currentScrollTop =
                Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
            const rowTop = targetRow * rowHeight;
            const rowBottom = rowTop + itemHeight;
            const maxScrollTop = Math.max(0, metrics.totalHeight - viewportHeight);
            let targetScrollTop = rowTop;
            if (align === "center") {
                targetScrollTop = rowTop - Math.max(0, (viewportHeight - itemHeight) / 2);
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
                    : Math.max(0, metrics.totalHeight - readViewportHeight());
            if (Number.isFinite(root.scrollTop) && root.scrollTop > maxScrollTop) {
                root.scrollTop = maxScrollTop;
            }
            renderVersion += 1;
            renderWindow(true);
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

    /** @type {Set<Node>} */
    const desiredSet = new Set(desiredNodes);
    for (const existing of [...viewport.childNodes]) {
        if (!desiredSet.has(existing)) {
            viewport.removeChild(existing);
        }
    }
    for (let index = 0; index < desiredNodes.length; index += 1) {
        const desiredNode = desiredNodes[index];
        const currentAtIndex = viewport.childNodes[index] ?? null;
        if (currentAtIndex === desiredNode) {
            continue;
        }
        viewport.insertBefore(desiredNode, currentAtIndex);
    }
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
