// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-mount SVG ID namespacing and internal reference rewriter for sanitized Mermaid diagrams.
 * Rewrites element `id` declarations, `href`/`xlink:href`, `aria-labelledby`/`aria-describedby`,
 * inline `<style>` selectors (including compound class and pseudo selectors), and `url(#...)`
 * attribute references so duplicate diagrams and Split View panes never collide on DOM IDs.
 */

import {
    findCssClosingParen,
    isCssIdentifierChar,
    stripMatchingQuotes,
} from "./mermaid_css_sanitize.js";

const ID_LIST_ATTRIBUTES = new Set(["aria-describedby", "aria-labelledby"]);
const URL_REFERENCE_ATTRIBUTES = new Set(["href", "xlink:href"]);

/**
 * Extracts `[name, value]` attribute pairs from either a browser `NamedNodeMap` or a test `Map`.
 * @param {Element} element Target DOM element.
 * @returns {Array<[string, string]>}
 */
export function extractElementAttributePairs(element) {
    const rawAttributes = element?.attributes;
    if (!rawAttributes) {
        return [];
    }
    if (rawAttributes instanceof Map) {
        return [...rawAttributes.entries()];
    }
    /** @type {Array<[string, string]>} */
    const pairs = [];
    for (let index = 0; index < rawAttributes.length; index += 1) {
        const attribute = rawAttributes[index];
        if (attribute && typeof attribute.name === "string") {
            pairs.push([attribute.name, String(attribute.value ?? "")]);
        }
    }
    return pairs;
}

/**
 * Returns the lowercase local tag name of an XML/SVG/HTML element.
 * @param {Element} element Target DOM element.
 * @returns {string}
 */
export function normalizedSvgTagName(element) {
    const raw =
        typeof element.localName === "string" && element.localName.length > 0
            ? element.localName
            : String(element.tagName ?? "");
    return raw.toLowerCase();
}

/**
 * Namespaces every declared `id` inside `rootElement` with `idPrefix` and rewrites all internal
 * fragment, CSS selector, and `aria-*` references so duplicate cached diagrams and Split View panes
 * never collide on DOM IDs.
 * @param {Element} rootElement Root `<svg>` element.
 * @param {string} idPrefix Unique per-mount prefix (for example `mmd-m1-`).
 */
export function scopeSvgIds(rootElement, idPrefix) {
    const elements = collectSubtreeElements(rootElement);
    /** @type {Map<string, string>} */
    const idMap = new Map();
    for (const element of elements) {
        const rawId = element.getAttribute("id");
        if (typeof rawId === "string" && rawId.length > 0) {
            const scopedId = `${idPrefix}${rawId}`;
            idMap.set(rawId, scopedId);
            element.setAttribute("id", scopedId);
        }
    }
    if (idMap.size === 0) {
        return;
    }
    for (const element of elements) {
        if (normalizedSvgTagName(element) === "style") {
            element.textContent = rewriteCssIdReferences(element.textContent ?? "", idMap);
            continue;
        }
        rewriteElementIdAttributes(element, idMap);
    }
}

/**
 * Collects all element descendants of `rootElement` iteratively in preorder for linear ID scoping.
 * @param {Element} rootElement Root `<svg>` element.
 * @returns {Array<Element>}
 */
function collectSubtreeElements(rootElement) {
    /** @type {Array<Element>} */
    const elements = [];
    /** @type {Array<Element>} */
    const stack = [rootElement];
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current) {
            continue;
        }
        elements.push(current);
        pushChildElementNodesOnly(current, stack);
    }
    return elements;
}

/**
 * Scans forward from `startIndex` across contiguous CSS identifier characters (`A-Z`, `a-z`, `0-9`, `_`, `-`).
 * @param {string} cssText Source CSS text.
 * @param {number} startIndex First index after `#`.
 * @returns {number} Exclusive end index of the identifier token.
 */
function consumeCssIdentifierEnd(cssText, startIndex) {
    let end = startIndex;
    while (end < cssText.length && isCssIdentifierChar(cssText[end])) {
        end += 1;
    }
    return end;
}

/**
 * Pushes direct element children of `element` onto `stack` in reverse document order.
 * @param {Element} element Parent element.
 * @param {Array<Element>} stack Traversal stack.
 */
function pushChildElementNodesOnly(element, stack) {
    const children = Array.from(element.childNodes ?? []);
    for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (child && child.nodeType === 1) {
            stack.push(/** @type {Element} */ (child));
        }
    }
}

