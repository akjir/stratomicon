// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Left drawer subsections for custom color/filter group rows (with precedence
 * reorder, inline edit, and `<datalist>` facet suggestions) and reusable vault-scoped
 * cross-window group presets for the optional Core `app-graph` plugin.
 */

import { MAX_COLOR_GROUPS, ROOT_FOLDER_SENTINEL } from "./graph_state.js";
import { GRAPH_COLOR_SLOT_LABELS, GRAPH_COLOR_SLOTS } from "./graph_theme.js";

/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_presets.js").GraphGroupPreset} GraphGroupPreset */
/** @typedef {import("./graph_state.js").GraphColorGroupRule} GraphColorGroupRule */
/** @typedef {import("./graph_state.js").GraphGroupCriterion} GraphGroupCriterion */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */

/**
 * @typedef {{
 *   defaultPresetId: string | null,
 *   onAddColorGroup: (draft: { colorToken: GraphColorSlot, kind: GraphGroupCriterion, value: string }) => void,
 *   onApplyPreset: (presetId: string) => void,
 *   onCycleGroupColor: (groupId: string) => void,
 *   onDeletePreset: (presetId: string) => void,
 *   onEditColorGroup: (groupId: string, patch: { colorToken: GraphColorSlot, kind: GraphGroupCriterion, label: string, value: string }) => boolean,
 *   onMoveColorGroup: (groupId: string, delta: number) => void,
 *   onRemoveColorGroup: (groupId: string) => void,
 *   onSavePreset: (name: string) => string | null,
 *   onSetDefaultPreset: (presetId: string | null) => void,
 *   onToggleGroupSolo: (groupId: string) => void,
 *   onToggleGroupVisibility: (groupId: string) => void,
 *   presets: ReadonlyArray<GraphGroupPreset>,
 *   viewModel: GraphViewModel,
 *   windowState: GraphWindowState,
 * }} GroupsAndPresetsOptions
 */

/**
 * @typedef {{
 *   activeEditForm: {
 *     form: HTMLFormElement,
 *     groupId: string,
 *     syncEditFacet: () => void,
 *   } | null,
 *   applyPresetButton: HTMLButtonElement,
 *   builderDatalist: HTMLDataListElement,
 *   builderDatalistSignature: string,
 *   builderForm: HTMLFormElement,
 *   colorSelect: HTMLSelectElement,
 *   criterionSelect: HTMLSelectElement,
 *   defaultPresetButton: HTMLButtonElement,
 *   deletePresetButton: HTMLButtonElement,
 *   editDatalist: HTMLDataListElement,
 *   editingGroupId: string | null,
 *   groupListHost: HTMLDivElement,
 *   groupsSection: HTMLDivElement,
 *   latestOptions: GroupsAndPresetsOptions,
 *   presetNameInput: HTMLInputElement,
 *   presetSelect: HTMLSelectElement,
 *   presetsSection: HTMLDivElement,
 *   selectedPresetId: string,
 *   syncBuilderFacetInputs: () => void,
 *   valueInput: HTMLInputElement,
 * }} MountedGroupsAndPresetsState
 */

/** @type {ReadonlyArray<readonly [GraphGroupCriterion, string]>} */
const GROUP_CRITERION_OPTIONS = Object.freeze([
    ["directive", "Directive"],
    ["tag", "Tag prefix"],
    ["folder", "Folder path"],
    ["field", "Entity field"],
    ["stub", "Stub (0 blocks)"],
    ["orphan", "Orphan (0 links)"],
]);

const MAX_DATALIST_SUGGESTIONS = 120;
let nextDatalistSequence = 1;

/**
 * Mounts persistent Custom Color/Filter Groups and Group Presets sections once per drawer.
 * @param {Document} documentObject DOM factory.
 * @param {GroupsAndPresetsOptions} initialOptions Initial options.
 * @returns {MountedGroupsAndPresetsState}
 */
