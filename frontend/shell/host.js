// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stratomicon 3-Region Tile App Shell and Plugin GUI Framework Host.
 *
 * Regions:
 * A. Ribbon       - Compact 44px left icon launcher rail (bottom navigation bar below 640px) with
 *                   a pinned non-draggable Fast Switcher trigger at top-left.
 * B. Top Bar      - Fixed-expandable Hyprland workspace strip (1..5 -> 9), passive active-window
 *                   icon/title display, frameless OS drag surface, plugin status pills, icon-only
 *                   layout controls (tiled/maximum, balance splits, window headers), shortcuts/theme,
 *                   and pinned desktop OS window controls.
 * C. Tiling Stage - Flat zero-reparent BSP stage projecting per-window mini-shells
 *                   ("Window as a Shell") with opt-in Left/Right/Bottom drawers.
 */

import { createPluginBridgeDiagnosticsCollector } from "../plugin-host/bridge_diagnostics.js";
import { extractContextMenusConfigFromEntries } from "../shared/radial_menu_config.js";
import { findSplitNode } from "../tiling/bsp_tree.js";
import { createTileDragController } from "../tiling/drag_controller.js";
import { createFastSwitcher } from "../tiling/fast_switcher.js";
import { createRibbonBar } from "../tiling/ribbon_bar.js";
import {
    PARAMETERIZED_SHELL_SHORTCUTS,
    bindTileShortcuts,
    createShortcutsModal,
} from "../tiling/shortcuts.js";
import { createTilingStage } from "../tiling/stage.js";
import { createShellToastController } from "../tiling/toasts.js";
import { createTopBar } from "../tiling/top_bar.js";
import { createWorkspaceStore } from "../tiling/workspace_store.js";
import { createShellSettingsController } from "../views/settings.js";
import { createVaultViewController } from "../views/vault.js";
import {
    bindShellChromeListeners,
    createExternalFileDropHandler,
    createWindowChromeController,
    logShellListenerError,
} from "./chrome_bindings.js";
import { createShellClipboardController } from "./clipboard.js";
import { createShellCommandRegistry } from "./command_registry.js";
import { createShellContextMenuHost } from "./context_menu_host.js";
import { createShellDataTransferController } from "./data_transfer.js";
import {
    captureDiagnosticCallerFrames,
    describeDiagnosticElement,
    formatDiagnosticElement,
    formatHoverPointerInfo,
    logShellDiagnostic,
    recordPendingFocusTrace,
    shouldEmitShellDiagnostic,
    syncShellLoggingPolicy,
} from "./diagnostics.js";
import {
    advanceVaultTransitionGeneration,
    createInitialShellState,
    createShellEventBus,
    createStartupErrorController,
    defaultDynamicImport,
    deriveExternalPluginsPath,
    formatShellError,
    queryShellElements,
} from "./dom.js";
import { createShellEventController } from "./events.js";
import { createShellHostActions } from "./host_actions.js";
import {
    bindLifecycleUnloadListeners,
    bindViewportObservers,
    createFocusOscillationBreaker,
    createShellViewportController,
    fetchOptionalBootstrapConfig,
    subscribeTransportStreams,
    subscribeWorkspaceStore,
} from "./host_observers.js";
import { createShellMediaLinkController } from "./media_link.js";
import { createOsMediaSessionBridge } from "./os_media_session.js";
import { createAndroidBackHandler, createShellOverlayController } from "./overlays.js";
import { createShellPluginManager } from "./plugins.js";
import { createShellPresentationController } from "./presentation_modes.js";
import { createShellSessionStateController } from "./session_state.js";
import { createShellVaultLifecycle, resolveStartupVaultTarget } from "./vault_lifecycle.js";

const RAPID_TITLE_SKIP_FRAMES = Object.freeze(new Set(["diagnostics.js", "host.js", "top_bar.js"]));
const TRANSPORT_UNSUBSCRIBE_KEYS = Object.freeze([
    "coreEventUnsubscribe",
    "externalFileDropUnsubscribe",
    "osMediaSessionCommandUnsubscribe",
    "systemFsJobProgressUnsubscribe",
    "windowCloseRequestedUnsubscribe",
    "windowStateChangedUnsubscribe",
]);

/**
 * Creates the 3-Region Tile App Shell skeleton and Plugin GUI Framework runtime.
 * @param {{ autoSaveDebounceMs?: number, documentObject: Document, dropCommitTimeoutMs?: number, fetchPluginAssetText?: MountSandboxedPluginIframeOptions["fetchAssetText"], globalObject: StratomiconGlobalObject, hoverProbeTimeoutMs?: number, idleMemoryTrimDelayMs?: number, importPluginModule?: (url: string) => Promise<unknown>, onSandboxIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"], sessionStateDebounceMs?: number, unfocusedMemoryTrimDelayMs?: number, workspaceHoverSwitchDelayMs?: number }} options Shell host options.
 * @returns {ShellHost}
 */
