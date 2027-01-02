// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Deterministic Canvas 2D vector annotation, privacy pixelation mosaic, crop preview,
 * selection handles, and lossless full-resolution PNG exporter for `app-media`.
 */

import {
    DEFAULT_ANNOTATION_STROKE_WIDTH,
    DEFAULT_REDACT_BLOCK_SIZE,
    buildEightBoxHandles,
    clampCropRect,
    computeLayerBounds,
    estimateTextBoxMetrics,
    getSelectionHandles,
    resolveCurvedArrowControlPoint,
} from "./image_annotator_model.js";
import { decodeBase64ToBytes } from "./media_model.js";
import { clampCanvasExportDimensions } from "./media_security.js";

const HIGHLIGHTER_ALPHA = 0.36;
const MAX_REDACT_SAMPLE_DIMENSION = 2048;
const MAX_REDACT_SAMPLE_PIXELS = MAX_REDACT_SAMPLE_DIMENSION * MAX_REDACT_SAMPLE_DIMENSION;
const SELECTION_ACCENT = "#5e9ff8";

/** @type {WeakMap<Document, HTMLCanvasElement>} */
const REDACT_SCRATCH_CANVASES = new WeakMap();

/**
 * Renders the source image, all vector annotations, and active crop into a full-resolution
 * lossless PNG `Uint8Array`, zeroing the temporary export canvas immediately after encoding.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLImageElement} sourceImage Loaded source image element.
 * @param {{ crop: import("./image_annotator_model.js").ImageRect | null, layers: ReadonlyArray<import("./image_annotator_model.js").AnnotationLayer> }} docState Active annotation state.
 * @param {{ globalObject?: StratomiconGlobalObject }} [options] Optional global scope.
 * @returns {Promise<Uint8Array | null>}
 */
export async function exportAnnotatedPngBytes(documentObject, sourceImage, docState, options = {}) {
    const naturalWidth = Math.round(Number(sourceImage?.naturalWidth ?? 0));
    const naturalHeight = Math.round(Number(sourceImage?.naturalHeight ?? 0));
    if (naturalWidth <= 0 || naturalHeight <= 0) {
        return null;
    }
    const crop = clampCropRect(docState.crop, naturalWidth, naturalHeight);
    const outWidth = crop ? crop.width : naturalWidth;
    const outHeight = crop ? crop.height : naturalHeight;
    const exportBounds = clampCanvasExportDimensions(outWidth, outHeight);
    if (exportBounds === null) {
        return null;
    }

    const canvas = documentObject.createElement("canvas");
    try {
        canvas.width = exportBounds.width;
        canvas.height = exportBounds.height;
        const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
        if (!ctx || typeof ctx.drawImage !== "function") {
            return null;
        }
        ctx.save();
        if (exportBounds.clamped) {
            ctx.scale(exportBounds.width / outWidth, exportBounds.height / outHeight);
        }
        if (crop) {
            ctx.drawImage(
                sourceImage,
                crop.x,
                crop.y,
                crop.width,
                crop.height,
                0,
                0,
                outWidth,
                outHeight
            );
            ctx.save();
            ctx.translate(-crop.x, -crop.y);
            renderLayersOnContext(ctx, docState.layers, {
                documentObject,
                naturalHeight,
                naturalWidth,
                sourceImage,
            });
            ctx.restore();
        } else {
            ctx.drawImage(sourceImage, 0, 0, naturalWidth, naturalHeight);
            renderLayersOnContext(ctx, docState.layers, {
                documentObject,
                naturalHeight,
                naturalWidth,
                sourceImage,
            });
        }
        ctx.restore();
        return await extractCanvasPngBytes(canvas, options.globalObject ?? globalThis);
    } finally {
        canvas.width = 0;
        canvas.height = 0;
        releaseAnnotatorScratchCanvas(documentObject);
    }
}

/**
 * Releases and zeroes any reusable redaction scratch `<canvas>` associated with `documentObject`.
 * @param {Document | null | undefined} documentObject Owning document.
 */
