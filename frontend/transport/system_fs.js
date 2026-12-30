// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for the desktop `context.systemFs` Tauri IPC boundary.
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";

const SYSTEM_FS_JOB_OPERATIONS = new Set([
    "compress",
    "copy",
    "delete",
    "extract",
    "measure",
    "move",
    "search",
    "set_permissions",
]);
const SYSTEM_FS_JOB_PHASES = new Set(["cancelled", "completed", "failed", "running", "scanning"]);

/**
 * Normalizes a system-file open routing outcome returned by `plugin_resolve_system_file_open`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ResolvedSystemFileOpen}
 */
export function normalizeResolvedSystemFileOpen(payload, transportKind) {
    const message = "Backend returned an invalid system file routing payload.";
    const record = requireRecord(payload, message, transportKind);
    if (record.kind === "vault_file") {
        if (typeof record.relativePath !== "string" || record.relativePath.trim().length === 0) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            kind: "vault_file",
            relativePath: record.relativePath.trim(),
        };
    }
    if (record.kind === "external_open") {
        if (typeof record.absolutePath !== "string" || record.absolutePath.trim().length === 0) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        return {
            absolutePath: record.absolutePath.trim(),
            fileName: typeof record.fileName === "string" ? record.fileName : "",
            kind: "external_open",
            mimeType: typeof record.mimeType === "string" ? record.mimeType : "",
        };
    }
    if (record.kind === "plugin_handled") {
        if (
            typeof record.grantToken !== "string" ||
            typeof record.pluginId !== "string" ||
            typeof record.windowSlot !== "string" ||
            typeof record.displayPath !== "string"
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        const siblingCount =
            Number.isInteger(record.siblingCount) && /** @type {number} */ (record.siblingCount) >= 1
                ? /** @type {number} */ (record.siblingCount)
                : 1;
        const siblingIndex =
            Number.isInteger(record.siblingIndex) &&
            /** @type {number} */ (record.siblingIndex) >= 0 &&
            /** @type {number} */ (record.siblingIndex) < siblingCount
                ? /** @type {number} */ (record.siblingIndex)
                : 0;
        return {
            displayPath: record.displayPath,
            fileName: typeof record.fileName === "string" ? record.fileName : "",
            grantToken: record.grantToken,
            kind: "plugin_handled",
            mimeType: typeof record.mimeType === "string" ? record.mimeType : "",
            pluginId: record.pluginId,
            siblingCount,
            siblingIndex,
            sizeBytes: Number.isFinite(record.sizeBytes) ? /** @type {number} */ (record.sizeBytes) : 0,
            windowSlot: record.windowSlot,
        };
    }
    if (record.kind === "unhandled") {
        return { kind: "unhandled" };
    }
    throw new TransportError("invalid_response", message, transportKind);
}

/**
 * Normalizes a base64 binary payload returned by `read_system_file_grant_base64`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemFileBinary}
 */
export function normalizeSystemFileBinary(payload, transportKind) {
    const message = "Backend returned an invalid system file binary payload.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.bytesBase64 !== "string" || typeof record.fileName !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        bytesBase64: record.bytesBase64,
        fileName: record.fileName,
        mimeType:
            typeof record.mimeType === "string" && record.mimeType.length > 0
                ? record.mimeType
                : "application/octet-stream",
        sizeBytes: Number.isFinite(record.sizeBytes) ? /** @type {number} */ (record.sizeBytes) : 0,
    };
}

/**
 * Normalizes a list of OS applications returned by `plugin_system_fs_list_open_with_apps`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemAppInfo>}
 */
export function normalizeSystemAppList(payload, transportKind) {
    const rawItems = requireArray(
        payload,
        "Backend returned an invalid Open With application list.",
        transportKind
    );
    const apps = [];
    for (const item of rawItems) {
        if (typeof item === "object" && item !== null) {
            const record = /** @type {Record<string, unknown>} */ (item);
            if (typeof record.id === "string" && typeof record.name === "string") {
                apps.push({
                    id: record.id,
                    isDefault: Boolean(record.isDefault),
                    name: record.name,
                });
            }
        }
    }
    return apps;
}

