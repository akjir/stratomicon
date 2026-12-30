// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Graph` view controller persisting device-local `app-graph`
 * default mode, local hop depth, color grouping, and display preferences in `config.nom`.
 */

import {
    MAX_CENTER_GRAVITY_PCT,
    MAX_EDGE_OPACITY_PCT,
    MAX_LABEL_ZOOM_PCT,
    MAX_LINK_DISTANCE,
    MAX_LOCAL_HOPS,
    MAX_MAX_NODES,
    MAX_NODE_SCALE_PCT,
    MAX_REPULSION_PCT,
    MIN_CENTER_GRAVITY_PCT,
    MIN_EDGE_OPACITY_PCT,
    MIN_LABEL_ZOOM_PCT,
    MIN_LINK_DISTANCE,
    MIN_LOCAL_HOPS,
    MIN_MAX_NODES,
    MIN_NODE_SCALE_PCT,
    MIN_REPULSION_PCT,
    clampGraphInt,
    normalizeGraphPreferences,
} from "./graph_model.js";

/** @type {ReadonlyArray<readonly [string, string]>} */
const MODE_OPTIONS = Object.freeze([
    ["global", "Global vault graph"],
    ["local", "Local neighborhood"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const LAYOUT_OPTIONS = Object.freeze([
    ["force", "Force-directed"],
    ["clustered", "Clustered by group"],
    ["radial", "Radial rings"],
    ["hierarchical", "Hierarchical DAG"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const COLOR_BY_OPTIONS = Object.freeze([
    ["custom", "Neutral (custom groups)"],
    ["directive", "Directive"],
    ["tag", "Tag"],
    ["folder", "Folder"],
    ["field", "Entity field"],
    ["recency", "Recency"],
    ["validation", "Validation"],
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const HOP_OPTIONS = Object.freeze(
    Array.from({ length: MAX_LOCAL_HOPS - MIN_LOCAL_HOPS + 1 }, (_, index) => {
        const hops = MIN_LOCAL_HOPS + index;
        return /** @type {const} */ ([String(hops), hops === 1 ? "1 hop" : `${hops} hops`]);
    })
);

/**
 * Creates the mount and sync controller for the `Settings -> Graph` section.
 * @param {{
 *   documentObject: Document,
 *   getPreferences: () => import("./graph_model.js").GraphPreferences,
 *   onOpenGraph: () => void,
 *   onUpdatePreference: (key: string, value: boolean | number | string, message: string) => Promise<void>,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies.
 * @returns {{ mount: (container: HTMLElement) => () => void, sync: () => void }}
 */
export function createGraphSettingsController(options) {
    /**
     * @type {{
     *   centerGravityInput: HTMLInputElement,
     *   colorBySelect: HTMLSelectElement,
     *   edgeOpacityInput: HTMLInputElement,
     *   hopsSelect: HTMLSelectElement,
     *   labelZoomInput: HTMLInputElement,
     *   layoutSelect: HTMLSelectElement,
     *   linkDistanceInput: HTMLInputElement,
     *   maxNodesInput: HTMLInputElement,
     *   modeSelect: HTMLSelectElement,
     *   nodeScaleInput: HTMLInputElement,
     *   openButton: HTMLButtonElement,
     *   repulsionInput: HTMLInputElement,
     *   showArrowsCheckbox: HTMLInputElement,
     *   showLabelsCheckbox: HTMLInputElement,
     *   showOrphansCheckbox: HTMLInputElement,
     *   showStubsCheckbox: HTMLInputElement,
     * } | null}
     */
    let activeElements = null;

    const syncTarget = (elements) => {
        if (!elements) {
            return;
        }
        const preferences = normalizeGraphPreferences(options.getPreferences());
        elements.modeSelect.value = preferences.defaultMode;
        elements.layoutSelect.value = preferences.defaultLayoutMode;
        elements.hopsSelect.value = String(preferences.defaultLocalHops);
        elements.colorBySelect.value = preferences.colorBy;
        elements.maxNodesInput.value = String(preferences.maxNodes);
        elements.repulsionInput.value = String(preferences.repulsionPct);
        elements.linkDistanceInput.value = String(preferences.linkDistance);
        elements.centerGravityInput.value = String(preferences.centerGravityPct);
        elements.nodeScaleInput.value = String(preferences.nodeScalePct);
        elements.labelZoomInput.value = String(preferences.labelZoomPct);
        elements.edgeOpacityInput.value = String(preferences.edgeOpacityPct);
        elements.showOrphansCheckbox.checked = preferences.showOrphans;
        elements.showStubsCheckbox.checked = preferences.showStubs;
        elements.showArrowsCheckbox.checked = preferences.showArrows;
        elements.showLabelsCheckbox.checked = preferences.showLabels;
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        const scope =
            typeof options.ui?.dom?.createDisposableScope === "function"
                ? options.ui.dom.createDisposableScope()
                : createFallbackSettingsScope();
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-graph-settings-root";

        const scopeHeader = buildScopeHeader(documentObject);
        const modeRow = buildSelectRow(documentObject, {
            description: "Initial mode when opening a new Graph window.",
            id: "settings-graph-default-mode",
            options: MODE_OPTIONS,
            title: "Default graph mode",
        });
        const layoutRow = buildSelectRow(documentObject, {
            description: "Default spatial layout algorithm for new Graph windows.",
            id: "settings-graph-default-layout",
            options: LAYOUT_OPTIONS,
            title: "Default layout mode",
        });
        const hopsRow = buildSelectRow(documentObject, {
            description: "Default hop distance used in Local neighborhood mode.",
            id: "settings-graph-default-hops",
            options: HOP_OPTIONS,
            title: "Default local hop depth",
        });
        const colorByRow = buildSelectRow(documentObject, {
            description: "Default node color grouping strategy for new Graph windows.",
            id: "settings-graph-color-by",
            options: COLOR_BY_OPTIONS,
            title: "Default color grouping",
        });
        const maxNodesRow = buildNumberRow(documentObject, {
            description: "Maximum indexed documents loaded into a single graph view (100 to 5000).",
            id: "settings-graph-max-nodes",
            max: MAX_MAX_NODES,
            min: MIN_MAX_NODES,
            step: 100,
            title: "Default max nodes",
        });
        const repulsionRow = buildNumberRow(documentObject, {
            description: "Default node repulsion force percentage (25 to 250).",
            id: "settings-graph-repulsion-pct",
            max: MAX_REPULSION_PCT,
            min: MIN_REPULSION_PCT,
            step: 5,
            title: "Default repulsion (%)",
        });
        const linkDistanceRow = buildNumberRow(documentObject, {
            description: "Default target edge spacing in world units (30 to 160).",
            id: "settings-graph-link-distance",
            max: MAX_LINK_DISTANCE,
            min: MIN_LINK_DISTANCE,
            step: 2,
            title: "Default link distance",
        });
        const centerGravityRow = buildNumberRow(documentObject, {
            description: "Default centering force percentage pulling components inward (10 to 250).",
            id: "settings-graph-center-gravity-pct",
            max: MAX_CENTER_GRAVITY_PCT,
            min: MIN_CENTER_GRAVITY_PCT,
            step: 5,
            title: "Default center gravity (%)",
        });
        const nodeScaleRow = buildNumberRow(documentObject, {
            description: "Default node circle size multiplier percentage (60 to 160).",
            id: "settings-graph-node-scale-pct",
            max: MAX_NODE_SCALE_PCT,
            min: MIN_NODE_SCALE_PCT,
            step: 5,
            title: "Default node scale (%)",
        });
        const labelZoomRow = buildNumberRow(documentObject, {
            description: "Default zoom percentage where non-hub node labels begin to appear (20 to 150).",
            id: "settings-graph-label-zoom-pct",
            max: MAX_LABEL_ZOOM_PCT,
            min: MIN_LABEL_ZOOM_PCT,
            step: 5,
            title: "Default label fade zoom (%)",
        });
        const edgeOpacityRow = buildNumberRow(documentObject, {
            description: "Default opacity percentage for normal graph edges (15 to 100).",
            id: "settings-graph-edge-opacity-pct",
            max: MAX_EDGE_OPACITY_PCT,
            min: MIN_EDGE_OPACITY_PCT,
            step: 5,
            title: "Default edge opacity (%)",
        });
        const orphansRow = buildCheckboxRow(documentObject, {
            description: "Include documents with zero resolved inter-document links by default.",
            id: "settings-graph-show-orphans",
            title: "Show orphans by default",
        });
        const stubsRow = buildCheckboxRow(documentObject, {
            description: "Include canonical stub documents (block count is 0) by default.",
            id: "settings-graph-show-stubs",
            title: "Show stubs by default",
        });
        const arrowsRow = buildCheckboxRow(documentObject, {
            description: "Draw directional arrowheads on link edges by default.",
            id: "settings-graph-show-arrows",
            title: "Show directional arrows by default",
        });
        const labelsRow = buildCheckboxRow(documentObject, {
            description: "Display decluttered node title labels on the graph canvas by default.",
            id: "settings-graph-show-labels",
            title: "Show node labels by default",
        });
        const footerRow = buildFooterRow(documentObject);

        root.append(
            scopeHeader,
            modeRow.row,
            layoutRow.row,
            hopsRow.row,
            colorByRow.row,
            maxNodesRow.row,
            repulsionRow.row,
            linkDistanceRow.row,
            centerGravityRow.row,
            nodeScaleRow.row,
            labelZoomRow.row,
            edgeOpacityRow.row,
            orphansRow.row,
            stubsRow.row,
            arrowsRow.row,
            labelsRow.row,
            footerRow.row
        );
        container.replaceChildren(root);

        const mountedElements = {
            centerGravityInput: centerGravityRow.input,
            colorBySelect: colorByRow.select,
            edgeOpacityInput: edgeOpacityRow.input,
            hopsSelect: hopsRow.select,
            labelZoomInput: labelZoomRow.input,
            layoutSelect: layoutRow.select,
            linkDistanceInput: linkDistanceRow.input,
            maxNodesInput: maxNodesRow.input,
            modeSelect: modeRow.select,
            nodeScaleInput: nodeScaleRow.input,
            openButton: footerRow.openButton,
            repulsionInput: repulsionRow.input,
            showArrowsCheckbox: arrowsRow.checkbox,
            showLabelsCheckbox: labelsRow.checkbox,
            showOrphansCheckbox: orphansRow.checkbox,
            showStubsCheckbox: stubsRow.checkbox,
        };
        activeElements = mountedElements;

        scope.on(mountedElements.modeSelect, "change", () => {
            void options.onUpdatePreference(
                "default_mode",
                mountedElements.modeSelect.value,
                "Updated default graph mode."
            );
        });
        scope.on(mountedElements.layoutSelect, "change", () => {
            void options.onUpdatePreference(
                "default_layout_mode",
                mountedElements.layoutSelect.value,
                "Updated default graph layout mode."
            );
        });
        scope.on(mountedElements.hopsSelect, "change", () => {
            void options.onUpdatePreference(
                "default_local_hops",
                Number(mountedElements.hopsSelect.value),
                "Updated default local hop depth."
            );
        });
        scope.on(mountedElements.colorBySelect, "change", () => {
            void options.onUpdatePreference(
                "color_by",
                mountedElements.colorBySelect.value,
                "Updated default graph color grouping."
            );
        });
        bindIntegerInputPreference(scope, mountedElements.maxNodesInput, {
            fallback: () => normalizeGraphPreferences(options.getPreferences()).maxNodes,
            key: "max_nodes",
            max: MAX_MAX_NODES,
            message: "Updated default max nodes.",
            min: MIN_MAX_NODES,
            onUpdatePreference: options.onUpdatePreference,
        });
        bindIntegerInputPreference(scope, mountedElements.repulsionInput, {
            fallback: () => normalizeGraphPreferences(options.getPreferences()).repulsionPct,
            key: "repulsion_pct",
            max: MAX_REPULSION_PCT,
            message: "Updated default graph repulsion.",
            min: MIN_REPULSION_PCT,
            onUpdatePreference: options.onUpdatePreference,
        });
        bindIntegerInputPreference(scope, mountedElements.linkDistanceInput, {
            fallback: () => normalizeGraphPreferences(options.getPreferences()).linkDistance,
            key: "link_distance",
            max: MAX_LINK_DISTANCE,
            message: "Updated default link distance.",
            min: MIN_LINK_DISTANCE,
            onUpdatePreference: options.onUpdatePreference,
        });
        bindIntegerInputPreference(scope, mountedElements.centerGravityInput, {
            fallback: () => normalizeGraphPreferences(options.getPreferences()).centerGravityPct,
            key: "center_gravity_pct",
            max: MAX_CENTER_GRAVITY_PCT,
            message: "Updated default center gravity.",
            min: MIN_CENTER_GRAVITY_PCT,
            onUpdatePreference: options.onUpdatePreference,
        });
        bindIntegerInputPreference(scope, mountedElements.nodeScaleInput, {
            fallback: () => normalizeGraphPreferences(options.getPreferences()).nodeScalePct,
            key: "node_scale_pct",
            max: MAX_NODE_SCALE_PCT,
            message: "Updated default node scale.",
            min: MIN_NODE_SCALE_PCT,
            onUpdatePreference: options.onUpdatePreference,
        });
        bindIntegerInputPreference(scope, mountedElements.labelZoomInput, {
            fallback: () => normalizeGraphPreferences(options.getPreferences()).labelZoomPct,
            key: "label_zoom_pct",
            max: MAX_LABEL_ZOOM_PCT,
            message: "Updated default label fade zoom.",
            min: MIN_LABEL_ZOOM_PCT,
            onUpdatePreference: options.onUpdatePreference,
        });
        bindIntegerInputPreference(scope, mountedElements.edgeOpacityInput, {
            fallback: () => normalizeGraphPreferences(options.getPreferences()).edgeOpacityPct,
            key: "edge_opacity_pct",
            max: MAX_EDGE_OPACITY_PCT,
            message: "Updated default edge opacity.",
            min: MIN_EDGE_OPACITY_PCT,
            onUpdatePreference: options.onUpdatePreference,
        });
        scope.on(mountedElements.showOrphansCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_orphans",
                mountedElements.showOrphansCheckbox.checked,
                "Updated default orphan visibility."
            );
        });
        scope.on(mountedElements.showStubsCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_stubs",
                mountedElements.showStubsCheckbox.checked,
                "Updated default stub visibility."
            );
        });
        scope.on(mountedElements.showArrowsCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_arrows",
                mountedElements.showArrowsCheckbox.checked,
                "Updated default directional arrows setting."
            );
        });
        scope.on(mountedElements.showLabelsCheckbox, "change", () => {
            void options.onUpdatePreference(
                "show_labels",
                mountedElements.showLabelsCheckbox.checked,
                "Updated default node labels setting."
            );
        });
        scope.on(mountedElements.openButton, "click", () => {
            options.onOpenGraph();
        });

        syncTarget(mountedElements);
        return () => {
            if (activeElements === mountedElements) {
                activeElements = null;
            }
            scope.dispose();
        };
    };

    return { mount, sync };
}

function bindIntegerInputPreference(scope, inputElement, spec) {
    scope.on(inputElement, "change", () => {
        const clamped = clampGraphInt(
            inputElement.value,
            spec.min,
            spec.max,
            spec.fallback()
        );
        inputElement.value = String(clamped);
        void spec.onUpdatePreference(spec.key, clamped, spec.message);
    });
}

/**
 * Builds one checkbox preference row inside `Settings -> Graph`.
 * @param {Document} documentObject DOM factory.
 * @param {{ description: string, id: string, title: string }} descriptor Row metadata.
 * @returns {{ checkbox: HTMLInputElement, row: HTMLDivElement }}
 */
function buildCheckboxRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = descriptor.id;
    checkbox.setAttribute("aria-label", descriptor.title);
    row.appendChild(checkbox);
    return { checkbox, row };
}

/**
 * Builds the launcher footer row inside `Settings -> Graph`.
 * @param {Document} documentObject DOM factory.
 * @returns {{ openButton: HTMLButtonElement, row: HTMLDivElement }}
 */
function buildFooterRow(documentObject) {
    const row = buildSettingsRowShell(
        documentObject,
        "Graph workspace",
        "Open a new interactive Graph window for the active vault."
    );
    const openButton = documentObject.createElement("button");
    openButton.type = "button";
    openButton.className = "btn btn-xs";
    openButton.textContent = "Open Graph";
    row.appendChild(openButton);
    return { openButton, row };
}

function buildNumberRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const input = documentObject.createElement("input");
    input.type = "number";
    input.id = descriptor.id;
    input.className = "text-input app-graph-settings-number";
    input.min = String(descriptor.min);
    input.max = String(descriptor.max);
    input.step = String(descriptor.step);
    input.setAttribute("aria-label", descriptor.title);
    row.appendChild(input);
    return { input, row };
}

