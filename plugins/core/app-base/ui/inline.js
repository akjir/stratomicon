// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Single-pass O(N) inline parser and safe DOM renderer for `.nom` inline syntax.
 */

export const MAX_IDENTIFIER_BYTES = 64;
export const MAX_INLINE_SPANS = 512;

const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Checks whether the active document or window selection currently contains non-empty selected text.
 * @param {Document | null | undefined} documentObject Active DOM document.
 * @param {StratomiconGlobalObject | null | undefined} [globalObject] Optional host window/global object.
 * @returns {boolean}
 */
export function hasSelectedText(documentObject, globalObject = null) {
    const selection = readSelectionObject(documentObject, globalObject);
    return Boolean(selection && !selection.isCollapsed && String(selection.toString()).length > 0);
}

/**
 * Strips inline formatting delimiters and resolves interlinks to their rendered display text.
 * @param {string} input Raw inline syntax string.
 * @param {Map<string, { id: string, titlePlain: string }> | null} [documentLookup] Indexed document lookup map.
 * @returns {string}
 */
export function inlineToDisplayText(input, documentLookup = null) {
    if (typeof input !== "string" || input.length === 0) {
        return "";
    }
    const parts = [];
    for (const span of parseInline(input)) {
        if (span.type === "link") {
            parts.push(resolveLinkDisplayText(span, documentLookup));
        } else {
            parts.push(span.text ?? "");
        }
    }
    return parts.join("");
}

/**
 * Strips inline formatting delimiters and projects interlinks to readable plain text.
 * @param {string} input Raw inline syntax string.
 * @returns {string}
 */
export function inlineToPlainText(input) {
    if (typeof input !== "string" || input.length === 0) {
        return "";
    }
    const parts = [];
    for (const span of parseInline(input)) {
        if (span.type === "link") {
            parts.push(span.label ?? span.targetId ?? "");
        } else {
            parts.push(span.text ?? "");
        }
    }
    return parts.join("");
}

/**
 * Checks whether a candidate string is a valid Stratomicon lowercase ASCII identifier.
 * @param {string} candidate Candidate identifier string.
 * @returns {boolean}
 */
export function isValidIdentifier(candidate) {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > MAX_IDENTIFIER_BYTES) {
        return false;
    }
    return IDENTIFIER_PATTERN.test(candidate);
}

/**
 * Parses `.nom` inline syntax into typed span objects in a single O(N) pass.
 * @param {string} input Raw inline syntax string.
 * @returns {Array<{ type: string, text?: string, targetId?: string, blockId?: string | null, label?: string | null }>}
 */
export function parseInline(input) {
    if (typeof input !== "string" || input.length === 0) {
        return [];
    }

    const state = {
        boldCache: createDelimiterCache(),
        codeCache: createDelimiterCache(),
        input,
        italicCache: createDelimiterCache(),
        linkCloseCache: createDelimiterCache(),
        linkOpenCache: createDelimiterCache(),
        offset: 0,
        spans: [],
        textBuffer: "",
    };

    while (state.offset < input.length) {
        const projected = state.spans.length + (state.textBuffer.length > 0 ? 1 : 0);
        if (projected + 1 >= MAX_INLINE_SPANS) {
            state.textBuffer += input.slice(state.offset);
            state.offset = input.length;
            break;
        }
        stepScanner(state);
    }

    flushText(state);
    return state.spans;
}

/**
 * Renders `.nom` inline syntax into safe DOM child nodes using element creation APIs.
 * @param {Document} documentObject DOM document factory.
 * @param {string} input Raw inline syntax string.
 * @param {Map<string, { id: string, titlePlain: string }>} documentLookup Indexed document lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Callback invoked when a link chip is clicked.
 * @param {{ globalObject?: StratomiconGlobalObject | null }} [renderOptions] Optional host global for selection checks.
 * @returns {DocumentFragment}
 */
