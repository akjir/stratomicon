// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tauri IPC method bindings for the desktop-only `context.systemFs` plugin host boundary.
 */

import { normalizeMediaProbeReport } from "./norm_media_probe.js";
import {
    normalizeFilePreview,
    normalizeResolvedSystemThumbnailToken,
    normalizeThumbnailResolution,
} from "./norm_thumbnails.js";
import {
    normalizeResolvedSystemFileOpen,
    normalizeSystemAppList,
    normalizeSystemDefaultApp,
    normalizeSystemDeviceEntry,
    normalizeSystemDeviceList,
    normalizeSystemDirListing,
    normalizeSystemDirectorySize,
    normalizeSystemDiskSpace,
    normalizeSystemFileBinary,
    normalizeSystemFsBatchOutcomes,
    normalizeSystemFsCapabilities,
    normalizeSystemFsEntry,
    normalizeSystemFsEntryList,
    normalizeSystemFsExtractResult,
    normalizeSystemPlaceList,
    normalizeSystemTrashIds,
    normalizeSystemTrashList,
} from "./system_fs.js";

/**
 * Creates all desktop `pluginSystemFs*` Tauri IPC adapter methods bound to `invoke`.
 * @param {(command: string, argumentsObject?: Record<string, unknown>) => Promise<unknown>} invoke Normalized Tauri IPC invoker.
 * @returns {Partial<StratomiconTransport>}
 */
