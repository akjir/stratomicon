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
/** @typedef {import("./graph_state.js").GraphSearchMode} GraphSearchMode */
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
 *   onStepSearchMatch?: (delta: -1 | 1) => void,
 *   onToggleGroupSolo: (groupId: string) => void,
 *   onToggleGroupVisibility: (groupId: string) => void,
 *   presets: ReadonlyArray<GraphGroupPreset>,
 *   searchMatchCursor?: number,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   viewModel: GraphViewModel,
 *   windowState: GraphWindowState,
 * }} FiltersDrawerRenderOptions
 */

/**
 * @typedef {{
 *   colorByFieldHost: HTMLDivElement,
 *   colorByFieldInput: HTMLInputElement,
 *   colorByLegendHost: HTMLDivElement,
 *   colorBySection: HTMLDivElement,
 *   colorBySelect: HTMLSelectElement,
 *   dynamicHost: HTMLDivElement,
 *   groupsAndPresets: MountedGroupsAndPresetsState,
 *   latestOptions: FiltersDrawerRenderOptions,
 *   resetHost: HTMLDivElement,
 *   root: HTMLDivElement,
 *   searchFilterBtn: HTMLButtonElement,
 *   searchHighlightBtn: HTMLButtonElement,
 *   searchInput: HTMLInputElement,
 *   searchMatchBar: HTMLDivElement,
 *   searchMatchLabel: HTMLSpanElement,
 *   searchNextBtn: HTMLButtonElement,
 *   searchPrevBtn: HTMLButtonElement,
 * }} MountedFiltersDrawerState
 */

/** @type {ReadonlyArray<readonly [GraphColorByMode, string]>} */
const COLOR_BY_OPTIONS = Object.freeze([
    ["custom", "Neutral (custom groups)"],
    ["directive", "Directive"],
    ["tag", "Tag"],
    ["folder", "Folder"],
    ["field", "Entity field"],
    ["recency", "Recency"],
    ["validation", "Validation"],
]);

/** @type {WeakMap<HTMLElement, MountedFiltersDrawerState>} */
const mountedDrawerBindings = new WeakMap();

/**
 * Focuses the mounted search input inside the Left `Filters and groups` drawer when present.
 * @param {HTMLElement | null} container Drawer container element.
 * @returns {boolean}
 */
export function focusFiltersSearchInput(container) {
    if (!container) {
        return false;
    }
    const mounted = mountedDrawerBindings.get(container) ?? null;
    if (!mounted || typeof mounted.searchInput.focus !== "function") {
        return false;
    }
    mounted.searchInput.focus();
    mounted.searchInput.select?.();
    return true;
}

