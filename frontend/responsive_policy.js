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

/**
 * Resolves breakpoint, effective tiling vs maximum mode, ribbon placement, header reveal mode,
 * gap size, and split width multiplier from current stage and device metrics.
 * @param {{ headerVisibility?: "auto" | "pinned", isAndroid?: boolean, isCoarsePointer?: boolean, isEditableFocused?: boolean, layoutExceedsBounds?: boolean, previousEffectiveMode?: string | null, previousStageHeight?: number, previousStageWidth?: number, stageHeight: number, stageWidth: number, userLayoutMode: "tiled" | "maximized", viewportWidth: number }} metrics Runtime metrics.
 * @returns {TilePresentationPolicy}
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
            splitWidthMultiplier,
        };
    }

    const isSoftKeyboardShrink =
        Boolean(metrics?.isEditableFocused) &&
        metrics?.previousEffectiveMode === "tiled" &&
        Number.isFinite(metrics?.previousStageWidth) &&
        Number.isFinite(metrics?.previousStageHeight) &&
        Math.abs(stageWidth - metrics.previousStageWidth) <= 8 &&
        stageHeight < metrics.previousStageHeight - 120;

    if (metrics?.layoutExceedsBounds && !isSoftKeyboardShrink) {
        return {
            autoMaximizeReason: "overflow",
            breakpoint,
            effectiveMode: "maximized-auto",
            gapPx: 0,
            gutterHitPx,
            headerMode,
            outerGapPx: 0,
            ribbonPlacement,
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
