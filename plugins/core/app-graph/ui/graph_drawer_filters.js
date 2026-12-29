// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Left `Filters and groups` `WindowShell` drawer renderer for the optional Core
 * `app-graph` plugin. Keeps the search input, custom color-group builder form, and group preset
 * controls persistently mounted so typing or toggling filters never drops focus or drafts.
 */

import {
    mountPersistentGroupsAndPresets,
    syncGroupsAndPresetsSection,
} from "./graph_drawer_groups.js";
import { ROOT_FOLDER_SENTINEL, hasActiveGraphFilters } from "./graph_state.js";

/** @typedef {import("./graph_drawer_groups.js").MountedGroupsAndPresetsState} MountedGroupsAndPresetsState */
/** @typedef {import("./graph_model.js").GraphLegendItem} GraphLegendItem */
/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_presets.js").GraphGroupPreset} GraphGroupPreset */
/** @typedef {import("./graph_state.js").GraphColorByMode} GraphColorByMode */
/** @typedef {import("./graph_state.js").GraphGroupCriterion} GraphGroupCriterion */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */

/**
 * @typedef {{
 *   container: HTMLElement,
 *   defaultPresetId: string | null,
 *   documentObject: Document,
 *   onAddColorGroup: (draft: { colorToken: GraphColorSlot, kind: GraphGroupCriterion, value: string }) => void,
 *   onApplyPreset: (presetId: string) => void,
 *   onCycleGroupColor: (groupId: string) => void,
 *   onDeletePreset: (presetId: string) => void,
 *   onEditColorGroup: (groupId: string, patch: { colorToken: GraphColorSlot, kind: GraphGroupCriterion, label: string, value: string }) => boolean,
 *   onLegendClick: (item: GraphLegendItem) => void,
 *   onMoveColorGroup: (groupId: string, delta: number) => void,
 *   onPatchState: (patch: Partial<GraphWindowState>) => void,
 *   onRemoveColorGroup: (groupId: string) => void,
 *   onResetFilters: () => void,
 *   onSavePreset: (name: string) => string | null,
 *   onSetDefaultPreset: (presetId: string | null) => void,
 *   onToggleGroupSolo: (groupId: string) => void,
 *   onToggleGroupVisibility: (groupId: string) => void,
 *   presets: ReadonlyArray<GraphGroupPreset>,
 *   viewModel: GraphViewModel,
 *   windowState: GraphWindowState,
 * }} FiltersDrawerRenderOptions
 */

/**
 * @typedef {{
 *   dynamicHost: HTMLDivElement,
 *   groupsAndPresets: MountedGroupsAndPresetsState,
 *   latestOptions: FiltersDrawerRenderOptions,
 *   resetHost: HTMLDivElement,
 *   root: HTMLDivElement,
 *   searchInput: HTMLInputElement,
 * }} MountedFiltersDrawerState
 */

/** @type {ReadonlyArray<readonly [GraphColorByMode, string]>} */
const COLOR_BY_OPTIONS = Object.freeze([
    ["custom", "Neutral (custom groups)"],
    ["directive", "Directive"],
    ["tag", "Tag"],
    ["folder", "Folder"],
]);

/** @type {WeakMap<HTMLElement, MountedFiltersDrawerState>} */
const mountedDrawerBindings = new WeakMap();

/**
 * Renders or updates the Left `Filters and groups` drawer inside an `app-graph:graph` window.
 * Preserves mounted search, custom group builder, and preset form elements across re-renders.
 * @param {FiltersDrawerRenderOptions} options Drawer rendering dependencies.
 */
