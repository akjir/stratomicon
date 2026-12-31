// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Capability-scoped, host-bound `context.cache` API factory enforcing active plugin state,
 * declared `cache:read` / `cache:write` permissions, strict key/scope/prefix validation,
 * monotonic `vault_epoch` write guards, and immutable per-plugin caller identity so plugins
 * can only access their own `LOCAL_CACHE` (`persistent`) and `LOCAL_TEMP` (`temp`) partitions.
 */

import { TransportError } from "../transport/errors.js";
import { isPluginActive } from "./helpers.js";

const BASE64_CHUNK_BYTES = 24_576;
const MAX_CACHE_BASE64_CHARS_CORE = Math.ceil((8 * 1024 * 1024) / 3) * 4;
const MAX_CACHE_BASE64_CHARS_EXTERNAL = Math.ceil((2 * 1024 * 1024) / 3) * 4;
const MAX_CACHE_CONTENT_TYPE_BYTES = 128;
export const MAX_CACHE_ENTRY_BYTES_CORE = 8 * 1024 * 1024;
export const MAX_CACHE_ENTRY_BYTES_EXTERNAL = 2 * 1024 * 1024;
const MAX_CACHE_KEY_BYTES = 128;
const MAX_CACHE_PREFIX_BYTES = 128;
const VALID_CACHE_CLEAR_SCOPES = new Set(["all", "persistent", "temp"]);
const VALID_CACHE_CONTENT_TYPE_PATTERN = /^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/;
const VALID_CACHE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VALID_CACHE_PREFIX_PATTERN = /^[A-Za-z0-9._:-]{0,128}$/;
const VALID_CACHE_SCOPES = new Set(["persistent", "temp"]);
const WINDOWS_RESERVED_NAMES = new Set([
    "AUX",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "CON",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "NUL",
    "PRN",
]);

/**
 * Validates one cache content type (`1..=128` ASCII bare `type/subtype` without control chars).
 * @param {unknown} rawContentType Candidate content type string or null/undefined.
 * @param {string} [transportKind] Transport identifier for structured errors.
 * @returns {string | null}
 */
export function normalizePluginCacheContentType(rawContentType, transportKind = "plugin") {
    if (rawContentType === null || rawContentType === undefined) {
        return null;
    }
    if (typeof rawContentType !== "string") {
        throw new TransportError(
            "cache_invalid_input",
            "Cache contentType must be a valid bare MIME type string.",
            transportKind
        );
    }
    if (/[\u0000-\u001F\u007F]/.test(rawContentType)) {
        throw new TransportError(
            "cache_invalid_input",
            "Cache contentType must not contain control characters.",
            transportKind
        );
    }
    const trimmed = rawContentType.trim();
    if (trimmed.length === 0) {
        return null;
    }
    if (
        trimmed.length > MAX_CACHE_CONTENT_TYPE_BYTES ||
        !VALID_CACHE_CONTENT_TYPE_PATTERN.test(trimmed)
    ) {
        throw new TransportError(
            "cache_invalid_input",
            "Cache contentType must be a bare MIME type such as application/json.",
            transportKind
        );
    }
    return trimmed.toLowerCase();
}

/**
 * Validates one cache key (`1..=128` ASCII `[A-Za-z0-9._:-]`, no leading `.`/`-`, no `..`,
 * and no Windows reserved device names).
 * @param {unknown} rawKey Candidate cache key.
 * @param {string} [transportKind] Transport identifier for structured errors.
 * @returns {string}
 */
export function assertValidPluginCacheKey(rawKey, transportKind = "plugin") {
    if (
        typeof rawKey !== "string" ||
        rawKey.length === 0 ||
        rawKey.length > MAX_CACHE_KEY_BYTES ||
        rawKey.includes("..") ||
        !VALID_CACHE_KEY_PATTERN.test(rawKey)
    ) {
        throw new TransportError(
            "cache_invalid_input",
            "Cache key must be 1 to 128 ASCII characters ([A-Za-z0-9._:-], no leading '.' or '-', no '..').",
            transportKind
        );
    }
    const stem = rawKey.split(".")[0].toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(stem)) {
        throw new TransportError(
            "cache_invalid_input",
            "Cache key must not use a reserved OS device name.",
            transportKind
        );
    }
    return rawKey;
}

