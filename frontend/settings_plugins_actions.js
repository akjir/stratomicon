// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Plugin policy, enablement, WASM approval, serialized desktop host-permission updates, and
 * external plugin warning modal handlers for the Shell Settings modal.
 */

import { renderPluginsOverview } from "./plugins_view.js";
import { resolvePluginTrustProfile } from "./plugins_view_card.js";

/**
 * Creates the Settings Plugins actions controller with disposal guards and serialized host-permission updates.
 * @param {{ buildPluginSettingsTabMap: () => Map<string, string>, elements: Record<string, any>, formatError: (error: unknown) => string, onConfirmAction?: ((spec: ShellDialogSpec) => Promise<boolean>) | null, onNotify: (message: string, tone?: string) => void, onPluginsChanged: (plugins?: Array<PluginDescriptor>) => Promise<void>, setActiveSettingsTab: (tabId: string) => void, state: Record<string, any> }} context Action dependencies.
 * @returns {{ closeExternalPluginsWarning: () => void, handleSetPluginHostPermissions: (pluginId: string, permissions: Array<string>) => Promise<void>, handleToggleAllowExternalPlugins: (allowed: boolean) => Promise<void>, handleToggleExternalWasmApproval: (pluginId: string, approved: boolean) => Promise<void>, handleToggleGlobalWasm: (enabled: boolean) => Promise<void>, handleTogglePluginEnabled: (pluginId: string, enabled: boolean) => Promise<void>, openExternalPluginsWarning: () => void, refreshPluginsList: () => Promise<Array<PluginDescriptor>>, renderPlugins: () => void, syncExternalPluginsWarningPath: () => void }}
 */
