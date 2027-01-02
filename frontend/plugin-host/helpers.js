// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared plugin-host helpers for package cache-busting, active-state checks, and attributed
 * plugin diagnostic logging across Core plugins, Web Components, and sandboxed iframes.
 */

import {
    TransportError,
    isValidExternalHttpUrl,
    isValidInlineLocalPath,
    normalizeLogFields,
    normalizePluginLogBatchEntries,
} from "../transport/errors.js";

export { TransportError, isValidExternalHttpUrl, isValidInlineLocalPath };

/** @type {WeakMap<Function, Map<string, unknown>>} */
const IMPORTED_CORE_MODULES_BY_IMPORTER = new WeakMap();
const PACKAGE_VERSION_HEX_PATTERN = /^[0-9a-f]{12,64}$/;

/**
 * Insertion-ordered `Map` subclass enforcing both entry-count and total-byte LRU ceilings with
 * `O(1)` byte accounting, prefix eviction, and memory trimming.
 * @template K, V
 * @extends {Map<K, V>}
 */
export class ByteBoundedLruMap extends Map {
    /** @type {Map<K, number>} */
    #entryBytes = new Map();
    /** @type {number} */
    #maxBytes;
    /** @type {number} */
    #maxEntries;
    /** @type {(value: V) => number} */
    #measureBytes;
    /** @type {number} */
    #totalBytes = 0;

    /**
     * @param {{ maxBytes: number, maxEntries: number, measureBytes: (value: V) => number }} options Cache bounds and byte estimator.
     */
    constructor(options) {
        super();
        this.#maxBytes =
            typeof options?.maxBytes === "number" &&
            Number.isFinite(options.maxBytes) &&
            options.maxBytes > 0
                ? Math.trunc(options.maxBytes)
                : 8 * 1024 * 1024;
        this.#maxEntries =
            typeof options?.maxEntries === "number" &&
            Number.isFinite(options.maxEntries) &&
            options.maxEntries > 0
                ? Math.trunc(options.maxEntries)
                : 256;
        this.#measureBytes =
            typeof options?.measureBytes === "function" ? options.measureBytes : () => 0;
    }

    /** @returns {number} */
    get maxBytes() {
        return this.#maxBytes;
    }

    /** @returns {number} */
    get totalBytes() {
        return this.#totalBytes;
    }

    clear() {
        this.#entryBytes.clear();
        this.#totalBytes = 0;
        super.clear();
    }

    /**
     * @param {K} key
     * @returns {boolean}
     */
    delete(key) {
        if (!super.has(key)) {
            return false;
        }
        const entrySize = this.#entryBytes.get(key) ?? 0;
        this.#entryBytes.delete(key);
        this.#totalBytes = Math.max(0, this.#totalBytes - entrySize);
        return super.delete(key);
    }

    /**
     * Removes every string-keyed entry starting with `prefix` and returns the evicted entry count.
     * @param {string} prefix Key prefix to evict.
     * @returns {number}
     */
    deleteByPrefix(prefix) {
        if (typeof prefix !== "string" || prefix.length === 0 || this.size === 0) {
            return 0;
        }
        let removed = 0;
        for (const key of this.keys()) {
            if (typeof key === "string" && key.startsWith(prefix)) {
                if (this.delete(key)) {
                    removed += 1;
                }
            }
        }
        return removed;
    }

    /**
     * Reads `key` and refreshes its recency position without changing byte accounting.
     * @param {K} key
     * @returns {V | undefined}
     */
    get(key) {
        if (!super.has(key)) {
            return undefined;
        }
        const value = super.get(key);
        super.delete(key);
        super.set(key, /** @type {V} */ (value));
        return value;
    }

