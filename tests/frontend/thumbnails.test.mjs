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

import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import { mountNomPluginElement } from "../../frontend/plugin-host/nom_views.js";
import { createSandboxPluginContext } from "../../frontend/plugin-host/sandbox_context.js";
import { SANDBOX_KIT } from "../../frontend/plugin-host/sandbox_kit_entry.js";
import { createSandboxUiAdapter } from "../../frontend/plugin-host/sandbox_ui_adapter.js";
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
import { renderVaultStorageSettings } from "../../frontend/views/vault_storage_settings.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";

const PNG_1X1_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8l8AAAAASUVORK5CYII=";
const VALID_TOKEN = "A".repeat(44);

async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 0));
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
    doc.body.appendChild(image);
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
            scopedLog: { batch: async () => ({ droppedCount: 0, recordedCount: 0 }), event: async () => ({}) },
            scopedPreviews,
            scopedSettings: { get: async () => ({}), remove: async () => ({}), set: async () => ({}), setBatch: async () => ({}) },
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
            createSandboxUiAdapter,
        },
        sandboxKit: SANDBOX_KIT,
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

test("Settings Vault & storage renders Thumbnails cache stats, limits, and Clear cache control", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    let clearClicks = 0;
    let savedLimits = null;

    renderVaultStorageSettings(container, {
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

test("context.thumbnails.trimMemory trims only the owning plugin context and restores on visibilitychange", async (t) => {
    const doc = createMockDocument();
    const globalObject = {
        Blob,
        URL,
        atob: globalThis.atob,
        document: doc,
        async fetch() {
            return {
                headers: new Headers({
                    "content-type": "image/png",
                    etag: '"thumb-etag"',
                    "x-stratomicon-thumbnail-animated": "false",
                    "x-stratomicon-thumbnail-cache-hit": "true",
                    "x-stratomicon-thumbnail-height": "64",
                    "x-stratomicon-thumbnail-provider": "os:linux:glycin",
                    "x-stratomicon-thumbnail-width": "64",
                }),
                ok: true,
                status: 200,
            };
        },
    };
    const rawTransport = {
        kind: "http",
        resolveVaultThumbnailUrl: (size, path) =>
            `http://127.0.0.1:3847/api/thumbnails/vault/${size}/${path}`,
    };

    const pluginAThumbnails = createScopedPluginThumbnailsApi(
        rawTransport,
        { id: "plugin-a", origin: "core", permissions: ["file:read"] },
        { globalObject }
    );
    const pluginBThumbnails = createScopedPluginThumbnailsApi(
        rawTransport,
        { id: "plugin-b", origin: "core", permissions: ["file:read"] },
        { globalObject }
    );
    assert.equal(typeof pluginAThumbnails.trimMemory, "function");

    const imageA = doc.createElement("img");
    const imageB = doc.createElement("img");
    doc.body.append(imageA, imageB);
    let loadedA = 0;
    let loadedB = 0;
    const bindingA = pluginAThumbnails.bindImage(imageA, {
        lazy: false,
        onLoaded: () => {
            loadedA += 1;
        },
        size: "sm",
        target: { kind: "vault", relativePath: "assets/a.png" },
    });
    const bindingB = pluginBThumbnails.bindImage(imageB, {
        lazy: false,
        onLoaded: () => {
            loadedB += 1;
        },
        size: "sm",
        target: { kind: "vault", relativePath: "assets/b.png" },
    });
    t.after(() => {
        bindingA.dispose();
        bindingB.dispose();
    });

    await flushMicrotasks();
    assert.equal(loadedA, 1);
    assert.equal(loadedB, 1);
    assert.equal(imageA.src, "http://127.0.0.1:3847/api/thumbnails/vault/sm/assets/a.png");
    assert.equal(imageB.src, "http://127.0.0.1:3847/api/thumbnails/vault/sm/assets/b.png");

    // Trimming Plugin A must detach only Plugin A's image while leaving Plugin B untouched.
    pluginAThumbnails.trimMemory();
    assert.equal(imageA.getAttribute("src"), null);
    assert.equal(imageB.src, "http://127.0.0.1:3847/api/thumbnails/vault/sm/assets/b.png");

    // Returning document visibility restores only the trimmed binding.
    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(loadedA, 2);
    assert.equal(loadedB, 1);
    assert.equal(imageA.src, "http://127.0.0.1:3847/api/thumbnails/vault/sm/assets/a.png");
});

test("sandboxed context.thumbnails forwards cacheBustToken, trims active bindings, and restores on visibilitychange", async (t) => {
    const doc = createMockDocument();
    const revokedBlobs = [];
    const observedRpcParams = [];
    let blobSeq = 0;
    const sandboxWindow = {
        Blob,
        URL: {
            createObjectURL() {
                blobSeq += 1;
                return `blob:sandbox-cache-${blobSeq}`;
            },
            revokeObjectURL(url) {
                revokedBlobs.push(url);
            },
        },
        atob: globalThis.atob,
        document: doc,
    };

    const plugin = {
        id: "ext-gallery",
        origin: "external",
        permissions: ["file:read"],
    };
    const rawTransport = {
        kind: "tauri",
        async pluginGetVaultThumbnail() {
            return {
                animated: false,
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: false,
                contentType: "image/png",
                etag: '"sandbox-etag"',
                height: 64,
                providerId: "os:linux:glycin",
                sourceHeight: 128,
                sourceWidth: 128,
                status: "ready",
                width: 64,
            };
        },
    };
    const scopedThumbnailRpc = createSandboxThumbnailRpcHandler(rawTransport, plugin);
    const rpcTable = buildRpcMethodTable(
        {
            plugin,
            scopedSettings: {
                get: async () => ({}),
                remove: async () => ({}),
                set: async () => ({}),
                setBatch: async () => ({}),
            },
            scopedLog: {
                batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
                event: async () => ({}),
            },
            scopedPreviews: createScopedPluginPreviewsApi(rawTransport, plugin),
            scopedThumbnailRpc: async (params) => {
                observedRpcParams.push(params);
                return scopedThumbnailRpc(params);
            },
            scopedTransport: { call: async () => null },
        },
        new Set()
    );

    const mountedCleanups = [];
    t.after(() => {
        for (const cleanup of [...mountedCleanups]) {
            cleanup();
        }
    });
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
            createSandboxUiAdapter,
        },
        sandboxKit: SANDBOX_KIT,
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

    assert.equal(typeof sandboxContext.thumbnails.trimMemory, "function");

    const directResult = await sandboxContext.thumbnails.request({
        cacheBustToken: 42,
        size: "sm",
        target: { kind: "vault", relativePath: "assets/cover.png" },
    });
    assert.equal(directResult.status, "ready");
    assert.equal(observedRpcParams[0]?.cacheBustToken, 42);
    directResult.release();

    const image = doc.createElement("img");
    doc.body.appendChild(image);
    let loadedCount = 0;
    const binding = sandboxContext.thumbnails.bindImage(image, {
        cacheBustToken: "rev-1",
        lazy: false,
        onLoaded: () => {
            loadedCount += 1;
        },
        size: "md",
        target: { kind: "vault", relativePath: "assets/cover.png" },
    });
    await flushMicrotasks();
    assert.equal(loadedCount, 1);
    assert.equal(observedRpcParams[1]?.cacheBustToken, "rev-1");
    assert.equal(image.src, "blob:sandbox-cache-2");

    binding.reload({ cacheBustToken: "rev-2" });
    await flushMicrotasks();
    assert.equal(loadedCount, 2);
    assert.equal(observedRpcParams[2]?.cacheBustToken, "rev-2");
    assert.equal(image.src, "blob:sandbox-cache-3");
    assert.ok(revokedBlobs.includes("blob:sandbox-cache-2"));

    // Context-level trimMemory detaches managed sandbox images and revokes their blob URLs.
    sandboxContext.thumbnails.trimMemory();
    assert.equal(image.getAttribute("src"), null);
    assert.ok(revokedBlobs.includes("blob:sandbox-cache-3"));

    // Visibility restore reloads trimmed sandbox bindings cleanly.
    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(loadedCount, 3);
    assert.equal(image.src, "blob:sandbox-cache-4");
});

test("createSandboxTestHarness exercises real blob URL creation and revocation for sandboxed thumbnails", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let capturedThumb = null;
    let capturedContext = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-blob-thumb": {
                async activate(context) {
                    capturedContext = context;
                    capturedThumb = await context.thumbnails.request({
                        cacheBustToken: "v-blob",
                        size: "sm",
                        target: { kind: "vault", relativePath: "assets/sample.png" },
                    });
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const rpcCalls = [];
    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export async function activate() {}",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            id: "ext-blob-thumb",
            name: "Blob Thumbnails",
            origin: "external",
            permissions: ["file:read"],
        },
        scopedThumbnailRpc: async (params) => {
            rpcCalls.push(params);
            return {
                animated: false,
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: false,
                contentType: "image/png",
                etag: '"blob-etag"',
                height: 64,
                providerId: "os:linux:glycin",
                sourceHeight: 64,
                sourceWidth: 64,
                status: "ready",
                width: 64,
            };
        },
        surface: "viewport",
    });
    t.after(() => handle.disposeAsync());

    await handle.ready;
    await waitForSandboxCondition(() => capturedThumb !== null);

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].cacheBustToken, "v-blob");
    assert.equal(capturedThumb.status, "ready");
    assert.ok(
        capturedThumb.url.startsWith("blob:"),
        `sandbox_bridge must materialize real blob: URLs by default, got ${capturedThumb.url}`
    );

    const frame = harness.frames[0];
    assert.ok(frame.createdBlobUrls.includes(capturedThumb.url));
    assert.equal(frame.revokedBlobUrls.includes(capturedThumb.url), false);

    // Explicitly releasing or unmounting revokes the tracked blob URL.
    const secondThumb = await capturedContext.thumbnails.request({
        size: "md",
        target: { kind: "vault", relativePath: "assets/second.png" },
    });
    assert.ok(secondThumb.url.startsWith("blob:"));
    capturedThumb.release();
    assert.ok(frame.revokedBlobUrls.includes(capturedThumb.url));

    await handle.disposeAsync();
    await settleSandboxMessages();
    assert.ok(
        frame.revokedBlobUrls.includes(secondThumb.url),
        "unreleased sandbox thumbnail blob URLs must be revoked on iframe unmount"
    );
});