export function createSettingsPluginsActionsController(context) {
    const {
        buildPluginSettingsTabMap,
        elements,
        formatError,
        onConfirmAction = null,
        onNotify,
        onPluginsChanged,
        setActiveSettingsTab,
        state,
    } = context;

    /** @type {Map<string, Promise<void>>} */
    const hostPermissionChains = new Map();
    /** @type {Map<string, number>} */
    const hostPermissionSequence = new Map();

    const closeExternalPluginsWarning = () => {
        if (elements.externalPluginsWarningModal) {
            elements.externalPluginsWarningModal.hidden = true;
        }
    };

    const syncExternalPluginsWarningPath = () => {
        if (elements.externalPluginsWarningPath) {
            elements.externalPluginsWarningPath.textContent =
                state.externalPluginsPath ?? "<active vault>/.stratomicon/plugins";
        }
    };

    const openExternalPluginsWarning = () => {
        if (state.disposed) {
            return;
        }
        if (!elements.externalPluginsWarningModal) {
            void handleToggleAllowExternalPlugins(true);
            return;
        }
        syncExternalPluginsWarningPath();
        elements.externalPluginsWarningModal.hidden = false;
        if (typeof elements.externalPluginsWarningCancel?.focus === "function") {
            elements.externalPluginsWarningCancel.focus();
        }
    };

    const renderPlugins = () => {
        if (state.disposed || !elements.pluginsListContainer) {
            return;
        }
        renderPluginsOverview(elements.pluginsListContainer, state.plugins, {
            allowExternalPlugins: state.allowExternalPlugins,
            expandedPluginIds: state.expandedPluginIds,
            externalPluginsPath: state.externalPluginsPath,
            globalWasmEnabled: state.globalWasmEnabled,
            onOpenPluginSettings: (tabId) => setActiveSettingsTab(tabId),
            onSearchChange: (query) => {
                state.searchQuery = query;
            },
            onSetHostPermissions: (pluginId, permissions) => {
                void handleSetPluginHostPermissions(pluginId, permissions);
            },
            onToggleAllowExternal: (allowed) => {
                if (allowed) {
                    openExternalPluginsWarning();
                } else {
                    void handleToggleAllowExternalPlugins(false);
                }
            },
            onToggleExpanded: (pluginId, expanded) => {
                if (expanded) {
                    state.expandedPluginIds.add(pluginId);
                } else {
                    state.expandedPluginIds.delete(pluginId);
                }
            },
            onToggleExternalApproval: (pluginId, approved) => {
                void handleToggleExternalWasmApproval(pluginId, approved);
            },
            onToggleGlobalWasm: (enabled) => {
                void handleToggleGlobalWasm(enabled);
            },
            onTogglePluginEnabled: (pluginId, enabled) => {
                void handleTogglePluginEnabled(pluginId, enabled);
            },
            pluginSettingsTabIds: buildPluginSettingsTabMap(),
            searchQuery: state.searchQuery,
        });
    };

    const refreshPluginsList = async () => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.listPlugins !== "function"
        ) {
            return state.plugins;
        }
        try {
            const nextPlugins = await state.transport.listPlugins();
            if (state.disposed) {
                return state.plugins;
            }
            state.plugins = nextPlugins;
            renderPlugins();
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatError(error), "error");
            }
        }
        return state.plugins;
    };

    const actionDeps = {
        formatError,
        hostPermissionSequence,
        onConfirmAction,
        onNotify,
        onPluginsChanged,
        refreshPluginsList,
        renderPlugins,
        state,
    };

    const handleToggleAllowExternalPlugins = (allowed) =>
        runToggleAllowExternalPlugins(actionDeps, allowed);

    const handleSetPluginHostPermissions = (pluginId, permissions) => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.setPluginHostPermissions !== "function"
        ) {
            return Promise.resolve();
        }
        const requestSeq = (hostPermissionSequence.get(pluginId) ?? 0) + 1;
        hostPermissionSequence.set(pluginId, requestSeq);
        const previousChain = hostPermissionChains.get(pluginId) ?? null;
        const snapshotPermissions = [...permissions];
        const nextChain =
            previousChain === null
                ? runSerializedHostPermissionUpdate(
                      actionDeps,
                      pluginId,
                      snapshotPermissions,
                      requestSeq
                  )
                : previousChain.then(() =>
                      runSerializedHostPermissionUpdate(
                          actionDeps,
                          pluginId,
                          snapshotPermissions,
                          requestSeq
                      )
                  );
        const trackedChain = nextChain.finally(() => {
            if (hostPermissionChains.get(pluginId) === trackedChain) {
                hostPermissionChains.delete(pluginId);
            }
        });
        hostPermissionChains.set(pluginId, trackedChain);
        return trackedChain;
    };

    const handleToggleExternalWasmApproval = (pluginId, approved) =>
        runToggleExternalWasmApproval(actionDeps, pluginId, approved);

    const handleToggleGlobalWasm = (enabled) => runToggleGlobalWasm(actionDeps, enabled);

    const handleTogglePluginEnabled = (pluginId, enabled) =>
        runTogglePluginEnabled(actionDeps, pluginId, enabled);

    return {
        closeExternalPluginsWarning,
        handleSetPluginHostPermissions,
        handleToggleAllowExternalPlugins,
        handleToggleExternalWasmApproval,
        handleToggleGlobalWasm,
        handleTogglePluginEnabled,
        openExternalPluginsWarning,
        refreshPluginsList,
        renderPlugins,
        syncExternalPluginsWarningPath,
    };
}

/**
 * Executes one serialized host-permission update for `pluginId`, skipping stale intermediate refreshes.
 * @param {Record<string, any>} deps Action dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @param {Array<string>} permissions Approved permission list to persist.
 * @param {number} requestSeq Sequence counter for this queued update.
 */
