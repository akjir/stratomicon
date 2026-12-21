// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe DOM element, SVG namespace icon, class composition, keyboard badge, and layout
 * geometry utilities shared across `stratomicon-ui` modules and plugins.
 */

const BLOCKED_ATTR_NAMES = new Set([
    "action",
    "formaction",
    "href",
    "ping",
    "poster",
    "src",
    "srcdoc",
    "style",
    "xlink:href",
]);
const EDITABLE_TAG_NAMES = new Set(["INPUT", "SELECT", "TEXTAREA"]);
const ICON_SIZE_CLASSES = Object.freeze({
    md: "",
    sm: "skit-icon-sm",
    xs: "skit-icon-xs",
});
const MAX_CHILD_DEPTH = 16;
const SAFE_SVG_SHAPE_TAGS = new Set([
    "circle",
    "ellipse",
    "g",
    "line",
    "path",
    "polygon",
    "polyline",
    "rect",
]);

export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Safely appends an iterable of DOM nodes or text strings to `parent`, batching via a fragment.
 * Plain strings become text nodes and are never parsed as HTML.
 * @param {Document} documentObject DOM document factory.
 * @param {ParentNode} parent Destination container node.
 * @param {UiChildInput} children Child node, string, or nested iterable of children.
 */
export function appendChildren(documentObject, parent, children) {
    const nodes = collectSafeChildNodes(documentObject, children);
    if (nodes.length === 0) {
        return;
    }
    if (nodes.length === 1) {
        parent.appendChild(nodes[0]);
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    for (const node of nodes) {
        fragment.appendChild(node);
    }
    parent.appendChild(fragment);
}

/**
 * Attaches an event listener and passes `{ signal }` only when `signal` is a valid
 * `AbortSignal`-like object so standard DOM and Node `EventTarget` never throw on `{ signal: null }`.
 * @param {{ addEventListener: Function }} target Event target (DOM element, Document, or EventTarget).
 * @param {string} eventType Event type name.
 * @param {Function} listener Event callback.
 * @param {AbortSignal | null | undefined} [signal] Optional abort signal.
 */
export function attachOptionalSignalListener(target, eventType, listener, signal) {
    if (
        signal !== null &&
        signal !== undefined &&
        typeof signal === "object" &&
        typeof signal.aborted === "boolean" &&
        typeof signal.addEventListener === "function"
    ) {
        target.addEventListener(eventType, listener, { signal });
        return;
    }
    target.addEventListener(eventType, listener);
}

/**
 * Clamps a finite numeric value between `minimum` and `maximum`.
 * @param {number} value Candidate number.
 * @param {number} minimum Lower inclusive bound.
 * @param {number} maximum Upper inclusive bound.
 * @returns {number}
 */
export function clampNumber(value, minimum, maximum) {
    const safeMin = Number.isFinite(minimum) ? minimum : 0;
    const safeMax = Number.isFinite(maximum) ? Math.max(safeMin, maximum) : safeMin;
    if (!Number.isFinite(value)) {
        return safeMin;
    }
    return Math.max(safeMin, Math.min(safeMax, value));
}

/**
 * Joins and deduplicates space-separated CSS class tokens while ignoring empty or falsy entries.
 * @param {...(string | ReadonlyArray<string | false | null | undefined> | false | null | undefined)} inputs Class tokens.
 * @returns {string}
 */
export function composeClasses(...inputs) {
    /** @type {Set<string>} */
    const unique = new Set();
    for (const entry of inputs) {
        if (typeof entry === "string") {
            addSplitClassTokens(unique, entry);
        } else if (Array.isArray(entry)) {
            addClassTokenArray(unique, entry);
        }
    }
    return Array.from(unique).join(" ");
}

/**
 * Creates a DOM element using strictly safe properties (`textContent`, `setAttribute`, `className`).
 * @param {Document} documentObject DOM document factory.
 * @param {string} tagName HTML element tag name.
 * @param {UiElementOptions | null} [options] Optional safe element attributes and properties.
 * @returns {HTMLElement}
 */
export function createElement(documentObject, tagName, options = {}) {
    const safeOptions = options ?? {};
    const element = documentObject.createElement(tagName);
    const resolvedClass = composeClasses(safeOptions.className);
    if (resolvedClass.length > 0) {
        element.className = resolvedClass;
    }
    if (typeof safeOptions.type === "string" && safeOptions.type.length > 0) {
        /** @type {HTMLButtonElement | HTMLInputElement} */ (element).type = safeOptions.type;
    }
    if (typeof safeOptions.textContent === "string") {
        element.textContent = safeOptions.textContent;
    }
    if (typeof safeOptions.value === "string") {
        /** @type {HTMLInputElement | HTMLTextAreaElement} */ (element).value = safeOptions.value;
    }
    if (typeof safeOptions.placeholder === "string") {
        /** @type {HTMLInputElement} */ (element).placeholder = safeOptions.placeholder;
    }
    if (typeof safeOptions.title === "string") {
        element.title = safeOptions.title;
    }
    if (safeOptions.hidden === true) {
        element.hidden = true;
    }
    if (safeOptions.disabled === true) {
        /** @type {HTMLButtonElement | HTMLInputElement} */ (element).disabled = true;
    }
    if (safeOptions.attrs && typeof safeOptions.attrs === "object") {
        applyAttributes(element, safeOptions.attrs);
    }
    if (safeOptions.children !== undefined && safeOptions.children !== null) {
        appendChildren(documentObject, element, safeOptions.children);
    }
    return element;
}

/**
 * Creates a styled `<kbd>` keycap badge for keyboard shortcut references.
 * @param {Document} documentObject DOM document factory.
 * @param {string} keyLabel Display label for the keycap.
 * @returns {HTMLElement}
 */
export function createKbdBadge(documentObject, keyLabel) {
    return createElement(documentObject, "kbd", {
        className: "skit-kbd",
        textContent: keyLabel,
    });
}

/**
 * Builds an inline SVG element strictly via `createElementNS` and allowlisted shape descriptors.
 * @param {Document} documentObject DOM document factory.
 * @param {ReadonlyArray<readonly [string, Readonly<Record<string, string>> | null | undefined]>} shapes Primitive SVG descriptors.
 * @param {UiSvgIconOptions | null} [options] Optional SVG presentation attributes.
 * @returns {Element}
 */
export function createSvgIcon(documentObject, shapes, options = {}) {
    const safeOptions = options ?? {};
    const createSvgNode =
        typeof documentObject.createElementNS === "function"
            ? (tag) => documentObject.createElementNS(SVG_NAMESPACE, tag)
            : (tag) => documentObject.createElement(tag);

    const svg = createSvgNode("svg");
    const sizeClass =
        typeof safeOptions.size === "string" && Object.hasOwn(ICON_SIZE_CLASSES, safeOptions.size)
            ? ICON_SIZE_CLASSES[safeOptions.size]
            : "";
    const className = composeClasses("skit-icon", sizeClass, safeOptions.className);
    svg.setAttribute("class", className);
    svg.setAttribute("viewBox", safeOptions.viewBox ?? "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    if (typeof safeOptions.fill === "string") {
        svg.setAttribute("fill", safeOptions.fill);
    }
    if (typeof safeOptions.strokeWidth === "string") {
        svg.setAttribute("stroke-width", safeOptions.strokeWidth);
    }

    const safeShapes = Array.isArray(shapes) ? shapes : [];
    for (const descriptor of safeShapes) {
        if (!Array.isArray(descriptor)) {
            continue;
        }
        const [shapeTag, attributes] = descriptor;
        if (typeof shapeTag !== "string" || !SAFE_SVG_SHAPE_TAGS.has(shapeTag)) {
            continue;
        }
        const node = createSvgNode(shapeTag);
        applyAttributes(node, attributes);
        svg.appendChild(node);
    }
    return svg;
}

/**
 * Returns true when `target` is an interactive text/form editing control or inside one.
 * @param {unknown} target Event target node.
 * @returns {boolean}
 */
export function isEditableTarget(target) {
    if (!target || typeof target !== "object") {
        return false;
    }
    const element = /** @type {{ isContentEditable?: boolean, parentElement?: { isContentEditable?: boolean } | null, tagName?: string }} */ (
        target
    );
    if (element.isContentEditable === true || element.parentElement?.isContentEditable === true) {
        return true;
    }
    const tagName = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
    return EDITABLE_TAG_NAMES.has(tagName);
}

/**
 * Reads an element's viewport bounding rectangle safely, returning `null` if unavailable.
 * @param {Element | null | undefined} element Target DOM element.
 * @returns {UiBoundingRect | null}
 */
export function readBoundingRect(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") {
        return null;
    }
    const rect = element.getBoundingClientRect();
    if (
        !rect ||
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.right) ||
        !Number.isFinite(rect.bottom)
    ) {
        return null;
    }
    return {
        bottom: rect.bottom,
        height: Number.isFinite(rect.height) ? rect.height : rect.bottom - rect.top,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        width: Number.isFinite(rect.width) ? rect.width : rect.right - rect.left,
    };
}

