// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stratomicon 3-Region Tile App Shell and Plugin GUI Framework Host.
 *
 * Regions:
 * A. Ribbon       - Compact 44px left icon launcher rail (bottom navigation bar below 640px).
 * B. Top Bar      - Fixed-expandable Hyprland workspace strip (1..5 -> 9), Fast Switcher pill,
 *                   layout mode & window header mode toggles, plugin status pills, theme/shortcuts,
 *                   frameless OS drag surface, and pinned desktop OS window controls.
 * C. Tiling Stage - Flat zero-reparent BSP stage projecting per-window mini-shells
 *                   ("Window as a Shell") with opt-in Left/Right/Bottom drawers.
 */

import { writeClipboardTextWithFallback } from "../shared/clipboard.js";
import { createContextMenu } from "../shared/context_menu.js";
import { findSplitNode, setSplitRatio } from "../tiling/bsp_tree.js";
import { createTileDragController } from "../tiling/drag_controller.js";
import { createFastSwitcher } from "../tiling/fast_switcher.js";
import { computeSubtreeMinSize } from "../tiling/layout_solver.js";
import { resolvePresentationPolicy } from "../tiling/responsive_policy.js";
import { createRibbonBar } from "../tiling/ribbon_bar.js";
import { bindTileShortcuts, createShortcutsModal } from "../tiling/shortcuts.js";
import { createTilingStage } from "../tiling/stage.js";
import { createShellToastController } from "../tiling/toasts.js";
import { createTopBar } from "../tiling/top_bar.js";
import { ULTRAWIDE_BREAKPOINT_PX } from "../tiling/types.js";
import { createWorkspaceStore } from "../tiling/workspace_store.js";
import { createShellSettingsController } from "../views/settings.js";
import { createVaultViewController } from "../views/vault.js";
import {
    bindShellChromeListeners,
    createExternalFileDropHandler,
    createWindowChromeController,
    logShellListenerError,
} from "./chrome_bindings.js";
import {
    advanceVaultTransitionGeneration,
    createInitialShellState,
    defaultDynamicImport,
    deriveExternalPluginsPath,
    formatShellError,
    isStaleVaultTransition,
    queryShellElements,
} from "./dom.js";
import { createShellEventController } from "./events.js";
import { createShellOverlayController } from "./overlays.js";
import { createShellPluginManager } from "./plugins.js";
import { createShellSessionStateController } from "./session_state.js";
import { createShellVaultLifecycle, resolveStartupVaultTarget } from "./vault_lifecycle.js";

const DEFAULT_IDLE_MEMORY_TRIM_DELAY_MS = 30_000;
const FALLBACK_STAGE_HEIGHT_PX = 800;
const FALLBACK_STAGE_WIDTH_PX = 1280;
const RIBBON_DESKTOP_WIDTH_PX = 44;
const TOPBAR_HEIGHT_PX = 36;

