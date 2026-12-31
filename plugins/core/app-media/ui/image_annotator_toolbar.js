// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Compact icon-first annotation toolbar for `app-media`'s image viewer edit mode, built on
 * `context.ui.components`, `createMediaIcon`, and Tier 2 STRAT-UI CSS tokens.
 */

import {
    ANNOTATION_COLOR_PRESETS,
    ANNOTATION_STROKE_WIDTHS,
} from "./image_annotator_model.js";
import { createMediaIcon } from "./media_icons.js";

const TOOL_BUTTON_DEFS = Object.freeze([
    { icon: "select", key: "V", label: "Select (V)", tool: "select" },
    { icon: "arrow", key: "A", label: "Arrow (A)", tool: "arrow" },
    { icon: "line", key: "L", label: "Line (L)", tool: "line" },
    { icon: "rect", key: "R", label: "Rectangle (R)", tool: "rect" },
    { icon: "ellipse", key: "E", label: "Ellipse (E)", tool: "ellipse" },
    { icon: "freehand", key: "F", label: "Freehand pen (F)", tool: "freehand" },
    { icon: "highlighter", key: "H", label: "Highlighter (H)", tool: "highlighter" },
    { icon: "marker", key: "C", label: "Numbered marker (C)", tool: "marker" },
    { icon: "text", key: "T", label: "Text label (T)", tool: "text" },
    { icon: "redact", key: "D", label: "Redact / pixelate (D)", tool: "redact" },
    { icon: "crop", key: "K", label: "Crop (K)", tool: "crop" },
]);

const STROKE_LABELS = Object.freeze(["S", "M", "L", "XL"]);

/**
 * Builds the safe-DOM annotation toolbar and returns handles for state synchronization.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   canSaveToVault: boolean,
 *   handlers: {
 *     onClearAll: () => void,
 *     onCopyPng: () => void,
 *     onCycleStyle: () => void,
 *     onDeleteSelected: () => void,
 *     onDone: () => void,
 *     onRedo: () => void,
 *     onResetCrop: () => void,
 *     onSaveAndCopy: () => void,
 *     onSaveCopy: () => void,
 *     onSelectColor: (hex: string) => void,
 *     onSelectStrokeWidth: (width: number) => void,
 *     onSelectTool: (tool: import("./image_annotator_model.js").AnnotationTool) => void,
 *     onUndo: () => void,
 *   },
 *   signal?: AbortSignal | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Toolbar options.
 */
