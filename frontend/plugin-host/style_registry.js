// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared generation-safe reference-counted stylesheet registry for lazily mounted plugin
 * Web Components (`file_handler`, `entity_handler`, and `block_handler` views).
 *
 * Each `acquirePluginStylesheet` handle binds to the exact live entry instance created or
 * incremented at mount time so a stale or purged mount calling `release()` can never decrement
 * a newer generation's live `<link>` element.
 */

/**
 * @typedef {{
 *   count: number,
 *   link: HTMLLinkElement,
 * }} ManagedStylesheetEntry
 */

/**
 * @typedef {{
 *   release: () => void,
 * }} PluginStylesheetHandle
 */

/** @type {WeakMap<Document, { depth: number, pendingZeroKeys: Set<string> }>} */
const DOCUMENT_RETENTION_STATES = new WeakMap();
/** @type {WeakMap<Document, Map<string, ManagedStylesheetEntry>>} */
const DOCUMENT_STYLESHEET_REFS = new WeakMap();
const NOOP_STYLESHEET_HANDLE = Object.freeze({ release() {} });

/**
 * Attaches or increments a reference-counted handler stylesheet `<link>` in `documentObject.head`,
 * skipping attachment when the App Shell plugin loader already owns a stylesheet for the URL.
 * @param {Document | null | undefined} documentObject Target DOM document.
 * @param {string} pluginId Verified owning plugin identifier.
 * @param {string | null | undefined} stylesUrl Resolved stylesheet asset URL.
 * @returns {PluginStylesheetHandle} Generation-bound idempotent release handle.
 */
export function acquirePluginStylesheet(documentObject, pluginId, stylesUrl) {
    if (
        !documentObject?.head ||
        typeof pluginId !== "string" ||
        pluginId.length === 0 ||
        typeof stylesUrl !== "string" ||
        stylesUrl.length === 0
    ) {
        return NOOP_STYLESHEET_HANDLE;
    }
    const key = `${pluginId}\0${stylesUrl}`;
    let refMap = DOCUMENT_STYLESHEET_REFS.get(documentObject);
    let entry = refMap?.get(key) ?? null;
    if (entry !== null) {
        if (entry.link.parentNode !== documentObject.head) {
            documentObject.head.appendChild(entry.link);
        }
        entry.count += 1;
        DOCUMENT_RETENTION_STATES.get(documentObject)?.pendingZeroKeys.delete(key);
    } else {
        if (hasShellManagedPluginStylesheet(documentObject.head, pluginId, stylesUrl)) {
            return NOOP_STYLESHEET_HANDLE;
        }
        if (!refMap) {
            refMap = new Map();
            DOCUMENT_STYLESHEET_REFS.set(documentObject, refMap);
        }
        const link = documentObject.createElement("link");
        link.setAttribute("rel", "stylesheet");
        link.setAttribute("href", stylesUrl);
        link.setAttribute("data-plugin-style", pluginId);
        link.setAttribute("data-handler-managed-style", "true");
        link.setAttribute("data-nom-handler-style", "true");
        documentObject.head.appendChild(link);
        entry = { count: 1, link };
        refMap.set(key, entry);
    }

    const acquiredEntry = entry;
    let released = false;
    return {
        release() {
            if (released) {
                return;
            }
            released = true;
            const currentMap = DOCUMENT_STYLESHEET_REFS.get(documentObject);
            if (!currentMap || currentMap.get(key) !== acquiredEntry) {
                return;
            }
            acquiredEntry.count -= 1;
            if (acquiredEntry.count <= 0) {
                const retention = DOCUMENT_RETENTION_STATES.get(documentObject);
                if (retention && retention.depth > 0) {
                    retention.pendingZeroKeys.add(key);
                    return;
                }
                if (acquiredEntry.link.parentNode) {
                    acquiredEntry.link.parentNode.removeChild(acquiredEntry.link);
                }
                currentMap.delete(key);
            }
        },
    };
}

/**
 * Removes all handler-managed stylesheet links and reference counts for `pluginId` from `documentObject`.
 * @param {Document | null | undefined} documentObject Target DOM document.
 * @param {string} pluginId Verified plugin identifier.
 */
export function purgePluginStylesheets(documentObject, pluginId) {
    if (!documentObject || typeof pluginId !== "string" || pluginId.length === 0) {
        return;
    }
    const refMap = DOCUMENT_STYLESHEET_REFS.get(documentObject);
    if (!refMap) {
        return;
    }
    const retention = DOCUMENT_RETENTION_STATES.get(documentObject);
    const keyPrefix = `${pluginId}\0`;
    for (const [key, entry] of [...refMap.entries()]) {
        if (!key.startsWith(keyPrefix)) {
            continue;
        }
        if (entry.link.parentNode) {
            entry.link.parentNode.removeChild(entry.link);
        }
        refMap.delete(key);
        retention?.pendingZeroKeys.delete(key);
    }
}

/**
 * Retains handler-managed stylesheet `<link>` nodes across a synchronous dispose-and-remount scope
 * so lazy plugin stylesheets (such as `app-table.css`) are never detached and re-fetched when a
 * re-render immediately re-acquires them. Any link still at zero references when `callback` exits
 * is detached synchronously before returning.
 * @template T
 * @param {Document | null | undefined} documentObject Target DOM document.
 * @param {() => T} callback Synchronous re-render callback.
 * @returns {T}
 */
export function withRetainedPluginStylesheets(documentObject, callback) {
    if (!documentObject || typeof callback !== "function") {
        return callback();
    }
    let retention = DOCUMENT_RETENTION_STATES.get(documentObject);
    if (!retention) {
        retention = { depth: 0, pendingZeroKeys: new Set() };
        DOCUMENT_RETENTION_STATES.set(documentObject, retention);
    }
    retention.depth += 1;
    try {
        return callback();
    } finally {
        retention.depth -= 1;
        if (retention.depth === 0 && retention.pendingZeroKeys.size > 0) {
            const refMap = DOCUMENT_STYLESHEET_REFS.get(documentObject);
            for (const key of retention.pendingZeroKeys) {
                const entry = refMap?.get(key) ?? null;
                if (entry !== null && entry.count <= 0) {
                    if (entry.link.parentNode) {
                        entry.link.parentNode.removeChild(entry.link);
                    }
                    refMap?.delete(key);
                }
            }
            retention.pendingZeroKeys.clear();
        }
    }
}

/**
 * Returns true when `head` already contains a shell-managed stylesheet `<link>` owned by `pluginId`.
 * @param {HTMLHeadElement} head Target document head element.
 * @param {string} pluginId Verified plugin identifier.
 * @param {string} stylesUrl Resolved stylesheet asset URL.
 * @returns {boolean}
 */
function hasShellManagedPluginStylesheet(head, pluginId, stylesUrl) {
    const children = head.children ?? head.childNodes;
    if (!children || typeof children.length !== "number") {
        return false;
    }
    for (let index = 0; index < children.length; index += 1) {
        const child = /** @type {Element} */ (children[index]);
        const isHandlerManaged =
            child.getAttribute?.("data-handler-managed-style") === "true" ||
            child.getAttribute?.("data-nom-handler-style") === "true";
        const isMatchingShellStyle =
            child.getAttribute?.("data-plugin-style") === pluginId &&
            !isHandlerManaged &&
            child.getAttribute?.("href") === stylesUrl;
        if (isMatchingShellStyle) {
            return true;
        }
    }
    return false;
}
