// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-side bounded plugin asset text loader used to feed verified external plugin JS and CSS
 * into isolated sandboxed `<iframe>` instances without permitting outbound network access inside
 * the sandbox (`connect-src 'none'`).
 */

import { TransportError } from "./transport_errors.js";

const ALLOWED_ASSET_PROTOCOLS = new Set(["http:", "https:", "stratomicon-plugin:", "tauri:"]);
const ALLOWED_LOCAL_ASSET_HOSTNAMES = new Set([
    "127.0.0.1",
    "::1",
    "[::1]",
    "localhost",
    "stratomicon-plugin.localhost",
]);
const DEFAULT_ASSET_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_UI_KIT_FETCH_KEY = Object.freeze({});
export const MAX_PLUGIN_SANDBOX_ASSET_BYTES = 4_194_304;
const MAX_UI_KIT_CACHE_ENTRIES = 16;
const UI_KIT_STYLES_CACHE = new WeakMap();
const UI_KIT_STYLES_INFLIGHT_CACHE = new WeakMap();
const UTF8_ENCODER = new TextEncoder();

/**
 * Fetches a verified plugin asset URL as UTF-8 text on the host side, enforcing URL allowlists,
 * redirect blocking, request timeout, HTTP status checks, and streaming `maxBytes` bounds.
 * @param {string} rawAssetUrl Resolved plugin asset URL from `transport.resolvePluginAssetUrl`.
 * @param {{ baseHref?: string | null, fetchImpl?: typeof fetch | null, maxBytes?: number, signal?: AbortSignal | null, timeoutMs?: number }} [options] Optional fetch overrides and bounds.
 * @returns {Promise<string>}
 */
export async function fetchPluginAssetText(rawAssetUrl, options = {}) {
    const validatedUrl = validatePluginSandboxAssetUrl(rawAssetUrl, options.baseHref ?? null);
    const maxBytes = resolveMaxAssetBytes(options.maxBytes);
    const timeoutMs = resolveFetchTimeoutMs(options.timeoutMs);
    const fetchFunction = resolveFetchFunction(options.fetchImpl);

    const requestController = new AbortController();
    const externalSignal = options.signal ?? null;
    if (externalSignal?.aborted) {
        throw new TransportError(
            "asset_fetch_aborted",
            "Plugin asset fetch was aborted.",
            "plugin-sandbox"
        );
    }

    let timedOut = false;
    const handleExternalAbort = () => {
        requestController.abort();
    };
    if (externalSignal && typeof externalSignal.addEventListener === "function") {
        externalSignal.addEventListener("abort", handleExternalAbort, { once: true });
    }
    const timerId = setTimeout(() => {
        timedOut = true;
        requestController.abort();
    }, timeoutMs);
    const timerHandle = /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (timerId));
    if (typeof timerHandle?.unref === "function") {
        timerHandle.unref();
    }

    try {
        const response = await fetchFunction(validatedUrl, {
            method: "GET",
            redirect: "error",
            signal: requestController.signal,
        });
        if (!response || !response.ok) {
            const status = typeof response?.status === "number" ? response.status : 0;
            const code = status === 403 ? "plugin_disabled" : "plugin_asset_unavailable";
            throw new TransportError(
                code,
                `Failed to load plugin asset (status ${status}).`,
                "plugin-sandbox"
            );
        }
        const declaredLength = parseContentLengthHeader(response.headers);
        if (declaredLength !== null && declaredLength > maxBytes) {
            throw new TransportError(
                "plugin_asset_too_large",
                "Plugin asset exceeds the maximum sandbox asset byte limit.",
                "plugin-sandbox"
            );
        }
        return await readBoundedResponseText(response, maxBytes);
    } catch (error) {
        if (error instanceof TransportError) {
            throw error;
        }
        if (externalSignal?.aborted && !timedOut) {
            throw new TransportError(
                "asset_fetch_aborted",
                "Plugin asset fetch was aborted.",
                "plugin-sandbox"
            );
        }
        if (timedOut || requestController.signal.aborted) {
            throw new TransportError(
                "asset_fetch_timeout",
                "Plugin asset request timed out or was cancelled.",
                "plugin-sandbox"
            );
        }
        throw new TransportError(
            "plugin_asset_unavailable",
            "Could not load plugin asset for sandbox execution.",
            "plugin-sandbox"
        );
    } finally {
        clearTimeout(timerId);
        if (externalSignal && typeof externalSignal.removeEventListener === "function") {
            externalSignal.removeEventListener("abort", handleExternalAbort);
        }
    }
}

