// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Plugin policy, enablement, WASM approval, serialized desktop host-permission updates, and
 * external plugin warning modal handlers for the Shell Settings modal.
 */

import { normalizeExternalPluginErrors, renderPluginsOverview } from "./plugins.js";
import { resolvePluginTrustProfile } from "./plugins_card.js";

const ALLOW_EXTERNAL_POLICY_CONFIG = Object.freeze({
    disabledMessage: "Disabled external plugins.",
    enabledMessage: "Enabled external plugins from the active vault.",
    stateKey: /** @type {"allowExternalPlugins"} */ ("allowExternalPlugins"),
    transportMethod: /** @type {"setAllowExternalPlugins"} */ ("setAllowExternalPlugins"),
});

const GLOBAL_WASM_POLICY_CONFIG = Object.freeze({
    disabledMessage: "Disabled WASM execution globally.",
    enabledMessage: "Enabled WASM execution for trusted plugins.",
    stateKey: /** @type {"globalWasmEnabled"} */ ("globalWasmEnabled"),
    transportMethod: /** @type {"setGlobalWasmEnabled"} */ ("setGlobalWasmEnabled"),
});

/**
 * @typedef {{
 *   confirmedValue: boolean | null,
 *   inFlightCount: number,
 *   sequence: number,
 * }} PolicyToggleState
 */

/**
 * @typedef {{
 *   chain: Promise<void> | null,
 *   confirmedPlugins: Array<PluginDescriptor> | null,
 *   inFlightCount: number,
 * }} SharedPolicyChainState
 */

/**
 * @typedef {{
 *   disabledMessage: string,
 *   enabledMessage: string,
 *   stateKey: "allowExternalPlugins" | "globalWasmEnabled",
 *   toggleState: PolicyToggleState,
 *   transportMethod: "setAllowExternalPlugins" | "setGlobalWasmEnabled",
 * }} SerializedPolicySpec
 */

/**
 * Creates the Settings Plugins actions controller with disposal guards and serialized host-permission updates.
 * @param {{ buildPluginSettingsTabMap: () => Map<string, string>, elements: Record<string, any>, formatError: (error: unknown) => string, onConfirmAction?: ((spec: ShellDialogSpec) => Promise<boolean>) | null, onExternalWarningClosed?: ((restoreFocus: boolean, wasOpen: boolean) => void) | null, onExternalWarningOpened?: ((initialFocusElement: HTMLElement | null) => void) | null, onNotify: (message: string, tone?: string) => void, onPluginsChanged: (plugins?: Array<PluginDescriptor>) => Promise<void>, onReloadPlugins?: (() => Promise<Array<PluginDescriptor> | void> | Array<PluginDescriptor> | void) | null, setActiveSettingsTab: (tabId: string) => void, state: Record<string, any> }} context Action dependencies.
 * @returns {{ closeExternalPluginsWarning: (restoreFocus?: boolean) => void, handleReloadPlugins: () => Promise<Array<PluginDescriptor>>, handleSetPluginHostPermissions: (pluginId: string, permissions: Array<string>) => Promise<void>, handleToggleAllowExternalPlugins: (allowed: boolean) => Promise<void>, handleToggleExternalWasmApproval: (pluginId: string, approved: boolean) => Promise<void>, handleToggleGlobalWasm: (enabled: boolean) => Promise<void>, handleTogglePluginEnabled: (pluginId: string, enabled: boolean) => Promise<void>, openExternalPluginsWarning: () => void, refreshPluginsList: () => Promise<Array<PluginDescriptor>>, renderPlugins: () => void, syncExternalPluginsWarningPath: () => void }}
 */
