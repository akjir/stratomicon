// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import { createPluginLogApi } from "../../frontend/plugin-host/helpers.js";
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
import { disposeAllLazyPluginRuntimes } from "../../frontend/plugin-host/lazy_runtime.js";
import { mountNomPluginElement, resolveBlockHandler, resolveEntityHandler } from "../../frontend/plugin-host/nom_views.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginFilesApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
} from "../../frontend/plugin-host/sandbox.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    buildSandboxFrameDocument,
    computeSha256Base64,
} from "../../frontend/plugin-host/sandbox_bootstrap.js";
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
        assert.equal(received.themes[0].tokens.bg, "#ffffff");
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
    blockHandle.update({
        onMutateBlock: (block) => mutatedBlocks.push(block),
        readOnly: false,
    });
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

        doc.activeElement = handle.element;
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
        typeId: "app-docs:documents",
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

test("CSP blocks workers/child/media and host hardens focus rate-limit/modals, error bounds, epoch staleness, nom_block redaction, CSPRNG fail-closed, handshake port cleanup, unsolicited unmount, settings namespacing, and core:resync", async () => {
    const frameDoc = buildSandboxFrameDocument();
    assert.ok(frameDoc.csp.includes("worker-src 'none'"), "CSP must include worker-src 'none'");
    assert.ok(frameDoc.csp.includes("child-src 'none'"), "CSP must include child-src 'none'");
    assert.ok(frameDoc.csp.includes("media-src 'none'"), "CSP must include media-src 'none'");

    // nom_block snapshot omits file and redacts detail to minimal enclosing metadata.
    const fullNomContext = {
        block: { directive: "chart", id: "blk1" },
        detail: {
            blocks: [{ directive: "text", id: "secret-sibling", text: "top secret" }],
            entityDirective: "document",
            entityId: "ent1234567",
            rawNom: "secret raw content",
            relativePath: "Private/Secret.nom",
            revision: "rev-9",
            title: "Project Plan",
        },
        file: { blocks: [{ id: "secret-sibling" }], entity: { id: "ent1234567" } },
    };
    const blockSnap = serializeNomContextSnapshot(fullNomContext, "nom_block");
    assert.equal("file" in blockSnap, false, "nom_block snapshot must omit file");
    assert.deepEqual(blockSnap.detail, {
        entityDirective: "document",
        entityId: "ent1234567",
        revision: "rev-9",
        title: "Project Plan",
    });
    const entitySnap = serializeNomContextSnapshot(fullNomContext, "nom_entity");
    assert.deepEqual(entitySnap.file, fullNomContext.file);
    assert.equal(entitySnap.detail.rawNom, "secret raw content");

    // CSPRNG unavailable fails closed without weak Date.now fallback.
    const doc = createMockDocument();
    const noCryptoContainer = doc.createElement("div");
    doc.body.appendChild(noCryptoContainer);
    const noCryptoHandle = mountSandboxedPluginIframe(noCryptoContainer, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: { MessageChannel, crypto: null },
        plugin: { id: "ext-no-crypto", origin: "external", permissions: [] },
        surface: "window",
    });
    assert.equal(await noCryptoHandle.ready, false, "missing CSPRNG must fail closed");
    assert.ok(noCryptoContainer.querySelector('[data-role="plugin-sandbox-error"]'));
    noCryptoHandle.dispose();

    // handleReadyMessage rejects null/undefined contentWindow and closes channel.port2 if postMessage throws.
    const portCloseContainer = doc.createElement("div");
    doc.body.appendChild(portCloseContainer);
    const msgListeners = new Set();
    let capturedNonce = null;
    let capturedIframe = null;
    let closedPort2 = false;
    class TrackingChannel {
        constructor() {
            this.port1 = { close() {}, onmessage: null, postMessage() {}, start() {} };
            this.port2 = {
                close() {
                    closedPort2 = true;
                },
            };
        }
    }
    const throwHandle = mountSandboxedPluginIframe(portCloseContainer, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: {
            MessageChannel: TrackingChannel,
            addEventListener(type, fn) {
                if (type === "message") msgListeners.add(fn);
            },
            removeEventListener(type, fn) {
                if (type === "message") msgListeners.delete(fn);
            },
        },
        handshakeTimeoutMs: 500,
        onIframeMounted({ iframe, nonce }) {
            capturedIframe = iframe;
            capturedNonce = nonce;
            iframe.contentWindow = null;
        },
        plugin: { id: "ext-port-close", origin: "external", permissions: [] },
        surface: "window",
    });
    await flushMicrotasks();
    // Both event.source and iframe.contentWindow are null -> must be ignored!
    for (const fn of [...msgListeners]) {
        fn({
            data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
            origin: "null",
            source: null,
        });
    }
    assert.equal(closedPort2, false, "null contentWindow must never pass handshake source check");
    // Now set throwing contentWindow -> channel.port2 must be closed in catch block!
    const throwingWindow = {
        postMessage() {
            throw new Error("Simulated postMessage failure");
        },
    };
    capturedIframe.contentWindow = throwingWindow;
    for (const fn of [...msgListeners]) {
        fn({
            data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
            origin: "null",
            source: throwingWindow,
        });
    }
    assert.equal(await throwHandle.ready, false);
    assert.equal(closedPort2, true, "channel.port2 must be closed when postMessage throws");
    throwHandle.dispose();

    // Focus validation (modal open, null activeElement when body exists, 20/s rate limit),
    // core:resync forwarding, unsolicited sandbox:unmounted, and finalizeTeardown syncDrawers(null).
    const focusContainer = doc.createElement("div");
    doc.body.appendChild(focusContainer);
    let modalOpen = false;
    let focusCount = 0;
    let fakeNow = 90_000;
    const syncCalls = [];
    const resyncEvents = [];
    const shellListeners = new Map();
    const focusHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-focus-hardened": {
                activate(ctx) {
                    ctx.shell.on("core:resync", (payload) => resyncEvents.push(payload));
                    return { dispose() {} };
                },
            },
        },
    });
    const focusHandle = mountSandboxedPluginIframe(focusContainer, {
        documentObject: doc,
        entrySource: "mock-focus",
        globalObject: focusHarness.globalObject,
        isModalOpen: () => modalOpen,
        now: () => fakeNow,
        onFocusFromSandbox: () => {
            focusCount += 1;
        },
        onIframeMounted: focusHarness.onSandboxIframeMounted,
        onShellEvent(topic, fn) {
            if (!shellListeners.has(topic)) shellListeners.set(topic, new Set());
            shellListeners.get(topic).add(fn);
            return () => shellListeners.get(topic)?.delete(fn);
        },
        plugin: { id: "ext-focus-hardened", origin: "external", permissions: [] },
        surface: "window",
        windowShellCallbacks: {
            syncDrawers: (payload) => syncCalls.push(payload),
        },
    });
    await focusHandle.ready;
    await settleSandboxMessages();

    const frameDoc1 = focusHarness.frames[0].frameDocument;
    // activeElement is null while doc.body exists -> rejected!
    doc.activeElement = null;
    frameDoc1.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    await settleSandboxMessages();
    assert.equal(focusCount, 0, "sandbox:focus must reject when activeElement is null and doc.body exists");

    // activeElement === iframe, but modalOpen === true -> rejected!
    doc.activeElement = focusHandle.element;
    modalOpen = true;
    frameDoc1.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    await settleSandboxMessages();
    assert.equal(focusCount, 0, "sandbox:focus must reject while host modal is open");

    // activeElement === iframe, modal closed -> rate limited to 20/s!
    modalOpen = false;
    for (let i = 0; i < 30; i += 1) {
        frameDoc1.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    }
    await settleSandboxMessages(25);
    assert.equal(focusCount, 20, "sandbox:focus must be rate-limited to 20/s");

    // Host core:resync event forwards into iframe!
    for (const fn of shellListeners.get("core:resync") ?? []) {
        fn({ event: { reason: "sequence_gap", type: "resync_required" }, seq: 42, source: "core", vaultEpoch: 7 });
    }
    await settleSandboxMessages();
    assert.equal(resyncEvents.length, 1, "host core:resync must forward to external iframe");
    assert.equal(resyncEvents[0].event.reason, "sequence_gap");

    // finalizeTeardown clears drawers with syncDrawers(null).
    syncCalls.length = 0;
    await focusHandle.disposeAsync({ immediate: true });
    assert.equal(syncCalls.at(-1), null, "finalizeTeardown must call syncDrawers(null)");

    // Unsolicited sandbox:unmounted renders local error card instead of silent teardown,
    // and invalid rpc:request id during unmounting is dropped cleanly.
    const rogueContainer = doc.createElement("div");
    doc.body.appendChild(rogueContainer);
    let roguePort2 = null;
    const rogueListeners = new Set();
    const rogueResponses = [];
    const rogueHandle = mountSandboxedPluginIframe(rogueContainer, {
        documentObject: doc,
        entrySource: "mock-rogue",
        globalObject: {
            MessageChannel,
            addEventListener(type, fn) {
                if (type === "message") rogueListeners.add(fn);
            },
            removeEventListener(type, fn) {
                if (type === "message") rogueListeners.delete(fn);
            },
        },
        onIframeMounted({ iframe, nonce }) {
            const fakeWin = {
                postMessage(_data, _origin, transfer) {
                    roguePort2 = transfer[0];
                    roguePort2.onmessage = (ev) => rogueResponses.push(ev.data);
                    roguePort2.start?.();
                },
            };
            iframe.contentWindow = fakeWin;
            queueMicrotask(() => {
                for (const fn of [...rogueListeners]) {
                    fn({
                        data: { nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
                        origin: "null",
                        source: fakeWin,
                    });
                }
            });
        },
        plugin: { id: "ext-unsolicited", origin: "external", permissions: [] },
        surface: "window",
    });
    await rogueHandle.ready;
    await settleSandboxMessages();
    roguePort2.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:unmounted" });
    await settleSandboxMessages();
    assert.ok(
        rogueContainer.querySelector('[data-role="plugin-sandbox-error"]'),
        "unsolicited sandbox:unmounted must render local error card instead of silently removing container"
    );
    roguePort2.close();
    rogueHandle.dispose({ immediate: true });

    // Unmounting rpc:request with invalid id is dropped; valid id gets plugin_unloaded.
    const unmountContainer = doc.createElement("div");
    doc.body.appendChild(unmountContainer);
    let unmountPort2 = null;
    const unmountListeners = new Set();
    const unmountResponses = [];
    const unmountHandle = mountSandboxedPluginIframe(unmountContainer, {
        documentObject: doc,
        entrySource: "mock-unmount-id",
        globalObject: {
            MessageChannel,
            addEventListener(type, fn) {
                if (type === "message") unmountListeners.add(fn);
            },
            removeEventListener(type, fn) {
                if (type === "message") unmountListeners.delete(fn);
            },
        },
        onIframeMounted({ iframe, nonce }) {
            const fakeWin = {
                postMessage(_data, _origin, transfer) {
                    unmountPort2 = transfer[0];
                    unmountPort2.onmessage = (ev) => unmountResponses.push(ev.data);
                    unmountPort2.start?.();
                },
            };
            iframe.contentWindow = fakeWin;
            queueMicrotask(() => {
                for (const fn of [...unmountListeners]) {
                    fn({
                        data: { nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
                        origin: "null",
                        source: fakeWin,
                    });
                }
            });
        },
        plugin: { id: "ext-unmount-id", origin: "external", permissions: [] },
        surface: "window",
        unmountTimeoutMs: 60,
    });
    await unmountHandle.ready;
    await settleSandboxMessages();
    const disposingPromise = unmountHandle.disposeAsync();
    unmountPort2.postMessage({
        id: { bad: "object" },
        method: "shell.getTheme",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    unmountPort2.postMessage({
        id: "valid-req-1",
        method: "shell.getTheme",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    await settleSandboxMessages(20);
    await disposingPromise;
    unmountPort2.close();
    const rpcReplies = unmountResponses.filter((m) => m?.type === "rpc:response");
    assert.equal(rpcReplies.length, 1, "malformed request id during unmount must be dropped");
    assert.equal(rpcReplies[0].id, "valid-req-1");
    assert.equal(rpcReplies[0].error.code, "plugin_unloaded");

    // Two external plugins with colliding settings slot id "general" namespace cleanly and
    // activateSandboxedExternalPlugin enforces stale_vault_epoch when activeVaultEpoch changes!
    const registeredSettings = [];
    const extContexts = new Map();
    const sharedHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-one": {
                activate(ctx) {
                    extContexts.set("ext-one", ctx);
                    ctx.shell.registerSettingsSection({
                        id: "general",
                        mount(el) {
                            el.textContent = "One";
                        },
                    });
                    return { dispose() {} };
                },
            },
            "ext-two": {
                activate(ctx) {
                    extContexts.set("ext-two", ctx);
                    ctx.shell.registerSettingsSection({
                        id: "general",
                        mount(el) {
                            el.textContent = "Two";
                        },
                    });
                    return { dispose() {} };
                },
            },
        },
    });
    const hostState = {
        activeVaultEpoch: 4,
        disposed: false,
        pluginDescriptors: new Map([
            ["ext-one", { active: true, id: "ext-one", origin: "external", permissions: [] }],
            ["ext-two", { active: true, id: "ext-two", origin: "external", permissions: [] }],
        ]),
        restoreWorkspaceState: true,
        transport: {
            kind: "tauri",
            resolvePluginAssetUrl: (id, asset) => `mock://${id}/${asset}`,
        },
        vaultSnapshot: { vaultPath: "/tmp/v1" },
    };
    const fakeShellContext = {
        documentObject: doc,
        fetchPluginAssetText: sharedHarness.fetchPluginAssetText,
        getFocusedPluginId: () => "ext-one",
        globalObject: sharedHarness.globalObject,
        isModalOpen: () => false,
        isPluginSettingsTabActive: () => false,
        on: () => () => {},
        onSandboxIframeMounted: sharedHarness.onSandboxIframeMounted,
        state: hostState,
    };
    const openedSettingsIds = [];
    const makeShellApi = () => ({
        getTheme: () => "dark",
        isModalOpen: () => false,
        openSettings: (tabId) => openedSettingsIds.push(tabId),
        registerSettingsSection(spec) {
            registeredSettings.push(spec);
            const pane = doc.createElement("div");
            doc.body.appendChild(pane);
            const dispose = spec.mount(pane);
            return () => dispose?.();
        },
    });
    const disposers1 = new Set();
    const disposers2 = new Set();
    const act1 = activateSandboxedExternalPlugin(
        fakeShellContext,
        {
            active: true,
            id: "ext-one",
            name: "One",
            origin: "external",
            permissions: [],
            ui: { entry: "ui/one.js" },
            uiSlots: [{ id: "general", order: 10, region: "settings", title: "General" }],
        },
        makeShellApi,
        disposers1,
        new AbortController(),
        () => true
    );
    const act2 = activateSandboxedExternalPlugin(
        fakeShellContext,
        {
            active: true,
            id: "ext-two",
            name: "Two",
            origin: "external",
            permissions: [],
            ui: { entry: "ui/two.js" },
            uiSlots: [{ id: "general", order: 20, region: "settings", title: "General" }],
        },
        makeShellApi,
        disposers2,
        new AbortController(),
        () => true
    );
    await settleSandboxMessages(30);
    assert.deepEqual(
        registeredSettings.map((s) => s.id),
        ["ext-one:general", "ext-two:general"],
        "external settings slot IDs must be namespaced per plugin"
    );
    assert.ok(extContexts.get("ext-one") && extContexts.get("ext-two"));
    await extContexts.get("ext-one").shell.openSettings("general");
    assert.equal(openedSettingsIds[0], "ext-one:general");

    // Advance vault epoch -> RPC on stale iframe rejects with stale_vault_epoch!
    hostState.activeVaultEpoch = 5;
    await assert.rejects(
        () => extContexts.get("ext-one").bridge.request("shell.getTheme", {}),
        (err) => err?.code === "stale_vault_epoch",
        "activateSandboxedExternalPlugin must guard RPCs with stale_vault_epoch"
    );
    act1.dispose();
    act2.dispose();
});

