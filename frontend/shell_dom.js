// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stateless DOM query, plugin metadata, sorting, and chrome helper utilities for the App Shell.
 */

import { createShellIcon } from "./shell_icons.js";

const INTERACTIVE_DRAG_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
const PACKAGE_VERSION_HEX_PATTERN = /^[0-9a-f]{12,64}$/;
const TRAILING_PATH_SEPARATORS_PATTERN = /[/\\]+$/;

/**
 * Appends a short `?v=<packageSha256>` cache-busting token when a valid package SHA-256 digest
 * is present so reloaded external plugin updates bypass stale WebView ES module caches cleanly.
 * @param {string | null | undefined} assetUrl Resolved plugin asset URL.
 * @param {string | null | undefined} packageSha256 Optional canonical lowercase SHA-256 package digest.
 * @returns {string | null}
 */
export function appendPackageVersionQuery(assetUrl, packageSha256) {
    if (typeof assetUrl !== "string" || assetUrl.length === 0) {
        return null;
    }
    if (typeof packageSha256 !== "string" || !PACKAGE_VERSION_HEX_PATTERN.test(packageSha256)) {
        return assetUrl;
    }
    const separator = assetUrl.includes("?") ? "&" : "?";
    return `${assetUrl}${separator}v=${packageSha256.slice(0, 12)}`;
}

/**
 * Builds the fallback skeleton viewport element shown when no viewport plugin is active.
 * @param {Document} documentObject DOM document factory.
 * @returns {HTMLDivElement}
 */
export function buildEmptySkeletonViewport(documentObject) {
    const empty = documentObject.createElement("div");
    empty.className = "shell-empty-viewport";
    const heading = documentObject.createElement("h2");
    heading.className = "shell-empty-heading";
    heading.textContent = "No viewport plugin active";
    const note = documentObject.createElement("p");
    note.className = "muted-note";
    note.textContent =
        "Stratomicon shell is running in skeleton mode. Open Settings or Switch vault from the ribbon.";
    empty.appendChild(heading);
    empty.appendChild(note);
    return empty;
}

/**
 * Builds one side-panel icon tab button element for a registered plugin panel view.
 * @param {Document} documentObject DOM document factory.
 * @param {"left" | "right"} side Target panel side.
 * @param {ShellPanelViewEntry} view Registered panel view descriptor.
 * @param {boolean} isSelected True when this view is currently selected.
 * @param {(side: "left" | "right", viewId: string) => boolean} onActivate Panel activation callback.
 * @returns {HTMLButtonElement}
 */
export function buildPanelTabButton(documentObject, side, view, isSelected, onActivate) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "icon-tab-btn";
    button.setAttribute("role", "tab");
    button.setAttribute("data-panel-side", side);
    button.setAttribute("data-panel-view-id", view.id);
    if (view.tabElementId) {
        button.id = view.tabElementId;
    }
    button.setAttribute("aria-selected", String(isSelected));
    button.setAttribute("aria-pressed", String(isSelected));
    button.setAttribute("aria-label", view.title);
    button.title = view.title;
    button.appendChild(createShellIcon(documentObject, view.icon || "plug"));
    button.addEventListener("click", () => onActivate(side, view.id));
    return button;
}

/**
 * Returns true when `plugin` is a verified Core plugin declaring a `ribbon_bottom` UI slot.
 * @param {PluginDescriptor | null | undefined} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
export function canUseCoreBottomRibbon(plugin) {
    if (!plugin || plugin.origin !== "core" || !Array.isArray(plugin.uiSlots)) {
        return false;
    }
    return plugin.uiSlots.some((slot) => slot?.region === "ribbon_bottom");
}

/**
 * Returns the default browser-mode fallback window state object.
 * @returns {WindowState}
 */
export function createDefaultWindowState() {
    return {
        available: false,
        decorated: true,
        frameMode: "native",
        maximized: false,
        platform: "browser",
    };
}

/**
 * Creates the monomorphic initial state object owned by `createShellHost`.
 * @param {Document} documentObject DOM document root.
 * @returns {ShellHostState}
 */
