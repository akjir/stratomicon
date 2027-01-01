// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { mountApp } from "../../frontend/app.js";
import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import { createPluginLogApi } from "../../frontend/plugin-host/helpers.js";
import { initializeSandboxSession } from "../../frontend/plugin-host/iframe_assets.js";
import {
    SANDBOX_IFRAME_ATTRIBUTE,
    activateSandboxedExternalPlugin,
    mountSandboxedPluginIframe,
    serializeNomContextSnapshot,
} from "../../frontend/plugin-host/iframe_host.js";
import {
    MAX_RPC_PAYLOAD_NODES,
    createPluginBridgeRpcDispatcher,
    filterCoreEventForPlugin,
    inspectUntrustedPayloadBounds,
    validatePluginBridgeRequest,
} from "../../frontend/plugin-host/iframe_rpc.js";
import { canAcceptSandboxFocus } from "../../frontend/plugin-host/iframe_slots.js";
import { disposeAllLazyPluginRuntimes } from "../../frontend/plugin-host/lazy_runtime.js";
import { mountNomPluginElement, resolveBlockHandler, resolveEntityHandler } from "../../frontend/plugin-host/nom_views.js";
import {
    createScopedPluginFilesApi,
    createScopedPluginSettingsApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "../../frontend/plugin-host/sandbox.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    buildSandboxFrameDocument,
    computeSha256Base64,
} from "../../frontend/plugin-host/sandbox_bootstrap.js";
import { SANDBOX_BASE_STYLES } from "../../frontend/plugin-host/sandbox_crypto.js";
import { createSandboxWindowController } from "../../frontend/plugin-host/sandbox_window_shell.js";
import { createShellSessionStateController } from "../../frontend/shell/session_state.js";
import { createTilingStage } from "../../frontend/tiling/stage.js";
import { createWindowShell } from "../../frontend/tiling/window_shell.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { TransportError } from "../../frontend/transport/errors.js";
import {
    fetchPluginAssetText,
    fetchUiKitStylesText,
    validatePluginSandboxAssetUrl,
} from "../../frontend/transport/plugin_assets.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    MockElement,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("sandbox bootstrap achieves Core parity for context.ui, DOM security, overlays/selection/shortcuts, context.state, and windowShell drawers", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let capturedContext = null;
    let capturedWindowShell = null;
    const savedStates = [];
    const clearedEpochs = [];
    const activatedDrawerIds = [];
    const shellListeners = new Map();
    const confirmedSpecs = [];
    const promptedSpecs = [];

    const harness = createSandboxTestHarness({
        baseGlobal: {
            getComputedStyle: () => ({
                getPropertyValue: (name) =>
                    name === "--accent"
                        ? "#123456"
                        : name === "--surface-alt"
                          ? "#222222"
                          : "",
            }),
        },
        modulesByPluginId: {
            "ext-parity": {
                activate(ctx) {
                    capturedContext = ctx;
                    ctx.shell.mountWindowSlot("main", ({ windowShell }) => {
                        capturedWindowShell = windowShell;
                        // Prototype-pollution side keys must be ignored safely without throwing.
                        windowShell.registerDrawerView("constructor", {
                            id: "evil",
                            mount() {},
                            title: "Evil",
                        });
                        windowShell.setDrawerOpen("toString", true);
                        windowShell.registerDrawerView("left", {
                            id: "z-view",
                            mount(el) {
                                el.textContent = "Z";
                            },
                            onActivate: () => activatedDrawerIds.push("z-view"),
                            order: 20,
                            title: "Z View",
                        });
                        windowShell.registerDrawerView("left", {
                            default: true,
                            id: "b-default",
                            mount(el) {
                                el.textContent = "B";
                            },
                            onActivate: () => activatedDrawerIds.push("b-default"),
                            order: 30,
                            title: "B Default",
                        });
                        windowShell.registerDrawerView("left", {
                            id: "a-first",
                            mount(el) {
                                el.textContent = "A";
                            },
                            onActivate: () => activatedDrawerIds.push("a-first"),
                            order: 10,
                            title: "A First",
                        });
                    });
                    ctx.state.registerProvider({
                        autoRestore: false,
                        capture: () => ({ flushedOnUnmount: true }),
                        restore: () => {},
                        version: 3,
                    });
                    return { dispose() {} };
                },
            },
        },
    });

    const rawTransport = {
        kind: "tauri",
        async pluginClearWorkspaceState(_pluginId, expectedVaultEpoch) {
            clearedEpochs.push(expectedVaultEpoch);
            return { saved: true };
        },
        async pluginSaveWorkspaceState(_pluginId, version, data, expectedVaultEpoch) {
            savedStates.push({ data, expectedVaultEpoch, version });
            return { saved: true };
        },
    };

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-parity",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        onShellEvent(topic, fn) {
            if (!shellListeners.has(topic)) shellListeners.set(topic, new Set());
            shellListeners.get(topic).add(fn);
            return () => shellListeners.get(topic)?.delete(fn);
        },
        plugin: { id: "ext-parity", name: "Parity", origin: "external", permissions: [] },
        restoreWorkspaceState: true,
        shellApi: {
            getTheme: () => "dark",
            showConfirm: async (spec) => {
                confirmedSpecs.push(spec);
                return true;
            },
            showPrompt: async (spec) => {
                promptedSpecs.push(spec);
                return "renamed";
            },
        },
        slotId: "main",
        surface: "window",
        transport: rawTransport,
        vaultEpoch: 11,
        windowId: "w-parity",
    });

    await handle.ready;
    await settleSandboxMessages();

    const ui = capturedContext.ui;
    const iframeDoc = harness.frames[0].frameDocument;

    // 1. Version, namespaces, theme camelCase tokens, and helpers.
    assert.equal(ui.version, "1.0.0");
    for (const ns of ["components", "dom", "overlays", "selection", "shortcuts", "theme"]) {
        assert.ok(ui[ns] && Object.isFrozen(ui[ns]), `context.ui.${ns} must exist and be frozen`);
    }
    const snap = ui.theme.readThemeSnapshot();
    assert.equal(snap.tokens.accent, "#123456");
    assert.equal(snap.tokens.surfaceAlt, "#222222");
    assert.equal(ui.theme.readToken("--accent"), "#123456");
    assert.equal(ui.theme.UI_Z_INDEX.hostModal, 1220);
    assert.equal(ui.theme.tokenVar("accent"), "var(--accent)");
    const scope = ui.theme.createStyleScope("ext-parity");
    assert.equal(scope.className("card", "active"), "ext-parity-card ext-parity-active");

    // 2. DOM helpers + security hardening.
    assert.equal(ui.dom.SVG_NAMESPACE, "http://www.w3.org/2000/svg");
    assert.equal(ui.dom.clampNumber(15, 0, 10), 10);
    assert.equal(ui.dom.createKbdBadge(iframeDoc, "Ctrl").tagName.toLowerCase(), "kbd");
    assert.equal(ui.dom.isEditableTarget(iframeDoc.createElement("input")), true);
    assert.throws(() => ui.dom.createElement(iframeDoc, "script", {}), RangeError);
    assert.throws(() => ui.dom.createElement(iframeDoc, "iframe", {}), RangeError);
    assert.throws(() => ui.dom.el("svg", {}), RangeError);
    const safeBtn = ui.components.createButton(iframeDoc, {
        ariaLabel: "Save",
        attrs: {
            "aria-label": "Clobbered",
            class: "evil",
            data: "evil",
            is: "custom-x",
            srcset: "https://evil",
            type: "submit",
            "xml:base": "https://evil",
            xmlns: "http://evil",
        },
        label: "Save",
    });
    assert.equal(safeBtn.type, "button", "attrs.type must not override explicit type");
    assert.equal(safeBtn.getAttribute("aria-label"), "Save", "required ARIA attr must be protected");
    assert.equal(safeBtn.getAttribute("is"), null);
    assert.equal(safeBtn.getAttribute("srcset"), null);
    assert.equal(safeBtn.getAttribute("xmlns"), null);
    assert.equal(safeBtn.classList.contains("evil"), false);
    const svgIcon = ui.dom.createSvgIcon(iframeDoc, [
        ["path", { d: "M0 0", fill: "url(https://evil/x#a)", stroke: "currentColor" }],
    ]);
    const pathNode = svgIcon.childNodes[0];
    assert.equal(pathNode.getAttribute("fill"), null, "url() in SVG attrs must be rejected");
    assert.equal(pathNode.getAttribute("stroke"), "currentColor");

    // 3. Pure selection, shortcuts (with composedPath()[0]), and RPC-backed overlays.
    const sel = ui.selection.createSelectionState();
    ui.selection.selectSingle(sel, "item-1");
    ui.selection.moveCursor(sel, ["item-1", "item-2", "item-3"], 2, { extend: true });
    assert.deepEqual(ui.selection.getSelectedIds(sel, ["item-1", "item-2", "item-3"]), [
        "item-1",
        "item-2",
        "item-3",
    ]);

    let shortcutTriggered = 0;
    const manager = ui.shortcuts.createShortcutManager({
        bindings: [
            {
                action: () => {
                    shortcutTriggered += 1;
                },
                combo: "k",
                description: "Jump",
                section: "Nav",
            },
        ],
    });
    const shadowInput = iframeDoc.createElement("input");
    const hostDiv = iframeDoc.createElement("div");
    manager.handleKeyDown({
        composedPath: () => [shadowInput, hostDiv],
        defaultPrevented: false,
        key: "k",
        preventDefault() {},
        stopPropagation() {},
        target: hostDiv,
    });
    assert.equal(shortcutTriggered, 0, "shortcuts must inspect composedPath()[0] for editable targets");
    manager.handleKeyDown({
        composedPath: () => [hostDiv],
        defaultPrevented: false,
        key: "k",
        preventDefault() {},
        stopPropagation() {},
        target: hostDiv,
    });
    assert.equal(shortcutTriggered, 1);
    assert.equal(manager.getSections().length, 1);

    const overlaySvc = ui.overlays.createOverlayService({ documentObject: iframeDoc });
    assert.equal(await overlaySvc.confirm({ title: "Really?" }), true);
    assert.equal(confirmedSpecs[0].title, "Really?");
    assert.equal(await overlaySvc.prompt({ selectStem: true, title: "Rename" }), "renamed");
    assert.equal(promptedSpecs[0].selectStem, true);
    const choicePromise = overlaySvc.choose({
        choices: [{ id: "keep", label: "Keep" }],
        title: "Choose",
    });
    iframeDoc.body.querySelector('[data-skit-choice="keep"]').click();
    assert.deepEqual(await choicePromise, { actionId: "keep", applyToAll: false });
    const shortcutsModal = overlaySvc.showShortcutsModal("Keys", manager.getSections());
    assert.equal(overlaySvc.isModalOpen(), true);
    shortcutsModal.close();
    assert.equal(overlaySvc.isModalOpen(), false);
    overlaySvc.dispose();

    // 4. windowShell drawers sorted by order, default honored, onActivate called.
    capturedWindowShell.setDrawerOpen("left", true);
    await settleSandboxMessages();
    const drawerTabs = iframeDoc.querySelectorAll(".tile-sandbox-drawer-tab");
    assert.deepEqual(
        drawerTabs.map((btn) => btn.textContent),
        ["A First", "Z View", "B Default"],
        "drawer tabs must sort by order ascending then id"
    );
    assert.deepEqual(activatedDrawerIds, ["b-default"], "default drawer view must activate first");

    // 5. context.state returns Promise<boolean>, defaults expectedVaultEpoch, syncs session-state:changed,
    //    and flushes dirty providers on unmount.
    assert.equal(capturedContext.state.isEnabled(), true);
    const saveBool = await capturedContext.state.save({ a: 1 });
    assert.equal(saveBool, true, "state.save must return boolean true");
    assert.equal(savedStates.at(-1).expectedVaultEpoch, 11, "state.save must default expectedVaultEpoch");
    const clearBool = await capturedContext.state.clear();
    assert.equal(clearBool, true, "state.clear must return boolean true");
    assert.equal(clearedEpochs.at(-1), 11, "state.clear must default expectedVaultEpoch");

    for (const fn of shellListeners.get("session-state:changed") ?? []) {
        fn({ enabled: false });
    }
    await settleSandboxMessages();
    assert.equal(capturedContext.state.isEnabled(), false, "state.isEnabled must sync session-state:changed");
    for (const fn of shellListeners.get("session-state:changed") ?? []) {
        fn({ enabled: true });
    }
    await settleSandboxMessages();
    assert.equal(capturedContext.state.isEnabled(), true);

    // Mark dirty and immediately unmount before debounce timer fires -> must flush dirty provider!
    const savesBeforeUnmount = savedStates.length;
    capturedContext.state.markDirty();
    await handle.disposeAsync();
    await settleSandboxMessages(20);
    assert.equal(
        savedStates.length,
        savesBeforeUnmount + 1,
        "performUnmount must flush dirty stateProviders before cancelling timers"
    );
    assert.deepEqual(savedStates.at(-1).data, { flushedOnUnmount: true });

    // 6. Client-side pendingRequests.size cap at 128 rejects the 129th concurrent RPC cleanly.
    const capContainer = doc.createElement("div");
    doc.body.appendChild(capContainer);
    let capCtx = null;
    const capHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-cap": {
                activate(ctx) {
                    capCtx = ctx;
                    return { dispose() {} };
                },
            },
        },
    });
    const capHandle = mountSandboxedPluginIframe(capContainer, {
        documentObject: doc,
        entrySource: "mock-cap",
        globalObject: capHarness.globalObject,
        maxInflight: 256,
        maxRequestsPerSecond: 256,
        onIframeMounted: capHarness.onSandboxIframeMounted,
        plugin: { id: "ext-cap", origin: "external", permissions: ["file:read"] },
        surface: "window",
        transport: {
            kind: "tauri",
            getActiveSchema: () => new Promise(() => {}),
        },
    });
    await capHandle.ready;
    await settleSandboxMessages();
    const pendingPromises = [];
    for (let index = 0; index < 128; index += 1) {
        pendingPromises.push(capCtx.transport.getActiveSchema());
    }
    await assert.rejects(
        () => capCtx.transport.getActiveSchema(),
        (err) => err?.code === "too_many_requests",
        "129th concurrent pending RPC must reject locally with too_many_requests"
    );
    await capHandle.disposeAsync({ immediate: true });
    await Promise.allSettled(pendingPromises);
});

