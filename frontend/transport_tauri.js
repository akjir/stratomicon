// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tauri v2 IPC and event-channel transport adapter for desktop and mobile WebView runtimes.
 */

import { validateClipboardText } from "./shell_clipboard.js";
import {
    TransportError,
    buildPluginProtocolOrigin,
    dispatchTransportCall,
    encodeRelativePathSegments,
    normalizeActiveSchema,
    normalizeConfigSnapshot,
    normalizeCoreEventEnvelope,
    normalizeDeletedFolder,
    normalizeEntityDetail,
    normalizeEntityList,
    normalizeFileHandlerList,
    normalizeFolderList,
    normalizeIndexStats,
    normalizeLogRecordResponse,
    normalizeLogSnapshot,
    normalizeMemoryTrimReport,
    normalizeMovedVaultFile,
    normalizeOpenedVaultFile,
    normalizeOptionalTrimmedString,
    normalizePickedPath,
    normalizePickedPathList,
    normalizePlatformCapabilities,
    normalizePluginDescriptor,
    normalizePluginList,
    normalizeRawNomSaveResult,
    normalizeRawNomValidation,
    normalizeRawTextFileDetail,
    normalizeRenamedFolder,
    normalizeRuntimeStatus,
    normalizeServerStatus,
    normalizeSyncRules,
    normalizeTransportError,
    normalizeVaultBinaryFile,
    normalizeVaultFileEntry,
    normalizeVaultFileList,
    normalizeVaultMutationResult,
    normalizeVaultRegistrySnapshot,
    normalizeVaultSnapshot,
    normalizeWindowState,
    normalizeWorkspaceStateEntry,
    normalizeWorkspaceStateMutation,
    normalizeWorkspaceStateSnapshot,
    sanitizeFilePickerOptions,
} from "./transport_normalizers.js";
import {
    normalizeSystemAppList,
    normalizeSystemDirListing,
    normalizeSystemFsBatchOutcomes,
    normalizeSystemFsCapabilities,
    normalizeSystemFsEntry,
    normalizeSystemFsEntryList,
    normalizeSystemPlaceList,
    normalizeSystemTrashList,
} from "./transport_system_fs.js";

const CORE_EVENT_CHANNEL = "stratomicon://core-event";
const TAURI_DRAG_CHANNELS = [
    ["tauri://drag-enter", "enter"],
    ["tauri://drag-over", "over"],
    ["tauri://drag-drop", "drop"],
    ["tauri://drag-leave", "leave"],
];
const WINDOW_CLOSE_REQUESTED_CHANNEL = "stratomicon://window-close-requested";

/**
 * Creates a Tauri IPC transport adapter bound to the provided Tauri runtime object.
 * @param {TauriGlobal | undefined} tauriGlobal Global Tauri bridge object exposing `core.invoke`.
 * @param {StratomiconGlobalObject} [globalObject] Window or global scope for protocol origin formatting.
 * @returns {StratomiconTransport}
 */
