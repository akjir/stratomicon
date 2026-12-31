// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Security and performance regression tests for `frontend/shell/plugin_api.js` and
 * `frontend/shared/plugin_thumbnail_pool.js`:
 * - Non-Core `shell.clipboard.consumeCut` userActivation + `expectedItemId`/`clipboard:write` gate
 * - Non-Core `shell.watchVault` `file:read` gate and live revocation
 * - Non-Core `shell.on("core:event")` and specific `core:*` live `file:read`/`log:read`/`sync:manage`
 * - `WeakMap`-cached frozen `shell.getVaultSnapshot()`
 * - Direct `Map` iteration in `createManagedThumbnailPool` eviction/trim/dispose
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createManagedThumbnailPool } from "../../frontend/shared/plugin_thumbnail_pool.js";
import { createShellClipboardController } from "../../frontend/shell/clipboard.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { createMockDocument, createMockGlobalObject } from "./helpers/mock_dom.mjs";

function createTestPluginContext(options = {}) {
    const documentObject = createMockDocument();
    const userActivation = { isActive: options.userActive ?? true };
    const globalObject = createMockGlobalObject({
        navigator: { userActivation },
    });
    /** @type {Map<string, Set<(payload?: any) => void>>} */
    const listeners = new Map();
    const emit = (topic, payload) => {
        for (const fn of [...(listeners.get(topic) ?? [])]) {
            fn(payload);
        }
    };
    const on = (topic, fn) => {
        if (!listeners.has(topic)) {
            listeners.set(topic, new Set());
        }
        listeners.get(topic).add(fn);
        return () => listeners.get(topic)?.delete(fn);
    };
    const workspaceStore = createWorkspaceStore({
        windowTypes: [
            {
                default: true,
                icon: "file-text",
                id: "ext-demo:main",
                order: 10,
                pluginId: "ext-demo",
                title: "Ext Demo",
                windowMode: "multi",
            },
        ],
    });
    const win = workspaceStore.spawnWindow("ext-demo:main");
    const clipboardController = createShellClipboardController({
        documentObject,
        emit,
        getTransport: () => null,
        getVaultEpoch: () => 1,
        globalObject,
        workspaceStore,
    });
    /** @type {Array<{ method: string, pluginId: string, reason: string }>} */
    const denials = [];
    const pluginDescriptors = new Map();
    const state = {
        activeVaultEpoch: 1,
        pluginDescriptors,
        vaultSnapshot: options.vaultSnapshot ?? null,
    };
    const context = {
        bridgeDiagnostics: {
            recordDenial(entry) {
                denials.push(entry);
            },
        },
        clipboardController,
        contextMenu: { containsNode: () => false, isOpen: () => false, open() {} },
        documentObject,
        emit,
        getFocusedPluginId: () => options.focusedPluginId ?? "ext-demo",
        globalObject,
        isModalOpen: () => false,
        notify() {},
        on,
        state,
        workspaceStore,
    };
    return {
        clipboardController,
        context,
        denials,
        emit,
        pluginDescriptors,
        state,
        userActivation,
        windowRecord: win,
    };
}

