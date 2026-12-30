// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { filterCoreEventForPlugin } from "../../frontend/plugin-host/iframe_rpc.js";
import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import {
    createScopedPluginFilesApi,
    createScopedPluginTransport,
} from "../../frontend/plugin-host/sandbox.js";
import { createHttpTransport, createTauriTransport } from "../../frontend/transport/index.js";
import {
    normalizeBatchUpdateVaultFileTagsResult,
    normalizeVaultFileEntry,
    normalizeVaultFileTagDetail,
    normalizeVaultFileTagsListing,
} from "../../frontend/transport/normalizers.js";

test("vault file tag normalizers validate payloads and coerce isSidecar", () => {
    const entry = normalizeVaultFileEntry(
        {
            fileName: "sunset.png.xmp",
            isNom: false,
            isSidecar: true,
            relativePath: "Photos/sunset.png.xmp",
            sizeBytes: 320,
        },
        "http"
    );
    assert.equal(entry.isSidecar, true);

    const detail = normalizeVaultFileTagDetail(
        {
            relativePath: "Photos/sunset.png",
            sidecarPath: "Photos/sunset.png.xmp",
            source: "sidecar",
            tags: ["Travel/Italy"],
        },
        "http"
    );
    assert.equal(detail.relativePath, "Photos/sunset.png");
    assert.equal(detail.source, "sidecar");
    assert.deepEqual(detail.tags, ["Travel/Italy"]);

    const listing = normalizeVaultFileTagsListing(
        {
            files: [detail],
            indexStatus: "current",
            tagCounts: [{ count: 1, key: "travel", tag: "Travel" }],
        },
        "tauri"
    );
    assert.equal(listing.files.length, 1);
    assert.equal(listing.indexStatus, "current");
    assert.equal(listing.tagCounts[0].count, 1);

    const batch = normalizeBatchUpdateVaultFileTagsResult(
        {
            failed: [{ code: "file_not_found", message: "Missing.", relativePath: "x.png" }],
            updated: [detail],
        },
        "http"
    );
    assert.equal(batch.updated.length, 1);
    assert.equal(batch.failed.length, 1);
    assert.equal(batch.failed[0].code, "file_not_found");

    assert.throws(
        () =>
            normalizeVaultFileTagDetail(
                { relativePath: "a.png", source: "unknown_source", tags: [] },
                "http"
            ),
        (error) => error?.code === "invalid_response"
    );
});

test("HTTP and Tauri transports wire all image file tag methods with matching payloads", async () => {
    const httpCalls = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init) {
            const body = init?.body ? JSON.parse(String(init.body)) : null;
            httpCalls.push({ body, method: init?.method, url: String(url) });
            const pathname = new URL(String(url)).pathname;
            if (pathname.endsWith("/list")) {
                return new Response(
                    JSON.stringify({ files: [], indexStatus: "current", tagCounts: [] }),
                    { headers: { "content-type": "application/json" }, status: 200 }
                );
            }
            if (pathname.endsWith("/batch-update")) {
                return new Response(JSON.stringify({ failed: [], updated: [] }), {
                    headers: { "content-type": "application/json" },
                    status: 200,
                });
            }
            return new Response(
                JSON.stringify({
                    relativePath: "Photos/a.png",
                    sidecarPath: "Photos/a.png.xmp",
                    source: "sidecar",
                    tags: ["Nature"],
                }),
                { headers: { "content-type": "application/json" }, status: 200 }
            );
        },
    });

    const tauriCalls = [];
    const tauriTransport = createTauriTransport({
        core: {
            async invoke(command, payload) {
                tauriCalls.push({ command, payload });
                if (command.includes("list_vault_file_tags")) {
                    return { files: [], indexStatus: "current", tagCounts: [] };
                }
                if (command.includes("batch_update_vault_file_tags")) {
                    return { failed: [], updated: [] };
                }
                return {
                    relativePath: "Photos/a.png",
                    sidecarPath: "Photos/a.png.xmp",
                    source: "sidecar",
                    tags: ["Nature"],
                };
            },
        },
        event: { async listen() { return () => {}; } },
    });

    await httpTransport.getVaultFileTags("Photos/a.png");
    await httpTransport.listVaultFileTags({ folderPrefix: "Photos", includeUntagged: true });
    await httpTransport.setVaultFileTags("Photos/a.png", ["Nature"]);
    await httpTransport.batchUpdateVaultFileTags(["Photos/a.png"], ["Nature"], ["Old"]);
    await httpTransport.pluginGetVaultFileTags("app-gallery", "Photos/a.png");
    await httpTransport.pluginListVaultFileTags("app-gallery", { tagPrefix: "Nature" });
    await httpTransport.pluginSetVaultFileTags("app-gallery", "Photos/a.png", ["Nature"]);
    await httpTransport.pluginBatchUpdateVaultFileTags("app-gallery", ["Photos/a.png"], ["A"], []);

    assert.deepEqual(
        httpCalls.map((call) => new URL(call.url).pathname),
        [
            "/api/files/tags/get",
            "/api/files/tags/list",
            "/api/files/tags/set",
            "/api/files/tags/batch-update",
            "/api/plugins/files/tags/get",
            "/api/plugins/files/tags/list",
            "/api/plugins/files/tags/set",
            "/api/plugins/files/tags/batch-update",
        ]
    );

    await tauriTransport.getVaultFileTags("Photos/a.png");
    await tauriTransport.listVaultFileTags({ includeUntagged: false });
    await tauriTransport.setVaultFileTags("Photos/a.png", ["Nature"]);
    await tauriTransport.batchUpdateVaultFileTags(["Photos/a.png"], ["Nature"], []);
    await tauriTransport.pluginGetVaultFileTags("app-gallery", "Photos/a.png");
    await tauriTransport.pluginListVaultFileTags("app-gallery", {});
    await tauriTransport.pluginSetVaultFileTags("app-gallery", "Photos/a.png", ["Nature"]);
    await tauriTransport.pluginBatchUpdateVaultFileTags("app-gallery", ["Photos/a.png"], ["A"], []);

    assert.deepEqual(
        tauriCalls.map((call) => call.command),
        [
            "get_vault_file_tags",
            "list_vault_file_tags",
            "set_vault_file_tags",
            "batch_update_vault_file_tags",
            "plugin_get_vault_file_tags",
            "plugin_list_vault_file_tags",
            "plugin_set_vault_file_tags",
            "plugin_batch_update_vault_file_tags",
        ]
    );
});

