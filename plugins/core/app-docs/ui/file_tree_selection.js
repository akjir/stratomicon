// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free multi-selection state helpers, visible-order traversal, descendant pruning,
 * and compact drag-metadata builders for the `app-docs` Left Files tree.
 */

import { MAX_DROP_ENTRIES } from "./file_tree_drop_model.js";
import {
    extractVaultFileName,
    normalizeVaultRelativePath,
    parentFolderPath,
    splitFileNameStemExtension,
} from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").VaultTreeFileEntry} VaultTreeFileEntry
 * @typedef {import("./workspace_types.js").VaultTreeFolder} VaultTreeFolder
 * @typedef {import("./workspace_types.js").VaultTreeRoot} VaultTreeRoot
 */

/**
 * @typedef {{
 *   displayName?: string,
 *   entityId?: string | null,
 *   kind: "file" | "folder",
 *   relativePath: string,
 * }} TreeSelectionEntry
 */

/**
 * @typedef {{
 *   count: number,
 *   folderPaths: Array<string>,
 *   hasFiles: boolean,
 *   hasFolders: boolean,
 *   truncated: boolean,
 *   uniqueParentFolders: Array<string>,
 * }} CompactTreeDragMeta
 */

export const DEFAULT_VISIBLE_FILES_PER_FOLDER = 100;
const FILE_KEY_PREFIX = "file:";
const FOLDER_KEY_PREFIX = "folder:";
const MAX_COMPACT_META_CHARS = 8_000;
const MAX_COMPACT_META_PATHS = 128;
export const MAX_TRANSFER_DRAG_ENTRIES = MAX_DROP_ENTRIES;

/**
 * Applies a standard `Click`, `Shift+Click`, `Ctrl/Cmd+Click`, or `Ctrl/Cmd+Shift+Click` transition
 * to `selectionState` over ordered `visibleKeys`.
 * @param {UiSelectionState} selectionState Mutable per-pane tree selection state.
 * @param {ReadonlyArray<string>} visibleKeys Ordered currently visible selectable item keys.
 * @param {string} targetKey Clicked item key (`"file:<path>"` or `"folder:<path>"`).
 * @param {{ range?: boolean, toggle?: boolean }} modifiers Click modifier flags.
 * @param {StratomiconUiApi["selection"] | null | undefined} [selectionApi] Optional UI kit selection engine.
 * @param {string | null} [fallbackAnchorKey] Optional active file key used when `Shift+Click` starts without an anchor.
 */
export function applyTreeSelectionClick(
    selectionState,
    visibleKeys,
    targetKey,
    modifiers = {},
    selectionApi = null,
    fallbackAnchorKey = null
) {
    if (!selectionState || typeof targetKey !== "string" || targetKey.length === 0) {
        return;
    }
    const isRange = Boolean(modifiers?.range);
    const isToggle = Boolean(modifiers?.toggle);
    if (isRange) {
        if (
            (selectionState.anchorId === null || !visibleKeys.includes(selectionState.anchorId)) &&
            typeof fallbackAnchorKey === "string" &&
            fallbackAnchorKey.length > 0 &&
            visibleKeys.includes(fallbackAnchorKey)
        ) {
            selectionState.anchorId = fallbackAnchorKey;
        }
        applySelectRange(selectionState, visibleKeys, targetKey, isToggle, selectionApi);
        return;
    }
    if (isToggle) {
        applyToggleItem(selectionState, targetKey, selectionApi);
        return;
    }
    const parsed = parseTreeSelectionKey(targetKey);
    if (parsed?.kind === "folder") {
        clearTreeSelection(selectionState, selectionApi, { keepCursor: false });
        return;
    }
    applySelectSingle(selectionState, targetKey, selectionApi);
}

/**
 * Builds bounded, deduplicated `samePluginMeta` for Shell cross-window hover validation
 * so large multi-selections remain well below `MAX_TRANSFER_SAME_PLUGIN_META_BYTES`.
 * @param {ReadonlyArray<TreeSelectionEntry>} entries Effective dragged entries.
 * @returns {CompactTreeDragMeta}
 */
