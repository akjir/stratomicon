// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, DOM-free multi-selection drop payload normalization, OS-to-vault path classification,
 * nested ancestor pruning, and ghost label formatting for `app-docs`.
 */

import { normalizeVaultRelativePath, parentFolderPath } from "./workspace_helpers.js";

export const MAX_DROP_ENTRIES = 256;
export const SYSTEM_FS_ENTRIES_TRANSFER_TYPE = "stratomicon/system-fs-entries";
export const VAULT_FILES_TRANSFER_TYPE = "stratomicon/vault-files";

const ASCII_UPPERCASE_PATTERN = /[A-Z]/g;
const BACKSLASH_PATTERN = /\\+/g;
const DUPLICATE_SLASH_PATTERN = /\/{2,}/g;
const FORBIDDEN_CONTROL_PATH_PATTERN = /[\u0000-\u001f\u007f]/;
const MAX_ENTITY_ID_CHARS = 64;
const MAX_PATH_CHARS = 4_096;
const SINGLE_BACKSLASH_PATTERN = /\\/g;
const TRAILING_SLASH_PATTERN = /\/+$/;
const WINDOWS_OS_PATH_PATTERN = /^(?:[A-Za-z]:(?:\/|$)|\/\/[^/])/;
const WINDOWS_VERBATIM_PREFIX_PATTERN = /^\/\/\?\//;
const WINDOWS_VERBATIM_UNC_PREFIX_PATTERN = /^\/\/\?\/UNC\//i;

/**
 * @typedef {{
 *   displayName: string,
 *   entityId: string | null,
 *   kind: "file" | "folder",
 *   relativePath: string,
 * }} DroppedVaultEntry
 */

/**
 * @typedef {{
 *   isDir: boolean,
 *   name: string,
 *   path: string,
 * }} DroppedSystemFsEntry
 */

/**
 * @typedef {{
 *   entityPathLookup?: Map<string, { id?: string | null, relativePath?: string }> | null,
 *   vaultFiles?: ReadonlyArray<{ relativePath?: string }> | null,
 *   vaultFolders?: ReadonlyArray<string> | null,
 *   vaultPath?: string | null,
 * }} DropVaultContext
 */

/**
 * Builds an ASCII-lowercased lookup map from vault files and indexed entity paths to canonical paths.
 * @param {ReadonlyArray<{ relativePath?: string }> | null | undefined} vaultFiles Discovered vault files.
 * @param {Map<string, { relativePath?: string }> | null | undefined} entityPathLookup Indexed entity map keyed by relative path.
 * @returns {Map<string, string>}
 */
export function buildCanonicalVaultPathMap(vaultFiles, entityPathLookup) {
    /** @type {Map<string, string>} */
    const lookup = new Map();
    if (entityPathLookup) {
        for (const key of entityPathLookup.keys()) {
            const normalizedKey = normalizeVaultRelativePath(key);
            if (normalizedKey.length > 0) {
                const lowered = toAsciiLowerCase(normalizedKey);
                if (!lookup.has(lowered)) {
                    lookup.set(lowered, normalizedKey);
                }
            }
        }
    }
    for (const file of vaultFiles ?? []) {
        const normalizedFile = normalizeVaultRelativePath(file?.relativePath);
        if (normalizedFile.length > 0) {
            const lowered = toAsciiLowerCase(normalizedFile);
            if (!lookup.has(lowered)) {
                lookup.set(lowered, normalizedFile);
            }
        }
    }
    return lookup;
}

/**
 * Classifies dropped OS filesystem entries into inside-vault entries (files/folders movable or
 * copyable via vault `CoreApi`), outside-vault importable regular files, and unsupported external entries.
 * @param {ReadonlyArray<DroppedSystemFsEntry>} systemEntries Normalized OS entries.
 * @param {DropVaultContext | null | undefined} vaultContext Active vault snapshot and catalog lookup.
 * @returns {{
 *   insideVaultEntries: Array<DroppedVaultEntry>,
 *   outsideImportFilePaths: Array<string>,
 *   skippedOutsideEntries: Array<{ isDir: boolean, name: string, path: string, reason: "folder" | "nom_file" }>,
 * }}
 */