export function createInitialShellState(documentObject) {
    return {
        activeLeftViewsByPlugin: new Map(),
        activeRightViewsByPlugin: new Map(),
        activeVaultEpoch: 0,
        activeViewportId: null,
        coreEventUnsubscribe: null,
        eventListeners: new Map(),
        externalFileDropUnsubscribe: null,
        focusedViewportPane: "left",
        lastCoreEventSeq: 0,
        leftFooterItems: [],
        leftPanelOpen: true,
        leftViews: [],
        loadedPlugins: new Map(),
        loadingPlugins: new Set(),
        openingVaultPath: null,
        platformCapabilities: null,
        pluginDescriptors: new Map(),
        restoreWorkspaceState: true,
        ribbonActions: [],
        ribbonBottomActions: [],
        rightFooterItems: [],
        rightPanelOpen: true,
        rightViews: [],
        statusItems: [],
        tabListPane: null,
        tabsState: null,
        theme: documentObject.documentElement?.dataset?.theme ?? "dark",
        titlebarItems: [],
        transport: null,
        undoHandler: null,
        vaultSnapshot: null,
        viewportPaneCleanups: { left: null, right: null },
        viewportSplit: false,
        viewports: [],
        windowCloseRequestedUnsubscribe: null,
        windowState: createDefaultWindowState(),
    };
}

/**
 * Builds the plugin-attributed diagnostic logging helper attached to every UI plugin context.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null} transport Active backend or plugin-scoped transport adapter.
 * @param {string} pluginId Verified plugin identifier.
 * @returns {Readonly<PluginLogApi>}
 */
export function createPluginLogApi(transport, pluginId) {
    const emitPluginLog = (level, event, fields = {}, message = null) => {
        if (typeof transport?.pluginLogEvent !== "function") {
            return Promise.resolve({ recorded: false });
        }
        return transport.pluginLogEvent(pluginId, level, event, fields, message);
    };
    return Object.freeze({
        debug: (event, fields = {}, message = null) => emitPluginLog("debug", event, fields, message),
        error: (event, fields = {}, message = null) => emitPluginLog("error", event, fields, message),
        event: emitPluginLog,
        info: (event, fields = {}, message = null) => emitPluginLog("info", event, fields, message),
        warn: (event, fields = {}, message = null) => emitPluginLog("warn", event, fields, message),
    });
}

/**
 * Performs standard browser ES-module dynamic import.
 * @param {string} moduleUrl Resolved plugin script URL.
 * @returns {Promise<unknown>}
 */
export function defaultDynamicImport(moduleUrl) {
    return import(moduleUrl);
}

/**
 * Computes the canonical `<vault>/.stratomicon/plugins` path from a normalized vault root string.
 * @param {string | null | undefined} vaultPath Normalized local vault directory path.
 * @returns {string | null}
 */
export function deriveExternalPluginsPath(vaultPath) {
    if (typeof vaultPath !== "string") {
        return null;
    }
    const trimmed = vaultPath.trim().replace(TRAILING_PATH_SEPARATORS_PATTERN, "");
    if (trimmed.length === 0) {
        return null;
    }
    return `${trimmed}/.stratomicon/plugins`;
}

/**
 * Formats an unknown error into a concise Sentence-case message.
 * @param {unknown} error Caught rejection or error.
 * @returns {string}
 */
export function formatShellError(error) {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    return "Operation failed.";
}

/**
 * Returns true when `target` is inside an interactive control inside the Titlebar.
 * @param {EventTarget | Node | null | undefined} target Event target node.
 * @returns {boolean}
 */
export function isInteractiveTitlebarTarget(target) {
    let current = /** @type {Node | null} */ (target ?? null);
    while (current !== null && current !== undefined) {
        if (current.nodeType === 1) {
            const element = /** @type {Element} */ (current);
            if (
                INTERACTIVE_DRAG_TAGS.has(element.tagName) ||
                element.classList?.contains("workspace-tab")
            ) {
                return true;
            }
        }
        current = current.parentNode ?? null;
    }
    return false;
}

