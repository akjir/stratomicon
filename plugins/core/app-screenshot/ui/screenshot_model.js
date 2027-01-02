// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure domain model, geometry constraints, vault path validation, collision-free naming,
 * base64 codecs, and preference normalization for Stratomicon's optional Core `app-screenshot`
 * plugin.
 */

export const APP_SCREENSHOT_COMMAND_ID = "app-screenshot:capture";
export const APP_SCREENSHOT_PLUGIN_ID = "app-screenshot";
export const APP_SCREENSHOT_RIBBON_ACTION_ID = "capture";
export const APP_SCREENSHOT_SETTINGS_SECTION_ID = "screenshot-settings";

/** @type {ReadonlyArray<ScreenshotAspectMode>} */
export const ASPECT_MODES = Object.freeze(["free", "1:1", "4:3", "16:9"]);
export const DEFAULT_PREVIEW_DURATION_SECONDS = 7;
export const MAX_FILENAME_PATTERN_LENGTH = 120;
export const MAX_PREVIEW_DURATION_SECONDS = 30;
export const MAX_SAVE_FOLDER_LENGTH = 240;
export const MIN_PREVIEW_DURATION_SECONDS = 3;
export const MIN_SELECTION_EDGE_PX = 4;

/** @type {Readonly<ScreenshotPreferences>} */
export const DEFAULT_SCREENSHOT_PREFERENCES = Object.freeze({
    autoCopy: false,
    filenamePattern: "screenshot-{date}_{time}",
    previewDurationSeconds: DEFAULT_PREVIEW_DURATION_SECONDS,
    saveFolder: "Screenshots",
});

const ASPECT_RATIO_VALUES = Object.freeze({
    "16:9": 16 / 9,
    "1:1": 1,
    "4:3": 4 / 3,
});
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BTOA_CHUNK_BYTES = 12_288;
const FORBIDDEN_FILENAME_CHARS_PATTERN =
    /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * @typedef {"free" | "1:1" | "4:3" | "16:9"} ScreenshotAspectMode
 * @typedef {{ height: number, width: number, x: number, y: number }} PixelRect
 * @typedef {{ height: number, title: string, width: number, windowId: string, x: number, y: number }} TileWindowRect
 * @typedef {{
 *   autoCopy: boolean,
 *   filenamePattern: string,
 *   previewDurationSeconds: number,
 *   saveFolder: string,
 * }} ScreenshotPreferences
 */

/**
 * Constrains a drag selection from `(startX, startY)` to `(currentX, currentY)` using either
 * `aspectMode` (`free`, `1:1`, `4:3`, `16:9`) or an explicit `shiftSquare` (`1:1`) override.
 * @param {number} startX Drag anchor X coordinate in viewport CSS pixels.
 * @param {number} startY Drag anchor Y coordinate in viewport CSS pixels.
 * @param {number} currentX Current pointer X coordinate in viewport CSS pixels.
 * @param {number} currentY Current pointer Y coordinate in viewport CSS pixels.
 * @param {ScreenshotAspectMode} aspectMode Active aspect constraint mode.
 * @param {boolean} [shiftSquare] True when Shift forces a 1:1 square selection.
 * @returns {PixelRect}
 */
export function applyAspectConstraint(
    startX,
    startY,
    currentX,
    currentY,
    aspectMode,
    shiftSquare = false
) {
    const deltaX = currentX - startX;
    const deltaY = currentY - startY;
    const ratio = shiftSquare
        ? 1
        : Object.prototype.hasOwnProperty.call(ASPECT_RATIO_VALUES, aspectMode)
          ? ASPECT_RATIO_VALUES[aspectMode]
          : null;
    if (ratio === null) {
        return normalizePixelRect(startX, startY, currentX, currentY);
    }
    const absoluteWidth = Math.abs(deltaX);
    const absoluteHeight = Math.abs(deltaY);
    let constrainedWidth = absoluteWidth;
    let constrainedHeight = absoluteHeight;
    if (absoluteWidth / ratio >= absoluteHeight) {
        constrainedHeight = absoluteWidth / ratio;
    } else {
        constrainedWidth = absoluteHeight * ratio;
    }
    const endX = startX + (deltaX >= 0 ? constrainedWidth : -constrainedWidth);
    const endY = startY + (deltaY >= 0 ? constrainedHeight : -constrainedHeight);
    return normalizePixelRect(startX, startY, endX, endY);
}