export function buildCompactDragTransferMeta(entries) {
    /** @type {Array<string>} */
    const folderPaths = [];
    /** @type {Set<string>} */
    const seenFolders = new Set();
    /** @type {Array<string>} */
    const uniqueParentFolders = [];
    /** @type {Set<string>} */
    const seenParents = new Set();
    let hasFiles = false;
    let hasFolders = false;
    let totalChars = 0;
    let truncated = false;

    for (const entry of entries ?? []) {
        if (!entry || typeof entry.relativePath !== "string") {
            continue;
        }
        const normalized = normalizeVaultRelativePath(entry.relativePath);
        if (normalized.length === 0) {
            continue;
        }
        if (entry.kind === "folder") {
            hasFolders = true;
            if (!seenFolders.has(normalized)) {
                if (
                    folderPaths.length < MAX_COMPACT_META_PATHS &&
                    totalChars + normalized.length <= MAX_COMPACT_META_CHARS
                ) {
                    seenFolders.add(normalized);
                    folderPaths.push(normalized);
                    totalChars += normalized.length;
                } else {
                    truncated = true;
                }
            }
        } else {
            hasFiles = true;
        }
        const parent = parentFolderPath(normalized);
        if (!seenParents.has(parent)) {
            if (
                uniqueParentFolders.length < MAX_COMPACT_META_PATHS &&
                totalChars + parent.length <= MAX_COMPACT_META_CHARS
            ) {
                seenParents.add(parent);
                uniqueParentFolders.push(parent);
                totalChars += parent.length;
            } else {
                truncated = true;
            }
        }
    }

    return {
        count: Array.isArray(entries) ? entries.length : 0,
        folderPaths,
        hasFiles,
        hasFolders,
        truncated,
        uniqueParentFolders,
    };
}

/**
 * Clears all selected tree keys from `selectionState`.
 * @param {UiSelectionState | null | undefined} selectionState Mutable per-pane tree selection state.
 * @param {StratomiconUiApi["selection"] | null | undefined} [selectionApi] Optional UI kit selection engine.
 * @param {{ keepCursor?: boolean }} [options] Optional cursor preservation flag.
 */
export function clearTreeSelection(selectionState, selectionApi = null, options = {}) {
    if (!selectionState) {
        return;
    }
    if (typeof selectionApi?.clearSelection === "function") {
        selectionApi.clearSelection(selectionState, options);
        return;
    }
    selectionState.selectedIds.clear();
    selectionState.anchorId = null;
    if (!options?.keepCursor) {
        selectionState.cursorId = null;
    }
}

/**
 * Collects every existing folder and file selection key in `tree` for fast reconciliation.
 * @param {VaultTreeRoot | null | undefined} tree Root vault file tree.
 * @returns {Set<string>}
 */
export function collectExistingTreeItemKeys(tree) {
    /** @type {Set<string>} */
    const keys = new Set();
    if (!tree) {
        return keys;
    }
    /** @type {Array<VaultTreeRoot | VaultTreeFolder>} */
    const stack = [tree];
    while (stack.length > 0) {
        const node = stack.pop();
        for (const folder of node.folders ?? []) {
            const folderKey = encodeTreeSelectionKey("folder", folder.path);
            if (folderKey !== null) {
                keys.add(folderKey);
            }
            stack.push(folder);
        }
        for (const fileEntry of node.files ?? []) {
            const fileKey = encodeTreeSelectionKey("file", fileEntry.relativePath);
            if (fileKey !== null) {
                keys.add(fileKey);
            }
        }
    }
    return keys;
}

/**
 * Collects currently visible selectable item keys in exact rendered top-to-bottom tree order,
 * respecting `expandedFolders` and per-folder leaf pagination limits.
 * @param {VaultTreeRoot | null | undefined} tree Root vault file tree.
 * @param {Set<string> | null | undefined} expandedFolders Expanded folder paths.
 * @param {{ maxVisibleFilesPerFolder?: number, visibleFileLimits?: Map<string, number> | null }} [options] Optional pagination bounds.
 * @returns {Array<string>}
 */
export function collectVisibleTreeItemKeys(tree, expandedFolders, options = {}) {
    /** @type {Array<string>} */
    const keys = [];
    if (!tree) {
        return keys;
    }
    const pageSize =
        Number.isSafeInteger(options?.maxVisibleFilesPerFolder) &&
        /** @type {number} */ (options.maxVisibleFilesPerFolder) > 0
            ? /** @type {number} */ (options.maxVisibleFilesPerFolder)
            : DEFAULT_VISIBLE_FILES_PER_FOLDER;
    const visibleFileLimits = options?.visibleFileLimits ?? null;
    appendVisibleTreeKeys(tree, "", expandedFolders ?? null, pageSize, visibleFileLimits, keys);
    return keys;
}

