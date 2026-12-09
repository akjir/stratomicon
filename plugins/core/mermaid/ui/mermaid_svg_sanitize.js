// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure `DOMParser`-based SVG and inline CSS sanitizer for Mermaid render output.
 * Enforces an explicit tag allowlist, strips scriptable attributes and external URLs
 * (including CSS comments and CSS Syntax Level 3 backslash escapes), supports HTML5
 * `<br>`/`<hr>` labels inside `<foreignObject>`, scopes all internal SVG IDs uniquely
 * per mount, and avoids raw HTML string injection and backtracking regexes completely.
 */

export const MAX_MERMAID_SOURCE_SCALARS = 65_534;
export const MAX_MERMAID_SVG_BYTES = 2_097_152;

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
const ID_LIST_ATTRIBUTES = new Set(["aria-describedby", "aria-labelledby"]);
const SAFE_CSS_FRAGMENT_PATTERN = /^#[A-Za-z0-9_.:-]+$/;
const URL_REFERENCE_ATTRIBUTES = new Set(["href", "xlink:href"]);

let nextSvgMountSequence = 0;

/**
 * Normalizes CSS comments and CSS Syntax Level 3 backslash escapes, strips `@import`,
 * `@font-face`, external or scriptable `url(...)`/`image-set(...)`, `expression(...)`,
 * `-moz-binding`, `behavior:`, `javascript:`, and `vbscript:` tokens in linear `O(N)` time.
 * @param {string} rawCss Raw CSS string from a `<style>` element or `style` attribute.
 * @returns {string}
 */
export function sanitizeCssText(rawCss) {
    if (typeof rawCss !== "string" || rawCss.length === 0) {
        return "";
    }
    let cleaned = stripCssComments(rawCss);
    cleaned = decodeCssEscapes(cleaned);
    cleaned = stripAtImportRules(cleaned);
    cleaned = stripAtFontFaceRules(cleaned);
    cleaned = sanitizeCssFunctionUrlCalls(cleaned);
    cleaned = stripDangerousCssTokens(cleaned);
    return cleaned;
}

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
 * Decodes CSS Syntax Level 3 backslash escapes (`\<1..6 hex>[ws]` and `\<char>`) in linear time
 * so obfuscated keywords such as `\75rl(...)` or `@\69mport` are normalized before sanitization.
 * @param {string} css Input CSS string with comments already stripped.
 * @returns {string}
 */
function decodeCssEscapes(css) {
    if (!css.includes("\\")) {
        return css;
    }
    /** @type {Array<string>} */
    const output = [];
    let index = 0;

    while (index < css.length) {
        if (css[index] !== "\\") {
            output.push(css[index]);
            index += 1;
            continue;
        }
        if (index + 1 >= css.length) {
            break;
        }
        const nextChar = css[index + 1];
        if (nextChar === "\n" || nextChar === "\r" || nextChar === "\f") {
            index += 2;
            continue;
        }
        if (isAsciiHexDigit(nextChar)) {
            const decoded = consumeCssHexEscape(css, index + 1);
            output.push(decoded.value);
            index = decoded.nextIndex;
            continue;
        }
        output.push(nextChar);
        index += 2;
    }
    return output.join("");
}

/**
 * Consumes up to 6 hexadecimal digits plus one optional trailing CSS whitespace character.
 * @param {string} css Source CSS string.
 * @param {number} startIndex Index of first hex digit after `\`.
 * @returns {{ nextIndex: number, value: string }}
 */
function consumeCssHexEscape(css, startIndex) {
    let end = startIndex;
    const limit = Math.min(css.length, startIndex + 6);
    while (end < limit && isAsciiHexDigit(css[end])) {
        end += 1;
    }
    const codePoint = Number.parseInt(css.slice(startIndex, end), 16);
    let nextIndex = end;
    if (nextIndex < css.length && isCssWhitespace(css[nextIndex])) {
        if (css[nextIndex] === "\r" && css[nextIndex + 1] === "\n") {
            nextIndex += 2;
        } else {
            nextIndex += 1;
        }
    }
    const safeChar =
        codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
            ? "\uFFFD"
            : String.fromCodePoint(codePoint);
    return { nextIndex, value: safeChar };
}

