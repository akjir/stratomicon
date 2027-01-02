// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Settings -> Graph` view controller persisting device-local `app-graph`
 * default mode, local hop depth, color grouping, physics, and display preferences in the
 * device-local settings store (`settings.json`).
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

/** @type {ReadonlyArray<UiSelectOption>} */
const COLOR_BY_OPTIONS = Object.freeze([
    Object.freeze({ label: "Neutral (custom groups)", value: "custom" }),
    Object.freeze({ label: "Directive", value: "directive" }),
    Object.freeze({ label: "Tag", value: "tag" }),
    Object.freeze({ label: "Folder", value: "folder" }),
    Object.freeze({ label: "Entity field", value: "field" }),
    Object.freeze({ label: "Recency", value: "recency" }),
    Object.freeze({ label: "Validation", value: "validation" }),
]);

/** @type {ReadonlyArray<UiSelectOption>} */
const HOP_OPTIONS = Object.freeze(
    Array.from({ length: MAX_LOCAL_HOPS - MIN_LOCAL_HOPS + 1 }, (_, index) => {
        const hops = MIN_LOCAL_HOPS + index;
        return Object.freeze({
            label: hops === 1 ? "1 hop" : `${hops} hops`,
            value: String(hops),
        });
    })
);

/** @type {ReadonlyArray<UiSelectOption>} */
const LAYOUT_OPTIONS = Object.freeze([
    Object.freeze({ label: "Force-directed", value: "force" }),
    Object.freeze({ label: "Clustered by group", value: "clustered" }),
    Object.freeze({ label: "Radial rings", value: "radial" }),
    Object.freeze({ label: "Hierarchical DAG", value: "hierarchical" }),
]);

