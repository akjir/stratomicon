// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, transport-agnostic managed full-resolution media URL pool (`context.files.createMediaUrlPool`)
 * shared between Core plugins and sandboxed external iframes. Resolves direct vault/system URLs
 * with Base64 `Blob` URL fallback, RFC 4648 decoding, monotonic revocation, and `trimMemory`/abort
 * cleanup so viewer plugins never duplicate Blob lifecycle plumbing.
 */

const ALLOWED_DIRECT_URL_PREFIXES = Object.freeze([
    "asset://",
    "blob:",
    "http://",
    "https://",
    "stratomicon-plugin://",
]);
const BASE64_LOOKUP = buildBase64LookupTable();
const DEFAULT_MAX_ACTIVE_BLOB_URLS = 64;
const DEFAULT_MIME_BY_EXTENSION = Object.freeze({
    ".3gp": "video/3gpp",
    ".apng": "image/apng",
    ".avi": "video/x-msvideo",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".mp4": "video/mp4",
    ".mpeg": "video/mpeg",
    ".mpg": "video/mpeg",
    ".ogv": "video/ogg",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".rm": "application/vnd.rn-realmedia",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".webm": "video/webm",
    ".webp": "image/webp",
    ".wmv": "video/x-ms-wmv",
});
const FORBIDDEN_ACTIVE_MIME_TYPES = new Set([
    "application/ecmascript",
    "application/javascript",
    "application/x-javascript",
    "application/xhtml+xml",
    "application/xml",
    "image/svg+xml",
    "text/ecmascript",
    "text/html",
    "text/javascript",
    "text/xml",
]);
const LARGE_BASE64_DECODE_THRESHOLD_CHARS = 1_048_576;
const MAX_ACTIVE_BLOB_URLS = 256;
const MAX_BASE64_CHARS = 134_217_728;
const MAX_CACHE_BUST_TOKEN_CHARS = 128;
const MIN_ACTIVE_BLOB_URLS = 4;
const WHITESPACE_PATTERN = /\s/;

/**
 * Creates a leak-safe media URL pool tracking owned `blob:` URLs across vault and read-only
 * host-granted desktop system files with automatic `trimMemory()` and `AbortSignal` revocation.
 * @param {{
 *   globalObject?: any,
 *   isContextDisposed?: (() => boolean) | null,
 *   lifecycleSignal?: AbortSignal | null,
 *   poolOptions?: PluginMediaUrlPoolOptions,
 *   readVaultFileBase64?: ((relativePath: string) => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *   registerCleanup?: ((fn: () => void) => void) | null,
 *   resolveVaultFileUrl?: ((relativePath: string) => string | null) | null,
 *   unregisterCleanup?: ((fn: () => void) => void) | null,
 * }} deps Pool runtime dependencies.
 * @returns {Readonly<PluginMediaUrlPool>}
 */
