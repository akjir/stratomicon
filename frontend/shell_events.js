// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core event stream dispatcher, config snapshot applier, and resync controller for the App Shell.
 */

import {
    advanceVaultTransitionGeneration,
    deriveExternalPluginsPath,
    formatShellError,
    isStaleVaultTransition,
} from "./shell_dom.js";

const CORE_EVENT_TOPIC_MAP = new Map([
    ["change_group_updated", "core:change_group:updated"],
    ["config_changed", "core:config:changed"],
    ["entity_created", "core:entity:created"],
    ["entity_deleted", "core:entity:deleted"],
    ["entity_moved", "core:entity:moved"],
    ["entity_updated", "core:entity:updated"],
    ["folder_created", "core:folder:created"],
    ["folder_deleted", "core:folder:deleted"],
    ["folder_renamed", "core:folder:renamed"],
    ["index_health_changed", "core:index:health_changed"],
    ["index_rebuilt", "core:index:rebuilt"],
    ["logs_cleared", "core:logs:cleared"],
    ["logs_updated", "core:logs:updated"],
    ["plugins_changed", "core:plugins:changed"],
    ["resync_required", "core:resync"],
    ["sync_completed", "core:sync:completed"],
    ["sync_conflicts_changed", "core:sync:conflicts_changed"],
    ["sync_conflicts_detected", "core:sync:conflicts_detected"],
    ["sync_failed", "core:sync:failed"],
    ["sync_started", "core:sync:started"],
    ["system_fs_changed", "core:fs:changed"],
    ["vault_closed", "core:vault:closed"],
    ["vault_closing", "core:vault:closing"],
    ["vault_file_changed", "core:file:changed"],
    ["vault_file_moved", "core:file:moved"],
    ["vault_opened", "core:vault:opened"],
    ["vault_registry_changed", "core:vault:registry_changed"],
]);

/**
 * @typedef {ShellHostState & {
 *   disposed?: boolean,
 *   vaultTransitionGeneration?: number,
 * }} ShellEventHostState
 */

/**
 * Creates the core event, config reconciliation, and vault hydration controller.
 * @param {{ emit: (eventName: string, payload?: unknown) => void, emitAsync: (eventName: string, payload?: unknown) => Promise<void>, hasPendingHeaderModeWrite?: () => boolean, notify: (message: string, tone?: string) => void, pluginManager: { reconcileUiPlugins: (plugins: Array<PluginDescriptor>) => Promise<void>, trimLazyPluginRuntimes?: () => void, unloadExternalUiPlugins: () => void }, refreshWindowState: () => Promise<WindowState>, sessionStateController?: { captureAndFlushAll: () => Promise<boolean>, clearVaultContext: () => void, isEnabled: () => boolean, prepareForOpenVault: () => Promise<void>, restoreAllPendingPlugins: () => Promise<void>, setEnabled: (enabled: boolean) => void }, setTheme: (theme: string) => void, setWindowHeaderMode: (mode: "auto" | "pinned", headerOptions?: { persist?: boolean }) => void, settingsController: ShellSettingsController, state: ShellHostState, vaultController: ShellVaultController }} options Event controller dependencies.
 * @returns {{ applyConfigSnapshotToShell: (config: ConfigSnapshot | null | undefined, applyOptions?: { captureOnEnable?: boolean }) => void, handleCoreEvent: (envelope: CoreEventEnvelope) => void, handleCoreResync: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalConfigChanged: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalPluginsChanged: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalVaultOpened: (envelope: CoreEventEnvelope) => Promise<void>, hydrateOpenVaultSnapshot: (vaultPath: string, stats: IndexStats | null, existingGeneration?: number | null) => Promise<VaultSnapshot | null> }}
 */
