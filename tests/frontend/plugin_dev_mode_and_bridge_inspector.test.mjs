// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createPluginBridgeDiagnosticsCollector } from "../../frontend/plugin-host/bridge_diagnostics.js";
import { createPluginBridgeRpcDispatcher } from "../../frontend/plugin-host/iframe_rpc.js";
import { createScopedPluginTransport } from "../../frontend/plugin-host/sandbox.js";
import { createShellHost } from "../../frontend/shell/host.js";
import { createShellHostActions } from "../../frontend/shell/host_actions.js";
import { createHttpTransport, createTauriTransport } from "../../frontend/transport/index.js";
import { renderPluginsOverview } from "../../frontend/views/plugins.js";
import { createLogViewerController } from "../../plugins/core/app-log/ui/log_viewer.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

function makeExternalDevPlugin(overrides = {}) {
    return {
        active: true,
        approvedHostPermissions: [],
        blockHandlers: [],
        declarativeViewDiagnostics: [],
        declarativeViews: [],
        description: "Live development sandbox plugin",
        devMode: true,
        devTrustActive: true,
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        globalReadDomains: [],
        globalWriteDomains: [],
        hostPermissionsDeclared: [],
        id: "ext-dev-tool",
        linkHandlers: [],
        missingDependencies: [],
        name: "Dev Tool",
        origin: "external",
        packageSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        permissions: ["file:read"],
        required: false,
        requires: [],
        riskLevel: "medium",
        rulesets: [],
        status: "active",
        thumbnailProviders: [],
        ui: {
            entry: "ui/dev-tool.js",
            styles: null,
            tagName: null,
        },
        uiSlots: [
            {
                capabilities: [],
                default: false,
                entry: null,
                icon: "plug",
                id: "panel",
                minHeight: 180,
                minWidth: 240,
                order: 30,
                placement: "top",
                region: "window",
                styles: null,
                tagName: null,
                title: "Dev Tool",
                windowMode: "multi",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        views: [],
        wasmApproved: false,
        wasmDeclared: false,
        wasmMode: "none",
        ...overrides,
    };
}

function makeCorePlugin(id, overrides = {}) {
    return {
        active: true,
        approvedHostPermissions: [],
        blockHandlers: [],
        declarativeViewDiagnostics: [],
        declarativeViews: [],
        description: `${id} core plugin`,
        devMode: false,
        devTrustActive: false,
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        globalReadDomains: [],
        globalWriteDomains: [],
        hostPermissionsDeclared: [],
        id,
        linkHandlers: [],
        missingDependencies: [],
        name: id,
        origin: "core",
        packageSha256: "core-sha",
        permissions: ["file:read"],
        required: true,
        requires: [],
        riskLevel: "low",
        rulesets: [],
        status: "active",
        thumbnailProviders: [],
        ui: {
            entry: `ui/${id}.js`,
            styles: null,
            tagName: null,
        },
        uiSlots: [
            {
                capabilities: [],
                default: id === "app-anchor",
                entry: null,
                icon: "file-text",
                id: "main",
                minHeight: 180,
                minWidth: 240,
                order: 10,
                placement: "top",
                region: "window",
                styles: null,
                tagName: null,
                title: id,
                windowMode: "multi",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        views: [],
        wasmApproved: false,
        wasmDeclared: false,
        wasmMode: "none",
        ...overrides,
    };
}

test("reloadExternalPlugins works across Tauri and HTTP transports, normalizes devMode/devTrustActive, stays off ScopedPluginTransport, and backs host_actions.reloadPlugins", async () => {
    const tauriInvokes = [];
    const rawDescriptor = {
        active: true,
        devMode: true,
        devTrustActive: true,
        enabled: true,
        id: "ext-live",
        name: "Live Plugin",
        origin: "external",
        riskLevel: "medium",
        status: "active",
    };

    const tauriTransport = createTauriTransport({
        core: {
            async invoke(command, payload) {
                tauriInvokes.push({ command, payload });
                if (command === "reload_external_plugins") {
                    return [rawDescriptor];
                }
                return [];
            },
        },
        event: {
            async listen() {
                return () => {};
            },
        },
    });

    const tauriReloaded = await tauriTransport.reloadExternalPlugins();
    assert.equal(tauriInvokes.length, 1, "Tauri reloadExternalPlugins must invoke once");
    assert.equal(
        tauriInvokes[0].command,
        "reload_external_plugins",
        "Tauri reloadExternalPlugins must call reload_external_plugins command"
    );
    assert.equal(tauriReloaded.length, 1, "Tauri reloadExternalPlugins must return normalized descriptors");
    assert.equal(tauriReloaded[0].devMode, true, "Tauri normalizer must preserve devMode");
    assert.equal(tauriReloaded[0].devTrustActive, true, "Tauri normalizer must preserve devTrustActive");

    const httpRequests = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init) {
            httpRequests.push({ method: init?.method, url: String(url) });
            return new Response(
                JSON.stringify([
                    {
                        ...rawDescriptor,
                        devMode: false,
                        devTrustActive: false,
                    },
                ]),
                {
                    headers: { "content-type": "application/json" },
                    status: 200,
                }
            );
        },
    });

    const httpReloaded = await httpTransport.reloadExternalPlugins();
    assert.equal(httpRequests.length, 1, "HTTP reloadExternalPlugins must send one request");
    assert.equal(httpRequests[0].method, "POST", "HTTP reloadExternalPlugins must use POST");
    assert.equal(
        httpRequests[0].url,
        "http://127.0.0.1:3847/api/plugins/reload",
        "HTTP reloadExternalPlugins must hit /api/plugins/reload"
    );
    assert.equal(httpReloaded[0].devMode, false, "HTTP normalizer must coerce devMode boolean");
    assert.equal(
        httpReloaded[0].devTrustActive,
        false,
        "HTTP normalizer must coerce devTrustActive boolean"
    );

    await assert.rejects(
        () => tauriTransport.call("reload_external_plugins", {}),
        (error) => error?.code === "unknown_command",
        "reload_external_plugins must never be plugin-callable through transport.call()"
    );
    const scoped = createScopedPluginTransport(tauriTransport, makeExternalDevPlugin());
    assert.equal(
        "reloadExternalPlugins" in scoped,
        false,
        "ScopedPluginTransport must never expose reloadExternalPlugins"
    );

    let reloadCallCount = 0;
    let listCallCount = 0;
    const reconciledSnapshots = [];
    const hostState = {
        activeVaultEpoch: 1,
        disposed: false,
        language: "en",
        pluginDescriptors: new Map(),
        ribbonOrder: [],
        transport: {
            async listPlugins() {
                listCallCount += 1;
                return [makeExternalDevPlugin({ packageSha256: "fallback-sha" })];
            },
            async reloadExternalPlugins() {
                reloadCallCount += 1;
                return [makeExternalDevPlugin({ packageSha256: "reloaded-sha" })];
            },
        },
        vaultTransitionGeneration: 0,
    };

    const actions = createShellHostActions({
        closeShortcutsModal: () => {},
        documentObject: createMockDocument(),
        emit: () => {},
        getFastSwitcher: () => null,
        getLatestPolicy: () => null,
        getPluginManager: () => ({
            async reconcileUiPlugins(list) {
                reconciledSnapshots.push(list.map((entry) => entry.packageSha256));
            },
        }),
        getSettingsController: () => ({
            async refreshFileHandlers() {},
            setPlugins() {},
        }),
        getStageRect: () => ({ height: 600, width: 800, x: 0, y: 0 }),
        getTilingStage: () => null,
        isModalOpen: () => false,
        isShortcutsModalOpen: () => false,
        notify: () => {},
        openShortcutsModal: () => {},
        overlayController: {},
        reconcileShellView: () => {},
        renderTopBar: () => {},
        state: hostState,
        workspaceStore: {
            getActiveWorkspace: () => null,
            getActiveWorkspaceId: () => 1,
            getAllWindows: () => [],
            getWorkspaceWindows: () => [],
        },
    });

    const first = await actions.reloadPlugins();
    assert.equal(reloadCallCount, 1, "host_actions.reloadPlugins must call reloadExternalPlugins when present");
    assert.equal(listCallCount, 0, "host_actions.reloadPlugins must not call listPlugins when reloadExternalPlugins exists");
    assert.equal(first[0]?.packageSha256, "reloaded-sha", "host_actions.reloadPlugins must return reloaded descriptors");

    hostState.transport = {
        async listPlugins() {
            listCallCount += 1;
            return [makeExternalDevPlugin({ packageSha256: "fallback-sha" })];
        },
    };
    const fallback = await actions.reloadPlugins();
    assert.equal(listCallCount, 1, "host_actions.reloadPlugins must fall back to listPlugins on mock transports");
    assert.equal(fallback[0]?.packageSha256, "fallback-sha", "fallback reload must return listPlugins descriptors");
    assert.equal(reconciledSnapshots.length, 2, "both reload passes must reconcile UI plugins");
});

test("renderPluginsOverview renders DEV badge and in-memory trust notice strictly for devMode plugins", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const devPlugin = makeExternalDevPlugin({
        devMode: true,
        devTrustActive: true,
        id: "ext-dev-one",
        name: "Dev One",
    });
    const regularPlugin = makeExternalDevPlugin({
        devMode: false,
        devTrustActive: false,
        id: "ext-regular-one",
        name: "Regular One",
    });

    renderPluginsOverview(container, [devPlugin, regularPlugin], {
        allowExternalPlugins: true,
        expandedPluginIds: new Set(["ext-dev-one", "ext-regular-one"]),
        globalWasmEnabled: false,
        onToggleExternalApproval: () => {},
        onToggleGlobalWasm: () => {},
        onTogglePluginEnabled: () => {},
    });

    const devCard = container.querySelector('[data-plugin-id="ext-dev-one"]');
    const regularCard = container.querySelector('[data-plugin-id="ext-regular-one"]');
    assert.equal(Boolean(devCard), true, "dev plugin card must render");
    assert.equal(Boolean(regularCard), true, "regular plugin card must render");

    const devBadges = devCard.querySelectorAll('[data-role="plugin-dev-badge"]');
    assert.equal(devBadges.length, 2, "dev plugin must render DEV badge in summary and expanded details");
    assert.equal(devBadges[0].textContent, "DEV", "DEV badge text must be DEV");
    assert.equal(
        devBadges[0].classList.contains("plugin-dev-badge"),
        true,
        "DEV badge must carry plugin-dev-badge class"
    );

    const devNotice = devCard.querySelector('[data-role="plugin-dev-notice"]');
    assert.equal(Boolean(devNotice), true, "dev plugin must render dev session trust notice");
    assert.equal(
        devNotice.textContent.toLowerCase().includes("saved settings") &&
            devNotice.textContent.toLowerCase().includes("in memory"),
        true,
        "dev notice must clarify in-memory session trust without modifying saved settings"
    );

    assert.equal(
        regularCard.querySelectorAll('[data-role="plugin-dev-badge"]').length,
        0,
        "non-dev plugin must not render DEV badge"
    );
    assert.equal(
        regularCard.querySelector('[data-role="plugin-dev-notice"]') === null,
        true,
        "non-dev plugin must not render dev session trust notice"
    );
});

