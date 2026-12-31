// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure non-destructive vector annotation data model, geometry, hit-testing, undo/redo history,
 * and collision-safe sibling copy naming for `app-media`'s image viewer annotator.
 *
 * All layer and crop coordinates are stored in natural source image pixels so zoom/fit viewport
 * transforms never distort markup and final PNG exports render at native resolution.
 */

import {
    extractFileName,
    extractParentFolder,
    isValidPathSegment,
    splitStemExtension,
} from "./media_model.js";

export const ANNOTATION_COLOR_PRESETS = Object.freeze([
    "#ff375f",
    "#ff9f0a",
    "#ffd60a",
    "#30d158",
    "#0a84ff",
    "#bf5af2",
    "#111827",
    "#ffffff",
]);

export const ANNOTATION_STROKE_WIDTHS = Object.freeze([2, 4, 6, 10]);

export const ANNOTATION_TOOLS = Object.freeze([
    "select",
    "arrow",
    "line",
    "rect",
    "ellipse",
    "freehand",
    "highlighter",
    "marker",
    "text",
    "redact",
    "crop",
]);

/** @type {ReadonlyArray<ArrowStyle>} */
export const ARROW_STYLES = Object.freeze(["standard", "curved", "double"]);
export const DEFAULT_ANNOTATION_COLOR = ANNOTATION_COLOR_PRESETS[0];
export const DEFAULT_ANNOTATION_FONT_SIZE = 20;
export const DEFAULT_ANNOTATION_STROKE_WIDTH = 4;
export const DEFAULT_REDACT_BLOCK_SIZE = 12;
export const MAX_ANNOTATION_HISTORY = 100;
export const MAX_ANNOTATION_LAYERS = 256;
export const MAX_FREEHAND_POINTS = 4096;
export const MIN_CROP_EDGE_PX = 8;
export const MIN_SHAPE_EDGE_PX = 2;
/** @type {ReadonlyArray<RedactStyle>} */
export const REDACT_STYLES = Object.freeze(["pixelate", "solid"]);
/** @type {ReadonlyArray<TextStyle>} */
export const TEXT_STYLES = Object.freeze(["pill", "outlined", "plain"]);

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/**
 * @typedef {"select" | "arrow" | "line" | "rect" | "ellipse" | "freehand" | "highlighter" | "marker" | "text" | "redact" | "crop"} AnnotationTool
 * @typedef {"standard" | "curved" | "double"} ArrowStyle
 * @typedef {"pixelate" | "solid"} RedactStyle
 * @typedef {"pill" | "outlined" | "plain"} TextStyle
 * @typedef {{ x: number, y: number, width: number, height: number }} ImageRect
 * @typedef {{ id: string, x: number, y: number }} AnnotationHandle
 * @typedef {{
 *   blockSize?: number,
 *   color: string,
 *   cornerRadius?: number,
 *   cx?: number,
 *   cy?: number,
 *   filled?: boolean,
 *   fontSize?: number,
 *   height?: number,
 *   id: string,
 *   number?: number,
 *   points?: Array<{ x: number, y: number }>,
 *   size?: number,
 *   strokeWidth?: number,
 *   style?: string,
 *   text?: string,
 *   type: "arrow" | "line" | "rect" | "ellipse" | "freehand" | "highlighter" | "marker" | "text" | "redact",
 *   width?: number,
 *   x?: number,
 *   x1?: number,
 *   x2?: number,
 *   y?: number,
 *   y1?: number,
 *   y2?: number,
 * }} AnnotationLayer
 */

/**
 * Builds a collision-free vault-relative `.png` path sitting right next to `sourceRelativePath`
 * (`<parent>/<stem>-annotated.png`, `<stem>-annotated-2.png`, ...) without overwriting the original.
 * @param {Iterable<string>} existingPaths Currently known vault-relative file paths.
 * @param {string} sourceRelativePath Source vault-relative image path.
 * @returns {string}
 */
