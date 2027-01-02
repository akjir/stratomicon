// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Red-Green-Refactor TDD suite for `context.settings.watch(...)`,
 * `context.thumbnails.createPool(...)`, and Host -> Iframe `memory:trim` propagation
 * across Verified Core plugins, `.nom`/file handlers, and isolated `<iframe sandbox="allow-scripts">`
 * External plugins.
 */

import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import {
    activateSandboxedExternalPlugin,
    mountSandboxedPluginIframe,
} from "../../frontend/plugin-host/iframe_host.js";
import { mountNomPluginElement } from "../../frontend/plugin-host/nom_views.js";
import {
    createScopedPluginSettingsApi,
    createScopedPluginTransport,
} from "../../frontend/plugin-host/sandbox.js";
import { buildSandboxFrameDocument } from "../../frontend/plugin-host/sandbox_bootstrap.js";
import {
    createScopedPluginThumbnailsApi,
    trimAllThumbnailBindings,
} from "../../frontend/plugin-host/thumbnails.js";
import { createShellPluginManager } from "../../frontend/shell/plugins.js";
import { TransportError } from "../../frontend/transport/errors.js";
import { createMockDocument, flushMicrotasks } from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";

const PNG_1X1_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8l8AAAAASUVORK5CYII=";

function createSimpleEventBus() {
    const listeners = new Map();
    return {
        emit(topic, payload) {
            for (const handler of [...(listeners.get(topic) ?? [])]) {
                handler(payload);
            }
        },
        listenerCount(topic) {
            return listeners.get(topic)?.size ?? 0;
        },
        on(topic, handler) {
            let bucket = listeners.get(topic);
            if (!bucket) {
                bucket = new Set();
                listeners.set(topic, bucket);
            }
            bucket.add(handler);
            return () => {
                bucket.delete(handler);
                if (bucket.size === 0) {
                    listeners.delete(topic);
                }
            };
        },
    };
}

function createControllableIntersectionObserver() {
    const instances = [];
    class MockIntersectionObserver {
        constructor(callback, options) {
            this.callback = callback;
            this.disconnected = false;
            this.elements = new Set();
            this.options = options ?? {};
            instances.push(this);
        }

        disconnect() {
            this.disconnected = true;
            this.elements.clear();
        }

        observe(element) {
            this.elements.add(element);
        }

        unobserve(element) {
            this.elements.delete(element);
        }

        trigger(element, isIntersecting) {
            if (this.disconnected || !this.elements.has(element)) {
                return;
            }
            this.callback([{ isIntersecting, target: element }]);
        }
    }
    return { MockIntersectionObserver, instances };
}

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, reject, resolve };
}

