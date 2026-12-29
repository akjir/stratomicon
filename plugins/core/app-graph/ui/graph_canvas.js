// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive HiDPI Canvas 2D renderer and pointer/touch/keyboard controller for the optional
 * Core `app-graph` Tile Window.
 *
 * Encodes populated nodes (solid circles), `block_count == 0` stubs (dashed hollow circles),
 * orphans (solid diamonds), orphan stubs (dashed hollow diamonds), local-graph centers
 * (accent double halo), and `inline` (solid) vs `field_ref` (dashed) edges using live
 * `STRAT-UI` Tier 2 palette tokens.
 */

import {
    MIN_CAMERA_ZOOM,
    createInitialCamera,
    createLayoutState,
    fitCameraToBounds,
    hitTestNode,
    reheatLayout,
    screenToWorld,
    settleLayoutSynchronously,
    stepLayoutSimulation,
    syncLayoutWithViewModel,
    worldToScreen,
    zoomCameraAtScreenPoint,
} from "./graph_layout.js";
import { isReducedMotionActive, withResolvedAlpha } from "./graph_theme.js";

/** @typedef {import("./graph_layout.js").GraphCamera} GraphCamera */
/** @typedef {import("./graph_layout.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_layout.js").GraphViewport} GraphViewport */
/** @typedef {import("./graph_layout.js").LayoutNode} LayoutNode */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_theme.js").GraphThemePalette} GraphThemePalette */

