// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pointer-based tab drag-and-drop controller and geometry hit-tester for reordering tabs
 * within a pane, moving tabs between left and right split panes, and dragging a tab onto
 * the right half of an unsplit splittable viewport to open a vertical split.
 */

const CLICK_SUPPRESSION_WINDOW_MS = 250;
const DRAG_ACTIVATION_THRESHOLD_PX = 6;
const GHOST_OFFSET_X_PX = 12;
const GHOST_OFFSET_Y_PX = 14;

/**
 * @typedef {{
 *   bottom: number,
 *   left: number,
 *   right: number,
 *   top: number,
 * }} RectMetric
 */

/**
 * @typedef {{
 *   bottom: number,
 *   id: string,
 *   index: number,
 *   left: number,
 *   right: number,
 *   top: number,
 * }} TabRectMetric
 */

/**
 * @typedef {{
 *   changed: boolean,
 *   dropArea: "pane" | "strip" | null,
 *   indicatorEdge: "after" | "before" | null,
 *   indicatorTabId: string | null,
 *   targetIndex: number,
 *   targetPaneId: ViewportPaneId | null,
 *   triggersSplit: boolean,
 * }} TabDropResolution
 */

/**
 * @typedef {{
 *   leftPaneBounds: RectMetric | null,
 *   leftStripBounds: RectMetric | null,
 *   leftTabs: Array<TabRectMetric>,
 *   pointerX: number,
 *   pointerY: number,
 *   rightPaneBounds: RectMetric | null,
 *   rightStripBounds: RectMetric | null,
 *   rightTabs: Array<TabRectMetric>,
 *   sourceIndex: number,
 *   sourcePaneId: ViewportPaneId,
 *   sourceTabCount: number,
 *   sourceTabId: string,
 *   split: boolean,
 *   splittable: boolean,
 * }} TabDropQuery
 */

/**
 * Creates a leak-free pointer drag controller for Shell Titlebar workspace tabs.
 * @param {{
 *   documentObject: Document,
 *   elements: Record<string, any>,
 *   globalObject?: StratomiconGlobalObject,
 *   isSplit: () => boolean,
 *   isSplittable: () => boolean,
 * }} options Controller DOM bindings and layout accessors.
 * @returns {{
 *   beginDrag: (
 *     event: PointerEvent,
 *     dragOptions: {
 *       onMoveTab: (request: ShellTabMoveRequest) => void,
 *       sourceIndex: number,
 *       sourcePaneId: ViewportPaneId,
 *       sourceTabCount: number,
 *       tabElement: HTMLElement,
 *       tabId: string,
 *       title: string,
 *     }
 *   ) => void,
 *   cancel: () => void,
 *   dispose: () => void,
 *   isDragging: () => boolean,
 *   shouldSuppressClick: (tabElement?: HTMLElement | null) => boolean,
 * }}
 */