export function releaseAnnotatorScratchCanvas(documentObject) {
    if (!documentObject) {
        return;
    }
    const scratch = REDACT_SCRATCH_CANVASES.get(documentObject);
    if (!scratch) {
        return;
    }
    REDACT_SCRATCH_CANVASES.delete(documentObject);
    scratch.width = 0;
    scratch.height = 0;
}

/**
 * Renders the live interactive annotation overlay canvas (all vector layers, optional preview
 * draft layer, active selection box/handles, and optional crop scrim/handles).
 * @param {CanvasRenderingContext2D} ctx Overlay 2D rendering context.
 * @param {{
 *   activeTool: import("./image_annotator_model.js").AnnotationTool,
 *   crop: import("./image_annotator_model.js").ImageRect | null,
 *   documentObject: Document,
 *   draftCrop: import("./image_annotator_model.js").ImageRect | null,
 *   draftLayer: import("./image_annotator_model.js").AnnotationLayer | null,
 *   layers: ReadonlyArray<import("./image_annotator_model.js").AnnotationLayer>,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   scaleX: number,
 *   scaleY: number,
 *   selectedLayerId: string | null,
 *   sourceImage: HTMLImageElement | null,
 * }} state Render inputs.
 */
export function renderAnnotationOverlay(ctx, state) {
    const canvasWidth = ctx.canvas?.width ?? 0;
    const canvasHeight = ctx.canvas?.height ?? 0;
    if (canvasWidth <= 0 || canvasHeight <= 0 || state.scaleX <= 0 || state.scaleY <= 0) {
        return;
    }
    ctx.clearRect(0, 0, canvasWidth, canvasHeight);
    ctx.save();
    ctx.scale(state.scaleX, state.scaleY);

    renderLayersOnContext(ctx, state.layers, {
        documentObject: state.documentObject,
        naturalHeight: state.naturalHeight,
        naturalWidth: state.naturalWidth,
        sourceImage: state.sourceImage,
    });
    if (state.draftLayer !== null) {
        renderSingleLayer(ctx, state.draftLayer, {
            documentObject: state.documentObject,
            naturalHeight: state.naturalHeight,
            naturalWidth: state.naturalWidth,
            sourceImage: state.sourceImage,
        });
    }

    const invScale = 1 / Math.max(0.05, Math.min(state.scaleX, state.scaleY));
    const effectiveCrop = state.draftCrop ?? state.crop;
    if (effectiveCrop !== null) {
        drawCropOverlay(ctx, effectiveCrop, state.naturalWidth, state.naturalHeight, invScale, {
            showHandles: state.activeTool === "crop" || state.draftCrop !== null,
        });
    }

    if (state.selectedLayerId !== null && state.activeTool === "select") {
        const selected = state.layers.find((item) => item.id === state.selectedLayerId) ?? null;
        if (selected !== null) {
            drawSelectionChrome(ctx, selected, invScale);
        }
    }

    ctx.restore();
}

/**
 * Renders an ordered list of vector annotation layers onto `ctx` in natural image coordinates.
 * @param {CanvasRenderingContext2D} ctx Target 2D context.
 * @param {ReadonlyArray<import("./image_annotator_model.js").AnnotationLayer>} layers Layers bottom to top.
 * @param {{ documentObject?: Document | null, naturalHeight: number, naturalWidth: number, sourceImage?: HTMLImageElement | null }} env Source image metadata.
 */
export function renderLayersOnContext(ctx, layers, env) {
    for (const layer of layers) {
        renderSingleLayer(ctx, layer, env);
    }
}

function drawArrowhead(ctx, tipX, tipY, angle, headLength) {
    const spread = Math.PI / 6.5;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(
        tipX - headLength * Math.cos(angle - spread),
        tipY - headLength * Math.sin(angle - spread)
    );
    ctx.lineTo(
        tipX - headLength * Math.cos(angle + spread),
        tipY - headLength * Math.sin(angle + spread)
    );
    ctx.closePath();
    ctx.fill();
}

