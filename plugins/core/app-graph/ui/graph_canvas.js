// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive HiDPI Canvas 2D renderer and pointer/touch/keyboard controller for the optional
 * Core `app-graph` Tile Window.
 *
 * Uses frustum-culled batched edge passes, Z-ordered crisp node rendering (populated solid
 * circles, dashed `block_count == 0` stubs, orphan diamonds, local center rings), smooth
 * zoom-faded AABB-decluttered labels, and live `STRAT-UI` Tier 2 palette tokens.
 */

import {
    MIN_CAMERA_ZOOM,
    computeNodeScreenRadius,
    createInitialCamera,
    createLayoutState,
    fitCameraToBounds,
    hitTestNode,
    reheatLayout,
    screenToWorld,
    settleLayoutSynchronously,
    stepLayoutSimulation,
    syncLayoutWithViewModel,
    trimLayoutScratchBuffers,
    zoomCameraAtScreenPoint,
} from "./graph_layout.js";
import { isReducedMotionActive } from "./graph_theme.js";

/** @typedef {import("./graph_layout.js").GraphCamera} GraphCamera */
/** @typedef {import("./graph_layout.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_layout.js").GraphViewport} GraphViewport */
/** @typedef {import("./graph_layout.js").LayoutNode} LayoutNode */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_theme.js").GraphThemePalette} GraphThemePalette */

/**
 * @typedef {{
 *   alpha: number,
 *   emphasis: boolean,
 *   height: number,
 *   id: string,
 *   label: string,
 *   priority: number,
 *   radiusPx: number,
 *   screenX: number,
 *   screenY: number,
 *   width: number,
 * }} LabelCandidate
 */

/**
 * @typedef {{
 *   isDimmed: boolean,
 *   isFocused: boolean,
 *   isHovered: boolean,
 *   isNeighbor: boolean,
 *   isSelected: boolean,
 *   layoutNode: LayoutNode,
 *   radiusPx: number,
 *   screenX: number,
 *   screenY: number,
 *   viewNode: GraphViewNode,
 * }} ProjectedNode
 */

const DOUBLE_CLICK_THRESHOLD_MS = 320;
const DRAG_ACTIVATION_DISTANCE_PX = 4;
const LABEL_BUCKET_SIZE_PX = 64;
const LABEL_EXACT_MEASURE_LIMIT = 250;
const LABEL_HUB_ZOOM_START = 0.46;
const LABEL_MAX_CHARS_COMPACT = 26;
const LABEL_MAX_CHARS_ZOOMED = 34;
const LABEL_PAD_X_PX = 5;
const LABEL_PAD_Y_PX = 3;
const LABEL_ZOOM_FULL = 1.08;
const LABEL_ZOOM_START = 0.54;
const WHEEL_ZOOM_STEP = 1.12;
const ZOOM_BUTTON_FACTOR = 1.24;

/**
 * Creates the interactive Canvas 2D stage controller for one `app-graph:graph` window.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   getPalette: () => Readonly<GraphThemePalette>,
 *   globalObject: StratomiconGlobalObject & Record<string, any>,
 *   onNodeContextMenu: (node: GraphViewNode, clientX: number, clientY: number, event?: Event) => void,
 *   onNodePinnedChanged?: (nodeId: string, pinned: boolean) => void,
 *   onOpenNode: (node: GraphViewNode, options: { newWindow: boolean }) => void,
 *   onPhysicsStateChanged?: (paused: boolean) => void,
 *   onSelectNode: (nodeId: string | null) => void,
 * }} options Canvas stage options.
 */
