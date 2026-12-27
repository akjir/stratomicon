// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained managed vault thumbnail URL resolver, `bytesBase64` Blob fallback, and
 * `trimPluginMemory` lifecycle registry for `app-gallery`.
 *
 * Security invariant: all thumbnails (including `.svg`) load exclusively through `<img>` element
 * URLs or Blob URLs and never inject raw SVG markup into the DOM.
 */

import { decodeBase64ToBytes, mimeTypeForImagePath } from "./gallery_model.js";

/**
 * @typedef {{
 *   blobUrl: string,
 *   cached: boolean,
 *   naturalHeight: number,
 *   naturalWidth: number,
 *   refCount: number,
 *   urlBridge: { createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined,
 * }} CachedGalleryThumbnail
 * @typedef {{
 *   dispose: () => void,
 *   restoreIfTrimmed: () => void,
 *   trimMemory: () => void,
 * }} ManagedGalleryEntry
 */

/** @type {Set<ManagedGalleryEntry>} */
const ACTIVE_GALLERY_LOADERS = new Set();

/** @type {WeakMap<Document, boolean>} */
const CANVAS_SUPPORT_BY_DOCUMENT = new WeakMap();

const JPEG_THUMBNAIL_QUALITY = 0.85;
const MAX_GALLERY_THUMBNAIL_CACHE_ENTRIES = 64;
const MAX_GALLERY_THUMBNAIL_EDGE_PX = 512;
const SKIP_DOWNSCALE_EXTENSIONS = new Set([".gif", ".svg"]);

