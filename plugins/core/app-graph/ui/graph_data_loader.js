// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * RPC graph-loading, debounce, `vaultEpoch` / generation staleness guarding, and hidden-tile
 * dirty-deferral orchestration for the optional Core `app-graph` plugin.
 */

import {
    MAX_MAX_NODES,
    MIN_MAX_NODES,
    clampGraphInt,
    clampLocalHops,
    collectRequiredSelectFields,
    normalizeLocalDirection,
} from "./graph_model.js";

/** @typedef {import("./graph_model.js").GraphPreferences} GraphPreferences */
/** @typedef {import("./graph_model.js").GraphWindowState} GraphWindowState */

const EVENT_REFRESH_DEBOUNCE_MS = 140;
const SEARCH_SELECT_FIELDS_DEBOUNCE_MS = 180;

/**
 * @typedef {{
 *   activeCenterEntityId: string | null,
 *   degradedMessage: string | null,
 *   dirtyWhileHidden: boolean,
 *   dirtyWhileHiddenAutoFit: boolean,
 *   dirtyWhileHiddenPreservePositions: boolean,
 *   history: { current: () => unknown },
 *   isTileHidden: boolean,
 *   lastRequestedDirection: string | null,
 *   lastRequestedIncludeOrphans: boolean | null,
 *   lastRequestedMaxNodes: number | null,
 *   lastRequestedSelectFieldsKey: string,
 *   loadErrorMessage: string | null,
 *   loadGeneration: number,
 *   rawGraph: LinkGraph | null,
 *   searchRefetchTimerId: ReturnType<typeof setTimeout> | null,
 *   state: GraphWindowState,
 *   windowId: string,
 * }} GraphLoadablePane
 */

/**
 * Creates the shared graph data loader coordinating `transport.getLinkGraph` calls, vault-event
 * debouncing, dynamic `selectFields` refetches, and hidden-tile dirty deferral across open panes.
 * @param {{
 *   cancelTimeout: (timerId: ReturnType<typeof setTimeout> | null) => void,
 *   getActiveEntity: () => Readonly<ShellActiveEntityInfo> | null,
 *   getPreferences: () => GraphPreferences,
 *   isDisposed: () => boolean,
 *   log?: Readonly<PluginLogApi> | null,
 *   onRecordInitialHistory: (pane: any) => void,
 *   onRecomputeAndRender: (pane: any, renderOptions: { autoFit: boolean, preservePositions: boolean }) => void,
 *   openWindows: Map<string, any>,
 *   scheduleTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>,
 *   shell: Readonly<ShellPluginApi>,
 *   transport: Readonly<ScopedPluginTransport> | StratomiconTransport | null | undefined,
 * }} options Loader dependencies.
 */
