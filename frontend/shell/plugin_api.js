// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-plugin frozen Tile App Shell capability API builder
 * (`shell`, `shell.fileViews`, `shell.nomViews`).
 */

import {
    extractVaultFolderPath,
    formatVaultFileSize,
    mountPluginHostView,
    renderBinaryUnsupportedView,
    renderRawTextFileView,
} from "../plugin-host/file_views.js";
import { isPluginActive } from "../plugin-host/helpers.js";
import {
    mountNomPluginElement,
    resolveBlockHandler,
    resolveEntityHandler,
    resolveInactiveBlockHandler,
    resolveInactiveEntityHandler,
} from "../plugin-host/nom_views.js";
import { isReservedShellEventTopic } from "../plugin-host/sandbox.js";
import { projectSystemFsJobProgressForPlugin } from "../plugin-host/sandbox_system_fs.js";
import { withRetainedPluginStylesheets } from "../plugin-host/style_registry.js";
import { createShellIcon } from "../shared/icons.js";
import { isPluginReadableSettingsScope } from "../shared/plugin_config_watch.js";
import { createPluginVaultWatcher } from "../shared/plugin_vault_watch.js";
import {
    normalizeContextMenuTrigger,
    resolveContextMenuItemsWithRegistry,
} from "./context_menu_resolver.js";
import { logShellDiagnostic } from "./diagnostics.js";
import {
    createRibbonActionRegistrar,
    createTopBarStatusItemRegistrar,
    createWindowSlotMounter,
} from "./plugin_registrars.js";

const CORE_EVENT_TYPE_PERMISSION_MAP = new Map([
    ["change_group_updated", "file:read"],
    ["entity_created", "file:read"],
    ["entity_deleted", "file:read"],
    ["entity_moved", "file:read"],
    ["entity_updated", "file:read"],
    ["folder_created", "file:read"],
    ["folder_deleted", "file:read"],
    ["folder_renamed", "file:read"],
    ["logs_cleared", "log:read"],
    ["logs_updated", "log:read"],
    ["sync_completed", "sync:manage"],
    ["sync_conflicts_changed", "sync:manage"],
    ["sync_conflicts_detected", "sync:manage"],
    ["sync_failed", "sync:manage"],
    ["sync_started", "sync:manage"],
    ["vault_file_changed", "file:read"],
    ["vault_file_moved", "file:read"],
    ["vault_file_tags_updated", "file:read"],
    ["vault_registry_changed", "file:read"],
]);
const CORE_TOPIC_PERMISSION_MAP = new Map([
    ["core:change_group:updated", "file:read"],
    ["core:entity:created", "file:read"],
    ["core:entity:deleted", "file:read"],
    ["core:entity:moved", "file:read"],
    ["core:entity:updated", "file:read"],
    ["core:file-tags:updated", "file:read"],
    ["core:file:changed", "file:read"],
    ["core:file:moved", "file:read"],
    ["core:folder:created", "file:read"],
    ["core:folder:deleted", "file:read"],
    ["core:folder:renamed", "file:read"],
    ["core:logs:cleared", "log:read"],
    ["core:logs:updated", "log:read"],
    ["core:sync:completed", "sync:manage"],
    ["core:sync:conflicts_changed", "sync:manage"],
    ["core:sync:conflicts_detected", "sync:manage"],
    ["core:sync:failed", "sync:manage"],
    ["core:sync:started", "sync:manage"],
    ["core:vault:registry_changed", "file:read"],
]);
/** @type {WeakMap<object, Readonly<VaultSnapshot>>} */
const FROZEN_VAULT_SNAPSHOT_CACHE = new WeakMap();
const MAX_VAULT_SNAPSHOT_FREEZE_DEPTH = 8;
const MAX_WINDOWS_PER_EXTERNAL_PLUGIN = 8;

/**
 * Builds the frozen per-plugin `context.shell` API surface with revocation, Core privilege gates,
 * entity-blind `openEntity` routing, and automatic host-tracked disposer cleanup.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @param {PluginDescriptor} plugin Verified plugin descriptor.
 * @param {Set<(() => void) & { isRevocation?: boolean }>} [registrationDisposers] Tracked disposer bucket.
 * @param {AbortSignal | null} [signal] Per-activation abort signal.
 * @returns {Readonly<ShellPluginApi>}
 */
