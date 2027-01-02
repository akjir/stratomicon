// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive HiDPI Canvas 2D stage controller handling animation loop scheduling, viewport
 * dimension synchronization, and hidden-tile backing-store memory trimming for the optional
 * Core `app-graph` plugin.
 */

import { createGraphCanvasInputController } from "./graph_canvas_input.js";
import {
    buildVisualShapeKey,
    clearEdgeDrawBuffers,
    clearNodeRenderScratch,
    createEdgeDrawBuffers,
    createNodeRenderScratch,
    drawEdges,
    drawNodesAndLabels,
    selectVisibleLabels,
} from "./graph_canvas_render.js";
import {
    capturePinnedPositions,
    createInitialCamera,
    createLayoutState,
    fitCameraToBounds,
    reheatLayout,
    scatterLayoutNodes,
    settleLayoutSynchronously,
    stepLayoutSimulation,
    syncLayoutWithViewModel,
    trimLayoutScratchBuffers,
    unpinAllLayoutNodes,
    updateLayoutPhysicsConfig,
    zoomCameraAtScreenPoint,
} from "./graph_layout.js";
import { isReducedMotionActive } from "./graph_theme.js";

/** @typedef {import("./graph_layout.js").GraphPhysicsConfig} GraphPhysicsConfig */
/** @typedef {import("./graph_layout.js").GraphViewport} GraphViewport */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_path.js").GraphPathResult} GraphPathResult */
/** @typedef {import("./graph_theme.js").GraphThemePalette} GraphThemePalette */

export { selectVisibleLabels };

const ZOOM_BUTTON_FACTOR = 1.24;

/**
 * Creates the interactive Canvas 2D stage controller for one `app-graph:graph` window.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   getPalette: () => Readonly<GraphThemePalette>,
 *   globalObject: StratomiconGlobalObject & Record<string, any>,
 *   log?: Readonly<PluginLogApi> | null,
 *   onCameraChanged?: () => void,
 *   onCanvasContextMenu?: (clientX: number, clientY: number, event?: Event) => void,
 *   onFocusSearch?: () => void,
 *   onNavigateHistory?: (delta: -1 | 1) => void,
 *   onNodeContextMenu: (node: GraphViewNode, clientX: number, clientY: number, event?: Event) => void,
 *   onNodePinnedChanged?: (nodeId: string, pinned: boolean, coord?: { x: number, y: number }) => void,
 *   onOpenNode: (node: GraphViewNode, options: { newWindow: boolean }) => void,
 *   onPhysicsStateChanged?: (paused: boolean) => void,
 *   onSelectNode: (nodeId: string | null) => void,
 *   onStepLocalHops?: (delta: -1 | 1) => void,
 *   onToggleLabels?: () => void,
 * }} options Canvas stage options.
 */
