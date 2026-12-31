// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Permission- and activation-enforced `systemFs.*` RPC method table builder for sandboxed
 * external UI plugin `<iframe>` instances over `plugin-bridge/1`.
 */

import { TransportError } from "../transport/errors.js";
import { isPluginActive } from "./helpers.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "./sandbox_crypto.js";

const SYSTEM_FS_INTERACTIVE_METHODS = new Set([
    "compressEntries",
    "copyEntries",
    "createDirectory",
    "createFile",
    "createSymlink",
    "deletePermanently",
    "emptyTrash",
    "extractArchive",
    "moveEntries",
    "renameEntry",
    "restoreTrashEntries",
    "setExecutable",
    "setPermissions",
    "trashEntries",
]);
const SYSTEM_FS_LAUNCH_METHODS = new Set([
    "ejectDevice",
    "mountDevice",
    "openTerminal",
    "openWithApp",
    "setDefaultApp",
    "unmountDevice",
]);
/** @type {ReadonlyArray<readonly [string, (api: Record<string, any>, params: Record<string, any>) => unknown]>} */
const SYSTEM_FS_MULTI_ARG_METHODS = Object.freeze([
    ["compressEntries", (api, params) => api.compressEntries(params.paths, params.targetArchivePath, params.options ?? null)],
    ["copyEntries", (api, params) => api.copyEntries(params.sourcePaths, params.targetDir, params.options ?? null)],
    ["createDirectory", (api, params) => api.createDirectory(params.parentPath, params.name)],
    ["createFile", (api, params) => api.createFile(params.parentPath, params.name)],
    ["createSymlink", (api, params) => api.createSymlink(params.parentPath, params.name, params.targetPath, params.options ?? null)],
    ["deletePermanently", (api, params) => api.deletePermanently(params.paths, params.options ?? null)],
    ["extractArchive", (api, params) => api.extractArchive(params.archivePath, params.targetDir, params.options ?? null)],
    ["listDirectory", (api, params) => api.listDirectory(params.path, params.options ?? null)],
    ["listRecents", (api, params) => api.listRecents(params.options ?? null)],
    ["measureDirectorySize", (api, params) => api.measureDirectorySize(params.path, params.options ?? null)],
    ["moveEntries", (api, params) => api.moveEntries(params.sourcePaths, params.targetDir, params.options ?? null)],
    ["openWithApp", (api, params) => api.openWithApp(params.path, params.appId ?? null)],
    ["renameEntry", (api, params) => api.renameEntry(params.path, params.newName)],
    ["searchDirectory", (api, params) => api.searchDirectory(params.rootPath, params.options ?? null)],
    ["setDefaultApp", (api, params) => api.setDefaultApp(params.path, params.appId)],
    ["setExecutable", (api, params) => api.setExecutable(params.path, Boolean(params.executable))],
    ["setPermissions", (api, params) => api.setPermissions(params.path, params.options)],
]);
const SYSTEM_FS_NO_ARG_METHODS = Object.freeze([
    "emptyTrash",
    "getCapabilities",
    "listDevices",
    "listPlaces",
    "listTrash",
    "watchDevices",
]);
/** @type {Map<string, string | ReadonlyArray<string>>} */
const SYSTEM_FS_REQUIRED_PERMISSION_BY_METHOD = new Map(
    /** @type {Array<[string, string | ReadonlyArray<string>]>} */ ([
        ["cancelJob", Object.freeze(["system_fs:read", "system_fs:write", "system_fs:trash"])],
        ["compressEntries", "system_fs:write"],
        ["copyEntries", "system_fs:write"],
        ["createDirectory", "system_fs:write"],
        ["createFile", "system_fs:write"],
        ["createSymlink", "system_fs:write"],
        ["deletePermanently", "system_fs:write"],
        ["ejectDevice", "system_devices:manage"],
        ["emptyTrash", "system_fs:trash"],
        ["extractArchive", "system_fs:write"],
        ["getDiskSpace", "system_fs:read"],
        ["listDevices", "system_devices:read"],
        ["listDirectory", "system_fs:read"],
        ["listOpenWithApps", "os:launch"],
        ["listPlaces", "system_fs:read"],
        ["listRecents", "system_fs:read"],
        ["listTrash", "system_fs:trash"],
        ["measureDirectorySize", "system_fs:read"],
        ["mountDevice", "system_devices:manage"],
        ["moveEntries", "system_fs:write"],
        ["openTerminal", "os:launch"],
        ["openWithApp", "os:launch"],
        ["renameEntry", "system_fs:write"],
        ["restoreTrashEntries", "system_fs:trash"],
        ["searchDirectory", "system_fs:read"],
        ["setDefaultApp", "os:launch"],
        ["setExecutable", "system_fs:write"],
        ["setPermissions", "system_fs:write"],
        ["statPath", "system_fs:read"],
        ["trashEntries", "system_fs:trash"],
        ["unmountDevice", "system_devices:manage"],
        ["unwatchDevices", "system_devices:read"],
        ["unwatchDirectory", "system_fs:read"],
        ["watchDevices", "system_devices:read"],
        ["watchDirectory", "system_fs:read"],
    ])
);
/** @type {ReadonlyArray<readonly [string, string]>} */
const SYSTEM_FS_SINGLE_KEY_METHODS = Object.freeze([
    ["cancelJob", "jobId"],
    ["ejectDevice", "deviceId"],
    ["getDiskSpace", "path"],
    ["listOpenWithApps", "path"],
    ["mountDevice", "deviceId"],
    ["openTerminal", "directoryPath"],
    ["restoreTrashEntries", "ids"],
    ["statPath", "path"],
    ["trashEntries", "paths"],
    ["unmountDevice", "deviceId"],
    ["unwatchDevices", "watchId"],
    ["unwatchDirectory", "watchId"],
    ["watchDirectory", "path"],
]);