test("asset fetch streams with maxBytes/redirect/origin/abort hardening, deduplicates concurrent fetches, and buildThemePayload caches computed styles per theme", async () => {
    // 1. URL host allowlist for http:/https:.
    assert.throws(
        () => validatePluginSandboxAssetUrl("https://evil.example/plugin.js", "http://127.0.0.1:3847/"),
        (err) => err instanceof TransportError && err.code === "invalid_asset_url"
    );
    assert.throws(
        () =>
            validatePluginSandboxAssetUrl(
                "http://stratomicon-plugin.localhost.evil.com/plugin.js",
                "http://127.0.0.1:3847/"
            ),
        (err) => err instanceof TransportError && err.code === "invalid_asset_url"
    );
    assert.equal(
        validatePluginSandboxAssetUrl("http://stratomicon-plugin.localhost/ext/ui.js"),
        "http://stratomicon-plugin.localhost/ext/ui.js"
    );
    assert.equal(
        validatePluginSandboxAssetUrl("http://[::1]:3847/api/plugins/ext/assets/ui.js"),
        "http://[::1]:3847/api/plugins/ext/assets/ui.js"
    );

    // 2. Streaming reader with split UTF-8 bytes, redirect: "error", maxBytes cancellation, and abort vs timeout distinction.
    const seenInits = [];
    const utf8Bytes = new TextEncoder().encode("const label = '🚀é€';");
    const splitStreamResponse = {
        body: {
            getReader() {
                let offset = 0;
                return {
                    async cancel() {},
                    async read() {
                        if (offset >= utf8Bytes.length) {
                            return { done: true, value: undefined };
                        }
                        const end = Math.min(utf8Bytes.length, offset + 2);
                        const chunk = utf8Bytes.slice(offset, end);
                        offset = end;
                        return { done: false, value: chunk };
                    },
                    releaseLock() {},
                };
            },
        },
        headers: { get: () => null },
        ok: true,
        status: 200,
    };
    const streamedText = await fetchPluginAssetText("http://127.0.0.1:3847/api/a.js", {
        fetchImpl: async (_url, init) => {
            seenInits.push(init);
            return splitStreamResponse;
        },
        maxBytes: 128,
    });
    assert.equal(streamedText, "const label = '🚀é€';");
    assert.equal(seenInits[0].redirect, "error", "asset fetch must pass redirect: 'error'");

    let readerCancelled = false;
    await assert.rejects(
        () =>
            fetchPluginAssetText("http://127.0.0.1:3847/api/big.js", {
                fetchImpl: async () => ({
                    body: {
                        getReader() {
                            return {
                                async cancel() {
                                    readerCancelled = true;
                                },
                                async read() {
                                    return { done: false, value: new Uint8Array(64) };
                                },
                                releaseLock() {},
                            };
                        },
                    },
                    headers: { get: () => null },
                    ok: true,
                    status: 200,
                }),
                maxBytes: 32,
            }),
        (err) => err instanceof TransportError && err.code === "plugin_asset_too_large"
    );
    assert.equal(readerCancelled, true, "streaming overflow must cancel reader immediately");

    // External abort -> asset_fetch_aborted (distinct from timeout -> asset_fetch_timeout).
    const extAbort = new AbortController();
    const abortPromise = fetchPluginAssetText("http://127.0.0.1:3847/api/slow.js", {
        fetchImpl: (_url, init) =>
            new Promise((_resolve, reject) => {
                init.signal.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        signal: extAbort.signal,
        timeoutMs: 5_000,
    });
    extAbort.abort();
    await assert.rejects(
        () => abortPromise,
        (err) => err instanceof TransportError && err.code === "asset_fetch_aborted"
    );

    // 3. fetchUiKitStylesText deduplicates concurrent calls, caches by (baseHref, fetchImpl), and evicts on failure.
    let uiKitCalls = 0;
    let resolveUiKitFetch = null;
    const flakyUiKitFetch = async () => {
        uiKitCalls += 1;
        if (uiKitCalls === 1) {
            return { ok: false, status: 500 };
        }
        return new Promise((resolve) => {
            resolveUiKitFetch = () =>
                resolve({
                    headers: { get: () => null },
                    ok: true,
                    status: 200,
                    text: async () => ".skit-btn { color: var(--text); }",
                });
        });
    };
    assert.equal(
        await fetchUiKitStylesText({ baseHref: "http://127.0.0.1:3847/", fetchImpl: flakyUiKitFetch }),
        null,
        "failed UI kit fetch must return null and not stick in cache"
    );
    const pA = fetchUiKitStylesText({ baseHref: "http://127.0.0.1:3847/", fetchImpl: flakyUiKitFetch });
    const pB = fetchUiKitStylesText({ baseHref: "http://127.0.0.1:3847/", fetchImpl: flakyUiKitFetch });
    await flushMicrotasks();
    assert.equal(uiKitCalls, 2, "concurrent fetchUiKitStylesText must deduplicate into one fetch");
    resolveUiKitFetch();
    assert.equal(await pA, ".skit-btn { color: var(--text); }");
    assert.equal(await pB, ".skit-btn { color: var(--text); }");

    // 4. Concurrent fetchCachedPluginAssetText deduplication + theme getComputedStyle caching across N iframes.
    const doc = createMockDocument();
    let computedStyleReads = 0;
    let assetFetchCount = 0;
    let releaseAssetFetch = null;
    const sharedShellListeners = new Map();
    const sharedPlugin = {
        id: "ext-dedup",
        name: "Dedup",
        origin: "external",
        packageSha256: "b".repeat(64),
        permissions: [],
        ui: { entry: "ui/app.js", styles: null },
    };
    const dedupFetch = async () => {
        assetFetchCount += 1;
        return new Promise((resolve) => {
            releaseAssetFetch = () => resolve("export function activate() {}");
        });
    };
    const perfHarness = createSandboxTestHarness({
        baseGlobal: {
            getComputedStyle: () => {
                computedStyleReads += 1;
                return {
                    getPropertyValue: (name) => (name === "--bg" ? "#111111" : ""),
                };
            },
        },
        modulesByPluginId: {
            "ext-dedup": { activate: () => ({ dispose() {} }) },
        },
    });
    const perfTransport = {
        kind: "tauri",
        resolvePluginAssetUrl: (id, asset) => `mock://${id}/${asset}`,
    };
    const handles = [];
    for (let i = 0; i < 4; i += 1) {
        const box = doc.createElement("div");
        doc.body.appendChild(box);
        handles.push(
            mountSandboxedPluginIframe(box, {
                documentObject: doc,
                fetchAssetText: dedupFetch,
                globalObject: perfHarness.globalObject,
                onIframeMounted: perfHarness.onSandboxIframeMounted,
                onShellEvent(topic, fn) {
                    if (!sharedShellListeners.has(topic)) sharedShellListeners.set(topic, new Set());
                    sharedShellListeners.get(topic).add(fn);
                    return () => sharedShellListeners.get(topic)?.delete(fn);
                },
                plugin: sharedPlugin,
                surface: "window",
                transport: perfTransport,
            })
        );
    }
    await flushMicrotasks();
    assert.equal(assetFetchCount, 1, "4 concurrent mounts of same packageSha256 must deduplicate to 1 fetch");
    releaseAssetFetch();
    await Promise.all(handles.map((h) => h.ready));
    await settleSandboxMessages();

    // Toggling theme across 4 iframes must invoke getComputedStyle only ONCE (not 2*4 = 8)!
    computedStyleReads = 0;
    doc.documentElement.dataset.theme = "light";
    doc.documentElement.setAttribute("data-theme", "light");
    const themeEventPayload = { theme: "light" };
    for (const fn of sharedShellListeners.get("theme:changed") ?? []) {
        fn(themeEventPayload);
    }
    await settleSandboxMessages();
    assert.equal(
        computedStyleReads,
        1,
        "toggling theme with 4 iframes must perform exactly 1 getComputedStyle read"
    );
    await Promise.all(handles.map((h) => h.disposeAsync({ immediate: true })));
});

test("sandbox host never leaks globalThis.fetch, closes port2 on fatal crash, unrefs unmounting port, and finalizes unmounting handles on plugin dispose", async () => {
    const doc = createMockDocument();

    // 1. Mock globalObject without fetch must NEVER fall back to real Node globalThis.fetch.
    const originalGlobalFetch = globalThis.fetch;
    let leakedGlobalFetchCalls = 0;
    globalThis.fetch = async () => {
        leakedGlobalFetchCalls += 1;
        throw new Error("Unexpected real globalThis.fetch call during headless sandbox test");
    };
    try {
        const noFetchBox = doc.createElement("div");
        doc.body.appendChild(noFetchBox);
        const noFetchHarness = createSandboxTestHarness({
            modulesByPluginId: { "ext-nofetch": { activate: () => ({ dispose() {} }) } },
        });
        const noFetchHandle = mountSandboxedPluginIframe(noFetchBox, {
            documentObject: doc,
            entrySource: "export function activate() {}",
            globalObject: noFetchHarness.globalObject,
            onIframeMounted: noFetchHarness.onSandboxIframeMounted,
            plugin: { id: "ext-nofetch", name: "No Fetch", origin: "external", permissions: [] },
            surface: "window",
        });
        try {
            await noFetchHandle.ready;
            await settleSandboxMessages();
            assert.equal(
                leakedGlobalFetchCalls,
                0,
                "mountSandboxedPluginIframe must not fall back to globalThis.fetch when globalObject.fetch is absent"
            );
        } finally {
            await noFetchHandle.disposeAsync({ immediate: true });
        }

        // When globalObject.fetch IS provided, both stratomicon-ui.css and the single-source
        // sandbox runtime entry graph are fetched once and reused via WeakMap cache across mounts.
        let globalUiKitCssFetches = 0;
        let globalRuntimeKitFetches = 0;
        const withFetchHarness = createSandboxTestHarness({
            baseGlobal: {
                fetch: async (rawUrl) => {
                    const urlText = String(rawUrl ?? "");
                    if (urlText.includes("stratomicon-ui.css")) {
                        globalUiKitCssFetches += 1;
                        return {
                            headers: new Headers({ "content-length": "12" }),
                            ok: true,
                            status: 200,
                            text: async () => ".skit-btn{}",
                        };
                    }
                    globalRuntimeKitFetches += 1;
                    return {
                        headers: new Headers({ "content-length": "25" }),
                        ok: true,
                        status: 200,
                        text: async () => "export const SANDBOX_KIT={};",
                    };
                },
            },
            modulesByPluginId: { "ext-withfetch": { activate: () => ({ dispose() {} }) } },
        });
        for (let i = 0; i < 2; i += 1) {
            const box = doc.createElement("div");
            doc.body.appendChild(box);
            const h = mountSandboxedPluginIframe(box, {
                documentObject: doc,
                entrySource: "export function activate() {}",
                globalObject: withFetchHarness.globalObject,
                onIframeMounted: withFetchHarness.onSandboxIframeMounted,
                plugin: { id: "ext-withfetch", name: "With Fetch", origin: "external", permissions: [] },
                surface: "window",
            });
            try {
                await h.ready;
                await settleSandboxMessages();
            } finally {
                await h.disposeAsync({ immediate: true });
            }
        }
        assert.equal(
            globalUiKitCssFetches,
            1,
            "globalObject.fetch must fetch stratomicon-ui.css once and reuse WeakMap cache across mounts"
        );
        assert.equal(
            globalRuntimeKitFetches,
            1,
            "globalObject.fetch must fetch sandbox runtime module graph once and reuse WeakMap cache across mounts"
        );
    } finally {
        globalThis.fetch = originalGlobalFetch;
    }

    // 2. Fatal plugin error inside sandbox must deterministically close port2 and abort context.signal.
    let port2ClosedCount = 0;
    let port1UnrefCount = 0;
    let crashSignalAborted = false;
    class InstrumentedChannel extends MessageChannel {
        constructor() {
            super();
            const origP1Unref = this.port1.unref?.bind(this.port1);
            this.port1.unref = () => {
                port1UnrefCount += 1;
                return origP1Unref?.();
            };
            const origP2Close = this.port2.close.bind(this.port2);
            this.port2.close = () => {
                port2ClosedCount += 1;
                return origP2Close();
            };
        }
    }
    const crashBox = doc.createElement("div");
    doc.body.appendChild(crashBox);
    const crashHarness = createSandboxTestHarness({
        baseGlobal: { MessageChannel: InstrumentedChannel },
        modulesByPluginId: {
            "ext-fatal-close": {
                activate(ctx) {
                    ctx.signal.addEventListener("abort", () => {
                        crashSignalAborted = true;
                    });
                    throw new Error("Fatal init crash");
                },
            },
        },
    });
    const crashHandle = mountSandboxedPluginIframe(crashBox, {
        documentObject: doc,
        entrySource: "mock-crash",
        globalObject: crashHarness.globalObject,
        onIframeMounted: crashHarness.onSandboxIframeMounted,
        plugin: { id: "ext-fatal-close", name: "Fatal Close", origin: "external", permissions: [] },
        surface: "window",
    });
    try {
        await crashHandle.ready;
        await settleSandboxMessages(25);
        assert.equal(port2ClosedCount, 1, "fatal plugin error must close sandbox port2 deterministically");
        assert.equal(crashSignalAborted, true, "fatal plugin error must abort sandbox context.signal");
    } finally {
        await crashHandle.disposeAsync({ immediate: true });
    }

    // 3. Graceful disposeAsync unrefs activePort, and activateSandboxedExternalPlugin.dispose()
    //    force-finalizes handles even after a slot already entered graceful unmount.
    let registeredSettingsMount = null;
    const graceHarness = createSandboxTestHarness({
        baseGlobal: { MessageChannel: InstrumentedChannel },
        modulesByPluginId: {
            "ext-graceful": {
                activate() {
                    return { dispose() {} };
                },
            },
        },
    });
    const gracePlugin = {
        active: true,
        enabled: true,
        id: "ext-graceful",
        name: "Graceful",
        origin: "external",
        permissions: [],
        ui: { entry: "ui/index.js" },
        uiSlots: [{ id: "prefs", order: 10, region: "settings", title: "Prefs" }],
        version: "1.0.0",
    };
    const graceAbort = new AbortController();
    const graceDisposers = new Set();
    const activated = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: graceHarness.fetchPluginAssetText,
            globalObject: graceHarness.globalObject,
            on: () => () => {},
            onSandboxIframeMounted: graceHarness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([[gracePlugin.id, gracePlugin]]),
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, asset) => `stratomicon-plugin://localhost/${id}/${asset}`,
                },
                vaultSnapshot: { path: "/vault" },
            },
        },
        gracePlugin,
        () => ({
            isModalOpen: () => false,
            registerRibbonAction: () => () => {},
            registerSettingsSection: (spec) => {
                registeredSettingsMount = spec.mount;
                return () => {};
            },
            mountWindowSlot: () => () => {},
            registerTopBarStatusItem: () => () => {},
            spawnWindow: () => null,
        }),
        graceDisposers,
        graceAbort,
        () => !graceAbort.signal.aborted
    );
    const settingsBox = doc.createElement("div");
    doc.body.appendChild(settingsBox);
    const unmountSettings = registeredSettingsMount(settingsBox);
    const slotHandle = [...activated.handles][0];
    await slotHandle.ready;
    await settleSandboxMessages();

    // Start graceful unmount via slot cleanup, then immediately unload plugin.
    port1UnrefCount = 0;
    unmountSettings();
    assert.ok(port1UnrefCount >= 1, "graceful unmount must unref activePort so Node exits cleanly");
    activated.dispose();
    assert.equal(
        slotHandle.isDisposed(),
        true,
        "plugin dispose() must immediately finalize slot handles that already entered graceful unmount"
    );
    graceAbort.abort();
});

