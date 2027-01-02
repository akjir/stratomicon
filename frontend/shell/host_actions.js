// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tile App Shell window actions (spawn, close, focus, split, duplicate, resize, move, rename,
 * presets, workspace context menu, shortcuts), appearance/i18n preference management, entity-blind
 * routing (`openEntity`, `openVaultFile`), plugin reload, and tracked settings persistence.
 */

import { translateUi } from "../shared/i18n.js";
import { findSplitNode, setSplitRatio } from "../tiling/bsp_tree.js";
import { logShellListenerError } from "./chrome_bindings.js";
import {
    buildShellShortcutActions,
    buildWorkspaceContextMenuItems,
    registerBuiltInShellCommands,
} from "./command_registry.js";
import {
    normalizeContextMenuTrigger,
    resolveContextMenuItemsWithRegistry,
} from "./context_menu_resolver.js";
import { recordPendingFocusTrace } from "./diagnostics.js";
import {
    createShellAppearanceController,
    formatShellError,
    isStaleVaultTransition,
} from "./dom.js";
import { createShellFileRouter, resolveOrSpawnHostWindow } from "./file_routing.js";
import { createShellLinkRouter } from "./link_routing.js";

/**
 * Creates the Tile App Shell action, routing, appearance, command, shortcut, and config handlers.
 * @param {{ clipboardController?: ShellClipboardController | null, closeShortcutsModal: () => void, commandRegistry?: ShellCommandRegistry | null, contextMenu?: ContextMenuController | null, documentObject: Document, elements?: Record<string, any> | null, emit: (eventName: string, payload?: unknown) => void, ensureColorSchemeObserver?: () => MediaQueryList | null, focusBreaker?: { shouldAllowFocusSwitch: (detail: { currentWindowId: string | null, targetWindowId: string | null, trigger: string }) => boolean } | null, getFastSwitcher: () => any, getLatestPolicy: () => TilePresentationPolicy | null, getPluginManager: () => ShellPluginManager | null, getPresentationController?: () => any, getSettingsController: () => ShellSettingsController | null, getStageRect: () => TileRect, getTilingStage: () => any, getVaultController?: () => ShellVaultController | null, globalObject?: StratomiconGlobalObject, isModalOpen: () => boolean, isShortcutsModalOpen: () => boolean, notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void, openShortcutsModal: () => void, overlayController: any, rebuildIndex?: (() => Promise<unknown> | void) | null, reconcileShellView: (liveSplitOverride?: any) => void, renderRibbon?: (() => void) | null, renderTopBar: (renderOptions?: { includeTopBarItems?: boolean }) => void, state: ShellHostState, workspaceStore: TileWorkspaceStore }} context Action dependencies.
 */
