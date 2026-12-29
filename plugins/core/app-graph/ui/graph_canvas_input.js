// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pointer, touch pinch, wheel zoom, context-menu, keyboard navigation, and hover tooltip input
 * bindings for the `app-graph` Canvas 2D stage controller.
 */

import {
    MIN_CAMERA_ZOOM,
    hitTestNode,
    reheatLayout,
    screenToWorld,
    setLayoutNodePosition,
    settleLayoutSynchronously,
    zoomCameraAtScreenPoint,
} from "./graph_layout.js";
import { isReducedMotionActive } from "./graph_theme.js";

/** @typedef {import("./graph_layout.js").GraphCamera} GraphCamera */
/** @typedef {import("./graph_layout.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_layout.js").GraphViewport} GraphViewport */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */

const DOUBLE_CLICK_THRESHOLD_MS = 320;
const DRAG_ACTIVATION_DISTANCE_PX = 4;
const WHEEL_ZOOM_STEP = 1.12;
const ZOOM_BUTTON_FACTOR = 1.24;

/**
 * Attaches all pointer, touch, wheel, context-menu, and keyboard handlers for one graph canvas.
 * @param {{
 *   canvasElement: HTMLCanvasElement,
 *   centerOnNode: (nodeId: string) => void,
 *   container: HTMLElement,
 *   documentObject: Document,
 *   fitView: () => void,
 *   getCamera: () => GraphCamera,
 *   getCurrentViewModel: () => GraphViewModel | null,
 *   getHoveredNodeId: () => string | null,
 *   getSelectedNodeId: () => string | null,
 *   getViewport: () => GraphViewport,
 *   globalObject: StratomiconGlobalObject & Record<string, any>,
 *   layout: GraphLayoutState,
 *   onCameraChanged?: () => void,
 *   onNodeContextMenu: (node: GraphViewNode, clientX: number, clientY: number, event?: Event) => void,
 *   onNodePinnedChanged?: (nodeId: string, pinned: boolean, coord?: { x: number, y: number }) => void,
 *   onOpenNode: (node: GraphViewNode, options: { newWindow: boolean }) => void,
 *   onSelectNode: (nodeId: string | null) => void,
 *   renderFrame: () => void,
 *   requestFrame: () => void,
 *   setDraggedNodeId: (nodeId: string | null) => void,
 *   setHoveredNodeId: (nodeId: string | null) => void,
 *   setPaused: (paused: boolean) => void,
 *   setSelectedNodeId: (nodeId: string | null) => void,
 *   tooltipElement: HTMLDivElement,
 *   zoomBy: (factor: number) => void,
 * }} options Input controller bindings.
 */
