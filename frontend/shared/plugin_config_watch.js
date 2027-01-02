// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, transport-agnostic plugin unified settings watch, batch normalization, and scope ACL
 * validation primitives shared by host-side `frontend/plugin-host/sandbox.js` and sandboxed
 * external plugin iframes.
 */

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const GLOBAL_DOMAIN_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_SETTINGS_FREEZE_DEPTH = 8;
const PRIVILEGED_GLOBAL_WRITE_DOMAINS = new Set(["plugins", "vaults"]);
const PUBLIC_READABLE_GLOBAL_DOMAINS = new Set(["editor", "global"]);
const VALID_SETTINGS_BUCKETS = new Set(["device", "vault_local", "vault_shared"]);
const VALID_SETTINGS_READ_VIEWS = new Set(["device", "effective", "vault_local", "vault_shared"]);

/**
 * Deeply clones and freezes a JSON-like plugin settings value with prototype-key filtering.
 * @param {unknown} value Raw settings value or entries record.
 * @param {number} [depth] Current recursion depth.
 * @returns {any}
 */
export function cloneAndFreezePluginSettingsValue(value, depth = 0) {
    if (value === null || typeof value !== "object" || depth > MAX_SETTINGS_FREEZE_DEPTH) {
        return value;
    }
    if (Array.isArray(value)) {
        return Object.freeze(
            value.map((entry) => cloneAndFreezePluginSettingsValue(entry, depth + 1))
        );
    }
    /** @type {Record<string, unknown>} */
    const copy = {};
    for (const [key, entryValue] of Object.entries(value)) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            continue;
        }
        copy[key] = cloneAndFreezePluginSettingsValue(entryValue, depth + 1);
    }
    return Object.freeze(copy);
}

/**
 * Watches a readable plugin or global settings scope for `core:settings:changed` and
 * `core:resync` updates, coalescing bursts via microtask and discarding stale generation,
 * vault-epoch, or post-teardown async responses.
 * @param {{
 *   callback: unknown,
 *   getEntries: (scope: Readonly<SettingsScope>, view: SettingsReadView) => Promise<unknown>,
 *   getVaultEpoch?: (() => number) | null,
 *   isDisposed?: (() => boolean) | null,
 *   lifecycleSignal?: AbortSignal | null,
 *   makeError: (code: string, message: string) => Error,
 *   onError?: ((topic: string, error: unknown) => void) | null,
 *   onShellEvent?: ((topic: string, handler: (envelope?: any) => void) => () => void) | null,
 *   options?: PluginSettingsWatchOptions | null,
 *   plugin: Record<string, any>,
 *   registerCleanup?: ((fn: () => void) => void) | null,
 *   unregisterCleanup?: ((fn: () => void) => void) | null,
 * }} deps Watcher dependencies.
 * @returns {() => void}
 */