export function createGraphCanvasController(options) {
    const {
        container,
        documentObject,
        getPalette,
        globalObject,
        onNodeContextMenu,
        onNodePinnedChanged,
        onOpenNode,
        onPhysicsStateChanged,
        onSelectNode,
    } = options;

    const canvasElement = documentObject.createElement("canvas");
    canvasElement.className = "app-graph-canvas";
    canvasElement.setAttribute("role", "img");
    canvasElement.setAttribute("aria-label", "Interactive graph canvas");

    const tooltipElement = documentObject.createElement("div");
    tooltipElement.className = "app-graph-tooltip";
    tooltipElement.hidden = true;

    const shapeKeyElement = buildVisualShapeKey(documentObject);

    container.append(canvasElement, tooltipElement, shapeKeyElement);

    const layout = createLayoutState("global");
    let camera = createInitialCamera();
    /** @type {GraphViewport} */
    let viewport = { height: 360, width: 640 };
    /** @type {GraphViewModel | null} */
    let currentViewModel = null;
    /** @type {Set<string>} */
    let cachedTopHubIds = new Set();
    let showArrows = false;
    let showLabels = true;
    /** @type {string | null} */
    let selectedNodeId = null;
    /** @type {string | null} */
    let hoveredNodeId = null;
    /** @type {string | null} */
    let tooltipNodeId = null;
    /** @type {string | null} */
    let draggedNodeId = null;
    let draggingMoved = false;
    let dragPinnedOnMove = false;
    let panningCanvas = false;
    let pointerStartX = 0;
    let pointerStartY = 0;
    let lastPointerX = 0;
    let lastPointerY = 0;
    let lastClickNodeId = null;
    let lastClickTimestampMs = 0;
    /** @type {number | null} */
    let activePointerId = null;
    /** @type {Map<number, { x: number, y: number }>} */
    const activeTouchPoints = new Map();
    let previousPinchDistance = 0;
    let isTileVisible = true;
    let disposed = false;
    let animationFrameId = null;
    let lastFrameTimestampMs = 0;
    let needsAutoFit = true;
    /** @type {Array<() => void>} */
    const disposers = [];
    const edgeDrawBuffers = createEdgeDrawBuffers();

    const context2d = resolveCanvasContext(canvasElement);

    const cancelScheduledFrame = () => {
        if (
            animationFrameId !== null &&
            typeof globalObject?.cancelAnimationFrame === "function"
        ) {
            globalObject.cancelAnimationFrame(animationFrameId);
        }
        animationFrameId = null;
        lastFrameTimestampMs = 0;
    };

    const requestFrame = () => {
        if (disposed || !isTileVisible || animationFrameId !== null) {
            return;
        }
        const scheduleRaf =
            typeof globalObject?.requestAnimationFrame === "function"
                ? globalObject.requestAnimationFrame.bind(globalObject)
                : null;
        if (scheduleRaf === null) {
            renderFrame();
            return;
        }
        animationFrameId = scheduleRaf((timestampMs) => {
            animationFrameId = null;
            if (disposed || !isTileVisible) {
                lastFrameTimestampMs = 0;
                return;
            }
            const deltaSeconds =
                lastFrameTimestampMs > 0
                    ? Math.min(0.05, Math.max(0.008, (timestampMs - lastFrameTimestampMs) / 1000))
                    : 1 / 60;
            lastFrameTimestampMs = timestampMs;

            const reducedMotion = isReducedMotionActive(documentObject, globalObject);
            if (reducedMotion && !layout.settled && !layout.paused) {
                if (draggedNodeId === null) {
                    settleLayoutSynchronously(layout, 90, null);
                    if (needsAutoFit) {
                        camera = fitCameraToBounds(layout, viewport);
                        needsAutoFit = false;
                    }
                }
            } else if (!layout.paused && !layout.settled) {
                stepLayoutSimulation(layout, deltaSeconds, draggedNodeId);
            }
            renderFrame();

            if (!layout.paused && !layout.settled && (!reducedMotion || draggedNodeId === null)) {
                requestFrame();
            } else {
                lastFrameTimestampMs = 0;
            }
        });
    };

    const syncCanvasDimensions = () => {
        if (disposed) {
            return;
        }
        const hasMeasure = typeof container.getBoundingClientRect === "function";
        const rect = hasMeasure
            ? container.getBoundingClientRect()
            : { height: 360, width: 640 };
        if (hasMeasure && rect.width <= 0 && rect.height <= 0) {
            // Hidden tile (`display: none`): preserve existing viewport and pending auto-fit.
            return;
        }
        const nextWidth = Math.max(120, Math.round(rect.width || 640));
        const nextHeight = Math.max(120, Math.round(rect.height || 360));
        if (nextWidth === viewport.width && nextHeight === viewport.height) {
            return;
        }
        viewport = { height: nextHeight, width: nextWidth };
        const pixelRatio = Math.max(1, Math.min(2.5, Number(globalObject?.devicePixelRatio) || 1));
        canvasElement.width = Math.round(nextWidth * pixelRatio);
        canvasElement.height = Math.round(nextHeight * pixelRatio);
        if (needsAutoFit && layout.nodes.length > 0) {
            camera = fitCameraToBounds(layout, viewport);
            needsAutoFit = false;
        }
        renderFrame();
    };

    const renderFrame = () => {
        if (disposed || !isTileVisible || context2d === null || currentViewModel === null) {
            return;
        }
        const pixelRatio = Math.max(1, Math.min(2.5, Number(globalObject?.devicePixelRatio) || 1));
        const expectedWidth = Math.round(viewport.width * pixelRatio);
        const expectedHeight = Math.round(viewport.height * pixelRatio);
        if (canvasElement.width !== expectedWidth || canvasElement.height !== expectedHeight) {
            canvasElement.width = expectedWidth;
            canvasElement.height = expectedHeight;
        }

        const palette = getPalette();
        context2d.save();
        context2d.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        context2d.clearRect(0, 0, viewport.width, viewport.height);

        const focusNodeId = hoveredNodeId ?? selectedNodeId;
        const focusNeighbors =
            focusNodeId !== null ? currentViewModel.neighborsById.get(focusNodeId) ?? null : null;

        drawEdges(context2d, {
            buffers: edgeDrawBuffers,
            camera,
            focusNodeId,
            layout,
            palette,
            showArrows,
            viewModel: currentViewModel,
            viewport,
        });

        drawNodesAndLabels(context2d, {
            camera,
            focusNeighbors,
            focusNodeId,
            hoveredNodeId,
            layout,
            palette,
            selectedNodeId,
            showLabels,
            topHubIds: cachedTopHubIds,
            viewModel: currentViewModel,
            viewport,
        });

        context2d.restore();
    };

    const hideTooltip = () => {
        tooltipNodeId = null;
        tooltipElement.hidden = true;
    };

    const updateTooltip = (node, screenX, screenY) => {
        if (!node) {
            hideTooltip();
            return;
        }
        if (tooltipNodeId !== node.id) {
            tooltipNodeId = node.id;
            const titleRow = documentObject.createElement("div");
            titleRow.className = "app-graph-tooltip-title";
            titleRow.textContent = node.displayLabel;

            const metaRow = documentObject.createElement("div");
            metaRow.className = "app-graph-tooltip-meta";
            const statusParts = [
                node.directive,
                `${node.incomingLinkCount} in`,
                `${node.outgoingLinkCount} out`,
            ];
            if (node.isStub) {
                statusParts.push("Stub (0 blocks)");
            }
            if (node.isOrphan) {
                statusParts.push("Orphan (0 links)");
            }
            metaRow.textContent = statusParts.join(" · ");
            tooltipElement.replaceChildren(titleRow, metaRow);
        }
        tooltipElement.hidden = false;

        const preferLeft = screenX > viewport.width - 230 ? screenX - 224 : screenX + 16;
        const preferTop = screenY > viewport.height - 76 ? screenY - 58 : screenY + 16;
        const clampedLeft = Math.max(8, Math.min(viewport.width - 210, preferLeft));
        const clampedTop = Math.max(8, Math.min(viewport.height - 64, preferTop));
        tooltipElement.style.left = `${Math.round(clampedLeft)}px`;
        tooltipElement.style.top = `${Math.round(clampedTop)}px`;
    };

    const toLocalCoords = (clientX, clientY) => {
        const rect =
            typeof canvasElement.getBoundingClientRect === "function"
                ? canvasElement.getBoundingClientRect()
                : { left: 0, top: 0 };
        return {
            x: clientX - rect.left,
            y: clientY - rect.top,
        };
    };

    const clearPointerInteraction = () => {
        draggedNodeId = null;
        panningCanvas = false;
        activePointerId = null;
        draggingMoved = false;
        dragPinnedOnMove = false;
        canvasElement.classList.remove("is-dragging", "is-panning");
    };

    const handlePointerDown = (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) {
            return;
        }
        if (event.button === 2) {
            return;
        }
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        if (event.pointerType === "touch") {
            activeTouchPoints.set(event.pointerId, localPoint);
            if (activeTouchPoints.size === 2) {
                previousPinchDistance = computeTouchPinchDistance(activeTouchPoints);
                clearPointerInteraction();
                hideTooltip();
                return;
            }
        }

        activePointerId = event.pointerId;
        pointerStartX = localPoint.x;
        pointerStartY = localPoint.y;
        lastPointerX = localPoint.x;
        lastPointerY = localPoint.y;
        draggingMoved = false;
        dragPinnedOnMove = Boolean(event.shiftKey);

        const hitNode = hitTestNode(
            layout,
            camera,
            viewport,
            localPoint.x,
            localPoint.y,
            hoveredNodeId ?? selectedNodeId
        );
        if (hitNode !== null) {
            draggedNodeId = hitNode.id;
            panningCanvas = false;
            canvasElement.classList.add("is-dragging");
        } else {
            draggedNodeId = null;
            panningCanvas = true;
            canvasElement.classList.add("is-panning");
        }

        if (typeof canvasElement.setPointerCapture === "function") {
            try {
                canvasElement.setPointerCapture(event.pointerId);
            } catch {
                // Synthetic pointer events in tests may not register capture IDs.
            }
        }
    };

    const handlePointerMove = (event) => {
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        if (event.pointerType === "touch" && activeTouchPoints.has(event.pointerId)) {
            activeTouchPoints.set(event.pointerId, localPoint);
            if (activeTouchPoints.size === 2) {
                const nextDistance = computeTouchPinchDistance(activeTouchPoints);
                const midpoint = computeTouchMidpoint(activeTouchPoints);
                if (previousPinchDistance > 8 && nextDistance > 8) {
                    zoomCameraAtScreenPoint(
                        camera,
                        viewport,
                        midpoint.x,
                        midpoint.y,
                        nextDistance / previousPinchDistance
                    );
                    renderFrame();
                }
                previousPinchDistance = nextDistance;
                return;
            }
        }

        if (draggedNodeId !== null && event.pointerId === activePointerId) {
            const movedDistance = Math.hypot(
                localPoint.x - pointerStartX,
                localPoint.y - pointerStartY
            );
            if (movedDistance >= DRAG_ACTIVATION_DISTANCE_PX) {
                draggingMoved = true;
            }
            if (draggingMoved) {
                const nodeIndex = layout.nodeIndexById.get(draggedNodeId);
                if (nodeIndex !== undefined) {
                    const worldPoint = screenToWorld(camera, viewport, localPoint.x, localPoint.y);
                    const layoutNode = layout.nodes[nodeIndex];
                    layoutNode.x = worldPoint.x;
                    layoutNode.y = worldPoint.y;
                    layoutNode.velocityX = 0;
                    layoutNode.velocityY = 0;
                    if (dragPinnedOnMove && !layoutNode.pinned) {
                        layoutNode.pinned = true;
                        onNodePinnedChanged?.(layoutNode.id, true);
                    }
                    hideTooltip();
                    if (!layout.paused && !isReducedMotionActive(documentObject, globalObject)) {
                        reheatLayout(layout, 0.25);
                        requestFrame();
                    } else {
                        renderFrame();
                    }
                }
            }
            lastPointerX = localPoint.x;
            lastPointerY = localPoint.y;
            return;
        }

        if (panningCanvas && event.pointerId === activePointerId) {
            const deltaX = localPoint.x - lastPointerX;
            const deltaY = localPoint.y - lastPointerY;
            if (
                Math.hypot(localPoint.x - pointerStartX, localPoint.y - pointerStartY) >=
                DRAG_ACTIVATION_DISTANCE_PX
            ) {
                draggingMoved = true;
            }
            camera.x -= deltaX / Math.max(MIN_CAMERA_ZOOM, camera.zoom);
            camera.y -= deltaY / Math.max(MIN_CAMERA_ZOOM, camera.zoom);
            lastPointerX = localPoint.x;
            lastPointerY = localPoint.y;
            hideTooltip();
            renderFrame();
            return;
        }

        const hitNode = hitTestNode(
            layout,
            camera,
            viewport,
            localPoint.x,
            localPoint.y,
            hoveredNodeId ?? selectedNodeId
        );
        const nextHoveredId = hitNode ? hitNode.id : null;
        if (nextHoveredId !== hoveredNodeId) {
            hoveredNodeId = nextHoveredId;
            canvasElement.classList.toggle("is-hovering-node", nextHoveredId !== null);
            renderFrame();
        }
        const hoveredViewNode =
            nextHoveredId !== null && currentViewModel
                ? currentViewModel.nodeById.get(nextHoveredId) ?? null
                : null;
        updateTooltip(hoveredViewNode, localPoint.x, localPoint.y);
    };

    const handlePointerUp = (event) => {
        activeTouchPoints.delete(event.pointerId);
        if (activeTouchPoints.size < 2) {
            previousPinchDistance = 0;
        }
        if (event.pointerId !== activePointerId) {
            return;
        }

        const isCancel = event.type === "pointercancel";
        const releasedNodeId = draggedNodeId;
        const wasDragging = draggingMoved;
        const wasPanning = panningCanvas;

        clearPointerInteraction();

        if (isCancel) {
            return;
        }

        if (wasDragging && releasedNodeId !== null && !layout.paused) {
            if (isReducedMotionActive(documentObject, globalObject)) {
                reheatLayout(layout, 0.18);
                settleLayoutSynchronously(layout, 30, null);
                renderFrame();
            } else {
                requestFrame();
            }
            return;
        }

        if (!wasDragging) {
            if (releasedNodeId !== null && currentViewModel) {
                const clickedNode = currentViewModel.nodeById.get(releasedNodeId) ?? null;
                if (clickedNode) {
                    if (event.ctrlKey || event.metaKey) {
                        onOpenNode(clickedNode, { newWindow: true });
                        return;
                    }
                    const nowMs = Date.now();
                    if (
                        lastClickNodeId === clickedNode.id &&
                        nowMs - lastClickTimestampMs <= DOUBLE_CLICK_THRESHOLD_MS
                    ) {
                        lastClickNodeId = null;
                        lastClickTimestampMs = 0;
                        onOpenNode(clickedNode, { newWindow: false });
                        return;
                    }
                    lastClickNodeId = clickedNode.id;
                    lastClickTimestampMs = nowMs;
                    selectedNodeId = clickedNode.id;
                    onSelectNode(clickedNode.id);
                    renderFrame();
                    return;
                }
            } else if (wasPanning) {
                lastClickNodeId = null;
                selectedNodeId = null;
                onSelectNode(null);
                renderFrame();
            }
        }
    };

    const handlePointerLeave = () => {
        if (hoveredNodeId !== null) {
            hoveredNodeId = null;
            canvasElement.classList.remove("is-hovering-node");
            renderFrame();
        }
        hideTooltip();
    };

    const handleWheel = (event) => {
        if (!Number.isFinite(event.deltaY) || event.deltaY === 0) {
            return;
        }
        event.preventDefault();
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        const modeScale =
            event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 320 : 1;
        const normalizedDelta = Math.max(-180, Math.min(180, event.deltaY * modeScale));
        const factor = Math.pow(WHEEL_ZOOM_STEP, -normalizedDelta / 100);
        zoomCameraAtScreenPoint(camera, viewport, localPoint.x, localPoint.y, factor);
        renderFrame();
    };

    const handleContextMenu = (event) => {
        if (!currentViewModel) {
            return;
        }
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        const hitNode = hitTestNode(
            layout,
            camera,
            viewport,
            localPoint.x,
            localPoint.y,
            hoveredNodeId ?? selectedNodeId
        );
        if (!hitNode) {
            return;
        }
        const viewNode = currentViewModel.nodeById.get(hitNode.id);
        if (!viewNode) {
            return;
        }
        event.preventDefault();
        selectedNodeId = viewNode.id;
        onSelectNode(viewNode.id);
        renderFrame();
        onNodeContextMenu(viewNode, event.clientX, event.clientY, event);
    };

    const handleKeyDown = (event) => {
        if (!currentViewModel) {
            return;
        }
        if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            zoomBy(ZOOM_BUTTON_FACTOR);
            return;
        }
        if (event.key === "-") {
            event.preventDefault();
            zoomBy(1 / ZOOM_BUTTON_FACTOR);
            return;
        }
        if (event.key === "0") {
            event.preventDefault();
            fitView();
            return;
        }
        if (event.key === " ") {
            event.preventDefault();
            setPaused(!layout.paused);
            return;
        }
        if (event.key === "Escape") {
            if (selectedNodeId !== null) {
                event.preventDefault();
                selectedNodeId = null;
                onSelectNode(null);
                renderFrame();
            }
            return;
        }
        if (event.key === "Enter" && selectedNodeId !== null) {
            const selectedNode = currentViewModel.nodeById.get(selectedNodeId);
            if (selectedNode) {
                event.preventDefault();
                onOpenNode(selectedNode, { newWindow: Boolean(event.shiftKey) });
            }
            return;
        }
        if (
            event.key === "ArrowRight" ||
            event.key === "ArrowDown" ||
            event.key === "ArrowLeft" ||
            event.key === "ArrowUp"
        ) {
            if (currentViewModel.nodes.length === 0) {
                return;
            }
            event.preventDefault();
            const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
            const currentIndex =
                selectedNodeId !== null
                    ? currentViewModel.nodes.findIndex((node) => node.id === selectedNodeId)
                    : -1;
            const total = currentViewModel.nodes.length;
            const nextIndex =
                currentIndex < 0
                    ? 0
                    : (currentIndex + (forward ? 1 : -1) + total) % total;
            const nextNode = currentViewModel.nodes[nextIndex];
            selectedNodeId = nextNode.id;
            onSelectNode(nextNode.id);
            centerOnNode(nextNode.id);
        }
    };

    const fitView = () => {
        camera = fitCameraToBounds(layout, viewport);
        needsAutoFit = false;
        renderFrame();
    };

    const zoomBy = (factor) => {
        zoomCameraAtScreenPoint(
            camera,
            viewport,
            viewport.width * 0.5,
            viewport.height * 0.5,
            factor
        );
        renderFrame();
    };

    const centerOnNode = (nodeId) => {
        const nodeIndex = layout.nodeIndexById.get(nodeId);
        if (nodeIndex === undefined) {
            return;
        }
        const layoutNode = layout.nodes[nodeIndex];
        camera.x = layoutNode.x;
        camera.y = layoutNode.y;
        camera.zoom = Math.max(camera.zoom, 1.05);
        renderFrame();
    };

    const setPaused = (paused) => {
        layout.paused = Boolean(paused);
        onPhysicsStateChanged?.(layout.paused);
        if (layout.paused) {
            cancelScheduledFrame();
        } else if (!layout.settled) {
            requestFrame();
        }
    };

    const setVisible = (visible) => {
        const nextVisible = Boolean(visible);
        if (nextVisible === isTileVisible) {
            return;
        }
        isTileVisible = nextVisible;
        if (!isTileVisible) {
            cancelScheduledFrame();
            hideTooltip();
            return;
        }
        syncCanvasDimensions();
        renderFrame();
        if (!layout.paused && !layout.settled) {
            requestFrame();
        }
    };

    const toggleNodePin = (nodeId) => {
        const nodeIndex = layout.nodeIndexById.get(nodeId);
        if (nodeIndex === undefined) {
            return false;
        }
        layout.nodes[nodeIndex].pinned = !layout.nodes[nodeIndex].pinned;
        if (!layout.nodes[nodeIndex].pinned && !layout.paused) {
            reheatLayout(layout, 0.3);
            requestFrame();
        } else {
            renderFrame();
        }
        return layout.nodes[nodeIndex].pinned;
    };

    const isNodePinned = (nodeId) => {
        const nodeIndex = layout.nodeIndexById.get(nodeId);
        return nodeIndex !== undefined ? layout.nodes[nodeIndex].pinned : false;
    };

    registerListener(disposers, canvasElement, "pointerdown", handlePointerDown);
    registerListener(disposers, canvasElement, "pointermove", handlePointerMove);
    registerListener(disposers, canvasElement, "pointerup", handlePointerUp);
    registerListener(disposers, canvasElement, "pointercancel", handlePointerUp);
    registerListener(disposers, canvasElement, "lostpointercapture", clearPointerInteraction);
    registerListener(disposers, canvasElement, "pointerleave", handlePointerLeave);
    registerListener(disposers, canvasElement, "wheel", handleWheel, { passive: false });
    registerListener(disposers, canvasElement, "contextmenu", handleContextMenu);
    registerListener(disposers, container, "keydown", handleKeyDown);

    if (typeof globalObject?.ResizeObserver === "function") {
        const resizeObserver = new globalObject.ResizeObserver(() => {
            syncCanvasDimensions();
        });
        resizeObserver.observe(container);
        disposers.push(() => resizeObserver.disconnect());
    }

    syncCanvasDimensions();

    return {
        centerOnNode,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            cancelScheduledFrame();
            for (const runDisposer of disposers) {
                runDisposer();
            }
            disposers.length = 0;
            activeTouchPoints.clear();
            clearEdgeDrawBuffers(edgeDrawBuffers);
            trimLayoutScratchBuffers(layout);
            canvasElement.remove();
            tooltipElement.remove();
            shapeKeyElement.remove();
        },
        fitView,
        getCamera: () => ({ ...camera }),
        getLayoutState: () => layout,
        isNodePinned,
        isPaused: () => layout.paused,
        redraw() {
            renderFrame();
        },
        setPaused,
        setSelectedNodeId(nextSelectedId) {
            selectedNodeId = nextSelectedId;
            renderFrame();
        },
        setVisible,
        toggleNodePin,
        trimMemory() {
            clearEdgeDrawBuffers(edgeDrawBuffers);
            trimLayoutScratchBuffers(layout);
        },
        update(nextViewModel, updateOptions) {
            currentViewModel = nextViewModel;
            cachedTopHubIds = new Set(nextViewModel.topHubs.map((hub) => hub.id));
            showArrows = Boolean(updateOptions.showArrows);
            showLabels = Boolean(updateOptions.showLabels);
            selectedNodeId = updateOptions.selectedNodeId ?? null;
            if (hoveredNodeId !== null && !nextViewModel.nodeById.has(hoveredNodeId)) {
                hoveredNodeId = null;
                hideTooltip();
            }

            const { topologyChanged } = syncLayoutWithViewModel(
                layout,
                nextViewModel.nodes,
                nextViewModel.edges,
                updateOptions.mode,
                { preservePositions: updateOptions.preservePositions }
            );

            const preservePaused =
                updateOptions.preservePositions !== false && layout.paused;

            if (updateOptions.autoFit || (!updateOptions.preservePositions && topologyChanged)) {
                needsAutoFit = true;
            }

            if (preservePaused) {
                if (needsAutoFit && layout.nodes.length > 0) {
                    camera = fitCameraToBounds(layout, viewport);
                    needsAutoFit = false;
                }
                renderFrame();
                return;
            }

            if (isReducedMotionActive(documentObject, globalObject) || context2d === null) {
                settleLayoutSynchronously(layout, 90, draggedNodeId);
                if (needsAutoFit) {
                    camera = fitCameraToBounds(layout, viewport);
                    needsAutoFit = false;
                }
                renderFrame();
                return;
            }

            if (needsAutoFit && layout.nodes.length > 0) {
                const warmupTicks = layout.nodes.length > 400 ? 45 : 65;
                settleLayoutSynchronously(layout, warmupTicks, draggedNodeId);
                camera = fitCameraToBounds(layout, viewport);
                needsAutoFit = false;
                reheatLayout(layout, 0.32);
            }
            renderFrame();
            if (!layout.paused && !layout.settled) {
                requestFrame();
            }
        },
        zoomIn() {
            zoomBy(ZOOM_BUTTON_FACTOR);
        },
        zoomOut() {
            zoomBy(1 / ZOOM_BUTTON_FACTOR);
        },
    };
}

