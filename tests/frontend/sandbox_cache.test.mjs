// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import {
    MAX_CACHE_PUT_RPC_PAYLOAD_BYTES,
    MAX_RPC_PAYLOAD_BYTES,
    createPluginBridgeRpcDispatcher,
    validatePluginBridgeRequest,
} from "../../frontend/plugin-host/iframe_rpc.js";
import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import {
    MAX_CACHE_ENTRY_BYTES_CORE,
    MAX_CACHE_ENTRY_BYTES_EXTERNAL,
    createScopedPluginCacheApi,
} from "../../frontend/plugin-host/sandbox_cache.js";
import { createSandboxPluginContext } from "../../frontend/plugin-host/sandbox_context.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "../../frontend/plugin-host/sandbox_crypto.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

function createMockCacheTransport() {
    /** @type {Map<string, Map<string, { contentType: string, dataBase64: string, key: string, sizeBytes: number, updatedAtMs: number }>>} */
    const partitions = new Map();
    /** @type {Array<{ args: Array<unknown>, method: string }>} */
    const calls = [];

    const bucketFor = (pluginId, scope) => {
        const key = `${pluginId}::${scope}`;
        if (!partitions.has(key)) {
            partitions.set(key, new Map());
        }
        return partitions.get(key);
    };

    const transport = {
        calls,
        kind: "tauri",
        async pluginCacheClear(pluginId, scope, expectedVaultEpoch) {
            calls.push({ args: [pluginId, scope, expectedVaultEpoch], method: "pluginCacheClear" });
            const scopes = scope === "all" ? ["persistent", "temp"] : [scope];
            let removedEntries = 0;
            let removedBytes = 0;
            for (const targetScope of scopes) {
                const map = bucketFor(pluginId, targetScope);
                for (const item of map.values()) {
                    removedEntries += 1;
                    removedBytes += item.sizeBytes;
                }
                map.clear();
            }
            return { removedBytes, removedEntries, scope };
        },
        async pluginCacheDelete(pluginId, scope, key, expectedVaultEpoch) {
            calls.push({
                args: [pluginId, scope, key, expectedVaultEpoch],
                method: "pluginCacheDelete",
            });
            const map = bucketFor(pluginId, scope);
            return { deleted: map.delete(key), key };
        },
        async pluginCacheGet(pluginId, scope, key) {
            calls.push({ args: [pluginId, scope, key], method: "pluginCacheGet" });
            const entry = bucketFor(pluginId, scope).get(key) ?? null;
            return { entry: entry ? { ...entry } : null };
        },
        async pluginCacheList(pluginId, scope, prefix) {
            calls.push({ args: [pluginId, scope, prefix], method: "pluginCacheList" });
            const entries = [];
            let totalBytes = 0;
            for (const item of bucketFor(pluginId, scope).values()) {
                if (prefix && !item.key.startsWith(prefix)) {
                    continue;
                }
                entries.push({
                    contentType: item.contentType,
                    key: item.key,
                    sizeBytes: item.sizeBytes,
                    updatedAtMs: item.updatedAtMs,
                });
                totalBytes += item.sizeBytes;
            }
            entries.sort((left, right) => left.key.localeCompare(right.key));
            return { entries, totalBytes };
        },
        async pluginCachePut(pluginId, scope, key, dataBase64, contentType, expectedVaultEpoch) {
            calls.push({
                args: [pluginId, scope, key, dataBase64, contentType, expectedVaultEpoch],
                method: "pluginCachePut",
            });
            const decodedLen = Buffer.from(dataBase64, "base64").length;
            const entry = {
                contentType: contentType ?? "application/octet-stream",
                dataBase64,
                key,
                sizeBytes: decodedLen,
                updatedAtMs: 1_700_000_000_000,
            };
            bucketFor(pluginId, scope).set(key, entry);
            return {
                contentType: entry.contentType,
                key: entry.key,
                sizeBytes: entry.sizeBytes,
                updatedAtMs: entry.updatedAtMs,
            };
        },
        async pluginCacheStats(pluginId) {
            calls.push({ args: [pluginId], method: "pluginCacheStats" });
            const persistent = bucketFor(pluginId, "persistent");
            const temp = bucketFor(pluginId, "temp");
            let persistentBytes = 0;
            for (const item of persistent.values()) {
                persistentBytes += item.sizeBytes;
            }
            let tempBytes = 0;
            for (const item of temp.values()) {
                tempBytes += item.sizeBytes;
            }
            return {
                persistentBytes,
                persistentEntries: persistent.size,
                persistentQuotaBytes: 32 * 1024 * 1024,
                pluginId,
                tempBytes,
                tempEntries: temp.size,
                tempQuotaBytes: 32 * 1024 * 1024,
            };
        },
    };
    return transport;
}

