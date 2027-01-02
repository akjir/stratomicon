// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for `frontend/shared/clipboard.js`, `frontend/transport/clipboard.js`,
 * and App Shell `shell.copyText`
 * (Tauri native IPC -> navigator.clipboard -> execCommand fallback chain and plugin owner guards).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import {
    MAX_CLIPBOARD_PATHS,
    MAX_CLIPBOARD_TEXT_BYTES,
    validateClipboardFilePaths,
    validateClipboardText,
    writeClipboardFilesWithFallback,
    writeClipboardTextWithFallback,
} from "../../frontend/shared/clipboard.js";
import { createShellClipboardController } from "../../frontend/shell/clipboard.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
    MockElement,
} from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("writeClipboardTextWithFallback follows native transport -> navigator.clipboard -> execCommand fallback chain", async () => {
    const nativeWrites = [];
    const webWrites = [];
    const documentObject = createMockDocument();
    const globalObject = {
        navigator: {
            clipboard: {
                async writeText(text) {
                    webWrites.push(text);
                },
            },
        },
    };

    // 1. Native transport writeClipboardText takes precedence when returning true.
    const nativeSuccess = await writeClipboardTextWithFallback("let x = 1;", {
        documentObject,
        globalObject,
        transport: {
            async writeClipboardText(text) {
                nativeWrites.push(text);
                return true;
            },
        },
    });
    assert.equal(nativeSuccess, true);
    assert.deepEqual(nativeWrites, ["let x = 1;"]);
    assert.deepEqual(webWrites, []);

    // 2. HTTP transport (returns false) falls back cleanly to navigator.clipboard.writeText.
    const webSuccess = await writeClipboardTextWithFallback("let y = 2;", {
        documentObject,
        globalObject,
        transport: {
            async writeClipboardText() {
                return false;
            },
        },
    });
    assert.equal(webSuccess, true);
    assert.deepEqual(webWrites, ["let y = 2;"]);

    // 3. Throwing native transport and failing navigator.clipboard fall back to execCommand("copy").
    const focusedTarget = documentObject.createElement("button");
    documentObject.body.appendChild(focusedTarget);
    focusedTarget.focus();
    const execCopied = [];
    documentObject.execCommand = (command) => {
        if (command !== "copy") {
            return false;
        }
        const active = documentObject.activeElement;
        execCopied.push({
            readOnly: active?.readOnly,
            tagName: active?.tagName,
            value: active?.value,
        });
        return true;
    };
    const legacySuccess = await writeClipboardTextWithFallback("echo hello\n", {
        documentObject,
        globalObject: {
            navigator: {
                clipboard: {
                    async writeText() {
                        throw new Error("Permission denied");
                    },
                },
            },
        },
        transport: {
            async writeClipboardText() {
                throw new Error("Native clipboard failed");
            },
        },
    });
    assert.equal(legacySuccess, true);
    assert.deepEqual(execCopied, [{ readOnly: true, tagName: "TEXTAREA", value: "echo hello\n" }]);
    assert.equal(
        documentObject.body.querySelectorAll("textarea").length,
        0,
        "Temporary fallback textarea must be removed after copy"
    );
    assert.equal(
        documentObject.activeElement,
        focusedTarget,
        "Previous active focus must be restored after legacy copy"
    );

    // 4. Returns false cleanly when all clipboard backends fail or input is non-string.
    documentObject.execCommand = () => false;
    assert.equal(
        await writeClipboardTextWithFallback("unavailable", {
            documentObject,
            globalObject: {},
            transport: null,
        }),
        false
    );
    assert.equal(
        await writeClipboardTextWithFallback(/** @type {any} */ (null), {
            documentObject,
            globalObject,
            transport: null,
        }),
        false
    );
});