export function createPluginMediaUrlPool(deps) {
    const {
        globalObject = globalThis,
        isContextDisposed = null,
        lifecycleSignal = null,
        poolOptions = {},
        readVaultFileBase64 = null,
        registerCleanup = null,
        resolveVaultFileUrl = null,
        unregisterCleanup = null,
    } = deps;
    const callerSignal = poolOptions?.signal ?? null;
    const rawMaxEntries = poolOptions?.maxEntries;
    const maxActiveBlobUrls =
        typeof rawMaxEntries === "number" && Number.isFinite(rawMaxEntries)
            ? Math.min(MAX_ACTIVE_BLOB_URLS, Math.max(MIN_ACTIVE_BLOB_URLS, Math.floor(rawMaxEntries)))
            : DEFAULT_MAX_ACTIVE_BLOB_URLS;
    /** @type {Set<string>} */
    const activeBlobUrls = new Set();
    let disposed =
        Boolean(lifecycleSignal?.aborted) ||
        Boolean(callerSignal?.aborted) ||
        (isContextDisposed !== null && isContextDisposed());

    const isDead = () =>
        disposed ||
        Boolean(lifecycleSignal?.aborted) ||
        Boolean(callerSignal?.aborted) ||
        (isContextDisposed !== null && isContextDisposed());

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL ?? globalThis?.URL
    );

    const revokeTrackedBlobUrl = (blobUrl) => {
        if (!activeBlobUrls.has(blobUrl)) {
            return;
        }
        activeBlobUrls.delete(blobUrl);
        try {
            urlBridge?.revokeObjectURL?.(blobUrl);
        } catch {
            // Ignore already-revoked object URLs during teardown.
        }
    };

    const trimMemory = () => {
        for (const blobUrl of [...activeBlobUrls]) {
            revokeTrackedBlobUrl(blobUrl);
        }
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        trimMemory();
        unregisterCleanup?.(dispose);
        if (lifecycleSignal && typeof lifecycleSignal.removeEventListener === "function") {
            lifecycleSignal.removeEventListener("abort", dispose);
        }
        if (callerSignal && typeof callerSignal.removeEventListener === "function") {
            callerSignal.removeEventListener("abort", dispose);
        }
    };

    if (!disposed) {
        registerCleanup?.(dispose);
        if (lifecycleSignal && typeof lifecycleSignal.addEventListener === "function") {
            lifecycleSignal.addEventListener("abort", dispose, { once: true });
        }
        if (callerSignal && typeof callerSignal.addEventListener === "function") {
            callerSignal.addEventListener("abort", dispose, { once: true });
        }
    }

    const resolveDirectUrl = (source, cacheBustToken) => {
        if (!source || typeof source !== "object") {
            return null;
        }
        if (source.kind === "system") {
            const rawUrl = typeof source.fileUrl === "string" ? source.fileUrl.trim() : "";
            return isAllowedDirectMediaUrl(rawUrl)
                ? appendCacheBust(rawUrl, cacheBustToken)
                : null;
        }
        if (source.kind === "vault" && typeof resolveVaultFileUrl === "function") {
            const relPath =
                typeof source.relativePath === "string" ? source.relativePath.trim() : "";
            if (relPath.length === 0) {
                return null;
            }
            const rawUrl = resolveVaultFileUrl(relPath);
            if (typeof rawUrl === "string" && isAllowedDirectMediaUrl(rawUrl.trim())) {
                return appendCacheBust(rawUrl.trim(), cacheBustToken);
            }
        }
        return null;
    };

    const acquireFromBlob = async (source, fallbackMimeType) => {
        if (isDead()) {
            return null;
        }
        /** @type {{ bytesBase64?: string, mimeType?: string } | null} */
        let payload = null;
        if (source?.kind === "system") {
            if (typeof source.readBase64 === "function") {
                payload = await source.readBase64();
            }
        } else if (
            source?.kind === "vault" &&
            typeof source.relativePath === "string" &&
            source.relativePath.trim().length > 0 &&
            typeof readVaultFileBase64 === "function"
        ) {
            payload = await readVaultFileBase64(source.relativePath.trim());
        }
        if (isDead()) {
            return null;
        }
        const rawBase64 = typeof payload?.bytesBase64 === "string" ? payload.bytesBase64 : "";
        if (rawBase64.length === 0) {
            return null;
        }
        const maxBase64Bytes =
            typeof source?.maxBase64Bytes === "number" &&
            Number.isFinite(source.maxBase64Bytes) &&
            source.maxBase64Bytes >= 0
                ? source.maxBase64Bytes
                : null;
        if (maxBase64Bytes !== null) {
            const maxChars = Math.ceil((maxBase64Bytes * 4) / 3) + 4;
            const compactLength = WHITESPACE_PATTERN.test(rawBase64)
                ? rawBase64.replace(/\s+/g, "").length
                : rawBase64.length;
            if (compactLength > maxChars) {
                return null;
            }
        }
        const bytes = decodeBase64ToBytes(rawBase64, globalObject);
        const BlobCtor = /** @type {typeof Blob | undefined} */ (
            globalObject?.Blob ?? globalThis?.Blob
        );
        const createObjectURL = urlBridge?.createObjectURL;
        if (
            bytes === null ||
            (maxBase64Bytes !== null && bytes.byteLength > maxBase64Bytes) ||
            typeof BlobCtor !== "function" ||
            typeof createObjectURL !== "function"
        ) {
            return null;
        }
        let mimeType;
        if (typeof source?.validateDecodedBytes === "function") {
            const validatedMime = source.validateDecodedBytes(
                bytes,
                typeof payload?.mimeType === "string" ? payload.mimeType : null
            );
            if (typeof validatedMime !== "string" || validatedMime.trim().length === 0) {
                return null;
            }
            const normalizedValidated = validatedMime.split(";")[0].trim().toLowerCase();
            if (
                normalizedValidated.length === 0 ||
                (FORBIDDEN_ACTIVE_MIME_TYPES.has(normalizedValidated) &&
                    normalizedValidated !== "image/svg+xml")
            ) {
                return null;
            }
            mimeType = normalizedValidated;
        } else {
            mimeType = resolveMimeType(payload?.mimeType, source, fallbackMimeType);
        }
        const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: mimeType });
        const blobUrl = createObjectURL.call(urlBridge, blob);
        if (isDead()) {
            try {
                urlBridge?.revokeObjectURL?.(blobUrl);
            } catch {
                // Ignore teardown race revocation errors.
            }
            return null;
        }
        while (activeBlobUrls.size >= maxActiveBlobUrls) {
            const oldestBlobUrl = activeBlobUrls.values().next().value;
            if (typeof oldestBlobUrl !== "string") {
                break;
            }
            revokeTrackedBlobUrl(oldestBlobUrl);
        }
        activeBlobUrls.add(blobUrl);
        let released = false;
        return Object.freeze({
            isBlob: true,
            mimeType,
            release() {
                if (released) {
                    return;
                }
                released = true;
                revokeTrackedBlobUrl(blobUrl);
            },
            url: blobUrl,
        });
    };

    const acquire = async (source, options = {}) => {
        if (isDead()) {
            return null;
        }
        const cacheBustToken = normalizeCacheBust(options?.cacheBustToken);
        const preferBlob = options?.preferBlob === true;
        const fallbackMimeType =
            typeof options?.mimeType === "string" && options.mimeType.trim().length > 0
                ? options.mimeType.trim()
                : null;
        if (!preferBlob) {
            const directUrl = resolveDirectUrl(source, cacheBustToken);
            if (directUrl !== null) {
                return Object.freeze({
                    isBlob: false,
                    mimeType: resolveMimeType(null, source, fallbackMimeType),
                    release() {},
                    url: directUrl,
                });
            }
        }
        return acquireFromBlob(source, fallbackMimeType);
    };

    return Object.freeze({
        acquire,
        acquireBlobFallback: (source, options = {}) =>
            acquireFromBlob(
                source,
                typeof options?.mimeType === "string" ? options.mimeType.trim() : null
            ),
        dispose,
        getStats: () =>
            Object.freeze({
                activeBlobUrls: activeBlobUrls.size,
                maxActiveBlobUrls,
            }),
        trimMemory,
    });
}

