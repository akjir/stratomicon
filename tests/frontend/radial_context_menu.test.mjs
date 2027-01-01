// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    MAX_RADIAL_ITEMS_PER_RING,
    buildWedgeArcPath,
    computeRadialRingLayout,
    computeSubmenuCenter,
    normalizeRadialMenuItems,
    resolveRadialHit,
} from "../../frontend/shared/radial_layout.js";
import { createRadialGestureState } from "../../frontend/shared/radial_gesture.js";
import { createRadialContextMenu } from "../../frontend/shared/radial_menu.js";
import { createShellActionRegistry } from "../../frontend/shell/action_registry.js";
import {
    buildCustomRadialMenuItems,
    createShellContextMenuHost,
    matchesRadialTriggerEvent,
    normalizeContextMenuMode,
    normalizeRadialMenuTrigger,
    parseRadialMenuTrigger,
} from "../../frontend/shell/context_menu_host.js";
import { createShellHost } from "../../frontend/shell/host.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

test("radial_layout strips separators, chunks >8 items into More submenu, clamps viewport, and reserves parent back angle", () => {
    const rawItems = [
        { type: "separator" },
        ...Array.from({ length: 10 }, (_, index) => ({
            actionId: `test:item-${index}`,
            label: `Item ${index}`,
            onSelect() {},
        })),
        { type: "separator" },
    ];
    const normalized = normalizeRadialMenuItems(rawItems);
    assert.equal(normalized.length, MAX_RADIAL_ITEMS_PER_RING);
    assert.equal(normalized[6].actionId, "test:item-6");
    assert.equal(normalized[7].label, "More");
    assert.equal(Array.isArray(normalized[7].children), true);
    assert.equal(normalized[7].children.length, 3);

    // Viewport clamping shifts corner coordinates safely inward.
    const cornerRing = computeRadialRingLayout(normalized.slice(0, 4), {
        centerX: 4,
        centerY: 6,
        radiusPx: 100,
        viewportHeight: 720,
        viewportWidth: 1280,
    });
    assert.equal(cornerRing.centerX >= 120, true, "centerX must clamp away from left edge");
    assert.equal(cornerRing.centerY >= 120, true, "centerY must clamp away from top edge");
    assert.equal(cornerRing.slots.length, 4);

    // Deadzone hit resolves to center; ray to North hits slot 0 (12 o'clock).
    const centerHit = resolveRadialHit(cornerRing, cornerRing.centerX + 5, cornerRing.centerY + 5);
    assert.equal(centerHit.kind, "center");

    const topHit = resolveRadialHit(cornerRing, cornerRing.centerX, cornerRing.centerY - 90);
    assert.equal(topHit.kind, "item");
    assert.equal(topHit.index, 0);

    // Child submenu reserves parent return sector so sweeping back hits "back", not a child item.
    const childOrigin = computeSubmenuCenter(
        cornerRing,
        cornerRing.slots[1],
        cornerRing.centerX + 140,
        cornerRing.centerY,
        1280,
        720
    );
    const childRing = computeRadialRingLayout(normalized.slice(0, 3), {
        backAngleDeg: childOrigin.backAngleDeg,
        centerX: childOrigin.centerX,
        centerY: childOrigin.centerY,
        radiusPx: 100,
        viewportHeight: 720,
        viewportWidth: 1280,
    });
    assert.equal(childRing.backSector !== null, true);
    const backHit = resolveRadialHit(
        childRing,
        childRing.centerX - 80,
        childRing.centerY
    );
    assert.equal(backHit.kind, "back");

    const arcPath = buildWedgeArcPath(100, 100, 34, 110, 225, 315);
    assert.equal(arcPath.startsWith("M "), true);
    assert.equal(arcPath.endsWith(" Z"), true);
});