export function buildAnnotatedCopyPath(existingPaths, sourceRelativePath) {
    const knownLower = new Set();
    for (const entry of existingPaths ?? []) {
        if (typeof entry === "string") {
            knownLower.add(entry.toLowerCase());
        }
    }
    const parentFolder = extractParentFolder(sourceRelativePath);
    const { stem } = splitStemExtension(extractFileName(sourceRelativePath));
    const safeStem = isValidPathSegment(stem) ? stem : "image";
    const baseStem = safeStem.endsWith("-annotated") ? safeStem : `${safeStem}-annotated`;
    const joinPath = (fileName) => (parentFolder.length > 0 ? `${parentFolder}/${fileName}` : fileName);

    const initial = joinPath(`${baseStem}.png`);
    if (!knownLower.has(initial.toLowerCase())) {
        return initial;
    }
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
        const candidate = joinPath(`${baseStem}-${suffix}.png`);
        if (!knownLower.has(candidate.toLowerCase())) {
            return candidate;
        }
    }
    return joinPath(`${baseStem}-${Date.now()}.png`);
}

/**
 * Returns the 8 corner and edge resize handles around an image rectangle (used for boxes & crop).
 * @param {ImageRect} rect Target rectangle in image pixel space.
 * @returns {Array<AnnotationHandle>}
 */
export function buildEightBoxHandles(rect) {
    const midX = rect.x + rect.width / 2;
    const midY = rect.y + rect.height / 2;
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    return [
        { id: "nw", x: rect.x, y: rect.y },
        { id: "n", x: midX, y: rect.y },
        { id: "ne", x: right, y: rect.y },
        { id: "e", x: right, y: midY },
        { id: "se", x: right, y: bottom },
        { id: "s", x: midX, y: bottom },
        { id: "sw", x: rect.x, y: bottom },
        { id: "w", x: rect.x, y: midY },
    ];
}

/**
 * Clamps a candidate crop rectangle to integer bounds inside `[0..imageWidth] x [0..imageHeight]`.
 * Returns `null` when the resulting area is smaller than `MIN_CROP_EDGE_PX`.
 * @param {ImageRect | null | undefined} rect Candidate crop rectangle.
 * @param {number} imageWidth Natural source image width.
 * @param {number} imageHeight Natural source image height.
 * @returns {ImageRect | null}
 */
export function clampCropRect(rect, imageWidth, imageHeight) {
    if (!rect || !Number.isFinite(imageWidth) || !Number.isFinite(imageHeight)) {
        return null;
    }
    const maxW = Math.floor(imageWidth);
    const maxH = Math.floor(imageHeight);
    if (maxW < MIN_CROP_EDGE_PX || maxH < MIN_CROP_EDGE_PX) {
        return null;
    }
    const rawLeft = clampNumber(Math.round(rect.x), 0, maxW);
    const rawTop = clampNumber(Math.round(rect.y), 0, maxH);
    const rawRight = clampNumber(Math.round(rect.x + rect.width), 0, maxW);
    const rawBottom = clampNumber(Math.round(rect.y + rect.height), 0, maxH);
    const left = Math.min(rawLeft, rawRight);
    const top = Math.min(rawTop, rawBottom);
    const width = Math.abs(rawRight - rawLeft);
    const height = Math.abs(rawBottom - rawTop);
    if (width < MIN_CROP_EDGE_PX || height < MIN_CROP_EDGE_PX) {
        return null;
    }
    return { height, width, x: left, y: top };
}

/**
 * Computes the axis-aligned bounding box in natural image pixels for any annotation layer.
 * @param {AnnotationLayer} layer Target annotation layer.
 * @returns {ImageRect}
 */
