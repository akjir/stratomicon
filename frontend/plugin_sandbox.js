// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Capability-scoped transport, configuration, file, and event guards enforced per UI plugin
 * and file-handler Web Component according to manifest permissions and verified origin.
 */

import { TransportError } from "./transport_normalizers.js";

const CORE_OWNED_CONFIG_MODULES = new Map([
    ["app-base", "editor"],
    ["app-log", "logging"],
]);

const RESERVED_SHELL_EVENT_TOPICS = new Set([
    "config:changed",
    "file-handlers:changed",
    "index:rebuilt",
    "panel-view:changed",
    "panel:toggled",
    "plugins:changed",
    "session-state:changed",
    "shell:external-file-drop",
    "theme:changed",
    "vault:opened",
    "viewport:changed",
    "viewport:focus-changed",
    "viewport:split-changed",
    "viewport:split-ratio-changed",
]);

/**
 * Builds the frozen plugin-scoped configuration API backed by a permission-enforced transport.
 * @param {ScopedPluginTransport} scopedTransport Plugin-scoped transport proxy.
 * @param {PluginDescriptor | { id: string, origin?: string, permissions?: Array<string> }} plugin Plugin descriptor.
 * @returns {Readonly<PluginConfigApi>}
 */
export function createScopedPluginConfigApi(scopedTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
    return Object.freeze({
        get: (scope, key = null) => scopedTransport.pluginGetConfig(pluginId, scope, key),
        removeOption: (key, scope = null) =>
            scopedTransport.pluginRemoveConfigOption(pluginId, key, scope),
        setOption: (key, value, scope = null) =>
            scopedTransport.pluginSetConfigOption(pluginId, key, value, scope),
    });
}

/**
 * Builds the frozen plugin-scoped vault file mutation API backed by a permission-enforced transport.
 * @param {ScopedPluginTransport} scopedTransport Plugin-scoped transport proxy.
 * @param {PluginDescriptor | { id: string, origin?: string, permissions?: Array<string> }} plugin Plugin descriptor.
 * @returns {Readonly<PluginFilesApi>}
 */
export function createScopedPluginFilesApi(scopedTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
    return Object.freeze({
        copyVaultFile: (sourceRelativePath, targetRelativePath) =>
            scopedTransport.pluginCopyVaultFile(pluginId, sourceRelativePath, targetRelativePath),
        deleteFolder: (relativePath, deleteOptions = {}) =>
            scopedTransport.pluginDeleteFolder(
                pluginId,
                relativePath,
                typeof deleteOptions === "boolean"
                    ? deleteOptions
                    : Boolean(deleteOptions?.recursive)
            ),
        deleteVaultFile: (relativePath) =>
            scopedTransport.pluginDeleteVaultFile(pluginId, relativePath),
        moveFolder: (oldRelativePath, newRelativePath) =>
            scopedTransport.pluginMoveFolder(pluginId, oldRelativePath, newRelativePath),
        moveVaultFile: (oldRelativePath, newRelativePath) =>
            scopedTransport.pluginMoveVaultFile(pluginId, oldRelativePath, newRelativePath),
        renameFolder: (oldRelativePath, newName) =>
            scopedTransport.pluginRenameFolder(pluginId, oldRelativePath, newName),
    });
}

/**
 * Builds the frozen desktop `context.systemFs` API gated strictly by BOTH manifest declarations
 * and hash-pinned per-plugin user approvals (`approvedHostPermissions`).
 *
 * Methods whose permission is unapproved (or unavailable on HTTP/mobile) are intentionally omitted
 * so plugins like `stratomicon-files` feature-detect `typeof context.systemFs?.listDirectory === "function"`
 * and degrade cleanly to Vault v1 mode without throwing during activation.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { approvedHostPermissions?: Array<string>, id: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @returns {Readonly<SystemFsHostApi>}
 */
