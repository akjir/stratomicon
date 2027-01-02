// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure domain model, math, formatting, path validation, base64 decoding, and viewer preference
 * helpers for Stratomicon's optional Core `app-media` plugin.
 */

export const APP_MEDIA_AUDIO_BLOCK_DIRECTIVE = "app-media::audio";
export const APP_MEDIA_IMAGE_BLOCK_DIRECTIVE = "app-media::image";
export const APP_MEDIA_PLUGIN_ID = "app-media";
export const APP_MEDIA_SETTINGS_SECTION_ID = "media-settings";
export const APP_MEDIA_VIDEO_BLOCK_DIRECTIVE = "app-media::video";
export const APP_MEDIA_VIEWER_WINDOW_TYPE_ID = "app-media:viewer";

export const DEFAULT_ZOOM_PERCENT = 100;
export const MAX_MEDIA_BLOB_FALLBACK_BYTES = 32 * 1024 * 1024;
export const MAX_RESUMED_VIDEO_POSITIONS = 128;
export const MAX_VIDEO_BLOB_FALLBACK_BYTES = MAX_MEDIA_BLOB_FALLBACK_BYTES;
export const MAX_VIDEO_TIMESTAMP_SECONDS = 86_400;
export const MAX_ZOOM_PERCENT = 1600;
export const MIN_ZOOM_PERCENT = 10;
export const VIDEO_FRAME_STEP_SECONDS = 1 / 30;
export const VIDEO_RESUME_EDGE_GUARD_SECONDS = 3;

/** @type {ReadonlyArray<"theme" | "checkerboard" | "dark" | "light">} */
export const BACKDROP_MODES = Object.freeze(["theme", "checkerboard", "dark", "light"]);
/** @type {ReadonlyArray<"theme" | "dark" | "light">} */
export const VIDEO_BACKDROP_MODES = Object.freeze(["theme", "dark", "light"]);
export const BLOCK_ALIGN_VALUES = Object.freeze(["left", "center", "right"]);
export const BLOCK_BACKDROP_VALUES = Object.freeze(["auto", "checkerboard", "dark", "light"]);
export const VIDEO_BLOCK_BACKDROP_VALUES = Object.freeze(["auto", "dark", "light"]);
export const BLOCK_WIDTH_VALUES = Object.freeze(["auto", "small", "medium", "full"]);
export const FIT_MODES = Object.freeze(["fit", "width", "actual"]);
export const VIDEO_FIT_MODES = Object.freeze(["contain", "cover"]);
export const VIDEO_PLAYBACK_RATES = Object.freeze([
    0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3,
]);
export const MEDIA_PLAYBACK_RATES = VIDEO_PLAYBACK_RATES;

export const AUDIO_EXTENSIONS = new Set([
    ".aac",
    ".flac",
    ".m4a",
    ".mp3",
    ".ogg",
    ".opus",
    ".wav",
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

export const SUBTITLE_EXTENSIONS = new Set([".vtt", ".srt"]);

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

export const MEDIA_EXTENSIONS = new Set([
    ...IMAGE_EXTENSIONS,
    ...VIDEO_EXTENSIONS,
    ...AUDIO_EXTENSIONS,
]);

export const AUDIO_MIME_BY_EXTENSION = Object.freeze({
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
    ".wav": "audio/wav",
});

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
    ...AUDIO_MIME_BY_EXTENSION,
});

export const DEFAULT_MEDIA_PREFERENCES = Object.freeze({
    audioAutoAdvance: false,
    audioAutoplay: false,
    audioLoop: false,
    audioMuted: false,
    audioResumePosition: true,
    audioShowEmbeddedArtwork: false,
    audioShowMetadata: true,
    defaultBackdrop: "theme",
    defaultFitMode: "fit",
    imageShowMetadata: true,
    pixelatedRendering: false,
    videoAutoAdvance: false,
    videoAutoplay: false,
    videoExitFullscreenOnEnd: true,
    videoLoop: false,
    videoMuted: false,
    videoPauseOnBackground: false,
    videoResumePosition: true,
    videoShowMetadata: true,
});

