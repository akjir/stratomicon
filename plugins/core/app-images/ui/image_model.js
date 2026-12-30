// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure domain model, math, formatting, path validation, base64 decoding, and viewer preference
 * helpers for Stratomicon's optional Core `app-images` plugin.
 */

export const APP_IMAGES_BLOCK_DIRECTIVE = "app-images::image";
export const APP_IMAGES_PLUGIN_ID = "app-images";
export const APP_IMAGES_SETTINGS_SECTION_ID = "images-settings";
export const APP_IMAGES_VIDEO_BLOCK_DIRECTIVE = "app-images::video";
export const APP_IMAGES_VIEWER_WINDOW_TYPE_ID = "app-images:viewer";

export const DEFAULT_ZOOM_PERCENT = 100;
export const MAX_VIDEO_BLOB_FALLBACK_BYTES = 32 * 1024 * 1024;
export const MAX_ZOOM_PERCENT = 1600;
export const MIN_ZOOM_PERCENT = 10;

/** @type {ReadonlyArray<"theme" | "checkerboard" | "dark" | "light">} */
export const BACKDROP_MODES = Object.freeze(["theme", "checkerboard", "dark", "light"]);
/** @type {ReadonlyArray<"theme" | "dark" | "light">} */
export const VIDEO_BACKDROP_MODES = Object.freeze(["theme", "dark", "light"]);
export const BLOCK_ALIGN_VALUES = Object.freeze(["left", "center", "right"]);
export const BLOCK_BACKDROP_VALUES = Object.freeze(["auto", "checkerboard", "dark", "light"]);
export const VIDEO_BLOCK_BACKDROP_VALUES = Object.freeze(["auto", "dark", "light"]);
export const BLOCK_WIDTH_VALUES = Object.freeze(["auto", "small", "medium", "full"]);
export const FIT_MODES = Object.freeze(["fit", "width", "actual"]);
export const VIDEO_PLAYBACK_RATES = Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 2]);

export const IMAGE_EXTENSIONS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".bmp",
    ".avif",
    ".ico",
    ".svg",
]);

export const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv", ".mkv"]);

export const MEDIA_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS]);

export const IMAGE_MIME_BY_EXTENSION = Object.freeze({
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
});

export const VIDEO_MIME_BY_EXTENSION = Object.freeze({
    ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".mp4": "video/mp4",
    ".ogv": "video/ogg",
    ".webm": "video/webm",
});

export const MEDIA_MIME_BY_EXTENSION = Object.freeze({
    ...IMAGE_MIME_BY_EXTENSION,
    ...VIDEO_MIME_BY_EXTENSION,
});

export const DEFAULT_IMAGE_PREFERENCES = Object.freeze({
    defaultBackdrop: "theme",
    defaultFitMode: "fit",
    pixelatedRendering: false,
    videoAutoplay: false,
    videoLoop: false,
    videoMuted: false,
});

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const FORBIDDEN_FILENAME_CHARS_TEST_PATTERN =
    /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const FORBIDDEN_NOM_SCALAR_TEST_PATTERN =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const ZOOM_STEPS = Object.freeze([
    10, 15, 25, 33, 50, 67, 75, 100, 125, 150, 200, 300, 400, 600, 800, 1200, 1600,
]);

/**
 * @typedef {{
 *   defaultBackdrop: "theme" | "checkerboard" | "dark" | "light",
 *   defaultFitMode: "fit" | "width" | "actual",
 *   pixelatedRendering: boolean,
 *   videoAutoplay: boolean,
 *   videoLoop: boolean,
 *   videoMuted: boolean,
 * }} ImagePreferences
 */

/**
 * Computes CSS transform declarations for rotation and horizontal/vertical flip.
 * @param {{ flipHorizontal: boolean, flipVertical: boolean, rotationDegrees: number }} state Transform state.
 * @returns {string}
 */
