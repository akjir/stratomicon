// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell and plugin command registry backing the Command Palette (`Fast Switcher -> Commands`),
 * enforcing per-plugin caps, external namespace prefixing, fault isolation, deterministic sorting,
 * and built-in Tile App Shell + saved layout preset command registration.
 */

import { DEFAULT_VISIBLE_WORKSPACES } from "../tiling/types.js";

export const MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32;

const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F]/;
const CONTROL_CHARS_STRIP_PATTERN = /[\u0000-\u001F\u007F]+/g;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CATEGORY_LENGTH = 64;
const MAX_COMMAND_ID_LENGTH = 128;
const MAX_DESCRIPTION_LENGTH = 200;
const MAX_KEYWORD_LENGTH = 48;
const MAX_KEYWORDS_COUNT = 12;
const MAX_SHORTCUT_LENGTH = 32;
const MAX_TITLE_LENGTH = 120;
const WHITESPACE_COLLAPSE_PATTERN = /\s+/g;

/**
 * Builds the keyboard shortcut handler map bound to the Tile App Shell via `bindTileShortcuts`.
 * @param {{ balanceSplits: (workspaceId?: number) => void, closeShortcutsModal: () => void, closeWindowById: (windowId: string) => Promise<boolean>, duplicateFocused: () => TileWindowRecord | null, getFastSwitcher: () => any, getStageRect: () => TileRect, getTilingStage: () => any, isModalOpen: () => boolean, isShortcutsModalOpen: () => boolean, notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void, openCommandPalette: () => void, openShortcutsModal: () => void, redoLayout: () => void, resizeFocused: (direction: "down" | "left" | "right" | "up") => boolean, splitFocusedWindow: (placement: "bottom" | "right") => boolean, state: ShellHostState, toggleHeaderVisibility: () => void, translateMovedWindow: (workspaceId: number) => string, undoLayout: () => void, workspaceStore: TileWorkspaceStore }} deps Shortcut handler dependencies.
 * @returns {Record<string, (...args: any[]) => any>}
 */
export function buildShellShortcutActions(deps) {
    const {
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
        toggleHeaderVisibility,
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
            workspaceStore.focusSpatialNeighbor(direction, getStageRect()),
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
        switchWorkspace: (workspaceId) => workspaceStore.switchWorkspace(workspaceId),
        toggleFocusedDrawer: (side) => {
            const focusedId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
            if (focusedId) {
                getTilingStage()?.getWindowShell(focusedId)?.toggleDrawer(side);
            }
        },
        toggleHeaderVisibility,
        toggleMaximizeMode: () => workspaceStore.toggleMaximizeMode(),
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
 * layout presets, close all windows, and shrink extra workspace slots).
 * @param {{ applyLayoutPresetById: (presetId: string, presetName: string, workspaceId: number) => boolean, balanceSplits: (workspaceId: number) => void, closeAllWindowsInWorkspace: (workspaceId: number) => Promise<void>, handleRenameWorkspace: (workspaceId: number, currentLabel: string | null) => void, notify: (message: string, tone?: string) => void, promptSaveLayoutPreset: (workspaceId: number) => void, workspaceId: number, workspaceStore: TileWorkspaceStore }} deps Menu builder dependencies.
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
            icon: "edit",
            label: "Rename workspace",
            onSelect: () => handleRenameWorkspace(workspaceId, workspace.label ?? null),
        },
        {
            disabled: !hasWindows,
            icon: "balance",
            label: "Balance splits",
            onSelect: () => balanceSplits(workspaceId),
        },
        {
            children: swapChildren,
            disabled: swapChildren.length === 0,
            icon: "swap",
            label: "Swap with workspace",
        },
        { type: "separator" },
        {
            disabled: !hasWindows,
            icon: "template",
            label: "Save layout preset...",
            onSelect: () => promptSaveLayoutPreset(workspaceId),
        },
    ];
    if (presets.length > 0) {
        items.push(
            {
                children: presets.map((preset) => ({
                    label: preset.name,
                    onSelect: () => applyLayoutPresetById(preset.id, preset.name, workspaceId),
                })),
                icon: "template",
                label: "Apply layout preset",
            },
            {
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
            }
        );
    }
    items.push(
        { type: "separator" },
        {
            danger: true,
            disabled: !hasWindows,
            icon: "close",
            label: "Close all windows in workspace",
            onSelect: () => {
                void closeAllWindowsInWorkspace(workspaceId);
            },
        }
    );
    if (visibleCount > DEFAULT_VISIBLE_WORKSPACES) {
        items.push({
            icon: "collapse-all",
            label: "Hide extra empty workspace slots",
            onSelect: () => {
                if (workspaceStore.shrinkWorkspaces?.()) {
                    notify("Hidden extra empty workspace slots.", "info");
                } else {
                    notify("Extra workspace slots are still occupied or active.", "info");
                }
            },
        });
    }
    return items;
}