test("non-Core shell.clipboard.consumeCut requires userActivation and matching expectedItemId or clipboard:write", async (t) => {
    const env = createTestPluginContext({ userActive: false });
    t.after(() => env.clipboardController.dispose());

    const readOnlyPlugin = {
        approvedHostPermissions: ["clipboard:read"],
        id: "ext-demo",
        origin: "external",
        permissions: ["clipboard:read"],
    };
    env.pluginDescriptors.set("ext-demo", readOnlyPlugin);

    const extApi = createShellApiForPlugin(
        /** @type {any} */ (env.context),
        /** @type {any} */ (readOnlyPlugin)
    );
    const corePlugin = {
        id: "app-docs",
        origin: "core",
        permissions: ["clipboard:read", "clipboard:write"],
    };
    env.pluginDescriptors.set("app-docs", corePlugin);
    const coreApi = createShellApiForPlugin(
        /** @type {any} */ (env.context),
        /** @type {any} */ (corePlugin)
    );

    const cutInfo = await env.clipboardController.write(
        { effect: "cut", payload: "cut-payload", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: env.windowRecord.windowId }
    );
    assert.ok(cutInfo && typeof cutInfo.id === "string");

    // 1. Missing userActivation -> denied even with matching expectedItemId.
    assert.equal(extApi.clipboard.consumeCut(cutInfo.id), false);
    assert.equal(
        env.denials.some(
            (entry) =>
                entry.method === "shell.clipboard.consumeCut" &&
                entry.reason === "missing_user_activation"
        ),
        true
    );
    assert.equal(env.clipboardController.getInfo().hasContent, true);

    // 2. With userActivation, read-only external caller MUST pass non-empty matching expectedItemId.
    env.userActivation.isActive = true;
    assert.equal(extApi.clipboard.consumeCut(), false);
    assert.equal(extApi.clipboard.consumeCut(""), false);
    assert.equal(extApi.clipboard.consumeCut("   "), false);
    assert.equal(extApi.clipboard.consumeCut("clip-wrong"), false);
    assert.equal(env.clipboardController.getInfo().hasContent, true);

    // 3. Matching expectedItemId with userActivation succeeds for read-only external caller.
    assert.equal(extApi.clipboard.consumeCut(cutInfo.id), true);
    assert.equal(env.clipboardController.getInfo().hasContent, false);

    // 4. External caller WITH clipboard:write + userActivation may consume without expectedItemId.
    const cutInfo2 = await env.clipboardController.write(
        { effect: "cut", payload: "cut-payload-2", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: env.windowRecord.windowId }
    );
    assert.ok(cutInfo2);
    env.pluginDescriptors.set("ext-demo", {
        ...readOnlyPlugin,
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        permissions: ["clipboard:read", "clipboard:write"],
    });
    assert.equal(extApi.clipboard.consumeCut(), true);
    assert.equal(env.clipboardController.getInfo().hasContent, false);

    // 5. Core caller still succeeds without userActivation or expectedItemId.
    env.userActivation.isActive = false;
    const cutInfo3 = await env.clipboardController.write(
        { effect: "cut", payload: "cut-payload-3", syncToOs: false, types: ["text/plain"] },
        { sourcePluginId: "app-docs", sourceWindowId: env.windowRecord.windowId }
    );
    assert.ok(cutInfo3);
    assert.equal(coreApi.clipboard.consumeCut(), true);
    assert.equal(env.clipboardController.getInfo().hasContent, false);
});

