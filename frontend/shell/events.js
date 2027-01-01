// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core event stream dispatcher, settings snapshot applier, and resync controller for the App Shell.
 */

import { extractContextMenusConfigFromEntries } from "../shared/radial_menu_config.js";
import { logShellDiagnostic, syncShellLoggingPolicy } from "./diagnostics.js";
import {
    advanceVaultTransitionGeneration,
    deriveExternalPluginsPath,
    formatShellError,
    isStaleVaultTransition,
} from "./dom.js";

const CORE_EVENT_TOPIC_MAP = new Map([
    ["change_group_updated", "core:change_group:updated"],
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
    ["settings_changed", "core:settings:changed"],
    ["sync_completed", "core:sync:completed"],
    ["sync_conflicts_changed", "core:sync:conflicts_changed"],
    ["sync_conflicts_detected", "core:sync:conflicts_detected"],
    ["sync_failed", "core:sync:failed"],
    ["sync_started", "core:sync:started"],
    ["system_devices_changed", "core:devices:changed"],
    ["system_fs_changed", "core:fs:changed"],
    ["vault_closed", "core:vault:closed"],
    ["vault_closing", "core:vault:closing"],
    ["vault_file_changed", "core:file:changed"],
    ["vault_file_moved", "core:file:moved"],
    ["vault_file_tags_updated", "core:file-tags:updated"],
    ["vault_opened", "core:vault:opened"],
    ["vault_registry_changed", "core:vault:registry_changed"],
]);
const ENTITY_HYDRATION_PAGE_LIMIT = 200;
const MAX_ENTITY_HYDRATION_PAGES = 1_250;

/**
 * @typedef {ShellHostState & {
 *   activatingVaultAwaitingRuntime?: boolean,
 *   activatingVaultPath?: string | null,
 *   disposed?: boolean,
 *   openingVaultBaselineEpoch?: number | null,
 *   openingVaultOpenedEpoch?: number | null,
 *   openingVaultRpcPending?: boolean,
 *   openingVaultToken?: symbol | null,
 *   vaultSnapshotEpoch?: number | null,
 *   vaultTransitionGeneration?: number,
 * }} ShellEventHostState
 */

/**
 * @typedef {{
 *   contextMenuMode?: { pending: boolean, writeGeneration: number },
 *   headerMode: { pending: boolean, writeGeneration: number },
 *   language: { pending: boolean, writeGeneration: number },
 *   radialMarkingMode?: { pending: boolean, writeGeneration: number },
 *   radialMenuTrigger?: { pending: boolean, writeGeneration: number },
 *   reducedMotion: { pending: boolean, writeGeneration: number },
 *   ribbonOrder?: { pending: boolean, writeGeneration: number },
 *   theme: { pending: boolean, writeGeneration: number },
 *   windowHoverFocus?: { pending: boolean, writeGeneration: number },
 * }} ConfigWriteStateSnapshot
 */

