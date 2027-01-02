// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Built-in Tile App Shell shortcut dispatch, workspace-pill context menu builders, and built-in
 * Shell command and contextual action registration backed by `action_registry.js`.
 */

import { DEFAULT_VISIBLE_WORKSPACES } from "../tiling/types.js";
import {
    MAX_COMMANDS_PER_EXTERNAL_PLUGIN,
    createShellActionRegistry,
} from "./action_registry.js";
import { recordPendingFocusTrace } from "./diagnostics.js";

export { MAX_COMMANDS_PER_EXTERNAL_PLUGIN };

/**
 * Builds the keyboard shortcut handler map bound to the Tile App Shell via `bindTileShortcuts`.
 * @param {{ balanceSplits: (workspaceId?: number) => void, closeShortcutsModal: () => void, closeWindowById: (windowId: string) => Promise<boolean>, duplicateFocused: () => TileWindowRecord | null, focusBreaker?: { shouldAllowFocusSwitch: (detail: { currentWindowId: string | null, targetWindowId: string | null, trigger: string }) => boolean } | null, getFastSwitcher: () => any, getStageRect: () => TileRect, getTilingStage: () => any, handlePresentationEscape?: () => boolean, isModalOpen: () => boolean, isShortcutsModalOpen: () => boolean, notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void, openCommandPalette: () => void, openShortcutsModal: () => void, redoLayout: () => void, resizeFocused: (direction: "down" | "left" | "right" | "up") => boolean, splitFocusedWindow: (placement: "bottom" | "right") => boolean, state: ShellHostState, toggleAppFullscreenMode?: () => void, toggleHeaderVisibility: () => void, toggleOsFullscreenMode?: () => void, togglePaneFullMode?: () => void, translateMovedWindow: (workspaceId: number) => string, undoLayout: () => void, workspaceStore: TileWorkspaceStore }} deps Shortcut handler dependencies.
 * @returns {Record<string, (...args: any[]) => any>}
 */