test("live packageSha256 hot-reload preserves tiled windowId, BSP split geometry, and restored registerStateProvider state while disabling closes windows", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    let currentSha = "1111111111111111111111111111111111111111111111111111111111111111";
    let currentEnabled = true;
    let currentActive = true;
    let currentBuildTag = "v1";
    let liveCursorLine = 42;
    const restoredPayloads = [];
    const mountedBuildTags = [];

    const anchorPlugin = makeCorePlugin("app-anchor");
    const buildPluginList = () => [
        anchorPlugin,
        makeExternalDevPlugin({
            active: currentActive,
            enabled: currentEnabled,
            id: "ext-hot",
            name: "Hot Plugin",
            packageSha256: currentSha,
            status: currentActive ? "active" : "disabled",
        }),
    ];

    const harness = createSandboxTestHarness({
        resolveModule() {
            const buildTag = currentBuildTag;
            return {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("panel", ({ container, windowShell }) => {
                        mountedBuildTags.push(buildTag);
                        const label = ctx.documentObject.createElement("div");
                        label.textContent = `build:${buildTag}`;
                        container.replaceChildren(label);
                        const stateHandle = windowShell.registerStateProvider({
                            capture: () => ({
                                buildAtCapture: buildTag,
                                cursorLine: liveCursorLine,
                                query: "alpha",
                            }),
                            restore(saved) {
                                restoredPayloads.push({
                                    buildTag,
                                    data: saved?.data ?? null,
                                    version: saved?.version ?? 0,
                                });
                            },
                            version: 2,
                        });
                        if (buildTag === "v1") {
                            stateHandle.markDirty();
                        }
                    });
                    return { dispose() {} };
                },
            };
        },
        testContext: t,
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return buildPluginList();
        },
        async reloadExternalPlugins() {
            return buildPluginList();
        },
    });

    const app = createShellHost({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async () => ({
            activate(ctx) {
                ctx.shell.mountWindowSlot("main", ({ container }) => {
                    container.textContent = "Anchor";
                });
                return { dispose() {} };
            },
        }),
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        sessionStateDebounceMs: 5_000,
    });
    t.after(() => app.dispose());
    await app.bootstrap(transport);

    const spawned = app.workspaceStore.spawnWindow("ext-hot:panel", {
        placement: "right",
    });
    assert.equal(Boolean(spawned), true, "external dev window must spawn");
    const initialWindowId = spawned.windowId;
    app.workspaceStore.updateWindowDrawerState(initialWindowId, { leftOpen: true });

    const rootBefore = app.workspaceStore.getActiveWorkspace().root;
    assert.equal(rootBefore?.type, "split", "workspace must have a split tree before hot-reload");
    app.workspaceStore.setSplitRatio(1, rootBefore.id, 0.35);

    await waitForSandboxCondition(
        () => mountedBuildTags.includes("v1"),
        "initial v1 external plugin iframe should mount"
    );
    await settleSandboxMessages();

    // Update code + packageSha256 and trigger real "Reload plugins" button inside Settings -> Plugins.
    liveCursorLine = 99;
    currentBuildTag = "v2";
    currentSha = "2222222222222222222222222222222222222222222222222222222222222222";
    const reloadButton = doc.querySelector('[data-action="reload-plugins"]');
    assert.equal(Boolean(reloadButton), true, "Settings -> Plugins must render [data-action=\"reload-plugins\"]");
    reloadButton.click();

    await waitForSandboxCondition(
        () =>
            mountedBuildTags.includes("v2") &&
            restoredPayloads.some((entry) => entry.buildTag === "v2"),
        "hot-reloaded v2 external iframe should remount and restore flushed window state"
    );
    await settleSandboxMessages();

    const preservedWindow = app.workspaceStore.getWindow(initialWindowId);
    assert.equal(Boolean(preservedWindow), true, "hot-reloaded window must keep its exact windowId");
    assert.equal(
        preservedWindow.typeId,
        "ext-hot:panel",
        "hot-reloaded window must keep its typeId"
    );
    assert.equal(
        preservedWindow.drawerState.leftOpen,
        true,
        "hot-reloaded window must preserve drawer state"
    );

    const rootAfter = app.workspaceStore.getActiveWorkspace().root;
    assert.equal(rootAfter?.type, "split", "BSP split tree must survive hot-reload");
    assert.equal(
        Math.abs((rootAfter?.ratio ?? 0) - 0.35) < 0.001,
        true,
        `BSP split ratio must remain 0.35 after hot-reload (got ${rootAfter?.ratio})`
    );

    const v2Restore = restoredPayloads.find((entry) => entry.buildTag === "v2");
    assert.equal(v2Restore?.data?.cursorLine, 99, "v2 iframe must restore flushed cursorLine state");
    assert.equal(v2Restore?.data?.query, "alpha", "v2 iframe must restore flushed query state");
    assert.equal(v2Restore?.version, 2, "v2 iframe must restore state version");

    // Regular disablement must still close and unregister all plugin windows completely.
    currentEnabled = false;
    currentActive = false;
    doc.querySelector('[data-action="reload-plugins"]').click();
    await waitForSandboxCondition(
        () => app.workspaceStore.getWindow(initialWindowId) === null,
        "disabling external plugin must close its open window"
    );
    assert.equal(
        app.workspaceStore.getWindowType("ext-hot:panel") === null,
        true,
        "disabling external plugin must unregister its window type"
    );
});