export function createShellTabDragController(options) {
    const documentObject = options.documentObject;
    const elements = options.elements;
    const globalObject = options.globalObject ?? globalThis;
    const isSplit = options.isSplit;
    const isSplittable = options.isSplittable;

    let activeSession = null;
    let suppressClickUntil = 0;
    let suppressedTabElement = null;

    const detachSessionListeners = () => {
        documentObject.removeEventListener("pointermove", handlePointerMove);
        documentObject.removeEventListener("pointerup", handlePointerUp);
        documentObject.removeEventListener("pointercancel", handleCancel);
        documentObject.removeEventListener("keydown", handleKeyDown, true);
        if (typeof globalObject.removeEventListener === "function") {
            globalObject.removeEventListener("blur", handleCancel);
        }
    };

    const handleSuppressedClick = (event) => {
        documentObject.removeEventListener("click", handleSuppressedClick, true);
        const target = event?.target ?? null;
        const matchesDraggedTab =
            suppressedTabElement !== null &&
            target !== null &&
            (target === suppressedTabElement ||
                (typeof suppressedTabElement.contains === "function" &&
                    suppressedTabElement.contains(target)));
        if (matchesDraggedTab && Date.now() <= suppressClickUntil) {
            event.preventDefault();
            event.stopPropagation();
        }
        suppressClickUntil = 0;
        suppressedTabElement = null;
    };

    const armClickSuppression = (tabElement) => {
        suppressedTabElement = tabElement ?? null;
        suppressClickUntil = Date.now() + CLICK_SUPPRESSION_WINDOW_MS;
        documentObject.removeEventListener("click", handleSuppressedClick, true);
        documentObject.addEventListener("click", handleSuppressedClick, true);
    };

    const clearDropIndicators = (session) => {
        if (session.highlightedTabElement !== null) {
            session.highlightedTabElement.classList.remove(
                "workspace-tab-drop-before",
                "workspace-tab-drop-after"
            );
            session.highlightedTabElement = null;
        }
        if (session.highlightedTitlebarPane !== null) {
            session.highlightedTitlebarPane.classList.remove("titlebar-pane-drop-target");
            session.highlightedTitlebarPane = null;
        }
        if (elements.viewportSplitDropOverlay) {
            elements.viewportSplitDropOverlay.hidden = true;
            elements.viewportSplitDropOverlay.removeAttribute("data-drop-side");
        }
    };

    const cancel = () => {
        detachSessionListeners();
        if (activeSession === null) {
            return;
        }
        if (activeSession.hasPointerCapture) {
            releasePointerCaptureSafely(activeSession.captureTarget, activeSession.pointerId);
        }
        clearDropIndicators(activeSession);
        activeSession.tabElement?.classList?.remove("workspace-tab-dragging");
        if (activeSession.ghostElement?.parentNode) {
            activeSession.ghostElement.parentNode.removeChild(activeSession.ghostElement);
        }
        documentObject.body?.classList?.remove("is-dragging-tab");
        activeSession = null;
    };

    const updateDropTarget = (pointerX, pointerY) => {
        if (activeSession === null || !Number.isFinite(pointerX) || !Number.isFinite(pointerY)) {
            return;
        }
        positionDragGhost(activeSession.ghostElement, pointerX, pointerY);

        const split = isSplit();
        const resolution = resolveTabDropTarget({
            leftPaneBounds: readBoundingRect(elements.viewportPaneLeft),
            leftStripBounds: readBoundingRect(elements.titlebarPaneLeft),
            leftTabs: collectTabMetrics(elements.tabStrip),
            pointerX,
            pointerY,
            rightPaneBounds: split ? readBoundingRect(elements.viewportPaneRight) : null,
            rightStripBounds: split ? readBoundingRect(elements.titlebarPaneRight) : null,
            rightTabs: split ? collectTabMetrics(elements.tabStripRight) : [],
            sourceIndex: activeSession.sourceIndex,
            sourcePaneId: activeSession.sourcePaneId,
            sourceTabCount: activeSession.sourceTabCount,
            sourceTabId: activeSession.tabId,
            split,
            splittable: isSplittable(),
        });

        clearDropIndicators(activeSession);
        activeSession.resolution = resolution;
        if (!resolution.changed || resolution.targetPaneId === null) {
            return;
        }
        applyDropIndicator(elements, activeSession, resolution);
    };

    const handlePointerMove = (event) => {
        if (activeSession === null || isUnrelatedPointer(activeSession, event)) {
            return;
        }
        const pointerX = Number.isFinite(event?.clientX) ? event.clientX : null;
        const pointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
        if (pointerX === null || pointerY === null) {
            return;
        }
        if (!activeSession.active) {
            const distance = Math.hypot(
                pointerX - activeSession.startPointerX,
                pointerY - activeSession.startPointerY
            );
            if (distance < DRAG_ACTIVATION_THRESHOLD_PX) {
                return;
            }
            activeSession.active = true;
            activeSession.hasPointerCapture = capturePointerSafely(
                activeSession.captureTarget,
                activeSession.pointerId
            );
            activeSession.tabElement?.classList?.add("workspace-tab-dragging");
            documentObject.body?.classList?.add("is-dragging-tab");
            activeSession.ghostElement = mountDragGhost(
                documentObject,
                activeSession.title,
                pointerX,
                pointerY
            );
        }
        updateDropTarget(pointerX, pointerY);
    };

    const handlePointerUp = (event) => {
        if (activeSession === null || isUnrelatedPointer(activeSession, event)) {
            return;
        }
        if (activeSession.active && Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
            updateDropTarget(event.clientX, event.clientY);
        }
        const wasActive = activeSession.active;
        const draggedTabElement = activeSession.tabElement;
        const resolution = activeSession.resolution;
        const sourcePaneId = activeSession.sourcePaneId;
        const tabId = activeSession.tabId;
        const onMoveTab = activeSession.onMoveTab;
        cancel();

        if (wasActive) {
            armClickSuppression(draggedTabElement);
            if (
                resolution?.changed &&
                resolution.targetPaneId !== null &&
                typeof onMoveTab === "function"
            ) {
                onMoveTab({
                    sourcePaneId,
                    tabId,
                    targetIndex: resolution.targetIndex,
                    targetPaneId: resolution.targetPaneId,
                });
            }
        }
    };

    const handleCancel = () => {
        const wasActive = activeSession !== null && activeSession.active;
        const draggedTabElement = activeSession?.tabElement ?? null;
        cancel();
        if (wasActive) {
            armClickSuppression(draggedTabElement);
        }
    };

    const handleKeyDown = (event) => {
        if (activeSession === null || event.key !== "Escape") {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        handleCancel();
    };

    return {
        beginDrag(event, dragOptions) {
            cancel();
            if (Number.isFinite(event?.button) && event.button !== 0) {
                return;
            }
            const startPointerX = Number.isFinite(event?.clientX) ? event.clientX : null;
            const startPointerY = Number.isFinite(event?.clientY) ? event.clientY : null;
            if (startPointerX === null || startPointerY === null || !dragOptions?.tabId) {
                return;
            }
            const pointerId = Number.isFinite(event?.pointerId) ? event.pointerId : null;
            const captureTarget = /** @type {HTMLElement | null} */ (
                event?.currentTarget ?? event?.target ?? null
            );

            activeSession = {
                active: false,
                captureTarget,
                ghostElement: null,
                hasPointerCapture: false,
                highlightedTabElement: null,
                highlightedTitlebarPane: null,
                onMoveTab: dragOptions.onMoveTab,
                pointerId,
                resolution: null,
                sourceIndex: dragOptions.sourceIndex,
                sourcePaneId: dragOptions.sourcePaneId,
                sourceTabCount: dragOptions.sourceTabCount,
                startPointerX,
                startPointerY,
                tabElement: dragOptions.tabElement,
                tabId: dragOptions.tabId,
                title: dragOptions.title || "Tab",
            };

            documentObject.addEventListener("pointermove", handlePointerMove);
            documentObject.addEventListener("pointerup", handlePointerUp);
            documentObject.addEventListener("pointercancel", handleCancel);
            documentObject.addEventListener("keydown", handleKeyDown, true);
            if (typeof globalObject.addEventListener === "function") {
                globalObject.addEventListener("blur", handleCancel);
            }
        },
        cancel,
        dispose() {
            cancel();
            suppressClickUntil = 0;
            suppressedTabElement = null;
            documentObject.removeEventListener("click", handleSuppressedClick, true);
        },
        isDragging() {
            return activeSession !== null && activeSession.active;
        },
        shouldSuppressClick(tabElement = null) {
            if (suppressClickUntil === 0) {
                return false;
            }
            const matchesDraggedTab =
                tabElement === null || suppressedTabElement === null
                    ? suppressedTabElement !== null
                    : tabElement === suppressedTabElement;
            if (matchesDraggedTab && Date.now() <= suppressClickUntil) {
                suppressClickUntil = 0;
                suppressedTabElement = null;
                documentObject.removeEventListener("click", handleSuppressedClick, true);
                return true;
            }
            if (Date.now() > suppressClickUntil) {
                suppressClickUntil = 0;
                suppressedTabElement = null;
            }
            return false;
        },
    };
}

/**
 * Pure geometry resolver mapping a dragged tab and pointer position onto an exact target pane and index.
 * @param {TabDropQuery} query Measured strip, tab, and viewport pane geometry.
 * @returns {TabDropResolution}
 */
export function resolveTabDropTarget(query) {
    if (
        !query ||
        typeof query.sourceTabId !== "string" ||
        query.sourceTabId.length === 0 ||
        !Number.isFinite(query.pointerX) ||
        !Number.isFinite(query.pointerY)
    ) {
        return createNoChangeResolution();
    }

    if (isPointInsideRect(query.leftStripBounds, query.pointerX, query.pointerY)) {
        return resolveStripDrop("left", query.leftTabs, query);
    }
    if (query.split && isPointInsideRect(query.rightStripBounds, query.pointerX, query.pointerY)) {
        return resolveStripDrop("right", query.rightTabs, query);
    }
    if (query.split) {
        return resolveSplitPaneBodyDrop(query);
    }
    return resolveUnsplitPaneBodyDrop(query);
}

/**
 * Applies visual drop indicator classes or split-drop overlay preview for `resolution`.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {Record<string, any>} session Active tab drag session.
 * @param {TabDropResolution} resolution Resolved drop target.
 */
function applyDropIndicator(elements, session, resolution) {
    if (resolution.dropArea === "strip") {
        const titlebarPane =
            resolution.targetPaneId === "right"
                ? elements.titlebarPaneRight
                : elements.titlebarPaneLeft;
        const tabStrip =
            resolution.targetPaneId === "right" ? elements.tabStripRight : elements.tabStrip;
        if (titlebarPane && resolution.targetPaneId !== session.sourcePaneId) {
            titlebarPane.classList.add("titlebar-pane-drop-target");
            session.highlightedTitlebarPane = titlebarPane;
        }
        if (tabStrip && resolution.indicatorTabId && resolution.indicatorEdge) {
            const targetTab = findTabElementById(tabStrip, resolution.indicatorTabId);
            if (targetTab !== null) {
                targetTab.classList.add(
                    resolution.indicatorEdge === "before"
                        ? "workspace-tab-drop-before"
                        : "workspace-tab-drop-after"
                );
                session.highlightedTabElement = targetTab;
            }
        }
        return;
    }

    if (resolution.dropArea === "pane" && elements.viewportSplitDropOverlay) {
        elements.viewportSplitDropOverlay.setAttribute("data-drop-side", resolution.targetPaneId);
        elements.viewportSplitDropOverlay.hidden = false;
    }
}

/**
 * Captures the active pointer on `targetElement` when supported by the runtime.
 * @param {HTMLElement | null} targetElement Element receiving `pointerdown`.
 * @param {number | null} pointerId Active pointer identifier.
 * @returns {boolean}
 */
function capturePointerSafely(targetElement, pointerId) {
    if (
        targetElement === null ||
        pointerId === null ||
        typeof targetElement.setPointerCapture !== "function"
    ) {
        return false;
    }
    try {
        targetElement.setPointerCapture(pointerId);
        return true;
    } catch {
        // Synthetic or detached elements may reject pointer capture; document listeners remain active.
        return false;
    }
}

/**
 * Collects bounding-rect metrics for every rendered `.workspace-tab` inside `tabStrip`.
 * @param {HTMLElement | null | undefined} tabStrip Tab strip container.
 * @returns {Array<TabRectMetric>}
 */
function collectTabMetrics(tabStrip) {
    if (tabStrip === null || tabStrip === undefined || typeof tabStrip.querySelectorAll !== "function") {
        return [];
    }
    const tabElements = Array.from(tabStrip.querySelectorAll(".workspace-tab"));
    const metrics = [];
    for (let i = 0; i < tabElements.length; i += 1) {
        const element = tabElements[i];
        const tabId = element.getAttribute?.("data-tab-id") ?? "";
        const rect = readBoundingRect(element);
        if (tabId.length === 0 || rect === null) {
            continue;
        }
        metrics.push({
            bottom: rect.bottom,
            id: tabId,
            index: i,
            left: rect.left,
            right: rect.right,
            top: rect.top,
        });
    }
    return metrics;
}

/**
 * Returns the canonical no-op drop resolution.
 * @returns {TabDropResolution}
 */
function createNoChangeResolution() {
    return {
        changed: false,
        dropArea: null,
        indicatorEdge: null,
        indicatorTabId: null,
        targetIndex: -1,
        targetPaneId: null,
        triggersSplit: false,
    };
}

/**
 * Finds one `.workspace-tab` element matching `tabId` inside `tabStrip`.
 * @param {HTMLElement} tabStrip Tab strip container.
 * @param {string} tabId Target tab ID.
 * @returns {Element | null}
 */
function findTabElementById(tabStrip, tabId) {
    if (typeof tabStrip.querySelectorAll !== "function") {
        return null;
    }
    const candidates = Array.from(tabStrip.querySelectorAll(".workspace-tab"));
    for (const candidate of candidates) {
        if (candidate.getAttribute?.("data-tab-id") === tabId) {
            return candidate;
        }
    }
    return null;
}

/**
 * Returns true when `(pointerX, pointerY)` lies inside a valid non-empty bounding rectangle.
 * @param {RectMetric | null | undefined} rect Candidate bounds.
 * @param {number} pointerX Pointer X coordinate.
 * @param {number} pointerY Pointer Y coordinate.
 * @returns {boolean}
 */
function isPointInsideRect(rect, pointerX, pointerY) {
    if (
        rect === null ||
        rect === undefined ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.bottom) ||
        rect.right <= rect.left ||
        rect.bottom <= rect.top
    ) {
        return false;
    }
    return (
        pointerX >= rect.left &&
        pointerX <= rect.right &&
        pointerY >= rect.top &&
        pointerY <= rect.bottom
    );
}