/** @type {ReadonlyArray<UiSelectOption>} */
const MODE_OPTIONS = Object.freeze([
    Object.freeze({ label: "Global vault graph", value: "global" }),
    Object.freeze({ label: "Local neighborhood", value: "local" }),
]);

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
     *   repulsionInput: HTMLInputElement,
     *   showArrowsToggle: UiToggleHandle,
     *   showLabelsToggle: UiToggleHandle,
     *   showOrphansToggle: UiToggleHandle,
     *   showStubsToggle: UiToggleHandle,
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
        elements.showOrphansToggle.setChecked(preferences.showOrphans);
        elements.showStubsToggle.setChecked(preferences.showStubs);
        elements.showArrowsToggle.setChecked(preferences.showArrows);
        elements.showLabelsToggle.setChecked(preferences.showLabels);
    };

    const sync = () => {
        syncTarget(activeElements);
    };

    const mount = (container) => {
        const ui = options.ui ?? null;
        const scope =
            typeof ui?.dom?.createDisposableScope === "function"
                ? ui.dom.createDisposableScope()
                : createFallbackSettingsScope();
        const documentObject = options.documentObject;
        const root = documentObject.createElement("div");
        root.className = "app-graph-settings-root";

        const scopeBadge = buildBadgeControl(documentObject, ui, {
            attrs: { "data-settings-scope-badge": "device" },
            className: "settings-scope-badge",
            label: "This device",
            tone: "neutral",
        });

        const modeField = buildSelectField(documentObject, ui, scope.signal, {
            description: "Initial mode when opening a new Graph window.",
            id: "settings-graph-default-mode",
            onChange: (value) => {
                void options.onUpdatePreference(
                    "default_mode",
                    value,
                    "Updated default graph mode."
                );
            },
            options: MODE_OPTIONS,
            title: "Default graph mode",
        });
        const layoutField = buildSelectField(documentObject, ui, scope.signal, {
            description: "Default spatial layout algorithm for new Graph windows.",
            id: "settings-graph-default-layout",
            onChange: (value) => {
                void options.onUpdatePreference(
                    "default_layout_mode",
                    value,
                    "Updated default graph layout mode."
                );
            },
            options: LAYOUT_OPTIONS,
            title: "Default layout mode",
        });
        const hopsField = buildSelectField(documentObject, ui, scope.signal, {
            description: "Default hop distance used in Local neighborhood mode.",
            id: "settings-graph-default-hops",
            onChange: (value) => {
                void options.onUpdatePreference(
                    "default_local_hops",
                    Number(value),
                    "Updated default local hop depth."
                );
            },
            options: HOP_OPTIONS,
            title: "Default local hop depth",
        });
        const colorByField = buildSelectField(documentObject, ui, scope.signal, {
            description: "Default node color grouping strategy for new Graph windows.",
            id: "settings-graph-color-by",
            onChange: (value) => {
                void options.onUpdatePreference(
                    "color_by",
                    value,
                    "Updated default graph color grouping."
                );
            },
            options: COLOR_BY_OPTIONS,
            title: "Default color grouping",
        });

        const modeAndLayoutSection = buildSectionContainer(documentObject, ui, {
            actions: scopeBadge,
            children: [modeField.root, layoutField.root, hopsField.root, colorByField.root],
            className: "app-graph-settings-section",
            description:
                "Default mode, layout, physics, and display options apply to this device. Saved color-group presets sync with the active vault.",
            title: "Mode and layout",
        });

        const maxNodesField = buildNumberField(documentObject, ui, scope.signal, {
            description: "Maximum indexed documents loaded into a single graph view (100 to 5000).",
            fallback: () => normalizeGraphPreferences(options.getPreferences()).maxNodes,
            id: "settings-graph-max-nodes",
            key: "max_nodes",
            max: MAX_MAX_NODES,
            message: "Updated default max nodes.",
            min: MIN_MAX_NODES,
            onUpdatePreference: options.onUpdatePreference,
            step: 100,
            title: "Default max nodes",
        });
        const repulsionField = buildNumberField(documentObject, ui, scope.signal, {
            description: "Default node repulsion force percentage (25 to 250).",
            fallback: () => normalizeGraphPreferences(options.getPreferences()).repulsionPct,
            id: "settings-graph-repulsion-pct",
            key: "repulsion_pct",
            max: MAX_REPULSION_PCT,
            message: "Updated default graph repulsion.",
            min: MIN_REPULSION_PCT,
            onUpdatePreference: options.onUpdatePreference,
            step: 5,
            title: "Default repulsion (%)",
        });
        const linkDistanceField = buildNumberField(documentObject, ui, scope.signal, {
            description: "Default target edge spacing in world units (30 to 160).",
            fallback: () => normalizeGraphPreferences(options.getPreferences()).linkDistance,
            id: "settings-graph-link-distance",
            key: "link_distance",
            max: MAX_LINK_DISTANCE,
            message: "Updated default link distance.",
            min: MIN_LINK_DISTANCE,
            onUpdatePreference: options.onUpdatePreference,
            step: 2,
            title: "Default link distance",
        });
        const centerGravityField = buildNumberField(documentObject, ui, scope.signal, {
            description: "Default centering force percentage pulling components inward (10 to 250).",
            fallback: () => normalizeGraphPreferences(options.getPreferences()).centerGravityPct,
            id: "settings-graph-center-gravity-pct",
            key: "center_gravity_pct",
            max: MAX_CENTER_GRAVITY_PCT,
            message: "Updated default center gravity.",
            min: MIN_CENTER_GRAVITY_PCT,
            onUpdatePreference: options.onUpdatePreference,
            step: 5,
            title: "Default center gravity (%)",
        });
        const nodeScaleField = buildNumberField(documentObject, ui, scope.signal, {
            description: "Default node circle size multiplier percentage (60 to 160).",
            fallback: () => normalizeGraphPreferences(options.getPreferences()).nodeScalePct,
            id: "settings-graph-node-scale-pct",
            key: "node_scale_pct",
            max: MAX_NODE_SCALE_PCT,
            message: "Updated default node scale.",
            min: MIN_NODE_SCALE_PCT,
            onUpdatePreference: options.onUpdatePreference,
            step: 5,
            title: "Default node scale (%)",
        });
        const labelZoomField = buildNumberField(documentObject, ui, scope.signal, {
            description:
                "Default zoom percentage where non-hub node labels begin to appear (20 to 150).",
            fallback: () => normalizeGraphPreferences(options.getPreferences()).labelZoomPct,
            id: "settings-graph-label-zoom-pct",
            key: "label_zoom_pct",
            max: MAX_LABEL_ZOOM_PCT,
            message: "Updated default label fade zoom.",
            min: MIN_LABEL_ZOOM_PCT,
            onUpdatePreference: options.onUpdatePreference,
            step: 5,
            title: "Default label fade zoom (%)",
        });
        const edgeOpacityField = buildNumberField(documentObject, ui, scope.signal, {
            description: "Default opacity percentage for normal graph edges (15 to 100).",
            fallback: () => normalizeGraphPreferences(options.getPreferences()).edgeOpacityPct,
            id: "settings-graph-edge-opacity-pct",
            key: "edge_opacity_pct",
            max: MAX_EDGE_OPACITY_PCT,
            message: "Updated default edge opacity.",
            min: MIN_EDGE_OPACITY_PCT,
            onUpdatePreference: options.onUpdatePreference,
            step: 5,
            title: "Default edge opacity (%)",
        });

        const physicsAndCanvasSection = buildSectionContainer(documentObject, ui, {
            children: [
                maxNodesField.root,
                repulsionField.root,
                linkDistanceField.root,
                centerGravityField.root,
                nodeScaleField.root,
                labelZoomField.root,
                edgeOpacityField.root,
            ],
            className: "app-graph-settings-section",
            description: "Force-simulation bounds, node sizing, and canvas density defaults.",
            title: "Physics and canvas",
        });

        const showOrphansToggle = buildToggleControl(documentObject, ui, scope.signal, {
            description: "Include documents with zero resolved inter-document links by default.",
            id: "settings-graph-show-orphans",
            label: "Show orphans by default",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "show_orphans",
                    checked,
                    "Updated default orphan visibility."
                );
            },
        });
        const showStubsToggle = buildToggleControl(documentObject, ui, scope.signal, {
            description: "Include canonical stub documents (block count is 0) by default.",
            id: "settings-graph-show-stubs",
            label: "Show stubs by default",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "show_stubs",
                    checked,
                    "Updated default stub visibility."
                );
            },
        });
        const showArrowsToggle = buildToggleControl(documentObject, ui, scope.signal, {
            description: "Draw directional arrowheads on link edges by default.",
            id: "settings-graph-show-arrows",
            label: "Show directional arrows by default",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "show_arrows",
                    checked,
                    "Updated default directional arrows setting."
                );
            },
        });
        const showLabelsToggle = buildToggleControl(documentObject, ui, scope.signal, {
            description: "Display decluttered node title labels on the graph canvas by default.",
            id: "settings-graph-show-labels",
            label: "Show node labels by default",
            onChange: (checked) => {
                void options.onUpdatePreference(
                    "show_labels",
                    checked,
                    "Updated default node labels setting."
                );
            },
        });

        const openButton = buildActionButton(documentObject, ui, scope.signal, {
            label: "Open Graph",
            onClick: () => options.onOpenGraph(),
            size: "xs",
        });

        const visibilitySection = buildSectionContainer(documentObject, ui, {
            actions: openButton,
            children: [
                showOrphansToggle.root,
                showStubsToggle.root,
                showArrowsToggle.root,
                showLabelsToggle.root,
            ],
            className: "app-graph-settings-section",
            description: "Default graph node and edge visibility flags for new windows.",
            title: "Visibility",
        });

        root.append(
            modeAndLayoutSection.root,
            physicsAndCanvasSection.root,
            visibilitySection.root
        );
        container.replaceChildren(root);

        const mountedElements = {
            centerGravityInput: centerGravityField.input,
            colorBySelect: colorByField.select,
            edgeOpacityInput: edgeOpacityField.input,
            hopsSelect: hopsField.select,
            labelZoomInput: labelZoomField.input,
            layoutSelect: layoutField.select,
            linkDistanceInput: linkDistanceField.input,
            maxNodesInput: maxNodesField.input,
            modeSelect: modeField.select,
            nodeScaleInput: nodeScaleField.input,
            repulsionInput: repulsionField.input,
            showArrowsToggle,
            showLabelsToggle,
            showOrphansToggle,
            showStubsToggle,
        };
        activeElements = mountedElements;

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

