// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared runtime registry tracking lazily imported handler plugin modules (`file_handler`,
 * `entity_handler`, `block_handler`) and active mounted instances so disabling, reloading,
 * closing a vault, or background memory trimming synchronously aborts active mounts and invokes
 * `disposePluginRuntime()` and `trimPluginMemory()`.
 */

import { evictPluginAssetCaches, trimPluginAssetCaches } from "./iframe_assets.js";
import { trimAllPluginMediaUrlPools } from "./sandbox.js";

/**
 * @typedef {{
 *   disposePluginRuntime?: () => void,
 *   trimPluginMemory?: () => void,
 * }} LazyPluginRuntimeModule
 */

/**
 * @typedef {{
 *   hostPermissionsKey: string | null,
 *   mounts: Set<() => void>,
 *   origin: string,
 *   packageSha256: string | null,
 * }} ActivePluginMountEntry
 */

/**
 * @typedef {{
 *   hostPermissionsKey: string | null,
 *   modules: Set<LazyPluginRuntimeModule>,
 *   origin: string,
 *   packageSha256: string | null,
 * }} LazyPluginRuntimeEntry
 */

/** @type {Map<string, ActivePluginMountEntry>} */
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
 * Disposes every tracked lazy runtime and active mount belonging to a non-Core (`origin !== "core"`) plugin.
 * @returns {Array<string>} Disposed plugin IDs.
 */
