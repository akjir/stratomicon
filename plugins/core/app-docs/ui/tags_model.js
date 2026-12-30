// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free hierarchical `tag1/subtag` normalization, tree aggregation, rolled-up deduplicated
 * entity counts, sorting, and filtering for the `app-docs` Tags drawer.
 */

import { getEntityTags } from "./nom_ast_helpers.js";
import { normalizeVaultRelativePath, splitFileNameStemExtension } from "./workspace_helpers.js";

export const MAX_TAG_DEPTH = 32;
export const MAX_TAG_LENGTH = 256;

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const CONTROL_CHARS_PATTERN =
    /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const EMPTY_ENTITIES = Object.freeze([]);
const EMPTY_TAGGED_FILES = Object.freeze([]);
const KEY_COLLATOR = new Intl.Collator();
const LEADING_HASH_PATTERN = /^#+/;
const UTF8_ENCODER = new TextEncoder();

/**
 * @typedef {{
 *   entitiesLength: number,
 *   entitiesRef: ReadonlyArray<EntitySummary>,
 *   keys: Array<string> | null,
 *   sortBy: "count" | "name",
 *   taggedFilesLength: number,
 *   taggedFilesRef: ReadonlyArray<VaultFileTagSummary>,
 *   tagsVersion: number,
 *   tree: TagTreeRoot,
 * }} CachedTagTreeEntry
 */

/** @type {WeakMap<object, CachedTagTreeEntry>} */
const TAG_TREE_CACHE = new WeakMap();

/**
 * @typedef {{
 *   displayName: string,
 *   extension: string,
 *   fileName: string,
 *   relativePath: string,
 * }} TagTreeFileEntry
 */

/**
 * @typedef {{
 *   children: Array<TagTreeNode>,
 *   directEntities: Array<EntitySummary>,
 *   directFiles: Array<TagTreeFileEntry>,
 *   key: string,
 *   name: string,
 *   path: string,
 *   totalEntityCount: number,
 * }} TagTreeNode
 */

/**
 * @typedef {{
 *   children: Array<TagTreeNode>,
 *   totalTagCount: number,
 * }} TagTreeRoot
 */

/**
 * Builds a collapsible hierarchical tag tree (`tag1` -> `subtag`) from indexed entity summaries
 * and tagged non-`.nom` vault files (such as XMP-tagged images) with deduplicated rolled-up item
 * counts, sorting (`"name"` or `"count"`), and live filtering.
 * @param {ReadonlyArray<EntitySummary> | null | undefined} entities Indexed vault entity summaries.
 * @param {{ filterQuery?: string, sortBy?: "count" | "name", taggedFiles?: ReadonlyArray<VaultFileTagSummary> | null }} [options] Sort, filter, and tagged-file options.
 * @returns {TagTreeRoot}
 */
export function buildHierarchicalTagTree(entities, options = {}) {
    const sortBy = options?.sortBy === "count" ? "count" : "name";
    const needle =
        typeof options?.filterQuery === "string" ? options.filterQuery.trim().toLowerCase() : "";

    /** @type {Map<string, { children: Map<string, any>, directEntityMap: Map<string, EntitySummary>, directFileMap: Map<string, TagTreeFileEntry>, itemKeys: Set<string>, key: string, name: string, path: string }>} */
    const rootChildren = new Map();
    /** @type {Set<string>} */
    const uniqueTagKeys = new Set();

    for (const entity of entities ?? []) {
        if (!entity || typeof entity.id !== "string" || entity.id.length === 0) {
            continue;
        }
        const itemKey = `e:${entity.id}`;
        const rawTags = getEntityTags(entity.fields);
        for (const rawTag of rawTags) {
            const leafNode = insertTagPathIntoTree(rootChildren, uniqueTagKeys, rawTag, itemKey);
            if (leafNode !== null && !leafNode.directEntityMap.has(entity.id)) {
                leafNode.directEntityMap.set(entity.id, entity);
            }
        }
    }

    for (const fileSummary of options?.taggedFiles ?? []) {
        if (!fileSummary || !Array.isArray(fileSummary.tags) || fileSummary.tags.length === 0) {
            continue;
        }
        const relativePath = normalizeVaultRelativePath(fileSummary.relativePath);
        if (relativePath.length === 0) {
            continue;
        }
        const itemKey = `f:${relativePath}`;
        const fileEntry = buildTagTreeFileEntry(relativePath);
        for (const rawTag of fileSummary.tags) {
            const leafNode = insertTagPathIntoTree(rootChildren, uniqueTagKeys, rawTag, itemKey);
            if (leafNode !== null && !leafNode.directFileMap.has(relativePath)) {
                leafNode.directFileMap.set(relativePath, fileEntry);
            }
        }
    }

    const children = finalizeTagChildren(rootChildren, sortBy, needle);
    return {
        children,
        totalTagCount: uniqueTagKeys.size,
    };
}