export const VAULT_SHARED_MEDIA_PREFERENCE_KEYS = Object.freeze(
    new Set(["audio_show_metadata", "image_show_metadata", "video_show_metadata"])
);

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BLOCK_ID_LENGTH = 10;
const BTOA_CHUNK_BYTES = 12_288;
const FORBIDDEN_FILENAME_CHARS_TEST_PATTERN =
    /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const FORBIDDEN_NOM_SCALAR_STRIP_PATTERN =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const FORBIDDEN_NOM_SCALAR_TEST_PATTERN =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const SUBTITLE_LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const ZOOM_STEPS = Object.freeze([
    10, 15, 25, 33, 50, 67, 75, 100, 125, 150, 200, 300, 400, 600, 800, 1200, 1600,
]);

let fallbackBlockIdCounter = 0;

/**
 * @typedef {{
 *   audioAutoAdvance: boolean,
 *   audioAutoplay: boolean,
 *   audioLoop: boolean,
 *   audioMuted: boolean,
 *   audioResumePosition: boolean,
 *   audioShowEmbeddedArtwork: boolean,
 *   audioShowMetadata: boolean,
 *   defaultBackdrop: "theme" | "checkerboard" | "dark" | "light",
 *   defaultFitMode: "fit" | "width" | "actual",
 *   imageShowMetadata: boolean,
 *   pixelatedRendering: boolean,
 *   videoAutoAdvance: boolean,
 *   videoAutoplay: boolean,
 *   videoExitFullscreenOnEnd: boolean,
 *   videoLoop: boolean,
 *   videoMuted: boolean,
 *   videoPauseOnBackground: boolean,
 *   videoResumePosition: boolean,
 *   videoShowMetadata: boolean,
 * }} MediaPreferences
 */

/**
 * @typedef {{
 *   format?: "srt" | "vtt",
 *   isDefault?: boolean,
 *   label: string,
 *   modifiedAtMs?: number | null,
 *   relativePath: string,
 *   sizeBytes?: number,
 *   srclang: string,
 * }} CompanionSubtitleTrack
 */

/**
 * Discovers companion WebVTT (`<stem>.vtt` and `<stem>.<lang>.vtt`) and at most one exact-stem
 * SubRip (`<stem>.srt`) subtitle file residing in the same vault folder as `videoRelativePath`.
 * @param {Array<VaultFileEntry> | null | undefined} vaultFiles Complete vault file listing.
 * @param {string | null | undefined} videoRelativePath Active vault-relative video path.
 * @returns {Array<CompanionSubtitleTrack>}
 */