export function mountPersistentGroupsAndPresets(documentObject, initialOptions) {
    const datalistSeq = nextDatalistSequence;
    nextDatalistSequence += 1;
    const builderDatalistId = `app-graph-facets-${datalistSeq}`;
    const editDatalistId = `app-graph-facets-edit-${datalistSeq}`;

    const groupsSection = buildSectionWrapper(documentObject, "Color and filter groups");
    const groupListHost = documentObject.createElement("div");
    groupListHost.className = "app-graph-group-list-host";

    const builderDatalist = documentObject.createElement("datalist");
    builderDatalist.id = builderDatalistId;

    const editDatalist = documentObject.createElement("datalist");
    editDatalist.id = editDatalistId;

    const builderForm = documentObject.createElement("form");
    builderForm.className = "app-graph-group-builder";

    const criterionSelect = buildCriterionSelect(documentObject, "Group criterion");
    const valueInput = documentObject.createElement("input");
    valueInput.type = "text";
    valueInput.className = "text-input app-graph-drawer-input";
    valueInput.setAttribute("aria-label", "Group match value");
    valueInput.setAttribute("list", builderDatalistId);

    const colorSelect = buildColorSelect(
        documentObject,
        "Group color",
        GRAPH_COLOR_SLOTS[initialOptions.windowState.colorGroups.length % GRAPH_COLOR_SLOTS.length]
    );

    const addButton = documentObject.createElement("button");
    addButton.type = "submit";
    addButton.className = "btn";
    addButton.textContent = "Add group";

    builderForm.append(criterionSelect, valueInput, colorSelect, addButton);
    groupsSection.append(groupListHost, builderForm, builderDatalist, editDatalist);

    // Reusable cross-window group presets section.
    const presetsSection = buildSectionWrapper(documentObject, "Group presets");
    const presetControls = documentObject.createElement("div");
    presetControls.className = "app-graph-preset-controls";

    const presetSelect = documentObject.createElement("select");
    presetSelect.className = "select-input app-graph-drawer-select";
    presetSelect.setAttribute("aria-label", "Saved group presets");

    const presetActions = documentObject.createElement("div");
    presetActions.className = "app-graph-preset-actions";

    const applyPresetButton = createSmallButton(documentObject, "Apply");
    const defaultPresetButton = createSmallButton(documentObject, "Set default");
    const deletePresetButton = createSmallButton(documentObject, "Delete");
    presetActions.append(applyPresetButton, defaultPresetButton, deletePresetButton);
    presetControls.append(presetSelect, presetActions);

    const presetSaveForm = documentObject.createElement("form");
    presetSaveForm.className = "app-graph-preset-save-form";

    const presetNameInput = documentObject.createElement("input");
    presetNameInput.type = "text";
    presetNameInput.className = "text-input app-graph-drawer-input";
    presetNameInput.placeholder = "Save current groups as preset";
    presetNameInput.setAttribute("aria-label", "Preset name");

    const savePresetButton = documentObject.createElement("button");
    savePresetButton.type = "submit";
    savePresetButton.className = "btn";
    savePresetButton.textContent = "Save preset";

    presetSaveForm.append(presetNameInput, savePresetButton);
    presetsSection.append(presetControls, presetSaveForm);

    /** @type {MountedGroupsAndPresetsState} */
    const state = {
        activeEditForm: null,
        applyPresetButton,
        builderDatalist,
        builderDatalistSignature: "",
        builderForm,
        colorSelect,
        criterionSelect,
        defaultPresetButton,
        deletePresetButton,
        editDatalist,
        editingGroupId: null,
        groupListHost,
        groupsSection,
        latestOptions: initialOptions,
        presetNameInput,
        presetSelect,
        presetsSection,
        selectedPresetId: "",
        syncBuilderFacetInputs: () => {},
        valueInput,
    };

    const syncBuilderFacetInputs = () => {
        const kind = /** @type {GraphGroupCriterion} */ (criterionSelect.value);
        syncCriterionValueInput(valueInput, kind, state.latestOptions.viewModel);
        state.builderDatalistSignature = syncDatalistOptions(
            documentObject,
            builderDatalist,
            kind,
            state.latestOptions.viewModel,
            state.builderDatalistSignature
        );
    };
    state.syncBuilderFacetInputs = syncBuilderFacetInputs;

    criterionSelect.addEventListener("change", () => {
        if (criterionSelect.value === "stub" || criterionSelect.value === "orphan") {
            valueInput.value = "";
        }
        syncBuilderFacetInputs();
    });

    builderForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const kind = /** @type {GraphGroupCriterion} */ (criterionSelect.value);
        const rawValue = valueInput.value.trim();
        if (
            (kind === "directive" || kind === "tag" || kind === "folder" || kind === "field") &&
            rawValue.length === 0
        ) {
            return;
        }
        const previousCount = state.latestOptions.windowState.colorGroups.length;
        state.latestOptions.onAddColorGroup({
            colorToken: /** @type {GraphColorSlot} */ (colorSelect.value),
            kind,
            value: rawValue,
        });
        const nextCount = state.latestOptions.windowState.colorGroups.length;
        if (nextCount > previousCount) {
            valueInput.value = "";
            colorSelect.value = GRAPH_COLOR_SLOTS[nextCount % GRAPH_COLOR_SLOTS.length];
        }
    });

    presetSelect.addEventListener("change", () => {
        state.selectedPresetId = presetSelect.value;
        syncPresetActionButtons(state);
    });

    applyPresetButton.addEventListener("click", () => {
        if (state.selectedPresetId.length > 0) {
            state.latestOptions.onApplyPreset(state.selectedPresetId);
        }
    });

    defaultPresetButton.addEventListener("click", () => {
        if (state.selectedPresetId.length === 0) {
            return;
        }
        const isCurrentDefault = state.latestOptions.defaultPresetId === state.selectedPresetId;
        state.latestOptions.onSetDefaultPreset(isCurrentDefault ? null : state.selectedPresetId);
    });

    deletePresetButton.addEventListener("click", () => {
        if (state.selectedPresetId.length > 0) {
            state.latestOptions.onDeletePreset(state.selectedPresetId);
        }
    });

    presetSaveForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const rawName = presetNameInput.value.trim();
        if (rawName.length === 0) {
            return;
        }
        const savedId = state.latestOptions.onSavePreset(rawName);
        if (typeof savedId === "string" && savedId.length > 0) {
            state.selectedPresetId = savedId;
            presetNameInput.value = "";
            syncPresetControls(documentObject, state);
        }
    });

    syncBuilderFacetInputs();
    return state;
}

