// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared pure security and bounds helpers for `app-media`:
 * strict local media URL allowlisting, Base64 pre-decode size caps, MIME allowlisting with
 * magic-byte verification (blocking disguised HTML/SVG active content), safe `<video>` CORS
 * gating, and bounded `<canvas>` export dimensions.
 */

import {
    MAX_MEDIA_BLOB_FALLBACK_BYTES,
    extractLowercaseExtension,
    mimeTypeForMediaPath,
} from "./media_model.js";

export const MAX_COMPANION_SUBTITLE_TRACKS = 16;
export const MAX_MEDIA_BASE64_BYTES = MAX_MEDIA_BLOB_FALLBACK_BYTES;
export const MAX_MEDIA_CANVAS_DIMENSION = 8192;
export const MAX_MEDIA_CANVAS_PIXELS = 33_554_432;
export const MAX_MEDIA_URL_LENGTH = 4096;

const DISALLOWED_HTML_PREFIX_PATTERN = /<!doctype\s+html|<html\b|<head\b|<body\b/i;
const LOOPBACK_HOSTNAMES = Object.freeze(new Set(["127.0.0.1", "::1", "[::1]", "localhost"]));
const MAX_SVG_PREFIX_SNIFF_BYTES = 512;
const SAFE_AUDIO_MIME_TYPES = Object.freeze(
    new Set([
        "audio/aac",
        "audio/flac",
        "audio/mp4",
        "audio/mpeg",
        "audio/ogg",
        "audio/opus",
        "audio/wav",
        "audio/webm",
        "audio/x-m4a",
        "audio/x-wav",
    ])
);
const SAFE_RASTER_IMAGE_MIME_TYPES = Object.freeze(
    new Set([
        "image/avif",
        "image/bmp",
        "image/gif",
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/x-icon",
    ])
);
const SAFE_VIDEO_MIME_TYPES = Object.freeze(
    new Set([
        "application/vnd.rn-realmedia",
        "video/3gp",
        "video/3gpp",
        "video/mp4",
        "video/mpeg",
        "video/ogg",
        "video/quicktime",
        "video/vnd.avi",
        "video/vnd.rn-realvideo",
        "video/webm",
        "video/x-m4v",
        "video/x-matroska",
        "video/x-ms-asf",
        "video/x-ms-wmv",
        "video/x-msvideo",
    ])
);
const SVG_ROOT_OPEN_PATTERN = /^<svg(?:[\s/>]|$)/i;

/**
 * Returns true when a video URL supports `crossOrigin = "anonymous"` safely without breaking
 * Linux WebKitGTK loopback GStreamer streaming (`GET`/`HEAD` only, zero `OPTIONS` preflight).
 * Enables CORS for relative same-origin paths (`/`), `blob:` URLs, and Tauri custom protocol
 * URLs (`stratomicon-plugin://localhost/...`, `http(s)://stratomicon-plugin.localhost/...`).
 * @param {unknown} rawUrl Validated video source URL.
 * @returns {boolean}
 */
export function canUseAnonymousCrossOriginForVideoUrl(rawUrl) {
    if (!isSafeLocalMediaUrl(rawUrl)) {
        return false;
    }
    const candidate = rawUrl.trim();
    if (candidate.startsWith("/")) {
        return !candidate.startsWith("//");
    }
    if (candidate.slice(0, 5).toLowerCase() === "blob:") {
        return true;
    }
    try {
        const parsed = new URL(candidate);
        if (parsed.protocol === "blob:" || parsed.protocol === "stratomicon-plugin:") {
            return true;
        }
        return (
            (parsed.protocol === "http:" || parsed.protocol === "https:") &&
            parsed.hostname.toLowerCase() === "stratomicon-plugin.localhost"
        );
    } catch {
        return false;
    }
}

/**
 * Clamps `<canvas>` export dimensions proportionally to hard dimension and pixel-count caps
 * (`8192` px max edge, `33_554_432` px max area ~= `128 MiB` RGBA). Returns `null` on invalid
 * (`<= 0` or non-finite) dimensions.
 * @param {number} width Raw source width in pixels.
 * @param {number} height Raw source height in pixels.
 * @param {number} [maxDimension] Maximum width or height edge in pixels.
 * @param {number} [maxPixels] Maximum total pixel area (`width * height`).
 * @returns {{ clamped: boolean, height: number, width: number } | null}
 */
