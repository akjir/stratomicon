// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Multi-window `app-graph:graph` Tile Window controller coordinating global vault graphs,
 * local N-hop neighborhood graphs synced to the focused document (`shell:active-entity-changed`),
 * Left/Right `WindowShell` drawers, interactive Canvas 2D rendering, context menus,
 * Undo Close / workspace state persistence, and debounced reactive `CoreEvent` updates.
 */

import { createGraphCanvasController } from "./graph_canvas.js";
import { renderFiltersAndGroupsDrawer, renderInspectorDrawer } from "./graph_drawers.js";
import {
    APP_GRAPH_WINDOW_TYPE_ID,
    MAX_COLOR_GROUPS,
    MAX_LOCAL_HOPS,
    MIN_LOCAL_HOPS,
    buildGraphViewModel,
    clampLocalHops,
    createColorGroupRule,
    createDefaultWindowState,
    hasActiveGraphFilters,
    normalizeWindowState,
    resetGraphFilters,
    serializeWindowState,
} from "./graph_model.js";
import { GRAPH_COLOR_SLOTS, readGraphThemePalette } from "./graph_theme.js";

/** @typedef {import("./graph_model.js").GraphPreferences} GraphPreferences */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_model.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphThemePalette} GraphThemePalette */

const EVENT_REFRESH_DEBOUNCE_MS = 140;
const GRAPH_SELECT_FIELDS = Object.freeze(["tags"]);

