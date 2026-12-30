// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, transport-agnostic thumbnail `<img>` binding and bounded LRU singleflight pool primitives
 * shared by host-side `frontend/plugin-host/thumbnails.js` and sandboxed external plugin iframes.
 */

const DEFAULT_POOL_CONCURRENT = 4;
const DEFAULT_POOL_ENTRIES = 128;
const MAX_CACHE_BUST_TOKEN_CHARS = 128;
const MAX_POOL_CONCURRENT = 8;
const MAX_POOL_ENTRIES = 512;
const MIN_POOL_CONCURRENT = 1;
const MIN_POOL_ENTRIES = 16;
const VALID_THUMBNAIL_SIZES = new Set(["lg", "md", "sm", "xl"]);

/**
 * Creates a leak-safe, lazy-loaded `<img>` thumbnail binding with monotonic generation cancellation,
 * visibility-based restore, and deterministic `trimMemory` / `dispose` cleanup.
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
        return {
            dispose() {},
            reload() {},
            restoreIfTrimmed() {},
            trimMemory() {},
        };
    }

    const ownerDocument = imageElement.ownerDocument ?? globalObject?.document ?? null;
    let currentOptions = /** @type {ThumbnailBindImageOptions} */ ({ ...(options ?? {}) });
    let disposed = false;
    let generation = 0;
    let loadScheduled = false;
    let trimmed = false;
    /** @type {AbortController | null} */
    let inFlightController = null;
    /** @type {(() => void) | null} */
    let activeRelease = null;
    /** @type {IntersectionObserver | null} */
    let intersectionObserver = null;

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
        if (disposed || trimmed || isContextDisposed() || loadGeneration !== generation) {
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
            } else if (typeof externalSignal.addEventListener === "function") {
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
            if (disposed || trimmed || isContextDisposed() || loadGeneration !== generation) {
                if (result?.status === "ready") {
                    result.release();
                }
                return;
            }
            if (result?.status === "unsupported") {
                clearImage();
                imageElement.setAttribute("data-thumbnail-state", "unsupported");
                imageElement.setAttribute(
                    "data-thumbnail-animated",
                    result.animated ? "true" : "false"
                );
                currentOptions?.onUnsupported?.(result);
                return;
            }

            releaseActiveUrl();
            activeRelease = result.release;
            imageElement.setAttribute("data-thumbnail-state", "ready");
            imageElement.setAttribute(
                "data-thumbnail-animated",
                result.animated ? "true" : "false"
            );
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
            if (
                disposed ||
                trimmed ||
                isContextDisposed() ||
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
        if (disposed || trimmed || isContextDisposed() || !currentOptions?.target) {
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
                    if (disposed || trimmed || isContextDisposed() || loadGeneration !== generation) {
                        return;
                    }
                    if (entries.some((entry) => entry.isIntersecting)) {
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
            unregisterBinding(registryEntry, ownerDocument);
        },
        reload(nextOptions) {
            if (disposed || isContextDisposed()) {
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

    registerBinding(registryEntry, ownerDocument);
    scheduleLoad();
    return binding;
}

/**
 * Creates a bounded, singleflight, ref-counted LRU thumbnail pool with priority scheduling,
 * viewport-aware `bindImage` eviction, and deterministic `trimMemory` / `dispose` cleanup.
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

    let poolDisposed = isContextDisposed();
    let activeCount = 0;
    /** @type {Map<string, { key: string, refCount: number, released: boolean, result: any }>} */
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
                if (poolDisposed || isContextDisposed() || task.waiters.size === 0) {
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
            if (
                bindingDisposed ||
                trimmed ||
                poolDisposed ||
                isContextDisposed() ||
                loadGeneration !== generation
            ) {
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
                if (
                    bindingDisposed ||
                    trimmed ||
                    poolDisposed ||
                    isContextDisposed() ||
                    loadGeneration !== generation
                ) {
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
                    isContextDisposed() ||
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
            if (
                bindingDisposed ||
                trimmed ||
                poolDisposed ||
                isContextDisposed() ||
                !currentOptions?.target
            ) {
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
                        if (bindingDisposed || trimmed || poolDisposed || isContextDisposed()) {
                            return;
                        }
                        if (entries.some((entry) => entry.isIntersecting)) {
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
                unregisterBinding(registryEntry, ownerDocument);
            },
            reload(nextRequestOrOptions, nextOptions) {
                if (bindingDisposed || poolDisposed || isContextDisposed()) {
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
        registerBinding(registryEntry, ownerDocument);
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
        unregisterPool(poolRegistryEntry);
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
