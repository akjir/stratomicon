// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { mountPluginHostView } from "../../frontend/file_views.js";
import { disposeAllLazyPluginRuntimes } from "../../frontend/lazy_plugin_runtime.js";
import { mountNomPluginElement, resolveBlockHandler, resolveEntityHandler } from "../../frontend/nom_plugin_views.js";
import {
    SANDBOX_IFRAME_ATTRIBUTE,
    mountSandboxedPluginIframe,
} from "../../frontend/plugin_iframe_host.js";
import {
    createPluginBridgeRpcDispatcher,
    filterCoreEventForPlugin,
    validatePluginBridgeRequest,
} from "../../frontend/plugin_iframe_rpc.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginFilesApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "../../frontend/plugin_sandbox.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    buildSandboxFrameDocument,
    computeSha256Base64,
} from "../../frontend/plugin_sandbox_bootstrap.js";
import { createPluginLogApi } from "../../frontend/shell_dom.js";
import { TransportError } from "../../frontend/transport_errors.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    MockElement,
} from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("sandbox iframe enforces sandbox=\"allow-scripts\" without allow-same-origin and hash-pinned restrictive CSP", async () => {
    const frameDoc = buildSandboxFrameDocument();
    const expectedSha256 = createHash("sha256")
        .update(frameDoc.scriptSource, "utf8")
        .digest("base64");

    assert.equal(frameDoc.scriptSha256Base64, expectedSha256);
    assert.equal(computeSha256Base64(frameDoc.scriptSource), expectedSha256);
    assert.ok(frameDoc.csp.includes("default-src 'none'"));
    assert.ok(frameDoc.csp.includes(`script-src 'self' 'sha256-${expectedSha256}' blob:`));
    assert.ok(frameDoc.csp.includes("style-src 'unsafe-inline' blob:"));
    assert.ok(frameDoc.csp.includes("img-src data: blob:"));
    assert.ok(frameDoc.csp.includes("connect-src 'none'"));
    assert.ok(frameDoc.csp.includes("object-src 'none'"));
    assert.ok(frameDoc.csp.includes("frame-src 'none'"));
    assert.ok(frameDoc.csp.includes("base-uri 'none'"));
    assert.ok(frameDoc.csp.includes("form-action 'none'"));
    assert.equal(frameDoc.csp.includes("unsafe-eval"), false, "CSP must forbid eval");
    assert.equal(
        frameDoc.csp.includes("script-src 'unsafe-inline'"),
        false,
        "script-src must never allow unsafe-inline"
    );
    assert.ok(
        frameDoc.html.includes(`<meta http-equiv="Content-Security-Policy" content="${frameDoc.csp}">`),
        "frame HTML must embed exact strict CSP meta tag"
    );

    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const harness = createSandboxTestHarness();

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-csp-check", name: "CSP check", origin: "external", permissions: [] },
        surface: "viewport",
    });

    await handle.ready;
    await settleSandboxMessages();

    const iframe = container.querySelector("iframe");
    assert.ok(iframe, "sandboxed iframe must be mounted");
    assert.equal(iframe.getAttribute("sandbox"), SANDBOX_IFRAME_ATTRIBUTE);
    assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
    for (const forbiddenToken of [
        "allow-same-origin",
        "allow-top-navigation",
        "allow-popups",
        "allow-forms",
        "allow-modals",
        "allow-pointer-lock",
    ]) {
        assert.equal(
            iframe.getAttribute("sandbox").includes(forbiddenToken),
            false,
            `sandbox attribute must never include ${forbiddenToken}`
        );
    }
    assert.equal(iframe.getAttribute("referrerpolicy"), "no-referrer");
    assert.equal(iframe.getAttribute("data-stratomicon-plugin-sandbox"), "external");
    assert.equal("srcdoc" in iframe && Boolean(iframe.srcdoc), false, "iframe must not use srcdoc");
    assert.equal(harness.hostListenerCount("message"), 0, "global handshake listener must be removed after init");

    await handle.disposeAsync();
    assert.equal(container.querySelector("iframe"), null, "iframe must be removed on teardown");
    assert.equal(harness.frames[0].frameWindow.listenerCount(), 0, "sandbox listeners must be cleared on unmount");
});

