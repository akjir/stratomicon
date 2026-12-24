// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM per-window viewport assembly (internal document tab strip, document header,
 * Display/Raw/vault-file canvas) and public DOM-builder facade for the core `app-base` plugin.
 */

import { buildIconButton, buildTextButton } from "./panel_dom.js";
import {
    buildExternalChangeBanner,
    buildMoveFileForm,
    buildViewportDisplayPane,
    buildViewportEmptyState,
    buildViewportRawPane,
    buildViewportVaultFilePane,
} from "./viewport_dom.js";

export {
    buildFilesPaneDom,
    buildQuickSwitcherDom,
    buildRightListPaneDom,
    buildSearchPaneDom,
    syncSearchDirectiveFilters,
} from "./panel_dom.js";
export { syncAddBlockBar } from "./viewport_dom.js";

/**
 * Builds the central `.nom` and vault-file Viewport DOM inside `container` for `paneId`.
 * Primary window uses canonical unprefixed IDs; additional tiled windows prefix IDs with `${paneId}-`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Window surface host container.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {string} [paneId] Shell-assigned window ID.
 * @param {string} [idPrefix] Optional element ID prefix (`""` for primary window).
 * @returns {Record<string, any>}
 */
export function buildViewportDom(
    documentObject,
    container,
    createIcon,
    paneId = "win-1",
    idPrefix = ""
) {
    const resolvedPaneId = typeof paneId === "string" && paneId.length > 0 ? paneId : "win-1";
    const elementId = (baseId) => `${idPrefix}${baseId}`;

    const root = documentObject.createElement("div");
    root.className = "app-base-viewport";
    root.dataset.paneId = resolvedPaneId;

    const tabBarBundle = buildWindowTabBar(documentObject, createIcon, elementId);
    const headerBundle = buildViewportHeader(documentObject, createIcon, elementId);
    const moveBundle = buildMoveFileForm(documentObject, elementId);
    const externalBundle = buildExternalChangeBanner(documentObject, elementId);
    const emptyBundle = buildViewportEmptyState(documentObject, createIcon, elementId);
    const displayBundle = buildViewportDisplayPane(documentObject, elementId);
    const rawBundle = buildViewportRawPane(documentObject, elementId, idPrefix);
    const vaultFileBundle = buildViewportVaultFilePane(documentObject, elementId);

    const workspaceScroll = documentObject.createElement("div");
    workspaceScroll.className = "workspace-scroll";
    workspaceScroll.id = elementId("workspace-scroll");
    workspaceScroll.appendChild(emptyBundle.emptyState);

    const workspaceBody = documentObject.createElement("div");
    workspaceBody.className = "workspace-body";
    workspaceBody.id = elementId("workspace-body");
    workspaceBody.hidden = true;

    const canvas = documentObject.createElement("div");
    canvas.className = "workspace-canvas";
    canvas.appendChild(displayBundle.displayPane);
    canvas.appendChild(rawBundle.rawPane);
    workspaceBody.appendChild(canvas);
    workspaceScroll.appendChild(workspaceBody);
    workspaceScroll.appendChild(vaultFileBundle.vaultFilePane);

    root.appendChild(tabBarBundle.tabBar);
    root.appendChild(headerBundle.viewHeader);
    root.appendChild(moveBundle.moveFileForm);
    root.appendChild(externalBundle.externalChangeBanner);
    root.appendChild(workspaceScroll);
    container.replaceChildren(root);

    return {
        ...displayBundle,
        ...emptyBundle,
        ...externalBundle,
        ...headerBundle,
        ...moveBundle,
        ...rawBundle,
        ...tabBarBundle,
        ...vaultFileBundle,
        root,
        workspaceBody,
        workspaceScroll,
    };
}

/**
 * Builds the compact per-window internal document tab strip (`New tab` button + tab list).
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {(baseId: string) => string} elementId Window-scoped element ID builder.
 * @returns {{ tabAddButton: HTMLButtonElement, tabBar: HTMLDivElement, tabList: HTMLDivElement }}
 */
