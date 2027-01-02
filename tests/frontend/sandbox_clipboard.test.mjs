// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end sandboxed iframe clipboard parity tests (`STRAT-PLUGIN-025`):
 * - Two isolated external plugin windows copy/cut/paste typed files across iframe realms.
 * - Unapproved external plugins are denied `clipboard:read` / `clipboard:write` fail-closed.
 * - `clipboard:consumed` is isolated strictly to the originating source plugin.
 * - External contextual paste actions execute cleanly when invoked from Core editors.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { activateSandboxedExternalPlugin } from "../../frontend/plugin-host/iframe_host.js";
import { createMockDocument, createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("sandboxed external plugin windows share unified clipboard across realms while enforcing permissions and isolation", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const nativeWrites = [];
    const extWindows = new Map();
    const extClipboardChanged = [];
    const extClipboardConsumed = [];
    const extActionInvocations = [];
    const unapprovedClipboardChanged = [];
    const unapprovedClipboardConsumed = [];
    let unapprovedShell = null;
    let coreShell = null;

    const harness = createSandboxTestHarness({
        baseGlobal: { navigator: {} },
        modulesByPluginId: {
            "ext-files": {
                activate(context) {
                    context.shell.on("clipboard:changed", (info) => extClipboardChanged.push(info));
                    context.shell.on("clipboard:consumed", (ev) => extClipboardConsumed.push(ev));
                    context.shell.clipboard.registerAction({
                        accepts: ["stratomicon/vault-files"],
                        id: "insert-summary",
                        label: "Insert file summary",
                        priority: 150,
                        run: (payload, surfaceContext) => {
                            const entries =
                                payload.dataByType["stratomicon/vault-files"]?.entries ?? [];
                            extActionInvocations.push({
                                count: entries.length,
                                first: entries[0]?.relativePath ?? null,
                                surface: surfaceContext?.surface ?? null,
                            });
                            return { accepted: true, consumeCut: true };
                        },
                        surfaces: ["nom-editor"],
                    });
                    context.shell.mountWindowSlot("ext-files:browser", (windowContext) => {
                        const pasted = [];
                        windowContext.windowShell.registerClipboardTarget({
                            accepts: ["stratomicon/vault-files"],
                            onCopy: () => ({
                                payload: {
                                    entries: [
                                        {
                                            isFolder: false,
                                            relativePath: `from-${windowContext.windowId}.nom`,
                                        },
                                    ],
                                },
                                types: ["stratomicon/vault-files"],
                            }),
                            onPaste: (payload) => {
                                pasted.push(payload);
                                return { accepted: true, consumeCut: payload.effect === "cut" };
                            },
                        });
                        extWindows.set(windowContext.windowId, {
                            pasted,
                            shell: context.shell,
                            windowShell: windowContext.windowShell,
                        });
                        return () => {
                            extWindows.delete(windowContext.windowId);
                        };
                    });
                    return { dispose() {} };
                },
            },
            "ext-unapproved": {
                activate(context) {
                    unapprovedShell = context.shell;
                    context.shell.on("clipboard:changed", (info) =>
                        unapprovedClipboardChanged.push(info)
                    );
                    context.shell.on("clipboard:consumed", (ev) =>
                        unapprovedClipboardConsumed.push(ev)
                    );
                    return { dispose() {} };
                },
            },
        },
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "app-docs",
                    name: "Documents",
                    origin: "core",
                    permissions: ["clipboard:read", "clipboard:write", "settings:read", "file:read"],
                    required: true,
                    riskLevel: "high",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "main",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Documents",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
                {
                    active: true,
                    approvedHostPermissions: ["clipboard:read", "clipboard:write"],
                    enabled: true,
                    id: "ext-files",
                    name: "External Files",
                    origin: "external",
                    permissions: ["clipboard:read", "clipboard:write", "file:read"],
                    required: false,
                    riskLevel: "high",
                    status: "active",
                    ui: { entry: "ui/ext-files.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            id: "browser",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "External Files",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
                {
                    active: true,
                    approvedHostPermissions: [],
                    enabled: true,
                    id: "ext-unapproved",
                    name: "Unapproved Plugin",
                    origin: "external",
                    permissions: ["clipboard:read", "clipboard:write"],
                    required: false,
                    riskLevel: "high",
                    status: "active",
                    ui: { entry: "ui/ext-unapproved.js", styles: null, tagName: null },
                    uiSlots: [
                        { id: "status", order: 30, region: "top_bar", title: "Unapproved" },
                    ],
                    wasmMode: "none",
                },
            ];
        },
        async readClipboardFingerprint() {
            return { fingerprint: "empty", itemCount: 0, kind: "empty" };
        },
        async readClipboardSnapshot() {
            return { fingerprint: "empty", kind: "empty", paths: [], text: null };
        },
        async writeClipboardText(text) {
            nativeWrites.push(text);
            return true;
        },
    });

    const app = mountApp({
        documentObject,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => {
            if (url.includes("app-docs")) {
                return {
                    activate(context) {
                        coreShell = context.shell;
                        context.shell.mountWindowSlot("main", () => {});
                    },
                };
            }
            throw new Error(`Unexpected import: ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });

    try {
        await app.ready;
        await settleSandboxMessages(30);

        // Open TWO isolated external iframe windows of ext-files.
        const winAId = coreShell.spawnWindow("ext-files:browser");
        await settleSandboxMessages(30);
        const winBId = coreShell.spawnWindow("ext-files:browser");
        await settleSandboxMessages(30);
        assert.ok(winAId && winBId && winAId !== winBId);

        const winA = extWindows.get(winAId);
        const winB = extWindows.get(winBId);
        assert.ok(winA && winB, "Both external windows must mount inside separate iframes");

        // 1. Focus Window A, cut a file via shell.clipboard.write, then paste in Window B!
        await new Promise((resolve) => setTimeout(resolve, 110));
        assert.equal(coreShell.focusWindow(winAId), true);
        await settleSandboxMessages(10);
        const cutInfo = await winA.shell.clipboard.write({
            effect: "cut",
            payload: { entries: [{ isFolder: false, relativePath: "docs/shared.nom" }] },
            samePluginMeta: { originPane: "pane-a" },
            types: ["stratomicon/vault-files"],
        });
        await settleSandboxMessages(15);
        assert.ok(cutInfo);
        assert.equal(cutInfo.effect, "cut");
        assert.equal(winB.shell.clipboard.getInfo().hasContent, true);
        assert.deepEqual(winB.shell.clipboard.getInfo().types, ["stratomicon/vault-files"]);

        // Unapproved external plugin must NEVER receive clipboard:changed and must fail closed on RPC.
        assert.equal(unapprovedClipboardChanged.length, 0);
        await assert.rejects(
            () => unapprovedShell.clipboard.read(),
            (err) => err?.code === "permission_denied"
        );
        await assert.rejects(
            () =>
                unapprovedShell.clipboard.write({
                    effect: "copy",
                    payload: "blocked",
                    types: ["text/plain"],
                }),
            (err) => err?.code === "permission_denied"
        );
        await assert.rejects(
            () => unapprovedShell.copyText("blocked"),
            (err) => err?.code === "permission_denied"
        );

        // 2. Focus Window B and paste across realms via shell.clipboard.paste!
        await new Promise((resolve) => setTimeout(resolve, 110));
        assert.equal(coreShell.focusWindow(winBId), true);
        await settleSandboxMessages(10);
        const pasteResult = await winB.shell.clipboard.paste({ surface: "file-tree" });
        await settleSandboxMessages(15);
        assert.equal(pasteResult.accepted, true);
        assert.equal(winB.pasted.length, 1);
        assert.equal(
            winB.pasted[0].dataByType["stratomicon/vault-files"].entries[0].relativePath,
            "docs/shared.nom"
        );
        assert.deepEqual(winB.pasted[0].samePluginMeta, { originPane: "pane-a" });
        assert.ok(extClipboardConsumed.length >= 1, "Source plugin must receive clipboard:consumed");
        assert.equal(
            unapprovedClipboardConsumed.length,
            0,
            "Unrelated/unapproved plugins must never receive clipboard:consumed"
        );

        // 3. Core editor writes a file and invokes the external plugin's registered paste action!
        const coreWrite = await coreShell.clipboard.write({
            effect: "cut",
            payload: { entries: [{ isFolder: false, relativePath: "notes/from-core.nom" }] },
            types: ["stratomicon/vault-files"],
        });
        assert.ok(coreWrite);
        const menu = await coreShell.clipboard.resolvePasteMenu({ surface: "nom-editor" });
        const extMenuItem = menu.find((item) => item.actionId === "ext-files:insert-summary");
        assert.ok(extMenuItem, "External registered clipboard action must appear in Core paste menu");
        const execResult = await extMenuItem.run();
        assert.equal(execResult.accepted, true);
        assert.deepEqual(extActionInvocations, [
            { count: 1, first: "notes/from-core.nom", surface: "nom-editor" },
        ]);
        assert.equal(coreShell.clipboard.getInfo().hasContent, false, "Cut item consumed by action");
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("setClipboardTargetConfig re-checks live clipboard permissions on every onCopy/onCut/onPaste/onProbe invocation", async (t) => {
    const doc = createMockDocument();
    let livePlugin = {
        active: true,
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        enabled: true,
        id: "ext-live-clip",
        name: "Live Clip",
        origin: "external",
        permissions: ["clipboard:read", "clipboard:write"],
        status: "active",
        ui: { entry: "ui/main.js", styles: null, tagName: null },
        uiSlots: [{ id: "main", region: "window", title: "Live Clip", windowMode: "multi" }],
    };
    const pluginDescriptors = new Map([[livePlugin.id, livePlugin]]);
    let registeredWindowMount = null;
    let registeredTarget = null;
    let targetCopyCalls = 0;
    let targetCutCalls = 0;
    let targetPasteCalls = 0;
    let targetProbeCalls = 0;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-live-clip": {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("main", ({ windowShell }) => {
                        windowShell.registerClipboardTarget({
                            accepts: ["text/plain"],
                            onCopy: () => {
                                targetCopyCalls += 1;
                                return { effect: "copy", payload: "copied", types: ["text/plain"] };
                            },
                            onCut: () => {
                                targetCutCalls += 1;
                                return { effect: "cut", payload: "cut", types: ["text/plain"] };
                            },
                            onPaste: () => {
                                targetPasteCalls += 1;
                                return { accepted: true, consumeCut: false, effect: "copy", message: null };
                            },
                            onProbe: () => {
                                targetProbeCalls += 1;
                                return true;
                            },
                            priority: 100,
                        });
                    });
                },
            },
        },
        testContext: t,
    });

    const disposers = new Set();
    const abortController = new AbortController();
    const activation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "mock-live-clip",
            getFocusedPluginId: () => livePlugin.id,
            getWindowShell: () => ({ setExternalDrawerMirror() {} }),
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors,
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, p) => `mock-plugin://${id}/${p}`,
                },
                vaultSnapshot: { vaultPath: "/vault" },
            },
            workspaceStore: {
                getWindow: () => null,
                updateWindowDrawerState: () => {},
            },
        },
        livePlugin,
        () => ({
            isModalOpen: () => false,
            mountWindowSlot(_slotId, mountOrOptions) {
                registeredWindowMount =
                    typeof mountOrOptions === "function" ? mountOrOptions : mountOrOptions.mount;
                return () => {};
            },
        }),
        disposers,
        abortController,
        () => true
    );
    const mountContainer = doc.createElement("div");
    doc.body.appendChild(mountContainer);
    const unmountWindow = registeredWindowMount({
        container: mountContainer,
        windowId: "w-live-clip",
        windowShell: {
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 800 }),
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            registerClipboardTarget(spec) {
                registeredTarget = spec;
                return () => {
                    registeredTarget = null;
                };
            },
            setDirty() {},
            setHeaderActions() {},
            setHeaderBadge() {},
            setIcon() {},
            setSubtitle() {},
            setTitle() {},
        },
        workspaceId: 1,
    });
    try {
        await waitForSandboxCondition(() => registeredTarget !== null);
        assert.equal(registeredTarget !== null, true, "clipboard target must register while approved");

        // While approved, callbacks forward into the sandbox.
        assert.equal(await registeredTarget.onProbe({ types: ["text/plain"] }, {}), true);
        assert.equal((await registeredTarget.onCopy())?.payload, "copied");
        assert.equal(targetProbeCalls, 1);
        assert.equal(targetCopyCalls, 1);

        // Revoke clipboard:write live -> onCopy and onCut fail closed while onProbe/onPaste still work.
        pluginDescriptors.set("ext-live-clip", {
            ...livePlugin,
            approvedHostPermissions: ["clipboard:read"],
        });
        assert.equal(await registeredTarget.onCopy(), null);
        assert.equal(await registeredTarget.onCut(), null);
        assert.equal(targetCopyCalls, 1);
        assert.equal(targetCutCalls, 0);
        assert.equal((await registeredTarget.onPaste({ types: ["text/plain"] }, {}))?.accepted, true);
        assert.equal(targetPasteCalls, 1);

        // Remove plugin descriptor completely -> onPaste and onProbe fail closed immediately.
        pluginDescriptors.delete("ext-live-clip");
        assert.equal(await registeredTarget.onProbe({ types: ["text/plain"] }, {}), false);
        assert.equal((await registeredTarget.onPaste({ types: ["text/plain"] }, {}))?.accepted, false);
        assert.equal(targetProbeCalls, 1);
        assert.equal(targetPasteCalls, 1);
    } finally {
        await unmountWindow();
        activation.dispose();
    }
});

