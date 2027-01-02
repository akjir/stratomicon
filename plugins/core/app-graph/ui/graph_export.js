// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Zero-dependency XML-escaped SVG and HiDPI Canvas PNG export utilities for the optional Core
 * `app-graph` plugin. Uses deferred `URL.revokeObjectURL` cleanup and safe clipboard fallback.
 */

import { computeNodeScreenRadius } from "./graph_layout.js";
import { buildGraphEdgeKey } from "./graph_path.js";
import { withResolvedAlpha } from "./graph_theme.js";

/** @typedef {import("./graph_layout.js").GraphCamera} GraphCamera */
/** @typedef {import("./graph_layout.js").GraphLayoutState} GraphLayoutState */
/** @typedef {import("./graph_layout.js").GraphViewport} GraphViewport */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_path.js").GraphPathResult} GraphPathResult */
/** @typedef {import("./graph_theme.js").GraphThemePalette} GraphThemePalette */

const BLOB_REVOKE_DELAY_MS = 1000;
const CURVE_OFFSET_MAX_PX = 26;
const CURVE_OFFSET_MIN_PX = 8;
const CURVE_OFFSET_RATIO = 0.14;
const EXPORT_MAX_DIMENSION = 4096;
const SAFE_SVG_COLOR_PATTERN =
    /^(?:none|currentcolor|transparent|#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]{2,32}|var\(--[a-z0-9_-]{1,64}\)|(?:rgb|rgba|hsl|hsla)\([0-9a-z.,%/\s+-]{1,64}\))$/i;

/**
 * Builds a deterministic, strictly XML-escaped SVG 1.1 document string representing the active
 * graph viewport (matching Canvas 2D node shapes, colors, edges, arrowheads, labels, and path).
 * @param {{
 *   activePath?: GraphPathResult | null,
 *   camera: GraphCamera,
 *   edgeOpacityPct?: number,
 *   includeBackground?: boolean,
 *   layout: GraphLayoutState,
 *   palette: Readonly<GraphThemePalette>,
 *   showArrows: boolean,
 *   showLabels: boolean,
 *   viewModel: GraphViewModel,
 *   viewport: GraphViewport,
 * }} options Export snapshot parameters.
 * @returns {string}
 */
export function buildGraphSvgString(options) {
    const {
        activePath = null,
        camera,
        edgeOpacityPct = 72,
        includeBackground = true,
        layout,
        palette,
        showArrows,
        showLabels,
        viewModel,
        viewport,
    } = options;

    const width = Math.max(120, Math.min(EXPORT_MAX_DIMENSION, Math.round(viewport.width || 640)));
    const height = Math.max(120, Math.min(EXPORT_MAX_DIMENSION, Math.round(viewport.height || 360)));
    const halfWidth = width * 0.5;
    const halfHeight = height * 0.5;
    const zoom = Number.isFinite(camera.zoom) ? camera.zoom : 1;
    const camX = Number.isFinite(camera.x) ? camera.x : 0;
    const camY = Number.isFinite(camera.y) ? camera.y : 0;
    const clampedOpacity = Math.max(0.15, Math.min(1, edgeOpacityPct / 100));
    const normalEdgeStroke = withResolvedAlpha(
        palette.edgeColor,
        (palette.theme === "dark" ? 0.45 : 0.55) * clampedOpacity
    );
    const hasPath = activePath !== null && activePath.nodeIds.length > 0;

    /** @type {Array<string>} */
    const lines = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    ];

    if (includeBackground) {
        lines.push(
            `  <rect x="0" y="0" width="${width}" height="${height}" fill="${escapeXmlAttr(sanitizeSvgColor(palette.background))}"/>`
        );
    }

    lines.push('  <g class="graph-edges" fill="none" stroke-linecap="round">');
    for (const edge of layout.edges) {
        const sourceLayout = layout.nodes[edge.sourceIndex];
        const targetLayout = layout.nodes[edge.targetIndex];
        if (!sourceLayout || !targetLayout) {
            continue;
        }
        const sourceX = (sourceLayout.x - camX) * zoom + halfWidth;
        const sourceY = (sourceLayout.y - camY) * zoom + halfHeight;
        const targetX = (targetLayout.x - camX) * zoom + halfWidth;
        const targetY = (targetLayout.y - camY) * zoom + halfHeight;
        if (
            Math.max(sourceX, targetX) < -32 ||
            Math.min(sourceX, targetX) > width + 32 ||
            Math.max(sourceY, targetY) < -32 ||
            Math.min(sourceY, targetY) > height + 32
        ) {
            continue;
        }

        const edgeKey = buildGraphEdgeKey(sourceLayout.id, targetLayout.id);
        const isPathEdge = hasPath && activePath.edgeKeys.has(edgeKey);
        const strokeColor = isPathEdge
            ? sanitizeSvgColor(palette.edgePathColor)
            : hasPath
              ? sanitizeSvgColor(palette.edgeDimmedColor)
              : sanitizeSvgColor(normalEdgeStroke);
        const strokeWidth = isPathEdge ? 2.2 : edge.weight >= 4 ? 1.8 : edge.weight >= 2 ? 1.3 : 0.9;
        const dashAttr =
            !edge.hasInline && edge.hasFieldRef ? ' stroke-dasharray="5 4"' : "";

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
            const controlX = (sourceX + targetX) * 0.5 + (-deltaY / distance) * curveOffset;
            const controlY = (sourceY + targetY) * 0.5 + (deltaX / distance) * curveOffset;
            arrowFromX = controlX;
            arrowFromY = controlY;
            lines.push(
                `    <path d="M ${fmt(sourceX)} ${fmt(sourceY)} Q ${fmt(controlX)} ${fmt(controlY)} ${fmt(targetX)} ${fmt(targetY)}" stroke="${escapeXmlAttr(strokeColor)}" stroke-width="${fmt(strokeWidth)}"${dashAttr}/>`
            );
        } else {
            lines.push(
                `    <line x1="${fmt(sourceX)}" y1="${fmt(sourceY)}" x2="${fmt(targetX)}" y2="${fmt(targetY)}" stroke="${escapeXmlAttr(strokeColor)}" stroke-width="${fmt(strokeWidth)}"${dashAttr}/>`
            );
        }

        if ((showArrows || isPathEdge) && distance > 12) {
            const targetRadiusPx = computeNodeScreenRadius(targetLayout.radius, zoom);
            if (distance > targetRadiusPx + 8) {
                const angle = Math.atan2(targetY - arrowFromY, targetX - arrowFromX);
                const tipX = targetX - Math.cos(angle) * (targetRadiusPx + 2.5);
                const tipY = targetY - Math.sin(angle) * (targetRadiusPx + 2.5);
                const arrowLen = isPathEdge ? 7 : 5.5;
                const spread = 0.42;
                const leftX = tipX - Math.cos(angle - spread) * arrowLen;
                const leftY = tipY - Math.sin(angle - spread) * arrowLen;
                const rightX = tipX - Math.cos(angle + spread) * arrowLen;
                const rightY = tipY - Math.sin(angle + spread) * arrowLen;
                lines.push(
                    `    <polygon points="${fmt(tipX)},${fmt(tipY)} ${fmt(leftX)},${fmt(leftY)} ${fmt(rightX)},${fmt(rightY)}" fill="${escapeXmlAttr(strokeColor)}" stroke="none"/>`
                );
            }
        }
    }
    lines.push("  </g>");

    lines.push('  <g class="graph-nodes">');
    for (let index = 0; index < layout.nodes.length; index += 1) {
        const layoutNode = layout.nodes[index];
        const viewNode = viewModel.nodeById.get(layoutNode.id);
        if (!viewNode) {
            continue;
        }
        const screenX = (layoutNode.x - camX) * zoom + halfWidth;
        const screenY = (layoutNode.y - camY) * zoom + halfHeight;
        const radiusPx = computeNodeScreenRadius(layoutNode.radius, zoom);
        if (
            screenX + radiusPx + 40 < 0 ||
            screenX - radiusPx - 40 > width ||
            screenY + radiusPx + 40 < 0 ||
            screenY - radiusPx - 40 > height
        ) {
            continue;
        }

        const isPathNode = hasPath && activePath.nodeSet.has(viewNode.id);
        const opacity = hasPath && !isPathNode ? 0.25 : viewNode.isOrphan ? 0.8 : 1;
        const fillTone = sanitizeSvgColor(palette.slots[viewNode.colorSlot] ?? palette.nodeFill);

        if (isPathNode) {
            lines.push(
                `    <circle cx="${fmt(screenX)}" cy="${fmt(screenY)}" r="${fmt(radiusPx + 4)}" fill="none" stroke="${escapeXmlAttr(sanitizeSvgColor(palette.edgePathColor))}" stroke-width="2"/>`
            );
        }

        if (viewNode.isOrphan) {
            const halfSpan = radiusPx * 1.14;
            const points = `${fmt(screenX)},${fmt(screenY - halfSpan)} ${fmt(screenX + halfSpan)},${fmt(screenY)} ${fmt(screenX)},${fmt(screenY + halfSpan)} ${fmt(screenX - halfSpan)},${fmt(screenY)}`;
            if (viewNode.isStub) {
                lines.push(
                    `    <polygon points="${points}" fill="${escapeXmlAttr(sanitizeSvgColor(palette.nodeStubFill))}" stroke="${escapeXmlAttr(fillTone)}" stroke-width="1.3" stroke-dasharray="4 3" opacity="${fmt(opacity)}"/>`
                );
            } else {
                lines.push(
                    `    <polygon points="${points}" fill="${escapeXmlAttr(fillTone)}" opacity="${fmt(opacity)}"/>`
                );
            }
        } else if (viewNode.isStub) {
            lines.push(
                `    <circle cx="${fmt(screenX)}" cy="${fmt(screenY)}" r="${fmt(radiusPx)}" fill="${escapeXmlAttr(sanitizeSvgColor(palette.nodeStubFill))}" stroke="${escapeXmlAttr(fillTone)}" stroke-width="1.3" stroke-dasharray="4 3" opacity="${fmt(opacity)}"/>`
            );
        } else {
            lines.push(
                `    <circle cx="${fmt(screenX)}" cy="${fmt(screenY)}" r="${fmt(radiusPx)}" fill="${escapeXmlAttr(fillTone)}" opacity="${fmt(opacity)}"/>`
            );
        }
    }
    lines.push("  </g>");

    if (showLabels) {
        const safeFont = escapeXmlAttr(sanitizeSvgFontFamily(palette.fontSans));
        const labelFill = escapeXmlAttr(sanitizeSvgColor(palette.labelColor));
        lines.push(
            `  <g class="graph-labels" font-family="${safeFont}" font-size="11.5" text-anchor="middle" fill="${labelFill}">`
        );
        for (const layoutNode of layout.nodes) {
            const viewNode = viewModel.nodeById.get(layoutNode.id);
            if (!viewNode) {
                continue;
            }
            const screenX = (layoutNode.x - camX) * zoom + halfWidth;
            const screenY = (layoutNode.y - camY) * zoom + halfHeight;
            const radiusPx = computeNodeScreenRadius(layoutNode.radius, zoom);
            if (
                screenX < -24 ||
                screenX > width + 24 ||
                screenY < -24 ||
                screenY > height + 24
            ) {
                continue;
            }
            if (hasPath && !activePath.nodeSet.has(viewNode.id)) {
                continue;
            }
            const labelY = screenY + radiusPx + 14;
            lines.push(
                `    <text x="${fmt(screenX)}" y="${fmt(labelY)}">${escapeXmlText(viewNode.displayLabel)}</text>`
            );
        }
        lines.push("  </g>");
    }

    lines.push("</svg>\n");
    return lines.join("\n");
}