export function buildAnnotatorToolbar(documentObject, options) {
    const { canSaveToVault, handlers, signal = null, ui = null } = options;
    const listenerOpts = signal ? { signal } : undefined;

    const root = documentObject.createElement("div");
    root.className = "media-annotator-toolbar";
    root.setAttribute("role", "toolbar");
    root.setAttribute("aria-label", "Image annotation tools");

    const topRow = documentObject.createElement("div");
    topRow.className = "media-annotator-row";

    const toolsGroup = documentObject.createElement("div");
    toolsGroup.className = "media-annotator-group";
    /** @type {Map<string, HTMLButtonElement>} */
    const toolButtons = new Map();
    for (const def of TOOL_BUTTON_DEFS) {
        const btn = makeToolbarIconButton(documentObject, ui, {
            action: `annotate-tool-${def.tool}`,
            ariaLabel: def.label,
            icon: def.icon,
            pressed: def.tool === "arrow",
        });
        btn.setAttribute("data-tool", def.tool);
        btn.addEventListener("click", () => handlers.onSelectTool(/** @type {any} */ (def.tool)), listenerOpts);
        toolsGroup.appendChild(btn);
        toolButtons.set(def.tool, btn);
    }

    const historyGroup = documentObject.createElement("div");
    historyGroup.className = "media-annotator-group";
    const undoButton = makeToolbarIconButton(documentObject, ui, {
        action: "annotate-undo",
        ariaLabel: "Undo (Ctrl+Z)",
        icon: "undo",
    });
    undoButton.addEventListener("click", () => handlers.onUndo(), listenerOpts);
    const redoButton = makeToolbarIconButton(documentObject, ui, {
        action: "annotate-redo",
        ariaLabel: "Redo (Ctrl+Shift+Z)",
        icon: "redo",
    });
    redoButton.addEventListener("click", () => handlers.onRedo(), listenerOpts);
    const deleteButton = makeToolbarIconButton(documentObject, ui, {
        action: "annotate-delete",
        ariaLabel: "Delete selected annotation (Delete)",
        icon: "trash",
    });
    deleteButton.addEventListener("click", () => handlers.onDeleteSelected(), listenerOpts);
    const clearButton = makeToolbarTextButton(documentObject, ui, {
        action: "annotate-clear",
        label: "Clear",
        title: "Clear all annotations",
        variant: "ghost",
    });
    clearButton.addEventListener("click", () => handlers.onClearAll(), listenerOpts);
    historyGroup.append(undoButton, redoButton, deleteButton, clearButton);

    const actionsGroup = documentObject.createElement("div");
    actionsGroup.className = "media-annotator-group media-annotator-actions";
    const copyButton = makeToolbarTextButton(documentObject, ui, {
        action: "annotate-copy",
        label: "Copy",
        title: "Copy annotated image to clipboard (Ctrl+C)",
        variant: "default",
    });
    copyButton.addEventListener("click", () => handlers.onCopyPng(), listenerOpts);

    const saveCopyButton = makeToolbarTextButton(documentObject, ui, {
        action: "annotate-save-copy",
        label: "Save copy",
        title: canSaveToVault
            ? "Save annotated copy beside original (Ctrl+S)"
            : "Saving copies to vault is available only for vault images",
        variant: "primary",
    });
    saveCopyButton.disabled = !canSaveToVault;
    saveCopyButton.addEventListener("click", () => handlers.onSaveCopy(), listenerOpts);

    const saveAndCopyButton = makeToolbarTextButton(documentObject, ui, {
        action: "annotate-save-and-copy",
        label: "Save & copy",
        title: canSaveToVault
            ? "Save annotated copy and copy to clipboard (Ctrl+Enter)"
            : "Saving copies to vault is available only for vault images",
        variant: "default",
    });
    saveAndCopyButton.disabled = !canSaveToVault;
    saveAndCopyButton.addEventListener("click", () => handlers.onSaveAndCopy(), listenerOpts);

    const doneButton = makeToolbarTextButton(documentObject, ui, {
        action: "annotate-done",
        label: "Done",
        title: "Exit annotation mode (Esc)",
        variant: "ghost",
    });
    doneButton.addEventListener("click", () => handlers.onDone(), listenerOpts);

    actionsGroup.append(copyButton, saveCopyButton, saveAndCopyButton, doneButton);
    topRow.append(toolsGroup, historyGroup, actionsGroup);

    const optionsRow = documentObject.createElement("div");
    optionsRow.className = "media-annotator-row media-annotator-options-row";

    const colorsGroup = documentObject.createElement("div");
    colorsGroup.className = "media-annotator-group media-annotator-swatches";
    /** @type {Array<{ button: HTMLButtonElement, color: string }>} */
    const swatchButtons = [];
    for (let index = 0; index < ANNOTATION_COLOR_PRESETS.length; index += 1) {
        const hex = ANNOTATION_COLOR_PRESETS[index];
        const swatch = documentObject.createElement("button");
        swatch.type = "button";
        swatch.className = "media-annotator-swatch";
        swatch.setAttribute("data-color", hex);
        swatch.setAttribute("aria-label", `Annotation color ${index + 1} (${hex})`);
        swatch.title = `Color ${index + 1} (${index + 1})`;
        swatch.style.backgroundColor = hex;
        swatch.addEventListener("click", () => handlers.onSelectColor(hex), listenerOpts);
        colorsGroup.appendChild(swatch);
        swatchButtons.push({ button: swatch, color: hex });
    }

    const customColorInput = documentObject.createElement("input");
    customColorInput.type = "color";
    customColorInput.className = "media-annotator-color-input";
    customColorInput.setAttribute("aria-label", "Custom annotation color");
    customColorInput.title = "Custom color";
    customColorInput.value = ANNOTATION_COLOR_PRESETS[0];
    customColorInput.addEventListener(
        "input",
        () => handlers.onSelectColor(customColorInput.value),
        listenerOpts
    );
    colorsGroup.appendChild(customColorInput);

    const widthsGroup = documentObject.createElement("div");
    widthsGroup.className = "media-annotator-group";
    /** @type {Array<{ button: HTMLButtonElement, width: number }>} */
    const strokeButtons = [];
    for (let index = 0; index < ANNOTATION_STROKE_WIDTHS.length; index += 1) {
        const width = ANNOTATION_STROKE_WIDTHS[index];
        const label = STROKE_LABELS[index] ?? `${width}px`;
        const btn = makeToolbarTextButton(documentObject, ui, {
            action: `annotate-width-${width}`,
            label,
            title: `Stroke size ${label} (${width}px)`,
            variant: "ghost",
        });
        btn.addEventListener("click", () => handlers.onSelectStrokeWidth(width), listenerOpts);
        widthsGroup.appendChild(btn);
        strokeButtons.push({ button: btn, width });
    }

    const styleGroup = documentObject.createElement("div");
    styleGroup.className = "media-annotator-group";
    const styleToggleButton = makeToolbarTextButton(documentObject, ui, {
        action: "annotate-cycle-style",
        label: "Style: Standard",
        title: "Cycle active tool style",
        variant: "ghost",
    });
    styleToggleButton.addEventListener("click", () => handlers.onCycleStyle(), listenerOpts);

    const resetCropButton = makeToolbarTextButton(documentObject, ui, {
        action: "annotate-reset-crop",
        label: "Reset crop",
        title: "Clear crop region",
        variant: "ghost",
    });
    resetCropButton.hidden = true;
    resetCropButton.addEventListener("click", () => handlers.onResetCrop(), listenerOpts);

    const statusBadge = documentObject.createElement("span");
    statusBadge.className = "media-viewer-meta media-annotator-status-badge skit-tabular";

    styleGroup.append(styleToggleButton, resetCropButton, statusBadge);
    optionsRow.append(colorsGroup, widthsGroup, styleGroup);

    root.append(topRow, optionsRow);

    /**
     * Synchronizes toolbar button active/disabled state with the controller state.
     * @param {{
     *   activeColor: string,
     *   activeTool: import("./image_annotator_model.js").AnnotationTool,
     *   arrowStyle: string,
     *   canRedo: boolean,
     *   canSaveToVault: boolean,
     *   canUndo: boolean,
     *   crop: import("./image_annotator_model.js").ImageRect | null,
     *   hasLayers: boolean,
     *   hasSelection: boolean,
     *   isBusy: boolean,
     *   redactStyle: string,
     *   shapeFilled: boolean,
     *   strokeWidth: number,
     *   textStyle: string,
     * }} viewState Current annotator toolbar state.
     */
    const sync = (viewState) => {
        for (const [tool, btn] of toolButtons.entries()) {
            const active = viewState.activeTool === tool;
            btn.classList?.toggle("is-active", active);
            btn.setAttribute("aria-pressed", active ? "true" : "false");
        }
        for (const entry of swatchButtons) {
            const active = entry.color.toLowerCase() === viewState.activeColor.toLowerCase();
            entry.button.classList?.toggle("is-active", active);
            entry.button.setAttribute("aria-pressed", active ? "true" : "false");
        }
        if (customColorInput.value.toLowerCase() !== viewState.activeColor.toLowerCase()) {
            customColorInput.value = viewState.activeColor;
        }
        for (const entry of strokeButtons) {
            const active = entry.width === viewState.strokeWidth;
            entry.button.classList?.toggle("is-active", active);
            entry.button.setAttribute("aria-pressed", active ? "true" : "false");
        }
        undoButton.disabled = viewState.isBusy || !viewState.canUndo;
        redoButton.disabled = viewState.isBusy || !viewState.canRedo;
        deleteButton.disabled = viewState.isBusy || !viewState.hasSelection;
        clearButton.disabled = viewState.isBusy || (!viewState.hasLayers && viewState.crop === null);
        copyButton.disabled = viewState.isBusy;
        saveCopyButton.disabled = viewState.isBusy || !viewState.canSaveToVault;
        saveAndCopyButton.disabled = viewState.isBusy || !viewState.canSaveToVault;

        const styleLabel = formatStyleLabel(viewState);
        styleToggleButton.hidden = styleLabel === null;
        if (styleLabel !== null) {
            styleToggleButton.textContent = styleLabel;
        }
        resetCropButton.hidden = viewState.crop === null;
        statusBadge.textContent = viewState.crop
            ? `Crop: ${viewState.crop.width} × ${viewState.crop.height} px`
            : "";
    };

    return {
        clearButton,
        copyButton,
        customColorInput,
        deleteButton,
        doneButton,
        redoButton,
        resetCropButton,
        root,
        saveAndCopyButton,
        saveCopyButton,
        styleToggleButton,
        sync,
        toolButtons,
        undoButton,
    };
}

