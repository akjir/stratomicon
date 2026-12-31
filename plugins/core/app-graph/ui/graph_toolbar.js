// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Toolbar, `WindowShell` header, degraded-index banner, and empty-state overlay builders and
 * synchronizers for the optional Core `app-graph` Tile Window.
 */

import { MAX_LOCAL_HOPS, MIN_LOCAL_HOPS, hasActiveGraphFilters } from "./graph_state.js";

/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */

/**
 * @typedef {{
 *   backButtonElement: HTMLButtonElement,
 *   exportButtonElement: HTMLButtonElement,
 *   forwardButtonElement: HTMLButtonElement,
 *   refreshButtonElement: HTMLButtonElement,
 *   elements: Array<HTMLButtonElement>,
 * }} GraphHeaderActionElements
 */

/**
 * @typedef {{
 *   centerPillElement: HTMLSpanElement,
 *   directionSelectElement: HTMLSelectElement,
 *   fitButtonElement: HTMLButtonElement,
 *   followButtonElement: HTMLButtonElement,
 *   globalButtonElement: HTMLButtonElement,
 *   hopsSelectElement: HTMLSelectElement,
 *   localButtonElement: HTMLButtonElement,
 *   localControlsElement: HTMLDivElement,
 *   pauseButtonElement: HTMLButtonElement,
 *   statusElement: HTMLDivElement,
 *   toolbarElement: HTMLDivElement,
 *   unpinAllButtonElement: HTMLButtonElement,
 *   zoomInButtonElement: HTMLButtonElement,
 *   zoomOutButtonElement: HTMLButtonElement,
 * }} GraphToolbarElements
 */

/**
 * Creates the safe `WindowShell.setHeaderActions` icon buttons for one Graph window
 * (`Back`, `Forward`, `Refresh`, `Export`; canvas controls live exclusively in `.app-graph-toolbar`).
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi>} shell Host plugin shell API.
 * @returns {GraphHeaderActionElements}
 */
export function buildHeaderActionElements(documentObject, shell) {
    const backButtonElement = createHeaderIconButton(
        documentObject,
        shell,
        "arrow-left",
        "Back",
        "Navigate back (Alt+Left)"
    );
    const forwardButtonElement = createHeaderIconButton(
        documentObject,
        shell,
        "arrow-right",
        "Forward",
        "Navigate forward (Alt+Right)"
    );
    const refreshButtonElement = createHeaderIconButton(
        documentObject,
        shell,
        "refresh",
        "Refresh",
        "Reload graph from index"
    );
    const exportButtonElement = createHeaderIconButton(
        documentObject,
        shell,
        "download",
        "Export",
        "Export graph as PNG or SVG"
    );

    return {
        backButtonElement,
        elements: [
            backButtonElement,
            forwardButtonElement,
            refreshButtonElement,
            exportButtonElement,
        ],
        exportButtonElement,
        forwardButtonElement,
        refreshButtonElement,
    };
}

/**
 * Builds the top toolbar DOM controls for one `app-graph:graph` window.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi> | null} [shell] Optional shell API for safe SVG icons.
 * @returns {GraphToolbarElements}
 */
export function buildToolbarElements(documentObject, shell = null) {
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

    const directionSelectElement = documentObject.createElement("select");
    directionSelectElement.className = "select-input app-graph-direction-select";
    directionSelectElement.setAttribute("aria-label", "Local link direction");
    const directionOptions = [
        ["both", "Both"],
        ["incoming", "Incoming"],
        ["outgoing", "Outgoing"],
    ];
    for (const [value, label] of directionOptions) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = label;
        directionSelectElement.appendChild(option);
    }
    directionSelectElement.value = "both";

    const followButtonElement = documentObject.createElement("button");
    followButtonElement.type = "button";
    followButtonElement.className = "btn btn-xs";
    followButtonElement.textContent = "Following focused";

    const centerPillElement = documentObject.createElement("span");
    centerPillElement.className = "app-graph-center-pill";
    centerPillElement.hidden = true;

    localControlsElement.append(
        hopsSelectElement,
        directionSelectElement,
        followButtonElement,
        centerPillElement
    );

    const actionsGroup = documentObject.createElement("div");
    actionsGroup.className = "app-graph-toolbar-actions";

    const fitButtonElement = createToolbarButton(
        documentObject,
        shell,
        "maximize",
        "Fit",
        "Fit graph to window (F)"
    );
    const zoomInButtonElement = createToolbarButton(documentObject, null, null, "+", "Zoom in");
    const zoomOutButtonElement = createToolbarButton(documentObject, null, null, "-", "Zoom out");
    const pauseButtonElement = createToolbarButton(
        documentObject,
        null,
        null,
        "Pause",
        "Pause or resume layout physics (P)"
    );
    const unpinAllButtonElement = createToolbarButton(
        documentObject,
        shell,
        "pin",
        "Unpin all",
        "Unpin all pinned node positions"
    );
    unpinAllButtonElement.className = "btn btn-xs app-graph-unpin-all-btn";
    unpinAllButtonElement.hidden = true;

    actionsGroup.append(
        fitButtonElement,
        zoomInButtonElement,
        zoomOutButtonElement,
        pauseButtonElement,
        unpinAllButtonElement
    );

    const statusElement = documentObject.createElement("div");
    statusElement.className = "app-graph-toolbar-status";

    toolbarElement.append(modeGroup, localControlsElement, actionsGroup, statusElement);

    return {
        centerPillElement,
        directionSelectElement,
        fitButtonElement,
        followButtonElement,
        globalButtonElement,
        hopsSelectElement,
        localButtonElement,
        localControlsElement,
        pauseButtonElement,
        statusElement,
        toolbarElement,
        unpinAllButtonElement,
        zoomInButtonElement,
        zoomOutButtonElement,
    };
}

