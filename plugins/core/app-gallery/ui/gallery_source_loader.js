// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Central-thumbnail-backed managed gallery loader and `trimPluginMemory` lifecycle registry for
 * `app-gallery`.
 *
 * Delegates raster and video thumbnail rendering to the host `context.thumbnails` service (OS
 * thumbnailers or approved plugin `thumbnail_provider`s) with zero WebView `<canvas>` downscaling
 * and strict error propagation. Bounded vault `.svg` previews (`<= 4 MiB`) render directly in
 * `<img>` over the sandboxed raw vault route (`Content-Security-Policy: sandbox; default-src
 * 'none'`) with local URL allowlisting and `<svg>` magic-byte validation on Blob fallback, keeping
 * OS thumbnailers blocked for SVG.
 */

import {
    MAX_SVG_PREVIEW_BYTES,
    decodeBase64ToBytes,
    isSvgRelativePath,
} from "./gallery_model.js";

/**
 * @typedef {{
 *   dispose: () => void,
 *   mediaUrlPool: Readonly<PluginMediaUrlPool> | null,
 *   ownerDocument: Document | null,
 *   restoreIfTrimmed: () => void,
 *   restoreOnVisibilityChange: () => void,
 *   thumbnailPool: Readonly<PluginThumbnailPool> | null,
 *   trimMemory: () => void,
 * }} ManagedGalleryEntry
 */

/** @type {Set<ManagedGalleryEntry>} */
const ACTIVE_GALLERY_LOADERS = new Set();

const DISALLOWED_HTML_PREFIX_PATTERN = /<!doctype\s+html|<html\b|<head\b|<body\b/i;
const LOOPBACK_HOSTNAMES = Object.freeze(new Set(["127.0.0.1", "::1", "[::1]", "localhost"]));
const MAX_SVG_PREFIX_SNIFF_BYTES = 512;
const MAX_SVG_URL_LENGTH = 4096;
const SVG_ROOT_OPEN_PATTERN = /^<svg(?:[\s/>]|$)/i;
const WHITESPACE_PATTERN = /\s/;

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Clears any legacy gallery thumbnail state (retained as an explicit lifecycle hook for refresh).
 */
export function clearGalleryThumbnailCache() {
    // Disposable thumbnail disk cache is owned centrally by Stratomicon core.
}

/**
 * Creates a leak-safe gallery card thumbnail loader backed by `context.thumbnails.createPool`
 * (or a shared `thumbnailPool` from `gallery_view.js`), preserving a direct `thumbnails.request`
 * fallback when bare unit-test mocks omit `createPool`, and rendering bounded vault `.svg`
 * previews (`<= 4 MiB`) directly in sandboxed `<img>` elements via `mediaUrlPool`.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   files?: Readonly<PluginFilesApi> | null,
 *   globalObject?: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
 *   log?: Readonly<PluginLogApi> | null,
 *   mediaUrlPool?: Readonly<PluginMediaUrlPool> | null,
 *   onError?: (message: string, code?: string) => void,
 *   onLoaded?: (metrics: { animated: boolean, naturalHeight: number, naturalWidth: number }) => void,
 *   onUnsupported?: (info: { animated: boolean, mimeType: string }) => void,
 *   preserveAnimation?: boolean,
 *   size?: ThumbnailSizeBucket,
 *   thumbnailPool?: Readonly<PluginThumbnailPool> | null,
 *   thumbnails?: Readonly<PluginThumbnailsApi> | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Loader configuration.
 */