/**
 * Creates a fresh monomorphic tree selection state object.
 * @param {StratomiconUiApi["selection"] | null | undefined} [selectionApi] Optional UI kit selection engine.
 * @returns {UiSelectionState}
 */
export function createTreeSelectionState(selectionApi = null) {
    if (typeof selectionApi?.createSelectionState === "function") {
        return selectionApi.createSelectionState();
    }
    return {
        anchorId: null,
        cursorId: null,
        selectedIds: new Set(),
    };
}

/**
 * Encodes a typed selection key (`"folder:<path>"` or `"file:<path>"`), returning `null` for empty paths.
 * @param {"file" | "folder"} kind Tree row item kind.
 * @param {string | null | undefined} relativePath Vault-relative file or folder path.
 * @returns {string | null}
 */
export function encodeTreeSelectionKey(kind, relativePath) {
    const normalized = normalizeVaultRelativePath(relativePath);
    if (normalized.length === 0) {
        return null;
    }
    return kind === "folder"
        ? `${FOLDER_KEY_PREFIX}${normalized}`
        : `${FILE_KEY_PREFIX}${normalized}`;
}

/**
 * Moves the selection cursor across `visibleKeys` by `delta` (`Shift` extends contiguous range).
 * @param {UiSelectionState} selectionState Mutable per-pane selection state.
 * @param {ReadonlyArray<string>} visibleKeys Ordered visible selectable item keys.
 * @param {number} delta Index offset (or large signed number for Home/End).
 * @param {{ extend?: boolean, preserveSelection?: boolean }} [options] Keyboard modifier flags.
 * @param {StratomiconUiApi["selection"] | null | undefined} [selectionApi] Optional UI kit selection engine.
 * @param {string | null} [fallbackCursorKey] Optional focused button key when cursor is unset.
 * @returns {string | null}
 */
export function moveTreeSelectionCursor(
    selectionState,
    visibleKeys,
    delta,
    options = {},
    selectionApi = null,
    fallbackCursorKey = null
) {
    if (!selectionState || visibleKeys.length === 0) {
        return null;
    }
    if (
        (selectionState.cursorId === null || !visibleKeys.includes(selectionState.cursorId)) &&
        typeof fallbackCursorKey === "string" &&
        fallbackCursorKey.length > 0 &&
        visibleKeys.includes(fallbackCursorKey)
    ) {
        selectionState.cursorId = fallbackCursorKey;
        if (selectionState.anchorId === null) {
            selectionState.anchorId = fallbackCursorKey;
        }
    }
    if (typeof selectionApi?.moveCursor === "function") {
        return selectionApi.moveCursor(selectionState, visibleKeys, delta, options);
    }
    const currentIndex =
        selectionState.cursorId !== null ? visibleKeys.indexOf(selectionState.cursorId) : -1;
    const step = Math.trunc(delta);
    const rawTarget =
        currentIndex < 0 ? (step >= 0 ? 0 : visibleKeys.length - 1) : currentIndex + step;
    const targetIndex = Math.max(0, Math.min(visibleKeys.length - 1, rawTarget));
    const targetKey = visibleKeys[targetIndex];
    if (options?.extend) {
        if (selectionState.anchorId === null && currentIndex >= 0) {
            selectionState.anchorId = visibleKeys[currentIndex];
        }
        applySelectRange(selectionState, visibleKeys, targetKey, false, null);
        return targetKey;
    }
    if (options?.preserveSelection) {
        selectionState.cursorId = targetKey;
        if (selectionState.anchorId === null) {
            selectionState.anchorId = targetKey;
        }
        return targetKey;
    }
    applySelectSingle(selectionState, targetKey, null);
    return targetKey;
}

/**
 * Decodes a typed tree selection key into `{ kind, relativePath }`, or returns `null` if invalid.
 * @param {unknown} rawKey Candidate typed key string.
 * @returns {{ kind: "file" | "folder", relativePath: string } | null}
 */