export function createShellHost(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const importPluginModule = options.importPluginModule ?? defaultDynamicImport;
    const elements = queryShellElements(documentObject);
    /** @type {Array<() => void>} */
    const disposers = [];

    const addListener = (target, eventName, handler, useCapture = false) => {
        if (target === null || target === undefined || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(eventName, handler, useCapture);
        disposers.push(() => target.removeEventListener(eventName, handler, useCapture));
    };

    let fastSwitcher = /** @type {any} */ (null);
    let overlayController = /** @type {any} */ (null);
    let shortcutsModal = /** @type {any} */ (null);
    let contextMenuRef = /** @type {any} */ (null);
    let emitShellEventRef = /** @type {((eventName: string, payload?: unknown) => void) | null} */ (
        null
    );
    let lastEmittedModalOpen = false;
    let lastEmittedContextMenuOpen = false;

    const emitOverlayStateIfChanged = () => {
        if (emitShellEventRef === null) {
            return;
        }
        const modalOpen = isModalOpen();
        const contextMenuOpen = Boolean(contextMenuRef?.isOpen?.());
        if (
            modalOpen !== lastEmittedModalOpen ||
            contextMenuOpen !== lastEmittedContextMenuOpen
        ) {
            lastEmittedModalOpen = modalOpen;
            lastEmittedContextMenuOpen = contextMenuOpen;
            emitShellEventRef(
                "shell:overlay-state",
                Object.freeze({ contextMenuOpen, modalOpen })
            );
        }
    };

    const isModalOpen = () =>
        Boolean(
            fastSwitcher?.isOpen() ||
                shortcutsModal?.isOpen() ||
                overlayController?.isModalOpen() ||
                (elements.startupErrorScreen && !elements.startupErrorScreen.hidden) ||
                (elements.settingsModal && !elements.settingsModal.hidden) ||
                (elements.vaultModal && !elements.vaultModal.hidden) ||
                (elements.externalPluginsWarningModal &&
                    !elements.externalPluginsWarningModal.hidden)
        );

    const syncAppShellInert = () => {
        if (elements.appShell) {
            const nextInert = isModalOpen();
            if (nextInert) {
                dataTransferController?.cancel();
            }
            if (elements.appShell.inert !== nextInert) {
                elements.appShell.inert = nextInert;
            }
        }
        emitOverlayStateIfChanged();
    };

    const state = createInitialShellState(documentObject);
    if (documentObject.documentElement?.dataset) {
        documentObject.documentElement.dataset.motion = state.reducedMotion;
    }
    const { emit, emitAsync, on } = createShellEventBus(state, (eventName, error) =>
        logShellListenerError(state, eventName, error)
    );
    emitShellEventRef = emit;
    const commandRegistry = createShellCommandRegistry({
        getPluginPermissions: (targetPluginId) =>
            state.pluginDescriptors?.get(targetPluginId)?.permissions ?? null,
        onCommandError: (commandId, error) =>
            logShellListenerError(state, `command:${commandId}`, error),
    });
    const contextMenu = createShellContextMenuHost({
        commandRegistry,
        documentObject,
        getContextMenuMode: () => state.contextMenuMode,
        getCustomMenus: () => state.customContextMenus,
        getRadialMarkingMode: () => state.radialMarkingMode,
        getRadialMenuTrigger: () => state.radialMenuTrigger,
        globalObject,
        isModalOpen,
        onError: (topic, error) => logShellListenerError(state, topic, error),
        onOpenCommandPalette: () => getFastSwitcherSafe()?.open({ initialScope: "commands" }),
        onOpenStateChange: () => emitOverlayStateIfChanged(),
    });
    contextMenuRef = contextMenu;
    const getFastSwitcherSafe = () => fastSwitcher;
    disposers.push(contextMenu.bindGlobalTriggers(documentObject));
    overlayController = createShellOverlayController({
        documentObject,
        globalObject,
        onModalStateChange: syncAppShellInert,
    });
    const toastController = createShellToastController({
        documentObject,
        hostElement: elements.toastHost,
        onError: (topic, error) => logShellListenerError(state, topic, error),
    });
    shortcutsModal = createShortcutsModal(documentObject, {
        onModalStateChange: syncAppShellInert,
    });
    const openShortcutsModal = () => shortcutsModal.open();
    const closeShortcutsModal = () => shortcutsModal.close();
    const workspaceStore = createWorkspaceStore();
    const focusBreaker = createFocusOscillationBreaker(state);
    const bridgeDiagnostics = createPluginBridgeDiagnosticsCollector();
    /**
     * @param {string} message
     * @param {string} [tone]
     * @param {(() => void) | null} [undoHandler]
     */
    const notify = (message, tone = "info", undoHandler = null) =>
        toastController.show(message, tone, undoHandler);

    const clipboardController = createShellClipboardController({
        documentObject,
        emit,
        getTransport: () => state.transport,
        getVaultEpoch: () => state.activeVaultEpoch,
        globalObject,
        isDisposed: () => state.disposed,
        onError: (topic, error) => logShellListenerError(state, topic, error),
        workspaceStore,
    });
    disposers.push(() => clipboardController.dispose());
    addListener(globalObject, "focus", () => {
        if (!state.disposed) {
            void clipboardController.syncFromOs();
        }
    });

    /**
     * @param {string} text
     * @param {{ sourcePluginId: string | null, sourceWindowId?: string | null }} [writerContext]
     */
    const copyText = (text, writerContext = { sourcePluginId: null }) => {
        if (state.disposed) {
            return Promise.resolve(false);
        }
        return clipboardController.writeText(text, writerContext);
    };

    let sessionStateController = /** @type {any} */ (null);
    let settingsController = /** @type {ShellSettingsController | null} */ (null);
    let vaultController = /** @type {ShellVaultController | null} */ (null);
    let pluginManager = /** @type {ShellPluginManager | null} */ (null);
    let eventController = /** @type {any} */ (null);
    let topBar = /** @type {any} */ (null);
    let ribbonBar = /** @type {any} */ (null);
    let tilingStage = /** @type {any} */ (null);
    let dragController = /** @type {any} */ (null);
    let dataTransferController = /** @type {any} */ (null);
    let externalFileDrop = /** @type {any} */ (null);
    let mediaLinkController = /** @type {ShellMediaLinkController | null} */ (null);
    let presentationController = /** @type {any} */ (null);
    let viewportObservers = /** @type {{ ensureColorSchemeObserver: () => MediaQueryList | null } | null} */ (
        null
    );

    const startupError = createStartupErrorController({
        addListener,
        copyText,
        documentObject,
        elements,
        notify,
        state,
        syncAppShellInert,
    });

    const viewport = createShellViewportController({
        documentObject,
        elements,
        getRibbonBar: () => ribbonBar,
        getTilingStage: () => tilingStage,
        getTopBar: () => topBar,
        globalObject,
        state,
        syncAppShellInert,
        workspaceStore,
    });

    const actions = createShellHostActions({
        clipboardController,
        closeShortcutsModal,
        commandRegistry,
        contextMenu,
        documentObject,
        elements,
        emit,
        ensureColorSchemeObserver: () => viewportObservers?.ensureColorSchemeObserver?.() ?? null,
        getFastSwitcher: () => fastSwitcher,
        getLatestPolicy: viewport.getLatestPolicy,
        getPluginManager: () => pluginManager,
        getPresentationController: () => presentationController,
        getSettingsController: () => settingsController,
        getStageRect: viewport.getStageRect,
        getTilingStage: () => tilingStage,
        getVaultController: () => vaultController,
        globalObject,
        isModalOpen,
        isShortcutsModalOpen: () => Boolean(shortcutsModal?.isOpen()),
        notify,
        openShortcutsModal,
        overlayController,
        rebuildIndex: () => vaultLifecycle.triggerRebuildIndex(),
        reconcileShellView: viewport.reconcileShellView,
        renderRibbon: viewport.renderRibbon,
        renderTopBar: viewport.renderTopBar,
        state,
        workspaceStore,
    });
    disposers.push(() => actions.disposeShellCommands());

    topBar = createTopBar({
        container: elements.topBar,
        documentObject,
        onBalanceSplits: actions.balanceSplits,
        onCycleWindow: actions.cycleActiveWorkspaceWindow,
        onExpandWorkspaces: () => workspaceStore.expandWorkspaces(),
        onMediaLinkJump: () => {
            mediaLinkController?.jumpToActiveSource();
        },
        onMediaLinkNext: () => {
            mediaLinkController?.next();
        },
        onMediaLinkPrevious: () => {
            mediaLinkController?.previous();
        },
        onMediaLinkStop: () => {
            mediaLinkController?.stop();
        },
        onMediaLinkToggle: () => {
            mediaLinkController?.togglePlayback();
        },
        onOpenShortcuts: openShortcutsModal,
        onRapidTitleChange: (detail) => {
            if (state.disposed || !shouldEmitShellDiagnostic(state, "error")) {
                return;
            }
            const activeElement = formatDiagnosticElement(documentObject.activeElement ?? null);
            const callerFrames = captureDiagnosticCallerFrames(RAPID_TITLE_SKIP_FRAMES);
            const pointerInfo =
                detail.trigger === "hover-pointermove" && state.lastHoverPointerSnapshot !== null
                    ? formatHoverPointerInfo(documentObject, state.lastHoverPointerSnapshot)
                    : "";
            const storeReason =
                typeof state.activeStoreReason === "string" && state.activeStoreReason.length > 0
                    ? state.activeStoreReason
                    : "direct";
            /** @type {Record<string, boolean | number | string>} */
            const fields = {
                change_kind: detail.changeKind,
                delta_ms: detail.deltaMs,
                is_title_bounceback: detail.isTitleBounceback,
                plugin_id: detail.nextPluginId ?? "none",
                previous_plugin_id: detail.previousPluginId ?? "none",
                previous_trigger: detail.previousTrigger || "none",
                previous_window_id: detail.previousWindowId ?? "none",
                rapid_streak: detail.rapidStreak,
                render_path: detail.renderPath,
                store_reason: storeReason,
                threshold_ms: detail.thresholdMs,
                trigger: detail.trigger || "none",
                window_id: detail.nextWindowId ?? "none",
            };
            if (pointerInfo.length > 0) {
                fields.pointer_info = pointerInfo;
            } else {
                fields.hover_focus = Boolean(state.windowHoverFocus);
            }
            if (activeElement.length > 0) {
                fields.active_element = activeElement;
            }
            if (callerFrames.length > 0) {
                fields.caller_frames = callerFrames;
            }
            logShellDiagnostic(
                state,
                "error",
                "ui",
                "shell.topbar.rapid_title_change",
                fields,
                `Titlebar title changed again after ${detail.deltaMs} ms (threshold ${detail.thresholdMs} ms).`
            );
        },
        onRenameWorkspace: actions.handleRenameWorkspace,
        onSwitchWorkspace: (workspaceId) => {
            recordPendingFocusTrace(state, "topbar-workspace");
            workspaceStore.switchWorkspace(workspaceId);
        },
        onToggleHeaderVisibility: actions.toggleHeaderVisibility,
        onToggleMaximizeMode: () => workspaceStore.toggleMaximizeMode(),
        onToggleTheme: actions.toggleTheme,
        onWorkspaceContextMenu: actions.handleWorkspaceContextMenu,
        resolveTitleChangeTrigger: () => {
            if (state.activeStoreReason === "window-meta") {
                return "window-meta";
            }
            if (typeof state.lastFocusTrigger === "string" && state.lastFocusTrigger.length > 0) {
                return state.lastFocusTrigger;
            }
            return typeof state.activeStoreReason === "string" && state.activeStoreReason.length > 0
                ? state.activeStoreReason
                : "direct";
        },
        store: workspaceStore,
    });

    mediaLinkController = createShellMediaLinkController({
        emit,
        focusWindowById: (windowId) => actions.focusWindowById(windowId, "media-link"),
        getPresentationController: () => presentationController,
        onError: (topic, error) => logShellListenerError(state, topic, error),
        workspaceStore,
    });
    const osMediaSessionBridge = createOsMediaSessionBridge({
        getTransport: () => state.transport,
        globalObject,
        isDisposed: () => state.disposed,
        mediaLinkController,
        onError: (topic, error) => logShellListenerError(state, topic, error),
    });
    disposers.push(
        mediaLinkController.subscribe((snapshot) => {
            if (!state.disposed) {
                topBar?.setMediaLinkState?.(snapshot);
            }
        }),
        () => osMediaSessionBridge.dispose(),
        () => mediaLinkController?.dispose()
    );

    ribbonBar = createRibbonBar({
        container: elements.ribbon,
        documentObject,
        globalObject,
        onError: (topic, error) => logShellListenerError(state, topic, error),
        onLaunchPlugin: actions.launchWindowFromRibbon,
        onOpenFastSwitcher: (anchor) =>
            fastSwitcher?.open({ anchor: anchor ?? null, initialScope: "workspace" }),
        onReorderItems: (nextOrder) => actions.setRibbonOrder(nextOrder, { persist: true }),
        store: workspaceStore,
    });

    dataTransferController = createShellDataTransferController({
        documentObject,
        dropCommitTimeoutMs: options.dropCommitTimeoutMs,
        getDragController: () => dragController,
        getExternalFileDrop: () => externalFileDrop,
        getStageElement: () => elements.stage,
        getTilingStage: () => tilingStage,
        getVaultEpoch: () => state.activeVaultEpoch,
        globalObject,
        hoverProbeTimeoutMs: options.hoverProbeTimeoutMs,
        isModalOpen,
        onError: (topic, error) => logShellListenerError(state, topic, error),
        workspaceHoverSwitchDelayMs: options.workspaceHoverSwitchDelayMs,
        workspaceStore,
    });

    tilingStage = createTilingStage({
        container: elements.stage,
        documentObject,
        getActiveFullscreenSession: () =>
            presentationController?.getActiveFullscreenSession?.() ?? null,
        globalObject,
        isHoverFocusBlocked: () =>
            Boolean(
                isModalOpen() ||
                    contextMenu.isOpen() ||
                    overlayController.isPopoverOpen() ||
                    (elements.vaultSwitcherPopover && !elements.vaultSwitcherPopover.hidden) ||
                    dragController?.isDragging?.() ||
                    dataTransferController?.isDragging?.()
            ),
        onBeforeCloseError: (windowId, pluginId, error) => {
            logShellDiagnostic(
                state,
                "warn",
                "plugin",
                "shell.window.before_close_guard_failed",
                { error: formatShellError(error), pluginId, windowId },
                null
            );
        },
        onError: (topic, error) => logShellListenerError(state, topic, error),
        onExitPresentationMode: (windowId) =>
            presentationController?.exitPresentationMode?.(windowId) ?? Promise.resolve("normal"),
        onFocusTrace: (detail) => {
            if (!shouldEmitShellDiagnostic(state, "trace")) {
                return;
            }
            const targetInfo = describeDiagnosticElement(detail?.targetElement ?? null);
            const prevActiveInfo = describeDiagnosticElement(detail?.prevActiveElement ?? null);
            const record = workspaceStore.getWindow(detail.windowId);
            /** @type {Record<string, boolean | number | string>} */
            const fields = {
                action: detail.action,
                plugin_id: record?.pluginId ?? "none",
                type_id: record?.typeId ?? "none",
                window_id: detail.windowId,
            };
            if (detail.source) {
                fields.source = detail.source;
            }
            if (targetInfo.tag) {
                fields.target_tag = targetInfo.tag;
            }
            if (targetInfo.className) {
                fields.target_class = targetInfo.className;
            }
            if (prevActiveInfo.tag) {
                fields.prev_active_tag = prevActiveInfo.tag;
            }
            if (prevActiveInfo.windowId) {
                fields.prev_active_window_id = prevActiveInfo.windowId;
            }
            logShellDiagnostic(state, "trace", "ui", "shell.window.dom_focus", fields, null);
        },
        onFocusWindow: (windowId, focusMeta) => {
            const trigger = focusMeta?.trigger ?? "stage";
            const pointerSnapshot =
                trigger === "hover-pointermove" ? (focusMeta?.pointerSnapshot ?? null) : null;
            const currentWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            if (
                !focusBreaker.shouldAllowFocusSwitch({
                    currentWindowId,
                    getPointerInfo:
                        pointerSnapshot !== null
                            ? () => formatHoverPointerInfo(documentObject, pointerSnapshot)
                            : null,
                    targetWindowId: windowId,
                    trigger,
                })
            ) {
                return;
            }
            state.pendingHoverPointerSnapshot = pointerSnapshot;
            recordPendingFocusTrace(state, trigger, focusMeta?.target ?? null);
            workspaceStore.focusWindow(windowId, { switchWorkspace: false });
        },
        onKeyboardResizeSplit: actions.handleKeyboardResizeSplit,
        onRegisterClipboardTarget: (windowId, pluginId, spec) =>
            clipboardController.registerClipboardTarget(windowId, pluginId, spec),
        onRegisterStateProvider: (windowId, pluginId, provider, isWindowAlive) =>
            sessionStateController?.registerWindowStateProvider?.(
                pluginId,
                windowId,
                provider,
                () => !state.disposed && (typeof isWindowAlive !== "function" || isWindowAlive())
            ) ??
            Object.assign(() => {}, {
                dispose() {},
                markDirty() {},
            }),
        onResetSplitRatio: (splitId) =>
            workspaceStore.setSplitRatio(workspaceStore.getActiveWorkspaceId(), splitId, 0.5),
        onSetPresentationMode: (windowId, mode) =>
            presentationController?.setPresentationMode?.(windowId, mode) ??
            Promise.resolve("normal"),
        onSpawnType: actions.launchWindowFromRibbon,
        onStartDrawerResize: (event, windowId, side) => {
            if (!dataTransferController.isDragging()) {
                dragController?.startDrawerResize(event, windowId, side);
            }
        },
        onStartGutterResize: (event, gutter) => {
            if (!dataTransferController.isDragging()) {
                dragController?.startGutterResize(event, gutter);
            }
        },
        onStartTransferDrag: (windowId, pointerEvent, spec) =>
            dataTransferController.startCoreDrag(windowId, pointerEvent, spec),
        onStartWindowDrag: (event, windowId) => {
            if (!dataTransferController.isDragging()) {
                dragController?.startWindowDrag(event, windowId);
            }
        },
        onUnregisterClipboardWindow: (windowId) => clipboardController.unregisterWindow(windowId),
        onWindowAction: actions.handleWindowAction,
        store: workspaceStore,
    });

    dragController = createTileDragController({
        documentObject,
        getActiveLayout: () => tilingStage.getLatestLayout(),
        getSplitNodeById: (splitId, workspaceId = workspaceStore.getActiveWorkspaceId()) =>
            findSplitNode(workspaceStore.getWorkspace(workspaceId)?.root ?? null, splitId),
        getStageElement: () => elements.stage,
        getWindowShell: (windowId) => tilingStage.getWindowShell(windowId),
        globalObject,
        onCommitDrawerWidth: actions.commitDrawerWidth,
        onCommitSplitRatio: (splitId, ratio, workspaceId = workspaceStore.getActiveWorkspaceId()) => {
            workspaceStore.setSplitRatio(workspaceId, splitId, ratio);
        },
        onDropWindow: actions.dropWindow,
        onLiveSplitRatio: actions.handleLiveSplitRatio,
        onUpdateDropPreview: (target) => tilingStage.setDropPreview(target),
        store: workspaceStore,
    });

    fastSwitcher = createFastSwitcher({
        documentObject,
        getCommands: () => {
            actions.syncPresetCommands();
            return /** @type {any} */ (commandRegistry.getCommands());
        },
        globalObject,
        onCloseWindow: (windowId) => {
            void actions.closeWindowById(windowId);
        },
        onExecuteCommand: (commandId) => {
            actions.syncPresetCommands();
            commandRegistry.executeCommand(commandId);
        },
        onFocusWindow: (windowId) => actions.focusWindowById(windowId, "fast-switcher"),
        onMoveWindowToNextWorkspace: actions.moveWindowToNextWorkspace,
        onOpenStateChange: (open) => {
            ribbonBar?.setSwitcherOpen?.(open);
            syncAppShellInert();
        },
        onSpawnType: actions.launchWindowFromRibbon,
        store: workspaceStore,
    });

    const shortcutsBinding = bindTileShortcuts({
        actions: actions.createShortcutActions(),
        documentObject,
        isModalOpen,
    });
    disposers.push(() => shortcutsBinding.dispose());

    const windowChrome = createWindowChromeController({
        documentObject,
        getSettingsController: () => settingsController,
        getVaultController: () => vaultController,
        notify,
        onWindowStateSynced: () => {
            viewport.invalidateStageRect();
            topBar?.syncWindowControls(state.windowState);
            viewport.reconcileShellView();
        },
        state,
    });

    presentationController = createShellPresentationController({
        addListener,
        documentObject,
        elements,
        emit,
        getTilingStage: () => tilingStage,
        onError: (topic, error) => logShellListenerError(state, topic, error),
        reconcileShellView: () => {
            viewport.invalidateStageRect();
            viewport.reconcileShellView();
        },
        state,
        syncWindowChrome: windowChrome.syncWindowChrome,
        workspaceStore,
    });
    disposers.push(() => presentationController.dispose());

    const vaultLifecycle = createShellVaultLifecycle({
        captureConfigWriteState: actions.captureConfigWriteState,
        emitAsync,
        flushPendingShellConfigWrites: actions.flushPendingShellConfigWrites,
        getEventController: () => eventController,
        getPluginManager: () => pluginManager,
        getSessionStateController: () => sessionStateController,
        getSettingsController: () => settingsController,
        getTilingStage: () => tilingStage,
        getVaultController: () => vaultController,
        notify,
        state,
    });

    const buildActionsCatalog = () =>
        buildUnifiedActionsCatalog({
            clipboardController,
            commandRegistry,
            state,
            syncPresetCommands: actions.syncPresetCommands,
        });

    const executeCatalogAction = (actionId) => {
        if (state.disposed || typeof actionId !== "string" || actionId.length === 0) {
            return false;
        }
        commandRegistry.syncPresetCommands?.();
        if (actionId.startsWith("ribbon:")) {
            const allRibbon = [...state.ribbonActions, ...state.ribbonBottomActions];
            const matched = allRibbon.find(
                (entry) => `ribbon:${entry.pluginId}:${entry.id}` === actionId
            );
            if (!matched || typeof matched.onClick !== "function") {
                return false;
            }
            try {
                matched.onClick();
                return true;
            } catch (error) {
                logShellListenerError(
                    state,
                    `ribbon.action:${matched.pluginId}:${matched.id}`,
                    error
                );
                return false;
            }
        }
        return commandRegistry.executeCommand(actionId);
    };

    const subscribeActionsCatalog = (listener) => {
        if (typeof listener !== "function") {
            return () => {};
        }
        const notifyCatalogChange = () => {
            if (state.disposed) {
                return;
            }
            try {
                listener();
            } catch (error) {
                logShellListenerError(state, "actions:catalog-subscriber", error);
            }
        };
        const unsubscribers = [
            commandRegistry.subscribe(notifyCatalogChange),
            on("plugins:changed", notifyCatalogChange),
            on("ribbon-actions:changed", notifyCatalogChange),
            on("clipboard:actions-changed", notifyCatalogChange),
        ];
        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
            for (const unsubscribe of unsubscribers) {
                unsubscribe();
            }
        };
    };

    const settingsControllerOptions = {
        addListener,
        documentObject,
        elements,
        getActionsCatalog: buildActionsCatalog,
        getAvailableActions: () => commandRegistry.listAllActions(),
        getCustomContextMenus: () => state.customContextMenus,
        getVaultEpoch: () => state.activeVaultEpoch,
        isOverlayModalOpen: () => overlayController.isModalOpen(),
        onConfirmAction: (spec) => overlayController.showConfirm(spec),
        onContextMenuModeChange: (nextMode) => actions.setContextMenuMode(nextMode, { persist: true }),
        onCopyText: (text) => copyText(text),
        onExecuteAction: (actionId) => executeCatalogAction(actionId),
        onFileHandlersChanged: (handlers) => emit("file-handlers:changed", { handlers }),
        onLinkHandlersChanged: (handlers) => {
            state.linkHandlers = Array.isArray(handlers) ? handlers : [];
            emit("link-handlers:changed", { handlers: state.linkHandlers });
        },
        onLinkHandlersSync: (handlers) => {
            state.linkHandlers = Array.isArray(handlers) ? handlers : [];
        },
        onModalStateChange: syncAppShellInert,
        onNotify: notify,
        onPluginsChanged: actions.handlePluginsChanged,
        onPreviewRadialMenu: (items) => contextMenu.openPreviewRadial?.(items),
        onRadialMarkingModeChange: (nextEnabled) =>
            actions.setRadialMarkingMode(nextEnabled, { persist: true }),
        onRadialMenuTriggerChange: (nextTrigger) =>
            actions.setRadialMenuTrigger(nextTrigger, { persist: true }),
        onRebuildIndex: vaultLifecycle.triggerRebuildIndex,
        onReducedMotionChange: (nextMode) => actions.setReducedMotion(nextMode, { persist: true }),
        onReloadPlugins: actions.reloadPlugins,
        onResetContextMenus: async () => {
            if (typeof state.transport?.settingsResetScope !== "function") {
                state.customContextMenus = null;
                return { config: null, updatedUtc: null };
            }
            await state.transport.settingsResetScope({
                bucket: "device",
                scope: { kind: "global", name: "context-menus" },
            });
            if (!state.disposed) {
                state.customContextMenus = null;
                settingsController?.setCustomContextMenus?.(null);
            }
            return { config: null, updatedUtc: null };
        },
        onResetWorkspaceState: vaultLifecycle.handleResetWorkspaceState,
        onRestoreWorkspaceStateChange: vaultLifecycle.handleRestoreWorkspaceStateChange,
        onSaveContextMenus: async (nextConfig) => {
            if (typeof state.transport?.settingsSetBatch !== "function") {
                state.customContextMenus = nextConfig;
                return { config: nextConfig, updatedUtc: null };
            }
            const snapshot = await state.transport.settingsSetBatch({
                bucket: "device",
                entries: [
                    { key: "version", value: 1 },
                    {
                        key: "profiles",
                        value: /** @type {SettingsValue} */ (
                            /** @type {unknown} */ (nextConfig?.profiles ?? {})
                        ),
                    },
                ],
                scope: { kind: "global", name: "context-menus" },
            });
            const savedConfig =
                extractContextMenusConfigFromEntries(
                    snapshot?.effectiveEntries ?? snapshot?.bucketEntries ?? null
                ) ?? nextConfig;
            if (!state.disposed) {
                state.customContextMenus = savedConfig;
                settingsController?.setCustomContextMenus?.(state.customContextMenus);
            }
            return { config: savedConfig, updatedUtc: null };
        },
        onThemeChange: actions.persistThemeOption,
        onWindowFrameChange: windowChrome.handleWindowFrameChange,
        onWindowHeaderModeChange: (nextMode) =>
            actions.setWindowHeaderMode(nextMode, { persist: true }),
        onWindowHoverFocusChange: (nextEnabled) =>
            actions.setWindowHoverFocus(nextEnabled, { persist: true }),
        subscribeActionsCatalog,
    };
    settingsController = createShellSettingsController(settingsControllerOptions);

    sessionStateController = createShellSessionStateController({
        debounceMs: options.sessionStateDebounceMs,
        emit,
        ensureDefaultWindowOpen: actions.ensureDefaultWindowOpen,
        reconcileShellView: viewport.reconcileShellView,
        settingsController,
        state,
        workspaceStore,
    });

    const unsubscribeStore = subscribeWorkspaceStore({
        documentObject,
        emit,
        focusBreaker,
        getDataTransfer: () => dataTransferController,
        getDragController: () => dragController,
        getExternalFileDrop: () => externalFileDrop,
        getMediaLinkController: () => mediaLinkController,
        getPresentationController: () => presentationController,
        getSessionStateController: () => sessionStateController,
        getTilingStage: () => tilingStage,
        isModalOpen,
        overlayController,
        pruneClosedWindowActiveEntities: actions.pruneClosedWindowActiveEntities,
        pruneClosingWindowIds: actions.pruneClosingWindowIds,
        reconcileFocusOnly: viewport.reconcileFocusOnly,
        reconcileShellView: viewport.reconcileShellView,
        state,
        syncActiveEntityForFocusedWindow: actions.syncActiveEntityForFocusedWindow,
        syncPresetCommands: actions.syncPresetCommands,
        workspaceStore,
    });
    disposers.push(
        unsubscribeStore,
        on("logging:changed", (payload) => {
            syncShellLoggingPolicy(state, payload);
        }),
        on("settings:changed", () => viewport.renderRibbon()),
        on("vault:opened", () => {
            mediaLinkController?.clearAll();
            presentationController.clearAllModes();
            dataTransferController.cancel();
            clipboardController.onVaultEpochChanged(state.activeVaultEpoch);
        }),
        on("core:vault:closed", () => {
            mediaLinkController?.clearAll();
            presentationController.clearAllModes();
            dataTransferController.cancel();
            clipboardController.clearVaultScoped();
        })
    );

    vaultController = createVaultViewController({
        addListener,
        contextMenu,
        documentObject,
        elements,
        globalObject,
        isOverlayModalOpen: () => overlayController.isModalOpen(),
        onBeforeVaultChange: vaultLifecycle.flushSessionStateBeforeVaultChange,
        onCopyText: copyText,
        onLanguageChange: actions.handleLanguageChange,
        onModalStateChange: syncAppShellInert,
        onNotify: notify,
        onOpenVault: vaultLifecycle.openVaultPath,
        onRunVaultTransition: vaultLifecycle.runVaultTransition,
        onVaultActivated: vaultLifecycle.activateVaultSnapshot,
    });

    externalFileDrop = createExternalFileDropHandler({
        emit,
        getStageClientRect: () => elements.stage?.getBoundingClientRect?.() ?? null,
        getWindowShell: (windowId) => tilingStage.getWindowShell(windowId),
        isModalOpen: () => isModalOpen() || dataTransferController.isDragging(),
        resolveWindowAtPoint: (clientX, clientY, getCachedStageClientRect) =>
            tilingStage.resolveWindowAtPoint(clientX, clientY, getCachedStageClientRect),
    });

    pluginManager = createShellPluginManager({
        autoSaveDebounceMs: options.autoSaveDebounceMs,
        bridgeDiagnostics,
        clipboardController,
        closeWindowById: actions.closeWindowById,
        commandRegistry,
        contextMenu,
        copyText,
        dataTransferBridge: dataTransferController,
        dispatchSandboxShortcut: (shortcut) => shortcutsBinding.dispatchSyntheticKeyDown(shortcut),
        documentObject,
        elements,
        emit,
        ensureDefaultWindowOpen: actions.ensureDefaultWindowOpen,
        fetchPluginAssetText: options.fetchPluginAssetText,
        focusWindowById: actions.focusWindowById,
        focusWindowFromSandbox: (windowId) => tilingStage.focusFromSandbox(windowId),
        getActiveEntity: actions.getActiveEntity,
        getFocusedPluginId: () => {
            const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            return focusedId ? (workspaceStore.getWindow(focusedId)?.pluginId ?? null) : null;
        },
        getPluginManager: () => pluginManager,
        getWindowShell: (windowId) => tilingStage.getWindowShell(windowId),
        globalObject,
        importPluginModule,
        isModalOpen,
        isPluginSettingsTabActive: (pluginId) =>
            settingsController?.getActiveSectionPluginId?.() === pluginId,
        mediaLinkController,
        notify,
        on,
        onSandboxIframeMounted: options.onSandboxIframeMounted,
        openEntity: actions.openEntity,
        openExternalLink: actions.openExternalLink,
        openFileHandlerWindow: actions.openFileHandlerWindow,
        openSystemFile: actions.openSystemFile,
        openVaultFile: actions.openVaultFile,
        openVaultPath: vaultLifecycle.openVaultPath,
        overlayController,
        reconcileShellView: viewport.reconcileShellView,
        registerWindowIframe: (windowId, iframeElement) =>
            tilingStage.registerWindowIframe(windowId, iframeElement),
        renderRibbon: viewport.renderRibbon,
        renderTopBar: viewport.renderTopBar,
        sessionStateController,
        setTheme: actions.setTheme,
        setWindowActiveEntity: actions.setWindowActiveEntity,
        settingsController,
        spawnWindowByType: actions.spawnWindowByType,
        state,
        toggleTheme: actions.toggleTheme,
        triggerRebuildIndex: vaultLifecycle.triggerRebuildIndex,
        vaultController,
        workspaceStore,
    });

    eventController = createShellEventController({
        captureConfigWriteState: actions.captureConfigWriteState,
        emit,
        emitAsync,
        hasPendingContextMenuModeWrite: actions.hasPendingContextMenuModeWrite,
        hasPendingHeaderModeWrite: actions.hasPendingHeaderModeWrite,
        hasPendingLanguageWrite: actions.hasPendingLanguageWrite,
        hasPendingRadialMarkingModeWrite: actions.hasPendingRadialMarkingModeWrite,
        hasPendingRadialMenuTriggerWrite: actions.hasPendingRadialMenuTriggerWrite,
        hasPendingReducedMotionWrite: actions.hasPendingReducedMotionWrite,
        hasPendingRibbonOrderWrite: actions.hasPendingRibbonOrderWrite,
        hasPendingThemeWrite: actions.hasPendingThemeWrite,
        hasPendingWindowHoverFocusWrite: actions.hasPendingWindowHoverFocusWrite,
        notify,
        pluginManager,
        pruneRibbonOrderForDisabledPlugins: actions.pruneRibbonOrderForDisabledPlugins,
        refreshWindowState: windowChrome.refreshWindowState,
        sessionStateController,
        setContextMenuMode: actions.setContextMenuMode,
        setLanguage: actions.setLanguage,
        setRadialMarkingMode: actions.setRadialMarkingMode,
        setRadialMenuTrigger: actions.setRadialMenuTrigger,
        setReducedMotion: actions.setReducedMotion,
        setRibbonOrder: actions.setRibbonOrder,
        setTheme: actions.setTheme,
        setWindowHeaderMode: actions.setWindowHeaderMode,
        setWindowHoverFocus: actions.setWindowHoverFocus,
        settingsController,
        state,
        vaultController,
    });

    viewportObservers = bindViewportObservers({
        addListener,
        disposers,
        globalObject,
        isDisposed: () => state.disposed,
        onCoarsePointerChange: viewport.setCoarsePointer,
        onColorSchemeChange: actions.handleSystemColorSchemeChange,
        onReconcile: () => viewport.reconcileShellView(),
        onStageRectChange: viewport.setStageRect,
        stageElement: elements.stage,
    });

    bindLifecycleUnloadListeners({
        addListener,
        disposers,
        documentObject,
        globalObject,
        idleMemoryTrimDelayMs: options.idleMemoryTrimDelayMs,
        pluginManager,
        sessionStateController,
        state,
        unfocusedMemoryTrimDelayMs: options.unfocusedMemoryTrimDelayMs,
        workspaceStore,
    });

    bindShellChromeListeners({
        addListener,
        elements,
        onRequestCloseWindow: vaultLifecycle.flushAndCloseWindow,
        state,
        syncWindowChrome: windowChrome.syncWindowChrome,
    });

    const handleBackNavigation = createAndroidBackHandler({
        contextMenu,
        dataTransferController,
        dragController,
        elements,
        fastSwitcher,
        overlayController,
        presentationController,
        settingsController,
        shortcutsModal,
        state,
        syncAppShellInert,
        tilingStage,
        vaultController,
        workspaceStore,
    });
    globalObject.__stratomiconHandleBack = handleBackNavigation;
    disposers.push(() => {
        if (globalObject.__stratomiconHandleBack === handleBackNavigation) {
            delete globalObject.__stratomiconHandleBack;
        }
    });

    windowChrome.syncWindowChrome();
    viewport.reconcileShellView();

    const hostDeps = {
        bridgeDiagnostics,
        captureConfigWriteState: actions.captureConfigWriteState,
        contextMenu,
        dataTransferController,
        disposers,
        dragController,
        elements,
        emit,
        eventController,
        externalFileDrop,
        fastSwitcher,
        hideStartupErrorScreen: startupError.hide,
        mediaLinkController,
        notify,
        osMediaSessionBridge,
        overlayController,
        pluginManager,
        presentationController,
        reconcileShellView: viewport.reconcileShellView,
        ribbonBar,
        sessionStateController,
        settingsController,
        shortcutsModal,
        state,
        tilingStage,
        toastController,
        topBar,
        vaultController,
        vaultLifecycle,
        windowChrome,
        workspaceStore,
    };

    return {
        bootstrap: (transport) => bootstrapShellHost(hostDeps, transport),
        commandRegistry,
        dispose: () => disposeShellHost(hostDeps),
        elements,
        setBackendUnavailable: (error, onRetry = null) => startupError.show(error, onRetry),
        workspaceStore,
    };
}