/**
 * Normalizes the result returned by `plugin_system_fs_set_default_app`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemDefaultAppResult}
 */
export function normalizeSystemDefaultApp(payload, transportKind) {
    const message = "Backend returned an invalid default application result.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.id !== "string" ||
        typeof record.name !== "string" ||
        typeof record.mimeType !== "string"
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        id: record.id,
        isDefault: Boolean(record.isDefault),
        mimeType: record.mimeType,
        name: record.name,
    };
}

/**
 * Normalizes a single storage or removable device descriptor DTO.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemDeviceEntry}
 */
export function normalizeSystemDeviceEntry(payload, transportKind) {
    const message = "Backend returned an invalid system storage device entry.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.deviceId !== "string" || typeof record.label !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        availableBytes: Number.isFinite(record.availableBytes)
            ? /** @type {number} */ (record.availableBytes)
            : null,
        busType: typeof record.busType === "string" ? record.busType : "unknown",
        canEject: Boolean(record.canEject),
        canMount: Boolean(record.canMount),
        canUnmount: Boolean(record.canUnmount),
        deviceId: record.deviceId,
        freeBytes: Number.isFinite(record.freeBytes)
            ? /** @type {number} */ (record.freeBytes)
            : null,
        fsType: typeof record.fsType === "string" ? record.fsType : null,
        isMounted: Boolean(record.isMounted),
        isReadOnly: Boolean(record.isReadOnly),
        isRemovable: Boolean(record.isRemovable),
        label: record.label,
        model: typeof record.model === "string" ? record.model : null,
        mountPath: typeof record.mountPath === "string" ? record.mountPath : null,
        totalBytes: Number.isFinite(record.totalBytes)
            ? /** @type {number} */ (record.totalBytes)
            : null,
        volumeLabel: typeof record.volumeLabel === "string" ? record.volumeLabel : null,
    };
}

/**
 * Normalizes a list of storage and removable devices returned by `plugin_system_fs_list_devices`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemDeviceEntry>}
 */
export function normalizeSystemDeviceList(payload, transportKind) {
    const rawItems = requireArray(
        payload,
        "Backend returned an invalid system storage device list.",
        transportKind
    );
    return rawItems.map((entry) => normalizeSystemDeviceEntry(entry, transportKind));
}

/**
 * Normalizes disk space metadata returned by `plugin_system_fs_get_disk_space`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemDiskSpace}
 */
export function normalizeSystemDiskSpace(payload, transportKind) {
    const message = "Backend returned an invalid disk space payload.";
    const record = requireRecord(payload, message, transportKind);
    if (
        typeof record.path !== "string" ||
        !Number.isFinite(record.totalBytes) ||
        !Number.isFinite(record.freeBytes) ||
        !Number.isFinite(record.availableBytes)
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        availableBytes: /** @type {number} */ (record.availableBytes),
        freeBytes: /** @type {number} */ (record.freeBytes),
        fsType: typeof record.fsType === "string" ? record.fsType : null,
        isReadOnly: Boolean(record.isReadOnly),
        path: record.path,
        totalBytes: /** @type {number} */ (record.totalBytes),
    };
}

/**
 * Normalizes a directory listing payload returned by `plugin_system_fs_list_directory`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemDirListing}
 */
export function normalizeSystemDirListing(payload, transportKind) {
    const message = "Backend returned an invalid system directory listing.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.path !== "string" || !Array.isArray(record.entries)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        entries: normalizeSystemFsEntryList(record.entries, transportKind),
        parentPath: typeof record.parentPath === "string" ? record.parentPath : null,
        path: record.path,
        truncated: Boolean(record.truncated),
    };
}

/**
 * Normalizes a recursive folder size summary returned by `plugin_system_fs_measure_directory_size`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemDirectorySize}
 */