function drawArrowLayer(ctx, layer) {
    const x1 = layer.x1 ?? 0;
    const y1 = layer.y1 ?? 0;
    const x2 = layer.x2 ?? 0;
    const y2 = layer.y2 ?? 0;
    const strokeWidth = Math.max(1, Number(layer.strokeWidth ?? DEFAULT_ANNOTATION_STROKE_WIDTH));
    const headLength = Math.max(12, strokeWidth * 3.8);

    ctx.save();
    ctx.strokeStyle = layer.color;
    ctx.fillStyle = layer.color;
    ctx.lineWidth = strokeWidth;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (layer.style === "curved") {
        const ctrl = resolveCurvedArrowControlPoint(layer);
        const endAngle = Math.atan2(y2 - ctrl.y, x2 - ctrl.x);
        const shaftEndX = x2 - Math.cos(endAngle) * (headLength * 0.65);
        const shaftEndY = y2 - Math.sin(endAngle) * (headLength * 0.65);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(ctrl.x, ctrl.y, shaftEndX, shaftEndY);
        ctx.stroke();
        drawArrowhead(ctx, x2, y2, endAngle, headLength);
    } else {
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const startInset = layer.style === "double" ? headLength * 0.65 : 0;
        const endInset = headLength * 0.65;
        const length = Math.hypot(x2 - x1, y2 - y1);
        const sx = length > startInset + endInset ? x1 + Math.cos(angle) * startInset : x1;
        const sy = length > startInset + endInset ? y1 + Math.sin(angle) * startInset : y1;
        const ex = length > startInset + endInset ? x2 - Math.cos(angle) * endInset : x2;
        const ey = length > startInset + endInset ? y2 - Math.sin(angle) * endInset : y2;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        drawArrowhead(ctx, x2, y2, angle, headLength);
        if (layer.style === "double") {
            drawArrowhead(ctx, x1, y1, angle + Math.PI, headLength);
        }
    }
    ctx.restore();
}

function drawCropOverlay(ctx, crop, naturalWidth, naturalHeight, invScale, options) {
    ctx.save();
    ctx.fillStyle = "rgba(10, 14, 20, 0.56)";
    ctx.fillRect(0, 0, naturalWidth, crop.y);
    ctx.fillRect(0, crop.y + crop.height, naturalWidth, Math.max(0, naturalHeight - crop.y - crop.height));
    ctx.fillRect(0, crop.y, crop.x, crop.height);
    ctx.fillRect(
        crop.x + crop.width,
        crop.y,
        Math.max(0, naturalWidth - crop.x - crop.width),
        crop.height
    );

    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5 * invScale;
    ctx.setLineDash([6 * invScale, 4 * invScale]);
    ctx.strokeRect(crop.x, crop.y, crop.width, crop.height);
    ctx.setLineDash([]);

    if (options.showHandles) {
        const handles = buildEightBoxHandles(crop);
        drawHandleDots(ctx, handles, invScale);
    }
    ctx.restore();
}

function drawEllipseLayer(ctx, layer) {
    const x = layer.x ?? 0;
    const y = layer.y ?? 0;
    const w = Math.max(1, layer.width ?? 1);
    const h = Math.max(1, layer.height ?? 1);
    const strokeWidth = Math.max(1, Number(layer.strokeWidth ?? DEFAULT_ANNOTATION_STROKE_WIDTH));
    ctx.save();
    ctx.strokeStyle = layer.color;
    ctx.fillStyle = layer.color;
    ctx.lineWidth = strokeWidth;
    ctx.beginPath();
    if (typeof ctx.ellipse === "function") {
        ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    } else {
        ctx.rect(x, y, w, h);
    }
    if (layer.filled) {
        ctx.globalAlpha = 0.24;
        ctx.fill();
        ctx.globalAlpha = 1;
    }
    ctx.stroke();
    ctx.restore();
}