export function createPluginSettingsWatcher(deps) {
    const {
        callback,
        getEntries,
        getVaultEpoch = null,
        isDisposed: externalIsDisposed = null,
        lifecycleSignal = null,
        makeError,
        onError = null,
        onShellEvent = null,
        options = null,
        plugin,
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
            // Isolate diagnostic reporter failures from settings watcher stability.
        }
    };
    if (typeof callback !== "function") {
        return () => {};
    }
    const listener = /** @type {PluginSettingsWatchCallback} */ (callback);
    const watchOptions =
        options && typeof options === "object"
            ? /** @type {PluginSettingsWatchOptions} */ (options)
            : {};

    const watchedScope = normalizePluginSettingsWatchScope(watchOptions, plugin, makeError);
    /** @type {SettingsBucket | null} */
    let filterBucket = null;
    if (watchOptions.bucket !== undefined && watchOptions.bucket !== null) {
        if (typeof watchOptions.bucket !== "string" || !VALID_SETTINGS_BUCKETS.has(watchOptions.bucket)) {
            throw makeError(
                "settings_invalid_bucket",
                "Settings watch bucket must be 'device', 'vault_local', or 'vault_shared'."
            );
        }
        filterBucket = watchOptions.bucket;
    }

    /** @type {SettingsReadView} */
    let readView = filterBucket ?? "effective";
    if (watchOptions.view !== undefined && watchOptions.view !== null) {
        if (typeof watchOptions.view !== "string" || !VALID_SETTINGS_READ_VIEWS.has(watchOptions.view)) {
            throw makeError(
                "settings_invalid_view",
                "Settings watch view must be 'effective', 'device', 'vault_local', or 'vault_shared'."
            );
        }
        readView = watchOptions.view;
    }

    /** @type {Set<string> | null} */
    const filterKeys =
        Array.isArray(watchOptions.keys) && watchOptions.keys.length > 0
            ? new Set(
                  watchOptions.keys
                      .filter((entry) => typeof entry === "string" && entry.trim().length > 0)
                      .map((entry) => entry.trim())
              )
            : null;
    const optionSignal =
        watchOptions.signal &&
        typeof watchOptions.signal === "object" &&
        typeof watchOptions.signal.aborted === "boolean"
            ? watchOptions.signal
            : null;

    if (
        lifecycleSignal?.aborted ||
        optionSignal?.aborted ||
        (externalIsDisposed !== null && externalIsDisposed())
    ) {
        return () => {};
    }

    let unsubscribed = false;
    let scheduled = false;
    let generation = 0;
    /** @type {{ bucket: SettingsBucket | null, keys: Set<string>, mixedBuckets: boolean, rawAll: boolean, reason: "immediate" | "resync" | "settings_changed" } | null} */
    let pendingTrigger = null;

    const readVaultEpoch = () => {
        if (getVaultEpoch === null) {
            return null;
        }
        const value = getVaultEpoch();
        return Number.isFinite(value) ? value : null;
    };

    const isDisposed = () =>
        unsubscribed ||
        Boolean(lifecycleSignal?.aborted) ||
        Boolean(optionSignal?.aborted) ||
        (externalIsDisposed !== null && externalIsDisposed());

    /**
     * @param {{ bucket: SettingsBucket | null, keys: Array<string>, reason: "immediate" | "resync" | "settings_changed" }} trigger
     */
    const runFetch = async (trigger) => {
        if (isDisposed()) {
            return;
        }
        const fetchGeneration = ++generation;
        const epochBefore = readVaultEpoch();
        /** @type {unknown} */
        let fetched;
        try {
            fetched = await getEntries(watchedScope, readView);
        } catch (error) {
            if (!isDisposed()) {
                reportError(`settings_watch.fetch_failed:${watchedScope.kind}:${watchedScope.name}`, error);
            }
            return;
        }
        if (isDisposed() || fetchGeneration !== generation) {
            return;
        }
        const epochAfter = readVaultEpoch();
        if (epochBefore !== null && epochAfter !== null && epochAfter !== epochBefore) {
            return;
        }
        const frozenEntries = /** @type {Readonly<Record<string, SettingsValue>>} */ (
            fetched !== null && typeof fetched === "object" && !Array.isArray(fetched)
                ? cloneAndFreezePluginSettingsValue(fetched, 0)
                : Object.freeze({})
        );
        const meta = Object.freeze({
            bucket: trigger.bucket,
            keys: Object.freeze([...trigger.keys]),
            reason: trigger.reason,
            scope: watchedScope,
            vaultEpoch: epochAfter,
        });
        try {
            listener(frozenEntries, meta);
        } catch (error) {
            reportError(`settings_watch.callback_failed:${watchedScope.kind}:${watchedScope.name}`, error);
        }
    };

    const scheduleFetch = (match) => {
        if (isDisposed()) {
            return;
        }
        if (pendingTrigger === null) {
            pendingTrigger = {
                bucket: match.bucket,
                keys: new Set(match.keys),
                mixedBuckets: false,
                rawAll: match.keys.length === 0,
                reason: match.reason,
            };
        } else {
            if (match.reason === "resync") {
                pendingTrigger.reason = "resync";
            }
            if (pendingTrigger.bucket !== match.bucket) {
                pendingTrigger.mixedBuckets = true;
                pendingTrigger.bucket = null;
            }
            if (match.keys.length === 0) {
                pendingTrigger.rawAll = true;
                pendingTrigger.keys.clear();
            } else if (!pendingTrigger.rawAll) {
                for (const key of match.keys) {
                    pendingTrigger.keys.add(key);
                }
            }
        }
        if (scheduled) {
            return;
        }
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            const trigger = pendingTrigger;
            pendingTrigger = null;
            if (trigger === null || isDisposed()) {
                return;
            }
            void runFetch({
                bucket: trigger.mixedBuckets ? null : trigger.bucket,
                keys: trigger.rawAll ? [] : [...trigger.keys],
                reason: trigger.reason,
            });
        });
    };

    const handleEvent = (envelope) => {
        if (isDisposed()) {
            return;
        }
        const currentEpoch = readVaultEpoch();
        if (
            currentEpoch !== null &&
            Number.isFinite(envelope?.vaultEpoch) &&
            envelope.vaultEpoch !== currentEpoch
        ) {
            return;
        }
        const match = matchesPluginWatchedSettingsEvent(
            envelope,
            watchedScope,
            filterBucket,
            filterKeys
        );
        if (match !== null) {
            scheduleFetch(match);
        }
    };

    const handleResync = (envelope) => {
        if (isDisposed()) {
            return;
        }
        const currentEpoch = readVaultEpoch();
        if (
            currentEpoch !== null &&
            Number.isFinite(envelope?.vaultEpoch) &&
            envelope.vaultEpoch !== currentEpoch
        ) {
            return;
        }
        scheduleFetch({ bucket: null, keys: [], reason: "resync" });
    };

    /** @type {Array<() => void>} */
    const cleanups = [];
    if (onShellEvent !== null) {
        const stopSettings = onShellEvent("core:settings:changed", handleEvent);
        if (typeof stopSettings === "function") {
            cleanups.push(stopSettings);
        }
        const stopResync = onShellEvent("core:resync", handleResync);
        if (typeof stopResync === "function") {
            cleanups.push(stopResync);
        }
    }

    const dispose = () => {
        if (unsubscribed) {
            return;
        }
        unsubscribed = true;
        generation += 1;
        pendingTrigger = null;
        unregisterCleanup?.(dispose);
        if (lifecycleSignal !== null && typeof lifecycleSignal.removeEventListener === "function") {
            lifecycleSignal.removeEventListener("abort", dispose);
        }
        if (optionSignal !== null && typeof optionSignal.removeEventListener === "function") {
            optionSignal.removeEventListener("abort", dispose);
        }
        for (const cleanup of [...cleanups]) {
            try {
                cleanup();
            } catch (error) {
                reportError(`settings_watch.unsubscribe_failed:${watchedScope.kind}:${watchedScope.name}`, error);
            }
        }
        cleanups.length = 0;
    };

    registerCleanup?.(dispose);
    if (lifecycleSignal !== null && typeof lifecycleSignal.addEventListener === "function") {
        lifecycleSignal.addEventListener("abort", dispose, { once: true });
    }
    if (optionSignal !== null && typeof optionSignal.addEventListener === "function") {
        optionSignal.addEventListener("abort", dispose, { once: true });
    }

    if (watchOptions.immediate === true) {
        void runFetch({ bucket: null, keys: [], reason: "immediate" });
    }

    return dispose;
}

