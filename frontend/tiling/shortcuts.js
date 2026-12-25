// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Conflict-safe keyboard shortcut dispatcher using dedicated `Alt+` bindings (`Alt+1..9`,
 * `Alt+Shift+1..9`, `Alt+P`, `Alt+M`, `Alt+Arrow`, `Alt+\`, `Alt+R`, `Alt+B`, `Alt+[`,
 * `Alt+]`, `Alt+H`, `Alt+Q`, `Alt+Z`) plus `?` cheat-sheet modal rendering.
 */

import { createShellIcon } from "../shared/icons.js";

export const SHORTCUT_CHEAT_SHEET = Object.freeze([
    {
        items: [
            { description: "Switch to workspace 1 through 9", keys: ["Alt+1..9"] },
            {
                description: "Move focused window to workspace 1..9",
                keys: ["Alt+Shift+1..9"],
            },
            { description: "Open fast window switcher", keys: ["Alt+P"] },
            { description: "Toggle Maximum Mode", keys: ["Alt+M"] },
        ],
        title: "Workspaces and navigation",
    },
    {
        items: [
            { description: "Focus spatial neighbor tile", keys: ["Alt+Arrow"] },
            { description: "Swap focused tile with neighbor", keys: ["Alt+Shift+Arrow"] },
            { description: "Split focused tile horizontally", keys: ["Alt+\\"] },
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
            { description: "Toggle pinned vs hover-reveal window headers", keys: ["Alt+H"] },
            { description: "Close focused window", keys: ["Alt+Q"] },
            { description: "Undo last layout or close action", keys: ["Alt+Z"] },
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

        const inEditable = isEditableElement(event);
        if (!inEditable && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === "?") {
            event.preventDefault();
            actions.openShortcuts();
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

        if (!event.shiftKey && lowerKey === "p") {
            event.preventDefault();
            actions.openFastSwitcher();
            return;
        }

        if (!event.shiftKey && lowerKey === "m") {
            event.preventDefault();
            actions.toggleMaximizeMode();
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

        if (!event.shiftKey && lowerKey === "z") {
            event.preventDefault();
            actions.undoLayout();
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
                kbd.className = "tile-kbd";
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

    /** @type {HTMLElement | null} */
    let previousFocusElement = null;

    const close = () => {
        if (backdrop.hidden) {
            return;
        }
        backdrop.hidden = true;
        onModalStateChange?.();
        const restoreTarget = previousFocusElement;
        previousFocusElement = null;
        if (
            restoreTarget &&
            typeof restoreTarget.focus === "function" &&
            restoreTarget.isConnected !== false
        ) {
            restoreTarget.focus();
        }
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
            close();
            return;
        }
        if (event.key !== "Tab") {
            return;
        }
        const focusable = collectFocusableElements(dialog);
        if (focusable.length === 0) {
            event.preventDefault();
            return;
        }
        const firstElement = focusable[0];
        const lastElement = focusable[focusable.length - 1];
        const activeElement = documentObject.activeElement;
        if (event.shiftKey) {
            if (activeElement === firstElement || !dialog.contains(activeElement)) {
                event.preventDefault();
                lastElement.focus?.();
            }
        } else if (activeElement === lastElement || !dialog.contains(activeElement)) {
            event.preventDefault();
            firstElement.focus?.();
        }
    });

    return {
        close,
        dispose: () => {
            const wasOpen = !backdrop.hidden;
            backdrop.hidden = true;
            previousFocusElement = null;
            backdrop.remove();
            if (wasOpen) {
                onModalStateChange?.();
            }
        },
        isOpen: () => !backdrop.hidden,
        open: () => {
            if (backdrop.hidden) {
                previousFocusElement = /** @type {HTMLElement | null} */ (
                    documentObject.activeElement ?? null
                );
                backdrop.hidden = false;
                onModalStateChange?.();
            }
            closeBtn.focus?.();
        },
    };
}

function collectFocusableElements(container) {
    const candidates = container.querySelectorAll?.(
        "button, [href], input, select, textarea, [tabindex]"
    );
    if (!candidates) {
        return [];
    }
    /** @type {Array<HTMLElement>} */
    const focusable = [];
    for (const candidate of candidates) {
        if (
            candidate.disabled ||
            candidate.hidden ||
            candidate.getAttribute?.("tabindex") === "-1"
        ) {
            continue;
        }
        focusable.push(candidate);
    }
    return focusable;
}

function isArrowKey(key) {
    return key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown";
}

function isEditableElement(eventOrTarget) {
    if (!eventOrTarget || typeof eventOrTarget !== "object") {
        return false;
    }
    const resolvedTarget =
        typeof eventOrTarget.composedPath === "function"
            ? (eventOrTarget.composedPath()[0] ?? eventOrTarget.target)
            : "target" in eventOrTarget
              ? eventOrTarget.target
              : eventOrTarget;
    if (!resolvedTarget || typeof resolvedTarget !== "object") {
        return false;
    }
    const element = /** @type {HTMLElement} */ (resolvedTarget);
    const tag = element.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        return true;
    }
    return Boolean(element.isContentEditable || element.parentElement?.isContentEditable);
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
