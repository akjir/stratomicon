// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free universal `.xmp` companion sidecar pairing, folder-scoped `isSidecar`
 * reconciliation, and companion move/delete resolution for `app-docs`.
 *
 * Mirrors `stratomicon-library::image_xmp::sidecar` and `stratomicon-core` companion rules so any
 * non-`.xmp` vault file (video, image, audio, PDF, RAW, `.nom`, or arbitrary file) hides its
 * paired `.xmp` sidecar across Documents without flicker or redundant file-tree rebuilds.
 */

import {
    extractVaultFileName,
    normalizeVaultRelativePath,
    parentFolderPath,
    splitFileNameStemExtension,
} from "./workspace_helpers.js";

/**
 * @typedef {{
 *   exactPaths: Set<string>,
 *   lowerPathCounts: Map<string, number>,
 *   stemCounts: Map<string, number>,
 * }} FolderSiblingIndex
 */

/**
 * Resolves companion `.xmp` moves paired with moving `oldHostPath` to `newHostPath`.
 * Call before mutating `oldHostPath` in `vaultFiles` so source-folder ambiguity checks see siblings.
 * @param {Array<VaultFileEntry>} vaultFiles Current vault file catalog entries.
 * @param {Array<EntitySummary>} allEntities Current indexed entity summaries.
 * @param {string} oldHostPath Normalized source host relative path.
 * @param {string} newHostPath Normalized destination host relative path.
 * @returns {Array<{ nextPath: string, oldPath: string }>}
 */
export function collectFolderCompanionSidecarMoves(vaultFiles, allEntities, oldHostPath, newHostPath) {
    if (
        oldHostPath.length === 0 ||
        newHostPath.length === 0 ||
        oldHostPath === newHostPath ||
        isXmpSidecarPath(oldHostPath) ||
        isXmpSidecarPath(newHostPath)
    ) {
        return [];
    }
    const companions = findCompanionSidecarsForHost(vaultFiles, allEntities, oldHostPath);
    if (companions.length === 0) {
        return [];
    }

    const existingPaths = new Set();
    for (const entry of vaultFiles ?? []) {
        const normalized = normalizeVaultRelativePath(entry?.relativePath);
        if (normalized.length > 0) {
            existingPaths.add(normalized);
        }
    }
    const destinationFolder = parentFolderPath(newHostPath);
    const destinationIndex = buildFolderSiblingIndex(
        vaultFiles,
        allEntities,
        destinationFolder,
        new Set([oldHostPath, newHostPath])
    );
    const destinationFallback = fallbackXmpSidecarPathForFile(newHostPath);
    const destinationStemLower = extractFileStemLower(newHostPath);
    const destinationFallbackUnambiguous =
        destinationFallback !== null &&
        destinationStemLower !== null &&
        !destinationIndex.lowerPathCounts.has(
            joinFolderPath(destinationFolder, destinationStemLower).toLowerCase()
        ) &&
        !destinationIndex.stemCounts.has(destinationStemLower);

    /** @type {Array<{ nextPath: string, oldPath: string }>} */
    const moves = [];
    /** @type {Set<string>} */
    const claimedTargets = new Set();
    for (const companion of companions) {
        const nextPath =
            companion.kind === "preferred"
                ? `${newHostPath}.xmp`
                : destinationFallbackUnambiguous && destinationFallback !== null
                  ? destinationFallback
                  : `${newHostPath}.xmp`;
        if (
            nextPath === companion.relativePath ||
            claimedTargets.has(nextPath) ||
            existingPaths.has(nextPath)
        ) {
            continue;
        }
        claimedTargets.add(nextPath);
        moves.push({ nextPath, oldPath: companion.relativePath });
    }
    return moves;
}

/**
 * Returns vault-relative paths of all companion `.xmp` entries currently paired with `hostPath`.
 * @param {Array<VaultFileEntry>} vaultFiles Current vault file catalog entries.
 * @param {Array<EntitySummary>} allEntities Current indexed entity summaries.
 * @param {string} hostPath Normalized host vault-relative path.
 * @returns {Array<string>}
 */