/**
 * Creates the core event, config reconciliation, and vault hydration controller.
 * @param {{ captureConfigWriteState?: () => ConfigWriteStateSnapshot, emit: (eventName: string, payload?: unknown) => void, emitAsync: (eventName: string, payload?: unknown) => Promise<void>, hasPendingContextMenuModeWrite?: () => boolean, hasPendingHeaderModeWrite?: () => boolean, hasPendingLanguageWrite?: () => boolean, hasPendingRadialMarkingModeWrite?: () => boolean, hasPendingRadialMenuTriggerWrite?: () => boolean, hasPendingReducedMotionWrite?: () => boolean, hasPendingRibbonOrderWrite?: () => boolean, hasPendingThemeWrite?: () => boolean, hasPendingWindowHoverFocusWrite?: () => boolean, notify: (message: string, tone?: string) => void, pluginManager: { reconcileUiPlugins: (plugins: Array<PluginDescriptor>, reconcileOptions?: { skipDefaultWindow?: boolean }) => Promise<void>, trimLazyPluginRuntimes?: () => void, unloadExternalUiPlugins: () => void }, pruneRibbonOrderForDisabledPlugins?: (plugins: Array<PluginDescriptor>) => boolean, refreshWindowState: () => Promise<WindowState>, sessionStateController?: { captureAndFlushAll: () => Promise<boolean>, clearVaultContext: () => void, isEnabled: () => boolean, prepareForOpenVault: () => Promise<void>, restoreAllPendingPlugins: () => Promise<void>, setEnabled: (enabled: boolean) => void }, setContextMenuMode?: (mode: "classic" | "radial_default" | "radial_trigger", modeOptions?: { persist?: boolean }) => void, setLanguage?: (languageCode: string, languageOptions?: { persist?: boolean }) => void, setRadialMarkingMode?: (enabled: boolean, markingOptions?: { persist?: boolean }) => void, setRadialMenuTrigger?: (trigger: string, triggerOptions?: { persist?: boolean }) => void, setReducedMotion?: (mode: "no-preference" | "reduce" | "system", motionOptions?: { persist?: boolean }) => void, setRibbonOrder?: (nextOrder: unknown, orderOptions?: { persist?: boolean }) => string[], setTheme: (theme: string) => void, setWindowHeaderMode: (mode: "auto" | "pinned", headerOptions?: { persist?: boolean }) => void, setWindowHoverFocus?: (enabled: boolean, hoverOptions?: { persist?: boolean }) => void, settingsController: ShellSettingsController, state: ShellHostState, vaultController: ShellVaultController }} options Event controller dependencies.
 * @returns {{ applyConfigSnapshotToShell: (config: SettingsSnapshot | null | undefined, applyOptions?: { captureOnEnable?: boolean, capturedWriteState?: ConfigWriteStateSnapshot | null }) => void, awaitPendingPluginsReconcile: () => Promise<void>, getConfigFetchGeneration: () => number, getPluginsFetchGeneration: () => number, handleCoreEvent: (envelope: CoreEventEnvelope) => void, handleCoreResync: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalConfigChanged: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalPluginsChanged: (envelope: CoreEventEnvelope) => Promise<void>, handleExternalVaultOpened: (envelope: CoreEventEnvelope) => Promise<void>, hasReconciledPluginsForEpoch: (epoch: number) => boolean, hydrateOpenVaultSnapshot: (vaultPath: string, stats: IndexStats | null, existingGeneration?: number | null, hydrateOptions?: { preloadedConfig?: SettingsSnapshot | null, preloadedSnapshot?: VaultSnapshot | null, skipConfigFetch?: boolean } | null) => Promise<(Omit<VaultSnapshot, "stats"> & { stats: IndexStats | null }) | null>, nextConfigFetchGeneration: () => number, nextPluginsFetchGeneration: () => number, reconcileActivatingVaultRuntime: (runtime: RuntimeStatus | null, activeVaultPath: string, previousVaultEpoch?: number) => boolean, resetActivatingVaultBarrier: () => void }}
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

    /** @type {Set<Promise<void>>} */
    const activePluginsReconcilePromises = new Set();
    let configFetchGeneration = 0;
    /** @type {{ envelope: CoreEventEnvelope, topic: string | null } | null} */
    let deferredActivatingVaultClose = null;
    let lastReconciledPluginsEpoch = -1;
    let pluginsFetchGeneration = 0;

    const trackPluginsReconcile = (promise) => {
        const settled = Promise.resolve(promise).then(
            () => {},
            () => {}
        );
        activePluginsReconcilePromises.add(settled);
        void settled.finally(() => {
            activePluginsReconcilePromises.delete(settled);
        });
        return promise;
    };

    const awaitPendingPluginsReconcile = async () => {
        let iterations = 0;
        while (activePluginsReconcilePromises.size > 0 && iterations < 4) {
            iterations += 1;
            await Promise.all([...activePluginsReconcilePromises]);
        }
    };

    const hasReconciledPluginsForEpoch = (epoch) =>
        Number.isFinite(epoch) && lastReconciledPluginsEpoch === epoch;

    const markPluginsReconciledForEpoch = (epoch) => {
        if (Number.isFinite(epoch)) {
            lastReconciledPluginsEpoch = epoch;
        }
    };

    const getConfigFetchGeneration = () => configFetchGeneration;
    const getPluginsFetchGeneration = () => pluginsFetchGeneration;
    const nextConfigFetchGeneration = () => {
        configFetchGeneration += 1;
        return configFetchGeneration;
    };
    const nextPluginsFetchGeneration = () => {
        pluginsFetchGeneration += 1;
        return pluginsFetchGeneration;
    };

    const applyConfigSnapshotToShell = (config, applyOptions = {}) => {
        applyConfigSnapshot(options, config, applyOptions);
    };

    const clearPendingOpenState = () => {
        runtimeState.activatingVaultAwaitingRuntime = false;
        runtimeState.activatingVaultPath = null;
        runtimeState.openingVaultBaselineEpoch = null;
        runtimeState.openingVaultOpenedEpoch = null;
        runtimeState.openingVaultPath = null;
        runtimeState.openingVaultRpcPending = false;
        runtimeState.openingVaultToken = null;
        deferredActivatingVaultClose = null;
    };

    const resetActivatingVaultBarrier = () => {
        runtimeState.activatingVaultAwaitingRuntime = false;
        deferredActivatingVaultClose = null;
    };

    const clearOpenVaultState = (clearOptions = {}) => {
        if (!clearOptions.preservePendingOpen) {
            advanceVaultTransitionGeneration(runtimeState);
            clearPendingOpenState();
        } else {
            deferredActivatingVaultClose = null;
        }
        configFetchGeneration += 1;
        lastReconciledPluginsEpoch = -1;
        pluginsFetchGeneration += 1;
        sessionStateController?.clearVaultContext();
        pluginManager.unloadExternalUiPlugins();
        pluginManager.trimLazyPluginRuntimes?.();
        state.vaultSnapshot = null;
        runtimeState.vaultSnapshotEpoch = null;
        state.windowActiveEntities?.clear();
        if (state.activeEntity !== null) {
            state.activeEntity = null;
            emit("shell:active-entity-changed", null);
        }
        vaultController.setVaultPath(null);
        settingsController.setExternalPluginsPath(null);
        settingsController.setExternalPluginErrors?.([]);
        settingsController.setRestoreWorkspaceState?.(state.restoreWorkspaceState, false);
        settingsController.setImageTagStorage?.("sidecar", false, null);
        settingsController.setVaultExcludedPaths?.([], false, null);
        settingsController.setVaultWatchEnabled?.(state.vaultWatchEnabled, false);
    };

    const runtimeContext = {
        ...options,
        applyConfigSnapshotToShell,
        awaitPendingPluginsReconcile,
        clearOpenVaultState,
        clearPendingOpenState,
        getConfigFetchGeneration,
        getPluginsFetchGeneration,
        markPluginsReconciledForEpoch,
        nextConfigFetchGeneration,
        nextPluginsFetchGeneration,
        runtimeState,
        trackPluginsReconcile,
    };

    /**
     * @param {string} vaultPath
     * @param {IndexStats | null} stats
     * @param {number | null} [existingGeneration]
     * @param {{ preloadedConfig?: SettingsSnapshot | null, preloadedSnapshot?: VaultSnapshot | null, skipConfigFetch?: boolean } | null} [hydrateOptions]
     */
    const hydrateOpenVaultSnapshot = (
        vaultPath,
        stats,
        existingGeneration = null,
        hydrateOptions = null
    ) => hydrateVaultSnapshot(runtimeContext, vaultPath, stats, existingGeneration, hydrateOptions);

    /**
     * @param {CoreEventEnvelope} envelope
     * @param {number} [previousVaultEpoch]
     */
    const handleExternalVaultOpened = (envelope, previousVaultEpoch) =>
        reconcileExternalVaultOpened(runtimeContext, envelope, previousVaultEpoch);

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

    const applyVaultClosedTeardown = (envelope, topic, preservePendingOpen) => {
        clearOpenVaultState({ preservePendingOpen });
        void vaultController.refreshVaults();
        void settingsController.refreshPluginsList();
        void settingsController.refreshFileHandlers();
        if (state.openingVaultPath === null && typeof state.transport?.getSettings === "function") {
            const capturedWriteState = readConfigWriteState(runtimeContext);
            const capturedConfigGeneration = nextConfigFetchGeneration();
            void state.transport
                .getSettings()
                .then((config) => {
                    if (
                        runtimeState.disposed ||
                        state.vaultSnapshot !== null ||
                        getConfigFetchGeneration() !== capturedConfigGeneration
                    ) {
                        return;
                    }
                    applyConfigSnapshotToShell(config, { capturedWriteState });
                })
                .catch(() => {});
        }
        if (state.openingVaultPath === null) {
            vaultController.openVaultManager();
            notify("Vault closed. Create a new vault or open an existing folder.", "info");
        }
        if (topic && envelope) {
            emit(topic, envelope);
        }
    };

    const reconcileActivatingVaultRuntime = (runtime, activeVaultPath, previousVaultEpoch) => {
        const deferred = deferredActivatingVaultClose;
        deferredActivatingVaultClose = null;
        const hasRuntimeAdvanced =
            runtime !== null &&
            Number.isFinite(runtime.vaultEpoch) &&
            (typeof previousVaultEpoch !== "number" || runtime.vaultEpoch > previousVaultEpoch);
        if (
            runtime !== null &&
            typeof runtime.vaultState === "string" &&
            runtime.vaultState !== "open" &&
            (hasRuntimeAdvanced || deferred !== null)
        ) {
            if (Number.isFinite(runtime.eventSeq)) {
                state.lastCoreEventSeq = Math.max(state.lastCoreEventSeq, runtime.eventSeq);
            }
            if (Number.isFinite(runtime.vaultEpoch)) {
                state.activeVaultEpoch = Math.max(state.activeVaultEpoch, runtime.vaultEpoch);
            }
            if (deferred !== null) {
                applyVaultClosedTeardown(
                    deferred.envelope,
                    deferred.topic ?? "core:vault:closed",
                    false
                );
            } else {
                const syntheticClosedEnvelope = {
                    event: { previousVaultPath: activeVaultPath, type: "vault_closed" },
                    seq: Number.isFinite(runtime.eventSeq)
                        ? runtime.eventSeq
                        : state.lastCoreEventSeq,
                    source: "core",
                    vaultEpoch: Number.isFinite(runtime.vaultEpoch)
                        ? runtime.vaultEpoch
                        : state.activeVaultEpoch,
                };
                emit("core:event", syntheticClosedEnvelope);
                applyVaultClosedTeardown(syntheticClosedEnvelope, "core:vault:closed", false);
            }
            return true;
        }
        if (
            runtime !== null &&
            runtime.vaultState === "open" &&
            typeof runtime.vaultPath === "string" &&
            !isSameVaultPath(runtime.vaultPath, activeVaultPath) &&
            (hasRuntimeAdvanced || deferred !== null)
        ) {
            if (Number.isFinite(runtime.vaultEpoch)) {
                state.activeVaultEpoch = Math.max(state.activeVaultEpoch, runtime.vaultEpoch);
            }
            clearPendingOpenState();
            void handleCoreResync({
                event: { reason: "vault_activation_mismatch", type: "resync_required" },
                seq: 0,
                source: "core",
                vaultEpoch: Number.isFinite(runtime.vaultEpoch)
                    ? runtime.vaultEpoch
                    : state.activeVaultEpoch,
            });
            return true;
        }
        if (runtime !== null) {
            if (Number.isFinite(runtime.eventSeq)) {
                state.lastCoreEventSeq = Math.max(state.lastCoreEventSeq, runtime.eventSeq);
            }
            if (Number.isFinite(runtime.vaultEpoch)) {
                state.activeVaultEpoch = Math.max(state.activeVaultEpoch, runtime.vaultEpoch);
            }
        }
        if (deferred === null) {
            return false;
        }
        const isPreOpenClose =
            runtime !== null &&
            runtime.vaultState === "open" &&
            isSameVaultPath(runtime.vaultPath, activeVaultPath) &&
            (!Number.isFinite(deferred.envelope.vaultEpoch) ||
                deferred.envelope.vaultEpoch < runtime.vaultEpoch);
        if (isPreOpenClose) {
            return false;
        }
        applyVaultClosedTeardown(deferred.envelope, deferred.topic, false);
        return true;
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
        const isPostOpenCloseForOpeningVault =
            typeof runtimeState.openingVaultOpenedEpoch === "number" &&
            Number.isFinite(envelope.vaultEpoch) &&
            envelope.vaultEpoch > runtimeState.openingVaultOpenedEpoch &&
            closedPath !== null &&
            isSameVaultPath(closedPath, state.openingVaultPath);
        if (
            !isPostOpenCloseForOpeningVault &&
            closedPath !== null &&
            activeVaultPath !== null &&
            !isSameVaultPath(closedPath, activeVaultPath)
        ) {
            return;
        }
        const incomingVaultActivating =
            state.openingVaultPath !== null &&
            !runtimeState.openingVaultRpcPending &&
            activeVaultPath !== null &&
            isSameVaultPath(activeVaultPath, state.openingVaultPath);
        if (
            !isPostOpenCloseForOpeningVault &&
            incomingVaultActivating &&
            (closedPath === null || !isSameVaultPath(closedPath, state.openingVaultPath))
        ) {
            return;
        }
        if (
            !isPostOpenCloseForOpeningVault &&
            incomingVaultActivating &&
            runtimeState.activatingVaultAwaitingRuntime &&
            isSameVaultPath(closedPath, state.openingVaultPath)
        ) {
            deferredActivatingVaultClose = { envelope, topic };
            return;
        }
        const preservePendingOpen =
            !isPostOpenCloseForOpeningVault &&
            state.openingVaultPath !== null &&
            (Boolean(runtimeState.openingVaultRpcPending) ||
                closedPath === null ||
                !isSameVaultPath(closedPath, state.openingVaultPath));
        applyVaultClosedTeardown(envelope, topic, preservePendingOpen);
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
        const isLocalOpeningVaultEvent =
            state.openingVaultPath !== null &&
            ((eventType === "vault_opened" &&
                isSameVaultPath(envelope.event?.vaultPath, state.openingVaultPath)) ||
                eventType === "vault_closed");
        const isVaultLifecycleReset =
            eventType === "vault_closed" ||
            (eventType === "vault_opened" &&
                (state.vaultSnapshot === null || isLocalOpeningVaultEvent));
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
        const previousVaultEpoch = state.activeVaultEpoch;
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
            const openedPath =
                typeof envelope.event?.vaultPath === "string" ? envelope.event.vaultPath : null;
            if (
                openedPath !== null &&
                isSameVaultPath(openedPath, state.openingVaultPath) &&
                Number.isFinite(envelope.vaultEpoch) &&
                typeof runtimeState.openingVaultBaselineEpoch === "number" &&
                envelope.vaultEpoch > runtimeState.openingVaultBaselineEpoch
            ) {
                runtimeState.openingVaultOpenedEpoch = Math.max(
                    runtimeState.openingVaultOpenedEpoch ?? -1,
                    envelope.vaultEpoch
                );
            }
            if (
                deferredActivatingVaultClose !== null &&
                openedPath !== null &&
                isSameVaultPath(openedPath, state.openingVaultPath) &&
                Number.isFinite(envelope.vaultEpoch) &&
                (!Number.isFinite(deferredActivatingVaultClose.envelope.vaultEpoch) ||
                    envelope.vaultEpoch > deferredActivatingVaultClose.envelope.vaultEpoch)
            ) {
                deferredActivatingVaultClose = null;
            }
            if (topic) {
                emit(topic, envelope);
            }
            void handleExternalVaultOpened(envelope, previousVaultEpoch);
            return;
        }
        if (eventType === "vault_registry_changed") {
            void vaultController.refreshVaults();
            if (topic) {
                emit(topic, envelope);
            }
            return;
        }
        if (eventType === "settings_changed") {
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
        awaitPendingPluginsReconcile,
        getConfigFetchGeneration,
        getPluginsFetchGeneration,
        handleCoreEvent,
        handleCoreResync,
        handleExternalConfigChanged,
        handleExternalPluginsChanged,
        handleExternalVaultOpened,
        hasReconciledPluginsForEpoch,
        hydrateOpenVaultSnapshot,
        nextConfigFetchGeneration,
        nextPluginsFetchGeneration,
        reconcileActivatingVaultRuntime,
        resetActivatingVaultBarrier,
    };
}

