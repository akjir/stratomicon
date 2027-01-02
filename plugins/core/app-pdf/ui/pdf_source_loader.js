// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Managed vault and host-granted system PDF iframe URL resolver, `bytesBase64` Blob fallback,
 * binary byte reader, and `trimPluginMemory` / `visibilitychange` lifecycle registry shared across
 * the multi-window `app-pdf:viewer` Tile Window and the embedded `<stratomicon-pdf-viewer>` fallback.
 */

import {
    MAX_VAULT_BINARY_BYTES,
    PDF_MIME_TYPE,
    decodeBase64ToBytes,
    extractSafePdfErrorCode,
    hasPdfMagicHeader,
    isWithinPdfBase64Cap,
} from "./pdf_model.js";

/**
 * @typedef {"lazy" | "workspace"} PdfLoaderScope
 * @typedef {{
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   kind: "system",
 *   mimeType?: string,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 * }} SystemPdfLoaderSource
 * @typedef {{ kind: "vault", relativePath: string } | SystemPdfLoaderSource} ManagedPdfSource
 * @typedef {{
 *   dispose: () => void,
 *   restoreIfTrimmed: () => void,
 *   scope: PdfLoaderScope,
 *   trimMemory: () => void,
 * }} ManagedPdfEntry
 */

/** @type {Set<ManagedPdfEntry>} */
const ACTIVE_MANAGED_LOADERS = new Set();

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const MAX_PDF_SOURCE_URL_LENGTH = 4096;
const RAW_FILE_API_PREFIX = "/api/files/raw/";
const URL_SCHEME_PATTERN = /^([a-z][a-z0-9+.-]{0,31}):/i;

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Creates a leak-safe PDF source controller managing iframe URL resolution, managed
 * `context.files.createMediaUrlPool` Blob fallback, `about:blank` teardown, `trimPluginMemory`,
 * and automatic `visibilitychange` recovery (with a standalone fallback for bare unit-test mocks).
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   documentObject?: Document | null,
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   log?: Readonly<PluginLogApi> | null,
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onError?: (message: string, errorCode?: string) => void,
 *   onSourceReady?: (sourceUrl: string | null) => void,
 *   onTrimmed?: () => void,
 *   scope?: PdfLoaderScope,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedPdfLoader(options) {
    const canRestore = typeof options.canRestore === "function" ? options.canRestore : null;
    const globalObject = options.globalObject ?? globalThis;
    const ownerDocument = options.documentObject ?? globalObject?.document ?? null;
    const scope = options.scope === "workspace" ? "workspace" : "lazy";
    const ownedMediaPool =
        !options.mediaUrlPool && typeof options.files?.createMediaUrlPool === "function"
            ? options.files.createMediaUrlPool({ signal: options.signal ?? null })
            : null;
    const mediaPool = options.mediaUrlPool ?? ownedMediaPool;

    /** @type {string | null} */
    let activeBlobUrl = null;
    /** @type {Readonly<PluginMediaUrlHandle> | null} */
    let activeMediaHandle = null;
    /** @type {ManagedPdfSource | null} */
    let currentSource = null;
    let disposed = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    let trimmed = false;
    let visibilityRetained = false;

    const detachVisibility = () => {
        if (visibilityRetained) {
            visibilityRetained = false;
            releaseVisibilityListener(ownerDocument);
        }
    };

    const attachVisibility = () => {
        if (!visibilityRetained) {
            visibilityRetained = true;
            retainVisibilityListener(ownerDocument);
        }
    };

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL ?? globalThis.URL
    );

    const releaseActiveMediaHandle = () => {
        if (activeMediaHandle === null) {
            return;
        }
        const handleToRelease = activeMediaHandle;
        activeMediaHandle = null;
        try {
            handleToRelease.release();
        } catch {
            // Isolate handle release errors during teardown.
        }
    };

    const revokeActiveBlobUrl = () => {
        if (activeBlobUrl === null) {
            return;
        }
        const urlToRevoke = activeBlobUrl;
        activeBlobUrl = null;
        if (typeof urlBridge?.revokeObjectURL === "function") {
            try {
                urlBridge.revokeObjectURL(urlToRevoke);
            } catch {
                // Ignore mock or already-revoked object URLs during teardown.
            }
        }
    };

    const loadErrorMessage = (source) =>
        source?.kind === "system"
            ? "Could not load this system PDF."
            : "Could not load this PDF from the vault.";

    const rejectUnsafeSourceUrl = (rawUrl, source) => {
        emitPdfLoaderLog(
            options.log,
            "warn",
            "pdf.unsafe_source_blocked",
            {
                scheme: extractSafePdfUrlScheme(rawUrl),
                sourceKind: source?.kind ?? "unknown",
            },
            "Blocked unsafe PDF preview source URL."
        );
        options.onError?.("Blocked unsafe PDF source URL.", "unsafe_source_url");
        options.onSourceReady?.(null);
    };

    const acquireFromMediaPool = async (source, loadGeneration) => {
        if (mediaPool === null) {
            return;
        }
        try {
            const pdfSafeSource = buildPdfSafeMediaPoolSource(source, globalObject);
            const handle = await mediaPool.acquireBlobFallback(pdfSafeSource, {
                mimeType: PDF_MIME_TYPE,
            });
            if (disposed || trimmed || loadGeneration !== generation) {
                handle?.release();
                return;
            }
            if (handle === null || typeof handle.url !== "string" || handle.url.length === 0) {
                options.onSourceReady?.(null);
                return;
            }
            if (handle.mimeType !== PDF_MIME_TYPE) {
                handle.release();
                options.onError?.(loadErrorMessage(source), "mime_mismatch");
                options.onSourceReady?.(null);
                return;
            }
            if (!isSafePdfSourceUrl(handle.url, globalObject)) {
                handle.release();
                rejectUnsafeSourceUrl(handle.url, source);
                return;
            }
            releaseActiveMediaHandle();
            revokeActiveBlobUrl();
            activeMediaHandle = handle;
            options.onSourceReady?.(handle.url);
        } catch (error) {
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            const detail =
                error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : loadErrorMessage(source);
            options.onError?.(detail, extractSafePdfErrorCode(error, "source_load_failed"));
            options.onSourceReady?.(null);
        }
    };

    const loadFromBase64Fallback = async (source, loadGeneration) => {
        try {
            const rawBase64 = await readSourceBase64(options.transport, source);
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            if (rawBase64 === null || rawBase64.length === 0) {
                options.onSourceReady?.(null);
                return;
            }
            if (!isWithinPdfBase64Cap(rawBase64, MAX_VAULT_BINARY_BYTES)) {
                emitPdfLoaderLog(
                    options.log,
                    "warn",
                    "pdf.fallback_size_limit",
                    {
                        code: "base64_size_limit",
                        limitBytes: MAX_VAULT_BINARY_BYTES,
                        sourceKind: source.kind,
                    },
                    "Skipped PDF Base64 Blob fallback because payload exceeds 32 MiB limit."
                );
                options.onError?.(
                    "PDF exceeds the 32 MiB binary file limit.",
                    "base64_size_limit"
                );
                options.onSourceReady?.(null);
                return;
            }
            const bytes = decodeBase64ToBytes(rawBase64, globalObject);
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            if (bytes === null || !hasPdfMagicHeader(bytes)) {
                emitPdfLoaderLog(
                    options.log,
                    "warn",
                    "pdf.invalid_magic_header",
                    {
                        code: "invalid_pdf_header",
                        sourceKind: source.kind,
                    },
                    "Blocked non-PDF payload before creating a Blob preview URL."
                );
                options.onError?.(
                    "File does not have a valid PDF header.",
                    "invalid_pdf_header"
                );
                options.onSourceReady?.(null);
                return;
            }
            const BlobCtor = /** @type {typeof Blob | undefined} */ (
                globalObject?.Blob ?? globalThis.Blob
            );
            const createObjectURL = urlBridge?.createObjectURL;
            if (typeof BlobCtor !== "function" || typeof createObjectURL !== "function") {
                options.onSourceReady?.(null);
                return;
            }
            revokeActiveBlobUrl();
            const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: PDF_MIME_TYPE });
            const blobUrl = createObjectURL(blob);
            if (disposed || trimmed || loadGeneration !== generation) {
                if (typeof urlBridge?.revokeObjectURL === "function") {
                    urlBridge.revokeObjectURL(blobUrl);
                }
                return;
            }
            if (!isSafePdfSourceUrl(blobUrl, globalObject)) {
                if (typeof urlBridge?.revokeObjectURL === "function") {
                    urlBridge.revokeObjectURL(blobUrl);
                }
                rejectUnsafeSourceUrl(blobUrl, source);
                return;
            }
            activeBlobUrl = blobUrl;
            options.onSourceReady?.(blobUrl);
        } catch (error) {
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            const detail =
                error instanceof Error && error.message.trim().length > 0
                    ? error.message.trim()
                    : loadErrorMessage(source);
            options.onError?.(detail, extractSafePdfErrorCode(error, "source_load_failed"));
            options.onSourceReady?.(null);
        }
    };

    /**
     * Loads a vault-relative path or host-granted system PDF descriptor, cancelling any prior
     * in-flight request.
     * @param {string | SystemPdfLoaderSource | null | undefined} source Vault path or system descriptor.
     * @param {{ cacheBustToken?: string | number | null }} [loadOptions] Optional reload cache token.
     */
    const load = (source, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        generation += 1;
        const loadGeneration = generation;
        currentSource = normalizeManagedPdfSource(source);
        lastCacheBustToken = loadOptions.cacheBustToken ?? null;
        trimmed = false;
        detachVisibility();
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();

        if (currentSource === null) {
            options.onSourceReady?.(null);
            return;
        }

        const directUrl =
            currentSource.kind === "system"
                ? appendCacheBustQuery(currentSource.fileUrl, lastCacheBustToken)
                : resolveDirectVaultPdfUrl(
                      options.transport,
                      currentSource.relativePath,
                      lastCacheBustToken
                  );
        if (directUrl !== null) {
            if (!isSafePdfSourceUrl(directUrl, globalObject)) {
                rejectUnsafeSourceUrl(directUrl, currentSource);
                return;
            }
            options.onSourceReady?.(directUrl);
            return;
        }

        if (mediaPool !== null) {
            void acquireFromMediaPool(currentSource, loadGeneration);
            return;
        }

        void loadFromBase64Fallback(currentSource, loadGeneration);
    };

    const trimMemory = () => {
        if (disposed || currentSource === null) {
            releaseActiveMediaHandle();
            ownedMediaPool?.trimMemory();
            revokeActiveBlobUrl();
            return;
        }
        generation += 1;
        trimmed = true;
        releaseActiveMediaHandle();
        ownedMediaPool?.trimMemory();
        revokeActiveBlobUrl();
        options.onTrimmed?.();
        attachVisibility();
    };

    const unload = () => {
        if (disposed) {
            return;
        }
        generation += 1;
        currentSource = null;
        lastCacheBustToken = null;
        trimmed = false;
        detachVisibility();
        releaseActiveMediaHandle();
        ownedMediaPool?.trimMemory();
        revokeActiveBlobUrl();
        options.onTrimmed?.();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentSource === null) {
            return;
        }
        if (canRestore !== null && !canRestore()) {
            return;
        }
        const sourceToRestore =
            currentSource.kind === "vault" ? currentSource.relativePath : currentSource;
        load(sourceToRestore, { cacheBustToken: lastCacheBustToken });
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        generation += 1;
        trimmed = false;
        ACTIVE_MANAGED_LOADERS.delete(registryEntry);
        detachVisibility();
        releaseActiveMediaHandle();
        ownedMediaPool?.dispose();
        revokeActiveBlobUrl();
        options.onTrimmed?.();
    };

    /** @type {ManagedPdfEntry} */
    const registryEntry = { dispose, restoreIfTrimmed, scope, trimMemory };
    ACTIVE_MANAGED_LOADERS.add(registryEntry);

    return {
        dispose,
        getActiveBlobUrl: () => (activeMediaHandle?.isBlob ? activeMediaHandle.url : activeBlobUrl),
        isTrimmed: () => trimmed,
        load,
        restoreIfTrimmed,
        trimMemory,
        unload,
    };
}

