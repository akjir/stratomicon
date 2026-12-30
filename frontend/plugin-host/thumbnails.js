// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Central capability-scoped `context.thumbnails` and `context.previews` service for Core plugins,
 * `.nom` handlers, file handlers, and the host side of sandboxed external iframe RPC.
 *
 * Security and error invariants:
 * - Never silently falls back to WebView `<canvas>` downscaling or raw file bytes on failure;
 *   every OS backend or WASM provider error propagates strictly with its backend error code.
 * - Enforces manifest `file:read` for vault targets and declared + approved `system_fs:read` for
 *   desktop `system` targets.
 * - Preserves native animation only when `preserveAnimation: true` and the backend confirms an
 *   animated safe raster format (`GIF`, animated `WebP`, `APNG`; never `SVG`).
 */

import { hasHiddenOrInertAncestor } from "../shared/dom.js";
import { TransportError } from "../transport/errors.js";

/** @type {Set<{ dispose: () => void, isRestorableOnVisibility: () => boolean, ownerDocument: Document | null, restoreIfTrimmed: () => void, trimMemory: () => void }>} */
const ACTIVE_THUMBNAIL_BINDINGS = new Set();
/** @type {Set<{ dispose: () => void, trimMemory: () => void }>} */
const ACTIVE_THUMBNAIL_POOLS = new Set();

const DEFAULT_POOL_CONCURRENT = 4;
const DEFAULT_POOL_ENTRIES = 128;
const MAX_CACHE_BUST_TOKEN_CHARS = 128;
const MAX_POOL_CONCURRENT = 8;
const MAX_POOL_ENTRIES = 512;
const MAX_RPC_ANIMATED_PASSTHROUGH_BYTES = 8 * 1024 * 1024;
const MIN_POOL_CONCURRENT = 1;
const MIN_POOL_ENTRIES = 16;
const SAFE_ANIMATED_PASSTHROUGH_MIMES = new Set([
    "image/apng",
    "image/gif",
    "image/png",
    "image/webp",
]);
const VALID_THUMBNAIL_SIZES = new Set(["lg", "md", "sm", "xl"]);

/** @type {Map<Document, { cleanup: () => void, count: number }>} */
const VISIBILITY_LISTENERS_BY_DOCUMENT = new Map();

/**
 * Builds the frozen capability-scoped `context.previews` API for a verified plugin.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @returns {Readonly<PluginPreviewsApi>}
 */
export function createScopedPluginPreviewsApi(rawTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
    const transportKind = rawTransport?.kind ?? "plugin";

    return Object.freeze({
        async inspect(request) {
            const target = normalizeTarget(request?.target ?? request, transportKind);
            if (target.kind === "vault") {
                requirePluginPermission(plugin, "file:read", transportKind);
                const transportAdapter = /** @type {Record<string, any>} */ (rawTransport ?? {});
                if (typeof transportAdapter.pluginInspectVaultFilePreview === "function") {
                    return transportAdapter.pluginInspectVaultFilePreview(
                        pluginId,
                        target.relativePath
                    );
                }
                if (typeof transportAdapter.inspectVaultFilePreview === "function") {
                    return transportAdapter.inspectVaultFilePreview(target.relativePath);
                }
                throw new TransportError(
                    "transport_unavailable",
                    "Vault file preview inspection is unavailable in this environment.",
                    transportKind
                );
            }

            requireSystemFsReadPermission(plugin, transportKind);
            if (typeof rawTransport?.pluginInspectSystemFilePreview !== "function") {
                throw new TransportError(
                    "system_fs_unavailable",
                    "Desktop system file preview inspection is not available on this platform.",
                    transportKind
                );
            }
            return rawTransport.pluginInspectSystemFilePreview(pluginId, target.path);
        },
    });
}

/**
 * Builds the frozen capability-scoped `context.thumbnails` API for Core plugins and host views.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @param {{ globalObject?: StratomiconGlobalObject, signal?: AbortSignal | null }} [options] Optional runtime globals and lifecycle abort signal.
 * @returns {Readonly<PluginThumbnailsApi>}
 */
export function createScopedPluginThumbnailsApi(rawTransport, plugin, options = {}) {
    const pluginId = String(plugin?.id ?? "");
    const transportKind = rawTransport?.kind ?? "plugin";
    const globalObject = options.globalObject ?? globalThis;
    const lifecycleSignal = options.signal ?? null;
    let contextDisposed = Boolean(lifecycleSignal?.aborted);
    /** @type {Set<{ dispose: () => void, isRestorableOnVisibility: () => boolean, ownerDocument: Document | null, restoreIfTrimmed: () => void, trimMemory: () => void }>} */
    const scopedBindings = new Set();
    /** @type {Set<{ dispose: () => void, trimMemory: () => void }>} */
    const scopedPools = new Set();

    const disposeAllScopedResources = () => {
        contextDisposed = true;
        for (const poolEntry of [...scopedPools]) {
            try {
                poolEntry.dispose();
            } catch {
                // Isolate individual thumbnail pool cleanup errors.
            }
        }
        scopedPools.clear();
        for (const entry of [...scopedBindings]) {
            try {
                entry.dispose();
            } catch {
                // Isolate individual image binding cleanup errors.
            }
        }
        scopedBindings.clear();
    };
    if (
        lifecycleSignal !== null &&
        !contextDisposed &&
        typeof lifecycleSignal.addEventListener === "function"
    ) {
        lifecycleSignal.addEventListener("abort", disposeAllScopedResources, { once: true });
    }

    /**
     * Composes an optional caller `AbortSignal` with the plugin-view `lifecycleSignal` so either
     * cancellation aborts in-flight fetches without leaking listeners.
     * @param {AbortSignal | null} primarySignal
     * @param {AbortSignal | null} secondarySignal
     * @returns {{ cleanup: () => void, signal: AbortSignal | null }}
     */
    const composeAbortSignals = (primarySignal, secondarySignal) => {
        if (!primarySignal) {
            return { cleanup() {}, signal: secondarySignal };
        }
        if (!secondarySignal || primarySignal === secondarySignal) {
            return { cleanup() {}, signal: primarySignal };
        }
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
            return {
                cleanup() {},
                signal: AbortSignal.any([primarySignal, secondarySignal]),
            };
        }
        const linkedController = new AbortController();
        const abortLinked = () => {
            if (!linkedController.signal.aborted) {
                linkedController.abort();
            }
        };
        if (primarySignal.aborted || secondarySignal.aborted) {
            abortLinked();
            return { cleanup() {}, signal: linkedController.signal };
        }
        primarySignal.addEventListener("abort", abortLinked, { once: true });
        secondarySignal.addEventListener("abort", abortLinked, { once: true });
        return {
            cleanup() {
                primarySignal.removeEventListener("abort", abortLinked);
                secondarySignal.removeEventListener("abort", abortLinked);
            },
            signal: linkedController.signal,
        };
    };

    /**
     * Resolves a single vault or system thumbnail with strict error propagation.
     * @param {ThumbnailRequestOptions} requestOptions Request parameters.
     * @returns {Promise<ThumbnailClientResult>}
     */
    const request = async (requestOptions) => {
        const target = normalizeTarget(requestOptions?.target, transportKind);
        const size = normalizeBucketSize(requestOptions?.size, transportKind);
        const preserveAnimation = Boolean(requestOptions?.preserveAnimation);
        const requestSignal = requestOptions?.signal ?? null;
        const cacheBustToken = normalizeCacheBustToken(requestOptions?.cacheBustToken);
        throwIfAborted(lifecycleSignal, transportKind);
        throwIfAborted(requestSignal, transportKind);

        const composed = composeAbortSignals(requestSignal, lifecycleSignal);
        try {
            if (target.kind === "system") {
                requireSystemFsReadPermission(plugin, transportKind);
                const resolvedSystem = await resolveSystemThumbnailForHost(rawTransport, {
                    cacheBustToken,
                    globalObject,
                    path: target.path,
                    plugin,
                    pluginId,
                    preserveAnimation,
                    signal: composed.signal,
                    size,
                    transportKind,
                });
                if (lifecycleSignal?.aborted || requestSignal?.aborted) {
                    if (resolvedSystem.status === "ready") {
                        resolvedSystem.release?.();
                    }
                    throwIfAborted(lifecycleSignal, transportKind);
                    throwIfAborted(requestSignal, transportKind);
                }
                return resolvedSystem;
            }

            requirePluginPermission(plugin, "file:read", transportKind);
            const resolvedVault = await resolveVaultThumbnailForHost(rawTransport, {
                cacheBustToken,
                globalObject,
                pluginId,
                preserveAnimation,
                relativePath: target.relativePath,
                signal: composed.signal,
                size,
                transportKind,
            });
            if (lifecycleSignal?.aborted || requestSignal?.aborted) {
                if (resolvedVault.status === "ready") {
                    resolvedVault.release?.();
                }
                throwIfAborted(lifecycleSignal, transportKind);
                throwIfAborted(requestSignal, transportKind);
            }
            return resolvedVault;
        } finally {
            composed.cleanup();
        }
    };

    /**
     * Binds an `<img>` element to the central thumbnail pipeline with lazy `IntersectionObserver`
     * scheduling, monotonic generation cancellation, strict error propagation, and memory trimming.
     * @param {HTMLImageElement} imageElement Target image element.
     * @param {ThumbnailBindImageOptions} bindOptions Binding parameters and callbacks.
     * @returns {ThumbnailImageBinding}
     */
    const bindImage = (imageElement, bindOptions) => {
        if (contextDisposed || lifecycleSignal?.aborted) {
            return {
                dispose() {},
                reload() {},
                restoreIfTrimmed() {},
                trimMemory() {},
            };
        }
        return createThumbnailImageBinding(
            imageElement,
            bindOptions,
            request,
            globalObject,
            scopedBindings
        );
    };

    /**
     * Creates a bounded, singleflight, ref-counted LRU thumbnail pool scoped to this plugin context.
     * @param {PluginThumbnailPoolOptions} [poolOptions] Concurrency (`1..=8`) and LRU cache (`16..=512`) limits.
     * @returns {Readonly<PluginThumbnailPool>}
     */
    const createPool = (poolOptions = {}) =>
        createThumbnailPool({
            globalObject,
            isContextDisposed: () => contextDisposed || Boolean(lifecycleSignal?.aborted),
            poolOptions,
            requestThumbnail: request,
            scopedPools,
            transportKind,
        });

    /**
     * Trims all active managed thumbnail `<img>` bindings and thumbnail pools created through this
     * plugin context and revokes their owned Blob URLs without affecting sibling plugin contexts.
     */
    const trimMemory = () => {
        if (contextDisposed) {
            return;
        }
        for (const entry of [...scopedBindings]) {
            try {
                entry.trimMemory();
            } catch {
                // Isolate individual image binding cleanup errors.
            }
        }
        for (const poolEntry of [...scopedPools]) {
            try {
                poolEntry.trimMemory();
            } catch {
                // Isolate individual thumbnail pool trim errors.
            }
        }
    };

    return Object.freeze({
        bindImage,
        createPool,
        request,
        trimMemory,
    });
}

