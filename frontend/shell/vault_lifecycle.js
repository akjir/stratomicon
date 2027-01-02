// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault open, activation, index rebuild, workspace-state toggle, and bounded window-close flush
 * workflows with monotonic transition-generation guards.
 */

import { logWindowIpcError } from "./chrome_bindings.js";
import { logShellDiagnostic, startShellPerfSpan } from "./diagnostics.js";
import {
    advanceVaultTransitionGeneration,
    deriveExternalPluginsPath,
    formatShellError,
    isStaleVaultTransition,
} from "./dom.js";

const WINDOW_CLOSE_FLUSH_TIMEOUT_MS = 500;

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
 * }} VaultLifecycleHostState
 */

/**
 * @typedef {{
 *   headerMode: { pending: boolean, writeGeneration: number },
 *   language: { pending: boolean, writeGeneration: number },
 *   reducedMotion: { pending: boolean, writeGeneration: number },
 *   theme: { pending: boolean, writeGeneration: number },
 * }} ConfigWriteStateSnapshot
 */

/**
 * Creates vault activation, open, transition-guard, rebuild, workspace-state setting, and window-close helpers.
 * @param {{ captureConfigWriteState?: () => ConfigWriteStateSnapshot, emitAsync: (eventName: string, payload?: unknown) => Promise<void>, flushPendingShellConfigWrites?: () => Promise<void>, getEventController: () => { applyConfigSnapshotToShell: (config: SettingsSnapshot | null | undefined, applyOptions?: { captureOnEnable?: boolean, capturedWriteState?: ConfigWriteStateSnapshot | null }) => void, awaitPendingPluginsReconcile?: () => Promise<void>, getConfigFetchGeneration?: () => number, getPluginsFetchGeneration?: () => number, hasReconciledPluginsForEpoch?: (epoch: number) => boolean, nextConfigFetchGeneration?: () => number, nextPluginsFetchGeneration?: () => number, reconcileActivatingVaultRuntime?: (runtime: RuntimeStatus | null, activeVaultPath: string, previousVaultEpoch?: number) => boolean, resetActivatingVaultBarrier?: () => void } | null, getPluginManager: () => ShellPluginManager | null, getSessionStateController: () => { captureAndFlushAll: () => Promise<boolean>, flush: (options?: { immediate?: boolean, keepalive?: boolean }) => Promise<boolean>, prepareForOpenVault: () => Promise<void>, resetSavedState: () => Promise<boolean>, restoreAllPendingPlugins: () => Promise<void>, setEnabled: (enabled: boolean) => void } | null, getSettingsController: () => ShellSettingsController | null, getTilingStage?: () => { canCloseAllWindows?: () => Promise<boolean> } | null, getVaultController: () => ShellVaultController | null, notify: (message: string, tone?: string) => void, state: VaultLifecycleHostState }} context Vault lifecycle dependencies.
 * @returns {{ activateVaultSnapshot: (snapshot: VaultSnapshot, statusMessage?: string | null) => Promise<VaultSnapshot | null>, flushAndCloseWindow: () => Promise<void>, flushSessionStateBeforeVaultChange: () => Promise<void>, handleResetWorkspaceState: () => Promise<void>, handleRestoreWorkspaceStateChange: (nextEnabled: boolean) => Promise<void>, openVaultPath: (rawPath: string | null, openOptions?: { mustExist?: boolean, seedIfEmpty?: boolean, throwOnError?: boolean }) => Promise<VaultSnapshot | null>, runVaultTransition: <T>(pendingTargetPath: string | null, executeMutation: (transition: { isStale: () => boolean, setTargetPath: (nextPath: string | null | undefined) => void }) => Promise<T>, transitionOptions?: { willSwitchVault?: boolean }) => Promise<T | null>, triggerRebuildIndex: () => Promise<IndexStats | null> }}
 */