/**
 * Renders or updates the Left `Filters and groups` drawer inside an `app-graph:graph` window.
 * Preserves mounted search, field color input, custom group builder, and preset form elements
 * across re-renders.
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
        if (
            documentObject.activeElement !== mounted.colorByFieldInput &&
            mounted.colorByFieldInput.value !== windowState.colorByField
        ) {
            mounted.colorByFieldInput.value = windowState.colorByField;
        }
    }

    syncSearchControls(mounted, viewModel, windowState, options.searchMatchCursor ?? -1);
    mounted.colorBySelect.value = windowState.colorBy;
    mounted.colorByFieldHost.hidden = windowState.colorBy !== "field";

    mounted.dynamicHost.replaceChildren(
        buildVisibilityTogglesSection(
            documentObject,
            viewModel,
            windowState,
            options.onPatchState,
            options.ui ?? null
        ),
        buildFacetFiltersSection(documentObject, viewModel, windowState, options.onPatchState)
    );
    syncColorByLegend(
        documentObject,
        mounted.colorByLegendHost,
        viewModel,
        windowState,
        (item) => mounted.latestOptions.onLegendClick(item)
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

function syncColorByLegend(
    documentObject,
    legendHost,
    viewModel,
    windowState,
    onLegendClick
) {
    if (viewModel.legend.length === 0) {
        legendHost.replaceChildren();
        return;
    }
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
    legendHost.replaceChildren(legendList);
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

function buildVisibilityTogglesSection(documentObject, viewModel, windowState, onPatchState, ui = null) {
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
        const toggleHandle = buildFilterVisibilityToggle(documentObject, ui, {
            checked: rowSpec.checked,
            count: rowSpec.count,
            key: rowSpec.key,
            label: rowSpec.label,
            onChange: (nextChecked) => {
                onPatchState({ [rowSpec.key]: nextChecked });
            },
        });
        list.appendChild(toggleHandle.root);
    }

    section.appendChild(list);
    return section;
}

function buildFilterVisibilityToggle(documentObject, ui, spec) {
    /** @type {UiToggleHandle} */
    let handle;
    if (typeof ui?.components?.createToggle === "function") {
        handle = ui.components.createToggle(documentObject, {
            ariaLabel: spec.label,
            checked: spec.checked,
            className: "app-graph-toggle-row",
            label: spec.label,
            onChange: (nextChecked) => spec.onChange(nextChecked),
        });
    } else {
        let checked = Boolean(spec.checked);
        const root = documentObject.createElement("div");
        root.className = "skit-toggle-row app-graph-toggle-row";
        const info = documentObject.createElement("div");
        info.className = "skit-toggle-info";
        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "skit-toggle-label";
        labelSpan.textContent = spec.label;
        info.appendChild(labelSpan);

        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "skit-toggle";
        button.setAttribute("role", "switch");
        button.setAttribute("aria-label", spec.label);
        button.setAttribute("aria-checked", String(checked));
        const thumb = documentObject.createElement("span");
        thumb.className = "skit-toggle-thumb";
        button.appendChild(thumb);
        const setChecked = (next) => {
            checked = Boolean(next);
            button.setAttribute("aria-checked", String(checked));
        };
        button.addEventListener("click", () => {
            if (button.disabled) {
                return;
            }
            setChecked(!checked);
            spec.onChange(checked);
        });
        root.append(info, button);
        handle = {
            button,
            isChecked: () => checked,
            root,
            setChecked,
            setDisabled(next) {
                button.disabled = Boolean(next);
            },
        };
    }

    handle.button.setAttribute("data-graph-toggle", spec.key);
    Object.defineProperty(handle.button, "checked", {
        configurable: true,
        get: () => handle.isChecked(),
        set: (next) => {
            handle.setChecked(Boolean(next));
        },
    });
    handle.button.addEventListener("change", () => {
        if (handle.button.disabled) {
            return;
        }
        spec.onChange(handle.isChecked());
    });

    if (spec.count !== null) {
        const info = handle.root.querySelector?.(".skit-toggle-info");
        const countPill = documentObject.createElement("span");
        countPill.className = "app-graph-count-pill";
        countPill.textContent = String(spec.count);
        if (info) {
            info.classList?.add("app-graph-toggle-info-inline");
            info.appendChild(countPill);
        } else {
            handle.root.appendChild(countPill);
        }
    }

    return handle;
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
    searchInput.placeholder = "Search or tag:, path:, field:, is:, -";
    searchInput.value = initialOptions.windowState.searchQuery;
    searchInput.setAttribute("aria-label", "Filter graph nodes");

    const searchControlsRow = documentObject.createElement("div");
    searchControlsRow.className = "app-graph-search-controls";

    const modeGroup = documentObject.createElement("div");
    modeGroup.className = "app-graph-segmented";
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "Search mode");

    const searchFilterBtn = documentObject.createElement("button");
    searchFilterBtn.type = "button";
    searchFilterBtn.className = "app-graph-mode-btn";
    searchFilterBtn.textContent = "Filter";

    const searchHighlightBtn = documentObject.createElement("button");
    searchHighlightBtn.type = "button";
    searchHighlightBtn.className = "app-graph-mode-btn";
    searchHighlightBtn.textContent = "Highlight";

    modeGroup.append(searchFilterBtn, searchHighlightBtn);

    const searchMatchBar = documentObject.createElement("div");
    searchMatchBar.className = "app-graph-search-match-bar";
    searchMatchBar.hidden = true;

    const searchMatchLabel = documentObject.createElement("span");
    searchMatchLabel.className = "app-graph-count-pill";

    const searchPrevBtn = documentObject.createElement("button");
    searchPrevBtn.type = "button";
    searchPrevBtn.className = "btn btn-xs";
    searchPrevBtn.textContent = "Prev";
    searchPrevBtn.setAttribute("aria-label", "Previous search match");

    const searchNextBtn = documentObject.createElement("button");
    searchNextBtn.type = "button";
    searchNextBtn.className = "btn btn-xs";
    searchNextBtn.textContent = "Next";
    searchNextBtn.setAttribute("aria-label", "Next search match");

    searchMatchBar.append(searchMatchLabel, searchPrevBtn, searchNextBtn);
    searchControlsRow.append(modeGroup, searchMatchBar);
    searchSection.append(searchInput, searchControlsRow);

    const colorBySection = buildDrawerSection(documentObject, "Color by");
    const colorBySelect = documentObject.createElement("select");
    colorBySelect.className = "select-input app-graph-drawer-select";
    colorBySelect.setAttribute("aria-label", "Color nodes by");
    for (const [value, label] of COLOR_BY_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = label;
        colorBySelect.appendChild(option);
    }
    colorBySelect.value = initialOptions.windowState.colorBy;

    const colorByFieldHost = documentObject.createElement("div");
    colorByFieldHost.className = "app-graph-color-field-host";
    colorByFieldHost.hidden = initialOptions.windowState.colorBy !== "field";

    const colorByFieldInput = documentObject.createElement("input");
    colorByFieldInput.type = "text";
    colorByFieldInput.className = "text-input app-graph-drawer-input";
    colorByFieldInput.placeholder = "Field name (e.g. status, priority)";
    colorByFieldInput.value = initialOptions.windowState.colorByField ?? "";
    colorByFieldInput.setAttribute("aria-label", "Entity field name for coloring");
    colorByFieldHost.appendChild(colorByFieldInput);

    const colorByLegendHost = documentObject.createElement("div");
    colorBySection.append(colorBySelect, colorByFieldHost, colorByLegendHost);

    const dynamicHost = documentObject.createElement("div");
    dynamicHost.className = "app-graph-drawer-dynamic";

    const groupsAndPresets = mountPersistentGroupsAndPresets(documentObject, initialOptions);

    const resetHost = documentObject.createElement("div");
    resetHost.className = "app-graph-reset-host";

    root.append(
        searchSection,
        dynamicHost,
        colorBySection,
        groupsAndPresets.groupsSection,
        groupsAndPresets.presetsSection,
        resetHost
    );

    /** @type {MountedFiltersDrawerState} */
    const state = {
        colorByFieldHost,
        colorByFieldInput,
        colorByLegendHost,
        colorBySection,
        colorBySelect,
        dynamicHost,
        groupsAndPresets,
        latestOptions: initialOptions,
        resetHost,
        root,
        searchFilterBtn,
        searchHighlightBtn,
        searchInput,
        searchMatchBar,
        searchMatchLabel,
        searchNextBtn,
        searchPrevBtn,
    };

    colorBySelect.addEventListener("change", () => {
        state.latestOptions.onPatchState({
            colorBy: /** @type {GraphColorByMode} */ (colorBySelect.value),
        });
    });

    searchInput.addEventListener("input", () => {
        state.latestOptions.onPatchState({ searchQuery: searchInput.value });
    });
    searchFilterBtn.addEventListener("click", () => {
        if (state.latestOptions.windowState.searchMode !== "filter") {
            state.latestOptions.onPatchState({ searchMode: "filter" });
        }
    });
    searchHighlightBtn.addEventListener("click", () => {
        if (state.latestOptions.windowState.searchMode !== "highlight") {
            state.latestOptions.onPatchState({ searchMode: "highlight" });
        }
    });
    searchPrevBtn.addEventListener("click", () => {
        state.latestOptions.onStepSearchMatch?.(-1);
    });
    searchNextBtn.addEventListener("click", () => {
        state.latestOptions.onStepSearchMatch?.(1);
    });
    colorByFieldInput.addEventListener("change", () => {
        state.latestOptions.onPatchState({
            colorByField: colorByFieldInput.value.trim().toLowerCase(),
        });
    });

    return state;
}

function syncSearchControls(mounted, viewModel, windowState, searchMatchCursor) {
    const isHighlight = windowState.searchMode === "highlight";
    mounted.searchFilterBtn.classList.toggle("is-active", !isHighlight);
    mounted.searchFilterBtn.setAttribute("aria-pressed", String(!isHighlight));
    mounted.searchHighlightBtn.classList.toggle("is-active", isHighlight);
    mounted.searchHighlightBtn.setAttribute("aria-pressed", String(isHighlight));

    const matchCount = viewModel.searchMatchedIds.length;
    mounted.searchMatchBar.hidden = !viewModel.searchActive;
    if (viewModel.searchActive) {
        const displayIndex =
            matchCount > 0 && searchMatchCursor >= 0 && searchMatchCursor < matchCount
                ? `${searchMatchCursor + 1}/${matchCount}`
                : `${matchCount} ${matchCount === 1 ? "match" : "matches"}`;
        mounted.searchMatchLabel.textContent = displayIndex;
        mounted.searchPrevBtn.disabled = matchCount === 0;
        mounted.searchNextBtn.disabled = matchCount === 0;
    }
}