test("sandbox thumbnail RPC validates cacheBustToken types and disposed contexts avoid listener or blob leaks", async () => {
    const plugin = {
        id: "ext-guards",
        origin: "external",
        permissions: ["file:read"],
    };
    const rawTransport = {
        kind: "tauri",
        async pluginGetVaultThumbnail() {
            return {
                animated: false,
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: true,
                contentType: "image/png",
                etag: '"guard-etag"',
                height: 64,
                providerId: "os:linux:glycin",
                sourceHeight: 64,
                sourceWidth: 64,
                status: "ready",
                width: 64,
            };
        },
    };
    const rpcHandler = createSandboxThumbnailRpcHandler(rawTransport, plugin);
    const validResponse = await rpcHandler({
        cacheBustToken: "rev-ok",
        size: "sm",
        target: { kind: "vault", relativePath: "assets/ok.png" },
    });
    assert.equal(validResponse.status, "ready");

    for (const invalidToken of [{ nested: 1 }, true, Number.NaN, Number.POSITIVE_INFINITY]) {
        await assert.rejects(
            () =>
                rpcHandler({
                    cacheBustToken: invalidToken,
                    size: "sm",
                    target: { kind: "vault", relativePath: "assets/ok.png" },
                }),
            (error) => error instanceof TransportError && error.code === "invalid_params"
        );
    }

    const doc = createMockDocument();
    let visibilityListenerCount = 0;
    const origAdd = doc.addEventListener.bind(doc);
    const origRemove = doc.removeEventListener.bind(doc);
    doc.addEventListener = (type, handler) => {
        if (type === "visibilitychange") {
            visibilityListenerCount += 1;
        }
        origAdd(type, handler);
    };
    doc.removeEventListener = (type, handler) => {
        if (type === "visibilitychange") {
            visibilityListenerCount -= 1;
        }
        origRemove(type, handler);
    };

    let createdBlobCount = 0;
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
        stateDirty: false,
        stateSaveTimerId: null,
    };
    let resolveInFlightRpc = null;
    const { sandboxContext } = createSandboxPluginContext({
        activeLocalOverlayServices: new Set(),
        createWindowController: () => ({}),
        documentObject: doc,
        domAndTheme: { dom: {}, helpers: {}, theme: {} },
        eventListeners: new Map(),
        flushDirtyStateProviders: () => {},
        initPayload: { hasShellApi: false, plugin },
        lifecycleSignal: new AbortController().signal,
        mountedCleanups: [],
        protocol: "plugin-bridge/1",
        runtime,
        runtimeModules: {
            createSandboxUiAdapter,
        },
        sandboxKit: SANDBOX_KIT,
        sendRpcRequest: () =>
            new Promise((resolve) => {
                resolveInFlightRpc = resolve;
            }),
        slotActionHandlers: [],
        slotActivateHandlers: [],
        stateProviders: [],
        stateSaveDebounceMs: 100,
        windowObject: {
            Blob,
            URL: {
                createObjectURL() {
                    createdBlobCount += 1;
                    return `blob:leaked-${createdBlobCount}`;
                },
                revokeObjectURL() {},
            },
            atob: globalThis.atob,
            document: doc,
        },
        windowOpenEntityHandlers: [],
        windowOpenVaultFileHandlers: [],
    });

    const pendingRequest = sandboxContext.thumbnails.request({
        size: "sm",
        target: { kind: "vault", relativePath: "assets/in-flight.png" },
    });
    runtime.disposed = true;
    resolveInFlightRpc?.({
        animated: false,
        bytesBase64: PNG_1X1_BASE64,
        cacheHit: false,
        contentType: "image/png",
        etag: '"late"',
        height: 64,
        providerId: "os:linux:glycin",
        sourceHeight: 64,
        sourceWidth: 64,
        status: "ready",
        width: 64,
    });
    await assert.rejects(
        () => pendingRequest,
        (error) => error?.code === "plugin_unloaded"
    );
    assert.equal(createdBlobCount, 0, "disposed sandbox must not allocate post-unmount blob URLs");

    const lateImage = doc.createElement("img");
    const lateBinding = sandboxContext.thumbnails.bindImage(lateImage, {
        lazy: false,
        size: "sm",
        target: { kind: "vault", relativePath: "assets/late.png" },
    });
    assert.equal(
        visibilityListenerCount,
        0,
        "bindImage after disposal must not attach visibilitychange listeners"
    );
    lateBinding.dispose();
});