export function buildTransformCss(state) {
    const rotation = normalizeRotationDegrees(state.rotationDegrees);
    const scaleX = state.flipHorizontal ? -1 : 1;
    const scaleY = state.flipVertical ? -1 : 1;
    /** @type {Array<string>} */
    const parts = [];
    if (rotation !== 0) {
        parts.push(`rotate(${rotation}deg)`);
    }
    if (scaleX !== 1 || scaleY !== 1) {
        parts.push(`scale(${scaleX}, ${scaleY})`);
    }
    return parts.join(" ");
}

/**
 * Filters vault file listings to supported non-hidden image files sorted by path.
 * @param {Array<VaultFileEntry> | null | undefined} vaultFiles Complete vault file listing.
 * @returns {Array<VaultFileEntry>}
 */
export function collectVaultImageFiles(vaultFiles) {
    if (!Array.isArray(vaultFiles)) {
        return [];
    }
    return vaultFiles
        .filter(
            (entry) =>
                Boolean(entry) &&
                !entry.isNom &&
                !entry.isHidden &&
                !entry.isSidecar &&
                isImageRelativePath(entry.relativePath)
        )
        .sort((left, right) =>
            left.relativePath.localeCompare(right.relativePath, undefined, { sensitivity: "base" })
        );
}

/**
 * Filters vault file listings to supported non-hidden image and video files sorted by path.
 * @param {Array<VaultFileEntry> | null | undefined} vaultFiles Complete vault file listing.
 * @returns {Array<VaultFileEntry>}
 */
export function collectVaultMediaFiles(vaultFiles) {
    if (!Array.isArray(vaultFiles)) {
        return [];
    }
    return vaultFiles
        .filter(
            (entry) =>
                Boolean(entry) &&
                !entry.isNom &&
                !entry.isHidden &&
                !entry.isSidecar &&
                isMediaRelativePath(entry.relativePath)
        )
        .sort((left, right) =>
            left.relativePath.localeCompare(right.relativePath, undefined, { sensitivity: "base" })
        );
}

/**
 * Filters vault file listings to supported non-hidden video files sorted by path.
 * @param {Array<VaultFileEntry> | null | undefined} vaultFiles Complete vault file listing.
 * @returns {Array<VaultFileEntry>}
 */
export function collectVaultVideoFiles(vaultFiles) {
    if (!Array.isArray(vaultFiles)) {
        return [];
    }
    return vaultFiles
        .filter(
            (entry) =>
                Boolean(entry) &&
                !entry.isNom &&
                !entry.isHidden &&
                !entry.isSidecar &&
                isVideoRelativePath(entry.relativePath)
        )
        .sort((left, right) =>
            left.relativePath.localeCompare(right.relativePath, undefined, { sensitivity: "base" })
        );
}

/**
 * Decodes an RFC 4648 base64 string into a `Uint8Array`.
 * @param {string} base64Content Base64-encoded binary content.
 * @param {StratomiconGlobalObject} [globalObject] Global scope providing `atob`.
 * @returns {Uint8Array | null}
 */
