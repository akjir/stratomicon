// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core event stream dispatcher, config snapshot applier, and resync controller for the App Shell.
 */

import { deriveExternalPluginsPath, formatShellError } from "./shell_dom.js";

const CORE_EVENT_TOPIC_MAP = new Map([
    ["config_changed", "core:config:changed"],
    ["entity_created", "core:entity:created"],
    ["entity_deleted", "core:entity:deleted"],
    ["entity_moved", "core:entity:moved"],
    ["entity_updated", "core:entity:updated"],
    ["folder_created", "core:folder:created"],
    ["folder_deleted", "core:folder:deleted"],
    ["folder_renamed", "core:folder:renamed"],
    ["index_rebuilt", "core:index:rebuilt"],
    ["logs_cleared", "core:logs:cleared"],
    ["logs_updated", "core:logs:updated"],
    ["plugins_changed", "core:plugins:changed"],
    ["resync_required", "core:resync"],
    ["system_fs_changed", "core:fs:changed"],
    ["vault_closed", "core:vault:closed"],
    ["vault_closing", "core:vault:closing"],
    ["vault_file_changed", "core:file:changed"],
    ["vault_file_moved", "core:file:moved"],
    ["vault_opened", "core:vault:opened"],
    ["vault_registry_changed", "core:vault:registry_changed"],
]);

/**
 * Creates the core event, config reconciliation, and vault hydration controller.
 * @param {{ emit: (eventName: string, payload?: unknown) => void, emitAsync: (eventName: string, payload?: unknown) => Promise<void>, isCompactViewport?: () => boolean, pluginManager: { reconcileUiPlugins: (plugins: Array<PluginDescriptor>) => Promise<void>, trimLazyPluginRuntimes?: () => void, unloadExternalUiPlugins: () => void }, refreshWindowState: () => Promise<WindowState>, sessionStateController?: { captureAndFlushAll: () => Promise<boolean>, clearVaultContext: () => void, isEnabled: () => boolean, prepareForOpenVault: () => Promise<void>, restoreAllPendingPlugins: () => Promise<void>, setEnabled: (enabled: boolean) => void }, setPanelOpen: (side: "left" | "right", isOpen: boolean, panelOptions?: { persist?: boolean }) => void, setStatus: (message: string, tone?: string) => void, setTheme: (theme: string) => void, settingsController: ShellSettingsController, state: ShellHostState, vaultController: ShellVaultController }} options Event controller dependencies.
 * @returns {{ applyConfigSnapshotToShell: (config: ConfigSnapshot | null | undefined) => void, handleCoreEvent: (envelope: CoreEventEnvelope) => void, handleCoreResync: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalConfigChanged: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalPluginsChanged: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalVaultOpened: (envelope: CoreEventEnvelope) => Promise<void>, hydrateOpenVaultSnapshot: (vaultPath: string, stats: IndexStats | null) => Promise<VaultSnapshot | null> }}
 */
