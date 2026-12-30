// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free hierarchical vault file tree builder, path allocation, and folder-prefix remap helpers.
 */

import {
    collectAncestorFolders,
    normalizeVaultRelativePath,
    parentFolderPath,
    rewriteFolderPrefix,
    splitFileNameStemExtension,
} from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").VaultTreeFileEntry} VaultTreeFileEntry
 * @typedef {import("./workspace_types.js").VaultTreeFolder} VaultTreeFolder
 * @typedef {import("./workspace_types.js").VaultTreeRoot} VaultTreeRoot
 */

export { collectAncestorFolders, parentFolderPath };

const TREE_KEY_COLLATOR = new Intl.Collator();
const TREE_LABEL_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

/**
 * Allocates the next unused `Untitled.nom` (or `Untitled <n>.nom`) path inside `rawFolderPath`.
 * @param {Array<{ relativePath?: string }>} entities Existing indexed vault entities or files.
 * @param {string} [rawFolderPath] Optional target folder path (empty string for vault root).
 * @returns {string}
 */
export function allocateUntitledEntityPath(entities, rawFolderPath = "") {
    const folderPrefix = normalizeVaultRelativePath(rawFolderPath);
    const existingPaths = new Set();
    for (const summary of entities ?? []) {
        const normalized = normalizeVaultRelativePath(summary?.relativePath);
        if (normalized.length > 0) {
            existingPaths.add(normalized.toLowerCase());
        }
    }

    const prefix = folderPrefix.length > 0 ? `${folderPrefix}/` : "";
    let candidate = `${prefix}Untitled.nom`;
    let suffix = 1;
    while (existingPaths.has(candidate.toLowerCase())) {
        candidate = `${prefix}Untitled ${suffix}.nom`;
        suffix += 1;
    }
    return candidate;
}

/**
 * Builds a deterministic sorted hierarchical folder/file tree from indexed entities, disk folders, and non-`.nom` files.
 * @param {Array<EntitySummary>} entities Indexed entity summaries.
 * @param {Array<string>} [folders] Normalized relative folder paths discovered on disk.
 * @param {Array<VaultFileEntry>} [vaultFiles] Optional vault file entries including non-`.nom` files.
 * @returns {VaultTreeRoot}
 */
export function buildVaultFileTree(entities, folders = [], vaultFiles = []) {
    /** @type {VaultTreeRoot} */
    const root = { files: [], folders: [] };
    /** @type {Map<string, VaultTreeFolder>} */
    const folderMap = new Map();

    for (const rawFolderPath of folders ?? []) {
        const normalizedFolder = normalizeVaultRelativePath(rawFolderPath);
        if (normalizedFolder.length === 0) {
            continue;
        }
        ensureFolderChain(root, normalizedFolder.split("/"), folderMap);
    }

    /** @type {Set<string>} */
    const indexedNomPaths = new Set();
    for (const summary of entities ?? []) {
        const normalizedPath = normalizeVaultRelativePath(summary.relativePath);
        if (normalizedPath.length > 0) {
            indexedNomPaths.add(normalizedPath);
        }
        const segments = normalizedPath.length > 0 ? normalizedPath.split("/") : [];
        const folderSegments = segments.slice(0, Math.max(0, segments.length - 1));
        const parentNode = ensureFolderChain(root, folderSegments, folderMap);
        parentNode.files.push(summary);
    }

    for (const fileEntry of vaultFiles ?? []) {
        if (!fileEntry || fileEntry.isSidecar) {
            continue;
        }
        const normalizedPath = normalizeVaultRelativePath(fileEntry.relativePath);
        if (normalizedPath.length === 0) {
            continue;
        }
        const isInvalidNom = Boolean(fileEntry.isNom) && !fileEntry.entityId;
        if (fileEntry.isNom && (!isInvalidNom || indexedNomPaths.has(normalizedPath))) {
            continue;
        }
        const segments = normalizedPath.split("/");
        const folderSegments = segments.slice(0, Math.max(0, segments.length - 1));
        const parentNode = ensureFolderChain(root, folderSegments, folderMap);
        const fileName = fileEntry.fileName || segments[segments.length - 1];
        const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
        parentNode.files.push({
            displayName,
            extension: isInvalidNom ? "ERR" : extractExtensionBadge(fileName),
            extensionSuffix,
            fileName,
            isInvalidNom,
            isVaultFile: true,
            relativePath: normalizedPath,
            sizeBytes: Number.isFinite(fileEntry.sizeBytes) ? fileEntry.sizeBytes : 0,
        });
    }

    sortTreeNode(root);
    return root;
}

/**
 * Collects every folder path inside a vault file tree in depth-first pre-order.
 * @param {VaultTreeRoot} tree Root file tree node.
 * @returns {Array<string>}
 */
