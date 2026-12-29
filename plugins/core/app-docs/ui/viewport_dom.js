// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Modular safe-DOM pane and banner builders composing the central `app-base` viewport body.
 */

import { formatNamespacedDirectiveLabel } from "./nom_ast_helpers.js";
import { buildTextButton } from "./panel_dom.js";
import { buildRawEditorDom } from "./raw_editor.js";

/**
 * Builds the external-change conflict banner displayed above the scrollable viewport canvas.
 * @param {Document} documentObject DOM document factory.
 * @param {(baseId: string) => string} elementId Pane-scoped element ID builder.
 * @returns {{ externalChangeBanner: HTMLDivElement, externalChangeKeepButton: HTMLButtonElement, externalChangeMessage: HTMLSpanElement, externalChangeReloadButton: HTMLButtonElement, externalChangeReviewButton: HTMLButtonElement }}
 */
export function buildExternalChangeBanner(documentObject, elementId) {
    const externalChangeBanner = documentObject.createElement("div");
    externalChangeBanner.className = "external-change-banner";
    externalChangeBanner.id = elementId("external-change-banner");
    externalChangeBanner.setAttribute("role", "status");
    externalChangeBanner.hidden = true;

    const externalChangeMessage = documentObject.createElement("span");
    externalChangeMessage.className = "external-change-message";
    externalChangeMessage.id = elementId("external-change-message");
    externalChangeMessage.textContent =
        "This file changed outside the editor. Unsaved local edits are preserved.";

    const externalChangeActions = documentObject.createElement("div");
    externalChangeActions.className = "inline-group";
    const externalChangeReviewButton = buildTextButton(
        documentObject,
        "Review & resolve",
        "btn btn-primary btn-xs",
        "button",
        elementId("external-change-review-button")
    );
    const externalChangeReloadButton = buildTextButton(
        documentObject,
        "Reload from disk",
        "btn btn-xs",
        "button",
        elementId("external-change-reload-button")
    );
    const externalChangeKeepButton = buildTextButton(
        documentObject,
        "Keep local edits",
        "btn btn-xs",
        "button",
        elementId("external-change-keep-button")
    );
    externalChangeActions.appendChild(externalChangeReviewButton);
    externalChangeActions.appendChild(externalChangeReloadButton);
    externalChangeActions.appendChild(externalChangeKeepButton);

    externalChangeBanner.appendChild(externalChangeMessage);
    externalChangeBanner.appendChild(externalChangeActions);
    return {
        externalChangeBanner,
        externalChangeKeepButton,
        externalChangeMessage,
        externalChangeReloadButton,
        externalChangeReviewButton,
    };
}

/**
 * Builds the inline move/rename `.nom` path form shown beneath the view header.
 * @param {Document} documentObject DOM document factory.
 * @param {(baseId: string) => string} elementId Pane-scoped element ID builder.
 * @returns {{ cancelMoveButton: HTMLButtonElement, moveFileForm: HTMLFormElement, movePathInput: HTMLInputElement }}
 */
export function buildMoveFileForm(documentObject, elementId) {
    const movePathInputId = elementId("move-path-input");
    const moveFileForm = documentObject.createElement("form");
    moveFileForm.className = "move-form";
    moveFileForm.id = elementId("move-file-form");
    moveFileForm.hidden = true;

    const moveLabel = documentObject.createElement("label");
    moveLabel.className = "move-label";
    moveLabel.setAttribute("for", movePathInputId);
    moveLabel.textContent = "Move .nom file";

    const movePathInput = documentObject.createElement("input");
    movePathInput.id = movePathInputId;
    movePathInput.className = "text-input mono-input move-path-input";
    movePathInput.type = "text";
    movePathInput.setAttribute("aria-label", "Relative .nom file path");

    const submitMoveButton = buildTextButton(
        documentObject,
        "Move",
        "btn btn-primary btn-xs",
        "submit"
    );
    const cancelMoveButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-xs",
        "button",
        elementId("cancel-move-button")
    );
    moveFileForm.appendChild(moveLabel);
    moveFileForm.appendChild(movePathInput);
    moveFileForm.appendChild(submitMoveButton);
    moveFileForm.appendChild(cancelMoveButton);
    return { cancelMoveButton, moveFileForm, movePathInput };
}