test("fetchUiKitStylesText waiter-refcounts shared AbortController so aborting one iframe preserves surviving callers", async () => {
    let fetchCalls = 0;
    let lastSignal = null;
    let resolveFetch = null;
    const mockFetch = (_url, init) => {
        fetchCalls += 1;
        lastSignal = init.signal;
        return new Promise((resolve, reject) => {
            init.signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true }
            );
            resolveFetch = () =>
                resolve({
                    headers: { get: () => null },
                    ok: true,
                    status: 200,
                    text: async () => ":root { --skit-ready: 1; }",
                });
        });
    };

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = fetchUiKitStylesText({
        baseHref: "http://127.0.0.1:3847/index.html",
        fetchImpl: mockFetch,
        signal: ac1.signal,
    });
    const p2 = fetchUiKitStylesText({
        baseHref: "http://127.0.0.1:3847/index.html",
        fetchImpl: mockFetch,
        signal: ac2.signal,
    });
    assert.equal(fetchCalls, 1, "concurrent callers must share one in-flight fetch");

    // Disposing caller 1 must NOT abort the underlying fetch while caller 2 is still waiting.
    ac1.abort();
    assert.equal(await p1, null);
    assert.equal(lastSignal.aborted, false, "shared fetch must stay alive while surviving waiter remains");

    resolveFetch();
    assert.equal(
        await p2,
        ":root { --skit-ready: 1; }",
        "surviving waiter must receive full stratomicon-ui.css text"
    );

    // Aborting ALL concurrent waiters MUST abort the underlying fetch and evict the inflight entry.
    const ac3 = new AbortController();
    const ac4 = new AbortController();
    const p3 = fetchUiKitStylesText({
        baseHref: "http://127.0.0.1:3847/other.html",
        fetchImpl: mockFetch,
        signal: ac3.signal,
    });
    const p4 = fetchUiKitStylesText({
        baseHref: "http://127.0.0.1:3847/other.html",
        fetchImpl: mockFetch,
        signal: ac4.signal,
    });
    assert.equal(fetchCalls, 2);
    ac3.abort();
    assert.equal(lastSignal.aborted, false);
    ac4.abort();
    assert.equal(lastSignal.aborted, true, "underlying fetch must abort once zero active waiters remain");
    assert.equal(await p3, null);
    assert.equal(await p4, null);
});

