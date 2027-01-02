// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure domain model, filtering, sorting, formatting, path sanitization, base64 codecs, clipboard
 * extraction, `.nom` `app-media::image` snippet generation, and preference helpers for
 * Stratomicon's optional Core `app-gallery` plugin.
 */

import { matchesTagFilters } from "./gallery_tags_model.js";

export const APP_GALLERY_PLUGIN_ID = "app-gallery";
export const APP_GALLERY_SETTINGS_SECTION_ID = "gallery-settings";
export const APP_GALLERY_WINDOW_TYPE_ID = "app-gallery:gallery";
export const APP_MEDIA_IMAGE_BLOCK_DIRECTIVE = "app-media::image";
export const APP_MEDIA_VIDEO_BLOCK_DIRECTIVE = "app-media::video";

export const MAX_SVG_PREVIEW_BYTES = 4 * 1024 * 1024;
export const MAX_VAULT_BINARY_BYTES = 32 * 1024 * 1024;

export const GALLERY_GRID_SIZES = Object.freeze(["small", "medium", "large"]);
export const GALLERY_MEDIA_TYPE_FILTERS = Object.freeze(["all", "images", "videos"]);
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

export const VIDEO_EXTENSIONS = new Set([
    ".3gp",
    ".avi",
    ".m4v",
    ".mkv",
    ".mov",
    ".mp4",
    ".mpeg",
    ".mpg",
    ".ogv",
    ".rm",
    ".webm",
    ".wmv",
]);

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
    ".3gp": "video/3gpp",
    ".avi": "video/x-msvideo",
    ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".mp4": "video/mp4",
    ".mpeg": "video/mpeg",
    ".mpg": "video/mpeg",
    ".ogv": "video/ogg",
    ".rm": "application/vnd.rn-realmedia",
    ".webm": "video/webm",
    ".wmv": "video/x-ms-wmv",
});

