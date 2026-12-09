// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unified App Shell clipboard writer and payload validator with deterministic native-to-Web fallback:
 * Tauri IPC (`write_clipboard_text`) -> `navigator.clipboard.writeText` -> `document.execCommand("copy")`.
 */

export const MAX_CLIPBOARD_TEXT_BYTES = 1_048_576;

const NON_FALLBACK_CLIPBOARD_ERRORS = new Set([
    "clipboard_text_too_large",
    "invalid_clipboard_text",
]);

/**
 * Validates a clipboard text payload against type, NUL-byte, unpaired UTF-16 surrogate, and
 * `1 MiB` UTF-8 byte limits matching `stratomicon-app`'s `validate_clipboard_text` contract
 * without allocating temporary encoded buffers.
 * @param {unknown} text Candidate clipboard payload.
 * @returns {{ code: "clipboard_text_too_large" | "invalid_clipboard_text" | null, message: string | null, ok: boolean }}
 */
export function validateClipboardText(text) {
    if (typeof text !== "string") {
        return {
            code: "invalid_clipboard_text",
            message: "Clipboard text must be a string.",
            ok: false,
        };
    }
    if (text.length > MAX_CLIPBOARD_TEXT_BYTES) {
        return {
            code: "clipboard_text_too_large",
            message: "Clipboard text exceeds the maximum allowed size.",
            ok: false,
        };
    }
    const scanOutcome = scanClipboardUtf8Bytes(text);
    if (scanOutcome === -1) {
        return {
            code: "invalid_clipboard_text",
            message: "Clipboard text contains unsupported NUL characters.",
            ok: false,
        };
    }
    if (scanOutcome === -2) {
        return {
            code: "invalid_clipboard_text",
            message: "Clipboard text contains invalid Unicode surrogate characters.",
            ok: false,
        };
    }
    if (scanOutcome === -3) {
        return {
            code: "clipboard_text_too_large",
            message: "Clipboard text exceeds the maximum allowed size.",
            ok: false,
        };
    }
    return { code: null, message: null, ok: true };
}

/**
 * Copies plain text to the system clipboard using the active transport and WebView fallbacks.
 * Returns `true` when any clipboard backend confirms the write, or `false` when rejected,
 * disposed mid-flight, or unavailable.
 * @param {string} text Plain text payload to copy verbatim.
 * @param {{ documentObject?: Document | null, globalObject?: StratomiconGlobalObject | null, isDisposed?: (() => boolean) | null, transport?: StratomiconTransport | null } | null} [options] Host environment handles.
 * @returns {Promise<boolean>}
 */
export async function writeClipboardTextWithFallback(text, options = {}) {
    const isDisposed = () =>
        typeof options?.isDisposed === "function" && Boolean(options.isDisposed());
    if (isDisposed() || !validateClipboardText(text).ok) {
        return false;
    }

    const transport = options?.transport ?? null;
    const hasNativeClipboard =
        transport !== null &&
        transport.kind !== "http" &&
        typeof transport.writeClipboardText === "function";
    if (hasNativeClipboard) {
        try {
            const wroteNative = await transport.writeClipboardText(text);
            if (isDisposed()) {
                return false;
            }
            if (wroteNative === true) {
                return true;
            }
        } catch (error) {
            if (
                isDisposed() ||
                NON_FALLBACK_CLIPBOARD_ERRORS.has(
                    /** @type {{ code?: string } | null} */ (error)?.code ?? ""
                )
            ) {
                return false;
            }
            // Fall through to Web clipboard APIs when native OS clipboard fails.
        }
    }

    const globalObject = options?.globalObject ?? null;
    const webClipboard = globalObject?.navigator?.clipboard;
    if (webClipboard && typeof webClipboard.writeText === "function") {
        try {
            await webClipboard.writeText(text);
            return !isDisposed();
        } catch {
            if (isDisposed()) {
                return false;
            }
            // Fall through to legacy DOM copy when Async Clipboard is blocked.
        }
    }

    if (isDisposed()) {
        return false;
    }
    return copyViaLegacyExecCommand(options?.documentObject ?? null, text);
}

