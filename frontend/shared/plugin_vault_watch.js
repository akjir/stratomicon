// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, transport-agnostic coalesced vault-change watcher (`context.shell.watchVault`) shared
 * between host-side `frontend/shell/plugin_api.js` and sandboxed external plugin iframes.
 */

const DEFAULT_DEBOUNCE_MS = 120;
const DELTA_TOPICS = Object.freeze([
    "core:file:changed",
    "core:file:moved",
    "core:folder:renamed",
    "core:folder:deleted",
]);
const FULL_REFRESH_TOPICS = Object.freeze([
    "core:index:rebuilt",
    "core:sync:completed",
    "core:resync",
]);
const MAX_DEBOUNCE_MS = 10_000;
const MAX_PENDING_EVENTS = 256;
const MAX_PENDING_PATHS = 512;

/**
 * Subscribes to vault file, folder, index, sync, and open/close lifecycle events, debouncing
 * bursts into typed frozen batches while filtering by optional extensions/paths and guarding
 * against stale `vaultEpoch` and post-disposal callbacks.
 * @param {{
 *   getVaultEpoch?: (() => number) | null,
 *   isDisposed?: (() => boolean) | null,
 *   lifecycleSignal?: AbortSignal | null,
 *   maybeCallback?: unknown,
 *   onError?: ((topic: string, error: unknown) => void) | null,
 *   onShellEvent: ((topic: string, handler: (envelope?: any) => void) => () => void) | null,
 *   optionsOrCallback: unknown,
 *   registerCleanup?: ((fn: () => void) => void) | null,
 *   unregisterCleanup?: ((fn: () => void) => void) | null,
 * }} deps Watcher dependencies.
 * @returns {() => void}
 */