export function renderFiltersAndGroupsDrawer(options) {
    const { container, documentObject, viewModel, windowState } = options;

    let mounted = mountedDrawerBindings.get(container) ?? null;
    if (mounted === null || !Array.from(container.children ?? []).includes(mounted.root)) {
        mounted = mountPersistentDrawerShell(documentObject, options);
        mountedDrawerBindings.set(container, mounted);
        container.replaceChildren(mounted.root);
    } else {
        mounted.latestOptions = options;
        if (mounted.searchInput.value !== windowState.searchQuery) {
            mounted.searchInput.value = windowState.searchQuery;
        }
    }

    mounted.dynamicHost.replaceChildren(
        buildVisibilityTogglesSection(documentObject, viewModel, windowState, options.onPatchState),
        buildFacetFiltersSection(documentObject, viewModel, windowState, options.onPatchState),
        buildColorByAndLegendSection(
            documentObject,
            viewModel,
            windowState,
            options.onPatchState,
            options.onLegendClick
        )
    );

    syncGroupsAndPresetsSection(documentObject, mounted.groupsAndPresets, options);

    if (hasActiveGraphFilters(windowState)) {
        const resetButton = documentObject.createElement("button");
        resetButton.type = "button";
        resetButton.className = "btn app-graph-reset-btn";
        resetButton.textContent = "Reset filters";
        resetButton.addEventListener("click", () => mounted.latestOptions.onResetFilters());
        mounted.resetHost.replaceChildren(resetButton);
    } else {
        mounted.resetHost.replaceChildren();
    }
}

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

function buildDrawerSection(documentObject, title) {
    const section = documentObject.createElement("div");
    section.className = "app-graph-drawer-section";

    const heading = documentObject.createElement("div");
    heading.className = "app-graph-drawer-heading";
    heading.textContent = title;

    section.appendChild(heading);
    return section;
}

function buildFacetFiltersSection(documentObject, viewModel, windowState, onPatchState) {
    const section = buildDrawerSection(documentObject, "Facet filters");

    const directiveSelect = buildFacetSelect(documentObject, {
        allLabel: "All directives",
        ariaLabel: "Filter by directive",
        items: viewModel.facets.directives,
        selectedValue: windowState.directiveFilter ?? "",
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
    });
    folderSelect.addEventListener("change", () => {
        onPatchState({
            folderFilter: folderSelect.value.length > 0 ? folderSelect.value : null,
        });
    });

    section.append(directiveSelect, tagSelect, folderSelect);
    return section;
}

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
        const option = documentObject.createElement("option");
        option.value = item.key;
        option.textContent = `${item.label} (${item.count})`;
        select.appendChild(option);
        if (!hasSelected && item.key.toLowerCase() === selectedLower) {
            hasSelected = true;
            matchedValue = item.key;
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

function mountPersistentDrawerShell(documentObject, initialOptions) {
    const root = documentObject.createElement("div");
    root.className = "app-graph-drawer-body";

    const searchSection = buildDrawerSection(documentObject, "Search");
    searchSection.className = "app-graph-drawer-section app-graph-search-section";
    const searchInput = documentObject.createElement("input");
    searchInput.type = "search";
    searchInput.className = "text-input app-graph-drawer-input";
    searchInput.placeholder = "Filter title, path, directive, or tag";
    searchInput.value = initialOptions.windowState.searchQuery;
    searchInput.setAttribute("aria-label", "Filter graph nodes");
    searchSection.appendChild(searchInput);

    const dynamicHost = documentObject.createElement("div");
    dynamicHost.className = "app-graph-drawer-dynamic";

    const groupsAndPresets = mountPersistentGroupsAndPresets(documentObject, initialOptions);

    const resetHost = documentObject.createElement("div");
    resetHost.className = "app-graph-reset-host";

    root.append(
        searchSection,
        dynamicHost,
        groupsAndPresets.groupsSection,
        groupsAndPresets.presetsSection,
        resetHost
    );

    /** @type {MountedFiltersDrawerState} */
    const state = {
        dynamicHost,
        groupsAndPresets,
        latestOptions: initialOptions,
        resetHost,
        root,
        searchInput,
    };

    searchInput.addEventListener("input", () => {
        state.latestOptions.onPatchState({ searchQuery: searchInput.value });
    });

    return state;
}