/**
 * Builds a collision-free vault-relative `.png` path inside the configured screenshot folder
 * using `filenamePattern` (`{date}` -> `YYYY-MM-DD`, `{time}` -> `HH-MM-SS`).
 * @param {Iterable<string>} existingPaths Currently known vault-relative file paths.
 * @param {Partial<ScreenshotPreferences> | null | undefined} rawPreferences Active preferences.
 * @param {Date} [nowDate] Optional timestamp for deterministic formatting.
 * @returns {string}
 */
export function buildScreenshotVaultPath(existingPaths, rawPreferences, nowDate = new Date()) {
    const preferences = normalizeScreenshotPreferences(rawPreferences);
    const knownLower = new Set();
    for (const candidate of existingPaths ?? []) {
        if (typeof candidate === "string") {
            knownLower.add(candidate.toLowerCase());
        }
    }
    const expandedStem = expandFilenamePattern(preferences.filenamePattern, nowDate);
    const safeStem = isValidPathSegment(expandedStem) ? expandedStem : "screenshot";
    const joinPath = (fileName) =>
        preferences.saveFolder.length > 0 ? `${preferences.saveFolder}/${fileName}` : fileName;

    const initialPath = joinPath(`${safeStem}.png`);
    if (!knownLower.has(initialPath.toLowerCase())) {
        return initialPath;
    }
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
        const candidatePath = joinPath(`${safeStem}-${suffix}.png`);
        if (!knownLower.has(candidatePath.toLowerCase())) {
            return candidatePath;
        }
    }
    return joinPath(`${safeStem}-${nowDate.getTime()}.png`);
}

/**
 * Clamps a CSS viewport rectangle into `[0..viewportWidth] x [0..viewportHeight]`.
 * @param {PixelRect} rect Candidate rectangle.
 * @param {number} viewportWidth Viewport width in CSS pixels.
 * @param {number} viewportHeight Viewport height in CSS pixels.
 * @returns {PixelRect}
 */
export function clampViewportRect(rect, viewportWidth, viewportHeight) {
    const safeMaxWidth = Math.max(0, Math.round(Number(viewportWidth) || 0));
    const safeMaxHeight = Math.max(0, Math.round(Number(viewportHeight) || 0));
    const left = clampNumber(Math.round(rect.x), 0, safeMaxWidth);
    const top = clampNumber(Math.round(rect.y), 0, safeMaxHeight);
    const right = clampNumber(Math.round(rect.x + rect.width), left, safeMaxWidth);
    const bottom = clampNumber(Math.round(rect.y + rect.height), top, safeMaxHeight);
    return {
        height: Math.max(0, bottom - top),
        width: Math.max(0, right - left),
        x: left,
        y: top,
    };
}

/**
 * Creates a revocable `Blob` URL for a Base64-encoded PNG image (falling back to a `data:` URL
 * when `Blob`/`URL.createObjectURL` is unavailable), shared across overlay and preview card views.
 * @param {string} pngBase64 Base64-encoded PNG payload.
 * @param {StratomiconGlobalObject} [globalObject] Host window or global scope.
 * @returns {{ revoke: () => void, url: string }}
 */