/**
 * Selects a non-overlapping subset of label candidates in strict priority order using a
 * lightweight screen-space cell occupancy grid so labels never pile on top of each other.
 * @param {ReadonlyArray<LabelCandidate>} candidates Candidate labels.
 * @param {GraphViewport} viewport Viewport dimensions.
 * @returns {Array<LabelCandidate>}
 */
export function selectVisibleLabels(candidates, viewport) {
    if (candidates.length === 0 || viewport.width <= 0 || viewport.height <= 0) {
        return [];
    }

    const sorted = [...candidates].sort((left, right) => {
        if (right.priority !== left.priority) {
            return right.priority - left.priority;
        }
        return left.id.localeCompare(right.id);
    });

    /** @type {Map<number, Array<{ bottom: number, left: number, right: number, top: number }>>} */
    const buckets = new Map();
    /** @type {Array<LabelCandidate>} */
    const accepted = [];

    for (const candidate of sorted) {
        const halfWidth = candidate.width * 0.5 + LABEL_PAD_X_PX;
        const labelTop = candidate.screenY + candidate.radiusPx + 4;
        const box = {
            bottom: labelTop + candidate.height + LABEL_PAD_Y_PX,
            left: candidate.screenX - halfWidth,
            right: candidate.screenX + halfWidth,
            top: labelTop - LABEL_PAD_Y_PX,
        };

        if (
            box.right < 0 ||
            box.left > viewport.width ||
            box.bottom < 0 ||
            box.top > viewport.height
        ) {
            continue;
        }

        const minCellX = Math.floor(box.left / LABEL_BUCKET_SIZE_PX);
        const maxCellX = Math.floor(box.right / LABEL_BUCKET_SIZE_PX);
        const minCellY = Math.floor(box.top / LABEL_BUCKET_SIZE_PX);
        const maxCellY = Math.floor(box.bottom / LABEL_BUCKET_SIZE_PX);

        let collides = false;
        for (let cellY = minCellY; cellY <= maxCellY && !collides; cellY += 1) {
            for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
                const cellKey = ((cellX & 0xffff) << 16) | (cellY & 0xffff);
                const entries = buckets.get(cellKey);
                if (!entries) {
                    continue;
                }
                for (const existing of entries) {
                    if (
                        box.left < existing.right &&
                        box.right > existing.left &&
                        box.top < existing.bottom &&
                        box.bottom > existing.top
                    ) {
                        collides = true;
                        break;
                    }
                }
                if (collides) {
                    break;
                }
            }
        }

        if (collides) {
            continue;
        }

        accepted.push(candidate);
        for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
            for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
                const cellKey = ((cellX & 0xffff) << 16) | (cellY & 0xffff);
                let entries = buckets.get(cellKey);
                if (!entries) {
                    entries = [];
                    buckets.set(cellKey, entries);
                }
                entries.push(box);
            }
        }
    }

    return accepted;
}

