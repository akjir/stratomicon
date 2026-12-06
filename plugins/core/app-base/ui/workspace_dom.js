// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builders for the core `app-base` plugin's viewport, left/right panel views, and quick switcher.
 */

import { formatDirectiveLabel } from "./nom_ast_helpers.js";
import { buildRawEditorDom } from "./raw_editor.js";

/**
 * Builds the Left panel `Files` explorer DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @returns {Record<string, HTMLElement>}
 */
export function buildFilesPaneDom(documentObject, container, createIcon) {
    const toolbar = documentObject.createElement("div");
    toolbar.className = "explorer-toolbar";

    const explorerNewEmptyFileButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "edit",
        id: "explorer-new-empty-file-button",
        label: "New empty file",
    });
    const explorerNewFolderButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "folder-plus",
        id: "explorer-new-folder-button",
        label: "New folder",
    });
    explorerNewFolderButton.setAttribute("aria-expanded", "false");

    const toggleCreateDrawerButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "file-text",
        id: "toggle-create-drawer-button",
        label: "New entity or from template",
        title: "New entity or from template (Ctrl+N)",
    });
    toggleCreateDrawerButton.setAttribute("aria-expanded", "false");

    const explorerNewTemplateButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "template",
        id: "explorer-new-template-button",
        label: "New template",
    });
    const toggleCollapseFoldersButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "collapse-all",
        id: "toggle-collapse-folders-button",
        label: "Collapse all folders",
    });
    toggleCollapseFoldersButton.dataset.collapsed = "false";

    toolbar.appendChild(explorerNewEmptyFileButton);
    toolbar.appendChild(explorerNewFolderButton);
    toolbar.appendChild(toggleCreateDrawerButton);
    toolbar.appendChild(explorerNewTemplateButton);
    toolbar.appendChild(toggleCollapseFoldersButton);

    const createFolderDrawer = documentObject.createElement("section");
    createFolderDrawer.className = "create-drawer";
    createFolderDrawer.id = "create-folder-drawer";
    createFolderDrawer.hidden = true;

    const createFolderForm = documentObject.createElement("form");
    createFolderForm.className = "field-stack";
    createFolderForm.id = "create-folder-form";

    const createFolderInput = documentObject.createElement("input");
    createFolderInput.id = "create-folder-input";
    createFolderInput.className = "text-input mono-input";
    createFolderInput.type = "text";
    createFolderInput.setAttribute("placeholder", "Folder path, e.g. projects/q4");
    createFolderInput.setAttribute("aria-label", "New folder path");
    createFolderForm.appendChild(createFolderInput);

    const folderActions = documentObject.createElement("div");
    folderActions.className = "inline-group";
    const submitFolderButton = buildTextButton(documentObject, "Create folder", "btn btn-primary btn-xs", "submit");
    const cancelFolderButton = buildTextButton(documentObject, "Cancel", "btn btn-subtle btn-xs", "button", "cancel-folder-button");
    folderActions.appendChild(submitFolderButton);
    folderActions.appendChild(cancelFolderButton);
    createFolderForm.appendChild(folderActions);
    createFolderDrawer.appendChild(createFolderForm);

    const createDocDrawer = documentObject.createElement("section");
    createDocDrawer.className = "create-drawer";
    createDocDrawer.id = "create-doc-drawer";
    createDocDrawer.hidden = true;

    const createDocForm = documentObject.createElement("form");
    createDocForm.className = "field-stack";
    createDocForm.id = "create-doc-form";

    const createTitleInput = documentObject.createElement("input");
    createTitleInput.id = "create-title-input";
    createTitleInput.className = "text-input";
    createTitleInput.type = "text";
    createTitleInput.setAttribute("placeholder", "File name");
    createTitleInput.setAttribute("aria-label", "New file name");
    createDocForm.appendChild(createTitleInput);

    const createTemplateSelect = documentObject.createElement("select");
    createTemplateSelect.id = "create-template-select";
    createTemplateSelect.className = "select-input";
    createTemplateSelect.setAttribute("aria-label", "Entity type or template");
    createDocForm.appendChild(createTemplateSelect);

    const createPathInput = documentObject.createElement("input");
    createPathInput.id = "create-path-input";
    createPathInput.className = "text-input";
    createPathInput.type = "text";
    createPathInput.setAttribute("placeholder", "Optional path, e.g. tasks/demo.nom");
    createPathInput.setAttribute("aria-label", "Optional relative .nom path");
    createDocForm.appendChild(createPathInput);

    const createDocActions = documentObject.createElement("div");
    createDocActions.className = "inline-group";
    const submitDocButton = buildTextButton(documentObject, "Create", "btn btn-primary btn-xs", "submit");
    const cancelCreateButton = buildTextButton(documentObject, "Cancel", "btn btn-subtle btn-xs", "button", "cancel-create-button");
    createDocActions.appendChild(submitDocButton);
    createDocActions.appendChild(cancelCreateButton);
    createDocForm.appendChild(createDocActions);
    createDocDrawer.appendChild(createDocForm);

    const treeScroll = documentObject.createElement("div");
    treeScroll.className = "file-tree-scroll";
    const documentList = documentObject.createElement("div");
    documentList.className = "file-tree";
    documentList.id = "document-list";
    documentList.setAttribute("role", "tree");
    documentList.setAttribute("aria-label", "Vault files");
    treeScroll.appendChild(documentList);

    container.replaceChildren(toolbar, createFolderDrawer, createDocDrawer, treeScroll);

    return {
        cancelCreateButton,
        cancelFolderButton,
        createDocDrawer,
        createDocForm,
        createFolderDrawer,
        createFolderForm,
        createFolderInput,
        createPathInput,
        createTemplateSelect,
        createTitleInput,
        documentList,
        explorerNewEmptyFileButton,
        explorerNewFolderButton,
        explorerNewTemplateButton,
        toggleCollapseFoldersButton,
        toggleCreateDrawerButton,
        treeScroll,
    };
}

