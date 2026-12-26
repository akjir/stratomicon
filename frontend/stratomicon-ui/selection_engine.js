// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure multi-selection, focus cursor, keyboard range extension, and marquee rectangle
 * hit-testing state machine for list, grid, tree, and column views.
 */

/**
 * Clears all selected items while preserving `cursorId` if desired.
 * @param {UiSelectionState} state Mutable selection state.
 * @param {{ keepCursor?: boolean }} [options] Optional cursor preservation flag.
 */
export function clearSelection(state, options = {}) {
    const safeOptions = options ?? {};
    state.selectedIds.clear();
    state.anchorId = null;
    if (!safeOptions.keepCursor) {
        state.cursorId = null;
    }
}

/**
 * Normalizes two pointer corner coordinates into an axis-aligned rectangle.
 * @param {number} startX Drag start X coordinate.
 * @param {number} startY Drag start Y coordinate.
 * @param {number} currentX Current pointer X coordinate.
 * @param {number} currentY Current pointer Y coordinate.
 * @returns {UiSelectionRect}
 */
export function computeNormalizedRect(startX, startY, currentX, currentY) {
    const safeStartX = Number.isFinite(startX) ? startX : 0;
    const safeStartY = Number.isFinite(startY) ? startY : 0;
    const safeCurrentX = Number.isFinite(currentX) ? currentX : 0;
    const safeCurrentY = Number.isFinite(currentY) ? currentY : 0;
    const left = Math.min(safeStartX, safeCurrentX);
    const right = Math.max(safeStartX, safeCurrentX);
    const top = Math.min(safeStartY, safeCurrentY);
    const bottom = Math.max(safeStartY, safeCurrentY);
    return {
        bottom,
        height: bottom - top,
        left,
        right,
        top,
        width: right - left,
    };
}

/**
 * Creates a monomorphic selection state object.
 * @returns {UiSelectionState}
 */
export function createSelectionState() {
    return {
        anchorId: null,
        cursorId: null,
        selectedIds: new Set(),
    };
}

/**
 * Returns selected item IDs, optionally ordered and filtered by `visibleIds`.
 * @param {UiSelectionState} state Selection state.
 * @param {ReadonlyArray<string> | null} [visibleIds] Optional display-order ID list.
 * @returns {Array<string>}
 */
export function getSelectedIds(state, visibleIds = null) {
    if (state.selectedIds.size === 0) {
        return [];
    }
    if (!Array.isArray(visibleIds)) {
        return Array.from(state.selectedIds);
    }
    /** @type {Array<string>} */
    const ordered = [];
    for (const id of visibleIds) {
        if (state.selectedIds.has(id)) {
            ordered.push(id);
        }
    }
    return ordered;
}

/**
 * Moves the focus cursor through `visibleIds` by `delta` (`Shift` extends, `Ctrl` preserves selection).
 * @param {UiSelectionState} state Mutable selection state.
 * @param {ReadonlyArray<string>} visibleIds Ordered visible item IDs.
 * @param {number} delta Index offset (or large signed value for Home/End).
 * @param {{ extend?: boolean, preserveSelection?: boolean }} [options] Keyboard modifier flags.
 * @returns {string | null}
 */
export function moveCursor(state, visibleIds, delta, options = {}) {
    if (typeof delta !== "number" || !Number.isFinite(delta)) {
        return state.cursorId;
    }
    if (visibleIds.length === 0) {
        clearSelection(state);
        return null;
    }
    const safeOptions = options ?? {};
    const step = Math.trunc(delta);
    const currentIndex = resolveCursorIndex(state, visibleIds);
    const rawTarget =
        currentIndex < 0 ? (step >= 0 ? 0 : visibleIds.length - 1) : currentIndex + step;
    const targetIndex = Math.max(0, Math.min(visibleIds.length - 1, rawTarget));
    const targetId = visibleIds[targetIndex];

    if (safeOptions.extend) {
        if (state.anchorId === null && currentIndex >= 0) {
            state.anchorId = visibleIds[currentIndex];
        }
        selectRange(state, visibleIds, targetId, false);
        return targetId;
    }
    if (safeOptions.preserveSelection) {
        state.cursorId = targetId;
        if (state.anchorId === null) {
            state.anchorId = targetId;
        }
        return targetId;
    }
    selectSingle(state, targetId);
    return targetId;
}

/**
 * Prunes any selected, cursor, or anchor IDs that no longer exist in `visibleIds`.
 * @param {UiSelectionState} state Mutable selection state.
 * @param {ReadonlyArray<string>} visibleIds Current visible item IDs.
 */
export function reconcileSelection(state, visibleIds) {
    if (state.selectedIds.size === 0 && state.cursorId === null && state.anchorId === null) {
        return;
    }
    const present = new Set(visibleIds);
    for (const id of state.selectedIds) {
        if (!present.has(id)) {
            state.selectedIds.delete(id);
        }
    }
    if (state.cursorId !== null && !present.has(state.cursorId)) {
        const remainingSelected = visibleIds.find((id) => state.selectedIds.has(id));
        state.cursorId = remainingSelected ?? visibleIds[0] ?? null;
    }
    if (state.anchorId !== null && !present.has(state.anchorId)) {
        state.anchorId = state.cursorId;
    }
}

/**
 * Selects every ID in `visibleIds` (`Ctrl+A`).
 * @param {UiSelectionState} state Mutable selection state.
 * @param {ReadonlyArray<string>} visibleIds Ordered visible item IDs.
 */