export function createScopedPluginSystemFsApi(rawTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
    const declared = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    const approved = new Set(
        Array.isArray(plugin?.approvedHostPermissions) ? plugin.approvedHostPermissions : []
    );
    const hasApprovedHost = (permission) => declared.has(permission) && approved.has(permission);
    const rawRecord = /** @type {Record<string, any>} */ (rawTransport);

    /** @type {Record<string, any>} */
    const api = {
        getCapabilities() {
            if (typeof rawRecord?.pluginSystemFsGetCapabilities === "function") {
                return rawRecord.pluginSystemFsGetCapabilities(pluginId);
            }
            return Promise.resolve({
                canChmod: false,
                canCompress: false,
                canOpenTerminal: false,
                canOpenWith: false,
                canRead: false,
                canRecents: false,
                canTrash: false,
                canWatch: false,
                canWrite: false,
                pathSeparator: "/",
                platform: "browser",
            });
        },
    };

    /** @type {Array<[string, string, string, (...args: Array<any>) => Array<any>]>} */
    const methodBindings = [
        ["system_fs:read", "listPlaces", "pluginSystemFsListPlaces", () => [pluginId]],
        [
            "system_fs:read",
            "listDirectory",
            "pluginSystemFsListDirectory",
            (path, options = null) => [pluginId, path, options],
        ],
        ["system_fs:read", "statPath", "pluginSystemFsStatPath", (path) => [pluginId, path]],
        [
            "system_fs:read",
            "searchDirectory",
            "pluginSystemFsSearchDirectory",
            (rootPath, options = null) => [pluginId, rootPath, options],
        ],
        [
            "system_fs:read",
            "listRecents",
            "pluginSystemFsListRecents",
            (options = null) => [pluginId, options],
        ],
        [
            "system_fs:read",
            "watchDirectory",
            "pluginSystemFsWatchDirectory",
            (path) => [pluginId, path],
        ],
        [
            "system_fs:read",
            "unwatchDirectory",
            "pluginSystemFsUnwatchDirectory",
            (watchId) => [pluginId, watchId],
        ],
        ["system_fs:read", "cancelJob", "pluginSystemFsCancelJob", (jobId) => [pluginId, jobId]],
        [
            "system_fs:write",
            "createDirectory",
            "pluginSystemFsCreateDirectory",
            (parentPath, name) => [pluginId, parentPath, name],
        ],
        [
            "system_fs:write",
            "createFile",
            "pluginSystemFsCreateFile",
            (parentPath, name) => [pluginId, parentPath, name],
        ],
        [
            "system_fs:write",
            "renameEntry",
            "pluginSystemFsRenameEntry",
            (path, newName) => [pluginId, path, newName],
        ],
        [
            "system_fs:write",
            "moveEntries",
            "pluginSystemFsMoveEntries",
            (sourcePaths, targetDir, options = null) => [pluginId, sourcePaths, targetDir, options],
        ],
        [
            "system_fs:write",
            "copyEntries",
            "pluginSystemFsCopyEntries",
            (sourcePaths, targetDir, options = null) => [pluginId, sourcePaths, targetDir, options],
        ],
        [
            "system_fs:write",
            "deletePermanently",
            "pluginSystemFsDeletePermanently",
            (paths, options = null) => [pluginId, paths, options],
        ],
        [
            "system_fs:write",
            "compressEntries",
            "pluginSystemFsCompressEntries",
            (paths, targetArchivePath, options = null) => [
                pluginId,
                paths,
                targetArchivePath,
                options,
            ],
        ],
        [
            "system_fs:write",
            "setExecutable",
            "pluginSystemFsSetExecutable",
            (path, executable) => [pluginId, path, executable],
        ],
        [
            "system_fs:trash",
            "trashEntries",
            "pluginSystemFsTrashEntries",
            (paths) => [pluginId, paths],
        ],
        ["system_fs:trash", "listTrash", "pluginSystemFsListTrash", () => [pluginId]],
        [
            "system_fs:trash",
            "restoreTrashEntries",
            "pluginSystemFsRestoreTrashEntries",
            (ids) => [pluginId, ids],
        ],
        ["system_fs:trash", "emptyTrash", "pluginSystemFsEmptyTrash", () => [pluginId]],
        [
            "os:launch",
            "listOpenWithApps",
            "pluginSystemFsListOpenWithApps",
            (path) => [pluginId, path],
        ],
        [
            "os:launch",
            "openWithApp",
            "pluginSystemFsOpenWithApp",
            (path, appId = null) => [pluginId, path, appId],
        ],
        [
            "os:launch",
            "openTerminal",
            "pluginSystemFsOpenTerminal",
            (directoryPath) => [pluginId, directoryPath],
        ],
    ];

    for (const [permission, publicName, transportMethod, buildArgs] of methodBindings) {
        if (hasApprovedHost(permission) && typeof rawRecord?.[transportMethod] === "function") {
            api[publicName] = (...args) => rawRecord[transportMethod](...buildArgs(...args));
        }
    }

    return Object.freeze(/** @type {SystemFsHostApi} */ (api));
}

