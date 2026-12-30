// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free data model, `vault_shared` settings Record codec, hierarchical `group/subgroup` tree
 * builder, and path-rewrite mutators for `app-docs` bookmarks.
 */

import { isPathInsideFolder, normalizeVaultRelativePath, rewriteFolderPrefix } from "./workspace_helpers.js";

export const BOOKMARK_GROUPS_CONFIG_KEY = "bookmark_groups";
export const BOOKMARKS_CONFIG_KEY = "bookmarks";
export const MAX_BOOKMARK_GROUPS = 128;
export const MAX_BOOKMARK_ITEMS = 128;
export const MAX_BOOKMARK_LABEL_LENGTH = 120;
export const MAX_BOOKMARKS_SERIALIZED_BYTES = 48_000;
export const MAX_GROUP_DEPTH = 6;
export const MAX_GROUP_PATH_LENGTH = 128;

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHARS_STRIP_PATTERN = /[\u0000-\u001F\u007F-\u009F]+/g;
const FNV1A_64_MASK = 0xffffffffffffffffn;
const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_SECRET_PATTERN =
    /(?:api_key|apikey|authorization|bearer|credential|passwd|password|private_key|secret|token)/i;
const FORBIDDEN_SEGMENTS = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const RECORD_ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
const UTF8_ENCODER = new TextEncoder();
const VALID_BOOKMARK_KINDS = new Set(["entity", "file", "folder"]);

/**
 * @typedef {"entity" | "file" | "folder"} BookmarkTargetKind
 */

/**
 * @typedef {{
 *   group: string,
 *   kind: BookmarkTargetKind,
 *   label: string | null,
 *   target: string,
 * }} BookmarkItem
 */

/**
 * @typedef {{
 *   groups: Array<string>,
 *   items: Array<BookmarkItem>,
 * }} BookmarksStore
 */

/**
 * @typedef {{
 *   badgeText: string | null,
 *   displayTitle: string,
 *   group: string,
 *   key: string,
 *   kind: BookmarkTargetKind,
 *   label: string | null,
 *   missing: boolean,
 *   relativePath: string | null,
 *   target: string,
 * }} ResolvedBookmarkItem
 */

/**
 * @typedef {{
 *   groups: Array<BookmarkTreeGroup>,
 *   items: Array<ResolvedBookmarkItem>,
 *   name: string,
 *   path: string,
 *   totalItemCount: number,
 * }} BookmarkTreeGroup
 */

/**
 * @typedef {{
 *   groups: Array<BookmarkTreeGroup>,
 *   items: Array<ResolvedBookmarkItem>,
 *   totalItemCount: number,
 * }} BookmarkTreeRoot
 */

/**
 * Builds the canonical unique lookup key for one bookmark target.
 * @param {BookmarkTargetKind} kind Target kind.
 * @param {string} target Normalized target ID or relative path.
 * @returns {string}
 */
export function buildBookmarkItemKey(kind, target) {
    return `${kind}:${target}`;
}

/**
 * Builds a hierarchical collapsible tree of bookmark groups and resolved bookmark leaves
 * filtered optionally by `filterQuery`.
 * @param {BookmarksStore | null | undefined} store Active vault bookmarks store.
 * @param {{ entityLookup: Map<string, EntitySummary>, vaultFiles: Array<VaultFileEntry>, vaultFolders: Array<string> }} catalog Live vault catalog.
 * @param {string} [filterQuery] Optional case-insensitive search substring.
 * @returns {BookmarkTreeRoot}
 */
export function buildBookmarkTree(store, catalog, filterQuery = "") {
    const safeStore = store ?? createEmptyBookmarksStore();
    const fileMap = buildVaultFileLookup(catalog?.vaultFiles);
    const folderSet = buildVaultFolderSet(catalog);
    const entityLookup = catalog?.entityLookup ?? new Map();
    const needle = typeof filterQuery === "string" ? filterQuery.trim().toLowerCase() : "";

    /** @type {BookmarkTreeRoot} */
    const root = { groups: [], items: [], totalItemCount: 0 };
    /** @type {Map<string, BookmarkTreeGroup>} */
    const groupMap = new Map();

    const ensureGroup = (groupPath) => {
        const normalized = normalizeBookmarkGroupPath(groupPath);
        if (normalized.length === 0) {
            return null;
        }
        const existing = groupMap.get(normalized);
        if (existing) {
            return existing;
        }
        const segments = normalized.split("/");
        let currentPath = "";
        /** @type {BookmarkTreeRoot | BookmarkTreeGroup} */
        let parentNode = root;
        /** @type {BookmarkTreeGroup | null} */
        let node = null;
        for (const segment of segments) {
            currentPath = currentPath.length > 0 ? `${currentPath}/${segment}` : segment;
            let child = groupMap.get(currentPath) ?? null;
            if (child === null) {
                child = {
                    groups: [],
                    items: [],
                    name: segment,
                    path: currentPath,
                    totalItemCount: 0,
                };
                groupMap.set(currentPath, child);
                parentNode.groups.push(child);
            }
            parentNode = child;
            node = child;
        }
        return node;
    };

    for (const groupPath of safeStore.groups) {
        ensureGroup(groupPath);
    }

    for (const item of safeStore.items) {
        const resolved = resolveBookmarkItem(item, entityLookup, fileMap, folderSet);
        const targetGroup = item.group.length > 0 ? ensureGroup(item.group) : null;
        if (targetGroup !== null) {
            targetGroup.items.push(resolved);
        } else {
            root.items.push(resolved);
        }
    }

    sortBookmarkTreeNode(root);
    if (needle.length === 0) {
        computeBookmarkCounts(root);
        return root;
    }

    return filterBookmarkTreeNode(root, needle);
}