export function renderInlineFragment(
    documentObject,
    input,
    documentLookup,
    onNavigateLink,
    renderOptions = {}
) {
    const fragment = documentObject.createDocumentFragment();
    const spans = parseInline(input);
    const globalObject = renderOptions?.globalObject ?? null;

    for (const span of spans) {
        fragment.appendChild(
            createSpanNode(documentObject, span, documentLookup, onNavigateLink, globalObject)
        );
    }
    return fragment;
}

/**
 * Creates a memoized forward delimiter lookup state guaranteeing amortized O(1) searches.
 * @returns {{ exhausted: boolean, nextPosition: number }}
 */
function createDelimiterCache() {
    return {
        exhausted: false,
        nextPosition: -1,
    };
}

/**
 * Converts one parsed inline span into a safe DOM node.
 * @param {Document} documentObject DOM document factory.
 * @param {{ type: string, text?: string, targetId?: string, blockId?: string | null, label?: string | null }} span Parsed span.
 * @param {Map<string, { id: string, titlePlain: string }>} documentLookup Indexed document lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Link click callback.
 * @param {StratomiconGlobalObject | null} globalObject Optional host window/global object.
 * @returns {Node}
 */
function createSpanNode(documentObject, span, documentLookup, onNavigateLink, globalObject) {
    if (span.type === "bold") {
        const element = documentObject.createElement("strong");
        element.textContent = span.text ?? "";
        return element;
    }
    if (span.type === "italic") {
        const element = documentObject.createElement("em");
        element.textContent = span.text ?? "";
        return element;
    }
    if (span.type === "code") {
        const element = documentObject.createElement("code");
        element.textContent = span.text ?? "";
        return element;
    }
    if (span.type === "link") {
        return createLinkChipNode(
            documentObject,
            span,
            documentLookup,
            onNavigateLink,
            globalObject
        );
    }
    return documentObject.createTextNode(span.text ?? "");
}

/**
 * Creates a selectable inline link element representing one interlink span.
 * Renders display text directly inside an inline `<span>` so drag selection and copy capture display text cleanly.
 * @param {Document} documentObject DOM document factory.
 * @param {{ targetId?: string, blockId?: string | null, label?: string | null }} span Link span.
 * @param {Map<string, { id: string, titlePlain: string }>} documentLookup Indexed document lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Link click callback.
 * @param {StratomiconGlobalObject | null} globalObject Optional host window/global object.
 * @returns {HTMLSpanElement}
 */
function createLinkChipNode(documentObject, span, documentLookup, onNavigateLink, globalObject) {
    const targetId = span.targetId ?? "";
    const blockId = span.blockId ?? null;
    const resolvedTarget = documentLookup instanceof Map ? documentLookup.get(targetId) ?? null : null;

    const linkElement = documentObject.createElement("span");
    linkElement.className = resolvedTarget !== null ? "nom-link" : "nom-link nom-link-broken";
    linkElement.setAttribute("role", "link");
    linkElement.tabIndex = 0;
    linkElement.dataset.linkTargetId = targetId;
    if (blockId !== null) {
        linkElement.dataset.linkBlockId = blockId;
    }

    linkElement.textContent = resolveLinkDisplayText(span, documentLookup);
    linkElement.title = blockId !== null ? `${targetId}#${blockId}` : targetId;

    linkElement.addEventListener("click", (event) => {
        event.stopPropagation();
        if (hasSelectedText(documentObject, globalObject)) {
            return;
        }
        if (typeof onNavigateLink === "function") {
            onNavigateLink(targetId, blockId);
        }
    });
    linkElement.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            if (typeof onNavigateLink === "function") {
                onNavigateLink(targetId, blockId);
            }
        }
    });
    return linkElement;
}

/**
 * Finds the next occurrence of `needle` at or after `fromIndex` using memoized forward scanning.
 * @param {{ exhausted: boolean, nextPosition: number }} cache Delimiter search cache.
 * @param {string} input Source string.
 * @param {string} needle Delimiter token.
 * @param {number} fromIndex Start index.
 * @returns {number}
 */
