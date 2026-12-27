// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Single-pass O(N) inline parser and safe DOM renderer for `.nom` inline syntax,
 * supporting nested canonical interlinks and external `url` / `local_path` links inside
 * `**bold**`, `*italic*`, `~~strikethrough~~`, and `==highlight==` containers with exact parity
 * to `stratomicon-core::nom::inline`.
 */

import { parseNodeAddress } from "./nom_ast_helpers.js";

export const MAX_IDENTIFIER_BYTES = 64;
export const MAX_INLINE_SPANS = 512;

const BARE_LINK_BOUNDARY_FORBIDDEN_PATTERN = /[\p{L}\p{N}_\-./:]/u;
const BARE_LINK_STOP_CHARS = new Set(["<", ">", '"', "'", "`"]);
const BARE_LINK_TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?"]);
const BIDI_OR_CONTROL_PATTERN =
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;
const HIGHLIGHT_WHITESPACE_PATTERN = /\s/u;
const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_EXTERNAL_TARGET_BYTES = 2048;
const URL_PORT_PATTERN = /^[1-9]\d{0,4}$/;
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();
const WINDOWS_DRIVE_COLON_PATTERN = /^[A-Za-z]:/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[/\\]/;
const WINDOWS_FILE_URI_BARE_DRIVE_PATTERN = /^\/[A-Za-z]:$/;
const WINDOWS_FILE_URI_DRIVE_PATTERN = /^\/[A-Za-z]:[/\\]/;

/**
 * @typedef {{ exhausted: boolean, nextStart: number }} BareLinkCache
 * @typedef {{ exhausted: boolean, nextPosition: number }} DelimiterCache
 * @typedef {{ used: number }} SpanBudget
 * @typedef {{
 *   blockId?: string | null,
 *   children?: Array<InlineSpan>,
 *   kind?: "local_path" | "url",
 *   label?: string | null,
 *   target?: string,
 *   targetId?: string,
 *   text?: string,
 *   type: "bold" | "code" | "external_link" | "highlight" | "italic" | "link" | "strikethrough" | "text",
 * }} InlineSpan
 * @typedef {{
 *   allowFormatting: boolean,
 *   bareLinkCache: BareLinkCache,
 *   baseOffset: number,
 *   boldCache: DelimiterCache,
 *   closeBracketCache: DelimiterCache,
 *   closeParenCache: DelimiterCache,
 *   codeCache: DelimiterCache,
 *   crCache: DelimiterCache,
 *   highlightCloseCache: DelimiterCache,
 *   input: string,
 *   italicCache: DelimiterCache,
 *   linkCloseCache: DelimiterCache,
 *   linkOpenCache: DelimiterCache,
 *   linkableRanges: Array<{ end: number, start: number }> | null,
 *   mdLinkMidCache: DelimiterCache,
 *   newlineCache: DelimiterCache,
 *   offset: number,
 *   openBracketCache: DelimiterCache,
 *   spanLimit: number,
 *   spans: Array<InlineSpan>,
 *   strikethroughCache: DelimiterCache,
 *   textBuffer: string,
 *   textStartOffset: number,
 * }} InlineScannerState
 */

/**
 * Collects sorted, non-overlapping UTF-16 `[start, end)` ranges of `input` that belong to plain
 * linkable text (top-level or inside `**bold**`, `*italic*`, `~~strikethrough~~`, `==highlight==`),
 * strictly excluding inline code, canonical `[[...]]` interlinks, Markdown external links, and bare URLs.
 * @param {string} input Raw inline syntax string.
 * @returns {Array<{ end: number, start: number }>}
 */
export function collectLinkableInlineRanges(input) {
    if (typeof input !== "string" || input.length === 0) {
        return [];
    }
    if (!hasInlineSyntax(input)) {
        return [{ end: input.length, start: 0 }];
    }
    /** @type {SpanBudget} */
    const budget = { used: 0 };
    /** @type {Array<{ end: number, start: number }>} */
    const linkableRanges = [];
    scanInline(input, true, MAX_INLINE_SPANS, budget, 0, linkableRanges);
    return linkableRanges;
}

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
 * Strips inline formatting delimiters and resolves interlinks and external links to display text.
 * @param {string} input Raw inline syntax string.
 * @param {Map<string, { id: string, titlePlain: string }> | null} [entityLookup] Indexed document lookup map.
 * @returns {string}
 */
export function inlineToDisplayText(input, entityLookup = null) {
    if (typeof input !== "string" || input.length === 0) {
        return "";
    }
    const parts = [];
    for (const span of parseInline(input)) {
        appendSpanDisplayText(parts, span, entityLookup);
    }
    return parts.join("");
}

/**
 * Strips inline formatting delimiters and projects interlinks and external links to plain text.
 * @param {string} input Raw inline syntax string.
 * @returns {string}
 */
export function inlineToPlainText(input) {
    if (typeof input !== "string" || input.length === 0) {
        return "";
    }
    const parts = [];
    for (const span of parseInline(input)) {
        appendSpanPlainText(parts, span);
    }
    return parts.join("");
}

/**
 * Returns true when `raw` is a safe lowercase `http://` or `https://` URL matching
 * `stratomicon_library::uri::is_valid_http_url`.
 * @param {unknown} raw Candidate URL string.
 * @returns {boolean}
 */