export function collectFolderCompanionSidecarPaths(vaultFiles, allEntities, hostPath) {
    if (hostPath.length === 0 || isXmpSidecarPath(hostPath)) {
        return [];
    }
    return findCompanionSidecarsForHost(vaultFiles, allEntities, hostPath).map(
        (companion) => companion.relativePath
    );
}

/**
 * Returns the fallback `<stem>.xmp` path for any non-`.xmp` file that has a non-empty stem and
 * extension, or `null` for `.xmp` and extensionless files.
 * @param {string} normalizedPath Normalized vault-relative path.
 * @returns {string | null}
 */
export function fallbackXmpSidecarPathForFile(normalizedPath) {
    if (normalizedPath.length === 0 || isXmpSidecarPath(normalizedPath)) {
        return null;
    }
    const fileName = extractVaultFileName(normalizedPath);
    const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
    if (displayName.length === 0 || extensionSuffix.length === 0) {
        return null;
    }
    return joinFolderPath(parentFolderPath(normalizedPath), `${displayName}.xmp`);
}

/**
 * Returns true when `normalizedPath` ends with `.xmp` (case-insensitive) and has a non-empty stem.
 * @param {string} normalizedPath Normalized vault-relative path.
 * @returns {boolean}
 */
export function isXmpSidecarPath(normalizedPath) {
    if (typeof normalizedPath !== "string" || normalizedPath.length <= 4) {
        return false;
    }
    const fileName = extractVaultFileName(normalizedPath);
    const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
    return displayName.length > 0 && extensionSuffix.toLowerCase() === ".xmp";
}

/**
 * Reconciles `isSidecar` flags for all `.xmp` entries strictly inside `folderPath` against all
 * non-`.xmp` siblings across `vaultFiles` and `allEntities`. Returns `true` when any `.xmp`
 * entry's visibility changed.
 * @param {Array<VaultFileEntry>} vaultFiles Mutable vault file catalog array.
 * @param {Array<EntitySummary>} allEntities Current indexed entity summaries.
 * @param {string} folderPath Normalized folder path (`""` for vault root).
 * @returns {boolean}
 */
export function refreshFolderSidecarFlags(vaultFiles, allEntities, folderPath) {
    if (!Array.isArray(vaultFiles) || vaultFiles.length === 0) {
        return false;
    }
    /** @type {Array<number>} */
    const xmpIndices = [];
    for (let index = 0; index < vaultFiles.length; index += 1) {
        const entry = vaultFiles[index];
        const normalizedPath = normalizeVaultRelativePath(entry?.relativePath);
        if (
            normalizedPath.length > 0 &&
            parentFolderPath(normalizedPath) === folderPath &&
            isXmpSidecarPath(normalizedPath)
        ) {
            xmpIndices.push(index);
        }
    }
    if (xmpIndices.length === 0) {
        return false;
    }

    const siblingIndex = buildFolderSiblingIndex(vaultFiles, allEntities, folderPath, null);
    let visibilityChanged = false;
    for (const index of xmpIndices) {
        const entry = vaultFiles[index];
        const normalizedPath = normalizeVaultRelativePath(entry.relativePath);
        const nextIsSidecar = isXmpPairedWithFolderSiblings(normalizedPath, siblingIndex);
        if (Boolean(entry.isSidecar) !== nextIsSidecar) {
            vaultFiles[index] = {
                ...entry,
                isSidecar: nextIsSidecar,
            };
            visibilityChanged = true;
        }
    }
    return visibilityChanged;
}

/**
 * Computes the updated `sidecarPath` for a `vaultFileTags` entry whose host moved from
 * `oldHostPath` to `newHostPath`.
 * @param {string | null | undefined} oldSidecarPath Previous sidecar path recorded on tag summary.
 * @param {string} oldHostPath Previous normalized host path.
 * @param {string} newHostPath Updated normalized host path.
 * @param {Array<{ nextPath: string, oldPath: string }>} companionMoves Resolved companion moves.
 * @returns {string | null}
 */