/**
 * Applies a backend `SettingsSnapshot` onto shell theme, language, window header visibility mode,
 * workspace restoration, and plugin policy controls.
 * @param {Record<string, any>} context Settings application dependencies.
 * @param {SettingsSnapshot | null | undefined} config Backend unified settings snapshot.
 * @param {{ captureOnEnable?: boolean, capturedWriteState?: ConfigWriteStateSnapshot | null }} applyOptions Extra reconciliation flags.
 */
function applyConfigSnapshot(context, config, applyOptions) {
    const {
        sessionStateController,
        setContextMenuMode,
        setLanguage,
        setRadialMarkingMode,
        setRadialMenuTrigger,
        setReducedMotion,
        setRibbonOrder,
        setTheme,
        setWindowHeaderMode,
        setWindowHoverFocus,
        settingsController,
        state,
        vaultController,
    } = context;
    if (!config || typeof config !== "object") {
        return;
    }
    const globalDomains = config?.effective?.global;
    if (!globalDomains || typeof globalDomains !== "object") {
        return;
    }
    const capturedWriteState = applyOptions?.capturedWriteState ?? null;
    const currentWriteState = readConfigWriteState(context);
    const skipTheme = shouldSkipSettingFromSnapshot("theme", capturedWriteState, currentWriteState);
    const savedTheme = globalDomains?.global?.theme;
    const currentThemePreference = state.themePreference ?? state.theme;
    if (
        !skipTheme &&
        (savedTheme === "light" || savedTheme === "dark" || savedTheme === "system") &&
        savedTheme !== currentThemePreference
    ) {
        setTheme(savedTheme);
    }
    const skipLanguage = shouldSkipSettingFromSnapshot(
        "language",
        capturedWriteState,
        currentWriteState
    );
    const savedLanguage = globalDomains?.global?.language;
    if (!skipLanguage && typeof savedLanguage === "string" && savedLanguage.length > 0) {
        if (typeof setLanguage === "function") {
            setLanguage(savedLanguage, { persist: false });
        } else {
            vaultController.setLanguage(savedLanguage);
        }
    }
    const appConfiguration = globalDomains?.app;
    const skipHeader = shouldSkipSettingFromSnapshot(
        "headerMode",
        capturedWriteState,
        currentWriteState
    );
    if (
        !skipHeader &&
        (appConfiguration?.window_header_mode === "auto" ||
            appConfiguration?.window_header_mode === "pinned")
    ) {
        setWindowHeaderMode(appConfiguration.window_header_mode, { persist: false });
    }
    const skipContextMenuMode = shouldSkipSettingFromSnapshot(
        "contextMenuMode",
        capturedWriteState,
        currentWriteState
    );
    if (
        !skipContextMenuMode &&
        (appConfiguration?.context_menu_mode === "classic" ||
            appConfiguration?.context_menu_mode === "radial_default" ||
            appConfiguration?.context_menu_mode === "radial_trigger") &&
        appConfiguration.context_menu_mode !== state.contextMenuMode
    ) {
        setContextMenuMode?.(appConfiguration.context_menu_mode, { persist: false });
    }
    const skipRadialMenuTrigger = shouldSkipSettingFromSnapshot(
        "radialMenuTrigger",
        capturedWriteState,
        currentWriteState
    );
    if (
        !skipRadialMenuTrigger &&
        typeof appConfiguration?.radial_menu_trigger === "string" &&
        appConfiguration.radial_menu_trigger.length > 0 &&
        appConfiguration.radial_menu_trigger !== state.radialMenuTrigger
    ) {
        setRadialMenuTrigger?.(appConfiguration.radial_menu_trigger, { persist: false });
    }
    const skipRadialMarkingMode = shouldSkipSettingFromSnapshot(
        "radialMarkingMode",
        capturedWriteState,
        currentWriteState
    );
    if (
        !skipRadialMarkingMode &&
        typeof appConfiguration?.radial_marking_mode === "boolean" &&
        appConfiguration.radial_marking_mode !== state.radialMarkingMode
    ) {
        setRadialMarkingMode?.(appConfiguration.radial_marking_mode, { persist: false });
    }
    const skipWindowHoverFocus = shouldSkipSettingFromSnapshot(
        "windowHoverFocus",
        capturedWriteState,
        currentWriteState
    );
    if (
        !skipWindowHoverFocus &&
        typeof appConfiguration?.window_hover_focus === "boolean" &&
        appConfiguration.window_hover_focus !== state.windowHoverFocus
    ) {
        setWindowHoverFocus?.(appConfiguration.window_hover_focus, { persist: false });
    }
    const skipReducedMotion = shouldSkipSettingFromSnapshot(
        "reducedMotion",
        capturedWriteState,
        currentWriteState
    );
    if (
        !skipReducedMotion &&
        (appConfiguration?.reduced_motion === "system" ||
            appConfiguration?.reduced_motion === "reduce" ||
            appConfiguration?.reduced_motion === "no-preference") &&
        appConfiguration.reduced_motion !== state.reducedMotion
    ) {
        setReducedMotion?.(appConfiguration.reduced_motion, { persist: false });
    }
    const skipRibbonOrder = shouldSkipSettingFromSnapshot(
        "ribbonOrder",
        capturedWriteState,
        currentWriteState
    );
    if (
        !skipRibbonOrder &&
        appConfiguration &&
        typeof appConfiguration === "object" &&
        Object.prototype.hasOwnProperty.call(appConfiguration, "ribbon_order")
    ) {
        setRibbonOrder?.(appConfiguration.ribbon_order, { persist: false });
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
    if (typeof appConfiguration?.vault_watch_enabled === "boolean") {
        state.vaultWatchEnabled = appConfiguration.vault_watch_enabled;
        settingsController.setVaultWatchEnabled?.(
            state.vaultWatchEnabled,
            state.vaultSnapshot !== null
        );
    }
    const coreConfiguration = globalDomains?.core;
    if (coreConfiguration && typeof coreConfiguration === "object") {
        const rawExcluded = coreConfiguration.excluded_paths;
        const normalizedExcluded = Array.isArray(rawExcluded)
            ? rawExcluded.filter((item) => typeof item === "string")
            : typeof rawExcluded === "string" && rawExcluded.trim().length > 0
              ? [rawExcluded.trim()]
              : [];
        settingsController.setVaultExcludedPaths?.(
            normalizedExcluded,
            state.vaultSnapshot !== null,
            state.vaultSnapshot?.vaultPath ?? null
        );
        const rawImageTagStorage = coreConfiguration.image_tag_storage;
        const normalizedImageTagStorage =
            typeof rawImageTagStorage === "string" &&
            rawImageTagStorage.trim().toLowerCase() === "embedded"
                ? "embedded"
                : "sidecar";
        settingsController.setImageTagStorage?.(
            normalizedImageTagStorage,
            state.vaultSnapshot !== null,
            state.vaultSnapshot?.vaultPath ?? null
        );
    }
    const pluginsConfiguration = globalDomains?.plugins;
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
    const loggingConfiguration = globalDomains?.logging;
    if (loggingConfiguration && typeof loggingConfiguration === "object") {
        syncShellLoggingPolicy(state, loggingConfiguration);
    }
    const thumbnailsConfiguration = globalDomains?.thumbnails;
    if (thumbnailsConfiguration && typeof thumbnailsConfiguration === "object") {
        settingsController.setThumbnailLimits?.({
            maxCacheMb:
                typeof thumbnailsConfiguration.max_cache_mb === "number"
                    ? thumbnailsConfiguration.max_cache_mb
                    : undefined,
            maxSourceFileMb:
                typeof thumbnailsConfiguration.max_source_file_mb === "number"
                    ? thumbnailsConfiguration.max_source_file_mb
                    : undefined,
        });
    }
}

/**
 * Paginates `listEntitiesPage` until all indexed entities are collected, falling back to
 * `listEntities({})` only when neither `getVaultSnapshot` nor `listEntitiesPage` is available.
 * Aborts early on stale vault transitions or non-advancing cursors/offsets.
 * @param {StratomiconTransport} transport Active backend transport adapter.
 * @param {() => boolean} isStale Stale vault-transition or disposal predicate.
 * @returns {Promise<Array<EntitySummary> | null>}
 */
async function fetchAllHydrationEntities(transport, isStale) {
    if (typeof transport.listEntitiesPage === "function") {
        /** @type {Array<EntitySummary>} */
        const collected = [];
        /** @type {string | null} */
        let cursor = null;
        /** @type {number | null} */
        let offset = null;
        let previousOffset = 0;
        for (let pageIndex = 0; pageIndex < MAX_ENTITY_HYDRATION_PAGES; pageIndex += 1) {
            /** @type {EntityFilter} */
            const filter = { limit: ENTITY_HYDRATION_PAGE_LIMIT };
            if (cursor !== null) {
                filter.cursor = cursor;
            } else if (offset !== null) {
                filter.offset = offset;
            }
            const page = await transport.listEntitiesPage(filter);
            if (isStale()) {
                return null;
            }
            const items = Array.isArray(page?.items) ? page.items : [];
            for (const item of items) {
                collected.push(item);
            }
            if (!page?.hasMore || items.length === 0) {
                break;
            }
            if (typeof page.nextCursor === "string" && page.nextCursor.length > 0) {
                if (page.nextCursor === cursor) {
                    break;
                }
                cursor = page.nextCursor;
                offset = null;
                previousOffset = collected.length;
            } else if (
                typeof page.nextOffset === "number" &&
                Number.isSafeInteger(page.nextOffset) &&
                page.nextOffset > previousOffset
            ) {
                cursor = null;
                offset = page.nextOffset;
                previousOffset = page.nextOffset;
            } else {
                break;
            }
        }
        return collected;
    }
    if (typeof transport.listEntities === "function") {
        const listed = await transport.listEntities({});
        if (isStale()) {
            return null;
        }
        return Array.isArray(listed) ? listed : [];
    }
    return [];
}

/**
 * Normalizes a raw `getVaultSnapshot()` payload with fallback `vaultPath` and `stats`.
 * @param {VaultSnapshot | null | undefined} snapshot Backend vault snapshot payload.
 * @param {string} vaultPath Expected vault root path.
 * @param {IndexStats | null} fallbackStats Optional fallback index stats.
 * @returns {Omit<VaultSnapshot, "stats"> & { stats: IndexStats | null }}
 */
function normalizeHydrationVaultSnapshot(snapshot, vaultPath, fallbackStats) {
    return {
        entities: Array.isArray(snapshot?.entities) ? snapshot.entities : [],
        files: Array.isArray(snapshot?.files) ? snapshot.files : [],
        folders: Array.isArray(snapshot?.folders) ? snapshot.folders : [],
        indexHealth: snapshot?.indexHealth ?? null,
        stats: snapshot?.stats ?? fallbackStats ?? null,
        vaultPath:
            typeof snapshot?.vaultPath === "string" && snapshot.vaultPath.length > 0
                ? snapshot.vaultPath
                : vaultPath,
    };
}

/**
 * Fetches an untruncated vault snapshot for external vault hydration, preferring single-RPC
 * `getVaultSnapshot` and falling back to paginated entity listing plus file/folder RPCs.
 * @param {StratomiconTransport} transport Active backend transport adapter.
 * @param {string} vaultPath Vault root path.
 * @param {IndexStats | null} fallbackStats Optional fallback index stats.
 * @param {() => boolean} isStale Stale vault-transition or disposal predicate.
 * @returns {Promise<(Omit<VaultSnapshot, "stats"> & { stats: IndexStats | null }) | null>}
 */
async function fetchHydrationVaultSnapshot(transport, vaultPath, fallbackStats, isStale) {
    if (typeof transport.getVaultSnapshot === "function") {
        const snapshot = await transport.getVaultSnapshot();
        if (isStale()) {
            return null;
        }
        return normalizeHydrationVaultSnapshot(snapshot, vaultPath, fallbackStats);
    }
    const [entities, files, folders] = await Promise.all([
        fetchAllHydrationEntities(transport, isStale),
        typeof transport.listVaultFiles === "function"
            ? transport.listVaultFiles()
            : Promise.resolve([]),
        typeof transport.listFolders === "function"
            ? transport.listFolders()
            : Promise.resolve([]),
    ]);
    if (entities === null || isStale()) {
        return null;
    }
    return {
        entities,
        files,
        folders,
        stats: fallbackStats ?? null,
        vaultPath,
    };
}

/**
 * Hydrates entities, files, folders, config, and session state for an externally opened vault,
 * aborting cleanly after every await if the vault transition generation becomes stale.
 * @param {Record<string, any>} context Event runtime context.
 * @param {string} vaultPath Vault root path.
 * @param {IndexStats | null} stats Optional vault index stats.
 * @param {number | null} existingGeneration Optional caller-captured transition generation.
 * @param {{ preloadedConfig?: SettingsSnapshot | null, preloadedSnapshot?: VaultSnapshot | null, skipConfigFetch?: boolean } | null} [hydrateOptions] Optional bootstrap/resync preloaded data.
 * @returns {Promise<(Omit<VaultSnapshot, "stats"> & { stats: IndexStats | null }) | null>}
 */
async function hydrateVaultSnapshot(
    context,
    vaultPath,
    stats,
    existingGeneration,
    hydrateOptions = null
) {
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
    const isStale = () => isStaleVaultTransition(runtimeState, transitionGeneration);
    runtimeState.activatingVaultPath = vaultPath;
    let hydratedSnapshot;
    try {
        hydratedSnapshot = hydrateOptions?.preloadedSnapshot
            ? normalizeHydrationVaultSnapshot(hydrateOptions.preloadedSnapshot, vaultPath, stats)
            : await fetchHydrationVaultSnapshot(state.transport, vaultPath, stats, isStale);
    } catch (error) {
        if (runtimeState.vaultTransitionGeneration === transitionGeneration) {
            runtimeState.activatingVaultPath = null;
        }
        throw error;
    }
    if (hydratedSnapshot === null || isStale()) {
        return null;
    }
    state.vaultSnapshot = hydratedSnapshot;
    runtimeState.vaultSnapshotEpoch = state.activeVaultEpoch;
    const skipConfigFetch = Boolean(hydrateOptions?.skipConfigFetch);
    if (!skipConfigFetch && typeof state.transport.getSettings === "function") {
        try {
            const capturedWriteState = readConfigWriteState(context);
            const capturedConfigGeneration = context.nextConfigFetchGeneration?.();
            const config = await state.transport.getSettings();
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return null;
            }
            if (
                typeof context.getConfigFetchGeneration !== "function" ||
                context.getConfigFetchGeneration() === capturedConfigGeneration
            ) {
                applyConfigSnapshotToShell(config, { capturedWriteState });
            }
        } catch (error) {
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.events.settings_refresh_failed",
                { error: formatShellError(error), trigger: "hydrate_vault" },
                null
            );
            // Keep existing config snapshot on transient config fetch error.
        }
    } else if (hydrateOptions?.preloadedConfig) {
        const capturedWriteState = readConfigWriteState(context);
        applyConfigSnapshotToShell(hydrateOptions.preloadedConfig, { capturedWriteState });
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
    if (runtimeState.vaultTransitionGeneration === transitionGeneration) {
        runtimeState.activatingVaultPath = null;
    }
    notify(`Opened vault at ${vaultPath}.`, "info");
    return hydratedSnapshot;
}