/**
 * Returns true when `plugin` is effectively active and permitted to run in the current session.
 * @param {PluginDescriptor | null | undefined} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
export function isPluginActive(plugin) {
    if (!plugin || typeof plugin !== "object") {
        return false;
    }
    if (typeof plugin.active === "boolean") {
        return plugin.active;
    }
    if (plugin.enabled === false) {
        return false;
    }
    if (
        plugin.status === "disabled" ||
        plugin.status === "disabled_by_external_policy" ||
        plugin.status === "disabled_by_wasm"
    ) {
        return false;
    }
    if (plugin.status === "pending_wasm_approval" && plugin.wasmMode === "required") {
        return false;
    }
    return true;
}

/**
 * Returns true when `target` lies inside a workspace tab close button (`.workspace-tab-close`).
 * @param {EventTarget | Node | null | undefined} target Event target node.
 * @returns {boolean}
 */
export function isTabCloseTarget(target) {
    let current = /** @type {Node | null} */ (target ?? null);
    while (current !== null && current !== undefined) {
        if (current.nodeType === 1) {
            const element = /** @type {Element} */ (current);
            if (element.classList?.contains("workspace-tab-close")) {
                return true;
            }
        }
        current = current.parentNode ?? null;
    }
    return false;
}

/**
 * Normalizes a candidate viewport pane identifier strictly into `"left"` or `"right"`.
 * @param {unknown} paneId Candidate pane identifier.
 * @returns {ViewportPaneId}
 */
export function normalizeViewportPaneId(paneId) {
    return paneId === "right" ? "right" : "left";
}

/**
 * Resolves all static skeleton DOM nodes declared in `frontend/index.html`.
 * @param {Document} documentObject DOM document root.
 * @returns {Record<string, any>}
 */