test("radial_gesture supports point-and-click, single-stroke marking mode, zig-zag submenu commit, and keyboard nav", () => {
    const executed = [];
    const items = [
        {
            actionId: "act:north",
            label: "North",
            onSelect: () => executed.push("north"),
        },
        {
            actionId: "act:east-sub",
            children: [
                {
                    actionId: "act:east-north",
                    label: "East North",
                    onSelect: () => executed.push("east-north"),
                },
                {
                    actionId: "act:east-south",
                    label: "East South",
                    onSelect: () => executed.push("east-south"),
                },
            ],
            label: "East Sub",
        },
        {
            actionId: "act:south",
            label: "South",
            onSelect: () => executed.push("south"),
        },
        {
            actionId: "act:west",
            label: "West",
            onSelect: () => executed.push("west"),
        },
    ];

    const gesture = createRadialGestureState({ markingMode: true });

    // 1. Quick click/release inside deadzone transitions cleanly into point-and-click mode.
    gesture.open({
        clientX: 400,
        clientY: 400,
        items,
        markingActive: true,
        nowMs: 1000,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    const clickUp = gesture.handlePointerUp({
        clientX: 402,
        clientY: 401,
        nowMs: 1080,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(clickUp.action, "update");
    assert.equal(clickUp.snapshot.isOpen, true);
    assert.equal(clickUp.snapshot.mode, "open_click");

    // Keyboard digit 1 selects and executes slot 0 ("North").
    const keyResult = gesture.handleKeyDown("1", { viewportHeight: 800, viewportWidth: 1200 });
    assert.equal(keyResult.action, "execute");
    assert.equal(keyResult.item.actionId, "act:north");
    assert.equal(gesture.getSnapshot().isOpen, false);

    // 2. Single-stroke marking mode: drag South and release -> executes "South" immediately.
    gesture.open({
        clientX: 400,
        clientY: 400,
        items,
        markingActive: true,
        nowMs: 2000,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    gesture.handlePointerMove({
        clientX: 400,
        clientY: 495,
        nowMs: 2060,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    const releaseSouth = gesture.handlePointerUp({
        clientX: 400,
        clientY: 495,
        nowMs: 2090,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(releaseSouth.action, "execute");
    assert.equal(releaseSouth.item.actionId, "act:south");

    // 3. Marking-mode zig-zag: drag East past threshold then turn sharply North -> commits East Sub!
    gesture.open({
        clientX: 400,
        clientY: 400,
        items,
        markingActive: true,
        nowMs: 3000,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    gesture.handlePointerMove({ clientX: 450, clientY: 400, nowMs: 3020, viewportHeight: 800, viewportWidth: 1200 });
    gesture.handlePointerMove({ clientX: 500, clientY: 400, nowMs: 3040, viewportHeight: 800, viewportWidth: 1200 });
    gesture.handlePointerMove({ clientX: 530, clientY: 400, nowMs: 3060, viewportHeight: 800, viewportWidth: 1200 });
    const turnMove = gesture.handlePointerMove({
        clientX: 530,
        clientY: 345,
        nowMs: 3090,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(turnMove.action, "enter_submenu");
    assert.equal(turnMove.snapshot.rings.length, 2);

    // Continue dragging North in child ring and release -> executes a child leaf!
    gesture.handlePointerMove({
        clientX: 530,
        clientY: 265,
        nowMs: 3130,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    const childRelease = gesture.handlePointerUp({
        clientX: 530,
        clientY: 265,
        nowMs: 3160,
        viewportHeight: 800,
        viewportWidth: 1200,
    });
    assert.equal(childRelease.action, "execute");
    assert.equal(childRelease.item.actionId.startsWith("act:east-"), true);
    assert.equal(executed.length, 0, "state machine returns item without calling onSelect directly");
});

test("radial_menu renders safe-DOM SVG overlay, navigates submenus, executes actions, and disposes cleanly", () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const selected = [];
    const menu = createRadialContextMenu({
        documentObject,
        globalObject,
        isMarkingModeEnabled: () => true,
    });

    menu.open(
        500,
        380,
        [
            {
                actionId: "app:copy",
                icon: "copy",
                label: "Copy item",
                onSelect: () => selected.push("copy"),
                shortLabel: "Copy",
            },
            {
                actionId: "app:sub",
                children: [
                    {
                        actionId: "app:sub-delete",
                        danger: true,
                        icon: "trash",
                        label: "Delete forever",
                        onSelect: () => selected.push("delete"),
                        shortLabel: "Delete",
                    },
                ],
                icon: "folder",
                label: "More actions",
                shortLabel: "More",
            },
        ],
        "app-docs",
        { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, source: "contextmenu" }
    );

    assert.equal(menu.isOpen(), true);
    const rootNodes = documentObject.body.querySelectorAll("button.radial-menu-node");
    assert.equal(rootNodes.length, 2);
    assert.equal(rootNodes[0].dataset.actionId, "app:copy");
    assert.equal(rootNodes[1].getAttribute("aria-haspopup"), "menu");

    // Regression: pointermove updates .is-active in-place without destroying button DOM nodes (prevents dropped clicks).
    const firstNodeBeforeMove = rootNodes[0];
    documentObject.dispatchEvent({
        clientX: 500,
        clientY: 285,
        type: "pointermove",
    });
    const rootNodesAfterMove = documentObject.body.querySelectorAll("button.radial-menu-node");
    assert.equal(
        rootNodesAfterMove[0] === firstNodeBeforeMove,
        true,
        "pointermove must preserve button DOM element identity in place"
    );
    assert.equal(rootNodesAfterMove[0].classList.contains("is-active"), true);

    // Clicking submenu node opens child ring; clicking center steps back; clicking danger item executes.
    rootNodesAfterMove[1].click();
    const childNodes = documentObject.body.querySelectorAll("button.radial-menu-node");
    assert.equal(childNodes.length, 1);
    assert.equal(childNodes[0].dataset.actionId, "app:sub-delete");
    assert.equal(childNodes[0].classList.contains("is-danger"), true);

    const centerBtn = documentObject.body.querySelector("button.radial-menu-center");
    assert.equal(Boolean(centerBtn), true);
    centerBtn.click();
    assert.equal(documentObject.body.querySelectorAll("button.radial-menu-node").length, 2);

    // Clicking leaf closes menu and runs callback.
    documentObject.body.querySelectorAll("button.radial-menu-node")[0].click();
    assert.deepEqual(selected, ["copy"]);
    assert.equal(menu.isOpen(), false);

    // closeForOwner closes only menus owned by the matching plugin.
    menu.open(300, 300, [{ actionId: "a", label: "A", onSelect() {} }], "app-graph");
    menu.closeForOwner("app-docs");
    assert.equal(menu.isOpen(), true);
    menu.closeForOwner("app-graph");
    assert.equal(menu.isOpen(), false);

    // Windows WebView2 regression: contextmenu firing on mouseup (buttons === 0) opens directly in open_click mode.
    menu.open(
        420,
        360,
        [{ actionId: "win:a", label: "Action A", onSelect: () => selected.push("win:a") }],
        "app-docs",
        {
            altKey: false,
            buttons: 0,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            source: "contextmenu",
        }
    );
    assert.equal(menu.isOpen(), true);
    // In open_click mode, outside mousedown closes immediately (marking mode would ignore outside mousedown).
    documentObject.dispatchEvent({
        target: documentObject.body,
        type: "mousedown",
    });
    assert.equal(menu.isOpen(), false, "buttons === 0 must open in open_click mode where outside mousedown closes");

    menu.dispose();
    assert.equal(
        documentObject.body.querySelector(".radial-menu-overlay") === null,
        true,
        "dispose must remove radial overlay from document.body"
    );
});

test("context_menu_host routes classic, radial_default (+Shift fallback), and radial_trigger (Ctrl+Right-Click & keyboard)", () => {
    assert.equal(normalizeContextMenuMode("radial_default"), "radial_default");
    assert.equal(normalizeContextMenuMode("radial_trigger"), "radial_trigger");
    assert.equal(normalizeContextMenuMode("invalid"), "classic");

    assert.equal(normalizeRadialMenuTrigger("alt+space"), "alt+space");
    assert.equal(normalizeRadialMenuTrigger("middle-click"), "middle-click");
    assert.equal(normalizeRadialMenuTrigger("shift+a"), "ctrl+right-click");
    assert.equal(normalizeRadialMenuTrigger("shift+space"), "ctrl+right-click");
    assert.equal(normalizeRadialMenuTrigger("bad-trigger"), "ctrl+right-click");

    assert.equal(parseRadialMenuTrigger("ctrl+right-click").kind, "right-click");
    assert.equal(parseRadialMenuTrigger("middle-click").kind, "middle-click");
    assert.equal(parseRadialMenuTrigger("alt+space").kind, "keyboard");
    assert.equal(
        matchesRadialTriggerEvent(
            { altKey: false, ctrlKey: true, metaKey: false, shiftKey: false, source: "contextmenu" },
            "ctrl+right-click"
        ),
        true
    );
    assert.equal(
        matchesRadialTriggerEvent(
            { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, source: "contextmenu" },
            "ctrl+right-click"
        ),
        false
    );

    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const registry = createShellActionRegistry();
    const executed = [];

    for (const [id, category, title] of [
        ["shell:toggle-theme", "Appearance", "Toggle dark / light theme"],
        ["shell:open-settings", "Shell", "Open settings"],
        ["shell:balance-splits", "Layout", "Balance split ratios"],
        ["shell:toggle-maximize", "Layout", "Toggle maximum mode"],
        ["shell:clipboard-copy", "Clipboard", "Copy selection"],
    ]) {
        registry.registerAction(
            null,
            {
                category,
                icon: "settings",
                id,
                run: () => executed.push(id),
                title,
            },
            { isBuiltIn: true }
        );
    }

    const customItems = buildCustomRadialMenuItems(registry, [
        { actionId: "app-docs:entity-open", label: "Open", onSelect() {} },
    ]);
    assert.equal(
        customItems.some((item) => item.label === "Context"),
        true,
        "custom radial menu must include Context submenu when target items exist"
    );

    const settings = {
        contextMenuMode: "classic",
        markingMode: true,
        radialMenuTrigger: "ctrl+right-click",
    };
    const host = createShellContextMenuHost({
        commandRegistry: registry,
        documentObject,
        getContextMenuMode: () => settings.contextMenuMode,
        getRadialMarkingMode: () => settings.markingMode,
        getRadialMenuTrigger: () => settings.radialMenuTrigger,
        globalObject,
        isModalOpen: () => false,
        onOpenCommandPalette: () => executed.push("palette"),
    });

    const sampleItems = [{ actionId: "x:open", label: "Open", onSelect: () => executed.push("x:open") }];

    // 1. Mode "classic": always classic list.
    host.open(200, 200, sampleItems, "app-docs", {
        altKey: false,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        source: "contextmenu",
    });
    assert.equal(host.getActivePresentation(), "classic");
    host.close();

    // 2. Mode "radial_default": normal right-click opens radial, Shift+Right-Click falls back to classic.
    settings.contextMenuMode = "radial_default";
    host.open(200, 200, sampleItems, "app-docs", {
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        source: "contextmenu",
    });
    assert.equal(host.getActivePresentation(), "radial");

    host.open(200, 200, sampleItems, "app-docs", {
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: true,
        source: "contextmenu",
    });
    assert.equal(host.getActivePresentation(), "classic");
    host.close();

    // 3. Mode "radial_trigger": normal right-click stays classic, Ctrl+Right-Click opens custom radial!
    settings.contextMenuMode = "radial_trigger";
    host.open(200, 200, sampleItems, "app-docs", {
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        source: "contextmenu",
    });
    assert.equal(host.getActivePresentation(), "classic");

    host.open(200, 200, sampleItems, "app-docs", {
        altKey: false,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        source: "contextmenu",
    });
    assert.equal(host.getActivePresentation(), "radial");
    const radialNodes = documentObject.body.querySelectorAll("button.radial-menu-node");
    assert.equal(radialNodes.length >= 3, true);
    host.close();

    // 4. Keyboard trigger ("alt+space") opens custom radial menu on keydown and toggles closed on repeat.
    settings.radialMenuTrigger = "alt+space";
    const unbindTriggers = host.bindGlobalTriggers(documentObject);
    const triggerKeyEvent = () => ({
        altKey: true,
        code: "Space",
        ctrlKey: false,
        defaultPrevented: false,
        key: " ",
        metaKey: false,
        preventDefault() {},
        shiftKey: false,
        stopImmediatePropagation() {},
        stopPropagation() {},
        target: documentObject.body,
        type: "keydown",
    });
    documentObject.dispatchEvent(triggerKeyEvent());
    assert.equal(host.getActivePresentation(), "radial");
    documentObject.dispatchEvent(triggerKeyEvent());
    assert.equal(host.getActivePresentation(), null, "repeating keyboard trigger must toggle radial menu closed");
    unbindTriggers();
    host.dispose();
});

test("createShellHost hydrates radial context menu settings, persists changes, and supports drag-armed marking mode", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const host = createShellHost({ documentObject, globalObject });
    t.after(() => host.dispose());

    /** @type {Array<{ bucket: string, key: string, scope: string, value: unknown }>} */
    const configWrites = [];
    await host.bootstrap(
        /** @type {any} */ ({
            async getSettings() {
                const app = {
                    context_menu_mode: "radial_trigger",
                    radial_marking_mode: true,
                    radial_menu_trigger: "alt+right-click",
                };
                const globalDomain = { theme: "dark" };
                return {
                    device: { global: { app, global: globalDomain }, plugins: {} },
                    devicePath: "/tmp/settings.json",
                    effective: { global: { app, global: globalDomain }, plugins: {} },
                    vaultLocal: null,
                    vaultLocalPath: null,
                    vaultShared: null,
                    vaultSharedPath: null,
                    vaultSharedWarning: null,
                };
            },
            async getPlatformCapabilities() {
                return { folderPickerSupported: false };
            },
            async getRuntimeStatus() {
                return {
                    coreVersion: "0.10.0",
                    eventSeq: 1,
                    vaultEpoch: 1,
                    vaultPath: null,
                    vaultState: "closed",
                };
            },
            async getServerStatus() {
                return { running: false };
            },
            async getWindowState() {
                return {
                    available: false,
                    decorated: true,
                    frameMode: "native",
                    maximized: false,
                    platform: "browser",
                };
            },
            kind: "http",
            async listFileHandlers() {
                return [];
            },
            async listLinkHandlers() {
                return [];
            },
            async listPlugins() {
                return [];
            },
            async listVaults() {
                return { activeVaultId: null, activeVaultPath: null, vaults: [] };
            },
            async settingsSet(request) {
                const { bucket, key, scope, value } = request;
                configWrites.push({ bucket, key, scope: `${scope.kind}:${scope.name}`, value });
                return {
                    bucket,
                    bucketEntries: { [key]: value },
                    effectiveEntries: { [key]: value },
                    scope,
                };
            },
        })
    );

    const modeSelect = documentObject.getElementById("settings-context-menu-mode-select");
    const triggerSelect = documentObject.getElementById("settings-radial-menu-trigger-select");
    const triggerRow = documentObject.getElementById("settings-radial-menu-trigger-row");
    const markingCheckbox = documentObject.getElementById("settings-radial-marking-mode-checkbox");
    const markingRow = documentObject.getElementById("settings-radial-marking-mode-row");

    assert.equal(modeSelect?.value, "radial_trigger");
    assert.equal(triggerSelect?.value, "alt+right-click");
    assert.equal(triggerRow?.hidden, false);
    assert.equal(markingCheckbox?.checked, true);
    assert.equal(markingRow?.hidden, false);

    // Changing Settings -> Appearance switches mode to radial_default, hides trigger row, and persists to global:app.
    modeSelect.value = "radial_default";
    modeSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();

    assert.equal(triggerRow?.hidden, true);
    assert.equal(markingRow?.hidden, false);
    assert.equal(
        configWrites.some(
            (entry) =>
                entry.scope === "global:app" &&
                entry.key === "context_menu_mode" &&
                entry.value === "radial_default"
        ),
        true
    );

    // Close Settings and Vault modals so global canvas triggers are active (modal guard blocks while open).
    const settingsModal = documentObject.getElementById("settings-modal");
    const vaultModal = documentObject.getElementById("vault-modal");
    if (settingsModal) {
        settingsModal.hidden = true;
    }
    if (vaultModal) {
        vaultModal.hidden = true;
    }

    // Fallback empty-canvas right-click in radial_default opens radial pie; Shift+Right-Click stays classic.
    documentObject.dispatchEvent({
        altKey: false,
        clientX: 300,
        clientY: 260,
        ctrlKey: false,
        defaultPrevented: false,
        metaKey: false,
        preventDefault() {},
        shiftKey: false,
        target: documentObject.body,
        type: "contextmenu",
    });
    const overlayAfterClick = documentObject.body.querySelector(".radial-menu-overlay");
    assert.equal(Boolean(overlayAfterClick && !overlayAfterClick.hidden), true);

    // Dismiss via Escape before testing drag-armed marking mode.
    documentObject.dispatchEvent({
        defaultPrevented: false,
        key: "Escape",
        preventDefault() {},
        stopImmediatePropagation() {},
        stopPropagation() {},
        target: documentObject.body,
        type: "keydown",
    });
    assert.equal(overlayAfterClick?.hidden, true);

    // Windows-style press-drag (mousedown button=2 + pointermove >= 10px) opens radial menu and suppresses trailing contextmenu.
    documentObject.dispatchEvent({
        altKey: false,
        button: 2,
        clientX: 400,
        clientY: 320,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        target: documentObject.body,
        type: "mousedown",
    });
    documentObject.dispatchEvent({
        clientX: 425,
        clientY: 320,
        target: documentObject.body,
        type: "pointermove",
    });
    const overlayAfterDrag = documentObject.body.querySelector(".radial-menu-overlay");
    assert.equal(Boolean(overlayAfterDrag && !overlayAfterDrag.hidden), true);

    let trailingPrevented = false;
    documentObject.dispatchEvent({
        altKey: false,
        clientX: 425,
        clientY: 320,
        ctrlKey: false,
        defaultPrevented: false,
        metaKey: false,
        preventDefault() {
            trailingPrevented = true;
        },
        shiftKey: false,
        target: documentObject.body,
        type: "contextmenu",
    });
    assert.equal(trailingPrevented, true, "trailing contextmenu after drag-armed radial open must be suppressed");
});

test("regression: radial_layout reserves pinned/back angles without collisions and radial_menu handles pointercancel, modified chords, Tab trap, and focus restore", (t) => {
    // 1. Pinned angles + backAngleDeg are reserved; auto items occupy unclaimed slots with zero overlap;
    //    duplicate pinned angles are separated deterministically; equal adjacent anchors never yield 360° spans.
    const mixedRing = computeRadialRingLayout(
        normalizeRadialMenuItems([
            { actionId: "a", angle: 0, label: "Pinned East", onSelect() {} },
            { actionId: "b", label: "Auto 1", onSelect() {} },
            { actionId: "c", label: "Auto 2", onSelect() {} },
            { actionId: "d", label: "Auto 3", onSelect() {} },
        ]),
        { centerX: 400, centerY: 400, radiusPx: 100, viewportHeight: 800, viewportWidth: 1000 }
    );
    const mixedAngles = mixedRing.slots.map((slot) => slot.angleDeg);
    assert.equal(mixedAngles[0], 0, "pinned angle must stay at 0°");
    assert.equal(new Set(mixedAngles).size, 4, "auto items must not collide with pinned item angle");

    const dupAndBackRing = computeRadialRingLayout(
        normalizeRadialMenuItems([
            { actionId: "p1", angle: 90, label: "Pin A", onSelect() {} },
            { actionId: "p2", angle: 90, label: "Pin B", onSelect() {} },
            { actionId: "p3", angle: 180, label: "Collide Back", onSelect() {} },
            { actionId: "auto", label: "Auto", onSelect() {} },
        ]),
        {
            backAngleDeg: 180,
            centerX: 400,
            centerY: 400,
            radiusPx: 100,
            viewportHeight: 800,
            viewportWidth: 1000,
        }
    );
    const allAnchorAngles = [dupAndBackRing.backAngleDeg, ...dupAndBackRing.slots.map((s) => s.angleDeg)];
    assert.equal(
        new Set(allAnchorAngles).size,
        5,
        "duplicate pinned angles and backAngleDeg collisions must be separated deterministically"
    );
    assert.equal(dupAndBackRing.slots[0].angleDeg, 90);
    assert.notEqual(dupAndBackRing.slots[1].angleDeg, 90);
    assert.notEqual(dupAndBackRing.slots[2].angleDeg, 180);

    // 2. radial_menu: capture-phase pointercancel dismisses & clears 60ms dwell timer; modified chords ignored;
    //    Tab trapped; closing restores prior focus via restoreFocusSafely.
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    let activeIntervals = 0;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    globalObject.setInterval = (fn, ms) => {
        activeIntervals += 1;
        return realSetInterval(fn, ms);
    };
    globalObject.clearInterval = (id) => {
        activeIntervals = Math.max(0, activeIntervals - 1);
        return realClearInterval(id);
    };

    const triggerBtn = documentObject.createElement("button");
    documentObject.body.appendChild(triggerBtn);
    triggerBtn.focus();
    assert.equal(documentObject.activeElement === triggerBtn, true);

    const executed = [];
    const menu = createRadialContextMenu({
        documentObject,
        globalObject,
        isMarkingModeEnabled: () => true,
    });
    t.after(() => menu.dispose());

    menu.open(
        400,
        400,
        [
            { actionId: "one", label: "One", onSelect: () => executed.push("one") },
            { actionId: "two", label: "Two", onSelect: () => executed.push("two") },
        ],
        "app-docs",
        { altKey: false, buttons: 2, ctrlKey: false, metaKey: false, shiftKey: false, source: "pointer" }
    );
    assert.equal(menu.isOpen(), true);
    assert.equal(
        activeIntervals,
        0,
        "marking mode must not run a continuous background poll interval when idle"
    );

    // pointercancel dismisses menu, leaves zero active intervals, and restores focus to triggerBtn.
    documentObject.dispatchEvent({ type: "pointercancel" });
    assert.equal(menu.isOpen(), false, "pointercancel must dismiss radial menu");
    assert.equal(activeIntervals, 0, "pointercancel must keep active intervals at 0");
    assert.equal(documentObject.activeElement === triggerBtn, true, "close must restore prior focus");

    // Reopen, highlight slice 0, verify Ctrl+Space / Alt+Space do NOT execute slice, Tab is trapped, Escape restores focus.
    menu.open(
        400,
        400,
        [
            { actionId: "one", label: "One", onSelect: () => executed.push("one") },
            { actionId: "two", label: "Two", onSelect: () => executed.push("two") },
        ],
        "app-docs",
        { altKey: false, buttons: 0, ctrlKey: false, metaKey: false, shiftKey: false, source: "keyboard" }
    );
    documentObject.dispatchEvent({ key: "ArrowRight", type: "keydown" });
    documentObject.dispatchEvent({ altKey: true, key: " ", type: "keydown" });
    documentObject.dispatchEvent({ ctrlKey: true, key: " ", type: "keydown" });
    documentObject.dispatchEvent({ metaKey: true, key: "Enter", type: "keydown" });
    assert.deepEqual(executed, [], "modified chords (Ctrl/Alt/Meta + Space/Enter) must not activate radial slice");
    assert.equal(menu.isOpen(), true);

    const tabEvent = documentObject.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabEvent.defaultPrevented, true, "Tab must be trapped while radial menu is open");
    assert.equal(menu.isOpen(), true);

    documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(menu.isOpen(), false);
    assert.equal(documentObject.activeElement === triggerBtn, true, "Escape must restore prior focus");
});

test("regression: context_menu_host suppresses trailing contextmenu after >400ms right-drag in capture phase while bypassing host synthetic dispatch", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    globalObject.MouseEvent = class MockMouseEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.bubbles = Boolean(init.bubbles);
            this.cancelable = Boolean(init.cancelable);
            this.button = init.button ?? 0;
            this.buttons = init.buttons ?? 0;
            this.clientX = init.clientX ?? 0;
            this.clientY = init.clientY ?? 0;
            this.altKey = Boolean(init.altKey);
            this.ctrlKey = Boolean(init.ctrlKey);
            this.metaKey = Boolean(init.metaKey);
            this.shiftKey = Boolean(init.shiftKey);
            this.defaultPrevented = false;
            this.immediateStopped = false;
        }
        preventDefault() {
            this.defaultPrevented = true;
        }
        stopImmediatePropagation() {
            this.immediateStopped = true;
        }
        stopPropagation() {}
    };

    const host = createShellContextMenuHost({
        documentObject,
        getContextMenuMode: () => "radial_default",
        getRadialMarkingMode: () => true,
        globalObject,
        isModalOpen: () => false,
    });
    const unbind = host.bindGlobalTriggers(documentObject);
    t.after(() => {
        unbind();
        host.dispose();
    });

    const targetEl = documentObject.createElement("div");
    documentObject.body.appendChild(targetEl);
    let targetContextMenuHits = 0;
    targetEl.addEventListener("contextmenu", (event) => {
        targetContextMenuHits += 1;
        event.preventDefault?.();
        host.open(
            event.clientX,
            event.clientY,
            [{ actionId: "target:act", label: "Target Action", onSelect() {} }],
            "app-docs",
            { altKey: false, buttons: 2, ctrlKey: false, metaKey: false, shiftKey: false, source: "contextmenu" }
        );
    });

    const realDateNow = Date.now;
    let fakeNow = 10_000;
    Date.now = () => fakeNow;
    t.after(() => {
        Date.now = realDateNow;
    });

    // 1. Right mousedown on targetEl + drag >= 10px -> synthetic contextmenu MUST reach targetEl listener!
    documentObject.dispatchEvent({
        altKey: false,
        button: 2,
        clientX: 300,
        clientY: 300,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        target: targetEl,
        type: "mousedown",
    });
    documentObject.dispatchEvent({
        clientX: 325,
        clientY: 300,
        target: targetEl,
        type: "pointermove",
    });
    assert.equal(targetContextMenuHits, 1, "host synthetic contextmenu must bypass capture suppressor and reach target");
    assert.equal(host.isOpen(), true);

    // 2. Simulate >400ms marking stroke (1000ms later), release right button -> pointerup rearms 400ms trailing window.
    fakeNow += 1000;
    documentObject.dispatchEvent({ clientX: 380, clientY: 300, target: targetEl, type: "pointerup" });
    assert.equal(host.isOpen(), false);

    // 3. WebView2 trailing native contextmenu arrives 10ms after pointerup -> capture listener suppresses it
    //    BEFORE targetEl's bubble/target listener can run!
    fakeNow += 10;
    const trailingEvent = targetEl.dispatchEvent({
        bubbles: true,
        clientX: 380,
        clientY: 300,
        type: "contextmenu",
    });
    assert.equal(
        trailingEvent.defaultPrevented,
        true,
        "trailing contextmenu after >400ms marking stroke must be prevented"
    );
    assert.equal(
        trailingEvent._immediateStopped,
        true,
        "trailing contextmenu must stopImmediatePropagation in capture phase"
    );
    assert.equal(targetContextMenuHits, 1, "target element contextmenu listener must not fire on suppressed trailing event");
    assert.equal(host.isOpen(), false);
});

test("radial context menu attaches global listeners dynamically only while open and uses passive capture pointermove", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    /** @type {Array<{ opts: unknown, type: string }>} */
    const recordedAdds = [];
    const origAdd = documentObject.addEventListener.bind(documentObject);
    documentObject.addEventListener = (type, handler, opts) => {
        recordedAdds.push({ opts, type });
        return origAdd(type, handler, opts);
    };

    const radialMenu = createRadialContextMenu({
        documentObject,
        globalObject,
        isMarkingModeEnabled: () => true,
    });
    t.after(() => radialMenu.dispose());

    assert.equal(
        documentObject.listenerCount(),
        0,
        "closed radial menu must attach zero document listeners"
    );
    assert.equal(
        globalObject.listenerCount(),
        0,
        "closed radial menu must attach zero global listeners"
    );

    radialMenu.open(300, 300, [
        { actionId: "a", label: "Alpha", onSelect() {} },
        { actionId: "b", label: "Beta", onSelect() {} },
    ]);
    assert.equal(radialMenu.isOpen(), true);
    assert.equal(documentObject.listenerCount(), 5, "open radial menu attaches 5 document listeners");
    assert.equal(globalObject.listenerCount(), 2, "open radial menu attaches resize and blur listeners");

    const pointerMoveReg = recordedAdds.find((entry) => entry.type === "pointermove");
    assert.ok(pointerMoveReg !== undefined, "open radial menu must attach pointermove");
    assert.equal(
        /** @type {{ capture?: boolean }} */ (pointerMoveReg.opts)?.capture,
        true,
        "pointermove listener must use capture phase"
    );
    assert.equal(
        /** @type {{ passive?: boolean }} */ (pointerMoveReg.opts)?.passive,
        true,
        "pointermove listener must be passive"
    );

    radialMenu.close();
    assert.equal(radialMenu.isOpen(), false);
    assert.equal(
        documentObject.listenerCount(),
        0,
        "closing radial menu must detach all document listeners"
    );
    assert.equal(
        globalObject.listenerCount(),
        0,
        "closing radial menu must detach all global listeners"
    );

    // Reopening re-attaches listeners cleanly and dispose() detaches them cleanly.
    radialMenu.open(300, 300, [{ actionId: "a", label: "Alpha", onSelect() {} }]);
    assert.equal(documentObject.listenerCount(), 5);
    assert.equal(globalObject.listenerCount(), 2);

    radialMenu.dispose();
    assert.equal(documentObject.listenerCount(), 0, "dispose must leave zero document listeners");
    assert.equal(globalObject.listenerCount(), 0, "dispose must leave zero global listeners");
});

test("createShellContextMenuHost suppresses unhandled native contextmenu across classic, modal, video, open-menu, and radial modes", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    /** @type {"classic" | "radial_default" | "radial_trigger"} */
    let mode = "classic";
    let modalOpen = false;
    const host = createShellContextMenuHost({
        documentObject,
        getContextMenuMode: () => mode,
        getRadialMarkingMode: () => false,
        getRadialMenuTrigger: () => "ctrl+right-click",
        globalObject,
        isModalOpen: () => modalOpen,
        onOpenCommandPalette: () => {},
    });
    const unbind = host.bindGlobalTriggers(documentObject);
    t.after(() => {
        unbind();
        host.dispose();
    });

    const videoEl = documentObject.createElement("video");
    const volumeSlider = documentObject.createElement("input");
    volumeSlider.type = "range";
    const speedSelect = documentObject.createElement("select");
    documentObject.body.append(videoEl, volumeSlider, speedSelect);

    const dispatchContextMenu = (target, extra = {}) => {
        let preventCount = 0;
        const event = target.dispatchEvent({
            altKey: false,
            clientX: 180,
            clientY: 140,
            ctrlKey: false,
            defaultPrevented: false,
            metaKey: false,
            preventDefault() {
                this.defaultPrevented = true;
                preventCount += 1;
            },
            shiftKey: false,
            type: "contextmenu",
            ...extra,
        });
        return { defaultPrevented: Boolean(event.defaultPrevented), preventCount };
    };

    // 1. Classic mode suppresses unhandled right-clicks on body, <video>, range slider, and <select> without opening any menu.
    for (const [label, target] of [
        ["empty body", documentObject.body],
        ["video element", videoEl],
        ["range input", volumeSlider],
        ["select element", speedSelect],
    ]) {
        const result = dispatchContextMenu(target);
        assert.equal(result.defaultPrevented, true, `classic mode must suppress native contextmenu on ${label}`);
        assert.equal(host.isOpen(), false, `classic mode must not open a menu on unhandled ${label}`);
    }

    // 2. Open modal suppresses native contextmenu without opening global radial menu.
    mode = "radial_default";
    modalOpen = true;
    const modalResult = dispatchContextMenu(documentObject.body);
    assert.equal(modalResult.defaultPrevented, true, "open modal must suppress native contextmenu");
    assert.equal(host.isOpen(), false, "open modal must not open global radial menu");
    modalOpen = false;

    // 3. Shift+Right-Click in radial_default on unhandled target suppresses native menu without opening any menu.
    const shiftResult = dispatchContextMenu(videoEl, { shiftKey: true });
    assert.equal(shiftResult.defaultPrevented, true, "Shift+Right-Click in radial_default must suppress native contextmenu");
    assert.equal(host.isOpen(), false, "Shift+Right-Click on unhandled target must not open radial menu");

    // 4. Unmodified right-click in radial_trigger suppresses native menu without opening radial; matching trigger opens radial.
    mode = "radial_trigger";
    const plainTriggerResult = dispatchContextMenu(videoEl);
    assert.equal(plainTriggerResult.defaultPrevented, true, "unmodified right-click in radial_trigger must suppress native contextmenu");
    assert.equal(host.isOpen(), false, "unmodified right-click in radial_trigger must not open radial menu");

    const matchingTriggerResult = dispatchContextMenu(videoEl, { ctrlKey: true });
    assert.equal(matchingTriggerResult.defaultPrevented, true, "matching trigger in radial_trigger must prevent default");
    assert.equal(host.getActivePresentation(), "radial", "matching trigger in radial_trigger must open radial menu");
    host.close();

    // 5. Right-clicking while a classic menu is already open suppresses native menu without replacing it with a radial menu.
    mode = "radial_default";
    host.open(120, 120, [{ actionId: "a", label: "Alpha", onSelect() {} }], null, {
        shiftKey: true,
        source: "contextmenu",
    });
    assert.equal(host.getActivePresentation(), "classic");
    const openMenuNode = documentObject.body.querySelector(".context-menu");
    assert.ok(openMenuNode !== null);
    const overOpenMenuResult = dispatchContextMenu(openMenuNode);
    assert.equal(overOpenMenuResult.defaultPrevented, true, "right-click over open classic menu must suppress native menu");
    assert.equal(host.getActivePresentation(), "classic", "right-click over open classic menu must not open radial menu");
    host.close();

    // 6. Explicit surface handler still opens its menu cleanly and prevents double preventDefault.
    mode = "classic";
    const customRow = documentObject.createElement("div");
    documentObject.body.appendChild(customRow);
    customRow.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        host.open(event.clientX, event.clientY, [{ actionId: "custom", label: "Custom", onSelect() {} }]);
    });
    const customResult = dispatchContextMenu(customRow);
    assert.equal(customResult.defaultPrevented, true);
    assert.equal(customResult.preventCount, 1, "already-prevented surface contextmenu must not be prevented twice");
    assert.equal(host.getActivePresentation(), "classic");

    unbind();
    host.dispose();
    assert.equal(documentObject.listenerCount(), 0, "unbind + dispose must leave zero document listeners");
});
