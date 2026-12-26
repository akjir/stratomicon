// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tile App Shell window actions (spawn, close, focus, split, duplicate, resize, move, rename,
 * presets, workspace context menu, shortcuts), appearance/i18n preference management, entity-blind
 * routing (`openEntity`, `openVaultFile`), plugin reload, and tracked `config.nom` persistence.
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
    createShellAppearanceController,
    formatShellError,
    isStaleVaultTransition,
} from "./dom.js";

/**
 * Creates the Tile App Shell action, routing, appearance, command, shortcut, and config handlers.
 * @param {{ closeShortcutsModal: () => void, commandRegistry?: ShellCommandRegistry | null, contextMenu?: ContextMenuController | null, documentObject: Document, emit: (eventName: string, payload?: unknown) => void, ensureColorSchemeObserver?: () => MediaQueryList | null, getFastSwitcher: () => any, getLatestPolicy: () => TilePresentationPolicy | null, getPluginManager: () => ShellPluginManager | null, getSettingsController: () => ShellSettingsController | null, getStageRect: () => TileRect, getTilingStage: () => any, getVaultController?: () => ShellVaultController | null, globalObject?: StratomiconGlobalObject, isModalOpen: () => boolean, isShortcutsModalOpen: () => boolean, notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void, openShortcutsModal: () => void, overlayController: any, reconcileShellView: (liveSplitOverride?: any) => void, renderTopBar: (renderOptions?: { includeTopBarItems?: boolean }) => void, state: ShellHostState, workspaceStore: TileWorkspaceStore }} context Action dependencies.
 */
