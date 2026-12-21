// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure linear-time inline CSS and SVG `<funciri>` presentation-attribute sanitizer for Mermaid SVG output.
 * Normalizes CSS comments and CSS Syntax Level 3 backslash escapes, strips `@import`, `@font-face`,
 * external or scriptable `url(...)`/`image-set(...)`, and legacy script tokens inside a bounded
 * fixed-point loop that fails closed when non-convergent.
 */

/** @type {ReadonlyArray<{ kind: "image-set" | "url", token: string }>} */
const CSS_URL_FUNCTION_CANDIDATES = Object.freeze([
    Object.freeze({ kind: "url", token: "url" }),
    Object.freeze({ kind: "image-set", token: "image-set" }),
    Object.freeze({ kind: "image-set", token: "-webkit-image-set" }),
]);
const DANGEROUS_CSS_TOKENS = Object.freeze([
    "expression(",
    "-moz-binding",
    "behavior:",
    "javascript:",
    "vbscript:",
]);
const MAX_CSS_SANITIZE_PASSES = 8;
const SAFE_CSS_FRAGMENT_PATTERN = /^#[A-Za-z0-9_.:-]+$/;

/**
 * Finds the matching closing `)` for a CSS function call starting after `(`, respecting quotes.
 * @param {string} css CSS string.
 * @param {number} bodyStart Index immediately after `(`.
 * @returns {number} Index of matching `)`, or `-1` if unclosed.
 */
