// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained sandbox DOM, SVG icon, class composition, and Tier 2 theme token helper factory.
 * Captures zero module-level bindings so `createSandboxDomAndTheme.toString()` executes directly
 * inside isolated `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the frozen `context.ui.dom` and `context.ui.theme` namespaces plus shared safe-DOM
 * primitives used by sibling sandbox UI kit modules.
 * @param {{
 *   documentObject: any,
 *   getThemeState: () => { cssVars: Record<string, string>, theme: "dark" | "light", tokens: Record<string, string> },
 * }} runtimeDeps Bound sandbox document and live theme state reader.
 */
export function createSandboxDomAndTheme(runtimeDeps) {
    const { documentObject, getThemeState } = runtimeDeps;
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
    const MAX_SVG_ATTR_LENGTH = 128;
    const PLUGIN_CLASS_PART_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
    const PLUGIN_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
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
    const SANDBOX_UI_TOKENS = Object.freeze({
        accent: "--accent",
        accentSoft: "--accent-soft",
        bg: "--bg",
        border: "--border",
        borderSubtle: "--border-subtle",
        chromeBg: "--chrome-bg",
        danger: "--danger",
        dangerSoft: "--danger-soft",
        fontMono: "--font-mono",
        fontSans: "--font-sans",
        onAccent: "--on-accent",
        onDanger: "--on-danger",
        radius: "--radius",
        radiusSm: "--radius-sm",
        selectChevron: "--select-chevron",
        shadowPopover: "--shadow-popover",
        success: "--success",
        successSoft: "--success-soft",
        surface: "--surface",
        surfaceAlt: "--surface-alt",
        surfaceHover: "--surface-hover",
        template: "--template",
        templateSoft: "--template-soft",
        text: "--text",
        textMuted: "--text-muted",
        warn: "--warn",
        warnSoft: "--warn-soft",
        workspaceBg: "--workspace-bg",
    });
    /** @type {Set<string>} */
    const ALLOWED_TOKEN_VARS = new Set(Object.values(SANDBOX_UI_TOKENS));
    const SVG_DISALLOWED_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
    const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
    const SVG_URL_FUNCTION_PATTERN = /url\s*\(/i;
    const SVG_VIEWBOX_PATTERN =
        /^-?\d+(?:\.\d+)?(?:\s+|,\s*)-?\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?$/;
    const UI_Z_INDEX = Object.freeze({
        extensionOverlay: 1200,
        hostModal: 1220,
        local: 1,
        priorityTop: 1300,
        workspace: 20,
    });
    const VALID_ATTR_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;

    const clampNumber = (value, minimum, maximum) => {
        const safeMin = Number.isFinite(minimum) ? minimum : 0;
        const safeMax = Number.isFinite(maximum) ? Math.max(safeMin, maximum) : safeMin;
        if (!Number.isFinite(value)) {
            return safeMin;
        }
        return Math.max(safeMin, Math.min(safeMax, value));
    };

    const composeClasses = (...inputs) => {
        const unique = new Set();
        const addTokens = (raw) => {
            const trimmed = raw.trim();
            if (trimmed.length === 0) {
                return;
            }
            for (const token of trimmed.split(/\s+/)) {
                if (token.length > 0) {
                    unique.add(token);
                }
            }
        };
        for (const entry of inputs) {
            if (typeof entry === "string") {
                addTokens(entry);
            } else if (Array.isArray(entry)) {
                for (const item of entry) {
                    if (typeof item === "string") {
                        addTokens(item);
                    }
                }
            }
        }
        return Array.from(unique).join(" ");
    };

    const lookupClass = (table, key, fallback) =>
        typeof key === "string" && Object.hasOwn(table, key) ? table[key] : fallback;

    const isBlockedAttr = (trimmedName) => {
        if (trimmedName.length === 0 || !VALID_ATTR_NAME_PATTERN.test(trimmedName)) {
            return true;
        }
        const lower = trimmedName.toLowerCase();
        return (
            lower.startsWith("on") ||
            BLOCKED_ATTR_NAMES.has(lower) ||
            lower === "__proto__" ||
            lower === "constructor" ||
            lower === "prototype"
        );
    };

    const filterStringAttrs = (attrs, requiredAttrs = null) => {
        /** @type {Set<string> | null} */
        let reservedNames = null;
        if (requiredAttrs && typeof requiredAttrs === "object") {
            reservedNames = new Set();
            for (const key of Object.keys(requiredAttrs)) {
                reservedNames.add(key.trim().toLowerCase());
            }
        }
        const filtered = Object.create(null);
        if (!attrs || typeof attrs !== "object") {
            return filtered;
        }
        for (const key of Object.keys(attrs)) {
            if (!Object.hasOwn(attrs, key)) {
                continue;
            }
            const value = attrs[key];
            if (typeof value !== "string") {
                continue;
            }
            const normalized = key.trim().toLowerCase();
            if (
                normalized === "__proto__" ||
                normalized === "constructor" ||
                normalized === "prototype"
            ) {
                continue;
            }
            if (reservedNames !== null && reservedNames.has(normalized)) {
                continue;
            }
            filtered[key] = value;
        }
        return filtered;
    };

    const applySafeAttrs = (element, attrs, attrOptions = {}) => {
        if (!attrs || typeof attrs !== "object") {
            return;
        }
        const blockTypeAttr = attrOptions.blockTypeAttr === true;
        const rejectSvgUrlValues = attrOptions.rejectSvgUrlValues === true;
        for (const key of Object.keys(attrs)) {
            if (!Object.hasOwn(attrs, key)) {
                continue;
            }
            const value = attrs[key];
            if (typeof value !== "string") {
                continue;
            }
            const trimmed = key.trim();
            if (isBlockedAttr(trimmed)) {
                continue;
            }
            if (blockTypeAttr && trimmed.toLowerCase() === "type") {
                continue;
            }
            if (
                rejectSvgUrlValues &&
                (SVG_URL_FUNCTION_PATTERN.test(value) ||
                    SVG_DISALLOWED_CONTROL_PATTERN.test(value))
            ) {
                continue;
            }
            element.setAttribute(trimmed, value);
        }
    };

    /**
     * @param {any} target
     * @param {string} eventType
     * @param {any} handler
     * @param {any} [signal]
     * @param {Record<string, unknown> | null} [extraOptions]
     */
    const attachListener = (target, eventType, handler, signal, extraOptions = null) => {
        const hasSignal =
            signal &&
            typeof signal === "object" &&
            typeof signal.aborted === "boolean" &&
            typeof signal.addEventListener === "function";
        if (extraOptions && typeof extraOptions === "object") {
            target.addEventListener(
                eventType,
                handler,
                hasSignal ? { ...extraOptions, signal } : { ...extraOptions }
            );
            return;
        }
        if (hasSignal) {
            target.addEventListener(eventType, handler, { signal });
            return;
        }
        target.addEventListener(eventType, handler);
    };

    const linkAbortSignal = (signal, onAbort) => {
        if (
            !signal ||
            typeof signal !== "object" ||
            typeof signal.aborted !== "boolean" ||
            typeof signal.addEventListener !== "function"
        ) {
            return { alreadyAborted: false, unlink: () => {} };
        }
        if (signal.aborted) {
            return { alreadyAborted: true, unlink: () => {} };
        }
        signal.addEventListener("abort", onAbort, { once: true });
        return {
            alreadyAborted: false,
            unlink: () => {
                signal.removeEventListener?.("abort", onAbort);
            },
        };
    };

    const collectChildNodes = (doc, input, output, depth, seen) => {
        if (input === null || input === undefined || input === false || depth > 16) {
            return;
        }
        if (typeof input === "string" || typeof input === "number") {
            output.push(doc.createTextNode(String(input)));
            return;
        }
        if (typeof input !== "object") {
            return;
        }
        if ("nodeType" in input) {
            output.push(input);
            return;
        }
        if (depth >= 16 || seen.has(input)) {
            return;
        }
        const iteratorFn = input[Symbol.iterator];
        if (typeof iteratorFn !== "function") {
            return;
        }
        seen.add(input);
        try {
            for (const item of input) {
                collectChildNodes(doc, item, output, depth + 1, seen);
            }
        } finally {
            seen.delete(input);
        }
    };

    const appendSafeChildren = (doc, parent, children) => {
        const nodes = [];
        collectChildNodes(doc, children, nodes, 0, new Set());
        if (nodes.length === 0) {
            return;
        }
        if (nodes.length === 1) {
            parent.appendChild(nodes[0]);
            return;
        }
        const fragment = doc.createDocumentFragment();
        for (const node of nodes) {
            fragment.appendChild(node);
        }
        parent.appendChild(fragment);
    };

    const replaceChildrenSafe = (doc, parent, children) => {
        const nodes = [];
        collectChildNodes(doc, children, nodes, 0, new Set());
        parent.replaceChildren(...nodes);
    };

    const createSafeElement = (doc, tagName, opts = {}) => {
        const normalizedTagName = typeof tagName === "string" ? tagName.trim().toLowerCase() : "";
        if (normalizedTagName.length === 0 || BLOCKED_TAG_NAMES.has(normalizedTagName)) {
            throw new RangeError(`Disallowed HTML element tag: ${String(tagName)}`);
        }
        const safe = opts ?? {};
        const element = doc.createElement(normalizedTagName);
        const cls = composeClasses(safe.className);
        if (cls.length > 0) {
            element.className = cls;
        }
        const hasExplicitType = typeof safe.type === "string" && safe.type.length > 0;
        if (hasExplicitType) {
            element.type = safe.type;
        }
        if (typeof safe.textContent === "string") {
            element.textContent = safe.textContent;
        }
        if (typeof safe.value === "string") {
            element.value = safe.value;
        }
        if (typeof safe.placeholder === "string") {
            element.placeholder = safe.placeholder;
        }
        if (typeof safe.title === "string") {
            element.title = safe.title;
        }
        if (safe.hidden === true) {
            element.hidden = true;
        }
        if (safe.disabled === true) {
            element.disabled = true;
        }
        applySafeAttrs(element, safe.attrs, { blockTypeAttr: hasExplicitType });
        if (safe.children !== undefined && safe.children !== null) {
            appendSafeChildren(doc, element, safe.children);
        }
        return element;
    };

    const createKbdBadge = (docOrLabel, maybeLabel) => {
        const hasDoc =
            docOrLabel &&
            typeof docOrLabel === "object" &&
            typeof docOrLabel.createElement === "function";
        const doc = hasDoc ? docOrLabel : documentObject;
        const keyLabel = hasDoc ? maybeLabel : docOrLabel;
        return createSafeElement(doc, "kbd", {
            className: "skit-kbd",
            textContent: String(keyLabel ?? ""),
        });
    };

    const isSafeSvgFill = (raw) =>
        typeof raw === "string" &&
        raw.length <= MAX_SVG_ATTR_LENGTH &&
        !CONTROL_CHAR_PATTERN.test(raw) &&
        SAFE_SVG_FILL_PATTERN.test(raw.trim());

    const isSafeSvgStrokeWidth = (raw) =>
        typeof raw === "string" &&
        raw.length <= MAX_SVG_ATTR_LENGTH &&
        !CONTROL_CHAR_PATTERN.test(raw) &&
        SAFE_SVG_STROKE_WIDTH_PATTERN.test(raw.trim());

    const isValidSvgViewBox = (raw) =>
        typeof raw === "string" &&
        raw.length <= MAX_SVG_ATTR_LENGTH &&
        !CONTROL_CHAR_PATTERN.test(raw) &&
        SVG_VIEWBOX_PATTERN.test(raw.trim());

    const createSvgIcon = (doc, shapes, svgOpts = {}) => {
        const safeOptions = svgOpts ?? {};
        const createSvgNode =
            typeof doc.createElementNS === "function"
                ? (tag) => doc.createElementNS(SVG_NAMESPACE, tag)
                : (tag) => doc.createElement(tag);
        const svg = createSvgNode("svg");
        const sizeClass = lookupClass(ICON_SIZE_CLASSES, safeOptions.size, "");
        svg.setAttribute("class", composeClasses("skit-icon", sizeClass, safeOptions.className));
        svg.setAttribute(
            "viewBox",
            isValidSvgViewBox(safeOptions.viewBox) ? safeOptions.viewBox.trim() : "0 0 24 24"
        );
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
            applySafeAttrs(node, attributes, { rejectSvgUrlValues: true });
            svg.appendChild(node);
        }
        return svg;
    };

    const classifyNodeEditability = (node) => {
        if (!node || typeof node !== "object") {
            return "inherit";
        }
        const tagName = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
        if (EDITABLE_TAG_NAMES.has(tagName)) {
            return "editable";
        }
        if (node.isContentEditable === true) {
            return "editable";
        }
        if (node.isContentEditable === false) {
            return "non_editable";
        }
        if (typeof node.getAttribute === "function") {
            const contentEditable = node.getAttribute("contenteditable");
            if (typeof contentEditable === "string") {
                const normalized = contentEditable.toLowerCase();
                if (
                    normalized === "" ||
                    normalized === "true" ||
                    normalized === "plaintext-only"
                ) {
                    return "editable";
                }
                if (normalized === "false") {
                    return "non_editable";
                }
            }
        }
        return "inherit";
    };

    const isEditableTarget = (target) => {
        if (!target || typeof target !== "object") {
            return false;
        }
        const directStatus = classifyNodeEditability(target);
        if (directStatus === "editable") {
            return true;
        }
        if (directStatus === "non_editable") {
            return false;
        }
        let current = target.parentElement ?? target.parentNode ?? null;
        let depth = 0;
        while (current !== null && current !== undefined && depth < 128) {
            const ancestorStatus = classifyNodeEditability(current);
            if (ancestorStatus === "editable") {
                return true;
            }
            if (ancestorStatus === "non_editable") {
                return false;
            }
            const nextParent = current.parentElement ?? current.parentNode ?? null;
            if (nextParent === current) {
                break;
            }
            current = nextParent;
            depth += 1;
        }
        const closestContentEditable =
            typeof target.closest === "function"
                ? target.closest(CONTENT_EDITABLE_ATTR_SELECTOR)
                : typeof target.parentElement?.closest === "function"
                  ? target.parentElement.closest(CONTENT_EDITABLE_ATTR_SELECTOR)
                  : null;
        return classifyNodeEditability(closestContentEditable) === "editable";
    };

    const readBoundingRect = (element) => {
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
    };

    const resolveDocAndOptions = (firstArg, secondArg) => {
        if (firstArg && typeof firstArg === "object" && typeof firstArg.createElement === "function") {
            return { doc: firstArg, opts: secondArg ?? {} };
        }
        return { doc: documentObject, opts: firstArg ?? {} };
    };

    const hasNonEmptyString = (value) => typeof value === "string" && value.length > 0;
    const isDomNode = (candidate) =>
        Boolean(candidate && typeof candidate === "object" && "nodeType" in candidate);
    const appendSlot = (doc, parent, tagName, className, children) => {
        if (children === undefined || children === null) {
            return;
        }
        const slotElement = createSafeElement(doc, tagName, { className });
        appendSafeChildren(doc, slotElement, children);
        parent.appendChild(slotElement);
    };
    const appendTextElement = (doc, parent, tagName, className, text) => {
        if (hasNonEmptyString(text)) {
            parent.appendChild(createSafeElement(doc, tagName, { className, textContent: text }));
        }
    };
    const buildRequiredAttrs = (opts, baseAttrs = {}) => {
        const attrs = { ...baseAttrs };
        if (hasNonEmptyString(opts.ariaLabel)) {
            attrs["aria-label"] = opts.ariaLabel;
        }
        return attrs;
    };
    const mergeSafeAttrs = (opts, requiredAttrs) => ({
        ...filterStringAttrs(opts.attrs, requiredAttrs),
        ...requiredAttrs,
    });

    const el = (tagName, attrs = {}, children = []) => {
        const normalizedTagName = typeof tagName === "string" ? tagName.trim().toLowerCase() : "";
        if (normalizedTagName.length === 0 || BLOCKED_TAG_NAMES.has(normalizedTagName)) {
            throw new RangeError(`Disallowed HTML element tag: ${String(tagName)}`);
        }
        const node = documentObject.createElement(normalizedTagName);
        if (attrs && typeof attrs === "object") {
            for (const key of Object.keys(attrs)) {
                if (!Object.hasOwn(attrs, key)) {
                    continue;
                }
                const value = attrs[key];
                if (value === undefined || value === null || value === false) {
                    continue;
                }
                if (key === "className") {
                    node.className = composeClasses(value);
                } else if (key === "text") {
                    node.textContent = String(value);
                } else if (key.startsWith("on") && typeof value === "function") {
                    node.addEventListener(key.slice(2).toLowerCase(), value);
                } else {
                    const trimmed = key.trim();
                    if (!isBlockedAttr(trimmed)) {
                        node.setAttribute(trimmed, value === true ? "" : String(value));
                    }
                }
            }
        }
        appendSafeChildren(documentObject, node, children);
        return node;
    };

    const clearChildren = (target) => {
        if (target && typeof target.replaceChildren === "function") {
            target.replaceChildren();
        }
    };

    const resolveAllowedTokenVar = (tokenKeyOrVar) => {
        if (typeof tokenKeyOrVar !== "string" || tokenKeyOrVar.length === 0) {
            return null;
        }
        if (Object.hasOwn(SANDBOX_UI_TOKENS, tokenKeyOrVar)) {
            return SANDBOX_UI_TOKENS[tokenKeyOrVar];
        }
        if (ALLOWED_TOKEN_VARS.has(tokenKeyOrVar)) {
            return tokenKeyOrVar;
        }
        return null;
    };

    const createStyleScope = (rawPrefix) => {
        const prefix = typeof rawPrefix === "string" ? rawPrefix.trim().toLowerCase() : "";
        if (!PLUGIN_PREFIX_PATTERN.test(prefix)) {
            throw new RangeError(
                "Style scope prefix must match [a-z][a-z0-9-]{0,31} (lowercase ASCII letters, digits, hyphens)."
            );
        }
        const formatClass = (rawPart) => {
            const part = typeof rawPart === "string" ? rawPart.trim().toLowerCase() : "";
            return PLUGIN_CLASS_PART_PATTERN.test(part) ? `${prefix}-${part}` : "";
        };
        const className = (...parts) => {
            const resolved = [];
            for (const rawPart of parts) {
                const token = formatClass(rawPart);
                if (token.length > 0 && !resolved.includes(token)) {
                    resolved.push(token);
                }
            }
            return resolved.join(" ");
        };
        return Object.freeze({
            className,
            extend(element, ...parts) {
                if (!element || !element.classList) {
                    return element;
                }
                for (const rawPart of parts) {
                    const token = formatClass(rawPart);
                    if (token.length > 0) {
                        element.classList.add(token);
                    }
                }
                return element;
            },
            prefix,
            varName(rawSuffix) {
                const suffix = typeof rawSuffix === "string" ? rawSuffix.trim().toLowerCase() : "";
                if (!PLUGIN_CLASS_PART_PATTERN.test(suffix)) {
                    throw new RangeError(
                        "CSS custom property suffix must match [a-z0-9][a-z0-9_-]{0,63}."
                    );
                }
                return `--${prefix}-${suffix}`;
            },
        });
    };

    const dom = Object.freeze({
        SVG_NAMESPACE,
        appendChildren: appendSafeChildren,
        clampNumber,
        clearChildren,
        composeClasses,
        createElement: (docOrTag, tagOrOpts, maybeOpts) => {
            if (typeof docOrTag === "string") {
                return el(docOrTag, tagOrOpts, maybeOpts);
            }
            return createSafeElement(docOrTag, tagOrOpts, maybeOpts);
        },
        createKbdBadge,
        createSvgIcon,
        el,
        isEditableTarget,
        readBoundingRect,
        replaceChildrenSafe,
        text: (value) => documentObject.createTextNode(String(value ?? "")),
    });

    const theme = Object.freeze({
        UI_TOKENS: SANDBOX_UI_TOKENS,
        UI_Z_INDEX,
        createStyleScope,
        getActiveTheme: () => getThemeState().theme,
        readThemeSnapshot: () => {
            const state = getThemeState();
            return Object.freeze({ theme: state.theme, tokens: state.tokens });
        },
        readToken: (firstArg, secondArg) => {
            const keyOrVar = typeof firstArg === "string" ? firstArg : secondArg;
            const cssVar = resolveAllowedTokenVar(keyOrVar);
            if (cssVar === null) {
                return "";
            }
            const cssVars = getThemeState().cssVars;
            return Object.hasOwn(cssVars, cssVar) ? cssVars[cssVar] : "";
        },
        tokenVar: (tokenKeyOrVar) => {
            const cssVar = resolveAllowedTokenVar(tokenKeyOrVar);
            if (cssVar === null) {
                throw new RangeError(`Unknown STRAT-UI Tier 2 token: ${String(tokenKeyOrVar)}`);
            }
            return `var(${cssVar})`;
        },
    });

    const helpers = Object.freeze({
        appendSafeChildren,
        appendSlot,
        appendTextElement,
        attachListener,
        buildRequiredAttrs,
        clampNumber,
        composeClasses,
        createKbdBadge,
        createSafeElement,
        filterStringAttrs,
        hasNonEmptyString,
        isDomNode,
        isEditableTarget,
        linkAbortSignal,
        lookupClass,
        mergeSafeAttrs,
        readBoundingRect,
        replaceChildrenSafe,
        resolveDocAndOptions,
    });

    const applyThemeSnapshot = (snapshot) => {
        if (!snapshot || typeof snapshot !== "object") {
            return null;
        }
        /** @type {"dark" | "light"} */
        const nextTheme = snapshot.theme === "light" ? "light" : "dark";
        const rootElement = documentObject?.documentElement;
        if (rootElement?.dataset) {
            rootElement.dataset.theme = nextTheme;
        }
        if (typeof rootElement?.setAttribute === "function") {
            rootElement.setAttribute("data-theme", nextTheme);
        }
        if (rootElement?.style) {
            rootElement.style.colorScheme = nextTheme;
        }
        const nextCssVars = {};
        const tokenMap =
            snapshot.tokens && typeof snapshot.tokens === "object" ? snapshot.tokens : {};
        for (const [cssVar, cssValue] of Object.entries(tokenMap)) {
            if (typeof cssVar === "string" && cssVar.startsWith("--") && typeof cssValue === "string") {
                nextCssVars[cssVar] = cssValue;
                if (typeof rootElement?.style?.setProperty === "function") {
                    rootElement.style.setProperty(cssVar, cssValue);
                }
            }
        }
        const nextTokens = {};
        for (const [tokenKey, cssVar] of Object.entries(SANDBOX_UI_TOKENS)) {
            nextTokens[tokenKey] = Object.hasOwn(nextCssVars, cssVar) ? nextCssVars[cssVar] : "";
        }
        return {
            cssVars: Object.freeze(nextCssVars),
            theme: nextTheme,
            tokens: Object.freeze(nextTokens),
        };
    };

    const appendInlineStyle = (attrName, attrValue, cssText) => {
        if (typeof cssText !== "string" || cssText.length === 0 || !documentObject?.head) {
            return;
        }
        const styleNode = documentObject.createElement("style");
        styleNode.setAttribute(attrName, attrValue);
        styleNode.textContent = cssText;
        documentObject.head.appendChild(styleNode);
    };

    const mountCustomElement = (rootElement, tagName, className, contextValue) => {
        if (tagName.length === 0 || !rootElement) {
            return null;
        }
        const element = documentObject.createElement(tagName);
        element.className = className;
        rootElement.replaceChildren(element);
        if (typeof element.setPluginContext === "function") {
            element.setPluginContext(contextValue);
        } else {
            element.pluginContext = contextValue;
        }
        return element;
    };

    return {
        appendInlineStyle,
        applyThemeSnapshot,
        dom,
        helpers,
        mountCustomElement,
        theme,
    };
}