export function decodeBase64ToBytes(base64Content, globalObject = globalThis) {
    if (typeof base64Content !== "string") {
        return null;
    }
    if (base64Content.length === 0) {
        return new Uint8Array(0);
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
 * Extracts the base file name segment from a forward-slash relative path.
 * @param {string | null | undefined} relativePath Normalized relative path.
 * @returns {string}
 */
export function extractFileName(relativePath) {
    const normalized = String(relativePath ?? "").replace(/\\/g, "/").trim();
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

/**
 * Extracts the lowercase dot-prefixed extension from a file name or relative path.
 * @param {string | null | undefined} relativePath Candidate file path.
 * @returns {string}
 */
export function extractLowercaseExtension(relativePath) {
    const fileName = extractFileName(relativePath);
    const { extension } = splitStemExtension(fileName);
    return extension.toLowerCase();
}

/**
 * Extracts the normalized parent folder path (`""` for files at vault root).
 * @param {string | null | undefined} relativePath Normalized relative path.
 * @returns {string}
 */
export function extractParentFolder(relativePath) {
    const normalized = String(relativePath ?? "").replace(/\\/g, "/").trim();
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex > 0 ? normalized.slice(0, slashIndex) : "";
}

/**
 * Formats an exact reduced or compact decimal aspect ratio string for image dimensions.
 * @param {number} width Natural pixel width.
 * @param {number} height Natural pixel height.
 * @returns {string}
 */
export function formatAspectRatio(width, height) {
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
        return "";
    }
    const roundedWidth = Math.round(width);
    const roundedHeight = Math.round(height);
    if (roundedWidth <= 0 || roundedHeight <= 0) {
        return "";
    }
    const divisor = computeGreatestCommonDivisor(roundedWidth, roundedHeight);
    const ratioX = roundedWidth / divisor;
    const ratioY = roundedHeight / divisor;
    if (ratioX <= 32 && ratioY <= 32) {
        return `${ratioX}:${ratioY}`;
    }
    return `${(roundedWidth / roundedHeight).toFixed(2)}:1`;
}

/**
 * Formats a byte size into compact binary units (`B`, `KiB`, `MiB`, `GiB`).
 * @param {number | null | undefined} sizeBytes File size in bytes.
 * @returns {string}
 */
export function formatByteSize(sizeBytes) {
    if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
        return "0 B";
    }
    if (sizeBytes < 1024) {
        return `${Math.round(sizeBytes)} B`;
    }
    if (sizeBytes < 1024 * 1024) {
        return `${(sizeBytes / 1024).toFixed(1)} KiB`;
    }
    if (sizeBytes < 1024 * 1024 * 1024) {
        return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MiB`;
    }
    return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/**
 * Formats image natural pixel dimensions, aspect ratio, and megapixels.
 * @param {number} width Natural pixel width.
 * @param {number} height Natural pixel height.
 * @returns {string}
 */
export function formatDimensionsSummary(width, height) {
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
        return "";
    }
    const roundedWidth = Math.round(width);
    const roundedHeight = Math.round(height);
    if (roundedWidth <= 0 || roundedHeight <= 0) {
        return "";
    }
    const aspect = formatAspectRatio(roundedWidth, roundedHeight);
    const megapixels = (roundedWidth * roundedHeight) / 1_000_000;
    const parts = [`${roundedWidth} × ${roundedHeight}`];
    if (aspect.length > 0) {
        parts.push(aspect);
    }
    if (megapixels >= 0.1) {
        parts.push(`${megapixels.toFixed(1)} MP`);
    }
    return parts.join(" · ");
}

/**
 * Formats a media duration in seconds into `M:SS` or `H:MM:SS` (`""` when unavailable).
 * @param {number | null | undefined} durationSeconds Total duration in seconds.
 * @returns {string}
 */
export function formatDuration(durationSeconds) {
    if (
        typeof durationSeconds !== "number" ||
        !Number.isFinite(durationSeconds) ||
        durationSeconds <= 0
    ) {
        return "";
    }
    const totalSeconds = Math.round(durationSeconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const paddedSeconds = String(seconds).padStart(2, "0");
    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSeconds}`;
    }
    return `${minutes}:${paddedSeconds}`;
}

/**
 * Formats video pixel dimensions, reduced aspect ratio, and optional duration summary.
 * @param {number} width Natural video pixel width.
 * @param {number} height Natural video pixel height.
 * @param {number} [durationSeconds] Optional video duration in seconds.
 * @returns {string}
 */
export function formatVideoDimensionsSummary(width, height, durationSeconds = 0) {
    /** @type {Array<string>} */
    const parts = [];
    if (Number.isFinite(width) && Number.isFinite(height)) {
        const roundedWidth = Math.round(width);
        const roundedHeight = Math.round(height);
        if (roundedWidth > 0 && roundedHeight > 0) {
            parts.push(`${roundedWidth} × ${roundedHeight}`);
            const aspect = formatAspectRatio(roundedWidth, roundedHeight);
            if (aspect.length > 0) {
                parts.push(aspect);
            }
        }
    }
    const formattedDuration = formatDuration(durationSeconds);
    if (formattedDuration.length > 0) {
        parts.push(formattedDuration);
    }
    return parts.join(" · ");
}

/**
 * Classifies a media file path or MIME type as `"video"` or `"image"`.
 * @param {string | null | undefined} relativePath Candidate path or filename.
 * @param {string | null | undefined} [mimeType] Optional MIME type hint.
 * @returns {"video" | "image"}
 */
export function getMediaKind(relativePath, mimeType = "") {
    if (isVideoRelativePath(relativePath)) {
        return "video";
    }
    if (typeof mimeType === "string" && mimeType.trim().toLowerCase().startsWith("video/")) {
        return "video";
    }
    return "image";
}

/**
 * Returns a concise uppercase format badge (`PNG`, `JPG`, `WEBP`, `MP4`, `WEBM`, etc.).
 * @param {string | null | undefined} relativePath Vault-relative media path.
 * @returns {string}
 */
export function getImageFormatBadge(relativePath) {
    const extension = extractLowercaseExtension(relativePath);
    if (extension === ".jpeg") {
        return "JPG";
    }
    return extension.startsWith(".") ? extension.slice(1).toUpperCase() : "IMG";
}

/**
 * Returns true when an event target is an interactive text/form control or contenteditable host.
 * @param {EventTarget | null} target Event target node.
 * @returns {boolean}
 */
export function isEditableEventTarget(target) {
    const element = /** @type {HTMLElement | null} */ (target);
    if (!element) {
        return false;
    }
    const tag = String(element.tagName ?? "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        return true;
    }
    return Boolean(element.isContentEditable);
}

/**
 * Returns true when `relativePath` ends with one of the supported image extensions.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {boolean}
 */
export function isImageRelativePath(relativePath) {
    return IMAGE_EXTENSIONS.has(extractLowercaseExtension(relativePath));
}

/**
 * Returns true when `relativePath` ends with a supported image or video extension.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {boolean}
 */
export function isMediaRelativePath(relativePath) {
    return MEDIA_EXTENSIONS.has(extractLowercaseExtension(relativePath));
}

/**
 * Returns true when `relativePath` ends with one of the supported video extensions.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {boolean}
 */
export function isVideoRelativePath(relativePath) {
    return VIDEO_EXTENSIONS.has(extractLowercaseExtension(relativePath));
}

/**
 * Returns true when `relativePath` is a safe, traversal-free vault-relative image path.
 * @param {unknown} relativePath Candidate vault-relative image path.
 * @returns {boolean}
 */
export function isSafeVaultImagePath(relativePath) {
    return isSafeVaultRelativeFilePath(relativePath) && isImageRelativePath(/** @type {string} */ (relativePath).trim());
}

/**
 * Returns true when `relativePath` is a safe, traversal-free vault-relative image or video path.
 * @param {unknown} relativePath Candidate vault-relative media path.
 * @returns {boolean}
 */
export function isSafeVaultMediaPath(relativePath) {
    return isSafeVaultRelativeFilePath(relativePath) && isMediaRelativePath(/** @type {string} */ (relativePath).trim());
}

/**
 * Returns true when `relativePath` is a safe, traversal-free vault-relative video path.
 * @param {unknown} relativePath Candidate vault-relative video path.
 * @returns {boolean}
 */
export function isSafeVaultVideoPath(relativePath) {
    return isSafeVaultRelativeFilePath(relativePath) && isVideoRelativePath(/** @type {string} */ (relativePath).trim());
}

/**
 * Returns true when `relativePath` is a safe, traversal-free vault-relative file path.
 * @param {unknown} relativePath Candidate vault-relative path.
 * @returns {boolean}
 */
function isSafeVaultRelativeFilePath(relativePath) {
    if (typeof relativePath !== "string") {
        return false;
    }
    const trimmed = relativePath.trim();
    if (
        trimmed.length === 0 ||
        trimmed.startsWith("/") ||
        trimmed.startsWith("\\") ||
        trimmed.includes("\\") ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ) {
        return false;
    }
    const segments = trimmed.split("/");
    for (const segment of segments) {
        if (!isValidPathSegment(segment)) {
            return false;
        }
    }
    return true;
}

/**
 * Validates that a candidate `.nom` string field satisfies `NOM-LEX-001` (no C0/C1/DEL controls,
 * BiDi overrides/isolates, BOM, or lone UTF-16 surrogates) and stays within `maxScalars`.
 * @param {unknown} value Candidate string value.
 * @param {number} [maxScalars] Maximum Unicode scalar count.
 * @returns {boolean}
 */
export function isValidNomStringScalar(value, maxScalars = 512) {
    if (typeof value !== "string") {
        return false;
    }
    if (FORBIDDEN_NOM_SCALAR_TEST_PATTERN.test(value)) {
        return false;
    }
    let scalarCount = 0;
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            const nextCodeUnit = value.charCodeAt(index + 1);
            if (!(nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff)) {
                return false;
            }
            index += 1;
        } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
            return false;
        }
        scalarCount += 1;
        if (scalarCount > maxScalars) {
            return false;
        }
    }
    return true;
}