/**
 * Appends a directional arrowhead subpath cleanly outside the target node's screen radius.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {number} sourceX Source screen X.
 * @param {number} sourceY Source screen Y.
 * @param {number} targetX Target screen X.
 * @param {number} targetY Target screen Y.
 * @param {number} targetRadiusPx Target screen radius.
 * @param {number} arrowLength Arrowhead length in pixels.
 */
function appendArrowheadSubpath(
    context2d,
    sourceX,
    sourceY,
    targetX,
    targetY,
    targetRadiusPx,
    arrowLength
) {
    const angle = Math.atan2(targetY - sourceY, targetX - sourceX);
    const tipX = targetX - Math.cos(angle) * (targetRadiusPx + 2.5);
    const tipY = targetY - Math.sin(angle) * (targetRadiusPx + 2.5);
    const arrowSpread = 0.42;

    context2d.moveTo(tipX, tipY);
    context2d.lineTo(
        tipX - Math.cos(angle - arrowSpread) * arrowLength,
        tipY - Math.sin(angle - arrowSpread) * arrowLength
    );
    context2d.lineTo(
        tipX - Math.cos(angle + arrowSpread) * arrowLength,
        tipY - Math.sin(angle + arrowSpread) * arrowLength
    );
    context2d.closePath();
}