export function createSettingsPluginsActionsController(context) {
    const {
        buildPluginSettingsTabMap,
        elements,
        formatError,
        onConfirmAction = null,
        onExternalWarningClosed = null,
        onExternalWarningOpened = null,
        onNotify,
        onPluginsChanged,
        onReloadPlugins = null,
        setActiveSettingsTab,
        state,
    } = context;

    /** @type {SharedPolicyChainState} */
    const sharedPolicyChainState = {
        chain: null,
        confirmedPlugins: null,
        inFlightCount: 0,
    };
    const allowExternalPolicySpec = {
        ...ALLOW_EXTERNAL_POLICY_CONFIG,
        toggleState: createPolicyToggleState(),
    };
    const globalWasmPolicySpec = {
        ...GLOBAL_WASM_POLICY_CONFIG,
        toggleState: createPolicyToggleState(),
    };
    /** @type {Map<string, Promise<void>>} */
    const hostPermissionChains = new Map();
    /** @type {Map<string, number>} */
    const hostPermissionSequence = new Map();
    /** @type {Set<string>} */
    const inFlightEnableToggleIds = new Set();
    /** @type {Set<string>} */
    const inFlightWasmApprovalIds = new Set();
    let pluginsListGeneration = 0;
    let reloadingPlugins = false;

    const closeExternalPluginsWarning = (restoreFocus = true) => {
        const wasOpen = Boolean(
            elements.externalPluginsWarningModal && !elements.externalPluginsWarningModal.hidden
        );
        if (elements.externalPluginsWarningModal) {
            elements.externalPluginsWarningModal.hidden = true;
        }
        if (typeof onExternalWarningClosed === "function") {
            onExternalWarningClosed(Boolean(restoreFocus), wasOpen);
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
        if (typeof onExternalWarningOpened === "function") {
            onExternalWarningOpened(elements.externalPluginsWarningCancel ?? null);
        } else if (typeof elements.externalPluginsWarningCancel?.focus === "function") {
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
            externalPluginErrors: state.externalPluginErrors ?? [],
            externalPluginsPath: state.externalPluginsPath,
            globalWasmEnabled: state.globalWasmEnabled,
            onOpenPluginSettings: (tabId) => setActiveSettingsTab(tabId),
            onReloadPlugins: () => {
                void handleReloadPlugins();
            },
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
            runtimeErrors: state.pluginRuntimeErrors ?? null,
            searchQuery: state.searchQuery,
        });
    };

    const getPluginsListGeneration = () => pluginsListGeneration;
    const nextPluginsListGeneration = () => {
        pluginsListGeneration += 1;
        return pluginsListGeneration;
    };

    const commitPluginsList = (nextPlugins) => {
        nextPluginsListGeneration();
        sharedPolicyChainState.confirmedPlugins = null;
        state.plugins = nextPlugins;
        renderPlugins();
    };

    const refreshPluginsList = async () => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.listPlugins !== "function"
        ) {
            return state.plugins;
        }
        const requestGeneration = nextPluginsListGeneration();
        try {
            const nextPlugins = await state.transport.listPlugins();
            if (state.disposed || requestGeneration !== pluginsListGeneration) {
                return state.plugins;
            }
            state.plugins = nextPlugins;
            renderPlugins();
        } catch (error) {
            if (!state.disposed && requestGeneration === pluginsListGeneration) {
                onNotify(formatError(error), "error");
            }
        }
        return state.plugins;
    };

    const actionDeps = {
        commitPluginsList,
        formatError,
        getPluginsListGeneration,
        hostPermissionSequence,
        inFlightEnableToggleIds,
        inFlightWasmApprovalIds,
        nextPluginsListGeneration,
        onConfirmAction,
        onNotify,
        onPluginsChanged,
        onReloadPlugins,
        refreshPluginsList,
        renderPlugins,
        sharedPolicyChainState,
        state,
    };

    /**
     * Serializes global policy toggles (`allowExternalPlugins` and `globalWasmEnabled`) on a
     * single shared promise chain so concurrent toggles across either flag execute strictly in
     * enqueue order without backend policy inversion or cross-flag stale rollbacks.
     * @param {SerializedPolicySpec} policySpec Target policy flag descriptor and per-flag state.
     * @param {boolean} nextValue Desired boolean policy value.
     * @returns {Promise<void>}
     */
    const enqueueSerializedPolicyToggle = (policySpec, nextValue) => {
        const { stateKey, toggleState, transportMethod } = policySpec;
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport[transportMethod] !== "function"
        ) {
            return Promise.resolve();
        }
        const desired = Boolean(nextValue);
        if (toggleState.inFlightCount === 0) {
            toggleState.confirmedValue = Boolean(state[stateKey]);
        }
        if (sharedPolicyChainState.inFlightCount === 0) {
            sharedPolicyChainState.confirmedPlugins = null;
        }
        toggleState.inFlightCount += 1;
        sharedPolicyChainState.inFlightCount += 1;
        toggleState.sequence += 1;
        const requestSequence = toggleState.sequence;
        const previousOptimisticValue = Boolean(state[stateKey]);
        state[stateKey] = desired;
        if (previousOptimisticValue !== desired) {
            renderPlugins();
        }
        const previousChain = sharedPolicyChainState.chain;
        const runStep = () =>
            runSerializedPolicyToggle(actionDeps, policySpec, desired, requestSequence);
        const nextChain =
            previousChain === null ? runStep() : previousChain.then(runStep, runStep);
        const trackedChain = nextChain.finally(() => {
            toggleState.inFlightCount = Math.max(0, toggleState.inFlightCount - 1);
            sharedPolicyChainState.inFlightCount = Math.max(
                0,
                sharedPolicyChainState.inFlightCount - 1
            );
            if (toggleState.inFlightCount === 0) {
                toggleState.confirmedValue = null;
            }
            if (sharedPolicyChainState.chain === trackedChain) {
                sharedPolicyChainState.chain = null;
            }
            if (sharedPolicyChainState.inFlightCount === 0) {
                sharedPolicyChainState.confirmedPlugins = null;
            }
        });
        sharedPolicyChainState.chain = trackedChain;
        return trackedChain;
    };

    const handleReloadPlugins = async () => {
        if (state.disposed || reloadingPlugins) {
            return state.plugins;
        }
        reloadingPlugins = true;
        try {
            return await runReloadPlugins(actionDeps);
        } finally {
            reloadingPlugins = false;
        }
    };

    const handleToggleAllowExternalPlugins = (allowed) =>
        enqueueSerializedPolicyToggle(allowExternalPolicySpec, allowed);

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

    const handleToggleGlobalWasm = (enabled) =>
        enqueueSerializedPolicyToggle(globalWasmPolicySpec, enabled);

    const handleTogglePluginEnabled = (pluginId, enabled) =>
        runTogglePluginEnabled(actionDeps, pluginId, enabled);

    return {
        closeExternalPluginsWarning,
        handleReloadPlugins,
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
 * Creates per-flag sequence and rollback state for a serialized plugin policy switch.
 * @returns {PolicyToggleState}
 */
function createPolicyToggleState() {
    return {
        confirmedValue: null,
        inFlightCount: 0,
        sequence: 0,
    };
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

/**
 * Reloads discovered plugin descriptors, reconciles active UI plugins, and emits a status toast.
 * @param {Record<string, any>} deps Action dependencies.
 * @returns {Promise<Array<PluginDescriptor>>}
 */
async function runReloadPlugins(deps) {
    const {
        formatError,
        getPluginsListGeneration,
        nextPluginsListGeneration,
        onNotify,
        onPluginsChanged,
        onReloadPlugins,
        renderPlugins,
        state,
    } = deps;
    if (state.disposed) {
        return state.plugins;
    }
    const hasCustomReload = typeof onReloadPlugins === "function";
    if (
        !hasCustomReload &&
        (!state.transport || typeof state.transport.listPlugins !== "function")
    ) {
        return state.plugins;
    }
    const requestGeneration = nextPluginsListGeneration();
    try {
        if (hasCustomReload) {
            const reloaded = await onReloadPlugins();
            if (state.disposed || getPluginsListGeneration() !== requestGeneration) {
                return state.plugins;
            }
            if (Array.isArray(reloaded)) {
                state.plugins = reloaded;
                renderPlugins();
            }
            return state.plugins;
        }
        const nextPlugins = await state.transport.listPlugins();
        if (state.disposed || getPluginsListGeneration() !== requestGeneration) {
            return state.plugins;
        }
        const resolvedPlugins = Array.isArray(nextPlugins) ? nextPlugins : [];
        state.plugins = resolvedPlugins;
        renderPlugins();
        await onPluginsChanged(resolvedPlugins);
        if (!state.disposed && getPluginsListGeneration() === requestGeneration) {
            const count = resolvedPlugins.length;
            onNotify(
                count === 1 ? "Reloaded 1 plugin." : `Reloaded ${count} plugins.`,
                "info"
            );
        }
        return state.plugins;
    } catch (error) {
        if (!state.disposed && getPluginsListGeneration() === requestGeneration) {
            onNotify(formatError(error), "error");
        }
        return state.plugins;
    }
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
 * Executes one serialized policy-toggle RPC with ordered rollback to the last confirmed flag and
 * plugin list across queued toggles, guarded against disposal.
 * @param {Record<string, any>} deps Action dependencies.
 * @param {SerializedPolicySpec} policySpec Target policy flag descriptor and chain state.
 * @param {boolean} desired Desired boolean policy value for this queued step.
 * @param {number} requestSequence Monotonic sequence number assigned when enqueued.
 * @returns {Promise<void>}
 */
async function runSerializedPolicyToggle(deps, policySpec, desired, requestSequence) {
    const {
        commitPluginsList,
        formatError,
        onNotify,
        onPluginsChanged,
        renderPlugins,
        sharedPolicyChainState,
        state,
    } = deps;
    const { disabledMessage, enabledMessage, stateKey, toggleState, transportMethod } = policySpec;
    if (
        state.disposed ||
        !state.transport ||
        typeof state.transport[transportMethod] !== "function"
    ) {
        return;
    }
    if (requestSequence === toggleState.sequence && Boolean(state[stateKey]) !== desired) {
        state[stateKey] = desired;
        renderPlugins();
    }
    try {
        const nextPlugins = await state.transport[transportMethod](desired);
        if (state.disposed) {
            return;
        }
        toggleState.confirmedValue = desired;
        if (requestSequence !== toggleState.sequence) {
            sharedPolicyChainState.confirmedPlugins = nextPlugins;
            return;
        }
        state[stateKey] = desired;
        let loadErrorCount = 0;
        if (
            stateKey === "allowExternalPlugins" &&
            desired &&
            typeof state.transport.getRuntimeStatus === "function"
        ) {
            try {
                const runtime = await state.transport.getRuntimeStatus();
                if (state.disposed) {
                    return;
                }
                const normalizedErrors = normalizeExternalPluginErrors(
                    runtime?.externalPluginErrors
                );
                state.externalPluginErrors = normalizedErrors;
                if (requestSequence !== toggleState.sequence) {
                    sharedPolicyChainState.confirmedPlugins = nextPlugins;
                    return;
                }
                loadErrorCount = normalizedErrors.length;
            } catch {
                if (state.disposed) {
                    return;
                }
                if (requestSequence !== toggleState.sequence) {
                    sharedPolicyChainState.confirmedPlugins = nextPlugins;
                    return;
                }
                // Preserve enabled policy state when best-effort runtime diagnostics refresh fails.
            }
        }
        commitPluginsList(nextPlugins);
        if (stateKey === "allowExternalPlugins" && desired && loadErrorCount > 0) {
            const noun = loadErrorCount === 1 ? "package" : "packages";
            onNotify(
                `Enabled external plugins, but ${loadErrorCount} ${noun} failed to load. Check Plugins or Diagnostic logs.`,
                "error"
            );
        } else {
            onNotify(desired ? enabledMessage : disabledMessage, "info");
        }
        if (!state.disposed) {
            await onPluginsChanged(nextPlugins);
        }
    } catch (error) {
        if (state.disposed || requestSequence !== toggleState.sequence) {
            return;
        }
        state[stateKey] = Boolean(toggleState.confirmedValue);
        if (sharedPolicyChainState.confirmedPlugins !== null) {
            const rollbackPlugins = sharedPolicyChainState.confirmedPlugins;
            commitPluginsList(rollbackPlugins);
            onNotify(formatError(error), "error");
            if (!state.disposed) {
                try {
                    await onPluginsChanged(rollbackPlugins);
                } catch {
                    // Preserve rollback error toast and prevent unhandled chain rejection.
                }
            }
            return;
        }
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
    const {
        formatError,
        inFlightWasmApprovalIds,
        onConfirmAction,
        onNotify,
        onPluginsChanged,
        refreshPluginsList,
        state,
    } = deps;
    if (
        state.disposed ||
        inFlightWasmApprovalIds.has(pluginId) ||
        !state.transport ||
        typeof state.transport.setPluginWasmApproval !== "function"
    ) {
        return;
    }
    inFlightWasmApprovalIds.add(pluginId);
    try {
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
    } finally {
        inFlightWasmApprovalIds.delete(pluginId);
    }
}

/**
 * Persists a single plugin's enabled or disabled toggle with disposal guards.
 * @param {Record<string, any>} deps Action dependencies.
 * @param {string} pluginId Target plugin identifier.
 * @param {boolean} enabled Desired enabled flag.
 */
async function runTogglePluginEnabled(deps, pluginId, enabled) {
    const {
        formatError,
        inFlightEnableToggleIds,
        onConfirmAction,
        onNotify,
        onPluginsChanged,
        refreshPluginsList,
        state,
    } = deps;
    if (
        state.disposed ||
        inFlightEnableToggleIds.has(pluginId) ||
        !state.transport ||
        typeof state.transport.setPluginEnabled !== "function"
    ) {
        return;
    }
    inFlightEnableToggleIds.add(pluginId);
    try {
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
    } finally {
        inFlightEnableToggleIds.delete(pluginId);
    }
}
