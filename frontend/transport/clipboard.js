// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure clipboard payload validation matching `stratomicon-app`'s `validate_clipboard_text`
 * and `validate_clipboard_file_paths` wire contracts without allocating temporary encoded buffers.
 */

export const MAX_CLIPBOARD_PATHS = 256;
export const MAX_CLIPBOARD_PATH_BYTES = 4096;
export const MAX_CLIPBOARD_TEXT_BYTES = 1_048_576;

const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[/\\]/;

/**
 * Validates a local file-path list for native OS file-list clipboard writes matching
 * `stratomicon-app`'s `validate_clipboard_file_paths` contract (`1..=256` non-empty local
 * absolute paths, `<= 4096` UTF-8 bytes each, no NUL/C0/DEL/C1/BiDi controls, unpaired UTF-16
 * surrogates, or `..` traversal).
 * @param {unknown} paths Candidate local filesystem path list.
 * @returns {{ code: null, message: null, ok: true } | { code: "invalid_clipboard_files", message: string, ok: false }}
 */
export function validateClipboardFilePaths(paths) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_CLIPBOARD_PATHS) {
        return {
            code: "invalid_clipboard_files",
            message: "Clipboard file paths must contain between 1 and 256 valid local paths.",
            ok: false,
        };
    }
    for (const candidate of paths) {
        if (typeof candidate !== "string" || candidate.trim().length === 0) {
            return {
                code: "invalid_clipboard_files",
                message: "Clipboard file paths must be non-empty strings.",
                ok: false,
            };
        }
        if (
            scanClipboardPathUtf8Bytes(candidate) < 0 ||
            !isSupportedClipboardLocalPath(candidate) ||
            hasParentTraversalSegment(candidate)
        ) {
            return {
                code: "invalid_clipboard_files",
                message:
                    "Clipboard file paths must be valid absolute local paths without control characters or traversal.",
                ok: false,
            };
        }
    }
    return { code: null, message: null, ok: true };
}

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
 * Returns true when `path` contains any `..` segment across `/` or `\` separators.
 * @param {string} path Candidate path string.
 * @returns {boolean}
 */
function hasParentTraversalSegment(path) {
    let segmentStart = 0;
    for (let index = 0; index <= path.length; index += 1) {
        const isBoundary =
            index === path.length || path.charCodeAt(index) === 47 || path.charCodeAt(index) === 92;
        if (!isBoundary) {
            continue;
        }
        if (
            index - segmentStart === 2 &&
            path.charCodeAt(segmentStart) === 46 &&
            path.charCodeAt(segmentStart + 1) === 46
        ) {
            return true;
        }
        segmentStart = index + 1;
    }
    return false;
}

/**
 * Returns true when `codeUnit` is a forbidden C0/DEL/C1 control or Unicode BiDi override scalar.
 * @param {number} codeUnit UTF-16 code unit value.
 * @returns {boolean}
 */
function isForbiddenControlOrBidiCodeUnit(codeUnit) {
    return (
        codeUnit <= 0x1f ||
        (codeUnit >= 0x7f && codeUnit <= 0x9f) ||
        codeUnit === 0x061c ||
        codeUnit === 0x200e ||
        codeUnit === 0x200f ||
        (codeUnit >= 0x202a && codeUnit <= 0x202e) ||
        (codeUnit >= 0x2066 && codeUnit <= 0x2069)
    );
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
 * Returns true when `path` starts with a local POSIX root, Windows drive root, or clean Windows
 * verbatim drive prefix (`\\?\X:\...`) without network UNC or NT device/pipe namespaces.
 * @param {string} path Candidate path string.
 * @returns {boolean}
 */
function isSupportedClipboardLocalPath(path) {
    if (path.startsWith("/")) {
        return !path.startsWith("//") && !path.startsWith("/\\");
    }
    if (WINDOWS_DRIVE_PREFIX_PATTERN.test(path)) {
        return true;
    }
    if (path.startsWith("\\\\?\\")) {
        const tail = path.slice(4);
        return (
            !tail.includes("/") &&
            tail.length >= 3 &&
            ((tail.charCodeAt(0) >= 65 && tail.charCodeAt(0) <= 90) ||
                (tail.charCodeAt(0) >= 97 && tail.charCodeAt(0) <= 122)) &&
            tail.charCodeAt(1) === 58 &&
            tail.charCodeAt(2) === 92
        );
    }
    return false;
}

/**
 * Counts UTF-8 byte length of a local path in one pass while rejecting C0/DEL/C1/BiDi controls,
 * unpaired UTF-16 surrogates, and paths exceeding `MAX_CLIPBOARD_PATH_BYTES`.
 * @param {string} path Candidate path string.
 * @returns {number} UTF-8 byte count on success, or negative error code on rejection.
 */
function scanClipboardPathUtf8Bytes(path) {
    if (path.length > MAX_CLIPBOARD_PATH_BYTES) {
        return -3;
    }
    let utf8Bytes = 0;
    for (let index = 0; index < path.length; index += 1) {
        const codeUnit = path.charCodeAt(index);
        if (isForbiddenControlOrBidiCodeUnit(codeUnit)) {
            return -1;
        }
        const isHighSurrogate = codeUnit >= 0xd800 && codeUnit <= 0xdbff;
        if (isHighSurrogate && !hasLowSurrogateAt(path, index + 1)) {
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
        if (utf8Bytes > MAX_CLIPBOARD_PATH_BYTES) {
            return -3;
        }
    }
    return utf8Bytes;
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