/**
 * Compares two vault paths after normalizing separators, verbatim prefixes, and trailing slashes
 * to match Rust Core `VaultPath::parse`.
 * @param {string | null | undefined} left First vault path candidate.
 * @param {string | null | undefined} right Second vault path candidate.
 * @returns {boolean}
 */
function isSameVaultPath(left, right) {
    const normalizedLeft = normalizeComparableVaultPath(left);
    if (normalizedLeft === null) {
        return false;
    }
    return normalizedLeft === normalizeComparableVaultPath(right);
}

/**
 * Normalizes a vault path string to canonical forward-slash form matching Rust Core
 * `VaultPath::parse` for cross-platform equality checks.
 * @param {string | null | undefined} rawPath Raw vault path string.
 * @returns {string | null}
 */
function normalizeComparableVaultPath(rawPath) {
    if (typeof rawPath !== "string") {
        return null;
    }
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) {
        return null;
    }
    const joinSegments = (value) =>
        value
            .split(/[/\\]/)
            .filter((segment) => segment.length > 0)
            .join("/");
    const formatDrive = (driveAndRest) => {
        if (driveAndRest.length >= 3 && /^[A-Za-z]:[/\\]/.test(driveAndRest)) {
            const drive = driveAndRest.slice(0, 2);
            const rest = joinSegments(driveAndRest.slice(3));
            return rest.length > 0 ? `${drive}/${rest}` : `${drive}/`;
        }
        return null;
    };
    const formatUnc = (uncRest) => {
        if (uncRest.startsWith("/") || uncRest.startsWith("\\")) {
            return null;
        }
        const joined = joinSegments(uncRest);
        return joined.includes("/") ? `//${joined}` : null;
    };

    if ((trimmed.startsWith("\\\\") || trimmed.startsWith("//")) && trimmed[2] === "?") {
        if (trimmed.length === 3) {
            return null;
        }
        if (trimmed[3] === "\\" || trimmed[3] === "/") {
            const verbatimRest = trimmed.slice(4);
            if (/^unc[/\\]/i.test(verbatimRest)) {
                return formatUnc(verbatimRest.slice(4));
            }
            return formatDrive(verbatimRest);
        }
    }
    if (trimmed.startsWith("\\\\")) {
        return formatUnc(trimmed.slice(2));
    }
    if (trimmed.startsWith("//") && trimmed[2] !== "/" && trimmed[2] !== "\\") {
        return formatUnc(trimmed.slice(2));
    }
    const driveNormalized = formatDrive(trimmed);
    if (driveNormalized !== null) {
        return driveNormalized;
    }
    const hasPosixRoot = trimmed.startsWith("/");
    const joined = joinSegments(trimmed);
    if (joined.length === 0) {
        return hasPosixRoot ? "/" : null;
    }
    return hasPosixRoot ? `/${joined}` : joined;
}