export function createManagedPngImageUrl(pngBase64, globalObject = globalThis) {
    const BlobCtor = /** @type {typeof Blob | undefined} */ (globalObject?.Blob ?? globalThis.Blob);
    const urlBridge =
        /** @type {{ createObjectURL?: (blob: Blob) => string, revokeObjectURL?: (url: string) => void } | undefined} */ (
            globalObject?.URL ?? globalThis.URL
        );
    if (typeof BlobCtor === "function" && typeof urlBridge?.createObjectURL === "function") {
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

/**
 * Cycles through the supported Omasnap-style selection aspect ratios.
 * @param {ScreenshotAspectMode} current Active aspect mode.
 * @param {boolean} [reverse] When true, cycles backward (`Shift+Tab`).
 * @returns {ScreenshotAspectMode}
 */
export function cycleAspectMode(current, reverse = false) {
    const currentIndex = ASPECT_MODES.indexOf(current);
    const safeIndex = currentIndex >= 0 ? currentIndex : 0;
    const step = reverse ? -1 : 1;
    const nextIndex = (safeIndex + step + ASPECT_MODES.length) % ASPECT_MODES.length;
    return ASPECT_MODES[nextIndex];
}

/**
 * Decodes standard RFC 4648 Base64 text into raw bytes without external dependencies.
 * @param {string} base64Content Base64 payload.
 * @param {StratomiconGlobalObject} [globalObject] Optional global providing `atob`.
 * @returns {Uint8Array | null}
 */
export function decodeBase64ToBytes(base64Content, globalObject = globalThis) {
    if (typeof base64Content !== "string" || base64Content.length === 0) {
        return null;
    }
    const atobFunction =
        typeof globalObject?.atob === "function"
            ? globalObject.atob.bind(globalObject)
            : typeof globalThis.atob === "function"
              ? globalThis.atob.bind(globalThis)
              : null;
    if (atobFunction !== null) {
        try {
            const binaryString = atobFunction(base64Content);
            const bytes = new Uint8Array(binaryString.length);
            for (let index = 0; index < binaryString.length; index += 1) {
                bytes[index] = binaryString.charCodeAt(index);
            }
            return bytes;
        } catch {
            return null;
        }
    }
    return decodeBase64Pure(base64Content);
}

/**
 * Encodes raw binary bytes into standard RFC 4648 Base64 using stack-safe chunked `btoa`.
 * @param {Uint8Array} bytes Raw binary bytes.
 * @param {StratomiconGlobalObject} [globalObject] Optional global providing `btoa`.
 * @returns {string}
 */
export function encodeUint8ArrayToBase64(bytes, globalObject = globalThis) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
        return "";
    }
    const btoaFunction =
        typeof globalObject?.btoa === "function"
            ? globalObject.btoa.bind(globalObject)
            : typeof globalThis.btoa === "function"
              ? globalThis.btoa.bind(globalThis)
              : null;
    if (btoaFunction !== null) {
        /** @type {Array<string>} */
        const chunks = [];
        for (let start = 0; start < bytes.length; start += BTOA_CHUNK_BYTES) {
            const slice = bytes.subarray(start, Math.min(start + BTOA_CHUNK_BYTES, bytes.length));
            chunks.push(btoaFunction(String.fromCharCode.apply(null, /** @type {any} */ (slice))));
        }
        return chunks.join("");
    }
    return encodeBase64Pure(bytes);
}

/**
 * Expands `{date}` (`YYYY-MM-DD`) and `{time}` (`HH-MM-SS`) tokens inside a filename pattern.
 * @param {string} pattern Normalized filename pattern without extension.
 * @param {Date} [nowDate] Optional timestamp.
 * @returns {string}
 */
export function expandFilenamePattern(pattern, nowDate = new Date()) {
    const year = String(nowDate.getFullYear()).padStart(4, "0");
    const month = String(nowDate.getMonth() + 1).padStart(2, "0");
    const day = String(nowDate.getDate()).padStart(2, "0");
    const hours = String(nowDate.getHours()).padStart(2, "0");
    const minutes = String(nowDate.getMinutes()).padStart(2, "0");
    const seconds = String(nowDate.getSeconds()).padStart(2, "0");
    const dateStamp = `${year}-${month}-${day}`;
    const timeStamp = `${hours}-${minutes}-${seconds}`;
    return String(pattern || DEFAULT_SCREENSHOT_PREFERENCES.filenamePattern)
        .replace(/\{date\}/gi, dateStamp)
        .replace(/\{time\}/gi, timeStamp)
        .trim();
}

/**
 * Extracts the file name from a normalized vault-relative path.
 * @param {string | null | undefined} relativePath Vault-relative path.
 * @returns {string}
 */