/**
 * Wraps the raw Shell transport in a frozen, per-plugin capability proxy that:
 * - Pins `pluginId` on every plugin-scoped request (preventing identity spoofing).
 * - Enforces manifest permissions (`config:read`, `config:write`, `file:read`, `file:write`,
 *   `log:read`, `log:manage`, `sync:rules`, `wasm:execute`) and verified `core` origin checks.
 * - Excludes all Shell-admin operations (trust policy, plugin enablement, vault lifecycle,
 *   server lifecycle, unscoped config/log mutations, native pickers, and window controls).
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {PluginDescriptor | { id: string, origin?: string, permissions?: Array<string> }} plugin Verified plugin descriptor.
 * @returns {Readonly<ScopedPluginTransport>}
 */
export function createScopedPluginTransport(rawTransport, plugin) {
    const pluginId = String(plugin?.id ?? "");
    const isCore = plugin?.origin === "core";
    const permissions = new Set(Array.isArray(plugin?.permissions) ? plugin.permissions : []);
    const transportKind = rawTransport?.kind ?? "plugin";

    const createPermissionError = (permission) =>
        new TransportError(
            "permission_denied",
            `Plugin ${pluginId} lacks required permission ${permission}.`,
            transportKind
        );

    const createOriginError = () =>
        new TransportError(
            "origin_mismatch",
            `Only verified Core plugins may invoke this operation (${pluginId}).`,
            transportKind
        );

    const requirePermission = (permission) => {
        if (!permissions.has(permission)) {
            throw createPermissionError(permission);
        }
    };

    const requireCorePermission = (permission) => {
        if (!isCore) {
            throw createOriginError();
        }
        requirePermission(permission);
    };

    const requireWritableConfigScope = (scope) => {
        if (!isPluginAuthorizedForConfigScope(plugin, scope)) {
            throw new TransportError(
                "config_scope_forbidden",
                "Plugins may modify only their own configuration scope.",
                transportKind
            );
        }
    };

    const invokeOptionalRaw = (methodName, args, fallbackCommand = null, fallbackArgs = null) => {
        if (typeof rawTransport?.[methodName] === "function") {
            return rawTransport[methodName](...args);
        }
        if (fallbackCommand !== null && typeof rawTransport?.call === "function") {
            return rawTransport.call(fallbackCommand, fallbackArgs ?? {});
        }
        return Promise.reject(
            new TransportError(
                "transport_unavailable",
                `Operation ${methodName} is unavailable in this environment.`,
                transportKind
            )
        );
    };

    /** @type {Record<string, any>} */
    const scoped = {
        call(command, argumentsObject = {}) {
            return dispatchScopedPluginCall(scoped, command, argumentsObject, transportKind);
        },
        hasEventStream: Boolean(
            rawTransport &&
                (("subscribeEvents" in rawTransport &&
                    typeof rawTransport.subscribeEvents === "function") ||
                    ("hasEventStream" in rawTransport && rawTransport.hasEventStream))
        ),
        kind: transportKind,
        async invokePluginCommand(_ignoredPluginId, command, payload = {}) {
            requirePermission("wasm:execute");
            return invokeOptionalRaw(
                "invokePluginCommand",
                [pluginId, command, payload],
                "invoke_plugin_command",
                { command, payload, pluginId }
            );
        },
        async pluginClearLogs() {
            requireCorePermission("log:manage");
            return invokeOptionalRaw("pluginClearLogs", [pluginId], "plugin_clear_logs", {
                pluginId,
            });
        },
        async pluginClearWorkspaceState(_ignoredPluginId, expectedVaultEpoch = null) {
            return invokeOptionalRaw(
                "pluginClearWorkspaceState",
                [pluginId, expectedVaultEpoch],
                "plugin_clear_workspace_state",
                { expectedVaultEpoch, pluginId }
            );
        },
        async pluginCopyVaultFile(_ignoredPluginId, sourceRelativePath, targetRelativePath) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginCopyVaultFile",
                [pluginId, sourceRelativePath, targetRelativePath],
                "plugin_copy_vault_file",
                { pluginId, sourceRelativePath, targetRelativePath }
            );
        },
        async pluginDeleteFolder(_ignoredPluginId, relativePath, recursive = false) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginDeleteFolder",
                [pluginId, relativePath, Boolean(recursive)],
                "plugin_delete_folder",
                { pluginId, recursive: Boolean(recursive), relativePath }
            );
        },
        async pluginDeleteVaultFile(_ignoredPluginId, relativePath) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginDeleteVaultFile",
                [pluginId, relativePath],
                "plugin_delete_vault_file",
                { pluginId, relativePath }
            );
        },
        async pluginGetConfig(_ignoredPluginId, scope, key = null) {
            requirePermission("config:read");
            return invokeOptionalRaw(
                "pluginGetConfig",
                [pluginId, scope, key],
                "plugin_get_config",
                { key, pluginId, scope }
            );
        },
        async pluginGetLogs() {
            requireCorePermission("log:read");
            return invokeOptionalRaw("pluginGetLogs", [pluginId], "plugin_get_logs", {
                pluginId,
            });
        },
        async pluginGetSyncRulesFor(_ignoredPluginId, relativePath) {
            requirePermission("sync:rules");
            if (typeof rawTransport?.pluginGetSyncRulesFor === "function") {
                return rawTransport.pluginGetSyncRulesFor(pluginId, relativePath);
            }
            return invokeOptionalRaw(
                "getSyncRulesFor",
                [relativePath],
                "get_sync_rules_for",
                { relativePath }
            );
        },
        async pluginGetWorkspaceState() {
            return invokeOptionalRaw(
                "pluginGetWorkspaceState",
                [pluginId],
                "plugin_get_workspace_state",
                { pluginId }
            );
        },
        async pluginLogEvent(_ignoredPluginId, level, event, fields = {}, message = null) {
            return invokeOptionalRaw(
                "pluginLogEvent",
                [pluginId, level, event, fields, message],
                "plugin_log_event",
                { event, fields, level, message, pluginId }
            );
        },
        async pluginMoveFolder(_ignoredPluginId, oldRelativePath, newRelativePath) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginMoveFolder",
                [pluginId, oldRelativePath, newRelativePath],
                "plugin_move_folder",
                { newRelativePath, oldRelativePath, pluginId }
            );
        },
        async pluginMoveVaultFile(_ignoredPluginId, oldRelativePath, newRelativePath) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginMoveVaultFile",
                [pluginId, oldRelativePath, newRelativePath],
                "plugin_move_vault_file",
                { newRelativePath, oldRelativePath, pluginId }
            );
        },
        async pluginReadVaultFileBase64(_ignoredPluginId, relativePath) {
            requirePermission("file:read");
            if (typeof rawTransport?.pluginReadVaultFileBase64 === "function") {
                return rawTransport.pluginReadVaultFileBase64(pluginId, relativePath);
            }
            return invokeOptionalRaw(
                "readVaultFileBase64",
                [relativePath],
                "read_vault_file_base64",
                { relativePath }
            );
        },
        async pluginRemoveConfigOption(_ignoredPluginId, key, scope = null) {
            requirePermission("config:write");
            requireWritableConfigScope(scope);
            const fallbackArgs = scope === null ? { key, pluginId } : { key, pluginId, scope };
            return invokeOptionalRaw(
                "pluginRemoveConfigOption",
                scope === null ? [pluginId, key] : [pluginId, key, scope],
                "plugin_remove_config_option",
                fallbackArgs
            );
        },
        async pluginRenameFolder(_ignoredPluginId, oldRelativePath, newName) {
            requirePermission("file:write");
            return invokeOptionalRaw(
                "pluginRenameFolder",
                [pluginId, oldRelativePath, newName],
                "plugin_rename_folder",
                { newName, oldRelativePath, pluginId }
            );
        },
        async pluginSaveRawTextFile(_ignoredPluginId, relativePath, content) {
            requirePermission("file:write");
            if (typeof rawTransport?.pluginSaveRawTextFile === "function") {
                return rawTransport.pluginSaveRawTextFile(pluginId, relativePath, content);
            }
            return invokeOptionalRaw(
                "saveRawTextFile",
                [relativePath, content],
                "save_raw_text_file",
                { content, relativePath }
            );
        },
        async pluginSaveWorkspaceState(_ignoredPluginId, version, data, expectedVaultEpoch = null) {
            return invokeOptionalRaw(
                "pluginSaveWorkspaceState",
                [pluginId, version, data, expectedVaultEpoch],
                "plugin_save_workspace_state",
                { data, expectedVaultEpoch, pluginId, version }
            );
        },
        async pluginSetConfigOption(_ignoredPluginId, key, value, scope = null) {
            requirePermission("config:write");
            requireWritableConfigScope(scope);
            const fallbackArgs =
                scope === null ? { key, pluginId, value } : { key, pluginId, scope, value };
            return invokeOptionalRaw(
                "pluginSetConfigOption",
                scope === null ? [pluginId, key, value] : [pluginId, key, value, scope],
                "plugin_set_config_option",
                fallbackArgs
            );
        },
        resolvePluginAssetUrl(_ignoredPluginId, assetPath) {
            if (typeof rawTransport?.resolvePluginAssetUrl !== "function") {
                return null;
            }
            return rawTransport.resolvePluginAssetUrl(pluginId, assetPath);
        },
    };

    attachOptionalScopedMethods(scoped, rawTransport, {
        isCore,
        permissions,
        pluginId,
        requireOrigin: () => {
            if (!isCore) {
                throw createOriginError();
            }
        },
        requirePermission,
    });

    return Object.freeze(/** @type {ScopedPluginTransport} */ (scoped));
}

