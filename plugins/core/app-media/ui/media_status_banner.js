// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared accessible media viewer status banner controller rendering selectable error/warning
 * diagnostics with compact Copy and Dismiss icon buttons across Video, Audio, and Image viewers.
 */

import { createMediaIcon } from "./media_icons.js";

const DEFAULT_COPIED_RESET_MS = 1_600;
const SAFE_DIAGNOSTIC_CODE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * @typedef {"error" | "warn"} MediaStatusBannerTone
 * @typedef {{
 *   dispose: () => void,
 *   reset: () => void,
 *   update: (state: { message: string, tone: MediaStatusBannerTone }) => void,
 * }} MediaStatusBannerController
 */

/**
 * Mounts structured status banner text, compact Copy and Dismiss icon buttons, clipboard
 * feedback, and per-message dismissal tracking onto `options.banner`.
 * @param {{
 *   banner: HTMLElement,
 *   copiedResetMs?: number,
 *   documentObject: Document,
 *   globalObject?: StratomiconGlobalObject,
 *   log?: Readonly<PluginLogApi> | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Status banner dependencies.
 * @returns {MediaStatusBannerController}
 */
export function createMediaStatusBannerController(options) {
    const { banner, documentObject, log = null, shell = null, ui = null } = options;
    const globalObject = options.globalObject ?? globalThis;
    const copiedResetMs =
        typeof options.copiedResetMs === "number" &&
        Number.isFinite(options.copiedResetMs) &&
        options.copiedResetMs >= 0
            ? options.copiedResetMs
            : DEFAULT_COPIED_RESET_MS;
    const setTimer =
        typeof globalObject?.setTimeout === "function"
            ? (callback, delay) => globalObject.setTimeout(callback, delay)
            : (callback, delay) => setTimeout(callback, delay);
    const clearTimer =
        typeof globalObject?.clearTimeout === "function"
            ? (timerId) => globalObject.clearTimeout(timerId)
            : (timerId) => clearTimeout(timerId);

    const textNode = documentObject.createElement("span");
    textNode.className = "media-viewer-status-text";

    const actionsNode = documentObject.createElement("div");
    actionsNode.className = "media-viewer-status-actions";

    const copyButton = buildStatusActionButton(documentObject, ui, {
        action: "copy-status",
        ariaLabel: "Copy message",
        icon: "copy",
    });
    copyButton.setAttribute("data-copied", "false");

    const dismissButton = buildStatusActionButton(documentObject, ui, {
        action: "dismiss-status",
        ariaLabel: "Dismiss message",
        icon: "close",
    });

    actionsNode.append(copyButton, dismissButton);
    banner.replaceChildren(textNode, actionsNode);

    const abortController = new AbortController();
    let activeMessage = "";
    /** @type {MediaStatusBannerTone | ""} */
    let activeTone = "";
    let copiedFeedbackActive = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let copiedTimerId = null;
    let dismissedKey = "";
    let disposed = false;

    const clearCopiedTimer = () => {
        if (copiedTimerId !== null) {
            clearTimer(copiedTimerId);
            copiedTimerId = null;
        }
    };

    const resetCopiedFeedback = () => {
        clearCopiedTimer();
        if (!copiedFeedbackActive) {
            return;
        }
        copiedFeedbackActive = false;
        syncCopyButtonVisual(copyButton, documentObject, ui, false);
    };

    const hideBanner = () => {
        textNode.textContent = "";
        banner.removeAttribute("data-tone");
        banner.hidden = true;
    };

    const handleCopyClick = async () => {
        if (disposed || activeMessage.length === 0) {
            return;
        }
        const messageToCopy = activeMessage;
        const capturedKey = buildStatusKey(activeTone, activeMessage);
        const capturedEpoch = readVaultEpoch(shell);
        const isStale = () =>
            disposed ||
            activeMessage !== messageToCopy ||
            buildStatusKey(activeTone, activeMessage) !== capturedKey ||
            readVaultEpoch(shell) !== capturedEpoch;

        let copied = false;
        try {
            copied = await writeStatusTextToClipboard(messageToCopy, shell, globalObject);
        } catch (error) {
            void log?.warn?.(
                "media.status_copy_failed",
                {
                    code: sanitizeClipboardErrorCode(error),
                },
                "Failed to copy media status message to clipboard."
            );
            if (!isStale()) {
                resetCopiedFeedback();
                shell?.notify?.("Could not copy message to clipboard.", "warn");
            }
            return;
        }

        if (isStale()) {
            return;
        }
        if (!copied) {
            resetCopiedFeedback();
            shell?.notify?.("Could not copy message to clipboard.", "warn");
            return;
        }

        copiedFeedbackActive = true;
        syncCopyButtonVisual(copyButton, documentObject, ui, true);
        clearCopiedTimer();
        copiedTimerId = setTimer(() => {
            copiedTimerId = null;
            if (!disposed) {
                copiedFeedbackActive = false;
                syncCopyButtonVisual(copyButton, documentObject, ui, false);
            }
        }, copiedResetMs);
        /** @type {{ unref?: () => void } | null} */ (/** @type {unknown} */ (copiedTimerId))?.unref?.();
        shell?.notify?.("Copied diagnostic message.", "info");
    };

    const handleDismissClick = () => {
        if (disposed || activeMessage.length === 0) {
            return;
        }
        const activeElement = /** @type {Node | null} */ (documentObject.activeElement ?? null);
        const focusInsideBanner =
            activeElement !== null &&
            (activeElement === banner || banner.contains?.(activeElement) === true);
        dismissedKey = buildStatusKey(activeTone, activeMessage);
        resetCopiedFeedback();
        banner.hidden = true;
        if (focusInsideBanner) {
            const parentShell = /** @type {HTMLElement | null} */ (banner.parentNode ?? null);
            if (typeof parentShell?.focus === "function") {
                try {
                    parentShell.focus({ preventScroll: true });
                } catch {
                    parentShell.focus();
                }
            }
        }
    };

    copyButton.addEventListener(
        "click",
        () => {
            void handleCopyClick();
        },
        { signal: abortController.signal }
    );
    dismissButton.addEventListener("click", handleDismissClick, {
        signal: abortController.signal,
    });

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            clearCopiedTimer();
            abortController.abort();
        },
        reset() {
            if (disposed) {
                return;
            }
            activeMessage = "";
            activeTone = "";
            dismissedKey = "";
            resetCopiedFeedback();
            hideBanner();
        },
        update(state) {
            if (disposed) {
                return;
            }
            const nextMessage = typeof state?.message === "string" ? state.message : "";
            const nextTone = state?.tone === "warn" ? "warn" : "error";
            if (nextMessage.length === 0) {
                activeMessage = "";
                activeTone = "";
                resetCopiedFeedback();
                hideBanner();
                return;
            }
            const previousKey = buildStatusKey(activeTone, activeMessage);
            const nextKey = buildStatusKey(nextTone, nextMessage);
            if (nextKey !== previousKey) {
                resetCopiedFeedback();
            }
            activeMessage = nextMessage;
            activeTone = nextTone;
            textNode.textContent = nextMessage;
            banner.setAttribute("data-tone", nextTone);
            banner.setAttribute("role", nextTone === "warn" ? "status" : "alert");
            if (dismissedKey === nextKey) {
                banner.hidden = true;
                return;
            }
            dismissedKey = "";
            banner.hidden = false;
        },
    };
}