export function createShellApiForPlugin(
    context,
    plugin,
    registrationDisposers = new Set(),
    signal = null
) {
    const {
        clipboardController,
        closeWindowById,
        commandRegistry,
        contextMenu,
        copyText,
        documentObject,
        emit,
        focusWindowById,
        getActiveEntity,
        getFocusedPluginId,
        globalObject,
        isModalOpen,
        isPluginSettingsTabActive,
        mediaLinkController = null,
        notify,
        on,
        openEntity,
        openExternalLink,
        openFileHandlerWindow,
        openSystemFile,
        openVaultFile,
        openVaultPath,
        overlayController,
        setTheme,
        setWindowActiveEntity,
        settingsController,
        spawnWindowByType,
        state,
        toggleTheme,
        triggerRebuildIndex,
        vaultController,
        workspaceStore,
    } = context;

    const pluginId = plugin.id;
    const isCore = plugin.origin === "core";
    const ownedSettingsSectionIds = new Set();
    const {
        isAlive,
        isAuthorizedInteractive,
        isSettingsTabActive,
        requireCoreShellAction,
        trackDisposer,
    } = createCapabilityGuards(
        plugin,
        registrationDisposers,
        signal,
        getFocusedPluginId,
        isModalOpen,
        isPluginSettingsTabActive
    );

    const mountWindowSlot = createWindowSlotMounter(context, plugin);
    const registerRibbonAction = createRibbonActionRegistrar(context, plugin);
    const registerTopBarStatusItem = createTopBarStatusItemRegistrar(context, pluginId);

    const hasLiveDeclaredPermission = (permission) => {
        const latestDescriptor =
            state.pluginDescriptors instanceof Map
                ? (state.pluginDescriptors.get(pluginId) ?? plugin)
                : plugin;
        const declared = Array.isArray(latestDescriptor?.permissions)
            ? latestDescriptor.permissions
            : [];
        return declared.includes(permission);
    };

    const hasLiveHostPermission = (permission) => {
        const latestDescriptor = state.pluginDescriptors?.get(pluginId) ?? plugin;
        const declared = Array.isArray(latestDescriptor?.permissions)
            ? latestDescriptor.permissions
            : [];
        if (!declared.includes(permission)) {
            return false;
        }
        if (isCore) {
            return true;
        }
        const approved = Array.isArray(latestDescriptor?.approvedHostPermissions)
            ? latestDescriptor.approvedHostPermissions
            : [];
        return approved.includes(permission);
    };
    const hasClipboardPermission = (permission) => hasLiveHostPermission(permission);

    const hasExternalUserActivation = () => {
        if (isCore) {
            return true;
        }
        const userActivation = globalObject?.navigator?.userActivation;
        return !userActivation || Boolean(userActivation.isActive);
    };

    const recordBridgeDenial = (method, reason) => {
        const collector = context.bridgeDiagnostics ?? null;
        if (!collector || typeof collector.recordDenial !== "function") {
            return;
        }
        try {
            collector.recordDenial({
                method,
                pluginId,
                reason,
                surface: isCore ? "core" : "external",
            });
        } catch {
            // Isolate diagnostics reporting errors from shell API execution.
        }
    };

    const requireInteractive = (method) => {
        if (!isAlive()) {
            return false;
        }
        if (!isAuthorizedInteractive()) {
            recordBridgeDenial(method, "not_interactive");
            return false;
        }
        return true;
    };

    const requireExternalActivation = (method) => {
        if (!hasExternalUserActivation()) {
            recordBridgeDenial(method, "missing_user_activation");
            return false;
        }
        return true;
    };

    const requirePermissionCheck = (allowed, method) => {
        if (!allowed) {
            recordBridgeDenial(method, "permission_denied");
            return false;
        }
        return true;
    };

    const hasLiveCoreLogPermission = (permission) => {
        if (!isCore || !isAlive()) {
            return false;
        }
        const latestDescriptor = state.pluginDescriptors?.get(pluginId) ?? plugin;
        return (
            latestDescriptor?.origin === "core" &&
            Array.isArray(latestDescriptor.permissions) &&
            latestDescriptor.permissions.includes(permission)
        );
    };

    const mediaApi = Object.freeze({
        getActiveSession() {
            if (!isAlive() || !mediaLinkController) {
                return null;
            }
            return mediaLinkController.getPublicActiveSessionForPlugin(pluginId);
        },
        registerSession(spec) {
            if (!isAlive() || !mediaLinkController) {
                return null;
            }
            const handle = mediaLinkController.registerSession({ isCore, pluginId }, spec);
            if (!handle) {
                return null;
            }
            const releaseSession = trackDisposer(() => handle.unregister());
            return Object.freeze({
                isActive: () => isAlive() && Boolean(handle.isActive?.()),
                sessionId: handle.sessionId,
                unregister: () => releaseSession(),
                update: (patch) => {
                    if (isAlive()) {
                        handle.update(patch);
                    }
                },
            });
        },
    });

    const clipboardCallerContext = Object.freeze({
        callerIsCore: isCore,
        callerPluginId: pluginId,
    });
    const scopedClipboardController =
        /** @type {(Omit<ShellClipboardController, "consumeCut" | "dispatchPasteToFocusedWindow" | "executeAction" | "resolvePasteMenu" | "resolvePasteMenuSync"> & { consumeCut: (consumedByPluginId?: string | null, expectedItemId?: string | null, consumeOptions?: { requireExpectedItemId?: boolean } | null) => boolean, dispatchPasteToFocusedWindow: (surfaceContext?: Record<string, any>, callerOptions?: { callerIsCore?: boolean, callerPluginId?: string | null } | null) => Promise<Readonly<ClipboardPasteResult>>, executeAction: (actionId: string, surfaceContext?: Record<string, any>, callerOptions?: { callerIsCore?: boolean, callerPluginId?: string | null } | null) => Promise<Readonly<ClipboardPasteResult>>, resolvePasteMenu: (surfaceContext?: Record<string, any>, callerOptions?: { callerIsCore?: boolean, callerPluginId?: string | null } | null) => Promise<ReadonlyArray<Readonly<ClipboardPasteMenuItem>>>, resolvePasteMenuSync: (surfaceContext?: Record<string, any>, callerOptions?: { callerIsCore?: boolean, callerPluginId?: string | null } | null) => ReadonlyArray<Readonly<ClipboardPasteMenuItem>> }) | null} */ (
            clipboardController ?? null
        );

    const clipboardApi = Object.freeze({
        clear() {
            if (!isAlive() || !scopedClipboardController) {
                return false;
            }
            if (
                !requirePermissionCheck(hasClipboardPermission("clipboard:write"), "shell.clipboard.clear") ||
                !requireInteractive("shell.clipboard.clear") ||
                !requireExternalActivation("shell.clipboard.clear")
            ) {
                return false;
            }
            return scopedClipboardController.clear();
        },
        /** @param {string | null} [expectedItemId] */
        consumeCut(expectedItemId = null) {
            if (!isAlive() || !scopedClipboardController) {
                return false;
            }
            const hasWrite = hasClipboardPermission("clipboard:write");
            const hasNonEmptyExpectedId =
                typeof expectedItemId === "string" && expectedItemId.trim().length > 0;
            if (
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.consumeCut"
                ) ||
                !requireInteractive("shell.clipboard.consumeCut") ||
                !requireExternalActivation("shell.clipboard.consumeCut")
            ) {
                return false;
            }
            if (!isCore && !hasWrite && !hasNonEmptyExpectedId) {
                recordBridgeDenial("shell.clipboard.consumeCut", "permission_denied");
                return false;
            }
            return scopedClipboardController.consumeCut(pluginId, expectedItemId, {
                requireExpectedItemId: !isCore && !hasWrite,
            });
        },
        executeAction(actionId, surfaceContext = {}) {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.executeAction"
                ) ||
                !requireInteractive("shell.clipboard.executeAction") ||
                !requireExternalActivation("shell.clipboard.executeAction")
            ) {
                return Promise.resolve(
                    Object.freeze({ accepted: false, consumeCut: false, effect: "none", message: null })
                );
            }
            return scopedClipboardController.executeAction(
                actionId,
                surfaceContext,
                clipboardCallerContext
            );
        },
        getInfo() {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.getInfo"
                )
            ) {
                return Object.freeze({
                    createdAtMs: 0,
                    effect: /** @type {"copy"} */ ("copy"),
                    hasContent: false,
                    hints: Object.freeze({}),
                    id: null,
                    itemCount: 0,
                    preview: Object.freeze({ count: 0, icon: null, label: "" }),
                    revision: 0,
                    sourceOrigin: /** @type {"internal"} */ ("internal"),
                    sourcePluginId: null,
                    sourceWindowId: null,
                    types: Object.freeze([]),
                });
            }
            return scopedClipboardController.getInfo();
        },
        getCutState() {
            const canObserveCut =
                hasClipboardPermission("clipboard:write") ||
                hasClipboardPermission("clipboard:read");
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(canObserveCut, "shell.clipboard.getCutState")
            ) {
                return Object.freeze({
                    active: false,
                    itemId: null,
                    keys: Object.freeze([]),
                    revision: 0,
                    sourceWindowId: null,
                });
            }
            return scopedClipboardController.getCutState(pluginId);
        },
        onCutStateChange(handler) {
            const canObserveCut =
                hasClipboardPermission("clipboard:write") ||
                hasClipboardPermission("clipboard:read");
            if (!isAlive() || typeof handler !== "function" || !canObserveCut) {
                return () => {};
            }
            return trackDisposer(
                on("clipboard:cut-changed", (payload) => {
                    if (
                        !isAlive() ||
                        !(
                            hasClipboardPermission("clipboard:write") ||
                            hasClipboardPermission("clipboard:read")
                        ) ||
                        payload?.sourcePluginId !== pluginId
                    ) {
                        return;
                    }
                    handler(
                        Object.freeze({
                            active: Boolean(payload.active),
                            itemId: typeof payload.itemId === "string" ? payload.itemId : null,
                            keys: Array.isArray(payload.keys)
                                ? Object.freeze([...payload.keys])
                                : Object.freeze([]),
                            revision: Number.isFinite(payload.revision) ? payload.revision : 0,
                            sourceWindowId:
                                typeof payload.sourceWindowId === "string"
                                    ? payload.sourceWindowId
                                    : null,
                        })
                    );
                })
            );
        },
        paste(surfaceContext = {}) {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.paste"
                ) ||
                !requireInteractive("shell.clipboard.paste") ||
                !requireExternalActivation("shell.clipboard.paste")
            ) {
                return Promise.resolve(
                    Object.freeze({ accepted: false, consumeCut: false, effect: "none", message: null })
                );
            }
            return scopedClipboardController.dispatchPasteToFocusedWindow(
                surfaceContext,
                clipboardCallerContext
            );
        },
        read() {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.read"
                ) ||
                !requireInteractive("shell.clipboard.read") ||
                !requireExternalActivation("shell.clipboard.read")
            ) {
                return Promise.resolve(null);
            }
            return scopedClipboardController.read(pluginId);
        },
        registerAction(spec) {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.registerAction"
                )
            ) {
                return () => {};
            }
            return trackDisposer(scopedClipboardController.registerAction(pluginId, isCore, spec));
        },
        resolvePasteMenu(surfaceContext = {}) {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.resolvePasteMenu"
                )
            ) {
                return Promise.resolve(Object.freeze([]));
            }
            return scopedClipboardController.resolvePasteMenu(
                surfaceContext,
                clipboardCallerContext
            );
        },
        resolvePasteMenuSync(surfaceContext = {}) {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.resolvePasteMenuSync"
                )
            ) {
                return Object.freeze([]);
            }
            return scopedClipboardController.resolvePasteMenuSync(
                surfaceContext,
                clipboardCallerContext
            );
        },
        syncFromOs() {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:read"),
                    "shell.clipboard.syncFromOs"
                )
            ) {
                return Promise.resolve(clipboardApi.getInfo());
            }
            return scopedClipboardController.syncFromOs();
        },
        write(spec) {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:write"),
                    "shell.clipboard.write"
                ) ||
                !requireInteractive("shell.clipboard.write") ||
                !requireExternalActivation("shell.clipboard.write")
            ) {
                return Promise.resolve(null);
            }
            const focusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            return scopedClipboardController.write(spec, {
                sourcePluginId: pluginId,
                sourceWindowId: focusedWindowId,
            });
        },
        writeImage(pngBase64) {
            if (
                !isAlive() ||
                !scopedClipboardController ||
                typeof scopedClipboardController.writeImage !== "function" ||
                !requirePermissionCheck(
                    hasClipboardPermission("clipboard:write"),
                    "shell.clipboard.writeImage"
                ) ||
                !requireInteractive("shell.clipboard.writeImage") ||
                !requireExternalActivation("shell.clipboard.writeImage")
            ) {
                return Promise.resolve(false);
            }
            return scopedClipboardController.writeImage(pngBase64);
        },
    });

    return Object.freeze({
        clearBridgeDiagnostics() {
            if (!hasLiveCoreLogPermission("log:manage")) {
                if (isAlive()) {
                    recordBridgeDenial("shell.clearBridgeDiagnostics", "permission_denied");
                }
                return false;
            }
            if (!context.bridgeDiagnostics || typeof context.bridgeDiagnostics.clear !== "function") {
                return false;
            }
            context.bridgeDiagnostics.clear();
            return true;
        },
        clipboard: clipboardApi,
        closeSettings() {
            if (!isAlive()) {
                return;
            }
            if (isCore || isSettingsTabActive()) {
                settingsController.closeSettings();
                return;
            }
            recordBridgeDenial("shell.closeSettings", "not_interactive");
        },
        closeWindow(windowId) {
            if (!isAlive() || typeof windowId !== "string") {
                return Promise.resolve(false);
            }
            const record = workspaceStore.getWindow(windowId);
            if (!record || (!isCore && record.pluginId !== pluginId)) {
                return Promise.resolve(false);
            }
            return closeWindowById(windowId);
        },
        copyText(text) {
            if (
                !requireInteractive("shell.copyText") ||
                !requirePermissionCheck(hasClipboardPermission("clipboard:write"), "shell.copyText") ||
                !requireExternalActivation("shell.copyText") ||
                typeof copyText !== "function"
            ) {
                return Promise.resolve(false);
            }
            const focusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            return copyText(text, {
                sourcePluginId: pluginId,
                sourceWindowId: focusedWindowId,
            });
        },
        createIcon: (iconName, extraClass = "") =>
            createShellIcon(documentObject, iconName, extraClass),
        emit(eventName, payload) {
            if (!isAlive()) {
                return;
            }
            if (isReservedShellEventTopic(eventName)) {
                throw new Error(
                    `Plugins may not emit reserved shell event topic ${String(eventName)}.`
                );
            }
            emit(eventName, payload);
        },
        fileViews: buildFileViewsApi(plugin, context, isAlive, isAuthorizedInteractive),
        focusWindow(windowId) {
            if (!isAlive() || typeof windowId !== "string") {
                return false;
            }
            if (!isCore && !requireInteractive("shell.focusWindow")) {
                return false;
            }
            const record = workspaceStore.getWindow(windowId);
            if (!record || (!isCore && record.pluginId !== pluginId)) {
                return false;
            }
            return focusWindowById(windowId);
        },
        getActiveEntity() {
            if (!isAlive()) {
                return null;
            }
            if (
                !isCore &&
                !requirePermissionCheck(
                    Array.isArray(plugin.permissions) && plugin.permissions.includes("file:read"),
                    "shell.getActiveEntity"
                )
            ) {
                return null;
            }
            if (typeof getActiveEntity === "function") {
                return getActiveEntity();
            }
            return state.activeEntity ? Object.freeze({ ...state.activeEntity }) : null;
        },
        getBridgeDiagnosticsSnapshot() {
            if (!hasLiveCoreLogPermission("log:read")) {
                if (isAlive()) {
                    recordBridgeDenial("shell.getBridgeDiagnosticsSnapshot", "permission_denied");
                }
                return null;
            }
            return buildAggregatedBridgeDiagnosticsSnapshot(context);
        },
        getFocusedWindowId() {
            if (!isAlive()) {
                return null;
            }
            const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            if (focusedId === null || isCore) {
                return focusedId;
            }
            const record = workspaceStore.getWindow(focusedId);
            return record?.pluginId === pluginId ? focusedId : null;
        },
        getOpenWindows() {
            if (!isAlive()) {
                return Object.freeze([]);
            }
            const all = workspaceStore.getAllWindows();
            const visible = isCore ? all : all.filter((entry) => entry.pluginId === pluginId);
            return Object.freeze(
                visible.map((entry) =>
                    Object.freeze({
                        dirty: entry.dirty,
                        icon: entry.icon,
                        pluginId: entry.pluginId,
                        title: entry.title,
                        typeId: entry.typeId,
                        windowId: entry.windowId,
                        workspaceId: entry.workspaceId,
                    })
                )
            );
        },
        getPlatformCapabilities: () =>
            state.platformCapabilities ? { ...state.platformCapabilities } : null,
        getTheme: () => state.theme,
        getVaultEpoch: () => state.activeVaultEpoch,
        getVaultSnapshot() {
            if (!isAlive()) {
                return null;
            }
            if (
                !isCore &&
                !requirePermissionCheck(
                    Array.isArray(plugin.permissions) && plugin.permissions.includes("file:read"),
                    "shell.getVaultSnapshot"
                )
            ) {
                return null;
            }
            return state.vaultSnapshot ? cloneFrozenVaultSnapshot(state.vaultSnapshot) : null;
        },
        isContextMenuOpen: () => contextMenu.isOpen(),
        isModalOpen: () => (typeof isModalOpen === "function" ? Boolean(isModalOpen()) : false),
        isNodeInContextMenu: (node) => contextMenu.containsNode(node),
        listActions(filter = {}) {
            if (!isAlive() || !commandRegistry || typeof commandRegistry.listAllActions !== "function") {
                return Object.freeze([]);
            }
            const snapshots = commandRegistry.listAllActions(filter);
            if (isCore) {
                return snapshots;
            }
            return Object.freeze(
                snapshots.filter(
                    (entry) => entry.pluginId === null || entry.pluginId === pluginId
                )
            );
        },
        media: mediaApi,
        mountWindowSlot(slotId, mountOrOptions) {
            return isAlive() ? trackDisposer(mountWindowSlot(slotId, mountOrOptions)) : () => {};
        },
        nomViews: buildNomViewsApi(context, plugin, isAlive, isAuthorizedInteractive),
        /**
         * @param {string} message
         * @param {string} [tone]
         * @param {(() => void) | null} [undoHandler]
         */
        notify(message, tone = "info", undoHandler = null) {
            if (!requireInteractive("shell.notify")) {
                return;
            }
            const safeUndoHandler =
                typeof undoHandler === "function"
                    ? () => {
                          if (!isAlive()) {
                              return;
                          }
                          try {
                              undoHandler();
                          } catch {
                              // Isolate plugin undo handler errors from the host toast click handler.
                          }
                      }
                    : null;
            notify(message, tone, safeUndoHandler);
        },
        on(eventName, handler) {
            if (!isAlive() || typeof handler !== "function") {
                return () => {};
            }
            if (eventName === "clipboard:changed") {
                if (!hasClipboardPermission("clipboard:read")) {
                    return () => {};
                }
                return trackDisposer(
                    on(eventName, (payload) => {
                        if (hasClipboardPermission("clipboard:read")) {
                            handler(payload);
                        }
                    })
                );
            }
            if (eventName === "clipboard:consumed") {
                return trackDisposer(
                    on(eventName, (payload) => {
                        if (payload && payload.sourcePluginId === pluginId) {
                            handler(payload);
                        }
                    })
                );
            }
            if (eventName === "clipboard:cut-changed") {
                const canObserveCut =
                    hasClipboardPermission("clipboard:write") ||
                    hasClipboardPermission("clipboard:read");
                if (!canObserveCut) {
                    return () => {};
                }
                return trackDisposer(
                    on(eventName, (payload) => {
                        if (
                            payload &&
                            payload.sourcePluginId === pluginId &&
                            (hasClipboardPermission("clipboard:write") ||
                                hasClipboardPermission("clipboard:read"))
                        ) {
                            handler(
                                Object.freeze({
                                    active: Boolean(payload.active),
                                    itemId: typeof payload.itemId === "string" ? payload.itemId : null,
                                    keys: Array.isArray(payload.keys)
                                        ? Object.freeze([...payload.keys])
                                        : Object.freeze([]),
                                    revision: Number.isFinite(payload.revision) ? payload.revision : 0,
                                    sourceWindowId:
                                        typeof payload.sourceWindowId === "string"
                                            ? payload.sourceWindowId
                                            : null,
                                })
                            );
                        }
                    })
                );
            }
            if (eventName === "core:fs:changed" || eventName === "core:devices:changed") {
                const requiredPermission =
                    eventName === "core:devices:changed"
                        ? "system_devices:read"
                        : "system_fs:read";
                return trackDisposer(
                    on(eventName, (envelope) => {
                        const sanitized = sanitizeHostScopedEventEnvelope(
                            envelope,
                            pluginId,
                            hasLiveHostPermission(requiredPermission)
                        );
                        if (sanitized !== null) {
                            handler(sanitized);
                        }
                    })
                );
            }
            if (eventName === "system-fs:job-progress") {
                return trackDisposer(
                    on(eventName, (payload) => {
                        if (!isAlive()) {
                            return;
                        }
                        const latestDescriptor =
                            state.pluginDescriptors instanceof Map
                                ? (state.pluginDescriptors.get(pluginId) ?? null)
                                : plugin;
                        const projected = projectSystemFsJobProgressForPlugin(
                            payload,
                            latestDescriptor
                        );
                        if (projected !== null) {
                            handler(projected);
                        }
                    })
                );
            }
            if (eventName === "core:settings:changed") {
                return trackDisposer(
                    on(eventName, (envelope) => {
                        const latestDescriptor =
                            state.pluginDescriptors instanceof Map
                                ? (state.pluginDescriptors.get(pluginId) ?? plugin)
                                : plugin;
                        const declared = Array.isArray(latestDescriptor?.permissions)
                            ? latestDescriptor.permissions
                            : [];
                        if (
                            declared.includes("settings:read") &&
                            isPluginReadableSettingsScope(
                                latestDescriptor,
                                envelope?.event?.scope
                            )
                        ) {
                            handler(envelope);
                        }
                    })
                );
            }
            if (eventName === "core:event") {
                return trackDisposer(
                    on(eventName, (envelope) => {
                        if (!isAlive()) {
                            return;
                        }
                        const eventType = envelope?.event?.type;
                        if (eventType === "settings_changed") {
                            const latestDescriptor =
                                state.pluginDescriptors instanceof Map
                                    ? (state.pluginDescriptors.get(pluginId) ?? plugin)
                                    : plugin;
                            const declared = Array.isArray(latestDescriptor?.permissions)
                                ? latestDescriptor.permissions
                                : [];
                            if (
                                declared.includes("settings:read") &&
                                isPluginReadableSettingsScope(
                                    latestDescriptor,
                                    envelope?.event?.scope
                                )
                            ) {
                                handler(envelope);
                            }
                            return;
                        }
                        if (
                            eventType === "system_fs_changed" ||
                            eventType === "system_devices_changed"
                        ) {
                            const requiredPermission =
                                eventType === "system_devices_changed"
                                    ? "system_devices:read"
                                    : "system_fs:read";
                            const sanitized = sanitizeHostScopedEventEnvelope(
                                envelope,
                                pluginId,
                                hasLiveHostPermission(requiredPermission)
                            );
                            if (sanitized !== null) {
                                handler(sanitized);
                            }
                            return;
                        }
                        if (!isCore) {
                            const requiredCorePermission =
                                typeof eventType === "string"
                                    ? (CORE_EVENT_TYPE_PERMISSION_MAP.get(eventType) ?? null)
                                    : null;
                            if (
                                requiredCorePermission !== null &&
                                !hasLiveDeclaredPermission(requiredCorePermission)
                            ) {
                                return;
                            }
                        }
                        handler(envelope);
                    })
                );
            }
            if (!isCore) {
                const requiredTopicPermission =
                    typeof eventName === "string"
                        ? (CORE_TOPIC_PERMISSION_MAP.get(eventName) ?? null)
                        : null;
                if (requiredTopicPermission !== null) {
                    if (
                        !requirePermissionCheck(
                            hasLiveDeclaredPermission(requiredTopicPermission),
                            `shell.on:${eventName}`
                        )
                    ) {
                        return () => {};
                    }
                    return trackDisposer(
                        on(eventName, (envelope) => {
                            if (!isAlive() || !hasLiveDeclaredPermission(requiredTopicPermission)) {
                                return;
                            }
                            handler(envelope);
                        })
                    );
                }
            }
            return trackDisposer(on(eventName, handler));
        },
        openContextMenu(spec) {
            if (!requireInteractive("shell.openContextMenu") || !spec || typeof spec !== "object") {
                return;
            }
            const clientX = Number.isFinite(spec.clientX) ? spec.clientX : 0;
            const clientY = Number.isFinite(spec.clientY) ? spec.clientY : 0;
            const trigger = normalizeContextMenuTrigger(spec.trigger);
            const rawPrimaryContext = Array.isArray(spec.context) ? spec.context[0] : spec.context;
            const contextKind =
                typeof rawPrimaryContext?.kind === "string" && rawPrimaryContext.kind.length > 0
                    ? rawPrimaryContext.kind
                    : null;
            const resolvedItems = resolveContextMenuItemsWithRegistry(
                commandRegistry,
                spec.context ?? null,
                {
                    includeGlobal: Boolean(spec.includeGlobal),
                    items: Array.isArray(spec.items) ? spec.items : null,
                    ownerPluginId: pluginId,
                }
            );
            contextMenu.open(clientX, clientY, resolvedItems, pluginId, trigger, contextKind);
        },
        /**
         * @param {string} entityId
         * @param {string | null} [blockId]
         * @param {{ newWindow?: boolean, placement?: string }} [openOptions]
         */
        openEntity(entityId, blockId = null, openOptions = {}) {
            if (!isAlive() || typeof entityId !== "string" || entityId.trim().length === 0) {
                return false;
            }
            if (!isCore) {
                if (
                    !requireInteractive("shell.openEntity") ||
                    !requirePermissionCheck(
                        Array.isArray(plugin.permissions) &&
                            plugin.permissions.includes("file:read"),
                        "shell.openEntity"
                    )
                ) {
                    return false;
                }
            }
            return openEntity(entityId.trim(), blockId ?? null, openOptions);
        },
        openExternalLink(kind, target, openOptions = {}) {
            if (
                !isAlive() ||
                typeof openExternalLink !== "function" ||
                (kind !== "url" && kind !== "local_path") ||
                typeof target !== "string" ||
                target.trim().length === 0
            ) {
                return Promise.resolve(false);
            }
            if (!isCore) {
                if (
                    !requireInteractive("shell.openExternalLink") ||
                    !requireExternalActivation("shell.openExternalLink")
                ) {
                    return Promise.resolve(false);
                }
            }
            const callerContext = buildExternalLinkCallerContext(state, plugin);
            return Promise.resolve(
                /** @type {(kind: LinkTargetKind, target: string, openOptions?: ShellOpenExternalLinkOptions, callerContext?: { hasOsLaunch: boolean, isCore: boolean, pluginId: string, pluginName: string }) => Promise<boolean> | boolean} */ (
                    openExternalLink
                )(kind, target.trim(), openOptions, callerContext)
            );
        },
        openFileHandlerWindow(openedFile, openOptions = {}) {
            if (!isAlive() || !isCore || typeof openFileHandlerWindow !== "function") {
                return false;
            }
            return openFileHandlerWindow(openedFile, openOptions);
        },
        openSystemFile(absolutePath, openOptions = {}) {
            if (
                !isAlive() ||
                typeof openSystemFile !== "function" ||
                typeof absolutePath !== "string" ||
                absolutePath.trim().length === 0
            ) {
                return Promise.resolve(false);
            }
            if (!requireInteractive("shell.openSystemFile")) {
                return Promise.resolve(false);
            }
            const latestDescriptor = state.pluginDescriptors?.get(pluginId) ?? plugin;
            const declared = Array.isArray(latestDescriptor?.permissions)
                ? latestDescriptor.permissions
                : [];
            const approved = Array.isArray(latestDescriptor?.approvedHostPermissions)
                ? latestDescriptor.approvedHostPermissions
                : [];
            if (
                !requirePermissionCheck(
                    declared.includes("system_fs:read") && approved.includes("system_fs:read"),
                    "shell.openSystemFile"
                )
            ) {
                return Promise.resolve(false);
            }
            const userActivation = globalObject?.navigator?.userActivation;
            const hasActiveUserActivation = !userActivation || Boolean(userActivation.isActive);
            return Promise.resolve(
                openSystemFile(latestDescriptor, absolutePath.trim(), openOptions, {
                    hasActiveUserActivation,
                })
            );
        },
        openVaultFile(relativePath, openOptions = {}) {
            if (
                !isAlive() ||
                typeof openVaultFile !== "function" ||
                typeof relativePath !== "string" ||
                relativePath.trim().length === 0
            ) {
                return Promise.resolve(false);
            }
            if (!isCore) {
                if (
                    !requireInteractive("shell.openVaultFile") ||
                    !requirePermissionCheck(
                        Array.isArray(plugin.permissions) &&
                            plugin.permissions.includes("file:read"),
                        "shell.openVaultFile"
                    )
                ) {
                    return Promise.resolve(false);
                }
            }
            return Promise.resolve(openVaultFile(relativePath.trim(), openOptions));
        },
        openSettings(tabId) {
            if (!requireInteractive("shell.openSettings")) {
                return;
            }
            if (tabId !== undefined && !isCore && !ownedSettingsSectionIds.has(tabId)) {
                recordBridgeDenial("shell.openSettings", "permission_denied");
                return;
            }
            settingsController.openSettings(tabId);
        },
        openVault(rawPath, openOptions) {
            requireCoreShellAction("openVault");
            return openVaultPath(rawPath, openOptions);
        },
        openVaultSwitcher() {
            requireCoreShellAction("openVaultSwitcher");
            vaultController.openQuickSwitcher();
        },
        rebuildIndex() {
            requireCoreShellAction("rebuildIndex");
            return triggerRebuildIndex();
        },
        refreshRibbon() {
            if (isAlive()) {
                context.renderRibbon?.();
            }
        },
        registerAction(spec) {
            if (!isAlive() || !commandRegistry) {
                return () => {};
            }
            const latestDescriptor = state.pluginDescriptors?.get(pluginId) ?? plugin;
            const registerFn =
                typeof commandRegistry.registerAction === "function"
                    ? commandRegistry.registerAction
                    : commandRegistry.registerCommand;
            return trackDisposer(
                registerFn(pluginId, spec, {
                    declaredWindowSlotIds: collectDeclaredWindowTypeIds(latestDescriptor),
                    isCore,
                    permissions: Array.isArray(latestDescriptor?.permissions)
                        ? latestDescriptor.permissions
                        : null,
                })
            );
        },
        registerCommand(spec) {
            if (!isAlive() || !commandRegistry) {
                return () => {};
            }
            const latestDescriptor = state.pluginDescriptors?.get(pluginId) ?? plugin;
            return trackDisposer(
                commandRegistry.registerCommand(pluginId, spec, {
                    declaredWindowSlotIds: collectDeclaredWindowTypeIds(latestDescriptor),
                    isCore,
                    permissions: Array.isArray(latestDescriptor?.permissions)
                        ? latestDescriptor.permissions
                        : null,
                })
            );
        },
        registerRibbonAction(spec) {
            return isAlive() ? trackDisposer(registerRibbonAction(spec)) : () => {};
        },
        registerSettingsSection(spec) {
            if (!isAlive()) {
                return () => {};
            }
            const rawId = typeof spec?.id === "string" ? spec.id.trim() : "";
            const resolvedId = rawId.length > 0 ? rawId : pluginId;
            if (isCore && Array.isArray(plugin?.uiSlots)) {
                const declaredSettingsSlots = plugin.uiSlots.filter(
                    (slot) => slot?.region === "settings"
                );
                if (
                    declaredSettingsSlots.length > 0 &&
                    !declaredSettingsSlots.some(
                        (slot) => slot.id === resolvedId || `${pluginId}:${slot.id}` === resolvedId
                    )
                ) {
                    throw new Error(
                        `Core settings section ID "${resolvedId}" is not declared in plugin.nom for ${pluginId}.`
                    );
                }
            }
            const disposeSection = settingsController.registerPluginSection(pluginId, spec, {
                isCore,
            });
            ownedSettingsSectionIds.add(resolvedId);
            return trackDisposer(() => {
                ownedSettingsSectionIds.delete(resolvedId);
                disposeSection();
            });
        },
        registerTopBarStatusItem(spec) {
            return isAlive() ? trackDisposer(registerTopBarStatusItem(spec)) : () => {};
        },
        setTheme(nextTheme) {
            requireCoreShellAction("setTheme");
            setTheme(nextTheme);
        },
        setWindowActiveEntity(windowId, entityInfo) {
            if (
                !isAlive() ||
                typeof windowId !== "string" ||
                windowId.length === 0 ||
                typeof setWindowActiveEntity !== "function"
            ) {
                return false;
            }
            if (!isCore) {
                const record = workspaceStore.getWindow(windowId);
                if (!record || record.pluginId !== pluginId) {
                    return false;
                }
            }
            return setWindowActiveEntity(windowId, entityInfo);
        },
        showConfirm(spec) {
            if (!requireInteractive("shell.showConfirm") || !overlayController) {
                return Promise.resolve(false);
            }
            return overlayController.showConfirm(spec, pluginId);
        },
        showContextMenu(clientX, clientY, items) {
            if (requireInteractive("shell.showContextMenu")) {
                contextMenu.open(clientX, clientY, items, pluginId);
            }
        },
        showDialog(spec) {
            if (!requireInteractive("shell.showDialog") || !overlayController) {
                return { close() {} };
            }
            return overlayController.showDialog(spec, pluginId);
        },
        showPopover(spec) {
            if (!requireInteractive("shell.showPopover") || !overlayController) {
                return { close() {} };
            }
            return overlayController.showPopover(spec, pluginId);
        },
        showPrompt(spec) {
            if (!requireInteractive("shell.showPrompt") || !overlayController) {
                return Promise.resolve(null);
            }
            return overlayController.showPrompt(spec, pluginId);
        },
        spawnWindow(typeId, spawnOptions = {}) {
            if (!isAlive() || typeof typeId !== "string") {
                return null;
            }
            if (!isCore && !requireInteractive("shell.spawnWindow")) {
                return null;
            }
            const typeSpec = workspaceStore.getWindowType(typeId);
            if (!typeSpec || (!isCore && typeSpec.pluginId !== pluginId)) {
                return null;
            }
            if (isCore) {
                const record = spawnWindowByType(typeId, spawnOptions);
                return record ? record.windowId : null;
            }
            const allWindows = workspaceStore.getAllWindows();
            const isFocusingExistingSingleton =
                typeSpec.singleton && allWindows.some((entry) => entry.typeId === typeId);
            const existingOwnedCount = allWindows.filter(
                (entry) => entry.pluginId === pluginId
            ).length;
            if (!isFocusingExistingSingleton && existingOwnedCount >= MAX_WINDOWS_PER_EXTERNAL_PLUGIN) {
                return null;
            }
            const sanitizedOptions = sanitizeExternalSpawnOptions(
                spawnOptions,
                pluginId,
                workspaceStore
            );
            const record = spawnWindowByType(typeId, sanitizedOptions);
            return record ? record.windowId : null;
        },
        toggleTheme() {
            requireCoreShellAction("toggleTheme");
            toggleTheme();
        },
        watchVault(optionsOrCallback, maybeCallback) {
            if (!isAlive()) {
                return () => {};
            }
            if (
                !isCore &&
                !requirePermissionCheck(hasLiveDeclaredPermission("file:read"), "shell.watchVault")
            ) {
                return () => {};
            }
            const guardedOnShellEvent = isCore
                ? on
                : (topic, listener) =>
                      on(topic, (envelope) => {
                          if (!isAlive() || !hasLiveDeclaredPermission("file:read")) {
                              return;
                          }
                          listener(envelope);
                      });
            const disposeWatch = createPluginVaultWatcher({
                getVaultEpoch: () =>
                    Number.isFinite(state.activeVaultEpoch) ? state.activeVaultEpoch : 0,
                isDisposed: () => !isAlive(),
                lifecycleSignal: signal,
                maybeCallback,
                onError: (topic, error) => {
                    logShellDiagnostic(
                        state,
                        "warn",
                        "plugin",
                        "shell.vault_watch.error",
                        {
                            error: error instanceof Error ? error.message : String(error ?? ""),
                            plugin_id: plugin.id,
                            topic,
                        },
                        null
                    );
                },
                onShellEvent: guardedOnShellEvent,
                optionsOrCallback,
            });
            return trackDisposer(disposeWatch);
        },
    });
}