/**
 * Disposes managed PDF loaders matching `scopeFilter` (or all loaders when omitted).
 * @param {PdfLoaderScope | null} [scopeFilter] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllPdfLoaders(scopeFilter = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scopeFilter === null || entry.scope === scopeFilter) {
            entry.dispose();
        }
    }
}

/**
 * Extracts a sanitized URL scheme token for security diagnostics without leaking hostnames,
 * credentials, or local filesystem paths.
 * @param {unknown} rawUrl Candidate source URL.
 * @returns {string}
 */
export function extractSafePdfUrlScheme(rawUrl) {
    if (typeof rawUrl !== "string") {
        return "invalid";
    }
    const candidate = rawUrl.trim();
    if (candidate.length === 0) {
        return "empty";
    }
    if (candidate.startsWith("//")) {
        return "protocol_relative";
    }
    if (candidate.startsWith("/")) {
        return "relative";
    }
    const match = URL_SCHEME_PATTERN.exec(candidate);
    return match ? match[1].toLowerCase() : "unknown";
}

/**
 * Validates that a PDF iframe `src` URL matches the strict allowlist:
 * `stratomicon-plugin://`, `blob:`, same-origin `/api/files/raw/`, or loopback `/api/files/raw/`.
 * Rejects control characters, backslashes, protocol-relative hosts, path traversal outside
 * `/api/files/raw/`, embedded credentials, `javascript:`, `data:`, `file:`, and remote origins.
 * @param {unknown} rawUrl Candidate iframe source URL.
 * @param {StratomiconGlobalObject} [globalObject] Optional realm providing `location.origin`.
 * @returns {rawUrl is string}
 */