/**
 * Captures caret and selection range on an active `<input>` or `<textarea>` before temporary focus shifts.
 * @param {HTMLElement | null} activeElement Previously focused DOM element.
 * @returns {{ direction: "backward" | "forward" | "none", end: number, start: number } | null}
 */
function captureInputSelection(activeElement) {
    const inputElement = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (
        activeElement
    );
    if (
        !inputElement ||
        typeof inputElement.setSelectionRange !== "function" ||
        typeof inputElement.selectionStart !== "number" ||
        typeof inputElement.selectionEnd !== "number"
    ) {
        return null;
    }
    const rawDirection = inputElement.selectionDirection;
    const direction =
        rawDirection === "forward" || rawDirection === "backward" ? rawDirection : "none";
    return {
        direction,
        end: inputElement.selectionEnd,
        start: inputElement.selectionStart,
    };
}

/**
 * Captures cloned ranges from the active document selection so legacy copy restores user highlights.
 * @param {Document} documentObject Target DOM document.
 * @returns {Array<Range> | null}
 */
function captureSelectionRanges(documentObject) {
    if (typeof documentObject.getSelection !== "function") {
        return null;
    }
    try {
        const selection = documentObject.getSelection();
        if (!selection || !Number.isFinite(selection.rangeCount) || selection.rangeCount <= 0) {
            return null;
        }
        /** @type {Array<Range>} */
        const ranges = [];
        for (let index = 0; index < selection.rangeCount; index += 1) {
            const range = selection.getRangeAt(index);
            if (range && typeof range.cloneRange === "function") {
                ranges.push(range.cloneRange());
            }
        }
        return ranges;
    } catch {
        return null;
    }
}

/**
 * Attempts a synchronous viewport-safe `<textarea>` selection and `document.execCommand("copy")`,
 * always detaching the temporary element and restoring prior focus and selection.
 * @param {Document | null} documentObject Target DOM document.
 * @param {string} text Verbatim plain text payload.
 * @returns {boolean}
 */
function copyViaLegacyExecCommand(documentObject, text) {
    if (
        !documentObject ||
        typeof documentObject.createElement !== "function" ||
        typeof documentObject.execCommand !== "function" ||
        !documentObject.body ||
        typeof documentObject.body.appendChild !== "function"
    ) {
        return false;
    }

    const previousActive = /** @type {HTMLElement | null} */ (documentObject.activeElement ?? null);
    const savedInputSelection = captureInputSelection(previousActive);
    const savedRanges = savedInputSelection === null ? captureSelectionRanges(documentObject) : null;
    /** @type {HTMLTextAreaElement | null} */
    let textarea = null;
    try {
        textarea = createHiddenCopyTextarea(documentObject, text);
        documentObject.body.appendChild(textarea);
        if (typeof textarea.focus === "function") {
            textarea.focus({ preventScroll: true });
        }
        if (typeof textarea.select === "function") {
            textarea.select();
        }
        if (typeof textarea.setSelectionRange === "function") {
            textarea.setSelectionRange(0, text.length);
        }
        return Boolean(documentObject.execCommand("copy"));
    } catch {
        return false;
    } finally {
        detachElementSafely(textarea);
        restoreFocusSafely(previousActive, savedInputSelection);
        if (savedInputSelection === null) {
            restoreSelectionRanges(documentObject, savedRanges);
        }
    }
}

/**
 * Creates a visually hidden, viewport-safe read-only `<textarea>` that avoids scroll jumps and mobile zoom.
 * @param {Document} documentObject Target DOM document.
 * @param {string} text Verbatim plain text payload.
 * @returns {HTMLTextAreaElement}
 */
function createHiddenCopyTextarea(documentObject, text) {
    const textarea = documentObject.createElement("textarea");
    textarea.value = text;
    textarea.readOnly = true;
    textarea.tabIndex = -1;
    if (typeof textarea.setAttribute === "function") {
        textarea.setAttribute("aria-hidden", "true");
    }
    if (textarea.style) {
        textarea.style.position = "fixed";
        textarea.style.left = "0";
        textarea.style.top = "0";
        textarea.style.width = "1px";
        textarea.style.height = "1px";
        textarea.style.padding = "0";
        textarea.style.border = "0";
        textarea.style.fontSize = "16px";
        textarea.style.opacity = "0";
        textarea.style.pointerEvents = "none";
        textarea.style.userSelect = "text";
        textarea.style.webkitUserSelect = "text";
    }
    return textarea;
}