/**
 * Builds the host-side `thumbnails.request` RPC handler for sandboxed external iframe plugins,
 * returning bounded base64 bytes (including optional bounded native animated raster passthrough)
 * so isolated iframes keep `connect-src 'none'; img-src data: blob:;`.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @returns {(params: Record<string, any>) => Promise<ThumbnailResolution>}
 */
export function createSandboxThumbnailRpcHandler(rawTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
    const transportKind = rawTransport?.kind ?? "plugin";

    return async (params) => {
        const target = normalizeTarget(params?.target, transportKind);
        const size = normalizeBucketSize(params?.size, transportKind);
        const preserveAnimation = Boolean(params?.preserveAnimation);
        // Enforce strict type bounds on optional cacheBustToken at the untrusted RPC boundary;
        // backend IPC/POST RPCs bypass HTTP caching and key disk entries on `(size_bytes, mtime_ns)`.
        validateRpcCacheBustToken(params?.cacheBustToken, transportKind);

        if (target.kind === "system") {
            requireSystemFsReadPermission(plugin, transportKind);
            if (typeof rawTransport?.pluginGetSystemThumbnail !== "function") {
                throw new TransportError(
                    "system_fs_unavailable",
                    "Desktop system thumbnails are not available on this platform.",
                    transportKind
                );
            }
            return rawTransport.pluginGetSystemThumbnail(
                pluginId,
                target.path,
                size,
                preserveAnimation
            );
        }

        requirePluginPermission(plugin, "file:read", transportKind);
        const resolution = await fetchVaultThumbnailRpc(
            rawTransport,
            pluginId,
            target.relativePath,
            size,
            transportKind
        );
        if (resolution.status !== "ready" || !preserveAnimation || !resolution.animated) {
            return resolution;
        }
        return maybeAttachVaultAnimatedBytes(
            rawTransport,
            pluginId,
            target.relativePath,
            resolution
        );
    };
}

/**
 * Trims offscreen/managed thumbnail `<img>` elements and thumbnail pools and revokes owned Blob
 * URLs on `trimMemory`.
 */
export function trimAllThumbnailBindings() {
    for (const entry of [...ACTIVE_THUMBNAIL_BINDINGS]) {
        try {
            entry.trimMemory();
        } catch {
            // Isolate individual image binding cleanup errors.
        }
    }
    for (const poolEntry of [...ACTIVE_THUMBNAIL_POOLS]) {
        try {
            poolEntry.trimMemory();
        } catch {
            // Isolate individual thumbnail pool trim errors.
        }
    }
}

/**
 * Appends an optional cache-bust query parameter onto a validated thumbnail or vault URL.
 * @param {string} url Base URL.
 * @param {string | number | null} token Optional cache-bust revision token.
 * @returns {string}
 */
function appendCacheBustQuery(url, token) {
    if (token === null || token === undefined || token === "" || url.startsWith("blob:")) {
        return url;
    }
    const separator = url.includes("?") ? "&" : "?";
    return `${url}${separator}v=${encodeURIComponent(String(token))}`;
}

/**
 * Converts a base64 payload into a `blob:` URL (or `data:` URL in minimal test DOMs lacking `URL.createObjectURL`).
 * @param {string} bytesBase64 Standard base64 payload.
 * @param {string} contentType Canonical MIME type.
 * @param {StratomiconGlobalObject} globalObject Runtime globals.
 * @returns {{ release: () => void, url: string }}
 */
function createImageUrlFromBase64(bytesBase64, contentType, globalObject) {
    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | undefined} */ (
        globalObject?.URL
    );
    const BlobCtor = /** @type {typeof Blob | undefined} */ (globalObject?.Blob ?? globalThis.Blob);
    if (typeof urlBridge?.createObjectURL === "function" && typeof BlobCtor === "function") {
        const bytes = decodeBase64ToUint8Array(bytesBase64, globalObject);
        const blob = new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: contentType });
        const blobUrl = urlBridge.createObjectURL(blob);
        let released = false;
        return {
            release() {
                if (released) {
                    return;
                }
                released = true;
                try {
                    urlBridge.revokeObjectURL?.(blobUrl);
                } catch {
                    // Ignore already-revoked object URLs.
                }
            },
            url: blobUrl,
        };
    }
    return {
        release() {},
        url: `data:${contentType};base64,${bytesBase64}`,
    };
}

/**
 * Creates a leak-safe `<img>` thumbnail binding with optional lazy `IntersectionObserver`,
 * abort/generation cancellation, strict error reporting, and `trimMemory` lifecycle hooks.
 * @param {HTMLImageElement} imageElement Target image element.
 * @param {ThumbnailBindImageOptions} initialOptions Initial binding options.
 * @param {(options: ThumbnailRequestOptions) => Promise<ThumbnailClientResult>} requestThumbnail Request executor.
 * @param {StratomiconGlobalObject} globalObject Runtime globals.
 * @param {Set<{ dispose: () => void, isRestorableOnVisibility: () => boolean, ownerDocument: Document | null, restoreIfTrimmed: () => void, trimMemory: () => void }>} scopedBindings Per-context active binding set.
 * @returns {ThumbnailImageBinding}
 */
