// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Transient bottom-right floating notification stack with inline Undo buttons, bounded
 * concurrency (`MAX_VISIBLE_TOASTS = 3`), and independent hover/focus timer pausing so
 * follow-up status messages never overwrite an active Undo prompt.
 */

import { createShellIcon } from "../shared/icons.js";
import { sanitizeLabel } from "./types.js";

const DEFAULT_TOAST_DURATION_MS = 4200;
const ERROR_TOAST_DURATION_MS = 6500;
const MAX_TOAST_MESSAGE_LENGTH = 280;
const MAX_VISIBLE_TOASTS = 3;

/**
 * Creates the Shell-owned floating toast controller.
 * @param {{ container?: HTMLElement | null, documentObject: Document, hostElement?: HTMLElement | null, onError?: ((topic: string, error: unknown) => void) | null }} options Toast host options.
 * @returns {{ clear: () => void, dispose: () => void, getLastMessage: () => { message: string, tone: string } | null, show: (message: string, tone?: string, undoHandler?: (() => void) | null) => void }}
 */
export function createShellToastController(options) {
    const { documentObject, onError = null } = options;
    const reportError = (topic, error) => {
        if (typeof onError !== "function") {
            return;
        }
        try {
            onError(topic, error);
        } catch {
            // Isolate diagnostic reporter failures from toast stability.
        }
    };
    let hostElement = options.hostElement ?? options.container ?? null;
    let createdHost = false;
    if (!hostElement && documentObject?.body) {
        hostElement = documentObject.createElement("div");
        hostElement.className = "tile-toast-host";
        hostElement.setAttribute("role", "status");
        hostElement.setAttribute("aria-live", "polite");
        hostElement.setAttribute("aria-atomic", "false");
        documentObject.body.appendChild(hostElement);
        createdHost = true;
    }

    /** @type {Array<{ abortController: AbortController, dismissTimer: ReturnType<typeof setTimeout> | null, element: HTMLElement, hasUndo: boolean, isFocusWithin: boolean, isHovered: boolean, remainingDurationMs: number, timerStartedAt: number }>} */
    const activeEntries = [];
    /** @type {{ message: string, tone: string } | null} */
    let lastNotice = null;
    let disposed = false;

    const removeEntry = (entry) => {
        const index = activeEntries.indexOf(entry);
        if (index >= 0) {
            activeEntries.splice(index, 1);
        }
        if (entry.dismissTimer !== null) {
            clearTimeout(entry.dismissTimer);
            entry.dismissTimer = null;
        }
        entry.abortController.abort();
        entry.element.remove();
    };

    const clear = () => {
        for (const entry of [...activeEntries]) {
            removeEntry(entry);
        }
        if (hostElement) {
            hostElement.replaceChildren();
        }
    };

    const scheduleEntryDismiss = (entry, delayMs) => {
        if (entry.dismissTimer !== null) {
            clearTimeout(entry.dismissTimer);
            entry.dismissTimer = null;
        }
        if (disposed || delayMs <= 0) {
            removeEntry(entry);
            return;
        }
        entry.timerStartedAt = Date.now();
        entry.dismissTimer = setTimeout(() => {
            entry.dismissTimer = null;
            if (!disposed) {
                removeEntry(entry);
            }
        }, delayMs);
        const timerHandle = /** @type {{ unref?: () => void }} */ (
            /** @type {unknown} */ (entry.dismissTimer)
        );
        if (typeof timerHandle?.unref === "function") {
            timerHandle.unref();
        }
    };

    const pauseEntryTimer = (entry) => {
        if (entry.dismissTimer === null) {
            return;
        }
        const elapsed = Math.max(0, Date.now() - entry.timerStartedAt);
        entry.remainingDurationMs = Math.max(0, entry.remainingDurationMs - elapsed);
        clearTimeout(entry.dismissTimer);
        entry.dismissTimer = null;
    };

    const resumeEntryTimerIfIdle = (entry) => {
        if (disposed || entry.isHovered || entry.isFocusWithin || entry.dismissTimer !== null) {
            return;
        }
        if (!activeEntries.includes(entry)) {
            return;
        }
        scheduleEntryDismiss(entry, entry.remainingDurationMs);
    };

    const evictOldestIfAtCapacity = () => {
        while (activeEntries.length >= MAX_VISIBLE_TOASTS) {
            const nonUndoIndex = activeEntries.findIndex((item) => !item.hasUndo);
            const victimIndex = nonUndoIndex >= 0 ? nonUndoIndex : 0;
            removeEntry(activeEntries[victimIndex]);
        }
    };

    /**
     * @param {string} message
     * @param {string} [tone]
     * @param {(() => void) | null} [undoHandler]
     */
    const show = (message, tone = "info", undoHandler = null) => {
        if (disposed) {
            return;
        }
        const text = sanitizeLabel(String(message ?? ""), MAX_TOAST_MESSAGE_LENGTH, "");
        const normalizedTone =
            tone === "error" || tone === "warn" || tone === "success" ? tone : "info";
        lastNotice = { message: text, tone: normalizedTone };
        if (!hostElement) {
            return;
        }
        if (text.length === 0) {
            clear();
            return;
        }

        evictOldestIfAtCapacity();

        const abortController = new AbortController();
        const toast = documentObject.createElement("div");
        toast.className = `tile-toast tile-toast-${normalizedTone}`;
        toast.dataset.tone = normalizedTone;

        const messageSpan = documentObject.createElement("span");
        messageSpan.className = "tile-toast-message";
        messageSpan.textContent = text;
        toast.appendChild(messageSpan);

        const durationMs =
            normalizedTone === "error" ? ERROR_TOAST_DURATION_MS : DEFAULT_TOAST_DURATION_MS;
        const entry = {
            abortController,
            dismissTimer: null,
            element: toast,
            hasUndo: typeof undoHandler === "function",
            isFocusWithin: false,
            isHovered: false,
            remainingDurationMs: durationMs,
            timerStartedAt: Date.now(),
        };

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
                    removeEntry(entry);
                    try {
                        undoHandler();
                    } catch (error) {
                        reportError("toast.undo_failed", error);
                    }
                },
                { signal: abortController.signal }
            );
            toast.appendChild(undoButton);
        }

        toast.addEventListener(
            "mouseenter",
            () => {
                entry.isHovered = true;
                pauseEntryTimer(entry);
            },
            { signal: abortController.signal }
        );
        toast.addEventListener(
            "mouseleave",
            () => {
                entry.isHovered = false;
                resumeEntryTimerIfIdle(entry);
            },
            { signal: abortController.signal }
        );
        toast.addEventListener(
            "focusin",
            () => {
                entry.isFocusWithin = true;
                pauseEntryTimer(entry);
            },
            { signal: abortController.signal }
        );
        toast.addEventListener(
            "focusout",
            (event) => {
                const nextFocused = /** @type {Node | null} */ (event?.relatedTarget ?? null);
                if (nextFocused && toast.contains(nextFocused)) {
                    return;
                }
                entry.isFocusWithin = false;
                resumeEntryTimerIfIdle(entry);
            },
            { signal: abortController.signal }
        );

        activeEntries.push(entry);
        hostElement.appendChild(toast);
        scheduleEntryDismiss(entry, durationMs);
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