/**
 * Collects all tag keys in a built `TagTreeRoot` in pre-order for Expand/Collapse all actions.
 * @param {TagTreeRoot | null | undefined} tree Hierarchical tag tree root.
 * @returns {Array<string>}
 */
export function collectTagTreeKeys(tree) {
    /** @type {Array<string>} */
    const keys = [];
    const stack = [...(tree?.children ?? [])].reverse();
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) {
            continue;
        }
        keys.push(node.key);
        for (let index = node.children.length - 1; index >= 0; index -= 1) {
            stack.push(node.children[index]);
        }
    }
    return keys;
}

/**
 * Returns a cached unfiltered `TagTreeRoot` for `state` and `sortBy`, rebuilding only when
 * `state.allEntities`, `state.vaultFileTags`, `state.tagsVersion`, or `sortBy` changes.
 * @param {{ allEntities?: Array<EntitySummary> | null, tagSortBy?: "count" | "name", tagsVersion?: number, vaultFileTags?: Array<VaultFileTagSummary> | null } | null | undefined} state Shared workspace state.
 * @param {"count" | "name" | null} [sortBy] Optional sort override (defaults to `state.tagSortBy`).
 * @returns {TagTreeRoot}
 */
export function getCachedTagTree(state, sortBy = null) {
    return acquireCachedTagTreeEntry(state, sortBy).tree;
}

/**
 * Returns cached pre-order tag keys for `state`'s unfiltered tag tree.
 * @param {{ allEntities?: Array<EntitySummary> | null, tagSortBy?: "count" | "name", tagsVersion?: number, vaultFileTags?: Array<VaultFileTagSummary> | null } | null | undefined} state Shared workspace state.
 * @param {"count" | "name" | null} [sortBy] Optional sort override (defaults to `state.tagSortBy`).
 * @returns {Array<string>}
 */
export function getCachedTagTreeKeys(state, sortBy = null) {
    const entry = acquireCachedTagTreeEntry(state, sortBy);
    if (entry.keys === null) {
        entry.keys = collectTagTreeKeys(entry.tree);
    }
    return entry.keys;
}

/**
 * Returns true when two entity `fields` arrays yield the same normalized tag set.
 * @param {Array<NomField> | null | undefined} leftFields Previous entity fields.
 * @param {Array<NomField> | null | undefined} rightFields Updated entity fields.
 * @returns {boolean}
 */
export function haveSameNormalizedTags(leftFields, rightFields) {
    return buildNormalizedTagSignature(leftFields) === buildNormalizedTagSignature(rightFields);
}

/**
 * Normalizes a single flat or hierarchical (`tag1/subtag`) tag string by stripping leading `#`,
 * trimming segments, collapsing empty slash segments, and enforcing bounds/control-char hygiene.
 * @param {unknown} rawTag Candidate tag string.
 * @returns {string}
 */
export function normalizeTagString(rawTag) {
    if (typeof rawTag !== "string" || CONTROL_CHARS_PATTERN.test(rawTag)) {
        return "";
    }
    const stripped = rawTag.trim().replace(LEADING_HASH_PATTERN, "").trim();
    if (stripped.length === 0) {
        return "";
    }
    const segments = [];
    for (const part of stripped.replace(/\\/g, "/").split("/")) {
        const trimmed = part.trim();
        if (trimmed.length === 0) {
            continue;
        }
        segments.push(trimmed);
    }
    if (segments.length === 0 || segments.length > MAX_TAG_DEPTH) {
        return "";
    }
    const joined = segments.join("/");
    return UTF8_ENCODER.encode(joined).byteLength <= MAX_TAG_LENGTH ? joined : "";
}