export function createShellEventController(options) {
    const {
        emit,
        notify,
        pluginManager,
        sessionStateController,
        settingsController,
        state,
        vaultController,
    } = options;
    const runtimeState = /** @type {ShellEventHostState} */ (state);

    const applyConfigSnapshotToShell = (config, applyOptions = {}) => {
        applyConfigSnapshot(options, config, applyOptions);
    };

    const clearOpenVaultState = (clearOptions = {}) => {
        if (!clearOptions.preservePendingOpen) {
            advanceVaultTransitionGeneration(runtimeState);
        }
        configFetchGeneration += 1;
        pluginsFetchGeneration += 1;
        sessionStateController?.clearVaultContext();
        pluginManager.unloadExternalUiPlugins();
        pluginManager.trimLazyPluginRuntimes?.();
        state.vaultSnapshot = null;
        vaultController.setVaultPath(null);
        settingsController.setExternalPluginsPath(null);
        settingsController.setRestoreWorkspaceState?.(state.restoreWorkspaceState, false);
    };

    let configFetchGeneration = 0;
    let pluginsFetchGeneration = 0;

    const runtimeContext = {
        ...options,
        applyConfigSnapshotToShell,
        clearOpenVaultState,
        getConfigFetchGeneration: () => configFetchGeneration,
        getPluginsFetchGeneration: () => pluginsFetchGeneration,
        nextConfigFetchGeneration: () => {
            configFetchGeneration += 1;
            return configFetchGeneration;
        },
        nextPluginsFetchGeneration: () => {
            pluginsFetchGeneration += 1;
            return pluginsFetchGeneration;
        },
        runtimeState,
    };

    const hydrateOpenVaultSnapshot = (vaultPath, stats, existingGeneration = null) =>
        hydrateVaultSnapshot(runtimeContext, vaultPath, stats, existingGeneration);

    const handleExternalVaultOpened = (envelope) =>
        reconcileExternalVaultOpened(runtimeContext, envelope);

    const handleExternalConfigChanged = (envelope) =>
        reconcileExternalConfigChanged(runtimeContext, envelope);

    const handleExternalPluginsChanged = (envelope) =>
        reconcileExternalPluginsChanged(runtimeContext, envelope);

    let resyncInFlight = /** @type {Promise<void> | null} */ (null);
    let pendingResyncEnvelope = /** @type {CoreEventEnvelope | null} */ (null);
    let resyncRequestedWhileInFlight = false;

    const handleCoreResync = (envelope) => {
        if (resyncInFlight !== null) {
            pendingResyncEnvelope = envelope;
            resyncRequestedWhileInFlight = true;
            return resyncInFlight;
        }
        const runResyncPass = async (initialEnvelope) => {
            let currentEnvelope = initialEnvelope;
            while (currentEnvelope !== null && !runtimeState.disposed) {
                pendingResyncEnvelope = null;
                resyncRequestedWhileInFlight = false;
                await reconcileCoreResync(runtimeContext, currentEnvelope);
                if (resyncRequestedWhileInFlight && !runtimeState.disposed) {
                    currentEnvelope = pendingResyncEnvelope ?? currentEnvelope;
                    pendingResyncEnvelope = null;
                    resyncRequestedWhileInFlight = false;
                } else {
                    currentEnvelope = null;
                }
            }
        };
        resyncInFlight = runResyncPass(envelope).finally(() => {
            resyncInFlight = null;
            pendingResyncEnvelope = null;
            resyncRequestedWhileInFlight = false;
        });
        return resyncInFlight;
    };

    const handleVaultClosedEvent = (envelope, topic) => {
        const closedPath =
            typeof envelope.event?.previousVaultPath === "string"
                ? envelope.event.previousVaultPath
                : null;
        const activeVaultPath = state.vaultSnapshot?.vaultPath ?? null;
        const hasStaleEpoch =
            Number.isFinite(envelope.vaultEpoch) && envelope.vaultEpoch < state.activeVaultEpoch;
        if (hasStaleEpoch) {
            return;
        }
        if (closedPath !== null && activeVaultPath !== null && closedPath !== activeVaultPath) {
            return;
        }
        const incomingVaultActivating =
            state.openingVaultPath !== null &&
            activeVaultPath !== null &&
            activeVaultPath === state.openingVaultPath;
        if (incomingVaultActivating && (closedPath === null || closedPath !== state.openingVaultPath)) {
            return;
        }
        const preservePendingOpen =
            state.openingVaultPath !== null &&
            (closedPath === null || closedPath !== state.openingVaultPath);
        clearOpenVaultState({ preservePendingOpen });
        void vaultController.refreshVaults();
        void settingsController.refreshPluginsList();
        void settingsController.refreshFileHandlers();
        if (state.openingVaultPath === null) {
            vaultController.openVaultManager();
            notify("Vault closed. Create a new vault or open an existing folder.", "info");
        }
        if (topic) {
            emit(topic, envelope);
        }
    };

    const handleCoreEvent = (envelope) => {
        if (
            runtimeState.disposed ||
            !envelope ||
            typeof envelope !== "object" ||
            typeof envelope.event?.type !== "string"
        ) {
            return;
        }
        const eventType = envelope.event.type;
        const isVaultLifecycleReset =
            eventType === "vault_opened" || eventType === "vault_closed";
        let hasSequenceGap = false;
        if (eventType !== "resync_required" && Number.isFinite(envelope.seq) && envelope.seq > 0) {
            if (envelope.seq <= state.lastCoreEventSeq) {
                return;
            }
            if (
                !isVaultLifecycleReset &&
                state.lastCoreEventSeq > 0 &&
                envelope.seq > state.lastCoreEventSeq + 1
            ) {
                hasSequenceGap = true;
            }
            state.lastCoreEventSeq = envelope.seq;
        }
        if (hasSequenceGap) {
            emit("core:event", { ...envelope, sequenceGapHandled: true });
            void handleCoreResync({
                event: { reason: "sequence_gap", type: "resync_required" },
                seq: envelope.seq,
                source: "core",
                vaultEpoch: envelope.vaultEpoch,
            });
            return;
        }
        if (eventType === "resync_required") {
            emit("core:event", envelope);
            void handleCoreResync(envelope);
            return;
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

/**
 * Applies a backend `ConfigSnapshot` onto shell theme, language, window header visibility mode,
 * workspace restoration, and plugin policy controls.
 * @param {Record<string, any>} context Config application dependencies.
 * @param {ConfigSnapshot | null | undefined} config Backend configuration snapshot.
 * @param {{ captureOnEnable?: boolean }} applyOptions Extra reconciliation flags.
 */
function applyConfigSnapshot(context, config, applyOptions) {
    const {
        hasPendingHeaderModeWrite,
        sessionStateController,
        setTheme,
        setWindowHeaderMode,
        settingsController,
        state,
        vaultController,
    } = context;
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
    const headerPending =
        typeof hasPendingHeaderModeWrite === "function" && hasPendingHeaderModeWrite();
    if (
        !headerPending &&
        (appConfiguration?.window_header_mode === "auto" ||
            appConfiguration?.window_header_mode === "pinned")
    ) {
        setWindowHeaderMode(appConfiguration.window_header_mode, { persist: false });
    }
    if (typeof appConfiguration?.restore_workspace_state === "boolean") {
        const previousEnabled = sessionStateController?.isEnabled() ?? state.restoreWorkspaceState;
        const nextEnabled = appConfiguration.restore_workspace_state;
        state.restoreWorkspaceState = nextEnabled;
        sessionStateController?.setEnabled(nextEnabled);
        settingsController.setRestoreWorkspaceState?.(nextEnabled, state.vaultSnapshot !== null);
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
}

/**
 * Fetches entities, files, and folders concurrently for vault snapshot hydration.
 * @param {StratomiconTransport} transport Active backend transport adapter.
 * @returns {Promise<[Array<EntitySummary>, Array<VaultFileEntry>, Array<string>]>}
 */
function fetchHydrationVaultLists(transport) {
    return Promise.all([
        typeof transport.listEntities === "function"
            ? transport.listEntities({})
            : Promise.resolve([]),
        typeof transport.listVaultFiles === "function"
            ? transport.listVaultFiles()
            : Promise.resolve([]),
        typeof transport.listFolders === "function"
            ? transport.listFolders()
            : Promise.resolve([]),
    ]);
}

/**
 * Hydrates entities, files, folders, config, and session state for an externally opened vault,
 * aborting cleanly after every await if the vault transition generation becomes stale.
 * @param {Record<string, any>} context Event runtime context.
 * @param {string} vaultPath Vault root path.
 * @param {IndexStats | null} stats Optional vault index stats.
 * @param {number | null} existingGeneration Optional caller-captured transition generation.
 * @returns {Promise<VaultSnapshot | null>}
 */
async function hydrateVaultSnapshot(context, vaultPath, stats, existingGeneration) {
    const {
        applyConfigSnapshotToShell,
        emitAsync,
        notify,
        runtimeState,
        sessionStateController,
        settingsController,
        state,
        vaultController,
    } = context;
    if (
        !state.transport ||
        runtimeState.disposed ||
        typeof vaultPath !== "string" ||
        vaultPath.length === 0
    ) {
        return null;
    }
    const transitionGeneration =
        typeof existingGeneration === "number"
            ? existingGeneration
            : advanceVaultTransitionGeneration(runtimeState);
    const [entities, files, folders] = await fetchHydrationVaultLists(state.transport);
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return null;
    }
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
            context.nextConfigFetchGeneration?.();
            const config = await state.transport.getConfig();
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return null;
            }
            applyConfigSnapshotToShell(config);
        } catch {
            // Keep existing config snapshot on transient config fetch error.
        }
    }
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return null;
    }
    vaultController.setVaultPath(vaultPath);
    settingsController.setExternalPluginsPath(deriveExternalPluginsPath(vaultPath));
    await sessionStateController?.prepareForOpenVault();
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return null;
    }
    await emitAsync("vault:opened", hydratedSnapshot);
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return null;
    }
    await sessionStateController?.restoreAllPendingPlugins();
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return null;
    }
    notify(`Opened vault at ${vaultPath}.`, "info");
    return hydratedSnapshot;
}