test("App Shell shell.copyText routes through transport.writeClipboardText and enforces active-owner guards", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const nativeWrites = [];
    let coreShell = null;
    let externalShell = null;

    const harness = createSandboxTestHarness({
        baseGlobal: { navigator: {} },
        modulesByPluginId: {
            "acme-ext": {
                activate(context) {
                    if (externalShell === null) {
                        externalShell = context.shell;
                    }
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
                    id: "app-base",
                    name: "Workspace",
                    origin: "core",
                    permissions: ["clipboard:write", "settings:read", "file:read"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "main-vp",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Workspace",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
                {
                    active: true,
                    enabled: true,
                    approvedHostPermissions: ["clipboard:write"],
                    id: "acme-ext",
                    name: "Acme",
                    origin: "external",
                    permissions: ["clipboard:write"],
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/acme.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            id: "acme-vp",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "Acme",
                            windowMode: "multi",
                        },
                        { id: "acme-status", order: 20, region: "top_bar", title: "Acme" },
                    ],
                    wasmMode: "none",
                },
            ];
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
                        context.shell.mountWindowSlot("main-vp", () => {});
                    },
                };
            }
            throw new Error(`External plugin must not load via main-realm import(): ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    try {
        await app.ready;
        await settleSandboxMessages(25);

        assert.equal(await coreShell.copyText("from-core"), true);
        assert.deepEqual(nativeWrites, ["from-core"]);

        // Background external plugin cannot write clipboard while core viewport is active.
        assert.equal(await externalShell.copyText("from-bg-ext"), false);
        assert.deepEqual(nativeWrites, ["from-core"]);

        // Unfocused background external plugin cannot self-elevate focus via spawnWindow.
        assert.equal(await externalShell.spawnWindow("acme-ext:acme-vp"), null);

        // Once the user/host opens & focuses the external plugin's window, shell.copyText succeeds over plugin-bridge/1.
        const extWindowId = coreShell.spawnWindow("acme-ext:acme-vp");
        await settleSandboxMessages(25);
        assert.ok(extWindowId);
        assert.equal(await externalShell.copyText("from-active-ext"), true);
        assert.deepEqual(nativeWrites, ["from-core", "from-active-ext"]);
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }

    // After shell disposal, retained shell handles must not write to the clipboard.
    assert.equal(await coreShell.copyText("after-dispose"), false);
    await assert.rejects(() => externalShell.copyText("after-dispose"), (err) => err?.code === "plugin_unloaded");
    assert.deepEqual(nativeWrites, ["from-core", "from-active-ext"]);
});

test("writeClipboardTextWithFallback enforces 1 MiB and NUL limits without DOM fallback and preserves selection", async () => {
    const documentObject = createMockDocument();
    const webWrites = [];
    const nativeWrites = [];
    let execCalled = false;
    documentObject.execCommand = () => {
        execCalled = true;
        return true;
    };
    const globalObject = {
        navigator: {
            clipboard: {
                async writeText(text) {
                    webWrites.push(text);
                },
            },
        },
    };
    const transport = {
        kind: "tauri",
        async writeClipboardText(text) {
            nativeWrites.push(text);
            return true;
        },
    };

    // Embedded NUL, unpaired UTF-16 surrogates, and > 1 MiB payloads reject upfront with zero fallback.
    assert.equal(validateClipboardText("a\0b").code, "invalid_clipboard_text");
    assert.equal(validateClipboardText("lone-high-\uD800").code, "invalid_clipboard_text");
    assert.equal(validateClipboardText("lone-low-\uDC00").code, "invalid_clipboard_text");
    assert.equal(validateClipboardText("\uD83D\uDE00").ok, true, "Valid surrogate pair must pass");
    assert.equal(
        validateClipboardText("\uD83D\uDE00".repeat(MAX_CLIPBOARD_TEXT_BYTES / 4)).ok,
        true,
        "Exact 1 MiB of 4-byte UTF-8 surrogate pairs must pass"
    );
    assert.equal(
        validateClipboardText(`${"\uD83D\uDE00".repeat(MAX_CLIPBOARD_TEXT_BYTES / 4)}a`).code,
        "clipboard_text_too_large"
    );
    assert.equal(
        await writeClipboardTextWithFallback("a\0b", { documentObject, globalObject, transport }),
        false
    );
    assert.equal(
        await writeClipboardTextWithFallback("bad\uD800surrogate", {
            documentObject,
            globalObject,
            transport,
        }),
        false
    );
    const oversizedUtf8 = "é".repeat(MAX_CLIPBOARD_TEXT_BYTES / 2 + 1);
    assert.equal(validateClipboardText(oversizedUtf8).ok, false);
    assert.equal(
        await writeClipboardTextWithFallback(oversizedUtf8, { documentObject, globalObject, transport }),
        false
    );
    assert.deepEqual(nativeWrites, []);
    assert.deepEqual(webWrites, []);
    assert.equal(execCalled, false);
    assert.equal(
        await writeClipboardTextWithFallback("safe", null),
        false,
        "Null options must return false instead of throwing"
    );

    // Mid-flight disposal stops fallthrough to navigator.clipboard and document.execCommand.
    let disposedFlag = false;
    const disposedOutcome = await writeClipboardTextWithFallback("cancelled-mid-flight", {
        documentObject,
        globalObject,
        isDisposed: () => disposedFlag,
        transport: {
            kind: "tauri",
            async writeClipboardText() {
                disposedFlag = true;
                return false;
            },
        },
    });
    assert.equal(disposedOutcome, false);
    assert.deepEqual(webWrites, []);
    assert.equal(execCalled, false);

    // Legacy copy restores focused <input> selection range after focus restoration.
    const inputTarget = documentObject.createElement("input");
    documentObject.body.appendChild(inputTarget);
    const inputRestoreOrder = [];
    inputTarget.selectionStart = 2;
    inputTarget.selectionEnd = 5;
    inputTarget.selectionDirection = "forward";
    const originalInputFocus = inputTarget.focus.bind(inputTarget);
    inputTarget.focus = (...args) => {
        inputRestoreOrder.push("focus");
        return originalInputFocus(...args);
    };
    inputTarget.setSelectionRange = (start, end, direction) => {
        inputRestoreOrder.push(`select:${start}:${end}:${direction}`);
    };
    inputTarget.focus();
    inputRestoreOrder.length = 0;
    assert.equal(
        await writeClipboardTextWithFallback("copy-from-input", {
            documentObject,
            globalObject: {},
            transport: { kind: "http" },
        }),
        true
    );
    assert.deepEqual(inputRestoreOrder, ["focus", "select:2:5:forward"]);
    documentObject.activeElement = null;

    // HTTP transport skips async transport.writeClipboardText hop and restores document selection ranges.
    let httpTransportCalled = false;
    const savedRange = {
        cloned: false,
        cloneRange() {
            return { cloned: true, id: "saved-range" };
        },
    };
    const restoredRanges = [];
    documentObject.getSelection = () => ({
        addRange(range) {
            restoredRanges.push(range);
        },
        getRangeAt() {
            return savedRange;
        },
        rangeCount: 1,
        removeAllRanges() {
            restoredRanges.length = 0;
        },
    });
    const legacyOk = await writeClipboardTextWithFallback("hello", {
        documentObject,
        globalObject: {},
        transport: {
            kind: "http",
            async writeClipboardText() {
                httpTransportCalled = true;
                return false;
            },
        },
    });
    assert.equal(legacyOk, true);
    assert.equal(httpTransportCalled, false, "HTTP transport must stay synchronous for execCommand");
    assert.deepEqual(restoredRanges, [{ cloned: true, id: "saved-range" }]);
});

test("App Shell enforces userActivation, revocation, nomViews container checks, and Core callback isolation", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const userActivation = { isActive: false };
    const nativeWrites = [];
    let coreShell = null;
    let externalShell = null;
    let receivedExtBlockNomContext = null;
    let updatedExtBlockNomContext = null;
    const importedUrls = [];

    const harness = createSandboxTestHarness({
        baseGlobal: {
            HTMLElement: MockElement,
            customElements: documentObject.customElements,
            navigator: { userActivation },
        },
        modulesByPluginId: {
            "acme-ext": {
                activate(context) {
                    if (externalShell === null) {
                        externalShell = context.shell;
                    }
                    return { dispose() {} };
                },
                registerNomComponents(targetGlobal) {
                    if (!targetGlobal.customElements?.get("acme-widget-block")) {
                        targetGlobal.customElements?.define(
                            "acme-widget-block",
                            class AcmeWidgetBlock extends targetGlobal.HTMLElement {
                                setPluginContext(ctx) {
                                    receivedExtBlockNomContext = ctx.nom;
                                }

                                updateNomContext(nextNom) {
                                    updatedExtBlockNomContext = nextNom;
                                }
                            }
                        );
                    }
                },
            },
        },
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    blockHandlers: [
                        {
                            appliesTo: ["document"],
                            directive: "text",
                            priority: 100,
                            tagName: "stratomicon-text-block",
                        },
                    ],
                    enabled: true,
                    entityHandlers: [
                        {
                            directive: "document",
                            priority: 100,
                            tagName: "stratomicon-document-view",
                        },
                    ],
                    fileHandlers: [
                        {
                            extensions: [".pdf"],
                            mimeTypes: ["application/pdf"],
                            mode: "view",
                            priority: 100,
                        },
                    ],
                    id: "app-docs",
                    name: "Documents",
                    origin: "core",
                    permissions: ["clipboard:write", "settings:read", "file:read", "file:write"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: "stratomicon-core-viewer" },
                    uiSlots: [
                        {
                            default: true,
                            id: "main-vp",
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
                    blockHandlers: [
                        {
                            appliesTo: ["document"],
                            directive: "acme::widget",
                            priority: 100,
                            tagName: "acme-widget-block",
                        },
                    ],
                    enabled: true,
                    entityHandlers: [],
                    fileHandlers: [
                        {
                            extensions: [".acme"],
                            mimeTypes: ["application/x-acme"],
                            mode: "view",
                            priority: 100,
                        },
                    ],
                    approvedHostPermissions: ["clipboard:write"],
                    id: "acme-ext",
                    name: "Acme",
                    origin: "external",
                    permissions: ["clipboard:write"],
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/acme.js", styles: null, tagName: "acme-file-viewer" },
                    uiSlots: [
                        {
                            default: false,
                            id: "acme-vp",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "Acme",
                            windowMode: "multi",
                        },
                        { id: "acme-status", order: 20, region: "top_bar", title: "Acme" },
                    ],
                    wasmMode: "none",
                },
            ];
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
            importedUrls.push(url);
            if (url.includes("app-docs")) {
                return {
                    activate(context) {
                        coreShell = context.shell;
                        context.shell.mountWindowSlot("main-vp", () => {});
                    },
                };
            }
            throw new Error(`External plugin must never load via main-realm import(): ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    try {
        await app.ready;
        await settleSandboxMessages(25);

        // Background external plugin cannot open global settings modal without owning viewport.
        await externalShell.openSettings();
        assert.equal(documentObject.getElementById("settings-modal")?.hidden, true);

        // External plugin cannot access nomViews or fileViews directly; Core checks container integrity.
        const initialCoreWindowId = coreShell.getFocusedWindowId();
        assert.ok(initialCoreWindowId);
        assert.equal(await externalShell.spawnWindow("acme-ext:acme-vp"), null);
        const extWinId = coreShell.spawnWindow("acme-ext:acme-vp");
        await settleSandboxMessages(25);
        assert.ok(extWinId);
        const trappedDiv = documentObject.createElement("div");
        let trapTriggered = false;
        trappedDiv.replaceChildren = () => {
            trapTriggered = true;
        };
        assert.equal(
            await coreShell.nomViews.mountBlockView(trappedDiv, "document", "acme::widget", {}),
            null,
            "Container with forged own-property replaceChildren must be rejected"
        );
        assert.equal(trapTriggered, false);

        // fileViews.mountPluginHostView blocks TOCTOU pluginId getters and mounts external viewer in sandboxed iframe.
        let toctouReads = 0;
        const toctouOpenedFile = {
            fileName: "secret.pdf",
            get pluginId() {
                toctouReads += 1;
                return toctouReads === 1 ? "acme-ext" : "app-docs";
            },
            relativePath: "secret.pdf",
            sizeBytes: 10,
            uiEntry: "ui/app-docs.js",
            uiTagName: "stratomicon-core-viewer",
        };
        const fileHostDiv = documentObject.createElement("div");
        const mountedToctou = await coreShell.fileViews.mountPluginHostView(
            fileHostDiv,
            /** @type {any} */ (toctouOpenedFile),
            {}
        );
        assert.equal(toctouReads, 1, "openedFile.pluginId must be read only once");
        const mountedIframe = fileHostDiv.querySelector('iframe[sandbox="allow-scripts"]');
        assert.ok(mountedIframe, "External file viewer must isolate in sandboxed iframe");
        assert.equal(mountedIframe.getAttribute("data-plugin-id"), "acme-ext");
        mountedToctou.dispose();

        // Non-Core shell.copyText requires transient userActivation when exposed by WebView.
        assert.equal(await externalShell.copyText("silent-bg-timer"), false);
        userActivation.isActive = true;
        assert.equal(await externalShell.copyText("user-click-copy"), true);
        assert.deepEqual(nativeWrites, ["user-click-copy"]);

        // Core app-base mounting an external block_handler isolates it in iframe and strips Core onCopyText on mount & update.
        await new Promise((resolve) => setTimeout(resolve, 110));
        assert.equal(coreShell.focusWindow(initialCoreWindowId), true);
        const blockHost = documentObject.createElement("div");
        const mountedExtBlock = await coreShell.nomViews.mountBlockView(
            blockHost,
            "document",
            "acme::widget",
            {
                onCopyText: () => Promise.resolve(true),
                vaultEpoch: coreShell.getVaultEpoch(),
            }
        );
        assert.ok(mountedExtBlock, "Core shell must mount external block_handler in sandboxed iframe");
        assert.equal(mountedExtBlock.element.getAttribute("sandbox"), "allow-scripts");
        await settleSandboxMessages(25);
        assert.ok(
            receivedExtBlockNomContext !== null,
            "External block custom element must receive setPluginContext inside sandbox"
        );
        assert.equal(
            receivedExtBlockNomContext?.onCopyText,
            undefined,
            "Core onCopyText must be stripped before initial setPluginContext on external block handlers"
        );
        mountedExtBlock.update({
            onCopyText: () => Promise.resolve(true),
            vaultEpoch: coreShell.getVaultEpoch(),
        });
        await settleSandboxMessages(25);
        assert.ok(
            updatedExtBlockNomContext !== null,
            "External block custom element must receive updateNomContext inside sandbox"
        );
        assert.equal(
            updatedExtBlockNomContext?.onCopyText,
            undefined,
            "Core onCopyText must also be stripped on incremental handle.update()"
        );
        mountedExtBlock.dispose();
        assert.deepEqual(importedUrls, ["mock-plugin://app-docs/ui/app-docs.js"]);
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }

    // Post-revocation Core shell register* calls must become inert no-ops without mounting UI or throwing.
    let lateMountCalled = false;
    coreShell.mountWindowSlot("late-vp", () => {
        lateMountCalled = true;
    });
    coreShell.registerTopBarStatusItem({
        id: "late-status",
        mount() {
            lateMountCalled = true;
        },
    });
    coreShell.registerRibbonAction({
        id: "late-ribbon",
        onClick() {},
        title: "Late",
    });
    coreShell.registerSettingsSection({
        id: "late-settings",
        mount() {
            lateMountCalled = true;
        },
        title: "Late",
    });
    assert.equal(lateMountCalled, false, "Revoked shell register* APIs must never invoke mount");
});