/**
 * Builds the subtle bottom-left visual key explaining node shapes (normal, stub, orphan).
 * @param {Document} documentObject DOM factory.
 * @returns {HTMLDivElement}
 */
function buildVisualShapeKey(documentObject) {
    const keyRoot = documentObject.createElement("div");
    keyRoot.className = "app-graph-shape-key";
    keyRoot.setAttribute("aria-hidden", "true");

    const entries = [
        ["solid-circle", "Document"],
        ["dashed-circle", "Stub (0 blocks)"],
        ["diamond", "Orphan (0 links)"],
    ];
    for (const [shapeClass, label] of entries) {
        const item = documentObject.createElement("span");
        item.className = "app-graph-shape-key-item";

        const marker = documentObject.createElement("span");
        marker.className = `app-graph-shape-marker is-${shapeClass}`;

        const text = documentObject.createElement("span");
        text.textContent = label;

        item.append(marker, text);
        keyRoot.appendChild(item);
    }
    return keyRoot;
}

/**
 * Clears reusable flat edge drawing buffers to release retained capacity.
 * @param {ReturnType<typeof createEdgeDrawBuffers>} buffers Edge buffers.
 */
function clearEdgeDrawBuffers(buffers) {
    buffers.dimmedSolid.length = 0;
    buffers.dimmedDashed.length = 0;
    buffers.normalSolid.length = 0;
    buffers.normalDashed.length = 0;
    buffers.incidentSolid.length = 0;
    buffers.incidentDashed.length = 0;
    buffers.normalArrows.length = 0;
    buffers.incidentArrows.length = 0;
}

/**
 * Computes zoom-adaptive hairline edge stroke width in screen pixels.
 * @param {number} zoom Camera zoom.
 * @returns {number}
 */