export function isValidHttpUrl(raw) {
    if (typeof raw !== "string" || raw.length === 0) {
        return false;
    }
    const afterScheme = raw.startsWith("http://")
        ? raw.slice(7)
        : raw.startsWith("https://")
          ? raw.slice(8)
          : null;
    if (afterScheme === null || computeUtf8ByteLength(raw) > MAX_EXTERNAL_TARGET_BYTES) {
        return false;
    }
    if (raw.includes(" ") || raw.includes("\\") || BIDI_OR_CONTROL_PATTERN.test(raw)) {
        return false;
    }
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
    return isValidUrlAuthority(authority);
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
 * Returns true when `raw` is a safe inline local-path link target (`file:///...`, Unix `/...`,
 * home `~/...`, or Windows `C:/...` / `C:\...`), matching `stratomicon_library::uri::is_valid_inline_local_path`.
 * @param {unknown} raw Candidate local path string.
 * @returns {boolean}
 */
export function isValidInlineLocalPath(raw) {
    if (typeof raw !== "string" || raw.length === 0 || raw.trim() !== raw) {
        return false;
    }
    if (
        BIDI_OR_CONTROL_PATTERN.test(raw) ||
        computeUtf8ByteLength(raw) > MAX_EXTERNAL_TARGET_BYTES
    ) {
        return false;
    }
    if (raw.startsWith("file:///")) {
        return !raw.includes(" ") && normalizeFileUriToLocalPath(raw) !== null;
    }
    if (raw.startsWith("file://")) {
        return false;
    }
    if (!hasSupportedLocalPathPrefix(raw)) {
        return false;
    }
    return !hasParentTraversalSegment(raw);
}

/**
 * Parses `.nom` inline syntax into bounded typed span objects in a single O(N) pass.
 * @param {string} input Raw inline syntax string.
 * @returns {Array<InlineSpan>}
 */
export function parseInline(input) {
    if (typeof input !== "string" || input.length === 0) {
        return [];
    }
    if (!hasInlineSyntax(input)) {
        return [{ text: input, type: "text" }];
    }
    /** @type {SpanBudget} */
    const budget = { used: 0 };
    return scanInline(input, true, MAX_INLINE_SPANS, budget);
}

/**
 * Renders `.nom` inline syntax into safe DOM child nodes using element creation APIs.
 * @param {Document} documentObject DOM document factory.
 * @param {string} input Raw inline syntax string.
 * @param {Map<string, { id: string, titlePlain: string }>} entityLookup Indexed document lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Callback invoked when an internal link chip is activated.
 * @param {{ globalObject?: StratomiconGlobalObject | null, onOpenExternalLink?: NomHandlerViewContext["onOpenExternalLink"] | null }} [renderOptions] Optional host global and external link handler callback.
 * @returns {DocumentFragment}
 */
export function renderInlineFragment(
    documentObject,
    input,
    entityLookup,
    onNavigateLink,
    renderOptions = {}
) {
    const fragment = documentObject.createDocumentFragment();
    const spans = parseInline(input);
    const resolvedOptions = {
        globalObject: renderOptions?.globalObject ?? null,
        onOpenExternalLink:
            typeof renderOptions?.onOpenExternalLink === "function"
                ? renderOptions.onOpenExternalLink
                : null,
    };

    for (const span of spans) {
        fragment.appendChild(
            createSpanNode(documentObject, span, entityLookup, onNavigateLink, resolvedOptions)
        );
    }
    return fragment;
}

/**
 * Resolves the exact visible display label for a parsed interlink span.
 * Explicit labels render directly without appending ` :${blockId}`; unlabeled block links keep ` :${blockId}`.
 * @param {{ targetId?: string, blockId?: string | null, label?: string | null }} span Parsed link span.
 * @param {Map<string, { id: string, titlePlain: string }> | null} entityLookup Indexed document lookup map.
 * @returns {string}
 */
export function resolveLinkDisplayText(span, entityLookup) {
    const targetId = span.targetId ?? "";
    const blockId = span.blockId ?? null;
    if (typeof span.label === "string" && span.label.length > 0) {
        return span.label;
    }
    const resolvedTarget =
        entityLookup instanceof Map ? entityLookup.get(targetId) ?? null : null;
    const displayLabel =
        resolvedTarget !== null ? resolvedTarget.titlePlain : `${targetId} (missing)`;
    return blockId !== null ? `${displayLabel} :${blockId}` : displayLabel;
}

/**
 * Advances past the current Unicode scalar and any following non-delimiter characters in one slice push.
 * @param {InlineScannerState} state Scanner state.
 */
function advancePlainRun(state) {
    const input = state.input;
    const codePoint = input.codePointAt(state.offset);
    const step = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    const searchStart = state.offset + step;
    const nextBare = findBareLinkAtOrAfter(state.bareLinkCache, input, searchStart);
    const scanEnd = nextBare === -1 ? input.length : nextBare;
    let nextDelimiter = scanEnd;
    for (let cursor = searchStart; cursor < scanEnd; cursor += 1) {
        const character = input[cursor];
        if (
            character === "[" ||
            (state.allowFormatting &&
                (character === "`" || character === "*" || character === "~" || character === "="))
        ) {
            nextDelimiter = cursor;
            break;
        }
    }
    appendTextRange(state, state.offset, nextDelimiter);
    state.offset = nextDelimiter;
}

/**
 * Appends rendered display text for `span` into `parts`, recursing into bold/italic child spans.
 * @param {Array<string>} parts Output chunk list.
 * @param {InlineSpan} span Parsed span.
 * @param {Map<string, { id: string, titlePlain: string }> | null} entityLookup Indexed document lookup map.
 */
function appendSpanDisplayText(parts, span, entityLookup) {
    if (isFormattedContainerSpan(span.type)) {
        if (Array.isArray(span.children)) {
            for (const child of span.children) {
                appendSpanDisplayText(parts, child, entityLookup);
            }
        } else if (typeof span.text === "string") {
            parts.push(span.text);
        }
        return;
    }
    if (span.type === "link") {
        parts.push(resolveLinkDisplayText(span, entityLookup));
        return;
    }
    if (span.type === "external_link") {
        parts.push(span.label ?? span.target ?? "");
        return;
    }
    parts.push(span.text ?? "");
}

/**
 * Appends plain-text projection for `span` into `parts`, recursing into formatted child spans.
 * @param {Array<string>} parts Output chunk list.
 * @param {InlineSpan} span Parsed span.
 */
function appendSpanPlainText(parts, span) {
    if (isFormattedContainerSpan(span.type)) {
        if (Array.isArray(span.children)) {
            for (const child of span.children) {
                appendSpanPlainText(parts, child);
            }
        } else if (typeof span.text === "string") {
            parts.push(span.text);
        }
        return;
    }
    if (span.type === "link") {
        parts.push(span.label ?? span.targetId ?? "");
        return;
    }
    if (span.type === "external_link") {
        parts.push(span.label ?? span.target ?? "");
        return;
    }
    parts.push(span.text ?? "");
}

/**
 * Appends a verbatim substring slice from `state.input` into `state.textBuffer`, capturing the
 * buffer's starting UTF-16 offset when beginning a new plain-text run.
 * @param {InlineScannerState} state Scanner state.
 * @param {number} startOffset Inclusive start offset within `state.input`.
 * @param {number} endOffset Exclusive end offset within `state.input`.
 */
function appendTextRange(state, startOffset, endOffset) {
    if (endOffset <= startOffset) {
        return;
    }
    if (state.textBuffer.length === 0) {
        state.textStartOffset = startOffset;
    }
    state.textBuffer += state.input.slice(startOffset, endOffset);
}

/**
 * Returns the UTF-16 index of `http://`, `https://`, or `file:///` immediately preceding `separator`.
 * @param {string} input Source inline string.
 * @param {number} separator Index of `"://"`.
 * @returns {number}
 */
function bareSchemeStartBefore(input, separator) {
    if (separator >= 5 && input.slice(separator - 5, separator) === "https") {
        return separator - 5;
    }
    if (separator >= 4 && input.slice(separator - 4, separator) === "http") {
        return separator - 4;
    }
    if (
        separator >= 4 &&
        input.slice(separator - 4, separator) === "file" &&
        input[separator + 3] === "/"
    ) {
        return separator - 4;
    }
    return -1;
}

/**
 * Computes UTF-8 byte length of `text` without allocating a `Uint8Array`.
 * @param {string} text Candidate string.
 * @returns {number}
 */
function computeUtf8ByteLength(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; ) {
        const codePoint = text.codePointAt(index);
        if (codePoint === undefined) {
            break;
        }
        bytes += utf8ByteLengthOfCodePoint(codePoint);
        index += codePoint > 0xffff ? 2 : 1;
    }
    return bytes;
}

