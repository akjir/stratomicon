// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Managed vault image URL resolver, `bytesBase64` Blob fallback, and `trimPluginMemory`
 * lifecycle registry shared across the `Image viewer` Tile Window, embedded viewer fallback,
 * and `.nom` `app-images::image` embed block.
 *
 * Security invariant: all images (including `.svg`) load exclusively through `<img>` element URLs
 * or Blob URLs and never inject raw SVG markup into the DOM.
 */

import { decodeBase64ToBytes, mimeTypeForImagePath } from "./image_model.js";

/**
 * @typedef {{
 *   blobUrl: string,
 *   cached: boolean,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   refCount: number,
 *   urlBridge: { createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined,
 * }} CachedImagePreview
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
 *   restoreIfTrimmed: () => void,
 *   scope: ImageLoaderScope,
 *   trimMemory: () => void,
 * }} ManagedImageEntry
 */

/** @type {Set<ManagedImageEntry>} */
const ACTIVE_MANAGED_LOADERS = new Set();

/** @type {WeakMap<Document, boolean>} */
const CANVAS_SUPPORT_BY_DOCUMENT = new WeakMap();

const JPEG_PREVIEW_QUALITY = 0.88;
const MAX_IMAGE_PREVIEW_CACHE_ENTRIES = 32;
const SKIP_DOWNSCALE_EXTENSIONS = new Set([".gif", ".svg"]);

