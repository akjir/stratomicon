// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, cycle-safe context-menu normalization and overflow budgeting shared between the host
 * App Shell (`frontend/shared/context_menu.js`) and sandboxed external plugin iframes.
 */

const DEFAULT_MAX_TOP_LEVEL_ITEMS = 16;
const DEFAULT_OVERFLOW_LABEL = "More";
const MAX_SUBMENU_DEPTH = 4;
const MAX_TRAVERSAL_DEPTH = 16;
const MAX_TRAVERSAL_NODES = 512;

/**
 * Normalizes separators, flattens items nested past `maxDepth`, strips decorative separators when
 * tight against `maxItems`, and folds excess top-level items into a `"More"` overflow submenu while
 * staying strictly within `maxItems` total nodes and `maxDepth` nesting depth.
 * @param {ReadonlyArray<ContextMenuItem> | null | undefined} rawItems Candidate context menu items.
 * @param {{ maxDepth?: number, maxItems?: number, maxTopLevelItems?: number, overflowLabel?: string }} [options] Budget parameters.
 * @returns {Array<ContextMenuItem>}
 */
export function budgetContextMenuItems(rawItems, options = {}) {
    const maxDepth =
        typeof options.maxDepth === "number" && Number.isFinite(options.maxDepth)
            ? Math.max(1, Math.min(MAX_SUBMENU_DEPTH, Math.floor(options.maxDepth)))
            : MAX_SUBMENU_DEPTH;
    const maxItems =
        typeof options.maxItems === "number" && Number.isFinite(options.maxItems)
            ? Math.max(1, Math.floor(options.maxItems))
            : 32;
    const maxTopLevelItems =
        typeof options.maxTopLevelItems === "number" && Number.isFinite(options.maxTopLevelItems)
            ? Math.max(2, Math.min(maxItems, Math.floor(options.maxTopLevelItems)))
            : Math.min(DEFAULT_MAX_TOP_LEVEL_ITEMS, maxItems);
    const overflowLabel =
        typeof options.overflowLabel === "string" && options.overflowLabel.trim().length > 0
            ? options.overflowLabel.trim()
            : DEFAULT_OVERFLOW_LABEL;

    const visitedArrays = new WeakSet();
    let visitedNodeCount = 0;

    /**
     * @param {ReadonlyArray<any>} items
     * @param {number} depth
     * @param {number} [rawDepth]
     * @returns {Array<ContextMenuItem>}
     */
    const flattenAtDepth = (items, depth, rawDepth = 1) => {
        if (!Array.isArray(items) || rawDepth > MAX_TRAVERSAL_DEPTH || visitedArrays.has(items)) {
            return [];
        }
        visitedArrays.add(items);
        /** @type {Array<ContextMenuItem>} */
        const out = [];
        try {
            for (const item of items) {
                if (visitedNodeCount >= MAX_TRAVERSAL_NODES) {
                    break;
                }
                if (!item || typeof item !== "object") {
                    continue;
                }
                visitedNodeCount += 1;
                if (item.type === "separator") {
                    out.push({ type: "separator" });
                    continue;
                }
                if (Array.isArray(item.children)) {
                    if (item.children.length === 0) {
                        if (typeof item.onSelect === "function") {
                            const leaf = { ...item };
                            delete leaf.children;
                            out.push(leaf);
                        }
                        continue;
                    }
                    if (depth >= maxDepth) {
                        const flattenedLeaves = flattenAtDepth(item.children, depth, rawDepth + 1);
                        for (const child of flattenedLeaves) {
                            if (child.type !== "separator") {
                                out.push(child);
                            }
                        }
                        continue;
                    }
                    const normalizedChildren = normalizeMenuItems(
                        flattenAtDepth(item.children, depth + 1, rawDepth + 1)
                    );
                    if (normalizedChildren.length === 0) {
                        continue;
                    }
                    out.push({
                        ...item,
                        children: normalizedChildren,
                    });
                    continue;
                }
                out.push({ ...item });
            }
        } finally {
            visitedArrays.delete(items);
        }
        return normalizeMenuItems(out);
    };

    /**
     * @param {ReadonlyArray<ContextMenuItem>} items
     * @returns {number}
     */
    const countNodes = (items) => {
        let total = 0;
        for (const item of items) {
            total += 1;
            if (item.type !== "separator" && Array.isArray(item.children) && item.children.length > 0) {
                total += countNodes(item.children);
            }
        }
        return total;
    };

    /**
     * @param {ReadonlyArray<ContextMenuItem>} items
     * @returns {Array<ContextMenuItem>}
     */
    const stripAllSeparators = (items) => {
        /** @type {Array<ContextMenuItem>} */
        const out = [];
        for (const item of items) {
            if (item.type === "separator") {
                continue;
            }
            if (Array.isArray(item.children) && item.children.length > 0) {
                const strippedChildren = stripAllSeparators(item.children);
                if (strippedChildren.length > 0) {
                    out.push({ ...item, children: strippedChildren });
                }
            } else {
                out.push(item);
            }
        }
        return out;
    };

    /**
     * @param {ReadonlyArray<ContextMenuItem>} items
     * @param {{ count: number }} remaining
     * @returns {Array<ContextMenuItem>}
     */
    const trimToBudget = (items, remaining) => {
        /** @type {Array<ContextMenuItem>} */
        const out = [];
        for (const item of items) {
            if (remaining.count <= 0) {
                break;
            }
            if (item.type === "separator") {
                if (
                    out.length === 0 ||
                    out[out.length - 1].type === "separator" ||
                    remaining.count <= 1
                ) {
                    continue;
                }
                remaining.count -= 1;
                out.push(item);
                continue;
            }
            remaining.count -= 1;
            if (Array.isArray(item.children) && item.children.length > 0) {
                const trimmedChildren = trimToBudget(item.children, remaining);
                if (trimmedChildren.length > 0) {
                    out.push({ ...item, children: trimmedChildren });
                } else {
                    remaining.count += 1;
                }
            } else {
                out.push(item);
            }
        }
        while (out.length > 0 && out[out.length - 1].type === "separator") {
            out.pop();
            remaining.count += 1;
        }
        return out;
    };

    let normalized = flattenAtDepth(rawItems ?? [], 1);
    if (countNodes(normalized) > maxItems) {
        normalized = stripAllSeparators(normalized);
    }

    if (maxDepth >= 2 && normalized.length > maxTopLevelItems) {
        const directLimit = Math.max(1, maxTopLevelItems - 1);
        const leading = normalizeMenuItems(normalized.slice(0, directLimit));
        const overflowRaw = normalizeMenuItems(flattenAtDepth(normalized.slice(directLimit), 2));
        if (overflowRaw.length > 0) {
            const folded = [
                ...leading,
                {
                    children: overflowRaw,
                    label: overflowLabel,
                },
            ];
            normalized =
                countNodes(folded) > maxItems ? stripAllSeparators(folded) : folded;
        }
    }

    if (countNodes(normalized) <= maxItems) {
        return normalized;
    }
    return trimToBudget(normalized, { count: maxItems });
}

/**
 * Strips null entries, leading/trailing separators, and consecutive duplicate separators.
 * @param {ReadonlyArray<ContextMenuItem | null | undefined> | null | undefined} rawItems Candidate menu items.
 * @returns {Array<ContextMenuItem>}
 */
export function normalizeMenuItems(rawItems) {
    /** @type {Array<ContextMenuItem>} */
    const cleaned = [];
    for (const item of rawItems ?? []) {
        if (!item) {
            continue;
        }
        if (item.type === "separator") {
            if (cleaned.length === 0 || cleaned[cleaned.length - 1].type === "separator") {
                continue;
            }
            cleaned.push(item);
            continue;
        }
        cleaned.push(item);
    }
    while (cleaned.length > 0 && cleaned[cleaned.length - 1].type === "separator") {
        cleaned.pop();
    }
    return cleaned;
}