export function classifySystemDropEntriesForVault(systemEntries, vaultContext) {
    /** @type {Array<DroppedVaultEntry>} */
    const insideVaultEntries = [];
    /** @type {Array<string>} */
    const outsideImportFilePaths = [];
    /** @type {Array<{ isDir: boolean, name: string, path: string, reason: "folder" | "nom_file" }>} */
    const skippedOutsideEntries = [];

    if (!Array.isArray(systemEntries) || systemEntries.length === 0) {
        return { insideVaultEntries, outsideImportFilePaths, skippedOutsideEntries };
    }

    const matcher = createVaultPathMatcher(vaultContext);
    /** @type {Set<string>} */
    const seenVaultPaths = new Set();
    /** @type {Set<string>} */
    const seenOutsidePaths = new Set();

    for (const entry of systemEntries) {
        if (!entry || typeof entry.path !== "string" || entry.path.length === 0) {
            continue;
        }
        const resolved = matcher.resolveOsPath(entry.path, Boolean(entry.isDir));
        if (resolved.status === "internal_excluded") {
            continue;
        }
        if (resolved.status === "inside_vault") {
            if (!seenVaultPaths.has(resolved.entry.relativePath)) {
                seenVaultPaths.add(resolved.entry.relativePath);
                insideVaultEntries.push(resolved.entry);
            }
            continue;
        }
        if (seenOutsidePaths.has(entry.path)) {
            continue;
        }
        seenOutsidePaths.add(entry.path);
        if (entry.isDir) {
            skippedOutsideEntries.push({
                isDir: true,
                name: entry.name,
                path: entry.path,
                reason: "folder",
            });
            continue;
        }
        if (entry.path.toLowerCase().endsWith(".nom")) {
            skippedOutsideEntries.push({
                isDir: false,
                name: entry.name,
                path: entry.path,
                reason: "nom_file",
            });
            continue;
        }
        outsideImportFilePaths.push(entry.path);
    }

    return { insideVaultEntries, outsideImportFilePaths, skippedOutsideEntries };
}

/**
 * Extracts bounded, deduplicated OS filesystem entries (`stratomicon/system-fs-entries`) from a
 * transfer drop payload or `dataByType` map.
 * @param {unknown} transfer Transfer drop payload.
 * @returns {Array<DroppedSystemFsEntry>}
 */
export function extractDroppedSystemFsEntries(transfer) {
    const representation = resolveTransferRepresentation(
        transfer,
        SYSTEM_FS_ENTRIES_TRANSFER_TYPE
    );
    const rawList = extractRawSystemList(representation);
    if (rawList === null || rawList.length === 0) {
        return [];
    }
    /** @type {Array<DroppedSystemFsEntry>} */
    const entries = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (const item of rawList) {
        if (entries.length >= MAX_DROP_ENTRIES) {
            break;
        }
        const parsed = parseDroppedSystemEntry(item);
        if (parsed === null || seen.has(parsed.path)) {
            continue;
        }
        seen.add(parsed.path);
        entries.push(parsed);
    }
    return entries;
}

/**
 * Extracts bounded, deduplicated vault file/folder entries (`stratomicon/vault-files`) from a
 * transfer drop payload or `dataByType` map.
 * @param {unknown} transfer Transfer drop payload.
 * @returns {Array<DroppedVaultEntry>}
 */
export function extractDroppedVaultFileEntries(transfer) {
    const representation = resolveTransferRepresentation(transfer, VAULT_FILES_TRANSFER_TYPE);
    const rawList = extractRawVaultList(representation);
    if (rawList === null || rawList.length === 0) {
        return [];
    }
    /** @type {Array<DroppedVaultEntry>} */
    const entries = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (const item of rawList) {
        if (entries.length >= MAX_DROP_ENTRIES) {
            break;
        }
        const parsed = parseDroppedVaultEntry(item);
        if (parsed === null || seen.has(parsed.relativePath)) {
            continue;
        }
        seen.add(parsed.relativePath);
        entries.push(parsed);
    }
    return entries;
}

/**
 * Formats a concise Sentence-case drop badge label for single or multi-item folder drops.
 * @param {{ count: number, targetFolderPath: string, verb: "Copy" | "Import" | "Move" }} options Label options.
 * @returns {string}
 */