export function computeLayerBounds(layer) {
    if (layer.type === "arrow" || layer.type === "line") {
        const xs = [layer.x1 ?? 0, layer.x2 ?? 0];
        const ys = [layer.y1 ?? 0, layer.y2 ?? 0];
        if (typeof layer.cx === "number" && typeof layer.cy === "number") {
            xs.push(layer.cx);
            ys.push(layer.cy);
        }
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        return {
            height: Math.max(1, maxY - minY),
            width: Math.max(1, maxX - minX),
            x: minX,
            y: minY,
        };
    }
    if (layer.type === "freehand" || layer.type === "highlighter") {
        const points = Array.isArray(layer.points) ? layer.points : [];
        if (points.length === 0) {
            return { height: 1, width: 1, x: 0, y: 0 };
        }
        let minX = points[0].x;
        let maxX = points[0].x;
        let minY = points[0].y;
        let maxY = points[0].y;
        for (const point of points) {
            if (point.x < minX) minX = point.x;
            if (point.x > maxX) maxX = point.x;
            if (point.y < minY) minY = point.y;
            if (point.y > maxY) maxY = point.y;
        }
        return {
            height: Math.max(1, maxY - minY),
            width: Math.max(1, maxX - minX),
            x: minX,
            y: minY,
        };
    }
    if (layer.type === "marker") {
        const radius = Math.max(10, Number(layer.size ?? 16));
        return {
            height: radius * 2,
            width: radius * 2,
            x: (layer.x ?? 0) - radius,
            y: (layer.y ?? 0) - radius,
        };
    }
    if (layer.type === "text") {
        const metrics = estimateTextBoxMetrics(layer);
        return {
            height: metrics.height,
            width: metrics.width,
            x: layer.x ?? 0,
            y: layer.y ?? 0,
        };
    }
    return {
        height: Math.max(1, Number(layer.height ?? 1)),
        width: Math.max(1, Number(layer.width ?? 1)),
        x: Number(layer.x ?? 0),
        y: Number(layer.y ?? 0),
    };
}

/**
 * Snaps endpoint `(x2, y2)` relative to `(x1, y1)` onto the nearest 45-degree increment.
 * @param {number} x1 Start X coordinate.
 * @param {number} y1 Start Y coordinate.
 * @param {number} x2 Raw end X coordinate.
 * @param {number} y2 Raw end Y coordinate.
 * @returns {{ x: number, y: number }}
 */
export function constrainLineAngle(x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.hypot(dx, dy);
    if (length <= 0) {
        return { x: x1, y: y1 };
    }
    const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    return {
        x: Math.round(x1 + Math.cos(snappedAngle) * length),
        y: Math.round(y1 + Math.sin(snappedAngle) * length),
    };
}

/**
 * Constrains a drag gesture from `(x1, y1)` to `(x2, y2)` into a 1:1 square rectangle.
 * @param {number} x1 Anchor X coordinate.
 * @param {number} y1 Anchor Y coordinate.
 * @param {number} x2 Drag X coordinate.
 * @param {number} y2 Drag Y coordinate.
 * @returns {ImageRect}
 */
export function constrainSquareRect(x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const edge = Math.max(Math.abs(dx), Math.abs(dy));
    const endX = x1 + (dx >= 0 ? edge : -edge);
    const endY = y1 + (dy >= 0 ? edge : -edge);
    return normalizeRect(x1, y1, endX, endY);
}

/**
 * Creates a mutable non-destructive annotation document with bounded undo/redo history.
 * @returns {{
 *   addLayer: (layerSpec: Omit<AnnotationLayer, "id">) => AnnotationLayer | null,
 *   canRedo: () => boolean,
 *   canUndo: () => boolean,
 *   clearAll: () => boolean,
 *   commitSnapshot: () => void,
 *   deleteLayer: (layerId: string) => boolean,
 *   duplicateSelected: (layerId: string, imageWidth: number, imageHeight: number) => AnnotationLayer | null,
 *   getCrop: () => ImageRect | null,
 *   getLayerById: (layerId: string | null) => AnnotationLayer | null,
 *   getLayers: () => ReadonlyArray<AnnotationLayer>,
 *   getNextMarkerNumber: () => number,
 *   isDirty: () => boolean,
 *   markClean: () => void,
 *   redo: () => boolean,
 *   replaceLayer: (layerId: string, updater: (layer: AnnotationLayer) => AnnotationLayer, options?: { recordHistory?: boolean }) => AnnotationLayer | null,
 *   reset: () => void,
 *   setCrop: (rect: ImageRect | null, imageWidth: number, imageHeight: number, options?: { recordHistory?: boolean }) => ImageRect | null,
 *   undo: () => boolean,
 * }}
 */