export function extractFileName(relativePath) {
    const normalized = String(relativePath ?? "").replace(/\\/g, "/").trim();
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

/**
 * Returns the first visible Tile Window rect containing `(pointerX, pointerY)`, or `null`.
 * @param {ReadonlyArray<TileWindowRect>} tileRects Visible Tile Window bounds.
 * @param {number} pointerX Pointer X in viewport CSS pixels.
 * @param {number} pointerY Pointer Y in viewport CSS pixels.
 * @returns {TileWindowRect | null}
 */
export function findHoveredTileRect(tileRects, pointerX, pointerY) {
    for (let index = tileRects.length - 1; index >= 0; index -= 1) {
        const candidate = tileRects[index];
        if (
            candidate.width >= MIN_SELECTION_EDGE_PX &&
            candidate.height >= MIN_SELECTION_EDGE_PX &&
            pointerX >= candidate.x &&
            pointerX <= candidate.x + candidate.width &&
            pointerY >= candidate.y &&
            pointerY <= candidate.y + candidate.height
        ) {
            return candidate;
        }
    }
    return null;
}

/**
 * Returns true when the keyboard event target is an editable text field or contenteditable node.
 * @param {EventTarget | null | undefined} target Event target.
 * @returns {boolean}
 */
export function isEditableEventTarget(target) {
    if (!target || typeof target !== "object") {
        return false;
    }
    const element = /** @type {{ isContentEditable?: boolean, tagName?: string }} */ (target);
    if (element.isContentEditable === true) {
        return true;
    }
    const tagName = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
    return tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT";
}

/**
 * Validates and normalizes a screenshot filename stem pattern (without `.png` extension).
 * Returns `fallback` when invalid.
 * @param {unknown} rawValue Candidate filename pattern.
 * @param {string | null} [fallback] Fallback value when invalid.
 * @returns {string | null}
 */
export function normalizeFilenamePattern(
    rawValue,
    fallback = DEFAULT_SCREENSHOT_PREFERENCES.filenamePattern
) {
    if (typeof rawValue !== "string") {
        return fallback;
    }
    let trimmed = rawValue.trim();
    if (trimmed.toLowerCase().endsWith(".png")) {
        trimmed = trimmed.slice(0, -4).trim();
    }
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_FILENAME_PATTERN_LENGTH ||
        !isValidPathSegment(trimmed)
    ) {
        return fallback;
    }
    const expanded = expandFilenamePattern(trimmed, new Date(2026, 0, 1, 12, 0, 0));
    if (!isValidPathSegment(expanded)) {
        return fallback;
    }
    return trimmed;
}

/**
 * Normalizes any two corner points into a non-negative integer pixel rectangle.
 * @param {number} firstX First X coordinate.
 * @param {number} firstY First Y coordinate.
 * @param {number} secondX Second X coordinate.
 * @param {number} secondY Second Y coordinate.
 * @returns {PixelRect}
 */
export function normalizePixelRect(firstX, firstY, secondX, secondY) {
    const x = Math.round(Math.min(firstX, secondX));
    const y = Math.round(Math.min(firstY, secondY));
    const width = Math.round(Math.abs(secondX - firstX));
    const height = Math.round(Math.abs(secondY - firstY));
    return { height, width, x, y };
}

/**
 * Validates and clamps preview overlay duration in seconds (`3..30`).
 * @param {unknown} rawValue Candidate duration value.
 * @param {number} [fallback] Fallback seconds.
 * @returns {number}
 */
export function normalizePreviewDurationSeconds(
    rawValue,
    fallback = DEFAULT_PREVIEW_DURATION_SECONDS
) {
    const numeric =
        typeof rawValue === "number"
            ? rawValue
            : typeof rawValue === "string" && rawValue.trim().length > 0
              ? Number.parseInt(rawValue.trim(), 10)
              : Number.NaN;
    if (!Number.isFinite(numeric)) {
        return fallback;
    }
    return clampNumber(
        Math.round(numeric),
        MIN_PREVIEW_DURATION_SECONDS,
        MAX_PREVIEW_DURATION_SECONDS
    );
}