export function createShellEventController(options) {
    const {
        emit,
        emitAsync,
        isCompactViewport,
        pluginManager,
        refreshWindowState,
        sessionStateController,
        setPanelOpen,
        setStatus,
        setTheme,
        settingsController,
        state,
        vaultController,
    } = options;

    const clearOpenVaultState = () => {
        sessionStateController?.clearVaultContext();
        pluginManager.unloadExternalUiPlugins();
        pluginManager.trimLazyPluginRuntimes?.();
        state.vaultSnapshot = null;
        vaultController.setVaultPath(null);
        settingsController.setExternalPluginsPath(null);
        settingsController.setRestoreWorkspaceState?.(state.restoreWorkspaceState, false);
    };

    const applyConfigSnapshotToShell = (config, applyOptions = {}) => {
        if (!config || typeof config !== "object") {
            return;
        }
        const savedTheme = config?.modules?.global?.theme;
        if ((savedTheme === "light" || savedTheme === "dark") && savedTheme !== state.theme) {
            setTheme(savedTheme);
        }
        const savedLanguage = config?.modules?.global?.language;
        if (typeof savedLanguage === "string" && savedLanguage.length > 0) {
            vaultController.setLanguage(savedLanguage);
        }
        const appConfiguration = config?.modules?.app;
        const compactViewport = typeof isCompactViewport === "function" && isCompactViewport();
        if (!compactViewport && typeof appConfiguration?.left_panel_open === "boolean") {
            setPanelOpen("left", appConfiguration.left_panel_open, { persist: false });
        }
        if (!compactViewport && typeof appConfiguration?.right_panel_open === "boolean") {
            setPanelOpen("right", appConfiguration.right_panel_open, { persist: false });
        }
        if (typeof appConfiguration?.restore_workspace_state === "boolean") {
            const previousEnabled =
                sessionStateController?.isEnabled() ?? state.restoreWorkspaceState;
            const nextEnabled = appConfiguration.restore_workspace_state;
            state.restoreWorkspaceState = nextEnabled;
            sessionStateController?.setEnabled(nextEnabled);
            settingsController.setRestoreWorkspaceState?.(
                nextEnabled,
                state.vaultSnapshot !== null
            );
            if (
                applyOptions.captureOnEnable &&
                !previousEnabled &&
                nextEnabled &&
                state.vaultSnapshot !== null
            ) {
                void sessionStateController?.captureAndFlushAll();
            }
        }
        const pluginsConfiguration = config?.modules?.plugins;
        if (pluginsConfiguration && typeof pluginsConfiguration === "object") {
            settingsController.setPluginPolicy({
                allowExternalPlugins:
                    typeof pluginsConfiguration.allow_external === "boolean"
                        ? pluginsConfiguration.allow_external
                        : undefined,
                globalWasmEnabled:
                    typeof pluginsConfiguration.wasm_enabled === "boolean"
                        ? pluginsConfiguration.wasm_enabled
                        : undefined,
            });
        }
    };

    const hydrateOpenVaultSnapshot = async (vaultPath, stats) => {
        if (!state.transport || typeof vaultPath !== "string" || vaultPath.length === 0) {
            return null;
        }
        const [entities, files, folders] = await Promise.all([
            typeof state.transport.listEntities === "function"
                ? state.transport.listEntities({})
                : Promise.resolve([]),
            typeof state.transport.listVaultFiles === "function"
                ? state.transport.listVaultFiles()
                : Promise.resolve([]),
            typeof state.transport.listFolders === "function"
                ? state.transport.listFolders()
                : Promise.resolve([]),
        ]);
        const hydratedSnapshot = {
            entities,
            files,
            folders,
            stats: stats ?? null,
            vaultPath,
        };
        state.vaultSnapshot = hydratedSnapshot;
        if (typeof state.transport.getConfig === "function") {
            try {
                const config = await state.transport.getConfig();
                applyConfigSnapshotToShell(config);
            } catch {
                // Keep existing config snapshot on transient config fetch error.
            }
        }
        vaultController.setVaultPath(vaultPath);
        settingsController.setExternalPluginsPath(deriveExternalPluginsPath(vaultPath));
        await sessionStateController?.prepareForOpenVault();
        await emitAsync("vault:opened", hydratedSnapshot);
        await sessionStateController?.restoreAllPendingPlugins();
        setStatus(`Opened vault at ${vaultPath}.`, "info");
        return hydratedSnapshot;
    };

    const handleExternalVaultOpened = async (envelope) => {
        const openedPath =
            typeof envelope.event?.vaultPath === "string" ? envelope.event.vaultPath : null;
        const plugins = await settingsController.refreshPluginsList();
        await settingsController.refreshFileHandlers();
        await pluginManager.reconcileUiPlugins(plugins);
        await vaultController.refreshVaults();
        if (
            openedPath === null ||
            state.openingVaultPath === openedPath ||
            state.vaultSnapshot?.vaultPath === openedPath
        ) {
            return;
        }
        try {
            const hydrated = await hydrateOpenVaultSnapshot(
                openedPath,
                envelope.event?.stats ?? null
            );
            if (hydrated !== null) {
                vaultController.closeVaultManager();
            }
        } catch (error) {
            setStatus(formatShellError(error), "error");
        }
    };

    const handleExternalConfigChanged = async (envelope) => {
        if (typeof state.transport?.getConfig === "function") {
            try {
                const config = await state.transport.getConfig();
                applyConfigSnapshotToShell(config, { captureOnEnable: true });
                emit("config:changed", config);
            } catch {
                // Keep existing shell state if config reload fails transiently.
            }
        }
        const scopeName = envelope.event?.scope?.name ?? null;
        const keys = Array.isArray(envelope.event?.keys) ? envelope.event.keys : [];
        if (scopeName === "app" || keys.includes("window_frame")) {
            await refreshWindowState();
        }
        if (scopeName === "server") {
            await settingsController.refreshServerStatus();
        }
        if (scopeName === "plugins") {
            const plugins = await settingsController.refreshPluginsList();
            await pluginManager.reconcileUiPlugins(plugins);
            await settingsController.refreshFileHandlers();
            emit("plugins:changed", { plugins });
        } else if (
            scopeName === "file-handling"
            || scopeName === "file_handling"
            || keys.length === 0
        ) {
            await settingsController.refreshFileHandlers();
        }
        emit("core:config:changed", envelope);
    };

    const handleExternalPluginsChanged = async (envelope) => {
        const plugins = await settingsController.refreshPluginsList();
        await settingsController.refreshFileHandlers();
        await pluginManager.reconcileUiPlugins(plugins);
        emit("plugins:changed", { plugins });
        emit("core:plugins:changed", envelope);
    };

    const handleCoreResync = async (envelope) => {
        if (!state.transport) {
            return;
        }
        try {
            const runtime = await state.transport.getRuntimeStatus();
            if (Number.isFinite(runtime.eventSeq)) {
                state.lastCoreEventSeq = Math.max(state.lastCoreEventSeq, runtime.eventSeq);
            }
            if (Number.isFinite(runtime.vaultEpoch)) {
                state.activeVaultEpoch = Math.max(state.activeVaultEpoch, runtime.vaultEpoch);
            }
            if (typeof state.transport.getConfig === "function") {
                const config = await state.transport.getConfig();
                applyConfigSnapshotToShell(config);
                emit("config:changed", config);
            }
            await refreshWindowState();
            await settingsController.refreshServerStatus();
            await vaultController.refreshVaults();
            const plugins = await settingsController.refreshPluginsList();
            await pluginManager.reconcileUiPlugins(plugins);
            await settingsController.refreshFileHandlers();
            if (runtime.vaultState === "open" && typeof runtime.vaultPath === "string") {
                settingsController.setExternalPluginsPath(
                    runtime.externalPluginsPath ?? deriveExternalPluginsPath(runtime.vaultPath)
                );
                const hydrated = await hydrateOpenVaultSnapshot(
                    runtime.vaultPath,
                    state.vaultSnapshot?.stats ?? null
                );
                if (hydrated !== null) {
                    vaultController.closeVaultManager();
                }
            } else {
                clearOpenVaultState();
                vaultController.openVaultManager();
            }
        } catch {
            // Best-effort resync; plugins also receive `core:resync` below.
        }
        emit("core:resync", envelope);
    };

    const handleVaultClosedEvent = (envelope, topic) => {
        clearOpenVaultState();
        void vaultController.refreshVaults();
        void settingsController.refreshPluginsList();
        void settingsController.refreshFileHandlers();
        if (state.openingVaultPath === null) {
            vaultController.openVaultManager();
            setStatus("Vault closed. Create a new vault or open an existing folder.", "info");
        }
        if (topic) {
            emit(topic, envelope);
        }
    };

    const handleCoreEvent = (envelope) => {
        if (!envelope || typeof envelope !== "object" || typeof envelope.event?.type !== "string") {
            return;
        }
        const eventType = envelope.event.type;
        if (eventType !== "resync_required" && Number.isFinite(envelope.seq) && envelope.seq > 0) {
            if (envelope.seq <= state.lastCoreEventSeq) {
                return;
            }
            state.lastCoreEventSeq = envelope.seq;
        }
        if (Number.isFinite(envelope.vaultEpoch) && envelope.vaultEpoch > state.activeVaultEpoch) {
            state.activeVaultEpoch = envelope.vaultEpoch;
        }

        emit("core:event", envelope);
        const topic = CORE_EVENT_TOPIC_MAP.get(eventType) ?? null;

        if (eventType === "vault_closed") {
            handleVaultClosedEvent(envelope, topic);
            return;
        }
        if (eventType === "vault_opened") {
            if (topic) {
                emit(topic, envelope);
            }
            void handleExternalVaultOpened(envelope);
            return;
        }
        if (eventType === "vault_registry_changed") {
            void vaultController.refreshVaults();
            if (topic) {
                emit(topic, envelope);
            }
            return;
        }
        if (eventType === "config_changed") {
            void handleExternalConfigChanged(envelope);
            return;
        }
        if (eventType === "plugins_changed") {
            void handleExternalPluginsChanged(envelope);
            return;
        }
        if (eventType === "resync_required") {
            void handleCoreResync(envelope);
            return;
        }
        if (topic) {
            emit(topic, envelope);
        }
    };

    return {
        applyConfigSnapshotToShell,
        handleCoreEvent,
        handleCoreResync,
        handleExternalConfigChanged,
        handleExternalPluginsChanged,
        handleExternalVaultOpened,
        hydrateOpenVaultSnapshot,
    };
}