function createThumbnailImageBinding(
    imageElement,
    initialOptions,
    requestThumbnail,
    globalObject,
    scopedBindings
) {
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    let currentOptions = initialOptions;
    let disposed = false;
    let generation = 0;
    let inFlightController = /** @type {AbortController | null} */ (null);
    let activeRelease = /** @type {(() => void) | null} */ (null);
    let intersectionObserver = /** @type {IntersectionObserver | null} */ (null);
    let loadScheduled = false;
    let trimmed = false;

    const releaseActiveUrl = () => {
        if (activeRelease !== null) {
            const release = activeRelease;
            activeRelease = null;
            release();
        }
    };

    const disconnectObserver = () => {
        if (intersectionObserver !== null) {
            try {
                intersectionObserver.disconnect();
            } catch {
                // Ignore observer disconnect errors in minimal DOMs.
            }
            intersectionObserver = null;
        }
    };

    const abortInFlight = () => {
        if (inFlightController !== null) {
            try {
                inFlightController.abort();
            } catch {
                // Ignore abort errors.
            }
            inFlightController = null;
        }
    };

    const clearImage = () => {
        releaseActiveUrl();
        imageElement.removeAttribute("src");
    };

    const runLoad = async (loadGeneration) => {
        if (disposed || trimmed || loadGeneration !== generation) {
            return;
        }
        abortInFlight();
        const controller = new AbortController();
        inFlightController = controller;
        const externalSignal = currentOptions?.signal ?? null;
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted) {
                controller.abort();
            } else {
                externalSignal.addEventListener("abort", onExternalAbort, { once: true });
            }
        }
        imageElement.setAttribute("data-thumbnail-state", "loading");
        imageElement.removeAttribute("data-thumbnail-error-code");

        try {
            const result = await requestThumbnail({
                cacheBustToken: currentOptions?.cacheBustToken ?? null,
                preserveAnimation: Boolean(currentOptions?.preserveAnimation),
                signal: controller.signal,
                size: currentOptions?.size ?? "md",
                target: currentOptions?.target,
            });
            if (disposed || trimmed || loadGeneration !== generation) {
                if (result.status === "ready") {
                    result.release();
                }
                return;
            }
            if (result.status === "unsupported") {
                clearImage();
                imageElement.setAttribute("data-thumbnail-state", "unsupported");
                imageElement.setAttribute("data-thumbnail-animated", result.animated ? "true" : "false");
                currentOptions?.onUnsupported?.(result);
                return;
            }

            releaseActiveUrl();
            activeRelease = result.release;
            imageElement.setAttribute("data-thumbnail-state", "ready");
            imageElement.setAttribute("data-thumbnail-animated", result.animated ? "true" : "false");
            imageElement.setAttribute("data-thumbnail-provider", result.providerId);
            imageElement.src = result.url;
            currentOptions?.onLoaded?.({
                animated: result.animated,
                cacheHit: result.cacheHit,
                contentType: result.contentType,
                etag: result.etag,
                height: result.height,
                providerId: result.providerId,
                sourceHeight: result.sourceHeight,
                sourceWidth: result.sourceWidth,
                url: result.url,
                width: result.width,
            });
        } catch (error) {
            if (disposed || trimmed || loadGeneration !== generation || controller.signal.aborted) {
                return;
            }
            clearImage();
            const code =
                typeof (/** @type {{ code?: unknown }} */ (error)?.code) === "string"
                    ? /** @type {{ code: string }} */ (error).code
                    : "thumbnail_load_failed";
            imageElement.setAttribute("data-thumbnail-state", "error");
            imageElement.setAttribute("data-thumbnail-error-code", code);
            currentOptions?.onError?.(error);
        } finally {
            if (externalSignal) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
            if (inFlightController === controller) {
                inFlightController = null;
            }
        }
    };

    const scheduleLoad = () => {
        if (disposed || trimmed || !currentOptions?.target) {
            return;
        }
        const loadGeneration = ++generation;
        disconnectObserver();
        loadScheduled = true;

        const useLazy = currentOptions?.lazy !== false;
        const ObserverCtor = /** @type {typeof IntersectionObserver | undefined} */ (
            globalObject?.IntersectionObserver
        );
        if (useLazy && typeof ObserverCtor === "function") {
            intersectionObserver = new ObserverCtor(
                (entries) => {
                    if (disposed || trimmed || loadGeneration !== generation) {
                        return;
                    }
                    const visible = entries.some((entry) => entry.isIntersecting);
                    if (visible) {
                        disconnectObserver();
                        void runLoad(loadGeneration);
                    }
                },
                { rootMargin: "200px" }
            );
            intersectionObserver.observe(imageElement);
            return;
        }
        void runLoad(loadGeneration);
    };

    /** @type {{ dispose: () => void, isRestorableOnVisibility: () => boolean, ownerDocument: Document | null, restoreIfTrimmed: () => void, trimMemory: () => void }} */
    const registryEntry = {
        dispose() {
            binding.dispose();
        },
        isRestorableOnVisibility() {
            return isThumbnailElementVisibleForRestore(imageElement);
        },
        ownerDocument,
        restoreIfTrimmed() {
            if (disposed || !trimmed) {
                return;
            }
            trimmed = false;
            if (loadScheduled) {
                scheduleLoad();
            }
        },
        trimMemory() {
            if (disposed || trimmed) {
                return;
            }
            trimmed = true;
            generation += 1;
            disconnectObserver();
            abortInFlight();
            clearImage();
        },
    };

    const binding = {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            generation += 1;
            disconnectObserver();
            abortInFlight();
            clearImage();
            ACTIVE_THUMBNAIL_BINDINGS.delete(registryEntry);
            scopedBindings.delete(registryEntry);
            releaseVisibilityListener(ownerDocument);
        },
        reload(nextOptions) {
            if (disposed) {
                return;
            }
            if (nextOptions && typeof nextOptions === "object") {
                currentOptions = { ...currentOptions, ...nextOptions };
            }
            trimmed = false;
            scheduleLoad();
        },
        restoreIfTrimmed() {
            registryEntry.restoreIfTrimmed();
        },
        trimMemory() {
            registryEntry.trimMemory();
        },
    };

    ACTIVE_THUMBNAIL_BINDINGS.add(registryEntry);
    scopedBindings.add(registryEntry);
    acquireVisibilityListener(ownerDocument);
    scheduleLoad();
    return binding;
}

/**
 * Clamps a numeric pool configuration value into `[minValue, maxValue]`, returning `fallback`
 * for non-finite inputs.
 * @param {unknown} rawValue Candidate bound value.
 * @param {number} fallback Default value.
 * @param {number} minValue Inclusive minimum.
 * @param {number} maxValue Inclusive maximum.
 * @returns {number}
 */
function clampPoolInteger(rawValue, fallback, minValue, maxValue) {
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
        return fallback;
    }
    return Math.min(maxValue, Math.max(minValue, Math.floor(rawValue)));
}

/**
 * Builds a bounded, singleflight, ref-counted LRU thumbnail pool with priority scheduling,
 * shared abort ref-counting, `IntersectionObserver` image binding, and `trimMemory` lifecycle hooks.
 * @param {{
 *   globalObject: StratomiconGlobalObject,
 *   isContextDisposed: () => boolean,
 *   poolOptions?: PluginThumbnailPoolOptions,
 *   requestThumbnail: (options: ThumbnailRequestOptions) => Promise<ThumbnailClientResult>,
 *   scopedPools: Set<{ dispose: () => void, trimMemory: () => void }>,
 *   transportKind: string,
 * }} deps Bound pool runtime dependencies.
 * @returns {Readonly<PluginThumbnailPool>}
 */