export function queryShellElements(documentObject) {
    return {
        appShell: documentObject.getElementById("app-shell"),
        externalPluginsWarningCancel: documentObject.getElementById(
            "external-plugins-warning-cancel"
        ),
        externalPluginsWarningConfirm: documentObject.getElementById(
            "external-plugins-warning-confirm"
        ),
        externalPluginsWarningModal: documentObject.getElementById("external-plugins-warning-modal"),
        externalPluginsWarningPath: documentObject.getElementById("external-plugins-warning-path"),
        fileHandlingListContainer: documentObject.getElementById("file-handling-list-container"),
        layoutGrid: documentObject.getElementById("layout-grid"),
        leftPanel: documentObject.getElementById("left-panel"),
        leftPanelBody: documentObject.getElementById("left-panel-body"),
        leftPanelFooter: documentObject.getElementById("left-panel-footer"),
        leftPanelHeader: documentObject.getElementById("left-panel-header"),
        leftPanelResizeHandle: documentObject.getElementById("left-panel-resize-handle"),
        leftPanelTabs: documentObject.getElementById("left-panel-tabs"),
        leftPanelToggleButton: documentObject.getElementById("left-panel-toggle-button"),
        newTabButton: documentObject.getElementById("new-tab-button"),
        newTabButtonRight: documentObject.getElementById("new-tab-button-right"),
        pluginsListContainer: documentObject.getElementById("plugins-list-container"),
        ribbon: documentObject.getElementById("ribbon"),
        ribbonActions: documentObject.getElementById("ribbon-actions"),
        ribbonBottom: documentObject.getElementById("ribbon-bottom"),
        ribbonBottomActions: documentObject.getElementById("ribbon-bottom-actions"),
        ribbonSettingsButton: documentObject.getElementById("ribbon-settings-button"),
        ribbonVaultButton: documentObject.getElementById("ribbon-vault-button"),
        rightPanel: documentObject.getElementById("right-panel"),
        rightPanelBody: documentObject.getElementById("right-panel-body"),
        rightPanelFooter: documentObject.getElementById("right-panel-footer"),
        rightPanelHeader: documentObject.getElementById("right-panel-header"),
        rightPanelResizeHandle: documentObject.getElementById("right-panel-resize-handle"),
        rightPanelTabs: documentObject.getElementById("right-panel-tabs"),
        rightPanelToggleButton: documentObject.getElementById("right-panel-toggle-button"),
        serverAutoStartCheckbox: documentObject.getElementById("server-autostart-checkbox"),
        serverBindForm: documentObject.getElementById("server-bind-form"),
        serverBindInput: documentObject.getElementById("server-bind-input"),
        serverControlsSection: documentObject.getElementById("server-controls-section"),
        serverMcpUrlLabel: documentObject.getElementById("server-mcp-url-label"),
        serverRemoteVaultSwitchCheckbox: documentObject.getElementById(
            "server-remote-vault-switch-checkbox"
        ),
        serverRemoteVaultSwitchRow: documentObject.getElementById(
            "server-remote-vault-switch-row"
        ),
        serverStatusBadge: documentObject.getElementById("server-status-badge"),
        serverToggleButton: documentObject.getElementById("server-toggle-button"),
        serverUnavailableNote: documentObject.getElementById("server-unavailable-note"),
        settingsActiveTitle: documentObject.getElementById("settings-active-title"),
        settingsCloseButton: documentObject.getElementById("settings-close-button"),
        settingsCoreNavList: documentObject.getElementById("settings-core-nav-list"),
        settingsModal: documentObject.getElementById("settings-modal"),
        settingsPaneAppearance: documentObject.getElementById("settings-pane-appearance"),
        settingsPaneFileHandling: documentObject.getElementById("settings-pane-file-handling"),
        settingsPanePlugins: documentObject.getElementById("settings-pane-plugins"),
        settingsPaneServer: documentObject.getElementById("settings-pane-server"),
        settingsPluginNavList: documentObject.getElementById("settings-plugin-nav-list"),
        settingsPluginNavSection: documentObject.getElementById("settings-plugin-nav-section"),
        settingsPluginPanes: documentObject.getElementById("settings-plugin-panes"),
        settingsResetWorkspaceStateButton: documentObject.getElementById(
            "settings-reset-workspace-state-button"
        ),
        settingsRestoreWorkspaceStateCheckbox: documentObject.getElementById(
            "settings-restore-workspace-state-checkbox"
        ),
        settingsTabAppearance: documentObject.getElementById("settings-tab-appearance"),
        settingsTabFileHandling: documentObject.getElementById("settings-tab-file-handling"),
        settingsTabPlugins: documentObject.getElementById("settings-tab-plugins"),
        settingsTabServer: documentObject.getElementById("settings-tab-server"),
        settingsThemeSelect: documentObject.getElementById("settings-theme-select"),
        settingsWindowFrameRow: documentObject.getElementById("settings-window-frame-row"),
        settingsWindowFrameSelect: documentObject.getElementById("settings-window-frame-select"),
        statusBar: documentObject.getElementById("status-bar"),
        statusBarLeftSlot: documentObject.getElementById("status-bar-left-slot"),
        statusBarRightSlot: documentObject.getElementById("status-bar-right-slot"),
        statusMessage: documentObject.getElementById("status-message"),
        statusPluginSeparator: documentObject.getElementById("status-plugin-separator"),
        tabListButton: documentObject.getElementById("tab-list-button"),
        tabListButtonRight: documentObject.getElementById("tab-list-button-right"),
        tabListPopover: documentObject.getElementById("tab-list-popover"),
        tabStrip: documentObject.getElementById("tab-strip"),
        tabStripRight: documentObject.getElementById("tab-strip-right"),
        titlebar: documentObject.getElementById("titlebar"),
        titlebarCenter: documentObject.getElementById("titlebar-center"),
        titlebarControls: documentObject.getElementById("titlebar-controls"),
        titlebarPaneLeft: documentObject.getElementById("titlebar-pane-left"),
        titlebarPaneRight: documentObject.getElementById("titlebar-pane-right"),
        titlebarPluginSlot: documentObject.getElementById("titlebar-plugin-slot"),
        titlebarPluginSlotRight: documentObject.getElementById("titlebar-plugin-slot-right"),
        titlebarSurfaceHeader: documentObject.getElementById("titlebar-surface-header"),
        titlebarSurfaceHeaderRight: documentObject.getElementById("titlebar-surface-header-right"),
        titlebarSurfaceTitle: documentObject.getElementById("titlebar-surface-title"),
        titlebarSurfaceTitleRight: documentObject.getElementById("titlebar-surface-title-right"),
        titlebarTabsGroup: documentObject.getElementById("titlebar-tabs-group"),
        titlebarTabsGroupRight: documentObject.getElementById("titlebar-tabs-group-right"),
        transportBadge: documentObject.getElementById("transport-badge"),
        undoActionButton: documentObject.getElementById("undo-action-button"),
        vaultCreateOpenButton: documentObject.getElementById("vault-create-open-button"),
        vaultLanguageSelect: documentObject.getElementById("vault-language-select"),
        vaultLogoHost: documentObject.getElementById("vault-logo-host"),
        vaultManagerList: documentObject.getElementById("vault-manager-list"),
        vaultManagerOverview: documentObject.getElementById("vault-manager-overview"),
        vaultManagerSubview: documentObject.getElementById("vault-manager-subview"),
        vaultManagerVersion: documentObject.getElementById("vault-manager-version"),
        vaultModal: documentObject.getElementById("vault-modal"),
        vaultOpenFolderButton: documentObject.getElementById("vault-open-folder-button"),
        vaultSwitcherPopover: documentObject.getElementById("vault-switcher-popover"),
        viewport: documentObject.getElementById("viewport"),
        viewportHost: documentObject.getElementById("viewport-host"),
        viewportPaneLeft: documentObject.getElementById("viewport-pane-left"),
        viewportPaneLeftHost: documentObject.getElementById("viewport-pane-left-host"),
        viewportPaneRight: documentObject.getElementById("viewport-pane-right"),
        viewportPaneRightHost: documentObject.getElementById("viewport-pane-right-host"),
        viewportSplitDropOverlay: documentObject.getElementById("viewport-split-drop-overlay"),
        viewportSplitResizeHandle: documentObject.getElementById("viewport-split-resize-handle"),
        windowCloseButton: documentObject.getElementById("window-close-button"),
        windowControls: documentObject.getElementById("window-controls"),
        windowMaximizeButton: documentObject.getElementById("window-maximize-button"),
        windowMinimizeButton: documentObject.getElementById("window-minimize-button"),
    };
}

