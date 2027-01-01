// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Security, stability, performance, and architecture regression tests for `frontend/plugin-host/`:
 * - Fail-closed `requireExternalLaunchActivation` fallback when `navigator.userActivation` is absent
 * - `shell.openSystemFile` external launch activation gate
 * - Per-frame `isAuthorizedInteractive` binding and modal-before-Settings ordering in `iframe_slots.js`
 * - Reserved shell event prefix enforcement in `isReservedShellEventTopic` and `shell.emit`
 * - Live descriptor & active checks in `sandbox.js` URL resolvers and settings scopes
 * - Bounded LRU cap on `activeSandboxBlobUrls` and animated passthrough frame ceiling in `thumbnails.js`
 * - `file_views.js` shared Core module cache, `registerNomComponents`, and `openExternally` parity
 * - Pre-fetch `rewriteCache`, complete frozen `graphCache`, concurrent `Promise.all` bootstrap,
 *   and `createPendingBridgeRequestTracker` reverse-RPC lifecycle in `iframe_host.js`
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import { createPluginLogApi } from "../../frontend/plugin-host/helpers.js";
import { getPluginModuleRewriteCache } from "../../frontend/plugin-host/iframe_assets.js";
import {
    activateSandboxedExternalPlugin,
    mountSandboxedPluginIframe,
} from "../../frontend/plugin-host/iframe_host.js";
import { createPluginBridgeRpcDispatcher } from "../../frontend/plugin-host/iframe_rpc.js";
import {
    buildRpcMethodTable,
    recordHostTrustedInteraction,
} from "../../frontend/plugin-host/iframe_rpc_methods.js";
import { mountNomPluginElement } from "../../frontend/plugin-host/nom_views.js";
import {
    createScopedPluginSettingsApi,
    createScopedPluginTransport,
    isReservedShellEventTopic,
} from "../../frontend/plugin-host/sandbox.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    runSandboxBootstrap,
} from "../../frontend/plugin-host/sandbox_bootstrap.js";
import { createSandboxPluginContext } from "../../frontend/plugin-host/sandbox_context.js";
import { SANDBOX_KIT } from "../../frontend/plugin-host/sandbox_kit_entry.js";
import { loadPluginModuleGraph } from "../../frontend/plugin-host/sandbox_modules.js";
import { createSandboxUiAdapter } from "../../frontend/plugin-host/sandbox_ui_adapter.js";
import {
    MAX_ANIMATED_PASSTHROUGH_FRAMES,
    createSandboxThumbnailRpcHandler,
    createScopedPluginThumbnailsApi,
} from "../../frontend/plugin-host/thumbnails.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";

const PNG_1X1_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function buildMinimalGifBase64(frameCount) {
    /** @type {Array<number>} */
    const bytes = [
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
        0x01, 0x00, 0x01, 0x00, // 1x1
        0x00, 0x00, 0x00, // no GCT
    ];
    for (let index = 0; index < frameCount; index += 1) {
        bytes.push(
            0x2c, // Image Descriptor
            0x00, 0x00, 0x00, 0x00,
            0x01, 0x00, 0x01, 0x00,
            0x00, // no LCT
            0x02, // LZW min code size
            0x02, 0x4c, 0x01, // 2-byte sub-block
            0x00 // block terminator
        );
    }
    bytes.push(0x3b); // Trailer
    return Buffer.from(bytes).toString("base64");
}