export function createPluginVaultWatcher(deps) {
    const {
        getVaultEpoch = null,
        isDisposed: externalIsDisposed = null,
        lifecycleSignal = null,
        maybeCallback,
        onError = null,
        onShellEvent,
        optionsOrCallback,
        registerCleanup = null,
        unregisterCleanup = null,
    } = deps;
    const reportError = (topic, error) => {
        if (typeof onError !== "function") {
            return;
        }
        try {
            onError(topic, error);
        } catch {
            // Isolate diagnostic reporter failures from vault watcher stability.
        }
    };

    /** @type {PluginVaultWatchOptions} */
    let watchOptions = {};
    /** @type {PluginVaultWatchCallback | null} */
    let callback = null;
    if (typeof optionsOrCallback === "function") {
        callback = /** @type {PluginVaultWatchCallback} */ (optionsOrCallback);
    } else {
        if (optionsOrCallback && typeof optionsOrCallback === "object") {
            watchOptions = /** @type {PluginVaultWatchOptions} */ (optionsOrCallback);
        }
        if (typeof maybeCallback === "function") {
            callback = /** @type {PluginVaultWatchCallback} */ (maybeCallback);
        }
    }
    if (callback === null || typeof onShellEvent !== "function") {
        return () => {};
    }
    const listener = callback;

    const callerSignal = watchOptions.signal ?? null;
    const isDisposed = () =>
        unsubscribed ||
        Boolean(lifecycleSignal?.aborted) ||
        Boolean(callerSignal?.aborted) ||
        (externalIsDisposed !== null && externalIsDisposed());

    let unsubscribed = false;
    if (isDisposed()) {
        return () => {};
    }

    const debounceMs =
        typeof watchOptions.debounceMs === "number" && Number.isFinite(watchOptions.debounceMs)
            ? Math.min(MAX_DEBOUNCE_MS, Math.max(0, Math.floor(watchOptions.debounceMs)))
            : DEFAULT_DEBOUNCE_MS;
    const normalizedExtensions = normalizeExtensionFilter(watchOptions.extensions);
    const normalizedPaths = normalizePathPrefixFilter(watchOptions.paths);

    /** @type {ReturnType<typeof setTimeout> | null} */
    let debounceTimer = null;
    let pendingFullRefresh = false;
    let pendingBustCache = false;
    /** @type {Set<string>} */
    const pendingChangedPaths = new Set();
    /** @type {Array<CoreEventEnvelope>} */
    const pendingEvents = [];

    const readVaultEpoch = () => {
        if (getVaultEpoch === null) {
            return 0;
        }
        const value = getVaultEpoch();
        return Number.isFinite(value) ? value : 0;
    };

    const clearPendingBatch = () => {
        if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
        pendingFullRefresh = false;
        pendingBustCache = false;
        pendingChangedPaths.clear();
        pendingEvents.length = 0;
    };

    const emitBatch = (kind, bustCache, changedPaths, events, vaultEpoch) => {
        if (isDisposed()) {
            return;
        }
        const batch = Object.freeze({
            bustCache,
            changedPaths: Object.freeze([...changedPaths]),
            events: Object.freeze([...events]),
            kind,
            vaultEpoch,
        });
        try {
            listener(batch);
        } catch (error) {
            reportError("vault_watch.callback_failed", error);
        }
    };

    const flushPending = () => {
        debounceTimer = null;
        if (isDisposed()) {
            clearPendingBatch();
            return;
        }
        if (!pendingFullRefresh && pendingChangedPaths.size === 0 && pendingEvents.length === 0) {
            return;
        }
        const kind = pendingFullRefresh ? "full" : "delta";
        const bustCache = pendingBustCache;
        const paths = [...pendingChangedPaths];
        const events = [...pendingEvents];
        clearPendingBatch();
        emitBatch(kind, bustCache, paths, events, readVaultEpoch());
    };

    const scheduleFlush = () => {
        if (isDisposed()) {
            return;
        }
        if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
        }
        debounceTimer = setTimeout(flushPending, debounceMs);
        const timerHandle = /** @type {{ unref?: () => void } | null} */ (
            /** @type {unknown} */ (debounceTimer)
        );
        if (typeof timerHandle?.unref === "function") {
            timerHandle.unref();
        }
    };

    const isStaleEnvelope = (envelope) => {
        if (getVaultEpoch === null || !Number.isFinite(envelope?.vaultEpoch)) {
            return false;
        }
        return envelope.vaultEpoch !== readVaultEpoch();
    };

    const handleDeltaEvent = (envelope) => {
        if (isDisposed() || isStaleEnvelope(envelope)) {
            return;
        }
        const paths = extractEnvelopePaths(envelope);
        const hasFilter = normalizedExtensions !== null || normalizedPaths !== null;
        if (hasFilter && paths.length > 0) {
            const matched = paths.filter((candidatePath) =>
                matchesFilters(candidatePath, normalizedExtensions, normalizedPaths, envelope)
            );
            if (matched.length === 0) {
                return;
            }
            for (const item of matched) {
                if (pendingChangedPaths.size >= MAX_PENDING_PATHS) {
                    pendingFullRefresh = true;
                    break;
                }
                pendingChangedPaths.add(item);
            }
        } else {
            for (const item of paths) {
                if (pendingChangedPaths.size >= MAX_PENDING_PATHS) {
                    pendingFullRefresh = true;
                    break;
                }
                pendingChangedPaths.add(item);
            }
        }
        if (envelope && typeof envelope === "object") {
            if (pendingEvents.length < MAX_PENDING_EVENTS) {
                pendingEvents.push(envelope);
            } else {
                pendingFullRefresh = true;
            }
        }
        scheduleFlush();
    };

    const handleFullRefreshEvent = (envelope) => {
        if (isDisposed() || isStaleEnvelope(envelope)) {
            return;
        }
        pendingFullRefresh = true;
        pendingBustCache = true;
        if (
            envelope &&
            typeof envelope === "object" &&
            pendingEvents.length < MAX_PENDING_EVENTS
        ) {
            pendingEvents.push(envelope);
        }
        scheduleFlush();
    };

    const handleVaultOpened = (envelope) => {
        if (isDisposed()) {
            return;
        }
        clearPendingBatch();
        const epoch = Number.isFinite(envelope?.vaultEpoch)
            ? envelope.vaultEpoch
            : readVaultEpoch();
        emitBatch(
            "vault_opened",
            true,
            [],
            envelope && typeof envelope === "object" ? [envelope] : [],
            epoch
        );
    };

    const handleVaultClosed = (envelope) => {
        if (isDisposed()) {
            return;
        }
        clearPendingBatch();
        const epoch = Number.isFinite(envelope?.vaultEpoch)
            ? envelope.vaultEpoch
            : readVaultEpoch();
        emitBatch(
            "vault_closed",
            false,
            [],
            envelope && typeof envelope === "object" ? [envelope] : [],
            epoch
        );
    };

    /** @type {Array<() => void>} */
    const unsubscribers = [];
    for (const topic of DELTA_TOPICS) {
        const unsub = onShellEvent(topic, handleDeltaEvent);
        if (typeof unsub === "function") {
            unsubscribers.push(unsub);
        }
    }
    for (const topic of FULL_REFRESH_TOPICS) {
        const unsub = onShellEvent(topic, handleFullRefreshEvent);
        if (typeof unsub === "function") {
            unsubscribers.push(unsub);
        }
    }
    const unsubOpened = onShellEvent("core:vault:opened", handleVaultOpened);
    if (typeof unsubOpened === "function") {
        unsubscribers.push(unsubOpened);
    }
    const unsubClosed = onShellEvent("core:vault:closed", handleVaultClosed);
    if (typeof unsubClosed === "function") {
        unsubscribers.push(unsubClosed);
    }

    const dispose = () => {
        if (unsubscribed) {
            return;
        }
        unsubscribed = true;
        clearPendingBatch();
        unregisterCleanup?.(dispose);
        if (lifecycleSignal && typeof lifecycleSignal.removeEventListener === "function") {
            lifecycleSignal.removeEventListener("abort", dispose);
        }
        if (callerSignal && typeof callerSignal.removeEventListener === "function") {
            callerSignal.removeEventListener("abort", dispose);
        }
        for (const unsub of [...unsubscribers]) {
            try {
                unsub();
            } catch (error) {
                reportError("vault_watch.unsubscribe_failed", error);
            }
        }
        unsubscribers.length = 0;
    };

    registerCleanup?.(dispose);
    if (lifecycleSignal && typeof lifecycleSignal.addEventListener === "function") {
        lifecycleSignal.addEventListener("abort", dispose, { once: true });
    }
    if (callerSignal && typeof callerSignal.addEventListener === "function") {
        callerSignal.addEventListener("abort", dispose, { once: true });
    }

    return dispose;
}