/**
 * Aggregates live `plugin-bridge/1` collector metrics, workspace-state byte usage, registered
 * commands/actions/clipboard/drop targets, and active sandbox frame + `blob:` handle counts into
 * a frozen Bridge Inspector snapshot for privileged Core log consumers.
 * @param {ShellPluginManagerContext} context Shell plugin manager context.
 * @returns {Promise<Readonly<BridgeDiagnosticsSnapshot>>}
 */
async function buildAggregatedBridgeDiagnosticsSnapshot(context) {
    const baseSnapshot =
        typeof context.bridgeDiagnostics?.getSnapshot === "function"
            ? context.bridgeDiagnostics.getSnapshot()
            : Object.freeze({
                  entries: Object.freeze([]),
                  generatedAtMs: Date.now(),
                  plugins: Object.freeze([]),
                  totals: Object.freeze({
                      activeFrames: 0,
                      denialCount: 0,
                      entryCount: 0,
                      errorCount: 0,
                      inflightCount: 0,
                      maxEntries: 256,
                      moduleBlobUrls: 0,
                      pluginCount: 0,
                      rateLimitHits: 0,
                      reqPerSec: 0,
                      stateBytes: 0,
                      stateQuotaBytes: 262_144,
                      thumbnailBlobUrls: 0,
                      thumbnailPoolEntries: 0,
                      totalCalls: 0,
                  }),
              });

    const sessionStateDiag =
        typeof context.sessionStateController?.getDiagnosticsSnapshot === "function"
            ? context.sessionStateController.getDiagnosticsSnapshot()
            : {
                  perPluginQuotaBytes: 65_536,
                  plugins: new Map(),
                  totalBytes: 0,
                  totalQuotaBytes: 262_144,
              };

    /** @type {Map<string, number>} */
    const commandCountsByPlugin = new Map();
    const allActions =
        typeof context.commandRegistry?.listAllActions === "function"
            ? context.commandRegistry.listAllActions()
            : [];
    for (const action of allActions) {
        if (typeof action?.pluginId === "string" && action.pluginId.length > 0) {
            commandCountsByPlugin.set(
                action.pluginId,
                (commandCountsByPlugin.get(action.pluginId) ?? 0) + 1
            );
        }
    }

    const clipboardDiag =
        typeof context.clipboardController?.getDiagnosticsSnapshot === "function"
            ? context.clipboardController.getDiagnosticsSnapshot()
            : new Map();
    const dropDiag =
        typeof context.dataTransferBridge?.getDiagnosticsSnapshot === "function"
            ? context.dataTransferBridge.getDiagnosticsSnapshot()
            : new Map();
    const pluginManager =
        typeof context.getPluginManager === "function" ? context.getPluginManager() : null;
    const sandboxDiag =
        typeof pluginManager?.getSandboxDiagnosticsSnapshot === "function"
            ? await pluginManager.getSandboxDiagnosticsSnapshot()
            : new Map();

    /** @type {Map<string, Readonly<BridgeDiagnosticsPluginSummary>>} */
    const baseByPluginId = new Map();
    for (const entry of baseSnapshot.plugins) {
        baseByPluginId.set(entry.pluginId, entry);
    }

    /** @type {Set<string>} */
    const allPluginIds = new Set();
    if (context.state?.pluginDescriptors instanceof Map) {
        for (const [id, descriptor] of context.state.pluginDescriptors.entries()) {
            if (
                descriptor?.origin !== "core" ||
                baseByPluginId.has(id) ||
                sessionStateDiag.plugins.has(id) ||
                commandCountsByPlugin.has(id) ||
                clipboardDiag.has(id) ||
                dropDiag.has(id) ||
                sandboxDiag.has(id)
            ) {
                allPluginIds.add(id);
            }
        }
    }
    for (const mapSource of [
        baseByPluginId,
        sessionStateDiag.plugins,
        commandCountsByPlugin,
        clipboardDiag,
        dropDiag,
        sandboxDiag,
    ]) {
        for (const id of mapSource.keys()) {
            if (typeof id === "string" && id.length > 0) {
                allPluginIds.add(id);
            }
        }
    }

    let totalActiveFrames = 0;
    let totalModuleBlobUrls = 0;
    let totalThumbnailBlobUrls = 0;
    let totalThumbnailPoolEntries = 0;

    const sortedIds = [...allPluginIds].sort((left, right) => left.localeCompare(right));
    /** @type {Array<Readonly<BridgeDiagnosticsPluginSummary>>} */
    const mergedPlugins = sortedIds.map((id) => {
        const descriptor =
            context.state?.pluginDescriptors instanceof Map
                ? (context.state.pluginDescriptors.get(id) ?? null)
                : null;
        const base = baseByPluginId.get(id) ?? null;
        const sandbox = sandboxDiag.get(id) ?? null;
        const clip = clipboardDiag.get(id) ?? null;
        const drop = dropDiag.get(id) ?? null;
        const stateBytes = sessionStateDiag.plugins.get(id) ?? 0;
        const activeFrames = sandbox?.activeFrames ?? 0;
        const moduleBlobUrls = sandbox?.moduleBlobUrls ?? 0;
        const thumbnailBlobUrls = sandbox?.thumbnailBlobUrls ?? 0;
        const thumbnailPoolEntries = sandbox?.thumbnailPoolEntries ?? 0;

        totalActiveFrames += activeFrames;
        totalModuleBlobUrls += moduleBlobUrls;
        totalThumbnailBlobUrls += thumbnailBlobUrls;
        totalThumbnailPoolEntries += thumbnailPoolEntries;

        return Object.freeze({
            activeFrames,
            clipboardActions: clip?.clipboardActions ?? 0,
            clipboardTargets: clip?.clipboardTargets ?? 0,
            commands: commandCountsByPlugin.get(id) ?? 0,
            denialCount: base?.denialCount ?? 0,
            devMode: Boolean(descriptor?.devMode),
            devTrustActive: Boolean(descriptor?.devTrustActive),
            dropTargets: drop?.dropTargets ?? 0,
            errorCount: base?.errorCount ?? 0,
            inflightCount: base?.inflightCount ?? 0,
            lastActivityMs: base?.lastActivityMs ?? 0,
            maxInflight: base?.maxInflight ?? 32,
            moduleBlobUrls,
            origin: descriptor?.origin ?? base?.origin ?? "external",
            peakReqPerSec: base?.peakReqPerSec ?? 0,
            pluginId: id,
            rateLimit: base?.rateLimit ?? 120,
            rateLimitHits: base?.rateLimitHits ?? 0,
            reqPerSec: base?.reqPerSec ?? 0,
            stateBytes,
            stateQuotaBytes: sessionStateDiag.perPluginQuotaBytes,
            thumbnailBlobUrls,
            thumbnailPoolEntries,
            totalCalls: base?.totalCalls ?? 0,
        });
    });

    return Object.freeze({
        entries: baseSnapshot.entries,
        generatedAtMs: Date.now(),
        plugins: Object.freeze(mergedPlugins),
        totals: Object.freeze({
            activeFrames: totalActiveFrames,
            denialCount: baseSnapshot.totals.denialCount,
            entryCount: baseSnapshot.totals.entryCount,
            errorCount: baseSnapshot.totals.errorCount,
            inflightCount: baseSnapshot.totals.inflightCount,
            maxEntries: baseSnapshot.totals.maxEntries,
            moduleBlobUrls: totalModuleBlobUrls,
            pluginCount: mergedPlugins.length,
            rateLimitHits: baseSnapshot.totals.rateLimitHits,
            reqPerSec: baseSnapshot.totals.reqPerSec,
            stateBytes: sessionStateDiag.totalBytes,
            stateQuotaBytes: sessionStateDiag.totalQuotaBytes,
            thumbnailBlobUrls: totalThumbnailBlobUrls,
            thumbnailPoolEntries: totalThumbnailPoolEntries,
            totalCalls: baseSnapshot.totals.totalCalls,
        }),
    });
}

