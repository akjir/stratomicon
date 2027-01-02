// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, transport-agnostic thumbnail `<img>` binding and bounded LRU singleflight pool primitives
 * shared by host-side `frontend/plugin-host/thumbnails.js` and sandboxed external plugin iframes.
 */

const DEFAULT_FALLBACK_ENTRY_BYTES = 64 * 1024;
const DEFAULT_INTERSECTION_ROOT_MARGIN = "200px";
const DEFAULT_POOL_CONCURRENT = 4;
const DEFAULT_POOL_ENTRIES = 128;
const DEFAULT_POOL_MAX_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_BUST_TOKEN_CHARS = 128;
const MAX_POOL_CONCURRENT = 8;
const MAX_POOL_ENTRIES = 512;
const MAX_POOL_MAX_BYTES = 128 * 1024 * 1024;
const MIN_ESTIMATED_ENTRY_BYTES = 4096;
const MIN_POOL_CONCURRENT = 1;
const MIN_POOL_ENTRIES = 16;
const MIN_POOL_MAX_BYTES = 1024 * 1024;
/** @type {WeakMap<object, WeakMap<Function, Map<string, { callbacks: WeakMap<Element, (isIntersecting: boolean) => void>, observedCount: number, observer: IntersectionObserver, singleCallback: ((isIntersecting: boolean) => void) | null, singleElement: Element | null }>>>} */
const SHARED_OBSERVERS_BY_SCOPE = new WeakMap();
const VALID_THUMBNAIL_SIZES = new Set(["lg", "md", "sm", "xl"]);

/**
 * Creates a leak-safe, lazy-loaded `<img>` thumbnail binding with monotonic generation cancellation,
 * visibility-based restore, shared `IntersectionObserver`, and deterministic `trimMemory`/`dispose`.
 * @param {{
 *   globalObject?: any,
 *   imageElement: HTMLImageElement,
 *   isContextDisposed: () => boolean,
 *   options: ThumbnailBindImageOptions,
 *   registerBinding: (entry: any, ownerDocument: Document | null) => void,
 *   requestThumbnail: (req: ThumbnailRequestOptions) => Promise<any>,
 *   unregisterBinding: (entry: any, ownerDocument: Document | null) => void,
 * }} deps Binding dependencies.
 * @returns {ThumbnailImageBinding}
 */
export function createManagedThumbnailBinding(deps) {
    const {
        globalObject = globalThis,
        imageElement,
        isContextDisposed,
        options,
        registerBinding,
        requestThumbnail,
        unregisterBinding,
    } = deps;
    if (isContextDisposed()) {
        return createNoopThumbnailBinding();
    }

    return createSharedThumbnailImageBinding({
        abortMode: "load",
        evictOnLeaveViewport: false,
        fetchOutcome: async (currentOptions, signal) => {
            const result = await requestThumbnail({
                cacheBustToken: currentOptions?.cacheBustToken ?? null,
                preserveAnimation: Boolean(currentOptions?.preserveAnimation),
                signal,
                size: currentOptions?.size ?? "md",
                target: currentOptions?.target,
            });
            if (result?.status === "unsupported") {
                return { status: "unsupported", unsupportedInfo: result };
            }
            return {
                meta: result,
                release: () => result.release(),
                status: "ready",
                url: result.url,
            };
        },
        globalObject,
        imageElement,
        initialOptions: { ...(options ?? {}) },
        isParentDisposed: isContextDisposed,
        registerBinding,
        unregisterBinding,
    });
}