export function createShellHostActions(context) {
    const {
        clipboardController = null,
        closeShortcutsModal,
        commandRegistry = null,
        contextMenu = null,
        documentObject,
        elements = null,
        emit,
        ensureColorSchemeObserver = null,
        focusBreaker = null,
        getFastSwitcher,
        getLatestPolicy,
        getPluginManager,
        getPresentationController = null,
        getSettingsController,
        getStageRect,
        getTilingStage,
        getVaultController = null,
        globalObject = globalThis,
        isModalOpen,
        isShortcutsModalOpen,
        notify,
        openShortcutsModal,
        overlayController,
        rebuildIndex = null,
        reconcileShellView,
        renderRibbon = null,
        renderTopBar,
        state,
        workspaceStore,
    } = context;

    /** @type {Set<string>} */
    const closingWindowIds = new Set();

    const commitActiveEntity = (nextEntity) => {
        const previous = state.activeEntity ?? null;
        const unchanged =
            (previous === null && nextEntity === null) ||
            (previous !== null &&
                nextEntity !== null &&
                previous.entityId === nextEntity.entityId &&
                previous.relativePath === nextEntity.relativePath &&
                previous.title === nextEntity.title &&
                previous.windowId === nextEntity.windowId);
        if (unchanged) {
            return;
        }
        state.activeEntity = nextEntity;
        emit("shell:active-entity-changed", nextEntity ? Object.freeze({ ...nextEntity }) : null);
    };

    const resolveFallbackActiveEntity = () => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (focusedId !== null && state.windowActiveEntities.has(focusedId)) {
            return state.windowActiveEntities.get(focusedId) ?? null;
        }
        const activeWorkspaceId = workspaceStore.getActiveWorkspaceId();
        for (const win of workspaceStore.getWorkspaceWindows(activeWorkspaceId)) {
            if (state.windowActiveEntities.has(win.windowId)) {
                return state.windowActiveEntities.get(win.windowId) ?? null;
            }
        }
        for (const entry of state.windowActiveEntities.values()) {
            return entry;
        }
        return null;
    };

    const getActiveEntity = () =>
        state.activeEntity ? Object.freeze({ ...state.activeEntity }) : null;

    const setWindowActiveEntity = (windowId, entityInfo) => {
        if (typeof windowId !== "string" || windowId.length === 0) {
            return false;
        }
        if (entityInfo === null || entityInfo === undefined) {
            const removed = state.windowActiveEntities.delete(windowId);
            if (state.activeEntity?.windowId === windowId) {
                commitActiveEntity(resolveFallbackActiveEntity());
            }
            return removed;
        }
        const rawEntityId = typeof entityInfo.entityId === "string" ? entityInfo.entityId.trim() : "";
        if (rawEntityId.length === 0) {
            return false;
        }
        const normalized = Object.freeze({
            entityId: rawEntityId,
            relativePath:
                typeof entityInfo.relativePath === "string" && entityInfo.relativePath.length > 0
                    ? entityInfo.relativePath
                    : null,
            title:
                typeof entityInfo.title === "string" && entityInfo.title.length > 0
                    ? entityInfo.title
                    : null,
            windowId,
        });
        state.windowActiveEntities.set(windowId, normalized);
        const focusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        const currentActive = state.activeEntity;
        const activeOwnerStillPresent =
            currentActive !== null &&
            state.windowActiveEntities.has(currentActive.windowId);
        const shouldPromote =
            focusedWindowId === windowId ||
            !activeOwnerStillPresent ||
            currentActive?.windowId === windowId;
        if (shouldPromote) {
            commitActiveEntity(normalized);
        }
        return true;
    };

    const syncActiveEntityForFocusedWindow = (focusedWindowId) => {
        if (typeof focusedWindowId === "string" && state.windowActiveEntities.has(focusedWindowId)) {
            commitActiveEntity(state.windowActiveEntities.get(focusedWindowId) ?? null);
        }
    };

    const pruneClosedWindowActiveEntities = () => {
        let removedActiveOwner = false;
        for (const trackedWindowId of [...state.windowActiveEntities.keys()]) {
            if (workspaceStore.getWindow(trackedWindowId) === null) {
                state.windowActiveEntities.delete(trackedWindowId);
                if (state.activeEntity?.windowId === trackedWindowId) {
                    removedActiveOwner = true;
                }
            }
        }
        if (removedActiveOwner) {
            commitActiveEntity(resolveFallbackActiveEntity());
        }
    };

    const appearance = createShellAppearanceController({
        documentObject,
        emit,
        ensureColorSchemeObserver,
        getSettingsController,
        getVaultController,
        globalObject,
        notify,
        reconcileShellView,
        renderRibbon,
        renderTopBar,
        state,
        workspaceStore,
    });

    const spawnWindowByType = (typeId, spawnOptions = {}) => {
        const stageRect = getStageRect();
        const splitWidthMultiplier = getLatestPolicy()?.splitWidthMultiplier ?? 1.0;
        if (!state.pendingFocusTrigger) {
            recordPendingFocusTrace(state, "spawn-window");
        }
        const record = workspaceStore.spawnWindow(typeId, {
            ...spawnOptions,
            splitWidthMultiplier,
            stageRect,
        });
        if (!record) {
            notify(translateUi(state.language, "notify.workspaceCapacityReached"), "warn");
            return null;
        }
        return record;
    };

    const launchWindowFromRibbon = (typeId, launchOptions = {}) => {
        const stageRect = getStageRect();
        const splitWidthMultiplier = getLatestPolicy()?.splitWidthMultiplier ?? 1.0;
        const previousWorkspaceId = workspaceStore.getActiveWorkspaceId();
        const previousFocusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        recordPendingFocusTrace(state, "ribbon-launch");
        const record = workspaceStore.launchFromRibbon(typeId, {
            forceNew: Boolean(launchOptions?.forceNew),
            splitWidthMultiplier,
            stageRect,
        });
        if (state.pendingFocusTrigger === "ribbon-launch") {
            state.pendingFocusTrigger = null;
            state.pendingFocusTraceMeta = null;
        }
        if (!record) {
            notify(translateUi(state.language, "notify.workspaceCapacityReached"), "warn");
            return null;
        }
        if (
            !isModalOpen() &&
            record.workspaceId === previousWorkspaceId &&
            record.windowId === previousFocusedWindowId
        ) {
            getTilingStage()?.getWindowShell(record.windowId)?.focusTile?.();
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
        const tilingStage = getTilingStage();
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
                    getTilingStage()?.getWindowShell(windowId) !== shell
                ) {
                    return false;
                }
            }
            const capturedState = shell?.captureCloseState?.() ?? null;
            const closed = workspaceStore.closeWindow(windowId, { capturedState });
            if (closed) {
                notify(translateUi(state.language, "notify.windowClosed", { title: record.title }), "info", () => {
                    if (workspaceStore.undoLastLayoutAction()) {
                        notify(translateUi(state.language, "notify.windowRestored"), "success");
                    }
                });
            }
            return closed;
        } finally {
            closingWindowIds.delete(windowId);
        }
    };

    const focusWindowById = (windowId, trigger = "api") => {
        const currentWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (
            focusBreaker &&
            !focusBreaker.shouldAllowFocusSwitch({
                currentWindowId,
                targetWindowId: windowId,
                trigger,
            })
        ) {
            return false;
        }
        recordPendingFocusTrace(state, trigger);
        const focused = workspaceStore.focusWindow(windowId, { switchWorkspace: true });
        if (focused && !isModalOpen()) {
            getTilingStage()?.getWindowShell(windowId)?.focusTile?.();
        }
        return focused;
    };

    const cycleActiveWorkspaceWindow = (delta) => {
        const activeWorkspaceId = workspaceStore.getActiveWorkspaceId();
        const windows = workspaceStore.getWorkspaceWindows(activeWorkspaceId);
        if (windows.length <= 1) {
            return false;
        }
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        const currentIndex = focusedId
            ? windows.findIndex((entry) => entry.windowId === focusedId)
            : -1;
        const step = delta < 0 ? -1 : 1;
        const nextIndex =
            currentIndex < 0 ? 0 : (currentIndex + step + windows.length) % windows.length;
        return focusWindowById(windows[nextIndex].windowId, "keyboard-cycle");
    };

    /**
     * @param {string} entityId
     * @param {string | null} [blockId]
     * @param {{ newWindow?: boolean, placement?: string }} [openOptions]
     * @returns {boolean}
     */
    const openEntity = (entityId, blockId = null, openOptions = {}) => {
        const hostType = workspaceStore.findEntityHostWindowType();
        if (!hostType) {
            return false;
        }
        const targetRecord = resolveOrSpawnHostWindow(
            workspaceStore,
            hostType,
            { ...openOptions, focusBreaker, state },
            spawnWindowByType
        );
        if (!targetRecord) {
            return false;
        }
        const payload = {
            blockId: blockId ?? null,
            entityId,
            newWindow: Boolean(openOptions?.newWindow),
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

    const fileRouter = createShellFileRouter({
        emit,
        focusBreaker,
        notify,
        openEntity,
        spawnWindowByType,
        state,
        workspaceStore,
    });
    const openFileHandlerWindow = fileRouter.openFileHandlerWindow;
    const openSystemFile = fileRouter.openSystemFile;
    const openVaultFile = fileRouter.openVaultFile;
    const linkRouter = createShellLinkRouter({
        emit,
        getSettingsController,
        notify,
        overlayController,
        spawnWindowByType,
        state,
        workspaceStore,
    });
    const openExternalLink = linkRouter.openExternalLink;

    const duplicateWindowById = (windowId, placement = "auto") => {
        if (typeof windowId !== "string" || windowId.length === 0) {
            return null;
        }
        const record = workspaceStore.getWindow(windowId);
        const typeSpec = record ? workspaceStore.getWindowType(record.typeId) : null;
        if (!record || !typeSpec) {
            return null;
        }
        if (typeSpec.singleton) {
            notify(`${typeSpec.title} supports a single window only.`, "info");
            return null;
        }
        return spawnWindowByType(record.typeId, {
            placement,
            targetWindowId: record.windowId,
            workspaceId: record.workspaceId,
        });
    };

    const duplicateFocused = () => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        return focusedId ? duplicateWindowById(focusedId, "auto") : null;
    };

    const splitFocusedWindow = (placement) => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        return focusedId ? duplicateWindowById(focusedId, placement) !== null : false;
    };

    const handleWindowAction = (action, windowId, payload) => {
        if (action === "close") {
            void closeWindowById(windowId);
            return;
        }
        if (action === "toggle-maximize") {
            focusWindowById(windowId, "window-action");
            workspaceStore.toggleMaximizeMode();
            return;
        }
        if (action === "toggle-presentation-mode" && typeof payload === "string") {
            void getPresentationController?.()?.togglePresentationMode?.(windowId, payload);
            return;
        }
        if (action === "split-right" || action === "split-bottom") {
            duplicateWindowById(windowId, action === "split-right" ? "right" : "bottom");
            return;
        }
        if (action === "duplicate") {
            duplicateWindowById(windowId, "auto");
            return;
        }
        if (action === "toggle-axis") {
            if (!workspaceStore.toggleSplitAxis(windowId)) {
                notify("Window needs a sibling split to flip direction.", "info");
            }
            return;
        }
        if (action === "move-workspace" && Number.isSafeInteger(payload)) {
            const moved = workspaceStore.moveWindowToWorkspace(
                windowId,
                /** @type {number} */ (payload),
                { follow: false, stageRect: getStageRect() }
            );
            if (moved) {
                notify(
                    translateUi(state.language, "notify.movedWindowToWorkspace", { workspace: payload }),
                    "info"
                );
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

    const balanceSplits = (workspaceId = workspaceStore.getActiveWorkspaceId()) => {
        if (workspaceStore.balanceWorkspace(workspaceId)) {
            notify(translateUi(state.language, "notify.balancedSplits"), "info");
        }
    };

    const undoLayout = () => {
        if (workspaceStore.undoLastLayoutAction()) {
            notify(translateUi(state.language, "notify.undidLayoutChange"), "success");
        }
    };

    const redoLayout = () => {
        if (workspaceStore.redoLastLayoutAction?.()) {
            notify("Redid last tiling change.", "success");
        }
    };

    const resizeFocused = (direction) => workspaceStore.resizeFocusedWindow?.(direction) ?? false;

    const openCommandPalette = () => {
        getFastSwitcher()?.open({ initialScope: "commands" });
    };

    const openFastSwitcher = () => {
        getFastSwitcher()?.open({ initialScope: "workspace" });
    };

    const closeFocusedWindow = () => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (focusedId) {
            void closeWindowById(focusedId);
        }
    };

    const toggleFocusedDrawer = (side) => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (focusedId) {
            getTilingStage()?.getWindowShell(focusedId)?.toggleDrawer(side);
        }
    };

    const toggleFocusedSplitAxis = () => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (focusedId && !workspaceStore.toggleSplitAxis(focusedId)) {
            notify("Window needs a sibling split to flip direction.", "info");
        }
    };

    const applyLayoutPresetById = async (
        presetId,
        presetName,
        workspaceId = workspaceStore.getActiveWorkspaceId()
    ) => {
        if (state.disposed) {
            return false;
        }
        const initialEpoch = state.activeVaultEpoch;
        const presetStore =
            /** @type {Omit<TileWorkspaceStore, "applyLayoutPreset"> & { applyLayoutPreset?: (presetIdOrName: string, workspaceId?: number, applyOptions?: { capturedStates?: Map<string, unknown> | null }) => boolean, getLayoutPresetEvictedWindowIds?: (presetIdOrName: string, workspaceId?: number) => Array<string> | null }} */ (
                workspaceStore
            );
        const getEvictedWindowIds =
            typeof presetStore.getLayoutPresetEvictedWindowIds === "function"
                ? (id, targetWsId) => presetStore.getLayoutPresetEvictedWindowIds?.(id, targetWsId) ?? null
                : null;
        const initialEvictedIds = getEvictedWindowIds
            ? getEvictedWindowIds(presetId, workspaceId)
            : [];
        if (initialEvictedIds === null) {
            notify(`Could not apply layout preset "${presetName}".`, "warn");
            return false;
        }
        /** @type {Set<string>} */
        const approvedWindowIds = new Set();
        const verifyEvictedWindows = async (candidateIds) => {
            for (const windowId of candidateIds) {
                if (approvedWindowIds.has(windowId)) {
                    continue;
                }
                if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                    return false;
                }
                if (closingWindowIds.has(windowId)) {
                    return false;
                }
                const record = workspaceStore.getWindow(windowId);
                const shell = getTilingStage()?.getWindowShell(windowId) ?? null;
                if (!record || !shell) {
                    approvedWindowIds.add(windowId);
                    continue;
                }
                closingWindowIds.add(windowId);
                try {
                    const allowed = await shell.canClose();
                    if (
                        !allowed ||
                        state.disposed ||
                        state.activeVaultEpoch !== initialEpoch ||
                        workspaceStore.getWindow(windowId) !== record ||
                        getTilingStage()?.getWindowShell(windowId) !== shell
                    ) {
                        return false;
                    }
                    approvedWindowIds.add(windowId);
                } finally {
                    closingWindowIds.delete(windowId);
                }
            }
            return !state.disposed && state.activeVaultEpoch === initialEpoch;
        };

        if (!(await verifyEvictedWindows(initialEvictedIds))) {
            return false;
        }
        const finalEvictedIds = getEvictedWindowIds
            ? getEvictedWindowIds(presetId, workspaceId)
            : initialEvictedIds;
        if (finalEvictedIds === null) {
            notify(`Could not apply layout preset "${presetName}".`, "warn");
            return false;
        }
        if (!(await verifyEvictedWindows(finalEvictedIds))) {
            return false;
        }

        /** @type {Map<string, unknown>} */
        const capturedStates = new Map();
        const tilingStage = getTilingStage();
        for (const windowId of finalEvictedIds) {
            const shell = tilingStage?.getWindowShell(windowId) ?? null;
            const captured = shell?.captureCloseState?.() ?? null;
            if (captured !== null && captured !== undefined) {
                capturedStates.set(windowId, captured);
            }
        }

        if (presetStore.applyLayoutPreset?.(presetId, workspaceId, { capturedStates })) {
            notify(`Applied layout preset "${presetName}".`, "success");
            return true;
        }
        notify(`Could not apply layout preset "${presetName}".`, "warn");
        return false;
    };

    const promptSaveLayoutPreset = (workspaceId = workspaceStore.getActiveWorkspaceId()) => {
        if (workspaceStore.getWorkspaceWindows(workspaceId).length === 0) {
            notify("Open at least one window before saving a layout preset.", "info");
            return;
        }
        const workspace = workspaceStore.getWorkspace(workspaceId);
        void overlayController
            .showPrompt({
                confirmLabel: "Save",
                defaultValue: workspace?.label ?? "",
                label: "Preset name",
                placeholder: "For example: Writing + Logs",
                title: "Save layout preset",
            })
            .then((presetName) => {
                if (!presetName || state.disposed) {
                    return;
                }
                const saved = workspaceStore.saveLayoutPreset?.(presetName, workspaceId) ?? null;
                if (saved) {
                    notify(`Saved layout preset "${saved.name}".`, "success");
                } else {
                    notify("Could not save layout preset (limit reached or workspace empty).", "warn");
                }
            });
    };

    const closeAllWindowsInWorkspace = async (workspaceId) => {
        const initialEpoch = state.activeVaultEpoch;
        const windowIds =
            workspaceStore.getWorkspaceWindowIds?.(workspaceId) ??
            workspaceStore.getWorkspaceWindows(workspaceId).map((record) => record.windowId);
        for (const windowId of windowIds) {
            if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                return;
            }
            await closeWindowById(windowId);
        }
    };

    const handleWorkspaceContextMenu = (workspaceId, event) => {
        if (!contextMenu) {
            return;
        }
        const items = buildWorkspaceContextMenuItems({
            applyLayoutPresetById,
            balanceSplits,
            closeAllWindowsInWorkspace,
            handleRenameWorkspace,
            notify,
            promptSaveLayoutPreset,
            workspaceId,
            workspaceStore,
        });
        if (!items) {
            return;
        }
        const trigger = normalizeContextMenuTrigger(event);
        const resolvedItems = resolveContextMenuItemsWithRegistry(
            commandRegistry,
            { data: { workspaceId }, kind: "workspace-pill" },
            { items }
        );
        contextMenu.open(
            Number.isFinite(event?.clientX) ? event.clientX : 0,
            Number.isFinite(event?.clientY) ? event.clientY : 0,
            resolvedItems,
            null,
            trigger,
            "workspace-pill"
        );
    };

    const commitDrawerWidth = (windowId, side, sizePx) => {
        workspaceStore.updateWindowDrawerState(
            windowId,
            side === "left"
                ? { leftWidthPx: sizePx }
                : side === "right"
                  ? { rightWidthPx: sizePx }
                  : { bottomHeightPx: sizePx }
        );
    };

    const dropWindow = (sourceWindowId, target) => {
        const changed = workspaceStore.moveOrSwapWindow(sourceWindowId, target, {
            follow: false,
            stageRect: getStageRect(),
        });
        if (changed && target.kind === "workspace") {
            notify(
                translateUi(state.language, "notify.movedWindowToWorkspace", {
                    workspace: target.workspaceId,
                }),
                "info"
            );
        }
    };

    const handleKeyboardResizeSplit = (splitId, delta) => {
        const activeWorkspace = workspaceStore.getActiveWorkspace();
        const splitNode = findSplitNode(activeWorkspace?.root ?? null, splitId);
        if (splitNode) {
            workspaceStore.setSplitRatio(
                workspaceStore.getActiveWorkspaceId(),
                splitId,
                splitNode.ratio + delta
            );
        }
    };

    const handleLiveSplitRatio = (
        splitId,
        ratio,
        workspaceId = workspaceStore.getActiveWorkspaceId()
    ) => {
        if (workspaceId !== workspaceStore.getActiveWorkspaceId()) {
            return;
        }
        const root = workspaceStore.getWorkspace(workspaceId)?.root ?? null;
        if (root) {
            reconcileShellView(setSplitRatio(root, splitId, ratio));
        }
    };

    const handlePluginsChanged = async (updatedPlugins) => {
        const capturedTransitionGeneration = state.vaultTransitionGeneration ?? 0;
        const capturedVaultEpoch = state.activeVaultEpoch;
        const isStale = () =>
            isStaleVaultTransition(state, capturedTransitionGeneration) ||
            state.activeVaultEpoch !== capturedVaultEpoch;
        const settingsController = getSettingsController();
        const pluginManager = getPluginManager();
        const plugins = Array.isArray(updatedPlugins)
            ? updatedPlugins
            : (await settingsController?.refreshPluginsList()) ?? [];
        if (isStale()) {
            return;
        }
        await pluginManager?.reconcileUiPlugins(plugins);
        if (isStale()) {
            return;
        }
        appearance.pruneRibbonOrderForDisabledPlugins(plugins);
        await settingsController?.refreshFileHandlers();
        if (isStale()) {
            return;
        }
        emit("plugins:changed", { plugins });
    };

    const reloadPlugins = async () => {
        if (
            state.disposed ||
            !state.transport ||
            (typeof state.transport.reloadExternalPlugins !== "function" &&
                typeof state.transport.listPlugins !== "function")
        ) {
            return [];
        }
        const capturedTransitionGeneration = state.vaultTransitionGeneration ?? 0;
        const capturedVaultEpoch = state.activeVaultEpoch;
        const isStale = () =>
            isStaleVaultTransition(state, capturedTransitionGeneration) ||
            state.activeVaultEpoch !== capturedVaultEpoch;
        const settingsController = getSettingsController();
        const pluginManager = getPluginManager();
        const nextPlugins =
            typeof state.transport.reloadExternalPlugins === "function"
                ? await state.transport.reloadExternalPlugins()
                : await state.transport.listPlugins();
        if (isStale()) {
            return [];
        }
        const pluginList = Array.isArray(nextPlugins) ? nextPlugins : [];
        settingsController?.setPlugins?.(pluginList);
        await pluginManager?.reconcileUiPlugins(pluginList);
        if (isStale()) {
            return [];
        }
        appearance.pruneRibbonOrderForDisabledPlugins(pluginList);
        await settingsController?.refreshFileHandlers?.();
        if (isStale()) {
            return [];
        }
        emit("plugins:changed", { plugins: pluginList });
        let loadErrorCount = 0;
        if (typeof state.transport.getRuntimeStatus === "function") {
            try {
                const runtime = await state.transport.getRuntimeStatus();
                if (!isStale()) {
                    const loadErrors = Array.isArray(runtime?.externalPluginErrors)
                        ? runtime.externalPluginErrors
                        : [];
                    settingsController?.setExternalPluginErrors?.(loadErrors);
                    loadErrorCount = loadErrors.length;
                }
            } catch {
                // Keep reloaded plugin list when best-effort runtime diagnostics refresh fails.
            }
        }
        if (isStale()) {
            return pluginList;
        }
        if (loadErrorCount > 0) {
            const noun = loadErrorCount === 1 ? "package" : "packages";
            notify(
                `${translateUi(state.language, "notify.pluginsReloaded", { count: pluginList.length })} ${loadErrorCount} ${noun} failed to load. Check Plugins or Diagnostic logs.`,
                "error"
            );
        } else {
            notify(
                translateUi(state.language, "notify.pluginsReloaded", { count: pluginList.length }),
                "info"
            );
        }
        return pluginList;
    };

    const moveWindowToNextWorkspace = (windowId) => {
        const record = workspaceStore.getWindow(windowId);
        if (!record) {
            return;
        }
        const nextWorkspace = (record.workspaceId % workspaceStore.getVisibleWorkspaceCount()) + 1;
        workspaceStore.moveWindowToWorkspace(windowId, nextWorkspace, {
            follow: false,
            stageRect: getStageRect(),
        });
    };

    const pruneClosingWindowIds = () => {
        for (const pendingId of [...closingWindowIds]) {
            if (!workspaceStore.getWindow(pendingId)) {
                closingWindowIds.delete(pendingId);
            }
        }
    };

    const toggleFocusedPresentationMode = (targetMode) => {
        const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (focusedId) {
            void getPresentationController?.()?.togglePresentationMode?.(focusedId, targetMode);
        }
    };

    const builtInCommands = commandRegistry
        ? registerBuiltInShellCommands(commandRegistry, {
              applyLayoutPreset: (presetId, presetName) => {
                  void applyLayoutPresetById(presetId, presetName);
              },
              balanceSplits: () => balanceSplits(),
              clipboardClear: () => {
                  if (clipboardController?.clear()) {
                      notify("Cleared clipboard.", "info");
                  }
              },
              clipboardCopy: () =>
                  clipboardController?.dispatchCopyToFocusedWindow("copy") ?? false,
              clipboardCut: () =>
                  clipboardController?.dispatchCopyToFocusedWindow("cut") ?? false,
              clipboardPaste: () => clipboardController?.dispatchPasteToFocusedWindow({ surface: "global" }),
              clipboardPasteAs: async () => {
                  if (!clipboardController || !contextMenu || state.disposed || isModalOpen()) {
                      return;
                  }
                  const capturedVaultEpoch = state.activeVaultEpoch;
                  const pasteActions = await clipboardController.resolvePasteMenu({
                      surface: "global",
                  });
                  if (
                      state.disposed ||
                      isModalOpen() ||
                      state.activeVaultEpoch !== capturedVaultEpoch
                  ) {
                      return;
                  }
                  if (pasteActions.length === 0) {
                      notify("No clipboard paste actions available.", "info");
                      return;
                  }
                  const stageBounds = elements?.stage?.getBoundingClientRect?.() ?? null;
                  const hasStageBounds =
                      stageBounds !== null &&
                      Number.isFinite(stageBounds.left) &&
                      Number.isFinite(stageBounds.top) &&
                      Number.isFinite(stageBounds.width) &&
                      Number.isFinite(stageBounds.height) &&
                      stageBounds.width > 0 &&
                      stageBounds.height > 0;
                  const viewportWidth =
                      typeof globalObject?.innerWidth === "number" &&
                      Number.isFinite(globalObject.innerWidth) &&
                      globalObject.innerWidth > 0
                          ? globalObject.innerWidth
                          : 1024;
                  const viewportHeight =
                      typeof globalObject?.innerHeight === "number" &&
                      Number.isFinite(globalObject.innerHeight) &&
                      globalObject.innerHeight > 0
                          ? globalObject.innerHeight
                          : 768;
                  const anchorX = hasStageBounds
                      ? Math.round(stageBounds.left + stageBounds.width / 2)
                      : Math.round(viewportWidth / 2);
                  const anchorY = hasStageBounds
                      ? Math.round(stageBounds.top + Math.min(80, stageBounds.height / 2))
                      : Math.round(viewportHeight / 2);
                  contextMenu.open(
                      anchorX,
                      anchorY,
                      pasteActions.map((action) => ({
                          icon: action.icon ?? undefined,
                          label: action.label,
                          onSelect: () => {
                              if (
                                  state.disposed ||
                                  state.activeVaultEpoch !== capturedVaultEpoch
                              ) {
                                  return;
                              }
                              void action.run();
                          },
                      })),
                      null,
                      {
                          altKey: false,
                          buttons: 0,
                          ctrlKey: false,
                          metaKey: false,
                          shiftKey: false,
                          source: "keyboard",
                      }
                  );
              },
              closeAllWindowsInWorkspace,
              closeFocused: closeFocusedWindow,
              duplicateFocused: () => {
                  duplicateFocused();
              },
              getLayoutPresets: () =>
                  /** @type {Array<{ id: string, name: string }>} */ (
                      workspaceStore.getLayoutPresets?.() ?? []
                  ),
              getVisibleWorkspaceCount: () => workspaceStore.getVisibleWorkspaceCount(),
              getWorkspace: (workspaceId) => workspaceStore.getWorkspace(workspaceId),
              getWorkspaceWindowCount: (workspaceId) =>
                  workspaceStore.getWorkspaceWindows(workspaceId).length,
              handleRenameWorkspace,
              hasActiveVault: () => state.vaultSnapshot !== null,
              hasClipboardContent: () => Boolean(clipboardController?.getInfo()?.hasContent),
              openCommandPalette,
              openFastSwitcher,
              openSettings: () => getSettingsController()?.openSettings(),
              openShortcuts: openShortcutsModal,
              openVaults: () => getVaultController?.()?.openVaultManager(),
              promptSaveLayoutPreset,
              rebuildIndex: () => {
                  void rebuildIndex?.();
              },
              redoLayout,
              reloadPlugins: () =>
                  reloadPlugins().catch((error) => {
                      if (!state.disposed) {
                          notify(formatShellError(error), "error");
                      }
                  }),
              savePreset: () => promptSaveLayoutPreset(),
              setSystemTheme: () => appearance.persistThemeOption("system"),
              shrinkWorkspaces: () => Boolean(workspaceStore.shrinkWorkspaces?.()),
              splitFocused: splitFocusedWindow,
              toggleAppFullscreenMode: () => toggleFocusedPresentationMode("app-fullscreen"),
              toggleFocusedDrawer,
              toggleHeaders: appearance.toggleHeaderVisibility,
              toggleMaximize: () => {
                  workspaceStore.toggleMaximizeMode();
              },
              toggleOsFullscreenMode: () => toggleFocusedPresentationMode("os-fullscreen"),
              togglePaneFullMode: () => toggleFocusedPresentationMode("pane-full"),
              toggleSplitAxis: toggleFocusedSplitAxis,
              toggleTheme: appearance.toggleTheme,
              undoLayout,
          })
        : { dispose() {}, syncPresetCommands() {} };

    const createShortcutActions = () =>
        buildShellShortcutActions({
            balanceSplits,
            closeShortcutsModal,
            closeWindowById,
            duplicateFocused,
            focusBreaker,
            getFastSwitcher,
            getStageRect,
            getTilingStage,
            handlePresentationEscape: () =>
                Boolean(getPresentationController?.()?.handleEscape?.()),
            isModalOpen,
            isShortcutsModalOpen,
            notify,
            openCommandPalette,
            openShortcutsModal,
            redoLayout,
            resizeFocused,
            splitFocusedWindow,
            state,
            toggleAppFullscreenMode: () => toggleFocusedPresentationMode("app-fullscreen"),
            toggleHeaderVisibility: appearance.toggleHeaderVisibility,
            toggleOsFullscreenMode: () => toggleFocusedPresentationMode("os-fullscreen"),
            togglePaneFullMode: () => toggleFocusedPresentationMode("pane-full"),
            translateMovedWindow: (workspaceId) =>
                translateUi(state.language, "notify.movedWindowToWorkspace", {
                    workspace: workspaceId,
                }),
            undoLayout,
            workspaceStore,
        });

    return {
        ...appearance,
        applyLayoutPresetById,
        balanceSplits,
        closeWindowById,
        commitDrawerWidth,
        createShortcutActions,
        cycleActiveWorkspaceWindow,
        disposeShellCommands: builtInCommands.dispose,
        dropWindow,
        duplicateFocused,
        ensureDefaultWindowOpen,
        focusWindowById,
        getActiveEntity,
        handleKeyboardResizeSplit,
        handleLiveSplitRatio,
        handlePluginsChanged,
        handleRenameWorkspace,
        handleWindowAction,
        handleWorkspaceContextMenu,
        launchWindowFromRibbon,
        moveWindowToNextWorkspace,
        openCommandPalette,
        openEntity,
        openExternalLink,
        openFileHandlerWindow,
        openSystemFile,
        openVaultFile,
        pruneClosedWindowActiveEntities,
        pruneClosingWindowIds,
        redoLayout,
        reloadPlugins,
        resizeFocused,
        setWindowActiveEntity,
        spawnWindowByType,
        splitFocusedWindow,
        syncActiveEntityForFocusedWindow,
        syncPresetCommands: builtInCommands.syncPresetCommands,
    };
}
