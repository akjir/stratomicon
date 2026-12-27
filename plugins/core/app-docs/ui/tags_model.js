// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free hierarchical `tag1/subtag` normalization, tree aggregation, rolled-up deduplicated
 * entity counts, sorting, and filtering for the `app-docs` Tags drawer.
 */

import { getEntityTags } from "./nom_ast_helpers.js";

export const MAX_TAG_DEPTH = 8;
export const MAX_TAG_LENGTH = 64;

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;
const LEADING_HASH_PATTERN = /^#+/;

/**
 * @typedef {{
 *   children: Array<TagTreeNode>,
 *   directEntities: Array<EntitySummary>,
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
 * with deduplicated rolled-up entity counts, sorting (`"name"` or `"count"`), and live filtering.
 * @param {Array<EntitySummary> | null | undefined} entities Indexed vault entity summaries.
 * @param {{ filterQuery?: string, sortBy?: "count" | "name" }} [options] Sort and filter options.
 * @returns {TagTreeRoot}
 */
export function buildHierarchicalTagTree(entities, options = {}) {
    const sortBy = options?.sortBy === "count" ? "count" : "name";
    const needle =
        typeof options?.filterQuery === "string" ? options.filterQuery.trim().toLowerCase() : "";

    /** @type {Map<string, { children: Map<string, any>, directEntityMap: Map<string, EntitySummary>, entityIds: Set<string>, key: string, name: string, path: string }>} */
    const rootChildren = new Map();
    /** @type {Set<string>} */
    const uniqueTagKeys = new Set();

    for (const entity of entities ?? []) {
        if (!entity || typeof entity.id !== "string" || entity.id.length === 0) {
            continue;
        }
        const rawTags = getEntityTags(entity.fields);
        for (const rawTag of rawTags) {
            const normalized = normalizeTagString(rawTag);
            if (normalized.length === 0) {
                continue;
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
                        entityIds: new Set(),
                        key: keyPath,
                        name: segment,
                        path: displayPath,
                    };
                    childrenMap.set(lowerSegment, node);
                }
                node.entityIds.add(entity.id);
                uniqueTagKeys.add(keyPath);
                childrenMap = node.children;
                leafNode = node;
            }
            if (leafNode !== null && !leafNode.directEntityMap.has(entity.id)) {
                leafNode.directEntityMap.set(entity.id, entity);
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
 * Normalizes a single flat or hierarchical (`tag1/subtag`) tag string by stripping leading `#`,
 * trimming segments, collapsing empty slash segments, and enforcing bounds/control-char hygiene.
 * @param {unknown} rawTag Candidate tag string.
 * @returns {string}
 */
export function normalizeTagString(rawTag) {
    if (typeof rawTag !== "string") {
        return "";
    }
    const stripped = rawTag.trim().replace(LEADING_HASH_PATTERN, "").trim();
    if (stripped.length === 0 || CONTROL_CHARS_PATTERN.test(stripped)) {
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
    return joined.length <= MAX_TAG_LENGTH ? joined : "";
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
            return titleDiff !== 0 ? titleDiff : left.relativePath.localeCompare(right.relativePath);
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

        if (
            needle.length > 0 &&
            !tagMatchesNeedle &&
            finalizedChildren.length === 0 &&
            visibleEntities.length === 0
        ) {
            continue;
        }

        const totalEntityCount =
            needle.length === 0 || tagMatchesNeedle
                ? internalNode.entityIds.size
                : countVisibleEntities(visibleEntities, finalizedChildren);

        result.push({
            children: finalizedChildren,
            directEntities: visibleEntities,
            key: internalNode.key,
            name: internalNode.name,
            path: internalNode.path,
            totalEntityCount,
        });
    }
    result.sort((left, right) => compareTagNodes(left, right, sortBy));
    return result;
}

function countVisibleEntities(directEntities, children) {
    /** @type {Set<string>} */
    const ids = new Set();
    for (const entity of directEntities) {
        ids.add(entity.id);
    }
    const stack = [...children];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) {
            continue;
        }
        for (const entity of node.directEntities) {
            ids.add(entity.id);
        }
        for (const child of node.children) {
            stack.push(child);
        }
    }
    return ids.size;
}