test("bindImage with lazy:true defers detached images to IntersectionObserver in host and sandbox", async (t) => {
    const doc = createMockDocument();
    const observedHostEntries = [];
    class FakeHostIntersectionObserver {
        constructor(callback) {
            this.callback = callback;
            this.disconnected = false;
            this.targets = [];
            observedHostEntries.push(this);
        }
        observe(target) {
            this.targets.push(target);
        }
        disconnect() {
            this.disconnected = true;
        }
        trigger(isIntersecting) {
            this.callback([{ isIntersecting }]);
        }
    }

    let hostFetchCount = 0;
    const hostGlobal = {
        Blob,
        IntersectionObserver: FakeHostIntersectionObserver,
        URL,
        atob: globalThis.atob,
        document: doc,
        async fetch() {
            hostFetchCount += 1;
            return {
                headers: new Headers({
                    "content-type": "image/png",
                    etag: '"lazy-etag"',
                    "x-stratomicon-thumbnail-animated": "false",
                    "x-stratomicon-thumbnail-cache-hit": "true",
                    "x-stratomicon-thumbnail-height": "64",
                    "x-stratomicon-thumbnail-provider": "os:linux:glycin",
                    "x-stratomicon-thumbnail-width": "64",
                }),
                ok: true,
                status: 200,
            };
        },
    };
    const hostTransport = {
        kind: "http",
        resolveVaultThumbnailUrl: (size, path) =>
            `http://127.0.0.1:3847/api/thumbnails/vault/${size}/${path}`,
    };
    const hostApi = createScopedPluginThumbnailsApi(
        hostTransport,
        { id: "app-media", origin: "core", permissions: ["file:read"] },
        { globalObject: /** @type {any} */ (hostGlobal) }
    );

    const detachedImage = doc.createElement("img");
    assert.equal(detachedImage.isConnected, false);
    const hostBinding = hostApi.bindImage(detachedImage, {
        lazy: true,
        size: "md",
        target: { kind: "vault", relativePath: "assets/deferred.png" },
    });
    t.after(() => hostBinding.dispose());
    doc.body.appendChild(detachedImage);
    await flushMicrotasks();

    assert.equal(hostFetchCount, 0, "detached lazy image must not eagerly load before intersection");
    assert.equal(observedHostEntries.length, 1, "IntersectionObserver must observe detached lazy image");
    assert.ok(observedHostEntries[0].targets[0] === detachedImage);

    observedHostEntries[0].trigger(true);
    await flushMicrotasks();
    assert.equal(hostFetchCount, 1, "lazy image must load once IntersectionObserver reports intersection");
    assert.equal(observedHostEntries[0].disconnected, true);

    // Sandbox parity: detached lazy:true image must also observe via IntersectionObserver instead of eager load.
    const observedSandboxEntries = [];
    class FakeSandboxIntersectionObserver {
        constructor(callback) {
            this.callback = callback;
            this.targets = [];
            observedSandboxEntries.push(this);
        }
        observe(target) {
            this.targets.push(target);
        }
        disconnect() {}
        trigger(isIntersecting) {
            this.callback([{ isIntersecting }]);
        }
    }
    let sandboxRpcCalls = 0;
    const mountedCleanups = [];
    t.after(() => {
        for (const cleanup of [...mountedCleanups]) {
            cleanup();
        }
    });
    const { sandboxContext } = createSandboxPluginContext({
        activeLocalOverlayServices: new Set(),
        createWindowController: () => ({}),
        documentObject: doc,
        domAndTheme: { dom: {}, helpers: {}, theme: {} },
        eventListeners: new Map(),
        flushDirtyStateProviders: () => {},
        initPayload: {
            hasShellApi: false,
            plugin: { id: "ext-lazy", origin: "external", permissions: ["file:read"] },
        },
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
            createSandboxUiAdapter,
        },
        sandboxKit: SANDBOX_KIT,
        async sendRpcRequest() {
            sandboxRpcCalls += 1;
            return {
                animated: false,
                bytesBase64: PNG_1X1_BASE64,
                cacheHit: false,
                contentType: "image/png",
                etag: '"sb-lazy"',
                height: 64,
                providerId: "os:linux:glycin",
                sourceHeight: 64,
                sourceWidth: 64,
                status: "ready",
                width: 64,
            };
        },
        slotActionHandlers: [],
        slotActivateHandlers: [],
        stateProviders: [],
        stateSaveDebounceMs: 100,
        windowObject: {
            Blob,
            IntersectionObserver: FakeSandboxIntersectionObserver,
            URL,
            atob: globalThis.atob,
            document: doc,
        },
        windowOpenEntityHandlers: [],
        windowOpenVaultFileHandlers: [],
    });

    const detachedSandboxImage = doc.createElement("img");
    const sandboxBinding = sandboxContext.thumbnails.bindImage(detachedSandboxImage, {
        lazy: true,
        size: "sm",
        target: { kind: "vault", relativePath: "assets/sb-lazy.png" },
    });
    t.after(() => sandboxBinding.dispose());
    doc.body.appendChild(detachedSandboxImage);
    await flushMicrotasks();

    assert.equal(sandboxRpcCalls, 0, "sandbox detached lazy image must not eagerly invoke RPC");
    assert.equal(observedSandboxEntries.length, 1);
    observedSandboxEntries[0].trigger(true);
    await flushMicrotasks();
    assert.equal(sandboxRpcCalls, 1, "sandbox lazy image must invoke RPC once intersecting");
});

