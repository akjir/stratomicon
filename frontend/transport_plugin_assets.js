// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-side bounded plugin asset text loader used to feed verified external plugin JS and CSS
 * into isolated sandboxed `<iframe>` instances without permitting outbound network access inside
 * the sandbox (`connect-src 'none'`).
 */

import { TransportError } from "./transport_errors.js";

const ALLOWED_ASSET_PROTOCOLS = new Set(["http:", "https:", "stratomicon-plugin:", "tauri:"]);
const DEFAULT_ASSET_FETCH_TIMEOUT_MS = 10_000;
export const MAX_PLUGIN_SANDBOX_ASSET_BYTES = 4_194_304;
const UTF8_ENCODER = new TextEncoder();
/** @type {string | null} */
let cachedUiKitStylesText = null;

/**
 * Fetches a verified plugin asset URL as UTF-8 text on the host side, enforcing URL allowlists,
 * request timeout, HTTP status checks, and `MAX_PLUGIN_SANDBOX_ASSET_BYTES`.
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

    const handleExternalAbort = () => {
        requestController.abort();
    };
    if (externalSignal && typeof externalSignal.addEventListener === "function") {
        externalSignal.addEventListener("abort", handleExternalAbort, { once: true });
    }
    const timerId = setTimeout(() => {
        requestController.abort();
    }, timeoutMs);

    try {
        const response = await fetchFunction(validatedUrl, {
            method: "GET",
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
        const text = await response.text();
        if (UTF8_ENCODER.encode(text).byteLength > maxBytes) {
            throw new TransportError(
                "plugin_asset_too_large",
                "Plugin asset exceeds the maximum sandbox asset byte limit.",
                "plugin-sandbox"
            );
        }
        return text;
    } catch (error) {
        if (error instanceof TransportError) {
            throw error;
        }
        if (requestController.signal.aborted) {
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
 * Fetches and caches `stratomicon-ui/stratomicon-ui.css` on the host side so sandboxed external
 * plugin `<iframe>` realms receive Stratomicon UI Kit styling without needing outbound network access.
 * Returns `null` cleanly when running in headless unit tests without an HTTP/Tauri asset host.
 * @param {{ baseHref?: string | null, fetchImpl?: typeof fetch | null, signal?: AbortSignal | null }} [options] Optional fetch overrides.
 * @returns {Promise<string | null>}
 */
export async function fetchUiKitStylesText(options = {}) {
    if (cachedUiKitStylesText !== null) {
        return cachedUiKitStylesText;
    }
    const baseHref = options.baseHref ?? null;
    if (!baseHref || typeof baseHref !== "string") {
        return null;
    }
    try {
        const text = await fetchPluginAssetText("stratomicon-ui/stratomicon-ui.css", {
            baseHref,
            fetchImpl: options.fetchImpl,
            maxBytes: 524_288,
            signal: options.signal,
            timeoutMs: 4_000,
        });
        cachedUiKitStylesText = text;
        return text;
    } catch {
        return null;
    }
}

/**
 * Validates that `rawAssetUrl` uses an allowlisted protocol without embedded userinfo or
 * protocol-relative redirects.
 * @param {unknown} rawAssetUrl Candidate plugin asset URL.
 * @param {string | null} [baseHref] Optional host document location URL for relative paths.
 * @returns {string}
 */
export function validatePluginSandboxAssetUrl(rawAssetUrl, baseHref = null) {
    if (typeof rawAssetUrl !== "string") {
        throw new TransportError("invalid_asset_url", "Plugin asset URL must be a string.", "plugin-sandbox");
    }
    const trimmed = rawAssetUrl.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//")) {
        throw new TransportError("invalid_asset_url", "Plugin asset URL is invalid.", "plugin-sandbox");
    }
    let parsedUrl;
    try {
        parsedUrl = baseHref ? new URL(trimmed, baseHref) : new URL(trimmed);
    } catch {
        throw new TransportError("invalid_asset_url", "Plugin asset URL could not be parsed.", "plugin-sandbox");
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
    return parsedUrl.href;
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
