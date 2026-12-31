// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Central-thumbnail-backed managed gallery loader and `trimPluginMemory` lifecycle registry for
 * `app-gallery`.
 *
 * Delegates all thumbnail rendering to the host `context.thumbnails` service (OS thumbnailers or
 * approved plugin `thumbnail_provider`s) with zero WebView `<canvas>` downscaling and strict
 * error propagation (no silent fallback to raw vault bytes on failure).
 */

/**
 * @typedef {{
 *   dispose: () => void,
 *   ownerDocument: Document | null,
 *   restoreIfTrimmed: () => void,
 *   restoreOnVisibilityChange: () => void,
 *   thumbnailPool: Readonly<PluginThumbnailPool> | null,
 *   trimMemory: () => void,
 * }} ManagedGalleryEntry
 */

/** @type {Set<ManagedGalleryEntry>} */
const ACTIVE_GALLERY_LOADERS = new Set();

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
 * fallback when bare unit-test mocks omit `createPool`.
 * @param {{
 *   canRestore?: (() => boolean) | null,
 *   globalObject?: StratomiconGlobalObject,
 *   imageElement: HTMLImageElement,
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
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    const size = options.size ?? "md";
    const preserveAnimation = Boolean(options.preserveAnimation);
    const ownedPool =
        !options.thumbnailPool && typeof options.thumbnails?.createPool === "function"
            ? options.thumbnails.createPool({ maxConcurrent: 4, maxEntries: 32 })
            : null;
    const thumbnailPool = options.thumbnailPool ?? ownedPool;

    /** @type {ThumbnailImageBinding | null} */
    let activeBinding = null;
    /** @type {(() => void) | null} */
    let activeRelease = null;
    /** @type {AbortController | null} */
    let inFlightController = null;
    let currentRelativePath = "";
    let disposed = false;
    let generation = 0;
    /** @type {string | number | null} */
    let lastCacheBustToken = null;
    let trimmed = false;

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

    const releaseActiveUrl = () => {
        if (activeRelease !== null) {
            const release = activeRelease;
            activeRelease = null;
            release();
        }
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

    const reportError = (error) => {
        clearImageSrc();
        const { code, message } = extractErrorDetails(error);
        imageElement.setAttribute("data-thumbnail-state", "error");
        imageElement.setAttribute("data-thumbnail-error-code", code);
        options.onError?.(message, code);
    };

    const load = (relativePath, loadOptions = {}) => {
        if (disposed) {
            return;
        }
        const normalizedPath = typeof relativePath === "string" ? relativePath.trim() : "";
        currentRelativePath = normalizedPath;
        lastCacheBustToken = loadOptions?.cacheBustToken ?? null;
        trimmed = false;
        const loadGeneration = ++generation;
        disposeActiveBinding();
        abortInFlight();
        releaseActiveUrl();

        if (normalizedPath.length === 0) {
            clearImageSrc();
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
                    clearImageSrc();
                    imageElement.setAttribute("data-thumbnail-state", "unsupported");
                    imageElement.setAttribute(
                        "data-thumbnail-animated",
                        result.animated ? "true" : "false"
                    );
                    options.onUnsupported?.(result);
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
        load(currentRelativePath, { cacheBustToken: lastCacheBustToken });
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
        disposeActiveBinding();
        ownedPool?.dispose();
        abortInFlight();
        clearImageSrc();
        ACTIVE_GALLERY_LOADERS.delete(entry);
        releaseVisibilityListener(ownerDocument);
    };

    /** @type {ManagedGalleryEntry} */
    const entry = {
        dispose,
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
    /** @type {Set<Readonly<PluginThumbnailPool>>} */
    const poolsToTrim = new Set();
    for (const entry of [...ACTIVE_GALLERY_LOADERS]) {
        if (entry.thumbnailPool !== null) {
            poolsToTrim.add(entry.thumbnailPool);
        }
        entry.trimMemory();
    }
    for (const pool of poolsToTrim) {
        pool.trimMemory();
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
