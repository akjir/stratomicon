// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure domain model, math, formatting, path sanitization, base64 codecs, clipboard extraction,
 * and preference helpers for Stratomicon's mandatory Core `app-images` plugin.
 */

export const APP_IMAGES_PLUGIN_ID = "app-images";
export const APP_IMAGES_SETTINGS_SECTION_ID = "images-settings";
export const APP_IMAGES_WINDOW_TYPE_ID = "app-images:images";

export const DEFAULT_ZOOM_PERCENT = 100;
export const MAX_VAULT_BINARY_BYTES = 32 * 1024 * 1024;
export const MAX_ZOOM_PERCENT = 1600;
export const MIN_ZOOM_PERCENT = 10;

/** @type {ReadonlyArray<"theme" | "checkerboard" | "dark" | "light">} */
export const BACKDROP_MODES = Object.freeze(["theme", "checkerboard", "dark", "light"]);
export const BLOCK_ALIGN_VALUES = Object.freeze(["left", "center", "right"]);
export const BLOCK_BACKDROP_VALUES = Object.freeze(["auto", "checkerboard", "dark", "light"]);
export const BLOCK_WIDTH_VALUES = Object.freeze(["auto", "small", "medium", "full"]);
export const FIT_MODES = Object.freeze(["fit", "width", "actual"]);
export const GALLERY_DENSITIES = Object.freeze(["compact", "medium", "large"]);
export const IMAGE_SORT_MODES = Object.freeze([
    "name_asc",
    "name_desc",
    "modified_desc",
    "size_desc",
]);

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

export const EXTENSION_BY_IMAGE_MIME = Object.freeze({
    "image/avif": ".avif",
    "image/bmp": ".bmp",
    "image/gif": ".gif",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/svg+xml": ".svg",
    "image/vnd.microsoft.icon": ".ico",
    "image/webp": ".webp",
    "image/x-icon": ".ico",
});

export const DEFAULT_IMAGE_PREFERENCES = Object.freeze({
    defaultBackdrop: "theme",
    defaultFitMode: "fit",
    galleryDensity: "medium",
    importFolder: "assets/images",
    pixelatedRendering: false,
});

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BTOA_CHUNK_BYTES = 12_288;
const FORBIDDEN_FILENAME_CHARS_REPLACE_PATTERN = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const FORBIDDEN_FILENAME_CHARS_TEST_PATTERN = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const FORBIDDEN_NOM_SCALAR_STRIP_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const FORBIDDEN_NOM_SCALAR_TEST_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const LEADING_DOTS_OR_SPACE_PATTERN = /^[.\s]+/;
const TRAILING_DOTS_OR_SPACE_PATTERN = /[.\s]+$/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const ZOOM_STEPS = Object.freeze([
    10, 15, 25, 33, 50, 67, 75, 100, 125, 150, 200, 300, 400, 600, 800, 1200, 1600,
]);

/**
 * @typedef {{
 *   defaultBackdrop: "theme" | "checkerboard" | "dark" | "light",
 *   defaultFitMode: "fit" | "width" | "actual",
 *   galleryDensity: "compact" | "medium" | "large",
 *   importFolder: string,
 *   pixelatedRendering: boolean,
 * }} ImagePreferences
 */

/**
 * Builds a minimal canonical `NOM Base 1.0.0` `image` block snippet omitting default enum fields.
 * @param {string} relativePath Vault-relative image path.
 * @param {string} [altText] Optional alt description.
 * @returns {string}
 */
export function buildNomImageBlockSnippet(relativePath, altText = "") {
    const escapedSource = escapeNomQuotedString(relativePath);
    const lines = [
        `image img001 ${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")} {`,
        `    src "${escapedSource}"`,
    ];
    const trimmedAlt = typeof altText === "string" ? altText.trim() : "";
    if (trimmedAlt.length > 0) {
        lines.push(`    alt "${escapeNomQuotedString(trimmedAlt)}"`);
    }
    lines.push("}");
    return lines.join("\n");
}

/**
 * Builds a deterministic timestamped filename for pasted clipboard images.
 * @param {string | null | undefined} mimeType Clipboard image MIME type.
 * @param {Date} [nowDate] Clock source for deterministic testing.
 * @returns {string}
 */