/**
 * Returns true when `plugin` is authorized to write configuration options inside `scope`.
 * @param {PluginDescriptor | { id: string, origin?: string }} plugin Plugin descriptor.
 * @param {ConfigScope | null | undefined} scope Optional explicit target config scope.
 * @returns {boolean}
 */
export function isPluginAuthorizedForConfigScope(plugin, scope) {
    if (scope === null || scope === undefined) {
        return true;
    }
    if (typeof scope !== "object") {
        return false;
    }
    const pluginId = String(plugin?.id ?? "");
    if (scope.kind === "plugin" && scope.name === pluginId) {
        return true;
    }
    if (
        plugin?.origin === "core" &&
        (scope.kind === "module" || scope.kind === "section") &&
        CORE_OWNED_CONFIG_MODULES.get(pluginId) === scope.name
    ) {
        return true;
    }
    return false;
}

/**
 * Returns true when `eventName` is a Shell-owned or Core-mirror event topic that plugins must not forge.
 * @param {unknown} eventName Candidate event topic string.
 * @returns {boolean}
 */
export function isReservedShellEventTopic(eventName) {
    if (typeof eventName !== "string") {
        return true;
    }
    const trimmed = eventName.trim();
    return (
        trimmed.length === 0 ||
        trimmed.startsWith("core:") ||
        RESERVED_SHELL_EVENT_TOPICS.has(trimmed)
    );
}