/**
 * Builds the floating Quick Switcher dialog attached to `documentObject.body`.
 * @param {Document} documentObject DOM document factory.
 * @returns {Record<string, HTMLElement>}
 */
export function buildQuickSwitcherDom(documentObject) {
    const quickSwitcherOverlay = documentObject.createElement("div");
    quickSwitcherOverlay.className = "quick-switcher-overlay";
    quickSwitcherOverlay.id = "quick-switcher-overlay";
    quickSwitcherOverlay.setAttribute("role", "dialog");
    quickSwitcherOverlay.setAttribute("aria-modal", "true");
    quickSwitcherOverlay.setAttribute("aria-label", "Go to file");
    quickSwitcherOverlay.hidden = true;

    const modal = documentObject.createElement("div");
    modal.className = "quick-switcher-modal";

    const inputRow = documentObject.createElement("div");
    inputRow.className = "quick-switcher-input-row";
    const quickSwitcherInput = documentObject.createElement("input");
    quickSwitcherInput.id = "quick-switcher-input";
    quickSwitcherInput.className = "quick-switcher-input";
    quickSwitcherInput.type = "search";
    quickSwitcherInput.setAttribute("placeholder", "Find or open a .nom file...");
    quickSwitcherInput.setAttribute("aria-label", "Find a .nom file");
    const quickSwitcherClose = buildTextButton(documentObject, "Esc", "btn btn-subtle btn-xs", "button", "quick-switcher-close");
    inputRow.appendChild(quickSwitcherInput);
    inputRow.appendChild(quickSwitcherClose);
    modal.appendChild(inputRow);

    const quickSwitcherList = documentObject.createElement("div");
    quickSwitcherList.className = "quick-switcher-list";
    quickSwitcherList.id = "quick-switcher-list";
    quickSwitcherList.setAttribute("role", "listbox");
    quickSwitcherList.setAttribute("aria-label", "Matching documents");
    modal.appendChild(quickSwitcherList);

    const footer = documentObject.createElement("div");
    footer.className = "quick-switcher-footer";
    const hint = documentObject.createElement("span");
    hint.className = "muted-note";
    hint.textContent = "Enter to open · Ctrl+Enter to open in new tab · Esc to close";
    footer.appendChild(hint);
    modal.appendChild(footer);

    quickSwitcherOverlay.appendChild(modal);
    if (documentObject.body) {
        documentObject.body.appendChild(quickSwitcherOverlay);
    }

    return {
        quickSwitcherClose,
        quickSwitcherInput,
        quickSwitcherList,
        quickSwitcherOverlay,
    };
}

/**
 * Builds one Obsidian-style Right panel view pane (header + count + filter input + list).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {{ countId: string, filterPlaceholder: string, heading: string, listClassName: string, listId: string }} spec View configuration.
 * @returns {{ countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement }}
 */