/** @type {Map<string, CachedImagePreview>} */
const PREVIEW_BLOB_CACHE = new Map();

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Creates a leak-safe image source controller bound to one `<img>` element and transport scope.
 * Resolves direct `stratomicon-plugin://` or `/api/files/raw/` URLs first, optionally downscaling
 * oversized raster previews when `maxEdgePx` is configured, falling back to `readVaultFileBase64`
 * (`bytesBase64`) Blob URLs with monotonic generation cancellation and automatic
 * `trimPluginMemory()` / `visibilitychange` recovery.
 * @param {{
 *   globalObject?: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
 *   maxEdgePx?: number | null,
 *   onError?: (message: string) => void,
 *   onLoaded?: (metrics: { naturalHeight: number, naturalWidth: number }) => void,
 *   scope?: ImageLoaderScope,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Controller dependencies.
 */
export function createManagedImageLoader(options) {
    const globalObject = options.globalObject ?? globalThis;
    const imageElement = options.imageElement;
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    const scope = options.scope === "workspace" ? "workspace" : "lazy";
    const maxEdgePx =
        typeof options.maxEdgePx === "number" &&
        Number.isFinite(options.maxEdgePx) &&
        options.maxEdgePx > 0
            ? Math.round(options.maxEdgePx)
            : null;

    /** @type {string | null} */
    let activeBlobUrl = null;
    /** @type {CachedImagePreview | null} */
    let activeCachedEntry = null;
    /** @type {(() => void) | null} */
    let activeProbeCleanup = null;
    /** @type {ManagedImageSource | null} */
    let currentSource = null;
    let disposed = false;
    /** @type {string | null} */
    let expectedSrc = null;
    let fallbackAttempted = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    /** @type {{ naturalHeight: number, naturalWidth: number } | null} */
    let overrideNaturalMetrics = null;
    let trimmed = false;

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL
    );

    const clearActiveProbe = () => {
        if (activeProbeCleanup !== null) {
            const cleanup = activeProbeCleanup;
            activeProbeCleanup = null;
            cleanup();
        }
    };

    const releaseActiveCachedEntry = () => {
        if (activeCachedEntry === null) {
            return;
        }
        const entryToRelease = activeCachedEntry;
        activeCachedEntry = null;
        releaseCachedPreview(entryToRelease);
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
        expectedSrc = nextSrc;
        imageElement.src = nextSrc;
    };

    const clearImageSrc = () => {
        expectedSrc = null;
        overrideNaturalMetrics = null;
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

    const loadFromBase64Fallback = async (source, loadGeneration) => {
        const binaryFile =
            source.kind === "system"
                ? typeof source.readBase64 === "function"
                    ? await source.readBase64()
                    : null
                : await readBinaryFilePayload(options.transport, source.relativePath);
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        const rawBase64 =
            typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
        if (rawBase64 === null || rawBase64.length === 0) {
            options.onError?.(loadErrorMessage(source));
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
            options.onError?.("Could not decode binary image data in this environment.");
            return;
        }

        const fallbackPath =
            source.kind === "system"
                ? source.fileName || source.displayPath || ""
                : source.relativePath;
        const mimeType =
            typeof binaryFile?.mimeType === "string" && binaryFile.mimeType.length > 0
                ? binaryFile.mimeType
                : source.kind === "system" &&
                    typeof source.mimeType === "string" &&
                    source.mimeType.length > 0
                  ? source.mimeType
                  : mimeTypeForImagePath(fallbackPath);
        revokeActiveBlobUrl();
        const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: mimeType });
        const blobUrl = createObjectURL(blob);
        if (disposed || trimmed || loadGeneration !== generation) {
            if (typeof urlBridge?.revokeObjectURL === "function") {
                urlBridge.revokeObjectURL(blobUrl);
            }
            return;
        }
        activeBlobUrl = blobUrl;
        setImageSrc(blobUrl);
    };

    const handleImageLoad = () => {
        if (disposed || trimmed || currentSource === null || !matchesExpectedSrc()) {
            return;
        }
        const naturalWidth =
            overrideNaturalMetrics !== null
                ? overrideNaturalMetrics.naturalWidth
                : Number(imageElement.naturalWidth ?? 0);
        const naturalHeight =
            overrideNaturalMetrics !== null
                ? overrideNaturalMetrics.naturalHeight
                : Number(imageElement.naturalHeight ?? 0);
        options.onLoaded?.({
            naturalHeight,
            naturalWidth,
        });
    };

    const handleImageError = () => {
        if (disposed || trimmed || currentSource === null || !matchesExpectedSrc()) {
            return;
        }
        releaseActiveCachedEntry();
        const sourceSnapshot = currentSource;
        if (fallbackAttempted) {
            options.onError?.(loadErrorMessage(sourceSnapshot));
            return;
        }
        fallbackAttempted = true;
        const loadGeneration = generation;
        clearImageSrc();
        void loadFromBase64Fallback(sourceSnapshot, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                options.onError?.(loadErrorMessage(sourceSnapshot));
            }
        });
    };

    imageElement.addEventListener("load", handleImageLoad);
    imageElement.addEventListener("error", handleImageError);

    const loadDownscaledDirectUrl = (directUrl, relativePath, targetEdgePx, loadGeneration) => {
        if (!ownerDocument || typeof ownerDocument.createElement !== "function") {
            setImageSrc(directUrl);
            return;
        }
        const cacheKey = `${targetEdgePx}:${directUrl}`;
        const probeImage = ownerDocument.createElement("img");
        probeImage.decoding = "async";
        probeImage.crossOrigin = "anonymous";

        const cleanupProbe = () => {
            probeImage.removeEventListener("load", onProbeLoad);
            probeImage.removeEventListener("error", onProbeError);
            probeImage.removeAttribute("src");
        };

        const fallbackToDirect = () => {
            clearActiveProbe();
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            overrideNaturalMetrics = null;
            setImageSrc(directUrl);
        };

        const onProbeLoad = () => {
            if (disposed || trimmed || loadGeneration !== generation) {
                clearActiveProbe();
                return;
            }
            const naturalWidth = Number(probeImage.naturalWidth ?? 0);
            const naturalHeight = Number(probeImage.naturalHeight ?? 0);
            if (
                naturalWidth <= 0 ||
                naturalHeight <= 0 ||
                Math.max(naturalWidth, naturalHeight) <= targetEdgePx
            ) {
                fallbackToDirect();
                return;
            }
            const outputMime = resolveDownscaledOutputMime(relativePath);
            renderDownscaledCanvasBlob(
                ownerDocument,
                probeImage,
                naturalWidth,
                naturalHeight,
                targetEdgePx,
                outputMime,
                () => {
                    clearActiveProbe();
                },
                (blob) => {
                    if (disposed || trimmed || loadGeneration !== generation) {
                        return;
                    }
                    const createObjectURL = urlBridge?.createObjectURL;
                    if (!blob || typeof createObjectURL !== "function") {
                        overrideNaturalMetrics = null;
                        setImageSrc(directUrl);
                        return;
                    }
                    const existingCached = acquireCachedPreview(cacheKey);
                    if (existingCached !== null) {
                        releaseActiveCachedEntry();
                        activeCachedEntry = existingCached;
                        overrideNaturalMetrics = {
                            naturalHeight: existingCached.naturalHeight,
                            naturalWidth: existingCached.naturalWidth,
                        };
                        setImageSrc(existingCached.blobUrl);
                        return;
                    }
                    const blobUrl = createObjectURL(blob);
                    if (disposed || trimmed || loadGeneration !== generation) {
                        revokeObjectUrlSafely(urlBridge, blobUrl);
                        return;
                    }
                    const cachedEntry = putCachedPreview(
                        cacheKey,
                        blobUrl,
                        naturalWidth,
                        naturalHeight,
                        urlBridge
                    );
                    releaseActiveCachedEntry();
                    activeCachedEntry = cachedEntry;
                    overrideNaturalMetrics = { naturalHeight, naturalWidth };
                    setImageSrc(cachedEntry.blobUrl);
                }
            );
        };

        const onProbeError = () => {
            fallbackToDirect();
        };

        probeImage.addEventListener("load", onProbeLoad);
        probeImage.addEventListener("error", onProbeError);
        activeProbeCleanup = cleanupProbe;
        probeImage.src = directUrl;
    };

    /**
     * Loads a vault-relative path or host-brokered system image descriptor into the bound `<img>`,
     * cancelling any earlier in-flight request.
     * @param {string | SystemImageLoaderSource | null | undefined} source Vault path or system descriptor.
     * @param {{ cacheBustToken?: string | number | null }} [loadOptions] Optional reload cache token.
     */
    const load = (source, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        generation += 1;
        const loadGeneration = generation;
        currentSource = normalizeManagedImageSource(source);
        lastCacheBustToken = loadOptions.cacheBustToken ?? null;
        fallbackAttempted = false;
        trimmed = false;
        overrideNaturalMetrics = null;
        clearActiveProbe();
        releaseActiveCachedEntry();
        revokeActiveBlobUrl();

        if (currentSource === null) {
            clearImageSrc();
            return;
        }

        const directUrl =
            currentSource.kind === "system"
                ? appendCacheBustQuery(currentSource.fileUrl, lastCacheBustToken)
                : resolveDirectVaultImageUrl(
                      options.transport,
                      currentSource.relativePath,
                      lastCacheBustToken
                  );
        if (directUrl !== null) {
            if (maxEdgePx !== null && currentSource.kind === "vault") {
                const cacheKey = `${maxEdgePx}:${directUrl}`;
                const cachedEntry = acquireCachedPreview(cacheKey);
                if (cachedEntry !== null) {
                    activeCachedEntry = cachedEntry;
                    overrideNaturalMetrics = {
                        naturalHeight: cachedEntry.naturalHeight,
                        naturalWidth: cachedEntry.naturalWidth,
                    };
                    setImageSrc(cachedEntry.blobUrl);
                    return;
                }
                if (canDownscaleRaster(ownerDocument, urlBridge, currentSource.relativePath)) {
                    loadDownscaledDirectUrl(
                        directUrl,
                        currentSource.relativePath,
                        maxEdgePx,
                        loadGeneration
                    );
                    return;
                }
            }
            setImageSrc(directUrl);
            return;
        }

        const sourceSnapshot = currentSource;
        clearImageSrc();
        fallbackAttempted = true;
        void loadFromBase64Fallback(sourceSnapshot, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                options.onError?.(loadErrorMessage(sourceSnapshot));
            }
        });
    };

    const trimMemory = () => {
        clearActiveProbe();
        releaseActiveCachedEntry();
        if (disposed || currentSource === null) {
            revokeActiveBlobUrl();
            return;
        }
        generation += 1;
        trimmed = true;
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    const unload = () => {
        if (disposed) {
            return;
        }
        generation += 1;
        currentSource = null;
        lastCacheBustToken = null;
        trimmed = false;
        clearActiveProbe();
        releaseActiveCachedEntry();
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentSource === null) {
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
        clearActiveProbe();
        releaseActiveCachedEntry();
        ACTIVE_MANAGED_LOADERS.delete(registryEntry);
        releaseVisibilityListener(ownerDocument);
        imageElement.removeEventListener("load", handleImageLoad);
        imageElement.removeEventListener("error", handleImageError);
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    /** @type {ManagedImageEntry} */
    const registryEntry = { dispose, restoreIfTrimmed, scope, trimMemory };
    ACTIVE_MANAGED_LOADERS.add(registryEntry);
    retainVisibilityListener(ownerDocument);

    return {
        dispose,
        getActiveBlobUrl: () => activeBlobUrl,
        isTrimmed: () => trimmed,
        load,
        restoreIfTrimmed,
        trimMemory,
        unload,
    };
}

/**
 * Evicts and revokes all unreferenced cached downscaled preview Blob URLs.
 */
export function clearImagePreviewCache() {
    for (const [cacheKey, entry] of [...PREVIEW_BLOB_CACHE.entries()]) {
        PREVIEW_BLOB_CACHE.delete(cacheKey);
        entry.cached = false;
        if (entry.refCount <= 0) {
            revokeObjectUrlSafely(entry.urlBridge, entry.blobUrl);
        }
    }
}

/**
 * Disposes managed image loaders matching `scopeFilter` (or all loaders when omitted).
 * @param {ImageLoaderScope | null} [scopeFilter] Optional scope filter (`"lazy"` or `"workspace"`).
 */
export function disposeAllImageLoaders(scopeFilter = null) {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        if (scopeFilter === null || entry.scope === scopeFilter) {
            entry.dispose();
        }
    }
    if (scopeFilter === null || scopeFilter === "lazy") {
        clearImagePreviewCache();
    }
}

