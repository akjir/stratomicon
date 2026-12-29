// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Frustum-culled batched Canvas 2D renderer for the optional Core `app-graph` plugin.
 *
 * Uses integer-indexed `layout.edges` and index-aligned `layout.nodes`/`viewModel.nodes`
 * for zero per-frame string `Map` lookups, curved bidirectional edges, weight-tiered strokes,
 * Z-ordered node passes, and priority-sorted AABB-decluttered labels.
 */

import { computeNodeScreenRadius } from "./graph_layout.js";
import { buildGraphEdgeKey } from "./graph_path.js";
import { withResolvedAlpha } from "./graph_theme.js";

/** @typedef {import("./graph_layout.js").GraphCamera} GraphCamera */
/** @typedef {import("./graph_layout.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_layout.js").GraphViewport} GraphViewport */
/** @typedef {import("./graph_layout.js").LayoutNode} LayoutNode */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_path.js").GraphPathResult} GraphPathResult */
/** @typedef {import("./graph_theme.js").GraphThemePalette} GraphThemePalette */

/**
 * @typedef {{
 *   curves: Array<number>,
 *   lines: Array<number>,
 * }} EdgeGeometryBucket
 */

/**
 * @typedef {{
 *   dimmedDashed: EdgeGeometryBucket,
 *   dimmedSolid: EdgeGeometryBucket,
 *   incomingArrows: Array<number>,
 *   incomingDashed: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   incomingSolid: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   mutualArrows: Array<number>,
 *   mutualDashed: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   mutualSolid: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   normalArrows: Array<number>,
 *   normalDashed: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   normalSolid: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   outgoingArrows: Array<number>,
 *   outgoingDashed: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   outgoingSolid: [EdgeGeometryBucket, EdgeGeometryBucket, EdgeGeometryBucket],
 *   pathArrows: Array<number>,
 *   pathDashed: EdgeGeometryBucket,
 *   pathSolid: EdgeGeometryBucket,
 * }} EdgeDrawBuffers
 */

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
 *   isPathNode: boolean,
 *   isSearchMatch: boolean,
 *   isSelected: boolean,
 *   layoutNode: LayoutNode,
 *   radiusPx: number,
 *   screenX: number,
 *   screenY: number,
 *   viewNode: GraphViewNode,
 * }} ProjectedNode
 */

const CURVE_OFFSET_MAX_PX = 26;
const CURVE_OFFSET_MIN_PX = 8;
const CURVE_OFFSET_RATIO = 0.14;
const EDGE_WEIGHT_TIER_BOOSTS = Object.freeze([0, 0.55, 1.15]);
const LABEL_BUCKET_SIZE_PX = 64;
const LABEL_EXACT_MEASURE_LIMIT = 250;
const LABEL_HUB_ZOOM_START = 0.46;
const LABEL_MAX_CHARS_COMPACT = 26;
const LABEL_MAX_CHARS_ZOOMED = 34;
const LABEL_PAD_X_PX = 5;
const LABEL_PAD_Y_PX = 3;
const LABEL_ZOOM_FULL = 1.08;

/**
 * Builds the subtle bottom-left visual key explaining node shapes (normal, stub, orphan).
 * @param {Document} documentObject DOM factory.
 * @returns {HTMLDivElement}
 */
