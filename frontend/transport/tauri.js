// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tauri v2 IPC and event-channel transport adapter for desktop and mobile WebView runtimes.
 */

import {
    TransportError,
    assertValidExternalHttpUrl,
    assertValidLocalPathInput,
    buildPluginProtocolOrigin,
    dispatchTransportCall,
    normalizeOptionalTrimmedString,
    normalizePickedPath,
    normalizePickedPathList,
    normalizeTransportError,
    sanitizeFilePickerOptions,
} from "./errors.js";
import {
    normalizeOsClipboardFingerprint,
    normalizeOsClipboardSnapshot,
    normalizePlatformCapabilities,
    normalizeWindowScreenshot,
    normalizeWindowState,
} from "./norm_platform.js";
import { normalizeCredentialStorageStatus } from "./norm_sync.js";
import { normalizeVaultFileEntry } from "./norm_vault_files.js";
import {
    assertValidClipboardFilePaths,
    assertValidClipboardImageBase64,
    assertValidClipboardText,
    bindSharedRpcMethods,
    fetchBoundedByteRange,
    normalizeMediaStreamOrigin,
    resolvePluginAssetUrl,
    resolveSystemFileUrl,
    resolveSystemThumbnailUrl,
    resolveVaultFileUrl,
    resolveVaultThumbnailUrl,
} from "./shared.js";
import {
    subscribeTauriCoreEvents,
    subscribeTauriExternalFileDrop,
    subscribeTauriOsMediaSessionCommand,
    subscribeTauriSystemFsJobProgress,
    subscribeTauriWindowCloseRequested,
    subscribeTauriWindowStateChanged,
} from "./tauri_events.js";
import { createTauriSystemFsMethods } from "./tauri_system_fs.js";

