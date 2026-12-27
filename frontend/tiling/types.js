// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared constants, numeric bounds, safe-key guards, and factory helpers for the Stratomicon
 * Tile App Shell.
 */

export const DEFAULT_BOTTOM_DRAWER_HEIGHT_PX = 160;
export const DEFAULT_GAP_PX = 6;
export const DEFAULT_LEFT_DRAWER_WIDTH_PX = 228;
export const DEFAULT_MIN_TILE_HEIGHT_PX = 180;
export const DEFAULT_MIN_TILE_WIDTH_PX = 280;
export const DEFAULT_OUTER_GAP_PX = 6;
export const DEFAULT_RIGHT_DRAWER_WIDTH_PX = 236;
export const DEFAULT_VISIBLE_WORKSPACES = 5;
export const DRAWER_MAX_HEIGHT_PX = 340;
export const DRAWER_MAX_WIDTH_PX = 360;
export const DRAWER_MIN_HEIGHT_PX = 100;
export const DRAWER_MIN_WIDTH_PX = 160;
export const DRAWER_OPEN_STATE_KEYS = Object.freeze(
    /** @type {const} */ (["bottomOpen", "leftOpen", "rightOpen"])
);
export const DROP_CENTER_MAX_RATIO = 0.76;
export const DROP_CENTER_MIN_RATIO = 0.24;
export const DROP_ROOT_PERIMETER_PX = 16;
export const MAX_DRAWER_VIEW_ID_LENGTH = 80;
export const MAX_DRAWER_VIEWS_PER_SIDE = 12;
export const MAX_FLAT_NODES_PER_WORKSPACE = 64;
export const MAX_SPLIT_DEPTH = 8;
export const MAX_SPLIT_RATIO = 0.85;
export const MAX_TITLE_LENGTH = 128;
export const MAX_TOTAL_WINDOWS = 48;
export const MAX_UNDO_HISTORY = 20;
export const MAX_WINDOWS_PER_WORKSPACE = 16;
export const MAX_WORKSPACE_LABEL_LENGTH = 24;
export const MAX_WORKSPACES = 9;
export const MIN_SPLIT_RATIO = 0.15;
export const MOBILE_BREAKPOINT_PX = 720;
export const NARROW_PHONE_BREAKPOINT_PX = 640;
export const SERIALIZED_STATE_VERSION = 2;
export const TABLET_BREAKPOINT_PX = 1024;
export const ULTRAWIDE_BREAKPOINT_PX = 1600;
export const WINDOW_COMPACT_THRESHOLD_PX = 520;
export const WINDOW_WIDE_THRESHOLD_PX = 760;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]+/g;
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Returns true when two normalized per-window drawer states are field-for-field equal.
 * @param {WindowDrawerState} leftState First drawer state snapshot.
 * @param {WindowDrawerState} rightState Second drawer state snapshot.
 * @returns {boolean}
 */
export function areDrawerStatesEqual(leftState, rightState) {
    return (
        leftState.activeBottomViewId === rightState.activeBottomViewId &&
        leftState.activeLeftViewId === rightState.activeLeftViewId &&
        leftState.activeRightViewId === rightState.activeRightViewId &&
        leftState.bottomHeightPx === rightState.bottomHeightPx &&
        leftState.bottomOpen === rightState.bottomOpen &&
        leftState.leftOpen === rightState.leftOpen &&
        leftState.leftWidthPx === rightState.leftWidthPx &&
        leftState.rightOpen === rightState.rightOpen &&
        leftState.rightWidthPx === rightState.rightWidthPx
    );
}

/**
 * Clamps a finite numeric value into `[minimum, maximum]`, falling back to `fallback`.
 * @param {unknown} value Candidate value.
 * @param {number} minimum Lower inclusive bound.
 * @param {number} maximum Upper inclusive bound.
 * @param {number} [fallback] Fallback when `value` is not finite.
 * @returns {number}
 */
export function clampFiniteNumber(value, minimum, maximum, fallback = minimum) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return fallback;
    }
    if (minimum > maximum) {
        return minimum;
    }
    return Math.min(maximum, Math.max(minimum, value));
}

/**
 * Clamps a BSP split ratio into `[MIN_SPLIT_RATIO, MAX_SPLIT_RATIO]`.
 * @param {number} ratio Candidate split ratio.
 * @returns {number}
 */
export function clampSplitRatio(ratio) {
    return clampFiniteNumber(ratio, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO, 0.5);
}