export function normalizeSystemDirectorySize(payload, transportKind) {
    const message = "Backend returned an invalid directory size measurement.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.path !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        directoryCount:
            Number.isFinite(record.directoryCount) &&
            /** @type {number} */ (record.directoryCount) >= 0
                ? /** @type {number} */ (record.directoryCount)
                : 0,
        fileCount:
            Number.isFinite(record.fileCount) && /** @type {number} */ (record.fileCount) >= 0
                ? /** @type {number} */ (record.fileCount)
                : 0,
        path: record.path,
        sizeOnDiskBytes:
            Number.isFinite(record.sizeOnDiskBytes) &&
            /** @type {number} */ (record.sizeOnDiskBytes) >= 0
                ? /** @type {number} */ (record.sizeOnDiskBytes)
                : null,
        symlinkCount:
            Number.isFinite(record.symlinkCount) && /** @type {number} */ (record.symlinkCount) >= 0
                ? /** @type {number} */ (record.symlinkCount)
                : 0,
        totalBytes:
            Number.isFinite(record.totalBytes) && /** @type {number} */ (record.totalBytes) >= 0
                ? /** @type {number} */ (record.totalBytes)
                : 0,
        truncated: Boolean(record.truncated),
        unreadableCount:
            Number.isFinite(record.unreadableCount) &&
            /** @type {number} */ (record.unreadableCount) >= 0
                ? /** @type {number} */ (record.unreadableCount)
                : 0,
    };
}

/**
 * Normalizes per-item outcomes returned by `moveEntries` and `copyEntries`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemFsBatchOutcome>}
 */
export function normalizeSystemFsBatchOutcomes(payload, transportKind) {
    const rawItems = requireArray(
        payload,
        "Backend returned an invalid transfer outcome list.",
        transportKind
    );
    const outcomes = [];
    for (const item of rawItems) {
        if (typeof item === "object" && item !== null) {
            const record = /** @type {Record<string, unknown>} */ (item);
            if (typeof record.sourcePath === "string" && typeof record.status === "string") {
                outcomes.push({
                    destinationPath:
                        typeof record.destinationPath === "string" ? record.destinationPath : null,
                    errorCode: typeof record.errorCode === "string" ? record.errorCode : null,
                    sourcePath: record.sourcePath,
                    status: record.status,
                });
            }
        }
    }
    return outcomes;
}

/**
 * Normalizes desktop System-FS capability flags returned by `plugin_system_fs_get_capabilities`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemFsCapabilities}
 */
export function normalizeSystemFsCapabilities(payload, transportKind) {
    const record = requireRecord(
        payload,
        "Backend returned invalid system filesystem capabilities.",
        transportKind
    );
    return {
        canChmod: Boolean(record.canChmod),
        canCompress: Boolean(record.canCompress),
        canCreateSymlink: Boolean(record.canCreateSymlink),
        canDiskSpace: Boolean(record.canDiskSpace),
        canEject: Boolean(record.canEject),
        canExtract: Boolean(record.canExtract),
        canMountDevice: Boolean(record.canMountDevice),
        canOpenTerminal: Boolean(record.canOpenTerminal),
        canOpenWith: Boolean(record.canOpenWith),
        canRead: Boolean(record.canRead),
        canReadDevices: Boolean(record.canReadDevices),
        canRecents: Boolean(record.canRecents),
        canSetDefaultApp: Boolean(record.canSetDefaultApp),
        canTrash: Boolean(record.canTrash),
        canUnmount: Boolean(record.canUnmount),
        canWatch: Boolean(record.canWatch),
        canWatchDevices: Boolean(record.canWatchDevices),
        canWrite: Boolean(record.canWrite),
        pathSeparator: record.pathSeparator === "\\" ? "\\" : "/",
        platform: typeof record.platform === "string" ? record.platform : "linux",
    };
}

/**
 * Normalizes a single OS filesystem entry DTO.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemFsEntry}
 */