/**
 * Returns or computes the `WeakMap`-cached unfiltered tag tree entry for `state`.
 * @param {{ allEntities?: Array<EntitySummary> | null, tagSortBy?: "count" | "name", tagsVersion?: number, vaultFileTags?: Array<VaultFileTagSummary> | null } | null | undefined} state Shared workspace state.
 * @param {"count" | "name" | null} [sortBy] Optional sort override.
 * @returns {CachedTagTreeEntry}
 */
function acquireCachedTagTreeEntry(state, sortBy = null) {
    /** @type {"count" | "name"} */
    const effectiveSortBy = (sortBy ?? state?.tagSortBy) === "count" ? "count" : "name";
    const entities = Array.isArray(state?.allEntities) ? state.allEntities : EMPTY_ENTITIES;
    const taggedFiles = Array.isArray(state?.vaultFileTags)
        ? state.vaultFileTags
        : EMPTY_TAGGED_FILES;
    const tagsVersion =
        typeof state?.tagsVersion === "number" && Number.isFinite(state.tagsVersion)
            ? state.tagsVersion
            : 0;
    if (state !== null && state !== undefined && typeof state === "object") {
        const cached = TAG_TREE_CACHE.get(state);
        if (
            cached !== undefined &&
            cached.entitiesRef === entities &&
            cached.entitiesLength === entities.length &&
            cached.taggedFilesRef === taggedFiles &&
            cached.taggedFilesLength === taggedFiles.length &&
            cached.tagsVersion === tagsVersion &&
            cached.sortBy === effectiveSortBy
        ) {
            return cached;
        }
        const tree = buildHierarchicalTagTree(entities, {
            filterQuery: "",
            sortBy: effectiveSortBy,
            taggedFiles,
        });
        /** @type {CachedTagTreeEntry} */
        const nextEntry = {
            entitiesLength: entities.length,
            entitiesRef: entities,
            keys: null,
            sortBy: effectiveSortBy,
            taggedFilesLength: taggedFiles.length,
            taggedFilesRef: taggedFiles,
            tagsVersion,
            tree,
        };
        TAG_TREE_CACHE.set(state, nextEntry);
        return nextEntry;
    }
    const tree = buildHierarchicalTagTree(entities, {
        filterQuery: "",
        sortBy: effectiveSortBy,
        taggedFiles,
    });
    return {
        entitiesLength: entities.length,
        entitiesRef: entities,
        keys: null,
        sortBy: effectiveSortBy,
        taggedFilesLength: taggedFiles.length,
        taggedFilesRef: taggedFiles,
        tagsVersion,
        tree,
    };
}

/**
 * Builds a display entry for a tagged non-`.nom` vault file.
 * @param {string} relativePath Normalized vault-relative path.
 * @returns {TagTreeFileEntry}
 */
function buildTagTreeFileEntry(relativePath) {
    const slashIndex = relativePath.lastIndexOf("/");
    const fileName = slashIndex === -1 ? relativePath : relativePath.slice(slashIndex + 1);
    const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
    const cleanExtension = extensionSuffix.startsWith(".")
        ? extensionSuffix.slice(1).toUpperCase().slice(0, 6)
        : "";
    return {
        displayName,
        extension: cleanExtension,
        fileName,
        relativePath,
    };
}

/**
 * Inserts every segment of `rawTag` into `rootChildren`, recording `itemKey` on each ancestor.
 * @param {Map<string, any>} rootChildren Root tag map.
 * @param {Set<string>} uniqueTagKeys Distinct canonical tag key set.
 * @param {unknown} rawTag Raw tag candidate.
 * @param {string} itemKey Namespaced item key (`e:<id>` or `f:<path>`).
 * @returns {any | null}
 */
function insertTagPathIntoTree(rootChildren, uniqueTagKeys, rawTag, itemKey) {
    const normalized = normalizeTagString(rawTag);
    if (normalized.length === 0) {
        return null;
    }
    const segments = normalized.split("/");
    let childrenMap = rootChildren;
    let keyPath = "";
    let displayPath = "";
    /** @type {any} */
    let leafNode = null;
    for (const segment of segments) {
        const lowerSegment = segment.toLowerCase();
        keyPath = keyPath.length > 0 ? `${keyPath}/${lowerSegment}` : lowerSegment;
        displayPath = displayPath.length > 0 ? `${displayPath}/${segment}` : segment;
        let node = childrenMap.get(lowerSegment);
        if (!node) {
            node = {
                children: new Map(),
                directEntityMap: new Map(),
                directFileMap: new Map(),
                itemKeys: new Set(),
                key: keyPath,
                name: segment,
                path: displayPath,
            };
            childrenMap.set(lowerSegment, node);
        }
        node.itemKeys.add(itemKey);
        uniqueTagKeys.add(keyPath);
        childrenMap = node.children;
        leafNode = node;
    }
    return leafNode;
}

