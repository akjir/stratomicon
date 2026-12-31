// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe DOM element, SVG namespace icon, class composition, keyboard badge, and layout
 * geometry utilities shared across `stratomicon-ui` modules and plugins.
 */

const BLOCKED_ATTR_NAMES = new Set([
    "action",
    "class",
    "data",
    "formaction",
    "href",
    "is",
    "ping",
    "poster",
    "src",
    "srcdoc",
    "srcset",
    "style",
    "xlink:href",
    "xml:base",
    "xmlns",
]);
const BLOCKED_TAG_NAMES = new Set([
    "applet",
    "base",
    "embed",
    "iframe",
    "link",
    "math",
    "meta",
    "noscript",
    "object",
    "script",
    "style",
    "svg",
    "template",
]);
const CONTENT_EDITABLE_ATTR_SELECTOR = "[contenteditable]";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const EDITABLE_TAG_NAMES = new Set(["INPUT", "SELECT", "TEXTAREA"]);
const ICON_SIZE_CLASSES = Object.freeze({
    md: "",
    sm: "skit-icon-sm",
    xs: "skit-icon-xs",
});
const MAX_CHILD_DEPTH = 16;
const MAX_SCROLL_ANCESTOR_DEPTH = 64;
const MAX_SVG_ATTR_LENGTH = 128;
const SAFE_SVG_FILL_PATTERN =
    /^(?:none|currentcolor|transparent|#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]{2,32}|var\(--[a-z0-9_-]{1,64}\)|(?:rgb|rgba|hsl|hsla)\([0-9a-z.,%/\s+-]{1,64}\))$/i;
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
const SAFE_SVG_STROKE_WIDTH_PATTERN = /^\d+(?:\.\d+)?(?:px|em|rem|%)?$/i;
const SVG_DISALLOWED_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const SVG_URL_FUNCTION_PATTERN = /url\s*\(/i;
const SVG_VIEWBOX_PATTERN =
    /^-?\d+(?:\.\d+)?(?:\s+|,\s*)-?\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?$/;
const VALID_ATTR_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;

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
    const normalizedTagName = typeof tagName === "string" ? tagName.trim().toLowerCase() : "";
    if (normalizedTagName.length === 0 || BLOCKED_TAG_NAMES.has(normalizedTagName)) {
        throw new RangeError(`Disallowed HTML element tag: ${String(tagName)}`);
    }
    const safeOptions = options ?? {};
    const element = documentObject.createElement(normalizedTagName);
    const resolvedClass = composeClasses(safeOptions.className);
    if (resolvedClass.length > 0) {
        element.className = resolvedClass;
    }
    const explicitType =
        typeof safeOptions.type === "string" && safeOptions.type.length > 0
            ? safeOptions.type
            : null;
    if (explicitType !== null) {
        /** @type {HTMLButtonElement | HTMLInputElement} */ (element).type = explicitType;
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
        applyAttributes(element, safeOptions.attrs, { blockTypeAttr: explicitType !== null });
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
    const resolvedViewBox = isValidSvgViewBox(safeOptions.viewBox)
        ? safeOptions.viewBox.trim()
        : "0 0 24 24";
    svg.setAttribute("viewBox", resolvedViewBox);
    svg.setAttribute("aria-hidden", "true");
    if (isSafeSvgFill(safeOptions.fill)) {
        svg.setAttribute("fill", safeOptions.fill.trim());
    }
    if (isSafeSvgStrokeWidth(safeOptions.strokeWidth)) {
        svg.setAttribute("stroke-width", safeOptions.strokeWidth.trim());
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
        applyAttributes(node, attributes, { rejectSvgUrlValues: true });
        svg.appendChild(node);
    }
    return svg;
}

/**
 * Returns true when `target` is an interactive text/form editing control or inside one.
 * Handles Shadow DOM nodes, SVG nodes, and nested text nodes inside `[contenteditable]` ancestors.
 * @param {unknown} target Event target node.
 * @returns {boolean}
 */
export function isEditableTarget(target) {
    if (!target || typeof target !== "object") {
        return false;
    }
    const element = /** @type {Record<string, any>} */ (target);
    const directStatus = classifyNodeEditability(element);
    if (directStatus === "editable") {
        return true;
    }
    if (directStatus === "non_editable") {
        return false;
    }

    let ancestor = element.parentElement ?? element.parentNode ?? null;
    while (ancestor !== null && ancestor !== undefined) {
        const ancestorStatus = classifyNodeEditability(ancestor);
        if (ancestorStatus === "editable") {
            return true;
        }
        if (ancestorStatus === "non_editable") {
            return false;
        }
        ancestor = ancestor.parentElement ?? ancestor.parentNode ?? null;
    }

    const closestContentEditable =
        typeof element.closest === "function"
            ? element.closest(CONTENT_EDITABLE_ATTR_SELECTOR)
            : typeof element.parentElement?.closest === "function"
              ? element.parentElement.closest(CONTENT_EDITABLE_ATTR_SELECTOR)
              : null;
    return classifyNodeEditability(closestContentEditable) === "editable";
}

/**
 * Preserves scroll offsets across `target` and its scrolled ancestors while `mutate` updates DOM
 * children, locking descendant `minHeight` during replacement to prevent height-collapse clamping
 * and restoring previous inline styles and scroll offsets in `finally`.
 * @template T
 * @param {ParentNode | Element | null | undefined} target Target container being mutated.
 * @param {() => T} mutate Synchronous DOM mutation callback.
 * @param {UiPreserveScrollOptions | null} [options] Optional explicit scroll container and minHeight lock toggle.
 * @returns {T | undefined}
 */
export function preserveScrollPosition(target, mutate, options = {}) {
    if (typeof mutate !== "function") {
        return undefined;
    }
    if (!target || typeof target !== "object") {
        return mutate();
    }
    const safeOptions = options ?? {};
    const scrolledContainers = collectScrolledContainers(
        target,
        safeOptions.scrollContainer ?? null
    );
    if (scrolledContainers.length === 0) {
        return mutate();
    }

    const lockMinHeight = safeOptions.lockMinHeight !== false;
    const targetElement = /** @type {HTMLElement} */ (target);
    const hasScrolledAncestor = scrolledContainers.some(
        (entry) => entry.element !== targetElement && entry.scrollTop > 0
    );
    let lockedMinHeight = false;
    let previousMinHeight = "";
    if (lockMinHeight && hasScrolledAncestor && targetElement.style) {
        const currentHeight = measureElementHeightPx(targetElement);
        if (currentHeight > 0) {
            previousMinHeight = targetElement.style.minHeight ?? "";
            targetElement.style.minHeight = `${Math.ceil(currentHeight)}px`;
            lockedMinHeight = true;
        }
    }

    try {
        return mutate();
    } finally {
        if (lockedMinHeight && targetElement.style) {
            targetElement.style.minHeight = previousMinHeight;
        }
        restoreScrolledContainers(scrolledContainers);
    }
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
 * Replaces all children of `parent` safely without parsing strings as HTML, preserving ancestor
 * scroll positions by default (`options.preserveScroll !== false`).
 * @param {Document} documentObject DOM document factory.
 * @param {ParentNode} parent Target container element.
 * @param {UiChildInput} children Replacement children.
 * @param {UiReplaceChildrenOptions | null} [options] Optional scroll-preservation controls.
 */
export function replaceChildrenSafe(documentObject, parent, children, options = null) {
    const nodes = collectSafeChildNodes(documentObject, children);
    if (options?.preserveScroll === false) {
        parent.replaceChildren(...nodes);
        return;
    }
    preserveScrollPosition(
        parent,
        () => {
            parent.replaceChildren(...nodes);
        },
        options
    );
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
 * Copies safe own string attributes from `attributes` onto `element`, validating attribute names
 * and rejecting event handlers, executable URL/srcdoc/style/class/xmlns attributes, prototype
 * property names, optional explicit `type` overrides, and SVG `url()` paint references.
 * @param {Element} element Destination DOM or SVG element.
 * @param {Readonly<Record<string, string | null | undefined>> | null | undefined} attributes Attribute map.
 * @param {{ blockTypeAttr?: boolean, rejectSvgUrlValues?: boolean }} [options] Optional hardening flags.
 */
function applyAttributes(element, attributes, options = {}) {
    if (!attributes || typeof attributes !== "object") {
        return;
    }
    const blockTypeAttr = options.blockTypeAttr === true;
    const rejectSvgUrlValues = options.rejectSvgUrlValues === true;
    for (const key of Object.keys(attributes)) {
        if (!Object.hasOwn(attributes, key)) {
            continue;
        }
        const value = attributes[key];
        if (typeof value !== "string") {
            continue;
        }
        const trimmedName = key.trim();
        if (isBlockedAttributeName(trimmedName)) {
            continue;
        }
        if (blockTypeAttr && trimmedName.toLowerCase() === "type") {
            continue;
        }
        if (
            rejectSvgUrlValues &&
            (SVG_URL_FUNCTION_PATTERN.test(value) || SVG_DISALLOWED_CONTROL_PATTERN.test(value))
        ) {
            continue;
        }
        element.setAttribute(trimmedName, value);
    }
}

/**
 * Classifies one DOM node as directly editable, explicitly non-editable, or inheriting from ancestors.
 * @param {unknown} node Candidate DOM node.
 * @returns {"editable" | "inherit" | "non_editable"}
 */
function classifyNodeEditability(node) {
    if (!node || typeof node !== "object") {
        return "inherit";
    }
    const candidate = /** @type {Record<string, any>} */ (node);
    const tagName = typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
    if (EDITABLE_TAG_NAMES.has(tagName)) {
        return "editable";
    }
    if (candidate.isContentEditable === true) {
        return "editable";
    }
    if (candidate.isContentEditable === false) {
        return "non_editable";
    }
    if (typeof candidate.getAttribute === "function") {
        const contentEditable = candidate.getAttribute("contenteditable");
        if (typeof contentEditable === "string") {
            const normalized = contentEditable.toLowerCase();
            if (normalized === "" || normalized === "true" || normalized === "plaintext-only") {
                return "editable";
            }
            if (normalized === "false") {
                return "non_editable";
            }
        }
    }
    return "inherit";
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
 * Collects unique scrolled ancestor (and optional explicit) elements with positive finite scroll offsets.
 * @param {ParentNode | Element} target Starting DOM container.
 * @param {Element | null} explicitScrollContainer Optional caller-supplied scroll container.
 * @returns {Array<{ element: HTMLElement, scrollLeft: number, scrollTop: number }>}
 */
function collectScrolledContainers(target, explicitScrollContainer) {
    /** @type {Array<{ element: HTMLElement, scrollLeft: number, scrollTop: number }>} */
    const snapshots = [];
    /** @type {Set<object>} */
    const recorded = new Set();

    const recordIfScrolled = (candidate) => {
        if (!candidate || typeof candidate !== "object" || recorded.has(candidate)) {
            return;
        }
        recorded.add(candidate);
        const element = /** @type {HTMLElement} */ (candidate);
        const rawTop = element.scrollTop;
        const rawLeft = element.scrollLeft;
        const scrollTop =
            typeof rawTop === "number" && Number.isFinite(rawTop) && rawTop > 0 ? rawTop : 0;
        const scrollLeft =
            typeof rawLeft === "number" && Number.isFinite(rawLeft) && rawLeft > 0 ? rawLeft : 0;
        if (scrollTop > 0 || scrollLeft > 0) {
            snapshots.push({ element, scrollLeft, scrollTop });
        }
    };

    if (explicitScrollContainer !== null && explicitScrollContainer !== undefined) {
        recordIfScrolled(explicitScrollContainer);
    }

    /** @type {Set<object>} */
    const visited = new Set();
    let current = /** @type {any} */ (target);
    for (
        let depth = 0;
        depth < MAX_SCROLL_ANCESTOR_DEPTH && current !== null && current !== undefined;
        depth += 1
    ) {
        if (typeof current !== "object" || visited.has(current)) {
            break;
        }
        visited.add(current);
        if (current.nodeType === 1) {
            recordIfScrolled(current);
        }
        current = current.parentElement ?? current.parentNode ?? null;
    }
    return snapshots;
}

/**
 * Returns true when a trimmed attribute name is syntactically invalid or blocked for security
 * or prototype safety.
 * @param {string} trimmedName Trimmed attribute name.
 * @returns {boolean}
 */
function isBlockedAttributeName(trimmedName) {
    if (trimmedName.length === 0 || !VALID_ATTR_NAME_PATTERN.test(trimmedName)) {
        return true;
    }
    const normalizedName = trimmedName.toLowerCase();
    return (
        normalizedName.startsWith("on") ||
        BLOCKED_ATTR_NAMES.has(normalizedName) ||
        normalizedName === "__proto__" ||
        normalizedName === "constructor" ||
        normalizedName === "prototype"
    );
}

/**
 * Returns true when `rawFill` is a safe bounded SVG `fill` token without `url()` or control chars.
 * @param {unknown} rawFill Candidate SVG `fill` attribute value.
 * @returns {rawFill is string}
 */
function isSafeSvgFill(rawFill) {
    if (typeof rawFill !== "string") {
        return false;
    }
    const trimmed = rawFill.trim();
    return (
        trimmed.length > 0 &&
        trimmed.length <= MAX_SVG_ATTR_LENGTH &&
        !CONTROL_CHAR_PATTERN.test(trimmed) &&
        !SVG_URL_FUNCTION_PATTERN.test(trimmed) &&
        SAFE_SVG_FILL_PATTERN.test(trimmed)
    );
}

/**
 * Returns true when `rawStrokeWidth` is a safe bounded numeric SVG `stroke-width` token.
 * @param {unknown} rawStrokeWidth Candidate SVG `stroke-width` attribute value.
 * @returns {rawStrokeWidth is string}
 */
function isSafeSvgStrokeWidth(rawStrokeWidth) {
    if (typeof rawStrokeWidth !== "string") {
        return false;
    }
    const trimmed = rawStrokeWidth.trim();
    return (
        trimmed.length > 0 &&
        trimmed.length <= MAX_SVG_ATTR_LENGTH &&
        !CONTROL_CHAR_PATTERN.test(trimmed) &&
        !SVG_URL_FUNCTION_PATTERN.test(trimmed) &&
        SAFE_SVG_STROKE_WIDTH_PATTERN.test(trimmed)
    );
}

/**
 * Returns true when `rawViewBox` matches a valid four-number SVG `viewBox` specification.
 * @param {unknown} rawViewBox Candidate SVG `viewBox` attribute value.
 * @returns {rawViewBox is string}
 */
function isValidSvgViewBox(rawViewBox) {
    if (typeof rawViewBox !== "string") {
        return false;
    }
    const trimmed = rawViewBox.trim();
    return (
        trimmed.length > 0 &&
        trimmed.length <= MAX_SVG_ATTR_LENGTH &&
        !CONTROL_CHAR_PATTERN.test(trimmed) &&
        SVG_VIEWBOX_PATTERN.test(trimmed)
    );
}

/**
 * Reads an element's positive rendered height in pixels without forcing style computations.
 * @param {Element} element Target element.
 * @returns {number}
 */
function measureElementHeightPx(element) {
    const rect = readBoundingRect(element);
    if (rect !== null && rect.height > 0) {
        return rect.height;
    }
    const offsetHeight = /** @type {{ offsetHeight?: unknown }} */ (element)?.offsetHeight;
    return typeof offsetHeight === "number" && Number.isFinite(offsetHeight) && offsetHeight > 0
        ? offsetHeight
        : 0;
}

/**
 * Restores saved positive scroll offsets when DOM replacement shifted or clamped scroll state,
 * batching all scroll-offset reads before applying writes across nested scroll containers.
 * @param {Array<{ element: HTMLElement, scrollLeft: number, scrollTop: number }>} snapshots Captured scroll states.
 */
function restoreScrolledContainers(snapshots) {
    /** @type {Array<{ element: HTMLElement, nextLeft: number | null, nextTop: number | null }>} */
    const pendingWrites = [];
    for (const entry of snapshots) {
        const nextTop =
            entry.scrollTop > 0 && entry.element.scrollTop !== entry.scrollTop
                ? entry.scrollTop
                : null;
        const nextLeft =
            entry.scrollLeft > 0 && entry.element.scrollLeft !== entry.scrollLeft
                ? entry.scrollLeft
                : null;
        if (nextTop !== null || nextLeft !== null) {
            pendingWrites.push({ element: entry.element, nextLeft, nextTop });
        }
    }
    for (const write of pendingWrites) {
        if (write.nextTop !== null) {
            write.element.scrollTop = write.nextTop;
        }
        if (write.nextLeft !== null) {
            write.element.scrollLeft = write.nextLeft;
        }
    }
}