/**
 * Validates a single portable vault filename or folder segment.
 * @param {string} segment Candidate segment without path separators.
 * @returns {boolean}
 */
export function isValidPathSegment(segment) {
    if (
        typeof segment !== "string" ||
        segment.length === 0 ||
        segment.trim() !== segment ||
        segment === "." ||
        segment === ".." ||
        segment.startsWith(".") ||
        segment.endsWith(".") ||
        FORBIDDEN_FILENAME_CHARS_TEST_PATTERN.test(segment)
    ) {
        return false;
    }
    const baseName = segment.split(".")[0].trimEnd();
    return !WINDOWS_RESERVED_NAME_PATTERN.test(baseName);
}

/**
 * Returns the inferred MIME type for a supported image or video path or `"application/octet-stream"`.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {string}
 */
export function mimeTypeForImagePath(relativePath) {
    const extension = extractLowercaseExtension(relativePath);
    return MEDIA_MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

/**
 * Cycles through the four viewer backdrop contrast modes.
 * @param {string} current Current backdrop mode.
 * @returns {"theme" | "checkerboard" | "dark" | "light"}
 */
export function nextBackdropMode(current) {
    const index = BACKDROP_MODES.indexOf(/** @type {any} */ (current));
    const nextIndex = index >= 0 ? (index + 1) % BACKDROP_MODES.length : 1;
    return BACKDROP_MODES[nextIndex];
}

/**
 * Cycles through the three video viewer backdrop contrast modes (`theme`, `dark`, `light`).
 * @param {string} current Current video backdrop mode.
 * @returns {"theme" | "dark" | "light"}
 */
export function nextVideoBackdropMode(current) {
    const index = VIDEO_BACKDROP_MODES.indexOf(/** @type {any} */ (current));
    const nextIndex = index >= 0 ? (index + 1) % VIDEO_BACKDROP_MODES.length : 1;
    return VIDEO_BACKDROP_MODES[nextIndex];
}

/**
 * Maps any viewer backdrop mode into a valid video backdrop mode (`"checkerboard"` -> `"dark"`).
 * @param {string} rawBackdrop Candidate backdrop mode.
 * @returns {"theme" | "dark" | "light"}
 */
export function normalizeVideoBackdrop(rawBackdrop) {
    if (VIDEO_BACKDROP_MODES.includes(/** @type {any} */ (rawBackdrop))) {
        return /** @type {"theme" | "dark" | "light"} */ (rawBackdrop);
    }
    return rawBackdrop === "checkerboard" ? "dark" : "theme";
}

/**
 * Normalizes a persisted snake_case or in-memory camelCase `app-images` preference object.
 * Ignores unrecognized keys in persisted config sections.
 * @param {Record<string, unknown> | Partial<ImagePreferences> | null | undefined} rawSection Raw or camelCase preferences.
 * @returns {ImagePreferences}
 */
export function normalizeImagePreferences(rawSection) {
    const source = /** @type {Record<string, unknown>} */ (
        rawSection && typeof rawSection === "object" ? rawSection : {}
    );
    const rawBackdrop = source.default_backdrop ?? source.defaultBackdrop;
    const rawFitMode = source.default_fit_mode ?? source.defaultFitMode;
    const rawPixelated = source.pixelated_rendering ?? source.pixelatedRendering;
    const rawVideoAutoplay = source.video_autoplay ?? source.videoAutoplay;
    const rawVideoLoop = source.video_loop ?? source.videoLoop;
    const rawVideoMuted = source.video_muted ?? source.videoMuted;

    const defaultBackdrop = BACKDROP_MODES.includes(/** @type {any} */ (rawBackdrop))
        ? /** @type {ImagePreferences["defaultBackdrop"]} */ (rawBackdrop)
        : DEFAULT_IMAGE_PREFERENCES.defaultBackdrop;
    const defaultFitMode = FIT_MODES.includes(/** @type {any} */ (rawFitMode))
        ? /** @type {ImagePreferences["defaultFitMode"]} */ (rawFitMode)
        : DEFAULT_IMAGE_PREFERENCES.defaultFitMode;
    const pixelatedRendering =
        typeof rawPixelated === "boolean"
            ? rawPixelated
            : DEFAULT_IMAGE_PREFERENCES.pixelatedRendering;
    const videoAutoplay =
        typeof rawVideoAutoplay === "boolean"
            ? rawVideoAutoplay
            : DEFAULT_IMAGE_PREFERENCES.videoAutoplay;
    const videoLoop =
        typeof rawVideoLoop === "boolean" ? rawVideoLoop : DEFAULT_IMAGE_PREFERENCES.videoLoop;
    const videoMuted =
        typeof rawVideoMuted === "boolean" ? rawVideoMuted : DEFAULT_IMAGE_PREFERENCES.videoMuted;

    return {
        defaultBackdrop,
        defaultFitMode,
        pixelatedRendering,
        videoAutoplay,
        videoLoop,
        videoMuted,
    };
}

/**
 * Normalizes a rotation angle to `{0, 90, 180, 270}`.
 * @param {number} degrees Candidate angle in degrees.
 * @returns {0 | 90 | 180 | 270}
 */
export function normalizeRotationDegrees(degrees) {
    if (typeof degrees !== "number" || !Number.isFinite(degrees)) {
        return 0;
    }
    const snapped = ((Math.round(degrees / 90) * 90) % 360 + 360) % 360;
    return /** @type {0 | 90 | 180 | 270} */ (snapped);
}

/**
 * Clamps a numeric zoom percentage into `[MIN_ZOOM_PERCENT, MAX_ZOOM_PERCENT]`.
 * @param {number} value Candidate zoom percentage.
 * @returns {number}
 */
export function normalizeZoomPercent(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return DEFAULT_ZOOM_PERCENT;
    }
    return Math.min(MAX_ZOOM_PERCENT, Math.max(MIN_ZOOM_PERCENT, Math.round(value)));
}