test("requireExternalLaunchActivation fails closed without navigator.userActivation, accepts bounded trusted host interactions, and gates shell.openSystemFile", async () => {
    let nowMs = 10_000;
    const listeners = new Map();
    const fakeGlobal = {
        addEventListener(type, handler) {
            if (!listeners.has(type)) {
                listeners.set(type, new Set());
            }
            listeners.get(type).add(handler);
        },
        navigator: {},
        removeEventListener(type, handler) {
            listeners.get(type)?.delete(handler);
        },
    };
    const plugin = {
        approvedHostPermissions: ["os:launch", "system_fs:read"],
        id: "ext-launcher",
        origin: "external",
        permissions: ["file:read", "os:launch", "system_fs:read"],
    };
    const openedFiles = [];
    const openedSystemFiles = [];
    const rawTransport = {
        kind: "tauri",
        async openFileExternally(path) {
            openedFiles.push(path);
            return null;
        },
    };
    const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);

    const dispatcher = createPluginBridgeRpcDispatcher({
        globalObject: fakeGlobal,
        isAlive: () => true,
        isAuthorizedInteractive: () => true,
        now: () => nowMs,
        plugin,
        scopedLog,
        scopedSettings: createScopedPluginSettingsApi(scopedTransport, plugin),
        scopedTransport,
        shellApi: {
            openSystemFile(absolutePath, openOptions) {
                openedSystemFiles.push({ absolutePath, openOptions });
                return Promise.resolve(true);
            },
        },
    });

    const callRpc = (id, method, params) =>
        dispatcher.handleRequest({
            id,
            method,
            params,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });

    // 1. Without navigator.userActivation and with zero trusted interactions, BOTH openFileExternally
    //    and shell.openSystemFile fail closed with missing_user_activation.
    const deniedExternal = await callRpc(1, "transport.openFileExternally", {
        relativePath: "docs/report.pdf",
    });
    assert.equal(deniedExternal.ok, false);
    assert.equal(deniedExternal.error.code, "permission_denied");

    const deniedSystem = await callRpc(2, "shell.openSystemFile", {
        absolutePath: "/tmp/sample.pdf",
    });
    assert.equal(deniedSystem.ok, false);
    assert.equal(deniedSystem.error.code, "permission_denied");

    // 2. Untrusted pointerdown event must NOT unlock activation.
    for (const handler of listeners.get("pointerdown") ?? []) {
        handler({ isTrusted: false, type: "pointerdown" });
    }
    const stillDenied = await callRpc(3, "shell.openSystemFile", {
        absolutePath: "/tmp/sample.pdf",
    });
    assert.equal(stillDenied.ok, false);
    assert.equal(stillDenied.error.code, "permission_denied");

    // 3. Trusted host keydown unlocks activation within the 5s window.
    for (const handler of listeners.get("keydown") ?? []) {
        handler({ isTrusted: true, type: "keydown" });
    }
    const allowedSystem = await callRpc(4, "shell.openSystemFile", {
        absolutePath: "/tmp/sample.pdf",
        options: { newWindow: true },
    });
    assert.equal(allowedSystem.ok, true);
    assert.equal(allowedSystem.result, true);
    assert.equal(openedSystemFiles.length, 1);

    const allowedExternal = await callRpc(5, "transport.openFileExternally", {
        relativePath: "docs/report.pdf",
    });
    assert.equal(allowedExternal.ok, true);
    assert.deepEqual(openedFiles, ["docs/report.pdf"]);

    // 4. After window expiry (> 5_000 ms), fails closed again.
    nowMs += 5_001;
    const expiredSystem = await callRpc(6, "shell.openSystemFile", {
        absolutePath: "/tmp/sample.pdf",
    });
    assert.equal(expiredSystem.ok, false);
    assert.equal(expiredSystem.error.code, "permission_denied");

    // 5. Explicit recordHostTrustedInteraction refreshes the fallback timestamp cleanly.
    recordHostTrustedInteraction(fakeGlobal, nowMs);
    const refreshedSystem = await callRpc(7, "shell.openSystemFile", {
        absolutePath: "/tmp/sample2.pdf",
    });
    assert.equal(refreshedSystem.ok, true);
    assert.equal(openedSystemFiles.length, 2);

    dispatcher.dispose();
    assert.equal(listeners.get("pointerdown")?.size ?? 0, 0, "pointerdown listener must detach on dispose");
    assert.equal(listeners.get("keydown")?.size ?? 0, 0, "keydown listener must detach on dispose");
});

