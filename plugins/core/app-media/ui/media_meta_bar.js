// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared metadata bar controller for `app-media` Image, Video, and Audio viewports.
 *
 * Splits the metadata bar into non-shrinking prefix facts and a flexible path group with a subtle
 * monochrome copy button. When the full path and copy button fit, the button stays directly inside
 * the bar. When the path overflows (with hysteresis preventing `ResizeObserver` flip-flop), the
 * inline button hides and hovering, focusing, or tapping the path opens a compact floating overlay
 * displaying the full wrapped path and copy button.
 */

import { createMediaIcon } from "./media_icons.js";
import { extractLowercaseExtension } from "./media_model.js";

const DEFAULT_CLOSE_DELAY_MS = 180;
const DEFAULT_COPIED_RESET_MS = 1_400;
const DEFAULT_OPEN_DELAY_MS = 120;
const INLINE_BUTTON_GAP_PX = 4;
const OVERLAY_ESTIMATED_HEIGHT_PX = 34;
const OVERLAY_ESTIMATED_WIDTH_PX = 320;
const OVERLAY_GAP_PX = 6;
const OVERLAY_VIEWPORT_MARGIN_PX = 8;
const SAFE_DIAGNOSTIC_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_DIAGNOSTIC_EXTENSION_PATTERN = /^\.[a-z0-9]{1,12}$/;
const TRUNCATION_TOLERANCE_PX = 1;

/**
 * @typedef {{
 *   displayPath: string,
 *   prefixParts: ReadonlyArray<string>,
 *   sourceKey: string,
 *   sourceKind: "system" | "vault",
 *   visible: boolean,
 * }} MediaMetaBarSnapshot
 */

/**
 * @typedef {{
 *   closeOverlay: () => void,
 *   dispose: () => void,
 *   isOverlayOpen: () => boolean,
 *   isTruncated: () => boolean,
 *   measure: () => void,
 *   update: (snapshot: MediaMetaBarSnapshot) => void,
 * }} MediaMetaBarController
 */

class MediaMetaBarControllerImpl {
    #baseAbort;
    #cancelFrame;
    #clearTimer;
    #closeDelayMs;
    #closeTimerId;
    #copiedFeedbackActive;
    #copiedResetMs;
    #copiedTimerId;
    #currentPath;
    #currentSourceKey;
    /** @type {"system" | "vault"} */
    #currentSourceKind;
    #disposed;
    #documentObject;
    #globalObject;
    #inlineCopyButton;
    #isPointerInsideOverlay;
    #isPointerInsidePath;
    #log;
    #measuredButtonReservePx;
    #metaBar;
    #onOverlayOpenChange;
    #openDelayMs;
    #openTimerId;
    /** @type {AbortController | null} */
    #overlayAbort;
    /** @type {HTMLButtonElement | null} */
    #overlayCopyButton;
    /** @type {HTMLDivElement | null} */
    #overlayElement;
    #pathElement;
    #pathGroup;
    /** @type {number | null} */
    #pendingMeasureFrameId;
    /** @type {number | null} */
    #pendingRepositionFrameId;
    #prefixElement;
    #requestFrame;
    /** @type {ResizeObserver | null} */
    #resizeObserver;
    #separatorElement;
    #setTimer;
    #shell;
    #suppressNextPathFocusOpen;
    #truncated;
    #ui;
    #visible;