test("Core context.settings.watch normalizes scopes, coalesces bursts, enforces isolation, and guards generation/epoch/teardown", async (t) => {
    const bus = createSimpleEventBus();
    let currentVaultEpoch = 1;
    const getCalls = [];
    const pendingByCall = [];
    const sectionState = new Map([
        ["plugin:app-sample", { nested: ["a"], viewMode: "list" }],
        ["global:editor", { tabWidth: 4 }],
        ["global:global", { theme: "dark" }],
        ["global:logging", { level: "info" }],
    ]);

    const rawTransport = {
        kind: "tauri",
        async pluginSettingsGet(request) {
            const scope = request.scope;
            const scopeKey = `${scope.kind}:${scope.name}`;
            const view = request.view ?? "effective";
            getCalls.push({ key: request.key ?? null, scope: { ...scope }, view });
            if (pendingByCall.length > 0) {
                const raw = await pendingByCall.shift().promise;
                return { entries: raw, value: null, view };
            }
            const data = sectionState.get(scopeKey) ?? {};
            if (typeof request.key === "string" && request.key.length > 0) {
                return { entries: {}, value: data[request.key] ?? null, view };
            }
            return { entries: { ...data }, value: null, view };
        },
    };

    const corePlugin = {
        globalReadDomains: ["global", "logging"],
        globalWriteDomains: ["logging"],
        id: "app-sample",
        origin: "core",
        permissions: ["settings:read", "settings:write"],
    };
    const coreAbort = new AbortController();
    const scopedCoreTransport = createScopedPluginTransport(rawTransport, corePlugin);
    const coreSettings = createScopedPluginSettingsApi(scopedCoreTransport, corePlugin, {
        getVaultEpoch: () => currentVaultEpoch,
        onShellEvent: bus.on,
        signal: coreAbort.signal,
    });
    assert.equal(typeof coreSettings.watch, "function", "core settings must expose watch()");

    // 1. immediate: true fetches initial value and freezes payload.
    const defaultEvents = [];
    const unsubDefault = coreSettings.watch(
        (values, meta) => {
            defaultEvents.push({
                frozen: Object.isFrozen(values),
                metaFrozen: Object.isFrozen(meta),
                nestedFrozen: Array.isArray(values.nested) ? Object.isFrozen(values.nested) : false,
                reason: meta.reason,
                scopeKind: meta.scope.kind,
                scopeName: meta.scope.name,
                vaultEpoch: meta.vaultEpoch,
                viewMode: values.viewMode,
            });
        },
        { immediate: true, view: "vault_local" }
    );
    t.after(() => unsubDefault());
    await flushMicrotasks();
    assert.equal(defaultEvents.length, 1);
    assert.deepEqual(defaultEvents[0], {
        frozen: true,
        metaFrozen: true,
        nestedFrozen: true,
        reason: "immediate",
        scopeKind: "plugin",
        scopeName: "app-sample",
        vaultEpoch: 1,
        viewMode: "list",
    });
    assert.equal(getCalls[0].view, "vault_local");

    // 2. Global domain watch for Core globalReadDomains ("logging") and public ("editor").
    const editorEvents = [];
    const loggingEvents = [];
    const unsubEditor = coreSettings.watch(
        (values, meta) => {
            editorEvents.push({ scopeName: meta.scope.name, tabWidth: values.tabWidth });
        },
        { global: "editor" }
    );
    const unsubLogging = coreSettings.watch(
        (values, meta) => {
            loggingEvents.push({
                level: values.level,
                scopeKind: meta.scope.kind,
                scopeName: meta.scope.name,
            });
        },
        { global: "logging" }
    );
    t.after(() => {
        unsubEditor();
        unsubLogging();
    });

    // Unrelated scope event must not trigger watchers.
    const callsBeforeNoise = getCalls.length;
    bus.emit("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["bind_address"],
            scope: { kind: "global", name: "server" },
            type: "settings_changed",
        },
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(getCalls.length, callsBeforeNoise, "unrelated scope must not trigger get()");

    // Burst of 5 matching events for global:editor coalesces into 1 pluginSettingsGet call.
    sectionState.set("global:editor", { tabWidth: 2 });
    const callsBeforeBurst = getCalls.length;
    for (let i = 0; i < 5; i += 1) {
        bus.emit("core:settings:changed", {
            event: {
                bucket: "device",
                keys: ["tabWidth"],
                scope: { kind: "global", name: "editor" },
                type: "settings_changed",
            },
            vaultEpoch: 1,
        });
    }
    await flushMicrotasks();
    assert.equal(getCalls.length, callsBeforeBurst + 1, "rapid burst must coalesce into 1 fetch");
    assert.deepEqual(editorEvents, [{ scopeName: "editor", tabWidth: 2 }]);
    assert.equal(defaultEvents.length, 1, "editor change must not trigger primary plugin scope watcher");

    // Scope-wide clear (keys: []) and core:resync refresh matching watchers.
    sectionState.set("global:logging", { level: "debug" });
    bus.emit("core:settings:changed", {
        event: {
            bucket: "device",
            keys: [],
            scope: { kind: "global", name: "logging" },
            type: "settings_changed",
        },
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(loggingEvents.length, 1);
    assert.deepEqual(loggingEvents[0], { level: "debug", scopeKind: "global", scopeName: "logging" });

    sectionState.set("global:logging", { level: "warn" });
    bus.emit("core:resync", {
        event: { reason: "sequence_gap", type: "resync_required" },
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(loggingEvents.length, 2);
    assert.equal(loggingEvents[1].level, "warn");

    // 3. Monotonic generation discards stale out-of-order response.
    const slowFirst = createDeferred();
    const fastSecond = createDeferred();
    pendingByCall.push(slowFirst, fastSecond);
    bus.emit("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["viewMode"],
            scope: { kind: "plugin", name: "app-sample" },
            type: "settings_changed",
        },
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    bus.emit("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["viewMode"],
            scope: { kind: "plugin", name: "app-sample" },
            type: "settings_changed",
        },
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    fastSecond.resolve({ viewMode: "grid" });
    await flushMicrotasks();
    slowFirst.resolve({ viewMode: "stale-old" });
    await flushMicrotasks();
    assert.equal(
        defaultEvents.at(-1).viewMode,
        "grid",
        "older out-of-order settings fetch must be discarded"
    );

    // 4. Stale vaultEpoch discards in-flight response when vault switches mid-fetch.
    const epochDeferred = createDeferred();
    pendingByCall.push(epochDeferred);
    const countBeforeEpoch = defaultEvents.length;
    bus.emit("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["viewMode"],
            scope: { kind: "plugin", name: "app-sample" },
            type: "settings_changed",
        },
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    currentVaultEpoch = 2;
    epochDeferred.resolve({ viewMode: "from-old-vault" });
    await flushMicrotasks();
    assert.equal(
        defaultEvents.length,
        countBeforeEpoch,
        "in-flight settings fetch from stale vaultEpoch must be discarded"
    );

    // 5. External scope isolation blocks private global domains and invalid views synchronously.
    const extPlugin = {
        id: "ext-alpha",
        origin: "external",
        permissions: ["settings:read"],
    };
    const extSettings = createScopedPluginSettingsApi(
        createScopedPluginTransport(rawTransport, extPlugin),
        extPlugin,
        { getVaultEpoch: () => currentVaultEpoch, onShellEvent: bus.on }
    );
    assert.throws(
        () => extSettings.watch(() => {}, { global: "server" }),
        (err) => err instanceof TransportError && err.code === "config_scope_forbidden"
    );
    assert.throws(
        () => extSettings.watch(() => {}, { global: "plugins" }),
        (err) => err instanceof TransportError && err.code === "config_scope_forbidden"
    );
    assert.throws(
        () => extSettings.watch(() => {}, { view: /** @type {any} */ ("bogus") }),
        (err) => err instanceof TransportError && err.code === "settings_invalid_view"
    );
    // Allowed public "editor" global domain succeeds for external plugin.
    const editorUnwatch = extSettings.watch(() => {}, { global: "editor" });
    editorUnwatch();

    // Missing settings:read throws permission_denied.
    const noPermPlugin = { id: "ext-noperm", origin: "external", permissions: [] };
    const noPermSettings = createScopedPluginSettingsApi(
        createScopedPluginTransport(rawTransport, noPermPlugin),
        noPermPlugin,
        { onShellEvent: bus.on }
    );
    assert.throws(
        () => noPermSettings.watch(() => {}),
        (err) => err instanceof TransportError && err.code === "permission_denied"
    );

    // 6. 2-arg caller safely exposes watch() without throwing.
    const twoArgSettings = createScopedPluginSettingsApi(scopedCoreTransport, corePlugin);
    const twoArgUnsub = twoArgSettings.watch(() => {});
    assert.equal(typeof twoArgUnsub, "function");
    twoArgUnsub();
    twoArgUnsub();

    // Listener error isolation: a throwing watcher must not disrupt sibling watchers.
    const siblingAfterThrow = [];
    const unsubThrower = coreSettings.watch(() => {
        throw new Error("watcher boom");
    });
    const unsubHealthy = coreSettings.watch((section) => {
        siblingAfterThrow.push(section.viewMode);
    });
    t.after(() => {
        unsubThrower();
        unsubHealthy();
    });
    sectionState.set("plugin:app-sample", { viewMode: "timeline" });
    bus.emit("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["viewMode"],
            scope: { kind: "plugin", name: "app-sample" },
            type: "settings_changed",
        },
        vaultEpoch: currentVaultEpoch,
    });
    await flushMicrotasks();
    assert.deepEqual(siblingAfterThrow, ["timeline"]);

    // 7. signal abort automatically unsubscribes all listeners on the bus.
    coreAbort.abort();
    assert.equal(bus.listenerCount("core:settings:changed"), 0);
    assert.equal(bus.listenerCount("core:resync"), 0);
});

test("Core nom_views and file_views wire context.settings.watch with signal teardown", async (t) => {
    const doc = createMockDocument();
    const bus = createSimpleEventBus();
    const capturedNomWatch = [];
    const capturedFileWatch = [];
    let activeEpoch = 3;

    const rawTransport = {
        kind: "tauri",
        async pluginSettingsGet(request) {
            return {
                entries: { scopeName: request.scope.name, value: 42 },
                value: null,
                view: request.view ?? "effective",
            };
        },
        resolvePluginAssetUrl: (id, asset) => `mock://${id}/${asset}`,
    };

    const nomContainer = doc.createElement("div");
    doc.body.appendChild(nomContainer);
    const nomPlugin = {
        active: true,
        blockHandlers: [{ appliesTo: ["document"], directive: "app-test::card", priority: 100, tagName: "x-nom-watch" }],
        enabled: true,
        id: "app-test",
        origin: "core",
        permissions: ["settings:read"],
        ui: { entry: "ui/nom.js", styles: null },
    };
    let nomElementContext = null;
    const nomHandle = await mountNomPluginElement(
        nomContainer,
        { handler: nomPlugin.blockHandlers[0], matchedWildcard: false, plugin: nomPlugin },
        { block: { directive: "app-test::card", id: "b1" } },
        {
            globalObject: { customElements: { get: () => true } },
            importModule: async () => ({}),
            isCurrentEpoch: () => activeEpoch === 3,
            onShellEvent: bus.on,
            transport: rawTransport,
            vaultEpoch: 3,
        }
    );
    assert.ok(nomHandle, "nom handler must mount");
    t.after(() => nomHandle.dispose());
    nomElementContext = nomHandle.element.pluginContext;
    nomElementContext.settings.watch((section) => capturedNomWatch.push(section.value));

    const fileContainer = doc.createElement("div");
    doc.body.appendChild(fileContainer);
    const fileHandle = await mountPluginHostView(
        fileContainer,
        {
            fileName: "sample.xyz",
            handler: { extensions: [".xyz"], mimeTypes: [], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "app-test",
            relativePath: "sample.xyz",
            sizeBytes: 10,
            syncRules: null,
            uiEntry: "ui/file.js",
            uiStyles: null,
            uiTagName: "x-file-watch",
            wasmEnabled: false,
        },
        {
            globalObject: { customElements: { get: () => true } },
            importModule: async () => ({}),
            isCurrentEpoch: () => activeEpoch === 3,
            onShellEvent: bus.on,
            plugin: nomPlugin,
            transport: rawTransport,
            vaultEpoch: 3,
        }
    );
    t.after(() => fileHandle.dispose());
    const fileElement = fileContainer.querySelector("x-file-watch");
    assert.ok(fileElement && fileElement.pluginContext);
    fileElement.pluginContext.settings.watch((section) => capturedFileWatch.push(section.value));

    bus.emit("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["value"],
            scope: { kind: "plugin", name: "app-test" },
            type: "settings_changed",
        },
        vaultEpoch: 3,
    });
    await flushMicrotasks();
    assert.deepEqual(capturedNomWatch, [42]);
    assert.deepEqual(capturedFileWatch, [42]);

    // Disposing both views auto-unsubscribes their watchers.
    nomHandle.dispose();
    fileHandle.dispose();
    assert.equal(bus.listenerCount("core:settings:changed"), 0);
});

test("Sandbox iframe context.settings.watch fans out across sibling iframes, enforces scope isolation, and guards vaultEpoch and unmount", async (t) => {
    const doc = createMockDocument();
    const bus = createSimpleEventBus();
    const receivedByFrame = { a: [], b: [] };
    const scopeErrors = [];
    const deferredGets = [];
    let currentValue = "initial";

    const plugin = {
        active: true,
        enabled: true,
        id: "ext-watch",
        name: "Watch Ext",
        origin: "external",
        permissions: ["settings:read", "settings:write"],
        ui: { entry: "ui/app.js", styles: null },
        uiSlots: [{ id: "main", order: 10, region: "window", title: "Watch" }],
        version: "1.0.0",
    };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-watch": {
                activate(ctx) {
                    const frameKey = ctx.shell.getVaultEpoch() >= 0 && !receivedByFrame._boundA ? "a" : "b";
                    if (frameKey === "a") {
                        receivedByFrame._boundA = true;
                        for (const badOpts of [
                            { global: "server" },
                            { global: "plugins" },
                            { view: "bogus" },
                        ]) {
                            try {
                                ctx.settings.watch(() => {}, badOpts);
                            } catch (err) {
                                scopeErrors.push(err?.code ?? "unknown");
                            }
                        }
                    }
                    const unsub = ctx.settings.watch(
                        (section, meta) => {
                            receivedByFrame[frameKey].push({
                                frozen: Object.isFrozen(section),
                                reason: meta.reason,
                                value: section.mode,
                                vaultEpoch: meta.vaultEpoch,
                            });
                        },
                        { immediate: true }
                    );
                    return { dispose: unsub };
                },
            },
        },
        testContext: t,
    });

    const rawTransport = {
        kind: "tauri",
        async pluginSettingsGet(request) {
            const view = request?.view ?? "effective";
            if (deferredGets.length > 0) {
                const raw = await deferredGets.shift().promise;
                return { entries: raw, value: null, view };
            }
            return { entries: { mode: currentValue }, value: null, view };
        },
    };

    const boxA = doc.createElement("div");
    const boxB = doc.createElement("div");
    doc.body.append(boxA, boxB);
    const handleA = mountSandboxedPluginIframe(boxA, {
        documentObject: doc,
        entrySource: "mock-watch",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        onShellEvent: bus.on,
        plugin,
        slotId: "main",
        surface: "window",
        transport: rawTransport,
        vaultEpoch: 5,
        windowId: "w-a",
    });
    const handleB = mountSandboxedPluginIframe(boxB, {
        documentObject: doc,
        entrySource: "mock-watch",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        onShellEvent: bus.on,
        plugin,
        slotId: "main",
        surface: "window",
        transport: rawTransport,
        vaultEpoch: 5,
        windowId: "w-b",
    });
    t.after(async () => {
        await handleA.disposeAsync({ immediate: true });
        await handleB.disposeAsync({ immediate: true });
    });

    await Promise.all([handleA.ready, handleB.ready]);
    await waitForSandboxCondition(() => receivedByFrame.a.length === 1 && receivedByFrame.b.length === 1);

    assert.deepEqual(scopeErrors, [
        "config_scope_forbidden",
        "config_scope_forbidden",
        "settings_invalid_view",
    ]);
    assert.deepEqual(receivedByFrame.a[0], {
        frozen: true,
        reason: "immediate",
        value: "initial",
        vaultEpoch: 5,
    });
    assert.deepEqual(receivedByFrame.b[0], {
        frozen: true,
        reason: "immediate",
        value: "initial",
        vaultEpoch: 5,
    });

    // Foreign plugin settings_changed must never reach either iframe.
    bus.emit("core:event", {
        event: {
            bucket: "device",
            keys: ["secret"],
            scope: { kind: "plugin", name: "foreign-plugin" },
            type: "settings_changed",
        },
        seq: 1,
        source: "core",
        vaultEpoch: 5,
    });
    await settleSandboxMessages(15);
    assert.equal(receivedByFrame.a.length, 1);
    assert.equal(receivedByFrame.b.length, 1);

    // Own plugin settings_changed fans out to BOTH sibling iframes.
    currentValue = "grid";
    bus.emit("core:event", {
        event: {
            bucket: "device",
            keys: ["mode"],
            scope: { kind: "plugin", name: "ext-watch" },
            type: "settings_changed",
        },
        seq: 2,
        source: "core",
        vaultEpoch: 5,
    });
    await waitForSandboxCondition(() => receivedByFrame.a.length === 2 && receivedByFrame.b.length === 2);
    assert.equal(receivedByFrame.a[1].value, "grid");
    assert.equal(receivedByFrame.b[1].value, "grid");

    // Stale vaultEpoch discards in-flight RPC response in iframe A.
    const slowA = createDeferred();
    const slowB = createDeferred();
    deferredGets.push(slowA, slowB);
    bus.emit("core:event", {
        event: {
            bucket: "device",
            keys: ["mode"],
            scope: { kind: "plugin", name: "ext-watch" },
            type: "settings_changed",
        },
        seq: 3,
        source: "core",
        vaultEpoch: 5,
    });
    await settleSandboxMessages(15);
    handleA.sendEvent("vault:epoch", { vaultEpoch: 6 });
    await settleSandboxMessages(10);
    slowA.resolve({ mode: "stale-epoch-a" });
    slowB.resolve({ mode: "fresh-b" });
    await waitForSandboxCondition(() => receivedByFrame.b.length === 3);
    await settleSandboxMessages(15);
    assert.equal(receivedByFrame.a.length, 2, "iframe A must discard stale vaultEpoch response");
    assert.equal(receivedByFrame.b[2].value, "fresh-b");

    // Unmounting iframe B stops deliveries cleanly.
    await handleB.disposeAsync({ immediate: true });
    currentValue = "after-unmount";
    bus.emit("core:event", {
        event: {
            bucket: "device",
            keys: ["mode"],
            scope: { kind: "plugin", name: "ext-watch" },
            type: "settings_changed",
        },
        seq: 4,
        source: "core",
        vaultEpoch: 6,
    });
    await settleSandboxMessages(15);
    assert.equal(receivedByFrame.b.length, 3);
});

