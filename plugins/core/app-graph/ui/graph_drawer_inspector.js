// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Right `Inspector` `WindowShell` drawer renderer for the optional Core `app-graph`
 * plugin. Displays live graph metrics, visual encoding key, and top hubs when idle, or full
 * selected document metadata, stub/orphan badges, quick actions, and clickable neighbor lists.
 */

/** @typedef {import("./graph_model.js").GraphUnresolvedLinkView} GraphUnresolvedLinkView */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_path.js").GraphPathMode} GraphPathMode */
/** @typedef {import("./graph_path.js").GraphPathResult} GraphPathResult */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */

/**
 * Renders the Right `Inspector` drawer showing either selected node details, path-finding
 * controls, unresolved links, and neighbors, or the live graph summary, visual key, unresolved
 * links, and top hubs when no node is selected.
 * @param {{
 *   activePath?: GraphPathResult | null,
 *   container: HTMLElement,
 *   documentObject: Document,
 *   isPinned: (nodeId: string) => boolean,
 *   onClearPath?: () => void,
 *   onCopyInterlink: (node: GraphViewNode) => void,
 *   onCopyUnresolvedId?: (targetEntityId: string) => void,
 *   onFocusLocalNode: (node: GraphViewNode) => void,
 *   onOpenNode: (node: GraphViewNode, options: { newWindow: boolean }) => void,
 *   onSelectAndCenterNode: (nodeId: string) => void,
 *   onSetPathMode?: (mode: GraphPathMode) => void,
 *   onSetPathStart?: (nodeId: string) => void,
 *   onSetPathTarget?: (nodeId: string) => void,
 *   onTogglePinNode: (nodeId: string) => void,
 *   onUnpinAll?: () => void,
 *   pathMode?: GraphPathMode,
 *   pathStartNodeId?: string | null,
 *   pathTargetNodeId?: string | null,
 *   pinnedCount?: number,
 *   selectedNodeId: string | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   viewModel: GraphViewModel,
 *   windowState: GraphWindowState,
 * }} options Inspector dependencies.
 */