/**
 * Synchronizes custom group rows, builder `<datalist>` suggestions, and group preset controls.
 * @param {Document} documentObject DOM factory.
 * @param {MountedGroupsAndPresetsState} state Mounted section state.
 * @param {GroupsAndPresetsOptions} nextOptions Fresh render options.
 */
export function syncGroupsAndPresetsSection(documentObject, state, nextOptions) {
    state.latestOptions = nextOptions;
    if (
        state.editingGroupId !== null &&
        !nextOptions.windowState.colorGroups.some((rule) => rule.id === state.editingGroupId)
    ) {
        state.editingGroupId = null;
        state.activeEditForm = null;
    }

    renderCustomGroupRows(documentObject, state);
    state.builderForm.hidden = nextOptions.windowState.colorGroups.length >= MAX_COLOR_GROUPS;
    state.syncBuilderFacetInputs();
    syncPresetControls(documentObject, state);
}

function buildColorSelect(documentObject, ariaLabel, initialValue) {
    const select = documentObject.createElement("select");
    select.className = "select-input app-graph-drawer-select";
    select.setAttribute("aria-label", ariaLabel);
    for (const slot of GRAPH_COLOR_SLOTS) {
        const option = documentObject.createElement("option");
        option.value = slot;
        option.textContent = GRAPH_COLOR_SLOT_LABELS[slot];
        select.appendChild(option);
    }
    select.value = initialValue;
    return select;
}

function buildCriterionSelect(documentObject, ariaLabel) {
    const select = documentObject.createElement("select");
    select.className = "select-input app-graph-drawer-select";
    select.setAttribute("aria-label", ariaLabel);
    for (const [value, label] of GROUP_CRITERION_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = label;
        select.appendChild(option);
    }
    select.value = GROUP_CRITERION_OPTIONS[0][0];
    return select;
}

