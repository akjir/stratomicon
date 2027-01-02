// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, zero-DOM SubRip (`.srt`) byte decoding and sanitized single-pass `O(N)` WebVTT conversion
 * helpers for `app-media`.
 */

export const MAX_SRT_CUES = 20_000;
export const MAX_SUBTITLE_FILE_BYTES = 2 * 1024 * 1024;

const ALLOWED_VTT_INLINE_TAGS = Object.freeze(new Set(["b", "/b", "i", "/i", "u", "/u"]));
const LINE_BREAK_PATTERN = /\r\n?/g;
const SAFE_HTML_ENTITY_PATTERN = /^&(?:amp|gt|lt|nbsp|quot|#[0-9]{1,7}|#x[0-9a-fA-F]{1,6});/;
const UTF8_FATAL_DECODER = createCachedTextDecoder("utf-8", { fatal: true });
const UTF16_BE_DECODER = createCachedTextDecoder("utf-16be");
const UTF16_LE_DECODER = createCachedTextDecoder("utf-16le");
const WINDOWS_1252_DECODER = createCachedTextDecoder("windows-1252");
const WINDOWS_1252_HIGH_TABLE = Object.freeze([
    "\u20AC",
    "\u0081",
    "\u201A",
    "\u0192",
    "\u201E",
    "\u2026",
    "\u2020",
    "\u2021",
    "\u02C6",
    "\u2030",
    "\u0160",
    "\u2039",
    "\u0152",
    "\u008D",
    "\u017D",
    "\u008F",
    "\u0090",
    "\u2018",
    "\u2019",
    "\u201C",
    "\u201D",
    "\u2022",
    "\u2013",
    "\u2014",
    "\u02DC",
    "\u2122",
    "\u0161",
    "\u203A",
    "\u0153",
    "\u009D",
    "\u017E",
    "\u0178",
]);

/**
 * Converts SubRip (`.srt`) text into sanitized canonical `WEBVTT` in a single `O(N)` pass.
 * Enforces `MAX_SUBTITLE_FILE_BYTES` length and `MAX_SRT_CUES` cue bounds, preserves only safe
 * WebVTT inline tags (`<b>`, `<i>`, `<u>`), strips `<font>` and ASS `{\...}` overrides, escapes
 * raw HTML/entities/`-->`, and skips malformed or inverted timestamps.
 * @param {string} rawText Decoded `.srt` text payload.
 * @returns {{ cueCount: number, truncated: boolean, vttText: string }}
 */
export function convertSrtToWebVtt(rawText) {
    if (
        typeof rawText !== "string" ||
        rawText.length === 0 ||
        rawText.length > MAX_SUBTITLE_FILE_BYTES
    ) {
        return { cueCount: 0, truncated: false, vttText: "WEBVTT\n\n" };
    }
    const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const normalized = withoutBom.replace(LINE_BREAK_PATTERN, "\n");
    const lines = normalized.split("\n");

    /** @type {Array<string>} */
    const cues = [];
    let truncated = false;
    let lineIndex = 0;

    while (lineIndex < lines.length) {
        while (lineIndex < lines.length && lines[lineIndex].trim().length === 0) {
            lineIndex += 1;
        }
        if (lineIndex >= lines.length) {
            break;
        }

        const blockStart = lineIndex;
        while (lineIndex < lines.length && lines[lineIndex].trim().length > 0) {
            lineIndex += 1;
        }
        const blockEnd = lineIndex;

        let timingLineIndex = blockStart;
        const firstLine = lines[timingLineIndex];
        if (
            timingLineIndex + 1 < blockEnd &&
            isAsciiDigits(firstLine.trim()) &&
            firstLine.indexOf("-->") < 0
        ) {
            timingLineIndex += 1;
        }

        const timing = parseSrtTimingLine(lines[timingLineIndex]);
        if (timing === null) {
            continue;
        }

        /** @type {Array<string>} */
        const payloadLines = [];
        for (let payloadIndex = timingLineIndex + 1; payloadIndex < blockEnd; payloadIndex += 1) {
            const sanitized = sanitizeSrtCueLine(lines[payloadIndex]);
            if (sanitized.length > 0) {
                payloadLines.push(sanitized);
            }
        }
        if (payloadLines.length === 0) {
            continue;
        }

        if (cues.length >= MAX_SRT_CUES) {
            truncated = true;
            break;
        }
        cues.push(`${timing.startText} --> ${timing.endText}\n${payloadLines.join("\n")}`);
    }

    const vttText = cues.length > 0 ? `WEBVTT\n\n${cues.join("\n\n")}\n` : "WEBVTT\n\n";
    return {
        cueCount: cues.length,
        truncated,
        vttText,
    };
}

/**
 * Decodes raw subtitle file bytes supporting UTF-8 BOM, UTF-16 LE/BE BOM, strict UTF-8, and
 * Windows-1252/Latin-1 fallback while rejecting oversized (`> 2 MiB`) and NUL-byte binary payloads.
 * @param {Uint8Array} bytes Raw subtitle bytes.
 * @returns {{ encoding: string | null, errorCode: string | null, text: string | null }}
 */
export function decodeSubtitleBytes(bytes) {
    if (!(bytes instanceof Uint8Array)) {
        return { encoding: null, errorCode: "invalid_input", text: null };
    }
    if (bytes.byteLength > MAX_SUBTITLE_FILE_BYTES) {
        return { encoding: null, errorCode: "too_large", text: null };
    }
    if (bytes.byteLength === 0) {
        return { encoding: "utf-8", errorCode: null, text: "" };
    }

    if (
        bytes.byteLength >= 3 &&
        bytes[0] === 0xef &&
        bytes[1] === 0xbb &&
        bytes[2] === 0xbf
    ) {
        const body = bytes.subarray(3);
        if (body.includes(0x00)) {
            return { encoding: null, errorCode: "binary_nul", text: null };
        }
        return decodeUtf8OrWindows1252(body);
    }

    if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        const text = decodeUtf16Bytes(bytes.subarray(2), true);
        if (text.includes("\u0000")) {
            return { encoding: null, errorCode: "binary_nul", text: null };
        }
        return { encoding: "utf-16le", errorCode: null, text };
    }

    if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        const text = decodeUtf16Bytes(bytes.subarray(2), false);
        if (text.includes("\u0000")) {
            return { encoding: null, errorCode: "binary_nul", text: null };
        }
        return { encoding: "utf-16be", errorCode: null, text };
    }

    if (bytes.includes(0x00)) {
        return { encoding: null, errorCode: "binary_nul", text: null };
    }

    return decodeUtf8OrWindows1252(bytes);
}