function findDelimiterAtOrAfter(cache, input, needle, fromIndex) {
    if (cache.exhausted) {
        return -1;
    }
    if (cache.nextPosition >= fromIndex) {
        return cache.nextPosition;
    }
    const found = input.indexOf(needle, fromIndex);
    if (found === -1) {
        cache.exhausted = true;
        cache.nextPosition = -1;
        return -1;
    }
    cache.nextPosition = found;
    return found;
}

/**
 * Flushes pending plain text into the scanner span list.
 * @param {{ spans: Array<object>, textBuffer: string }} state Scanner state.
 */
function flushText(state) {
    if (state.textBuffer.length > 0) {
        state.spans.push({ text: state.textBuffer, type: "text" });
        state.textBuffer = "";
    }
}

/**
 * Parses the inner body of `[[...]]` into a validated link span object or `null`.
 * @param {string} inner Substring between `[[` and `]]`.
 * @returns {{ blockId: string | null, label: string | null, targetId: string, type: "link" } | null}
 */
function parseLinkInner(inner) {
    if (inner.length === 0 || inner.includes("\n") || inner.includes("\r")) {
        return null;
    }

    const pipeIndex = inner.indexOf("|");
    let targetPart = inner;
    let label = null;
    if (pipeIndex !== -1) {
        targetPart = inner.slice(0, pipeIndex);
        const trimmedLabel = inner.slice(pipeIndex + 1).trim();
        if (trimmedLabel.length === 0) {
            return null;
        }
        label = trimmedLabel;
    }

    const hashIndex = targetPart.indexOf("#");
    let targetId = targetPart;
    let blockId = null;
    if (hashIndex !== -1) {
        targetId = targetPart.slice(0, hashIndex);
        blockId = targetPart.slice(hashIndex + 1);
        if (!isValidIdentifier(targetId) || !isValidIdentifier(blockId)) {
            return null;
        }
    } else if (!isValidIdentifier(targetId)) {
        return null;
    }

    return {
        blockId,
        label,
        targetId,
        type: "link",
    };
}

/**
 * Reads the active DOM `Selection` object from document, defaultView, injected global, or globalThis.
 * @param {Document | null | undefined} documentObject Active DOM document.
 * @param {StratomiconGlobalObject | null | undefined} globalObject Optional host global object.
 * @returns {{ isCollapsed?: boolean, toString: () => string } | null}
 */
function readSelectionObject(documentObject, globalObject) {
    if (typeof documentObject?.getSelection === "function") {
        return documentObject.getSelection();
    }
    if (typeof documentObject?.defaultView?.getSelection === "function") {
        return documentObject.defaultView.getSelection();
    }
    if (typeof globalObject?.getSelection === "function") {
        return globalObject.getSelection();
    }
    if (typeof globalThis.getSelection === "function") {
        return globalThis.getSelection();
    }
    return null;
}

/**
 * Resolves the exact visible display label for a parsed interlink span.
 * @param {{ targetId?: string, blockId?: string | null, label?: string | null }} span Parsed link span.
 * @param {Map<string, { id: string, titlePlain: string }> | null} documentLookup Indexed document lookup map.
 * @returns {string}
 */
function resolveLinkDisplayText(span, documentLookup) {
    const targetId = span.targetId ?? "";
    const blockId = span.blockId ?? null;
    const resolvedTarget =
        documentLookup instanceof Map ? documentLookup.get(targetId) ?? null : null;
    const displayLabel =
        span.label ??
        (resolvedTarget !== null ? resolvedTarget.titlePlain : `${targetId} (missing)`);
    return blockId !== null ? `${displayLabel} #${blockId}` : displayLabel;
}

/**
 * @typedef {{ exhausted: boolean, nextPosition: number }} DelimiterCache
 */