/**
 * Builds a compact monochrome icon button for status banner actions.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ action: string, ariaLabel: string, icon: string }} config Button descriptor.
 * @returns {HTMLButtonElement}
 */
function buildStatusActionButton(documentObject, ui, config) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "media-viewer-status-btn";
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.ariaLabel);
    button.title = config.ariaLabel;
    button.appendChild(createMediaIcon(documentObject, config.icon, { size: "xs", ui }));
    return button;
}

/**
 * Builds a canonical deduplication key combining banner severity and message text.
 * @param {MediaStatusBannerTone | ""} tone Banner tone token.
 * @param {string} message Banner message string.
 * @returns {string}
 */
function buildStatusKey(tone, message) {
    return message.length > 0 ? `${tone}:${message}` : "";
}

/**
 * Reads the current `vault_epoch` when exposed by the host shell API.
 * @param {Partial<ShellPluginApi> | null} shell Optional host shell API.
 * @returns {number | null}
 */
function readVaultEpoch(shell) {
    return typeof shell?.getVaultEpoch === "function" ? (shell.getVaultEpoch() ?? null) : null;
}

/**
 * Extracts a safe, path-free diagnostic error code from a clipboard rejection.
 * @param {unknown} error Caught rejection value.
 * @returns {string}
 */
function sanitizeClipboardErrorCode(error) {
    const candidate =
        typeof (/** @type {any} */ (error)?.code) === "string"
            ? String(/** @type {any} */ (error).code).trim()
            : typeof (/** @type {any} */ (error)?.name) === "string"
              ? String(/** @type {any} */ (error).name).trim()
              : "";
    return SAFE_DIAGNOSTIC_CODE_PATTERN.test(candidate) ? candidate : "clipboard_write_failed";
}

/**
 * Updates the Copy button icon and accessible labels in place.
 * @param {HTMLButtonElement} button Copy button element.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {boolean} copied Whether copied feedback is currently active.
 */
function syncCopyButtonVisual(button, documentObject, ui, copied) {
    const nextState = copied ? "true" : "false";
    if (button.getAttribute("data-copied") === nextState) {
        return;
    }
    button.setAttribute("data-copied", nextState);
    const label = copied ? "Copied message" : "Copy message";
    button.setAttribute("aria-label", label);
    button.title = label;
    button.replaceChildren(
        createMediaIcon(documentObject, copied ? "check" : "copy", { size: "xs", ui })
    );
}

/**
 * Writes `text` to the host clipboard API with browser `navigator.clipboard.writeText` fallback.
 * @param {string} text Diagnostic message text to copy.
 * @param {Partial<ShellPluginApi> | null} shell Optional host shell API.
 * @param {StratomiconGlobalObject} globalObject Host window or test global object.
 * @returns {Promise<boolean>}
 */
async function writeStatusTextToClipboard(text, shell, globalObject) {
    if (typeof shell?.copyText === "function") {
        return Boolean(await shell.copyText(text));
    }
    if (typeof globalObject?.navigator?.clipboard?.writeText === "function") {
        await globalObject.navigator.clipboard.writeText(text);
        return true;
    }
    return false;
}
