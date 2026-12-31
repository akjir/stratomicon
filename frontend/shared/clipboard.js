// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unified App Shell clipboard writer and payload validator with deterministic native-to-Web fallback:
 * Tauri IPC (`write_clipboard_files` / `write_clipboard_text`) -> `navigator.clipboard.writeText`
 * -> `document.execCommand("copy")`.
 */

import {
    MAX_CLIPBOARD_IMAGE_BASE64_BYTES,
    MAX_CLIPBOARD_IMAGE_BYTES,
    MAX_CLIPBOARD_PATHS,
    MAX_CLIPBOARD_PATH_BYTES,
    MAX_CLIPBOARD_TEXT_BYTES,
    validateClipboardFilePaths,
    validateClipboardImageBase64,
    validateClipboardText,
} from "../transport/clipboard.js";
import { restoreFocusSafely } from "./dom.js";

const NON_FALLBACK_CLIPBOARD_ERRORS = new Set([
    "clipboard_image_too_large",
    "clipboard_text_too_large",
    "invalid_clipboard_image",
    "invalid_clipboard_text",
]);

export {
    MAX_CLIPBOARD_IMAGE_BASE64_BYTES,
    MAX_CLIPBOARD_IMAGE_BYTES,
    MAX_CLIPBOARD_PATHS,
    MAX_CLIPBOARD_PATH_BYTES,
    MAX_CLIPBOARD_TEXT_BYTES,
    validateClipboardFilePaths,
    validateClipboardImageBase64,
    validateClipboardText,
};

/**
 * Computes a deterministic non-reversible 64-bit two-lane FNV-1a digest for browser clipboard text
 * so raw clipboard content never leaks into fingerprint metadata and mid-string edits never collide.
 * @param {string} text Validated clipboard text.
 * @returns {string}
 */
function hashBrowserClipboardText(text) {
    let laneA = 0x811c9dc5;
    let laneB = 0x9e3779b1;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        laneA ^= code;
        laneA = Math.imul(laneA, 0x01000193) >>> 0;
        laneB ^= (code + index) & 0xffff;
        laneB = Math.imul(laneB, 0x01000193) >>> 0;
    }
    return `web:text:${text.length}:${laneA.toString(16).padStart(8, "0")}${laneB.toString(16).padStart(8, "0")}`;
}

/**
 * Reads a metadata-only OS clipboard freshness fingerprint when the native Tauri transport
 * exposes `readClipboardFingerprint`, returning `null` in browser-only HTTP mode or on failure.
 * @param {{ isDisposed?: (() => boolean) | null, transport?: StratomiconTransport | null } | null} [options] Host environment handles.
 * @returns {Promise<OsClipboardFingerprint | null>}
 */
