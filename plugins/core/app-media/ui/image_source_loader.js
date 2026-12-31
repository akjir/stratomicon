// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Full-resolution managed image source loader and `trimPluginMemory` lifecycle registry for
 * `app-media` (`<stratomicon-media-viewer>` vault and host-granted desktop `system` files).
 *
 * Resting `.nom` `app-media::image` blocks delegate downscaled thumbnails and animated raster
 * passthrough to the central `context.thumbnails` service; this loader handles full-resolution
 * direct viewing exclusively without WebView `<canvas>` downscaling.
 */

import {
    decodeBase64ToBytes,
    extractLowercaseExtension,
    mimeTypeForMediaPath,
} from "./media_model.js";

/**
 * @typedef {"lazy" | "workspace"} ImageLoaderScope
 * @typedef {{
 *   displayPath?: string,
 *   fileName?: string,
 *   fileUrl?: string | null,
 *   kind: "system",
 *   mimeType?: string,
 *   readBase64?: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 * }} SystemImageLoaderSource
 * @typedef {{ kind: "vault", relativePath: string } | SystemImageLoaderSource} ManagedImageSource
 * @typedef {{
 *   dispose: () => void,
 *   ownerDocument: Document | null,
 *   restoreIfTrimmed: () => void,
 *   restoreOnVisibilityChange: () => void,
 *   scope: ImageLoaderScope,
 *   trimMemory: () => void,
 * }} ManagedImageEntry
 */

/** @type {Set<ManagedImageEntry>} */
const ACTIVE_MANAGED_LOADERS = new Set();

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Clears any legacy preview cache state (no-op now that thumbnails are cached centrally in core).
 */
export function clearImagePreviewCache() {
    // Disposable thumbnail disk cache is owned centrally by Stratomicon core.
}