/**
 * Returns true when an incoming pointer event belongs to a different active pointer ID.
 * @param {{ pointerId: number | null }} session Active drag session.
 * @param {PointerEvent} event Incoming pointer event.
 * @returns {boolean}
 */
function isUnrelatedPointer(session, event) {
    return (
        session.pointerId !== null &&
        Number.isFinite(event?.pointerId) &&
        event.pointerId !== session.pointerId
    );
}

/**
 * Creates and mounts the floating tab drag ghost chip onto `documentObject.body`.
 * @param {Document} documentObject DOM document factory.
 * @param {string} title Tab display title.
 * @param {number} pointerX Pointer X coordinate.
 * @param {number} pointerY Pointer Y coordinate.
 * @returns {HTMLDivElement | null}
 */
function mountDragGhost(documentObject, title, pointerX, pointerY) {
    if (!documentObject.body) {
        return null;
    }
    const ghost = documentObject.createElement("div");
    ghost.className = "tab-drag-ghost";
    ghost.setAttribute("aria-hidden", "true");
    ghost.textContent = title;
    positionDragGhost(ghost, pointerX, pointerY);
    documentObject.body.appendChild(ghost);
    return ghost;
}

/**
 * Positions the floating tab drag ghost slightly offset from the pointer coordinates.
 * @param {HTMLDivElement | null} ghostElement Floating drag ghost element.
 * @param {number} pointerX Pointer X coordinate.
 * @param {number} pointerY Pointer Y coordinate.
 */