export function isSafePdfSourceUrl(rawUrl, globalObject = globalThis) {
    if (typeof rawUrl !== "string") {
        return false;
    }
    const candidate = rawUrl.trim();
    if (candidate.length === 0 || candidate.length > MAX_PDF_SOURCE_URL_LENGTH) {
        return false;
    }
    for (let index = 0; index < candidate.length; index += 1) {
        const code = candidate.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f || code === 0x5c) {
            return false;
        }
    }
    if (candidate.startsWith("/")) {
        if (candidate.startsWith("//")) {
            return false;
        }
        try {
            const parsedRelative = new URL(candidate, "http://127.0.0.1");
            return (
                parsedRelative.pathname.startsWith(RAW_FILE_API_PREFIX) &&
                parsedRelative.pathname.length > RAW_FILE_API_PREFIX.length
            );
        } catch {
            return false;
        }
    }
    try {
        const parsed = new URL(candidate);
        if (parsed.username.length > 0 || parsed.password.length > 0) {
            return false;
        }
        if (parsed.protocol === "stratomicon-plugin:") {
            const normalizedPath = parsed.pathname;
            return (
                candidate.slice(0, 21).toLowerCase() === "stratomicon-plugin://" &&
                parsed.hostname.toLowerCase() === "localhost" &&
                ((normalizedPath.startsWith("/vault/") && normalizedPath.length > 7) ||
                    (normalizedPath.startsWith("/system-file/") && normalizedPath.length > 13))
            );
        }
        if (parsed.protocol === "blob:") {
            return parsed.pathname.length > 0;
        }
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            const lowerHost = parsed.hostname.toLowerCase();
            if (lowerHost === "stratomicon-plugin.localhost") {
                return (
                    (parsed.pathname.startsWith("/vault/") && parsed.pathname.length > 7) ||
                    (parsed.pathname.startsWith("/system-file/") && parsed.pathname.length > 13)
                );
            }
            if (
                !parsed.pathname.startsWith(RAW_FILE_API_PREFIX) ||
                parsed.pathname.length <= RAW_FILE_API_PREFIX.length
            ) {
                return false;
            }
            return (
                LOOPBACK_HOSTNAMES.has(lowerHost) ||
                isSameOriginHttpUrl(parsed, globalObject)
            );
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * Reads a vault PDF file's raw binary bytes via `readVaultFileBase64` or `transport.call`.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative PDF path.
 * @param {StratomiconGlobalObject} [globalObject] Optional realm providing `atob`.
 * @returns {Promise<Uint8Array<ArrayBuffer> | null>}
 */
export async function readVaultPdfBytes(transport, relativePath, globalObject = globalThis) {
    /** @type {{ bytesBase64?: string } | null} */
    let binaryFile = null;
    if (typeof transport?.readVaultFileBase64 === "function") {
        binaryFile = /** @type {any} */ (await transport.readVaultFileBase64(relativePath));
    } else if (typeof transport?.call === "function") {
        binaryFile = /** @type {any} */ (
            await transport.call("read_vault_file_base64", { relativePath })
        );
    }
    const rawBase64 = typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
    if (
        rawBase64 === null ||
        rawBase64.length === 0 ||
        !isWithinPdfBase64Cap(rawBase64, MAX_VAULT_BINARY_BYTES)
    ) {
        return null;
    }
    return decodeBase64ToBytes(rawBase64, globalObject);
}

/**
 * Resolves a direct vault PDF URL (`stratomicon-plugin://` or `/api/files/raw/`) with optional
 * cache-busting query token on reload.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative PDF path.
 * @param {string | number | null} [cacheBustToken] Optional cache-busting reload token.
 * @returns {string | null}
 */
export function resolveDirectVaultPdfUrl(transport, relativePath, cacheBustToken = null) {
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultFileUrl(relativePath);
    return appendCacheBustQuery(baseUrl, cacheBustToken);
}

/**
 * Reclaims active PDF iframe sources and Blob URLs across all live PDF views.
 */
export function trimAllPdfMemory() {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        entry.trimMemory();
    }
}