/**
 * Creates the 3-Region Tile App Shell skeleton and Plugin GUI Framework runtime.
 * @param {{ autoSaveDebounceMs?: number, documentObject: Document, fetchPluginAssetText?: MountSandboxedPluginIframeOptions["fetchAssetText"], globalObject: StratomiconGlobalObject, idleMemoryTrimDelayMs?: number, importPluginModule?: (url: string) => Promise<unknown>, onSandboxIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"], sessionStateDebounceMs?: number }} options Shell host options.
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

    /** @type {any} */
    let fastSwitcher = null;
    /** @type {any} */
    let overlayController = null;
    /** @type {any} */
    let shortcutsModal = null;

    const isModalOpen = () =>
        Boolean(
            fastSwitcher?.isOpen() ||
                shortcutsModal?.isOpen() ||
                overlayController?.isModalOpen() ||
                (elements.settingsModal && !elements.settingsModal.hidden) ||
                (elements.vaultModal && !elements.vaultModal.hidden) ||
                (elements.externalPluginsWarningModal &&
                    !elements.externalPluginsWarningModal.hidden)
        );

    const syncAppShellInert = () => {
        if (!elements.appShell) {
            return;
        }
        const nextInert = isModalOpen();
        if (elements.appShell.inert !== nextInert) {
            elements.appShell.inert = nextInert;
        }
    };

    const contextMenu = createContextMenu({ documentObject, globalObject });
    overlayController = createShellOverlayController({
        documentObject,
        globalObject,
        onModalStateChange: syncAppShellInert,
    });
    const toastController = createShellToastController({
        documentObject,
        hostElement: elements.toastHost,
    });
    shortcutsModal = createShortcutsModal(documentObject, {
        onModalStateChange: syncAppShellInert,
    });
    const openShortcutsModal = () => {
        shortcutsModal.open();
    };
    const closeShortcutsModal = () => {
        shortcutsModal.close();
    };
    const workspaceStore = createWorkspaceStore();
    const state = createInitialShellState(documentObject);
    const { emit, emitAsync, on } = createShellEventBus(state);

    const notify = (message, tone = "info", undoHandler = null) => {
        toastController.show(message, tone, undoHandler);
    };

    const copyText = (text) => {
        if (state.disposed) {
            return Promise.resolve(false);
        }
        return writeClipboardTextWithFallback(text, {
            documentObject,
            globalObject,
            isDisposed: () => state.disposed,
            transport: state.transport,
        });
    };

    /** @type {Set<string>} */
    const closingWindowIds = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingConfigWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingHeaderModeWrites = new Set();
    /** @type {Set<Promise<unknown>>} */
    const pendingThemeWrites = new Set();
    /** @type {TileRect | null} */
    let cachedStageRect = null;
    let cachedIsCoarsePointer = false;
    let previousEffectiveMode = /** @type {string | null} */ (null);
    let baselineStageWidth = FALLBACK_STAGE_WIDTH_PX;
    let baselineStageHeight = FALLBACK_STAGE_HEIGHT_PX;
    let softKeyboardShrinkActive = false;
    /** @type {TilePresentationPolicy | null} */
    let latestPolicy = null;
    let reconciling = false;
    let pendingReconcile = false;

    /** @type {any} */
    let sessionStateController = null;
    /** @type {ShellSettingsController | null} */
    let settingsController = null;
    /** @type {ShellVaultController | null} */
    let vaultController = null;
    /** @type {ShellPluginManager | null} */
    let pluginManager = null;
    /** @type {any} */
    let eventController = null;
    /** @type {any} */
    let topBar = null;
    /** @type {any} */
    let ribbonBar = null;
    /** @type {any} */
    let tilingStage = null;
    /** @type {any} */
    let dragController = null;
    /** @type {any} */
    let externalFileDrop = null;

    const getStageRect = () => {
        if (cachedStageRect !== null) {
            return cachedStageRect;
        }
        const measured = measureStageElementRect(elements.stage);
        if (measured !== null) {
            cachedStageRect = measured;
            return measured;
        }
        return fallbackStageRect(globalObject);
    };

    const persistShellConfigOption = (
        scope,
        key,
        value,
        logEventName,
        logFields,
        keyBucket = null
    ) => {
        if (typeof state.transport?.setConfigOption !== "function") {
            return;
        }
        const writePromise = state.transport
            .setConfigOption(scope, key, value)
            .catch((error) => {
                if (typeof state.transport?.logEvent === "function") {
                    void state.transport
                        .logEvent(
                            "warn",
                            "ui",
                            logEventName,
                            { ...logFields, error: formatShellError(error) },
                            null
                        )
                        .catch(() => {});
                }
            })
            .finally(() => {
                pendingConfigWrites.delete(writePromise);
                keyBucket?.delete(writePromise);
            });
        pendingConfigWrites.add(writePromise);
        keyBucket?.add(writePromise);
    };

    const setTheme = (nextTheme) => {
        const normalized = nextTheme === "light" ? "light" : "dark";
        state.theme = normalized;
        if (documentObject.documentElement?.dataset) {
            documentObject.documentElement.dataset.theme = normalized;
        }
        settingsController?.setTheme(normalized);
        emit("theme:changed", { theme: normalized });
        renderTopBar({ includeTopBarItems: false });
    };

    const persistThemeOption = (nextTheme) => {
        const normalized = nextTheme === "light" ? "light" : "dark";
        setTheme(normalized);
        persistShellConfigOption(
            { kind: "module", name: "global" },
            "theme",
            normalized,
            "shell.theme_config_write_failed",
            { theme: normalized },
            pendingThemeWrites
        );
    };

    const toggleTheme = () => {
        const nextTheme = state.theme === "light" ? "dark" : "light";
        persistThemeOption(nextTheme);
    };

    const setWindowHeaderMode = (mode, headerOptions = {}) => {
        const normalized = mode === "auto" ? "auto" : "pinned";
        state.windowHeaderMode = normalized;
        workspaceStore.setHeaderVisibility(normalized);
        settingsController?.setWindowHeaderMode?.(normalized);
        if (headerOptions.persist !== false) {
            persistShellConfigOption(
                { kind: "module", name: "app" },
                "window_header_mode",
                normalized,
                "shell.header_mode_config_write_failed",
                { mode: normalized },
                pendingHeaderModeWrites
            );
        }
    };

    const hasPendingHeaderModeWrite = () => pendingHeaderModeWrites.size > 0;
    const hasPendingThemeWrite = () => pendingThemeWrites.size > 0;
    const flushPendingShellConfigWrites = async () => {
        if (pendingConfigWrites.size === 0) {
            return;
        }
        await Promise.allSettled([...pendingConfigWrites]);
    };

    const computeEffectivePolicy = (stageRect, activeTree) => {
        const activeWorkspace = workspaceStore.getActiveWorkspace();
        const viewportWidth =
            Number.isFinite(globalObject.innerWidth) && globalObject.innerWidth > 0
                ? globalObject.innerWidth
                : stageRect.width + RIBBON_DESKTOP_WIDTH_PX;
        const isCoarsePointer = cachedIsCoarsePointer;
        const isAndroid = state.windowState?.platform === "android";
        const isEditableFocused = isEditableTarget(documentObject.activeElement);

        let layoutExceedsBounds = false;
        const stageWidthPx = Math.max(
            0,
            Math.round(Number.isFinite(stageRect?.width) ? stageRect.width : 0)
        );
        const stageHeightPx = Math.max(
            0,
            Math.round(Number.isFinite(stageRect?.height) ? stageRect.height : 0)
        );
        if (activeTree && stageWidthPx > 0 && stageHeightPx > 0) {
            const gapPx = viewportWidth >= ULTRAWIDE_BREAKPOINT_PX ? 8 : 6;
            const innerWidth = Math.max(0, stageWidthPx - gapPx * 2);
            const innerHeight = Math.max(0, stageHeightPx - gapPx * 2);
            const requiredSize = computeSubtreeMinSize(activeTree, {
                gapPx,
                minSizeByWindowId: workspaceStore.getMinSizeMap(),
            });
            layoutExceedsBounds =
                requiredSize.width > innerWidth || requiredSize.height > innerHeight;
        }

        const policy = resolvePresentationPolicy(
            /** @type {any} */ ({
                baselineStageHeight,
                baselineStageWidth,
                headerVisibility: workspaceStore.getHeaderVisibility(),
                isAndroid,
                isCoarsePointer,
                isEditableFocused,
                layoutExceedsBounds,
                previousEffectiveMode,
                previousSoftKeyboardShrinkActive: softKeyboardShrinkActive,
                previousStageHeight: baselineStageHeight,
                previousStageWidth: baselineStageWidth,
                stageHeight: stageRect.height,
                stageWidth: stageRect.width,
                userLayoutMode: activeWorkspace?.layoutMode ?? "tiled",
                viewportWidth,
            })
        );

        previousEffectiveMode = policy.effectiveMode;
        const nextSoftKeyboardShrinkActive = Boolean(
            /** @type {{ softKeyboardShrinkActive?: boolean }} */ (policy).softKeyboardShrinkActive
        );
        softKeyboardShrinkActive = nextSoftKeyboardShrinkActive;
        if (!nextSoftKeyboardShrinkActive) {
            baselineStageWidth = stageRect.width;
            baselineStageHeight = stageRect.height;
        }
        latestPolicy = policy;
        return policy;
    };

    const runReconcilePass = (liveSplitOverride) => {
        if (!tilingStage || !topBar || !ribbonBar) {
            return;
        }
        const stageRect = getStageRect();
        if (liveSplitOverride !== null && latestPolicy !== null) {
            tilingStage.reconcile(stageRect, latestPolicy, liveSplitOverride);
            return;
        }
        const activeTree = liveSplitOverride ?? workspaceStore.getActiveWorkspace()?.root ?? null;
        const policy = computeEffectivePolicy(stageRect, activeTree);

        if (elements.appShell?.dataset) {
            elements.appShell.dataset.breakpoint = policy.breakpoint;
            elements.appShell.dataset.effectiveMode = policy.effectiveMode;
            elements.appShell.dataset.ribbonPlacement = policy.ribbonPlacement;
        }

        tilingStage.reconcile(stageRect, policy, liveSplitOverride);
        topBar.render({
            policy,
            theme: state.theme,
            windowState: state.windowState,
        });
        ribbonBar.render({
            ribbonActions: state.ribbonActions,
            ribbonBottomActions: state.ribbonBottomActions,
        });
        syncAppShellInert();
    };

    const reconcileShellView = (liveSplitOverride = null) => {
        if (state.disposed) {
            return;
        }
        if (reconciling) {
            pendingReconcile = true;
            return;
        }
        reconciling = true;
        try {
            runReconcilePass(liveSplitOverride);
            while (pendingReconcile && !state.disposed) {
                pendingReconcile = false;
                runReconcilePass(null);
            }
        } finally {
            reconciling = false;
        }
    };

    const renderTopBar = (renderOptions = {}) => {
        if (!topBar || state.disposed) {
            return;
        }
        const includeTopBarItems = renderOptions.includeTopBarItems !== false;
        if (latestPolicy === null) {
            reconcileShellView();
            if (includeTopBarItems) {
                topBar.renderStatusItems?.(state.topBarItems);
            }
            return;
        }
        topBar.render(
            includeTopBarItems
                ? {
                      policy: latestPolicy,
                      theme: state.theme,
                      topBarItems: state.topBarItems,
                      windowState: state.windowState,
                  }
                : {
                      policy: latestPolicy,
                      theme: state.theme,
                      windowState: state.windowState,
                  }
        );
    };

    const renderRibbon = () => {
        if (!ribbonBar || state.disposed) {
            return;
        }
        ribbonBar.render({
            ribbonActions: state.ribbonActions,
            ribbonBottomActions: state.ribbonBottomActions,
        });
        syncAppShellInert();
    };

    const spawnWindowByType = (typeId, spawnOptions = {}) => {
        const stageRect = getStageRect();
        const splitWidthMultiplier = latestPolicy?.splitWidthMultiplier ?? 1.0;
        const record = workspaceStore.spawnWindow(typeId, {
            ...spawnOptions,
            splitWidthMultiplier,
            stageRect,
        });
        if (!record) {
            notify("Workspace window capacity or split depth limit reached.", "warn");
            return null;
        }
        return record;
    };

    const launchWindowFromRibbon = (typeId) => {
        const stageRect = getStageRect();
        const splitWidthMultiplier = latestPolicy?.splitWidthMultiplier ?? 1.0;
        const record = workspaceStore.launchFromRibbon(typeId, {
            splitWidthMultiplier,
            stageRect,
        });
        if (!record) {
            notify("Workspace window capacity or split depth limit reached.", "warn");
            return null;
        }
        return record;
    };

    const ensureDefaultWindowOpen = () => {
        if (state.disposed || workspaceStore.getAllWindows().length > 0) {
            return;
        }
        const defaultType = workspaceStore.getDefaultWindowType();
        if (defaultType !== null) {
            spawnWindowByType(defaultType.typeId);
        }
    };

    const closeWindowById = async (windowId) => {
        if (closingWindowIds.has(windowId)) {
            return false;
        }
        const record = workspaceStore.getWindow(windowId);
        if (!record) {
            return false;
        }
        const initialEpoch = state.activeVaultEpoch;
        const shell = tilingStage?.getWindowShell(windowId) ?? null;
        closingWindowIds.add(windowId);
        try {
            if (shell) {
                const allowed = await shell.canClose();
                if (
                    !allowed ||
                    state.disposed ||
                    state.activeVaultEpoch !== initialEpoch ||
                    workspaceStore.getWindow(windowId) !== record ||
                    tilingStage?.getWindowShell(windowId) !== shell
                ) {
                    return false;
                }
            }
            const capturedState = shell?.captureCloseState?.() ?? null;
            const closed = workspaceStore.closeWindow(windowId, { capturedState });
            if (closed) {
                notify(`Closed "${record.title}".`, "info", () => {
                    if (workspaceStore.undoLastLayoutAction()) {
                        notify("Restored closed window.", "success");
                    }
                });
            }
            return closed;
        } finally {
            closingWindowIds.delete(windowId);
        }
    };

    const focusWindowById = (windowId) => {
        const focused = workspaceStore.focusWindow(windowId, { switchWorkspace: true });
        if (focused && !isModalOpen()) {
            tilingStage?.getWindowShell(windowId)?.focusTile?.();
        }
        return focused;
    };

    const openEntity = (entityId, blockId = null, openOptions = {}) => {
        const hostType = workspaceStore.findEntityHostWindowType();
        if (!hostType) {
            return false;
        }
        const openInNewWindow = Boolean(openOptions?.newWindow);
        let targetRecord = null;
        if (!openInNewWindow) {
            const activeWorkspace = workspaceStore.getActiveWorkspace();
            const focused = activeWorkspace?.focusedWindowId
                ? workspaceStore.getWindow(activeWorkspace.focusedWindowId)
                : null;
            if (focused?.typeId === hostType.typeId) {
                targetRecord = focused;
            } else {
                targetRecord =
                    workspaceStore
                        .getWorkspaceWindows(workspaceStore.getActiveWorkspaceId())
                        .find((entry) => entry.typeId === hostType.typeId) ??
                    workspaceStore.getAllWindows().find((entry) => entry.typeId === hostType.typeId) ??
                    null;
            }
        }
        if (targetRecord) {
            workspaceStore.focusWindow(targetRecord.windowId, { switchWorkspace: true });
        } else {
            targetRecord = spawnWindowByType(hostType.typeId, {
                placement: openOptions?.placement ?? "auto",
            });
        }
        if (!targetRecord) {
            return false;
        }
        const payload = {
            blockId: blockId ?? null,
            entityId,
            newWindow: openInNewWindow,
            windowId: targetRecord.windowId,
        };
        if (typeof hostType.onOpenEntity === "function") {
            try {
                hostType.onOpenEntity(payload);
            } catch (error) {
                logShellListenerError(state, "shell:open-entity", error);
            }
        }
        emit("shell:open-entity", payload);
        return true;
    };

    const openVaultFile = (relativePath, openOptions = {}) => {
        if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
            return false;
        }
        const hostType = workspaceStore.findVaultFileHostWindowType();
        if (!hostType) {
            return false;
        }
        const openInNewWindow = Boolean(openOptions?.newWindow);
        let targetRecord = null;
        if (!openInNewWindow) {
            const activeWorkspace = workspaceStore.getActiveWorkspace();
            const focused = activeWorkspace?.focusedWindowId
                ? workspaceStore.getWindow(activeWorkspace.focusedWindowId)
                : null;
            if (focused?.typeId === hostType.typeId) {
                targetRecord = focused;
            } else {
                targetRecord =
                    workspaceStore
                        .getWorkspaceWindows(workspaceStore.getActiveWorkspaceId())
                        .find((entry) => entry.typeId === hostType.typeId) ??
                    workspaceStore
                        .getAllWindows()
                        .find((entry) => entry.typeId === hostType.typeId) ??
                    null;
            }
        }
        if (targetRecord) {
            workspaceStore.focusWindow(targetRecord.windowId, { switchWorkspace: true });
        } else {
            targetRecord = spawnWindowByType(hostType.typeId, {
                placement: openOptions?.placement ?? "auto",
            });
        }
        if (!targetRecord) {
            return false;
        }
        const payload = {
            newWindow: openInNewWindow,
            relativePath: relativePath.trim(),
            windowId: targetRecord.windowId,
        };
        if (typeof hostType.onOpenVaultFile === "function") {
            try {
                hostType.onOpenVaultFile(payload);
            } catch (error) {
                logShellListenerError(state, "shell:open-vault-file", error);
            }
        }
        emit("shell:open-vault-file", payload);
        return true;
    };

    const splitFocusedWindow = (placement) => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (!focusedId) {
            return false;
        }
        const record = workspaceStore.getWindow(focusedId);
        const typeSpec = record ? workspaceStore.getWindowType(record.typeId) : null;
        if (!record || !typeSpec) {
            return false;
        }
        if (typeSpec.singleton) {
            notify(`${typeSpec.title} supports a single window only.`, "info");
            return false;
        }
        return spawnWindowByType(record.typeId, { placement, targetWindowId: record.windowId }) !== null;
    };

    const handleWindowAction = (action, windowId, payload) => {
        if (action === "close") {
            void closeWindowById(windowId);
            return;
        }
        if (action === "toggle-maximize") {
            workspaceStore.focusWindow(windowId);
            workspaceStore.toggleMaximizeMode();
            return;
        }
        if (action === "split-right" || action === "split-bottom") {
            const record = workspaceStore.getWindow(windowId);
            const typeSpec = record ? workspaceStore.getWindowType(record.typeId) : null;
            if (!record || !typeSpec) {
                return;
            }
            if (typeSpec.singleton) {
                notify(`${typeSpec.title} supports a single window only.`, "info");
                return;
            }
            spawnWindowByType(record.typeId, {
                placement: action === "split-right" ? "right" : "bottom",
                targetWindowId: windowId,
            });
            return;
        }
        if (action === "toggle-axis") {
            if (!workspaceStore.toggleSplitAxis(windowId)) {
                notify("Window needs a sibling split to flip direction.", "info");
            }
            return;
        }
        if (action === "move-workspace" && Number.isSafeInteger(payload)) {
            const moved = workspaceStore.moveWindowToWorkspace(windowId, /** @type {number} */ (payload), {
                follow: false,
                stageRect: getStageRect(),
            });
            if (moved) {
                notify(`Moved window to workspace ${payload}.`, "info");
            }
        }
    };

    const handleRenameWorkspace = (workspaceId, currentLabel) => {
        void overlayController
            .showPrompt({
                confirmLabel: "Save",
                defaultValue: currentLabel ?? "",
                label: "Workspace label",
                placeholder: "Leave empty to clear",
                title: `Rename workspace ${workspaceId}`,
            })
            .then((nextLabel) => {
                if (nextLabel !== null && !state.disposed) {
                    workspaceStore.renameWorkspace(workspaceId, nextLabel);
                }
            });
    };

    topBar = createTopBar({
        container: elements.topBar,
        documentObject,
        onExpandWorkspaces: () => workspaceStore.expandWorkspaces(),
        onOpenFastSwitcher: () => fastSwitcher?.open({ initialScope: "workspace" }),
        onOpenShortcuts: openShortcutsModal,
        onRenameWorkspace: handleRenameWorkspace,
        onSwitchWorkspace: (workspaceId) => workspaceStore.switchWorkspace(workspaceId),
        onToggleHeaderVisibility: () => {
            const nextMode = workspaceStore.getHeaderVisibility() === "pinned" ? "auto" : "pinned";
            setWindowHeaderMode(nextMode, { persist: true });
        },
        onToggleMaximizeMode: () => workspaceStore.toggleMaximizeMode(),
        onToggleTheme: toggleTheme,
        store: workspaceStore,
    });

    ribbonBar = createRibbonBar({
        container: elements.ribbon,
        documentObject,
        onBalanceSplits: () => {
            if (workspaceStore.balanceWorkspace()) {
                notify("Balanced all split ratios to 50/50.", "info");
            }
        },
        onLaunchPlugin: launchWindowFromRibbon,
        onOpenFastSwitcher: () => fastSwitcher?.open({ initialScope: "workspace" }),
        store: workspaceStore,
    });

    tilingStage = createTilingStage({
        container: elements.stage,
        documentObject,
        globalObject,
        onFocusWindow: (windowId) => workspaceStore.focusWindow(windowId, { switchWorkspace: false }),
        onKeyboardResizeSplit: (splitId, delta) => {
            const activeWorkspace = workspaceStore.getActiveWorkspace();
            const splitNode = findSplitNode(activeWorkspace?.root ?? null, splitId);
            if (splitNode) {
                workspaceStore.setSplitRatio(
                    workspaceStore.getActiveWorkspaceId(),
                    splitId,
                    splitNode.ratio + delta
                );
            }
        },
        onResetSplitRatio: (splitId) =>
            workspaceStore.setSplitRatio(workspaceStore.getActiveWorkspaceId(), splitId, 0.5),
        onSpawnType: (typeId) => launchWindowFromRibbon(typeId),
        onStartDrawerResize: (event, windowId, side) =>
            dragController?.startDrawerResize(event, windowId, side),
        onStartGutterResize: (event, gutter) => dragController?.startGutterResize(event, gutter),
        onStartWindowDrag: (event, windowId) => dragController?.startWindowDrag(event, windowId),
        onWindowAction: handleWindowAction,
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
        onCommitDrawerWidth: (windowId, side, sizePx) => {
            workspaceStore.updateWindowDrawerState(
                windowId,
                side === "left"
                    ? { leftWidthPx: sizePx }
                    : side === "right"
                      ? { rightWidthPx: sizePx }
                      : { bottomHeightPx: sizePx }
            );
        },
        onCommitSplitRatio: (splitId, ratio, workspaceId = workspaceStore.getActiveWorkspaceId()) => {
            workspaceStore.setSplitRatio(workspaceId, splitId, ratio);
        },
        onDropWindow: (sourceWindowId, target) => {
            const changed = workspaceStore.moveOrSwapWindow(sourceWindowId, target, {
                follow: false,
                stageRect: getStageRect(),
            });
            if (changed && target.kind === "workspace") {
                notify(`Moved window to workspace ${target.workspaceId}.`, "info");
            }
        },
        onLiveSplitRatio: (splitId, ratio, workspaceId = workspaceStore.getActiveWorkspaceId()) => {
            if (workspaceId !== workspaceStore.getActiveWorkspaceId()) {
                return;
            }
            const root = workspaceStore.getWorkspace(workspaceId)?.root ?? null;
            if (root) {
                reconcileShellView(setSplitRatio(root, splitId, ratio));
            }
        },
        onUpdateDropPreview: (target) => tilingStage.setDropPreview(target),
        store: workspaceStore,
    });

    fastSwitcher = createFastSwitcher({
        documentObject,
        onCloseWindow: (windowId) => {
            void closeWindowById(windowId);
        },
        onFocusWindow: focusWindowById,
        onMoveWindowToNextWorkspace: (windowId) => {
            const record = workspaceStore.getWindow(windowId);
            if (!record) {
                return;
            }
            const nextWorkspace = (record.workspaceId % workspaceStore.getVisibleWorkspaceCount()) + 1;
            workspaceStore.moveWindowToWorkspace(windowId, nextWorkspace, {
                follow: false,
                stageRect: getStageRect(),
            });
        },
        onOpenStateChange: syncAppShellInert,
        onSpawnType: launchWindowFromRibbon,
        store: workspaceStore,
    });

    const shortcutsBinding = bindTileShortcuts({
        actions: {
            balanceSplits: () => {
                if (workspaceStore.balanceWorkspace()) {
                    notify("Balanced all split ratios to 50/50.", "info");
                }
            },
            closeFocused: () => {
                const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
                if (focusedId) {
                    void closeWindowById(focusedId);
                }
            },
            focusNeighbor: (direction) =>
                workspaceStore.focusSpatialNeighbor(direction, getStageRect()),
            handleEscape: () => {
                if (fastSwitcher.isOpen()) {
                    fastSwitcher.close();
                    return true;
                }
                if (shortcutsModal.isOpen()) {
                    closeShortcutsModal();
                    return true;
                }
                if (tilingStage?.isActionMenuOpen?.()) {
                    tilingStage.closeActionMenu();
                    return true;
                }
                if (!isModalOpen()) {
                    const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
                    if (focusedId && tilingStage.getWindowShell(focusedId)?.closeOverlayDrawers()) {
                        return true;
                    }
                }
                return false;
            },
            moveFocusedToWorkspace: (workspaceId) => {
                const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
                if (!focusedId) {
                    return;
                }
                if (
                    workspaceStore.moveWindowToWorkspace(focusedId, workspaceId, {
                        follow: false,
                        stageRect: getStageRect(),
                    })
                ) {
                    notify(`Moved window to workspace ${workspaceId}.`, "info");
                }
            },
            openFastSwitcher: () => fastSwitcher.open({ initialScope: "workspace" }),
            openShortcuts: openShortcutsModal,
            splitFocused: splitFocusedWindow,
            swapNeighbor: (direction) =>
                workspaceStore.swapSpatialNeighbor(direction, getStageRect()),
            switchWorkspace: (workspaceId) => workspaceStore.switchWorkspace(workspaceId),
            toggleFocusedDrawer: (side) => {
                const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
                if (focusedId) {
                    tilingStage.getWindowShell(focusedId)?.toggleDrawer(side);
                }
            },
            toggleHeaderVisibility: () => {
                const nextMode =
                    workspaceStore.getHeaderVisibility() === "pinned" ? "auto" : "pinned";
                setWindowHeaderMode(nextMode, { persist: true });
            },
            toggleMaximizeMode: () => workspaceStore.toggleMaximizeMode(),
            toggleSplitAxis: () => {
                const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
                if (focusedId && !workspaceStore.toggleSplitAxis(focusedId)) {
                    notify("Window needs a sibling split to flip direction.", "info");
                }
            },
            undoLayout: () => {
                if (workspaceStore.undoLastLayoutAction()) {
                    notify("Undid last tiling change.", "success");
                }
            },
        },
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
            cachedStageRect = null;
            topBar?.syncWindowControls(state.windowState);
            reconcileShellView();
        },
        state,
    });

    const vaultLifecycle = createShellVaultLifecycle({
        emitAsync,
        flushPendingShellConfigWrites,
        getEventController: () => eventController,
        getPluginManager: () => pluginManager,
        getSessionStateController: () => sessionStateController,
        getSettingsController: () => settingsController,
        getTilingStage: () => tilingStage,
        getVaultController: () => vaultController,
        notify,
        state,
    });

    settingsController = createShellSettingsController({
        addListener,
        documentObject,
        elements,
        isOverlayModalOpen: () => overlayController.isModalOpen(),
        onConfirmAction: (spec) => overlayController.showConfirm(spec),
        onFileHandlersChanged: (handlers) => emit("file-handlers:changed", { handlers }),
        onModalStateChange: syncAppShellInert,
        onNotify: notify,
        onPluginsChanged: async (updatedPlugins) => {
            const capturedTransitionGeneration = state.vaultTransitionGeneration ?? 0;
            const capturedVaultEpoch = state.activeVaultEpoch;
            const isStale = () =>
                isStaleVaultTransition(state, capturedTransitionGeneration) ||
                state.activeVaultEpoch !== capturedVaultEpoch;
            const plugins = Array.isArray(updatedPlugins)
                ? updatedPlugins
                : await settingsController.refreshPluginsList();
            if (isStale()) {
                return;
            }
            await pluginManager.reconcileUiPlugins(plugins);
            if (isStale()) {
                return;
            }
            await settingsController.refreshFileHandlers();
            if (isStale()) {
                return;
            }
            emit("plugins:changed", { plugins });
        },
        onResetWorkspaceState: vaultLifecycle.handleResetWorkspaceState,
        onRestoreWorkspaceStateChange: vaultLifecycle.handleRestoreWorkspaceStateChange,
        onThemeChange: persistThemeOption,
        onWindowFrameChange: windowChrome.handleWindowFrameChange,
        onWindowHeaderModeChange: (nextMode) => setWindowHeaderMode(nextMode, { persist: true }),
    });

    sessionStateController = createShellSessionStateController({
        debounceMs: options.sessionStateDebounceMs,
        emit,
        ensureDefaultWindowOpen,
        reconcileShellView,
        settingsController,
        state,
        workspaceStore,
    });

    let lastEmittedFocusedWorkspaceId = workspaceStore.getActiveWorkspaceId();
    let lastEmittedFocusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;

    const unsubscribeStore = workspaceStore.subscribe(({ reason }) => {
        if (
            reason === "workspace" ||
            reason === "mode" ||
            reason === "window-opened" ||
            reason === "window-closed" ||
            reason === "plugin-unloaded" ||
            reason === "undo" ||
            reason === "hydrate" ||
            reason === "reset" ||
            reason === "layout"
        ) {
            dragController?.cancel();
            externalFileDrop?.clearHighlight();
        }
        if (reason === "workspace" || reason === "reset" || reason === "hydrate") {
            overlayController.closePopover();
        }
        if (
            reason === "window-closed" ||
            reason === "plugin-unloaded" ||
            reason === "reset" ||
            reason === "hydrate"
        ) {
            for (const pendingId of [...closingWindowIds]) {
                if (!workspaceStore.getWindow(pendingId)) {
                    closingWindowIds.delete(pendingId);
                }
            }
        }
        reconcileShellView();
        if (
            reason === "layout" ||
            reason === "workspace" ||
            reason === "window-opened" ||
            reason === "window-closed" ||
            reason === "mode" ||
            reason === "undo" ||
            reason === "window-meta"
        ) {
            sessionStateController?.markShellDirty();
        }
        const nextWorkspaceId = workspaceStore.getActiveWorkspaceId();
        const nextFocusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (
            nextWorkspaceId !== lastEmittedFocusedWorkspaceId ||
            nextFocusedWindowId !== lastEmittedFocusedWindowId
        ) {
            lastEmittedFocusedWorkspaceId = nextWorkspaceId;
            lastEmittedFocusedWindowId = nextFocusedWindowId;
            if (nextFocusedWindowId !== null && !isModalOpen()) {
                tilingStage?.getWindowShell(nextFocusedWindowId)?.focusTile?.();
            }
            emit("window:focused", {
                windowId: nextFocusedWindowId,
                workspaceId: nextWorkspaceId,
            });
        }
    });
    disposers.push(
        unsubscribeStore,
        on("config:changed", () => renderRibbon())
    );

    vaultController = createVaultViewController({
        addListener,
        contextMenu,
        documentObject,
        elements,
        globalObject,
        onBeforeVaultChange: vaultLifecycle.flushSessionStateBeforeVaultChange,
        onCopyText: copyText,
        onLanguageChange: (languageCode) => {
            persistShellConfigOption(
                { kind: "module", name: "global" },
                "language",
                languageCode,
                "shell.language_config_write_failed",
                { language: languageCode }
            );
            notify("Language selection saved (placeholder).", "info");
        },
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
        isModalOpen,
        resolveWindowAtPoint: (clientX, clientY, getCachedStageClientRect) =>
            tilingStage.resolveWindowAtPoint(clientX, clientY, getCachedStageClientRect),
    });

    pluginManager = createShellPluginManager({
        autoSaveDebounceMs: options.autoSaveDebounceMs,
        closeWindowById,
        contextMenu,
        copyText,
        dispatchSandboxShortcut: (shortcut) => shortcutsBinding.dispatchSyntheticKeyDown(shortcut),
        documentObject,
        elements,
        emit,
        ensureDefaultWindowOpen,
        fetchPluginAssetText: options.fetchPluginAssetText,
        focusWindowById,
        focusWindowFromSandbox: (windowId) => tilingStage.focusFromSandbox(windowId),
        getFocusedPluginId: () => {
            const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            return focusedId ? (workspaceStore.getWindow(focusedId)?.pluginId ?? null) : null;
        },
        getWindowShell: (windowId) => tilingStage.getWindowShell(windowId),
        globalObject,
        importPluginModule,
        isModalOpen,
        isPluginSettingsTabActive: (pluginId) =>
            settingsController?.getActiveSectionPluginId?.() === pluginId,
        notify,
        on,
        onSandboxIframeMounted: options.onSandboxIframeMounted,
        openEntity,
        openVaultFile,
        openVaultPath: vaultLifecycle.openVaultPath,
        overlayController,
        reconcileShellView,
        registerWindowIframe: (windowId, iframeElement) =>
            tilingStage.registerWindowIframe(windowId, iframeElement),
        renderRibbon,
        renderTopBar,
        sessionStateController,
        setTheme,
        settingsController,
        spawnWindowByType,
        state,
        toggleTheme,
        triggerRebuildIndex: vaultLifecycle.triggerRebuildIndex,
        vaultController,
        workspaceStore,
    });

    eventController = createShellEventController({
        emit,
        emitAsync,
        hasPendingHeaderModeWrite,
        notify,
        pluginManager,
        refreshWindowState: windowChrome.refreshWindowState,
        sessionStateController,
        setTheme: (nextTheme) => {
            if (!hasPendingThemeWrite()) {
                setTheme(nextTheme);
            }
        },
        setWindowHeaderMode,
        settingsController,
        state,
        vaultController,
    });

    bindViewportObservers({
        addListener,
        disposers,
        globalObject,
        isDisposed: () => state.disposed,
        onCoarsePointerChange: (isCoarse) => {
            cachedIsCoarsePointer = Boolean(isCoarse);
        },
        onReconcile: () => reconcileShellView(),
        onStageRectChange: (nextRect) => {
            cachedStageRect = nextRect;
        },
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
    });

    bindShellChromeListeners({
        addListener,
        elements,
        onRequestCloseWindow: vaultLifecycle.flushAndCloseWindow,
        state,
        syncWindowChrome: windowChrome.syncWindowChrome,
    });

    windowChrome.syncWindowChrome();
    reconcileShellView();

    const hostDeps = {
        contextMenu,
        disposers,
        dragController,
        elements,
        eventController,
        externalFileDrop,
        fastSwitcher,
        notify,
        overlayController,
        pluginManager,
        reconcileShellView,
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
        dispose: () => disposeShellHost(hostDeps),
        elements,
        setBackendUnavailable(error) {
            notify(formatShellError(error), "error");
        },
        workspaceStore,
    };
}

