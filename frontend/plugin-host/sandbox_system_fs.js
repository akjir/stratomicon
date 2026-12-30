// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Capability-gated desktop `context.systemFs` API builder enforced strictly by both
 * manifest declarations and hash-pinned user host-permission approvals.
 */

import { TransportError } from "../transport/errors.js";

const BROWSER_SYSTEM_FS_CAPABILITIES = Object.freeze({
    canChmod: false,
    canCompress: false,
    canCreateSymlink: false,
    canDiskSpace: false,
    canEject: false,
    canExtract: false,
    canMountDevice: false,
    canOpenTerminal: false,
    canOpenWith: false,
    canRead: false,
    canReadDevices: false,
    canRecents: false,
    canSetDefaultApp: false,
    canTrash: false,
    canUnmount: false,
    canWatch: false,
    canWatchDevices: false,
    canWrite: false,
    pathSeparator: "/",
    platform: "browser",
});

/**
 * Declarative permission-to-method bindings for desktop `context.systemFs`.
 * @type {ReadonlyArray<readonly [string | ReadonlyArray<string>, string, string, (pluginId: string, ...args: Array<any>) => Array<any>]>}
 */
const SYSTEM_FS_METHOD_BINDINGS = Object.freeze([
    ["system_fs:read", "listPlaces", "pluginSystemFsListPlaces", (pluginId) => [pluginId]],
    [
        "system_fs:read",
        "getDiskSpace",
        "pluginSystemFsGetDiskSpace",
        (pluginId, path) => [pluginId, path],
    ],
    [
        "system_fs:read",
        "listDirectory",
        "pluginSystemFsListDirectory",
        (pluginId, path, options = null) => [pluginId, path, options],
    ],
    [
        "system_fs:read",
        "statPath",
        "pluginSystemFsStatPath",
        (pluginId, path) => [pluginId, path],
    ],
    [
        "system_fs:read",
        "measureDirectorySize",
        "pluginSystemFsMeasureDirectorySize",
        (pluginId, path, options = null) => [pluginId, path, options],
    ],
    [
        "system_fs:read",
        "searchDirectory",
        "pluginSystemFsSearchDirectory",
        (pluginId, rootPath, options = null) => [pluginId, rootPath, options],
    ],
    [
        "system_fs:read",
        "listRecents",
        "pluginSystemFsListRecents",
        (pluginId, options = null) => [pluginId, options],
    ],
    [
        "system_fs:read",
        "watchDirectory",
        "pluginSystemFsWatchDirectory",
        (pluginId, path) => [pluginId, path],
    ],
    [
        "system_fs:read",
        "unwatchDirectory",
        "pluginSystemFsUnwatchDirectory",
        (pluginId, watchId) => [pluginId, watchId],
    ],
    [
        Object.freeze(["system_fs:read", "system_fs:write", "system_fs:trash"]),
        "cancelJob",
        "pluginSystemFsCancelJob",
        (pluginId, jobId) => [pluginId, jobId],
    ],
    [
        "system_fs:write",
        "createDirectory",
        "pluginSystemFsCreateDirectory",
        (pluginId, parentPath, name) => [pluginId, parentPath, name],
    ],
    [
        "system_fs:write",
        "createFile",
        "pluginSystemFsCreateFile",
        (pluginId, parentPath, name) => [pluginId, parentPath, name],
    ],
    [
        "system_fs:write",
        "createSymlink",
        "pluginSystemFsCreateSymlink",
        (pluginId, parentPath, name, targetPath, options = null) => [
            pluginId,
            parentPath,
            name,
            targetPath,
            options,
        ],
    ],
    [
        "system_fs:write",
        "renameEntry",
        "pluginSystemFsRenameEntry",
        (pluginId, path, newName) => [pluginId, path, newName],
    ],
    [
        "system_fs:write",
        "moveEntries",
        "pluginSystemFsMoveEntries",
        (pluginId, sourcePaths, targetDir, options = null) => [
            pluginId,
            sourcePaths,
            targetDir,
            options,
        ],
    ],
    [
        "system_fs:write",
        "copyEntries",
        "pluginSystemFsCopyEntries",
        (pluginId, sourcePaths, targetDir, options = null) => [
            pluginId,
            sourcePaths,
            targetDir,
            options,
        ],
    ],
    [
        "system_fs:write",
        "deletePermanently",
        "pluginSystemFsDeletePermanently",
        (pluginId, paths, options = null) => [pluginId, paths, options],
    ],
    [
        "system_fs:write",
        "compressEntries",
        "pluginSystemFsCompressEntries",
        (pluginId, paths, targetArchivePath, options = null) => [
            pluginId,
            paths,
            targetArchivePath,
            options,
        ],
    ],
    [
        "system_fs:write",
        "extractArchive",
        "pluginSystemFsExtractArchive",
        (pluginId, archivePath, targetDir, options = null) => [
            pluginId,
            archivePath,
            targetDir,
            options,
        ],
    ],
    [
        "system_fs:write",
        "setExecutable",
        "pluginSystemFsSetExecutable",
        (pluginId, path, executable) => [pluginId, path, executable],
    ],
    [
        "system_fs:write",
        "setPermissions",
        "pluginSystemFsSetPermissions",
        (pluginId, path, options) => [pluginId, path, options],
    ],
    [
        "system_fs:trash",
        "trashEntries",
        "pluginSystemFsTrashEntries",
        (pluginId, paths) => [pluginId, paths],
    ],
    ["system_fs:trash", "listTrash", "pluginSystemFsListTrash", (pluginId) => [pluginId]],
    [
        "system_fs:trash",
        "restoreTrashEntries",
        "pluginSystemFsRestoreTrashEntries",
        (pluginId, ids) => [pluginId, ids],
    ],
    ["system_fs:trash", "emptyTrash", "pluginSystemFsEmptyTrash", (pluginId) => [pluginId]],
    [
        "os:launch",
        "listOpenWithApps",
        "pluginSystemFsListOpenWithApps",
        (pluginId, path) => [pluginId, path],
    ],
    [
        "os:launch",
        "openWithApp",
        "pluginSystemFsOpenWithApp",
        (pluginId, path, appId = null) => [pluginId, path, appId],
    ],
    [
        "os:launch",
        "setDefaultApp",
        "pluginSystemFsSetDefaultApp",
        (pluginId, path, appId) => [pluginId, path, appId],
    ],
    [
        "os:launch",
        "openTerminal",
        "pluginSystemFsOpenTerminal",
        (pluginId, directoryPath) => [pluginId, directoryPath],
    ],
    ["system_devices:read", "listDevices", "pluginSystemFsListDevices", (pluginId) => [pluginId]],
    ["system_devices:read", "watchDevices", "pluginSystemFsWatchDevices", (pluginId) => [pluginId]],
    [
        "system_devices:read",
        "unwatchDevices",
        "pluginSystemFsUnwatchDevices",
        (pluginId, watchId) => [pluginId, watchId],
    ],
    [
        "system_devices:manage",
        "mountDevice",
        "pluginSystemFsMountDevice",
        (pluginId, deviceId) => [pluginId, deviceId],
    ],
    [
        "system_devices:manage",
        "unmountDevice",
        "pluginSystemFsUnmountDevice",
        (pluginId, deviceId) => [pluginId, deviceId],
    ],
    [
        "system_devices:manage",
        "ejectDevice",
        "pluginSystemFsEjectDevice",
        (pluginId, deviceId) => [pluginId, deviceId],
    ],
]);