/**
 * Constructs a reusable `TextDecoder` when supported by the runtime ICU data, or returns `null`.
 * @param {string} label Encoding label.
 * @param {{ fatal?: boolean }} [decoderOptions] Optional decoder options.
 * @returns {TextDecoder | null}
 */
function createCachedTextDecoder(label, decoderOptions = undefined) {
    if (typeof TextDecoder !== "function") {
        return null;
    }
    try {
        return new TextDecoder(label, decoderOptions);
    } catch {
        return null;
    }
}

/**
 * Decodes UTF-16 LE or BE byte sequences with a pure JS fallback when ICU decoders are absent.
 * @param {Uint8Array} bytes Payload bytes following the 2-byte BOM.
 * @param {boolean} littleEndian True for UTF-16LE, false for UTF-16BE.
 * @returns {string}
 */
function decodeUtf16Bytes(bytes, littleEndian) {
    const decoder = littleEndian ? UTF16_LE_DECODER : UTF16_BE_DECODER;
    if (decoder !== null) {
        try {
            return decoder.decode(bytes);
        } catch {
            // Fall back to deterministic byte-pair decoding below.
        }
    }
    const pairCount = Math.floor(bytes.byteLength / 2);
    /** @type {Array<string>} */
    const chunks = [];
    for (let index = 0; index < pairCount; index += 1) {
        const offset = index * 2;
        const codeUnit = littleEndian
            ? bytes[offset] | (bytes[offset + 1] << 8)
            : (bytes[offset] << 8) | bytes[offset + 1];
        chunks.push(String.fromCharCode(codeUnit));
    }
    return chunks.join("");
}

/**
 * Decodes strict UTF-8 bytes, falling back to Windows-1252 for legacy European `.srt` files.
 * @param {Uint8Array} bytes NUL-free subtitle bytes.
 * @returns {{ encoding: string, errorCode: null, text: string }}
 */