export function buildCompanionSubtitleTracks(vaultFiles, videoRelativePath) {
    if (!Array.isArray(vaultFiles) || typeof videoRelativePath !== "string") {
        return [];
    }
    const cleanVideoPath = videoRelativePath.trim();
    if (!isVideoRelativePath(cleanVideoPath)) {
        return [];
    }
    const parentFolder = extractParentFolder(cleanVideoPath);
    const { stem: videoStem } = splitStemExtension(extractFileName(cleanVideoPath));
    const lowerStem = videoStem.toLowerCase();
    if (lowerStem.length === 0) {
        return [];
    }

    /** @type {Array<CompanionSubtitleTrack>} */
    const vttTracks = [];
    /** @type {{ rank: number, track: CompanionSubtitleTrack } | null} */
    let bestSrtMatch = null;
    for (const entry of vaultFiles) {
        if (
            !entry ||
            entry.isNom ||
            entry.isHidden ||
            entry.isSidecar ||
            !isSafeVaultSubtitlePath(entry.relativePath) ||
            extractParentFolder(entry.relativePath) !== parentFolder
        ) {
            continue;
        }
        const fileName = extractFileName(entry.relativePath);
        const { extension: rawExtension, stem: subtitleStem } = splitStemExtension(fileName);
        const lowerExtension = rawExtension.toLowerCase();
        const lowerSubtitleStem = subtitleStem.toLowerCase();
        const modifiedAtMs =
            typeof entry.modifiedAtMs === "number" && Number.isFinite(entry.modifiedAtMs)
                ? entry.modifiedAtMs
                : null;
        const sizeBytes =
            typeof entry.sizeBytes === "number" && Number.isFinite(entry.sizeBytes)
                ? entry.sizeBytes
                : undefined;

        if (lowerExtension === ".srt") {
            if (lowerSubtitleStem !== lowerStem) {
                continue;
            }
            const rank =
                subtitleStem === videoStem && rawExtension === ".srt"
                    ? 0
                    : subtitleStem === videoStem
                      ? 1
                      : 2;
            const candidate = {
                format: /** @type {"srt"} */ ("srt"),
                isDefault: true,
                label: "Default",
                modifiedAtMs,
                relativePath: entry.relativePath,
                sizeBytes,
                srclang: "",
            };
            if (
                bestSrtMatch === null ||
                rank < bestSrtMatch.rank ||
                (rank === bestSrtMatch.rank &&
                    candidate.relativePath < bestSrtMatch.track.relativePath)
            ) {
                bestSrtMatch = { rank, track: candidate };
            }
            continue;
        }

        if (lowerSubtitleStem === lowerStem) {
            vttTracks.push({
                format: "vtt",
                isDefault: true,
                label: "Default",
                modifiedAtMs,
                relativePath: entry.relativePath,
                sizeBytes,
                srclang: "",
            });
            continue;
        }
        const prefix = `${lowerStem}.`;
        if (!lowerSubtitleStem.startsWith(prefix)) {
            continue;
        }
        const suffix = subtitleStem.slice(prefix.length).trim();
        if (suffix.length === 0 || suffix.includes(".")) {
            continue;
        }
        const srclang = SUBTITLE_LANGUAGE_PATTERN.test(suffix) ? suffix.toLowerCase() : "";
        vttTracks.push({
            format: "vtt",
            isDefault: false,
            label: srclang.length > 0 ? srclang.toUpperCase() : suffix,
            modifiedAtMs,
            relativePath: entry.relativePath,
            sizeBytes,
            srclang,
        });
    }

    const hasDefaultVtt = vttTracks.some((item) => item.isDefault);
    /** @type {Array<CompanionSubtitleTrack>} */
    const tracks = vttTracks.map((item) =>
        hasDefaultVtt && bestSrtMatch !== null && item.isDefault
            ? { ...item, label: "Default (VTT)" }
            : item
    );
    if (bestSrtMatch !== null) {
        tracks.push(
            hasDefaultVtt
                ? { ...bestSrtMatch.track, isDefault: false, label: "Default (SRT)" }
                : bestSrtMatch.track
        );
    }

    tracks.sort((left, right) => {
        if (Boolean(left.isDefault) !== Boolean(right.isDefault)) {
            return left.isDefault ? -1 : 1;
        }
        if (left.format !== right.format && left.srclang === "" && right.srclang === "") {
            return left.format === "vtt" ? -1 : 1;
        }
        return left.label.localeCompare(right.label, undefined, { sensitivity: "base" });
    });
    if (tracks.length > 0 && !tracks.some((item) => item.isDefault)) {
        tracks[0] = { ...tracks[0], isDefault: true };
    }
    return tracks;
}

/**
 * Builds a minimal canonical `NOM Base 1.0.0` `app-media::image`, `app-media::video`, or `app-media::audio` block snippet.
 * @param {string} relativePath Vault-relative media path.
 * @param {string} [labelText] Optional alt/caption text.
 * @param {string} [blockId] Optional explicit Base62 block ID override.
 * @returns {string}
 */
export function buildMediaBlockSnippet(relativePath, labelText = "", blockId = "") {
    const mediaKind = getMediaKind(relativePath);
    const directive =
        mediaKind === "audio"
            ? APP_MEDIA_AUDIO_BLOCK_DIRECTIVE
            : mediaKind === "video"
              ? APP_MEDIA_VIDEO_BLOCK_DIRECTIVE
              : APP_MEDIA_IMAGE_BLOCK_DIRECTIVE;
    const escapedSource = escapeNomQuotedString(relativePath);
    const resolvedBlockId =
        typeof blockId === "string" && /^[0-9A-Za-z]{1,64}$/.test(blockId)
            ? blockId
            : generateBase62BlockId();
    const lines = [
        `${directive} ${resolvedBlockId} ${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")} {`,
        `    src "${escapedSource}"`,
    ];
    const trimmedLabel = typeof labelText === "string" ? labelText.trim() : "";
    if (trimmedLabel.length > 0) {
        const fieldName = mediaKind === "image" ? "alt" : "caption";
        lines.push(`    ${fieldName} "${escapeNomQuotedString(trimmedLabel)}"`);
    }
    lines.push("}");
    return lines.join("\n");
}