export function rewriteMovedSidecarPath(oldSidecarPath, oldHostPath, newHostPath, companionMoves) {
    if (typeof oldSidecarPath !== "string" || oldSidecarPath.length === 0) {
        return null;
    }
    const normalizedOldSidecar = normalizeVaultRelativePath(oldSidecarPath);
    const oldLower = normalizedOldSidecar.toLowerCase();
    for (const move of companionMoves) {
        if (
            move.oldPath === normalizedOldSidecar ||
            move.oldPath.toLowerCase() === oldLower
        ) {
            return move.nextPath;
        }
    }
    if (oldLower === `${oldHostPath}.xmp`.toLowerCase()) {
        return `${newHostPath}.xmp`;
    }
    const oldFallback = fallbackXmpSidecarPathForFile(oldHostPath);
    if (oldFallback !== null && oldLower === oldFallback.toLowerCase()) {
        return fallbackXmpSidecarPathForFile(newHostPath) ?? `${newHostPath}.xmp`;
    }
    return oldSidecarPath;
}

/**
 * Strips the trailing `.xmp` extension when `normalizedPath` is a valid non-chained sidecar path.
 * Returns `null` for non-`.xmp` paths and chained `.xmp.xmp` paths.
 * @param {string} normalizedPath Normalized vault-relative path.
 * @returns {string | null}
 */
export function stripXmpSidecarExtension(normalizedPath) {
    if (!isXmpSidecarPath(normalizedPath)) {
        return null;
    }
    const base = normalizedPath.slice(0, -4);
    if (base.length === 0 || isXmpSidecarPath(base)) {
        return null;
    }
    return base;
}

/**
 * Indexes all non-`.xmp` files strictly inside `folderPath` across `vaultFiles` and `allEntities`.
 * @param {Array<VaultFileEntry>} vaultFiles Current vault file list.
 * @param {Array<EntitySummary>} allEntities Current indexed entity summaries.
 * @param {string} folderPath Target folder path (`""` for vault root).
 * @param {Set<string> | null} excludedPaths Optional normalized paths to ignore.
 * @returns {FolderSiblingIndex}
 */
function buildFolderSiblingIndex(vaultFiles, allEntities, folderPath, excludedPaths) {
    /** @type {Set<string>} */
    const exactPaths = new Set();
    /** @type {Map<string, number>} */
    const lowerPathCounts = new Map();
    /** @type {Map<string, number>} */
    const stemCounts = new Map();

    const recordCandidate = (rawPath) => {
        const normalizedPath = normalizeVaultRelativePath(rawPath);
        if (
            normalizedPath.length === 0 ||
            parentFolderPath(normalizedPath) !== folderPath ||
            isXmpSidecarPath(normalizedPath) ||
            exactPaths.has(normalizedPath)
        ) {
            return;
        }
        if (excludedPaths !== null && excludedPaths.has(normalizedPath)) {
            return;
        }
        exactPaths.add(normalizedPath);
        const lowerPath = normalizedPath.toLowerCase();
        lowerPathCounts.set(lowerPath, (lowerPathCounts.get(lowerPath) ?? 0) + 1);
        const stemLower = extractFileStemLower(normalizedPath);
        if (stemLower !== null) {
            stemCounts.set(stemLower, (stemCounts.get(stemLower) ?? 0) + 1);
        }
    };

    for (const entry of vaultFiles ?? []) {
        recordCandidate(entry?.relativePath);
    }
    for (const summary of allEntities ?? []) {
        recordCandidate(summary?.relativePath);
    }

    return { exactPaths, lowerPathCounts, stemCounts };
}

/**
 * Extracts the lowercased stem of a file with an explicit extension, or `null` when extensionless.
 * @param {string} normalizedPath Normalized vault-relative path.
 * @returns {string | null}
 */