/**
 * Removes any `<link data-plugin-style="...">` elements belonging to plugins no longer active.
 * @param {Document} documentObject DOM document root.
 * @param {Set<string>} activePluginIds Set of currently active plugin identifiers.
 */
export function removeOrphanPluginStylesheets(documentObject, activePluginIds) {
    const head = documentObject?.head;
    if (!head || !head.childNodes) {
        return;
    }
    for (const node of Array.from(head.childNodes)) {
        const element = /** @type {Element} */ (node);
        const pluginId = element?.getAttribute?.("data-plugin-style") ?? null;
        if (typeof pluginId !== "string" || pluginId.length === 0 || activePluginIds.has(pluginId)) {
            continue;
        }
        if (node.parentNode && typeof node.parentNode.removeChild === "function") {
            node.parentNode.removeChild(node);
        }
    }
}

/**
 * Renders one sorted group of ribbon icon buttons into `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Target ribbon container element.
 * @param {Array<ShellRibbonActionEntry>} entries Registered ribbon action entries.
 * @param {() => void} onAfterClick Callback invoked after an action click to refresh active states.
 */
export function renderRibbonActionGroup(documentObject, container, entries, onAfterClick) {
    const sorted = sortByOrderThenId(entries);
    const fragment = documentObject.createDocumentFragment();
    for (const entry of sorted) {
        fragment.appendChild(buildRibbonActionButton(documentObject, entry, onAfterClick));
    }
    container.replaceChildren(fragment);
}

/**
 * Renders side-panel icon tab buttons and visibility-toggled view containers in a single reflow.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} tabsContainer Panel tab strip container.
 * @param {HTMLElement | null | undefined} bodyContainer Panel body host container.
 * @param {"left" | "right"} side Target panel side.
 * @param {Array<ShellPanelViewEntry>} views Ordered panel view descriptors.
 * @param {string | null} activeId Currently active view identifier.
 * @param {(side: "left" | "right", viewId: string) => boolean} onActivate Tab activation callback.
 */