/**
 * Updates enabled/disabled state on navigation header actions.
 * @param {GraphHeaderActionElements | null} headerActions Header action buttons.
 * @param {{ canBack: boolean, canForward: boolean, hasNodes: boolean }} flags Live state flags.
 */
export function syncHeaderActionsState(headerActions, flags) {
    if (!headerActions) {
        return;
    }
    headerActions.backButtonElement.disabled = !flags.canBack;
    headerActions.forwardButtonElement.disabled = !flags.canForward;
    headerActions.exportButtonElement.disabled = !flags.hasNodes;
}

/**
 * Synchronizes the degraded-index recovery banner for one Graph pane using `ui.components.createBanner`.
 * @param {{
 *   bannerElement: HTMLDivElement,
 *   degradedMessage: string | null,
 *   documentObject: Document,
 *   onRebuildIndex: () => void,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Banner sync inputs.
 */
export function syncDegradedBanner(options) {
    const { bannerElement, degradedMessage, documentObject, onRebuildIndex, ui = null } = options;
    if (degradedMessage === null) {
        bannerElement.hidden = true;
        bannerElement.replaceChildren();
        return;
    }
    const rebuildButton =
        typeof ui?.components?.createButton === "function"
            ? ui.components.createButton(documentObject, {
                  label: "Rebuild index",
                  onClick: onRebuildIndex,
                  size: "xs",
              })
            : createFallbackActionButton(documentObject, "Rebuild index", "btn btn-xs", onRebuildIndex);

    if (typeof ui?.components?.createBanner === "function") {
        const banner = ui.components.createBanner(documentObject, {
            actions: rebuildButton,
            className: "app-graph-degraded-banner",
            message: degradedMessage,
            tone: "warn",
        });
        bannerElement.replaceChildren(banner);
        bannerElement.hidden = false;
        return;
    }

    const messageSpan = documentObject.createElement("span");
    messageSpan.textContent = degradedMessage;
    bannerElement.replaceChildren(messageSpan, rebuildButton);
    bannerElement.hidden = false;
}

/**
 * Synchronizes the empty/error overlay covering the canvas stage when no nodes can be rendered.
 * @param {{
 *   centerEntityId: string | null,
 *   documentObject: Document,
 *   emptyOverlayElement: HTMLDivElement,
 *   hasVault: boolean,
 *   loadErrorMessage: string | null,
 *   onResetFilters: () => void,
 *   onRetryOrSwitchGlobal: () => void,
 *   onSwitchToGlobal: () => void,
 *   state: GraphWindowState,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   viewModel: GraphViewModel,
 * }} options Overlay sync inputs.
 */
export function syncEmptyOverlay(options) {
    const {
        centerEntityId,
        documentObject,
        emptyOverlayElement,
        hasVault,
        loadErrorMessage,
        onResetFilters,
        onRetryOrSwitchGlobal,
        onSwitchToGlobal,
        state,
        ui = null,
        viewModel,
    } = options;

    if (!hasVault) {
        renderEmptyOverlay(documentObject, emptyOverlayElement, ui, {
            actionLabel: null,
            copy: "Open a vault to explore document links and neighborhoods.",
            onAction: null,
            title: "No vault open",
        });
        return;
    }

    if (loadErrorMessage !== null) {
        renderEmptyOverlay(documentObject, emptyOverlayElement, ui, {
            actionLabel: state.mode === "local" ? "Switch to global graph" : "Retry",
            copy: loadErrorMessage,
            onAction: onRetryOrSwitchGlobal,
            title: "Graph unavailable",
        });
        return;
    }

    if (state.mode === "local" && centerEntityId === null) {
        renderEmptyOverlay(documentObject, emptyOverlayElement, ui, {
            actionLabel: "Switch to global graph",
            copy: "Focus a document in another window to inspect its local N-hop link neighborhood.",
            onAction: onSwitchToGlobal,
            title: "No focused document",
        });
        return;
    }

    if (viewModel.facets.totalNodeCount === 0) {
        renderEmptyOverlay(documentObject, emptyOverlayElement, ui, {
            actionLabel: null,
            copy: "Create or index .nom documents in this vault to populate the graph.",
            onAction: null,
            title: "No indexed documents",
        });
        return;
    }

    if (viewModel.nodes.length === 0) {
        renderEmptyOverlay(documentObject, emptyOverlayElement, ui, {
            actionLabel: hasActiveGraphFilters(state) ? "Reset filters" : null,
            copy: "No documents match the current search, facet, or group visibility filters.",
            onAction: onResetFilters,
            title: "No matching documents",
        });
        return;
    }

    emptyOverlayElement.hidden = true;
    emptyOverlayElement.replaceChildren();
}