test("Core context.thumbnails.createPool enforces concurrency cap, priority ordering, singleflight dedup, shared abort, ref-counted LRU eviction, bindImage, trimMemory, and dispose", async (t) => {
    const doc = createMockDocument();
    const { MockIntersectionObserver, instances: observerInstances } =
        createControllableIntersectionObserver();
    const revokedUrls = [];
    let blobSeq = 0;
    let activeFetches = 0;
    let peakActiveFetches = 0;
    const startedPaths = [];
    const gatesByPath = new Map();

    const globalObject = {
        Blob,
        IntersectionObserver: MockIntersectionObserver,
        URL: {
            createObjectURL() {
                blobSeq += 1;
                return `blob:core-pool-${blobSeq}`;
            },
            revokeObjectURL(url) {
                revokedUrls.push(url);
            },
        },
        atob: globalThis.atob,
        document: doc,
    };

    const rawTransport = {
        kind: "tauri",
        async pluginGetVaultThumbnail(_pluginId, relativePath) {
            activeFetches += 1;
            peakActiveFetches = Math.max(peakActiveFetches, activeFetches);
            startedPaths.push(relativePath);
            try {
                const gate = gatesByPath.get(relativePath);
                if (gate) {
                    await gate.promise;
                } else {
                    await new Promise((resolve) => setTimeout(resolve, 2));
                }
                if (relativePath === "unsupported.bin") {
                    return { animated: false, mimeType: "application/octet-stream", status: "unsupported" };
                }
                if (relativePath === "error.png") {
                    throw new TransportError(
                        "thumbnail_os_backend_failed",
                        "Backend failed",
                        "tauri"
                    );
                }
                return {
                    animated: false,
                    bytesBase64: PNG_1X1_BASE64,
                    cacheHit: false,
                    contentType: "image/png",
                    etag: `"${relativePath}"`,
                    height: 64,
                    providerId: "os:test",
                    sourceHeight: 128,
                    sourceWidth: 128,
                    status: "ready",
                    width: 64,
                };
            } finally {
                activeFetches -= 1;
            }
        },
    };

    const lifecycleAbort = new AbortController();
    const api = createScopedPluginThumbnailsApi(
        rawTransport,
        { id: "app-gallery", origin: "core", permissions: ["file:read"] },
        { globalObject, signal: lifecycleAbort.signal }
    );
    assert.equal(typeof api.createPool, "function", "thumbnails API must expose createPool()");

    // 1. Clamping bounds for maxConcurrent (1..=8) and maxEntries (16..=512).
    const clampedLow = api.createPool({ maxConcurrent: 0, maxEntries: 2 });
    assert.equal(clampedLow.getStats().maxConcurrent, 1);
    assert.equal(clampedLow.getStats().maxEntries, 16);
    assert.equal(Object.isFrozen(clampedLow.getStats()), true);
    clampedLow.dispose();

    const clampedHigh = api.createPool({ maxConcurrent: 99, maxEntries: 9999 });
    assert.equal(clampedHigh.getStats().maxConcurrent, 8);
    assert.equal(clampedHigh.getStats().maxEntries, 512);
    clampedHigh.dispose();

    // 2. Hard maxConcurrent bound (3) under 40 concurrent requests + singleflight dedup.
    const pool = api.createPool({ maxConcurrent: 3, maxEntries: 16 });
    t.after(() => pool.dispose());

    const fortyPromises = [];
    for (let i = 0; i < 40; i += 1) {
        fortyPromises.push(
            pool.acquire({ size: "md", target: { kind: "vault", relativePath: `burst-${i}.png` } })
        );
    }
    const fortyHandles = await Promise.all(fortyPromises);
    assert.equal(peakActiveFetches <= 3, true, `peak inflight (${peakActiveFetches}) must stay <= 3`);
    assert.equal(fortyHandles.every((handle) => handle !== null), true);
    // All 40 are pinned simultaneously -> none evicted while pinned!
    assert.equal(pool.getStats().cacheSize, 40);
    assert.equal(pool.getStats().pinnedCount, 40);
    assert.equal(revokedUrls.length, 0, "pinned entries must never be evicted");

    // Releasing all 40 shrinks cache down to maxEntries (16) and revokes 24 oldest Blob URLs deterministically!
    for (const handle of fortyHandles) {
        handle.release();
        handle.release(); // idempotent
    }
    assert.equal(pool.getStats().pinnedCount, 0);
    assert.equal(pool.getStats().cacheSize, 16);
    assert.equal(revokedUrls.length, 24, "releasing pinned overflow must revoke evicted Blob URLs");

    // 3. Priority ordering ("high" strictly ahead of "low") + singleflight priority upgrade + shared abort.
    const prioPool = api.createPool({ maxConcurrent: 1, maxEntries: 16 });
    t.after(() => prioPool.dispose());
    startedPaths.length = 0;

    const blocker = createDeferred();
    const low1Gate = createDeferred();
    const low2Gate = createDeferred();
    const highGate = createDeferred();
    gatesByPath.set("blocker.png", blocker);
    gatesByPath.set("low-1.png", low1Gate);
    gatesByPath.set("low-2.png", low2Gate);
    gatesByPath.set("high-1.png", highGate);

    const pBlocker = prioPool.acquire({ size: "md", target: { kind: "vault", relativePath: "blocker.png" } });
    const pLow1 = prioPool.prefetch({ size: "md", target: { kind: "vault", relativePath: "low-1.png" } });
    const pLow2 = prioPool.prefetch({ size: "md", target: { kind: "vault", relativePath: "low-2.png" } });
    const pHigh = prioPool.acquire(
        { size: "md", target: { kind: "vault", relativePath: "high-1.png" } },
        { priority: "high" }
    );
    // Join queued low-2 with a high-priority acquire -> upgrades low-2 ahead of low-1 AND deduplicates to 1 RPC!
    const abortA = new AbortController();
    const pUpgradedA = prioPool.acquire(
        { size: "md", target: { kind: "vault", relativePath: "low-2.png" } },
        { priority: "high", signal: abortA.signal }
    );
    const pUpgradedB = prioPool.acquire(
        { size: "md", target: { kind: "vault", relativePath: "low-2.png" } },
        { priority: "high" }
    );
    assert.equal(prioPool.getStats().activeCount, 1);
    assert.equal(prioPool.getStats().queuedCount, 3);

    // Abort caller A of low-2; caller B + prefetch survive!
    abortA.abort();
    await assert.rejects(() => pUpgradedA, (err) => err?.code === "aborted");

    blocker.resolve();
    highGate.resolve();
    low2Gate.resolve();
    low1Gate.resolve();

    const [hBlocker, hHigh, hUpgradedB, okLow2, okLow1] = await Promise.all([
        pBlocker,
        pHigh,
        pUpgradedB,
        pLow2,
        pLow1,
    ]);
    assert.deepEqual(
        startedPaths,
        ["blocker.png", "high-1.png", "low-2.png", "low-1.png"],
        "high priority and upgraded singleflight key must dequeue strictly ahead of low prefetch"
    );
    assert.equal(hUpgradedB.url, hUpgradedB.result.url);
    assert.equal(okLow2, true);
    assert.equal(okLow1, true);
    hBlocker.release();
    hHigh.release();
    hUpgradedB.release();

    // Unsupported returns null on acquire and false on prefetch; operational errors reject acquire strictly.
    gatesByPath.clear();
    assert.equal(
        await prioPool.acquire({ size: "sm", target: { kind: "vault", relativePath: "unsupported.bin" } }),
        null
    );
    assert.equal(
        await prioPool.prefetch({ size: "sm", target: { kind: "vault", relativePath: "unsupported.bin" } }),
        false
    );
    await assert.rejects(
        () => prioPool.acquire({ size: "sm", target: { kind: "vault", relativePath: "error.png" } }),
        (err) => err instanceof TransportError && err.code === "thumbnail_os_backend_failed"
    );

    // Abort ALL joined callers of an in-flight request -> cancels underlying request AbortSignal.
    const cancelGate = createDeferred();
    let observedUnderlyingAborted = false;
    const cancelTransport = {
        kind: "tauri",
        pluginGetVaultThumbnail() {
            return cancelGate.promise;
        },
        resolveVaultThumbnailUrl: (size, path) => `http://127.0.0.1:3847/api/thumbnails/vault/${size}/${path}`,
    };
    const cancelGlobal = {
        ...globalObject,
        fetch(_url, init) {
            return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                    observedUnderlyingAborted = true;
                    reject(new Error("aborted"));
                });
            });
        },
    };
    const cancelApi = createScopedPluginThumbnailsApi(
        cancelTransport,
        { id: "app-gallery", origin: "core", permissions: ["file:read"] },
        { globalObject: cancelGlobal }
    );
    const cancelPool = cancelApi.createPool({ maxConcurrent: 1, maxEntries: 16 });
    t.after(() => cancelPool.dispose());
    const c1 = new AbortController();
    const c2 = new AbortController();
    const reqTarget = { size: "md", target: { kind: "vault", relativePath: "cancel-me.png" } };
    const pCancel1 = cancelPool.acquire(reqTarget, { signal: c1.signal });
    const pCancel2 = cancelPool.acquire(reqTarget, { signal: c2.signal });
    c1.abort();
    await assert.rejects(() => pCancel1, (err) => err?.code === "aborted");
    assert.equal(observedUnderlyingAborted, false, "underlying signal must stay active while caller 2 lives");
    c2.abort();
    await assert.rejects(() => pCancel2, (err) => err?.code === "aborted");
    assert.equal(observedUnderlyingAborted, true, "underlying signal must abort when ALL joined callers abort");

    // pool.trimMemory() clears both low-priority and high-priority queues and aborts active inflight tasks.
    const trimQBlocker = createDeferred();
    const trimQHighGate = createDeferred();
    gatesByPath.set("tq-blocker.png", trimQBlocker);
    gatesByPath.set("tq-high.png", trimQHighGate);
    const trimQPool = api.createPool({ maxConcurrent: 1, maxEntries: 16 });
    t.after(() => trimQPool.dispose());
    const pTqBlocker = trimQPool.acquire({ size: "sm", target: { kind: "vault", relativePath: "tq-blocker.png" } });
    const pTqLow = trimQPool.prefetch({ size: "sm", target: { kind: "vault", relativePath: "tq-low.png" } });
    const pTqHigh = trimQPool.acquire(
        { size: "sm", target: { kind: "vault", relativePath: "tq-high.png" } },
        { priority: "high" }
    );
    assert.equal(trimQPool.getStats().activeCount, 1);
    assert.equal(trimQPool.getStats().queuedCount, 2);
    trimQPool.trimMemory();
    assert.equal(await pTqLow, false, "trimMemory must cancel queued low-priority prefetch");
    await assert.rejects(
        () => pTqHigh,
        (err) => err?.code === "aborted",
        "trimMemory must cancel queued high-priority requests so hidden tiles do not repopulate blobs"
    );
    await assert.rejects(
        () => pTqBlocker,
        (err) => err?.code === "aborted",
        "trimMemory must abort active inflight requests"
    );
    assert.equal(trimQPool.getStats().queuedCount, 0, "trimMemory must drain all queued thumbnail tasks");
    trimQBlocker.resolve();
    trimQHighGate.resolve();
    await flushMicrotasks();
    assert.equal(trimQPool.getStats().activeCount, 0, "aborted inflight tasks must release active slot cleanly");
    assert.equal(trimQPool.getStats().cacheSize, 0, "aborted inflight tasks must not repopulate Blob cache after trimMemory");
    gatesByPath.clear();

    // 4. pool.bindImage pins on IntersectionObserver visible, unpins on scroll away, trims on trimMemory, and restores on visibilitychange.
    const bindPool = api.createPool({ maxConcurrent: 4, maxEntries: 16 });
    t.after(() => bindPool.dispose());
    const img = doc.createElement("img");
    doc.body.appendChild(img);
    let loadedCount = 0;
    const binding = bindPool.bindImage(
        img,
        { size: "md", target: { kind: "vault", relativePath: "visible-card.png" } },
        {
            onLoaded: () => {
                loadedCount += 1;
            },
        }
    );
    t.after(() => binding.dispose());

    const observer = observerInstances.at(-1);
    assert.ok(observer, "pool.bindImage must attach IntersectionObserver when available");
    assert.equal(loadedCount, 0, "must wait for intersection before loading");

    observer.trigger(img, true);
    await waitForSandboxCondition(() => loadedCount === 1);
    assert.equal(bindPool.getStats().pinnedCount, 1);
    assert.equal(img.getAttribute("data-thumbnail-state"), "ready");
    const firstSrc = img.src;
    assert.ok(firstSrc.startsWith("blob:core-pool-"));

    // Scroll away -> unpins without destroying cached entry immediately.
    observer.trigger(img, false);
    assert.equal(bindPool.getStats().pinnedCount, 0, "scrolling away must unpin cache entry");
    assert.equal(bindPool.getStats().cacheSize, 1, "unpinned entry remains in LRU cache until eviction/trim");
    assert.equal(img.getAttribute("src"), null);

    // Scroll back into view -> O(1) cache hit re-pins same URL without refetch!
    const countBeforeReenter = startedPaths.length;
    observer.trigger(img, true);
    await waitForSandboxCondition(() => loadedCount === 2);
    assert.equal(startedPaths.length, countBeforeReenter, "re-entering viewport must hit LRU cache");
    assert.equal(img.src, firstSrc);
    assert.equal(bindPool.getStats().pinnedCount, 1);

    // trimAllThumbnailBindings() trims pool bindings and evicts unpinned cache entries, revoking blob URL.
    const revokedBeforeTrim = revokedUrls.length;
    trimAllThumbnailBindings();
    assert.equal(img.getAttribute("src"), null);
    assert.equal(bindPool.getStats().cacheSize, 0);
    assert.equal(revokedUrls.length > revokedBeforeTrim, true, "trimMemory must revoke evicted blob URL");

    // Returning document visibility restores visible trimmed binding.
    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    const restoredObserver = observerInstances.at(-1);
    restoredObserver.trigger(img, true);
    await waitForSandboxCondition(() => loadedCount === 3);
    assert.equal(bindPool.getStats().pinnedCount, 1);

    // 5. lifecycleAbort automatically disposes all pools and revokes ALL entries (including pinned ones).
    const revokedBeforeAbort = revokedUrls.length;
    lifecycleAbort.abort();
    assert.equal(bindPool.getStats().cacheSize, 0);
    assert.equal(bindPool.getStats().pinnedCount, 0);
    assert.equal(revokedUrls.length > revokedBeforeAbort, true);
    assert.equal(
        await bindPool.acquire({ size: "md", target: { kind: "vault", relativePath: "after-dispose.png" } }),
        null,
        "disposed pool must prevent further loads"
    );
});

