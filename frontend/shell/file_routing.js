// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Authoritative, entity-blind Tile App Shell vault file routing backed by `CoreApi::open_vault_file`
 * (`transport.openVaultFile`), honoring `Settings -> File handling` overrides, active plugin
 * `file_handler` precedence, dedicated `window_slot` Tile Windows, external OS launch, and
 * `vault_file_host` fallbacks without hardcoding any plugin ID or file type.
 */

import { isPluginActive } from "../plugin-host/helpers.js";
import { logShellListenerError } from "./chrome_bindings.js";
import { formatShellError } from "./dom.js";

/**
 * Creates the authoritative Shell file router shared by `shell.openVaultFile` and `vault_file_host`
 * handoffs (`shell.openFileHandlerWindow`).
 * @param {{
 *   emit: (eventName: string, payload?: unknown) => void,
 *   notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void,
 *   openEntity: (entityId: string, blockId?: string | null, openOptions?: ShellOpenVaultFileOptions | Record<string, unknown>) => boolean,
 *   spawnWindowByType: (typeId: string, spawnOptions?: Record<string, unknown>) => TileWindowRecord | null,
 *   state: ShellHostState,
 *   workspaceStore: TileWorkspaceStore,
 * }} context Shell routing dependencies.
 */
export function createShellFileRouter(context) {
    const { emit, notify, openEntity, spawnWindowByType, state, workspaceStore } = context;

    /**
     * Routes an already-classified `plugin_handled` vault file to the owning plugin's declared
     * `file_handler.window_slot` Tile Window when active and verified.
     * @param {OpenedPluginHandledFile} opened Classified `plugin_handled` file payload.
     * @param {ShellOpenVaultFileOptions} [openOptions] Window placement and sibling options.
     * @returns {boolean}
     */
    const openFileHandlerWindow = (opened, openOptions = {}) => {
        const relativePath =
            typeof opened?.relativePath === "string" ? opened.relativePath.trim() : "";
        const pluginId = typeof opened?.pluginId === "string" ? opened.pluginId.trim() : "";
        const windowSlot =
            typeof opened?.handler?.windowSlot === "string"
                ? opened.handler.windowSlot.trim()
                : "";
        if (
            opened?.kind !== "plugin_handled" ||
            relativePath.length === 0 ||
            pluginId.length === 0 ||
            windowSlot.length === 0
        ) {
            return false;
        }

        const descriptor = state.pluginDescriptors?.get(pluginId) ?? null;
        if (!descriptor || !isPluginActive(descriptor)) {
            return false;
        }
        const declaresMatchingSlot =
            Array.isArray(descriptor.fileHandlers) &&
            descriptor.fileHandlers.some((handler) => handler?.windowSlot === windowSlot);
        if (!declaresMatchingSlot) {
            return false;
        }

        const targetTypeId = `${pluginId}:${windowSlot}`;
        const targetType = workspaceStore.getWindowType(targetTypeId);
        if (!targetType || targetType.pluginId !== pluginId) {
            return false;
        }

        const siblings = normalizeSiblingPaths(openOptions?.siblings);
        const openInNewWindow = Boolean(openOptions?.newWindow);
        const targetRecord = resolveOrSpawnFileHandlerWindow(
            workspaceStore,
            targetType,
            relativePath,
            {
                launchParams: {
                    opened,
                    relativePath,
                    siblings,
                },
                newWindow: openInNewWindow,
                placement: openOptions?.placement ?? "auto",
                targetWindowId: openOptions?.targetWindowId,
            },
            spawnWindowByType
        );
        if (!targetRecord) {
            return false;
        }

        const payload = {
            newWindow: openInNewWindow,
            opened,
            relativePath,
            siblings,
            windowId: targetRecord.windowId,
        };
        if (typeof targetType.onOpenVaultFile === "function") {
            try {
                targetType.onOpenVaultFile(payload);
            } catch (error) {
                logShellListenerError(state, "shell:open-vault-file", error);
            }
        }
        emit("shell:open-vault-file", payload);
        return true;
    };

    /**
     * Routes `relativePath` (and optional pre-resolved `opened` payload) to the registered
     * `vault_file_host` window type (such as `app-docs:documents`).
     * @param {string} relativePath Vault-relative path.
     * @param {(OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null} opened Optional pre-resolved backend payload.
     * @param {ShellOpenVaultFileOptions} [openOptions] Window placement options.
     * @returns {boolean}
     */
    const routeToVaultFileHost = (relativePath, opened, openOptions = {}) => {
        const hostType = workspaceStore.findVaultFileHostWindowType();
        if (!hostType) {
            return false;
        }
        const targetRecord = resolveOrSpawnHostWindow(
            workspaceStore,
            hostType,
            openOptions,
            spawnWindowByType
        );
        if (!targetRecord) {
            return false;
        }
        const payload = {
            newWindow: Boolean(openOptions?.newWindow),
            opened: opened ?? null,
            relativePath,
            windowId: targetRecord.windowId,
        };
        if (typeof hostType.onOpenVaultFile === "function") {
            try {
                hostType.onOpenVaultFile(payload);
            } catch (error) {
                logShellListenerError(state, "shell:open-vault-file", error);
            }
        }
        emit("shell:open-vault-file", payload);
        return true;
    };

    /**
     * Launches an `external_open` file via the OS external opener without focusing `vault_file_host`,
     * falling back to a `binary_unsupported` view only when external launch fails.
     * @param {OpenedExternalOpenFile} opened Classified `external_open` file payload.
     * @param {ShellOpenVaultFileOptions} openOptions Routing options.
     * @param {number} initialEpoch Vault epoch captured before async launch.
     * @returns {Promise<boolean>}
     */
    const launchExternalVaultFile = async (opened, openOptions, initialEpoch) => {
        const activeTransport = state.transport;
        if (typeof activeTransport?.openFileExternally !== "function") {
            const message = "Opening files externally is unavailable in this environment.";
            notify(message, "error");
            return routeToVaultFileHost(
                opened.relativePath,
                buildExternalFallbackFile(opened),
                openOptions
            );
        }
        try {
            await activeTransport.openFileExternally(opened.relativePath);
            if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                return false;
            }
            notify(`Opened ${opened.fileName || opened.relativePath} externally.`, "info");
            return true;
        } catch (error) {
            if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                return false;
            }
            notify(formatShellError(error), "error");
            return routeToVaultFileHost(
                opened.relativePath,
                buildExternalFallbackFile(opened),
                openOptions
            );
        }
    };

    /**
     * Dispatches a classified `OpenedVaultFile` payload returned by `transport.openVaultFile`.
     * @param {OpenedVaultFile} opened Classified backend vault file payload.
     * @param {ShellOpenVaultFileOptions} openOptions Routing options.
     * @param {number} initialEpoch Vault epoch captured when the open started.
     * @returns {Promise<boolean>}
     */
    const dispatchOpenedVaultFile = async (opened, openOptions, initialEpoch) => {
        if (!opened || typeof opened.kind !== "string") {
            return false;
        }
        if (opened.kind === "nom_entity") {
            return openEntity(opened.detail.file.entity.id, null, openOptions);
        }
        if (opened.kind === "external_open") {
            return launchExternalVaultFile(opened, openOptions, initialEpoch);
        }
        if (opened.kind === "plugin_handled") {
            if (
                typeof opened.handler?.windowSlot === "string" &&
                opened.handler.windowSlot.length > 0 &&
                openFileHandlerWindow(opened, openOptions)
            ) {
                return true;
            }
            return routeToVaultFileHost(opened.relativePath, opened, openOptions);
        }
        return routeToVaultFileHost(opened.relativePath, opened, openOptions);
    };

    /**
     * Authoritatively resolves `relativePath` through `CoreApi::open_vault_file` and routes it to
     * the winning file handler (`window_slot` Tile Window, inline `vault_file_host`, OS external
     * opener, or `.nom`/text/binary fallback).
     * @param {string} relativePath Vault-relative file path.
     * @param {ShellOpenVaultFileOptions} [openOptions] Routing options.
     * @returns {Promise<boolean>}
     */
    const openVaultFile = async (relativePath, openOptions = {}) => {
        if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
            return false;
        }
        const normalizedPath = relativePath.trim();
        const activeTransport = state.transport;
        if (typeof activeTransport?.openVaultFile !== "function") {
            return routeToVaultFileHost(normalizedPath, null, openOptions);
        }

        const initialEpoch = state.activeVaultEpoch;
        const mimeType =
            typeof openOptions?.mimeType === "string" && openOptions.mimeType.trim().length > 0
                ? openOptions.mimeType.trim()
                : null;
        try {
            const opened = await activeTransport.openVaultFile(normalizedPath, mimeType);
            if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                return false;
            }
            return await dispatchOpenedVaultFile(opened, openOptions, initialEpoch);
        } catch (error) {
            if (!state.disposed && state.activeVaultEpoch === initialEpoch) {
                notify(formatShellError(error), "error");
            }
            return false;
        }
    };

    return {
        openFileHandlerWindow,
        openVaultFile,
    };
}