test("visibilitychange restores only connected visible bindings belonging to the target document", async (t) => {
    const docA = createMockDocument();
    const docB = createMockDocument();
    const makeThumbnails = (documentObject) =>
        createScopedPluginThumbnailsApi(
            {
                kind: "http",
                resolveVaultThumbnailUrl: (size, path) =>
                    `http://127.0.0.1:3847/api/thumbnails/vault/${size}/${path}`,
            },
            { id: "app-gallery", origin: "core", permissions: ["file:read"] },
            {
                globalObject: /** @type {any} */ ({
                    Blob,
                    URL,
                    atob: globalThis.atob,
                    document: documentObject,
                    async fetch() {
                        return {
                            headers: new Headers({
                                "content-type": "image/png",
                                etag: '"vis-etag"',
                                "x-stratomicon-thumbnail-animated": "false",
                                "x-stratomicon-thumbnail-cache-hit": "true",
                                "x-stratomicon-thumbnail-height": "64",
                                "x-stratomicon-thumbnail-provider": "os:linux:glycin",
                                "x-stratomicon-thumbnail-width": "64",
                            }),
                            ok: true,
                            status: 200,
                        };
                    },
                }),
            }
        );

    const apiA = makeThumbnails(docA);
    const apiB = makeThumbnails(docB);

    const visibleImgA = docA.createElement("img");
    docA.body.appendChild(visibleImgA);

    const detachedImgA = docA.createElement("img");

    const hiddenTile = docA.createElement("section");
    hiddenTile.classList.add("is-hidden-tile");
    const hiddenTileImgA = docA.createElement("img");
    hiddenTile.appendChild(hiddenTileImgA);
    docA.body.appendChild(hiddenTile);

    const hiddenAttrWrap = docA.createElement("div");
    hiddenAttrWrap.setAttribute("hidden", "");
    const hiddenAttrImgA = docA.createElement("img");
    hiddenAttrWrap.appendChild(hiddenAttrImgA);
    docA.body.appendChild(hiddenAttrWrap);

    const inertWrap = docA.createElement("div");
    inertWrap.setAttribute("inert", "");
    const inertImgA = docA.createElement("img");
    inertWrap.appendChild(inertImgA);
    docA.body.appendChild(inertWrap);

    const visibleImgB = docB.createElement("img");
    docB.body.appendChild(visibleImgB);

    const loadCounts = {
        detachedA: 0,
        hiddenAttrA: 0,
        hiddenTileA: 0,
        inertA: 0,
        visibleA: 0,
        visibleB: 0,
    };
    const bindings = [
        apiA.bindImage(visibleImgA, {
            lazy: false,
            onLoaded: () => {
                loadCounts.visibleA += 1;
            },
            size: "sm",
            target: { kind: "vault", relativePath: "a/visible.png" },
        }),
        apiA.bindImage(detachedImgA, {
            lazy: false,
            onLoaded: () => {
                loadCounts.detachedA += 1;
            },
            size: "sm",
            target: { kind: "vault", relativePath: "a/detached.png" },
        }),
        apiA.bindImage(hiddenTileImgA, {
            lazy: false,
            onLoaded: () => {
                loadCounts.hiddenTileA += 1;
            },
            size: "sm",
            target: { kind: "vault", relativePath: "a/hidden-tile.png" },
        }),
        apiA.bindImage(hiddenAttrImgA, {
            lazy: false,
            onLoaded: () => {
                loadCounts.hiddenAttrA += 1;
            },
            size: "sm",
            target: { kind: "vault", relativePath: "a/hidden-attr.png" },
        }),
        apiA.bindImage(inertImgA, {
            lazy: false,
            onLoaded: () => {
                loadCounts.inertA += 1;
            },
            size: "sm",
            target: { kind: "vault", relativePath: "a/inert.png" },
        }),
        apiB.bindImage(visibleImgB, {
            lazy: false,
            onLoaded: () => {
                loadCounts.visibleB += 1;
            },
            size: "sm",
            target: { kind: "vault", relativePath: "b/visible.png" },
        }),
    ];
    t.after(() => {
        for (const binding of bindings) {
            binding.dispose();
        }
    });

    await flushMicrotasks();
    assert.deepEqual(loadCounts, {
        detachedA: 1,
        hiddenAttrA: 1,
        hiddenTileA: 1,
        inertA: 1,
        visibleA: 1,
        visibleB: 1,
    });

    trimAllThumbnailBindings();

    // visibilitychange on docB must restore ONLY visibleImgB, never docA bindings.
    docB.visibilityState = "visible";
    docB.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(loadCounts.visibleB, 2);
    assert.equal(loadCounts.visibleA, 1, "docB visibilitychange must not restore docA bindings");

    // visibilitychange on docA must restore ONLY connected visibleImgA; skip detached/hidden/inert.
    docA.visibilityState = "visible";
    docA.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.deepEqual(loadCounts, {
        detachedA: 1,
        hiddenAttrA: 1,
        hiddenTileA: 1,
        inertA: 1,
        visibleA: 2,
        visibleB: 2,
    });
});