    /**
     * @param {{
     *   closeDelayMs?: number,
     *   copiedResetMs?: number,
     *   documentObject: Document,
     *   globalObject?: StratomiconGlobalObject,
     *   log?: Readonly<PluginLogApi> | null,
     *   metaBar: HTMLElement,
     *   onOverlayOpenChange?: ((open: boolean) => void) | null,
     *   openDelayMs?: number,
     *   shell?: Partial<ShellPluginApi> | null,
     *   ui?: Readonly<StratomiconUiApi> | null,
     * }} options Controller dependencies and timing overrides.
     */
    constructor(options) {
        this.#documentObject = options.documentObject;
        this.#globalObject = options.globalObject ?? globalThis;
        this.#log = options.log ?? null;
        this.#metaBar = options.metaBar;
        this.#onOverlayOpenChange = options.onOverlayOpenChange ?? null;
        this.#shell = options.shell ?? null;
        this.#ui = options.ui ?? null;
        this.#openDelayMs = resolveDelayMs(options.openDelayMs, DEFAULT_OPEN_DELAY_MS);
        this.#closeDelayMs = resolveDelayMs(options.closeDelayMs, DEFAULT_CLOSE_DELAY_MS);
        this.#copiedResetMs = resolveDelayMs(options.copiedResetMs, DEFAULT_COPIED_RESET_MS);
        this.#setTimer =
            typeof this.#globalObject?.setTimeout === "function"
                ? this.#globalObject.setTimeout.bind(this.#globalObject)
                : globalThis.setTimeout.bind(globalThis);
        this.#clearTimer =
            typeof this.#globalObject?.clearTimeout === "function"
                ? this.#globalObject.clearTimeout.bind(this.#globalObject)
                : globalThis.clearTimeout.bind(globalThis);
        this.#requestFrame =
            typeof this.#globalObject?.requestAnimationFrame === "function"
                ? this.#globalObject.requestAnimationFrame.bind(this.#globalObject)
                : null;
        this.#cancelFrame =
            typeof this.#globalObject?.cancelAnimationFrame === "function"
                ? this.#globalObject.cancelAnimationFrame.bind(this.#globalObject)
                : null;

        const dom = buildMetaBarDom(this.#documentObject, this.#metaBar, this.#ui);
        this.#prefixElement = dom.prefixElement;
        this.#separatorElement = dom.separatorElement;
        this.#pathGroup = dom.pathGroup;
        this.#pathElement = dom.pathElement;
        this.#inlineCopyButton = dom.inlineCopyButton;

        this.#baseAbort = new AbortController();
        this.#overlayAbort = null;
        this.#overlayElement = null;
        this.#overlayCopyButton = null;
        this.#openTimerId = null;
        this.#closeTimerId = null;
        this.#copiedTimerId = null;
        this.#pendingMeasureFrameId = null;
        this.#pendingRepositionFrameId = null;
        this.#currentPath = "";
        this.#currentSourceKey = "";
        this.#currentSourceKind = "vault";
        this.#visible = false;
        this.#truncated = false;
        this.#copiedFeedbackActive = false;
        this.#isPointerInsidePath = false;
        this.#isPointerInsideOverlay = false;
        this.#suppressNextPathFocusOpen = false;
        this.#measuredButtonReservePx = 0;
        this.#disposed = false;
        this.#resizeObserver = null;

        this.#bindMetaBarEvents();
        const ResizeObserverCtor = /** @type {typeof ResizeObserver | undefined} */ (
            this.#globalObject?.ResizeObserver ?? globalThis.ResizeObserver
        );
        if (typeof ResizeObserverCtor === "function") {
            this.#resizeObserver = new ResizeObserverCtor(() => this.#scheduleMeasure());
            this.#resizeObserver.observe(this.#metaBar);
        }
    }

    /** Closes any open full-path hover overlay without restoring focus. */
    closeOverlay() {
        this.#closeOverlayInternal(false);
    }

    /** Releases DOM overlay, timers, observers, and event listeners. */
    dispose() {
        if (this.#disposed) {
            return;
        }
        this.#disposed = true;
        this.#closeOverlayInternal(false);
        this.#copiedTimerId = this.#cancelTimer(this.#copiedTimerId);
        this.#pendingMeasureFrameId = this.#cancelFrameHandle(this.#pendingMeasureFrameId);
        this.#baseAbort.abort();
        if (this.#resizeObserver !== null) {
            this.#resizeObserver.disconnect();
            this.#resizeObserver = null;
        }
    }

    /** Returns `true` when the floating path overlay is currently mounted. */
    isOverlayOpen() {
        return !this.#disposed && this.#overlayElement !== null;
    }

    /** Returns `true` when the path is currently in truncated overlay mode. */
    isTruncated() {
        return this.#truncated;
    }

    /** Measures path overflow with hysteresis and toggles inline button vs overlay mode. */
    measure() {
        if (this.#disposed || !this.#visible || this.#currentPath.length === 0) {
            this.#applyTruncationState(false);
            return;
        }
        const pathClientWidth = Number(this.#pathElement.clientWidth ?? 0);
        const pathScrollWidth = Number(this.#pathElement.scrollWidth ?? 0);
        const groupClientWidth = Number(this.#pathGroup.clientWidth ?? 0);
        const inlineButtonWidth = !this.#inlineCopyButton.hidden
            ? Number(this.#inlineCopyButton.offsetWidth ?? 0)
            : 0;

        if (pathClientWidth <= 0 && groupClientWidth <= 0) {
            return;
        }
        if (inlineButtonWidth > 0) {
            this.#measuredButtonReservePx = inlineButtonWidth + INLINE_BUTTON_GAP_PX;
        }

        const isTextClipped = pathScrollWidth > pathClientWidth + TRUNCATION_TOLERANCE_PX;
        let nextTruncated = isTextClipped;
        if (
            !nextTruncated &&
            this.#truncated &&
            this.#measuredButtonReservePx > 0 &&
            groupClientWidth > 0
        ) {
            nextTruncated =
                pathScrollWidth + this.#measuredButtonReservePx >
                groupClientWidth + TRUNCATION_TOLERANCE_PX;
        }
        this.#applyTruncationState(nextTruncated);
    }

    /**
     * Updates the metadata bar content, visibility, and truncation state from `snapshot`.
     * @param {MediaMetaBarSnapshot} snapshot Next metadata bar state.
     */
    update(snapshot) {
        if (this.#disposed) {
            return;
        }
        const nextPath = typeof snapshot.displayPath === "string" ? snapshot.displayPath : "";
        const nextSourceKey = typeof snapshot.sourceKey === "string" ? snapshot.sourceKey : "";
        const nextSourceKind = snapshot.sourceKind === "system" ? "system" : "vault";
        const nextVisible = Boolean(snapshot.visible);
        const pathChanged =
            nextPath !== this.#currentPath || nextSourceKey !== this.#currentSourceKey;

        this.#currentPath = nextPath;
        this.#currentSourceKey = nextSourceKey;
        this.#currentSourceKind = nextSourceKind;
        this.#visible = nextVisible;

        if (pathChanged) {
            this.#resetCopiedFeedback();
            this.#closeOverlayInternal(false);
        }

        const safePrefixParts = Array.isArray(snapshot.prefixParts)
            ? snapshot.prefixParts.filter((part) => typeof part === "string" && part.length > 0)
            : [];
        const prefixText = safePrefixParts.join(" · ");

        this.#metaBar.hidden = !this.#visible;
        this.#prefixElement.textContent = prefixText;
        this.#prefixElement.hidden = prefixText.length === 0;
        this.#separatorElement.hidden =
            prefixText.length === 0 || this.#currentPath.length === 0;
        this.#pathGroup.hidden = this.#currentPath.length === 0;
        this.#pathElement.textContent = this.#currentPath;

        if (!this.#visible || this.#currentPath.length === 0) {
            this.#applyTruncationState(false);
            return;
        }
        this.measure();
        if (this.#requestFrame !== null) {
            this.#scheduleMeasure();
        }
    }

    #applyTruncationState(nextTruncated) {
        const normalized = Boolean(nextTruncated) && this.#currentPath.length > 0 && this.#visible;
        this.#truncated = normalized;
        this.#metaBar.setAttribute("data-path-truncated", normalized ? "true" : "false");
        this.#inlineCopyButton.hidden = normalized || this.#currentPath.length === 0;
        if (normalized) {
            this.#pathElement.tabIndex = 0;
            this.#pathElement.setAttribute(
                "aria-expanded",
                this.#overlayElement !== null ? "true" : "false"
            );
        } else {
            this.#pathElement.removeAttribute?.("tabindex");
            this.#pathElement.removeAttribute?.("aria-expanded");
            this.#closeOverlayInternal(false);
        }
    }

    #bindMetaBarEvents() {
        const signal = this.#baseAbort.signal;
        this.#inlineCopyButton.addEventListener("click", () => void this.#copyCurrentPath(), {
            signal,
        });
        this.#pathElement.addEventListener(
            "pointerenter",
            () => {
                this.#isPointerInsidePath = true;
                this.#closeTimerId = this.#cancelTimer(this.#closeTimerId);
                if (!this.#canOpenOverlay()) {
                    return;
                }
                if (this.#overlayElement !== null) {
                    this.#repositionOverlay();
                    return;
                }
                this.#openTimerId = this.#cancelTimer(this.#openTimerId);
                this.#openTimerId = this.#setTimer(() => {
                    this.#openTimerId = null;
                    if (!this.#disposed && this.#isPointerInsidePath && this.#truncated) {
                        this.#openOverlay();
                    }
                }, this.#openDelayMs);
            },
            { signal }
        );
        this.#pathElement.addEventListener(
            "pointerleave",
            (event) => {
                this.#isPointerInsidePath = false;
                this.#openTimerId = this.#cancelTimer(this.#openTimerId);
                if (this.#overlayElement === null) {
                    return;
                }
                const relatedTarget = /** @type {Node | null} */ (
                    /** @type {PointerEvent} */ (event).relatedTarget ?? null
                );
                if (relatedTarget !== null && this.#overlayElement.contains?.(relatedTarget)) {
                    return;
                }
                this.#scheduleCloseOverlay();
            },
            { signal }
        );
        this.#pathElement.addEventListener(
            "click",
            () => {
                if (this.#canOpenOverlay()) {
                    this.#openOverlay();
                }
            },
            { signal }
        );
        this.#pathElement.addEventListener(
            "focus",
            () => {
                if (!this.#suppressNextPathFocusOpen && this.#canOpenOverlay()) {
                    this.#openOverlay();
                }
            },
            { signal }
        );
        this.#pathElement.addEventListener(
            "blur",
            (event) => {
                if (this.#overlayElement === null) {
                    return;
                }
                const relatedTarget = /** @type {Node | null} */ (
                    /** @type {FocusEvent} */ (event).relatedTarget ?? null
                );
                if (relatedTarget !== null && this.#overlayElement.contains?.(relatedTarget)) {
                    return;
                }
                if (!this.#isPointerInsideOverlay && !this.#isPointerInsidePath) {
                    this.#closeOverlayInternal(false);
                }
            },
            { signal }
        );
        this.#pathElement.addEventListener(
            "keydown",
            (event) => {
                const keyboardEvent = /** @type {KeyboardEvent} */ (event);
                if (!this.#canOpenOverlay()) {
                    return;
                }
                if (keyboardEvent.key === "Enter" || keyboardEvent.key === " ") {
                    keyboardEvent.preventDefault();
                    keyboardEvent.stopPropagation?.();
                    this.#openOverlay();
                    this.#overlayCopyButton?.focus?.();
                    return;
                }
                if (
                    keyboardEvent.key === "Tab" &&
                    !keyboardEvent.shiftKey &&
                    this.#overlayCopyButton !== null
                ) {
                    keyboardEvent.preventDefault();
                    this.#overlayCopyButton.focus?.();
                }
            },
            { signal }
        );
    }

    #bindOverlayEvents(overlay, copyButton, signal) {
        copyButton.addEventListener("click", () => void this.#copyCurrentPath(), { signal });
        copyButton.addEventListener(
            "keydown",
            (event) => {
                const keyboardEvent = /** @type {KeyboardEvent} */ (event);
                if (keyboardEvent.key === "Tab" && keyboardEvent.shiftKey) {
                    keyboardEvent.preventDefault();
                    this.#pathElement.focus?.();
                }
            },
            { signal }
        );
        overlay.addEventListener(
            "pointerenter",
            () => {
                this.#isPointerInsideOverlay = true;
                this.#closeTimerId = this.#cancelTimer(this.#closeTimerId);
            },
            { signal }
        );
        overlay.addEventListener(
            "pointerleave",
            (event) => {
                this.#isPointerInsideOverlay = false;
                const relatedTarget = /** @type {Node | null} */ (
                    /** @type {PointerEvent} */ (event).relatedTarget ?? null
                );
                if (relatedTarget !== null && this.#pathElement.contains?.(relatedTarget)) {
                    return;
                }
                this.#scheduleCloseOverlay();
            },
            { signal }
        );
        overlay.addEventListener(
            "focusin",
            () => {
                this.#closeTimerId = this.#cancelTimer(this.#closeTimerId);
            },
            { signal }
        );
        overlay.addEventListener(
            "focusout",
            (event) => {
                const relatedTarget = /** @type {Node | null} */ (
                    /** @type {FocusEvent} */ (event).relatedTarget ?? null
                );
                if (
                    relatedTarget !== null &&
                    (overlay.contains?.(relatedTarget) || this.#pathElement.contains?.(relatedTarget))
                ) {
                    return;
                }
                if (!this.#isPointerInsideOverlay && !this.#isPointerInsidePath) {
                    this.#closeOverlayInternal(false);
                }
            },
            { signal }
        );
        this.#documentObject.addEventListener(
            "keydown",
            (event) => {
                const keyboardEvent = /** @type {KeyboardEvent} */ (event);
                if (keyboardEvent.key === "Escape") {
                    keyboardEvent.preventDefault?.();
                    keyboardEvent.stopPropagation?.();
                    keyboardEvent.stopImmediatePropagation?.();
                    this.#closeOverlayInternal(true);
                }
            },
            { capture: true, signal }
        );
        this.#documentObject.addEventListener(
            "mousedown",
            (event) => {
                const target = /** @type {Node | null} */ (event?.target ?? null);
                if (
                    target !== null &&
                    !overlay.contains?.(target) &&
                    !this.#pathElement.contains?.(target)
                ) {
                    this.#closeOverlayInternal(false);
                }
            },
            { capture: true, signal }
        );
        this.#documentObject.addEventListener(
            "scroll",
            (event) => {
                const target = /** @type {Node | null} */ (event?.target ?? null);
                if (target !== null && overlay.contains?.(target)) {
                    return;
                }
                this.#scheduleRepositionOverlay();
            },
            { capture: true, passive: true, signal }
        );
        if (typeof this.#globalObject?.addEventListener === "function") {
            this.#globalObject.addEventListener("resize", () => this.#scheduleRepositionOverlay(), {
                passive: true,
                signal,
            });
        }
    }

    #cancelFrameHandle(frameId) {
        if (frameId !== null && this.#cancelFrame !== null) {
            this.#cancelFrame(frameId);
        }
        return null;
    }

    #cancelTimer(timerId) {
        if (timerId !== null) {
            this.#clearTimer(timerId);
        }
        return null;
    }

    #canOpenOverlay() {
        return !this.#disposed && this.#visible && this.#truncated && this.#currentPath.length > 0;
    }

    #closeOverlayInternal(restorePathFocus) {
        this.#openTimerId = this.#cancelTimer(this.#openTimerId);
        this.#closeTimerId = this.#cancelTimer(this.#closeTimerId);
        this.#pendingRepositionFrameId = this.#cancelFrameHandle(this.#pendingRepositionFrameId);
        this.#isPointerInsideOverlay = false;

        const activeElement = /** @type {Node | null} */ (this.#documentObject.activeElement ?? null);
        const focusWasInsideOverlay =
            this.#overlayElement !== null &&
            activeElement !== null &&
            this.#overlayElement.contains?.(activeElement) === true;
        const wasOpen = this.#overlayElement !== null;

        if (this.#overlayAbort !== null) {
            this.#overlayAbort.abort();
            this.#overlayAbort = null;
        }
        if (this.#overlayElement !== null) {
            this.#overlayElement.remove();
            this.#overlayElement = null;
        }
        this.#overlayCopyButton = null;
        if (this.#truncated) {
            this.#pathElement.setAttribute("aria-expanded", "false");
        }
        if (restorePathFocus && focusWasInsideOverlay && this.#pathElement.isConnected !== false) {
            this.#suppressNextPathFocusOpen = true;
            try {
                this.#pathElement.focus?.({ preventScroll: true });
            } catch {
                this.#pathElement.focus?.();
            } finally {
                this.#suppressNextPathFocusOpen = false;
            }
        }
        if (wasOpen) {
            this.#onOverlayOpenChange?.(false);
        }
    }

    async #copyCurrentPath() {
        if (this.#disposed || this.#currentPath.length === 0) {
            return false;
        }
        const pathToCopy = this.#currentPath;
        const capturedSourceKey = this.#currentSourceKey;
        const capturedSourceKind = this.#currentSourceKind;
        const capturedEpoch = readVaultEpoch(this.#shell);
        const isStale = () =>
            this.#disposed ||
            this.#currentPath !== pathToCopy ||
            this.#currentSourceKey !== capturedSourceKey ||
            readVaultEpoch(this.#shell) !== capturedEpoch;

        let copied = false;
        try {
            copied = await writePathToClipboard(pathToCopy, this.#shell, this.#globalObject);
        } catch (error) {
            void this.#log?.warn?.(
                "media.meta_path_copy_failed",
                {
                    code: sanitizeClipboardErrorCode(error),
                    extension: sanitizeDiagnosticExtension(pathToCopy),
                    sourceKind: capturedSourceKind,
                },
                "Failed to copy media path to clipboard."
            );
            if (!isStale()) {
                this.#resetCopiedFeedback();
                this.#shell?.notify?.("Could not copy path to clipboard.", "warn");
            }
            return false;
        }

        if (isStale()) {
            return false;
        }
        if (!copied) {
            this.#resetCopiedFeedback();
            this.#shell?.notify?.("Could not copy path to clipboard.", "warn");
            return false;
        }

        this.#copiedFeedbackActive = true;
        this.#syncAllCopyButtons();
        this.#copiedTimerId = this.#cancelTimer(this.#copiedTimerId);
        this.#copiedTimerId = this.#setTimer(() => {
            this.#copiedTimerId = null;
            if (!this.#disposed) {
                this.#copiedFeedbackActive = false;
                this.#syncAllCopyButtons();
            }
        }, this.#copiedResetMs);
        this.#shell?.notify?.(
            capturedSourceKind === "system" ? "Copied file path." : "Copied media path.",
            "info"
        );
        return true;
    }

    #openOverlay() {
        this.#openTimerId = this.#cancelTimer(this.#openTimerId);
        this.#closeTimerId = this.#cancelTimer(this.#closeTimerId);
        if (!this.#canOpenOverlay()) {
            return;
        }
        if (this.#overlayElement !== null) {
            this.#repositionOverlay();
            return;
        }
        const mountHost = resolveOverlayMountHost(this.#documentObject, this.#metaBar);
        if (!mountHost) {
            return;
        }

        const nextOverlayAbort = new AbortController();
        this.#overlayAbort = nextOverlayAbort;
        const built = buildPathOverlayDom(
            this.#documentObject,
            this.#currentPath,
            this.#ui,
            this.#copiedFeedbackActive
        );
        mountHost.appendChild(built.overlay);
        this.#overlayElement = built.overlay;
        this.#overlayCopyButton = built.copyButton;
        this.#pathElement.setAttribute("aria-expanded", "true");
        positionPathOverlay(built.overlay, this.#pathElement, this.#globalObject);
        this.#bindOverlayEvents(built.overlay, built.copyButton, nextOverlayAbort.signal);
        this.#onOverlayOpenChange?.(true);
    }

    #repositionOverlay() {
        if (this.#disposed || this.#overlayElement === null) {
            return;
        }
        if (this.#pathElement.isConnected === false || !this.#visible) {
            this.#closeOverlayInternal(false);
            return;
        }
        positionPathOverlay(this.#overlayElement, this.#pathElement, this.#globalObject);
    }

    #resetCopiedFeedback() {
        this.#copiedTimerId = this.#cancelTimer(this.#copiedTimerId);
        if (!this.#copiedFeedbackActive) {
            return;
        }
        this.#copiedFeedbackActive = false;
        this.#syncAllCopyButtons();
    }

    #scheduleCloseOverlay() {
        this.#closeTimerId = this.#cancelTimer(this.#closeTimerId);
        if (this.#overlayElement === null) {
            return;
        }
        this.#closeTimerId = this.#setTimer(() => {
            this.#closeTimerId = null;
            if (!this.#disposed && !this.#isPointerInsideOverlay && !this.#isPointerInsidePath) {
                this.#closeOverlayInternal(false);
            }
        }, this.#closeDelayMs);
    }

    #scheduleMeasure() {
        if (this.#disposed) {
            return;
        }
        if (this.#requestFrame === null) {
            this.measure();
            return;
        }
        if (this.#pendingMeasureFrameId !== null) {
            return;
        }
        this.#pendingMeasureFrameId = this.#requestFrame(() => {
            this.#pendingMeasureFrameId = null;
            if (!this.#disposed) {
                this.measure();
                this.#repositionOverlay();
            }
        });
    }

    #scheduleRepositionOverlay() {
        if (this.#disposed || this.#overlayElement === null) {
            return;
        }
        if (this.#requestFrame === null) {
            this.#repositionOverlay();
            return;
        }
        if (this.#pendingRepositionFrameId !== null) {
            return;
        }
        this.#pendingRepositionFrameId = this.#requestFrame(() => {
            this.#pendingRepositionFrameId = null;
            this.#repositionOverlay();
        });
    }

    #syncAllCopyButtons() {
        syncCopyButtonVisual(
            this.#inlineCopyButton,
            this.#documentObject,
            this.#ui,
            this.#copiedFeedbackActive
        );
        if (this.#overlayCopyButton !== null) {
            syncCopyButtonVisual(
                this.#overlayCopyButton,
                this.#documentObject,
                this.#ui,
                this.#copiedFeedbackActive
            );
        }
    }
}