/**
 * Builds a collision-free vault-relative `.png` path for a captured video frame snapshot.
 * @param {Iterable<string>} existingPaths Currently known vault-relative file paths.
 * @param {string} videoRelativePath Source vault-relative video path.
 * @param {number} currentTimeSeconds Video timestamp in seconds.
 * @returns {string}
 */
export function buildSnapshotTargetPath(existingPaths, videoRelativePath, currentTimeSeconds) {
    const knownLower = new Set();
    for (const entry of existingPaths ?? []) {
        if (typeof entry === "string") {
            knownLower.add(entry.toLowerCase());
        }
    }
    const parentFolder = extractParentFolder(videoRelativePath);
    const { stem } = splitStemExtension(extractFileName(videoRelativePath));
    const safeStem = isValidPathSegment(stem) ? stem : "video";
    const safeSeconds =
        typeof currentTimeSeconds === "number" &&
        Number.isFinite(currentTimeSeconds) &&
        currentTimeSeconds >= 0
            ? Math.floor(currentTimeSeconds)
            : 0;
    const minutes = String(Math.floor(safeSeconds / 60)).padStart(2, "0");
    const seconds = String(safeSeconds % 60).padStart(2, "0");
    const baseName = `${safeStem}-frame-${minutes}m${seconds}s`;
    const joinPath = (name) => (parentFolder.length > 0 ? `${parentFolder}/${name}` : name);
    const initial = joinPath(`${baseName}.png`);
    if (!knownLower.has(initial.toLowerCase())) {
        return initial;
    }
    for (let suffix = 2; suffix < 1000; suffix += 1) {
        const candidate = joinPath(`${baseName}-${suffix}.png`);
        if (!knownLower.has(candidate.toLowerCase())) {
            return candidate;
        }
    }
    return joinPath(`${baseName}-${Date.now()}.png`);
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
 * Filters vault file listings to supported non-hidden audio files sorted by path.
 * @param {Array<VaultFileEntry> | null | undefined} vaultFiles Complete vault file listing.
 * @returns {Array<VaultFileEntry>}
 */
export function collectVaultAudioFiles(vaultFiles) {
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
                isAudioRelativePath(entry.relativePath)
        )
        .sort((left, right) =>
            left.relativePath.localeCompare(right.relativePath, undefined, { sensitivity: "base" })
        );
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
 * Encodes raw bytes into canonical RFC 4648 Standard Base64 using stack-safe chunked `btoa`.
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
 * Extracts a safe, privacy-redacted diagnostic code from an error object, preferring string
 * `.code` values over `.name` so legacy numeric `DOMException.code` values never shadow `.name`.
 * @param {unknown} error Caught error value.
 * @returns {string}
 */
export function extractMediaErrorCode(error) {
    const candidate = /** @type {{ code?: unknown, name?: unknown } | null | undefined} */ (error);
    if (typeof candidate?.code === "string" && candidate.code.trim().length > 0) {
        return candidate.code.trim().slice(0, 64);
    }
    if (typeof candidate?.name === "string" && candidate.name.trim().length > 0) {
        return candidate.name.trim().slice(0, 64);
    }
    return "save_failed";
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
 * Formats an estimated average video bitrate (`bps`) from file byte size and duration.
 * @param {number | null | undefined} sizeBytes File byte size.
 * @param {number | null | undefined} durationSeconds Total duration in seconds.
 * @returns {string}
 */
export function formatBitrate(sizeBytes, durationSeconds) {
    if (
        typeof sizeBytes !== "number" ||
        typeof durationSeconds !== "number" ||
        !Number.isFinite(sizeBytes) ||
        !Number.isFinite(durationSeconds) ||
        sizeBytes <= 0 ||
        durationSeconds <= 0
    ) {
        return "";
    }
    const bitsPerSecond = (sizeBytes * 8) / durationSeconds;
    if (!Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) {
        return "";
    }
    if (bitsPerSecond >= 1_000_000) {
        return `${(bitsPerSecond / 1_000_000).toFixed(1)} Mbps`;
    }
    return `${Math.round(bitsPerSecond / 1_000)} kbps`;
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
 * Formats a playback position in seconds into `M:SS` or `H:MM:SS` (returning `"0:00"` for zero/invalid).
 * @param {number | null | undefined} seconds Playback timestamp in seconds.
 * @returns {string}
 */
export function formatTimecode(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
        return "0:00";
    }
    const totalSeconds = Math.floor(seconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const secs = totalSeconds % 60;
    const paddedSeconds = String(secs).padStart(2, "0");
    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSeconds}`;
    }
    return `${minutes}:${paddedSeconds}`;
}

/**
 * Formats a positive finite epoch millisecond timestamp into UTC display text, or `""` if unavailable.
 * @param {unknown} timestampMs Candidate epoch timestamp in milliseconds.
 * @returns {string}
 */
export function formatUtcTimestampMs(timestampMs) {
    if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
        return "";
    }
    const date = new Date(timestampMs);
    if (Number.isNaN(date.getTime())) {
        return "";
    }
    return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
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
 * Returns a concise uppercase format badge (`PNG`, `JPG`, `WEBP`, `MP4`, `WEBM`, etc.).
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
 * Classifies a media file path or MIME type as `"audio"`, `"video"`, or `"image"`.
 * @param {string | null | undefined} relativePath Candidate path or filename.
 * @param {string | null | undefined} [mimeType] Optional MIME type hint.
 * @returns {"audio" | "video" | "image"}
 */
export function getMediaKind(relativePath, mimeType = "") {
    if (isAudioRelativePath(relativePath)) {
        return "audio";
    }
    if (isVideoRelativePath(relativePath)) {
        return "video";
    }
    const lowerMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
    if (lowerMime.startsWith("audio/")) {
        return "audio";
    }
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
 * Returns true when `relativePath` ends with one of the supported audio extensions.
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {boolean}
 */
export function isAudioRelativePath(relativePath) {
    return AUDIO_EXTENSIONS.has(extractLowercaseExtension(relativePath));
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
 * Returns true when `relativePath` is a safe, traversal-free vault-relative audio path.
 * @param {unknown} relativePath Candidate vault-relative audio path.
 * @returns {boolean}
 */
export function isSafeVaultAudioPath(relativePath) {
    return isSafeVaultRelativeFilePath(relativePath) && isAudioRelativePath(/** @type {string} */ (relativePath).trim());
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
 * Returns true when `relativePath` is a safe, traversal-free vault-relative `.vtt` or `.srt` subtitle path.
 * @param {unknown} relativePath Candidate vault-relative subtitle path.
 * @returns {boolean}
 */
export function isSafeVaultSubtitlePath(relativePath) {
    return (
        isSafeVaultRelativeFilePath(relativePath) &&
        isSubtitleRelativePath(/** @type {string} */ (relativePath).trim())
    );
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
 * Returns true when `relativePath` ends with a supported subtitle extension (`.vtt` or `.srt`).
 * @param {string | null | undefined} relativePath Candidate relative path.
 * @returns {boolean}
 */
export function isSubtitleRelativePath(relativePath) {
    return SUBTITLE_EXTENSIONS.has(extractLowercaseExtension(relativePath));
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
 * Returns true when `key` is a `vault_shared` `app-media` preference key stored in
 * `<vault>/.stratomicon/settings/plugins/app-media.nom`.
 * @param {string} key Canonical snake_case setting key.
 * @returns {boolean}
 */
export function isVaultSharedMediaPreferenceKey(key) {
    return VAULT_SHARED_MEDIA_PREFERENCE_KEYS.has(key);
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
 * Returns the saved metadata bar visibility preference for `mediaKind`.
 * @param {Partial<MediaPreferences> | null | undefined} preferences Normalized or partial preferences.
 * @param {"audio" | "image" | "video"} mediaKind Active media viewport kind.
 * @returns {boolean}
 */
export function metadataPreferenceForMediaKind(preferences, mediaKind) {
    const normalized = normalizeMediaPreferences(preferences);
    if (mediaKind === "audio") {
        return normalized.audioShowMetadata;
    }
    if (mediaKind === "video") {
        return normalized.videoShowMetadata;
    }
    return normalized.imageShowMetadata;
}

/**
 * Returns the canonical `vault_shared` snake_case setting key for `mediaKind`'s metadata bar.
 * @param {"audio" | "image" | "video"} mediaKind Active media viewport kind.
 * @returns {"audio_show_metadata" | "image_show_metadata" | "video_show_metadata"}
 */
export function metadataSettingKeyForMediaKind(mediaKind) {
    if (mediaKind === "audio") {
        return "audio_show_metadata";
    }
    if (mediaKind === "video") {
        return "video_show_metadata";
    }
    return "image_show_metadata";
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
 * Normalizes a persisted snake_case or in-memory camelCase `app-media` preference object.
 * Ignores unrecognized keys in persisted config sections.
 * @param {Record<string, unknown> | Partial<MediaPreferences> | null | undefined} rawSection Raw or camelCase preferences.
 * @returns {MediaPreferences}
 */
export function normalizeMediaPreferences(rawSection) {
    const source = /** @type {Record<string, unknown>} */ (
        rawSection && typeof rawSection === "object" ? rawSection : {}
    );
    const readOwn = (snakeKey, camelKey) =>
        Object.hasOwn(source, snakeKey)
            ? source[snakeKey]
            : Object.hasOwn(source, camelKey)
              ? source[camelKey]
              : undefined;
    const rawAudioAutoAdvance = readOwn("audio_auto_advance", "audioAutoAdvance");
    const rawAudioAutoplay = readOwn("audio_autoplay", "audioAutoplay");
    const rawAudioLoop = readOwn("audio_loop", "audioLoop");
    const rawAudioMuted = readOwn("audio_muted", "audioMuted");
    const rawAudioResumePosition = readOwn("audio_resume_position", "audioResumePosition");
    const rawAudioShowEmbeddedArtwork = readOwn(
        "audio_show_embedded_artwork",
        "audioShowEmbeddedArtwork"
    );
    const rawAudioShowMetadata = readOwn("audio_show_metadata", "audioShowMetadata");
    const rawBackdrop = readOwn("default_backdrop", "defaultBackdrop");
    const rawFitMode = readOwn("default_fit_mode", "defaultFitMode");
    const rawImageShowMetadata = readOwn("image_show_metadata", "imageShowMetadata");
    const rawPixelated = readOwn("pixelated_rendering", "pixelatedRendering");
    const rawVideoAutoAdvance = readOwn("video_auto_advance", "videoAutoAdvance");
    const rawVideoAutoplay = readOwn("video_autoplay", "videoAutoplay");
    const rawVideoExitFullscreenOnEnd = readOwn(
        "video_exit_fullscreen_on_end",
        "videoExitFullscreenOnEnd"
    );
    const rawVideoLoop = readOwn("video_loop", "videoLoop");
    const rawVideoMuted = readOwn("video_muted", "videoMuted");
    const rawVideoPauseOnBackground = readOwn(
        "video_pause_on_background",
        "videoPauseOnBackground"
    );
    const rawVideoResumePosition = readOwn("video_resume_position", "videoResumePosition");
    const rawVideoShowMetadata = readOwn("video_show_metadata", "videoShowMetadata");

    const audioAutoAdvance =
        typeof rawAudioAutoAdvance === "boolean"
            ? rawAudioAutoAdvance
            : DEFAULT_MEDIA_PREFERENCES.audioAutoAdvance;
    const audioAutoplay =
        typeof rawAudioAutoplay === "boolean"
            ? rawAudioAutoplay
            : DEFAULT_MEDIA_PREFERENCES.audioAutoplay;
    const audioLoop =
        typeof rawAudioLoop === "boolean" ? rawAudioLoop : DEFAULT_MEDIA_PREFERENCES.audioLoop;
    const audioMuted =
        typeof rawAudioMuted === "boolean" ? rawAudioMuted : DEFAULT_MEDIA_PREFERENCES.audioMuted;
    const audioResumePosition =
        typeof rawAudioResumePosition === "boolean"
            ? rawAudioResumePosition
            : DEFAULT_MEDIA_PREFERENCES.audioResumePosition;
    const audioShowEmbeddedArtwork =
        typeof rawAudioShowEmbeddedArtwork === "boolean"
            ? rawAudioShowEmbeddedArtwork
            : DEFAULT_MEDIA_PREFERENCES.audioShowEmbeddedArtwork;
    const audioShowMetadata =
        typeof rawAudioShowMetadata === "boolean"
            ? rawAudioShowMetadata
            : DEFAULT_MEDIA_PREFERENCES.audioShowMetadata;
    const defaultBackdrop = BACKDROP_MODES.includes(/** @type {any} */ (rawBackdrop))
        ? /** @type {MediaPreferences["defaultBackdrop"]} */ (rawBackdrop)
        : DEFAULT_MEDIA_PREFERENCES.defaultBackdrop;
    const defaultFitMode = FIT_MODES.includes(/** @type {any} */ (rawFitMode))
        ? /** @type {MediaPreferences["defaultFitMode"]} */ (rawFitMode)
        : DEFAULT_MEDIA_PREFERENCES.defaultFitMode;
    const imageShowMetadata =
        typeof rawImageShowMetadata === "boolean"
            ? rawImageShowMetadata
            : DEFAULT_MEDIA_PREFERENCES.imageShowMetadata;
    const pixelatedRendering =
        typeof rawPixelated === "boolean"
            ? rawPixelated
            : DEFAULT_MEDIA_PREFERENCES.pixelatedRendering;
    const videoAutoAdvance =
        typeof rawVideoAutoAdvance === "boolean"
            ? rawVideoAutoAdvance
            : DEFAULT_MEDIA_PREFERENCES.videoAutoAdvance;
    const videoAutoplay =
        typeof rawVideoAutoplay === "boolean"
            ? rawVideoAutoplay
            : DEFAULT_MEDIA_PREFERENCES.videoAutoplay;
    const videoExitFullscreenOnEnd =
        typeof rawVideoExitFullscreenOnEnd === "boolean"
            ? rawVideoExitFullscreenOnEnd
            : DEFAULT_MEDIA_PREFERENCES.videoExitFullscreenOnEnd;
    const videoLoop =
        typeof rawVideoLoop === "boolean" ? rawVideoLoop : DEFAULT_MEDIA_PREFERENCES.videoLoop;
    const videoMuted =
        typeof rawVideoMuted === "boolean" ? rawVideoMuted : DEFAULT_MEDIA_PREFERENCES.videoMuted;
    const videoPauseOnBackground =
        typeof rawVideoPauseOnBackground === "boolean"
            ? rawVideoPauseOnBackground
            : DEFAULT_MEDIA_PREFERENCES.videoPauseOnBackground;
    const videoResumePosition =
        typeof rawVideoResumePosition === "boolean"
            ? rawVideoResumePosition
            : DEFAULT_MEDIA_PREFERENCES.videoResumePosition;
    const videoShowMetadata =
        typeof rawVideoShowMetadata === "boolean"
            ? rawVideoShowMetadata
            : DEFAULT_MEDIA_PREFERENCES.videoShowMetadata;

    return {
        audioAutoAdvance,
        audioAutoplay,
        audioLoop,
        audioMuted,
        audioResumePosition,
        audioShowEmbeddedArtwork,
        audioShowMetadata,
        defaultBackdrop,
        defaultFitMode,
        imageShowMetadata,
        pixelatedRendering,
        videoAutoAdvance,
        videoAutoplay,
        videoExitFullscreenOnEnd,
        videoLoop,
        videoMuted,
        videoPauseOnBackground,
        videoResumePosition,
        videoShowMetadata,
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
 * Parses and bounds a video block timestamp in seconds (`0..=86400`), returning `null` when empty or invalid.
 * @param {unknown} rawValue Candidate numeric or string value.
 * @returns {number | null}
 */
export function normalizeVideoTimestampSeconds(rawValue) {
    if (rawValue === null || rawValue === undefined) {
        return null;
    }
    const text = String(rawValue).trim();
    if (text.length === 0) {
        return null;
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_VIDEO_TIMESTAMP_SECONDS) {
        return null;
    }
    return Math.round(parsed * 1000) / 1000;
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
 * Reads persisted `app-media` viewer preferences from `settings.get` with safe default fallback.
 * @param {ShellPluginContext["settings"] | null | undefined} settingsApi Scoped plugin settings API.
 * @returns {Promise<MediaPreferences | null>}
 */
export async function readPluginPreferences(settingsApi) {
    if (typeof settingsApi?.get !== "function") {
        return null;
    }
    try {
        const section = await settingsApi.get(null);
        if (section && typeof section === "object") {
            return normalizeMediaPreferences(/** @type {Record<string, unknown>} */ (section));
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
 * Returns true when `currentTime` sits outside the 3-second start/end guard window and should be
 * persisted for video playback resume.
 * @param {number} currentTime Current playback timestamp in seconds.
 * @param {number} durationSeconds Total video duration in seconds.
 * @returns {boolean}
 */
export function shouldStoreResumePosition(currentTime, durationSeconds) {
    if (
        typeof currentTime !== "number" ||
        typeof durationSeconds !== "number" ||
        !Number.isFinite(currentTime) ||
        !Number.isFinite(durationSeconds)
    ) {
        return false;
    }
    if (durationSeconds <= VIDEO_RESUME_EDGE_GUARD_SECONDS * 2) {
        return false;
    }
    return (
        currentTime >= VIDEO_RESUME_EDGE_GUARD_SECONDS &&
        currentTime <= durationSeconds - VIDEO_RESUME_EDGE_GUARD_SECONDS
    );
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
 * Steps playback speed cleanly along `VIDEO_PLAYBACK_RATES`.
 * @param {number} currentRate Active playback rate.
 * @param {1 | -1} direction `+1` for faster, `-1` for slower.
 * @returns {number}
 */
export function stepPlaybackRate(currentRate, direction) {
    const normalized =
        typeof currentRate === "number" && Number.isFinite(currentRate) ? currentRate : 1;
    if (direction > 0) {
        for (const rate of VIDEO_PLAYBACK_RATES) {
            if (rate > normalized + 0.001) {
                return rate;
            }
        }
        return VIDEO_PLAYBACK_RATES[VIDEO_PLAYBACK_RATES.length - 1];
    }
    for (let index = VIDEO_PLAYBACK_RATES.length - 1; index >= 0; index -= 1) {
        if (VIDEO_PLAYBACK_RATES[index] < normalized - 0.001) {
            return VIDEO_PLAYBACK_RATES[index];
        }
    }
    return VIDEO_PLAYBACK_RATES[0];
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
 * Escapes backslashes, quotes, and newlines while stripping forbidden `NOM-LEX-001` scalars.
 * @param {string} rawText Plain string value.
 * @returns {string}
 */
function escapeNomQuotedString(rawText) {
    return String(rawText ?? "")
        .replace(FORBIDDEN_NOM_SCALAR_STRIP_PATTERN, "")
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
}

/**
 * Generates a unique 10-character Base62 block ID suitable for `NOM Base 1.0.0` blocks.
 * @returns {string}
 */
function generateBase62BlockId() {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint8Array(BLOCK_ID_LENGTH);
        cryptoApi.getRandomValues(bytes);
        let id = "";
        for (let index = 0; index < BLOCK_ID_LENGTH; index += 1) {
            id += BASE62_ALPHABET[bytes[index] % BASE62_ALPHABET.length];
        }
        return id;
    }
    fallbackBlockIdCounter += 1;
    const seed = `${Date.now().toString(36)}${fallbackBlockIdCounter.toString(36)}`.replace(
        /[^0-9A-Za-z]/g,
        ""
    );
    return seed.padStart(BLOCK_ID_LENGTH, "0").slice(-BLOCK_ID_LENGTH);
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