test("registered external clipboard actions and clipboard RPC fail closed when clipboard:read is revoked or plugin becomes inactive", async (t) => {
    const doc = createMockDocument();
    let livePlugin = {
        active: true,
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        enabled: true,
        id: "ext-live-action",
        name: "Live Action",
        origin: "external",
        permissions: ["clipboard:read", "clipboard:write"],
        status: "active",
        ui: { entry: "ui/main.js", styles: null, tagName: null },
        uiSlots: [{ id: "main", region: "window", title: "Live Action", windowMode: "multi" }],
    };
    const pluginDescriptors = new Map([[livePlugin.id, livePlugin]]);
    let registeredWindowMount = null;
    let registeredAction = null;
    let actionRunCalls = 0;
    let capturedContext = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-live-action": {
                activate(ctx) {
                    capturedContext = ctx;
                    ctx.shell.clipboard.registerAction({
                        accepts: ["text/plain"],
                        id: "insert-revokable",
                        label: "Insert revokable",
                        priority: 120,
                        run: () => {
                            actionRunCalls += 1;
                            return { accepted: true, consumeCut: false, effect: "copy", message: "ok" };
                        },
                        surfaces: ["nom-editor"],
                    });
                    ctx.shell.mountWindowSlot("main", () => {});
                },
            },
        },
        testContext: t,
    });

    const disposers = new Set();
    const abortController = new AbortController();
    const activation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "mock-live-action",
            getFocusedPluginId: () => livePlugin.id,
            getWindowShell: () => ({ setExternalDrawerMirror() {} }),
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors,
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, assetPath) => `mock-plugin://${id}/${assetPath}`,
                },
                vaultSnapshot: { vaultPath: "/vault" },
            },
            workspaceStore: {
                getWindow: () => null,
                updateWindowDrawerState: () => {},
            },
        },
        livePlugin,
        () => ({
            clipboard: {
                getCutState: () => ({ active: false, itemId: null, keys: [], revision: 1, sourceWindowId: null }),
                getInfo: () => ({ hasContent: true, types: ["text/plain"] }),
                registerAction(spec) {
                    registeredAction = spec;
                    return () => {
                        if (registeredAction === spec) {
                            registeredAction = null;
                        }
                    };
                },
            },
            isModalOpen: () => false,
            mountWindowSlot(_slotId, mountOrOptions) {
                registeredWindowMount =
                    typeof mountOrOptions === "function" ? mountOrOptions : mountOrOptions.mount;
                return () => {};
            },
        }),
        disposers,
        abortController,
        () => true
    );
    const mountContainer = doc.createElement("div");
    doc.body.appendChild(mountContainer);
    const unmountWindow = registeredWindowMount({
        container: mountContainer,
        windowId: "w-live-action",
        windowShell: {
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 800 }),
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            setDirty() {},
            setHeaderActions() {},
            setHeaderBadge() {},
            setIcon() {},
            setSubtitle() {},
            setTitle() {},
        },
        workspaceId: 1,
    });
    try {
        await waitForSandboxCondition(() => registeredAction !== null && capturedContext !== null);
        assert.equal(registeredAction !== null, true, "clipboard action must register while approved");

        // 1. Active + approved executes normally.
        const allowedResult = await registeredAction.run(
            { dataByType: { "text/plain": "hello" }, effect: "copy", types: ["text/plain"] },
            { surface: "nom-editor" }
        );
        assert.equal(allowedResult.accepted, true);
        assert.equal(actionRunCalls, 1);

        // 2. Revoking clipboard:read live fails closed without invoking sandbox action handler.
        pluginDescriptors.set("ext-live-action", {
            ...livePlugin,
            approvedHostPermissions: ["clipboard:write"],
        });
        const revokedResult = await registeredAction.run(
            { dataByType: { "text/plain": "secret" }, effect: "copy", types: ["text/plain"] },
            { surface: "nom-editor" }
        );
        assert.deepEqual(revokedResult, {
            accepted: false,
            consumeCut: false,
            effect: "none",
            message: null,
        });
        assert.equal(actionRunCalls, 1, "revoked clipboard:read must never invoke external action handler");

        // 2b. Revoking both clipboard permissions while active denies shell.clipboard.getCutState.
        pluginDescriptors.set("ext-live-action", {
            ...livePlugin,
            approvedHostPermissions: [],
        });
        await assert.rejects(
            () => capturedContext.bridge.request("shell.clipboard.getCutState", {}),
            (error) => error?.code === "permission_denied",
            "revoking clipboard permissions must deny shell.clipboard.getCutState"
        );

        // 3. Re-approving clipboard:read while deactivating plugin still fails closed across action and RPC.
        pluginDescriptors.set("ext-live-action", {
            ...livePlugin,
            active: false,
            approvedHostPermissions: ["clipboard:read", "clipboard:write"],
            enabled: false,
            status: "disabled",
        });
        const inactiveResult = await registeredAction.run(
            { dataByType: { "text/plain": "inactive" }, effect: "copy", types: ["text/plain"] },
            { surface: "nom-editor" }
        );
        assert.deepEqual(inactiveResult, {
            accepted: false,
            consumeCut: false,
            effect: "none",
            message: null,
        });
        assert.equal(actionRunCalls, 1, "inactive plugin must never execute registered clipboard action");
        await assert.rejects(
            () => capturedContext.bridge.request("shell.clipboard.getCutState", {}),
            (error) => error?.code === "plugin_disabled" || error?.code === "permission_denied",
            "inactive plugin must be denied clipboard RPC"
        );
    } finally {
        await unmountWindow();
        activation.dispose();
    }
});