/**
 * Returns a sorted deduplicated list of all explicit and implied ancestor group paths in `store`.
 * @param {BookmarksStore | null | undefined} store Bookmarks store.
 * @returns {Array<string>}
 */
export function collectBookmarkGroupPaths(store) {
    /** @type {Set<string>} */
    const paths = new Set();
    const addWithAncestors = (rawPath) => {
        const normalized = normalizeBookmarkGroupPath(rawPath);
        if (normalized.length === 0) {
            return;
        }
        const segments = normalized.split("/");
        let current = "";
        for (const segment of segments) {
            current = current.length > 0 ? `${current}/${segment}` : segment;
            paths.add(current);
        }
    };
    for (const groupPath of store?.groups ?? []) {
        addWithAncestors(groupPath);
    }
    for (const item of store?.items ?? []) {
        if (item.group.length > 0) {
            addWithAncestors(item.group);
        }
    }
    return [...paths].sort((left, right) => COLLATOR.compare(left, right));
}

/**
 * Collects all group paths present in a rendered `BookmarkTreeRoot` in pre-order.
 * @param {BookmarkTreeRoot | null | undefined} tree Rendered bookmark tree.
 * @returns {Array<string>}
 */
export function collectBookmarkTreeGroupPaths(tree) {
    /** @type {Array<string>} */
    const paths = [];
    const stack = [...(tree?.groups ?? [])].reverse();
    while (stack.length > 0) {
        const group = stack.pop();
        if (!group) {
            continue;
        }
        paths.push(group.path);
        for (let index = group.groups.length - 1; index >= 0; index -= 1) {
            stack.push(group.groups[index]);
        }
    }
    return paths;
}

/**
 * Creates a normalized bookmark group (and any missing ancestor groups), returning a new store.
 * @param {BookmarksStore} store Existing bookmarks store.
 * @param {string} rawGroupPath User-entered group path (for example `"Work/Q4"`).
 * @returns {{ changed: boolean, groupPath: string, store: BookmarksStore }}
 */
export function createBookmarkGroup(store, rawGroupPath) {
    const normalized = normalizeBookmarkGroupPath(rawGroupPath);
    if (normalized.length === 0) {
        return { changed: false, groupPath: "", store };
    }
    const existingSet = new Set(store.groups);
    const additions = expandGroupAncestors(normalized).filter((path) => !existingSet.has(path));
    if (additions.length === 0) {
        return { changed: false, groupPath: normalized, store };
    }
    if (store.groups.length + additions.length > MAX_BOOKMARK_GROUPS) {
        return { changed: false, groupPath: "", store };
    }
    const nextGroups = [...store.groups, ...additions].sort((left, right) =>
        COLLATOR.compare(left, right)
    );
    return {
        changed: true,
        groupPath: normalized,
        store: {
            groups: nextGroups,
            items: [...store.items],
        },
    };
}

/**
 * Creates an empty bookmarks store.
 * @returns {BookmarksStore}
 */
export function createEmptyBookmarksStore() {
    return { groups: [], items: [] };
}

/**
 * Deletes a bookmark group and its subgroups; items are either lifted to the parent group
 * (`"keep_items"`) or removed along with the group (`"delete_items"`).
 * @param {BookmarksStore} store Existing bookmarks store.
 * @param {string} rawGroupPath Group path to remove.
 * @param {"delete_items" | "keep_items"} [mode] Disposition for contained bookmark items.
 * @returns {{ changed: boolean, store: BookmarksStore }}
 */
