// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell Host DOM queries, lifecycle state initialization, plugin activation sorting, and desktop
 * window chrome helpers for the 3-Region Tile App Shell.
 */

import { isPluginActive } from "../plugin-host/helpers.js";
import { attachModalFocusTrap } from "../shared/dom.js";
import {
    applyDocumentTranslations,
    normalizeLanguageCode,
    translateUi,
} from "../shared/i18n.js";
import {
    areRibbonOrderListsEqual,
    normalizeRibbonOrderList,
    pruneRibbonOrderForPlugins,
} from "../tiling/ribbon_drag.js";
import {
    DEFAULT_CONTEXT_MENU_MODE,
    DEFAULT_RADIAL_MARKING_MODE,
    DEFAULT_RADIAL_MENU_TRIGGER,
    normalizeContextMenuMode,
    normalizeRadialMenuTrigger,
} from "./context_menu_host.js";
import { logShellDiagnostic } from "./diagnostics.js";

const INTERACTIVE_TOPBAR_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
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
 * Returns the default browser-mode fallback window state object.
 * @returns {WindowState}
 */
export function createDefaultWindowState() {
    return {
        available: false,
        decorated: true,
        frameMode: "native",
        fullscreen: false,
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
    const initialTheme = documentObject.documentElement?.dataset?.theme === "light" ? "light" : "dark";
    return {
        activeEntity: null,
        activeStoreReason: null,
        activeVaultEpoch: 0,
        contextMenuMode: DEFAULT_CONTEXT_MENU_MODE,
        coreEventUnsubscribe: null,
        customContextMenus: null,
        disposed: false,
        eventListeners: new Map(),
        externalFileDropUnsubscribe: null,
        externalPluginSessionGeneration: 0,
        language: "en",
        lastCoreEventSeq: 0,
        lastFocusTrigger: null,
        lastHoverPointerSnapshot: null,
        linkHandlers: [],
        loadedPlugins: new Map(),
        loadingPlugins: new Set(),
        loggingEnabled: false,
        loggingLevel: "info",
        loggingPolicySynced: false,
        openingVaultPath: null,
        openingVaultToken: null,
        osMediaSessionCommandUnsubscribe: null,
        pendingFocusTraceMeta: null,
        pendingFocusTrigger: null,
        pendingHoverPointerSnapshot: null,
        platformCapabilities: null,
        pluginDescriptors: new Map(),
        pluginRuntimeErrors: new Map(),
        pluginSessionGeneration: 0,
        radialMarkingMode: DEFAULT_RADIAL_MARKING_MODE,
        radialMenuTrigger: DEFAULT_RADIAL_MENU_TRIGGER,
        reducedMotion: "system",
        restoreWorkspaceState: true,
        ribbonActions: [],
        ribbonBottomActions: [],
        ribbonOrder: [],
        systemFsJobProgressUnsubscribe: null,
        theme: initialTheme,
        themePreference: initialTheme,
        topBarItems: [],
        transport: null,
        vaultSnapshot: null,
        vaultTransitionGeneration: 0,
        vaultWatchEnabled: true,
        windowActiveEntities: new Map(),
        windowCloseRequestedUnsubscribe: null,
        windowHeaderMode: "pinned",
        windowHoverFocus: false,
        windowState: createDefaultWindowState(),
        windowStateChangedUnsubscribe: null,
    };
}

/**
 * Creates the Shell appearance, reduced-motion, i18n language, window-header-mode,
 * ribbon icon order, and tracked device settings persistence controller.
 * @param {{ documentObject: Document, emit: (eventName: string, payload?: unknown) => void, ensureColorSchemeObserver?: (() => MediaQueryList | null) | null, getSettingsController: () => ShellSettingsController | null, getVaultController?: (() => ShellVaultController | null) | null, globalObject?: StratomiconGlobalObject, notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void, reconcileShellView?: (() => void) | null, renderRibbon?: (() => void) | null, renderTopBar: (renderOptions?: { includeTopBarItems?: boolean }) => void, state: ShellHostState, workspaceStore: TileWorkspaceStore }} context Appearance controller dependencies.
 */
export function createShellAppearanceController(context) {
    const {
        documentObject,
        emit,
        ensureColorSchemeObserver = null,
        getSettingsController,
        getVaultController = null,
        globalObject = /** @type {StratomiconGlobalObject} */ (globalThis),
        notify,
        reconcileShellView = null,
        renderRibbon = null,
        renderTopBar,
        state,
        workspaceStore,
    } = context;

    /** @type {Set<Promise<unknown>>} */
    const pendingConfigWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingHeaderModeWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingContextMenuModeWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingLanguageWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingRadialMarkingModeWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingRadialMenuTriggerWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingReducedMotionWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingRibbonOrderWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingThemeWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingWindowHoverFocusWrites = new Set();
    /** @type {Map<string, number>} */
    const configWriteGenerations = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    const configWriteQueues = new Map();

    /**
     * @param {SettingsScope} scope
     * @param {string} key
     * @param {SettingsValue} value
     * @param {string} logEventName
     * @param {Record<string, unknown>} logFields
     * @param {Set<Promise<unknown>> | null} [keyBucket]
     */
    const persistConfig = (scope, key, value, logEventName, logFields, keyBucket = null) => {
        persistShellConfigOption(
            state,
            pendingConfigWrites,
            scope,
            key,
            value,
            logEventName,
            logFields,
            keyBucket,
            {
                writeGenerations: configWriteGenerations,
                writeQueues: configWriteQueues,
            }
        );
    };

    /**
     * @param {string} settingKey
     * @param {Set<Promise<unknown>>} keyBucket
     * @returns {{ pending: boolean, writeGeneration: number }}
     */
    const readSettingWriteState = (settingKey, keyBucket) => ({
        pending: keyBucket.size > 0,
        writeGeneration: configWriteGenerations.get(settingKey) ?? 0,
    });

    const captureConfigWriteState = () => ({
        contextMenuMode: readSettingWriteState(
            "global:app:context_menu_mode",
            pendingContextMenuModeWrites
        ),
        headerMode: readSettingWriteState("global:app:window_header_mode", pendingHeaderModeWrites),
        language: readSettingWriteState("global:global:language", pendingLanguageWrites),
        radialMarkingMode: readSettingWriteState(
            "global:app:radial_marking_mode",
            pendingRadialMarkingModeWrites
        ),
        radialMenuTrigger: readSettingWriteState(
            "global:app:radial_menu_trigger",
            pendingRadialMenuTriggerWrites
        ),
        reducedMotion: readSettingWriteState("global:app:reduced_motion", pendingReducedMotionWrites),
        ribbonOrder: readSettingWriteState("global:app:ribbon_order", pendingRibbonOrderWrites),
        theme: readSettingWriteState("global:global:theme", pendingThemeWrites),
        windowHoverFocus: readSettingWriteState(
            "global:app:window_hover_focus",
            pendingWindowHoverFocusWrites
        ),
    });

    const emitThemeChanged = () => {
        emit("theme:changed", {
            motion: state.reducedMotion,
            preference: state.themePreference,
            theme: state.theme,
        });
    };

    const resolveEffectiveTheme = (preference) => {
        if (preference === "light" || preference === "dark") {
            return preference;
        }
        const mediaQuery =
            ensureColorSchemeObserver?.() ??
            globalObject?.matchMedia?.("(prefers-color-scheme: light)") ??
            null;
        return mediaQuery?.matches === true ? "light" : "dark";
    };

    const setTheme = (nextTheme) => {
        const preference = nextTheme === "light" || nextTheme === "system" ? nextTheme : "dark";
        const resolvedTheme = resolveEffectiveTheme(preference);
        state.themePreference = preference;
        state.theme = resolvedTheme;
        if (documentObject.documentElement?.dataset) {
            documentObject.documentElement.dataset.theme = resolvedTheme;
        }
        getSettingsController()?.setTheme(preference);
        emitThemeChanged();
        renderTopBar({ includeTopBarItems: false });
    };

    const handleSystemColorSchemeChange = (isLight) => {
        if (state.disposed || state.themePreference !== "system") {
            return;
        }
        const resolvedTheme = isLight ? "light" : "dark";
        if (state.theme === resolvedTheme) {
            return;
        }
        state.theme = resolvedTheme;
        if (documentObject.documentElement?.dataset) {
            documentObject.documentElement.dataset.theme = resolvedTheme;
        }
        emitThemeChanged();
        renderTopBar({ includeTopBarItems: false });
    };

    const persistThemeOption = (nextTheme) => {
        const preference = nextTheme === "light" || nextTheme === "system" ? nextTheme : "dark";
        setTheme(preference);
        persistConfig(
            { kind: "global", name: "global" },
            "theme",
            preference,
            "shell.theme_config_write_failed",
            { theme: preference },
            pendingThemeWrites
        );
    };

    const toggleTheme = () => {
        persistThemeOption(state.theme === "light" ? "dark" : "light");
    };

    const setReducedMotion = (mode, motionOptions = {}) => {
        const normalized = mode === "reduce" || mode === "no-preference" ? mode : "system";
        state.reducedMotion = normalized;
        if (documentObject.documentElement?.dataset) {
            documentObject.documentElement.dataset.motion = normalized;
        }
        getSettingsController()?.setReducedMotion?.(normalized);
        if (motionOptions.persist !== false) {
            persistConfig(
                { kind: "global", name: "app" },
                "reduced_motion",
                normalized,
                "shell.reduced_motion_config_write_failed",
                { reducedMotion: normalized },
                pendingReducedMotionWrites
            );
        }
        emitThemeChanged();
    };

    const setLanguage = (languageCode, languageOptions = {}) => {
        const normalized = normalizeLanguageCode(languageCode);
        const shouldApplyDom =
            normalized !== state.language || documentObject.documentElement?.lang !== normalized;
        state.language = normalized;
        getVaultController?.()?.setLanguage?.(normalized);
        if (shouldApplyDom) {
            applyDocumentTranslations(documentObject, normalized);
        }
        if (languageOptions.persist === true) {
            persistConfig(
                { kind: "global", name: "global" },
                "language",
                normalized,
                "shell.language_config_write_failed",
                { language: normalized },
                pendingLanguageWrites
            );
        }
        return normalized;
    };

    const handleLanguageChange = (languageCode) => {
        const normalized = setLanguage(languageCode, { persist: true });
        notify(translateUi(normalized, "notify.languageSaved", { language: normalized }), "info");
    };

    const setWindowHeaderMode = (mode, headerOptions = {}) => {
        const normalized = mode === "auto" ? "auto" : "pinned";
        state.windowHeaderMode = normalized;
        workspaceStore.setHeaderVisibility(normalized);
        getSettingsController()?.setWindowHeaderMode?.(normalized);
        if (headerOptions.persist !== false) {
            persistConfig(
                { kind: "global", name: "app" },
                "window_header_mode",
                normalized,
                "shell.header_mode_config_write_failed",
                { mode: normalized },
                pendingHeaderModeWrites
            );
        }
    };

    const setContextMenuMode = (mode, modeOptions = {}) => {
        const normalized = normalizeContextMenuMode(mode);
        state.contextMenuMode = normalized;
        getSettingsController()?.setContextMenuMode?.(normalized);
        if (modeOptions.persist !== false) {
            persistConfig(
                { kind: "global", name: "app" },
                "context_menu_mode",
                normalized,
                "shell.context_menu_mode_config_write_failed",
                { mode: normalized },
                pendingContextMenuModeWrites
            );
        }
    };

    const setRadialMenuTrigger = (trigger, triggerOptions = {}) => {
        const normalized = normalizeRadialMenuTrigger(trigger);
        state.radialMenuTrigger = normalized;
        getSettingsController()?.setRadialMenuTrigger?.(normalized);
        if (triggerOptions.persist !== false) {
            persistConfig(
                { kind: "global", name: "app" },
                "radial_menu_trigger",
                normalized,
                "shell.radial_menu_trigger_config_write_failed",
                { trigger: normalized },
                pendingRadialMenuTriggerWrites
            );
        }
    };

    const setRadialMarkingMode = (enabled, markingOptions = {}) => {
        const normalized = Boolean(enabled);
        state.radialMarkingMode = normalized;
        getSettingsController()?.setRadialMarkingMode?.(normalized);
        if (markingOptions.persist !== false) {
            persistConfig(
                { kind: "global", name: "app" },
                "radial_marking_mode",
                normalized,
                "shell.radial_marking_mode_config_write_failed",
                { enabled: normalized },
                pendingRadialMarkingModeWrites
            );
        }
    };

    const setWindowHoverFocus = (enabled, hoverOptions = {}) => {
        const normalized = Boolean(enabled);
        state.windowHoverFocus = normalized;
        getSettingsController()?.setWindowHoverFocus?.(normalized);
        reconcileShellView?.();
        if (hoverOptions.persist !== false) {
            persistConfig(
                { kind: "global", name: "app" },
                "window_hover_focus",
                normalized,
                "shell.window_hover_focus_config_write_failed",
                { enabled: normalized },
                pendingWindowHoverFocusWrites
            );
        }
    };

    const setRibbonOrder = (nextOrder, orderOptions = {}) => {
        const normalized = normalizeRibbonOrderList(nextOrder);
        const changed = !areRibbonOrderListsEqual(state.ribbonOrder, normalized);
        if (changed) {
            state.ribbonOrder = normalized;
            renderRibbon?.();
        }
        if (orderOptions.persist === true) {
            persistConfig(
                { kind: "global", name: "app" },
                "ribbon_order",
                normalized,
                "shell.ribbon_order_config_write_failed",
                { count: normalized.length },
                pendingRibbonOrderWrites
            );
        }
        return normalized;
    };

    const pruneRibbonOrderForDisabledPlugins = (plugins) => {
        if (!Array.isArray(plugins) || state.ribbonOrder.length === 0) {
            return false;
        }
        /** @type {Set<string>} */
        const disabledIds = new Set();
        for (const plugin of plugins) {
            if (typeof plugin?.id === "string" && plugin.id.length > 0 && !isPluginActive(plugin)) {
                disabledIds.add(plugin.id);
            }
        }
        if (disabledIds.size === 0) {
            return false;
        }
        const pruned = pruneRibbonOrderForPlugins(state.ribbonOrder, disabledIds);
        if (areRibbonOrderListsEqual(state.ribbonOrder, pruned)) {
            return false;
        }
        state.ribbonOrder = pruned;
        renderRibbon?.();
        return true;
    };

    const toggleHeaderVisibility = () => {
        const nextMode = workspaceStore.getHeaderVisibility() === "pinned" ? "auto" : "pinned";
        setWindowHeaderMode(nextMode, { persist: true });
    };

    return {
        captureConfigWriteState,
        flushPendingShellConfigWrites: async () => {
            if (pendingConfigWrites.size === 0) {
                return;
            }
            await Promise.allSettled([...pendingConfigWrites]);
        },
        handleLanguageChange,
        handleSystemColorSchemeChange,
        hasPendingContextMenuModeWrite: () => pendingContextMenuModeWrites.size > 0,
        hasPendingHeaderModeWrite: () => pendingHeaderModeWrites.size > 0,
        hasPendingLanguageWrite: () => pendingLanguageWrites.size > 0,
        hasPendingRadialMarkingModeWrite: () => pendingRadialMarkingModeWrites.size > 0,
        hasPendingRadialMenuTriggerWrite: () => pendingRadialMenuTriggerWrites.size > 0,
        hasPendingReducedMotionWrite: () => pendingReducedMotionWrites.size > 0,
        hasPendingRibbonOrderWrite: () => pendingRibbonOrderWrites.size > 0,
        hasPendingThemeWrite: () => pendingThemeWrites.size > 0,
        hasPendingWindowHoverFocusWrite: () => pendingWindowHoverFocusWrites.size > 0,
        persistThemeOption,
        pruneRibbonOrderForDisabledPlugins,
        setContextMenuMode,
        setLanguage,
        setRadialMarkingMode,
        setRadialMenuTrigger,
        setReducedMotion,
        setRibbonOrder,
        setTheme,
        setWindowHeaderMode,
        setWindowHoverFocus,
        toggleHeaderVisibility,
        toggleTheme,
    };
}

/**
 * Creates the isolated synchronous and asynchronous Shell event bus backed by `state.eventListeners`.
 * @param {ShellHostState} state Shared shell host state.
 * @param {(eventName: string, error: unknown) => void} onListenerError Fault-isolation logger.
 * @returns {{ emit: (eventName: string, payload?: unknown) => void, emitAsync: (eventName: string, payload?: unknown) => Promise<void>, on: (eventName: string, handler: (payload?: any) => void) => () => void }}
 */
export function createShellEventBus(state, onListenerError) {
    const emit = (eventName, payload) => {
        const listeners = state.eventListeners.get(eventName);
        if (!listeners || listeners.size === 0) {
            return;
        }
        for (const handler of [...listeners]) {
            try {
                handler(payload);
            } catch (error) {
                onListenerError(eventName, error);
            }
        }
    };

    const emitAsync = async (eventName, payload) => {
        const listeners = state.eventListeners.get(eventName);
        if (!listeners || listeners.size === 0) {
            return;
        }
        const pending = [];
        for (const handler of [...listeners]) {
            pending.push(Promise.resolve().then(() => handler(payload)));
        }
        const outcomes = await Promise.allSettled(pending);
        for (const outcome of outcomes) {
            if (outcome.status === "rejected") {
                onListenerError(eventName, outcome.reason);
            }
        }
    };

    const on = (eventName, handler) => {
        if (typeof eventName !== "string" || eventName.length === 0 || typeof handler !== "function") {
            return () => {};
        }
        const existingBucket = state.eventListeners.get(eventName);
        const bucket = existingBucket ?? new Set();
        if (existingBucket === undefined) {
            state.eventListeners.set(eventName, bucket);
        }
        bucket.add(handler);
        return () => {
            bucket.delete(handler);
            if (bucket.size === 0 && state.eventListeners.get(eventName) === bucket) {
                state.eventListeners.delete(eventName);
            }
        };
    };

    return { emit, emitAsync, on };
}

/**
 * Manages the persistent `#startup-error-screen` recovery overlay, retry button locking,
 * focus trapping, and clipboard error-detail copying when backend startup fails.
 * @param {{ addListener: (target: any, eventName: string, handler: (...args: any[]) => any, useCapture?: boolean) => void, copyText: (text: string) => Promise<boolean>, documentObject?: Document | null, elements: Record<string, any>, notify: (message: string, tone?: string) => void, state: ShellHostState, syncAppShellInert: () => void }} deps Startup recovery dependencies.
 * @returns {{ hide: () => void, show: (error: unknown, onRetry?: (() => Promise<void> | void) | null) => void }}
 */
export function createStartupErrorController(deps) {
    const {
        addListener,
        copyText,
        documentObject = null,
        elements,
        notify,
        state,
        syncAppShellInert,
    } = deps;
    let lastErrorText = "";
    /** @type {(() => Promise<void> | void) | null} */
    let retryHandler = null;
    let retrying = false;

    const resolvedDocument = documentObject ?? elements.startupErrorScreen?.ownerDocument ?? null;
    const startupErrorDialog =
        elements.startupErrorScreen?.querySelector?.(".startup-error-dialog") ??
        elements.startupErrorScreen ??
        null;
    const startupErrorTrap = attachModalFocusTrap(resolvedDocument, startupErrorDialog, {
        isActive: () =>
            !state.disposed &&
            Boolean(elements.startupErrorScreen && !elements.startupErrorScreen.hidden),
    });

    const hide = () => {
        retryHandler = null;
        lastErrorText = "";
        if (elements.startupErrorScreen) {
            elements.startupErrorScreen.hidden = true;
        }
        if (elements.startupErrorRetryButton) {
            elements.startupErrorRetryButton.disabled = false;
        }
        syncAppShellInert();
        startupErrorTrap.deactivate(!state.disposed);
    };

    /**
     * @param {unknown} error
     * @param {(() => Promise<void> | void) | null} [onRetry]
     */
    const show = (error, onRetry = null) => {
        if (state.disposed) {
            return;
        }
        const formatted = formatShellError(error);
        lastErrorText = formatted;
        retryHandler = typeof onRetry === "function" ? onRetry : null;
        if (elements.startupErrorMessage) {
            elements.startupErrorMessage.textContent = formatted;
        }
        if (elements.startupErrorRetryButton) {
            elements.startupErrorRetryButton.disabled = retrying || retryHandler === null;
        }
        if (elements.startupErrorScreen) {
            elements.startupErrorScreen.hidden = false;
        }
        syncAppShellInert();
        const initialFocusTarget =
            elements.startupErrorRetryButton && !elements.startupErrorRetryButton.disabled
                ? elements.startupErrorRetryButton
                : (elements.startupErrorCopyButton ?? null);
        startupErrorTrap.activate(initialFocusTarget);
        notify(formatted, "error");
    };

    addListener(elements.startupErrorRetryButton, "click", async () => {
        if (state.disposed || retrying || typeof retryHandler !== "function") {
            return;
        }
        const currentRetry = retryHandler;
        retrying = true;
        if (elements.startupErrorRetryButton) {
            elements.startupErrorRetryButton.disabled = true;
        }
        try {
            await currentRetry();
            retrying = false;
            if (!state.disposed) {
                hide();
            }
        } catch (retryError) {
            retrying = false;
            if (!state.disposed) {
                show(retryError, currentRetry);
            }
        } finally {
            retrying = false;
            if (
                !state.disposed &&
                !elements.startupErrorScreen?.hidden &&
                elements.startupErrorRetryButton
            ) {
                elements.startupErrorRetryButton.disabled = retryHandler === null;
            }
        }
    });

    addListener(elements.startupErrorCopyButton, "click", async () => {
        if (state.disposed) {
            return;
        }
        const details = lastErrorText || elements.startupErrorMessage?.textContent || "Operation failed.";
        const copied = await copyText(details);
        if (!state.disposed) {
            notify(
                copied ? "Copied error details to clipboard." : "Could not copy error details.",
                copied ? "success" : "warn"
            );
        }
    });

    return { hide, show };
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
 * Computes the canonical `<vault>/.stratomicon/plugins` path from a normalized vault root string,
 * preserving Windows backslash separators when `vaultPath` uses backslashes.
 * @param {string | null | undefined} vaultPath Normalized local vault directory path.
 * @returns {string | null}
 */
export function deriveExternalPluginsPath(vaultPath) {
    if (typeof vaultPath !== "string") {
        return null;
    }
    const rawTrimmed = vaultPath.trim();
    const trimmed = rawTrimmed.replace(TRAILING_PATH_SEPARATORS_PATTERN, "");
    if (trimmed.length === 0) {
        return null;
    }
    const usesBackslash =
        (trimmed.includes("\\") && !trimmed.includes("/")) ||
        (!trimmed.includes("/") && rawTrimmed.includes("\\"));
    const separator = usesBackslash ? "\\" : "/";
    return `${trimmed}${separator}.stratomicon${separator}plugins`;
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
        actionsOverviewContainer: documentObject.getElementById("actions-overview-container"),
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
        settingsCorePluginsNavList: documentObject.getElementById("settings-core-plugins-nav-list"),
        settingsCorePluginsNavSection: documentObject.getElementById(
            "settings-core-plugins-nav-section"
        ),
        settingsModal: documentObject.getElementById("settings-modal"),
        settingsPaneActions: documentObject.getElementById("settings-pane-actions"),
        settingsPaneAppearance: documentObject.getElementById("settings-pane-appearance"),
        settingsPaneContextMenu: documentObject.getElementById("settings-pane-context-menu"),
        settingsPaneFileHandling: documentObject.getElementById("settings-pane-file-handling"),
        settingsPanePlugins: documentObject.getElementById("settings-pane-plugins"),
        settingsPaneServer: documentObject.getElementById("settings-pane-server"),
        settingsPaneVaultStorage: documentObject.getElementById("settings-pane-vault-storage"),
        settingsPluginNavList: documentObject.getElementById("settings-plugin-nav-list"),
        settingsPluginNavSection: documentObject.getElementById("settings-plugin-nav-section"),
        settingsPluginPanes: documentObject.getElementById("settings-plugin-panes"),
        settingsRadialMenuEditorRoot: documentObject.getElementById(
            "settings-radial-menu-editor-root"
        ),
        settingsRebuildIndexButton: documentObject.getElementById("settings-rebuild-index-button"),
        settingsReducedMotionSelect: documentObject.getElementById("settings-reduced-motion-select"),
        settingsResetWorkspaceStateButton: documentObject.getElementById(
            "settings-reset-workspace-state-button"
        ),
        settingsRestoreWorkspaceStateCheckbox: documentObject.getElementById(
            "settings-restore-workspace-state-checkbox"
        ),
        settingsTabActions: documentObject.getElementById("settings-tab-actions"),
        settingsTabAppearance: documentObject.getElementById("settings-tab-appearance"),
        settingsTabContextMenu: documentObject.getElementById("settings-tab-context-menu"),
        settingsTabFileHandling: documentObject.getElementById("settings-tab-file-handling"),
        settingsTabPlugins: documentObject.getElementById("settings-tab-plugins"),
        settingsTabServer: documentObject.getElementById("settings-tab-server"),
        settingsTabVaultStorage: documentObject.getElementById("settings-tab-vault-storage"),
        settingsThemeSelect: documentObject.getElementById("settings-theme-select"),
        settingsContextMenuModeSelect: documentObject.getElementById(
            "settings-context-menu-mode-select"
        ),
        settingsRadialMarkingModeCheckbox: documentObject.getElementById(
            "settings-radial-marking-mode-checkbox"
        ),
        settingsRadialMarkingModeRow: documentObject.getElementById(
            "settings-radial-marking-mode-row"
        ),
        settingsRadialMenuTriggerRow: documentObject.getElementById(
            "settings-radial-menu-trigger-row"
        ),
        settingsRadialMenuTriggerSelect: documentObject.getElementById(
            "settings-radial-menu-trigger-select"
        ),
        settingsWindowFrameRow: documentObject.getElementById("settings-window-frame-row"),
        settingsWindowFrameSelect: documentObject.getElementById("settings-window-frame-select"),
        settingsWindowHeaderModeSelect: documentObject.getElementById(
            "settings-window-header-mode-select"
        ),
        settingsWindowHoverFocusCheckbox: documentObject.getElementById(
            "settings-window-hover-focus-checkbox"
        ),
        stage: documentObject.getElementById("tile-stage"),
        startupErrorCopyButton: documentObject.getElementById("startup-error-copy-btn"),
        startupErrorMessage: documentObject.getElementById("startup-error-message"),
        startupErrorRetryButton: documentObject.getElementById("startup-error-retry-btn"),
        startupErrorScreen: documentObject.getElementById("startup-error-screen"),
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
        vaultStorageSettingsContainer: documentObject.getElementById(
            "vault-storage-settings-container"
        ),
        vaultSwitcherPopover: documentObject.getElementById("vault-switcher-popover"),
        windowCloseButton: documentObject.getElementById("window-close-button"),
        windowControls: documentObject.getElementById("window-controls"),
        windowMaximizeButton: documentObject.getElementById("window-maximize-button"),
        windowMinimizeButton: documentObject.getElementById("window-minimize-button"),
    };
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
 * Sorts discovered plugins topologically by declared `requires` dependencies so dependencies always
 * load before dependents, tie-breaking deterministically by `required`, `origin`, and `id`.
 * @param {Array<PluginDescriptor>} plugins Plugin descriptor list.
 * @returns {Array<PluginDescriptor>}
 */
export function sortPluginsForLoad(plugins) {
    const baseSorted = [...(plugins ?? [])].sort((left, right) => {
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
    if (baseSorted.length <= 1) {
        return baseSorted;
    }

    /** @type {Map<string, number>} */
    const rankById = new Map();
    /** @type {Map<string, PluginDescriptor>} */
    const byId = new Map();
    for (let index = 0; index < baseSorted.length; index += 1) {
        const id = String(baseSorted[index]?.id ?? "");
        if (id.length > 0 && !byId.has(id)) {
            rankById.set(id, index);
            byId.set(id, baseSorted[index]);
        }
    }

    /** @type {Map<string, number>} */
    const inDegree = new Map();
    /** @type {Map<string, Array<string>>} */
    const dependentsByDep = new Map();
    for (const [id, plugin] of byId.entries()) {
        let count = 0;
        const seenDeps = new Set();
        for (const rawDep of plugin.requires ?? []) {
            if (typeof rawDep !== "string" || rawDep === id || !byId.has(rawDep) || seenDeps.has(rawDep)) {
                continue;
            }
            seenDeps.add(rawDep);
            count += 1;
            const list = dependentsByDep.get(rawDep);
            if (list) {
                list.push(id);
            } else {
                dependentsByDep.set(rawDep, [id]);
            }
        }
        inDegree.set(id, count);
    }

    /** @type {Array<string>} */
    const ready = [];
    for (const [id, degree] of inDegree.entries()) {
        if (degree === 0) {
            ready.push(id);
        }
    }

    /** @type {Array<PluginDescriptor>} */
    const ordered = [];
    /** @type {Set<string>} */
    const emitted = new Set();
    while (ready.length > 0) {
        ready.sort((left, right) => (rankById.get(left) ?? 0) - (rankById.get(right) ?? 0));
        const nextId = ready.shift();
        if (nextId === undefined) {
            break;
        }
        const entry = byId.get(nextId);
        if (entry) {
            ordered.push(entry);
            emitted.add(nextId);
        }
        for (const dependentId of dependentsByDep.get(nextId) ?? []) {
            const remaining = (inDegree.get(dependentId) ?? 1) - 1;
            inDegree.set(dependentId, remaining);
            if (remaining === 0) {
                ready.push(dependentId);
            }
        }
    }

    if (ordered.length < baseSorted.length) {
        for (const plugin of baseSorted) {
            const id = String(plugin?.id ?? "");
            if (id.length === 0 || !emitted.has(id)) {
                ordered.push(plugin);
            }
        }
    }
    return ordered;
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
        rootElement.dataset.windowFullscreen = windowState?.fullscreen ? "true" : "false";
        rootElement.dataset.windowMaximized = windowState?.maximized ? "true" : "false";
    }
}

/**
 * Persists one device-tier setting via the active transport, serializing writes per setting key,
 * advancing monotonic per-setting write generations, tracking pending promises, and recording
 * failures to the diagnostic log stream without rejecting callers.
 * @param {ShellHostState} state Shared shell host state.
 * @param {Set<Promise<unknown>>} pendingConfigWrites Aggregate set of in-flight setting writes.
 * @param {SettingsScope} scope Settings scope (`global` or `plugin`).
 * @param {string} key Option key name.
 * @param {SettingsValue} value Option value.
 * @param {string} logEventName Diagnostic log event name on write failure.
 * @param {Record<string, unknown>} logFields Structured log fields merged with the error message.
 * @param {Set<Promise<unknown>> | null} [keyBucket] Optional per-setting in-flight write bucket.
 * @param {{ writeGenerations?: Map<string, number>, writeQueues?: Map<string, Promise<unknown>> } | null} [coordination] Optional per-setting serialization and generation tracker.
 */
function persistShellConfigOption(
    state,
    pendingConfigWrites,
    scope,
    key,
    value,
    logEventName,
    logFields,
    keyBucket = null,
    coordination = null
) {
    const settingKey = `${scope?.kind ?? "global"}:${scope?.name ?? ""}:${key}`;
    const writeGenerations = coordination?.writeGenerations ?? null;
    if (writeGenerations instanceof Map) {
        writeGenerations.set(settingKey, (writeGenerations.get(settingKey) ?? 0) + 1);
    }
    if (typeof state.transport?.settingsSet !== "function") {
        return;
    }
    const activeTransport = state.transport;
    const writeQueues = coordination?.writeQueues ?? null;
    const priorWrite = writeQueues instanceof Map ? (writeQueues.get(settingKey) ?? null) : null;
    const invokeWrite = () => {
        if (
            state.disposed ||
            state.transport !== activeTransport ||
            typeof activeTransport.settingsSet !== "function"
        ) {
            return Promise.resolve();
        }
        return activeTransport
            .settingsSet({ bucket: "device", key, scope, value })
            .catch((error) => {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    logEventName,
                    { ...logFields, error: formatShellError(error) },
                    null
                );
            });
    };
    const chainedWrite =
        priorWrite === null ? invokeWrite() : priorWrite.then(invokeWrite, invokeWrite);
    /** @type {Promise<unknown>} */
    const writePromise = chainedWrite.finally(() => {
        pendingConfigWrites.delete(writePromise);
        keyBucket?.delete(writePromise);
        if (writeQueues instanceof Map && writeQueues.get(settingKey) === writePromise) {
            writeQueues.delete(settingKey);
        }
    });
    if (writeQueues instanceof Map) {
        writeQueues.set(settingKey, writePromise);
    }
    pendingConfigWrites.add(writePromise);
    keyBucket?.add(writePromise);
}