export function createManagedGalleryLoader(options) {
    const canRestore = typeof options.canRestore === "function" ? options.canRestore : null;
    const globalObject = options.globalObject ?? globalThis;
    const imageElement = options.imageElement;
    const log = options.log ?? null;
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    const size = options.size ?? "md";
    const preserveAnimation = Boolean(options.preserveAnimation);
    const ownedMediaPool =
        !options.mediaUrlPool && typeof options.files?.createMediaUrlPool === "function"
            ? options.files.createMediaUrlPool({ maxEntries: 16 })
            : null;
    const mediaUrlPool = options.mediaUrlPool ?? ownedMediaPool;
    const ownedPool =
        !options.thumbnailPool && typeof options.thumbnails?.createPool === "function"
            ? options.thumbnails.createPool({ maxConcurrent: 4, maxEntries: 32 })
            : null;
    const thumbnailPool = options.thumbnailPool ?? ownedPool;

    /** @type {ThumbnailImageBinding | null} */
    let activeBinding = null;
    /** @type {string | null} */
    let activeBlobUrl = null;
    /** @type {Readonly<PluginMediaUrlHandle> | null} */
    let activeMediaHandle = null;
    /** @type {(() => void) | null} */
    let activeRelease = null;
    /** @type {(() => void) | null} */
    let activeSvgListenersCleanup = null;
    /** @type {string | null} */
    let expectedSvgSrc = null;
    /** @type {AbortController | null} */
    let inFlightController = null;
    let currentRelativePath = "";
    let disposed = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    /** @type {number | null} */
    let lastSizeBytes = null;
    let svgFallbackAttempted = false;
    let trimmed = false;

    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | null | undefined} */ (
        globalObject?.URL ?? globalThis?.URL
    );

    const detachSvgListeners = () => {
        if (activeSvgListenersCleanup !== null) {
            const cleanup = activeSvgListenersCleanup;
            activeSvgListenersCleanup = null;
            cleanup();
        }
        expectedSvgSrc = null;
    };

    const disposeActiveBinding = () => {
        if (activeBinding === null) {
            return;
        }
        const bindingToDispose = activeBinding;
        activeBinding = null;
        try {
            bindingToDispose.dispose();
        } catch {
            // Isolate pool binding teardown errors.
        }
    };

    const releaseActiveMediaHandle = () => {
        if (activeMediaHandle === null) {
            return;
        }
        const handleToRelease = activeMediaHandle;
        activeMediaHandle = null;
        try {
            handleToRelease.release();
        } catch {
            // Isolate media URL handle release errors.
        }
    };

    const revokeActiveBlobUrl = () => {
        if (activeBlobUrl === null) {
            return;
        }
        const blobUrl = activeBlobUrl;
        activeBlobUrl = null;
        try {
            urlBridge?.revokeObjectURL?.(blobUrl);
        } catch {
            // Ignore already-revoked object URLs during teardown.
        }
    };

    const releaseActiveUrl = () => {
        if (activeRelease !== null) {
            const release = activeRelease;
            activeRelease = null;
            release();
        }
        releaseActiveMediaHandle();
        revokeActiveBlobUrl();
    };

    const abortInFlight = () => {
        if (inFlightController !== null) {
            try {
                inFlightController.abort();
            } catch {
                // Ignore abort failures during teardown.
            }
            inFlightController = null;
        }
    };

    const clearImageSrc = () => {
        detachSvgListeners();
        releaseActiveUrl();
        imageElement.removeAttribute("src");
    };

    const extractErrorDetails = (error) => {
        const code =
            typeof (/** @type {{ code?: unknown }} */ (error)?.code) === "string"
                ? /** @type {{ code: string }} */ (error).code
                : "thumbnail_load_failed";
        const message =
            typeof (/** @type {{ message?: unknown }} */ (error)?.message) === "string" &&
            /** @type {{ message: string }} */ (error).message.length > 0
                ? /** @type {{ message: string }} */ (error).message
                : "Could not generate thumbnail.";
        return { code, message };
    };

    const logSvgPreviewBlocked = (reason) => {
        if (typeof log?.warn !== "function") {
            return;
        }
        try {
            log.warn(
                "gallery.svg_preview_blocked",
                { reason },
                `Blocked unsafe SVG preview (${reason}).`
            );
        } catch {
            // Isolate logging failures during thumbnail loading.
        }
    };

    const reportError = (error) => {
        clearImageSrc();
        const { code, message } = extractErrorDetails(error);
        imageElement.setAttribute("data-thumbnail-state", "error");
        imageElement.setAttribute("data-thumbnail-error-code", code);
        imageElement.removeAttribute("data-thumbnail-provider");
        options.onError?.(message, code);
    };

    const reportUnsupported = (mimeType) => {
        clearImageSrc();
        imageElement.setAttribute("data-thumbnail-state", "unsupported");
        imageElement.setAttribute("data-thumbnail-animated", "false");
        imageElement.removeAttribute("data-thumbnail-error-code");
        imageElement.removeAttribute("data-thumbnail-provider");
        options.onUnsupported?.({ animated: false, mimeType });
    };

    const matchesExpectedSvgSrc = () => {
        if (expectedSvgSrc === null) {
            return false;
        }
        const currentAttr =
            typeof imageElement.getAttribute === "function"
                ? imageElement.getAttribute("src")
                : imageElement.src;
        return currentAttr === expectedSvgSrc || imageElement.src === expectedSvgSrc;
    };

    const applyValidatedSvgUrl = (
        svgUrl,
        loadGeneration,
        relativePath,
        isBlob,
        mediaHandle,
        ownedBlobUrl
    ) => {
        if (disposed || trimmed || loadGeneration !== generation) {
            mediaHandle?.release();
            if (ownedBlobUrl !== null) {
                try {
                    urlBridge?.revokeObjectURL?.(ownedBlobUrl);
                } catch {
                    // Ignore teardown revocation errors.
                }
            }
            return;
        }
        if (!isSafeLocalSvgUrl(svgUrl)) {
            mediaHandle?.release();
            if (ownedBlobUrl !== null) {
                try {
                    urlBridge?.revokeObjectURL?.(ownedBlobUrl);
                } catch {
                    // Ignore teardown revocation errors.
                }
            }
            logSvgPreviewBlocked("unsafe_media_url");
            reportError({
                code: "unsafe_media_url",
                message: "Blocked unsafe SVG preview URL.",
            });
            return;
        }

        detachSvgListeners();
        releaseActiveUrl();
        activeMediaHandle = mediaHandle;
        activeBlobUrl = ownedBlobUrl;
        expectedSvgSrc = svgUrl;

        const handleSvgLoad = () => {
            if (disposed || trimmed || loadGeneration !== generation || !matchesExpectedSvgSrc()) {
                return;
            }
            options.onLoaded?.({
                animated: false,
                naturalHeight: Number(imageElement.naturalHeight ?? 0),
                naturalWidth: Number(imageElement.naturalWidth ?? 0),
            });
        };

        const handleSvgError = () => {
            if (disposed || trimmed || loadGeneration !== generation || !matchesExpectedSvgSrc()) {
                return;
            }
            if (!isBlob && !svgFallbackAttempted) {
                svgFallbackAttempted = true;
                void loadSvgBlobFallback(relativePath, loadGeneration);
                return;
            }
            reportError({
                code: "thumbnail_load_failed",
                message: "Could not load SVG preview.",
            });
        };

        if (typeof imageElement.addEventListener === "function") {
            imageElement.addEventListener("load", handleSvgLoad);
            imageElement.addEventListener("error", handleSvgError);
            activeSvgListenersCleanup = () => {
                imageElement.removeEventListener?.("load", handleSvgLoad);
                imageElement.removeEventListener?.("error", handleSvgError);
            };
        }

        imageElement.setAttribute("data-thumbnail-state", "ready");
        imageElement.setAttribute("data-thumbnail-animated", "false");
        imageElement.setAttribute("data-thumbnail-provider", "direct:svg");
        imageElement.removeAttribute("data-thumbnail-error-code");
        imageElement.src = svgUrl;
        options.onLoaded?.({
            animated: false,
            naturalHeight: Number(imageElement.naturalHeight ?? 0),
            naturalWidth: Number(imageElement.naturalWidth ?? 0),
        });
    };

    const buildSvgPoolSource = (relativePath) => ({
        kind: /** @type {const} */ ("vault"),
        maxBase64Bytes: MAX_SVG_PREVIEW_BYTES,
        mimeType: "image/svg+xml",
        relativePath,
        validateDecodedBytes: (bytes) => {
            if (looksLikeSvgDocument(bytes)) {
                return "image/svg+xml";
            }
            logSvgPreviewBlocked("invalid_svg_payload");
            return null;
        },
    });

    const loadSvgBlobFallback = async (relativePath, loadGeneration) => {
        try {
            if (mediaUrlPool !== null) {
                const fallbackHandle = await mediaUrlPool.acquireBlobFallback(
                    buildSvgPoolSource(relativePath),
                    { mimeType: "image/svg+xml" }
                );
                if (disposed || trimmed || loadGeneration !== generation) {
                    fallbackHandle?.release();
                    return;
                }
                if (
                    fallbackHandle === null ||
                    typeof fallbackHandle.url !== "string" ||
                    fallbackHandle.url.length === 0
                ) {
                    reportError({
                        code: "thumbnail_load_failed",
                        message: "Could not load SVG preview.",
                    });
                    return;
                }
                applyValidatedSvgUrl(
                    fallbackHandle.url,
                    loadGeneration,
                    relativePath,
                    true,
                    fallbackHandle,
                    null
                );
                return;
            }

            const binary = await readVaultFileBase64Payload(options.transport, relativePath);
            if (disposed || trimmed || loadGeneration !== generation) {
                return;
            }
            const rawBase64 = typeof binary?.bytesBase64 === "string" ? binary.bytesBase64 : "";
            if (rawBase64.length === 0 || !isWithinBase64ByteCap(rawBase64, MAX_SVG_PREVIEW_BYTES)) {
                reportError({
                    code: "thumbnail_load_failed",
                    message: "Could not load SVG preview.",
                });
                return;
            }
            const bytes = decodeBase64ToBytes(rawBase64, globalObject);
            const BlobCtor = /** @type {typeof Blob | undefined} */ (
                globalObject?.Blob ?? globalThis?.Blob
            );
            const createObjectURL = urlBridge?.createObjectURL;
            if (
                bytes === null ||
                bytes.byteLength > MAX_SVG_PREVIEW_BYTES ||
                typeof BlobCtor !== "function" ||
                typeof createObjectURL !== "function"
            ) {
                reportError({
                    code: "thumbnail_load_failed",
                    message: "Could not load SVG preview.",
                });
                return;
            }
            if (!looksLikeSvgDocument(bytes)) {
                logSvgPreviewBlocked("invalid_svg_payload");
                reportError({
                    code: "thumbnail_load_failed",
                    message: "Could not load SVG preview.",
                });
                return;
            }
            const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: "image/svg+xml" });
            const blobUrl = createObjectURL.call(urlBridge, blob);
            applyValidatedSvgUrl(blobUrl, loadGeneration, relativePath, true, null, blobUrl);
        } catch {
            if (!disposed && !trimmed && loadGeneration === generation) {
                reportError({
                    code: "thumbnail_load_failed",
                    message: "Could not load SVG preview.",
                });
            }
        }
    };

    const loadBoundedSvgPreview = (relativePath, loadGeneration) => {
        svgFallbackAttempted = false;
        if (lastSizeBytes !== null && lastSizeBytes > MAX_SVG_PREVIEW_BYTES) {
            reportUnsupported("image/svg+xml");
            return;
        }
        imageElement.setAttribute("data-thumbnail-state", "loading");
        imageElement.removeAttribute("data-thumbnail-error-code");

        if (mediaUrlPool !== null) {
            void mediaUrlPool
                .acquire(buildSvgPoolSource(relativePath), {
                    cacheBustToken: lastCacheBustToken,
                    mimeType: "image/svg+xml",
                })
                .then((handle) => {
                    if (disposed || trimmed || loadGeneration !== generation) {
                        handle?.release();
                        return;
                    }
                    if (handle === null || typeof handle.url !== "string" || handle.url.length === 0) {
                        reportError({
                            code: "thumbnail_load_failed",
                            message: "Could not load SVG preview.",
                        });
                        return;
                    }
                    if (handle.isBlob) {
                        svgFallbackAttempted = true;
                    }
                    applyValidatedSvgUrl(
                        handle.url,
                        loadGeneration,
                        relativePath,
                        Boolean(handle.isBlob),
                        handle,
                        null
                    );
                })
                .catch((error) => {
                    if (disposed || trimmed || loadGeneration !== generation) {
                        return;
                    }
                    reportError(error);
                });
            return;
        }

        const directUrl = resolveDirectVaultFileUrl(
            options.transport,
            relativePath,
            lastCacheBustToken
        );
        if (directUrl !== null) {
            applyValidatedSvgUrl(directUrl, loadGeneration, relativePath, false, null, null);
            return;
        }

        svgFallbackAttempted = true;
        void loadSvgBlobFallback(relativePath, loadGeneration);
    };

    const load = (relativePath, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        const normalizedPath = typeof relativePath === "string" ? relativePath.trim() : "";
        currentRelativePath = normalizedPath;
        lastCacheBustToken = loadOptions?.cacheBustToken ?? null;
        lastSizeBytes =
            typeof loadOptions?.sizeBytes === "number" && Number.isFinite(loadOptions.sizeBytes)
                ? loadOptions.sizeBytes
                : null;
        trimmed = false;
        const loadGeneration = ++generation;
        disposeActiveBinding();
        detachSvgListeners();
        abortInFlight();
        releaseActiveUrl();

        if (normalizedPath.length === 0) {
            clearImageSrc();
            return;
        }

        if (isSvgRelativePath(normalizedPath)) {
            loadBoundedSvgPreview(normalizedPath, loadGeneration);
            return;
        }

        if (thumbnailPool !== null) {
            activeBinding = thumbnailPool.bindImage(
                imageElement,
                {
                    cacheBustToken: lastCacheBustToken,
                    preserveAnimation,
                    size,
                    target: { kind: "vault", relativePath: normalizedPath },
                },
                {
                    lazy: false,
                    onError: (error) => {
                        if (disposed || trimmed || loadGeneration !== generation) {
                            return;
                        }
                        const { code, message } = extractErrorDetails(error);
                        options.onError?.(message, code);
                    },
                    onLoaded: (meta) => {
                        if (disposed || trimmed || loadGeneration !== generation) {
                            return;
                        }
                        options.onLoaded?.({
                            animated: Boolean(meta.animated),
                            naturalHeight: meta.sourceHeight ?? meta.height ?? 0,
                            naturalWidth: meta.sourceWidth ?? meta.width ?? 0,
                        });
                    },
                    onUnsupported: (info) => {
                        if (disposed || trimmed || loadGeneration !== generation) {
                            return;
                        }
                        options.onUnsupported?.(info);
                    },
                    priority: "high",
                }
            );
            return;
        }

        const thumbnailsApi = options.thumbnails ?? null;
        if (thumbnailsApi === null || typeof thumbnailsApi.request !== "function") {
            const directThumbUrl = resolveDirectThumbnailUrl(
                options.transport,
                size,
                normalizedPath,
                lastCacheBustToken
            );
            if (directThumbUrl !== null) {
                imageElement.setAttribute("data-thumbnail-state", "ready");
                imageElement.src = directThumbUrl;
                return;
            }
            reportError({
                code: "thumbnail_os_backend_unavailable",
                message: "Central thumbnail service is unavailable.",
            });
            return;
        }

        const controller = new AbortController();
        inFlightController = controller;
        imageElement.setAttribute("data-thumbnail-state", "loading");
        imageElement.removeAttribute("data-thumbnail-error-code");

        void thumbnailsApi
            .request({
                cacheBustToken: lastCacheBustToken,
                preserveAnimation,
                signal: controller.signal,
                size,
                target: { kind: "vault", relativePath: normalizedPath },
            })
            .then((result) => {
                if (disposed || trimmed || loadGeneration !== generation) {
                    if (result.status === "ready") {
                        result.release();
                    }
                    return;
                }
                if (result.status === "unsupported") {
                    reportUnsupported(result.mimeType);
                    return;
                }
                releaseActiveUrl();
                activeRelease = result.release;
                imageElement.setAttribute("data-thumbnail-state", "ready");
                imageElement.setAttribute(
                    "data-thumbnail-animated",
                    result.animated ? "true" : "false"
                );
                imageElement.src = result.url;
                options.onLoaded?.({
                    animated: Boolean(result.animated),
                    naturalHeight: result.sourceHeight ?? result.height ?? 0,
                    naturalWidth: result.sourceWidth ?? result.width ?? 0,
                });
            })
            .catch((error) => {
                if (
                    disposed ||
                    trimmed ||
                    loadGeneration !== generation ||
                    controller.signal.aborted
                ) {
                    return;
                }
                reportError(error);
            })
            .finally(() => {
                if (inFlightController === controller) {
                    inFlightController = null;
                }
            });
    };

    const trimMemory = () => {
        if (disposed || trimmed || currentRelativePath.length === 0) {
            return;
        }
        trimmed = true;
        generation += 1;
        disposeActiveBinding();
        ownedPool?.trimMemory();
        ownedMediaPool?.trimMemory();
        abortInFlight();
        clearImageSrc();
    };

    const unload = () => {
        if (disposed) {
            return;
        }
        trimmed = false;
        currentRelativePath = "";
        lastCacheBustToken = null;
        lastSizeBytes = null;
        generation += 1;
        disposeActiveBinding();
        abortInFlight();
        clearImageSrc();
    };

    const restoreIfTrimmed = () => {
        if (disposed || !trimmed || currentRelativePath.length === 0) {
            return;
        }
        if (canRestore !== null && !canRestore()) {
            return;
        }
        load(currentRelativePath, {
            cacheBustToken: lastCacheBustToken,
            sizeBytes: lastSizeBytes,
        });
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
        currentRelativePath = "";
        lastSizeBytes = null;
        disposeActiveBinding();
        ownedPool?.dispose();
        ownedMediaPool?.dispose();
        abortInFlight();
        clearImageSrc();
        ACTIVE_GALLERY_LOADERS.delete(entry);
        releaseVisibilityListener(ownerDocument);
    };

    /** @type {ManagedGalleryEntry} */
    const entry = {
        dispose,
        mediaUrlPool,
        ownerDocument,
        restoreIfTrimmed,
        restoreOnVisibilityChange,
        thumbnailPool,
        trimMemory,
    };

    ACTIVE_GALLERY_LOADERS.add(entry);
    retainVisibilityListener(ownerDocument);

    return {
        dispose,
        load,
        restoreIfTrimmed,
        trimMemory,
        unload,
    };
}