export function renderInspectorDrawer(options) {
    const {
        activePath = null,
        container,
        documentObject,
        isPinned,
        onClearPath,
        onCopyInterlink,
        onCopyUnresolvedId,
        onFocusLocalNode,
        onOpenNode,
        onSelectAndCenterNode,
        onSetPathMode,
        onSetPathStart,
        onSetPathTarget,
        onTogglePinNode,
        onUnpinAll,
        pathMode = "undirected",
        pathStartNodeId = null,
        pathTargetNodeId = null,
        pinnedCount = 0,
        selectedNodeId,
        ui = null,
        viewModel,
        windowState,
    } = options;

    const root = documentObject.createElement("div");
    root.className = "app-graph-drawer-body";

    const pathSection = buildPathFinderSection(documentObject, {
        activePath,
        onClearPath,
        onSelectAndCenterNode,
        onSetPathMode,
        pathMode,
        pathStartNodeId,
        pathTargetNodeId,
        viewModel,
    });

    const selectedNode =
        selectedNodeId !== null
            ? viewModel.nodeById.get(selectedNodeId) ??
              viewModel.snapshotNodeById.get(selectedNodeId) ??
              null
            : null;

    if (selectedNode === null) {
        if (pathSection !== null) {
            root.appendChild(pathSection);
        }
        renderSummaryInspector(
            root,
            documentObject,
            viewModel,
            windowState,
            onSelectAndCenterNode,
            pinnedCount,
            onUnpinAll,
            onOpenNode,
            onCopyUnresolvedId,
            ui
        );
        container.replaceChildren(root);
        return;
    }

    const headerSection = buildDrawerSection(documentObject, "Selected document");
    const titleElement = documentObject.createElement("div");
    titleElement.className = "app-graph-inspector-title";
    titleElement.textContent = selectedNode.displayLabel;
    headerSection.appendChild(titleElement);

    const badgeRow = documentObject.createElement("div");
    badgeRow.className = "app-graph-badge-row";
    badgeRow.appendChild(
        buildSwatchBadge(documentObject, selectedNode.directive, selectedNode.colorSlot)
    );
    if (selectedNode.isStub) {
        badgeRow.appendChild(buildToneBadge(documentObject, "Stub · 0 blocks", "warn"));
    }
    if (selectedNode.isOrphan) {
        badgeRow.appendChild(buildToneBadge(documentObject, "Orphan · 0 links", "muted"));
    }
    if (selectedNode.validationErrorCount > 0) {
        const label =
            selectedNode.validationErrorCount === 1
                ? "1 error"
                : `${selectedNode.validationErrorCount} errors`;
        badgeRow.appendChild(buildToneBadge(documentObject, label, "danger"));
    } else if (selectedNode.validationWarningCount > 0) {
        const label =
            selectedNode.validationWarningCount === 1
                ? "1 warning"
                : `${selectedNode.validationWarningCount} warnings`;
        badgeRow.appendChild(buildToneBadge(documentObject, label, "warn"));
    }
    if (selectedNode.isCenter) {
        badgeRow.appendChild(buildToneBadge(documentObject, "Center", "accent"));
    } else if (selectedNode.hopDistance !== null) {
        const hopLabel =
            selectedNode.hopDistance === 1 ? "1 hop" : `${selectedNode.hopDistance} hops`;
        badgeRow.appendChild(buildToneBadge(documentObject, hopLabel, "muted"));
    }
    headerSection.appendChild(badgeRow);

    /** @type {Array<UiKeyValueItem>} */
    const detailItems = [
        { label: "Path", mono: true, value: selectedNode.relativePath },
        { label: "Folder", value: selectedNode.folderDisplay },
    ];
    if (selectedNode.modified.length > 0) {
        detailItems.push({ label: "Modified", mono: true, value: selectedNode.modified });
    }
    detailItems.push(
        { label: "Blocks", tabular: true, value: String(selectedNode.blockCount) },
        {
            label: "Links",
            tabular: true,
            value: `${selectedNode.incomingLinkCount} in · ${selectedNode.outgoingLinkCount} out`,
        },
        { label: "Group", value: selectedNode.groupLabel }
    );
    if (selectedNode.tags.length > 0) {
        detailItems.push({
            label: "Tags",
            value: selectedNode.tags.map((tag) => `#${tag}`).join(", "),
        });
    }
    for (const [fieldName, values] of selectedNode.fieldValuesByName.entries()) {
        if (fieldName === "tags" || values.length === 0) {
            continue;
        }
        detailItems.push({ label: fieldName, value: values.join(", ") });
    }
    headerSection.appendChild(buildInspectorKeyValueList(documentObject, ui, detailItems));
    root.appendChild(headerSection);

    if (pathSection !== null) {
        root.appendChild(pathSection);
    }

    const actionsSection = buildDrawerSection(documentObject, "Actions");
    const actionColumn = documentObject.createElement("div");
    actionColumn.className = "app-graph-action-stack";

    const openButton = buildActionButton(documentObject, "Open document", () =>
        onOpenNode(selectedNode, { newWindow: false })
    );
    const openNewWindowButton = buildActionButton(documentObject, "Open in new window", () =>
        onOpenNode(selectedNode, { newWindow: true })
    );
    const focusLocalButton = buildActionButton(documentObject, "Focus local graph", () =>
        onFocusLocalNode(selectedNode)
    );
    const pinned = isPinned(selectedNode.id);
    const pinButton = buildActionButton(
        documentObject,
        pinned ? "Unpin position" : "Pin position",
        () => onTogglePinNode(selectedNode.id)
    );
    const copyLinkButton = buildActionButton(documentObject, "Copy interlink", () =>
        onCopyInterlink(selectedNode)
    );

    actionColumn.append(
        openButton,
        openNewWindowButton,
        focusLocalButton,
        pinButton,
        copyLinkButton
    );
    if (typeof onSetPathStart === "function") {
        actionColumn.appendChild(
            buildActionButton(documentObject, "Set path start", () =>
                onSetPathStart(selectedNode.id)
            )
        );
    }
    if (
        typeof onSetPathTarget === "function" &&
        pathStartNodeId !== null &&
        pathStartNodeId !== selectedNode.id
    ) {
        actionColumn.appendChild(
            buildActionButton(documentObject, "Find path to here", () =>
                onSetPathTarget(selectedNode.id)
            )
        );
    }
    actionsSection.appendChild(actionColumn);
    root.appendChild(actionsSection);

    const incomingNeighbors = viewModel.incomingById.get(selectedNode.id) ?? [];
    root.appendChild(
        buildNeighborListSection(
            documentObject,
            `Incoming links (${incomingNeighbors.length})`,
            incomingNeighbors,
            onSelectAndCenterNode,
            onOpenNode
        )
    );

    const outgoingNeighbors = viewModel.outgoingById.get(selectedNode.id) ?? [];
    root.appendChild(
        buildNeighborListSection(
            documentObject,
            `Outgoing links (${outgoingNeighbors.length})`,
            outgoingNeighbors,
            onSelectAndCenterNode,
            onOpenNode
        )
    );

    const nodeUnresolved = viewModel.unresolvedLinks.filter(
        (entry) => entry.sourceId === selectedNode.id
    );
    if (nodeUnresolved.length > 0) {
        root.appendChild(
            buildUnresolvedLinksSection(
                documentObject,
                `Unresolved links (${nodeUnresolved.length})`,
                nodeUnresolved,
                viewModel,
                onSelectAndCenterNode,
                onOpenNode,
                onCopyUnresolvedId
            )
        );
    }

    container.replaceChildren(root);
}