function buildActionButton(documentObject, ui, signal, spec) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            label: spec.label,
            onClick: spec.onClick,
            signal,
            size: spec.size,
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = spec.size === "xs" ? "btn btn-xs" : "btn";
    button.textContent = spec.label;
    button.addEventListener("click", spec.onClick, signal ? { signal } : undefined);
    return button;
}

function buildBadgeControl(documentObject, ui, options) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, options);
    }
    const badge = documentObject.createElement("span");
    badge.className = String(options.className ?? "settings-scope-badge");
    for (const [key, value] of Object.entries(options.attrs ?? {})) {
        if (typeof value === "string") {
            badge.setAttribute(key, value);
        }
    }
    badge.textContent = options.label;
    return badge;
}

function buildNumberField(documentObject, ui, signal, descriptor) {
    const handleChange = (rawValue, inputElement) => {
        const clamped = clampGraphInt(
            rawValue,
            descriptor.min,
            descriptor.max,
            descriptor.fallback()
        );
        inputElement.value = String(clamped);
        void descriptor.onUpdatePreference(descriptor.key, clamped, descriptor.message);
    };

    /** @type {HTMLInputElement} */
    let input;
    if (typeof ui?.components?.createInput === "function") {
        input = ui.components.createInput(documentObject, {
            ariaLabel: descriptor.title,
            attrs: {
                id: descriptor.id,
                max: String(descriptor.max),
                min: String(descriptor.min),
                step: String(descriptor.step),
            },
            className: "app-graph-settings-number",
            onChange: (value) => handleChange(value, input),
            signal,
            size: "sm",
            type: "number",
        });
    } else {
        input = documentObject.createElement("input");
        input.type = "number";
        input.id = descriptor.id;
        input.className = "text-input app-graph-settings-number";
        input.min = String(descriptor.min);
        input.max = String(descriptor.max);
        input.step = String(descriptor.step);
        input.setAttribute("aria-label", descriptor.title);
        input.addEventListener("change", () => handleChange(input.value, input), { signal });
    }

    const field = buildFieldWrapper(documentObject, ui, {
        control: input,
        hint: descriptor.description,
        id: descriptor.id,
        label: descriptor.title,
    });
    return { input, root: field.root };
}