/**
 * Releases all live gallery loader references on plugin shutdown.
 */
export function disposeAllGalleryLoaders() {
    for (const entry of [...ACTIVE_GALLERY_LOADERS]) {
        entry.dispose();
    }
    ACTIVE_GALLERY_LOADERS.clear();
}

/**
 * Returns the number of currently active mounted gallery thumbnail loaders.
 * @returns {number}
 */
export function getActiveGalleryLoaderCount() {
    return ACTIVE_GALLERY_LOADERS.size;
}

/**
 * Reclaims active thumbnail references and decoded `<img>` buffers across mounted gallery cards.
 */
export function trimAllGalleryMemory() {
    /** @type {Set<Readonly<PluginMediaUrlPool>>} */
    const mediaPoolsToTrim = new Set();
    /** @type {Set<Readonly<PluginThumbnailPool>>} */
    const poolsToTrim = new Set();
    for (const entry of [...ACTIVE_GALLERY_LOADERS]) {
        if (entry.mediaUrlPool !== null) {
            mediaPoolsToTrim.add(entry.mediaUrlPool);
        }
        if (entry.thumbnailPool !== null) {
            poolsToTrim.add(entry.thumbnailPool);
        }
        entry.trimMemory();
    }
    for (const mediaPool of mediaPoolsToTrim) {
        mediaPool.trimMemory();
    }
    for (const pool of poolsToTrim) {
        pool.trimMemory();
    }
}