/**
 * @typedef {{
 *   boldCache: DelimiterCache,
 *   codeCache: DelimiterCache,
 *   input: string,
 *   italicCache: DelimiterCache,
 *   linkCloseCache: DelimiterCache,
 *   linkOpenCache: DelimiterCache,
 *   offset: number,
 *   spans: Array<object>,
 *   textBuffer: string,
 * }} InlineScannerState
 */

/**
 * Consumes one inline span or advances by one plain character in `state`.
 * @param {InlineScannerState} state Scanner state.
 */
function stepScanner(state) {
    const input = state.input;
    const offset = state.offset;

    if (input.startsWith("[[", offset) && tryParseLink(state)) {
        return;
    }
    if (input[offset] === "`" && tryParseCode(state)) {
        return;
    }
    if (input.startsWith("**", offset) && tryParseBold(state)) {
        return;
    }
    if (input[offset] === "*" && !input.startsWith("**", offset) && tryParseItalic(state)) {
        return;
    }

    state.textBuffer += input[offset];
    state.offset += 1;
}

/**
 * Attempts to consume a non-empty `**bold**` span.
 * @param {InlineScannerState} state Scanner state.
 * @returns {boolean}
 */
function tryParseBold(state) {
    const contentStart = state.offset + 2;
    const closeIndex = findDelimiterAtOrAfter(state.boldCache, state.input, "**", contentStart);
    if (closeIndex === -1) {
        return false;
    }
    if (closeIndex === contentStart) {
        state.textBuffer += "**";
        state.offset = contentStart;
        return true;
    }
    flushText(state);
    state.spans.push({ text: state.input.slice(contentStart, closeIndex), type: "bold" });
    state.offset = closeIndex + 2;
    return true;
}

/**
 * Attempts to consume a non-empty inline code span.
 * @param {InlineScannerState} state Scanner state.
 * @returns {boolean}
 */
function tryParseCode(state) {
    const contentStart = state.offset + 1;
    const closeIndex = findDelimiterAtOrAfter(state.codeCache, state.input, "`", contentStart);
    if (closeIndex === -1) {
        return false;
    }
    if (closeIndex === contentStart) {
        state.textBuffer += "`";
        state.offset = contentStart;
        return true;
    }
    flushText(state);
    state.spans.push({ text: state.input.slice(contentStart, closeIndex), type: "code" });
    state.offset = closeIndex + 1;
    return true;
}

/**
 * Attempts to consume a non-empty `*italic*` span.
 * @param {InlineScannerState} state Scanner state.
 * @returns {boolean}
 */
function tryParseItalic(state) {
    const contentStart = state.offset + 1;
    const closeIndex = findDelimiterAtOrAfter(state.italicCache, state.input, "*", contentStart);
    if (closeIndex === -1 || closeIndex === contentStart) {
        return false;
    }
    flushText(state);
    state.spans.push({ text: state.input.slice(contentStart, closeIndex), type: "italic" });
    state.offset = closeIndex + 1;
    return true;
}

/**
 * Attempts to consume a validated `[[target_id#block_id|label]]` interlink span.
 * @param {InlineScannerState} state Scanner state.
 * @returns {boolean}
 */
function tryParseLink(state) {
    const contentStart = state.offset + 2;
    const closeIndex = findDelimiterAtOrAfter(
        state.linkCloseCache,
        state.input,
        "]]",
        contentStart
    );
    if (closeIndex === -1) {
        return false;
    }

    const nestedOpen = findDelimiterAtOrAfter(
        state.linkOpenCache,
        state.input,
        "[[",
        contentStart
    );
    if (nestedOpen !== -1 && nestedOpen < closeIndex) {
        return false;
    }

    const parsed = parseLinkInner(state.input.slice(contentStart, closeIndex));
    if (parsed === null) {
        return false;
    }
    flushText(state);
    state.spans.push(parsed);
    state.offset = closeIndex + 2;
    return true;
}