export function deleteBookmarkGroup(store, rawGroupPath, mode = "keep_items") {
    const targetGroup = normalizeBookmarkGroupPath(rawGroupPath);
    if (targetGroup.length === 0) {
        return { changed: false, store };
    }
    const slashIndex = targetGroup.lastIndexOf("/");
    const parentGroup = slashIndex === -1 ? "" : targetGroup.slice(0, slashIndex);
    const nextGroups = store.groups.filter((path) => !isGroupOrDescendant(path, targetGroup));
    /** @type {Array<BookmarkItem>} */
    const nextItems = [];
    let itemsChanged = false;
    for (const item of store.items) {
        if (!isGroupOrDescendant(item.group, targetGroup)) {
            nextItems.push(item);
            continue;
        }
        itemsChanged = true;
        if (mode === "keep_items") {
            nextItems.push({ ...item, group: parentGroup });
        }
    }
    const changed = itemsChanged || nextGroups.length !== store.groups.length;
    if (!changed) {
        return { changed: false, store };
    }
    return {
        changed: true,
        store: {
            groups: nextGroups,
            items: nextItems,
        },
    };
}

/**
 * Decodes `vault_shared` `bookmarks` and `bookmark_groups` Record maps safely into a normalized
 * `BookmarksStore`. Malformed entries, arrays, prototype keys, and invalid targets are ignored
 * without throwing.
 * @param {unknown} rawBookmarks Stored `bookmarks` Record map (`Record<string, Record<string, string>>`).
 * @param {unknown} [rawGroups] Optional stored `bookmark_groups` Record map (`Record<string, string>`).
 * @returns {BookmarksStore}
 */
export function deserializeBookmarksSettingsRecords(rawBookmarks, rawGroups = null) {
    /** @type {Set<string>} */
    const groupSet = new Set();
    if (isPlainRecord(rawGroups)) {
        for (const [entryKey, rawGroupPath] of Object.entries(rawGroups)) {
            if (groupSet.size >= MAX_BOOKMARK_GROUPS) {
                break;
            }
            if (FORBIDDEN_OBJECT_KEYS.has(entryKey) || typeof rawGroupPath !== "string") {
                continue;
            }
            const normalized = normalizeBookmarkGroupPath(rawGroupPath);
            if (normalized.length > 0) {
                for (const ancestor of expandGroupAncestors(normalized)) {
                    if (groupSet.size < MAX_BOOKMARK_GROUPS) {
                        groupSet.add(ancestor);
                    }
                }
            }
        }
    }

    /** @type {Array<BookmarkItem>} */
    const items = [];
    /** @type {Set<string>} */
    const seenKeys = new Set();
    if (isPlainRecord(rawBookmarks)) {
        for (const [entryKey, rawEntry] of Object.entries(rawBookmarks)) {
            if (items.length >= MAX_BOOKMARK_ITEMS) {
                break;
            }
            if (FORBIDDEN_OBJECT_KEYS.has(entryKey) || !isPlainRecord(rawEntry)) {
                continue;
            }
            const rawKind = Object.hasOwn(rawEntry, "kind") ? rawEntry.kind : null;
            if (typeof rawKind !== "string" || !VALID_BOOKMARK_KINDS.has(rawKind)) {
                continue;
            }
            const kind = /** @type {BookmarkTargetKind} */ (rawKind);
            const rawTarget = Object.hasOwn(rawEntry, "target") ? rawEntry.target : null;
            const target = normalizeBookmarkTarget(kind, rawTarget);
            if (target.length === 0) {
                continue;
            }
            const dedupeKey = buildBookmarkItemKey(kind, target);
            if (seenKeys.has(dedupeKey)) {
                continue;
            }
            seenKeys.add(dedupeKey);
            const group = Object.hasOwn(rawEntry, "group")
                ? normalizeBookmarkGroupPath(rawEntry.group)
                : "";
            const label = Object.hasOwn(rawEntry, "label")
                ? normalizeBookmarkLabel(rawEntry.label)
                : null;
            if (group.length > 0) {
                for (const ancestor of expandGroupAncestors(group)) {
                    if (groupSet.size < MAX_BOOKMARK_GROUPS) {
                        groupSet.add(ancestor);
                    }
                }
            }
            items.push({ group, kind, label, target });
        }
    }

    return {
        groups: [...groupSet].sort((left, right) => COLLATOR.compare(left, right)),
        items,
    };
}

/**
 * Looks up an existing bookmark item by `(kind, target)` or returns `null`.
 * @param {BookmarksStore | null | undefined} store Active bookmarks store.
 * @param {BookmarkTargetKind} kind Target kind.
 * @param {string | null | undefined} rawTarget Target ID or relative path.
 * @returns {BookmarkItem | null}
 */
export function findBookmarkItem(store, kind, rawTarget) {
    const normalizedTarget = normalizeBookmarkTarget(kind, rawTarget);
    if (normalizedTarget.length === 0) {
        return null;
    }
    for (const item of store?.items ?? []) {
        if (item.kind === kind && item.target === normalizedTarget) {
            return item;
        }
    }
    return null;
}