export function parseTreeSelectionKey(rawKey) {
    if (typeof rawKey !== "string") {
        return null;
    }
    if (rawKey.startsWith(FOLDER_KEY_PREFIX)) {
        const relativePath = normalizeVaultRelativePath(rawKey.slice(FOLDER_KEY_PREFIX.length));
        return relativePath.length > 0 ? { kind: "folder", relativePath } : null;
    }
    if (rawKey.startsWith(FILE_KEY_PREFIX)) {
        const relativePath = normalizeVaultRelativePath(rawKey.slice(FILE_KEY_PREFIX.length));
        return relativePath.length > 0 ? { kind: "file", relativePath } : null;
    }
    return null;
}

/**
 * Deduplicates `entries` and removes any file or subfolder nested beneath a selected ancestor folder
 * in `O(N * depth)` time using a parent-chain lookup against the selected folder set.
 * Preserves input order for all surviving top-level entries.
 * @template {{ kind: "file" | "folder", relativePath: string }} T
 * @param {ReadonlyArray<T>} entries Candidate selected tree entries.
 * @returns {Array<T>}
 */
export function pruneDescendantTreeSelections(entries) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return [];
    }
    /** @type {Set<string>} */
    const selectedFolderSet = new Set();
    /** @type {Array<{ entry: T, normalizedPath: string }>} */
    const normalizedEntries = [];
    /** @type {Set<string>} */
    const seenKeys = new Set();

    for (const entry of entries) {
        if (!entry || typeof entry.relativePath !== "string") {
            continue;
        }
        const normalizedPath = normalizeVaultRelativePath(entry.relativePath);
        if (normalizedPath.length === 0) {
            continue;
        }
        const kind = entry.kind === "folder" ? "folder" : "file";
        const key = `${kind}:${normalizedPath}`;
        if (seenKeys.has(key)) {
            continue;
        }
        seenKeys.add(key);
        normalizedEntries.push({ entry, normalizedPath });
        if (kind === "folder") {
            selectedFolderSet.add(normalizedPath);
        }
    }

    if (selectedFolderSet.size === 0) {
        return normalizedEntries.map((item) => item.entry);
    }

    /** @type {Array<T>} */
    const result = [];
    for (const { entry, normalizedPath } of normalizedEntries) {
        let coveredByAncestor = false;
        let ancestor = parentFolderPath(normalizedPath);
        while (ancestor.length > 0) {
            if (selectedFolderSet.has(ancestor)) {
                coveredByAncestor = true;
                break;
            }
            ancestor = parentFolderPath(ancestor);
        }
        if (!coveredByAncestor) {
            result.push(entry);
        }
    }
    return result;
}

/**
 * Prunes any selected, cursor, or anchor keys located inside a collapsed folder so hidden
 * descendants are never invisibly moved, copied, or deleted.
 * @param {UiSelectionState | null | undefined} selectionState Mutable per-pane selection state.
 * @param {Set<string> | null | undefined} expandedFolders Current expanded folder path set.
 * @returns {boolean} True when selection changed.
 */
export function pruneHiddenSelectionForExpandedFolders(selectionState, expandedFolders) {
    if (
        !selectionState ||
        (selectionState.selectedIds.size === 0 &&
            selectionState.anchorId === null &&
            selectionState.cursorId === null)
    ) {
        return false;
    }
    const expanded = expandedFolders ?? new Set();
    let changed = false;
    for (const key of [...selectionState.selectedIds]) {
        if (!isSelectionKeyAncestryExpanded(key, expanded)) {
            selectionState.selectedIds.delete(key);
            changed = true;
        }
    }
    if (
        selectionState.cursorId !== null &&
        !isSelectionKeyAncestryExpanded(selectionState.cursorId, expanded)
    ) {
        selectionState.cursorId = [...selectionState.selectedIds][0] ?? null;
        changed = true;
    }
    if (
        selectionState.anchorId !== null &&
        !isSelectionKeyAncestryExpanded(selectionState.anchorId, expanded)
    ) {
        selectionState.anchorId = selectionState.cursorId;
        changed = true;
    }
    return changed;
}

/**
 * Prunes selection entries no longer present in `existingKeys`.
 * @param {UiSelectionState | null | undefined} selectionState Mutable per-pane selection state.
 * @param {Set<string>} existingKeys Valid keys currently present in the vault tree.
 * @returns {boolean} True when selection changed.
 */