export function buildPastedImageFileName(mimeType, nowDate = new Date()) {
    const normalizedMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
    const extension = EXTENSION_BY_IMAGE_MIME[normalizedMime] ?? ".png";
    const year = String(nowDate.getUTCFullYear());
    const month = String(nowDate.getUTCMonth() + 1).padStart(2, "0");
    const day = String(nowDate.getUTCDate()).padStart(2, "0");
    const hours = String(nowDate.getUTCHours()).padStart(2, "0");
    const minutes = String(nowDate.getUTCMinutes()).padStart(2, "0");
    const seconds = String(nowDate.getUTCSeconds()).padStart(2, "0");
    return `pasted-${year}${month}${day}-${hours}${minutes}${seconds}${extension}`;
}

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
 * Composes a collision-free vault-relative target path inside `targetFolder` for an imported file.
 * @param {Set<string> | Array<string>} existingPaths Currently known vault-relative file paths.
 * @param {string} targetFolder Normalized target vault folder (`""` for root).
 * @param {string} rawFileName Candidate file name from OS drop, file picker, or clipboard.
 * @param {string} [fallbackExtension] Default extension when the input lacks a valid image extension.
 * @returns {string}
 */
export function buildUniqueImportTargetPath(
    existingPaths,
    targetFolder,
    rawFileName,
    fallbackExtension = ".png"
) {
    const knownLower = new Set();
    for (const entry of existingPaths ?? []) {
        if (typeof entry === "string") {
            knownLower.add(entry.toLowerCase());
        }
    }
    const cleanFolder = normalizeImportFolder(targetFolder, "");
    const cleanName = sanitizeImportFileName(rawFileName, fallbackExtension);
    const { extension, stem } = splitStemExtension(cleanName);

    const joinPath = (name) => (cleanFolder.length > 0 ? `${cleanFolder}/${name}` : name);
    const initialPath = joinPath(`${stem}${extension}`);
    if (!knownLower.has(initialPath.toLowerCase())) {
        return initialPath;
    }

    for (let suffix = 2; suffix < 10_000; suffix += 1) {
        const candidate = joinPath(`${stem}-${suffix}${extension}`);
        if (!knownLower.has(candidate.toLowerCase())) {
            return candidate;
        }
    }
    return joinPath(`${stem}-${Date.now()}${extension}`);
}

/**
 * Computes sorted folder counts across all vault image entries.
 * @param {Array<VaultFileEntry>} imageFiles Vault image entries.
 * @returns {Array<{ count: number, folder: string }>}
 */