const LOGGING_IPC_COMMANDS = new Set(["log_event", "plugin_log_batch", "plugin_log_event"]);
const SLOW_TAURI_IPC_THRESHOLD_MS = 50;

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

    /** @type {TransportPerfTraceObserver | null} */
    let perfTraceObserver = null;

    const invoke = async (command, argumentsObject) => {
        const shouldTrace =
            perfTraceObserver !== null &&
            !LOGGING_IPC_COMMANDS.has(command) &&
            perfTraceObserver.isEnabled();
        const startMs = shouldTrace ? readTransportNowMs() : 0;
        const observer = shouldTrace ? perfTraceObserver : null;
        let ok = false;
        try {
            const result = await invokeFunction(command, argumentsObject);
            ok = true;
            return result;
        } catch (error) {
            throw normalizeTransportError(error, "tauri");
        } finally {
            if (observer !== null && observer.isEnabled()) {
                const durationMs =
                    Math.max(0, Math.round((readTransportNowMs() - startMs) * 100) / 100);
                if (durationMs >= SLOW_TAURI_IPC_THRESHOLD_MS) {
                    try {
                        observer.onSlowRequest({
                            durationMs,
                            method: "IPC",
                            ok,
                            target: command,
                            transport: "tauri",
                        });
                    } catch {
                        // Isolate perf observer errors from Tauri IPC calls.
                    }
                }
            }
        }
    };

    const protocolOrigin = buildPluginProtocolOrigin(globalObject);
    const rawFetch =
        typeof globalObject?.fetch === "function"
            ? globalObject.fetch.bind(globalObject)
            : typeof globalThis?.fetch === "function"
              ? globalThis.fetch.bind(globalThis)
              : null;
    const needsLoopbackMediaStream = protocolOrigin.startsWith("stratomicon-plugin:");
    /** @type {string | null} */
    let cachedMediaStreamOrigin = null;
    let mediaStreamOriginResolved = !needsLoopbackMediaStream;
    /** @type {Promise<string | null> | null} */
    let mediaStreamOriginPromise = null;
    const getMediaStreamOrigin = async () => {
        if (!needsLoopbackMediaStream) {
            return null;
        }
        if (mediaStreamOriginResolved) {
            return cachedMediaStreamOrigin;
        }
        if (mediaStreamOriginPromise === null) {
            mediaStreamOriginPromise = invoke("get_media_stream_origin", {})
                .then((payload) => {
                    const normalized = normalizeMediaStreamOrigin(payload);
                    cachedMediaStreamOrigin = normalized;
                    mediaStreamOriginResolved = true;
                    return normalized;
                })
                .catch(() => {
                    mediaStreamOriginPromise = null;
                    return null;
                });
        }
        return mediaStreamOriginPromise;
    };
    const sharedMethods = bindSharedRpcMethods("tauri", createTauriCoreExecutors(invoke));
    const systemFsMethods = createTauriSystemFsMethods(invoke);

    /** @type {StratomiconTransport} */
    const adapter = /** @type {StratomiconTransport} */ ({
        ...sharedMethods,
        ...systemFsMethods,
        call(command, argumentsObject = {}) {
            return dispatchTransportCall(adapter, command, argumentsObject, "tauri");
        },
        async captureWindowScreenshot() {
            const payload = await invoke("capture_window_screenshot");
            return normalizeWindowScreenshot(payload, "tauri");
        },
        async closeWindow() {
            await invoke("window_close");
            return null;
        },
        getMediaStreamOrigin,
        async getPlatformCapabilities() {
            const payload = await invoke("get_platform_capabilities");
            return normalizePlatformCapabilities(payload, "tauri");
        },
        async getWindowState() {
            const payload = await invoke("window_get_state");
            return normalizeWindowState(payload, "tauri");
        },
        kind: "tauri",
        async minimizeWindow() {
            await invoke("window_minimize");
            return null;
        },
        async openExternalUrl(url) {
            const safeUrl = assertValidExternalHttpUrl(url, "tauri");
            await invoke("open_external_url", { url: safeUrl });
            return null;
        },
        async openLocalPathInFileManager(path) {
            const safePath = assertValidLocalPathInput(path, "tauri");
            await invoke("open_local_path_in_file_manager", { path: safePath });
            return null;
        },
        async pickFile(options = {}) {
            const payload = await invoke("pick_file", {
                options: sanitizeFilePickerOptions(options),
            });
            return normalizePickedPath(payload);
        },
        async pickFiles(options = {}) {
            const payload = await invoke("pick_files", {
                options: sanitizeFilePickerOptions(options),
            });
            return normalizePickedPathList(payload, "tauri");
        },
        async pickFolder(initialPath = null, title = null) {
            const payload = await invoke("pick_folder", {
                initialPath: normalizeOptionalTrimmedString(initialPath),
                title: normalizeOptionalTrimmedString(title),
            });
            return normalizePickedPath(payload);
        },
        async pluginDeleteSecret(pluginId, key, scope = "vault") {
            const payload = await invoke("plugin_delete_secret", {
                key,
                pluginId,
                scope,
            });
            return Boolean(payload);
        },
        async pluginGetSecret(pluginId, key, scope = "vault") {
            const payload = await invoke("plugin_get_secret", {
                key,
                pluginId,
                scope,
            });
            return typeof payload === "string" ? payload : null;
        },
        async pluginHasSecret(pluginId, key, scope = "vault") {
            const payload = await invoke("plugin_has_secret", {
                key,
                pluginId,
                scope,
            });
            return Boolean(payload);
        },
        async pluginImportVaultFile(pluginId, sourcePath, targetRelativePath) {
            const payload = await invoke("plugin_import_vault_file", {
                pluginId,
                sourcePath,
                targetRelativePath,
            });
            return normalizeVaultFileEntry(payload, "tauri");
        },
        async pluginSecretStorageStatus(pluginId, scope = "vault") {
            const payload = await invoke("plugin_secret_storage_status", {
                pluginId,
                scope,
            });
            return normalizeCredentialStorageStatus(payload);
        },
        async pluginSetSecret(pluginId, key, value, scope = "vault") {
            const payload = await invoke("plugin_set_secret", {
                key,
                pluginId,
                scope,
                value,
            });
            return normalizeCredentialStorageStatus(payload);
        },
        async readClipboardFingerprint() {
            const payload = await invoke("read_clipboard_fingerprint");
            return normalizeOsClipboardFingerprint(payload, "tauri");
        },
        async readClipboardSnapshot() {
            const payload = await invoke("read_clipboard_snapshot");
            return normalizeOsClipboardSnapshot(payload, "tauri");
        },
        readSystemFileRange(token, start, end, rangeOptions = null) {
            const url = resolveSystemFileUrl(`${protocolOrigin}/system-file`, token);
            return fetchBoundedByteRange({
                end,
                fetchFunction: rawFetch,
                signal: rangeOptions?.signal ?? null,
                start,
                url,
            });
        },
        readVaultFileRange(relativePath, start, end, rangeOptions = null) {
            const url = resolveVaultFileUrl(`${protocolOrigin}/vault`, relativePath);
            return fetchBoundedByteRange({
                end,
                fetchFunction: rawFetch,
                signal: rangeOptions?.signal ?? null,
                start,
                url,
            });
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return resolvePluginAssetUrl(
                `${protocolOrigin}/plugins`,
                "",
                pluginId,
                assetPath,
                "tauri"
            );
        },
        resolveSandboxFrameUrl() {
            return `${protocolOrigin}/sandbox`;
        },
        resolveSystemFileUrl(token) {
            return resolveSystemFileUrl(`${protocolOrigin}/system-file`, token);
        },
        resolveSystemMediaUrl(token) {
            if (mediaStreamOriginResolved) {
                const origin = cachedMediaStreamOrigin ?? protocolOrigin;
                return resolveSystemFileUrl(`${origin}/system-file`, token);
            }
            return getMediaStreamOrigin().then((origin) =>
                resolveSystemFileUrl(`${origin ?? protocolOrigin}/system-file`, token)
            );
        },
        resolveSystemThumbnailUrl(token) {
            return resolveSystemThumbnailUrl(`${protocolOrigin}/thumb/system`, token);
        },
        resolveVaultFileUrl(relativePath) {
            return resolveVaultFileUrl(`${protocolOrigin}/vault`, relativePath);
        },
        resolveVaultMediaUrl(relativePath) {
            if (mediaStreamOriginResolved) {
                const origin = cachedMediaStreamOrigin ?? protocolOrigin;
                return resolveVaultFileUrl(`${origin}/vault`, relativePath);
            }
            return getMediaStreamOrigin().then((origin) =>
                resolveVaultFileUrl(`${origin ?? protocolOrigin}/vault`, relativePath)
            );
        },
        resolveVaultThumbnailUrl(bucket, relativePath) {
            return resolveVaultThumbnailUrl(`${protocolOrigin}/thumb/vault`, bucket, relativePath);
        },
        async clearOsMediaSession() {
            await invoke("media_session_clear");
            return null;
        },
        async saveFile(options = {}) {
            const payload = await invoke("save_file", {
                options: sanitizeFilePickerOptions(options),
            });
            return normalizePickedPath(payload);
        },
        setPerfTraceObserver(observer) {
            perfTraceObserver =
                observer &&
                typeof observer.isEnabled === "function" &&
                typeof observer.onSlowRequest === "function"
                    ? observer
                    : null;
        },
        async setWindowFullscreen(fullscreen) {
            const payload = await invoke("window_set_fullscreen", {
                fullscreen: Boolean(fullscreen),
            });
            return normalizeWindowState(payload, "tauri");
        },
        async startWindowDragging() {
            await invoke("window_start_dragging");
            return null;
        },
        subscribeEvents(handler, subscribeOptions = {}) {
            const extendedOptions =
                /** @type {SubscribeCoreEventsOptions & { onDiagnostic?: (diagnostic: { eventName: string, fields: Record<string, boolean | number | string>, level: "debug" | "error" | "info" | "warn", message: string | null }) => void }} */ (
                    subscribeOptions ?? {}
                );
            return subscribeTauriCoreEvents(tauriGlobal, handler, {
                onDiagnostic: extendedOptions.onDiagnostic,
            });
        },
        subscribeExternalFileDrop(handler, subscribeOptions = {}) {
            return subscribeTauriExternalFileDrop(tauriGlobal, handler, subscribeOptions);
        },
        subscribeOsMediaSessionCommand(handler, subscribeOptions = {}) {
            return subscribeTauriOsMediaSessionCommand(tauriGlobal, handler, subscribeOptions);
        },
        subscribeSystemFsJobProgress(handler, subscribeOptions = {}) {
            return subscribeTauriSystemFsJobProgress(tauriGlobal, handler, subscribeOptions);
        },
        subscribeWindowCloseRequested(handler, subscribeOptions = {}) {
            return subscribeTauriWindowCloseRequested(tauriGlobal, handler, subscribeOptions);
        },
        subscribeWindowStateChanged(handler, subscribeOptions = {}) {
            return subscribeTauriWindowStateChanged(tauriGlobal, handler, subscribeOptions);
        },
        async toggleMaximizeWindow() {
            const payload = await invoke("window_toggle_maximize");
            return normalizeWindowState(payload, "tauri");
        },
        async updateOsMediaSession(stateUpdate) {
            await invoke("media_session_update", { stateUpdate });
            return null;
        },
        async writeClipboardFiles(paths) {
            assertValidClipboardFilePaths(paths, "tauri");
            await invoke("write_clipboard_files", { paths });
            return true;
        },
        async writeClipboardImage(pngBase64) {
            assertValidClipboardImageBase64(pngBase64, "tauri");
            await invoke("write_clipboard_image", { pngBase64 });
            return true;
        },
        async writeClipboardText(text) {
            assertValidClipboardText(text, "tauri");
            await invoke("write_clipboard_text", { text });
            return true;
        },
    });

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
 * Reads a monotonic timestamp in milliseconds for optional slow-IPC trace spans.
 * @returns {number}
 */
function readTransportNowMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

/**
 * Maps every shared RPC method name onto its explicit Tauri IPC `invoke(...)` command literal.
 * @param {(command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>} invoke Normalized Tauri IPC invoker.
 * @returns {Record<string, (args: any) => Promise<unknown>>}
 */
function createTauriCoreExecutors(invoke) {
    return {
        appendBlock: (args) => invoke("append_block", args),
        batchUpdateVaultFileTags: (args) => invoke("batch_update_vault_file_tags", args),
        beginChangeGroup: (args) => invoke("begin_change_group", args),
        cancelChangeGroup: (args) => invoke("cancel_change_group", args),
        clearCache: (args) => invoke("clear_cache", { request: args }),
        clearLogs: () => invoke("clear_logs"),
        clearThumbnailCache: () => invoke("clear_thumbnail_cache"),
        clearWorkspaceState: () => invoke("clear_workspace_state"),
        closeVault: () => invoke("close_vault"),
        configureWebdavSync: (args) => invoke("configure_webdav_sync", args),
        copyFolder: (args) => invoke("copy_folder", args),
        copyVaultFile: (args) => invoke("copy_vault_file", args),
        createBinaryVaultFile: (args) => invoke("create_binary_vault_file", args),
        createEntity: (args) => invoke("create_entity", args),
        createFolder: (args) => invoke("create_folder", args),
        createRawTextFile: (args) => invoke("create_raw_text_file", args),
        createVault: (args) => invoke("create_vault", args),
        deleteBlock: (args) => invoke("delete_block", args),
        deleteEntity: (args) => invoke("delete_entity", args),
        deleteFolder: (args) => invoke("delete_folder", args),
        deleteVaultFile: (args) => invoke("delete_vault_file", args),
        finishChangeGroup: (args) => invoke("finish_change_group", args),
        getActiveSchema: () => invoke("get_active_schema"),
        getCacheStats: () => invoke("get_cache_stats"),
        getChangeGroup: (args) => invoke("get_change_group", args),
        getEntity: (args) => invoke("get_entity", args),
        getHistorySnapshot: (args) => invoke("get_history_snapshot", args),
        getIndexHealth: () => invoke("get_index_health"),
        getLinkGraph: (args) => invoke("get_link_graph", args),
        getLockTelemetry: () => invoke("get_lock_telemetry"),
        getLogs: () => invoke("get_logs"),
        getRuntimeStatus: () => invoke("get_runtime_status"),
        getServerStatus: () => invoke("get_server_status"),
        getSettings: () => invoke("get_settings"),
        getSyncConflict: (args) => invoke("get_sync_conflict", args),
        getSyncRulesFor: (args) => invoke("get_sync_rules_for", args),
        getSyncStatus: () => invoke("get_sync_status"),
        getThumbnailCacheStats: () => invoke("get_thumbnail_cache_stats"),
        getVaultFileTags: (args) => invoke("get_vault_file_tags", args),
        getVaultSnapshot: () => invoke("get_vault_snapshot"),
        getVaultThumbnail: (args) => invoke("get_vault_thumbnail", args),
        getWebdavSyncConfig: () => invoke("get_webdav_sync_config"),
        getWorkspaceState: () => invoke("get_workspace_state"),
        insertBlockAfter: (args) => invoke("insert_block_after", args),
        inspectVaultFilePreview: (args) => invoke("inspect_vault_file_preview", args),
        invokePluginCommand: (args) => invoke("invoke_plugin_command", args),
        listDocumentHistory: (args) => invoke("list_document_history", args),
        listEntities: (args) => invoke("list_entities", args),
        listEntitiesPage: (args) => invoke("list_entities_page", args),
        listFileHandlers: () => invoke("list_file_handlers"),
        listFolders: () => invoke("list_folders"),
        listLinkHandlers: () => invoke("list_link_handlers"),
        listPlugins: () => invoke("list_plugins"),
        listSyncConflicts: () => invoke("list_sync_conflicts"),
        listVaultFileTags: (args) => invoke("list_vault_file_tags", args),
        listVaultFiles: () => invoke("list_vault_files"),
        listVaultFilesPage: (args) => invoke("list_vault_files_page", args),
        listVaults: () => invoke("list_vaults"),
        logEvent: (args) => invoke("log_event", args),
        moveBlock: (args) => invoke("move_block", args),
        moveEntity: (args) => invoke("move_entity", args),
        moveFolder: (args) => invoke("move_folder", args),
        moveVault: (args) => invoke("move_vault", args),
        moveVaultFile: (args) => invoke("move_vault_file", args),
        openFileExternally: (args) => invoke("open_file_externally", args),
        openVault: (args) => invoke("open_vault", args),
        openVaultFile: (args) => invoke("open_vault_file", args),
        pluginBatchUpdateVaultFileTags: (args) =>
            invoke("plugin_batch_update_vault_file_tags", args),
        pluginCacheClear: (args) => invoke("plugin_cache_clear", { request: args }),
        pluginCacheDelete: (args) => invoke("plugin_cache_delete", { request: args }),
        pluginCacheGet: (args) => invoke("plugin_cache_get", { request: args }),
        pluginCacheList: (args) => invoke("plugin_cache_list", { request: args }),
        pluginCachePut: (args) => invoke("plugin_cache_put", { request: args }),
        pluginCacheStats: (args) => invoke("plugin_cache_stats", { request: args }),
        pluginClearLogs: (args) => invoke("plugin_clear_logs", args),
        pluginClearWorkspaceState: (args) => invoke("plugin_clear_workspace_state", args),
        pluginCopyFolder: (args) => invoke("plugin_copy_folder", args),
        pluginCopyVaultFile: (args) => invoke("plugin_copy_vault_file", args),
        pluginCreateBinaryVaultFile: (args) => invoke("plugin_create_binary_vault_file", args),
        pluginCreateRawTextFile: (args) => invoke("plugin_create_raw_text_file", args),
        pluginDeleteFolder: (args) => invoke("plugin_delete_folder", args),
        pluginDeleteVaultFile: (args) => invoke("plugin_delete_vault_file", args),
        pluginGetLockTelemetry: (args) => invoke("plugin_get_lock_telemetry", args),
        pluginGetLogs: (args) => invoke("plugin_get_logs", args),
        pluginGetLogsSince: (args) => invoke("plugin_get_logs_since", args),
        pluginGetSyncRulesFor: (args) => invoke("plugin_get_sync_rules_for", args),
        pluginGetVaultFileTags: (args) => invoke("plugin_get_vault_file_tags", args),
        pluginGetVaultThumbnail: (args) => invoke("plugin_get_vault_thumbnail", args),
        pluginGetWorkspaceState: (args) => invoke("plugin_get_workspace_state", args),
        pluginInspectVaultFilePreview: (args) => invoke("plugin_inspect_vault_file_preview", args),
        pluginListLogFiles: (args) => invoke("plugin_list_log_files", args),
        pluginListVaultFileTags: (args) => invoke("plugin_list_vault_file_tags", args),
        pluginLogBatch: (args) => invoke("plugin_log_batch", args),
        pluginLogEvent: (args) => invoke("plugin_log_event", args),
        pluginMoveFolder: (args) => invoke("plugin_move_folder", args),
        pluginMoveVaultFile: (args) => invoke("plugin_move_vault_file", args),
        pluginProbeVaultMedia: (args) => invoke("plugin_probe_vault_media", args),
        pluginReadLogFile: (args) => invoke("plugin_read_log_file", args),
        pluginReadVaultFileBase64: (args) => invoke("plugin_read_vault_file_base64", args),
        pluginRenameFolder: (args) => invoke("plugin_rename_folder", args),
        pluginResetLockTelemetry: (args) => invoke("plugin_reset_lock_telemetry", args),
        pluginRevealLogsDirectory: (args) => invoke("plugin_reveal_logs_directory", args),
        pluginSaveRawTextFile: (args) => invoke("plugin_save_raw_text_file", args),
        pluginSaveWorkspaceState: (args) => invoke("plugin_save_workspace_state", args),
        pluginSetVaultFileTags: (args) => invoke("plugin_set_vault_file_tags", args),
        pluginSettingsGet: (args) => invoke("plugin_settings_get", { request: args }),
        pluginSettingsRemove: (args) => invoke("plugin_settings_remove", { request: args }),
        pluginSettingsSet: (args) => invoke("plugin_settings_set", { request: args }),
        pluginSettingsSetBatch: (args) => invoke("plugin_settings_set_batch", { request: args }),
        probeVaultMedia: (args) => invoke("probe_vault_media", args),
        purgeDocumentHistory: (args) => invoke("purge_document_history", args),
        purgeVaultHistory: () => invoke("purge_vault_history"),
        queryVault: (args) => invoke("query_vault", args),
        readVaultFileBase64: (args) => invoke("read_vault_file_base64", args),
        rebuildIndex: () => invoke("rebuild_index"),
        reloadExternalPlugins: () => invoke("reload_external_plugins"),
        removeEntityField: (args) => invoke("remove_entity_field", args),
        removeVaultFromList: (args) => invoke("remove_vault_from_list", args),
        renameFolder: (args) => invoke("rename_folder", args),
        renameVault: (args) => invoke("rename_vault", args),
        repairIndex: (args) => invoke("repair_index", args),
        resetLockTelemetry: () => invoke("reset_lock_telemetry"),
        resolveSyncConflict: (args) => invoke("resolve_sync_conflict", args),
        restoreDocumentVersion: (args) => invoke("restore_document_version", args),
        revealFileInExplorer: (args) => invoke("reveal_file_in_explorer", args),
        revealVaultInExplorer: (args) => invoke("reveal_vault_in_explorer", args),
        saveEntity: (args) => invoke("save_entity", args),
        saveRawNom: (args) => invoke("save_raw_nom", args),
        saveRawNomFile: (args) => invoke("save_raw_nom_file", args),
        saveRawTextFile: (args) => invoke("save_raw_text_file", args),
        saveShellWorkspaceState: (args) => invoke("save_shell_workspace_state", args),
        saveWorkspaceStateBatch: (args) => invoke("save_workspace_state_batch", { update: args }),
        setAllowExternalPlugins: (args) => invoke("set_allow_external_plugins", args),
        setEntityField: (args) => invoke("set_entity_field", args),
        setFileHandler: (args) => invoke("set_file_handler", args),
        setGlobalWasmEnabled: (args) => invoke("set_global_wasm_enabled", args),
        setLinkHandler: (args) => invoke("set_link_handler", args),
        setPluginEnabled: (args) => invoke("set_plugin_enabled", args),
        setPluginHostPermissions: (args) => invoke("set_plugin_host_permissions", args),
        setPluginWasmApproval: (args) => invoke("set_plugin_wasm_approval", args),
        setVaultFileTags: (args) => invoke("set_vault_file_tags", args),
        setVaultPath: (args) => invoke("set_vault_path", args),
        settingsGet: (args) => invoke("settings_get", { request: args }),
        settingsRemove: (args) => invoke("settings_remove", { request: args }),
        settingsResetScope: (args) => invoke("settings_reset_scope", { request: args }),
        settingsSet: (args) => invoke("settings_set", { request: args }),
        settingsSetBatch: (args) => invoke("settings_set_batch", { request: args }),
        startServer: () => invoke("start_server"),
        stopServer: () => invoke("stop_server"),
        testWebdavConnection: (args) => invoke("test_webdav_connection", args),
        triggerSync: () => invoke("trigger_sync"),
        trimMemory: () => invoke("trim_memory"),
        updateBlock: (args) => invoke("update_block", args),
        validateRawNom: (args) => invoke("validate_raw_nom", args),
    };
}