export function normalizeSystemFsEntry(payload, transportKind) {
    const message = "Backend returned an invalid system filesystem entry.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.path !== "string" || typeof record.name !== "string") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        childCount: Number.isFinite(record.childCount)
            ? /** @type {number} */ (record.childCount)
            : null,
        createdAtMs: Number.isFinite(record.createdAtMs)
            ? /** @type {number} */ (record.createdAtMs)
            : null,
        extension: typeof record.extension === "string" ? record.extension : "",
        isDir: Boolean(record.isDir),
        isExecutable: Boolean(record.isExecutable),
        isHidden: Boolean(record.isHidden),
        isReadonly: Boolean(record.isReadonly),
        isSymlink: Boolean(record.isSymlink),
        mimeType: typeof record.mimeType === "string" ? record.mimeType : "",
        modifiedAtMs: Number.isFinite(record.modifiedAtMs)
            ? /** @type {number} */ (record.modifiedAtMs)
            : null,
        name: record.name,
        path: record.path,
        permissionsMode:
            Number.isInteger(record.permissionsMode) &&
            /** @type {number} */ (record.permissionsMode) >= 0 &&
            /** @type {number} */ (record.permissionsMode) <= 0o7777
                ? /** @type {number} */ (record.permissionsMode)
                : null,
        permissionsText:
            typeof record.permissionsText === "string" ? record.permissionsText : null,
        sizeBytes: Number.isFinite(record.sizeBytes) ? /** @type {number} */ (record.sizeBytes) : 0,
        symlinkTarget: typeof record.symlinkTarget === "string" ? record.symlinkTarget : null,
    };
}

/**
 * Normalizes an array of OS filesystem entry DTOs.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemFsEntry>}
 */
export function normalizeSystemFsEntryList(payload, transportKind) {
    const rawItems = requireArray(
        payload,
        "Backend returned an invalid system filesystem entry list.",
        transportKind
    );
    return rawItems.map((entry) => normalizeSystemFsEntry(entry, transportKind));
}

/**
 * Normalizes an archive extraction summary returned by `plugin_system_fs_extract_archive`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemFsExtractResult}
 */
export function normalizeSystemFsExtractResult(payload, transportKind) {
    const message = "Backend returned an invalid archive extraction summary.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.destinationPath !== "string" || !Array.isArray(record.entries)) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        destinationPath: record.destinationPath,
        entries: normalizeSystemFsEntryList(record.entries, transportKind),
        extractedDirs: Number.isFinite(record.extractedDirs)
            ? /** @type {number} */ (record.extractedDirs)
            : 0,
        extractedFiles: Number.isFinite(record.extractedFiles)
            ? /** @type {number} */ (record.extractedFiles)
            : 0,
        skippedEntries: Number.isFinite(record.skippedEntries)
            ? /** @type {number} */ (record.skippedEntries)
            : 0,
        totalBytes: Number.isFinite(record.totalBytes)
            ? /** @type {number} */ (record.totalBytes)
            : 0,
        truncated: Boolean(record.truncated),
    };
}

/**
 * Normalizes a desktop System-FS job progress event streamed over `stratomicon://system-fs-job-progress`.
 * @param {unknown} payload Raw IPC event payload.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemFsJobProgressTransportEvent}
 */
export function normalizeSystemFsJobProgress(payload, transportKind) {
    const message = "Backend delivered an invalid system filesystem job progress event.";
    const record = requireRecord(payload, message, transportKind);
    const jobId = typeof record.jobId === "string" ? record.jobId.trim() : "";
    const pluginId = typeof record.pluginId === "string" ? record.pluginId.trim() : "";
    const operation = typeof record.operation === "string" ? record.operation : "";
    const phase = typeof record.phase === "string" ? record.phase : "";
    const bytesDone =
        typeof record.bytesDone === "number" &&
        Number.isFinite(record.bytesDone) &&
        record.bytesDone >= 0
            ? record.bytesDone
            : null;
    const itemsDone =
        typeof record.itemsDone === "number" &&
        Number.isFinite(record.itemsDone) &&
        record.itemsDone >= 0
            ? record.itemsDone
            : null;
    if (
        jobId.length === 0 ||
        pluginId.length === 0 ||
        !SYSTEM_FS_JOB_OPERATIONS.has(operation) ||
        !SYSTEM_FS_JOB_PHASES.has(phase) ||
        bytesDone === null ||
        itemsDone === null
    ) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const bytesTotal =
        typeof record.bytesTotal === "number" &&
        Number.isFinite(record.bytesTotal) &&
        record.bytesTotal >= 0
            ? record.bytesTotal
            : null;
    const itemsTotal =
        typeof record.itemsTotal === "number" &&
        Number.isFinite(record.itemsTotal) &&
        record.itemsTotal >= 0
            ? record.itemsTotal
            : null;
    const indeterminate =
        typeof record.indeterminate === "boolean"
            ? record.indeterminate
            : bytesTotal === null && itemsTotal === null;
    return {
        bytesDone,
        bytesTotal,
        currentPath:
            typeof record.currentPath === "string" && record.currentPath.length > 0
                ? record.currentPath
                : null,
        errorCode:
            typeof record.errorCode === "string" && record.errorCode.length > 0
                ? record.errorCode
                : null,
        indeterminate,
        itemsDone,
        itemsTotal,
        jobId,
        operation: /** @type {SystemFsJobOperation} */ (operation),
        phase: /** @type {SystemFsJobPhase} */ (phase),
        pluginId,
    };
}