/**
 * Reads persisted `app-images` viewer preferences from `settings.get` with safe default fallback.
 * @param {ShellPluginContext["settings"] | null | undefined} settingsApi Scoped plugin settings API.
 * @returns {Promise<ImagePreferences | null>}
 */
export async function readPluginPreferences(settingsApi) {
    if (typeof settingsApi?.get !== "function") {
        return null;
    }
    try {
        const section = await settingsApi.get(null);
        if (section && typeof section === "object") {
            return normalizeImagePreferences(/** @type {Record<string, unknown>} */ (section));
        }
    } catch {
        // Keep defaults when the plugin settings scope has not been written yet.
    }
    return null;
}

/**
 * Computes previous/next sibling navigation targets around `currentRelativePath`.
 * @param {Array<VaultFileEntry>} orderedImages Ordered list of sibling image entries.
 * @param {string} currentRelativePath Active image relative path.
 * @returns {{ currentIndex: number, nextPath: string | null, previousPath: string | null, totalCount: number }}
 */
export function resolveSiblingNavigation(orderedImages, currentRelativePath) {
    if (!Array.isArray(orderedImages) || orderedImages.length === 0) {
        return { currentIndex: -1, nextPath: null, previousPath: null, totalCount: 0 };
    }
    const currentIndex = orderedImages.findIndex(
        (entry) => entry?.relativePath === currentRelativePath
    );
    if (currentIndex < 0) {
        return {
            currentIndex: -1,
            nextPath: null,
            previousPath: null,
            totalCount: orderedImages.length,
        };
    }
    const previousPath =
        currentIndex > 0 ? orderedImages[currentIndex - 1].relativePath : null;
    const nextPath =
        currentIndex + 1 < orderedImages.length
            ? orderedImages[currentIndex + 1].relativePath
            : null;
    return {
        currentIndex,
        nextPath,
        previousPath,
        totalCount: orderedImages.length,
    };
}

