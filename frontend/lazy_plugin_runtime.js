// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared runtime registry tracking lazily imported handler plugin modules (`file_handler`,
 * `entity_handler`, `block_handler`) and active mounted instances so disabling, reloading,
 * closing a vault, or background memory trimming synchronously aborts active mounts and invokes
 * `disposePluginRuntime()` and `trimPluginMemory()`.
 */

/**
 * @typedef {{
 *   disposePluginRuntime?: () => void,
 *   trimPluginMemory?: () => void,
 * }} LazyPluginRuntimeModule
 */

/**
 * @typedef {{
 *   modules: Set<LazyPluginRuntimeModule>,
 *   origin: string,
 *   packageSha256: string | null,
 * }} LazyPluginRuntimeEntry
 */

/** @type {Map<string, Set<() => void>>} */
const ACTIVE_PLUGIN_MOUNTS = new Map();
/** @type {Map<string, LazyPluginRuntimeEntry>} */
const LAZY_PLUGIN_RUNTIMES = new Map();

/**
 * Disposes all tracked lazy plugin runtimes and active mounts and clears both registries.
 */
export function disposeAllLazyPluginRuntimes() {
    const allIds = new Set([...LAZY_PLUGIN_RUNTIMES.keys(), ...ACTIVE_PLUGIN_MOUNTS.keys()]);
    for (const pluginId of allIds) {
        disposeLazyPluginRuntime(pluginId);
    }
    LAZY_PLUGIN_RUNTIMES.clear();
    ACTIVE_PLUGIN_MOUNTS.clear();
}

/**
 * Disposes every tracked lazy runtime belonging to a non-Core (`origin !== "core"`) plugin.
 * @returns {Array<string>} Disposed plugin IDs.
 */
export function disposeExternalLazyPluginRuntimes() {
    /** @type {Array<string>} */
    const disposedIds = [];
    for (const [pluginId, entry] of [...LAZY_PLUGIN_RUNTIMES.entries()]) {
        if (entry.origin !== "core") {
            if (disposeLazyPluginRuntime(pluginId)) {
                disposedIds.push(pluginId);
            }
        }
    }
    return disposedIds;
}

/**
 * Synchronously disposes every active mounted view belonging to `pluginId` (aborting per-mount
 * signals and running `disconnectedCallback()`), then invokes `disposePluginRuntime()` on every
 * tracked lazy module belonging to `pluginId` and removes `pluginId` from the registry.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {boolean} True when a tracked runtime entry or active mount was disposed.
 */
export function disposeLazyPluginRuntime(pluginId) {
    if (typeof pluginId !== "string" || pluginId.length === 0) {
        return false;
    }
    const activeMounts = ACTIVE_PLUGIN_MOUNTS.get(pluginId);
    const hadActiveMounts = Boolean(activeMounts && activeMounts.size > 0);
    if (activeMounts) {
        ACTIVE_PLUGIN_MOUNTS.delete(pluginId);
        for (const disposeMount of [...activeMounts]) {
            invokeSafeCallback(disposeMount);
        }
        activeMounts.clear();
    }

    const entry = LAZY_PLUGIN_RUNTIMES.get(pluginId);
    if (!entry) {
        return hadActiveMounts;
    }
    LAZY_PLUGIN_RUNTIMES.delete(pluginId);
    for (const moduleObject of entry.modules) {
        invokeModuleHook(moduleObject, "disposePluginRuntime");
    }
    entry.modules.clear();
    return true;
}

/**
 * Disposes tracked lazy runtimes whose plugin is no longer active or whose verified package
 * SHA-256 digest changed after reload.
 * @param {Map<string, string | null>} activePackageShaById Map of active plugin IDs to package SHA-256 digests.
 * @returns {Array<string>} Disposed plugin IDs.
 */
export function disposeStaleLazyPluginRuntimes(activePackageShaById) {
    /** @type {Array<string>} */
    const disposedIds = [];
    const trackedIds = new Set([...LAZY_PLUGIN_RUNTIMES.keys(), ...ACTIVE_PLUGIN_MOUNTS.keys()]);
    for (const pluginId of trackedIds) {
        const entry = LAZY_PLUGIN_RUNTIMES.get(pluginId) ?? null;
        const isActive = activePackageShaById.has(pluginId);
        const nextPackageSha = activePackageShaById.get(pluginId) ?? null;
        const packageChanged =
            isActive && entry !== null && entry.packageSha256 !== nextPackageSha;
        if (!isActive || packageChanged) {
            if (disposeLazyPluginRuntime(pluginId)) {
                disposedIds.push(pluginId);
            }
        }
    }
    return disposedIds;
}