/**
 * Builds the frozen desktop `context.systemFs` API gated strictly by BOTH manifest declarations
 * and hash-pinned per-plugin user approvals (`approvedHostPermissions`).
 *
 * Methods whose permission is unapproved (or unavailable on HTTP/mobile) are intentionally omitted
 * so plugins feature-detect `typeof context.systemFs?.listDirectory === "function"` and degrade
 * cleanly to Vault v1 mode without throwing during activation.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @param {(() => PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, origin?: string, permissions?: Array<string> } | null | undefined) | null} [getLivePluginDescriptor] Optional live descriptor resolver enforcing immediate post-revocation denial.
 * @returns {Readonly<SystemFsHostApi>}
 */
export function createScopedPluginSystemFsApi(rawTransport, plugin, getLivePluginDescriptor = null) {
    const pluginId = String(plugin?.id ?? "");
    const declared = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    const approved = new Set(
        Array.isArray(plugin?.approvedHostPermissions) ? plugin.approvedHostPermissions : []
    );
    const rawRecord = /** @type {Record<string, any>} */ (rawTransport);
    const transportKind = typeof rawRecord?.kind === "string" ? rawRecord.kind : "plugin";

    const isLivePermissionAuthorized = (requiredPermission) => {
        if (typeof getLivePluginDescriptor !== "function") {
            return true;
        }
        const livePlugin = getLivePluginDescriptor();
        if (!livePlugin) {
            return false;
        }
        const liveDeclared = new Set(
            Array.isArray(livePlugin.permissions) ? livePlugin.permissions : []
        );
        const liveApproved = new Set(
            Array.isArray(livePlugin.approvedHostPermissions)
                ? livePlugin.approvedHostPermissions
                : []
        );
        return hasApprovedSystemFsPermission(requiredPermission, liveDeclared, liveApproved);
    };

    /** @type {Record<string, any>} */
    const api = {
        getCapabilities() {
            if (typeof rawRecord?.pluginSystemFsGetCapabilities === "function") {
                return rawRecord.pluginSystemFsGetCapabilities(pluginId);
            }
            return Promise.resolve({ ...BROWSER_SYSTEM_FS_CAPABILITIES });
        },
    };

    for (const [requiredPermission, publicName, transportMethod, buildArgs] of SYSTEM_FS_METHOD_BINDINGS) {
        const isApproved = hasApprovedSystemFsPermission(requiredPermission, declared, approved);
        if (isApproved && typeof rawRecord?.[transportMethod] === "function") {
            api[publicName] = (...args) => {
                if (!isLivePermissionAuthorized(requiredPermission)) {
                    return Promise.reject(
                        new TransportError(
                            "permission_denied",
                            `Plugin ${pluginId} is no longer authorized for systemFs.${publicName}.`,
                            transportKind
                        )
                    );
                }
                return rawRecord[transportMethod](...buildArgs(pluginId, ...args));
            };
        }
    }

    return Object.freeze(/** @type {SystemFsHostApi} */ (api));
}

/**
 * Returns true when at least one required permission is both declared in the manifest and
 * present in hash-pinned user host-permission approvals (always populated by Rust for Core plugins).
 * @param {string | ReadonlyArray<string>} requiredPermission Single permission or any-of permission list.
 * @param {Set<string>} declared Manifest-declared permissions.
 * @param {Set<string>} approved Hash-pinned approved host permissions.
 * @returns {boolean}
 */
function hasApprovedSystemFsPermission(requiredPermission, declared, approved) {
    if (typeof requiredPermission === "string") {
        return declared.has(requiredPermission) && approved.has(requiredPermission);
    }
    for (const permission of requiredPermission) {
        if (declared.has(permission) && approved.has(permission)) {
            return true;
        }
    }
    return false;
}