/**
 * Extracts `[name, value]` attribute pairs from either a browser `NamedNodeMap` or a test `Map`.
 * @param {Element} element Target DOM element.
 * @returns {Array<[string, string]>}
 */
function extractAttributePairs(element) {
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
        const attr = rawAttributes[index];
        if (attr && typeof attr.name === "string") {
            pairs.push([attr.name, String(attr.value ?? "")]);
        }
    }
    return pairs;
}

/**
 * Finds the matching closing `)` for a CSS function call starting after `(`, respecting quotes.
 * @param {string} css CSS string.
 * @param {number} bodyStart Index immediately after `(`.
 * @returns {number} Index of matching `)`, or `-1` if unclosed.
 */
function findCssClosingParen(css, bodyStart) {
    let depth = 1;
    let quote = "";
    for (let index = bodyStart; index < css.length; index += 1) {
        const ch = css[index];
        if (quote.length > 0) {
            if (ch === quote) {
                quote = "";
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "(") {
            depth += 1;
        } else if (ch === ")") {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return -1;
}

/**
 * Returns true when `parsedDoc` or `root` contains a `<parsererror>` diagnostic element.
 * @param {Document} parsedDoc Parsed XML document.
 * @param {Element} root Document root element.
 * @returns {boolean}
 */
function hasParserErrorNode(parsedDoc, root) {
    if (normalizedTagName(root) === "parsererror") {
        return true;
    }
    if (typeof parsedDoc.getElementsByTagName === "function") {
        const errors = parsedDoc.getElementsByTagName("parsererror");
        if (errors && errors.length > 0) {
            return true;
        }
    }
    return typeof root.querySelector === "function" && root.querySelector("parsererror") !== null;
}

/**
 * Returns true when single character `ch` is an ASCII hexadecimal digit.
 * @param {string} ch Single character.
 * @returns {boolean}
 */
function isAsciiHexDigit(ch) {
    const code = ch.charCodeAt(0);
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 70) ||
        (code >= 97 && code <= 102)
    );
}

/**
 * Returns true when single character `ch` can appear in an identifier or CSS ID token.
 * @param {string} ch Single character.
 * @returns {boolean}
 */
function isCssIdChar(ch) {
    const code = ch.charCodeAt(0);
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        ch === "_" ||
        ch === "-" ||
        ch === ":" ||
        ch === "."
    );
}

/**
 * Returns true when single character `ch` is CSS whitespace.
 * @param {string} ch Single character.
 * @returns {boolean}
 */