/**
 * Consumes a non-empty `**bold**` span (parsing nested links inside) or literal `**` when unclosed/empty.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 */
function consumeBold(state, budget) {
    const contentStart = state.offset + 2;
    const closeIndex = findDelimiterAtOrAfter(state.boldCache, state.input, "**", contentStart);
    if (closeIndex === -1 || closeIndex === contentStart) {
        appendTextRange(state, state.offset, contentStart);
        state.offset = contentStart;
        return;
    }
    pushFormattedContainer(state, contentStart, closeIndex, closeIndex + 2, "bold", budget);
}

/**
 * Consumes a non-empty `==highlight==` span with non-whitespace flanking guards, or consumes the
 * exact `=` run literally when part of `===`/`====`, whitespace-flanked, or unclosed.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 */
function consumeHighlight(state, budget) {
    let runEnd = state.offset + 2;
    while (runEnd < state.input.length && state.input[runEnd] === "=") {
        runEnd += 1;
    }
    if (runEnd > state.offset + 2) {
        appendTextRange(state, state.offset, runEnd);
        state.offset = runEnd;
        return;
    }
    const contentStart = runEnd;
    if (contentStart >= state.input.length) {
        appendTextRange(state, state.offset, contentStart);
        state.offset = contentStart;
        return;
    }
    const firstCodePoint = state.input.codePointAt(contentStart);
    if (firstCodePoint === undefined || isHighlightWhitespaceCodePoint(firstCodePoint)) {
        appendTextRange(state, state.offset, contentStart);
        state.offset = contentStart;
        return;
    }
    const closeIndex = findHighlightCloseAtOrAfter(
        state.highlightCloseCache,
        state.input,
        contentStart
    );
    if (closeIndex === -1) {
        appendTextRange(state, state.offset, contentStart);
        state.offset = contentStart;
        return;
    }
    pushFormattedContainer(state, contentStart, closeIndex, closeIndex + 2, "highlight", budget);
}

/**
 * Consumes a non-empty `~~strikethrough~~` span (parsing nested links inside) or literal `~~` when unclosed/empty.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 */
function consumeStrikethrough(state, budget) {
    const contentStart = state.offset + 2;
    const closeIndex = findDelimiterAtOrAfter(
        state.strikethroughCache,
        state.input,
        "~~",
        contentStart
    );
    if (closeIndex === -1 || closeIndex === contentStart) {
        appendTextRange(state, state.offset, contentStart);
        state.offset = contentStart;
        return;
    }
    pushFormattedContainer(
        state,
        contentStart,
        closeIndex,
        closeIndex + 2,
        "strikethrough",
        budget
    );
}

/**
 * Creates a memoized bare-link scheme cursor guaranteeing `O(N)` scanning.
 * @returns {BareLinkCache}
 */
function createBareLinkCache() {
    return {
        exhausted: false,
        nextStart: -1,
    };
}

/**
 * Creates a memoized forward delimiter lookup state guaranteeing amortized O(1) searches.
 * @returns {DelimiterCache}
 */
function createDelimiterCache() {
    return {
        exhausted: false,
        nextPosition: -1,
    };
}

/**
 * Creates a safe DOM element for a validated external `url` or `local_path` link span.
 * @param {Document} documentObject DOM document factory.
 * @param {InlineSpan} span External link span.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink: NomHandlerViewContext["onOpenExternalLink"] | null }} renderOptions Render callbacks and host global.
 * @returns {Node}
 */
function createExternalLinkNode(documentObject, span, renderOptions) {
    const kind = span.kind === "local_path" ? "local_path" : "url";
    const target = span.target ?? "";
    const label = typeof span.label === "string" && span.label.length > 0 ? span.label : null;
    const isSafeTarget =
        kind === "url" ? isValidHttpUrl(target) : isValidInlineLocalPath(target);
    if (!isSafeTarget) {
        return documentObject.createTextNode(label ?? target);
    }

    const triggerOpen = () => {
        if (typeof renderOptions.onOpenExternalLink === "function") {
            void renderOptions.onOpenExternalLink(kind, target, { label });
        }
    };

    if (kind === "url") {
        const anchor = documentObject.createElement("a");
        anchor.className = "nom-external-link";
        anchor.setAttribute("href", target);
        anchor.setAttribute("rel", "noopener noreferrer");
        anchor.dataset.externalLinkKind = "url";
        anchor.dataset.externalLinkTarget = target;
        anchor.textContent = label ?? target;
        anchor.title = target;
        anchor.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (hasSelectedText(documentObject, renderOptions.globalObject)) {
                return;
            }
            triggerOpen();
        });
        anchor.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                triggerOpen();
            }
        });
        return anchor;
    }

    const localElement = documentObject.createElement("span");
    localElement.className = "nom-external-link nom-local-path-link";
    localElement.setAttribute("role", "link");
    localElement.tabIndex = 0;
    localElement.dataset.externalLinkKind = "local_path";
    localElement.dataset.externalLinkTarget = target;
    localElement.textContent = label ?? target;
    localElement.title = target;
    localElement.addEventListener("click", (event) => {
        event.stopPropagation();
        if (hasSelectedText(documentObject, renderOptions.globalObject)) {
            return;
        }
        triggerOpen();
    });
    localElement.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            triggerOpen();
        }
    });
    return localElement;
}

/**
 * Creates a selectable inline link element representing one internal `NOM-ADDR-001` interlink span.
 * Renders display text directly inside an inline `<span>` so drag selection and copy capture display text cleanly.
 * @param {Document} documentObject DOM document factory.
 * @param {InlineSpan} span Link span.
 * @param {Map<string, { id: string, titlePlain: string }>} entityLookup Indexed document lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Link click callback.
 * @param {StratomiconGlobalObject | null} globalObject Optional host window/global object.
 * @returns {HTMLSpanElement}
 */