/**
 * Captures the current per-setting pending/generation snapshot used to prevent config round-trip TOCTOU.
 * @param {Record<string, any>} context Event controller options or runtime context.
 * @returns {ConfigWriteStateSnapshot}
 */
function readConfigWriteState(context) {
    if (typeof context.captureConfigWriteState === "function") {
        return context.captureConfigWriteState();
    }
    return {
        contextMenuMode: {
            pending:
                typeof context.hasPendingContextMenuModeWrite === "function" &&
                context.hasPendingContextMenuModeWrite(),
            writeGeneration: 0,
        },
        headerMode: {
            pending:
                typeof context.hasPendingHeaderModeWrite === "function" &&
                context.hasPendingHeaderModeWrite(),
            writeGeneration: 0,
        },
        language: {
            pending:
                typeof context.hasPendingLanguageWrite === "function" &&
                context.hasPendingLanguageWrite(),
            writeGeneration: 0,
        },
        radialMarkingMode: {
            pending:
                typeof context.hasPendingRadialMarkingModeWrite === "function" &&
                context.hasPendingRadialMarkingModeWrite(),
            writeGeneration: 0,
        },
        radialMenuTrigger: {
            pending:
                typeof context.hasPendingRadialMenuTriggerWrite === "function" &&
                context.hasPendingRadialMenuTriggerWrite(),
            writeGeneration: 0,
        },
        reducedMotion: {
            pending:
                typeof context.hasPendingReducedMotionWrite === "function" &&
                context.hasPendingReducedMotionWrite(),
            writeGeneration: 0,
        },
        ribbonOrder: {
            pending:
                typeof context.hasPendingRibbonOrderWrite === "function" &&
                context.hasPendingRibbonOrderWrite(),
            writeGeneration: 0,
        },
        theme: {
            pending:
                typeof context.hasPendingThemeWrite === "function" &&
                context.hasPendingThemeWrite(),
            writeGeneration: 0,
        },
        windowHoverFocus: {
            pending:
                typeof context.hasPendingWindowHoverFocusWrite === "function" &&
                context.hasPendingWindowHoverFocusWrite(),
            writeGeneration: 0,
        },
    };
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
    const interruptedActivationPath =
        runtimeState.activatingVaultPath ?? runtimeState.openingVaultPath ?? null;
    let pendingHydrationPath = interruptedActivationPath;
    const transitionGeneration = advanceVaultTransitionGeneration(runtimeState);
    context.clearPendingOpenState?.();
    const previousVaultEpoch = state.activeVaultEpoch;
    context.nextConfigFetchGeneration?.();
    context.nextPluginsFetchGeneration?.();
    try {
        const runtime = await state.transport.getRuntimeStatus();
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
        const isSseReconnect = envelope?.event?.reason === "sse_reconnected";
        const runtimeSeqReset =
            isSseReconnect &&
            Number.isFinite(runtime.eventSeq) &&
            runtime.eventSeq < state.lastCoreEventSeq;
        const runtimeEpochReset =
            isSseReconnect &&
            Number.isFinite(runtime.vaultEpoch) &&
            runtime.vaultEpoch < state.activeVaultEpoch;
        if (runtimeSeqReset || runtimeEpochReset) {
            if (Number.isFinite(runtime.eventSeq)) {
                state.lastCoreEventSeq = Math.max(0, runtime.eventSeq);
            }
            if (Number.isFinite(runtime.vaultEpoch)) {
                state.activeVaultEpoch = Math.max(0, runtime.vaultEpoch);
            }
            /** @type {{ resetSequence?: (nextSeq: number, nextVaultEpoch?: number) => void } | null} */ (
                state.coreEventUnsubscribe
            )?.resetSequence?.(state.lastCoreEventSeq, state.activeVaultEpoch);
            logShellDiagnostic(
                state,
                "info",
                "transport",
                "shell.events.sequence_reset",
                {
                    eventSeq: state.lastCoreEventSeq,
                    reason: "sse_reconnected",
                    vaultEpoch: state.activeVaultEpoch,
                },
                "Reset event sequence after SSE reconnect."
            );
        } else {
            if (Number.isFinite(runtime.eventSeq)) {
                state.lastCoreEventSeq = Math.max(state.lastCoreEventSeq, runtime.eventSeq);
            }
            if (Number.isFinite(runtime.vaultEpoch)) {
                state.activeVaultEpoch = Math.max(state.activeVaultEpoch, runtime.vaultEpoch);
            }
        }
        const isRuntimeVaultOpen =
            runtime.vaultState === "open" && typeof runtime.vaultPath === "string";
        const sameOpenVault =
            !runtimeSeqReset &&
            !runtimeEpochReset &&
            isRuntimeVaultOpen &&
            !isSameVaultPath(interruptedActivationPath, runtime.vaultPath) &&
            state.vaultSnapshot !== null &&
            isSameVaultPath(state.vaultSnapshot.vaultPath, runtime.vaultPath) &&
            (!Number.isFinite(runtime.vaultEpoch) || runtime.vaultEpoch === previousVaultEpoch);
        if (isRuntimeVaultOpen && !sameOpenVault) {
            pendingHydrationPath = runtime.vaultPath;
            if (
                Number.isFinite(runtime.vaultEpoch) &&
                runtime.vaultEpoch !== previousVaultEpoch &&
                state.vaultSnapshot !== null &&
                isSameVaultPath(state.vaultSnapshot.vaultPath, runtime.vaultPath)
            ) {
                state.vaultSnapshot = { ...state.vaultSnapshot, stats: null };
            }
        }
        if (!sameOpenVault) {
            pluginManager.unloadExternalUiPlugins();
        }
        const hasGetSettings = typeof state.transport.getSettings === "function";
        const hasSettingsGet = typeof state.transport.settingsGet === "function";
        const capturedWriteState = hasGetSettings ? readConfigWriteState(context) : null;
        const capturedConfigGeneration =
            hasGetSettings || hasSettingsGet ? context.nextConfigFetchGeneration?.() : undefined;
        const [fetchedConfig, contextMenusResult] = await Promise.all([
            hasGetSettings ? state.transport.getSettings() : Promise.resolve(null),
            hasSettingsGet
                ? state.transport
                      .settingsGet({
                          key: null,
                          scope: { kind: "global", name: "context-menus" },
                          view: "device",
                      })
                      .catch(() => null)
                : Promise.resolve(null),
            refreshWindowState(),
            settingsController.refreshServerStatus(),
            vaultController.refreshVaults(),
        ]);
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
        /** @type {SettingsSnapshot | null} */
        let refreshedSettings = null;
        const isCurrentConfigFetch =
            typeof context.getConfigFetchGeneration !== "function" ||
            context.getConfigFetchGeneration() === capturedConfigGeneration;
        if (isCurrentConfigFetch) {
            if (hasGetSettings && fetchedConfig !== null) {
                refreshedSettings = fetchedConfig;
                applyConfigSnapshotToShell(fetchedConfig, { capturedWriteState });
                emit("settings:changed", fetchedConfig);
            }
            if (hasSettingsGet && contextMenusResult !== null) {
                state.customContextMenus = extractContextMenusConfigFromEntries(
                    contextMenusResult?.entries
                );
                settingsController.setCustomContextMenus?.(state.customContextMenus);
            } else if (refreshedSettings?.effective?.global?.["context-menus"]) {
                state.customContextMenus = extractContextMenusConfigFromEntries(
                    refreshedSettings.effective.global["context-menus"]
                );
                settingsController.setCustomContextMenus?.(state.customContextMenus);
            }
        }
        const capturedPluginsGeneration = context.nextPluginsFetchGeneration?.();
        const plugins = await settingsController.refreshPluginsList();
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
        const isCurrentPluginsFetch = () =>
            typeof context.getPluginsFetchGeneration !== "function" ||
            context.getPluginsFetchGeneration() === capturedPluginsGeneration;
        if (isCurrentPluginsFetch()) {
            await pluginManager.reconcileUiPlugins(plugins);
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return;
            }
            context.markPluginsReconciledForEpoch?.(state.activeVaultEpoch);
        } else {
            await context.awaitPendingPluginsReconcile?.();
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return;
            }
        }
        if (isCurrentPluginsFetch()) {
            await settingsController.refreshFileHandlers();
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return;
            }
        }
        let catalogAlreadyHydrated = false;
        if (isRuntimeVaultOpen) {
            settingsController.setExternalPluginsPath(
                runtime.externalPluginsPath ?? deriveExternalPluginsPath(runtime.vaultPath)
            );
            settingsController.setExternalPluginErrors?.(runtime.externalPluginErrors ?? []);
            if (!sameOpenVault) {
                const preserveStats =
                    isSameVaultPath(state.vaultSnapshot?.vaultPath, runtime.vaultPath) &&
                    (!Number.isFinite(runtime.vaultEpoch) ||
                        runtime.vaultEpoch === previousVaultEpoch);
                const hydrated = await hydrateVaultSnapshot(
                    context,
                    runtime.vaultPath,
                    preserveStats ? (state.vaultSnapshot?.stats ?? null) : null,
                    transitionGeneration,
                    {
                        preloadedConfig: refreshedSettings,
                        skipConfigFetch: refreshedSettings !== null,
                    }
                );
                if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                    return;
                }
                if (hydrated !== null) {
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
    } catch (error) {
        if (
            !isStaleVaultTransition(runtimeState, transitionGeneration) &&
            pendingHydrationPath !== null &&
            isSameVaultPath(state.vaultSnapshot?.vaultPath, pendingHydrationPath)
        ) {
            runtimeState.activatingVaultPath = pendingHydrationPath;
        }
        logShellDiagnostic(
            state,
            "warn",
            "ui",
            "shell.events.resync_failed",
            {
                error: formatShellError(error),
                reason: typeof envelope?.event?.reason === "string" ? envelope.event.reason : "",
            },
            null
        );
        // Best-effort resync; plugins also receive `core:resync` below.
    }
    if (!isStaleVaultTransition(runtimeState, transitionGeneration)) {
        emit("core:resync", envelope);
    }
}