function isCssWhitespace(ch) {
    return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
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
 * Matches a CSS URL-bearing function call (`url(...)`, `image-set(...)`, `-webkit-image-set(...)`)
 * starting at `index` in `lowerCss`, allowing optional ASCII whitespace before `(`.
 * @param {string} lowerCss Lowercased CSS string.
 * @param {number} index Candidate start index.
 * @returns {{ kind: "image-set" | "url", openParenIndex: number } | null}
 */
function matchCssUrlFunctionAt(lowerCss, index) {
    const prevChar = index > 0 ? lowerCss[index - 1] : "";
    if (prevChar.length > 0 && isCssIdChar(prevChar) && prevChar !== ":") {
        return null;
    }
    /** @type {Array<{ kind: "image-set" | "url", token: string }>} */
    const candidates = [
        { kind: "url", token: "url" },
        { kind: "image-set", token: "image-set" },
        { kind: "image-set", token: "-webkit-image-set" },
    ];
    for (const candidate of candidates) {
        if (!lowerCss.startsWith(candidate.token, index)) {
            continue;
        }
        let cursor = index + candidate.token.length;
        while (cursor < lowerCss.length && isCssWhitespace(lowerCss[cursor])) {
            cursor += 1;
        }
        if (lowerCss[cursor] === "(") {
            return { kind: candidate.kind, openParenIndex: cursor };
        }
    }
    return null;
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
 * Returns the lowercase local tag name of an XML/SVG/HTML element.
 * @param {Element} element Target DOM element.
 * @returns {string}
 */
function normalizedTagName(element) {
    const raw =
        typeof element.localName === "string" && element.localName.length > 0
            ? element.localName
            : String(element.tagName ?? "");
    return raw.toLowerCase();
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
        return normalizedTagName(xmlRoot) === "svg" ? xmlRoot : null;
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
    if (elementChildren.length !== 1 || normalizedTagName(elementChildren[0]) !== "svg") {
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
 * Removes an element safely from its parent node.
 * @param {Node} node Node to detach.
 */
function removeNode(node) {
    if (node.parentNode && typeof node.parentNode.removeChild === "function") {
        node.parentNode.removeChild(node);
    }
}

/**
 * Replaces every case-insensitive occurrence of literal `needle` with `replacement` in linear time.
 * @param {string} input Source string.
 * @param {string} needle Lowercase search token.
 * @param {string} replacement Replacement text.
 * @returns {string}
 */
function replaceCaseInsensitiveLiteral(input, needle, replacement) {
    const lower = input.toLowerCase();
    /** @type {Array<string>} */
    const segments = [];
    let cursor = 0;

    while (cursor < input.length) {
        const found = lower.indexOf(needle, cursor);
        if (found === -1) {
            segments.push(input.slice(cursor));
            break;
        }
        segments.push(input.slice(cursor, found), replacement);
        cursor = found + needle.length;
    }
    return segments.join("");
}

/**
 * Rewrites `#oldId` CSS selectors and `url(#oldId)` references inside `<style>` text using `idMap`.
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
        const ch = cssText[index];
        if (quote.length > 0) {
            output.push(ch);
            if (ch === quote) {
                quote = "";
            }
            index += 1;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            output.push(ch);
            index += 1;
            continue;
        }
        if (ch === "#") {
            let end = index + 1;
            while (end < cssText.length && isCssIdChar(cssText[end])) {
                end += 1;
            }
            const candidate = cssText.slice(index + 1, end);
            const mapped = idMap.get(candidate);
            output.push("#", mapped ?? candidate);
            index = end;
            continue;
        }
        output.push(ch);
        index += 1;
    }
    return output.join("");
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

/**
 * Sanitizes every `url(...)` and `image-set(...)` call inside CSS text, preserving only local `#fragment` URLs.
 * @param {string} css Input CSS string with comments stripped and escapes decoded.
 * @returns {string}
 */
function sanitizeCssFunctionUrlCalls(css) {
    const lower = css.toLowerCase();
    /** @type {Array<string>} */
    const segments = [];
    let cursor = 0;
    let index = 0;

    while (index < css.length) {
        const matched = matchCssUrlFunctionAt(lower, index);
        if (matched === null) {
            index += 1;
            continue;
        }
        segments.push(css.slice(cursor, index));
        const closeIndex = findCssClosingParen(css, matched.openParenIndex + 1);
        if (closeIndex === -1) {
            segments.push("none");
            cursor = css.length;
            break;
        }
        if (matched.kind === "url") {
            const rawTarget = css.slice(matched.openParenIndex + 1, closeIndex).trim();
            const unquoted = stripMatchingQuotes(rawTarget).trim();
            segments.push(SAFE_CSS_FRAGMENT_PATTERN.test(unquoted) ? `url(${unquoted})` : "none");
        } else {
            segments.push("none");
        }
        cursor = closeIndex + 1;
        index = cursor;
    }

    if (cursor < css.length) {
        segments.push(css.slice(cursor));
    }
    return segments.join("");
}

/**
 * Sanitizes all attributes on one surviving element node in place.
 * @param {Element} element Target element.
 */
function sanitizeElementAttributes(element) {
    const pairs = extractAttributePairs(element);
    for (const [rawName, rawValue] of pairs) {
        const lowerName = rawName.toLowerCase();
        if (lowerName.startsWith("on") || FORBIDDEN_ATTRIBUTE_NAMES.has(lowerName)) {
            element.removeAttribute(rawName);
            continue;
        }
        if (URL_REFERENCE_ATTRIBUTES.has(lowerName)) {
            const trimmed = rawValue.trim();
            if (!FRAGMENT_REFERENCE_PATTERN.test(trimmed)) {
                element.removeAttribute(rawName);
            }
            continue;
        }
        if (lowerName === "style") {
            const sanitizedStyle = sanitizeCssText(rawValue);
            if (sanitizedStyle.length === 0) {
                element.removeAttribute(rawName);
            } else {
                element.setAttribute(rawName, sanitizedStyle);
            }
        }
    }
}

/**
 * Walks an SVG element tree iteratively using an explicit stack, pruning disallowed elements
 * and sanitizing attributes and `<style>` blocks without nested loops or recursion.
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
        const tag = normalizedTagName(element);
        if (element !== rootElement && !ALLOWED_SVG_AND_LABEL_TAGS.has(tag)) {
            removeNode(element);
            continue;
        }
        sanitizeElementAttributes(element);
        if (tag === "style") {
            element.textContent = sanitizeCssText(element.textContent ?? "");
            continue;
        }
        pushChildElementsToStack(element, stack);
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
 * Rewrites one element's attributes (`href`, `xlink:href`, `aria-labelledby`, `aria-describedby`,
 * `style`, and SVG `url(#...)` presentation attributes) to reference mount-scoped IDs.
 * @param {Element} element Target SVG or HTML label element.
 * @param {Map<string, string>} idMap Map from original ID to mount-scoped ID.
 */
function rewriteElementIdAttributes(element, idMap) {
    const pairs = extractAttributePairs(element);
    for (const [rawName, rawValue] of pairs) {
        const lowerName = rawName.toLowerCase();
        if (lowerName === "id") {
            continue;
        }
        if (URL_REFERENCE_ATTRIBUTES.has(lowerName)) {
            const trimmed = rawValue.trim();
            if (trimmed.startsWith("#")) {
                const mapped = idMap.get(trimmed.slice(1));
                if (mapped) {
                    element.setAttribute(rawName, `#${mapped}`);
                }
            }
            continue;
        }
        if (ID_LIST_ATTRIBUTES.has(lowerName)) {
            const updated = rawValue
                .split(/\s+/)
                .map((token) => idMap.get(token) ?? token)
                .join(" ");
            if (updated !== rawValue) {
                element.setAttribute(rawName, updated);
            }
            continue;
        }
        if (rawValue.includes("#")) {
            const rewritten = rewriteUrlFragmentReferences(rawValue, idMap);
            if (rewritten !== rawValue) {
                element.setAttribute(rawName, rewritten);
            }
        }
    }
}

/**
 * Namespaces every declared `id` inside `rootElement` with `idPrefix` and rewrites all internal
 * fragment, CSS selector, and `aria-*` references so duplicate cached diagrams and Split View panes
 * never collide on DOM IDs.
 * @param {Element} rootElement Root `<svg>` element.
 * @param {string} idPrefix Unique per-mount prefix (for example `mmd-m1-`).
 */
function scopeSvgIds(rootElement, idPrefix) {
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
        if (normalizedTagName(element) === "style") {
            element.textContent = rewriteCssIdReferences(element.textContent ?? "", idMap);
            continue;
        }
        rewriteElementIdAttributes(element, idMap);
    }
}

/**
 * Strips `@font-face { ... }` blocks from CSS in linear time to prevent external font fetches
 * and global font-family pollution.
 * @param {string} css Input CSS string.
 * @returns {string}
 */
function stripAtFontFaceRules(css) {
    const lower = css.toLowerCase();
    /** @type {Array<string>} */
    const segments = [];
    let cursor = 0;

    while (cursor < css.length) {
        const found = lower.indexOf("@font-face", cursor);
        if (found === -1) {
            segments.push(css.slice(cursor));
            break;
        }
        segments.push(css.slice(cursor, found));
        const openBrace = css.indexOf("{", found + 10);
        if (openBrace === -1) {
            break;
        }
        const closeBrace = findMatchingBrace(css, openBrace + 1);
        if (closeBrace === -1) {
            break;
        }
        cursor = closeBrace + 1;
    }
    return segments.join("");
}

/**
 * Finds the matching `}` for an opening `{` starting at `bodyStart`, respecting quoted strings.
 * @param {string} css CSS text.
 * @param {number} bodyStart Index immediately after `{`.
 * @returns {number}
 */
function findMatchingBrace(css, bodyStart) {
    let depth = 1;
    let quote = "";
    for (let index = bodyStart; index < css.length; index += 1) {
        const ch = css[index];
        if (quote.length > 0) {
            if (ch === quote) {
                quote = "";
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "{") {
            depth += 1;
        } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return -1;
}

/**
 * Strips CSS `@import ...;` statements in linear time.
 * @param {string} css Input CSS string.
 * @returns {string}
 */
function stripAtImportRules(css) {
    const lower = css.toLowerCase();
    /** @type {Array<string>} */
    const segments = [];
    let cursor = 0;

    while (cursor < css.length) {
        const found = lower.indexOf("@import", cursor);
        if (found === -1) {
            segments.push(css.slice(cursor));
            break;
        }
        segments.push(css.slice(cursor, found));
        const endIndex = css.indexOf(";", found + 7);
        if (endIndex === -1) {
            break;
        }
        cursor = endIndex + 1;
    }
    return segments.join("");
}

/**
 * Removes all CSS block comments outside quoted strings in linear `O(N)` time so comment-split
 * obfuscation cannot bypass downstream URL or at-rule sanitization.
 * @param {string} css Raw CSS string.
 * @returns {string}
 */
function stripCssComments(css) {
    if (!css.includes("/*")) {
        return css;
    }
    /** @type {Array<string>} */
    const output = [];
    let quote = "";
    let index = 0;

    while (index < css.length) {
        const ch = css[index];
        if (quote.length > 0) {
            output.push(ch);
            if (ch === "\\" && index + 1 < css.length) {
                output.push(css[index + 1]);
                index += 2;
                continue;
            }
            if (ch === quote) {
                quote = "";
            }
            index += 1;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            output.push(ch);
            index += 1;
            continue;
        }
        if (ch === "/" && css[index + 1] === "*") {
            const closeIndex = css.indexOf("*/", index + 2);
            if (closeIndex === -1) {
                break;
            }
            index = closeIndex + 2;
            continue;
        }
        output.push(ch);
        index += 1;
    }
    return output.join("");
}

/**
 * Strips legacy script-capable CSS tokens (`expression(`, `-moz-binding`, `behavior:`, `javascript:`, `vbscript:`).
 * @param {string} css Input CSS string.
 * @returns {string}
 */
function stripDangerousCssTokens(css) {
    const dangerousTokens = [
        "expression(",
        "-moz-binding",
        "behavior:",
        "javascript:",
        "vbscript:",
    ];
    let current = css;
    for (const token of dangerousTokens) {
        current = replaceCaseInsensitiveLiteral(current, token, "");
    }
    return current;
}

/**
 * Removes one matching outer pair of single or double quotes when present.
 * @param {string} raw Raw trimmed token.
 * @returns {string}
 */
function stripMatchingQuotes(raw) {
    if (
        raw.length >= 2 &&
        ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
    ) {
        return raw.slice(1, -1);
    }
    return raw;
}