/**
 * Reconciles full shell state after a `resync_required` core event.
 * @param {Record<string, any>} context Event runtime context.
 * @param {CoreEventEnvelope} envelope Resync event envelope.
 * @returns {Promise<void>}
 */
async function reconcileCoreResync(context, envelope) {
    const {
        applyConfigSnapshotToShell,
        clearOpenVaultState,
        emit,
        pluginManager,
        refreshWindowState,
        runtimeState,
        settingsController,
        state,
        vaultController,
    } = context;
    if (!state.transport || runtimeState.disposed) {
        return;
    }
    const transitionGeneration = advanceVaultTransitionGeneration(runtimeState);
    const previousVaultEpoch = state.activeVaultEpoch;
    context.nextConfigFetchGeneration?.();
    context.nextPluginsFetchGeneration?.();
    try {
        const runtime = await state.transport.getRuntimeStatus();
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
        if (Number.isFinite(runtime.eventSeq)) {
            state.lastCoreEventSeq = Math.max(state.lastCoreEventSeq, runtime.eventSeq);
        }
        if (Number.isFinite(runtime.vaultEpoch)) {
            state.activeVaultEpoch = Math.max(state.activeVaultEpoch, runtime.vaultEpoch);
        }
        if (typeof state.transport.getConfig === "function") {
            const config = await state.transport.getConfig();
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return;
            }
            applyConfigSnapshotToShell(config);
            emit("config:changed", config);
        }
        await refreshWindowState();
        await settingsController.refreshServerStatus();
        await vaultController.refreshVaults();
        const plugins = await settingsController.refreshPluginsList();
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
        const isRuntimeVaultOpen =
            runtime.vaultState === "open" && typeof runtime.vaultPath === "string";
        const sameOpenVault =
            isRuntimeVaultOpen &&
            state.vaultSnapshot !== null &&
            state.vaultSnapshot.vaultPath === runtime.vaultPath &&
            (!Number.isFinite(runtime.vaultEpoch) || runtime.vaultEpoch === previousVaultEpoch);
        if (!sameOpenVault) {
            pluginManager.unloadExternalUiPlugins();
        }
        await pluginManager.reconcileUiPlugins(plugins);
        await settingsController.refreshFileHandlers();
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
        let catalogAlreadyHydrated = false;
        if (isRuntimeVaultOpen) {
            settingsController.setExternalPluginsPath(
                runtime.externalPluginsPath ?? deriveExternalPluginsPath(runtime.vaultPath)
            );
            if (!sameOpenVault) {
                const hydrated = await hydrateVaultSnapshot(
                    context,
                    runtime.vaultPath,
                    state.vaultSnapshot?.stats ?? null,
                    transitionGeneration
                );
                if (
                    !isStaleVaultTransition(runtimeState, transitionGeneration) &&
                    hydrated !== null
                ) {
                    catalogAlreadyHydrated = true;
                    vaultController.closeVaultManager();
                }
            }
        } else {
            clearOpenVaultState();
            vaultController.openVaultManager();
        }
        if (!runtimeState.disposed) {
            emit(
                "core:resync",
                catalogAlreadyHydrated ? { ...envelope, catalogAlreadyHydrated: true } : envelope
            );
        }
        return;
    } catch {
        // Best-effort resync; plugins also receive `core:resync` below.
    }
    if (!runtimeState.disposed) {
        emit("core:resync", envelope);
    }
}

