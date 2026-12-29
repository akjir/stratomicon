// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM Left `Physics and layout` `WindowShell` drawer renderer for the optional Core
 * `app-graph` plugin. Keeps layout selector and range sliders persistently mounted so dragging
 * controls in real time never loses pointer capture or keyboard focus.
 */

import {
    MAX_CENTER_GRAVITY_PCT,
    MAX_EDGE_OPACITY_PCT,
    MAX_LABEL_ZOOM_PCT,
    MAX_LINK_DISTANCE,
    MAX_MAX_NODES,
    MAX_NODE_SCALE_PCT,
    MAX_REPULSION_PCT,
    MIN_CENTER_GRAVITY_PCT,
    MIN_EDGE_OPACITY_PCT,
    MIN_LABEL_ZOOM_PCT,
    MIN_LINK_DISTANCE,
    MIN_MAX_NODES,
    MIN_NODE_SCALE_PCT,
    MIN_REPULSION_PCT,
} from "./graph_state.js";

/** @typedef {import("./graph_state.js").GraphLayoutMode} GraphLayoutMode */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */

/**
 * @typedef {{
 *   container: HTMLElement,
 *   documentObject: Document,
 *   onCommitMaxNodes: (maxNodes: number) => void,
 *   onPatchPhysics: (patch: Partial<GraphWindowState>) => void,
 *   onResetPhysics: () => void,
 *   onScatterLayout: () => void,
 *   windowState: GraphWindowState,
 * }} PhysicsDrawerRenderOptions
 */

/**
 * @typedef {{
 *   input: HTMLInputElement,
 *   readout: HTMLSpanElement,
 *   row: HTMLDivElement,
 * }} SliderControl
 */

/**
 * @typedef {{
 *   centerGravity: SliderControl,
 *   edgeOpacity: SliderControl,
 *   labelZoom: SliderControl,
 *   latestOptions: PhysicsDrawerRenderOptions,
 *   layoutSelect: HTMLSelectElement,
 *   linkDistance: SliderControl,
 *   maxNodes: SliderControl,
 *   nodeScale: SliderControl,
 *   repulsion: SliderControl,
 *   root: HTMLDivElement,
 * }} MountedPhysicsDrawerState
 */

/** @type {ReadonlyArray<readonly [GraphLayoutMode, string]>} */
const LAYOUT_MODE_OPTIONS = Object.freeze([
    ["force", "Force-directed"],
    ["clustered", "Clustered by group"],
    ["radial", "Radial rings"],
    ["hierarchical", "Hierarchical DAG"],
]);

/** @type {WeakMap<HTMLElement, MountedPhysicsDrawerState>} */
const mountedPhysicsDrawers = new WeakMap();

/**
 * Renders or updates the Left `Physics and layout` drawer inside an `app-graph:graph` window.
 * @param {PhysicsDrawerRenderOptions} options Drawer dependencies.
 */