function buildFileViewsApi(plugin, context, isAlive, isAuthorizedInteractive) {
    const { documentObject, emit, importPluginModule, settingsController, state } = context;
    const isCore = plugin.origin === "core";
    /** @type {ShellFileViewsApi} */
    const fileViewsApi = {
        extractVaultFolderPath,
        formatVaultFileSize,
        mountPluginHostView(container, openedFile, mountOptions) {
            if (!isAuthorizedInteractive() || !isGenuineHostContainer(container, documentObject)) {
                return Promise.resolve({ dispose() {} });
            }
            const rawPluginId = openedFile?.pluginId;
            const targetPluginId = typeof rawPluginId === "string" ? rawPluginId : "";
            const targetDescriptor = state.pluginDescriptors.get(targetPluginId) ?? null;
            const hasDeclaredFileHandlers =
                Array.isArray(targetDescriptor?.fileHandlers) &&
                targetDescriptor.fileHandlers.length > 0;
            if (
                !isPluginActive(targetDescriptor) ||
                !hasDeclaredFileHandlers ||
                (!isCore && targetDescriptor.origin === "core")
            ) {
                return Promise.resolve({ dispose() {} });
            }
            const verifiedOpenedFile = buildVerifiedOpenedFileSnapshot(
                openedFile,
                targetDescriptor
            );
            const capturedEpoch = state.activeVaultEpoch;
            return mountPluginHostView(container, verifiedOpenedFile, {
                fetchAssetText: context.fetchPluginAssetText,
                getPluginDescriptor: () => state.pluginDescriptors.get(targetPluginId) ?? null,
                globalObject: context.globalObject,
                importModule: isCore
                    ? (mountOptions?.importModule ?? importPluginModule)
                    : importPluginModule,
                isCurrentEpoch: () => isAlive() && state.activeVaultEpoch === capturedEpoch,
                isModalOpen: context.isModalOpen,
                isPluginActive: (id) => isPluginActive(state.pluginDescriptors.get(id)),
                onBridgeDiagnostic: context.bridgeDiagnostics ?? null,
                onFocusFromSandbox: createEnclosingWindowFocusHandler(container, context),
                onIframeMounted: context.onSandboxIframeMounted,
                onOpenExternally: mountOptions?.onOpenExternally,
                onSandboxShortcut: context.dispatchSandboxShortcut,
                onShellEvent: context.on,
                plugin: targetDescriptor,
                transport: state.transport ?? (isCore ? mountOptions?.transport : null),
                vaultEpoch: capturedEpoch,
            });
        },
        renderBinaryUnsupportedView(container, openedFile, callbacks) {
            if (!isAlive() || !isGenuineHostContainer(container, documentObject)) {
                return;
            }
            renderBinaryUnsupportedView(container, openedFile, callbacks);
        },
        renderRawTextFileView(container, openedFile, callbacks) {
            if (!isAlive() || !isGenuineHostContainer(container, documentObject)) {
                return null;
            }
            return renderRawTextFileView(container, openedFile, callbacks);
        },
    };
    if (isCore) {
        fileViewsApi.setAlwaysOpenExternally = async (extension, enabled) => {
            if (!isAuthorizedInteractive()) {
                return [];
            }
            if (!state.transport || typeof state.transport.setFileHandler !== "function") {
                throw new Error("File handling preferences are unavailable.");
            }
            const epochBefore = state.activeVaultEpoch;
            const nextHandler = enabled ? "external" : "auto";
            const updatedHandlers = await state.transport.setFileHandler(extension, nextHandler);
            if (!isAlive() || state.disposed || state.activeVaultEpoch !== epochBefore) {
                return [];
            }
            settingsController.setFileHandlers(updatedHandlers);
            emit("file-handlers:changed", { handlers: updatedHandlers });
            return updatedHandlers;
        };
    }
    return Object.freeze(fileViewsApi);
}