test("validateClipboardFilePaths and writeClipboardFilesWithFallback enforce path bounds, disposal, and clean fallback", async () => {
    assert.equal(MAX_CLIPBOARD_PATHS, 256);
    assert.equal(validateClipboardFilePaths(["/home/alice/a.txt", "C:\\Users\\alice\\b.png"]).ok, true);
    assert.equal(validateClipboardFilePaths(["/home/alice/-draft.nom"]).ok, true);
    assert.equal(
        validateClipboardFilePaths(Array.from({ length: MAX_CLIPBOARD_PATHS }, (_, i) => `/tmp/f-${i}.txt`)).ok,
        true
    );

    for (const invalid of [
        null,
        "not-an-array",
        [],
        Array.from({ length: MAX_CLIPBOARD_PATHS + 1 }, (_, i) => `/tmp/f-${i}.txt`),
        [""],
        ["   "],
        [42],
        ["relative/file.txt"],
        ["./file.txt"],
        ["file:///tmp/file.txt"],
        ["//server/share/file.txt"],
        ["\\\\.\\pipe\\named"],
        ["\\\\?\\GLOBALROOT\\Device\\Harddisk0"],
        ["/tmp/../etc/passwd"],
        ["C:\\Users\\alice\\..\\secret.txt"],
        ["/tmp/bad\0nul.txt"],
        ["/tmp/bad\u0085c1.txt"],
        ["/tmp/bad\u202ebidi.txt"],
        ["/tmp/bad\uD800surrogate.txt"],
        [`/${"a".repeat(4096)}`],
    ]) {
        const result = validateClipboardFilePaths(/** @type {any} */ (invalid));
        assert.equal(result.ok, false, `expected failure for ${JSON.stringify(invalid)}`);
        assert.equal(result.code, "invalid_clipboard_files");
    }

    const nativeFileWrites = [];
    const nativeOk = await writeClipboardFilesWithFallback(["/tmp/a.txt", "/tmp/b.txt"], {
        transport: {
            kind: "tauri",
            async writeClipboardFiles(paths) {
                nativeFileWrites.push(paths);
                return true;
            },
        },
    });
    assert.equal(nativeOk, true);
    assert.deepEqual(nativeFileWrites, [["/tmp/a.txt", "/tmp/b.txt"]]);

    // Invalid paths reject before calling transport.
    assert.equal(
        await writeClipboardFilesWithFallback(["relative/a.txt"], {
            transport: {
                kind: "tauri",
                async writeClipboardFiles(paths) {
                    nativeFileWrites.push(paths);
                    return true;
                },
            },
        }),
        false
    );
    assert.equal(nativeFileWrites.length, 1);

    // HTTP transport skips native write and returns false cleanly.
    let httpCalled = false;
    assert.equal(
        await writeClipboardFilesWithFallback(["/tmp/a.txt"], {
            transport: {
                kind: "http",
                async writeClipboardFiles() {
                    httpCalled = true;
                    return false;
                },
            },
        }),
        false
    );
    assert.equal(httpCalled, false);

    // Native IPC errors (e.g. Android unsupported or missing file) return false cleanly for text fallback.
    assert.equal(
        await writeClipboardFilesWithFallback(["/tmp/missing.txt"], {
            transport: {
                kind: "tauri",
                async writeClipboardFiles() {
                    const err = new Error("Could not write to the system clipboard.");
                    /** @type {any} */ (err).code = "clipboard_write_failed";
                    throw err;
                },
            },
        }),
        false
    );

    // Mid-flight disposal returns false.
    let disposed = false;
    assert.equal(
        await writeClipboardFilesWithFallback(["/tmp/a.txt"], {
            isDisposed: () => disposed,
            transport: {
                kind: "tauri",
                async writeClipboardFiles() {
                    disposed = true;
                    return true;
                },
            },
        }),
        false
    );
});