/**
 * Formats a safe timestamped export filename (`stratomicon-graph-YYYYMMDD-HHMMSS.<ext>`).
 * @param {"png" | "svg"} extension File extension.
 * @param {Date} [now] Optional clock override for deterministic tests.
 * @returns {string}
 */
export function buildGraphExportFileName(extension, now = new Date()) {
    const pad = (value) => String(value).padStart(2, "0");
    const stamp =
        `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
        `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
    return `stratomicon-graph-${stamp}.${extension}`;
}

/**
 * Triggers a PNG download of the active graph canvas with themed background fill.
 * @param {{
 *   canvasElement: HTMLCanvasElement,
 *   documentObject: Document,
 *   edgeCount?: number,
 *   globalObject: StratomiconGlobalObject & Record<string, any>,
 *   log?: Readonly<PluginLogApi> | null,
 *   nodeCount?: number,
 *   onRegisterCleanup?: (cleanup: () => void) => void,
 *   palette: Readonly<GraphThemePalette>,
 *   shell: Readonly<ShellPluginApi>,
 * }} options PNG export dependencies.
 * @returns {Promise<boolean>}
 */
export async function exportGraphAsPng(options) {
    const {
        canvasElement,
        documentObject,
        edgeCount = 0,
        globalObject,
        log = null,
        nodeCount = 0,
        onRegisterCleanup = null,
        palette,
        shell,
    } = options;
    if (!canvasElement || canvasElement.width <= 0 || canvasElement.height <= 0) {
        shell.notify("No graph content to export.", "info");
        return false;
    }

    const startedAtMs = readExportMonotonicMs(globalObject);
    const fileName = buildGraphExportFileName("png");
    const urlApi = globalObject?.URL;
    const exportCanvas = buildCompositePngCanvas(canvasElement, documentObject, palette);
    const isTemporaryComposite = exportCanvas !== canvasElement;
    let failureReason = "unavailable";

    try {
        if (
            typeof exportCanvas.toBlob === "function" &&
            typeof urlApi?.createObjectURL === "function" &&
            typeof urlApi?.revokeObjectURL === "function"
        ) {
            const blob = await new Promise((resolve) => {
                try {
                    exportCanvas.toBlob((result) => resolve(result ?? null), "image/png");
                } catch {
                    failureReason = "to_blob_threw";
                    resolve(null);
                }
            });
            if (blob) {
                const downloaded = triggerBlobDownload(
                    documentObject,
                    globalObject,
                    blob,
                    fileName,
                    onRegisterCleanup
                );
                if (downloaded) {
                    emitExportTrace(log, "png", startedAtMs, globalObject, nodeCount, edgeCount);
                    shell.notify(`Exported ${fileName}.`, "success");
                    return true;
                }
                failureReason = "blob_download_failed";
            } else if (failureReason === "unavailable") {
                failureReason = "empty_blob";
            }
        }

        if (typeof exportCanvas.toDataURL === "function") {
            try {
                const dataUrl = exportCanvas.toDataURL("image/png");
                if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/png")) {
                    triggerAnchorClick(documentObject, dataUrl, fileName);
                    emitExportTrace(log, "png", startedAtMs, globalObject, nodeCount, edgeCount);
                    shell.notify(`Exported ${fileName}.`, "success");
                    return true;
                }
                failureReason = "invalid_data_url";
            } catch {
                failureReason = "to_data_url_threw";
            }
        }
    } finally {
        if (isTemporaryComposite) {
            exportCanvas.width = 0;
            exportCanvas.height = 0;
        }
    }

    emitExportLog(log, "png", failureReason);
    shell.notify("PNG export is unavailable in this environment.", "warn");
    return false;
}