function bindLifecycleUnloadListeners(context) {
    const {
        addListener,
        disposers,
        documentObject,
        globalObject,
        idleMemoryTrimDelayMs,
        pluginManager,
        sessionStateController,
        state,
    } = context;
    const delayMs =
        Number.isFinite(idleMemoryTrimDelayMs) && idleMemoryTrimDelayMs >= 0
            ? idleMemoryTrimDelayMs
            : DEFAULT_IDLE_MEMORY_TRIM_DELAY_MS;
    let idleMemoryTrimTimer = null;

    const clearIdleMemoryTrimTimer = () => {
        if (idleMemoryTrimTimer !== null) {
            clearTimeout(idleMemoryTrimTimer);
            idleMemoryTrimTimer = null;
        }
    };

    const scheduleIdleMemoryTrim = () => {
        clearIdleMemoryTrimTimer();
        if (documentObject.visibilityState !== "hidden") {
            return;
        }
        idleMemoryTrimTimer = setTimeout(() => {
            idleMemoryTrimTimer = null;
            if (documentObject.visibilityState === "hidden") {
                pluginManager.trimLazyPluginRuntimes();
                if (typeof state.transport?.trimMemory === "function") {
                    void state.transport.trimMemory().catch(() => {});
                }
            }
        }, delayMs);
    };

    addListener(documentObject, "visibilitychange", () => {
        if (documentObject.visibilityState === "hidden") {
            void sessionStateController.flush({ immediate: true });
            scheduleIdleMemoryTrim();
        } else {
            clearIdleMemoryTrimTimer();
        }
    });
    addListener(globalObject, "pagehide", () => {
        void sessionStateController.flush({ immediate: true, keepalive: true });
    });
    addListener(globalObject, "beforeunload", () => {
        void sessionStateController.flush({ immediate: true, keepalive: true });
    });

    bindGlobalUiErrorHandlers(addListener, globalObject, state);
    disposers.push(clearIdleMemoryTrimTimer);
}

