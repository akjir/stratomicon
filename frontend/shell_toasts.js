// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Bottom-right floating toast notice host replacing the legacy global bottom Status bar
 * (Decision 8A), supporting semantic tones and an optional inline Undo action.
 */

import { createShellIcon } from "./shell_icons.js";
import { sanitizeLabel } from "./tile_types.js";

const DEFAULT_TOAST_DURATION_MS = 4_200;
const ERROR_TOAST_DURATION_MS = 6_500;
const MAX_TOAST_MESSAGE_LENGTH = 280;

/**
 * Creates the floating toast notice controller.
 * @param {{ container: HTMLElement | null, documentObject: Document }} options Toast host options.
 * @returns {{ clear: () => void, dispose: () => void, getLastMessage: () => { message: string, tone: string } | null, show: (message: string, tone?: string, undoHandler?: (() => void) | null) => void }}
 */
export function createShellToastController(options) {
    const { container, documentObject } = options;
    let hostElement = container;
    let createdHost = false;
    if (!hostElement && documentObject.body) {
        hostElement = documentObject.createElement("div");
        hostElement.id = "tile-toast-host";
        hostElement.className = "tile-toast-host";
        hostElement.setAttribute("role", "status");
        hostElement.setAttribute("aria-live", "polite");
        documentObject.body.appendChild(hostElement);
        createdHost = true;
    }

    /** @type {AbortController | null} */
    let activeToastAbortController = null;
    /** @type {HTMLElement | null} */
    let activeToastElement = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let dismissTimer = null;
    /** @type {{ message: string, tone: string } | null} */
    let lastNotice = null;
    let disposed = false;
    let isHovered = false;
    let isFocusWithin = false;
    let remainingDurationMs = 0;
    let timerStartedAt = 0;

    const clearTimer = () => {
        if (dismissTimer !== null) {
            clearTimeout(dismissTimer);
            dismissTimer = null;
        }
    };

    const cleanupActiveToast = () => {
        clearTimer();
        if (activeToastAbortController !== null) {
            activeToastAbortController.abort();
            activeToastAbortController = null;
        }
        activeToastElement = null;
        isHovered = false;
        isFocusWithin = false;
        remainingDurationMs = 0;
        timerStartedAt = 0;
    };

    const clear = () => {
        cleanupActiveToast();
        if (hostElement) {
            hostElement.replaceChildren();
        }
    };

    const scheduleDismiss = (delayMs) => {
        clearTimer();
        if (disposed || !hostElement || !activeToastElement) {
            return;
        }
        timerStartedAt = Date.now();
        dismissTimer = setTimeout(() => {
            dismissTimer = null;
            if (!disposed) {
                clear();
            }
        }, delayMs);
        const timerHandle = /** @type {{ unref?: () => void }} */ (
            /** @type {unknown} */ (dismissTimer)
        );
        if (typeof timerHandle?.unref === "function") {
            timerHandle.unref();
        }
    };

    const pauseTimer = () => {
        if (dismissTimer === null) {
            return;
        }
        const elapsed = Math.max(0, Date.now() - timerStartedAt);
        remainingDurationMs = Math.max(0, remainingDurationMs - elapsed);
        clearTimer();
    };

    const resumeTimerIfIdle = () => {
        if (disposed || isHovered || isFocusWithin || dismissTimer !== null || !activeToastElement) {
            return;
        }
        scheduleDismiss(remainingDurationMs);
    };

    const show = (message, tone = "info", undoHandler = null) => {
        if (disposed) {
            return;
        }
        const text = sanitizeLabel(String(message ?? ""), MAX_TOAST_MESSAGE_LENGTH, "");
        const normalizedTone =
            tone === "error" || tone === "warn" || tone === "success" ? tone : "info";
        lastNotice = { message: text, tone: normalizedTone };
        cleanupActiveToast();
        if (!hostElement) {
            return;
        }
        if (text.length === 0) {
            hostElement.replaceChildren();
            return;
        }

        const toastAbortController = new AbortController();
        activeToastAbortController = toastAbortController;

        const toast = documentObject.createElement("div");
        toast.className = `tile-toast tile-toast-${normalizedTone}`;
        toast.dataset.tone = normalizedTone;
        activeToastElement = toast;

        const messageSpan = documentObject.createElement("span");
        messageSpan.className = "tile-toast-message";
        messageSpan.textContent = text;
        toast.appendChild(messageSpan);

        if (typeof undoHandler === "function") {
            const undoButton = documentObject.createElement("button");
            undoButton.type = "button";
            undoButton.className = "tile-toast-undo";
            undoButton.append(
                createShellIcon(documentObject, "undo", "ui-icon-xs"),
                documentObject.createTextNode("Undo")
            );
            undoButton.addEventListener(
                "click",
                () => {
                    clear();
                    try {
                        undoHandler();
                    } catch {
                        // Isolate toast undo callback failures.
                    }
                },
                { signal: toastAbortController.signal }
            );
            toast.appendChild(undoButton);
        }

        toast.addEventListener(
            "mouseenter",
            () => {
                isHovered = true;
                pauseTimer();
            },
            { signal: toastAbortController.signal }
        );
        toast.addEventListener(
            "mouseleave",
            () => {
                isHovered = false;
                resumeTimerIfIdle();
            },
            { signal: toastAbortController.signal }
        );
        toast.addEventListener(
            "focusin",
            () => {
                isFocusWithin = true;
                pauseTimer();
            },
            { signal: toastAbortController.signal }
        );
        toast.addEventListener(
            "focusout",
            (event) => {
                const nextFocused = /** @type {Node | null} */ (event?.relatedTarget ?? null);
                if (nextFocused && toast.contains(nextFocused)) {
                    return;
                }
                isFocusWithin = false;
                resumeTimerIfIdle();
            },
            { signal: toastAbortController.signal }
        );

        hostElement.replaceChildren(toast);
        remainingDurationMs =
            normalizedTone === "error" ? ERROR_TOAST_DURATION_MS : DEFAULT_TOAST_DURATION_MS;
        scheduleDismiss(remainingDurationMs);
    };

    return {
        clear,
        dispose() {
            disposed = true;
            clear();
            if (createdHost && hostElement?.parentNode) {
                hostElement.parentNode.removeChild(hostElement);
            }
        },
        getLastMessage: () => lastNotice,
        show,
    };
}