test("sandbox iframe updates vaultEpoch on initial vault:opened, routes state through sessionStateController, guards disabled restore, and awaits unmount saves", async () => {
    const doc = createMockDocument();
    const shellListeners = new Map();
    const emitShell = (topic, payload) => {
        for (const listener of [...(shellListeners.get(topic) ?? [])]) {
            listener(payload);
        }
    };
    const onShell = (topic, handler) => {
        if (!shellListeners.has(topic)) {
            shellListeners.set(topic, new Set());
        }
        shellListeners.get(topic).add(handler);
        return () => shellListeners.get(topic)?.delete(handler);
    };

    const writeOrder = [];
    let releaseSlowSave = null;
    let holdNextSave = false;
    const savedRecords = [];
    const clearedRecords = [];
    const hostState = {
        activeVaultEpoch: 1,
        disposed: false,
        loadedPlugins: new Map(),
        openingVaultPath: null,
        pluginDescriptors: new Map(),
        restoreWorkspaceState: true,
        transport: {
            kind: "tauri",
            async getWorkspaceState() {
                return { enabled: true, plugins: { "ext-state": { data: { restored: 7 }, version: 1 } }, shell: null };
            },
            async pluginClearWorkspaceState(pluginId, expectedVaultEpoch) {
                writeOrder.push(`clear:${pluginId}`);
                clearedRecords.push({ expectedVaultEpoch, pluginId });
                return { saved: true };
            },
            async pluginGetWorkspaceState() {
                return { data: { restored: 7 }, version: 1 };
            },
            async pluginSaveWorkspaceState(pluginId, version, data, expectedVaultEpoch) {
                writeOrder.push(`save-start:${pluginId}`);
                savedRecords.push({ data, expectedVaultEpoch, pluginId, version });
                if (holdNextSave) {
                    holdNextSave = false;
                    await new Promise((resolve) => {
                        releaseSlowSave = resolve;
                    });
                }
                writeOrder.push(`save-end:${pluginId}`);
                return { saved: true };
            },
            resolvePluginAssetUrl: (id, asset) => `stratomicon-plugin://localhost/${id}/${asset}`,
            async saveWorkspaceStateBatch() {
                return { saved: true };
            },
        },
        vaultSnapshot: null,
    };

    const sessionStateController = createShellSessionStateController({
        debounceMs: 5,
        emit: emitShell,
        ensureDefaultWindowOpen: () => {},
        reconcileShellView: () => {},
        settingsController: { setRestoreWorkspaceState() {} },
        state: hostState,
        workspaceStore: {
            getAllWindows: () => [{ windowId: "w1" }],
            hydrateState: () => true,
            resetToEmpty: () => {},
            serializeState: () => ({ activeWorkspaceId: 1, windows: [], workspaces: {} }),
        },
    });

    const plugin = {
        active: true,
        enabled: true,
        id: "ext-state",
        name: "External State",
        origin: "external",
        permissions: [],
        status: "active",
        ui: { entry: "ui/index.js" },
        uiSlots: [{ id: "main", region: "window", title: "State" }],
        version: "1.0.0",
    };
    hostState.pluginDescriptors.set(plugin.id, plugin);

    let capturedCtx = null;
    let autoRestoreCalls = 0;
    let resetCalls = 0;
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-state": {
                activate(ctx) {
                    capturedCtx = ctx;
                    ctx.shell.mountWindowSlot("main", () => () => {});
                    return { dispose() {} };
                },
            },
        },
    });

    let registeredWindowMount = null;
    const abortController = new AbortController();
    const disposers = new Set();
    const activated = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: harness.fetchPluginAssetText,
            globalObject: harness.globalObject,
            on: onShell,
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            sessionStateController,
            state: hostState,
        },
        plugin,
        () => ({
            isModalOpen: () => false,
            registerRibbonAction: () => () => {},
            registerSettingsSection: () => () => {},
            mountWindowSlot: (_slotId, mountOrOptions) => {
                registeredWindowMount =
                    typeof mountOrOptions === "function" ? mountOrOptions : mountOrOptions.mount;
                return () => {};
            },
            registerTopBarStatusItem: () => () => {},
            spawnWindow: () => null,
        }),
        disposers,
        abortController,
        () => !abortController.signal.aborted
    );

    const mountContainer = doc.createElement("div");
    doc.body.appendChild(mountContainer);
    try {
        const unmountWindow = registeredWindowMount({
            container: mountContainer,
            windowId: "win-ext-1",
            windowShell: {
                close: () => {},
                focus: () => {},
                getMetrics: () => ({ height: 400, width: 600 }),
                setDirty: () => {},
                setHeaderBadge: () => {},
                setTitle: () => {},
            },
            workspaceId: 1,
        });
        const slotHandle = [...activated.handles][0];
        await slotHandle.ready;
        await settleSandboxMessages();

        // 1. Mounted early before vault:opened -> initial epoch is 1; vault:opened bumps activeVaultEpoch to 5 and pushes vault:epoch!
        assert.equal(capturedCtx.shell.getVaultEpoch(), 1);
        hostState.activeVaultEpoch = 5;
        hostState.vaultSnapshot = { entities: [], files: [], folders: [], stats: null, vaultPath: "/vault-live" };
        await sessionStateController.prepareForOpenVault();
        emitShell("vault:opened", hostState.vaultSnapshot);
        await sessionStateController.restoreAllPendingPlugins();
        await settleSandboxMessages();
        assert.equal(
            capturedCtx.shell.getVaultEpoch(),
            5,
            "early-mounted external iframe must receive updated vaultEpoch via vault:epoch push on initial vault:opened"
        );

        // 2. state.save / state.load / state.clear route through sessionStateController and keep cachedSnapshot coherent.
        assert.equal(await capturedCtx.state.save({ count: 42 }, { version: 2 }), true);
        assert.equal(savedRecords.at(-1).expectedVaultEpoch, 5);
        const loadedAfterSave = await capturedCtx.state.load();
        assert.deepEqual(
            loadedAfterSave?.data,
            { count: 42 },
            "state.save through sessionStateController must update cachedSnapshot immediately"
        );
        assert.equal(await capturedCtx.state.clear(), true);
        assert.equal(
            await capturedCtx.state.load(),
            null,
            "state.clear through sessionStateController must evict plugin entry from cachedSnapshot"
        );

        // 3. Guard markDirty, flushDirtyStateProviders, and registerProvider autoRestore when restore_workspace_state is false!
        sessionStateController.setEnabled(false);
        await settleSandboxMessages();
        assert.equal(capturedCtx.state.isEnabled(), false);
        const savesBeforeDisabled = savedRecords.length;
        capturedCtx.state.registerProvider({
            autoRestore: true,
            capture: () => ({ shouldNotSave: true }),
            resetToDefault() {
                resetCalls += 1;
            },
            restore() {
                autoRestoreCalls += 1;
            },
            version: 1,
        });
        capturedCtx.state.markDirty();
        await new Promise((resolve) => setTimeout(resolve, 180));
        await settleSandboxMessages();
        assert.equal(autoRestoreCalls, 0, "registerProvider autoRestore must not run when restore_workspace_state is false");
        assert.equal(savedRecords.length, savesBeforeDisabled, "markDirty must not save when restore_workspace_state is false");

        // 4. Re-enable restore_workspace_state -> session-state:flush flushes external providers, session-state:reset invokes resetToDefault!
        sessionStateController.setEnabled(true);
        await settleSandboxMessages();
        await sessionStateController.captureAndFlushAll();
        await waitForSandboxCondition(() => savedRecords.length === savesBeforeDisabled + 1);
        assert.equal(
            savedRecords.length,
            savesBeforeDisabled + 1,
            "captureAndFlushAll / session-state:flush must flush external sandbox providers"
        );
        await sessionStateController.resetSavedState();
        await waitForSandboxCondition(() => resetCalls === 1);
        assert.equal(resetCalls, 1, "resetSavedState must invoke resetToDefault on external sandbox providers");

        // 5. disposeAsync() must await pending handleUnmountStateSave promises (bounded by unmountTimeoutMs) before resolving!
        holdNextSave = true;
        capturedCtx.state.markDirty();
        let unmountResolved = false;
        const unmountPromise = unmountWindow().then(() => {
            unmountResolved = true;
        });
        await waitForSandboxCondition(() => typeof releaseSlowSave === "function");
        assert.equal(typeof releaseSlowSave, "function", "unmount state.save must be in flight");
        assert.equal(
            unmountResolved,
            false,
            "disposeAsync() must wait for pending handleUnmountStateSave before resolving"
        );
        releaseSlowSave();
        await unmountPromise;
        assert.equal(unmountResolved, true);
        assert.equal(writeOrder.at(-1), "save-end:ext-state");

        // 6. getVaultEpoch() returns live updated epoch when vault:opened completes before handshake.
        let dynamicEpoch = 2;
        const earlyContainer = doc.createElement("div");
        doc.body.appendChild(earlyContainer);
        let earlyCtx = null;
        const earlyHarness = createSandboxTestHarness({
            modulesByPluginId: {
                "ext-live-epoch": {
                    activate(ctx) {
                        earlyCtx = ctx;
                        return { dispose() {} };
                    },
                },
            },
        });
        let resolveEntryFetch = null;
        const earlyHandle = mountSandboxedPluginIframe(earlyContainer, {
            documentObject: doc,
            entryPath: "ui/index.js",
            fetchAssetText: () =>
                new Promise((resolve) => {
                    resolveEntryFetch = () => resolve("export function activate() {}");
                }),
            getVaultEpoch: () => dynamicEpoch,
            globalObject: earlyHarness.globalObject,
            onIframeMounted: earlyHarness.onSandboxIframeMounted,
            plugin: { id: "ext-live-epoch", origin: "external", permissions: [] },
            surface: "window",
            transport: {
                kind: "tauri",
                resolvePluginAssetUrl: (id, asset) => `stratomicon-plugin://localhost/${id}/${asset}`,
            },
            vaultEpoch: 1,
        });
        try {
            dynamicEpoch = 9;
            resolveEntryFetch();
            await earlyHandle.ready;
            await settleSandboxMessages();
            assert.equal(
                earlyCtx.shell.getVaultEpoch(),
                9,
                "buildInitPayload must read live getVaultEpoch() instead of stale initial vaultEpoch"
            );
        } finally {
            earlyHandle.dispose({ immediate: true });
        }
    } finally {
        releaseSlowSave?.();
        activated.dispose();
        sessionStateController.dispose();
        abortController.abort();
    }
});

