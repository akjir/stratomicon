// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure hierarchical image tag normalization, tree construction, multi-tag AND filtering,
 * autocomplete suggestion ranking, and batch-selection summaries for `app-gallery`.
 */

export const MAX_TAG_DEPTH = 32;
export const MAX_TAG_LENGTH = 256;
export const MAX_TAGS_PER_FILE = 128;

const FORBIDDEN_TAG_CHARS_PATTERN =
    /[\s#,;\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const UTF8_ENCODER = new TextEncoder();

/**
 * @typedef {{
 *   children: Array<GalleryTagTreeNode>,
 *   count: number,
 *   fullKey: string,
 *   fullTag: string,
 *   name: string,
 * }} GalleryTagTreeNode
 */

/**
 * Recomputes sorted rolled-up hierarchical tag counts from a path-to-tag-detail map.
 * @param {Map<string, { tags?: ReadonlyArray<string> }>} tagsByPath Indexed image tag details.
 * @returns {Array<VaultTagCount>}
 */
export function buildTagCountsFromMap(tagsByPath) {
    /** @type {Map<string, { count: number, tag: string }>} */
    const countsByKey = new Map();
    for (const detail of tagsByPath.values()) {
        const rawTags = Array.isArray(detail?.tags) ? detail.tags : [];
        if (rawTags.length === 0) {
            continue;
        }
        /** @type {Set<string>} */
        const seenForFile = new Set();
        for (const rawTag of rawTags) {
            const normalized = normalizeTagInput(rawTag);
            if (normalized === null) {
                continue;
            }
            const segments = normalized.split("/");
            let prefixTag = "";
            let prefixKey = "";
            for (let index = 0; index < segments.length; index += 1) {
                const segment = segments[index];
                prefixTag = index === 0 ? segment : `${prefixTag}/${segment}`;
                prefixKey = index === 0 ? segment.toLowerCase() : `${prefixKey}/${segment.toLowerCase()}`;
                if (seenForFile.has(prefixKey)) {
                    continue;
                }
                seenForFile.add(prefixKey);
                const existing = countsByKey.get(prefixKey);
                if (existing) {
                    existing.count += 1;
                } else {
                    countsByKey.set(prefixKey, { count: 1, tag: prefixTag });
                }
            }
        }
    }
    return [...countsByKey.entries()]
        .map(([key, entry]) => ({ count: entry.count, key, tag: entry.tag }))
        .sort((left, right) => left.key.localeCompare(right.key));
}

/**
 * Builds a deterministic collapsible hierarchical tag tree from rolled-up `VaultTagCount` rows.
 * @param {ReadonlyArray<VaultTagCount>} tagCounts Rolled-up tag counts.
 * @returns {Array<GalleryTagTreeNode>}
 */
export function buildTagTree(tagCounts) {
    /** @type {Map<string, GalleryTagTreeNode>} */
    const nodesByKey = new Map();
    /** @type {Array<GalleryTagTreeNode>} */
    const roots = [];

    const ensureNode = (fullTag) => {
        const segments = fullTag.split("/");
        /** @type {GalleryTagTreeNode | null} */
        let parentNode = null;
        let currentTag = "";
        let currentKey = "";
        for (let index = 0; index < segments.length; index += 1) {
            const segment = segments[index];
            currentTag = index === 0 ? segment : `${currentTag}/${segment}`;
            currentKey = index === 0 ? segment.toLowerCase() : `${currentKey}/${segment.toLowerCase()}`;
            let node = nodesByKey.get(currentKey) ?? null;
            if (node === null) {
                node = {
                    children: [],
                    count: 0,
                    fullKey: currentKey,
                    fullTag: currentTag,
                    name: segment,
                };
                nodesByKey.set(currentKey, node);
                if (parentNode === null) {
                    roots.push(node);
                } else {
                    parentNode.children.push(node);
                }
            }
            parentNode = node;
        }
        return parentNode;
    };

    for (const entry of tagCounts ?? []) {
        if (!entry || typeof entry.tag !== "string" || entry.tag.length === 0) {
            continue;
        }
        const node = ensureNode(entry.tag);
        if (node !== null) {
            node.count = Number.isFinite(entry.count) && entry.count > 0 ? entry.count : 0;
        }
    }

    sortTreeNodes(roots);
    return roots;
}

/**
 * Aggregates all tags present across `selectedPaths` with per-selection occurrence counts.
 * @param {ReadonlyArray<string>} selectedPaths Selected image relative paths.
 * @param {Map<string, { tags?: ReadonlyArray<string> }>} tagsByPath Indexed image tag details.
 * @returns {Array<{ count: number, key: string, tag: string }>}
 */
export function collectSelectedImagesTagSummary(selectedPaths, tagsByPath) {
    /** @type {Map<string, { count: number, tag: string }>} */
    const byKey = new Map();
    for (const path of selectedPaths ?? []) {
        const detail = tagsByPath.get(path);
        const tags = Array.isArray(detail?.tags) ? detail.tags : [];
        for (const tag of tags) {
            const key = normalizeTagKey(tag);
            if (key.length === 0) {
                continue;
            }
            const existing = byKey.get(key);
            if (existing) {
                existing.count += 1;
            } else {
                byKey.set(key, { count: 1, tag });
            }
        }
    }
    return [...byKey.entries()]
        .map(([key, entry]) => ({ count: entry.count, key, tag: entry.tag }))
        .sort((left, right) => {
            if (right.count !== left.count) {
                return right.count - left.count;
            }
            return left.key.localeCompare(right.key);
        });
}

/**
 * Counts how many images in `allImages` currently carry zero tags.
 * @param {ReadonlyArray<VaultFileEntry>} allImages Vault image entries.
 * @param {Map<string, { tags?: ReadonlyArray<string> }>} tagsByPath Indexed image tag details.
 * @returns {number}
 */
export function countUntaggedImages(allImages, tagsByPath) {
    let count = 0;
    for (const entry of allImages ?? []) {
        const tags = tagsByPath.get(entry.relativePath)?.tags;
        if (!Array.isArray(tags) || tags.length === 0) {
            count += 1;
        }
    }
    return count;
}

/**
 * Filters a hierarchical tag tree to branches whose tag or descendants match `rawQuery`.
 * @param {ReadonlyArray<GalleryTagTreeNode>} nodes Root tree nodes.
 * @param {string} rawQuery User filter query.
 * @returns {Array<GalleryTagTreeNode>}
 */
export function filterTagTree(nodes, rawQuery) {
    const query = String(rawQuery ?? "").trim().replace(/^#+/, "").toLowerCase();
    if (query.length === 0) {
        return [...(nodes ?? [])];
    }
    /** @type {Array<GalleryTagTreeNode>} */
    const filtered = [];
    for (const node of nodes ?? []) {
        const matchingChildren = filterTagTree(node.children, query);
        if (node.fullKey.includes(query) || matchingChildren.length > 0) {
            filtered.push({
                ...node,
                children: matchingChildren,
            });
        }
    }
    return filtered;
}

/**
 * Formats a `FileTagSource` discriminator into Sentence-case UI text.
 * @param {FileTagSource | string | null | undefined} source On-disk tag metadata source.
 * @returns {string}
 */
export function formatTagSourceLabel(source) {
    if (source === "sidecar") {
        return "XMP sidecar";
    }
    if (source === "embedded") {
        return "Embedded XMP";
    }
    return "No tags";
}

/**
 * Returns true when an image's tag list satisfies the active multi-tag AND / untagged filters.
 * Selecting a parent tag (`"travel"`) matches both `"Travel"` and descendants (`"Travel/Italy"`).
 * @param {ReadonlyArray<string> | null | undefined} imageTags Tags on one image.
 * @param {ReadonlyArray<string>} selectedTagKeys Lowercase selected tag keys.
 * @param {boolean} untaggedOnly True when filtering strictly to untagged images.
 * @returns {boolean}
 */
export function matchesTagFilters(imageTags, selectedTagKeys, untaggedOnly) {
    const tags = Array.isArray(imageTags) ? imageTags : [];
    if (untaggedOnly) {
        return tags.length === 0;
    }
    if (!Array.isArray(selectedTagKeys) || selectedTagKeys.length === 0) {
        return true;
    }
    if (tags.length === 0) {
        return false;
    }
    const lowered = tags.map((tag) => normalizeTagKey(tag));
    for (const requiredKey of selectedTagKeys) {
        const prefix = `${requiredKey}/`;
        let matched = false;
        for (const candidate of lowered) {
            if (candidate === requiredKey || candidate.startsWith(prefix)) {
                matched = true;
                break;
            }
        }
        if (!matched) {
            return false;
        }
    }
    return true;
}

/**
 * Normalizes and validates one user-entered hierarchical tag (`#Travel/Europe/Italy` -> `Travel/Europe/Italy`),
 * returning `null` when empty or violating depth (`32`), UTF-8 length (`256`), or character rules.
 * @param {unknown} rawTag Candidate tag string.
 * @returns {string | null}
 */
export function normalizeTagInput(rawTag) {
    if (typeof rawTag !== "string") {
        return null;
    }
    const trimmed = rawTag.trim().replace(/^#+/, "").replace(/\\/g, "/");
    if (trimmed.length === 0) {
        return null;
    }
    if (FORBIDDEN_TAG_CHARS_PATTERN.test(trimmed)) {
        return null;
    }
    if (UTF8_ENCODER.encode(trimmed).byteLength > MAX_TAG_LENGTH) {
        return null;
    }
    const segments = trimmed.split("/");
    if (segments.length === 0 || segments.length > MAX_TAG_DEPTH) {
        return null;
    }
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return null;
        }
    }
    return segments.join("/");
}

/**
 * Returns the canonical lowercase comparison key for a hierarchical tag.
 * @param {unknown} rawTag Candidate tag string.
 * @returns {string}
 */
export function normalizeTagKey(rawTag) {
    return typeof rawTag === "string" ? rawTag.trim().replace(/^#+/, "").toLowerCase() : "";
}

/**
 * Parses comma- or whitespace-separated tag entries into deduplicated valid tags and invalid tokens.
 * @param {string} rawText Input box text.
 * @returns {{ invalid: Array<string>, valid: Array<string> }}
 */
export function parseTagInputList(rawText) {
    const tokens = String(rawText ?? "")
        .split(/[\s,;]+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0);
    /** @type {Set<string>} */
    const seenKeys = new Set();
    /** @type {Array<string>} */
    const valid = [];
    /** @type {Array<string>} */
    const invalid = [];
    for (const token of tokens) {
        const normalized = normalizeTagInput(token);
        if (normalized === null) {
            invalid.push(token);
            continue;
        }
        const key = normalized.toLowerCase();
        if (!seenKeys.has(key)) {
            seenKeys.add(key);
            valid.push(normalized);
        }
    }
    return { invalid, valid };
}

/**
 * Ranks existing vault tags as autocomplete suggestions for `rawQuery`, excluding already-applied keys.
 * @param {string} rawQuery Current user input.
 * @param {ReadonlyArray<VaultTagCount>} tagCounts All indexed tag counts.
 * @param {Set<string>} excludeKeys Lowercase keys already present on target image.
 * @param {number} [limit] Maximum number of suggestions to return.
 * @returns {Array<VaultTagCount>}
 */
export function suggestHierarchicalTags(rawQuery, tagCounts, excludeKeys, limit = 8) {
    const query = String(rawQuery ?? "").trim().replace(/^#+/, "").toLowerCase();
    /** @type {Array<{ entry: VaultTagCount, score: number }>} */
    const matches = [];
    for (const entry of tagCounts ?? []) {
        if (!entry || typeof entry.key !== "string" || excludeKeys.has(entry.key)) {
            continue;
        }
        if (query.length === 0) {
            matches.push({ entry, score: 2 });
            continue;
        }
        if (entry.key.startsWith(query)) {
            matches.push({ entry, score: 0 });
        } else if (entry.key.includes(query)) {
            matches.push({ entry, score: 1 });
        }
    }
    matches.sort((left, right) => {
        if (left.score !== right.score) {
            return left.score - right.score;
        }
        if (right.entry.count !== left.entry.count) {
            return right.entry.count - left.entry.count;
        }
        return left.entry.key.localeCompare(right.entry.key);
    });
    return matches.slice(0, limit).map((item) => item.entry);
}

/**
 * Recursively sorts tag tree nodes case-insensitively by segment name.
 * @param {Array<GalleryTagTreeNode>} nodes Mutable sibling node list.
 */
function sortTreeNodes(nodes) {
    nodes.sort((left, right) =>
        left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
    );
    for (const node of nodes) {
        if (node.children.length > 0) {
            sortTreeNodes(node.children);
        }
    }
}