/**
 * Mounts structured metadata bar content, oscillation-free truncation tracking, floating path
 * hover/focus overlay, and subtle clipboard copy actions into `options.metaBar`.
 * @param {{
 *   closeDelayMs?: number,
 *   copiedResetMs?: number,
 *   documentObject: Document,
 *   globalObject?: StratomiconGlobalObject,
 *   log?: Readonly<PluginLogApi> | null,
 *   metaBar: HTMLElement,
 *   onOverlayOpenChange?: ((open: boolean) => void) | null,
 *   openDelayMs?: number,
 *   shell?: Partial<ShellPluginApi> | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Controller dependencies and timing overrides.
 * @returns {MediaMetaBarController}
 */
export function createMediaMetaBarController(options) {
    return new MediaMetaBarControllerImpl(options);
}

/**
 * Builds one compact, neutral subtle copy-path icon button.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @returns {HTMLButtonElement}
 */
function buildCopyPathButton(documentObject, ui) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "media-meta-copy-btn";
    button.setAttribute("data-action", "copy-path");
    button.setAttribute("data-copied", "false");
    button.setAttribute("aria-label", "Copy path");
    button.title = "Copy path";
    button.appendChild(createMediaIcon(documentObject, "copy", { size: "xs", ui }));
    return button;
}