/**
 * Reconciles settings, window chrome, server status, plugins, and file handlers on `settings_changed`.
 * @param {Record<string, any>} context Event runtime context.
 * @param {CoreEventEnvelope} envelope Settings change envelope.
 * @returns {Promise<void>}
 */
async function reconcileExternalConfigChanged(context, envelope) {
    const {
        applyConfigSnapshotToShell,
        emit,
        getConfigFetchGeneration,
        getPluginsFetchGeneration,
        nextConfigFetchGeneration,
        nextPluginsFetchGeneration,
        pluginManager,
        refreshWindowState,
        runtimeState,
        settingsController,
        state,
    } = context;
    if (runtimeState.disposed) {
        return;
    }
    if (
        Number.isFinite(envelope?.vaultEpoch) &&
        envelope.vaultEpoch > state.activeVaultEpoch
    ) {
        state.activeVaultEpoch = envelope.vaultEpoch;
    }
    const capturedTransitionGeneration = runtimeState.vaultTransitionGeneration ?? 0;
    const capturedVaultEpoch = state.activeVaultEpoch;
    const capturedConfigGeneration = nextConfigFetchGeneration();
    const isStaleVault = () =>
        isStaleVaultTransition(runtimeState, capturedTransitionGeneration) ||
        state.activeVaultEpoch !== capturedVaultEpoch;

    /** @type {SettingsSnapshot | null} */
    let refreshedSettings = null;
    if (typeof state.transport?.getSettings === "function") {
        try {
            const capturedWriteState = readConfigWriteState(context);
            const config = await state.transport.getSettings();
            if (isStaleVault()) {
                return;
            }
            if (getConfigFetchGeneration() === capturedConfigGeneration) {
                refreshedSettings = config;
                applyConfigSnapshotToShell(config, { capturedWriteState, captureOnEnable: true });
                emit("settings:changed", config);
            }
        } catch (error) {
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.events.settings_refresh_failed",
                { error: formatShellError(error), trigger: "settings_changed" },
                null
            );
            // Keep existing shell state if settings reload fails transiently.
        }
    }
    if (isStaleVault()) {
        return;
    }
    const scopeKind = envelope.event?.scope?.kind ?? null;
    const scopeName = envelope.event?.scope?.name ?? null;
    const isGlobalScope = scopeKind === "global" || scopeKind === null;
    const keys = Array.isArray(envelope.event?.keys) ? envelope.event.keys : [];
    if (
        (isGlobalScope && scopeName === "context-menus") ||
        keys.length === 0
    ) {
        if (typeof state.transport?.settingsGet === "function") {
            try {
                const contextMenusResult = await state.transport.settingsGet({
                    key: null,
                    scope: { kind: "global", name: "context-menus" },
                    view: "device",
                });
                if (!isStaleVault() && getConfigFetchGeneration() === capturedConfigGeneration) {
                    state.customContextMenus = extractContextMenusConfigFromEntries(
                        contextMenusResult?.entries
                    );
                    settingsController.setCustomContextMenus?.(state.customContextMenus);
                }
            } catch {
                // Ignore transient context-menu refresh failures.
            }
        } else if (refreshedSettings?.effective?.global?.["context-menus"]) {
            state.customContextMenus = extractContextMenusConfigFromEntries(
                refreshedSettings.effective.global["context-menus"]
            );
            settingsController.setCustomContextMenus?.(state.customContextMenus);
        }
    }
    if (isGlobalScope && (scopeName === "app" || keys.includes("window_frame"))) {
        await refreshWindowState();
        if (isStaleVault()) {
            return;
        }
    }
    if (isGlobalScope && scopeName === "server") {
        await settingsController.refreshServerStatus();
        if (isStaleVault()) {
            return;
        }
    }
    if (isGlobalScope && scopeName === "plugins") {
        const reconcileScopePlugins = async () => {
            const capturedPluginsGeneration = nextPluginsFetchGeneration?.();
            const isCurrentPluginsFetch = () =>
                typeof getPluginsFetchGeneration !== "function" ||
                getPluginsFetchGeneration() === capturedPluginsGeneration;
            const plugins = await settingsController.refreshPluginsList();
            if (isStaleVault()) {
                return false;
            }
            if (isCurrentPluginsFetch()) {
                await pluginManager.reconcileUiPlugins(plugins);
                if (isStaleVault()) {
                    return false;
                }
                context.pruneRibbonOrderForDisabledPlugins?.(plugins);
                context.markPluginsReconciledForEpoch?.(capturedVaultEpoch);
            }
            if (isCurrentPluginsFetch()) {
                await settingsController.refreshFileHandlers();
                if (isStaleVault()) {
                    return false;
                }
            }
            if (isCurrentPluginsFetch()) {
                emit("plugins:changed", { plugins });
            }
            return true;
        };
        const shouldContinue = await (typeof context.trackPluginsReconcile === "function"
            ? context.trackPluginsReconcile(reconcileScopePlugins())
            : reconcileScopePlugins());
        if (!shouldContinue) {
            return;
        }
    } else if (
        (isGlobalScope &&
            (scopeName === "file-handling" ||
                scopeName === "file_handling" ||
                scopeName === "link-handling" ||
                scopeName === "link_handling")) ||
        keys.length === 0
    ) {
        await settingsController.refreshFileHandlers();
        if (isStaleVault()) {
            return;
        }
    }
    if (!isStaleVault()) {
        emit("core:settings:changed", envelope);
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
    if (
        Number.isFinite(envelope?.vaultEpoch) &&
        envelope.vaultEpoch > state.activeVaultEpoch
    ) {
        state.activeVaultEpoch = envelope.vaultEpoch;
    }
    const capturedTransitionGeneration = runtimeState.vaultTransitionGeneration ?? 0;
    const capturedVaultEpoch = state.activeVaultEpoch;
    const capturedPluginsGeneration = nextPluginsFetchGeneration();
    const isStale = () =>
        isStaleVaultTransition(runtimeState, capturedTransitionGeneration) ||
        state.activeVaultEpoch !== capturedVaultEpoch ||
        getPluginsFetchGeneration() !== capturedPluginsGeneration;

    const runPluginsReconcile = async () => {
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
        context.pruneRibbonOrderForDisabledPlugins?.(plugins);
        context.markPluginsReconciledForEpoch?.(capturedVaultEpoch);
        emit("plugins:changed", { plugins });
        emit("core:plugins:changed", envelope);
        if (
            typeof settingsController.setExternalPluginErrors === "function" &&
            typeof state.transport?.getRuntimeStatus === "function"
        ) {
            void state.transport
                .getRuntimeStatus()
                .then((runtime) => {
                    if (!isStale()) {
                        settingsController.setExternalPluginErrors?.(
                            runtime?.externalPluginErrors ?? []
                        );
                    }
                })
                .catch((error) => {
                    logShellDiagnostic(
                        state,
                        "warn",
                        "ui",
                        "shell.events.runtime_status_failed",
                        { error: formatShellError(error), trigger: "plugins_changed" },
                        null
                    );
                });
        }
    };
    await (typeof context.trackPluginsReconcile === "function"
        ? context.trackPluginsReconcile(runPluginsReconcile())
        : runPluginsReconcile());
}