    /**
     * Inserts or updates `key`, evicting oldest entries until both `maxEntries` and `maxBytes`
     * hold. Oversized single values exceeding `maxBytes` are not retained.
     * @param {K} key
     * @param {V} value
     * @returns {this}
     */
    set(key, value) {
        const rawBytes = this.#measureBytes(value);
        const entrySize =
            typeof rawBytes === "number" && Number.isFinite(rawBytes) && rawBytes > 0
                ? Math.trunc(rawBytes)
                : 0;
        if (super.has(key)) {
            this.delete(key);
        }
        if (entrySize > this.#maxBytes) {
            return this;
        }
        while (
            this.size > 0 &&
            (this.size >= this.#maxEntries || this.#totalBytes + entrySize > this.#maxBytes)
        ) {
            const oldestKey = this.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            this.delete(oldestKey);
        }
        super.set(key, value);
        this.#entryBytes.set(key, entrySize);
        this.#totalBytes += entrySize;
        return this;
    }

    /**
     * Evicts least-recently-used entries until `totalBytes <= targetBytes` (clears all at `0`).
     * @param {number} [targetBytes]
     * @returns {number}
     */
    trimToBytes(targetBytes = 0) {
        const safeTarget =
            typeof targetBytes === "number" && Number.isFinite(targetBytes) && targetBytes > 0
                ? Math.trunc(targetBytes)
                : 0;
        if (safeTarget === 0) {
            const cleared = this.size;
            this.clear();
            return cleared;
        }
        let removed = 0;
        while (this.size > 0 && this.#totalBytes > safeTarget) {
            const oldestKey = this.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            if (this.delete(oldestKey)) {
                removed += 1;
            }
        }
        return removed;
    }
}

/**
 * Appends a short `?v=<packageSha256>` cache-busting token when a valid package SHA-256 digest
 * is present so reloaded external plugin updates bypass stale WebView ES module caches cleanly.
 * @param {string | null | undefined} assetUrl Resolved plugin asset URL.
 * @param {string | null | undefined} packageSha256 Optional canonical lowercase SHA-256 package digest.
 * @returns {string | null}
 */
export function appendPackageVersionQuery(assetUrl, packageSha256) {
    if (typeof assetUrl !== "string" || assetUrl.length === 0) {
        return null;
    }
    if (typeof packageSha256 !== "string" || !PACKAGE_VERSION_HEX_PATTERN.test(packageSha256)) {
        return assetUrl;
    }
    const separator = assetUrl.includes("?") ? "&" : "?";
    return `${assetUrl}${separator}v=${packageSha256.slice(0, 12)}`;
}

/**
 * Builds the plugin-attributed diagnostic logging helper attached to every UI plugin context.
 * Normalizes structured field maps (coercing scalars and stripping prototype keys), supports
 * batched emissions and scoped child loggers (`withContext`), and never rejects caller promises
 * when logging is disabled, rate-limited, or the transport is disposed.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null} transport Active backend or plugin-scoped transport adapter.
 * @param {string} pluginId Verified plugin identifier.
 * @param {Record<string, string> | null} [baseFields] Optional default fields attached to every emitted entry.
 * @returns {Readonly<PluginLogApi>}
 */
export function createPluginLogApi(transport, pluginId, baseFields = null) {
    const defaultFields = baseFields !== null ? normalizeLogFields(baseFields) : null;
    const hasBaseFields = defaultFields !== null && Object.keys(defaultFields).length > 0;

    const mergeFields = (fields) => {
        if (!hasBaseFields) {
            return normalizeLogFields(fields);
        }
        const callFields =
            typeof fields === "object" && fields !== null && !Array.isArray(fields) ? fields : {};
        return normalizeLogFields({ ...defaultFields, ...callFields });
    };

    /**
     * @param {string} level
     * @param {string} event
     * @param {Record<string, unknown>} [fields]
     * @param {string | null} [message]
     * @returns {Promise<LogRecordResponse>}
     */
    const emitPluginLog = (level, event, fields = {}, message = null) => {
        if (typeof transport?.pluginLogEvent !== "function") {
            return Promise.resolve({ recorded: false });
        }
        try {
            return Promise.resolve(
                transport.pluginLogEvent(
                    pluginId,
                    String(level ?? "info"),
                    String(event ?? "plugin.event"),
                    mergeFields(fields),
                    typeof message === "string" ? message : null
                )
            ).catch(() => ({ recorded: false }));
        } catch {
            return Promise.resolve({ recorded: false });
        }
    };

    const emitPluginBatch = (entries) => {
        const normalizedEntries = normalizePluginLogBatchEntries(
            entries,
            hasBaseFields ? defaultFields : null
        );
        if (normalizedEntries.length === 0) {
            return Promise.resolve({ droppedCount: 0, recordedCount: 0 });
        }
        if (typeof transport?.pluginLogBatch === "function") {
            try {
                return Promise.resolve(transport.pluginLogBatch(pluginId, normalizedEntries)).catch(
                    () => ({ droppedCount: normalizedEntries.length, recordedCount: 0 })
                );
            } catch {
                return Promise.resolve({ droppedCount: normalizedEntries.length, recordedCount: 0 });
            }
        }
        if (typeof transport?.pluginLogEvent !== "function") {
            return Promise.resolve({ droppedCount: normalizedEntries.length, recordedCount: 0 });
        }
        return Promise.all(
            normalizedEntries.map((entry) =>
                emitPluginLog(entry.level, entry.event, entry.fields, entry.message)
            )
        ).then((outcomes) => {
            let recordedCount = 0;
            for (const outcome of outcomes) {
                if (outcome?.recorded) {
                    recordedCount += 1;
                }
            }
            return {
                droppedCount: normalizedEntries.length - recordedCount,
                recordedCount,
            };
        });
    };

    /** @type {PluginLogApi} */
    const logApi = {
        batch: emitPluginBatch,
        debug: (event, fields = {}, message = null) => emitPluginLog("debug", event, fields, message),
        error: (event, fields = {}, message = null) => emitPluginLog("error", event, fields, message),
        event: emitPluginLog,
        info: (event, fields = {}, message = null) => emitPluginLog("info", event, fields, message),
        trace: (event, fields = {}, message = null) => emitPluginLog("trace", event, fields, message),
        warn: (event, fields = {}, message = null) => emitPluginLog("warn", event, fields, message),
        withContext: (extraFields) =>
            createPluginLogApi(transport, pluginId, mergeFields(extraFields)),
    };
    return Object.freeze(logApi);
}

/**
 * Performs standard browser ES-module dynamic import.
 * @param {string} moduleUrl Resolved plugin script URL.
 * @returns {Promise<unknown>}
 */
export function defaultDynamicImport(moduleUrl) {
    return import(moduleUrl);
}

/**
 * Detaches `activeElement` from `container` and invokes `disconnectedCallback()` only when the
 * browser Custom Elements runtime did not already fire it natively on detach.
 * @param {PluginHostElement | NomPluginHostElement | null} activeElement Mounted custom element instance.
 * @param {HTMLElement} container Host mount container.
 * @param {StratomiconGlobalObject} globalObject Target window or test global scope.
 * @param {string} tagName Registered custom element tag name.
 */
export function detachAndDisconnectElement(activeElement, container, globalObject, tagName) {
    if (activeElement === null) {
        return;
    }
    const wasConnected = Boolean(activeElement.isConnected);
    const isNativeConnectedCustomElement =
        wasConnected &&
        typeof globalObject?.HTMLElement === "function" &&
        activeElement instanceof globalObject.HTMLElement &&
        Boolean(globalObject?.customElements?.get?.(tagName));
    if (activeElement.parentNode === container) {
        container.removeChild(activeElement);
    }
    if (!isNativeConnectedCustomElement && typeof activeElement.disconnectedCallback === "function") {
        try {
            activeElement.disconnectedCallback();
        } catch {
            // Isolate custom element teardown errors so remaining cleanup completes cleanly.
        }
    }
}

/**
 * Invokes an optional `registerNomComponents(globalObject, uiKit)` hook when the custom element
 * tag is not yet defined in the target `globalObject.customElements` registry.
 * @param {unknown} loadedModule Dynamically imported plugin UI module.
 * @param {StratomiconGlobalObject} globalObject Target window or test global scope.
 * @param {string} tagName Target custom HTML element tag name.
 * @param {unknown} uiKit Canonical `STRATOMICON_UI` kit forwarded to `registerNomComponents`.
 */
export function ensureCustomElementsRegistered(loadedModule, globalObject, tagName, uiKit) {
    const registry = globalObject?.customElements;
    if (registry && typeof registry.get === "function" && registry.get(tagName)) {
        return;
    }
    const moduleRecord =
        typeof loadedModule === "object" && loadedModule !== null
            ? /** @type {Record<string, unknown>} */ (loadedModule)
            : null;
    if (typeof moduleRecord?.registerNomComponents === "function") {
        moduleRecord.registerNomComponents(globalObject, uiKit);
    }
}

/**
 * Returns a previously resolved Core plugin module for `(importModule, entryUrl)` so repeat mounts
 * across `.nom` and file-handler views attach registered Core Web Components synchronously.
 * @param {Function} importModule Dynamic module loader function.
 * @param {string} entryUrl Resolved cache-busted module URL.
 * @returns {unknown}
 */
export function getCachedCorePluginModule(importModule, entryUrl) {
    return IMPORTED_CORE_MODULES_BY_IMPORTER.get(importModule)?.get(entryUrl);
}

/**
 * Returns true when `plugin` is effectively active and permitted to run in the current session.
 * @param {PluginDescriptor | null | undefined} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
export function isPluginActive(plugin) {
    if (!plugin || typeof plugin !== "object") {
        return false;
    }
    if (typeof plugin.active === "boolean") {
        return plugin.active;
    }
    if (plugin.enabled === false) {
        return false;
    }
    if (
        plugin.status === "disabled" ||
        plugin.status === "disabled_by_dependency" ||
        plugin.status === "disabled_by_external_policy" ||
        plugin.status === "disabled_by_wasm"
    ) {
        return false;
    }
    if (plugin.status === "pending_wasm_approval" && plugin.wasmMode === "required") {
        return false;
    }
    return true;
}

/**
 * Stores a resolved Core plugin module in the shared per-importer cache for synchronous repeat mounts.
 * @param {Function} importModule Dynamic module loader function.
 * @param {string} entryUrl Resolved cache-busted module URL.
 * @param {unknown} loadedModule Resolved ES module namespace.
 */
export function setCachedCorePluginModule(importModule, entryUrl, loadedModule) {
    if (typeof importModule !== "function" || loadedModule === undefined) {
        return;
    }
    let urlCache = IMPORTED_CORE_MODULES_BY_IMPORTER.get(importModule);
    if (!urlCache) {
        urlCache = new Map();
        IMPORTED_CORE_MODULES_BY_IMPORTER.set(importModule, urlCache);
    }
    urlCache.set(entryUrl, loadedModule);
}