export function renderPhysicsDrawer(options) {
    const { container, documentObject, windowState } = options;

    let mounted = mountedPhysicsDrawers.get(container) ?? null;
    if (mounted === null || !Array.from(container.children ?? []).includes(mounted.root)) {
        mounted = mountPersistentPhysicsDrawer(documentObject, options);
        mountedPhysicsDrawers.set(container, mounted);
        container.replaceChildren(mounted.root);
    } else {
        mounted.latestOptions = options;
    }

    mounted.layoutSelect.value = windowState.layoutMode;
    syncSliderValue(mounted.maxNodes, windowState.maxNodes, `${windowState.maxNodes}`);
    syncSliderValue(mounted.repulsion, windowState.repulsionPct, `${windowState.repulsionPct}%`);
    syncSliderValue(mounted.linkDistance, windowState.linkDistance, `${windowState.linkDistance}`);
    syncSliderValue(
        mounted.centerGravity,
        windowState.centerGravityPct,
        `${windowState.centerGravityPct}%`
    );
    syncSliderValue(mounted.nodeScale, windowState.nodeScalePct, `${windowState.nodeScalePct}%`);
    syncSliderValue(mounted.labelZoom, windowState.labelZoomPct, `${windowState.labelZoomPct}%`);
    syncSliderValue(
        mounted.edgeOpacity,
        windowState.edgeOpacityPct,
        `${windowState.edgeOpacityPct}%`
    );

    const isForceLayout =
        windowState.layoutMode === "force" || windowState.layoutMode === "clustered";
    mounted.repulsion.input.disabled = !isForceLayout;
    mounted.centerGravity.input.disabled = !isForceLayout;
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

function buildSliderControl(documentObject, config) {
    const row = documentObject.createElement("div");
    row.className = "app-graph-slider-row";

    const labelRow = documentObject.createElement("div");
    labelRow.className = "app-graph-slider-header";

    const label = documentObject.createElement("label");
    label.className = "app-graph-slider-label";
    label.textContent = config.label;

    const readout = documentObject.createElement("span");
    readout.className = "app-graph-count-pill";
    readout.textContent = config.initialReadout;

    labelRow.append(label, readout);

    const input = documentObject.createElement("input");
    input.type = "range";
    input.className = "app-graph-slider-input";
    input.min = String(config.min);
    input.max = String(config.max);
    input.step = String(config.step);
    input.value = String(config.value);
    input.setAttribute("aria-label", config.label);

    row.append(labelRow, input);
    return { input, readout, row };
}

function mountPersistentPhysicsDrawer(documentObject, initialOptions) {
    const root = documentObject.createElement("div");
    root.className = "app-graph-drawer-body";

    const layoutSection = buildDrawerSection(documentObject, "Layout mode");
    const layoutSelect = documentObject.createElement("select");
    layoutSelect.className = "select-input app-graph-drawer-select";
    layoutSelect.setAttribute("aria-label", "Graph layout mode");
    for (const [value, label] of LAYOUT_MODE_OPTIONS) {
        const option = documentObject.createElement("option");
        option.value = value;
        option.textContent = label;
        layoutSelect.appendChild(option);
    }
    layoutSection.appendChild(layoutSelect);

    const maxNodes = buildSliderControl(documentObject, {
        initialReadout: `${initialOptions.windowState.maxNodes}`,
        label: "Max nodes",
        max: MAX_MAX_NODES,
        min: MIN_MAX_NODES,
        step: 100,
        value: initialOptions.windowState.maxNodes,
    });
    layoutSection.appendChild(maxNodes.row);

    const forcesSection = buildDrawerSection(documentObject, "Forces");
    const repulsion = buildSliderControl(documentObject, {
        initialReadout: `${initialOptions.windowState.repulsionPct}%`,
        label: "Repulsion",
        max: MAX_REPULSION_PCT,
        min: MIN_REPULSION_PCT,
        step: 5,
        value: initialOptions.windowState.repulsionPct,
    });
    const linkDistance = buildSliderControl(documentObject, {
        initialReadout: `${initialOptions.windowState.linkDistance}`,
        label: "Link distance",
        max: MAX_LINK_DISTANCE,
        min: MIN_LINK_DISTANCE,
        step: 2,
        value: initialOptions.windowState.linkDistance,
    });
    const centerGravity = buildSliderControl(documentObject, {
        initialReadout: `${initialOptions.windowState.centerGravityPct}%`,
        label: "Center gravity",
        max: MAX_CENTER_GRAVITY_PCT,
        min: MIN_CENTER_GRAVITY_PCT,
        step: 5,
        value: initialOptions.windowState.centerGravityPct,
    });
    forcesSection.append(repulsion.row, linkDistance.row, centerGravity.row);

    const displaySection = buildDrawerSection(documentObject, "Display");
    const nodeScale = buildSliderControl(documentObject, {
        initialReadout: `${initialOptions.windowState.nodeScalePct}%`,
        label: "Node size",
        max: MAX_NODE_SCALE_PCT,
        min: MIN_NODE_SCALE_PCT,
        step: 5,
        value: initialOptions.windowState.nodeScalePct,
    });
    const labelZoom = buildSliderControl(documentObject, {
        initialReadout: `${initialOptions.windowState.labelZoomPct}%`,
        label: "Label fade threshold",
        max: MAX_LABEL_ZOOM_PCT,
        min: MIN_LABEL_ZOOM_PCT,
        step: 5,
        value: initialOptions.windowState.labelZoomPct,
    });
    const edgeOpacity = buildSliderControl(documentObject, {
        initialReadout: `${initialOptions.windowState.edgeOpacityPct}%`,
        label: "Edge opacity",
        max: MAX_EDGE_OPACITY_PCT,
        min: MIN_EDGE_OPACITY_PCT,
        step: 5,
        value: initialOptions.windowState.edgeOpacityPct,
    });
    displaySection.append(nodeScale.row, labelZoom.row, edgeOpacity.row);

    const actionsSection = buildDrawerSection(documentObject, "Actions");
    const actionStack = documentObject.createElement("div");
    actionStack.className = "app-graph-action-stack";

    const scatterButton = documentObject.createElement("button");
    scatterButton.type = "button";
    scatterButton.className = "btn";
    scatterButton.textContent = "Scatter / Re-layout";

    const resetButton = documentObject.createElement("button");
    resetButton.type = "button";
    resetButton.className = "btn";
    resetButton.textContent = "Reset physics";

    actionStack.append(scatterButton, resetButton);
    actionsSection.appendChild(actionStack);

    root.append(layoutSection, forcesSection, displaySection, actionsSection);

    /** @type {MountedPhysicsDrawerState} */
    const state = {
        centerGravity,
        edgeOpacity,
        labelZoom,
        latestOptions: initialOptions,
        layoutSelect,
        linkDistance,
        maxNodes,
        nodeScale,
        repulsion,
        root,
    };

    layoutSelect.addEventListener("change", () => {
        state.latestOptions.onPatchPhysics({
            layoutMode: /** @type {GraphLayoutMode} */ (layoutSelect.value),
        });
    });

    maxNodes.input.addEventListener("input", () => {
        maxNodes.readout.textContent = maxNodes.input.value;
    });
    maxNodes.input.addEventListener("change", () => {
        const parsed = Number.parseInt(maxNodes.input.value, 10);
        if (Number.isFinite(parsed)) {
            state.latestOptions.onCommitMaxNodes(parsed);
        }
    });

    repulsion.input.addEventListener("input", () => {
        const value = Number.parseInt(repulsion.input.value, 10);
        if (Number.isFinite(value)) {
            repulsion.readout.textContent = `${value}%`;
            state.latestOptions.onPatchPhysics({ repulsionPct: value });
        }
    });
    linkDistance.input.addEventListener("input", () => {
        const value = Number.parseInt(linkDistance.input.value, 10);
        if (Number.isFinite(value)) {
            linkDistance.readout.textContent = `${value}`;
            state.latestOptions.onPatchPhysics({ linkDistance: value });
        }
    });
    centerGravity.input.addEventListener("input", () => {
        const value = Number.parseInt(centerGravity.input.value, 10);
        if (Number.isFinite(value)) {
            centerGravity.readout.textContent = `${value}%`;
            state.latestOptions.onPatchPhysics({ centerGravityPct: value });
        }
    });
    nodeScale.input.addEventListener("input", () => {
        const value = Number.parseInt(nodeScale.input.value, 10);
        if (Number.isFinite(value)) {
            nodeScale.readout.textContent = `${value}%`;
            state.latestOptions.onPatchPhysics({ nodeScalePct: value });
        }
    });
    labelZoom.input.addEventListener("input", () => {
        const value = Number.parseInt(labelZoom.input.value, 10);
        if (Number.isFinite(value)) {
            labelZoom.readout.textContent = `${value}%`;
            state.latestOptions.onPatchPhysics({ labelZoomPct: value });
        }
    });
    edgeOpacity.input.addEventListener("input", () => {
        const value = Number.parseInt(edgeOpacity.input.value, 10);
        if (Number.isFinite(value)) {
            edgeOpacity.readout.textContent = `${value}%`;
            state.latestOptions.onPatchPhysics({ edgeOpacityPct: value });
        }
    });

    scatterButton.addEventListener("click", () => {
        state.latestOptions.onScatterLayout();
    });
    resetButton.addEventListener("click", () => {
        state.latestOptions.onResetPhysics();
    });

    return state;
}

function syncSliderValue(control, value, readoutText) {
    const stringValue = String(value);
    if (control.input.value !== stringValue) {
        control.input.value = stringValue;
    }
    control.readout.textContent = readoutText;
}