/**
 * Creates a leak-safe full-resolution image loader bound to one `<img>` element and transport scope.
 * Resolves direct `stratomicon-plugin://` or `/api/files/raw/` URLs first, delegating managed
 * Base64 `Blob` URL fallback, `trimPluginMemory()`, and teardown to `context.files.createMediaUrlPool`
 * when available (preserving a standalone fallback for bare unit-test harnesses).
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
 *   log?: Readonly<PluginLogApi> | null,
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onError?: (message: string) => void,
 *   onLoaded?: (metrics: { naturalHeight: number, naturalWidth: number }) => void,
 *   scope?: ImageLoaderScope,
 *   signal?: AbortSignal | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedImageLoader(options) {
    const canRestore = typeof options.canRestore === "function" ? options.canRestore : null;
    const globalObject = options.globalObject ?? globalThis;
    const imageElement = options.imageElement;
    const log = options.log ?? null;
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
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
    /** @type {ManagedImageSource | null} */
    let currentSource = null;
    let disposed = false;
    /** @type {string | null} */
    let expectedSrc = null;
    let fallbackAttempted = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    let trimmed = false;

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL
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
        revokeObjectUrlSafely(urlBridge, urlToRevoke);
    };

    const setImageSrc = (nextSrc) => {
        if (imageElement.crossOrigin !== "anonymous") {
            imageElement.crossOrigin = "anonymous";
        }
        expectedSrc = nextSrc;
        imageElement.src = nextSrc;
    };

    const clearImageSrc = () => {
        expectedSrc = null;
        imageElement.removeAttribute("src");
    };

    const matchesExpectedSrc = () => {
        if (expectedSrc === null) {
            return false;
        }
        const currentAttr =
            typeof imageElement.getAttribute === "function"
                ? imageElement.getAttribute("src")
                : imageElement.src;
        return currentAttr === expectedSrc || imageElement.src === expectedSrc;
    };

    const loadErrorMessage = (source) =>
        source?.kind === "system"
            ? "Could not load this system image."
            : "Could not load this image from the vault.";

    const emitLoadError = (source) => {
        const pathCandidate =
            source?.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source?.relativePath || "";
        void log?.warn?.("media.image_load_error", {
            extension: extractLowercaseExtension(pathCandidate) || ".image",
            mimeType: source !== null ? resolveBinaryMimeType(null, source) : "application/octet-stream",
            sourceKind: source?.kind ?? "unknown",
        });
        options.onError?.(loadErrorMessage(source));
    };

    const acquireFromMediaPool = async (source, loadGeneration, forceBlobFallback) => {
        if (mediaPool === null) {
            return;
        }
        const fallbackMimeType = resolveBinaryMimeType(null, source);
        const handle = forceBlobFallback
            ? await mediaPool.acquireBlobFallback(source, { mimeType: fallbackMimeType })
            : await mediaPool.acquire(source, {
                  cacheBustToken: lastCacheBustToken,
                  mimeType: fallbackMimeType,
              });
        if (disposed || trimmed || loadGeneration !== generation) {
            handle?.release();
            return;
        }
        if (handle === null || typeof handle.url !== "string" || handle.url.length === 0) {
            emitLoadError(source);
            return;
        }
        if (handle.isBlob) {
            fallbackAttempted = true;
        }
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();
        activeMediaHandle = handle;
        setImageSrc(handle.url);
    };

    const loadFromBase64Fallback = async (source, loadGeneration) => {
        const binaryFile = await readBinaryFilePayload(options.transport, source);
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        const rawBase64 =
            typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
        if (rawBase64 === null || rawBase64.length === 0) {
            emitLoadError(source);
            return;
        }
        const bytes = decodeBase64ToBytes(rawBase64, globalObject);
        const BlobCtor = /** @type {typeof Blob | undefined} */ (
            globalObject?.Blob ?? globalThis.Blob
        );
        const createObjectURL = urlBridge?.createObjectURL;
        if (
            bytes === null ||
            typeof BlobCtor !== "function" ||
            typeof createObjectURL !== "function"
        ) {
            emitLoadError(source);
            return;
        }
        const mimeType = resolveBinaryMimeType(binaryFile, source);
        const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: mimeType });
        const nextBlobUrl = createObjectURL.call(urlBridge, blob);
        if (disposed || trimmed || loadGeneration !== generation) {
            revokeObjectUrlSafely(urlBridge, nextBlobUrl);
            return;
        }
        revokeActiveBlobUrl();
        activeBlobUrl = nextBlobUrl;
        setImageSrc(nextBlobUrl);
    };

    const handleLoad = () => {
        if (disposed || trimmed || !matchesExpectedSrc()) {
            return;
        }
        options.onLoaded?.({
            naturalHeight: Number(imageElement.naturalHeight ?? 0),
            naturalWidth: Number(imageElement.naturalWidth ?? 0),
        });
    };

    const handleError = () => {
        if (disposed || trimmed || !matchesExpectedSrc()) {
            return;
        }
        const source = currentSource;
        const loadGeneration = generation;
        if (!fallbackAttempted && source !== null) {
            fallbackAttempted = true;
            const fallbackPromise =
                mediaPool !== null
                    ? acquireFromMediaPool(source, loadGeneration, true)
                    : loadFromBase64Fallback(source, loadGeneration);
            void fallbackPromise.catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    emitLoadError(source);
                }
            });
            return;
        }
        emitLoadError(source);
    };

    imageElement.addEventListener("load", handleLoad);
    imageElement.addEventListener("error", handleError);

    const load = (sourceInput, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        const normalizedSource = normalizeManagedImageSource(sourceInput);
        currentSource = normalizedSource;
        lastCacheBustToken = loadOptions?.cacheBustToken ?? null;
        trimmed = false;
        fallbackAttempted = false;
        const loadGeneration = ++generation;
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();

        if (normalizedSource === null) {
            clearImageSrc();
            return;
        }

        const directUrl = resolveDirectImageUrl(
            options.transport,
            normalizedSource,
            lastCacheBustToken
        );
        if (directUrl !== null) {
            setImageSrc(directUrl);
            return;
        }

        if (mediaPool !== null) {
            void acquireFromMediaPool(normalizedSource, loadGeneration, false).catch(() => {
                if (!disposed && !trimmed && loadGeneration === generation) {
                    emitLoadError(normalizedSource);
                }
            });
            return;
        }

        fallbackAttempted = true;
        void loadFromBase64Fallback(normalizedSource, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                emitLoadError(normalizedSource);
            }
        });
    };

    const unload = () => {
        if (disposed || trimmed) {
            return;
        }
        trimmed = true;
        generation += 1;
        releaseActiveMediaHandle();
        ownedMediaPool?.trimMemory();
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentSource === null) {
            return;
        }
        if (canRestore !== null && !canRestore()) {
            return;
        }
        load(currentSource, { cacheBustToken: lastCacheBustToken });
    };

    const restoreOnVisibilityChange = () => {
        if (imageElement.isConnected === false || imageElement.hidden === true) {
            return;
        }
        restoreIfTrimmed();
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        generation += 1;
        currentSource = null;
        releaseActiveMediaHandle();
        ownedMediaPool?.dispose();
        revokeActiveBlobUrl();
        clearImageSrc();
        imageElement.removeEventListener("load", handleLoad);
        imageElement.removeEventListener("error", handleError);
        ACTIVE_MANAGED_LOADERS.delete(entry);
        releaseVisibilityListener(ownerDocument);
    };

    /** @type {ManagedImageEntry} */
    const entry = {
        dispose,
        ownerDocument,
        restoreIfTrimmed,
        restoreOnVisibilityChange,
        scope,
        trimMemory: unload,
    };

    ACTIVE_MANAGED_LOADERS.add(entry);
    retainVisibilityListener(ownerDocument);

    return {
        dispose,
        load,
        restoreIfTrimmed,
        trimMemory: unload,
        unload,
    };
}