export function reconcileTreeSelection(selectionState, existingKeys) {
    if (
        !selectionState ||
        (selectionState.selectedIds.size === 0 &&
            selectionState.anchorId === null &&
            selectionState.cursorId === null)
    ) {
        return false;
    }
    let changed = false;
    for (const key of [...selectionState.selectedIds]) {
        if (!existingKeys.has(key)) {
            selectionState.selectedIds.delete(key);
            changed = true;
        }
    }
    if (selectionState.cursorId !== null && !existingKeys.has(selectionState.cursorId)) {
        selectionState.cursorId = [...selectionState.selectedIds][0] ?? null;
        changed = true;
    }
    if (selectionState.anchorId !== null && !existingKeys.has(selectionState.anchorId)) {
        selectionState.anchorId = selectionState.cursorId;
        changed = true;
    }
    return changed;
}

/**
 * Returns the shared parent folder path if all entries live in the exact same parent folder,
 * or empty string (`""`) otherwise.
 * @param {ReadonlyArray<{ relativePath: string }>} entries Selected entries.
 * @returns {string}
 */
export function resolveCommonParentFolder(entries) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return "";
    }
    const firstParent = parentFolderPath(entries[0]?.relativePath ?? "");
    for (let index = 1; index < entries.length; index += 1) {
        if (parentFolderPath(entries[index]?.relativePath ?? "") !== firstParent) {
            return "";
        }
    }
    return firstParent;
}

/**
 * Resolves ordered metadata entries (`displayName`, `entityId`, `kind`, `relativePath`) for all
 * currently selected keys in `selectionState`.
 * @param {UiSelectionState | null | undefined} selectionState Per-pane selection state.
 * @param {import("./workspace_types.js").AppBaseState} state Shared app-docs catalog state.
 * @param {ReadonlyArray<string> | null} [visibleKeys] Optional display-order key list.
 * @returns {Array<{ displayName: string, entityId: string | null, kind: "file" | "folder", relativePath: string }>}
 */
export function resolveSelectedTreeEntries(selectionState, state, visibleKeys = null) {
    if (!selectionState || selectionState.selectedIds.size === 0) {
        return [];
    }
    const orderedKeys = Array.isArray(visibleKeys)
        ? visibleKeys.filter((key) => selectionState.selectedIds.has(key))
        : Array.from(selectionState.selectedIds);
    /** @type {Array<{ displayName: string, entityId: string | null, kind: "file" | "folder", relativePath: string }>} */
    const entries = [];
    for (const key of orderedKeys) {
        const parsed = parseTreeSelectionKey(key);
        if (parsed === null) {
            continue;
        }
        if (parsed.kind === "folder") {
            entries.push({
                displayName: extractVaultFileName(parsed.relativePath) || parsed.relativePath,
                entityId: null,
                kind: "folder",
                relativePath: parsed.relativePath,
            });
            continue;
        }
        const summary = state.entityPathLookup?.get(parsed.relativePath) ?? null;
        if (summary !== null) {
            entries.push({
                displayName: summary.titlePlain || extractVaultFileName(parsed.relativePath),
                entityId: summary.id,
                kind: "file",
                relativePath: parsed.relativePath,
            });
            continue;
        }
        const fileName = extractVaultFileName(parsed.relativePath);
        const { displayName } = splitFileNameStemExtension(fileName);
        entries.push({
            displayName: displayName || fileName || parsed.relativePath,
            entityId: null,
            kind: "file",
            relativePath: parsed.relativePath,
        });
    }
    return entries;
}

/**
 * Selects every key in `visibleKeys` (`Ctrl+A`).
 * @param {UiSelectionState} selectionState Mutable per-pane selection state.
 * @param {ReadonlyArray<string>} visibleKeys Ordered visible selectable item keys.
 * @param {StratomiconUiApi["selection"] | null | undefined} [selectionApi] Optional UI kit selection engine.
 */
export function selectAllVisibleTreeItems(selectionState, visibleKeys, selectionApi = null) {
    if (!selectionState) {
        return;
    }
    if (typeof selectionApi?.selectAll === "function") {
        selectionApi.selectAll(selectionState, visibleKeys);
        return;
    }
    selectionState.selectedIds.clear();
    for (const key of visibleKeys) {
        selectionState.selectedIds.add(key);
    }
    if (visibleKeys.length === 0) {
        selectionState.anchorId = null;
        selectionState.cursorId = null;
        return;
    }
    if (selectionState.anchorId === null || !selectionState.selectedIds.has(selectionState.anchorId)) {
        selectionState.anchorId = visibleKeys[0];
    }
    if (selectionState.cursorId === null || !selectionState.selectedIds.has(selectionState.cursorId)) {
        selectionState.cursorId = visibleKeys[visibleKeys.length - 1];
    }
}