/**
 * Computes a deterministic 64-bit FNV-1a hex digest (`16` lowercase hex characters) over UTF-8 bytes.
 * @param {string} text Input UTF-8 string.
 * @returns {string}
 */
export function fnv1a64Hex(text) {
    const bytes = UTF8_ENCODER.encode(String(text));
    let hash = FNV1A_64_OFFSET_BASIS;
    for (let index = 0; index < bytes.length; index += 1) {
        hash = ((hash ^ BigInt(bytes[index])) * FNV1A_64_PRIME) & FNV1A_64_MASK;
    }
    return hash.toString(16).padStart(16, "0");
}

/**
 * Normalizes a custom optional bookmark display label, returning `null` when blank.
 * @param {unknown} rawLabel Candidate custom label.
 * @returns {string | null}
 */
export function normalizeBookmarkLabel(rawLabel) {
    if (typeof rawLabel !== "string") {
        return null;
    }
    const cleaned = rawLabel.replace(CONTROL_CHARS_STRIP_PATTERN, " ").trim();
    if (cleaned.length === 0) {
        return null;
    }
    return cleaned.slice(0, MAX_BOOKMARK_LABEL_LENGTH);
}

/**
 * Normalizes a hierarchical slash-separated bookmark group path (`"Work/Q4"`),
 * returning `""` for root or invalid paths (control chars, traversal, prototype keys, excess depth).
 * @param {unknown} rawGroupPath Candidate group path.
 * @returns {string}
 */
export function normalizeBookmarkGroupPath(rawGroupPath) {
    if (typeof rawGroupPath !== "string") {
        return "";
    }
    if (CONTROL_CHARS_PATTERN.test(rawGroupPath)) {
        return "";
    }
    const rawSegments = rawGroupPath.replace(/\\/g, "/").split("/");
    /** @type {Array<string>} */
    const cleanSegments = [];
    for (const part of rawSegments) {
        const trimmed = part.trim();
        if (trimmed.length === 0) {
            continue;
        }
        if (FORBIDDEN_SEGMENTS.has(trimmed)) {
            return "";
        }
        cleanSegments.push(trimmed);
    }
    if (cleanSegments.length === 0 || cleanSegments.length > MAX_GROUP_DEPTH) {
        return "";
    }
    const joined = cleanSegments.join("/");
    if (joined.length > MAX_GROUP_PATH_LENGTH) {
        return "";
    }
    return joined;
}

/**
 * Normalizes a bookmark target identifier (`entity` Base62 ID or vault-relative file/folder path).
 * @param {BookmarkTargetKind} kind Target kind.
 * @param {unknown} rawTarget Candidate target string.
 * @returns {string}
 */
export function normalizeBookmarkTarget(kind, rawTarget) {
    if (typeof rawTarget !== "string") {
        return "";
    }
    if (kind === "entity") {
        const trimmed = rawTarget.trim();
        return /^[0-9A-Za-z]{10}$/.test(trimmed) ? trimmed : "";
    }
    if (kind === "file" || kind === "folder") {
        if (CONTROL_CHARS_PATTERN.test(rawTarget)) {
            return "";
        }
        const normalized = normalizeVaultRelativePath(rawTarget);
        if (normalized.length === 0) {
            return "";
        }
        const segments = normalized.split("/");
        if (
            segments.some(
                (segment) => segment.length === 0 || segment === "." || segment === ".."
            )
        ) {
            return "";
        }
        return normalized;
    }
    return "";
}

/**
 * Removes one bookmark matching `(kind, target)` from `store`, returning a new store.
 * @param {BookmarksStore} store Existing bookmarks store.
 * @param {BookmarkTargetKind} kind Target kind.
 * @param {string} rawTarget Target ID or relative path.
 * @returns {{ changed: boolean, store: BookmarksStore }}
 */
export function removeBookmarkItem(store, kind, rawTarget) {
    const target = normalizeBookmarkTarget(kind, rawTarget);
    if (target.length === 0) {
        return { changed: false, store };
    }
    const nextItems = store.items.filter(
        (entry) => !(entry.kind === kind && entry.target === target)
    );
    if (nextItems.length === store.items.length) {
        return { changed: false, store };
    }
    return {
        changed: true,
        store: {
            groups: [...store.groups],
            items: nextItems,
        },
    };
}

/**
 * Returns true when `store` serializes cleanly within `MAX_BOOKMARKS_SERIALIZED_BYTES`.
 * @param {BookmarksStore | null | undefined} store Candidate bookmarks store.
 * @returns {boolean}
 */
export function canSerializeBookmarksStore(store) {
    try {
        serializeBookmarksSettingsRecords(store);
        return true;
    } catch {
        return false;
    }
}