export function createGraphCanvasInputController(options) {
    const {
        canvasElement,
        centerOnNode,
        container,
        documentObject,
        fitView,
        getCamera,
        getCurrentViewModel,
        getHoveredNodeId,
        getSelectedNodeId,
        getViewport,
        globalObject,
        layout,
        onCameraChanged,
        onNodeContextMenu,
        onNodePinnedChanged,
        onOpenNode,
        onSelectNode,
        renderFrame,
        requestFrame,
        setDraggedNodeId,
        setHoveredNodeId,
        setPaused,
        setSelectedNodeId,
        tooltipElement,
        zoomBy,
    } = options;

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
    /** @type {string | null} */
    let lastClickNodeId = null;
    let lastClickTimestampMs = 0;
    /** @type {number | null} */
    let activePointerId = null;
    /** @type {Map<number, { x: number, y: number }>} */
    const activeTouchPoints = new Map();
    let previousPinchDistance = 0;
    /** @type {Array<() => void>} */
    const disposers = [];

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

        const viewport = getViewport();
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
        setDraggedNodeId(null);
        panningCanvas = false;
        activePointerId = null;
        draggingMoved = false;
        dragPinnedOnMove = false;
        canvasElement.classList.remove("is-dragging", "is-panning");
    };

    const handlePointerDown = (event) => {
        if ((event.pointerType === "mouse" && event.button !== 0) || event.button === 2) {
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
            getCamera(),
            getViewport(),
            localPoint.x,
            localPoint.y,
            getHoveredNodeId() ?? getSelectedNodeId()
        );
        if (hitNode !== null) {
            draggedNodeId = hitNode.id;
            setDraggedNodeId(hitNode.id);
            panningCanvas = false;
            canvasElement.classList.add("is-dragging");
        } else {
            draggedNodeId = null;
            setDraggedNodeId(null);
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
        const camera = getCamera();
        const viewport = getViewport();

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
                    onCameraChanged?.();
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
                    setLayoutNodePosition(layout, nodeIndex, worldPoint.x, worldPoint.y);
                    if (dragPinnedOnMove && !layoutNode.pinned) {
                        layoutNode.pinned = true;
                        onNodePinnedChanged?.(layoutNode.id, true, {
                            x: layoutNode.x,
                            y: layoutNode.y,
                        });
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
            onCameraChanged?.();
            renderFrame();
            return;
        }

        const hitNode = hitTestNode(
            layout,
            camera,
            viewport,
            localPoint.x,
            localPoint.y,
            getHoveredNodeId() ?? getSelectedNodeId()
        );
        const nextHoveredId = hitNode ? hitNode.id : null;
        if (nextHoveredId !== getHoveredNodeId()) {
            setHoveredNodeId(nextHoveredId);
            canvasElement.classList.toggle("is-hovering-node", nextHoveredId !== null);
            renderFrame();
        }
        const currentViewModel = getCurrentViewModel();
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

        if (wasDragging && releasedNodeId !== null) {
            const releasedIndex = layout.nodeIndexById.get(releasedNodeId);
            if (releasedIndex !== undefined && layout.nodes[releasedIndex].pinned) {
                const pinnedNode = layout.nodes[releasedIndex];
                onNodePinnedChanged?.(pinnedNode.id, true, {
                    x: pinnedNode.x,
                    y: pinnedNode.y,
                });
            }
            if (!layout.paused) {
                if (isReducedMotionActive(documentObject, globalObject)) {
                    reheatLayout(layout, 0.18);
                    settleLayoutSynchronously(layout, 30, null);
                    renderFrame();
                } else {
                    requestFrame();
                }
            }
            return;
        }

        const currentViewModel = getCurrentViewModel();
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
                    setSelectedNodeId(clickedNode.id);
                    onSelectNode(clickedNode.id);
                    renderFrame();
                    return;
                }
            } else if (wasPanning) {
                lastClickNodeId = null;
                setSelectedNodeId(null);
                onSelectNode(null);
                renderFrame();
            }
        }
    };

    const handlePointerLeave = () => {
        if (getHoveredNodeId() !== null) {
            setHoveredNodeId(null);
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
        hideTooltip();
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        const modeScale = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 320 : 1;
        const normalizedDelta = Math.max(-180, Math.min(180, event.deltaY * modeScale));
        const factor = Math.pow(WHEEL_ZOOM_STEP, -normalizedDelta / 100);
        const camera = getCamera();
        const viewport = getViewport();
        zoomCameraAtScreenPoint(camera, viewport, localPoint.x, localPoint.y, factor);
        onCameraChanged?.();
        const hitNode = hitTestNode(
            layout,
            camera,
            viewport,
            localPoint.x,
            localPoint.y,
            getHoveredNodeId() ?? getSelectedNodeId()
        );
        const nextHoveredId = hitNode ? hitNode.id : null;
        if (nextHoveredId !== getHoveredNodeId()) {
            setHoveredNodeId(nextHoveredId);
            canvasElement.classList.toggle("is-hovering-node", nextHoveredId !== null);
        }
        renderFrame();
    };

    const handleContextMenu = (event) => {
        const currentViewModel = getCurrentViewModel();
        if (!currentViewModel) {
            return;
        }
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        const hitNode = hitTestNode(
            layout,
            getCamera(),
            getViewport(),
            localPoint.x,
            localPoint.y,
            getHoveredNodeId() ?? getSelectedNodeId()
        );
        if (!hitNode) {
            return;
        }
        const viewNode = currentViewModel.nodeById.get(hitNode.id);
        if (!viewNode) {
            return;
        }
        event.preventDefault();
        setSelectedNodeId(viewNode.id);
        onSelectNode(viewNode.id);
        renderFrame();
        onNodeContextMenu(viewNode, event.clientX, event.clientY, event);
    };

    const handleKeyDown = (event) => {
        const currentViewModel = getCurrentViewModel();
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
        const selectedId = getSelectedNodeId();
        if (event.key === "Escape") {
            if (selectedId !== null) {
                event.preventDefault();
                setSelectedNodeId(null);
                onSelectNode(null);
                renderFrame();
            }
            return;
        }
        if (event.key === "Enter" && selectedId !== null) {
            const selectedNode = currentViewModel.nodeById.get(selectedId);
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
                selectedId !== null
                    ? currentViewModel.nodes.findIndex((node) => node.id === selectedId)
                    : -1;
            const total = currentViewModel.nodes.length;
            const nextIndex =
                currentIndex < 0 ? 0 : (currentIndex + (forward ? 1 : -1) + total) % total;
            const nextNode = currentViewModel.nodes[nextIndex];
            setSelectedNodeId(nextNode.id);
            onSelectNode(nextNode.id);
            centerOnNode(nextNode.id);
        }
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

    return {
        dispose() {
            for (const runDisposer of disposers) {
                runDisposer();
            }
            disposers.length = 0;
            activeTouchPoints.clear();
            hideTooltip();
        },
        hideTooltip,
    };
}

function computeTouchMidpoint(points) {
    const values = [...points.values()];
    return {
        x: (values[0].x + values[1].x) * 0.5,
        y: (values[0].y + values[1].y) * 0.5,
    };
}

function computeTouchPinchDistance(points) {
    const values = [...points.values()];
    return Math.hypot(values[1].x - values[0].x, values[1].y - values[0].y);
}

function registerListener(disposers, target, eventType, listener, listenerOptions) {
    target.addEventListener(eventType, listener, listenerOptions);
    disposers.push(() => target.removeEventListener(eventType, listener, listenerOptions));
}