test("scoped plugin files API and iframe RPC enforce file:read, file:write, and pluginId pinning", async () => {
    const calls = [];
    const mockRawTransport = {
        kind: "tauri",
        async pluginBatchUpdateVaultFileTags(pluginId, relativePaths, addTags, removeTags) {
            calls.push({ addTags, op: "batch", pluginId, relativePaths, removeTags });
            return { failed: [], updated: [] };
        },
        async pluginGetVaultFileTags(pluginId, relativePath) {
            calls.push({ op: "get", pluginId, relativePath });
            return { relativePath, sidecarPath: null, source: "none", tags: [] };
        },
        async pluginListVaultFileTags(pluginId, filter) {
            calls.push({ filter, op: "list", pluginId });
            return { files: [], indexStatus: "current", tagCounts: [] };
        },
        async pluginSetVaultFileTags(pluginId, relativePath, tags) {
            calls.push({ op: "set", pluginId, relativePath, tags });
            return { relativePath, sidecarPath: `${relativePath}.xmp`, source: "sidecar", tags };
        },
    };

    const readOnlyPlugin = { id: "reader-ext", origin: "external", permissions: ["file:read"] };
    const readOnlyTransport = createScopedPluginTransport(mockRawTransport, readOnlyPlugin);
    const readOnlyFiles = createScopedPluginFilesApi(readOnlyTransport, readOnlyPlugin);

    await readOnlyFiles.getVaultFileTags("a.png");
    await readOnlyFiles.listVaultFileTags({ tagPrefix: "Trips" });
    await assert.rejects(
        () => readOnlyFiles.setVaultFileTags("a.png", ["Trips"]),
        (error) => error?.code === "permission_denied"
    );
    await assert.rejects(
        () => readOnlyFiles.batchUpdateVaultFileTags(["a.png"], ["Trips"], []),
        (error) => error?.code === "permission_denied"
    );

    const readWritePlugin = {
        id: "writer-ext",
        origin: "external",
        permissions: ["file:read", "file:write"],
    };
    const rwTransport = createScopedPluginTransport(mockRawTransport, readWritePlugin);
    const rwFiles = createScopedPluginFilesApi(rwTransport, readWritePlugin);
    const rpcTable = buildRpcMethodTable(
        {
            plugin: readWritePlugin,
            scopedFiles: rwFiles,
            scopedLog: { event: async () => ({ recorded: true }) },
            scopedTransport: rwTransport,
        },
        new Set()
    );

    await rpcTable.get("files.setVaultFileTags")({ relativePath: "b.png", tags: ["Trips/2026"] });
    await rpcTable.get("files.batchUpdateVaultFileTags")({
        addTags: ["Pinned"],
        relativePaths: ["b.png"],
        removeTags: [],
    });
    // Spoofed pluginId through transport.call must be ignored and replaced with writer-ext.
    await rwTransport.call("plugin_get_vault_file_tags", {
        pluginId: "app-docs",
        relativePath: "b.png",
    });

    assert.equal(calls.length, 5);
    assert.equal(calls[0].pluginId, "reader-ext");
    assert.equal(calls[2].pluginId, "writer-ext");
    assert.equal(calls[3].pluginId, "writer-ext");
    assert.equal(calls[4].pluginId, "writer-ext");
});

test("filterCoreEventForPlugin forwards vault_file_tags_updated only to plugins with file:read", () => {
    const envelope = {
        event: {
            relativePath: "Photos/sunset.png",
            sidecarPath: "Photos/sunset.png.xmp",
            source: "sidecar",
            tags: ["Travel/Italy"],
            type: "vault_file_tags_updated",
        },
        seq: 42,
        source: "core",
        vaultEpoch: 2,
    };

    const allowed = filterCoreEventForPlugin(envelope, {
        id: "reader",
        origin: "external",
        permissions: ["file:read"],
    });
    assert.equal(allowed !== null, true);
    assert.equal(allowed.topic, "core:file-tags:updated");
    assert.equal(allowed.vaultEpoch, 2);

    const blocked = filterCoreEventForPlugin(envelope, {
        id: "no-read",
        origin: "external",
        permissions: ["settings:read"],
    });
    assert.equal(blocked, null);
});