export function renderSidePanelElements(
    documentObject,
    tabsContainer,
    bodyContainer,
    side,
    views,
    activeId,
    onActivate
) {
    if (tabsContainer) {
        const fragment = documentObject.createDocumentFragment();
        for (const view of views) {
            fragment.appendChild(
                buildPanelTabButton(documentObject, side, view, view.id === activeId, onActivate)
            );
        }
        tabsContainer.replaceChildren(fragment);
    }
    if (!bodyContainer) {
        return;
    }
    const bodyFragment = documentObject.createDocumentFragment();
    for (const view of views) {
        view.container.hidden = view.id !== activeId;
        bodyFragment.appendChild(view.container);
    }
    bodyContainer.replaceChildren(bodyFragment);
}

/**
 * Mounts an ordered list of `{ container }` slot items into a host container in a single reflow.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} hostContainer Destination host element.
 * @param {Array<{ container: HTMLElement }>} items Ordered slot descriptors.
 */
export function renderSlotContainers(documentObject, hostContainer, items) {
    const fragment = documentObject.createDocumentFragment();
    for (const item of items) {
        fragment.appendChild(item.container);
    }
    hostContainer.replaceChildren(fragment);
}

/**
 * Renders registered status bar plugin items split across left and right status bar slots.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {Array<ShellStatusItemEntry>} statusItems Registered status item descriptors.
 */
export function renderStatusBarItems(documentObject, elements, statusItems) {
    const sorted = sortByOrderThenId(statusItems);
    const leftFragment = documentObject.createDocumentFragment();
    const rightFragment = documentObject.createDocumentFragment();
    let rightCount = 0;

    for (const item of sorted) {
        if (item.align === "left") {
            leftFragment.appendChild(item.container);
        } else {
            rightFragment.appendChild(item.container);
            rightCount += 1;
        }
    }
    elements.statusBarLeftSlot?.replaceChildren(leftFragment);
    elements.statusBarRightSlot?.replaceChildren(rightFragment);
    if (elements.statusPluginSeparator) {
        elements.statusPluginSeparator.hidden = rightCount === 0;
    }
}

/**
 * Safely invokes a plugin cleanup function or `{ dispose }` handle.
 * @param {unknown} handle Cleanup callback or disposable handle.
 */
export function runCleanup(handle) {
    if (typeof handle === "function") {
        handle();
    } else if (
        typeof handle === "object" &&
        handle !== null &&
        typeof (/** @type {{ dispose?: unknown }} */ (handle).dispose) === "function"
    ) {
        /** @type {{ dispose: () => void }} */ (handle).dispose();
    }
}

/**
 * Invokes a slot mount callback cleanly and returns its optional teardown handle.
 * @param {((container: HTMLElement) => unknown) | undefined} mountFunction Mount function.
 * @param {HTMLElement} container Destination container node.
 * @returns {unknown}
 */
export function runMount(mountFunction, container) {
    if (typeof mountFunction === "function") {
        return mountFunction(container);
    }
    return null;
}

/**
 * Returns true when a plugin descriptor defines a shell UI entry module that should activate at startup.
 * Handler-only Web Component plugins (`fileHandlers`, `entityHandlers`, or `blockHandlers` with no
 * `uiSlots` and not `required`) stay lazy until a matching file, entity, or block opens.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
export function shouldActivateUiPlugin(plugin) {
    if (!isPluginActive(plugin)) {
        return false;
    }
    if (typeof plugin.ui?.entry !== "string" || plugin.ui.entry.length === 0) {
        return false;
    }
    if (Boolean(plugin.required) || (Array.isArray(plugin.uiSlots) && plugin.uiSlots.length > 0)) {
        return true;
    }
    const hasFileHandlers =
        Array.isArray(plugin.fileHandlers) &&
        plugin.fileHandlers.length > 0 &&
        typeof plugin.ui.tagName === "string" &&
        plugin.ui.tagName.length > 0;
    const hasNomHandlers =
        (Array.isArray(plugin.entityHandlers) && plugin.entityHandlers.length > 0) ||
        (Array.isArray(plugin.blockHandlers) && plugin.blockHandlers.length > 0);
    return !hasFileHandlers && !hasNomHandlers;
}

/**
 * Sorts registered UI entries deterministically by ascending numeric `order`, then ASCII `id`.
 * @template {{ id: string, order: number }} T
 * @param {Array<T>} entries Registered items.
 * @returns {Array<T>}
 */