function createLinkChipNode(documentObject, span, entityLookup, onNavigateLink, globalObject) {
    const targetId = span.targetId ?? "";
    const blockId = span.blockId ?? null;
    const resolvedTarget = entityLookup instanceof Map ? entityLookup.get(targetId) ?? null : null;

    const linkElement = documentObject.createElement("span");
    linkElement.className = resolvedTarget !== null ? "nom-link" : "nom-link nom-link-broken";
    linkElement.setAttribute("role", "link");
    linkElement.tabIndex = 0;
    linkElement.dataset.linkTargetId = targetId;
    if (blockId !== null) {
        linkElement.dataset.linkBlockId = blockId;
    }
    if (typeof span.label === "string" && span.label.length > 0) {
        linkElement.dataset.linkCustomLabel = "1";
    }

    linkElement.textContent = resolveLinkDisplayText(span, entityLookup);
    linkElement.title = blockId !== null ? `${targetId}:${blockId}` : targetId;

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
 * Converts one parsed inline span into a safe DOM node.
 * @param {Document} documentObject DOM document factory.
 * @param {InlineSpan} span Parsed span.
 * @param {Map<string, { id: string, titlePlain: string }>} entityLookup Indexed document lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Internal link callback.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink: NomHandlerViewContext["onOpenExternalLink"] | null }} renderOptions Render callbacks and host global.
 * @returns {Node}
 */
function createSpanNode(documentObject, span, entityLookup, onNavigateLink, renderOptions) {
    if (isFormattedContainerSpan(span.type)) {
        const tagName =
            span.type === "bold"
                ? "strong"
                : span.type === "italic"
                  ? "em"
                  : span.type === "strikethrough"
                    ? "del"
                    : "mark";
        const element = documentObject.createElement(tagName);
        if (span.type === "highlight") {
            element.className = "nom-highlight";
        }
        if (Array.isArray(span.children)) {
            for (const child of span.children) {
                element.appendChild(
                    createSpanNode(
                        documentObject,
                        child,
                        entityLookup,
                        onNavigateLink,
                        renderOptions
                    )
                );
            }
        } else {
            element.textContent = span.text ?? "";
        }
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
            entityLookup,
            onNavigateLink,
            renderOptions.globalObject
        );
    }
    if (span.type === "external_link") {
        return createExternalLinkNode(documentObject, span, renderOptions);
    }
    return documentObject.createTextNode(span.text ?? "");
}

/**
 * Converts one ASCII hex byte to its `0..=15` nibble value, or `null` if invalid.
 * @param {number} byteValue ASCII byte code.
 * @returns {number | null}
 */
function decodeHexNibble(byteValue) {
    if (byteValue >= 0x30 && byteValue <= 0x39) {
        return byteValue - 0x30;
    }
    if (byteValue >= 0x61 && byteValue <= 0x66) {
        return byteValue - 0x61 + 10;
    }
    if (byteValue >= 0x41 && byteValue <= 0x46) {
        return byteValue - 0x41 + 10;
    }
    return null;
}

/**
 * Percent-decodes UTF-8 strictly while rejecting malformed `%XX` escapes, NUL bytes, and invalid UTF-8.
 * @param {string} raw Encoded path substring.
 * @returns {string | null}
 */
function decodePercentUtf8Strict(raw) {
    const encoded = UTF8_ENCODER.encode(raw);
    const decodedBytes = [];
    for (let index = 0; index < encoded.length; index += 1) {
        const current = encoded[index];
        if (current === 0) {
            return null;
        }
        if (current === 0x25) {
            if (index + 2 >= encoded.length) {
                return null;
            }
            const high = decodeHexNibble(encoded[index + 1]);
            const low = decodeHexNibble(encoded[index + 2]);
            if (high === null || low === null) {
                return null;
            }
            const byteValue = (high << 4) | low;
            if (byteValue === 0) {
                return null;
            }
            decodedBytes.push(byteValue);
            index += 2;
        } else {
            decodedBytes.push(current);
        }
    }
    try {
        return UTF8_DECODER_FATAL.decode(new Uint8Array(decodedBytes));
    } catch {
        return null;
    }
}

/**
 * Finds the next balanced closing `)` starting at `targetStart` within `MAX_EXTERNAL_TARGET_BYTES`.
 * @param {string} input Source inline string.
 * @param {number} targetStart UTF-16 index immediately after `](`.
 * @returns {number}
 */
function findBalancedLinkTargetEnd(input, targetStart) {
    let parenDepth = 0;
    let utf8Bytes = 0;
    let cursor = targetStart;
    while (cursor < input.length && utf8Bytes <= MAX_EXTERNAL_TARGET_BYTES) {
        const codePoint = input.codePointAt(cursor);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint === 0x0a || codePoint === 0x0d) {
            return -1;
        }
        if (codePoint === 0x28) {
            parenDepth += 1;
        } else if (codePoint === 0x29) {
            if (parenDepth === 0) {
                return cursor;
            }
            parenDepth -= 1;
        }
        utf8Bytes += utf8ByteLengthOfCodePoint(codePoint);
        cursor += codePoint > 0xffff ? 2 : 1;
    }
    return -1;
}

/**
 * Finds the next bare `http://`, `https://`, or `file:///` scheme start at or after `fromIndex`.
 * @param {BareLinkCache} cache Memoized bare-link cursor.
 * @param {string} input Source inline string.
 * @param {number} fromIndex Starting UTF-16 offset.
 * @returns {number}
 */
function findBareLinkAtOrAfter(cache, input, fromIndex) {
    if (cache.exhausted) {
        return -1;
    }
    if (cache.nextStart >= fromIndex) {
        return cache.nextStart;
    }
    let cursor = fromIndex;
    while (cursor < input.length) {
        const separator = input.indexOf("://", cursor);
        if (separator === -1) {
            cache.exhausted = true;
            cache.nextStart = -1;
            return -1;
        }
        const schemeStart = bareSchemeStartBefore(input, separator);
        if (schemeStart >= fromIndex) {
            cache.nextStart = schemeStart;
            return schemeStart;
        }
        cursor = separator + 3;
    }
    cache.exhausted = true;
    cache.nextStart = -1;
    return -1;
}

/**
 * Finds the next occurrence of `needle` at or after `fromIndex` using memoized forward scanning.
 * @param {DelimiterCache} cache Delimiter search cache.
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
 * Finds the next valid closing `==` delimiter (exact pair, non-whitespace predecessor) at or after `fromIndex`
 * in amortized O(1) per character via memoized forward scanning.
 * @param {DelimiterCache} cache Memoized highlight-closer cursor.
 * @param {string} input Source inline string.
 * @param {number} fromIndex Starting UTF-16 offset.
 * @returns {number}
 */