const DOUBLE_CLICK_THRESHOLD_MS = 320;
const DRAG_ACTIVATION_DISTANCE_PX = 4;
const LABEL_MAX_CHARS = 28;
const LABEL_ZOOM_THRESHOLD = 0.62;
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
        onOpenNode,
        onPhysicsStateChanged,
        onSelectNode,
    } = options;

    const canvasElement = documentObject.createElement("canvas");
    canvasElement.className = "app-graph-canvas";
    canvasElement.setAttribute("role", "img");
    canvasElement.setAttribute("aria-label", "Interactive link graph canvas");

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
    let activePointerId = null;
    /** @type {Map<number, { x: number, y: number }>} */
    const activeTouchPoints = new Map();
    let previousPinchDistance = 0;
    let disposed = false;
    let animationFrameId = null;
    let lastFrameTimestampMs = 0;
    let needsAutoFit = true;
    /** @type {Array<() => void>} */
    const disposers = [];

    const context2d = resolveCanvasContext(canvasElement);

    const requestFrame = () => {
        if (disposed || animationFrameId !== null) {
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
            if (disposed) {
                return;
            }
            const deltaSeconds =
                lastFrameTimestampMs > 0
                    ? Math.min(0.05, Math.max(0.008, (timestampMs - lastFrameTimestampMs) / 1000))
                    : 1 / 60;
            lastFrameTimestampMs = timestampMs;

            const reducedMotion = isReducedMotionActive(documentObject, globalObject);
            if (reducedMotion && !layout.settled && !layout.paused) {
                settleLayoutSynchronously(layout, 90);
                if (needsAutoFit) {
                    camera = fitCameraToBounds(layout, viewport);
                    needsAutoFit = false;
                }
            } else {
                stepLayoutSimulation(layout, deltaSeconds, draggedNodeId);
            }
            renderFrame();

            if (!layout.paused && !layout.settled) {
                requestFrame();
            } else {
                lastFrameTimestampMs = 0;
            }
        });
    };

    const syncCanvasDimensions = () => {
        const rect =
            typeof container.getBoundingClientRect === "function"
                ? container.getBoundingClientRect()
                : { height: 360, width: 640 };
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
        if (disposed || context2d === null || currentViewModel === null) {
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
            camera,
            focusNeighbors,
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
        tooltipElement.hidden = true;
    };

    const updateTooltip = (node, screenX, screenY) => {
        if (!node) {
            hideTooltip();
            return;
        }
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
        tooltipElement.hidden = false;

        const clampedLeft = Math.max(8, Math.min(viewport.width - 210, screenX + 14));
        const clampedTop = Math.max(8, Math.min(viewport.height - 64, screenY + 14));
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

    const handlePointerDown = (event) => {
        if (event.button === 2) {
            return;
        }
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        if (event.pointerType === "touch") {
            activeTouchPoints.set(event.pointerId, localPoint);
            if (activeTouchPoints.size === 2) {
                previousPinchDistance = computeTouchPinchDistance(activeTouchPoints);
                draggedNodeId = null;
                panningCanvas = false;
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
                    if (dragPinnedOnMove) {
                        layoutNode.pinned = true;
                    }
                    reheatLayout(layout, 0.25);
                    hideTooltip();
                    requestFrame();
                }
            }
            lastPointerX = localPoint.x;
            lastPointerY = localPoint.y;
            return;
        }

        if (panningCanvas && event.pointerId === activePointerId) {
            const deltaX = localPoint.x - lastPointerX;
            const deltaY = localPoint.y - lastPointerY;
            if (Math.hypot(localPoint.x - pointerStartX, localPoint.y - pointerStartY) >= DRAG_ACTIVATION_DISTANCE_PX) {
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

        const releasedNodeId = draggedNodeId;
        const wasDragging = draggingMoved;
        const wasPanning = panningCanvas;

        draggedNodeId = null;
        panningCanvas = false;
        activePointerId = null;
        draggingMoved = false;
        canvasElement.classList.remove("is-dragging", "is-panning");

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
        event.preventDefault();
        const localPoint = toLocalCoords(event.clientX, event.clientY);
        const factor = event.deltaY < 0 ? WHEEL_ZOOM_STEP : 1 / WHEEL_ZOOM_STEP;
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
        camera.zoom = Math.max(camera.zoom, 0.95);
        renderFrame();
    };

    const setPaused = (paused) => {
        layout.paused = Boolean(paused);
        onPhysicsStateChanged?.(layout.paused);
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
        if (!layout.nodes[nodeIndex].pinned) {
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
            if (
                animationFrameId !== null &&
                typeof globalObject?.cancelAnimationFrame === "function"
            ) {
                globalObject.cancelAnimationFrame(animationFrameId);
                animationFrameId = null;
            }
            for (const runDisposer of disposers) {
                runDisposer();
            }
            disposers.length = 0;
            activeTouchPoints.clear();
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
        toggleNodePin,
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

            if (updateOptions.autoFit || (!updateOptions.preservePositions && topologyChanged)) {
                needsAutoFit = true;
            }

            if (isReducedMotionActive(documentObject, globalObject) || context2d === null) {
                settleLayoutSynchronously(layout, 90);
                if (needsAutoFit) {
                    camera = fitCameraToBounds(layout, viewport);
                    needsAutoFit = false;
                }
                renderFrame();
                return;
            }

            if (needsAutoFit && layout.nodes.length > 0) {
                settleLayoutSynchronously(layout, 40);
                camera = fitCameraToBounds(layout, viewport);
                needsAutoFit = false;
                reheatLayout(layout, 0.35);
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
 * Draws a directional arrowhead cleanly outside the target node's outer radius.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {number} sourceX Source screen X.
 * @param {number} sourceY Source screen Y.
 * @param {number} targetX Target screen X.
 * @param {number} targetY Target screen Y.
 * @param {number} targetRadiusPx Target screen radius.
 * @param {string} fillStyle Arrow fill color.
 */
function drawArrowhead(context2d, sourceX, sourceY, targetX, targetY, targetRadiusPx, fillStyle) {
    const angle = Math.atan2(targetY - sourceY, targetX - sourceX);
    const tipX = targetX - Math.cos(angle) * (targetRadiusPx + 3);
    const tipY = targetY - Math.sin(angle) * (targetRadiusPx + 3);
    const arrowLength = 7;
    const arrowSpread = 0.44;

    context2d.beginPath();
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
    context2d.fillStyle = fillStyle;
    context2d.fill();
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
 * Draws all visible graph edges with solid (`inline`) vs dashed (`field_ref`) line styles,
 * 1-hop neighborhood highlighting, and optional directional arrowheads.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {{
 *   camera: GraphCamera,
 *   focusNeighbors: Set<string> | null,
 *   focusNodeId: string | null,
 *   layout: GraphLayoutState,
 *   palette: Readonly<GraphThemePalette>,
 *   showArrows: boolean,
 *   viewModel: GraphViewModel,
 *   viewport: GraphViewport,
 * }} params Draw parameters.
 */
function drawEdges(context2d, params) {
    const { camera, focusNodeId, layout, palette, showArrows, viewModel, viewport } = params;

    for (const edge of viewModel.edges) {
        const sourceIndex = layout.nodeIndexById.get(edge.sourceId);
        const targetIndex = layout.nodeIndexById.get(edge.targetId);
        if (sourceIndex === undefined || targetIndex === undefined) {
            continue;
        }
        const sourceLayout = layout.nodes[sourceIndex];
        const targetLayout = layout.nodes[targetIndex];
        const sourceScreen = worldToScreen(camera, viewport, sourceLayout.x, sourceLayout.y);
        const targetScreen = worldToScreen(camera, viewport, targetLayout.x, targetLayout.y);

        const isIncident =
            focusNodeId !== null &&
            (edge.sourceId === focusNodeId || edge.targetId === focusNodeId);
        const isDimmed = focusNodeId !== null && !isIncident;
        const fieldRefOnly = !edge.hasInline && edge.hasFieldRef;

        context2d.save();
        context2d.beginPath();
        if (fieldRefOnly) {
            context2d.setLineDash([5, 4]);
        }
        context2d.moveTo(sourceScreen.x, sourceScreen.y);
        context2d.lineTo(targetScreen.x, targetScreen.y);
        context2d.lineWidth = Math.min(2.6, 1 + Math.log2(edge.weight) * 0.55);

        const baseColor = isIncident ? palette.accent : palette.border;
        const edgeAlpha = isDimmed ? 0.14 : isIncident ? 0.92 : 0.65;
        context2d.strokeStyle = withResolvedAlpha(baseColor, edgeAlpha);
        context2d.stroke();

        if (showArrows && !isDimmed) {
            const targetRadiusPx = Math.max(4, targetLayout.radius * camera.zoom);
            if (Math.hypot(targetScreen.x - sourceScreen.x, targetScreen.y - sourceScreen.y) > targetRadiusPx + 10) {
                drawArrowhead(
                    context2d,
                    sourceScreen.x,
                    sourceScreen.y,
                    targetScreen.x,
                    targetScreen.y,
                    targetRadiusPx,
                    withResolvedAlpha(baseColor, edgeAlpha)
                );
            }
        }
        context2d.restore();
    }
}

/**
 * Draws all visible graph nodes with shape/stroke differentiation for stubs and orphans,
 * center halos, focus rings, and zoom-thresholded decluttered labels.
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

    /** @type {Array<{ emphasis: boolean, label: string, radiusPx: number, screenX: number, screenY: number }>} */
    const deferredLabels = [];

    for (const layoutNode of layout.nodes) {
        const viewNode = viewModel.nodeById.get(layoutNode.id);
        if (!viewNode) {
            continue;
        }
        const screen = worldToScreen(camera, viewport, layoutNode.x, layoutNode.y);
        const radiusPx = Math.max(3.5, Math.min(28, layoutNode.radius * camera.zoom));

        if (
            screen.x + radiusPx + 40 < 0 ||
            screen.x - radiusPx - 40 > viewport.width ||
            screen.y + radiusPx + 40 < 0 ||
            screen.y - radiusPx - 40 > viewport.height
        ) {
            continue;
        }

        const isFocused = layoutNode.id === focusNodeId;
        const isSelected = layoutNode.id === selectedNodeId;
        const isHovered = layoutNode.id === hoveredNodeId;
        const isNeighbor = focusNeighbors !== null && focusNeighbors.has(layoutNode.id);
        const isDimmed = focusNodeId !== null && !isFocused && !isNeighbor;
        const nodeColor = palette.slots[viewNode.colorSlot] ?? palette.accent;

        context2d.save();
        let nodeAlpha = 1;
        if (isDimmed) {
            nodeAlpha = 0.2;
        } else if (viewNode.isOrphan) {
            nodeAlpha = 0.8;
        }
        context2d.globalAlpha = nodeAlpha;

        if (viewNode.isCenter) {
            context2d.beginPath();
            context2d.arc(screen.x, screen.y, radiusPx + 5.5, 0, Math.PI * 2);
            context2d.strokeStyle = palette.accent;
            context2d.lineWidth = 2;
            context2d.stroke();
        }

        if (viewNode.isOrphan) {
            drawDiamondPath(context2d, screen.x, screen.y, radiusPx * 1.18);
        } else {
            context2d.beginPath();
            context2d.arc(screen.x, screen.y, radiusPx, 0, Math.PI * 2);
        }

        if (viewNode.isStub) {
            context2d.fillStyle = palette.background;
            context2d.fill();
            context2d.setLineDash([4, 3]);
            context2d.strokeStyle = nodeColor;
            context2d.lineWidth = 2;
            context2d.stroke();
        } else {
            context2d.fillStyle = nodeColor;
            context2d.fill();
            context2d.strokeStyle = palette.background;
            context2d.lineWidth = 1.4;
            context2d.stroke();
        }

        if (isSelected || isHovered) {
            context2d.setLineDash([]);
            context2d.beginPath();
            context2d.arc(screen.x, screen.y, radiusPx + 3.2, 0, Math.PI * 2);
            context2d.strokeStyle = palette.text;
            context2d.lineWidth = isSelected ? 2 : 1.5;
            context2d.stroke();
        }

        if (layoutNode.pinned) {
            context2d.setLineDash([]);
            context2d.beginPath();
            context2d.arc(screen.x + radiusPx * 0.72, screen.y - radiusPx * 0.72, 2.5, 0, Math.PI * 2);
            context2d.fillStyle = palette.text;
            context2d.fill();
        }

        context2d.restore();

        const shouldDrawLabel =
            showLabels &&
            !isDimmed &&
            (isSelected ||
                isHovered ||
                viewNode.isCenter ||
                isNeighbor ||
                camera.zoom >= LABEL_ZOOM_THRESHOLD ||
                (camera.zoom >= 0.42 && topHubIds.has(viewNode.id)));
        if (shouldDrawLabel) {
            deferredLabels.push({
                emphasis: isSelected || isHovered || viewNode.isCenter,
                label: truncateLabel(viewNode.displayLabel),
                radiusPx,
                screenX: screen.x,
                screenY: screen.y,
            });
        }
    }

    if (deferredLabels.length === 0) {
        return;
    }

    context2d.save();
    context2d.textAlign = "center";
    context2d.textBaseline = "top";
    for (const item of deferredLabels) {
        context2d.font = `${item.emphasis ? "600" : "500"} ${item.emphasis ? 12 : 11}px ${palette.fontSans}`;
        const labelY = item.screenY + item.radiusPx + 5;
        if (item.emphasis) {
            const metrics = context2d.measureText(item.label);
            const pillWidth = metrics.width + 10;
            const pillHeight = 16;
            context2d.fillStyle = withResolvedAlpha(palette.surface, 0.92);
            context2d.fillRect(
                item.screenX - pillWidth * 0.5,
                labelY - 2,
                pillWidth,
                pillHeight
            );
            context2d.fillStyle = palette.text;
        } else {
            context2d.fillStyle = palette.textMuted;
        }
        context2d.fillText(item.label, item.screenX, labelY);
    }
    context2d.restore();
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
 * @returns {string}
 */
function truncateLabel(text) {
    if (text.length <= LABEL_MAX_CHARS) {
        return text;
    }
    return `${text.slice(0, LABEL_MAX_CHARS - 1)}…`;
}