export function clampCanvasExportDimensions(
    width,
    height,
    maxDimension = MAX_MEDIA_CANVAS_DIMENSION,
    maxPixels = MAX_MEDIA_CANVAS_PIXELS
) {
    if (
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        !Number.isFinite(maxDimension) ||
        !Number.isFinite(maxPixels) ||
        maxDimension < 1 ||
        maxPixels < 1
    ) {
        return null;
    }
    const roundedWidth = Math.round(width);
    const roundedHeight = Math.round(height);
    if (roundedWidth <= 0 || roundedHeight <= 0) {
        return null;
    }
    const cappedDimension = Math.floor(maxDimension);
    const cappedPixels = Math.floor(maxPixels);
    let scale = 1;
    const longestEdge = Math.max(roundedWidth, roundedHeight);
    if (longestEdge > cappedDimension) {
        scale = Math.min(scale, cappedDimension / longestEdge);
    }
    const scaledPixels = roundedWidth * scale * (roundedHeight * scale);
    if (scaledPixels > cappedPixels) {
        scale = Math.min(scale, Math.sqrt(cappedPixels / (roundedWidth * roundedHeight)));
    }
    let nextWidth = Math.max(1, Math.min(cappedDimension, Math.floor(roundedWidth * scale)));
    let nextHeight = Math.max(1, Math.min(cappedDimension, Math.floor(roundedHeight * scale)));
    while (nextWidth * nextHeight > cappedPixels && (nextWidth > 1 || nextHeight > 1)) {
        if (nextWidth >= nextHeight && nextWidth > 1) {
            nextWidth -= 1;
        } else if (nextHeight > 1) {
            nextHeight -= 1;
        } else {
            break;
        }
    }
    return {
        clamped: nextWidth !== roundedWidth || nextHeight !== roundedHeight,
        height: nextHeight,
        width: nextWidth,
    };
}

/**
 * Validates that `rawUrl` matches the strict local media URL allowlist:
 * - Relative same-origin path starting with `/` (never `//`)
 * - `blob:` URL with non-empty payload
 * - `stratomicon-plugin://localhost/(vault|system-file)/...`
 * - Windows/Android Tauri `http(s)://stratomicon-plugin.localhost/(vault|system-file)/...`
 * - Loopback `http://127.0.0.1`, `http://[::1]`, `http://localhost`
 * Rejects `javascript:`, `data:`, `file:`, remote `http://`/`https://`, protocol-relative `//`,
 * backslashes, ASCII control characters, and embedded userinfo credentials.
 * @param {unknown} rawUrl Candidate media URL.
 * @returns {rawUrl is string}
 */
