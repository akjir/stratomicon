// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for Stratomicon's central thumbnail and Tier B file preview APIs:
 * - Transport normalizers and URL builders (`resolveVaultThumbnailUrl`, `resolveSystemThumbnailUrl`)
 * - Core/Host `context.thumbnails` (`request`, `bindImage`, `preserveAnimation`, strict errors,
 *   desktop `system` tokens + `vault_file` delegation, `IntersectionObserver`, `trimAllThumbnailBindings`)
 * - Core/Host `context.previews.inspect` with `file:read` / approved `system_fs:read` guards
 * - Sandboxed external iframe `plugin-bridge/1` RPC parity (`thumbnails.request`, `previews.inspect`,
 *   auto-revoked `blob:` URLs, bounded animated passthrough, strict errors)
 * - `Settings -> File handling` `Thumbnails` cache stats, limits, and clear controls
 */

import assert from "node:assert/strict";
import test from "node:test";

import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import { createSandboxPluginContext } from "../../frontend/plugin-host/sandbox_context.js";
import {
    createSandboxThumbnailRpcHandler,
    createScopedPluginPreviewsApi,
    createScopedPluginThumbnailsApi,
    trimAllThumbnailBindings,
} from "../../frontend/plugin-host/thumbnails.js";
import { TransportError } from "../../frontend/transport/errors.js";
import {
    normalizeFilePreview,
    normalizeResolvedSystemThumbnailToken,
    normalizeThumbnailCacheStats,
    normalizeThumbnailClearReport,
    normalizeThumbnailResolution,
} from "../../frontend/transport/norm_thumbnails.js";
import {
    resolveSystemThumbnailUrl,
    resolveVaultThumbnailUrl,
} from "../../frontend/transport/shared.js";
import { renderFileHandlingOverview } from "../../frontend/views/file_handling.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

const PNG_1X1_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8l8AAAAASUVORK5CYII=";
const VALID_TOKEN = "A".repeat(44);

async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 15));
}

test("transport thumbnail normalizers and URL helpers validate contracts strictly", () => {
    assert.equal(
        resolveVaultThumbnailUrl("http://127.0.0.1:3847/api/thumbnails/vault", "md", "a/my photo.png"),
        "http://127.0.0.1:3847/api/thumbnails/vault/md/a/my%20photo.png"
    );
    assert.equal(
        resolveVaultThumbnailUrl("http://127.0.0.1:3847/api/thumbnails/vault", "xxl", "a.png"),
        null
    );
    assert.equal(
        resolveVaultThumbnailUrl("http://127.0.0.1:3847/api/thumbnails/vault", "sm", "../escape.png"),
        null
    );
    assert.equal(
        resolveSystemThumbnailUrl("stratomicon-plugin://localhost/thumb/system", VALID_TOKEN),
        `stratomicon-plugin://localhost/thumb/system/${VALID_TOKEN}`
    );
    assert.equal(
        resolveSystemThumbnailUrl("stratomicon-plugin://localhost/thumb/system", "short"),
        null
    );

    const ready = normalizeThumbnailResolution(
        {
            animated: true,
            bytesBase64: PNG_1X1_BASE64,
            cacheHit: false,
            contentType: "image/png",
            etag: '"abc"',
            height: 64,
            providerId: "os:linux:glycin",
            sourceHeight: 400,
            sourceWidth: 600,
            status: "ready",
            width: 96,
        },
        "tauri"
    );
    assert.equal(ready.status, "ready");
    assert.equal(ready.animated, true);
    assert.equal(ready.sourceWidth, 600);

    const unsupported = normalizeThumbnailResolution(
        { animated: false, mimeType: "text/plain", status: "unsupported" },
        "http"
    );
    assert.deepEqual(unsupported, {
        animated: false,
        mimeType: "text/plain",
        status: "unsupported",
    });

    const tokenDto = normalizeResolvedSystemThumbnailToken(
        {
            animated: false,
            cacheHit: true,
            contentType: "image/png",
            etag: '"def"',
            height: 256,
            providerId: "os:windows:shell",
            sourceHeight: 1024,
            sourceWidth: 1024,
            status: "ready",
            token: VALID_TOKEN,
            width: 256,
        },
        "tauri"
    );
    assert.equal(tokenDto.status, "ready");

    const stats = normalizeThumbnailCacheStats(
        {
            maxCacheBytes: 134_217_728,
            systemBytes: 1024,
            systemEntries: 1,
            totalBytes: 3072,
            totalEntries: 3,
            vaultBytes: 2048,
            vaultEntries: 2,
        },
        "tauri"
    );
    assert.equal(stats.totalEntries, 3);

    const report = normalizeThumbnailClearReport({ removedBytes: 3072, removedEntries: 3 }, "tauri");
    assert.equal(report.removedEntries, 3);

    const preview = normalizeFilePreview(
        {
            animated: true,
            coverRelativePath: null,
            excerptLines: ["First line"],
            fileName: "anim.gif",
            height: 240,
            kind: "image",
            metadata: [{ key: "dimensions", label: "Dimensions", value: "320 x 240" }],
            mimeType: "image/gif",
            sizeBytes: 2048,
            thumbnailSupported: true,
            title: "anim",
            width: 320,
        },
        "tauri"
    );
    assert.equal(preview.kind, "image");
    assert.equal(preview.animated, true);
    assert.equal(preview.metadata.length, 1);
});

