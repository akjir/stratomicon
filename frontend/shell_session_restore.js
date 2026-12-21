// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Fault-isolated Shell layout, viewport, and plugin provider restoration and reset routines
 * for the App Shell workspace session state coordinator.
 */

import {
    cloneJsonValue,
    cloneNullPrototypePluginMap,
    createNullPrototypePluginMap,
    formatSessionStateError,
    isPlainRecord,
    isPluginLoadedAndActive,
    isValidWorkspaceStateEntry,
    loadWorkspaceSnapshotFromTransport,
    SHELL_WORKSPACE_STATE_VERSION,
} from "./shell_session_persistence.js";

/**
 * @typedef {{
 *   activatingVault: boolean,
 *   cachedSnapshot: WorkspaceStateSnapshot | null,
 *   cachedVaultEpoch: number,
 *   debounceTimer: ReturnType<typeof setTimeout> | null,
 *   dirtyPlugins: Set<string>,
 *   dirtyShell: boolean,
 *   disposed: boolean,
 *   enabled: boolean,
 *   inFlightFlush: Promise<boolean> | null,
 *   pendingManualPayloads: Map<string, WorkspaceStatePayload>,
 *   pendingShellViewportData: Record<string, any> | null,
 *   preservedDesktopPanelWidths: { left: number, right: number } | null,
 *   providers: Map<string, any>,
 *   queuedFlush: Promise<boolean> | null,
 *   queuedFlushKeepalive: boolean,
 *   restoreDepth: number,
 * }} SessionRuntimeState
 */

/**
 * @typedef {{
 *   activateDefaultViewport: (excludedViewportId?: string | null) => boolean,
 *   activateViewport: (viewportId: string) => boolean,
 *   clearDebounceTimer: () => void,
 *   findViewport: (viewportId: string | null) => ShellViewportEntry | null,
 *   isCompactViewport: () => boolean,
 *   logPluginWarning: (pluginId: string, eventName: string, fields: Record<string, unknown>) => void,
 *   logUiWarning: (eventName: string, fields: Record<string, unknown>) => void,
 *   panelResizeController: { clampToContainer: () => void, getPanelWidth: (side: "left" | "right") => number, resetPanelWidths: () => void, setPanelWidth: (side: "left" | "right", width: number) => number },
 *   settingsController: ShellSettingsController,
 *   state: ShellHostState,
 *   syncActivePluginSurfaces: () => void,
 * }} SessionRestoreDeps
 */

/**
 * Applies saved Shell panel widths and active side-panel view selections for the open vault.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 */