/**
 * Triggers an SVG download of the active graph snapshot, falling back to clipboard text copy
 * when Blob download APIs are unavailable.
 * @param {{
 *   activePath?: GraphPathResult | null,
 *   camera: GraphCamera,
 *   documentObject: Document,
 *   edgeOpacityPct?: number,
 *   globalObject: StratomiconGlobalObject & Record<string, any>,
 *   includeBackground?: boolean,
 *   layout: GraphLayoutState,
 *   log?: Readonly<PluginLogApi> | null,
 *   onRegisterCleanup?: (cleanup: () => void) => void,
 *   palette: Readonly<GraphThemePalette>,
 *   shell: Readonly<ShellPluginApi>,
 *   showArrows: boolean,
 *   showLabels: boolean,
 *   viewModel: GraphViewModel,
 *   viewport: GraphViewport,
 * }} options SVG export dependencies.
 * @returns {Promise<boolean>}
 */
export async function exportGraphAsSvg(options) {
    const {
        documentObject,
        globalObject,
        log = null,
        onRegisterCleanup = null,
        shell,
    } = options;
    if (!options.viewModel || options.viewModel.nodes.length === 0) {
        shell.notify("No graph content to export.", "info");
        return false;
    }

    const startedAtMs = readExportMonotonicMs(globalObject);
    const nodeCount = options.viewModel.nodes.length;
    const edgeCount = options.viewModel.edges.length;
    const svgText = buildGraphSvgString(options);
    const fileName = buildGraphExportFileName("svg");
    const BlobCtor = globalObject?.Blob;
    let failureReason = "unavailable";

    if (typeof BlobCtor === "function") {
        try {
            const blob = new BlobCtor([svgText], { type: "image/svg+xml;charset=utf-8" });
            if (
                triggerBlobDownload(
                    documentObject,
                    globalObject,
                    blob,
                    fileName,
                    onRegisterCleanup
                )
            ) {
                emitExportTrace(log, "svg", startedAtMs, globalObject, nodeCount, edgeCount);
                shell.notify(`Exported ${fileName}.`, "success");
                return true;
            }
            failureReason = "blob_download_failed";
        } catch {
            failureReason = "blob_create_failed";
        }
    }

    if (typeof shell.copyText === "function") {
        try {
            const copied = await shell.copyText(svgText);
            if (copied) {
                emitExportTrace(log, "svg", startedAtMs, globalObject, nodeCount, edgeCount);
                shell.notify("Copied graph SVG to clipboard.", "info");
                return true;
            }
            failureReason = "clipboard_rejected";
        } catch {
            failureReason = "clipboard_threw";
        }
    }

    emitExportLog(log, "svg", failureReason);
    shell.notify("SVG export is unavailable in this environment.", "warn");
    return false;
}