function createScopedHandlerClipboardApi(
    clipboardController,
    handlerPlugin,
    isAlive,
    isAuthorizedInteractive,
    workspaceStore
) {
    const handlerPluginId = String(handlerPlugin?.id ?? "");
    const declared = new Set(
        Array.isArray(handlerPlugin?.permissions) ? handlerPlugin.permissions : []
    );
    const canRead = declared.has("clipboard:read");
    const canWrite = declared.has("clipboard:write");
    const emptyInfo = Object.freeze({
        createdAtMs: 0,
        effect: /** @type {"copy"} */ ("copy"),
        hasContent: false,
        hints: Object.freeze({}),
        id: null,
        itemCount: 0,
        preview: Object.freeze({ count: 0, icon: null, label: "" }),
        revision: 0,
        sourceOrigin: /** @type {"internal"} */ ("internal"),
        sourcePluginId: null,
        sourceWindowId: null,
        types: Object.freeze([]),
    });
    return Object.freeze({
        clear() {
            if (!isAlive() || !canWrite || !isAuthorizedInteractive()) {
                return false;
            }
            return clipboardController.clear();
        },
        /** @param {string | null} [expectedItemId] */
        consumeCut(expectedItemId = null) {
            if (!isAlive() || !canRead || !isAuthorizedInteractive()) {
                return false;
            }
            return clipboardController.consumeCut(handlerPluginId, expectedItemId);
        },
        getInfo() {
            if (!isAlive() || !canRead) {
                return emptyInfo;
            }
            return clipboardController.getInfo();
        },
        read() {
            if (!isAlive() || !canRead || !isAuthorizedInteractive()) {
                return Promise.resolve(null);
            }
            return clipboardController.read(handlerPluginId);
        },
        syncFromOs() {
            if (!isAlive() || !canRead) {
                return Promise.resolve(emptyInfo);
            }
            return clipboardController.syncFromOs();
        },
        write(spec) {
            if (!isAlive() || !canWrite || !isAuthorizedInteractive()) {
                return Promise.resolve(null);
            }
            const focusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            return clipboardController.write(spec, {
                sourcePluginId: handlerPluginId,
                sourceWindowId: focusedWindowId,
            });
        },
    });
}