/**
 * Replaces all children of `parent` safely without parsing strings as HTML.
 * @param {Document} documentObject DOM document factory.
 * @param {ParentNode} parent Target container element.
 * @param {UiChildInput} children Replacement children.
 */
export function replaceChildrenSafe(documentObject, parent, children) {
    const nodes = collectSafeChildNodes(documentObject, children);
    parent.replaceChildren(...nodes);
}

/**
 * Adds every non-empty string token from an array entry into `targetSet`.
 * @param {Set<string>} targetSet Accumulating unique class set.
 * @param {ReadonlyArray<string | false | null | undefined>} items Token array.
 */
function addClassTokenArray(targetSet, items) {
    for (const item of items) {
        if (typeof item === "string") {
            addSplitClassTokens(targetSet, item);
        }
    }
}

/**
 * Splits a whitespace-delimited class string and inserts non-empty tokens into `targetSet`.
 * @param {Set<string>} targetSet Accumulating unique class set.
 * @param {string} rawClassString Space-separated class names.
 */
function addSplitClassTokens(targetSet, rawClassString) {
    const trimmed = rawClassString.trim();
    if (trimmed.length === 0) {
        return;
    }
    for (const token of trimmed.split(/\s+/)) {
        if (token.length > 0) {
            targetSet.add(token);
        }
    }
}

