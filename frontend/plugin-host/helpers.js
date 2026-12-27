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

const PACKAGE_VERSION_HEX_PATTERN = /^[0-9a-f]{12,64}$/;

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