export function createShellHostActions(context) {
    const {
        closeShortcutsModal,
        commandRegistry = null,
        contextMenu = null,
        documentObject,
        emit,
        ensureColorSchemeObserver = null,
        getFastSwitcher,
        getLatestPolicy,
        getPluginManager,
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
        reconcileShellView,
        renderTopBar,
        state,
        workspaceStore,
    } = context;

    /** @type {Set<string>} */
    const closingWindowIds = new Set();
    const appearance = createShellAppearanceController({
        documentObject,
        emit,
        ensureColorSchemeObserver,
        getSettingsController,
        getVaultController,
        globalObject,
        notify,
        renderTopBar,
        state,
        workspaceStore,
    });

    const spawnWindowByType = (typeId, spawnOptions = {}) => {
        const stageRect = getStageRect();
        const splitWidthMultiplier = getLatestPolicy()?.splitWidthMultiplier ?? 1.0;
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

    const launchWindowFromRibbon = (typeId) => {
        const stageRect = getStageRect();
        const splitWidthMultiplier = getLatestPolicy()?.splitWidthMultiplier ?? 1.0;
        const record = workspaceStore.launchFromRibbon(typeId, {
            splitWidthMultiplier,
            stageRect,
        });
        if (!record) {
            notify(translateUi(state.language, "notify.workspaceCapacityReached"), "warn");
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

    const focusWindowById = (windowId) => {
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
        return focusWindowById(windows[nextIndex].windowId);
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
        const targetRecord = resolveOrSpawnHostWindow(workspaceStore, hostType, openOptions, spawnWindowByType);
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

    const openVaultFile = (relativePath, openOptions = {}) => {
        if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
            return false;
        }
        const hostType = workspaceStore.findVaultFileHostWindowType();
        if (!hostType) {
            return false;
        }
        const targetRecord = resolveOrSpawnHostWindow(workspaceStore, hostType, openOptions, spawnWindowByType);
        if (!targetRecord) {
            return false;
        }
        const payload = {
            newWindow: Boolean(openOptions?.newWindow),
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
            workspaceStore.focusWindow(windowId);
            workspaceStore.toggleMaximizeMode();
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

    const applyLayoutPresetById = (
        presetId,
        presetName,
        workspaceId = workspaceStore.getActiveWorkspaceId()
    ) => {
        if (workspaceStore.applyLayoutPreset?.(presetId, workspaceId)) {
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
        contextMenu.open(
            Number.isFinite(event?.clientX) ? event.clientX : 0,
            Number.isFinite(event?.clientY) ? event.clientY : 0,
            items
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
        await settingsController?.refreshFileHandlers();
        if (isStale()) {
            return;
        }
        emit("plugins:changed", { plugins });
    };

    const reloadPlugins = async () => {
        if (state.disposed || !state.transport || typeof state.transport.listPlugins !== "function") {
            return [];
        }
        const capturedTransitionGeneration = state.vaultTransitionGeneration ?? 0;
        const capturedVaultEpoch = state.activeVaultEpoch;
        const isStale = () =>
            isStaleVaultTransition(state, capturedTransitionGeneration) ||
            state.activeVaultEpoch !== capturedVaultEpoch;
        const settingsController = getSettingsController();
        const pluginManager = getPluginManager();
        const nextPlugins = await state.transport.listPlugins();
        if (isStale()) {
            return [];
        }
        const pluginList = Array.isArray(nextPlugins) ? nextPlugins : [];
        settingsController?.setPlugins?.(pluginList);
        await pluginManager?.reconcileUiPlugins(pluginList);
        if (isStale()) {
            return [];
        }
        await settingsController?.refreshFileHandlers?.();
        if (isStale()) {
            return [];
        }
        emit("plugins:changed", { plugins: pluginList });
        notify(
            translateUi(state.language, "notify.pluginsReloaded", { count: pluginList.length }),
            "info"
        );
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

    const builtInCommands = commandRegistry
        ? registerBuiltInShellCommands(commandRegistry, {
              applyLayoutPreset: (presetId, presetName) => {
                  applyLayoutPresetById(presetId, presetName);
              },
              balanceSplits: () => balanceSplits(),
              duplicateFocused: () => {
                  duplicateFocused();
              },
              getLayoutPresets: () =>
                  /** @type {Array<{ id: string, name: string }>} */ (
                      workspaceStore.getLayoutPresets?.() ?? []
                  ),
              openSettings: () => getSettingsController()?.openSettings(),
              openShortcuts: openShortcutsModal,
              openVaults: () => getVaultController?.()?.openVaultManager(),
              redoLayout,
              reloadPlugins: () =>
                  reloadPlugins().catch((error) => {
                      if (!state.disposed) {
                          notify(formatShellError(error), "error");
                      }
                  }),
               savePreset: () => promptSaveLayoutPreset(),
              setSystemTheme: () => appearance.persistThemeOption("system"),
              toggleHeaders: appearance.toggleHeaderVisibility,
              toggleMaximize: () => {
                  workspaceStore.toggleMaximizeMode();
              },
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
            getFastSwitcher,
            getStageRect,
            getTilingStage,
            isModalOpen,
            isShortcutsModalOpen,
            notify,
            openCommandPalette,
            openShortcutsModal,
            redoLayout,
            resizeFocused,
            splitFocusedWindow,
            state,
            toggleHeaderVisibility: appearance.toggleHeaderVisibility,
            translateMovedWindow: (workspaceId) =>
                translateUi(state.language, "notify.movedWindowToWorkspace", {
                    workspace: workspaceId,
                }),
            undoLayout,
            workspaceStore,
        });

    return {
        ...appearance,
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
        openVaultFile,
        pruneClosingWindowIds,
        redoLayout,
        reloadPlugins,
        resizeFocused,
        spawnWindowByType,
        splitFocusedWindow,
        syncPresetCommands: builtInCommands.syncPresetCommands,
    };
}

/**
 * Resolves an existing window matching `hostType` (focusing it when found) or spawns a new one.
 * @param {any} workspaceStore Active workspace store.
 * @param {{ typeId: string }} hostType Target host window type specification.
 * @param {{ newWindow?: boolean, placement?: string } | null | undefined} openOptions Routing options.
 * @param {(typeId: string, spawnOptions?: Record<string, unknown>) => any} spawnWindowByType Window spawner callback.
 * @returns {any}
 */
function resolveOrSpawnHostWindow(workspaceStore, hostType, openOptions, spawnWindowByType) {
    const openInNewWindow = Boolean(openOptions?.newWindow);
    /** @type {TileWindowRecord | null} */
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
        return targetRecord;
    }
    return spawnWindowByType(hostType.typeId, {
        placement: openOptions?.placement ?? "auto",
    });
}