export async function readClipboardFingerprintWithFallback(options = {}) {
    const isDisposed = () =>
        typeof options?.isDisposed === "function" && Boolean(options.isDisposed());
    if (isDisposed()) {
        return null;
    }
    const transport = options?.transport ?? null;
    if (
        transport !== null &&
        transport.kind !== "http" &&
        typeof transport.readClipboardFingerprint === "function"
    ) {
        try {
            const fingerprint = await transport.readClipboardFingerprint();
            return isDisposed() ? null : fingerprint ?? null;
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Reads a bounded native OS clipboard snapshot (file paths or UTF-8 text) via Tauri IPC when
 * available, falling back to `navigator.clipboard.readText()` in browser contexts.
 * @param {{ globalObject?: StratomiconGlobalObject | null, isDisposed?: (() => boolean) | null, transport?: StratomiconTransport | null } | null} [options] Host environment handles.
 * @returns {Promise<OsClipboardSnapshot | null>}
 */
export async function readClipboardSnapshotWithFallback(options = {}) {
    const isDisposed = () =>
        typeof options?.isDisposed === "function" && Boolean(options.isDisposed());
    if (isDisposed()) {
        return null;
    }
    const transport = options?.transport ?? null;
    if (
        transport !== null &&
        transport.kind !== "http" &&
        typeof transport.readClipboardSnapshot === "function"
    ) {
        try {
            const snapshot = await transport.readClipboardSnapshot();
            if (isDisposed()) {
                return null;
            }
            if (snapshot !== null && snapshot !== undefined) {
                return snapshot;
            }
        } catch (error) {
            if (
                isDisposed() ||
                NON_FALLBACK_CLIPBOARD_ERRORS.has(
                    /** @type {{ code?: string } | null} */ (error)?.code ?? ""
                )
            ) {
                return null;
            }
        }
    }
    const webClipboard = options?.globalObject?.navigator?.clipboard;
    if (webClipboard && typeof webClipboard.readText === "function") {
        try {
            const rawText = await webClipboard.readText();
            if (isDisposed() || typeof rawText !== "string") {
                return null;
            }
            if (rawText.length === 0) {
                return {
                    byteLength: 0,
                    fingerprint: "web:empty",
                    itemCount: 0,
                    kind: "empty",
                    paths: null,
                    text: null,
                };
            }
            if (!validateClipboardText(rawText).ok) {
                return null;
            }
            return {
                byteLength: rawText.length,
                fingerprint: hashBrowserClipboardText(rawText),
                itemCount: 1,
                kind: "text",
                paths: null,
                text: rawText,
            };
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Copies a validated list of local filesystem paths to the native OS file clipboard when
 * supported by the active desktop transport. Returns `true` when the native host confirms
 * the write, or `false` when invalid, unavailable (HTTP or Android), failed, or disposed so
 * callers can fall back cleanly to plain-text paths.
 * @param {ReadonlyArray<string>} paths Validated absolute local filesystem paths.
 * @param {{ isDisposed?: (() => boolean) | null, transport?: StratomiconTransport | null } | null} [options] Host environment handles.
 * @returns {Promise<boolean>}
 */
export async function writeClipboardFilesWithFallback(paths, options = {}) {
    const isDisposed = () =>
        typeof options?.isDisposed === "function" && Boolean(options.isDisposed());
    if (isDisposed() || !validateClipboardFilePaths(paths).ok) {
        return false;
    }

    const transport = options?.transport ?? null;
    if (
        transport === null ||
        transport.kind === "http" ||
        typeof transport.writeClipboardFiles !== "function"
    ) {
        return false;
    }
    try {
        const wroteNative = await transport.writeClipboardFiles([...paths]);
        return !isDisposed() && wroteNative === true;
    } catch {
        return false;
    }
}

/**
 * Copies a validated PNG Base64 image to the native OS clipboard via Tauri IPC when available,
 * falling back to `navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])` in
 * browser/Android contexts. Returns `true` when any backend confirms the write.
 * @param {string} pngBase64 Canonical RFC 4648 Base64-encoded PNG bytes.
 * @param {{ globalObject?: StratomiconGlobalObject | null, isDisposed?: (() => boolean) | null, transport?: StratomiconTransport | null } | null} [options] Host environment handles.
 * @returns {Promise<boolean>}
 */
export async function writeClipboardImageWithFallback(pngBase64, options = {}) {
    const isDisposed = () =>
        typeof options?.isDisposed === "function" && Boolean(options.isDisposed());
    if (isDisposed() || !validateClipboardImageBase64(pngBase64).ok) {
        return false;
    }

    const transport = options?.transport ?? null;
    if (
        transport !== null &&
        transport.kind !== "http" &&
        typeof transport.writeClipboardImage === "function"
    ) {
        try {
            const wroteNative = await transport.writeClipboardImage(pngBase64);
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
            // Fall through to Web ClipboardItem APIs when native OS image clipboard fails.
        }
    }

    const globalObject = options?.globalObject ?? null;
    const webClipboard = globalObject?.navigator?.clipboard;
    const ClipboardItemCtor = /** @type {any} */ (
        globalObject?.ClipboardItem ?? globalThis.ClipboardItem
    );
    const BlobCtor = /** @type {typeof Blob | undefined} */ (
        globalObject?.Blob ?? globalThis.Blob
    );
    if (
        webClipboard &&
        typeof webClipboard.write === "function" &&
        typeof ClipboardItemCtor === "function" &&
        typeof BlobCtor === "function"
    ) {
        try {
            const decodedBytes = decodePngBase64ToUint8Array(pngBase64, globalObject);
            if (decodedBytes === null || isDisposed()) {
                return false;
            }
            const blob = new BlobCtor([/** @type {BlobPart} */ (decodedBytes)], {
                type: "image/png",
            });
            await webClipboard.write([new ClipboardItemCtor({ "image/png": blob })]);
            return !isDisposed();
        } catch {
            return false;
        }
    }
    return false;
}

/**
 * Decodes a validated RFC 4648 Base64 string into bytes for browser `Blob` fallback.
 * @param {string} base64Content Validated Base64 string.
 * @param {StratomiconGlobalObject | null} globalObject Optional host global providing `atob`.
 * @returns {Uint8Array | null}
 */
function decodePngBase64ToUint8Array(base64Content, globalObject) {
    const atobFn =
        typeof globalObject?.atob === "function"
            ? globalObject.atob.bind(globalObject)
            : typeof globalThis.atob === "function"
              ? globalThis.atob.bind(globalThis)
              : null;
    if (atobFn === null) {
        return null;
    }
    try {
        const binaryString = atobFn(base64Content);
        const bytes = new Uint8Array(binaryString.length);
        for (let index = 0; index < binaryString.length; index += 1) {
            bytes[index] = binaryString.charCodeAt(index);
        }
        return bytes;
    } catch {
        return null;
    }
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
    if (
        transport !== null &&
        transport.kind !== "http" &&
        typeof transport.writeClipboardText === "function"
    ) {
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
        if (restoreFocusSafely(previousActive, { preventScroll: true })) {
            restoreInputSelection(previousActive, savedInputSelection);
        }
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
 * Restores a previously captured caret/selection range on an `<input>` or `<textarea>` after focus restoration.
 * @param {HTMLElement | null} previousElement Focused input element.
 * @param {{ direction: "backward" | "forward" | "none", end: number, start: number } | null} savedInputSelection Captured text-control selection.
 */
function restoreInputSelection(previousElement, savedInputSelection) {
    if (!previousElement || savedInputSelection === null) {
        return;
    }
    try {
        const inputElement = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (previousElement);
        inputElement.setSelectionRange(
            savedInputSelection.start,
            savedInputSelection.end,
            savedInputSelection.direction
        );
    } catch {
        // Ignore selection restoration errors on detached or non-selectable inputs.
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
