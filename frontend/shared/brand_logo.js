// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builder for the Stratomicon geometric crystal brand emblem SVG.
 */

/** @type {readonly [string, Record<string, string>][]} */
const BRAND_LOGO_SHAPES = Object.freeze([
    ["polygon", { fill: "url(#stratomicon-grad-base)", opacity: "0.92", points: "40,72 13,56 40,42 67,56" }],
    ["polygon", { fill: "url(#stratomicon-grad-mid)", opacity: "0.95", points: "40,58 12,42 40,26 68,42" }],
    ["polygon", { fill: "#2a4f96", opacity: "0.32", points: "40,58 40,26 68,42" }],
    ["polygon", { fill: "url(#stratomicon-grad-apex)", points: "40,44 18,30 40,8 62,30" }],
    ["polygon", { fill: "#dcebff", opacity: "0.35", points: "40,44 18,30 40,8" }],
    ["line", { stroke: "#ffffff", "stroke-opacity": "0.45", "stroke-width": "1.2", x1: "40", x2: "40", y1: "8", y2: "44" }],
]);
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Creates a safe-DOM Stratomicon layered geometric crystal emblem SVG for the Manage vaults hero.
 * @param {Document} documentObject DOM document factory.
 * @returns {SVGElement}
 */
export function createStratomiconBrandLogo(documentObject) {
    const createSvgNode =
        typeof documentObject.createElementNS === "function"
            ? (tag) => documentObject.createElementNS(SVG_NAMESPACE, tag)
            : (tag) => documentObject.createElement(tag);

    const svg = createSvgNode("svg");
    svg.setAttribute("class", "vault-manager-logo");
    svg.setAttribute("viewBox", "0 0 80 80");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Stratomicon logo");

    const definitions = createSvgNode("defs");
    definitions.appendChild(
        buildLinearGradient(createSvgNode, "stratomicon-grad-apex", "0%", "0%", "100%", "100%", [
            ["0%", "#a8ceff"],
            ["55%", "#5e9ff8"],
            ["100%", "#7c6ef6"],
        ])
    );
    definitions.appendChild(
        buildLinearGradient(createSvgNode, "stratomicon-grad-mid", "0%", "0%", "100%", "100%", [
            ["0%", "#5e9ff8"],
            ["100%", "#ae89fa"],
        ])
    );
    definitions.appendChild(
        buildLinearGradient(createSvgNode, "stratomicon-grad-base", "0%", "0%", "100%", "100%", [
            ["0%", "#3264bd"],
            ["100%", "#5b48b5"],
        ])
    );
    svg.appendChild(definitions);

    for (const [tag, attributes] of BRAND_LOGO_SHAPES) {
        svg.appendChild(buildSvgShape(createSvgNode, tag, attributes));
    }

    return svg;
}

/**
 * Builds an SVG `<linearGradient>` element with explicit color stops.
 * @param {(tag: string) => SVGElement} createSvgNode SVG element factory.
 * @param {string} id Gradient identifier.
 * @param {string} x1 Start X coordinate.
 * @param {string} y1 Start Y coordinate.
 * @param {string} x2 End X coordinate.
 * @param {string} y2 End Y coordinate.
 * @param {Array<[string, string]>} stops Array of `[offset, color]` stops.
 * @returns {SVGElement}
 */
function buildLinearGradient(createSvgNode, id, x1, y1, x2, y2, stops) {
    const gradient = createSvgNode("linearGradient");
    gradient.setAttribute("id", id);
    gradient.setAttribute("x1", x1);
    gradient.setAttribute("y1", y1);
    gradient.setAttribute("x2", x2);
    gradient.setAttribute("y2", y2);
    for (const [offset, color] of stops) {
        const stop = createSvgNode("stop");
        stop.setAttribute("offset", offset);
        stop.setAttribute("stop-color", color);
        gradient.appendChild(stop);
    }
    return gradient;
}

/**
 * Creates a single SVG shape element and assigns its static attributes.
 * @param {(tag: string) => SVGElement} createSvgNode SVG element factory.
 * @param {string} tag SVG tag name.
 * @param {Record<string, string>} attributes Attribute map.
 * @returns {SVGElement}
 */
function buildSvgShape(createSvgNode, tag, attributes) {
    const node = createSvgNode(tag);
    for (const [key, value] of Object.entries(attributes)) {
        node.setAttribute(key, value);
    }
    return node;
}