/**
 * Appends an optional `?v=` cache-busting query parameter to a non-empty trusted PDF URL.
 * @param {string | null | undefined} baseUrl Trusted PDF URL.
 * @param {string | number | null} [cacheBustToken] Optional reload cache token.
 * @returns {string | null}
 */
function appendCacheBustQuery(baseUrl, cacheBustToken = null) {
    if (typeof baseUrl !== "string" || baseUrl.length === 0) {
        return null;
    }
    if (cacheBustToken === null || cacheBustToken === undefined) {
        return baseUrl;
    }
    const separator = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${separator}v=${encodeURIComponent(String(cacheBustToken))}`;
}

/**
 * Sanitizes a vault or system PDF source before passing it to `PluginMediaUrlPool` so system
 * `readBase64()` responses enforce size caps, `%PDF-` magic header bytes, and `application/pdf`.
 * @param {ManagedPdfSource} source Normalized PDF source.
 * @param {StratomiconGlobalObject} globalObject Optional realm providing `atob`.
 * @returns {PluginMediaUrlSource}
 */
function buildPdfSafeMediaPoolSource(source, globalObject) {
    const validateDecodedBytes = (bytes) => (hasPdfMagicHeader(bytes) ? PDF_MIME_TYPE : null);
    if (source.kind === "system") {
        return {
            displayPath: source.displayPath,
            fileName: source.fileName,
            fileUrl: source.fileUrl,
            kind: "system",
            maxBase64Bytes: MAX_VAULT_BINARY_BYTES,
            mimeType: PDF_MIME_TYPE,
            readBase64:
                typeof source.readBase64 === "function"
                    ? async () => {
                          const payload = await source.readBase64();
                          if (
                              !payload ||
                              typeof payload.bytesBase64 !== "string" ||
                              payload.bytesBase64.length === 0 ||
                              !isWithinPdfBase64Cap(payload.bytesBase64, MAX_VAULT_BINARY_BYTES)
                          ) {
                              return null;
                          }
                          const prefix = payload.bytesBase64
                              .slice(0, 32)
                              .replace(/\s+/g, "")
                              .slice(0, 8);
                          const prefixBytes =
                              prefix.length >= 8 ? decodeBase64ToBytes(prefix, globalObject) : null;
                          if (!hasPdfMagicHeader(prefixBytes)) {
                              return null;
                          }
                          return {
                              bytesBase64: payload.bytesBase64,
                              mimeType: PDF_MIME_TYPE,
                          };
                      }
                    : null,
            validateDecodedBytes,
        };
    }
    return {
        kind: "vault",
        maxBase64Bytes: MAX_VAULT_BINARY_BYTES,
        mimeType: PDF_MIME_TYPE,
        relativePath: source.relativePath,
        validateDecodedBytes,
    };
}

/**
 * Reads raw Base64 text for a vault or system PDF source without decoding upfront.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Active transport.
 * @param {ManagedPdfSource} source Normalized PDF source.
 * @returns {Promise<string | null>}
 */
async function readSourceBase64(transport, source) {
    /** @type {{ bytesBase64?: string } | null} */
    let binaryFile = null;
    if (source.kind === "system") {
        binaryFile = typeof source.readBase64 === "function" ? await source.readBase64() : null;
    } else if (typeof transport?.readVaultFileBase64 === "function") {
        binaryFile = /** @type {any} */ (await transport.readVaultFileBase64(source.relativePath));
    } else if (typeof transport?.call === "function") {
        binaryFile = /** @type {any} */ (
            await transport.call("read_vault_file_base64", { relativePath: source.relativePath })
        );
    }
    return typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
}

/**
 * Emits a structured PDF loader diagnostic safely without disrupting preview recovery.
 * @param {Readonly<PluginLogApi> | null | undefined} log Scoped plugin log API.
 * @param {"error" | "info" | "warn"} level Severity level.
 * @param {string} event Event name.
 * @param {Record<string, unknown>} fields Sanitized scalar metadata.
 * @param {string} message Human summary.
 */
function emitPdfLoaderLog(log, level, event, fields, message) {
    const emitter = log?.[level];
    if (typeof emitter !== "function") {
        return;
    }
    try {
        void Promise.resolve(emitter.call(log, event, fields, message)).catch(() => {});
    } catch {
        // Isolate logging errors from PDF preview loading.
    }
}

/**
 * Returns true when `parsed` matches the active HTTP(S) `location.origin` of `globalObject`.
 * @param {URL} parsed Parsed candidate HTTP(S) URL.
 * @param {StratomiconGlobalObject} globalObject Realm providing `location.origin`.
 * @returns {boolean}
 */
function isSameOriginHttpUrl(parsed, globalObject) {
    const rawOrigin = /** @type {{ location?: { origin?: unknown } } | null | undefined} */ (
        globalObject
    )?.location?.origin;
    if (typeof rawOrigin !== "string" || rawOrigin.length === 0 || rawOrigin === "null") {
        return false;
    }
    try {
        const locationUrl = new URL(rawOrigin);
        if (locationUrl.protocol !== "http:" && locationUrl.protocol !== "https:") {
            return false;
        }
        return parsed.origin === locationUrl.origin;
    } catch {
        return false;
    }
}

/**
 * Normalizes a vault-relative path string or host-granted system PDF descriptor.
 * @param {string | SystemPdfLoaderSource | null | undefined} rawSource Candidate loader source.
 * @returns {ManagedPdfSource | null}
 */
function normalizeManagedPdfSource(rawSource) {
    if (typeof rawSource === "string") {
        const trimmedPath = rawSource.trim();
        return trimmedPath.length > 0 ? { kind: "vault", relativePath: trimmedPath } : null;
    }
    if (rawSource && typeof rawSource === "object" && rawSource.kind === "system") {
        const fileUrl =
            typeof rawSource.fileUrl === "string" && rawSource.fileUrl.length > 0
                ? rawSource.fileUrl
                : null;
        const readBase64 = typeof rawSource.readBase64 === "function" ? rawSource.readBase64 : null;
        if (fileUrl === null && readBase64 === null) {
            return null;
        }
        return {
            displayPath: typeof rawSource.displayPath === "string" ? rawSource.displayPath : "",
            fileName: typeof rawSource.fileName === "string" ? rawSource.fileName : "",
            fileUrl,
            kind: "system",
            mimeType: typeof rawSource.mimeType === "string" ? rawSource.mimeType : "",
            readBase64,
        };
    }
    return null;
}

/**
 * Decrements the per-document `visibilitychange` reference count and detaches the listener at zero.
 * @param {Document | null} documentObject Owning document.
 */
function releaseVisibilityListener(documentObject) {
    if (!documentObject) {
        return;
    }
    const record = VISIBILITY_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (!record) {
        return;
    }
    record.count -= 1;
    if (record.count <= 0) {
        VISIBILITY_LISTENERS_BY_DOCUMENT.delete(documentObject);
        record.cleanup();
    }
}

/**
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed PDF frames.
 * @param {Document | null} documentObject Owning document.
 */
function retainVisibilityListener(documentObject) {
    if (!documentObject || typeof documentObject.addEventListener !== "function") {
        return;
    }
    const existing = VISIBILITY_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (existing) {
        existing.count += 1;
        return;
    }
    const handleVisibilityChange = () => {
        if (documentObject.visibilityState === "visible") {
            for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
                entry.restoreIfTrimmed();
            }
        }
    };
    documentObject.addEventListener("visibilitychange", handleVisibilityChange);
    VISIBILITY_LISTENERS_BY_DOCUMENT.set(documentObject, {
        cleanup: () => documentObject.removeEventListener("visibilitychange", handleVisibilityChange),
        count: 1,
    });
}