/**
 * Builds the structured Display/Edit `.nom` entity pane (header, validation banner, block stack,
 * empty-stub template bar, and add block bar).
 * @param {Document} documentObject DOM document factory.
 * @param {(baseId: string) => string} elementId Pane-scoped element ID builder.
 * @returns {{ addBlockBar: HTMLDivElement, addBlockButtons: HTMLDivElement, displayBlocks: HTMLDivElement, displayHeaderMetaSlot: HTMLDivElement, displayPane: HTMLDivElement, displayTitleSlot: HTMLDivElement, displayValidationBanner: HTMLDivElement, emptyDocApplyTemplateButton: HTMLButtonElement, structureLockedNote: HTMLParagraphElement, stubTemplateBar: HTMLDivElement, stubTemplateLabel: HTMLSpanElement, stubTemplatePicks: HTMLDivElement }}
 */
export function buildViewportDisplayPane(documentObject, elementId) {
    const displayPane = documentObject.createElement("div");
    displayPane.id = elementId("display-pane");
    displayPane.className = "pane-stack";

    const displayHeader = documentObject.createElement("header");
    displayHeader.className = "doc-display-header";
    const displayTitleSlot = documentObject.createElement("div");
    displayTitleSlot.id = elementId("display-title-slot");
    displayHeader.appendChild(displayTitleSlot);
    const displayHeaderMetaSlot = documentObject.createElement("div");
    displayHeaderMetaSlot.className = "doc-header-meta-slot";
    displayHeaderMetaSlot.id = elementId("display-header-meta-slot");
    displayHeaderMetaSlot.hidden = true;
    displayHeader.appendChild(displayHeaderMetaSlot);
    displayPane.appendChild(displayHeader);

    const displayValidationBanner = documentObject.createElement("div");
    displayValidationBanner.className = "validation-banner";
    displayValidationBanner.id = elementId("display-validation-banner");
    displayValidationBanner.hidden = true;
    displayPane.appendChild(displayValidationBanner);

    const displayBlocks = documentObject.createElement("div");
    displayBlocks.className = "blocks-stack";
    displayBlocks.id = elementId("display-blocks");
    displayPane.appendChild(displayBlocks);

    const stubTemplateBar = documentObject.createElement("div");
    stubTemplateBar.className = "stub-template-bar";
    stubTemplateBar.id = elementId("stub-template-bar");
    stubTemplateBar.setAttribute("role", "region");
    stubTemplateBar.setAttribute("aria-label", "Apply template");
    stubTemplateBar.hidden = true;

    const stubTemplateLabel = documentObject.createElement("span");
    stubTemplateLabel.className = "stub-template-bar-label muted-note";
    stubTemplateLabel.textContent = "Start from a template:";
    stubTemplateBar.appendChild(stubTemplateLabel);

    const stubTemplatePicks = documentObject.createElement("div");
    stubTemplatePicks.className = "inline-group stub-template-bar-picks";
    stubTemplatePicks.id = elementId("stub-template-picks");
    stubTemplateBar.appendChild(stubTemplatePicks);

    const emptyDocApplyTemplateButton = buildTextButton(
        documentObject,
        "Apply template...",
        "btn btn-xs stub-template-more-btn",
        "button",
        elementId("empty-doc-apply-template-button")
    );
    emptyDocApplyTemplateButton.hidden = true;
    stubTemplateBar.appendChild(emptyDocApplyTemplateButton);
    displayPane.appendChild(stubTemplateBar);

    const addBlockBar = documentObject.createElement("div");
    addBlockBar.className = "add-block-bar add-block-bar-quiet";
    addBlockBar.id = elementId("display-add-block-bar");
    addBlockBar.hidden = true;
    const addHint = documentObject.createElement("span");
    addHint.className = "muted-note";
    addHint.textContent = "Add block:";
    addBlockBar.appendChild(addHint);
    const addBlockButtons = documentObject.createElement("div");
    addBlockButtons.className = "inline-group add-block-buttons";
    addBlockBar.appendChild(addBlockButtons);
    displayPane.appendChild(addBlockBar);

    const structureLockedNote = documentObject.createElement("p");
    structureLockedNote.className = "structure-locked-note muted-note";
    structureLockedNote.id = elementId("display-structure-locked-note");
    structureLockedNote.setAttribute("role", "status");
    structureLockedNote.hidden = true;
    displayPane.appendChild(structureLockedNote);

    return {
        addBlockBar,
        addBlockButtons,
        displayBlocks,
        displayHeaderMetaSlot,
        displayPane,
        displayTitleSlot,
        displayValidationBanner,
        emptyDocApplyTemplateButton,
        structureLockedNote,
        stubTemplateBar,
        stubTemplateLabel,
        stubTemplatePicks,
    };
}

