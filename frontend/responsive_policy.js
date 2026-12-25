// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure responsive presentation policy mapping viewport metrics, pointer capabilities,
 * layout overflow signals, and soft-keyboard hysteresis to effective layout modes.
 */

import {
    MOBILE_BREAKPOINT_PX,
    NARROW_PHONE_BREAKPOINT_PX,
    TABLET_BREAKPOINT_PX,
    ULTRAWIDE_BREAKPOINT_PX,
} from "./tile_types.js";

const SOFT_KEYBOARD_HEIGHT_DROP_PX = 120;
const SOFT_KEYBOARD_WIDTH_TOLERANCE_PX = 8;

/**
 * Resolves breakpoint, effective tiling vs maximum mode, ribbon placement, header reveal mode,
 * gap size, split width multiplier, and soft-keyboard shrink hysteresis state from current stage
 * and device metrics.
 * @param {{ baselineStageHeight?: number, baselineStageWidth?: number, headerVisibility?: "auto" | "pinned", isAndroid?: boolean, isCoarsePointer?: boolean, isEditableFocused?: boolean, layoutExceedsBounds?: boolean, previousEffectiveMode?: string | null, previousSoftKeyboardShrinkActive?: boolean, previousStageHeight?: number, previousStageWidth?: number, stageHeight: number, stageWidth: number, userLayoutMode: "tiled" | "maximized", viewportWidth: number }} metrics Runtime metrics.
 * @returns {TilePresentationPolicy & { softKeyboardShrinkActive: boolean }}
 */
export function resolvePresentationPolicy(metrics) {
    const viewportWidth = Number.isFinite(metrics?.viewportWidth) ? metrics.viewportWidth : 1280;
    const stageWidth = Number.isFinite(metrics?.stageWidth) ? metrics.stageWidth : viewportWidth;
    const stageHeight = Number.isFinite(metrics?.stageHeight) ? metrics.stageHeight : 800;
    const isAndroid = Boolean(metrics?.isAndroid);
    const isCoarsePointer = Boolean(metrics?.isCoarsePointer);
    const userLayoutMode = metrics?.userLayoutMode === "maximized" ? "maximized" : "tiled";
    const headerVisibility = metrics?.headerVisibility === "pinned" ? "pinned" : "auto";

    const breakpoint = classifyBreakpoint(viewportWidth, isAndroid);
    const ribbonPlacement = viewportWidth < NARROW_PHONE_BREAKPOINT_PX ? "bottom" : "left";
    const headerMode =
        headerVisibility === "pinned"
            ? "pinned"
            : isCoarsePointer || breakpoint === "mobile"
              ? "touch-bar"
              : "hover-reveal";

    const gapPx = breakpoint === "ultrawide" ? 8 : breakpoint === "mobile" ? 0 : 6;
    const outerGapPx = breakpoint === "ultrawide" ? 8 : breakpoint === "mobile" ? 0 : 6;
    const gutterHitPx = isCoarsePointer || breakpoint === "tablet" ? 16 : 10;
    const splitWidthMultiplier = breakpoint === "ultrawide" ? 1.15 : 1.0;

    if (userLayoutMode === "maximized") {
        return {
            autoMaximizeReason: null,
            breakpoint,
            effectiveMode: "maximized-user",
            gapPx: 0,
            gutterHitPx,
            headerMode,
            outerGapPx: 0,
            ribbonPlacement,
            softKeyboardShrinkActive: false,
            splitWidthMultiplier,
        };
    }

    if (breakpoint === "mobile") {
        return {
            autoMaximizeReason: "mobile",
            breakpoint,
            effectiveMode: "maximized-auto",
            gapPx: 0,
            gutterHitPx,
            headerMode,
            outerGapPx: 0,
            ribbonPlacement,
            softKeyboardShrinkActive: false,
            splitWidthMultiplier,
        };
    }

    const baselineStageHeight = Number.isFinite(metrics?.baselineStageHeight)
        ? metrics.baselineStageHeight
        : metrics?.previousStageHeight;
    const baselineStageWidth = Number.isFinite(metrics?.baselineStageWidth)
        ? metrics.baselineStageWidth
        : metrics?.previousStageWidth;
    const wasKeyboardShrinkActive = Boolean(metrics?.previousSoftKeyboardShrinkActive);
    const widthUnchanged =
        Number.isFinite(baselineStageWidth) &&
        Math.abs(stageWidth - baselineStageWidth) <= SOFT_KEYBOARD_WIDTH_TOLERANCE_PX;
    const heightShrunk =
        Number.isFinite(baselineStageHeight) &&
        baselineStageHeight - stageHeight >= SOFT_KEYBOARD_HEIGHT_DROP_PX;
    const softKeyboardShrinkActive =
        Boolean(metrics?.isEditableFocused) &&
        (wasKeyboardShrinkActive || metrics?.previousEffectiveMode === "tiled") &&
        widthUnchanged &&
        heightShrunk;

    if (metrics?.layoutExceedsBounds && !softKeyboardShrinkActive) {
        return {
            autoMaximizeReason: "overflow",
            breakpoint,
            effectiveMode: "maximized-auto",
            gapPx: 0,
            gutterHitPx,
            headerMode,
            outerGapPx: 0,
            ribbonPlacement,
            softKeyboardShrinkActive: false,
            splitWidthMultiplier,
        };
    }

    return {
        autoMaximizeReason: null,
        breakpoint,
        effectiveMode: "tiled",
        gapPx,
        gutterHitPx,
        headerMode,
        outerGapPx,
        ribbonPlacement,
        softKeyboardShrinkActive,
        splitWidthMultiplier,
    };
}

function classifyBreakpoint(viewportWidth, isAndroid) {
    if (
        viewportWidth < MOBILE_BREAKPOINT_PX ||
        (isAndroid && viewportWidth < TABLET_BREAKPOINT_PX)
    ) {
        return "mobile";
    }
    if (viewportWidth < TABLET_BREAKPOINT_PX) {
        return "tablet";
    }
    if (viewportWidth >= ULTRAWIDE_BREAKPOINT_PX) {
        return "ultrawide";
    }
    return "desktop";
}