/**
 * Validates an optional `cache.list` prefix filter (`0..=128` safe ASCII characters, zero `..`).
 * @param {unknown} rawPrefix Candidate prefix string or null/undefined.
 * @param {string} [transportKind] Transport identifier for structured errors.
 * @returns {string | null}
 */
export function normalizePluginCachePrefix(rawPrefix, transportKind = "plugin") {
    if (rawPrefix === null || rawPrefix === undefined || rawPrefix === "") {
        return null;
    }
    if (
        typeof rawPrefix !== "string" ||
        rawPrefix.length > MAX_CACHE_PREFIX_BYTES ||
        rawPrefix.includes("..") ||
        !VALID_CACHE_PREFIX_PATTERN.test(rawPrefix)
    ) {
        throw new TransportError(
            "cache_invalid_input",
            "Cache prefix must be up to 128 safe ASCII characters without '..'.",
            transportKind
        );
    }
    return rawPrefix;
}

/**
 * Extracts and validates the cache lifetime scope (`"persistent"` default or `"temp"`).
 * @param {unknown} options Optional `{ scope?: "persistent" | "temp" }` or bare scope string.
 * @param {string} [transportKind] Transport identifier for structured errors.
 * @returns {CacheScope}
 */
export function normalizePluginCacheScope(options, transportKind = "plugin") {
    if (options === null || options === undefined) {
        return "persistent";
    }
    const rawScope =
        typeof options === "string"
            ? options
            : typeof options === "object" && !Array.isArray(options)
              ? /** @type {Record<string, unknown>} */ (options).scope
              : undefined;
    if (rawScope === undefined || rawScope === null) {
        return "persistent";
    }
    if (typeof rawScope === "string" && VALID_CACHE_SCOPES.has(rawScope)) {
        return /** @type {CacheScope} */ (rawScope);
    }
    throw new TransportError(
        "cache_invalid_input",
        'Cache scope must be "persistent" or "temp".',
        transportKind
    );
}

/**
 * Extracts and validates a cache clear scope (`"persistent"`, `"temp"`, or `"all"`).
 * @param {unknown} options Optional `{ scope?: CacheClearScope }` or bare scope string.
 * @param {string} [transportKind] Transport identifier for structured errors.
 * @returns {CacheClearScope}
 */
export function normalizePluginCacheClearScope(options, transportKind = "plugin") {
    if (options === null || options === undefined) {
        return "persistent";
    }
    const rawScope =
        typeof options === "string"
            ? options
            : typeof options === "object" && !Array.isArray(options)
              ? /** @type {Record<string, unknown>} */ (options).scope
              : undefined;
    if (rawScope === undefined || rawScope === null) {
        return "persistent";
    }
    if (typeof rawScope === "string" && VALID_CACHE_CLEAR_SCOPES.has(rawScope)) {
        return /** @type {CacheClearScope} */ (rawScope);
    }
    throw new TransportError(
        "cache_invalid_input",
        'Cache clear scope must be "persistent", "temp", or "all".',
        transportKind
    );
}

/**
 * Encodes raw `Uint8Array` or validates a Base64 string payload for `cache.put`.
 * @param {unknown} rawData Base64 string or `Uint8Array`.
 * @param {string} [transportKind] Transport identifier for structured errors.
 * @param {number} [maxEntryBytes] Maximum decoded entry payload bytes (defaults to External 2 MiB cap).
 * @returns {string}
 */
export function normalizePluginCacheDataBase64(
    rawData,
    transportKind = "plugin",
    maxEntryBytes = MAX_CACHE_ENTRY_BYTES_EXTERNAL
) {
    const effectiveMaxBytes =
        typeof maxEntryBytes === "number" &&
        Number.isSafeInteger(maxEntryBytes) &&
        maxEntryBytes > 0
            ? maxEntryBytes
            : MAX_CACHE_ENTRY_BYTES_EXTERNAL;
    const maxBase64Chars =
        effectiveMaxBytes === MAX_CACHE_ENTRY_BYTES_CORE
            ? MAX_CACHE_BASE64_CHARS_CORE
            : effectiveMaxBytes === MAX_CACHE_ENTRY_BYTES_EXTERNAL
              ? MAX_CACHE_BASE64_CHARS_EXTERNAL
              : Math.ceil(effectiveMaxBytes / 3) * 4;
    if (typeof rawData === "string") {
        if (rawData.length > maxBase64Chars) {
            throw new TransportError(
                "cache_entry_too_large",
                `Cache payload exceeds the ${effectiveMaxBytes}-byte per-entry limit.`,
                transportKind
            );
        }
        return rawData;
    }
    if (isUint8ArrayLike(rawData)) {
        if (rawData.byteLength > effectiveMaxBytes) {
            throw new TransportError(
                "cache_entry_too_large",
                `Cache payload exceeds the ${effectiveMaxBytes}-byte per-entry limit.`,
                transportKind
            );
        }
        return encodeUint8ArrayToBase64(rawData);
    }
    throw new TransportError(
        "cache_invalid_input",
        "Cache payload must be a Base64 string or Uint8Array.",
        transportKind
    );
}