test("activateSandboxedExternalPlugin binds isAuthorizedInteractive per mounted frame and enforces modal-before-Settings isolation", async (t) => {
    const doc = createMockDocument();
    let modalOpen = false;
    let overlayModalOpen = false;
    let settingsTabActive = false;
    let focusedWindowId = "win-1";

    const plugin = {
        active: true,
        approvedHostPermissions: ["os:launch", "system_fs:read"],
        enabled: true,
        id: "ext-multi-frame",
        name: "Multi Frame",
        origin: "external",
        permissions: ["file:read", "os:launch", "system_fs:read"],
        status: "active",
        ui: { entry: "ui/main.js" },
        uiSlots: [
            { id: "main", region: "window", title: "Main" },
            { id: "prefs", region: "settings", title: "Prefs" },
        ],
    };

    const capturedContexts = new Map();
    const openSystemCalls = [];
    const harness = createSandboxTestHarness({
        resolveModule: async () => ({
            activate(ctx) {
                ctx.shell.mountWindowSlot("main", {
                    mount(winCtx) {
                        capturedContexts.set(winCtx.windowId, ctx);
                    },
                });
                ctx.shell.registerSettingsSection({
                    id: "prefs",
                    mount() {
                        capturedContexts.set("settings", ctx);
                    },
                });
            },
        }),
        testContext: t,
    });

    const registeredWindowTypes = new Map();
    const registeredSettingsSections = new Map();
    const disposers = new Set();
    const abortController = new AbortController();
    harness.globalObject.navigator = { userActivation: { isActive: true } };

    const activation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "export function activate() {}",
            getFocusedPluginId: () => plugin.id,
            globalObject: harness.globalObject,
            isModalOpen: () => modalOpen,
            isPluginSettingsTabActive: (pluginId) => settingsTabActive && pluginId === plugin.id,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            overlayController: {
                isModalOpen: () => overlayModalOpen,
            },
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([[plugin.id, plugin]]),
                restoreWorkspaceState: false,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, p) => `plugin://${id}/${p}`,
                },
                vaultSnapshot: { vaultName: "v", vaultPath: "/v" },
            },
            workspaceStore: {
                getActiveWorkspace: () => ({ focusedWindowId }),
                getWindow: () => ({ drawerState: null }),
            },
        },
        plugin,
        () => ({
            getFocusedWindowId: () => focusedWindowId,
            isModalOpen: () => modalOpen,
            openSystemFile: async (path) => {
                openSystemCalls.push(path);
                return true;
            },
            registerSettingsSection(spec) {
                registeredSettingsSections.set(spec.id, spec);
            },
        }),
        disposers,
        abortController,
        () => true,
        (typeSpec) => {
            registeredWindowTypes.set(typeSpec.id, typeSpec);
            return () => registeredWindowTypes.delete(typeSpec.id);
        }
    );
    t.after(() => {
        activation.dispose();
    });

    const winType = registeredWindowTypes.get("ext-multi-frame:main");
    const settingsSpec = registeredSettingsSections.get("ext-multi-frame:prefs");
    assert.equal(Boolean(winType && settingsSpec), true);

    const win1Container = doc.createElement("div");
    const win2Container = doc.createElement("div");
    const settingsContainer = doc.createElement("div");
    doc.body.append(win1Container, win2Container, settingsContainer);

    const stubWindowShell = () => ({
        close() {},
        focus() {},
        getMetrics: () => ({ height: 400, width: 600 }),
        setDirty() {},
        setHeaderActions() {},
        setHeaderBadge() {},
        setIcon() {},
        setSubtitle() {},
        setTitle() {},
    });
    const disposeWin1 = winType.mount({
        container: win1Container,
        windowId: "win-1",
        windowShell: stubWindowShell(),
        workspaceId: 1,
    });
    const disposeWin2 = winType.mount({
        container: win2Container,
        windowId: "win-2",
        windowShell: stubWindowShell(),
        workspaceId: 1,
    });
    const disposeSettings = settingsSpec.mount(settingsContainer);
    t.after(async () => {
        await disposeWin1?.();
        await disposeWin2?.();
        disposeSettings?.();
    });

    await waitForSandboxCondition(
        () =>
            capturedContexts.has("win-1") &&
            capturedContexts.has("win-2") &&
            capturedContexts.has("settings")
    );

    // 1. Focused win-1 passes; unfocused sibling win-2 of the SAME plugin is denied.
    modalOpen = false;
    settingsTabActive = false;
    focusedWindowId = "win-1";
    assert.equal(await capturedContexts.get("win-1").shell.openSystemFile("/tmp/a.png"), true);
    await assert.rejects(
        () => capturedContexts.get("win-2").shell.openSystemFile("/tmp/b.png"),
        (err) => err?.code === "permission_denied"
    );

    // 2. When Settings modal is open on this plugin's tab, settings frame passes,
    //    but win-1 (behind modal) is DENIED because isModalOpen() blocks non-settings frames.
    modalOpen = true;
    settingsTabActive = true;
    assert.equal(await capturedContexts.get("settings").shell.openSystemFile("/tmp/s.png"), true);
    await assert.rejects(
        () => capturedContexts.get("win-1").shell.openSystemFile("/tmp/behind-modal.png"),
        (err) => err?.code === "permission_denied"
    );

    // 3. Hidden settings container denies even when settingsTabActive is true.
    settingsContainer.hidden = true;
    await assert.rejects(
        () => capturedContexts.get("settings").shell.openSystemFile("/tmp/hidden-settings.png"),
        (err) => err?.code === "permission_denied"
    );
    settingsContainer.hidden = false;

    // 4. Overlay modal open on top of Settings denies settings frame too.
    overlayModalOpen = true;
    await assert.rejects(
        () => capturedContexts.get("settings").shell.openSystemFile("/tmp/overlay-over-settings.png"),
        (err) => err?.code === "permission_denied"
    );
    assert.deepEqual(openSystemCalls, ["/tmp/a.png", "/tmp/s.png"]);
});