export function createGraphDataLoader(options) {
    const {
        cancelTimeout,
        getActiveEntity,
        getPreferences,
        isDisposed,
        log,
        onRecomputeAndRender,
        onRecordInitialHistory,
        openWindows,
        scheduleTimeout,
        shell,
        transport,
    } = options;

    /** @type {ReturnType<typeof setTimeout> | null} */
    let refreshTimerId = null;

    const clearRefreshTimer = () => {
        if (refreshTimerId !== null) {
            cancelTimeout(refreshTimerId);
            refreshTimerId = null;
        }
    };

    const resolveEffectiveCenterId = (pane) => {
        if (pane.state.mode !== "local") {
            return null;
        }
        const activeEntity = getActiveEntity();
        if (pane.state.followFocused) {
            return activeEntity?.entityId ?? null;
        }
        return pane.state.pinnedCenterEntityId ?? activeEntity?.entityId ?? null;
    };

    const clearHiddenDirtyState = (pane) => {
        pane.dirtyWhileHidden = false;
        pane.dirtyWhileHiddenAutoFit = false;
        pane.dirtyWhileHiddenPreservePositions = true;
    };

    const markPaneDirtyWhileHidden = (pane, refreshOptions = {}) => {
        pane.dirtyWhileHidden = true;
        if (refreshOptions.autoFit) {
            pane.dirtyWhileHiddenAutoFit = true;
        }
        if (refreshOptions.preservePositions === false) {
            pane.dirtyWhileHiddenPreservePositions = false;
        }
    };

    const cancelPaneSearchRefetch = (pane) => {
        if (pane.searchRefetchTimerId !== null) {
            cancelTimeout(pane.searchRefetchTimerId);
            pane.searchRefetchTimerId = null;
        }
    };

    const refreshPaneGraph = async (pane, refreshOptions = {}) => {
        if (isDisposed() || openWindows.get(pane.windowId) !== pane) {
            return;
        }
        clearHiddenDirtyState(pane);

        if (shell.getVaultSnapshot() === null || typeof transport?.getLinkGraph !== "function") {
            pane.loadGeneration += 1;
            pane.rawGraph = null;
            pane.degradedMessage = null;
            pane.loadErrorMessage = null;
            pane.activeCenterEntityId = null;
            onRecomputeAndRender(pane, { autoFit: false, preservePositions: false });
            return;
        }

        const centerEntityId = resolveEffectiveCenterId(pane);
        pane.activeCenterEntityId = centerEntityId;
        if (pane.state.mode === "local" && centerEntityId === null) {
            pane.loadGeneration += 1;
            pane.rawGraph = null;
            pane.degradedMessage = null;
            pane.loadErrorMessage = null;
            onRecomputeAndRender(pane, { autoFit: false, preservePositions: false });
            return;
        }

        pane.loadGeneration += 1;
        const requestGeneration = pane.loadGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;

        const selectFields = collectRequiredSelectFields(pane.state);
        const selectFieldsKey = selectFields.join(",");
        const effectiveIncludeOrphans =
            pane.state.mode === "local" ? true : Boolean(pane.state.showOrphans);
        const effectiveMaxNodes = clampGraphInt(
            pane.state.maxNodes,
            MIN_MAX_NODES,
            MAX_MAX_NODES,
            getPreferences().maxNodes
        );
        const effectiveDirection =
            pane.state.mode === "local"
                ? normalizeLocalDirection(pane.state.localDirection, "both")
                : null;

        /** @type {LinkGraphRequest} */
        const request =
            pane.state.mode === "local"
                ? {
                      centerEntityId,
                      direction: effectiveDirection,
                      includeOrphans: true,
                      maxHops: clampLocalHops(pane.state.localHops),
                      maxNodes: effectiveMaxNodes,
                      selectFields,
                  }
                : {
                      includeOrphans: effectiveIncludeOrphans,
                      maxNodes: effectiveMaxNodes,
                      selectFields,
                  };

        const startedAtMs = readLoaderMonotonicMs();
        try {
            const snapshot = await transport.getLinkGraph(request);
            if (
                isDisposed() ||
                openWindows.get(pane.windowId) !== pane ||
                pane.loadGeneration !== requestGeneration ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.rawGraph = snapshot;
            pane.lastRequestedSelectFieldsKey = selectFieldsKey;
            pane.lastRequestedIncludeOrphans = effectiveIncludeOrphans;
            pane.lastRequestedMaxNodes = effectiveMaxNodes;
            pane.lastRequestedDirection = effectiveDirection;
            pane.loadErrorMessage = null;
            const nodeCount = Array.isArray(snapshot.nodes) ? snapshot.nodes.length : 0;
            const edgeCount = Array.isArray(snapshot.edges) ? snapshot.edges.length : 0;
            emitGraphLoaderLog(log, "trace", "graph.load", {
                duration_ms: Math.max(0, Math.round(readLoaderMonotonicMs() - startedAtMs)),
                edge_count: edgeCount,
                mode: pane.state.mode,
                node_count: nodeCount,
                truncated: Boolean(snapshot.truncated),
            });
            const isDegradedSnapshot =
                snapshot.indexStatus === "degraded" || snapshot.indexStatus === "rebuilding";
            pane.degradedMessage = isDegradedSnapshot
                ? "The search index is degraded. Rebuild the index to refresh graph data."
                : null;
            if (isDegradedSnapshot) {
                emitGraphLoaderLog(
                    log,
                    "warn",
                    "graph.index_degraded",
                    {
                        indexStatus: snapshot.indexStatus,
                        mode: pane.state.mode,
                    },
                    "Search index is degraded while loading graph."
                );
            }
            if (snapshot.truncated === true) {
                const nodeCount = Array.isArray(snapshot.nodes) ? snapshot.nodes.length : 0;
                emitGraphLoaderLog(
                    log,
                    "warn",
                    "graph.truncated",
                    {
                        maxNodes: effectiveMaxNodes,
                        mode: pane.state.mode,
                        nodeCount,
                        totalEntityCount:
                            typeof snapshot.totalEntityCount === "number"
                                ? snapshot.totalEntityCount
                                : nodeCount,
                    },
                    "Graph snapshot was truncated to the configured maxNodes cap."
                );
            }
            onRecomputeAndRender(pane, {
                autoFit: Boolean(refreshOptions.autoFit),
                preservePositions: refreshOptions.preservePositions !== false,
            });
            if (pane.history.current() === null) {
                onRecordInitialHistory(pane);
            }
        } catch (error) {
            if (
                isDisposed() ||
                openWindows.get(pane.windowId) !== pane ||
                pane.loadGeneration !== requestGeneration ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            const errorCode = typeof error?.code === "string" ? error.code : "unknown";
            if (errorCode === "index_degraded") {
                pane.degradedMessage =
                    "The search index is degraded or rebuilding. Rebuild the index to load the graph.";
                pane.loadErrorMessage = null;
                emitGraphLoaderLog(
                    log,
                    "warn",
                    "graph.index_degraded",
                    {
                        code: errorCode,
                        mode: pane.state.mode,
                    },
                    "Graph load failed because the search index is degraded."
                );
            } else if (errorCode === "not_found" && pane.state.mode === "local") {
                pane.rawGraph = null;
                pane.degradedMessage = null;
                pane.loadErrorMessage =
                    "The centered document is no longer present in the active vault.";
                emitGraphLoaderLog(log, "warn", "graph.load_failed", {
                    code: errorCode,
                    mode: pane.state.mode,
                });
            } else {
                pane.degradedMessage = null;
                pane.loadErrorMessage =
                    typeof error?.message === "string" && error.message.length > 0
                        ? error.message
                        : "Could not load graph data.";
                emitGraphLoaderLog(log, "warn", "graph.load_failed", {
                    code: errorCode,
                    mode: pane.state.mode,
                });
            }
            onRecomputeAndRender(pane, { autoFit: false, preservePositions: true });
        }
    };

    const flushDirtyHiddenPane = (pane) => {
        if (!pane.dirtyWhileHidden || pane.isTileHidden) {
            return;
        }
        const autoFit = pane.dirtyWhileHiddenAutoFit;
        const preservePositions = pane.dirtyWhileHiddenPreservePositions;
        clearHiddenDirtyState(pane);
        void refreshPaneGraph(pane, { autoFit, preservePositions });
    };

    const refreshAllOpenWindows = (refreshOptions = {}) => {
        for (const pane of openWindows.values()) {
            if (pane.isTileHidden) {
                markPaneDirtyWhileHidden(pane, refreshOptions);
                continue;
            }
            void refreshPaneGraph(pane, refreshOptions);
        }
    };

    const scheduleRefreshAll = () => {
        clearRefreshTimer();
        refreshTimerId = scheduleTimeout(() => {
            refreshTimerId = null;
            if (!isDisposed()) {
                refreshAllOpenWindows({ autoFit: false, preservePositions: true });
            }
        }, EVENT_REFRESH_DEBOUNCE_MS);
    };

    const syncAfterStateMutation = (pane, mutationOptions = null) => {
        const requiredFieldsKey = collectRequiredSelectFields(pane.state).join(",");
        const needsSelectFieldsRefetch =
            pane.rawGraph !== null && requiredFieldsKey !== pane.lastRequestedSelectFieldsKey;
        const needsOrphanRefetch =
            pane.rawGraph !== null &&
            pane.state.mode === "global" &&
            pane.lastRequestedIncludeOrphans !== pane.state.showOrphans;
        const needsMaxNodesRefetch =
            pane.rawGraph !== null && pane.lastRequestedMaxNodes !== pane.state.maxNodes;
        const needsDirectionRefetch =
            pane.rawGraph !== null &&
            pane.state.mode === "local" &&
            pane.lastRequestedDirection !== pane.state.localDirection;

        if (needsOrphanRefetch || needsMaxNodesRefetch || needsDirectionRefetch) {
            cancelPaneSearchRefetch(pane);
            void refreshPaneGraph(pane, {
                autoFit: needsDirectionRefetch,
                preservePositions: !needsDirectionRefetch,
            });
            return;
        }
        if (needsSelectFieldsRefetch) {
            if (mutationOptions?.debounceSelectFields === true) {
                onRecomputeAndRender(pane, { autoFit: false, preservePositions: true });
                cancelPaneSearchRefetch(pane);
                pane.searchRefetchTimerId = scheduleTimeout(() => {
                    pane.searchRefetchTimerId = null;
                    if (!isDisposed() && openWindows.get(pane.windowId) === pane) {
                        void refreshPaneGraph(pane, { autoFit: false, preservePositions: true });
                    }
                }, SEARCH_SELECT_FIELDS_DEBOUNCE_MS);
                return;
            }
            cancelPaneSearchRefetch(pane);
            void refreshPaneGraph(pane, { autoFit: false, preservePositions: true });
            return;
        }
        cancelPaneSearchRefetch(pane);
        onRecomputeAndRender(pane, { autoFit: false, preservePositions: true });
    };

    return {
        cancelPaneSearchRefetch,
        clearHiddenDirtyState,
        clearRefreshTimer,
        flushDirtyHiddenPane,
        markPaneDirtyWhileHidden,
        refreshAllOpenWindows,
        refreshPaneGraph,
        resolveEffectiveCenterId,
        scheduleRefreshAll,
        syncAfterStateMutation,
    };
}

/**
 * Emits a structured graph data loader log entry safely without risking unhandled rejections.
 * @param {Readonly<PluginLogApi> | null | undefined} log Scoped plugin log API.
 * @param {"error" | "info" | "trace" | "warn"} level Severity level.
 * @param {string} event Event identifier.
 * @param {Record<string, unknown>} fields Sanitized metadata.
 * @param {string | null} [message] Optional human summary.
 */
function emitGraphLoaderLog(log, level, event, fields, message = null) {
    const emitter = log?.[level];
    if (typeof emitter !== "function") {
        return;
    }
    try {
        void Promise.resolve(emitter.call(log, event, fields, message)).catch(() => {});
    } catch {
        // Isolate diagnostic logging failures from graph rendering.
    }
}

function readLoaderMonotonicMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}