export function formatDropActionLabel(options) {
    const targetName =
        options.targetFolderPath.length > 0
            ? options.targetFolderPath.split("/").pop() || options.targetFolderPath
            : "Vault root";
    const count = Number.isSafeInteger(options.count) && options.count > 1 ? options.count : 1;
    return count > 1
        ? `${options.verb} ${count} items to ${targetName}`
        : `${options.verb} to ${targetName}`;
}

/**
 * Normalizes an OS path for vault-root prefix matching, stripping Windows verbatim `\\?\` / `\\?\UNC\` prefixes.
 * @param {unknown} rawPath Candidate host filesystem path.
 * @returns {string}
 */
export function normalizeOsPathForVaultMatch(rawPath) {
    if (typeof rawPath !== "string" || rawPath.length === 0) {
        return "";
    }
    const slashPath = rawPath.replace(SINGLE_BACKSLASH_PATTERN, "/");
    if (WINDOWS_VERBATIM_UNC_PREFIX_PATTERN.test(slashPath)) {
        return `//${slashPath.slice(8)}`;
    }
    if (WINDOWS_VERBATIM_PREFIX_PATTERN.test(slashPath)) {
        return slashPath.slice(4);
    }
    return slashPath;
}

/**
 * Deduplicates, prunes descendants of selected ancestor folders, and filters invalid self/descendant
 * or no-op same-parent operations for a batch of vault entries targeting `targetFolderPath`.
 * Returns folders before files in deterministic order.
 * @param {ReadonlyArray<{ displayName?: string, entityId?: string | null, kind: "file" | "folder", relativePath: string }>} entries Candidate vault entries.
 * @param {string} targetFolderPath Normalized destination folder path (`""` for vault root).
 * @param {"copy" | "move"} effect Effective vault transfer operation.
 * @param {{ allowSameParent?: boolean }} [options] Optional filtering options.
 * @returns {{ actionableEntries: Array<DroppedVaultEntry>, skippedCount: number }}
 */
export function planVaultDropBatch(entries, targetFolderPath, effect, options = {}) {
    const normalizedTarget = normalizeVaultRelativePath(targetFolderPath);
    const allowSameParent =
        typeof options?.allowSameParent === "boolean"
            ? options.allowSameParent
            : effect === "copy";

    /** @type {Map<string, DroppedVaultEntry>} */
    const uniqueByPath = new Map();
    for (const raw of entries ?? []) {
        const relativePath = normalizeSafeVaultRelativePath(raw?.relativePath);
        if (relativePath === null) {
            continue;
        }
        const kind =
            raw.kind === "folder" ? /** @type {"folder"} */ ("folder") : /** @type {"file"} */ ("file");
        const existing = uniqueByPath.get(relativePath);
        if (!existing || (existing.kind !== "folder" && kind === "folder")) {
            uniqueByPath.set(relativePath, {
                displayName: raw.displayName || extractBaseName(relativePath),
                entityId:
                    typeof raw.entityId === "string" && raw.entityId.length > 0
                        ? raw.entityId
                        : null,
                kind,
                relativePath,
            });
        }
    }

    /** @type {Set<string>} */
    const selectedFolders = new Set();
    for (const entry of uniqueByPath.values()) {
        if (entry.kind === "folder") {
            selectedFolders.add(entry.relativePath);
        }
    }

    /** @type {Array<DroppedVaultEntry>} */
    const folderEntries = [];
    /** @type {Array<DroppedVaultEntry>} */
    const fileEntries = [];
    let skippedCount = 0;

    for (const entry of uniqueByPath.values()) {
        if (hasSelectedAncestorFolder(entry.relativePath, selectedFolders)) {
            continue;
        }
        if (
            entry.kind === "folder" &&
            (normalizedTarget === entry.relativePath ||
                normalizedTarget.startsWith(`${entry.relativePath}/`))
        ) {
            skippedCount += 1;
            continue;
        }
        const currentParent = parentFolderPath(entry.relativePath);
        if (!allowSameParent && normalizedTarget === currentParent) {
            skippedCount += 1;
            continue;
        }
        if (entry.kind === "folder") {
            folderEntries.push(entry);
        } else {
            fileEntries.push(entry);
        }
    }

    return {
        actionableEntries: [...folderEntries, ...fileEntries],
        skippedCount,
    };
}