test("createScopedPluginThumbnailsApi signal disposes bindings automatically on abort and nom_views/file_views teardown", async (t) => {
    const doc = createMockDocument();
    const makeGlobal = () => ({
        Blob,
        URL,
        atob: globalThis.atob,
        customElements: doc.customElements,
        document: doc,
        async fetch() {
            return {
                headers: new Headers({
                    "content-type": "image/png",
                    etag: '"sig-etag"',
                    "x-stratomicon-thumbnail-animated": "false",
                    "x-stratomicon-thumbnail-cache-hit": "true",
                    "x-stratomicon-thumbnail-height": "64",
                    "x-stratomicon-thumbnail-provider": "os:linux:glycin",
                    "x-stratomicon-thumbnail-width": "64",
                }),
                ok: true,
                status: 200,
            };
        },
    });
    const transport = {
        kind: "http",
        resolvePluginAssetUrl: (pluginId, assetPath) => `plugin://${pluginId}/${assetPath}`,
        resolveVaultThumbnailUrl: (size, path) =>
            `http://127.0.0.1:3847/api/thumbnails/vault/${size}/${path}`,
    };

    // 1. Direct AbortSignal disposal + post-abort no-op bindImage handle.
    const abortController = new AbortController();
    const api = createScopedPluginThumbnailsApi(
        transport,
        { id: "app-media", origin: "core", permissions: ["file:read"] },
        { globalObject: /** @type {any} */ (makeGlobal()), signal: abortController.signal }
    );
    const img1 = doc.createElement("img");
    doc.body.appendChild(img1);
    api.bindImage(img1, {
        lazy: false,
        size: "sm",
        target: { kind: "vault", relativePath: "assets/one.png" },
    });
    await flushMicrotasks();
    assert.ok(img1.src.includes("assets/one.png"));

    abortController.abort();
    assert.equal(img1.getAttribute("src"), null, "aborting signal must dispose active thumbnail bindings");

    const imgAfterAbort = doc.createElement("img");
    doc.body.appendChild(imgAfterAbort);
    const noopHandle = api.bindImage(imgAfterAbort, {
        lazy: false,
        size: "sm",
        target: { kind: "vault", relativePath: "assets/after.png" },
    });
    await flushMicrotasks();
    assert.equal(imgAfterAbort.getAttribute("src"), null, "bindImage after abort must return no-op handle");
    noopHandle.dispose();

    // 2. nom_views passes mountAbortController.signal so undisposed bindings clean up on unmount.
    const nomContainer = doc.createElement("div");
    doc.body.appendChild(nomContainer);
    const nomImg = doc.createElement("img");
    doc.body.appendChild(nomImg);
    const nomGlobal = makeGlobal();
    doc.registerCustomElement(
        "test-thumb-block",
        class TestThumbBlock {
            setPluginContext(ctx) {
                ctx.thumbnails.bindImage(nomImg, {
                    lazy: false,
                    size: "sm",
                    target: { kind: "vault", relativePath: "assets/nom-block.png" },
                });
            }
        }
    );
    const nomHandle = await mountNomPluginElement(
        nomContainer,
        {
            handler: {
                appliesTo: ["note"],
                directive: "test::img",
                priority: 100,
                tagName: "test-thumb-block",
            },
            matchedWildcard: false,
            plugin: {
                active: true,
                enabled: true,
                id: "app-test-nom-thumb",
                origin: "core",
                permissions: ["file:read"],
                status: "active",
                ui: { entry: "ui/nom.js", styles: null, tagName: "test-thumb-block" },
            },
        },
        { block: null, detail: null, diagnostics: [], file: null, isEditing: false, readOnly: true },
        {
            globalObject: /** @type {any} */ (nomGlobal),
            importModule: async () => ({}),
            transport: /** @type {any} */ (transport),
        }
    );
    assert.ok(nomHandle !== null);
    t.after(() => nomHandle.dispose());
    await flushMicrotasks();
    assert.ok(nomImg.src.includes("assets/nom-block.png"));
    nomHandle.dispose();
    assert.equal(nomImg.getAttribute("src"), null, "nom_views dispose must abort and dispose thumbnail bindings");

    // 3. file_views passes mountAbortController.signal so undisposed bindings clean up on unmount.
    const fileContainer = doc.createElement("div");
    doc.body.appendChild(fileContainer);
    const fileImg = doc.createElement("img");
    doc.body.appendChild(fileImg);
    const fileGlobal = makeGlobal();
    doc.registerCustomElement(
        "test-thumb-viewer",
        class TestThumbViewer {
            setPluginContext(ctx) {
                ctx.thumbnails.bindImage(fileImg, {
                    lazy: false,
                    size: "sm",
                    target: { kind: "vault", relativePath: "assets/file-view.png" },
                });
            }
        }
    );
    const fileHandle = await mountPluginHostView(
        fileContainer,
        {
            fileName: "sample.bin",
            handler: { extensions: ["bin"], mimeTypes: [], mode: "view", priority: 100 },
            hasWasm: false,
            kind: "plugin_handled",
            pluginId: "app-test-file-thumb",
            relativePath: "assets/sample.bin",
            sizeBytes: 12,
            syncRules: null,
            uiEntry: "ui/viewer.js",
            uiStyles: null,
            uiTagName: "test-thumb-viewer",
            wasmEnabled: false,
        },
        {
            globalObject: /** @type {any} */ (fileGlobal),
            importModule: async () => ({}),
            plugin: {
                active: true,
                enabled: true,
                id: "app-test-file-thumb",
                origin: "core",
                permissions: ["file:read"],
                status: "active",
                ui: { entry: "ui/viewer.js", styles: null, tagName: "test-thumb-viewer" },
            },
            transport: /** @type {any} */ (transport),
        }
    );
    t.after(() => fileHandle.dispose());
    await flushMicrotasks();
    assert.ok(fileImg.src.includes("assets/file-view.png"));
    fileHandle.dispose();
    assert.equal(fileImg.getAttribute("src"), null, "file_views dispose must abort and dispose thumbnail bindings");
});

