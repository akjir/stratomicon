// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Managed vault and host-granted system PDF iframe URL resolver, `bytesBase64` Blob fallback,
 * binary byte reader, and `trimPluginMemory` / `visibilitychange` lifecycle registry shared across
 * the multi-window `app-pdf:viewer` Tile Window and the embedded `<stratomicon-pdf-viewer>` fallback.
 */

import { PDF_MIME_TYPE, decodeBase64ToBytes } from "./pdf_model.js";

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
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onError?: (message: string) => void,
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

    const acquireFromMediaPool = async (source, loadGeneration) => {
        if (mediaPool === null) {
            return;
        }
        try {
            const pdfSafeSource = buildPdfSafeMediaPoolSource(source);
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
                options.onError?.(loadErrorMessage(source));
                options.onSourceReady?.(null);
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
            options.onError?.(detail);
            options.onSourceReady?.(null);
        }
    };

    const loadFromBase64Fallback = async (source, loadGeneration) => {
        try {
            let bytes = /** @type {Uint8Array<ArrayBuffer> | null} */ (null);
            if (source.kind === "system") {
                const binaryFile =
                    typeof source.readBase64 === "function" ? await source.readBase64() : null;
                const rawBase64 =
                    typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
                if (rawBase64 !== null && rawBase64.length > 0) {
                    bytes = decodeBase64ToBytes(rawBase64, globalObject);
                }
            } else {
                bytes = await readVaultPdfBytes(
                    options.transport,
                    source.relativePath,
                    globalObject
                );
            }
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            const BlobCtor = /** @type {typeof Blob | undefined} */ (
                globalObject?.Blob ?? globalThis.Blob
            );
            const createObjectURL = urlBridge?.createObjectURL;
            if (
                bytes === null ||
                typeof BlobCtor !== "function" ||
                typeof createObjectURL !== "function"
            ) {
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
            options.onError?.(detail);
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
    if (rawBase64 === null || rawBase64.length === 0) {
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
 * `readBase64()` responses can never inject a non-`application/pdf` active MIME type into an iframe.
 * @param {ManagedPdfSource} source Normalized PDF source.
 * @returns {PluginMediaUrlSource}
 */
function buildPdfSafeMediaPoolSource(source) {
    if (source.kind === "system") {
        return {
            displayPath: source.displayPath,
            fileName: source.fileName,
            fileUrl: source.fileUrl,
            kind: "system",
            mimeType: PDF_MIME_TYPE,
            readBase64:
                typeof source.readBase64 === "function"
                    ? async () => {
                          const payload = await source.readBase64();
                          if (!payload || typeof payload.bytesBase64 !== "string") {
                              return null;
                          }
                          return {
                              bytesBase64: payload.bytesBase64,
                              mimeType: PDF_MIME_TYPE,
                          };
                      }
                    : null,
        };
    }
    return {
        kind: "vault",
        mimeType: PDF_MIME_TYPE,
        relativePath: source.relativePath,
    };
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