/**
 * Registers all capability-scoped `systemFs.*` RPC handlers on `table`, enforcing live host
 * permissions, interactive focus for all mutating write/trash methods, and focus plus user
 * activation for OS launch and removable-device mount/unmount/eject actions on non-Core plugins.
 * @param {Map<string, (params: Record<string, any>) => unknown>} table Target RPC method map.
 * @param {Readonly<SystemFsHostApi> | null | undefined} scopedSystemFs Capability-scoped desktop systemFs API.
 * @param {string} pluginId Verified calling plugin identifier.
 * @param {{
 *   getPluginDescriptor?: (() => PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> } | null | undefined) | null,
 *   isCore: boolean,
 *   isInteractiveAuthorized: () => boolean,
 *   requireExternalLaunchActivation: (methodLabel: string) => void,
 * }} guards Host provenance, live permission resolver, interactive focus, and launch activation checks.
 */
export function attachSystemFsRpcMethods(table, scopedSystemFs, pluginId, guards) {
    const apiRecord = /** @type {Record<string, any> | null} */ (scopedSystemFs ?? null);
    const registerMethod = (localName, invoke) => {
        const rpcMethod = `systemFs.${localName}`;
        const requiredPermission = SYSTEM_FS_REQUIRED_PERMISSION_BY_METHOD.get(localName) ?? null;
        table.set(rpcMethod, (params) => {
            if (!apiRecord || typeof apiRecord[localName] !== "function") {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${pluginId} is not authorized for ${rpcMethod}.`,
                    PLUGIN_BRIDGE_PROTOCOL
                );
            }
            if (typeof guards.getPluginDescriptor === "function") {
                const livePlugin = guards.getPluginDescriptor();
                if (!livePlugin || !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin))) {
                    throw new TransportError(
                        "plugin_disabled",
                        `Plugin ${pluginId} is not active and cannot call ${rpcMethod}.`,
                        PLUGIN_BRIDGE_PROTOCOL
                    );
                }
                if (
                    requiredPermission !== null &&
                    !isLivePluginAuthorizedForMethod(livePlugin, requiredPermission)
                ) {
                    throw new TransportError(
                        "permission_denied",
                        `Plugin ${pluginId} is no longer authorized for ${rpcMethod}.`,
                        PLUGIN_BRIDGE_PROTOCOL
                    );
                }
            }
            if (!guards.isCore) {
                if (SYSTEM_FS_LAUNCH_METHODS.has(localName)) {
                    guards.requireExternalLaunchActivation(rpcMethod);
                } else if (SYSTEM_FS_INTERACTIVE_METHODS.has(localName)) {
                    if (!guards.isInteractiveAuthorized()) {
                        throw new TransportError(
                            "permission_denied",
                            `Plugin ${pluginId} requires active focus to invoke ${rpcMethod}.`,
                            PLUGIN_BRIDGE_PROTOCOL
                        );
                    }
                }
            }
            return invoke(apiRecord, params);
        });
    };

    for (const localName of SYSTEM_FS_NO_ARG_METHODS) {
        registerMethod(localName, (api) => api[localName]());
    }
    for (const [localName, paramKey] of SYSTEM_FS_SINGLE_KEY_METHODS) {
        registerMethod(localName, (api, params) => api[localName](params[paramKey]));
    }
    for (const [localName, invoke] of SYSTEM_FS_MULTI_ARG_METHODS) {
        registerMethod(localName, invoke);
    }
}

/**
 * Checks whether the live plugin descriptor still declares and holds approval for `requiredPermission`.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, origin?: string, permissions?: Array<string> } | null | undefined} livePlugin Live descriptor snapshot.
 * @param {string | ReadonlyArray<string>} requiredPermission Single or any-of host permission requirement.
 * @returns {boolean}
 */
function isLivePluginAuthorizedForMethod(livePlugin, requiredPermission) {
    if (!livePlugin || !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin))) {
        return false;
    }
    const declared = Array.isArray(livePlugin.permissions) ? livePlugin.permissions : [];
    const approved = Array.isArray(livePlugin.approvedHostPermissions)
        ? livePlugin.approvedHostPermissions
        : [];
    const isCore = livePlugin.origin === "core";
    const hasOne = (permission) =>
        declared.includes(permission) && (isCore || approved.includes(permission));
    if (typeof requiredPermission === "string") {
        return hasOne(requiredPermission);
    }
    for (const permission of requiredPermission) {
        if (hasOne(permission)) {
            return true;
        }
    }
    return false;
}
