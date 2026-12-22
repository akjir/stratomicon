// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stateless DOM query, plugin metadata, lifecycle state initialization, sorting, and target-check
 * utilities for the App Shell.
 */

const INTERACTIVE_DRAG_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
const PACKAGE_VERSION_HEX_PATTERN = /^[0-9a-f]{12,64}$/;
const TRAILING_PATH_SEPARATORS_PATTERN = /[/\\]+$/;

/**
 * @typedef {ShellHostState & {
 *   disposed: boolean,
 *   externalPluginSessionGeneration: number,
 *   openingVaultToken: symbol | null,
 *   pluginSessionGeneration: number,
 *   vaultTransitionGeneration: number,
 * }} ShellHostRuntimeState
 */

/**
 * Increments and returns the monotonic vault transition generation token on `state`.
 * @param {ShellHostState & { vaultTransitionGeneration?: number }} state Shared shell host state.
 * @returns {number}
 */
export function advanceVaultTransitionGeneration(state) {
    const next = Number.isFinite(state.vaultTransitionGeneration)
        ? state.vaultTransitionGeneration + 1
        : 1;
    state.vaultTransitionGeneration = next;
    return next;
}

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
 * @returns {ShellHostRuntimeState}
 */
export function createInitialShellState(documentObject) {
    return {
        activeLeftViewsByPlugin: new Map(),
        activeRightViewsByPlugin: new Map(),
        activeVaultEpoch: 0,
        activeViewportId: null,
        coreEventUnsubscribe: null,
        disposed: false,
        eventListeners: new Map(),
        externalFileDropUnsubscribe: null,
        externalPluginSessionGeneration: 0,
        focusedViewportPane: "left",
        lastCoreEventSeq: 0,
        leftFooterItems: [],
        leftPanelOpen: true,
        leftViews: [],
        loadedPlugins: new Map(),
        loadingPlugins: new Set(),
        openingVaultPath: null,
        openingVaultToken: null,
        platformCapabilities: null,
        pluginDescriptors: new Map(),
        pluginSessionGeneration: 0,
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
        vaultTransitionGeneration: 0,
        viewportPaneCleanups: { left: null, right: null },
        viewportSplit: false,
        viewports: [],
        windowCloseRequestedUnsubscribe: null,
        windowState: createDefaultWindowState(),
        windowStateChangedUnsubscribe: null,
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
 * Returns true when the shell host is disposed or `transitionGeneration` has been superseded.
 * @param {ShellHostState & { disposed?: boolean, vaultTransitionGeneration?: number }} state Shared shell host state.
 * @param {number} transitionGeneration Captured monotonic vault transition generation.
 * @returns {boolean}
 */
export function isStaleVaultTransition(state, transitionGeneration) {
    return Boolean(state.disposed) || state.vaultTransitionGeneration !== transitionGeneration;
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
 * Returns true strictly for supported side panel identifiers (`"left"` or `"right"`).
 * @param {unknown} side Candidate side panel identifier.
 * @returns {side is "left" | "right"}
 */
export function isValidSidePanel(side) {
    return side === "left" || side === "right";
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