/**
 * Reconciles config, window chrome, server status, plugins, and file handlers on `config_changed`.
 * @param {Record<string, any>} context Event runtime context.
 * @param {CoreEventEnvelope} envelope Config change envelope.
 * @returns {Promise<void>}
 */
async function reconcileExternalConfigChanged(context, envelope) {
    const {
        applyConfigSnapshotToShell,
        emit,
        getConfigFetchGeneration,
        nextConfigFetchGeneration,
        pluginManager,
        refreshWindowState,
        runtimeState,
        settingsController,
        state,
    } = context;
    if (runtimeState.disposed) {
        return;
    }
    const capturedTransitionGeneration = runtimeState.vaultTransitionGeneration ?? 0;
    const capturedVaultEpoch = state.activeVaultEpoch;
    const capturedConfigGeneration = nextConfigFetchGeneration();
    const isStaleVault = () =>
        isStaleVaultTransition(runtimeState, capturedTransitionGeneration) ||
        state.activeVaultEpoch !== capturedVaultEpoch;
    const isStaleConfig = () =>
        isStaleVault() || getConfigFetchGeneration() !== capturedConfigGeneration;

    if (typeof state.transport?.getConfig === "function") {
        try {
            const config = await state.transport.getConfig();
            if (isStaleConfig()) {
                return;
            }
            applyConfigSnapshotToShell(config, { captureOnEnable: true });
            emit("config:changed", config);
        } catch {
            // Keep existing shell state if config reload fails transiently.
        }
    }
    if (isStaleConfig()) {
        return;
    }
    const scopeName = envelope.event?.scope?.name ?? null;
    const keys = Array.isArray(envelope.event?.keys) ? envelope.event.keys : [];
    if (scopeName === "app" || keys.includes("window_frame")) {
        await refreshWindowState();
        if (isStaleVault()) {
            return;
        }
    }
    if (scopeName === "server") {
        await settingsController.refreshServerStatus();
        if (isStaleVault()) {
            return;
        }
    }
    if (scopeName === "plugins") {
        const plugins = await settingsController.refreshPluginsList();
        if (isStaleVault()) {
            return;
        }
        await pluginManager.reconcileUiPlugins(plugins);
        if (isStaleVault()) {
            return;
        }
        await settingsController.refreshFileHandlers();
        if (isStaleVault()) {
            return;
        }
        emit("plugins:changed", { plugins });
    } else if (
        scopeName === "file-handling" ||
        scopeName === "file_handling" ||
        keys.length === 0
    ) {
        await settingsController.refreshFileHandlers();
        if (isStaleVault()) {
            return;
        }
    }
    if (!isStaleVault()) {
        emit("core:config:changed", envelope);
    }
}

