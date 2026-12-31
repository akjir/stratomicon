// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import { createScopedPluginCacheApi } from "../../frontend/plugin-host/sandbox_cache.js";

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
        () => alphaCache.put("oversized-bytes", new Uint8Array(16 * 1024 * 1024 + 1)),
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