export function buildShellShortcutActions(deps) {
    const {
        balanceSplits,
        closeShortcutsModal,
        closeWindowById,
        duplicateFocused,
        focusBreaker = null,
        getFastSwitcher,
        getStageRect,
        getTilingStage,
        handlePresentationEscape = null,
        isModalOpen,
        isShortcutsModalOpen,
        notify,
        openCommandPalette,
        openShortcutsModal,
        redoLayout,
        resizeFocused,
        splitFocusedWindow,
        state,
        toggleAppFullscreenMode = null,
        toggleHeaderVisibility,
        toggleOsFullscreenMode = null,
        togglePaneFullMode = null,
        translateMovedWindow,
        undoLayout,
        workspaceStore,
    } = deps;

    return {
        balanceSplits: () => balanceSplits(),
        closeFocused: () => {
            const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            if (focusedId) {
                void closeWindowById(focusedId);
            }
        },
        duplicateFocused,
        focusNeighbor: (direction) =>
            workspaceStore.focusSpatialNeighbor(direction, getStageRect(), {
                canFocus: (currentWindowId, targetWindowId) => {
                    if (
                        focusBreaker &&
                        !focusBreaker.shouldAllowFocusSwitch({
                            currentWindowId,
                            targetWindowId,
                            trigger: "keyboard-spatial",
                        })
                    ) {
                        return false;
                    }
                    recordPendingFocusTrace(state, "keyboard-spatial");
                    return true;
                },
            }),
        handleEscape: () => {
            const fastSwitcher = getFastSwitcher();
            if (fastSwitcher?.isOpen()) {
                fastSwitcher.close();
                return true;
            }
            if (isShortcutsModalOpen()) {
                closeShortcutsModal();
                return true;
            }
            const tilingStage = getTilingStage();
            if (tilingStage?.isActionMenuOpen?.()) {
                tilingStage.closeActionMenu();
                return true;
            }
            if (!isModalOpen()) {
                const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
                if (focusedId && tilingStage?.getWindowShell(focusedId)?.closeOverlayDrawers()) {
                    return true;
                }
                if (handlePresentationEscape?.()) {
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
                notify(translateMovedWindow(workspaceId), "info");
            }
        },
        openCommandPalette,
        openFastSwitcher: () => getFastSwitcher()?.open({ initialScope: "workspace" }),
        openShortcuts: openShortcutsModal,
        redoLayout,
        resizeFocused,
        splitFocused: splitFocusedWindow,
        swapNeighbor: (direction) =>
            workspaceStore.swapSpatialNeighbor(direction, getStageRect()),
        switchWorkspace: (workspaceId) => {
            recordPendingFocusTrace(state, "keyboard-workspace");
            return workspaceStore.switchWorkspace(workspaceId);
        },
        toggleAppFullscreenMode: () => toggleAppFullscreenMode?.(),
        toggleFocusedDrawer: (side) => {
            const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            if (focusedId) {
                getTilingStage()?.getWindowShell(focusedId)?.toggleDrawer(side);
            }
        },
        toggleHeaderVisibility,
        toggleMaximizeMode: () => workspaceStore.toggleMaximizeMode(),
        toggleOsFullscreenMode: () => toggleOsFullscreenMode?.(),
        togglePaneFullMode: () => togglePaneFullMode?.(),
        toggleSplitAxis: () => {
            const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            if (focusedId && !workspaceStore.toggleSplitAxis(focusedId)) {
                notify("Window needs a sibling split to flip direction.", "info");
            }
        },
        undoLayout,
    };
}

/**
 * Builds the context-menu items for a Top Bar workspace pill (rename, balance, swap submenu,
 * layout presets, close all windows, and shrink extra workspace slots), annotated with stable
 * `shell:workspace-*` action IDs.
 * @param {{ applyLayoutPresetById: (presetId: string, presetName: string, workspaceId: number) => Promise<boolean> | boolean, balanceSplits: (workspaceId: number) => void, closeAllWindowsInWorkspace: (workspaceId: number) => Promise<void>, handleRenameWorkspace: (workspaceId: number, currentLabel: string | null) => void, notify: (message: string, tone?: string) => void, promptSaveLayoutPreset: (workspaceId: number) => void, workspaceId: number, workspaceStore: TileWorkspaceStore }} deps Menu builder dependencies.
 * @returns {Array<ContextMenuItem> | null}
 */
export function buildWorkspaceContextMenuItems(deps) {
    const {
        applyLayoutPresetById,
        balanceSplits,
        closeAllWindowsInWorkspace,
        handleRenameWorkspace,
        notify,
        promptSaveLayoutPreset,
        workspaceId,
        workspaceStore,
    } = deps;
    const workspace = workspaceStore.getWorkspace(workspaceId);
    if (!workspace) {
        return null;
    }
    const hasWindows = workspaceStore.getWorkspaceWindows(workspaceId).length > 0;
    const visibleCount = workspaceStore.getVisibleWorkspaceCount();
    const presets = workspaceStore.getLayoutPresets?.() ?? [];
    /** @type {Array<ContextMenuItem>} */
    const swapChildren = [];
    for (let targetId = 1; targetId <= visibleCount; targetId += 1) {
        if (targetId === workspaceId) {
            continue;
        }
        const targetWorkspace = workspaceStore.getWorkspace(targetId);
        const label = targetWorkspace?.label
            ? `Workspace ${targetId}: ${targetWorkspace.label}`
            : `Workspace ${targetId}`;
        swapChildren.push({
            label,
            onSelect: () => {
                if (workspaceStore.swapWorkspaces?.(workspaceId, targetId)) {
                    notify(`Swapped workspace ${workspaceId} with workspace ${targetId}.`, "info");
                }
            },
        });
    }
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            actionId: "shell:workspace-rename",
            icon: "edit",
            label: "Rename workspace",
            onSelect: () => handleRenameWorkspace(workspaceId, workspace.label ?? null),
            shortLabel: "Rename",
        },
        {
            actionId: "shell:workspace-balance-splits",
            disabled: !hasWindows,
            icon: "balance",
            label: "Balance splits",
            onSelect: () => balanceSplits(workspaceId),
            shortLabel: "Balance",
        },
        {
            actionId: "shell:workspace-swap",
            children: swapChildren,
            disabled: swapChildren.length === 0,
            icon: "swap",
            label: "Swap with workspace",
            shortLabel: "Swap",
        },
        { type: "separator" },
        {
            actionId: "shell:workspace-save-preset",
            disabled: !hasWindows,
            icon: "template",
            label: "Save layout preset...",
            onSelect: () => promptSaveLayoutPreset(workspaceId),
            shortLabel: "Save preset",
        },
    ];
    if (presets.length > 0) {
        items.push(
            {
                actionId: "shell:workspace-apply-preset",
                children: presets.map((preset) => ({
                    actionId: `shell:apply-preset:${preset.id}`,
                    label: preset.name,
                    onSelect: () => {
                        void applyLayoutPresetById(preset.id, preset.name, workspaceId);
                    },
                })),
                icon: "template",
                label: "Apply layout preset",
                shortLabel: "Apply preset",
            },
            {
                actionId: "shell:workspace-delete-preset",
                children: presets.map((preset) => ({
                    danger: true,
                    label: preset.name,
                    onSelect: () => {
                        if (workspaceStore.deleteLayoutPreset?.(preset.id)) {
                            notify(`Deleted layout preset "${preset.name}".`, "info");
                        }
                    },
                })),
                icon: "trash",
                label: "Delete layout preset",
                shortLabel: "Delete preset",
            }
        );
    }
    items.push(
        { type: "separator" },
        {
            actionId: "shell:workspace-close-all",
            danger: true,
            disabled: !hasWindows,
            icon: "close",
            label: "Close all windows in workspace",
            onSelect: () => {
                void closeAllWindowsInWorkspace(workspaceId);
            },
            shortLabel: "Close all",
        }
    );
    if (visibleCount > DEFAULT_VISIBLE_WORKSPACES) {
        items.push({
            actionId: "shell:workspace-hide-extra-slots",
            icon: "collapse-all",
            label: "Hide extra empty workspace slots",
            onSelect: () => {
                if (workspaceStore.shrinkWorkspaces?.()) {
                    notify("Hidden extra empty workspace slots.", "info");
                } else {
                    notify("Extra workspace slots are still occupied or active.", "info");
                }
            },
            shortLabel: "Hide extra",
        });
    }
    return items;
}

