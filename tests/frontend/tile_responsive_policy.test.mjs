// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { resolvePresentationPolicy } from "../../frontend/tiling/responsive_policy.js";

test("resolvePresentationPolicy handles ultrawide, desktop, tablet, and narrow mobile breakpoints", () => {
    const defaultDesktop = resolvePresentationPolicy({
        isAndroid: false,
        isCoarsePointer: false,
        layoutExceedsBounds: false,
        stageHeight: 900,
        stageWidth: 1400,
        userLayoutMode: "tiled",
        viewportWidth: 1440,
    });
    assert.equal(defaultDesktop.breakpoint, "desktop");
    assert.equal(defaultDesktop.headerMode, "pinned");
    assert.equal(
        defaultDesktop.hoverFocusEnabled,
        false,
        "hover-to-focus must default to off when hoverFocus option is omitted"
    );

    const optInDesktop = resolvePresentationPolicy({
        hoverFocus: true,
        isAndroid: false,
        isCoarsePointer: false,
        layoutExceedsBounds: false,
        stageHeight: 900,
        stageWidth: 1400,
        userLayoutMode: "tiled",
        viewportWidth: 1440,
    });
    assert.equal(optInDesktop.breakpoint, "desktop");
    assert.equal(
        optInDesktop.hoverFocusEnabled,
        true,
        "hover-to-focus must activate on desktop tiled mode when hoverFocus is enabled"
    );

    const ultrawide = resolvePresentationPolicy({
        headerVisibility: "auto",
        hoverFocus: true,
        isAndroid: false,
        isCoarsePointer: false,
        layoutExceedsBounds: false,
        stageHeight: 1000,
        stageWidth: 1840,
        userLayoutMode: "tiled",
        viewportWidth: 1920,
    });
    assert.equal(ultrawide.breakpoint, "ultrawide");
    assert.equal(ultrawide.effectiveMode, "tiled");
    assert.equal(ultrawide.ribbonPlacement, "left");
    assert.equal(ultrawide.headerMode, "hover-reveal");
    assert.equal(ultrawide.hoverFocusEnabled, true);
    assert.ok(ultrawide.splitWidthMultiplier > 1.0);

    const fineTablet = resolvePresentationPolicy({
        headerVisibility: "pinned",
        hoverFocus: true,
        isAndroid: false,
        isCoarsePointer: false,
        layoutExceedsBounds: false,
        stageHeight: 760,
        stageWidth: 960,
        userLayoutMode: "tiled",
        viewportWidth: 1000,
    });
    assert.equal(fineTablet.breakpoint, "tablet");
    assert.equal(fineTablet.effectiveMode, "tiled");
    assert.equal(fineTablet.hoverFocusEnabled, true);

    const desktopMaximized = resolvePresentationPolicy({
        headerVisibility: "pinned",
        hoverFocus: true,
        isAndroid: false,
        isCoarsePointer: false,
        layoutExceedsBounds: false,
        stageHeight: 900,
        stageWidth: 1400,
        userLayoutMode: "maximized",
        viewportWidth: 1440,
    });
    assert.equal(desktopMaximized.effectiveMode, "maximized-user");
    assert.equal(
        desktopMaximized.hoverFocusEnabled,
        false,
        "hover-to-focus must be disabled in user Maximum Mode"
    );

    const androidWide = resolvePresentationPolicy({
        headerVisibility: "pinned",
        hoverFocus: true,
        isAndroid: true,
        isCoarsePointer: false,
        layoutExceedsBounds: false,
        stageHeight: 900,
        stageWidth: 1200,
        userLayoutMode: "tiled",
        viewportWidth: 1280,
    });
    assert.equal(androidWide.effectiveMode, "tiled");
    assert.equal(
        androidWide.hoverFocusEnabled,
        false,
        "hover-to-focus must stay disabled on Android even at desktop viewport widths"
    );

    const mobile = resolvePresentationPolicy({
        headerVisibility: "pinned",
        hoverFocus: true,
        isAndroid: false,
        isCoarsePointer: true,
        layoutExceedsBounds: false,
        stageHeight: 740,
        stageWidth: 390,
        userLayoutMode: "tiled",
        viewportWidth: 390,
    });
    assert.equal(mobile.breakpoint, "mobile");
    assert.equal(mobile.effectiveMode, "maximized-auto");
    assert.equal(mobile.ribbonPlacement, "bottom");
    assert.equal(mobile.headerMode, "touch-bar");
    assert.equal(mobile.hoverFocusEnabled, false);

    const coarseTabletPinned = resolvePresentationPolicy({
        headerVisibility: "pinned",
        hoverFocus: true,
        isAndroid: false,
        isCoarsePointer: true,
        layoutExceedsBounds: false,
        stageHeight: 760,
        stageWidth: 960,
        userLayoutMode: "tiled",
        viewportWidth: 1000,
    });
    assert.equal(
        coarseTabletPinned.headerMode,
        "touch-bar",
        "coarse-pointer devices must always use touch-bar even when headerVisibility is pinned"
    );
    assert.equal(
        coarseTabletPinned.hoverFocusEnabled,
        false,
        "hover-to-focus must stay disabled on coarse-pointer devices"
    );
});