/**
 * Initializes the structured DOM nodes inside `metaBar`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} metaBar Metadata bar host container.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 */
function buildMetaBarDom(documentObject, metaBar, ui) {
    const prefixElement = documentObject.createElement("span");
    prefixElement.className = "media-meta-bar-prefix";

    const separatorElement = documentObject.createElement("span");
    separatorElement.className = "media-meta-bar-sep";
    separatorElement.setAttribute("aria-hidden", "true");
    separatorElement.textContent = " · ";

    const pathGroup = documentObject.createElement("span");
    pathGroup.className = "media-meta-bar-path-group";

    const pathElement = documentObject.createElement("span");
    pathElement.className = "media-meta-bar-path";

    const inlineCopyButton = buildCopyPathButton(documentObject, ui);
    pathGroup.append(pathElement, inlineCopyButton);
    metaBar.replaceChildren(prefixElement, separatorElement, pathGroup);
    metaBar.setAttribute("data-path-truncated", "false");

    return { inlineCopyButton, pathElement, pathGroup, prefixElement, separatorElement };
}

/**
 * Builds the floating full-path overlay element and its subtle copy button.
 * @param {Document} documentObject DOM document factory.
 * @param {string} displayPath Full path string rendered strictly via `textContent`.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {boolean} copied Whether copied feedback is currently active.
 * @returns {{ copyButton: HTMLButtonElement, overlay: HTMLDivElement }}
 */