export function collectImageFolders(imageFiles) {
    /** @type {Map<string, number>} */
    const countsByFolder = new Map();
    for (const entry of imageFiles ?? []) {
        const folder = extractParentFolder(entry?.relativePath ?? "");
        countsByFolder.set(folder, (countsByFolder.get(folder) ?? 0) + 1);
    }
    return [...countsByFolder.entries()]
        .map(([folder, count]) => ({ count, folder }))
        .sort((left, right) => {
            if (left.folder === "" && right.folder !== "") {
                return -1;
            }
            if (right.folder === "" && left.folder !== "") {
                return 1;
            }
            return left.folder.localeCompare(right.folder, undefined, { sensitivity: "base" });
        });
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
                isImageRelativePath(entry.relativePath)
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
 * Encodes arbitrary bytes into canonical RFC 4648 Standard Base64 using stack-safe chunked `btoa`
 * when available, avoiding main-thread string-concatenation stalls on multi-megabyte images.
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
 * Escapes backslashes, quotes, and newlines while stripping forbidden `NOM-LEX-001` control and
 * BiDi scalars for `NOM Base 1.0.0` quoted strings.
 * @param {string} rawText Plain string value.
 * @returns {string}
 */
export function escapeNomQuotedString(rawText) {
    return String(rawText ?? "")
        .replace(FORBIDDEN_NOM_SCALAR_STRIP_PATTERN, "")
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
}

/**
 * Extracts supported image `File` entries from a DOM `ClipboardEvent`.
 * @param {ClipboardEvent} event Paste event.
 * @returns {Array<File>}
 */
export function extractClipboardImageFiles(event) {
    /** @type {Array<File>} */
    const results = [];
    for (const item of Array.from(event.clipboardData?.items ?? [])) {
        if (item.kind === "file") {
            const file = item.getAsFile();
            if (file !== null && resolveSupportedImageExtension(file) !== null) {
                results.push(file);
            }
        }
    }
    if (results.length > 0) {
        return results;
    }
    return Array.from(event.clipboardData?.files ?? []).filter(
        (entry) => Boolean(entry) && resolveSupportedImageExtension(entry) !== null
    );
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
 * Filters and sorts vault image files according to folder, format, search query, and sort mode.
 * @param {Array<VaultFileEntry>} imageFiles Full vault image list.
 * @param {{ folder?: string | null, format?: string | null, query?: string | null, sort?: string | null }} criteria Filter and sort options.
 * @returns {Array<VaultFileEntry>}
 */
export function filterAndSortImages(imageFiles, criteria = {}) {
    const folderFilter = typeof criteria.folder === "string" ? criteria.folder : null;
    const formatFilter =
        typeof criteria.format === "string" && criteria.format.length > 0
            ? criteria.format.toUpperCase()
            : null;
    const normalizedQuery =
        typeof criteria.query === "string" ? criteria.query.trim().toLowerCase() : "";
    const sortMode = IMAGE_SORT_MODES.includes(criteria.sort ?? "")
        ? /** @type {string} */ (criteria.sort)
        : "name_asc";

    const filtered = (imageFiles ?? []).filter((entry) => {
        if (folderFilter !== null && extractParentFolder(entry.relativePath) !== folderFilter) {
            return false;
        }
        if (formatFilter !== null && getImageFormatBadge(entry.relativePath) !== formatFilter) {
            return false;
        }
        if (normalizedQuery.length > 0) {
            const haystack = `${entry.fileName} ${entry.relativePath}`.toLowerCase();
            if (!haystack.includes(normalizedQuery)) {
                return false;
            }
        }
        return true;
    });

    return filtered.sort((left, right) => compareImageEntries(left, right, sortMode));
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
 * Returns a concise uppercase format badge (`PNG`, `JPG`, `WEBP`, `AVIF`, `SVG`, etc.).
 * @param {string | null | undefined} relativePath Vault-relative image path.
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
 * Returns true when `relativePath` is a safe, traversal-free vault-relative image path.
 * @param {unknown} relativePath Candidate vault-relative image path.
 * @returns {boolean}
 */
export function isSafeVaultImagePath(relativePath) {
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
    return isImageRelativePath(trimmed);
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
 * Returns the inferred MIME type for a supported image path or `"application/octet-stream"`.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {string}
 */
export function mimeTypeForImagePath(relativePath) {
    const extension = extractLowercaseExtension(relativePath);
    return IMAGE_MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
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
 * Normalizes a persisted snake_case or in-memory camelCase `app-images` preference object.
 * @param {Record<string, unknown> | Partial<ImagePreferences> | null | undefined} rawSection Raw or camelCase preferences.
 * @returns {ImagePreferences}
 */
export function normalizeImagePreferences(rawSection) {
    const source = /** @type {Record<string, unknown>} */ (
        rawSection && typeof rawSection === "object" ? rawSection : {}
    );
    const rawBackdrop = source.default_backdrop ?? source.defaultBackdrop;
    const rawFitMode = source.default_fit_mode ?? source.defaultFitMode;
    const rawDensity = source.gallery_density ?? source.galleryDensity;
    const rawImportFolder = source.import_folder ?? source.importFolder;
    const rawPixelated = source.pixelated_rendering ?? source.pixelatedRendering;

    const defaultBackdrop = BACKDROP_MODES.includes(/** @type {any} */ (rawBackdrop))
        ? /** @type {ImagePreferences["defaultBackdrop"]} */ (rawBackdrop)
        : DEFAULT_IMAGE_PREFERENCES.defaultBackdrop;
    const defaultFitMode = FIT_MODES.includes(/** @type {any} */ (rawFitMode))
        ? /** @type {ImagePreferences["defaultFitMode"]} */ (rawFitMode)
        : DEFAULT_IMAGE_PREFERENCES.defaultFitMode;
    const galleryDensity = GALLERY_DENSITIES.includes(/** @type {any} */ (rawDensity))
        ? /** @type {ImagePreferences["galleryDensity"]} */ (rawDensity)
        : DEFAULT_IMAGE_PREFERENCES.galleryDensity;
    const importFolder = normalizeImportFolder(
        rawImportFolder,
        DEFAULT_IMAGE_PREFERENCES.importFolder
    );
    const pixelatedRendering =
        typeof rawPixelated === "boolean"
            ? rawPixelated
            : DEFAULT_IMAGE_PREFERENCES.pixelatedRendering;

    return {
        defaultBackdrop,
        defaultFitMode,
        galleryDensity,
        importFolder,
        pixelatedRendering,
    };
}

/**
 * Validates and normalizes a vault-relative import folder path (allowing `""` for vault root).
 * Returns `fallback` when input is not a string or contains invalid/unsafe path segments.
 * @param {unknown} rawFolder Candidate folder string.
 * @param {string | null} [fallback] Fallback value when input is invalid.
 * @returns {any}
 */
export function normalizeImportFolder(rawFolder, fallback = DEFAULT_IMAGE_PREFERENCES.importFolder) {
    if (typeof rawFolder !== "string") {
        return fallback;
    }
    const trimmed = rawFolder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (trimmed.length === 0) {
        return "";
    }
    /** @type {Array<string>} */
    const cleanSegments = [];
    for (const rawSegment of trimmed.split("/")) {
        const segment = rawSegment.trim();
        if (!isValidPathSegment(segment)) {
            return fallback;
        }
        cleanSegments.push(segment);
    }
    return cleanSegments.join("/");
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
 * Reads persisted `app-images` preferences from `config.get` with safe default fallback.
 * @param {Readonly<PluginConfigApi> | null | undefined} configApi Scoped plugin config API.
 * @returns {Promise<ImagePreferences | null>}
 */
export async function readPluginPreferences(configApi) {
    if (typeof configApi?.get !== "function") {
        return null;
    }
    try {
        const section = await configApi.get({
            kind: "plugin",
            name: APP_IMAGES_PLUGIN_ID,
        });
        if (section && typeof section === "object") {
            return normalizeImagePreferences(/** @type {Record<string, unknown>} */ (section));
        }
    } catch {
        // Keep defaults when the plugin config section has not been written yet.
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
 * Resolves a supported lowercase image extension for a browser `File`, or `null` when unsupported.
 * Prevents unsupported MIME types (such as `image/heic` or `image/tiff`) from being silently renamed
 * to `.png`.
 * @param {{ name?: string, type?: string } | null | undefined} file Candidate browser File/Blob.
 * @returns {string | null}
 */
export function resolveSupportedImageExtension(file) {
    if (!file || typeof file !== "object") {
        return null;
    }
    const nameExtension = extractLowercaseExtension(file.name);
    if (IMAGE_EXTENSIONS.has(nameExtension)) {
        return nameExtension;
    }
    const normalizedMime = typeof file.type === "string" ? file.type.trim().toLowerCase() : "";
    return EXTENSION_BY_IMAGE_MIME[normalizedMime] ?? null;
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
 * Compares two `VaultFileEntry` image items according to `sortMode`.
 * @param {VaultFileEntry} left Left item.
 * @param {VaultFileEntry} right Right item.
 * @param {string} sortMode Canonical sort mode.
 * @returns {number}
 */
function compareImageEntries(left, right, sortMode) {
    if (sortMode === "name_desc") {
        return right.fileName.localeCompare(left.fileName, undefined, { sensitivity: "base" });
    }
    if (sortMode === "modified_desc") {
        const diff = (right.modifiedAtMs ?? 0) - (left.modifiedAtMs ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    if (sortMode === "size_desc") {
        const diff = (right.sizeBytes ?? 0) - (left.sizeBytes ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return left.fileName.localeCompare(right.fileName, undefined, { sensitivity: "base" });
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

/**
 * Pure RFC 4648 base64 encoder fallback for minimal runtimes lacking `btoa`.
 * @param {Uint8Array} bytes Raw binary bytes.
 * @returns {string}
 */
function encodeBase64Pure(bytes) {
    const totalQuads = Math.ceil(bytes.length / 3);
    /** @type {Array<string>} */
    const chars = new Array(totalQuads * 4);
    let out = 0;
    for (let index = 0; index < bytes.length; index += 3) {
        const first = bytes[index];
        const hasSecond = index + 1 < bytes.length;
        const hasThird = index + 2 < bytes.length;
        const second = hasSecond ? bytes[index + 1] : 0;
        const third = hasThird ? bytes[index + 2] : 0;
        const triple = (first << 16) | (second << 8) | third;
        chars[out] = BASE64_ALPHABET[(triple >> 18) & 0x3f];
        chars[out + 1] = BASE64_ALPHABET[(triple >> 12) & 0x3f];
        chars[out + 2] = hasSecond ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : "=";
        chars[out + 3] = hasThird ? BASE64_ALPHABET[triple & 0x3f] : "=";
        out += 4;
    }
    return chars.join("");
}

/**
 * Sanitizes an imported image filename segment into a portable non-hidden vault filename.
 * @param {string} rawFileName Candidate file name.
 * @param {string} fallbackExtension Fallback image extension.
 * @returns {string}
 */
function sanitizeImportFileName(rawFileName, fallbackExtension) {
    const baseName = extractFileName(rawFileName)
        .replace(FORBIDDEN_FILENAME_CHARS_REPLACE_PATTERN, "-")
        .replace(LEADING_DOTS_OR_SPACE_PATTERN, "")
        .replace(TRAILING_DOTS_OR_SPACE_PATTERN, "");
    const { extension, stem } = splitStemExtension(baseName);
    const normalizedFallback = String(fallbackExtension ?? "").toLowerCase();
    const safeExtension = IMAGE_EXTENSIONS.has(extension.toLowerCase())
        ? extension.toLowerCase()
        : IMAGE_EXTENSIONS.has(normalizedFallback)
          ? normalizedFallback
          : ".png";
    let safeStem = stem
        .replace(LEADING_DOTS_OR_SPACE_PATTERN, "")
        .replace(TRAILING_DOTS_OR_SPACE_PATTERN, "")
        .slice(0, 120);
    if (safeStem.length === 0 || WINDOWS_RESERVED_NAME_PATTERN.test(safeStem)) {
        safeStem = "image";
    }
    return `${safeStem}${safeExtension}`;
}