async function runSerializedHostPermissionUpdate(deps, pluginId, permissions, requestSeq) {
    const { formatError, hostPermissionSequence, onNotify, onPluginsChanged, refreshPluginsList, state } =
        deps;
    if (
        state.disposed ||
        !state.transport ||
        typeof state.transport.setPluginHostPermissions !== "function"
    ) {
        return;
    }
    try {
        const updated = await state.transport.setPluginHostPermissions(pluginId, permissions);
        if (state.disposed || hostPermissionSequence.get(pluginId) !== requestSeq) {
            return;
        }
        await refreshPluginsList();
        if (state.disposed || hostPermissionSequence.get(pluginId) !== requestSeq) {
            return;
        }
        const grantedCount = Array.isArray(updated.approvedHostPermissions)
            ? updated.approvedHostPermissions.length
            : 0;
        onNotify(
            grantedCount > 0
                ? `Updated host permissions for ${updated.name || pluginId}.`
                : `Revoked host permissions for ${updated.name || pluginId}.`,
            "info"
        );
        await onPluginsChanged(state.plugins);
    } catch (error) {
        if (!state.disposed && hostPermissionSequence.get(pluginId) === requestSeq) {
            await refreshPluginsList();
            if (!state.disposed) {
                onNotify(formatError(error), "error");
            }
        }
    }
}

/**
 * Persists the global `allow_external` policy switch with rollback on error and disposal guards.
 * @param {Record<string, any>} deps Action dependencies.
 * @param {boolean} allowed Desired external plugins policy flag.
 */
async function runToggleAllowExternalPlugins(deps, allowed) {
    const { formatError, onNotify, onPluginsChanged, renderPlugins, state } = deps;
    if (
        state.disposed ||
        !state.transport ||
        typeof state.transport.setAllowExternalPlugins !== "function"
    ) {
        return;
    }
    const previous = state.allowExternalPlugins;
    try {
        state.allowExternalPlugins = Boolean(allowed);
        const nextPlugins = await state.transport.setAllowExternalPlugins(
            state.allowExternalPlugins
        );
        if (state.disposed) {
            return;
        }
        state.plugins = nextPlugins;
        renderPlugins();
        onNotify(
            state.allowExternalPlugins
                ? "Enabled external plugins from the active vault."
                : "Disabled external plugins.",
            "info"
        );
        await onPluginsChanged(state.plugins);
    } catch (error) {
        if (state.disposed) {
            return;
        }
        state.allowExternalPlugins = previous;
        renderPlugins();
        onNotify(formatError(error), "error");
    }
}

/**
 * Persists per-plugin external WASM execution approval or revocation with disposal guards.
 * @param {Record<string, any>} deps Action dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @param {boolean} approved Desired approval flag.
 */
async function runToggleExternalWasmApproval(deps, pluginId, approved) {
    const { formatError, onConfirmAction, onNotify, onPluginsChanged, refreshPluginsList, state } =
        deps;
    if (
        state.disposed ||
        !state.transport ||
        typeof state.transport.setPluginWasmApproval !== "function"
    ) {
        return;
    }
    if (approved && typeof onConfirmAction === "function") {
        const plugin = findPluginById(state.plugins, pluginId);
        const displayName = plugin?.name || pluginId;
        const confirmed = await onConfirmAction({
            body: `Approve compiled WebAssembly execution for ${displayName}? Its WASM module runs in an isolated sandbox with controlled host functions, but binary code cannot be audited as plain text. Approval is pinned to the current package SHA-256 hash.`,
            cancelLabel: "Cancel",
            confirmDanger: false,
            confirmLabel: "Approve WASM",
            title: `Approve WASM for ${displayName}?`,
        });
        if (!confirmed || state.disposed) {
            return;
        }
    }
    try {
        const updated = await state.transport.setPluginWasmApproval(pluginId, approved);
        if (state.disposed) {
            return;
        }
        await refreshPluginsList();
        if (state.disposed) {
            return;
        }
        onNotify(
            approved
                ? `Approved WASM execution for ${updated.name}.`
                : `Revoked WASM execution for ${updated.name}.`,
            "info"
        );
        await onPluginsChanged(state.plugins);
    } catch (error) {
        if (!state.disposed) {
            onNotify(formatError(error), "error");
        }
    }
}