function findHighlightCloseAtOrAfter(cache, input, fromIndex) {
    if (cache.exhausted) {
        return -1;
    }
    if (cache.nextPosition >= fromIndex) {
        return cache.nextPosition;
    }
    let cursor = fromIndex;
    while (cursor < input.length) {
        const position = input.indexOf("==", cursor);
        if (position === -1) {
            cache.exhausted = true;
            cache.nextPosition = -1;
            return -1;
        }
        const precededByEq = position > 0 && input[position - 1] === "=";
        const followedByEq = input[position + 2] === "=";
        if (precededByEq || followedByEq) {
            cursor = position + 2;
            while (cursor < input.length && input[cursor] === "=") {
                cursor += 1;
            }
            continue;
        }
        if (isNonWhitespaceBefore(input, position)) {
            cache.nextPosition = position;
            return position;
        }
        cursor = position + 2;
    }
    cache.exhausted = true;
    cache.nextPosition = -1;
    return -1;
}

/**
 * Consumes the remainder of `state.input` as one plain-text span once span limits are reached.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 */
function finishRemainingAsText(state, budget) {
    if (state.offset < state.input.length) {
        appendTextRange(state, state.offset, state.input.length);
    }
    state.offset = state.input.length;
    flushText(state, budget);
}

/**
 * Flushes pending plain text into the scanner span list and accounts for the emitted span.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 */
function flushText(state, budget) {
    if (state.textBuffer.length > 0) {
        if (state.linkableRanges !== null && state.textStartOffset >= 0) {
            state.linkableRanges.push({
                end: state.baseOffset + state.textStartOffset + state.textBuffer.length,
                start: state.baseOffset + state.textStartOffset,
            });
        }
        state.spans.push({ text: state.textBuffer, type: "text" });
        state.textBuffer = "";
        state.textStartOffset = -1;
        budget.used += 1;
    }
}

/**
 * Returns true when `slice` contains strictly more `closeChar` characters than `openChar`.
 * @param {string} slice Candidate bare link substring.
 * @param {string} openChar Opening bracket character.
 * @param {string} closeChar Closing bracket character.
 * @returns {boolean}
 */
function hasExcessClosingChar(slice, openChar, closeChar) {
    let openCount = 0;
    let closeCount = 0;
    for (let index = 0; index < slice.length; index += 1) {
        const character = slice[index];
        if (character === openChar) {
            openCount += 1;
        } else if (character === closeChar) {
            closeCount += 1;
        }
    }
    return closeCount > openCount;
}

/**
 * Returns true in amortized O(1) time when `[labelStart..midIndex)` contains `[`, `]`, `\n`, or `\r`.
 * @param {InlineScannerState} state Scanner state.
 * @param {number} labelStart Start of label substring.
 * @param {number} midIndex Index of `](`.
 * @returns {boolean}
 */
function hasForbiddenLabelDelimiter(state, labelStart, midIndex) {
    const openBracket = findDelimiterAtOrAfter(state.openBracketCache, state.input, "[", labelStart);
    if (openBracket !== -1 && openBracket < midIndex) {
        return true;
    }
    const closeBracket = findDelimiterAtOrAfter(
        state.closeBracketCache,
        state.input,
        "]",
        labelStart
    );
    if (closeBracket !== -1 && closeBracket < midIndex) {
        return true;
    }
    const newline = findDelimiterAtOrAfter(state.newlineCache, state.input, "\n", labelStart);
    if (newline !== -1 && newline < midIndex) {
        return true;
    }
    const carriageReturn = findDelimiterAtOrAfter(state.crCache, state.input, "\r", labelStart);
    return carriageReturn !== -1 && carriageReturn < midIndex;
}

/**
 * Returns true when `input` may contain formatting, canonical interlinks, or external links
 * in a single non-allocating UTF-16 code-unit pass.
 * @param {string} input Candidate inline string.
 * @returns {boolean}
 */
