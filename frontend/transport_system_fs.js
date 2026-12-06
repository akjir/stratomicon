// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for the desktop `context.systemFs` Tauri IPC boundary.
 */

import { TransportError } from "./transport_normalizers.js";

/**
 * Normalizes a list of OS applications returned by `plugin_system_fs_list_open_with_apps`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemAppInfo>}
 */
export function normalizeSystemAppList(payload, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid Open With application list.",
            transportKind
        );
    }
    const apps = [];
    for (const item of payload) {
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
 * Normalizes a directory listing payload returned by `plugin_system_fs_list_directory`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {SystemDirListing}
 */
export function normalizeSystemDirListing(payload, transportKind) {
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid system directory listing.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.path !== "string" || !Array.isArray(record.entries)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid system directory listing.",
            transportKind
        );
    }
    return {
        entries: normalizeSystemFsEntryList(record.entries, transportKind),
        parentPath: typeof record.parentPath === "string" ? record.parentPath : null,
        path: record.path,
        truncated: Boolean(record.truncated),
    };
}

/**
 * Normalizes per-item outcomes returned by `moveEntries` and `copyEntries`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemFsBatchOutcome>}
 */
export function normalizeSystemFsBatchOutcomes(payload, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid transfer outcome list.",
            transportKind
        );
    }
    const outcomes = [];
    for (const item of payload) {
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
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned invalid system filesystem capabilities.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    return {
        canChmod: Boolean(record.canChmod),
        canCompress: Boolean(record.canCompress),
        canOpenTerminal: Boolean(record.canOpenTerminal),
        canOpenWith: Boolean(record.canOpenWith),
        canRead: Boolean(record.canRead),
        canRecents: Boolean(record.canRecents),
        canTrash: Boolean(record.canTrash),
        canWatch: Boolean(record.canWatch),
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
    if (typeof payload !== "object" || payload === null) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid system filesystem entry.",
            transportKind
        );
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.path !== "string" || typeof record.name !== "string") {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid system filesystem entry.",
            transportKind
        );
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
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid system filesystem entry list.",
            transportKind
        );
    }
    return payload.map((entry) => normalizeSystemFsEntry(entry, transportKind));
}

/**
 * Normalizes OS place entries returned by `plugin_system_fs_list_places`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemPlaceEntry>}
 */
export function normalizeSystemPlaceList(payload, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid system places list.",
            transportKind
        );
    }
    const places = [];
    for (const item of payload) {
        if (typeof item === "object" && item !== null) {
            const record = /** @type {Record<string, unknown>} */ (item);
            if (
                typeof record.id === "string" &&
                typeof record.label === "string" &&
                typeof record.path === "string"
            ) {
                places.push({
                    icon: typeof record.icon === "string" ? record.icon : "folder",
                    id: record.id,
                    kind: typeof record.kind === "string" ? record.kind : "user_dir",
                    label: record.label,
                    path: record.path,
                });
            }
        }
    }
    return places;
}

/**
 * Normalizes OS Trash / Recycle Bin entries returned by `plugin_system_fs_list_trash`.
 * @param {unknown} payload Raw IPC response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<SystemTrashEntry>}
 */
export function normalizeSystemTrashList(payload, transportKind) {
    if (!Array.isArray(payload)) {
        throw new TransportError(
            "invalid_response",
            "Backend returned an invalid Trash entry list.",
            transportKind
        );
    }
    const entries = [];
    for (const item of payload) {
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