function buildNomViewsApi(context, callerPlugin, isAlive, isAuthorizedInteractive) {
    const { documentObject, globalObject, importPluginModule, state } = context;
    const callerIsCore = callerPlugin.origin === "core";

    const getActivePlugins = () => state.pluginDescriptors.values();
    const isPluginActiveNow = (targetPluginId) =>
        isPluginActive(state.pluginDescriptors.get(targetPluginId));

    const mountResolvedMatch = (container, match, nomContext, mountOptions) => {
        if (
            match === null ||
            !isAuthorizedInteractive() ||
            !isGenuineHostContainer(container, documentObject)
        ) {
            return Promise.resolve(null);
        }
        if (!callerIsCore && match.plugin.origin === "core") {
            return Promise.resolve(null);
        }
        const sanitizeNomContext =
            match.plugin.origin === "core"
                ? null
                : (rawNomContext) =>
                      sanitizeExternalNomContext(rawNomContext, match.plugin, context);
        const sanitizedNomContext = sanitizeNomContext
            ? sanitizeNomContext(nomContext)
            : nomContext;
        const capturedEpoch = Number.isFinite(sanitizedNomContext?.vaultEpoch)
            ? sanitizedNomContext.vaultEpoch
            : state.activeVaultEpoch;
        const callerIsCurrent =
            typeof mountOptions?.isCurrentEpoch === "function"
                ? mountOptions.isCurrentEpoch
                : null;
        const handlerClipboard =
            context.clipboardController &&
            match.plugin.origin === "core" &&
            Array.isArray(match.plugin.permissions) &&
            (match.plugin.permissions.includes("clipboard:read") ||
                match.plugin.permissions.includes("clipboard:write"))
                ? createScopedHandlerClipboardApi(
                      context.clipboardController,
                      match.plugin,
                      () => isAlive() && isPluginActiveNow(match.plugin.id),
                      isAuthorizedInteractive,
                      context.workspaceStore
                  )
                : null;
        return mountNomPluginElement(container, match, sanitizedNomContext, {
            clipboard: handlerClipboard,
            fetchAssetText: callerIsCore
                ? (mountOptions?.fetchAssetText ?? context.fetchPluginAssetText)
                : context.fetchPluginAssetText,
            getPluginDescriptor: () => state.pluginDescriptors.get(match.plugin.id) ?? null,
            globalObject: callerIsCore ? (mountOptions?.globalObject ?? globalObject) : globalObject,
            importModule: callerIsCore
                ? (mountOptions?.importModule ?? importPluginModule)
                : importPluginModule,
            isCurrentEpoch: () =>
                isAlive() &&
                state.activeVaultEpoch === capturedEpoch &&
                (callerIsCurrent === null || Boolean(callerIsCurrent())),
            isModalOpen: context.isModalOpen,
            isPluginActive: isPluginActiveNow,
            onBridgeDiagnostic: context.bridgeDiagnostics ?? null,
            onFocusFromSandbox: createEnclosingWindowFocusHandler(container, context),
            onIframeMounted: callerIsCore
                ? (mountOptions?.onIframeMounted ?? context.onSandboxIframeMounted)
                : context.onSandboxIframeMounted,
            onSandboxShortcut: context.dispatchSandboxShortcut,
            onShellEvent: callerIsCore ? (mountOptions?.onShellEvent ?? context.on) : context.on,
            sanitizeNomContext,
            transport: state.transport ?? (callerIsCore ? mountOptions?.transport : null),
            vaultEpoch: capturedEpoch,
        });
    };

    return Object.freeze({
        mountBlockView(container, entityDirective, blockDirective, nomContext, mountOptions = {}) {
            const match = resolveBlockHandler(getActivePlugins(), entityDirective, blockDirective);
            return mountResolvedMatch(container, match, nomContext, mountOptions);
        },
        mountEntityView(container, entityDirective, nomContext, mountOptions = {}) {
            const match = resolveEntityHandler(getActivePlugins(), entityDirective);
            return mountResolvedMatch(container, match, nomContext, mountOptions);
        },
        resolveBlockHandler(entityDirective, blockDirective) {
            if (!isAlive()) {
                return null;
            }
            const match = resolveBlockHandler(getActivePlugins(), entityDirective, blockDirective);
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: /** @type {Readonly<BlockHandlerSpec>} */ (
                    freezeNomHandlerSpec(match.handler)
                ),
                matchedWildcard: match.matchedWildcard,
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
            });
        },
        resolveEntityHandler(entityDirective) {
            if (!isAlive()) {
                return null;
            }
            const match = resolveEntityHandler(getActivePlugins(), entityDirective);
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: /** @type {Readonly<EntityHandlerSpec>} */ (
                    freezeNomHandlerSpec(match.handler)
                ),
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
            });
        },
        resolveInactiveBlockHandler(entityDirective, blockDirective) {
            if (!isAlive()) {
                return null;
            }
            const match = resolveInactiveBlockHandler(
                getActivePlugins(),
                entityDirective,
                blockDirective
            );
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: freezeNomHandlerSpec(match.handler),
                matchedWildcard: match.matchedWildcard,
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
                pluginName: match.plugin.name || match.plugin.id,
                status: match.plugin.status ?? "disabled",
            });
        },
        resolveInactiveEntityHandler(entityDirective) {
            if (!isAlive()) {
                return null;
            }
            const match = resolveInactiveEntityHandler(getActivePlugins(), entityDirective);
            if (match === null) {
                return null;
            }
            return Object.freeze({
                handler: freezeNomHandlerSpec(match.handler),
                origin: match.plugin.origin,
                pluginId: match.plugin.id,
                pluginName: match.plugin.name || match.plugin.id,
                status: match.plugin.status ?? "disabled",
            });
        },
        withRetainedStylesheets(callback) {
            if (!isAlive() || typeof callback !== "function") {
                return typeof callback === "function" ? callback() : undefined;
            }
            return withRetainedPluginStylesheets(documentObject, callback);
        },
    });
}