function decodeUtf8OrWindows1252(bytes) {
    if (UTF8_FATAL_DECODER !== null) {
        try {
            return {
                encoding: "utf-8",
                errorCode: null,
                text: UTF8_FATAL_DECODER.decode(bytes),
            };
        } catch {
            // Fall back to Windows-1252 below.
        }
    }
    return {
        encoding: "windows-1252",
        errorCode: null,
        text: decodeWindows1252Bytes(bytes),
    };
}

/**
 * Decodes Windows-1252 bytes using a cached `TextDecoder` with an exact pure JS fallback.
 * @param {Uint8Array} bytes Legacy 8-bit subtitle bytes.
 * @returns {string}
 */
function decodeWindows1252Bytes(bytes) {
    if (WINDOWS_1252_DECODER !== null) {
        try {
            return WINDOWS_1252_DECODER.decode(bytes);
        } catch {
            // Fall back to table lookup below.
        }
    }
    /** @type {Array<string>} */
    const characters = new Array(bytes.byteLength);
    for (let index = 0; index < bytes.byteLength; index += 1) {
        const byte = bytes[index];
        if (byte >= 0x80 && byte <= 0x9f) {
            characters[index] = WINDOWS_1252_HIGH_TABLE[byte - 0x80];
        } else {
            characters[index] = String.fromCharCode(byte);
        }
    }
    return characters.join("");
}

/**
 * Formats integer timestamp components into canonical WebVTT `HH:MM:SS.mmm`.
 * @param {number} hours Non-negative hour component.
 * @param {number} minutes Minute component (`0..59`).
 * @param {number} seconds Second component (`0..59`).
 * @param {number} milliseconds Millisecond component (`0..999`).
 * @returns {string}
 */
function formatWebVttTimestamp(hours, minutes, seconds, milliseconds) {
    const paddedHours = String(hours).padStart(2, "0");
    const paddedMinutes = String(minutes).padStart(2, "0");
    const paddedSeconds = String(seconds).padStart(2, "0");
    const paddedMilliseconds = String(milliseconds).padStart(3, "0");
    return `${paddedHours}:${paddedMinutes}:${paddedSeconds}.${paddedMilliseconds}`;
}

/**
 * Returns true when `value` is a non-empty ASCII decimal digit string.
 * @param {string} value Candidate line text.
 * @returns {boolean}
 */
function isAsciiDigits(value) {
    if (value.length === 0) {
        return false;
    }
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code < 0x30 || code > 0x39) {
            return false;
        }
    }
    return true;
}

/**
 * Returns true when a trimmed tag body is an SRT `<font ...>` or `</font>` formatting wrapper.
 * @param {string} rawTagBody Content between `<` and `>`.
 * @returns {boolean}
 */
function isFontTagToken(rawTagBody) {
    const lowered = rawTagBody.trim().toLowerCase();
    if (lowered === "/font" || lowered === "font") {
        return true;
    }
    if (!lowered.startsWith("font")) {
        return false;
    }
    const nextCode = lowered.charCodeAt(4);
    return nextCode === 0x20 || nextCode === 0x09 || nextCode === 0x2f;
}

/**
 * Parses one SRT timestamp token (`H+:MM:SS,mmm` or `.mmm`, 1..3 fractional digits).
 * @param {string} token Raw timestamp token.
 * @returns {{ formatted: string, totalMilliseconds: number } | null}
 */
function parseSrtTimestamp(token) {
    const trimmed = token.trim();
    const colonParts = trimmed.split(":");
    if (colonParts.length !== 3) {
        return null;
    }
    const [rawHours, rawMinutes, rawSecondsAndFraction] = colonParts;
    if (
        rawHours.length === 0 ||
        rawHours.length > 4 ||
        !isAsciiDigits(rawHours) ||
        rawMinutes.length !== 2 ||
        !isAsciiDigits(rawMinutes)
    ) {
        return null;
    }
    const commaIndex = rawSecondsAndFraction.indexOf(",");
    const dotIndex = rawSecondsAndFraction.indexOf(".");
    const separatorIndex = commaIndex >= 0 ? commaIndex : dotIndex;
    if (separatorIndex !== 2) {
        return null;
    }
    const rawSeconds = rawSecondsAndFraction.slice(0, separatorIndex);
    const rawFraction = rawSecondsAndFraction.slice(separatorIndex + 1);
    if (
        !isAsciiDigits(rawSeconds) ||
        rawFraction.length < 1 ||
        rawFraction.length > 3 ||
        !isAsciiDigits(rawFraction)
    ) {
        return null;
    }

    const hours = Number.parseInt(rawHours, 10);
    const minutes = Number.parseInt(rawMinutes, 10);
    const seconds = Number.parseInt(rawSeconds, 10);
    const milliseconds = Number.parseInt(rawFraction.padEnd(3, "0"), 10);
    if (minutes > 59 || seconds > 59 || milliseconds > 999) {
        return null;
    }
    const totalMilliseconds = ((hours * 60 + minutes) * 60 + seconds) * 1000 + milliseconds;
    return {
        formatted: formatWebVttTimestamp(hours, minutes, seconds, milliseconds),
        totalMilliseconds,
    };
}

