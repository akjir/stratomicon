// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Right `Inspector` `WindowShell` drawer renderer for the optional Core `app-graph`
 * plugin. Displays live graph metrics, visual encoding key, and top hubs when idle, or full
 * selected document metadata, stub/orphan badges, quick actions, and clickable neighbor lists.
 */

/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */

/**
 * Renders the Right `Inspector` drawer showing either selected node details and neighbors
 * or the live graph summary, visual key, and top hubs when no node is selected.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   isPinned: (nodeId: string) => boolean,
 *   onCopyInterlink: (node: GraphViewNode) => void,
 *   onFocusLocalNode: (node: GraphViewNode) => void,
 *   onOpenNode: (node: GraphViewNode, options: { newWindow: boolean }) => void,
 *   onSelectAndCenterNode: (nodeId: string) => void,
 *   onTogglePinNode: (nodeId: string) => void,
 *   onUnpinAll?: () => void,
 *   pinnedCount?: number,
 *   selectedNodeId: string | null,
 *   viewModel: GraphViewModel,
 *   windowState: GraphWindowState,
 * }} options Inspector dependencies.
 */
export function renderInspectorDrawer(options) {
    const {
        container,
        documentObject,
        isPinned,
        onCopyInterlink,
        onFocusLocalNode,
        onOpenNode,
        onSelectAndCenterNode,
        onTogglePinNode,
        onUnpinAll,
        pinnedCount = 0,
        selectedNodeId,
        viewModel,
        windowState,
    } = options;

    const root = documentObject.createElement("div");
    root.className = "app-graph-drawer-body";

    const selectedNode =
        selectedNodeId !== null
            ? viewModel.nodeById.get(selectedNodeId) ??
              viewModel.snapshotNodeById.get(selectedNodeId) ??
              null
            : null;

    if (selectedNode === null) {
        renderSummaryInspector(
            root,
            documentObject,
            viewModel,
            windowState,
            onSelectAndCenterNode,
            pinnedCount,
            onUnpinAll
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
    if (selectedNode.isCenter) {
        badgeRow.appendChild(buildToneBadge(documentObject, "Center", "accent"));
    } else if (selectedNode.hopDistance !== null) {
        const hopLabel =
            selectedNode.hopDistance === 1 ? "1 hop" : `${selectedNode.hopDistance} hops`;
        badgeRow.appendChild(buildToneBadge(documentObject, hopLabel, "muted"));
    }
    headerSection.appendChild(badgeRow);

    const detailsList = documentObject.createElement("dl");
    detailsList.className = "app-graph-detail-list";
    appendDetailPair(documentObject, detailsList, "Path", selectedNode.relativePath);
    appendDetailPair(documentObject, detailsList, "Folder", selectedNode.folderDisplay);
    appendDetailPair(documentObject, detailsList, "Blocks", String(selectedNode.blockCount));
    appendDetailPair(
        documentObject,
        detailsList,
        "Links",
        `${selectedNode.incomingLinkCount} in · ${selectedNode.outgoingLinkCount} out`
    );
    appendDetailPair(documentObject, detailsList, "Group", selectedNode.groupLabel);
    if (selectedNode.tags.length > 0) {
        appendDetailPair(
            documentObject,
            detailsList,
            "Tags",
            selectedNode.tags.map((tag) => `#${tag}`).join(", ")
        );
    }
    headerSection.appendChild(detailsList);
    root.appendChild(headerSection);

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

    container.replaceChildren(root);
}

/**
 * Appends one `<dt>/<dd>` pair to a metadata definition list.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLDListElement} list Target `<dl>`.
 * @param {string} label Key label.
 * @param {string} value Value string.
 */
function appendDetailPair(documentObject, list, label, value) {
    const keyElement = documentObject.createElement("dt");
    keyElement.className = "app-graph-detail-key";
    keyElement.textContent = label;

    const valueElement = documentObject.createElement("dd");
    valueElement.className = "app-graph-detail-value";
    valueElement.textContent = value;

    list.append(keyElement, valueElement);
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
 * Builds a semantic status badge (`warn`, `accent`, or `muted`).
 * @param {Document} documentObject DOM factory.
 * @param {string} label Badge copy.
 * @param {"accent" | "muted" | "warn"} tone Visual tone.
 * @returns {HTMLSpanElement}
 */
function buildToneBadge(documentObject, label, tone) {
    const badge = documentObject.createElement("span");
    badge.className = `app-graph-badge is-${tone}`;
    badge.textContent = label;
    return badge;
}

/**
 * Renders the default graph summary, visual key, and top connected hubs in the Right drawer.
 * @param {HTMLElement} root Drawer body element.
 * @param {Document} documentObject DOM factory.
 * @param {GraphViewModel} viewModel Current view model.
 * @param {GraphWindowState} windowState Active window state.
 * @param {(nodeId: string) => void} onSelectAndCenterNode Hub selection callback.
 */
function renderSummaryInspector(
    root,
    documentObject,
    viewModel,
    windowState,
    onSelectAndCenterNode,
    pinnedCount = 0,
    onUnpinAll = undefined
) {
    const summarySection = buildDrawerSection(
        documentObject,
        windowState.mode === "local"
            ? `Local ${windowState.localHops}-hop neighborhood`
            : "Global vault graph"
    );

    const metricsList = documentObject.createElement("dl");
    metricsList.className = "app-graph-detail-list";
    appendDetailPair(
        documentObject,
        metricsList,
        "Visible nodes",
        `${viewModel.nodes.length} / ${viewModel.facets.totalNodeCount}`
    );
    appendDetailPair(
        documentObject,
        metricsList,
        "Visible edges",
        `${viewModel.edges.length} / ${viewModel.facets.totalEdgeCount}`
    );
    appendDetailPair(
        documentObject,
        metricsList,
        "Stubs (0 blocks)",
        `${viewModel.visibleStubCount} / ${viewModel.facets.stubCount}`
    );
    appendDetailPair(
        documentObject,
        metricsList,
        "Orphans (0 links)",
        `${viewModel.visibleOrphanCount} / ${viewModel.facets.orphanCount}`
    );
    appendDetailPair(
        documentObject,
        metricsList,
        "Components",
        String(viewModel.connectedComponentCount)
    );
    if (viewModel.facets.unresolvedLinkCount > 0) {
        appendDetailPair(
            documentObject,
            metricsList,
            "Unresolved links",
            String(viewModel.facets.unresolvedLinkCount)
        );
    }
    if (pinnedCount > 0) {
        appendDetailPair(documentObject, metricsList, "Pinned nodes", String(pinnedCount));
    }
    summarySection.appendChild(metricsList);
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
}
