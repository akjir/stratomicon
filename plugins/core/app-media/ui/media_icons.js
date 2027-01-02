// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Monochrome safe-DOM SVG icon shapes and factory for Stratomicon's optional Core `app-media`
 * plugin. Delegates to `context.ui.dom.createSvgIcon` when available and falls back cleanly
 * to namespaced SVG DOM nodes without HTML sinks.
 */

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** @type {Readonly<Record<string, ReadonlyArray<readonly [string, Readonly<Record<string, string>>]>>>} */
const MEDIA_ICON_SHAPES = /** @type {any} */ (Object.freeze({
    "ab-loop": Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M4 16V8l4 8V8" })]),
        Object.freeze(["path", Object.freeze({ d: "M14 8h3a2 2 0 0 1 0 4h-3V8Z" })]),
        Object.freeze(["path", Object.freeze({ d: "M14 12h3.5a2 2 0 0 1 0 4H14v-4Z" })]),
    ]),
    "app-fullscreen": Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "16", rx: "2", width: "18", x: "3", y: "4" })]),
        Object.freeze(["polyline", Object.freeze({ points: "7 11 7 8 10 8" })]),
        Object.freeze(["polyline", Object.freeze({ points: "17 13 17 16 14 16" })]),
    ]),
    annotate: Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M12 20h9" })]),
        Object.freeze(["path", Object.freeze({ d: "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" })]),
    ]),
    arrow: Object.freeze([
        Object.freeze(["line", Object.freeze({ x1: "5", x2: "19", y1: "19", y2: "5" })]),
        Object.freeze(["polyline", Object.freeze({ points: "9 5 19 5 19 15" })]),
    ]),
    audio: Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M9 18V5l12-2v13" })]),
        Object.freeze(["circle", Object.freeze({ cx: "6", cy: "18", r: "3" })]),
        Object.freeze(["circle", Object.freeze({ cx: "18", cy: "16", r: "3" })]),
    ]),
    backdrop: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "16", rx: "2", width: "16", x: "4", y: "4" })]),
        Object.freeze(["path", Object.freeze({ d: "M12 4v16" })]),
        Object.freeze(["path", Object.freeze({ d: "M12 8h8" })]),
        Object.freeze(["path", Object.freeze({ d: "M12 12h8" })]),
        Object.freeze(["path", Object.freeze({ d: "M12 16h8" })]),
    ]),
    camera: Object.freeze([
        Object.freeze([
            "path",
            Object.freeze({
                d: "M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z",
            }),
        ]),
        Object.freeze(["circle", Object.freeze({ cx: "12", cy: "13", r: "3.2" })]),
    ]),
    captions: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "14", rx: "2", width: "18", x: "3", y: "5" })]),
        Object.freeze(["path", Object.freeze({ d: "M10.5 10a2.2 2.2 0 1 0 0 4" })]),
        Object.freeze(["path", Object.freeze({ d: "M16.5 10a2.2 2.2 0 1 0 0 4" })]),
    ]),
    check: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "5 12.5 9.5 17 19 7.5" })]),
    ]),
    clock: Object.freeze([
        Object.freeze(["circle", Object.freeze({ cx: "12", cy: "12", r: "9" })]),
        Object.freeze(["polyline", Object.freeze({ points: "12 7 12 12 15.5 14" })]),
    ]),
    close: Object.freeze([
        Object.freeze(["line", Object.freeze({ x1: "6", x2: "18", y1: "6", y2: "18" })]),
        Object.freeze(["line", Object.freeze({ x1: "18", x2: "6", y1: "6", y2: "18" })]),
    ]),
    copy: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "13", rx: "2", width: "13", x: "9", y: "9" })]),
        Object.freeze([
            "path",
            Object.freeze({ d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }),
        ]),
    ]),
    cover: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "16", rx: "2", width: "18", x: "3", y: "4" })]),
        Object.freeze(["polyline", Object.freeze({ points: "8 9 5 12 8 15" })]),
        Object.freeze(["polyline", Object.freeze({ points: "16 9 19 12 16 15" })]),
    ]),
    crop: Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M6 2v14a2 2 0 0 0 2 2h14" })]),
        Object.freeze(["path", Object.freeze({ d: "M18 22V8a2 2 0 0 0-2-2H2" })]),
    ]),
    ellipse: Object.freeze([
        Object.freeze(["ellipse", Object.freeze({ cx: "12", cy: "12", rx: "8.5", ry: "6" })]),
    ]),
    external: Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M14 4h6v6" })]),
        Object.freeze(["line", Object.freeze({ x1: "10", x2: "20", y1: "14", y2: "4" })]),
        Object.freeze([
            "path",
            Object.freeze({ d: "M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" }),
        ]),
    ]),
    film: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "16", rx: "2", width: "18", x: "3", y: "4" })]),
        Object.freeze(["line", Object.freeze({ x1: "7", x2: "7", y1: "4", y2: "20" })]),
        Object.freeze(["line", Object.freeze({ x1: "17", x2: "17", y1: "4", y2: "20" })]),
        Object.freeze(["polygon", Object.freeze({ points: "10.5 9 15 12 10.5 15" })]),
    ]),
    fit: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "4 9 4 4 9 4" })]),
        Object.freeze(["polyline", Object.freeze({ points: "15 4 20 4 20 9" })]),
        Object.freeze(["polyline", Object.freeze({ points: "20 15 20 20 15 20" })]),
        Object.freeze(["polyline", Object.freeze({ points: "9 20 4 20 4 15" })]),
    ]),
    "flip-h": Object.freeze([
        Object.freeze(["line", Object.freeze({ x1: "12", x2: "12", y1: "4", y2: "20" })]),
        Object.freeze(["polygon", Object.freeze({ points: "4 16 9 12 4 8" })]),
        Object.freeze(["polygon", Object.freeze({ points: "20 16 15 12 20 8" })]),
    ]),
    "flip-v": Object.freeze([
        Object.freeze(["line", Object.freeze({ x1: "4", x2: "20", y1: "12", y2: "12" })]),
        Object.freeze(["polygon", Object.freeze({ points: "8 4 12 9 16 4" })]),
        Object.freeze(["polygon", Object.freeze({ points: "8 20 12 15 16 20" })]),
    ]),
    folder: Object.freeze([
        Object.freeze([
            "path",
            Object.freeze({
                d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
            }),
        ]),
    ]),
    freehand: Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M4 18c2-6 5-10 8-4s6 2 8-8" })]),
    ]),
    fullscreen: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "4 9 4 4 9 4" })]),
        Object.freeze(["polyline", Object.freeze({ points: "15 4 20 4 20 9" })]),
        Object.freeze(["polyline", Object.freeze({ points: "20 15 20 20 15 20" })]),
        Object.freeze(["polyline", Object.freeze({ points: "9 20 4 20 4 15" })]),
    ]),
    "fullscreen-exit": Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "9 4 9 9 4 9" })]),
        Object.freeze(["polyline", Object.freeze({ points: "20 9 15 9 15 4" })]),
        Object.freeze(["polyline", Object.freeze({ points: "15 20 15 15 20 15" })]),
        Object.freeze(["polyline", Object.freeze({ points: "4 15 9 15 9 20" })]),
    ]),
    highlighter: Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M9 11 15 5l4 4-6 6-5 1 1-5Z" })]),
        Object.freeze(["line", Object.freeze({ x1: "4", x2: "15", y1: "19", y2: "19" })]),
    ]),
    info: Object.freeze([
        Object.freeze(["circle", Object.freeze({ cx: "12", cy: "12", r: "9" })]),
        Object.freeze(["line", Object.freeze({ x1: "12", x2: "12", y1: "11", y2: "16" })]),
        Object.freeze(["circle", Object.freeze({ cx: "12", cy: "8", r: "0.7" })]),
    ]),
    line: Object.freeze([
        Object.freeze(["line", Object.freeze({ x1: "5", x2: "19", y1: "19", y2: "5" })]),
    ]),
    loop: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "17 2 21 6 17 10" })]),
        Object.freeze(["path", Object.freeze({ d: "M3 11V9a3 3 0 0 1 3-3h15" })]),
        Object.freeze(["polyline", Object.freeze({ points: "7 22 3 18 7 14" })]),
        Object.freeze(["path", Object.freeze({ d: "M21 13v2a3 3 0 0 1-3 3H3" })]),
    ]),
    marker: Object.freeze([
        Object.freeze(["circle", Object.freeze({ cx: "12", cy: "12", r: "8.5" })]),
        Object.freeze(["path", Object.freeze({ d: "M10.5 9.5 12 8v8" })]),
    ]),
    monitor: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "13", rx: "2", width: "18", x: "3", y: "4" })]),
        Object.freeze(["line", Object.freeze({ x1: "8", x2: "16", y1: "20", y2: "20" })]),
        Object.freeze(["line", Object.freeze({ x1: "12", x2: "12", y1: "17", y2: "20" })]),
    ]),
    more: Object.freeze([
        Object.freeze(["circle", Object.freeze({ cx: "5", cy: "12", r: "1.4" })]),
        Object.freeze(["circle", Object.freeze({ cx: "12", cy: "12", r: "1.4" })]),
        Object.freeze(["circle", Object.freeze({ cx: "19", cy: "12", r: "1.4" })]),
    ]),
    next: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "9 6 15 12 9 18" })]),
    ]),
    "pane-full": Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "16", rx: "2", width: "18", x: "3", y: "4" })]),
        Object.freeze(["line", Object.freeze({ x1: "3", x2: "21", y1: "8", y2: "8" })]),
        Object.freeze(["polyline", Object.freeze({ points: "9 15 12 12 15 15" })]),
    ]),
    pause: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "14", rx: "1", width: "4", x: "6", y: "5" })]),
        Object.freeze(["rect", Object.freeze({ height: "14", rx: "1", width: "4", x: "14", y: "5" })]),
    ]),
    pip: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "14", rx: "2", width: "18", x: "3", y: "5" })]),
        Object.freeze(["rect", Object.freeze({ height: "5", rx: "1", width: "7", x: "12", y: "12" })]),
    ]),
    pixelated: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "5", width: "5", x: "4", y: "4" })]),
        Object.freeze(["rect", Object.freeze({ height: "5", width: "5", x: "15", y: "4" })]),
        Object.freeze(["rect", Object.freeze({ height: "5", width: "5", x: "9.5", y: "9.5" })]),
        Object.freeze(["rect", Object.freeze({ height: "5", width: "5", x: "4", y: "15" })]),
        Object.freeze(["rect", Object.freeze({ height: "5", width: "5", x: "15", y: "15" })]),
    ]),
    play: Object.freeze([
        Object.freeze(["polygon", Object.freeze({ points: "7 5 19 12 7 19" })]),
    ]),
    prev: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "15 6 9 12 15 18" })]),
    ]),
    rect: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "14", rx: "2", width: "16", x: "4", y: "5" })]),
    ]),
    redact: Object.freeze([
        Object.freeze(["rect", Object.freeze({ height: "14", rx: "1.5", width: "16", x: "4", y: "5" })]),
        Object.freeze(["line", Object.freeze({ x1: "9.5", x2: "9.5", y1: "5", y2: "19" })]),
        Object.freeze(["line", Object.freeze({ x1: "14.5", x2: "14.5", y1: "5", y2: "19" })]),
        Object.freeze(["line", Object.freeze({ x1: "4", x2: "20", y1: "12", y2: "12" })]),
    ]),
    redo: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "15 14 20 9 15 4" })]),
        Object.freeze(["path", Object.freeze({ d: "M4 20v-7a4 4 0 0 1 4-4h12" })]),
    ]),
    reset: Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M3 12a9 9 0 1 0 3-6.7L3 8" })]),
        Object.freeze(["polyline", Object.freeze({ points: "3 3 3 8 8 8" })]),
    ]),
    "rotate-ccw": Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M3 12a9 9 0 1 0 3-6.7L3 8" })]),
        Object.freeze(["polyline", Object.freeze({ points: "3 3 3 8 8 8" })]),
    ]),
    "rotate-cw": Object.freeze([
        Object.freeze(["path", Object.freeze({ d: "M21 12a9 9 0 1 1-3-6.7L21 8" })]),
        Object.freeze(["polyline", Object.freeze({ points: "21 3 21 8 16 8" })]),
    ]),
    select: Object.freeze([
        Object.freeze(["polygon", Object.freeze({ points: "5 3 19 11 12 13 9 20 5 3" })]),
    ]),
    "skip-back": Object.freeze([
        Object.freeze(["polygon", Object.freeze({ points: "11 19 2 12 11 5" })]),
        Object.freeze(["polygon", Object.freeze({ points: "22 19 13 12 22 5" })]),
    ]),
    "skip-forward": Object.freeze([
        Object.freeze(["polygon", Object.freeze({ points: "13 19 22 12 13 5" })]),
        Object.freeze(["polygon", Object.freeze({ points: "2 19 11 12 2 5" })]),
    ]),
    "step-back": Object.freeze([
        Object.freeze(["line", Object.freeze({ x1: "6", x2: "6", y1: "6", y2: "18" })]),
        Object.freeze(["polygon", Object.freeze({ points: "18 6 10 12 18 18" })]),
    ]),
    "step-forward": Object.freeze([
        Object.freeze(["polygon", Object.freeze({ points: "6 6 14 12 6 18" })]),
        Object.freeze(["line", Object.freeze({ x1: "18", x2: "18", y1: "6", y2: "18" })]),
    ]),
    text: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "5 7 5 5 19 5 19 7" })]),
        Object.freeze(["line", Object.freeze({ x1: "12", x2: "12", y1: "5", y2: "19" })]),
        Object.freeze(["line", Object.freeze({ x1: "9", x2: "15", y1: "19", y2: "19" })]),
    ]),
    trash: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "3 6 5 6 21 6" })]),
        Object.freeze(["path", Object.freeze({ d: "M8 6V4h8v2M19 6l-1 14H6L5 6" })]),
    ]),
    undo: Object.freeze([
        Object.freeze(["polyline", Object.freeze({ points: "9 14 4 9 9 4" })]),
        Object.freeze(["path", Object.freeze({ d: "M20 20v-7a4 4 0 0 0-4-4H4" })]),
    ]),
    volume: Object.freeze([
        Object.freeze(["polygon", Object.freeze({ points: "4 9 9 9 14 5 14 19 9 15 4 15" })]),
        Object.freeze(["path", Object.freeze({ d: "M17.5 8.5a5 5 0 0 1 0 7" })]),
    ]),
    "volume-mute": Object.freeze([
        Object.freeze(["polygon", Object.freeze({ points: "4 9 9 9 14 5 14 19 9 15 4 15" })]),
        Object.freeze(["line", Object.freeze({ x1: "17", x2: "21", y1: "9", y2: "15" })]),
        Object.freeze(["line", Object.freeze({ x1: "21", x2: "17", y1: "9", y2: "15" })]),
    ]),
    "zoom-in": Object.freeze([
        Object.freeze(["circle", Object.freeze({ cx: "11", cy: "11", r: "7" })]),
        Object.freeze(["line", Object.freeze({ x1: "16.65", x2: "21", y1: "16.65", y2: "21" })]),
        Object.freeze(["line", Object.freeze({ x1: "11", x2: "11", y1: "8", y2: "14" })]),
        Object.freeze(["line", Object.freeze({ x1: "8", x2: "14", y1: "11", y2: "11" })]),
    ]),
    "zoom-out": Object.freeze([
        Object.freeze(["circle", Object.freeze({ cx: "11", cy: "11", r: "7" })]),
        Object.freeze(["line", Object.freeze({ x1: "16.65", x2: "21", y1: "16.65", y2: "21" })]),
        Object.freeze(["line", Object.freeze({ x1: "8", x2: "14", y1: "11", y2: "11" })]),
    ]),
}));

