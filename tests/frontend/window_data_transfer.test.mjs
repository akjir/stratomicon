// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for Shell-brokered cross-window drag-and-drop data transfers
 * across Core windows, sandboxed external plugin iframes, and multi-workspace hover switches.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createSandboxWindowTransferController } from "../../frontend/plugin-host/sandbox_transfer.js";
import {
    MAX_TRANSFER_ENTRIES,
    MAX_TRANSFER_JSON_BYTES,
    MAX_TRANSFER_TYPES,
    cloneBoundedTransferData,
    extractTransferSystemFsEntries,
    extractTransferVaultFileEntries,
    isValidTransferType,
    normalizeDropCommitResult,
    normalizeDropEvaluation,
    normalizeTransferDragSpec,
    normalizeTransferTypes,
    resolveTransferOfferSummary,
} from "../../frontend/shared/data_transfer.js";
import { createShellDataTransferController } from "../../frontend/shell/data_transfer.js";
import { createShellHost } from "../../frontend/shell/host.js";
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

function makeRect(left, top, width, height) {
    return {
        bottom: top + height,
        height,
        left,
        right: left + width,
        top,
        width,
    };
}

function attachRect(element, rect) {
    element.getBoundingClientRect = () => rect;
}

function createCoreTestPluginDescriptor(id, slotId, title, isDefault = false) {
    return {
        active: true,
        blockHandlers: [],
        description: `${title} test plugin.`,
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id,
        name: title,
        origin: "core",
        packageFormat: "directory",
        permissions: ["file:read", "file:write"],
        required: false,
        riskLevel: "low",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: { entry: `ui/${id}.js`, styles: null, tagName: null },
        uiSlots: [
            {
                default: isDefault,
                id: slotId,
                order: 20,
                placement: "top",
                region: "window",
                title,
                windowMode: "multi",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
}

function createExternalTestPluginDescriptor(id, slotId, title) {
    return {
        active: true,
        blockHandlers: [],
        description: `${title} external test plugin.`,
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id,
        name: title,
        origin: "external",
        packageFormat: "directory",
        permissions: ["file:read"],
        required: false,
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: { entry: `ui/${id}.js`, styles: null, tagName: null },
        uiSlots: [
            {
                id: slotId,
                order: 30,
                placement: "top",
                region: "window",
                title,
                windowMode: "multi",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
}

function makePointerEvent(type, clientX, clientY, extra = {}) {
    return {
        altKey: false,
        button: 0,
        clientX,
        clientY,
        ctrlKey: false,
        currentTarget: extra.currentTarget ?? null,
        isTrusted: true,
        pointerId: 1,
        preventDefault() {},
        shiftKey: false,
        stopPropagation() {},
        target: extra.target ?? extra.currentTarget ?? null,
        type,
        ...extra,
    };
}

function makeKeyEvent(type, key, extra = {}) {
    return {
        altKey: false,
        code: key,
        ctrlKey: key === "Control",
        defaultPrevented: false,
        key,
        metaKey: false,
        preventDefault() {
            this.defaultPrevented = true;
        },
        repeat: false,
        shiftKey: false,
        stopImmediatePropagation() {},
        stopPropagation() {},
        type,
        ...extra,
    };
}

test("shared data_transfer helpers validate types, bounds, prototype safety, and default-deny results", () => {
    assert.equal(isValidTransferType("stratomicon/system-fs-entries"), true);
    assert.equal(isValidTransferType("stratomicon/vault-files"), true);
    assert.equal(isValidTransferType("stratomicon/nom-entities"), true);
    assert.equal(isValidTransferType("stratomicon/nom-blocks"), true);
    assert.equal(isValidTransferType("text/plain"), true);
    assert.equal(isValidTransferType("plugin:files/entry-list"), true);
    assert.equal(isValidTransferType("plugin:files/item.v1"), true);

    for (const badType of [
        "",
        "text/html",
        "stratomicon/unknown",
        "plugin:BAD/item",
        "plugin:core_bad/item",
        "plugin:files/../escape",
        "plugin:files/",
        "plugin:/item",
    ]) {
        assert.equal(
            isValidTransferType(badType),
            false,
            `Expected invalid transfer type to be rejected: ${JSON.stringify(badType)}`
        );
    }

    const manyTypes = Array.from({ length: MAX_TRANSFER_TYPES + 4 }, (_, i) => `plugin:demo/t${i}`);
    assert.equal(normalizeTransferTypes(manyTypes).length, MAX_TRANSFER_TYPES);

    // Prototype pollution keys must be stripped and result must be deeply frozen.
    const hostilePayload = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":{"bad":1},"entries":[{"path":"/tmp/a"}]}'
    );
    const cloned = cloneBoundedTransferData(hostilePayload);
    assert.equal(cloned.ok, true);
    assert.equal(Object.hasOwn(cloned.value, "__proto__"), false);
    assert.equal(Object.hasOwn(cloned.value, "constructor"), false);
    assert.deepEqual(cloned.value, { entries: [{ path: "/tmp/a" }] });
    assert.equal(Object.isFrozen(cloned.value), true);
    assert.equal(Object.isFrozen(cloned.value.entries), true);
    assert.equal(({}).polluted, undefined);

    // Cyclic objects, deep nesting, and oversized payloads must fail cleanly.
    const cyclic = {};
    cyclic.self = cyclic;
    assert.equal(cloneBoundedTransferData(cyclic).ok, false);

    let deep = { leaf: 1 };
    for (let i = 0; i < 20; i += 1) {
        deep = { next: deep };
    }
    assert.equal(cloneBoundedTransferData(deep).ok, false);

    const oversized = { blob: "x".repeat(MAX_TRANSFER_JSON_BYTES + 128) };
    assert.equal(cloneBoundedTransferData(oversized).ok, false);

    // Default-deny evaluation and commit normalization.
    assert.deepEqual(normalizeDropEvaluation(undefined, ["move", "copy"], "move"), {
        accepted: false,
        effect: "none",
        label: null,
    });
    assert.deepEqual(normalizeDropEvaluation(false, ["move"], "move"), {
        accepted: false,
        effect: "none",
        label: null,
    });
    assert.deepEqual(normalizeDropEvaluation({ accepted: false, effect: "move" }, ["move"], "move"), {
        accepted: false,
        effect: "none",
        label: null,
    });
    assert.deepEqual(
        normalizeDropEvaluation(
            { accepted: true, effect: "copy", label: "Copy\nto\tDocs" },
            ["move", "copy"],
            "move"
        ),
        { accepted: true, effect: "copy", label: "Copy to Docs" }
    );
    // Disallowed effect falls back to allowed effect instead of granting "copy".
    assert.deepEqual(
        normalizeDropEvaluation({ accepted: true, effect: "copy" }, ["move"], "move"),
        { accepted: true, effect: "move", label: null }
    );
    assert.deepEqual(normalizeDropCommitResult(null, ["move"], "move"), {
        accepted: false,
        effect: "none",
    });
    assert.deepEqual(normalizeDropCommitResult({ accepted: true, effect: "copy" }, ["move", "copy"], "move"), {
        accepted: true,
        effect: "copy",
    });

    const invalidSpec = normalizeTransferDragSpec({ payload: {}, types: ["text/html"] });
    assert.equal(invalidSpec.ok, false);
});

test("Core-to-Core transfer enforces default-deny, two-stage privacy, samePluginMeta gating, Ctrl copy, and Escape cancel", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject({ innerHeight: 800, innerWidth: 1200 });
    const stageElement = documentObject.getElementById("tile-stage");
    attachRect(stageElement, makeRect(44, 38, 1156, 762));

    /** @type {Map<string, any>} */
    const mountedWindows = new Map();
    const pluginModules = new Map([
        [
            "ui/files-core.js",
            {
                activate(context) {
                    const disposeType = context.shell.mountWindowSlot("browser", (windowContext) => {
                        mountedWindows.set(windowContext.windowId, {
                            pluginId: "files-core",
                            windowContext,
                        });
                        return () => mountedWindows.delete(windowContext.windowId);
                    });
                    return { dispose: disposeType };
                },
            },
        ],
        [
            "ui/other-core.js",
            {
                activate(context) {
                    const disposeType = context.shell.mountWindowSlot("receiver", (windowContext) => {
                        mountedWindows.set(windowContext.windowId, {
                            pluginId: "other-core",
                            windowContext,
                        });
                        return () => mountedWindows.delete(windowContext.windowId);
                    });
                    return { dispose: disposeType };
                },
            },
        ],
    ]);

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                createCoreTestPluginDescriptor("files-core", "browser", "Files core", true),
                createCoreTestPluginDescriptor("other-core", "receiver", "Other core"),
            ];
        },
    });

    const host = createShellHost({
        documentObject,
        globalObject,
        importPluginModule: async (url) => {
            const cleanUrl = String(url).split("?")[0];
            for (const [suffix, mod] of pluginModules.entries()) {
                if (cleanUrl.endsWith(suffix)) {
                    return mod;
                }
            }
            throw new Error(`Unexpected module URL: ${url}`);
        },
    });
    t.after(() => host.dispose());

    await host.bootstrap(transport);
    await flushMicrotasks(12);

    const win1 = host.workspaceStore.getWorkspaceWindows(1)[0]?.windowId;
    assert.ok(win1, "Expected initial files-core window");
    const win2 = host.workspaceStore.spawnWindow("files-core:browser", {
        axis: "row",
        targetWindowId: win1,
    })?.windowId;
    const win3 = host.workspaceStore.spawnWindow("other-core:receiver", {
        axis: "column",
        targetWindowId: win2,
    })?.windowId;
    assert.ok(win2 && win3, "Expected sibling windows to mount");

    const win1Ctx = mountedWindows.get(win1).windowContext;
    const win2Ctx = mountedWindows.get(win2).windowContext;
    const win3Ctx = mountedWindows.get(win3).windowContext;

    // 1. Default-deny when target window has no registered drop target.
    const dragDeniedPromise = win1Ctx.windowShell.startDrag(
        makePointerEvent("pointerdown", 120, 140),
        {
            allowedEffects: ["move", "copy"],
            hints: { kinds: ["file"] },
            payload: { entries: [{ kind: "file", path: "/secret/a.txt" }] },
            preview: { count: 1, icon: "file", label: "a.txt" },
            samePluginMeta: { sourcePaths: ["/secret/a.txt"] },
            types: ["stratomicon/system-fs-entries"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointermove", 900, 200));
    documentObject.dispatchEvent(makePointerEvent("pointerup", 900, 200));
    const deniedResult = await dragDeniedPromise;
    assert.deepEqual(deniedResult, {
        accepted: false,
        cancelled: false,
        effect: "none",
        targetWindowId: null,
    });

    // 2. Register explicit targets on win2 (same plugin) and win3 (different plugin).
    const win2Offers = [];
    let win2LeaveCount = 0;
    const win2Drops = [];
    const unregisterWin2 = win2Ctx.windowShell.registerDropTarget({
        accepts: ["stratomicon/system-fs-entries"],
        onDragLeave() {
            win2LeaveCount += 1;
        },
        onDragOver(offer) {
            win2Offers.push(offer);
            return {
                accepted: true,
                effect: offer.requestedEffect,
                label: offer.requestedEffect === "copy" ? "Copy to Archive" : "Move to Archive",
            };
        },
        onDrop(transfer) {
            win2Drops.push(transfer);
            return { accepted: true, effect: transfer.effect };
        },
    });
    t.after(unregisterWin2);

    const win3Offers = [];
    const win3Drops = [];
    const unregisterWin3 = win3Ctx.windowShell.registerDropTarget({
        accepts: ["stratomicon/system-fs-entries"],
        onDragOver(offer) {
            win3Offers.push(offer);
            return { accepted: true, effect: offer.requestedEffect, label: "Import" };
        },
        onDrop(transfer) {
            win3Drops.push(transfer);
            return { accepted: true, effect: transfer.effect };
        },
    });
    t.after(unregisterWin3);

    // Drag from win1 -> hover win3 (other plugin) -> move to win2 (same plugin) -> hold Ctrl -> drop!
    const dragCopyPromise = win1Ctx.windowShell.startDrag(
        makePointerEvent("pointerdown", 120, 140),
        {
            allowedEffects: ["move", "copy"],
            hints: { kinds: ["file"] },
            payload: { entries: [{ kind: "file", path: "/secret/report.pdf" }] },
            preview: { count: 1, icon: "file", label: "report.pdf" },
            samePluginMeta: { sourcePaths: ["/secret/report.pdf"] },
            types: ["stratomicon/system-fs-entries"],
        }
    );
    // Right half split vertically: win2 is top-right (~x=900, y=200), win3 is bottom-right (~x=900, y=620).
    documentObject.dispatchEvent(makePointerEvent("pointermove", 900, 620));
    await flushMicrotasks(4);
    assert.equal(win3Offers.length >= 1, true, "Expected win3 to receive hover offer");
    assert.equal("payload" in win3Offers[0], false, "Hover offer must NEVER expose payload");
    assert.equal(
        "samePluginMeta" in win3Offers[0],
        false,
        "Cross-plugin hover offer must strip samePluginMeta"
    );
    assert.equal(win3Offers[0].isSamePlugin, false);

    // Move up into win2 (same plugin) with Ctrl pressed for copy mode.
    documentObject.dispatchEvent(makePointerEvent("pointermove", 900, 200, { ctrlKey: true }));
    await flushMicrotasks(4);
    assert.equal(win2Offers.length >= 1, true, "Expected win2 to receive hover offer");
    assert.equal("payload" in win2Offers[0], false, "Same-plugin hover offer must still omit payload");
    assert.deepEqual(win2Offers[0].samePluginMeta, { sourcePaths: ["/secret/report.pdf"] });
    assert.equal(win2Offers[0].isSamePlugin, true);
    assert.equal(win2Offers[0].requestedEffect, "copy");

    documentObject.dispatchEvent(makePointerEvent("pointerup", 900, 200, { ctrlKey: true }));
    const copyResult = await dragCopyPromise;
    assert.deepEqual(copyResult, {
        accepted: true,
        cancelled: false,
        effect: "copy",
        targetWindowId: win2,
    });
    assert.equal(win3Drops.length, 0, "Previously hovered win3 must not receive drop");
    assert.equal(win2Drops.length, 1, "Winning target win2 must receive drop");
    assert.deepEqual(win2Drops[0].payload, { entries: [{ kind: "file", path: "/secret/report.pdf" }] });

    // 3. Escape cancels active drag and fires onDragLeave without calling onDrop.
    const dropsBeforeCancel = win2Drops.length;
    const leavesBeforeCancel = win2LeaveCount;
    const cancelPromise = win1Ctx.windowShell.startDrag(
        makePointerEvent("pointerdown", 120, 140),
        {
            allowedEffects: ["move"],
            payload: { entries: [{ kind: "file", path: "/secret/b.txt" }] },
            preview: { count: 1, label: "b.txt" },
            types: ["stratomicon/system-fs-entries"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointermove", 900, 200));
    await flushMicrotasks(4);
    documentObject.dispatchEvent(makeKeyEvent("keydown", "Escape"));
    const cancelResult = await cancelPromise;
    assert.deepEqual(cancelResult, {
        accepted: false,
        cancelled: true,
        effect: "none",
        targetWindowId: null,
    });
    assert.equal(win2Drops.length, dropsBeforeCancel);
    assert.equal(win2LeaveCount > leavesBeforeCancel, true, "Expected onDragLeave on cancel");
});

test("External-to-External sandboxed iframes exchange files with local coordinates, samePluginMeta isolation, and workspace hover-switch", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const stageElement = documentObject.getElementById("tile-stage");
    attachRect(stageElement, makeRect(44, 38, 1156, 762));

    /** @type {Map<string, any>} */
    const externalWindows = new Map();
    const receivedOffersByWindow = new Map();
    const receivedDropsByWindow = new Map();

    const sandboxHarness = createSandboxTestHarness({
        baseGlobal: {
            innerHeight: 800,
            innerWidth: 1200,
        },
        modulesByPluginId: {
            "ext-files": {
                activate(context) {
                    const dispose = context.shell.mountWindowSlot("ext-files:pane", (windowContext) => {
                        externalWindows.set(windowContext.windowId, windowContext);
                        const offers = [];
                        const drops = [];
                        receivedOffersByWindow.set(windowContext.windowId, offers);
                        receivedDropsByWindow.set(windowContext.windowId, drops);
                        const unregisterDrop = windowContext.windowShell.registerDropTarget({
                            accepts: ["stratomicon/system-fs-entries"],
                            onDragOver(offer) {
                                offers.push(offer);
                                return {
                                    accepted: !offer.isSameWindow,
                                    effect: offer.requestedEffect,
                                    label: "Move to target pane",
                                };
                            },
                            onDrop(transfer) {
                                drops.push(transfer);
                                return { accepted: true, effect: transfer.effect };
                            },
                        });
                        return () => {
                            unregisterDrop();
                            externalWindows.delete(windowContext.windowId);
                        };
                    });
                    return { dispose };
                },
            },
            "ext-other": {
                activate(context) {
                    const dispose = context.shell.mountWindowSlot("ext-other:pane", (windowContext) => {
                        externalWindows.set(windowContext.windowId, windowContext);
                        const offers = [];
                        receivedOffersByWindow.set(windowContext.windowId, offers);
                        const unregisterDrop = windowContext.windowShell.registerDropTarget({
                            accepts: ["stratomicon/system-fs-entries"],
                            onDragOver(offer) {
                                offers.push(offer);
                                return { accepted: false };
                            },
                            onDrop() {
                                return { accepted: false };
                            },
                        });
                        return () => {
                            unregisterDrop();
                            externalWindows.delete(windowContext.windowId);
                        };
                    });
                    return { dispose };
                },
            },
        },
        testContext: t,
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                createExternalTestPluginDescriptor("ext-files", "pane", "External files"),
                createExternalTestPluginDescriptor("ext-other", "pane", "External other"),
            ];
        },
    });

    const host = createShellHost({
        documentObject,
        fetchPluginAssetText: sandboxHarness.fetchPluginAssetText,
        globalObject: sandboxHarness.globalObject,
        onSandboxIframeMounted: sandboxHarness.onSandboxIframeMounted,
        workspaceHoverSwitchDelayMs: 25,
    });
    t.after(() => host.dispose());

    await host.bootstrap(transport);
    await settleSandboxMessages(20);

    // Open two ext-files windows side-by-side on WS 1 and one ext-files window on WS 2 + ext-other on WS 1.
    const winWs1Left = host.workspaceStore.spawnWindow("ext-files:pane", { workspaceId: 1 })?.windowId;
    const winWs1Right = host.workspaceStore.spawnWindow("ext-other:pane", {
        axis: "row",
        targetWindowId: winWs1Left,
        workspaceId: 1,
    })?.windowId;
    const winWs2Target = host.workspaceStore.spawnWindow("ext-files:pane", { workspaceId: 2 })?.windowId;
    assert.ok(winWs1Left && winWs1Right && winWs2Target);
    await waitForSandboxCondition(
        () =>
            externalWindows.has(winWs1Left) &&
            externalWindows.has(winWs1Right) &&
            externalWindows.has(winWs2Target) &&
            sandboxHarness.frames.some((frame) => frame.initPayload.windowId === winWs1Left) &&
            sandboxHarness.frames.some((frame) => frame.initPayload.windowId === winWs1Right) &&
            sandboxHarness.frames.some((frame) => frame.initPayload.windowId === winWs2Target)
    );

    // Assign concrete client rects to mounted iframes and WS 2 Top Bar pill.
    const frameLeft = sandboxHarness.frames.find((frame) => frame.initPayload.windowId === winWs1Left);
    const frameRight = sandboxHarness.frames.find((frame) => frame.initPayload.windowId === winWs1Right);
    const frameWs2 = sandboxHarness.frames.find((frame) => frame.initPayload.windowId === winWs2Target);
    assert.ok(frameLeft && frameRight && frameWs2);
    attachRect(frameLeft.iframe, makeRect(44, 69, 575, 731));
    attachRect(frameRight.iframe, makeRect(625, 69, 575, 731));
    attachRect(frameWs2.iframe, makeRect(44, 69, 1156, 731));

    const ws2Pill = documentObject.querySelector('[data-workspace-drop-target="2"]');
    assert.ok(ws2Pill, "Expected Top Bar workspace 2 pill");
    attachRect(ws2Pill, makeRect(120, 6, 36, 26));

    // Focus left window so interactive authorization passes for external drag start.
    host.workspaceStore.focusWindow(winWs1Left);
    await settleSandboxMessages(10);

    const leftWindowCtx = externalWindows.get(winWs1Left);
    assert.ok(leftWindowCtx, "Expected left external window context");

    // Start drag inside left iframe at local (50, 50) -> host (94, 119).
    const dragPromise = leftWindowCtx.windowShell.startDrag(
        makePointerEvent("pointerdown", 50, 50),
        {
            allowedEffects: ["move", "copy"],
            hints: { kinds: ["directory"] },
            payload: { entries: [{ kind: "directory", path: "/data/projects" }] },
            preview: { count: 1, icon: "folder", label: "projects" },
            samePluginMeta: { sourcePaths: ["/data/projects"] },
            types: ["stratomicon/system-fs-entries"],
        }
    );

    // 1. Move across into right iframe (ext-other) at host (700, 200) => left-local (656, 131).
    frameLeft.frameDocument.dispatchEvent(makePointerEvent("pointermove", 656, 131));
    await waitForSandboxCondition(() => (receivedOffersByWindow.get(winWs1Right)?.length ?? 0) >= 1);
    const otherOffers = receivedOffersByWindow.get(winWs1Right);
    assert.equal(otherOffers.length >= 1, true, "Expected ext-other to receive hover offer");
    assert.equal("payload" in otherOffers[0], false, "External hover must omit payload");
    assert.equal(
        "samePluginMeta" in otherOffers[0],
        false,
        "Cross-plugin external hover must strip samePluginMeta"
    );
    assert.equal(otherOffers[0].clientX, 75, "Target iframe localX should equal hostX - iframeLeft");
    assert.equal(otherOffers[0].clientY, 131, "Target iframe localY should equal hostY - iframeTop");

    // 2. Hover WS 2 pill at host (135, 18) => left-local (91, -51) to trigger workspace switch!
    frameLeft.frameDocument.dispatchEvent(makePointerEvent("pointermove", 91, -51));
    await waitForSandboxCondition(() => host.workspaceStore.getActiveWorkspaceId() === 2);
    assert.equal(
        host.workspaceStore.getActiveWorkspaceId(),
        2,
        "Hovering WS 2 pill during drag should switch active workspace to 2"
    );
    const leftShellRoot = documentObject.querySelector(`[data-window-id="${winWs1Left}"]`);
    assert.equal(
        leftShellRoot?.inert,
        false,
        "Source external window must remain non-inert while active drag continues on WS 2"
    );

    // 3. Move over WS 2 ext-files window at host (300, 220) => left-local (256, 151) and drop!
    frameLeft.frameDocument.dispatchEvent(makePointerEvent("pointermove", 256, 151));
    await waitForSandboxCondition(() => (receivedOffersByWindow.get(winWs2Target)?.length ?? 0) >= 1);
    const ws2Offers = receivedOffersByWindow.get(winWs2Target);
    assert.equal(ws2Offers.length >= 1, true, "Expected WS 2 ext-files window to receive hover offer");
    assert.deepEqual(ws2Offers[0].samePluginMeta, { sourcePaths: ["/data/projects"] });
    assert.equal(ws2Offers[0].localX, 256);
    assert.equal(ws2Offers[0].localY, 151);

    frameLeft.frameDocument.dispatchEvent(makePointerEvent("pointerup", 256, 151));
    const transferResult = await dragPromise;
    assert.deepEqual(transferResult, {
        accepted: true,
        cancelled: false,
        effect: "move",
        targetWindowId: winWs2Target,
    });
    const ws2Drops = receivedDropsByWindow.get(winWs2Target);
    assert.equal(ws2Drops.length, 1);
    assert.deepEqual(ws2Drops[0].payload, { entries: [{ kind: "directory", path: "/data/projects" }] });
    assert.equal(
        leftShellRoot?.inert,
        true,
        "Source external window must restore inert=true once cross-workspace drag completes"
    );
});

test("Core-to-External transfer, hover timeout fail-closed, modal cancel, and unload cleanup behave deterministically", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const stageElement = documentObject.getElementById("tile-stage");
    attachRect(stageElement, makeRect(44, 38, 1156, 762));

    /** @type {Map<string, any>} */
    const coreWindows = new Map();
    const externalDrops = [];
    let hangNextHover = false;

    const sandboxHarness = createSandboxTestHarness({
        baseGlobal: { innerHeight: 800, innerWidth: 1200 },
        modulesByPluginId: {
            "ext-drop": {
                activate(context) {
                    const dispose = context.shell.mountWindowSlot("ext-drop:receiver", (windowContext) => {
                        const unregister = windowContext.windowShell.registerDropTarget({
                            accepts: ["stratomicon/vault-files"],
                            onDragOver(offer) {
                                if (hangNextHover) {
                                    return new Promise(() => {});
                                }
                                return {
                                    accepted: true,
                                    effect: offer.requestedEffect,
                                    label: "Accept vault file",
                                };
                            },
                            onDrop(transfer) {
                                externalDrops.push(transfer);
                                return { accepted: true, effect: transfer.effect };
                            },
                        });
                        return () => unregister();
                    });
                    return { dispose };
                },
            },
        },
        testContext: t,
    });

    const coreModules = new Map([
        [
            "ui/core-sender.js",
            {
                activate(context) {
                    const dispose = context.shell.mountWindowSlot("pane", (windowContext) => {
                        coreWindows.set(windowContext.windowId, windowContext);
                        return () => coreWindows.delete(windowContext.windowId);
                    });
                    return { dispose };
                },
            },
        ],
    ]);

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                createCoreTestPluginDescriptor("core-sender", "pane", "Core sender", true),
                createExternalTestPluginDescriptor("ext-drop", "receiver", "External drop"),
            ];
        },
    });

    const host = createShellHost({
        documentObject,
        fetchPluginAssetText: sandboxHarness.fetchPluginAssetText,
        globalObject: sandboxHarness.globalObject,
        hoverProbeTimeoutMs: process.env.CI === "true" || process.env.CI === "1" ? 250 : 60,
        importPluginModule: async (url) => {
            const cleanUrl = String(url).split("?")[0];
            for (const [suffix, mod] of coreModules.entries()) {
                if (cleanUrl.endsWith(suffix)) {
                    return mod;
                }
            }
            throw new Error(`Unexpected core module URL: ${url}`);
        },
        onSandboxIframeMounted: sandboxHarness.onSandboxIframeMounted,
    });
    t.after(() => host.dispose());

    await host.bootstrap(transport);
    await settleSandboxMessages(20);

    const coreWinId = host.workspaceStore.getWorkspaceWindows(1)[0]?.windowId;
    const extWinId = host.workspaceStore.spawnWindow("ext-drop:receiver", {
        axis: "row",
        targetWindowId: coreWinId,
        workspaceId: 1,
    })?.windowId;
    assert.ok(coreWinId && extWinId);
    await settleSandboxMessages(25);

    const extFrame = sandboxHarness.frames.find((frame) => frame.initPayload.windowId === extWinId);
    assert.ok(extFrame);
    attachRect(extFrame.iframe, makeRect(625, 69, 575, 731));

    const coreCtx = coreWindows.get(coreWinId);

    // 1. Core -> External drop succeeds.
    const coreToExtPromise = coreCtx.windowShell.startDrag(
        makePointerEvent("pointerdown", 120, 140),
        {
            allowedEffects: ["move", "copy"],
            hints: { kinds: ["file"] },
            payload: { entries: [{ kind: "file", relativePath: "notes/plan.nom" }] },
            preview: { count: 1, icon: "file", label: "plan.nom" },
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointermove", 720, 200));
    await settleSandboxMessages(15);
    documentObject.dispatchEvent(makePointerEvent("pointerup", 720, 200));
    await settleSandboxMessages(15);
    const coreToExtResult = await coreToExtPromise;
    assert.deepEqual(coreToExtResult, {
        accepted: true,
        cancelled: false,
        effect: "move",
        targetWindowId: extWinId,
    });
    assert.equal(externalDrops.length, 1);
    assert.deepEqual(externalDrops[0].payload, {
        entries: [{ kind: "file", relativePath: "notes/plan.nom" }],
    });

    // 2. Unresponsive external onDragOver times out fail-closed.
    hangNextHover = true;
    const timeoutDragPromise = coreCtx.windowShell.startDrag(
        makePointerEvent("pointerdown", 120, 140),
        {
            allowedEffects: ["move"],
            payload: { entries: [{ kind: "file", relativePath: "notes/slow.nom" }] },
            preview: { count: 1, label: "slow.nom" },
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointermove", 720, 200));
    documentObject.dispatchEvent(makePointerEvent("pointerup", 720, 200));
    const timeoutResult = await timeoutDragPromise;
    assert.deepEqual(timeoutResult, {
        accepted: false,
        cancelled: false,
        effect: "none",
        targetWindowId: null,
    });
    assert.equal(externalDrops.length, 1, "Timed-out target must never receive drop payload");
    hangNextHover = false;

    // 3. Opening a host modal cancels an active drag immediately.
    const modalCancelPromise = coreCtx.windowShell.startDrag(
        makePointerEvent("pointerdown", 120, 140),
        {
            allowedEffects: ["move"],
            payload: { entries: [{ kind: "file", relativePath: "notes/modal.nom" }] },
            preview: { count: 1, label: "modal.nom" },
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointermove", 720, 200));
    await settleSandboxMessages(10);
    // Trigger Shortcuts modal via '#tile-shortcuts-btn' in Top Bar to open a real Shell modal.
    const shortcutsButton = documentObject.getElementById("tile-shortcuts-btn");
    assert.ok(shortcutsButton, "Expected Top Bar shortcuts button");
    shortcutsButton.click();
    const modalResult = await modalCancelPromise;
    assert.deepEqual(modalResult, {
        accepted: false,
        cancelled: true,
        effect: "none",
        targetWindowId: null,
    });
    // Close shortcuts modal cleanly.
    documentObject.dispatchEvent(makeKeyEvent("keydown", "Escape"));

    // 4. Closing the source window mid-drag cancels cleanly.
    const closeCancelPromise = coreCtx.windowShell.startDrag(
        makePointerEvent("pointerdown", 120, 140),
        {
            allowedEffects: ["move"],
            payload: { entries: [{ kind: "file", relativePath: "notes/close.nom" }] },
            preview: { count: 1, label: "close.nom" },
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointermove", 200, 200));
    host.workspaceStore.closeWindow(coreWinId);
    const closeCancelResult = await closeCancelPromise;
    assert.deepEqual(closeCancelResult, {
        accepted: false,
        cancelled: true,
        effect: "none",
        targetWindowId: null,
    });
});

test("sandbox transfer controller never falls through to unaccepted sibling targets and guards stale async probes", async () => {
    /** @type {Array<Record<string, any>>} */
    const postedMessages = [];
    const controller = createSandboxWindowTransferController({
        documentObject: null,
        isDisposed: () => false,
        postBridgeMessage: (message) => postedMessages.push(message),
        reportPluginError: () => {},
        sendRpcRequest: async () => ({ ok: true }),
    });

    let resolveSlowHover = null;
    let targetADropCount = 0;
    let targetBDropCount = 0;

    controller.registerDropTarget({
        accepts: ["stratomicon/vault-files"],
        onDragOver: (offer) => {
            if (offer.hints?.slow) {
                return new Promise((resolve) => {
                    resolveSlowHover = resolve;
                });
            }
            return { accepted: true, effect: "move" };
        },
        onDrop: () => {
            targetADropCount += 1;
            return { accepted: false };
        },
    });
    controller.registerDropTarget({
        accepts: ["stratomicon/vault-files"],
        onDragOver: () => ({ accepted: false }),
        onDrop: () => {
            targetBDropCount += 1;
            return { accepted: true, effect: "move" };
        },
    });

    const slowOverPromise = controller.handleTransferOver({
        offer: {
            allowedEffects: ["move"],
            clientX: 10,
            clientY: 10,
            hints: { slow: true },
            requestedEffect: "move",
            types: ["stratomicon/vault-files"],
        },
        requestId: 1,
        sessionId: 7,
    });
    await controller.handleTransferOver({
        offer: {
            allowedEffects: ["move"],
            clientX: 20,
            clientY: 20,
            hints: { slow: false },
            requestedEffect: "move",
            types: ["stratomicon/vault-files"],
        },
        requestId: 2,
        sessionId: 7,
    });
    resolveSlowHover?.({ accepted: false });
    await slowOverPromise;

    const overReplies = postedMessages.filter((msg) => msg.type === "sandbox:transfer-over-result");
    assert.equal(overReplies.find((msg) => msg.requestId === 2)?.result?.accepted, true);
    assert.equal(overReplies.find((msg) => msg.requestId === 1)?.result?.accepted, false);

    await controller.handleTransferDrop({
        requestId: 3,
        sessionId: 7,
        transfer: {
            allowedEffects: ["move"],
            effect: "move",
            payload: { entries: [{ kind: "file", relativePath: "notes/a.nom" }] },
            types: ["stratomicon/vault-files"],
        },
    });
    assert.equal(targetADropCount, 1);
    assert.equal(targetBDropCount, 0, "Unaccepted sibling drop target must never receive onDrop");
    const dropReply = postedMessages.find((msg) => msg.type === "sandbox:transfer-drop-result");
    assert.equal(dropReply?.result?.accepted, false);
    controller.dispose();
});

test("regression: data_transfer settles rejected commitDrop, enforces Core async hover/drop timeouts, validates external coords, and cancels external drag on blur", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject({ innerHeight: 800, innerWidth: 1200 });
    const stageElement = documentObject.getElementById("tile-stage");
    attachRect(stageElement, makeRect(0, 0, 1200, 800));

    let currentDropTarget = null;
    const mockShell = {
        getAcceptedDropTypes: () => ["stratomicon/vault-files"],
        getBodyClientRect: () => makeRect(0, 0, 600, 800),
        getDropTargets: () => (currentDropTarget ? [currentDropTarget] : []),
        setDragSourceKeepAlive() {},
        setTransferDropState() {},
    };
    const mockWindows = new Map([
        ["win-core", { pluginId: "app-docs", windowId: "win-core" }],
        ["win-ext", { pluginId: "ext-demo", windowId: "win-ext" }],
    ]);
    const workspaceStore = {
        getActiveWorkspaceId: () => 1,
        getWindow: (id) => mockWindows.get(id) ?? null,
        switchWorkspace() {},
    };

    const broker = createShellDataTransferController({
        documentObject,
        dropCommitTimeoutMs: 30,
        getStageElement: () => stageElement,
        getTilingStage: () => ({
            getWindowShell: (id) => (mockWindows.has(id) ? mockShell : null),
            resolveWindowAtPoint: (x) => (x < 600 ? "win-core" : "win-ext"),
        }),
        getVaultEpoch: () => 1,
        globalObject,
        hoverProbeTimeoutMs: 25,
        isModalOpen: () => false,
        workspaceStore,
    });
    t.after(() => broker.dispose());

    const iframeEl = documentObject.createElement("iframe");
    attachRect(iframeEl, makeRect(600, 0, 600, 800));
    const extCompletions = [];
    let rejectNextExternalDrop = false;
    const unregisterExt = broker.registerExternalWindow("win-ext", {
        getIframeElement: () => iframeEl,
        notifyComplete(sessionId, result) {
            extCompletions.push({ result, sessionId });
        },
        notifyLeave() {},
        async requestDrop() {
            if (rejectNextExternalDrop) {
                throw new Error("Simulated external bridge drop rejection");
            }
            return { accepted: true, effect: "move" };
        },
        async requestOver() {
            return { accepted: true, effect: "move" };
        },
    });
    t.after(unregisterExt);
    broker.setExternalDropTargetConfig("win-ext", {
        accepts: ["stratomicon/vault-files"],
        active: true,
    });

    // 1. Uncaught rejection inside commitDrop settles session via finally and never deadlocks subsequent drags.
    rejectNextExternalDrop = true;
    const rejectedDropPromise = broker.startCoreDrag(
        "win-core",
        makePointerEvent("pointerdown", 100, 100),
        {
            allowedEffects: ["move"],
            payload: { relativePath: "a.nom" },
            preview: { count: 1, label: "a.nom" },
            thresholdPx: 0,
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointerup", 800, 200));
    const rejectedRes = await rejectedDropPromise;
    assert.equal(rejectedRes.accepted, false);
    assert.equal(broker.isDragging(), false, "failed commitDrop must clear activeSession");

    // Verify a subsequent drag still works (no deadlock!).
    rejectNextExternalDrop = false;
    const followUpPromise = broker.startCoreDrag(
        "win-core",
        makePointerEvent("pointerdown", 100, 100),
        {
            allowedEffects: ["move"],
            payload: { relativePath: "b.nom" },
            preview: { count: 1, label: "b.nom" },
            thresholdPx: 0,
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointerup", 800, 200));
    const followUpRes = await followUpPromise;
    assert.equal(followUpRes.accepted, true, "subsequent drag must succeed after prior commitDrop rejection");

    // 2. Core async onDragOver respects hoverProbeTimeoutMs and Core async onDrop respects dropCommitTimeoutMs.
    currentDropTarget = {
        accepts: ["stratomicon/vault-files"],
        onDragLeave: null,
        onDragOver: () => new Promise(() => {}),
        onDrop: () => ({ accepted: true, effect: "move" }),
    };
    const timedOutHoverPromise = broker.startCoreDrag(
        "win-core",
        makePointerEvent("pointerdown", 100, 100),
        {
            allowedEffects: ["move"],
            payload: { relativePath: "hang-over.nom" },
            preview: { count: 1, label: "hang-over.nom" },
            thresholdPx: 0,
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointerup", 200, 200));
    const timedOutHoverRes = await timedOutHoverPromise;
    assert.equal(timedOutHoverRes.accepted, false, "hanging Core async onDragOver must fail closed on hoverProbeTimeoutMs");

    currentDropTarget = {
        accepts: ["stratomicon/vault-files"],
        onDragLeave: null,
        onDragOver: () => ({ accepted: true, effect: "move" }),
        onDrop: () => new Promise(() => {}),
    };
    const timedOutDropPromise = broker.startCoreDrag(
        "win-core",
        makePointerEvent("pointerdown", 100, 100),
        {
            allowedEffects: ["move"],
            payload: { relativePath: "hang-drop.nom" },
            preview: { count: 1, label: "hang-drop.nom" },
            thresholdPx: 0,
            types: ["stratomicon/vault-files"],
        }
    );
    documentObject.dispatchEvent(makePointerEvent("pointerup", 200, 200));
    const timedOutDropRes = await timedOutDropPromise;
    assert.equal(timedOutDropRes.accepted, false, "hanging Core async onDrop must fail closed on dropCommitTimeoutMs");
    assert.equal(broker.isDragging(), false);

    // 3. beginExternalDrag rejects non-finite clientX/clientY and cancels active external drags on window blur.
    for (const badCoords of [
        { clientX: Number.NaN, clientY: 10 },
        { clientX: 10, clientY: Number.POSITIVE_INFINITY },
        { clientX: undefined, clientY: 10 },
        { clientX: "10", clientY: 10 },
    ]) {
        const res = broker.beginExternalDrag("win-ext", {
            ...badCoords,
            spec: {
                allowedEffects: ["move"],
                payload: { relativePath: "x.nom" },
                preview: { count: 1, label: "x.nom" },
                types: ["stratomicon/vault-files"],
            },
        });
        assert.equal(res.sessionId, null, `non-finite coords must reject beginExternalDrag: ${JSON.stringify(badCoords)}`);
    }

    const startedExt = broker.beginExternalDrag("win-ext", {
        clientX: 40,
        clientY: 40,
        spec: {
            allowedEffects: ["move"],
            payload: { relativePath: "blur.nom" },
            preview: { count: 1, label: "blur.nom" },
            types: ["stratomicon/vault-files"],
        },
    });
    assert.equal(typeof startedExt.sessionId, "number");
    assert.equal(broker.isDragging(), true);

    globalObject.dispatchEvent({ type: "blur" });
    assert.equal(broker.isDragging(), false, "window blur must cancel active external drag");
    assert.equal(extCompletions.length, 1);
    assert.equal(extCompletions[0].result.cancelled, true);
});

test("multi-selection transfer spec normalizes dataByType, infers itemCount/preview.count, and extracts bounded entries", () => {
    const dualSpec = normalizeTransferDragSpec({
        allowedEffects: ["move", "copy"],
        dataByType: JSON.parse(
            JSON.stringify({
                __proto__: { polluted: true },
                "plugin:ignored/unlisted": { bad: true },
                "stratomicon/system-fs-entries": {
                    entries: [
                        { isDir: false, name: "a.png", path: "/vault/a.png" },
                        { isDir: false, name: "b.png", path: "/vault/b.png" },
                        { isDir: true, name: "sub", path: "/vault/sub" },
                    ],
                },
                "stratomicon/vault-files": {
                    entries: [
                        { kind: "file", relativePath: "a.png" },
                        { kind: "file", relativePath: "b.png" },
                        { kind: "folder", relativePath: "sub" },
                    ],
                },
            })
        ),
        preview: { icon: "files", label: "3 items" },
        types: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
    });
    assert.equal(dualSpec.ok, true);
    assert.equal(dualSpec.value.itemCount, 3, "itemCount must be inferred from multi-entry dataByType");
    assert.equal(
        dualSpec.value.preview.count,
        3,
        "preview.count must default to inferred itemCount when > 1"
    );
    assert.equal(Object.isFrozen(dualSpec.value.dataByType), true);
    assert.equal(Object.hasOwn(dualSpec.value.dataByType, "plugin:ignored/unlisted"), false);
    assert.equal(Object.hasOwn(dualSpec.value.dataByType, "__proto__"), false);
    assert.equal(({}).polluted, undefined);
    assert.deepEqual(
        extractTransferVaultFileEntries({
            dataByType: dualSpec.value.dataByType,
            payload: dualSpec.value.payload,
            types: dualSpec.value.types,
        }).map((entry) => `${entry.kind}:${entry.relativePath}`),
        ["file:a.png", "file:b.png", "folder:sub"]
    );
    assert.deepEqual(
        extractTransferSystemFsEntries({
            dataByType: dualSpec.value.dataByType,
            payload: dualSpec.value.payload,
            types: dualSpec.value.types,
        }).map((entry) => `${entry.isDir ? "dir" : "file"}:${entry.path}`),
        ["file:/vault/a.png", "file:/vault/b.png", "dir:/vault/sub"]
    );

    // Combined payload + dataByType must share the MAX_TRANSFER_JSON_BYTES budget.
    const halfChunk = "a".repeat(Math.floor(MAX_TRANSFER_JSON_BYTES * 0.6));
    const combinedOversize = normalizeTransferDragSpec({
        dataByType: { "text/plain": halfChunk },
        payload: { text: halfChunk },
        types: ["text/plain"],
    });
    assert.equal(
        combinedOversize.ok,
        false,
        "combined payload and dataByType exceeding MAX_TRANSFER_JSON_BYTES must be rejected"
    );

    // Entry extraction caps at MAX_TRANSFER_ENTRIES and filters traversal/invalid paths.
    const hugeList = Array.from({ length: MAX_TRANSFER_ENTRIES + 25 }, (_, index) => ({
        kind: "file",
        relativePath: `dir/file-${index}.txt`,
    }));
    hugeList.unshift({ kind: "file", relativePath: "../escape.txt" });
    hugeList.unshift({ kind: "file", relativePath: "dir/file-0.txt" });
    const extracted = extractTransferVaultFileEntries({
        payload: { entries: hugeList },
        types: ["stratomicon/vault-files"],
    });
    assert.equal(extracted.length, MAX_TRANSFER_ENTRIES);
    assert.equal(extracted.some((entry) => entry.relativePath.includes("..")), false);

    // Offer summary aggregates hints, itemCount, sourceOrigin, and samePluginMeta entries.
    const summary = resolveTransferOfferSummary({
        hints: { hasFiles: true, hasFolders: true, inVault: true, itemCount: 4 },
        itemCount: 4,
        sourceOrigin: "internal",
        types: ["stratomicon/system-fs-entries"],
    });
    assert.equal(summary.hasFiles, true);
    assert.equal(summary.hasFolders, true);
    assert.equal(summary.hasSystemFsEntries, true);
    assert.equal(summary.hasVaultFiles, false);
    assert.equal(summary.inVaultHint, true);
    assert.equal(summary.itemCount, 4);
    assert.equal(summary.sourceOrigin, "internal");
});

test("OS inbound drag bridge routes multi-file hover/leave/drop through registerDropTarget with privacy and external fallback", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const stageElement = documentObject.getElementById("tile-stage");
    attachRect(stageElement, makeRect(44, 38, 1156, 762));

    /** @type {Array<Record<string, any>>} */
    const coreOffers = [];
    /** @type {Array<Record<string, any>>} */
    const coreDrops = [];
    let coreLeaves = 0;
    /** @type {Array<Record<string, any>>} */
    const fallbackDrops = [];
    /** @type {Array<Record<string, any>>} */
    const extOffers = [];
    /** @type {Array<Record<string, any>>} */
    const extDrops = [];
    let extLeaves = 0;
    let coreAcceptHover = true;
    let emitExternalDropEvent = null;

    const sandboxHarness = createSandboxTestHarness({
        baseGlobal: {
            innerHeight: 800,
            innerWidth: 1200,
        },
        modulesByPluginId: {
            "ext-files": {
                activate(context) {
                    const dispose = context.shell.mountWindowSlot(
                        "ext-files:files-pane",
                        ({ windowShell }) => {
                            const unregDrop = windowShell.registerDropTarget({
                                accepts: ["stratomicon/system-fs-entries"],
                                onDragLeave() {
                                    extLeaves += 1;
                                },
                                onDragOver(offer) {
                                    extOffers.push({
                                        hasDataByType: "dataByType" in offer,
                                        hasPayload: "payload" in offer,
                                        itemCount: offer.itemCount,
                                        localX: offer.localX,
                                        localY: offer.localY,
                                        sourceOrigin: offer.sourceOrigin,
                                        types: [...offer.types],
                                    });
                                    return {
                                        accepted: true,
                                        effect: "copy",
                                        label: "Drop into Files",
                                    };
                                },
                                onDrop(transfer) {
                                    extDrops.push({
                                        effect: transfer.effect,
                                        entryPaths: (
                                            transfer.dataByType?.["stratomicon/system-fs-entries"]
                                                ?.entries ?? []
                                        ).map((entry) => entry.path),
                                        sourceOrigin: transfer.sourceOrigin,
                                    });
                                    return { accepted: true, effect: "copy" };
                                },
                            });
                            return () => unregDrop();
                        }
                    );
                    return { dispose };
                },
            },
        },
        testContext: t,
    });

    const coreModule = {
        activate(context) {
            const disposeSlot = context.shell.mountWindowSlot("docs-pane", ({ windowShell }) => {
                const unregDrop = windowShell.registerDropTarget({
                    accepts: ["stratomicon/system-fs-entries"],
                    onDragLeave() {
                        coreLeaves += 1;
                    },
                    onDragOver(offer) {
                        coreOffers.push({
                            hasDataByType: "dataByType" in offer,
                            hasPayload: "payload" in offer,
                            itemCount: offer.itemCount,
                            sourceOrigin: offer.sourceOrigin,
                            types: [...offer.types],
                        });
                        return coreAcceptHover
                            ? { accepted: true, effect: "copy", label: "Import to folder" }
                            : { accepted: false };
                    },
                    onDrop(transfer) {
                        coreDrops.push({
                            effect: transfer.effect,
                            paths: (transfer.payload?.entries ?? []).map((entry) => entry.path),
                            sourceOrigin: transfer.sourceOrigin,
                        });
                        return { accepted: true, effect: "copy" };
                    },
                });
                const unregFallback = windowShell.onExternalFileDrop((dropEvent) => {
                    fallbackDrops.push({
                        clientX: dropEvent.clientX,
                        clientY: dropEvent.clientY,
                        paths: [...dropEvent.paths],
                        windowId: dropEvent.windowId,
                    });
                });
                return () => {
                    unregDrop();
                    unregFallback();
                };
            });
            return { dispose: disposeSlot };
        },
    };

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                createCoreTestPluginDescriptor("core-docs", "docs-pane", "Docs", true),
                createExternalTestPluginDescriptor("ext-files", "files-pane", "Files"),
            ];
        },
        subscribeExternalFileDrop(handler) {
            emitExternalDropEvent = handler;
            return () => {
                emitExternalDropEvent = null;
            };
        },
    });

    const host = createShellHost({
        documentObject,
        fetchPluginAssetText: sandboxHarness.fetchPluginAssetText,
        globalObject: sandboxHarness.globalObject,
        importPluginModule: async () => coreModule,
        onSandboxIframeMounted: sandboxHarness.onSandboxIframeMounted,
    });
    t.after(() => host.dispose());
    await host.bootstrap(transport);
    await settleSandboxMessages(20);

    const coreWinId = host.workspaceStore
        .getAllWindows()
        .find((win) => win.pluginId === "core-docs")?.windowId;
    assert.ok(coreWinId);
    const extWinId = host.workspaceStore.spawnWindow("ext-files:files-pane", {
        axis: "row",
        targetWindowId: coreWinId,
        workspaceId: 1,
    })?.windowId;
    assert.ok(extWinId);
    await waitForSandboxCondition(
        () => sandboxHarness.frames.some((frame) => frame.initPayload.windowId === extWinId),
        "external files iframe mount"
    );
    await settleSandboxMessages(20);

    const coreTile = documentObject.querySelector(`.tile-window[data-window-id="${coreWinId}"]`);
    const extTile = documentObject.querySelector(`.tile-window[data-window-id="${extWinId}"]`);
    const extFrame = sandboxHarness.frames.find((frame) => frame.initPayload.windowId === extWinId);
    assert.ok(extFrame);
    const extIframe = extFrame.iframe;
    attachRect(extIframe, makeRect(622, 74, 578, 726));

    // 1. OS drag enter + path-less over onto Core target preserves itemCount and hides raw paths during hover.
    emitExternalDropEvent({
        clientX: 200,
        clientY: 200,
        paths: ["/tmp/one.png", "/tmp/two.png", "/tmp/three.png"],
        type: "enter",
    });
    emitExternalDropEvent({
        clientX: 210,
        clientY: 210,
        paths: [],
        type: "over",
    });
    assert.equal(coreOffers.length >= 2, true);
    assert.equal(coreOffers[0].sourceOrigin, "os");
    assert.equal(coreOffers[0].hasPayload, false, "OS hover must not expose raw paths");
    assert.equal(coreOffers[0].hasDataByType, false);
    assert.equal(coreOffers[1].itemCount, 3, "path-less drag-over must preserve enter itemCount");
    assert.equal(coreTile.classList.contains("is-transfer-drop-valid"), true);

    // 2. OS drop accepted by registerDropTarget commits via onDrop and does NOT double-fire onExternalFileDrop.
    emitExternalDropEvent({
        clientX: 210,
        clientY: 210,
        paths: ["/tmp/one.png", "/tmp/two.png", "/tmp/three.png"],
        type: "drop",
    });
    await flushMicrotasks(8);
    assert.equal(coreDrops.length, 1);
    assert.deepEqual(coreDrops[0].paths, ["/tmp/one.png", "/tmp/two.png", "/tmp/three.png"]);
    assert.equal(coreDrops[0].sourceOrigin, "os");
    assert.equal(
        fallbackDrops.length,
        0,
        "accepted registerDropTarget must not double-trigger onExternalFileDrop"
    );
    assert.equal(coreTile.classList.contains("is-transfer-drop-valid"), false);

    // 3. Rejected registerDropTarget hover/drop falls back cleanly to onExternalFileDrop.
    coreAcceptHover = false;
    emitExternalDropEvent({
        clientX: 210,
        clientY: 210,
        paths: ["/tmp/fallback.nom"],
        type: "enter",
    });
    assert.equal(coreTile.classList.contains("is-external-drag-over"), true);
    emitExternalDropEvent({
        clientX: 210,
        clientY: 210,
        paths: ["/tmp/fallback.nom"],
        type: "drop",
    });
    await flushMicrotasks(8);
    assert.equal(fallbackDrops.length, 1);
    assert.deepEqual(fallbackDrops[0].paths, ["/tmp/fallback.nom"]);

    // 4. OS drag over and drop onto External sandboxed Files iframe delivers iframe-local coords and all paths.
    emitExternalDropEvent({
        clientX: 722,
        clientY: 174,
        paths: ["/tmp/ext-1.txt", "/tmp/ext-2.txt"],
        type: "enter",
    });
    await settleSandboxMessages(20);
    assert.equal(extOffers.length >= 1, true, "external iframe drop target must receive OS onDragOver");
    assert.equal(extOffers[0].hasPayload, false);
    assert.equal(extOffers[0].itemCount, 2);
    assert.equal(extOffers[0].localX, 100, "external OS hover must translate localX relative to iframe");
    assert.equal(extOffers[0].localY, 100, "external OS hover must translate localY relative to iframe");
    assert.equal(extOffers[0].sourceOrigin, "os");
    assert.equal(extTile.classList.contains("is-transfer-drop-valid"), true);

    emitExternalDropEvent({
        clientX: 722,
        clientY: 174,
        paths: ["/tmp/ext-1.txt", "/tmp/ext-2.txt"],
        type: "drop",
    });
    await settleSandboxMessages(20);
    assert.equal(extDrops.length, 1);
    assert.deepEqual(extDrops[0].entryPaths, ["/tmp/ext-1.txt", "/tmp/ext-2.txt"]);
    assert.equal(extDrops[0].sourceOrigin, "os");
    assert.equal(extTile.classList.contains("is-transfer-drop-valid"), false);

    // 5. OS drag leave clears hover highlight and triggers onDragLeave.
    coreAcceptHover = true;
    emitExternalDropEvent({
        clientX: 200,
        clientY: 200,
        paths: ["/tmp/leave.txt"],
        type: "enter",
    });
    const leavesBefore = coreLeaves;
    emitExternalDropEvent({ clientX: 0, clientY: 0, paths: [], type: "leave" });
    assert.equal(coreLeaves > leavesBefore, true);
    assert.equal(coreTile.classList.contains("is-transfer-drop-valid"), false);
    assert.equal(extLeaves >= 1, true);
});

test("regression: OS drop ignores trailing over/leave while committing and blocks fallback on stale vault epoch", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject({ innerHeight: 800, innerWidth: 1200 });
    const stageElement = documentObject.getElementById("tile-stage");
    attachRect(stageElement, makeRect(0, 0, 1200, 800));

    let vaultEpoch = 1;
    let resolveAsyncDrop = null;
    const mockShell = {
        getAcceptedDropTypes: () => ["stratomicon/system-fs-entries"],
        getBodyClientRect: () => makeRect(0, 0, 1200, 800),
        getDropTargets: () => [
            {
                accepts: ["stratomicon/system-fs-entries"],
                onDragLeave: null,
                onDragOver: () => ({ accepted: true, effect: "copy" }),
                onDrop: () =>
                    new Promise((resolve) => {
                        resolveAsyncDrop = resolve;
                    }),
            },
        ],
        hasExternalFileDropHandlers: () => true,
        root: documentObject.createElement("div"),
        setDragSourceKeepAlive() {},
        setTransferDropState() {},
    };

    const broker = createShellDataTransferController({
        documentObject,
        dropCommitTimeoutMs: 2_000,
        getStageElement: () => stageElement,
        getTilingStage: () => ({
            getWindowShell: () => mockShell,
            resolveWindowAtPoint: () => "win-1",
        }),
        getVaultEpoch: () => vaultEpoch,
        globalObject,
        isModalOpen: () => false,
        workspaceStore: /** @type {any} */ ({
            getActiveWorkspaceId: () => 1,
            getWindow: () => ({ pluginId: "app-docs", windowId: "win-1" }),
            switchWorkspace() {},
        }),
    });
    t.after(() => broker.dispose());

    // 1. Trailing over/leave during in-flight async OS drop must not cancel commit or trigger fallback.
    let handledCount = 0;
    let fallbackCount = 0;
    broker.handleExternalOsDragEvent(
        { clientX: 100, clientY: 100, paths: ["/tmp/a.png"], type: "drop" },
        {
            onFallback: () => {
                fallbackCount += 1;
            },
            onHandled: () => {
                handledCount += 1;
            },
        }
    );
    broker.handleExternalOsDragEvent({ clientX: 110, clientY: 110, paths: [], type: "over" });
    broker.handleExternalOsDragEvent({ clientX: 0, clientY: 0, paths: [], type: "leave" });
    resolveAsyncDrop?.({ accepted: true, effect: "copy" });
    await flushMicrotasks(8);
    assert.equal(handledCount, 1);
    assert.equal(fallbackCount, 0);

    // 2. Vault epoch change during in-flight OS drop must suppress fallback onto the new vault.
    resolveAsyncDrop = null;
    broker.handleExternalOsDragEvent(
        { clientX: 100, clientY: 100, paths: ["/tmp/stale.png"], type: "drop" },
        {
            onFallback: () => {
                fallbackCount += 1;
            },
            onHandled: () => {
                handledCount += 1;
            },
        }
    );
    vaultEpoch = 2;
    resolveAsyncDrop?.({ accepted: false, effect: "none" });
    await flushMicrotasks(8);
    assert.equal(handledCount, 1);
    assert.equal(fallbackCount, 0, "stale vault epoch must block fallback delivery onto new vault");
});