/**
 * @typedef {{
 *   activeCenterEntityId: string | null,
 *   bannerElement: HTMLDivElement,
 *   canvasController: ReturnType<typeof createGraphCanvasController>,
 *   centerPillElement: HTMLSpanElement,
 *   container: HTMLElement,
 *   degradedMessage: string | null,
 *   disposePane: () => void,
 *   disposers: Array<() => void>,
 *   emptyOverlayElement: HTMLDivElement,
 *   filtersDrawerContainer: HTMLElement | null,
 *   followButtonElement: HTMLButtonElement,
 *   globalButtonElement: HTMLButtonElement,
 *   hopsSelectElement: HTMLSelectElement,
 *   inspectorDrawerContainer: HTMLElement | null,
 *   loadErrorMessage: string | null,
 *   loadGeneration: number,
 *   localButtonElement: HTMLButtonElement,
 *   localControlsElement: HTMLDivElement,
 *   pauseButtonElement: HTMLButtonElement,
 *   rawGraph: LinkGraph | null,
 *   rootElement: HTMLDivElement,
 *   stageElement: HTMLDivElement,
 *   state: GraphWindowState,
 *   statusElement: HTMLDivElement,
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
    /** @type {Readonly<ShellActiveEntityInfo> | null} */
    let activeEntity =
        typeof shell.getActiveEntity === "function" ? shell.getActiveEntity() : null;
    /** @type {Readonly<GraphThemePalette>} */
    let activePalette = readGraphThemePalette(documentObject, globalObject, context.ui?.theme);
    let disposed = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let refreshTimerId = null;

    const clearRefreshTimer = () => {
        if (refreshTimerId !== null) {
            clearTimeout(refreshTimerId);
            refreshTimerId = null;
        }
    };

    const resolveEffectiveCenterId = (pane) => {
        if (pane.state.mode !== "local") {
            return null;
        }
        if (pane.state.followFocused) {
            return activeEntity?.entityId ?? null;
        }
        return pane.state.pinnedCenterEntityId ?? activeEntity?.entityId ?? null;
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
        const snippet = `[[${node.id}]]`;
        void shell.copyText(snippet).then((copied) => {
            if (!disposed && copied) {
                shell.notify("Copied document interlink.", "info");
            }
        });
    };

    const focusLocalOnNode = (pane, node) => {
        pane.state.mode = "local";
        pane.state.followFocused = false;
        pane.state.pinnedCenterEntityId = node.id;
        pane.state.selectedNodeId = node.id;
        onStateChanged();
        void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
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
        const pinned = pane.canvasController.isNodePinned(node.id);
        const togglePin = () => {
            pane.canvasController.toggleNodePin(node.id);
            syncInspectorDrawer(pane);
        };
        /** @type {Array<ContextMenuItem>} */
        const items = [
            {
                actionId: "app-graph:node-open",
                icon: "file-text",
                label: "Open document",
                onSelect: () => openNodeDocument(node, { newWindow: false }),
                shortLabel: "Open",
            },
            {
                actionId: "app-graph:node-open-new-window",
                icon: "external-link",
                label: "Open in new window",
                onSelect: () => openNodeDocument(node, { newWindow: true }),
                shortLabel: "New window",
            },
            { type: "separator" },
            {
                actionId: "app-graph:node-focus-local",
                icon: "graph",
                label: "Focus local graph here",
                onSelect: () => focusLocalOnNode(pane, node),
                shortLabel: "Focus local",
            },
            {
                actionId: "app-graph:node-open-local-new-window",
                icon: "graph",
                label: "Open local graph in new window",
                onSelect: () => openLocalInNewWindow(node),
                shortLabel: "Local graph",
            },
            { type: "separator" },
            {
                actionId: "app-graph:node-toggle-pin",
                icon: "bookmark",
                label: pinned ? "Unpin position" : "Pin position",
                onSelect: togglePin,
                shortLabel: pinned ? "Unpin" : "Pin",
            },
            {
                actionId: "app-graph:node-copy-interlink",
                icon: "link",
                label: "Copy interlink",
                onSelect: () => copyNodeInterlink(node),
                shortLabel: "Copy link",
            },
        ];
        if (typeof shell.openContextMenu === "function") {
            shell.openContextMenu({
                clientX,
                clientY,
                context: [
                    {
                        data: {
                            entityId: node.id,
                            pinned,
                            relativePath: node.relativePath ?? null,
                            windowId: pane.windowId ?? null,
                        },
                        kind: "graph-node",
                        ownerData: {
                            focusLocalOnNode: () => focusLocalOnNode(pane, node),
                            togglePin,
                        },
                    },
                    {
                        data: {
                            directive: node.directive ?? null,
                            entityId: node.id,
                            relativePath: node.relativePath ?? null,
                            windowId: pane.windowId ?? null,
                        },
                        kind: "nom-entity",
                    },
                ],
                items,
                trigger: triggerEvent,
            });
            return;
        }
        shell.showContextMenu(clientX, clientY, items);
    };

    const syncWindowHeader = (pane) => {
        const windowShell = pane.windowShell;
        if (pane.state.mode === "local") {
            const centerId = resolveEffectiveCenterId(pane);
            const centerNode =
                centerId !== null ? pane.viewModel.snapshotNodeById.get(centerId) ?? null : null;
            const centerTitle =
                centerNode?.displayLabel ??
                (centerId !== null && activeEntity?.entityId === centerId
                    ? activeEntity.title ?? centerId
                    : centerId);
            const hopSuffix =
                pane.state.localHops === 1 ? "1 hop" : `${pane.state.localHops} hops`;
            windowShell.setTitle("Local graph");
            windowShell.setSubtitle(
                centerTitle ? `${centerTitle} · ${hopSuffix}` : "No active document"
            );
            if (pane.viewModel.facets.truncated) {
                windowShell.setHeaderBadge("Truncated", "warn");
            } else {
                windowShell.setHeaderBadge(
                    pane.state.followFocused ? "Following" : "Pinned",
                    "info"
                );
            }
            return;
        }

        windowShell.setTitle("Graph");
        windowShell.setSubtitle("Global");
        if (pane.viewModel.facets.truncated) {
            windowShell.setHeaderBadge("Truncated", "warn");
        } else {
            windowShell.setHeaderBadge(null);
        }
    };

    const syncToolbar = (pane) => {
        const isLocal = pane.state.mode === "local";
        pane.globalButtonElement.classList.toggle("is-active", !isLocal);
        pane.globalButtonElement.setAttribute("aria-pressed", String(!isLocal));
        pane.localButtonElement.classList.toggle("is-active", isLocal);
        pane.localButtonElement.setAttribute("aria-pressed", String(isLocal));

        pane.localControlsElement.hidden = !isLocal;
        pane.hopsSelectElement.value = String(pane.state.localHops);
        pane.followButtonElement.textContent = pane.state.followFocused
            ? "Following focused"
            : "Pinned center";
        pane.followButtonElement.setAttribute("aria-pressed", String(pane.state.followFocused));

        const centerId = resolveEffectiveCenterId(pane);
        const centerNode =
            centerId !== null ? pane.viewModel.snapshotNodeById.get(centerId) ?? null : null;
        if (centerNode) {
            pane.centerPillElement.hidden = false;
            pane.centerPillElement.textContent = centerNode.displayLabel;
            pane.centerPillElement.title = centerNode.relativePath;
        } else if (centerId !== null && activeEntity?.entityId === centerId) {
            pane.centerPillElement.hidden = false;
            pane.centerPillElement.textContent = activeEntity.title ?? centerId;
            pane.centerPillElement.title = activeEntity.relativePath ?? centerId;
        } else {
            pane.centerPillElement.hidden = true;
            pane.centerPillElement.textContent = "";
        }

        const paused = pane.canvasController.isPaused();
        pane.pauseButtonElement.textContent = paused ? "Resume" : "Pause";
        pane.pauseButtonElement.setAttribute("aria-pressed", String(paused));

        const visibleNodes = pane.viewModel.nodes.length;
        const totalNodes = pane.viewModel.facets.totalNodeCount;
        const visibleEdges = pane.viewModel.edges.length;
        const summarySpan = documentObject.createElement("span");
        summarySpan.textContent =
            visibleNodes === totalNodes
                ? `${visibleNodes} nodes · ${visibleEdges} edges`
                : `${visibleNodes}/${totalNodes} nodes · ${visibleEdges} edges`;

        /** @type {Array<HTMLElement>} */
        const statusChildren = [summarySpan];
        if (pane.viewModel.facets.truncated) {
            const truncatedBadge = documentObject.createElement("span");
            truncatedBadge.className = "app-graph-badge is-warn";
            truncatedBadge.textContent = "Truncated";
            statusChildren.push(truncatedBadge);
        }
        pane.statusElement.replaceChildren(...statusChildren);
    };

    const syncBanner = (pane) => {
        if (pane.degradedMessage === null) {
            pane.bannerElement.hidden = true;
            pane.bannerElement.replaceChildren();
            return;
        }
        const messageSpan = documentObject.createElement("span");
        messageSpan.textContent = pane.degradedMessage;

        const rebuildButton = documentObject.createElement("button");
        rebuildButton.type = "button";
        rebuildButton.className = "btn btn-xs";
        rebuildButton.textContent = "Rebuild index";
        rebuildButton.addEventListener("click", () => {
            void shell.rebuildIndex().then(() => {
                if (!disposed && openWindows.has(pane.windowId)) {
                    void refreshPaneGraph(pane, { autoFit: false, preservePositions: true });
                }
            });
        });

        pane.bannerElement.replaceChildren(messageSpan, rebuildButton);
        pane.bannerElement.hidden = false;
    };

    const syncEmptyOverlay = (pane) => {
        const hasVault = shell.getVaultSnapshot() !== null;
        if (!hasVault) {
            renderEmptyOverlay(pane, {
                actionLabel: null,
                copy: "Open a vault to explore document links and neighborhoods.",
                onAction: null,
                title: "No vault open",
            });
            return;
        }

        if (pane.loadErrorMessage !== null) {
            renderEmptyOverlay(pane, {
                actionLabel: pane.state.mode === "local" ? "Switch to global graph" : "Retry",
                copy: pane.loadErrorMessage,
                onAction: () => {
                    if (pane.state.mode === "local") {
                        pane.state.mode = "global";
                        pane.loadErrorMessage = null;
                        onStateChanged();
                    }
                    void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
                },
                title: "Graph unavailable",
            });
            return;
        }

        if (pane.state.mode === "local" && resolveEffectiveCenterId(pane) === null) {
            renderEmptyOverlay(pane, {
                actionLabel: "Switch to global graph",
                copy: "Focus a document in another window to inspect its local N-hop link neighborhood.",
                onAction: () => {
                    pane.state.mode = "global";
                    onStateChanged();
                    void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
                },
                title: "No focused document",
            });
            return;
        }

        if (pane.viewModel.facets.totalNodeCount === 0) {
            renderEmptyOverlay(pane, {
                actionLabel: null,
                copy: "Create or index .nom documents in this vault to populate the graph.",
                onAction: null,
                title: "No indexed documents",
            });
            return;
        }

        if (pane.viewModel.nodes.length === 0) {
            renderEmptyOverlay(pane, {
                actionLabel: hasActiveGraphFilters(pane.state) ? "Reset filters" : null,
                copy: "No documents match the current search, facet, or group visibility filters.",
                onAction: () => {
                    pane.state = resetGraphFilters(pane.state);
                    onStateChanged();
                    recomputeAndRenderPane(pane, { autoFit: true, preservePositions: true });
                },
                title: "No matching documents",
            });
            return;
        }

        pane.emptyOverlayElement.hidden = true;
        pane.emptyOverlayElement.replaceChildren();
    };

    const renderEmptyOverlay = (pane, config) => {
        const titleElement = documentObject.createElement("div");
        titleElement.className = "app-graph-empty-title";
        titleElement.textContent = config.title;

        const copyElement = documentObject.createElement("p");
        copyElement.className = "app-graph-empty-copy";
        copyElement.textContent = config.copy;

        /** @type {Array<HTMLElement>} */
        const children = [titleElement, copyElement];
        if (config.actionLabel && typeof config.onAction === "function") {
            const actionButton = documentObject.createElement("button");
            actionButton.type = "button";
            actionButton.className = "btn btn-sm";
            actionButton.textContent = config.actionLabel;
            actionButton.addEventListener("click", config.onAction);
            children.push(actionButton);
        }

        pane.emptyOverlayElement.replaceChildren(...children);
        pane.emptyOverlayElement.hidden = false;
    };

    const syncFiltersDrawer = (pane) => {
        if (pane.filtersDrawerContainer === null) {
            return;
        }
        renderFiltersAndGroupsDrawer({
            container: pane.filtersDrawerContainer,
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
                pane.state = {
                    ...pane.state,
                    colorBy: "custom",
                    colorGroups: [...pane.state.colorGroups, nextRule],
                };
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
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
            onToggleGroupSolo: (groupId) => {
                pane.state = {
                    ...pane.state,
                    soloGroupId: pane.state.soloGroupId === groupId ? null : groupId,
                };
                onStateChanged();
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
            },
            onToggleGroupVisibility: (groupId) => toggleGroupVisibility(pane, groupId),
            viewModel: pane.viewModel,
            windowState: pane.state,
        });
    };

    const syncInspectorDrawer = (pane) => {
        if (pane.inspectorDrawerContainer === null) {
            return;
        }
        renderInspectorDrawer({
            container: pane.inspectorDrawerContainer,
            documentObject,
            isPinned: (nodeId) => pane.canvasController.isNodePinned(nodeId),
            onCopyInterlink: copyNodeInterlink,
            onFocusLocalNode: (node) => focusLocalOnNode(pane, node),
            onOpenNode: openNodeDocument,
            onSelectAndCenterNode: (nodeId) => {
                pane.state.selectedNodeId = nodeId;
                pane.canvasController.setSelectedNodeId(nodeId);
                pane.canvasController.centerOnNode(nodeId);
                syncInspectorDrawer(pane);
                onStateChanged();
            },
            onTogglePinNode: (nodeId) => {
                pane.canvasController.toggleNodePin(nodeId);
                syncInspectorDrawer(pane);
            },
            selectedNodeId: pane.state.selectedNodeId,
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
        pane.state = { ...pane.state, ...patch };
        onStateChanged();
        recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
    };

    const recomputeAndRenderPane = (pane, renderOptions) => {
        pane.viewModel = buildGraphViewModel(pane.rawGraph, pane.state);
        if (
            pane.state.selectedNodeId !== null &&
            !pane.viewModel.snapshotNodeById.has(pane.state.selectedNodeId)
        ) {
            pane.state.selectedNodeId = null;
        }

        pane.canvasController.update(pane.viewModel, {
            autoFit: Boolean(renderOptions?.autoFit),
            mode: pane.state.mode,
            preservePositions: renderOptions?.preservePositions !== false,
            selectedNodeId: pane.state.selectedNodeId,
            showArrows: pane.state.showArrows,
            showLabels: pane.state.showLabels,
        });

        syncWindowHeader(pane);
        syncToolbar(pane);
        syncBanner(pane);
        syncEmptyOverlay(pane);
        syncFiltersDrawer(pane);
        syncInspectorDrawer(pane);
    };

    const refreshPaneGraph = async (pane, refreshOptions = {}) => {
        if (disposed || openWindows.get(pane.windowId) !== pane) {
            return;
        }
        if (shell.getVaultSnapshot() === null || typeof transport?.getLinkGraph !== "function") {
            pane.loadGeneration += 1;
            pane.rawGraph = null;
            pane.degradedMessage = null;
            pane.loadErrorMessage = null;
            pane.activeCenterEntityId = null;
            recomputeAndRenderPane(pane, { autoFit: false, preservePositions: false });
            return;
        }

        const centerEntityId = resolveEffectiveCenterId(pane);
        pane.activeCenterEntityId = centerEntityId;
        if (pane.state.mode === "local" && centerEntityId === null) {
            pane.loadGeneration += 1;
            pane.rawGraph = null;
            pane.degradedMessage = null;
            pane.loadErrorMessage = null;
            recomputeAndRenderPane(pane, { autoFit: false, preservePositions: false });
            return;
        }

        pane.loadGeneration += 1;
        const requestGeneration = pane.loadGeneration;
        const capturedEpoch = shell.getVaultEpoch?.() ?? null;

        /** @type {LinkGraphRequest} */
        const request =
            pane.state.mode === "local"
                ? {
                      centerEntityId,
                      includeOrphans: true,
                      maxHops: clampLocalHops(pane.state.localHops),
                      selectFields: [...GRAPH_SELECT_FIELDS],
                  }
                : {
                      includeOrphans: true,
                      selectFields: [...GRAPH_SELECT_FIELDS],
                  };

        try {
            const snapshot = await transport.getLinkGraph(request);
            if (
                disposed ||
                openWindows.get(pane.windowId) !== pane ||
                pane.loadGeneration !== requestGeneration ||
                (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch)
            ) {
                return;
            }
            pane.rawGraph = snapshot;
            pane.loadErrorMessage = null;
            pane.degradedMessage =
                snapshot.indexStatus === "degraded" || snapshot.indexStatus === "rebuilding"
                    ? "The search index is degraded. Rebuild the index to refresh graph data."
                    : null;
            recomputeAndRenderPane(pane, {
                autoFit: Boolean(refreshOptions.autoFit),
                preservePositions: refreshOptions.preservePositions !== false,
            });
        } catch (error) {
            if (
                disposed ||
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
            } else if (errorCode === "not_found" && pane.state.mode === "local") {
                pane.rawGraph = null;
                pane.degradedMessage = null;
                pane.loadErrorMessage =
                    "The centered document is no longer present in the active vault.";
            } else {
                pane.degradedMessage = null;
                pane.loadErrorMessage =
                    typeof error?.message === "string" && error.message.length > 0
                        ? error.message
                        : "Could not load graph data.";
            }
            void context.log?.warn?.("graph.load_failed", {
                code: errorCode,
                mode: pane.state.mode,
            });
            recomputeAndRenderPane(pane, { autoFit: false, preservePositions: true });
        }
    };

    const refreshAllOpenWindows = (refreshOptions = {}) => {
        for (const pane of openWindows.values()) {
            void refreshPaneGraph(pane, refreshOptions);
        }
    };

    const scheduleRefreshAll = () => {
        clearRefreshTimer();
        refreshTimerId = setTimeout(() => {
            refreshTimerId = null;
            if (!disposed) {
                refreshAllOpenWindows({ autoFit: false, preservePositions: true });
            }
        }, EVENT_REFRESH_DEBOUNCE_MS);
    };

    const mount = (windowContext) => {
        const { container, launchParams, restoredState, signal, windowId, windowShell } =
            windowContext;
        /** @type {Array<() => void>} */
        const paneDisposers = [];

        const savedForWindow = savedWindowStates.get(windowId);
        const initialState =
            restoredState !== undefined && restoredState !== null
                ? normalizeWindowState(restoredState, getPreferences())
                : savedForWindow !== undefined
                  ? normalizeWindowState(savedForWindow, getPreferences())
                  : createDefaultWindowState(getPreferences(), launchParams);

        const rootElement = documentObject.createElement("div");
        rootElement.className = "app-graph-root";

        const toolbar = buildToolbarElements(documentObject);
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
            onNodeContextMenu: (node, clientX, clientY, triggerEvent) =>
                showNodeContextMenu(pane, node, clientX, clientY, triggerEvent),
            onNodePinnedChanged: () => {
                if (pane) {
                    syncInspectorDrawer(pane);
                }
            },
            onOpenNode: openNodeDocument,
            onPhysicsStateChanged: () => {
                if (pane) {
                    syncToolbar(pane);
                }
            },
            onSelectNode: (nodeId) => {
                if (!pane) {
                    return;
                }
                pane.state.selectedNodeId = nodeId;
                syncInspectorDrawer(pane);
                onStateChanged();
            },
        });

        let paneDisposed = false;
        const disposePane = () => {
            if (paneDisposed) {
                return;
            }
            paneDisposed = true;
            if (openWindows.get(windowId) === pane) {
                openWindows.delete(windowId);
            }
            pane.loadGeneration += 1;
            pane.canvasController.dispose();
            for (const runDisposer of paneDisposers) {
                runDisposer();
            }
            paneDisposers.length = 0;
            pane.filtersDrawerContainer = null;
            pane.inspectorDrawerContainer = null;
        };

        pane = {
            activeCenterEntityId: null,
            bannerElement,
            canvasController,
            centerPillElement: toolbar.centerPillElement,
            container,
            degradedMessage: null,
            disposePane,
            disposers: paneDisposers,
            emptyOverlayElement,
            filtersDrawerContainer: null,
            followButtonElement: toolbar.followButtonElement,
            globalButtonElement: toolbar.globalButtonElement,
            hopsSelectElement: toolbar.hopsSelectElement,
            inspectorDrawerContainer: null,
            loadErrorMessage: null,
            loadGeneration: 0,
            localButtonElement: toolbar.localButtonElement,
            localControlsElement: toolbar.localControlsElement,
            pauseButtonElement: toolbar.pauseButtonElement,
            rawGraph: null,
            rootElement,
            stageElement,
            state: initialState,
            statusElement: toolbar.statusElement,
            viewModel: buildGraphViewModel(null, initialState),
            windowId,
            windowShell,
        };

        openWindows.set(windowId, pane);

        registerDomListener(paneDisposers, toolbar.globalButtonElement, "click", () => {
            if (pane.state.mode === "global") {
                return;
            }
            pane.state.mode = "global";
            onStateChanged();
            void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
        });

        registerDomListener(paneDisposers, toolbar.localButtonElement, "click", () => {
            if (pane.state.mode === "local") {
                return;
            }
            pane.state.mode = "local";
            if (!pane.state.followFocused && pane.state.pinnedCenterEntityId === null) {
                pane.state.pinnedCenterEntityId =
                    pane.state.selectedNodeId ?? activeEntity?.entityId ?? null;
            }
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

        registerDomListener(paneDisposers, toolbar.followButtonElement, "click", () => {
            pane.state.followFocused = !pane.state.followFocused;
            if (pane.state.followFocused) {
                pane.state.pinnedCenterEntityId = null;
            } else {
                pane.state.pinnedCenterEntityId =
                    pane.activeCenterEntityId ??
                    activeEntity?.entityId ??
                    pane.state.selectedNodeId;
            }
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
            syncToolbar(pane);
        });
        registerDomListener(paneDisposers, toolbar.refreshButtonElement, "click", () => {
            void refreshPaneGraph(pane, { autoFit: false, preservePositions: true });
        });

        if (typeof windowShell.onCaptureCloseState === "function") {
            paneDisposers.push(
                windowShell.onCaptureCloseState(() => serializeWindowState(pane.state))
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

        registerDomListener(paneDisposers, container, "stratomicon:tile-visibility", (event) => {
            const visible = /** @type {CustomEvent<{ visible?: boolean }>} */ (event)?.detail?.visible;
            if (typeof visible === "boolean") {
                pane.canvasController.setVisible(visible);
            }
        });

        if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", disposePane, { once: true });
            paneDisposers.push(() => signal.removeEventListener("abort", disposePane));
        }

        syncWindowHeader(pane);
        syncToolbar(pane);
        syncEmptyOverlay(pane);
        void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });

        return disposePane;
    };

    return {
        applyPreferences(_nextPreferences) {
            // Device-local defaults apply to newly spawned windows without clobbering active panes.
        },
        applySavedState(rawState) {
            savedWindowStates.clear();
            if (!rawState || typeof rawState !== "object") {
                return;
            }
            const record = /** @type {Record<string, unknown>} */ (rawState);
            const windowsRecord =
                record.windows && typeof record.windows === "object"
                    ? /** @type {Record<string, unknown>} */ (record.windows)
                    : null;
            if (!windowsRecord) {
                return;
            }
            for (const [windowId, stateBlob] of Object.entries(windowsRecord)) {
                if (stateBlob && typeof stateBlob === "object") {
                    savedWindowStates.set(
                        windowId,
                        /** @type {Record<string, unknown>} */ (stateBlob)
                    );
                }
            }
            for (const [windowId, pane] of openWindows.entries()) {
                const restored = savedWindowStates.get(windowId);
                if (restored) {
                    pane.state = normalizeWindowState(restored, getPreferences());
                    void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
                }
            }
        },
        captureState() {
            /** @type {Record<string, unknown>} */
            const windows = {};
            for (const [windowId, pane] of openWindows.entries()) {
                windows[windowId] = serializeWindowState(pane.state);
            }
            return { windows };
        },
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            clearRefreshTimer();
            for (const pane of [...openWindows.values()]) {
                pane.disposePane();
            }
            openWindows.clear();
            savedWindowStates.clear();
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
            clearRefreshTimer();
            activeEntity = null;
            for (const pane of openWindows.values()) {
                pane.loadGeneration += 1;
                pane.rawGraph = null;
                pane.degradedMessage = null;
                pane.loadErrorMessage = null;
                pane.activeCenterEntityId = null;
                pane.state.selectedNodeId = null;
                recomputeAndRenderPane(pane, { autoFit: false, preservePositions: false });
            }
        },
        handleVaultOpened() {
            activeEntity =
                typeof shell.getActiveEntity === "function" ? shell.getActiveEntity() : null;
            refreshAllOpenWindows({ autoFit: true, preservePositions: false });
        },
        mount,
        resetState() {
            savedWindowStates.clear();
            const defaults = getPreferences();
            for (const pane of openWindows.values()) {
                pane.state = createDefaultWindowState(defaults);
                void refreshPaneGraph(pane, { autoFit: true, preservePositions: false });
            }
        },
        scheduleRefreshAll,
        trimMemory() {
            savedWindowStates.clear();
            for (const pane of openWindows.values()) {
                pane.canvasController.trimMemory();
            }
        },
    };
}

