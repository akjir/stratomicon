// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stateless DOM query, plugin metadata, lifecycle state initialization, sorting, and desktop
 * window chrome helpers for the 3-Region Tile App Shell.
 */

import { normalizeLogFields, normalizePluginLogBatchEntries } from "./transport_errors.js";

const INTERACTIVE_TOPBAR_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
const PACKAGE_VERSION_HEX_PATTERN = /^[0-9a-f]{12,64}$/;
const TRAILING_PATH_SEPARATORS_PATTERN = /[/\\]+$/;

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
 * Returns true when `plugin` is a verified Core plugin declaring a `placement bottom` slot.
 * @param {PluginDescriptor | null | undefined} plugin Plugin descriptor DTO.
 * @returns {boolean}
 */
export function canUseCoreBottomPlacement(plugin) {
    if (!plugin || plugin.origin !== "core" || !Array.isArray(plugin.uiSlots)) {
        return false;
    }
    return plugin.uiSlots.some(
        (slot) =>
            (slot?.region === "window" || slot?.region === "ribbon_action") &&
            slot?.placement === "bottom"
    );
}

/**
 * Collects tab-focusable descendant controls within `container`, skipping disabled, hidden,
 * `tabindex="-1"`, and inert elements.
 * @param {HTMLElement | null | undefined} container Root container to scan.
 * @returns {Array<HTMLElement>}
 */
export function collectFocusableElements(container) {
    const candidates = container?.querySelectorAll?.(
        "button, [href], input, select, textarea, [tabindex]"
    );
    if (!candidates) {
        return [];
    }
    /** @type {Array<HTMLElement>} */
    const focusable = [];
    for (const candidate of candidates) {
        const element = /** @type {HTMLElement & { disabled?: boolean }} */ (candidate);
        if (
            element.disabled ||
            element.getAttribute?.("tabindex") === "-1" ||
            hasHiddenOrInertAncestor(element, container)
        ) {
            continue;
        }
        focusable.push(element);
    }
    return focusable;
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
        activeVaultEpoch: 0,
        coreEventUnsubscribe: null,
        disposed: false,
        eventListeners: new Map(),
        externalFileDropUnsubscribe: null,
        externalPluginSessionGeneration: 0,
        lastCoreEventSeq: 0,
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
        theme: documentObject.documentElement?.dataset?.theme ?? "dark",
        topBarItems: [],
        transport: null,
        vaultSnapshot: null,
        vaultTransitionGeneration: 0,
        windowCloseRequestedUnsubscribe: null,
        windowHeaderMode: "pinned",
        windowState: createDefaultWindowState(),
        windowStateChangedUnsubscribe: null,
    };
}

/**
 * Builds the plugin-attributed diagnostic logging helper attached to every UI plugin context.
 * Normalizes structured field maps (coercing scalars and stripping prototype keys), supports
 * batched emissions and scoped child loggers (`withContext`), and never rejects caller promises
 * when logging is disabled, rate-limited, or the transport is disposed.
 * @param {StratomiconTransport | Readonly<ScopedPluginTransport> | null} transport Active backend or plugin-scoped transport adapter.
 * @param {string} pluginId Verified plugin identifier.
 * @param {Record<string, string> | null} [baseFields] Optional default fields attached to every emitted entry.
 * @returns {Readonly<PluginLogApi>}
 */