/**
 * Summarizes privacy-safe hover offer metadata for `createFileTreeDropTarget.onDragOver`.
 * Supports both full `samePluginMeta.entries` lists and bounded `CompactTreeDragMeta`
 * (`uniqueParentFolders`, `folderPaths`, `hasFiles`, `hasFolders`, `count`, `truncated`).
 * @param {unknown} rawOffer Candidate hover offer object.
 * @returns {{
 *   compactMeta: {
 *     count: number,
 *     folderPaths: Array<string>,
 *     hasFiles: boolean,
 *     hasFolders: boolean,
 *     truncated: boolean,
 *     uniqueParentFolders: Array<string>,
 *   } | null,
 *   hasFiles: boolean,
 *   hasFolders: boolean,
 *   hasSystemFsEntries: boolean,
 *   hasVaultFiles: boolean,
 *   inVaultHint: boolean | null,
 *   itemCount: number,
 *   samePluginEntries: Array<DroppedVaultEntry>,
 *   sourceOrigin: "internal" | "os",
 * }}
 */
export function resolveDropOfferSummary(rawOffer) {
    const offer =
        rawOffer !== null && typeof rawOffer === "object" && !Array.isArray(rawOffer)
            ? /** @type {Record<string, unknown>} */ (rawOffer)
            : {};
    const types = Array.isArray(offer.types) ? offer.types : [];
    const hasVaultFiles = types.includes(VAULT_FILES_TRANSFER_TYPE);
    const hasSystemFsEntries = types.includes(SYSTEM_FS_ENTRIES_TRANSFER_TYPE);
    const sourceOrigin = offer.sourceOrigin === "os" ? "os" : "internal";
    const hints =
        offer.hints !== null && typeof offer.hints === "object" && !Array.isArray(offer.hints)
            ? /** @type {Record<string, unknown>} */ (offer.hints)
            : null;
    const inVaultHint = typeof hints?.inVault === "boolean" ? hints.inVault : null;

    const rawSameMeta =
        offer.samePluginMeta !== null &&
        typeof offer.samePluginMeta === "object" &&
        !Array.isArray(offer.samePluginMeta)
            ? /** @type {Record<string, unknown>} */ (offer.samePluginMeta)
            : null;

    /** @type {{ count: number, folderPaths: Array<string>, hasFiles: boolean, hasFolders: boolean, truncated: boolean, uniqueParentFolders: Array<string> } | null} */
    let compactMeta = null;
    if (rawSameMeta !== null && Array.isArray(rawSameMeta.uniqueParentFolders)) {
        /** @type {Array<string>} */
        const folderPaths = [];
        if (Array.isArray(rawSameMeta.folderPaths)) {
            for (const candidate of rawSameMeta.folderPaths) {
                if (folderPaths.length >= MAX_DROP_ENTRIES) {
                    break;
                }
                const normalized = normalizeSafeVaultRelativePath(candidate);
                if (normalized !== null) {
                    folderPaths.push(normalized);
                }
            }
        }
        /** @type {Array<string>} */
        const uniqueParentFolders = [];
        for (const candidate of rawSameMeta.uniqueParentFolders) {
            if (uniqueParentFolders.length >= MAX_DROP_ENTRIES) {
                break;
            }
            if (typeof candidate !== "string") {
                continue;
            }
            const normalizedParent = normalizeVaultRelativePath(candidate);
            uniqueParentFolders.push(normalizedParent);
        }
        const metaCount =
            typeof rawSameMeta.count === "number" &&
            Number.isSafeInteger(rawSameMeta.count) &&
            rawSameMeta.count >= 1
                ? rawSameMeta.count
                : 1;
        compactMeta = {
            count: metaCount,
            folderPaths,
            hasFiles: Boolean(rawSameMeta.hasFiles),
            hasFolders: Boolean(rawSameMeta.hasFolders),
            truncated: Boolean(rawSameMeta.truncated),
            uniqueParentFolders,
        };
    }

    /** @type {Array<DroppedVaultEntry>} */
    const samePluginEntries = [];
    const rawMetaEntries =
        rawSameMeta !== null && Array.isArray(rawSameMeta.entries) ? rawSameMeta.entries : [];
    for (const item of rawMetaEntries) {
        if (samePluginEntries.length >= MAX_DROP_ENTRIES) {
            break;
        }
        const parsed = parseDroppedVaultEntry(item);
        if (parsed !== null) {
            samePluginEntries.push(parsed);
        }
    }

    let hasFiles = false;
    let hasFolders = false;
    if (samePluginEntries.length > 0) {
        hasFiles = samePluginEntries.some((entry) => entry.kind === "file");
        hasFolders = samePluginEntries.some((entry) => entry.kind === "folder");
    } else if (compactMeta !== null) {
        hasFiles = compactMeta.hasFiles;
        hasFolders = compactMeta.hasFolders;
    } else if (hints !== null) {
        if (typeof hints.hasFiles === "boolean") {
            hasFiles = hints.hasFiles;
        }
        if (typeof hints.hasFolders === "boolean") {
            hasFolders = hints.hasFolders;
        }
        if (Array.isArray(hints.kinds)) {
            for (const kind of hints.kinds) {
                if (kind === "folder") {
                    hasFolders = true;
                } else if (kind === "file") {
                    hasFiles = true;
                }
            }
        }
    }
    if (!hasFiles && !hasFolders) {
        hasFiles = true;
    }

    const rawItemCount = offer.itemCount;
    const hintItemCount = hints?.itemCount;
    const itemCount =
        typeof rawItemCount === "number" && Number.isSafeInteger(rawItemCount) && rawItemCount >= 1
            ? rawItemCount
            : samePluginEntries.length > 0
              ? samePluginEntries.length
              : compactMeta !== null
                ? compactMeta.count
                : typeof hintItemCount === "number" &&
                    Number.isSafeInteger(hintItemCount) &&
                    hintItemCount >= 1
                  ? hintItemCount
                  : 1;

    return {
        compactMeta,
        hasFiles,
        hasFolders,
        hasSystemFsEntries,
        hasVaultFiles,
        inVaultHint,
        itemCount,
        samePluginEntries,
        sourceOrigin,
    };
}