test("bridge diagnostics collector enforces circular bounds, tracks rate limits, and never leaks params/results/secrets", async () => {
    let fakeNowMs = 1_000;
    const collector = createPluginBridgeDiagnosticsCollector({
        maxEntries: 16,
        now: () => fakeNowMs,
    });

    for (let index = 0; index < 20; index += 1) {
        fakeNowMs += 10;
        collector.recordRpc(
            /** @type {any} */ ({
                durationMs: 2.5,
                inflightCount: 1,
                method: `transport.call_${index}`,
                params: { secretPassword: "TOP_SECRET_PASSWORD_123" },
                payloadBytes: 128,
                pluginId: "ext-alpha",
                rateLimit: 120,
                result: { bearerToken: "SUPER_SECRET_BEARER_XYZ" },
                status: "ok",
                surface: "window",
            })
        );
    }

    const snap = collector.getSnapshot();
    assert.equal(snap.entries.length, 16, "circular buffer must cap entries at maxEntries (16)");
    assert.equal(
        snap.entries[0].method,
        "transport.call_4",
        "circular buffer must retain newest entries in chronological order"
    );
    assert.equal(
        snap.entries[15].method,
        "transport.call_19",
        "last entry must be the latest recorded call"
    );
    assert.equal(snap.totals.totalCalls, 20, "totals must count all calls across ring wrap");
    assert.equal(snap.plugins[0].reqPerSec, 20, "sliding 1s window must count recent requests");

    const serialized = JSON.stringify(snap);
    assert.equal(
        serialized.includes("TOP_SECRET_PASSWORD_123"),
        false,
        "bridge diagnostics snapshot must never contain RPC params or secrets"
    );
    assert.equal(
        serialized.includes("SUPER_SECRET_BEARER_XYZ"),
        false,
        "bridge diagnostics snapshot must never contain RPC results or tokens"
    );

    // Rate-limit enforcement in dispatcher reports exact rate_limit_exceeded telemetry.
    const dispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        maxRequestsPerSecond: 2,
        now: () => fakeNowMs,
        onBridgeDiagnostic: collector,
        plugin: makeExternalDevPlugin({ id: "ext-rate" }),
        scopedLog: /** @type {any} */ ({ event: async () => ({ recorded: true }) }),
        scopedSettings: /** @type {any} */ ({ get: async () => ({}) }),
        scopedTransport: /** @type {any} */ ({}),
        shellApi: /** @type {any} */ ({ getTheme: () => "dark" }),
        surface: "window",
    });

    const req = (id) => ({
        id,
        method: "shell.getTheme",
        params: { token: "NEVER_LEAK_ME" },
        protocol: "plugin-bridge/1",
        type: "rpc:request",
    });
    const r1 = await dispatcher.handleRequest(req(1));
    const r2 = await dispatcher.handleRequest(req(2));
    const r3 = await dispatcher.handleRequest(req(3));
    assert.equal(r1.ok, true, "first RPC within rate limit must succeed");
    assert.equal(r2.ok, true, "second RPC within rate limit must succeed");
    assert.equal(r3.ok, false, "third RPC over rate limit must fail");
    assert.equal(r3.error?.code, "rate_limit_exceeded", "third RPC must return rate_limit_exceeded");

    const afterRate = collector.getSnapshot();
    const ratePlugin = afterRate.plugins.find((entry) => entry.pluginId === "ext-rate");
    assert.equal(ratePlugin?.rateLimitHits, 1, "rate-limited plugin must record 1 rateLimitHit");
    assert.equal(
        JSON.stringify(afterRate).includes("NEVER_LEAK_ME"),
        false,
        "dispatcher telemetry must never leak RPC params"
    );

    collector.clear();
    const cleared = collector.getSnapshot();
    assert.equal(cleared.entries.length, 0, "clear() must empty ring buffer");
    assert.equal(cleared.totals.totalCalls, 0, "clear() must reset totals");
    assert.equal(cleared.plugins.length, 0, "clear() must clear tracked plugin metrics");
});