function drawFreehandLayer(ctx, layer, isHighlighter) {
    const points = Array.isArray(layer.points) ? layer.points : [];
    if (points.length === 0) {
        return;
    }
    const baseStroke = Math.max(1, Number(layer.strokeWidth ?? DEFAULT_ANNOTATION_STROKE_WIDTH));
    const width = isHighlighter ? Math.max(14, baseStroke * 4.2) : baseStroke;

    ctx.save();
    ctx.strokeStyle = layer.color;
    ctx.fillStyle = layer.color;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (isHighlighter) {
        ctx.globalAlpha = HIGHLIGHTER_ALPHA;
    }
    if (points.length === 1) {
        ctx.beginPath();
        ctx.arc(points[0].x, points[0].y, width / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        return;
    }
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length - 1; index += 1) {
        const midX = (points[index].x + points[index + 1].x) / 2;
        const midY = (points[index].y + points[index + 1].y) / 2;
        ctx.quadraticCurveTo(points[index].x, points[index].y, midX, midY);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
    ctx.restore();
}

function drawHandleDots(ctx, handles, invScale) {
    const radius = 4.5 * invScale;
    ctx.save();
    for (const handle of handles) {
        ctx.beginPath();
        ctx.arc(handle.x, handle.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.lineWidth = 1.8 * invScale;
        ctx.strokeStyle = SELECTION_ACCENT;
        ctx.stroke();
    }
    ctx.restore();
}

function drawLineLayer(ctx, layer) {
    const strokeWidth = Math.max(1, Number(layer.strokeWidth ?? DEFAULT_ANNOTATION_STROKE_WIDTH));
    ctx.save();
    ctx.strokeStyle = layer.color;
    ctx.lineWidth = strokeWidth;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(layer.x1 ?? 0, layer.y1 ?? 0);
    ctx.lineTo(layer.x2 ?? 0, layer.y2 ?? 0);
    ctx.stroke();
    ctx.restore();
}

function drawMarkerLayer(ctx, layer) {
    const x = layer.x ?? 0;
    const y = layer.y ?? 0;
    const radius = Math.max(12, Number(layer.size ?? 16));
    const label = String(layer.number ?? 1);
    const inkColor = layer.color;
    const textColor = isLightColor(inkColor) ? "#111827" : "#ffffff";

    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = inkColor;
    ctx.fill();
    ctx.lineWidth = Math.max(2, radius * 0.14);
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();

    ctx.fillStyle = textColor;
    ctx.font = `700 ${Math.round(radius * 1.05)}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x, y + 0.5);
    ctx.restore();
}

function drawRectLayer(ctx, layer) {
    const x = layer.x ?? 0;
    const y = layer.y ?? 0;
    const w = Math.max(1, layer.width ?? 1);
    const h = Math.max(1, layer.height ?? 1);
    const radius = Math.max(0, Math.min(Number(layer.cornerRadius ?? 4), Math.min(w, h) / 2));
    const strokeWidth = Math.max(1, Number(layer.strokeWidth ?? DEFAULT_ANNOTATION_STROKE_WIDTH));

    ctx.save();
    ctx.strokeStyle = layer.color;
    ctx.fillStyle = layer.color;
    ctx.lineWidth = strokeWidth;
    ctx.lineJoin = "round";
    traceRoundedRectPath(ctx, x, y, w, h, radius);
    if (layer.filled) {
        ctx.globalAlpha = 0.24;
        ctx.fill();
        ctx.globalAlpha = 1;
    }
    ctx.stroke();
    ctx.restore();
}

function drawRedactLayer(ctx, layer, env) {
    const x = Math.max(0, Math.round(layer.x ?? 0));
    const y = Math.max(0, Math.round(layer.y ?? 0));
    const w = Math.max(1, Math.round(layer.width ?? 1));
    const h = Math.max(1, Math.round(layer.height ?? 1));
    const blockSize = Math.max(6, Math.round(Number(layer.blockSize ?? DEFAULT_REDACT_BLOCK_SIZE)));

    ctx.save();
    if (layer.style === "solid") {
        ctx.fillStyle = layer.color || "#111827";
        ctx.fillRect(x, y, w, h);
        ctx.restore();
        return;
    }

    // Pixelated mosaic redaction: downsample region from sourceImage into a reusable bounded
    // offscreen scratch canvas and upscale with imageSmoothingEnabled = false.
    const doc = env.documentObject;
    const sourceImage = env.sourceImage;
    if (
        doc &&
        sourceImage &&
        env.naturalWidth > 0 &&
        env.naturalHeight > 0 &&
        typeof doc.createElement === "function"
    ) {
        const sampleBounds = clampCanvasExportDimensions(
            Math.max(1, Math.ceil(w / blockSize)),
            Math.max(1, Math.ceil(h / blockSize)),
            MAX_REDACT_SAMPLE_DIMENSION,
            MAX_REDACT_SAMPLE_PIXELS
        );
        if (sampleBounds !== null) {
            let sampleCanvas = REDACT_SCRATCH_CANVASES.get(doc) ?? null;
            if (sampleCanvas === null) {
                sampleCanvas = doc.createElement("canvas");
                REDACT_SCRATCH_CANVASES.set(doc, sampleCanvas);
            }
            try {
                if (sampleCanvas.width !== sampleBounds.width) {
                    sampleCanvas.width = sampleBounds.width;
                }
                if (sampleCanvas.height !== sampleBounds.height) {
                    sampleCanvas.height = sampleBounds.height;
                }
                const sampleCtx =
                    typeof sampleCanvas.getContext === "function"
                        ? sampleCanvas.getContext("2d")
                        : null;
                if (sampleCtx && typeof sampleCtx.drawImage === "function") {
                    sampleCtx.clearRect?.(0, 0, sampleBounds.width, sampleBounds.height);
                    sampleCtx.drawImage(
                        sourceImage,
                        x,
                        y,
                        w,
                        h,
                        0,
                        0,
                        sampleBounds.width,
                        sampleBounds.height
                    );
                    const prevSmoothing = ctx.imageSmoothingEnabled;
                    ctx.imageSmoothingEnabled = false;
                    ctx.drawImage(
                        sampleCanvas,
                        0,
                        0,
                        sampleBounds.width,
                        sampleBounds.height,
                        x,
                        y,
                        w,
                        h
                    );
                    ctx.imageSmoothingEnabled = prevSmoothing;
                    ctx.restore();
                    return;
                }
            } catch {
                // Fall through to deterministic opaque mosaic grid when canvas sampling is mocked/blocked.
            }
        }
    }

    // Deterministic mosaic fallback for synthetic test environments without real image decoding.
    for (let row = 0; row < h; row += blockSize) {
        for (let col = 0; col < w; col += blockSize) {
            const hash = ((row * 31 + col * 17) ^ 0x5a) & 3;
            ctx.fillStyle =
                hash === 0 ? "#1f2937" : hash === 1 ? "#374151" : hash === 2 ? "#4b5563" : "#111827";
            ctx.fillRect(x + col, y + row, Math.min(blockSize, w - col), Math.min(blockSize, h - row));
        }
    }
    ctx.restore();
}

function drawSelectionChrome(ctx, layer, invScale) {
    const handles = getSelectionHandles(layer);
    ctx.save();
    if (layer.type !== "line" && layer.type !== "arrow") {
        const bounds = computeLayerBounds(layer);
        const pad = 4 * invScale;
        ctx.strokeStyle = SELECTION_ACCENT;
        ctx.lineWidth = 1.5 * invScale;
        ctx.setLineDash([5 * invScale, 3 * invScale]);
        ctx.strokeRect(
            bounds.x - pad,
            bounds.y - pad,
            bounds.width + pad * 2,
            bounds.height + pad * 2
        );
        ctx.setLineDash([]);
    }
    if (handles.length > 0) {
        drawHandleDots(ctx, handles, invScale);
    }
    ctx.restore();
}

function drawTextLayer(ctx, layer) {
    const metrics = estimateTextBoxMetrics(layer);
    const x = layer.x ?? 0;
    const y = layer.y ?? 0;
    const fontSize = metrics.fontSize;
    const style = layer.style ?? "pill";

    ctx.save();
    ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";

    let measuredWidth = metrics.width;
    if (typeof ctx.measureText === "function") {
        let maxLineW = fontSize;
        for (const line of metrics.lines) {
            const width = Number(ctx.measureText(line).width ?? 0);
            if (Number.isFinite(width) && width > maxLineW) {
                maxLineW = width;
            }
        }
        measuredWidth = Math.ceil(maxLineW) + metrics.paddingX * 2;
    }

    if (style === "pill") {
        traceRoundedRectPath(ctx, x, y, measuredWidth, metrics.height, Math.round(fontSize * 0.35));
        ctx.fillStyle = "#fffbeb";
        ctx.fill();
        ctx.lineWidth = Math.max(1.5, fontSize * 0.08);
        ctx.strokeStyle = layer.color;
        ctx.stroke();
    }

    for (let index = 0; index < metrics.lines.length; index += 1) {
        const line = metrics.lines[index];
        const lineX = x + metrics.paddingX;
        const lineY = y + metrics.paddingY + index * metrics.lineHeight;
        if (style === "outlined") {
            ctx.lineWidth = Math.max(3, fontSize * 0.18);
            ctx.lineJoin = "round";
            ctx.strokeStyle = isLightColor(layer.color) ? "#111827" : "#ffffff";
            ctx.strokeText(line, lineX, lineY);
        }
        ctx.fillStyle = style === "pill" && isLightColor(layer.color) ? "#111827" : layer.color;
        ctx.fillText(line, lineX, lineY);
    }
    ctx.restore();
}

async function extractCanvasPngBytes(canvas, globalObject) {
    if (typeof canvas.toBlob === "function") {
        const blob = await new Promise((resolve) => {
            canvas.toBlob((result) => resolve(result), "image/png");
        });
        if (blob && typeof blob.arrayBuffer === "function") {
            return new Uint8Array(await blob.arrayBuffer());
        }
    }
    if (typeof canvas.toDataURL === "function") {
        const dataUrl = canvas.toDataURL("image/png");
        const prefix = "data:image/png;base64,";
        if (typeof dataUrl === "string" && dataUrl.startsWith(prefix)) {
            return decodeBase64ToBytes(dataUrl.slice(prefix.length), globalObject);
        }
    }
    return null;
}

function isLightColor(hex) {
    if (typeof hex !== "string" || hex.length !== 7 || hex[0] !== "#") {
        return false;
    }
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    return 0.299 * r + 0.587 * g + 0.114 * b > 186;
}

function renderSingleLayer(ctx, layer, env) {
    switch (layer.type) {
        case "arrow":
            drawArrowLayer(ctx, layer);
            return;
        case "line":
            drawLineLayer(ctx, layer);
            return;
        case "rect":
            drawRectLayer(ctx, layer);
            return;
        case "ellipse":
            drawEllipseLayer(ctx, layer);
            return;
        case "freehand":
            drawFreehandLayer(ctx, layer, false);
            return;
        case "highlighter":
            drawFreehandLayer(ctx, layer, true);
            return;
        case "marker":
            drawMarkerLayer(ctx, layer);
            return;
        case "text":
            drawTextLayer(ctx, layer);
            return;
        case "redact":
            drawRedactLayer(ctx, layer, env);
            return;
        default:
            return;
    }
}

function traceRoundedRectPath(ctx, x, y, w, h, radius) {
    ctx.beginPath();
    if (radius <= 0) {
        ctx.rect(x, y, w, h);
        return;
    }
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
}
