// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Thin frontend-to-core transport adapter selecting Tauri IPC or optional HTTP calls.
 */

import { createHttpTransport } from "./transport_http.js";
import { TransportError } from "./transport_normalizers.js";
import { createTauriTransport, resolveTauriInvoker } from "./transport_tauri.js";

/**
 * Selects the active transport adapter, preferring Tauri IPC when available.
 * @param {{ baseUrl?: string, fetchImpl?: typeof fetch, globalObject?: StratomiconGlobalObject, timeoutMs?: number }} [options] Selection options.
 * @returns {StratomiconTransport}
 */
export function createTransport(options = {}) {
    const targetGlobal = options.globalObject ?? globalThis;
    if (detectTransportKind(targetGlobal) === "tauri") {
        return createTauriTransport(targetGlobal.__TAURI__, targetGlobal);
    }
    if (typeof options.baseUrl === "string" && options.baseUrl.length > 0) {
        return createHttpTransport({
            baseUrl: options.baseUrl,
            fetchImpl: options.fetchImpl,
            timeoutMs: options.timeoutMs,
        });
    }
    throw new TransportError(
        "transport_unavailable",
        "No supported backend transport is available.",
        "none"
    );
}

/**
 * Detects whether a Tauri IPC runtime is attached to the supplied global object.
 * @param {StratomiconGlobalObject} [globalObject] Window or global scope to inspect.
 * @returns {"tauri" | "none"}
 */
export function detectTransportKind(globalObject = globalThis) {
    const invokeFunction = resolveTauriInvoker(globalObject?.__TAURI__);
    return invokeFunction === null ? "none" : "tauri";
}

export { TransportError, createHttpTransport, createTauriTransport };