test("createScopedPluginThumbnailsApi.request composes lifecycleSignal with requestSignal and avoids Blob URL leaks on abort", async () => {
    const lifecycleAbort = new AbortController();
    const requestAbort = new AbortController();
    const createdUrls = [];
    const revokedUrls = [];
    let blobSeq = 0;
    /** @type {AbortSignal | null} */
    let observedFetchSignal = null;
    /** @type {((value: any) => void) | null} */
    let resolveVaultRpc = null;
    const fakeGlobal = {
        Blob: class FakeBlob {
            constructor(parts, options) {
                this.parts = parts;
                this.type = options?.type ?? "";
            }
        },
        URL: {
            createObjectURL() {
                blobSeq += 1;
                const url = `blob:test-composed-${blobSeq}`;
                createdUrls.push(url);
                return url;
            },
            revokeObjectURL(url) {
                revokedUrls.push(url);
            },
        },
        fetch(_url, init) {
            observedFetchSignal = init?.signal ?? null;
            return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener(
                    "abort",
                    () => reject(new DOMException("aborted", "AbortError")),
                    { once: true }
                );
            });
        },
    };

    // 1. RPC fallback path: aborting lifecycleSignal while caller supplied requestSignal rejects and leaks zero Blob URLs.
    const rpcTransport = {
        kind: "tauri",
        pluginGetVaultThumbnail() {
            return new Promise((resolve) => {
                resolveVaultRpc = resolve;
            });
        },
    };
    const rpcApi = createScopedPluginThumbnailsApi(
        /** @type {any} */ (rpcTransport),
        { id: "app-test-abort", origin: "core", permissions: ["file:read"] },
        { globalObject: /** @type {any} */ (fakeGlobal), signal: lifecycleAbort.signal }
    );

    const pendingRpc = rpcApi.request({
        signal: requestAbort.signal,
        size: "sm",
        target: { kind: "vault", relativePath: "assets/photo.png" },
    });
    assert.ok(typeof resolveVaultRpc === "function");
    lifecycleAbort.abort();
    resolveVaultRpc({
        animated: false,
        bytesBase64: "iVBORw0KGgo=",
        cacheHit: false,
        contentType: "image/png",
        etag: '"etag-1"',
        height: 64,
        providerId: "os",
        status: "ready",
        width: 64,
    });
    await assert.rejects(pendingRpc, (error) => error?.code === "aborted");
    assert.equal(
        createdUrls.length - revokedUrls.length,
        0,
        "lifecycle abort during in-flight RPC thumbnail resolution must not leak any Blob URL"
    );

    // 2. HEAD probe path: lifecycleSignal aborts the composed fetch signal even when requestSignal stays live.
    const headLifecycleAbort = new AbortController();
    const headRequestAbort = new AbortController();
    const headTransport = {
        kind: "http",
        resolveVaultThumbnailUrl(size, path) {
            return `http://127.0.0.1:43123/api/thumbnails/vault/${size}/${path}`;
        },
    };
    const headApi = createScopedPluginThumbnailsApi(
        /** @type {any} */ (headTransport),
        { id: "app-test-abort-head", origin: "core", permissions: ["file:read"] },
        { globalObject: /** @type {any} */ (fakeGlobal), signal: headLifecycleAbort.signal }
    );
    const pendingHead = headApi.request({
        signal: headRequestAbort.signal,
        size: "sm",
        target: { kind: "vault", relativePath: "assets/photo.png" },
    });
    assert.ok(observedFetchSignal !== null);
    assert.equal(observedFetchSignal.aborted, false);
    headLifecycleAbort.abort();
    assert.equal(
        observedFetchSignal.aborted,
        true,
        "composed HEAD fetch signal must abort immediately when lifecycleSignal aborts"
    );
    await assert.rejects(pendingHead, (error) => error?.name === "AbortError" || error?.code === "aborted");
});