export function createAnnotationDocument() {
    /** @type {Array<AnnotationLayer>} */
    let layers = [];
    /** @type {ImageRect | null} */
    let crop = null;
    let nextMarkerNumber = 1;
    let layerIdCounter = 0;
    let dirty = false;

    /** @type {Array<{ crop: ImageRect | null, layers: Array<AnnotationLayer>, nextMarkerNumber: number }>} */
    let history = [cloneSnapshot([], null, 1)];
    let historyIndex = 0;

    const recordHistory = () => {
        const snap = cloneSnapshot(layers, crop, nextMarkerNumber);
        if (historyIndex < history.length - 1) {
            history = history.slice(0, historyIndex + 1);
        }
        history.push(snap);
        if (history.length > MAX_ANNOTATION_HISTORY) {
            history.shift();
        }
        historyIndex = history.length - 1;
        dirty = true;
    };

    const applySnapshot = (snapshot) => {
        layers = cloneLayers(snapshot.layers);
        crop = snapshot.crop ? { ...snapshot.crop } : null;
        nextMarkerNumber = snapshot.nextMarkerNumber;
        dirty = historyIndex > 0 || layers.length > 0 || crop !== null;
    };

    return {
        addLayer(layerSpec) {
            if (layers.length >= MAX_ANNOTATION_LAYERS) {
                return null;
            }
            layerIdCounter += 1;
            /** @type {AnnotationLayer} */
            const created = /** @type {AnnotationLayer} */ ({
                ...cloneLayer(/** @type {AnnotationLayer} */ ({ ...layerSpec, id: `ann-${layerIdCounter}` })),
                color: normalizeAnnotationColor(layerSpec.color),
                id: `ann-${layerIdCounter}`,
            });
            if (created.type === "marker") {
                const assigned =
                    typeof created.number === "number" && Number.isInteger(created.number) && created.number > 0
                        ? created.number
                        : nextMarkerNumber;
                created.number = assigned;
                nextMarkerNumber = Math.max(nextMarkerNumber, assigned + 1);
            }
            layers.push(created);
            recordHistory();
            return created;
        },
        canRedo: () => historyIndex < history.length - 1,
        canUndo: () => historyIndex > 0,
        clearAll() {
            if (layers.length === 0 && crop === null) {
                return false;
            }
            layers = [];
            crop = null;
            nextMarkerNumber = 1;
            recordHistory();
            return true;
        },
        commitSnapshot() {
            recordHistory();
        },
        deleteLayer(layerId) {
            const index = layers.findIndex((item) => item.id === layerId);
            if (index < 0) {
                return false;
            }
            layers.splice(index, 1);
            recordHistory();
            return true;
        },
        duplicateSelected(layerId, imageWidth, imageHeight) {
            const existing = layers.find((item) => item.id === layerId);
            if (!existing || layers.length >= MAX_ANNOTATION_LAYERS) {
                return null;
            }
            const cloned = duplicateLayerGeometry(existing, imageWidth, imageHeight);
            if (cloned.type === "marker") {
                cloned.number = nextMarkerNumber;
                nextMarkerNumber += 1;
            }
            layerIdCounter += 1;
            cloned.id = `ann-${layerIdCounter}`;
            layers.push(cloned);
            recordHistory();
            return cloned;
        },
        getCrop: () => (crop ? { ...crop } : null),
        getLayerById: (layerId) =>
            typeof layerId === "string" ? (layers.find((item) => item.id === layerId) ?? null) : null,
        getLayers: () => layers,
        getNextMarkerNumber: () => nextMarkerNumber,
        isDirty: () => dirty,
        markClean() {
            dirty = false;
        },
        redo() {
            if (historyIndex >= history.length - 1) {
                return false;
            }
            historyIndex += 1;
            applySnapshot(history[historyIndex]);
            return true;
        },
        replaceLayer(layerId, updater, options = {}) {
            const index = layers.findIndex((item) => item.id === layerId);
            if (index < 0) {
                return null;
            }
            const updated = updater(cloneLayer(layers[index]));
            updated.id = layerId;
            updated.color = normalizeAnnotationColor(updated.color);
            layers[index] = updated;
            if (options.recordHistory !== false) {
                recordHistory();
            } else {
                dirty = true;
            }
            return updated;
        },
        reset() {
            layers = [];
            crop = null;
            nextMarkerNumber = 1;
            dirty = false;
            history = [cloneSnapshot([], null, 1)];
            historyIndex = 0;
        },
        setCrop(rect, imageWidth, imageHeight, options = {}) {
            crop = rect === null ? null : clampCropRect(rect, imageWidth, imageHeight);
            if (options.recordHistory !== false) {
                recordHistory();
            } else {
                dirty = true;
            }
            return crop ? { ...crop } : null;
        },
        undo() {
            if (historyIndex <= 0) {
                return false;
            }
            historyIndex -= 1;
            applySnapshot(history[historyIndex]);
            return true;
        },
    };
}