test("sandbox bootstrap STRAT-UI 1.0.0 parity: listRow aria-disabled, showPopover close arg & sync close, fallback prompt/confirm focus+validate+selectStem, and case-insensitive attrs", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let capturedContext = null;
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-ui-parity": {
                activate(ctx) {
                    capturedContext = ctx;
                    return { dispose() {} };
                },
            },
        },
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-ui-parity",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-ui-parity", name: "UI Parity", origin: "external", permissions: [] },
        shellApi: null,
        slotId: "main",
        surface: "window",
        transport: { kind: "tauri" },
        vaultEpoch: 1,
    });
    let overlaySvc = null;
    try {
        await handle.ready;
        await settleSandboxMessages();

        const ui = capturedContext.ui;
        const iframeDoc = harness.frames[0].frameDocument;

        // 1. createListRow disabled sets aria-disabled="true" AND case-insensitive attrs cannot clobber required attrs.
        const disabledRow = ui.components.createListRow(iframeDoc, {
            attrs: {
                "ARIA-DISABLED": "false",
                "ARIA-SELECTED": "true",
                "DATA-SELECTED": "true",
                ROLE: "presentation",
                "data-safe": "ok",
            },
            disabled: true,
            selected: false,
            title: "Locked item",
        });
        assert.equal(disabledRow.getAttribute("aria-disabled"), "true");
        assert.equal(disabledRow.getAttribute("aria-selected"), "false");
        assert.equal(disabledRow.getAttribute("data-selected"), "false");
        assert.equal(disabledRow.getAttribute("role"), "option");
        assert.equal(disabledRow.getAttribute("ROLE"), null);
        assert.equal(disabledRow.getAttribute("ARIA-DISABLED"), null);
        assert.equal(disabledRow.getAttribute("data-safe"), "ok");

        const safeButton = ui.components.createButton(iframeDoc, {
            ariaLabel: "Apply",
            attrs: { "ARIA-LABEL": "Spoofed", "ARIA-PRESSED": "true", "data-ok": "1" },
            label: "Apply",
            pressed: false,
        });
        assert.equal(safeButton.getAttribute("aria-label"), "Apply");
        assert.equal(safeButton.getAttribute("ARIA-LABEL"), null);
        assert.equal(safeButton.getAttribute("aria-pressed"), "false");
        assert.equal(safeButton.getAttribute("ARIA-PRESSED"), null);
        assert.equal(safeButton.getAttribute("data-ok"), "1");

        // 2. showPopover passes close as 2nd arg and handles synchronous close() during mount cleanly.
        overlaySvc = ui.overlays.createOverlayService({ documentObject: iframeDoc, shell: null });
        const anchor = iframeDoc.createElement("button");
        iframeDoc.body.appendChild(anchor);
        let syncMountCleanupCalls = 0;
        let receivedCloseArg = null;
        overlaySvc.showPopover({
            anchor,
            mount(_popover, close) {
                receivedCloseArg = close;
                close();
                return () => {
                    syncMountCleanupCalls += 1;
                };
            },
        });
        assert.equal(typeof receivedCloseArg, "function", "showPopover must pass close callback as 2nd mount arg");
        assert.equal(syncMountCleanupCalls, 1, "synchronous close() during mount must run returned cleanup");
        assert.equal(overlaySvc.isPopoverOpen(), false, "synchronous close() must not leave popover open");
        assert.equal(iframeDoc.body.querySelector(".skit-popover") === null, true);

        // 3. Fallback confirm focuses confirmButton.
        const confirmPromise = overlaySvc.confirm({ body: "Proceed?", title: "Confirm action" });
        const confirmBtn = iframeDoc.body.querySelector('[data-skit-dialog-confirm="true"]');
        assert.ok(confirmBtn);
        assert.ok(iframeDoc.activeElement === confirmBtn, "fallback confirm must focus confirmButton");
        confirmBtn.click();
        assert.equal(await confirmPromise, true);

        // 4. Fallback prompt focuses input, honors selectStem, trims value, and enforces spec.validate.
        let selectionArgs = null;
        const origCreateElement = iframeDoc.createElement.bind(iframeDoc);
        iframeDoc.createElement = (tagName) => {
            const node = origCreateElement(tagName);
            if (String(tagName).toLowerCase() === "input") {
                node.setSelectionRange = (start, end) => {
                    selectionArgs = [start, end];
                };
            }
            return node;
        };
        const promptPromise = overlaySvc.prompt({
            defaultValue: "meeting-notes.nom",
            selectStem: true,
            title: "Rename note",
            validate: (val) => (val.length < 3 ? "Too short." : null),
        });
        iframeDoc.createElement = origCreateElement;
        const promptInput = iframeDoc.body.querySelector('[data-skit-prompt-input="true"]');
        const promptConfirmBtn = iframeDoc.body.querySelector('[data-skit-dialog-confirm="true"]');
        assert.ok(promptInput);
        assert.ok(iframeDoc.activeElement === promptInput, "fallback prompt must focus input");
        assert.deepEqual(selectionArgs, [0, 13], "fallback prompt must select stem before extension dot");

        // Invalid input keeps modal open and shows error node.
        promptInput.value = "  a ";
        promptConfirmBtn.click();
        assert.equal(overlaySvc.isModalOpen(), true, "invalid prompt submission must keep dialog open");
        const errNode = iframeDoc.body.querySelector(".skit-dialog-error");
        assert.ok(errNode && errNode.hidden === false && errNode.textContent === "Too short.");

        // Valid input resolves trimmed value.
        promptInput.value = "  roadmap.nom  ";
        promptConfirmBtn.click();
        assert.equal(await promptPromise, "roadmap.nom", "fallback prompt must trim submitted value");
    } finally {
        overlaySvc?.dispose();
        handle.dispose({ immediate: true });
    }
});