/**
 * Rewrites `#oldId` CSS selectors (including compound `.class` and `:pseudo` selectors) and
 * `url(#oldId)` references inside `<style>` text using `idMap`.
 * @param {string} cssText Sanitized `<style>` text.
 * @param {Map<string, string>} idMap Map from original ID to mount-scoped ID.
 * @returns {string}
 */
function rewriteCssIdReferences(cssText, idMap) {
    if (!cssText.includes("#") || idMap.size === 0) {
        return cssText;
    }
    /** @type {Array<string>} */
    const output = [];
    let quote = "";
    let index = 0;

    while (index < cssText.length) {
        const character = cssText[index];
        if (quote.length > 0) {
            output.push(character);
            quote = character === quote ? "" : quote;
            index += 1;
            continue;
        }
        if (character === "#") {
            const end = consumeCssIdentifierEnd(cssText, index + 1);
            const candidate = cssText.slice(index + 1, end);
            output.push("#", idMap.get(candidate) ?? candidate);
            index = end;
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
        }
        output.push(character);
        index += 1;
    }
    return output.join("");
}

/**
 * Rewrites one element's attributes (`href`, `xlink:href`, `aria-labelledby`, `aria-describedby`,
 * `style`, and SVG `url(#...)` presentation attributes) to reference mount-scoped IDs.
 * @param {Element} element Target SVG or HTML label element.
 * @param {Map<string, string>} idMap Map from original ID to mount-scoped ID.
 */
function rewriteElementIdAttributes(element, idMap) {
    for (const [rawName, rawValue] of extractElementAttributePairs(element)) {
        rewriteSingleElementAttribute(element, rawName, rawValue, idMap);
    }
}

/**
 * Rewrites one attribute on `element` when it references scoped IDs from `idMap`.
 * @param {Element} element Target SVG or HTML label element.
 * @param {string} rawName Original attribute name.
 * @param {string} rawValue Original attribute value.
 * @param {Map<string, string>} idMap Map from original ID to mount-scoped ID.
 */
function rewriteSingleElementAttribute(element, rawName, rawValue, idMap) {
    const lowerName = rawName.toLowerCase();
    if (lowerName === "id") {
        return;
    }
    if (URL_REFERENCE_ATTRIBUTES.has(lowerName)) {
        const trimmed = rawValue.trim();
        if (trimmed.startsWith("#")) {
            const mapped = idMap.get(trimmed.slice(1));
            if (mapped) {
                element.setAttribute(rawName, `#${mapped}`);
            }
        }
        return;
    }
    if (ID_LIST_ATTRIBUTES.has(lowerName)) {
        const updated = rawValue
            .split(/\s+/)
            .map((token) => idMap.get(token) ?? token)
            .join(" ");
        if (updated !== rawValue) {
            element.setAttribute(rawName, updated);
        }
        return;
    }
    if (rawValue.includes("#")) {
        const rewritten = rewriteUrlFragmentReferences(rawValue, idMap);
        if (rewritten !== rawValue) {
            element.setAttribute(rawName, rewritten);
        }
    }
}

/**
 * Rewrites `url(#oldId)` references inside an SVG attribute or inline `style` value using `idMap`.
 * @param {string} rawValue Attribute value string.
 * @param {Map<string, string>} idMap Map from original ID to mount-scoped ID.
 * @returns {string}
 */
function rewriteUrlFragmentReferences(rawValue, idMap) {
    if (!rawValue.includes("url(") && !rawValue.includes("URL(")) {
        return rawValue;
    }
    const lower = rawValue.toLowerCase();
    /** @type {Array<string>} */
    const segments = [];
    let cursor = 0;

    while (cursor < rawValue.length) {
        const found = lower.indexOf("url(", cursor);
        if (found === -1) {
            segments.push(rawValue.slice(cursor));
            break;
        }
        segments.push(rawValue.slice(cursor, found));
        const closeIndex = findCssClosingParen(rawValue, found + 4);
        if (closeIndex === -1) {
            segments.push(rawValue.slice(found));
            break;
        }
        const inner = stripMatchingQuotes(rawValue.slice(found + 4, closeIndex).trim()).trim();
        if (inner.startsWith("#")) {
            const mapped = idMap.get(inner.slice(1));
            segments.push(mapped ? `url(#${mapped})` : rawValue.slice(found, closeIndex + 1));
        } else {
            segments.push(rawValue.slice(found, closeIndex + 1));
        }
        cursor = closeIndex + 1;
    }
    return segments.join("");
}