test("createScopedPluginCacheApi enforces cache permissions, key/scope validation, Uint8Array encoding, isolation, and vault_epoch", async () => {
    const transport = createMockCacheTransport();
    let currentEpoch = 7;
    let alphaActive = true;

    const alphaDescriptor = () => ({
        active: alphaActive,
        enabled: alphaActive,
        id: "alpha-plugin",
        origin: "external",
        permissions: ["cache:read", "cache:write"],
        status: alphaActive ? "active" : "disabled",
    });
    const betaDescriptor = {
        active: true,
        enabled: true,
        id: "beta-plugin",
        origin: "external",
        permissions: ["cache:read", "cache:write"],
        status: "active",
    };
    const readOnlyDescriptor = {
        active: true,
        enabled: true,
        id: "ro-plugin",
        origin: "external",
        permissions: ["cache:read"],
        status: "active",
    };

    const alphaCache = createScopedPluginCacheApi(transport, alphaDescriptor(), {
        getLiveDescriptor: alphaDescriptor,
        getVaultEpoch: () => currentEpoch,
    });
    const betaCache = createScopedPluginCacheApi(transport, betaDescriptor, {
        getVaultEpoch: () => currentEpoch,
    });
    const readOnlyCache = createScopedPluginCacheApi(transport, readOnlyDescriptor);

    assert.equal(Object.isFrozen(alphaCache), true, "context.cache API must be frozen");

    // 1. Put Uint8Array into persistent cache + Base64 into temp cache.
    const meta = await alphaCache.put("render:page-1", new Uint8Array([104, 105]), {
        contentType: "text/plain",
        scope: "persistent",
    });
    assert.equal(meta.key, "render:page-1");
    assert.equal(meta.sizeBytes, 2);
    assert.equal(meta.contentType, "text/plain");
    assert.equal(
        transport.calls[0].args[5],
        7,
        "context.cache.put must forward live vault_epoch"
    );

    await alphaCache.put("scratch:tmp", "dGVtcA==", { scope: "temp" });
    const loadedPersistent = await alphaCache.get("render:page-1");
    assert.equal(loadedPersistent !== null, true);
    assert.equal(loadedPersistent.dataBase64, "aGk=");

    const loadedTemp = await alphaCache.get("scratch:tmp", "temp");
    assert.equal(loadedTemp !== null, true);
    assert.equal(loadedTemp.dataBase64, "dGVtcA==");

    // 2. Cross-plugin isolation: beta-plugin never sees alpha-plugin keys.
    const betaMiss = await betaCache.get("render:page-1");
    assert.equal(betaMiss, null);

    // 3. Listing with prefix & stats.
    const listed = await alphaCache.list({ prefix: "render:", scope: "persistent" });
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0].key, "render:page-1");
    const stats = await alphaCache.stats();
    assert.equal(stats.persistentEntries, 1);
    assert.equal(stats.tempEntries, 1);

    // 4. Read-only plugin cannot mutate cache.
    await assert.rejects(
        () => readOnlyCache.put("k1", "YQ=="),
        (error) => error?.code === "permission_denied"
    );
    await assert.rejects(
        () => readOnlyCache.delete("k1"),
        (error) => error?.code === "permission_denied"
    );
    await assert.rejects(
        () => readOnlyCache.clear(),
        (error) => error?.code === "permission_denied"
    );

    // 5. Invalid keys, reserved names, and scopes fail before touching transport.
    const callsBeforeValidation = transport.calls.length;
    await assert.rejects(
        () => alphaCache.get("../escape"),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => alphaCache.get("CON"),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => alphaCache.get("valid-key", { scope: /** @type {any} */ ("synced") }),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => alphaCache.put("valid-key", "YQ==", { contentType: "text/plain\r\nX-Inject: 1" }),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => alphaCache.put("oversized-bytes", new Uint8Array(MAX_CACHE_ENTRY_BYTES_EXTERNAL + 1)),
        (error) => error?.code === "cache_entry_too_large"
    );
    assert.equal(
        transport.calls.length,
        callsBeforeValidation,
        "client-side validation must block invalid inputs before transport"
    );

    // 6. Live deactivation immediately blocks subsequent cache calls.
    alphaActive = false;
    await assert.rejects(
        () => alphaCache.get("render:page-1"),
        (error) => error?.code === "plugin_disabled"
    );
});

