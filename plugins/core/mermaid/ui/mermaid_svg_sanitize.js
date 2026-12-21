// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure `DOMParser`-based SVG sanitizer for Mermaid render output.
 * Enforces an explicit tag allowlist, strips scriptable attributes, external `<funciri>` presentation
 * URLs, and unsafe CSS via `mermaid_css_sanitize.js`, supports HTML5 `<br>`/`<hr>` labels inside
 * `<foreignObject>`, scopes all internal SVG IDs uniquely per mount via `mermaid_svg_id_scope.js`,
 * and avoids raw HTML string injection and backtracking regexes completely.
 */

import {
    isCssWhitespace,
    sanitizeCssText,
    sanitizeSvgPresentationUrlValue,
} from "./mermaid_css_sanitize.js";
import {
    extractElementAttributePairs,
    normalizedSvgTagName,
    scopeSvgIds,
} from "./mermaid_svg_id_scope.js";

export const MAX_MERMAID_SOURCE_SCALARS = 65_534;
export const MAX_MERMAID_SVG_BYTES = 2_097_152;
export { sanitizeCssText };

const ALLOWED_SVG_AND_LABEL_TAGS = new Set([
    "a",
    "b",
    "br",
    "circle",
    "clippath",
    "code",
    "defs",
    "desc",
    "div",
    "ellipse",
    "em",
    "feblend",
    "fecolormatrix",
    "fecomponenttransfer",
    "fecomposite",
    "fedropshadow",
    "feflood",
    "fefunca",
    "fefuncb",
    "fefuncg",
    "fefuncr",
    "fegaussianblur",
    "femerge",
    "femergenode",
    "feoffset",
    "filter",
    "foreignobject",
    "g",
    "hr",
    "i",
    "li",
    "line",
    "lineargradient",
    "marker",
    "mask",
    "metadata",
    "ol",
    "p",
    "path",
    "pattern",
    "polygon",
    "polyline",
    "pre",
    "radialgradient",
    "rect",
    "small",
    "span",
    "stop",
    "strong",
    "style",
    "sub",
    "sup",
    "svg",
    "switch",
    "symbol",
    "table",
    "tbody",
    "td",
    "text",
    "textpath",
    "th",
    "thead",
    "title",
    "tr",
    "tspan",
    "ul",
    "use",
]);
const FORBIDDEN_ATTRIBUTE_NAMES = new Set([
    "action",
    "background",
    "data",
    "dynsrc",
    "formaction",
    "lowsrc",
    "ping",
    "poster",
    "src",
    "srcdoc",
    "srcset",
]);
const FRAGMENT_REFERENCE_PATTERN = /^#[A-Za-z0-9_.:-]+$/;
const FUNCIRI_PRESENTATION_ATTRIBUTES = new Set([
    "clip-path",
    "cursor",
    "fill",
    "filter",
    "marker",
    "marker-end",
    "marker-mid",
    "marker-start",
    "mask",
    "mask-image",
    "stroke",
]);
const URL_REFERENCE_ATTRIBUTES = new Set(["href", "xlink:href"]);

let nextSvgMountSequence = 0;

/**
 * Parses `rawSvg` via `DOMParser` (`image/svg+xml` with safe HTML5 foreign-content fallback for
 * unclosed `<br>`/`<hr>` inside `<foreignObject>`), strips disallowed elements/attributes/URLs
 * iteratively, scopes internal SVG IDs uniquely per mount, and imports `<svg>` into `hostDocument`.
 * @param {Document} hostDocument Target DOM document that will mount the SVG.
 * @param {string} rawSvg Raw SVG markup produced by Mermaid.
 * @param {Record<string, any> | null | undefined} [globalObject] Window or test global scope providing `DOMParser`.
 * @returns {{ error: string | null, ok: boolean, svgElement: Element | null }}
 */