/**
 * Validates a vault-relative screenshot destination folder (`""` means vault root).
 * Rejects path traversal, leading/trailing/empty slashes, control characters, and reserved names.
 * @param {unknown} rawValue Candidate folder path.
 * @param {string | null} [fallback] Value returned on invalid input (`null` to signal rejection).
 * @returns {string | null}
 */
export function normalizeSaveFolder(
    rawValue,
    fallback = DEFAULT_SCREENSHOT_PREFERENCES.saveFolder
) {
    if (typeof rawValue !== "string") {
        return fallback;
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
        return "";
    }
    if (trimmed.length > MAX_SAVE_FOLDER_LENGTH || trimmed.includes("\\")) {
        return fallback;
    }
    const withoutSlashes = trimmed.replace(/^\/+|\/+$/g, "");
    if (withoutSlashes.length === 0) {
        return "";
    }
    const segments = withoutSlashes.split("/");
    for (const segment of segments) {
        if (segment.length === 0 || !isValidPathSegment(segment)) {
            return fallback;
        }
    }
    return segments.join("/");
}

/**
 * Normalizes raw plugin settings entries (snake_case or camelCase) into canonical preferences.
 * @param {Record<string, unknown> | Partial<ScreenshotPreferences> | null | undefined} rawEntries Raw settings map.
 * @returns {ScreenshotPreferences}
 */
export function normalizeScreenshotPreferences(rawEntries) {
    const source = rawEntries && typeof rawEntries === "object" ? rawEntries : {};
    const record = /** @type {Record<string, unknown>} */ (source);
    const rawSaveFolder =
        "save_folder" in record
            ? record.save_folder
            : "saveFolder" in record
              ? record.saveFolder
              : DEFAULT_SCREENSHOT_PREFERENCES.saveFolder;
    const rawFilenamePattern =
        "filename_pattern" in record
            ? record.filename_pattern
            : "filenamePattern" in record
              ? record.filenamePattern
              : DEFAULT_SCREENSHOT_PREFERENCES.filenamePattern;
    const rawPreviewDuration =
        "preview_duration_seconds" in record
            ? record.preview_duration_seconds
            : "previewDurationSeconds" in record
              ? record.previewDurationSeconds
              : DEFAULT_SCREENSHOT_PREFERENCES.previewDurationSeconds;
    const rawAutoCopy =
        "auto_copy" in record
            ? record.auto_copy
            : "autoCopy" in record
              ? record.autoCopy
              : DEFAULT_SCREENSHOT_PREFERENCES.autoCopy;

    return {
        autoCopy: Boolean(rawAutoCopy),
        filenamePattern:
            normalizeFilenamePattern(
                rawFilenamePattern,
                DEFAULT_SCREENSHOT_PREFERENCES.filenamePattern
            ) ?? DEFAULT_SCREENSHOT_PREFERENCES.filenamePattern,
        previewDurationSeconds: normalizePreviewDurationSeconds(
            rawPreviewDuration,
            DEFAULT_SCREENSHOT_PREFERENCES.previewDurationSeconds
        ),
        saveFolder:
            normalizeSaveFolder(rawSaveFolder, DEFAULT_SCREENSHOT_PREFERENCES.saveFolder) ??
            DEFAULT_SCREENSHOT_PREFERENCES.saveFolder,
    };
}

/**
 * Projects a CSS viewport selection rectangle onto native captured PNG pixel coordinates.
 * @param {PixelRect} selectionRect Selection rect in CSS viewport pixels.
 * @param {number} viewportWidth Viewport CSS width.
 * @param {number} viewportHeight Viewport CSS height.
 * @param {number} imageWidth Native captured PNG pixel width.
 * @param {number} imageHeight Native captured PNG pixel height.
 * @returns {PixelRect}
 */