/**
 * Backward-compatible alias creating the unified context-aware Shell Action Registry.
 * @param {{
 *   getPluginPermissions?: (pluginId: string) => ReadonlyArray<string> | null | undefined,
 *   onCommandError?: (commandId: string, error: unknown) => void,
 * }} [options] Registry options.
 * @returns {ShellActionRegistry}
 */
export function createShellCommandRegistry(options = {}) {
    return createShellActionRegistry(options);
}

/**
 * Registers the built-in App Shell commands and workspace-pill contextual actions, returning a
 * synchronized layout-preset command updater plus a single combined disposer.
 * @param {ShellActionRegistry} commandRegistry Active shell command/action registry.
 * @param {{ applyLayoutPreset: (presetId: string, presetName: string) => void, balanceSplits: (workspaceId?: number) => void, clipboardClear?: () => boolean | void, clipboardCopy?: () => Promise<boolean> | boolean, clipboardCut?: () => Promise<boolean> | boolean, clipboardPaste?: () => Promise<unknown> | unknown, clipboardPasteAs?: () => Promise<unknown> | unknown, closeAllWindowsInWorkspace?: (workspaceId: number) => Promise<void>, closeFocused?: () => void, duplicateFocused: () => void, getLayoutPresets: () => Array<{ id: string, name: string }>, getWorkspace?: (workspaceId: number) => { label?: string | null } | null, getWorkspaceWindowCount?: (workspaceId: number) => number, getVisibleWorkspaceCount?: () => number, handleRenameWorkspace?: (workspaceId: number, currentLabel: string | null) => void, hasActiveVault?: () => boolean, hasClipboardContent?: () => boolean, openCommandPalette?: () => void, openFastSwitcher?: () => void, openSettings: () => void, openShortcuts: () => void, openVaults: () => void, promptSaveLayoutPreset?: (workspaceId?: number) => void, rebuildIndex?: () => Promise<unknown> | void, redoLayout: () => void, reloadPlugins: () => Promise<unknown> | void, savePreset: () => void, setSystemTheme: () => void, shrinkWorkspaces?: () => boolean, splitFocused?: (placement: "bottom" | "right") => boolean | void, toggleAppFullscreenMode?: () => void, toggleFocusedDrawer?: (side: "bottom" | "left" | "right") => void, toggleHeaders: () => void, toggleMaximize: () => void, toggleOsFullscreenMode?: () => void, togglePaneFullMode?: () => void, toggleSplitAxis?: () => void, toggleTheme: () => void, undoLayout: () => void }} handlers Built-in command handlers.
 * @returns {{ dispose: () => void, syncPresetCommands: () => void }}
 */