/**
 * Creates the Shell Command Registry tracking built-in Shell commands and plugin commands.
 * @param {{ onCommandError?: (commandId: string, error: unknown) => void }} [options] Registry options.
 * @returns {ShellCommandRegistry}
 */
export function createShellCommandRegistry(options = {}) {
    const onCommandError =
        typeof options?.onCommandError === "function" ? options.onCommandError : null;
    /** @type {Map<string, { category: string, description: string, icon: string, id: string, keywords: ReadonlyArray<string>, pluginId: string | null, run: () => unknown, shortcut: string, title: string, when: (() => boolean) | null }>} */
    const commands = new Map();

    const registerCommand = (pluginId, spec, registerOptions = {}) => {
        if (!isPlainSpecObject(spec)) {
            throw new Error("Command spec must be a plain object.");
        }
        if (typeof spec.run !== "function") {
            throw new Error("Command run handler must be a function.");
        }
        const normalizedPluginId =
            typeof pluginId === "string" && pluginId.trim().length > 0 ? pluginId.trim() : null;
        if (normalizedPluginId === null && !registerOptions?.isBuiltIn) {
            throw new Error("Non-built-in commands must specify a non-empty plugin ID.");
        }
        const isExternal =
            normalizedPluginId !== null &&
            !Boolean(registerOptions?.isCore) &&
            !Boolean(registerOptions?.isBuiltIn);
        const rawId = validateCommandId(spec.id);
        const resolvedId =
            isExternal && !rawId.startsWith(`${normalizedPluginId}:`)
                ? `${normalizedPluginId}:${rawId}`
                : rawId;
        if (resolvedId.length > MAX_COMMAND_ID_LENGTH * 2 || FORBIDDEN_KEYS.has(resolvedId)) {
            throw new Error(`Invalid command ID ${resolvedId}.`);
        }
        if (commands.has(resolvedId)) {
            throw new Error(`Command ID ${resolvedId} is already registered.`);
        }
        if (isExternal && countCommandsForPlugin(commands, normalizedPluginId) >= MAX_COMMANDS_PER_EXTERNAL_PLUGIN) {
            throw new Error(
                `Plugin ${normalizedPluginId} exceeded maximum commands (${MAX_COMMANDS_PER_EXTERNAL_PLUGIN}).`
            );
        }
        const title = sanitizeBoundedText(spec.title, MAX_TITLE_LENGTH);
        if (title.length === 0) {
            throw new Error(`Command ${resolvedId} must declare a non-empty title.`);
        }
        const entry = {
            category: sanitizeBoundedText(spec.category, MAX_CATEGORY_LENGTH),
            description: sanitizeBoundedText(spec.description, MAX_DESCRIPTION_LENGTH),
            icon: sanitizeIconName(spec.icon),
            id: resolvedId,
            keywords: sanitizeKeywords(spec.keywords),
            pluginId: normalizedPluginId,
            run: spec.run,
            shortcut: sanitizeBoundedText(spec.shortcut, MAX_SHORTCUT_LENGTH),
            title,
            when: typeof spec.when === "function" ? spec.when : null,
        };
        commands.set(resolvedId, entry);

        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (commands.get(resolvedId) === entry) {
                commands.delete(resolvedId);
            }
        };
    };

    const unregisterPluginCommands = (pluginId) => {
        const normalizedPluginId =
            typeof pluginId === "string" && pluginId.trim().length > 0 ? pluginId.trim() : null;
        if (normalizedPluginId === null) {
            return 0;
        }
        let removedCount = 0;
        for (const [commandId, entry] of [...commands.entries()]) {
            if (entry.pluginId === normalizedPluginId) {
                commands.delete(commandId);
                removedCount += 1;
            }
        }
        return removedCount;
    };

    const getCommands = () => {
        /** @type {Array<Readonly<ShellCommandSnapshot>>} */
        const snapshots = [];
        for (const entry of commands.values()) {
            if (entry.when !== null && !evaluateWhenPredicate(entry.when)) {
                continue;
            }
            snapshots.push(
                Object.freeze({
                    category: entry.category,
                    description: entry.description,
                    icon: entry.icon,
                    id: entry.id,
                    keywords: entry.keywords,
                    pluginId: entry.pluginId,
                    shortcut: entry.shortcut,
                    title: entry.title,
                })
            );
        }
        snapshots.sort(compareCommandSnapshots);
        return Object.freeze(snapshots);
    };

    const executeCommand = (commandId) => {
        if (typeof commandId !== "string" || commandId.length === 0) {
            return false;
        }
        const entry = commands.get(commandId);
        if (!entry) {
            return false;
        }
        if (entry.when !== null && !evaluateWhenPredicate(entry.when)) {
            return false;
        }
        try {
            const result = entry.run();
            const maybePromise = /** @type {{ then?: unknown } | null} */ (result);
            if (
                maybePromise !== null &&
                typeof maybePromise === "object" &&
                typeof maybePromise.then === "function"
            ) {
                void Promise.resolve(result).catch((error) => {
                    onCommandError?.(commandId, error);
                });
            }
            return true;
        } catch (error) {
            onCommandError?.(commandId, error);
            return false;
        }
    };

    return {
        executeCommand,
        getCommands,
        registerCommand,
        unregisterPluginCommands,
    };
}