/**
 * Returns true when `plugin` is permitted to read or watch `scope` under unified Settings ACLs.
 * @param {Record<string, any>} plugin Verified plugin descriptor.
 * @param {Readonly<SettingsScope>} scope Normalized settings scope.
 * @returns {boolean}
 */
export function isPluginReadableSettingsScope(plugin, scope) {
    const pluginId = String(plugin?.id ?? "");
    if (!scope || typeof scope !== "object" || typeof scope.name !== "string") {
        return false;
    }
    if (scope.kind === "plugin") {
        return pluginId.length > 0 && scope.name === pluginId;
    }
    if (scope.kind === "global") {
        if (!GLOBAL_DOMAIN_NAME_PATTERN.test(scope.name)) {
            return false;
        }
        if (PUBLIC_READABLE_GLOBAL_DOMAINS.has(scope.name)) {
            return true;
        }
        if (plugin?.origin !== "core") {
            return false;
        }
        const readableDomains = Array.isArray(plugin?.globalReadDomains)
            ? plugin.globalReadDomains
            : [];
        const writableDomains = Array.isArray(plugin?.globalWriteDomains)
            ? plugin.globalWriteDomains
            : [];
        return readableDomains.includes(scope.name) || writableDomains.includes(scope.name);
    }
    return false;
}