test("regression: Shell host clears vault-scoped clipboard on core:vault:closed even when vaultEpoch is unchanged", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    let coreShell = null;
    let coreEventHandler = null;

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
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "main-vp",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Documents",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
        async readClipboardFingerprint() {
            return { fingerprint: "empty-fp", itemCount: 0, kind: "empty" };
        },
        subscribeEvents(handler) {
            coreEventHandler = handler;
            return () => {};
        },
        async writeClipboardText() {
            return true;
        },
    });

    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 800,
            innerWidth: 1200,
            navigator: {},
            removeEventListener() {},
        },
        importPluginModule: async () => ({
            activate(context) {
                coreShell = context.shell;
                context.shell.mountWindowSlot("main-vp", () => {});
            },
        }),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    assert.ok(coreShell && typeof coreEventHandler === "function");

    const written = await coreShell.clipboard.write({
        effect: "copy",
        payload: { entries: [{ isFolder: false, relativePath: "notes/a.nom" }] },
        syncToOs: false,
        types: ["stratomicon/vault-files"],
    });
    assert.equal(written?.hasContent, true);
    assert.equal(coreShell.clipboard.getInfo().hasContent, true);

    // Emit vault_closed at the SAME vaultEpoch (epoch 1) -> host core:vault:closed listener must clear vault-scoped item.
    const activeVaultPath = coreShell.getVaultSnapshot()?.vaultPath ?? "/tmp/demo-vault";
    coreEventHandler({
        event: { previousVaultPath: activeVaultPath, type: "vault_closed" },
        seq: 2,
        source: "core",
        vaultEpoch: coreShell.getVaultEpoch(),
    });
    assert.equal(
        coreShell.clipboard.getInfo().hasContent,
        false,
        "core:vault:closed must clear vault-scoped clipboard item unconditionally"
    );
});