function createThumbnailPool(deps) {
    const {
        globalObject,
        isContextDisposed,
        poolOptions = {},
        requestThumbnail,
        scopedPools,
        transportKind,
    } = deps;
    const maxConcurrent = clampPoolInteger(
        poolOptions?.maxConcurrent,
        DEFAULT_POOL_CONCURRENT,
        MIN_POOL_CONCURRENT,
        MAX_POOL_CONCURRENT
    );
    const maxEntries = clampPoolInteger(
        poolOptions?.maxEntries,
        DEFAULT_POOL_ENTRIES,
        MIN_POOL_ENTRIES,
        MAX_POOL_ENTRIES
    );

    let poolDisposed = isContextDisposed();
    let activeCount = 0;
    /** @type {Map<string, { key: string, refCount: number, released: boolean, result: Extract<ThumbnailClientResult, { status: "ready" }> }>} */
    const cache = new Map();
    /** @type {Map<string, { abortController: AbortController, key: string, priority: "high" | "low", request: { cacheBustToken: string | number | null, preserveAnimation: boolean, size: ThumbnailSizeBucket, target: ThumbnailTarget }, started: boolean, waiters: Set<{ cleanupSignal: () => void, kind: "acquire" | "bind" | "prefetch", priority: "high" | "low", reject: (error: unknown) => void, resolve: (value: any) => void, settled: boolean }> }>} */
    const inflightByKey = new Map();
    /** @type {Set<any>} */
    const highQueue = new Set();
    /** @type {Set<any>} */
    const lowQueue = new Set();
    /** @type {Set<{ dispose: () => void, isRestorableOnVisibility: () => boolean, ownerDocument: Document | null, restoreIfTrimmed: () => void, trimMemory: () => void }>} */
    const poolBindings = new Set();

    const makeAbortError = () =>
        new TransportError("aborted", "Thumbnail request was aborted.", transportKind);

    const releaseCacheEntry = (entry) => {
        if (entry.released) {
            return;
        }
        entry.released = true;
        try {
            entry.result.release();
        } catch {
            // Isolate individual Blob URL / resource release errors.
        }
    };

    const evictUnpinnedOverflow = () => {
        if (cache.size <= maxEntries) {
            return;
        }
        for (const [key, entry] of [...cache.entries()]) {
            if (cache.size <= maxEntries) {
                break;
            }
            if (entry.refCount === 0) {
                cache.delete(key);
                releaseCacheEntry(entry);
            }
        }
    };

    const createPinHandle = (entry) => {
        entry.refCount += 1;
        let handleReleased = false;
        return Object.freeze({
            key: entry.key,
            release() {
                if (handleReleased) {
                    return;
                }
                handleReleased = true;
                entry.refCount = Math.max(0, entry.refCount - 1);
                if (!poolDisposed && entry.refCount === 0 && cache.size > maxEntries) {
                    evictUnpinnedOverflow();
                }
            },
            result: entry.result,
            url: entry.result.url,
        });
    };

    /**
     * Normalizes a pool request and builds its collision-free canonical cache key.
     * @param {ThumbnailRequestOptions | ThumbnailBindImageOptions | null | undefined} rawRequest
     */
    const normalizePoolRequest = (rawRequest) => {
        const rawTarget = /** @type {Record<string, unknown> | null | undefined} */ (
            rawRequest?.target
        );
        const target = normalizeTarget(rawTarget, transportKind);
        const size = normalizeBucketSize(rawRequest?.size, transportKind);
        const preserveAnimation = Boolean(rawRequest?.preserveAnimation);
        const cacheBustToken = normalizeCacheBustToken(rawRequest?.cacheBustToken);
        const rawGrantToken =
            typeof rawTarget?.grantToken === "string" ? rawTarget.grantToken.trim() : "";
        const targetIdentity =
            target.kind === "vault"
                ? target.relativePath
                : rawGrantToken.length > 0
                  ? `${target.path}\u0000${rawGrantToken}`
                  : target.path;
        const key = JSON.stringify([
            target.kind,
            targetIdentity,
            size,
            preserveAnimation ? 1 : 0,
            cacheBustToken === null ? "" : String(cacheBustToken),
        ]);
        return { cacheBustToken, key, preserveAnimation, size, target };
    };

    const dequeueNextTask = () => {
        if (highQueue.size > 0) {
            const nextHigh = highQueue.values().next().value;
            highQueue.delete(nextHigh);
            return nextHigh;
        }
        if (lowQueue.size > 0) {
            const nextLow = lowQueue.values().next().value;
            lowQueue.delete(nextLow);
            return nextLow;
        }
        return null;
    };

    const settleWaiterAborted = (waiter) => {
        if (waiter.settled) {
            return;
        }
        waiter.settled = true;
        waiter.cleanupSignal();
        if (waiter.kind === "prefetch") {
            waiter.resolve(false);
        } else {
            waiter.reject(makeAbortError());
        }
    };

    const startTask = (task) => {
        task.started = true;
        activeCount += 1;
        void (async () => {
            try {
                const result = await requestThumbnail({
                    cacheBustToken: task.request.cacheBustToken,
                    preserveAnimation: task.request.preserveAnimation,
                    signal: task.abortController.signal,
                    size: task.request.size,
                    target: task.request.target,
                });
                if (poolDisposed || isContextDisposed() || task.waiters.size === 0) {
                    if (result.status === "ready") {
                        try {
                            result.release();
                        } catch {
                            // Ignore release errors on abandoned loads.
                        }
                    }
                    for (const waiter of [...task.waiters]) {
                        task.waiters.delete(waiter);
                        settleWaiterAborted(waiter);
                    }
                    return;
                }
                if (result.status === "unsupported") {
                    for (const waiter of [...task.waiters]) {
                        task.waiters.delete(waiter);
                        if (waiter.settled) {
                            continue;
                        }
                        waiter.settled = true;
                        waiter.cleanupSignal();
                        if (waiter.kind === "prefetch") {
                            waiter.resolve(false);
                        } else if (waiter.kind === "bind") {
                            waiter.resolve({ info: result, status: "unsupported" });
                        } else {
                            waiter.resolve(null);
                        }
                    }
                    return;
                }

                const existing = cache.get(task.key);
                if (existing && existing.refCount === 0) {
                    cache.delete(task.key);
                    releaseCacheEntry(existing);
                }
                const entry = {
                    key: task.key,
                    refCount: 0,
                    released: false,
                    result,
                };
                cache.set(task.key, entry);

                /** @type {Array<() => void>} */
                const deliveries = [];
                for (const waiter of [...task.waiters]) {
                    task.waiters.delete(waiter);
                    if (waiter.settled) {
                        continue;
                    }
                    waiter.settled = true;
                    waiter.cleanupSignal();
                    if (waiter.kind === "prefetch") {
                        deliveries.push(() => waiter.resolve(true));
                    } else if (waiter.kind === "bind") {
                        const handle = createPinHandle(entry);
                        deliveries.push(() => waiter.resolve({ handle, status: "ready" }));
                    } else {
                        const handle = createPinHandle(entry);
                        deliveries.push(() => waiter.resolve(handle));
                    }
                }
                evictUnpinnedOverflow();
                for (const deliver of deliveries) {
                    deliver();
                }
            } catch (error) {
                for (const waiter of [...task.waiters]) {
                    task.waiters.delete(waiter);
                    if (waiter.settled) {
                        continue;
                    }
                    waiter.settled = true;
                    waiter.cleanupSignal();
                    if (waiter.kind === "prefetch") {
                        waiter.resolve(false);
                    } else {
                        waiter.reject(error);
                    }
                }
            } finally {
                activeCount = Math.max(0, activeCount - 1);
                if (inflightByKey.get(task.key) === task) {
                    inflightByKey.delete(task.key);
                }
                pumpQueue();
            }
        })();
    };

    const pumpQueue = () => {
        if (poolDisposed || isContextDisposed()) {
            return;
        }
        while (activeCount < maxConcurrent) {
            const nextTask = dequeueNextTask();
            if (nextTask === null) {
                break;
            }
            startTask(nextTask);
        }
    };

    /**
     * @param {ThumbnailRequestOptions | ThumbnailBindImageOptions} rawRequest
     * @param {"high" | "low"} priority
     * @param {"acquire" | "bind" | "prefetch"} kind
     * @param {AbortSignal | null} callerSignal
     */
    const enqueueOrJoin = (rawRequest, priority, kind, callerSignal) => {
        if (poolDisposed || isContextDisposed()) {
            if (kind === "prefetch") {
                return Promise.resolve(false);
            }
            if (kind === "bind") {
                return Promise.resolve({ status: "disposed" });
            }
            return Promise.resolve(null);
        }
        if (callerSignal?.aborted) {
            return kind === "prefetch"
                ? Promise.resolve(false)
                : Promise.reject(makeAbortError());
        }
        let normalized;
        try {
            normalized = normalizePoolRequest(rawRequest);
        } catch (error) {
            return kind === "prefetch" ? Promise.resolve(false) : Promise.reject(error);
        }

        const cached = cache.get(normalized.key);
        if (cached && !cached.released) {
            cache.delete(normalized.key);
            cache.set(normalized.key, cached);
            if (kind === "prefetch") {
                return Promise.resolve(true);
            }
            const handle = createPinHandle(cached);
            return kind === "bind"
                ? Promise.resolve({ handle, status: "ready" })
                : Promise.resolve(handle);
        }

        let task = inflightByKey.get(normalized.key) ?? null;
        if (task !== null) {
            if (priority === "high" && task.priority === "low") {
                task.priority = "high";
                if (!task.started && lowQueue.delete(task)) {
                    highQueue.add(task);
                }
            }
        } else {
            task = {
                abortController: new AbortController(),
                key: normalized.key,
                priority,
                request: normalized,
                started: false,
                waiters: new Set(),
            };
            inflightByKey.set(normalized.key, task);
            if (priority === "high") {
                highQueue.add(task);
            } else {
                lowQueue.add(task);
            }
        }

        const activeTask = task;
        return new Promise((resolve, reject) => {
            const waiter = {
                cleanupSignal() {},
                kind,
                priority,
                reject,
                resolve,
                settled: false,
            };
            if (callerSignal && typeof callerSignal.addEventListener === "function") {
                const onCallerAbort = () => {
                    activeTask.waiters.delete(waiter);
                    settleWaiterAborted(waiter);
                    if (activeTask.waiters.size === 0) {
                        if (inflightByKey.get(activeTask.key) === activeTask) {
                            inflightByKey.delete(activeTask.key);
                        }
                        if (!activeTask.started) {
                            highQueue.delete(activeTask);
                            lowQueue.delete(activeTask);
                        }
                        try {
                            activeTask.abortController.abort();
                        } catch {
                            // Ignore abort listener failures.
                        }
                    } else if (!activeTask.started && activeTask.priority === "high") {
                        let hasHighWaiter = false;
                        for (const remaining of activeTask.waiters) {
                            if (remaining.priority === "high") {
                                hasHighWaiter = true;
                                break;
                            }
                        }
                        if (!hasHighWaiter && highQueue.delete(activeTask)) {
                            activeTask.priority = "low";
                            lowQueue.add(activeTask);
                        }
                    }
                };
                callerSignal.addEventListener("abort", onCallerAbort, { once: true });
                waiter.cleanupSignal = () => {
                    callerSignal.removeEventListener("abort", onCallerAbort);
                };
            }
            activeTask.waiters.add(waiter);
            pumpQueue();
        });
    };

    const acquire = (requestOptions, acquireOptions = {}) => {
        const priority = acquireOptions?.priority === "low" ? "low" : "high";
        const signal = acquireOptions?.signal ?? requestOptions?.signal ?? null;
        return /** @type {Promise<Readonly<PluginThumbnailPoolHandle> | null>} */ (
            enqueueOrJoin(requestOptions, priority, "acquire", signal)
        );
    };

    const prefetch = (requestOptions, prefetchOptions = {}) => {
        const signal = prefetchOptions?.signal ?? requestOptions?.signal ?? null;
        return /** @type {Promise<boolean>} */ (
            enqueueOrJoin(requestOptions, "low", "prefetch", signal)
        );
    };

    const bindImage = (imageElement, initialRequest, initialBindOptions = {}) => {
        if (poolDisposed || isContextDisposed()) {
            return {
                dispose() {},
                reload() {},
                restoreIfTrimmed() {},
                trimMemory() {},
            };
        }
        const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
        let currentOptions = /** @type {ThumbnailBindImageOptions & PluginThumbnailPoolBindOptions} */ ({
            ...(initialRequest ?? {}),
            ...(initialBindOptions ?? {}),
        });
        let bindingDisposed = false;
        let generation = 0;
        let loadScheduled = false;
        let trimmed = false;
        /** @type {AbortController | null} */
        let inFlightController = null;
        /** @type {Readonly<PluginThumbnailPoolHandle> | null} */
        let activeHandle = null;
        /** @type {IntersectionObserver | null} */
        let intersectionObserver = null;
        /** @type {(() => void) | null} */
        let externalSignalCleanup = null;

        const clearExternalSignal = () => {
            if (externalSignalCleanup !== null) {
                const cleanup = externalSignalCleanup;
                externalSignalCleanup = null;
                cleanup();
            }
        };

        const releaseActiveHandle = () => {
            if (activeHandle !== null) {
                const handle = activeHandle;
                activeHandle = null;
                handle.release();
            }
        };

        const disconnectObserver = () => {
            if (intersectionObserver !== null) {
                try {
                    intersectionObserver.disconnect();
                } catch {
                    // Ignore observer teardown errors in minimal DOMs.
                }
                intersectionObserver = null;
            }
        };

        const abortInFlight = () => {
            if (inFlightController !== null) {
                try {
                    inFlightController.abort();
                } catch {
                    // Ignore abort errors.
                }
                inFlightController = null;
            }
        };

        const clearImage = () => {
            releaseActiveHandle();
            imageElement.removeAttribute("src");
        };

        const runLoad = async (loadGeneration) => {
            if (bindingDisposed || trimmed || poolDisposed || loadGeneration !== generation) {
                return;
            }
            abortInFlight();
            const controller = new AbortController();
            inFlightController = controller;
            imageElement.setAttribute("data-thumbnail-state", "loading");
            imageElement.removeAttribute("data-thumbnail-error-code");
            const priority = currentOptions.priority === "low" ? "low" : "high";
            try {
                const outcome = await enqueueOrJoin(
                    currentOptions,
                    priority,
                    "bind",
                    controller.signal
                );
                if (bindingDisposed || trimmed || poolDisposed || loadGeneration !== generation) {
                    if (outcome?.status === "ready") {
                        outcome.handle.release();
                    }
                    return;
                }
                if (!outcome || outcome.status === "disposed") {
                    return;
                }
                if (outcome.status === "unsupported") {
                    clearImage();
                    imageElement.setAttribute("data-thumbnail-state", "unsupported");
                    imageElement.setAttribute(
                        "data-thumbnail-animated",
                        outcome.info.animated ? "true" : "false"
                    );
                    currentOptions.onUnsupported?.(outcome.info);
                    return;
                }
                releaseActiveHandle();
                activeHandle = outcome.handle;
                const meta = outcome.handle.result;
                imageElement.setAttribute("data-thumbnail-state", "ready");
                imageElement.setAttribute(
                    "data-thumbnail-animated",
                    meta.animated ? "true" : "false"
                );
                imageElement.setAttribute("data-thumbnail-provider", meta.providerId);
                imageElement.src = outcome.handle.url;
                currentOptions.onLoaded?.({
                    animated: meta.animated,
                    cacheHit: meta.cacheHit,
                    contentType: meta.contentType,
                    etag: meta.etag,
                    height: meta.height,
                    providerId: meta.providerId,
                    sourceHeight: meta.sourceHeight,
                    sourceWidth: meta.sourceWidth,
                    url: outcome.handle.url,
                    width: meta.width,
                });
            } catch (error) {
                if (
                    bindingDisposed ||
                    trimmed ||
                    poolDisposed ||
                    loadGeneration !== generation ||
                    controller.signal.aborted
                ) {
                    return;
                }
                clearImage();
                const code =
                    typeof (/** @type {{ code?: unknown }} */ (error)?.code) === "string"
                        ? /** @type {{ code: string }} */ (error).code
                        : "thumbnail_load_failed";
                imageElement.setAttribute("data-thumbnail-state", "error");
                imageElement.setAttribute("data-thumbnail-error-code", code);
                currentOptions.onError?.(error);
            } finally {
                if (inFlightController === controller) {
                    inFlightController = null;
                }
            }
        };

        const scheduleLoad = () => {
            if (bindingDisposed || trimmed || poolDisposed || !currentOptions?.target) {
                return;
            }
            const loadGeneration = ++generation;
            disconnectObserver();
            loadScheduled = true;

            const useLazy = currentOptions.lazy !== false;
            const ObserverCtor = /** @type {typeof IntersectionObserver | undefined} */ (
                globalObject?.IntersectionObserver
            );
            if (useLazy && typeof ObserverCtor === "function") {
                intersectionObserver = new ObserverCtor(
                    (entries) => {
                        if (bindingDisposed || trimmed || poolDisposed) {
                            return;
                        }
                        const visible = entries.some((entry) => entry.isIntersecting);
                        if (visible) {
                            if (activeHandle === null && inFlightController === null) {
                                const visibleGen = ++generation;
                                void runLoad(visibleGen);
                            }
                        } else {
                            generation += 1;
                            abortInFlight();
                            clearImage();
                        }
                    },
                    { rootMargin: "200px" }
                );
                intersectionObserver.observe(imageElement);
                return;
            }
            void runLoad(loadGeneration);
        };

        const attachExternalSignal = () => {
            clearExternalSignal();
            const extSignal = currentOptions?.signal ?? null;
            if (!extSignal) {
                return;
            }
            if (extSignal.aborted) {
                binding.dispose();
                return;
            }
            if (typeof extSignal.addEventListener === "function") {
                const onAbort = () => binding.dispose();
                extSignal.addEventListener("abort", onAbort, { once: true });
                externalSignalCleanup = () => extSignal.removeEventListener("abort", onAbort);
            }
        };

        const registryEntry = {
            dispose() {
                binding.dispose();
            },
            isRestorableOnVisibility() {
                return !poolDisposed && isThumbnailElementVisibleForRestore(imageElement);
            },
            ownerDocument,
            restoreIfTrimmed() {
                if (bindingDisposed || poolDisposed || !trimmed) {
                    return;
                }
                trimmed = false;
                if (loadScheduled) {
                    scheduleLoad();
                }
            },
            trimMemory() {
                if (bindingDisposed || trimmed) {
                    return;
                }
                trimmed = true;
                generation += 1;
                disconnectObserver();
                abortInFlight();
                clearImage();
            },
        };

        const binding = {
            dispose() {
                if (bindingDisposed) {
                    return;
                }
                bindingDisposed = true;
                generation += 1;
                clearExternalSignal();
                disconnectObserver();
                abortInFlight();
                clearImage();
                poolBindings.delete(registryEntry);
                ACTIVE_THUMBNAIL_BINDINGS.delete(registryEntry);
                releaseVisibilityListener(ownerDocument);
            },
            reload(nextRequestOrOptions, nextOptions) {
                if (bindingDisposed || poolDisposed) {
                    return;
                }
                if (nextRequestOrOptions && typeof nextRequestOrOptions === "object") {
                    currentOptions = {
                        ...currentOptions,
                        ...nextRequestOrOptions,
                        ...(nextOptions && typeof nextOptions === "object" ? nextOptions : {}),
                    };
                }
                trimmed = false;
                attachExternalSignal();
                if (!bindingDisposed) {
                    abortInFlight();
                    releaseActiveHandle();
                    scheduleLoad();
                }
            },
            restoreIfTrimmed() {
                registryEntry.restoreIfTrimmed();
            },
            trimMemory() {
                registryEntry.trimMemory();
            },
        };

        poolBindings.add(registryEntry);
        ACTIVE_THUMBNAIL_BINDINGS.add(registryEntry);
        acquireVisibilityListener(ownerDocument);
        attachExternalSignal();
        if (!bindingDisposed) {
            scheduleLoad();
        }
        return binding;
    };

    const trimMemory = () => {
        if (poolDisposed) {
            return;
        }
        for (const bindingEntry of [...poolBindings]) {
            try {
                bindingEntry.trimMemory();
            } catch {
                // Isolate individual pool binding trim errors.
            }
        }
        for (const task of [...lowQueue]) {
            lowQueue.delete(task);
            if (inflightByKey.get(task.key) === task) {
                inflightByKey.delete(task.key);
            }
            for (const waiter of [...task.waiters]) {
                task.waiters.delete(waiter);
                settleWaiterAborted(waiter);
            }
        }
        for (const [key, entry] of [...cache.entries()]) {
            if (entry.refCount === 0) {
                cache.delete(key);
                releaseCacheEntry(entry);
            }
        }
    };

    const getStats = () => {
        let pinnedCount = 0;
        for (const entry of cache.values()) {
            if (entry.refCount > 0) {
                pinnedCount += 1;
            }
        }
        return Object.freeze({
            activeCount,
            cacheSize: cache.size,
            maxConcurrent,
            maxEntries,
            pinnedCount,
            queuedCount: highQueue.size + lowQueue.size,
        });
    };

    const dispose = () => {
        if (poolDisposed) {
            return;
        }
        poolDisposed = true;
        ACTIVE_THUMBNAIL_POOLS.delete(poolRegistryEntry);
        scopedPools.delete(poolRegistryEntry);
        for (const bindingEntry of [...poolBindings]) {
            try {
                bindingEntry.dispose();
            } catch {
                // Isolate individual pool binding disposal errors.
            }
        }
        poolBindings.clear();
        for (const queue of [highQueue, lowQueue]) {
            for (const task of [...queue]) {
                queue.delete(task);
                if (inflightByKey.get(task.key) === task) {
                    inflightByKey.delete(task.key);
                }
                for (const waiter of [...task.waiters]) {
                    task.waiters.delete(waiter);
                    settleWaiterAborted(waiter);
                }
            }
        }
        for (const task of [...inflightByKey.values()]) {
            inflightByKey.delete(task.key);
            try {
                task.abortController.abort();
            } catch {
                // Ignore abort failures on pool dispose.
            }
            for (const waiter of [...task.waiters]) {
                task.waiters.delete(waiter);
                settleWaiterAborted(waiter);
            }
        }
        for (const [key, entry] of [...cache.entries()]) {
            cache.delete(key);
            releaseCacheEntry(entry);
        }
    };

    const poolRegistryEntry = { dispose, trimMemory };
    if (!poolDisposed) {
        ACTIVE_THUMBNAIL_POOLS.add(poolRegistryEntry);
        scopedPools.add(poolRegistryEntry);
    }

    return Object.freeze({
        acquire,
        bindImage,
        dispose,
        getStats,
        prefetch,
        trimMemory,
    });
}

