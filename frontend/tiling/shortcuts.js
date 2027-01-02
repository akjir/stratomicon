// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Conflict-safe keyboard shortcut dispatcher using dedicated `Alt+` bindings (`Alt+1..9`,
 * `Alt+Shift+1..9`, `Alt+P`, `Alt+Shift+P`, `Alt+M`, `Alt+Arrow`, `Alt+Shift+Arrow`,
 * `Alt+Ctrl+Arrow`, `Alt+\`, `Alt+Shift+\`, `Alt+D`, `Alt+R`, `Alt+B`, `Alt+[`, `Alt+]`,
 * `Alt+/`, `Alt+H`, `Alt+Q`, `Alt+Z`, `Alt+Shift+Z`) plus `?` cheat-sheet modal rendering.
 */

import { attachModalFocusTrap, isEditableTarget } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";

export const PARAMETERIZED_SHELL_SHORTCUTS = Object.freeze([
    Object.freeze({
        category: "Workspace",
        description: "Switch directly to workspace slot 1 through 9.",
        icon: "workspace",
        id: "shell:shortcut:switch-workspace",
        keywords: Object.freeze(["slot", "switch", "workspace"]),
        shortLabel: "Switch WS",
        shortcut: "Alt+1..9",
        shortcuts: Object.freeze(["Alt+1..9"]),
        title: "Switch to workspace 1..9",
    }),
    Object.freeze({
        category: "Workspace",
        description: "Move the focused tiled window to workspace slot 1 through 9.",
        icon: "swap",
        id: "shell:shortcut:move-to-workspace",
        keywords: Object.freeze(["move", "send", "window", "workspace"]),
        shortLabel: "Move to WS",
        shortcut: "Alt+Shift+1..9",
        shortcuts: Object.freeze(["Alt+Shift+1..9"]),
        title: "Move focused window to workspace 1..9",
    }),
    Object.freeze({
        category: "Layout",
        description: "Move keyboard focus to the nearest tiled window in the chosen direction.",
        icon: "arrow-right",
        id: "shell:shortcut:focus-neighbor",
        keywords: Object.freeze(["arrow", "focus", "navigate", "neighbor", "tile"]),
        shortLabel: "Focus tile",
        shortcut: "Alt+Arrow",
        shortcuts: Object.freeze(["Alt+Arrow"]),
        title: "Focus spatial neighbor tile",
    }),
    Object.freeze({
        category: "Layout",
        description: "Swap the focused tiled window with its spatial neighbor in the chosen direction.",
        icon: "swap",
        id: "shell:shortcut:swap-neighbor",
        keywords: Object.freeze(["arrow", "move", "neighbor", "swap", "tile"]),
        shortLabel: "Swap tile",
        shortcut: "Alt+Shift+Arrow",
        shortcuts: Object.freeze(["Alt+Shift+Arrow"]),
        title: "Swap focused tile with neighbor",
    }),
    Object.freeze({
        category: "Layout",
        description: "Adjust the nearest matching split ratio around the focused tiled window.",
        icon: "columns",
        id: "shell:shortcut:resize-split",
        keywords: Object.freeze(["arrow", "ratio", "resize", "split", "tile"]),
        shortLabel: "Resize split",
        shortcut: "Alt+Ctrl+Arrow",
        shortcuts: Object.freeze(["Alt+Ctrl+Arrow"]),
        title: "Resize focused tile split",
    }),
    Object.freeze({
        category: "Layout",
        description: "Drag any tiled window from anywhere inside its frame to re-tile or swap.",
        icon: "grip",
        id: "shell:shortcut:drag-tile",
        keywords: Object.freeze(["drag", "hyprland", "move", "tile"]),
        shortLabel: "Drag tile",
        shortcut: "Alt+Drag",
        shortcuts: Object.freeze(["Alt+Drag"]),
        title: "Drag any tile directly",
    }),
]);

export const SHORTCUT_CHEAT_SHEET = Object.freeze([
    {
        items: [
            { description: "Switch to workspace 1 through 9", keys: ["Alt+1..9"] },
            {
                description: "Move focused window to workspace 1..9",
                keys: ["Alt+Shift+1..9"],
            },
            { description: "Open fast window switcher", keys: ["Alt+P"] },
            { description: "Open command palette", keys: ["Alt+Shift+P"] },
            { description: "Toggle Maximum Mode", keys: ["Alt+M"] },
        ],
        title: "Workspaces and navigation",
    },
    {
        items: [
            { description: "Focus spatial neighbor tile", keys: ["Alt+Arrow"] },
            { description: "Swap focused tile with neighbor", keys: ["Alt+Shift+Arrow"] },
            { description: "Resize focused tile split", keys: ["Alt+Ctrl+Arrow"] },
            { description: "Split focused tile horizontally", keys: ["Alt+\\"] },
            { description: "Split below", keys: ["Alt+Shift+\\"] },
            { description: "Duplicate focused window", keys: ["Alt+D"] },
            { description: "Flip split direction (row / column)", keys: ["Alt+R"] },
            { description: "Balance all split ratios to 50/50", keys: ["Alt+B"] },
            { description: "Drag any tile directly (Hyprland move)", keys: ["Alt+Drag"] },
        ],
        title: "Window tiling",
    },
    {
        items: [
            { description: "Toggle focused window left drawer", keys: ["Alt+["] },
            { description: "Toggle focused window right drawer", keys: ["Alt+]"] },
            { description: "Toggle focused window bottom drawer", keys: ["Alt+/"] },
            { description: "Toggle Window Shell full mode", keys: ["Alt+F"] },
            { description: "Toggle app-window fullscreen", keys: ["Alt+Shift+F"] },
            { description: "Toggle true screen fullscreen", keys: ["F11", "Alt+Ctrl+F"] },
            { description: "Toggle pinned vs hover-reveal window headers", keys: ["Alt+H"] },
            { description: "Close focused window", keys: ["Alt+Q"] },
            { description: "Undo last layout or close action", keys: ["Alt+Z"] },
            { description: "Redo last undone layout action", keys: ["Alt+Shift+Z"] },
            { description: "Show this shortcut reference", keys: ["?"] },
        ],
        title: "Window shell and actions",
    },
]);

/**
 * Attaches global keyboard shortcuts with editable-target, IME, and modal guards.
 * @param {{ actions: Record<string, Function>, documentObject: Document, isModalOpen: () => boolean }} options Shortcut configuration.
 * @returns {{ dispatchSyntheticKeyDown: (shortcut: SandboxShortcutPayload) => boolean, dispose: () => void }}
 */
export function bindTileShortcuts(options) {
    const { actions, documentObject, isModalOpen } = options;

    const handleKeyDown = (event) => {
        if (!event || event.isComposing || event.key === "Process" || event.defaultPrevented) {
            return;
        }
        if (event.key === "Escape") {
            if (actions.handleEscape()) {
                event.preventDefault();
            }
            return;
        }
        if (isModalOpen()) {
            return;
        }

        if (
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            event.key === "F11"
        ) {
            event.preventDefault();
            actions.toggleOsFullscreenMode?.();
            return;
        }

        const inEditable = isEditableTarget(
            typeof event.composedPath === "function" ? event : event.target
        );
        if (!inEditable && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === "?") {
            event.preventDefault();
            actions.openShortcuts();
            return;
        }

        if (
            Boolean(event.altKey) &&
            Boolean(event.ctrlKey) &&
            !event.metaKey &&
            !event.shiftKey &&
            String(event.key ?? "").toLowerCase() === "f"
        ) {
            event.preventDefault();
            actions.toggleOsFullscreenMode?.();
            return;
        }

        if (
            Boolean(event.altKey) &&
            Boolean(event.ctrlKey) &&
            !event.metaKey &&
            !event.shiftKey &&
            isArrowKey(event.key)
        ) {
            event.preventDefault();
            actions.resizeFocused?.(mapArrowToDirection(event.key));
            return;
        }

        const altOnly = Boolean(event.altKey) && !event.ctrlKey && !event.metaKey;
        if (!altOnly) {
            return;
        }

        const digit = resolveDigitKey(event);
        if (digit !== null) {
            event.preventDefault();
            if (event.shiftKey) {
                actions.moveFocusedToWorkspace(digit);
            } else {
                actions.switchWorkspace(digit);
            }
            return;
        }

        const lowerKey = String(event.key ?? "").toLowerCase();

        if (lowerKey === "p") {
            event.preventDefault();
            if (event.shiftKey) {
                actions.openCommandPalette?.();
            } else {
                actions.openFastSwitcher();
            }
            return;
        }

        if (!event.shiftKey && lowerKey === "d") {
            event.preventDefault();
            actions.duplicateFocused?.();
            return;
        }

        if (!event.shiftKey && lowerKey === "m") {
            event.preventDefault();
            actions.toggleMaximizeMode();
            return;
        }

        if (lowerKey === "f") {
            event.preventDefault();
            if (event.shiftKey) {
                actions.toggleAppFullscreenMode?.();
            } else {
                actions.togglePaneFullMode?.();
            }
            return;
        }

        if (!event.shiftKey && lowerKey === "h") {
            event.preventDefault();
            actions.toggleHeaderVisibility();
            return;
        }

        if (isArrowKey(event.key)) {
            const direction = mapArrowToDirection(event.key);
            event.preventDefault();
            if (event.shiftKey) {
                actions.swapNeighbor(direction);
            } else {
                actions.focusNeighbor(direction);
            }
            return;
        }

        if (event.key === "\\" || event.code === "Backslash") {
            event.preventDefault();
            actions.splitFocused(event.shiftKey ? "bottom" : "right");
            return;
        }

        if (!event.shiftKey && !inEditable && lowerKey === "r") {
            event.preventDefault();
            actions.toggleSplitAxis();
            return;
        }

        if (!event.shiftKey && lowerKey === "b") {
            event.preventDefault();
            actions.balanceSplits();
            return;
        }

        if (!event.shiftKey && lowerKey === "q") {
            event.preventDefault();
            actions.closeFocused();
            return;
        }

        if (event.key === "[") {
            event.preventDefault();
            actions.toggleFocusedDrawer("left");
            return;
        }

        if (event.key === "]") {
            event.preventDefault();
            actions.toggleFocusedDrawer("right");
            return;
        }

        if (event.key === "/") {
            event.preventDefault();
            actions.toggleFocusedDrawer("bottom");
            return;
        }

        if (lowerKey === "z") {
            event.preventDefault();
            if (event.shiftKey) {
                actions.redoLayout?.();
            } else {
                actions.undoLayout();
            }
        }
    };

    const dispatchSyntheticKeyDown = (shortcut) => {
        if (!shortcut || typeof shortcut !== "object" || typeof shortcut.key !== "string") {
            return false;
        }
        let prevented = false;
        handleKeyDown({
            altKey: Boolean(shortcut.altKey),
            code: typeof shortcut.code === "string" ? shortcut.code : "",
            ctrlKey: Boolean(shortcut.ctrlKey),
            defaultPrevented: false,
            isComposing: false,
            key: shortcut.key,
            metaKey: Boolean(shortcut.metaKey),
            preventDefault() {
                prevented = true;
            },
            shiftKey: Boolean(shortcut.shiftKey),
            target: null,
        });
        return prevented;
    };

    documentObject.addEventListener("keydown", handleKeyDown);
    return {
        dispatchSyntheticKeyDown,
        dispose() {
            documentObject.removeEventListener("keydown", handleKeyDown);
        },
    };
}

/**
 * Builds the Shell-owned keyboard shortcuts cheat-sheet modal controller.
 * @param {Document} documentObject DOM document root.
 * @param {{ onModalStateChange?: (() => void) | null }} [options] Optional modal state callback.
 * @returns {{ close: () => void, dispose: () => void, isOpen: () => boolean, open: () => void }}
 */
export function createShortcutsModal(documentObject, options = {}) {
    const onModalStateChange =
        typeof options?.onModalStateChange === "function" ? options.onModalStateChange : null;
    const backdrop = documentObject.createElement("div");
    backdrop.className = "tile-switcher-backdrop tile-shortcuts-backdrop";
    backdrop.hidden = true;

    const dialog = documentObject.createElement("section");
    dialog.className = "tile-shortcuts-dialog";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "Keyboard shortcuts");

    const head = documentObject.createElement("div");
    head.className = "tile-shortcuts-head";
    const title = documentObject.createElement("h2");
    title.className = "tile-shortcuts-title";
    title.textContent = "Keyboard shortcuts";

    const closeBtn = documentObject.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tile-win-btn";
    closeBtn.setAttribute("aria-label", "Close shortcuts");
    closeBtn.appendChild(createShellIcon(documentObject, "close", "ui-icon-xs"));
    head.append(title, closeBtn);

    const body = documentObject.createElement("div");
    body.className = "tile-shortcuts-body";
    for (const section of SHORTCUT_CHEAT_SHEET) {
        const block = documentObject.createElement("div");
        block.className = "tile-shortcuts-section";
        const heading = documentObject.createElement("h3");
        heading.className = "tile-shortcuts-section-title";
        heading.textContent = section.title;
        block.appendChild(heading);

        for (const item of section.items) {
            const row = documentObject.createElement("div");
            row.className = "tile-shortcuts-row";
            const desc = documentObject.createElement("span");
            desc.textContent = item.description;
            const keysWrap = documentObject.createElement("span");
            keysWrap.className = "tile-shortcuts-keys";
            for (const keyText of item.keys) {
                const kbd = documentObject.createElement("kbd");
                kbd.className = "skit-kbd";
                kbd.textContent = keyText;
                keysWrap.appendChild(kbd);
            }
            row.append(desc, keysWrap);
            block.appendChild(row);
        }
        body.appendChild(block);
    }

    dialog.append(head, body);
    backdrop.appendChild(dialog);
    documentObject.body?.appendChild(backdrop);

    const focusTrap = attachModalFocusTrap(documentObject, dialog, {
        isActive: () => !backdrop.hidden,
    });

    const close = () => {
        if (backdrop.hidden) {
            return;
        }
        backdrop.hidden = true;
        onModalStateChange?.();
        focusTrap.deactivate(true);
    };

    closeBtn.addEventListener("click", close);
    backdrop.addEventListener("click", (event) => {
        if (event.target === backdrop) {
            close();
        }
    });
    dialog.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            close();
        }
    });

    return {
        close,
        dispose: () => {
            const wasOpen = !backdrop.hidden;
            backdrop.hidden = true;
            focusTrap.deactivate(false);
            backdrop.remove();
            if (wasOpen) {
                onModalStateChange?.();
            }
        },
        isOpen: () => !backdrop.hidden,
        open: () => {
            if (backdrop.hidden) {
                backdrop.hidden = false;
                onModalStateChange?.();
                focusTrap.activate(closeBtn);
            } else {
                closeBtn.focus?.();
            }
        },
    };
}

function isArrowKey(key) {
    return key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown";
}

function mapArrowToDirection(key) {
    if (key === "ArrowLeft") {
        return "left";
    }
    if (key === "ArrowRight") {
        return "right";
    }
    if (key === "ArrowUp") {
        return "up";
    }
    return "down";
}

function resolveDigitKey(event) {
    if (typeof event.code === "string" && /^Digit[1-9]$/.test(event.code)) {
        return Number.parseInt(event.code.slice(5), 10);
    }
    if (typeof event.key === "string" && /^[1-9]$/.test(event.key)) {
        return Number.parseInt(event.key, 10);
    }
    return null;
}