function computeEdgeLineWidth(zoom) {
    if (zoom <= 0.45) {
        return 0.65;
    }
    if (zoom >= 1.6) {
        return 1.05;
    }
    return 0.65 + ((zoom - 0.45) / 1.15) * 0.4;
}

/**
 * Computes smooth zoom-based opacity for regular or top-hub labels.
 * @param {number} zoom Active camera zoom.
 * @param {boolean} isTopHub Whether this node is in the top hub set.
 * @returns {number} Opacity in `[0, 1]` (`0` suppresses label).
 */
function computeLabelZoomAlpha(zoom, isTopHub) {
    if (isTopHub && zoom >= LABEL_HUB_ZOOM_START) {
        return Math.min(0.88, (zoom - LABEL_HUB_ZOOM_START) / 0.42);
    }
    if (zoom < LABEL_ZOOM_START) {
        return 0;
    }
    return Math.min(0.92, (zoom - LABEL_ZOOM_START) / (LABEL_ZOOM_FULL - LABEL_ZOOM_START));
}

/**
 * Computes midpoint between two active touch points for pinch-zoom anchoring.
 * @param {Map<number, { x: number, y: number }>} points Touch point map.
 * @returns {{ x: number, y: number }}
 */
function computeTouchMidpoint(points) {
    const values = [...points.values()];
    return {
        x: (values[0].x + values[1].x) * 0.5,
        y: (values[0].y + values[1].y) * 0.5,
    };
}

/**
 * Computes Euclidean pixel distance between two active touch points.
 * @param {Map<number, { x: number, y: number }>} points Touch point map.
 * @returns {number}
 */
function computeTouchPinchDistance(points) {
    const values = [...points.values()];
    return Math.hypot(values[1].x - values[0].x, values[1].y - values[0].y);
}

/**
 * Allocates a reusable bucket container for batched edge and arrowhead drawing.
 */
function createEdgeDrawBuffers() {
    return {
        /** @type {Array<number>} */
        dimmedDashed: [],
        /** @type {Array<number>} */
        dimmedSolid: [],
        /** @type {Array<number>} */
        incidentArrows: [],
        /** @type {Array<number>} */
        incidentDashed: [],
        /** @type {Array<number>} */
        incidentSolid: [],
        /** @type {Array<number>} */
        normalArrows: [],
        /** @type {Array<number>} */
        normalDashed: [],
        /** @type {Array<number>} */
        normalSolid: [],
    };
}

/**
 * Draws a diamond (45-degree rotated square) path centered at `(centerX, centerY)`.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {number} centerX Screen X.
 * @param {number} centerY Screen Y.
 * @param {number} halfSpan Half diagonal span in screen pixels.
 */
function drawDiamondPath(context2d, centerX, centerY, halfSpan) {
    context2d.beginPath();
    context2d.moveTo(centerX, centerY - halfSpan);
    context2d.lineTo(centerX + halfSpan, centerY);
    context2d.lineTo(centerX, centerY + halfSpan);
    context2d.lineTo(centerX - halfSpan, centerY);
    context2d.closePath();
}

/**
 * Draws a batched array of flat `[sx, sy, tx, ty, ...]` edge segments in one stroke call.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {Array<number>} coords Flat segment coordinates.
 * @param {string} strokeStyle Resolved stroke color.
 * @param {number} lineWidth Stroke width in CSS pixels.
 * @param {Array<number>} dashPattern Line dash segments (`[]` for solid).
 */
function drawEdgeBatch(context2d, coords, strokeStyle, lineWidth, dashPattern) {
    if (coords.length === 0) {
        return;
    }
    context2d.beginPath();
    context2d.setLineDash(dashPattern);
    context2d.strokeStyle = strokeStyle;
    context2d.lineWidth = lineWidth;
    for (let index = 0; index < coords.length; index += 4) {
        context2d.moveTo(coords[index], coords[index + 1]);
        context2d.lineTo(coords[index + 2], coords[index + 3]);
    }
    context2d.stroke();
}

/**
 * Draws all visible on-screen graph edges in frustum-culled batched style passes with crisp
 * hairlines, solid (`inline`) vs dashed (`field_ref`) encoding, and optional directional arrows.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {{
 *   buffers: ReturnType<typeof createEdgeDrawBuffers>,
 *   camera: GraphCamera,
 *   focusNodeId: string | null,
 *   layout: GraphLayoutState,
 *   palette: Readonly<GraphThemePalette>,
 *   showArrows: boolean,
 *   viewModel: GraphViewModel,
 *   viewport: GraphViewport,
 * }} params Draw parameters.
 */