export function projectSelectionToImageCrop(
    selectionRect,
    viewportWidth,
    viewportHeight,
    imageWidth,
    imageHeight
) {
    const safeImageWidth = Math.max(1, Math.round(Number(imageWidth) || 1));
    const safeImageHeight = Math.max(1, Math.round(Number(imageHeight) || 1));
    const safeViewportWidth = Math.max(1, Number(viewportWidth) || safeImageWidth);
    const safeViewportHeight = Math.max(1, Number(viewportHeight) || safeImageHeight);
    const scaleX = safeImageWidth / safeViewportWidth;
    const scaleY = safeImageHeight / safeViewportHeight;

    const left = clampNumber(Math.round(selectionRect.x * scaleX), 0, safeImageWidth - 1);
    const top = clampNumber(Math.round(selectionRect.y * scaleY), 0, safeImageHeight - 1);
    const right = clampNumber(
        Math.round((selectionRect.x + selectionRect.width) * scaleX),
        left + 1,
        safeImageWidth
    );
    const bottom = clampNumber(
        Math.round((selectionRect.y + selectionRect.height) * scaleY),
        top + 1,
        safeImageHeight
    );
    return {
        height: Math.max(1, bottom - top),
        width: Math.max(1, right - left),
        x: left,
        y: top,
    };
}

/**
 * Loads effective `app-screenshot` preferences safely from `context.settings`.
 * @param {Readonly<PluginSettingsApi> | null | undefined} settingsApi Scoped plugin settings API.
 * @returns {Promise<ScreenshotPreferences | null>}
 */
export async function readScreenshotPreferences(settingsApi) {
    if (!settingsApi || typeof settingsApi.get !== "function") {
        return null;
    }
    try {
        const result = await settingsApi.get(null, { view: "effective" });
        const entries =
            result &&
            typeof result === "object" &&
            result.entries &&
            typeof result.entries === "object" &&
            !Array.isArray(result.entries)
                ? /** @type {Record<string, unknown>} */ (result.entries)
                : null;
        return normalizeScreenshotPreferences(entries);
    } catch {
        return null;
    }
}

function clampNumber(value, minValue, maxValue) {
    return Math.min(maxValue, Math.max(minValue, value));
}

function decodeBase64Pure(base64Content) {
    const clean = base64Content.replace(/\s+/g, "");
    if (clean.length === 0 || clean.length % 4 !== 0) {
        return null;
    }
    const output = [];
    for (let index = 0; index < clean.length; index += 4) {
        const first = BASE64_ALPHABET.indexOf(clean[index]);
        const second = BASE64_ALPHABET.indexOf(clean[index + 1]);
        const thirdChar = clean[index + 2];
        const fourthChar = clean[index + 3];
        const third = thirdChar === "=" ? 0 : BASE64_ALPHABET.indexOf(thirdChar);
        const fourth = fourthChar === "=" ? 0 : BASE64_ALPHABET.indexOf(fourthChar);
        if (first < 0 || second < 0 || third < 0 || fourth < 0) {
            return null;
        }
        const combined = (first << 18) | (second << 12) | (third << 6) | fourth;
        output.push((combined >> 16) & 0xff);
        if (thirdChar !== "=") {
            output.push((combined >> 8) & 0xff);
        }
        if (fourthChar !== "=") {
            output.push(combined & 0xff);
        }
    }
    return new Uint8Array(output);
}

function encodeBase64Pure(bytes) {
    let encoded = "";
    for (let index = 0; index < bytes.length; index += 3) {
        const byteOne = bytes[index];
        const hasTwo = index + 1 < bytes.length;
        const hasThree = index + 2 < bytes.length;
        const byteTwo = hasTwo ? bytes[index + 1] : 0;
        const byteThree = hasThree ? bytes[index + 2] : 0;
        const triple = (byteOne << 16) | (byteTwo << 8) | byteThree;
        encoded += BASE64_ALPHABET[(triple >> 18) & 0x3f];
        encoded += BASE64_ALPHABET[(triple >> 12) & 0x3f];
        encoded += hasTwo ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : "=";
        encoded += hasThree ? BASE64_ALPHABET[triple & 0x3f] : "=";
    }
    return encoded;
}

function isValidPathSegment(segment) {
    if (
        typeof segment !== "string" ||
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.endsWith(".") ||
        segment.endsWith(" ") ||
        FORBIDDEN_FILENAME_CHARS_PATTERN.test(segment)
    ) {
        return false;
    }
    const stem = segment.split(".")[0] ?? segment;
    return !WINDOWS_RESERVED_NAME_PATTERN.test(stem);
}