test("sandbox_cache handles cross-realm Uint8Array, multi-chunk base64 without mid-padding, origin caps, and malformed expectedVaultEpoch", async () => {
    const transport = createMockCacheTransport();
    const externalPlugin = {
        active: true,
        enabled: true,
        id: "ext-cap",
        origin: "external",
        permissions: ["cache:read", "cache:write"],
        status: "active",
    };
    const unknownOriginPlugin = {
        active: true,
        enabled: true,
        id: "unknown-cap",
        permissions: ["cache:read", "cache:write"],
        status: "active",
    };
    const corePlugin = {
        active: true,
        enabled: true,
        id: "core-cap",
        origin: "core",
        permissions: ["cache:read", "cache:write"],
        status: "active",
    };

    const externalCache = createScopedPluginCacheApi(transport, externalPlugin, {
        getVaultEpoch: () => 5,
    });
    const unknownOriginCache = createScopedPluginCacheApi(transport, unknownOriginPlugin, {
        getVaultEpoch: () => 5,
    });
    const coreCache = createScopedPluginCacheApi(transport, corePlugin, {
        getVaultEpoch: () => 5,
    });

    // Cross-realm Uint8Array spanning multiple 24,576-byte chunks with non-multiple-of-3 tail.
    const crossRealmBytes = vm.runInNewContext(
        "(() => { const arr = new Uint8Array(50_005); for (let i = 0; i < arr.length; i += 1) arr[i] = (i * 31) & 0xff; return arr; })()"
    );
    assert.equal(crossRealmBytes instanceof Uint8Array, false, "vm Uint8Array must be cross-realm");
    await externalCache.put("cross:chunked", crossRealmBytes, { contentType: "application/octet-stream" });
    const expectedBase64 = Buffer.from(crossRealmBytes).toString("base64");
    const encodedCall = transport.calls[transport.calls.length - 1];
    assert.equal(
        encodedCall.args[3],
        expectedBase64,
        "chunked base64 encoding must match canonical RFC 4648 without mid-stream padding"
    );

    // Non-Uint8Array views (Uint16Array, DataView) must be rejected.
    await assert.rejects(
        () => externalCache.put("bad-view", /** @type {any} */ (new Uint16Array(4))),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => externalCache.put("bad-dv", /** @type {any} */ (new DataView(new ArrayBuffer(4)))),
        (error) => error?.code === "cache_invalid_input"
    );

    // Origin caps: External & unknown default to 2 MiB; Core allows up to 8 MiB.
    const overExternalBytes = new Uint8Array(MAX_CACHE_ENTRY_BYTES_EXTERNAL + 1);
    await assert.rejects(
        () => externalCache.put("too-big-ext", overExternalBytes),
        (error) => error?.code === "cache_entry_too_large"
    );
    await assert.rejects(
        () => unknownOriginCache.put("too-big-unknown", overExternalBytes),
        (error) => error?.code === "cache_entry_too_large"
    );
    const corePutMeta = await coreCache.put("ok-core-over-2m", overExternalBytes);
    assert.equal(corePutMeta.sizeBytes, MAX_CACHE_ENTRY_BYTES_EXTERNAL + 1);
    await assert.rejects(
        () => coreCache.put("too-big-core", new Uint8Array(MAX_CACHE_ENTRY_BYTES_CORE + 1)),
        (error) => error?.code === "cache_entry_too_large"
    );

    // Malformed expectedVaultEpoch must fail closed with cache_invalid_input instead of falling back.
    const callsBeforeEpochErrors = transport.calls.length;
    for (const badEpoch of ["bad", -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await assert.rejects(
            () =>
                externalCache.put("epoch:put", "YQ==", {
                    expectedVaultEpoch: /** @type {any} */ (badEpoch),
                }),
            (error) => error?.code === "cache_invalid_input"
        );
        await assert.rejects(
            () =>
                externalCache.delete("epoch:del", {
                    expectedVaultEpoch: /** @type {any} */ (badEpoch),
                }),
            (error) => error?.code === "cache_invalid_input"
        );
        await assert.rejects(
            () =>
                externalCache.clear({
                    expectedVaultEpoch: /** @type {any} */ (badEpoch),
                    scope: "persistent",
                }),
            (error) => error?.code === "cache_invalid_input"
        );
    }
    assert.equal(
        transport.calls.length,
        callsBeforeEpochErrors,
        "malformed expectedVaultEpoch must not reach transport"
    );
});

test("sandbox_context cache handles cross-realm Uint8Array, btoa fallback, strict type errors, and defaults expectedVaultEpoch to activeVaultEpoch", async () => {
    /** @type {Array<{ method: string, params: Record<string, any> }>} */
    const sent = [];
    const createContextWithWindow = (windowObject, activeVaultEpoch = 11) =>
        createSandboxPluginContext({
            activeLocalOverlayServices: new Set(),
            createWindowController: () => null,
            documentObject: createMockDocument(),
            eventListeners: new Map(),
            flushDirtyStateProviders: () => {},
            initPayload: {
                hasShellApi: false,
                plugin: { id: "ctx-cache", origin: "external", permissions: ["cache:read", "cache:write"] },
            },
            lifecycleSignal: new AbortController().signal,
            mountedCleanups: [],
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            runtime: {
                activeRestoreWorkspaceState: false,
                activeSlotId: null,
                activeSurface: "window",
                activeTheme: "dark",
                activeVaultEpoch,
                activeWindowController: null,
                activeWindowId: null,
                activeWorkspaceId: 1,
                disposed: false,
                stateDirty: false,
                stateSaveTimerId: null,
            },
            runtimeModules: { createSandboxUiAdapter: () => Object.freeze({}) },
            sandboxKit: {},
            sendRpcRequest: async (method, params = {}) => {
                sent.push({ method, params });
                return { ok: true };
            },
            slotActionHandlers: [],
            slotActivateHandlers: [],
            stateProviders: [],
            stateSaveDebounceMs: 200,
            windowObject,
            windowOpenEntityHandlers: [],
            windowOpenVaultFileHandlers: [],
        }).sandboxContext;

    // 1. Missing windowObject.btoa falls back to globalThis.btoa + cross-realm Uint8Array works.
    const ctxNoBtoa = createContextWithWindow({}, 11);
    const crossRealm = vm.runInNewContext("new Uint8Array([115, 116, 114, 97, 116])");
    await ctxNoBtoa.cache.put("bin:1", crossRealm, { contentType: "application/octet-stream" });
    assert.equal(sent[0].method, "cache.put");
    assert.equal(sent[0].params.dataBase64, Buffer.from("strat").toString("base64"));
    assert.equal(
        sent[0].params.expectedVaultEpoch,
        11,
        "cache.put must default omitted expectedVaultEpoch to runtime.activeVaultEpoch"
    );

    await ctxNoBtoa.cache.delete("bin:1");
    assert.equal(sent[1].method, "cache.delete");
    assert.equal(sent[1].params.expectedVaultEpoch, 11);

    await ctxNoBtoa.cache.clear("temp");
    assert.equal(sent[2].method, "cache.clear");
    assert.equal(sent[2].params.expectedVaultEpoch, 11);

    // Explicit expectedVaultEpoch is preserved.
    await ctxNoBtoa.cache.put("bin:2", "YQ==", { expectedVaultEpoch: 99 });
    assert.equal(sent[3].params.expectedVaultEpoch, 99);

    // 2. windowObject.btoa bound to windowObject does not throw Illegal invocation.
    const strictWindow = {
        btoa(binary) {
            if (this !== strictWindow) {
                throw new TypeError("Illegal invocation");
            }
            return globalThis.btoa(binary);
        },
    };
    const ctxStrictBtoa = createContextWithWindow(strictWindow, 12);
    await ctxStrictBtoa.cache.put("bin:strict", new Uint8Array([65, 66, 67]));
    assert.equal(sent[4].params.dataBase64, "QUJD");

    // 3. Invalid payload types and > 2 MiB payloads return rejected Promises with structured codes.
    await assert.rejects(
        () => ctxStrictBtoa.cache.put("bad:num", /** @type {any} */ (42)),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => ctxStrictBtoa.cache.put("bad:obj", /** @type {any} */ ({ a: 1 })),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => ctxStrictBtoa.cache.put("bad:big", new Uint8Array(2 * 1024 * 1024 + 1)),
        (error) => error?.code === "cache_entry_too_large"
    );
});

test("iframe_rpc and mountSandboxedPluginIframe support 1.5 MiB cache.put round-trip, preserve smaller overrides, and resolve getVaultEpoch priority", async (t) => {
    const onePointFiveMiB = 1_572_864;
    const largePayloadBase64 = "A".repeat(Math.ceil(onePointFiveMiB / 3) * 4);

    // 1. Default validation permits 1.5 MiB cache.put, rejects > MAX_CACHE_PUT_RPC_PAYLOAD_BYTES,
    //    keeps 1 MiB cap for other methods, and preserves explicit smaller overrides.
    const okCachePut = validatePluginBridgeRequest({
        id: 1,
        method: "cache.put",
        params: { dataBase64: largePayloadBase64, key: "big:1", scope: "persistent" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(okCachePut.ok, true, "1.5 MiB cache.put must pass default bridge RPC payload bounds");

    const tooBigCachePut = validatePluginBridgeRequest({
        id: 2,
        method: "cache.put",
        params: {
            dataBase64: "A".repeat(MAX_CACHE_PUT_RPC_PAYLOAD_BYTES + 16),
            key: "big:2",
            scope: "persistent",
        },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(tooBigCachePut.ok, false);
    assert.equal(tooBigCachePut.code, "payload_too_large");

    const bigNonCache = validatePluginBridgeRequest({
        id: 3,
        method: "settings.set",
        params: { key: "x", value: "A".repeat(MAX_RPC_PAYLOAD_BYTES + 16) },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(bigNonCache.ok, false);
    assert.equal(bigNonCache.code, "payload_too_large");

    const smallOverrideDispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        maxPayloadBytes: 1024,
        plugin: { id: "tight-cap", origin: "external", permissions: ["cache:write"] },
        scopedCache: createScopedPluginCacheApi(createMockCacheTransport(), {
            active: true,
            enabled: true,
            id: "tight-cap",
            origin: "external",
            permissions: ["cache:write"],
            status: "active",
        }),
        scopedLog: /** @type {any} */ ({ event: () => {}, warn: () => {} }),
        scopedTransport: /** @type {any} */ ({}),
    });
    t.after(() => smallOverrideDispatcher.dispose());
    const rejectedSmallOverride = await smallOverrideDispatcher.handleRequest({
        id: 4,
        method: "cache.put",
        params: { dataBase64: "A".repeat(2048), key: "over-1k", scope: "persistent" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(rejectedSmallOverride.ok, false);
    assert.equal(
        rejectedSmallOverride.error?.code,
        "payload_too_large",
        "explicit smaller maxPayloadBytes override must remain enforced on cache.put"
    );

    // 2. Real iframe sandbox round-trip of 1.5 MiB Uint8Array + vaultEpoch resolution priority.
    const transport = createMockCacheTransport();
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    let roundTripResult = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "large-cache-plugin": {
                async activate(context) {
                    const bytes = new Uint8Array(onePointFiveMiB);
                    bytes[0] = 0x53;
                    bytes[onePointFiveMiB - 1] = 0x54;
                    const putMeta = await context.cache.put("blob:1.5mb", bytes, {
                        contentType: "application/octet-stream",
                        expectedVaultEpoch: null,
                        scope: "persistent",
                    });
                    const fetched = await context.cache.get("blob:1.5mb", { scope: "persistent" });
                    roundTripResult = {
                        base64Length: fetched?.dataBase64?.length ?? 0,
                        sizeBytes: putMeta.sizeBytes,
                    };
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject,
        entrySource: "mock-large-cache",
        getVaultEpoch: () => 21,
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            active: true,
            enabled: true,
            id: "large-cache-plugin",
            name: "Large cache plugin",
            origin: "external",
            permissions: ["cache:read", "cache:write"],
            status: "active",
            ui: { entry: "ui/index.js", styles: null, tagName: null },
            uiSlots: [],
        },
        shellApi: /** @type {any} */ ({ getVaultEpoch: () => 3 }),
        surface: "window",
        transport,
        vaultEpoch: 9,
    });
    t.after(async () => {
        await handle.disposeAsync({ immediate: true });
    });

    assert.equal(await handle.ready, true);
    await settleSandboxMessages();

    assert.equal(roundTripResult !== null, true, "1.5 MiB sandbox cache.put round-trip must finish");
    assert.equal(roundTripResult.sizeBytes, onePointFiveMiB);
    assert.equal(roundTripResult.base64Length, Math.ceil(onePointFiveMiB / 3) * 4);
    assert.equal(
        transport.calls[0].args[5],
        21,
        "mountSandboxedPluginIframe must prioritize options.getVaultEpoch over vaultEpoch and shellApi"
    );

    // 3. Without options.getVaultEpoch, mountSandboxedPluginIframe falls back to options.vaultEpoch over shellApi.
    const transportFallback = createMockCacheTransport();
    const fallbackContainer = documentObject.createElement("div");
    documentObject.body.appendChild(fallbackContainer);
    const fallbackHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "epoch-fallback-plugin": {
                async activate(context) {
                    await context.cache.put("epoch:fallback", "YQ==", { expectedVaultEpoch: null });
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });
    const fallbackHandle = mountSandboxedPluginIframe(fallbackContainer, {
        documentObject,
        entrySource: "mock-epoch-fallback",
        globalObject: fallbackHarness.globalObject,
        onIframeMounted: fallbackHarness.onSandboxIframeMounted,
        plugin: {
            active: true,
            enabled: true,
            id: "epoch-fallback-plugin",
            name: "Epoch fallback plugin",
            origin: "external",
            permissions: ["cache:read", "cache:write"],
            status: "active",
            ui: { entry: "ui/index.js", styles: null, tagName: null },
            uiSlots: [],
        },
        shellApi: /** @type {any} */ ({ getVaultEpoch: () => 3 }),
        surface: "window",
        transport: transportFallback,
        vaultEpoch: 9,
    });
    t.after(async () => {
        await fallbackHandle.disposeAsync({ immediate: true });
    });
    assert.equal(await fallbackHandle.ready, true);
    await settleSandboxMessages();
    assert.equal(
        transportFallback.calls[0].args[5],
        9,
        "mountSandboxedPluginIframe must fall back to options.vaultEpoch before shellApi.getVaultEpoch"
    );
});

test("plugin-bridge/1 iframe RPC cache.* methods bind immutably to host pluginId and ignore forged params.pluginId", async () => {
    const transport = createMockCacheTransport();
    const plugin = {
        active: true,
        enabled: true,
        id: "iframe-cache-plugin",
        origin: "external",
        permissions: ["cache:read", "cache:write"],
        status: "active",
    };
    const scopedCache = createScopedPluginCacheApi(transport, plugin, {
        getVaultEpoch: () => 4,
    });
    const table = buildRpcMethodTable(
        {
            plugin,
            scopedCache,
            scopedLog: { event: () => {}, warn: () => {} },
            scopedTransport: {},
            surface: "window",
        },
        new Set()
    );

    const putMeta = await table.get("cache.put")({
        contentType: "application/json",
        dataBase64: "eyJvayI6dHJ1ZX0=",
        key: "item:1",
        pluginId: "other-victim-plugin",
        scope: "persistent",
    });
    assert.equal(putMeta.key, "item:1");
    assert.equal(
        transport.calls[0].args[0],
        "iframe-cache-plugin",
        "iframe RPC must ignore forged params.pluginId and bind to host pluginId"
    );

    const fetched = await table.get("cache.get")({
        key: "item:1",
        pluginId: "other-victim-plugin",
        scope: "persistent",
    });
    assert.equal(fetched !== null, true);
    assert.equal(fetched.dataBase64, "eyJvayI6dHJ1ZX0=");

    const deleted = await table.get("cache.delete")({
        key: "item:1",
        scope: "persistent",
    });
    assert.equal(deleted.deleted, true);

    const cleared = await table.get("cache.clear")({ scope: "all" });
    assert.equal(cleared.scope, "all");
});