export function sortByOrderThenId(entries) {
    return [...entries].sort((left, right) => {
        if (left.order !== right.order) {
            return left.order - right.order;
        }
        return String(left.id).localeCompare(String(right.id));
    });
}

/**
 * Sorts discovered plugins so required Core plugins activate first, followed by other Core then External plugins.
 * @param {Array<PluginDescriptor>} plugins Plugin descriptor list.
 * @returns {Array<PluginDescriptor>}
 */
export function sortPluginsForLoad(plugins) {
    return [...(plugins ?? [])].sort((left, right) => {
        const leftRequired = left.required ? 0 : 1;
        const rightRequired = right.required ? 0 : 1;
        if (leftRequired !== rightRequired) {
            return leftRequired - rightRequired;
        }
        const leftOrigin = left.origin === "core" ? 0 : 1;
        const rightOrigin = right.origin === "core" ? 0 : 1;
        if (leftOrigin !== rightOrigin) {
            return leftOrigin - rightOrigin;
        }
        return String(left.id ?? "").localeCompare(String(right.id ?? ""));
    });
}

/**
 * Synchronizes collapsed CSS classes, toggle buttons, headers, and resize handles for both side panels.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {{ leftAvailable: boolean, leftVisible: boolean, rightAvailable: boolean, rightVisible: boolean }} layout Computed panel availability and visibility state.
 */
export function syncPanelLayoutElements(elements, layout) {
    if (elements.appShell) {
        elements.appShell.classList.toggle("left-panel-collapsed", !layout.leftVisible);
        elements.appShell.classList.toggle("right-panel-collapsed", !layout.rightVisible);
    }
    syncPanelToggleButton(
        elements.leftPanelToggleButton,
        "left",
        layout.leftAvailable,
        layout.leftVisible
    );
    syncPanelToggleButton(
        elements.rightPanelToggleButton,
        "right",
        layout.rightAvailable,
        layout.rightVisible
    );
    if (elements.leftPanelHeader) {
        elements.leftPanelHeader.hidden = !layout.leftVisible;
    }
    if (elements.leftPanelResizeHandle) {
        elements.leftPanelResizeHandle.hidden = !layout.leftVisible;
    }
    if (elements.rightPanelHeader) {
        elements.rightPanelHeader.hidden = !layout.rightVisible;
    }
    if (elements.rightPanelResizeHandle) {
        elements.rightPanelResizeHandle.hidden = !layout.rightVisible;
    }
}

/**
 * Synchronizes a side-panel toggle button's enabled, aria-pressed, and tooltip states.
 * @param {HTMLButtonElement | null | undefined} button Panel toggle button element.
 * @param {"left" | "right"} side Target side panel.
 * @param {boolean} available True when the active viewport plugin contributes views or footers to `side`.
 * @param {boolean} visible True when the side panel is currently expanded and visible.
 */
export function syncPanelToggleButton(button, side, available, visible) {
    if (!button) {
        return;
    }
    const lowerSide = side === "left" ? "left" : "right";
    const capitalizedSide = side === "left" ? "Left" : "Right";
    button.disabled = !available;
    if (available) {
        if (typeof button.removeAttribute === "function") {
            button.removeAttribute("disabled");
            button.removeAttribute("aria-disabled");
        }
        button.setAttribute("aria-pressed", String(visible));
        const label = `Toggle ${lowerSide} panel`;
        button.title = label;
        button.setAttribute("aria-label", label);
    } else {
        button.setAttribute("disabled", "");
        button.setAttribute("aria-disabled", "true");
        button.setAttribute("aria-pressed", "false");
        const label = `${capitalizedSide} panel unavailable for this view`;
        button.title = label;
        button.setAttribute("aria-label", label);
    }
}

/**
 * Synchronizes focused CSS classes and `data-focused` attributes across left and right viewport and titlebar panes.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {ViewportPaneId} focusedPaneId Currently focused pane identifier (`"left"` or `"right"`).
 */