export function createTauriTransport(tauriGlobal, globalObject = globalThis) {
    const invokeFunction = resolveTauriInvoker(tauriGlobal);
    if (invokeFunction === null) {
        throw new TransportError(
            "tauri_ipc_unavailable",
            "Tauri IPC bridge is unavailable.",
            "tauri"
        );
    }

    const invokeCommand = async (command, argumentsObject) => {
        try {
            return await invokeFunction(command, argumentsObject);
        } catch (error) {
            throw normalizeTransportError(error, "tauri");
        }
    };

    const protocolOrigin = buildPluginProtocolOrigin(globalObject);

    /** @type {StratomiconTransport} */
    const adapter = {
        call(command, argumentsObject = {}) {
            return dispatchTransportCall(adapter, command, argumentsObject, "tauri");
        },
        kind: "tauri",
        async clearLogs() {
            const payload = await invokeCommand("clear_logs");
            return normalizeLogSnapshot(payload, "tauri");
        },
        async clearWorkspaceState() {
            const payload = await invokeCommand("clear_workspace_state");
            return normalizeWorkspaceStateMutation(payload, "tauri");
        },
        async closeVault() {
            const payload = await invokeCommand("close_vault");
            return normalizeRuntimeStatus(payload, "tauri");
        },
        async closeWindow() {
            await invokeCommand("window_close");
            return null;
        },
        async copyVaultFile(sourceRelativePath, targetRelativePath) {
            const payload = await invokeCommand("copy_vault_file", {
                sourceRelativePath,
                targetRelativePath,
            });
            return normalizeVaultFileEntry(payload, "tauri");
        },
        async createEntity(request) {
            const payload = await invokeCommand("create_entity", { request });
            return normalizeEntityDetail(payload, "tauri");
        },
        async createFolder(relativePath) {
            const payload = await invokeCommand("create_folder", { relativePath });
            return normalizeFolderList(payload, "tauri");
        },
        async createVault(parentPath, vaultName, seedIfEmpty = false) {
            const payload = await invokeCommand("create_vault", {
                parentPath,
                seedIfEmpty: Boolean(seedIfEmpty),
                vaultName,
            });
            return normalizeVaultMutationResult(payload, "tauri");
        },
        async deleteEntity(entityId) {
            const payload = await invokeCommand("delete_entity", { entityId });
            return normalizeIndexStats(payload, "tauri");
        },
        async deleteFolder(relativePath, recursive = false) {
            const payload = await invokeCommand("delete_folder", {
                recursive: Boolean(recursive),
                relativePath,
            });
            return normalizeDeletedFolder(payload, "tauri");
        },
        async deleteVaultFile(relativePath) {
            const payload = await invokeCommand("delete_vault_file", { relativePath });
            return normalizeIndexStats(payload, "tauri");
        },
        async getActiveSchema() {
            const payload = await invokeCommand("get_active_schema");
            return normalizeActiveSchema(payload, "tauri");
        },
        async getConfig() {
            const payload = await invokeCommand("get_config");
            return normalizeConfigSnapshot(payload, "tauri");
        },
        async getEntity(entityId) {
            const payload = await invokeCommand("get_entity", { entityId });
            return normalizeEntityDetail(payload, "tauri");
        },
        async getLogs() {
            const payload = await invokeCommand("get_logs");
            return normalizeLogSnapshot(payload, "tauri");
        },
        async getPlatformCapabilities() {
            const payload = await invokeCommand("get_platform_capabilities");
            return normalizePlatformCapabilities(payload, "tauri");
        },
        async getRuntimeStatus() {
            const payload = await invokeCommand("get_runtime_status");
            return normalizeRuntimeStatus(payload, "tauri");
        },
        async getServerStatus() {
            const payload = await invokeCommand("get_server_status");
            return normalizeServerStatus(payload, "tauri");
        },
        async getSyncRulesFor(relativePath) {
            const payload = await invokeCommand("get_sync_rules_for", { relativePath });
            return normalizeSyncRules(payload, "tauri");
        },
        async getWindowState() {
            const payload = await invokeCommand("window_get_state");
            return normalizeWindowState(payload, "tauri");
        },
        async getWorkspaceState() {
            const payload = await invokeCommand("get_workspace_state");
            return normalizeWorkspaceStateSnapshot(payload, "tauri");
        },
        async invokePluginCommand(pluginId, command, payload = {}) {
            return invokeCommand("invoke_plugin_command", {
                command,
                payload,
                pluginId,
            });
        },
        async listEntities(filter = {}) {
            const payload = await invokeCommand("list_entities", { filter });
            return normalizeEntityList(payload, "tauri");
        },
        async listFileHandlers() {
            const payload = await invokeCommand("list_file_handlers");
            return normalizeFileHandlerList(payload, "tauri");
        },
        async listFolders() {
            const payload = await invokeCommand("list_folders");
            return normalizeFolderList(payload, "tauri");
        },
        async listPlugins() {
            const payload = await invokeCommand("list_plugins");
            return normalizePluginList(payload, "tauri");
        },
        async listVaultFiles() {
            const payload = await invokeCommand("list_vault_files");
            return normalizeVaultFileList(payload, "tauri");
        },
        async listVaults() {
            const payload = await invokeCommand("list_vaults");
            return normalizeVaultRegistrySnapshot(payload, "tauri");
        },
        async logEvent(level, subsystem, event, fields = {}, message = null) {
            const payload = await invokeCommand("log_event", {
                event,
                fields,
                level,
                message,
                subsystem,
            });
            return normalizeLogRecordResponse(payload, "tauri");
        },
        async minimizeWindow() {
            await invokeCommand("window_minimize");
            return null;
        },
        async moveEntity(entityId, newRelativePath) {
            const payload = await invokeCommand("move_entity", {
                entityId,
                newRelativePath,
            });
            return normalizeEntityDetail(payload, "tauri");
        },
        async moveFolder(oldRelativePath, newRelativePath) {
            const payload = await invokeCommand("move_folder", {
                newRelativePath,
                oldRelativePath,
            });
            return normalizeRenamedFolder(payload, "tauri");
        },
        async moveVault(vaultId, newParentPath) {
            const payload = await invokeCommand("move_vault", {
                newParentPath,
                vaultId,
            });
            return normalizeVaultMutationResult(payload, "tauri");
        },
        async moveVaultFile(oldRelativePath, newRelativePath) {
            const payload = await invokeCommand("move_vault_file", {
                newRelativePath,
                oldRelativePath,
            });
            return normalizeMovedVaultFile(payload, "tauri");
        },
        async openFileExternally(relativePath) {
            await invokeCommand("open_file_externally", { relativePath });
            return null;
        },
        async openVault(rawPath = null, seedIfEmpty = true, mustExist = false) {
            const payload = await invokeCommand("open_vault", {
                mustExist: Boolean(mustExist),
                rawPath,
                seedIfEmpty,
            });
            return normalizeVaultSnapshot(payload, "tauri");
        },
        async openVaultFile(relativePath, mimeType = null) {
            const payload = await invokeCommand("open_vault_file", {
                mimeType,
                relativePath,
            });
            return normalizeOpenedVaultFile(payload, "tauri");
        },
        async pickFile(options = {}) {
            const payload = await invokeCommand("pick_file", {
                options: sanitizeFilePickerOptions(options),
            });
            return normalizePickedPath(payload);
        },
        async pickFiles(options = {}) {
            const payload = await invokeCommand("pick_files", {
                options: sanitizeFilePickerOptions(options),
            });
            return normalizePickedPathList(payload, "tauri");
        },
        async pickFolder(initialPath = null, title = null) {
            const payload = await invokeCommand("pick_folder", {
                initialPath: normalizeOptionalTrimmedString(initialPath),
                title: normalizeOptionalTrimmedString(title),
            });
            return normalizePickedPath(payload);
        },
        async pluginClearLogs(pluginId) {
            const payload = await invokeCommand("plugin_clear_logs", { pluginId });
            return normalizeLogSnapshot(payload, "tauri");
        },
        async pluginClearWorkspaceState(pluginId, expectedVaultEpoch = null) {
            const payload = await invokeCommand("plugin_clear_workspace_state", {
                expectedVaultEpoch,
                pluginId,
            });
            return normalizeWorkspaceStateMutation(payload, "tauri");
        },
        async pluginCopyVaultFile(pluginId, sourceRelativePath, targetRelativePath) {
            const payload = await invokeCommand("plugin_copy_vault_file", {
                pluginId,
                sourceRelativePath,
                targetRelativePath,
            });
            return normalizeVaultFileEntry(payload, "tauri");
        },
        async pluginDeleteFolder(pluginId, relativePath, recursive = false) {
            const payload = await invokeCommand("plugin_delete_folder", {
                pluginId,
                recursive: Boolean(recursive),
                relativePath,
            });
            return normalizeDeletedFolder(payload, "tauri");
        },
        async pluginDeleteVaultFile(pluginId, relativePath) {
            const payload = await invokeCommand("plugin_delete_vault_file", {
                pluginId,
                relativePath,
            });
            return normalizeIndexStats(payload, "tauri");
        },
        async pluginGetConfig(pluginId, scope, key = null) {
            return invokeCommand("plugin_get_config", {
                key,
                pluginId,
                scope,
            });
        },
        async pluginGetLogs(pluginId) {
            const payload = await invokeCommand("plugin_get_logs", { pluginId });
            return normalizeLogSnapshot(payload, "tauri");
        },
        async pluginGetSyncRulesFor(pluginId, relativePath) {
            const payload = await invokeCommand("plugin_get_sync_rules_for", {
                pluginId,
                relativePath,
            });
            return normalizeSyncRules(payload, "tauri");
        },
        async pluginGetWorkspaceState(pluginId) {
            const payload = await invokeCommand("plugin_get_workspace_state", { pluginId });
            return normalizeWorkspaceStateEntry(payload, "tauri");
        },
        async pluginLogEvent(pluginId, level, event, fields = {}, message = null) {
            const payload = await invokeCommand("plugin_log_event", {
                event,
                fields,
                level,
                message,
                pluginId,
            });
            return normalizeLogRecordResponse(payload, "tauri");
        },
        async pluginMoveFolder(pluginId, oldRelativePath, newRelativePath) {
            const payload = await invokeCommand("plugin_move_folder", {
                newRelativePath,
                oldRelativePath,
                pluginId,
            });
            return normalizeRenamedFolder(payload, "tauri");
        },
        async pluginMoveVaultFile(pluginId, oldRelativePath, newRelativePath) {
            const payload = await invokeCommand("plugin_move_vault_file", {
                newRelativePath,
                oldRelativePath,
                pluginId,
            });
            return normalizeMovedVaultFile(payload, "tauri");
        },
        async pluginReadVaultFileBase64(pluginId, relativePath) {
            const payload = await invokeCommand("plugin_read_vault_file_base64", {
                pluginId,
                relativePath,
            });
            return normalizeVaultBinaryFile(payload, "tauri");
        },
        async pluginRemoveConfigOption(pluginId, key, scope = null) {
            return invokeCommand("plugin_remove_config_option", {
                key,
                pluginId,
                scope,
            });
        },
        async pluginRenameFolder(pluginId, oldRelativePath, newName) {
            const payload = await invokeCommand("plugin_rename_folder", {
                newName,
                oldRelativePath,
                pluginId,
            });
            return normalizeRenamedFolder(payload, "tauri");
        },
        async pluginSaveRawTextFile(pluginId, relativePath, content) {
            const payload = await invokeCommand("plugin_save_raw_text_file", {
                content,
                pluginId,
                relativePath,
            });
            return normalizeRawTextFileDetail(payload, "tauri");
        },
        async pluginSaveWorkspaceState(pluginId, version, data, expectedVaultEpoch = null) {
            const payload = await invokeCommand("plugin_save_workspace_state", {
                data,
                expectedVaultEpoch,
                pluginId,
                version,
            });
            return normalizeWorkspaceStateMutation(payload, "tauri");
        },
        async pluginSetConfigOption(pluginId, key, value, scope = null) {
            return invokeCommand("plugin_set_config_option", {
                key,
                pluginId,
                scope,
                value,
            });
        },
        async pluginSystemFsCancelJob(pluginId, jobId) {
            const payload = await invokeCommand("plugin_system_fs_cancel_job", { jobId, pluginId });
            return Boolean(payload);
        },
        async pluginSystemFsCompressEntries(pluginId, paths, targetArchivePath, options = null) {
            const payload = await invokeCommand("plugin_system_fs_compress_entries", {
                options,
                paths,
                pluginId,
                targetArchivePath,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsCopyEntries(pluginId, sourcePaths, targetDir, options = null) {
            const payload = await invokeCommand("plugin_system_fs_copy_entries", {
                options,
                pluginId,
                sourcePaths,
                targetDir,
            });
            return normalizeSystemFsBatchOutcomes(payload, "tauri");
        },
        async pluginSystemFsCreateDirectory(pluginId, parentPath, name) {
            const payload = await invokeCommand("plugin_system_fs_create_directory", {
                name,
                parentPath,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsCreateFile(pluginId, parentPath, name) {
            const payload = await invokeCommand("plugin_system_fs_create_file", {
                name,
                parentPath,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsDeletePermanently(pluginId, paths, options = null) {
            await invokeCommand("plugin_system_fs_delete_permanently", {
                options,
                paths,
                pluginId,
            });
            return null;
        },
        async pluginSystemFsEmptyTrash(pluginId) {
            await invokeCommand("plugin_system_fs_empty_trash", { pluginId });
            return null;
        },
        async pluginSystemFsGetCapabilities(pluginId) {
            const payload = await invokeCommand("plugin_system_fs_get_capabilities", { pluginId });
            return normalizeSystemFsCapabilities(payload, "tauri");
        },
        async pluginSystemFsListDirectory(pluginId, path, options = null) {
            const payload = await invokeCommand("plugin_system_fs_list_directory", {
                options,
                path,
                pluginId,
            });
            return normalizeSystemDirListing(payload, "tauri");
        },
        async pluginSystemFsListOpenWithApps(pluginId, path) {
            const payload = await invokeCommand("plugin_system_fs_list_open_with_apps", {
                path,
                pluginId,
            });
            return normalizeSystemAppList(payload, "tauri");
        },
        async pluginSystemFsListPlaces(pluginId) {
            const payload = await invokeCommand("plugin_system_fs_list_places", { pluginId });
            return normalizeSystemPlaceList(payload, "tauri");
        },
        async pluginSystemFsListRecents(pluginId, options = null) {
            const payload = await invokeCommand("plugin_system_fs_list_recents", {
                options,
                pluginId,
            });
            return normalizeSystemFsEntryList(payload, "tauri");
        },
        async pluginSystemFsListTrash(pluginId) {
            const payload = await invokeCommand("plugin_system_fs_list_trash", { pluginId });
            return normalizeSystemTrashList(payload, "tauri");
        },
        async pluginSystemFsMoveEntries(pluginId, sourcePaths, targetDir, options = null) {
            const payload = await invokeCommand("plugin_system_fs_move_entries", {
                options,
                pluginId,
                sourcePaths,
                targetDir,
            });
            return normalizeSystemFsBatchOutcomes(payload, "tauri");
        },
        async pluginSystemFsOpenTerminal(pluginId, directoryPath) {
            await invokeCommand("plugin_system_fs_open_terminal", { directoryPath, pluginId });
            return null;
        },
        async pluginSystemFsOpenWithApp(pluginId, path, appId = null) {
            await invokeCommand("plugin_system_fs_open_with_app", { appId, path, pluginId });
            return null;
        },
        async pluginSystemFsRenameEntry(pluginId, path, newName) {
            const payload = await invokeCommand("plugin_system_fs_rename_entry", {
                newName,
                path,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsRestoreTrashEntries(pluginId, ids) {
            await invokeCommand("plugin_system_fs_restore_trash_entries", { ids, pluginId });
            return null;
        },
        async pluginSystemFsSearchDirectory(pluginId, rootPath, options = null) {
            const payload = await invokeCommand("plugin_system_fs_search_directory", {
                options,
                pluginId,
                rootPath,
            });
            return normalizeSystemFsEntryList(payload, "tauri");
        },
        async pluginSystemFsSetExecutable(pluginId, path, executable) {
            const payload = await invokeCommand("plugin_system_fs_set_executable", {
                executable: Boolean(executable),
                path,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsStatPath(pluginId, path) {
            const payload = await invokeCommand("plugin_system_fs_stat_path", { path, pluginId });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsTrashEntries(pluginId, paths) {
            await invokeCommand("plugin_system_fs_trash_entries", { paths, pluginId });
            return null;
        },
        async pluginSystemFsUnwatchDirectory(pluginId, watchId) {
            const payload = await invokeCommand("plugin_system_fs_unwatch_directory", {
                pluginId,
                watchId,
            });
            return Boolean(payload);
        },
        async pluginSystemFsWatchDirectory(pluginId, path) {
            const payload = await invokeCommand("plugin_system_fs_watch_directory", {
                path,
                pluginId,
            });
            return typeof payload === "string" && payload.length > 0 ? payload : null;
        },
        async readVaultFileBase64(relativePath) {
            const payload = await invokeCommand("read_vault_file_base64", { relativePath });
            return normalizeVaultBinaryFile(payload, "tauri");
        },
        async rebuildIndex() {
            const payload = await invokeCommand("rebuild_index");
            return normalizeIndexStats(payload, "tauri");
        },
        async removeConfigOption(scope, key) {
            const payload = await invokeCommand("remove_config_option", {
                key,
                scope,
            });
            return normalizeConfigSnapshot(payload, "tauri");
        },
        async removeVaultFromList(vaultId) {
            const payload = await invokeCommand("remove_vault_from_list", { vaultId });
            return normalizeVaultRegistrySnapshot(payload, "tauri");
        },
        async renameFolder(oldRelativePath, newName) {
            const payload = await invokeCommand("rename_folder", {
                newName,
                oldRelativePath,
            });
            return normalizeRenamedFolder(payload, "tauri");
        },
        async renameVault(vaultId, newName) {
            const payload = await invokeCommand("rename_vault", {
                newName,
                vaultId,
            });
            return normalizeVaultMutationResult(payload, "tauri");
        },
        async revealFileInExplorer(relativePath) {
            await invokeCommand("reveal_file_in_explorer", { relativePath });
            return null;
        },
        async revealVaultInExplorer(vaultId) {
            await invokeCommand("reveal_vault_in_explorer", { vaultId });
            return null;
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            const safePluginId = encodeURIComponent(String(pluginId ?? ""));
            const encodedAsset = encodeRelativePathSegments(assetPath);
            if (!safePluginId || !encodedAsset) {
                return null;
            }
            return `${protocolOrigin}/plugins/${safePluginId}/${encodedAsset}`;
        },
        resolveVaultFileUrl(relativePath) {
            const encodedPath = encodeRelativePathSegments(relativePath);
            if (!encodedPath) {
                return null;
            }
            return `${protocolOrigin}/vault/${encodedPath}`;
        },
        async saveEntity(file) {
            const payload = await invokeCommand("save_entity", { file });
            return normalizeEntityDetail(payload, "tauri");
        },
        async saveFile(options = {}) {
            const payload = await invokeCommand("save_file", {
                options: sanitizeFilePickerOptions(options),
            });
            return normalizePickedPath(payload);
        },
        async saveRawConfigNom(rawSource) {
            const payload = await invokeCommand("save_raw_config_nom", { rawSource });
            return normalizeConfigSnapshot(payload, "tauri");
        },
        async saveRawNom(entityId, rawSource) {
            const payload = await invokeCommand("save_raw_nom", {
                entityId,
                rawSource,
            });
            return normalizeEntityDetail(payload, "tauri");
        },
        async saveRawNomFile(relativePath, rawSource) {
            const payload = await invokeCommand("save_raw_nom_file", {
                rawSource,
                relativePath,
            });
            return normalizeRawNomSaveResult(payload, "tauri");
        },
        async saveRawTextFile(relativePath, content) {
            const payload = await invokeCommand("save_raw_text_file", {
                content,
                relativePath,
            });
            return normalizeRawTextFileDetail(payload, "tauri");
        },
        async saveShellWorkspaceState(version, data, expectedVaultEpoch = null) {
            const payload = await invokeCommand("save_shell_workspace_state", {
                data,
                expectedVaultEpoch,
                version,
            });
            return normalizeWorkspaceStateMutation(payload, "tauri");
        },
        async saveWorkspaceStateBatch(update) {
            const payload = await invokeCommand("save_workspace_state_batch", {
                update: update ?? {},
            });
            return normalizeWorkspaceStateMutation(payload, "tauri");
        },
        async setAllowExternalPlugins(allowed) {
            const payload = await invokeCommand("set_allow_external_plugins", {
                allowed: Boolean(allowed),
            });
            return normalizePluginList(payload, "tauri");
        },
        async setConfigOption(scope, key, value) {
            const payload = await invokeCommand("set_config_option", {
                key,
                scope,
                value,
            });
            return normalizeConfigSnapshot(payload, "tauri");
        },
        async setFileHandler(extension, handler) {
            const payload = await invokeCommand("set_file_handler", {
                extension,
                handler,
            });
            return normalizeFileHandlerList(payload, "tauri");
        },
        async setGlobalWasmEnabled(enabled) {
            const payload = await invokeCommand("set_global_wasm_enabled", {
                enabled: Boolean(enabled),
            });
            return normalizePluginList(payload, "tauri");
        },
        async setPluginEnabled(pluginId, enabled) {
            const payload = await invokeCommand("set_plugin_enabled", {
                enabled: Boolean(enabled),
                pluginId,
            });
            return normalizePluginDescriptor(payload, "tauri");
        },
        async setPluginHostPermissions(pluginId, permissions) {
            const payload = await invokeCommand("set_plugin_host_permissions", {
                permissions: Array.isArray(permissions) ? permissions : [],
                pluginId,
            });
            return normalizePluginDescriptor(payload, "tauri");
        },
        async setPluginWasmApproval(pluginId, approved) {
            const payload = await invokeCommand("set_plugin_wasm_approval", {
                approved: Boolean(approved),
                pluginId,
            });
            return normalizePluginDescriptor(payload, "tauri");
        },
        async setVaultPath(rawPath) {
            const payload = await invokeCommand("set_vault_path", { rawPath });
            return normalizeRuntimeStatus(payload, "tauri");
        },
        async startServer() {
            const payload = await invokeCommand("start_server");
            return normalizeServerStatus(payload, "tauri");
        },
        async startWindowDragging() {
            await invokeCommand("window_start_dragging");
            return null;
        },
        async stopServer() {
            const payload = await invokeCommand("stop_server");
            return normalizeServerStatus(payload, "tauri");
        },
        subscribeEvents(handler) {
            return subscribeTauriCoreEvents(tauriGlobal, handler);
        },
        subscribeExternalFileDrop(handler) {
            return subscribeTauriExternalFileDrop(tauriGlobal, handler);
        },
        subscribeWindowCloseRequested(handler) {
            return subscribeTauriWindowCloseRequested(tauriGlobal, handler);
        },
        async toggleMaximizeWindow() {
            const payload = await invokeCommand("window_toggle_maximize");
            return normalizeWindowState(payload, "tauri");
        },
        async trimMemory() {
            const payload = await invokeCommand("trim_memory");
            return normalizeMemoryTrimReport(payload, "tauri");
        },
        async validateRawNom(rawSource, relativePath = null) {
            const payload = await invokeCommand("validate_raw_nom", {
                rawSource,
                relativePath,
            });
            return normalizeRawNomValidation(payload, "tauri");
        },
        async writeClipboardText(text) {
            const validation = validateClipboardText(text);
            if (!validation.ok) {
                throw new TransportError(validation.code, validation.message, "tauri");
            }
            await invokeCommand("write_clipboard_text", { text });
            return true;
        },
    };

    return Object.freeze(adapter);
}

/**
 * Extracts a callable Tauri IPC `invoke` function when available.
 * @param {unknown} tauriGlobal Candidate Tauri runtime object.
 * @returns {((command: string, payload?: object) => Promise<unknown>) | null}
 */
export function resolveTauriInvoker(tauriGlobal) {
    if (typeof tauriGlobal !== "object" || tauriGlobal === null) {
        return null;
    }
    const core = /** @type {Record<string, unknown>} */ (tauriGlobal).core;
    if (typeof core !== "object" || core === null) {
        return null;
    }
    const invoke = /** @type {Record<string, unknown>} */ (core).invoke;
    return typeof invoke === "function" ? invoke.bind(core) : null;
}

/**
 * Extracts a callable Tauri IPC `event.listen` function when available.
 * @param {unknown} tauriGlobal Candidate Tauri runtime object.
 * @returns {((channel: string, handler: (event: unknown) => void) => Promise<() => void>) | null}
 */
function resolveTauriEventListener(tauriGlobal) {
    if (typeof tauriGlobal !== "object" || tauriGlobal === null) {
        return null;
    }
    const eventBridge = /** @type {Record<string, unknown>} */ (tauriGlobal).event;
    if (typeof eventBridge !== "object" || eventBridge === null) {
        return null;
    }
    const listen = /** @type {Record<string, unknown>} */ (eventBridge).listen;
    return typeof listen === "function" ? listen.bind(eventBridge) : null;
}

/**
 * Subscribes to Tauri IPC `stratomicon://core-event` notifications and normalizes envelopes.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(envelope: CoreEventEnvelope) => void} handler Reactive event callback.
 * @returns {() => void}
 */
function subscribeTauriCoreEvents(tauriGlobal, handler) {
    const listenFunction = resolveTauriEventListener(tauriGlobal);
    if (listenFunction === null || typeof handler !== "function") {
        return () => {};
    }

    let disposed = false;
    let unlistenFunction = null;

    Promise.resolve(
        listenFunction(CORE_EVENT_CHANNEL, (tauriEvent) => {
            if (disposed) {
                return;
            }
            const rawPayload =
                typeof tauriEvent === "object" && tauriEvent !== null && "payload" in tauriEvent
                    ? /** @type {Record<string, unknown>} */ (tauriEvent).payload
                    : tauriEvent;
            try {
                const envelope = normalizeCoreEventEnvelope(rawPayload, "tauri");
                handler(envelope);
            } catch {
                // Ignore malformed payloads so IPC event handling stays resilient.
            }
        })
    )
        .then((unlisten) => {
            if (disposed) {
                if (typeof unlisten === "function") {
                    unlisten();
                }
            } else if (typeof unlisten === "function") {
                unlistenFunction = unlisten;
            }
        })
        .catch(() => {});

    return () => {
        disposed = true;
        if (typeof unlistenFunction === "function") {
            const disposeHandle = unlistenFunction;
            unlistenFunction = null;
            disposeHandle();
        }
    };
}

/**
 * Subscribes to Tauri v2 desktop drag-and-drop channels (`tauri://drag-*`) and forwards normalized events.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {(event: { clientX: number, clientY: number, paths: Array<string>, type: "enter" | "over" | "drop" | "leave" }) => void} handler Drop event callback.
 * @returns {() => void}
 */
function subscribeTauriExternalFileDrop(tauriGlobal, handler) {
    const listenFunction = resolveTauriEventListener(tauriGlobal);
    if (listenFunction === null || typeof handler !== "function") {
        return () => {};
    }

    let disposed = false;
    /** @type {Array<() => void>} */
    const unlisteners = [];

    for (const [channel, eventKind] of TAURI_DRAG_CHANNELS) {
        Promise.resolve(
            listenFunction(channel, (tauriEvent) => {
                if (disposed) {
                    return;
                }
                const rawPayload =
                    typeof tauriEvent === "object" && tauriEvent !== null && "payload" in tauriEvent
                        ? /** @type {Record<string, unknown>} */ (tauriEvent).payload
                        : tauriEvent;
                const record =
                    typeof rawPayload === "object" && rawPayload !== null
                        ? /** @type {Record<string, unknown>} */ (rawPayload)
                        : {};
                const position =
                    typeof record.position === "object" && record.position !== null
                        ? /** @type {Record<string, unknown>} */ (record.position)
                        : {};
                const rawPaths = Array.isArray(record.paths) ? record.paths : [];
                handler({
                    clientX: Number.isFinite(position.x) ? /** @type {number} */ (position.x) : 0,
                    clientY: Number.isFinite(position.y) ? /** @type {number} */ (position.y) : 0,
                    paths: rawPaths.filter((entry) => typeof entry === "string" && entry.length > 0),
                    type: /** @type {"enter" | "over" | "drop" | "leave"} */ (eventKind),
                });
            })
        )
            .then((unlisten) => {
                if (disposed) {
                    if (typeof unlisten === "function") {
                        unlisten();
                    }
                } else if (typeof unlisten === "function") {
                    unlisteners.push(unlisten);
                }
            })
            .catch(() => {});
    }

    return () => {
        disposed = true;
        for (const unlisten of unlisteners) {
            unlisten();
        }
        unlisteners.length = 0;
    };
}

/**
 * Subscribes to native desktop close requests (`stratomicon://window-close-requested`) so the
 * App Shell can flush pending workspace state before confirming window close.
 * @param {unknown} tauriGlobal Global Tauri bridge object.
 * @param {() => void} handler Close-request callback.
 * @returns {() => void}
 */
function subscribeTauriWindowCloseRequested(tauriGlobal, handler) {
    const listenFunction = resolveTauriEventListener(tauriGlobal);
    if (listenFunction === null || typeof handler !== "function") {
        return () => {};
    }

    let disposed = false;
    let unlistenFunction = null;

    Promise.resolve(
        listenFunction(WINDOW_CLOSE_REQUESTED_CHANNEL, () => {
            if (!disposed) {
                handler();
            }
        })
    )
        .then((unlisten) => {
            if (disposed) {
                if (typeof unlisten === "function") {
                    unlisten();
                }
            } else if (typeof unlisten === "function") {
                unlistenFunction = unlisten;
            }
        })
        .catch(() => {});

    return () => {
        disposed = true;
        if (typeof unlistenFunction === "function") {
            const disposeHandle = unlistenFunction;
            unlistenFunction = null;
            disposeHandle();
        }
    };
}