/**
 * Builds the centered empty-window quick-actions view inside the viewport scroll container.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {(baseId: string) => string} elementId Pane-scoped element ID builder.
 * @returns {{ emptyState: HTMLDivElement, emptyWindowNoteButton: HTMLButtonElement, emptyWindowSwitcherButton: HTMLButtonElement, emptyWindowTemplateButton: HTMLButtonElement }}
 */
export function buildViewportEmptyState(documentObject, createIcon, elementId) {
    const emptyState = documentObject.createElement("div");
    emptyState.className = "empty-window-view";
    emptyState.id = elementId("empty-state");

    const emptyWindowActions = documentObject.createElement("div");
    emptyWindowActions.className = "empty-window-actions";
    const emptyWindowNoteButton = buildEmptyWindowAction(documentObject, createIcon, {
        icon: "edit",
        id: elementId("empty-window-note-button"),
        label: "New document",
        shortcut: "Ctrl + N",
    });
    const emptyWindowTemplateButton = buildEmptyWindowAction(documentObject, createIcon, {
        icon: "template",
        id: elementId("empty-window-template-button"),
        label: "New template",
        shortcut: null,
    });
    const emptyWindowSwitcherButton = buildEmptyWindowAction(documentObject, createIcon, {
        icon: "search",
        id: elementId("empty-window-switcher-button"),
        label: "Go to file",
        shortcut: "Ctrl + O",
    });
    emptyWindowActions.appendChild(emptyWindowNoteButton);
    emptyWindowActions.appendChild(emptyWindowTemplateButton);
    emptyWindowActions.appendChild(emptyWindowSwitcherButton);
    emptyState.appendChild(emptyWindowActions);

    return {
        emptyState,
        emptyWindowNoteButton,
        emptyWindowSwitcherButton,
        emptyWindowTemplateButton,
    };
}

/**
 * Builds the Raw `.nom` source editor pane with toolbar, metrics, and synchronized editor frame.
 * @param {Document} documentObject DOM document factory.
 * @param {(baseId: string) => string} elementId Pane-scoped element ID builder.
 * @param {string} idPrefix Pane element ID prefix (`""` or `"right-"`).
 * @returns {Record<string, any>}
 */