/**
 * Creates a compact monochrome SVG icon element for `app-media` controls.
 * @param {Document} documentObject DOM document factory.
 * @param {keyof typeof MEDIA_ICON_SHAPES | string} iconName Icon identifier.
 * @param {{ className?: string, size?: "md" | "sm" | "xs", ui?: Readonly<StratomiconUiApi> | null }} [options] Icon styling and optional host UI kit.
 * @returns {Element}
 */
export function createMediaIcon(documentObject, iconName, options = {}) {
    const shapes = MEDIA_ICON_SHAPES[iconName] ?? MEDIA_ICON_SHAPES.more;
    const size = options.size ?? "sm";
    if (typeof options.ui?.dom?.createSvgIcon === "function") {
        return options.ui.dom.createSvgIcon(documentObject, shapes, {
            className: options.className ?? null,
            size,
        });
    }
    const svg =
        typeof documentObject.createElementNS === "function"
            ? documentObject.createElementNS(SVG_NAMESPACE, "svg")
            : documentObject.createElement("svg");
    const dimension = size === "xs" ? "13" : size === "md" ? "18" : "15";
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", dimension);
    svg.setAttribute("height", dimension);
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    if (typeof options.className === "string" && options.className.length > 0) {
        svg.setAttribute("class", options.className);
    }
    for (const [tagName, attrs] of shapes) {
        const node =
            typeof documentObject.createElementNS === "function"
                ? documentObject.createElementNS(SVG_NAMESPACE, tagName)
                : documentObject.createElement(tagName);
        for (const [attrName, attrValue] of Object.entries(attrs)) {
            node.setAttribute(attrName, attrValue);
        }
        svg.appendChild(node);
    }
    return svg;
}