export function createShellVaultLifecycle(context) {
    const {
        captureConfigWriteState,
        emitAsync,
        flushPendingShellConfigWrites,
        getEventController,
        getPluginManager,
        getSessionStateController,
        getSettingsController,
        getTilingStage,
        getVaultController,
        notify,
        state,
    } = context;

    let latestOpenAttemptToken = 0;

    const ensureAllWindowsCanClose = async () => {
        const stage = typeof getTilingStage === "function" ? getTilingStage() : null;
        if (!stage || typeof stage.canCloseAllWindows !== "function") {
            return true;
        }
        return await stage.canCloseAllWindows();
    };

    const flushSessionStateBeforeVaultChange = async () => {
        const sessionStateController = getSessionStateController();
        if (state.disposed || state.vaultSnapshot === null || sessionStateController === null) {
            return;
        }
        await sessionStateController.flush({ immediate: true });
    };

    /**
     * @param {VaultSnapshot} snapshot
     * @param {string | null} [statusMessage]
     * @returns {Promise<VaultSnapshot | null>}
     */
    const activateVaultSnapshot = async (snapshot, statusMessage = null) => {
        if (state.disposed) {
            return null;
        }
        const perfSpan = startShellPerfSpan(state, "core", "shell.perf.vault_activate");
        let activatedOk = false;
        const previousVaultPath = state.vaultSnapshot?.vaultPath ?? null;
        const previousVaultEpoch =
            typeof state.openingVaultBaselineEpoch === "number"
                ? Math.min(state.activeVaultEpoch, state.openingVaultBaselineEpoch)
                : state.activeVaultEpoch;
        const transitionGeneration = advanceVaultTransitionGeneration(state);
        const eventController = getEventController();
        eventController?.resetActivatingVaultBarrier?.();
        state.activatingVaultPath = snapshot.vaultPath;
        state.openingVaultBaselineEpoch = null;
        state.openingVaultOpenedEpoch = null;
        state.openingVaultRpcPending = false;
        state.vaultSnapshot = snapshot;

        try {
            const vaultController = getVaultController();
            const settingsController = getSettingsController();
            const pluginManager = getPluginManager();
            const sessionStateController = getSessionStateController();
            if (!vaultController || !settingsController || !pluginManager) {
                return null;
            }

            vaultController.setVaultPath(snapshot.vaultPath);
            settingsController.setExternalPluginsPath(deriveExternalPluginsPath(snapshot.vaultPath));

            const unloadedExternalPlugins =
                previousVaultPath !== null && previousVaultPath !== snapshot.vaultPath;
            if (unloadedExternalPlugins) {
                pluginManager.unloadExternalUiPlugins?.();
            }

            const capturedWriteState = captureConfigWriteState?.() ?? null;
            const capturedConfigGeneration = eventController?.nextConfigFetchGeneration?.();
            const capturedPluginsGeneration = eventController?.nextPluginsFetchGeneration?.();
            state.activatingVaultAwaitingRuntime = true;
            /** @type {RuntimeStatus | null} */
            let latestRuntime = null;
            /** @type {SettingsSnapshot | null} */
            let config = null;
            /** @type {Array<PluginDescriptor>} */
            let plugins = [];
            try {
                [latestRuntime, config, , plugins] = await Promise.all([
                    fetchOptionalRuntimeStatus(state),
                    fetchOptionalConfigSnapshot(state),
                    vaultController.refreshVaults(),
                    settingsController.refreshPluginsList(),
                    settingsController.refreshFileHandlers(),
                ]);
            } finally {
                if (state.vaultTransitionGeneration === transitionGeneration) {
                    state.activatingVaultAwaitingRuntime = false;
                }
            }
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            if (typeof eventController?.reconcileActivatingVaultRuntime === "function") {
                if (
                    eventController.reconcileActivatingVaultRuntime(
                        latestRuntime,
                        snapshot.vaultPath,
                        previousVaultEpoch
                    )
                ) {
                    return null;
                }
            } else if (latestRuntime !== null) {
                if (Number.isFinite(latestRuntime?.eventSeq)) {
                    state.lastCoreEventSeq = Math.max(state.lastCoreEventSeq, latestRuntime.eventSeq);
                }
                if (Number.isFinite(latestRuntime?.vaultEpoch)) {
                    state.activeVaultEpoch = Math.max(
                        state.activeVaultEpoch,
                        latestRuntime.vaultEpoch
                    );
                }
            }
            if (latestRuntime !== null) {
                settingsController.setExternalPluginErrors?.(
                    latestRuntime.externalPluginErrors ?? []
                );
            }
            if (
                config !== null &&
                (typeof eventController?.getConfigFetchGeneration !== "function" ||
                    eventController.getConfigFetchGeneration() === capturedConfigGeneration)
            ) {
                eventController?.applyConfigSnapshotToShell(config, { capturedWriteState });
            }
            state.vaultSnapshotEpoch = state.activeVaultEpoch;
            vaultController.setVaultPath(snapshot.vaultPath);

            const isCurrentPluginsFetch =
                typeof eventController?.getPluginsFetchGeneration !== "function" ||
                eventController.getPluginsFetchGeneration() === capturedPluginsGeneration;
            const needsSamePathEpochUnload =
                !unloadedExternalPlugins &&
                previousVaultPath !== null &&
                state.activeVaultEpoch !== previousVaultEpoch;
            if (isCurrentPluginsFetch) {
                if (needsSamePathEpochUnload) {
                    pluginManager.unloadExternalUiPlugins?.();
                }
                await pluginManager.reconcileUiPlugins(plugins, { skipDefaultWindow: true });
                if (isStaleVaultTransition(state, transitionGeneration)) {
                    return null;
                }
            } else {
                await eventController?.awaitPendingPluginsReconcile?.();
                if (isStaleVaultTransition(state, transitionGeneration)) {
                    return null;
                }
                const missingEpochReconcile =
                    state.activeVaultEpoch !== previousVaultEpoch &&
                    eventController?.hasReconciledPluginsForEpoch?.(state.activeVaultEpoch) !== true;
                if (needsSamePathEpochUnload || missingEpochReconcile) {
                    if (needsSamePathEpochUnload) {
                        pluginManager.unloadExternalUiPlugins?.();
                    }
                    const retryPluginsGeneration = eventController?.nextPluginsFetchGeneration?.();
                    const freshPlugins = await settingsController.refreshPluginsList();
                    if (isStaleVaultTransition(state, transitionGeneration)) {
                        return null;
                    }
                    if (
                        typeof eventController?.getPluginsFetchGeneration !== "function" ||
                        eventController.getPluginsFetchGeneration() === retryPluginsGeneration
                    ) {
                        await pluginManager.reconcileUiPlugins(freshPlugins, {
                            skipDefaultWindow: true,
                        });
                    } else {
                        await eventController?.awaitPendingPluginsReconcile?.();
                    }
                    if (isStaleVaultTransition(state, transitionGeneration)) {
                        return null;
                    }
                }
            }
            await sessionStateController?.prepareForOpenVault();
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            await emitAsync("vault:opened", snapshot);
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            await sessionStateController?.restoreAllPendingPlugins();
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            activatedOk = true;
            notify(statusMessage ?? `Opened vault at ${snapshot.vaultPath}.`, "info");
            return snapshot;
        } finally {
            perfSpan.end(() => ({
                ok: activatedOk,
                stale: isStaleVaultTransition(state, transitionGeneration),
                vault_epoch: state.activeVaultEpoch,
            }));
            if (state.vaultTransitionGeneration === transitionGeneration) {
                state.activatingVaultAwaitingRuntime = false;
                state.activatingVaultPath = null;
            }
        }
    };

    const openVaultPath = async (rawPath, openOptions = {}) => {
        if (!state.transport || state.disposed) {
            return null;
        }
        latestOpenAttemptToken += 1;
        const currentToken = latestOpenAttemptToken;
        if (state.vaultSnapshot !== null && !(await ensureAllWindowsCanClose())) {
            return null;
        }
        if (!state.transport || state.disposed || currentToken !== latestOpenAttemptToken) {
            return null;
        }
        const transitionGeneration = advanceVaultTransitionGeneration(state);
        getEventController()?.resetActivatingVaultBarrier?.();
        state.activatingVaultPath = null;
        const openCallToken = Symbol("openVault");
        state.openingVaultBaselineEpoch = null;
        state.openingVaultOpenedEpoch = null;
        state.openingVaultPath = typeof rawPath === "string" ? rawPath : null;
        state.openingVaultRpcPending = true;
        state.openingVaultToken = openCallToken;
        try {
            await flushSessionStateBeforeVaultChange();
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            state.openingVaultBaselineEpoch = state.activeVaultEpoch;
            state.openingVaultOpenedEpoch = null;
            const seedIfEmpty =
                openOptions.seedIfEmpty !== undefined ? openOptions.seedIfEmpty : true;
            const mustExist = Boolean(openOptions.mustExist);
            const snapshot = await state.transport.openVault(rawPath, seedIfEmpty, mustExist);
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            state.openingVaultPath = snapshot.vaultPath;
            state.openingVaultRpcPending = false;
            return await activateVaultSnapshot(snapshot);
        } catch (error) {
            if (!isStaleVaultTransition(state, transitionGeneration)) {
                logShellDiagnostic(
                    state,
                    "error",
                    "core",
                    "shell.vault.open_failed",
                    { error: formatShellError(error) },
                    null
                );
                notify(formatShellError(error), "error");
            }
            if (openOptions.throwOnError) {
                throw error;
            }
            return null;
        } finally {
            if (state.openingVaultToken === openCallToken) {
                state.openingVaultBaselineEpoch = null;
                state.openingVaultOpenedEpoch = null;
                state.openingVaultPath = null;
                state.openingVaultRpcPending = false;
                state.openingVaultToken = null;
            }
        }
    };

    const runVaultTransition = async (
        pendingTargetPath,
        executeMutation,
        transitionOptions = {}
    ) => {
        if (!state.transport || state.disposed) {
            return null;
        }
        const willSwitchVault = transitionOptions.willSwitchVault !== false;
        if (!willSwitchVault) {
            await flushSessionStateBeforeVaultChange();
            if (state.disposed || !state.transport) {
                return null;
            }
            return await executeMutation({
                isStale: () => Boolean(state.disposed),
                setTargetPath() {},
            });
        }
        latestOpenAttemptToken += 1;
        const transitionGeneration = advanceVaultTransitionGeneration(state);
        getEventController()?.resetActivatingVaultBarrier?.();
        state.activatingVaultPath = null;
        const openCallToken = Symbol("vaultTransition");
        state.openingVaultBaselineEpoch = null;
        state.openingVaultOpenedEpoch = null;
        state.openingVaultPath =
            typeof pendingTargetPath === "string" && pendingTargetPath.length > 0
                ? pendingTargetPath
                : null;
        state.openingVaultRpcPending = true;
        state.openingVaultToken = openCallToken;
        try {
            await flushSessionStateBeforeVaultChange();
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            state.openingVaultBaselineEpoch = state.activeVaultEpoch;
            state.openingVaultOpenedEpoch = null;
            return await executeMutation({
                isStale: () => isStaleVaultTransition(state, transitionGeneration),
                setTargetPath(nextPath) {
                    if (
                        state.openingVaultToken === openCallToken &&
                        typeof nextPath === "string" &&
                        nextPath.length > 0
                    ) {
                        state.openingVaultPath = nextPath;
                    }
                },
            });
        } finally {
            if (state.openingVaultToken === openCallToken) {
                state.openingVaultBaselineEpoch = null;
                state.openingVaultOpenedEpoch = null;
                state.openingVaultPath = null;
                state.openingVaultRpcPending = false;
                state.openingVaultToken = null;
            }
        }
    };

    const triggerRebuildIndex = async () => {
        if (
            state.disposed ||
            state.vaultSnapshot === null ||
            !state.transport ||
            typeof state.transport.rebuildIndex !== "function"
        ) {
            return null;
        }
        const initialEpoch = state.activeVaultEpoch;
        const initialGeneration = state.vaultTransitionGeneration ?? 0;
        const isStale = () =>
            Boolean(state.disposed) ||
            state.vaultSnapshot === null ||
            state.activeVaultEpoch !== initialEpoch ||
            (state.vaultTransitionGeneration ?? 0) !== initialGeneration;
        try {
            const stats = await state.transport.rebuildIndex();
            if (isStale()) {
                return null;
            }
            /** @type {VaultSnapshot | null} */
            let refreshedSnapshot = null;
            if (typeof state.transport.getVaultSnapshot === "function") {
                try {
                    const snapshot = await state.transport.getVaultSnapshot();
                    if (isStale()) {
                        return null;
                    }
                    refreshedSnapshot = {
                        ...snapshot,
                        stats: snapshot?.stats ?? stats,
                        vaultPath:
                            typeof snapshot?.vaultPath === "string" && snapshot.vaultPath.length > 0
                                ? snapshot.vaultPath
                                : state.vaultSnapshot.vaultPath,
                    };
                } catch (error) {
                    logShellDiagnostic(
                        state,
                        "warn",
                        "index",
                        "shell.index.snapshot_refresh_failed",
                        { error: formatShellError(error) },
                        null
                    );
                    // Retain rebuilt stats when snapshot refresh fails transiently.
                }
            }
            state.vaultSnapshot =
                refreshedSnapshot !== null ? refreshedSnapshot : { ...state.vaultSnapshot, stats };
            await emitAsync(
                "index:rebuilt",
                refreshedSnapshot !== null ? { snapshot: refreshedSnapshot, stats } : { stats }
            );
            if (isStale()) {
                return null;
            }
            notify("Rebuilt SQLite index from vault files.", "success");
            return stats;
        } catch (error) {
            if (!isStale()) {
                logShellDiagnostic(
                    state,
                    "error",
                    "index",
                    "shell.index.rebuild_failed",
                    { error: formatShellError(error) },
                    null
                );
                notify(formatShellError(error), "error");
            }
            return null;
        }
    };

    const handleRestoreWorkspaceStateChange = async (nextEnabled) => {
        if (state.disposed) {
            return;
        }
        const normalized = Boolean(nextEnabled);
        const settingsController = getSettingsController();
        const sessionStateController = getSessionStateController();
        if (
            state.vaultSnapshot === null ||
            sessionStateController === null ||
            typeof state.transport?.settingsSet !== "function"
        ) {
            settingsController?.setRestoreWorkspaceState?.(
                state.restoreWorkspaceState,
                state.vaultSnapshot !== null
            );
            return;
        }
        const initialEpoch = state.activeVaultEpoch;
        const initialGeneration = state.vaultTransitionGeneration ?? 0;
        const isStale = () =>
            Boolean(state.disposed) ||
            state.vaultSnapshot === null ||
            state.activeVaultEpoch !== initialEpoch ||
            (state.vaultTransitionGeneration ?? 0) !== initialGeneration;
        try {
            await state.transport.settingsSet({
                bucket: "vault_local",
                expectedVaultEpoch: initialEpoch,
                key: "restore_workspace_state",
                scope: { kind: "global", name: "app" },
                value: normalized,
            });
            if (isStale()) {
                return;
            }
            sessionStateController.setEnabled(normalized);
            if (normalized) {
                await sessionStateController.captureAndFlushAll();
                if (isStale()) {
                    return;
                }
                notify("Enabled workspace state restoration for this vault.", "success");
            } else {
                notify(
                    "Disabled workspace state restoration and cleared saved state for this vault.",
                    "info"
                );
            }
        } catch (error) {
            if (!isStale()) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.workspace_state.toggle_failed",
                    { enabled: normalized, error: formatShellError(error) },
                    null
                );
                settingsController?.setRestoreWorkspaceState?.(
                    state.restoreWorkspaceState,
                    state.vaultSnapshot !== null
                );
                notify(formatShellError(error), "error");
            }
        }
    };

    const handleResetWorkspaceState = async () => {
        const sessionStateController = getSessionStateController();
        if (state.disposed || state.vaultSnapshot === null || sessionStateController === null) {
            return;
        }
        try {
            const ok = await sessionStateController.resetSavedState();
            if (ok && !state.disposed) {
                notify("Cleared saved workspace state for this vault.", "info");
            }
        } catch (error) {
            if (!state.disposed) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.workspace_state.reset_failed",
                    { error: formatShellError(error) },
                    null
                );
                notify(formatShellError(error), "error");
            }
        }
    };

    let closingWindow = false;
    const flushAndCloseWindow = async () => {
        if (closingWindow || typeof state.transport?.closeWindow !== "function") {
            return;
        }
        closingWindow = true;
        try {
            if (!(await ensureAllWindowsCanClose())) {
                return;
            }
            const sessionStateController = getSessionStateController();
            await flushWithTimeout(
                sessionStateController,
                WINDOW_CLOSE_FLUSH_TIMEOUT_MS,
                flushPendingShellConfigWrites
            );
            await state.transport?.closeWindow();
        } catch (error) {
            logWindowIpcError(state, "closeWindow", error);
        } finally {
            closingWindow = false;
        }
    };

    return {
        activateVaultSnapshot,
        flushAndCloseWindow,
        flushSessionStateBeforeVaultChange,
        handleResetWorkspaceState,
        handleRestoreWorkspaceStateChange,
        openVaultPath,
        runVaultTransition,
        triggerRebuildIndex,
    };
}

