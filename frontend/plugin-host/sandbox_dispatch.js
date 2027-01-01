// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Declarative command router for plugin-scoped `context.transport.call(command, args)` invocations.
 */

import { TransportError } from "../transport/errors.js";
import { isPluginActive } from "./helpers.js";

/** @typedef {(scoped: Record<string, any>, parameters: Record<string, any>, transportKind: string, plugin: { approvedHostPermissions?: Array<string>, id?: string, origin?: string, permissions?: Array<string> } | null, getLivePluginDescriptor?: (() => PluginDescriptor | { active?: boolean, approvedHostPermissions?: Array<string>, enabled?: boolean, id?: string, origin?: string, permissions?: Array<string>, status?: string } | null | undefined) | null) => Promise<unknown>} ScopedPluginCallHandler */
/** @type {Map<string, ScopedPluginCallHandler>} */
const SCOPED_PLUGIN_CALL_HANDLERS = new Map(
    /** @type {Array<[string, ScopedPluginCallHandler]>} */ ([
    [
        "create_binary_vault_file",
        (scoped, parameters) =>
            scoped.pluginCreateBinaryVaultFile(
                null,
                parameters.relativePath,
                parameters.bytesBase64 ?? ""
            ),
    ],
    [
        "create_raw_text_file",
        (scoped, parameters) =>
            scoped.pluginCreateRawTextFile(null, parameters.relativePath, parameters.content ?? ""),
    ],
    [
        "get_active_schema",
        (scoped, _parameters, transportKind) =>
            invokeOptionalScoped(scoped, "getActiveSchema", [], transportKind),
    ],
    [
        "get_link_graph",
        (scoped, parameters, transportKind) =>
            invokeOptionalScoped(scoped, "getLinkGraph", [parameters.request ?? {}], transportKind),
    ],
    [
        "get_sync_rules_for",
        (scoped, parameters) => scoped.pluginGetSyncRulesFor(null, parameters.relativePath),
    ],
    [
        "get_vault_snapshot",
        (scoped, _parameters, transportKind) =>
            invokeOptionalScoped(scoped, "getVaultSnapshot", [], transportKind),
    ],
    [
        "invoke_plugin_command",
        (scoped, parameters) =>
            scoped.invokePluginCommand(null, parameters.command, parameters.payload),
    ],
    [
        "list_entities_page",
        (scoped, parameters, transportKind) =>
            invokeOptionalScoped(
                scoped,
                "listEntitiesPage",
                [parameters.filter ?? {}],
                transportKind
            ),
    ],
    [
        "list_plugins",
        (scoped, _parameters, transportKind) =>
            invokeOptionalScoped(scoped, "listPlugins", [], transportKind),
    ],
    [
        "list_vault_files",
        (scoped, _parameters, transportKind) =>
            invokeOptionalScoped(scoped, "listVaultFiles", [], transportKind),
    ],
    [
        "list_vault_files_page",
        (scoped, parameters, transportKind) =>
            invokeOptionalScoped(
                scoped,
                "listVaultFilesPage",
                [parameters.filter ?? {}],
                transportKind
            ),
    ],
    [
        "open_file_externally",
        (scoped, parameters, transportKind, plugin, getLivePluginDescriptor = null) => {
            const hasResolver = typeof getLivePluginDescriptor === "function";
            const livePlugin = hasResolver ? (getLivePluginDescriptor() ?? null) : plugin;
            if (hasResolver && (!livePlugin || !isPluginActive(/** @type {PluginDescriptor} */ (livePlugin)))) {
                return Promise.reject(
                    new TransportError(
                        "plugin_disabled",
                        `Plugin ${String(plugin?.id ?? "")} is not active and cannot open files externally.`,
                        transportKind
                    )
                );
            }
            if (livePlugin !== null && livePlugin?.origin !== "core") {
                const declared = Array.isArray(livePlugin.permissions)
                    ? livePlugin.permissions
                    : [];
                const approved = Array.isArray(livePlugin.approvedHostPermissions)
                    ? livePlugin.approvedHostPermissions
                    : [];
                if (
                    !declared.includes("file:read") ||
                    !declared.includes("os:launch") ||
                    !approved.includes("os:launch")
                ) {
                    return Promise.reject(
                        new TransportError(
                            "permission_denied",
                            `Plugin ${String(livePlugin.id ?? "")} requires file:read and declared+approved os:launch to open files externally.`,
                            transportKind
                        )
                    );
                }
            }
            return invokeOptionalScoped(
                scoped,
                "openFileExternally",
                [parameters.relativePath],
                transportKind
            );
        },
    ],
    [
        "open_vault_file",
        (scoped, parameters, transportKind) =>
            invokeOptionalScoped(
                scoped,
                "openVaultFile",
                [parameters.relativePath, parameters.mimeType ?? null],
                transportKind
            ),
    ],
    [
        "plugin_batch_update_vault_file_tags",
        (scoped, parameters) =>
            scoped.pluginBatchUpdateVaultFileTags(
                null,
                Array.isArray(parameters.relativePaths) ? parameters.relativePaths : [],
                Array.isArray(parameters.addTags) ? parameters.addTags : [],
                Array.isArray(parameters.removeTags) ? parameters.removeTags : []
            ),
    ],
    ["plugin_clear_logs", (scoped) => scoped.pluginClearLogs()],
    [
        "plugin_clear_workspace_state",
        (scoped, parameters) =>
            scoped.pluginClearWorkspaceState(null, parameters.expectedVaultEpoch ?? null),
    ],
    [
        "plugin_copy_folder",
        (scoped, parameters) =>
            scoped.pluginCopyFolder(
                null,
                parameters.sourceRelativePath,
                parameters.targetRelativePath
            ),
    ],
    [
        "plugin_copy_vault_file",
        (scoped, parameters) =>
            scoped.pluginCopyVaultFile(
                null,
                parameters.sourceRelativePath,
                parameters.targetRelativePath
            ),
    ],
    [
        "plugin_create_binary_vault_file",
        (scoped, parameters) =>
            scoped.pluginCreateBinaryVaultFile(
                null,
                parameters.relativePath,
                parameters.bytesBase64 ?? ""
            ),
    ],
    [
        "plugin_create_raw_text_file",
        (scoped, parameters) =>
            scoped.pluginCreateRawTextFile(null, parameters.relativePath, parameters.content ?? ""),
    ],
    [
        "plugin_delete_folder",
        (scoped, parameters) =>
            scoped.pluginDeleteFolder(null, parameters.relativePath, Boolean(parameters.recursive)),
    ],
    [
        "plugin_delete_vault_file",
        (scoped, parameters) =>
            scoped.pluginDeleteVaultFile(
                null,
                parameters.relativePath,
                parameters.expectedRevision ?? null
            ),
    ],
    ["plugin_get_lock_telemetry", (scoped) => scoped.pluginGetLockTelemetry()],
    ["plugin_get_logs", (scoped) => scoped.pluginGetLogs()],
    [
        "plugin_get_logs_since",
        (scoped, parameters) => scoped.pluginGetLogsSince(null, Number(parameters.afterSeq ?? 0)),
    ],
    [
        "plugin_get_sync_rules_for",
        (scoped, parameters) => scoped.pluginGetSyncRulesFor(null, parameters.relativePath),
    ],
    [
        "plugin_get_vault_file_tags",
        (scoped, parameters) => scoped.pluginGetVaultFileTags(null, parameters.relativePath),
    ],
    ["plugin_get_workspace_state", (scoped) => scoped.pluginGetWorkspaceState()],
    ["plugin_list_log_files", (scoped) => scoped.pluginListLogFiles()],
    [
        "plugin_list_vault_file_tags",
        (scoped, parameters) => scoped.pluginListVaultFileTags(null, parameters.filter ?? {}),
    ],
    [
        "plugin_log_batch",
        (scoped, parameters) =>
            scoped.pluginLogBatch(null, Array.isArray(parameters.entries) ? parameters.entries : []),
    ],
    [
        "plugin_log_event",
        (scoped, parameters) =>
            scoped.pluginLogEvent(
                null,
                parameters.level,
                parameters.event,
                parameters.fields ?? {},
                parameters.message ?? null
            ),
    ],
    [
        "plugin_move_folder",
        (scoped, parameters) =>
            scoped.pluginMoveFolder(
                null,
                parameters.oldRelativePath,
                parameters.newRelativePath
            ),
    ],
    [
        "plugin_move_vault_file",
        (scoped, parameters) =>
            scoped.pluginMoveVaultFile(
                null,
                parameters.oldRelativePath,
                parameters.newRelativePath,
                parameters.expectedRevision ?? null
            ),
    ],
    [
        "plugin_probe_vault_media",
        (scoped, parameters) => scoped.pluginProbeVaultMedia(null, parameters.relativePath),
    ],
    [
        "plugin_read_log_file",
        (scoped, parameters) => scoped.pluginReadLogFile(null, String(parameters.fileName ?? "")),
    ],
    [
        "plugin_read_vault_file_base64",
        (scoped, parameters) => scoped.pluginReadVaultFileBase64(null, parameters.relativePath),
    ],
    [
        "plugin_rename_folder",
        (scoped, parameters) =>
            scoped.pluginRenameFolder(null, parameters.oldRelativePath, parameters.newName),
    ],
    ["plugin_reset_lock_telemetry", (scoped) => scoped.pluginResetLockTelemetry()],
    ["plugin_reveal_logs_directory", (scoped) => scoped.pluginRevealLogsDirectory()],
    [
        "plugin_save_raw_text_file",
        (scoped, parameters) =>
            scoped.pluginSaveRawTextFile(
                null,
                parameters.relativePath,
                parameters.content,
                parameters.expectedRevision
            ),
    ],
    [
        "plugin_save_workspace_state",
        (scoped, parameters) =>
            scoped.pluginSaveWorkspaceState(
                null,
                parameters.version,
                parameters.data,
                parameters.expectedVaultEpoch ?? null
            ),
    ],
    [
        "plugin_set_vault_file_tags",
        (scoped, parameters) =>
            scoped.pluginSetVaultFileTags(
                null,
                parameters.relativePath,
                Array.isArray(parameters.tags) ? parameters.tags : []
            ),
    ],
    [
        "plugin_settings_get",
        (scoped, parameters) =>
            scoped.pluginSettingsGet(
                parameters.request && typeof parameters.request === "object"
                    ? parameters.request
                    : parameters
            ),
    ],
    [
        "plugin_settings_remove",
        (scoped, parameters) =>
            scoped.pluginSettingsRemove(
                parameters.request && typeof parameters.request === "object"
                    ? parameters.request
                    : parameters
            ),
    ],
    [
        "plugin_settings_set",
        (scoped, parameters) =>
            scoped.pluginSettingsSet(
                parameters.request && typeof parameters.request === "object"
                    ? parameters.request
                    : parameters
            ),
    ],
    [
        "plugin_settings_set_batch",
        (scoped, parameters) =>
            scoped.pluginSettingsSetBatch(
                parameters.request && typeof parameters.request === "object"
                    ? parameters.request
                    : parameters
            ),
    ],
    [
        "probe_vault_media",
        (scoped, parameters) => scoped.pluginProbeVaultMedia(null, parameters.relativePath),
    ],
    [
        "query_vault",
        (scoped, parameters, transportKind) =>
            invokeOptionalScoped(scoped, "queryVault", [parameters.query ?? {}], transportKind),
    ],
    [
        "read_vault_file_base64",
        (scoped, parameters) => scoped.pluginReadVaultFileBase64(null, parameters.relativePath),
    ],
    [
        "save_raw_text_file",
        (scoped, parameters) =>
            scoped.pluginSaveRawTextFile(
                null,
                parameters.relativePath,
                parameters.content,
                parameters.expectedRevision
            ),
    ],
    ])
);