function buildCompositePngCanvas(sourceCanvas, documentObject, palette) {
    const scale = Math.min(
        1,
        EXPORT_MAX_DIMENSION / Math.max(1, sourceCanvas.width),
        EXPORT_MAX_DIMENSION / Math.max(1, sourceCanvas.height)
    );
    const targetWidth = Math.max(1, Math.round(sourceCanvas.width * scale));
    const targetHeight = Math.max(1, Math.round(sourceCanvas.height * scale));
    const composite = documentObject.createElement("canvas");
    composite.width = targetWidth;
    composite.height = targetHeight;
    const context2d =
        typeof composite.getContext === "function" ? composite.getContext("2d") : null;
    if (context2d && typeof context2d.drawImage === "function") {
        context2d.fillStyle = palette.background;
        context2d.fillRect(0, 0, targetWidth, targetHeight);
        context2d.drawImage(sourceCanvas, 0, 0, targetWidth, targetHeight);
        return composite;
    }
    composite.width = 0;
    composite.height = 0;
    return sourceCanvas;
}

function emitExportLog(log, format, reason) {
    const warn = log?.warn;
    if (typeof warn !== "function") {
        return;
    }
    try {
        void Promise.resolve(
            warn.call(log, "graph.export_failed", { format, reason }, "Graph export failed.")
        ).catch(() => {});
    } catch {
        // Isolate logging errors from export fallback handling.
    }
}