export function buildRightListPaneDom(documentObject, container, spec) {
    const headerRow = documentObject.createElement("div");
    headerRow.className = "right-view-header";

    const heading = documentObject.createElement("h2");
    heading.className = "section-heading";
    heading.textContent = spec.heading;
    headerRow.appendChild(heading);

    const countNode = documentObject.createElement("span");
    countNode.className = "count-pill";
    countNode.id = spec.countId;
    countNode.textContent = "0";
    headerRow.appendChild(countNode);

    const filterInput = documentObject.createElement("input");
    filterInput.className = "text-input right-view-filter";
    filterInput.type = "search";
    filterInput.setAttribute("placeholder", spec.filterPlaceholder);
    filterInput.setAttribute("aria-label", spec.filterPlaceholder);

    const scrollWrap = documentObject.createElement("div");
    scrollWrap.className = "right-view-scroll";
    const listNode = documentObject.createElement("div");
    listNode.className = spec.listClassName;
    listNode.id = spec.listId;
    scrollWrap.appendChild(listNode);

    container.replaceChildren(headerRow, filterInput, scrollWrap);
    return { countNode, filterInput, listNode };
}

/**
 * Builds the Left panel `Search` pane DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @returns {{ filterRow: HTMLDivElement, searchInput: HTMLInputElement, searchResultsList: HTMLElement }}
 */
export function buildSearchPaneDom(documentObject, container) {
    const searchInput = documentObject.createElement("input");
    searchInput.id = "search-input";
    searchInput.className = "text-input";
    searchInput.type = "search";
    searchInput.setAttribute("placeholder", "Search titles, blocks, fields, tags");
    searchInput.setAttribute("aria-label", "Search entities");

    const filterRow = documentObject.createElement("div");
    filterRow.className = "segmented-row segmented-compact";
    filterRow.setAttribute("role", "group");
    filterRow.setAttribute("aria-label", "Filter by entity type");

    const searchResultsList = documentObject.createElement("div");
    searchResultsList.className = "search-results-list";
    searchResultsList.id = "search-results-list";

    container.replaceChildren(searchInput, filterRow, searchResultsList);
    return { filterRow, searchInput, searchResultsList };
}

/**
 * Builds the central `.nom` and vault-file Viewport DOM inside `container` for `paneId`.
 * Primary `"left"` pane keeps canonical IDs; `"right"` split pane prefixes all element IDs with `"right-"`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Viewport host container.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {ViewportPaneId} [paneId] Viewport pane slot (`"left"` or `"right"`).
 * @returns {Record<string, any>}
 */