export function createGraphCanvasController(options) {
    const {
        container,
        documentObject,
        getPalette,
        globalObject,
        log = null,
        onCameraChanged,
        onCanvasContextMenu,
        onFocusSearch,
        onNavigateHistory,
        onNodeContextMenu,
        onNodePinnedChanged,
        onOpenNode,
        onPhysicsStateChanged,
        onSelectNode,
        onStepLocalHops,
        onToggleLabels,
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
    let edgeOpacityPct = 72;
    let labelZoomPct = 62;
    /** @type {GraphPathResult | null} */
    let activePath = null;
    let searchHighlightActive = false;
    /** @type {Set<string> | null} */
    let searchMatchSet = null;
    /** @type {string | null} */
    let selectedNodeId = null;
    /** @type {string | null} */
    let hoveredNodeId = null;
    /** @type {string | null} */
    let draggedNodeId = null;
    let isTileVisible = true;
    let disposed = false;
    let animationFrameId = null;
    let resizeFrameId = null;
    let lastFrameTimestampMs = 0;
    let settleStartedAtMs = null;
    let needsAutoFit = true;
    let pendingWarmup = false;
    /** @type {Array<() => void>} */
    const disposers = [];
    const edgeDrawBuffers = createEdgeDrawBuffers();
    const nodeRenderScratch = createNodeRenderScratch();
    const context2d = resolveCanvasContext(canvasElement);

    const resolvePixelRatio = () =>
        Math.max(1, Math.min(2.5, Number(globalObject?.devicePixelRatio) || 1));

    const cancelResizeFrame = () => {
        if (
            resizeFrameId !== null &&
            typeof globalObject?.cancelAnimationFrame === "function"
        ) {
            globalObject.cancelAnimationFrame(resizeFrameId);
        }
        resizeFrameId = null;
    };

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

    const emitLayoutSettleTrace = (phase, durationMs) => {
        if (typeof log?.trace !== "function") {
            return;
        }
        try {
            void Promise.resolve(
                log.trace(
                    "graph.layout_settle",
                    {
                        duration_ms: Math.max(0, Math.round(durationMs)),
                        edge_count: layout.edges.length,
                        layout_mode: layout.physicsConfig.layoutMode,
                        node_count: layout.nodes.length,
                        phase,
                    },
                    null
                )
            ).catch(() => {});
        } catch {
            // Isolate trace logging from layout rendering.
        }
    };

    const runSynchronousSettle = (ticks, phase) => {
        const startedAtMs = readCanvasMonotonicMs(globalObject);
        settleLayoutSynchronously(layout, ticks, draggedNodeId);
        emitLayoutSettleTrace(phase, readCanvasMonotonicMs(globalObject) - startedAtMs);
    };

    const ensureCanvasBackingDimensions = () => {
        const pixelRatio = resolvePixelRatio();
        const expectedWidth = Math.round(viewport.width * pixelRatio);
        const expectedHeight = Math.round(viewport.height * pixelRatio);
        if (canvasElement.width !== expectedWidth || canvasElement.height !== expectedHeight) {
            canvasElement.width = expectedWidth;
            canvasElement.height = expectedHeight;
        }
        return pixelRatio;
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
                    runSynchronousSettle(90, "reduced_motion");
                    if (needsAutoFit) {
                        camera = fitCameraToBounds(layout, viewport);
                        needsAutoFit = false;
                    }
                }
            } else if (!layout.paused && !layout.settled) {
                if (settleStartedAtMs === null) {
                    settleStartedAtMs = readCanvasMonotonicMs(globalObject);
                }
                stepLayoutSimulation(layout, deltaSeconds, draggedNodeId);
                if (layout.settled && settleStartedAtMs !== null) {
                    emitLayoutSettleTrace(
                        "animated",
                        readCanvasMonotonicMs(globalObject) - settleStartedAtMs
                    );
                    settleStartedAtMs = null;
                }
            }
            renderFrame();

            if (!layout.paused && !layout.settled && (!reducedMotion || draggedNodeId === null)) {
                requestFrame();
            } else {
                lastFrameTimestampMs = 0;
            }
        });
    };

    const syncCanvasDimensions = (syncOptions = null) => {
        if (disposed || !isTileVisible) {
            return;
        }
        const hasMeasure = typeof container.getBoundingClientRect === "function";
        const rect = hasMeasure
            ? container.getBoundingClientRect()
            : { height: 360, width: 640 };
        if (hasMeasure && rect.width <= 0 && rect.height <= 0) {
            return;
        }
        const nextWidth = Math.max(120, Math.round(rect.width || 640));
        const nextHeight = Math.max(120, Math.round(rect.height || 360));
        const dimensionsChanged = nextWidth !== viewport.width || nextHeight !== viewport.height;
        viewport = { height: nextHeight, width: nextWidth };
        const pixelRatio = resolvePixelRatio();
        const expectedWidth = Math.round(nextWidth * pixelRatio);
        const expectedHeight = Math.round(nextHeight * pixelRatio);
        const backingChanged =
            canvasElement.width !== expectedWidth || canvasElement.height !== expectedHeight;
        if (!dimensionsChanged && !backingChanged) {
            return;
        }
        canvasElement.width = expectedWidth;
        canvasElement.height = expectedHeight;
        if (syncOptions?.deferAutoFit === true) {
            return;
        }
        if (needsAutoFit && layout.nodes.length > 0) {
            camera = fitCameraToBounds(layout, viewport);
            needsAutoFit = false;
        }
        renderFrame();
    };

    const runDeferredWarmup = () => {
        if (!pendingWarmup || layout.paused || layout.nodes.length === 0) {
            pendingWarmup = false;
            return;
        }
        pendingWarmup = false;
        if (isReducedMotionActive(documentObject, globalObject) || context2d === null) {
            runSynchronousSettle(90, "deferred_sync");
            if (needsAutoFit) {
                camera = fitCameraToBounds(layout, viewport);
                needsAutoFit = false;
            }
            return;
        }
        if (needsAutoFit) {
            const warmupTicks = layout.nodes.length > 400 ? 45 : 65;
            runSynchronousSettle(warmupTicks, "warmup");
            camera = fitCameraToBounds(layout, viewport);
            needsAutoFit = false;
            if (
                layout.physicsConfig.layoutMode === "force" ||
                layout.physicsConfig.layoutMode === "clustered"
            ) {
                reheatLayout(layout, 0.32);
                settleStartedAtMs = readCanvasMonotonicMs(globalObject);
            }
        }
    };

    const renderFrame = () => {
        if (disposed || !isTileVisible || context2d === null || currentViewModel === null) {
            return;
        }
        const pixelRatio = ensureCanvasBackingDimensions();
        const palette = getPalette();

        context2d.save();
        context2d.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        context2d.clearRect(0, 0, viewport.width, viewport.height);

        const focusNodeId = hoveredNodeId ?? selectedNodeId;
        const focusNodeIndex =
            focusNodeId !== null ? layout.nodeIndexById.get(focusNodeId) ?? -1 : -1;
        const focusNeighbors =
            focusNodeId !== null ? currentViewModel.neighborsById.get(focusNodeId) ?? null : null;

        drawEdges(context2d, {
            activePath,
            buffers: edgeDrawBuffers,
            camera,
            edgeOpacityPct,
            focusNodeIndex,
            layout,
            palette,
            showArrows,
            viewport,
        });

        drawNodesAndLabels(context2d, {
            activePath,
            camera,
            focusNeighbors,
            focusNodeId,
            hoveredNodeId,
            labelZoomPct,
            layout,
            palette,
            scratch: nodeRenderScratch,
            searchHighlightActive,
            searchMatchSet,
            selectedNodeId,
            showLabels,
            topHubIds: cachedTopHubIds,
            viewModel: currentViewModel,
            viewport,
        });

        context2d.restore();
    };

    const fitView = () => {
        camera = fitCameraToBounds(layout, viewport);
        needsAutoFit = false;
        onCameraChanged?.();
        renderFrame();
    };

    const zoomBy = (factor) => {
        inputController.hideTooltip();
        zoomCameraAtScreenPoint(
            camera,
            viewport,
            viewport.width * 0.5,
            viewport.height * 0.5,
            factor
        );
        onCameraChanged?.();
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
        onCameraChanged?.();
        renderFrame();
    };

    const setPaused = (paused, pauseOptions = null) => {
        layout.paused = Boolean(paused);
        if (pauseOptions?.silent !== true) {
            onPhysicsStateChanged?.(layout.paused);
        }
        if (layout.paused) {
            cancelScheduledFrame();
        } else if (!layout.settled) {
            requestFrame();
        }
    };

    const inputController = createGraphCanvasInputController({
        canvasElement,
        centerOnNode,
        container,
        documentObject,
        fitView,
        getCamera: () => camera,
        getCurrentViewModel: () => currentViewModel,
        getHoveredNodeId: () => hoveredNodeId,
        getSelectedNodeId: () => selectedNodeId,
        getViewport: () => viewport,
        globalObject,
        layout,
        onCameraChanged,
        onCanvasContextMenu,
        onFocusSearch,
        onNavigateHistory,
        onNodeContextMenu,
        onNodePinnedChanged,
        onOpenNode,
        onSelectNode,
        onStepLocalHops,
        onToggleLabels,
        renderFrame,
        requestFrame,
        setDraggedNodeId: (nextId) => {
            draggedNodeId = nextId;
        },
        setHoveredNodeId: (nextId) => {
            hoveredNodeId = nextId;
        },
        setPaused,
        setSelectedNodeId: (nextId) => {
            selectedNodeId = nextId;
        },
        tooltipElement,
        zoomBy,
    });
    disposers.push(() => inputController.dispose());

    if (typeof globalObject?.ResizeObserver === "function") {
        const resizeObserver = new globalObject.ResizeObserver(() => {
            if (disposed || !isTileVisible) {
                return;
            }
            if (typeof globalObject?.requestAnimationFrame === "function") {
                if (resizeFrameId !== null) {
                    return;
                }
                resizeFrameId = globalObject.requestAnimationFrame(() => {
                    resizeFrameId = null;
                    if (!disposed && isTileVisible) {
                        syncCanvasDimensions();
                    }
                });
                return;
            }
            syncCanvasDimensions();
        });
        resizeObserver.observe(container);
        disposers.push(() => {
            cancelResizeFrame();
            resizeObserver.disconnect();
        });
    }

    syncCanvasDimensions();

    return {
        capturePinnedPositions: () => capturePinnedPositions(layout),
        centerOnNode,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            cancelResizeFrame();
            cancelScheduledFrame();
            settleStartedAtMs = null;
            for (const runDisposer of disposers) {
                runDisposer();
            }
            disposers.length = 0;
            clearEdgeDrawBuffers(edgeDrawBuffers);
            clearNodeRenderScratch(nodeRenderScratch);
            trimLayoutScratchBuffers(layout);
            canvasElement.width = 0;
            canvasElement.height = 0;
            canvasElement.remove();
            tooltipElement.remove();
            shapeKeyElement.remove();
        },
        fitView,
        getCamera: () => ({ ...camera }),
        getCanvasElement: () => canvasElement,
        getExportSnapshot() {
            return {
                activePath,
                camera: { ...camera },
                edgeOpacityPct,
                layout,
                showArrows,
                showLabels,
                viewModel: currentViewModel,
                viewport: { ...viewport },
            };
        },
        getLayoutState: () => layout,
        getViewport: () => ({ ...viewport }),
        getNodePosition(nodeId) {
            const nodeIndex = layout.nodeIndexById.get(nodeId);
            if (nodeIndex === undefined) {
                return null;
            }
            const node = layout.nodes[nodeIndex];
            return { x: node.x, y: node.y };
        },
        isNodePinned(nodeId) {
            const nodeIndex = layout.nodeIndexById.get(nodeId);
            return nodeIndex !== undefined ? layout.nodes[nodeIndex].pinned : false;
        },
        isPaused: () => layout.paused,
        redraw() {
            renderFrame();
        },
        scatterLayout() {
            if (!currentViewModel) {
                return;
            }
            scatterLayoutNodes(layout, currentViewModel.nodes, layout.mode);
            if (
                layout.physicsConfig.layoutMode === "radial" ||
                layout.physicsConfig.layoutMode === "hierarchical"
            ) {
                camera = fitCameraToBounds(layout, viewport);
                onCameraChanged?.();
                renderFrame();
                return;
            }
            if (isReducedMotionActive(documentObject, globalObject) || context2d === null) {
                settleLayoutSynchronously(layout, 90, draggedNodeId);
                camera = fitCameraToBounds(layout, viewport);
                renderFrame();
                return;
            }
            renderFrame();
            if (!layout.paused && !layout.settled) {
                requestFrame();
            }
        },
        setActivePath(nextPath) {
            activePath = nextPath ?? null;
            renderFrame();
        },
        setCamera(nextCamera) {
            if (!nextCamera || typeof nextCamera !== "object") {
                return;
            }
            camera = {
                x: Number.isFinite(nextCamera.x) ? nextCamera.x : camera.x,
                y: Number.isFinite(nextCamera.y) ? nextCamera.y : camera.y,
                zoom: Number.isFinite(nextCamera.zoom) ? nextCamera.zoom : camera.zoom,
            };
            needsAutoFit = false;
            renderFrame();
        },
        setPaused,
        setSelectedNodeId(nextSelectedId) {
            selectedNodeId = nextSelectedId;
            renderFrame();
        },
        setVisible(visible) {
            const nextVisible = Boolean(visible);
            if (nextVisible === isTileVisible) {
                return;
            }
            isTileVisible = nextVisible;
            if (!isTileVisible) {
                cancelResizeFrame();
                cancelScheduledFrame();
                inputController.hideTooltip();
                return;
            }
            syncCanvasDimensions({ deferAutoFit: pendingWarmup });
            runDeferredWarmup();
            renderFrame();
            if (!layout.paused && !layout.settled) {
                requestFrame();
            }
        },
        toggleNodePin(nodeId) {
            const nodeIndex = layout.nodeIndexById.get(nodeId);
            if (nodeIndex === undefined) {
                return false;
            }
            const node = layout.nodes[nodeIndex];
            node.pinned = !node.pinned;
            onNodePinnedChanged?.(node.id, node.pinned, { x: node.x, y: node.y });
            if (!node.pinned && !layout.paused) {
                reheatLayout(layout, 0.3);
                requestFrame();
            } else {
                renderFrame();
            }
            return node.pinned;
        },
        trimMemory(trimOptions = null) {
            cancelResizeFrame();
            clearEdgeDrawBuffers(edgeDrawBuffers);
            clearNodeRenderScratch(nodeRenderScratch);
            trimLayoutScratchBuffers(layout);
            if (!isTileVisible || trimOptions?.releaseBackingStore === true) {
                canvasElement.width = 0;
                canvasElement.height = 0;
            }
        },
        unpinAll() {
            const clearedCount = unpinAllLayoutNodes(layout);
            if (clearedCount > 0) {
                renderFrame();
                if (!layout.paused && !layout.settled) {
                    requestFrame();
                }
            }
            return clearedCount;
        },
        update(nextViewModel, updateOptions) {
            currentViewModel = nextViewModel;
            cachedTopHubIds = new Set(nextViewModel.topHubs.map((hub) => hub.id));
            showArrows = Boolean(updateOptions.showArrows);
            showLabels = Boolean(updateOptions.showLabels);
            if (Number.isFinite(updateOptions.edgeOpacityPct)) {
                edgeOpacityPct = updateOptions.edgeOpacityPct;
            }
            if (Number.isFinite(updateOptions.labelZoomPct)) {
                labelZoomPct = updateOptions.labelZoomPct;
            }
            if ("activePath" in updateOptions) {
                activePath = updateOptions.activePath ?? null;
            }
            searchHighlightActive = Boolean(updateOptions.searchHighlightActive);
            searchMatchSet = updateOptions.searchMatchSet ?? null;
            selectedNodeId = updateOptions.selectedNodeId ?? null;
            if (hoveredNodeId !== null && !nextViewModel.nodeById.has(hoveredNodeId)) {
                hoveredNodeId = null;
                inputController.hideTooltip();
            }

            const { topologyChanged } = syncLayoutWithViewModel(
                layout,
                nextViewModel.nodes,
                nextViewModel.edges,
                updateOptions.mode,
                {
                    forceRelayout: updateOptions.forceRelayout === true,
                    physicsConfig: updateOptions.physicsConfig ?? null,
                    pinnedPositions: updateOptions.pinnedPositions ?? null,
                    preservePositions: updateOptions.preservePositions,
                }
            );

            const restoredCamera = updateOptions.restoredCamera ?? null;
            const preservePaused = updateOptions.preservePositions !== false && layout.paused;

            if (restoredCamera !== null) {
                camera = {
                    x: restoredCamera.x,
                    y: restoredCamera.y,
                    zoom: restoredCamera.zoom,
                };
                needsAutoFit = false;
            } else if (
                updateOptions.autoFit ||
                (!updateOptions.preservePositions && topologyChanged)
            ) {
                needsAutoFit = true;
            }

            if (!isTileVisible) {
                if (
                    !(preservePaused || (restoredCamera !== null && layout.paused)) &&
                    (isReducedMotionActive(documentObject, globalObject) ||
                        context2d === null ||
                        (needsAutoFit && layout.nodes.length > 0))
                ) {
                    pendingWarmup = true;
                }
                return;
            }

            pendingWarmup = false;

            if (preservePaused || (restoredCamera !== null && layout.paused)) {
                if (needsAutoFit && layout.nodes.length > 0) {
                    camera = fitCameraToBounds(layout, viewport);
                    needsAutoFit = false;
                }
                renderFrame();
                return;
            }

            if (isReducedMotionActive(documentObject, globalObject) || context2d === null) {
                runSynchronousSettle(90, "sync");
                if (needsAutoFit && restoredCamera === null) {
                    camera = fitCameraToBounds(layout, viewport);
                    needsAutoFit = false;
                }
                renderFrame();
                return;
            }

            if (needsAutoFit && layout.nodes.length > 0) {
                const warmupTicks = layout.nodes.length > 400 ? 45 : 65;
                runSynchronousSettle(warmupTicks, "warmup");
                camera = fitCameraToBounds(layout, viewport);
                needsAutoFit = false;
                if (
                    layout.physicsConfig.layoutMode === "force" ||
                    layout.physicsConfig.layoutMode === "clustered"
                ) {
                    reheatLayout(layout, 0.32);
                    settleStartedAtMs = readCanvasMonotonicMs(globalObject);
                }
            }
            renderFrame();
            if (!layout.paused && !layout.settled) {
                requestFrame();
            }
        },
        updatePhysics(physicsConfig, displayOptions = null) {
            if (displayOptions && Number.isFinite(displayOptions.edgeOpacityPct)) {
                edgeOpacityPct = displayOptions.edgeOpacityPct;
            }
            if (displayOptions && Number.isFinite(displayOptions.labelZoomPct)) {
                labelZoomPct = displayOptions.labelZoomPct;
            }
            const { relayoutApplied } = updateLayoutPhysicsConfig(layout, physicsConfig);
            if (relayoutApplied && layout.nodes.length > 0) {
                camera = fitCameraToBounds(layout, viewport);
                onCameraChanged?.();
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

function readCanvasMonotonicMs(globalObject) {
    const perfNow = globalObject?.performance?.now;
    if (typeof perfNow === "function") {
        return perfNow.call(globalObject.performance);
    }
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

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
