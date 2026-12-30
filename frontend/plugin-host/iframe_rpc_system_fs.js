// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Permission- and activation-enforced `systemFs.*` RPC method table builder for sandboxed
 * external UI plugin `<iframe>` instances over `plugin-bridge/1`.
 */

import { TransportError } from "../transport/errors.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "./sandbox_crypto.js";

const SYSTEM_FS_INTERACTIVE_METHODS = new Set([
    "deletePermanently",
    "emptyTrash",
    "setExecutable",
]);
const SYSTEM_FS_LAUNCH_METHODS = new Set(["openTerminal", "openWithApp"]);
/** @type {ReadonlyArray<readonly [string, (api: Record<string, any>, params: Record<string, any>) => unknown]>} */
const SYSTEM_FS_MULTI_ARG_METHODS = Object.freeze([
    ["compressEntries", (api, params) => api.compressEntries(params.paths, params.targetArchivePath, params.options ?? null)],
    ["copyEntries", (api, params) => api.copyEntries(params.sourcePaths, params.targetDir, params.options ?? null)],
    ["createDirectory", (api, params) => api.createDirectory(params.parentPath, params.name)],
    ["createFile", (api, params) => api.createFile(params.parentPath, params.name)],
    ["deletePermanently", (api, params) => api.deletePermanently(params.paths, params.options ?? null)],
    ["listDirectory", (api, params) => api.listDirectory(params.path, params.options ?? null)],
    ["listRecents", (api, params) => api.listRecents(params.options ?? null)],
    ["moveEntries", (api, params) => api.moveEntries(params.sourcePaths, params.targetDir, params.options ?? null)],
    ["openWithApp", (api, params) => api.openWithApp(params.path, params.appId ?? null)],
    ["renameEntry", (api, params) => api.renameEntry(params.path, params.newName)],
    ["searchDirectory", (api, params) => api.searchDirectory(params.rootPath, params.options ?? null)],
    ["setExecutable", (api, params) => api.setExecutable(params.path, Boolean(params.executable))],
]);
const SYSTEM_FS_NO_ARG_METHODS = Object.freeze([
    "emptyTrash",
    "getCapabilities",
    "listPlaces",
    "listTrash",
]);
/** @type {ReadonlyArray<readonly [string, string]>} */
const SYSTEM_FS_SINGLE_KEY_METHODS = Object.freeze([
    ["cancelJob", "jobId"],
    ["listOpenWithApps", "path"],
    ["openTerminal", "directoryPath"],
    ["restoreTrashEntries", "ids"],
    ["statPath", "path"],
    ["trashEntries", "paths"],
    ["unwatchDirectory", "watchId"],
    ["watchDirectory", "path"],
]);

/**
 * Registers all capability-scoped `systemFs.*` RPC handlers on `table`, enforcing interactive
 * focus for destructive mutations and user activation for OS launch methods on non-Core plugins.
 * @param {Map<string, (params: Record<string, any>) => unknown>} table Target RPC method map.
 * @param {Readonly<SystemFsHostApi> | null | undefined} scopedSystemFs Capability-scoped desktop systemFs API.
 * @param {string} pluginId Verified calling plugin identifier.
 * @param {{
 *   isCore: boolean,
 *   isInteractiveAuthorized: () => boolean,
 *   requireExternalLaunchActivation: (methodLabel: string) => void,
 * }} guards Host provenance, interactive focus, and external launch activation checks.
 */
export function attachSystemFsRpcMethods(table, scopedSystemFs, pluginId, guards) {
    const apiRecord = /** @type {Record<string, any> | null} */ (scopedSystemFs ?? null);
    const registerMethod = (localName, invoke) => {
        const rpcMethod = `systemFs.${localName}`;
        table.set(rpcMethod, (params) => {
            if (!apiRecord || typeof apiRecord[localName] !== "function") {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${pluginId} is not authorized for ${rpcMethod}.`,
                    PLUGIN_BRIDGE_PROTOCOL
                );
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