/**
 * Synchronizes toolbar controls and tabular node/edge counts without duplicating the header
 * `Truncated` badge.
 * @param {{
 *   activeEntity: Readonly<ShellActiveEntityInfo> | null,
 *   centerEntityId: string | null,
 *   documentObject: Document,
 *   paused: boolean,
 *   pinnedCount: number,
 *   state: GraphWindowState,
 *   toolbar: GraphToolbarElements,
 *   viewModel: GraphViewModel,
 * }} options Toolbar sync inputs.
 */
export function syncToolbarState(options) {
    const {
        activeEntity,
        centerEntityId,
        documentObject,
        paused,
        pinnedCount,
        state,
        toolbar,
        viewModel,
    } = options;
    const isLocal = state.mode === "local";
    toolbar.globalButtonElement.classList.toggle("is-active", !isLocal);
    toolbar.globalButtonElement.setAttribute("aria-pressed", String(!isLocal));
    toolbar.localButtonElement.classList.toggle("is-active", isLocal);
    toolbar.localButtonElement.setAttribute("aria-pressed", String(isLocal));

    toolbar.localControlsElement.hidden = !isLocal;
    toolbar.hopsSelectElement.value = String(state.localHops);
    toolbar.directionSelectElement.value = state.localDirection;
    toolbar.followButtonElement.textContent = state.followFocused
        ? "Following focused"
        : "Pinned center";
    toolbar.followButtonElement.setAttribute("aria-pressed", String(state.followFocused));

    const centerNode =
        centerEntityId !== null ? viewModel.snapshotNodeById.get(centerEntityId) ?? null : null;
    if (centerNode) {
        toolbar.centerPillElement.hidden = false;
        toolbar.centerPillElement.textContent = centerNode.displayLabel;
        toolbar.centerPillElement.title = centerNode.relativePath;
    } else if (centerEntityId !== null && activeEntity?.entityId === centerEntityId) {
        toolbar.centerPillElement.hidden = false;
        toolbar.centerPillElement.textContent = activeEntity.title ?? centerEntityId;
        toolbar.centerPillElement.title = activeEntity.relativePath ?? centerEntityId;
    } else {
        toolbar.centerPillElement.hidden = true;
        toolbar.centerPillElement.textContent = "";
    }

    toolbar.pauseButtonElement.textContent = paused ? "Resume" : "Pause";
    toolbar.pauseButtonElement.setAttribute("aria-pressed", String(paused));

    toolbar.unpinAllButtonElement.hidden = pinnedCount <= 0;
    const unpinLabel = pinnedCount > 0 ? `Unpin all (${pinnedCount})` : "Unpin all";
    const unpinSpan = toolbar.unpinAllButtonElement.querySelector?.(".app-graph-btn-label");
    if (unpinSpan) {
        unpinSpan.textContent = unpinLabel;
    } else {
        toolbar.unpinAllButtonElement.textContent = unpinLabel;
    }

    const visibleNodes = viewModel.nodes.length;
    const totalNodes = viewModel.facets.totalNodeCount;
    const visibleEdges = viewModel.edges.length;
    const summarySpan = documentObject.createElement("span");
    summarySpan.textContent =
        visibleNodes === totalNodes
            ? `${visibleNodes} nodes · ${visibleEdges} edges`
            : `${visibleNodes}/${totalNodes} nodes · ${visibleEdges} edges`;
    summarySpan.title = viewModel.facets.truncated
        ? `Showing ${visibleNodes} of ${totalNodes} indexed documents (capped)`
        : "";
    toolbar.statusElement.replaceChildren(summarySpan);
}

/**
 * Synchronizes the `WindowShell` title, subtitle, and authoritative header badge.
 * @param {{
 *   activeEntity: Readonly<ShellActiveEntityInfo> | null,
 *   centerEntityId: string | null,
 *   state: GraphWindowState,
 *   viewModel: GraphViewModel,
 *   windowShell: WindowShellApi,
 * }} options Header sync inputs.
 */