test("Sandbox iframe context.thumbnails.createPool + Host memory:trim propagation parity and self-contained bootstrap script", async (t) => {
    // 0. Verify buildSandboxFrameDocument() script compiles cleanly with zero module-level leaks.
    const frameDoc = buildSandboxFrameDocument();
    assert.doesNotThrow(() => new vm.Script(frameDoc.scriptSource), "sandbox bootstrap script must parse standalone");

    const doc = createMockDocument();
    let activeRpcCount = 0;
    let peakRpcCount = 0;
    const rpcStartedPaths = [];
    const { MockIntersectionObserver, instances: iframeObservers } =
        createControllableIntersectionObserver();

    let sandboxStats = null;
    let sandboxImg = null;
    let sandboxPool = null;
    let sandboxLoadCount = 0;
    let sandboxDedupResult = null;
    let sandboxAcquireOrder = null;

    const plugin = {
        active: true,
        enabled: true,
        id: "ext-pool",
        name: "Pool Ext",
        origin: "external",
        permissions: ["file:read"],
        ui: { entry: "ui/app.js", styles: null },
        uiSlots: [{ id: "main", order: 10, region: "window", title: "Pool" }],
        version: "1.0.0",
    };

    const harness = createSandboxTestHarness({
        baseGlobal: {
            IntersectionObserver: MockIntersectionObserver,
        },
        modulesByPluginId: {
            "ext-pool": {
                async activate(ctx) {
                    const pool = ctx.thumbnails.createPool({ maxConcurrent: 4, maxEntries: 16 });
                    sandboxPool = pool;

                    // 40 concurrent requests -> bounded to <= 4 concurrent RPCs (well below MAX_INFLIGHT_RPC_REQUESTS = 32).
                    const batch = [];
                    for (let i = 0; i < 40; i += 1) {
                        batch.push(
                            pool.acquire({ size: "sm", target: { kind: "vault", relativePath: `s-${i}.png` } })
                        );
                    }
                    const handles = await Promise.all(batch);
                    for (const handle of handles) {
                        handle.release();
                    }

                    // Singleflight dedup: 5 concurrent callers -> 1 RPC.
                    const dedupCalls = await Promise.all([
                        pool.acquire({ size: "md", target: { kind: "vault", relativePath: "dedup.png" } }),
                        pool.acquire({ size: "md", target: { kind: "vault", relativePath: "dedup.png" } }),
                        pool.acquire({ size: "md", target: { kind: "vault", relativePath: "dedup.png" } }),
                        pool.acquire({ size: "md", target: { kind: "vault", relativePath: "dedup.png" } }),
                        pool.prefetch({ size: "md", target: { kind: "vault", relativePath: "dedup.png" } }),
                    ]);
                    sandboxDedupResult = {
                        allSameUrl:
                            dedupCalls[0].url === dedupCalls[1].url &&
                            dedupCalls[1].url === dedupCalls[2].url &&
                            dedupCalls[2].url === dedupCalls[3].url,
                        prefetchOk: dedupCalls[4],
                    };
                    for (let i = 0; i < 4; i += 1) {
                        dedupCalls[i].release();
                    }

                    // Bind an image through pool for host -> iframe memory:trim + visibilitychange restore test.
                    const img = ctx.documentObject.createElement("img");
                    ctx.documentObject.body.appendChild(img);
                    sandboxImg = img;
                    pool.bindImage(
                        img,
                        { size: "md", target: { kind: "vault", relativePath: "hero.png" } },
                        {
                            lazy: false,
                            onLoaded: () => {
                                sandboxLoadCount += 1;
                            },
                        }
                    );
                    sandboxStats = () => pool.getStats();
                    sandboxAcquireOrder = true;
                    return { dispose: () => pool.dispose() };
                },
            },
        },
        testContext: t,
    });

    const rawTransport = {
        kind: "tauri",
        async pluginGetVaultThumbnail(_pluginId, relativePath) {
            activeRpcCount += 1;
            peakRpcCount = Math.max(peakRpcCount, activeRpcCount);
            rpcStartedPaths.push(relativePath);
            await new Promise((resolve) => setTimeout(resolve, 2));
            activeRpcCount -= 1;
            return {
                animated: false,
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: false,
                contentType: "image/png",
                etag: `"${relativePath}"`,
                height: 64,
                providerId: "os:test",
                sourceHeight: 128,
                sourceWidth: 128,
                status: "ready",
                width: 64,
            };
        },
        resolvePluginAssetUrl: (id, asset) => `stratomicon-plugin://localhost/${id}/${asset}`,
    };

    // Exercise FULL createShellPluginManager -> activateSandboxedExternalPlugin -> trimLazyPluginRuntimes() -> iframe "memory:trim"!
    let registeredWindowMount = null;
    const state = {
        activeVaultEpoch: 1,
        disposed: false,
        loadedPlugins: new Map(),
        loadingPlugins: new Set(),
        pluginDescriptors: new Map([[plugin.id, plugin]]),
        pluginRuntimeErrors: new Map(),
        restoreWorkspaceState: false,
        transport: rawTransport,
        vaultSnapshot: { path: "/vault" },
    };
    const bus = createSimpleEventBus();
    const pluginManager = createShellPluginManager({
        closeWindowById: async () => true,
        contextMenu: { closeForOwner() {}, containsNode: () => false, isOpen: () => false, open() {} },
        documentObject: doc,
        elements: {},
        emit: bus.emit,
        ensureDefaultWindowOpen() {},
        fetchPluginAssetText: harness.fetchPluginAssetText,
        focusWindowById: () => true,
        getFocusedPluginId: () => plugin.id,
        globalObject: harness.globalObject,
        importPluginModule: async () => ({}),
        isModalOpen: () => false,
        notify() {},
        on: bus.on,
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        openEntity: () => true,
        openVaultFile: async () => true,
        openVaultPath: async () => null,
        overlayController: { closeForOwner() {}, isModalOpen: () => false },
        reconcileShellView() {},
        renderRibbon() {},
        renderTopBar() {},
        setTheme() {},
        settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {} },
        spawnWindowByType: () => null,
        state,
        toggleTheme() {},
        triggerRebuildIndex: async () => null,
        vaultController: { openQuickSwitcher() {} },
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: "win-1" }),
            getAllWindows: () => [],
            getWindow: () => null,
            getWindowType: () => null,
            registerWindowType(spec) {
                registeredWindowMount = spec.mount;
                return () => {};
            },
            unloadPluginWindows: () => 0,
            unregisterWindowType: () => true,
        },
    });
    t.after(() => pluginManager.unloadAllPlugins());

    await pluginManager.loadUiPlugins([plugin], { skipDefaultWindow: true });
    assert.equal(typeof registeredWindowMount, "function", "external window slot must register");
    assert.equal(
        typeof state.loadedPlugins.get(plugin.id)?.trimMemory,
        "function",
        "external plugin record in loadedPlugins must store trimMemory()"
    );

    const winContainer = doc.createElement("div");
    doc.body.appendChild(winContainer);
    const unmountWindow = registeredWindowMount({
        container: winContainer,
        windowId: "win-1",
        windowShell: {
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 480, sizeClass: "medium", width: 640 }),
            onBeforeClose: () => () => {},
            onCaptureCloseState: () => () => {},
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
    t.after(() => unmountWindow());

    await waitForSandboxCondition(() => sandboxAcquireOrder === true && sandboxLoadCount === 1, 3_000);
    assert.equal(peakRpcCount <= 4, true, `sandbox peak inflight RPCs (${peakRpcCount}) must stay <= 4`);
    assert.equal(
        rpcStartedPaths.filter((p) => p === "dedup.png").length,
        1,
        "singleflight dedup in sandbox must execute only 1 RPC for 5 concurrent callers"
    );
    assert.deepEqual(sandboxDedupResult, { allSameUrl: true, prefetchOk: true });
    const frameRecord = harness.frames[0];
    assert.ok(frameRecord, "sandbox iframe must be recorded by harness");
    assert.equal(sandboxStats().cacheSize, 16, "sandbox LRU cache must evict down to maxEntries (16)");
    assert.equal(sandboxStats().pinnedCount, 1, "bound image must be pinned");
    assert.equal(
        frameRecord.revokedBlobUrls.length >= 25,
        true,
        `evicted sandbox LRU entries must revoke blob URLs (got ${frameRecord.revokedBlobUrls.length})`
    );
    assert.ok(sandboxImg.src.startsWith("blob:"));

    // Trigger host-wide trimAllPluginRuntimes() -> propagates "memory:trim" to external iframe!
    const revokedBeforeHostTrim = frameRecord.revokedBlobUrls.length;
    pluginManager.trimLazyPluginRuntimes();
    await waitForSandboxCondition(() => sandboxStats().cacheSize === 0, 1_500);
    assert.equal(sandboxImg.getAttribute("src"), null, "host memory:trim must trim sandbox bound image");
    assert.equal(sandboxStats().pinnedCount, 0);
    assert.equal(
        frameRecord.revokedBlobUrls.length > revokedBeforeHostTrim,
        true,
        "host memory:trim must revoke unpinned sandbox pool blob URLs"
    );

    // Visibility restore inside iframe automatically reloads the trimmed bound image!
    const iframeDoc = frameRecord.frameDocument;
    iframeDoc.visibilityState = "visible";
    iframeDoc.dispatchEvent({ type: "visibilitychange" });
    await waitForSandboxCondition(() => sandboxLoadCount === 2, 1_500);
    assert.equal(sandboxStats().pinnedCount, 1);
    assert.ok(sandboxImg.src.startsWith("blob:"));

    // Dispose cleans up all remaining blob URLs (including pinned ones).
    assert.equal(Array.isArray(iframeObservers), true);
    const revokedBeforeDispose = frameRecord.revokedBlobUrls.length;
    sandboxPool.dispose();
    assert.equal(sandboxStats().cacheSize, 0);
    assert.equal(frameRecord.revokedBlobUrls.length > revokedBeforeDispose, true);
});

