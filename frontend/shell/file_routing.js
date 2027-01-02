// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Authoritative, entity-blind Tile App Shell vault file routing backed by `CoreApi::open_vault_file`
 * (`transport.openVaultFile`), honoring `Settings -> File handling` overrides, active plugin
 * `file_handler` precedence, dedicated `window_slot` Tile Windows, external OS launch, and
 * `vault_file_host` fallbacks without hardcoding any plugin ID or file type.
 */

import { TransportError, isPluginActive } from "../plugin-host/helpers.js";
import { logShellListenerError } from "./chrome_bindings.js";
import {
    extractSafeFileExtension,
    logShellDiagnostic,
    recordPendingFocusTrace,
} from "./diagnostics.js";
import { formatShellError } from "./dom.js";

/**
 * Creates the authoritative Shell file router shared by `shell.openVaultFile` and `vault_file_host`
 * handoffs (`shell.openFileHandlerWindow`).
 * @param {{
 *   emit: (eventName: string, payload?: unknown) => void,
 *   focusBreaker?: { shouldAllowFocusSwitch: (detail: { currentWindowId: string | null, targetWindowId: string | null, trigger: string }) => boolean } | null,
 *   notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void,
 *   openEntity: (entityId: string, blockId?: string | null, openOptions?: ShellOpenVaultFileOptions | Record<string, unknown>) => boolean,
 *   spawnWindowByType: (typeId: string, spawnOptions?: Record<string, unknown>) => TileWindowRecord | null,
 *   state: ShellHostState,
 *   workspaceStore: TileWorkspaceStore,
 * }} context Shell routing dependencies.
 */