/**
 * Builds the top toolbar DOM controls for one `app-graph:graph` window.
 * @param {Document} documentObject DOM factory.
 */
function buildToolbarElements(documentObject) {
    const toolbarElement = documentObject.createElement("div");
    toolbarElement.className = "app-graph-toolbar";

    const modeGroup = documentObject.createElement("div");
    modeGroup.className = "app-graph-segmented";
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "Graph mode");

    const globalButtonElement = documentObject.createElement("button");
    globalButtonElement.type = "button";
    globalButtonElement.className = "app-graph-mode-btn";
    globalButtonElement.textContent = "Global";

    const localButtonElement = documentObject.createElement("button");
    localButtonElement.type = "button";
    localButtonElement.className = "app-graph-mode-btn";
    localButtonElement.textContent = "Local";

    modeGroup.append(globalButtonElement, localButtonElement);

    const localControlsElement = documentObject.createElement("div");
    localControlsElement.className = "app-graph-local-controls";

    const hopsSelectElement = documentObject.createElement("select");
    hopsSelectElement.className = "select-input app-graph-hops-select";
    hopsSelectElement.setAttribute("aria-label", "Local hop depth");
    for (let hops = MIN_LOCAL_HOPS; hops <= MAX_LOCAL_HOPS; hops += 1) {
        const option = documentObject.createElement("option");
        option.value = String(hops);
        option.textContent = hops === 1 ? "1 hop" : `${hops} hops`;
        hopsSelectElement.appendChild(option);
    }

    const followButtonElement = documentObject.createElement("button");
    followButtonElement.type = "button";
    followButtonElement.className = "btn btn-xs";
    followButtonElement.textContent = "Following focused";

    const centerPillElement = documentObject.createElement("span");
    centerPillElement.className = "app-graph-center-pill";
    centerPillElement.hidden = true;

    localControlsElement.append(hopsSelectElement, followButtonElement, centerPillElement);

    const actionsGroup = documentObject.createElement("div");
    actionsGroup.className = "app-graph-toolbar-actions";

    const fitButtonElement = createToolbarButton(documentObject, "Fit", "Fit graph to window");
    const zoomInButtonElement = createToolbarButton(documentObject, "+", "Zoom in");
    const zoomOutButtonElement = createToolbarButton(documentObject, "-", "Zoom out");
    const pauseButtonElement = createToolbarButton(
        documentObject,
        "Pause",
        "Pause or resume layout physics"
    );
    const refreshButtonElement = createToolbarButton(
        documentObject,
        "Refresh",
        "Reload graph from index"
    );

    actionsGroup.append(
        fitButtonElement,
        zoomInButtonElement,
        zoomOutButtonElement,
        pauseButtonElement,
        refreshButtonElement
    );

    const statusElement = documentObject.createElement("div");
    statusElement.className = "app-graph-toolbar-status";

    toolbarElement.append(modeGroup, localControlsElement, actionsGroup, statusElement);

    return {
        centerPillElement,
        fitButtonElement,
        followButtonElement,
        globalButtonElement,
        hopsSelectElement,
        localButtonElement,
        localControlsElement,
        pauseButtonElement,
        refreshButtonElement,
        statusElement,
        toolbarElement,
        zoomInButtonElement,
        zoomOutButtonElement,
    };
}

/**
 * Creates a compact toolbar button element with accessible title.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Visible label.
 * @param {string} ariaLabel Accessible label.
 * @returns {HTMLButtonElement}
 */
function createToolbarButton(documentObject, label, ariaLabel) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    button.textContent = label;
    button.title = ariaLabel;
    button.setAttribute("aria-label", ariaLabel);
    return button;
}

/**
 * Registers a DOM event listener and records its disposer.
 * @param {Array<() => void>} disposers Disposer array.
 * @param {EventTarget} target Event target.
 * @param {string} eventType Event name.
 * @param {(event: Event) => void} listener Event callback.
 */
function registerDomListener(disposers, target, eventType, listener) {
    target.addEventListener(eventType, listener);
    disposers.push(() => target.removeEventListener(eventType, listener));
}