export function syncViewportFocusElements(elements, focusedPaneId) {
    const isRightFocused = focusedPaneId === "right";
    if (elements.viewportPaneLeft) {
        elements.viewportPaneLeft.classList.toggle("viewport-pane-focused", !isRightFocused);
        elements.viewportPaneLeft.setAttribute("data-focused", String(!isRightFocused));
    }
    if (elements.viewportPaneRight) {
        elements.viewportPaneRight.classList.toggle("viewport-pane-focused", isRightFocused);
        elements.viewportPaneRight.setAttribute("data-focused", String(isRightFocused));
    }
    if (elements.titlebarPaneLeft) {
        elements.titlebarPaneLeft.classList.toggle("titlebar-pane-focused", !isRightFocused);
        elements.titlebarPaneLeft.setAttribute("data-focused", String(!isRightFocused));
    }
    if (elements.titlebarPaneRight) {
        elements.titlebarPaneRight.classList.toggle("titlebar-pane-focused", isRightFocused);
        elements.titlebarPaneRight.setAttribute("data-focused", String(isRightFocused));
    }
}

/**
 * Synchronizes vertical split classes, right pane visibility, split divider visibility, and focus markers.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {boolean} split True when vertical viewport split is active.
 * @param {ViewportPaneId} focusedPaneId Currently focused pane identifier.
 */
export function syncViewportSplitElements(elements, split, focusedPaneId) {
    const isSplit = Boolean(split);
    if (elements.appShell) {
        elements.appShell.classList.toggle("viewport-split", isSplit);
    }
    if (elements.viewportPaneRight) {
        elements.viewportPaneRight.hidden = !isSplit;
    }
    if (elements.viewportSplitResizeHandle) {
        elements.viewportSplitResizeHandle.hidden = !isSplit;
    }
    if (elements.titlebarPaneRight) {
        elements.titlebarPaneRight.hidden = !isSplit;
    }
    if (!isSplit && elements.viewportSplitDropOverlay) {
        elements.viewportSplitDropOverlay.hidden = true;
    }
    syncViewportFocusElements(elements, isSplit ? normalizeViewportPaneId(focusedPaneId) : "left");
}

/**
 * Synchronizes custom window frame classes and maximize/restore chrome elements with `windowState`.
 * @param {Document} documentObject DOM document factory.
 * @param {Record<string, any>} elements Queried App Shell DOM elements.
 * @param {{ available?: boolean, frameMode?: string, maximized?: boolean }} windowState Current window state.
 */
export function syncWindowChromeElements(documentObject, elements, windowState) {
    const showCustomControls = Boolean(windowState.available) && windowState.frameMode === "custom";
    if (elements.windowControls) {
        elements.windowControls.hidden = !showCustomControls;
    }
    if (elements.appShell) {
        elements.appShell.classList.toggle("window-custom-frame", showCustomControls);
        elements.appShell.classList.toggle("window-maximized", Boolean(windowState.maximized));
    }
    if (elements.windowMaximizeButton) {
        const label = windowState.maximized ? "Restore window" : "Maximize window";
        elements.windowMaximizeButton.title = windowState.maximized ? "Restore" : "Maximize";
        elements.windowMaximizeButton.setAttribute("aria-label", label);
        const iconName = windowState.maximized ? "window-restore" : "window-maximize";
        elements.windowMaximizeButton.replaceChildren(
            createShellIcon(documentObject, iconName, "ui-icon-xs")
        );
    }
}

/**
 * Creates a single ribbon icon button element for one registered action entry.
 * @param {Document} documentObject DOM document factory.
 * @param {ShellRibbonActionEntry} entry Registered ribbon action descriptor.
 * @param {() => void} onAfterClick Callback invoked after an action click.
 * @returns {HTMLButtonElement}
 */
function buildRibbonActionButton(documentObject, entry, onAfterClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "icon-btn";
    button.setAttribute("data-ribbon-action-id", entry.id);
    button.setAttribute("data-plugin-id", entry.pluginId);
    if (entry.elementId) {
        button.id = entry.elementId;
    }
    button.title = entry.tooltip || entry.title;
    button.setAttribute("aria-label", entry.title);
    if (typeof entry.isActive === "function") {
        button.setAttribute("aria-pressed", String(Boolean(entry.isActive())));
    }
    button.appendChild(createShellIcon(documentObject, entry.icon || "plug"));
    button.addEventListener("click", () => {
        if (typeof entry.onClick === "function") {
            entry.onClick();
            onAfterClick();
        }
    });
    return button;
}