/**
 * Renames or moves a bookmark group path (`oldGroupPath` -> `nextGroupPath`), updating all
 * nested subgroups and contained bookmark items atomically after validating depth, length,
 * and capacity limits across every descendant.
 * @param {BookmarksStore} store Existing bookmarks store.
 * @param {string} rawOldGroupPath Source group path.
 * @param {string} rawNextGroupPath Destination group path.
 * @returns {{ changed: boolean, error?: string, groupPath: string, store: BookmarksStore }}
 */
export function renameBookmarkGroup(store, rawOldGroupPath, rawNextGroupPath) {
    const oldGroup = normalizeBookmarkGroupPath(rawOldGroupPath);
    const nextGroup = normalizeBookmarkGroupPath(rawNextGroupPath);
    if (
        oldGroup.length === 0 ||
        nextGroup.length === 0 ||
        oldGroup === nextGroup ||
        isGroupOrDescendant(nextGroup, oldGroup)
    ) {
        return { changed: false, groupPath: oldGroup, store };
    }

    const tryRemap = (groupPath) => {
        if (groupPath === oldGroup) {
            return { ok: true, value: nextGroup };
        }
        if (groupPath.startsWith(`${oldGroup}/`)) {
            const candidate = `${nextGroup}${groupPath.slice(oldGroup.length)}`;
            const normalizedCandidate = normalizeBookmarkGroupPath(candidate);
            if (normalizedCandidate.length === 0) {
                return { ok: false, value: "" };
            }
            return { ok: true, value: normalizedCandidate };
        }
        return { ok: true, value: groupPath };
    };

    /** @type {Set<string>} */
    const nextGroupSet = new Set();
    let changed = false;
    for (const existingGroup of store.groups) {
        const mapped = tryRemap(existingGroup);
        if (!mapped.ok) {
            return {
                changed: false,
                error: "Destination path exceeds bookmark group depth or length limits for nested subgroups.",
                groupPath: oldGroup,
                store,
            };
        }
        if (mapped.value !== existingGroup) {
            changed = true;
        }
        for (const ancestor of expandGroupAncestors(mapped.value)) {
            nextGroupSet.add(ancestor);
        }
    }

    /** @type {Array<BookmarkItem>} */
    const nextItems = [];
    for (const item of store.items) {
        if (item.group.length === 0) {
            nextItems.push(item);
            continue;
        }
        const mapped = tryRemap(item.group);
        if (!mapped.ok) {
            return {
                changed: false,
                error: "Destination path exceeds bookmark group depth or length limits for nested subgroups.",
                groupPath: oldGroup,
                store,
            };
        }
        if (mapped.value !== item.group) {
            changed = true;
        }
        for (const ancestor of expandGroupAncestors(mapped.value)) {
            nextGroupSet.add(ancestor);
        }
        nextItems.push(mapped.value === item.group ? item : { ...item, group: mapped.value });
    }

    if (nextGroupSet.size > MAX_BOOKMARK_GROUPS) {
        return {
            changed: false,
            error: "Bookmark group limit reached.",
            groupPath: oldGroup,
            store,
        };
    }

    if (!changed) {
        return { changed: false, groupPath: oldGroup, store };
    }
    return {
        changed: true,
        groupPath: nextGroup,
        store: {
            groups: [...nextGroupSet].sort((left, right) => COLLATOR.compare(left, right)),
            items: nextItems,
        },
    };
}

/**
 * Updates non-`.nom` file bookmarks when a vault file moves or renames on disk.
 * @param {BookmarksStore} store Existing bookmarks store.
 * @param {string} rawOldPath Previous vault-relative path.
 * @param {string} rawNewPath Updated vault-relative path.
 * @returns {{ changed: boolean, store: BookmarksStore }}
 */
export function rewriteBookmarksForFileMove(store, rawOldPath, rawNewPath) {
    const oldPath = normalizeVaultRelativePath(rawOldPath);
    const newPath = normalizeVaultRelativePath(rawNewPath);
    if (oldPath.length === 0 || newPath.length === 0 || oldPath === newPath) {
        return { changed: false, store };
    }
    let changed = false;
    /** @type {Set<string>} */
    const seenKeys = new Set();
    /** @type {Array<BookmarkItem>} */
    const nextItems = [];
    for (const item of store.items) {
        const nextItem =
            item.kind === "file" && item.target === oldPath ? { ...item, target: newPath } : item;
        if (nextItem !== item) {
            changed = true;
        }
        const key = buildBookmarkItemKey(nextItem.kind, nextItem.target);
        if (!seenKeys.has(key)) {
            seenKeys.add(key);
            nextItems.push(nextItem);
        } else {
            changed = true;
        }
    }
    return changed
        ? { changed: true, store: { groups: [...store.groups], items: nextItems } }
        : { changed: false, store };
}