function positionDragGhost(ghostElement, pointerX, pointerY) {
    if (ghostElement === null || !ghostElement.style) {
        return;
    }
    ghostElement.style.left = `${Math.round(pointerX + GHOST_OFFSET_X_PX)}px`;
    ghostElement.style.top = `${Math.round(pointerY + GHOST_OFFSET_Y_PX)}px`;
}

/**
 * Reads a finite bounding rectangle from `element`, or returns `null` when unavailable.
 * @param {Element | null | undefined} element Candidate DOM element.
 * @returns {RectMetric | null}
 */
function readBoundingRect(element) {
    if (element === null || element === undefined || typeof element.getBoundingClientRect !== "function") {
        return null;
    }
    const rect = element.getBoundingClientRect();
    if (
        rect === null ||
        rect === undefined ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.bottom)
    ) {
        return null;
    }
    return {
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        top: rect.top,
    };
}

/**
 * Releases a previously captured pointer safely on drag completion or cancellation.
 * @param {HTMLElement | null} targetElement Element holding pointer capture.
 * @param {number | null} pointerId Active pointer identifier.
 */
function releasePointerCaptureSafely(targetElement, pointerId) {
    if (
        targetElement === null ||
        pointerId === null ||
        typeof targetElement.releasePointerCapture !== "function"
    ) {
        return;
    }
    try {
        targetElement.releasePointerCapture(pointerId);
    } catch {
        // Ignore if pointer capture was already released.
    }
}

