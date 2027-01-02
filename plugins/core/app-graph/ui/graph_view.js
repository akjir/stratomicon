// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-graph:graph` Tile Window controller coordinating global vault graphs,
 * local N-hop neighborhood graphs synced to the focused document (`shell:active-entity-changed`),
 * Left/Right `WindowShell` drawers, interactive Canvas 2D rendering, context menus, `15s`
 * hidden-tile memory trimming, `version: 3` per-window session state persistence (camera, physics
 * pause, pinned coordinates), `vault_shared` synced group presets, and debounced `CoreEvent`
 * updates.
 */

import { createGraphCanvasController } from "./graph_canvas.js";
import { createGraphDataLoader } from "./graph_data_loader.js";
import {
    focusFiltersSearchInput,
    renderFiltersAndGroupsDrawer,
} from "./graph_drawer_filters.js";
import { renderInspectorDrawer } from "./graph_drawer_inspector.js";
import { renderPhysicsDrawer } from "./graph_drawer_physics.js";
import { exportGraphAsPng, exportGraphAsSvg } from "./graph_export.js";
import { createGraphHistoryStack } from "./graph_history.js";
import {
    APP_GRAPH_WINDOW_TYPE_ID,
    GRAPH_STATE_SCHEMA_VERSION,
    MAX_COLOR_GROUPS,
    MAX_GROUP_PRESETS,
    MAX_MAX_NODES,
    MAX_PINNED_NODES_PER_WINDOW,
    MIN_MAX_NODES,
    applyGroupPresetToState,
    buildGraphViewModel,
    clampGraphInt,
    clampLocalHops,
    createColorGroupRule,
    createDefaultWindowState,
    createGroupPreset,
    moveColorGroupRule,
    normalizeCameraState,
    normalizeLocalDirection,
    normalizePinnedPositions,
    normalizeWindowState,
    resetGraphFilters,
    serializeWindowState,
    updateColorGroupRule,
} from "./graph_model.js";
import { findShortestGraphPath } from "./graph_path.js";
import {
    GRAPH_DEFAULT_PRESET_SETTINGS_KEY,
    GRAPH_PRESETS_SETTINGS_KEY,
    deserializeGraphPresetsRecord,
    serializeGraphPresetsRecord,
} from "./graph_presets.js";
import {
    registerGraphShellTargets,
    showGraphCanvasContextMenu,
    showGraphExportMenu,
    showGraphNodeContextMenu,
} from "./graph_shell_interactions.js";
import { GRAPH_COLOR_SLOTS, readGraphThemePalette } from "./graph_theme.js";
import {
    buildHeaderActionElements,
    buildToolbarElements,
    syncDegradedBanner,
    syncEmptyOverlay,
    syncHeaderActionsState,
    syncToolbarState,
    syncWindowHeaderState,
} from "./graph_toolbar.js";

/** @typedef {import("./graph_model.js").GraphGroupPreset} GraphGroupPreset */
/** @typedef {import("./graph_model.js").GraphPersistedCamera} GraphPersistedCamera */
/** @typedef {import("./graph_model.js").GraphPreferences} GraphPreferences */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_model.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_path.js").GraphPathMode} GraphPathMode */
/** @typedef {import("./graph_path.js").GraphPathResult} GraphPathResult */
/** @typedef {import("./graph_theme.js").GraphThemePalette} GraphThemePalette */
/** @typedef {import("./graph_toolbar.js").GraphHeaderActionElements} GraphHeaderActionElements */
/** @typedef {import("./graph_toolbar.js").GraphToolbarElements} GraphToolbarElements */

const CAMERA_SAVE_DEBOUNCE_MS = 220;
const HIDDEN_TILE_TRIM_DELAY_MS = 15_000;
const PRESETS_READ_OPTIONS = Object.freeze({ view: "vault_shared" });
const PRESETS_WRITE_OPTIONS = Object.freeze({ bucket: "vault_shared" });
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * @typedef {{
 *   activeCenterEntityId: string | null,
 *   activePath: GraphPathResult | null,
 *   applyingHistory: boolean,
 *   bannerElement: HTMLDivElement,
 *   cameraSaveTimerId: ReturnType<typeof setTimeout> | null,
 *   canvasController: ReturnType<typeof createGraphCanvasController>,
 *   container: HTMLElement,
 *   degradedMessage: string | null,
 *   dirtyWhileHidden: boolean,
 *   dirtyWhileHiddenAutoFit: boolean,
 *   dirtyWhileHiddenPreservePositions: boolean,
 *   disposePane: () => void,
 *   disposers: Array<() => void>,
 *   emptyOverlayElement: HTMLDivElement,
 *   filtersDrawerContainer: HTMLElement | null,
 *   headerActions: GraphHeaderActionElements | null,
 *   hiddenTileTrimTimerId: ReturnType<typeof setTimeout> | null,
 *   history: ReturnType<typeof createGraphHistoryStack>,
 *   inspectorDrawerContainer: HTMLElement | null,
 *   isTileHidden: boolean,
 *   lastRequestedDirection: string | null,
 *   lastRequestedIncludeOrphans: boolean | null,
 *   lastRequestedMaxNodes: number | null,
 *   lastRequestedSelectFieldsKey: string,
 *   loadErrorMessage: string | null,
 *   loadGeneration: number,
 *   pathMode: GraphPathMode,
 *   pathStartNodeId: string | null,
 *   pathTargetNodeId: string | null,
 *   pendingRestoredCamera: GraphPersistedCamera | null,
 *   physicsDrawerContainer: HTMLElement | null,
 *   rawGraph: LinkGraph | null,
 *   rootElement: HTMLDivElement,
 *   searchMatchCursor: number,
 *   searchRefetchTimerId: ReturnType<typeof setTimeout> | null,
 *   stageElement: HTMLDivElement,
 *   state: GraphWindowState,
 *   toolbar: GraphToolbarElements,
 *   viewModel: GraphViewModel,
 *   windowId: string,
 *   windowShell: WindowShellApi,
 * }} GraphWindowRuntime
 */

/**
 * Creates the multi-window Graph controller for `app-graph:graph`.
 * @param {{
 *   context: ShellPluginContext,
 *   documentObject: Document,
 *   getPreferences: () => GraphPreferences,
 *   globalObject: StratomiconGlobalObject & Record<string, any>,
 *   onStateChanged: () => void,
 * }} options Controller dependencies.
 */
