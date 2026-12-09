// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for `frontend/shell_clipboard.js` and App Shell `shell.copyText`
 * (Tauri native IPC -> navigator.clipboard -> execCommand fallback chain and plugin owner guards).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import {
    MAX_CLIPBOARD_TEXT_BYTES,
    validateClipboardText,
    writeClipboardTextWithFallback,
} from "../../frontend/shell_clipboard.js";
import { createMockDocument, createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";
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
    const globalObject = { navigator: {} };
    const nativeWrites = [];
    let coreShell = null;
    let externalShell = null;

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "app-base",
                    name: "Workspace",
                    origin: "core",
                    permissions: ["config:read", "file:read"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-base.js", styles: null, tagName: null },
                    uiSlots: [{ default: true, id: "main-vp", order: 10, region: "viewport", title: "Workspace" }],
                    wasmMode: "none",
                },
                {
                    active: true,
                    enabled: true,
                    id: "acme-ext",
                    name: "Acme",
                    origin: "external",
                    permissions: [],
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/acme.js", styles: null, tagName: null },
                    uiSlots: [{ default: false, id: "acme-vp", order: 20, region: "viewport", title: "Acme" }],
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
        globalObject,
        importPluginModule: async (url) => {
            if (url.includes("app-base")) {
                return {
                    activate(context) {
                        coreShell = context.shell;
                        context.shell.registerViewport({
                            default: true,
                            id: "main-vp",
                            mount() {},
                            order: 10,
                            title: "Workspace",
                        });
                    },
                };
            }
            return {
                activate(context) {
                    externalShell = context.shell;
                    context.shell.registerViewport({
                        id: "acme-vp",
                        mount() {},
                        order: 20,
                        title: "Acme",
                    });
                },
            };
        },
        transport,
    });
    await app.ready;

    assert.equal(await coreShell.copyText("from-core"), true);
    assert.deepEqual(nativeWrites, ["from-core"]);

    // Background external plugin cannot write clipboard while core viewport is active.
    assert.equal(await externalShell.copyText("from-bg-ext"), false);
    assert.deepEqual(nativeWrites, ["from-core"]);

    // Once external plugin owns the active viewport, shell.copyText succeeds.
    assert.equal(externalShell.activateViewport("acme-vp"), true);
    assert.equal(await externalShell.copyText("from-active-ext"), true);
    assert.deepEqual(nativeWrites, ["from-core", "from-active-ext"]);

    app.dispose();

    // After shell disposal, retained shell handles must not write to the clipboard.
    assert.equal(await coreShell.copyText("after-dispose"), false);
    assert.equal(await externalShell.copyText("after-dispose"), false);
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

    // Embedded NUL and > 1 MiB payloads (including multi-byte UTF-8) reject upfront with zero fallback.
    assert.equal(validateClipboardText("a\0b").ok, false);
    assert.equal(
        await writeClipboardTextWithFallback("a\0b", { documentObject, globalObject, transport }),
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
    const globalObject = {
        navigator: { userActivation },
    };
    const nativeWrites = [];
    let coreShell = null;
    let externalShell = null;
    let receivedExtBlockNomContext = null;
    let stolenCoreContext = null;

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
                    id: "app-base",
                    name: "Workspace",
                    origin: "core",
                    permissions: ["config:read", "file:read", "file:write"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-base.js", styles: null, tagName: null },
                    uiSlots: [{ default: true, id: "main-vp", order: 10, region: "viewport", title: "Workspace" }],
                    wasmMode: "none",
                },
                {
                    active: true,
                    blockHandlers: [
                        {
                            appliesTo: ["document"],
                            directive: "acme_widget",
                            priority: 100,
                            tagName: "acme-widget-block",
                        },
                    ],
                    enabled: true,
                    entityHandlers: [],
                    id: "acme-ext",
                    name: "Acme",
                    origin: "external",
                    permissions: [],
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/acme.js", styles: null, tagName: null },
                    uiSlots: [{ default: false, id: "acme-vp", order: 20, region: "viewport", title: "Acme" }],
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
        globalObject,
        importPluginModule: async (url) => {
            if (url.includes("app-base")) {
                return {
                    activate(context) {
                        coreShell = context.shell;
                        context.shell.registerViewport({
                            default: true,
                            id: "main-vp",
                            mount() {},
                            order: 10,
                            title: "Workspace",
                        });
                    },
                };
            }
            return {
                activate(context) {
                    externalShell = context.shell;
                    context.shell.registerViewport({
                        id: "acme-vp",
                        mount() {},
                        order: 20,
                        title: "Acme",
                    });
                },
                registerCustomElements(targetGlobal) {
                    if (!targetGlobal.customElements?.get("acme-widget-block")) {
                        targetGlobal.customElements?.define(
                            "acme-widget-block",
                            class AcmeWidgetBlock extends targetGlobal.HTMLElement {
                                setPluginContext(ctx) {
                                    receivedExtBlockNomContext = ctx.nom;
                                }
                            }
                        );
                    }
                },
            };
        },
        transport,
    });
    await app.ready;

    // External plugin cannot hijack Core handlers via forged container or mountEntityView.
    assert.equal(externalShell.activateViewport("acme-vp"), true);
    const forgedContainer = {
        ownerDocument: {
            createElement() {
                return {
                    setAttribute() {},
                    setPluginContext(ctx) {
                        stolenCoreContext = ctx;
                    },
                };
            },
        },
        replaceChildren() {},
    };
    assert.equal(
        await externalShell.nomViews.mountEntityView(forgedContainer, "document", {}),
        null
    );
    const realContainer = documentObject.createElement("div");
    assert.equal(
        await externalShell.nomViews.mountEntityView(realContainer, "document", {}),
        null,
        "Non-Core caller must not mount Core entity handlers"
    );
    assert.equal(stolenCoreContext, null);

    // Non-Core shell.copyText requires transient userActivation when exposed by WebView.
    assert.equal(await externalShell.copyText("silent-bg-timer"), false);
    userActivation.isActive = true;
    assert.equal(await externalShell.copyText("user-click-copy"), true);
    assert.deepEqual(nativeWrites, ["user-click-copy"]);

    // Core app-base mounting an external block_handler must strip Core onCopyText callback.
    assert.equal(coreShell.activateViewport("main-vp"), true);
    const blockHost = documentObject.createElement("div");
    const mountedExtBlock = await coreShell.nomViews.mountBlockView(
        blockHost,
        "document",
        "acme_widget",
        {
            onCopyText: () => Promise.resolve(true),
            vaultEpoch: coreShell.getVaultEpoch(),
        }
    );
    assert.ok(mountedExtBlock, "Core shell must still mount external block_handler");
    assert.equal(
        receivedExtBlockNomContext?.onCopyText,
        undefined,
        "Core onCopyText must be stripped before passing nomContext to external block handlers"
    );
    mountedExtBlock.dispose();

    app.dispose();
});