export function applyShellLayoutState(runtime, deps) {
    const { isCompactViewport, logUiWarning, panelResizeController, state, syncActivePluginSurfaces } =
        deps;
    runtime.restoreDepth += 1;
    try {
        runtime.preservedDesktopPanelWidths = null;
        runtime.pendingShellViewportData = null;
        panelResizeController.resetPanelWidths();
        state.activeLeftViewsByPlugin.clear();
        state.activeRightViewsByPlugin.clear();

        const entry = runtime.enabled ? (runtime.cachedSnapshot?.shell ?? null) : null;
        if (!runtime.enabled || entry === null) {
            syncActivePluginSurfaces();
            return;
        }
        if (
            !isValidWorkspaceStateEntry(entry) ||
            entry.version !== SHELL_WORKSPACE_STATE_VERSION ||
            !isPlainRecord(entry.data)
        ) {
            logUiWarning("shell.session_state.invalid_shell_state", {
                version: String(entry?.version ?? ""),
            });
            syncActivePluginSurfaces();
            return;
        }

        const shellData = /** @type {Record<string, any>} */ (entry.data);
        applySavedPanelWidths(shellData.panelWidths, {
            isCompactViewport,
            panelResizeController,
            setPreservedWidths: (widths) => {
                runtime.preservedDesktopPanelWidths = widths;
            },
        });
        applySavedSideViews(state, shellData.activeSideViews);
        runtime.pendingShellViewportData = shellData;
        syncActivePluginSurfaces();
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
}

/**
 * Activates the saved Shell viewport (or default fallback) after plugin providers finish restoring.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 */
export function applySavedShellViewport(runtime, deps) {
    const {
        activateDefaultViewport,
        activateViewport,
        findViewport,
        logUiWarning,
        state,
        syncActivePluginSurfaces,
    } = deps;
    const shellData = runtime.pendingShellViewportData;
    runtime.pendingShellViewportData = null;
    runtime.restoreDepth += 1;
    try {
        if (!runtime.enabled || shellData === null) {
            activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
            syncActivePluginSurfaces();
            return;
        }
        applySavedViewport(shellData, {
            activateDefaultViewport,
            activateViewport,
            findViewport,
            logUiWarning,
            state,
        });
        syncActivePluginSurfaces();
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
}

/**
 * Loads the active vault's workspace state snapshot and applies Shell layout before `vault:opened`.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @returns {Promise<void>}
 */
export async function prepareSessionForOpenVault(runtime, deps) {
    const { clearDebounceTimer, logUiWarning, settingsController, state } = deps;
    clearDebounceTimer();
    runtime.dirtyShell = false;
    runtime.dirtyPlugins.clear();
    runtime.pendingManualPayloads.clear();
    runtime.pendingShellViewportData = null;
    runtime.activatingVault = true;
    const targetEpoch = state.activeVaultEpoch;

    for (const provider of runtime.providers.values()) {
        provider.restoredVaultEpoch = -1;
        provider.lastRestoreSucceeded = false;
    }

    const snapshot = await loadWorkspaceSnapshotFromTransport(
        state.transport,
        state.restoreWorkspaceState,
        targetEpoch,
        logUiWarning
    );
    if (runtime.disposed || state.activeVaultEpoch !== targetEpoch) {
        runtime.activatingVault = false;
        return;
    }
    runtime.enabled = Boolean(snapshot.enabled);
    state.restoreWorkspaceState = runtime.enabled;
    runtime.cachedSnapshot = snapshot;
    runtime.cachedVaultEpoch = targetEpoch;
    settingsController.setRestoreWorkspaceState?.(runtime.enabled, state.vaultSnapshot !== null);
    applyShellLayoutState(runtime, deps);
}

/**
 * Clears persisted workspace state for the active vault and resets UI state only if the backend
 * clear succeeds and the active vault epoch has not changed across awaits.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @returns {Promise<boolean>}
 */
export async function resetSavedSessionState(runtime, deps) {
    const {
        activateDefaultViewport,
        clearDebounceTimer,
        logUiWarning,
        panelResizeController,
        state,
        syncActivePluginSurfaces,
    } = deps;
    const targetEpoch = state.activeVaultEpoch;
    clearDebounceTimer();
    const cleared =
        typeof state.transport?.clearWorkspaceState === "function"
            ? Boolean((await state.transport.clearWorkspaceState())?.saved)
            : true;
    if (
        !cleared ||
        runtime.disposed ||
        state.vaultSnapshot === null ||
        state.activeVaultEpoch !== targetEpoch ||
        runtime.cachedVaultEpoch !== targetEpoch
    ) {
        return false;
    }

    runtime.dirtyShell = false;
    runtime.dirtyPlugins.clear();
    runtime.pendingManualPayloads.clear();
    runtime.pendingShellViewportData = null;
    runtime.preservedDesktopPanelWidths = null;
    if (runtime.cachedSnapshot !== null) {
        runtime.cachedSnapshot = {
            ...runtime.cachedSnapshot,
            plugins: createNullPrototypePluginMap(),
            shell: null,
        };
    }

    runtime.restoreDepth += 1;
    try {
        panelResizeController.resetPanelWidths();
        state.activeLeftViewsByPlugin.clear();
        state.activeRightViewsByPlugin.clear();
        for (const [pluginId, provider] of [...runtime.providers.entries()]) {
            if (provider.isAlive()) {
                await runProviderReset(pluginId, provider, deps.logPluginWarning);
            }
            if (
                runtime.disposed ||
                state.vaultSnapshot === null ||
                state.activeVaultEpoch !== targetEpoch ||
                runtime.cachedVaultEpoch !== targetEpoch
            ) {
                return false;
            }
        }
        activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
        syncActivePluginSurfaces();
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
    return true;
}

/**
 * Restores all registered plugin providers for the active vault and then applies the saved viewport.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @returns {Promise<void>}
 */
export async function restoreAllPendingSessionPlugins(runtime, deps) {
    const { state } = deps;
    runtime.activatingVault = false;
    if (runtime.disposed || state.vaultSnapshot === null) {
        return;
    }
    const targetEpoch = state.activeVaultEpoch;
    const pluginIds = [...runtime.providers.keys()];
    for (const pluginId of pluginIds) {
        await restoreSessionPlugin(runtime, deps, pluginId);
    }
    if (runtime.disposed || state.vaultSnapshot === null || state.activeVaultEpoch !== targetEpoch) {
        return;
    }
    applySavedShellViewport(runtime, deps);
}

/**
 * Restores one registered plugin provider for the active vault epoch with full fault isolation.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @returns {Promise<boolean>}
 */
export async function restoreSessionPlugin(runtime, deps, pluginId) {
    const { logPluginWarning, state } = deps;
    const provider = runtime.providers.get(pluginId);
    if (!provider || !provider.isAlive() || runtime.disposed || state.vaultSnapshot === null) {
        return false;
    }
    const targetEpoch = state.activeVaultEpoch;
    if (provider.restoredVaultEpoch === targetEpoch) {
        return provider.lastRestoreSucceeded;
    }
    provider.restoredVaultEpoch = targetEpoch;
    provider.lastRestoreSucceeded = false;

    const entry =
        runtime.enabled &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins &&
        Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
            ? runtime.cachedSnapshot.plugins[pluginId]
            : null;

    runtime.restoreDepth += 1;
    try {
        if (!runtime.enabled || !isValidWorkspaceStateEntry(entry)) {
            await runProviderReset(pluginId, provider, logPluginWarning);
            return false;
        }
        const cloned = cloneJsonValue(entry.data);
        if (!cloned.ok) {
            await handleBrokenPluginState(
                runtime,
                deps,
                pluginId,
                provider,
                targetEpoch,
                "invalid_entry_data",
                null
            );
            return false;
        }
        const outcome = await provider.restore({
            data: cloned.value,
            version: entry.version,
        });
        if (runtime.disposed || !provider.isAlive() || state.activeVaultEpoch !== targetEpoch) {
            return false;
        }
        if (outcome === false) {
            await handleBrokenPluginState(
                runtime,
                deps,
                pluginId,
                provider,
                targetEpoch,
                "restore_returned_false",
                null
            );
            return false;
        }
        provider.lastRestoreSucceeded = true;
        return true;
    } catch (error) {
        if (!runtime.disposed && provider.isAlive() && state.activeVaultEpoch === targetEpoch) {
            await handleBrokenPluginState(
                runtime,
                deps,
                pluginId,
                provider,
                targetEpoch,
                "restore_threw",
                error
            );
        }
        return false;
    } finally {
        runtime.restoreDepth = Math.max(0, runtime.restoreDepth - 1);
    }
}

/**
 * Invokes `activateDefaultViewport()` defensively so startup never fails even if a viewport throws.
 * @param {(excludedViewportId?: string | null) => boolean} activateDefaultViewport Fallback activator.
 * @param {(eventName: string, fields: Record<string, unknown>) => void} logUiWarning Diagnostic logger.
 */
function activateDefaultViewportSafely(activateDefaultViewport, logUiWarning) {
    try {
        activateDefaultViewport();
    } catch (error) {
        logUiWarning("shell.session_state.default_viewport_failed", {
            error: formatSessionStateError(error),
        });
    }
}

/**
 * Restores desktop panel widths clamped to container bounds while skipping compact/Android layouts.
 * @param {unknown} rawPanelWidths Candidate saved `{ left, right }` widths.
 * @param {{ isCompactViewport: () => boolean, panelResizeController: { clampToContainer: () => void, setPanelWidth: (side: "left" | "right", width: number) => number }, setPreservedWidths: (widths: { left: number, right: number }) => void }} context Width apply context.
 */
function applySavedPanelWidths(rawPanelWidths, context) {
    if (!isPlainRecord(rawPanelWidths)) {
        return;
    }
    const leftWidth = rawPanelWidths.left;
    const rightWidth = rawPanelWidths.right;
    const hasLeft = typeof leftWidth === "number" && Number.isFinite(leftWidth);
    const hasRight = typeof rightWidth === "number" && Number.isFinite(rightWidth);
    if (!hasLeft && !hasRight) {
        return;
    }
    if (hasLeft && hasRight) {
        context.setPreservedWidths({
            left: Math.round(leftWidth),
            right: Math.round(rightWidth),
        });
    }
    if (context.isCompactViewport()) {
        return;
    }
    if (hasLeft) {
        context.panelResizeController.setPanelWidth("left", leftWidth);
    }
    if (hasRight) {
        context.panelResizeController.setPanelWidth("right", rightWidth);
    }
    context.panelResizeController.clampToContainer();
}

/**
 * Restores active left and right side-panel view IDs only for currently active plugins and registered views.
 * @param {ShellHostState} state Shared shell host state.
 * @param {unknown} rawActiveSideViews Candidate saved side-view map.
 */
function applySavedSideViews(state, rawActiveSideViews) {
    if (!isPlainRecord(rawActiveSideViews)) {
        return;
    }
    for (const [pluginId, rawEntry] of Object.entries(rawActiveSideViews)) {
        if (!isPlainRecord(rawEntry) || !isPluginLoadedAndActive(state, pluginId)) {
            continue;
        }
        if (
            typeof rawEntry.left === "string" &&
            state.leftViews.some((view) => view.pluginId === pluginId && view.id === rawEntry.left)
        ) {
            state.activeLeftViewsByPlugin.set(pluginId, rawEntry.left);
        }
        if (
            typeof rawEntry.right === "string" &&
            state.rightViews.some(
                (view) => view.pluginId === pluginId && view.id === rawEntry.right
            )
        ) {
            state.activeRightViewsByPlugin.set(pluginId, rawEntry.right);
        }
    }
}

/**
 * Restores the previously active viewport or falls back deterministically to the default viewport.
 * @param {Record<string, any>} shellData Validated Shell state data object.
 * @param {{ activateDefaultViewport: (excludedViewportId?: string | null) => boolean, activateViewport: (viewportId: string) => boolean, findViewport: (viewportId: string | null) => ShellViewportEntry | null, logUiWarning: (eventName: string, fields: Record<string, unknown>) => void, state: ShellHostState }} context Viewport restore context.
 */
function applySavedViewport(shellData, context) {
    const { activateDefaultViewport, activateViewport, findViewport, logUiWarning, state } = context;
    const viewportId =
        typeof shellData.activeViewportId === "string" && shellData.activeViewportId.length > 0
            ? shellData.activeViewportId
            : null;
    if (viewportId === null) {
        activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
        return;
    }
    const target = findViewport(viewportId);
    const savedPluginId =
        typeof shellData.activeViewportPluginId === "string" &&
        shellData.activeViewportPluginId.length > 0
            ? shellData.activeViewportPluginId
            : null;
    const fallbackReason = resolveViewportFallbackReason(target, savedPluginId, state);
    if (fallbackReason !== null) {
        logUiWarning("shell.session_state.viewport_fallback", {
            reason: fallbackReason,
            viewport_id: viewportId,
        });
        activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
        return;
    }
    try {
        if (activateViewport(target.id)) {
            return;
        }
        logUiWarning("shell.session_state.viewport_fallback", {
            reason: "activate_returned_false",
            viewport_id: viewportId,
        });
    } catch (error) {
        logUiWarning("shell.session_state.viewport_fallback", {
            error: formatSessionStateError(error),
            reason: "mount_threw",
            viewport_id: viewportId,
        });
    }
    activateDefaultViewportSafely(activateDefaultViewport, logUiWarning);
}

/**
 * Resets a faulty plugin provider and clears its broken cached and persisted entry only while the
 * same vault epoch remains active.
 * @param {SessionRuntimeState} runtime Mutable session coordinator state.
 * @param {SessionRestoreDeps} deps Coordinator host dependencies.
 * @param {string} pluginId Target plugin ID.
 * @param {any} provider Registered provider record.
 * @param {number} targetEpoch Expected vault epoch.
 * @param {string} reason Failure reason tag.
 * @param {unknown} error Optional caught error.
 * @returns {Promise<void>}
 */
async function handleBrokenPluginState(
    runtime,
    deps,
    pluginId,
    provider,
    targetEpoch,
    reason,
    error
) {
    const { logPluginWarning, state } = deps;
    const fields = error ? { error: formatSessionStateError(error), reason } : { reason };
    logPluginWarning(pluginId, "plugin.session_state.restore_failed", fields);
    await runProviderReset(pluginId, provider, logPluginWarning);
    if (
        !runtime.disposed &&
        runtime.cachedVaultEpoch === targetEpoch &&
        runtime.cachedSnapshot?.plugins &&
        Object.hasOwn(runtime.cachedSnapshot.plugins, pluginId)
    ) {
        const nextPlugins = cloneNullPrototypePluginMap(runtime.cachedSnapshot.plugins);
        delete nextPlugins[pluginId];
        runtime.cachedSnapshot = { ...runtime.cachedSnapshot, plugins: nextPlugins };
    }
    if (
        !runtime.disposed &&
        state.activeVaultEpoch === targetEpoch &&
        typeof state.transport?.pluginClearWorkspaceState === "function"
    ) {
        try {
            await state.transport.pluginClearWorkspaceState(pluginId, targetEpoch);
        } catch {
            // Keep default UI active even if clearing a broken state entry fails transiently.
        }
    }
}

/**
 * Returns a non-null fallback reason when a saved viewport target cannot be restored safely.
 * @param {ShellViewportEntry | null} target Resolved viewport entry.
 * @param {string | null} savedPluginId Optional saved owning plugin ID.
 * @param {ShellHostState} state Shared shell host state.
 * @returns {string | null}
 */
function resolveViewportFallbackReason(target, savedPluginId, state) {
    if (target === null) {
        return "viewport_not_registered";
    }
    if (!isPluginLoadedAndActive(state, target.pluginId)) {
        return "plugin_inactive";
    }
    if (savedPluginId !== null && target.pluginId !== savedPluginId) {
        return "plugin_mismatch";
    }
    if (typeof target.canRestore === "function") {
        try {
            if (target.canRestore() === false) {
                return "viewport_not_restorable";
            }
        } catch {
            return "can_restore_threw";
        }
    }
    return null;
}

/**
 * Invokes `provider.resetToDefault()` defensively while isolating thrown exceptions.
 * @param {string} pluginId Target plugin ID.
 * @param {any} provider Registered provider record.
 * @param {(pluginId: string, eventName: string, fields: Record<string, unknown>) => void} logPluginWarning Logger callback.
 * @returns {Promise<void>}
 */
async function runProviderReset(pluginId, provider, logPluginWarning) {
    if (typeof provider.resetToDefault !== "function") {
        return;
    }
    try {
        await provider.resetToDefault();
    } catch (error) {
        logPluginWarning(pluginId, "plugin.session_state.reset_failed", {
            error: formatSessionStateError(error),
        });
    }
}