test("resolvePresentationPolicy auto-maximizes when tree overflows stage and honors soft-keyboard hysteresis", () => {
    const narrowOverflow = resolvePresentationPolicy({
        headerVisibility: "pinned",
        hoverFocus: true,
        isAndroid: false,
        isCoarsePointer: false,
        layoutExceedsBounds: true,
        stageHeight: 650,
        stageWidth: 820,
        userLayoutMode: "tiled",
        viewportWidth: 900,
    });
    assert.equal(narrowOverflow.effectiveMode, "maximized-auto");
    assert.equal(narrowOverflow.autoMaximizeReason, "overflow");
    assert.equal(narrowOverflow.headerMode, "pinned");
    assert.equal(
        narrowOverflow.hoverFocusEnabled,
        false,
        "hover-to-focus must be disabled in overflow auto-max mode"
    );

    const keyboardShrink = resolvePresentationPolicy({
        headerVisibility: "auto",
        isAndroid: false,
        isCoarsePointer: true,
        isEditableFocused: true,
        layoutExceedsBounds: true,
        previousEffectiveMode: "tiled",
        previousStageHeight: 760,
        previousStageWidth: 960,
        stageHeight: 360,
        stageWidth: 960,
        userLayoutMode: "tiled",
        viewportWidth: 1000,
    });
    assert.equal(keyboardShrink.effectiveMode, "tiled");
    assert.equal(keyboardShrink.autoMaximizeReason, null);
    assert.equal(keyboardShrink.softKeyboardShrinkActive, true);
});

test("resolvePresentationPolicy holds multi-frame soft-keyboard hysteresis until height recovers, focus blurs, or width changes", () => {
    // Frame 1: initial soft-keyboard shrink enters hysteresis.
    const frame1 = resolvePresentationPolicy({
        baselineStageHeight: 760,
        baselineStageWidth: 960,
        headerVisibility: "auto",
        isAndroid: false,
        isCoarsePointer: true,
        isEditableFocused: true,
        layoutExceedsBounds: true,
        previousEffectiveMode: "tiled",
        previousSoftKeyboardShrinkActive: false,
        previousStageHeight: 760,
        previousStageWidth: 960,
        stageHeight: 540,
        stageWidth: 960,
        userLayoutMode: "tiled",
        viewportWidth: 1000,
    });
    assert.equal(frame1.effectiveMode, "tiled");
    assert.equal(frame1.softKeyboardShrinkActive, true);

    // Frame 2: subsequent reconcile at the same shrunken height keeps hysteresis active.
    const frame2 = resolvePresentationPolicy({
        baselineStageHeight: 760,
        baselineStageWidth: 960,
        headerVisibility: "auto",
        isAndroid: false,
        isCoarsePointer: true,
        isEditableFocused: true,
        layoutExceedsBounds: true,
        previousEffectiveMode: frame1.effectiveMode,
        previousSoftKeyboardShrinkActive: frame1.softKeyboardShrinkActive,
        previousStageHeight: 540,
        previousStageWidth: 960,
        stageHeight: 540,
        stageWidth: 960,
        userLayoutMode: "tiled",
        viewportWidth: 1000,
    });
    assert.equal(frame2.effectiveMode, "tiled");
    assert.equal(frame2.softKeyboardShrinkActive, true);

    // Frame 3: keyboard dismisses and height recovers (760 - 660 = 100 < 120) -> hysteresis clears.
    const recovered = resolvePresentationPolicy({
        baselineStageHeight: 760,
        baselineStageWidth: 960,
        headerVisibility: "auto",
        isAndroid: false,
        isCoarsePointer: true,
        isEditableFocused: true,
        layoutExceedsBounds: true,
        previousEffectiveMode: frame2.effectiveMode,
        previousSoftKeyboardShrinkActive: frame2.softKeyboardShrinkActive,
        previousStageHeight: 540,
        previousStageWidth: 960,
        stageHeight: 660,
        stageWidth: 960,
        userLayoutMode: "tiled",
        viewportWidth: 1000,
    });
    assert.equal(recovered.softKeyboardShrinkActive, false);
    assert.equal(recovered.effectiveMode, "maximized-auto");
    assert.equal(recovered.autoMaximizeReason, "overflow");

    // Editable focus lost while shrunken clears hysteresis immediately.
    const blurred = resolvePresentationPolicy({
        baselineStageHeight: 760,
        baselineStageWidth: 960,
        headerVisibility: "auto",
        isAndroid: false,
        isCoarsePointer: true,
        isEditableFocused: false,
        layoutExceedsBounds: true,
        previousEffectiveMode: frame2.effectiveMode,
        previousSoftKeyboardShrinkActive: true,
        previousStageHeight: 540,
        previousStageWidth: 960,
        stageHeight: 540,
        stageWidth: 960,
        userLayoutMode: "tiled",
        viewportWidth: 1000,
    });
    assert.equal(blurred.softKeyboardShrinkActive, false);
    assert.equal(blurred.effectiveMode, "maximized-auto");

    // Stage width change clears hysteresis immediately.
    const widthChanged = resolvePresentationPolicy({
        baselineStageHeight: 760,
        baselineStageWidth: 960,
        headerVisibility: "auto",
        isAndroid: false,
        isCoarsePointer: true,
        isEditableFocused: true,
        layoutExceedsBounds: true,
        previousEffectiveMode: frame2.effectiveMode,
        previousSoftKeyboardShrinkActive: true,
        previousStageHeight: 540,
        previousStageWidth: 960,
        stageHeight: 540,
        stageWidth: 820,
        userLayoutMode: "tiled",
        viewportWidth: 900,
    });
    assert.equal(widthChanged.softKeyboardShrinkActive, false);
    assert.equal(widthChanged.effectiveMode, "maximized-auto");
});