/**
 * Estimates bounding width and height of a text annotation in natural image pixels.
 * @param {AnnotationLayer} layer Text annotation layer.
 * @returns {{ fontSize: number, height: number, lineHeight: number, lines: Array<string>, paddingX: number, paddingY: number, width: number }}
 */
export function estimateTextBoxMetrics(layer) {
    const fontSize = Math.max(12, Math.min(96, Math.round(Number(layer.fontSize ?? DEFAULT_ANNOTATION_FONT_SIZE))));
    const rawText = typeof layer.text === "string" && layer.text.length > 0 ? layer.text : "Text";
    const lines = rawText.split(/\r?\n/);
    const lineHeight = Math.round(fontSize * 1.32);
    const maxChars = lines.reduce((longest, line) => Math.max(longest, line.length), 1);
    const paddingX = layer.style === "pill" ? Math.round(fontSize * 0.55) : 4;
    const paddingY = layer.style === "pill" ? Math.round(fontSize * 0.35) : 3;
    const width = Math.max(fontSize * 2, Math.ceil(maxChars * fontSize * 0.62) + paddingX * 2);
    const height = lines.length * lineHeight + paddingY * 2;
    return { fontSize, height, lineHeight, lines, paddingX, paddingY, width };
}

/**
 * Returns interactive drag handles for a selected annotation layer (endpoints + bend for arrows,
 * 8 corner/edge handles for box shapes, empty array for markers/text/freehand).
 * @param {AnnotationLayer} layer Selected annotation layer.
 * @returns {Array<AnnotationHandle>}
 */
export function getSelectionHandles(layer) {
    if (layer.type === "line") {
        return [
            { id: "start", x: layer.x1 ?? 0, y: layer.y1 ?? 0 },
            { id: "end", x: layer.x2 ?? 0, y: layer.y2 ?? 0 },
        ];
    }
    if (layer.type === "arrow") {
        const handles = [
            { id: "start", x: layer.x1 ?? 0, y: layer.y1 ?? 0 },
            { id: "end", x: layer.x2 ?? 0, y: layer.y2 ?? 0 },
        ];
        if (layer.style === "curved") {
            const mid = resolveCurvedArrowControlPoint(layer);
            handles.push({ id: "curve", x: mid.x, y: mid.y });
        }
        return handles;
    }
    if (layer.type === "rect" || layer.type === "ellipse" || layer.type === "redact") {
        return buildEightBoxHandles(computeLayerBounds(layer));
    }
    return [];
}

/**
 * Tests whether `(imageX, imageY)` hits any interactive handle in `handles` within `tolerancePx`.
 * @param {ReadonlyArray<AnnotationHandle>} handles Candidate handles.
 * @param {number} imageX Pointer X in image pixels.
 * @param {number} imageY Pointer Y in image pixels.
 * @param {number} [tolerancePx] Hit radius in image pixels.
 * @returns {AnnotationHandle | null}
 */
export function hitTestHandleList(handles, imageX, imageY, tolerancePx = 10) {
    const radius = Math.max(6, tolerancePx);
    for (const handle of handles) {
        if (Math.hypot(imageX - handle.x, imageY - handle.y) <= radius) {
            return handle;
        }
    }
    return null;
}

/**
 * Returns the topmost layer in `layers` hit by `(imageX, imageY)` within `tolerancePx`, or `null`.
 * @param {ReadonlyArray<AnnotationLayer>} layers Ordered annotation layers (bottom to top).
 * @param {number} imageX Pointer X in image pixels.
 * @param {number} imageY Pointer Y in image pixels.
 * @param {number} [tolerancePx] Hit tolerance in image pixels.
 * @returns {AnnotationLayer | null}
 */