export function createTauriSystemFsMethods(invoke) {
    return {
        async pluginGetSystemThumbnail(pluginId, path, size, preserveAnimation = false) {
            const payload = await invoke("plugin_get_system_thumbnail", {
                path,
                pluginId,
                preserveAnimation: Boolean(preserveAnimation),
                size,
            });
            return normalizeThumbnailResolution(payload, "tauri");
        },
        async pluginInspectSystemFilePreview(pluginId, path) {
            const payload = await invoke("plugin_inspect_system_file_preview", {
                path,
                pluginId,
            });
            return normalizeFilePreview(payload, "tauri");
        },
        async pluginResolveSystemFileOpen(pluginId, path, mimeType = null, siblings = null) {
            const payload = await invoke("plugin_resolve_system_file_open", {
                mimeType,
                path,
                pluginId,
                siblings: Array.isArray(siblings) ? siblings : null,
            });
            return normalizeResolvedSystemFileOpen(payload, "tauri");
        },
        async pluginResolveSystemThumbnailToken(pluginId, path, size, preserveAnimation = false) {
            const payload = await invoke("plugin_resolve_system_thumbnail_token", {
                path,
                pluginId,
                preserveAnimation: Boolean(preserveAnimation),
                size,
            });
            return normalizeResolvedSystemThumbnailToken(payload, "tauri");
        },
        async pluginSystemFsCancelJob(pluginId, jobId) {
            const payload = await invoke("plugin_system_fs_cancel_job", { jobId, pluginId });
            return Boolean(payload);
        },
        async pluginSystemFsCompressEntries(pluginId, paths, targetArchivePath, options = null) {
            const payload = await invoke("plugin_system_fs_compress_entries", {
                options,
                paths,
                pluginId,
                targetArchivePath,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsCopyEntries(pluginId, sourcePaths, targetDir, options = null) {
            const payload = await invoke("plugin_system_fs_copy_entries", {
                options,
                pluginId,
                sourcePaths,
                targetDir,
            });
            return normalizeSystemFsBatchOutcomes(payload, "tauri");
        },
        async pluginSystemFsCreateDirectory(pluginId, parentPath, name) {
            const payload = await invoke("plugin_system_fs_create_directory", {
                name,
                parentPath,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsCreateFile(pluginId, parentPath, name) {
            const payload = await invoke("plugin_system_fs_create_file", {
                name,
                parentPath,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsCreateSymlink(pluginId, parentPath, name, targetPath, options = null) {
            const payload = await invoke("plugin_system_fs_create_symlink", {
                name,
                options,
                parentPath,
                pluginId,
                targetPath,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsDeletePermanently(pluginId, paths, options = null) {
            await invoke("plugin_system_fs_delete_permanently", {
                options,
                paths,
                pluginId,
            });
            return null;
        },
        async pluginSystemFsEjectDevice(pluginId, deviceId) {
            await invoke("plugin_system_fs_eject_device", { deviceId, pluginId });
            return null;
        },
        async pluginSystemFsEmptyTrash(pluginId) {
            await invoke("plugin_system_fs_empty_trash", { pluginId });
            return null;
        },
        async pluginSystemFsExtractArchive(pluginId, archivePath, targetDir, options = null) {
            const payload = await invoke("plugin_system_fs_extract_archive", {
                archivePath,
                options,
                pluginId,
                targetDir,
            });
            return normalizeSystemFsExtractResult(payload, "tauri");
        },
        async pluginSystemFsGetCapabilities(pluginId) {
            const payload = await invoke("plugin_system_fs_get_capabilities", { pluginId });
            return normalizeSystemFsCapabilities(payload, "tauri");
        },
        async pluginSystemFsGetDiskSpace(pluginId, path) {
            const payload = await invoke("plugin_system_fs_get_disk_space", { path, pluginId });
            return normalizeSystemDiskSpace(payload, "tauri");
        },
        async pluginSystemFsListDevices(pluginId) {
            const payload = await invoke("plugin_system_fs_list_devices", { pluginId });
            return normalizeSystemDeviceList(payload, "tauri");
        },
        async pluginSystemFsListDirectory(pluginId, path, options = null) {
            const payload = await invoke("plugin_system_fs_list_directory", {
                options,
                path,
                pluginId,
            });
            return normalizeSystemDirListing(payload, "tauri");
        },
        async pluginSystemFsListOpenWithApps(pluginId, path) {
            const payload = await invoke("plugin_system_fs_list_open_with_apps", {
                path,
                pluginId,
            });
            return normalizeSystemAppList(payload, "tauri");
        },
        async pluginSystemFsListPlaces(pluginId) {
            const payload = await invoke("plugin_system_fs_list_places", { pluginId });
            return normalizeSystemPlaceList(payload, "tauri");
        },
        async pluginSystemFsListRecents(pluginId, options = null) {
            const payload = await invoke("plugin_system_fs_list_recents", {
                options,
                pluginId,
            });
            return normalizeSystemFsEntryList(payload, "tauri");
        },
        async pluginSystemFsListTrash(pluginId) {
            const payload = await invoke("plugin_system_fs_list_trash", { pluginId });
            return normalizeSystemTrashList(payload, "tauri");
        },
        async pluginSystemFsMeasureDirectorySize(pluginId, path, options = null) {
            const payload = await invoke("plugin_system_fs_measure_directory_size", {
                options,
                path,
                pluginId,
            });
            return normalizeSystemDirectorySize(payload, "tauri");
        },
        async pluginSystemFsMountDevice(pluginId, deviceId) {
            const payload = await invoke("plugin_system_fs_mount_device", { deviceId, pluginId });
            return normalizeSystemDeviceEntry(payload, "tauri");
        },
        async pluginSystemFsMoveEntries(pluginId, sourcePaths, targetDir, options = null) {
            const payload = await invoke("plugin_system_fs_move_entries", {
                options,
                pluginId,
                sourcePaths,
                targetDir,
            });
            return normalizeSystemFsBatchOutcomes(payload, "tauri");
        },
        async pluginSystemFsOpenTerminal(pluginId, directoryPath) {
            await invoke("plugin_system_fs_open_terminal", { directoryPath, pluginId });
            return null;
        },
        async pluginSystemFsOpenWithApp(pluginId, path, appId = null) {
            await invoke("plugin_system_fs_open_with_app", { appId, path, pluginId });
            return null;
        },
        async pluginSystemFsRenameEntry(pluginId, path, newName) {
            const payload = await invoke("plugin_system_fs_rename_entry", {
                newName,
                path,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsRestoreTrashEntries(pluginId, ids) {
            await invoke("plugin_system_fs_restore_trash_entries", { ids, pluginId });
            return null;
        },
        async pluginSystemFsSearchDirectory(pluginId, rootPath, options = null) {
            const payload = await invoke("plugin_system_fs_search_directory", {
                options,
                pluginId,
                rootPath,
            });
            return normalizeSystemFsEntryList(payload, "tauri");
        },
        async pluginSystemFsSetDefaultApp(pluginId, path, appId) {
            const payload = await invoke("plugin_system_fs_set_default_app", {
                appId,
                path,
                pluginId,
            });
            return normalizeSystemDefaultApp(payload, "tauri");
        },
        async pluginSystemFsSetExecutable(pluginId, path, executable) {
            const payload = await invoke("plugin_system_fs_set_executable", {
                executable: Boolean(executable),
                path,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsSetPermissions(pluginId, path, options) {
            const payload = await invoke("plugin_system_fs_set_permissions", {
                options,
                path,
                pluginId,
            });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsStatPath(pluginId, path) {
            const payload = await invoke("plugin_system_fs_stat_path", { path, pluginId });
            return normalizeSystemFsEntry(payload, "tauri");
        },
        async pluginSystemFsTrashEntries(pluginId, paths) {
            const payload = await invoke("plugin_system_fs_trash_entries", { paths, pluginId });
            return normalizeSystemTrashIds(payload, "tauri");
        },
        async pluginSystemFsUnmountDevice(pluginId, deviceId) {
            await invoke("plugin_system_fs_unmount_device", { deviceId, pluginId });
            return null;
        },
        async pluginSystemFsUnwatchDevices(pluginId, watchId) {
            const payload = await invoke("plugin_system_fs_unwatch_devices", {
                pluginId,
                watchId,
            });
            return Boolean(payload);
        },
        async pluginSystemFsUnwatchDirectory(pluginId, watchId) {
            const payload = await invoke("plugin_system_fs_unwatch_directory", {
                pluginId,
                watchId,
            });
            return Boolean(payload);
        },
        async pluginSystemFsWatchDevices(pluginId) {
            const payload = await invoke("plugin_system_fs_watch_devices", { pluginId });
            return typeof payload === "string" && payload.length > 0 ? payload : null;
        },
        async pluginSystemFsWatchDirectory(pluginId, path) {
            const payload = await invoke("plugin_system_fs_watch_directory", {
                path,
                pluginId,
            });
            return typeof payload === "string" && payload.length > 0 ? payload : null;
        },
        async probeSystemFileGrantMedia(token) {
            const payload = await invoke("probe_system_file_grant_media", { token });
            return normalizeMediaProbeReport(payload, "tauri");
        },
        async readSystemFileGrantBase64(token) {
            const payload = await invoke("read_system_file_grant_base64", { token });
            return normalizeSystemFileBinary(payload, "tauri");
        },
        async readSystemFileGrantCompanionSubtitle(token) {
            const payload = await invoke("read_system_file_grant_companion_subtitle", { token });
            if (payload === null || payload === undefined) {
                return null;
            }
            return normalizeSystemFileBinary(payload, "tauri");
        },
        async revokeSystemFileGrant(token) {
            const payload = await invoke("revoke_system_file_grant", { token });
            return Boolean(payload);
        },
        async stepSystemFileGrantSibling(token, offset) {
            const payload = await invoke("step_system_file_grant_sibling", { offset, token });
            return normalizeResolvedSystemFileOpen(payload, "tauri");
        },
    };
}