export function disposeExternalLazyPluginRuntimes() {
    /** @type {Array<string>} */
    const disposedIds = [];
    const trackedIds = new Set([...LAZY_PLUGIN_RUNTIMES.keys(), ...ACTIVE_PLUGIN_MOUNTS.keys()]);
    for (const pluginId of trackedIds) {
        const runtimeEntry = LAZY_PLUGIN_RUNTIMES.get(pluginId) ?? null;
        const mountEntry = ACTIVE_PLUGIN_MOUNTS.get(pluginId) ?? null;
        const origin = runtimeEntry?.origin ?? mountEntry?.origin ?? "external";
        if (origin !== "core" && disposeLazyPluginRuntime(pluginId)) {
            disposedIds.push(pluginId);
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
    evictPluginAssetCaches(pluginId);
    const mountEntry = ACTIVE_PLUGIN_MOUNTS.get(pluginId);
    const hadActiveMounts = Boolean(mountEntry && mountEntry.mounts.size > 0);
    if (mountEntry) {
        ACTIVE_PLUGIN_MOUNTS.delete(pluginId);
        for (const disposeMount of [...mountEntry.mounts]) {
            invokeSafeCallback(disposeMount);
        }
        mountEntry.mounts.clear();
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
 * Disposes tracked lazy runtimes and active mounts whose plugin is no longer active, whose
 * verified package SHA-256 digest changed after reload, or whose approved host permissions changed.
 * @param {Map<string, string | null>} activePackageShaById Map of active plugin IDs to package SHA-256 digests.
 * @param {Map<string, string> | null} [hostPermKeysById] Optional map of active plugin IDs to serialized approved host permission keys.
 * @returns {Array<string>} Disposed plugin IDs.
 */
export function disposeStaleLazyPluginRuntimes(activePackageShaById, hostPermKeysById = null) {
    /** @type {Array<string>} */
    const disposedIds = [];
    const trackedIds = new Set([...LAZY_PLUGIN_RUNTIMES.keys(), ...ACTIVE_PLUGIN_MOUNTS.keys()]);
    for (const pluginId of trackedIds) {
        const runtimeEntry = LAZY_PLUGIN_RUNTIMES.get(pluginId) ?? null;
        const mountEntry = ACTIVE_PLUGIN_MOUNTS.get(pluginId) ?? null;
        const isActive = activePackageShaById.has(pluginId);
        const nextPackageSha = activePackageShaById.get(pluginId) ?? null;
        const packageChanged =
            isActive &&
            ((runtimeEntry !== null && runtimeEntry.packageSha256 !== nextPackageSha) ||
                (mountEntry !== null && mountEntry.packageSha256 !== nextPackageSha));

        const hasNextPermKey =
            hostPermKeysById instanceof Map && hostPermKeysById.has(pluginId);
        const nextPermKey = hasNextPermKey ? (hostPermKeysById.get(pluginId) ?? null) : null;
        const permissionsChanged =
            isActive &&
            hasNextPermKey &&
            ((runtimeEntry !== null &&
                typeof runtimeEntry.hostPermissionsKey === "string" &&
                runtimeEntry.hostPermissionsKey !== nextPermKey) ||
                (mountEntry !== null &&
                    typeof mountEntry.hostPermissionsKey === "string" &&
                    mountEntry.hostPermissionsKey !== nextPermKey));

        if (!isActive || packageChanged || permissionsChanged) {
            if (disposeLazyPluginRuntime(pluginId)) {
                disposedIds.push(pluginId);
            }
        }
    }
    return disposedIds;
}

/**
 * Safely invokes `disposePluginRuntime()` on an untracked module loaded during an aborted or stale
 * mount, skipping disposal when `loadedModule` is tracked in any live runtime entry or when
 * `pluginId` still has active mounts.
 * @param {unknown} loadedModule Dynamically imported plugin module.
 * @param {string | null} [pluginId] Optional owning plugin identifier.
 */
export function disposeUnregisteredLazyModule(loadedModule, pluginId = null) {
    if (!hasLazyRuntimeHooks(loadedModule)) {
        return;
    }
    const moduleObject = /** @type {LazyPluginRuntimeModule} */ (loadedModule);
    for (const entry of LAZY_PLUGIN_RUNTIMES.values()) {
        if (entry.modules.has(moduleObject)) {
            return;
        }
    }
    if (typeof pluginId === "string" && pluginId.length > 0) {
        const mountEntry = ACTIVE_PLUGIN_MOUNTS.get(pluginId);
        if (mountEntry && mountEntry.mounts.size > 0) {
            return;
        }
    }
    invokeModuleHook(moduleObject, "disposePluginRuntime");
}

/**
 * Returns a snapshot array of currently tracked lazy plugin identifiers.
 * @returns {Array<string>}
 */
export function getTrackedLazyPluginIds() {
    return [...LAZY_PLUGIN_RUNTIMES.keys()];
}

/**
 * Registers a lazily imported plugin UI module when it exposes `disposePluginRuntime()` or
 * `trimPluginMemory()` teardown hooks.
 * @param {{ approvedHostPermissions?: Array<string>, id: string, origin?: string, packageSha256?: string | null } | null | undefined} plugin Verified plugin metadata.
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
    const hostPermissionsKey = serializePluginHostPermissionsKey(plugin);
    const existing = LAZY_PLUGIN_RUNTIMES.get(pluginId);
    if (existing) {
        existing.modules.add(moduleObject);
        existing.origin = origin;
        existing.packageSha256 = packageSha256;
        existing.hostPermissionsKey = hostPermissionsKey;
        return;
    }
    LAZY_PLUGIN_RUNTIMES.set(pluginId, {
        hostPermissionsKey,
        modules: new Set([moduleObject]),
        origin,
        packageSha256,
    });
}

/**
 * Registers an active mounted plugin view disposer under `pluginId` so disabling, reloading, or
 * closing a vault synchronously aborts signals and detaches elements before `disposePluginRuntime()` runs.
 * @param {string} pluginId Verified plugin identifier.
 * @param {() => void} disposeMount Idempotent mount disposal callback.
 * @param {string} [origin] Verified plugin provenance (`"core"` or `"external"`).
 * @param {{ hostPermissionsKey?: string | null, packageSha256?: string | null } | null} [metadata] Optional package digest and host-permission fingerprint.
 * @returns {() => void} Unregister function invoked when the mount disposes normally.
 */
export function registerLazyPluginMount(
    pluginId,
    disposeMount,
    origin = "external",
    metadata = null
) {
    if (typeof pluginId !== "string" || pluginId.length === 0 || typeof disposeMount !== "function") {
        return () => {};
    }
    const normalizedOrigin = origin === "core" ? "core" : "external";
    const hasMetadata = metadata !== null && typeof metadata === "object";
    const nextPackageSha = hasMetadata ? (metadata.packageSha256 ?? null) : null;
    const nextHostPermKey =
        hasMetadata && typeof metadata.hostPermissionsKey === "string"
            ? metadata.hostPermissionsKey
            : null;

    let mountEntry = ACTIVE_PLUGIN_MOUNTS.get(pluginId);
    if (!mountEntry) {
        mountEntry = {
            hostPermissionsKey: nextHostPermKey,
            mounts: new Set(),
            origin: normalizedOrigin,
            packageSha256: nextPackageSha,
        };
        ACTIVE_PLUGIN_MOUNTS.set(pluginId, mountEntry);
    } else {
        mountEntry.origin = normalizedOrigin;
        if (hasMetadata) {
            mountEntry.packageSha256 = nextPackageSha;
            mountEntry.hostPermissionsKey = nextHostPermKey;
        }
    }
    mountEntry.mounts.add(disposeMount);
    return () => {
        const current = ACTIVE_PLUGIN_MOUNTS.get(pluginId);
        if (!current) {
            return;
        }
        current.mounts.delete(disposeMount);
        if (current.mounts.size === 0) {
            ACTIVE_PLUGIN_MOUNTS.delete(pluginId);
        }
    };
}

/**
 * Computes a deterministic key representing a plugin's currently approved host permissions.
 * @param {{ approvedHostPermissions?: ReadonlyArray<string> } | null | undefined} plugin Plugin descriptor DTO.
 * @returns {string}
 */
export function serializePluginHostPermissionsKey(plugin) {
    const list = Array.isArray(plugin?.approvedHostPermissions)
        ? [...plugin.approvedHostPermissions].sort()
        : [];
    return list.join(",");
}

/**
 * Invokes `trimPluginMemory()` on every tracked lazy plugin module to reclaim idle caches and realms.
 */
export function trimLazyPluginRuntimes() {
    trimPluginAssetCaches();
    trimAllPluginMediaUrlPools();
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