test("createScopedPluginPreviewsApi and createSandboxThumbnailRpcHandler enforce live descriptor revocation and fail closed on null", async () => {
    let livePlugin = {
        active: true,
        approvedHostPermissions: ["system_fs:read"],
        enabled: true,
        id: "ext-live-media",
        origin: "external",
        permissions: ["file:read", "system_fs:read"],
        status: "active",
    };
    let systemPreviewCalls = 0;
    let systemThumbCalls = 0;
    const rawTransport = {
        kind: "tauri",
        async pluginGetSystemThumbnail() {
            systemThumbCalls += 1;
            return { status: "unsupported", animated: false, mimeType: "application/octet-stream" };
        },
        async pluginInspectSystemFilePreview() {
            systemPreviewCalls += 1;
            return { kind: "image", mimeType: "image/png" };
        },
    };
    const previewsApi = createScopedPluginPreviewsApi(rawTransport, livePlugin, () => livePlugin);
    const thumbRpc = createSandboxThumbnailRpcHandler(rawTransport, livePlugin, () => livePlugin);

    await previewsApi.inspect({ target: { kind: "system", path: "/tmp/a.png" } });
    await thumbRpc({ size: "sm", target: { kind: "system", path: "/tmp/a.png" } });
    assert.equal(systemPreviewCalls, 1);
    assert.equal(systemThumbCalls, 1);

    // Revoking system_fs:read immediately blocks system previews and thumbnails.
    livePlugin = { ...livePlugin, approvedHostPermissions: [] };
    await assert.rejects(
        () => previewsApi.inspect({ target: { kind: "system", path: "/tmp/a.png" } }),
        (error) => error?.code === "host_permission_approval_required"
    );
    await assert.rejects(
        () => thumbRpc({ size: "sm", target: { kind: "system", path: "/tmp/a.png" } }),
        (error) => error?.code === "host_permission_approval_required"
    );

    // Returning null fails closed with plugin_disabled instead of falling back to initial descriptor.
    livePlugin = null;
    await assert.rejects(
        () => previewsApi.inspect({ target: { kind: "system", path: "/tmp/a.png" } }),
        (error) => error?.code === "plugin_disabled"
    );
    await assert.rejects(
        () => thumbRpc({ size: "sm", target: { kind: "system", path: "/tmp/a.png" } }),
        (error) => error?.code === "plugin_disabled"
    );
    assert.equal(systemPreviewCalls, 1);
    assert.equal(systemThumbCalls, 1);
});
