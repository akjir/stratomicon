// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `WindowShell` drawer renderers for the optional Core `app-graph` plugin:
 * - Left `Filters & groups` drawer (search, stub/orphan/link toggles, color-by strategy,
 *   interactive legend, custom directive/tag/folder/stub/orphan color & filter group rules,
 *   and quick facet selectors).
 * - Right `Inspector` drawer (graph summary & top hubs when idle; selected node details,
 *   stub/orphan status badges, actions, and clickable incoming/outgoing neighbor lists).
 */

import {
    MAX_COLOR_GROUPS,
    ROOT_FOLDER_SENTINEL,
    hasActiveGraphFilters,
} from "./graph_model.js";
import { GRAPH_COLOR_SLOT_LABELS, GRAPH_COLOR_SLOTS } from "./graph_theme.js";

/** @typedef {import("./graph_model.js").GraphColorByMode} GraphColorByMode */
/** @typedef {import("./graph_model.js").GraphColorGroupRule} GraphColorGroupRule */
/** @typedef {import("./graph_model.js").GraphGroupCriterion} GraphGroupCriterion */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_model.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */

/** @type {ReadonlyArray<readonly [GraphColorByMode, string]>} */
const COLOR_BY_OPTIONS = Object.freeze([
    ["custom", "Neutral (custom groups)"],
    ["directive", "Directive"],
    ["tag", "Tag"],
    ["folder", "Folder"],
]);

/** @type {ReadonlyArray<readonly [GraphGroupCriterion, string]>} */
const GROUP_CRITERION_OPTIONS = Object.freeze([
    ["directive", "Directive"],
    ["tag", "Tag prefix"],
    ["folder", "Folder path"],
    ["stub", "Stub (0 blocks)"],
    ["orphan", "Orphan (0 links)"],
]);

/**
 * Renders the Left `Filters & groups` drawer inside an `app-graph:graph` window.
 * @param {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   onAddColorGroup: (draft: { colorToken: GraphColorSlot, kind: GraphGroupCriterion, value: string }) => void,
 *   onCycleGroupColor: (groupId: string) => void,
 *   onLegendClick: (item: import("./graph_model.js").GraphLegendItem) => void,
 *   onPatchState: (patch: Partial<GraphWindowState>) => void,
 *   onRemoveColorGroup: (groupId: string) => void,
 *   onResetFilters: () => void,
 *   onToggleGroupSolo: (groupId: string) => void,
 *   onToggleGroupVisibility: (groupId: string) => void,
 *   viewModel: GraphViewModel,
 *   windowState: GraphWindowState,
 * }} options Drawer rendering dependencies.
 */