test("shell.getBridgeDiagnosticsSnapshot aggregates RPCs, silent denials, state bytes, registrations, and iframe blob counts with strict Core+log:read gate", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    let appLogShell = null;
    let unprivilegedCoreShell = null;
    let externalContext = null;

    const appLogPlugin = makeCorePlugin("app-log", {
        globalReadDomains: ["global", "logging"],
        globalWriteDomains: ["logging"],
        permissions: ["settings:read", "settings:write", "log:read", "log:manage"],
    });
    const unprivCorePlugin = makeCorePlugin("app-unpriv", {
        permissions: ["file:read"],
    });
    const extPlugin = makeExternalDevPlugin({
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        devMode: true,
        devTrustActive: true,
        id: "ext-inspected",
        name: "Inspected External",
        permissions: ["clipboard:read", "clipboard:write", "file:read"],
    });
    const extNoFileReadPlugin = makeExternalDevPlugin({
        devMode: false,
        devTrustActive: false,
        id: "ext-restricted",
        name: "Restricted External",
        permissions: [],
    });
    let restrictedContext = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-inspected": {
                activate(ctx) {
                    externalContext = ctx;
                    ctx.shell.mountWindowSlot("panel", ({ windowShell }) => {
                        windowShell.registerDropTarget({
                            accepts: ["text/plain"],
                            onDragOver: () => false,
                            onDrop: () => false,
                        });
                        windowShell.registerClipboardTarget({
                            accepts: ["text/plain"],
                            onPaste: () => false,
                        });
                    });
                    return { dispose() {} };
                },
            },
            "ext-restricted": {
                activate(ctx) {
                    restrictedContext = ctx;
                    ctx.shell.mountWindowSlot("panel", () => {});
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const tinyPngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const transport = createSkeletonTransport({
        async listPlugins() {
            return [appLogPlugin, unprivCorePlugin, extPlugin, extNoFileReadPlugin];
        },
        async pluginGetVaultThumbnail() {
            return {
                animated: false,
                bytesBase64: tinyPngBase64,
                cacheHit: false,
                height: 1,
                mimeType: "image/png",
                providerId: "core",
                status: "ready",
                width: 1,
            };
        },
    });

    const app = createShellHost({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => {
            if (url.includes("app-log")) {
                return {
                    activate(ctx) {
                        appLogShell = ctx.shell;
                        ctx.shell.mountWindowSlot("main", () => {});
                        return { dispose() {} };
                    },
                };
            }
            return {
                activate(ctx) {
                    unprivilegedCoreShell = ctx.shell;
                    ctx.shell.mountWindowSlot("main", () => {});
                    return { dispose() {} };
                },
            };
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
    });
    t.after(() => app.dispose());
    await app.bootstrap(transport);

    // Spawn app-log (focused), ext-inspected, and ext-restricted.
    const extWin = app.workspaceStore.spawnWindow("ext-inspected:panel");
    const restrictedWin = app.workspaceStore.spawnWindow("ext-restricted:panel");
    const logWin = app.workspaceStore.spawnWindow("app-log:main");
    assert.equal(
        Boolean(extWin) && Boolean(restrictedWin) && Boolean(logWin),
        true,
        "all test windows must spawn"
    );
    app.workspaceStore.focusWindow(logWin.windowId);

    await waitForSandboxCondition(
        () => externalContext !== null && restrictedContext !== null,
        "external iframes should activate"
    );
    await settleSandboxMessages();

    // 1. Register command, clipboard action, save state, acquire a thumbnail pool blob handle, trigger silent + explicit denials!
    externalContext.shell.registerCommand({
        id: "ping",
        run: () => {},
        title: "Ping inspected",
    });
    externalContext.shell.clipboard.registerAction({
        accepts: ["text/plain"],
        id: "paste-inspected",
        label: "Paste inspected",
        run: () => false,
    });
    await externalContext.state.save({
        secretNote: "DO_NOT_LEAK_STATE_VALUE_999",
        view: "grid",
    });
    const thumbPool = externalContext.thumbnails.createPool({ maxEntries: 8 });
    const thumbPin = await thumbPool.acquire({
        size: "md",
        target: { kind: "vault", relativePath: "cover.png" },
    });
    assert.equal(Boolean(thumbPin?.url), true, "sandbox thumbnail pool must allocate a blob handle");

    // Unfocused external plugin calling notify -> silent not_interactive denial in plugin_api.js
    await externalContext.shell.notify("Background spam");
    // Missing file:read permission on ext-restricted -> explicit permission_denied RPC
    await assert.rejects(
        () => restrictedContext.shell.getVaultSnapshot(),
        (error) => error?.code === "permission_denied",
        "getVaultSnapshot without file:read must reject with permission_denied"
    );
    await settleSandboxMessages();

    // 2. Privilege gate checks:
    assert.equal(
        unprivilegedCoreShell.getBridgeDiagnosticsSnapshot(),
        null,
        "Core plugin without log:read must receive null from getBridgeDiagnosticsSnapshot"
    );
    assert.equal(
        unprivilegedCoreShell.clearBridgeDiagnostics(),
        false,
        "Core plugin without log:manage must receive false from clearBridgeDiagnostics"
    );
    assert.equal(
        "getBridgeDiagnosticsSnapshot" in externalContext.shell,
        false,
        "External sandbox shell API must never expose getBridgeDiagnosticsSnapshot"
    );

    // 3. Privileged Core app-log snapshot check:
    const snapshot = await appLogShell.getBridgeDiagnosticsSnapshot();
    assert.equal(Boolean(snapshot), true, "Core plugin with log:read must receive snapshot");
    const extSummary = snapshot.plugins.find((entry) => entry.pluginId === "ext-inspected");
    assert.equal(Boolean(extSummary), true, "snapshot must contain ext-inspected summary");
    assert.equal(extSummary.devMode, true, "summary must surface devMode flag");
    assert.equal(extSummary.activeFrames >= 1, true, "summary must count active sandbox iframe");
    assert.equal(extSummary.commands >= 1, true, "summary must count registered commands");
    assert.equal(extSummary.clipboardActions >= 1, true, "summary must count clipboard actions");
    assert.equal(extSummary.clipboardTargets >= 1, true, "summary must count clipboard targets");
    assert.equal(extSummary.dropTargets >= 1, true, "summary must count registered drop targets");
    assert.equal(extSummary.stateBytes > 0, true, "summary must report context.state UTF-8 bytes");
    assert.equal(extSummary.stateQuotaBytes, 65_536, "summary must report 64 KiB per-plugin state quota");
    assert.equal(extSummary.denialCount >= 1, true, "summary must count silent denials");
    assert.equal(
        extSummary.thumbnailBlobUrls >= 1,
        true,
        `host:diagnostics-probe must report active thumbnail blob URLs (got ${extSummary.thumbnailBlobUrls})`
    );
    assert.equal(
        extSummary.thumbnailPoolEntries >= 1,
        true,
        `host:diagnostics-probe must report active thumbnail pool entries (got ${extSummary.thumbnailPoolEntries})`
    );

    const hasSilentNotInteractive = snapshot.entries.some(
        (entry) =>
            entry.pluginId === "ext-inspected" &&
            entry.method === "shell.notify" &&
            entry.reason === "not_interactive"
    );
    const hasPermissionDenied = snapshot.entries.some(
        (entry) =>
            entry.pluginId === "ext-restricted" &&
            entry.method === "shell.getVaultSnapshot" &&
            entry.errorCode === "permission_denied"
    );
    thumbPin?.release?.();
    thumbPool.dispose();
    assert.equal(
        hasSilentNotInteractive,
        true,
        "entries must record silent isAuthorizedInteractive denial with reason not_interactive"
    );
    assert.equal(
        hasPermissionDenied,
        true,
        "entries must record permission_denied RPC error"
    );
    assert.equal(
        JSON.stringify(snapshot).includes("DO_NOT_LEAK_STATE_VALUE_999"),
        false,
        "bridge diagnostics snapshot must never contain context.state values"
    );

    // 4. Clear works for Core plugin holding log:manage:
    assert.equal(appLogShell.clearBridgeDiagnostics(), true, "app-log clearBridgeDiagnostics must return true");
    const afterClear = await appLogShell.getBridgeDiagnosticsSnapshot();
    assert.equal(afterClear.entries.length, 0, "clearing must empty event stream");
    assert.equal(afterClear.totals.totalCalls, 0, "clearing must reset RPC totals");
});

test("app-log viewer renders Logs | Bridge inspector switcher, DEV badge, filtering, Clear, and Right Diagnostics Plugin bridge summary", async () => {
    const doc = createMockDocument();
    const centralHost = doc.createElement("div");
    const rightDrawerHost = doc.createElement("div");
    doc.body.append(centralHost, rightDrawerHost);

    let clearedCalls = 0;
    let currentSnapshot = Object.freeze({
        entries: Object.freeze([
            Object.freeze({
                durationMs: 1.4,
                errorCode: null,
                inflightCount: 0,
                kind: "rpc",
                method: "shell.getTheme",
                payloadBytes: 2,
                pluginId: "ext-dev-alpha",
                rateCount: 1,
                rateLimit: 120,
                reason: null,
                seq: 1,
                slotId: "panel",
                status: "ok",
                surface: "window",
                timestampMs: 1_700_000_000_000,
                windowId: "win-1",
            }),
            Object.freeze({
                durationMs: 0,
                errorCode: "rate_limit_exceeded",
                inflightCount: 0,
                kind: "rpc",
                method: "transport.queryVault",
                payloadBytes: 64,
                pluginId: "ext-dev-alpha",
                rateCount: 120,
                rateLimit: 120,
                reason: "rate_limit_exceeded",
                seq: 2,
                slotId: "panel",
                status: "rate_limited",
                surface: "window",
                timestampMs: 1_700_000_000_200,
                windowId: "win-1",
            }),
            Object.freeze({
                durationMs: 0,
                errorCode: "permission_denied",
                inflightCount: 0,
                kind: "denial",
                method: "shell.notify",
                payloadBytes: 0,
                pluginId: "ext-beta",
                rateCount: 0,
                rateLimit: 120,
                reason: "not_interactive",
                seq: 3,
                slotId: null,
                status: "denied",
                surface: "external",
                timestampMs: 1_700_000_000_400,
                windowId: null,
            }),
        ]),
        generatedAtMs: 1_700_000_000_500,
        plugins: Object.freeze([
            Object.freeze({
                activeFrames: 2,
                clipboardActions: 1,
                clipboardTargets: 1,
                commands: 3,
                denialCount: 0,
                devMode: true,
                devTrustActive: true,
                dropTargets: 1,
                errorCount: 1,
                inflightCount: 0,
                lastActivityMs: 1_700_000_000_200,
                maxInflight: 32,
                moduleBlobUrls: 4,
                origin: "external",
                peakReqPerSec: 120,
                pluginId: "ext-dev-alpha",
                rateLimit: 120,
                rateLimitHits: 1,
                reqPerSec: 2,
                stateBytes: 4096,
                stateQuotaBytes: 65_536,
                thumbnailBlobUrls: 2,
                thumbnailPoolEntries: 2,
                totalCalls: 2,
            }),
            Object.freeze({
                activeFrames: 1,
                clipboardActions: 0,
                clipboardTargets: 0,
                commands: 0,
                denialCount: 1,
                devMode: false,
                devTrustActive: false,
                dropTargets: 0,
                errorCount: 1,
                inflightCount: 0,
                lastActivityMs: 1_700_000_000_400,
                maxInflight: 32,
                moduleBlobUrls: 1,
                origin: "external",
                peakReqPerSec: 0,
                pluginId: "ext-beta",
                rateLimit: 120,
                rateLimitHits: 0,
                reqPerSec: 0,
                stateBytes: 0,
                stateQuotaBytes: 65_536,
                thumbnailBlobUrls: 0,
                thumbnailPoolEntries: 0,
                totalCalls: 0,
            }),
        ]),
        totals: Object.freeze({
            activeFrames: 3,
            denialCount: 1,
            entryCount: 3,
            errorCount: 2,
            inflightCount: 0,
            maxEntries: 256,
            moduleBlobUrls: 5,
            pluginCount: 2,
            rateLimitHits: 1,
            reqPerSec: 2,
            stateBytes: 4096,
            stateQuotaBytes: 262_144,
            thumbnailBlobUrls: 2,
            thumbnailPoolEntries: 2,
            totalCalls: 2,
        }),
    });

    let rightDrawerSpec = null;
    const windowShell = {
        registerDrawerView(side, spec) {
            if (side === "right") {
                rightDrawerSpec = spec;
            }
            return () => {};
        },
        setDrawerOpen() {},
        setHeaderBadge() {},
        setSubtitle() {},
    };

    const viewer = createLogViewerController({
        documentObject: doc,
        getSnapshot: () => ({
            activeFileName: "live.log",
            enabled: true,
            errorCount: 0,
            headerSummary: "v0.1.0",
            includePlugins: true,
            lines: [],
            metadata: {
                appVersion: "0.1.0",
                includePlugins: true,
                minimumLevel: "debug",
                platform: "linux",
                sessionStartUtc: "2026-12-30T00:00:00Z",
                vaultId: "v1",
            },
            minimumLevel: "debug",
            pluginSources: [],
            revision: 1,
            totalEntries: 0,
            warningCount: 0,
        }),
        globalObject: globalThis,
        onClearLogs: () => {},
        onMounted: () => {},
        onRefresh: () => {},
        onUnmounted: () => {},
        shell: /** @type {any} */ ({
            clearBridgeDiagnostics() {
                clearedCalls += 1;
                currentSnapshot = Object.freeze({
                    ...currentSnapshot,
                    entries: Object.freeze([]),
                    totals: Object.freeze({
                        ...currentSnapshot.totals,
                        denialCount: 0,
                        entryCount: 0,
                        errorCount: 0,
                        rateLimitHits: 0,
                        totalCalls: 0,
                    }),
                });
                return true;
            },
            async getBridgeDiagnosticsSnapshot() {
                return currentSnapshot;
            },
            notify() {},
        }),
    });

    const disposeViewer = viewer.mount({
        container: centralHost,
        windowShell: /** @type {any} */ (windowShell),
    });
    const disposeRightDrawer = rightDrawerSpec.mount(rightDrawerHost);
    await flushMicrotasks();

    const bridgeRoot = centralHost.querySelector("#log-bridge-inspector");
    const consolePanel = centralHost.querySelector(".log-console-panel");
    const bridgeTabButton = centralHost.querySelector("#log-viewer-mode-bridge");
    const logsTabButton = centralHost.querySelector("#log-viewer-mode-logs");

    assert.equal(bridgeRoot.hidden, true, "Bridge inspector must start hidden in default Logs mode");
    assert.equal(consolePanel.hidden, false, "Log console must be visible by default");
    assert.equal(
        rightDrawerHost.textContent.includes("Plugin bridge") &&
            rightDrawerHost.textContent.includes("Active sandboxes"),
        true,
        "Right Diagnostics drawer must render compact Plugin bridge metrics section"
    );

    // Switch to Bridge inspector mode.
    bridgeTabButton.click();
    await flushMicrotasks();

    assert.equal(bridgeRoot.hidden, false, "Bridge inspector must show when toggled");
    assert.equal(consolePanel.hidden, true, "Log console must hide while Bridge inspector is active");

    const devBadges = bridgeRoot.querySelectorAll('[data-role="bridge-dev-badge"]');
    assert.equal(devBadges.length, 1, "Bridge inspector must render DEV badge for devMode plugin only");
    assert.equal(devBadges[0].textContent, "DEV", "DEV badge text must match DEV");

    assert.equal(
        bridgeRoot.querySelectorAll(".log-bridge-event-row").length,
        3,
        "All mode must display all 3 RPC/denial entries"
    );

    // Filter to Denials only.
    bridgeRoot.querySelector("#log-bridge-filter-denials").click();
    const denialRows = bridgeRoot.querySelectorAll(".log-bridge-event-row");
    assert.equal(denialRows.length, 1, "Denials filter must display strictly denial entries");
    assert.equal(
        denialRows[0].textContent.includes("not_interactive"),
        true,
        "Denial row must show exact denial reason"
    );

    // Filter to Errors (includes rate_limited + denied, excludes ok).
    bridgeRoot.querySelector("#log-bridge-filter-errors").click();
    assert.equal(
        bridgeRoot.querySelectorAll(".log-bridge-event-row").length,
        2,
        "Errors filter must exclude ok calls and keep rate_limited + denied"
    );

    // Filter by specific plugin.
    const pluginSelect = bridgeRoot.querySelector("#log-bridge-plugin-filter");
    pluginSelect.value = "ext-dev-alpha";
    pluginSelect.dispatchEvent({ type: "change" });
    assert.equal(
        bridgeRoot.querySelectorAll(".log-bridge-event-row").length,
        1,
        "Plugin filter combined with Errors must display strictly ext-dev-alpha rate_limited event"
    );
    assert.equal(
        bridgeRoot.querySelectorAll(".log-bridge-plugin-card").length,
        1,
        "Plugin filter must filter plugin summary cards as well"
    );

    // Clear button clears diagnostics and updates UI.
    bridgeRoot.querySelector("#log-bridge-clear-button").click();
    await flushMicrotasks();
    assert.equal(clearedCalls, 1, "Clear button must call shell.clearBridgeDiagnostics()");
    assert.equal(
        bridgeRoot.querySelectorAll(".log-bridge-event-row").length,
        0,
        "Clear must empty rendered bridge event rows"
    );

    // Switch back to Logs mode cleanly.
    logsTabButton.click();
    assert.equal(bridgeRoot.hidden, true, "Switching back to Logs must hide Bridge inspector");
    assert.equal(consolePanel.hidden, false, "Switching back to Logs must restore log console");

    disposeRightDrawer();
    disposeViewer();
});