/**
 * Fetches and caches `stratomicon-ui/stratomicon-ui.css` on the host side keyed by
 * `(baseHref, fetchImpl)`, deduplicating concurrent in-flight fetches behind a waiter-refcounted
 * shared `AbortController` so aborting one caller never cancels surviving waiters.
 * Returns `null` cleanly when running in headless unit tests without an HTTP/Tauri asset host.
 * @param {{ baseHref?: string | null, fetchImpl?: typeof fetch | null, signal?: AbortSignal | null }} [options] Optional fetch overrides.
 * @returns {Promise<string | null>}
 */
export async function fetchUiKitStylesText(options = {}) {
    const baseHref = options.baseHref ?? null;
    if (!baseHref || typeof baseHref !== "string") {
        return null;
    }
    if (options.signal?.aborted) {
        return null;
    }
    const fetchKey = resolveUiKitCacheKey(options.fetchImpl);
    let cacheForFetcher = UI_KIT_STYLES_CACHE.get(fetchKey);
    if (!cacheForFetcher) {
        cacheForFetcher = new Map();
        UI_KIT_STYLES_CACHE.set(fetchKey, cacheForFetcher);
    }
    if (cacheForFetcher.has(baseHref)) {
        const cachedText = cacheForFetcher.get(baseHref);
        cacheForFetcher.delete(baseHref);
        cacheForFetcher.set(baseHref, cachedText);
        return cachedText;
    }
    let inflightForFetcher = UI_KIT_STYLES_INFLIGHT_CACHE.get(fetchKey);
    if (!inflightForFetcher) {
        inflightForFetcher = new Map();
        UI_KIT_STYLES_INFLIGHT_CACHE.set(fetchKey, inflightForFetcher);
    }
    let inflightEntry = inflightForFetcher.get(baseHref);
    if (!inflightEntry) {
        const sharedController = new AbortController();
        const sharedPromise = fetchPluginAssetText("stratomicon-ui/stratomicon-ui.css", {
            baseHref,
            fetchImpl: options.fetchImpl,
            maxBytes: 524_288,
            signal: sharedController.signal,
            timeoutMs: 4_000,
        }).then(
            (text) => {
                if (inflightForFetcher.get(baseHref) === inflightEntry) {
                    inflightForFetcher.delete(baseHref);
                }
                if (typeof text === "string") {
                    if (cacheForFetcher.size >= MAX_UI_KIT_CACHE_ENTRIES) {
                        const oldestKey = cacheForFetcher.keys().next().value;
                        if (oldestKey !== undefined) {
                            cacheForFetcher.delete(oldestKey);
                        }
                    }
                    cacheForFetcher.set(baseHref, text);
                }
                return text;
            },
            () => {
                if (inflightForFetcher.get(baseHref) === inflightEntry) {
                    inflightForFetcher.delete(baseHref);
                }
                return null;
            }
        );
        inflightEntry = {
            activeWaiters: 0,
            controller: sharedController,
            promise: sharedPromise,
        };
        inflightForFetcher.set(baseHref, inflightEntry);
    }
    return awaitSharedUiKitStyles(inflightEntry, options.signal ?? null, () => {
        if (inflightForFetcher.get(baseHref) === inflightEntry) {
            inflightForFetcher.delete(baseHref);
        }
    });
}

/**
 * Validates that `rawAssetUrl` uses an allowlisted protocol without embedded userinfo or
 * protocol-relative redirects, and restricts `http:`/`https:` hosts to `baseHref`'s origin,
 * loopback (`127.0.0.1`, `localhost`, `[::1]`), or `stratomicon-plugin.localhost`.
 * @param {unknown} rawAssetUrl Candidate plugin asset URL.
 * @param {string | null} [baseHref] Optional host document location URL for relative paths.
 * @returns {string}
 */