export function sanitizeMermaidSvg(hostDocument, rawSvg, globalObject = globalThis) {
    if (typeof rawSvg !== "string" || rawSvg.trim().length === 0) {
        return { error: "Mermaid produced empty SVG output.", ok: false, svgElement: null };
    }
    const byteLength = measureUtf8ByteLength(rawSvg);
    if (byteLength > MAX_MERMAID_SVG_BYTES) {
        return {
            error: "Rendered diagram exceeds the 2 MiB SVG size limit.",
            ok: false,
            svgElement: null,
        };
    }

    const ParserCtor = globalObject?.DOMParser ?? globalThis?.DOMParser ?? null;
    if (typeof ParserCtor !== "function") {
        return { error: "SVG parser is unavailable in this environment.", ok: false, svgElement: null };
    }

    const root = parseMermaidSvgRoot(new ParserCtor(), rawSvg);
    if (root === null) {
        return { error: "Rendered diagram is not valid SVG XML.", ok: false, svgElement: null };
    }

    sanitizeElementTree(root);
    nextSvgMountSequence += 1;
    scopeSvgIds(root, `mmd-m${nextSvgMountSequence}-`);

    const imported =
        typeof hostDocument?.importNode === "function"
            ? /** @type {Element} */ (hostDocument.importNode(root, true))
            : root;
    imported.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    imported.classList?.add("mermaid-block-svg");
    return { error: null, ok: true, svgElement: imported };
}

/**
 * Returns true when `parsedDocument` or `root` contains a `<parsererror>` diagnostic element.
 * @param {Document} parsedDocument Parsed XML document.
 * @param {Element} root Document root element.
 * @returns {boolean}
 */
function hasParserErrorNode(parsedDocument, root) {
    if (normalizedSvgTagName(root) === "parsererror") {
        return true;
    }
    if (typeof parsedDocument.getElementsByTagName === "function") {
        const errors = parsedDocument.getElementsByTagName("parsererror");
        if (errors && errors.length > 0) {
            return true;
        }
    }
    return typeof root.querySelector === "function" && root.querySelector("parsererror") !== null;
}

/**
 * Returns true when `trimmed` is bounded cleanly by `<svg ...>...</svg>` outer tags.
 * @param {string} trimmed Trimmed SVG markup candidate.
 * @returns {boolean}
 */
function isWellFramedSvgDocument(trimmed) {
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith("<svg") || !lower.endsWith("</svg>")) {
        return false;
    }
    const fifthChar = lower[4] ?? "";
    return fifthChar === ">" || isCssWhitespace(fifthChar);
}

/**
 * Computes exact UTF-8 byte length of `text`.
 * @param {string} text Candidate string.
 * @returns {number}
 */
function measureUtf8ByteLength(text) {
    if (typeof TextEncoder === "function") {
        return new TextEncoder().encode(text).length;
    }
    return text.length * 3;
}

/**
 * Parses `rawSvg` strictly as `image/svg+xml`, falling back safely to inert `text/html` foreign
 * content parsing only when XML fails on Mermaid HTML5 `<foreignObject>` void tags (`<br>`/`<hr>`).
 * @param {DOMParser} parser Inert `DOMParser` instance.
 * @param {string} rawSvg Raw SVG markup.
 * @returns {Element | null}
 */
function parseMermaidSvgRoot(parser, rawSvg) {
    const parsedXml = parser.parseFromString(rawSvg, "image/svg+xml");
    const xmlRoot = parsedXml?.documentElement ?? null;
    if (xmlRoot !== null && !hasParserErrorNode(parsedXml, xmlRoot)) {
        return normalizedSvgTagName(xmlRoot) === "svg" ? xmlRoot : null;
    }

    const trimmed = rawSvg.trim();
    if (!isWellFramedSvgDocument(trimmed)) {
        return null;
    }
    const parsedHtml = parser.parseFromString(trimmed, "text/html");
    const body = parsedHtml?.body ?? null;
    if (body === null) {
        return null;
    }
    const bodyNodes = Array.from(body.childNodes ?? []);
    /** @type {Array<Element>} */
    const elementChildren = [];
    for (const node of bodyNodes) {
        if (node.nodeType === 1) {
            elementChildren.push(/** @type {Element} */ (node));
        } else if (node.nodeType === 3 && String(node.textContent ?? "").trim().length > 0) {
            return null;
        }
    }
    if (elementChildren.length !== 1 || normalizedSvgTagName(elementChildren[0]) !== "svg") {
        return null;
    }
    return elementChildren[0];
}