/**
 * Lowercases ASCII letters (`A-Z`) without locale-dependent Unicode case folding.
 * @param {string} value Candidate path text.
 * @returns {string}
 */
export function toAsciiLowerCase(value) {
    return value.replace(ASCII_UPPERCASE_PATTERN, (character) =>
        String.fromCharCode(character.charCodeAt(0) + 32)
    );
}

/**
 * Builds a reusable matcher resolving OS filesystem paths against the active vault root,
 * canonical vault files, entities, and folders (with Windows verbatim and case-fold support).
 * @param {DropVaultContext | null | undefined} vaultContext Active vault lookup snapshot.
 * @returns {{ resolveOsPath: (rawPath: string, hintIsDir: boolean) => { entry: DroppedVaultEntry, status: "inside_vault" } | { status: "internal_excluded" | "outside_vault" } }}
 */
function createVaultPathMatcher(vaultContext) {
    const vaultPath = typeof vaultContext?.vaultPath === "string" ? vaultContext.vaultPath : "";
    const normalizedVaultRoot = normalizeOsPathForVaultMatch(vaultPath).replace(
        TRAILING_SLASH_PATTERN,
        ""
    );
    const caseInsensitiveVault = WINDOWS_OS_PATH_PATTERN.test(normalizedVaultRoot);
    const rootPrefix = normalizedVaultRoot.length > 0 ? `${normalizedVaultRoot}/` : "";
    const loweredRootPrefix = caseInsensitiveVault ? toAsciiLowerCase(rootPrefix) : "";

    const entityPathLookup = vaultContext?.entityPathLookup ?? null;
    const vaultFiles = vaultContext?.vaultFiles ?? [];
    const vaultFolders = vaultContext?.vaultFolders ?? [];

    /** @type {Set<string>} */
    const exactFileSet = new Set();
    for (const file of vaultFiles) {
        const normalized = normalizeVaultRelativePath(file?.relativePath);
        if (normalized.length > 0) {
            exactFileSet.add(normalized);
        }
    }
    /** @type {Set<string>} */
    const exactFolderSet = new Set();
    /** @type {Map<string, string>} */
    const lowerFolderMap = new Map();
    const recordFolder = (folderPath) => {
        const normalized = normalizeVaultRelativePath(folderPath);
        if (normalized.length === 0) {
            return;
        }
        exactFolderSet.add(normalized);
        if (caseInsensitiveVault) {
            const lowered = toAsciiLowerCase(normalized);
            if (!lowerFolderMap.has(lowered)) {
                lowerFolderMap.set(lowered, normalized);
            }
        }
    };
    for (const folder of vaultFolders) {
        recordFolder(folder);
    }
    for (const filePath of exactFileSet) {
        let ancestor = parentFolderPath(filePath);
        while (ancestor.length > 0) {
            recordFolder(ancestor);
            ancestor = parentFolderPath(ancestor);
        }
    }
    if (entityPathLookup) {
        for (const entityPath of entityPathLookup.keys()) {
            let ancestor = parentFolderPath(normalizeVaultRelativePath(entityPath));
            while (ancestor.length > 0) {
                recordFolder(ancestor);
                ancestor = parentFolderPath(ancestor);
            }
        }
    }

    /** @type {Map<string, string> | null} */
    let canonicalFileMap = null;

    const resolveKnownFile = (candidate) => {
        if (entityPathLookup?.has(candidate) || exactFileSet.has(candidate)) {
            return candidate;
        }
        if (!caseInsensitiveVault) {
            return null;
        }
        if (canonicalFileMap === null) {
            canonicalFileMap = buildCanonicalVaultPathMap(vaultFiles, entityPathLookup);
        }
        return canonicalFileMap.get(toAsciiLowerCase(candidate)) ?? null;
    };

    const resolveKnownFolder = (candidate) => {
        if (exactFolderSet.has(candidate)) {
            return candidate;
        }
        if (!caseInsensitiveVault) {
            return null;
        }
        return lowerFolderMap.get(toAsciiLowerCase(candidate)) ?? null;
    };

    return {
        resolveOsPath(rawPath, hintIsDir) {
            if (rootPrefix.length === 0) {
                return { status: "outside_vault" };
            }
            const normalizedDrop = normalizeOsPathForVaultMatch(rawPath).replace(
                TRAILING_SLASH_PATTERN,
                ""
            );
            const matchesVaultRoot = caseInsensitiveVault
                ? toAsciiLowerCase(normalizedDrop).startsWith(loweredRootPrefix)
                : normalizedDrop.startsWith(rootPrefix);
            if (!matchesVaultRoot) {
                return { status: "outside_vault" };
            }
            const rawRelative = normalizedDrop
                .slice(rootPrefix.length)
                .replace(DUPLICATE_SLASH_PATTERN, "/");
            const safeRelative = normalizeSafeVaultRelativePath(rawRelative);
            if (safeRelative === null) {
                return { status: "internal_excluded" };
            }
            const loweredRelative = toAsciiLowerCase(safeRelative);
            if (
                loweredRelative === ".stratomicon" ||
                loweredRelative.startsWith(".stratomicon/")
            ) {
                return { status: "internal_excluded" };
            }
            const matchedFolder = resolveKnownFolder(safeRelative);
            if (hintIsDir || matchedFolder !== null) {
                const canonicalFolder = matchedFolder ?? safeRelative;
                return {
                    entry: {
                        displayName: extractBaseName(canonicalFolder),
                        entityId: null,
                        kind: "folder",
                        relativePath: canonicalFolder,
                    },
                    status: "inside_vault",
                };
            }
            const canonicalFile = resolveKnownFile(safeRelative) ?? safeRelative;
            const summary = entityPathLookup?.get(canonicalFile) ?? null;
            return {
                entry: {
                    displayName: extractBaseName(canonicalFile),
                    entityId:
                        typeof summary?.id === "string" && summary.id.length > 0 ? summary.id : null,
                    kind: "file",
                    relativePath: canonicalFile,
                },
                status: "inside_vault",
            };
        },
    };
}