/** @type {Map<string, CachedGalleryThumbnail>} */
const THUMBNAIL_BLOB_CACHE = new Map();

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Creates a leak-safe thumbnail loader bound to one `<img>` element and transport scope.
 * Downscales large raster images into bounded offscreen-canvas Blob thumbnails (<= 512px) when
 * canvas encoding is available, preserving true original dimensions for `onLoaded` and falling
 * back transparently to direct vault URLs or Base64 Blobs.
 * @param {{
 *   globalObject?: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
 *   maxEdgePx?: number | null,
 *   onError?: (message: string) => void,
 *   onLoaded?: (metrics: { naturalHeight: number, naturalWidth: number }) => void,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Loader configuration.
 */
export function createManagedGalleryLoader(options) {
    const globalObject = options.globalObject ?? globalThis;
    const imageElement = options.imageElement;
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    const maxEdgePx =
        typeof options.maxEdgePx === "number" && Number.isFinite(options.maxEdgePx) && options.maxEdgePx > 0
            ? Math.round(options.maxEdgePx)
            : MAX_GALLERY_THUMBNAIL_EDGE_PX;

    /** @type {string | null} */
    let activeBlobUrl = null;
    /** @type {CachedGalleryThumbnail | null} */
    let activeCachedEntry = null;
    /** @type {(() => void) | null} */
    let activeProbeCleanup = null;
    let currentRelativePath = "";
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
        releaseCachedThumbnail(entryToRelease);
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

    const loadFromBase64Fallback = async (relativePath, loadGeneration) => {
        const binaryFile = await readBinaryFilePayload(options.transport, relativePath);
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        const rawBase64 =
            typeof binaryFile?.bytesBase64 === "string" ? binaryFile.bytesBase64 : null;
        if (rawBase64 === null || rawBase64.length === 0) {
            options.onError?.("Could not load thumbnail from the vault.");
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
            options.onError?.("Could not decode binary thumbnail data in this environment.");
            return;
        }

        const mimeType =
            typeof binaryFile?.mimeType === "string" && binaryFile.mimeType.length > 0
                ? binaryFile.mimeType
                : mimeTypeForImagePath(relativePath);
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
        if (disposed || trimmed || currentRelativePath.length === 0 || !matchesExpectedSrc()) {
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
        if (disposed || trimmed || currentRelativePath.length === 0 || !matchesExpectedSrc()) {
            return;
        }
        releaseActiveCachedEntry();
        if (fallbackAttempted) {
            options.onError?.("Could not load thumbnail from the vault.");
            return;
        }
        fallbackAttempted = true;
        const loadGeneration = generation;
        clearImageSrc();
        void loadFromBase64Fallback(currentRelativePath, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                options.onError?.("Could not load thumbnail from the vault.");
            }
        });
    };

    imageElement.addEventListener("load", handleImageLoad);
    imageElement.addEventListener("error", handleImageError);

    const loadDownscaledDirectUrl = (directUrl, relativePath, loadGeneration) => {
        if (!ownerDocument || typeof ownerDocument.createElement !== "function") {
            setImageSrc(directUrl);
            return;
        }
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
                Math.max(naturalWidth, naturalHeight) <= maxEdgePx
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
                maxEdgePx,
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
                    const existingCached = acquireCachedThumbnail(directUrl);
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
                    const cachedEntry = putCachedThumbnail(
                        directUrl,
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
     * Loads `relativePath` into the bound `<img>`, cancelling any earlier in-flight request.
     * @param {string} relativePath Vault-relative image path.
     * @param {{ cacheBustToken?: string | number | null }} [loadOptions] Optional reload token.
     */
    const load = (relativePath, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        generation += 1;
        const loadGeneration = generation;
        currentRelativePath = String(relativePath ?? "").trim();
        lastCacheBustToken = loadOptions.cacheBustToken ?? null;
        fallbackAttempted = false;
        trimmed = false;
        overrideNaturalMetrics = null;
        clearActiveProbe();
        releaseActiveCachedEntry();
        revokeActiveBlobUrl();

        if (currentRelativePath.length === 0) {
            clearImageSrc();
            return;
        }

        const directUrl = resolveDirectVaultImageUrl(
            options.transport,
            currentRelativePath,
            lastCacheBustToken
        );
        if (directUrl !== null) {
            const cachedEntry = acquireCachedThumbnail(directUrl);
            if (cachedEntry !== null) {
                activeCachedEntry = cachedEntry;
                overrideNaturalMetrics = {
                    naturalHeight: cachedEntry.naturalHeight,
                    naturalWidth: cachedEntry.naturalWidth,
                };
                setImageSrc(cachedEntry.blobUrl);
                return;
            }
            if (canDownscaleRaster(ownerDocument, urlBridge, currentRelativePath)) {
                loadDownscaledDirectUrl(directUrl, currentRelativePath, loadGeneration);
                return;
            }
            setImageSrc(directUrl);
            return;
        }

        clearImageSrc();
        fallbackAttempted = true;
        void loadFromBase64Fallback(currentRelativePath, loadGeneration).catch(() => {
            if (!disposed && !trimmed && loadGeneration === generation) {
                options.onError?.("Could not load thumbnail from the vault.");
            }
        });
    };

    const trimMemory = () => {
        clearActiveProbe();
        releaseActiveCachedEntry();
        if (disposed || currentRelativePath.length === 0) {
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
        currentRelativePath = "";
        lastCacheBustToken = null;
        trimmed = false;
        clearActiveProbe();
        releaseActiveCachedEntry();
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentRelativePath.length === 0) {
            return;
        }
        load(currentRelativePath, { cacheBustToken: lastCacheBustToken });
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
        ACTIVE_GALLERY_LOADERS.delete(registryEntry);
        releaseVisibilityListener(ownerDocument);
        imageElement.removeEventListener("load", handleImageLoad);
        imageElement.removeEventListener("error", handleImageError);
        revokeActiveBlobUrl();
        clearImageSrc();
    };

    /** @type {ManagedGalleryEntry} */
    const registryEntry = { dispose, restoreIfTrimmed, trimMemory };
    ACTIVE_GALLERY_LOADERS.add(registryEntry);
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
 * Evicts and revokes all unreferenced cached Gallery thumbnail Blob URLs.
 */
export function clearGalleryThumbnailCache() {
    for (const [cacheKey, entry] of [...THUMBNAIL_BLOB_CACHE.entries()]) {
        THUMBNAIL_BLOB_CACHE.delete(cacheKey);
        entry.cached = false;
        if (entry.refCount <= 0) {
            revokeObjectUrlSafely(entry.urlBridge, entry.blobUrl);
        }
    }
}

/**
 * Disposes all managed thumbnail loaders owned by `app-gallery` and clears cached thumbnail Blobs.
 */
export function disposeAllGalleryLoaders() {
    for (const entry of [...ACTIVE_GALLERY_LOADERS]) {
        entry.dispose();
    }
    clearGalleryThumbnailCache();
}

/**
 * Reclaims active Blob URLs, cached thumbnails, and decode buffers across all live Gallery views.
 */
export function trimAllGalleryMemory() {
    for (const entry of [...ACTIVE_GALLERY_LOADERS]) {
        entry.trimMemory();
    }
    clearGalleryThumbnailCache();
}

/**
 * Acquires a cached downscaled thumbnail entry on LRU hit and bumps its recency and refCount.
 * @param {string} cacheKey Direct cache-busted vault image URL.
 * @returns {CachedGalleryThumbnail | null}
 */
function acquireCachedThumbnail(cacheKey) {
    const existing = THUMBNAIL_BLOB_CACHE.get(cacheKey);
    if (!existing) {
        return null;
    }
    THUMBNAIL_BLOB_CACHE.delete(cacheKey);
    THUMBNAIL_BLOB_CACHE.set(cacheKey, existing);
    existing.refCount += 1;
    return existing;
}

/**
 * Returns true when the runtime supports offscreen 2D canvas downscaling for `relativePath`.
 * @param {Document | null} documentObject Owner document.
 * @param {{ createObjectURL?: (blob: Blob) => string } | null | undefined} urlBridge URL object bridge.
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
 * Stores a newly encoded downscaled thumbnail in the bounded LRU cache with initial refCount 1.
 * @param {string} cacheKey Direct cache-busted vault image URL.
 * @param {string} blobUrl Newly created ObjectURL.
 * @param {number} naturalWidth Original unscaled image width.
 * @param {number} naturalHeight Original unscaled image height.
 * @param {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} urlBridge URL bridge.
 * @returns {CachedGalleryThumbnail}
 */
function putCachedThumbnail(cacheKey, blobUrl, naturalWidth, naturalHeight, urlBridge) {
    const previous = THUMBNAIL_BLOB_CACHE.get(cacheKey);
    if (previous) {
        THUMBNAIL_BLOB_CACHE.delete(cacheKey);
        previous.cached = false;
        if (previous.refCount <= 0) {
            revokeObjectUrlSafely(previous.urlBridge, previous.blobUrl);
        }
    }
    /** @type {CachedGalleryThumbnail} */
    const entry = {
        blobUrl,
        cached: true,
        naturalHeight,
        naturalWidth,
        refCount: 1,
        urlBridge,
    };
    THUMBNAIL_BLOB_CACHE.set(cacheKey, entry);
    while (THUMBNAIL_BLOB_CACHE.size > MAX_GALLERY_THUMBNAIL_CACHE_ENTRIES) {
        const oldestKey = THUMBNAIL_BLOB_CACHE.keys().next().value;
        if (oldestKey === undefined) {
            break;
        }
        const evicted = THUMBNAIL_BLOB_CACHE.get(oldestKey);
        THUMBNAIL_BLOB_CACHE.delete(oldestKey);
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
 * @param {CachedGalleryThumbnail} entry Active thumbnail cache record.
 */
function releaseCachedThumbnail(entry) {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount <= 0 && !entry.cached) {
        revokeObjectUrlSafely(entry.urlBridge, entry.blobUrl);
    }
}

/**
 * Draws `probeImage` onto a downscaled offscreen `<canvas>`, frees `probeImage`, encodes to Blob,
 * and clears the temporary canvas backing store.
 * @param {Document} documentObject Owner document.
 * @param {HTMLImageElement} probeImage Loaded full-resolution probe image.
 * @param {number} naturalWidth Original width.
 * @param {number} naturalHeight Original height.
 * @param {number} maxEdgePx Maximum thumbnail edge length in pixels.
 * @param {string} outputMime Encoded output MIME type.
 * @param {() => void} onSourceConsumed Invoked immediately after `drawImage` to drop full-res decode.
 * @param {(blob: Blob | null) => void} onBlobReady Callback receiving encoded thumbnail or `null`.
 */
function renderDownscaledCanvasBlob(
    documentObject,
    probeImage,
    naturalWidth,
    naturalHeight,
    maxEdgePx,
    outputMime,
    onSourceConsumed,
    onBlobReady
) {
    const scale = maxEdgePx / Math.max(naturalWidth, naturalHeight);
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
            JPEG_THUMBNAIL_QUALITY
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
            // Ignore already-revoked object URLs during teardown.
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
 * Resolves a direct vault image URL (`stratomicon-plugin://` or `/api/files/raw/`).
 * @param {Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined} transport Transport adapter.
 * @param {string} relativePath Vault-relative image path.
 * @param {string | number | null} [cacheBustToken] Optional cache-busting reload token.
 * @returns {string | null}
 */
function resolveDirectVaultImageUrl(transport, relativePath, cacheBustToken = null) {
    if (typeof transport?.resolveVaultFileUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultFileUrl(relativePath);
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
 * Reference-counts one `visibilitychange` listener per `Document` to restore trimmed thumbnails cleanly.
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
            for (const entry of [...ACTIVE_GALLERY_LOADERS]) {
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