/**
 * Resolves a drop over the left or right viewport body when split mode is active.
 * @param {TabDropQuery} query Drop query geometry.
 * @returns {TabDropResolution}
 */
function resolveSplitPaneBodyDrop(query) {
    if (isPointInsideRect(query.leftPaneBounds, query.pointerX, query.pointerY)) {
        if (query.sourcePaneId === "left") {
            return createNoChangeResolution();
        }
        return {
            changed: true,
            dropArea: "pane",
            indicatorEdge: null,
            indicatorTabId: null,
            targetIndex: query.leftTabs.length,
            targetPaneId: "left",
            triggersSplit: false,
        };
    }
    if (isPointInsideRect(query.rightPaneBounds, query.pointerX, query.pointerY)) {
        if (query.sourcePaneId === "right") {
            return createNoChangeResolution();
        }
        return {
            changed: true,
            dropArea: "pane",
            indicatorEdge: null,
            indicatorTabId: null,
            targetIndex: query.rightTabs.length,
            targetPaneId: "right",
            triggersSplit: false,
        };
    }
    return createNoChangeResolution();
}

/**
 * Resolves an exact insertion index and edge indicator inside a target titlebar tab strip.
 * @param {ViewportPaneId} targetPaneId Target pane owning the strip.
 * @param {Array<TabRectMetric>} stripTabs Rendered tab rects inside `targetPaneId`.
 * @param {TabDropQuery} query Full drop query.
 * @returns {TabDropResolution}
 */