function drawEdges(context2d, params) {
    const { buffers, camera, focusNodeId, layout, palette, showArrows, viewModel, viewport } =
        params;
    const width = viewport.width;
    const height = viewport.height;
    const halfWidth = width * 0.5;
    const halfHeight = height * 0.5;
    const zoom = camera.zoom;
    const camX = camera.x;
    const camY = camera.y;
    const cullMargin = 24;

    clearEdgeDrawBuffers(buffers);
    const {
        dimmedDashed,
        dimmedSolid,
        incidentArrows,
        incidentDashed,
        incidentSolid,
        normalArrows,
        normalDashed,
        normalSolid,
    } = buffers;

    for (const edge of viewModel.edges) {
        const sourceIndex = layout.nodeIndexById.get(edge.sourceId);
        const targetIndex = layout.nodeIndexById.get(edge.targetId);
        if (sourceIndex === undefined || targetIndex === undefined) {
            continue;
        }
        const sourceLayout = layout.nodes[sourceIndex];
        const targetLayout = layout.nodes[targetIndex];
        const sourceX = (sourceLayout.x - camX) * zoom + halfWidth;
        const sourceY = (sourceLayout.y - camY) * zoom + halfHeight;
        const targetX = (targetLayout.x - camX) * zoom + halfWidth;
        const targetY = (targetLayout.y - camY) * zoom + halfHeight;

        if (
            Math.max(sourceX, targetX) < -cullMargin ||
            Math.min(sourceX, targetX) > width + cullMargin ||
            Math.max(sourceY, targetY) < -cullMargin ||
            Math.min(sourceY, targetY) > height + cullMargin
        ) {
            continue;
        }

        const isIncident =
            focusNodeId !== null &&
            (edge.sourceId === focusNodeId || edge.targetId === focusNodeId);
        const isDimmed = focusNodeId !== null && !isIncident;
        const fieldRefOnly = !edge.hasInline && edge.hasFieldRef;

        if (isDimmed) {
            const bucket = fieldRefOnly ? dimmedDashed : dimmedSolid;
            bucket.push(sourceX, sourceY, targetX, targetY);
        } else if (isIncident) {
            const bucket = fieldRefOnly ? incidentDashed : incidentSolid;
            bucket.push(sourceX, sourceY, targetX, targetY);
            if (showArrows) {
                const targetRadiusPx = computeNodeScreenRadius(targetLayout.radius, zoom);
                if (Math.hypot(targetX - sourceX, targetY - sourceY) > targetRadiusPx + 9) {
                    incidentArrows.push(sourceX, sourceY, targetX, targetY, targetRadiusPx);
                }
            }
        } else {
            const bucket = fieldRefOnly ? normalDashed : normalSolid;
            bucket.push(sourceX, sourceY, targetX, targetY);
            if (showArrows) {
                const targetRadiusPx = computeNodeScreenRadius(targetLayout.radius, zoom);
                if (Math.hypot(targetX - sourceX, targetY - sourceY) > targetRadiusPx + 9) {
                    normalArrows.push(sourceX, sourceY, targetX, targetY, targetRadiusPx);
                }
            }
        }
    }

    const baseWidth = computeEdgeLineWidth(zoom);
    const arrowLength = Math.max(4.5, Math.min(7.5, 4.5 + zoom * 1.4));

    context2d.save();
    drawEdgeBatch(context2d, dimmedSolid, palette.edgeDimmedColor, baseWidth, []);
    drawEdgeBatch(context2d, dimmedDashed, palette.edgeDimmedColor, baseWidth, [5, 4]);
    drawEdgeBatch(context2d, normalSolid, palette.edgeNormalColor, baseWidth, []);
    drawEdgeBatch(context2d, normalDashed, palette.edgeNormalColor, baseWidth, [5, 4]);
    drawEdgeBatch(context2d, incidentSolid, palette.edgeIncidentColor, baseWidth + 0.55, []);
    drawEdgeBatch(context2d, incidentDashed, palette.edgeIncidentColor, baseWidth + 0.55, [5, 4]);

    if (normalArrows.length > 0) {
        context2d.beginPath();
        context2d.setLineDash([]);
        context2d.fillStyle = palette.edgeNormalColor;
        for (let index = 0; index < normalArrows.length; index += 5) {
            appendArrowheadSubpath(
                context2d,
                normalArrows[index],
                normalArrows[index + 1],
                normalArrows[index + 2],
                normalArrows[index + 3],
                normalArrows[index + 4],
                arrowLength
            );
        }
        context2d.fill();
    }

    if (incidentArrows.length > 0) {
        context2d.beginPath();
        context2d.setLineDash([]);
        context2d.fillStyle = palette.edgeIncidentColor;
        for (let index = 0; index < incidentArrows.length; index += 5) {
            appendArrowheadSubpath(
                context2d,
                incidentArrows[index],
                incidentArrows[index + 1],
                incidentArrows[index + 2],
                incidentArrows[index + 3],
                incidentArrows[index + 4],
                arrowLength + 1
            );
        }
        context2d.fill();
    }

    context2d.restore();
}

/**
 * Draws all visible graph nodes in strict Z-order (dimmed -> normal -> neighbors -> focused)
 * followed by smooth zoom-faded, priority-sorted, AABB-decluttered labels.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {{
 *   camera: GraphCamera,
 *   focusNeighbors: Set<string> | null,
 *   focusNodeId: string | null,
 *   hoveredNodeId: string | null,
 *   layout: GraphLayoutState,
 *   palette: Readonly<GraphThemePalette>,
 *   selectedNodeId: string | null,
 *   showLabels: boolean,
 *   topHubIds: ReadonlySet<string>,
 *   viewModel: GraphViewModel,
 *   viewport: GraphViewport,
 * }} params Draw parameters.
 */
function drawNodesAndLabels(context2d, params) {
    const {
        camera,
        focusNeighbors,
        focusNodeId,
        hoveredNodeId,
        layout,
        palette,
        selectedNodeId,
        showLabels,
        topHubIds,
        viewModel,
        viewport,
    } = params;

    /** @type {Array<ProjectedNode>} */
    const dimmedNodes = [];
    /** @type {Array<ProjectedNode>} */
    const normalNodes = [];
    /** @type {Array<ProjectedNode>} */
    const neighborNodes = [];
    /** @type {Array<ProjectedNode>} */
    const focusedNodes = [];
    /** @type {Array<LabelCandidate>} */
    const labelCandidates = [];

    const maxLabelChars = camera.zoom >= 1.5 ? LABEL_MAX_CHARS_ZOOMED : LABEL_MAX_CHARS_COMPACT;
    const halfWidth = viewport.width * 0.5;
    const halfHeight = viewport.height * 0.5;
    const zoom = camera.zoom;
    const camX = camera.x;
    const camY = camera.y;

    for (const layoutNode of layout.nodes) {
        const viewNode = viewModel.nodeById.get(layoutNode.id);
        if (!viewNode) {
            continue;
        }
        const screenX = (layoutNode.x - camX) * zoom + halfWidth;
        const screenY = (layoutNode.y - camY) * zoom + halfHeight;
        const radiusPx = computeNodeScreenRadius(layoutNode.radius, zoom);

        if (
            screenX + radiusPx + 48 < 0 ||
            screenX - radiusPx - 48 > viewport.width ||
            screenY + radiusPx + 48 < 0 ||
            screenY - radiusPx - 48 > viewport.height
        ) {
            continue;
        }

        const isFocused = layoutNode.id === focusNodeId;
        const isSelected = layoutNode.id === selectedNodeId;
        const isHovered = layoutNode.id === hoveredNodeId;
        const isNeighbor = focusNeighbors !== null && focusNeighbors.has(layoutNode.id);
        const isDimmed = focusNodeId !== null && !isFocused && !isNeighbor;

        /** @type {ProjectedNode} */
        const projected = {
            isDimmed,
            isFocused,
            isHovered,
            isNeighbor,
            isSelected,
            layoutNode,
            radiusPx,
            screenX,
            screenY,
            viewNode,
        };

        if (isHovered || isSelected || viewNode.isCenter) {
            focusedNodes.push(projected);
        } else if (isNeighbor) {
            neighborNodes.push(projected);
        } else if (isDimmed) {
            dimmedNodes.push(projected);
        } else {
            normalNodes.push(projected);
        }

        if (!showLabels || isDimmed) {
            continue;
        }

        const isEmphasis = isHovered || isSelected || viewNode.isCenter;
        let labelAlpha = 0;
        let priority = viewNode.degree;

        if (isEmphasis) {
            labelAlpha = 1;
            priority = isHovered ? 1200 : isSelected ? 1100 : 1050;
        } else if (isNeighbor) {
            labelAlpha = 0.94;
            priority = 500 + viewNode.degree;
        } else {
            const isTopHub = topHubIds.has(viewNode.id);
            labelAlpha = computeLabelZoomAlpha(zoom, isTopHub);
            if (isTopHub) {
                priority = 200 + viewNode.degree;
            }
        }

        if (labelAlpha > 0.04) {
            const label = truncateLabel(viewNode.displayLabel, maxLabelChars);
            const approxWidth = Math.max(28, label.length * (isEmphasis ? 7.4 : 6.7));
            labelCandidates.push({
                alpha: labelAlpha,
                emphasis: isEmphasis,
                height: isEmphasis ? 16 : 15,
                id: viewNode.id,
                label,
                priority,
                radiusPx,
                screenX,
                screenY,
                width: approxWidth,
            });
        }
    }

    context2d.save();
    for (const node of dimmedNodes) {
        drawProjectedNode(context2d, node, palette);
    }
    for (const node of normalNodes) {
        drawProjectedNode(context2d, node, palette);
    }
    for (const node of neighborNodes) {
        drawProjectedNode(context2d, node, palette);
    }
    for (const node of focusedNodes) {
        drawProjectedNode(context2d, node, palette);
    }
    context2d.restore();

    if (labelCandidates.length === 0) {
        return;
    }

    const normalFont = `500 11.5px ${palette.fontSans}`;
    const emphasisFont = `600 12px ${palette.fontSans}`;
    if (
        labelCandidates.length <= LABEL_EXACT_MEASURE_LIMIT &&
        typeof context2d.measureText === "function"
    ) {
        let activeFont = "";
        for (const candidate of labelCandidates) {
            const nextFont = candidate.emphasis ? emphasisFont : normalFont;
            if (nextFont !== activeFont) {
                context2d.font = nextFont;
                activeFont = nextFont;
            }
            const measured = context2d.measureText(candidate.label).width;
            if (Number.isFinite(measured) && measured > 0) {
                candidate.width = candidate.emphasis ? measured + 10 : measured;
            }
        }
    }

    const visibleLabels = selectVisibleLabels(labelCandidates, viewport);
    if (visibleLabels.length === 0) {
        return;
    }

    context2d.save();
    context2d.textAlign = "center";
    context2d.textBaseline = "top";

    for (let index = visibleLabels.length - 1; index >= 0; index -= 1) {
        const item = visibleLabels[index];
        context2d.font = item.emphasis ? emphasisFont : normalFont;
        const labelY = item.screenY + item.radiusPx + 5;
        context2d.globalAlpha = item.alpha;
        if (item.emphasis) {
            const pillWidth = Math.max(item.width, context2d.measureText(item.label).width + 10);
            const pillHeight = 17;
            context2d.fillStyle = palette.labelPillBg;
            context2d.fillRect(
                item.screenX - pillWidth * 0.5,
                labelY - 2,
                pillWidth,
                pillHeight
            );
            context2d.fillStyle = palette.text;
        } else {
            context2d.fillStyle = palette.labelColor;
        }
        context2d.fillText(item.label, item.screenX, labelY);
    }
    context2d.restore();
}