test("RPC dispatcher caps concurrent modals, clamps payload strings, forwards selectStem, gates windowShell.focus, redacts non-TransportError exceptions, and validates state/nom/config params", async () => {
    let resolveConfirm = null;
    const confirmSpecs = [];
    const promptSpecs = [];
    const notifyCalls = [];
    const titleCalls = [];
    let focusCalls = 0;
    let isModalOpenFlag = false;
    let authorizedFlag = false;

    const plugin = {
        approvedHostPermissions: [],
        id: "ext-rpc-strict",
        origin: "external",
        permissions: ["file:read"],
    };
    const rawTransport = {
        kind: "tauri",
        async getActiveSchema() {
            throw new TypeError("Internal secret path /home/alice/vault/secret.db");
        },
        async getEntity() {
            throw new TransportError("custom_code", "X".repeat(900), "tauri");
        },
        async pluginClearWorkspaceState() {
            return { saved: true };
        },
        async pluginSaveWorkspaceState() {
            return { saved: true };
        },
    };
    const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
    const dispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        isAuthorizedInteractive: () => authorizedFlag,
        isModalOpen: () => isModalOpenFlag,
        nomCallbacks: {
            onInputBlock() {},
            onInputFile() {},
            onMutateBlock() {},
            onMutateFile() {},
        },
        plugin,
        scopedConfig: createScopedPluginConfigApi(scopedTransport, plugin),
        scopedLog: createPluginLogApi(scopedTransport, plugin.id),
        scopedTransport,
        shellApi: {
            isModalOpen: () => isModalOpenFlag,
            notify(message, tone) {
                notifyCalls.push({ message, tone });
            },
            showConfirm(spec) {
                confirmSpecs.push(spec);
                return new Promise((resolve) => {
                    resolveConfirm = resolve;
                });
            },
            showPrompt(spec) {
                promptSpecs.push(spec);
                return Promise.resolve("ok");
            },
        },
        windowShellCallbacks: {
            focus() {
                focusCalls += 1;
            },
            setTitle(title) {
                titleCalls.push(title);
            },
        },
    });

    // 1. Concurrent interactive modals capped to 1 per plugin.
    const firstModal = dispatcher.handleRequest({
        id: "m1",
        method: "shell.showConfirm",
        params: {
            body: "B".repeat(3_000),
            cancelLabel: "C".repeat(200),
            confirmLabel: "K".repeat(200),
            title: "T".repeat(400),
        },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    await flushMicrotasks();
    const secondModal = await dispatcher.handleRequest({
        id: "m2",
        method: "shell.showPrompt",
        params: { title: "Second" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(secondModal.ok, false);
    assert.equal(secondModal.error.code, "too_many_requests");
    resolveConfirm(true);
    assert.equal((await firstModal).ok, true);

    // 2. Payload string length caps & selectStem forwarding.
    assert.equal(confirmSpecs[0].title.length, 160);
    assert.equal(confirmSpecs[0].body.length, 2000);
    assert.equal(confirmSpecs[0].confirmLabel.length, 80);
    assert.equal(confirmSpecs[0].cancelLabel.length, 80);

    await dispatcher.handleRequest({
        id: "p1",
        method: "shell.showPrompt",
        params: {
            confirmLabel: "O".repeat(120),
            defaultValue: "D".repeat(800),
            label: "L".repeat(300),
            placeholder: "P".repeat(800),
            selectStem: true,
            title: "T".repeat(300),
        },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(promptSpecs[0].selectStem, true);
    assert.equal(promptSpecs[0].title.length, 160);
    assert.equal(promptSpecs[0].confirmLabel.length, 80);
    assert.equal(promptSpecs[0].defaultValue.length, 512);
    assert.equal(promptSpecs[0].placeholder.length, 512);

    await dispatcher.handleRequest({
        id: "n1",
        method: "shell.notify",
        params: { message: "M".repeat(3000), tone: "info" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(notifyCalls[0].message.length, 2000);

    await dispatcher.handleRequest({
        id: "t1",
        method: "windowShell.setTitle",
        params: { title: "W".repeat(300) },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(titleCalls[0].length, 160);

    // 3. windowShell.focus blocked when unauthorized or modal open.
    const focusDenied = await dispatcher.handleRequest({
        id: "f1",
        method: "windowShell.focus",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(focusDenied.result, false);
    assert.equal(focusCalls, 0);

    authorizedFlag = true;
    isModalOpenFlag = true;
    const focusModalDenied = await dispatcher.handleRequest({
        id: "f2",
        method: "windowShell.focus",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(focusModalDenied.result, false);
    assert.equal(focusCalls, 0);

    isModalOpenFlag = false;
    const focusOk = await dispatcher.handleRequest({
        id: "f3",
        method: "windowShell.focus",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(focusOk.result, true);
    assert.equal(focusCalls, 1);

    // 4. Error redaction: non-TransportError hidden, TransportError clamped to 512 chars.
    const internalErr = await dispatcher.handleRequest({
        id: "e1",
        method: "transport.getActiveSchema",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(internalErr.ok, false);
    assert.equal(internalErr.error.code, "rpc_error");
    assert.equal(internalErr.error.message, "Plugin RPC operation failed.");

    const transportErr = await dispatcher.handleRequest({
        id: "e2",
        method: "transport.getEntity",
        params: { entityId: "abc" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(transportErr.ok, false);
    assert.equal(transportErr.error.code, "custom_code");
    assert.equal(transportErr.error.message.length, 512);

    // 5. Strict RPC param validation for state.save, state.clear, nom.* and empty pluginId config scope.
    for (const badVersion of [0, -1, 0x1_0000_0000, 1.5, "1"]) {
        const res = await dispatcher.handleRequest({
            id: `sv-${String(badVersion)}`,
            method: "state.save",
            params: { data: {}, version: badVersion },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(res.ok, false, `version ${String(badVersion)} must fail`);
        assert.equal(res.error.code, "invalid_params");
    }
    for (const badEpoch of [-1, 1.5, "3"]) {
        const res = await dispatcher.handleRequest({
            id: `se-${String(badEpoch)}`,
            method: "state.save",
            params: { data: {}, expectedVaultEpoch: badEpoch, version: 1 },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(res.ok, false, `epoch ${String(badEpoch)} must fail`);
        assert.equal(res.error.code, "invalid_params");
    }
    for (const [method, badParams] of [
        ["nom.inputBlock", { block: "not-an-object" }],
        ["nom.mutateBlock", { block: [1, 2] }],
        ["nom.inputFile", { file: null }],
        ["nom.mutateFile", { file: "raw" }],
    ]) {
        const res = await dispatcher.handleRequest({
            id: `nom-${method}`,
            method,
            params: badParams,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(res.ok, false, `${method} must reject non-plain-object payload`);
        assert.equal(res.error.code, "invalid_params");
    }

    assert.equal(
        filterCoreEventForPlugin(
            {
                event: { scope: { kind: "plugin", name: "_other" }, type: "config_changed" },
                seq: 1,
                source: "core",
                vaultEpoch: 1,
            },
            { id: "", permissions: ["config:read"] }
        ),
        null,
        "empty pluginId must never match _-prefixed plugin config scopes"
    );
    dispatcher.dispose();
});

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
                    ctx.shell.registerWindowType({
                        id: "main",
                        mount({ windowShell }) {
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
                        },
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

        // When globalObject.fetch IS provided, stratomicon-ui.css is fetched and cached per globalObject.
        let globalUiKitFetches = 0;
        const withFetchHarness = createSandboxTestHarness({
            baseGlobal: {
                fetch: async () => {
                    globalUiKitFetches += 1;
                    return {
                        headers: new Headers({ "content-length": "12" }),
                        ok: true,
                        status: 200,
                        text: async () => ".skit-btn{}",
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
            globalUiKitFetches,
            1,
            "globalObject.fetch must fetch stratomicon-ui.css once and reuse WeakMap cache across mounts"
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
            registerTopBarStatusItem: () => () => {},
            registerWindowType: () => () => {},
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
                    ctx.shell.registerWindowType({
                        id: "main",
                        mount() {
                            return () => {};
                        },
                    });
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
            registerTopBarStatusItem: () => () => {},
            registerWindowType: (spec) => {
                registeredWindowMount = spec.mount;
                return () => {};
            },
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
        await settleSandboxMessages(20);
        assert.equal(
            savedRecords.length,
            savesBeforeDisabled + 1,
            "captureAndFlushAll / session-state:flush must flush external sandbox providers"
        );
        await sessionStateController.resetSavedState();
        await settleSandboxMessages(20);
        assert.equal(resetCalls, 1, "resetSavedState must invoke resetToDefault on external sandbox providers");

        // 5. disposeAsync() must await pending handleUnmountStateSave promises (bounded by unmountTimeoutMs) before resolving!
        holdNextSave = true;
        capturedCtx.state.markDirty();
        let unmountResolved = false;
        const unmountPromise = unmountWindow().then(() => {
            unmountResolved = true;
        });
        await settleSandboxMessages(20);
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
        assert.equal(iframeDoc.body.querySelector(".skit-popover"), null);

        // 3. Fallback confirm focuses confirmButton.
        const confirmPromise = overlaySvc.confirm({ body: "Proceed?", title: "Confirm action" });
        const confirmBtn = iframeDoc.body.querySelector('[data-skit-dialog-confirm="true"]');
        assert.ok(confirmBtn);
        assert.equal(iframeDoc.activeElement, confirmBtn, "fallback confirm must focus confirmButton");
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
        assert.equal(iframeDoc.activeElement, promptInput, "fallback prompt must focus input");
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
                    ctx.shell.registerWindowType({
                        id: "ext-parity:main",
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
            registerSettingsSection(spec) {
                registeredSettingsSection = spec;
                return () => {};
            },
            registerWindowType(spec) {
                registeredWindowType = spec;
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
        scopedConfig: createScopedPluginConfigApi(scopedTransport, plugin),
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

    // Verify sandbox bootstrap exposes batch + withContext inside the isolated iframe script.
    const bootstrapDoc = buildSandboxFrameDocument();
    assert.ok(bootstrapDoc.scriptSource.includes("withContext:"));
    assert.ok(bootstrapDoc.scriptSource.includes('"log.batch"'));
    assert.equal(eventCalls.length, 0);
});
