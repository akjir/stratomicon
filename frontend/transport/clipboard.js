// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure clipboard payload validation matching `stratomicon-app`'s `validate_clipboard_text`
 * wire contract without allocating temporary encoded buffers.
 */

export const MAX_CLIPBOARD_TEXT_BYTES = 1_048_576;

/**
 * Validates a clipboard text payload against type, NUL-byte, unpaired UTF-16 surrogate, and
 * `1 MiB` UTF-8 byte limits matching `stratomicon-app`'s `validate_clipboard_text` contract
 * without allocating temporary encoded buffers.
 * @param {unknown} text Candidate clipboard payload.
 * @returns {{ code: null, message: null, ok: true } | { code: "clipboard_text_too_large" | "invalid_clipboard_text", message: string, ok: false }}
 */
export function validateClipboardText(text) {
    if (typeof text !== "string") {
        return {
            code: "invalid_clipboard_text",
            message: "Clipboard text must be a string.",
            ok: false,
        };
    }
    if (text.length > MAX_CLIPBOARD_TEXT_BYTES) {
        return {
            code: "clipboard_text_too_large",
            message: "Clipboard text exceeds the maximum allowed size.",
            ok: false,
        };
    }
    const scanOutcome = scanClipboardUtf8Bytes(text);
    if (scanOutcome === -1) {
        return {
            code: "invalid_clipboard_text",
            message: "Clipboard text contains unsupported NUL characters.",
            ok: false,
        };
    }
    if (scanOutcome === -2) {
        return {
            code: "invalid_clipboard_text",
            message: "Clipboard text contains invalid Unicode surrogate characters.",
            ok: false,
        };
    }
    if (scanOutcome === -3) {
        return {
            code: "clipboard_text_too_large",
            message: "Clipboard text exceeds the maximum allowed size.",
            ok: false,
        };
    }
    return { code: null, message: null, ok: true };
}

/**
 * Returns true when `text` has a valid UTF-16 low surrogate at `index`.
 * @param {string} text Input string.
 * @param {number} index Candidate code-unit offset.
 * @returns {boolean}
 */
function hasLowSurrogateAt(text, index) {
    return index < text.length && isLowSurrogate(text.charCodeAt(index));
}

/**
 * Returns true when `codeUnit` is a UTF-16 low surrogate (`0xdc00..0xdfff`).
 * @param {number} codeUnit UTF-16 code unit value.
 * @returns {boolean}
 */
function isLowSurrogate(codeUnit) {
    return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/**
 * Counts UTF-8 byte length in a single zero-allocation pass while rejecting embedded NUL bytes
 * (`-1`), unpaired UTF-16 surrogates (`-2`), and payloads exceeding `MAX_CLIPBOARD_TEXT_BYTES` (`-3`).
 * @param {string} text Candidate clipboard string.
 * @returns {number} UTF-8 byte count on success, or negative error code (`-1`, `-2`, `-3`).
 */
function scanClipboardUtf8Bytes(text) {
    let utf8Bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const codeUnit = text.charCodeAt(index);
        if (codeUnit === 0) {
            return -1;
        }
        const isHighSurrogate = codeUnit >= 0xd800 && codeUnit <= 0xdbff;
        if (isHighSurrogate && !hasLowSurrogateAt(text, index + 1)) {
            return -2;
        }
        if (!isHighSurrogate && isLowSurrogate(codeUnit)) {
            return -2;
        }
        if (isHighSurrogate) {
            utf8Bytes += 4;
            index += 1;
        } else {
            utf8Bytes += codeUnit <= 0x7f ? 1 : codeUnit <= 0x7ff ? 2 : 3;
        }
        if (utf8Bytes > MAX_CLIPBOARD_TEXT_BYTES) {
            return -3;
        }
    }
    return utf8Bytes;
}