export function registerBuiltInShellCommands(commandRegistry, handlers) {
    /** @type {Array<() => void>} */
    const builtInDisposers = [];
    /** @type {Array<() => void>} */
    let presetDisposers = [];
    let lastPresetSignature = "";

    const resolveWorkspaceIdFromContext = (actionContext) => {
        const candidate = actionContext?.data?.workspaceId;
        return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 1
            ? candidate
            : null;
    };

    const builtInSpecs = [
        {
            category: "Appearance",
            description: "Switch between dark and light shell themes.",
            icon: "sun",
            id: "shell:toggle-theme",
            keywords: ["color", "dark", "light", "theme"],
            run: handlers.toggleTheme,
            shortLabel: "Theme",
            title: "Toggle dark / light theme",
        },
        {
            category: "Appearance",
            description: "Follow the operating system color scheme automatically.",
            icon: "monitor",
            id: "shell:theme-system",
            keywords: ["auto", "os", "system", "theme"],
            run: handlers.setSystemTheme,
            shortLabel: "System theme",
            title: "Use system color theme",
        },
        {
            category: "Layout",
            description: "Reset all tiled split ratios in the active workspace to 50/50.",
            icon: "balance",
            id: "shell:balance-splits",
            keywords: ["50/50", "equal", "split", "tile"],
            run: () => handlers.balanceSplits(),
            shortLabel: "Balance",
            shortcut: "Alt+B",
            title: "Balance split ratios",
        },
        {
            category: "Layout",
            description: "Switch the active workspace between tiled and maximized mode.",
            icon: "maximize",
            id: "shell:toggle-maximize",
            keywords: ["fullscreen", "maximize", "tiled"],
            run: handlers.toggleMaximize,
            shortLabel: "Maximize",
            shortcut: "Alt+M",
            title: "Toggle maximum mode",
        },
        {
            category: "Layout",
            description: "Maximize the focused tile center pane and hide its Window Shell chrome.",
            icon: "maximize",
            id: "shell:toggle-pane-full",
            keywords: ["focus", "full", "immersive", "overlay", "pane"],
            run: () => handlers.togglePaneFullMode?.(),
            shortLabel: "Window full",
            shortcut: "Alt+F",
            title: "Toggle Window Shell full mode",
        },
        {
            category: "Layout",
            description: "Expand the focused tile across the full Stratomicon window.",
            icon: "maximize",
            id: "shell:toggle-app-fullscreen",
            keywords: ["app", "fullscreen", "presentation", "viewport"],
            run: () => handlers.toggleAppFullscreenMode?.(),
            shortLabel: "App fullscreen",
            shortcut: "Alt+Shift+F",
            title: "Toggle app-window fullscreen",
        },
        {
            category: "Layout",
            description: "Expand the focused tile across the entire physical screen.",
            icon: "monitor",
            id: "shell:toggle-os-fullscreen",
            keywords: ["display", "fullscreen", "monitor", "os", "screen"],
            run: () => handlers.toggleOsFullscreenMode?.(),
            shortLabel: "Screen fullscreen",
            shortcut: "F11",
            shortcuts: ["F11", "Alt+Ctrl+F"],
            title: "Toggle true screen fullscreen",
        },
        {
            category: "Layout",
            description: "Close the currently focused tiled window.",
            icon: "close",
            id: "shell:close-window",
            keywords: ["close", "quit", "tile", "window"],
            run: () => handlers.closeFocused?.(),
            shortLabel: "Close window",
            shortcut: "Alt+Q",
            title: "Close focused window",
        },
        {
            category: "Layout",
            description: "Open a new sibling window split horizontally to the right.",
            icon: "split-row",
            id: "shell:split-right",
            keywords: ["horizontal", "row", "split", "tile", "window"],
            run: () => handlers.splitFocused?.("right"),
            shortLabel: "Split right",
            shortcut: "Alt+\\",
            title: "Split focused tile horizontally",
        },
        {
            category: "Layout",
            description: "Open a new sibling window split vertically below.",
            icon: "split-column",
            id: "shell:split-bottom",
            keywords: ["below", "bottom", "column", "split", "tile", "vertical"],
            run: () => handlers.splitFocused?.("bottom"),
            shortLabel: "Split below",
            shortcut: "Alt+Shift+\\",
            title: "Split below",
        },
        {
            category: "Layout",
            description: "Flip the focused window's parent split orientation between row and column.",
            icon: "swap",
            id: "shell:toggle-split-axis",
            keywords: ["axis", "column", "direction", "flip", "row", "split"],
            run: () => handlers.toggleSplitAxis?.(),
            shortLabel: "Flip split",
            shortcut: "Alt+R",
            title: "Flip split direction (row / column)",
        },
        {
            category: "Layout",
            description: "Show or hide the focused window's left drawer.",
            icon: "panel-left",
            id: "shell:toggle-drawer-left",
            keywords: ["drawer", "left", "panel", "sidebar"],
            run: () => handlers.toggleFocusedDrawer?.("left"),
            shortLabel: "Left drawer",
            shortcut: "Alt+[",
            title: "Toggle focused window left drawer",
        },
        {
            category: "Layout",
            description: "Show or hide the focused window's right drawer.",
            icon: "panel-right",
            id: "shell:toggle-drawer-right",
            keywords: ["drawer", "panel", "right", "sidebar"],
            run: () => handlers.toggleFocusedDrawer?.("right"),
            shortLabel: "Right drawer",
            shortcut: "Alt+]",
            title: "Toggle focused window right drawer",
        },
        {
            category: "Layout",
            description: "Show or hide the focused window's bottom drawer.",
            icon: "panel-bottom",
            id: "shell:toggle-drawer-bottom",
            keywords: ["bottom", "drawer", "panel"],
            run: () => handlers.toggleFocusedDrawer?.("bottom"),
            shortLabel: "Bottom drawer",
            shortcut: "Alt+/",
            title: "Toggle focused window bottom drawer",
        },
        {
            category: "Layout",
            description: "Switch between pinned and hover-reveal desktop window headers.",
            icon: "eye",
            id: "shell:toggle-headers",
            keywords: ["auto", "chrome", "headers", "pinned"],
            run: handlers.toggleHeaders,
            shortLabel: "Headers",
            shortcut: "Alt+H",
            title: "Toggle window header visibility",
        },
        {
            category: "Layout",
            description: "Undo the most recent tiling layout or window close action.",
            icon: "undo",
            id: "shell:undo-layout",
            keywords: ["layout", "restore", "undo", "window"],
            run: handlers.undoLayout,
            shortLabel: "Undo layout",
            shortcut: "Alt+Z",
            title: "Undo last tiling change",
        },
        {
            category: "Layout",
            description: "Redo the most recently undone tiling layout action.",
            icon: "redo",
            id: "shell:redo-layout",
            keywords: ["layout", "redo", "window"],
            run: handlers.redoLayout,
            shortLabel: "Redo layout",
            shortcut: "Alt+Shift+Z",
            title: "Redo last tiling change",
        },
        {
            category: "Layout",
            description: "Open another sibling window of the focused multi-window plugin.",
            icon: "copy",
            id: "shell:duplicate-window",
            keywords: ["clone", "duplicate", "split", "window"],
            run: handlers.duplicateFocused,
            shortLabel: "Duplicate",
            shortcut: "Alt+D",
            title: "Duplicate focused window",
        },
        {
            category: "Workspace",
            description: "Save the active workspace layout as a reusable preset.",
            icon: "template",
            id: "shell:save-preset",
            keywords: ["layout", "preset", "save", "workspace"],
            run: handlers.savePreset,
            shortLabel: "Save preset",
            title: "Save layout preset",
        },
        {
            category: "Shell",
            description: "Open the Fast Switcher to jump between open windows or launch plugins.",
            icon: "search",
            id: "shell:open-fast-switcher",
            keywords: ["fast", "jump", "launch", "switcher", "window"],
            run: () => handlers.openFastSwitcher?.(),
            shortLabel: "Fast switcher",
            shortcut: "Alt+P",
            title: "Open fast window switcher",
        },
        {
            category: "Shell",
            description: "Open the Command Palette to search and execute shell or plugin commands.",
            icon: "terminal",
            id: "shell:open-command-palette",
            keywords: ["command", "commands", "palette", "run", "search"],
            run: () => handlers.openCommandPalette?.(),
            shortLabel: "Command palette",
            shortcut: "Alt+Shift+P",
            title: "Open command palette",
        },
        {
            category: "Shell",
            description: "Open the Stratomicon Settings modal.",
            icon: "settings",
            id: "shell:open-settings",
            keywords: ["config", "preferences", "settings"],
            run: handlers.openSettings,
            shortLabel: "Settings",
            title: "Open settings",
        },
        {
            category: "Shell",
            description: "Open the Manage vaults modal to switch or create a vault.",
            icon: "vault",
            id: "shell:open-vaults",
            keywords: ["create", "open", "switch", "vault"],
            run: handlers.openVaults,
            shortLabel: "Vaults",
            title: "Manage vaults",
        },
        {
            category: "Shell",
            description: "Display the keyboard shortcut reference modal.",
            icon: "keyboard",
            id: "shell:open-shortcuts",
            keywords: ["help", "hotkeys", "keys", "shortcuts"],
            run: handlers.openShortcuts,
            shortLabel: "Shortcuts",
            shortcut: "?",
            title: "Show keyboard shortcuts",
        },
        {
            category: "Clipboard",
            description: "Copy the focused window selection to the Stratomicon and system clipboard.",
            icon: "copy",
            id: "shell:clipboard-copy",
            keywords: ["clipboard", "copy"],
            run: () => {
                void handlers.clipboardCopy?.();
            },
            shortLabel: "Copy",
            shortcut: "Ctrl+C",
            title: "Copy selection",
        },
        {
            category: "Clipboard",
            description: "Cut the focused window selection to the Stratomicon clipboard.",
            icon: "copy",
            id: "shell:clipboard-cut",
            keywords: ["clipboard", "cut", "move"],
            run: () => {
                void handlers.clipboardCut?.();
            },
            shortLabel: "Cut",
            shortcut: "Ctrl+X",
            title: "Cut selection",
        },
        {
            category: "Clipboard",
            description: "Paste the active Stratomicon or system clipboard item into the focused window.",
            icon: "copy",
            id: "shell:clipboard-paste",
            keywords: ["clipboard", "paste"],
            run: () => {
                void handlers.clipboardPaste?.();
            },
            shortLabel: "Paste",
            shortcut: "Ctrl+V",
            title: "Paste into focused window",
        },
        {
            category: "Clipboard",
            description: "Choose a registered clipboard paste action for the focused window.",
            icon: "copy",
            id: "shell:clipboard-paste-as",
            keywords: ["clipboard", "paste", "paste as"],
            run: () => {
                void handlers.clipboardPasteAs?.();
            },
            shortLabel: "Paste as",
            title: "Paste as...",
            when: () =>
                typeof handlers.hasClipboardContent === "function"
                    ? Boolean(handlers.hasClipboardContent())
                    : false,
        },
        {
            category: "Clipboard",
            description: "Clear the active Stratomicon clipboard item.",
            icon: "close",
            id: "shell:clipboard-clear",
            keywords: ["clear", "clipboard"],
            run: () => {
                handlers.clipboardClear?.();
            },
            shortLabel: "Clear clipboard",
            title: "Clear clipboard",
            when: () =>
                typeof handlers.hasClipboardContent === "function"
                    ? Boolean(handlers.hasClipboardContent())
                    : false,
        },
        {
            category: "Plugins",
            description: "Refresh plugin manifests, UI plugins, and file handlers.",
            icon: "refresh",
            id: "shell:reload-plugins",
            keywords: ["plugins", "refresh", "reload"],
            run: handlers.reloadPlugins,
            shortLabel: "Reload plugins",
            title: "Reload plugins",
        },
        ...(typeof handlers.rebuildIndex === "function"
            ? [
                  {
                      category: "Vault",
                      description:
                          "Rebuild the local SQLite index cache from all .nom files in the active vault.",
                      icon: "refresh",
                      id: "shell:rebuild-index",
                      keywords: ["cache", "index", "rebuild", "sqlite", "vault"],
                      run: () => {
                          void handlers.rebuildIndex?.();
                      },
                      shortLabel: "Rebuild index",
                      title: "Rebuild SQLite index",
                      when: () =>
                          typeof handlers.hasActiveVault === "function"
                              ? Boolean(handlers.hasActiveVault())
                              : true,
                  },
              ]
            : []),
        ...(typeof handlers.handleRenameWorkspace === "function"
            ? [
                  {
                      category: "Workspace",
                      contexts: ["workspace-pill"],
                      description: "Rename the target workspace pill.",
                      icon: "edit",
                      id: "shell:workspace-rename",
                      menuGroup: "edit",
                      menuOrder: 10,
                      run: (actionContext) => {
                          const workspaceId = resolveWorkspaceIdFromContext(actionContext);
                          if (workspaceId === null) {
                              return;
                          }
                          const currentLabel = handlers.getWorkspace?.(workspaceId)?.label ?? null;
                          handlers.handleRenameWorkspace?.(workspaceId, currentLabel);
                      },
                      shortLabel: "Rename",
                      title: "Rename workspace",
                  },
                  {
                      category: "Workspace",
                      contexts: ["workspace-pill"],
                      description: "Reset all tiled split ratios in the target workspace to 50/50.",
                      icon: "balance",
                      id: "shell:workspace-balance-splits",
                      isDisabled: (actionContext) => {
                          const workspaceId = resolveWorkspaceIdFromContext(actionContext);
                          return workspaceId === null || (handlers.getWorkspaceWindowCount?.(workspaceId) ?? 0) === 0;
                      },
                      menuGroup: "edit",
                      menuOrder: 20,
                      run: (actionContext) => {
                          const workspaceId = resolveWorkspaceIdFromContext(actionContext);
                          if (workspaceId !== null) {
                              handlers.balanceSplits(workspaceId);
                          }
                      },
                      shortLabel: "Balance",
                      title: "Balance splits",
                  },
                  {
                      category: "Workspace",
                      contexts: ["workspace-pill"],
                      description: "Save the target workspace layout as a reusable preset.",
                      icon: "template",
                      id: "shell:workspace-save-preset",
                      isDisabled: (actionContext) => {
                          const workspaceId = resolveWorkspaceIdFromContext(actionContext);
                          return workspaceId === null || (handlers.getWorkspaceWindowCount?.(workspaceId) ?? 0) === 0;
                      },
                      menuGroup: "create",
                      menuOrder: 10,
                      run: (actionContext) => {
                          const workspaceId = resolveWorkspaceIdFromContext(actionContext);
                          if (workspaceId !== null) {
                              handlers.promptSaveLayoutPreset?.(workspaceId);
                          }
                      },
                      shortLabel: "Save preset",
                      title: "Save layout preset...",
                  },
                  {
                      category: "Workspace",
                      contexts: ["workspace-pill"],
                      danger: true,
                      description: "Close every open tiled window inside the target workspace.",
                      icon: "close",
                      id: "shell:workspace-close-all",
                      isDisabled: (actionContext) => {
                          const workspaceId = resolveWorkspaceIdFromContext(actionContext);
                          return workspaceId === null || (handlers.getWorkspaceWindowCount?.(workspaceId) ?? 0) === 0;
                      },
                      menuGroup: "danger",
                      menuOrder: 10,
                      run: (actionContext) => {
                          const workspaceId = resolveWorkspaceIdFromContext(actionContext);
                          if (workspaceId !== null) {
                              void handlers.closeAllWindowsInWorkspace?.(workspaceId);
                          }
                      },
                      shortLabel: "Close all",
                      title: "Close all windows in workspace",
                  },
                  {
                      category: "Workspace",
                      contexts: ["workspace-pill"],
                      description: "Collapse extra empty workspace slots beyond the default count.",
                      icon: "collapse-all",
                      id: "shell:workspace-hide-extra-slots",
                      menuGroup: "view",
                      menuOrder: 20,
                      run: () => {
                          handlers.shrinkWorkspaces?.();
                      },
                      shortLabel: "Hide extra",
                      title: "Hide extra empty workspace slots",
                      when: () =>
                          (handlers.getVisibleWorkspaceCount?.() ?? DEFAULT_VISIBLE_WORKSPACES) >
                          DEFAULT_VISIBLE_WORKSPACES,
                  },
              ]
            : []),
    ];

    for (const spec of builtInSpecs) {
        builtInDisposers.push(commandRegistry.registerCommand(null, spec, { isBuiltIn: true }));
    }

    const clearPresetCommands = () => {
        for (const dispose of presetDisposers) {
            dispose();
        }
        presetDisposers = [];
    };

    const syncPresetCommands = () => {
        const rawPresets = handlers.getLayoutPresets?.() ?? [];
        const presets = Array.isArray(rawPresets) ? rawPresets : [];
        const signature = presets
            .map((preset) => `${String(preset?.id ?? "")}\0${String(preset?.name ?? "")}`)
            .join("\u001f");
        if (signature === lastPresetSignature) {
            return;
        }
        lastPresetSignature = signature;
        clearPresetCommands();
        for (const preset of presets) {
            const presetId = typeof preset?.id === "string" ? preset.id.trim() : "";
            const presetName = typeof preset?.name === "string" ? preset.name.trim() : "";
            if (!presetId || !presetName) {
                continue;
            }
            const commandId = `shell:apply-preset:${presetId}`;
            try {
                presetDisposers.push(
                    commandRegistry.registerCommand(
                        null,
                        {
                            category: "Workspace",
                            description: `Apply saved layout preset "${presetName}" to the active workspace.`,
                            icon: "template",
                            id: commandId,
                            keywords: ["apply", "layout", "preset", presetName],
                            run: () => handlers.applyLayoutPreset(presetId, presetName),
                            shortLabel: presetName.slice(0, 32),
                            title: `Apply preset: ${presetName}`,
                        },
                        { isBuiltIn: true }
                    )
                );
            } catch {
                // Skip invalid or conflicting preset IDs without interrupting remaining presets.
            }
        }
    };

    syncPresetCommands();
    if (commandRegistry && !Object.isFrozen(commandRegistry)) {
        commandRegistry.syncPresetCommands = syncPresetCommands;
    }

    return {
        dispose() {
            if (commandRegistry?.syncPresetCommands === syncPresetCommands) {
                delete commandRegistry.syncPresetCommands;
            }
            clearPresetCommands();
            lastPresetSignature = "";
            for (const dispose of builtInDisposers) {
                dispose();
            }
            builtInDisposers.length = 0;
        },
        syncPresetCommands,
    };
}