/**
 * Pushes direct child nodes of `element` onto `stack` while pruning XML comment/processing nodes.
 * @param {Element} element Parent element.
 * @param {Array<Node>} stack Traversal stack.
 */
function pushChildElementsToStack(element, stack) {
    const children = Array.from(element.childNodes ?? []);
    for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (!child) {
            continue;
        }
        if (child.nodeType === 1) {
            stack.push(child);
        } else if (child.nodeType !== 3) {
            removeNode(child);
        }
    }
}

/**
 * Removes a node safely from its parent node.
 * @param {Node} node Node to detach.
 */
function removeNode(node) {
    if (node.parentNode && typeof node.parentNode.removeChild === "function") {
        node.parentNode.removeChild(node);
    }
}

/**
 * Sanitizes all attributes on one surviving element node in place.
 * @param {Element} element Target element.
 */
function sanitizeElementAttributes(element) {
    const pairs = extractElementAttributePairs(element);
    for (const [rawName, rawValue] of pairs) {
        sanitizeSingleAttribute(element, rawName, rawValue);
    }
}

/**
 * Walks an SVG element tree iteratively using an explicit stack, pruning disallowed elements,
 * sanitizing attributes, and dropping `<style>` blocks that sanitize empty or fail to converge.
 * @param {Element} rootElement Root `<svg>` element.
 */
function sanitizeElementTree(rootElement) {
    /** @type {Array<Node>} */
    const stack = [rootElement];
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || current.nodeType !== 1) {
            continue;
        }
        const element = /** @type {Element} */ (current);
        const tag = normalizedSvgTagName(element);
        if (element !== rootElement && !ALLOWED_SVG_AND_LABEL_TAGS.has(tag)) {
            removeNode(element);
            continue;
        }
        sanitizeElementAttributes(element);
        if (tag === "style") {
            const sanitizedCss = sanitizeCssText(element.textContent ?? "");
            if (sanitizedCss.trim().length === 0) {
                removeNode(element);
            } else {
                element.textContent = sanitizedCss;
            }
            continue;
        }
        pushChildElementsToStack(element, stack);
    }
}

/**
 * Sanitizes one attribute on `element`, stripping scriptable handlers, unsafe URLs, and invalid styles.
 * @param {Element} element Target element.
 * @param {string} rawName Original attribute name.
 * @param {string} rawValue Original attribute value.
 */
function sanitizeSingleAttribute(element, rawName, rawValue) {
    const lowerName = rawName.toLowerCase();
    if (lowerName.startsWith("on") || FORBIDDEN_ATTRIBUTE_NAMES.has(lowerName)) {
        element.removeAttribute(rawName);
        return;
    }
    if (URL_REFERENCE_ATTRIBUTES.has(lowerName)) {
        if (!FRAGMENT_REFERENCE_PATTERN.test(rawValue.trim())) {
            element.removeAttribute(rawName);
        }
        return;
    }
    if (FUNCIRI_PRESENTATION_ATTRIBUTES.has(lowerName)) {
        const sanitizedPresentation = sanitizeSvgPresentationUrlValue(rawValue);
        if (sanitizedPresentation === null || sanitizedPresentation.length === 0) {
            element.removeAttribute(rawName);
        } else if (sanitizedPresentation !== rawValue) {
            element.setAttribute(rawName, sanitizedPresentation);
        }
        return;
    }
    if (lowerName === "style") {
        const sanitizedStyle = sanitizeCssText(rawValue);
        if (sanitizedStyle.trim().length === 0) {
            element.removeAttribute(rawName);
        } else {
            element.setAttribute(rawName, sanitizedStyle);
        }
    }
}