/**
 * Draws a single projected node respecting stub, orphan, center, pinned, and focus styling.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {ProjectedNode} projected Projected node record.
 * @param {Readonly<GraphThemePalette>} palette Active theme palette.
 */
function drawProjectedNode(context2d, projected, palette) {
    const {
        isDimmed,
        isFocused,
        isHovered,
        isNeighbor,
        isSelected,
        layoutNode,
        radiusPx,
        screenX,
        screenY,
        viewNode,
    } = projected;

    const slotColor = palette.slots[viewNode.colorSlot] ?? palette.nodeFill;
    const isNeutralSlot = viewNode.colorSlot === "neutral";
    const fillTone =
        (isHovered || isSelected) && isNeutralSlot
            ? palette.accent
            : slotColor;

    let nodeAlpha = 1;
    if (isDimmed) {
        nodeAlpha = 0.16;
    } else if (viewNode.isOrphan && !isFocused && !isNeighbor) {
        nodeAlpha = 0.78;
    }
    context2d.globalAlpha = nodeAlpha;

    if (viewNode.isCenter) {
        context2d.setLineDash([]);
        context2d.beginPath();
        context2d.arc(screenX, screenY, radiusPx + 4.5, 0, Math.PI * 2);
        context2d.strokeStyle = palette.accent;
        context2d.lineWidth = 1.8;
        context2d.stroke();
    }

    if (viewNode.isOrphan) {
        drawDiamondPath(context2d, screenX, screenY, radiusPx * 1.14);
    } else {
        context2d.beginPath();
        context2d.arc(screenX, screenY, radiusPx, 0, Math.PI * 2);
    }

    if (viewNode.isStub) {
        context2d.fillStyle = palette.nodeStubFill;
        context2d.fill();
        context2d.setLineDash([4, 3]);
        context2d.strokeStyle = isNeutralSlot && !isHovered && !isSelected
            ? palette.nodeStubStroke
            : fillTone;
        context2d.lineWidth = radiusPx >= 5 ? 1.5 : 1.15;
        context2d.stroke();
    } else {
        context2d.setLineDash([]);
        context2d.fillStyle = fillTone;
        context2d.fill();
    }

    if (isSelected || isHovered) {
        context2d.setLineDash([]);
        context2d.beginPath();
        context2d.arc(screenX, screenY, radiusPx + 2.8, 0, Math.PI * 2);
        context2d.strokeStyle = isSelected ? palette.text : palette.accent;
        context2d.lineWidth = isSelected ? 1.8 : 1.4;
        context2d.stroke();
    }

    if (layoutNode.pinned) {
        context2d.setLineDash([]);
        context2d.beginPath();
        context2d.arc(
            screenX + radiusPx * 0.72,
            screenY - radiusPx * 0.72,
            2.2,
            0,
            Math.PI * 2
        );
        context2d.fillStyle = palette.text;
        context2d.fill();
    }
}

/**
 * Attaches an event listener and records its disposer.
 * @param {Array<() => void>} disposers Disposer array.
 * @param {EventTarget} target Event target.
 * @param {string} eventType Event type name.
 * @param {(event: any) => void} listener Event callback.
 * @param {AddEventListenerOptions} [listenerOptions] Optional listener flags.
 */
function registerListener(disposers, target, eventType, listener, listenerOptions) {
    target.addEventListener(eventType, listener, listenerOptions);
    disposers.push(() => target.removeEventListener(eventType, listener, listenerOptions));
}

/**
 * Resolves a Canvas 2D rendering context safely (returns `null` in headless mock DOM tests).
 * @param {HTMLCanvasElement} canvasElement Canvas DOM element.
 * @returns {CanvasRenderingContext2D | null}
 */
function resolveCanvasContext(canvasElement) {
    if (typeof canvasElement.getContext !== "function") {
        return null;
    }
    try {
        return canvasElement.getContext("2d");
    } catch {
        return null;
    }
}

/**
 * Truncates long node labels cleanly with an ellipsis for canvas readability.
 * @param {string} text Raw label text.
 * @param {number} maxChars Maximum character budget.
 * @returns {string}
 */
function truncateLabel(text, maxChars) {
    if (text.length <= maxChars) {
        return text;
    }
    return `${text.slice(0, maxChars - 1)}…`;
}