/**
 * Attaches optional capability-checked vault/document/sync methods when supported by `rawTransport`.
 * @param {Record<string, any>} scoped Target scoped transport map.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null | undefined} rawTransport Underlying Shell transport adapter.
 * @param {{ isCore: boolean, permissions: Set<string>, pluginId: string, requireOrigin: () => void, requirePermission: (permission: string) => void }} guards Permission guard closures.
 */
function attachOptionalScopedMethods(scoped, rawTransport, guards) {
    const { permissions, requireOrigin, requirePermission } = guards;
    const hasCall = typeof rawTransport?.call === "function";

    if (typeof rawTransport?.getActiveSchema === "function") {
        scoped.getActiveSchema = async () => rawTransport.getActiveSchema();
    }

    if (typeof rawTransport?.listPlugins === "function") {
        scoped.listPlugins = async () => {
            requireOrigin();
            return rawTransport.listPlugins();
        };
    }

    const rawRecord = /** @type {Record<string, any>} */ (rawTransport);
    /** @type {Array<[string, (...args: Array<any>) => Promise<any>]>} */
    const readMethods = [
        ["getEntity", (entityId) => rawTransport.getEntity(entityId)],
        ["listEntities", (filter = {}) => rawTransport.listEntities(filter)],
        ["listFolders", () => rawTransport.listFolders()],
        ["listVaultFiles", () => rawTransport.listVaultFiles()],
        ["openVaultFile", (relativePath, mimeType = null) => rawTransport.openVaultFile(relativePath, mimeType)],
        ["revealFileInExplorer", (relativePath) => rawTransport.revealFileInExplorer(relativePath)],
        ["validateRawNom", (rawSource, relativePath = null) => rawTransport.validateRawNom(rawSource, relativePath)],
    ];
    for (const [name, invokeRaw] of readMethods) {
        if (typeof rawRecord?.[name] === "function") {
            scoped[name] = async (...args) => {
                requirePermission("file:read");
                return invokeRaw(...args);
            };
        }
    }

    if (typeof rawTransport?.openFileExternally === "function" || hasCall) {
        scoped.openFileExternally = async (relativePath) => {
            requirePermission("file:read");
            if (typeof rawTransport?.openFileExternally === "function") {
                return rawTransport.openFileExternally(relativePath);
            }
            return rawTransport.call("open_file_externally", { relativePath });
        };
    }

    if (
        typeof rawTransport?.pluginReadVaultFileBase64 === "function" ||
        typeof rawTransport?.readVaultFileBase64 === "function" ||
        hasCall
    ) {
        scoped.readVaultFileBase64 = async (relativePath) =>
            scoped.pluginReadVaultFileBase64(guards.pluginId, relativePath);
    }

    if (typeof rawTransport?.resolveVaultFileUrl === "function") {
        scoped.resolveVaultFileUrl = (relativePath) => {
            if (!permissions.has("file:read")) {
                return null;
            }
            return rawTransport.resolveVaultFileUrl(relativePath);
        };
    }

    /** @type {Array<[string, (...args: Array<any>) => Promise<any>]>} */
    const writeMethods = [
        ["createEntity", (request) => rawTransport.createEntity(request)],
        ["createFolder", (relativePath) => rawTransport.createFolder(relativePath)],
        ["deleteEntity", (entityId) => rawTransport.deleteEntity(entityId)],
        ["moveEntity", (entityId, newRelativePath) => rawTransport.moveEntity(entityId, newRelativePath)],
        ["saveEntity", (file) => rawTransport.saveEntity(file)],
        ["saveRawNom", (entityId, rawSource) => rawTransport.saveRawNom(entityId, rawSource)],
        ["saveRawNomFile", (relativePath, rawSource) => rawTransport.saveRawNomFile(relativePath, rawSource)],
    ];
    for (const [name, invokeRaw] of writeMethods) {
        if (typeof rawRecord?.[name] === "function") {
            scoped[name] = async (...args) => {
                requirePermission("file:write");
                return invokeRaw(...args);
            };
        }
    }

    if (
        typeof rawTransport?.pluginSaveRawTextFile === "function" ||
        typeof rawTransport?.saveRawTextFile === "function" ||
        hasCall
    ) {
        scoped.saveRawTextFile = async (relativePath, content) =>
            scoped.pluginSaveRawTextFile(guards.pluginId, relativePath, content);
    }

    if (
        typeof rawTransport?.pluginGetSyncRulesFor === "function" ||
        typeof rawTransport?.getSyncRulesFor === "function" ||
        hasCall
    ) {
        scoped.getSyncRulesFor = async (relativePath) =>
            scoped.pluginGetSyncRulesFor(guards.pluginId, relativePath);
    }
}