/**
 * Bootstraps the mounted Tile App Shell against `transport`, loading configuration, plugins,
 * initial vault state, embedded server status, and live transport event streams.
 * @param {Record<string, any>} hostDeps Shell host dependency bag.
 * @param {StratomiconTransport} transport Active transport adapter.
 */
async function bootstrapShellHost(hostDeps, transport) {
    const {
        captureConfigWriteState,
        eventController,
        notify,
        pluginManager,
        reconcileShellView,
        settingsController,
        state,
        vaultController,
        vaultLifecycle,
        windowChrome,
    } = hostDeps;

    if (state.disposed) {
        return;
    }

    const bootstrapStartMs =
        typeof globalThis.performance?.now === "function"
            ? globalThis.performance.now()
            : Date.now();
    state.transport = transport;
    transport.setPerfTraceObserver?.({
        isEnabled: () => shouldEmitShellDiagnostic(state, "trace"),
        onSlowRequest: (detail) => {
            logShellDiagnostic(
                state,
                "trace",
                "transport",
                "transport.perf.slow_request",
                {
                    duration_ms: detail.durationMs,
                    method: detail.method,
                    ok: detail.ok,
                    target: detail.target,
                    transport: detail.transport,
                },
                null
            );
        },
    });
    settingsController.setTransport(transport);
    vaultController.setTransport(transport);

    const runtime = await transport.getRuntimeStatus();
    if (state.disposed) {
        return;
    }
    hostDeps.hideStartupErrorScreen?.();
    state.lastCoreEventSeq = Number.isFinite(runtime.eventSeq) ? runtime.eventSeq : 0;
    state.activeVaultEpoch = Number.isFinite(runtime.vaultEpoch) ? runtime.vaultEpoch : 0;
    vaultController.setCoreVersion(runtime.coreVersion);
    settingsController.setExternalPluginsPath(
        runtime.externalPluginsPath ??
            (runtime.vaultState === "open" ? deriveExternalPluginsPath(runtime.vaultPath) : null)
    );
    settingsController.setExternalPluginErrors?.(runtime.externalPluginErrors ?? []);

    const alreadyOpenVaultPath =
        runtime.vaultState === "open" &&
        typeof runtime.vaultPath === "string" &&
        runtime.vaultPath.trim().length > 0
            ? runtime.vaultPath.trim()
            : null;
    const needsVaultRegistryAtBootstrap =
        alreadyOpenVaultPath !== null ||
        !(typeof runtime.vaultPath === "string" && runtime.vaultPath.trim().length > 0);
    const capturedConfigWriteState = captureConfigWriteState?.() ?? null;
    const [
        ,
        ,
        config,
        plugins,
        ,
        prefetchedVaultRegistry,
        ,
        prefetchedVaultSnapshotResult,
    ] = await Promise.all([
        windowChrome.refreshWindowState(),
        windowChrome.refreshPlatformCapabilities(),
        fetchOptionalBootstrapConfig(transport),
        settingsController.refreshPluginsList(),
        settingsController.refreshLinkHandlers?.(),
        needsVaultRegistryAtBootstrap ? vaultController.refreshVaults() : Promise.resolve(null),
        alreadyOpenVaultPath !== null
            ? settingsController.refreshFileHandlers()
            : Promise.resolve(null),
        alreadyOpenVaultPath !== null && typeof transport.getVaultSnapshot === "function"
            ? transport.getVaultSnapshot().then(
                  (snapshot) => ({ error: null, snapshot }),
                  (error) => ({ error, snapshot: null })
              )
            : Promise.resolve(null),
    ]);
    if (state.disposed) {
        return;
    }
    let contextMenusEntries =
        config?.device?.global?.["context-menus"] ??
        config?.effective?.global?.["context-menus"] ??
        null;
    if (
        config === null &&
        contextMenusEntries === null &&
        typeof transport.settingsGet === "function"
    ) {
        const contextMenusResult = await transport
            .settingsGet({
                key: null,
                scope: { kind: "global", name: "context-menus" },
                view: "device",
            })
            .catch(() => null);
        if (state.disposed) {
            return;
        }
        contextMenusEntries = contextMenusResult?.entries ?? null;
    }
    const resolvedContextMenus = extractContextMenusConfigFromEntries(contextMenusEntries);
    if (contextMenusEntries !== null || resolvedContextMenus !== null) {
        state.customContextMenus = resolvedContextMenus;
        settingsController.setCustomContextMenus?.(state.customContextMenus);
    }
    if (config !== null) {
        eventController.applyConfigSnapshotToShell(config, {
            capturedWriteState: capturedConfigWriteState,
        });
    }

    await pluginManager.loadUiPlugins(plugins, {
        prefetchCoreModules: true,
        skipDefaultWindow: true,
    });
    if (state.disposed) {
        return;
    }

    /** @type {{ mustExist: boolean, path: string, seedIfEmpty: boolean } | null} */
    let startupTarget = null;
    /** @type {(Omit<VaultSnapshot, "stats"> & { stats: IndexStats | null }) | null} */
    let openedVault = null;
    if (alreadyOpenVaultPath !== null) {
        try {
            if (prefetchedVaultSnapshotResult?.error) {
                throw prefetchedVaultSnapshotResult.error;
            }
            openedVault = await eventController.hydrateOpenVaultSnapshot(
                alreadyOpenVaultPath,
                null,
                null,
                {
                    preloadedConfig: config,
                    preloadedSnapshot: prefetchedVaultSnapshotResult?.snapshot ?? null,
                    skipConfigFetch: config !== null,
                }
            );
        } catch (error) {
            if (!state.disposed) {
                notify(formatShellError(error), "error");
            }
            openedVault = null;
        }
        if (
            !state.disposed &&
            openedVault !== null &&
            typeof runtime.externalPluginsPath === "string" &&
            runtime.externalPluginsPath.trim().length > 0
        ) {
            settingsController.setExternalPluginsPath(runtime.externalPluginsPath);
            settingsController.setExternalPluginErrors?.(runtime.externalPluginErrors ?? []);
        }
    } else {
        startupTarget = await resolveStartupVaultTarget(
            runtime,
            vaultController,
            prefetchedVaultRegistry
        );
        if (state.disposed) {
            return;
        }
        if (startupTarget !== null) {
            openedVault = await vaultLifecycle.openVaultPath(startupTarget.path, {
                mustExist: startupTarget.mustExist,
                seedIfEmpty: startupTarget.seedIfEmpty,
            });
        }
    }
    if (state.disposed) {
        return;
    }
    if (openedVault === null) {
        vaultController.setVaultPath(null);
        settingsController.setRestoreWorkspaceState?.(state.restoreWorkspaceState, false);
        settingsController.setImageTagStorage?.("sidecar", false, null);
        settingsController.setVaultExcludedPaths?.([], false);
        settingsController.setVaultWatchEnabled?.(state.vaultWatchEnabled, false);
        vaultController.openVaultManager();
        reconcileShellView();
        if (startupTarget === null && alreadyOpenVaultPath === null) {
            notify("No vault selected. Create a new vault or open an existing folder.", "info");
        }
    }
    hostDeps.hideStartupErrorScreen?.();
    subscribeTransportStreams(hostDeps, transport);
    if (shouldEmitShellDiagnostic(state, "trace")) {
        const nowMs =
            typeof globalThis.performance?.now === "function"
                ? globalThis.performance.now()
                : Date.now();
        const durationMs = Math.max(0, Math.round((nowMs - bootstrapStartMs) * 100) / 100);
        logShellDiagnostic(
            state,
            "trace",
            "ui",
            "shell.perf.bootstrap",
            {
                duration_ms: durationMs,
                opened_vault: openedVault !== null,
                plugin_count: Array.isArray(plugins) ? plugins.length : 0,
                transport: transport.kind,
            },
            null
        );
    }
    void Promise.resolve()
        .then(() => {
            if (!state.disposed) {
                return settingsController.refreshServerStatus();
            }
            return undefined;
        })
        .catch((error) => {
            if (!state.disposed) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.bootstrap.server_status_failed",
                    { error: formatShellError(error) },
                    null
                );
            }
        });
}