/**
 * Decodes RFC 4648 base64 into a `Uint8Array` across browser and Node runtimes.
 * @param {string} base64 Encoded string.
 * @param {StratomiconGlobalObject} globalObject Runtime globals.
 * @returns {Uint8Array}
 */
function decodeBase64ToUint8Array(base64, globalObject) {
    if (typeof globalObject?.atob === "function") {
        const binary = globalObject.atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
    }
    const bufferCtor = /** @type {{ from?: (value: string, encoding: string) => Uint8Array } | undefined} */ (
        /** @type {Record<string, any>} */ (globalThis).Buffer
    );
    if (typeof bufferCtor?.from === "function") {
        return new Uint8Array(bufferCtor.from(base64, "base64"));
    }
    return new Uint8Array(0);
}

/**
 * Invokes plugin-scoped or host-scoped vault thumbnail RPC.
 * @param {any} rawTransport Underlying transport.
 * @param {string} pluginId Verified plugin identifier.
 * @param {string} relativePath Normalized vault-relative path.
 * @param {ThumbnailSizeBucket} size Bucket name.
 * @param {string} transportKind Transport identifier.
 * @returns {Promise<ThumbnailResolution>}
 */
async function fetchVaultThumbnailRpc(rawTransport, pluginId, relativePath, size, transportKind) {
    if (pluginId.length > 0 && typeof rawTransport?.pluginGetVaultThumbnail === "function") {
        return rawTransport.pluginGetVaultThumbnail(pluginId, relativePath, size);
    }
    if (typeof rawTransport?.getVaultThumbnail === "function") {
        return rawTransport.getVaultThumbnail(relativePath, size);
    }
    throw new TransportError(
        "transport_unavailable",
        "Vault thumbnail generation is unavailable in this environment.",
        transportKind
    );
}