/**
 * Recursively appends visible folder and bounded leaf-file keys in visual DOM order.
 * @param {VaultTreeRoot | VaultTreeFolder} treeNode Current folder or root node.
 * @param {string} folderPath Relative folder path (`""` for vault root).
 * @param {Set<string> | null} expandedFolders Expanded folder paths.
 * @param {number} pageSize Default per-folder leaf file page size.
 * @param {Map<string, number> | null} visibleFileLimits Optional per-folder expanded page limits.
 * @param {Array<string>} output Accumulator array.
 */
function appendVisibleTreeKeys(
    treeNode,
    folderPath,
    expandedFolders,
    pageSize,
    visibleFileLimits,
    output
) {
    for (const folder of treeNode.folders ?? []) {
        const folderKey = encodeTreeSelectionKey("folder", folder.path);
        if (folderKey !== null) {
            output.push(folderKey);
        }
        if (expandedFolders?.has(folder.path)) {
            appendVisibleTreeKeys(
                folder,
                folder.path,
                expandedFolders,
                pageSize,
                visibleFileLimits,
                output
            );
        }
    }
    const files = treeNode.files ?? [];
    const limit = visibleFileLimits?.get(folderPath) ?? pageSize;
    const renderCount = Math.min(files.length, limit);
    for (let index = 0; index < renderCount; index += 1) {
        const fileKey = encodeTreeSelectionKey("file", files[index].relativePath);
        if (fileKey !== null) {
            output.push(fileKey);
        }
    }
}

function applySelectRange(selectionState, visibleKeys, targetKey, additive, selectionApi) {
    if (typeof selectionApi?.selectRange === "function") {
        selectionApi.selectRange(selectionState, visibleKeys, targetKey, additive);
        return;
    }
    const targetIndex = visibleKeys.indexOf(targetKey);
    if (targetIndex < 0) {
        return;
    }
    const anchorIndex =
        selectionState.anchorId !== null ? visibleKeys.indexOf(selectionState.anchorId) : -1;
    const startIndex = anchorIndex >= 0 ? anchorIndex : targetIndex;
    const from = Math.min(startIndex, targetIndex);
    const to = Math.max(startIndex, targetIndex);
    if (!additive) {
        selectionState.selectedIds.clear();
    }
    for (let index = from; index <= to; index += 1) {
        selectionState.selectedIds.add(visibleKeys[index]);
    }
    selectionState.anchorId = visibleKeys[startIndex];
    selectionState.cursorId = targetKey;
}

function applySelectSingle(selectionState, targetKey, selectionApi) {
    if (typeof selectionApi?.selectSingle === "function") {
        selectionApi.selectSingle(selectionState, targetKey);
        return;
    }
    selectionState.selectedIds.clear();
    selectionState.selectedIds.add(targetKey);
    selectionState.anchorId = targetKey;
    selectionState.cursorId = targetKey;
}

function applyToggleItem(selectionState, targetKey, selectionApi) {
    if (typeof selectionApi?.toggleItem === "function") {
        selectionApi.toggleItem(selectionState, targetKey);
        return;
    }
    if (selectionState.selectedIds.has(targetKey)) {
        selectionState.selectedIds.delete(targetKey);
    } else {
        selectionState.selectedIds.add(targetKey);
    }
    selectionState.anchorId = targetKey;
    selectionState.cursorId = targetKey;
}

/**
 * Returns true when every ancestor folder above `key` is currently expanded in `expandedFolders`.
 * Root-level folders and root-level files have no ancestor folders and are always visible.
 * @param {string} key Typed tree selection key.
 * @param {Set<string>} expandedFolders Expanded folder path set.
 * @returns {boolean}
 */
function isSelectionKeyAncestryExpanded(key, expandedFolders) {
    const parsed = parseTreeSelectionKey(key);
    if (parsed === null) {
        return false;
    }
    let ancestor = parentFolderPath(parsed.relativePath);
    while (ancestor.length > 0) {
        if (!expandedFolders.has(ancestor)) {
            return false;
        }
        ancestor = parentFolderPath(ancestor);
    }
    return true;
}
