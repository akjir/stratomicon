// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, transport-agnostic plugin configuration watch and scope validation primitives shared by
 * host-side `frontend/plugin-host/sandbox.js` and sandboxed external plugin iframes.
 */

const BUILTIN_CORE_CONFIG_MODULES = new Set([
    "app",
    "core",
    "editor",
    "file-handling",
    "global",
    "history",
    "link-handling",
    "logging",
    "plugins",
    "server",
    "sync",
    "thumbnails",
]);
const CONFIG_MODULE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const CONFIG_SECTION_SUFFIX_PATTERN = /^[a-z][a-z0-9-]{0,29}$/;
const MAX_CONFIG_FREEZE_DEPTH = 8;
const PUBLIC_EXTERNAL_CONFIG_MODULES = new Set(["editor", "global"]);

/**
 * Deeply clones and freezes a JSON-like plugin configuration value with prototype-key filtering.
 * @param {unknown} value Raw configuration option or section object.
 * @param {number} [depth] Current recursion depth.
 * @returns {any}
 */
export function cloneAndFreezePluginConfigValue(value, depth = 0) {
    if (value === null || typeof value !== "object" || depth > MAX_CONFIG_FREEZE_DEPTH) {
        return value;
    }
    if (Array.isArray(value)) {
        return Object.freeze(
            value.map((entry) => cloneAndFreezePluginConfigValue(entry, depth + 1))
        );
    }
    /** @type {Record<string, unknown>} */
    const copy = {};
    for (const [key, entryValue] of Object.entries(value)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
            continue;
        }
        copy[key] = cloneAndFreezePluginConfigValue(entryValue, depth + 1);
    }
    return Object.freeze(copy);
}

/**
 * Watches a readable plugin or module configuration scope for `core:config:changed` and
 * `core:resync` updates, coalescing bursts via microtask and discarding stale generation,
 * vault-epoch, or post-teardown async responses.
 * @param {{
 *   callbackOrOptions?: unknown,
 *   getConfig: (scope: Readonly<ConfigScope>) => Promise<unknown>,
 *   getVaultEpoch?: (() => number) | null,
 *   isDisposed?: (() => boolean) | null,
 *   lifecycleSignal?: AbortSignal | null,
 *   makeError: (code: string, message: string) => Error,
 *   maybeOptions?: unknown,
 *   onShellEvent?: ((topic: string, handler: (envelope?: any) => void) => () => void) | null,
 *   plugin: Record<string, any>,
 *   registerCleanup?: ((fn: () => void) => void) | null,
 *   scopeOrCallback: unknown,
 *   unregisterCleanup?: ((fn: () => void) => void) | null,
 * }} deps Watcher dependencies.
 * @returns {() => void}
 */