/**
 * Parses one SRT timing line (`start --> end [optional X1:.. coordinates]`).
 * @param {string} rawLine Candidate timing line.
 * @returns {{ endText: string, startText: string } | null}
 */
function parseSrtTimingLine(rawLine) {
    const arrowIndex = rawLine.indexOf("-->");
    if (arrowIndex < 0) {
        return null;
    }
    const startToken = rawLine.slice(0, arrowIndex).trim();
    const afterArrow = rawLine.slice(arrowIndex + 3).trim();
    if (startToken.length === 0 || afterArrow.length === 0) {
        return null;
    }
    let endTokenStop = 0;
    while (
        endTokenStop < afterArrow.length &&
        afterArrow.charCodeAt(endTokenStop) !== 0x20 &&
        afterArrow.charCodeAt(endTokenStop) !== 0x09
    ) {
        endTokenStop += 1;
    }
    const endToken = afterArrow.slice(0, endTokenStop);
    const startParsed = parseSrtTimestamp(startToken);
    const endParsed = parseSrtTimestamp(endToken);
    if (
        startParsed === null ||
        endParsed === null ||
        endParsed.totalMilliseconds < startParsed.totalMilliseconds
    ) {
        return null;
    }
    return {
        endText: endParsed.formatted,
        startText: startParsed.formatted,
    };
}

/**
 * Sanitizes one SRT cue text line in linear time for safe WebVTT output.
 * @param {string} rawLine Raw SRT payload line.
 * @returns {string}
 */
function sanitizeSrtCueLine(rawLine) {
    const cleaned = stripAssOverrideTags(rawLine);
    let output = "";
    let cursor = 0;

    while (cursor < cleaned.length) {
        const currentChar = cleaned[cursor];
        if (currentChar === "<") {
            const closeIndex = cleaned.indexOf(">", cursor + 1);
            if (closeIndex > cursor + 1) {
                const tagBody = cleaned.slice(cursor + 1, closeIndex);
                const normalizedTag = tagBody.trim().toLowerCase();
                if (ALLOWED_VTT_INLINE_TAGS.has(normalizedTag)) {
                    output += `<${normalizedTag}>`;
                    cursor = closeIndex + 1;
                    continue;
                }
                if (isFontTagToken(tagBody)) {
                    cursor = closeIndex + 1;
                    continue;
                }
            }
            output += "&lt;";
            cursor += 1;
            continue;
        }
        if (currentChar === ">") {
            output += "&gt;";
            cursor += 1;
            continue;
        }
        if (currentChar === "&") {
            const entityMatch = SAFE_HTML_ENTITY_PATTERN.exec(cleaned.slice(cursor, cursor + 16));
            if (entityMatch !== null) {
                output += entityMatch[0];
                cursor += entityMatch[0].length;
                continue;
            }
            output += "&amp;";
            cursor += 1;
            continue;
        }
        output += currentChar;
        cursor += 1;
    }

    return output;
}

/**
 * Strips ASS/SSA `{\...}` inline override tags in a single linear pass.
 * @param {string} rawLine Input subtitle line.
 * @returns {string}
 */
function stripAssOverrideTags(rawLine) {
    if (!rawLine.includes("{\\")) {
        return rawLine;
    }
    let output = "";
    let cursor = 0;
    while (cursor < rawLine.length) {
        if (rawLine[cursor] === "{" && rawLine[cursor + 1] === "\\") {
            const closeBrace = rawLine.indexOf("}", cursor + 2);
            if (closeBrace > cursor + 1) {
                cursor = closeBrace + 1;
                continue;
            }
        }
        output += rawLine[cursor];
        cursor += 1;
    }
    return output;
}