function buildPathOverlayDom(documentObject, displayPath, ui, copied) {
    const overlay = documentObject.createElement("div");
    overlay.className = "media-meta-path-overlay";
    overlay.setAttribute("role", "region");
    overlay.setAttribute("aria-label", "Full file path");
    overlay.setAttribute("data-media-path-overlay", "true");

    const pathTextNode = documentObject.createElement("span");
    pathTextNode.className = "media-meta-path-overlay-text";
    pathTextNode.textContent = displayPath;

    const copyButton = buildCopyPathButton(documentObject, ui);
    syncCopyButtonVisual(copyButton, documentObject, ui, copied);

    overlay.append(pathTextNode, copyButton);
    return { copyButton, overlay };
}

/**
 * Positions the floating full-path overlay above `anchorElement` clamped inside viewport bounds,
 * flipping below when space above is insufficient.
 * @param {HTMLElement} overlayElement Floating overlay container.
 * @param {HTMLElement} anchorElement Truncated path element inside metadata bar.
 * @param {StratomiconGlobalObject} globalObject Window or test global metrics object.
 */
function positionPathOverlay(overlayElement, anchorElement, globalObject) {
    const anchorRect =
        typeof anchorElement.getBoundingClientRect === "function"
            ? anchorElement.getBoundingClientRect()
            : { bottom: 40, height: 20, left: 16, right: 160, top: 20, width: 144 };
    const overlayRect =
        typeof overlayElement.getBoundingClientRect === "function"
            ? overlayElement.getBoundingClientRect()
            : null;
    const width =
        overlayRect && overlayRect.width > 0 ? overlayRect.width : OVERLAY_ESTIMATED_WIDTH_PX;
    const height =
        overlayRect && overlayRect.height > 0 ? overlayRect.height : OVERLAY_ESTIMATED_HEIGHT_PX;
    const viewportWidth = Number.isFinite(globalObject?.innerWidth)
        ? Number(globalObject.innerWidth)
        : 1200;
    const viewportHeight = Number.isFinite(globalObject?.innerHeight)
        ? Number(globalObject.innerHeight)
        : 800;

    const preferredTop = anchorRect.top - height - OVERLAY_GAP_PX;
    const fallbackTop = anchorRect.bottom + OVERLAY_GAP_PX;
    const rawTop =
        preferredTop >= OVERLAY_VIEWPORT_MARGIN_PX ||
        viewportHeight - anchorRect.bottom < anchorRect.top
            ? preferredTop
            : fallbackTop;

    const maxLeft = Math.max(
        OVERLAY_VIEWPORT_MARGIN_PX,
        viewportWidth - width - OVERLAY_VIEWPORT_MARGIN_PX
    );
    const maxTop = Math.max(
        OVERLAY_VIEWPORT_MARGIN_PX,
        viewportHeight - height - OVERLAY_VIEWPORT_MARGIN_PX
    );
    const left = Math.min(maxLeft, Math.max(OVERLAY_VIEWPORT_MARGIN_PX, anchorRect.left));
    const top = Math.min(maxTop, Math.max(OVERLAY_VIEWPORT_MARGIN_PX, rawTop));

    overlayElement.style.left = `${Math.round(left)}px`;
    overlayElement.style.top = `${Math.round(top)}px`;
}