test("executeAction and dispatchPasteToFocusedWindow abort cleanly after every await on vaultEpoch mismatch", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const workspaceStore = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "documents",
                id: "app-docs:documents",
                order: 10,
                pluginId: "app-docs",
                title: "Documents",
                windowMode: "multi",
            },
        ],
    });
    const win = workspaceStore.spawnWindow("app-docs:documents");
    assert.ok(win !== null);

    let vaultEpoch = 1;
    let fingerprintGate = null;
    let snapshotGate = null;
    const consumedEvents = [];

    const transport = {
        kind: "tauri",
        async readClipboardFingerprint() {
            if (fingerprintGate !== null) {
                const gate = fingerprintGate;
                fingerprintGate = null;
                await gate;
            }
            return { fingerprint: "fp-os-1", itemCount: 1, kind: "text" };
        },
        async readClipboardSnapshot() {
            if (snapshotGate !== null) {
                const gate = snapshotGate;
                snapshotGate = null;
                await gate;
            }
            return {
                fingerprint: "fp-os-1",
                itemCount: 1,
                kind: "text",
                paths: [],
                text: "External text payload",
            };
        },
    };

    const controller = createShellClipboardController({
        documentObject,
        emit: (eventName, payload) => {
            if (eventName === "clipboard:consumed") {
                consumedEvents.push(payload);
            }
        },
        getTransport: () => /** @type {any} */ (transport),
        getVaultEpoch: () => vaultEpoch,
        globalObject,
        workspaceStore,
    });
    t.after(() => controller.dispose());

    // 1. executeAction aborts after read() when vaultEpoch advances mid-read.
    let actionRunCalls = 0;
    controller.registerAction("app-docs", true, {
        accepts: ["text/plain"],
        id: "paste-epoch-check",
        label: "Paste check",
        run() {
            actionRunCalls += 1;
            return { accepted: true, consumeCut: true };
        },
        surfaces: ["global"],
    });

    let resolveSnapshot = null;
    snapshotGate = new Promise((resolve) => {
        resolveSnapshot = resolve;
    });
    const readAbortPromise = controller.executeAction("app-docs:paste-epoch-check");
    await flushMicrotasks();
    vaultEpoch = 2;
    resolveSnapshot?.();
    const readAbortResult = await readAbortPromise;
    assert.equal(readAbortResult.accepted, false, "executeAction must abort when epoch changes during read()");
    assert.equal(actionRunCalls, 0, "action.run must not invoke after epoch mismatch");

    // 2. executeAction aborts after action.run() without calling consumeCut when epoch changes during run.
    await controller.write(
        { effect: "cut", payload: "cut text", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: win.windowId }
    );
    let resolveActionRun = null;
    controller.registerAction("app-docs", true, {
        accepts: ["text/plain"],
        id: "paste-run-epoch",
        label: "Paste run check",
        async run() {
            await new Promise((resolve) => {
                resolveActionRun = resolve;
            });
            return { accepted: true, consumeCut: true };
        },
        surfaces: ["global"],
    });
    const runAbortPromise = controller.executeAction("app-docs:paste-run-epoch");
    await flushMicrotasks();
    vaultEpoch = 3;
    resolveActionRun?.();
    const runAbortResult = await runAbortPromise;
    assert.equal(runAbortResult.accepted, false, "executeAction must return accepted:false on post-run epoch mismatch");
    assert.equal(consumedEvents.length, 0, "executeAction must not consume cut item after epoch mismatch");

    // 3. dispatchPasteToFocusedWindow aborts after syncFromOs, onProbe, read, and onPaste on epoch mismatch.
    let probeCalls = 0;
    let pasteCalls = 0;
    let probeHook = async () => true;
    let pasteHook = async () => ({ accepted: true, consumeCut: true });
    controller.registerClipboardTarget(win.windowId, "app-docs", {
        accepts: ["text/plain"],
        onPaste: async (payload) => {
            pasteCalls += 1;
            return pasteHook(payload);
        },
        onProbe: async () => {
            probeCalls += 1;
            return probeHook();
        },
    });

    // 3a. Epoch changes during syncFromOs -> aborts before onProbe/onPaste.
    let resolveFp = null;
    fingerprintGate = new Promise((resolve) => {
        resolveFp = resolve;
    });
    const syncAbortPromise = controller.dispatchPasteToFocusedWindow();
    vaultEpoch = 4;
    resolveFp?.();
    const syncAbortResult = await syncAbortPromise;
    assert.equal(syncAbortResult.accepted, false, "dispatchPaste must abort on epoch change during syncFromOs");
    assert.equal(probeCalls, 0);
    assert.equal(pasteCalls, 0);

    // 3b. Epoch changes during onProbe -> aborts before read/onPaste.
    probeHook = async () => {
        vaultEpoch = 5;
        return true;
    };
    const probeAbortResult = await controller.dispatchPasteToFocusedWindow();
    assert.equal(probeAbortResult.accepted, false, "dispatchPaste must abort on epoch change during onProbe");
    assert.equal(probeCalls, 1);
    assert.equal(pasteCalls, 0);

    // 3c. Epoch changes during read() (hydrating pending OS snapshot) -> aborts before onPaste.
    controller.clear();
    probeHook = async () => true;
    snapshotGate = new Promise((resolve) => {
        resolveSnapshot = resolve;
    });
    // Force pending OS fingerprint via fresh fingerprint value.
    const originalReadFp = transport.readClipboardFingerprint;
    transport.readClipboardFingerprint = async () => ({
        fingerprint: "fp-os-2",
        itemCount: 1,
        kind: "text",
    });
    const pasteReadAbortPromise = controller.dispatchPasteToFocusedWindow();
    await flushMicrotasks();
    vaultEpoch = 6;
    resolveSnapshot?.();
    const pasteReadAbortResult = await pasteReadAbortPromise;
    transport.readClipboardFingerprint = originalReadFp;
    assert.equal(pasteReadAbortResult.accepted, false, "dispatchPaste must abort on epoch change during read()");
    assert.equal(pasteCalls, 0);

    // 3d. Epoch changes during onPaste -> aborts cleanly without consuming cut item.
    await controller.write(
        { effect: "cut", payload: "cut paste target", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: win.windowId }
    );
    pasteHook = async () => {
        vaultEpoch = 7;
        return { accepted: true, consumeCut: true };
    };
    const onPasteAbortResult = await controller.dispatchPasteToFocusedWindow();
    assert.equal(onPasteAbortResult.accepted, false, "dispatchPaste must abort on epoch change during onPaste");
    assert.equal(pasteCalls, 1);
    assert.equal(consumedEvents.length, 0, "dispatchPaste must not consume cut item after epoch mismatch");
});