test("sandbox parity: onBeforeClose, onExternalFileDrop, declarative setHeaderActions, icon/subtitle, drawer keep-alive/persistence, shortcuts, custom events, and ui.pointerDrag", async () => {
    const doc = createMockDocument();
    const winContainer = doc.createElement("div");
    const settingsContainer = doc.createElement("div");
    doc.body.appendChild(winContainer);
    doc.body.appendChild(settingsContainer);

    const observed = {
        beforeCloseAllowed: false,
        customEvents: [],
        drawerPatches: [],
        drops: [],
        headerActionClicks: [],
        headerActionsRendered: [],
        icons: [],
        openedEntities: [],
        openedVaultFiles: [],
        shortcuts: [],
        subtitles: [],
    };
    let capturedWindowCtx = null;
    let capturedSettingsCtx = null;
    let drawerViewMountCounts = { alpha: 0, beta: 0 };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-parity": {
                activate(ctx) {
                    ctx.shell.on("custom:ping", (payload) => {
                        observed.customEvents.push({ payload, slot: ctx.pluginId });
                    });
                    ctx.shell.mountWindowSlot("ext-parity:main", {
                        mount(windowContext) {
                            capturedWindowCtx = { ctx, windowContext };
                            const ws = windowContext.windowShell;
                            ws.setIcon("documents");
                            ws.setSubtitle("folder/demo.nom");
                            ws.onBeforeClose(() => observed.beforeCloseAllowed);
                            ws.onExternalFileDrop((drop) => observed.drops.push(drop));
                            ws.setHeaderActions([
                                {
                                    icon: "refresh",
                                    id: "reload",
                                    label: "Reload",
                                    onClick: () => observed.headerActionClicks.push("reload"),
                                },
                            ]);
                            ws.registerDrawerView("left", {
                                default: true,
                                icon: "folder",
                                id: "alpha",
                                mount(pane) {
                                    drawerViewMountCounts.alpha += 1;
                                    const el = ctx.documentObject.createElement("div");
                                    el.textContent = "Alpha";
                                    pane.appendChild(el);
                                },
                                title: "Alpha",
                            });
                            ws.registerDrawerView("left", {
                                icon: "search",
                                id: "beta",
                                mount(pane) {
                                    drawerViewMountCounts.beta += 1;
                                    const el = ctx.documentObject.createElement("div");
                                    el.textContent = "Beta";
                                    pane.appendChild(el);
                                },
                                title: "Beta",
                            });
                        },
                        onOpenEntity(payload) {
                            observed.openedEntities.push(payload);
                        },
                        onOpenVaultFile(payload) {
                            observed.openedVaultFiles.push(payload);
                        },
                    });
                    ctx.shell.registerSettingsSection({
                        id: "prefs",
                        mount() {
                            capturedSettingsCtx = ctx;
                        },
                    });
                    return { dispose() {} };
                },
            },
        },
    });

    const plugin = {
        id: "ext-parity",
        name: "External Parity",
        origin: "external",
        permissions: ["file:read"],
        ui: { entry: "ui/index.js" },
        uiSlots: [
            {
                capabilities: ["nom_entity_host", "vault_file_host"],
                default: false,
                icon: "plug",
                id: "main",
                order: 10,
                placement: "top",
                region: "window",
                title: "Parity",
                windowMode: "multi",
            },
            {
                id: "prefs",
                order: 20,
                region: "settings",
                title: "Parity prefs",
            },
        ],
    };

    /** @type {Record<string, any>} */
    let registeredWindowType = null;
    /** @type {Record<string, any>} */
    let registeredSettingsSection = null;
    /** @type {Array<() => Promise<boolean> | boolean>} */
    const hostBeforeCloseGuards = [];
    /** @type {Array<(event: any) => void>} */
    const hostExternalDropHandlers = [];

    const hostWindowShell = {
        close() {},
        focus() {},
        getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 900 }),
        onBeforeClose(guard) {
            hostBeforeCloseGuards.push(guard);
            return () => {
                const idx = hostBeforeCloseGuards.indexOf(guard);
                if (idx >= 0) {
                    hostBeforeCloseGuards.splice(idx, 1);
                }
            };
        },
        onExternalFileDrop(handler) {
            hostExternalDropHandlers.push(handler);
            return () => {
                const idx = hostExternalDropHandlers.indexOf(handler);
                if (idx >= 0) {
                    hostExternalDropHandlers.splice(idx, 1);
                }
            };
        },
        setDirty() {},
        setExternalDrawerMirror() {},
        setHeaderActions(elements) {
            observed.headerActionsRendered = elements;
        },
        setHeaderBadge() {},
        setIcon(iconName) {
            observed.icons.push(iconName);
        },
        setSubtitle(text) {
            observed.subtitles.push(text);
        },
        setTitle() {},
    };

    const shellListeners = new Map();
    const registrationDisposers = new Set();
    const abortController = new AbortController();
    const activated = activateSandboxedExternalPlugin(
        {
            dispatchSandboxShortcut: (shortcut) => observed.shortcuts.push(shortcut),
            documentObject: doc,
            fetchPluginAssetText: async () => "export function activate() {}",
            getFocusedPluginId: () => "ext-parity",
            getWindowShell: () => hostWindowShell,
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            on: (topic, handler) => {
                if (!shellListeners.has(topic)) {
                    shellListeners.set(topic, new Set());
                }
                shellListeners.get(topic).add(handler);
                return () => shellListeners.get(topic).delete(handler);
            },
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 3,
                disposed: false,
                pluginDescriptors: new Map([["ext-parity", plugin]]),
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, asset) => `stratomicon-plugin://localhost/${id}/${asset}`,
                },
                vaultSnapshot: { fileCount: 4, vaultName: "Demo", vaultPath: "/demo" },
            },
            workspaceStore: {
                getWindow: () => ({
                    drawerState: {
                        activeBottomViewId: null,
                        activeLeftViewId: "alpha",
                        activeRightViewId: null,
                        bottomHeightPx: 156,
                        bottomOpen: false,
                        leftOpen: true,
                        leftWidthPx: 250,
                        rightOpen: false,
                        rightWidthPx: 232,
                    },
                }),
                updateWindowDrawerState: (_windowId, patch) => observed.drawerPatches.push(patch),
            },
        },
        plugin,
        () => ({
            emit() {},
            getVaultSnapshot: () => ({ fileCount: 4, vaultName: "Demo", vaultPath: "/demo" }),
            openEntity: () => true,
            openVaultFile: () => true,
            mountWindowSlot(_slotId, mountOrOptions) {
                registeredWindowType =
                    typeof mountOrOptions === "function"
                        ? { mount: mountOrOptions }
                        : mountOrOptions;
                return () => {};
            },
            registerSettingsSection(spec) {
                registeredSettingsSection = spec;
                return () => {};
            },
        }),
        registrationDisposers,
        abortController,
        () => true
    );

    try {
        assert.ok(registeredWindowType && registeredSettingsSection);
        const unmountWindow = registeredWindowType.mount({
            container: winContainer,
            launchParams: { initialFilter: "urgent" },
            restoredState: { scrollTop: 90 },
            signal: abortController.signal,
            windowId: "win-ext-1",
            windowShell: hostWindowShell,
            workspaceId: 1,
        });
        const unmountSettings = registeredSettingsSection.mount(settingsContainer);
        await settleSandboxMessages(20);

        // 1. launchParams, restoredState, setIcon, setSubtitle, declarative setHeaderActions.
        assert.deepEqual(capturedWindowCtx.windowContext.launchParams, { initialFilter: "urgent" });
        assert.deepEqual(capturedWindowCtx.windowContext.restoredState, { scrollTop: 90 });
        assert.deepEqual(observed.icons, ["documents"]);
        assert.deepEqual(observed.subtitles, ["folder/demo.nom"]);
        assert.equal(observed.headerActionsRendered.length, 1);
        observed.headerActionsRendered[0].click();
        await settleSandboxMessages();
        assert.deepEqual(observed.headerActionClicks, ["reload"]);

        // 2. onBeforeClose async round-trip blocks when guard returns false and allows when true.
        assert.equal(hostBeforeCloseGuards.length, 1);
        assert.equal(await hostBeforeCloseGuards[0](), false);
        observed.beforeCloseAllowed = true;
        assert.equal(await hostBeforeCloseGuards[0](), true);

        // 3. onExternalFileDrop and onOpenEntity / onOpenVaultFile routing.
        hostExternalDropHandlers[0]({ paths: ["/vault/a.png"], windowId: "win-ext-1" });
        registeredWindowType.onOpenEntity({
            blockId: "b1",
            entityId: "Entity0001",
            newWindow: false,
            windowId: "win-ext-1",
        });
        registeredWindowType.onOpenVaultFile({
            newWindow: false,
            relativePath: "assets/photo.png",
            windowId: "win-ext-1",
        });
        await settleSandboxMessages();
        assert.deepEqual(observed.drops, [{ paths: ["/vault/a.png"], windowId: "win-ext-1" }]);
        assert.equal(observed.openedEntities[0].entityId, "Entity0001");
        assert.equal(observed.openedVaultFiles[0].relativePath, "assets/photo.png");

        // 4. Drawer keep-alive (switching alpha -> beta -> alpha mounts each once) + drawer persistence.
        assert.equal(drawerViewMountCounts.alpha, 1);
        capturedWindowCtx.windowContext.windowShell.activateDrawerView("left", "beta");
        capturedWindowCtx.windowContext.windowShell.activateDrawerView("left", "alpha");
        await settleSandboxMessages();
        assert.deepEqual(drawerViewMountCounts, { alpha: 1, beta: 1 });
        assert.ok(
            observed.drawerPatches.some((patch) => patch.activeLeftViewId === "beta"),
            "external drawer tab changes must persist via workspaceStore.updateWindowDrawerState"
        );

        // 5. Same-plugin cross-iframe custom shell.emit relay (settings -> window).
        await capturedSettingsCtx.shell.emit("custom:ping", { ok: true });
        await settleSandboxMessages();
        assert.equal(observed.customEvents.length >= 2, true);

        // 6. Alt+ shortcut forwarding from focused iframe to host.
        const winIframe = winContainer.querySelector("iframe");
        doc.activeElement = winIframe;
        const winFrameDoc = harness.frames[0].frameDocument;
        winFrameDoc.dispatchEvent({
            altKey: true,
            code: "KeyP",
            ctrlKey: false,
            defaultPrevented: false,
            isComposing: false,
            key: "p",
            metaKey: false,
            preventDefault() {},
            shiftKey: false,
            type: "keydown",
        });
        await settleSandboxMessages();
        assert.equal(observed.shortcuts.length, 1);
        assert.equal(observed.shortcuts[0].key, "p");
        assert.equal(observed.shortcuts[0].altKey, true);

        // 7. context.ui.pointerDrag is exposed and frozen inside sandboxed iframes.
        assert.equal(Object.isFrozen(capturedWindowCtx.ctx.ui.pointerDrag), true);
        assert.equal(
            typeof capturedWindowCtx.ctx.ui.pointerDrag.createPointerDragController,
            "function"
        );
        assert.equal("splitWorkspace" in capturedWindowCtx.ctx.ui, false);

        // 8. shell.getVaultSnapshot works over RPC when file:read is granted.
        const snap = await capturedWindowCtx.ctx.shell.getVaultSnapshot();
        assert.deepEqual(snap, { fileCount: 4, vaultName: "Demo", vaultPath: "/demo" });

        await unmountWindow();
        unmountSettings();
    } finally {
        activated.dispose();
        abortController.abort();
    }
});