/**
 * Returns true when the current runtime can issue `HEAD` probes to `url` via `fetch`.
 * @param {StratomiconGlobalObject} globalObject Runtime globals.
 * @param {string} url Candidate thumbnail URL.
 * @returns {boolean}
 */
function canHeadProbeThumbnailUrl(globalObject, url) {
    if (typeof globalObject?.fetch !== "function") {
        return false;
    }
    const isNode = Boolean(
        /** @type {{ process?: { versions?: { node?: string } } }} */ (globalThis)?.process?.versions
            ?.node
    );
    if (url.startsWith("http://") || url.startsWith("https://")) {
        return !isNode || globalObject.fetch !== globalThis.fetch;
    }
    return !isNode;
}

/**
 * Replaces static PNG bytes with bounded original animated bytes for sandboxed external iframes
 * when `preserveAnimation: true` and the vault file is a verified animated safe raster image.
 * @param {any} rawTransport Underlying transport.
 * @param {string} pluginId Verified plugin ID.
 * @param {string} relativePath Vault-relative path.
 * @param {Extract<ThumbnailResolution, { status: "ready" }>} resolution Static thumbnail resolution.
 * @returns {Promise<Extract<ThumbnailResolution, { status: "ready" }>>}
 */
async function maybeAttachVaultAnimatedBytes(rawTransport, pluginId, relativePath, resolution) {
    const readBase64 =
        typeof rawTransport?.pluginReadVaultFileBase64 === "function"
            ? () => rawTransport.pluginReadVaultFileBase64(pluginId, relativePath)
            : typeof rawTransport?.readVaultFileBase64 === "function"
              ? () => rawTransport.readVaultFileBase64(relativePath)
              : null;
    if (readBase64 === null) {
        return resolution;
    }
    try {
        const binary = await readBase64();
        const mime = String(binary?.mimeType ?? "").split(";")[0].trim().toLowerCase();
        const sizeBytes = Number(binary?.sizeBytes ?? 0);
        if (
            typeof binary?.bytesBase64 === "string" &&
            binary.bytesBase64.length > 0 &&
            SAFE_ANIMATED_PASSTHROUGH_MIMES.has(mime) &&
            Number.isFinite(sizeBytes) &&
            sizeBytes > 0 &&
            sizeBytes <= MAX_RPC_ANIMATED_PASSTHROUGH_BYTES
        ) {
            return {
                ...resolution,
                bytesBase64: binary.bytesBase64,
                contentType: mime,
                height: resolution.sourceHeight ?? resolution.height,
                width: resolution.sourceWidth ?? resolution.width,
            };
        }
    } catch {
        // Keep the already-validated static PNG thumbnail if animated passthrough exceeds bounds.
    }
    return resolution;
}

/**
 * Validates a discrete thumbnail size bucket token, defaulting to `"md"`.
 * @param {unknown} rawSize Candidate bucket name.
 * @param {string} transportKind Transport identifier.
 * @returns {ThumbnailSizeBucket}
 */
function normalizeBucketSize(rawSize, transportKind) {
    if (rawSize === undefined || rawSize === null || rawSize === "") {
        return "md";
    }
    if (typeof rawSize !== "string" || !VALID_THUMBNAIL_SIZES.has(rawSize)) {
        throw new TransportError(
            "invalid_thumbnail_bucket",
            "Thumbnail size bucket must be one of sm, md, lg, or xl.",
            transportKind
        );
    }
    return /** @type {ThumbnailSizeBucket} */ (rawSize);
}

/**
 * Validates and clamps an optional cache-bust token (`string | number | null`).
 * @param {unknown} rawToken Candidate revision token.
 * @returns {string | number | null}
 */
