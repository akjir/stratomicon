// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Windowed virtual-scroll list component (`createVirtualList`) rendering strictly the visible
 * `[startIndex..endIndex]` slice via a single height spacer, `transform: translateY(...)`,
 * passive scroll listener, optional `ResizeObserver`, and batched `DocumentFragment` writes.
 */

import { filterStringAttrs } from "./components_controls.js";
import {
    clampNumber,
    composeClasses,
    createElement,
    readBoundingRect,
} from "./dom_helpers.js";

const DEFAULT_FALLBACK_VISIBLE_ROWS = 10;
const DEFAULT_ITEM_HEIGHT = 32;
const DEFAULT_OVERSCAN = 4;

/**
 * Builds a windowed virtual list that renders only visible items plus overscan rows without
 * creating `O(N)` DOM nodes for large datasets.
 * @template [T=unknown]
 * @param {Document} documentObject DOM document factory.
 * @param {UiVirtualListOptions<T>} options Virtual list configuration and row renderer.
 * @returns {UiVirtualListHandle<T>}
 */
export function createVirtualList(documentObject, options) {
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
    const overscan =
        typeof safeOptions.overscan === "number" &&
        Number.isFinite(safeOptions.overscan) &&
        safeOptions.overscan >= 0
            ? Math.floor(safeOptions.overscan)
            : DEFAULT_OVERSCAN;
    const renderItem =
        typeof safeOptions.renderItem === "function" ? safeOptions.renderItem : null;

    /** @type {Record<string, string>} */
    const requiredAttrs = { role: "list" };
    if (typeof safeOptions.ariaLabel === "string" && safeOptions.ariaLabel.length > 0) {
        requiredAttrs["aria-label"] = safeOptions.ariaLabel;
    }

    const root = createElement(documentObject, "div", {
        attrs: { ...filterStringAttrs(safeOptions.attrs, requiredAttrs), ...requiredAttrs },
        className: composeClasses("skit-virtual-list", safeOptions.className),
    });
    const spacer = createElement(documentObject, "div", { className: "skit-virtual-list-spacer" });
    const viewport = createElement(documentObject, "div", { className: "skit-virtual-list-items" });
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
    let lastSpacerHeight = "";
    let lastViewportTransform = "";
    /** @type {number | null} */
    let pendingScrollFrameId = null;
    let renderVersion = 1;
    let renderedVersion = 0;
    let scrollFrameScheduled = false;
    let visibleStartIndex = 0;
    let visibleEndIndex = -1;
    /** @type {Map<number, Node>} */
    const renderedRowNodes = new Map();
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

    const readViewportHeight = () => {
        if (Number.isFinite(root.clientHeight) && root.clientHeight > 0) {
            return root.clientHeight;
        }
        const rect = readBoundingRect(root);
        if (rect !== null && Number.isFinite(rect.height) && rect.height > 0) {
            return rect.height;
        }
        return itemHeight * DEFAULT_FALLBACK_VISIBLE_ROWS;
    };

    const applySpacerHeight = (nextHeight) => {
        if (lastSpacerHeight !== nextHeight) {
            lastSpacerHeight = nextHeight;
            spacer.style.height = nextHeight;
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
            renderedRowNodes.clear();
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
            return;
        }

        const viewportHeight = readViewportHeight();
        const totalHeight = totalItems * itemHeight;
        const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
        const rawScrollTop = Number.isFinite(root.scrollTop) ? root.scrollTop : 0;
        const clampedScrollTop = clampNumber(rawScrollTop, 0, maxScrollTop);
        if (rawScrollTop > maxScrollTop) {
            root.scrollTop = clampedScrollTop;
        }

        const firstVisible = Math.floor(clampedScrollTop / itemHeight);
        const lastVisible = Math.floor((clampedScrollTop + viewportHeight - 1) / itemHeight);
        const startIndex = Math.max(0, Math.min(totalItems - 1, firstVisible - overscan));
        const endIndex = Math.min(totalItems - 1, Math.max(firstVisible, lastVisible) + overscan);

        if (
            !force &&
            renderedVersion === renderVersion &&
            startIndex === visibleStartIndex &&
            endIndex === visibleEndIndex
        ) {
            return;
        }

        const fullRebuild = force || renderedVersion !== renderVersion;
        /** @type {Array<Node>} */
        const desiredNodes = [];
        /** @type {Map<number, Node>} */
        const nextRowNodes = new Map();
        try {
            if (renderItem !== null) {
                for (let index = startIndex; index <= endIndex; index += 1) {
                    const cachedNode = !fullRebuild ? renderedRowNodes.get(index) : undefined;
                    if (cachedNode !== undefined) {
                        nextRowNodes.set(index, cachedNode);
                        desiredNodes.push(cachedNode);
                        continue;
                    }
                    const rowNode = renderItem(items[index], index);
                    if (rowNode && typeof rowNode === "object" && "nodeType" in rowNode) {
                        nextRowNodes.set(index, rowNode);
                        desiredNodes.push(rowNode);
                    }
                }
            }
            if (disposed) {
                return;
            }

            if (fullRebuild) {
                renderedRowNodes.clear();
            } else {
                for (const [cachedIndex, cachedNode] of renderedRowNodes.entries()) {
                    if (cachedIndex < startIndex || cachedIndex > endIndex) {
                        renderedRowNodes.delete(cachedIndex);
                        if (cachedNode.parentNode === viewport) {
                            viewport.removeChild(cachedNode);
                        }
                    }
                }
            }
            for (const [index, node] of nextRowNodes.entries()) {
                renderedRowNodes.set(index, node);
            }

            spacer.hidden = false;
            if (emptyNode !== null) {
                emptyNode.hidden = true;
            }
            applySpacerHeight(`${totalHeight}px`);
            applyViewportTransform(`translateY(${startIndex * itemHeight}px)`);
            reconcileViewportRows(documentObject, viewport, desiredNodes, fullRebuild);
        } catch (error) {
            visibleStartIndex = 0;
            visibleEndIndex = -1;
            throw error;
        }

        visibleStartIndex = startIndex;
        visibleEndIndex = endIndex;
        renderedVersion = renderVersion;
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
        renderedRowNodes.clear();
        items = [];
        visibleStartIndex = 0;
        visibleEndIndex = -1;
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
            const safeIndex = clampNumber(Math.floor(index), 0, items.length - 1);
            const viewportHeight = readViewportHeight();
            const currentScrollTop =
                Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
            const itemTop = safeIndex * itemHeight;
            const itemBottom = itemTop + itemHeight;
            const maxScrollTop = Math.max(0, items.length * itemHeight - viewportHeight);
            let targetScrollTop = itemTop;
            if (align === "center") {
                targetScrollTop = itemTop - Math.max(0, (viewportHeight - itemHeight) / 2);
            } else if (align === "end") {
                targetScrollTop = itemBottom - viewportHeight;
            } else if (align === "auto") {
                if (itemTop < currentScrollTop) {
                    targetScrollTop = itemTop;
                } else if (itemBottom > currentScrollTop + viewportHeight) {
                    targetScrollTop = itemBottom - viewportHeight;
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
            const maxScrollTop =
                items.length === 0
                    ? 0
                    : Math.max(0, items.length * itemHeight - readViewportHeight());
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
            className: "skit-virtual-list-empty",
            textContent: emptyState,
        });
    }
    if (typeof emptyState === "object" && "nodeType" in emptyState) {
        const wrapper = createElement(documentObject, "div", {
            className: "skit-virtual-list-empty",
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
 * @param {HTMLElement} viewport Virtual list items container.
 * @param {Array<Node>} desiredNodes Ordered visible row nodes.
 * @param {boolean} fullRebuild True when cache was cleared (`setItems`, `refresh`, or first render).
 */
function reconcileViewportRows(documentObject, viewport, desiredNodes, fullRebuild) {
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