function buildFieldWrapper(documentObject, ui, options) {
    if (typeof ui?.components?.createField === "function") {
        return ui.components.createField(documentObject, options);
    }
    const root = documentObject.createElement("div");
    root.className = "settings-row";
    const info = documentObject.createElement("div");
    info.className = "settings-row-info";
    const labelNode = documentObject.createElement("label");
    labelNode.className = "settings-label";
    labelNode.textContent = options.label;
    if (options.id) {
        labelNode.setAttribute("for", options.id);
    }
    info.appendChild(labelNode);
    if (options.hint) {
        const note = documentObject.createElement("p");
        note.className = "muted-note";
        note.textContent = options.hint;
        info.appendChild(note);
    }
    root.append(info, options.control);
    return { root };
}

function buildSectionContainer(documentObject, ui, options) {
    if (typeof ui?.components?.createSection === "function") {
        return ui.components.createSection(documentObject, options);
    }
    const root = documentObject.createElement("section");
    root.className = String(options.className ?? "app-graph-settings-section");
    if (options.title) {
        const heading = documentObject.createElement("h3");
        heading.textContent = options.title;
        root.appendChild(heading);
    }
    if (options.actions) {
        root.appendChild(options.actions);
    }
    for (const child of Array.isArray(options.children) ? options.children : []) {
        root.appendChild(child);
    }
    return { root };
}