function extractBaseName(relativeOrOsPath) {
    const normalized = String(relativeOrOsPath ?? "")
        .replace(BACKSLASH_PATTERN, "/")
        .replace(TRAILING_SLASH_PATTERN, "");
    const segments = normalized.split("/");
    return segments[segments.length - 1] || normalized || "Item";
}

function extractRawSystemList(rawValue) {
    if (Array.isArray(rawValue)) {
        return rawValue;
    }
    if (rawValue === null || typeof rawValue !== "object") {
        return null;
    }
    const record = /** @type {{ entries?: unknown, paths?: unknown }} */ (rawValue);
    if (Array.isArray(record.entries)) {
        return record.entries;
    }
    if (Array.isArray(record.paths)) {
        return record.paths;
    }
    return null;
}

function extractRawVaultList(rawValue) {
    if (Array.isArray(rawValue)) {
        return rawValue;
    }
    if (rawValue === null || typeof rawValue !== "object") {
        return null;
    }
    const record = /** @type {{ entries?: unknown }} */ (rawValue);
    return Array.isArray(record.entries) ? record.entries : null;
}

function hasSelectedAncestorFolder(relativePath, selectedFolders) {
    let ancestor = parentFolderPath(relativePath);
    while (ancestor.length > 0) {
        if (selectedFolders.has(ancestor)) {
            return true;
        }
        ancestor = parentFolderPath(ancestor);
    }
    return false;
}

