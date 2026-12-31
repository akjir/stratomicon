// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Omasnap-style bottom-right floating timed screenshot preview card with thumbnail, countdown
 * progress bar (pauses on hover/focus without stealing focus), Copy (OS PNG + internal vault
 * clipboard), Edit (hands off to `app-media:viewer` in annotation mode), Pin, and Close controls.
 */

import { decodeBase64ToBytes, extractFileName } from "./screenshot_model.js";

const COUNTDOWN_TICK_MS = 100;

/**
 * Mounts a floating timed preview card in the bottom-right corner and returns a controller.
 * @param {{
 *   autoCopied?: boolean,
 *   documentObject: Document,
 *   durationSeconds: number,
 *   globalObject: StratomiconGlobalObject,
 *   height: number,
 *   onCopy: () => Promise<boolean> | boolean,
 *   onDismiss?: () => void,
 *   onEdit?: (() => Promise<boolean> | boolean) | null,
 *   pngBase64: string,
 *   savedRelativePath: string | null,
 *   width: number,
 * }} options Preview card options.
 * @returns {{
 *   dispose: () => void,
 *   getState: () => { disposed: boolean, paused: boolean, pinned: boolean, remainingMs: number },
 *   root: HTMLElement,
 * }}
 */
export function showScreenshotPreviewCard(options) {
    const {
        autoCopied = false,
        documentObject,
        durationSeconds,
        globalObject,
        height,
        onCopy,
        onDismiss = null,
        onEdit = null,
        pngBase64,
        savedRelativePath,
        width,
    } = options;

    const totalMs = Math.max(1000, Math.round(durationSeconds * 1000));
    const abortController = new AbortController();
    const signal = abortController.signal;
    const setIntervalFn = globalObject?.setInterval ?? globalThis.setInterval;
    const clearIntervalFn = globalObject?.clearInterval ?? globalThis.clearInterval;

    let disposed = false;
    let hovered = false;
    let focused = false;
    let pinned = false;
    let remainingMs = totalMs;
    /** @type {ReturnType<typeof setInterval> | null} */
    let intervalId = null;

    const host = documentObject.createElement("aside");
    host.className = "app-screenshot-preview-host";
    host.setAttribute("role", "region");
    host.setAttribute("aria-label", "Captured screenshot preview");

    const card = documentObject.createElement("div");
    card.className = "app-screenshot-preview-card";

    const header = documentObject.createElement("div");
    header.className = "app-screenshot-preview-header";

    const metaGroup = documentObject.createElement("div");
    metaGroup.className = "app-screenshot-preview-meta";

    const fileNameLabel = documentObject.createElement("span");
    fileNameLabel.className = "app-screenshot-preview-name";
    fileNameLabel.textContent =
        savedRelativePath !== null ? extractFileName(savedRelativePath) : "Unsaved capture";
    if (savedRelativePath !== null) {
        fileNameLabel.title = savedRelativePath;
    }

    const sizeBadge = documentObject.createElement("span");
    sizeBadge.className = "app-screenshot-preview-size skit-tabular";
    sizeBadge.textContent = `${width} × ${height} px`;
    metaGroup.append(fileNameLabel, sizeBadge);

    const headerControls = documentObject.createElement("div");
    headerControls.className = "app-screenshot-preview-header-actions";

    const pinButton = createCardButton(documentObject, {
        action: "pin",
        ariaLabel: "Keep preview open",
        className: "app-screenshot-preview-icon-btn",
        label: "Pin",
        title: "Keep preview open",
    });
    pinButton.setAttribute("aria-pressed", "false");

    const closeButton = createCardButton(documentObject, {
        action: "close",
        ariaLabel: "Dismiss screenshot preview",
        className: "app-screenshot-preview-icon-btn",
        label: "×",
        title: "Dismiss",
    });
    headerControls.append(pinButton, closeButton);
    header.append(metaGroup, headerControls);

    const thumbButton = documentObject.createElement("button");
    thumbButton.type = "button";
    thumbButton.className = "app-screenshot-preview-thumb-btn";
    thumbButton.setAttribute("data-action", "thumb-edit");
    thumbButton.setAttribute(
        "aria-label",
        savedRelativePath !== null ? "Open screenshot in editor" : "Screenshot preview"
    );
    thumbButton.disabled = savedRelativePath === null || typeof onEdit !== "function";

    const thumbImage = documentObject.createElement("img");
    thumbImage.className = "app-screenshot-preview-thumb";
    thumbImage.alt = fileNameLabel.textContent;
    thumbImage.draggable = false;
    const previewUrl = createPreviewImageUrl(pngBase64, globalObject);
    thumbImage.src = previewUrl.url;
    thumbButton.appendChild(thumbImage);

    const actionsRow = documentObject.createElement("div");
    actionsRow.className = "app-screenshot-preview-actions";

    const copyButton = createCardButton(documentObject, {
        action: "copy",
        ariaLabel: "Copy screenshot image to clipboard",
        className: "btn btn-xs app-screenshot-preview-btn",
        label: autoCopied ? "Copied" : "Copy",
        title: "Copy PNG image to clipboard",
    });

    const editButton = createCardButton(documentObject, {
        action: "edit",
        ariaLabel: "Open screenshot in Media viewer annotation mode",
        className: "btn btn-xs btn-primary app-screenshot-preview-btn",
        label: "Edit",
        title:
            savedRelativePath !== null
                ? "Annotate screenshot in Media viewer"
                : "Open a vault to save and edit screenshots",
    });
    editButton.disabled = savedRelativePath === null || typeof onEdit !== "function";

    const countdownLabel = documentObject.createElement("span");
    countdownLabel.className = "app-screenshot-preview-timer skit-tabular";

    actionsRow.append(copyButton, editButton, countdownLabel);

    const progressTrack = documentObject.createElement("div");
    progressTrack.className = "app-screenshot-preview-progress-track";
    const progressFill = documentObject.createElement("div");
    progressFill.className = "app-screenshot-preview-progress-fill";
    progressTrack.appendChild(progressFill);

    card.append(header, thumbButton, actionsRow, progressTrack);
    host.appendChild(card);

    const isPaused = () => pinned || hovered || focused;

    const syncProgress = () => {
        const fraction = Math.max(0, Math.min(1, remainingMs / totalMs));
        progressFill.style.width = `${(fraction * 100).toFixed(1)}%`;
        countdownLabel.textContent = pinned
            ? "Pinned"
            : `${Math.max(1, Math.ceil(remainingMs / 1000))}s`;
        pinButton.classList?.toggle("is-active", pinned);
        pinButton.setAttribute("aria-pressed", pinned ? "true" : "false");
        card.setAttribute("data-paused", isPaused() ? "true" : "false");
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        if (intervalId !== null) {
            clearIntervalFn(intervalId);
            intervalId = null;
        }
        abortController.abort();
        previewUrl.revoke();
        thumbImage.removeAttribute("src");
        host.remove();
        onDismiss?.();
    };

    const handleCopyClick = async () => {
        if (disposed) {
            return;
        }
        const copied = Boolean(await onCopy());
        if (!disposed && copied) {
            copyButton.textContent = "Copied";
            copyButton.classList?.add("is-copied");
        }
    };

    const handleEditClick = async () => {
        if (disposed || savedRelativePath === null || typeof onEdit !== "function") {
            return;
        }
        dispose();
        await onEdit();
    };

    copyButton.addEventListener("click", () => void handleCopyClick(), { signal });
    editButton.addEventListener("click", () => void handleEditClick(), { signal });
    thumbButton.addEventListener("click", () => void handleEditClick(), { signal });
    closeButton.addEventListener("click", dispose, { signal });
    pinButton.addEventListener(
        "click",
        () => {
            pinned = !pinned;
            syncProgress();
        },
        { signal }
    );

    card.addEventListener(
        "pointerenter",
        () => {
            hovered = true;
            syncProgress();
        },
        { signal }
    );
    card.addEventListener(
        "pointerleave",
        () => {
            hovered = false;
            syncProgress();
        },
        { signal }
    );
    card.addEventListener(
        "focusin",
        () => {
            focused = true;
            syncProgress();
        },
        { signal }
    );
    card.addEventListener(
        "focusout",
        () => {
            focused = false;
            syncProgress();
        },
        { signal }
    );
    card.addEventListener(
        "keydown",
        (event) => {
            const keyboardEvent = /** @type {KeyboardEvent} */ (event);
            if (
                disposed ||
                keyboardEvent.ctrlKey ||
                keyboardEvent.metaKey ||
                keyboardEvent.altKey
            ) {
                return;
            }
            const lower = typeof keyboardEvent.key === "string" ? keyboardEvent.key.toLowerCase() : "";
            if (keyboardEvent.key === "Escape") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                dispose();
            } else if (lower === "c") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                void handleCopyClick();
            } else if (lower === "e" && savedRelativePath !== null && typeof onEdit === "function") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                void handleEditClick();
            } else if (lower === "t") {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
                pinned = !pinned;
                syncProgress();
            }
        },
        { signal }
    );

    intervalId = setIntervalFn(() => {
        if (disposed || isPaused()) {
            return;
        }
        remainingMs = Math.max(0, remainingMs - COUNTDOWN_TICK_MS);
        syncProgress();
        if (remainingMs <= 0) {
            dispose();
        }
    }, COUNTDOWN_TICK_MS);

    const mountTarget = documentObject.body ?? documentObject.documentElement;
    mountTarget?.appendChild(host);
    syncProgress();

    return {
        dispose,
        getState: () => ({
            disposed,
            paused: isPaused(),
            pinned,
            remainingMs,
        }),
        root: host,
    };
}

function createCardButton(documentObject, config) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = config.className;
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.ariaLabel);
    button.title = config.title;
    button.textContent = config.label;
    return button;
}

function createPreviewImageUrl(pngBase64, globalObject) {
    const BlobCtor = /** @type {typeof Blob | undefined} */ (globalObject?.Blob ?? globalThis.Blob);
    const urlBridge = /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | undefined} */ (
        globalObject?.URL ?? globalThis.URL
    );
    if (
        typeof BlobCtor === "function" &&
        typeof urlBridge?.createObjectURL === "function"
    ) {
        const bytes = decodeBase64ToBytes(pngBase64, globalObject);
        if (bytes !== null && bytes.length > 0) {
            const blobUrl = urlBridge.createObjectURL(
                new BlobCtor([/** @type {BlobPart} */ (bytes)], { type: "image/png" })
            );
            return {
                revoke: () => {
                    try {
                        urlBridge.revokeObjectURL?.(blobUrl);
                    } catch {
                        // Ignore synthetic URL revocation failures.
                    }
                },
                url: blobUrl,
            };
        }
    }
    return {
        revoke: () => {},
        url: `data:image/png;base64,${pngBase64}`,
    };
}