function resolveStripDrop(targetPaneId, stripTabs, query) {
    const tabs = stripTabs ?? [];
    let targetIndex = tabs.length;
    /** @type {"after" | "before" | null} */
    let indicatorEdge = null;
    /** @type {string | null} */
    let indicatorTabId = null;

    for (let i = 0; i < tabs.length; i += 1) {
        const tabRect = tabs[i];
        const midpoint = (tabRect.left + tabRect.right) / 2;
        if (query.pointerX < midpoint) {
            targetIndex = i;
            indicatorEdge = "before";
            indicatorTabId = tabRect.id;
            break;
        }
    }

    if (indicatorTabId === null && tabs.length > 0) {
        const lastTab = tabs[tabs.length - 1];
        indicatorEdge = "after";
        indicatorTabId = lastTab.id;
    }

    const samePane = targetPaneId === query.sourcePaneId;
    if (samePane && (targetIndex === query.sourceIndex || targetIndex === query.sourceIndex + 1)) {
        return createNoChangeResolution();
    }

    return {
        changed: true,
        dropArea: "strip",
        indicatorEdge,
        indicatorTabId,
        targetIndex,
        targetPaneId,
        triggersSplit: false,
    };
}

/**
 * Resolves a drop over the right half of an unsplit splittable viewport to trigger a vertical split.
 * @param {TabDropQuery} query Drop query geometry.
 * @returns {TabDropResolution}
 */
function resolveUnsplitPaneBodyDrop(query) {
    if (
        !query.splittable ||
        query.sourceTabCount <= 1 ||
        !isPointInsideRect(query.leftPaneBounds, query.pointerX, query.pointerY)
    ) {
        return createNoChangeResolution();
    }
    const midpoint = (query.leftPaneBounds.left + query.leftPaneBounds.right) / 2;
    if (query.pointerX < midpoint) {
        return createNoChangeResolution();
    }
    return {
        changed: true,
        dropArea: "pane",
        indicatorEdge: null,
        indicatorTabId: null,
        targetIndex: 0,
        targetPaneId: "right",
        triggersSplit: true,
    };
}