function normalizeSafeVaultRelativePath(rawPath) {
    if (typeof rawPath !== "string") {
        return null;
    }
    const trimmed = rawPath.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_PATH_CHARS ||
        FORBIDDEN_CONTROL_PATH_PATTERN.test(trimmed)
    ) {
        return null;
    }
    const normalized = trimmed.replace(BACKSLASH_PATTERN, "/");
    if (normalized.startsWith("/") || normalized.endsWith("/")) {
        return null;
    }
    const segments = normalized.split("/");
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return null;
        }
    }
    return normalized;
}

function parseDroppedSystemEntry(item) {
    if (typeof item === "string") {
        const trimmed = item.trim();
        if (
            trimmed.length === 0 ||
            trimmed.length > MAX_PATH_CHARS ||
            FORBIDDEN_CONTROL_PATH_PATTERN.test(trimmed)
        ) {
            return null;
        }
        return {
            isDir: false,
            name: extractBaseName(trimmed),
            path: trimmed,
        };
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    const trimmed = typeof record.path === "string" ? record.path.trim() : "";
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_PATH_CHARS ||
        FORBIDDEN_CONTROL_PATH_PATTERN.test(trimmed)
    ) {
        return null;
    }
    const name =
        typeof record.name === "string" && record.name.trim().length > 0
            ? record.name.trim()
            : extractBaseName(trimmed);
    return {
        isDir: Boolean(record.isDir || record.kind === "folder"),
        name,
        path: trimmed,
    };
}

function parseDroppedVaultEntry(item) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    const relativePath = normalizeSafeVaultRelativePath(record.relativePath ?? record.path);
    if (relativePath === null) {
        return null;
    }
    const kind =
        record.kind === "folder" || record.isDir === true
            ? /** @type {"folder"} */ ("folder")
            : /** @type {"file"} */ ("file");
    const displayName =
        typeof record.displayName === "string" && record.displayName.trim().length > 0
            ? record.displayName.trim()
            : typeof record.name === "string" && record.name.trim().length > 0
              ? record.name.trim()
              : extractBaseName(relativePath);
    const rawEntityId = typeof record.entityId === "string" ? record.entityId.trim() : "";
    const entityId =
        rawEntityId.length > 0 && rawEntityId.length <= MAX_ENTITY_ID_CHARS ? rawEntityId : null;
    return {
        displayName,
        entityId,
        kind,
        relativePath,
    };
}

function resolveTransferRepresentation(transfer, targetType) {
    if (transfer === null || transfer === undefined) {
        return null;
    }
    if (Array.isArray(transfer)) {
        return transfer;
    }
    if (typeof transfer !== "object") {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (transfer);
    const dataByType =
        record.dataByType !== null &&
        typeof record.dataByType === "object" &&
        !Array.isArray(record.dataByType)
            ? /** @type {Record<string, unknown>} */ (record.dataByType)
            : null;
    if (dataByType !== null && Object.hasOwn(dataByType, targetType)) {
        return dataByType[targetType];
    }
    const types = Array.isArray(record.types) ? record.types : null;
    if (types !== null && !types.includes(targetType)) {
        return null;
    }
    if ("payload" in record) {
        const inner = record.payload;
        if (inner !== null && typeof inner === "object" && !Array.isArray(inner)) {
            const innerRecord = /** @type {Record<string, unknown>} */ (inner);
            if (Object.hasOwn(innerRecord, targetType)) {
                return innerRecord[targetType];
            }
        }
        return inner;
    }
    if (Object.hasOwn(record, targetType)) {
        return record[targetType];
    }
    return record;
}