export function createGraphWorkspaceController(options) {
    const { context, documentObject, getPreferences, globalObject, onStateChanged } = options;
    const shell = context.shell;
    const transport = context.transport;

    /** @type {Map<string, GraphWindowRuntime>} */
    const openWindows = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const savedWindowStates = new Map();
    /** @type {Array<GraphGroupPreset>} */
    let savedPresets = [];
    /** @type {string | null} */
    let defaultPresetId = null;
    let inFlightPresetWrites = 0;
    let presetMutationSeq = 0;
    let presetSaveTail = Promise.resolve();
    let vaultGeneration = 0;
    /** @type {Readonly<ShellActiveEntityInfo> | null} */
    let activeEntity =
        typeof shell.getActiveEntity === "function" ? shell.getActiveEntity() : null;
    /** @type {Readonly<GraphThemePalette>} */
    let activePalette = readGraphThemePalette(documentObject, globalObject, context.ui?.theme);
    let disposed = false;

    const persistPresets = () => {
        const settingsApi = context.settings;
        if (
            !settingsApi ||
            (typeof settingsApi.setBatch !== "function" &&
                typeof settingsApi.set !== "function" &&
                typeof settingsApi.remove !== "function")
        ) {
            return Promise.resolve();
        }
        const capturedGeneration = vaultGeneration;
        const snapshotPresets = savedPresets.map((preset) => ({
            ...preset,
            colorGroups: preset.colorGroups.map((rule) => ({ ...rule })),
        }));
        const snapshotDefaultId = defaultPresetId;

        const task = presetSaveTail.then(async () => {
            if (disposed || vaultGeneration !== capturedGeneration) {
                return;
            }
            const serializedRecord = serializeGraphPresetsRecord(snapshotPresets);
            const effectiveDefaultId =
                serializedRecord !== null &&
                typeof snapshotDefaultId === "string" &&
                Object.hasOwn(serializedRecord, snapshotDefaultId)
                    ? snapshotDefaultId
                    : null;
            inFlightPresetWrites += 1;
            try {
                if (typeof settingsApi.setBatch === "function") {
                    /** @type {Array<SettingsBatchEntry>} */
                    const batchEntries = [
                        serializedRecord === null
                            ? { key: GRAPH_PRESETS_SETTINGS_KEY, remove: true }
                            : { key: GRAPH_PRESETS_SETTINGS_KEY, value: serializedRecord },
                        effectiveDefaultId === null
                            ? { key: GRAPH_DEFAULT_PRESET_SETTINGS_KEY, remove: true }
                            : {
                                  key: GRAPH_DEFAULT_PRESET_SETTINGS_KEY,
                                  value: effectiveDefaultId,
                              },
                    ];
                    await settingsApi.setBatch(batchEntries, PRESETS_WRITE_OPTIONS);
                } else {
                    if (serializedRecord === null) {
                        if (typeof settingsApi.remove === "function") {
                            await settingsApi.remove(
                                GRAPH_PRESETS_SETTINGS_KEY,
                                PRESETS_WRITE_OPTIONS
                            );
                        }
                    } else if (typeof settingsApi.set === "function") {
                        await settingsApi.set(
                            GRAPH_PRESETS_SETTINGS_KEY,
                            serializedRecord,
                            PRESETS_WRITE_OPTIONS
                        );
                    }
                    if (effectiveDefaultId === null) {
                        if (typeof settingsApi.remove === "function") {
                            await settingsApi.remove(
                                GRAPH_DEFAULT_PRESET_SETTINGS_KEY,
                                PRESETS_WRITE_OPTIONS
                            );
                        }
                    } else if (typeof settingsApi.set === "function") {
                        await settingsApi.set(
                            GRAPH_DEFAULT_PRESET_SETTINGS_KEY,
                            effectiveDefaultId,
                            PRESETS_WRITE_OPTIONS
                        );
                    }
                }
            } catch (error) {
                if (!disposed && vaultGeneration === capturedGeneration) {
                    const notifyMessage =
                        typeof error?.message === "string" && error.message.length > 0
                            ? error.message
                            : "Could not save graph presets.";
                    void Promise.resolve(
                        context.log?.warn?.(
                            "graph.presets_save_failed",
                            { code: extractSafeGraphErrorCode(error) },
                            "Could not save graph presets."
                        )
                    ).catch(() => {});
                    shell.notify(notifyMessage, "error");
                }
            } finally {
                inFlightPresetWrites = Math.max(0, inFlightPresetWrites - 1);
            }
        });
        presetSaveTail = task.catch(() => {});
        return task;
    };

    const refreshPresets = async (refreshOptions = {}) => {
        if (disposed) {
            return;
        }
        if (refreshOptions?.ignoreWhileSaving && inFlightPresetWrites > 0) {
            return;
        }
        if (typeof shell.getVaultSnapshot === "function" && shell.getVaultSnapshot() === null) {
            savedPresets = [];
            defaultPresetId = null;
            syncAllFiltersDrawers();
            return;
        }
        const settingsApi = context.settings;
        if (!settingsApi || typeof settingsApi.get !== "function") {
            return;
        }
        const capturedGeneration = vaultGeneration;
        const capturedSeq = presetMutationSeq;
        try {
            const [rawPresets, rawDefaultId] = await Promise.all([
                settingsApi.get(GRAPH_PRESETS_SETTINGS_KEY, PRESETS_READ_OPTIONS),
                settingsApi.get(GRAPH_DEFAULT_PRESET_SETTINGS_KEY, PRESETS_READ_OPTIONS),
            ]);
            if (
                disposed ||
                vaultGeneration !== capturedGeneration ||
                presetMutationSeq !== capturedSeq
            ) {
                return;
            }
            const nextPresets = deserializeGraphPresetsRecord(rawPresets);
            const nextDefaultId =
                typeof rawDefaultId === "string" &&
                nextPresets.some((item) => item.id === rawDefaultId)
                    ? rawDefaultId
                    : null;
            savedPresets = nextPresets;
            defaultPresetId = nextDefaultId;
            syncAllFiltersDrawers();
        } catch {
            if (
                !disposed &&
                vaultGeneration === capturedGeneration &&
                presetMutationSeq === capturedSeq
            ) {
                savedPresets = [];
                defaultPresetId = null;
                syncAllFiltersDrawers();
            }
        }
    };

    const scheduleTimeout = (callback, delayMs) => {
        if (typeof globalObject?.setTimeout === "function") {
            return globalObject.setTimeout(callback, delayMs);
        }
        return setTimeout(callback, delayMs);
    };

    const cancelTimeout = (timerId) => {
        if (timerId === null) {
            return;
        }
        if (typeof globalObject?.clearTimeout === "function") {
            globalObject.clearTimeout(timerId);
            return;
        }
        clearTimeout(timerId);
    };

    const clearPaneTimers = (pane) => {
        if (pane.hiddenTileTrimTimerId !== null) {
            cancelTimeout(pane.hiddenTileTrimTimerId);
            pane.hiddenTileTrimTimerId = null;
        }
        if (pane.cameraSaveTimerId !== null) {
            cancelTimeout(pane.cameraSaveTimerId);
            pane.cameraSaveTimerId = null;
        }
        dataLoader.cancelPaneSearchRefetch(pane);
    };

    const getPanePinnedCount = (pane) => Object.keys(pane.state.pinnedPositions).length;

    const syncPaneLiveRuntimeFields = (pane) => {
        pane.state.camera =
            pane.pendingRestoredCamera !== null
                ? pane.pendingRestoredCamera
                : normalizeCameraState(pane.canvasController.getCamera());
        pane.state.physicsPaused = pane.canvasController.isPaused();
        const livePins = pane.canvasController.capturePinnedPositions();
        for (const [nodeId, coord] of Object.entries(livePins)) {
            if (UNSAFE_OBJECT_KEYS.has(nodeId)) {
                continue;
            }
            if (
                Object.hasOwn(pane.state.pinnedPositions, nodeId) ||
                Object.keys(pane.state.pinnedPositions).length < MAX_PINNED_NODES_PER_WINDOW
            ) {
                pane.state.pinnedPositions[nodeId] = coord;
            }
        }
    };

    const scheduleCameraStateSave = (pane) => {
        pane.state.camera = normalizeCameraState(pane.canvasController.getCamera());
        if (pane.cameraSaveTimerId !== null) {
            cancelTimeout(pane.cameraSaveTimerId);
        }
        pane.cameraSaveTimerId = scheduleTimeout(() => {
            pane.cameraSaveTimerId = null;
            if (!disposed && openWindows.get(pane.windowId) === pane) {
                pane.state.camera = normalizeCameraState(pane.canvasController.getCamera());
                onStateChanged();
            }
        }, CAMERA_SAVE_DEBOUNCE_MS);
    };

    const handleNodePinnedChanged = (pane, nodeId, pinned, coord) => {
        if (UNSAFE_OBJECT_KEYS.has(nodeId)) {
            return;
        }
        if (pinned) {
            const resolvedCoord = coord ?? pane.canvasController.getNodePosition(nodeId);
            if (
                resolvedCoord &&
                Number.isFinite(resolvedCoord.x) &&
                Number.isFinite(resolvedCoord.y)
            ) {
                const alreadyPinned = Object.hasOwn(pane.state.pinnedPositions, nodeId);
                if (
                    alreadyPinned ||
                    Object.keys(pane.state.pinnedPositions).length < MAX_PINNED_NODES_PER_WINDOW
                ) {
                    pane.state.pinnedPositions[nodeId] = {
                        x: Math.round(resolvedCoord.x * 10) / 10,
                        y: Math.round(resolvedCoord.y * 10) / 10,
                    };
                }
            }
        } else if (Object.hasOwn(pane.state.pinnedPositions, nodeId)) {
            delete pane.state.pinnedPositions[nodeId];
        }
        syncPaneChrome(pane);
        syncInspectorDrawer(pane);
        onStateChanged();
    };

    const unpinAllNodesInPane = (pane) => {
        pane.canvasController.unpinAll();
        pane.state.pinnedPositions = normalizePinnedPositions(null);
        syncPaneChrome(pane);
        syncInspectorDrawer(pane);
        onStateChanged();
    };

    const openNodeDocument = (node, openOptions) => {
        if (!node || typeof node.id !== "string" || node.id.length === 0) {
            return;
        }
        shell.openEntity(node.id, null, { newWindow: Boolean(openOptions?.newWindow) });
    };

    const copyNodeInterlink = (node) => {
        if (!node || typeof node.id !== "string" || node.id.length === 0) {
            return;
        }
        void shell.copyText(`[[${node.id}]]`).then((copied) => {
            if (!disposed && copied) {
                shell.notify("Copied document interlink.", "info");
            }
        });
    };

    const recordPaneHistory = (pane) => {
        if (pane.applyingHistory) {
            return;
        }
        pane.history.push({
            centerEntityId: resolveEffectiveCenterId(pane),
            mode: pane.state.mode,
            selectedNodeId: pane.state.selectedNodeId,
        });
        syncHeaderActionsState(pane.headerActions, {
            canBack: pane.history.canBack(),
            canForward: pane.history.canForward(),
            hasNodes: pane.viewModel.nodes.length > 0,
        });
    };

    const navigatePaneHistory = (pane, delta) => {
        const entry = delta < 0 ? pane.history.goBack() : pane.history.goForward();
        if (!entry) {
            return;
        }
        const prevMode = pane.state.mode;
        const prevCenter = resolveEffectiveCenterId(pane);
        pane.applyingHistory = true;
        try {
            pane.state.mode = entry.mode;
            if (entry.mode === "local") {
                pane.state.followFocused = false;
                pane.state.pinnedCenterEntityId = entry.centerEntityId;
            }
            pane.state.selectedNodeId = entry.selectedNodeId;
            pane.pendingRestoredCamera = null;
            onStateChanged();
            const modeOrCenterChanged =
                prevMode !== entry.mode ||
                (entry.mode === "local" && prevCenter !== entry.centerEntityId);
            if (modeOrCenterChanged) {
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            } else {
                pane.canvasController.setSelectedNodeId(entry.selectedNodeId);
                if (entry.selectedNodeId !== null) {
                    pane.canvasController.centerOnNode(entry.selectedNodeId);
                }
                syncPaneChrome(pane);
                syncInspectorDrawer(pane);
            }
        } finally {
            pane.applyingHistory = false;
            syncHeaderActionsState(pane.headerActions, {
                canBack: pane.history.canBack(),
                canForward: pane.history.canForward(),
                hasNodes: pane.viewModel.nodes.length > 0,
            });
        }
    };

    const recomputePanePath = (pane) => {
        if (pane.pathStartNodeId === null || pane.pathTargetNodeId === null) {
            pane.activePath = null;
            return;
        }
        const visibleIds = new Set(pane.viewModel.nodeById.keys());
        pane.activePath = findShortestGraphPath({
            edges: pane.viewModel.edges,
            mode: pane.pathMode,
            sourceId: pane.pathStartNodeId,
            targetId: pane.pathTargetNodeId,
            visibleNodeIds: visibleIds,
        });
    };

    const setPathStart = (pane, nodeId) => {
        pane.pathStartNodeId = nodeId;
        if (pane.pathTargetNodeId === nodeId) {
            pane.pathTargetNodeId = null;
        }
        recomputePanePath(pane);
        pane.canvasController.setActivePath(pane.activePath);
        syncInspectorDrawer(pane);
    };

    const setPathTarget = (pane, nodeId) => {
        if (pane.pathStartNodeId === null || pane.pathStartNodeId === nodeId) {
            return;
        }
        pane.pathTargetNodeId = nodeId;
        recomputePanePath(pane);
        pane.canvasController.setActivePath(pane.activePath);
        syncInspectorDrawer(pane);
    };

    const clearPanePath = (pane) => {
        pane.pathStartNodeId = null;
        pane.pathTargetNodeId = null;
        pane.activePath = null;
        pane.canvasController.setActivePath(null);
        syncInspectorDrawer(pane);
    };

    const exportPaneAsPng = (pane) => {
        void exportGraphAsPng({
            canvasElement: pane.canvasController.getCanvasElement(),
            documentObject,
            edgeCount: pane.viewModel.edges.length,
            globalObject,
            log: context.log ?? null,
            nodeCount: pane.viewModel.nodes.length,
            onRegisterCleanup: (cleanup) => {
                pane.disposers.push(cleanup);
            },
            palette: activePalette,
            shell,
        });
    };

    const exportPaneAsSvg = (pane, includeBackground = true) => {
        const snapshot = pane.canvasController.getExportSnapshot();
        if (!snapshot.viewModel) {
            shell.notify("No graph content to export.", "info");
            return;
        }
        void exportGraphAsSvg({
            activePath: snapshot.activePath,
            camera: snapshot.camera,
            documentObject,
            edgeOpacityPct: snapshot.edgeOpacityPct,
            globalObject,
            includeBackground,
            layout: snapshot.layout,
            log: context.log ?? null,
            onRegisterCleanup: (cleanup) => {
                pane.disposers.push(cleanup);
            },
            palette: activePalette,
            shell,
            showArrows: snapshot.showArrows,
            showLabels: snapshot.showLabels,
            viewModel: snapshot.viewModel,
            viewport: snapshot.viewport,
        });
    };

    const focusEntityInPane = (pane, entityId, preferLocalCenter = false) => {
        if (typeof entityId !== "string" || entityId.length === 0) {
            return;
        }
        if (preferLocalCenter || pane.state.mode === "local") {
            pane.state.mode = "local";
            pane.state.followFocused = false;
            pane.state.pinnedCenterEntityId = entityId;
            pane.state.selectedNodeId = entityId;
            pane.pendingRestoredCamera = null;
            recordPaneHistory(pane);
            onStateChanged();
            void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            return;
        }
        pane.state.selectedNodeId = entityId;
        recordPaneHistory(pane);
        onStateChanged();
        if (pane.viewModel.nodeById.has(entityId)) {
            pane.canvasController.setSelectedNodeId(entityId);
            pane.canvasController.centerOnNode(entityId);
            syncInspectorDrawer(pane);
            return;
        }
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;
        void refreshPaneGraph(pane, { autoFit: false, preservePositions: true }).then(() => {
            if (
                disposed ||
                openWindows.get(pane.windowId) !== pane ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch) ||
                pane.state.selectedNodeId !== entityId
            ) {
                return;
            }
            if (pane.viewModel.nodeById.has(entityId)) {
                pane.canvasController.setSelectedNodeId(entityId);
                pane.canvasController.centerOnNode(entityId);
                syncInspectorDrawer(pane);
            }
        });
    };

    const focusLocalOnNode = (pane, node) => {
        focusEntityInPane(pane, node.id, true);
    };

    const openLocalInNewWindow = (node) => {
        shell.spawnWindow(APP_GRAPH_WINDOW_TYPE_ID, {
            launchParams: {
                centerEntityId: node.id,
                followFocused: false,
                mode: "local",
            },
        });
    };

    const showNodeContextMenu = (pane, node, clientX, clientY, triggerEvent = null) => {
        showGraphNodeContextMenu({
            clientX,
            clientY,
            node,
            onCopyInterlink: () => copyNodeInterlink(node),
            onFocusLocal: () => focusLocalOnNode(pane, node),
            onOpenLocalNewWindow: () => openLocalInNewWindow(node),
            onOpenNode: (openOptions) => openNodeDocument(node, openOptions),
            onSetPathStart: () => setPathStart(pane, node.id),
            onSetPathTarget: () => setPathTarget(pane, node.id),
            onTogglePin: () => {
                pane.canvasController.toggleNodePin(node.id);
            },
            pathStartNodeId: pane.pathStartNodeId,
            pinned: pane.canvasController.isNodePinned(node.id),
            shell,
            triggerEvent,
            windowId: pane.windowId,
        });
    };

    const showCanvasContextMenu = (pane, clientX, clientY, triggerEvent = null) => {
        showGraphCanvasContextMenu({
            clientX,
            clientY,
            hasNodes: pane.viewModel.nodes.length > 0,
            onExportPng: () => exportPaneAsPng(pane),
            onExportSvg: (includeBackground) => exportPaneAsSvg(pane, includeBackground),
            onFitView: () => pane.canvasController.fitView(),
            onToggleArrows: () => applyStatePatch(pane, { showArrows: !pane.state.showArrows }),
            onToggleLabels: () => applyStatePatch(pane, { showLabels: !pane.state.showLabels }),
            onToggleMode: () => {
                const nextMode = pane.state.mode === "local" ? "global" : "local";
                pane.state.mode = nextMode;
                pane.pendingRestoredCamera = null;
                if (
                    nextMode === "local" &&
                    !pane.state.followFocused &&
                    pane.state.pinnedCenterEntityId === null
                ) {
                    pane.state.pinnedCenterEntityId =
                        pane.state.selectedNodeId ?? activeEntity?.entityId ?? null;
                }
                recordPaneHistory(pane);
                onStateChanged();
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            },
            onTogglePause: () => {
                pane.canvasController.setPaused(!pane.canvasController.isPaused());
            },
            onUnpinAll: () => unpinAllNodesInPane(pane),
            paused: pane.canvasController.isPaused(),
            pinnedCount: getPanePinnedCount(pane),
            shell,
            state: pane.state,
            triggerEvent,
            windowId: pane.windowId,
        });
    };

    const syncAllFiltersDrawers = () => {
        for (const pane of openWindows.values()) {
            syncFiltersDrawer(pane);
        }
    };

    const syncPaneChrome = (pane) => {
        const centerEntityId = resolveEffectiveCenterId(pane);
        syncWindowHeaderState({
            activeEntity,
            centerEntityId,
            state: pane.state,
            viewModel: pane.viewModel,
            windowShell: pane.windowShell,
        });
        syncHeaderActionsState(pane.headerActions, {
            canBack: pane.history.canBack(),
            canForward: pane.history.canForward(),
            hasNodes: pane.viewModel.nodes.length > 0,
        });
        syncToolbarState({
            activeEntity,
            centerEntityId,
            documentObject,
            paused: pane.canvasController.isPaused(),
            pinnedCount: getPanePinnedCount(pane),
            state: pane.state,
            toolbar: pane.toolbar,
            viewModel: pane.viewModel,
        });
        syncDegradedBanner({
            bannerElement: pane.bannerElement,
            degradedMessage: pane.degradedMessage,
            documentObject,
            onRebuildIndex: () => {
                void shell.rebuildIndex().then(() => {
                    if (!disposed && openWindows.has(pane.windowId)) {
                        void refreshPaneGraph(pane, { autoFit: false, preservePositions: true });
                    }
                });
            },
            ui: context.ui ?? null,
        });
        syncEmptyOverlay({
            centerEntityId,
            documentObject,
            emptyOverlayElement: pane.emptyOverlayElement,
            hasVault: shell.getVaultSnapshot() !== null,
            loadErrorMessage: pane.loadErrorMessage,
            onResetFilters: () => {
                pane.state = resetGraphFilters(pane.state);
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: true, preservePositions: true });
            },
            onRetryOrSwitchGlobal: () => {
                if (pane.state.mode === "local") {
                    pane.state.mode = "global";
                    pane.loadErrorMessage = null;
                    onStateChanged();
                }
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            },
            onSwitchToGlobal: () => {
                pane.state.mode = "global";
                onStateChanged();
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            },
            state: pane.state,
            ui: context.ui ?? null,
            viewModel: pane.viewModel,
        });
    };

    const syncFiltersDrawer = (pane) => {
        if (pane.filtersDrawerContainer === null) {
            return;
        }
        renderFiltersAndGroupsDrawer({
            container: pane.filtersDrawerContainer,
            defaultPresetId,
            documentObject,
            onAddColorGroup: (draft) => {
                if (pane.state.colorGroups.length >= MAX_COLOR_GROUPS) {
                    shell.notify("Maximum color group limit reached.", "warn");
                    return;
                }
                const nextRule = createColorGroupRule(draft, pane.state.colorGroups.length);
                if (nextRule === null) {
                    shell.notify("Enter a valid value for the group rule.", "warn");
                    return;
                }
                applyStatePatch(pane, {
                    colorBy: "custom",
                    colorGroups: [...pane.state.colorGroups, nextRule],
                });
            },
            onApplyPreset: (presetId) => {
                const preset = savedPresets.find((item) => item.id === presetId);
                if (!preset) {
                    return;
                }
                pane.state = applyGroupPresetToState(pane.state, preset);
                onStateChanged();
                syncAfterStateMutation(pane);
                shell.notify(`Applied preset "${preset.name}".`, "info");
            },
            onCycleGroupColor: (groupId) => {
                pane.state = {
                    ...pane.state,
                    colorGroups: pane.state.colorGroups.map((rule) => {
                        if (rule.id !== groupId) {
                            return rule;
                        }
                        const currentIndex = GRAPH_COLOR_SLOTS.indexOf(rule.colorToken);
                        const nextSlot =
                            GRAPH_COLOR_SLOTS[(currentIndex + 1) % GRAPH_COLOR_SLOTS.length];
                        return { ...rule, colorToken: nextSlot };
                    }),
                };
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
            },
            onDeletePreset: (presetId) => {
                const target = savedPresets.find((item) => item.id === presetId);
                if (!target) {
                    return;
                }
                savedPresets = savedPresets.filter((item) => item.id !== presetId);
                if (defaultPresetId === presetId) {
                    defaultPresetId = null;
                }
                presetMutationSeq += 1;
                syncAllFiltersDrawers();
                void persistPresets();
                shell.notify(`Deleted preset "${target.name}".`, "info");
            },
            onEditColorGroup: (groupId, patch) => {
                const updated = updateColorGroupRule(pane.state.colorGroups, groupId, patch);
                if (updated === null) {
                    shell.notify("Enter a valid value for the group rule.", "warn");
                    return false;
                }
                applyStatePatch(pane, { colorGroups: updated });
                return true;
            },
            onLegendClick: (item) => {
                if (item.groupId !== null) {
                    toggleGroupVisibility(pane, item.groupId);
                    return;
                }
                if (item.filterKind === "directive" && item.filterValue !== null) {
                    const nextValue =
                        pane.state.directiveFilter?.toLowerCase() === item.filterValue.toLowerCase()
                            ? null
                            : item.filterValue;
                    applyStatePatch(pane, { directiveFilter: nextValue });
                } else if (item.filterKind === "tag" && item.filterValue !== null) {
                    const nextValue =
                        pane.state.tagFilter?.toLowerCase() === item.filterValue.toLowerCase()
                            ? null
                            : item.filterValue;
                    applyStatePatch(pane, { tagFilter: nextValue });
                } else if (item.filterKind === "folder" && item.filterValue !== null) {
                    const nextValue =
                        pane.state.folderFilter?.toLowerCase() === item.filterValue.toLowerCase()
                            ? null
                            : item.filterValue;
                    applyStatePatch(pane, { folderFilter: nextValue });
                }
            },
            onMoveColorGroup: (groupId, delta) => {
                pane.state = {
                    ...pane.state,
                    colorGroups: moveColorGroupRule(pane.state.colorGroups, groupId, delta),
                };
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
            },
            onPatchState: (patch) => applyStatePatch(pane, patch),
            onRemoveColorGroup: (groupId) => {
                pane.state = {
                    ...pane.state,
                    colorGroups: pane.state.colorGroups.filter((rule) => rule.id !== groupId),
                    soloGroupId:
                        pane.state.soloGroupId === groupId ? null : pane.state.soloGroupId,
                };
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
            },
            onResetFilters: () => {
                pane.state = resetGraphFilters(pane.state);
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
            },
            onSavePreset: (rawName) => {
                const candidate = createGroupPreset(
                    {
                        colorBy: pane.state.colorBy,
                        colorByField: pane.state.colorByField,
                        colorGroups: pane.state.colorGroups,
                        name: rawName,
                    },
                    savedPresets.length
                );
                if (candidate === null) {
                    shell.notify("Enter a valid preset name.", "warn");
                    return null;
                }
                const existingIndex = savedPresets.findIndex(
                    (item) => item.name.toLowerCase() === candidate.name.toLowerCase()
                );
                let savedId = candidate.id;
                if (existingIndex >= 0) {
                    savedId = savedPresets[existingIndex].id;
                    savedPresets = savedPresets.map((item, index) =>
                        index === existingIndex ? { ...candidate, id: savedId } : item
                    );
                } else {
                    if (savedPresets.length >= MAX_GROUP_PRESETS) {
                        shell.notify("Maximum group preset limit reached.", "warn");
                        return null;
                    }
                    savedPresets = [...savedPresets, candidate];
                }
                presetMutationSeq += 1;
                syncAllFiltersDrawers();
                void persistPresets();
                shell.notify(`Saved preset "${candidate.name}".`, "success");
                return savedId;
            },
            onSetDefaultPreset: (nextDefaultId) => {
                if (
                    nextDefaultId !== null &&
                    !savedPresets.some((item) => item.id === nextDefaultId)
                ) {
                    return;
                }
                defaultPresetId = nextDefaultId;
                presetMutationSeq += 1;
                syncAllFiltersDrawers();
                void persistPresets();
            },
            onStepSearchMatch: (delta) => {
                const matches = pane.viewModel.searchMatchedIds;
                if (matches.length === 0) {
                    return;
                }
                const nextCursor =
                    pane.searchMatchCursor < 0
                        ? delta > 0
                            ? 0
                            : matches.length - 1
                        : (pane.searchMatchCursor + delta + matches.length) % matches.length;
                pane.searchMatchCursor = nextCursor;
                const matchedNodeId = matches[nextCursor];
                pane.state.selectedNodeId = matchedNodeId;
                pane.canvasController.setSelectedNodeId(matchedNodeId);
                pane.canvasController.centerOnNode(matchedNodeId);
                recordPaneHistory(pane);
                syncFiltersDrawer(pane);
                syncInspectorDrawer(pane);
                onStateChanged();
            },
            onToggleGroupSolo: (groupId) => {
                pane.state = {
                    ...pane.state,
                    soloGroupId: pane.state.soloGroupId === groupId ? null : groupId,
                };
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
            },
            onToggleGroupVisibility: (groupId) => toggleGroupVisibility(pane, groupId),
            presets: savedPresets,
            searchMatchCursor: pane.searchMatchCursor,
            ui: context.ui ?? null,
            viewModel: pane.viewModel,
            windowState: pane.state,
        });
    };

    const syncPhysicsDrawer = (pane) => {
        if (pane.physicsDrawerContainer === null) {
            return;
        }
        renderPhysicsDrawer({
            container: pane.physicsDrawerContainer,
            documentObject,
            onCommitMaxNodes: (nextMaxNodes) => {
                const clamped = clampGraphInt(
                    nextMaxNodes,
                    MIN_MAX_NODES,
                    MAX_MAX_NODES,
                    pane.state.maxNodes
                );
                if (clamped === pane.state.maxNodes) {
                    return;
                }
                applyStatePatch(pane, { maxNodes: clamped });
            },
            onPatchPhysics: (patch) => {
                pane.state = { ...pane.state, ...patch };
                pane.canvasController.updatePhysics(
                    {
                        centerGravityPct: pane.state.centerGravityPct,
                        layoutMode: pane.state.layoutMode,
                        linkDistance: pane.state.linkDistance,
                        nodeScalePct: pane.state.nodeScalePct,
                        repulsionPct: pane.state.repulsionPct,
                    },
                    {
                        edgeOpacityPct: pane.state.edgeOpacityPct,
                        labelZoomPct: pane.state.labelZoomPct,
                    }
                );
                syncPhysicsDrawer(pane);
                onStateChanged();
            },
            onResetPhysics: () => {
                const defaults = getPreferences();
                pane.state = {
                    ...pane.state,
                    centerGravityPct: defaults.centerGravityPct,
                    edgeOpacityPct: defaults.edgeOpacityPct,
                    labelZoomPct: defaults.labelZoomPct,
                    layoutMode: defaults.defaultLayoutMode,
                    linkDistance: defaults.linkDistance,
                    nodeScalePct: defaults.nodeScalePct,
                    repulsionPct: defaults.repulsionPct,
                };
                pane.canvasController.updatePhysics(
                    {
                        centerGravityPct: pane.state.centerGravityPct,
                        layoutMode: pane.state.layoutMode,
                        linkDistance: pane.state.linkDistance,
                        nodeScalePct: pane.state.nodeScalePct,
                        repulsionPct: pane.state.repulsionPct,
                    },
                    {
                        edgeOpacityPct: pane.state.edgeOpacityPct,
                        labelZoomPct: pane.state.labelZoomPct,
                    }
                );
                syncPhysicsDrawer(pane);
                onStateChanged();
            },
            onScatterLayout: () => {
                pane.canvasController.scatterLayout();
            },
            windowState: pane.state,
        });
    };

    const syncInspectorDrawer = (pane) => {
        if (pane.inspectorDrawerContainer === null) {
            return;
        }
        renderInspectorDrawer({
            activePath: pane.activePath,
            container: pane.inspectorDrawerContainer,
            documentObject,
            isPinned: (nodeId) => pane.canvasController.isNodePinned(nodeId),
            onClearPath: () => clearPanePath(pane),
            onCopyInterlink: copyNodeInterlink,
            onCopyUnresolvedId: (targetEntityId) => {
                void shell.copyText(`[[${targetEntityId}]]`).then((copied) => {
                    if (!disposed && copied) {
                        shell.notify("Copied unresolved interlink ID.", "info");
                    }
                });
            },
            onFocusLocalNode: (node) => focusLocalOnNode(pane, node),
            onOpenNode: openNodeDocument,
            onSelectAndCenterNode: (nodeId) => {
                pane.state.selectedNodeId = nodeId;
                pane.canvasController.setSelectedNodeId(nodeId);
                pane.canvasController.centerOnNode(nodeId);
                recordPaneHistory(pane);
                syncInspectorDrawer(pane);
                onStateChanged();
            },
            onSetPathMode: (nextPathMode) => {
                if (pane.pathMode === nextPathMode) {
                    return;
                }
                pane.pathMode = nextPathMode;
                recomputePanePath(pane);
                pane.canvasController.setActivePath(pane.activePath);
                syncInspectorDrawer(pane);
            },
            onSetPathStart: (nodeId) => setPathStart(pane, nodeId),
            onSetPathTarget: (nodeId) => setPathTarget(pane, nodeId),
            onTogglePinNode: (nodeId) => {
                pane.canvasController.toggleNodePin(nodeId);
            },
            onUnpinAll: () => unpinAllNodesInPane(pane),
            pathMode: pane.pathMode,
            pathStartNodeId: pane.pathStartNodeId,
            pathTargetNodeId: pane.pathTargetNodeId,
            pinnedCount: getPanePinnedCount(pane),
            selectedNodeId: pane.state.selectedNodeId,
            ui: context.ui ?? null,
            viewModel: pane.viewModel,
            windowState: pane.state,
        });
    };

    const toggleGroupVisibility = (pane, groupId) => {
        pane.state = {
            ...pane.state,
            colorGroups: pane.state.colorGroups.map((rule) =>
                rule.id === groupId ? { ...rule, visible: !rule.visible } : rule
            ),
            soloGroupId: null,
        };
        onStateChanged();
        recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
    };

    const applyStatePatch = (pane, patch) => {
        if ("searchQuery" in patch || "searchMode" in patch) {
            pane.searchMatchCursor = -1;
        }
        pane.state = { ...pane.state, ...patch };
        onStateChanged();
        const isSearchOnlyPatch =
            "searchQuery" in patch && Object.keys(patch).length === 1;
        dataLoader.syncAfterStateMutation(pane, { debounceSelectFields: isSearchOnlyPatch });
    };

    const recomputeAndRenderPane = (pane, renderOptions) => {
        pane.viewModel = buildGraphViewModel(pane.rawGraph, pane.state);
        if (
            pane.state.selectedNodeId !== null &&
            !pane.viewModel.snapshotNodeById.has(pane.state.selectedNodeId)
        ) {
            pane.state.selectedNodeId = null;
        }
        if (pane.searchMatchCursor >= pane.viewModel.searchMatchedIds.length) {
            pane.searchMatchCursor = -1;
        }
        recomputePanePath(pane);

        const restoredCamera =
            pane.rawGraph !== null && pane.pendingRestoredCamera !== null
                ? pane.pendingRestoredCamera
                : null;
        if (restoredCamera !== null) {
            pane.pendingRestoredCamera = null;
        }

        pane.canvasController.update(pane.viewModel, {
            activePath: pane.activePath,
            autoFit: restoredCamera === null && Boolean(renderOptions?.autoFit),
            edgeOpacityPct: pane.state.edgeOpacityPct,
            labelZoomPct: pane.state.labelZoomPct,
            mode: pane.state.mode,
            physicsConfig: {
                centerGravityPct: pane.state.centerGravityPct,
                layoutMode: pane.state.layoutMode,
                linkDistance: pane.state.linkDistance,
                nodeScalePct: pane.state.nodeScalePct,
                repulsionPct: pane.state.repulsionPct,
            },
            pinnedPositions: pane.state.pinnedPositions,
            preservePositions: renderOptions?.preservePositions !== false,
            restoredCamera,
            searchHighlightActive:
                pane.state.searchMode === "highlight" && pane.viewModel.searchActive,
            searchMatchSet: pane.viewModel.searchMatchSet,
            selectedNodeId: pane.state.selectedNodeId,
            showArrows: pane.state.showArrows,
            showLabels: pane.state.showLabels,
        });

        syncPaneChrome(pane);
        syncFiltersDrawer(pane);
        syncPhysicsDrawer(pane);
        syncInspectorDrawer(pane);
    };

    const dataLoader = createGraphDataLoader({
        cancelTimeout,
        getActiveEntity: () => activeEntity,
        getPreferences,
        isDisposed: () => disposed,
        log: context.log,
        onRecomputeAndRender: recomputeAndRenderPane,
        onRecordInitialHistory: recordPaneHistory,
        openWindows,
        scheduleTimeout,
        shell,
        transport,
    });
    const {
        clearRefreshTimer,
        refreshAllOpenWindows,
        refreshPaneGraph,
        resolveEffectiveCenterId,
        scheduleRefreshAll,
        syncAfterStateMutation,
    } = dataLoader;

    const bindToolbarEvents = (pane) => {
        const { disposers: paneDisposers, headerActions, toolbar } = pane;
        registerDomListener(paneDisposers, toolbar.globalButtonElement, "click", () => {
            if (pane.state.mode === "global") {
                return;
            }
            pane.state.mode = "global";
            pane.pendingRestoredCamera = null;
            recordPaneHistory(pane);
            onStateChanged();
            void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
        });
        registerDomListener(paneDisposers, toolbar.localButtonElement, "click", () => {
            if (pane.state.mode === "local") {
                return;
            }
            pane.state.mode = "local";
            pane.pendingRestoredCamera = null;
            if (!pane.state.followFocused && pane.state.pinnedCenterEntityId === null) {
                pane.state.pinnedCenterEntityId =
                    pane.state.selectedNodeId ?? activeEntity?.entityId ?? null;
            }
            recordPaneHistory(pane);
            onStateChanged();
            void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
        });
        registerDomListener(paneDisposers, toolbar.hopsSelectElement, "change", () => {
            const nextHops = clampLocalHops(toolbar.hopsSelectElement.value, pane.state.localHops);
            if (nextHops === pane.state.localHops) {
                return;
            }
            pane.state.localHops = nextHops;
            onStateChanged();
            if (pane.state.mode === "local") {
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: true });
            }
        });
        registerDomListener(paneDisposers, toolbar.directionSelectElement, "change", () => {
            const nextDirection = normalizeLocalDirection(
                toolbar.directionSelectElement.value,
                pane.state.localDirection
            );
            if (nextDirection === pane.state.localDirection) {
                return;
            }
            pane.state.localDirection = nextDirection;
            onStateChanged();
            if (pane.state.mode === "local") {
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            }
        });
        registerDomListener(paneDisposers, toolbar.followButtonElement, "click", () => {
            pane.state.followFocused = !pane.state.followFocused;
            pane.pendingRestoredCamera = null;
            if (pane.state.followFocused) {
                pane.state.pinnedCenterEntityId = null;
            } else {
                pane.state.pinnedCenterEntityId =
                    pane.activeCenterEntityId ??
                    activeEntity?.entityId ??
                    pane.state.selectedNodeId;
            }
            recordPaneHistory(pane);
            onStateChanged();
            void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
        });
        registerDomListener(paneDisposers, toolbar.fitButtonElement, "click", () => {
            pane.canvasController.fitView();
        });
        registerDomListener(paneDisposers, toolbar.zoomInButtonElement, "click", () => {
            pane.canvasController.zoomIn();
        });
        registerDomListener(paneDisposers, toolbar.zoomOutButtonElement, "click", () => {
            pane.canvasController.zoomOut();
        });
        registerDomListener(paneDisposers, toolbar.pauseButtonElement, "click", () => {
            pane.canvasController.setPaused(!pane.canvasController.isPaused());
        });
        registerDomListener(paneDisposers, toolbar.unpinAllButtonElement, "click", () => {
            unpinAllNodesInPane(pane);
        });
        if (headerActions) {
            registerDomListener(paneDisposers, headerActions.backButtonElement, "click", () => {
                navigatePaneHistory(pane, -1);
            });
            registerDomListener(paneDisposers, headerActions.forwardButtonElement, "click", () => {
                navigatePaneHistory(pane, 1);
            });
            registerDomListener(paneDisposers, headerActions.refreshButtonElement, "click", () => {
                void refreshPaneGraph(pane, { autoFit: false, preservePositions: true });
            });
            registerDomListener(paneDisposers, headerActions.exportButtonElement, "click", () => {
                showGraphExportMenu({
                    anchorElement: headerActions.exportButtonElement,
                    onExportPng: () => exportPaneAsPng(pane),
                    onExportSvg: (includeBackground) => exportPaneAsSvg(pane, includeBackground),
                    shell,
                });
            });
        }
    };

    const mount = (windowContext) => {
        const { container, launchParams, restoredState, signal, windowId, windowShell } =
            windowContext;
        /** @type {Array<() => void>} */
        const paneDisposers = [];

        const savedForWindow = savedWindowStates.get(windowId);
        let initialState;
        if (restoredState !== undefined && restoredState !== null) {
            initialState = normalizeWindowState(restoredState, getPreferences());
        } else if (savedForWindow !== undefined) {
            initialState = normalizeWindowState(savedForWindow, getPreferences());
        } else {
            initialState = createDefaultWindowState(getPreferences(), launchParams);
            if (defaultPresetId !== null) {
                const defaultPreset = savedPresets.find((item) => item.id === defaultPresetId);
                if (defaultPreset) {
                    initialState = applyGroupPresetToState(initialState, defaultPreset);
                }
            }
        }

        const rootElement = documentObject.createElement("div");
        rootElement.className = "app-graph-root";

        const toolbar = buildToolbarElements(documentObject, shell);
        const headerActions =
            typeof windowShell.setHeaderActions === "function"
                ? buildHeaderActionElements(documentObject, shell)
                : null;
        const bannerElement = documentObject.createElement("div");
        bannerElement.className = "app-graph-banner";
        bannerElement.hidden = true;

        const stageElement = documentObject.createElement("div");
        stageElement.className = "app-graph-stage";
        stageElement.tabIndex = 0;

        const emptyOverlayElement = documentObject.createElement("div");
        emptyOverlayElement.className = "app-graph-empty-overlay";
        emptyOverlayElement.hidden = true;
        stageElement.appendChild(emptyOverlayElement);

        rootElement.append(toolbar.toolbarElement, bannerElement, stageElement);
        container.replaceChildren(rootElement);

        /** @type {GraphWindowRuntime} */
        let pane;
        const canvasController = createGraphCanvasController({
            container: stageElement,
            documentObject,
            getPalette: () => activePalette,
            globalObject,
            log: context.log ?? null,
            onCameraChanged: () => {
                if (pane) {
                    scheduleCameraStateSave(pane);
                }
            },
            onCanvasContextMenu: (clientX, clientY, triggerEvent) => {
                if (pane) {
                    showCanvasContextMenu(pane, clientX, clientY, triggerEvent);
                }
            },
            onFocusSearch: () => {
                if (!pane) {
                    return;
                }
                if (typeof windowShell.openDrawer === "function") {
                    windowShell.openDrawer("left", "filters");
                }
                focusFiltersSearchInput(pane.filtersDrawerContainer);
            },
            onNavigateHistory: (delta) => {
                if (pane) {
                    navigatePaneHistory(pane, delta);
                }
            },
            onNodeContextMenu: (node, clientX, clientY, triggerEvent) =>
                showNodeContextMenu(pane, node, clientX, clientY, triggerEvent),
            onNodePinnedChanged: (nodeId, pinned, coord) => {
                if (pane) {
                    handleNodePinnedChanged(pane, nodeId, pinned, coord);
                }
            },
            onOpenNode: openNodeDocument,
            onPhysicsStateChanged: (paused) => {
                if (pane) {
                    pane.state.physicsPaused = paused;
                    syncPaneChrome(pane);
                    onStateChanged();
                }
            },
            onSelectNode: (nodeId) => {
                if (!pane) {
                    return;
                }
                pane.state.selectedNodeId = nodeId;
                if (nodeId !== null) {
                    recordPaneHistory(pane);
                }
                syncInspectorDrawer(pane);
                onStateChanged();
            },
            onStepLocalHops: (delta) => {
                if (!pane || pane.state.mode !== "local") {
                    return;
                }
                const nextHops = clampLocalHops(pane.state.localHops + delta, pane.state.localHops);
                if (nextHops === pane.state.localHops) {
                    return;
                }
                pane.state.localHops = nextHops;
                onStateChanged();
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: true });
            },
            onToggleLabels: () => {
                if (pane) {
                    applyStatePatch(pane, { showLabels: !pane.state.showLabels });
                }
            },
        });

        let paneDisposed = false;
        const disposePane = () => {
            if (paneDisposed) {
                return;
            }
            paneDisposed = true;
            clearPaneTimers(pane);
            if (openWindows.get(windowId) === pane) {
                openWindows.delete(windowId);
            }
            pane.loadGeneration += 1;
            pane.canvasController.dispose();
            if (typeof windowShell.setHeaderActions === "function") {
                windowShell.setHeaderActions([]);
            }
            for (const runDisposer of paneDisposers) {
                runDisposer();
            }
            paneDisposers.length = 0;
            pane.filtersDrawerContainer = null;
            pane.physicsDrawerContainer = null;
            pane.inspectorDrawerContainer = null;
        };

        pane = {
            activeCenterEntityId: null,
            activePath: null,
            applyingHistory: false,
            bannerElement,
            cameraSaveTimerId: null,
            canvasController,
            container,
            degradedMessage: null,
            dirtyWhileHidden: false,
            dirtyWhileHiddenAutoFit: false,
            dirtyWhileHiddenPreservePositions: true,
            disposePane,
            disposers: paneDisposers,
            emptyOverlayElement,
            filtersDrawerContainer: null,
            headerActions,
            hiddenTileTrimTimerId: null,
            history: createGraphHistoryStack(),
            inspectorDrawerContainer: null,
            isTileHidden: false,
            lastRequestedDirection: null,
            lastRequestedIncludeOrphans: null,
            lastRequestedMaxNodes: null,
            lastRequestedSelectFieldsKey: "tags",
            loadErrorMessage: null,
            loadGeneration: 0,
            pathMode: "undirected",
            pathStartNodeId: null,
            pathTargetNodeId: null,
            pendingRestoredCamera: initialState.camera,
            physicsDrawerContainer: null,
            rawGraph: null,
            rootElement,
            searchMatchCursor: -1,
            searchRefetchTimerId: null,
            stageElement,
            state: initialState,
            toolbar,
            viewModel: buildGraphViewModel(null, initialState),
            windowId,
            windowShell,
        };

        if (initialState.physicsPaused) {
            canvasController.setPaused(true, { silent: true });
        }

        const existingPane = openWindows.get(windowId);
        if (existingPane !== undefined) {
            existingPane.disposePane();
        }
        openWindows.set(windowId, pane);
        bindToolbarEvents(pane);
        if (headerActions && typeof windowShell.setHeaderActions === "function") {
            windowShell.setHeaderActions(headerActions.elements);
        }

        paneDisposers.push(
            registerGraphShellTargets({
                getMode: () => pane.state.mode,
                getSelectedNode: () =>
                    pane.state.selectedNodeId !== null
                        ? pane.viewModel.nodeById.get(pane.state.selectedNodeId) ??
                          pane.viewModel.snapshotNodeById.get(pane.state.selectedNodeId) ??
                          null
                        : null,
                getViewModel: () => pane.viewModel,
                onDropEntityId: (entityId) =>
                    focusEntityInPane(pane, entityId, pane.state.mode === "local"),
                onPasteEntityId: (entityId) =>
                    focusEntityInPane(pane, entityId, pane.state.mode === "local"),
                shell,
                stageElement,
                windowShell,
            })
        );

        if (typeof windowShell.onCaptureCloseState === "function") {
            paneDisposers.push(
                windowShell.onCaptureCloseState(() => {
                    syncPaneLiveRuntimeFields(pane);
                    return serializeWindowState(pane.state);
                })
            );
        }

        if (typeof windowShell.registerDrawerView === "function") {
            paneDisposers.push(
                windowShell.registerDrawerView("left", {
                    default: true,
                    icon: "tag",
                    id: "filters",
                    mount: (drawerContainer) => {
                        pane.filtersDrawerContainer = drawerContainer;
                        syncFiltersDrawer(pane);
                        return () => {
                            if (pane.filtersDrawerContainer === drawerContainer) {
                                pane.filtersDrawerContainer = null;
                            }
                        };
                    },
                    onActivate: () => syncFiltersDrawer(pane),
                    order: 10,
                    title: "Filters and groups",
                }),
                windowShell.registerDrawerView("left", {
                    default: false,
                    icon: "settings",
                    id: "physics",
                    mount: (drawerContainer) => {
                        pane.physicsDrawerContainer = drawerContainer;
                        syncPhysicsDrawer(pane);
                        return () => {
                            if (pane.physicsDrawerContainer === drawerContainer) {
                                pane.physicsDrawerContainer = null;
                            }
                        };
                    },
                    onActivate: () => syncPhysicsDrawer(pane),
                    order: 20,
                    title: "Physics and layout",
                }),
                windowShell.registerDrawerView("right", {
                    default: true,
                    icon: "info",
                    id: "inspector",
                    mount: (drawerContainer) => {
                        pane.inspectorDrawerContainer = drawerContainer;
                        syncInspectorDrawer(pane);
                        return () => {
                            if (pane.inspectorDrawerContainer === drawerContainer) {
                                pane.inspectorDrawerContainer = null;
                            }
                        };
                    },
                    onActivate: () => syncInspectorDrawer(pane),
                    order: 10,
                    title: "Inspector",
                })
            );
        }

        if (typeof context.ui?.dom?.observeTileVisibility === "function") {
            const visibilityHandle = context.ui.dom.observeTileVisibility(container, {
                onTrim: () => {
                    if (!disposed && pane.isTileHidden && openWindows.get(pane.windowId) === pane) {
                        pane.canvasController.trimMemory({ releaseBackingStore: true });
                    }
                },
                onVisibilityChange: (visible) => {
                    pane.isTileHidden = !visible;
                    pane.canvasController.setVisible(visible);
                    if (visible) {
                        dataLoader.flushDirtyHiddenPane(pane);
                    }
                },
                signal: signal ?? null,
                trimDelayMs: HIDDEN_TILE_TRIM_DELAY_MS,
            });
            paneDisposers.push(() => visibilityHandle.dispose());
        } else {
            registerDomListener(paneDisposers, container, "stratomicon:tile-visibility", (event) => {
                const visible = /** @type {CustomEvent<{ visible?: boolean }>} */ (event)?.detail
                    ?.visible;
                if (typeof visible !== "boolean") {
                    return;
                }
                pane.isTileHidden = !visible;
                if (pane.hiddenTileTrimTimerId !== null) {
                    cancelTimeout(pane.hiddenTileTrimTimerId);
                    pane.hiddenTileTrimTimerId = null;
                }
                pane.canvasController.setVisible(visible);
                if (!visible) {
                    pane.hiddenTileTrimTimerId = scheduleTimeout(() => {
                        pane.hiddenTileTrimTimerId = null;
                        if (
                            !disposed &&
                            pane.isTileHidden &&
                            openWindows.get(pane.windowId) === pane
                        ) {
                            pane.canvasController.trimMemory({ releaseBackingStore: true });
                        }
                    }, HIDDEN_TILE_TRIM_DELAY_MS);
                } else {
                    dataLoader.flushDirtyHiddenPane(pane);
                }
            });
        }

        if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", disposePane, { once: true });
            paneDisposers.push(() => signal.removeEventListener("abort", disposePane));
        }

        syncPaneChrome(pane);
        void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });

        return disposePane;
    };

    return {
        applyPreferences(_nextPreferences) {
            // Device-local defaults apply to newly spawned windows without clobbering active panes.
        },
        applySavedState(saved) {
            savedWindowStates.clear();
            if (
                !saved ||
                typeof saved !== "object" ||
                saved.version !== GRAPH_STATE_SCHEMA_VERSION ||
                !saved.data ||
                typeof saved.data !== "object" ||
                Array.isArray(saved.data)
            ) {
                return false;
            }
            const payload = /** @type {Record<string, unknown>} */ (saved.data);

            const windowsRecord =
                payload.windows &&
                typeof payload.windows === "object" &&
                !Array.isArray(payload.windows)
                    ? /** @type {Record<string, unknown>} */ (payload.windows)
                    : null;
            if (windowsRecord) {
                for (const [windowId, stateBlob] of Object.entries(windowsRecord)) {
                    if (
                        !UNSAFE_OBJECT_KEYS.has(windowId) &&
                        stateBlob &&
                        typeof stateBlob === "object" &&
                        !Array.isArray(stateBlob)
                    ) {
                        savedWindowStates.set(
                            windowId,
                            /** @type {Record<string, unknown>} */ (stateBlob)
                        );
                    }
                }
            }
            for (const [windowId, pane] of openWindows.entries()) {
                const restored = savedWindowStates.get(windowId);
                if (restored) {
                    pane.state = normalizeWindowState(restored, getPreferences());
                    pane.pendingRestoredCamera = pane.state.camera;
                    pane.canvasController.setPaused(pane.state.physicsPaused, { silent: true });
                    void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
                } else {
                    syncFiltersDrawer(pane);
                }
            }
            return true;
        },
        captureState() {
            /** @type {Record<string, unknown>} */
            const windows = {};
            for (const [windowId, pane] of openWindows.entries()) {
                syncPaneLiveRuntimeFields(pane);
                windows[windowId] = serializeWindowState(pane.state);
            }
            return {
                windows,
            };
        },
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            vaultGeneration += 1;
            presetMutationSeq += 1;
            clearRefreshTimer();
            for (const pane of [...openWindows.values()]) {
                pane.disposePane();
            }
            openWindows.clear();
            savedWindowStates.clear();
            savedPresets = [];
            defaultPresetId = null;
        },
        handleActiveEntityChanged(entityInfo) {
            activeEntity =
                entityInfo && typeof entityInfo === "object" && typeof entityInfo.entityId === "string"
                    ? entityInfo
                    : null;
            const nextEntityId = activeEntity?.entityId ?? null;
            for (const pane of openWindows.values()) {
                if (pane.state.mode !== "local" || !pane.state.followFocused) {
                    continue;
                }
                if (pane.activeCenterEntityId === nextEntityId) {
                    continue;
                }
                pane.state.selectedNodeId = nextEntityId;
                pane.pendingRestoredCamera = null;
                if (pane.isTileHidden) {
                    dataLoader.markPaneDirtyWhileHidden(pane, {
                        autoFit: true,
                        preservePositions: false,
                    });
                    continue;
                }
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            }
        },
        handleThemeChanged() {
            activePalette = readGraphThemePalette(documentObject, globalObject, context.ui?.theme);
            for (const pane of openWindows.values()) {
                pane.canvasController.redraw();
            }
        },
        handleVaultClosed() {
            vaultGeneration += 1;
            presetMutationSeq += 1;
            clearRefreshTimer();
            activeEntity = null;
            savedWindowStates.clear();
            savedPresets = [];
            defaultPresetId = null;
            for (const pane of openWindows.values()) {
                if (pane.cameraSaveTimerId !== null) {
                    cancelTimeout(pane.cameraSaveTimerId);
                    pane.cameraSaveTimerId = null;
                }
                if (pane.searchRefetchTimerId !== null) {
                    cancelTimeout(pane.searchRefetchTimerId);
                    pane.searchRefetchTimerId = null;
                }
                pane.loadGeneration += 1;
                pane.rawGraph = null;
                pane.degradedMessage = null;
                pane.loadErrorMessage = null;
                dataLoader.clearHiddenDirtyState(pane);
                pane.activeCenterEntityId = null;
                pane.activePath = null;
                pane.pathStartNodeId = null;
                pane.pathTargetNodeId = null;
                pane.canvasController.setActivePath(null);
                pane.history.clear();
                pane.searchMatchCursor = -1;
                pane.pendingRestoredCamera = null;
                pane.state.selectedNodeId = null;
                pane.state.pinnedPositions = normalizePinnedPositions(null);
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: false });
            }
        },
        handleVaultOpened() {
            vaultGeneration += 1;
            presetMutationSeq += 1;
            savedPresets = [];
            defaultPresetId = null;
            activeEntity =
                typeof shell.getActiveEntity === "function" ? shell.getActiveEntity() : null;
            void refreshPresets();
            refreshAllOpenWindows({ autoFit: true, preservePositions: false });
        },
        mount,
        refreshPresets,
        resetState() {
            savedWindowStates.clear();
            const defaults = getPreferences();
            for (const pane of openWindows.values()) {
                if (pane.cameraSaveTimerId !== null) {
                    cancelTimeout(pane.cameraSaveTimerId);
                    pane.cameraSaveTimerId = null;
                }
                if (pane.searchRefetchTimerId !== null) {
                    cancelTimeout(pane.searchRefetchTimerId);
                    pane.searchRefetchTimerId = null;
                }
                pane.activePath = null;
                pane.pathStartNodeId = null;
                pane.pathTargetNodeId = null;
                pane.canvasController.setActivePath(null);
                dataLoader.clearHiddenDirtyState(pane);
                pane.history.clear();
                pane.searchMatchCursor = -1;
                pane.state = createDefaultWindowState(defaults);
                pane.pendingRestoredCamera = null;
                pane.canvasController.setPaused(false, { silent: true });
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            }
        },
        scheduleRefreshAll,
        trimMemory() {
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                pane.canvasController.trimMemory(
                    pane.isTileHidden ? { releaseBackingStore: true } : null
                );
            }
        },
    };
}

function extractSafeGraphErrorCode(error) {
    if (error && typeof error === "object") {
        const candidate = /** @type {{ code?: unknown, name?: unknown }} */ (error);
        if (typeof candidate.code === "string" && candidate.code.trim().length > 0) {
            return candidate.code.trim().slice(0, 64);
        }
        if (typeof candidate.name === "string" && candidate.name.trim().length > 0) {
            return candidate.name.trim().slice(0, 64);
        }
    }
    return "unknown";
}

function registerDomListener(disposers, target, eventType, listener) {
    target.addEventListener(eventType, listener);
    disposers.push(() => target.removeEventListener(eventType, listener));
}