function buildWindowTabBar(documentObject, createIcon, elementId) {
    const tabBar = documentObject.createElement("div");
    tabBar.className = "app-base-tabbar";
    tabBar.id = elementId("app-base-tabbar");

    const tabList = documentObject.createElement("div");
    tabList.className = "app-base-tab-list";
    tabList.id = elementId("app-base-tab-list");
    tabList.setAttribute("role", "tablist");
    tabList.setAttribute("aria-label", "Open documents");

    const tabAddButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-xs app-base-tab-add",
        icon: "plus",
        id: elementId("app-base-tab-add"),
        label: "New tab",
        title: "New tab (Ctrl+T)",
    });

    tabBar.append(tabList, tabAddButton);
    return { tabAddButton, tabBar, tabList };
}

/**
 * Builds the view sub-header band combining history navigation, entity metadata, mode toggles, and tile-split trigger.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {(baseId: string) => string} elementId Window-scoped element ID builder.
 * @returns {Record<string, HTMLElement>}
 */
function buildViewportHeader(documentObject, createIcon, elementId) {
    const viewHeader = documentObject.createElement("div");
    viewHeader.className = "view-header";

    const leftBundle = buildViewportHeaderLeft(documentObject, createIcon, elementId);
    const endBundle = buildViewportHeaderEnd(documentObject, createIcon, elementId);

    viewHeader.appendChild(leftBundle.headerLeft);
    viewHeader.appendChild(endBundle.headerEnd);

    return {
        cancelDeleteButton: endBundle.cancelDeleteButton,
        confirmDeleteButton: endBundle.confirmDeleteButton,
        deleteConfirmGroup: endBundle.deleteConfirmGroup,
        deleteDocButton: endBundle.deleteDocButton,
        docIdBadge: leftBundle.docIdBadge,
        docKindBadge: leftBundle.docKindBadge,
        docPathButton: leftBundle.docPathButton,
        historyBackButton: leftBundle.historyBackButton,
        historyForwardButton: leftBundle.historyForwardButton,
        modeRawButton: endBundle.modeRawButton,
        modeToggleButton: endBundle.modeToggleButton,
        splitViewportButton: endBundle.splitViewportButton,
        viewHeader,
        viewHeaderActions: endBundle.viewHeaderActions,
        viewHeaderDocMeta: leftBundle.viewHeaderDocMeta,
        viewHeaderEmptyTitle: leftBundle.viewHeaderEmptyTitle,
        viewHeaderPaneActions: endBundle.viewHeaderPaneActions,
        workspaceActions: endBundle.workspaceActions,
    };
}

/**
 * Builds the right-hand Display/Edit toggle, Raw toggle, Delete confirmation, and Split right tile action.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {(baseId: string) => string} elementId Window-scoped element ID builder.
 * @returns {Record<string, HTMLElement>}
 */
function buildViewportHeaderEnd(documentObject, createIcon, elementId) {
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
        title: "Open in new tiled window to the right (Ctrl+\\)",
    });
    viewHeaderPaneActions.appendChild(splitViewportButton);

    headerEnd.appendChild(viewHeaderActions);
    headerEnd.appendChild(viewHeaderPaneActions);
    return {
        cancelDeleteButton,
        confirmDeleteButton,
        deleteConfirmGroup,
        deleteDocButton,
        headerEnd,
        modeRawButton,
        modeToggleButton,
        splitViewportButton,
        viewHeaderActions,
        viewHeaderPaneActions,
        workspaceActions,
    };
}

/**
 * Builds the left-hand history navigation buttons, empty title label, and entity identity badges.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {(baseId: string) => string} elementId Window-scoped element ID builder.
 * @returns {Record<string, HTMLElement>}
 */
function buildViewportHeaderLeft(documentObject, createIcon, elementId) {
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

    return {
        docIdBadge,
        docKindBadge,
        docPathButton,
        headerLeft,
        historyBackButton,
        historyForwardButton,
        viewHeaderDocMeta,
        viewHeaderEmptyTitle,
    };
}