test("isReservedShellEventTopic and shell.emit block all reserved host/lifecycle prefixes for external plugins", async () => {
    const reservedPrefixes = [
        "shell:custom-spoof",
        "window:custom-spoof",
        "slot:custom-spoof",
        "nom:custom-spoof",
        "memory:custom-spoof",
        "vault:custom-spoof",
        "logging:custom-spoof",
        "session-state:custom-spoof",
    ];
    for (const topic of reservedPrefixes) {
        assert.equal(
            isReservedShellEventTopic(topic),
            true,
            `${topic} must be reserved in isReservedShellEventTopic`
        );
    }
    assert.equal(isReservedShellEventTopic("logging:changed", { external: true }), true);
    assert.equal(isReservedShellEventTopic("my-plugin:ping"), false);

    const emitted = [];
    const plugin = { id: "ext-events", origin: "external", permissions: [] };
    const scopedTransport = createScopedPluginTransport({ kind: "tauri" }, plugin);
    const dispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        plugin,
        scopedLog: createPluginLogApi(scopedTransport, plugin.id),
        scopedTransport,
        shellApi: {
            emit(topic, payload) {
                emitted.push({ payload, topic });
            },
        },
    });

    for (let index = 0; index < reservedPrefixes.length; index += 1) {
        const resp = await dispatcher.handleRequest({
            id: index + 1,
            method: "shell.emit",
            params: { eventName: reservedPrefixes[index], payload: {} },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(resp.ok, false, `external shell.emit(${reservedPrefixes[index]}) must be denied`);
        assert.equal(resp.error.code, "permission_denied");
    }
    const loggingChangedResp = await dispatcher.handleRequest({
        id: 99,
        method: "shell.emit",
        params: { eventName: "logging:changed", payload: { enabled: false } },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(loggingChangedResp.ok, false);
    assert.equal(loggingChangedResp.error.code, "permission_denied");

    const allowedResp = await dispatcher.handleRequest({
        id: 100,
        method: "shell.emit",
        params: { eventName: "ext-events:ready", payload: { ok: true } },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(allowedResp.ok, true);
    assert.deepEqual(emitted, [{ payload: { ok: true }, topic: "ext-events:ready" }]);
    dispatcher.dispose();
});

test("createScopedPluginTransport enforces live descriptor active state and scope checks on URL resolvers and settings", async () => {
    let liveDescriptor = {
        active: true,
        enabled: true,
        globalReadDomains: ["sync"],
        globalWriteDomains: ["sync"],
        id: "app-live-check",
        origin: "core",
        permissions: ["file:read", "settings:read", "settings:write"],
        status: "active",
    };
    const rawTransport = {
        kind: "tauri",
        async pluginSettingsGet() {
            return { entries: { k: "v" }, value: "v" };
        },
        async pluginSettingsSet() {
            return { bucketEntries: {}, effectiveEntries: {} };
        },
        resolveVaultFileUrl: (relativePath) => `vault://${relativePath}`,
        resolveVaultThumbnailUrl: (bucket, relativePath) => `thumb://${bucket}/${relativePath}`,
    };

    const scoped = createScopedPluginTransport(rawTransport, liveDescriptor, () => liveDescriptor);
    assert.equal(scoped.resolveVaultFileUrl("a.png"), "vault://a.png");
    assert.equal(scoped.resolveVaultThumbnailUrl("sm", "a.png"), "thumb://sm/a.png");
    await scoped.pluginSettingsGet({ scope: { kind: "global", name: "sync" } });
    await scoped.pluginSettingsSet({
        bucket: "device",
        key: "enabled",
        scope: { kind: "global", name: "sync" },
        value: true,
    });

    // Revoking globalReadDomains/globalWriteDomains on the live descriptor blocks immediately.
    liveDescriptor = {
        ...liveDescriptor,
        globalReadDomains: [],
        globalWriteDomains: [],
    };
    await assert.rejects(
        () => scoped.pluginSettingsGet({ scope: { kind: "global", name: "sync" } }),
        (err) => err?.code === "config_scope_forbidden"
    );
    await assert.rejects(
        () =>
            scoped.pluginSettingsSet({
                bucket: "device",
                key: "enabled",
                scope: { kind: "global", name: "sync" },
                value: false,
            }),
        (err) => err?.code === "config_scope_forbidden"
    );

    // Deactivating the live descriptor makes URL resolvers return null and settings fail with plugin_disabled.
    liveDescriptor = {
        ...liveDescriptor,
        active: false,
        enabled: false,
        status: "disabled",
    };
    assert.equal(scoped.resolveVaultFileUrl("a.png"), null);
    assert.equal(scoped.resolveVaultThumbnailUrl("sm", "a.png"), null);
    await assert.rejects(
        () => scoped.pluginSettingsGet({ scope: { kind: "plugin", name: "app-live-check" } }),
        (err) => err?.code === "plugin_disabled"
    );
    await assert.rejects(
        () =>
            scoped.pluginSettingsSet({
                bucket: "device",
                key: "k",
                scope: { kind: "plugin", name: "app-live-check" },
                value: "v2",
            }),
        (err) => err?.code === "plugin_disabled"
    );
});

test("sandbox_context caps activeSandboxBlobUrls LRU (preserving pinned bindings) and thumbnails.js enforces animated passthrough frame ceiling", async (t) => {
    const doc = createMockDocument();
    const revokedBlobs = [];
    const loggedWarnings = [];
    let blobSeq = 0;
    const sandboxWindow = {
        Blob,
        URL: {
            createObjectURL() {
                blobSeq += 1;
                return `blob:lru-${blobSeq}`;
            },
            revokeObjectURL(url) {
                revokedBlobs.push(url);
            },
        },
        atob: globalThis.atob,
        document: doc,
    };

    const plugin = {
        id: "ext-lru-blobs",
        origin: "external",
        permissions: ["file:read"],
    };
    const overFrameGifBase64 = buildMinimalGifBase64(MAX_ANIMATED_PASSTHROUGH_FRAMES + 2);
    const smallGifBase64 = buildMinimalGifBase64(3);

    const rawTransport = {
        kind: "tauri",
        async pluginGetVaultThumbnail(_id, relativePath) {
            return {
                animated: relativePath.endsWith(".gif"),
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: false,
                contentType: "image/png",
                etag: '"static-etag"',
                height: 64,
                providerId: "os:test",
                sourceHeight: 64,
                sourceWidth: 64,
                status: "ready",
                width: 64,
            };
        },
        async pluginReadVaultFileBase64(_id, relativePath) {
            const isOverLimit = relativePath.includes("huge-frames");
            const bytesBase64 = isOverLimit ? overFrameGifBase64 : smallGifBase64;
            return {
                bytesBase64,
                mimeType: "image/gif",
                sizeBytes: Buffer.from(bytesBase64, "base64").length,
            };
        },
        resolveVaultFileUrl: (path) => `http://127.0.0.1:3847/api/files/raw/${path}`,
        resolveVaultThumbnailUrl: (size, path) =>
            `http://127.0.0.1:3847/api/thumbnails/vault/${size}/${path}`,
    };

    // 1. Animated passthrough frame ceiling in sandbox RPC handler:
    const thumbRpc = createSandboxThumbnailRpcHandler(rawTransport, plugin);
    const smallAnim = await thumbRpc({
        preserveAnimation: true,
        size: "md",
        target: { kind: "vault", relativePath: "small.gif" },
    });
    assert.equal(smallAnim.contentType, "image/gif", "small animated GIF must pass through");

    const hugeAnim = await thumbRpc({
        preserveAnimation: true,
        size: "md",
        target: { kind: "vault", relativePath: "huge-frames.gif" },
    });
    assert.equal(
        hugeAnim.contentType,
        "image/png",
        "animated GIF exceeding MAX_ANIMATED_PASSTHROUGH_FRAMES must fall back to static PNG"
    );

    // 2. Host HEAD path also enforces x-stratomicon-thumbnail-frame-count ceiling:
    const hostThumbnails = createScopedPluginThumbnailsApi(rawTransport, plugin, {
        globalObject: {
            async fetch() {
                return {
                    headers: new Headers({
                        "content-type": "image/png",
                        etag: '"head-etag"',
                        "x-stratomicon-thumbnail-animated": "true",
                        "x-stratomicon-thumbnail-cache-hit": "true",
                        "x-stratomicon-thumbnail-frame-count": String(
                            MAX_ANIMATED_PASSTHROUGH_FRAMES + 5
                        ),
                        "x-stratomicon-thumbnail-height": "64",
                        "x-stratomicon-thumbnail-provider": "os:test",
                        "x-stratomicon-thumbnail-source-height": "64",
                        "x-stratomicon-thumbnail-source-width": "64",
                        "x-stratomicon-thumbnail-width": "64",
                    }),
                    ok: true,
                    status: 200,
                };
            },
        },
    });
    const hostCapped = await hostThumbnails.request({
        preserveAnimation: true,
        size: "md",
        target: { kind: "vault", relativePath: "many-frames.gif" },
    });
    assert.equal(
        hostCapped.contentType,
        "image/png",
        "host animated passthrough must fall back to static thumbnail when frame count exceeds ceiling"
    );

    // 3. Bounded LRU cap on activeSandboxBlobUrls evicts oldest unpinned URLs with warning, keeping pinned bindImage URLs intact.
    const rpcTable = buildRpcMethodTable(
        {
            plugin,
            scopedLog: {
                batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
                event: async (level, event, fields, message) => {
                    if (level === "warn") {
                        loggedWarnings.push({ event, fields, message });
                    }
                    return { recorded: true };
                },
            },
            scopedThumbnailRpc: thumbRpc,
            scopedTransport: { call: async () => null },
        },
        new Set()
    );
    const mountedCleanups = [];
    const runtime = {
        activeRestoreWorkspaceState: false,
        activeSlotId: null,
        activeSurface: "window",
        activeTheme: "dark",
        activeVaultEpoch: 1,
        activeWindowController: null,
        activeWindowId: "win-1",
        activeWorkspaceId: 1,
        disposed: false,
        getThumbnailDiagnostics: null,
        stateDirty: false,
        stateSaveTimerId: null,
    };
    const { sandboxContext } = createSandboxPluginContext({
        activeLocalOverlayServices: new Set(),
        createWindowController: () => ({}),
        documentObject: doc,
        eventListeners: new Map(),
        flushDirtyStateProviders: () => {},
        initPayload: { hasShellApi: false, maxSandboxBlobUrls: 3, plugin },
        lifecycleSignal: new AbortController().signal,
        mountedCleanups,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        runtime,
        runtimeModules: { createSandboxUiAdapter },
        sandboxKit: SANDBOX_KIT,
        async sendRpcRequest(method, params) {
            const handler = rpcTable.get(method);
            return handler(params ?? {});
        },
        slotActionHandlers: [],
        slotActivateHandlers: [],
        stateProviders: [],
        stateSaveDebounceMs: 100,
        windowObject: sandboxWindow,
        windowOpenEntityHandlers: [],
        windowOpenVaultFileHandlers: [],
    });
    t.after(() => {
        for (const cleanup of [...mountedCleanups]) {
            cleanup();
        }
    });

    // Pin 1 blob URL via bindImage (blob:lru-1).
    const pinnedImg = doc.createElement("img");
    doc.body.appendChild(pinnedImg);
    const binding = sandboxContext.thumbnails.bindImage(pinnedImg, {
        lazy: false,
        size: "sm",
        target: { kind: "vault", relativePath: "pinned.png" },
    });
    t.after(() => binding.dispose());
    await waitForSandboxCondition(() => pinnedImg.src === "blob:lru-1");

    // Request 3 unpinned blobs (lru-2, lru-3, lru-4) under cap 3 -> lru-2 evicted, pinned lru-1 kept!
    await sandboxContext.thumbnails.request({
        size: "sm",
        target: { kind: "vault", relativePath: "u1.png" },
    });
    await sandboxContext.thumbnails.request({
        size: "sm",
        target: { kind: "vault", relativePath: "u2.png" },
    });
    await sandboxContext.thumbnails.request({
        size: "sm",
        target: { kind: "vault", relativePath: "u3.png" },
    });

    assert.deepEqual(
        revokedBlobs,
        ["blob:lru-2"],
        "oldest unpinned blob URL must be evicted while pinned bindImage blob survives"
    );
    assert.equal(runtime.getThumbnailDiagnostics().thumbnailBlobUrls, 3);
    assert.equal(
        loggedWarnings.some((entry) => entry.event === "sandbox.blob_url_lru_evicted"),
        true,
        "eviction must emit warning diagnostic"
    );
});

test("file_views shares Core module WeakMap cache, registerNomComponents hook, and openExternally parity with nom_views", async () => {
    const doc = createMockDocument();
    const fakeGlobal = {
        HTMLElement: doc.createElement("div").constructor,
        customElements: doc.customElements,
    };
    let importCalls = 0;
    let registerCalls = 0;
    let receivedUiVersion = null;
    let capturedFileContext = null;
    const openedExternallyPaths = [];

    const sharedImportModule = async () => {
        importCalls += 1;
        return {
            registerNomComponents(targetGlobal, uiKit) {
                registerCalls += 1;
                receivedUiVersion = uiKit?.version ?? null;
                if (!targetGlobal.customElements.get("strat-shared-viewer")) {
                    class SharedViewer extends targetGlobal.HTMLElement {
                        setPluginContext(ctx) {
                            if (ctx?.file) {
                                capturedFileContext = ctx;
                            }
                        }
                    }
                    targetGlobal.customElements.define("strat-shared-viewer", SharedViewer);
                }
            },
        };
    };

    const corePlugin = {
        active: true,
        enabled: true,
        id: "app-shared-test",
        name: "Shared Core",
        origin: "core",
        packageSha256: "abcdef1234567890abcdef1234567890",
        permissions: ["file:read"],
        status: "active",
        ui: { entry: "ui/shared.js" },
    };
    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl: (pluginId, entry) => `plugin://${pluginId}/${entry}`,
    };

    // 1. Mount via file_views first: imports once, calls registerNomComponents, exposes openExternally.
    const fileContainer = doc.createElement("div");
    doc.body.appendChild(fileContainer);
    const fileHandle = await mountPluginHostView(
        fileContainer,
        {
            fileName: "diagram.bin",
            handler: { extensions: [".bin"], mimeTypes: [], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: corePlugin.id,
            relativePath: "files/diagram.bin",
            sizeBytes: 128,
            uiEntry: "ui/shared.js",
            uiTagName: "strat-shared-viewer",
            wasmEnabled: false,
        },
        {
            globalObject: fakeGlobal,
            importModule: sharedImportModule,
            onOpenExternally: (path) => openedExternallyPaths.push(path),
            plugin: corePlugin,
            transport,
        }
    );

    assert.equal(importCalls, 1);
    assert.equal(registerCalls, 1);
    assert.equal(receivedUiVersion, "1.0.0");
    assert.equal(typeof capturedFileContext?.openExternally, "function");
    assert.equal(await capturedFileContext.openExternally(), true);
    assert.deepEqual(openedExternallyPaths, ["files/diagram.bin"]);

    // 2. Subsequent mountNomPluginElement with same importer + entryUrl hits the shared WeakMap cache!
    const nomContainer = doc.createElement("div");
    doc.body.appendChild(nomContainer);
    const nomHandle = await mountNomPluginElement(
        nomContainer,
        {
            handler: {
                appliesTo: ["*"],
                directive: "app-shared-test::card",
                priority: 100,
                tagName: "strat-shared-viewer",
            },
            plugin: corePlugin,
        },
        { isEditing: false, readOnly: true },
        {
            globalObject: fakeGlobal,
            importModule: sharedImportModule,
            transport,
        }
    );
    assert.equal(nomHandle !== null, true);
    assert.equal(importCalls, 1, "nom_views must hit the shared Core module WeakMap populated by file_views");

    fileHandle.dispose();
    assert.equal(await capturedFileContext.openExternally(), false, "disposed file view openExternally returns false");
    nomHandle?.dispose();
});

test("loadPluginModuleGraph hits rewriteCache before fetching, caches frozen full graphs, and sandbox_bootstrap loads entry + runtime kit concurrently", async (t) => {
    const sources = new Map([
        ["ui/entry.js", 'import { value } from "./dep.js"; export const out = value + 1;'],
        ["ui/dep.js", "export const value = 41;"],
    ]);
    const fetchedPaths = [];
    const fetchModuleText = async (path) => {
        fetchedPaths.push(path);
        return sources.get(path);
    };

    const plugin = {
        id: "ext-perf",
        packageSha256: "1234567890abcdef1234567890abcdef",
    };
    const { graphCache, rewriteCache, rewriteCacheKeyPrefix } = getPluginModuleRewriteCache(
        plugin,
        fetchModuleText
    );
    assert.equal(graphCache instanceof Map && rewriteCache instanceof Map, true);

    // 1. Cold load populates both rewriteCache and frozen graphCache.
    const budget1 = { loadedBytes: 0, loadedPaths: new Set() };
    const graph1 = await loadPluginModuleGraph({
        entryPath: "ui/entry.js",
        fetchModuleText,
        graphCache,
        rewriteCache,
        rewriteCacheKeyPrefix,
        sessionBudget: budget1,
    });
    assert.deepEqual(fetchedPaths, ["ui/entry.js", "ui/dep.js"]);
    assert.equal(Object.isFrozen(graph1), true);
    assert.equal(Object.isFrozen(graph1.modules), true);

    // 2. Second load with empty knownPaths hits graphCache with ZERO fetches while still billing sessionBudget!
    const budget2 = { loadedBytes: 0, loadedPaths: new Set() };
    const graph2 = await loadPluginModuleGraph({
        entryPath: "ui/entry.js",
        fetchModuleText,
        graphCache,
        rewriteCache,
        rewriteCacheKeyPrefix,
        sessionBudget: budget2,
    });
    assert.equal(graph2 === graph1, true, "empty knownPaths must reuse frozen cached graph object");
    assert.equal(fetchedPaths.length, 2, "graphCache hit must perform zero fetches");
    assert.equal(budget2.loadedPaths.size, 2);
    assert.equal(budget2.loadedBytes > 0, true);

    // 3. Partial load with non-empty knownPaths bypasses graphCache, checks rewriteCache BEFORE fetchModuleText,
    //    and bills rewritten.source.length without calling fetchModuleText.
    const budget3 = { loadedBytes: 0, loadedPaths: new Set(["ui/dep.js"]) };
    const graph3 = await loadPluginModuleGraph({
        entryPath: "ui/entry.js",
        fetchModuleText,
        graphCache,
        knownPaths: ["ui/dep.js"],
        rewriteCache,
        rewriteCacheKeyPrefix,
        sessionBudget: budget3,
    });
    assert.equal(fetchedPaths.length, 2, "rewriteCache hit must skip fetchModuleText");
    assert.equal(graph3.modules.length, 1);
    assert.equal(budget3.loadedBytes, graph3.modules[0].source.length);

    // 4. Budget overflow is still enforced on graphCache hit without mutating sessionBudget.
    const tinyBudget = { loadedBytes: 0, loadedPaths: new Set() };
    await assert.rejects(
        () =>
            loadPluginModuleGraph({
                entryPath: "ui/entry.js",
                fetchModuleText,
                graphCache,
                maxTotalBytes: 5,
                rewriteCache,
                rewriteCacheKeyPrefix,
                sessionBudget: tinyBudget,
            }),
        (err) => err?.code === "plugin_module_limit_exceeded"
    );
    assert.equal(tinyBudget.loadedPaths.size, 0);
    assert.equal(tinyBudget.loadedBytes, 0);

    // 5. sandbox_bootstrap starts plugin module import and loadRuntimeSandboxKit concurrently via Promise.all.
    const iframeDoc = createMockDocument();
    const rootDiv = iframeDoc.createElement("div");
    rootDiv.id = "plugin-root";
    iframeDoc.body.appendChild(rootDiv);
    let resolveLoadModule = null;
    let loadModuleStarted = false;
    let runtimeKitBlobCreated = false;

    const origCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = (blob) => {
        runtimeKitBlobCreated = true;
        return origCreateObjectUrl.call(URL, blob);
    };
    t.after(() => {
        URL.createObjectURL = origCreateObjectUrl;
    });

    const listeners = new Map();
    const parentMessages = [];
    const nonce = "0123456789abcdef0123456789abcdef";
    const fakeParent = {
        postMessage(msg) {
            parentMessages.push(msg);
        },
    };
    const iframeWin = {
        Blob,
        URL,
        addEventListener(type, fn) {
            listeners.set(type, fn);
        },
        location: { hash: `#nonce=${nonce}`, pathname: "/sandbox", search: "" },
        parent: fakeParent,
        removeEventListener(type) {
            listeners.delete(type);
        },
    };
    const channel = new MessageChannel();
    const portMessages = [];
    channel.port1.onmessage = (ev) => portMessages.push(ev.data);
    channel.port1.start();

    runSandboxBootstrap(
        iframeWin,
        iframeDoc,
        {
            loadModule() {
                loadModuleStarted = true;
                return new Promise((resolve) => {
                    resolveLoadModule = resolve;
                });
            },
        },
        {
            createSandboxDomBootstrap: () => ({
                appendInlineStyle() {},
                applyThemeSnapshot: () => ({ cssVars: {}, theme: "dark", tokens: {} }),
                mountCustomElement: () => null,
            }),
            createSandboxPluginContext: () => ({
                buildFileHandlerContext: () => ({}),
                buildNomBaseContext: () => ({}),
                buildNomContextProxy: () => ({}),
                sandboxContext: {},
            }),
            createSandboxUiAdapter,
            createSandboxWindowController: () => ({}),
            createSandboxWindowTransferController: () => ({}),
            // Omit sandboxKit so loadRuntimeSandboxKit materializes sandboxRuntimeModules concurrently!
            shellIcons: {},
        }
    );

    const initListener = listeners.get("message");
    assert.equal(typeof initListener, "function");
    initListener({
        data: {
            entrySource: "export function activate() {}",
            nonce,
            plugin: { id: "ext-concurrent", origin: "external", permissions: [] },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            sandboxRuntimeEntryPath: "runtime/kit.js",
            sandboxRuntimeModules: [
                {
                    path: "runtime/kit.js",
                    source: "export const SANDBOX_KIT = {};",
                    staticDeps: [],
                    staticReplacements: [],
                },
            ],
            surface: "background",
            type: "host:init",
        },
        ports: [channel.port2],
        source: fakeParent,
    });

    await waitForSandboxCondition(() => loadModuleStarted && runtimeKitBlobCreated);
    assert.equal(
        runtimeKitBlobCreated,
        true,
        "loadRuntimeSandboxKit must start concurrently before plugin entry import resolves"
    );
    resolveLoadModule?.({ activate() {} });
    await waitForSandboxCondition(() =>
        portMessages.some((msg) => msg?.type === "sandbox:mounted")
    );
    channel.port1.postMessage({
        event: "unmount",
        payload: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "host:event",
    });
    channel.port1.close();
});

test("iframe_host shared pending reverse-RPC tracker settles replies, rearms during open modals, and clears on disposal", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let modalOpen = true;
    let modalCheckCount = 0;
    let releaseBeforeClose = null;
    const isModalOpen = () => {
        modalCheckCount += 1;
        return modalOpen;
    };
    const harness = createSandboxTestHarness({
        resolveModule: async () => ({
            activate(ctx) {
                ctx.shell.mountWindowSlot("main", {
                    mount(winCtx) {
                        winCtx.windowShell.onBeforeClose(
                            () =>
                                new Promise((resolve) => {
                                    releaseBeforeClose = resolve;
                                })
                        );
                        winCtx.windowShell.onCaptureCloseState(() => ({ scrollY: 42 }));
                    },
                });
            },
        }),
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        beforeCloseTimeoutMs: 25,
        documentObject: doc,
        entryPath: "ui/rev.js",
        entrySource: "export function activate() {}",
        globalObject: harness.globalObject,
        isModalOpen,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            id: "ext-rev-tracker",
            origin: "external",
            permissions: [],
            uiSlots: [{ id: "main", region: "window", title: "Main" }],
        },
        shellApi: { isModalOpen },
        slotId: "main",
        surface: "window",
        transport: { kind: "tauri" },
        windowId: "win-rev-1",
    });
    t.after(() => handle.dispose({ immediate: true }));
    await handle.ready;
    await waitForSandboxCondition(() => handle.isInitialized);
    await settleSandboxMessages();

    // 1. Capture close state resolves via shared tracker.
    const captured = await handle.requestCaptureCloseState(200);
    assert.deepEqual(captured, { scrollY: 42 });

    // 2. Before-close check rearms while modalOpen is true (> 25ms) and settles when sandbox replies false.
    const beforeClosePromise = handle.requestBeforeClose(25);
    await waitForSandboxCondition(() => modalCheckCount >= 1 && typeof releaseBeforeClose === "function");
    assert.equal(typeof releaseBeforeClose, "function", "before-close check must remain pending while modal is open");
    releaseBeforeClose(false);
    assert.equal(await beforeClosePromise, false);
    modalOpen = false;

    // 3. Pending reverse-RPC resolves cleanly to fallback when handle is disposed.
    releaseBeforeClose = null;
    const secondPending = handle.requestBeforeClose(500);
    await waitForSandboxCondition(() => typeof releaseBeforeClose === "function");
    handle.dispose({ immediate: true });
    assert.equal(await secondPending, true);
});