/**
 * Decodes standard RFC 4648 base64 into a `Uint8Array` across browsers and Node runtimes.
 * @param {string} base64Content Standard base64 string.
 * @param {any} [globalObject] Optional runtime global providing `atob`.
 * @returns {Uint8Array | null}
 */
export function decodeBase64ToBytes(base64Content, globalObject = globalThis) {
    if (typeof base64Content !== "string" || base64Content.length > MAX_BASE64_CHARS) {
        return null;
    }
    const compact = WHITESPACE_PATTERN.test(base64Content)
        ? base64Content.replace(/\s+/g, "")
        : base64Content;
    if (compact.length > MAX_BASE64_CHARS) {
        return null;
    }
    if (compact.length === 0) {
        return new Uint8Array(0);
    }
    if (
        compact.length <= LARGE_BASE64_DECODE_THRESHOLD_CHARS &&
        typeof globalObject?.atob === "function"
    ) {
        try {
            const binary = globalObject.atob(compact);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) {
                bytes[index] = binary.charCodeAt(index);
            }
            return bytes;
        } catch {
            return null;
        }
    }
    return decodeBase64Pure(compact);
}

/**
 * Appends an optional cache-bust query parameter onto a direct URL (skipping `blob:`/`data:`).
 * @param {string} rawUrl Base URL.
 * @param {string | number | null} token Cache-bust token.
 * @returns {string}
 */
function appendCacheBust(rawUrl, token) {
    if (token === null || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
        return rawUrl;
    }
    const sep = rawUrl.includes("?") ? "&" : "?";
    return `${rawUrl}${sep}v=${encodeURIComponent(String(token))}`;
}

/**
 * Builds the 128-entry ASCII lookup table for pure RFC 4648 Base64 decoding.
 * @returns {Int8Array}
 */