export const MEDIA_MIME_BY_EXTENSION = Object.freeze({
    ...IMAGE_MIME_BY_EXTENSION,
    ...VIDEO_MIME_BY_EXTENSION,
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

export const EXTENSION_BY_VIDEO_MIME = Object.freeze({
    "application/vnd.rn-realmedia": ".rm",
    "video/3gp": ".3gp",
    "video/3gpp": ".3gp",
    "video/mp4": ".mp4",
    "video/mpeg": ".mpg",
    "video/ogg": ".ogv",
    "video/quicktime": ".mov",
    "video/vnd.avi": ".avi",
    "video/vnd.rn-realvideo": ".rm",
    "video/webm": ".webm",
    "video/x-m4v": ".m4v",
    "video/x-matroska": ".mkv",
    "video/x-ms-asf": ".wmv",
    "video/x-ms-wmv": ".wmv",
    "video/x-msvideo": ".avi",
});

export const EXTENSION_BY_MEDIA_MIME = Object.freeze({
    ...EXTENSION_BY_IMAGE_MIME,
    ...EXTENSION_BY_VIDEO_MIME,
});

export const DEFAULT_GALLERY_PREFERENCES = Object.freeze({
    galleryGridSize: "medium",
    importFolder: "assets/images",
    showCardInfo: true,
    showToolbar: true,
});

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BTOA_CHUNK_BYTES = 12_288;
const FORBIDDEN_FILENAME_CHARS_REPLACE_PATTERN =
    /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BLOCK_ID_LENGTH = 10;
const FORBIDDEN_FILENAME_CHARS_TEST_PATTERN =
    /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const FORBIDDEN_NOM_SCALAR_STRIP_PATTERN =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const LEADING_DOTS_OR_SPACE_PATTERN = /^[.\s]+/;
const TRAILING_DOTS_OR_SPACE_PATTERN = /[.\s]+$/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * @typedef {{
 *   galleryGridSize: "small" | "medium" | "large",
 *   importFolder: string,
 *   showCardInfo: boolean,
 *   showToolbar: boolean,
 * }} GalleryPreferences
 */

let fallbackBlockIdCounter = 0;

/**
 * Builds a minimal canonical `NOM Base 1.0.0` `app-media::image` block snippet omitting default enum fields.
 * Generates a fresh 10-character Base62 block ID by default so pasting multiple snippets never creates duplicates.
 * @param {string} relativePath Vault-relative image path.
 * @param {string} [altText] Optional alt description.
 * @param {string} [blockId] Optional explicit 10-character Base62 block ID override.
 * @returns {string}
 */
export function buildNomImageBlockSnippet(relativePath, altText = "", blockId = "") {
    const escapedSource = escapeNomQuotedString(relativePath);
    const resolvedBlockId =
        typeof blockId === "string" && /^[0-9A-Za-z]{1,64}$/.test(blockId)
            ? blockId
            : generateBase62BlockId();
    const lines = [
        `${APP_MEDIA_IMAGE_BLOCK_DIRECTIVE} ${resolvedBlockId} ${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")} {`,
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
 * Builds a minimal canonical `NOM Base 1.0.0` `app-media::image` or `app-media::video` block snippet.
 * @param {string} relativePath Vault-relative media path.
 * @param {string} [labelText] Optional alt/caption text.
 * @param {string} [blockId] Optional explicit 10-character Base62 block ID override.
 * @returns {string}
 */
export function buildNomMediaBlockSnippet(relativePath, labelText = "", blockId = "") {
    if (isVideoRelativePath(relativePath)) {
        return buildNomVideoBlockSnippet(relativePath, labelText, blockId);
    }
    return buildNomImageBlockSnippet(relativePath, labelText, blockId);
}

/**
 * Builds a minimal canonical `NOM Base 1.0.0` `app-media::video` block snippet omitting defaults.
 * @param {string} relativePath Vault-relative video path.
 * @param {string} [captionText] Optional caption description.
 * @param {string} [blockId] Optional explicit 10-character Base62 block ID override.
 * @returns {string}
 */
export function buildNomVideoBlockSnippet(relativePath, captionText = "", blockId = "") {
    const escapedSource = escapeNomQuotedString(relativePath);
    const resolvedBlockId =
        typeof blockId === "string" && /^[0-9A-Za-z]{1,64}$/.test(blockId)
            ? blockId
            : generateBase62BlockId();
    const lines = [
        `${APP_MEDIA_VIDEO_BLOCK_DIRECTIVE} ${resolvedBlockId} ${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")} {`,
        `    src "${escapedSource}"`,
    ];
    const trimmedCaption = typeof captionText === "string" ? captionText.trim() : "";
    if (trimmedCaption.length > 0) {
        lines.push(`    caption "${escapeNomQuotedString(trimmedCaption)}"`);
    }
    lines.push("}");
    return lines.join("\n");
}

/**
 * Builds a deterministic timestamped filename for pasted clipboard images or videos.
 * @param {string | null | undefined} mimeType Clipboard media MIME type.
 * @param {Date} [nowDate] Clock source for deterministic testing.
 * @returns {string}
 */
export function buildPastedImageFileName(mimeType, nowDate = new Date()) {
    const normalizedMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
    const extension = EXTENSION_BY_MEDIA_MIME[normalizedMime] ?? ".png";
    const year = String(nowDate.getUTCFullYear());
    const month = String(nowDate.getUTCMonth() + 1).padStart(2, "0");
    const day = String(nowDate.getUTCDate()).padStart(2, "0");
    const hours = String(nowDate.getUTCHours()).padStart(2, "0");
    const minutes = String(nowDate.getUTCMinutes()).padStart(2, "0");
    const seconds = String(nowDate.getUTCSeconds()).padStart(2, "0");
    return `pasted-${year}${month}${day}-${hours}${minutes}${seconds}${extension}`;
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
 * Extracts supported image and video `File` entries from a DOM `ClipboardEvent`.
 * @param {ClipboardEvent} event Paste event.
 * @returns {Array<File>}
 */
export function extractClipboardImageFiles(event) {
    return extractClipboardMediaFiles(event);
}

/**
 * Extracts supported image and video `File` entries from a DOM `ClipboardEvent`.
 * @param {ClipboardEvent} event Paste event.
 * @returns {Array<File>}
 */
export function extractClipboardMediaFiles(event) {
    /** @type {Array<File>} */
    const results = [];
    for (const item of Array.from(event.clipboardData?.items ?? [])) {
        if (item.kind === "file") {
            const file = item.getAsFile();
            if (file !== null && resolveSupportedMediaExtension(file) !== null) {
                results.push(file);
            }
        }
    }
    if (results.length > 0) {
        return results;
    }
    return Array.from(event.clipboardData?.files ?? []).filter(
        (entry) => Boolean(entry) && resolveSupportedMediaExtension(entry) !== null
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
 * Filters and sorts vault media files according to media type (`all`/`images`/`videos`), folder,
 * format, tags, search query, and sort mode.
 * @param {Array<VaultFileEntry>} mediaFiles Full vault media list.
 * @param {{
 *   folder?: string | null,
 *   format?: string | null,
 *   mediaType?: "all" | "images" | "videos" | null,
 *   query?: string | null,
 *   selectedTags?: ReadonlyArray<string>,
 *   sort?: string | null,
 *   tagsByPath?: Map<string, { tags?: ReadonlyArray<string> }> | null,
 *   untaggedOnly?: boolean,
 * }} criteria Filter and sort options.
 * @returns {Array<VaultFileEntry>}
 */
export function filterAndSortImages(mediaFiles, criteria = {}) {
    return filterAndSortMedia(mediaFiles, criteria);
}

/**
 * Filters and sorts vault media files according to media type, folder, format, tags, query, and sort.
 * @param {Array<VaultFileEntry>} mediaFiles Full vault media list.
 * @param {{
 *   folder?: string | null,
 *   format?: string | null,
 *   mediaType?: "all" | "images" | "videos" | null,
 *   query?: string | null,
 *   selectedTags?: ReadonlyArray<string>,
 *   sort?: string | null,
 *   tagsByPath?: Map<string, { tags?: ReadonlyArray<string> }> | null,
 *   untaggedOnly?: boolean,
 * }} criteria Filter and sort options.
 * @returns {Array<VaultFileEntry>}
 */
export function filterAndSortMedia(mediaFiles, criteria = {}) {
    const mediaType =
        criteria.mediaType === "images" || criteria.mediaType === "videos"
            ? criteria.mediaType
            : "all";
    const folderFilter = typeof criteria.folder === "string" ? criteria.folder : null;
    const formatFilter =
        typeof criteria.format === "string" && criteria.format.length > 0
            ? criteria.format.toUpperCase()
            : null;
    const normalizedQuery =
        typeof criteria.query === "string" ? criteria.query.trim().toLowerCase() : "";
    const selectedTags = Array.isArray(criteria.selectedTags) ? criteria.selectedTags : [];
    const untaggedOnly = Boolean(criteria.untaggedOnly);
    const tagsByPath = criteria.tagsByPath instanceof Map ? criteria.tagsByPath : null;
    const sortMode = IMAGE_SORT_MODES.includes(criteria.sort ?? "")
        ? /** @type {string} */ (criteria.sort)
        : "name_asc";

    const filtered = (mediaFiles ?? []).filter((entry) => {
        if (mediaType === "images" && getMediaKind(entry.relativePath, entry.mimeType) !== "image") {
            return false;
        }
        if (mediaType === "videos" && getMediaKind(entry.relativePath, entry.mimeType) !== "video") {
            return false;
        }
        if (folderFilter !== null && extractParentFolder(entry.relativePath) !== folderFilter) {
            return false;
        }
        if (formatFilter !== null && getMediaFormatBadge(entry.relativePath) !== formatFilter) {
            return false;
        }
        const entryTags = tagsByPath?.get(entry.relativePath)?.tags ?? [];
        if (
            (untaggedOnly || selectedTags.length > 0) &&
            !matchesTagFilters(entryTags, selectedTags, untaggedOnly)
        ) {
            return false;
        }
        if (normalizedQuery.length > 0) {
            const tagsHaystack = entryTags.length > 0 ? ` ${entryTags.join(" ")}` : "";
            const haystack = `${entry.fileName} ${entry.relativePath}${tagsHaystack}`.toLowerCase();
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
    return getMediaFormatBadge(relativePath);
}

/**
 * Returns a concise uppercase format badge (`PNG`, `JPG`, `WEBP`, `MP4`, `WEBM`, `MKV`, etc.).
 * @param {string | null | undefined} relativePath Vault-relative media path.
 * @returns {string}
 */
export function getMediaFormatBadge(relativePath) {
    const extension = extractLowercaseExtension(relativePath);
    if (extension === ".jpeg") {
        return "JPG";
    }
    return extension.startsWith(".") ? extension.slice(1).toUpperCase() : "IMG";
}

/**
 * Classifies a media file path or MIME type as `"video"` or `"image"`.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @param {string | null | undefined} [mimeType] Optional MIME type hint.
 * @returns {"image" | "video"}
 */
export function getMediaKind(relativePath, mimeType = "") {
    if (isVideoRelativePath(relativePath)) {
        return "video";
    }
    const lowerMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
    if (
        lowerMime.startsWith("video/") ||
        lowerMime === "application/vnd.rn-realmedia" ||
        lowerMime === "application/vnd.rn-realmedia-vbr"
    ) {
        return "video";
    }
    return "image";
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
 * Returns true when `relativePath` ends with `.svg` (ASCII case-insensitive).
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {boolean}
 */
export function isSvgRelativePath(relativePath) {
    return extractLowercaseExtension(relativePath) === ".svg";
}

/**
 * Returns true when `relativePath` ends with a supported video extension.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {boolean}
 */
export function isVideoRelativePath(relativePath) {
    return VIDEO_EXTENSIONS.has(extractLowercaseExtension(relativePath));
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
    return mimeTypeForMediaPath(relativePath);
}

/**
 * Returns the inferred MIME type for a supported image or video path or `"application/octet-stream"`.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {string}
 */
export function mimeTypeForMediaPath(relativePath) {
    const extension = extractLowercaseExtension(relativePath);
    return MEDIA_MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

/**
 * Normalizes a persisted snake_case or in-memory camelCase `app-gallery` preference object.
 * @param {Record<string, unknown> | Partial<GalleryPreferences> | null | undefined} rawSection Raw or camelCase preferences.
 * @returns {GalleryPreferences}
 */
export function normalizeGalleryPreferences(rawSection) {
    const source = /** @type {Record<string, unknown>} */ (
        rawSection && typeof rawSection === "object" ? rawSection : {}
    );
    const rawGridSize = source.gallery_grid_size ?? source.galleryGridSize;
    const rawImportFolder = source.import_folder ?? source.importFolder;
    const rawShowCardInfo = source.show_card_info ?? source.showCardInfo;
    const rawShowToolbar = source.show_toolbar ?? source.showToolbar;

    const galleryGridSize = GALLERY_GRID_SIZES.includes(/** @type {any} */ (rawGridSize))
        ? /** @type {GalleryPreferences["galleryGridSize"]} */ (rawGridSize)
        : DEFAULT_GALLERY_PREFERENCES.galleryGridSize;
    const importFolder = normalizeImportFolder(
        rawImportFolder,
        DEFAULT_GALLERY_PREFERENCES.importFolder
    );
    const showCardInfo =
        typeof rawShowCardInfo === "boolean"
            ? rawShowCardInfo
            : DEFAULT_GALLERY_PREFERENCES.showCardInfo;
    const showToolbar =
        typeof rawShowToolbar === "boolean"
            ? rawShowToolbar
            : DEFAULT_GALLERY_PREFERENCES.showToolbar;

    return {
        galleryGridSize,
        importFolder,
        showCardInfo,
        showToolbar,
    };
}

/**
 * Validates and normalizes a vault-relative import folder path (allowing `""` for vault root).
 * Returns `fallback` when input is not a string or contains invalid/unsafe path segments.
 * @param {unknown} rawFolder Candidate folder string.
 * @param {string | null} [fallback] Fallback value when input is invalid.
 * @returns {any}
 */
export function normalizeImportFolder(
    rawFolder,
    fallback = DEFAULT_GALLERY_PREFERENCES.importFolder
) {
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
 * Reads persisted `app-gallery` preferences from `settings.get` with safe default fallback.
 * @param {ShellPluginContext["settings"] | null | undefined} settingsApi Scoped plugin settings API.
 * @returns {Promise<GalleryPreferences | null>}
 */
export async function readGalleryPreferences(settingsApi) {
    if (typeof settingsApi?.get !== "function") {
        return null;
    }
    try {
        const section = await settingsApi.get(null);
        if (section && typeof section === "object") {
            return normalizeGalleryPreferences(/** @type {Record<string, unknown>} */ (section));
        }
    } catch {
        // Keep defaults when the plugin settings scope has not been written yet.
    }
    return null;
}

/**
 * Resolves a supported lowercase image extension for a browser `File`, or `null` when unsupported.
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
 * Resolves a supported lowercase image or video extension for a browser `File`, or `null`.
 * @param {{ name?: string, type?: string } | null | undefined} file Candidate browser File/Blob.
 * @returns {string | null}
 */
export function resolveSupportedMediaExtension(file) {
    if (!file || typeof file !== "object") {
        return null;
    }
    const nameExtension = extractLowercaseExtension(file.name);
    if (MEDIA_EXTENSIONS.has(nameExtension)) {
        return nameExtension;
    }
    const normalizedMime = typeof file.type === "string" ? file.type.trim().toLowerCase() : "";
    return EXTENSION_BY_MEDIA_MIME[normalizedMime] ?? null;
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
 * Generates a unique 10-character Base62 block ID suitable for `NOM Base 1.0.0` blocks.
 * @returns {string}
 */
function generateBase62BlockId() {
    const cryptoApi = globalThis.crypto;
    /** @type {Array<string>} */
    const chars = new Array(BLOCK_ID_LENGTH);
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint8Array(BLOCK_ID_LENGTH);
        cryptoApi.getRandomValues(bytes);
        for (let index = 0; index < BLOCK_ID_LENGTH; index += 1) {
            chars[index] = BASE62_ALPHABET[bytes[index] % BASE62_ALPHABET.length];
        }
        return chars.join("");
    }
    fallbackBlockIdCounter += 1;
    let seed = Date.now() * 1000 + fallbackBlockIdCounter;
    for (let index = BLOCK_ID_LENGTH - 1; index >= 0; index -= 1) {
        chars[index] = BASE62_ALPHABET[Math.abs(seed) % BASE62_ALPHABET.length];
        seed = Math.floor(seed / BASE62_ALPHABET.length);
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
    const safeExtension = MEDIA_EXTENSIONS.has(extension.toLowerCase())
        ? extension.toLowerCase()
        : MEDIA_EXTENSIONS.has(normalizedFallback)
          ? normalizedFallback
          : ".png";
    let safeStem = stem
        .replace(LEADING_DOTS_OR_SPACE_PATTERN, "")
        .replace(TRAILING_DOTS_OR_SPACE_PATTERN, "")
        .slice(0, 120);
    if (safeStem.length === 0 || WINDOWS_RESERVED_NAME_PATTERN.test(safeStem)) {
        safeStem = VIDEO_EXTENSIONS.has(safeExtension) ? "video" : "image";
    }
    return `${safeStem}${safeExtension}`;
}