/**
 * Reconciles plugins, vaults, and optional snapshot hydration on an external `vault_opened` event.
 * @param {Record<string, any>} context Event runtime context.
 * @param {CoreEventEnvelope} envelope Vault opened event envelope.
 * @param {number} [previousVaultEpoch] Optional pre-event active vault epoch.
 * @returns {Promise<void>}
 */
async function reconcileExternalVaultOpened(context, envelope, previousVaultEpoch) {
    const {
        getPluginsFetchGeneration,
        nextPluginsFetchGeneration,
        notify,
        pluginManager,
        runtimeState,
        settingsController,
        state,
        vaultController,
    } = context;
    if (runtimeState.disposed) {
        return;
    }
    const openedPath =
        typeof envelope.event?.vaultPath === "string" ? envelope.event.vaultPath : null;
    if (openedPath !== null && isSameVaultPath(state.openingVaultPath, openedPath)) {
        return;
    }
    const baselineEpoch =
        typeof previousVaultEpoch === "number" && Number.isFinite(previousVaultEpoch)
            ? previousVaultEpoch
            : typeof runtimeState.vaultSnapshotEpoch === "number" &&
                Number.isFinite(runtimeState.vaultSnapshotEpoch)
              ? runtimeState.vaultSnapshotEpoch
              : state.activeVaultEpoch;
    if (Number.isFinite(envelope.vaultEpoch) && envelope.vaultEpoch > state.activeVaultEpoch) {
        state.activeVaultEpoch = envelope.vaultEpoch;
    }
    const isHigherEpochReopen =
        openedPath !== null &&
        state.vaultSnapshot !== null &&
        isSameVaultPath(state.vaultSnapshot.vaultPath, openedPath) &&
        !isSameVaultPath(state.openingVaultPath, openedPath) &&
        Number.isFinite(envelope.vaultEpoch) &&
        envelope.vaultEpoch > baselineEpoch;
    const alreadyTracked =
        openedPath === null ||
        isSameVaultPath(state.openingVaultPath, openedPath) ||
        (!isHigherEpochReopen && isSameVaultPath(state.vaultSnapshot?.vaultPath, openedPath));
    const transitionGeneration = alreadyTracked
        ? (runtimeState.vaultTransitionGeneration ?? 0)
        : advanceVaultTransitionGeneration(runtimeState);
    if (!alreadyTracked) {
        context.clearPendingOpenState?.();
    }

    if (
        !alreadyTracked &&
        state.vaultSnapshot !== null &&
        (isHigherEpochReopen || !isSameVaultPath(state.vaultSnapshot.vaultPath, openedPath))
    ) {
        pluginManager.unloadExternalUiPlugins();
        settingsController.setExternalPluginErrors?.([]);
    }

    const reconcileOpenedPlugins = async () => {
        const capturedPluginsGeneration = nextPluginsFetchGeneration?.();
        const isCurrentPluginsFetch = () =>
            typeof getPluginsFetchGeneration !== "function" ||
            getPluginsFetchGeneration() === capturedPluginsGeneration;
        const plugins = await settingsController.refreshPluginsList();
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return { reconciled: false, shouldContinue: false };
        }
        if (isCurrentPluginsFetch()) {
            await settingsController.refreshFileHandlers();
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return { reconciled: false, shouldContinue: false };
            }
        }
        let reconciled = false;
        if (isCurrentPluginsFetch()) {
            await pluginManager.reconcileUiPlugins(plugins, { skipDefaultWindow: true });
            if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
                return { reconciled: false, shouldContinue: false };
            }
            context.markPluginsReconciledForEpoch?.(state.activeVaultEpoch);
            reconciled = true;
        }
        return { reconciled, shouldContinue: true };
    };
    const reconcileOutcome = await (typeof context.trackPluginsReconcile === "function"
        ? context.trackPluginsReconcile(reconcileOpenedPlugins())
        : reconcileOpenedPlugins());
    if (!reconcileOutcome.shouldContinue) {
        return;
    }
    if (!reconcileOutcome.reconciled) {
        await context.awaitPendingPluginsReconcile?.();
        if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
            return;
        }
    }
    await vaultController.refreshVaults();
    if (isStaleVaultTransition(runtimeState, transitionGeneration)) {
        return;
    }
    if (
        openedPath === null ||
        isSameVaultPath(state.openingVaultPath, openedPath) ||
        (!isHigherEpochReopen && isSameVaultPath(state.vaultSnapshot?.vaultPath, openedPath))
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
            if (
                typeof settingsController.setExternalPluginErrors === "function" &&
                typeof state.transport?.getRuntimeStatus === "function"
            ) {
                void state.transport
                    .getRuntimeStatus()
                    .then((runtime) => {
                        if (!isStaleVaultTransition(runtimeState, transitionGeneration)) {
                            settingsController.setExternalPluginErrors?.(
                                runtime?.externalPluginErrors ?? []
                            );
                        }
                    })
                    .catch((error) => {
                        logShellDiagnostic(
                            state,
                            "warn",
                            "ui",
                            "shell.events.runtime_status_failed",
                            { error: formatShellError(error), trigger: "vault_opened" },
                            null
                        );
                    });
            }
        }
    } catch (error) {
        if (!isStaleVaultTransition(runtimeState, transitionGeneration)) {
            logShellDiagnostic(
                state,
                "error",
                "ui",
                "shell.events.vault_hydration_failed",
                { error: formatShellError(error) },
                null
            );
            notify(formatShellError(error), "error");
        }
    }
}

/**
 * Returns true when a local write for `settingName` was in flight before `getSettings()`, is still
 * pending now, or committed a newer local generation during the settings fetch round-trip.
 * @param {keyof ConfigWriteStateSnapshot} settingName Setting slot name.
 * @param {ConfigWriteStateSnapshot | null} capturedWriteState Pre-fetch state snapshot.
 * @param {ConfigWriteStateSnapshot} currentWriteState Post-fetch state snapshot.
 * @returns {boolean}
 */
function shouldSkipSettingFromSnapshot(settingName, capturedWriteState, currentWriteState) {
    const before = capturedWriteState?.[settingName] ?? null;
    const now = currentWriteState[settingName];
    const pendingBefore = Boolean(before?.pending);
    const hasPendingNow = Boolean(now?.pending);
    const generationChanged =
        before !== null && now !== undefined && now.writeGeneration !== before.writeGeneration;
    return pendingBefore || hasPendingNow || generationChanged;
}