/**
 * Resolves the startup vault path from runtime status or saved vault registry without creating a
 * default vault.
 * @param {RuntimeStatus} runtime Core runtime status snapshot.
 * @param {ShellVaultController} vaultController Vault switcher controller.
 * @param {{ activeVaultId?: string | null, activeVaultPath?: string | null, vaults?: Array<VaultEntry> } | null} [preloadedRegistry] Optional Wave 2 prefetched vault registry.
 * @returns {Promise<{ mustExist: boolean, path: string, seedIfEmpty: boolean } | null>}
 */
export async function resolveStartupVaultTarget(runtime, vaultController, preloadedRegistry = null) {
    if (typeof runtime.vaultPath === "string" && runtime.vaultPath.trim().length > 0) {
        return {
            mustExist: false,
            path: runtime.vaultPath.trim(),
            seedIfEmpty: true,
        };
    }

    const registry =
        preloadedRegistry !== null && preloadedRegistry !== undefined
            ? preloadedRegistry
            : await vaultController.refreshVaults();
    if (!registry || !Array.isArray(registry.vaults)) {
        return null;
    }

    if (typeof registry.activeVaultId === "string" && registry.activeVaultId.length > 0) {
        const matched = registry.vaults.find((entry) => entry.id === registry.activeVaultId);
        if (matched && typeof matched.path === "string" && matched.path.trim().length > 0) {
            return {
                mustExist: true,
                path: matched.path.trim(),
                seedIfEmpty: false,
            };
        }
    }

    if (typeof registry.activeVaultPath === "string" && registry.activeVaultPath.trim().length > 0) {
        return {
            mustExist: true,
            path: registry.activeVaultPath.trim(),
            seedIfEmpty: false,
        };
    }

    return null;
}