test("context.thumbnails resolves vault HEAD probes, preserves animation, delegates system tokens, and surfaces strict errors", async (t) => {
    const doc = createMockDocument();
    const headCalls = [];
    const globalObject = {
        Blob,
        URL,
        atob: globalThis.atob,
        document: doc,
        async fetch(url, init) {
            headCalls.push({ method: init?.method, url });
            if (String(url).includes("fail.png")) {
                return {
                    headers: new Headers({
                        "x-stratomicon-error-code": "thumbnail_os_backend_failed",
                    }),
                    ok: false,
                    status: 502,
                };
            }
            if (String(url).includes("notes.txt")) {
                return {
                    headers: new Headers(),
                    ok: false,
                    status: 422,
                };
            }
            const isGif = String(url).includes("anim.gif");
            return {
                headers: new Headers({
                    "content-type": isGif ? "image/gif" : "image/png",
                    etag: '"thumb-etag"',
                    "x-stratomicon-thumbnail-animated": isGif ? "true" : "false",
                    "x-stratomicon-thumbnail-cache-hit": "true",
                    "x-stratomicon-thumbnail-height": "256",
                    "x-stratomicon-thumbnail-provider": "os:linux:glycin",
                    "x-stratomicon-thumbnail-source-height": "480",
                    "x-stratomicon-thumbnail-source-width": "640",
                    "x-stratomicon-thumbnail-width": "256",
                }),
                ok: true,
                status: 200,
            };
        },
    };

    const rawTransport = {
        kind: "http",
        async pluginResolveSystemThumbnailToken(_pluginId, path, _size, preserveAnimation) {
            if (path === "/vault/assets/anim.gif") {
                return { relativePath: "assets/anim.gif", status: "vault_file" };
            }
            return {
                animated: Boolean(preserveAnimation),
                cacheHit: false,
                contentType: preserveAnimation ? "image/gif" : "image/png",
                etag: '"sys-etag"',
                height: 256,
                providerId: "os:linux:glycin",
                sourceHeight: 400,
                sourceWidth: 600,
                status: "ready",
                token: VALID_TOKEN,
                width: 256,
            };
        },
        resolveSystemThumbnailUrl(token) {
            return `stratomicon-plugin://localhost/thumb/system/${token}`;
        },
        resolveVaultFileUrl(relativePath) {
            return `http://127.0.0.1:3847/api/files/raw/${relativePath}`;
        },
        resolveVaultThumbnailUrl(bucket, relativePath) {
            return `http://127.0.0.1:3847/api/thumbnails/vault/${bucket}/${relativePath}`;
        },
    };

    const plugin = {
        approvedHostPermissions: ["system_fs:read"],
        id: "ext-files",
        origin: "external",
        permissions: ["file:read", "system_fs:read"],
    };

    const thumbnails = createScopedPluginThumbnailsApi(rawTransport, plugin, { globalObject });

    // 1. Animated GIF with preserveAnimation: true returns direct animated vault URL.
    const animated = await thumbnails.request({
        preserveAnimation: true,
        size: "xl",
        target: { kind: "vault", relativePath: "assets/anim.gif" },
    });
    assert.equal(animated.status, "ready");
    assert.equal(animated.animated, true);
    assert.equal(animated.url, "http://127.0.0.1:3847/api/files/raw/assets/anim.gif");
    assert.equal(animated.sourceWidth, 640);

    // 2. Animated GIF with preserveAnimation: false returns static cached PNG thumbnail URL.
    const staticThumb = await thumbnails.request({
        preserveAnimation: false,
        size: "md",
        target: { kind: "vault", relativePath: "assets/anim.gif" },
    });
    assert.equal(staticThumb.status, "ready");
    assert.equal(staticThumb.url, "http://127.0.0.1:3847/api/thumbnails/vault/md/assets/anim.gif");

    // 3. Unsupported type resolves cleanly without throwing.
    const unsupported = await thumbnails.request({
        size: "sm",
        target: { kind: "vault", relativePath: "notes.txt" },
    });
    assert.equal(unsupported.status, "unsupported");

    // 4. Operational OS failure throws strict TransportError with backend code (no fallback).
    await assert.rejects(
        () =>
            thumbnails.request({
                size: "md",
                target: { kind: "vault", relativePath: "fail.png" },
            }),
        (error) => error instanceof TransportError && error.code === "thumbnail_os_backend_failed"
    );

    // 5. System target mints capability token URL; in-vault system path delegates to vault route.
    const sysThumb = await thumbnails.request({
        preserveAnimation: true,
        size: "md",
        target: { kind: "system", path: "/home/alice/clip.gif" },
    });
    assert.equal(sysThumb.status, "ready");
    assert.equal(sysThumb.url, `stratomicon-plugin://localhost/thumb/system/${VALID_TOKEN}`);

    const delegated = await thumbnails.request({
        preserveAnimation: true,
        size: "md",
        target: { kind: "system", path: "/vault/assets/anim.gif" },
    });
    assert.equal(delegated.status, "ready");
    assert.equal(delegated.url, "http://127.0.0.1:3847/api/files/raw/assets/anim.gif");

    // 6. Unapproved external plugin cannot request desktop system thumbnails.
    const unapprovedThumbnails = createScopedPluginThumbnailsApi(
        rawTransport,
        {
            approvedHostPermissions: [],
            id: "ext-unapproved",
            origin: "external",
            permissions: ["file:read", "system_fs:read"],
        },
        { globalObject }
    );
    await assert.rejects(
        () =>
            unapprovedThumbnails.request({
                size: "md",
                target: { kind: "system", path: "/home/alice/clip.gif" },
            }),
        (error) =>
            error instanceof TransportError &&
            error.code === "host_permission_approval_required"
    );

    // 7. bindImage supports trimAllThumbnailBindings() and visibility restoration.
    const image = doc.createElement("img");
    let loadedCount = 0;
    const binding = thumbnails.bindImage(image, {
        lazy: false,
        onLoaded: () => {
            loadedCount += 1;
        },
        size: "md",
        target: { kind: "vault", relativePath: "assets/photo.png" },
    });
    t.after(() => binding.dispose());
    await flushMicrotasks();
    assert.equal(loadedCount, 1);
    assert.equal(image.src, "http://127.0.0.1:3847/api/thumbnails/vault/md/assets/photo.png");

    trimAllThumbnailBindings();
    assert.equal(image.getAttribute("src"), null);
    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(loadedCount, 2);
});

