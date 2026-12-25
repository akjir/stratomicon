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
    MAX_RPC_PAYLOAD_NODES,
    createPluginBridgeRpcDispatcher,
    filterCoreEventForPlugin,
    inspectUntrustedPayloadBounds,
    validatePluginBridgeRequest,
} from "../../frontend/plugin_iframe_rpc.js";
import { createTilingStage } from "../../frontend/tiling_stage.js";
import { createWindowShell } from "../../frontend/window_shell.js";
import { createWorkspaceStore } from "../../frontend/workspace_store.js";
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

test("RPC dispatcher guards rate/inflight/disposed before deep validation, enforces node cap, post-await checks, logging:changed block, modal timeout exemption, and dispose abort", async () => {
    let deepWalked = false;
    const plugin = {
        approvedHostPermissions: [],
        id: "ext-rpc-hardening",
        origin: "external",
        permissions: ["config:read"],
    };
    let resolvePendingCall = null;
    let resolveConfirm = null;
    let resolvePrompt = null;
    const rawTransport = {
        kind: "tauri",
        async getActiveSchema() {
            return new Promise((resolve) => {
                resolvePendingCall = resolve;
            });
        },
    };
    const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
    const scopedConfig = createScopedPluginConfigApi(scopedTransport, plugin);
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);

    let alive = true;
    let currentEpoch = true;
    let active = true;
    let fakeNow = 10_000;

    const shellApi = {
        emit() {},
        getTheme: () => "dark",
        showConfirm: () =>
            new Promise((resolve) => {
                resolveConfirm = resolve;
            }),
        showPrompt: () =>
            new Promise((resolve) => {
                resolvePrompt = resolve;
            }),
    };

    const dispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => alive,
        isCurrentEpoch: () => currentEpoch,
        isPluginActive: () => active,
        maxInflight: 1,
        maxPayloadBytes: 1_048_576,
        maxRequestsPerSecond: 100,
        now: () => fakeNow,
        plugin,
        rpcTimeoutMs: 20,
        scopedConfig,
        scopedFiles: null,
        scopedLog,
        scopedSystemFs: null,
        scopedTransport,
        shellApi,
    });

    // 1. logging:changed must be rejected for external plugins over RPC.
    const loggingEmit = await dispatcher.handleRequest({
        id: "log-1",
        method: "shell.emit",
        params: { eventName: "logging:changed", payload: { enabled: false } },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(loggingEmit.ok, false);
    assert.equal(loggingEmit.error.code, "permission_denied");

    // 2. Zero-alloc UTF-8 sizing and strict visited-node cap.
    const multibyteCheck = inspectUntrustedPayloadBounds({ emoji: "🚀é€" }, 1024);
    assert.equal(multibyteCheck.ok, true);
    // "emoji" (5+3=8) + "🚀é€" (4+2+3=9, +2=11) + object(2) = 21 bytes
    assert.equal(multibyteCheck.bytes, 21);

    const manyNodes = new Array(MAX_RPC_PAYLOAD_NODES + 5).fill(null);
    const nodeCapCheck = inspectUntrustedPayloadBounds(manyNodes, 1_048_576);
    assert.equal(nodeCapCheck.ok, false);
    assert.equal(nodeCapCheck.code, "payload_too_large");

    // 3. Post-await epoch and plugin-active re-checks reject stale/disabled results.
    const epochFlight = dispatcher.handleRequest({
        id: "epoch-1",
        method: "transport.getActiveSchema",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    await flushMicrotasks();
    // While 1 request is in flight (maxInflight=1), a second request fails fast BEFORE walking params!
    const trapParams = {};
    Object.defineProperty(trapParams, "boom", {
        enumerable: true,
        get() {
            deepWalked = true;
            return "x";
        },
    });
    const concurrentRejected = await dispatcher.handleRequest({
        id: "inflight-2",
        method: "shell.getTheme",
        params: trapParams,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(concurrentRejected.ok, false);
    assert.equal(concurrentRejected.error.code, "too_many_requests");
    assert.equal(concurrentRejected.id, "inflight-2");
    assert.equal(deepWalked, false, "inflight cap must trigger before deep payload traversal");

    currentEpoch = false;
    resolvePendingCall({ ok: true });
    const epochResult = await epochFlight;
    assert.equal(epochResult.ok, false);
    assert.equal(epochResult.error.code, "stale_vault_epoch");
    currentEpoch = true;

    const disabledFlight = dispatcher.handleRequest({
        id: "active-1",
        method: "transport.getActiveSchema",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    await flushMicrotasks();
    active = false;
    resolvePendingCall({ ok: true });
    const disabledResult = await disabledFlight;
    assert.equal(disabledResult.ok, false);
    assert.equal(disabledResult.error.code, "plugin_disabled");
    active = true;

    // 4. Interactive modals (showConfirm, showPrompt) are exempt from rpcTimeoutMs (20ms).
    const confirmPromise = dispatcher.handleRequest({
        id: "modal-confirm",
        method: "shell.showConfirm",
        params: { title: "Proceed?" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    await new Promise((resolve) => setTimeout(resolve, 45));
    resolveConfirm(true);
    const confirmResult = await confirmPromise;
    assert.equal(confirmResult.ok, true);
    assert.equal(confirmResult.result, true);

    // 5. Pending interactive modal still rejects immediately on dispose().
    const promptPromise = dispatcher.handleRequest({
        id: "modal-prompt",
        method: "shell.showPrompt",
        params: { title: "Enter name" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    await flushMicrotasks();
    dispatcher.dispose();
    const promptResult = await promptPromise;
    assert.equal(promptResult.ok, false);
    assert.equal(promptResult.error.code, "plugin_unloaded");
    assert.equal(typeof resolvePrompt, "function");

    // Disposed check also runs before deep payload walk.
    const disposedTrap = await dispatcher.handleRequest({
        id: "disposed-trap",
        method: "shell.getTheme",
        params: trapParams,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(disposedTrap.error.code, "plugin_unloaded");
    assert.equal(deepWalked, false, "disposed check must run before deep payload walk");
});

test("sandbox bootstrap exposes canonical .skit-* UI kit, light defaults, trusted focus dedup, clean lifecycle, debounced epoch state, and accurate in-iframe drawers", async () => {
    const frameDoc = buildSandboxFrameDocument();
    assert.ok(frameDoc.html.includes('html[data-theme="light"]'), "sandbox base CSS must include light-theme defaults");
    assert.ok(frameDoc.html.includes("color-scheme: light"), "sandbox base CSS must include color-scheme: light");
    assert.ok(frameDoc.html.includes("--select-chevron:"), "sandbox base CSS must include --select-chevron");

    const doc = createMockDocument();
    doc.documentElement.dataset.theme = "light";
    doc.documentElement.setAttribute("data-theme", "light");
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let capturedContext = null;
    let capturedWindowShell = null;
    const savedStates = [];
    const syncDrawerCalls = [];
    let focusCount = 0;
    let ribbonClicks = 0;
    let disposeRibbon = null;
    let restoredUnregistered = false;
    let resolveStateLoad = null;

    const harness = createSandboxTestHarness({
        baseGlobal: {
            getComputedStyle: () => ({
                getPropertyValue: (name) => {
                    if (name === "--accent") return "#2260c4";
                    if (name === "--on-accent") return "#ffffff";
                    if (name === "--on-danger") return "#ffffff";
                    if (name === "--select-chevron") return "url(data:image/svg+xml,chevron)";
                    return "";
                },
            }),
        },
        modulesByPluginId: {
            "ext-kit": {
                activate(context) {
                    capturedContext = context;
                    disposeRibbon = context.shell.registerRibbonAction({
                        id: "act-1",
                        onClick: () => {
                            ribbonClicks += 1;
                        },
                    });
                    context.shell.registerWindowType({
                        id: "win-1",
                        mount({ container: winContainer, windowShell }) {
                            capturedWindowShell = windowShell;
                            windowShell.registerDrawerView("left", {
                                id: "l1",
                                mount: (el) => {
                                    el.textContent = "Left 1";
                                },
                                title: "Left 1",
                            });
                            windowShell.registerDrawerView("left", {
                                id: "l2",
                                mount: (el) => {
                                    el.textContent = "Left 2";
                                },
                                title: "Left 2",
                            });
                            windowShell.registerDrawerView("right", {
                                id: "r1",
                                mount: (el) => {
                                    el.textContent = "Right 1";
                                },
                                title: "Right 1",
                            });
                            winContainer.textContent = "Mounted";
                        },
                    });
                    // Register and immediately unregister a provider before state.load resolves.
                    const unreg = context.state.registerProvider({
                        capture: () => ({ ghost: true }),
                        restore: () => {
                            restoredUnregistered = true;
                        },
                        version: 1,
                    });
                    unreg();
                    context.state.registerProvider({
                        autoRestore: false,
                        capture: () => ({ cursor: 7 }),
                        restore: () => {},
                        version: 2,
                    });
                    return { dispose() {} };
                },
            },
        },
    });

    const rawTransport = {
        kind: "tauri",
        async pluginGetWorkspaceState() {
            return new Promise((resolve) => {
                resolveStateLoad = resolve;
            });
        },
        async pluginSaveWorkspaceState(pluginId, version, data, expectedVaultEpoch) {
            savedStates.push({ data, expectedVaultEpoch, pluginId, version });
            return { saved: true };
        },
    };

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-kit",
        globalObject: harness.globalObject,
        onFocusFromSandbox: () => {
            focusCount += 1;
        },
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-kit", name: "Kit", origin: "external", permissions: [] },
        slotId: "win-1",
        surface: "window",
        transport: rawTransport,
        vaultEpoch: 9,
        windowId: "w-kit",
        windowShellCallbacks: {
            syncDrawers: (payload) => syncDrawerCalls.push(payload),
        },
    });

    try {
        await handle.ready;
        await settleSandboxMessages();

        assert.ok(capturedContext);
        const iframeDoc = harness.frames[0].frameDocument;
        assert.equal(iframeDoc.documentElement.style.colorScheme, "light");
        assert.equal(capturedContext.ui.theme.readToken("accent"), "#2260c4");
        assert.equal(capturedContext.ui.theme.readToken("--accent"), "#2260c4");
        assert.equal(capturedContext.ui.theme.readToken("onAccent"), "#ffffff");
        assert.equal(capturedContext.ui.theme.readToken("--on-danger"), "#ffffff");
        assert.equal(
            capturedContext.ui.theme.readToken("--select-chevron"),
            "url(data:image/svg+xml,chevron)"
        );

        // Verify all 16 canonical STRATOMICON_UI factories exist and emit .skit-* classes.
        const requiredFactories = [
            "createBadge",
            "createBanner",
            "createButton",
            "createCard",
            "createEmptyState",
            "createField",
            "createFramedCard",
            "createIconButton",
            "createInput",
            "createListRow",
            "createSection",
            "createSelect",
            "createSurface",
            "createTextarea",
            "createToggle",
            "createToolbar",
        ];
        for (const name of requiredFactories) {
            assert.equal(
                typeof capturedContext.ui.components[name],
                "function",
                `sandbox context.ui.components must expose ${name}`
            );
        }
        const btn = capturedContext.ui.components.createButton(iframeDoc, {
            label: "Save",
            variant: "primary",
        });
        assert.ok(btn.classList.contains("skit-btn"));
        assert.ok(btn.classList.contains("skit-btn-primary"));
        const framed = capturedContext.ui.components.createFramedCard(iframeDoc, {
            chip: "diagram",
            embeddedInBlockCard: true,
        });
        assert.ok(framed.root.classList.contains("skit-framed-embedded"));
        const toggle = capturedContext.ui.components.createToggle(iframeDoc, {
            checked: false,
            label: "Enable",
        });
        assert.equal(toggle.button.getAttribute("role"), "switch");
        assert.ok(toggle.button.classList.contains("skit-toggle"));

        // Unregistered provider must not receive restore when state.load resolves later.
        resolveStateLoad?.({ data: { stale: 1 }, version: 1 });
        await settleSandboxMessages();
        assert.equal(restoredUnregistered, false);

        // state.markDirty() debounces rapid calls and passes expectedVaultEpoch.
        capturedContext.state.markDirty();
        capturedContext.state.markDirty();
        await new Promise((resolve) => setTimeout(resolve, 210));
        await settleSandboxMessages();
        assert.equal(savedStates.length, 1, "markDirty must debounce burst into one save");
        assert.equal(savedStates[0].expectedVaultEpoch, 9);
        assert.deepEqual(savedStates[0].data, { cursor: 7 });

        // Untrusted focus events are ignored; trusted pointerdown+focusin deduplicates to 1.
        iframeDoc.dispatchEvent({ isTrusted: false, type: "pointerdown" });
        iframeDoc.dispatchEvent({ isTrusted: false, type: "focusin" });
        await settleSandboxMessages();
        assert.equal(focusCount, 0, "untrusted focus events must never trigger sandbox:focus");

        iframeDoc.dispatchEvent({ isTrusted: true, type: "pointerdown" });
        iframeDoc.dispatchEvent({ isTrusted: true, type: "focusin" });
        await settleSandboxMessages();
        assert.equal(focusCount, 1, "back-to-back trusted pointerdown+focusin must deduplicate");

        // Ribbon action disposer removes handler cleanly.
        handle.sendEvent("slot:action", { slotId: "act-1" });
        await settleSandboxMessages();
        assert.equal(ribbonClicks, 1);
        disposeRibbon();
        handle.sendEvent("slot:action", { slotId: "act-1" });
        await settleSandboxMessages();
        assert.equal(ribbonClicks, 1, "disposed ribbon action handler must not fire again");

        // In-iframe drawer controller: ignore <=0 resize, evaluate post-toggle overlay before mutual exclusion, diff tabs and syncDrawers.
        handle.sendEvent("resize", { height: 500, width: 600 });
        await settleSandboxMessages();
        handle.sendEvent("resize", { height: 0, width: 0 });
        await settleSandboxMessages();
        assert.equal(capturedWindowShell.getMetrics().width, 600, "zero resize must be ignored");

        capturedWindowShell.setDrawerOpen("left", true);
        await settleSandboxMessages();
        const firstTabRef = iframeDoc.querySelector(".tile-sandbox-drawer-tab");
        const syncCountBeforeNoop = syncDrawerCalls.length;
        // Same resize dimension must not rebuild tab bar or re-send syncDrawers.
        handle.sendEvent("resize", { height: 500, width: 600 });
        await settleSandboxMessages();
        assert.equal(iframeDoc.querySelector(".tile-sandbox-drawer-tab"), firstTabRef);
        assert.equal(syncDrawerCalls.length, syncCountBeforeNoop);

        // At width=600 (medium), left is open (docked). Opening right triggers post-toggle overlay -> mutual exclusion closes left!
        capturedWindowShell.setDrawerOpen("right", true);
        await settleSandboxMessages();
        const latestSync = syncDrawerCalls.at(-1);
        assert.equal(latestSync.state.rightOpen, true);
        assert.equal(
            latestSync.state.leftOpen,
            false,
            "opening right at medium width must close left via post-toggle overlay exclusion"
        );
    } finally {
        await handle.disposeAsync();
    }

    // Mid-await activate() disposal must immediately invoke the returned dispose() callback.
    let resolveSlowActivate = null;
    let slowDisposeCalls = 0;
    const slowContainer = doc.createElement("div");
    doc.body.appendChild(slowContainer);
    const slowHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-slow-activate": {
                async activate() {
                    await new Promise((resolve) => {
                        resolveSlowActivate = resolve;
                    });
                    return {
                        dispose() {
                            slowDisposeCalls += 1;
                        },
                    };
                },
            },
        },
    });
    const slowHandle = mountSandboxedPluginIframe(slowContainer, {
        documentObject: doc,
        entrySource: "mock-slow",
        globalObject: slowHarness.globalObject,
        onIframeMounted: slowHarness.onSandboxIframeMounted,
        plugin: { id: "ext-slow-activate", name: "Slow", origin: "external", permissions: [] },
        surface: "window",
    });
    await slowHandle.ready;
    await settleSandboxMessages();
    assert.equal(typeof resolveSlowActivate, "function");
    await slowHandle.disposeAsync();
    resolveSlowActivate();
    await flushMicrotasks();
    assert.equal(slowDisposeCalls, 1, "mid-activate disposal must invoke returned dispose() immediately");
});

test("sandbox host enforces focus validation, error truncation/rate-limit, ribbon-only queueing, asset cache, ResizeObserver dedup, and theme dedup", async () => {
    const doc = createMockDocument();
    const winRoot = doc.createElement("section");
    winRoot.className = "tile-window";
    const container = doc.createElement("div");
    winRoot.appendChild(container);
    doc.body.appendChild(winRoot);

    const warnLogs = [];
    let focusCalls = 0;
    let fakeNow = 50_000;
    let resizeCallback = null;
    const receivedEvents = { actions: [], resizes: [], themes: [] };

    const harness = createSandboxTestHarness({
        baseGlobal: {
            ResizeObserver: class MockResizeObserver {
                constructor(cb) {
                    resizeCallback = cb;
                }
                observe() {}
                disconnect() {}
            },
        },
        modulesByPluginId: {
            "ext-host-checks": {
                activate(context) {
                    context.shell.on("resize", (p) => receivedEvents.resizes.push(p));
                    context.shell.on("theme:changed", (p) => receivedEvents.themes.push(p));
                    context.shell.registerRibbonAction({
                        id: "quick-act",
                        onClick: (p) => receivedEvents.actions.push(p),
                    });
                    return { dispose() {} };
                },
            },
        },
    });

    let fetchCount = 0;
    const sharedFetch = async (url) => {
        fetchCount += 1;
        return `/* ${url} */`;
    };
    const transport = {
        kind: "tauri",
        async pluginLogEvent(pluginId, level, event, fields, message) {
            if (level === "warn") {
                warnLogs.push({ event, message, pluginId });
            }
            return { recorded: true };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock://${pluginId}/${assetPath}`;
        },
    };
    const pluginWithHash = {
        id: "ext-host-checks",
        name: "Host checks",
        origin: "external",
        packageSha256: "a".repeat(64),
        permissions: [],
        ui: { entry: "ui/main.js", styles: "ui/main.css" },
    };

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        fetchAssetText: sharedFetch,
        globalObject: harness.globalObject,
        nomContext: { theme: "dark" },
        now: () => fakeNow,
        onFocusFromSandbox: () => {
            focusCalls += 1;
        },
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: pluginWithHash,
        surface: "background",
        transport,
    });

    // Queue slot:action BEFORE handshake finishes!
    assert.equal(handle.sendEvent("slot:action", { slotId: "quick-act" }), true);

    await handle.ready;
    await settleSandboxMessages(25);
    assert.equal(receivedEvents.actions.length, 1, "queued slot:action must flush after sandbox:mounted");
    assert.equal(fetchCount, 2, "entry + styles fetched once for hash");

    // Second mount with identical (plugin.id, packageSha256, assetPath) reuses immutable cache.
    const container2 = doc.createElement("div");
    doc.body.appendChild(container2);
    const handle2 = mountSandboxedPluginIframe(container2, {
        documentObject: doc,
        fetchAssetText: sharedFetch,
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: pluginWithHash,
        surface: "window",
        transport,
    });
    await handle2.ready;
    await settleSandboxMessages();
    assert.equal(fetchCount, 2, "second mount with identical packageSha256 must hit asset cache");

    // Focus validation: reject when activeElement is another element or window is hidden/inert.
    const otherButton = doc.createElement("button");
    doc.body.appendChild(otherButton);
    doc.activeElement = otherButton;
    const frameDoc1 = harness.frames[0].frameDocument;
    frameDoc1.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    await settleSandboxMessages();
    assert.equal(focusCalls, 0, "sandbox:focus must reject when another host element owns activeElement");

    // Visible + activeElement === iframe -> accepted; hidden tile -> rejected.
    handle.element.hidden = false;
    doc.activeElement = handle.element;
    winRoot.classList.add("is-hidden-tile");
    frameDoc1.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    await settleSandboxMessages();
    assert.equal(focusCalls, 0, "sandbox:focus must reject when window root is hidden");

    winRoot.classList.remove("is-hidden-tile");
    frameDoc1.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    await settleSandboxMessages();
    assert.equal(focusCalls, 1, "sandbox:focus must accept when activeElement === iframe and visible");

    // ResizeObserver deduplicates identical rounded dimensions.
    resizeCallback?.([{ contentRect: { height: 300.2, width: 500.4 } }]);
    resizeCallback?.([{ contentRect: { height: 300.4, width: 499.9 } }]);
    await settleSandboxMessages();
    assert.deepEqual(receivedEvents.resizes, [{ height: 300, width: 500 }]);

    // sendNomUpdate only emits theme:changed when theme actually changes.
    handle.sendNomUpdate({ theme: "dark" });
    handle.sendNomUpdate({ theme: "dark" });
    handle.sendNomUpdate({ theme: "light" });
    handle.sendNomUpdate({ theme: "light" });
    await settleSandboxMessages();
    assert.equal(receivedEvents.themes.length, 1);
    assert.equal(receivedEvents.themes[0].theme, "light");

    // Host-side plugin:error truncation (<= 512 chars) and rate limit (<= 20/sec).
    const frameWin1 = harness.frames[0].frameWindow;
    const longMsg = "E".repeat(1200);
    for (let i = 0; i < 30; i += 1) {
        frameWin1.dispatchEvent("error", { message: `${i}:${longMsg}` });
    }
    await settleSandboxMessages(25);
    assert.equal(warnLogs.length, 20, "plugin:error logging must be rate-limited to 20/sec");
    assert.ok(
        warnLogs.every((entry) => entry.message.length <= 512),
        "plugin:error messages must be truncated to <= 512 chars"
    );

    // Fatal sandbox crash clears host external drawer mirror via syncDrawers(null).
    const mirrorUpdates = [];
    const crashBox = doc.createElement("div");
    doc.body.appendChild(crashBox);
    const crashHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-fatal-mirror": {
                activate() {
                    throw new Error("Fatal crash after mount");
                },
            },
        },
    });
    const fatalHandle = mountSandboxedPluginIframe(crashBox, {
        documentObject: doc,
        entrySource: "mock-fatal",
        globalObject: crashHarness.globalObject,
        onIframeMounted: crashHarness.onSandboxIframeMounted,
        plugin: { id: "ext-fatal-mirror", name: "Fatal", origin: "external", permissions: [] },
        surface: "window",
        windowShellCallbacks: {
            syncDrawers: (payload) => mirrorUpdates.push(payload),
        },
    });
    await fatalHandle.ready;
    await settleSandboxMessages();
    assert.equal(mirrorUpdates.at(-1), null, "renderLocalPluginError must clear external drawer mirror");
    fatalHandle.dispose();

    await handle.disposeAsync();
    await handle2.disposeAsync();
});

test("ribbon_action-only external plugin mounts background sandbox and receives click events", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const receivedClicks = [];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-ribbon-only": {
                activate(context) {
                    context.shell.registerRibbonAction({
                        id: "ping-ribbon",
                        onClick: (payload) => receivedClicks.push(payload),
                    });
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
                    id: "ext-ribbon-only",
                    name: "Ribbon Only",
                    origin: "external",
                    permissions: [],
                    required: false,
                    riskLevel: "medium",
                    status: "active",
                    ui: { entry: "ui/ribbon.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            icon: "plug",
                            id: "ping-ribbon",
                            order: 20,
                            region: "ribbon_action",
                            title: "Ping ribbon",
                        },
                    ],
                },
            ];
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    try {
        await app.ready;
        await settleSandboxMessages(25);

        assert.equal(harness.frames.length, 1, "ribbon_action-only plugin must mount a background sandbox frame");
        const ribbonBtn = doc
            .getElementById("tile-ribbon-actions")
            .querySelector('[data-plugin-id="ext-ribbon-only"]');
        assert.ok(ribbonBtn);
        ribbonBtn.click();
        await settleSandboxMessages(25);
        assert.equal(receivedClicks.length, 1);
        assert.equal(receivedClicks[0].slotId, "ping-ribbon");
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("WindowShell preserves restored drawer views during mountPlugin, clamps live drawer resize, handles async dispose, and evaluates post-toggle overlay exclusion", async () => {
    const doc = createMockDocument();
    const hostContainer = doc.createElement("div");
    doc.body.appendChild(hostContainer);

    const drawerPatches = [];
    const record = {
        badge: null,
        dirty: false,
        drawerState: {
            activeBottomViewId: null,
            activeLeftViewId: "search",
            activeRightViewId: "blocks-outline",
            bottomHeightPx: 160,
            bottomOpen: false,
            leftOpen: true,
            leftWidthPx: 228,
            rightOpen: false,
            rightWidthPx: 236,
        },
        icon: "folder",
        pluginId: "app-base",
        title: "Workspace",
        typeId: "app-base:nom-workspace",
        windowId: "w-1",
        workspaceId: 1,
    };

    const shell = createWindowShell({
        callbacks: {
            onClose() {},
            onDrawerStateChange(_id, patch) {
                drawerPatches.push(patch);
            },
            onFocus() {},
            onOpenActionMenu() {},
            onStartDrawerResize() {},
            onStartWindowDrag() {},
            onToggleMaximize() {},
            onUpdateMeta() {},
        },
        documentObject: doc,
        record,
    });
    hostContainer.appendChild(shell.root);

    let resolveAsyncCleanup = null;
    shell.mountPlugin(
        {
            mount({ windowShell }) {
                windowShell.registerDrawerView("left", {
                    id: "files",
                    mount: (el) => {
                        el.textContent = "Files";
                    },
                    order: 10,
                    title: "Files",
                });
                windowShell.registerDrawerView("left", {
                    id: "search",
                    mount: (el) => {
                        el.textContent = "Search";
                    },
                    order: 20,
                    title: "Search",
                });
                windowShell.registerDrawerView("right", {
                    id: "backlinks",
                    mount: (el) => {
                        el.textContent = "Backlinks";
                    },
                    order: 10,
                    title: "Backlinks",
                });
                windowShell.registerDrawerView("right", {
                    id: "blocks-outline",
                    mount: (el) => {
                        el.textContent = "Outline";
                    },
                    order: 20,
                    title: "Outline",
                });
                return () =>
                    new Promise((resolve) => {
                        resolveAsyncCleanup = resolve;
                    });
            },
        },
        1
    );

    // Restored activeLeftViewId/activeRightViewId must survive sequential registerDrawerView calls!
    assert.equal(shell.getDrawerState().activeLeftViewId, "search");
    assert.equal(shell.getDrawerState().activeRightViewId, "blocks-outline");

    // Medium width (600px): left is docked (600 - 228 = 372 >= 250).
    shell.applyGeometry({ height: 600, width: 600, x: 0, y: 0 }, { headerMode: "auto", isMaximized: false });
    assert.equal(shell.root.dataset.drawerMode, "docked");

    // Live drawer resize clamps so center >= 250px (600 - 250 = 350px max), and syncRecord does not clobber live width mid-drag.
    const clampedLeft = shell.setDrawerWidthLive("left", 500);
    assert.equal(clampedLeft, 350);
    shell.syncRecord({ ...record, title: "Workspace Renamed" });
    assert.equal(shell.getDrawerState().leftWidthPx, 350, "syncRecord must not clobber live drawer drag width");

    // Tab bar memoization: repeated applyGeometry does not recreate tab buttons.
    const firstLeftTab = shell.root.querySelector(".tile-drawer-left .tile-drawer-tab");
    shell.applyGeometry({ height: 600, width: 600, x: 10, y: 10 }, { headerMode: "auto", isMaximized: false });
    assert.equal(shell.root.querySelector(".tile-drawer-left .tile-drawer-tab"), firstLeftTab);

    // At width=600, left is open (docked). Opening right evaluates post-toggle overlay and closes left!
    shell.toggleDrawer("right", true);
    assert.equal(shell.getDrawerState().rightOpen, true);
    assert.equal(shell.getDrawerState().leftOpen, false);

    // External drawer mirror matches overlay calculation for both-open < WINDOW_WIDE_THRESHOLD_PX and explicit drawerMode.
    shell.setExternalDrawerMirror({
        availability: { bottom: false, left: true, right: true },
        onCommand() {},
        state: { bottomOpen: false, leftOpen: true, rightOpen: true },
    });
    assert.equal(shell.root.dataset.drawerMode, "overlay");
    const explicitDockedMirror = {
        availability: { bottom: false, left: true, right: false },
        drawerMode: "docked",
        onCommand() {},
        state: { bottomOpen: false, leftOpen: true, rightOpen: false },
    };
    shell.setExternalDrawerMirror(explicitDockedMirror);
    assert.equal(shell.root.dataset.drawerMode, "docked");
    shell.setExternalDrawerMirror(null);

    // Async dispose hides/inerts root synchronously and removes it only after cleanup resolves.
    shell.dispose();
    assert.equal(shell.root.parentNode, hostContainer, "async cleanup must keep root connected until settled");
    assert.equal(shell.root.hidden, true);
    assert.equal(shell.root.classList.contains("is-hidden-tile"), true);
    resolveAsyncCleanup();
    await flushMicrotasks();
    assert.equal(shell.root.parentNode, null, "root must be removed once async cleanup settles");
});

test("TilingStage preserves gutter elements across reconciles, handles nested iframe blur focus, action menu Escape/reconcile close, and empty launchpad caching", async () => {
    const doc = createMockDocument();
    const stageContainer = doc.createElement("div");
    doc.body.appendChild(stageContainer);

    const blurListeners = new Set();
    const globalObject = {
        addEventListener(type, fn) {
            if (type === "blur") blurListeners.add(fn);
        },
        innerHeight: 800,
        innerWidth: 1200,
        removeEventListener(type, fn) {
            if (type === "blur") blurListeners.delete(fn);
        },
    };
    const store = createWorkspaceStore();
    store.registerWindowType({
        icon: "file",
        id: "core:doc",
        mount({ container }) {
            const nestedIframe = doc.createElement("iframe");
            nestedIframe.className = "mermaid-nested";
            container.appendChild(nestedIframe);
        },
        pluginId: "core",
        title: "Doc",
        windowMode: "multi",
    });

    const focusedHistory = [];
    const keyboardResizes = [];
    const stage = createTilingStage({
        container: stageContainer,
        documentObject: doc,
        globalObject,
        onFocusWindow: (id) => {
            focusedHistory.push(id);
            store.focusWindow(id, { switchWorkspace: false });
        },
        onKeyboardResizeSplit: (splitId, delta) => {
            keyboardResizes.push({ delta, splitId });
            store.setSplitRatio(store.getActiveWorkspaceId(), splitId, 0.5 + delta);
        },
        onResetSplitRatio() {},
        onSpawnType() {},
        onStartDrawerResize() {},
        onStartGutterResize() {},
        onStartWindowDrag() {},
        onWindowAction() {},
        store,
    });

    const policy = { effectiveMode: "tiled", gapPx: 6, gutterHitPx: 12, headerMode: "auto", outerGapPx: 6 };
    const stageRect = { height: 700, width: 1100, x: 0, y: 0 };

    try {
        // Empty launchpad caching: repeated reconcile with same workspace/types preserves DOM nodes.
        stage.reconcile(stageRect, policy);
        const firstEmptyCard = stageContainer.querySelector(".tile-empty-card");
        assert.ok(firstEmptyCard);
        stage.reconcile(stageRect, policy);
        assert.equal(
            stageContainer.querySelector(".tile-empty-card"),
            firstEmptyCard,
            "empty launchpad must reuse cached DOM when workspace and types are unchanged"
        );

        // Spawn two windows so a split gutter renders.
        const win1 = store.spawnWindow("core:doc", { stageRect });
        const win2 = store.spawnWindow("core:doc", { stageRect });
        stage.reconcile(stageRect, policy);

        const gutterBefore = stageContainer.querySelector(".tile-split-gutter");
        assert.ok(gutterBefore, "split gutter must render for 2 tiled windows");
        gutterBefore.focus();
        gutterBefore.dispatchEvent({ key: "ArrowRight", type: "keydown" });
        stage.reconcile(stageRect, policy);
        const gutterAfter = stageContainer.querySelector(".tile-split-gutter");
        assert.equal(gutterAfter, gutterBefore, "gutter DOM node must be updated in place without replacement");
        assert.equal(doc.activeElement, gutterBefore, "keyboard focus must remain on gutter across reconciles");
        assert.equal(keyboardResizes.length, 1);

        // Dynamically added child iframe inside win1 focuses win1 on window blur via closest(".tile-window").
        const win1Shell = stage.getWindowShell(win1.windowId);
        const dynamicIframe = doc.createElement("iframe");
        win1Shell.root.appendChild(dynamicIframe);
        doc.activeElement = dynamicIframe;
        for (const fn of blurListeners) {
            fn();
        }
        assert.equal(focusedHistory.at(-1), win1.windowId);

        // Action menu opens, closes on Escape restoring focus to anchor, and closes if window disappears in reconcile.
        const menuBtn = win1Shell.root.querySelector(".tile-window-menu-btn");
        menuBtn.click();
        assert.equal(stage.isActionMenuOpen(), true);
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(stage.isActionMenuOpen(), false);
        assert.equal(doc.activeElement, menuBtn, "Escape must restore focus to menu anchor button");

        menuBtn.click();
        assert.equal(stage.isActionMenuOpen(), true);
        store.closeWindow(win1.windowId);
        stage.reconcile(stageRect, policy);
        assert.equal(stage.isActionMenuOpen(), false, "reconcile must close action menu when owning window is removed");
        assert.ok(win2);
    } finally {
        stage.dispose();
    }
});

test("mock-external plugin tracks multiple open windows in a Set, reloads on core:config:changed, and guards concurrent ping writes", async () => {
    const mockExternalModule = await import("../../plugins/examples/mock-external/ui/mock-external.js");
    const doc = createMockDocument();
    let storedPingCount = 0;
    let setOptionCalls = 0;
    let resolvePendingWrite = null;
    let configChangedHandler = null;
    let windowMountSpec = null;

    const activated = await mockExternalModule.activate({
        config: {
            async get() {
                return storedPingCount;
            },
            async setOption(_key, value) {
                setOptionCalls += 1;
                return new Promise((resolve) => {
                    resolvePendingWrite = () => {
                        storedPingCount = value;
                        resolve({ ping_count: storedPingCount });
                    };
                });
            },
        },
        documentObject: doc,
        log: { info: async () => {} },
        plugin: { id: "mock-external" },
        shell: {
            notify() {},
            on(topic, handler) {
                if (topic === "core:config:changed") {
                    configChangedHandler = handler;
                }
                return () => {
                    if (configChangedHandler === handler) {
                        configChangedHandler = null;
                    }
                };
            },
            registerSettingsSection: () => () => {},
            registerWindowType(spec) {
                windowMountSpec = spec;
                return () => {};
            },
        },
    });

    const winContainer1 = doc.createElement("div");
    const winContainer2 = doc.createElement("div");
    const disposeWin1 = windowMountSpec.mount({
        container: winContainer1,
        windowId: "w1",
        windowShell: { registerDrawerView: () => () => {} },
        workspaceId: 1,
    });
    const disposeWin2 = windowMountSpec.mount({
        container: winContainer2,
        windowId: "w2",
        windowShell: { registerDrawerView: () => () => {} },
        workspaceId: 1,
    });

    // Closing window 1 must not drop window 2's counter ref.
    disposeWin1();

    // Concurrent clicks while write is in flight must trigger only one setOption call.
    const pingBtn2 = winContainer2.querySelector('[data-action="mock-external-ping"]');
    pingBtn2.click();
    pingBtn2.click();
    await flushMicrotasks();
    assert.equal(setOptionCalls, 1, "concurrent clicks must be guarded while ping write is in flight");
    resolvePendingWrite();
    await flushMicrotasks();
    assert.equal(
        winContainer2.querySelector('[data-mock-external-counter="true"]').textContent,
        "Recorded test pings: 1"
    );

    // core:config:changed for own plugin reloads persisted ping_count across remaining open windows.
    assert.equal(typeof configChangedHandler, "function");
    storedPingCount = 5;
    configChangedHandler({
        event: { scope: { kind: "plugin", name: "mock-external" }, type: "config_changed" },
    });
    await flushMicrotasks();
    assert.equal(
        winContainer2.querySelector('[data-mock-external-counter="true"]').textContent,
        "Recorded test pings: 5"
    );

    disposeWin2();
    activated.dispose();
});