/**
 * Deterministically unsubscribes streams, unloads plugins, and disposes all shell controllers.
 * @param {Record<string, any>} hostDeps Shell host dependency bag.
 */
function disposeShellHost(hostDeps) {
    const {
        bridgeDiagnostics,
        contextMenu,
        dataTransferController,
        disposers,
        dragController,
        externalFileDrop,
        fastSwitcher,
        overlayController,
        pluginManager,
        ribbonBar,
        sessionStateController,
        settingsController,
        shortcutsModal,
        state,
        tilingStage,
        toastController,
        topBar,
        vaultController,
    } = hostDeps;

    if (state.disposed) {
        return;
    }
    state.disposed = true;
    advanceVaultTransitionGeneration(state);
    state.pluginSessionGeneration = (state.pluginSessionGeneration ?? 0) + 1;
    state.externalPluginSessionGeneration = (state.externalPluginSessionGeneration ?? 0) + 1;

    for (const key of TRANSPORT_UNSUBSCRIBE_KEYS) {
        if (typeof state[key] === "function") {
            state[key]();
            state[key] = null;
        }
    }
    externalFileDrop.clearHighlight();
    sessionStateController.dispose();
    dataTransferController.dispose();
    dragController.dispose();
    fastSwitcher.dispose();
    shortcutsModal.dispose();
    toastController.dispose();
    vaultController.dispose();
    settingsController.dispose();
    settingsController.setTransport(null);
    pluginManager.unloadAllPlugins();
    bridgeDiagnostics?.clear?.();
    tilingStage.dispose();
    topBar.dispose();
    ribbonBar.dispose();
    overlayController.dispose();
    contextMenu.dispose();
    hostDeps.hideStartupErrorScreen?.();
    if (hostDeps.elements.appShell) {
        hostDeps.elements.appShell.inert = false;
    }
    state.transport?.setPerfTraceObserver?.(null);
    state.transport = null;
    state.eventListeners.clear();
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

/**
 * Merges registered commands/context actions, ribbon actions, clipboard `Paste as` actions, and
 * parameterized shell shortcuts into one sorted read-only catalog for Settings -> Actions.
 * @param {{ clipboardController: ShellClipboardController, commandRegistry: ShellActionRegistry, state: ShellHostState, syncPresetCommands?: () => void }} deps Catalog dependencies.
 * @returns {ReadonlyArray<Readonly<ShellActionCatalogEntry>>}
 */
function buildUnifiedActionsCatalog(deps) {
    const { clipboardController, commandRegistry, state, syncPresetCommands } = deps;
    if (typeof commandRegistry.syncPresetCommands === "function") {
        commandRegistry.syncPresetCommands();
    } else if (typeof syncPresetCommands === "function") {
        syncPresetCommands();
    }

    /** @type {Array<Readonly<ShellActionCatalogEntry>>} */
    const entries = [];
    for (const action of commandRegistry.listAllActions()) {
        entries.push(
            Object.freeze({
                canExecuteGlobally: Boolean(action.canExecuteGlobally),
                category: action.category,
                contexts: action.contexts,
                danger: action.danger,
                description: action.description,
                hasDynamicCondition: Boolean(action.hasDynamicCondition),
                icon: action.icon,
                id: action.id,
                keywords: action.keywords,
                menuGroup: action.menuGroup,
                menuOrder: action.menuOrder,
                origin: action.origin ?? "external",
                placements: action.placements ?? Object.freeze([]),
                pluginId: action.pluginId,
                routing: action.routing ?? null,
                shortLabel: action.shortLabel,
                shortcut: action.shortcut,
                shortcuts: action.shortcuts ?? Object.freeze(action.shortcut ? [action.shortcut] : []),
                sourceKind: action.sourceKind ?? "command",
                title: action.title,
                windowTypeId: action.windowTypeId ?? null,
            })
        );
    }

    const allRibbonActions = [...(state.ribbonActions ?? []), ...(state.ribbonBottomActions ?? [])];
    for (const ribbonEntry of allRibbonActions) {
        const pluginId = typeof ribbonEntry?.pluginId === "string" ? ribbonEntry.pluginId : null;
        const descriptor = pluginId ? state.pluginDescriptors?.get(pluginId) : null;
        /** @type {"shell" | "core" | "external"} */
        const origin = descriptor?.origin === "core" ? "core" : "external";
        const placement = ribbonEntry.placement === "bottom" ? "ribbon_bottom" : "ribbon";
        const title = String(ribbonEntry.title ?? ribbonEntry.id ?? "");
        const tooltip = String(ribbonEntry.tooltip ?? "");
        entries.push(
            Object.freeze({
                canExecuteGlobally: typeof ribbonEntry.onClick === "function",
                category: "Ribbon",
                contexts: Object.freeze(["global"]),
                danger: false,
                description: tooltip && tooltip !== title ? tooltip : "",
                hasDynamicCondition: false,
                icon: String(ribbonEntry.icon ?? "plug"),
                id: `ribbon:${pluginId ?? ""}:${ribbonEntry.id}`,
                keywords: Object.freeze(
                    pluginId ? ["ribbon", pluginId, String(ribbonEntry.id ?? "")] : ["ribbon"]
                ),
                menuGroup: "",
                menuOrder: Number.isFinite(ribbonEntry.order) ? ribbonEntry.order : 100,
                origin,
                placements: Object.freeze([placement]),
                pluginId,
                routing: null,
                shortLabel: title.slice(0, 32),
                shortcut: "",
                shortcuts: Object.freeze([]),
                sourceKind: "ribbon_action",
                title,
                windowTypeId: null,
            })
        );
    }

    const registeredClipboardActions =
        typeof clipboardController?.listRegisteredActions === "function"
            ? clipboardController.listRegisteredActions()
            : [];
    for (const clipAction of registeredClipboardActions) {
        const accepts = Array.isArray(clipAction.accepts) ? clipAction.accepts : Object.freeze([]);
        const surfaces = Array.isArray(clipAction.surfaces)
            ? clipAction.surfaces
            : Object.freeze(["global"]);
        const label = String(clipAction.label ?? clipAction.id ?? "");
        entries.push(
            Object.freeze({
                canExecuteGlobally: false,
                category: "Clipboard",
                contexts: surfaces,
                danger: false,
                description:
                    accepts.length > 0
                        ? `Paste as (${accepts.join(", ")})`
                        : "Clipboard paste action.",
                hasDynamicCondition: true,
                icon: String(clipAction.icon || "paste"),
                id: `clipboard:${clipAction.actionId}`,
                keywords: Object.freeze(["clipboard", "paste", ...accepts.slice(0, 6)]),
                menuGroup: "clipboard",
                menuOrder: Number.isFinite(clipAction.priority) ? clipAction.priority : 100,
                origin: clipAction.isCore ? "core" : "external",
                placements: Object.freeze(["clipboard_paste_as"]),
                pluginId: clipAction.pluginId ?? null,
                routing: null,
                shortLabel: label.slice(0, 32),
                shortcut: "",
                shortcuts: Object.freeze([]),
                sourceKind: "clipboard_action",
                title: label,
                windowTypeId: null,
            })
        );
    }

    for (const shortcutSpec of PARAMETERIZED_SHELL_SHORTCUTS) {
        entries.push(
            Object.freeze({
                canExecuteGlobally: false,
                category: shortcutSpec.category,
                contexts: Object.freeze(["global"]),
                danger: false,
                description: shortcutSpec.description,
                hasDynamicCondition: false,
                icon: shortcutSpec.icon,
                id: shortcutSpec.id,
                keywords: shortcutSpec.keywords,
                menuGroup: "",
                menuOrder: 100,
                origin: "shell",
                placements: Object.freeze(["shortcut"]),
                pluginId: null,
                routing: null,
                shortLabel: shortcutSpec.shortLabel,
                shortcut: shortcutSpec.shortcut,
                shortcuts: shortcutSpec.shortcuts,
                sourceKind: "shortcut",
                title: shortcutSpec.title,
                windowTypeId: null,
            })
        );
    }

    entries.sort((left, right) => {
        const categoryOrder = left.category.localeCompare(right.category, undefined, {
            sensitivity: "base",
        });
        if (categoryOrder !== 0) {
            return categoryOrder;
        }
        const titleOrder = left.title.localeCompare(right.title, undefined, {
            sensitivity: "base",
        });
        if (titleOrder !== 0) {
            return titleOrder;
        }
        return left.id.localeCompare(right.id);
    });
    return Object.freeze(entries);
}
