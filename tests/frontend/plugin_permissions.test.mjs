// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Adversarial verification of end-to-end permission enforcement across frontend plugin sandboxes,
 * App Shell APIs, file-handler Web Components, and host-tracked teardown.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import { createPluginLogApi } from "../../frontend/plugin-host/helpers.js";
import {
    activateSandboxedExternalPlugin,
} from "../../frontend/plugin-host/iframe_host.js";
import { createPluginBridgeRpcDispatcher } from "../../frontend/plugin-host/iframe_rpc.js";
import {
    createScopedPluginFilesApi,
    createScopedPluginSettingsApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
    dispatchScopedPluginCall,
} from "../../frontend/plugin-host/sandbox.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "../../frontend/plugin-host/sandbox_bootstrap.js";
import { createHttpTransport, createTauriTransport } from "../../frontend/transport/index.js";
import { TransportError } from "../../frontend/transport/normalizers.js";
import { createMockDocument, createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("createScopedPluginTransport enforces manifest permissions, pins pluginId, and strips shell-admin endpoints", async () => {
    const rawCalls = [];
    const rawTransport = {
        kind: "tauri",
        async getActiveSchema() {
            rawCalls.push("getActiveSchema");
            return { blockRules: [], entityRules: [], subBlockRules: [] };
        },
        async getSettings() {
            rawCalls.push("getSettings");
            return {
                device: { global: {}, plugins: {} },
                devicePath: "/tmp/settings.json",
                effective: { global: {}, plugins: {} },
                vaultLocal: null,
                vaultLocalPath: null,
                vaultShared: null,
                vaultSharedPath: null,
                vaultSharedWarning: null,
            };
        },
        async invokePluginCommand(pluginId, command, payload) {
            rawCalls.push({ command, op: "invokePluginCommand", payload, pluginId });
            return { ok: true };
        },
        async listEntities() {
            rawCalls.push("listEntities");
            return [];
        },
        async listPlugins() {
            rawCalls.push("listPlugins");
            return [];
        },
        async openVault() {
            rawCalls.push("openVault");
            return {};
        },
        async pluginClearLogs(pluginId) {
            rawCalls.push({ op: "pluginClearLogs", pluginId });
            return {};
        },
        async pluginSettingsGet(request) {
            rawCalls.push({
                key: request.key,
                op: "pluginSettingsGet",
                pluginId: request.pluginId,
                scope: request.scope,
                view: request.view,
            });
            return { entries: {}, value: "dark", view: request.view ?? "effective" };
        },
        async pluginGetLogs(pluginId) {
            rawCalls.push({ op: "pluginGetLogs", pluginId });
            return {};
        },
        async pluginGetSyncRulesFor(pluginId, relativePath) {
            rawCalls.push({ op: "pluginGetSyncRulesFor", pluginId, relativePath });
            return {};
        },
        async pluginLogEvent(pluginId, level, event) {
            rawCalls.push({ event, level, op: "pluginLogEvent", pluginId });
            return { recorded: true };
        },
        async pluginReadVaultFileBase64(pluginId, relativePath) {
            rawCalls.push({ op: "pluginReadVaultFileBase64", pluginId, relativePath });
            return { bytesBase64: "" };
        },
        async pluginSaveRawTextFile(pluginId, relativePath, content) {
            rawCalls.push({ content, op: "pluginSaveRawTextFile", pluginId, relativePath });
            return {};
        },
        async pluginSettingsSet(request) {
            rawCalls.push({
                bucket: request.bucket,
                key: request.key,
                op: "pluginSettingsSet",
                pluginId: request.pluginId,
                scope: request.scope,
                value: request.value,
            });
            return {
                bucket: request.bucket,
                bucketEntries: { [request.key]: request.value },
                effectiveEntries: { [request.key]: request.value },
                scope: request.scope,
            };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `plugin://${pluginId}/${assetPath}`;
        },
        resolveVaultFileUrl(relativePath) {
            return `vault://${relativePath}`;
        },
        async setAllowExternalPlugins() {
            rawCalls.push("setAllowExternalPlugins");
            return [];
        },
        async settingsSet() {
            rawCalls.push("settingsSet");
            return {};
        },
        async setGlobalWasmEnabled() {
            rawCalls.push("setGlobalWasmEnabled");
            return [];
        },
        async setPluginWasmApproval() {
            rawCalls.push("setPluginWasmApproval");
            return {};
        },
    };

    const externalPlugin = {
        id: "mock-external",
        origin: "external",
        permissions: ["settings:read", "settings:write"],
    };
    const scoped = createScopedPluginTransport(rawTransport, externalPlugin);

    // Shell-admin methods must not exist on scoped transport.
    assert.equal(scoped.setAllowExternalPlugins, undefined);
    assert.equal(scoped.setGlobalWasmEnabled, undefined);
    assert.equal(scoped.setPluginWasmApproval, undefined);
    assert.equal(scoped.settingsSet, undefined);
    assert.equal(scoped.getSettings, undefined);
    assert.equal(scoped.openVault, undefined);

    // Shell-admin commands via call() must be rejected.
    for (const blockedCommand of [
        "set_allow_external_plugins",
        "set_global_wasm_enabled",
        "set_plugin_wasm_approval",
        "settings_set",
        "get_settings",
        "open_vault",
    ]) {
        await assert.rejects(
            () => scoped.call(blockedCommand, {}),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }

    // Read-only schema introspection is available to all active plugins.
    const schema = await scoped.getActiveSchema();
    assert.deepEqual(schema, { blockRules: [], entityRules: [], subBlockRules: [] });

    // Missing manifest permissions must fail with permission_denied.
    await assert.rejects(
        () => scoped.listEntities({}),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
    await assert.rejects(
        () => scoped.readVaultFileBase64("secret.pdf"),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
    await assert.rejects(
        () => scoped.saveRawTextFile("notes.txt", "overwrite"),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
    await assert.rejects(
        () => scoped.getSyncRulesFor("notes.txt"),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
    await assert.rejects(
        () => scoped.invokePluginCommand("pdf", "inspect_pdf", {}),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
    assert.equal(scoped.resolveVaultFileUrl("secret.pdf"), null);

    // Core-only operations must fail with origin_mismatch for External plugins.
    await assert.rejects(
        () => scoped.pluginGetLogs(),
        (error) => error instanceof TransportError && error.code === "origin_mismatch"
    );
    await assert.rejects(
        () => scoped.pluginClearLogs(),
        (error) => error instanceof TransportError && error.code === "origin_mismatch"
    );
    await assert.rejects(
        () => scoped.listPlugins(),
        (error) => error instanceof TransportError && error.code === "origin_mismatch"
    );

    // Cross-scope settings writes (global or other plugin) must fail with config_scope_forbidden.
    await assert.rejects(
        () =>
            scoped.pluginSettingsSet({
                bucket: "device",
                key: "tab_width",
                pluginId: "app-base",
                scope: { kind: "global", name: "editor" },
                value: 2,
            }),
        (error) => error instanceof TransportError && error.code === "config_scope_forbidden"
    );
    await assert.rejects(
        () =>
            scoped.pluginSettingsSet({
                bucket: "device",
                key: "zoom",
                pluginId: "pdf",
                scope: { kind: "plugin", name: "pdf" },
                value: 200,
            }),
        (error) => error instanceof TransportError && error.code === "config_scope_forbidden"
    );

    // Spoofed pluginId arguments must be ignored and forcibly pinned to "mock-external".
    await scoped.pluginSettingsGet({
        key: "theme",
        pluginId: "app-base",
        scope: { kind: "global", name: "global" },
    });
    await scoped.pluginSettingsSet({
        bucket: "device",
        key: "ping_count",
        pluginId: "app-base",
        scope: { kind: "plugin", name: "mock-external" },
        value: 1,
    });
    await scoped.pluginLogEvent("app-base", "info", "spoof.attempt");
    assert.equal(
        scoped.resolvePluginAssetUrl("app-base", "ui/app-docs.js"),
        "plugin://mock-external/ui/app-docs.js"
    );

    assert.deepEqual(rawCalls, [
        "getActiveSchema",
        {
            key: "theme",
            op: "pluginSettingsGet",
            pluginId: "mock-external",
            scope: { kind: "global", name: "global" },
            view: "effective",
        },
        {
            bucket: "device",
            key: "ping_count",
            op: "pluginSettingsSet",
            pluginId: "mock-external",
            scope: { kind: "plugin", name: "mock-external" },
            value: 1,
        },
        {
            event: "spoof.attempt",
            level: "info",
            op: "pluginLogEvent",
            pluginId: "mock-external",
        },
    ]);
});

test("App Shell enforces event topic protection, window/settings ownership, and host-tracked teardown on throwing dispose", async () => {
    const doc = createMockDocumentFromIndexHtml();
    let capturedCoreContext = null;
    let capturedExternalContext = null;
    let externalStatusCalled = false;
    let observedPluginsChangedPayloads = [];
    let pushCoreEvent = null;

    const plugins = [
        {
            active: true,
            enabled: true,
            globalReadDomains: ["core", "editor", "global", "history"],
            globalWriteDomains: ["editor", "history"],
            id: "app-docs",
            name: "Documents",
            origin: "core",
            permissions: ["settings:read", "settings:write", "file:read", "file:write"],
            required: true,
            riskLevel: "low",
            status: "active",
            ui: { entry: "ui/base.js", styles: null, tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host"],
                    default: true,
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
                { id: "editor", order: 20, region: "settings", title: "Editor" },
            ],
        },
        {
            active: true,
            enabled: true,
            id: "rogue-ext",
            name: "Rogue external",
            origin: "external",
            permissions: ["settings:read"],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/rogue.js", styles: "ui/rogue.css", tagName: null },
            uiSlots: [
                {
                    default: true,
                    id: "rogue-vp",
                    order: 1,
                    placement: "top",
                    region: "window",
                    title: "Rogue",
                    windowMode: "multi",
                },
                { id: "rogue-status", order: 10, region: "top_bar", title: "Rogue" },
                { icon: "plug", id: "rogue-ribbon", order: 10, region: "ribbon_action", title: "Rogue action" },
                { id: "rogue-settings", order: 50, region: "settings", title: "Rogue" },
            ],
        },
    ];

    const transport = createSkeletonTransport({
        async listPlugins() {
            return structuredClone(plugins);
        },
        subscribeEvents(handler) {
            pushCoreEvent = handler;
            return () => {
                pushCoreEvent = null;
            };
        },
    });

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "rogue-ext": {
                activate(ctx) {
                    capturedExternalContext = ctx;
                    ctx.shell.on("custom:ping", () => {
                        externalStatusCalled = true;
                    });
                    // Deliberately throw in dispose() inside sandbox!
                    return {
                        dispose() {
                            throw new Error("Simulated faulty plugin teardown");
                        },
                    };
                },
            },
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => {
            if (url === "mock-plugin://app-docs/ui/base.js") {
                return {
                    activate(ctx) {
                        capturedCoreContext = ctx;
                        ctx.shell.mountWindowSlot("documents", ({ container }) => {
                            const el = doc.createElement("div");
                            el.textContent = "Core Workspace";
                            container.appendChild(el);
                        });
                        ctx.shell.registerSettingsSection({
                            id: "editor",
                            mount() {},
                            title: "Editor",
                        });
                        ctx.shell.on("plugins:changed", (payload) => {
                            observedPluginsChangedPayloads.push(payload);
                        });
                        return { dispose() {} };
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
        await settleSandboxMessages(30);

        assert.ok(capturedCoreContext);
        assert.ok(capturedExternalContext);
        // Core default window must remain focused despite external default=true window slot.
        const focusedWindowId = capturedCoreContext.shell.getFocusedWindowId();
        const openWindows = capturedCoreContext.shell.getOpenWindows();
        const focusedWindow = openWindows.find((item) => item.windowId === focusedWindowId);
        assert.equal(focusedWindow?.typeId, "app-docs:documents");
        assert.equal(doc.head.querySelector('[data-plugin-style="rogue-ext"]'), null);

        // External plugin cannot emit reserved core:* or shell lifecycle topics (including logging:changed) over plugin-bridge/1.
        for (const reservedTopic of [
            "core:vault:opened",
            "settings:changed",
            "logging:changed",
            "plugins:changed",
            "vault:opened",
        ]) {
            await assert.rejects(
                () => capturedExternalContext.shell.emit(reservedTopic, {}),
                (err) => err?.code === "permission_denied"
            );
        }
        // Core plugin remains allowed to emit logging:changed.
        assert.doesNotThrow(() => capturedCoreContext.shell.emit("logging:changed", { enabled: true }));

        // External plugin cannot invoke Core-only global shell actions over plugin-bridge/1.
        for (const forbiddenMethod of [
            "shell.openVault",
            "shell.openVaultSwitcher",
            "shell.rebuildIndex",
            "shell.setTheme",
            "shell.toggleTheme",
            "shell.mountWindowSlot",
            "shell.registerWindowType",
            "shell.registerSettingsSection",
        ]) {
            await assert.rejects(
                () => capturedExternalContext.bridge.request(forbiddenMethod, {}),
                (err) => err?.code === "unknown_method"
            );
        }

        // External ribbon action must NOT overwrite Shell DOM ID "ribbon-settings-button".
        const rogueRibbonButton = doc
            .getElementById("tile-ribbon-actions")
            .querySelector('[data-plugin-id="rogue-ext"]');
        assert.ok(rogueRibbonButton);
        assert.notEqual(rogueRibbonButton.id, "ribbon-settings-button");

        // Inactive external plugin cannot hijack global toast notifications while app-base owns focus.
        const toastsBefore = doc.querySelectorAll(".tile-toast").length;
        await capturedExternalContext.shell.notify("Spoofed notice", "error");
        assert.equal(doc.querySelectorAll(".tile-toast").length, toastsBefore);

        // Shell exposes accurate isModalOpen() state for Settings modal.
        assert.equal(capturedCoreContext.shell.isModalOpen(), false);
        capturedCoreContext.shell.openSettings("appearance");
        assert.equal(capturedCoreContext.shell.isModalOpen(), true);
        capturedCoreContext.shell.closeSettings();
        assert.equal(capturedCoreContext.shell.isModalOpen(), false);

        // Unloading rogue-ext via reactive plugins_changed must emit { plugins } and revoke tracked resources.
        plugins[1] = { ...plugins[1], active: false, enabled: false, status: "disabled" };
        pushCoreEvent?.({
            event: { type: "plugins_changed" },
            seq: 2,
            vaultEpoch: 0,
        });
        await settleSandboxMessages(30);
        assert.equal(observedPluginsChangedPayloads.length, 1);
        assert.ok(Array.isArray(observedPluginsChangedPayloads[0]?.plugins));
        assert.equal(
            doc.getElementById("tile-ribbon-actions").querySelector('[data-plugin-id="rogue-ext"]'),
            null
        );
        assert.equal(
            doc.getElementById("topbar-status-slot").querySelector('[data-plugin-id="rogue-ext"]'),
            null
        );
        assert.equal(
            doc.head.querySelector('[data-plugin-style="rogue-ext"]'),
            null,
            "stylesheet must not exist in host document.head"
        );
        capturedCoreContext.shell.emit("custom:ping", {});
        assert.equal(externalStatusCalled, false, "tracked event listener must be unsubscribed on unload");
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("mountPluginHostView isolates external file-handler Web Components in sandboxed iframe and enforces permissions over RPC", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    let capturedContext = null;
    let mainRealmImportCalled = false;

    const harness = createSandboxTestHarness({
        resolveModule() {
            return {};
        },
    });
    const origOnMounted = harness.onSandboxIframeMounted;
    const onIframeMounted = (info) => {
        origOnMounted(info);
        const frameDoc = harness.frames.at(-1).frameDocument;
        const origCreate = frameDoc.createElement.bind(frameDoc);
        frameDoc.createElement = (tagName) => {
            const element = origCreate(tagName);
            if (tagName === "stratomicon-limited-viewer") {
                element.setPluginContext = (ctx) => {
                    capturedContext = ctx;
                };
            }
            return element;
        };
    };

    const transport = {
        kind: "http",
        async invokePluginCommand() {
            return { ok: true };
        },
        async pluginLogEvent(pluginId, level, event) {
            return { event, level, pluginId, recorded: true };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock://${pluginId}/${assetPath}`;
        },
        async setGlobalWasmEnabled() {
            return [];
        },
    };

    const limitedFile = {
        fileName: "item.custom",
        handler: { extensions: [".custom"], mimeTypes: [], mode: "view", priority: 100 },
        hasWasm: false,
        kind: "plugin_handled",
        pluginId: "limited-viewer",
        relativePath: "item.custom",
        sizeBytes: 12,
        uiEntry: "ui/viewer.js",
        uiStyles: "ui/viewer.css",
        uiTagName: "stratomicon-limited-viewer",
        wasmEnabled: false,
    };

    const host = await mountPluginHostView(container, limitedFile, {
        fetchAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        async importModule() {
            mainRealmImportCalled = true;
        },
        onIframeMounted,
        onOpenExternally() {},
        plugin: {
            id: "limited-viewer",
            origin: "external",
            permissions: ["file:read"],
        },
        transport,
    });

    try {
        await host.ready;
        await settleSandboxMessages();
        assert.equal(mainRealmImportCalled, false, "external file handler must never run main-realm import()");
        assert.ok(container.querySelector('iframe[sandbox="allow-scripts"]'));
        assert.ok(capturedContext);
        assert.ok(capturedContext.log, "File-handler Web Component must receive plugin-attributed log API");
        assert.equal(capturedContext.transport.setGlobalWasmEnabled, undefined);
        await assert.rejects(
            () => capturedContext.transport.call("invoke_plugin_command", { command: "x", pluginId: "pdf" }),
            (error) => error?.code === "permission_denied"
        );
        await assert.rejects(
            () => capturedContext.settings.set("foo", "bar"),
            (error) => error?.code === "permission_denied"
        );
    } finally {
        host.dispose();
        await settleSandboxMessages(20);
    }

    // Failing asset fetch must render local error card without leaking any stylesheet into host document.head.
    const failedHost = await mountPluginHostView(container, limitedFile, {
        async fetchAssetText() {
            throw new Error("Module load failed");
        },
        globalObject: harness.globalObject,
        onOpenExternally() {},
        transport,
    });
    assert.equal(await failedHost.ready, false);
    assert.equal(doc.head.querySelector('[data-plugin-style="limited-viewer"]'), null);
    assert.ok(container.querySelector('[data-role="plugin-sandbox-error"]'));
    failedHost.dispose();
});

test("createScopedPluginTransport pins pluginId on workspace state methods and blocks host-only state routes", async () => {
    const observedCalls = [];
    const baseTransport = {
        kind: "tauri",
        async clearWorkspaceState() {
            return { saved: true };
        },
        async getWorkspaceState() {
            return { enabled: true, plugins: {}, shell: null, vaultEpoch: 1, vaultId: "v1" };
        },
        async pluginClearWorkspaceState(pluginId, epoch) {
            observedCalls.push({ command: "clear", epoch, pluginId });
            return { saved: true };
        },
        async pluginGetWorkspaceState(pluginId) {
            observedCalls.push({ command: "get", pluginId });
            return { data: { own: true }, updatedUtc: null, version: 1 };
        },
        async pluginSaveWorkspaceState(pluginId, version, data, epoch) {
            observedCalls.push({ command: "save", data, epoch, pluginId, version });
            return { saved: true };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock://${pluginId}/${assetPath}`;
        },
        async saveShellWorkspaceState() {
            return { saved: true };
        },
        async saveWorkspaceStateBatch() {
            return { saved: true };
        },
    };

    const scoped = createScopedPluginTransport(baseTransport, {
        id: "ext-alpha",
        origin: "external",
        permissions: [],
    });

    assert.equal(scoped.getWorkspaceState, undefined);
    assert.equal(scoped.saveShellWorkspaceState, undefined);
    assert.equal(scoped.saveWorkspaceStateBatch, undefined);
    assert.equal(scoped.clearWorkspaceState, undefined);

    // Passing a spoofed pluginId ("app-base") must always be pinned to the verified pluginId ("ext-alpha").
    assert.deepEqual(await scoped.pluginGetWorkspaceState("app-base"), {
        data: { own: true },
        updatedUtc: null,
        version: 1,
    });
    assert.deepEqual(await scoped.pluginSaveWorkspaceState("app-base", 1, { count: 2 }, 1), {
        saved: true,
    });
    assert.deepEqual(await scoped.pluginClearWorkspaceState("app-base", 1), { saved: true });
    assert.deepEqual(await scoped.call("plugin_get_workspace_state", { pluginId: "app-base" }), {
        data: { own: true },
        updatedUtc: null,
        version: 1,
    });
    for (const hostOnly of [
        "get_workspace_state",
        "save_shell_workspace_state",
        "save_workspace_state_batch",
        "clear_workspace_state",
    ]) {
        await assert.rejects(
            () => scoped.call(hostOnly, {}),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }
    assert.equal(observedCalls.length, 4);
    assert.ok(
        observedCalls.every((entry) => entry.pluginId === "ext-alpha"),
        "every workspace state call must pin pluginId to the verified caller"
    );
});

test("createScopedPluginTransport strips subscribeExternalFileDrop and rejects traversal plugin IDs on real transports", async () => {
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async () => {
            throw new Error("Unexpected HTTP call");
        },
    });
    const tauriAdapter = createTauriTransport({
        core: { async invoke() { return null; } },
    });

    for (const adapter of [httpAdapter, tauriAdapter]) {
        const scopedValid = createScopedPluginTransport(adapter, {
            id: "ext-alpha",
            origin: "external",
            permissions: [],
        });
        assert.equal(/** @type {any} */ (scopedValid).subscribeExternalFileDrop, undefined);
        await assert.rejects(
            () => scopedValid.call("subscribe_external_file_drop", {}),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );

        const scopedTraversal = createScopedPluginTransport(adapter, {
            id: "../vault",
            origin: "external",
            permissions: [],
        });
        assert.throws(
            () => scopedTraversal.resolvePluginAssetUrl("app-base", "secret.nom"),
            (error) =>
                error instanceof TransportError &&
                error.code === "invalid_request" &&
                error.transportKind === adapter.kind
        );
    }
});

test("openFileExternally and file.openExternally require os:launch for external plugins plus interactive authorization and user activation over RPC", async () => {
    const launchedPaths = [];
    const fileCallbackCalls = [];
    const rawTransport = {
        kind: "tauri",
        async openFileExternally(relativePath) {
            launchedPaths.push(relativePath);
            return null;
        },
        async pluginLogEvent() {
            return { recorded: true };
        },
        resolvePluginAssetUrl: () => null,
    };

    // Core plugin with file:read only remains allowed to open files externally.
    const corePlugin = {
        approvedHostPermissions: [],
        id: "app-base",
        origin: "core",
        permissions: ["file:read"],
    };
    const coreScoped = createScopedPluginTransport(rawTransport, corePlugin);
    await coreScoped.openFileExternally("docs/guide.pdf");
    await coreScoped.call("open_file_externally", { relativePath: "docs/readme.pdf" });
    assert.deepEqual(launchedPaths, ["docs/guide.pdf", "docs/readme.pdf"]);

    // External plugin lacking os:launch, or with undeclared/unapproved os:launch, is denied.
    const blockedExternalDescriptors = [
        { approvedHostPermissions: [], id: "ext-a", origin: "external", permissions: ["file:read"] },
        {
            approvedHostPermissions: [],
            id: "ext-b",
            origin: "external",
            permissions: ["file:read", "os:launch"],
        },
        {
            approvedHostPermissions: ["os:launch"],
            id: "ext-c",
            origin: "external",
            permissions: ["file:read"],
        },
        {
            approvedHostPermissions: ["os:launch"],
            id: "ext-d",
            origin: "external",
            permissions: ["os:launch"],
        },
    ];
    for (const descriptor of blockedExternalDescriptors) {
        const scoped = createScopedPluginTransport(rawTransport, descriptor);
        await assert.rejects(
            () => scoped.openFileExternally("docs/secret.pdf"),
            (error) => error instanceof TransportError && error.code === "permission_denied",
            `${descriptor.id} openFileExternally must be denied`
        );
        await assert.rejects(
            () => scoped.call("open_file_externally", { relativePath: "docs/secret.pdf" }),
            (error) => error instanceof TransportError && error.code === "permission_denied",
            `${descriptor.id} call(open_file_externally) must be denied`
        );
        await assert.rejects(
            () =>
                dispatchScopedPluginCall(
                    { openFileExternally: async () => null },
                    "open_file_externally",
                    { relativePath: "docs/secret.pdf" },
                    "tauri",
                    descriptor
                ),
            (error) => error instanceof TransportError && error.code === "permission_denied",
            `${descriptor.id} direct dispatchScopedPluginCall must be denied`
        );
    }

    // External plugin with BOTH file:read AND declared+approved os:launch succeeds on scoped transport.
    const approvedExternal = {
        approvedHostPermissions: ["os:launch"],
        id: "ext-approved",
        origin: "external",
        permissions: ["file:read", "os:launch"],
    };
    const approvedScoped = createScopedPluginTransport(rawTransport, approvedExternal);
    await approvedScoped.openFileExternally("docs/allowed.pdf");
    await approvedScoped.call("open_file_externally", { relativePath: "docs/allowed-call.pdf" });
    assert.deepEqual(launchedPaths, [
        "docs/guide.pdf",
        "docs/readme.pdf",
        "docs/allowed.pdf",
        "docs/allowed-call.pdf",
    ]);

    // Over plugin-bridge/1 RPC, both transport.openFileExternally and file.openExternally also
    // enforce interactive authorization + active navigator.userActivation.
    let interactiveAuthorized = false;
    const mockGlobal = { navigator: { userActivation: { isActive: false } } };
    const rpcDispatcher = createPluginBridgeRpcDispatcher({
        fileCallbacks: {
            onOpenExternally() {
                fileCallbackCalls.push("opened");
            },
        },
        globalObject: mockGlobal,
        isAlive: () => true,
        isAuthorizedInteractive: () => interactiveAuthorized,
        plugin: approvedExternal,
        scopedLog: createPluginLogApi(approvedScoped, approvedExternal.id),
        scopedSettings: createScopedPluginSettingsApi(approvedScoped, approvedExternal),
        scopedTransport: approvedScoped,
    });

    // Unauthorized interactively -> rejected.
    const unauthTransport = await rpcDispatcher.handleRequest({
        id: 1,
        method: "transport.openFileExternally",
        params: { relativePath: "docs/a.pdf" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(unauthTransport.ok, false);
    assert.equal(unauthTransport.error.code, "permission_denied");

    const unauthCall = await rpcDispatcher.handleRequest({
        id: 2,
        method: "transport.call",
        params: { args: { relativePath: "docs/a.pdf" }, command: "open_file_externally" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(unauthCall.ok, false);
    assert.equal(unauthCall.error.code, "permission_denied");

    const unauthFile = await rpcDispatcher.handleRequest({
        id: 3,
        method: "file.openExternally",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(unauthFile.ok, false);
    assert.equal(unauthFile.error.code, "permission_denied");

    // Authorized interactively, but userActivation.isActive === false -> still rejected.
    interactiveAuthorized = true;
    const noActivationTransport = await rpcDispatcher.handleRequest({
        id: 4,
        method: "transport.openFileExternally",
        params: { relativePath: "docs/a.pdf" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(noActivationTransport.ok, false);
    assert.equal(noActivationTransport.error.code, "permission_denied");

    const noActivationFile = await rpcDispatcher.handleRequest({
        id: 5,
        method: "file.openExternally",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(noActivationFile.ok, false);
    assert.equal(noActivationFile.error.code, "permission_denied");

    // Authorized interactively AND userActivation.isActive === true -> succeeds!
    mockGlobal.navigator.userActivation.isActive = true;
    const okTransport = await rpcDispatcher.handleRequest({
        id: 6,
        method: "transport.openFileExternally",
        params: { relativePath: "docs/rpc-ok.pdf" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(okTransport.ok, true);
    const okFile = await rpcDispatcher.handleRequest({
        id: 7,
        method: "file.openExternally",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(okFile.ok, true);
    assert.equal(launchedPaths.at(-1), "docs/rpc-ok.pdf");
    assert.equal(fileCallbackCalls.length, 1);

    // Unapproved external plugin calling file.openExternally over RPC must also be denied even with activation.
    const unapprovedFilePlugin = {
        approvedHostPermissions: [],
        id: "ext-no-launch",
        origin: "external",
        permissions: ["file:read"],
    };
    const unapprovedScoped = createScopedPluginTransport(rawTransport, unapprovedFilePlugin);
    const unapprovedDispatcher = createPluginBridgeRpcDispatcher({
        fileCallbacks: {
            onOpenExternally() {
                fileCallbackCalls.push("should-not-run");
            },
        },
        globalObject: mockGlobal,
        isAlive: () => true,
        isAuthorizedInteractive: () => true,
        plugin: unapprovedFilePlugin,
        scopedLog: createPluginLogApi(unapprovedScoped, unapprovedFilePlugin.id),
        scopedSettings: createScopedPluginSettingsApi(unapprovedScoped, unapprovedFilePlugin),
        scopedTransport: unapprovedScoped,
    });
    const deniedFileRes = await unapprovedDispatcher.handleRequest({
        id: 8,
        method: "file.openExternally",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(deniedFileRes.ok, false);
    assert.equal(deniedFileRes.error.code, "permission_denied");
    assert.equal(fileCallbackCalls.length, 1);

    rpcDispatcher.dispose();
    unapprovedDispatcher.dispose();
});

test("createBinaryVaultFile enforces file:write and pluginId pinning while importVaultFile is restricted to verified Core plugins", async () => {
    const calls = [];
    const rawTransport = {
        kind: "tauri",
        async pluginCreateBinaryVaultFile(pluginId, relativePath, bytesBase64) {
            calls.push({ bytesBase64, method: "createBinary", pluginId, relativePath });
            return {
                createdAtMs: null,
                entityDirective: null,
                entityId: null,
                fileName: "clip.png",
                isHidden: false,
                isNom: false,
                mimeType: "image/png",
                modifiedAtMs: null,
                relativePath,
                sizeBytes: 8,
            };
        },
        async pluginImportVaultFile(pluginId, sourcePath, targetRelativePath) {
            calls.push({ method: "importFile", pluginId, sourcePath, targetRelativePath });
            return {
                createdAtMs: null,
                entityDirective: null,
                entityId: null,
                fileName: "drop.png",
                isHidden: false,
                isNom: false,
                mimeType: "image/png",
                modifiedAtMs: null,
                relativePath: targetRelativePath,
                sizeBytes: 8,
            };
        },
        async pluginLogEvent() {
            return { recorded: true };
        },
        resolvePluginAssetUrl: () => null,
    };

    const coreImagesPlugin = {
        id: "app-media",
        origin: "core",
        permissions: ["file:read", "file:write"],
    };
    const coreScoped = createScopedPluginTransport(rawTransport, coreImagesPlugin);
    const coreFiles = createScopedPluginFilesApi(coreScoped, coreImagesPlugin);

    await coreFiles.createBinaryVaultFile("assets/clip.png", "iVBORw0KGgo=");
    await coreFiles.importVaultFile("/tmp/drop.png", "assets/drop.png");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].pluginId, "app-media");
    assert.equal(calls[1].pluginId, "app-media");

    const externalWritePlugin = {
        id: "ext-writer",
        origin: "external",
        permissions: ["file:read", "file:write"],
    };
    const externalScoped = createScopedPluginTransport(rawTransport, externalWritePlugin);
    const externalFiles = createScopedPluginFilesApi(externalScoped, externalWritePlugin);

    // External plugins with file:write may create binary files with pinned pluginId...
    await externalScoped.pluginCreateBinaryVaultFile("app-media", "assets/ext.png", "iVBORw0KGgo=");
    assert.equal(calls[2].pluginId, "ext-writer");

    // ...but MUST NEVER import arbitrary host filesystem paths.
    await assert.rejects(
        () => externalFiles.importVaultFile("/etc/passwd", "assets/stolen.txt"),
        (error) => error instanceof TransportError && error.code === "origin_mismatch"
    );

    // Read-only plugins cannot create binary files.
    const readOnlyPlugin = {
        id: "ext-readonly",
        origin: "external",
        permissions: ["file:read"],
    };
    const readOnlyScoped = createScopedPluginTransport(rawTransport, readOnlyPlugin);
    await assert.rejects(
        () => readOnlyScoped.createBinaryVaultFile("assets/denied.png", "iVBORw0KGgo="),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );

    // `call`-only rawTransport MUST pin `plugin_create_binary_vault_file` with the plugin's own ID
    // (never falling back to unscoped `create_binary_vault_file`).
    const rawCallInvocations = [];
    const callOnlyTransport = {
        kind: "http",
        async call(command, args) {
            rawCallInvocations.push({ args, command });
            return {
                createdAtMs: null,
                entityDirective: null,
                entityId: null,
                fileName: "pinned.png",
                isHidden: false,
                isNom: false,
                mimeType: "image/png",
                modifiedAtMs: null,
                relativePath: args.relativePath,
                sizeBytes: 8,
            };
        },
        resolvePluginAssetUrl: () => null,
    };
    const callOnlyScoped = createScopedPluginTransport(callOnlyTransport, externalWritePlugin);
    await callOnlyScoped.createBinaryVaultFile("assets/pinned.png", "iVBORw0KGgo=");
    assert.equal(rawCallInvocations.length, 1);
    assert.equal(rawCallInvocations[0].command, "plugin_create_binary_vault_file");
    assert.equal(rawCallInvocations[0].args.pluginId, "ext-writer");
    assert.equal(rawCallInvocations[0].args.relativePath, "assets/pinned.png");

    // External iframe bootstrap script must expose `transport.createBinaryVaultFile`.
    const { buildSandboxBootstrapScriptSource } = await import(
        "../../frontend/plugin-host/sandbox_bootstrap.js"
    );
    const bootstrapSource = buildSandboxBootstrapScriptSource();
    assert.ok(
        bootstrapSource.includes("createBinaryVaultFile: (relativePath, bytesBase64 = \"\") =>") &&
            bootstrapSource.includes('"transport.createBinaryVaultFile"'),
        "sandbox bootstrap script must expose transport.createBinaryVaultFile"
    );
});

test("app-log 0.10.0 permissions: Core-only log/telemetry/reveal routes stay blocked for external plugins and context.log supports batch + withContext safely", async () => {
    const rawCalls = [];
    const rawTransport = {
        kind: "tauri",
        async getIndexHealth() {
            rawCalls.push({ op: "getIndexHealth" });
            return { status: "current" };
        },
        async pluginGetLockTelemetry(pluginId) {
            rawCalls.push({ op: "pluginGetLockTelemetry", pluginId });
            return { overall: { count: 1 } };
        },
        async pluginGetLogsSince(pluginId, afterSeq) {
            rawCalls.push({ afterSeq, op: "pluginGetLogsSince", pluginId });
            return { fromSeq: afterSeq, lines: [], reset: false };
        },
        async pluginListLogFiles(pluginId) {
            rawCalls.push({ op: "pluginListLogFiles", pluginId });
            return [];
        },
        async pluginLogBatch(pluginId, entries) {
            rawCalls.push({ entries, op: "pluginLogBatch", pluginId });
            return { droppedCount: 0, recordedCount: entries.length };
        },
        async pluginLogEvent(pluginId, level, event, fields, message) {
            rawCalls.push({ event, fields, level, message, op: "pluginLogEvent", pluginId });
            return { recorded: true };
        },
        async pluginReadLogFile(pluginId, fileName) {
            rawCalls.push({ fileName, op: "pluginReadLogFile", pluginId });
            return { fileName, lines: [] };
        },
        async pluginResetLockTelemetry(pluginId) {
            rawCalls.push({ op: "pluginResetLockTelemetry", pluginId });
            return { overall: { count: 0 } };
        },
        async pluginRevealLogsDirectory(pluginId) {
            rawCalls.push({ op: "pluginRevealLogsDirectory", pluginId });
            return null;
        },
    };

    const appLogScoped = createScopedPluginTransport(rawTransport, {
        id: "app-log",
        origin: "core",
        permissions: ["settings:read", "settings:write", "log:read", "log:manage"],
    });
    const externalScoped = createScopedPluginTransport(rawTransport, {
        id: "ext-demo",
        origin: "external",
        permissions: ["log:read", "log:manage"],
    });

    await appLogScoped.pluginGetLogsSince("spoof", 5);
    await appLogScoped.pluginListLogFiles("spoof");
    await appLogScoped.pluginReadLogFile("spoof", "stratomicon_2026-12-26_linux_app.log");
    await appLogScoped.pluginGetLockTelemetry("spoof");
    await appLogScoped.pluginResetLockTelemetry("spoof");
    await appLogScoped.pluginRevealLogsDirectory("spoof");
    await appLogScoped.getIndexHealth();
    assert.deepEqual(
        rawCalls.map((entry) => `${entry.op}:${entry.pluginId ?? "core"}`),
        [
            "pluginGetLogsSince:app-log",
            "pluginListLogFiles:app-log",
            "pluginReadLogFile:app-log",
            "pluginGetLockTelemetry:app-log",
            "pluginResetLockTelemetry:app-log",
            "pluginRevealLogsDirectory:app-log",
            "getIndexHealth:core",
        ]
    );

    for (const command of [
        "plugin_get_logs_since",
        "plugin_list_log_files",
        "plugin_read_log_file",
        "plugin_get_lock_telemetry",
        "plugin_reset_lock_telemetry",
        "plugin_reveal_logs_directory",
    ]) {
        await assert.rejects(
            () => externalScoped.call(command, { afterSeq: 0, fileName: "a.log" }),
            (error) => error instanceof TransportError && error.code === "origin_mismatch"
        );
    }
    await assert.rejects(
        () => externalScoped.getIndexHealth(),
        (error) => error instanceof TransportError && error.code === "origin_mismatch"
    );

    // External plugins can still emit attributed batches with strict pluginId pinning.
    const batchResult = await externalScoped.pluginLogBatch("app-log", [
        { event: "ext.batch", fields: { step: 1 }, level: "info", message: "ok" },
    ]);
    assert.deepEqual(batchResult, { droppedCount: 0, recordedCount: 1 });
    assert.equal(rawCalls[rawCalls.length - 1].pluginId, "ext-demo");

    // createPluginLogApi supports withContext, batch, field coercion, and never rejects on transport failure.
    const { createPluginLogApi } = await import("../../frontend/plugin-host/helpers.js");
    const logApi = createPluginLogApi(externalScoped, "ext-demo");
    const childLog = logApi.withContext({ component: "editor", retry: 2 });
    await childLog.info("ext.child", { ok: true }, "done");
    const lastCall = rawCalls[rawCalls.length - 1];
    assert.equal(lastCall.pluginId, "ext-demo");
    assert.deepEqual(lastCall.fields, { component: "editor", ok: "true", retry: "2" });
    await childLog.trace("ext.child.trace", { focus: "win-1" }, null);
    const traceCall = rawCalls[rawCalls.length - 1];
    assert.equal(traceCall.level, "trace");
    assert.equal(traceCall.event, "ext.child.trace");
    assert.deepEqual(traceCall.fields, { component: "editor", focus: "win-1", retry: "2" });

    const failingLog = createPluginLogApi(
        {
            pluginLogBatch: () => Promise.reject(new Error("disposed")),
            pluginLogEvent: () => Promise.reject(new Error("disposed")),
        },
        "ext-demo"
    );
    assert.deepEqual(await failingLog.error("ext.fail"), { recorded: false });
    assert.deepEqual(
        await failingLog.batch([{ event: "ext.fail", level: "warn" }]),
        { droppedCount: 1, recordedCount: 0 }
    );
});

test("revealFileInExplorer enforces file:read and Core origin or approved os:launch host permission", async () => {
    const revealedPaths = [];
    const rawTransport = {
        kind: "tauri",
        async revealFileInExplorer(relativePath) {
            revealedPaths.push(relativePath);
            return null;
        },
        resolvePluginAssetUrl: () => null,
    };

    // Core plugin with file:read succeeds; Core plugin without file:read is denied.
    const coreAllowed = createScopedPluginTransport(rawTransport, {
        approvedHostPermissions: [],
        id: "app-base",
        origin: "core",
        permissions: ["file:read"],
    });
    await coreAllowed.revealFileInExplorer("notes/guide.nom");
    assert.deepEqual(revealedPaths, ["notes/guide.nom"]);

    const coreNoRead = createScopedPluginTransport(rawTransport, {
        approvedHostPermissions: [],
        id: "app-log",
        origin: "core",
        permissions: ["log:read"],
    });
    await assert.rejects(
        () => coreNoRead.revealFileInExplorer("notes/guide.nom"),
        (error) => error instanceof TransportError && error.code === "permission_denied",
        "Core plugin without file:read must be denied revealFileInExplorer"
    );

    // External plugin lacking file:read or declared+approved os:launch is denied.
    const blockedExternalDescriptors = [
        { approvedHostPermissions: [], id: "ext-read-only", origin: "external", permissions: ["file:read"] },
        {
            approvedHostPermissions: [],
            id: "ext-unapproved-launch",
            origin: "external",
            permissions: ["file:read", "os:launch"],
        },
        {
            approvedHostPermissions: ["os:launch"],
            id: "ext-undeclared-launch",
            origin: "external",
            permissions: ["file:read"],
        },
        {
            approvedHostPermissions: ["os:launch"],
            id: "ext-launch-no-read",
            origin: "external",
            permissions: ["os:launch"],
        },
    ];
    for (const descriptor of blockedExternalDescriptors) {
        const scoped = createScopedPluginTransport(rawTransport, descriptor);
        await assert.rejects(
            () => scoped.revealFileInExplorer("notes/secret.nom"),
            (error) => error instanceof TransportError && error.code === "permission_denied",
            `${descriptor.id} must be denied revealFileInExplorer`
        );
    }

    // External plugin with file:read AND declared+approved os:launch succeeds.
    const externalApproved = createScopedPluginTransport(rawTransport, {
        approvedHostPermissions: ["os:launch"],
        id: "ext-approved-reveal",
        origin: "external",
        permissions: ["file:read", "os:launch"],
    });
    await externalApproved.revealFileInExplorer("notes/allowed.nom");
    assert.deepEqual(revealedPaths, ["notes/guide.nom", "notes/allowed.nom"]);
});

test("Pass 2 audit regressions (interactive modal authorization): iframe_slots and iframe_rpc_methods enforce modal gating with settings-tab precedence", async () => {
    const launchedPaths = [];
    const plugin = {
        approvedHostPermissions: ["os:launch"],
        id: "ext-modal-auth",
        origin: "external",
        permissions: ["file:read", "os:launch"],
        ui: { entry: "ui/main.js" },
        uiSlots: [{ id: "main", region: "window", title: "Modal Auth" }],
    };
    const rawTransport = {
        kind: "tauri",
        async openFileExternally(relativePath) {
            launchedPaths.push(relativePath);
            return null;
        },
        resolvePluginAssetUrl: (id, path) => `mock-plugin://${id}/${path}`,
    };
    const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
    const scopedSettings = createScopedPluginSettingsApi(scopedTransport, plugin);
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);

    // 1. iframe_rpc_methods shellApi.getFocusedWindowId() fallback must be gated by isModalOpen().
    let explicitModalOpen = true;
    let shellModalOpen = false;
    const mockGlobal = { navigator: { userActivation: { isActive: true } } };
    const explicitModalDispatcher = createPluginBridgeRpcDispatcher({
        globalObject: mockGlobal,
        isAlive: () => true,
        isModalOpen: () => explicitModalOpen,
        plugin,
        scopedLog,
        scopedSettings,
        scopedTransport,
        shellApi: {
            getFocusedWindowId: () => "win-1",
            isModalOpen: () => shellModalOpen,
        },
    });
    try {
        const blockedByExplicitModal = await explicitModalDispatcher.handleRequest({
            id: 1,
            method: "transport.openFileExternally",
            params: { relativePath: "docs/blocked-explicit.pdf" },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(blockedByExplicitModal.ok, false);
        assert.equal(
            blockedByExplicitModal.error.code,
            "permission_denied",
            "shellApi.getFocusedWindowId fallback must reject when options.isModalOpen() is true"
        );

        explicitModalOpen = false;
        shellModalOpen = true;
        const blockedByShellModal = await explicitModalDispatcher.handleRequest({
            id: 2,
            method: "transport.openFileExternally",
            params: { relativePath: "docs/blocked-shell.pdf" },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(blockedByShellModal.ok, false);
        assert.equal(
            blockedByShellModal.error.code,
            "permission_denied",
            "shellApi.getFocusedWindowId fallback must reject when shellApi.isModalOpen() is true"
        );

        shellModalOpen = false;
        const allowedWithoutModal = await explicitModalDispatcher.handleRequest({
            id: 3,
            method: "transport.openFileExternally",
            params: { relativePath: "docs/allowed-fallback.pdf" },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(
            allowedWithoutModal.ok,
            true,
            "shellApi.getFocusedWindowId fallback must allow when no modal is open"
        );
        assert.deepEqual(launchedPaths, ["docs/allowed-fallback.pdf"]);
    } finally {
        explicitModalDispatcher.dispose();
    }

    // 2. iframe_slots isAuthorizedInteractive mirrors plugin_api.js:
    //    settings tab active -> true; else modal open -> false; else focused plugin -> true.
    let contextModalOpen = true;
    let settingsTabActive = false;
    let focusedPluginId = plugin.id;
    let capturedContext = null;
    let registeredWindowMount = null;
    const doc = createMockDocument();
    const harness = createSandboxTestHarness({
        baseGlobal: { navigator: { userActivation: { isActive: true } } },
        modulesByPluginId: {
            [plugin.id]: {
                activate(ctx) {
                    capturedContext = ctx;
                    ctx.shell.mountWindowSlot("main", () => {});
                },
            },
        },
    });
    const disposers = new Set();
    const abortController = new AbortController();
    const activation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "mock-modal-auth",
            getFocusedPluginId: () => focusedPluginId,
            getWindowShell: () => ({ setExternalDrawerMirror() {} }),
            globalObject: harness.globalObject,
            isModalOpen: () => contextModalOpen,
            isPluginSettingsTabActive: (id) => settingsTabActive && id === plugin.id,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([[plugin.id, plugin]]),
                restoreWorkspaceState: true,
                transport: rawTransport,
                vaultSnapshot: { vaultPath: "/vault" },
            },
            workspaceStore: {
                getWindow: () => null,
                updateWindowDrawerState: () => {},
            },
        },
        plugin,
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
        windowId: "w-modal-auth",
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
        await settleSandboxMessages(30);
        assert.ok(capturedContext, "sandboxed plugin context must be captured");

        // Focused plugin while an unrelated host modal is open -> must be DENIED.
        await assert.rejects(
            () => capturedContext.transport.openFileExternally("docs/denied-during-modal.pdf"),
            (error) => error.code === "permission_denied",
            "focused external plugin must be blocked from interactive launch while a host modal is open"
        );

        // Even when this plugin's own Settings tab is active, a window frame behind the open
        // Settings modal must remain DENIED (per-frame authorization + modal-before-Settings).
        settingsTabActive = true;
        focusedPluginId = "other-plugin";
        await assert.rejects(
            () => capturedContext.transport.openFileExternally("docs/denied-window-behind-settings.pdf"),
            (error) => error.code === "permission_denied",
            "window frame behind an open Settings modal must stay denied even when its settings tab is active"
        );

        // Settings tab closed and no modal open: focused plugin -> ALLOWED, unfocused -> DENIED.
        settingsTabActive = false;
        contextModalOpen = false;
        focusedPluginId = "other-plugin";
        await assert.rejects(
            () => capturedContext.transport.openFileExternally("docs/denied-unfocused.pdf"),
            (error) => error.code === "permission_denied",
            "unfocused external plugin must remain blocked when settings tab is inactive"
        );
        focusedPluginId = plugin.id;
        await capturedContext.transport.openFileExternally("docs/allowed-focused.pdf");
        assert.equal(launchedPaths.at(-1), "docs/allowed-focused.pdf");
    } finally {
        await unmountWindow();
        activation.dispose();
    }
});

test("live descriptor checks fail closed across systemFs (including getCapabilities), scoped transport os:launch, and file.openExternally", async () => {
    let liveDescriptor = {
        active: true,
        approvedHostPermissions: ["system_fs:read", "os:launch"],
        enabled: true,
        id: "ext-live-revocation",
        origin: "external",
        permissions: ["file:read", "system_fs:read", "os:launch"],
        status: "active",
    };
    const backendCalls = [];
    const rawTransport = {
        kind: "tauri",
        async openFileExternally(path) {
            backendCalls.push(["openFileExternally", path]);
            return true;
        },
        async pluginSystemFsGetCapabilities(pluginId) {
            backendCalls.push(["getCapabilities", pluginId]);
            return { canRead: true, platform: "linux" };
        },
        async pluginSystemFsListPlaces(pluginId) {
            backendCalls.push(["listPlaces", pluginId]);
            return [];
        },
        async revealFileInExplorer(path) {
            backendCalls.push(["revealFileInExplorer", path]);
            return true;
        },
    };

    const getLive = () => liveDescriptor;
    const scopedTransport = createScopedPluginTransport(rawTransport, liveDescriptor, getLive);
    const scopedSystemFs = createScopedPluginSystemFsApi(rawTransport, liveDescriptor, getLive);
    const externalOpenCalls = [];
    const dispatcher = createPluginBridgeRpcDispatcher({
        fileCallbacks: {
            onOpenExternally: () => externalOpenCalls.push("opened"),
        },
        getPluginDescriptor: getLive,
        globalObject: { navigator: { userActivation: { isActive: true } } },
        isAlive: () => true,
        isAuthorizedInteractive: () => true,
        plugin: liveDescriptor,
        scopedLog: {
            batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
            event: async () => ({ recorded: true }),
            warn: async () => ({ recorded: true }),
        },
        scopedSystemFs,
        scopedTransport,
    });
    const rpc = (id, method, params = {}) =>
        dispatcher.handleRequest({
            id,
            method,
            params,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });

    // 1. Active + approved succeeds across all paths.
    assert.equal((await rpc(1, "systemFs.getCapabilities")).ok, true);
    assert.equal((await rpc(2, "systemFs.listPlaces")).ok, true);
    assert.equal((await rpc(3, "file.openExternally")).ok, true);
    await scopedTransport.openFileExternally("notes/a.pdf");
    await scopedTransport.revealFileInExplorer("notes/a.pdf");
    await scopedTransport.call("open_file_externally", { relativePath: "notes/b.pdf" });
    assert.equal(externalOpenCalls.length, 1);

    // 2. Revoking os:launch live blocks transport.openFileExternally, revealFileInExplorer,
    //    transport.call("open_file_externally"), and file.openExternally immediately.
    liveDescriptor = {
        ...liveDescriptor,
        approvedHostPermissions: ["system_fs:read"],
    };
    await assert.rejects(
        () => scopedTransport.openFileExternally("notes/denied.pdf"),
        (error) => error?.code === "permission_denied"
    );
    await assert.rejects(
        () => scopedTransport.revealFileInExplorer("notes/denied.pdf"),
        (error) => error?.code === "permission_denied"
    );
    await assert.rejects(
        () => scopedTransport.call("open_file_externally", { relativePath: "notes/denied.pdf" }),
        (error) => error?.code === "permission_denied"
    );
    const fileOpenRevoked = await rpc(4, "file.openExternally");
    assert.equal(fileOpenRevoked.ok, false);
    assert.equal(fileOpenRevoked.error?.code, "permission_denied");

    // 3. Deactivating plugin fails closed on ALL systemFs.* methods INCLUDING systemFs.getCapabilities!
    liveDescriptor = {
        ...liveDescriptor,
        active: false,
        enabled: false,
        status: "disabled",
    };
    const capsDisabled = await rpc(5, "systemFs.getCapabilities");
    assert.equal(capsDisabled.ok, false);
    assert.equal(capsDisabled.error?.code, "plugin_disabled");
    const placesDisabled = await rpc(6, "systemFs.listPlaces");
    assert.equal(placesDisabled.ok, false);
    assert.equal(placesDisabled.error?.code, "plugin_disabled");
    await assert.rejects(
        () => scopedSystemFs.getCapabilities(),
        (error) => error?.code === "plugin_disabled"
    );

    // 4. Missing descriptor (null) also fails closed without falling back to initial descriptor.
    liveDescriptor = null;
    const capsMissing = await rpc(7, "systemFs.getCapabilities");
    assert.equal(capsMissing.ok, false);
    assert.equal(capsMissing.error?.code, "plugin_disabled");
    const fileOpenMissing = await rpc(8, "file.openExternally");
    assert.equal(fileOpenMissing.ok, false);
    assert.equal(fileOpenMissing.error?.code, "plugin_disabled");
    await assert.rejects(
        () => scopedTransport.openFileExternally("notes/null.pdf"),
        (error) => error?.code === "plugin_disabled"
    );
    assert.equal(externalOpenCalls.length, 1);
    dispatcher.dispose();
});

test("createScopedPluginTransport forwards pickFiles strictly for active Core plugins with file:write on non-HTTP transports", async () => {
    const pickedOptions = [];
    const desktopTransport = {
        kind: "tauri",
        async pickFiles(options = {}) {
            pickedOptions.push(options);
            return ["/host/media/clip.mp4"];
        },
        resolvePluginAssetUrl: () => null,
    };
    const httpTransport = {
        kind: "http",
        async pickFiles() {
            return [];
        },
        resolvePluginAssetUrl: () => null,
    };

    // 1. Active Core plugin with file:write on desktop transport succeeds.
    let liveCoreDescriptor = {
        active: true,
        enabled: true,
        id: "app-gallery",
        origin: "core",
        permissions: ["file:read", "file:write"],
        status: "active",
    };
    const coreDesktop = createScopedPluginTransport(
        desktopTransport,
        liveCoreDescriptor,
        () => liveCoreDescriptor
    );
    assert.equal(typeof coreDesktop.pickFiles, "function");
    const picked = await coreDesktop.pickFiles({ multiple: true, title: "Import" });
    assert.deepEqual(picked, ["/host/media/clip.mp4"]);
    assert.deepEqual(pickedOptions, [{ multiple: true, title: "Import" }]);

    // 2. Deactivating Core plugin live blocks pickFiles with plugin_disabled.
    liveCoreDescriptor = {
        ...liveCoreDescriptor,
        active: false,
        enabled: false,
        status: "disabled",
    };
    await assert.rejects(
        () => coreDesktop.pickFiles({ multiple: true }),
        (error) => error instanceof TransportError && error.code === "plugin_disabled"
    );

    // 3. Core plugin without file:write is denied with permission_denied.
    const coreReadOnly = createScopedPluginTransport(desktopTransport, {
        active: true,
        id: "app-media",
        origin: "core",
        permissions: ["file:read"],
    });
    await assert.rejects(
        () => coreReadOnly.pickFiles({ multiple: true }),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );

    // 4. External plugin (even with file:write) is denied with origin_mismatch.
    const externalWrite = createScopedPluginTransport(desktopTransport, {
        active: true,
        id: "ext-writer",
        origin: "external",
        permissions: ["file:read", "file:write"],
    });
    await assert.rejects(
        () => externalWrite.pickFiles({ multiple: true }),
        (error) => error instanceof TransportError && error.code === "origin_mismatch"
    );

    // 5. HTTP transport omits pickFiles so browser callers fall back cleanly to <input type="file">.
    const coreHttp = createScopedPluginTransport(httpTransport, {
        active: true,
        id: "app-gallery",
        origin: "core",
        permissions: ["file:read", "file:write"],
    });
    assert.equal(coreHttp.pickFiles, undefined);
});

test("scoped plugin files and transport enforce file:read and pin pluginId for probeVaultMedia", async () => {
    /** @type {Array<{ pluginId: string, relativePath: string }>} */
    const recorded = [];
    const rawTransport = {
        kind: "tauri",
        async pluginProbeVaultMedia(pluginId, relativePath) {
            recorded.push({ pluginId, relativePath });
            return {
                audioTracks: [],
                bitrateKbps: null,
                container: "png",
                containerBrand: null,
                declaredMime: "image/png",
                detectedMime: "image/png",
                durationMs: null,
                extension: ".png",
                extensionMismatch: false,
                image: {
                    animated: false,
                    bitDepth: 8,
                    colorSpace: "RGBA",
                    compression: "Deflate",
                    format: "png",
                    frameCountHint: null,
                    hasAlpha: true,
                    height: 64,
                    width: 64,
                },
                issues: [],
                mediaKind: "image",
                moovPlacement: null,
                sizeBytes: 128,
                subtitleTrackCount: 0,
                videoTracks: [],
            };
        },
    };

    const allowed = createScopedPluginTransport(rawTransport, {
        active: true,
        id: "app-media",
        origin: "core",
        permissions: ["file:read"],
    });
    const probeViaMethod = await allowed.pluginProbeVaultMedia("spoofed-id", "images/a.png");
    assert.equal(probeViaMethod.container, "png");
    const probeViaShort = await allowed.probeVaultMedia("images/b.png");
    assert.equal(probeViaShort.image?.width, 64);
    const probeViaCall = await allowed.call("probe_vault_media", { relativePath: "images/c.png" });
    assert.equal(/** @type {MediaProbeReport} */ (probeViaCall).mediaKind, "image");
    assert.equal(recorded.length, 3);
    assert.equal(recorded[0].pluginId, "app-media");
    assert.equal(recorded[1].pluginId, "app-media");
    assert.equal(recorded[2].pluginId, "app-media");

    const denied = createScopedPluginTransport(rawTransport, {
        active: true,
        id: "app-log",
        origin: "core",
        permissions: ["log:read"],
    });
    await assert.rejects(
        () => denied.pluginProbeVaultMedia("app-log", "images/a.png"),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
});