function escapeXmlAttr(value) {
    return escapeXmlText(value);
}

function escapeXmlText(value) {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function fmt(value) {
    return Number.isFinite(value) ? (Math.round(value * 100) / 100).toString() : "0";
}

function sanitizeSvgColor(rawColor) {
    if (typeof rawColor !== "string") {
        return "currentColor";
    }
    const trimmed = rawColor.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > 96 ||
        /url\s*\(/i.test(trimmed) ||
        !SAFE_SVG_COLOR_PATTERN.test(trimmed)
    ) {
        return "currentColor";
    }
    return trimmed;
}

function sanitizeSvgFontFamily(rawFont) {
    if (typeof rawFont !== "string") {
        return "sans-serif";
    }
    const cleaned = rawFont.replace(/[\u0000-\u001F\u007F<>"]/g, "").trim();
    return cleaned.length > 0 ? cleaned.slice(0, 128) : "sans-serif";
}

function emitExportTrace(log, format, startedAtMs, globalObject, nodeCount, edgeCount) {
    const trace = log?.trace;
    if (typeof trace !== "function") {
        return;
    }
    try {
        void Promise.resolve(
            trace.call(
                log,
                "graph.export",
                {
                    duration_ms: Math.max(0, Math.round(readExportMonotonicMs(globalObject) - startedAtMs)),
                    edge_count: edgeCount,
                    format,
                    node_count: nodeCount,
                },
                null
            )
        ).catch(() => {});
    } catch {
        // Isolate trace logging errors from export flow.
    }
}

function readExportMonotonicMs(globalObject) {
    const perfNow = globalObject?.performance?.now;
    if (typeof perfNow === "function") {
        return perfNow.call(globalObject.performance);
    }
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

function triggerAnchorClick(documentObject, href, fileName) {
    const anchor = documentObject.createElement("a");
    anchor.href = href;
    anchor.download = fileName;
    const body = documentObject.body ?? null;
    if (body && typeof body.appendChild === "function") {
        body.appendChild(anchor);
    }
    try {
        anchor.click?.();
    } finally {
        if (typeof anchor.remove === "function") {
            anchor.remove();
        } else if (body && typeof body.removeChild === "function") {
            try {
                body.removeChild(anchor);
            } catch {
                // Anchor was not attached to body.
            }
        }
    }
}

function triggerBlobDownload(
    documentObject,
    globalObject,
    blob,
    fileName,
    onRegisterCleanup = null
) {
    const urlApi = globalObject?.URL;
    if (
        typeof urlApi?.createObjectURL !== "function" ||
        typeof urlApi?.revokeObjectURL !== "function"
    ) {
        return false;
    }
    try {
        const blobUrl = urlApi.createObjectURL(blob);
        triggerAnchorClick(documentObject, blobUrl, fileName);
        let revoked = false;
        /** @type {unknown} */
        let timerId = null;
        const revokeBlobUrl = () => {
            if (revoked) {
                return;
            }
            revoked = true;
            timerId = null;
            try {
                urlApi.revokeObjectURL(blobUrl);
            } catch {
                // Ignore already-revoked URLs or torn-down globals.
            }
        };
        const scheduleHost =
            typeof globalObject?.setTimeout === "function"
                ? globalObject
                : typeof setTimeout === "function"
                  ? globalThis
                  : null;
        const clearHost =
            typeof globalObject?.clearTimeout === "function"
                ? globalObject
                : typeof clearTimeout === "function"
                  ? globalThis
                  : null;
        if (scheduleHost !== null) {
            timerId = scheduleHost.setTimeout(revokeBlobUrl, BLOB_REVOKE_DELAY_MS);
            if (
                scheduleHost === globalThis &&
                typeof timerId === "object" &&
                timerId !== null &&
                typeof (/** @type {{ unref?: () => void }} */ (timerId)).unref === "function"
            ) {
                /** @type {{ unref: () => void }} */ (timerId).unref();
            }
            if (typeof onRegisterCleanup === "function") {
                onRegisterCleanup(() => {
                    if (timerId !== null) {
                        const activeId = timerId;
                        timerId = null;
                        try {
                            clearHost?.clearTimeout?.(/** @type {any} */ (activeId));
                        } catch {
                            // Ignore timer host mismatch on disposal.
                        }
                    }
                    revokeBlobUrl();
                });
            }
        } else {
            revokeBlobUrl();
        }
        return true;
    } catch {
        return false;
    }
}