export function buildViewportRawPane(documentObject, elementId, idPrefix) {
    const rawPane = documentObject.createElement("div");
    rawPane.id = elementId("raw-pane");
    rawPane.className = "pane-stack raw-pane";
    rawPane.hidden = true;

    const rawToolbar = documentObject.createElement("div");
    rawToolbar.className = "raw-toolbar";

    const rawToolbarLeft = documentObject.createElement("div");
    rawToolbarLeft.className = "raw-toolbar-left";

    const rawReadOnlyBadge = documentObject.createElement("span");
    rawReadOnlyBadge.className = "pill";
    rawReadOnlyBadge.id = elementId("raw-readonly-badge");
    rawReadOnlyBadge.textContent = "Read-only";

    const rawEditActions = documentObject.createElement("div");
    rawEditActions.className = "inline-group raw-edit-actions";
    rawEditActions.id = elementId("raw-edit-actions");
    rawEditActions.hidden = true;

    const rawSaveButton = buildTextButton(
        documentObject,
        "Save",
        "btn btn-xs raw-save-btn",
        "button",
        elementId("raw-save-button")
    );
    rawSaveButton.title = "Save raw .nom source (Ctrl+S)";
    rawSaveButton.disabled = true;

    const rawFormatButton = buildTextButton(
        documentObject,
        "Format",
        "btn btn-xs",
        "button",
        elementId("raw-format-button")
    );
    rawFormatButton.title = "Format and indent .nom source (Shift+Alt+F)";

    const rawRevertButton = buildTextButton(
        documentObject,
        "Revert",
        "btn btn-xs",
        "button",
        elementId("raw-revert-button")
    );
    rawRevertButton.title = "Discard unsaved raw changes";
    rawRevertButton.disabled = true;

    const rawDirtyBadge = documentObject.createElement("span");
    rawDirtyBadge.className = "pill raw-dirty-pill";
    rawDirtyBadge.id = elementId("raw-dirty-badge");
    rawDirtyBadge.textContent = "Saved";

    rawEditActions.append(rawSaveButton, rawFormatButton, rawRevertButton, rawDirtyBadge);
    rawToolbarLeft.append(rawReadOnlyBadge, rawEditActions);

    const rawMetrics = documentObject.createElement("div");
    rawMetrics.className = "inline-group raw-toolbar-right";
    const rawWrapButton = buildTextButton(
        documentObject,
        "Wrap: Off",
        "pill raw-metric-button raw-wrap-button",
        "button",
        elementId("raw-wrap-button")
    );
    rawWrapButton.setAttribute("aria-pressed", "false");
    rawWrapButton.title = "Toggle word wrap in Raw .nom editor (Alt+Z)";
    const rawIndentButton = buildTextButton(
        documentObject,
        "Spaces: 4",
        "pill raw-metric-button",
        "button",
        elementId("raw-indent-button")
    );
    rawIndentButton.title = "Open Editor settings for tab width and auto-formatting";
    const rawCursorPosition = documentObject.createElement("span");
    rawCursorPosition.className = "pill raw-metric-tabular";
    rawCursorPosition.id = elementId("raw-cursor-position");
    rawCursorPosition.textContent = "Line 1, Col 1";
    const rawByteCount = documentObject.createElement("span");
    rawByteCount.className = "pill raw-metric-tabular";
    rawByteCount.id = elementId("raw-byte-count");
    rawByteCount.textContent = "0 B";
    rawMetrics.append(rawWrapButton, rawIndentButton, rawCursorPosition, rawByteCount);

    rawToolbar.append(rawToolbarLeft, rawMetrics);
    rawPane.appendChild(rawToolbar);

    const rawEditorElements = buildRawEditorDom(documentObject, idPrefix);
    rawPane.appendChild(rawEditorElements.rawEditorFrame);

    return {
        rawActiveLineHighlight: rawEditorElements.rawActiveLineHighlight,
        rawAutoFormatIndicator: rawEditorElements.rawAutoFormatIndicator,
        rawByteCount,
        rawCursorPosition,
        rawDirtyBadge,
        rawEditActions,
        rawEditorBackdrop: rawEditorElements.rawEditorBackdrop,
        rawEditorBody: rawEditorElements.rawEditorBody,
        rawEditorFrame: rawEditorElements.rawEditorFrame,
        rawEditorHighlights: rawEditorElements.rawEditorHighlights,
        rawEditorStage: rawEditorElements.rawEditorStage,
        rawEditorTopBar: rawEditorElements.rawEditorTopBar,
        rawErrorBanner: rawEditorElements.rawErrorBanner,
        rawErrorJumpButton: rawEditorElements.rawErrorJumpButton,
        rawErrorLocation: rawEditorElements.rawErrorLocation,
        rawErrorMessage: rawEditorElements.rawErrorMessage,
        rawFormatButton,
        rawIndentButton,
        rawLineNumbers: rawEditorElements.rawLineNumbers,
        rawLineNumbersList: rawEditorElements.rawLineNumbersList,
        rawNomEditor: rawEditorElements.rawNomEditor,
        rawNote: rawEditorElements.rawNote,
        rawPane,
        rawReadOnlyBadge,
        rawRevertButton,
        rawSaveButton,
        rawStatusDot: rawEditorElements.rawStatusDot,
        rawStatusStrip: rawEditorElements.rawStatusStrip,
        rawWrapButton,
        rawWrapMeasure: rawEditorElements.rawWrapMeasure,
    };
}