/**
 * Persists the global WASM execution policy flag with rollback on failure and disposal guards.
 * @param {Record<string, any>} deps Action dependencies.
 * @param {boolean} enabled Desired global WASM flag.
 */
async function runToggleGlobalWasm(deps, enabled) {
    const { formatError, onNotify, onPluginsChanged, renderPlugins, state } = deps;
    if (
        state.disposed ||
        !state.transport ||
        typeof state.transport.setGlobalWasmEnabled !== "function"
    ) {
        return;
    }
    const previous = state.globalWasmEnabled;
    try {
        state.globalWasmEnabled = Boolean(enabled);
        const nextPlugins = await state.transport.setGlobalWasmEnabled(state.globalWasmEnabled);
        if (state.disposed) {
            return;
        }
        state.plugins = nextPlugins;
        renderPlugins();
        onNotify(
            state.globalWasmEnabled
                ? "Enabled WASM execution for trusted plugins."
                : "Disabled WASM execution globally.",
            "info"
        );
        await onPluginsChanged(state.plugins);
    } catch (error) {
        if (state.disposed) {
            return;
        }
        state.globalWasmEnabled = previous;
        renderPlugins();
        onNotify(formatError(error), "error");
    }
}

/**
 * Persists a single plugin's enabled or disabled toggle with disposal guards.
 * @param {Record<string, any>} deps Action dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @param {boolean} enabled Desired enabled flag.
 */
async function runTogglePluginEnabled(deps, pluginId, enabled) {
    const { formatError, onConfirmAction, onNotify, onPluginsChanged, refreshPluginsList, state } =
        deps;
    if (
        state.disposed ||
        !state.transport ||
        typeof state.transport.setPluginEnabled !== "function"
    ) {
        return;
    }
    if (enabled && typeof onConfirmAction === "function") {
        const plugin = findPluginById(state.plugins, pluginId);
        const trustProfile = plugin ? resolvePluginTrustProfile(plugin) : null;
        if (
            plugin?.origin === "external" &&
            trustProfile?.executionModel === "isolated_iframe_context"
        ) {
            const displayName = plugin.name || pluginId;
            const confirmed = await onConfirmAction({
                body: `${displayName} is an external JavaScript UI plugin. It runs inside a sandboxed iframe over permission-checked plugin-bridge/1 RPC with no direct access to the host DOM, session tokens, or Tauri IPC. It can still exercise its declared permissions and control content inside its own panel. Only enable plugins from sources you trust.`,
                cancelLabel: "Cancel",
                confirmDanger: false,
                confirmLabel: "Enable plugin",
                title: `Enable ${displayName}?`,
            });
            if (!confirmed || state.disposed) {
                return;
            }
        }
    }
    try {
        const updated = await state.transport.setPluginEnabled(pluginId, Boolean(enabled));
        if (state.disposed) {
            return;
        }
        await refreshPluginsList();
        if (state.disposed) {
            return;
        }
        onNotify(
            enabled
                ? `Enabled ${updated.name || pluginId}.`
                : `Disabled ${updated.name || pluginId}.`,
            "info"
        );
        await onPluginsChanged(state.plugins);
    } catch (error) {
        if (state.disposed) {
            return;
        }
        await refreshPluginsList();
        if (!state.disposed) {
            onNotify(formatError(error), "error");
        }
    }
}

/**
 * Looks up one loaded plugin descriptor by `pluginId` from Settings state.
 * @param {Array<PluginDescriptor> | undefined} plugins Loaded plugin descriptors.
 * @param {string} pluginId Target plugin identifier.
 * @returns {PluginDescriptor | null}
 */
function findPluginById(plugins, pluginId) {
    if (!Array.isArray(plugins)) {
        return null;
    }
    return plugins.find((entry) => entry?.id === pluginId) ?? null;
}