/**
 * Dispatches generic `context.transport.call(command, args)` strictly through the plugin-scoped proxy.
 * @param {Record<string, any>} scoped Scoped plugin transport methods.
 * @param {string} command Canonical command name.
 * @param {Record<string, any>} argumentsObject Command argument bag.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Promise<unknown>}
 */
function dispatchScopedPluginCall(scoped, command, argumentsObject, transportKind) {
    const parameters =
        typeof argumentsObject === "object" && argumentsObject !== null ? argumentsObject : {};
    switch (command) {
        case "get_active_schema":
            return typeof scoped.getActiveSchema === "function"
                ? scoped.getActiveSchema()
                : rejectUnsupportedCommand(transportKind);
        case "get_sync_rules_for":
        case "plugin_get_sync_rules_for":
            return scoped.pluginGetSyncRulesFor(null, parameters.relativePath);
        case "invoke_plugin_command":
            return scoped.invokePluginCommand(null, parameters.command, parameters.payload);
        case "list_plugins":
            return typeof scoped.listPlugins === "function"
                ? scoped.listPlugins()
                : rejectUnsupportedCommand(transportKind);
        case "list_vault_files":
            return typeof scoped.listVaultFiles === "function"
                ? scoped.listVaultFiles()
                : rejectUnsupportedCommand(transportKind);
        case "open_file_externally":
            return typeof scoped.openFileExternally === "function"
                ? scoped.openFileExternally(parameters.relativePath)
                : rejectUnsupportedCommand(transportKind);
        case "open_vault_file":
            return typeof scoped.openVaultFile === "function"
                ? scoped.openVaultFile(parameters.relativePath, parameters.mimeType ?? null)
                : rejectUnsupportedCommand(transportKind);
        case "plugin_clear_logs":
            return scoped.pluginClearLogs();
        case "plugin_clear_workspace_state":
            return scoped.pluginClearWorkspaceState(null, parameters.expectedVaultEpoch ?? null);
        case "plugin_copy_vault_file":
            return scoped.pluginCopyVaultFile(
                null,
                parameters.sourceRelativePath,
                parameters.targetRelativePath
            );
        case "plugin_delete_folder":
            return scoped.pluginDeleteFolder(
                null,
                parameters.relativePath,
                Boolean(parameters.recursive)
            );
        case "plugin_delete_vault_file":
            return scoped.pluginDeleteVaultFile(null, parameters.relativePath);
        case "plugin_get_config":
            return scoped.pluginGetConfig(null, parameters.scope, parameters.key ?? null);
        case "plugin_get_logs":
            return scoped.pluginGetLogs();
        case "plugin_get_workspace_state":
            return scoped.pluginGetWorkspaceState();
        case "plugin_log_event":
            return scoped.pluginLogEvent(
                null,
                parameters.level,
                parameters.event,
                parameters.fields ?? {},
                parameters.message ?? null
            );
        case "plugin_move_folder":
            return scoped.pluginMoveFolder(
                null,
                parameters.oldRelativePath,
                parameters.newRelativePath
            );
        case "plugin_move_vault_file":
            return scoped.pluginMoveVaultFile(
                null,
                parameters.oldRelativePath,
                parameters.newRelativePath
            );
        case "plugin_read_vault_file_base64":
        case "read_vault_file_base64":
            return scoped.pluginReadVaultFileBase64(null, parameters.relativePath);
        case "plugin_remove_config_option":
            return scoped.pluginRemoveConfigOption(null, parameters.key, parameters.scope ?? null);
        case "plugin_rename_folder":
            return scoped.pluginRenameFolder(
                null,
                parameters.oldRelativePath,
                parameters.newName
            );
        case "plugin_save_raw_text_file":
        case "save_raw_text_file":
            return scoped.pluginSaveRawTextFile(null, parameters.relativePath, parameters.content);
        case "plugin_save_workspace_state":
            return scoped.pluginSaveWorkspaceState(
                null,
                parameters.version,
                parameters.data,
                parameters.expectedVaultEpoch ?? null
            );
        case "plugin_set_config_option":
            return scoped.pluginSetConfigOption(
                null,
                parameters.key,
                parameters.value,
                parameters.scope ?? null
            );
        default:
            return rejectUnsupportedCommand(transportKind);
    }
}

/**
 * Returns a rejected `TransportError` for unsupported or shell-restricted commands.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Promise<never>}
 */
function rejectUnsupportedCommand(transportKind) {
    return Promise.reject(
        new TransportError(
            "unknown_command",
            "Unsupported transport command requested by plugin.",
            transportKind
        )
    );
}