/**
 * Resolves an existing window matching `hostType` (focusing it when found) or spawns a new one.
 * @param {TileWorkspaceStore} workspaceStore Active workspace store.
 * @param {{ typeId: string }} hostType Target host window type specification.
 * @param {{ newWindow?: boolean, placement?: string, targetWindowId?: string } | null | undefined} openOptions Routing options.
 * @param {(typeId: string, spawnOptions?: Record<string, unknown>) => TileWindowRecord | null} spawnWindowByType Window spawner callback.
 * @returns {TileWindowRecord | null}
 */
export function resolveOrSpawnHostWindow(workspaceStore, hostType, openOptions, spawnWindowByType) {
    const openInNewWindow = Boolean(openOptions?.newWindow);
    /** @type {TileWindowRecord | null} */
    let targetRecord = null;
    if (!openInNewWindow) {
        const activeWorkspace = workspaceStore.getActiveWorkspace();
        const focused = activeWorkspace?.focusedWindowId
            ? workspaceStore.getWindow(activeWorkspace.focusedWindowId)
            : null;
        if (focused?.typeId === hostType.typeId) {
            targetRecord = focused;
        } else {
            targetRecord =
                workspaceStore
                    .getWorkspaceWindows(workspaceStore.getActiveWorkspaceId())
                    .find((entry) => entry.typeId === hostType.typeId) ??
                workspaceStore.getAllWindows().find((entry) => entry.typeId === hostType.typeId) ??
                null;
        }
    }
    if (targetRecord) {
        workspaceStore.focusWindow(targetRecord.windowId, { switchWorkspace: true });
        return targetRecord;
    }
    return spawnWindowByType(hostType.typeId, {
        placement: openOptions?.placement ?? "auto",
        targetWindowId: openOptions?.targetWindowId,
    });
}

