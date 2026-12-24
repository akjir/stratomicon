// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { resolvePresentationPolicy } from "../../frontend/responsive_policy.js";

test("resolvePresentationPolicy handles ultrawide, desktop, tablet, and narrow mobile breakpoints", () => {
    const ultrawide = resolvePresentationPolicy({
        headerVisibility: "auto",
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
    assert.ok(ultrawide.splitWidthMultiplier > 1.0);

    const mobile = resolvePresentationPolicy({
        headerVisibility: "auto",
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
});

test("resolvePresentationPolicy auto-maximizes when tree overflows stage and honors soft-keyboard hysteresis", () => {
    const narrowOverflow = resolvePresentationPolicy({
        headerVisibility: "pinned",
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
});