export function syncWindowHeaderState(options) {
    const { activeEntity, centerEntityId, state, viewModel, windowShell } = options;
    if (state.mode === "local") {
        const centerNode =
            centerEntityId !== null ? viewModel.snapshotNodeById.get(centerEntityId) ?? null : null;
        const centerTitle =
            centerNode?.displayLabel ??
            (centerEntityId !== null && activeEntity?.entityId === centerEntityId
                ? activeEntity.title ?? centerEntityId
                : centerEntityId);
        const hopSuffix = state.localHops === 1 ? "1 hop" : `${state.localHops} hops`;
        windowShell.setTitle("Local graph");
        windowShell.setSubtitle(
            centerTitle ? `${centerTitle} · ${hopSuffix}` : "No active document"
        );
        if (viewModel.facets.truncated) {
            windowShell.setHeaderBadge("Truncated", "warn");
        } else {
            windowShell.setHeaderBadge(state.followFocused ? "Following" : "Pinned", "info");
        }
        return;
    }

    windowShell.setTitle("Graph");
    windowShell.setSubtitle("Global");
    if (viewModel.facets.truncated) {
        windowShell.setHeaderBadge("Truncated", "warn");
    } else {
        windowShell.setHeaderBadge(null);
    }
}

function createFallbackActionButton(documentObject, label, className, onClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Creates a safe `WindowShell` header icon button (`<button class="tile-win-btn">`).
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi> | null} shell Shell plugin API.
 * @param {string} iconName Shared shell icon ID.
 * @param {string} fallbackText Fallback text when icon factory is absent.
 * @param {string} ariaLabel Accessible title and label.
 * @returns {HTMLButtonElement}
 */
function createHeaderIconButton(documentObject, shell, iconName, fallbackText, ariaLabel) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "tile-win-btn";
    button.title = ariaLabel;
    button.setAttribute("aria-label", ariaLabel);
    if (shell && typeof shell.createIcon === "function") {
        button.appendChild(shell.createIcon(iconName, "ui-icon-xs"));
    } else {
        button.textContent = fallbackText;
    }
    return button;
}

/**
 * Creates a compact toolbar button element with optional icon and accessible title.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<ShellPluginApi> | null} shell Shell plugin API.
 * @param {string | null} iconName Optional shared icon ID.
 * @param {string} label Visible label.
 * @param {string} ariaLabel Accessible label.
 * @returns {HTMLButtonElement}
 */
function createToolbarButton(documentObject, shell, iconName, label, ariaLabel) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs app-graph-icon-btn";
    button.title = ariaLabel;
    button.setAttribute("aria-label", ariaLabel);
    if (iconName && shell && typeof shell.createIcon === "function") {
        button.appendChild(shell.createIcon(iconName, "ui-icon-xs"));
        const textSpan = documentObject.createElement("span");
        textSpan.className = "app-graph-btn-label";
        textSpan.textContent = label;
        button.appendChild(textSpan);
    } else {
        button.textContent = label;
    }
    return button;
}

/**
 * Populates the stage empty-state overlay using `ui.components.createEmptyState` when available.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLDivElement} emptyOverlayElement Overlay container.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional UI kit namespace.
 * @param {{ actionLabel: string | null, copy: string, onAction: (() => void) | null, title: string }} config Overlay content.
 */
function renderEmptyOverlay(documentObject, emptyOverlayElement, ui, config) {
    const actionButton =
        config.actionLabel && typeof config.onAction === "function"
            ? typeof ui?.components?.createButton === "function"
                ? ui.components.createButton(documentObject, {
                      label: config.actionLabel,
                      onClick: config.onAction,
                  })
                : createFallbackActionButton(documentObject, config.actionLabel, "btn", config.onAction)
            : null;

    if (typeof ui?.components?.createEmptyState === "function") {
        const emptyState = ui.components.createEmptyState(documentObject, {
            actions: actionButton,
            description: config.copy,
            title: config.title,
        });
        emptyOverlayElement.replaceChildren(emptyState);
        emptyOverlayElement.hidden = false;
        return;
    }

    const titleElement = documentObject.createElement("div");
    titleElement.className = "app-graph-empty-title";
    titleElement.textContent = config.title;

    const copyElement = documentObject.createElement("p");
    copyElement.className = "app-graph-empty-copy";
    copyElement.textContent = config.copy;

    /** @type {Array<HTMLElement>} */
    const children = [titleElement, copyElement];
    if (actionButton !== null) {
        children.push(actionButton);
    }

    emptyOverlayElement.replaceChildren(...children);
    emptyOverlayElement.hidden = false;
}