/**
 * Releases live managed image loaders (all scopes when `scope` is omitted or `null`).
 * @param {ImageLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllImageLoaders(scope = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scope === null || entry.scope === scope) {
            entry.dispose();
        }
    }
}

/**
 * Reclaims active Blob URLs and detached image decode buffers across live views.
 * @param {ImageLoaderScope | null} [scope] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function trimAllImageMemory(scope = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scope === null || entry.scope === scope) {
            entry.trimMemory();
        }
    }
}

/**
 * Normalizes a vault path string or host-granted system image descriptor.
 * @param {string | ManagedImageSource | null | undefined} rawSource Candidate loader source.
 * @returns {ManagedImageSource | null}
 */
function normalizeManagedImageSource(rawSource) {
    if (typeof rawSource === "string") {
        const trimmedPath = rawSource.trim();
        return trimmedPath.length > 0 ? { kind: "vault", relativePath: trimmedPath } : null;
    }
    if (rawSource && typeof rawSource === "object" && rawSource.kind === "vault") {
        const trimmedPath =
            typeof rawSource.relativePath === "string" ? rawSource.relativePath.trim() : "";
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
 * Reads bounded binary bytes for either a vault file or a host-granted system file.
 * @param {any} transport Transport adapter.
 * @param {ManagedImageSource} source Normalized image source.
 * @returns {Promise<{ bytesBase64?: string, mimeType?: string } | null>}
 */
async function readBinaryFilePayload(transport, source) {
    if (source.kind === "system") {
        return typeof source.readBase64 === "function" ? source.readBase64() : null;
    }
    if (typeof transport?.readVaultFileBase64 === "function") {
        return /** @type {any} */ (await transport.readVaultFileBase64(source.relativePath));
    }
    if (typeof transport?.call === "function") {
        return /** @type {any} */ (
            await transport.call("read_vault_file_base64", { relativePath: source.relativePath })
        );
    }
    return null;
}

/**
 * Resolves the canonical MIME type for a base64 fallback payload.
 * @param {{ mimeType?: string } | null} binaryFile Binary payload.
 * @param {ManagedImageSource} source Normalized image source.
 * @returns {string}
 */
function resolveBinaryMimeType(binaryFile, source) {
    if (typeof binaryFile?.mimeType === "string" && binaryFile.mimeType.trim().length > 0) {
        return binaryFile.mimeType.trim();
    }
    if (source.kind === "system") {
        return source.mimeType || mimeTypeForMediaPath(source.fileName || source.displayPath || "");
    }
    return mimeTypeForMediaPath(source.relativePath);
}

/**
 * Resolves a direct image URL (`stratomicon-plugin://` or `/api/files/raw/`).
 * @param {any} transport Transport adapter.
 * @param {ManagedImageSource} source Normalized image source.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null}
 */
function resolveDirectImageUrl(transport, source, cacheBustToken) {
    if (source.kind === "system") {
        return source.fileUrl ?? null;
    }
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultFileUrl(source.relativePath);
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
 * Revokes an ObjectURL safely without throwing in minimal DOM environments.
 * @param {{ revokeObjectURL?: (url: string) => void } | null | undefined} urlBridge URL bridge.
 * @param {string} blobUrl ObjectURL to revoke.
 */
function revokeObjectUrlSafely(urlBridge, blobUrl) {
    if (typeof urlBridge?.revokeObjectURL === "function") {
        try {
            urlBridge.revokeObjectURL(blobUrl);
        } catch {
            // Ignore already-revoked object URLs during teardown.
        }
    }
}

/**
 * Decrements the per-document `visibilitychange` reference count and removes the listener at zero.
 * @param {Document | null} documentObject Host document.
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
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed images cleanly.
 * @param {Document | null} documentObject Host document.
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
                if (entry.ownerDocument === documentObject) {
                    entry.restoreOnVisibilityChange();
                }
            }
        }
    };
    documentObject.addEventListener("visibilitychange", handleVisibilityChange);
    VISIBILITY_LISTENERS_BY_DOCUMENT.set(documentObject, {
        cleanup: () => documentObject.removeEventListener("visibilitychange", handleVisibilityChange),
        count: 1,
    });
}