/**
 * Returns true when `plugin` is permitted to mutate `scope` under unified Settings ACLs.
 * @param {Record<string, any>} plugin Verified plugin descriptor.
 * @param {Readonly<SettingsScope>} scope Normalized settings scope.
 * @returns {boolean}
 */
export function isPluginWritableSettingsScope(plugin, scope) {
    const pluginId = String(plugin?.id ?? "");
    if (!scope || typeof scope !== "object" || typeof scope.name !== "string") {
        return false;
    }
    if (scope.kind === "plugin") {
        return pluginId.length > 0 && scope.name === pluginId;
    }
    if (scope.kind === "global") {
        if (
            plugin?.origin !== "core" ||
            !GLOBAL_DOMAIN_NAME_PATTERN.test(scope.name) ||
            PRIVILEGED_GLOBAL_WRITE_DOMAINS.has(scope.name)
        ) {
            return false;
        }
        const writableDomains = Array.isArray(plugin?.globalWriteDomains)
            ? plugin.globalWriteDomains
            : [];
        return writableDomains.includes(scope.name);
    }
    return false;
}

/**
 * Matches an incoming `core:settings:changed` or `core:resync` envelope strictly against
 * `watchedScope` and optional `filterBucket` / `filterKeys`.
 * @param {CoreEventEnvelope | null | undefined} envelope Incoming core event envelope.
 * @param {Readonly<SettingsScope>} watchedScope Normalized watched scope.
 * @param {SettingsBucket | null} [filterBucket] Optional bucket filter.
 * @param {Set<string> | null} [filterKeys] Optional key filter set.
 * @returns {{ bucket: SettingsBucket | null, keys: Array<string>, reason: "resync" | "settings_changed" } | null}
 */
export function matchesPluginWatchedSettingsEvent(
    envelope,
    watchedScope,
    filterBucket = null,
    filterKeys = null
) {
    const event = envelope?.event;
    if (!event || typeof event !== "object") {
        return null;
    }
    if (event.type === "resync_required") {
        return { bucket: null, keys: [], reason: "resync" };
    }
    if (event.type !== "settings_changed") {
        return null;
    }
    const eventScope = event.scope;
    if (
        !eventScope ||
        typeof eventScope !== "object" ||
        (eventScope.kind !== "global" && eventScope.kind !== "plugin") ||
        typeof eventScope.name !== "string"
    ) {
        return null;
    }
    if (eventScope.kind !== watchedScope.kind || eventScope.name.trim() !== watchedScope.name) {
        return null;
    }
    const eventBucket =
        typeof event.bucket === "string" && VALID_SETTINGS_BUCKETS.has(event.bucket)
            ? /** @type {SettingsBucket} */ (event.bucket)
            : null;
    if (filterBucket !== null && eventBucket !== filterBucket) {
        return null;
    }
    const eventKeys = Array.isArray(event.keys)
        ? event.keys.filter((key) => typeof key === "string")
        : [];
    if (filterKeys !== null && filterKeys.size > 0 && eventKeys.length > 0) {
        const matchedKeys = eventKeys.filter((key) => filterKeys.has(key));
        if (matchedKeys.length === 0) {
            return null;
        }
        return { bucket: eventBucket, keys: matchedKeys, reason: "settings_changed" };
    }
    return { bucket: eventBucket, keys: eventKeys, reason: "settings_changed" };
}

/**
 * Normalizes array or plain-object batch mutations into validated `SettingsBatchEntry[]`.
 * @param {unknown} entries Batch array `[{ key, value?, remove? }]` or record `{ [key]: value | null }`.
 * @param {(code: string, message: string) => Error} makeError Typed error builder.
 * @returns {Array<SettingsBatchEntry>}
 */