/**
 * Registers the built-in App Shell commands and returns a synchronized layout-preset command
 * updater plus a single combined disposer.
 * @param {ShellCommandRegistry} commandRegistry Active shell command registry.
 * @param {{ applyLayoutPreset: (presetId: string, presetName: string) => void, balanceSplits: () => void, clipboardClear?: () => boolean | void, clipboardCopy?: () => Promise<boolean> | boolean, clipboardCut?: () => Promise<boolean> | boolean, clipboardPaste?: () => Promise<unknown> | unknown, clipboardPasteAs?: () => Promise<unknown> | unknown, duplicateFocused: () => void, getLayoutPresets: () => Array<{ id: string, name: string }>, hasActiveVault?: () => boolean, hasClipboardContent?: () => boolean, openSettings: () => void, openShortcuts: () => void, openVaults: () => void, rebuildIndex?: () => Promise<unknown> | void, redoLayout: () => void, reloadPlugins: () => Promise<unknown> | void, savePreset: () => void, setSystemTheme: () => void, toggleHeaders: () => void, toggleMaximize: () => void, toggleTheme: () => void, undoLayout: () => void }} handlers Built-in command handlers.
 * @returns {{ dispose: () => void, syncPresetCommands: () => void }}
 */
export function registerBuiltInShellCommands(commandRegistry, handlers) {
    /** @type {Array<() => void>} */
    const builtInDisposers = [];
    /** @type {Array<() => void>} */
    let presetDisposers = [];
    let lastPresetSignature = "";

    const builtInSpecs = [
        {
            category: "Appearance",
            description: "Switch between dark and light shell themes.",
            icon: "sun",
            id: "shell:toggle-theme",
            keywords: ["color", "dark", "light", "theme"],
            run: handlers.toggleTheme,
            title: "Toggle dark / light theme",
        },
        {
            category: "Appearance",
            description: "Follow the operating system color scheme automatically.",
            icon: "monitor",
            id: "shell:theme-system",
            keywords: ["auto", "os", "system", "theme"],
            run: handlers.setSystemTheme,
            title: "Use system color theme",
        },
        {
            category: "Layout",
            description: "Reset all tiled split ratios in the active workspace to 50/50.",
            icon: "balance",
            id: "shell:balance-splits",
            keywords: ["50/50", "equal", "split", "tile"],
            run: handlers.balanceSplits,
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
            shortcut: "Alt+M",
            title: "Toggle maximum mode",
        },
        {
            category: "Layout",
            description: "Switch between pinned and hover-reveal desktop window headers.",
            icon: "eye",
            id: "shell:toggle-headers",
            keywords: ["auto", "chrome", "headers", "pinned"],
            run: handlers.toggleHeaders,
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
            title: "Save layout preset",
        },
        {
            category: "Shell",
            description: "Open the Stratomicon Settings modal.",
            icon: "settings",
            id: "shell:open-settings",
            keywords: ["config", "preferences", "settings"],
            run: handlers.openSettings,
            title: "Open settings",
        },
        {
            category: "Shell",
            description: "Open the Manage vaults modal to switch or create a vault.",
            icon: "vault",
            id: "shell:open-vaults",
            keywords: ["create", "open", "switch", "vault"],
            run: handlers.openVaults,
            title: "Manage vaults",
        },
        {
            category: "Shell",
            description: "Display the keyboard shortcut reference modal.",
            icon: "keyboard",
            id: "shell:open-shortcuts",
            keywords: ["help", "hotkeys", "keys", "shortcuts"],
            run: handlers.openShortcuts,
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
                      title: "Rebuild SQLite index",
                      when: () =>
                          typeof handlers.hasActiveVault === "function"
                              ? Boolean(handlers.hasActiveVault())
                              : true,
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

    return {
        dispose() {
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

function compareCommandSnapshots(left, right) {
    const categoryOrder = left.category.localeCompare(right.category, undefined, {
        sensitivity: "base",
    });
    if (categoryOrder !== 0) {
        return categoryOrder;
    }
    const titleOrder = left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
    if (titleOrder !== 0) {
        return titleOrder;
    }
    return left.id.localeCompare(right.id);
}

function countCommandsForPlugin(commands, pluginId) {
    let count = 0;
    for (const entry of commands.values()) {
        if (entry.pluginId === pluginId) {
            count += 1;
        }
    }
    return count;
}

function evaluateWhenPredicate(predicate) {
    try {
        return Boolean(predicate());
    } catch {
        return false;
    }
}

function isPlainSpecObject(spec) {
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(spec);
    return prototype === Object.prototype || prototype === null;
}

function sanitizeBoundedText(rawValue, maxLength) {
    if (typeof rawValue !== "string") {
        return "";
    }
    const cleaned = rawValue
        .replace(CONTROL_CHARS_STRIP_PATTERN, " ")
        .replace(WHITESPACE_COLLAPSE_PATTERN, " ")
        .trim();
    return cleaned.slice(0, maxLength);
}

function sanitizeIconName(rawIcon) {
    if (
        typeof rawIcon === "string" &&
        rawIcon.trim().length > 0 &&
        !CONTROL_CHARS_PATTERN.test(rawIcon)
    ) {
        return rawIcon.trim().slice(0, 48);
    }
    return "terminal";
}

function sanitizeKeywords(rawKeywords) {
    if (!Array.isArray(rawKeywords) || rawKeywords.length === 0) {
        return Object.freeze([]);
    }
    /** @type {Array<string>} */
    const cleaned = [];
    for (const item of rawKeywords) {
        if (cleaned.length >= MAX_KEYWORDS_COUNT) {
            break;
        }
        const keyword = sanitizeBoundedText(item, MAX_KEYWORD_LENGTH);
        if (keyword.length > 0) {
            cleaned.push(keyword);
        }
    }
    return Object.freeze(cleaned);
}

function validateCommandId(rawId) {
    if (typeof rawId !== "string") {
        throw new Error("Command ID must be a non-empty string.");
    }
    const trimmed = rawId.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_COMMAND_ID_LENGTH ||
        CONTROL_CHARS_PATTERN.test(trimmed) ||
        FORBIDDEN_KEYS.has(trimmed)
    ) {
        throw new Error(
            `Command ID must be a non-empty string up to ${MAX_COMMAND_ID_LENGTH} characters without control characters.`
        );
    }
    return trimmed;
}