function buildVerifiedOpenedFileSnapshot(openedFile, targetDescriptor) {
    const rawHandler = openedFile?.handler;
    const isHandlerObject = Boolean(rawHandler && typeof rawHandler === "object");
    const sourceHandler = isHandlerObject ? rawHandler : targetDescriptor.fileHandlers[0];
    const handler = Object.freeze({
        extensions: Object.freeze(
            Array.isArray(sourceHandler?.extensions) ? [...sourceHandler.extensions] : []
        ),
        mimeTypes: Object.freeze(
            Array.isArray(sourceHandler?.mimeTypes) ? [...sourceHandler.mimeTypes] : []
        ),
        mode: String(sourceHandler?.mode ?? "view"),
        priority: Number.isFinite(sourceHandler?.priority) ? sourceHandler.priority : 100,
    });
    const rawFileName = openedFile?.fileName;
    const rawRelativePath = openedFile?.relativePath;
    const rawSizeBytes = openedFile?.sizeBytes;
    const rawSyncRules = openedFile?.syncRules ?? null;
    const hasWasm = Boolean(
        targetDescriptor.wasmDeclared ||
            (typeof targetDescriptor.wasmMode === "string" && targetDescriptor.wasmMode !== "none")
    );
    const wasmEnabled = Boolean(targetDescriptor.wasmEnabled);
    return /** @type {Readonly<OpenedPluginHandledFile>} */ (
        Object.freeze({
            fileName: typeof rawFileName === "string" ? rawFileName : "",
            handler,
            hasWasm,
            kind: "plugin_handled",
            pluginId: targetDescriptor.id,
            relativePath: typeof rawRelativePath === "string" ? rawRelativePath : "",
            sizeBytes: Number.isFinite(rawSizeBytes) ? rawSizeBytes : 0,
            syncRules: rawSyncRules,
            uiEntry:
                typeof targetDescriptor.ui?.entry === "string" ? targetDescriptor.ui.entry : null,
            uiStyles:
                typeof targetDescriptor.ui?.styles === "string" ? targetDescriptor.ui.styles : null,
            uiTagName:
                typeof targetDescriptor.ui?.tagName === "string"
                    ? targetDescriptor.ui.tagName
                    : null,
            wasmEnabled,
        })
    );
}

/**
 * Deeply clones and freezes a `VaultSnapshot` so plugins cannot mutate host `state.vaultSnapshot`
 * or its nested `entities`, `files`, `folders`, and `stats` collections, caching the frozen
 * projection per snapshot reference in a module-level `WeakMap`.
 * @param {VaultSnapshot} snapshot Active shell vault snapshot.
 * @returns {Readonly<VaultSnapshot>}
 */
function cloneFrozenVaultSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") {
        return snapshot;
    }
    const cached = FROZEN_VAULT_SNAPSHOT_CACHE.get(snapshot);
    if (cached !== undefined) {
        return cached;
    }
    const frozen = /** @type {Readonly<VaultSnapshot>} */ (
        deepCloneAndFreezeValue(snapshot, 0)
    );
    FROZEN_VAULT_SNAPSHOT_CACHE.set(snapshot, frozen);
    return frozen;
}

function collectDeclaredWindowTypeIds(plugin) {
    /** @type {Set<string>} */
    const typeIds = new Set();
    const pluginId = String(plugin?.id ?? "");
    if (!Array.isArray(plugin?.uiSlots)) {
        return typeIds;
    }
    for (const slot of plugin.uiSlots) {
        if (slot?.region !== "window" || typeof slot.id !== "string" || slot.id.length === 0) {
            continue;
        }
        const qualified =
            pluginId.length > 0 && !slot.id.startsWith(`${pluginId}:`)
                ? `${pluginId}:${slot.id}`
                : slot.id;
        typeIds.add(qualified);
    }
    return typeIds;
}