export function buildVisualShapeKey(documentObject) {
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
 * Clears reusable flat edge drawing buffers to release retained coordinate capacity.
 * @param {EdgeDrawBuffers} buffers Edge draw buffers.
 */
export function clearEdgeDrawBuffers(buffers) {
    clearGeometryBucket(buffers.dimmedSolid);
    clearGeometryBucket(buffers.dimmedDashed);
    clearGeometryBucket(buffers.pathSolid);
    clearGeometryBucket(buffers.pathDashed);
    for (let tier = 0; tier < 3; tier += 1) {
        clearGeometryBucket(buffers.normalSolid[tier]);
        clearGeometryBucket(buffers.normalDashed[tier]);
        clearGeometryBucket(buffers.incomingSolid[tier]);
        clearGeometryBucket(buffers.incomingDashed[tier]);
        clearGeometryBucket(buffers.outgoingSolid[tier]);
        clearGeometryBucket(buffers.outgoingDashed[tier]);
        clearGeometryBucket(buffers.mutualSolid[tier]);
        clearGeometryBucket(buffers.mutualDashed[tier]);
    }
    buffers.normalArrows.length = 0;
    buffers.incomingArrows.length = 0;
    buffers.outgoingArrows.length = 0;
    buffers.mutualArrows.length = 0;
    buffers.pathArrows.length = 0;
}

/**
 * Allocates a reusable bucket container for batched edge and arrowhead drawing.
 * @returns {EdgeDrawBuffers}
 */
export function createEdgeDrawBuffers() {
    return {
        dimmedDashed: createGeometryBucket(),
        dimmedSolid: createGeometryBucket(),
        incomingArrows: [],
        incomingDashed: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        incomingSolid: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        mutualArrows: [],
        mutualDashed: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        mutualSolid: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        normalArrows: [],
        normalDashed: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        normalSolid: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        outgoingArrows: [],
        outgoingDashed: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        outgoingSolid: [createGeometryBucket(), createGeometryBucket(), createGeometryBucket()],
        pathArrows: [],
        pathDashed: createGeometryBucket(),
        pathSolid: createGeometryBucket(),
    };
}

/**
 * Draws all visible on-screen graph edges in frustum-culled batched style passes with crisp
 * hairlines, weight-tiered stroke widths, offset quadratic curves for bidirectional pairs,
 * distinct incoming/outgoing/mutual incident edge encoding, shortest-path emphasis,
 * solid (`inline`) vs dashed (`field_ref`) encoding, and optional directional arrows.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {{
 *   activePath?: GraphPathResult | null,
 *   buffers: EdgeDrawBuffers,
 *   camera: GraphCamera,
 *   edgeOpacityPct?: number,
 *   focusNodeIndex: number,
 *   layout: GraphLayoutState,
 *   palette: Readonly<GraphThemePalette>,
 *   showArrows: boolean,
 *   viewport: GraphViewport,
 * }} params Draw parameters.
 */
export function drawEdges(context2d, params) {
    const {
        activePath = null,
        buffers,
        camera,
        edgeOpacityPct = 72,
        focusNodeIndex,
        layout,
        palette,
        showArrows,
        viewport,
    } = params;
    const width = viewport.width;
    const height = viewport.height;
    const halfWidth = width * 0.5;
    const halfHeight = height * 0.5;
    const zoom = camera.zoom;
    const camX = camera.x;
    const camY = camera.y;
    const cullMargin = 32;
    const nodes = layout.nodes;
    const edges = layout.edges;
    const hasFocus = focusNodeIndex >= 0;
    const hasPath = activePath !== null && activePath.edgeKeys.size > 0;

    clearEdgeDrawBuffers(buffers);

    for (let edgeIndex = 0; edgeIndex < edges.length; edgeIndex += 1) {
        const edge = edges[edgeIndex];
        const sourceLayout = nodes[edge.sourceIndex];
        const targetLayout = nodes[edge.targetIndex];
        if (!sourceLayout || !targetLayout) {
            continue;
        }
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

        const isPathEdge =
            hasPath &&
            activePath.nodeSet.has(sourceLayout.id) &&
            activePath.nodeSet.has(targetLayout.id) &&
            activePath.edgeKeys.has(buildGraphEdgeKey(sourceLayout.id, targetLayout.id));
        const isOutgoingFocus = hasFocus && edge.sourceIndex === focusNodeIndex;
        const isIncomingFocus = hasFocus && edge.targetIndex === focusNodeIndex;
        const isIncident = isOutgoingFocus || isIncomingFocus;
        const isDimmed = !isPathEdge && ((hasFocus && !isIncident) || (hasPath && !hasFocus));
        const fieldRefOnly = !edge.hasInline && edge.hasFieldRef;

        /** @type {EdgeGeometryBucket} */
        let bucket;
        /** @type {Array<number>} */
        let arrowBucket = buffers.normalArrows;
        if (isPathEdge) {
            bucket = fieldRefOnly ? buffers.pathDashed : buffers.pathSolid;
            arrowBucket = buffers.pathArrows;
        } else if (isDimmed) {
            bucket = fieldRefOnly ? buffers.dimmedDashed : buffers.dimmedSolid;
        } else {
            const tier = edge.weight >= 4 ? 2 : edge.weight >= 2 ? 1 : 0;
            if (isIncident) {
                if (edge.isBidirectional) {
                    bucket = fieldRefOnly ? buffers.mutualDashed[tier] : buffers.mutualSolid[tier];
                    arrowBucket = buffers.mutualArrows;
                } else if (isOutgoingFocus) {
                    bucket = fieldRefOnly
                        ? buffers.outgoingDashed[tier]
                        : buffers.outgoingSolid[tier];
                    arrowBucket = buffers.outgoingArrows;
                } else {
                    bucket = fieldRefOnly
                        ? buffers.incomingDashed[tier]
                        : buffers.incomingSolid[tier];
                    arrowBucket = buffers.incomingArrows;
                }
            } else {
                bucket = fieldRefOnly ? buffers.normalDashed[tier] : buffers.normalSolid[tier];
            }
        }

        const needArrow = (showArrows || isPathEdge) && !isDimmed;
        if (edge.isBidirectional || needArrow) {
            const deltaX = targetX - sourceX;
            const deltaY = targetY - sourceY;
            const distance = Math.hypot(deltaX, deltaY);
            let arrowFromX = sourceX;
            let arrowFromY = sourceY;

            if (edge.isBidirectional && distance > 1) {
                const curveOffset = Math.min(
                    CURVE_OFFSET_MAX_PX,
                    Math.max(CURVE_OFFSET_MIN_PX, distance * CURVE_OFFSET_RATIO)
                );
                const normalX = -deltaY / distance;
                const normalY = deltaX / distance;
                const controlX = (sourceX + targetX) * 0.5 + normalX * curveOffset;
                const controlY = (sourceY + targetY) * 0.5 + normalY * curveOffset;
                bucket.curves.push(sourceX, sourceY, controlX, controlY, targetX, targetY);
                arrowFromX = controlX;
                arrowFromY = controlY;
            } else {
                bucket.lines.push(sourceX, sourceY, targetX, targetY);
            }

            if (needArrow) {
                const targetRadiusPx = computeNodeScreenRadius(targetLayout.radius, zoom);
                if (distance > targetRadiusPx + 9) {
                    arrowBucket.push(arrowFromX, arrowFromY, targetX, targetY, targetRadiusPx);
                }
            }
        } else {
            bucket.lines.push(sourceX, sourceY, targetX, targetY);
        }
    }

    const baseWidth = computeEdgeLineWidth(zoom);
    const arrowLength = Math.max(4.5, Math.min(7.5, 4.5 + zoom * 1.4));
    const opacityScale = Math.max(0.15, Math.min(1, edgeOpacityPct / 100));
    const normalEdgeColor = withResolvedAlpha(
        palette.edgeColor,
        (palette.theme === "dark" ? 0.48 : 0.58) * opacityScale
    );

    context2d.save();
    drawEdgeGeometryBucket(context2d, buffers.dimmedSolid, palette.edgeDimmedColor, baseWidth, []);
    drawEdgeGeometryBucket(
        context2d,
        buffers.dimmedDashed,
        palette.edgeDimmedColor,
        baseWidth,
        [5, 4]
    );
    for (let tier = 0; tier < 3; tier += 1) {
        const normalWidth = baseWidth + EDGE_WEIGHT_TIER_BOOSTS[tier];
        drawEdgeGeometryBucket(
            context2d,
            buffers.normalSolid[tier],
            normalEdgeColor,
            normalWidth,
            []
        );
        drawEdgeGeometryBucket(
            context2d,
            buffers.normalDashed[tier],
            normalEdgeColor,
            normalWidth,
            [5, 4]
        );
    }
    for (let tier = 0; tier < 3; tier += 1) {
        const incidentWidth = baseWidth + 0.55 + EDGE_WEIGHT_TIER_BOOSTS[tier];
        drawEdgeGeometryBucket(
            context2d,
            buffers.incomingSolid[tier],
            palette.edgeIncomingColor,
            incidentWidth,
            []
        );
        drawEdgeGeometryBucket(
            context2d,
            buffers.incomingDashed[tier],
            palette.edgeIncomingColor,
            incidentWidth,
            [5, 4]
        );
        drawEdgeGeometryBucket(
            context2d,
            buffers.outgoingSolid[tier],
            palette.edgeOutgoingColor,
            incidentWidth,
            []
        );
        drawEdgeGeometryBucket(
            context2d,
            buffers.outgoingDashed[tier],
            palette.edgeOutgoingColor,
            incidentWidth,
            [5, 4]
        );
        drawEdgeGeometryBucket(
            context2d,
            buffers.mutualSolid[tier],
            palette.edgeMutualColor,
            incidentWidth,
            []
        );
        drawEdgeGeometryBucket(
            context2d,
            buffers.mutualDashed[tier],
            palette.edgeMutualColor,
            incidentWidth,
            [5, 4]
        );
    }

    drawEdgeGeometryBucket(
        context2d,
        buffers.pathSolid,
        palette.edgePathColor,
        baseWidth + 1.45,
        []
    );
    drawEdgeGeometryBucket(
        context2d,
        buffers.pathDashed,
        palette.edgePathColor,
        baseWidth + 1.45,
        [6, 4]
    );

    drawArrowBatch(context2d, buffers.normalArrows, normalEdgeColor, arrowLength);
    drawArrowBatch(context2d, buffers.incomingArrows, palette.edgeIncomingColor, arrowLength + 1);
    drawArrowBatch(context2d, buffers.outgoingArrows, palette.edgeOutgoingColor, arrowLength + 1);
    drawArrowBatch(context2d, buffers.mutualArrows, palette.edgeMutualColor, arrowLength + 1);
    drawArrowBatch(context2d, buffers.pathArrows, palette.edgePathColor, arrowLength + 2);

    context2d.restore();
}

/**
 * Draws all visible graph nodes in strict Z-order (dimmed -> normal -> neighbors -> focused)
 * using direct index alignment between `layout.nodes` and `viewModel.nodes`, followed by
 * smooth zoom-faded, priority-sorted, AABB-decluttered labels.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {{
 *   activePath?: GraphPathResult | null,
 *   camera: GraphCamera,
 *   focusNeighbors: Set<string> | null,
 *   focusNodeId: string | null,
 *   hoveredNodeId: string | null,
 *   labelZoomPct?: number,
 *   layout: GraphLayoutState,
 *   palette: Readonly<GraphThemePalette>,
 *   searchHighlightActive?: boolean,
 *   searchMatchSet?: ReadonlySet<string> | null,
 *   selectedNodeId: string | null,
 *   showLabels: boolean,
 *   topHubIds: ReadonlySet<string>,
 *   viewModel: GraphViewModel,
 *   viewport: GraphViewport,
 * }} params Draw parameters.
 */
export function drawNodesAndLabels(context2d, params) {
    const {
        activePath = null,
        camera,
        focusNeighbors,
        focusNodeId,
        hoveredNodeId,
        labelZoomPct = 62,
        layout,
        palette,
        searchHighlightActive = false,
        searchMatchSet = null,
        selectedNodeId,
        showLabels,
        topHubIds,
        viewModel,
        viewport,
    } = params;

    const hasPath = activePath !== null && activePath.nodeSet.size > 0;
    const hasSearchHighlight = searchHighlightActive && searchMatchSet !== null;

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
    const layoutNodes = layout.nodes;
    const viewNodes = viewModel.nodes;
    const aligned = layoutNodes.length === viewNodes.length;

    for (let index = 0; index < layoutNodes.length; index += 1) {
        const layoutNode = layoutNodes[index];
        const candidateView = aligned ? viewNodes[index] : null;
        const viewNode =
            candidateView && candidateView.id === layoutNode.id
                ? candidateView
                : viewModel.nodeById.get(layoutNode.id);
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
        const isPathNode = hasPath && activePath.nodeSet.has(layoutNode.id);
        const isSearchMatch = hasSearchHighlight && searchMatchSet.has(layoutNode.id);
        const isDimmedByFocus = focusNodeId !== null && !isFocused && !isNeighbor && !isPathNode;
        const isDimmedByPath = hasPath && focusNodeId === null && !isPathNode;
        const isDimmedBySearch =
            hasSearchHighlight && !isSearchMatch && !isFocused && !isPathNode;
        const isDimmed = isDimmedByFocus || isDimmedByPath || isDimmedBySearch;

        /** @type {ProjectedNode} */
        const projected = {
            isDimmed,
            isFocused,
            isHovered,
            isNeighbor,
            isPathNode,
            isSearchMatch,
            isSelected,
            layoutNode,
            radiusPx,
            screenX,
            screenY,
            viewNode,
        };

        if (isHovered || isSelected || viewNode.isCenter || isPathNode || isSearchMatch) {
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

        const isEmphasis = isHovered || isSelected || viewNode.isCenter || isPathNode;
        let labelAlpha = 0;
        let priority = viewNode.degree;

        if (isEmphasis) {
            labelAlpha = 1;
            priority = isHovered ? 1200 : isSelected ? 1100 : isPathNode ? 1080 : 1050;
        } else if (isSearchMatch) {
            labelAlpha = 0.96;
            priority = 700 + viewNode.degree;
        } else if (isNeighbor) {
            labelAlpha = 0.94;
            priority = 500 + viewNode.degree;
        } else {
            const isTopHub = topHubIds.has(viewNode.id);
            labelAlpha = computeLabelZoomAlpha(zoom, isTopHub, labelZoomPct);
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

    drawDeclutteredLabels(context2d, labelCandidates, viewport, palette);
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
 * For curved edges, `(fromX, fromY)` is the quadratic control point matching the entry tangent.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {number} fromX Source or curve control point screen X.
 * @param {number} fromY Source or curve control point screen Y.
 * @param {number} targetX Target screen X.
 * @param {number} targetY Target screen Y.
 * @param {number} targetRadiusPx Target screen radius.
 * @param {number} arrowLength Arrowhead length in pixels.
 */
function appendArrowheadSubpath(
    context2d,
    fromX,
    fromY,
    targetX,
    targetY,
    targetRadiusPx,
    arrowLength
) {
    const angle = Math.atan2(targetY - fromY, targetX - fromX);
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
 * Clears one straight/curved edge geometry bucket.
 * @param {EdgeGeometryBucket} bucket Geometry bucket.
 */
function clearGeometryBucket(bucket) {
    bucket.lines.length = 0;
    bucket.curves.length = 0;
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
function computeLabelZoomAlpha(zoom, isTopHub, labelZoomPct = 62) {
    const startZoom = Math.max(0.2, Math.min(1.5, labelZoomPct / 100));
    const hubStartZoom = Math.max(0.16, Math.min(LABEL_HUB_ZOOM_START, startZoom - 0.14));
    const fullZoom = Math.max(LABEL_ZOOM_FULL, startZoom + 0.52);
    if (isTopHub && zoom >= hubStartZoom) {
        return Math.min(0.88, (zoom - hubStartZoom) / 0.42);
    }
    if (zoom < startZoom) {
        return 0;
    }
    return Math.min(0.92, (zoom - startZoom) / Math.max(0.15, fullZoom - startZoom));
}

/**
 * Creates an empty straight + curved edge geometry bucket.
 * @returns {EdgeGeometryBucket}
 */
function createGeometryBucket() {
    return { curves: [], lines: [] };
}

/**
 * Draws one batched arrowhead list in a single fill call.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {Array<number>} coords Flat `[fromX, fromY, tx, ty, targetRadiusPx, ...]` entries.
 * @param {string} fillStyle Resolved fill color.
 * @param {number} arrowLength Arrowhead length in pixels.
 */
function drawArrowBatch(context2d, coords, fillStyle, arrowLength) {
    if (coords.length === 0) {
        return;
    }
    context2d.beginPath();
    context2d.setLineDash([]);
    context2d.fillStyle = fillStyle;
    for (let index = 0; index < coords.length; index += 5) {
        appendArrowheadSubpath(
            context2d,
            coords[index],
            coords[index + 1],
            coords[index + 2],
            coords[index + 3],
            coords[index + 4],
            arrowLength
        );
    }
    context2d.fill();
}

/**
 * Measures, declutters, and renders priority-sorted node title labels.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {Array<LabelCandidate>} labelCandidates Candidate labels.
 * @param {GraphViewport} viewport Viewport dimensions.
 * @param {Readonly<GraphThemePalette>} palette Active theme palette.
 */
function drawDeclutteredLabels(context2d, labelCandidates, viewport, palette) {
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
            context2d.fillRect(item.screenX - pillWidth * 0.5, labelY - 2, pillWidth, pillHeight);
            context2d.fillStyle = palette.text;
        } else {
            context2d.fillStyle = palette.labelColor;
        }
        context2d.fillText(item.label, item.screenX, labelY);
    }
    context2d.restore();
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
 * Strokes one straight + curved edge geometry bucket in a single `stroke()` call.
 * @param {CanvasRenderingContext2D} context2d 2D rendering context.
 * @param {EdgeGeometryBucket} bucket Geometry bucket.
 * @param {string} strokeStyle Resolved stroke color.
 * @param {number} lineWidth Stroke width in CSS pixels.
 * @param {Array<number>} dashPattern Line dash segments (`[]` for solid).
 */
function drawEdgeGeometryBucket(context2d, bucket, strokeStyle, lineWidth, dashPattern) {
    const lines = bucket.lines;
    const curves = bucket.curves;
    if (lines.length === 0 && curves.length === 0) {
        return;
    }
    context2d.beginPath();
    context2d.setLineDash(dashPattern);
    context2d.strokeStyle = strokeStyle;
    context2d.lineWidth = lineWidth;
    for (let index = 0; index < lines.length; index += 4) {
        context2d.moveTo(lines[index], lines[index + 1]);
        context2d.lineTo(lines[index + 2], lines[index + 3]);
    }
    for (let index = 0; index < curves.length; index += 6) {
        context2d.moveTo(curves[index], curves[index + 1]);
        context2d.quadraticCurveTo(
            curves[index + 2],
            curves[index + 3],
            curves[index + 4],
            curves[index + 5]
        );
    }
    context2d.stroke();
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
        isPathNode,
        isSearchMatch,
        isSelected,
        layoutNode,
        radiusPx,
        screenX,
        screenY,
        viewNode,
    } = projected;

    const slotColor = palette.slots[viewNode.colorSlot] ?? palette.nodeFill;
    const isNeutralSlot = viewNode.colorSlot === "neutral";
    const fillTone = (isHovered || isSelected) && isNeutralSlot ? palette.accent : slotColor;

    let nodeAlpha = 1;
    if (isDimmed) {
        nodeAlpha = 0.16;
    } else if (viewNode.isOrphan && !isFocused && !isNeighbor && !isPathNode && !isSearchMatch) {
        nodeAlpha = 0.78;
    }
    context2d.globalAlpha = nodeAlpha;

    if (isPathNode) {
        context2d.setLineDash([]);
        context2d.beginPath();
        context2d.arc(screenX, screenY, radiusPx + 5, 0, Math.PI * 2);
        context2d.strokeStyle = palette.edgePathColor;
        context2d.lineWidth = 2.1;
        context2d.stroke();
    } else if (isSearchMatch) {
        context2d.setLineDash([]);
        context2d.beginPath();
        context2d.arc(screenX, screenY, radiusPx + 3.6, 0, Math.PI * 2);
        context2d.strokeStyle = palette.accent;
        context2d.lineWidth = 1.6;
        context2d.stroke();
    }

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
        context2d.strokeStyle =
            isNeutralSlot && !isHovered && !isSelected ? palette.nodeStubStroke : fillTone;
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

    if (viewNode.validationErrorCount > 0 || viewNode.validationWarningCount > 0) {
        context2d.setLineDash([]);
        context2d.beginPath();
        context2d.arc(
            screenX - radiusPx * 0.72,
            screenY - radiusPx * 0.72,
            2.4,
            0,
            Math.PI * 2
        );
        context2d.fillStyle =
            viewNode.validationErrorCount > 0 ? palette.danger : palette.warn;
        context2d.fill();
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