/**
 * Safely invokes `disposePluginRuntime()` on an untracked module loaded during an aborted or stale mount.
 * @param {unknown} loadedModule Dynamically imported plugin module.
 */
export function disposeUnregisteredLazyModule(loadedModule) {
    if (hasLazyRuntimeHooks(loadedModule)) {
        invokeModuleHook(/** @type {LazyPluginRuntimeModule} */ (loadedModule), "disposePluginRuntime");
    }
}

/**
 * Returns a snapshot array of currently tracked lazy plugin identifiers.
 * @returns {Array<string>}
 */
export function getTrackedLazyPluginIds() {
    return [...LAZY_PLUGIN_RUNTIMES.keys()];
}

/**
 * Registers an active mounted plugin view disposer under `pluginId` so disabling or reloading the
 * plugin synchronously aborts signals and detaches elements before `disposePluginRuntime()` runs.
 * @param {string} pluginId Verified plugin identifier.
 * @param {() => void} disposeMount Idempotent mount disposal callback.
 * @returns {() => void} Unregister function invoked when the mount disposes normally.
 */
export function registerLazyPluginMount(pluginId, disposeMount) {
    if (typeof pluginId !== "string" || pluginId.length === 0 || typeof disposeMount !== "function") {
        return () => {};
    }
    let mountSet = ACTIVE_PLUGIN_MOUNTS.get(pluginId);
    if (!mountSet) {
        mountSet = new Set();
        ACTIVE_PLUGIN_MOUNTS.set(pluginId, mountSet);
    }
    mountSet.add(disposeMount);
    return () => {
        const current = ACTIVE_PLUGIN_MOUNTS.get(pluginId);
        if (!current) {
            return;
        }
        current.delete(disposeMount);
        if (current.size === 0) {
            ACTIVE_PLUGIN_MOUNTS.delete(pluginId);
        }
    };
}

/**
 * Registers a lazily imported plugin UI module when it exposes `disposePluginRuntime()` or
 * `trimPluginMemory()` teardown hooks.
 * @param {{ id: string, origin?: string, packageSha256?: string | null } | null | undefined} plugin Verified plugin metadata.
 * @param {unknown} loadedModule Dynamically imported ES module namespace.
 */
export function registerLazyPluginModule(plugin, loadedModule) {
    const pluginId = typeof plugin?.id === "string" ? plugin.id : "";
    if (pluginId.length === 0 || !hasLazyRuntimeHooks(loadedModule)) {
        return;
    }
    const moduleObject = /** @type {LazyPluginRuntimeModule} */ (loadedModule);
    const origin = plugin?.origin ?? "external";
    const packageSha256 = plugin?.packageSha256 ?? null;
    const existing = LAZY_PLUGIN_RUNTIMES.get(pluginId);
    if (existing) {
        existing.modules.add(moduleObject);
        existing.origin = origin;
        existing.packageSha256 = packageSha256;
        return;
    }
    LAZY_PLUGIN_RUNTIMES.set(pluginId, {
        modules: new Set([moduleObject]),
        origin,
        packageSha256,
    });
}

/**
 * Invokes `trimPluginMemory()` on every tracked lazy plugin module to reclaim idle caches and realms.
 */
export function trimLazyPluginRuntimes() {
    for (const entry of [...LAZY_PLUGIN_RUNTIMES.values()]) {
        for (const moduleObject of [...entry.modules]) {
            invokeModuleHook(moduleObject, "trimPluginMemory");
        }
    }
}

/**
 * Returns true when `loadedModule` exposes at least one lazy runtime lifecycle hook.
 * @param {unknown} loadedModule Candidate ES module namespace.
 * @returns {boolean}
 */
function hasLazyRuntimeHooks(loadedModule) {
    if (typeof loadedModule !== "object" || loadedModule === null) {
        return false;
    }
    const record = /** @type {Record<string, unknown>} */ (loadedModule);
    return (
        typeof record.disposePluginRuntime === "function" ||
        typeof record.trimPluginMemory === "function"
    );
}

/**
 * Invokes one optional plugin module lifecycle hook while isolating thrown exceptions.
 * @param {LazyPluginRuntimeModule} moduleObject Registered plugin module namespace.
 * @param {"disposePluginRuntime" | "trimPluginMemory"} hookName Hook export name.
 */
function invokeModuleHook(moduleObject, hookName) {
    const hook = moduleObject?.[hookName];
    if (typeof hook !== "function") {
        return;
    }
    invokeSafeCallback(hook);
}

/**
 * Runs a teardown callback while isolating thrown errors so remaining disposers still execute.
 * @param {() => void} callback Cleanup callback.
 */
function invokeSafeCallback(callback) {
    try {
        callback();
    } catch {
        // Isolate teardown errors so remaining plugin runtimes and mounts still release resources.
    }
}