function createCapabilityGuards(
    plugin,
    registrationDisposers,
    signal,
    getFocusedPluginId,
    isModalOpen,
    isPluginSettingsTabActive
) {
    const pluginId = plugin.id;
    const isCore = plugin.origin === "core";
    let revoked = false;
    const revokeCapability = () => {
        revoked = true;
    };
    /** @type {(() => void) & { isRevocation?: boolean }} */ (revokeCapability).isRevocation = true;
    registrationDisposers.add(revokeCapability);

    const isAlive = () => !revoked && !signal?.aborted;
    const isSettingsTabActive = () =>
        typeof isPluginSettingsTabActive === "function" &&
        Boolean(isPluginSettingsTabActive(pluginId));
    const isAnyModalOpen = () => typeof isModalOpen === "function" && Boolean(isModalOpen());
    const isAuthorizedInteractive = () => {
        if (!isAlive()) {
            return false;
        }
        if (isCore || isSettingsTabActive()) {
            return true;
        }
        if (isAnyModalOpen()) {
            return false;
        }
        return getFocusedPluginId() === pluginId;
    };
    const requireCoreShellAction = (actionName) => {
        if (!isAlive() || !isCore) {
            throw new Error(
                `Only verified Core plugins may invoke host shell action ${actionName}.`
            );
        }
    };
    const trackDisposer = (disposer) => {
        if (typeof disposer !== "function") {
            return () => {};
        }
        let disposed = false;
        const wrapped = () => {
            if (disposed) {
                return;
            }
            disposed = true;
            registrationDisposers.delete(wrapped);
            disposer();
        };
        registrationDisposers.add(wrapped);
        return wrapped;
    };
    return {
        isAlive,
        isAuthorizedInteractive,
        isSettingsTabActive,
        requireCoreShellAction,
        trackDisposer,
    };
}

function createEnclosingWindowFocusHandler(container, context) {
    if (typeof context.focusWindowFromSandbox !== "function") {
        return undefined;
    }
    return () => {
        const ownerWindowId =
            typeof container?.closest === "function"
                ? (/** @type {HTMLElement | null} */ (container.closest(".tile-window"))?.dataset
                      ?.windowId ?? null)
                : null;
        if (typeof ownerWindowId === "string" && ownerWindowId.length > 0) {
            context.focusWindowFromSandbox(ownerWindowId);
        }
    };
}

function deepCloneAndFreezeValue(value, depth) {
    if (value === null || typeof value !== "object" || depth > MAX_VAULT_SNAPSHOT_FREEZE_DEPTH) {
        return value;
    }
    if (Array.isArray(value)) {
        return Object.freeze(value.map((entry) => deepCloneAndFreezeValue(entry, depth + 1)));
    }
    /** @type {Record<string, unknown>} */
    const cloned = {};
    for (const [key, entryValue] of Object.entries(value)) {
        cloned[key] = deepCloneAndFreezeValue(entryValue, depth + 1);
    }
    return Object.freeze(cloned);
}

function freezeNomHandlerSpec(handler) {
    if ("appliesTo" in handler) {
        return Object.freeze({
            ...handler,
            appliesTo: Object.freeze(Array.isArray(handler.appliesTo) ? [...handler.appliesTo] : []),
        });
    }
    return Object.freeze({ ...handler });
}

function isGenuineHostContainer(container, documentObject) {
    if (!container || typeof container !== "object") {
        return false;
    }
    const candidate = /** @type {HTMLElement} */ (container);
    if (candidate.nodeType !== 1 || candidate.ownerDocument !== documentObject) {
        return false;
    }
    if (Object.hasOwn(candidate, "replaceChildren") || Object.hasOwn(candidate, "removeChild")) {
        return false;
    }
    const elementConstructor = documentObject?.defaultView?.Element;
    if (typeof elementConstructor === "function" && !(candidate instanceof elementConstructor)) {
        return false;
    }
    return true;
}

function sanitizeExternalSpawnOptions(spawnOptions, pluginId, workspaceStore) {
    if (!spawnOptions || typeof spawnOptions !== "object") {
        return {};
    }
    /** @type {Record<string, unknown>} */
    const sanitized = {};
    if (typeof spawnOptions.axis === "string") {
        sanitized.axis = spawnOptions.axis;
    }
    if (spawnOptions.drawerState && typeof spawnOptions.drawerState === "object") {
        sanitized.drawerState = { ...spawnOptions.drawerState };
    }
    if (
        spawnOptions.launchParams &&
        typeof spawnOptions.launchParams === "object" &&
        !Array.isArray(spawnOptions.launchParams)
    ) {
        try {
            const encoded = JSON.stringify(spawnOptions.launchParams);
            if (typeof encoded === "string" && encoded.length <= 16_384) {
                sanitized.launchParams = JSON.parse(encoded);
            }
        } catch {
            // Drop unserializable launchParams cleanly.
        }
    }
    if (typeof spawnOptions.placement === "string") {
        sanitized.placement = spawnOptions.placement;
    }
    if (typeof spawnOptions.targetWindowId === "string") {
        const targetRecord = workspaceStore.getWindow(spawnOptions.targetWindowId);
        if (targetRecord && targetRecord.pluginId === pluginId) {
            sanitized.targetWindowId = spawnOptions.targetWindowId;
        }
    }
    if (typeof spawnOptions.title === "string") {
        sanitized.title = spawnOptions.title;
    }
    return sanitized;
}

/**
 * Builds caller provenance for `shell.openExternalLink` from the live plugin descriptor so
 * OS-level browser/file-manager launches prompt external plugins lacking approved `os:launch`.
 * @param {ShellHostState} state Shared shell host state.
 * @param {PluginDescriptor} plugin Registered plugin descriptor.
 * @returns {{ hasOsLaunch: boolean, isCore: boolean, pluginId: string, pluginName: string }}
 */
function buildExternalLinkCallerContext(state, plugin) {
    const pluginId = String(plugin?.id ?? "");
    const latest = state.pluginDescriptors?.get(pluginId) ?? plugin;
    const isCore = latest?.origin === "core";
    const declared = Array.isArray(latest?.permissions) ? latest.permissions : [];
    const approved = Array.isArray(latest?.approvedHostPermissions)
        ? latest.approvedHostPermissions
        : [];
    const hasOsLaunch = isCore || (declared.includes("os:launch") && approved.includes("os:launch"));
    const pluginName =
        typeof latest?.name === "string" && latest.name.trim().length > 0
            ? latest.name.trim()
            : pluginId || "External plugin";
    return {
        hasOsLaunch,
        isCore,
        pluginId,
        pluginName,
    };
}

/**
 * Enforces permission and `ownerPluginId` isolation on desktop host-only `CoreEventEnvelope`s and
 * strips the internal `ownerPluginId` field before delivering to a plugin handler.
 * @param {CoreEventEnvelope | null | undefined} envelope Incoming core event envelope.
 * @param {string} pluginId Subscribing plugin identifier.
 * @param {boolean} isAuthorized Whether the subscribing plugin holds the required live host permission.
 * @returns {CoreEventEnvelope | null}
 */
function sanitizeHostScopedEventEnvelope(envelope, pluginId, isAuthorized) {
    if (!isAuthorized || !envelope || typeof envelope !== "object" || !envelope.event) {
        return null;
    }
    const ownerPluginId =
        typeof envelope.event.ownerPluginId === "string" ? envelope.event.ownerPluginId : null;
    if (ownerPluginId !== null && ownerPluginId !== pluginId) {
        return null;
    }
    const { ownerPluginId: _strippedOwner, ...sanitizedEvent } = envelope.event;
    return {
        ...envelope,
        event: sanitizedEvent,
    };
}

/**
 * Strips Core-privileged callbacks from an external `.nom` handler context and rebinds
 * `onOpenExternalLink` so external block/entity handlers cannot inherit Core OS-launch privilege.
 * @param {NomHandlerViewContext} nomContext Candidate `.nom` handler context.
 * @param {PluginDescriptor} targetPlugin Matched external `.nom` handler plugin descriptor.
 * @param {ShellPluginManagerContext} shellContext Host shell context.
 * @returns {NomHandlerViewContext}
 */
function sanitizeExternalNomContext(nomContext, targetPlugin, shellContext) {
    const stripped = stripCorePrivilegedNomCallbacks(nomContext);
    if (!stripped || typeof stripped !== "object") {
        return stripped;
    }
    if (
        typeof stripped.onOpenExternalLink !== "function" ||
        typeof shellContext.openExternalLink !== "function"
    ) {
        return stripped;
    }
    const hostOpenExternalLink =
        /** @type {(kind: LinkTargetKind, target: string, openOptions?: ShellOpenExternalLinkOptions, callerContext?: { hasOsLaunch: boolean, isCore: boolean, pluginId: string, pluginName: string }) => Promise<boolean> | boolean} */ (
            shellContext.openExternalLink
        );
    return /** @type {NomHandlerViewContext} */ ({
        ...stripped,
        onOpenExternalLink: (kind, target, openOptions = {}) =>
            hostOpenExternalLink(
                kind,
                target,
                openOptions,
                buildExternalLinkCallerContext(shellContext.state, targetPlugin)
            ),
    });
}

function stripCorePrivilegedNomCallbacks(nomContext) {
    if (
        !nomContext ||
        typeof nomContext !== "object" ||
        (!("mountChildBlock" in nomContext) &&
            !("onCopyText" in nomContext) &&
            !("onOpenPluginSettings" in nomContext) &&
            !("resolveChildBlockHandler" in nomContext) &&
            !("resolveInactiveChildBlockHandler" in nomContext))
    ) {
        return nomContext;
    }
    const {
        mountChildBlock: _strippedMountChildBlock,
        onCopyText: _strippedCopyText,
        onOpenPluginSettings: _strippedOpenPluginSettings,
        resolveChildBlockHandler: _strippedResolveChildBlockHandler,
        resolveInactiveChildBlockHandler: _strippedResolveInactiveChildBlockHandler,
        ...sanitized
    } = nomContext;
    return sanitized;
}
