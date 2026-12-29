// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure bounded per-window Back/Forward navigation history stack for the optional Core
 * `app-graph` plugin.
 */

/** @typedef {import("./graph_state.js").GraphViewMode} GraphViewMode */

/**
 * @typedef {{
 *   centerEntityId: string | null,
 *   mode: GraphViewMode,
 *   selectedNodeId: string | null,
 * }} GraphHistoryEntry
 */

export const MAX_NAV_HISTORY = 50;

/**
 * Creates a bounded per-window Back/Forward navigation history stack.
 * @param {number} [maxEntries] Maximum retained history entries.
 */
export function createGraphHistoryStack(maxEntries = MAX_NAV_HISTORY) {
    const capacity = Math.max(2, Math.trunc(maxEntries));
    /** @type {Array<GraphHistoryEntry>} */
    const entries = [];
    let cursor = -1;

    const normalizeEntry = (entry) => ({
        centerEntityId:
            typeof entry?.centerEntityId === "string" && entry.centerEntityId.length > 0
                ? entry.centerEntityId
                : null,
        mode: /** @type {GraphViewMode} */ (entry?.mode === "local" ? "local" : "global"),
        selectedNodeId:
            typeof entry?.selectedNodeId === "string" && entry.selectedNodeId.length > 0
                ? entry.selectedNodeId
                : null,
    });

    const isSameEntry = (left, right) =>
        left.mode === right.mode &&
        left.centerEntityId === right.centerEntityId &&
        left.selectedNodeId === right.selectedNodeId;

    return {
        canBack() {
            return cursor > 0;
        },
        canForward() {
            return cursor >= 0 && cursor < entries.length - 1;
        },
        clear() {
            entries.length = 0;
            cursor = -1;
        },
        current() {
            return cursor >= 0 && cursor < entries.length ? { ...entries[cursor] } : null;
        },
        goBack() {
            if (cursor <= 0) {
                return null;
            }
            cursor -= 1;
            return { ...entries[cursor] };
        },
        goForward() {
            if (cursor < 0 || cursor >= entries.length - 1) {
                return null;
            }
            cursor += 1;
            return { ...entries[cursor] };
        },
        push(rawEntry) {
            const nextEntry = normalizeEntry(rawEntry);
            if (cursor >= 0 && isSameEntry(entries[cursor], nextEntry)) {
                return false;
            }
            if (cursor < entries.length - 1) {
                entries.splice(cursor + 1);
            }
            entries.push(nextEntry);
            if (entries.length > capacity) {
                entries.shift();
            }
            cursor = entries.length - 1;
            return true;
        },
    };
}