/**
 * Builds the non-`.nom` vault file viewer host pane (raw text, binary fallback, plugin viewer).
 * @param {Document} documentObject DOM document factory.
 * @param {(baseId: string) => string} elementId Pane-scoped element ID builder.
 * @returns {{ binaryFallbackPane: HTMLDivElement, pluginHostPane: HTMLDivElement, rawTextFilePane: HTMLDivElement, vaultFilePane: HTMLDivElement }}
 */
export function buildViewportVaultFilePane(documentObject, elementId) {
    const vaultFilePane = documentObject.createElement("div");
    vaultFilePane.className = "workspace-body vault-file-workspace";
    vaultFilePane.id = elementId("vault-file-pane");
    vaultFilePane.hidden = true;

    const fileCanvas = documentObject.createElement("div");
    fileCanvas.className = "workspace-canvas";

    const rawTextFilePane = documentObject.createElement("div");
    rawTextFilePane.id = elementId("raw-text-file-pane");
    rawTextFilePane.className = "pane-stack raw-text-file-pane";
    rawTextFilePane.hidden = true;

    const binaryFallbackPane = documentObject.createElement("div");
    binaryFallbackPane.id = elementId("binary-fallback-pane");
    binaryFallbackPane.className = "pane-stack";
    binaryFallbackPane.hidden = true;

    const pluginHostPane = documentObject.createElement("div");
    pluginHostPane.id = elementId("plugin-host-pane");
    pluginHostPane.className = "pane-stack";
    pluginHostPane.hidden = true;

    fileCanvas.appendChild(rawTextFilePane);
    fileCanvas.appendChild(binaryFallbackPane);
    fileCanvas.appendChild(pluginHostPane);
    vaultFilePane.appendChild(fileCanvas);

    return {
        binaryFallbackPane,
        pluginHostPane,
        rawTextFilePane,
        vaultFilePane,
    };
}

/**
 * Rebuilds the viewport "Add block:" action buttons dynamically from `STRAT-RULESET` block rules
 * applicable to the currently displayed entity directive.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {Array<BlockRule>} blockRules Allowed Top-Level Block rules for the active entity.
 * @param {(blockDirective: string) => void} onAddBlock Click callback per block directive.
 */
export function syncAddBlockBar(documentObject, viewport, blockRules, onAddBlock) {
    if (!viewport?.addBlockButtons) {
        return;
    }
    const rules = Array.isArray(blockRules) ? blockRules : [];
    /** @type {Map<string, number>} */
    const baseLabelCounts = new Map();
    for (const rule of rules) {
        const base = formatNamespacedDirectiveLabel(rule.directive, rule.namespace, false);
        baseLabelCounts.set(base, (baseLabelCounts.get(base) ?? 0) + 1);
    }
    const fragment = documentObject.createDocumentFragment();
    for (const rule of rules) {
        const base = formatNamespacedDirectiveLabel(rule.directive, rule.namespace, false);
        const label = formatNamespacedDirectiveLabel(
            rule.directive,
            rule.namespace,
            (baseLabelCounts.get(base) ?? 0) > 1
        );
        const button = buildTextButton(
            documentObject,
            label,
            "btn btn-xs",
            "button"
        );
        button.setAttribute("data-display-add-block", rule.directive);
        if (typeof rule.description === "string" && rule.description.length > 0) {
            button.title = `${rule.description} (${rule.directive})`;
        } else {
            button.title = rule.directive;
        }
        button.addEventListener("click", () => {
            onAddBlock(rule.directive);
        });
        fragment.appendChild(button);
    }
    viewport.addBlockButtons.replaceChildren(fragment);
}

/**
 * Builds one centered empty-window action pill button.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {{ icon: string, id: string, label: string, shortcut: string | null }} spec Action configuration.
 * @returns {HTMLButtonElement}
 */
function buildEmptyWindowAction(documentObject, createIcon, spec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "empty-window-action-button";
    button.id = spec.id;

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "empty-window-action-label";
    labelSpan.appendChild(createIcon(spec.icon));
    const textNode = documentObject.createElement("span");
    textNode.textContent = spec.label;
    labelSpan.appendChild(textNode);
    button.appendChild(labelSpan);

    if (spec.shortcut) {
        const badge = documentObject.createElement("kbd");
        badge.className = "shortcut-badge";
        badge.textContent = spec.shortcut;
        button.appendChild(badge);
    }
    return button;
}