export function findCssClosingParen(css, bodyStart) {
    let depth = 1;
    let quote = "";
    for (let index = bodyStart; index < css.length; index += 1) {
        const character = css[index];
        if (quote.length > 0) {
            if (character === quote) {
                quote = "";
            }
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (character === "(") {
            depth += 1;
        } else if (character === ")") {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return -1;
}

/**
 * Returns true when single character `character` can appear inside an unescaped CSS identifier
 * or ID selector token (excludes class `.` and pseudo-selector `:` combinators).
 * @param {string} character Single character.
 * @returns {boolean}
 */
export function isCssIdentifierChar(character) {
    const code = character.charCodeAt(0);
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        character === "_" ||
        character === "-"
    );
}

/**
 * Returns true when single character `character` is CSS whitespace.
 * @param {string} character Single character.
 * @returns {boolean}
 */
export function isCssWhitespace(character) {
    return (
        character === " " ||
        character === "\t" ||
        character === "\n" ||
        character === "\r" ||
        character === "\f"
    );
}

/**
 * Sanitizes CSS text from a `<style>` element or `style` attribute inside a bounded fixed-point loop.
 * Terminates early once output stabilizes; fails closed by returning `""` if input fails to converge
 * within `MAX_CSS_SANITIZE_PASSES` passes.
 * @param {string} rawCss Raw CSS text.
 * @returns {string}
 */
export function sanitizeCssText(rawCss) {
    if (typeof rawCss !== "string" || rawCss.length === 0) {
        return "";
    }
    let current = rawCss;
    for (let pass = 0; pass < MAX_CSS_SANITIZE_PASSES; pass += 1) {
        const next = runCssSanitizePass(current);
        if (next === current) {
            return current;
        }
        current = next;
    }
    return "";
}

/**
 * Sanitizes an SVG `<funciri>` presentation attribute value (such as `fill`, `stroke`, `filter`,
 * `clip-path`, `mask`, `marker-*`, or `cursor`), allowing only local fragment `url(#id)` references
 * and returning `null` when any external, scriptable, malformed, or non-convergent URL token appears.
 * @param {string} rawValue Raw SVG presentation attribute value.
 * @returns {string | null}
 */
export function sanitizeSvgPresentationUrlValue(rawValue) {
    if (typeof rawValue !== "string") {
        return null;
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
        return "";
    }
    const normalized = normalizePresentationText(trimmed);
    if (normalized === null || hasDangerousCssToken(normalized)) {
        return null;
    }
    return sanitizePresentationUrlCalls(normalized);
}

/**
 * Removes one matching outer pair of single or double quotes when present.
 * @param {string} raw Raw trimmed token.
 * @returns {string}
 */
export function stripMatchingQuotes(raw) {
    if (
        raw.length >= 2 &&
        ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
    ) {
        return raw.slice(1, -1);
    }
    return raw;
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
 * Consumes one character (or backslash escape pair) inside a quoted CSS string during comment stripping.
 * @param {string} css Raw CSS string.
 * @param {number} index Current character index.
 * @param {string} activeQuote Active opening quote (`"` or `'`).
 * @param {Array<string>} output Output segment accumulator.
 * @returns {{ nextIndex: number, quote: string }}
 */
function consumeQuotedCssCharacter(css, index, activeQuote, output) {
    const character = css[index];
    output.push(character);
    if (character === "\\" && index + 1 < css.length) {
        output.push(css[index + 1]);
        return { nextIndex: index + 2, quote: activeQuote };
    }
    return {
        nextIndex: index + 1,
        quote: character === activeQuote ? "" : activeQuote,
    };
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
        const nextIndex = decodeSingleCssEscape(css, index, output);
        if (nextIndex <= index) {
            break;
        }
        index = nextIndex;
    }
    return output.join("");
}

/**
 * Decodes one CSS backslash escape starting at `escapeIndex`, appending decoded text to `output`.
 * @param {string} css Source CSS string.
 * @param {number} escapeIndex Index of `\`.
 * @param {Array<string>} output Output segment accumulator.
 * @returns {number} Next scan index, or `escapeIndex` at trailing backslash EOF.
 */
function decodeSingleCssEscape(css, escapeIndex, output) {
    if (escapeIndex + 1 >= css.length) {
        return escapeIndex;
    }
    const nextChar = css[escapeIndex + 1];
    if (nextChar === "\n" || nextChar === "\r" || nextChar === "\f") {
        return escapeIndex + 2;
    }
    if (isAsciiHexDigit(nextChar)) {
        const decoded = consumeCssHexEscape(css, escapeIndex + 1);
        output.push(decoded.value);
        return decoded.nextIndex;
    }
    output.push(nextChar);
    return escapeIndex + 2;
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
        const character = css[index];
        if (quote.length > 0) {
            if (character === quote) {
                quote = "";
            }
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (character === "{") {
            depth += 1;
        } else if (character === "}") {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return -1;
}

/**
 * Returns true when `css` contains any script-capable legacy CSS token or forbidden at-rule.
 * @param {string} css Normalized CSS text.
 * @returns {boolean}
 */
function hasDangerousCssToken(css) {
    const lower = css.toLowerCase();
    if (lower.includes("@import") || lower.includes("@font-face")) {
        return true;
    }
    for (const token of DANGEROUS_CSS_TOKENS) {
        if (lower.includes(token)) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true when single character `character` is an ASCII hexadecimal digit.
 * @param {string} character Single character.
 * @returns {boolean}
 */
function isAsciiHexDigit(character) {
    const code = character.charCodeAt(0);
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 70) ||
        (code >= 97 && code <= 102)
    );
}

/**
 * Matches a CSS URL-bearing function call (`url(...)`, `image-set(...)`, `-webkit-image-set(...)`)
 * starting at `index` in `lowerCss`, allowing optional ASCII whitespace before `(`.
 * @param {string} lowerCss Lowercased CSS string.
 * @param {number} index Candidate start index.
 * @returns {{ kind: "image-set" | "url", openParenIndex: number } | null}
 */
function matchCssUrlFunctionAt(lowerCss, index) {
    const previousCharacter = index > 0 ? lowerCss[index - 1] : "";
    if (previousCharacter.length > 0 && isCssIdentifierChar(previousCharacter)) {
        return null;
    }
    for (const candidate of CSS_URL_FUNCTION_CANDIDATES) {
        if (!lowerCss.startsWith(candidate.token, index)) {
            continue;
        }
        const openParenIndex = skipCssWhitespace(lowerCss, index + candidate.token.length);
        if (lowerCss[openParenIndex] === "(") {
            return { kind: candidate.kind, openParenIndex };
        }
    }
    return null;
}

/**
 * Normalizes comments and CSS backslash escapes inside a presentation attribute value in a bounded loop.
 * Returns `null` when input fails to converge within `MAX_CSS_SANITIZE_PASSES`.
 * @param {string} rawValue Trimmed presentation attribute value.
 * @returns {string | null}
 */
function normalizePresentationText(rawValue) {
    let current = rawValue;
    for (let pass = 0; pass < MAX_CSS_SANITIZE_PASSES; pass += 1) {
        const next = decodeCssEscapes(stripCssComments(current)).trim();
        if (next === current) {
            return current;
        }
        current = next;
    }
    return null;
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
 * Executes one full linear-time sanitization pass over `css`.
 * @param {string} css Candidate CSS string.
 * @returns {string}
 */
function runCssSanitizePass(css) {
    let cleaned = stripCssComments(css);
    cleaned = decodeCssEscapes(cleaned);
    cleaned = stripAtImportRules(cleaned);
    cleaned = stripAtFontFaceRules(cleaned);
    cleaned = sanitizeCssFunctionUrlCalls(cleaned);
    cleaned = stripDangerousCssTokens(cleaned);
    return cleaned;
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
 * Validates and normalizes `url(...)` calls inside a normalized `<funciri>` presentation attribute.
 * Fails closed (`null`) on any non-fragment `url(...)`, `image-set(...)`, or unclosed function call.
 * @param {string} normalizedValue Normalized presentation attribute value.
 * @returns {string | null}
 */
function sanitizePresentationUrlCalls(normalizedValue) {
    const lower = normalizedValue.toLowerCase();
    /** @type {Array<string>} */
    const segments = [];
    let cursor = 0;
    let index = 0;

    while (index < normalizedValue.length) {
        const matched = matchCssUrlFunctionAt(lower, index);
        if (matched === null) {
            index += 1;
            continue;
        }
        if (matched.kind !== "url") {
            return null;
        }
        const closeIndex = findCssClosingParen(normalizedValue, matched.openParenIndex + 1);
        if (closeIndex === -1) {
            return null;
        }
        const rawTarget = normalizedValue.slice(matched.openParenIndex + 1, closeIndex).trim();
        const unquoted = stripMatchingQuotes(rawTarget).trim();
        if (!SAFE_CSS_FRAGMENT_PATTERN.test(unquoted)) {
            return null;
        }
        segments.push(normalizedValue.slice(cursor, index), `url(${unquoted})`);
        cursor = closeIndex + 1;
        index = cursor;
    }
    if (cursor < normalizedValue.length) {
        segments.push(normalizedValue.slice(cursor));
    }
    return segments.join("");
}

/**
 * Advances `startIndex` past contiguous ASCII CSS whitespace characters.
 * @param {string} text Source string.
 * @param {number} startIndex Initial cursor index.
 * @returns {number}
 */
function skipCssWhitespace(text, startIndex) {
    let cursor = startIndex;
    while (cursor < text.length && isCssWhitespace(text[cursor])) {
        cursor += 1;
    }
    return cursor;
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
        const character = css[index];
        if (quote.length > 0) {
            ({ nextIndex: index, quote } = consumeQuotedCssCharacter(css, index, quote, output));
            continue;
        }
        if (character === "/" && css[index + 1] === "*") {
            const closeIndex = css.indexOf("*/", index + 2);
            if (closeIndex === -1) {
                break;
            }
            index = closeIndex + 2;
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
 * Strips legacy script-capable CSS tokens (`expression(`, `-moz-binding`, `behavior:`, `javascript:`, `vbscript:`).
 * @param {string} css Input CSS string.
 * @returns {string}
 */
function stripDangerousCssTokens(css) {
    let current = css;
    for (const token of DANGEROUS_CSS_TOKENS) {
        current = replaceCaseInsensitiveLiteral(current, token, "");
    }
    return current;
}