export function normalizePluginSettingsBatchEntries(entries, makeError) {
    /** @type {Array<SettingsBatchEntry>} */
    const normalized = [];
    if (Array.isArray(entries)) {
        for (const rawEntry of entries) {
            if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
                throw makeError(
                    "settings_invalid_batch",
                    "Settings batch entries must be objects with a non-empty string key."
                );
            }
            const record = /** @type {Record<string, unknown>} */ (rawEntry);
            const key = typeof record.key === "string" ? record.key.trim() : "";
            if (key.length === 0 || FORBIDDEN_OBJECT_KEYS.has(key)) {
                throw makeError(
                    "settings_invalid_batch",
                    "Settings batch entry key must be a non-empty safe string."
                );
            }
            const isRemove =
                record.remove === true || record.value === null || record.value === undefined;
            if (isRemove) {
                normalized.push({ key, remove: true });
            } else {
                normalized.push({ key, value: /** @type {SettingsValue} */ (record.value) });
            }
        }
        return normalized;
    }
    if (entries && typeof entries === "object") {
        for (const [rawKey, rawValue] of Object.entries(entries)) {
            if (FORBIDDEN_OBJECT_KEYS.has(rawKey)) {
                continue;
            }
            const key = rawKey.trim();
            if (key.length === 0) {
                throw makeError(
                    "settings_invalid_batch",
                    "Settings batch entry key must be a non-empty string."
                );
            }
            if (rawValue === null || rawValue === undefined) {
                normalized.push({ key, remove: true });
            } else {
                normalized.push({ key, value: /** @type {SettingsValue} */ (rawValue) });
            }
        }
        return normalized;
    }
    throw makeError(
        "settings_invalid_batch",
        "Settings batch entries must be an array or plain object."
    );
}

/**
 * Validates and normalizes `context.settings.watch` target scope while enforcing `settings:read`
 * and strict zero-cross-plugin isolation.
 * @param {PluginSettingsWatchOptions | null | undefined} options Watch options.
 * @param {Record<string, any>} plugin Verified plugin descriptor.
 * @param {(code: string, message: string) => Error} makeError Typed error builder.
 * @returns {Readonly<SettingsScope>}
 */
export function normalizePluginSettingsWatchScope(options, plugin, makeError) {
    const pluginId = String(plugin?.id ?? "");
    const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    if (pluginId.length > 0 && !permissions.has("settings:read")) {
        throw makeError(
            "permission_denied",
            `Plugin ${pluginId} lacks required permission settings:read.`
        );
    }
    const scope = resolvePluginSettingsScope(pluginId, options, makeError);
    if (!isPluginReadableSettingsScope(plugin, scope)) {
        throw makeError(
            "config_scope_forbidden",
            "Plugins may watch only readable settings scopes."
        );
    }
    return scope;
}

/**
 * Resolves a plugin-context settings scope from `{ global? }` options, defaulting to the caller's
 * own plugin namespace `{ kind: "plugin", name: pluginId }`.
 * @param {string} pluginId Verified caller plugin ID.
 * @param {{ global?: string | null } | null | undefined} options Read, write, or watch options.
 * @param {(code: string, message: string) => Error} makeError Typed error builder.
 * @returns {Readonly<SettingsScope>}
 */
export function resolvePluginSettingsScope(pluginId, options, makeError) {
    const rawGlobal = options?.global;
    if (rawGlobal !== undefined && rawGlobal !== null) {
        if (typeof rawGlobal !== "string" || rawGlobal.trim().length === 0) {
            throw makeError(
                "config_scope_forbidden",
                "Global settings domain name must be a non-empty string."
            );
        }
        return Object.freeze({ kind: "global", name: rawGlobal.trim() });
    }
    if (typeof pluginId !== "string" || pluginId.trim().length === 0) {
        throw makeError(
            "config_scope_forbidden",
            "Plugin settings scope requires a valid plugin identifier."
        );
    }
    return Object.freeze({ kind: "plugin", name: pluginId.trim() });
}