/**
 * Extracts normalized vault-relative paths referenced by a file or folder `CoreEventEnvelope`.
 * @param {any} envelope Incoming event envelope.
 * @returns {Array<string>}
 */
function extractEnvelopePaths(envelope) {
    const event = envelope?.event ?? envelope;
    if (!event || typeof event !== "object") {
        return [];
    }
    /** @type {Array<string>} */
    const out = [];
    for (const key of ["relativePath", "oldRelativePath", "newRelativePath", "folderPath", "path"]) {
        const value = event[key];
        if (typeof value === "string" && value.trim().length > 0) {
            out.push(value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""));
        }
    }
    return out;
}

/**
 * Evaluates whether a path matches optional extension or folder-prefix filters.
 * Folder events match if the folder could contain filtered extensions or intersects a path prefix.
 * @param {string} candidatePath Normalized vault-relative path.
 * @param {Set<string> | null} extensions Lowercase dot-prefixed extension allowlist.
 * @param {Array<string> | null} prefixes Normalized folder/path prefix allowlist.
 * @param {any} envelope Event envelope for folder-event detection.
 * @returns {boolean}
 */
function matchesFilters(candidatePath, extensions, prefixes, envelope) {
    if (prefixes !== null) {
        const prefixMatched = prefixes.some(
            (prefix) =>
                candidatePath === prefix ||
                candidatePath.startsWith(`${prefix}/`) ||
                prefix.startsWith(`${candidatePath}/`)
        );
        if (!prefixMatched) {
            return false;
        }
    }
    if (extensions === null) {
        return true;
    }
    const eventType = String(envelope?.event?.type ?? "");
    if (eventType === "folder_renamed" || eventType === "folder_deleted") {
        return true;
    }
    const lower = candidatePath.toLowerCase();
    const dotIndex = lower.lastIndexOf(".");
    if (dotIndex < 0) {
        return false;
    }
    return extensions.has(lower.slice(dotIndex));
}

/**
 * Normalizes optional extension filters to lowercase dot-prefixed strings.
 * @param {ReadonlyArray<string> | null | undefined} rawExtensions Candidate extensions.
 * @returns {Set<string> | null}
 */
function normalizeExtensionFilter(rawExtensions) {
    if (!Array.isArray(rawExtensions) || rawExtensions.length === 0) {
        return null;
    }
    /** @type {Set<string>} */
    const normalized = new Set();
    for (const raw of rawExtensions) {
        if (typeof raw !== "string") {
            continue;
        }
        const trimmed = raw.trim().toLowerCase();
        if (trimmed.length === 0) {
            continue;
        }
        normalized.add(trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
    }
    return normalized.size > 0 ? normalized : null;
}

/**
 * Normalizes optional path-prefix filters by stripping leading and trailing slashes.
 * @param {ReadonlyArray<string> | null | undefined} rawPaths Candidate prefixes.
 * @returns {Array<string> | null}
 */
function normalizePathPrefixFilter(rawPaths) {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
        return null;
    }
    /** @type {Set<string>} */
    const seen = new Set();
    for (const raw of rawPaths) {
        if (typeof raw !== "string") {
            continue;
        }
        const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (cleaned.length > 0) {
            seen.add(cleaned);
        }
    }
    return seen.size > 0 ? [...seen] : null;
}