/**
 * Resolves a direct vault image URL (`stratomicon-plugin://` or `/api/files/raw/`) with optional
 * cache-busting query parameter on live reload after external modification.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative image path.
 * @param {string | number | null} [cacheBustToken] Optional cache-busting reload token.
 * @returns {string | null}
 */
export function resolveDirectVaultImageUrl(transport, relativePath, cacheBustToken = null) {
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultFileUrl(relativePath);
    return appendCacheBustQuery(baseUrl, cacheBustToken);
}

/**
 * Appends an optional `?v=` cache-busting parameter to a non-empty trusted image URL.
 * @param {string | null | undefined} baseUrl Trusted image URL.
 * @param {string | number | null} [cacheBustToken] Optional cache-busting token.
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
 * Normalizes a vault path string or host-granted system image descriptor.
 * @param {string | SystemImageLoaderSource | null | undefined} rawSource Candidate loader source.
 * @returns {ManagedImageSource | null}
 */
function normalizeManagedImageSource(rawSource) {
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
 * Reclaims active Blob URLs, cached preview Blobs, and detached image decode buffers across all live views.
 */
export function trimAllImageMemory() {
    for (const entry of [...ACTIVE_MANAGED_LOADERS]) {
        entry.trimMemory();
    }
    clearImagePreviewCache();
}

/**
 * Acquires a cached downscaled preview entry on LRU hit and bumps its recency and refCount.
 * @param {string} cacheKey Edge-scoped vault image URL.
 * @returns {CachedImagePreview | null}
 */
function acquireCachedPreview(cacheKey) {
    const existing = PREVIEW_BLOB_CACHE.get(cacheKey);
    if (!existing) {
        return null;
    }
    PREVIEW_BLOB_CACHE.delete(cacheKey);
    PREVIEW_BLOB_CACHE.set(cacheKey, existing);
    existing.refCount += 1;
    return existing;
}

/**
 * Returns true when the runtime supports offscreen 2D canvas downscaling for `relativePath`.
 * @param {Document | null} documentObject Owner document.
 * @param {{ createObjectURL?: (blob: Blob) => string } | null | undefined} urlBridge URL bridge.
 * @param {string} relativePath Vault-relative image path.
 * @returns {boolean}
 */
function canDownscaleRaster(documentObject, urlBridge, relativePath) {
    if (
        !documentObject ||
        typeof documentObject.createElement !== "function" ||
        typeof urlBridge?.createObjectURL !== "function"
    ) {
        return false;
    }
    const dotIndex = relativePath.lastIndexOf(".");
    if (dotIndex >= 0 && SKIP_DOWNSCALE_EXTENSIONS.has(relativePath.slice(dotIndex).toLowerCase())) {
        return false;
    }
    const cachedSupport = CANVAS_SUPPORT_BY_DOCUMENT.get(documentObject);
    if (typeof cachedSupport === "boolean") {
        return cachedSupport;
    }
    const probeCanvas = documentObject.createElement("canvas");
    const supported =
        typeof probeCanvas?.getContext === "function" &&
        typeof probeCanvas?.toBlob === "function";
    CANVAS_SUPPORT_BY_DOCUMENT.set(documentObject, supported);
    return supported;
}

/**
 * Stores a newly encoded downscaled preview in the bounded LRU cache with initial refCount 1.
 * @param {string} cacheKey Edge-scoped vault image URL.
 * @param {string} blobUrl Newly created ObjectURL.
 * @param {number} naturalWidth Original unscaled image width.
 * @param {number} naturalHeight Original unscaled image height.
 * @param {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} urlBridge URL bridge.
 * @returns {CachedImagePreview}
 */
function putCachedPreview(cacheKey, blobUrl, naturalWidth, naturalHeight, urlBridge) {
    const previous = PREVIEW_BLOB_CACHE.get(cacheKey);
    if (previous) {
        PREVIEW_BLOB_CACHE.delete(cacheKey);
        previous.cached = false;
        if (previous.refCount <= 0) {
            revokeObjectUrlSafely(previous.urlBridge, previous.blobUrl);
        }
    }
    /** @type {CachedImagePreview} */
    const entry = {
        blobUrl,
        cached: true,
        naturalHeight,
        naturalWidth,
        refCount: 1,
        urlBridge,
    };
    PREVIEW_BLOB_CACHE.set(cacheKey, entry);
    while (PREVIEW_BLOB_CACHE.size > MAX_IMAGE_PREVIEW_CACHE_ENTRIES) {
        const oldestKey = PREVIEW_BLOB_CACHE.keys().next().value;
        if (oldestKey === undefined) {
            break;
        }
        const evicted = PREVIEW_BLOB_CACHE.get(oldestKey);
        PREVIEW_BLOB_CACHE.delete(oldestKey);
        if (evicted) {
            evicted.cached = false;
            if (evicted.refCount <= 0) {
                revokeObjectUrlSafely(evicted.urlBridge, evicted.blobUrl);
            }
        }
    }
    return entry;
}

/**
 * Decrements `entry.refCount` and revokes its Blob URL once evicted and unreferenced.
 * @param {CachedImagePreview} entry Active preview cache record.
 */
function releaseCachedPreview(entry) {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount <= 0 && !entry.cached) {
        revokeObjectUrlSafely(entry.urlBridge, entry.blobUrl);
    }
}

