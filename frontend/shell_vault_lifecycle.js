// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault open, activation, index rebuild, workspace-state toggle, and bounded window-close flush
 * workflows with monotonic transition-generation guards.
 */

import { logWindowIpcError } from "./shell_chrome_bindings.js";
import {
    advanceVaultTransitionGeneration,
    deriveExternalPluginsPath,
    formatShellError,
    isStaleVaultTransition,
} from "./shell_dom.js";

export const WINDOW_CLOSE_FLUSH_TIMEOUT_MS = 500;

/**
 * @typedef {ShellHostState & {
 *   disposed?: boolean,
 *   openingVaultToken?: symbol | null,
 *   vaultTransitionGeneration?: number,
 * }} VaultLifecycleHostState
 */

/**
 * Creates vault activation, open, transition-guard, rebuild, workspace-state setting, and window-close helpers.
 * @param {{ emitAsync: (eventName: string, payload?: unknown) => Promise<void>, flushPendingShellConfigWrites?: () => Promise<void>, getEventController: () => { applyConfigSnapshotToShell: (config: ConfigSnapshot | null | undefined) => void }, getPluginManager: () => ShellPluginManager, getSessionStateController: () => { captureAndFlushAll: () => Promise<boolean>, flush: (options?: { immediate?: boolean, keepalive?: boolean }) => Promise<boolean>, prepareForOpenVault: () => Promise<void>, resetSavedState: () => Promise<boolean>, restoreAllPendingPlugins: () => Promise<void>, setEnabled: (enabled: boolean) => void } | null, getSettingsController: () => ShellSettingsController, getTilingStage?: () => { canCloseAllWindows?: () => Promise<boolean> } | null, getVaultController: () => ShellVaultController, notify: (message: string, tone?: string) => void, state: VaultLifecycleHostState }} context Vault lifecycle dependencies.
 * @returns {{ activateVaultSnapshot: (snapshot: VaultSnapshot, statusMessage?: string | null) => Promise<VaultSnapshot | null>, flushAndCloseWindow: () => Promise<void>, flushSessionStateBeforeVaultChange: () => Promise<void>, handleResetWorkspaceState: () => Promise<void>, handleRestoreWorkspaceStateChange: (nextEnabled: boolean) => Promise<void>, openVaultPath: (rawPath: string, openOptions?: { mustExist?: boolean, seedIfEmpty?: boolean, throwOnError?: boolean }) => Promise<VaultSnapshot | null>, runVaultTransition: <T>(pendingTargetPath: string | null, executeMutation: (transition: { isStale: () => boolean, setTargetPath: (nextPath: string | null | undefined) => void }) => Promise<T>, transitionOptions?: { willSwitchVault?: boolean }) => Promise<T | null>, triggerRebuildIndex: () => Promise<IndexStats | null> }}
 */