export function validatePluginSandboxAssetUrl(rawAssetUrl, baseHref = null) {
    if (typeof rawAssetUrl !== "string") {
        throw new TransportError(
            "invalid_asset_url",
            "Plugin asset URL must be a string.",
            "plugin-sandbox"
        );
    }
    const trimmed = rawAssetUrl.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//")) {
        throw new TransportError(
            "invalid_asset_url",
            "Plugin asset URL is invalid.",
            "plugin-sandbox"
        );
    }
    let parsedUrl;
    try {
        parsedUrl = baseHref ? new URL(trimmed, baseHref) : new URL(trimmed);
    } catch {
        throw new TransportError(
            "invalid_asset_url",
            "Plugin asset URL could not be parsed.",
            "plugin-sandbox"
        );
    }
    if (!ALLOWED_ASSET_PROTOCOLS.has(parsedUrl.protocol)) {
        throw new TransportError(
            "invalid_asset_url",
            "Plugin asset URL scheme is not allowed for sandbox loading.",
            "plugin-sandbox"
        );
    }
    if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
        throw new TransportError(
            "invalid_asset_url",
            "Plugin asset URL must not contain embedded credentials.",
            "plugin-sandbox"
        );
    }
    if (
        (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") &&
        !isAllowedHttpAssetOrigin(parsedUrl, baseHref)
    ) {
        throw new TransportError(
            "invalid_asset_url",
            "Plugin asset URL host is not allowed for sandbox loading.",
            "plugin-sandbox"
        );
    }
    return parsedUrl.href;
}

/**
 * Awaits a shared in-flight UI Kit stylesheet fetch with per-caller abort isolation so the
 * shared `AbortController` is cancelled only after the last active waiter aborts.
 * @param {{ activeWaiters: number, controller: AbortController, promise: Promise<string | null> }} inflightEntry Shared fetch descriptor.
 * @param {AbortSignal | null} callerSignal Optional per-caller abort signal.
 * @param {() => void} onAllWaitersAborted Eviction callback invoked when waiter count reaches zero.
 * @returns {Promise<string | null>}
 */
function awaitSharedUiKitStyles(inflightEntry, callerSignal, onAllWaitersAborted) {
    if (callerSignal?.aborted) {
        return Promise.resolve(null);
    }
    inflightEntry.activeWaiters += 1;
    return new Promise((resolve) => {
        let settled = false;
        const cleanup = () => {
            if (callerSignal && typeof callerSignal.removeEventListener === "function") {
                callerSignal.removeEventListener("abort", onAbort);
            }
        };
        const onAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            inflightEntry.activeWaiters = Math.max(0, inflightEntry.activeWaiters - 1);
            if (inflightEntry.activeWaiters === 0) {
                onAllWaitersAborted();
                inflightEntry.controller.abort();
            }
            resolve(null);
        };
        if (callerSignal && typeof callerSignal.addEventListener === "function") {
            callerSignal.addEventListener("abort", onAbort, { once: true });
        }
        inflightEntry.promise.then((value) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            inflightEntry.activeWaiters = Math.max(0, inflightEntry.activeWaiters - 1);
            resolve(value);
        });
    });
}

/**
 * Checks whether an `http:` or `https:` asset URL targets loopback, `stratomicon-plugin.localhost`,
 * or the exact same origin as `baseHref`.
 * @param {URL} parsedUrl Parsed candidate asset URL.
 * @param {string | null} baseHref Optional host base URL.
 * @returns {boolean}
 */
function isAllowedHttpAssetOrigin(parsedUrl, baseHref) {
    if (ALLOWED_LOCAL_ASSET_HOSTNAMES.has(parsedUrl.hostname.toLowerCase())) {
        return true;
    }
    if (typeof baseHref === "string" && baseHref.length > 0) {
        try {
            const baseUrl = new URL(baseHref);
            if (baseUrl.origin !== "null" && parsedUrl.origin === baseUrl.origin) {
                return true;
            }
        } catch {
            // Fall through to reject when baseHref cannot be parsed.
        }
    }
    return false;
}

/**
 * Extracts a valid non-negative integer byte count from a response `Content-Length` header.
 * @param {Headers | { get?: (name: string) => string | null } | null | undefined} headers Response headers.
 * @returns {number | null}
 */