/**
 * Draws `probeImage` onto a downscaled offscreen `<canvas>`, releases `probeImage`, encodes to Blob,
 * and clears the temporary canvas backing store.
 * @param {Document} documentObject Owner document.
 * @param {HTMLImageElement} probeImage Loaded full-resolution probe image.
 * @param {number} naturalWidth Original width.
 * @param {number} naturalHeight Original height.
 * @param {number} targetEdgePx Maximum preview edge length in pixels.
 * @param {string} outputMime Encoded output MIME type.
 * @param {() => void} onSourceConsumed Invoked immediately after `drawImage` to drop full-res decode.
 * @param {(blob: Blob | null) => void} onBlobReady Callback receiving encoded preview or `null`.
 */
function renderDownscaledCanvasBlob(
    documentObject,
    probeImage,
    naturalWidth,
    naturalHeight,
    targetEdgePx,
    outputMime,
    onSourceConsumed,
    onBlobReady
) {
    const scale = targetEdgePx / Math.max(naturalWidth, naturalHeight);
    const targetWidth = Math.max(1, Math.round(naturalWidth * scale));
    const targetHeight = Math.max(1, Math.round(naturalHeight * scale));
    const canvas = documentObject.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    let drawingContext = null;
    try {
        drawingContext = canvas.getContext("2d");
        if (!drawingContext || typeof drawingContext.drawImage !== "function") {
            onSourceConsumed();
            canvas.width = 0;
            canvas.height = 0;
            onBlobReady(null);
            return;
        }
        drawingContext.drawImage(probeImage, 0, 0, targetWidth, targetHeight);
        onSourceConsumed();
        canvas.toBlob(
            (blob) => {
                canvas.width = 0;
                canvas.height = 0;
                onBlobReady(blob ?? null);
            },
            outputMime,
            JPEG_PREVIEW_QUALITY
        );
    } catch {
        onSourceConsumed();
        canvas.width = 0;
        canvas.height = 0;
        onBlobReady(null);
    }
}