test("sandbox iframe context.log supports batch, withContext, scalar normalization, and blocks Core-only log inspection over RPC", async () => {
    const batchCalls = [];
    const eventCalls = [];
    const plugin = {
        approvedHostPermissions: [],
        id: "ext-log-test",
        name: "Ext Log Test",
        origin: "external",
        permissions: ["log:read", "log:manage"],
    };
    const rawTransport = {
        kind: "tauri",
        async pluginGetLogs() {
            throw new Error("must never reach raw pluginGetLogs");
        },
        async pluginGetLogsSince() {
            throw new Error("must never reach raw pluginGetLogsSince");
        },
        async pluginListLogFiles() {
            throw new Error("must never reach raw pluginListLogFiles");
        },
        async pluginLogBatch(pluginId, entries) {
            batchCalls.push({ entries, pluginId });
            return { droppedCount: 0, recordedCount: entries.length };
        },
        async pluginLogEvent(pluginId, level, event, fields, message) {
            eventCalls.push({ event, fields, level, message, pluginId });
            return { recorded: true };
        },
    };
    const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
    const { createPluginLogApi } = await import("../../frontend/plugin-host/helpers.js");
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);

    const dispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        isCurrentEpoch: () => true,
        isPluginActive: () => true,
        plugin,
        scopedSettings: createScopedPluginSettingsApi(scopedTransport, plugin),
        scopedLog,
        scopedTransport,
    });

    const batchResponse = await dispatcher.handleRequest({
        id: 1,
        method: "log.batch",
        params: {
            entries: [
                {
                    event: "sandbox.init",
                    fields: { count: 3, ok: true },
                    level: "info",
                    message: "ready",
                },
            ],
        },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(batchResponse.ok, true);
    assert.deepEqual(batchResponse.result, { droppedCount: 0, recordedCount: 1 });
    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0].pluginId, "ext-log-test");
    assert.deepEqual(batchCalls[0].entries[0].fields, { count: "3", ok: "true" });

    // Non-array entries must fail validation cleanly.
    const invalidBatch = await dispatcher.handleRequest({
        id: 2,
        method: "log.batch",
        params: { entries: "not-an-array" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(invalidBatch.ok, false);
    assert.equal(invalidBatch.error.code, "invalid_params");

    // External iframe attempting Core-only log commands over transport.call must fail with origin_mismatch.
    for (const command of ["plugin_get_logs_since", "plugin_list_log_files", "plugin_get_lock_telemetry"]) {
        const denied = await dispatcher.handleRequest({
            id: `denied-${command}`,
            method: "transport.call",
            params: { args: {}, command },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(denied.ok, false);
        assert.equal(denied.error.code, "origin_mismatch");
    }

    // Verify sandbox bootstrap exposes trace + batch + withContext inside the isolated iframe script.
    const bootstrapDoc = buildSandboxFrameDocument();
    assert.ok(bootstrapDoc.scriptSource.includes("trace:"));
    assert.ok(bootstrapDoc.scriptSource.includes("withContext:"));
    assert.ok(bootstrapDoc.scriptSource.includes('"log.batch"'));
    assert.equal(eventCalls.length, 0);
});

test("sandbox context.ui.components mirrors createTabs, createProgressBar, and createVirtualList cleanly inside isolated iframes", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    // Ensure concatenated toString() bootstrap parses cleanly under strict JS in an isolated script.
    const compiledBootstrap = new vm.Script(buildSandboxFrameDocument().scriptSource);
    assert.ok(compiledBootstrap, "sandbox bootstrap script must compile with zero syntax errors");

    let captured = null;
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-uikit-additions": {
                activate(ctx) {
                    const frameDoc = ctx.documentObject;
                    const tabEvents = [];
                    const tabs = ctx.ui.components.createTabs(frameDoc, {
                        activeId: "a",
                        ariaLabel: "Sandbox tabs",
                        onChange: (id) => tabEvents.push(id),
                        tabs: [
                            { badge: "2", id: "a", label: "Tab A" },
                            { disabled: true, id: "b", label: "Tab B" },
                            { id: "c", label: "Tab C" },
                        ],
                        variant: "segmented",
                    });
                    const progress = ctx.ui.components.createProgressBar({
                        label: "Sync",
                        max: 50,
                        tone: "warn",
                        value: 25,
                    });
                    const vlistItems = Array.from({ length: 10_000 }, (_, i) => `Row ${i}`);
                    const vlist = ctx.ui.components.createVirtualList(frameDoc, {
                        ariaLabel: "Sandbox list",
                        emptyState: "<b>Empty</b>",
                        itemHeight: 32,
                        items: vlistItems,
                        overscan: 3,
                        renderItem: (item, index) => {
                            const row = frameDoc.createElement("div");
                            row.setAttribute("data-idx", String(index));
                            row.textContent = item;
                            return row;
                        },
                    });
                    vlist.root.clientHeight = 320;
                    frameDoc.body.append(tabs.root, progress.root, vlist.root);
                    vlist.refresh();
                    captured = { frameDoc, progress, tabEvents, tabs, ui: ctx.ui, vlist };
                    return {
                        dispose() {
                            tabs.dispose();
                            vlist.dispose();
                        },
                    };
                },
            },
        },
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "uikit-additions",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-uikit-additions", name: "UI Kit Additions", origin: "external", permissions: [] },
        surface: "window",
    });

    try {
        await handle.ready;
        await settleSandboxMessages();
        assert.ok(captured, "sandbox plugin must initialize and build UI kit widgets");
        assert.equal(captured.ui.version, "1.0.0");
        assert.equal(Object.isFrozen(captured.ui.components), true);

        // Tabs parity: segmented class, ARIA, roving ArrowRight skipping disabled tab.
        assert.equal(captured.tabs.root.getAttribute("role"), "tablist");
        assert.equal(captured.tabs.root.classList.contains("skit-tabs-segmented"), true);
        const tabButtons = captured.tabs.root.querySelectorAll('[role="tab"]');
        tabButtons[0].dispatchEvent({ key: "ArrowRight", preventDefault() {}, type: "keydown" });
        assert.equal(captured.tabs.getActiveId(), "c");
        assert.deepEqual(captured.tabEvents, ["c"]);
        captured.tabs.setActiveId("a");
        assert.equal(captured.tabs.getActiveId(), "a");

        // ProgressBar parity: determinate, clamping, indeterminate, tones, label.
        const track = captured.progress.root.querySelector('[role="progressbar"]');
        const fill = captured.progress.root.querySelector(".skit-progress-fill");
        assert.equal(track.getAttribute("aria-valuenow"), "25");
        assert.equal(fill.style.transform, "scaleX(0.5)");
        captured.progress.setValue(null);
        assert.equal(track.getAttribute("aria-valuenow"), null);
        assert.equal(fill.classList.contains("skit-progress-indeterminate"), true);
        captured.progress.setTone("success");
        assert.equal(captured.progress.root.classList.contains("skit-progress-success"), true);
        captured.progress.setLabel("Done");
        assert.equal(captured.progress.root.querySelector(".skit-progress-label").textContent, "Done");

        // VirtualList parity: windowed rendering over 10k items, scrollToIndex, emptyState XSS safety.
        const spacer = captured.vlist.root.querySelector(".skit-virtual-list-spacer");
        const viewport = captured.vlist.root.querySelector(".skit-virtual-list-items");
        assert.equal(spacer.style.height, "320000px");
        assert.equal(viewport.children.length, 13);
        captured.vlist.scrollToIndex(200);
        assert.equal(captured.vlist.root.scrollTop, 6400);
        assert.equal(captured.vlist.getVisibleRange().startIndex, 197);
        assert.equal(viewport.style.transform, "translateY(6304px)");
        captured.vlist.setItems([]);
        const empty = captured.vlist.root.querySelector(".skit-virtual-list-empty");
        assert.equal(empty.hidden, false);
        assert.equal(empty.textContent, "<b>Empty</b>");
        assert.equal(empty.querySelector("b") === null, true);
    } finally {
        await handle.disposeAsync();
    }
});