/**
 * Validates that a candidate direct SVG preview URL targets strictly a local vault route or Blob.
 * @param {unknown} rawUrl Candidate image URL.
 * @returns {rawUrl is string}
 */
function isSafeLocalSvgUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_SVG_URL_LENGTH) {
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
    if (typeof URL !== "function") {
        return false;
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
                parsed.pathname.startsWith("/vault/") &&
                parsed.pathname.length > 7
            );
        }
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            const lowerHost = parsed.hostname.toLowerCase();
            if (lowerHost === "stratomicon-plugin.localhost") {
                return parsed.pathname.startsWith("/vault/") && parsed.pathname.length > 7;
            }
            return parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(lowerHost);
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * Checks whether a Base64 payload string fits within `maxBytes` before decoding.
 * @param {string} rawBase64 Candidate Base64 string.
 * @param {number} maxBytes Maximum decoded byte ceiling.
 * @returns {boolean}
 */
function isWithinBase64ByteCap(rawBase64, maxBytes) {
    const maxChars = Math.ceil((maxBytes * 4) / 3) + 4;
    if (rawBase64.length > maxChars * 2) {
        return false;
    }
    const compactLength = WHITESPACE_PATTERN.test(rawBase64)
        ? rawBase64.replace(/\s+/g, "").length
        : rawBase64.length;
    return compactLength <= maxChars;
}