/**
 * Refreshes plugin registry, file handlers, and loaded UI plugins on `plugins_changed`.
 * @param {Record<string, any>} context Event runtime context.
 * @param {CoreEventEnvelope} envelope Plugins change envelope.
 * @returns {Promise<void>}
 */
async function reconcileExternalPluginsChanged(context, envelope) {
    const {
        emit,
        getPluginsFetchGeneration,
        nextPluginsFetchGeneration,
        pluginManager,
        runtimeState,
        settingsController,
        state,
    } = context;
    if (runtimeState.disposed) {
        return;
    }
    const capturedTransitionGeneration = runtimeState.vaultTransitionGeneration ?? 0;
    const capturedVaultEpoch = state.activeVaultEpoch;
    const capturedPluginsGeneration = nextPluginsFetchGeneration();
    const isStale = () =>
        isStaleVaultTransition(runtimeState, capturedTransitionGeneration) ||
        state.activeVaultEpoch !== capturedVaultEpoch ||
        getPluginsFetchGeneration() !== capturedPluginsGeneration;

    const plugins = await settingsController.refreshPluginsList();
    if (isStale()) {
        return;
    }
    await settingsController.refreshFileHandlers();
    if (isStale()) {
        return;
    }
    await pluginManager.reconcileUiPlugins(plugins);
    if (isStale()) {
        return;
    }
    emit("plugins:changed", { plugins });
    emit("core:plugins:changed", envelope);
}