/**
 * Builds a canonical deduplicated signature string for an entity's normalized tags.
 * @param {Array<NomField> | null | undefined} fields Entity fields array.
 * @returns {string}
 */
function buildNormalizedTagSignature(fields) {
    const rawTags = getEntityTags(fields);
    if (rawTags.length === 0) {
        return "";
    }
    /** @type {Set<string>} */
    const uniqueTags = new Set();
    for (const rawTag of rawTags) {
        const normalized = normalizeTagString(rawTag);
        if (normalized.length > 0) {
            uniqueTags.add(normalized);
        }
    }
    if (uniqueTags.size === 0) {
        return "";
    }
    return [...uniqueTags].sort().join("\0");
}

function compareTagNodes(left, right, sortBy) {
    if (sortBy === "count") {
        const countDiff = right.totalEntityCount - left.totalEntityCount;
        if (countDiff !== 0) {
            return countDiff;
        }
    }
    return COLLATOR.compare(left.name, right.name);
}

function finalizeTagChildren(childrenMap, sortBy, needle) {
    /** @type {Array<TagTreeNode>} */
    const result = [];
    for (const internalNode of childrenMap.values()) {
        const directEntities = [...internalNode.directEntityMap.values()].sort((left, right) => {
            const titleDiff = COLLATOR.compare(
                left.titlePlain || left.id,
                right.titlePlain || right.id
            );
            return titleDiff !== 0
                ? titleDiff
                : KEY_COLLATOR.compare(left.relativePath, right.relativePath);
        });
        const directFiles = [...internalNode.directFileMap.values()].sort((left, right) => {
            const nameDiff = COLLATOR.compare(
                left.displayName || left.fileName,
                right.displayName || right.fileName
            );
            return nameDiff !== 0
                ? nameDiff
                : KEY_COLLATOR.compare(left.relativePath, right.relativePath);
        });
        const tagMatchesNeedle =
            needle.length === 0 || internalNode.path.toLowerCase().includes(needle);
        const childNeedle = tagMatchesNeedle ? "" : needle;
        const finalizedChildren = finalizeTagChildren(internalNode.children, sortBy, childNeedle);
        const visibleEntities = tagMatchesNeedle
            ? directEntities
            : directEntities.filter(
                  (entity) =>
                      (entity.titlePlain || "").toLowerCase().includes(needle) ||
                      (entity.relativePath || "").toLowerCase().includes(needle)
              );
        const visibleFiles = tagMatchesNeedle
            ? directFiles
            : directFiles.filter(
                  (file) =>
                      (file.displayName || "").toLowerCase().includes(needle) ||
                      (file.relativePath || "").toLowerCase().includes(needle)
              );

        if (
            needle.length > 0 &&
            !tagMatchesNeedle &&
            finalizedChildren.length === 0 &&
            visibleEntities.length === 0 &&
            visibleFiles.length === 0
        ) {
            continue;
        }

        const totalEntityCount =
            needle.length === 0 || tagMatchesNeedle
                ? internalNode.itemKeys.size
                : countVisibleItems(visibleEntities, visibleFiles, finalizedChildren);

        result.push({
            children: finalizedChildren,
            directEntities: visibleEntities,
            directFiles: visibleFiles,
            key: internalNode.key,
            name: internalNode.name,
            path: internalNode.path,
            totalEntityCount,
        });
    }
    result.sort((left, right) => compareTagNodes(left, right, sortBy));
    return result;
}

function countVisibleItems(directEntities, directFiles, children) {
    /** @type {Set<string>} */
    const keys = new Set();
    for (const entity of directEntities) {
        keys.add(`e:${entity.id}`);
    }
    for (const file of directFiles) {
        keys.add(`f:${file.relativePath}`);
    }
    const stack = [...children];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) {
            continue;
        }
        for (const entity of node.directEntities) {
            keys.add(`e:${entity.id}`);
        }
        for (const file of node.directFiles ?? []) {
            keys.add(`f:${file.relativePath}`);
        }
        for (const child of node.children) {
            stack.push(child);
        }
    }
    return keys.size;
}