/**
 * Converts an `external_open` payload into a `binary_unsupported` fallback descriptor when OS launch fails.
 * @param {OpenedExternalOpenFile} opened Original external-open descriptor.
 * @returns {OpenedBinaryUnsupportedFile & { alwaysOpenExternally: boolean }}
 */
function buildExternalFallbackFile(opened) {
    return {
        alwaysOpenExternally: true,
        detectedType: opened.detectedType || "Binary data",
        extension: opened.extension ?? null,
        fileName: opened.fileName || opened.relativePath,
        folderPath: opened.folderPath ?? "",
        isKnownExtension: Boolean(opened.extension),
        kind: "binary_unsupported",
        relativePath: opened.relativePath,
        sizeBytes: opened.sizeBytes,
        syncRules: opened.syncRules ?? {
            pluginId: null,
            rules: {
                memoryAuthority: "disk",
                onConflict: "conflict_copy",
                strategy: "last_write_wins",
                watchExternalChanges: "reload",
            },
        },
    };
}

/**
 * Normalizes an optional array of sibling vault file paths.
 * @param {unknown} rawSiblings Candidate sibling path list.
 * @returns {Array<string> | null}
 */
function normalizeSiblingPaths(rawSiblings) {
    if (!Array.isArray(rawSiblings)) {
        return null;
    }
    const filtered = rawSiblings
        .filter((entry) => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim());
    return filtered.length > 0 ? filtered : null;
}

/**
 * Resolves an existing file-handler window (preferring a window already displaying `relativePath`)
 * or spawns a new tiled window pre-seeded with `launchParams`.
 * @param {TileWorkspaceStore} workspaceStore Active workspace store.
 * @param {TileWindowTypeRegistration} targetType Target file-handler window type.
 * @param {string} relativePath Target vault-relative file path.
 * @param {{ launchParams: Record<string, unknown>, newWindow: boolean, placement: string, targetWindowId?: string }} options Spawn options.
 * @param {(typeId: string, spawnOptions?: Record<string, unknown>) => TileWindowRecord | null} spawnWindowByType Window spawner callback.
 * @returns {TileWindowRecord | null}
 */
function resolveOrSpawnFileHandlerWindow(
    workspaceStore,
    targetType,
    relativePath,
    options,
    spawnWindowByType
) {
    if (!options.newWindow) {
        if (typeof targetType.findWindowForVaultFile === "function") {
            const matchedId = targetType.findWindowForVaultFile(relativePath);
            if (typeof matchedId === "string" && matchedId.length > 0) {
                const matchedRecord = workspaceStore.getWindow(matchedId);
                if (matchedRecord && matchedRecord.typeId === targetType.typeId) {
                    workspaceStore.focusWindow(matchedRecord.windowId, { switchWorkspace: true });
                    return matchedRecord;
                }
            }
        }
        const existingRecord = resolveExistingWindowForType(workspaceStore, targetType.typeId);
        if (existingRecord) {
            workspaceStore.focusWindow(existingRecord.windowId, { switchWorkspace: true });
            return existingRecord;
        }
    }
    return spawnWindowByType(targetType.typeId, {
        launchParams: options.launchParams,
        placement: options.placement,
        targetWindowId: options.targetWindowId,
    });
}

/**
 * Returns the focused, active-workspace, or any open window matching `typeId`.
 * @param {TileWorkspaceStore} workspaceStore Active workspace store.
 * @param {string} typeId Registered window type identifier.
 * @returns {TileWindowRecord | null}
 */
function resolveExistingWindowForType(workspaceStore, typeId) {
    const activeWorkspace = workspaceStore.getActiveWorkspace();
    const focused = activeWorkspace?.focusedWindowId
        ? workspaceStore.getWindow(activeWorkspace.focusedWindowId)
        : null;
    if (focused?.typeId === typeId) {
        return focused;
    }
    return (
        workspaceStore
            .getWorkspaceWindows(workspaceStore.getActiveWorkspaceId())
            .find((entry) => entry.typeId === typeId) ??
        workspaceStore.getAllWindows().find((entry) => entry.typeId === typeId) ??
        null
    );
}