export function createShellFileRouter(context) {
    const {
        emit,
        focusBreaker = null,
        notify,
        openEntity,
        spawnWindowByType,
        state,
        workspaceStore,
    } = context;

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
        const mode = normalizeOpenFileMode(openOptions?.mode);
        const openInNewWindow = Boolean(openOptions?.newWindow);
        const targetRecord = resolveOrSpawnFileHandlerWindow(
            workspaceStore,
            targetType,
            relativePath,
            {
                focusBreaker,
                launchParams: {
                    mode,
                    opened,
                    relativePath,
                    siblings,
                },
                newWindow: openInNewWindow,
                placement: openOptions?.placement ?? "auto",
                state,
                targetWindowId: openOptions?.targetWindowId,
            },
            spawnWindowByType
        );
        if (!targetRecord) {
            return false;
        }

        const payload = {
            mode,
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
            { ...openOptions, focusBreaker, state },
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
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.file_routing.external_open_failed",
                {
                    extension: extractSafeFileExtension(opened.relativePath),
                    reason: "unsupported",
                },
                message
            );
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
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.file_routing.external_open_failed",
                {
                    error: formatShellError(error),
                    extension: extractSafeFileExtension(opened.relativePath),
                },
                null
            );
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
            const entityId =
                typeof opened.detail?.file?.entity?.id === "string"
                    ? opened.detail.file.entity.id
                    : "";
            return entityId.length > 0 ? openEntity(entityId, null, openOptions) : false;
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
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.file_routing.open_vault_file_failed",
                    {
                        error: formatShellError(error),
                        extension: extractSafeFileExtension(normalizedPath),
                    },
                    null
                );
                notify(formatShellError(error), "error");
            }
            return false;
        }
    };

    /**
     * Authoritatively resolves a desktop file path requested by an active plugin holding
     * hash-pinned `system_fs:read`, delegating in-vault files to `openVaultFile`, launching
     * `external` overrides via OS opener, or opening a single-file host-brokered capability grant
     * in a supporting `file_handler.window_slot` Tile Window.
     * @param {PluginDescriptor} callerPlugin Verified active calling plugin descriptor.
     * @param {string} absolutePath Absolute desktop file path.
     * @param {ShellOpenSystemFileOptions} [openOptions] Routing options.
     * @param {{ hasActiveUserActivation?: boolean }} [securityContext] Host interaction state captured synchronously.
     * @returns {Promise<boolean>}
     */
    const openSystemFile = async (
        callerPlugin,
        absolutePath,
        openOptions = {},
        securityContext = {}
    ) => {
        if (typeof absolutePath !== "string" || absolutePath.trim().length === 0) {
            return false;
        }
        const callerId = typeof callerPlugin?.id === "string" ? callerPlugin.id.trim() : "";
        if (callerId.length === 0 || !isPluginActive(callerPlugin)) {
            return false;
        }
        const declaredPermissions = Array.isArray(callerPlugin.permissions)
            ? callerPlugin.permissions
            : [];
        const approvedHostPermissions = Array.isArray(callerPlugin.approvedHostPermissions)
            ? callerPlugin.approvedHostPermissions
            : [];
        if (
            !declaredPermissions.includes("system_fs:read") ||
            !approvedHostPermissions.includes("system_fs:read")
        ) {
            return false;
        }

        const activeTransport = state.transport;
        if (typeof activeTransport?.pluginResolveSystemFileOpen !== "function") {
            return false;
        }
        const normalizedPath = absolutePath.trim();
        const initialEpoch = state.activeVaultEpoch;
        const mimeType =
            typeof openOptions?.mimeType === "string" && openOptions.mimeType.trim().length > 0
                ? openOptions.mimeType.trim()
                : null;
        const requestedSiblings = normalizeSiblingPaths(openOptions?.siblings);
        const revokeGrantBestEffort = (grantToken) => {
            if (
                typeof grantToken === "string" &&
                grantToken.length > 0 &&
                typeof activeTransport.revokeSystemFileGrant === "function"
            ) {
                void activeTransport.revokeSystemFileGrant(grantToken).catch(() => {});
            }
        };

        /** @type {ResolvedSystemFileOpen} */
        let resolved;
        try {
            resolved = await activeTransport.pluginResolveSystemFileOpen(
                callerId,
                normalizedPath,
                mimeType,
                requestedSiblings
            );
        } catch (error) {
            if (!state.disposed && state.activeVaultEpoch === initialEpoch) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.file_routing.open_system_file_failed",
                    {
                        callerPluginId: callerId,
                        error: formatShellError(error),
                        extension: extractSafeFileExtension(normalizedPath),
                    },
                    null
                );
                notify(formatShellError(error), "error");
            }
            return false;
        }

        if (state.disposed || state.activeVaultEpoch !== initialEpoch || !resolved) {
            if (resolved?.kind === "plugin_handled") {
                revokeGrantBestEffort(resolved.grantToken);
            }
            return false;
        }

        if (resolved.kind === "vault_file") {
            return openVaultFile(resolved.relativePath, openOptions);
        }

        if (resolved.kind === "external_open") {
            const isCoreCaller = callerPlugin.origin === "core";
            if (!isCoreCaller && securityContext.hasActiveUserActivation === false) {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${callerId} requires active user interaction to open system files externally.`,
                    "shell"
                );
            }
            if (
                !declaredPermissions.includes("os:launch") ||
                !approvedHostPermissions.includes("os:launch")
            ) {
                throw new TransportError(
                    "permission_denied",
                    `Plugin ${callerId} lacks declared and approved host permission os:launch.`,
                    "shell"
                );
            }
            if (typeof activeTransport.pluginSystemFsOpenWithApp !== "function") {
                return false;
            }
            await activeTransport.pluginSystemFsOpenWithApp(callerId, resolved.absolutePath, null);
            if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                return false;
            }
            notify(`Opened ${resolved.fileName || resolved.absolutePath} externally.`, "info");
            return true;
        }

        if (resolved.kind !== "plugin_handled") {
            return false;
        }

        const targetDescriptor = state.pluginDescriptors?.get(resolved.pluginId) ?? null;
        const declaresMatchingSlot =
            targetDescriptor !== null &&
            isPluginActive(targetDescriptor) &&
            Array.isArray(targetDescriptor.fileHandlers) &&
            targetDescriptor.fileHandlers.some(
                (handler) => handler?.windowSlot === resolved.windowSlot
            );
        const targetTypeId = `${resolved.pluginId}:${resolved.windowSlot}`;
        const targetType = declaresMatchingSlot
            ? workspaceStore.getWindowType(targetTypeId)
            : null;
        if (
            !targetType ||
            targetType.pluginId !== resolved.pluginId ||
            typeof targetType.onOpenSystemFile !== "function"
        ) {
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.file_routing.handler_unavailable",
                {
                    pluginId: resolved.pluginId,
                    windowSlot: resolved.windowSlot,
                },
                null
            );
            revokeGrantBestEffort(resolved.grantToken);
            return false;
        }

        const systemFile = buildSystemFileDescriptor({
            activeTransport,
            initialEpoch,
            resolved,
            revokeGrantBestEffort,
            state,
        });

        const openInNewWindow = Boolean(openOptions?.newWindow);
        const targetRecord = spawnWindowByType(targetType.typeId, {
            launchParams: { systemFile },
            placement: openOptions?.placement ?? "auto",
            targetWindowId: openOptions?.targetWindowId,
        });
        if (!targetRecord) {
            void systemFile.revoke();
            return false;
        }

        const payload = {
            newWindow: openInNewWindow,
            systemFile,
            windowId: targetRecord.windowId,
        };
        try {
            targetType.onOpenSystemFile(payload);
        } catch (error) {
            logShellListenerError(state, "shell:open-system-file", error);
        }
        return true;
    };

    return {
        openFileHandlerWindow,
        openSystemFile,
        openVaultFile,
    };
}

/**
 * Resolves an existing window matching `hostType` (focusing it when found) or spawns a new one.
 * @param {TileWorkspaceStore} workspaceStore Active workspace store.
 * @param {{ typeId: string }} hostType Target host window type specification.
 * @param {{ focusBreaker?: { shouldAllowFocusSwitch: (detail: { currentWindowId: string | null, targetWindowId: string | null, trigger: string }) => boolean } | null, launchParams?: Record<string, unknown>, newWindow?: boolean, placement?: string, state?: ShellHostState | null, targetWindowId?: string } | null | undefined} openOptions Routing options.
 * @param {(typeId: string, spawnOptions?: Record<string, unknown>) => TileWindowRecord | null} spawnWindowByType Window spawner callback.
 * @returns {TileWindowRecord | null}
 */
export function resolveOrSpawnHostWindow(workspaceStore, hostType, openOptions, spawnWindowByType) {
    if (!openOptions?.newWindow) {
        const targetRecord = resolveExistingWindowForType(workspaceStore, hostType.typeId);
        if (targetRecord) {
            const currentWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            const focusBreaker = openOptions?.focusBreaker ?? null;
            if (
                !focusBreaker ||
                focusBreaker.shouldAllowFocusSwitch({
                    currentWindowId,
                    targetWindowId: targetRecord.windowId,
                    trigger: "file-route",
                })
            ) {
                recordPendingFocusTrace(openOptions?.state ?? null, "file-route");
                workspaceStore.focusWindow(targetRecord.windowId, { switchWorkspace: true });
            }
            return targetRecord;
        }
    }
    /** @type {Record<string, unknown>} */
    const spawnOptions = {
        placement: openOptions?.placement ?? "auto",
        targetWindowId: openOptions?.targetWindowId,
    };
    if (openOptions && "launchParams" in openOptions && openOptions.launchParams !== undefined) {
        spawnOptions.launchParams = openOptions.launchParams;
    }
    return spawnWindowByType(hostType.typeId, spawnOptions);
}

/**
 * Wraps a classified out-of-vault `plugin_handled` resolution in a frozen, epoch-guarded
 * `ShellSystemFileDescriptor` supporting bounded read, idempotent revocation, and host-brokered
 * same-folder sibling stepping without exposing host filesystem access to viewer plugins.
 * @param {{
 *   activeTransport: StratomiconTransport,
 *   initialEpoch: number,
 *   resolved: Extract<ResolvedSystemFileOpen, { kind: "plugin_handled" }>,
 *   revokeGrantBestEffort: (grantToken: string) => void,
 *   state: ShellHostState,
 * }} options Descriptor wrapper dependencies.
 * @returns {Readonly<ShellSystemFileDescriptor>}
 */
function buildSystemFileDescriptor(options) {
    const { activeTransport, initialEpoch, resolved, revokeGrantBestEffort, state } = options;
    const fileUrl =
        typeof activeTransport.resolveSystemFileUrl === "function"
            ? activeTransport.resolveSystemFileUrl(resolved.grantToken)
            : null;
    const siblingCount =
        Number.isInteger(resolved.siblingCount) && /** @type {number} */ (resolved.siblingCount) >= 1
            ? /** @type {number} */ (resolved.siblingCount)
            : 1;
    const siblingIndex =
        Number.isInteger(resolved.siblingIndex) &&
        /** @type {number} */ (resolved.siblingIndex) >= 0 &&
        /** @type {number} */ (resolved.siblingIndex) < siblingCount
            ? /** @type {number} */ (resolved.siblingIndex)
            : 0;

    let grantRevoked = false;
    const revoke = () => {
        if (grantRevoked) {
            return Promise.resolve(false);
        }
        grantRevoked = true;
        if (typeof activeTransport.revokeSystemFileGrant !== "function") {
            return Promise.resolve(false);
        }
        return activeTransport.revokeSystemFileGrant(resolved.grantToken).catch(() => false);
    };
    const probeMedia = () => {
        if (grantRevoked || state.disposed || state.activeVaultEpoch !== initialEpoch) {
            return Promise.reject(
                new TransportError(
                    "system_fs_not_found",
                    "System file grant is no longer active.",
                    activeTransport.kind ?? "shell"
                )
            );
        }
        if (typeof activeTransport.probeSystemFileGrantMedia !== "function") {
            return Promise.reject(
                new TransportError(
                    "transport_unavailable",
                    "System file media prober is unavailable.",
                    activeTransport.kind ?? "shell"
                )
            );
        }
        return activeTransport.probeSystemFileGrantMedia(resolved.grantToken);
    };
    const readBase64 = () => {
        if (grantRevoked || state.disposed || state.activeVaultEpoch !== initialEpoch) {
            return Promise.reject(
                new TransportError(
                    "system_fs_not_found",
                    "System file grant is no longer active.",
                    activeTransport.kind ?? "shell"
                )
            );
        }
        if (typeof activeTransport.readSystemFileGrantBase64 !== "function") {
            return Promise.reject(
                new TransportError(
                    "transport_unavailable",
                    "System file grant reader is unavailable.",
                    activeTransport.kind ?? "shell"
                )
            );
        }
        return activeTransport.readSystemFileGrantBase64(resolved.grantToken);
    };
    const readSystemFileGrantCompanionSubtitle =
        typeof activeTransport.readSystemFileGrantCompanionSubtitle === "function"
            ? activeTransport.readSystemFileGrantCompanionSubtitle.bind(activeTransport)
            : null;
    const readCompanionSubtitle =
        readSystemFileGrantCompanionSubtitle !== null
            ? () => {
                  if (grantRevoked || state.disposed || state.activeVaultEpoch !== initialEpoch) {
                      return Promise.resolve(null);
                  }
                  return readSystemFileGrantCompanionSubtitle(resolved.grantToken);
              }
            : null;
    const readSystemFileRange =
        typeof activeTransport.readSystemFileRange === "function"
            ? activeTransport.readSystemFileRange.bind(activeTransport)
            : null;
    const readByteRange =
        readSystemFileRange !== null
            ? /**
               * @param {number} start
               * @param {number} end
               * @param {TransportByteRangeOptions | null} [rangeOptions]
               */
              (start, end, rangeOptions = null) => {
                  if (grantRevoked || state.disposed || state.activeVaultEpoch !== initialEpoch) {
                      return Promise.resolve(null);
                  }
                  return readSystemFileRange(resolved.grantToken, start, end, rangeOptions);
              }
            : null;
    const resolveMediaUrl = () => {
        if (grantRevoked || state.disposed || state.activeVaultEpoch !== initialEpoch) {
            return null;
        }
        if (typeof activeTransport.resolveSystemMediaUrl === "function") {
            return activeTransport.resolveSystemMediaUrl(resolved.grantToken);
        }
        return fileUrl;
    };
    const stepSystemFileGrantSibling =
        typeof activeTransport.stepSystemFileGrantSibling === "function"
            ? activeTransport.stepSystemFileGrantSibling.bind(activeTransport)
            : null;
    const navigateSibling =
        stepSystemFileGrantSibling !== null
            ? async (offset) => {
                  if (
                      (offset !== -1 && offset !== 1) ||
                      grantRevoked ||
                      state.disposed ||
                      state.activeVaultEpoch !== initialEpoch
                  ) {
                      return null;
                  }
                  const nextResolved = await stepSystemFileGrantSibling(
                      resolved.grantToken,
                      offset
                  );
                  if (
                      !nextResolved ||
                      nextResolved.kind !== "plugin_handled"
                  ) {
                      return null;
                  }
                  if (
                      state.disposed ||
                      state.activeVaultEpoch !== initialEpoch ||
                      nextResolved.pluginId !== resolved.pluginId ||
                      nextResolved.windowSlot !== resolved.windowSlot
                  ) {
                      revokeGrantBestEffort(nextResolved.grantToken);
                      return null;
                  }
                  return buildSystemFileDescriptor({
                      activeTransport,
                      initialEpoch,
                      resolved: nextResolved,
                      revokeGrantBestEffort,
                      state,
                  });
              }
            : null;

    return Object.freeze({
        displayPath: resolved.displayPath,
        fileName: resolved.fileName,
        fileUrl,
        grantToken: resolved.grantToken,
        mimeType: resolved.mimeType,
        navigateSibling,
        probeMedia,
        readBase64,
        readByteRange,
        readCompanionSubtitle,
        resolveMediaUrl,
        revoke,
        siblingCount,
        siblingIndex,
        sizeBytes: resolved.sizeBytes,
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
 * Normalizes an optional file-open interaction mode (`"edit"` or default `"view"`).
 * @param {unknown} rawMode Candidate mode option.
 * @returns {"edit" | "view"}
 */
function normalizeOpenFileMode(rawMode) {
    return rawMode === "edit" ? "edit" : "view";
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
 * Resolves an existing file-handler window matched by `targetType.findWindowForVaultFile` when
 * `!options.newWindow`, or spawns a new tiled window pre-seeded with `launchParams` (single-window
 * types continue reusing their sole singleton inside `spawnWindowByType`).
 * @param {TileWorkspaceStore} workspaceStore Active workspace store.
 * @param {TileWindowTypeRegistration} targetType Target file-handler window type.
 * @param {string} relativePath Target vault-relative file path.
 * @param {{ focusBreaker?: { shouldAllowFocusSwitch: (detail: { currentWindowId: string | null, targetWindowId: string | null, trigger: string }) => boolean } | null, launchParams: Record<string, unknown>, newWindow: boolean, placement: string, state?: ShellHostState | null, targetWindowId?: string }} options Spawn options.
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
    if (!options.newWindow && typeof targetType.findWindowForVaultFile === "function") {
        const matchedId = targetType.findWindowForVaultFile(relativePath);
        if (typeof matchedId === "string" && matchedId.length > 0) {
            const matchedRecord = workspaceStore.getWindow(matchedId);
            if (matchedRecord && matchedRecord.typeId === targetType.typeId) {
                const currentWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
                const focusBreaker = options?.focusBreaker ?? null;
                if (
                    !focusBreaker ||
                    focusBreaker.shouldAllowFocusSwitch({
                        currentWindowId,
                        targetWindowId: matchedRecord.windowId,
                        trigger: "file-route",
                    })
                ) {
                    recordPendingFocusTrace(options?.state ?? null, "file-route");
                    workspaceStore.focusWindow(matchedRecord.windowId, { switchWorkspace: true });
                }
                return matchedRecord;
            }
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