export function collectFolderPaths(tree) {
    const paths = [];
    const stack = [...(tree?.folders ?? [])].reverse();
    while (stack.length > 0) {
        const folder = stack.pop();
        paths.push(folder.path);
        pushReversedFolders(stack, folder.folders ?? []);
    }
    return paths;
}

/**
 * Remaps collapsed folder paths in `collapsedFolders` matching `oldFolderPath` or nested beneath it.
 * @param {Set<string>} collapsedFolders Mutable set of collapsed folder paths.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @returns {boolean}
 */
export function remapCollapsedFoldersForRename(collapsedFolders, oldFolderPath, newFolderPath) {
    const normalizedOld = normalizeVaultRelativePath(oldFolderPath);
    const normalizedNew = normalizeVaultRelativePath(newFolderPath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    const nextEntries = [];
    let changed = false;
    for (const folderPath of collapsedFolders) {
        const rewritten = rewriteFolderPrefix(folderPath, normalizedOld, normalizedNew);
        if (rewritten !== null) {
            nextEntries.push(rewritten);
            changed = true;
        } else {
            nextEntries.push(folderPath);
        }
    }
    if (changed) {
        collapsedFolders.clear();
        for (const folderPath of nextEntries) {
            collapsedFolders.add(folderPath);
        }
    }
    return changed;
}

/**
 * Appends child folders onto the sort traversal queue.
 * @param {Array<VaultTreeRoot | VaultTreeFolder>} pending Pending traversal queue.
 * @param {Array<VaultTreeFolder>} folders Child folders to enqueue.
 */
function enqueueSortFolders(pending, folders) {
    for (const childFolder of folders) {
        pending.push(childFolder);
    }
}

/**
 * Ensures every nested folder along `folderSegments` exists in `root` and returns the deepest folder node.
 * @param {VaultTreeRoot} root Tree root node.
 * @param {Array<string>} folderSegments Ordered folder path segments.
 * @param {Map<string, VaultTreeFolder>} folderMap Lookup map of full folder path to node.
 * @returns {VaultTreeRoot | VaultTreeFolder}
 */
function ensureFolderChain(root, folderSegments, folderMap) {
    /** @type {VaultTreeRoot | VaultTreeFolder} */
    let parentNode = root;
    let accumulatedPath = "";

    for (const segment of folderSegments) {
        accumulatedPath = accumulatedPath.length === 0 ? segment : `${accumulatedPath}/${segment}`;
        let folderNode = folderMap.get(accumulatedPath) ?? null;
        if (folderNode === null) {
            folderNode = {
                files: [],
                folders: [],
                name: segment,
                path: accumulatedPath,
            };
            folderMap.set(accumulatedPath, folderNode);
            parentNode.folders.push(folderNode);
        }
        parentNode = folderNode;
    }
    return parentNode;
}

/**
 * Extracts a short uppercase extension badge (for example `PDF` or `TXT`) from a file name.
 * @param {string} fileName Base file name.
 * @returns {string}
 */
function extractExtensionBadge(fileName) {
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex + 1 >= fileName.length) {
        return "FILE";
    }
    return fileName.slice(dotIndex + 1, dotIndex + 6).toUpperCase();
}

/**
 * Pushes child folders onto a DFS traversal stack in reverse order.
 * @param {Array<VaultTreeFolder>} stack Mutable DFS folder stack.
 * @param {Array<VaultTreeFolder>} childFolders Child folder array.
 */
function pushReversedFolders(stack, childFolders) {
    for (let index = childFolders.length - 1; index >= 0; index -= 1) {
        stack.push(childFolders[index]);
    }
}

/**
 * Recursively sorts folders and files alphabetically within a vault file tree node.
 * @param {VaultTreeRoot} rootNode Root tree node.
 */
function sortTreeNode(rootNode) {
    /** @type {Array<VaultTreeRoot | VaultTreeFolder>} */
    const pending = [rootNode];
    while (pending.length > 0) {
        const node = pending.pop();
        node.folders.sort((left, right) => TREE_LABEL_COLLATOR.compare(left.name, right.name));
        node.files.sort((left, right) => {
            const leftLabel =
                ("titlePlain" in left && left.titlePlain) ||
                ("displayName" in left && left.displayName) ||
                ("fileName" in left && left.fileName) ||
                ("id" in left && left.id) ||
                left.relativePath;
            const rightLabel =
                ("titlePlain" in right && right.titlePlain) ||
                ("displayName" in right && right.displayName) ||
                ("fileName" in right && right.fileName) ||
                ("id" in right && right.id) ||
                right.relativePath;
            const labelOrder = TREE_LABEL_COLLATOR.compare(leftLabel, rightLabel);
            if (labelOrder !== 0) {
                return labelOrder;
            }
            const leftKey = "id" in left && left.id ? left.id : left.relativePath;
            const rightKey = "id" in right && right.id ? right.id : right.relativePath;
            return TREE_KEY_COLLATOR.compare(String(leftKey), String(rightKey));
        });
        enqueueSortFolders(pending, node.folders);
    }
}