/**
 * Attaches rate-limited global `error` and `unhandledrejection` listeners on `globalObject` so
 * uncaught UI exceptions reach the diagnostic log stream without causing recursive logging loops.
 * @param {(target: any, eventName: string, handler: Function, useCapture?: boolean) => void} addListener Scoped listener helper.
 * @param {StratomiconGlobalObject} globalObject Host window/global object.
 * @param {ShellHostState} state Shared shell host state.
 */
function bindGlobalUiErrorHandlers(addListener, globalObject, state) {
    const MAX_UI_ERRORS_PER_SECOND = 10;
    let windowSecond = 0;
    let windowCount = 0;
    let reentrant = false;

    const recordGlobalError = (eventName, fields, message) => {
        if (state.disposed || reentrant || typeof state.transport?.logEvent !== "function") {
            return;
        }
        const nowSecond = Math.floor(Date.now() / 1000);
        if (nowSecond !== windowSecond) {
            windowSecond = nowSecond;
            windowCount = 0;
        }
        if (windowCount >= MAX_UI_ERRORS_PER_SECOND) {
            return;
        }
        windowCount += 1;
        reentrant = true;
        try {
            void state.transport
                .logEvent("error", "ui", eventName, fields, message)
                .catch(() => {});
        } finally {
            reentrant = false;
        }
    };

    addListener(globalObject, "error", (errorEvent) => {
        const rawFilename = typeof errorEvent?.filename === "string" ? errorEvent.filename : "";
        const basename = rawFilename.split(/[/?#\\]/).filter(Boolean).pop() ?? "";
        /** @type {Record<string, unknown>} */
        const fields = {};
        if (basename.length > 0) {
            fields.source = basename.slice(0, 64);
        }
        if (Number.isFinite(errorEvent?.lineno) && errorEvent.lineno > 0) {
            fields.line = errorEvent.lineno;
        }
        if (Number.isFinite(errorEvent?.colno) && errorEvent.colno > 0) {
            fields.col = errorEvent.colno;
        }
        const message =
            typeof errorEvent?.message === "string" && errorEvent.message.trim().length > 0
                ? errorEvent.message.trim().slice(0, 320)
                : formatShellError(errorEvent?.error);
        recordGlobalError("ui.unhandled_error", fields, message);
    });

    addListener(globalObject, "unhandledrejection", (rejectionEvent) => {
        const reason = rejectionEvent?.reason;
        const message =
            reason instanceof Error && typeof reason.message === "string" && reason.message.length > 0
                ? reason.message.trim().slice(0, 320)
                : typeof reason === "string" && reason.trim().length > 0
                  ? reason.trim().slice(0, 320)
                  : "Unhandled promise rejection.";
        /** @type {Record<string, unknown>} */
        const fields = {};
        if (reason && typeof reason === "object" && typeof reason.code === "string") {
            fields.code = reason.code.slice(0, 64);
        }
        recordGlobalError("ui.unhandled_rejection", fields, message);
    });
}

function bindViewportObservers(context) {
    const {
        addListener,
        disposers,
        globalObject,
        isDisposed,
        onCoarsePointerChange,
        onReconcile,
        onStageRectChange,
        stageElement,
    } = context;
    /** @type {number | null} */
    let pendingFrameId = null;
    let observerDisposed = false;

    const cancelScheduledReconcile = () => {
        observerDisposed = true;
        if (pendingFrameId !== null) {
            if (typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(pendingFrameId);
            }
            pendingFrameId = null;
        }
    };
    disposers.push(cancelScheduledReconcile);

    const scheduleReconcile = () => {
        if (observerDisposed || isDisposed?.()) {
            return;
        }
        if (typeof globalObject?.requestAnimationFrame !== "function") {
            onReconcile();
            return;
        }
        if (pendingFrameId !== null) {
            return;
        }
        pendingFrameId = globalObject.requestAnimationFrame(() => {
            pendingFrameId = null;
            if (!observerDisposed && !isDisposed?.()) {
                onReconcile();
            }
        });
    };

    addListener(globalObject, "resize", () => {
        onStageRectChange?.(null);
        scheduleReconcile();
    });

    const ResizeObserverCtor = globalObject?.ResizeObserver;
    if (typeof ResizeObserverCtor === "function" && stageElement) {
        try {
            const observer = new ResizeObserverCtor((entries) => {
                const lastEntry =
                    Array.isArray(entries) && entries.length > 0
                        ? entries[entries.length - 1]
                        : null;
                const contentRect = lastEntry?.contentRect ?? null;
                if (
                    contentRect &&
                    Number.isFinite(contentRect.width) &&
                    Number.isFinite(contentRect.height) &&
                    contentRect.width > 0 &&
                    contentRect.height > 0
                ) {
                    onStageRectChange?.({
                        height: contentRect.height,
                        width: contentRect.width,
                        x: 0,
                        y: 0,
                    });
                } else {
                    onStageRectChange?.(null);
                }
                scheduleReconcile();
            });
            observer.observe(stageElement);
            disposers.push(() => observer.disconnect());
        } catch {
            // Ignore ResizeObserver restrictions in minimal environments.
        }
    }

    if (typeof globalObject?.matchMedia === "function") {
        const mediaQuery = globalObject.matchMedia("(pointer: coarse)");
        onCoarsePointerChange?.(mediaQuery?.matches === true);
        if (mediaQuery && typeof mediaQuery.addEventListener === "function") {
            const handleMediaChange = (event) => {
                onCoarsePointerChange?.(
                    typeof event?.matches === "boolean"
                        ? event.matches
                        : mediaQuery.matches === true
                );
                scheduleReconcile();
            };
            mediaQuery.addEventListener("change", handleMediaChange);
            disposers.push(() => mediaQuery.removeEventListener("change", handleMediaChange));
        }
    }
}

async function bootstrapShellHost(hostDeps, transport) {
    const {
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

    state.transport = transport;
    settingsController.setTransport(transport);
    vaultController.setTransport(transport);

    const runtime = await transport.getRuntimeStatus();
    if (state.disposed) {
        return;
    }
    state.lastCoreEventSeq = Number.isFinite(runtime.eventSeq) ? runtime.eventSeq : 0;
    state.activeVaultEpoch = Number.isFinite(runtime.vaultEpoch) ? runtime.vaultEpoch : 0;
    vaultController.setCoreVersion(runtime.coreVersion);
    settingsController.setExternalPluginsPath(
        runtime.externalPluginsPath ??
            (runtime.vaultState === "open" ? deriveExternalPluginsPath(runtime.vaultPath) : null)
    );

    const [, , config, plugins] = await Promise.all([
        windowChrome.refreshWindowState(),
        windowChrome.refreshPlatformCapabilities(),
        fetchOptionalBootstrapConfig(transport),
        settingsController.refreshPluginsList(),
    ]);
    if (state.disposed) {
        return;
    }
    if (config !== null) {
        eventController.applyConfigSnapshotToShell(config);
    }

    await pluginManager.loadUiPlugins(plugins, { skipDefaultWindow: true });
    if (state.disposed) {
        return;
    }

    const alreadyOpenVaultPath =
        runtime.vaultState === "open" &&
        typeof runtime.vaultPath === "string" &&
        runtime.vaultPath.trim().length > 0
            ? runtime.vaultPath.trim()
            : null;
    let startupTarget = null;
    let openedVault = null;
    if (alreadyOpenVaultPath !== null) {
        await Promise.all([
            vaultController.refreshVaults(),
            settingsController.refreshFileHandlers(),
        ]);
        if (state.disposed) {
            return;
        }
        try {
            openedVault = await eventController.hydrateOpenVaultSnapshot(
                alreadyOpenVaultPath,
                null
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
        }
    } else {
        startupTarget = await resolveStartupVaultTarget(runtime, vaultController);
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
        vaultController.openVaultManager();
        reconcileShellView();
        if (startupTarget === null && alreadyOpenVaultPath === null) {
            notify("No vault selected. Create a new vault or open an existing folder.", "info");
        }
    }
    await settingsController.refreshServerStatus();
    if (state.disposed) {
        return;
    }
    subscribeTransportStreams(hostDeps, transport);
}

function createShellEventBus(state) {
    const emit = (eventName, payload) => {
        const listeners = state.eventListeners.get(eventName);
        if (!listeners || listeners.size === 0) {
            return;
        }
        for (const handler of [...listeners]) {
            try {
                handler(payload);
            } catch (error) {
                logShellListenerError(state, eventName, error);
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
                logShellListenerError(state, eventName, outcome.reason);
            }
        }
    };

    const on = (eventName, handler) => {
        if (typeof eventName !== "string" || eventName.length === 0 || typeof handler !== "function") {
            return () => {};
        }
        if (!state.eventListeners.has(eventName)) {
            state.eventListeners.set(eventName, new Set());
        }
        const bucket = state.eventListeners.get(eventName);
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

function disposeShellHost(hostDeps) {
    const {
        contextMenu,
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

    if (typeof state.coreEventUnsubscribe === "function") {
        state.coreEventUnsubscribe();
        state.coreEventUnsubscribe = null;
    }
    if (typeof state.externalFileDropUnsubscribe === "function") {
        state.externalFileDropUnsubscribe();
        state.externalFileDropUnsubscribe = null;
    }
    if (typeof state.windowCloseRequestedUnsubscribe === "function") {
        state.windowCloseRequestedUnsubscribe();
        state.windowCloseRequestedUnsubscribe = null;
    }
    if (typeof state.windowStateChangedUnsubscribe === "function") {
        state.windowStateChangedUnsubscribe();
        state.windowStateChangedUnsubscribe = null;
    }
    externalFileDrop.clearHighlight();
    sessionStateController.dispose();
    dragController.dispose();
    fastSwitcher.dispose();
    shortcutsModal.dispose();
    toastController.dispose();
    vaultController.dispose();
    settingsController.dispose();
    settingsController.setTransport(null);
    pluginManager.unloadAllPlugins();
    tilingStage.dispose();
    topBar.dispose();
    ribbonBar.dispose();
    overlayController.dispose();
    contextMenu.dispose();
    if (hostDeps.elements.appShell) {
        hostDeps.elements.appShell.inert = false;
    }
    state.transport = null;
    state.eventListeners.clear();
    for (const disposeListener of disposers) {
        disposeListener();
    }
    disposers.length = 0;
}

function fallbackStageRect(globalObject) {
    const width =
        Number.isFinite(globalObject?.innerWidth) && globalObject.innerWidth > RIBBON_DESKTOP_WIDTH_PX
            ? globalObject.innerWidth - RIBBON_DESKTOP_WIDTH_PX
            : FALLBACK_STAGE_WIDTH_PX;
    const height =
        Number.isFinite(globalObject?.innerHeight) && globalObject.innerHeight > TOPBAR_HEIGHT_PX
            ? globalObject.innerHeight - TOPBAR_HEIGHT_PX
            : FALLBACK_STAGE_HEIGHT_PX;
    return { height, width, x: 0, y: 0 };
}

async function fetchOptionalBootstrapConfig(transport) {
    if (typeof transport?.getConfig !== "function") {
        return null;
    }
    try {
        return await transport.getConfig();
    } catch {
        // Preserve default shell preferences when config endpoint is unavailable.
        return null;
    }
}

function isEditableTarget(target) {
    if (!target || typeof target !== "object") {
        return false;
    }
    const element = /** @type {HTMLElement} */ (target);
    const tag = element.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        return true;
    }
    return Boolean(element.isContentEditable);
}

function measureStageElementRect(stageElement) {
    if (stageElement && typeof stageElement.getBoundingClientRect === "function") {
        const rect = stageElement.getBoundingClientRect();
        if (
            Number.isFinite(rect?.width) &&
            Number.isFinite(rect?.height) &&
            rect.width > 0 &&
            rect.height > 0
        ) {
            return { height: rect.height, width: rect.width, x: 0, y: 0 };
        }
    }
    return null;
}

function subscribeTransportStreams(hostDeps, transport) {
    const { eventController, externalFileDrop, state, vaultLifecycle, windowChrome } = hostDeps;
    if (typeof transport.subscribeEvents === "function") {
        if (typeof state.coreEventUnsubscribe === "function") {
            state.coreEventUnsubscribe();
        }
        state.coreEventUnsubscribe = transport.subscribeEvents(
            (envelope) => eventController.handleCoreEvent(envelope),
            { since: state.lastCoreEventSeq }
        );
    }
    if (typeof transport.subscribeExternalFileDrop === "function") {
        if (typeof state.externalFileDropUnsubscribe === "function") {
            state.externalFileDropUnsubscribe();
        }
        state.externalFileDropUnsubscribe = transport.subscribeExternalFileDrop((dropEvent) =>
            externalFileDrop.handleEvent(dropEvent)
        );
    }
    if (typeof transport.subscribeWindowCloseRequested === "function") {
        if (typeof state.windowCloseRequestedUnsubscribe === "function") {
            state.windowCloseRequestedUnsubscribe();
        }
        state.windowCloseRequestedUnsubscribe = transport.subscribeWindowCloseRequested(() => {
            void vaultLifecycle.flushAndCloseWindow();
        });
    }
    if (typeof transport.subscribeWindowStateChanged === "function") {
        if (typeof state.windowStateChangedUnsubscribe === "function") {
            state.windowStateChangedUnsubscribe();
        }
        state.windowStateChangedUnsubscribe = transport.subscribeWindowStateChanged(
            (nextWindowState) => {
                if (state.disposed || !nextWindowState) {
                    return;
                }
                state.windowState = nextWindowState;
                windowChrome.syncWindowChrome();
            }
        );
    }
    if (typeof transport.logEvent === "function") {
        void transport
            .logEvent("info", "ui", "shell.bootstrap", { transport: transport.kind }, null)
            .catch(() => {});
    }
}