function buildInlineEditForm(documentObject, state, rule) {
    const form = documentObject.createElement("form");
    form.className = "app-graph-group-edit-form";

    const labelInput = documentObject.createElement("input");
    labelInput.type = "text";
    labelInput.className = "text-input app-graph-drawer-input";
    labelInput.value = rule.label;
    labelInput.placeholder = "Group label";
    labelInput.setAttribute("aria-label", "Edit group label");

    const criterionSelect = buildCriterionSelect(documentObject, "Edit group criterion");
    criterionSelect.value = rule.kind;

    const valueInput = documentObject.createElement("input");
    valueInput.type = "text";
    valueInput.className = "text-input app-graph-drawer-input";
    valueInput.value = rule.value;
    valueInput.setAttribute("aria-label", "Edit group match value");
    valueInput.setAttribute("list", state.editDatalist.id);

    const colorSelect = buildColorSelect(documentObject, "Edit group color", rule.colorToken);

    const syncEditFacet = () => {
        const kind = /** @type {GraphGroupCriterion} */ (criterionSelect.value);
        syncCriterionValueInput(valueInput, kind, state.latestOptions.viewModel);
        syncDatalistOptions(documentObject, state.editDatalist, kind, state.latestOptions.viewModel, "");
    };
    criterionSelect.addEventListener("change", () => {
        if (criterionSelect.value === "stub" || criterionSelect.value === "orphan") {
            valueInput.value = "";
        }
        syncEditFacet();
    });
    syncEditFacet();

    const actionsRow = documentObject.createElement("div");
    actionsRow.className = "app-graph-group-edit-actions";

    const saveButton = documentObject.createElement("button");
    saveButton.type = "submit";
    saveButton.className = "btn btn-xs";
    saveButton.textContent = "Save";

    const cancelButton = createSmallButton(documentObject, "Cancel");
    cancelButton.addEventListener("click", () => {
        state.editingGroupId = null;
        state.activeEditForm = null;
        renderCustomGroupRows(documentObject, state);
    });

    actionsRow.append(saveButton, cancelButton);
    form.append(labelInput, criterionSelect, valueInput, colorSelect, actionsRow);

    form.addEventListener("submit", (event) => {
        event.preventDefault();
        const kind = /** @type {GraphGroupCriterion} */ (criterionSelect.value);
        const rawValue = valueInput.value.trim();
        if (
            (kind === "directive" || kind === "tag" || kind === "folder" || kind === "field") &&
            rawValue.length === 0
        ) {
            return;
        }
        const saved = state.latestOptions.onEditColorGroup(rule.id, {
            colorToken: /** @type {GraphColorSlot} */ (colorSelect.value),
            kind,
            label: labelInput.value,
            value: rawValue,
        });
        if (saved) {
            state.editingGroupId = null;
            state.activeEditForm = null;
            renderCustomGroupRows(documentObject, state);
        }
    });

    return { form, groupId: rule.id, syncEditFacet };
}

function buildSectionWrapper(documentObject, title) {
    const section = documentObject.createElement("div");
    section.className = "app-graph-drawer-section";

    const heading = documentObject.createElement("div");
    heading.className = "app-graph-drawer-heading";
    heading.textContent = title;

    section.appendChild(heading);
    return section;
}

function createSmallButton(documentObject, label) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    button.textContent = label;
    return button;
}

function renderCustomGroupRows(documentObject, state) {
    const {
        onCycleGroupColor,
        onMoveColorGroup,
        onRemoveColorGroup,
        onToggleGroupSolo,
        onToggleGroupVisibility,
        viewModel,
        windowState,
    } = state.latestOptions;

    if (windowState.colorGroups.length === 0) {
        const emptyHint = documentObject.createElement("p");
        emptyHint.className = "app-graph-drawer-hint";
        emptyHint.textContent =
            "Add rules to color or filter documents by directive, tag, folder, field, stub, or orphan status.";
        state.groupListHost.replaceChildren(emptyHint);
        return;
    }

    const list = documentObject.createElement("div");
    list.className = "app-graph-group-list";
    const total = windowState.colorGroups.length;

    for (let index = 0; index < total; index += 1) {
        const rule = windowState.colorGroups[index];
        if (state.editingGroupId === rule.id) {
            if (state.activeEditForm !== null && state.activeEditForm.groupId === rule.id) {
                state.activeEditForm.syncEditFacet();
                list.appendChild(state.activeEditForm.form);
            } else {
                state.activeEditForm = buildInlineEditForm(documentObject, state, rule);
                list.appendChild(state.activeEditForm.form);
            }
            continue;
        }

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

        const moveUpButton = createSmallButton(documentObject, "↑");
        moveUpButton.disabled = index === 0;
        moveUpButton.title = "Move group up";
        moveUpButton.setAttribute("aria-label", `Move ${rule.label} up`);
        moveUpButton.addEventListener("click", () => onMoveColorGroup(rule.id, -1));

        const moveDownButton = createSmallButton(documentObject, "↓");
        moveDownButton.disabled = index === total - 1;
        moveDownButton.title = "Move group down";
        moveDownButton.setAttribute("aria-label", `Move ${rule.label} down`);
        moveDownButton.addEventListener("click", () => onMoveColorGroup(rule.id, 1));

        const editButton = createSmallButton(documentObject, "Edit");
        editButton.setAttribute("aria-label", `Edit group ${rule.label}`);
        editButton.addEventListener("click", () => {
            state.editingGroupId = rule.id;
            state.activeEditForm = null;
            renderCustomGroupRows(documentObject, state);
        });

        const visibilityButton = createSmallButton(documentObject, rule.visible ? "Hide" : "Show");
        visibilityButton.setAttribute("aria-pressed", String(!rule.visible));
        visibilityButton.addEventListener("click", () => onToggleGroupVisibility(rule.id));

        const isSolo = windowState.soloGroupId === rule.id;
        const soloButton = createSmallButton(documentObject, isSolo ? "Unsolo" : "Solo");
        soloButton.setAttribute("aria-pressed", String(isSolo));
        soloButton.addEventListener("click", () => onToggleGroupSolo(rule.id));

        const removeButton = createSmallButton(documentObject, "Remove");
        removeButton.setAttribute("aria-label", `Remove group ${rule.label}`);
        removeButton.addEventListener("click", () => onRemoveColorGroup(rule.id));

        row.append(
            swatchButton,
            labelSpan,
            matchCount,
            moveUpButton,
            moveDownButton,
            editButton,
            visibilityButton,
            soloButton,
            removeButton
        );
        list.appendChild(row);
    }
    state.groupListHost.replaceChildren(list);
}