test("non-Core shell.watchVault and core:* / core:event enforce live file:read, log:read, and sync:manage checks", async (t) => {
    const env = createTestPluginContext();
    t.after(() => env.clipboardController.dispose());

    const noPermPlugin = {
        id: "ext-noperm",
        origin: "external",
        permissions: [],
    };
    env.pluginDescriptors.set("ext-noperm", noPermPlugin);
    const noPermApi = createShellApiForPlugin(
        /** @type {any} */ (env.context),
        /** @type {any} */ (noPermPlugin)
    );

    const noPermBatches = [];
    const noPermEvents = [];
    noPermApi.watchVault({ debounceMs: 5 }, (batch) => noPermBatches.push(batch));
    noPermApi.on("core:entity:updated", (ev) => noPermEvents.push(["entity", ev]));
    noPermApi.on("core:logs:updated", (ev) => noPermEvents.push(["logs", ev]));
    noPermApi.on("core:sync:completed", (ev) => noPermEvents.push(["sync", ev]));
    noPermApi.on("core:event", (ev) => noPermEvents.push(["core:event", ev.event.type]));

    env.emit("core:file:changed", { event: { relativePath: "a.nom", type: "vault_file_changed" }, vaultEpoch: 1 });
    env.emit("core:entity:updated", { event: { id: "e1", type: "entity_updated" }, vaultEpoch: 1 });
    env.emit("core:logs:updated", { event: { type: "logs_updated" }, vaultEpoch: 1 });
    env.emit("core:sync:completed", { event: { type: "sync_completed" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { id: "e1", type: "entity_updated" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "logs_updated" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "sync_completed" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "index_rebuilt" }, vaultEpoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(noPermBatches.length, 0, "watchVault must reject non-Core plugins lacking file:read");
    assert.deepEqual(
        noPermEvents,
        [["core:event", "index_rebuilt"]],
        "non-Core plugin lacking file:read/log:read/sync:manage must only receive lifecycle events"
    );

    // Live revocation stops already-subscribed listeners and watchVault immediately.
    const livePlugin = {
        id: "ext-live",
        origin: "external",
        permissions: ["file:read", "log:read", "sync:manage"],
    };
    env.pluginDescriptors.set("ext-live", livePlugin);
    const liveApi = createShellApiForPlugin(
        /** @type {any} */ (env.context),
        /** @type {any} */ (livePlugin)
    );
    const received = [];
    const watchBatches = [];
    const stopWatch = liveApi.watchVault({ debounceMs: 5 }, (batch) => watchBatches.push(batch));
    t.after(() => stopWatch());
    liveApi.on("core:entity:updated", () => received.push("topic:entity"));
    liveApi.on("core:logs:updated", () => received.push("topic:logs"));
    liveApi.on("core:sync:completed", () => received.push("topic:sync"));
    liveApi.on("core:event", (ev) => received.push(`all:${ev.event.type}`));

    env.emit("core:entity:updated", { event: { type: "entity_updated" }, vaultEpoch: 1 });
    env.emit("core:logs:updated", { event: { type: "logs_updated" }, vaultEpoch: 1 });
    env.emit("core:sync:completed", { event: { type: "sync_completed" }, vaultEpoch: 1 });
    env.emit("core:file:changed", { event: { relativePath: "x.nom", type: "vault_file_changed" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "entity_updated" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "logs_updated" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "sync_completed" }, vaultEpoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.deepEqual(received, [
        "topic:entity",
        "topic:logs",
        "topic:sync",
        "all:entity_updated",
        "all:logs_updated",
        "all:sync_completed",
    ]);
    assert.equal(watchBatches.length, 1);

    // Revoke all three permissions live on state.pluginDescriptors.
    received.length = 0;
    watchBatches.length = 0;
    env.pluginDescriptors.set("ext-live", { ...livePlugin, permissions: [] });

    env.emit("core:entity:updated", { event: { type: "entity_updated" }, vaultEpoch: 1 });
    env.emit("core:logs:updated", { event: { type: "logs_updated" }, vaultEpoch: 1 });
    env.emit("core:sync:completed", { event: { type: "sync_completed" }, vaultEpoch: 1 });
    env.emit("core:file:changed", { event: { relativePath: "y.nom", type: "vault_file_changed" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "entity_updated" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "logs_updated" }, vaultEpoch: 1 });
    env.emit("core:event", { event: { type: "sync_completed" }, vaultEpoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.deepEqual(received, [], "live permission revocation must block subsequent core events");
    assert.equal(watchBatches.length, 0, "live file:read revocation must block subsequent watchVault batches");
});

test("shell.getVaultSnapshot caches deeply frozen projection in a WeakMap keyed by state.vaultSnapshot", (t) => {
    const initialSnapshot = {
        entities: [{ id: "e1", title: "Note" }],
        files: [{ relativePath: "note.nom" }],
        folders: ["notes"],
        stats: { entities: 1 },
        vaultPath: "/tmp/vault",
    };
    const env = createTestPluginContext({ vaultSnapshot: initialSnapshot });
    t.after(() => env.clipboardController.dispose());

    const corePlugin = { id: "app-docs", origin: "core", permissions: ["file:read"] };
    const api = createShellApiForPlugin(
        /** @type {any} */ (env.context),
        /** @type {any} */ (corePlugin)
    );

    const first = api.getVaultSnapshot();
    const second = api.getVaultSnapshot();
    assert.ok(first !== null);
    assert.equal(first === second, true, "repeated getVaultSnapshot calls must reuse cached WeakMap projection");
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(first.entities), true);
    assert.equal(Object.isFrozen(first.entities[0]), true);

    env.state.vaultSnapshot = {
        ...initialSnapshot,
        entities: [{ id: "e2", title: "Updated" }],
    };
    const third = api.getVaultSnapshot();
    assert.equal(third === first, false, "new state.vaultSnapshot reference must produce a fresh frozen projection");
    assert.equal(third?.entities[0]?.id, "e2");
});

test("createManagedThumbnailPool evicts, trims, and disposes via direct Map iteration cleanly", async () => {
    const releasedUrls = [];
    let counter = 0;
    const pool = createManagedThumbnailPool({
        isContextDisposed: () => false,
        makeError: (code, msg) => Object.assign(new Error(msg), { code }),
        poolOptions: { maxConcurrent: 4, maxEntries: 16 },
        registerBinding() {},
        registerPool() {},
        async requestThumbnail(req) {
            counter += 1;
            const url = `blob:thumb-${counter}-${req.target.relativePath}`;
            return {
                animated: false,
                cacheHit: false,
                contentType: "image/webp",
                etag: String(counter),
                height: 64,
                providerId: "core",
                release() {
                    releasedUrls.push(url);
                },
                sourceHeight: 64,
                sourceWidth: 64,
                status: "ready",
                url,
                width: 64,
            };
        },
        unregisterBinding() {},
        unregisterPool() {},
    });

    // Fill 18 entries (> maxEntries 16) and unpin them so overflow eviction releases oldest 2.
    for (let index = 0; index < 18; index += 1) {
        const handle = await pool.acquire({ target: { kind: "vault", relativePath: `img-${index}.png` } });
        assert.ok(handle);
        handle.release();
    }
    assert.equal(pool.getStats().cacheSize, 16);
    assert.equal(releasedUrls.length, 2);

    // trimMemory clears all unpinned entries.
    pool.trimMemory();
    assert.equal(pool.getStats().cacheSize, 0);
    assert.equal(releasedUrls.length, 18);

    // dispose releases even newly cached entries cleanly.
    const pinned = await pool.acquire({ target: { kind: "vault", relativePath: "pinned.png" } });
    assert.ok(pinned);
    pool.dispose();
    assert.equal(pool.getStats().cacheSize, 0);
    assert.equal(releasedUrls.length, 19);
});