/**
 * Safely detaches a temporary DOM node when mounted.
 * @param {HTMLElement | null} element Temporary DOM element.
 */
function detachElementSafely(element) {
    if (!element) {
        return;
    }
    try {
        if (typeof element.remove === "function") {
            element.remove();
        } else if (element.parentNode && typeof element.parentNode.removeChild === "function") {
            element.parentNode.removeChild(element);
        }
    } catch {
        // Ignore teardown failures on detached mock nodes.
    }
}

/**
 * Returns true when `text` has a valid UTF-16 low surrogate at `index`.
 * @param {string} text Input string.
 * @param {number} index Candidate code-unit offset.
 * @returns {boolean}
 */
function hasLowSurrogateAt(text, index) {
    return index < text.length && isLowSurrogate(text.charCodeAt(index));
}

/**
 * Returns true when `codeUnit` is a UTF-16 low surrogate (`0xdc00..0xdfff`).
 * @param {number} codeUnit UTF-16 code unit value.
 * @returns {boolean}
 */
function isLowSurrogate(codeUnit) {
    return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/**
 * Restores keyboard focus and optional input caret/selection range without scrolling the viewport.
 * @param {HTMLElement | null} previousElement Element that held focus before copy.
 * @param {{ direction: "backward" | "forward" | "none", end: number, start: number } | null} savedInputSelection Captured text-control selection.
 */
function restoreFocusSafely(previousElement, savedInputSelection) {
    if (
        !previousElement ||
        previousElement.isConnected === false ||
        typeof previousElement.focus !== "function"
    ) {
        return;
    }
    try {
        previousElement.focus({ preventScroll: true });
        if (savedInputSelection !== null) {
            const inputElement = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (
                previousElement
            );
            inputElement.setSelectionRange(
                savedInputSelection.start,
                savedInputSelection.end,
                savedInputSelection.direction
            );
        }
    } catch {
        // Ignore focus or selection restoration errors on detached or non-focusable nodes.
    }
}

/**
 * Restores previously captured document selection ranges after legacy `<textarea>` copy.
 * @param {Document} documentObject Target DOM document.
 * @param {Array<Range> | null} savedRanges Cloned ranges captured before copy.
 */
function restoreSelectionRanges(documentObject, savedRanges) {
    if (!savedRanges || typeof documentObject.getSelection !== "function") {
        return;
    }
    try {
        const selection = documentObject.getSelection();
        if (
            !selection ||
            typeof selection.removeAllRanges !== "function" ||
            typeof selection.addRange !== "function"
        ) {
            return;
        }
        selection.removeAllRanges();
        for (const range of savedRanges) {
            selection.addRange(range);
        }
    } catch {
        // Ignore range restoration failures if underlying nodes were detached.
    }
}

/**
 * Counts UTF-8 byte length in a single zero-allocation pass while rejecting embedded NUL bytes
 * (`-1`), unpaired UTF-16 surrogates (`-2`), and payloads exceeding `MAX_CLIPBOARD_TEXT_BYTES` (`-3`).
 * @param {string} text Candidate clipboard string.
 * @returns {number} UTF-8 byte count on success, or negative error code (`-1`, `-2`, `-3`).
 */
function scanClipboardUtf8Bytes(text) {
    let utf8Bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const codeUnit = text.charCodeAt(index);
        if (codeUnit === 0) {
            return -1;
        }
        const isHighSurrogate = codeUnit >= 0xd800 && codeUnit <= 0xdbff;
        if (isHighSurrogate && !hasLowSurrogateAt(text, index + 1)) {
            return -2;
        }
        if (!isHighSurrogate && isLowSurrogate(codeUnit)) {
            return -2;
        }
        if (isHighSurrogate) {
            utf8Bytes += 4;
            index += 1;
        } else {
            utf8Bytes += codeUnit <= 0x7f ? 1 : codeUnit <= 0x7ff ? 2 : 3;
        }
        if (utf8Bytes > MAX_CLIPBOARD_TEXT_BYTES) {
            return -3;
        }
    }
    return utf8Bytes;
}