/**
 * Updates folder bookmarks and nested non-`.nom` file bookmarks when a vault folder renames or moves.
 * @param {BookmarksStore} store Existing bookmarks store.
 * @param {string} rawOldFolder Previous vault-relative folder path.
 * @param {string} rawNewFolder Updated vault-relative folder path.
 * @returns {{ changed: boolean, store: BookmarksStore }}
 */
export function rewriteBookmarksForFolderRename(store, rawOldFolder, rawNewFolder) {
    const oldFolder = normalizeVaultRelativePath(rawOldFolder);
    const newFolder = normalizeVaultRelativePath(rawNewFolder);
    if (oldFolder.length === 0 || newFolder.length === 0 || oldFolder === newFolder) {
        return { changed: false, store };
    }
    let changed = false;
    /** @type {Set<string>} */
    const seenKeys = new Set();
    /** @type {Array<BookmarkItem>} */
    const nextItems = [];
    for (const item of store.items) {
        let nextItem = item;
        if (item.kind === "folder" || item.kind === "file") {
            const rewritten = rewriteFolderPrefix(item.target, oldFolder, newFolder);
            if (rewritten !== null && rewritten !== item.target) {
                nextItem = { ...item, target: rewritten };
                changed = true;
            }
        }
        const key = buildBookmarkItemKey(nextItem.kind, nextItem.target);
        if (!seenKeys.has(key)) {
            seenKeys.add(key);
            nextItems.push(nextItem);
        } else {
            changed = true;
        }
    }
    return changed
        ? { changed: true, store: { groups: [...store.groups], items: nextItems } }
        : { changed: false, store };
}

/**
 * Serializes `store` into conflict-free `vault_shared` `Record` payloads (`bookmarks` and
 * `bookmark_groups`) with deterministic entry IDs and zero `null`/`undefined` record fields.
 * Throws `RangeError` when the serialized UTF-8 payload exceeds `MAX_BOOKMARKS_SERIALIZED_BYTES`.
 * @param {BookmarksStore | null | undefined} store Bookmarks store.
 * @returns {{ bookmarkGroups: Record<string, string> | null, bookmarks: Record<string, Record<string, string>> | null }}
 */
export function serializeBookmarksSettingsRecords(store) {
    const groups = [...new Set((store?.groups ?? []).map(normalizeBookmarkGroupPath).filter(Boolean))]
        .sort((left, right) => COLLATOR.compare(left, right))
        .slice(0, MAX_BOOKMARK_GROUPS);

    /** @type {Record<string, string> | null} */
    let bookmarkGroups = null;
    if (groups.length > 0) {
        /** @type {Record<string, string>} */
        const groupsRecord = {};
        for (const groupPath of groups) {
            const groupId = buildBookmarkGroupRecordId(groupPath);
            if (isSafeRecordId(groupId)) {
                groupsRecord[groupId] = groupPath;
            }
        }
        if (Object.keys(groupsRecord).length > 0) {
            bookmarkGroups = groupsRecord;
        }
    }

    /** @type {Record<string, Record<string, string>>} */
    const bookmarksRecord = {};
    /** @type {Set<string>} */
    const seenKeys = new Set();
    let itemCount = 0;
    for (const item of store?.items ?? []) {
        if (itemCount >= MAX_BOOKMARK_ITEMS) {
            break;
        }
        if (!item || typeof item.kind !== "string" || !VALID_BOOKMARK_KINDS.has(item.kind)) {
            continue;
        }
        const target = normalizeBookmarkTarget(item.kind, item.target);
        if (target.length === 0) {
            continue;
        }
        const dedupeKey = buildBookmarkItemKey(item.kind, target);
        if (seenKeys.has(dedupeKey)) {
            continue;
        }
        seenKeys.add(dedupeKey);
        const recordId = buildBookmarkRecordId(item.kind, target);
        if (!isSafeRecordId(recordId)) {
            continue;
        }
        const group = normalizeBookmarkGroupPath(item.group ?? "");
        const label = normalizeBookmarkLabel(item.label ?? null);
        /** @type {Record<string, string>} */
        const record = {
            kind: item.kind,
            target,
        };
        if (group.length > 0) {
            record.group = group;
        }
        if (label !== null) {
            record.label = label;
        }
        bookmarksRecord[recordId] = record;
        itemCount += 1;
    }

    const bookmarks = itemCount > 0 ? bookmarksRecord : null;
    if (bookmarks !== null || bookmarkGroups !== null) {
        const serializedBytes = UTF8_ENCODER.encode(
            JSON.stringify({ bookmarks, bookmarkGroups })
        ).length;
        if (serializedBytes > MAX_BOOKMARKS_SERIALIZED_BYTES) {
            throw new RangeError(
                "Bookmarks storage limit reached. Remove older bookmarks or shorten labels before saving."
            );
        }
    }
    return { bookmarkGroups, bookmarks };
}