/**
 * Creates a default per-window drawer state snapshot.
 * @param {Partial<WindowDrawerState>} [overrides] Optional overrides.
 * @returns {WindowDrawerState}
 */
export function createDefaultDrawerState(overrides = {}) {
    const safeOverrides = overrides && typeof overrides === "object" ? overrides : {};
    return {
        activeBottomViewId: sanitizeDrawerViewId(safeOverrides.activeBottomViewId),
        activeLeftViewId: sanitizeDrawerViewId(safeOverrides.activeLeftViewId),
        activeRightViewId: sanitizeDrawerViewId(safeOverrides.activeRightViewId),
        bottomHeightPx: clampFiniteNumber(
            safeOverrides.bottomHeightPx,
            DRAWER_MIN_HEIGHT_PX,
            DRAWER_MAX_HEIGHT_PX,
            DEFAULT_BOTTOM_DRAWER_HEIGHT_PX
        ),
        bottomOpen: Boolean(safeOverrides.bottomOpen),
        leftOpen: Boolean(safeOverrides.leftOpen),
        leftWidthPx: clampFiniteNumber(
            safeOverrides.leftWidthPx,
            DRAWER_MIN_WIDTH_PX,
            DRAWER_MAX_WIDTH_PX,
            DEFAULT_LEFT_DRAWER_WIDTH_PX
        ),
        rightOpen: Boolean(safeOverrides.rightOpen),
        rightWidthPx: clampFiniteNumber(
            safeOverrides.rightWidthPx,
            DRAWER_MIN_WIDTH_PX,
            DRAWER_MAX_WIDTH_PX,
            DEFAULT_RIGHT_DRAWER_WIDTH_PX
        ),
    };
}

/**
 * Creates a normalized per-window-type drawer open/closed state snapshot.
 * @param {Partial<WindowDrawerOpenState> | null} [overrides] Optional open flags.
 * @returns {WindowDrawerOpenState}
 */
export function createDrawerOpenState(overrides = null) {
    const safeOverrides = overrides && typeof overrides === "object" ? overrides : {};
    return {
        bottomOpen: Boolean(safeOverrides.bottomOpen),
        leftOpen: Boolean(safeOverrides.leftOpen),
        rightOpen: Boolean(safeOverrides.rightOpen),
    };
}

/**
 * Returns true when `key` is a non-empty string safe against prototype pollution.
 * @param {unknown} key Candidate object key.
 * @returns {boolean}
 */
export function isSafeObjectKey(key) {
    return typeof key === "string" && key.length > 0 && !UNSAFE_OBJECT_KEYS.has(key);
}

/**
 * Returns true when a registered window type is currently launchable from the Ribbon,
 * empty-workspace launchpad, and Fast Switcher.
 * @param {{ ribbonVisible?: boolean | (() => boolean) } | null | undefined} typeSpec Window type descriptor.
 * @returns {boolean}
 */
export function isTypeLaunchable(typeSpec) {
    if (!typeSpec || typeof typeSpec !== "object") {
        return false;
    }
    if (typeof typeSpec.ribbonVisible === "function") {
        try {
            return Boolean(typeSpec.ribbonVisible());
        } catch {
            return false;
        }
    }
    return typeSpec.ribbonVisible !== false;
}

/**
 * Normalizes a drawer view identifier by stripping ASCII control characters, trimming whitespace,
 * clamping to `MAX_DRAWER_VIEW_ID_LENGTH`, and rejecting empty or prototype-unsafe keys.
 * @param {unknown} rawId Candidate drawer view identifier.
 * @returns {string | null}
 */
export function sanitizeDrawerViewId(rawId) {
    if (typeof rawId !== "string") {
        return null;
    }
    const normalized = rawId
        .replace(CONTROL_CHAR_PATTERN, "")
        .trim()
        .slice(0, MAX_DRAWER_VIEW_ID_LENGTH)
        .trim();
    if (!isSafeObjectKey(normalized)) {
        return null;
    }
    return normalized;
}

/**
 * Normalizes a single-line human-readable label with bounded length.
 * @param {unknown} rawText Candidate text.
 * @param {number} maxLength Maximum character length.
 * @param {string} [fallback] Fallback label when empty.
 * @returns {string}
 */
export function sanitizeLabel(rawText, maxLength, fallback = "") {
    if (typeof rawText !== "string") {
        return fallback;
    }
    const collapsed = rawText.replace(/[\r\n\t\0]+/g, " ").trim();
    if (collapsed.length === 0) {
        return fallback;
    }
    return collapsed.slice(0, maxLength);
}