export function isSafeLocalMediaUrl(rawUrl) {
    if (typeof rawUrl !== "string") {
        return false;
    }
    if (rawUrl.length === 0 || rawUrl.length > MAX_MEDIA_URL_LENGTH) {
        return false;
    }
    for (let index = 0; index < rawUrl.length; index += 1) {
        const code = rawUrl.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f || code === 0x5c) {
            return false;
        }
    }
    const candidate = rawUrl.trim();
    if (candidate.length === 0) {
        return false;
    }
    if (candidate.startsWith("/")) {
        return !candidate.startsWith("//");
    }
    if (candidate.slice(0, 5).toLowerCase() === "blob:") {
        const blobBody = candidate.slice(5);
        return blobBody.length > 0 && !/\s/.test(blobBody);
    }
    try {
        const parsed = new URL(candidate);
        if (parsed.username.length > 0 || parsed.password.length > 0) {
            return false;
        }
        if (parsed.protocol === "blob:") {
            return parsed.pathname.length > 0;
        }
        if (parsed.protocol === "stratomicon-plugin:") {
            return (
                candidate.slice(0, 21).toLowerCase() === "stratomicon-plugin://" &&
                parsed.hostname.toLowerCase() === "localhost" &&
                isAllowedPluginMediaPath(parsed.pathname)
            );
        }
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            const lowerHost = parsed.hostname.toLowerCase();
            if (lowerHost === "stratomicon-plugin.localhost") {
                return isAllowedPluginMediaPath(parsed.pathname);
            }
            return parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(lowerHost);
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * Returns true when `rawMimeType` is an allowlisted non-executable raster image MIME type
 * (explicitly excluding `image/svg+xml`, `text/html`, and `application/xhtml+xml`).
 * @param {unknown} rawMimeType Candidate MIME type string.
 * @returns {boolean}
 */
export function isSafeRasterArtworkMime(rawMimeType) {
    return SAFE_RASTER_IMAGE_MIME_TYPES.has(normalizeMimeEssence(rawMimeType));
}

/**
 * Checks whether a Base64 string's character length fits within `maxBytes` BEFORE decoding,
 * preventing oversized IPC/system payloads from bypassing missing or zero `sizeBytes` metadata.
 * @param {unknown} rawBase64 Candidate Base64 text.
 * @param {number} [maxBytes] Maximum decoded binary byte ceiling.
 * @returns {boolean}
 */
export function isWithinBase64ByteCap(rawBase64, maxBytes = MAX_MEDIA_BASE64_BYTES) {
    if (typeof rawBase64 !== "string" || !Number.isFinite(maxBytes) || maxBytes < 0) {
        return false;
    }
    const maxBase64Chars = Math.ceil((maxBytes * 4) / 3) + 4;
    return rawBase64.length <= maxBase64Chars;
}

/**
 * Resolves an allowlisted `Blob` MIME type for `"image"`, `"video"`, or `"audio"` fallback URLs,
 * rejecting active HTML/XHTML types and verifying magic bytes when image bytes are available so
 * disguised HTML payloads can never become executable `image/svg+xml` or `text/html` `blob:` URLs.
 * @param {"audio" | "image" | "video"} mediaKind Target media category.
 * @param {unknown} rawMimeType Declared MIME type from transport or system grant.
 * @param {string} [relativePath] File path or filename for extension correlation.
 * @param {Uint8Array | null} [decodedBytes] Optional decoded payload bytes for magic-byte verification.
 * @returns {string}
 */
export function resolveSafeMediaBlobMime(
    mediaKind,
    rawMimeType,
    relativePath = "",
    decodedBytes = null
) {
    const declaredMime = normalizeMimeEssence(rawMimeType);
    const extension = extractLowercaseExtension(relativePath);
    const extensionMime = normalizeMimeEssence(mimeTypeForMediaPath(relativePath));

    if (mediaKind === "image") {
        if (decodedBytes instanceof Uint8Array) {
            const sniffedRasterMime = sniffSafeImageMagicMime(decodedBytes);
            if (sniffedRasterMime !== null) {
                return sniffedRasterMime;
            }
            if (extension === ".svg" && looksLikeSvgDocument(decodedBytes)) {
                return "image/svg+xml";
            }
            return "application/octet-stream";
        }
        if (SAFE_RASTER_IMAGE_MIME_TYPES.has(declaredMime)) {
            return declaredMime;
        }
        if (declaredMime === "image/svg+xml" && extension === ".svg") {
            return "image/svg+xml";
        }
        if (SAFE_RASTER_IMAGE_MIME_TYPES.has(extensionMime)) {
            return extensionMime;
        }
        if (extensionMime === "image/svg+xml" && extension === ".svg") {
            return "image/svg+xml";
        }
        return "application/octet-stream";
    }

    if (mediaKind === "video") {
        if (SAFE_VIDEO_MIME_TYPES.has(declaredMime)) {
            return declaredMime;
        }
        if (SAFE_VIDEO_MIME_TYPES.has(extensionMime)) {
            return extensionMime;
        }
        return "application/octet-stream";
    }

    if (mediaKind === "audio") {
        if (SAFE_AUDIO_MIME_TYPES.has(declaredMime)) {
            return declaredMime;
        }
        if (SAFE_AUDIO_MIME_TYPES.has(extensionMime)) {
            return extensionMime;
        }
        return "application/octet-stream";
    }

    return "application/octet-stream";
}

/**
 * Checks whether a `stratomicon-plugin` route pathname targets strictly `/vault/` or `/system-file/`.
 * @param {string} pathname Parsed URL pathname.
 * @returns {boolean}
 */
function isAllowedPluginMediaPath(pathname) {
    return (
        (pathname.startsWith("/vault/") && pathname.length > 7) ||
        (pathname.startsWith("/system-file/") && pathname.length > 13)
    );
}

/**
 * Verifies that leading decoded bytes look like a genuine `<svg>` document rather than HTML.
 * @param {Uint8Array} bytes Decoded image bytes.
 * @returns {boolean}
 */
function looksLikeSvgDocument(bytes) {
    if (bytes.length < 4) {
        return false;
    }
    const prefixLength = Math.min(bytes.length, MAX_SVG_PREFIX_SNIFF_BYTES);
    let startOffset = 0;
    if (prefixLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        startOffset = 3;
    }
    let text = "";
    for (let index = startOffset; index < prefixLength; index += 1) {
        const byte = bytes[index];
        if (byte === 0x00) {
            return false;
        }
        text += String.fromCharCode(byte);
    }
    if (DISALLOWED_HTML_PREFIX_PATTERN.test(text)) {
        return false;
    }
    let remaining = text.trimStart();
    for (let iteration = 0; iteration < 8; iteration += 1) {
        if (remaining.startsWith("<?")) {
            const endIndex = remaining.indexOf("?>");
            if (endIndex < 0) {
                return false;
            }
            remaining = remaining.slice(endIndex + 2).trimStart();
            continue;
        }
        if (remaining.startsWith("<!--")) {
            const endIndex = remaining.indexOf("-->");
            if (endIndex < 0) {
                return false;
            }
            remaining = remaining.slice(endIndex + 3).trimStart();
            continue;
        }
        break;
    }
    return SVG_ROOT_OPEN_PATTERN.test(remaining);
}

/**
 * Compares ASCII characters against `bytes` starting at `offset`.
 * @param {Uint8Array} bytes Source bytes.
 * @param {number} offset Start index.
 * @param {string} ascii Expected ASCII literal.
 * @returns {boolean}
 */
function matchesAsciiAt(bytes, offset, ascii) {
    if (offset < 0 || offset + ascii.length > bytes.length) {
        return false;
    }
    for (let index = 0; index < ascii.length; index += 1) {
        if (bytes[offset + index] !== ascii.charCodeAt(index)) {
            return false;
        }
    }
    return true;
}

/**
 * Normalizes a raw MIME header string to its lowercase `type/subtype` essence.
 * @param {unknown} rawMimeType Raw MIME candidate.
 * @returns {string}
 */
function normalizeMimeEssence(rawMimeType) {
    if (typeof rawMimeType !== "string") {
        return "";
    }
    const semiIndex = rawMimeType.indexOf(";");
    const essence = semiIndex >= 0 ? rawMimeType.slice(0, semiIndex) : rawMimeType;
    return essence.trim().toLowerCase();
}

/**
 * Sniffs leading magic bytes for supported non-executable raster image formats.
 * @param {Uint8Array} bytes Decoded image bytes.
 * @returns {string | null}
 */
function sniffSafeImageMagicMime(bytes) {
    if (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
    ) {
        return "image/png";
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return "image/jpeg";
    }
    if (bytes.length >= 12 && matchesAsciiAt(bytes, 0, "RIFF") && matchesAsciiAt(bytes, 8, "WEBP")) {
        return "image/webp";
    }
    if (
        bytes.length >= 6 &&
        (matchesAsciiAt(bytes, 0, "GIF87a") || matchesAsciiAt(bytes, 0, "GIF89a"))
    ) {
        return "image/gif";
    }
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
        return "image/bmp";
    }
    if (
        bytes.length >= 4 &&
        bytes[0] === 0x00 &&
        bytes[1] === 0x00 &&
        bytes[2] === 0x01 &&
        bytes[3] === 0x00
    ) {
        return "image/x-icon";
    }
    if (
        bytes.length >= 12 &&
        matchesAsciiAt(bytes, 4, "ftyp") &&
        (matchesAsciiAt(bytes, 8, "avif") || matchesAsciiAt(bytes, 8, "avis"))
    ) {
        return "image/avif";
    }
    return null;
}