function syncCriterionValueInput(valueInput, kind, viewModel) {
    const needsValue = kind !== "stub" && kind !== "orphan";
    valueInput.hidden = !needsValue;
    valueInput.required = needsValue;
    const facets = viewModel.facets;
    if (kind === "directive") {
        valueInput.placeholder = facets.directives[0]?.key ?? "document";
    } else if (kind === "tag") {
        valueInput.placeholder = facets.tags[0]?.label ?? "project/alpha";
    } else if (kind === "folder") {
        valueInput.placeholder =
            facets.folders.find((item) => item.key !== ROOT_FOLDER_SENTINEL)?.label ?? "notes";
    } else if (kind === "field") {
        valueInput.placeholder = "status=open or priority";
    } else {
        valueInput.placeholder = "";
    }
}

function syncDatalistOptions(documentObject, datalist, kind, viewModel, previousSignature) {
    /** @type {Array<string>} */
    let suggestions = [];
    if (kind === "directive") {
        suggestions = viewModel.facets.directives
            .slice(0, MAX_DATALIST_SUGGESTIONS)
            .map((item) => item.key);
    } else if (kind === "tag") {
        suggestions = viewModel.facets.tags
            .slice(0, MAX_DATALIST_SUGGESTIONS)
            .map((item) => item.label);
    } else if (kind === "folder") {
        suggestions = viewModel.facets.folders
            .slice(0, MAX_DATALIST_SUGGESTIONS)
            .map((item) => (item.key === ROOT_FOLDER_SENTINEL ? ROOT_FOLDER_SENTINEL : item.label));
    }

    const signature = `${kind}\0${suggestions.join("\0")}`;
    if (signature === previousSignature) {
        return signature;
    }

    /** @type {Array<HTMLOptionElement>} */
    const optionElements = [];
    for (const value of suggestions) {
        const option = documentObject.createElement("option");
        option.value = value;
        optionElements.push(option);
    }
    datalist.replaceChildren(...optionElements);
    return signature;
}

function syncPresetActionButtons(state) {
    const hasSelection =
        state.selectedPresetId.length > 0 &&
        state.latestOptions.presets.some((preset) => preset.id === state.selectedPresetId);
    state.applyPresetButton.disabled = !hasSelection;
    state.defaultPresetButton.disabled = !hasSelection;
    state.deletePresetButton.disabled = !hasSelection;
    const isDefault =
        hasSelection && state.latestOptions.defaultPresetId === state.selectedPresetId;
    state.defaultPresetButton.textContent = isDefault ? "Clear default" : "Set default";
    state.defaultPresetButton.setAttribute("aria-pressed", String(isDefault));
}

function syncPresetControls(documentObject, state) {
    const { defaultPresetId, presets } = state.latestOptions;
    if (
        state.selectedPresetId.length === 0 ||
        !presets.some((preset) => preset.id === state.selectedPresetId)
    ) {
        state.selectedPresetId =
            (defaultPresetId && presets.some((preset) => preset.id === defaultPresetId)
                ? defaultPresetId
                : presets[0]?.id) ?? "";
    }

    /** @type {Array<HTMLOptionElement>} */
    const options = [];
    if (presets.length === 0) {
        const emptyOption = documentObject.createElement("option");
        emptyOption.value = "";
        emptyOption.textContent = "No saved presets";
        options.push(emptyOption);
    } else {
        for (const preset of presets) {
            const option = documentObject.createElement("option");
            option.value = preset.id;
            option.textContent =
                preset.id === defaultPresetId
                    ? `${preset.name} (default)`
                    : `${preset.name} (${preset.colorGroups.length})`;
            options.push(option);
        }
    }
    state.presetSelect.replaceChildren(...options);
    state.presetSelect.disabled = presets.length === 0;
    state.presetSelect.value = state.selectedPresetId;
    syncPresetActionButtons(state);
}