export function createShellVaultLifecycle(context) {
    const {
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

    const activateVaultSnapshot = async (snapshot, statusMessage = null) => {
        if (state.disposed) {
            return null;
        }
        const previousVaultPath = state.vaultSnapshot?.vaultPath ?? null;
        const previousVaultEpoch = state.activeVaultEpoch;
        const transitionGeneration = advanceVaultTransitionGeneration(state);
        state.vaultSnapshot = snapshot;

        const vaultController = getVaultController();
        const settingsController = getSettingsController();
        const pluginManager = getPluginManager();
        const sessionStateController = getSessionStateController();

        vaultController.setVaultPath(snapshot.vaultPath);
        settingsController.setExternalPluginsPath(deriveExternalPluginsPath(snapshot.vaultPath));

        const [latestRuntime, config, , plugins] = await Promise.all([
            fetchOptionalRuntimeStatus(state.transport),
            fetchOptionalConfigSnapshot(state.transport),
            vaultController.refreshVaults(),
            settingsController.refreshPluginsList(),
            settingsController.refreshFileHandlers(),
        ]);
        if (isStaleVaultTransition(state, transitionGeneration)) {
            return null;
        }
        if (latestRuntime !== null) {
            if (Number.isFinite(latestRuntime?.eventSeq)) {
                state.lastCoreEventSeq = Math.max(state.lastCoreEventSeq, latestRuntime.eventSeq);
            }
            if (Number.isFinite(latestRuntime?.vaultEpoch)) {
                state.activeVaultEpoch = Math.max(state.activeVaultEpoch, latestRuntime.vaultEpoch);
            }
        }
        if (config !== null) {
            getEventController().applyConfigSnapshotToShell(config);
        }
        vaultController.setVaultPath(snapshot.vaultPath);

        if (
            previousVaultPath !== null &&
            (previousVaultPath !== snapshot.vaultPath ||
                state.activeVaultEpoch !== previousVaultEpoch)
        ) {
            pluginManager.unloadExternalUiPlugins?.();
        }
        await pluginManager.reconcileUiPlugins(plugins, { skipDefaultWindow: true });
        if (isStaleVaultTransition(state, transitionGeneration)) {
            return null;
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
        notify(statusMessage ?? `Opened vault at ${snapshot.vaultPath}.`, "info");
        return snapshot;
    };

    const openVaultPath = async (rawPath, openOptions = {}) => {
        if (!state.transport || state.disposed) {
            return null;
        }
        if (state.vaultSnapshot !== null && !(await ensureAllWindowsCanClose())) {
            return null;
        }
        const transitionGeneration = advanceVaultTransitionGeneration(state);
        const openCallToken = Symbol("openVault");
        state.openingVaultPath = typeof rawPath === "string" ? rawPath : null;
        state.openingVaultToken = openCallToken;
        try {
            await flushSessionStateBeforeVaultChange();
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            const seedIfEmpty =
                openOptions.seedIfEmpty !== undefined ? openOptions.seedIfEmpty : true;
            const mustExist = Boolean(openOptions.mustExist);
            const snapshot = await state.transport.openVault(rawPath, seedIfEmpty, mustExist);
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
            state.openingVaultPath = snapshot.vaultPath;
            return await activateVaultSnapshot(snapshot);
        } catch (error) {
            if (!isStaleVaultTransition(state, transitionGeneration)) {
                notify(formatShellError(error), "error");
            }
            if (openOptions.throwOnError) {
                throw error;
            }
            return null;
        } finally {
            if (state.openingVaultToken === openCallToken) {
                state.openingVaultPath = null;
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
        const transitionGeneration = advanceVaultTransitionGeneration(state);
        const openCallToken = Symbol("vaultTransition");
        state.openingVaultPath =
            typeof pendingTargetPath === "string" && pendingTargetPath.length > 0
                ? pendingTargetPath
                : null;
        state.openingVaultToken = openCallToken;
        try {
            await flushSessionStateBeforeVaultChange();
            if (isStaleVaultTransition(state, transitionGeneration)) {
                return null;
            }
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
                state.openingVaultPath = null;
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
            state.vaultSnapshot = { ...state.vaultSnapshot, stats };
            await emitAsync("index:rebuilt", { stats });
            if (isStale()) {
                return null;
            }
            notify("Rebuilt SQLite index from vault files.", "success");
            return stats;
        } catch (error) {
            if (!isStale()) {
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
            typeof state.transport?.setConfigOption !== "function"
        ) {
            settingsController.setRestoreWorkspaceState?.(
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
            await state.transport.setConfigOption(
                { kind: "module", name: "app" },
                "restore_workspace_state",
                normalized
            );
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
                settingsController.setRestoreWorkspaceState?.(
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
 * Flushes pending session state and in-flight shell config writes before closing the desktop
 * window, bounded by `timeoutMs`.
 * @param {{ flush: (options?: { immediate?: boolean }) => Promise<boolean> } | null} controller Session state controller.
 * @param {number} timeoutMs Upper bound wait time in milliseconds.
 * @param {(() => Promise<void>) | undefined} [flushPendingShellConfigWrites] Optional shell config write barrier.
 * @returns {Promise<void>}
 */
export async function flushWithTimeout(controller, timeoutMs, flushPendingShellConfigWrites) {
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

/**
 * Resolves the startup vault path from runtime status or saved vault registry without creating a
 * default vault.
 * @param {RuntimeStatus} runtime Core runtime status snapshot.
 * @param {ShellVaultController} vaultController Vault switcher controller.
 * @returns {Promise<{ mustExist: boolean, path: string, seedIfEmpty: boolean } | null>}
 */
export async function resolveStartupVaultTarget(runtime, vaultController) {
    if (typeof runtime.vaultPath === "string" && runtime.vaultPath.trim().length > 0) {
        return {
            mustExist: false,
            path: runtime.vaultPath.trim(),
            seedIfEmpty: true,
        };
    }

    const registry = await vaultController.refreshVaults();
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

async function fetchOptionalConfigSnapshot(transport) {
    if (typeof transport?.getConfig !== "function") {
        return null;
    }
    try {
        return await transport.getConfig();
    } catch {
        // Keep existing config snapshot on transient config fetch error.
        return null;
    }
}

async function fetchOptionalRuntimeStatus(transport) {
    if (typeof transport?.getRuntimeStatus !== "function") {
        return null;
    }
    try {
        return await transport.getRuntimeStatus();
    } catch {
        // Retain existing epoch and event sequence on transient runtime status lookup error.
        return null;
    }
}