function hasInlineSyntax(input) {
    const length = input.length;
    for (let index = 0; index < length; index += 1) {
        const codeUnit = input.charCodeAt(index);
        if (codeUnit === 0x5b || codeUnit === 0x60 || codeUnit === 0x2a) {
            return true;
        }
        if (codeUnit === 0x7e && index + 1 < length && input.charCodeAt(index + 1) === 0x7e) {
            return true;
        }
        if (codeUnit === 0x3d && index + 1 < length && input.charCodeAt(index + 1) === 0x3d) {
            return true;
        }
        if (
            codeUnit === 0x3a &&
            index + 2 < length &&
            input.charCodeAt(index + 1) === 0x2f &&
            input.charCodeAt(index + 2) === 0x2f
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true when `input` may contain canonical interlinks or external links (without formatting).
 * @param {string} input Candidate inline substring.
 * @returns {boolean}
 */
function hasLinkSyntax(input) {
    return input.includes("[") || input.includes("://");
}

/**
 * Returns true when `text` starts with two leading slash/backslash separators (`//`, `\\`, `/\`, `\/`).
 * @param {string} text Candidate path text.
 * @returns {boolean}
 */
function hasLeadingUncOrMixedSlashPrefix(text) {
    return (
        text.length >= 2 &&
        (text[0] === "/" || text[0] === "\\") &&
        (text[1] === "/" || text[1] === "\\")
    );
}

/**
 * Returns true when `text` contains any `..` path segment across `/` or `\` separators.
 * @param {string} text Candidate path text.
 * @returns {boolean}
 */
function hasParentTraversalSegment(text) {
    for (const segment of text.split(/[/\\]/)) {
        if (segment === "..") {
            return true;
        }
    }
    return false;
}

/**
 * Returns true in O(1) when `input` at `offset` begins with a supported external link prefix
 * (`http://`, `https://`, `file:///`, `/`, `~`, or Windows drive `C:/` / `C:\`).
 * @param {string} input Source inline string.
 * @param {number} offset Target start offset.
 * @returns {boolean}
 */
function hasPotentialExternalLinkPrefix(input, offset) {
    const first = input[offset];
    if (first === undefined) {
        return false;
    }
    if (first === "/") {
        const second = input[offset + 1];
        return second !== "/" && second !== "\\";
    }
    if (first === "~") {
        const second = input[offset + 1];
        return second === ")" || second === "/" || second === "\\";
    }
    if (
        input.startsWith("https://", offset) ||
        input.startsWith("http://", offset) ||
        input.startsWith("file:///", offset)
    ) {
        return true;
    }
    const code = first.charCodeAt(0);
    const isAsciiAlpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!isAsciiAlpha || input[offset + 1] !== ":") {
        return false;
    }
    const third = input[offset + 2];
    return third === "/" || third === "\\";
}

/**
 * Returns true when `raw` starts with `/`, `~`, `~/`, `~\`, or a Windows drive root (`C:/` / `C:\`).
 * @param {string} raw Candidate local path string.
 * @returns {boolean}
 */
function hasSupportedLocalPathPrefix(raw) {
    if (raw.startsWith("/")) {
        return !hasLeadingUncOrMixedSlashPrefix(raw);
    }
    if (raw === "~") {
        return true;
    }
    if (raw.startsWith("~/") || raw.startsWith("~\\")) {
        const rest = raw.slice(2);
        return (
            !rest.startsWith("/") &&
            !rest.startsWith("\\") &&
            !WINDOWS_DRIVE_COLON_PATTERN.test(rest)
        );
    }
    return WINDOWS_DRIVE_PREFIX_PATTERN.test(raw);
}

/**
 * Returns true when `offset` sits at a valid boundary for starting a bare autolink.
 * @param {string} input Source inline string.
 * @param {number} offset Candidate bare link start index.
 * @returns {boolean}
 */
function isBareLinkBoundaryBefore(input, offset) {
    if (offset === 0) {
        return true;
    }
    const previousCodePoint = readCodePointBefore(input, offset);
    if (previousCodePoint === undefined) {
        return true;
    }
    return !BARE_LINK_BOUNDARY_FORBIDDEN_PATTERN.test(String.fromCodePoint(previousCodePoint));
}

/**
 * Returns true when `spanType` is one of the bounded formatted inline container kinds.
 * @param {string} spanType Candidate span type.
 * @returns {boolean}
 */
function isFormattedContainerSpan(spanType) {
    return (
        spanType === "bold" ||
        spanType === "highlight" ||
        spanType === "italic" ||
        spanType === "strikethrough"
    );
}

/**
 * Returns true when `codePoint` is whitespace for `==highlight==` flanking guards, using an
 * allocation-free ASCII fast path before falling back to Unicode `\s`.
 * @param {number} codePoint Unicode scalar code point.
 * @returns {boolean}
 */
function isHighlightWhitespaceCodePoint(codePoint) {
    if (codePoint <= 0x7f) {
        return (
            codePoint === 0x20 ||
            codePoint === 0x09 ||
            codePoint === 0x0a ||
            codePoint === 0x0d ||
            codePoint === 0x0b ||
            codePoint === 0x0c
        );
    }
    return HIGHLIGHT_WHITESPACE_PATTERN.test(String.fromCodePoint(codePoint));
}

/**
 * Returns true when a Unicode scalar immediately precedes `offset` and is not whitespace.
 * @param {string} input Source inline string.
 * @param {number} offset UTF-16 offset.
 * @returns {boolean}
 */
function isNonWhitespaceBefore(input, offset) {
    if (offset <= 0) {
        return false;
    }
    const previousCodePoint = readCodePointBefore(input, offset);
    if (previousCodePoint === undefined) {
        return false;
    }
    return !isHighlightWhitespaceCodePoint(previousCodePoint);
}

/**
 * Validates URL authority (`host[:port]` without `@` userinfo) matching `stratomicon_library::uri`.
 * @param {string} authority Authority slice before `/`, `?`, or `#`.
 * @returns {boolean}
 */
function isValidUrlAuthority(authority) {
    if (authority.length === 0 || authority.includes("@")) {
        return false;
    }
    if (authority.startsWith("[")) {
        const closeIndex = authority.indexOf("]");
        if (closeIndex <= 1) {
            return false;
        }
        const interior = authority.slice(1, closeIndex);
        if (interior.includes("[") || interior.includes("]")) {
            return false;
        }
        const trailing = authority.slice(closeIndex + 1);
        if (trailing.length === 0) {
            return true;
        }
        return trailing.startsWith(":") && isValidUrlPort(trailing.slice(1));
    }
    if (authority.includes("[") || authority.includes("]")) {
        return false;
    }
    const colonIndex = authority.indexOf(":");
    if (colonIndex === -1) {
        return true;
    }
    return colonIndex > 0 && isValidUrlPort(authority.slice(colonIndex + 1));
}

/**
 * Validates an optional numeric URL port (`1..=65535`, no leading zero).
 * @param {string} port Port substring after `:`.
 * @returns {boolean}
 */
function isValidUrlPort(port) {
    if (!URL_PORT_PATTERN.test(port)) {
        return false;
    }
    const numeric = Number(port);
    return numeric >= 1 && numeric <= 65535;
}

/**
 * Decodes and validates a `file:///...` URI into a safe local path string, or returns `null`.
 * @param {string} raw Candidate `file:///` URI.
 * @returns {string | null}
 */
function normalizeFileUriToLocalPath(raw) {
    if (raw.trim() !== raw || !raw.startsWith("file:///")) {
        return null;
    }
    const encodedPath = raw.slice("file://".length);
    if (
        encodedPath.length === 0 ||
        encodedPath.includes(" ") ||
        BIDI_OR_CONTROL_PATTERN.test(encodedPath) ||
        hasLeadingUncOrMixedSlashPrefix(encodedPath)
    ) {
        return null;
    }
    const decoded = decodePercentUtf8Strict(encodedPath);
    if (
        decoded === null ||
        decoded.length === 0 ||
        computeUtf8ByteLength(decoded) > MAX_EXTERNAL_TARGET_BYTES ||
        BIDI_OR_CONTROL_PATTERN.test(decoded) ||
        WINDOWS_FILE_URI_BARE_DRIVE_PATTERN.test(decoded)
    ) {
        return null;
    }
    const normalized = WINDOWS_FILE_URI_DRIVE_PATTERN.test(decoded) ? decoded.slice(1) : decoded;
    if (hasLeadingUncOrMixedSlashPrefix(normalized)) {
        return null;
    }
    return hasParentTraversalSegment(normalized) ? null : normalized;
}

/**
 * Parses bounded link-only child spans inside a `**bold**` or `*italic*` container.
 * @param {string} content Interior text between bold or italic delimiters.
 * @param {SpanBudget} budget Shared total span counter.
 * @param {number} childSpanLimit Remaining cumulative span limit.
 * @param {number} [baseOffset] UTF-16 base offset of `content` within the top-level input.
 * @param {Array<{ end: number, start: number }> | null} [linkableRanges] Optional range sink.
 * @returns {Array<InlineSpan>}
 */
function parseInlineChildren(
    content,
    budget,
    childSpanLimit,
    baseOffset = 0,
    linkableRanges = null
) {
    if (!hasLinkSyntax(content) || budget.used + 1 >= childSpanLimit) {
        budget.used += 1;
        if (linkableRanges !== null && content.length > 0) {
            linkableRanges.push({ end: baseOffset + content.length, start: baseOffset });
        }
        return [{ text: content, type: "text" }];
    }
    return scanInline(content, false, childSpanLimit, budget, baseOffset, linkableRanges);
}

/**
 * Parses the inner body of `[[<entity_id>[:<block_id>]*[|<label>]]]` (`NOM-ADDR-001`) into a
 * validated link span object or `null`.
 * @param {string} inner Substring between `[[` and `]]`.
 * @returns {InlineSpan | null}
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

    const parsedAddress = parseNodeAddress(targetPart);
    if (parsedAddress === null) {
        return null;
    }

    return {
        blockId: parsedAddress.blockPath,
        label,
        targetId: parsedAddress.entityId,
        type: "link",
    };
}

/**
 * Emits a bounded formatted container span wrapping `input.slice(contentStart, closeIndex)`
 * and advances `offset` to `nextOffset`, or falls back to literal text at the span cap.
 * @param {InlineScannerState} state Scanner state.
 * @param {number} contentStart Start offset of inner span content.
 * @param {number} closeIndex Closing delimiter start offset.
 * @param {number} nextOffset Next scanner offset after closing delimiter.
 * @param {"bold" | "highlight" | "italic" | "strikethrough"} spanType Container span type.
 * @param {SpanBudget} budget Shared total span counter.
 */
function pushFormattedContainer(state, contentStart, closeIndex, nextOffset, spanType, budget) {
    const pendingText = state.textBuffer.length > 0 ? 1 : 0;
    if (budget.used + pendingText + 2 >= state.spanLimit) {
        finishRemainingAsText(state, budget);
        return;
    }
    const content = state.input.slice(contentStart, closeIndex);
    flushText(state, budget);
    budget.used += 1;
    const children = parseInlineChildren(
        content,
        budget,
        state.spanLimit - 1,
        state.baseOffset + contentStart,
        state.linkableRanges
    );
    state.spans.push({ children, type: spanType });
    state.offset = nextOffset;
}

/**
 * Pushes a structured non-text span, flushing any pending plain text first.
 * @param {InlineScannerState} state Scanner state.
 * @param {InlineSpan} span Structured span to append.
 * @param {SpanBudget} budget Shared total span counter.
 */
function pushStructuredSpan(state, span, budget) {
    flushText(state, budget);
    state.spans.push(span);
    budget.used += 1;
}

/**
 * Reads the full Unicode code point immediately preceding `offset`, handling UTF-16 surrogate pairs.
 * @param {string} input Source string.
 * @param {number} offset UTF-16 offset (`> 0`).
 * @returns {number | undefined}
 */
function readCodePointBefore(input, offset) {
    let previousIndex = offset - 1;
    const previousUnit = input.charCodeAt(previousIndex);
    if (previousUnit >= 0xdc00 && previousUnit <= 0xdfff && previousIndex > 0) {
        const highUnit = input.charCodeAt(previousIndex - 1);
        if (highUnit >= 0xd800 && highUnit <= 0xdbff) {
            previousIndex -= 1;
        }
    }
    return input.codePointAt(previousIndex);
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
 * Scans the maximum contiguous raw UTF-16 length of a bare autolink candidate up to the byte cap.
 * @param {string} input Source inline string.
 * @param {number} startOffset Candidate start index.
 * @returns {number}
 */
function scanBareLinkRawEnd(input, startOffset) {
    const byteCap = MAX_EXTERNAL_TARGET_BYTES + 16;
    let utf8Bytes = 0;
    let cursor = startOffset;
    while (cursor < input.length && utf8Bytes < byteCap) {
        const codePoint = input.codePointAt(cursor);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint <= 0x20 || codePoint === 0x7f || BARE_LINK_STOP_CHARS.has(input[cursor])) {
            break;
        }
        const nextBytes = utf8ByteLengthOfCodePoint(codePoint);
        if (utf8Bytes + nextBytes > byteCap) {
            break;
        }
        utf8Bytes += nextBytes;
        cursor += codePoint > 0xffff ? 2 : 1;
    }
    return cursor;
}

/**
 * Runs a single-pass scanner over `input` within `budget` and `spanLimit`.
 * @param {string} input Source inline string.
 * @param {boolean} allowFormatting True at top level, false inside bold/italic children.
 * @param {number} spanLimit Maximum cumulative spans permitted.
 * @param {SpanBudget} budget Shared total span counter.
 * @param {number} [baseOffset] UTF-16 base offset of `input` within the root string.
 * @param {Array<{ end: number, start: number }> | null} [linkableRanges] Optional range sink.
 * @returns {Array<InlineSpan>}
 */
function scanInline(
    input,
    allowFormatting,
    spanLimit,
    budget,
    baseOffset = 0,
    linkableRanges = null
) {
    /** @type {InlineScannerState} */
    const state = {
        allowFormatting,
        bareLinkCache: createBareLinkCache(),
        baseOffset,
        boldCache: createDelimiterCache(),
        closeBracketCache: createDelimiterCache(),
        closeParenCache: createDelimiterCache(),
        codeCache: createDelimiterCache(),
        crCache: createDelimiterCache(),
        highlightCloseCache: createDelimiterCache(),
        input,
        italicCache: createDelimiterCache(),
        linkCloseCache: createDelimiterCache(),
        linkOpenCache: createDelimiterCache(),
        linkableRanges,
        mdLinkMidCache: createDelimiterCache(),
        newlineCache: createDelimiterCache(),
        offset: 0,
        openBracketCache: createDelimiterCache(),
        spanLimit,
        spans: [],
        strikethroughCache: createDelimiterCache(),
        textBuffer: "",
        textStartOffset: -1,
    };

    while (state.offset < input.length) {
        const projected = budget.used + (state.textBuffer.length > 0 ? 1 : 0);
        if (projected + 1 >= spanLimit) {
            finishRemainingAsText(state, budget);
            break;
        }
        stepScanner(state, budget);
    }

    flushText(state, budget);
    return state.spans;
}

/**
 * Consumes one inline span or advances by one plain-text run in `state`.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 */
function stepScanner(state, budget) {
    const input = state.input;
    const offset = state.offset;

    if (input.startsWith("[[", offset) && tryParseLink(state, budget)) {
        return;
    }
    if (input[offset] === "[" && tryParseMarkdownExternalLink(state, budget)) {
        return;
    }
    if (state.allowFormatting) {
        if (input[offset] === "`" && tryParseCode(state, budget)) {
            return;
        }
        if (input.startsWith("**", offset)) {
            consumeBold(state, budget);
            return;
        }
        if (input[offset] === "*" && tryParseItalic(state, budget)) {
            return;
        }
        if (input.startsWith("~~", offset)) {
            consumeStrikethrough(state, budget);
            return;
        }
        if (input.startsWith("==", offset)) {
            consumeHighlight(state, budget);
            return;
        }
    }
    if (
        (input.startsWith("https://", offset) ||
            input.startsWith("http://", offset) ||
            input.startsWith("file:///", offset)) &&
        tryParseBareExternalLink(state, budget)
    ) {
        return;
    }
    advancePlainRun(state);
}

/**
 * Trims trailing sentence punctuation and unmatched closing brackets from a bare autolink slice.
 * @param {string} raw Candidate bare autolink substring.
 * @returns {string}
 */
function trimTrailingBareLinkPunctuation(raw) {
    let end = raw.length;
    while (end > 0) {
        const current = raw.slice(0, end);
        const last = current[end - 1];
        if (BARE_LINK_TRAILING_PUNCTUATION.has(last)) {
            end -= 1;
            continue;
        }
        const unbalancedClose =
            (last === ")" && hasExcessClosingChar(current, "(", ")")) ||
            (last === "]" && hasExcessClosingChar(current, "[", "]")) ||
            (last === "}" && hasExcessClosingChar(current, "{", "}"));
        if (unbalancedClose) {
            end -= 1;
            continue;
        }
        break;
    }
    return raw.slice(0, end);
}

/**
 * Attempts to consume a bare `http://`, `https://`, or `file:///` autolink at `state.offset`.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 * @returns {boolean}
 */
function tryParseBareExternalLink(state, budget) {
    if (!isBareLinkBoundaryBefore(state.input, state.offset)) {
        return false;
    }
    /** @type {"local_path" | "url"} */
    let kind;
    if (
        state.input.startsWith("https://", state.offset) ||
        state.input.startsWith("http://", state.offset)
    ) {
        kind = "url";
    } else if (state.input.startsWith("file:///", state.offset)) {
        kind = "local_path";
    } else {
        return false;
    }

    const rawEnd = scanBareLinkRawEnd(state.input, state.offset);
    const trimmed = trimTrailingBareLinkPunctuation(state.input.slice(state.offset, rawEnd));
    const isValid = kind === "url" ? isValidHttpUrl(trimmed) : isValidInlineLocalPath(trimmed);
    if (!isValid) {
        return false;
    }
    pushStructuredSpan(
        state,
        {
            kind,
            label: null,
            target: trimmed,
            type: "external_link",
        },
        budget
    );
    state.offset += trimmed.length;
    return true;
}

/**
 * Attempts to consume a non-empty verbatim inline code span.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 * @returns {boolean}
 */
function tryParseCode(state, budget) {
    const contentStart = state.offset + 1;
    const closeIndex = findDelimiterAtOrAfter(state.codeCache, state.input, "`", contentStart);
    if (closeIndex === -1) {
        return false;
    }
    if (closeIndex === contentStart) {
        appendTextRange(state, state.offset, contentStart);
        state.offset = contentStart;
        return true;
    }
    pushStructuredSpan(
        state,
        { text: state.input.slice(contentStart, closeIndex), type: "code" },
        budget
    );
    state.offset = closeIndex + 1;
    return true;
}

/**
 * Attempts to consume a non-empty `*italic*` span (parsing nested links inside).
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 * @returns {boolean}
 */
function tryParseItalic(state, budget) {
    const contentStart = state.offset + 1;
    const closeIndex = findDelimiterAtOrAfter(state.italicCache, state.input, "*", contentStart);
    if (closeIndex === -1 || closeIndex === contentStart) {
        return false;
    }
    pushFormattedContainer(state, contentStart, closeIndex, closeIndex + 1, "italic", budget);
    return true;
}

/**
 * Attempts to consume a validated `[[<entity_id>[:<block_id>]*[|<label>]]]` interlink span.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 * @returns {boolean}
 */
function tryParseLink(state, budget) {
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
    pushStructuredSpan(state, parsed, budget);
    state.offset = closeIndex + 2;
    return true;
}

/**
 * Attempts to consume a validated Markdown-style `[label](url_or_local_path)` external link.
 * @param {InlineScannerState} state Scanner state.
 * @param {SpanBudget} budget Shared total span counter.
 * @returns {boolean}
 */
function tryParseMarkdownExternalLink(state, budget) {
    const labelStart = state.offset + 1;
    const midIndex = findDelimiterAtOrAfter(state.mdLinkMidCache, state.input, "](", labelStart);
    if (midIndex === -1 || hasForbiddenLabelDelimiter(state, labelStart, midIndex)) {
        return false;
    }
    const trimmedLabel = state.input.slice(labelStart, midIndex).trim();
    if (trimmedLabel.length === 0) {
        return false;
    }

    const targetStart = midIndex + 2;
    if (!hasPotentialExternalLinkPrefix(state.input, targetStart)) {
        return false;
    }
    const nextCloseParen = findDelimiterAtOrAfter(
        state.closeParenCache,
        state.input,
        ")",
        targetStart
    );
    if (nextCloseParen === -1 || nextCloseParen - targetStart > MAX_EXTERNAL_TARGET_BYTES) {
        return false;
    }
    const targetEnd = findBalancedLinkTargetEnd(state.input, targetStart);
    if (targetEnd === -1) {
        return false;
    }
    const target = state.input.slice(targetStart, targetEnd);
    /** @type {"local_path" | "url"} */
    let kind;
    if (isValidHttpUrl(target)) {
        kind = "url";
    } else if (isValidInlineLocalPath(target)) {
        kind = "local_path";
    } else {
        return false;
    }

    pushStructuredSpan(
        state,
        {
            kind,
            label: trimmedLabel,
            target,
            type: "external_link",
        },
        budget
    );
    state.offset = targetEnd + 1;
    return true;
}

/**
 * Returns the UTF-8 byte width (`1..=4`) of a Unicode scalar code point.
 * @param {number} codePoint Unicode scalar code point.
 * @returns {number}
 */
function utf8ByteLengthOfCodePoint(codePoint) {
    if (codePoint <= 0x7f) {
        return 1;
    }
    if (codePoint <= 0x7ff) {
        return 2;
    }
    if (codePoint <= 0xffff) {
        return 3;
    }
    return 4;
}