/**
 * Builds the top scope indicator header for `Settings -> Graph`.
 * @param {Document} documentObject DOM factory.
 * @returns {HTMLDivElement}
 */
function buildScopeHeader(documentObject) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const labelRow = documentObject.createElement("div");
    labelRow.className = "settings-label-row";

    const heading = documentObject.createElement("div");
    heading.className = "settings-label";
    heading.textContent = "Default graph settings";

    const scopeBadge = documentObject.createElement("span");
    scopeBadge.className = "settings-scope-badge";
    scopeBadge.setAttribute("data-settings-scope-badge", "device");
    scopeBadge.textContent = "This device";

    labelRow.append(heading, scopeBadge);

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent =
        "Default mode, layout, physics, and display options apply to this device. Saved color-group presets sync with the active vault.";

    info.append(labelRow, note);
    row.appendChild(info);
    return row;
}

/**
 * Builds one `<select>` preference row inside `Settings -> Graph`.
 * @param {Document} documentObject DOM factory.
 * @param {{ description: string, id: string, options: ReadonlyArray<readonly [string, string]>, title: string }} descriptor Row metadata.
 * @returns {{ row: HTMLDivElement, select: HTMLSelectElement }}
 */
function buildSelectRow(documentObject, descriptor) {
    const row = buildSettingsRowShell(documentObject, descriptor.title, descriptor.description);
    const select = documentObject.createElement("select");
    select.id = descriptor.id;
    select.className = "select-input";
    select.setAttribute("aria-label", descriptor.title);
    for (const [value, label] of descriptor.options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = value;
        optionElement.textContent = label;
        select.appendChild(optionElement);
    }
    row.appendChild(select);
    return { row, select };
}

/**
 * Builds the shared two-column settings row wrapper.
 * @param {Document} documentObject DOM factory.
 * @param {string} title Row heading.
 * @param {string} description Concise explanation text.
 * @returns {HTMLDivElement}
 */
function buildSettingsRowShell(documentObject, title, description) {
    const row = documentObject.createElement("div");
    row.className = "settings-row";

    const info = documentObject.createElement("div");
    info.className = "settings-row-info";

    const heading = documentObject.createElement("div");
    heading.className = "settings-label";
    heading.textContent = title;

    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent = description;

    info.append(heading, note);
    row.appendChild(info);
    return row;
}

/**
 * Minimal fallback listener scope when a bare test caller omits `ui.dom.createDisposableScope`.
 */
function createFallbackSettingsScope() {
    /** @type {Array<() => void>} */
    const cleanups = [];
    return {
        dispose() {
            for (const cleanup of [...cleanups].reverse()) {
                cleanup();
            }
            cleanups.length = 0;
        },
        on(target, eventType, listener) {
            target.addEventListener(eventType, listener);
            cleanups.push(() => target.removeEventListener(eventType, listener));
        },
    };
}