function extractFileStemLower(normalizedPath) {
    const fileName = extractVaultFileName(normalizedPath);
    const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
    if (displayName.length === 0 || extensionSuffix.length === 0) {
        return null;
    }
    return displayName.toLowerCase();
}

/**
 * Locates all companion `.xmp` entries in `parentFolderPath(hostPath)` paired with `hostPath`.
 * @param {Array<VaultFileEntry>} vaultFiles Current vault file catalog entries.
 * @param {Array<EntitySummary>} allEntities Current indexed entity summaries.
 * @param {string} hostPath Normalized host path.
 * @returns {Array<{ kind: "fallback" | "preferred", relativePath: string }>}
 */
function findCompanionSidecarsForHost(vaultFiles, allEntities, hostPath) {
    const folder = parentFolderPath(hostPath);
    const hostLower = hostPath.toLowerCase();
    const fallbackPath = fallbackXmpSidecarPathForFile(hostPath);
    const fallbackLower = fallbackPath !== null ? fallbackPath.toLowerCase() : null;
    const hostStemLower = extractFileStemLower(hostPath);

    /** @type {Array<{ kind: "fallback" | "preferred", relativePath: string }>} */
    const preferred = [];
    /** @type {Array<{ kind: "fallback" | "preferred", relativePath: string }>} */
    const fallback = [];

    for (const entry of vaultFiles ?? []) {
        const entryPath = normalizeVaultRelativePath(entry?.relativePath);
        if (
            entryPath.length === 0 ||
            parentFolderPath(entryPath) !== folder ||
            !isXmpSidecarPath(entryPath)
        ) {
            continue;
        }
        const base = stripXmpSidecarExtension(entryPath);
        if (base === null) {
            continue;
        }
        if (base === hostPath || base.toLowerCase() === hostLower) {
            preferred.push({ kind: "preferred", relativePath: entryPath });
            continue;
        }
        if (fallbackLower !== null && entryPath.toLowerCase() === fallbackLower) {
            fallback.push({ kind: "fallback", relativePath: entryPath });
        }
    }

    if (fallback.length === 0 || hostStemLower === null) {
        return preferred;
    }

    // Confirm fallback `<stem>.xmp` has no competing non-`.xmp` sibling in the source folder.
    const competingIndex = buildFolderSiblingIndex(
        vaultFiles,
        allEntities,
        folder,
        new Set([hostPath])
    );
    const extensionlessPathLower = joinFolderPath(folder, hostStemLower).toLowerCase();
    const isUnambiguous =
        !competingIndex.lowerPathCounts.has(extensionlessPathLower) &&
        !competingIndex.stemCounts.has(hostStemLower);
    return isUnambiguous ? [...preferred, ...fallback] : preferred;
}

/**
 * Evaluates whether `xmpPath` pairs unambiguously with any sibling in `siblingIndex`.
 * @param {string} xmpPath Normalized `.xmp` relative path.
 * @param {FolderSiblingIndex} siblingIndex Folder-local non-`.xmp` sibling index.
 * @returns {boolean}
 */
function isXmpPairedWithFolderSiblings(xmpPath, siblingIndex) {
    const base = stripXmpSidecarExtension(xmpPath);
    if (base === null) {
        return false;
    }
    if (siblingIndex.exactPaths.has(base)) {
        return true;
    }
    const baseLower = base.toLowerCase();
    const lowerCount = siblingIndex.lowerPathCounts.get(baseLower) ?? 0;
    if (lowerCount === 1) {
        return true;
    }
    if (lowerCount > 1) {
        return false;
    }
    const baseNameLower = extractVaultFileName(base).toLowerCase();
    return siblingIndex.stemCounts.get(baseNameLower) === 1;
}

/**
 * Joins a normalized folder path (`""` for vault root) with a child filename segment.
 * @param {string} folderPath Normalized folder path.
 * @param {string} fileName Child file name segment.
 * @returns {string}
 */
function joinFolderPath(folderPath, fileName) {
    return folderPath.length > 0 ? `${folderPath}/${fileName}` : fileName;
}