function parseContentLengthHeader(headers) {
    if (!headers || typeof headers.get !== "function") {
        return null;
    }
    const rawValue = headers.get("content-length");
    if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
        return null;
    }
    const parsed = Number.parseInt(rawValue.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Reads a `Response` body incrementally via `response.body.getReader()` and `TextDecoder`
 * (falling back cleanly to `response.text()` for mock responses), cancelling immediately on overflow.
 * @param {Response | Record<string, any>} response Fetch response object.
 * @param {number} maxBytes Maximum permitted UTF-8 byte budget.
 * @returns {Promise<string>}
 */
async function readBoundedResponseText(response, maxBytes) {
    if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: false });
        let totalBytes = 0;
        /** @type {Array<string>} */
        const chunks = [];
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                const bytes =
                    value instanceof Uint8Array
                        ? value
                        : ArrayBuffer.isView(value)
                          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                          : value instanceof ArrayBuffer
                            ? new Uint8Array(value)
                            : UTF8_ENCODER.encode(String(value ?? ""));
                totalBytes += bytes.byteLength;
                if (totalBytes > maxBytes) {
                    if (typeof reader.cancel === "function") {
                        await reader.cancel().catch(() => {});
                    }
                    throw new TransportError(
                        "plugin_asset_too_large",
                        "Plugin asset exceeds the maximum sandbox asset byte limit.",
                        "plugin-sandbox"
                    );
                }
                chunks.push(decoder.decode(bytes, { stream: true }));
            }
            const trailing = decoder.decode();
            if (trailing.length > 0) {
                chunks.push(trailing);
            }
            return chunks.join("");
        } finally {
            if (typeof reader.releaseLock === "function") {
                try {
                    reader.releaseLock();
                } catch {
                    // Ignore already-released reader locks.
                }
            }
        }
    }
    const text = await response.text();
    if (UTF8_ENCODER.encode(text).byteLength > maxBytes) {
        throw new TransportError(
            "plugin_asset_too_large",
            "Plugin asset exceeds the maximum sandbox asset byte limit.",
            "plugin-sandbox"
        );
    }
    return text;
}

/**
 * Resolves a bound `fetch` implementation or throws `fetch_unavailable`.
 * @param {typeof fetch | null | undefined} explicitFetch Optional explicit fetch override.
 * @returns {typeof fetch}
 */
function resolveFetchFunction(explicitFetch) {
    if (typeof explicitFetch === "function") {
        return explicitFetch;
    }
    if (typeof globalThis.fetch === "function") {
        return globalThis.fetch.bind(globalThis);
    }
    throw new TransportError(
        "fetch_unavailable",
        "Asset fetch implementation is unavailable.",
        "plugin-sandbox"
    );
}

/**
 * Clamps the caller-provided asset timeout into a positive finite millisecond duration.
 * @param {unknown} rawTimeout Candidate timeout in milliseconds.
 * @returns {number}
 */
function resolveFetchTimeoutMs(rawTimeout) {
    if (typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0) {
        return rawTimeout;
    }
    return DEFAULT_ASSET_FETCH_TIMEOUT_MS;
}

/**
 * Clamps the caller-provided byte cap within `[1, MAX_PLUGIN_SANDBOX_ASSET_BYTES]`.
 * @param {unknown} rawMaxBytes Candidate byte cap.
 * @returns {number}
 */
function resolveMaxAssetBytes(rawMaxBytes) {
    if (
        typeof rawMaxBytes === "number" &&
        Number.isSafeInteger(rawMaxBytes) &&
        rawMaxBytes > 0 &&
        rawMaxBytes <= MAX_PLUGIN_SANDBOX_ASSET_BYTES
    ) {
        return rawMaxBytes;
    }
    return MAX_PLUGIN_SANDBOX_ASSET_BYTES;
}

/**
 * Returns the WeakMap cache key object corresponding to the active fetch implementation.
 * @param {typeof fetch | null | undefined} explicitFetch Optional explicit fetch override.
 * @returns {object}
 */
function resolveUiKitCacheKey(explicitFetch) {
    if (typeof explicitFetch === "function") {
        return explicitFetch;
    }
    if (typeof globalThis.fetch === "function") {
        return globalThis.fetch;
    }
    return DEFAULT_UI_KIT_FETCH_KEY;
}