function buildSelectField(documentObject, ui, signal, descriptor) {
    /** @type {HTMLSelectElement} */
    let select;
    if (typeof ui?.components?.createSelect === "function") {
        select = ui.components.createSelect(documentObject, {
            ariaLabel: descriptor.title,
            attrs: { id: descriptor.id },
            onChange: (value) => descriptor.onChange(value),
            options: descriptor.options,
            signal,
            size: "sm",
        });
    } else {
        select = documentObject.createElement("select");
        select.id = descriptor.id;
        select.className = "select-input";
        select.setAttribute("aria-label", descriptor.title);
        for (const optionItem of descriptor.options) {
            const optionElement = documentObject.createElement("option");
            optionElement.value = optionItem.value;
            optionElement.textContent = optionItem.label;
            select.appendChild(optionElement);
        }
        select.addEventListener("change", () => descriptor.onChange(select.value), { signal });
    }

    const field = buildFieldWrapper(documentObject, ui, {
        control: select,
        hint: descriptor.description,
        id: descriptor.id,
        label: descriptor.title,
    });
    return { root: field.root, select };
}

function buildToggleControl(documentObject, ui, signal, descriptor) {
    if (typeof ui?.components?.createToggle === "function") {
        const handle = ui.components.createToggle(documentObject, {
            ariaLabel: descriptor.label,
            description: descriptor.description,
            label: descriptor.label,
            onChange: descriptor.onChange,
            signal,
        });
        handle.button.id = descriptor.id;
        return handle;
    }
    let checked = false;
    const root = documentObject.createElement("div");
    root.className = "skit-toggle-row settings-row";
    const info = documentObject.createElement("div");
    info.className = "skit-toggle-info";
    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "skit-toggle-label";
    labelSpan.textContent = descriptor.label;
    info.appendChild(labelSpan);
    if (typeof descriptor.description === "string" && descriptor.description.length > 0) {
        const desc = documentObject.createElement("span");
        desc.className = "skit-toggle-description";
        desc.textContent = descriptor.description;
        info.appendChild(desc);
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.id = descriptor.id;
    button.className = "skit-toggle";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-label", descriptor.label);
    button.setAttribute("aria-checked", "false");
    const thumb = documentObject.createElement("span");
    thumb.className = "skit-toggle-thumb";
    button.appendChild(thumb);
    const setChecked = (next) => {
        checked = Boolean(next);
        button.setAttribute("aria-checked", String(checked));
    };
    Object.defineProperty(button, "checked", {
        configurable: true,
        get: () => checked,
        set: (next) => {
            setChecked(next);
        },
    });
    button.addEventListener(
        "click",
        () => {
            if (button.disabled) {
                return;
            }
            setChecked(!checked);
            descriptor.onChange(checked);
        },
        { signal }
    );
    button.addEventListener(
        "change",
        () => {
            if (button.disabled) {
                return;
            }
            descriptor.onChange(checked);
        },
        { signal }
    );
    root.append(info, button);
    return {
        button,
        isChecked: () => checked,
        root,
        setChecked,
        setDisabled(next) {
            button.disabled = Boolean(next);
        },
    };
}

/**
 * Minimal fallback listener scope when a bare test caller omits `ui.dom.createDisposableScope`.
 */
function createFallbackSettingsScope() {
    const controller = new AbortController();
    return {
        dispose() {
            controller.abort();
        },
        signal: controller.signal,
    };
}