test("sandboxed external iframe plugin-bridge/1 exposes identical context.thumbnails and context.previews with blob revocation", async () => {
    const doc = createMockDocument();
    const revokedBlobs = [];
    let blobSeq = 0;
    const sandboxWindow = {
        Blob,
        URL: {
            createObjectURL() {
                blobSeq += 1;
                return `blob:sandbox-thumb-${blobSeq}`;
            },
            revokeObjectURL(url) {
                revokedBlobs.push(url);
            },
        },
        atob: globalThis.atob,
        document: doc,
    };

    const plugin = {
        approvedHostPermissions: ["system_fs:read"],
        id: "ext-files",
        origin: "external",
        permissions: ["file:read", "system_fs:read"],
    };
    const rawTransport = {
        kind: "tauri",
        async pluginGetSystemThumbnail(_pluginId, _path, _size, preserveAnimation) {
            return {
                animated: Boolean(preserveAnimation),
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: false,
                contentType: preserveAnimation ? "image/gif" : "image/png",
                etag: '"sys-rpc"',
                height: 64,
                providerId: "os:linux:glycin",
                sourceHeight: 120,
                sourceWidth: 160,
                status: "ready",
                width: 64,
            };
        },
        async pluginGetVaultThumbnail() {
            return {
                animated: false,
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: true,
                contentType: "image/png",
                etag: '"vault-rpc"',
                height: 128,
                providerId: "os:linux:glycin",
                sourceHeight: 256,
                sourceWidth: 256,
                status: "ready",
                width: 128,
            };
        },
        async pluginInspectSystemFilePreview(_pluginId, path) {
            return {
                animated: false,
                coverRelativePath: null,
                excerptLines: ["Sample text"],
                fileName: "notes.md",
                height: null,
                kind: "text",
                metadata: [{ key: "format", label: "Format", value: "MD" }],
                mimeType: "text/markdown",
                sizeBytes: 42,
                thumbnailSupported: false,
                title: path,
                width: null,
            };
        },
    };

    const scopedPreviews = createScopedPluginPreviewsApi(rawTransport, plugin);
    const scopedThumbnailRpc = createSandboxThumbnailRpcHandler(rawTransport, plugin);
    const rpcTable = buildRpcMethodTable(
        {
            plugin,
            scopedConfig: { get: async () => ({}), removeOption: async () => ({}), setOption: async () => ({}) },
            scopedLog: { batch: async () => ({ droppedCount: 0, recordedCount: 0 }), event: async () => ({}) },
            scopedPreviews,
            scopedThumbnailRpc,
            scopedTransport: { call: async () => null },
        },
        new Set()
    );

    const mountedCleanups = [];
    const { sandboxContext } = createSandboxPluginContext({
        activeLocalOverlayServices: new Set(),
        createWindowController: () => ({}),
        documentObject: doc,
        domAndTheme: { dom: {}, helpers: {}, theme: {} },
        eventListeners: new Map(),
        flushDirtyStateProviders: () => {},
        initPayload: { hasShellApi: false, plugin },
        lifecycleSignal: new AbortController().signal,
        mountedCleanups,
        protocol: "plugin-bridge/1",
        runtime: {
            activeRestoreWorkspaceState: false,
            activeSlotId: null,
            activeSurface: "window",
            activeTheme: "dark",
            activeVaultEpoch: 1,
            activeWindowController: null,
            activeWindowId: "win-1",
            activeWorkspaceId: 1,
            disposed: false,
            stateDirty: false,
            stateSaveTimerId: null,
        },
        runtimeModules: {
            createSandboxComponents: () => ({}),
            createSandboxInteractions: () => ({ pointerDrag: {}, selection: {}, shortcuts: {} }),
            createSandboxOverlayService: () => ({}),
        },
        async sendRpcRequest(method, params) {
            const handler = rpcTable.get(method);
            assert.ok(handler, `RPC method ${method} must be registered`);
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

    const thumb = await sandboxContext.thumbnails.request({
        preserveAnimation: true,
        size: "md",
        target: { kind: "system", path: "/home/alice/anim.gif" },
    });
    assert.equal(thumb.status, "ready");
    assert.equal(thumb.url, "blob:sandbox-thumb-1");
    assert.equal(thumb.animated, true);
    thumb.release();
    assert.deepEqual(revokedBlobs, ["blob:sandbox-thumb-1"]);

    const preview = await sandboxContext.previews.inspect({
        target: { kind: "system", path: "/home/alice/notes.md" },
    });
    assert.equal(preview.kind, "text");
    assert.deepEqual(preview.excerptLines, ["Sample text"]);

    // Unreleased blob URLs created inside sandbox are automatically revoked on unmount cleanup.
    const leakedThumb = await sandboxContext.thumbnails.request({
        size: "sm",
        target: { kind: "vault", relativePath: "img.png" },
    });
    assert.equal(leakedThumb.url, "blob:sandbox-thumb-2");
    for (const cleanup of mountedCleanups) {
        cleanup();
    }
    assert.deepEqual(revokedBlobs, ["blob:sandbox-thumb-1", "blob:sandbox-thumb-2"]);
});

test("Settings File handling renders Thumbnails cache stats, limits, and Clear cache control", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    let clearClicks = 0;
    let savedLimits = null;

    renderFileHandlingOverview(container, [], {
        onClearThumbnailCache: () => {
            clearClicks += 1;
        },
        onSaveThumbnailLimits: (limits) => {
            savedLimits = limits;
        },
        thumbnailMaxCacheMb: 256,
        thumbnailMaxSourceFileMb: 64,
        thumbnailStats: {
            maxCacheBytes: 256 * 1024 * 1024,
            systemBytes: 512 * 1024,
            systemEntries: 2,
            totalBytes: 2 * 1024 * 1024,
            totalEntries: 5,
            vaultBytes: 1536 * 1024,
            vaultEntries: 3,
        },
    });

    const statsNode = container.querySelector('[data-thumbnail-cache-stats="true"]');
    assert.ok(statsNode);
    assert.ok(statsNode.textContent.includes("5 cached thumbnails"));
    assert.ok(statsNode.textContent.includes("vault: 3, system: 2"));

    const clearButton = container.querySelector('[data-action="clear-thumbnail-cache"]');
    assert.ok(clearButton);
    clearButton.dispatchEvent({ type: "click" });
    assert.equal(clearClicks, 1);

    const cacheInput = container.querySelector('[data-field="thumbnails-max-cache-mb"]');
    const sourceInput = container.querySelector('[data-field="thumbnails-max-source-mb"]');
    const saveButton = container.querySelector('[data-action="save-thumbnail-limits"]');
    assert.ok(cacheInput && sourceInput && saveButton);
    cacheInput.value = "512";
    sourceInput.value = "100";
    saveButton.dispatchEvent({ type: "click" });
    assert.deepEqual(savedLimits, { maxCacheMb: 512, maxSourceFileMb: 100 });
});

test("preserveAnimation never passes through SVG as raw vault URL even if animated header is spoofed", async () => {
    const rawTransport = {
        kind: "http",
        resolveVaultFileUrl: (path) => `http://127.0.0.1:3847/api/files/raw/${path}`,
        resolveVaultThumbnailUrl: (size, path) =>
            `http://127.0.0.1:3847/api/thumbnails/vault/${size}/${path}`,
    };
    const fakeGlobal = {
        fetch: async () =>
            new Response(null, {
                headers: {
                    "content-type": "image/png",
                    etag: '"svg-thumb"',
                    "x-stratomicon-thumbnail-animated": "true",
                    "x-stratomicon-thumbnail-height": "256",
                    "x-stratomicon-thumbnail-provider": "os:test:mock",
                    "x-stratomicon-thumbnail-width": "256",
                },
                status: 200,
            }),
    };
    const api = createScopedPluginThumbnailsApi(
        rawTransport,
        { id: "app-gallery", origin: "core", permissions: ["file:read"] },
        { globalObject: /** @type {any} */ (fakeGlobal) }
    );
    const result = await api.request({
        preserveAnimation: true,
        size: "md",
        target: { kind: "vault", relativePath: "diagrams/vector.svg" },
    });
    assert.equal(result.status, "ready");
    assert.equal(
        result.url,
        "http://127.0.0.1:3847/api/thumbnails/vault/md/diagrams/vector.svg",
        "SVG must stay on the sanitized PNG thumbnail route and never pass through raw source URL"
    );
    assert.equal(result.contentType, "image/png");
});