test("Core createShellPluginManager wires config.watch and thumbnails.createPool with plugin-unload signal teardown", async (t) => {
    const doc = createMockDocument();
    const bus = createSimpleEventBus();
    const revokedUrls = [];
    let blobSeq = 0;
    const watchDeliveries = [];
    let capturedPool = null;
    let activeEpoch = 1;

    const corePlugin = {
        active: true,
        enabled: true,
        globalReadDomains: ["editor"],
        id: "app-core-demo",
        name: "Core Demo",
        origin: "core",
        permissions: ["settings:read", "file:read"],
        ui: { entry: "ui/core-demo.js", styles: null },
        uiSlots: [],
        version: "1.0.0",
    };

    const rawTransport = {
        kind: "tauri",
        async pluginSettingsGet() {
            return { entries: { accent: "blue" }, value: null, view: "effective" };
        },
        async pluginGetVaultThumbnail() {
            return {
                animated: false,
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: false,
                contentType: "image/png",
                etag: '"core-demo"',
                height: 64,
                providerId: "os:test",
                sourceHeight: 64,
                sourceWidth: 64,
                status: "ready",
                width: 64,
            };
        },
        resolvePluginAssetUrl: (id, asset) => `stratomicon-plugin://localhost/${id}/${asset}`,
    };

    const state = {
        activeVaultEpoch: activeEpoch,
        disposed: false,
        loadedPlugins: new Map(),
        loadingPlugins: new Set(),
        pluginDescriptors: new Map([[corePlugin.id, corePlugin]]),
        pluginRuntimeErrors: new Map(),
        restoreWorkspaceState: false,
        transport: rawTransport,
        vaultSnapshot: { path: "/vault" },
    };

    const pluginManager = createShellPluginManager({
        closeWindowById: async () => true,
        contextMenu: { closeForOwner() {}, containsNode: () => false, isOpen: () => false, open() {} },
        documentObject: doc,
        elements: {},
        emit: bus.emit,
        ensureDefaultWindowOpen() {},
        focusWindowById: () => true,
        getFocusedPluginId: () => corePlugin.id,
        globalObject: {
            Blob,
            URL: {
                createObjectURL() {
                    blobSeq += 1;
                    return `blob:core-mgr-${blobSeq}`;
                },
                revokeObjectURL(url) {
                    revokedUrls.push(url);
                },
            },
            atob: globalThis.atob,
            document: doc,
        },
        importPluginModule: async () => ({
            async activate(ctx) {
                ctx.settings.watch((section) => watchDeliveries.push(section.accent));
                capturedPool = ctx.thumbnails.createPool({ maxConcurrent: 2, maxEntries: 16 });
                await capturedPool.acquire({
                    size: "sm",
                    target: { kind: "vault", relativePath: "cover.png" },
                });
                return { dispose() {} };
            },
        }),
        isModalOpen: () => false,
        notify() {},
        on: bus.on,
        openEntity: () => true,
        openVaultFile: async () => true,
        openVaultPath: async () => null,
        overlayController: { closeForOwner() {}, isModalOpen: () => false },
        reconcileShellView() {},
        renderRibbon() {},
        renderTopBar() {},
        setTheme() {},
        settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {} },
        spawnWindowByType: () => null,
        state,
        toggleTheme() {},
        triggerRebuildIndex: async () => null,
        vaultController: { openQuickSwitcher() {} },
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: null }),
            getAllWindows: () => [],
            getWindow: () => null,
            getWindowType: () => null,
            registerWindowType: () => () => {},
            unloadPluginWindows: () => 0,
            unregisterWindowType: () => true,
        },
    });
    t.after(() => pluginManager.unloadAllPlugins());

    await pluginManager.loadUiPlugins([corePlugin], { skipDefaultWindow: true });
    assert.ok(capturedPool, "Core plugin must receive thumbnails.createPool");
    assert.equal(capturedPool.getStats().pinnedCount, 1);

    bus.emit("core:settings:changed", {
        event: {
            bucket: "vault_shared",
            keys: ["accent"],
            scope: { kind: "plugin", name: "app-core-demo" },
            type: "settings_changed",
        },
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.deepEqual(watchDeliveries, ["blue"]);

    // Unloading the Core plugin aborts signal -> unsubscribes settings.watch AND disposes thumbnail pool (revoking pinned blob!).
    pluginManager.unloadPluginById(corePlugin.id);
    assert.equal(bus.listenerCount("core:settings:changed"), 0);
    assert.equal(capturedPool.getStats().cacheSize, 0);
    assert.equal(revokedUrls.length, 1);
});

