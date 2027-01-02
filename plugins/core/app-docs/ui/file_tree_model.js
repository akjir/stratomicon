// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free hierarchical vault file tree builder, path allocation, and expanded-folder helpers.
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
        if (normalizedFolder.length === 0 || folderMap.has(normalizedFolder)) {
            continue;
        }
        ensureFolderChain(root, normalizedFolder.split("/"), folderMap);
    }

    const hasVaultFiles = Array.isArray(vaultFiles) && vaultFiles.length > 0;
    /** @type {Set<string> | null} */
    const indexedNomPaths = hasVaultFiles ? new Set() : null;
    for (const summary of entities ?? []) {
        const normalizedPath = normalizeVaultRelativePath(summary.relativePath);
        if (indexedNomPaths !== null && normalizedPath.length > 0) {
            indexedNomPaths.add(normalizedPath);
        }
        const parentNode = resolveParentFolderNode(root, normalizedPath, folderMap);
        parentNode.files.push(summary);
    }

    if (hasVaultFiles) {
        for (const fileEntry of vaultFiles) {
            if (!fileEntry || fileEntry.isSidecar) {
                continue;
            }
            const normalizedPath = normalizeVaultRelativePath(fileEntry.relativePath);
            if (normalizedPath.length === 0) {
                continue;
            }
            const isInvalidNom = Boolean(fileEntry.isNom) && !fileEntry.entityId;
            if (
                fileEntry.isNom &&
                (!isInvalidNom || (indexedNomPaths !== null && indexedNomPaths.has(normalizedPath)))
            ) {
                continue;
            }
            const parentNode = resolveParentFolderNode(root, normalizedPath, folderMap);
            const lastSlash = normalizedPath.lastIndexOf("/");
            const fileName =
                fileEntry.fileName ||
                (lastSlash === -1 ? normalizedPath : normalizedPath.slice(lastSlash + 1));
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
 * Returns true when `expandedFolders` contains at least one folder currently present in `tree`.
 * Runs in `O(1)` when `expandedFolders` is empty or `tree` has no folders.
 * @param {Set<string> | null | undefined} expandedFolders Expanded folder path set.
 * @param {VaultTreeRoot | null | undefined} tree Root file tree node.
 * @returns {boolean}
 */
export function hasAnyExpandedFolder(expandedFolders, tree) {
    if (!expandedFolders || expandedFolders.size === 0 || !(tree?.folders?.length > 0)) {
        return false;
    }
    for (const folderPath of expandedFolders) {
        if (hasFolderNodeInTree(tree, folderPath)) {
            return true;
        }
    }
    return false;
}

/**
 * Prunes any folder path in `expandedFolders` that no longer exists in `tree` or whose parent
 * folder is not expanded, maintaining the ancestor-closure invariant in `O(E * depth)` time.
 * @param {Set<string> | null | undefined} expandedFolders Mutable expanded-folder set.
 * @param {VaultTreeRoot | null | undefined} tree Root file tree node.
 * @returns {boolean}
 */
export function pruneExpandedFoldersForTree(expandedFolders, tree) {
    if (!expandedFolders || expandedFolders.size === 0) {
        return false;
    }
    if (!(tree?.folders?.length > 0)) {
        expandedFolders.clear();
        return true;
    }
    const ordered = [...expandedFolders].sort(compareFolderPathsShallowFirst);
    /** @type {Set<string>} */
    const surviving = new Set();
    let changed = false;

    for (const rawPath of ordered) {
        const normalized = normalizeVaultRelativePath(rawPath);
        if (normalized !== rawPath) {
            changed = true;
        }
        if (normalized.length === 0) {
            changed = true;
            continue;
        }
        const parent = parentFolderPath(normalized);
        if (
            (parent.length > 0 && !surviving.has(parent)) ||
            !hasFolderNodeInTree(tree, normalized)
        ) {
            changed = true;
            continue;
        }
        surviving.add(normalized);
    }

    if (changed || surviving.size !== expandedFolders.size) {
        expandedFolders.clear();
        for (const folderPath of surviving) {
            expandedFolders.add(folderPath);
        }
        return true;
    }
    return false;
}

/**
 * Remaps expanded folder paths in `expandedFolders` matching `oldFolderPath` or nested beneath it.
 * @param {Set<string>} expandedFolders Mutable set of expanded folder paths.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @returns {boolean}
 */
export function remapExpandedFoldersForRename(expandedFolders, oldFolderPath, newFolderPath) {
    const normalizedOld = normalizeVaultRelativePath(oldFolderPath);
    const normalizedNew = normalizeVaultRelativePath(newFolderPath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    const nextEntries = [];
    let changed = false;
    for (const folderPath of expandedFolders) {
        const rewritten = rewriteFolderPrefix(folderPath, normalizedOld, normalizedNew);
        if (rewritten !== null) {
            nextEntries.push(rewritten);
            changed = true;
        } else {
            nextEntries.push(folderPath);
        }
    }
    if (changed) {
        expandedFolders.clear();
        for (const folderPath of nextEntries) {
            expandedFolders.add(folderPath);
        }
    }
    return changed;
}

/**
 * Orders folder paths shallowest-first so parent paths always precede nested descendants.
 * @param {string} left First folder path.
 * @param {string} right Second folder path.
 * @returns {number}
 */
function compareFolderPathsShallowFirst(left, right) {
    const depthDelta = countPathSlashes(left) - countPathSlashes(right);
    if (depthDelta !== 0) {
        return depthDelta;
    }
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Counts `/` separators in `pathText` without allocating an array.
 * @param {string} pathText Normalized relative folder path.
 * @returns {number}
 */
function countPathSlashes(pathText) {
    let count = 0;
    for (let index = 0; index < pathText.length; index += 1) {
        if (pathText.charCodeAt(index) === 47) {
            count += 1;
        }
    }
    return count;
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
 * Returns true when `folderPath` exists inside `tree` by descending path segments without retained index maps.
 * @param {VaultTreeRoot} tree Root file tree node.
 * @param {string} folderPath Normalized relative folder path.
 * @returns {boolean}
 */
function hasFolderNodeInTree(tree, folderPath) {
    const normalized = normalizeVaultRelativePath(folderPath);
    if (normalized.length === 0) {
        return false;
    }
    /** @type {VaultTreeRoot | VaultTreeFolder} */
    let current = tree;
    let startIndex = 0;
    while (startIndex <= normalized.length) {
        const nextSlash = normalized.indexOf("/", startIndex);
        const segment =
            nextSlash === -1
                ? normalized.slice(startIndex)
                : normalized.slice(startIndex, nextSlash);
        const children = current.folders;
        if (!children || children.length === 0) {
            return false;
        }
        /** @type {VaultTreeFolder | null} */
        let matched = null;
        for (let index = 0; index < children.length; index += 1) {
            if (children[index].name === segment) {
                matched = children[index];
                break;
            }
        }
        if (matched === null) {
            return false;
        }
        current = matched;
        if (nextSlash === -1) {
            return true;
        }
        startIndex = nextSlash + 1;
    }
    return false;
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
 * Resolves the parent folder node for `normalizedPath` using a zero-split `folderMap` fast path.
 * @param {VaultTreeRoot} root Tree root node.
 * @param {string} normalizedPath Normalized relative file path.
 * @param {Map<string, VaultTreeFolder>} folderMap Lookup map of full folder path to node.
 * @returns {VaultTreeRoot | VaultTreeFolder}
 */
function resolveParentFolderNode(root, normalizedPath, folderMap) {
    if (normalizedPath.length === 0) {
        return root;
    }
    const lastSlash = normalizedPath.lastIndexOf("/");
    if (lastSlash === -1) {
        return root;
    }
    const folderPath = normalizedPath.slice(0, lastSlash);
    const cached = folderMap.get(folderPath);
    if (cached !== undefined) {
        return cached;
    }
    return ensureFolderChain(root, folderPath.split("/"), folderMap);
}

/**
 * Resolves the deterministic tie-breaker sort key for one file tree entry.
 * @param {VaultTreeFileEntry} entry Entity summary or vault file entry.
 * @returns {string}
 */
function resolveTreeFileSortKey(entry) {
    if ("isVaultFile" in entry && entry.isVaultFile) {
        return entry.relativePath;
    }
    return /** @type {EntitySummary} */ (entry).id || entry.relativePath;
}

/**
 * Resolves the primary alphabetical sort label for one file tree entry.
 * @param {VaultTreeFileEntry} entry Entity summary or vault file entry.
 * @returns {string}
 */
function resolveTreeFileSortLabel(entry) {
    if ("isVaultFile" in entry && entry.isVaultFile) {
        return entry.displayName || entry.fileName || entry.relativePath;
    }
    const entity = /** @type {EntitySummary} */ (entry);
    return entity.titlePlain || entity.id || entity.relativePath;
}

/**
 * Iteratively sorts folders and files alphabetically within a vault file tree node.
 * @param {VaultTreeRoot} rootNode Root tree node.
 */
function sortTreeNode(rootNode) {
    /** @type {Array<VaultTreeRoot | VaultTreeFolder>} */
    const pending = [rootNode];
    while (pending.length > 0) {
        const node = pending.pop();
        if (node.folders.length > 1) {
            node.folders.sort((left, right) => TREE_LABEL_COLLATOR.compare(left.name, right.name));
        }
        if (node.files.length > 1) {
            node.files.sort((left, right) => {
                const labelOrder = TREE_LABEL_COLLATOR.compare(
                    resolveTreeFileSortLabel(left),
                    resolveTreeFileSortLabel(right)
                );
                if (labelOrder !== 0) {
                    return labelOrder;
                }
                return TREE_KEY_COLLATOR.compare(
                    String(resolveTreeFileSortKey(left)),
                    String(resolveTreeFileSortKey(right))
                );
            });
        }
        enqueueSortFolders(pending, node.folders);
    }
}