/**
 * Builds a compact `<dl>` metadata key-value list delegating to `ui.components.createKeyValueList`.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {ReadonlyArray<UiKeyValueItem>} items Key-value rows.
 * @returns {HTMLElement}
 */
function buildInspectorKeyValueList(documentObject, ui, items) {
    if (typeof ui?.components?.createKeyValueList === "function") {
        return ui.components.createKeyValueList(documentObject, {
            className: "app-graph-detail-list",
            compact: true,
            items,
        }).root;
    }
    const list = documentObject.createElement("dl");
    list.className = "app-graph-detail-list";
    for (const item of items) {
        const keyElement = documentObject.createElement("dt");
        keyElement.className = "app-graph-detail-key";
        keyElement.textContent = item.label;

        const valueElement = documentObject.createElement("dd");
        valueElement.className = "app-graph-detail-value";
        valueElement.textContent = String(item.value ?? "");

        list.append(keyElement, valueElement);
    }
    return list;
}

/**
 * Builds a full-width drawer action button.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Button text.
 * @param {() => void} onClick Click handler.
 * @returns {HTMLButtonElement}
 */
function buildActionButton(documentObject, label, onClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Creates a standard labeled section wrapper inside a `WindowShell` drawer.
 * @param {Document} documentObject DOM factory.
 * @param {string} title Section heading.
 * @returns {HTMLDivElement}
 */
function buildDrawerSection(documentObject, title) {
    const section = documentObject.createElement("div");
    section.className = "app-graph-drawer-section";

    const heading = documentObject.createElement("div");
    heading.className = "app-graph-drawer-heading";
    heading.textContent = title;

    section.appendChild(heading);
    return section;
}

/**
 * Builds a clickable incoming/outgoing neighbor list section for the Right `Inspector` drawer.
 * @param {Document} documentObject DOM factory.
 * @param {string} title Section title.
 * @param {ReadonlyArray<{ edge: LinkGraphEdge, neighbor: GraphViewNode }>} entries Neighbor list.
 * @param {(nodeId: string) => void} onSelectAndCenterNode Focus-in-graph callback.
 * @param {(node: GraphViewNode, options: { newWindow: boolean }) => void} onOpenNode Open callback.
 * @returns {HTMLElement}
 */
function buildNeighborListSection(
    documentObject,
    title,
    entries,
    onSelectAndCenterNode,
    onOpenNode
) {
    const section = buildDrawerSection(documentObject, title);
    if (entries.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "app-graph-drawer-hint";
        empty.textContent = "None in current snapshot.";
        section.appendChild(empty);
        return section;
    }

    const list = documentObject.createElement("div");
    list.className = "app-graph-neighbor-list";
    for (const { edge, neighbor } of entries) {
        const row = documentObject.createElement("div");
        row.className = "app-graph-neighbor-row";

        const focusButton = documentObject.createElement("button");
        focusButton.type = "button";
        focusButton.className = "app-graph-neighbor-btn";
        focusButton.addEventListener("click", () => onSelectAndCenterNode(neighbor.id));

        const swatch = documentObject.createElement("span");
        swatch.className = "app-graph-swatch";
        swatch.dataset.graphColor = neighbor.colorSlot;
        if (neighbor.isStub) {
            swatch.classList.add("is-stub");
        }

        const label = documentObject.createElement("span");
        label.className = "app-graph-neighbor-label";
        label.textContent = neighbor.displayLabel;

        const meta = documentObject.createElement("span");
        meta.className = "app-graph-count-pill";
        const kindTag =
            edge.hasInline && edge.hasFieldRef
                ? "mixed"
                : edge.hasFieldRef
                  ? "ref"
                  : "link";
        meta.textContent = edge.weight > 1 ? `${kindTag} ×${edge.weight}` : kindTag;

        focusButton.append(swatch, label, meta);

        const openButton = documentObject.createElement("button");
        openButton.type = "button";
        openButton.className = "btn btn-xs";
        openButton.textContent = "Open";
        openButton.setAttribute("aria-label", `Open ${neighbor.displayLabel}`);
        openButton.addEventListener("click", () => onOpenNode(neighbor, { newWindow: false }));

        row.append(focusButton, openButton);
        list.appendChild(row);
    }
    section.appendChild(list);
    return section;
}

/**
 * Builds a semantic swatch badge showing a directive or color group tag.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Text label.
 * @param {GraphColorSlot} colorSlot Color slot token.
 * @returns {HTMLSpanElement}
 */
function buildSwatchBadge(documentObject, label, colorSlot) {
    const badge = documentObject.createElement("span");
    badge.className = "app-graph-badge";

    const swatch = documentObject.createElement("span");
    swatch.className = "app-graph-swatch";
    swatch.dataset.graphColor = colorSlot;

    const text = documentObject.createElement("span");
    text.textContent = label;

    badge.append(swatch, text);
    return badge;
}

/**
 * Builds the shortest-path inspector panel when a path start or active path is set.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   activePath: GraphPathResult | null,
 *   onClearPath?: () => void,
 *   onSelectAndCenterNode: (nodeId: string) => void,
 *   onSetPathMode?: (mode: GraphPathMode) => void,
 *   pathMode: GraphPathMode,
 *   pathStartNodeId: string | null,
 *   pathTargetNodeId: string | null,
 *   viewModel: GraphViewModel,
 * }} config Path state config.
 * @returns {HTMLDivElement | null}
 */
function buildPathFinderSection(documentObject, config) {
    const {
        activePath,
        onClearPath,
        onSelectAndCenterNode,
        onSetPathMode,
        pathMode,
        pathStartNodeId,
        pathTargetNodeId,
        viewModel,
    } = config;
    if (pathStartNodeId === null && activePath === null) {
        return null;
    }

    const section = buildDrawerSection(documentObject, "Path finder");
    const startNode =
        pathStartNodeId !== null ? viewModel.snapshotNodeById.get(pathStartNodeId) ?? null : null;
    const targetNode =
        pathTargetNodeId !== null ? viewModel.snapshotNodeById.get(pathTargetNodeId) ?? null : null;

    const modeRow = documentObject.createElement("div");
    modeRow.className = "app-graph-path-controls";
    if (typeof onSetPathMode === "function") {
        const undirectedBtn = documentObject.createElement("button");
        undirectedBtn.type = "button";
        undirectedBtn.className = "btn btn-xs";
        undirectedBtn.textContent = "Undirected";
        undirectedBtn.setAttribute("aria-pressed", String(pathMode === "undirected"));
        undirectedBtn.addEventListener("click", () => onSetPathMode("undirected"));

        const directedBtn = documentObject.createElement("button");
        directedBtn.type = "button";
        directedBtn.className = "btn btn-xs";
        directedBtn.textContent = "Directed";
        directedBtn.setAttribute("aria-pressed", String(pathMode === "directed"));
        directedBtn.addEventListener("click", () => onSetPathMode("directed"));

        modeRow.append(undirectedBtn, directedBtn);
    }
    if (typeof onClearPath === "function") {
        const clearBtn = documentObject.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "btn btn-xs";
        clearBtn.textContent = "Clear path";
        clearBtn.addEventListener("click", onClearPath);
        modeRow.appendChild(clearBtn);
    }
    section.appendChild(modeRow);

    const statusLine = documentObject.createElement("p");
    statusLine.className = "app-graph-drawer-hint";
    if (activePath !== null) {
        const hopLabel = activePath.hops === 1 ? "1 hop" : `${activePath.hops} hops`;
        statusLine.textContent = `Shortest ${activePath.mode} path (${hopLabel}):`;
    } else if (pathStartNodeId !== null && pathTargetNodeId !== null) {
        statusLine.textContent = `No ${pathMode} path found between ${startNode?.displayLabel ?? pathStartNodeId} and ${targetNode?.displayLabel ?? pathTargetNodeId} in the current view.`;
    } else {
        statusLine.textContent = `Start: ${startNode?.displayLabel ?? pathStartNodeId}. Select another node and choose "Find path to here".`;
    }
    section.appendChild(statusLine);

    if (activePath !== null && activePath.nodeIds.length > 0) {
        const sequenceList = documentObject.createElement("div");
        sequenceList.className = "app-graph-neighbor-list";
        for (let stepIndex = 0; stepIndex < activePath.nodeIds.length; stepIndex += 1) {
            const nodeId = activePath.nodeIds[stepIndex];
            const stepNode = viewModel.nodeById.get(nodeId) ?? viewModel.snapshotNodeById.get(nodeId);
            const button = documentObject.createElement("button");
            button.type = "button";
            button.className = "app-graph-neighbor-btn";
            button.addEventListener("click", () => onSelectAndCenterNode(nodeId));

            const stepBadge = documentObject.createElement("span");
            stepBadge.className = "app-graph-count-pill";
            stepBadge.textContent = String(stepIndex);

            const label = documentObject.createElement("span");
            label.className = "app-graph-neighbor-label";
            label.textContent = stepNode ? stepNode.displayLabel : nodeId;

            button.append(stepBadge, label);
            sequenceList.appendChild(button);
        }
        section.appendChild(sequenceList);
    }

    return section;
}

/**
 * Builds the clickable unresolved-links inspection section.
 * @param {Document} documentObject DOM factory.
 * @param {string} title Section title.
 * @param {ReadonlyArray<GraphUnresolvedLinkView>} entries Unresolved link records.
 * @param {GraphViewModel} viewModel Active view model.
 * @param {(nodeId: string) => void} onSelectAndCenterNode Focus source node callback.
 * @param {(node: GraphViewNode, options: { newWindow: boolean }) => void} onOpenNode Open source document callback.
 * @param {((targetEntityId: string) => void) | undefined} onCopyUnresolvedId Copy target ID callback.
 * @returns {HTMLDivElement}
 */
function buildUnresolvedLinksSection(
    documentObject,
    title,
    entries,
    viewModel,
    onSelectAndCenterNode,
    onOpenNode,
    onCopyUnresolvedId
) {
    const section = buildDrawerSection(documentObject, title);
    const list = documentObject.createElement("div");
    list.className = "app-graph-neighbor-list";
    for (const entry of entries.slice(0, 24)) {
        const row = documentObject.createElement("div");
        row.className = "app-graph-neighbor-row";

        const focusButton = documentObject.createElement("button");
        focusButton.type = "button";
        focusButton.className = "app-graph-neighbor-btn";
        focusButton.title = `${entry.sourceLabel} -> [[${entry.targetEntityId}]]`;
        focusButton.addEventListener("click", () => onSelectAndCenterNode(entry.sourceId));

        const label = documentObject.createElement("span");
        label.className = "app-graph-neighbor-label";
        label.textContent = `${entry.sourceLabel} -> ${entry.targetEntityId}`;

        const meta = documentObject.createElement("span");
        meta.className = "app-graph-count-pill";
        meta.textContent = entry.count > 1 ? `×${entry.count}` : "missing";

        focusButton.append(label, meta);
        row.appendChild(focusButton);

        const sourceNode = viewModel.snapshotNodeById.get(entry.sourceId) ?? null;
        if (sourceNode) {
            const openButton = documentObject.createElement("button");
            openButton.type = "button";
            openButton.className = "btn btn-xs";
            openButton.textContent = "Open";
            openButton.setAttribute("aria-label", `Open ${sourceNode.displayLabel}`);
            openButton.addEventListener("click", () =>
                onOpenNode(sourceNode, { newWindow: false })
            );
            row.appendChild(openButton);
        } else if (typeof onCopyUnresolvedId === "function") {
            const copyBtn = documentObject.createElement("button");
            copyBtn.type = "button";
            copyBtn.className = "btn btn-xs";
            copyBtn.textContent = "Copy";
            copyBtn.addEventListener("click", () => onCopyUnresolvedId(entry.targetEntityId));
            row.appendChild(copyBtn);
        }

        list.appendChild(row);
    }
    section.appendChild(list);
    return section;
}

/**
 * Builds a semantic status badge (`danger`, `warn`, `accent`, or `muted`).
 * @param {Document} documentObject DOM factory.
 * @param {string} label Badge copy.
 * @param {"accent" | "danger" | "muted" | "warn"} tone Visual tone.
 * @returns {HTMLSpanElement}
 */
function buildToneBadge(documentObject, label, tone) {
    const badge = documentObject.createElement("span");
    badge.className = `app-graph-badge is-${tone}`;
    badge.textContent = label;
    return badge;
}

/**
 * Renders the default graph summary, visual key, unresolved links, and top connected hubs in the
 * Right drawer.
 */
function renderSummaryInspector(
    root,
    documentObject,
    viewModel,
    windowState,
    onSelectAndCenterNode,
    pinnedCount = 0,
    onUnpinAll = undefined,
    onOpenNode = undefined,
    onCopyUnresolvedId = undefined,
    ui = null
) {
    const summarySection = buildDrawerSection(
        documentObject,
        windowState.mode === "local"
            ? `Local ${windowState.localHops}-hop neighborhood`
            : "Global vault graph"
    );

    /** @type {Array<UiKeyValueItem>} */
    const metricItems = [
        {
            label: "Visible nodes",
            tabular: true,
            value: `${viewModel.nodes.length} / ${viewModel.facets.totalNodeCount}`,
        },
        {
            label: "Visible edges",
            tabular: true,
            value: `${viewModel.edges.length} / ${viewModel.facets.totalEdgeCount}`,
        },
        {
            label: "Stubs (0 blocks)",
            tabular: true,
            value: `${viewModel.visibleStubCount} / ${viewModel.facets.stubCount}`,
        },
        {
            label: "Orphans (0 links)",
            tabular: true,
            value: `${viewModel.visibleOrphanCount} / ${viewModel.facets.orphanCount}`,
        },
        {
            label: "Components",
            tabular: true,
            value: String(viewModel.connectedComponentCount),
        },
    ];
    if (viewModel.facets.invalidCount > 0) {
        metricItems.push({
            label: "Validation errors",
            tabular: true,
            tone: "danger",
            value: String(viewModel.facets.invalidCount),
        });
    }
    if (viewModel.facets.unresolvedLinkCount > 0) {
        metricItems.push({
            label: "Unresolved links",
            tabular: true,
            tone: "warn",
            value: String(viewModel.facets.unresolvedLinkCount),
        });
    }
    if (pinnedCount > 0) {
        metricItems.push({
            label: "Pinned nodes",
            tabular: true,
            value: String(pinnedCount),
        });
    }
    summarySection.appendChild(buildInspectorKeyValueList(documentObject, ui, metricItems));
    if (pinnedCount > 0 && typeof onUnpinAll === "function") {
        summarySection.appendChild(
            buildActionButton(documentObject, `Unpin all (${pinnedCount})`, onUnpinAll)
        );
    }
    root.appendChild(summarySection);

    const keySection = buildDrawerSection(documentObject, "Visual encoding");
    const keyList = documentObject.createElement("div");
    keyList.className = "app-graph-visual-key-list";
    const keyEntries = [
        ["solid-circle", "Populated document (size scales with link degree)"],
        ["dashed-circle", "Stub document (block count is 0)"],
        ["diamond", "Orphan document (0 resolved links)"],
        ["dashed-diamond", "Orphan stub (0 blocks and 0 links)"],
    ];
    for (const [markerClass, description] of keyEntries) {
        const row = documentObject.createElement("div");
        row.className = "app-graph-visual-key-row";

        const marker = documentObject.createElement("span");
        marker.className = `app-graph-shape-marker is-${markerClass}`;

        const copy = documentObject.createElement("span");
        copy.className = "app-graph-drawer-hint";
        copy.textContent = description;

        row.append(marker, copy);
        keyList.appendChild(row);
    }
    keySection.appendChild(keyList);
    root.appendChild(keySection);

    const hubsSection = buildDrawerSection(documentObject, "Top connected documents");
    if (viewModel.topHubs.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "app-graph-drawer-hint";
        empty.textContent = "No connected documents in the current view.";
        hubsSection.appendChild(empty);
    } else {
        const hubList = documentObject.createElement("div");
        hubList.className = "app-graph-neighbor-list";
        for (const hub of viewModel.topHubs) {
            const button = documentObject.createElement("button");
            button.type = "button";
            button.className = "app-graph-neighbor-btn";
            button.addEventListener("click", () => onSelectAndCenterNode(hub.id));

            const swatch = documentObject.createElement("span");
            swatch.className = "app-graph-swatch";
            swatch.dataset.graphColor = hub.colorSlot;
            if (hub.isStub) {
                swatch.classList.add("is-stub");
            }

            const label = documentObject.createElement("span");
            label.className = "app-graph-neighbor-label";
            label.textContent = hub.displayLabel;

            const count = documentObject.createElement("span");
            count.className = "app-graph-count-pill";
            count.textContent = `${hub.degree}`;

            button.append(swatch, label, count);
            hubList.appendChild(button);
        }
        hubsSection.appendChild(hubList);
    }
    root.appendChild(hubsSection);

    if (viewModel.unresolvedLinks.length > 0 && typeof onOpenNode === "function") {
        root.appendChild(
            buildUnresolvedLinksSection(
                documentObject,
                `Unresolved links (${viewModel.unresolvedLinks.length})`,
                viewModel.unresolvedLinks,
                viewModel,
                onSelectAndCenterNode,
                onOpenNode,
                onCopyUnresolvedId
            )
        );
    }
}