/**
 * Dispatches generic `context.transport.call(command, args)` strictly through the plugin-scoped proxy.
 * @param {Record<string, any>} scoped Scoped plugin transport methods.
 * @param {string} command Canonical command name.
 * @param {Record<string, any>} argumentsObject Command argument bag.
 * @param {string} transportKind Origin transport identifier.
 * @param {{ approvedHostPermissions?: Array<string>, id?: string, origin?: string, permissions?: Array<string> } | null} [plugin] Optional verified plugin descriptor.
 * @param {(() => PluginDescriptor | { active?: boolean, approvedHostPermissions?: Array<string>, enabled?: boolean, id?: string, origin?: string, permissions?: Array<string>, status?: string } | null | undefined) | null} [getLivePluginDescriptor] Optional live descriptor resolver.
 * @returns {Promise<unknown>}
 */
export function dispatchScopedPluginCall(
    scoped,
    command,
    argumentsObject,
    transportKind,
    plugin = null,
    getLivePluginDescriptor = null
) {
    const handler = SCOPED_PLUGIN_CALL_HANDLERS.get(command);
    if (handler === undefined) {
        return rejectUnsupportedCommand(transportKind);
    }
    const parameters =
        typeof argumentsObject === "object" && argumentsObject !== null ? argumentsObject : {};
    return handler(scoped, parameters, transportKind, plugin, getLivePluginDescriptor);
}

/**
 * Calls an optional method on `scoped` when present, rejecting with `unknown_command` otherwise.
 * @param {Record<string, any>} scoped Scoped plugin transport methods.
 * @param {string} methodName Target method name.
 * @param {Array<unknown>} args Positional call arguments.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Promise<unknown>}
 */
function invokeOptionalScoped(scoped, methodName, args, transportKind) {
    if (typeof scoped[methodName] !== "function") {
        return rejectUnsupportedCommand(transportKind);
    }
    return scoped[methodName](...args);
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