/**
 * Copies safe own string attributes from `attributes` onto `element`, trimming names and rejecting
 * event handlers, executable URL/srcdoc/style attributes, and prototype property names.
 * @param {Element} element Destination DOM or SVG element.
 * @param {Readonly<Record<string, string | null | undefined>> | null | undefined} attributes Attribute map.
 */
function applyAttributes(element, attributes) {
    if (!attributes || typeof attributes !== "object") {
        return;
    }
    for (const key of Object.keys(attributes)) {
        if (!Object.hasOwn(attributes, key)) {
            continue;
        }
        const value = attributes[key];
        if (typeof value !== "string") {
            continue;
        }
        const trimmedName = key.trim();
        const normalizedName = trimmedName.toLowerCase();
        if (isBlockedAttributeName(normalizedName)) {
            continue;
        }
        element.setAttribute(trimmedName, value);
    }
}

/**
 * Recursively collects safe DOM `Node` instances from a child value, nested array, or iterable.
 * Strings become text nodes and are never parsed as HTML; nesting beyond `MAX_CHILD_DEPTH` or
 * cyclic iterable references are safely ignored.
 * @param {Document} documentObject DOM document factory.
 * @param {unknown} input Candidate child node, string, or nested iterable.
 * @param {Array<Node>} result Output node accumulator.
 * @param {number} depth Current nesting depth.
 * @param {Set<object>} activeIterables Ancestor iterables currently being traversed.
 */
function collectChildNodesRecursive(documentObject, input, result, depth, activeIterables) {
    if (input === null || input === undefined || input === false || depth > MAX_CHILD_DEPTH) {
        return;
    }
    if (typeof input === "string") {
        result.push(documentObject.createTextNode(input));
        return;
    }
    if (typeof input !== "object") {
        return;
    }
    if ("nodeType" in input) {
        result.push(/** @type {Node} */ (input));
        return;
    }
    if (depth >= MAX_CHILD_DEPTH || activeIterables.has(input)) {
        return;
    }
    const iteratorFactory = /** @type {{ [Symbol.iterator]?: unknown }} */ (input)[Symbol.iterator];
    if (typeof iteratorFactory !== "function") {
        return;
    }
    activeIterables.add(input);
    try {
        for (const item of /** @type {Iterable<unknown>} */ (input)) {
            collectChildNodesRecursive(documentObject, item, result, depth + 1, activeIterables);
        }
    } finally {
        activeIterables.delete(input);
    }
}

/**
 * Normalizes a child value or nested iterable of child values into safe DOM `Node` instances.
 * @param {Document} documentObject DOM document factory.
 * @param {UiChildInput} input Candidate child node, string, or nested iterable.
 * @returns {Array<Node>}
 */
function collectSafeChildNodes(documentObject, input) {
    /** @type {Array<Node>} */
    const result = [];
    collectChildNodesRecursive(documentObject, input, result, 0, new Set());
    return result;
}

/**
 * Returns true when a trimmed lowercase attribute name is blocked for security or prototype safety.
 * @param {string} normalizedName Trimmed lowercase attribute name.
 * @returns {boolean}
 */
function isBlockedAttributeName(normalizedName) {
    return (
        normalizedName.length === 0 ||
        /\s/.test(normalizedName) ||
        normalizedName.startsWith("on") ||
        BLOCKED_ATTR_NAMES.has(normalizedName) ||
        normalizedName === "__proto__" ||
        normalizedName === "constructor" ||
        normalizedName === "prototype"
    );
}