function buildBase64LookupTable() {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const table = new Int8Array(128).fill(-1);
    for (let index = 0; index < alphabet.length; index += 1) {
        table[alphabet.charCodeAt(index)] = index;
    }
    return table;
}

/**
 * Pure RFC 4648 Base64 decoder used in environments without `atob`.
 * @param {string} compact Whitespace-stripped base64 string.
 * @returns {Uint8Array | null}
 */
function decodeBase64Pure(compact) {
    if (compact.length % 4 !== 0) {
        return null;
    }
    let padding = 0;
    if (compact.endsWith("==")) {
        padding = 2;
    } else if (compact.endsWith("=")) {
        padding = 1;
    }
    const outputLength = (compact.length / 4) * 3 - padding;
    const output = new Uint8Array(outputLength);
    let outIndex = 0;

    for (let index = 0; index < compact.length; index += 4) {
        const c0 = compact.charCodeAt(index);
        const c1 = compact.charCodeAt(index + 1);
        const c2 = compact.charCodeAt(index + 2);
        const c3 = compact.charCodeAt(index + 3);
        const v0 = c0 < 128 ? BASE64_LOOKUP[c0] : -1;
        const v1 = c1 < 128 ? BASE64_LOOKUP[c1] : -1;
        const isPad2 = c2 === 61 && index + 4 === compact.length && c3 === 61;
        const isPad3 = c3 === 61 && index + 4 === compact.length;
        const v2 = isPad2 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2] : -1;
        const v3 = isPad3 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3] : -1;
        if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
            return null;
        }
        const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
        if (outIndex < outputLength) {
            output[outIndex++] = (triple >> 16) & 0xff;
        }
        if (outIndex < outputLength) {
            output[outIndex++] = (triple >> 8) & 0xff;
        }
        if (outIndex < outputLength) {
            output[outIndex++] = triple & 0xff;
        }
    }
    return output;
}

/**
 * Returns true when `rawUrl` uses an allowed safe media URL scheme or same-origin relative path.
 * @param {string} rawUrl Trimmed candidate URL.
 * @returns {boolean}
 */
function isAllowedDirectMediaUrl(rawUrl) {
    if (rawUrl.length === 0) {
        return false;
    }
    if (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) {
        return true;
    }
    const lower = rawUrl.toLowerCase();
    for (const prefix of ALLOWED_DIRECT_URL_PREFIXES) {
        if (lower.startsWith(prefix)) {
            return true;
        }
    }
    return false;
}

/**
 * Normalizes an optional cache-bust token string or finite number.
 * @param {unknown} rawToken Candidate token.
 * @returns {string | number | null}
 */
function normalizeCacheBust(rawToken) {
    if (typeof rawToken === "number" && Number.isFinite(rawToken)) {
        return rawToken;
    }
    if (typeof rawToken === "string") {
        const trimmed = rawToken.trim();
        if (trimmed.length > 0 && trimmed.length <= MAX_CACHE_BUST_TOKEN_CHARS) {
            return trimmed;
        }
    }
    return null;
}

/**
 * Infers a safe MIME type from payload metadata, source metadata, or file extension.
 * @param {unknown} payloadMime MIME from base64 response.
 * @param {any} source Media source descriptor.
 * @param {string | null} fallbackMime Caller fallback MIME.
 * @returns {string}
 */
function resolveMimeType(payloadMime, source, fallbackMime) {
    for (const candidate of [payloadMime, source?.mimeType, fallbackMime]) {
        if (typeof candidate === "string" && candidate.trim().length > 0) {
            const normalized = candidate.split(";")[0].trim().toLowerCase();
            if (normalized.length > 0 && !FORBIDDEN_ACTIVE_MIME_TYPES.has(normalized)) {
                return normalized;
            }
        }
    }
    const pathHint = String(
        source?.kind === "vault"
            ? (source?.relativePath ?? "")
            : (source?.fileName ?? source?.displayPath ?? "")
    ).toLowerCase();
    const dotIndex = pathHint.lastIndexOf(".");
    if (dotIndex >= 0) {
        const ext = pathHint.slice(dotIndex);
        if (Object.hasOwn(DEFAULT_MIME_BY_EXTENSION, ext)) {
            return DEFAULT_MIME_BY_EXTENSION[ext];
        }
    }
    return "application/octet-stream";
}