/**
 * Splits a base filename into `{ extension, stem }` preserving case and leading-dot behavior.
 * @param {string} fileName Base file name without folder separators.
 * @returns {{ extension: string, stem: string }}
 */
export function splitStemExtension(fileName) {
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex + 1 >= fileName.length) {
        return { extension: "", stem: fileName };
    }
    return {
        extension: fileName.slice(dotIndex),
        stem: fileName.slice(0, dotIndex),
    };
}

/**
 * Steps zoom percentage smoothly along the geometric `ZOOM_STEPS` table.
 * @param {number} currentZoom Current zoom percentage.
 * @param {1 | -1} direction `+1` to zoom in, `-1` to zoom out.
 * @returns {number}
 */
export function stepZoomPercent(currentZoom, direction) {
    const normalized = normalizeZoomPercent(currentZoom);
    if (direction > 0) {
        for (const step of ZOOM_STEPS) {
            if (step > normalized) {
                return step;
            }
        }
        return MAX_ZOOM_PERCENT;
    }
    for (let index = ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
        if (ZOOM_STEPS[index] < normalized) {
            return ZOOM_STEPS[index];
        }
    }
    return MIN_ZOOM_PERCENT;
}

/**
 * Computes the greatest common divisor of two positive integers iteratively.
 * @param {number} first Positive integer.
 * @param {number} second Positive integer.
 * @returns {number}
 */
