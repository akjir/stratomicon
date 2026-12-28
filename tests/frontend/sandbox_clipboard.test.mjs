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
import { createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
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
                    context.shell.registerWindowType({
                        id: "ext-files:browser",
                        mount(windowContext) {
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
                        },
                        title: "External Files",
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
                    permissions: ["clipboard:read", "clipboard:write", "config:read", "file:read"],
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
                        context.shell.registerWindowType({
                            default: true,
                            id: "app-docs:main",
                            mount() {},
                            order: 10,
                            title: "Documents",
                            windowMode: "multi",
                        });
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