function formatStyleLabel(viewState) {
    if (viewState.activeTool === "arrow") {
        const label =
            viewState.arrowStyle === "curved"
                ? "Curved"
                : viewState.arrowStyle === "double"
                  ? "Double"
                  : "Standard";
        return `Arrow: ${label}`;
    }
    if (viewState.activeTool === "rect" || viewState.activeTool === "ellipse") {
        return viewState.shapeFilled ? "Shape: Filled" : "Shape: Hollow";
    }
    if (viewState.activeTool === "redact") {
        return viewState.redactStyle === "solid" ? "Redact: Solid" : "Redact: Pixelate";
    }
    if (viewState.activeTool === "text") {
        const label =
            viewState.textStyle === "outlined"
                ? "Outlined"
                : viewState.textStyle === "plain"
                  ? "Plain"
                  : "Pill";
        return `Text: ${label}`;
    }
    return null;
}

function makeToolbarIconButton(documentObject, ui, config) {
    if (typeof ui?.components?.createIconButton === "function") {
        return ui.components.createIconButton(documentObject, {
            ariaLabel: config.ariaLabel,
            attrs: { "data-action": config.action },
            icon: createMediaIcon(documentObject, config.icon, { size: "sm", ui }),
            pressed: config.pressed,
            size: "xs",
            title: config.ariaLabel,
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "skit-icon-btn skit-icon-btn-xs";
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.ariaLabel);
    button.title = config.ariaLabel;
    if (typeof config.pressed === "boolean") {
        button.setAttribute("aria-pressed", String(config.pressed));
    }
    button.appendChild(createMediaIcon(documentObject, config.icon, { size: "sm", ui }));
    return button;
}

function makeToolbarTextButton(documentObject, ui, config) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            ariaLabel: config.title,
            attrs: { "data-action": config.action },
            className: "media-viewer-btn",
            label: config.label,
            size: "xs",
            title: config.title,
            variant: config.variant ?? "ghost",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className =
        config.variant === "primary"
            ? "btn btn-xs btn-primary media-viewer-btn"
            : config.variant === "default"
              ? "btn btn-xs media-viewer-btn"
              : "btn btn-xs btn-ghost media-viewer-btn";
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.title);
    button.title = config.title;
    button.textContent = config.label;
    return button;
}