export function hitTestLayer(layers, imageX, imageY, tolerancePx = 8) {
    for (let index = layers.length - 1; index >= 0; index -= 1) {
        const layer = layers[index];
        if (isPointOnLayer(layer, imageX, imageY, tolerancePx)) {
            return layer;
        }
    }
    return null;
}

/**
 * Validates and normalizes an annotation ink hex color (`#rrggbb`).
 * @param {unknown} value Candidate color string.
 * @returns {string}
 */
export function normalizeAnnotationColor(value) {
    if (typeof value === "string" && HEX_COLOR_PATTERN.test(value.trim())) {
        return value.trim().toLowerCase();
    }
    return DEFAULT_ANNOTATION_COLOR;
}

/**
 * Normalizes any two opposite corner points into a non-negative `{ x, y, width, height }` rect.
 * @param {number} x1 First X coordinate.
 * @param {number} y1 First Y coordinate.
 * @param {number} x2 Second X coordinate.
 * @param {number} y2 Second Y coordinate.
 * @returns {ImageRect}
 */
export function normalizeRect(x1, y1, x2, y2) {
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    return {
        height: Math.abs(y2 - y1),
        width: Math.abs(x2 - x1),
        x,
        y,
    };
}

/**
 * Returns the active control point `(cx, cy)` for a curved arrow, defaulting to an offset midpoint.
 * @param {AnnotationLayer} layer Arrow annotation layer.
 * @returns {{ x: number, y: number }}
 */
export function resolveCurvedArrowControlPoint(layer) {
    if (typeof layer.cx === "number" && typeof layer.cy === "number") {
        return { x: layer.cx, y: layer.cy };
    }
    const x1 = layer.x1 ?? 0;
    const y1 = layer.y1 ?? 0;
    const x2 = layer.x2 ?? 0;
    const y2 = layer.y2 ?? 0;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1) {
        return { x: midX, y: midY };
    }
    const offset = Math.min(48, len * 0.2);
    return {
        x: midX - (dy / len) * offset,
        y: midY + (dx / len) * offset,
    };
}

/**
 * Applies a handle drag to a box rectangle (`nw`, `n`, `ne`, `e`, `se`, `s`, `sw`, `w`).
 * @param {ImageRect} rect Original rectangle.
 * @param {string} handleId Active handle identifier.
 * @param {number} imageX Pointer X in image pixels.
 * @param {number} imageY Pointer Y in image pixels.
 * @param {boolean} [lockAspect] When true, preserves original aspect ratio on corner handles.
 * @returns {ImageRect}
 */
export function resizeRectByHandle(rect, handleId, imageX, imageY, lockAspect = false) {
    let left = rect.x;
    let top = rect.y;
    let right = rect.x + rect.width;
    let bottom = rect.y + rect.height;

    if (handleId.includes("w")) left = imageX;
    if (handleId.includes("e")) right = imageX;
    if (handleId.includes("n")) top = imageY;
    if (handleId.includes("s")) bottom = imageY;

    if (lockAspect && handleId.length === 2 && rect.width > 0 && rect.height > 0) {
        const aspect = rect.width / rect.height;
        const rawW = Math.abs(right - left);
        const rawH = Math.abs(bottom - top);
        if (rawW / aspect >= rawH) {
            const targetH = rawW / aspect;
            if (handleId.includes("n")) {
                top = bottom - targetH;
            } else {
                bottom = top + targetH;
            }
        } else {
            const targetW = rawH * aspect;
            if (handleId.includes("w")) {
                left = right - targetW;
            } else {
                right = left + targetW;
            }
        }
    }

    const next = normalizeRect(left, top, right, bottom);
    return {
        height: Math.max(MIN_SHAPE_EDGE_PX, next.height),
        width: Math.max(MIN_SHAPE_EDGE_PX, next.width),
        x: next.x,
        y: next.y,
    };
}

