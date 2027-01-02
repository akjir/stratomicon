// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, immutable typed clipboard item and data-adapter classes (`STRAT-PLUGIN-025`) bridging
 * Stratomicon's rich internal clipboard payloads with bounded OS clipboard representations.
 */

import {
    MAX_TRANSFER_HINTS_BYTES,
    MAX_TRANSFER_JSON_BYTES,
    MAX_TRANSFER_LABEL_CHARS,
    MAX_TRANSFER_PREVIEW_COUNT,
    MAX_TRANSFER_SAME_PLUGIN_META_BYTES,
    cloneBoundedTransferData,
    isValidTransferType,
    normalizeClipboardEffect,
    normalizeTransferTypes,
} from "./data_transfer.js";
import { validateClipboardFilePaths, validateClipboardText } from "./clipboard.js";

const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;
const UNSAFE_CONTROL_OR_BIDI_PATTERN =
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const MAX_CLIPBOARD_CUT_KEY_BYTES = 256;
const MAX_CLIPBOARD_CUT_KEYS = 256;
const MAX_CLIPBOARD_PATH_CHARS = 4096;
const MAX_DIRECTIVE_CHARS = 128;
const MAX_ENTITY_ID_CHARS = 64;
const MAX_MIME_CHARS = 128;
const AUDIO_EXTENSION_SET = new Set([".aac", ".flac", ".m4a", ".mp3", ".ogg", ".opus", ".wav"]);
const IMAGE_EXTENSION_SET = new Set([
    ".avif",
    ".bmp",
    ".gif",
    ".ico",
    ".jpeg",
    ".jpg",
    ".png",
    ".svg",
    ".webp",
]);
const VIDEO_EXTENSION_SET = new Set([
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

/**
 * Base class for all typed representations attached to a `ClipboardItem`.
 * Subclasses own validation, metadata hint derivation, preview formatting, and OS plain-text projection.
 */
export class ClipboardData {
    /**
     * @param {string} type Canonical transfer MIME type (`stratomicon/*`, `text/plain`, or `plugin:<id>/<name>`).
     * @param {unknown} payload Deeply frozen, prototype-safe JSON payload.
     */
    constructor(type, payload) {
        this.type = type;
        this.payload = payload;
    }

    /**
     * Returns derived non-sensitive routing hints merged into `ClipboardItem.hints`.
     * @returns {Record<string, unknown>}
     */
    toHints() {
        return {};
    }

    /**
     * Returns the item count represented by this typed payload.
     * @returns {number}
     */
    getItemCount() {
        return 1;
    }

    /**
     * Returns an optional list of validated absolute local filesystem paths synchronized to the
     * native OS file clipboard, or `null` when this representation has no OS file-list projection.
     * @returns {ReadonlyArray<string> | null}
     */
    toOsFiles() {
        return null;
    }

    /**
     * Returns an optional plain-text fallback string synchronized to the native OS clipboard,
     * or `null` when this representation has no meaningful OS text projection.
     * @returns {string | null}
     */
    toOsText() {
        return null;
    }

    /**
     * Returns a compact sanitized preview descriptor (`{ count, icon, label }`).
     * @returns {{ count: number | null, icon: string | null, label: string }}
     */
    toPreview() {
        return { count: this.getItemCount(), icon: null, label: "Item" };
    }
}

/**
 * Plain UTF-8 text clipboard representation (`text/plain`).
 */
export class TextClipboardData extends ClipboardData {
    /**
     * @param {string} text Validated UTF-8 plain text.
     */
    constructor(text) {
        super("text/plain", text);
        this.text = text;
        Object.freeze(this);
    }

    /**
     * Parses a raw string or `{ text }` object into a validated `TextClipboardData`.
     * @param {unknown} rawValue Untrusted payload.
     * @returns {TextClipboardData | null}
     */
    static fromRaw(rawValue) {
        const text =
            typeof rawValue === "string"
                ? rawValue
                : rawValue !== null &&
                    typeof rawValue === "object" &&
                    !Array.isArray(rawValue) &&
                    typeof /** @type {{ text?: unknown }} */ (rawValue).text === "string"
                  ? /** @type {{ text: string }} */ (rawValue).text
                  : null;
        if (text === null || text.length === 0 || !validateClipboardText(text).ok) {
            return null;
        }
        return new TextClipboardData(text);
    }

    /** @override */
    toHints() {
        return {
            hasMultilineText: this.text.includes("\n"),
            textLength: this.text.length,
        };
    }

    /** @override */
    toOsText() {
        return this.text;
    }

    /** @override */
    toPreview() {
        const singleLine = sanitizeSingleLine(this.text.replace(/\s+/g, " "), 48);
        const label =
            singleLine.length > 47
                ? `${singleLine.slice(0, 47)}...`
                : singleLine.length > 0
                  ? singleLine
                  : "Text";
        return { count: 1, icon: "file-text", label };
    }
}

/**
 * Vault file and folder clipboard representation (`stratomicon/vault-files`).
 */
export class VaultFilesClipboardData extends ClipboardData {
    /**
     * @param {ReadonlyArray<Readonly<{ entityDirective?: string | null, entityId?: string | null, isDir: boolean, mimeType?: string | null, name: string, relativePath: string }>>} entries Normalized vault file/folder entries.
     */
    constructor(entries) {
        super("stratomicon/vault-files", Object.freeze({ entries }));
        this.entries = entries;
        this.hasFolders = entries.some((entry) => entry.isDir);
        this.hasFiles = entries.some((entry) => !entry.isDir);
        this.allAudio =
            entries.length > 0 &&
            entries.every((entry) => !entry.isDir && isAudioPathOrMime(entry.relativePath, entry.mimeType));
        this.allNom =
            entries.length > 0 &&
            entries.every((entry) => !entry.isDir && entry.relativePath.toLowerCase().endsWith(".nom"));
        this.allImages =
            entries.length > 0 &&
            entries.every((entry) => !entry.isDir && isImagePathOrMime(entry.relativePath, entry.mimeType));
        this.allVideos =
            entries.length > 0 &&
            entries.every((entry) => !entry.isDir && isVideoPathOrMime(entry.relativePath, entry.mimeType));
        Object.freeze(this);
    }

    /**
     * Parses raw vault file entries (`Array` or `{ entries: Array }`) into a frozen `VaultFilesClipboardData`.
     * @param {unknown} rawValue Untrusted payload.
     * @returns {VaultFilesClipboardData | null}
     */
    static fromRaw(rawValue) {
        const rawEntries = Array.isArray(rawValue)
            ? rawValue
            : rawValue !== null &&
                typeof rawValue === "object" &&
                Array.isArray(/** @type {{ entries?: unknown }} */ (rawValue).entries)
              ? /** @type {{ entries: Array<unknown> }} */ (rawValue).entries
              : null;
        if (rawEntries === null || rawEntries.length === 0) {
            return null;
        }
        const entries = [];
        for (const item of rawEntries) {
            if (entries.length >= 256) {
                break;
            }
            if (item === null || typeof item !== "object" || Array.isArray(item)) {
                continue;
            }
            const record = /** @type {Record<string, unknown>} */ (item);
            const relativePath =
                typeof record.relativePath === "string"
                    ? record.relativePath.trim()
                    : typeof record.path === "string"
                      ? record.path.trim()
                      : "";
            if (!isSafeVaultRelativePath(relativePath)) {
                continue;
            }
            const name =
                typeof record.name === "string" && sanitizeSingleLine(record.name, 160).length > 0
                    ? sanitizeSingleLine(record.name, 160)
                    : extractBaseName(relativePath);
            const isDir = Boolean(record.isDir || record.kind === "folder");
            const entityId =
                typeof record.entityId === "string" &&
                isSafeScalarToken(record.entityId.trim(), MAX_ENTITY_ID_CHARS)
                    ? record.entityId.trim()
                    : null;
            const entityDirective =
                typeof record.entityDirective === "string" &&
                isSafeScalarToken(record.entityDirective.trim(), MAX_DIRECTIVE_CHARS)
                    ? record.entityDirective.trim()
                    : null;
            const mimeType =
                typeof record.mimeType === "string" &&
                isSafeScalarToken(record.mimeType.trim(), MAX_MIME_CHARS)
                    ? record.mimeType.trim().toLowerCase()
                    : null;
            entries.push(
                Object.freeze({
                    entityDirective,
                    entityId,
                    isDir,
                    mimeType,
                    name,
                    relativePath,
                })
            );
        }
        if (entries.length === 0) {
            return null;
        }
        return new VaultFilesClipboardData(Object.freeze(entries));
    }

    /** @override */
    getItemCount() {
        return this.entries.length;
    }

    /** @override */
    toHints() {
        return {
            allAudio: this.allAudio,
            allImages: this.allImages,
            allNom: this.allNom,
            allVideos: this.allVideos,
            hasEntityIds: this.entries.some((entry) => entry.entityId !== null),
            hasFiles: this.hasFiles,
            hasFolders: this.hasFolders,
            itemCount: this.entries.length,
        };
    }

    /** @override */
    toOsText() {
        return this.entries.map((entry) => entry.relativePath).join("\n");
    }

    /** @override */
    toPreview() {
        if (this.entries.length === 1) {
            const single = this.entries[0];
            return {
                count: 1,
                icon: single.isDir
                    ? "folder"
                    : this.allImages
                      ? "image"
                      : this.allVideos
                        ? "video"
                        : this.allAudio
                          ? "music"
                          : "file",
                label: single.name,
            };
        }
        return {
            count: this.entries.length,
            icon: this.hasFolders && !this.hasFiles ? "folder" : "files",
            label: `${this.entries.length} vault items`,
        };
    }
}

/**
 * Desktop OS filesystem entries clipboard representation (`stratomicon/system-fs-entries`).
 */
export class SystemFsEntriesClipboardData extends ClipboardData {
    /**
     * @param {ReadonlyArray<Readonly<{ isDir: boolean, mimeType?: string | null, name: string, path: string }>>} entries Normalized desktop entries.
     */
    constructor(entries) {
        super("stratomicon/system-fs-entries", Object.freeze({ entries }));
        this.entries = entries;
        this.paths = Object.freeze(entries.map((entry) => entry.path));
        this.allAudio =
            entries.length > 0 &&
            entries.every((entry) => !entry.isDir && isAudioPathOrMime(entry.path, entry.mimeType));
        this.allImages =
            entries.length > 0 &&
            entries.every((entry) => !entry.isDir && isImagePathOrMime(entry.path, entry.mimeType));
        this.allVideos =
            entries.length > 0 &&
            entries.every((entry) => !entry.isDir && isVideoPathOrMime(entry.path, entry.mimeType));
        Object.freeze(this);
    }

    /**
     * Parses raw desktop entries (`Array<string | object>` or `{ entries }` or `{ paths }`).
     * @param {unknown} rawValue Untrusted payload.
     * @returns {SystemFsEntriesClipboardData | null}
     */
    static fromRaw(rawValue) {
        /** @type {Array<unknown> | null} */
        let rawList = null;
        if (Array.isArray(rawValue)) {
            rawList = rawValue;
        } else if (rawValue !== null && typeof rawValue === "object") {
            const record = /** @type {{ entries?: unknown, paths?: unknown }} */ (rawValue);
            if (Array.isArray(record.entries)) {
                rawList = record.entries;
            } else if (Array.isArray(record.paths)) {
                rawList = record.paths;
            }
        }
        if (rawList === null || rawList.length === 0) {
            return null;
        }
        const entries = [];
        for (const item of rawList) {
            if (entries.length >= 256) {
                break;
            }
            if (typeof item === "string") {
                const path = item.trim();
                if (!isSafeSystemPath(path)) {
                    continue;
                }
                entries.push(
                    Object.freeze({
                        isDir: false,
                        mimeType: null,
                        name: extractBaseName(path),
                        path,
                    })
                );
                continue;
            }
            if (item === null || typeof item !== "object" || Array.isArray(item)) {
                continue;
            }
            const record = /** @type {Record<string, unknown>} */ (item);
            const path = typeof record.path === "string" ? record.path.trim() : "";
            if (!isSafeSystemPath(path)) {
                continue;
            }
            const name =
                typeof record.name === "string" && sanitizeSingleLine(record.name, 160).length > 0
                    ? sanitizeSingleLine(record.name, 160)
                    : extractBaseName(path);
            const mimeType =
                typeof record.mimeType === "string" &&
                isSafeScalarToken(record.mimeType.trim(), MAX_MIME_CHARS)
                    ? record.mimeType.trim().toLowerCase()
                    : null;
            entries.push(
                Object.freeze({
                    isDir: Boolean(record.isDir),
                    mimeType,
                    name,
                    path,
                })
            );
        }
        if (entries.length === 0) {
            return null;
        }
        return new SystemFsEntriesClipboardData(Object.freeze(entries));
    }

    /** @override */
    getItemCount() {
        return this.entries.length;
    }

    /** @override */
    toHints() {
        return {
            allAudio: this.allAudio,
            allImages: this.allImages,
            allVideos: this.allVideos,
            hasDirectories: this.entries.some((entry) => entry.isDir),
            itemCount: this.entries.length,
        };
    }

    /** @override */
    toOsFiles() {
        return validateClipboardFilePaths(this.paths).ok ? this.paths : null;
    }

    /** @override */
    toOsText() {
        return this.paths.join("\n");
    }

    /** @override */
    toPreview() {
        if (this.entries.length === 1) {
            const single = this.entries[0];
            return {
                count: 1,
                icon: single.isDir
                    ? "folder"
                    : this.allImages
                      ? "image"
                      : this.allVideos
                        ? "video"
                        : this.allAudio
                          ? "music"
                          : "file",
                label: single.name,
            };
        }
        return {
            count: this.entries.length,
            icon: "files",
            label: `${this.entries.length} files`,
        };
    }
}

/**
 * `.nom` entity reference clipboard representation (`stratomicon/nom-entities`).
 */
export class NomEntitiesClipboardData extends ClipboardData {
    /**
     * @param {ReadonlyArray<Readonly<{ directive: string | null, entityId: string, relativePath: string | null, title: string }>>} entities Normalized `.nom` entity references.
     */
    constructor(entities) {
        super("stratomicon/nom-entities", Object.freeze({ entities }));
        this.entities = entities;
        Object.freeze(this);
    }

    /**
     * Parses raw entity references (`Array` or `{ entities: Array }`).
     * @param {unknown} rawValue Untrusted payload.
     * @returns {NomEntitiesClipboardData | null}
     */
    static fromRaw(rawValue) {
        const rawList = Array.isArray(rawValue)
            ? rawValue
            : rawValue !== null &&
                typeof rawValue === "object" &&
                Array.isArray(/** @type {{ entities?: unknown }} */ (rawValue).entities)
              ? /** @type {{ entities: Array<unknown> }} */ (rawValue).entities
              : null;
        if (rawList === null || rawList.length === 0) {
            return null;
        }
        const entities = [];
        for (const item of rawList) {
            if (entities.length >= 256) {
                break;
            }
            if (item === null || typeof item !== "object" || Array.isArray(item)) {
                continue;
            }
            const record = /** @type {Record<string, unknown>} */ (item);
            const entityId =
                typeof record.entityId === "string"
                    ? record.entityId.trim()
                    : typeof record.id === "string"
                      ? record.id.trim()
                      : "";
            if (!isSafeScalarToken(entityId, MAX_ENTITY_ID_CHARS)) {
                continue;
            }
            const rawRelativePath =
                typeof record.relativePath === "string" ? record.relativePath.trim() : "";
            const relativePath = isSafeVaultRelativePath(rawRelativePath) ? rawRelativePath : null;
            const title =
                typeof record.title === "string" && sanitizeSingleLine(record.title, 160).length > 0
                    ? sanitizeSingleLine(record.title, 160)
                    : relativePath !== null
                      ? extractBaseName(relativePath).replace(/\.nom$/i, "")
                      : entityId;
            const directive =
                typeof record.directive === "string" &&
                isSafeScalarToken(record.directive.trim(), MAX_DIRECTIVE_CHARS)
                    ? record.directive.trim()
                    : null;
            entities.push(Object.freeze({ directive, entityId, relativePath, title }));
        }
        if (entities.length === 0) {
            return null;
        }
        return new NomEntitiesClipboardData(Object.freeze(entities));
    }

    /** @override */
    getItemCount() {
        return this.entities.length;
    }

    /** @override */
    toHints() {
        return {
            itemCount: this.entities.length,
        };
    }

    /** @override */
    toOsText() {
        return this.entities
            .map((entry) =>
                entry.title && entry.title !== entry.entityId
                    ? `[[${entry.entityId}|${entry.title}]]`
                    : `[[${entry.entityId}]]`
            )
            .join("\n");
    }

    /** @override */
    toPreview() {
        if (this.entities.length === 1) {
            return { count: 1, icon: "file-text", label: this.entities[0].title };
        }
        return {
            count: this.entities.length,
            icon: "documents",
            label: `${this.entities.length} documents`,
        };
    }
}

/**
 * `.nom` Top-Level Block clipboard representation (`stratomicon/nom-blocks`).
 */
export class NomBlocksClipboardData extends ClipboardData {
    /**
     * @param {Readonly<{ blocks: ReadonlyArray<unknown>, rawNom?: string | null, sourceEntityDirective: string | null, sourceEntityId: string | null, textFallback?: string | null }>} payload Normalized blocks payload.
     */
    constructor(payload) {
        super("stratomicon/nom-blocks", payload);
        this.blocks = payload.blocks;
        this.sourceEntityDirective = payload.sourceEntityDirective;
        this.sourceEntityId = payload.sourceEntityId;
        this.rawNom = payload.rawNom ?? null;
        this.textFallback = payload.textFallback ?? null;
        Object.freeze(this);
    }

    /**
     * Parses a raw `.nom` block payload (`{ blocks, sourceEntityId?, sourceEntityDirective?, rawNom?, textFallback? }`).
     * @param {unknown} rawValue Untrusted payload.
     * @returns {NomBlocksClipboardData | null}
     */
    static fromRaw(rawValue) {
        const cloned = cloneBoundedTransferData(rawValue, { maxBytes: MAX_TRANSFER_JSON_BYTES });
        if (!cloned.ok || cloned.value === null || typeof cloned.value !== "object") {
            return null;
        }
        const record = /** @type {Record<string, unknown>} */ (cloned.value);
        const blocks = Array.isArray(record.blocks) ? record.blocks : null;
        if (blocks === null || blocks.length === 0) {
            return null;
        }
        const sourceEntityId =
            typeof record.sourceEntityId === "string" && record.sourceEntityId.trim().length > 0
                ? record.sourceEntityId.trim()
                : null;
        const sourceEntityDirective =
            typeof record.sourceEntityDirective === "string" &&
            record.sourceEntityDirective.trim().length > 0
                ? record.sourceEntityDirective.trim()
                : null;
        const rawNom =
            typeof record.rawNom === "string" &&
            record.rawNom.length > 0 &&
            validateClipboardText(record.rawNom).ok
                ? record.rawNom
                : null;
        const textFallback =
            typeof record.textFallback === "string" &&
            record.textFallback.length > 0 &&
            validateClipboardText(record.textFallback).ok
                ? record.textFallback
                : null;
        return new NomBlocksClipboardData(
            Object.freeze({
                blocks: Object.freeze([...blocks]),
                rawNom,
                sourceEntityDirective,
                sourceEntityId,
                textFallback,
            })
        );
    }

    /** @override */
    getItemCount() {
        return this.blocks.length;
    }

    /** @override */
    toHints() {
        const firstBlock = /** @type {{ directive?: unknown } | null} */ (this.blocks[0] ?? null);
        const firstDirective =
            typeof firstBlock?.directive === "string" ? firstBlock.directive : null;
        return {
            blockCount: this.blocks.length,
            firstDirective,
            hasRawNom: this.rawNom !== null,
            sourceEntityDirective: this.sourceEntityDirective,
        };
    }

    /** @override */
    toOsText() {
        return this.textFallback ?? this.rawNom;
    }

    /** @override */
    toPreview() {
        if (this.blocks.length === 1) {
            const firstBlock = /** @type {{ directive?: unknown } | null} */ (this.blocks[0] ?? null);
            const directive =
                typeof firstBlock?.directive === "string" && firstBlock.directive.length > 0
                    ? firstBlock.directive
                    : "block";
            return { count: 1, icon: "blocks", label: `${directive} block` };
        }
        return {
            count: this.blocks.length,
            icon: "blocks",
            label: `${this.blocks.length} blocks`,
        };
    }
}

/**
 * Plugin-namespaced custom clipboard representation (`plugin:<plugin_id>/<name>`).
 */
export class CustomPluginClipboardData extends ClipboardData {
    /**
     * @param {string} type Validated `plugin:<plugin_id>/<name>` MIME type.
     * @param {unknown} payload Deeply frozen JSON-compatible payload.
     * @param {string | null} [textFallback] Optional OS plain-text projection.
     */
    constructor(type, payload, textFallback = null) {
        super(type, payload);
        this.textFallback = textFallback;
        Object.freeze(this);
    }

    /**
     * Parses a bounded plugin-namespaced payload.
     * @param {string} type Validated `plugin:<id>/<name>` token.
     * @param {unknown} rawValue Untrusted payload.
     * @param {string | null} [textFallback] Optional OS text fallback.
     * @returns {CustomPluginClipboardData | null}
     */
    static fromRaw(type, rawValue, textFallback = null) {
        if (!isValidTransferType(type) || !type.startsWith("plugin:")) {
            return null;
        }
        const cloned = cloneBoundedTransferData(rawValue, { maxBytes: MAX_TRANSFER_JSON_BYTES });
        if (!cloned.ok) {
            return null;
        }
        const safeText =
            typeof textFallback === "string" &&
            textFallback.length > 0 &&
            validateClipboardText(textFallback).ok
                ? textFallback
                : null;
        return new CustomPluginClipboardData(type, cloned.value, safeText);
    }

    /** @override */
    toOsText() {
        return this.textFallback;
    }

    /** @override */
    toPreview() {
        const suffix = this.type.split("/")[1] ?? "item";
        return { count: 1, icon: null, label: suffix };
    }
}

/**
 * Immutable active clipboard entry holding one or more typed `ClipboardData` representations,
 * privacy-separated metadata (`toInfo()`), and full payload projection (`toPayload()`).
 */
export class ClipboardItem {
    /**
     * @param {{ createdAtMs: number, cutKeys?: ReadonlyArray<string>, effect: "copy" | "cut", hints: Record<string, unknown>, id: string, itemCount: number, osFingerprint: string | null, preview: Readonly<{ count: number | null, icon: string | null, label: string }>, representations: ReadonlyMap<string, ClipboardData>, revision: number, samePluginMeta: Record<string, unknown> | null, sourceOrigin: "internal" | "os", sourcePluginId: string | null, sourceWindowId: string | null, types: ReadonlyArray<string>, vaultEpoch: number | null }} spec Normalized clipboard item fields.
     */
    constructor(spec) {
        this.createdAtMs = spec.createdAtMs;
        this.cutKeys = Array.isArray(spec.cutKeys) ? Object.freeze([...spec.cutKeys]) : Object.freeze([]);
        this.effect = spec.effect;
        this.hints = Object.freeze({ ...spec.hints });
        this.id = spec.id;
        this.itemCount = spec.itemCount;
        this.osFingerprint = spec.osFingerprint;
        this.preview = spec.preview;
        this.representations = spec.representations;
        this.revision = spec.revision;
        this.samePluginMeta = spec.samePluginMeta;
        this.sourceOrigin = spec.sourceOrigin;
        this.sourcePluginId = spec.sourcePluginId;
        this.sourceWindowId = spec.sourceWindowId;
        this.types = spec.types;
        this.vaultEpoch = spec.vaultEpoch;
        Object.freeze(this);
    }

    /**
     * Returns the typed `ClipboardData` representation for `type`, or `null` when absent.
     * @param {string} type Canonical transfer type token.
     * @returns {ClipboardData | null}
     */
    get(type) {
        return this.representations.get(type) ?? null;
    }

    /**
     * Returns true when this clipboard item offers `type`.
     * @param {string} type Canonical transfer type token.
     * @returns {boolean}
     */
    hasType(type) {
        return this.representations.has(type);
    }

    /**
     * Returns true when this item references vault-scoped resources tied to a specific `vaultEpoch`.
     * @returns {boolean}
     */
    isVaultScoped() {
        return (
            this.hasType("stratomicon/vault-files") ||
            this.hasType("stratomicon/nom-entities") ||
            this.hasType("stratomicon/nom-blocks")
        );
    }

    /**
     * Projects passive cut-target keys strictly to the plugin that created this cut item.
     * Cross-plugin callers and non-cut items always receive an inactive snapshot with zero keys.
     * @param {string | null} [requestingPluginId] Calling plugin ID.
     * @returns {Readonly<ClipboardCutState>}
     */
    toCutState(requestingPluginId = null) {
        const isSamePluginCut =
            this.effect === "cut" &&
            typeof requestingPluginId === "string" &&
            requestingPluginId.length > 0 &&
            this.sourcePluginId === requestingPluginId;
        if (!isSamePluginCut) {
            return Object.freeze({
                active: false,
                itemId: null,
                keys: Object.freeze([]),
                revision: this.revision,
                sourceWindowId: null,
            });
        }
        return Object.freeze({
            active: true,
            itemId: this.id,
            keys: this.cutKeys,
            revision: this.revision,
            sourceWindowId: this.sourceWindowId,
        });
    }

    /**
     * Projects non-sensitive metadata safe for `getInfo()` and `clipboard:changed` broadcasts
     * without exposing payload data or raw OS clipboard contents.
     * @returns {Readonly<ClipboardInfo>}
     */
    toInfo() {
        return Object.freeze({
            createdAtMs: this.createdAtMs,
            effect: this.effect,
            hasContent: this.types.length > 0,
            hints: this.hints,
            id: this.id,
            itemCount: this.itemCount,
            preview: this.preview,
            revision: this.revision,
            sourceOrigin: this.sourceOrigin,
            sourcePluginId: this.sourcePluginId,
            sourceWindowId: this.sourceWindowId,
            types: this.types,
        });
    }

    /**
     * Projects the best validated local filesystem path list for native OS file-list clipboard
     * synchronization, returning `null` when no representation exposes valid OS file paths.
     * @returns {ReadonlyArray<string> | null}
     */
    toOsFiles() {
        const systemEntries = this.representations.get("stratomicon/system-fs-entries");
        if (systemEntries) {
            const files = systemEntries.toOsFiles();
            if (
                files !== null &&
                files.length > 0 &&
                (systemEntries instanceof SystemFsEntriesClipboardData ||
                    validateClipboardFilePaths(files).ok)
            ) {
                return files;
            }
        }
        for (const type of this.types) {
            if (type === "stratomicon/system-fs-entries") {
                continue;
            }
            const repr = this.representations.get(type);
            const projected = repr?.toOsFiles() ?? null;
            if (projected !== null && projected.length > 0 && validateClipboardFilePaths(projected).ok) {
                return projected;
            }
        }
        return null;
    }

    /**
     * Projects the best plain-text representation for native OS clipboard synchronization.
     * @returns {string | null}
     */
    toOsText() {
        const plain = this.representations.get("text/plain");
        if (plain) {
            const text = plain.toOsText();
            if (text !== null) {
                return text;
            }
        }
        for (const type of this.types) {
            const repr = this.representations.get(type);
            const projected = repr?.toOsText() ?? null;
            if (projected !== null && projected.length > 0 && validateClipboardText(projected).ok) {
                return projected;
            }
        }
        return null;
    }

    /**
     * Builds the read-only payload snapshot delivered to an authorized paste/read caller,
     * stripping `samePluginMeta` whenever `requestingPluginId !== this.sourcePluginId`.
     * @param {string | null} [requestingPluginId] Calling plugin ID.
     * @returns {Readonly<ClipboardReadResult>}
     */
    toPayload(requestingPluginId = null) {
        /** @type {Record<string, unknown>} */
        const dataByType = {};
        for (const type of this.types) {
            const repr = this.representations.get(type);
            if (repr !== undefined) {
                dataByType[type] = repr.payload;
            }
        }
        const primaryType = this.types[0] ?? null;
        const primaryPayload = primaryType !== null ? dataByType[primaryType] ?? null : null;
        const includeMeta =
            requestingPluginId !== null &&
            this.sourcePluginId !== null &&
            requestingPluginId === this.sourcePluginId;
        return Object.freeze({
            dataByType: Object.freeze(dataByType),
            effect: this.effect,
            hints: this.hints,
            id: this.id,
            itemCount: this.itemCount,
            payload: primaryPayload,
            preview: this.preview,
            revision: this.revision,
            samePluginMeta: includeMeta ? this.samePluginMeta : null,
            sourceOrigin: this.sourceOrigin,
            sourcePluginId: this.sourcePluginId,
            sourceWindowId: this.sourceWindowId,
            text: this.toOsText(),
            types: this.types,
        });
    }
}

/**
 * Validates and constructs an immutable `ClipboardItem` from a caller-supplied write specification.
 * Supports multi-representation `dataByType` maps or single `{ types, payload }` specifications.
 * @param {unknown} rawSpec Caller-supplied write specification.
 * @param {{ createdAtMs?: number, id: string, revision: number, sourcePluginId: string | null, sourceWindowId?: string | null, vaultEpoch?: number | null }} context Broker metadata.
 * @returns {{ ok: boolean, reason: string | null, value: ClipboardItem | null }}
 */
export function createClipboardItemFromSpec(rawSpec, context) {
    if (rawSpec === null || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
        return { ok: false, reason: "Clipboard write spec must be an object.", value: null };
    }
    const specRecord = /** @type {Record<string, unknown>} */ (rawSpec);
    const effect = normalizeClipboardEffect(specRecord.effect);
    const declaredTypes = normalizeTransferTypes(specRecord.types);
    const rawDataByType =
        specRecord.dataByType !== null &&
        typeof specRecord.dataByType === "object" &&
        !Array.isArray(specRecord.dataByType)
            ? /** @type {Record<string, unknown>} */ (specRecord.dataByType)
            : null;

    const candidateTypes =
        declaredTypes.length > 0
            ? declaredTypes
            : rawDataByType !== null
              ? normalizeTransferTypes(Object.keys(rawDataByType))
              : [];
    if (candidateTypes.length === 0) {
        return {
            ok: false,
            reason: "Clipboard write spec requires at least one valid type.",
            value: null,
        };
    }

    const explicitTextFallback =
        typeof specRecord.osText === "string" && validateClipboardText(specRecord.osText).ok
            ? specRecord.osText
            : typeof specRecord.text === "string" && validateClipboardText(specRecord.text).ok
              ? specRecord.text
              : null;

    /** @type {Map<string, ClipboardData>} */
    const representations = new Map();
    /** @type {Array<string>} */
    const resolvedTypes = [];

    for (const type of candidateTypes) {
        const rawPayload =
            rawDataByType !== null && Object.prototype.hasOwnProperty.call(rawDataByType, type)
                ? rawDataByType[type]
                : specRecord.payload;
        const parsed = buildClipboardDataRepresentation(type, rawPayload, explicitTextFallback);
        if (parsed !== null) {
            representations.set(type, parsed);
            resolvedTypes.push(type);
        }
    }

    if (explicitTextFallback !== null && !representations.has("text/plain")) {
        const textRepr = TextClipboardData.fromRaw(explicitTextFallback);
        if (textRepr !== null) {
            representations.set("text/plain", textRepr);
            resolvedTypes.push("text/plain");
        }
    }

    if (resolvedTypes.length === 0) {
        return {
            ok: false,
            reason: "Clipboard write spec contained no valid typed representations.",
            value: null,
        };
    }

    /** @type {Record<string, unknown>} */
    const mergedHints = {};
    for (let index = resolvedTypes.length - 1; index >= 0; index -= 1) {
        const repr = representations.get(resolvedTypes[index]);
        if (repr) {
            Object.assign(mergedHints, repr.toHints());
        }
    }
    if (specRecord.hints !== undefined && specRecord.hints !== null) {
        if (typeof specRecord.hints !== "object" || Array.isArray(specRecord.hints)) {
            return { ok: false, reason: "Clipboard hints must be a plain object.", value: null };
        }
        const clonedHints = cloneBoundedTransferData(specRecord.hints, {
            maxBytes: MAX_TRANSFER_HINTS_BYTES,
        });
        if (!clonedHints.ok) {
            return {
                ok: false,
                reason: clonedHints.reason ?? "Invalid clipboard hints.",
                value: null,
            };
        }
        Object.assign(mergedHints, /** @type {Record<string, unknown>} */ (clonedHints.value));
    }

    /** @type {Record<string, unknown> | null} */
    let samePluginMeta = null;
    if (specRecord.samePluginMeta !== undefined && specRecord.samePluginMeta !== null) {
        if (
            typeof specRecord.samePluginMeta !== "object" ||
            Array.isArray(specRecord.samePluginMeta)
        ) {
            return {
                ok: false,
                reason: "Clipboard samePluginMeta must be a plain object.",
                value: null,
            };
        }
        const clonedMeta = cloneBoundedTransferData(specRecord.samePluginMeta, {
            maxBytes: MAX_TRANSFER_SAME_PLUGIN_META_BYTES,
        });
        if (!clonedMeta.ok) {
            return {
                ok: false,
                reason: clonedMeta.reason ?? "Invalid clipboard samePluginMeta.",
                value: null,
            };
        }
        samePluginMeta = /** @type {Record<string, unknown>} */ (clonedMeta.value);
    }

    const primaryRepr = representations.get(resolvedTypes[0]);
    const defaultPreview = primaryRepr?.toPreview() ?? { count: 1, icon: null, label: "Item" };
    const preview = normalizePreviewOverride(specRecord.preview, defaultPreview);
    const rawItemCount = specRecord.itemCount;
    const itemCount =
        typeof rawItemCount === "number" && Number.isSafeInteger(rawItemCount) && rawItemCount >= 1
            ? Math.min(MAX_TRANSFER_PREVIEW_COUNT, rawItemCount)
            : primaryRepr?.getItemCount() ?? 1;

    /** @type {Array<string>} */
    let cutKeys = [];
    if (specRecord.cutKeys !== undefined && specRecord.cutKeys !== null) {
        if (!Array.isArray(specRecord.cutKeys)) {
            return { ok: false, reason: "Clipboard cutKeys must be an array of strings.", value: null };
        }
        if (specRecord.cutKeys.length > MAX_CLIPBOARD_CUT_KEYS) {
            return {
                ok: false,
                reason: `Clipboard cutKeys exceeded maximum count (${MAX_CLIPBOARD_CUT_KEYS}).`,
                value: null,
            };
        }
        const seenCutKeys = new Set();
        const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
        for (const rawKey of specRecord.cutKeys) {
            if (typeof rawKey !== "string" || rawKey.length === 0) {
                return {
                    ok: false,
                    reason: "Clipboard cutKeys entries must be non-empty strings.",
                    value: null,
                };
            }
            if (UNSAFE_CONTROL_OR_BIDI_PATTERN.test(rawKey)) {
                return {
                    ok: false,
                    reason: "Clipboard cutKeys entries must not contain control or BiDi characters.",
                    value: null,
                };
            }
            const byteLen = encoder ? encoder.encode(rawKey).length : rawKey.length;
            if (byteLen > MAX_CLIPBOARD_CUT_KEY_BYTES) {
                return {
                    ok: false,
                    reason: `Clipboard cutKey exceeded maximum byte length (${MAX_CLIPBOARD_CUT_KEY_BYTES}).`,
                    value: null,
                };
            }
            if (effect === "cut" && !seenCutKeys.has(rawKey)) {
                seenCutKeys.add(rawKey);
                cutKeys.push(rawKey);
            }
        }
    }

    const item = new ClipboardItem({
        createdAtMs:
            typeof context.createdAtMs === "number" && Number.isFinite(context.createdAtMs)
                ? context.createdAtMs
                : Date.now(),
        cutKeys,
        effect,
        hints: mergedHints,
        id: context.id,
        itemCount,
        osFingerprint: null,
        preview,
        representations,
        revision: context.revision,
        samePluginMeta,
        sourceOrigin: "internal",
        sourcePluginId: context.sourcePluginId,
        sourceWindowId: context.sourceWindowId ?? null,
        types: Object.freeze(resolvedTypes),
        vaultEpoch: context.vaultEpoch ?? null,
    });
    return { ok: true, reason: null, value: item };
}

/**
 * Hydrates an immutable `ClipboardItem` from a native OS clipboard snapshot (`text` or `files`).
 * Returns `null` when the OS snapshot is empty or contains no valid representations.
 * @param {OsClipboardSnapshot | null | undefined} snapshot Native OS clipboard snapshot.
 * @param {{ createdAtMs?: number, id: string, revision: number }} context Broker metadata.
 * @returns {ClipboardItem | null}
 */
export function createClipboardItemFromOsSnapshot(snapshot, context) {
    if (!snapshot || snapshot.kind === "empty") {
        return null;
    }
    /** @type {Map<string, ClipboardData>} */
    const representations = new Map();
    /** @type {Array<string>} */
    const types = [];

    if (snapshot.kind === "files" && Array.isArray(snapshot.paths) && snapshot.paths.length > 0) {
        const fsData = SystemFsEntriesClipboardData.fromRaw(snapshot.paths);
        if (fsData !== null) {
            representations.set("stratomicon/system-fs-entries", fsData);
            types.push("stratomicon/system-fs-entries");
            const pathText = fsData.toOsText();
            if (pathText !== null) {
                const textRepr = TextClipboardData.fromRaw(pathText);
                if (textRepr !== null) {
                    representations.set("text/plain", textRepr);
                    types.push("text/plain");
                }
            }
        }
    } else if (snapshot.kind === "text" && typeof snapshot.text === "string") {
        const textRepr = TextClipboardData.fromRaw(snapshot.text);
        if (textRepr !== null) {
            representations.set("text/plain", textRepr);
            types.push("text/plain");
        }
    }

    if (types.length === 0) {
        return null;
    }
    const primary = representations.get(types[0]);
    const hints = primary ? primary.toHints() : {};
    const preview = Object.freeze(primary?.toPreview() ?? { count: 1, icon: null, label: "Item" });
    return new ClipboardItem({
        createdAtMs:
            typeof context.createdAtMs === "number" && Number.isFinite(context.createdAtMs)
                ? context.createdAtMs
                : Date.now(),
        effect: "copy",
        hints,
        id: context.id,
        itemCount: primary?.getItemCount() ?? 1,
        osFingerprint: snapshot.fingerprint,
        preview,
        representations,
        revision: context.revision,
        samePluginMeta: null,
        sourceOrigin: "os",
        sourcePluginId: null,
        sourceWindowId: null,
        types: Object.freeze(types),
        vaultEpoch: null,
    });
}

/**
 * Instantiates the concrete `ClipboardData` adapter for `type`.
 * @param {string} type Canonical transfer MIME type.
 * @param {unknown} rawPayload Candidate payload.
 * @param {string | null} textFallback Optional plain-text fallback for custom types.
 * @returns {ClipboardData | null}
 */
function buildClipboardDataRepresentation(type, rawPayload, textFallback) {
    if (type === "text/plain") {
        return TextClipboardData.fromRaw(rawPayload);
    }
    if (type === "stratomicon/vault-files") {
        return VaultFilesClipboardData.fromRaw(rawPayload);
    }
    if (type === "stratomicon/system-fs-entries") {
        return SystemFsEntriesClipboardData.fromRaw(rawPayload);
    }
    if (type === "stratomicon/nom-entities") {
        return NomEntitiesClipboardData.fromRaw(rawPayload);
    }
    if (type === "stratomicon/nom-blocks") {
        return NomBlocksClipboardData.fromRaw(rawPayload);
    }
    if (type.startsWith("plugin:")) {
        return CustomPluginClipboardData.fromRaw(type, rawPayload, textFallback);
    }
    return null;
}

function extractBaseName(rawPath) {
    const normalized = String(rawPath ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    const slashIndex = normalized.lastIndexOf("/");
    return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

function isAudioPathOrMime(pathText, mimeType) {
    if (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("audio/")) {
        return true;
    }
    const lower = String(pathText ?? "").toLowerCase();
    const dotIndex = lower.lastIndexOf(".");
    if (dotIndex < 0) {
        return false;
    }
    return AUDIO_EXTENSION_SET.has(lower.slice(dotIndex));
}

function isImagePathOrMime(pathText, mimeType) {
    if (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("image/")) {
        return true;
    }
    const lower = String(pathText ?? "").toLowerCase();
    const dotIndex = lower.lastIndexOf(".");
    if (dotIndex < 0) {
        return false;
    }
    return IMAGE_EXTENSION_SET.has(lower.slice(dotIndex));
}

function isVideoPathOrMime(pathText, mimeType) {
    const lowerMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
    if (
        lowerMime.startsWith("video/") ||
        lowerMime === "application/vnd.rn-realmedia" ||
        lowerMime === "application/vnd.rn-realmedia-vbr"
    ) {
        return true;
    }
    const lower = String(pathText ?? "").toLowerCase();
    const dotIndex = lower.lastIndexOf(".");
    if (dotIndex < 0) {
        return false;
    }
    return VIDEO_EXTENSION_SET.has(lower.slice(dotIndex));
}

function normalizePreviewOverride(rawPreview, fallback) {
    if (rawPreview === null || typeof rawPreview !== "object" || Array.isArray(rawPreview)) {
        return Object.freeze({ ...fallback });
    }
    const record = /** @type {Record<string, unknown>} */ (rawPreview);
    const label =
        typeof record.label === "string" && sanitizeSingleLine(record.label, MAX_TRANSFER_LABEL_CHARS).length > 0
            ? sanitizeSingleLine(record.label, MAX_TRANSFER_LABEL_CHARS)
            : fallback.label;
    const count =
        typeof record.count === "number" && Number.isSafeInteger(record.count) && record.count >= 1
            ? Math.min(MAX_TRANSFER_PREVIEW_COUNT, record.count)
            : fallback.count;
    const icon =
        typeof record.icon === "string" && /^[a-z0-9-]{1,32}$/.test(record.icon.trim().toLowerCase())
            ? record.icon.trim().toLowerCase()
            : fallback.icon;
    return Object.freeze({ count, icon, label });
}

function isSafeScalarToken(value, maxLength) {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= maxLength &&
        !UNSAFE_CONTROL_OR_BIDI_PATTERN.test(value)
    );
}

function isSafeSystemPath(value) {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= MAX_CLIPBOARD_PATH_CHARS &&
        !UNSAFE_CONTROL_OR_BIDI_PATTERN.test(value)
    );
}

function isSafeVaultRelativePath(value) {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > MAX_CLIPBOARD_PATH_CHARS ||
        UNSAFE_CONTROL_OR_BIDI_PATTERN.test(value) ||
        value.startsWith("/") ||
        value.includes("\\")
    ) {
        return false;
    }
    const segments = value.split("/");
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return false;
        }
    }
    return true;
}

function sanitizeSingleLine(value, maxLength) {
    const cleaned = String(value ?? "").replace(CONTROL_CHARS_PATTERN, " ").trim();
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}