function normalizeCacheBustToken(rawToken) {
    if (typeof rawToken === "number") {
        return Number.isFinite(rawToken) ? rawToken : null;
    }
    if (typeof rawToken === "string") {
        const trimmed = rawToken.trim();
        if (trimmed.length === 0) {
            return null;
        }
        return trimmed.length > MAX_CACHE_BUST_TOKEN_CHARS
            ? trimmed.slice(0, MAX_CACHE_BUST_TOKEN_CHARS)
            : trimmed;
    }
    return null;
}

/**
 * Validates and normalizes a vault or system target descriptor.
 * @param {unknown} rawTarget Candidate target object.
 * @param {string} transportKind Transport identifier.
 * @returns {ThumbnailTarget}
 */
function normalizeTarget(rawTarget, transportKind) {
    if (typeof rawTarget !== "object" || rawTarget === null) {
        throw new TransportError(
            "invalid_thumbnail_target",
            "Target must be an object with kind 'vault' or 'system'.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (rawTarget);
    if (record.kind === "vault") {
        const relativePath =
            typeof record.relativePath === "string" ? record.relativePath.trim() : "";
        if (relativePath.length === 0) {
            throw new TransportError(
                "invalid_relative_vault_path",
                "Vault target requires a non-empty relativePath.",
                transportKind
            );
        }
        return { kind: "vault", relativePath };
    }
    if (record.kind === "system") {
        const systemPath = typeof record.path === "string" ? record.path.trim() : "";
        if (systemPath.length === 0) {
            throw new TransportError(
                "system_fs_invalid_path",
                "System target requires a non-empty absolute path.",
                transportKind
            );
        }
        return { kind: "system", path: systemPath };
    }
    throw new TransportError(
        "invalid_thumbnail_target",
        "Target kind must be either 'vault' or 'system'.",
        transportKind
    );
}

/**
 * Parses an optional positive integer from an HTTP response header.
 * @param {Headers} headers Response headers.
 * @param {string} name Header name.
 * @returns {number | null}
 */
function parseOptionalHeaderInt(headers, name) {
    const raw = headers.get(name);
    if (raw === null) {
        return null;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Enforces a manifest permission on a plugin descriptor (skipped for unscoped Shell callers with empty ID).
 * @param {any} plugin Verified plugin descriptor.
 * @param {string} permission Required permission string.
 * @param {string} transportKind Transport identifier.
 */
function requirePluginPermission(plugin, permission, transportKind) {
    const pluginId = String(plugin?.id ?? "");
    if (pluginId.length === 0) {
        return;
    }
    const declared = Array.isArray(plugin?.permissions) ? plugin.permissions : [];
    if (!declared.includes(permission)) {
        throw new TransportError(
            "permission_denied",
            `Plugin ${pluginId} lacks required permission ${permission}.`,
            transportKind
        );
    }
}

/**
 * Enforces declared + approved `system_fs:read` for desktop `system` target access.
 * @param {any} plugin Verified plugin descriptor.
 * @param {string} transportKind Transport identifier.
 */
function requireSystemFsReadPermission(plugin, transportKind) {
    const pluginId = String(plugin?.id ?? "");
    if (pluginId.length === 0) {
        return;
    }
    const declared = Array.isArray(plugin?.permissions) ? plugin.permissions : [];
    if (!declared.includes("system_fs:read")) {
        throw new TransportError(
            "permission_denied",
            `Plugin ${pluginId} does not declare system_fs:read.`,
            transportKind
        );
    }
    if (plugin?.origin === "core") {
        return;
    }
    const approved = Array.isArray(plugin?.approvedHostPermissions)
        ? plugin.approvedHostPermissions
        : [];
    if (!approved.includes("system_fs:read")) {
        throw new TransportError(
            "host_permission_approval_required",
            `Plugin ${pluginId} requires user approval for system_fs:read.`,
            transportKind
        );
    }
}

/**
 * Returns the canonical safe animated raster MIME type for a vault path extension, or `null` for
 * static or active formats (`svg`, `html`, etc.) to enforce client-side defense-in-depth.
 * @param {string} relativePath Vault-relative path.
 * @returns {string | null}
 */
function resolveSafeAnimatedVaultMime(relativePath) {
    const dotIndex = relativePath.lastIndexOf(".");
    if (dotIndex < 0) {
        return null;
    }
    const extension = relativePath.slice(dotIndex).toLowerCase();
    if (extension === ".gif") {
        return "image/gif";
    }
    if (extension === ".webp") {
        return "image/webp";
    }
    if (extension === ".apng") {
        return "image/apng";
    }
    if (extension === ".png") {
        return "image/png";
    }
    return null;
}

/**
 * Resolves a desktop `system` target thumbnail in the host/Core realm via capability token grants.
 * @param {any} rawTransport Underlying transport.
 * @param {Record<string, any>} params Resolution parameters.
 * @returns {Promise<ThumbnailClientResult>}
 */
async function resolveSystemThumbnailForHost(rawTransport, params) {
    const {
        cacheBustToken,
        globalObject,
        path,
        pluginId,
        preserveAnimation,
        signal,
        size,
        transportKind,
    } = params;
    if (typeof rawTransport?.pluginResolveSystemThumbnailToken === "function") {
        const resolved = await rawTransport.pluginResolveSystemThumbnailToken(
            pluginId,
            path,
            size,
            preserveAnimation
        );
        throwIfAborted(signal, transportKind);
        if (resolved.status === "vault_file") {
            return resolveVaultThumbnailForHost(rawTransport, {
                cacheBustToken,
                globalObject,
                pluginId,
                preserveAnimation,
                relativePath: resolved.relativePath,
                signal,
                size,
                transportKind,
            });
        }
        if (resolved.status === "unsupported") {
            return {
                animated: resolved.animated,
                mimeType: resolved.mimeType,
                status: "unsupported",
            };
        }
        const directUrl =
            typeof rawTransport?.resolveSystemThumbnailUrl === "function"
                ? rawTransport.resolveSystemThumbnailUrl(resolved.token)
                : null;
        if (directUrl !== null) {
            return {
                animated: resolved.animated,
                cacheHit: resolved.cacheHit,
                contentType: resolved.contentType,
                etag: resolved.etag,
                height: resolved.height,
                providerId: resolved.providerId,
                release() {},
                sourceHeight: resolved.sourceHeight,
                sourceWidth: resolved.sourceWidth,
                status: "ready",
                url: appendCacheBustQuery(directUrl, cacheBustToken),
                width: resolved.width,
            };
        }
    }

    if (typeof rawTransport?.pluginGetSystemThumbnail === "function") {
        const rpcResult = await rawTransport.pluginGetSystemThumbnail(
            pluginId,
            path,
            size,
            preserveAnimation
        );
        throwIfAborted(signal, transportKind);
        return convertRpcResolutionToClientResult(rpcResult, globalObject);
    }

    throw new TransportError(
        "system_fs_unavailable",
        "Desktop system thumbnails are not available on this platform.",
        transportKind
    );
}

/**
 * Resolves a `vault` target thumbnail in the host/Core realm, preferring zero-Base64 `HEAD` +
 * direct `stratomicon-plugin://` or `/api/thumbnails/vault/` streaming with strict error codes.
 * @param {any} rawTransport Underlying transport.
 * @param {Record<string, any>} params Resolution parameters.
 * @returns {Promise<ThumbnailClientResult>}
 */
async function resolveVaultThumbnailForHost(rawTransport, params) {
    const {
        cacheBustToken,
        globalObject,
        pluginId,
        preserveAnimation,
        relativePath,
        signal,
        size,
        transportKind,
    } = params;

    const rawThumbUrl =
        typeof rawTransport?.resolveVaultThumbnailUrl === "function"
            ? rawTransport.resolveVaultThumbnailUrl(size, relativePath)
            : null;

    if (rawThumbUrl !== null && canHeadProbeThumbnailUrl(globalObject, rawThumbUrl)) {
        const probeUrl = appendCacheBustQuery(rawThumbUrl, cacheBustToken);
        const response = await globalObject.fetch(probeUrl, {
            method: "HEAD",
            signal: signal ?? undefined,
        });
        throwIfAborted(signal, transportKind);

        if (response.status === 422) {
            return {
                animated:
                    response.headers.get("x-stratomicon-thumbnail-animated") === "true",
                mimeType: "application/octet-stream",
                status: "unsupported",
            };
        }
        if (!response.ok) {
            const errorCode =
                response.headers.get("x-stratomicon-error-code") ||
                statusToThumbnailErrorCode(response.status);
            throw new TransportError(
                errorCode,
                `Thumbnail generation failed with HTTP ${response.status}.`,
                transportKind
            );
        }

        const animated = response.headers.get("x-stratomicon-thumbnail-animated") === "true";
        const width = parseOptionalHeaderInt(response.headers, "x-stratomicon-thumbnail-width") ?? 0;
        const height = parseOptionalHeaderInt(response.headers, "x-stratomicon-thumbnail-height") ?? 0;
        const sourceWidth = parseOptionalHeaderInt(
            response.headers,
            "x-stratomicon-thumbnail-source-width"
        );
        const sourceHeight = parseOptionalHeaderInt(
            response.headers,
            "x-stratomicon-thumbnail-source-height"
        );
        const providerId =
            response.headers.get("x-stratomicon-thumbnail-provider") || "os:unknown";
        const cacheHit = response.headers.get("x-stratomicon-thumbnail-cache-hit") === "true";
        const etag = response.headers.get("etag") || "";

        const animatedMime = resolveSafeAnimatedVaultMime(relativePath);
        if (
            preserveAnimation &&
            animated &&
            animatedMime !== null &&
            typeof rawTransport?.resolveVaultFileUrl === "function"
        ) {
            const directVaultUrl = rawTransport.resolveVaultFileUrl(relativePath);
            if (directVaultUrl !== null) {
                return {
                    animated: true,
                    cacheHit,
                    contentType: animatedMime,
                    etag,
                    height: sourceHeight ?? height,
                    providerId,
                    release() {},
                    sourceHeight,
                    sourceWidth,
                    status: "ready",
                    url: appendCacheBustQuery(directVaultUrl, cacheBustToken),
                    width: sourceWidth ?? width,
                };
            }
        }

        return {
            animated,
            cacheHit,
            contentType: "image/png",
            etag,
            height,
            providerId,
            release() {},
            sourceHeight,
            sourceWidth,
            status: "ready",
            url: probeUrl,
            width,
        };
    }

    const rpcResult = await fetchVaultThumbnailRpc(
        rawTransport,
        pluginId,
        relativePath,
        size,
        transportKind
    );
    throwIfAborted(signal, transportKind);
    if (rpcResult.status === "unsupported") {
        return {
            animated: rpcResult.animated,
            mimeType: rpcResult.mimeType,
            status: "unsupported",
        };
    }
    const animatedMime = resolveSafeAnimatedVaultMime(relativePath);
    if (
        preserveAnimation &&
        rpcResult.animated &&
        animatedMime !== null &&
        typeof rawTransport?.resolveVaultFileUrl === "function"
    ) {
        const directVaultUrl = rawTransport.resolveVaultFileUrl(relativePath);
        if (directVaultUrl !== null) {
            return {
                animated: true,
                cacheHit: rpcResult.cacheHit,
                contentType: animatedMime,
                etag: rpcResult.etag,
                height: rpcResult.sourceHeight ?? rpcResult.height,
                providerId: rpcResult.providerId,
                release() {},
                sourceHeight: rpcResult.sourceHeight,
                sourceWidth: rpcResult.sourceWidth,
                status: "ready",
                url: appendCacheBustQuery(directVaultUrl, cacheBustToken),
                width: rpcResult.sourceWidth ?? rpcResult.width,
            };
        }
    }
    return convertRpcResolutionToClientResult(rpcResult, globalObject);
}

/**
 * Converts a base64 RPC `ThumbnailResolution` into a `ThumbnailClientResult` with a `release()` hook.
 * @param {ThumbnailResolution} rpcResult Validated RPC payload.
 * @param {StratomiconGlobalObject} globalObject Runtime globals.
 * @returns {ThumbnailClientResult}
 */
function convertRpcResolutionToClientResult(rpcResult, globalObject) {
    if (rpcResult.status === "unsupported") {
        return {
            animated: rpcResult.animated,
            mimeType: rpcResult.mimeType,
            status: "unsupported",
        };
    }
    const created = createImageUrlFromBase64(
        rpcResult.bytesBase64,
        rpcResult.contentType,
        globalObject
    );
    return {
        animated: rpcResult.animated,
        cacheHit: rpcResult.cacheHit,
        contentType: rpcResult.contentType,
        etag: rpcResult.etag,
        height: rpcResult.height,
        providerId: rpcResult.providerId,
        release: created.release,
        sourceHeight: rpcResult.sourceHeight,
        sourceWidth: rpcResult.sourceWidth,
        status: "ready",
        url: created.url,
        width: rpcResult.width,
    };
}

/**
 * Maps an HTTP error status code to a fallback thumbnail error code when no custom header is present.
 * @param {number} status HTTP status code.
 * @returns {string}
 */
function statusToThumbnailErrorCode(status) {
    if (status === 400) {
        return "invalid_thumbnail_bucket";
    }
    if (status === 403) {
        return "path_excluded";
    }
    if (status === 404) {
        return "file_not_found";
    }
    if (status === 413) {
        return "thumbnail_too_large";
    }
    if (status === 502) {
        return "thumbnail_os_backend_failed";
    }
    if (status === 503) {
        return "thumbnail_os_backend_unavailable";
    }
    if (status === 504) {
        return "thumbnail_timeout";
    }
    return "thumbnail_load_failed";
}

/**
 * Throws a typed `aborted` error when `signal` is already aborted.
 * @param {AbortSignal | null} signal Optional cancellation signal.
 * @param {string} transportKind Transport identifier.
 */
function throwIfAborted(signal, transportKind) {
    if (signal?.aborted) {
        throw new TransportError("aborted", "Thumbnail request was aborted.", transportKind);
    }
}

/**
 * Enforces strict primitive typing for optional `cacheBustToken` values on untrusted RPC inputs.
 * @param {unknown} rawToken Candidate revision token from `plugin-bridge/1` RPC params.
 * @param {string} transportKind Transport identifier.
 * @returns {string | number | null}
 */
function validateRpcCacheBustToken(rawToken, transportKind) {
    if (rawToken === undefined || rawToken === null || rawToken === "") {
        return null;
    }
    if (typeof rawToken === "number") {
        if (!Number.isFinite(rawToken)) {
            throw new TransportError(
                "invalid_params",
                "Thumbnail cacheBustToken number must be finite.",
                transportKind
            );
        }
        return rawToken;
    }
    if (typeof rawToken === "string") {
        const trimmed = rawToken.trim();
        if (trimmed.length === 0) {
            return null;
        }
        return trimmed.length > MAX_CACHE_BUST_TOKEN_CHARS
            ? trimmed.slice(0, MAX_CACHE_BUST_TOKEN_CHARS)
            : trimmed;
    }
    throw new TransportError(
        "invalid_params",
        "Thumbnail cacheBustToken must be a string, finite number, or null.",
        transportKind
    );
}

/**
 * Ref-counts a shared `visibilitychange` listener on `documentObject` to restore trimmed images.
 * @param {Document | null} documentObject Target document.
 */
function acquireVisibilityListener(documentObject) {
    if (!documentObject || typeof documentObject.addEventListener !== "function") {
        return;
    }
    const existing = VISIBILITY_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (existing) {
        existing.count += 1;
        return;
    }
    const onVisibilityChange = () => {
        if (documentObject.visibilityState === "visible") {
            for (const entry of [...ACTIVE_THUMBNAIL_BINDINGS]) {
                if (entry.ownerDocument !== documentObject || !entry.isRestorableOnVisibility()) {
                    continue;
                }
                try {
                    entry.restoreIfTrimmed();
                } catch {
                    // Isolate individual restore errors.
                }
            }
        }
    };
    documentObject.addEventListener("visibilitychange", onVisibilityChange);
    VISIBILITY_LISTENERS_BY_DOCUMENT.set(documentObject, {
        cleanup() {
            documentObject.removeEventListener("visibilitychange", onVisibilityChange);
        },
        count: 1,
    });
}

/**
 * Returns true when `imageElement` is connected and not inside a hidden tile, `[hidden]`,
 * `[inert]`, or `aria-hidden="true"` subtree.
 * @param {HTMLImageElement | null | undefined} imageElement Target image element.
 * @returns {boolean}
 */
function isThumbnailElementVisibleForRestore(imageElement) {
    if (!imageElement || imageElement.isConnected === false || hasHiddenOrInertAncestor(imageElement)) {
        return false;
    }
    let current = /** @type {any} */ (imageElement);
    while (current !== null && current !== undefined) {
        if (
            typeof current.getAttribute === "function" &&
            (current.getAttribute("hidden") !== null || current.getAttribute("inert") !== null)
        ) {
            return false;
        }
        current = current.parentNode ?? null;
    }
    return true;
}

/**
 * Releases one reference to the shared `visibilitychange` listener for `documentObject`.
 * @param {Document | null} documentObject Target document.
 */
function releaseVisibilityListener(documentObject) {
    if (!documentObject) {
        return;
    }
    const existing = VISIBILITY_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (!existing) {
        return;
    }
    existing.count -= 1;
    if (existing.count <= 0) {
        VISIBILITY_LISTENERS_BY_DOCUMENT.delete(documentObject);
        existing.cleanup();
    }
}