/**
 * Reconciles plugins, vaults, and optional snapshot hydration on an external `vault_opened` event.
 * @param {Record<string, any>} context Event runtime context.
 * @param {CoreEventEnvelope} envelope Vault opened event envelope.
 * @returns {Promise<void>}
 */
async function reconcileExternalVaultOpened(context, envelope) {
    const { notify, pluginManager, runtimeState, settingsController, state, vaultController } =
        context;
    if (runtimeState.disposed) {
        return;
    }
    const openedPath =
        typeof envelope.event?.vaultPath === "string" ? envelope.event.vaultPath : null;
    const alreadyTracked =
        openedPath === null ||
        state.openingVaultPath === openedPath ||
        state.vaultSnapshot?.vaultPath === openedPath;
    const transitionGeneration = alreadyTracked
        ? (runtimeState.vaultTransitionGeneration ?? 0)
        : advanceVaultTransitionGeneration(runtimeState);

    const plugins = await settingsController.refreshPluginsList();
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return;
    }
    await settingsController.refreshFileHandlers();
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return;
    }
    await pluginManager.reconcileUiPlugins(plugins);
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return;
    }
    await vaultController.refreshVaults();
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return;
    }
    if (
        openedPath === null ||
        state.openingVaultPath === openedPath ||
        state.vaultSnapshot?.vaultPath === openedPath
    ) {
        return;
    }
    try {
        const hydrated = await hydrateVaultSnapshot(
            context,
            openedPath,
            envelope.event?.stats ?? null,
            transitionGeneration
        );
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
        if (hydrated !== null) {
            vaultController.closeVaultManager();
        }
    } catch (error) {
        if (!isStaleVaultTransition(runtimeState, transitionGeneration)) {
            notify(formatShellError(error), "error");
        }
    }
}