/**
 * Normalizes OS place entries returned by `plugin_system_fs_list_places`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemPlaceEntry>}
 */
export function normalizeSystemPlaceList(payload, transportKind) {
    const rawItems = requireArray(
        payload,
        "Backend returned an invalid system places list.",
        transportKind
    );
    const places = [];
    for (const item of rawItems) {
        if (typeof item === "object" && item !== null) {
            const record = /** @type {Record<string, unknown>} */ (item);
            if (
                typeof record.id === "string" &&
                typeof record.label === "string" &&
                typeof record.path === "string"
            ) {
                places.push({
                    availableBytes: Number.isFinite(record.availableBytes)
                        ? /** @type {number} */ (record.availableBytes)
                        : null,
                    busType: typeof record.busType === "string" ? record.busType : null,
                    canEject: Boolean(record.canEject),
                    canUnmount: Boolean(record.canUnmount),
                    deviceId: typeof record.deviceId === "string" ? record.deviceId : null,
                    freeBytes: Number.isFinite(record.freeBytes)
                        ? /** @type {number} */ (record.freeBytes)
                        : null,
                    fsType: typeof record.fsType === "string" ? record.fsType : null,
                    icon: typeof record.icon === "string" ? record.icon : "folder",
                    id: record.id,
                    isReadOnly: Boolean(record.isReadOnly),
                    isRemovable: Boolean(record.isRemovable),
                    kind: typeof record.kind === "string" ? record.kind : "user_dir",
                    label: record.label,
                    path: record.path,
                    totalBytes: Number.isFinite(record.totalBytes)
                        ? /** @type {number} */ (record.totalBytes)
                        : null,
                    volumeLabel: typeof record.volumeLabel === "string" ? record.volumeLabel : null,
                });
            }
        }
    }
    return places;
}

/**
 * Normalizes created OS Trash / Recycle Bin entry IDs returned by `plugin_system_fs_trash_entries`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<string>}
 */
export function normalizeSystemTrashIds(payload, transportKind) {
    const message = "Backend returned an invalid Trash ID list.";
    const rawItems = requireArray(payload, message, transportKind);
    const ids = [];
    for (const item of rawItems) {
        if (typeof item !== "string" || item.trim().length === 0) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        ids.push(item);
    }
    return ids;
}

/**
 * Normalizes OS Trash / Recycle Bin entries returned by `plugin_system_fs_list_trash`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemTrashEntry>}
 */
export function normalizeSystemTrashList(payload, transportKind) {
    const rawItems = requireArray(
        payload,
        "Backend returned an invalid Trash entry list.",
        transportKind
    );
    const entries = [];
    for (const item of rawItems) {
        if (typeof item === "object" && item !== null) {
            const record = /** @type {Record<string, unknown>} */ (item);
            if (
                typeof record.id === "string" &&
                typeof record.name === "string" &&
                typeof record.originalPath === "string"
            ) {
                entries.push({
                    deletedAtMs: Number.isFinite(record.deletedAtMs)
                        ? /** @type {number} */ (record.deletedAtMs)
                        : null,
                    id: record.id,
                    isDir: Boolean(record.isDir),
                    name: record.name,
                    originalPath: record.originalPath,
                    sizeBytes: Number.isFinite(record.sizeBytes)
                        ? /** @type {number} */ (record.sizeBytes)
                        : 0,
                    trashPath: typeof record.trashPath === "string" ? record.trashPath : record.id,
                });
            }
        }
    }
    return entries;
}