export function selectAll(state, visibleIds) {
    state.selectedIds.clear();
    for (const id of visibleIds) {
        state.selectedIds.add(id);
    }
    if (visibleIds.length === 0) {
        state.anchorId = null;
        state.cursorId = null;
        return;
    }
    if (state.anchorId === null || !state.selectedIds.has(state.anchorId)) {
        state.anchorId = visibleIds[0];
    }
    if (state.cursorId === null || !state.selectedIds.has(state.cursorId)) {
        state.cursorId = visibleIds[visibleIds.length - 1];
    }
}

/**
 * Updates selection from an axis-aligned marquee rectangle intersecting item bounding rects.
 * @param {UiSelectionState} state Mutable selection state.
 * @param {ReadonlyArray<{ id: string, rect: { bottom: number, left: number, right: number, top: number } }>} itemRects Item geometry snapshots.
 * @param {{ bottom: number, left: number, right: number, top: number }} marqueeRect Normalized marquee bounds.
 * @param {boolean | { additive?: boolean, baseSelectedIds?: Iterable<string> | null }} [options] Marquee mode or options.
 */
export function selectByMarqueeRect(state, itemRects, marqueeRect, options = {}) {
    const isBooleanOption = typeof options === "boolean";
    const additive = isBooleanOption ? options : Boolean(options?.additive);
    const baseSelectedIds =
        !isBooleanOption && options?.baseSelectedIds ? options.baseSelectedIds : null;

    if (!additive) {
        state.selectedIds.clear();
    } else if (baseSelectedIds !== null && baseSelectedIds !== state.selectedIds) {
        state.selectedIds.clear();
        for (const id of baseSelectedIds) {
            state.selectedIds.add(id);
        }
    }

    /** @type {string | null} */
    let firstHit = null;
    /** @type {string | null} */
    let lastHit = null;
    for (const item of itemRects) {
        if (!rectsIntersect(item.rect, marqueeRect)) {
            continue;
        }
        state.selectedIds.add(item.id);
        if (firstHit === null) {
            firstHit = item.id;
        }
        lastHit = item.id;
    }

    if (!additive) {
        state.anchorId = firstHit;
        state.cursorId = lastHit;
        return;
    }
    if (lastHit !== null) {
        state.cursorId = lastHit;
        if (state.anchorId === null) {
            state.anchorId = firstHit;
        }
    }
}

/**
 * Selects an inclusive range between `state.anchorId` and `targetId` (`Shift+Click` / `Shift+Arrow`).
 * @param {UiSelectionState} state Mutable selection state.
 * @param {ReadonlyArray<string>} visibleIds Ordered visible item IDs.
 * @param {string} targetId Range endpoint ID.
 * @param {boolean} additive When true, preserves items selected outside the range.
 */
export function selectRange(state, visibleIds, targetId, additive) {
    const targetIndex = visibleIds.indexOf(targetId);
    if (targetIndex < 0) {
        return;
    }
    const anchorIndex = state.anchorId !== null ? visibleIds.indexOf(state.anchorId) : -1;
    const startAnchor = anchorIndex >= 0 ? anchorIndex : targetIndex;
    const from = Math.min(startAnchor, targetIndex);
    const to = Math.max(startAnchor, targetIndex);

    if (!additive) {
        state.selectedIds.clear();
    }
    for (let index = from; index <= to; index += 1) {
        state.selectedIds.add(visibleIds[index]);
    }
    state.anchorId = visibleIds[startAnchor];
    state.cursorId = targetId;
}

/**
 * Replaces the selection with a single `id` and sets both cursor and anchor to `id`.
 * @param {UiSelectionState} state Mutable selection state.
 * @param {string} id Item identifier.
 */
export function selectSingle(state, id) {
    state.selectedIds.clear();
    state.selectedIds.add(id);
    state.anchorId = id;
    state.cursorId = id;
}

/**
 * Toggles `id` membership (`Ctrl+Click` / `Ctrl+Space`) while moving cursor to `id`.
 * @param {UiSelectionState} state Mutable selection state.
 * @param {string} id Item identifier.
 */
export function toggleItem(state, id) {
    if (state.selectedIds.has(id)) {
        state.selectedIds.delete(id);
    } else {
        state.selectedIds.add(id);
    }
    state.cursorId = id;
    state.anchorId = id;
}

/**
 * Returns true when two axis-aligned rectangles overlap with positive area.
 * @param {{ bottom: number, left: number, right: number, top: number }} first First rectangle.
 * @param {{ bottom: number, left: number, right: number, top: number }} second Second rectangle.
 * @returns {boolean}
 */
function rectsIntersect(first, second) {
    if (!first || !second) {
        return false;
    }
    const hasPositiveArea =
        first.right > first.left &&
        first.bottom > first.top &&
        second.right > second.left &&
        second.bottom > second.top;
    if (!hasPositiveArea) {
        return false;
    }
    return (
        first.left < second.right &&
        first.right > second.left &&
        first.top < second.bottom &&
        first.bottom > second.top
    );
}

/**
 * Resolves the active cursor index within `visibleIds`, falling back to the first visible selected item.
 * @param {UiSelectionState} state Selection state.
 * @param {ReadonlyArray<string>} visibleIds Ordered visible item IDs.
 * @returns {number}
 */
function resolveCursorIndex(state, visibleIds) {
    if (state.cursorId !== null) {
        const cursorIndex = visibleIds.indexOf(state.cursorId);
        if (cursorIndex >= 0) {
            return cursorIndex;
        }
    }
    if (state.selectedIds.size > 0) {
        return visibleIds.findIndex((id) => state.selectedIds.has(id));
    }
    return -1;
}