function computeGreatestCommonDivisor(first, second) {
    let left = Math.abs(first);
    let right = Math.abs(second);
    while (right !== 0) {
        const remainder = left % right;
        left = right;
        right = remainder;
    }
    return left || 1;
}

/**
 * Strict RFC 4648 base64 decoder fallback for minimal test runtimes lacking `atob`.
 * Rejects mid-string padding, invalid characters, and malformed padding groups.
 * @param {string} encoded Base64 string.
 * @returns {Uint8Array | null}
 */
function decodeBase64Pure(encoded) {
    if (encoded.length % 4 !== 0) {
        return null;
    }
    const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    const output = new Uint8Array((encoded.length / 4) * 3 - padding);
    let writeOffset = 0;
    for (let index = 0; index < encoded.length; index += 4) {
        const isFinalGroup = index + 4 === encoded.length;
        const s0 = BASE64_ALPHABET.indexOf(encoded[index]);
        const s1 = BASE64_ALPHABET.indexOf(encoded[index + 1]);
        const c2 = encoded[index + 2];
        const c3 = encoded[index + 3];
        if (!isFinalGroup && (c2 === "=" || c3 === "=")) {
            return null;
        }
        if (c2 === "=" && c3 !== "=") {
            return null;
        }
        const s2 = c2 === "=" ? 0 : BASE64_ALPHABET.indexOf(c2);
        const s3 = c3 === "=" ? 0 : BASE64_ALPHABET.indexOf(c3);
        if (s0 < 0 || s1 < 0 || (c2 !== "=" && s2 < 0) || (c3 !== "=" && s3 < 0)) {
            return null;
        }
        const triple = (s0 << 18) | (s1 << 12) | (s2 << 6) | s3;
        output[writeOffset] = (triple >> 16) & 0xff;
        writeOffset += 1;
        if (c2 !== "=") {
            output[writeOffset] = (triple >> 8) & 0xff;
            writeOffset += 1;
        }
        if (c3 !== "=") {
            output[writeOffset] = triple & 0xff;
            writeOffset += 1;
        }
    }
    return output;
}