export function createPluginConfigWatcher(deps) {
    const {
        callbackOrOptions,
        getConfig,
        getVaultEpoch = null,
        isDisposed: externalIsDisposed = null,
        lifecycleSignal = null,
        makeError,
        maybeOptions,
        onShellEvent = null,
        plugin,
        registerCleanup = null,
        scopeOrCallback,
        unregisterCleanup = null,
    } = deps;
    const pluginId = String(plugin?.id ?? "");

    /** @type {unknown} */
    let rawScope = null;
    /** @type {Function | null} */
    let callback = null;
    /** @type {PluginConfigWatchOptions | undefined} */
    let watchOptions = undefined;
    if (typeof scopeOrCallback === "function") {
        callback = scopeOrCallback;
        watchOptions =
            callbackOrOptions && typeof callbackOrOptions === "object"
                ? /** @type {PluginConfigWatchOptions} */ (callbackOrOptions)
                : undefined;
    } else {
        rawScope = scopeOrCallback;
        callback = typeof callbackOrOptions === "function" ? callbackOrOptions : null;
        watchOptions =
            maybeOptions && typeof maybeOptions === "object"
                ? /** @type {PluginConfigWatchOptions} */ (maybeOptions)
                : undefined;
    }
    if (callback === null) {
        return () => {};
    }
    const listener = /** @type {PluginConfigWatchCallback} */ (callback);

    const watchedScope = normalizePluginConfigWatchScope(
        rawScope,
        plugin,
        watchOptions?.tier,
        makeError
    );
    if (lifecycleSignal?.aborted || (externalIsDisposed !== null && externalIsDisposed())) {
        return () => {};
    }

    let unsubscribed = false;
    let scheduled = false;
    let generation = 0;
    /** @type {{ keys: Set<string>, rawAll: boolean, reason: "config_changed" | "immediate" | "resync" } | null} */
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
        (externalIsDisposed !== null && externalIsDisposed());

    /**
     * @param {{ keys: Array<string>, reason: "config_changed" | "immediate" | "resync" }} trigger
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
            fetched = await getConfig(watchedScope);
        } catch {
            return;
        }
        if (isDisposed() || fetchGeneration !== generation) {
            return;
        }
        const epochAfter = readVaultEpoch();
        if (epochBefore !== null && epochAfter !== null && epochAfter !== epochBefore) {
            return;
        }
        const frozenSection = /** @type {Readonly<Record<string, ConfigValue>>} */ (
            fetched !== null && typeof fetched === "object" && !Array.isArray(fetched)
                ? cloneAndFreezePluginConfigValue(fetched, 0)
                : Object.freeze({})
        );
        const meta = Object.freeze({
            keys: Object.freeze([...trigger.keys]),
            reason: trigger.reason,
            scope: watchedScope,
            vaultEpoch: epochAfter,
        });
        try {
            listener(frozenSection, meta);
        } catch {
            // Isolate watcher callback errors from sibling config listeners.
        }
    };

    const scheduleFetch = (match) => {
        if (isDisposed()) {
            return;
        }
        if (pendingTrigger === null) {
            pendingTrigger = {
                keys: new Set(match.keys),
                rawAll: match.keys.length === 0,
                reason: match.reason,
            };
        } else {
            if (match.reason === "resync") {
                pendingTrigger.reason = "resync";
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
        const match = matchesPluginWatchedConfigEvent(envelope, watchedScope, pluginId);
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
        scheduleFetch({ keys: [], reason: "resync" });
    };

    /** @type {Array<() => void>} */
    const cleanups = [];
    if (onShellEvent !== null) {
        const stopConfig = onShellEvent("core:config:changed", handleEvent);
        if (typeof stopConfig === "function") {
            cleanups.push(stopConfig);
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
        for (const cleanup of [...cleanups]) {
            try {
                cleanup();
            } catch {
                // Isolate unsubscribe errors during config watch cleanup.
            }
        }
        cleanups.length = 0;
    };

    registerCleanup?.(dispose);
    if (lifecycleSignal !== null && typeof lifecycleSignal.addEventListener === "function") {
        lifecycleSignal.addEventListener("abort", dispose, { once: true });
    }

    if (watchOptions?.immediate === true) {
        void runFetch({ keys: [], reason: "immediate" });
    }

    return dispose;
}

/**
 * Returns true when `plugin` is permitted to read or watch `scope` under `STRAT-CONFIG-010`.
 * @param {Record<string, any>} plugin Verified plugin descriptor.
 * @param {{ kind: "module" | "plugin", name: string }} scope Normalized configuration scope.
 * @returns {boolean}
 */
export function isPluginReadableConfigScope(plugin, scope) {
    const pluginId = String(plugin?.id ?? "");
    if (scope.kind === "plugin") {
        if (pluginId.length === 0) {
            return false;
        }
        if (scope.name === pluginId) {
            return true;
        }
        if (scope.name.startsWith(`${pluginId}::`)) {
            return CONFIG_SECTION_SUFFIX_PATTERN.test(scope.name.slice(pluginId.length + 2));
        }
        return false;
    }
    if (scope.kind === "module") {
        if (!CONFIG_MODULE_NAME_PATTERN.test(scope.name)) {
            return false;
        }
        return plugin?.origin === "core" || PUBLIC_EXTERNAL_CONFIG_MODULES.has(scope.name);
    }
    return false;
}

/**
 * Matches an incoming `core:config:changed` or `core:resync` envelope against `watchedScope`.
 * @param {CoreEventEnvelope | null | undefined} envelope Incoming core event envelope.
 * @param {Readonly<ConfigScope>} watchedScope Normalized watched scope.
 * @param {string} pluginId Owning plugin identifier.
 * @returns {{ keys: Array<string>, reason: "config_changed" | "resync" } | null}
 */
export function matchesPluginWatchedConfigEvent(envelope, watchedScope, pluginId) {
    const event = envelope?.event;
    if (!event || typeof event !== "object") {
        return null;
    }
    if (event.type === "resync_required") {
        return { keys: [], reason: "resync" };
    }
    if (event.type !== "config_changed") {
        return null;
    }
    if (Array.isArray(event.keys) && event.keys.length === 0) {
        return { keys: [], reason: "config_changed" };
    }
    const eventScope = event.scope;
    if (!eventScope || typeof eventScope !== "object" || typeof eventScope.name !== "string") {
        return null;
    }
    const eventKind = eventScope.kind === "section" ? "module" : eventScope.kind;
    const eventName = eventScope.name.trim();
    const isExactMatch = eventKind === watchedScope.kind && eventName === watchedScope.name;
    const isPrimarySectionAlias =
        pluginId.length > 0 &&
        watchedScope.kind === "plugin" &&
        eventKind === "plugin" &&
        ((watchedScope.name === `${pluginId}::config` && eventName === pluginId) ||
            (watchedScope.name === pluginId && eventName === `${pluginId}::config`));
    if (!isExactMatch && !isPrimarySectionAlias) {
        return null;
    }
    const keys = Array.isArray(event.keys)
        ? event.keys.filter((key) => typeof key === "string")
        : [];
    return { keys, reason: "config_changed" };
}

/**
 * Validates and normalizes `context.config.watch` target scopes while enforcing `config:read`
 * and `STRAT-CONFIG-010` least-privilege scope isolation.
 * @param {unknown} rawScope Candidate scope string, scope object, or null/undefined default.
 * @param {Record<string, any>} plugin Verified plugin descriptor.
 * @param {unknown} optionTier Optional tier specified on watch options.
 * @param {(code: string, message: string) => Error} makeError Typed error builder.
 * @returns {Readonly<ConfigScope>}
 */
export function normalizePluginConfigWatchScope(rawScope, plugin, optionTier, makeError) {
    const pluginId = String(plugin?.id ?? "");
    const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    if (pluginId.length > 0 && !permissions.has("config:read")) {
        throw makeError(
            "permission_denied",
            `Plugin ${pluginId} lacks required permission config:read.`
        );
    }

    const isCore = plugin?.origin === "core";
    const coreConfigModules = new Set(
        isCore && Array.isArray(plugin?.configModules) ? plugin.configModules : []
    );
    const declaredConfigSections = new Set(
        Array.isArray(plugin?.configSections)
            ? plugin.configSections
                  .map((entry) => (typeof entry?.section === "string" ? entry.section.trim() : ""))
                  .filter((name) => name.length > 0)
            : []
    );

    const rawTier =
        rawScope &&
        typeof rawScope === "object" &&
        !Array.isArray(rawScope) &&
        /** @type {Record<string, unknown>} */ (rawScope).tier !== undefined &&
        /** @type {Record<string, unknown>} */ (rawScope).tier !== null
            ? /** @type {Record<string, unknown>} */ (rawScope).tier
            : optionTier;

    /** @type {"device" | "vault_local" | undefined} */
    let normalizedTier = undefined;
    if (rawTier !== undefined && rawTier !== null) {
        if (rawTier !== "device" && rawTier !== "vault_local") {
            throw makeError(
                "config_scope_forbidden",
                "Config watch tier must be 'device' or 'vault_local'."
            );
        }
        normalizedTier = rawTier;
    }

    /** @type {"module" | "plugin"} */
    let kind;
    /** @type {string} */
    let name;
    if (rawScope === null || rawScope === undefined) {
        kind = "plugin";
        name = pluginId;
    } else if (typeof rawScope === "string") {
        const trimmed = rawScope.trim();
        if (trimmed.length === 0) {
            throw makeError("config_scope_forbidden", "Config watch scope name must be non-empty.");
        }
        if (
            PUBLIC_EXTERNAL_CONFIG_MODULES.has(trimmed) ||
            (isCore &&
                (coreConfigModules.has(trimmed) ||
                    (BUILTIN_CORE_CONFIG_MODULES.has(trimmed) &&
                        !declaredConfigSections.has(trimmed))))
        ) {
            kind = "module";
            name = trimmed;
        } else if (trimmed === pluginId) {
            kind = "plugin";
            name = pluginId;
        } else if (trimmed.includes("::")) {
            kind = "plugin";
            name = trimmed;
        } else if (CONFIG_SECTION_SUFFIX_PATTERN.test(trimmed) && pluginId.length > 0) {
            kind = "plugin";
            name = `${pluginId}::${trimmed}`;
        } else {
            throw makeError(
                "config_scope_forbidden",
                "Plugins may watch only readable configuration scopes."
            );
        }
    } else if (typeof rawScope === "object" && !Array.isArray(rawScope)) {
        const scopeRecord = /** @type {Record<string, unknown>} */ (rawScope);
        const normalizedKind = scopeRecord.kind === "section" ? "module" : scopeRecord.kind;
        const normalizedName =
            typeof scopeRecord.name === "string" ? scopeRecord.name.trim() : "";
        if (
            (normalizedKind !== "plugin" && normalizedKind !== "module") ||
            normalizedName.length === 0
        ) {
            throw makeError(
                "config_scope_forbidden",
                "Config watch scope must declare valid kind and non-empty name."
            );
        }
        kind = normalizedKind;
        name = normalizedName;
    } else {
        throw makeError(
            "config_scope_forbidden",
            "Config watch scope must be a string, scope object, or omitted."
        );
    }

    if (!isPluginReadableConfigScope(plugin, { kind, name })) {
        throw makeError(
            "config_scope_forbidden",
            "Plugins may watch only readable configuration scopes."
        );
    }

    return normalizedTier !== undefined
        ? Object.freeze({ kind, name, tier: normalizedTier })
        : Object.freeze({ kind, name });
}