test("sandbox crash-card Retry plugin button and handle.retry() recover in-place while honoring disposal, active-plugin, and epoch guards", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let activateCount = 0;
    let recoveredMessage = "";
    let isPluginActiveFlag = true;
    let isCurrentEpochFlag = true;
    const replacedIframes = [];

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-flaky": {
                async activate(ctx) {
                    activateCount += 1;
                    if (activateCount === 1) {
                        throw new Error("Transient startup failure");
                    }
                    const node = ctx.documentObject.createElement("div");
                    node.textContent = `Recovered attempt #${activateCount}`;
                    ctx.documentObject.getElementById("plugin-root").appendChild(node);
                    ctx.shell.on("custom:ping", (payload) => {
                        recoveredMessage = String(payload?.text ?? "");
                    });
                    return { dispose() {} };
                },
            },
        },
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "flaky-src",
        globalObject: harness.globalObject,
        isCurrentEpoch: () => isCurrentEpochFlag,
        isPluginActive: () => isPluginActiveFlag,
        onIframeMounted: harness.onSandboxIframeMounted,
        onIframeReplaced: (nextIframe) => replacedIframes.push(nextIframe),
        plugin: { id: "ext-flaky", name: "Flaky Plugin", origin: "external", permissions: [] },
        surface: "window",
    });

    try {
        await handle.ready;
        await waitForSandboxCondition(
            () => container.querySelector('[data-role="plugin-sandbox-error"]') !== null,
            { label: "fatal crash error card render", timeoutMs: 2000 }
        );
        await settleSandboxMessages();

        // Attempt 1 crashed: error card with safe Retry plugin button rendered in-place.
        const errorCard = container.querySelector('[data-role="plugin-sandbox-error"]');
        assert.ok(errorCard, "fatal crash must render error card");
        assert.equal(container.querySelector("iframe") === null, true);
        const retryButton = errorCard.querySelector('[data-action="retry-sandbox-plugin"]');
        assert.ok(retryButton, "error card must render Retry plugin button");
        assert.equal(retryButton.textContent, "Retry plugin");
        assert.equal(retryButton.classList.contains("btn"), true);
        assert.equal(retryButton.classList.contains("btn-primary"), true);
        assert.equal(retryButton.classList.contains("btn-xs"), true);

        const initialIframe = handle.element;

        // Clicking Retry plugin tears down error card and mounts a fresh iframe in-place.
        retryButton.click();
        assert.equal(await handle.ready, true);
        await waitForSandboxCondition(
            () => container.querySelector('[data-role="plugin-sandbox-error"]') === null,
            { label: "retry error card removal", timeoutMs: 2000 }
        );
        await settleSandboxMessages();

        assert.equal(container.querySelector('[data-role="plugin-sandbox-error"]') === null, true);
        const recoveredIframe = container.querySelector("iframe");
        assert.ok(recoveredIframe, "retry must mount a fresh sandbox iframe in the same container");
        assert.equal(recoveredIframe !== initialIframe, true, "retry must create a fresh iframe element");
        assert.equal(handle.element === recoveredIframe, true, "handle.element must reflect the new iframe");
        assert.equal(replacedIframes.length, 1);
        assert.equal(replacedIframes[0] === recoveredIframe, true);
        assert.equal(handle.isInitialized, true);
        assert.equal(activateCount, 2);
        assert.equal(harness.hostListenerCount("message"), 0, "retry must not leak handshake listeners");
        assert.equal(
            harness.frames[1].frameDocument.getElementById("plugin-root").textContent,
            "Recovered attempt #2"
        );

        // Recovered channel receives host events normally.
        assert.equal(handle.sendEvent("plugin:custom-event", { eventName: "custom:ping", payload: { text: "ok" } }), true);
        await settleSandboxMessages();
        assert.equal(recoveredMessage, "ok");

        // Guard: inactive plugin blocks retry().
        isPluginActiveFlag = false;
        assert.equal(await handle.retry(), false);
        assert.equal(activateCount, 2);
        isPluginActiveFlag = true;

        // Guard: stale vault epoch blocks retry().
        isCurrentEpochFlag = false;
        assert.equal(await handle.retry(), false);
        assert.equal(activateCount, 2);
        isCurrentEpochFlag = true;

        // Explicit reload via handle.retry() works cleanly when healthy.
        assert.equal(await handle.retry(), true);
        await settleSandboxMessages();
        assert.equal(activateCount, 3);
        assert.equal(handle.isInitialized, true);

        // Guard: disposed handle blocks retry().
        await handle.disposeAsync();
        assert.equal(handle.isDisposed(), true);
        assert.equal(await handle.retry(), false);
        assert.equal(container.querySelector("iframe") === null, true);

        // Handshake timeout -> retry() recovers in-place once sandbox responds on attempt 2.
        const timeoutContainer = doc.createElement("div");
        doc.body.appendChild(timeoutContainer);
        let timeoutMountCount = 0;
        const timeoutHandle = mountSandboxedPluginIframe(timeoutContainer, {
            documentObject: doc,
            entrySource: "flaky-timeout-src",
            globalObject: harness.globalObject,
            handshakeTimeoutMs: 25,
            onIframeMounted(info) {
                timeoutMountCount += 1;
                if (timeoutMountCount >= 2) {
                    harness.onSandboxIframeMounted(info);
                }
            },
            plugin: { id: "ext-flaky", name: "Flaky Plugin", origin: "external", permissions: [] },
            surface: "window",
        });
        assert.equal(await timeoutHandle.ready, false);
        assert.ok(
            timeoutContainer.querySelector('[data-action="retry-sandbox-plugin"]'),
            "timed-out sandbox must expose Retry plugin button"
        );
        assert.equal(await timeoutHandle.retry(), true);
        await settleSandboxMessages();
        assert.equal(timeoutHandle.isInitialized, true);
        assert.ok(timeoutContainer.querySelector("iframe"));
        await timeoutHandle.disposeAsync();
    } finally {
        handle.dispose({ immediate: true });
    }
});