/**
 * Builds the frozen per-plugin `context.cache` capability API bound immutably to `plugin.id`.
 *
 * Host callers never trust any `pluginId` argument from plugin code; every call routes strictly
 * with the bound `plugin.id` and verifies live active state plus declared `cache:read` /
 * `cache:write` permissions before invoking the underlying host transport.
 * @param {StratomiconTransport | Record<string, any> | null | undefined} rawTransport Underlying host transport adapter.
 * @param {PluginDescriptor | { active?: boolean, enabled?: boolean, id: string, origin?: string, permissions?: Array<string>, status?: string }} plugin Initial plugin descriptor.
 * @param {{
 *   getLiveDescriptor?: (() => (PluginDescriptor | null | undefined)) | null,
 *   getVaultEpoch?: (() => (number | null | undefined)) | null,
 * } | (() => (PluginDescriptor | null | undefined)) | null} [options] Optional live descriptor and vault-epoch resolvers.
 * @returns {Readonly<PluginCacheApi>}
 */
export function createScopedPluginCacheApi(rawTransport, plugin, options = null) {
    const pluginId = String(plugin?.id ?? "");
    const transportKind = rawTransport?.kind ?? "plugin";
    const getLiveDescriptor =
        typeof options === "function"
            ? options
            : typeof options?.getLiveDescriptor === "function"
              ? options.getLiveDescriptor
              : null;
    const getVaultEpoch =
        typeof options === "object" && options !== null && typeof options.getVaultEpoch === "function"
            ? options.getVaultEpoch
            : null;

    const resolveLivePlugin = () => {
        if (typeof getLiveDescriptor === "function") {
            return getLiveDescriptor() ?? null;
        }
        return plugin;
    };

    const resolveVaultEpoch = (explicitEpoch) => {
        if (explicitEpoch !== null && explicitEpoch !== undefined) {
            if (
                typeof explicitEpoch === "number" &&
                Number.isSafeInteger(explicitEpoch) &&
                explicitEpoch >= 0
            ) {
                return explicitEpoch;
            }
            throw new TransportError(
                "cache_invalid_input",
                "Cache expectedVaultEpoch must be a non-negative safe integer.",
                transportKind
            );
        }
        if (typeof getVaultEpoch === "function") {
            const liveEpoch = getVaultEpoch();
            if (
                typeof liveEpoch === "number" &&
                Number.isSafeInteger(liveEpoch) &&
                liveEpoch >= 0
            ) {
                return liveEpoch;
            }
        }
        return null;
    };

    const requireCachePermission = (requiredPermission, operationName) => {
        const live = resolveLivePlugin();
        if (!live || !isPluginActive(/** @type {PluginDescriptor} */ (live))) {
            throw new TransportError(
                "plugin_disabled",
                `Plugin ${pluginId} is not active and cannot call ${operationName}.`,
                transportKind
            );
        }
        const declared = Array.isArray(live.permissions) ? live.permissions : [];
        if (!declared.includes(requiredPermission)) {
            throw new TransportError(
                "permission_denied",
                `Plugin ${pluginId} does not declare ${requiredPermission} for ${operationName}.`,
                transportKind
            );
        }
        return live;
    };

    const requireTransportMethod = (methodName) => {
        const method = /** @type {Record<string, any> | null | undefined} */ (rawTransport)?.[
            methodName
        ];
        if (typeof method !== "function") {
            throw new TransportError(
                "transport_unavailable",
                `Plugin cache storage (${methodName}) is unavailable in this environment.`,
                transportKind
            );
        }
        return method;
    };

    /** @type {PluginCacheApi} */
    const api = {
        async clear(clearOptions = null) {
            requireCachePermission("cache:write", "cache.clear");
            const scope = normalizePluginCacheClearScope(clearOptions, transportKind);
            const expectedVaultEpoch = resolveVaultEpoch(
                typeof clearOptions === "object" && clearOptions !== null
                    ? /** @type {Record<string, unknown>} */ (clearOptions).expectedVaultEpoch
                    : null
            );
            const invoke = requireTransportMethod("pluginCacheClear");
            return invoke(pluginId, scope, expectedVaultEpoch);
        },
        async delete(key, deleteOptions = null) {
            requireCachePermission("cache:write", "cache.delete");
            const safeKey = assertValidPluginCacheKey(key, transportKind);
            const scope = normalizePluginCacheScope(deleteOptions, transportKind);
            const expectedVaultEpoch = resolveVaultEpoch(
                typeof deleteOptions === "object" && deleteOptions !== null
                    ? /** @type {Record<string, unknown>} */ (deleteOptions).expectedVaultEpoch
                    : null
            );
            const invoke = requireTransportMethod("pluginCacheDelete");
            return invoke(pluginId, scope, safeKey, expectedVaultEpoch);
        },
        async get(key, getOptions = null) {
            requireCachePermission("cache:read", "cache.get");
            const safeKey = assertValidPluginCacheKey(key, transportKind);
            const scope = normalizePluginCacheScope(getOptions, transportKind);
            const invoke = requireTransportMethod("pluginCacheGet");
            const response = await invoke(pluginId, scope, safeKey);
            return response && typeof response === "object" && response.entry
                ? response.entry
                : null;
        },
        async list(listOptions = null) {
            requireCachePermission("cache:read", "cache.list");
            const scope = normalizePluginCacheScope(listOptions, transportKind);
            const prefix = normalizePluginCachePrefix(
                typeof listOptions === "object" && listOptions !== null
                    ? /** @type {Record<string, unknown>} */ (listOptions).prefix
                    : null,
                transportKind
            );
            const invoke = requireTransportMethod("pluginCacheList");
            return invoke(pluginId, scope, prefix);
        },
        async put(key, data, putOptions = null) {
            const livePlugin = requireCachePermission("cache:write", "cache.put");
            const safeKey = assertValidPluginCacheKey(key, transportKind);
            const maxEntryBytes =
                livePlugin.origin === "core"
                    ? MAX_CACHE_ENTRY_BYTES_CORE
                    : MAX_CACHE_ENTRY_BYTES_EXTERNAL;
            const dataBase64 = normalizePluginCacheDataBase64(data, transportKind, maxEntryBytes);
            const scope = normalizePluginCacheScope(putOptions, transportKind);
            const contentType = normalizePluginCacheContentType(
                typeof putOptions === "object" && putOptions !== null
                    ? /** @type {Record<string, unknown>} */ (putOptions).contentType
                    : null,
                transportKind
            );
            const expectedVaultEpoch = resolveVaultEpoch(
                typeof putOptions === "object" && putOptions !== null
                    ? /** @type {Record<string, unknown>} */ (putOptions).expectedVaultEpoch
                    : null
            );
            const invoke = requireTransportMethod("pluginCachePut");
            return invoke(
                pluginId,
                scope,
                safeKey,
                dataBase64,
                contentType,
                expectedVaultEpoch
            );
        },
        async stats() {
            requireCachePermission("cache:read", "cache.stats");
            const invoke = requireTransportMethod("pluginCacheStats");
            return invoke(pluginId);
        },
    };
    return Object.freeze(api);
}

/**
 * Encodes a `Uint8Array` into standard RFC 4648 Base64 in multiple-of-3 chunks so every
 * non-final chunk encodes without padding and avoids ConsString memory amplification.
 * @param {Uint8Array} bytes Raw payload bytes.
 * @returns {string}
 */
function encodeUint8ArrayToBase64(bytes) {
    if (bytes.byteLength === 0) {
        return "";
    }
    /** @type {Array<string>} */
    const parts = [];
    for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + BASE64_CHUNK_BYTES);
        parts.push(btoa(String.fromCharCode(...chunk)));
    }
    return parts.join("");
}

/**
 * Cross-realm `Uint8Array` guard (`vm` / `iframe` safe; excludes `DataView` and other TypedArrays).
 * @param {unknown} value Candidate payload value.
 * @returns {value is Uint8Array}
 */
function isUint8ArrayLike(value) {
    return (
        ArrayBuffer.isView(value) &&
        Object.prototype.toString.call(value) === "[object Uint8Array]"
    );
}