test("sandbox handshake rejects spoofed origin, source, protocol, and nonce before accepting authentic init", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    /** @type {Set<Function>} */
    const hostMessageListeners = new Set();
    let capturedNonce = null;
    let capturedIframe = null;
    let transferredPorts = [];

    const globalObject = {
        MessageChannel,
        addEventListener(type, fn) {
            if (type === "message") {
                hostMessageListeners.add(fn);
            }
        },
        removeEventListener(type, fn) {
            if (type === "message") {
                hostMessageListeners.delete(fn);
            }
        },
    };
    const fakeFrameWindow = {
        postMessage(data, targetOrigin, transfer) {
            transferredPorts.push({ data, targetOrigin, transfer });
        },
    };

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject,
        handshakeTimeoutMs: 500,
        onIframeMounted({ iframe, nonce }) {
            capturedIframe = iframe;
            capturedNonce = nonce;
            iframe.contentWindow = fakeFrameWindow;
        },
        plugin: { id: "ext-handshake", name: "Handshake", origin: "external", permissions: [] },
        surface: "viewport",
    });

    await flushMicrotasks();
    assert.ok(capturedNonce && capturedIframe);

    const dispatch = (event) => {
        for (const fn of [...hostMessageListeners]) {
            fn(event);
        }
    };

    // Wrong origin (must be opaque "null")
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
        origin: "http://127.0.0.1:3847",
        source: fakeFrameWindow,
    });
    // Wrong source window
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
        origin: "null",
        source: { postMessage() {} },
    });
    // Wrong nonce
    dispatch({
        data: { nonce: "0".repeat(32), protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    // Wrong protocol
    dispatch({
        data: { nonce: capturedNonce, protocol: "plugin-bridge/2", type: "sandbox:ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    assert.equal(transferredPorts.length, 0, "spoofed ready messages must never trigger port transfer");

    // Authentic ready message
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
        origin: "null",
        source: fakeFrameWindow,
    });

    assert.equal(await handle.ready, true);
    assert.equal(transferredPorts.length, 1);
    assert.equal(transferredPorts[0].data.type, "host:init");
    assert.equal(transferredPorts[0].transfer.length, 1);
    assert.equal(hostMessageListeners.size, 0, "handshake listener must detach immediately");

    // Close transferred port2 and dispose host handle cleanly
    transferredPorts[0].transfer[0].close();
    handle.dispose({ immediate: true });
});

test("plugin-bridge/1 RPC dispatcher enforces permissions, allowlists, OCC conflict metadata, bounds, rate limits, and timeouts", async () => {
    const calls = [];
    const plugin = {
        approvedHostPermissions: [],
        id: "ext-rpc",
        origin: "external",
        permissions: ["config:read", "config:write", "file:read", "file:write"],
    };
    const rawTransport = {
        kind: "tauri",
        async getEntity(entityId) {
            calls.push({ entityId, op: "getEntity" });
            return { entityId, title: "Alpha" };
        },
        async invokePluginCommand(pluginId, command) {
            calls.push({ command, op: "invokePluginCommand", pluginId });
            return { ok: true };
        },
        async pluginGetConfig(pluginId, scope, key) {
            calls.push({ key, op: "pluginGetConfig", pluginId, scope });
            return "dark";
        },
        async pluginGetWorkspaceState(pluginId) {
            return { data: { tab: 2 }, updatedUtc: null, version: 1, pluginId };
        },
        async pluginLogEvent(pluginId, level, event, fields, message) {
            calls.push({ event, fields, level, message, op: "pluginLogEvent", pluginId });
            return { recorded: true };
        },
        async pluginMoveVaultFile(pluginId, oldPath, newPath, expectedRevision) {
            calls.push({ expectedRevision, newPath, oldPath, op: "pluginMoveVaultFile", pluginId });
            return { newRelativePath: newPath, oldRelativePath: oldPath };
        },
        async pluginSaveWorkspaceState(pluginId, version, data) {
            calls.push({ data, op: "pluginSaveWorkspaceState", pluginId, version });
            return { saved: true };
        },
        async pluginSetConfigOption(pluginId, key, value, scope) {
            calls.push({ key, op: "pluginSetConfigOption", pluginId, scope, value });
            return { [key]: value };
        },
        async saveEntity() {
            throw new TransportError("revision_conflict", "Entity changed externally.", "tauri", {
                currentRevision: "rev-2",
                expectedRevision: "rev-1",
            });
        },
        async listEntities() {
            return new Promise(() => {});
        },
    };

    const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
    const scopedConfig = createScopedPluginConfigApi(scopedTransport, plugin);
    const scopedFiles = createScopedPluginFilesApi(scopedTransport, plugin);
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);
    const scopedSystemFs = createScopedPluginSystemFsApi(rawTransport, plugin);

    let alive = true;
    let currentEpoch = true;
    let active = true;
    let fakeNow = 1_000;
    const emittedCustom = [];
    const shellApi = {
        activateDefaultViewport: () => false,
        activatePanelView: () => false,
        activateViewport: () => true,
        closeSettings() {},
        copyText: async () => true,
        emit(topic, payload) {
            emittedCustom.push({ payload, topic });
        },
        getPlatformCapabilities: () => ({ platform: "linux", supportsSystemFs: true }),
        getTheme: () => "dark",
        getVaultEpoch: () => 3,
        getViewportLayout: () => ({ focusedPaneId: "left", split: false, splitRatio: 0.5, viewportId: "v1" }),
        openSettings() {},
        setPanelOpen() {},
        setStatus() {},
        setTitlebarTitle() {},
        showConfirm: async () => true,
        showPrompt: async () => "ok",
    };

    const dispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => alive,
        isCurrentEpoch: () => currentEpoch,
        isPluginActive: () => active,
        maxPayloadBytes: 256,
        maxRequestsPerSecond: 20,
        now: () => fakeNow,
        plugin,
        rpcTimeoutMs: 25,
        scopedConfig,
        scopedFiles,
        scopedLog,
        scopedSystemFs,
        scopedTransport,
        shellApi,
    });

    // Allowed calls route through ScopedPluginTransport and pin pluginId.
    const cfgWrite = await dispatcher.handleRequest({
        id: 1,
        method: "config.setOption",
        params: { key: "density", value: "compact" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(cfgWrite.ok, true);
    assert.deepEqual(cfgWrite.result, { density: "compact" });

    const moveRes = await dispatcher.handleRequest({
        id: 2,
        method: "files.moveVaultFile",
        params: { expectedRevision: "sha256:abc", newRelativePath: "B.nom", oldRelativePath: "A.nom" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(moveRes.ok, true);
    assert.equal(calls.find((c) => c.op === "pluginMoveVaultFile").expectedRevision, "sha256:abc");

    // OCC conflict metadata propagates intact.
    const conflictRes = await dispatcher.handleRequest({
        id: 3,
        method: "transport.saveEntity",
        params: { expectedRevision: "rev-1", file: { entity: { id: "1a" } } },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.error.code, "revision_conflict");
    assert.equal(conflictRes.error.expectedRevision, "rev-1");
    assert.equal(conflictRes.error.currentRevision, "rev-2");

    // Missing permission rejected by ScopedPluginTransport.
    const wasmDenied = await dispatcher.handleRequest({
        id: 4,
        method: "transport.invokePluginCommand",
        params: { command: "extract", payload: {} },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(wasmDenied.ok, false);
    assert.equal(wasmDenied.error.code, "permission_denied");

    // Unapproved systemFs method rejected.
    const sysFsDenied = await dispatcher.handleRequest({
        id: 5,
        method: "systemFs.listDirectory",
        params: { path: "/etc" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(sysFsDenied.ok, false);
    assert.equal(sysFsDenied.error.code, "permission_denied");

    // Cross-scope config write rejected.
    const crossScope = await dispatcher.handleRequest({
        id: 6,
        method: "config.setOption",
        params: { key: "theme", scope: { kind: "module", name: "global" }, value: "light" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(crossScope.ok, false);
    assert.equal(crossScope.error.code, "config_scope_forbidden");

    // Core-only and Shell-admin methods rejected deterministically.
    for (const forbiddenMethod of [
        "setGlobalWasmEnabled",
        "setAllowExternalPlugins",
        "transport.pluginGetLogs",
        "shell.openVault",
        "shell.setTheme",
        "shell.toggleTheme",
        "shell.rebuildIndex",
        "shell.registerRibbonAction",
    ]) {
        const res = await dispatcher.handleRequest({
            id: `bad-${forbiddenMethod}`,
            method: forbiddenMethod,
            params: {},
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(res.ok, false);
        assert.equal(res.error.code, "unknown_method", `${forbiddenMethod} must be rejected`);
    }

    // Reserved shell event topics blocked; non-reserved custom topic allowed.
    const reservedEmit = await dispatcher.handleRequest({
        id: 7,
        method: "shell.emit",
        params: { eventName: "core:vault:opened", payload: {} },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(reservedEmit.ok, false);
    assert.equal(reservedEmit.error.code, "permission_denied");

    const customEmit = await dispatcher.handleRequest({
        id: 8,
        method: "shell.emit",
        params: { eventName: "ext-rpc:ping", payload: { n: 1 } },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(customEmit.ok, true);
    assert.deepEqual(emittedCustom, [{ payload: { n: 1 }, topic: "ext-rpc:ping" }]);

    // Invalid protocol, oversized payload, prototype-pollution keys, and deep nesting rejected.
    assert.equal(
        validatePluginBridgeRequest({ id: 9, method: "shell.getTheme", params: {}, protocol: "plugin-bridge/2", type: "rpc:request" }).code,
        "invalid_protocol"
    );
    const oversized = await dispatcher.handleRequest({
        id: 10,
        method: "log.event",
        params: { event: "big", message: "x".repeat(400) },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.error.code, "payload_too_large");

    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
    const protoRes = await dispatcher.handleRequest({
        id: 11,
        method: "log.event",
        params: protoPayload,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(protoRes.ok, false);
    assert.equal(protoRes.error.code, "invalid_params");

    let deep = { leaf: true };
    for (let i = 0; i < 20; i += 1) {
        deep = { nested: deep };
    }
    const deepRes = await dispatcher.handleRequest({
        id: 12,
        method: "log.event",
        params: deep,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(deepRes.ok, false);
    assert.equal(deepRes.error.code, "invalid_params");

    // Host timeout guards hung backend calls.
    const timedOut = await dispatcher.handleRequest({
        id: 13,
        method: "transport.listEntities",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, "rpc_timeout");

    // Stale vault epoch & disabled plugin rejection.
    currentEpoch = false;
    const staleRes = await dispatcher.handleRequest({
        id: 14,
        method: "shell.getTheme",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(staleRes.error.code, "stale_vault_epoch");
    currentEpoch = true;

    active = false;
    const disabledRes = await dispatcher.handleRequest({
        id: 15,
        method: "shell.getTheme",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(disabledRes.error.code, "plugin_disabled");
    active = true;

    // Rate limiting kicks in cleanly within the 1s sliding window.
    fakeNow = 5_000;
    let rateLimited = null;
    for (let i = 0; i < 25; i += 1) {
        const res = await dispatcher.handleRequest({
            id: 100 + i,
            method: "shell.getTheme",
            params: {},
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        if (!res.ok) {
            rateLimited = res;
            break;
        }
    }
    assert.ok(rateLimited, "burst exceeding maxRequestsPerSecond must be rate-limited");
    assert.equal(rateLimited.error.code, "rate_limit_exceeded");

    // Disposed dispatcher rejects subsequent requests.
    alive = false;
    const disposedRes = await dispatcher.handleRequest({
        id: 200,
        method: "shell.getTheme",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(disposedRes.error.code, "plugin_unloaded");
    dispatcher.dispose();
});

test("filterCoreEventForPlugin and host event push enforce permission-scoped deltas, theme tokens, and resize", async () => {
    const noPermsPlugin = { approvedHostPermissions: [], id: "ext-none", permissions: [] };
    const fullPermsPlugin = {
        approvedHostPermissions: ["system_fs:read"],
        id: "ext-full",
        permissions: ["config:read", "file:read", "system_fs:read"],
    };

    const entityEnvelope = {
        event: { entityId: "1a", relativePath: "Note.nom", type: "entity_updated" },
        seq: 1,
        source: "ui",
        vaultEpoch: 2,
    };
    assert.equal(filterCoreEventForPlugin(entityEnvelope, noPermsPlugin), null);
    assert.equal(filterCoreEventForPlugin(entityEnvelope, fullPermsPlugin)?.topic, "core:entity:updated");

    const ownConfigEnvelope = {
        event: { keys: ["k"], scope: { kind: "plugin", name: "ext-full" }, type: "config_changed" },
        seq: 2,
        source: "ui",
        vaultEpoch: 2,
    };
    const privateServerConfigEnvelope = {
        event: { keys: ["token"], scope: { kind: "module", name: "server" }, type: "config_changed" },
        seq: 3,
        source: "ui",
        vaultEpoch: 2,
    };
    assert.equal(filterCoreEventForPlugin(ownConfigEnvelope, noPermsPlugin), null);
    assert.equal(filterCoreEventForPlugin(ownConfigEnvelope, fullPermsPlugin)?.topic, "core:config:changed");
    assert.equal(filterCoreEventForPlugin(privateServerConfigEnvelope, fullPermsPlugin), null);

    const sysFsEnvelope = {
        event: { path: "/tmp", type: "system_fs_changed", watchId: "w1" },
        seq: 4,
        source: "fs",
        vaultEpoch: 2,
    };
    assert.equal(
        filterCoreEventForPlugin(sysFsEnvelope, { approvedHostPermissions: [], id: "ext-full", permissions: ["system_fs:read"] }),
        null,
        "unapproved system_fs:read must not receive system_fs_changed"
    );
    assert.equal(filterCoreEventForPlugin(sysFsEnvelope, fullPermsPlugin)?.topic, "core:fs:changed");

    const logsEnvelope = { event: { type: "logs_updated" }, seq: 5, source: "core", vaultEpoch: 2 };
    const registryEnvelope = { event: { type: "vault_registry_changed" }, seq: 6, source: "core", vaultEpoch: 2 };
    assert.equal(filterCoreEventForPlugin(logsEnvelope, fullPermsPlugin), null);
    assert.equal(filterCoreEventForPlugin(registryEnvelope, fullPermsPlugin), null);

    // Live theme + ResizeObserver + filtered core:event delivery over MessageChannel
    const doc = createMockDocument();
    doc.documentElement.dataset.theme = "dark";
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const shellListeners = new Map();
    let resizeCallback = null;
    const received = { coreEvents: [], resizes: [], themes: [] };

    const harness = createSandboxTestHarness({
        baseGlobal: {
            ResizeObserver: class MockResizeObserver {
                constructor(cb) {
                    resizeCallback = cb;
                }
                observe() {}
                disconnect() {
                    resizeCallback = null;
                }
            },
            getComputedStyle: () => ({
                getPropertyValue: (name) => (name === "--bg" ? "#ffffff" : name === "--text" ? "#111111" : ""),
            }),
        },
        modulesByPluginId: {
            "ext-events": {
                activate(context) {
                    context.shell.on("theme:changed", (payload) => received.themes.push(payload));
                    context.shell.on("resize", (payload) => received.resizes.push(payload));
                    context.shell.on("core:entity:updated", (payload) => received.coreEvents.push(payload));
                    return { dispose() {} };
                },
            },
        },
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-events",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        onShellEvent(topic, fn) {
            if (!shellListeners.has(topic)) {
                shellListeners.set(topic, new Set());
            }
            shellListeners.get(topic).add(fn);
            return () => shellListeners.get(topic)?.delete(fn);
        },
        plugin: { id: "ext-events", name: "Events", origin: "external", permissions: ["file:read"] },
        surface: "viewport",
    });

    try {
        await handle.ready;
        await settleSandboxMessages();

        doc.documentElement.setAttribute("data-theme", "light");
        doc.documentElement.dataset.theme = "light";
        for (const fn of shellListeners.get("theme:changed") ?? []) {
            fn({ theme: "light" });
        }
        resizeCallback?.([{ contentRect: { height: 420, width: 640 } }]);
        for (const fn of shellListeners.get("core:event") ?? []) {
            fn(logsEnvelope);
            fn(entityEnvelope);
        }
        await settleSandboxMessages();

        assert.equal(received.themes.length, 1);
        assert.equal(received.themes[0].theme, "light");
        assert.equal(received.themes[0].tokens["--bg"], "#ffffff");
        assert.equal(harness.frames[0].frameDocument.documentElement.dataset.theme, "light");
        assert.deepEqual(received.resizes, [{ height: 420, width: 640 }]);
        assert.equal(received.coreEvents.length, 1);
        assert.equal(received.coreEvents[0].event.entityId, "1a");
    } finally {
        await handle.disposeAsync();
    }
    assert.equal(shellListeners.get("theme:changed").size, 0, "theme listener must detach on dispose");
    assert.equal(shellListeners.get("core:event").size, 0, "core:event listener must detach on dispose");
    assert.equal(resizeCallback, null, "ResizeObserver must disconnect on dispose");
});

test("sandbox crash, handshake timeout, and hung unmount are isolated locally without leaking or crashing host", async () => {
    const doc = createMockDocument();
    const crashContainer = doc.createElement("div");
    const timeoutContainer = doc.createElement("div");
    const hungContainer = doc.createElement("div");
    doc.body.append(crashContainer, timeoutContainer, hungContainer);

    const reportedErrors = [];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-crash": {
                async activate() {
                    throw new Error("Simulated plugin crash inside sandbox");
                },
            },
        },
    });

    // 1. Fatal error inside plugin renders local safe error card without throwing to host.
    const crashHandle = mountSandboxedPluginIframe(crashContainer, {
        documentObject: doc,
        entrySource: "crash-src",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        onPluginError: (message) => reportedErrors.push(message),
        plugin: { id: "ext-crash", name: "Crashy", origin: "external", permissions: [] },
        surface: "viewport",
    });
    await crashHandle.ready;
    await settleSandboxMessages();

    const errorCard = crashContainer.querySelector('[data-role="plugin-sandbox-error"]');
    assert.ok(errorCard, "fatal plugin error must render local sandbox error card");
    assert.ok(errorCard.textContent.includes("Simulated plugin crash inside sandbox"));
    assert.equal(crashContainer.querySelector("iframe"), null, "crashed iframe must be replaced by error card");
    assert.ok(reportedErrors.some((msg) => msg.includes("Simulated plugin crash")));
    crashHandle.dispose();

    // 2. Handshake timeout renders local error card and cleans up cleanly.
    const timeoutHandle = mountSandboxedPluginIframe(timeoutContainer, {
        documentObject: doc,
        entrySource: "never-ready",
        globalObject: harness.globalObject,
        handshakeTimeoutMs: 25,
        plugin: { id: "ext-timeout", name: "Slow", origin: "external", permissions: [] },
        surface: "viewport",
    });
    assert.equal(await timeoutHandle.ready, false);
    assert.ok(timeoutContainer.querySelector('[data-role="plugin-sandbox-error"]'));
    assert.equal(harness.hostListenerCount("message"), 0);
    timeoutHandle.dispose();

    // 3. Hung plugin that ignores unmount is forcibly torn down after unmountTimeoutMs.
    let port2Ref = null;
    const hungListeners = new Set();
    const hungGlobal = {
        MessageChannel,
        addEventListener(type, fn) {
            if (type === "message") {
                hungListeners.add(fn);
            }
        },
        removeEventListener(type, fn) {
            if (type === "message") {
                hungListeners.delete(fn);
            }
        },
    };
    const hungHandle = mountSandboxedPluginIframe(hungContainer, {
        documentObject: doc,
        entrySource: "hung-src",
        globalObject: hungGlobal,
        onIframeMounted({ iframe, nonce }) {
            const fakeWin = {
                postMessage(_data, _origin, transfer) {
                    port2Ref = transfer[0];
                },
            };
            iframe.contentWindow = fakeWin;
            queueMicrotask(() => {
                for (const fn of [...hungListeners]) {
                    fn({
                        data: { nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
                        origin: "null",
                        source: fakeWin,
                    });
                }
            });
        },
        plugin: { id: "ext-hung", name: "Hung", origin: "external", permissions: [] },
        surface: "viewport",
        unmountTimeoutMs: 25,
    });
    assert.equal(await hungHandle.ready, true);
    assert.ok(hungContainer.querySelector("iframe"));

    await hungHandle.disposeAsync();
    assert.equal(hungHandle.isDisposed(), true);
    assert.equal(hungContainer.querySelector("iframe"), null, "hung iframe must be forcibly removed after timeout");
    port2Ref?.close();
});

test("real mock-external plugin executes strictly inside sandboxed iframe over MessageChannel with zero main-realm import", async () => {
    const mockExternalModule = await import("../../plugins/examples/mock-external/ui/mock-external.js");
    const doc = createMockDocumentFromIndexHtml();
    const mainRealmImportedUrls = [];
    const configStore = new Map();
    const recordedLogs = [];
    let allowExternal = true;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "mock-external": mockExternalModule,
        },
    });

    const descriptor = {
        active: true,
        codeAuditability: "inspectable_script",
        description: "Minimal external test plugin.",
        enabled: true,
        executionModel: "isolated_iframe_context",
        fileHandlers: [],
        id: "mock-external",
        isolationLevel: "iframe_sandbox",
        name: "Mock external plugin",
        origin: "external",
        permissions: ["config:read", "config:write"],
        required: false,
        riskCategory: "isolated_ui_context",
        riskLabel: "Medium (Sandboxed UI)",
        riskLevel: "medium",
        status: "active",
        trustRequirement: "explicit_user_trust",
        ui: { entry: "ui/mock-external.js", styles: "ui/mock-external.css", tagName: null },
        uiSlots: [
            { id: "mock-external-settings", order: 50, region: "settings", title: "Mock external" },
        ],
        version: "0.1.0",
        wasmDeclared: false,
        wasmEnabled: false,
        wasmMode: "none",
    };

    const transport = createSkeletonTransport({
        async listPlugins() {
            return allowExternal ? [descriptor] : [{ ...descriptor, active: false, status: "disabled_by_external_policy" }];
        },
        async pluginGetConfig(pluginId, scope, key) {
            assert.equal(pluginId, "mock-external");
            assert.deepEqual(scope, { kind: "plugin", name: "mock-external" });
            return configStore.get(key) ?? null;
        },
        async pluginLogEvent(pluginId, level, event, fields, message) {
            recordedLogs.push({ event, fields, level, message, pluginId });
            return { recorded: true };
        },
        async pluginSetConfigOption(pluginId, key, value) {
            assert.equal(pluginId, "mock-external");
            configStore.set(key, value);
            return Object.fromEntries(configStore.entries());
        },
        async setAllowExternalPlugins(next) {
            allowExternal = Boolean(next);
            return this.listPlugins();
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => {
            mainRealmImportedUrls.push(url);
            throw new Error(`Main-realm import must never run for external plugin: ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });

    try {
        await app.ready;
        await settleSandboxMessages();

        assert.deepEqual(mainRealmImportedUrls, [], "external plugin must never execute via main-realm import()");
        assert.equal(
            doc.head.querySelector('[data-plugin-style="mock-external"]'),
            null,
            "external plugin stylesheet must never be injected into host document.head"
        );

        const settingsPane = doc
            .getElementById("settings-plugin-panes")
            .querySelector('[data-plugin-id="mock-external"]');
        assert.ok(settingsPane, "manifest settings slot must mount sandbox container");
        const sandboxIframe = settingsPane.querySelector('iframe[sandbox="allow-scripts"]');
        assert.ok(sandboxIframe, "external settings slot must render inside sandboxed iframe");
        assert.equal(harness.frames.length, 1);

        const iframeDoc = harness.frames[0].frameDocument;
        const pingButton = iframeDoc.querySelector('[data-action="mock-external-ping"]');
        assert.ok(pingButton, "mock-external button must render inside isolated iframe DOM");
        assert.equal(
            doc.querySelector('[data-action="mock-external-ping"]'),
            null,
            "external plugin DOM must never live inside host document"
        );

        pingButton.dispatchEvent({ type: "click" });
        await settleSandboxMessages(30);

        assert.equal(configStore.get("ping_count"), 1);
        assert.ok(
            recordedLogs.some((entry) => entry.pluginId === "mock-external" && entry.event === "mock_external.ping")
        );
        assert.equal(
            iframeDoc.querySelector('[data-mock-external-counter="true"]').textContent,
            "Recorded test pings: 1"
        );
    } finally {
        app.dispose();
    }
});

test("external nom handlers and file handlers never invoke main-realm import() while Core handlers remain direct", async () => {
    disposeAllLazyPluginRuntimes();
    const doc = createMockDocument();
    const mainImports = [];
    const mutatedBlocks = [];
    const externalOpens = [];
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-nom": {
                registerNomComponents(scope) {
                    scope.customElements.define(
                        "ext-kanban-block",
                        class extends scope.HTMLElement {
                            setPluginContext(ctx) {
                                this._ctx = ctx;
                                const btn = this.ownerDocument.createElement("button");
                                btn.setAttribute("data-action", "mutate");
                                btn.textContent = `ReadOnly:${ctx.nom.readOnly}`;
                                btn.addEventListener("click", () => {
                                    void ctx.nom.onMutateBlock({ directive: "kanban", id: "b1" });
                                });
                                this.replaceChildren(btn);
                            }

                            updateNomContext(nextNom) {
                                const btn = this.querySelector('[data-action="mutate"]');
                                if (btn) {
                                    btn.textContent = `ReadOnly:${nextNom.readOnly}`;
                                }
                            }
                        }
                    );
                },
            },
            "ext-file": {
                activate() {},
            },
        },
    });

    const extNomPlugin = {
        active: true,
        blockHandlers: [{ appliesTo: ["document"], directive: "kanban", priority: 100, tagName: "ext-kanban-block" }],
        entityHandlers: [{ directive: "board", priority: 100, tagName: "ext-kanban-block" }],
        id: "ext-nom",
        name: "External NOM",
        origin: "external",
        permissions: ["file:read"],
        ui: { entry: "ui/nom.js", styles: "ui/nom.css", tagName: null },
    };

    const blockContainer = doc.createElement("div");
    const entityContainer = doc.createElement("div");
    const fileContainer = doc.createElement("div");
    doc.body.append(blockContainer, entityContainer, fileContainer);

    const blockMatch = resolveBlockHandler([extNomPlugin], "document", "kanban");
    const entityMatch = resolveEntityHandler([extNomPlugin], "board");
    assert.ok(blockMatch && entityMatch);

    const blockHandle = await mountNomPluginElement(
        blockContainer,
        blockMatch,
        {
            onMutateBlock: (block) => mutatedBlocks.push(block),
            readOnly: true,
        },
        {
            fetchAssetText: harness.fetchPluginAssetText,
            globalObject: harness.globalObject,
            importModule: async (url) => {
                mainImports.push(url);
                return {};
            },
            onIframeMounted: harness.onSandboxIframeMounted,
            transport,
        }
    );
    assert.ok(blockHandle);
    assert.equal(blockHandle.element.getAttribute("sandbox"), "allow-scripts");
    await settleSandboxMessages();

    const frameDoc = harness.frames[0].frameDocument;
    assert.equal(frameDoc.querySelector('[data-action="mutate"]').textContent, "ReadOnly:true");
    blockHandle.update({ readOnly: false });
    await settleSandboxMessages();
    assert.equal(frameDoc.querySelector('[data-action="mutate"]').textContent, "ReadOnly:false");

    frameDoc.querySelector('[data-action="mutate"]').dispatchEvent({ type: "click" });
    await settleSandboxMessages();
    assert.deepEqual(mutatedBlocks, [{ directive: "kanban", id: "b1" }]);

    // External file_handler mounts inside sandboxed iframe without main-realm import().
    const fileHost = await mountPluginHostView(
        fileContainer,
        {
            fileName: "sample.ext",
            handler: { extensions: [".ext"], mimeTypes: [], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "ext-file",
            relativePath: "sample.ext",
            sizeBytes: 32,
            syncRules: null,
            uiEntry: "ui/file.js",
            uiStyles: "ui/file.css",
            uiTagName: "ext-file-viewer",
            wasmEnabled: false,
        },
        {
            fetchAssetText: harness.fetchPluginAssetText,
            globalObject: harness.globalObject,
            importModule: async (url) => {
                mainImports.push(url);
                return {};
            },
            onIframeMounted: harness.onSandboxIframeMounted,
            onOpenExternally: (path) => externalOpens.push(path),
            plugin: { id: "ext-file", origin: "external", permissions: ["file:read"] },
            transport,
        }
    );
    assert.ok(fileContainer.querySelector('iframe[sandbox="allow-scripts"]'));
    assert.deepEqual(mainImports, [], "external nom and file handlers must never invoke main-realm import()");
    assert.equal(doc.head.querySelector('[data-plugin-style="ext-nom"]'), null);
    assert.equal(doc.head.querySelector('[data-plugin-style="ext-file"]'), null);

    // Core block handler still mounts directly in host DOM as before.
    doc.registerCustomElement(
        "core-direct-block",
        class extends MockElement {
            setPluginContext(ctx) {
                this.textContent = `Core:${ctx.pluginId}`;
            }
        }
    );
    const coreBlockPlugin = {
        active: true,
        blockHandlers: [{ appliesTo: ["document"], directive: "core_card", priority: 100, tagName: "core-direct-block" }],
        id: "core-cards",
        origin: "core",
        permissions: [],
        ui: { entry: "ui/core.js", styles: null, tagName: null },
    };
    const coreContainer = doc.createElement("div");
    const coreMatch = resolveBlockHandler([coreBlockPlugin], "document", "core_card");
    const coreHandle = await mountNomPluginElement(coreContainer, coreMatch, {}, {
        globalObject: { HTMLElement: MockElement, customElements: doc.customElements },
        importModule: async (url) => {
            mainImports.push(url);
            return {};
        },
        transport,
    });
    assert.ok(coreHandle);
    assert.equal(coreContainer.querySelector("iframe"), null, "Core handler must remain direct without iframe");
    assert.equal(coreHandle.element.textContent, "Core:core-cards");
    assert.equal(mainImports.length, 1);

    blockHandle.dispose();
    fileHost.dispose();
    coreHandle.dispose();
    disposeAllLazyPluginRuntimes();
});