test("shared IntersectionObserver, evicted blob revocation, maxBytes cap, cached SVG template cloning, media URL pool LRU/trim, and watcher onError hooks", async (t) => {
    const { createShellIcon } = await import("../../frontend/shared/icons.js");
    const { createPluginMediaUrlPool } = await import("../../frontend/shared/plugin_media_urls.js");
    const { createPluginSettingsWatcher } = await import("../../frontend/shared/plugin_config_watch.js");
    const { createPluginVaultWatcher } = await import("../../frontend/shared/plugin_vault_watch.js");
    const { createShellActionRegistry } = await import("../../frontend/shell/action_registry.js");
    const { registerBuiltInShellCommands } = await import("../../frontend/shell/command_registry.js");
    const { startShellPerfSpan } = await import("../../frontend/shell/diagnostics.js");

    // 1. Shared IntersectionObserver across 4 bindImage calls spawns 1 observer and disconnects at 0.
    const doc = createMockDocument();
    const { MockIntersectionObserver, instances: observerInstances } =
        createControllableIntersectionObserver();
    const revokedUrls = [];
    let blobSeq = 0;
    const globalObject = {
        Blob,
        IntersectionObserver: MockIntersectionObserver,
        URL: {
            createObjectURL: () => `blob:shared-io-${++blobSeq}`,
            revokeObjectURL: (url) => revokedUrls.push(url),
        },
        atob: globalThis.atob,
        document: doc,
    };
    const api = createScopedPluginThumbnailsApi(
        {
            kind: "tauri",
            async pluginGetVaultThumbnail(_pluginId, relativePath) {
                return {
                    animated: false,
                    bytesBase64: PNG_1X1_BASE64,
                    cacheHit: false,
                    contentType: "image/png",
                    etag: `"${relativePath}"`,
                    height: 64,
                    providerId: "os:test",
                    sourceHeight: 64,
                    sourceWidth: 64,
                    status: "ready",
                    width: 64,
                };
            },
        },
        { id: "app-gallery", origin: "core", permissions: ["file:read"] },
        { globalObject }
    );
    const pool = api.createPool({ maxBytes: 128, maxConcurrent: 2, maxEntries: 16 });
    t.after(() => pool.dispose());
    const bindings = [];
    for (let i = 0; i < 4; i += 1) {
        const img = doc.createElement("img");
        doc.body.appendChild(img);
        bindings.push(pool.bindImage(img, { size: "sm", target: { kind: "vault", relativePath: `s-${i}.png` } }));
    }
    assert.equal(observerInstances.length, 1, "multiple bindImage calls must share one IntersectionObserver");
    for (const binding of bindings) {
        binding.dispose();
    }
    assert.equal(observerInstances[0].disconnected, true, "shared IntersectionObserver must disconnect at 0 targets");

    // 2. Overwritten/maxBytes-evicted entry tracks cachedBytes and revokes orphaned Blob URL on final release.
    const h1 = await pool.acquire({ size: "sm", target: { kind: "vault", relativePath: "a.png" } });
    const h2 = await pool.acquire({ size: "sm", target: { kind: "vault", relativePath: "b.png" } });
    assert.ok(h1 && h2);
    assert.equal(pool.getStats().cachedBytes > 0, true);
    h1.release();
    h2.release();
    assert.equal(pool.getStats().cachedBytes <= pool.getStats().maxBytes, true);

    // 3. Cached SVG template cloning returns distinct SVG nodes when cloneNode exists.
    const svgA = createShellIcon(doc, "search", "ui-icon-sm");
    const svgB = createShellIcon(doc, "search", "ui-icon-sm");
    assert.equal(svgA !== svgB, true, "cached template cloning must produce distinct SVG elements");
    assert.equal(svgA.getAttribute("class"), "ui-icon ui-icon-sm");
    assert.equal(svgB.getAttribute("class"), "ui-icon ui-icon-sm");

    // 4. Media URL pool enforces bounded LRU cap (maxEntries) and trimMemory() revokes active Blob URLs.
    const mediaRevoked = [];
    let mediaSeq = 0;
    const mediaPool = createPluginMediaUrlPool({
        globalObject: {
            Blob,
            URL: {
                createObjectURL: () => `blob:media-${++mediaSeq}`,
                revokeObjectURL: (url) => mediaRevoked.push(url),
            },
            atob: globalThis.atob,
        },
        poolOptions: { maxEntries: 4 },
        readVaultFileBase64: async () => ({ bytesBase64: PNG_1X1_BASE64, mimeType: "image/png" }),
    });
    const m1 = await mediaPool.acquireBlobFallback({ kind: "vault", relativePath: "a.png" });
    const m2 = await mediaPool.acquireBlobFallback({ kind: "vault", relativePath: "b.png" });
    const m3 = await mediaPool.acquireBlobFallback({ kind: "vault", relativePath: "c.png" });
    const m4 = await mediaPool.acquireBlobFallback({ kind: "vault", relativePath: "d.png" });
    const m5 = await mediaPool.acquireBlobFallback({ kind: "vault", relativePath: "e.png" });
    assert.ok(m1?.url && m2?.url && m3?.url && m4?.url && m5?.url);
    assert.deepEqual(mediaRevoked, [m1.url], "media URL pool must LRU-evict oldest blob URL beyond maxEntries");
    mediaPool.trimMemory();
    assert.equal(mediaRevoked.length, 5, "media URL pool trimMemory must revoke all active blob URLs");

    // 5. Watchers invoke onError instead of silent catch {}.
    const watcherErrors = [];
    const unsubSettings = createPluginSettingsWatcher({
        callback() {},
        getEntries: async () => {
            throw new Error("settings-boom");
        },
        makeError: (code, message) => Object.assign(new Error(message), { code }),
        onError: (topic) => watcherErrors.push(topic),
        onShellEvent: () => () => {},
        options: { immediate: true },
        plugin: { id: "demo", origin: "core", permissions: ["settings:read"] },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    unsubSettings();
    assert.equal(
        watcherErrors.some((topic) => topic.startsWith("settings_watch.fetch_failed")),
        true
    );

    let vaultBusHandler = null;
    const unsubVault = createPluginVaultWatcher({
        onError: (topic) => watcherErrors.push(topic),
        onShellEvent: (topic, fn) => {
            if (topic === "core:file:changed") {
                vaultBusHandler = fn;
            }
            return () => {
                throw new Error("unsub-boom");
            };
        },
        optionsOrCallback: { debounceMs: 0 },
        maybeCallback: () => {
            throw new Error("cb-boom");
        },
    });
    vaultBusHandler?.({ event: { relativePath: "note.nom" }, vaultEpoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    unsubVault();
    assert.equal(watcherErrors.includes("vault_watch.callback_failed"), true);
    assert.equal(watcherErrors.includes("vault_watch.unsubscribe_failed"), true);

    // 6. Action registry snapshots + subscribe + monotonic version + 9 new built-in shell commands + F11/Alt+Ctrl+F.
    const registry = createShellActionRegistry();
    const versionLog = [];
    const unsubRegistry = registry.subscribe((version) => versionLog.push(version));
    const initialVersion = registry.version;
    const builtIn = registerBuiltInShellCommands(registry, {
        applyLayoutPreset() {},
        balanceSplits() {},
        duplicateFocused() {},
        getLayoutPresets: () => [],
        openSettings() {},
        openShortcuts() {},
        openVaults() {},
        redoLayout() {},
        reloadPlugins() {},
        savePreset() {},
        setSystemTheme() {},
        toggleHeaders() {},
        toggleMaximize() {},
        toggleTheme() {},
        undoLayout() {},
    });
    t.after(() => builtIn.dispose());
    assert.equal(registry.version > initialVersion, true);
    assert.equal(versionLog.length > 0, true);
    unsubRegistry();
    const allIds = new Set(registry.listAllActions().map((entry) => entry.id));
    for (const requiredId of [
        "shell:open-command-palette",
        "shell:open-fast-switcher",
        "shell:close-window",
        "shell:split-right",
        "shell:split-bottom",
        "shell:toggle-split-axis",
        "shell:toggle-drawer-left",
        "shell:toggle-drawer-right",
        "shell:toggle-drawer-bottom",
    ]) {
        assert.equal(allIds.has(requiredId), true, `missing built-in shell command ${requiredId}`);
    }
    const osFsEntry = registry.listAllActions().find((entry) => entry.id === "shell:toggle-os-fullscreen");
    assert.deepEqual(osFsEntry?.shortcuts, ["F11", "Alt+Ctrl+F"]);
    assert.equal(osFsEntry?.origin, "shell");
    assert.equal(osFsEntry?.sourceKind, "command");
    assert.equal(osFsEntry?.canExecuteGlobally, true);

    // 7. startShellPerfSpan is zero-alloc frozen NOOP when trace inactive and emits duration_ms when active.
    const perfLogs = [];
    const inactiveSpan = startShellPerfSpan({ loggingEnabled: false, loggingLevel: "info" }, "ui", "shell.perf.test", 0);
    assert.equal(Object.isFrozen(inactiveSpan), true);
    assert.equal(inactiveSpan.end(), false);
    const activeSpan = startShellPerfSpan(
        {
            disposed: false,
            loggingEnabled: true,
            loggingLevel: "trace",
            loggingPolicySynced: true,
            transport: {
                async logEvent(level, tag, event, fields) {
                    perfLogs.push({ event, fields, level, tag });
                    return { recorded: true };
                },
            },
        },
        "ui",
        "shell.perf.test",
        0
    );
    assert.equal(activeSpan.end({ phase: "unit" }), true);
    assert.equal(perfLogs.length, 1);
    assert.equal(typeof perfLogs[0].fields.duration_ms, "number");
});