export function renderFiltersAndGroupsDrawer(options) {
    const {
        container,
        documentObject,
        onAddColorGroup,
        onCycleGroupColor,
        onLegendClick,
        onPatchState,
        onRemoveColorGroup,
        onResetFilters,
        onToggleGroupSolo,
        onToggleGroupVisibility,
        viewModel,
        windowState,
    } = options;

    let root = /** @type {HTMLDivElement | null} */ (
        Array.from(container.children ?? []).find(
            (child) => child.className === "app-graph-drawer-body"
        ) ?? null
    );
    /** @type {HTMLDivElement | null} */
    let dynamicHost = null;
    /** @type {HTMLInputElement | null} */
    let searchInput = null;

    if (root !== null) {
        dynamicHost = /** @type {HTMLDivElement | null} */ (
            Array.from(root.children ?? []).find(
                (child) => child.className === "app-graph-drawer-dynamic"
            ) ?? null
        );
        const searchSection = Array.from(root.children ?? []).find(
            (child) => child.className === "app-graph-drawer-section app-graph-search-section"
        );
        searchInput = /** @type {HTMLInputElement | null} */ (
            searchSection
                ? Array.from(searchSection.children ?? []).find(
                      (child) => child.tagName === "INPUT"
                  ) ?? null
                : null
        );
    }

    if (root === null || dynamicHost === null || searchInput === null) {
        root = documentObject.createElement("div");
        root.className = "app-graph-drawer-body";

        const builtSearch = buildSearchSection(documentObject, windowState, onPatchState);
        searchInput = builtSearch.input;

        dynamicHost = documentObject.createElement("div");
        dynamicHost.className = "app-graph-drawer-dynamic";

        root.append(builtSearch.section, dynamicHost);
        container.replaceChildren(root);
    } else if (searchInput.value !== windowState.searchQuery) {
        searchInput.value = windowState.searchQuery;
    }

    /** @type {Array<HTMLElement>} */
    const dynamicChildren = [
        buildVisibilityTogglesSection(documentObject, viewModel, windowState, onPatchState),
        buildFacetFiltersSection(documentObject, viewModel, windowState, onPatchState),
        buildColorByAndLegendSection(
            documentObject,
            viewModel,
            windowState,
            onPatchState,
            onLegendClick
        ),
        buildCustomGroupsSection(documentObject, {
            onAddColorGroup,
            onCycleGroupColor,
            onRemoveColorGroup,
            onToggleGroupSolo,
            onToggleGroupVisibility,
            viewModel,
            windowState,
        }),
    ];

    if (hasActiveGraphFilters(windowState)) {
        const resetButton = documentObject.createElement("button");
        resetButton.type = "button";
        resetButton.className = "btn btn-sm app-graph-reset-btn";
        resetButton.textContent = "Reset filters";
        resetButton.addEventListener("click", () => onResetFilters());
        dynamicChildren.push(resetButton);
    }

    dynamicHost.replaceChildren(...dynamicChildren);
}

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
        renderSummaryInspector(root, documentObject, viewModel, windowState, onSelectAndCenterNode);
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
    badgeRow.appendChild(buildSwatchBadge(documentObject, selectedNode.directive, selectedNode.colorSlot));
    if (selectedNode.isStub) {
        badgeRow.appendChild(buildToneBadge(documentObject, "Stub · 0 blocks", "warn"));
    }
    if (selectedNode.isOrphan) {
        badgeRow.appendChild(buildToneBadge(documentObject, "Orphan · 0 links", "muted"));
    }
    if (selectedNode.isCenter) {
        badgeRow.appendChild(buildToneBadge(documentObject, "Center", "accent"));
    } else if (selectedNode.hopDistance !== null) {
        const hopLabel = selectedNode.hopDistance === 1 ? "1 hop" : `${selectedNode.hopDistance} hops`;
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
    button.className = "btn btn-sm";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Builds the Color-by selector and interactive Legend section in the Left drawer.
 * @param {Document} documentObject DOM factory.
 * @param {GraphViewModel} viewModel Current view model.
 * @param {GraphWindowState} windowState Active window state.
 * @param {(patch: Partial<GraphWindowState>) => void} onPatchState State patch callback.
 * @param {(item: import("./graph_model.js").GraphLegendItem) => void} onLegendClick Legend click handler.
 * @returns {HTMLElement}
 */
function buildColorByAndLegendSection(
    documentObject,
    viewModel,
    windowState,
    onPatchState,
    onLegendClick
) {
    const section = buildDrawerSection(documentObject, "Color by");

    const colorBySelect = documentObject.createElement("select");
    colorBySelect.className = "select-input app-graph-drawer-select";
    colorBySelect.setAttribute("aria-label", "Color nodes by");
    for (const [value, label] of COLOR_BY_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = label;
        colorBySelect.appendChild(option);
    }
    colorBySelect.value = windowState.colorBy;
    colorBySelect.addEventListener("change", () => {
        onPatchState({ colorBy: /** @type {GraphColorByMode} */ (colorBySelect.value) });
    });
    section.appendChild(colorBySelect);

    if (viewModel.legend.length > 0) {
        const legendList = documentObject.createElement("div");
        legendList.className = "app-graph-legend-list";
        for (const item of viewModel.legend.slice(0, 16)) {
            const rowButton = documentObject.createElement("button");
            rowButton.type = "button";
            rowButton.className = "app-graph-legend-item";
            rowButton.dataset.graphColor = item.colorSlot;
            if (!item.visible) {
                rowButton.classList.add("is-muted");
            }
            if (isLegendItemActiveFilter(item, windowState)) {
                rowButton.classList.add("is-active");
            }

            const swatch = documentObject.createElement("span");
            swatch.className = "app-graph-swatch";
            swatch.dataset.graphColor = item.colorSlot;

            const label = documentObject.createElement("span");
            label.className = "app-graph-legend-label";
            label.textContent = item.label;

            const count = documentObject.createElement("span");
            count.className = "app-graph-count-pill";
            count.textContent = String(item.count);

            rowButton.append(swatch, label, count);
            rowButton.addEventListener("click", () => onLegendClick(item));
            legendList.appendChild(rowButton);
        }
        section.appendChild(legendList);
    }

    return section;
}

/**
 * Builds the Custom color & filter groups manager and inline rule builder in the Left drawer.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   onAddColorGroup: (draft: { colorToken: GraphColorSlot, kind: GraphGroupCriterion, value: string }) => void,
 *   onCycleGroupColor: (groupId: string) => void,
 *   onRemoveColorGroup: (groupId: string) => void,
 *   onToggleGroupSolo: (groupId: string) => void,
 *   onToggleGroupVisibility: (groupId: string) => void,
 *   viewModel: GraphViewModel,
 *   windowState: GraphWindowState,
 * }} options Group section dependencies.
 * @returns {HTMLElement}
 */
function buildCustomGroupsSection(documentObject, options) {
    const {
        onAddColorGroup,
        onCycleGroupColor,
        onRemoveColorGroup,
        onToggleGroupSolo,
        onToggleGroupVisibility,
        viewModel,
        windowState,
    } = options;

    const section = buildDrawerSection(documentObject, "Color and filter groups");

    if (windowState.colorGroups.length === 0) {
        const emptyHint = documentObject.createElement("p");
        emptyHint.className = "app-graph-drawer-hint";
        emptyHint.textContent =
            "Add rules to color or filter documents by directive, tag, folder, stub, or orphan status.";
        section.appendChild(emptyHint);
    } else {
        const list = documentObject.createElement("div");
        list.className = "app-graph-group-list";
        for (const rule of windowState.colorGroups) {
            const row = documentObject.createElement("div");
            row.className = "app-graph-group-row";
            if (!rule.visible) {
                row.classList.add("is-hidden-group");
            }
            if (windowState.soloGroupId === rule.id) {
                row.classList.add("is-solo-group");
            }

            const swatchButton = documentObject.createElement("button");
            swatchButton.type = "button";
            swatchButton.className = "app-graph-swatch-btn";
            swatchButton.dataset.graphColor = rule.colorToken;
            swatchButton.title = "Cycle group color";
            swatchButton.setAttribute("aria-label", `Cycle color for ${rule.label}`);
            swatchButton.addEventListener("click", () => onCycleGroupColor(rule.id));

            const labelSpan = documentObject.createElement("span");
            labelSpan.className = "app-graph-group-label";
            labelSpan.textContent = rule.label;

            const matchCount = documentObject.createElement("span");
            matchCount.className = "app-graph-count-pill";
            matchCount.textContent = String(viewModel.groupMatchCounts.get(rule.id) ?? 0);

            const visibilityButton = documentObject.createElement("button");
            visibilityButton.type = "button";
            visibilityButton.className = "btn btn-xs";
            visibilityButton.textContent = rule.visible ? "Hide" : "Show";
            visibilityButton.setAttribute("aria-pressed", String(!rule.visible));
            visibilityButton.addEventListener("click", () => onToggleGroupVisibility(rule.id));

            const soloButton = documentObject.createElement("button");
            soloButton.type = "button";
            soloButton.className = "btn btn-xs";
            const isSolo = windowState.soloGroupId === rule.id;
            soloButton.textContent = isSolo ? "Unsolo" : "Solo";
            soloButton.setAttribute("aria-pressed", String(isSolo));
            soloButton.addEventListener("click", () => onToggleGroupSolo(rule.id));

            const removeButton = documentObject.createElement("button");
            removeButton.type = "button";
            removeButton.className = "btn btn-xs";
            removeButton.textContent = "Remove";
            removeButton.setAttribute("aria-label", `Remove group ${rule.label}`);
            removeButton.addEventListener("click", () => onRemoveColorGroup(rule.id));

            row.append(
                swatchButton,
                labelSpan,
                matchCount,
                visibilityButton,
                soloButton,
                removeButton
            );
            list.appendChild(row);
        }
        section.appendChild(list);
    }

    if (windowState.colorGroups.length < MAX_COLOR_GROUPS) {
        const builder = documentObject.createElement("form");
        builder.className = "app-graph-group-builder";

        const criterionSelect = documentObject.createElement("select");
        criterionSelect.className = "select-input app-graph-drawer-select";
        criterionSelect.setAttribute("aria-label", "Group criterion");
        for (const [value, label] of GROUP_CRITERION_OPTIONS) {
            const option = documentObject.createElement("option");
            option.value = value;
            option.textContent = label;
            criterionSelect.appendChild(option);
        }

        const valueInput = documentObject.createElement("input");
        valueInput.type = "text";
        valueInput.className = "text-input app-graph-drawer-input";
        valueInput.setAttribute("aria-label", "Group match value");

        const colorSelect = documentObject.createElement("select");
        colorSelect.className = "select-input app-graph-drawer-select";
        colorSelect.setAttribute("aria-label", "Group color");
        for (const slot of GRAPH_COLOR_SLOTS) {
            const option = documentObject.createElement("option");
            option.value = slot;
            option.textContent = GRAPH_COLOR_SLOT_LABELS[slot];
            colorSelect.appendChild(option);
        }
        colorSelect.value =
            GRAPH_COLOR_SLOTS[windowState.colorGroups.length % GRAPH_COLOR_SLOTS.length];

        const syncCriterionInput = () => {
            const kind = /** @type {GraphGroupCriterion} */ (criterionSelect.value);
            const needsValue = kind !== "stub" && kind !== "orphan";
            valueInput.hidden = !needsValue;
            valueInput.required = needsValue;
            if (kind === "directive") {
                valueInput.placeholder =
                    viewModel.facets.directives[0]?.key ?? "document";
            } else if (kind === "tag") {
                valueInput.placeholder =
                    viewModel.facets.tags[0]?.label ?? "project/alpha";
            } else if (kind === "folder") {
                valueInput.placeholder =
                    viewModel.facets.folders.find((item) => item.key !== ROOT_FOLDER_SENTINEL)
                        ?.label ?? "notes";
            } else {
                valueInput.placeholder = "";
                valueInput.value = "";
            }
        };
        criterionSelect.addEventListener("change", syncCriterionInput);
        syncCriterionInput();

        const addButton = documentObject.createElement("button");
        addButton.type = "submit";
        addButton.className = "btn btn-sm";
        addButton.textContent = "Add group";

        builder.addEventListener("submit", (event) => {
            event.preventDefault();
            const kind = /** @type {GraphGroupCriterion} */ (criterionSelect.value);
            const rawValue = valueInput.value.trim();
            if ((kind === "directive" || kind === "tag" || kind === "folder") && rawValue.length === 0) {
                return;
            }
            onAddColorGroup({
                colorToken: /** @type {GraphColorSlot} */ (colorSelect.value),
                kind,
                value: rawValue,
            });
        });

        builder.append(criterionSelect, valueInput, colorSelect, addButton);
        section.appendChild(builder);
    }

    return section;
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
 * Builds the Directive, Tag, and Folder quick facet filter selectors in the Left drawer.
 * @param {Document} documentObject DOM factory.
 * @param {GraphViewModel} viewModel Current view model.
 * @param {GraphWindowState} windowState Active window state.
 * @param {(patch: Partial<GraphWindowState>) => void} onPatchState State patch callback.
 * @returns {HTMLElement}
 */
function buildFacetFiltersSection(documentObject, viewModel, windowState, onPatchState) {
    const section = buildDrawerSection(documentObject, "Facet filters");

    const directiveSelect = buildFacetSelect(documentObject, {
        allLabel: "All directives",
        ariaLabel: "Filter by directive",
        items: viewModel.facets.directives,
        selectedValue: windowState.directiveFilter ?? "",
        useLabelAsValue: false,
    });
    directiveSelect.addEventListener("change", () => {
        onPatchState({
            directiveFilter: directiveSelect.value.length > 0 ? directiveSelect.value : null,
        });
    });

    const tagSelect = buildFacetSelect(documentObject, {
        allLabel: "All tags",
        ariaLabel: "Filter by tag",
        items: viewModel.facets.tags.map((item) => ({
            count: item.count,
            key: item.label,
            label: `#${item.label}`,
        })),
        selectedValue: windowState.tagFilter ?? "",
        useLabelAsValue: false,
    });
    tagSelect.addEventListener("change", () => {
        onPatchState({
            tagFilter: tagSelect.value.length > 0 ? tagSelect.value : null,
        });
    });

    const folderSelect = buildFacetSelect(documentObject, {
        allLabel: "All folders",
        ariaLabel: "Filter by folder",
        items: viewModel.facets.folders.map((item) => ({
            count: item.count,
            key: item.key === ROOT_FOLDER_SENTINEL ? ROOT_FOLDER_SENTINEL : item.label,
            label: item.label,
        })),
        selectedValue: windowState.folderFilter ?? "",
        useLabelAsValue: false,
    });
    folderSelect.addEventListener("change", () => {
        onPatchState({
            folderFilter: folderSelect.value.length > 0 ? folderSelect.value : null,
        });
    });

    section.append(directiveSelect, tagSelect, folderSelect);
    return section;
}

/**
 * Builds one `<select>` dropdown populated with facet items and tabular counts.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   allLabel: string,
 *   ariaLabel: string,
 *   items: ReadonlyArray<import("./graph_model.js").GraphFacetItem>,
 *   selectedValue: string,
 *   useLabelAsValue: boolean,
 * }} config Dropdown configuration.
 * @returns {HTMLSelectElement}
 */
function buildFacetSelect(documentObject, config) {
    const select = documentObject.createElement("select");
    select.className = "select-input app-graph-drawer-select";
    select.setAttribute("aria-label", config.ariaLabel);

    const allOption = documentObject.createElement("option");
    allOption.value = "";
    allOption.textContent = config.allLabel;
    select.appendChild(allOption);

    const selectedLower = config.selectedValue.toLowerCase();
    let matchedValue = config.selectedValue;
    let hasSelected = config.selectedValue === "";
    for (const item of config.items) {
        const optionValue = config.useLabelAsValue ? item.label : item.key;
        const option = documentObject.createElement("option");
        option.value = optionValue;
        option.textContent = `${item.label} (${item.count})`;
        select.appendChild(option);
        if (!hasSelected && optionValue.toLowerCase() === selectedLower) {
            hasSelected = true;
            matchedValue = optionValue;
        }
    }

    if (!hasSelected && config.selectedValue.length > 0) {
        const customOption = documentObject.createElement("option");
        customOption.value = config.selectedValue;
        customOption.textContent = `${config.selectedValue} (0)`;
        select.appendChild(customOption);
    }

    select.value = matchedValue;
    return select;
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
 * Builds the persistent node search filter input inside the Left drawer.
 * @param {Document} documentObject DOM factory.
 * @param {GraphWindowState} windowState Active window state.
 * @param {(patch: Partial<GraphWindowState>) => void} onPatchState State patch callback.
 * @returns {{ input: HTMLInputElement, section: HTMLDivElement }}
 */
function buildSearchSection(documentObject, windowState, onPatchState) {
    const section = buildDrawerSection(documentObject, "Search");
    section.className = "app-graph-drawer-section app-graph-search-section";
    const input = documentObject.createElement("input");
    input.type = "search";
    input.className = "text-input app-graph-drawer-input";
    input.placeholder = "Filter title, path, directive, or tag";
    input.value = windowState.searchQuery;
    input.setAttribute("aria-label", "Filter graph nodes");
    input.addEventListener("input", () => {
        onPatchState({ searchQuery: input.value });
    });
    section.appendChild(input);
    return { input, section };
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
 * Builds the structural and display checkboxes with tabular counts in the Left drawer.
 * @param {Document} documentObject DOM factory.
 * @param {GraphViewModel} viewModel Current view model.
 * @param {GraphWindowState} windowState Active window state.
 * @param {(patch: Partial<GraphWindowState>) => void} onPatchState State patch callback.
 * @returns {HTMLElement}
 */
function buildVisibilityTogglesSection(documentObject, viewModel, windowState, onPatchState) {
    const section = buildDrawerSection(documentObject, "Nodes and links");
    const list = documentObject.createElement("div");
    list.className = "app-graph-toggle-list";

    const rows = [
        {
            checked: windowState.showStubs,
            count: viewModel.facets.stubCount,
            key: "showStubs",
            label: "Show stubs (0 blocks)",
        },
        {
            checked: windowState.showOrphans,
            count: viewModel.facets.orphanCount,
            key: "showOrphans",
            label: "Show orphans (0 links)",
        },
        {
            checked: windowState.showInlineLinks,
            count: null,
            key: "showInlineLinks",
            label: "Show inline links",
        },
        {
            checked: windowState.showFieldRefLinks,
            count: null,
            key: "showFieldRefLinks",
            label: "Show field references",
        },
        {
            checked: windowState.showArrows,
            count: null,
            key: "showArrows",
            label: "Show directional arrows",
        },
        {
            checked: windowState.showLabels,
            count: null,
            key: "showLabels",
            label: "Show node labels",
        },
    ];

    for (const rowSpec of rows) {
        const label = documentObject.createElement("label");
        label.className = "app-graph-checkbox-row";

        const checkbox = documentObject.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = rowSpec.checked;
        checkbox.addEventListener("change", () => {
            onPatchState({ [rowSpec.key]: checkbox.checked });
        });

        const copy = documentObject.createElement("span");
        copy.className = "app-graph-checkbox-label";
        copy.textContent = rowSpec.label;

        label.append(checkbox, copy);
        if (rowSpec.count !== null) {
            const countPill = documentObject.createElement("span");
            countPill.className = "app-graph-count-pill";
            countPill.textContent = String(rowSpec.count);
            label.appendChild(countPill);
        }
        list.appendChild(label);
    }

    section.appendChild(list);
    return section;
}

/**
 * Returns true when an automatic legend row currently matches an active quick facet filter.
 * @param {import("./graph_model.js").GraphLegendItem} item Legend row.
 * @param {GraphWindowState} windowState Active window state.
 * @returns {boolean}
 */
function isLegendItemActiveFilter(item, windowState) {
    if (item.groupId !== null) {
        return windowState.soloGroupId === item.groupId;
    }
    if (item.filterKind === "directive" && item.filterValue !== null) {
        return windowState.directiveFilter?.toLowerCase() === item.filterValue.toLowerCase();
    }
    if (item.filterKind === "tag" && item.filterValue !== null) {
        return windowState.tagFilter?.toLowerCase() === item.filterValue.toLowerCase();
    }
    if (item.filterKind === "folder" && item.filterValue !== null) {
        return windowState.folderFilter?.toLowerCase() === item.filterValue.toLowerCase();
    }
    return false;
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
    onSelectAndCenterNode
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
    summarySection.appendChild(metricsList);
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