/**
 * Adds a new bookmark or updates an existing bookmark's group and optional custom label.
 * @param {BookmarksStore} store Existing bookmarks store.
 * @param {{ group?: string | null, kind: BookmarkTargetKind, label?: string | null, target: string }} input Bookmark specification.
 * @returns {{ changed: boolean, item: BookmarkItem | null, store: BookmarksStore }}
 */
export function upsertBookmarkItem(store, input) {
    const kind = input?.kind;
    const target = normalizeBookmarkTarget(kind, input?.target);
    if (target.length === 0) {
        return { changed: false, item: null, store };
    }
    const group = normalizeBookmarkGroupPath(input?.group ?? "");
    const label = normalizeBookmarkLabel(input?.label ?? null);
    /** @type {BookmarkItem} */
    const nextItem = { group, kind, label, target };

    const existingIndex = store.items.findIndex(
        (entry) => entry.kind === kind && entry.target === target
    );
    if (existingIndex === -1 && store.items.length >= MAX_BOOKMARK_ITEMS) {
        return { changed: false, item: null, store };
    }

    const nextGroups = new Set(store.groups);
    if (group.length > 0) {
        for (const ancestor of expandGroupAncestors(group)) {
            if (nextGroups.size < MAX_BOOKMARK_GROUPS) {
                nextGroups.add(ancestor);
            }
        }
    }

    const nextItems = [...store.items];
    if (existingIndex >= 0) {
        const current = store.items[existingIndex];
        if (
            current.group === nextItem.group &&
            current.label === nextItem.label &&
            nextGroups.size === store.groups.length
        ) {
            return { changed: false, item: current, store };
        }
        nextItems[existingIndex] = nextItem;
    } else {
        nextItems.push(nextItem);
    }

    return {
        changed: true,
        item: nextItem,
        store: {
            groups: [...nextGroups].sort((left, right) => COLLATOR.compare(left, right)),
            items: nextItems,
        },
    };
}

function buildBookmarkGroupRecordId(groupPath) {
    return `g_${fnv1a64Hex(groupPath)}`;
}

function buildBookmarkRecordId(kind, target) {
    if (kind === "entity") {
        const directId = `e_${target}`;
        return isSafeRecordId(directId) ? directId : `eh_${fnv1a64Hex(target)}`;
    }
    if (kind === "file") {
        return `f_${fnv1a64Hex(target)}`;
    }
    return `d_${fnv1a64Hex(target)}`;
}

function buildVaultFileLookup(vaultFiles) {
    /** @type {Map<string, VaultFileEntry>} */
    const lookup = new Map();
    for (const fileEntry of vaultFiles ?? []) {
        const normalized = normalizeVaultRelativePath(fileEntry?.relativePath);
        if (normalized.length > 0) {
            lookup.set(normalized, fileEntry);
        }
    }
    return lookup;
}

function buildVaultFolderSet(catalog) {
    /** @type {Set<string>} */
    const folders = new Set();
    const addAncestors = (relativePath) => {
        const segments = normalizeVaultRelativePath(relativePath).split("/");
        let current = "";
        for (let index = 0; index < segments.length - 1; index += 1) {
            current = current.length > 0 ? `${current}/${segments[index]}` : segments[index];
            folders.add(current);
        }
    };
    for (const rawFolder of catalog?.vaultFolders ?? []) {
        const normalized = normalizeVaultRelativePath(rawFolder);
        if (normalized.length > 0) {
            folders.add(normalized);
            addAncestors(`${normalized}/placeholder.nom`);
        }
    }
    for (const entity of catalog?.entityLookup?.values?.() ?? []) {
        addAncestors(entity.relativePath);
    }
    for (const fileEntry of catalog?.vaultFiles ?? []) {
        addAncestors(fileEntry.relativePath);
    }
    return folders;
}

function computeBookmarkCounts(node) {
    let total = node.items.length;
    for (const childGroup of node.groups) {
        total += computeBookmarkCounts(childGroup);
    }
    node.totalItemCount = total;
    return total;
}

function expandGroupAncestors(normalizedGroupPath) {
    const segments = normalizedGroupPath.split("/");
    /** @type {Array<string>} */
    const chain = [];
    let current = "";
    for (const segment of segments) {
        current = current.length > 0 ? `${current}/${segment}` : segment;
        chain.push(current);
    }
    return chain;
}

function extractFileBadge(relativePath) {
    const fileName = relativePath.split("/").pop() ?? relativePath;
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
        return "FILE";
    }
    return fileName.slice(dotIndex + 1).toUpperCase().slice(0, 6);
}