export function buildViewportDom(documentObject, container, createIcon, paneId = "left") {
    const resolvedPaneId = paneId === "right" ? "right" : "left";
    const idPrefix = resolvedPaneId === "right" ? "right-" : "";
    const elementId = (baseId) => `${idPrefix}${baseId}`;

    const root = documentObject.createElement("div");
    root.className = "app-base-viewport";
    root.dataset.paneId = resolvedPaneId;

    const viewHeader = documentObject.createElement("div");
    viewHeader.className = "view-header";

    const headerLeft = documentObject.createElement("div");
    headerLeft.className = "view-header-left";

    const historyGroup = documentObject.createElement("div");
    historyGroup.className = "history-nav-group";
    const historyBackButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "arrow-left",
        id: elementId("history-back-button"),
        label: "Navigate back",
    });
    historyBackButton.disabled = true;
    const historyForwardButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "arrow-right",
        id: elementId("history-forward-button"),
        label: "Navigate forward",
    });
    historyForwardButton.disabled = true;
    historyGroup.appendChild(historyBackButton);
    historyGroup.appendChild(historyForwardButton);
    headerLeft.appendChild(historyGroup);

    const viewHeaderEmptyTitle = documentObject.createElement("span");
    viewHeaderEmptyTitle.className = "view-header-empty-title";
    viewHeaderEmptyTitle.id = elementId("view-header-empty-title");
    viewHeaderEmptyTitle.textContent = "New tab";
    headerLeft.appendChild(viewHeaderEmptyTitle);

    const viewHeaderDocMeta = documentObject.createElement("div");
    viewHeaderDocMeta.className = "workspace-identity";
    viewHeaderDocMeta.id = elementId("view-header-doc-meta");
    viewHeaderDocMeta.hidden = true;

    const docPathButton = buildTextButton(
        documentObject,
        "path.nom",
        "path-chip-button",
        "button",
        elementId("doc-path-button")
    );
    docPathButton.title = "Move or rename .nom file";
    const docKindBadge = documentObject.createElement("span");
    docKindBadge.className = "pill";
    docKindBadge.id = elementId("doc-kind-badge");
    docKindBadge.textContent = "Entity";
    const docIdBadge = buildTextButton(
        documentObject,
        "entity-id",
        "block-id-chip block-id-button",
        "button",
        elementId("doc-id-badge")
    );
    docIdBadge.title = "Copy entity interlink";
    viewHeaderDocMeta.appendChild(docPathButton);
    viewHeaderDocMeta.appendChild(docKindBadge);
    viewHeaderDocMeta.appendChild(docIdBadge);
    headerLeft.appendChild(viewHeaderDocMeta);
    viewHeader.appendChild(headerLeft);

    const headerEnd = documentObject.createElement("div");
    headerEnd.className = "view-header-end";

    const viewHeaderActions = documentObject.createElement("div");
    viewHeaderActions.className = "view-header-right";
    viewHeaderActions.id = elementId("view-header-actions");
    viewHeaderActions.hidden = true;

    const modeSwitcher = documentObject.createElement("div");
    modeSwitcher.className = "segmented-row mode-switcher";
    modeSwitcher.setAttribute("role", "group");
    modeSwitcher.setAttribute("aria-label", "Document view mode");

    const modeToggleButton = buildTextButton(
        documentObject,
        "Edit",
        "btn btn-subtle btn-xs mode-toggle-btn",
        "button",
        elementId("mode-toggle-button")
    );
    modeToggleButton.dataset.mode = "display";
    modeToggleButton.setAttribute("aria-label", "Switch to Edit mode");
    modeToggleButton.title = "Switch to Edit mode";

    const modeRawButton = buildTextButton(
        documentObject,
        "Raw",
        "btn btn-subtle btn-xs mode-raw-toggle",
        "button",
        elementId("mode-raw-button")
    );
    modeRawButton.setAttribute("aria-pressed", "false");
    modeRawButton.title = "Toggle raw .nom source";
    modeSwitcher.appendChild(modeToggleButton);
    modeSwitcher.appendChild(modeRawButton);
    viewHeaderActions.appendChild(modeSwitcher);

    const workspaceActions = documentObject.createElement("div");
    workspaceActions.className = "workspace-actions";
    workspaceActions.id = elementId("workspace-actions");
    const deleteDocButton = buildTextButton(
        documentObject,
        "Delete",
        "btn btn-danger btn-xs",
        "button",
        elementId("delete-doc-button")
    );
    const deleteConfirmGroup = documentObject.createElement("div");
    deleteConfirmGroup.className = "inline-group";
    deleteConfirmGroup.id = elementId("delete-confirm-group");
    deleteConfirmGroup.hidden = true;
    const confirmDeleteButton = buildTextButton(
        documentObject,
        "Confirm delete",
        "btn btn-danger btn-xs",
        "button",
        elementId("confirm-delete-button")
    );
    const cancelDeleteButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-subtle btn-xs",
        "button",
        elementId("cancel-delete-button")
    );
    deleteConfirmGroup.appendChild(confirmDeleteButton);
    deleteConfirmGroup.appendChild(cancelDeleteButton);
    workspaceActions.appendChild(deleteDocButton);
    workspaceActions.appendChild(deleteConfirmGroup);
    viewHeaderActions.appendChild(workspaceActions);

    const viewHeaderPaneActions = documentObject.createElement("div");
    viewHeaderPaneActions.className = "view-header-pane-actions";
    const splitViewportButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "split-vertical",
        id: elementId("split-viewport-button"),
        label: "Split right",
        title: "Split right (Ctrl+\\)",
    });
    const closeSplitPaneButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "close",
        id: elementId("close-split-pane-button"),
        label: "Close pane",
        title: "Close pane",
    });
    closeSplitPaneButton.hidden = true;
    viewHeaderPaneActions.appendChild(splitViewportButton);
    viewHeaderPaneActions.appendChild(closeSplitPaneButton);

    headerEnd.appendChild(viewHeaderActions);
    headerEnd.appendChild(viewHeaderPaneActions);
    viewHeader.appendChild(headerEnd);
    root.appendChild(viewHeader);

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
    const submitMoveButton = buildTextButton(documentObject, "Move", "btn btn-primary btn-xs", "submit");
    const cancelMoveButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-subtle btn-xs",
        "button",
        elementId("cancel-move-button")
    );
    moveFileForm.appendChild(moveLabel);
    moveFileForm.appendChild(movePathInput);
    moveFileForm.appendChild(submitMoveButton);
    moveFileForm.appendChild(cancelMoveButton);
    root.appendChild(moveFileForm);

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
    const externalChangeReloadButton = buildTextButton(
        documentObject,
        "Reload from disk",
        "btn btn-primary btn-xs",
        "button",
        elementId("external-change-reload-button")
    );
    const externalChangeKeepButton = buildTextButton(
        documentObject,
        "Keep local edits",
        "btn btn-subtle btn-xs",
        "button",
        elementId("external-change-keep-button")
    );
    externalChangeActions.appendChild(externalChangeReloadButton);
    externalChangeActions.appendChild(externalChangeKeepButton);
    externalChangeBanner.appendChild(externalChangeMessage);
    externalChangeBanner.appendChild(externalChangeActions);
    root.appendChild(externalChangeBanner);

    const workspaceScroll = documentObject.createElement("div");
    workspaceScroll.className = "workspace-scroll";
    workspaceScroll.id = elementId("workspace-scroll");

    const emptyState = documentObject.createElement("div");
    emptyState.className = "new-tab-view";
    emptyState.id = elementId("empty-state");
    const newTabActions = documentObject.createElement("div");
    newTabActions.className = "new-tab-actions";
    const newTabNoteButton = buildNewTabAction(documentObject, createIcon, {
        icon: "edit",
        id: elementId("new-tab-note-button"),
        label: "New document",
        shortcut: "Ctrl + N",
    });
    const newTabTemplateButton = buildNewTabAction(documentObject, createIcon, {
        icon: "template",
        id: elementId("new-tab-template-button"),
        label: "New template",
        shortcut: null,
    });
    const newTabSwitcherButton = buildNewTabAction(documentObject, createIcon, {
        icon: "search",
        id: elementId("new-tab-switcher-button"),
        label: "Go to file",
        shortcut: "Ctrl + O",
    });
    newTabActions.appendChild(newTabNoteButton);
    newTabActions.appendChild(newTabTemplateButton);
    newTabActions.appendChild(newTabSwitcherButton);
    emptyState.appendChild(newTabActions);
    workspaceScroll.appendChild(emptyState);

    const workspaceBody = documentObject.createElement("div");
    workspaceBody.className = "workspace-body";
    workspaceBody.id = elementId("workspace-body");
    workspaceBody.hidden = true;

    const canvas = documentObject.createElement("div");
    canvas.className = "workspace-canvas";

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
    canvas.appendChild(displayPane);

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
        "btn btn-subtle btn-xs raw-save-btn",
        "button",
        elementId("raw-save-button")
    );
    rawSaveButton.title = "Save raw .nom source (Ctrl+S)";
    rawSaveButton.disabled = true;

    const rawFormatButton = buildTextButton(
        documentObject,
        "Format",
        "btn btn-subtle btn-xs",
        "button",
        elementId("raw-format-button")
    );
    rawFormatButton.title = "Format and indent .nom source (Shift+Alt+F)";

    const rawRevertButton = buildTextButton(
        documentObject,
        "Revert",
        "btn btn-subtle btn-xs",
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
    rawMetrics.append(rawIndentButton, rawCursorPosition, rawByteCount);
    rawToolbar.append(rawToolbarLeft, rawMetrics);
    rawPane.appendChild(rawToolbar);

    const rawEditorElements = buildRawEditorDom(documentObject, idPrefix);
    rawPane.appendChild(rawEditorElements.rawEditorFrame);
    canvas.appendChild(rawPane);
    workspaceBody.appendChild(canvas);
    workspaceScroll.appendChild(workspaceBody);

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
    workspaceScroll.appendChild(vaultFilePane);

    root.appendChild(workspaceScroll);
    container.replaceChildren(root);

    return {
        addBlockBar,
        addBlockButtons,
        binaryFallbackPane,
        cancelDeleteButton,
        cancelMoveButton,
        closeSplitPaneButton,
        confirmDeleteButton,
        deleteConfirmGroup,
        deleteDocButton,
        displayBlocks,
        displayHeaderMetaSlot,
        displayPane,
        displayTitleSlot,
        displayValidationBanner,
        docIdBadge,
        docKindBadge,
        docPathButton,
        emptyState,
        externalChangeBanner,
        externalChangeKeepButton,
        externalChangeMessage,
        externalChangeReloadButton,
        historyBackButton,
        historyForwardButton,
        modeRawButton,
        modeToggleButton,
        moveFileForm,
        movePathInput,
        newTabNoteButton,
        newTabSwitcherButton,
        newTabTemplateButton,
        pluginHostPane,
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
        rawTextFilePane,
        root,
        splitViewportButton,
        vaultFilePane,
        viewHeaderActions,
        viewHeaderDocMeta,
        viewHeaderEmptyTitle,
        viewHeaderPaneActions,
        workspaceActions,
        workspaceBody,
        workspaceScroll,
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
    const fragment = documentObject.createDocumentFragment();
    for (const rule of blockRules ?? []) {
        const button = buildTextButton(
            documentObject,
            formatDirectiveLabel(rule.directive),
            "btn btn-subtle btn-xs",
            "button"
        );
        button.setAttribute("data-display-add-block", rule.directive);
        button.addEventListener("click", () => {
            onAddBlock(rule.directive);
        });
        fragment.appendChild(button);
    }
    viewport.addBlockButtons.replaceChildren(fragment);
}

/**
 * Rebuilds the Search pane directive filter pills dynamically from `ActiveSchema.entityRules`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} filterRow Target segmented filter row.
 * @param {ActiveSchema | null | undefined} activeSchema Active compiled ruleset schema.
 * @param {string} activeDirective Currently selected directive filter (`"all"` or `<directive>`).
 * @param {(directive: string) => void} onSelectDirective Filter click callback.
 */
export function syncSearchDirectiveFilters(
    documentObject,
    filterRow,
    activeSchema,
    activeDirective,
    onSelectDirective
) {
    if (!filterRow) {
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    /** @type {Array<[string, string]>} */
    const entries = [["all", "All"]];
    const sortedRules = [...(activeSchema?.entityRules ?? [])].sort((left, right) => {
        const leftWeight = left.directive === "document" ? 0 : left.directive === "template" ? 1 : 2;
        const rightWeight =
            right.directive === "document" ? 0 : right.directive === "template" ? 1 : 2;
        if (leftWeight !== rightWeight) {
            return leftWeight - rightWeight;
        }
        return left.directive.localeCompare(right.directive);
    });
    for (const rule of sortedRules) {
        entries.push([rule.directive, formatDirectiveLabel(rule.directive)]);
    }

    for (const [directive, label] of entries) {
        const button = buildTextButton(documentObject, label, "btn btn-subtle btn-xs", "button");
        button.setAttribute("data-filter-directive", directive);
        button.setAttribute("aria-pressed", String(directive === activeDirective));
        button.addEventListener("click", () => {
            onSelectDirective(directive);
        });
        fragment.appendChild(button);
    }
    filterRow.replaceChildren(fragment);
}

/**
 * Builds one icon button element using safe DOM APIs.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {{ className: string, icon: string, id?: string, label: string, title?: string }} spec Button attributes.
 * @returns {HTMLButtonElement}
 */
function buildIconButton(documentObject, createIcon, spec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = spec.className;
    if (spec.id) {
        button.id = spec.id;
    }
    button.setAttribute("aria-label", spec.label);
    button.title = spec.title ?? spec.label;
    button.appendChild(createIcon(spec.icon));
    return button;
}

/**
 * Builds one centered New tab action pill button.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {{ icon: string, id: string, label: string, shortcut: string | null }} spec Action configuration.
 * @returns {HTMLButtonElement}
 */
function buildNewTabAction(documentObject, createIcon, spec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "new-tab-action-button";
    button.id = spec.id;

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "new-tab-action-label";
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

/**
 * Builds one plain text button element.
 * @param {Document} documentObject DOM document factory.
 * @param {string} label Button label text.
 * @param {string} className CSS classes.
 * @param {"button" | "reset" | "submit"} [type] HTML button type.
 * @param {string} [id] Optional element ID.
 * @returns {HTMLButtonElement}
 */
function buildTextButton(documentObject, label, className, type = "button", id = "") {
    const button = documentObject.createElement("button");
    button.type = type;
    button.className = className;
    if (id) {
        button.id = id;
    }
    button.textContent = label;
    return button;
}