/**
 * Selects `"image/jpeg"` for opaque JPEG sources and `"image/png"` for alpha-capable formats.
 * @param {string} relativePath Vault-relative image path.
 * @returns {string}
 */
function resolveDownscaledOutputMime(relativePath) {
    const lower = relativePath.toLowerCase();
    return lower.endsWith(".jpg") || lower.endsWith(".jpeg") ? "image/jpeg" : "image/png";
}

/**
 * Revokes an ObjectURL without throwing in mock or already-revoked environments.
 * @param {{ revokeObjectURL?: (url: string) => void } | null | undefined} urlBridge URL bridge.
 * @param {string} blobUrl ObjectURL to revoke.
 */
function revokeObjectUrlSafely(urlBridge, blobUrl) {
    if (typeof urlBridge?.revokeObjectURL === "function") {
        try {
            urlBridge.revokeObjectURL(blobUrl);
        } catch {
            // Ignore mock or already-revoked object URLs during teardown.
        }
    }
}

/**
 * Reads a bounded binary vault file via `readVaultFileBase64` or `transport.call`.
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative image path.
 * @returns {Promise<{ bytesBase64?: string, mimeType?: string } | null>}
 */
async function readBinaryFilePayload(transport, relativePath) {
    if (typeof transport?.readVaultFileBase64 === "function") {
        return /** @type {any} */ (await transport.readVaultFileBase64(relativePath));
    }
    if (typeof transport?.call === "function") {
        return /** @type {any} */ (
            await transport.call("read_vault_file_base64", { relativePath })
        );
    }
    return null;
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
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed buffers cleanly.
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