/**
 * Returns a new layer updated by dragging `handleId` to `(imageX, imageY)`.
 * @param {AnnotationLayer} layer Original annotation layer.
 * @param {string} handleId Active handle identifier.
 * @param {number} imageX Target X coordinate in image pixels.
 * @param {number} imageY Target Y coordinate in image pixels.
 * @param {boolean} [shiftKey] True when Shift modifier is held.
 * @returns {AnnotationLayer}
 */
export function resizeLayerByHandle(layer, handleId, imageX, imageY, shiftKey = false) {
    const next = cloneLayer(layer);
    if (next.type === "arrow" || next.type === "line") {
        if (handleId === "start") {
            const pt = shiftKey
                ? constrainLineAngle(next.x2 ?? 0, next.y2 ?? 0, imageX, imageY)
                : { x: imageX, y: imageY };
            next.x1 = pt.x;
            next.y1 = pt.y;
        } else if (handleId === "end") {
            const pt = shiftKey
                ? constrainLineAngle(next.x1 ?? 0, next.y1 ?? 0, imageX, imageY)
                : { x: imageX, y: imageY };
            next.x2 = pt.x;
            next.y2 = pt.y;
        } else if (handleId === "curve" && next.type === "arrow") {
            next.cx = imageX;
            next.cy = imageY;
        }
        return next;
    }
    if (next.type === "rect" || next.type === "ellipse" || next.type === "redact") {
        const resized = resizeRectByHandle(
            computeLayerBounds(next),
            handleId,
            imageX,
            imageY,
            shiftKey
        );
        next.x = resized.x;
        next.y = resized.y;
        next.width = resized.width;
        next.height = resized.height;
        return next;
    }
    return next;
}

/**
 * Translates any annotation layer by `(dx, dy)` in natural image pixels.
 * @param {AnnotationLayer} layer Source layer.
 * @param {number} dx Horizontal delta in image pixels.
 * @param {number} dy Vertical delta in image pixels.
 * @returns {AnnotationLayer}
 */
export function translateLayer(layer, dx, dy) {
    const next = cloneLayer(layer);
    if (next.type === "arrow" || next.type === "line") {
        next.x1 = (next.x1 ?? 0) + dx;
        next.y1 = (next.y1 ?? 0) + dy;
        next.x2 = (next.x2 ?? 0) + dx;
        next.y2 = (next.y2 ?? 0) + dy;
        if (typeof next.cx === "number" && typeof next.cy === "number") {
            next.cx += dx;
            next.cy += dy;
        }
        return next;
    }
    if (next.type === "freehand" || next.type === "highlighter") {
        next.points = (next.points ?? []).map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
        return next;
    }
    next.x = (next.x ?? 0) + dx;
    next.y = (next.y ?? 0) + dy;
    return next;
}

function clampNumber(value, minValue, maxValue) {
    return Math.min(maxValue, Math.max(minValue, value));
}

function cloneLayer(layer) {
    const copy = { ...layer };
    if (Array.isArray(layer.points)) {
        copy.points = layer.points.map((pt) => ({ x: pt.x, y: pt.y }));
    }
    return copy;
}

function cloneLayers(layers) {
    return layers.map(cloneLayer);
}

function cloneSnapshot(layers, crop, nextMarkerNumber) {
    return {
        crop: crop ? { ...crop } : null,
        layers: cloneLayers(layers),
        nextMarkerNumber,
    };
}

function distancePointToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 0.0001) {
        return Math.hypot(px - x1, py - y1);
    }
    const t = clampNumber(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function duplicateLayerGeometry(layer, imageWidth, imageHeight) {
    const bounds = computeLayerBounds(layer);
    const offset = 18;
    const dx = bounds.x + bounds.width + offset <= imageWidth ? offset : -offset;
    const dy = bounds.y + bounds.height + offset <= imageHeight ? offset : -offset;
    return translateLayer(layer, dx, dy);
}

function isPointOnLayer(layer, imageX, imageY, tolerancePx) {
    const strokePad = Math.max(tolerancePx, Number(layer.strokeWidth ?? DEFAULT_ANNOTATION_STROKE_WIDTH));
    if (layer.type === "line") {
        return (
            distancePointToSegment(
                imageX,
                imageY,
                layer.x1 ?? 0,
                layer.y1 ?? 0,
                layer.x2 ?? 0,
                layer.y2 ?? 0
            ) <= strokePad
        );
    }
    if (layer.type === "arrow") {
        if (layer.style === "curved") {
            const ctrl = resolveCurvedArrowControlPoint(layer);
            let prevX = layer.x1 ?? 0;
            let prevY = layer.y1 ?? 0;
            for (let step = 1; step <= 12; step += 1) {
                const t = step / 12;
                const inv = 1 - t;
                const curX = inv * inv * (layer.x1 ?? 0) + 2 * inv * t * ctrl.x + t * t * (layer.x2 ?? 0);
                const curY = inv * inv * (layer.y1 ?? 0) + 2 * inv * t * ctrl.y + t * t * (layer.y2 ?? 0);
                if (distancePointToSegment(imageX, imageY, prevX, prevY, curX, curY) <= strokePad) {
                    return true;
                }
                prevX = curX;
                prevY = curY;
            }
            return false;
        }
        return (
            distancePointToSegment(
                imageX,
                imageY,
                layer.x1 ?? 0,
                layer.y1 ?? 0,
                layer.x2 ?? 0,
                layer.y2 ?? 0
            ) <= strokePad
        );
    }
    if (layer.type === "freehand" || layer.type === "highlighter") {
        const points = layer.points ?? [];
        const pad = layer.type === "highlighter" ? Math.max(strokePad, Number(layer.strokeWidth ?? 16) * 1.4) : strokePad;
        if (points.length === 1) {
            return Math.hypot(imageX - points[0].x, imageY - points[0].y) <= pad;
        }
        for (let index = 1; index < points.length; index += 1) {
            if (
                distancePointToSegment(
                    imageX,
                    imageY,
                    points[index - 1].x,
                    points[index - 1].y,
                    points[index].x,
                    points[index].y
                ) <= pad
            ) {
                return true;
            }
        }
        return false;
    }
    if (layer.type === "marker") {
        const radius = Math.max(12, Number(layer.size ?? 16));
        return Math.hypot(imageX - (layer.x ?? 0), imageY - (layer.y ?? 0)) <= radius + tolerancePx * 0.5;
    }
    if (layer.type === "text" || layer.type === "redact") {
        const bounds = computeLayerBounds(layer);
        return (
            imageX >= bounds.x - tolerancePx &&
            imageX <= bounds.x + bounds.width + tolerancePx &&
            imageY >= bounds.y - tolerancePx &&
            imageY <= bounds.y + bounds.height + tolerancePx
        );
    }
    if (layer.type === "rect") {
        const bounds = computeLayerBounds(layer);
        const insideOuter =
            imageX >= bounds.x - strokePad &&
            imageX <= bounds.x + bounds.width + strokePad &&
            imageY >= bounds.y - strokePad &&
            imageY <= bounds.y + bounds.height + strokePad;
        if (!insideOuter) {
            return false;
        }
        if (layer.filled) {
            return true;
        }
        const insideInner =
            imageX > bounds.x + strokePad &&
            imageX < bounds.x + bounds.width - strokePad &&
            imageY > bounds.y + strokePad &&
            imageY < bounds.y + bounds.height - strokePad;
        return !insideInner;
    }
    if (layer.type === "ellipse") {
        const bounds = computeLayerBounds(layer);
        const rx = Math.max(1, bounds.width / 2);
        const ry = Math.max(1, bounds.height / 2);
        const cx = bounds.x + rx;
        const cy = bounds.y + ry;
        const normOuter =
            ((imageX - cx) / (rx + strokePad)) ** 2 + ((imageY - cy) / (ry + strokePad)) ** 2;
        if (normOuter > 1) {
            return false;
        }
        if (layer.filled) {
            return true;
        }
        const innerRx = Math.max(0.5, rx - strokePad);
        const innerRy = Math.max(0.5, ry - strokePad);
        if (rx <= strokePad || ry <= strokePad) {
            return true;
        }
        const normInner = ((imageX - cx) / innerRx) ** 2 + ((imageY - cy) / innerRy) ** 2;
        return normInner >= 1;
    }
    return false;
}