/**
 * Verifies that leading decoded bytes form a genuine `<svg>` document rather than disguised HTML.
 * @param {Uint8Array} bytes Decoded file bytes.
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
 * Reads vault binary Base64 bytes through the scoped transport adapter.
 * @param {any} transport Transport adapter.
 * @param {string} relativePath Vault-relative file path.
 * @returns {Promise<{ bytesBase64?: string, mimeType?: string } | null>}
 */
async function readVaultFileBase64Payload(transport, relativePath) {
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
 * Resolves a direct vault thumbnail URL when a test invokes the loader with a raw transport only.
 * @param {any} transport Transport adapter.
 * @param {ThumbnailSizeBucket} size Bucket name.
 * @param {string} relativePath Vault-relative path.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null}
 */
function resolveDirectThumbnailUrl(transport, size, relativePath, cacheBustToken) {
    if (typeof transport?.resolveVaultThumbnailUrl !== "function") {
        return null;
    }
    const baseUrl = transport.resolveVaultThumbnailUrl(size, relativePath);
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
 * Resolves a direct sandboxed vault file URL (`stratomicon-plugin://` or `/api/files/raw/`).
 * @param {any} transport Transport adapter.
 * @param {string} relativePath Vault-relative path.
 * @param {string | number | null} cacheBustToken Optional cache-bust token.
 * @returns {string | null}
 */
function resolveDirectVaultFileUrl(transport, relativePath, cacheBustToken) {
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