async function fetchOptionalConfigSnapshot(state) {
    const transport = state.transport;
    if (typeof transport?.getSettings !== "function") {
        return null;
    }
    try {
        return await transport.getSettings();
    } catch (error) {
        logShellDiagnostic(
            state,
            "warn",
            "ui",
            "shell.vault.bootstrap_fetch_failed",
            { error: formatShellError(error), resource: "settings" },
            null
        );
        // Keep existing settings snapshot on transient fetch error.
        return null;
    }
}

async function fetchOptionalRuntimeStatus(state) {
    const transport = state.transport;
    if (typeof transport?.getRuntimeStatus !== "function") {
        return null;
    }
    try {
        return await transport.getRuntimeStatus();
    } catch (error) {
        logShellDiagnostic(
            state,
            "warn",
            "ui",
            "shell.vault.bootstrap_fetch_failed",
            { error: formatShellError(error), resource: "runtime_status" },
            null
        );
        // Retain existing epoch and event sequence on transient runtime status lookup error.
        return null;
    }
}

/**
 * Flushes pending session state and in-flight shell config writes before closing the desktop
 * window, bounded by `timeoutMs`.
 * @param {{ flush: (options?: { immediate?: boolean }) => Promise<boolean> } | null} controller Session state controller.
 * @param {number} timeoutMs Upper bound wait time in milliseconds.
 * @param {(() => Promise<void>) | undefined} [flushPendingShellConfigWrites] Optional shell config write barrier.
 * @returns {Promise<void>}
 */
async function flushWithTimeout(controller, timeoutMs, flushPendingShellConfigWrites) {
    const pendingFlushes = [];
    if (controller && typeof controller.flush === "function") {
        pendingFlushes.push(controller.flush({ immediate: true }).catch(() => false));
    }
    if (typeof flushPendingShellConfigWrites === "function") {
        pendingFlushes.push(flushPendingShellConfigWrites().catch(() => {}));
    }
    if (pendingFlushes.length === 0) {
        return;
    }
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timerId = null;
    try {
        await Promise.race([
            Promise.all(pendingFlushes),
            new Promise((resolve) => {
                timerId = setTimeout(resolve, timeoutMs);
            }),
        ]);
    } finally {
        if (timerId !== null) {
            clearTimeout(timerId);
        }
    }
}
