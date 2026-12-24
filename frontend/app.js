// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Minimal App Shell bootstrapper mounting the 3-Region Fractal Tile GUI framework and loading
 * active UI plugins.
 */

import { createShellHost } from "./shell_host.js";
import { createTransport } from "./transport.js";

/**
 * Mounts the Stratomicon App Shell skeleton, connects transport, and activates discovered UI plugins.
 * @param {{ autoSaveDebounceMs?: number, documentObject?: Document, fetchPluginAssetText?: MountSandboxedPluginIframeOptions["fetchAssetText"], globalObject?: StratomiconGlobalObject, idleMemoryTrimDelayMs?: number, importPluginModule?: (url: string) => Promise<unknown>, onSandboxIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"], sessionStateDebounceMs?: number, transport?: StratomiconTransport }} [options] Mount options.
 * @returns {{ dispose: () => void, ready: Promise<void> }}
 */
export function mountApp(options = {}) {
    const documentObject = options.documentObject ?? globalThis.document;
    const globalObject = options.globalObject ?? globalThis;
    let splash = documentObject.getElementById("startup-splash");
    const shellHost = createShellHost({
        autoSaveDebounceMs: options.autoSaveDebounceMs,
        documentObject,
        fetchPluginAssetText: options.fetchPluginAssetText,
        globalObject,
        idleMemoryTrimDelayMs: options.idleMemoryTrimDelayMs,
        importPluginModule: options.importPluginModule,
        onSandboxIframeMounted: options.onSandboxIframeMounted,
        sessionStateDebounceMs: options.sessionStateDebounceMs,
    });

    /** Release the initial overlay once, even if disposal precedes bootstrap completion. */
    const dismissSplash = () => {
        splash?.remove();
        splash = null;
    };

    const initialize = async () => {
        try {
            const baseUrl =
                globalObject.STRATOMICON_API_URL ??
                resolveHttpLocationOrigin(globalObject.location);
            const transport = options.transport ?? createTransport({ baseUrl, globalObject });
            await shellHost.bootstrap(transport);
        } catch (error) {
            shellHost.setBackendUnavailable(error);
        } finally {
            dismissSplash();
        }
    };

    const ready = initialize();

    return {
        dispose() {
            dismissSplash();
            shellHost.dispose();
        },
        ready,
    };
}

/**
 * Resolves the browser HTTP(S) origin as fallback API base URL when running outside Tauri.
 * @param {Location | undefined} locationObject Optional window location object.
 * @returns {string | undefined}
 */
function resolveHttpLocationOrigin(locationObject) {
    if (
        typeof locationObject === "object" &&
        locationObject !== null &&
        (locationObject.protocol === "http:" || locationObject.protocol === "https:") &&
        typeof locationObject.origin === "string" &&
        locationObject.origin.length > 0 &&
        locationObject.origin !== "null"
    ) {
        return locationObject.origin;
    }
    return undefined;
}

if (typeof document !== "undefined") {
    const startApp = () => {
        const controller = mountApp();
        globalThis.addEventListener("pagehide", () => controller.dispose(), { once: true });
    };
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", startApp, { once: true });
    } else {
        startApp();
    }
}