function extractFileStem(relativePath) {
    const fileName = relativePath.split("/").pop() ?? relativePath;
    const dotIndex = fileName.lastIndexOf(".");
    return dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
}

function filterBookmarkTreeNode(node, needle) {
    /** @type {Array<BookmarkTreeGroup>} */
    const matchingGroups = [];
    for (const childGroup of node.groups) {
        const groupNameMatches = childGroup.path.toLowerCase().includes(needle);
        if (groupNameMatches) {
            const cloned = cloneGroupWithCounts(childGroup);
            matchingGroups.push(cloned);
            continue;
        }
        const filteredChild = filterBookmarkTreeNode(childGroup, needle);
        if (filteredChild.groups.length > 0 || filteredChild.items.length > 0) {
            matchingGroups.push(
                /** @type {BookmarkTreeGroup} */ ({
                    ...childGroup,
                    groups: filteredChild.groups,
                    items: filteredChild.items,
                    totalItemCount: filteredChild.totalItemCount,
                })
            );
        }
    }
    const matchingItems = node.items.filter(
        (item) =>
            item.displayTitle.toLowerCase().includes(needle) ||
            item.target.toLowerCase().includes(needle) ||
            (item.relativePath ?? "").toLowerCase().includes(needle)
    );
    let totalItemCount = matchingItems.length;
    for (const group of matchingGroups) {
        totalItemCount += group.totalItemCount;
    }
    return {
        groups: matchingGroups,
        items: matchingItems,
        totalItemCount,
    };
}

function cloneGroupWithCounts(group) {
    const clonedGroups = group.groups.map((child) => cloneGroupWithCounts(child));
    const clonedItems = [...group.items];
    let total = clonedItems.length;
    for (const child of clonedGroups) {
        total += child.totalItemCount;
    }
    return {
        ...group,
        groups: clonedGroups,
        items: clonedItems,
        totalItemCount: total,
    };
}

function isGroupOrDescendant(candidatePath, targetGroupPath) {
    return isPathInsideFolder(candidatePath, targetGroupPath);
}

function isPlainRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeRecordId(key) {
    return (
        typeof key === "string" &&
        RECORD_ID_PATTERN.test(key) &&
        !FORBIDDEN_OBJECT_KEYS.has(key) &&
        !FORBIDDEN_SECRET_PATTERN.test(key)
    );
}

/**
 * Resolves one stored bookmark item against the live vault catalog.
 * @param {BookmarkItem} item Stored bookmark entry.
 * @param {Map<string, EntitySummary>} entityLookup Live entity lookup by Base62 ID.
 * @param {Map<string, VaultFileEntry>} fileMap Live vault file lookup by relative path.
 * @param {Set<string>} folderSet Live vault folder set.
 * @returns {ResolvedBookmarkItem}
 */
function resolveBookmarkItem(item, entityLookup, fileMap, folderSet) {
    const key = buildBookmarkItemKey(item.kind, item.target);
    if (item.kind === "entity") {
        const summary = entityLookup.get(item.target) ?? null;
        const defaultTitle = summary?.titlePlain || item.target;
        const badgeText =
            summary === null
                ? "Missing"
                : summary.directive && summary.directive !== "document"
                  ? summary.directive.toUpperCase().slice(0, 8)
                  : null;
        return {
            badgeText,
            displayTitle: item.label || defaultTitle,
            group: item.group,
            key,
            kind: "entity",
            label: item.label,
            missing: summary === null,
            relativePath: summary?.relativePath ?? null,
            target: item.target,
        };
    }
    if (item.kind === "file") {
        const fileEntry = fileMap.get(item.target) ?? null;
        const defaultTitle = extractFileStem(item.target);
        return {
            badgeText: fileEntry === null ? "Missing" : extractFileBadge(item.target),
            displayTitle: item.label || defaultTitle,
            group: item.group,
            key,
            kind: "file",
            label: item.label,
            missing: fileEntry === null,
            relativePath: item.target,
            target: item.target,
        };
    }
    const exists = folderSet.has(item.target);
    const defaultTitle = item.target.split("/").pop() || item.target;
    return {
        badgeText: exists ? "FOLDER" : "Missing",
        displayTitle: item.label || defaultTitle,
        group: item.group,
        key,
        kind: "folder",
        label: item.label,
        missing: !exists,
        relativePath: item.target,
        target: item.target,
    };
}

function sortBookmarkTreeNode(node) {
    node.groups.sort((left, right) => COLLATOR.compare(left.name, right.name));
    for (const childGroup of node.groups) {
        sortBookmarkTreeNode(childGroup);
    }
    node.items.sort((left, right) => {
        const titleDiff = COLLATOR.compare(left.displayTitle, right.displayTitle);
        return titleDiff !== 0 ? titleDiff : left.key.localeCompare(right.key);
    });
}