export function createPluginLogApi(transport, pluginId, baseFields = null) {
    const defaultFields = baseFields !== null ? normalizeLogFields(baseFields) : null;
    const hasBaseFields = defaultFields !== null && Object.keys(defaultFields).length > 0;

    const mergeFields = (fields) => {
        if (!hasBaseFields) {
            return normalizeLogFields(fields);
        }
        const callFields =
            typeof fields === "object" && fields !== null && !Array.isArray(fields) ? fields : {};
        return normalizeLogFields({ ...defaultFields, ...callFields });
    };

    const emitPluginLog = (level, event, fields = {}, message = null) => {
        if (typeof transport?.pluginLogEvent !== "function") {
            return Promise.resolve({ recorded: false });
        }
        try {
            return Promise.resolve(
                transport.pluginLogEvent(
                    pluginId,
                    String(level ?? "info"),
                    String(event ?? "plugin.event"),
                    mergeFields(fields),
                    typeof message === "string" ? message : null
                )
            ).catch(() => ({ recorded: false }));
        } catch {
            return Promise.resolve({ recorded: false });
        }
    };

    const emitPluginBatch = (entries) => {
        const normalizedEntries = normalizePluginLogBatchEntries(
            entries,
            hasBaseFields ? defaultFields : null
        );
        if (normalizedEntries.length === 0) {
            return Promise.resolve({ droppedCount: 0, recordedCount: 0 });
        }
        if (typeof transport?.pluginLogBatch === "function") {
            try {
                return Promise.resolve(transport.pluginLogBatch(pluginId, normalizedEntries)).catch(
                    () => ({ droppedCount: normalizedEntries.length, recordedCount: 0 })
                );
            } catch {
                return Promise.resolve({ droppedCount: normalizedEntries.length, recordedCount: 0 });
            }
        }
        if (typeof transport?.pluginLogEvent !== "function") {
            return Promise.resolve({ droppedCount: normalizedEntries.length, recordedCount: 0 });
        }
        return Promise.all(
            normalizedEntries.map((entry) =>
                emitPluginLog(entry.level, entry.event, entry.fields, entry.message)
            )
        ).then((outcomes) => {
            let recordedCount = 0;
            for (const outcome of outcomes) {
                if (outcome?.recorded) {
                    recordedCount += 1;
                }
            }
            return {
                droppedCount: normalizedEntries.length - recordedCount,
                recordedCount,
            };
        });
    };

    return Object.freeze({
        batch: emitPluginBatch,
        debug: (event, fields = {}, message = null) => emitPluginLog("debug", event, fields, message),
        error: (event, fields = {}, message = null) => emitPluginLog("error", event, fields, message),
        event: emitPluginLog,
        info: (event, fields = {}, message = null) => emitPluginLog("info", event, fields, message),
        warn: (event, fields = {}, message = null) => emitPluginLog("warn", event, fields, message),
        withContext: (extraFields) =>
            createPluginLogApi(transport, pluginId, mergeFields(extraFields)),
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
 * Returns true when `element` or any ancestor up to `stopAt` is hidden, inert, or aria-hidden.
 * @param {Node | null | undefined} element Candidate DOM element.
 * @param {Node | null} [stopAt] Optional inclusive ancestor boundary.
 * @returns {boolean}
 */
export function hasHiddenOrInertAncestor(element, stopAt = null) {
    let current = /** @type {any} */ (element ?? null);
    while (current !== null && current !== undefined) {
        if (
            current.hidden ||
            current.inert ||
            current.getAttribute?.("aria-hidden") === "true" ||
            current.classList?.contains?.("is-hidden-tile")
        ) {
            return true;
        }
        if (stopAt !== null && current === stopAt) {
            break;
        }
        current = current.parentNode ?? null;
    }
    return false;
}

/**
 * Returns true when `target` is inside an interactive control inside the Top Bar.
 * @param {EventTarget | Node | null | undefined} target Event target node.
 * @returns {boolean}
 */
export function isInteractiveTopBarTarget(target) {
    let current = /** @type {Node | null} */ (target ?? null);
    while (current !== null && current !== undefined) {
        if (current.nodeType === 1) {
            const element = /** @type {Element} */ (current);
            if (
                INTERACTIVE_TOPBAR_TAGS.has(element.tagName) ||
                element.getAttribute?.("role") === "button" ||
                element.getAttribute?.("role") === "tab"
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
        pluginsListContainer: documentObject.getElementById("plugins-list-container"),
        ribbon: documentObject.getElementById("tile-ribbon"),
        ribbonSettingsButton: documentObject.getElementById("ribbon-settings-button"),
        ribbonVaultButton: documentObject.getElementById("ribbon-vault-button"),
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
        settingsWindowHeaderModeSelect: documentObject.getElementById(
            "settings-window-header-mode-select"
        ),
        stage: documentObject.getElementById("tile-stage"),
        toastHost: documentObject.getElementById("tile-toast-host"),
        topBar: documentObject.getElementById("tile-topbar"),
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
        windowCloseButton: documentObject.getElementById("window-close-button"),
        windowControls: documentObject.getElementById("window-controls"),
        windowMaximizeButton: documentObject.getElementById("window-maximize-button"),
        windowMinimizeButton: documentObject.getElementById("window-minimize-button"),
    };
}

/**
 * Reconciles `parent`'s direct element children against `desiredChildren` in place without
 * detaching surviving nodes that remain in order.
 * @param {HTMLElement} parent Container element.
 * @param {Array<HTMLElement>} desiredChildren Ordered list of target child elements.
 */
export function reconcileElementChildren(parent, desiredChildren) {
    const currentChildren = parent.children;
    if (currentChildren.length === desiredChildren.length) {
        let allMatch = true;
        for (let index = 0; index < desiredChildren.length; index += 1) {
            if (currentChildren[index] !== desiredChildren[index]) {
                allMatch = false;
                break;
            }
        }
        if (allMatch) {
            return;
        }
    }

    /** @type {Set<ChildNode>} */
    const desiredSet = new Set(desiredChildren);
    for (const existing of [...parent.childNodes]) {
        if (!desiredSet.has(existing)) {
            parent.removeChild(existing);
        }
    }

    if (typeof parent.insertBefore === "function") {
        for (let index = 0; index < desiredChildren.length; index += 1) {
            const desiredNode = desiredChildren[index];
            const currentAtIndex = parent.children[index] ?? null;
            if (currentAtIndex === desiredNode) {
                continue;
            }
            parent.insertBefore(desiredNode, currentAtIndex);
        }
        return;
    }

    // Fallback for minimal mock DOM implementations without insertBefore.
    const remaining = parent.children;
    let prefixMatches = true;
    for (let index = 0; index < remaining.length; index += 1) {
        if (remaining[index] !== desiredChildren[index]) {
            prefixMatches = false;
            break;
        }
    }
    if (prefixMatches) {
        for (let index = remaining.length; index < desiredChildren.length; index += 1) {
            parent.appendChild(desiredChildren[index]);
        }
        return;
    }
    for (const desiredNode of desiredChildren) {
        parent.appendChild(desiredNode);
    }
}

/**
 * Removes orphan `<link data-plugin-style="...">` elements belonging to unloaded or inactive plugins.
 * @param {Document} documentObject DOM document root.
 * @param {Set<string>} activePluginIds Currently active plugin identifiers.
 */
export function removeOrphanPluginStylesheets(documentObject, activePluginIds) {
    const links = documentObject.head?.querySelectorAll?.("link[data-plugin-style]");
    if (!links) {
        return;
    }
    for (const link of [...links]) {
        const ownerId = link.getAttribute("data-plugin-style") ?? "";
        if (!activePluginIds.has(ownerId) && link.parentNode) {
            link.parentNode.removeChild(link);
        }
    }
}

/**
 * Restores DOM focus to `element` only when it remains connected, enabled, visible, and non-inert.
 * @param {HTMLElement | null | undefined} element Previously focused element.
 * @returns {boolean}
 */
export function restoreFocusSafely(element) {
    if (
        !element ||
        typeof element.focus !== "function" ||
        element.isConnected === false ||
        /** @type {{ disabled?: boolean }} */ (element).disabled ||
        hasHiddenOrInertAncestor(element)
    ) {
        return false;
    }
    element.focus();
    return true;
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
 * Synchronizes document root frame/platform attributes with the current desktop `WindowState`.
 * @param {Document} documentObject DOM document root.
 * @param {WindowState} windowState Current desktop window state.
 */
export function syncWindowChromeAttributes(documentObject, windowState) {
    const showCustomControls = Boolean(
        windowState?.available && windowState?.frameMode === "custom"
    );
    const rootElement = documentObject.documentElement;
    if (rootElement?.dataset) {
        rootElement.dataset.windowFrame = showCustomControls ? "custom" : "native";
        rootElement.dataset.platform = windowState?.platform ?? "browser";
        rootElement.dataset.windowMaximized = windowState?.maximized ? "true" : "false";
    }
}