/**
 * Reads the current `vault_epoch` monotonically when exposed by `shell`.
 * @param {Partial<ShellPluginApi> | null} shell Optional Shell plugin API.
 * @returns {number | null}
 */
function readVaultEpoch(shell) {
    return typeof shell?.getVaultEpoch === "function" ? (shell.getVaultEpoch() ?? null) : null;
}

/**
 * Normalizes a non-negative millisecond timer override.
 * @param {unknown} candidate Candidate delay value.
 * @param {number} fallback Default delay in milliseconds.
 * @returns {number}
 */
function resolveDelayMs(candidate, fallback) {
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
        ? candidate
        : fallback;
}

/**
 * Selects the top-layer mount host (`fullscreenElement` when containing `metaBar`, else `body`).
 * @param {Document} documentObject DOM document.
 * @param {HTMLElement} metaBar Metadata bar element.
 * @returns {HTMLElement | null}
 */
function resolveOverlayMountHost(documentObject, metaBar) {
    const fullscreenElement = /** @type {HTMLElement | null} */ (
        /** @type {any} */ (documentObject)?.fullscreenElement ?? null
    );
    if (fullscreenElement !== null && fullscreenElement.contains?.(metaBar)) {
        return fullscreenElement;
    }
    return documentObject.body ?? /** @type {HTMLElement | null} */ (metaBar.parentNode ?? null);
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
 * Extracts a strictly allowlisted extension token for redacted diagnostic logs.
 * @param {string} pathText Candidate file path.
 * @returns {string}
 */
function sanitizeDiagnosticExtension(pathText) {
    const extension = extractLowercaseExtension(pathText);
    return SAFE_DIAGNOSTIC_EXTENSION_PATTERN.test(extension) ? extension : ".media";
}

/**
 * Updates one copy-path button icon and copied state attributes in place.
 * @param {HTMLButtonElement} button Copy button element.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {boolean} copied Whether copied feedback is currently active.
 */
function syncCopyButtonVisual(button, documentObject, ui, copied) {
    const nextState = copied ? "true" : "false";
    if (button.getAttribute("data-copied") === nextState) {
        return;
    }
    button.setAttribute("data-copied", nextState);
    const label = copied ? "Copied path" : "Copy path";
    button.setAttribute("aria-label", label);
    button.title = label;
    button.replaceChildren(
        createMediaIcon(documentObject, copied ? "check" : "copy", { size: "xs", ui })
    );
}

/**
 * Writes `pathText` into the host or browser clipboard without leaking exceptions silently.
 * @param {string} pathText Path string to copy.
 * @param {Partial<ShellPluginApi> | null} shell Optional Shell plugin API.
 * @param {StratomiconGlobalObject} globalObject Global object with optional `navigator.clipboard`.
 * @returns {Promise<boolean>}
 */
async function writePathToClipboard(pathText, shell, globalObject) {
    if (typeof shell?.copyText === "function") {
        return Boolean(await shell.copyText(pathText));
    }
    if (typeof globalObject?.navigator?.clipboard?.writeText === "function") {
        await globalObject.navigator.clipboard.writeText(pathText);
        return true;
    }
    return false;
}