/**
 * Creates a bounded, singleflight, ref-counted LRU thumbnail pool with priority scheduling,
 * `maxEntries` + `maxBytes` budgets, viewport-aware `bindImage` eviction, and deterministic
 * `trimMemory` / `dispose` cleanup.
 * @param {{
 *   globalObject?: any,
 *   isContextDisposed: () => boolean,
 *   makeError: (code: string, message: string) => Error,
 *   poolOptions?: PluginThumbnailPoolOptions,
 *   registerBinding: (entry: any, ownerDocument: Document | null) => void,
 *   registerPool: (entry: any) => void,
 *   requestThumbnail: (req: ThumbnailRequestOptions) => Promise<any>,
 *   unregisterBinding: (entry: any, ownerDocument: Document | null) => void,
 *   unregisterPool: (entry: any) => void,
 * }} deps Pool dependencies.
 * @returns {Readonly<PluginThumbnailPool>}
 */
export function createManagedThumbnailPool(deps) {
    const {
        globalObject = globalThis,
        isContextDisposed,
        makeError,
        poolOptions = {},
        registerBinding,
        registerPool,
        requestThumbnail,
        unregisterBinding,
        unregisterPool,
    } = deps;
    const maxConcurrent = clampPoolInt(
        poolOptions?.maxConcurrent,
        DEFAULT_POOL_CONCURRENT,
        MIN_POOL_CONCURRENT,
        MAX_POOL_CONCURRENT
    );
    const maxEntries = clampPoolInt(
        poolOptions?.maxEntries,
        DEFAULT_POOL_ENTRIES,
        MIN_POOL_ENTRIES,
        MAX_POOL_ENTRIES
    );
    const maxBytes = clampPoolInt(
        poolOptions?.maxBytes,
        DEFAULT_POOL_MAX_BYTES,
        MIN_POOL_MAX_BYTES,
        MAX_POOL_MAX_BYTES
    );

    let poolDisposed = isContextDisposed();
    let activeCount = 0;
    let cachedBytes = 0;
    /** @type {Map<string, { byteSize: number, evicted: boolean, key: string, refCount: number, released: boolean, result: any }>} */
    const cache = new Map();
    /** @type {Map<string, any>} */
    const inflightByKey = new Map();
    /** @type {Set<any>} */
    const highQueue = new Set();
    /** @type {Set<any>} */
    const lowQueue = new Set();
    /** @type {Set<any>} */
    const poolBindings = new Set();

    const makeAbortError = () => makeError("aborted", "Thumbnail request was aborted.");

    const releaseCacheEntry = (entry) => {
        if (entry.released) {
            return;
        }
        entry.released = true;
        try {
            entry.result.release();
        } catch {
            // Isolate Blob URL revocation errors.
        }
    };

    const deleteCacheEntry = (key, entry) => {
        if (cache.get(key) === entry) {
            cache.delete(key);
            cachedBytes = Math.max(0, cachedBytes - entry.byteSize);
        }
        entry.evicted = true;
    };

    const evictUnpinnedOverflow = () => {
        if (cache.size <= maxEntries && cachedBytes <= maxBytes) {
            return;
        }
        for (const [key, entry] of cache) {
            if (cache.size <= maxEntries && cachedBytes <= maxBytes) {
                break;
            }
            if (entry.refCount === 0) {
                deleteCacheEntry(key, entry);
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
                if (entry.refCount === 0) {
                    if (entry.evicted || poolDisposed) {
                        releaseCacheEntry(entry);
                    } else if (cache.size > maxEntries || cachedBytes > maxBytes) {
                        evictUnpinnedOverflow();
                    }
                }
            },
            result: entry.result,
            url: entry.result.url,
        });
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

    const abortAndClearAllPendingTasks = () => {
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
        for (const [key, task] of [...inflightByKey.entries()]) {
            inflightByKey.delete(key);
            try {
                task.abortController.abort();
            } catch {
                // Ignore abort failures while cancelling in-flight tasks.
            }
            for (const waiter of [...task.waiters]) {
                task.waiters.delete(waiter);
                settleWaiterAborted(waiter);
            }
        }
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
                if (
                    poolDisposed ||
                    isContextDisposed() ||
                    task.abortController.signal.aborted ||
                    task.waiters.size === 0
                ) {
                    if (result?.status === "ready") {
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
                if (result?.status === "unsupported") {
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
                if (existing) {
                    deleteCacheEntry(task.key, existing);
                    if (existing.refCount === 0) {
                        releaseCacheEntry(existing);
                    }
                }
                const byteSize = estimateThumbnailResultBytes(result);
                const entry = {
                    byteSize,
                    evicted: false,
                    key: task.key,
                    refCount: 0,
                    released: false,
                    result,
                };
                cache.set(task.key, entry);
                cachedBytes += byteSize;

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
            normalized = normalizeThumbnailPoolRequest(rawRequest, makeError);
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
            return createNoopThumbnailBinding();
        }
        return createSharedThumbnailImageBinding({
            abortMode: "binding",
            evictOnLeaveViewport: true,
            fetchOutcome: async (currentOptions, signal) => {
                const priority = currentOptions.priority === "low" ? "low" : "high";
                const outcome = await enqueueOrJoin(currentOptions, priority, "bind", signal);
                if (!outcome || outcome.status === "disposed") {
                    return { status: "disposed" };
                }
                if (outcome.status === "unsupported") {
                    return { status: "unsupported", unsupportedInfo: outcome.info };
                }
                return {
                    meta: outcome.handle.result,
                    release: () => outcome.handle.release(),
                    status: "ready",
                    url: outcome.handle.url,
                };
            },
            globalObject,
            imageElement,
            initialOptions: {
                ...(initialRequest ?? {}),
                ...(initialBindOptions ?? {}),
            },
            isParentDisposed: () => poolDisposed || isContextDisposed(),
            onDisposeBinding: (entry) => poolBindings.delete(entry),
            onRegisterBinding: (entry) => poolBindings.add(entry),
            registerBinding,
            unregisterBinding,
        });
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
        abortAndClearAllPendingTasks();
        for (const [key, entry] of [...cache.entries()]) {
            if (entry.refCount === 0) {
                deleteCacheEntry(key, entry);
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
            cachedBytes,
            maxBytes,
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
        unregisterPool(poolRegistryEntry);
        for (const bindingEntry of [...poolBindings]) {
            try {
                bindingEntry.dispose();
            } catch {
                // Isolate individual pool binding disposal errors.
            }
        }
        poolBindings.clear();
        abortAndClearAllPendingTasks();
        for (const [key, entry] of [...cache.entries()]) {
            deleteCacheEntry(key, entry);
            releaseCacheEntry(entry);
        }
        cachedBytes = 0;
    };

    const poolRegistryEntry = {
        dispose,
        getCacheSize: () => cache.size,
        trimMemory,
    };
    if (!poolDisposed) {
        registerPool(poolRegistryEntry);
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
 * Returns true when a bound thumbnail `<img>` element is connected and has no hidden/inert ancestor.
 * @param {any} imageElement Bound `<img>` element.
 * @returns {boolean}
 */
export function isThumbnailElementVisibleForRestore(imageElement) {
    if (!imageElement || imageElement.isConnected === false) {
        return false;
    }
    let current = imageElement;
    while (current !== null && current !== undefined) {
        const hasAttr = typeof current.getAttribute === "function";
        if (
            current.hidden ||
            current.inert ||
            (hasAttr &&
                (current.getAttribute("hidden") !== null ||
                    current.getAttribute("inert") !== null ||
                    current.getAttribute("aria-hidden") === "true")) ||
            current.classList?.contains?.("is-hidden-tile")
        ) {
            return false;
        }
        current = current.parentNode ?? null;
    }
    return true;
}

/**
 * Validates and normalizes a thumbnail pool request into a deterministic cache key and parameters.
 * @param {any} rawRequest Candidate thumbnail request.
 * @param {(code: string, message: string) => Error} makeError Typed error builder.
 * @returns {{
 *   cacheBustToken: string | number | null,
 *   key: string,
 *   preserveAnimation: boolean,
 *   size: ThumbnailSizeBucket,
 *   target: ThumbnailTarget,
 * }}
 */
export function normalizeThumbnailPoolRequest(rawRequest, makeError) {
    const rawTarget = rawRequest?.target;
    if (typeof rawTarget !== "object" || rawTarget === null) {
        throw makeError(
            "invalid_thumbnail_target",
            "Target must be an object with kind 'vault' or 'system'."
        );
    }
    /** @type {ThumbnailTarget} */
    let target;
    let targetIdentity;
    if (rawTarget.kind === "vault") {
        const relativePath =
            typeof rawTarget.relativePath === "string" ? rawTarget.relativePath.trim() : "";
        if (relativePath.length === 0) {
            throw makeError(
                "invalid_relative_vault_path",
                "Vault target requires a non-empty relativePath."
            );
        }
        target = { kind: "vault", relativePath };
        targetIdentity = relativePath;
    } else if (rawTarget.kind === "system") {
        const systemPath = typeof rawTarget.path === "string" ? rawTarget.path.trim() : "";
        if (systemPath.length === 0) {
            throw makeError(
                "system_fs_invalid_path",
                "System target requires a non-empty absolute path."
            );
        }
        target = { kind: "system", path: systemPath };
        const rawGrantToken =
            typeof rawTarget.grantToken === "string" ? rawTarget.grantToken.trim() : "";
        targetIdentity =
            rawGrantToken.length > 0 ? `${systemPath}\u0000${rawGrantToken}` : systemPath;
    } else {
        throw makeError(
            "invalid_thumbnail_target",
            "Target kind must be either 'vault' or 'system'."
        );
    }

    const rawSize = rawRequest?.size;
    /** @type {ThumbnailSizeBucket} */
    let size = "md";
    if (rawSize !== undefined && rawSize !== null && rawSize !== "") {
        if (typeof rawSize !== "string" || !VALID_THUMBNAIL_SIZES.has(rawSize)) {
            throw makeError(
                "invalid_thumbnail_bucket",
                "Thumbnail size bucket must be one of sm, md, lg, or xl."
            );
        }
        size = /** @type {ThumbnailSizeBucket} */ (rawSize);
    }
    const preserveAnimation = Boolean(rawRequest?.preserveAnimation);
    const cacheBustToken = normalizeCacheBustToken(rawRequest?.cacheBustToken);
    const key = JSON.stringify([
        target.kind,
        targetIdentity,
        size,
        preserveAnimation ? 1 : 0,
        cacheBustToken === null ? "" : String(cacheBustToken),
    ]);
    return { cacheBustToken, key, preserveAnimation, size, target };
}

/**
 * Clamps a numeric pool configuration option into `[minValue, maxValue]` with fallback.
 * @param {unknown} rawValue Candidate numeric option.
 * @param {number} fallback Default value.
 * @param {number} minValue Inclusive lower bound.
 * @param {number} maxValue Inclusive upper bound.
 * @returns {number}
 */
function clampPoolInt(rawValue, fallback, minValue, maxValue) {
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
        return fallback;
    }
    return Math.min(maxValue, Math.max(minValue, Math.floor(rawValue)));
}

/**
 * Returns a dormant no-op thumbnail binding handle used when already disposed.
 * @returns {ThumbnailImageBinding}
 */
function createNoopThumbnailBinding() {
    return {
        dispose() {},
        reload() {},
        restoreIfTrimmed() {},
        trimMemory() {},
    };
}

/**
 * Shared leak-safe thumbnail `<img>` binding state machine backing both standalone
 * `createManagedThumbnailBinding` and pooled `pool.bindImage`.
 * @param {{
 *   abortMode: "binding" | "load",
 *   evictOnLeaveViewport: boolean,
 *   fetchOutcome: (options: any, signal: AbortSignal) => Promise<{ meta?: any, release?: () => void, status: "disposed" | "ready" | "unsupported", unsupportedInfo?: any, url?: string }>,
 *   globalObject: any,
 *   imageElement: HTMLImageElement,
 *   initialOptions: Record<string, any>,
 *   isParentDisposed: () => boolean,
 *   onDisposeBinding?: (entry: any) => void,
 *   onRegisterBinding?: (entry: any) => void,
 *   registerBinding: (entry: any, ownerDocument: Document | null) => void,
 *   unregisterBinding: (entry: any, ownerDocument: Document | null) => void,
 * }} config Binding configuration.
 * @returns {ThumbnailImageBinding}
 */
function createSharedThumbnailImageBinding(config) {
    const {
        abortMode,
        evictOnLeaveViewport,
        fetchOutcome,
        globalObject,
        imageElement,
        isParentDisposed,
        onDisposeBinding,
        onRegisterBinding,
        registerBinding,
        unregisterBinding,
    } = config;
    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    let currentOptions = /** @type {Record<string, any>} */ (config.initialOptions);
    let bindingDisposed = false;
    let generation = 0;
    let loadScheduled = false;
    let trimmed = false;
    /** @type {AbortController | null} */
    let inFlightController = null;
    /** @type {(() => void) | null} */
    let activeRelease = null;
    /** @type {(() => void) | null} */
    let unobserveElement = null;
    /** @type {(() => void) | null} */
    let externalSignalCleanup = null;

    const clearExternalSignal = () => {
        if (externalSignalCleanup !== null) {
            const cleanup = externalSignalCleanup;
            externalSignalCleanup = null;
            cleanup();
        }
    };

    const releaseActiveUrl = () => {
        if (activeRelease !== null) {
            const release = activeRelease;
            activeRelease = null;
            release();
        }
    };

    const disconnectObserver = () => {
        if (unobserveElement !== null) {
            const stopObserving = unobserveElement;
            unobserveElement = null;
            stopObserving();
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
        if (bindingDisposed || trimmed || isParentDisposed() || loadGeneration !== generation) {
            return;
        }
        abortInFlight();
        const controller = new AbortController();
        inFlightController = controller;
        const externalSignal = abortMode === "load" ? (currentOptions?.signal ?? null) : null;
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted) {
                controller.abort();
            } else if (typeof externalSignal.addEventListener === "function") {
                externalSignal.addEventListener("abort", onExternalAbort, { once: true });
            }
        }
        imageElement.setAttribute("data-thumbnail-state", "loading");
        imageElement.removeAttribute("data-thumbnail-error-code");

        try {
            const outcome = await fetchOutcome(currentOptions, controller.signal);
            if (bindingDisposed || trimmed || isParentDisposed() || loadGeneration !== generation) {
                if (outcome?.status === "ready") {
                    outcome.release?.();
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
                    outcome.unsupportedInfo?.animated ? "true" : "false"
                );
                currentOptions?.onUnsupported?.(outcome.unsupportedInfo);
                return;
            }

            releaseActiveUrl();
            activeRelease = outcome.release ?? null;
            const meta = outcome.meta;
            imageElement.setAttribute("data-thumbnail-state", "ready");
            imageElement.setAttribute(
                "data-thumbnail-animated",
                meta.animated ? "true" : "false"
            );
            imageElement.setAttribute("data-thumbnail-provider", meta.providerId);
            imageElement.src = outcome.url ?? meta.url;
            currentOptions?.onLoaded?.({
                animated: meta.animated,
                cacheHit: meta.cacheHit,
                contentType: meta.contentType,
                etag: meta.etag,
                height: meta.height,
                providerId: meta.providerId,
                sourceHeight: meta.sourceHeight,
                sourceWidth: meta.sourceWidth,
                url: outcome.url ?? meta.url,
                width: meta.width,
            });
        } catch (error) {
            if (
                bindingDisposed ||
                trimmed ||
                isParentDisposed() ||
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
            currentOptions?.onError?.(error);
        } finally {
            if (externalSignal && typeof externalSignal.removeEventListener === "function") {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
            if (inFlightController === controller) {
                inFlightController = null;
            }
        }
    };

    const scheduleLoad = () => {
        if (bindingDisposed || trimmed || isParentDisposed() || !currentOptions?.target) {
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
            const rootMargin =
                typeof currentOptions?.rootMargin === "string" &&
                currentOptions.rootMargin.trim().length > 0
                    ? currentOptions.rootMargin.trim()
                    : DEFAULT_INTERSECTION_ROOT_MARGIN;
            unobserveElement = observeWithSharedIntersectionObserver(
                ownerDocument ?? globalObject,
                ObserverCtor,
                rootMargin,
                imageElement,
                (isIntersecting) => {
                    if (bindingDisposed || trimmed || isParentDisposed()) {
                        return;
                    }
                    if (!evictOnLeaveViewport) {
                        if (loadGeneration !== generation) {
                            return;
                        }
                        if (isIntersecting) {
                            disconnectObserver();
                            void runLoad(loadGeneration);
                        }
                        return;
                    }
                    if (isIntersecting) {
                        if (activeRelease === null && inFlightController === null) {
                            const visibleGen = ++generation;
                            void runLoad(visibleGen);
                        }
                    } else {
                        generation += 1;
                        abortInFlight();
                        clearImage();
                    }
                }
            );
            return;
        }
        void runLoad(loadGeneration);
    };

    const attachBindingExternalSignal = () => {
        if (abortMode !== "binding") {
            return;
        }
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
            return !isParentDisposed() && isThumbnailElementVisibleForRestore(imageElement);
        },
        ownerDocument,
        restoreIfTrimmed() {
            if (bindingDisposed || isParentDisposed() || !trimmed) {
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
            onDisposeBinding?.(registryEntry);
            unregisterBinding(registryEntry, ownerDocument);
        },
        reload(nextRequestOrOptions, nextOptions) {
            if (bindingDisposed || isParentDisposed()) {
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
            attachBindingExternalSignal();
            if (!bindingDisposed) {
                if (abortMode === "binding") {
                    abortInFlight();
                    releaseActiveUrl();
                }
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

    onRegisterBinding?.(registryEntry);
    registerBinding(registryEntry, ownerDocument);
    attachBindingExternalSignal();
    if (!bindingDisposed) {
        scheduleLoad();
    }
    return binding;
}

/**
 * Estimates the resident memory footprint in bytes of one resolved thumbnail entry.
 * @param {any} result Resolved thumbnail handle.
 * @returns {number}
 */
function estimateThumbnailResultBytes(result) {
    if (typeof result?.byteLength === "number" && Number.isFinite(result.byteLength) && result.byteLength >= 0) {
        return Math.max(MIN_ESTIMATED_ENTRY_BYTES, Math.floor(result.byteLength));
    }
    if (typeof result?.sizeBytes === "number" && Number.isFinite(result.sizeBytes) && result.sizeBytes >= 0) {
        return Math.max(MIN_ESTIMATED_ENTRY_BYTES, Math.floor(result.sizeBytes));
    }
    const width = Number(result?.width);
    const height = Number(result?.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
        return Math.max(MIN_ESTIMATED_ENTRY_BYTES, Math.round(width * height * 4));
    }
    return DEFAULT_FALLBACK_ENTRY_BYTES;
}

/**
 * Normalizes an optional cache-bust token string or finite number within bounds.
 * @param {unknown} rawToken Candidate cache-bust token.
 * @returns {string | number | null}
 */
function normalizeCacheBustToken(rawToken) {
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
 * Registers `element` on the single shared `IntersectionObserver` for `(scopeKey, ObserverCtor, rootMargin)`
 * and returns an idempotent unsubscribe callback that disconnects the observer when empty.
 * @param {object} scopeKey Owner document or global scope object.
 * @param {typeof IntersectionObserver} ObserverCtor IntersectionObserver constructor.
 * @param {string} rootMargin Observer rootMargin string.
 * @param {Element} element Observed target image element.
 * @param {(isIntersecting: boolean) => void} callback Per-element intersection callback.
 * @returns {() => void}
 */
function observeWithSharedIntersectionObserver(
    scopeKey,
    ObserverCtor,
    rootMargin,
    element,
    callback
) {
    const scope = scopeKey && typeof scopeKey === "object" ? scopeKey : globalThis;
    let byCtor = SHARED_OBSERVERS_BY_SCOPE.get(scope);
    if (!byCtor) {
        byCtor = new WeakMap();
        SHARED_OBSERVERS_BY_SCOPE.set(scope, byCtor);
    }
    let byMargin = byCtor.get(ObserverCtor);
    if (!byMargin) {
        byMargin = new Map();
        byCtor.set(ObserverCtor, byMargin);
    }
    let bucket = byMargin.get(rootMargin);
    if (!bucket) {
        const callbacks = new WeakMap();
        /** @type {{ callbacks: WeakMap<Element, (isIntersecting: boolean) => void>, observedCount: number, observer: IntersectionObserver, singleCallback: ((isIntersecting: boolean) => void) | null, singleElement: Element | null }} */
        const createdBucket = {
            callbacks,
            observedCount: 0,
            observer: /** @type {any} */ (null),
            singleCallback: null,
            singleElement: null,
        };
        createdBucket.observer = new ObserverCtor(
            (entries) => {
                if (!Array.isArray(entries)) {
                    return;
                }
                for (const entry of entries) {
                    const target = entry?.target ?? null;
                    if (target !== null) {
                        const targetCallback = createdBucket.callbacks.get(target);
                        if (typeof targetCallback === "function") {
                            try {
                                targetCallback(Boolean(entry.isIntersecting));
                            } catch {
                                // Isolate individual thumbnail observer callback failures.
                            }
                        }
                    } else if (
                        createdBucket.observedCount === 1 &&
                        typeof createdBucket.singleCallback === "function"
                    ) {
                        try {
                            createdBucket.singleCallback(Boolean(entry?.isIntersecting));
                        } catch {
                            // Isolate individual thumbnail observer callback failures.
                        }
                    }
                }
            },
            { rootMargin }
        );
        bucket = createdBucket;
        byMargin.set(rootMargin, bucket);
    }

    const activeBucket = bucket;
    const hadPrevious = activeBucket.callbacks.has(element);
    activeBucket.callbacks.set(element, callback);
    if (!hadPrevious) {
        activeBucket.observedCount += 1;
        if (activeBucket.observedCount === 1) {
            activeBucket.singleElement = element;
            activeBucket.singleCallback = callback;
        } else {
            activeBucket.singleElement = null;
            activeBucket.singleCallback = null;
        }
        try {
            activeBucket.observer.observe(element);
        } catch {
            // Isolate minimal DOM observer errors.
        }
    } else if (activeBucket.singleElement === element) {
        activeBucket.singleCallback = callback;
    }

    let unobserved = false;
    return () => {
        if (unobserved) {
            return;
        }
        unobserved = true;
        if (activeBucket.callbacks.get(element) === callback) {
            activeBucket.callbacks.delete(element);
        }
        if (activeBucket.singleElement === element) {
            activeBucket.singleElement = null;
            activeBucket.singleCallback = null;
        }
        activeBucket.observedCount = Math.max(0, activeBucket.observedCount - 1);
        try {
            if (typeof activeBucket.observer.unobserve === "function") {
                activeBucket.observer.unobserve(element);
            }
        } catch {
            // Ignore unobserve failures in minimal DOMs.
        }
        if (activeBucket.observedCount === 0) {
            if (byMargin.get(rootMargin) === activeBucket) {
                byMargin.delete(rootMargin);
            }
            try {
                activeBucket.observer.disconnect();
            } catch {
                // Ignore observer disconnect errors in minimal DOMs.
            }
        }
    };
}
