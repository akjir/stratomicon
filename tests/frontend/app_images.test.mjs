// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Comprehensive unit and integration tests for Stratomicon's optional Core `app-images` plugin:
 * - Pure model helpers (formats, binary byte sizing, aspect ratio, zoom steps, strict base64, paths)
 * - Embedded `<stratomicon-image-viewer>` `file_handler` fallback (safe `<img>`, zoom/pan/rotate/flip/
 *   4 backdrops/pixelated/shortcuts/sibling nav, `Open in window`, `transport.openFileExternally`,
 *   `bytesBase64` Blob fallback, and `trimPluginMemory` + `visibilitychange` restoration)
 * - Multi-window `app-images:viewer` Tile Window (`windowMode: "multi"`, `placement: "none"`,
 *   `ribbonVisible: false`, no `findWindowForVaultFile` dedup, `onOpenVaultFile`, sibling nav,
 *   reactive move/change/delete, per-window `context.state`, and viewer-only `Settings -> Images`)
 * - `.nom` `app-images::image` `<stratomicon-image-block>` `block_handler` (Canonical Framed Block
 *   Card, resting `Open` via `shell.openVaultFile`, existing-vault image picker without inline import,
 *   missing-file error, `NOM-LEX-001` guards, and lossless `NOM-EXT-001` unknown-field preservation)
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createPluginSettingsWatcher } from "../../frontend/shared/plugin_config_watch.js";
import { createPluginMediaUrlPool } from "../../frontend/shared/plugin_media_urls.js";
import { createPluginVaultWatcher } from "../../frontend/shared/plugin_vault_watch.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    APP_IMAGES_BLOCK_DIRECTIVE,
    APP_IMAGES_SETTINGS_SECTION_ID,
    APP_IMAGES_VIDEO_BLOCK_DIRECTIVE,
    APP_IMAGES_VIEWER_WINDOW_TYPE_ID,
    MEDIA_EXTENSIONS,
    StratomiconImageViewer,
    VIDEO_EXTENSIONS,
    activate as activateAppImages,
    disposePluginRuntime,
    formatByteSize,
    registerNomComponents,
    trimPluginMemory,
} from "../../plugins/core/app-images/ui/app-images.js";
import {
    buildTransformCss,
    collectVaultMediaFiles,
    collectVaultVideoFiles,
    decodeBase64ToBytes,
    formatAspectRatio,
    formatDimensionsSummary,
    formatDuration,
    formatVideoDimensionsSummary,
    getMediaKind,
    isSafeVaultImagePath,
    isSafeVaultMediaPath,
    isSafeVaultVideoPath,
    isValidNomStringScalar,
    mimeTypeForImagePath,
    normalizeImagePreferences,
    stepZoomPercent,
} from "../../plugins/core/app-images/ui/image_model.js";
import { createManagedImageLoader } from "../../plugins/core/app-images/ui/image_source_loader.js";
import { createImageViewerWorkspaceController } from "../../plugins/core/app-images/ui/image_viewer_workspace.js";
import { createImageViewportController } from "../../plugins/core/app-images/ui/image_viewport.js";
import { createManagedVideoLoader } from "../../plugins/core/app-images/ui/video_source_loader.js";
import { createVideoViewportController } from "../../plugins/core/app-images/ui/video_viewport.js";
import { VaultFilesClipboardData } from "../../frontend/shared/clipboard_model.js";
import { createMockDocument, MockElement } from "./helpers/mock_dom.mjs";

const PNG_HEADER_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HEADER_BASE64 = Buffer.from(PNG_HEADER_BYTES).toString("base64");

async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeImageEntry(relativePath, sizeBytes = 4096, modifiedAtMs = 1_700_000_000_000) {
    const fileName = relativePath.split("/").pop() ?? relativePath;
    const extension = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
    const mimeByExt = {
        ".avif": "image/avif",
        ".gif": "image/gif",
        ".ico": "image/x-icon",
        ".jpg": "image/jpeg",
        ".png": "image/png",
        ".svg": "image/svg+xml",
        ".webp": "image/webp",
    };
    return {
        createdAtMs: modifiedAtMs,
        entityDirective: null,
        entityId: null,
        fileName,
        isHidden: false,
        isNom: false,
        mimeType: mimeByExt[extension] ?? "application/octet-stream",
        modifiedAtMs,
        relativePath,
        sizeBytes,
    };
}

function mountMockViewer(doc) {
    const viewer = Object.create(StratomiconImageViewer.prototype);
    const hostEl = doc.createElement("div");
    viewer.ownerDocument = doc;
    viewer.replaceChildren = (...nodes) => hostEl.replaceChildren(...nodes);
    viewer.querySelector = (selector) => hostEl.querySelector(selector);
    viewer.querySelectorAll = (selector) => hostEl.querySelectorAll(selector);
    return { hostEl, viewer };
}

function createFakeImagesShellHarness(initialFiles) {
    const doc = createMockDocument();
    const globalObject = {
        Blob,
        URL,
        atob: globalThis.atob,
        customElements: {
            defined: new Map(),
            define(tagName, ctor) {
                this.defined.set(tagName, ctor);
            },
            get(tagName) {
                return this.defined.get(tagName);
            },
        },
        document: doc,
        HTMLElement: MockElement,
    };

    const vaultFiles = [...initialFiles];
    const configStore = {
        default_backdrop: "theme",
        default_fit_mode: "fit",
        pixelated_rendering: false,
    };
    const eventHandlers = new Map();
    const notifications = [];
    const openedVaultFiles = [];
    const spawnedWindows = [];
    const externalOpens = [];
    let registeredWindowType = null;
    let registeredSettingsSection = null;
    let registeredStateProvider = null;
    let stateDirtyCount = 0;
    let vaultEpoch = 1;

    const shell = {
        closeSettings() {},
        getVaultEpoch() {
            return vaultEpoch;
        },
        getVaultSnapshot() {
            return { fileCount: vaultFiles.length, vaultName: "Demo", vaultPath: "/vault" };
        },
        notify(message, tone = "info") {
            notifications.push({ message, tone });
        },
        on(topic, handler) {
            if (!eventHandlers.has(topic)) {
                eventHandlers.set(topic, new Set());
            }
            eventHandlers.get(topic).add(handler);
            return () => eventHandlers.get(topic)?.delete(handler);
        },
        async openVaultFile(relativePath, options = {}) {
            openedVaultFiles.push({ options, relativePath });
            return true;
        },
        registerSettingsSection(spec) {
            registeredSettingsSection = spec;
            return () => {
                registeredSettingsSection = null;
            };
        },
        mountWindowSlot(slotId, mountOrOptions) {
            const spec =
                typeof mountOrOptions === "function"
                    ? { id: slotId, mount: mountOrOptions }
                    : { id: slotId, ...mountOrOptions };
            registeredWindowType = spec;
            return () => {
                registeredWindowType = null;
            };
        },
        spawnWindow(typeId, options = {}) {
            spawnedWindows.push({ options, typeId });
        },
    };

    const transport = {
        kind: "tauri",
        async listVaultFiles() {
            return [...vaultFiles];
        },
        async openFileExternally(relativePath) {
            externalOpens.push(relativePath);
            return null;
        },
        async readVaultFileBase64(relativePath) {
            return {
                bytesBase64: PNG_HEADER_BASE64,
                fileName: relativePath.split("/").pop(),
                mimeType: "image/png",
                relativePath,
                revision: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                sizeBytes: PNG_HEADER_BYTES.length,
            };
        },
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
    };

    const settings = {
        async get(key = null) {
            if (typeof key === "string" && key.length > 0) {
                return configStore[key] ?? null;
            }
            return { ...configStore };
        },
        async getAll() {
            return { ...configStore };
        },
        async remove(key, options = {}) {
            delete configStore[key];
            return {
                bucket: options?.bucket ?? "device",
                bucketEntries: { ...configStore },
                effectiveEntries: { ...configStore },
                scope: { kind: "plugin", name: "app-images" },
            };
        },
        async set(key, value, options = {}) {
            configStore[key] = value;
            return {
                bucket: options?.bucket ?? "device",
                bucketEntries: { ...configStore },
                effectiveEntries: { ...configStore },
                scope: { kind: "plugin", name: "app-images" },
            };
        },
        async setBatch(entries, options = {}) {
            for (const entry of entries ?? []) {
                if (entry.remove === true || entry.value === undefined || entry.value === null) {
                    delete configStore[entry.key];
                } else {
                    configStore[entry.key] = entry.value;
                }
            }
            return {
                bucket: options?.bucket ?? "device",
                bucketEntries: { ...configStore },
                effectiveEntries: { ...configStore },
                scope: { kind: "plugin", name: "app-images" },
            };
        },
    };

    const state = {
        markDirty() {
            stateDirtyCount += 1;
        },
        registerProvider(provider) {
            registeredStateProvider = provider;
            return () => {
                registeredStateProvider = null;
            };
        },
    };

    const abortController = new AbortController();
    const context = {
        documentObject: doc,
        globalObject,
        log: { debug() {}, error() {}, info() {}, warn() {} },
        pluginId: "app-images",
        settings,
        shell,
        signal: abortController.signal,
        state,
        transport,
    };

    const emitShellEvent = (topic, payload) => {
        for (const handler of eventHandlers.get(topic) ?? []) {
            handler(payload);
        }
    };

    const createWindowShell = () => {
        let captureClose = null;
        const meta = { badge: null, subtitle: null, title: "" };
        return {
            api: {
                onCaptureCloseState(callback) {
                    captureClose = callback;
                    return () => {
                        captureClose = null;
                    };
                },
                setHeaderBadge(text) {
                    meta.badge = text;
                },
                setSubtitle(subtitle) {
                    meta.subtitle = subtitle;
                },
                setTitle(title) {
                    meta.title = title;
                },
            },
            captureClose: () => captureClose?.(),
            meta,
        };
    };

    return {
        abortController,
        configStore,
        context,
        createWindowShell,
        doc,
        emitShellEvent,
        externalOpens,
        getRegisteredSettings: () => registeredSettingsSection,
        getRegisteredStateProvider: () => registeredStateProvider,
        getRegisteredWindowType: () => registeredWindowType,
        getStateDirtyCount: () => stateDirtyCount,
        notifications,
        openedVaultFiles,
        spawnedWindows,
        vaultFiles,
    };
}

test("image_model pure helpers handle binary sizes, aspect ratios, zoom steps, strict base64, and viewer preferences", () => {
    assert.equal(APP_IMAGES_BLOCK_DIRECTIVE, "app-images::image");
    assert.equal(APP_IMAGES_VIEWER_WINDOW_TYPE_ID, "app-images:viewer");
    assert.equal(formatByteSize(512), "512 B");
    assert.equal(formatByteSize(2048), "2.0 KiB");
    assert.equal(formatByteSize(2 * 1024 * 1024), "2.00 MiB");
    assert.equal(formatAspectRatio(1920, 1080), "16:9");
    assert.equal(formatDimensionsSummary(1920, 1080), "1920 × 1080 · 16:9 · 2.1 MP");
    assert.equal(formatDimensionsSummary(0.2, 0.2), "");
    assert.equal(stepZoomPercent(100, 1), 125);
    assert.equal(stepZoomPercent(100, -1), 75);
    assert.equal(
        buildTransformCss({ flipHorizontal: true, flipVertical: false, rotationDegrees: 90 }),
        "rotate(90deg) scale(-1, 1)"
    );

    assert.deepEqual(decodeBase64ToBytes(PNG_HEADER_BASE64, {}), PNG_HEADER_BYTES);
    assert.equal(decodeBase64ToBytes("AAAA=AAA", {}), null);
    assert.equal(decodeBase64ToBytes("AA=A", {}), null);
    assert.equal(decodeBase64ToBytes("A", {}), null);

    // Viewer preference normalizer ignores unrelated config keys.
    assert.deepEqual(
        normalizeImagePreferences({
            default_backdrop: "checkerboard",
            default_fit_mode: "width",
            gallery_grid_size: "large",
            import_folder: "assets/images",
            pixelated_rendering: true,
        }),
        {
            defaultBackdrop: "checkerboard",
            defaultFitMode: "width",
            pixelatedRendering: true,
            videoAutoplay: false,
            videoLoop: false,
            videoMuted: false,
        }
    );

    assert.equal(isSafeVaultImagePath("../escape.png"), false);
    assert.equal(isSafeVaultImagePath("assets/hero.png"), true);
    assert.equal(isValidNomStringScalar("bad\u0007bell"), false);
    assert.equal(isValidNomStringScalar("bad\u202ebidi"), false);
    assert.equal(isValidNomStringScalar("bad\ud800lone"), false);
    assert.equal(isValidNomStringScalar("Safe caption"), true);
});

test("stratomicon-image-viewer supports safe <img>, zoom, rotate, flip, 4 backdrops, pixelated, shortcuts, sibling nav, and transport.openFileExternally", async () => {
    const doc = createMockDocument();
    const { hostEl, viewer } = mountMockViewer(doc);
    const externalOpens = [];
    const abortController = new AbortController();

    viewer.setPluginContext({
        file: {
            fileName: "a.svg",
            relativePath: "media/a.svg",
            sizeBytes: 2048,
        },
        handler: { extensions: [".svg"], mode: "view" },
        hasWasm: false,
        pluginId: "app-images",
        signal: abortController.signal,
        syncRules: null,
        transport: {
            async listVaultFiles() {
                return [
                    makeImageEntry("media/a.svg", 2048),
                    makeImageEntry("media/b.webp", 4096),
                ];
            },
            async openFileExternally(relativePath) {
                externalOpens.push(relativePath);
                return null;
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        wasmEnabled: false,
    });
    await flushMicrotasks();

    const img = hostEl.querySelector("img.image-viewer-img");
    assert.ok(img, "must render strictly via <img> tag");
    assert.equal(hostEl.querySelector("svg"), null, "must never inject raw SVG markup into DOM");
    assert.equal(img.src, "stratomicon-plugin://localhost/vault/media/a.svg");

    img.naturalWidth = 800;
    img.naturalHeight = 600;
    img.dispatchEvent({ type: "load" });
    const metaBar = hostEl.querySelector(".image-viewer-meta-bar");
    assert.ok(metaBar.textContent.includes("800 × 600 · 4:3"));
    assert.ok(metaBar.textContent.includes("2.0 KiB"));

    const shellEl = hostEl.querySelector(".image-viewer-shell");
    hostEl.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(img.style.transform, "rotate(90deg)");
    hostEl.querySelector('[data-action="flip-h"]').click();
    assert.equal(img.style.transform, "rotate(90deg) scale(-1, 1)");
    hostEl.querySelector('[data-action="reset"]').click();
    assert.equal(img.style.transform, "");

    const stage = hostEl.querySelector(".image-viewer-stage");
    const backdropBtn = hostEl.querySelector('[data-action="backdrop"]');
    backdropBtn.click();
    assert.equal(stage.dataset.backdrop, "checkerboard");
    assert.equal(stage.dataset.checkerboard, "true");
    backdropBtn.click();
    assert.equal(stage.dataset.backdrop, "dark");
    backdropBtn.click();
    assert.equal(stage.dataset.backdrop, "light");

    shellEl.dispatchEvent({ key: "p", preventDefault() {}, type: "keydown" });
    assert.equal(img.classList.contains("image-viewer-img-pixelated"), true);

    hostEl.querySelector('[data-action="next"]').click();
    await flushMicrotasks();
    assert.equal(img.src, "stratomicon-plugin://localhost/vault/media/b.webp");

    hostEl.querySelector('[data-action="open-external"]').click();
    await flushMicrotasks();
    assert.deepEqual(externalOpens, ["media/b.webp"]);

    abortController.abort();
    assert.equal(hostEl.children.length, 0);
    disposePluginRuntime();
});

test("stratomicon-image-viewer falls back to bytesBase64 Blob URL, trims memory, and restores on visibilitychange", async () => {
    const doc = createMockDocument();
    doc.visibilityState = "hidden";
    const { hostEl, viewer } = mountMockViewer(doc);
    const createdBlobs = [];
    const revokedUrls = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob) => {
        createdBlobs.push(blob);
        return `blob:mock-image-${createdBlobs.length}`;
    };
    URL.revokeObjectURL = (url) => {
        revokedUrls.push(url);
    };

    try {
        viewer.setPluginContext({
            file: {
                fileName: "photo.png",
                relativePath: "media/photo.png",
                sizeBytes: 512,
            },
            handler: { extensions: [".png"], mode: "view" },
            hasWasm: false,
            pluginId: "app-images",
            syncRules: null,
            transport: {
                async readVaultFileBase64() {
                    return {
                        bytesBase64: PNG_HEADER_BASE64,
                        mimeType: "image/png",
                    };
                },
                resolveVaultFileUrl: () => null,
            },
            wasmEnabled: false,
        });
        await flushMicrotasks();

        const img = hostEl.querySelector("img.image-viewer-img");
        assert.equal(img.src, "blob:mock-image-1");
        assert.equal(createdBlobs.length, 1);

        trimPluginMemory();
        assert.deepEqual(revokedUrls, ["blob:mock-image-1"]);
        assert.equal(img.getAttribute("src"), null);

        doc.visibilityState = "visible";
        doc.dispatchEvent({ type: "visibilitychange" });
        await flushMicrotasks();
        assert.equal(img.src, "blob:mock-image-2");

        viewer.disconnectedCallback();
        assert.deepEqual(revokedUrls, ["blob:mock-image-1", "blob:mock-image-2"]);
    } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        disposePluginRuntime();
    }
});

test("app-images registers multi-window Image viewer with no Ribbon icon, viewer-only Settings, sibling nav, and reactive file tracking", async () => {
    const harness = createFakeImagesShellHarness([
        makeImageEntry("assets/alpha.png", 8192, 2000),
        makeImageEntry("assets/beta.webp", 2048, 3000),
        makeImageEntry("diagrams/flow.svg", 1024, 4000),
    ]);
    const handle = await activateAppImages(harness.context);

    try {
        const windowSpec = harness.getRegisteredWindowType();
        assert.equal(windowSpec.id, APP_IMAGES_VIEWER_WINDOW_TYPE_ID);
        assert.equal(windowSpec.ribbonVisible, false);
        assert.equal(typeof windowSpec.mount, "function");
        assert.equal(
            windowSpec.findWindowForVaultFile,
            undefined,
            "app-images:viewer must not register findWindowForVaultFile so every image open spawns a new window"
        );

        // Settings -> Images exposes only viewer preferences (no gallery grid size or import folder).
        const settingsSpec = harness.getRegisteredSettings();
        assert.equal(settingsSpec.id, APP_IMAGES_SETTINGS_SECTION_ID);
        const settingsContainer = harness.doc.createElement("div");
        const unmountSettings = settingsSpec.mount(settingsContainer);
        assert.ok(settingsContainer.querySelector("#settings-images-default-fit"));
        assert.ok(settingsContainer.querySelector("#settings-images-default-backdrop"));
        assert.ok(settingsContainer.querySelector("#settings-images-pixelated"));
        assert.equal(settingsContainer.querySelector("#settings-images-gallery-grid-size") === null, true);
        assert.equal(settingsContainer.querySelector("#settings-images-import-folder") === null, true);
        const backdropSelect = settingsContainer.querySelector("#settings-images-default-backdrop");
        backdropSelect.value = "checkerboard";
        backdropSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(harness.configStore.default_backdrop, "checkerboard");
        unmountSettings();

        // Mount viewer window with launchParams from Shell file routing.
        const windowContainer = harness.doc.createElement("div");
        const winShell = harness.createWindowShell();
        const unmountWindow = windowSpec.mount({
            container: windowContainer,
            launchParams: {
                opened: { fileName: "alpha.png", sizeBytes: 8192 },
                relativePath: "assets/alpha.png",
                siblings: ["assets/alpha.png", "diagrams/flow.svg"],
            },
            restoredState: null,
            windowId: "win-viewer-1",
            windowShell: winShell.api,
        });
        await flushMicrotasks();

        assert.equal(winShell.meta.title, "alpha.png");
        assert.equal(winShell.meta.subtitle, "assets/alpha.png");
        assert.equal(winShell.meta.badge, "PNG");

        // Viewer shows no Back to gallery button, honors explicit sibling list, and navigates Next.
        assert.equal(windowContainer.querySelector('[data-action="back-to-gallery"]'), null);
        const img = windowContainer.querySelector("img.image-viewer-img");
        assert.equal(img.src, "stratomicon-plugin://localhost/vault/assets/alpha.png");
        windowContainer.querySelector('[data-action="next"]').click();
        assert.equal(winShell.meta.title, "flow.svg");
        assert.equal(img.src, "stratomicon-plugin://localhost/vault/diagrams/flow.svg");

        // onOpenVaultFile switches active image in place and updates state capture.
        windowSpec.onOpenVaultFile({
            newWindow: false,
            opened: { fileName: "beta.webp", sizeBytes: 2048 },
            relativePath: "assets/beta.webp",
            siblings: null,
            windowId: "win-viewer-1",
        });
        assert.equal(winShell.meta.title, "beta.webp");

        // Second concurrent viewer window can display the same image independently.
        const secondContainer = harness.doc.createElement("div");
        const secondShell = harness.createWindowShell();
        const unmountSecond = windowSpec.mount({
            container: secondContainer,
            launchParams: {
                opened: { fileName: "beta.webp", sizeBytes: 2048 },
                relativePath: "assets/beta.webp",
                siblings: null,
            },
            restoredState: null,
            windowId: "win-viewer-2",
            windowShell: secondShell.api,
        });
        await flushMicrotasks();
        assert.equal(secondShell.meta.title, "beta.webp");
        const captured = harness.getRegisteredStateProvider().capture();
        assert.equal(captured.windows["win-viewer-1"].relativePath, "assets/beta.webp");
        assert.equal(captured.windows["win-viewer-2"].relativePath, "assets/beta.webp");

        // Moving the displayed image on disk updates all open viewer windows seamlessly.
        harness.vaultFiles[1] = makeImageEntry("assets/beta-renamed.webp", 2048, 5000);
        harness.emitShellEvent("core:file:moved", {
            event: {
                newRelativePath: "assets/beta-renamed.webp",
                oldRelativePath: "assets/beta.webp",
                type: "vault_file_moved",
            },
            seq: 2,
            vaultEpoch: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 180));
        assert.equal(winShell.meta.title, "beta-renamed.webp");
        assert.equal(secondShell.meta.title, "beta-renamed.webp");
        unmountSecond();

        // Embedded <stratomicon-image-viewer> routes "Open in window" through authoritative shell.openVaultFile.
        const { hostEl: embeddedHost, viewer: embeddedViewer } = mountMockViewer(harness.doc);
        embeddedViewer.setPluginContext({
            file: { fileName: "alpha.png", relativePath: "assets/alpha.png", sizeBytes: 8192 },
            handler: { extensions: [".png"], mode: "view" },
            hasWasm: false,
            pluginId: "app-images",
            syncRules: null,
            transport: harness.context.transport,
            wasmEnabled: false,
        });
        const openInWinBtn = embeddedHost.querySelector('[data-action="open-in-window"]');
        assert.ok(openInWinBtn, "embedded viewer must render Open in window button");
        openInWinBtn.click();
        assert.deepEqual(harness.openedVaultFiles.at(-1), {
            options: { newWindow: true },
            relativePath: "assets/alpha.png",
        });
        embeddedViewer.disconnectedCallback();

        unmountWindow();
    } finally {
        handle.dispose();
        disposePluginRuntime();
    }
});

test("stratomicon-image-block renders app-images::image card, routes Open via shell.openVaultFile, picks existing vault images without inline import, and preserves NOM-EXT-001", async () => {
    const harness = createFakeImagesShellHarness([
        makeImageEntry("assets/arch.png", 4096),
        makeImageEntry("assets/logo.webp", 2048),
    ]);
    const handle = await activateAppImages(harness.context);

    try {
        const doc = harness.doc;
        registerNomComponents(harness.context.globalObject);
        const BlockCtor = harness.context.globalObject.customElements.get("stratomicon-image-block");
        assert.ok(BlockCtor, "registerNomComponents must define stratomicon-image-block");

        const blockAst = {
            children: [
                { arguments: [{ kind: "quoted", value: "assets/arch.png" }], kind: "field", name: "src" },
                { arguments: [{ kind: "quoted", value: "Architecture" }], kind: "field", name: "caption" },
                { arguments: [{ kind: "quoted", value: "custom-meta" }], kind: "field", name: "x_custom" },
            ],
            directive: APP_IMAGES_BLOCK_DIRECTIVE,
            id: "img001",
        };

        const chromes = [];
        const mutatedBlocks = [];
        const element = new BlockCtor();
        element.ownerDocument = doc;
        doc.body.appendChild(element);

        // Resting Framed Block Card renders safe <img>, caption, and Open routing via shell.openVaultFile.
        element.setPluginContext({
            log: harness.context.log,
            nom: {
                block: blockAst,
                globalObject: harness.context.globalObject,
                isEditing: false,
                onRegisterCardChrome: (chrome) => chromes.push(chrome),
                readOnly: false,
                theme: "dark",
            },
            pluginId: "app-images",
            settings: harness.context.settings,
            signal: new AbortController().signal,
            transport: harness.context.transport,
        });
        assert.equal(chromes.at(-1), "framed");
        const restingImg = element.querySelector("img.image-block-img");
        assert.equal(restingImg.src, "stratomicon-plugin://localhost/vault/assets/arch.png");
        assert.equal(element.querySelector(".image-block-caption").textContent, "Architecture");

        const openBtn = element.querySelector(".image-block-action-btn");
        assert.ok(openBtn && openBtn.textContent === "Open");
        openBtn.click();
        assert.equal(harness.openedVaultFiles.length, 1);
        assert.equal(harness.openedVaultFiles[0].relativePath, "assets/arch.png");

        // Inline Edit mode lists existing vault images, omits inline file import, and preserves NOM-EXT-001.
        element.updateNomContext({
            block: blockAst,
            globalObject: harness.context.globalObject,
            isEditing: true,
            onInputBlock: (updated) => mutatedBlocks.push(updated),
            onMutateBlock: (updated) => mutatedBlocks.push(updated),
            onRegisterCardChrome: (chrome) => chromes.push(chrome),
            readOnly: false,
            theme: "dark",
        });
        await flushMicrotasks();
        assert.equal(chromes.at(-1), "default");
        assert.equal(
            element.querySelector('input[type="file"]'),
            null,
            "image block must not render inline file import input"
        );

        const logoButton = element.querySelector('[data-relative-path="assets/logo.webp"]');
        assert.ok(logoButton, "inline picker must list vault images");
        logoButton.click();
        assert.equal(
            blockAst.children.find((field) => field.name === "src").arguments[0].value,
            "assets/logo.webp"
        );
        assert.equal(
            blockAst.children.find((field) => field.name === "x_custom").arguments[0].value,
            "custom-meta",
            "NOM-EXT-001 unrecognized fields must survive edits untouched"
        );
        assert.ok(mutatedBlocks.length >= 1);

        element.disconnectedCallback();
    } finally {
        handle.dispose();
        disposePluginRuntime();
    }
});

test("stratomicon-image-block uses onDirtyChange without exiting edit mode, omits default enum fields, and guards invalid src", async () => {
    const doc = createMockDocument();
    const definedElements = new Map();
    const mockGlobal = {
        customElements: {
            define(name, ctor) {
                definedElements.set(name, ctor);
            },
            get(name) {
                return definedElements.get(name);
            },
        },
        HTMLElement: MockElement,
    };
    registerNomComponents(mockGlobal);
    const BlockCtor = definedElements.get("stratomicon-image-block");

    const blockAst = {
        children: [
            { arguments: [{ kind: "quoted", value: "assets/arch.png" }], kind: "field", name: "src" },
            { arguments: [{ kind: "quoted", value: "keep-me" }], kind: "field", name: "x_ext" },
        ],
        directive: APP_IMAGES_BLOCK_DIRECTIVE,
        id: "img002",
    };

    let dirtyCalls = 0;
    let commitCalls = 0;
    let mutateCalls = 0;
    const element = new BlockCtor();
    element.ownerDocument = doc;
    doc.body.appendChild(element);

    element.setPluginContext({
        log: { debug() {}, error() {}, info() {}, warn() {} },
        nom: {
            block: blockAst,
            globalObject: mockGlobal,
            isEditing: true,
            onCommitInline: () => {
                commitCalls += 1;
            },
            onDirtyChange: () => {
                dirtyCalls += 1;
            },
            onMutateBlock: () => {
                mutateCalls += 1;
            },
            onRegisterCardChrome() {},
            readOnly: false,
            theme: "dark",
        },
        pluginId: "app-images",
        settings: { async get() { return {}; }, async getAll() { return {}; } },
        signal: new AbortController().signal,
        transport: {
            async listVaultFiles() {
                return [makeImageEntry("assets/arch.png", 4096)];
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    await flushMicrotasks();

    const inputs = element.querySelectorAll("input.text-input");
    const srcInput = inputs[0];
    const captionInput = inputs[2];
    captionInput.value = "Updated caption";
    captionInput.dispatchEvent({ type: "input" });
    assert.equal(dirtyCalls, 1);
    assert.equal(mutateCalls, 0, "inline edits must NOT call onMutateBlock");
    assert.equal(
        blockAst.children.some(
            (field) => field.name === "align" || field.name === "width" || field.name === "backdrop"
        ),
        false,
        "default align/width/backdrop fields must be omitted"
    );
    assert.equal(blockAst.children.find((field) => field.name === "x_ext").arguments[0].value, "keep-me");

    captionInput.dispatchEvent({ ctrlKey: true, key: "Enter", preventDefault() {}, type: "keydown" });
    assert.equal(commitCalls, 1);

    srcInput.value = "assets/bad\u202epath.png";
    srcInput.dispatchEvent({ type: "input" });
    assert.equal(
        blockAst.children.find((field) => field.name === "src").arguments[0].value,
        "assets/arch.png",
        "forbidden NOM-LEX-001 scalars in src must not mutate block AST"
    );
    assert.equal(element.querySelector(".image-block-error-inline").hidden, false);

    srcInput.value = "../secret.png";
    srcInput.dispatchEvent({ type: "input" });
    await new Promise((resolve) => setTimeout(resolve, 260));
    const previewImg = element.querySelector("img.image-block-img");
    assert.equal(previewImg.getAttribute("src"), null);
    assert.equal(previewImg.hidden, true);
    assert.equal(
        element.querySelector(".inline-placeholder").textContent,
        "Enter a valid vault-relative image path."
    );

    element.disconnectedCallback();
    disposePluginRuntime();
});

test("image_source_loader isolates workspace vs lazy disposal, offscreen unload, cache-bust restore, and stale events", async () => {
    const doc = createMockDocument();
    doc.visibilityState = "visible";
    const harness = createFakeImagesShellHarness([makeImageEntry("assets/hero.png", 1024)]);
    const handle = await activateAppImages(harness.context);

    try {
        const loadedCalls = [];
        const workspaceImg = doc.createElement("img");
        const lazyImg = doc.createElement("img");
        const offscreenImg = doc.createElement("img");
        const transport = {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        };

        const workspaceLoader = createManagedImageLoader({
            globalObject: { document: doc },
            imageElement: workspaceImg,
            onLoaded: (metrics) => loadedCalls.push(metrics),
            scope: "workspace",
            transport,
        });
        const lazyLoader = createManagedImageLoader({
            globalObject: { document: doc },
            imageElement: lazyImg,
            scope: "lazy",
            transport,
        });
        const offscreenLoader = createManagedImageLoader({
            globalObject: { document: doc },
            imageElement: offscreenImg,
            scope: "workspace",
            transport,
        });

        workspaceLoader.load("assets/hero.png", { cacheBustToken: 42 });
        lazyLoader.load("assets/hero.png");
        offscreenLoader.load("assets/hero.png");

        offscreenLoader.unload();
        assert.equal(offscreenImg.getAttribute("src"), null);

        disposePluginRuntime();
        assert.equal(lazyImg.getAttribute("src"), null);
        assert.equal(workspaceImg.src, "stratomicon-plugin://localhost/vault/assets/hero.png?v=42");

        trimPluginMemory();
        assert.equal(workspaceImg.getAttribute("src"), null);
        workspaceImg.naturalWidth = 320;
        workspaceImg.naturalHeight = 200;
        workspaceImg.dispatchEvent({ type: "load" });
        assert.equal(loadedCalls.length, 0, "stale load event while trimmed must be ignored");

        doc.visibilityState = "visible";
        doc.dispatchEvent({ type: "visibilitychange" });
        assert.equal(workspaceImg.src, "stratomicon-plugin://localhost/vault/assets/hero.png?v=42");
        assert.equal(offscreenImg.getAttribute("src"), null);

        workspaceLoader.dispose();
        offscreenLoader.dispose();
    } finally {
        handle.dispose();
        disposePluginRuntime();
    }
});

test("image_viewport applies live preferences, wraps rotated canvas, and guards shortcuts and pointer capture", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    let blocked = false;
    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: makeImageEntry("assets/sprite.png", 512),
        globalObject: { document: doc },
        isInteractionBlocked: () => blocked,
        preferences: normalizeImagePreferences({
            default_backdrop: "theme",
            default_fit_mode: "fit",
            pixelated_rendering: false,
        }),
        siblings: [makeImageEntry("assets/sprite.png", 512)],
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });

    const stage = container.querySelector(".image-viewer-stage");
    const canvas = container.querySelector(".image-viewer-canvas");
    const img = container.querySelector("img.image-viewer-img");
    const shellEl = container.querySelector(".image-viewer-shell");
    assert.ok(canvas && canvas.contains(img), "viewport must wrap <img> inside .image-viewer-canvas");

    controller.applyPreferences(
        normalizeImagePreferences({
            default_backdrop: "dark",
            default_fit_mode: "actual",
            pixelated_rendering: true,
        })
    );
    assert.equal(stage.dataset.backdrop, "dark");
    assert.equal(img.classList.contains("image-viewer-img-pixelated"), true);

    container.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(img.style.transform, "rotate(90deg)");
    container.querySelector('[data-action="reset"]').click();
    assert.equal(img.style.transform, "");
    assert.equal(stage.dataset.backdrop, "dark");
    assert.equal(img.classList.contains("image-viewer-img-pixelated"), true);

    shellEl.dispatchEvent({ defaultPrevented: true, key: "r", preventDefault() {}, type: "keydown" });
    assert.equal(img.style.transform, "");
    blocked = true;
    shellEl.dispatchEvent({ key: "r", preventDefault() {}, type: "keydown" });
    assert.equal(img.style.transform, "");

    stage.scrollWidth = 600;
    stage.clientWidth = 200;
    stage.dispatchEvent({
        button: 0,
        clientX: 40,
        clientY: 40,
        pointerId: 7,
        preventDefault() {},
        type: "pointerdown",
    });
    assert.equal(stage.getAttribute("data-panning"), "true");
    stage.dispatchEvent({ pointerId: 7, type: "lostpointercapture" });
    assert.equal(stage.getAttribute("data-panning"), null);

    controller.dispose();
});

test("app-images:viewer renders host-granted out-of-vault system images via <img> without listVaultFiles rejection and revokes grants on teardown", async (t) => {
    const harness = createFakeImagesShellHarness([makeImageEntry("assets/vault-only.png", 1024)]);
    const createdBlobs = [];
    const revokedBlobs = [];
    harness.context.globalObject.URL = {
        createObjectURL(blob) {
            const url = `blob:system-${createdBlobs.length + 1}`;
            createdBlobs.push({ blob, url });
            return url;
        },
        revokeObjectURL(url) {
            revokedBlobs.push(url);
        },
    };
    const activation = await activateAppImages(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const windowType = harness.getRegisteredWindowType();
    assert.equal(
        typeof windowType?.onOpenSystemFile,
        "function",
        "app-images:viewer must register onOpenSystemFile"
    );

    const revokedTokens = [];
    let readBase64Calls = 0;
    const svgToken = "A".repeat(44);
    const svgBase64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        "utf8"
    ).toString("base64");
    const makeGrantDescriptor = (grantToken, displayPath, fileName, mimeType, bytesBase64) =>
        Object.freeze({
            displayPath,
            fileName,
            fileUrl: `stratomicon-plugin://localhost/system-file/${grantToken}`,
            grantToken,
            mimeType,
            async readBase64() {
                readBase64Calls += 1;
                return { bytesBase64, fileName, mimeType, sizeBytes: 128 };
            },
            async revoke() {
                revokedTokens.push(grantToken);
                return true;
            },
            sizeBytes: 128,
        });

    const firstSystemFile = makeGrantDescriptor(
        svgToken,
        "/home/stefan/Pictures/diagram.svg",
        "diagram.svg",
        "image/svg+xml",
        svgBase64
    );

    const paneContainer = harness.doc.createElement("div");
    let capturedTitle = "";
    let capturedSubtitle = "";
    const unmountPane = windowType.mount({
        container: paneContainer,
        launchParams: { systemFile: firstSystemFile },
        restoredState: null,
        windowId: "win-sys-1",
        windowShell: {
            onCaptureCloseState: () => () => {},
            setHeaderBadge() {},
            setSubtitle(next) {
                capturedSubtitle = next ?? "";
            },
            setTitle(next) {
                capturedTitle = next ?? "";
            },
        },
    });
    // Immediate post-mount onOpenSystemFile with the SAME grantToken must not revoke it.
    windowType.onOpenSystemFile({
        newWindow: true,
        systemFile: firstSystemFile,
        windowId: "win-sys-1",
    });
    await flushMicrotasks();

    assert.deepEqual(revokedTokens, [], "same grantToken re-delivered after mount must not be revoked");
    assert.equal(capturedTitle, "diagram.svg");
    assert.equal(capturedSubtitle, "/home/stefan/Pictures/diagram.svg");

    const img = paneContainer.querySelector("img.image-viewer-img");
    assert.ok(img, "system image must render through <img> even when absent from listVaultFiles()");
    assert.equal(
        paneContainer.querySelector("svg"),
        null,
        "SVG system files must never inject raw <svg> DOM markup"
    );
    assert.equal(
        img.src,
        `stratomicon-plugin://localhost/system-file/${svgToken}`,
        "system image must load via bounded stratomicon-plugin:// grant URL first"
    );

    const openExternalButton = paneContainer.querySelector('[data-action="open-external"]');
    assert.ok(openExternalButton);
    assert.equal(
        openExternalButton.hidden,
        true,
        "Open externally button must be hidden for read-only host-granted system images"
    );

    // Ephemeral system grant must never be persisted to workspace_state.json.
    const capturedState = harness.getRegisteredStateProvider()?.capture?.();
    assert.equal(capturedState?.windows?.["win-sys-1"]?.relativePath ?? null, null);

    // Direct URL failure falls back to readBase64() Blob URL, and trimPluginMemory() reclaims it cleanly.
    img.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(readBase64Calls, 1);
    assert.equal(img.src, "blob:system-1");
    assert.equal(createdBlobs[0].blob.type, "image/svg+xml");

    trimPluginMemory();
    assert.deepEqual(revokedBlobs, ["blob:system-1"]);
    assert.equal(img.getAttribute("src"), null);
    assert.deepEqual(revokedTokens, [], "trimPluginMemory must preserve live grant for visibility restore");

    // Switching to another system grant revokes the previous grant cleanly.
    const secondToken = "B".repeat(44);
    const secondSystemFile = makeGrantDescriptor(
        secondToken,
        "/home/stefan/Pictures/photo.webp",
        "photo.webp",
        "image/webp",
        PNG_HEADER_BASE64
    );
    windowType.onOpenSystemFile({
        newWindow: false,
        systemFile: secondSystemFile,
        windowId: "win-sys-1",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedTokens, [svgToken], "switching images must revoke previous system grant");
    assert.equal(img.src, `stratomicon-plugin://localhost/system-file/${secondToken}`);

    // Closing the viewer window revokes the active system grant cleanly.
    unmountPane();
    assert.deepEqual(revokedTokens, [svgToken, secondToken], "closing viewer must revoke active system grant");
});

test("image_source_loader keeps viewer full-res without canvas downscaling, trims hidden viewer tiles, and image block uses central thumbnails with preserveAnimation", async (t) => {
    const doc = createMockDocument();
    const globalObject = {
        Blob,
        HTMLElement: MockElement,
        URL,
        customElements: doc.customElements,
        document: doc,
    };
    const transport = {
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
    };

    t.after(() => {
        disposePluginRuntime();
    });

    // Viewer loader always loads full-resolution URL directly (zero canvas downscaling).
    const viewerImg = doc.createElement("img");
    let reportedMetrics = null;
    const viewerLoader = createManagedImageLoader({
        globalObject,
        imageElement: viewerImg,
        onLoaded: (metrics) => {
            reportedMetrics = metrics;
        },
        scope: "workspace",
        transport,
    });
    viewerLoader.load("photos/big.jpg");
    assert.equal(viewerImg.src, "stratomicon-plugin://localhost/vault/photos/big.jpg");
    viewerImg.naturalWidth = 2736;
    viewerImg.naturalHeight = 3648;
    viewerImg.dispatchEvent({ type: "load" });
    assert.deepEqual(reportedMetrics, { naturalHeight: 3648, naturalWidth: 2736 });
    viewerLoader.dispose();

    // Resting app-images::image block delegates to context.thumbnails with size="xl" and preserveAnimation=true.
    registerNomComponents(globalObject);
    const bindCalls = [];
    const blockHost = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(blockHost);
    blockHost.setPluginContext({
        nom: {
            block: {
                children: [
                    {
                        arguments: [{ kind: "quoted", value: "assets/loop.gif" }],
                        kind: "field",
                        name: "src",
                    },
                ],
                directive: APP_IMAGES_BLOCK_DIRECTIVE,
                id: "imgBlkAnim",
            },
            globalObject,
            isEditing: false,
            onRegisterCardChrome() {},
            readOnly: true,
            vaultEpoch: 1,
        },
        signal: new AbortController().signal,
        thumbnails: {
            bindImage(img, options) {
                bindCalls.push(options);
                img.src = "stratomicon-plugin://localhost/vault/assets/loop.gif";
                return { dispose() {}, reload() {}, restoreIfTrimmed() {}, trimMemory() {} };
            },
            async request() {
                throw new Error("unused");
            },
        },
        transport,
    });
    assert.equal(bindCalls.length, 1);
    assert.equal(bindCalls[0].size, "xl");
    assert.equal(bindCalls[0].preserveAnimation, true);
    assert.deepEqual(bindCalls[0].target, { kind: "vault", relativePath: "assets/loop.gif" });

    // Hidden Image viewer tile trims after grace delay and restores on visibility return.
    const harness = createFakeImagesShellHarness([makeImageEntry("photos/big.jpg", 2_000_000, 1000)]);
    const workspace = createImageViewerWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({
            defaultBackdrop: "theme",
            defaultFitMode: "fit",
            pixelatedRendering: false,
        }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    const paneContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmount = workspace.mount({
        container: paneContainer,
        launchParams: { relativePath: "photos/big.jpg" },
        restoredState: null,
        windowId: "win-viewer-hide",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    const mountedImg = paneContainer.querySelector("img.image-viewer-img");
    assert.ok(mountedImg);
    assert.equal(mountedImg.src, "stratomicon-plugin://localhost/vault/photos/big.jpg");

    paneContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(mountedImg.getAttribute("src"), null, "hidden viewer tile must trim image src");

    paneContainer.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(
        mountedImg.src,
        "stratomicon-plugin://localhost/vault/photos/big.jpg",
        "visible viewer tile must restore image src immediately"
    );
});

test("stratomicon-image-block preserves mounted <img> on resting readOnly toggle without reloading image", (t) => {
    const doc = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: doc.customElements,
        document: doc,
    };
    registerNomComponents(globalObject);
    t.after(() => disposePluginRuntime());

    let resolveUrlCalls = 0;
    const transport = {
        resolveVaultFileUrl(relativePath) {
            resolveUrlCalls += 1;
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
    };
    const imageBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "assets/hero.png" }], kind: "field", name: "src" },
            { arguments: [{ kind: "quoted", value: "Hero" }], kind: "field", name: "alt" },
        ],
        directive: APP_IMAGES_BLOCK_DIRECTIVE,
        id: "imgBlk0001",
    };

    const host = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(host);
    const baseNom = {
        block: imageBlock,
        globalObject,
        isEditing: false,
        onRegisterCardChrome() {},
        readOnly: true,
        vaultEpoch: 1,
    };
    host.setPluginContext({
        nom: baseNom,
        signal: new AbortController().signal,
        transport,
    });

    const imgBefore = host.querySelector("img.image-block-img");
    assert.ok(imgBefore, "initial resting image block must render <img>");
    assert.equal(resolveUrlCalls, 1);

    // Toggling readOnly on the same resting image block must preserve the <img> node and skip reload.
    host.updateNomContext({ ...baseNom, readOnly: false });
    assert.equal(
        host.querySelector("img.image-block-img"),
        imgBefore,
        "Display -> Edit on resting image block must keep the exact <img> DOM node"
    );
    assert.equal(resolveUrlCalls, 1, "resting readOnly toggle must not re-fetch the image URL");

    host.updateNomContext({ ...baseNom, readOnly: true });
    assert.equal(host.querySelector("img.image-block-img"), imgBefore);
    assert.equal(resolveUrlCalls, 1);

    // An empty image block with no src must still update its placeholder text when readOnly toggles.
    const emptyBlock = { children: [], directive: APP_IMAGES_BLOCK_DIRECTIVE, id: "imgBlk0002" };
    const emptyHost = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(emptyHost);
    emptyHost.setPluginContext({
        nom: { ...baseNom, block: emptyBlock, readOnly: true },
        signal: new AbortController().signal,
        transport,
    });
    assert.equal(emptyHost.querySelector(".inline-placeholder")?.textContent, "No image selected");
    emptyHost.updateNomContext({ ...baseNom, block: emptyBlock, readOnly: false });
    assert.equal(
        emptyHost.querySelector(".inline-placeholder")?.textContent,
        "Click to select an image..."
    );
});

test("app-images registers insert-image-block clipboard action for vault and OS images on nom-editor", async () => {
    const registeredActions = [];
    const harness = createFakeImagesShellHarness([makeImageEntry("assets/banner.png", 4096, 1000)]);
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredActions.push(spec);
            return () => {};
        },
    };
    const handle = await activateAppImages(harness.context);
    try {
        assert.equal(registeredActions.length, 2);
        const action = registeredActions.find((entry) => entry.id === "insert-image-block");
        assert.ok(action, "insert-image-block action must be registered");
        assert.equal(action.id, "insert-image-block");
        assert.deepEqual(action.surfaces, ["nom-editor"]);
        assert.deepEqual(action.whenHints, { allImages: true });

        const insertedBlocks = [];
        const vaultResult = await action.run(
            {
                dataByType: {
                    "stratomicon/vault-files": {
                        entries: [{ isFolder: false, relativePath: "assets/banner.png" }],
                    },
                },
            },
            {
                insertBlocks: (blocks) => {
                    insertedBlocks.push(...blocks);
                    return true;
                },
            }
        );
        assert.equal(vaultResult.accepted, true);
        assert.equal(insertedBlocks.length, 1);
        assert.equal(insertedBlocks[0].directive, APP_IMAGES_BLOCK_DIRECTIVE);
        assert.equal(insertedBlocks[0].fields.src, "assets/banner.png");
        assert.equal(insertedBlocks[0].fields.caption, "banner");
    } finally {
        handle.dispose();
    }
});

test("app-images:viewer navigates out-of-vault system folder siblings via Prev/Next buttons and arrow keys, stops at boundaries, and revokes superseded grants", async (t) => {
    const harness = createFakeImagesShellHarness([
        makeImageEntry("assets/vault-a.png", 1024, 1000),
        makeImageEntry("assets/vault-b.png", 2048, 2000),
    ]);
    const activation = await activateAppImages(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const windowType = harness.getRegisteredWindowType();
    const revokedTokens = [];
    const tokens = ["A".repeat(44), "B".repeat(44), "C".repeat(44)];
    const entries = [
        { displayPath: "/home/stefan/Pictures/01-first.png", fileName: "01-first.png", mimeType: "image/png", sizeBytes: 111 },
        { displayPath: "/home/stefan/Pictures/02-second.webp", fileName: "02-second.webp", mimeType: "image/webp", sizeBytes: 222 },
        { displayPath: "/home/stefan/Pictures/03-third.jpg", fileName: "03-third.jpg", mimeType: "image/jpeg", sizeBytes: 333 },
    ];

    /** @type {Array<{ resolve: (value: any) => void }>} */
    const deferredSteps = [];
    let deferNextStep = false;

    const makeSystemDescriptor = (index) => {
        const entry = entries[index];
        const grantToken = tokens[index];
        return Object.freeze({
            displayPath: entry.displayPath,
            fileName: entry.fileName,
            fileUrl: `stratomicon-plugin://localhost/system-file/${grantToken}`,
            grantToken,
            mimeType: entry.mimeType,
            navigateSibling: async (offset) => {
                if (deferNextStep) {
                    deferNextStep = false;
                    return await new Promise((resolve) => {
                        deferredSteps.push({ resolve });
                    });
                }
                const targetIndex = index + offset;
                if (targetIndex < 0 || targetIndex >= entries.length) {
                    return null;
                }
                return makeSystemDescriptor(targetIndex);
            },
            async readBase64() {
                return {
                    bytesBase64: PNG_HEADER_BASE64,
                    fileName: entry.fileName,
                    mimeType: entry.mimeType,
                    sizeBytes: entry.sizeBytes,
                };
            },
            async revoke() {
                revokedTokens.push(grantToken);
                return true;
            },
            siblingCount: entries.length,
            siblingIndex: index,
            sizeBytes: entry.sizeBytes,
        });
    };

    const paneContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmountPane = windowType.mount({
        container: paneContainer,
        launchParams: { systemFile: makeSystemDescriptor(0) },
        restoredState: null,
        windowId: "win-sys-nav-1",
        windowShell: winShell.api,
    });
    await flushMicrotasks();

    const prevButton = paneContainer.querySelector('[data-action="prev"]');
    const nextButton = paneContainer.querySelector('[data-action="next"]');
    const navGroup = prevButton?.parentNode;
    const readout = navGroup?.querySelector(".image-viewer-meta");
    const img = paneContainer.querySelector("img.image-viewer-img");
    const shellEl = paneContainer.querySelector(".image-viewer-shell");

    assert.ok(prevButton && nextButton && navGroup && readout && img && shellEl);
    assert.equal(navGroup.hidden, false, "system folder with >1 images must show Prev/Next controls");
    assert.equal(prevButton.disabled, true, "Prev must be disabled at first image");
    assert.equal(nextButton.disabled, false, "Next must be enabled before last image");
    assert.equal(readout.textContent, "1 / 3");
    assert.equal(winShell.meta.title, "01-first.png");
    assert.equal(img.src, `stratomicon-plugin://localhost/system-file/${tokens[0]}`);

    // Click Next to step to second image; first grant must be revoked.
    nextButton.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "02-second.webp");
    assert.equal(winShell.meta.subtitle, "/home/stefan/Pictures/02-second.webp");
    assert.equal(winShell.meta.badge, "WEBP");
    assert.equal(img.src, `stratomicon-plugin://localhost/system-file/${tokens[1]}`);
    assert.equal(readout.textContent, "2 / 3");
    assert.equal(prevButton.disabled, false);
    assert.equal(nextButton.disabled, false);
    assert.deepEqual(revokedTokens, [tokens[0]]);

    // ArrowRight steps to third (last) image and disables Next (stop, no wrap).
    shellEl.dispatchEvent({ key: "ArrowRight", preventDefault() {}, type: "keydown" });
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "03-third.jpg");
    assert.equal(readout.textContent, "3 / 3");
    assert.equal(prevButton.disabled, false);
    assert.equal(nextButton.disabled, true, "Next must stop and disable at last image");
    assert.deepEqual(revokedTokens, [tokens[0], tokens[1]]);

    // ArrowLeft steps back to second image.
    shellEl.dispatchEvent({ key: "ArrowLeft", preventDefault() {}, type: "keydown" });
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "02-second.webp");
    assert.equal(readout.textContent, "2 / 3");
    assert.deepEqual(revokedTokens, [tokens[0], tokens[1], tokens[2]]);

    // Switching the same window from a system image to a vault image preserves vault sibling navigation.
    windowType.onOpenVaultFile({
        newWindow: false,
        opened: { fileName: "vault-a.png", sizeBytes: 1024 },
        relativePath: "assets/vault-a.png",
        siblings: null,
        windowId: "win-sys-nav-1",
    });
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "vault-a.png");
    assert.equal(navGroup.hidden, false);
    assert.equal(readout.textContent, "1 / 2");
    nextButton.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "vault-b.png");
    assert.equal(readout.textContent, "2 / 2");

    // External deletion at boundary (navigateSibling returns null) updates bounds and disables Next.
    const boundaryToken = "Y".repeat(44);
    const boundaryFile = Object.freeze({
        displayPath: "/home/stefan/Pictures/02-second.webp",
        fileName: "02-second.webp",
        fileUrl: `stratomicon-plugin://localhost/system-file/${boundaryToken}`,
        grantToken: boundaryToken,
        mimeType: "image/webp",
        navigateSibling: async () => null,
        async readBase64() {
            return { bytesBase64: PNG_HEADER_BASE64, fileName: "02-second.webp", mimeType: "image/webp", sizeBytes: 222 };
        },
        async revoke() {
            return true;
        },
        siblingCount: 3,
        siblingIndex: 1,
        sizeBytes: 222,
    });
    windowType.onOpenSystemFile({
        newWindow: false,
        systemFile: boundaryFile,
        windowId: "win-sys-nav-1",
    });
    await flushMicrotasks();
    assert.equal(readout.textContent, "2 / 3");
    assert.equal(nextButton.disabled, false);
    nextButton.click();
    await flushMicrotasks();
    assert.equal(readout.textContent, "2 / 2", "boundary null must clamp sibling count to reached end");
    assert.equal(nextButton.disabled, true, "Next must disable immediately after hitting deleted boundary");
    assert.equal(prevButton.disabled, false);

    // Switching files while an async system step is pending must unlock Next on the new file and ignore stale completion.
    deferNextStep = true;
    windowType.onOpenSystemFile({
        newWindow: false,
        systemFile: makeSystemDescriptor(0),
        windowId: "win-sys-nav-1",
    });
    await flushMicrotasks();
    nextButton.click();
    assert.equal(nextButton.disabled, true, "Next must disable while async step is pending");
    assert.equal(deferredSteps.length, 1);
    const supersededToken = "X".repeat(44);
    const supersededRevoked = [];
    windowType.onOpenSystemFile({
        newWindow: false,
        systemFile: makeSystemDescriptor(1),
        windowId: "win-sys-nav-1",
    });
    await flushMicrotasks();
    assert.equal(nextButton.disabled, false, "switching to another system file must clear stale pending lock");
    deferredSteps.shift().resolve(
        Object.freeze({
            displayPath: "/home/stefan/Pictures/02-second.webp",
            fileName: "02-second.webp",
            fileUrl: `stratomicon-plugin://localhost/system-file/${supersededToken}`,
            grantToken: supersededToken,
            mimeType: "image/webp",
            async readBase64() {
                return { bytesBase64: PNG_HEADER_BASE64, fileName: "02-second.webp", mimeType: "image/webp", sizeBytes: 222 };
            },
            async revoke() {
                supersededRevoked.push(supersededToken);
                return true;
            },
            siblingCount: 3,
            siblingIndex: 1,
            sizeBytes: 222,
        })
    );
    await flushMicrotasks();
    assert.deepEqual(supersededRevoked, [supersededToken], "superseded step must revoke its stale grant");

    // In-flight system sibling navigation resolving after window unmount revokes the late grant cleanly.
    const lateToken = "Z".repeat(44);
    const lateRevoked = [];
    deferNextStep = true;
    windowType.onOpenSystemFile({
        newWindow: false,
        systemFile: makeSystemDescriptor(0),
        windowId: "win-sys-nav-1",
    });
    await flushMicrotasks();
    nextButton.click();
    assert.equal(deferredSteps.length, 1);
    unmountPane();
    deferredSteps[0].resolve(
        Object.freeze({
            displayPath: "/home/stefan/Pictures/02-second.webp",
            fileName: "02-second.webp",
            fileUrl: `stratomicon-plugin://localhost/system-file/${lateToken}`,
            grantToken: lateToken,
            mimeType: "image/webp",
            async readBase64() {
                return { bytesBase64: PNG_HEADER_BASE64, fileName: "02-second.webp", mimeType: "image/webp", sizeBytes: 222 };
            },
            async revoke() {
                lateRevoked.push(lateToken);
                return true;
            },
            siblingCount: 3,
            siblingIndex: 1,
            sizeBytes: 222,
        })
    );
    await flushMicrotasks();
    assert.deepEqual(lateRevoked, [lateToken], "late sibling resolution after unmount must revoke its grant");
});

test("app-images revokes rejected/aborted system grants, busts cache on sync/index/resync, gates hidden visibility restore, and observes stage resize for rotated fit", async (t) => {
    const harness = createFakeImagesShellHarness([makeImageEntry("assets/sync.png", 4096, 1000)]);
    const activation = await activateAppImages(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const windowType = harness.getRegisteredWindowType();
    const paneContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmountPane = windowType.mount({
        container: paneContainer,
        launchParams: { relativePath: "assets/sync.png" },
        restoredState: null,
        windowId: "win-img-bust",
        windowShell: winShell.api,
    });
    t.after(() => unmountPane());
    await flushMicrotasks();

    const img = paneContainer.querySelector("img.image-viewer-img");
    assert.ok(img !== null);
    assert.equal(img.src, "stratomicon-plugin://localhost/vault/assets/sync.png");

    // 1. core:sync:completed, core:index:rebuilt, core:resync bust cache on mounted vault image viewports.
    for (const topic of ["core:sync:completed", "core:index:rebuilt", "core:resync"]) {
        const previousSrc = img.src;
        harness.emitShellEvent(topic, { seq: 1, vaultEpoch: 1 });
        await flushMicrotasks();
        assert.ok(
            img.src.includes("?v=") && img.src !== previousSrc,
            `${topic} must force mounted vault image viewport to reload with cache-bust token`
        );
    }

    // 2. Hidden-tile trimmed image pane must NOT reload on document visibilitychange while still hidden.
    const workspace = createImageViewerWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({
            defaultBackdrop: "theme",
            defaultFitMode: "fit",
            pixelatedRendering: false,
        }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 15,
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    const hiddenContainer = harness.doc.createElement("div");
    const hiddenWinShell = harness.createWindowShell();
    const unmountHidden = workspace.mount({
        container: hiddenContainer,
        launchParams: { relativePath: "assets/sync.png" },
        restoredState: null,
        windowId: "win-img-hidden-vis",
        windowShell: hiddenWinShell.api,
    });
    t.after(() => unmountHidden());
    await flushMicrotasks();

    const hiddenImg = hiddenContainer.querySelector("img.image-viewer-img");
    assert.ok(hiddenImg !== null);
    hiddenContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(hiddenImg.getAttribute("src"), null, "hidden tile must trim image src");

    harness.doc.visibilityState = "visible";
    harness.doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(
        hiddenImg.getAttribute("src"),
        null,
        "visibilitychange while tile is still hidden must NOT reload trimmed image"
    );

    hiddenContainer.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(
        hiddenImg.src,
        "stratomicon-plugin://localhost/vault/assets/sync.png",
        "becoming visible must restore trimmed image"
    );

    // 3. openSystemFile for missing pane / disposed controller and aborted mount immediately revoke system grants.
    const revokedGrants = [];
    const makeOrphanGrant = (token) =>
        Object.freeze({
            displayPath: `/tmp/${token}.png`,
            fileName: `${token}.png`,
            fileUrl: `stratomicon-plugin://localhost/system-file/${token}`,
            grantToken: token,
            mimeType: "image/png",
            async revoke() {
                revokedGrants.push(token);
                return true;
            },
            sizeBytes: 64,
        });
    workspace.openSystemFile({
        systemFile: makeOrphanGrant("missing-img-pane"),
        windowId: "no-such-window",
    });
    const aborted = new AbortController();
    aborted.abort();
    workspace.mount({
        container: harness.doc.createElement("div"),
        launchParams: { systemFile: makeOrphanGrant("aborted-img-mount") },
        restoredState: null,
        signal: aborted.signal,
        windowId: "win-img-aborted",
        windowShell: harness.createWindowShell().api,
    });
    workspace.dispose();
    workspace.openSystemFile({
        systemFile: makeOrphanGrant("disposed-img-workspace"),
        windowId: "win-img-hidden-vis",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedGrants, [
        "missing-img-pane",
        "aborted-img-mount",
        "disposed-img-workspace",
    ]);

    // 4. ResizeObserver on dom.stage recomputes rotated 90-degree fit dimensions and disconnects on dispose.
    let resizeCallback = null;
    let observedTarget = null;
    let disconnected = false;
    class FakeResizeObserver {
        constructor(callback) {
            resizeCallback = callback;
        }
        disconnect() {
            disconnected = true;
        }
        observe(target) {
            observedTarget = target;
        }
    }
    const resizeHost = harness.doc.createElement("div");
    const viewport = createImageViewportController({
        container: resizeHost,
        documentObject: harness.doc,
        file: makeImageEntry("assets/sync.png", 1024),
        globalObject: { ResizeObserver: FakeResizeObserver, document: harness.doc },
        preferences: normalizeImagePreferences({
            default_backdrop: "theme",
            default_fit_mode: "fit",
            pixelated_rendering: false,
        }),
        transport: harness.context.transport,
    });
    const stage = resizeHost.querySelector(".image-viewer-stage");
    const canvas = resizeHost.querySelector(".image-viewer-canvas");
    const resizeImg = resizeHost.querySelector("img.image-viewer-img");
    assert.ok(observedTarget === stage, "ResizeObserver must observe dom.stage");

    stage.clientWidth = 432;
    stage.clientHeight = 432;
    resizeImg.naturalWidth = 1000;
    resizeImg.naturalHeight = 500;
    resizeImg.dispatchEvent({ type: "load" });
    resizeHost.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(canvas.style.width, "200px");
    assert.equal(canvas.style.height, "400px");

    stage.clientWidth = 232;
    stage.clientHeight = 232;
    resizeCallback();
    assert.equal(canvas.style.width, "100px", "ResizeObserver must recompute rotated fit width");
    assert.equal(canvas.style.height, "200px", "ResizeObserver must recompute rotated fit height");

    viewport.dispose();
    assert.equal(disconnected, true, "dispose must disconnect stage ResizeObserver");
});

test("app-images dogfoods observeTileVisibility, createDisposableScope, config.watch, shell.watchVault, and files.createMediaUrlPool", async (t) => {
    const harness = createFakeImagesShellHarness([
        makeImageEntry("assets/dogfood.png", 4096, 1000),
    ]);
    const createdBlobs = [];
    const revokedBlobs = [];
    harness.context.globalObject.URL = {
        createObjectURL(blob) {
            const url = `blob:dogfood-img-${createdBlobs.length + 1}`;
            createdBlobs.push({ blob, url });
            return url;
        },
        revokeObjectURL(url) {
            revokedBlobs.push(url);
        },
    };

    let scopeCreateCalls = 0;
    let visibilityObserveCalls = 0;
    let configWatchCalls = 0;
    let vaultWatchCalls = 0;
    let mediaPoolCreateCalls = 0;

    harness.context.ui = Object.freeze({
        ...STRATOMICON_UI,
        dom: Object.freeze({
            ...STRATOMICON_UI.dom,
            createDisposableScope(parentSignal) {
                scopeCreateCalls += 1;
                return STRATOMICON_UI.dom.createDisposableScope(parentSignal);
            },
            observeTileVisibility(target, options) {
                visibilityObserveCalls += 1;
                return STRATOMICON_UI.dom.observeTileVisibility(target, options);
            },
        }),
    });
    harness.context.settings.watch = (callback, watchOptions = null) => {
        configWatchCalls += 1;
        return createPluginSettingsWatcher({
            callback,
            getEntries: () => harness.context.settings.getAll(),
            getVaultEpoch: () => harness.context.shell.getVaultEpoch(),
            lifecycleSignal: harness.context.signal,
            makeError: (_code, message) => new Error(message),
            onShellEvent: (topic, handler) => harness.context.shell.on(topic, handler),
            options: watchOptions,
            plugin: { id: "app-images", origin: "core", permissions: ["settings:read"] },
        });
    };
    harness.context.shell.watchVault = (optionsOrCallback, maybeCallback) => {
        vaultWatchCalls += 1;
        return createPluginVaultWatcher({
            getVaultEpoch: () => harness.context.shell.getVaultEpoch(),
            lifecycleSignal: harness.context.signal,
            maybeCallback,
            onShellEvent: (topic, handler) => harness.context.shell.on(topic, handler),
            optionsOrCallback,
        });
    };
    harness.context.files = {
        createMediaUrlPool(poolOptions) {
            mediaPoolCreateCalls += 1;
            return createPluginMediaUrlPool({
                globalObject: harness.context.globalObject,
                lifecycleSignal: harness.context.signal,
                poolOptions,
                readVaultFileBase64: (path) => harness.context.transport.readVaultFileBase64(path),
                resolveVaultFileUrl: (path) => harness.context.transport.resolveVaultFileUrl(path),
            });
        },
    };

    const activation = await activateAppImages(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    assert.equal(configWatchCalls, 1, "activate must subscribe via context.settings.watch");
    assert.equal(vaultWatchCalls, 1, "activate must subscribe via context.shell.watchVault");
    assert.ok(scopeCreateCalls >= 1, "activate must allocate a disposable scope via context.ui.dom");

    // Settings mount also uses context.ui.dom.createDisposableScope and syncs reactively via config.watch.
    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());

    const paneContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmountPane = harness.getRegisteredWindowType().mount({
        container: paneContainer,
        launchParams: { relativePath: "assets/dogfood.png" },
        restoredState: null,
        windowId: "win-img-dogfood",
        windowShell: winShell.api,
    });
    t.after(() => unmountPane());
    await flushMicrotasks();

    assert.equal(visibilityObserveCalls, 1, "viewer pane must register observeTileVisibility");
    assert.equal(mediaPoolCreateCalls, 1, "viewer loader must create a managed media URL pool");

    // External settings change propagates via context.settings.watch to both viewport and Settings UI.
    harness.configStore.default_backdrop = "dark";
    harness.emitShellEvent("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["default_backdrop"],
            scope: { kind: "plugin", name: "app-images" },
            type: "settings_changed",
        },
        seq: 1,
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(
        paneContainer.querySelector(".image-viewer-stage")?.dataset?.backdrop,
        "dark",
        "settings.watch must propagate backdrop preference to open viewer"
    );
    assert.equal(
        settingsContainer.querySelector("#settings-images-default-backdrop")?.value,
        "dark",
        "settings.watch must sync open Settings -> Images control"
    );

    // watchVault handles move + sync cache bust while filtering out non-image changes.
    harness.vaultFiles[0] = makeImageEntry("assets/dogfood-moved.png", 4096, 2000);
    harness.emitShellEvent("core:file:moved", {
        event: {
            newRelativePath: "assets/dogfood-moved.png",
            oldRelativePath: "assets/dogfood.png",
            type: "vault_file_moved",
        },
        seq: 2,
        vaultEpoch: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(winShell.meta.title, "dogfood-moved.png");

    const img = paneContainer.querySelector("img.image-viewer-img");
    assert.ok(img !== null);
    const srcBeforeSync = img.src;
    harness.emitShellEvent("core:sync:completed", {
        event: { type: "sync_completed" },
        seq: 3,
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.ok(
        img.src.includes("?v=") && img.src !== srcBeforeSync,
        "watchVault full batch must cache-bust active viewer image"
    );

    // Direct URL failure delegates Blob fallback and trimPluginMemory revocation to createMediaUrlPool.
    img.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(img.src, "blob:dogfood-img-1");
    trimPluginMemory();
    assert.deepEqual(revokedBlobs, ["blob:dogfood-img-1"]);
    assert.equal(img.getAttribute("src"), null);

    // observeTileVisibility trims hidden tile after custom grace delay and restores on visible.
    const workspace = createImageViewerWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({
            defaultBackdrop: "theme",
            defaultFitMode: "fit",
            pixelatedRendering: false,
        }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());
    const hiddenContainer = harness.doc.createElement("div");
    const unmountHidden = workspace.mount({
        container: hiddenContainer,
        launchParams: { relativePath: "assets/dogfood-moved.png" },
        restoredState: null,
        windowId: "win-img-dogfood-vis",
        windowShell: harness.createWindowShell().api,
    });
    t.after(() => unmountHidden());
    await flushMicrotasks();

    const hiddenImg = hiddenContainer.querySelector("img.image-viewer-img");
    assert.ok(hiddenImg !== null);
    hiddenContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(hiddenImg.getAttribute("src"), null, "observeTileVisibility must trim hidden tile");

    hiddenContainer.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(
        hiddenImg.src,
        "stratomicon-plugin://localhost/vault/assets/dogfood-moved.png",
        "observeTileVisibility must restore visible tile"
    );
});

test("video model helpers, clipboard allVideos hint, and device-local video preferences normalize cleanly", () => {
    assert.equal(APP_IMAGES_VIDEO_BLOCK_DIRECTIVE, "app-images::video");
    assert.equal(VIDEO_EXTENSIONS.has(".mp4"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".webm"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".mov"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".m4v"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".ogv"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".mkv"), true);
    assert.equal(MEDIA_EXTENSIONS.has(".mp4"), true);
    assert.equal(MEDIA_EXTENSIONS.has(".png"), true);

    assert.equal(getMediaKind("clips/demo.MP4"), "video");
    assert.equal(getMediaKind("assets/photo.png"), "image");
    assert.equal(getMediaKind("unknown-grant", "video/webm"), "video");
    assert.equal(mimeTypeForImagePath("clips/demo.mp4"), "video/mp4");
    assert.equal(mimeTypeForImagePath("clips/demo.mkv"), "video/x-matroska");

    assert.equal(isSafeVaultVideoPath("clips/demo.mp4"), true);
    assert.equal(isSafeVaultVideoPath("assets/photo.png"), false);
    assert.equal(isSafeVaultVideoPath("../escape.mp4"), false);
    assert.equal(isSafeVaultMediaPath("clips/demo.webm"), true);
    assert.equal(isSafeVaultMediaPath("assets/photo.jpg"), true);

    assert.equal(formatDuration(0), "");
    assert.equal(formatDuration(42), "0:42");
    assert.equal(formatDuration(125), "2:05");
    assert.equal(formatDuration(3665), "1:01:05");
    assert.equal(formatVideoDimensionsSummary(1920, 1080, 95), "1920 × 1080 · 16:9 · 1:35");

    const normalizedPrefs = normalizeImagePreferences({
        video_autoplay: true,
        video_loop: true,
        video_muted: true,
    });
    assert.equal(normalizedPrefs.videoAutoplay, true);
    assert.equal(normalizedPrefs.videoLoop, true);
    assert.equal(normalizedPrefs.videoMuted, true);

    const mixedFiles = [
        makeImageEntry("media/01-photo.png"),
        {
            entityDirective: null,
            entityId: null,
            fileName: "02-clip.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 2000,
            relativePath: "media/02-clip.mp4",
            sizeBytes: 8192,
        },
        {
            entityDirective: null,
            entityId: null,
            fileName: "02-clip.mp4.xmp",
            isHidden: false,
            isNom: false,
            isSidecar: true,
            mimeType: "application/rdf+xml",
            modifiedAtMs: 2000,
            relativePath: "media/02-clip.mp4.xmp",
            sizeBytes: 512,
        },
    ];
    assert.deepEqual(
        collectVaultMediaFiles(mixedFiles).map((entry) => entry.relativePath),
        ["media/01-photo.png", "media/02-clip.mp4"]
    );
    assert.deepEqual(
        collectVaultVideoFiles(mixedFiles).map((entry) => entry.relativePath),
        ["media/02-clip.mp4"]
    );

    const videoClip = VaultFilesClipboardData.fromRaw([
        { isDir: false, mimeType: "video/mp4", name: "demo.mp4", relativePath: "clips/demo.mp4" },
    ]);
    assert.equal(videoClip?.toHints().allVideos, true);
    assert.equal(videoClip?.toHints().allImages, false);
});

test("video_source_loader streams direct URLs, skips Blob fallback on decode errors or >32 MiB files, and restores timestamp after trim", async (t) => {
    const doc = createMockDocument();
    const videoEl = doc.createElement("video");
    let pauseCount = 0;
    let loadCount = 0;
    videoEl.pause = () => {
        pauseCount += 1;
        videoEl.paused = true;
    };
    videoEl.load = () => {
        loadCount += 1;
    };
    videoEl.currentTime = 0;
    videoEl.duration = 95;
    videoEl.videoWidth = 1920;
    videoEl.videoHeight = 1080;

    let base64Reads = 0;
    let loadedMetrics = null;
    const errors = [];
    const loader = createManagedVideoLoader({
        globalObject: { Blob, URL, atob: globalThis.atob, document: doc },
        onError: (msg) => errors.push(msg),
        onLoaded: (metrics) => {
            loadedMetrics = metrics;
        },
        transport: {
            async readVaultFileBase64() {
                base64Reads += 1;
                return { bytesBase64: PNG_HEADER_BASE64, mimeType: "video/mp4" };
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: videoEl,
    });
    t.after(() => loader.dispose());

    loader.load({ kind: "vault", relativePath: "clips/demo.mp4", sizeBytes: 50 * 1024 * 1024 });
    assert.equal(videoEl.src, "stratomicon-plugin://localhost/vault/clips/demo.mp4");
    assert.equal(loadCount, 1);

    videoEl.dispatchEvent({ type: "loadedmetadata" });
    assert.deepEqual(loadedMetrics, {
        durationSeconds: 95,
        naturalHeight: 1080,
        naturalWidth: 1920,
    });

    // Trim saves currentTime, pauses, clears src, and calls load() to release decoder buffers.
    videoEl.currentTime = 37.5;
    loader.trimMemory();
    assert.equal(pauseCount, 1);
    assert.equal(videoEl.getAttribute("src"), null);

    // Restoring reloads direct URL and seeks back to saved timestamp on loadedmetadata.
    loader.restoreIfTrimmed();
    assert.equal(videoEl.src, "stratomicon-plugin://localhost/vault/clips/demo.mp4");
    videoEl.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(videoEl.currentTime, 37.5);

    // Oversized (> 32 MiB) video codec error must NOT read Base64 fallback.
    videoEl.error = { code: 4 };
    videoEl.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(base64Reads, 0, "oversized video error must not trigger Base64 fallback");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].includes("Open externally"), true);
});

test("app-images viewer switches seamlessly between images and videos, pauses on hide, edits Settings -> Images video prefs, and renders app-images::video block", async (t) => {
    const mediaEntries = [
        makeImageEntry("media/01-photo.png", 2048, 1000),
        {
            createdAtMs: 2000,
            entityDirective: null,
            entityId: null,
            fileName: "02-clip.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 2000,
            relativePath: "media/02-clip.mp4",
            sizeBytes: 65_536,
        },
    ];
    const harness = createFakeImagesShellHarness(mediaEntries);
    const registeredClipboardActions = new Map();
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredClipboardActions.set(spec.id, spec);
            return () => registeredClipboardActions.delete(spec.id);
        },
    };
    const pluginHandle = await activateAppImages(harness.context);
    t.after(() => pluginHandle.dispose());

    // 1. Settings -> Images exposes video autoplay/loop/muted checkboxes.
    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());
    const loopCheckbox = settingsContainer.querySelector("#settings-images-video-loop");
    assert.equal(loopCheckbox !== null, true);
    loopCheckbox.checked = true;
    loopCheckbox.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(harness.configStore.video_loop, true);

    // 2. Opening a video mounts video viewport, switches cleanly to image sibling and back.
    const paneContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmountPane = harness.getRegisteredWindowType().mount({
        container: paneContainer,
        launchParams: { relativePath: "media/02-clip.mp4" },
        restoredState: null,
        windowId: "win-media-1",
        windowShell: winShell.api,
    });
    t.after(() => unmountPane());
    await flushMicrotasks();

    assert.equal(winShell.meta.title, "02-clip.mp4");
    assert.equal(winShell.meta.badge, "MP4");
    const videoEl = paneContainer.querySelector("video.video-viewer-video");
    assert.equal(videoEl !== null, true, "video file must mount <video> viewport");
    assert.equal(videoEl.loop, true, "video viewport must inherit video_loop setting");

    // Playing then hiding the tile immediately pauses playback.
    let pausedOnHide = false;
    videoEl.paused = false;
    videoEl.pause = () => {
        pausedOnHide = true;
        videoEl.paused = true;
    };
    paneContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(pausedOnHide, true, "hidden tile must pause video playback immediately");

    // Navigating Prev switches seamlessly from video viewport to image viewport.
    const prevBtn = paneContainer.querySelector('[data-action="prev"]');
    assert.equal(prevBtn !== null && !prevBtn.disabled, true);
    prevBtn.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "01-photo.png");
    assert.equal(paneContainer.querySelector("img.image-viewer-img") !== null, true);
    assert.equal(paneContainer.querySelector("video.video-viewer-video") === null, true);

    // Navigating Next switches back to video viewport.
    const nextBtn = paneContainer.querySelector('[data-action="next"]');
    assert.equal(nextBtn !== null && !nextBtn.disabled, true);
    nextBtn.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "02-clip.mp4");
    assert.equal(paneContainer.querySelector("video.video-viewer-video") !== null, true);

    // 3. insert-video-block clipboard action inserts canonical app-images::video blocks.
    const insertVideoAction = registeredClipboardActions.get("insert-video-block");
    assert.equal(Boolean(insertVideoAction), true);
    assert.deepEqual(insertVideoAction.whenHints, { allVideos: true });
    let insertedBlocks = null;
    const pasteResult = await insertVideoAction.run(
        {
            dataByType: {
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "media/02-clip.mp4" }],
                },
            },
        },
        {
            async insertBlocks(blocks) {
                insertedBlocks = blocks;
                return true;
            },
        }
    );
    assert.equal(pasteResult.accepted, true);
    assert.equal(insertedBlocks?.[0]?.directive, "app-images::video");
    assert.equal(insertedBlocks?.[0]?.fields?.src, "media/02-clip.mp4");

    // 4. <stratomicon-video-block> renders Framed Block Card, edits AST losslessly preserving NOM-EXT-001.
    const VideoBlockCtor = harness.context.globalObject.customElements.get("stratomicon-video-block");
    assert.equal(typeof VideoBlockCtor, "function");
    const blockEl = new VideoBlockCtor();
    blockEl.ownerDocument = harness.doc;
    const blockAst = {
        children: [
            { arguments: [{ kind: "quoted", value: "media/02-clip.mp4" }], kind: "field", name: "src" },
            { arguments: [{ kind: "bare", value: "true" }], kind: "field", name: "loop" },
            { arguments: [{ kind: "quoted", value: "keep-me" }], kind: "field", name: "x_custom" },
        ],
        directive: "app-images::video",
        id: "vidBlk0001",
        kind: "block",
    };
    let chromeMode = null;
    blockEl.setPluginContext({
        nom: {
            block: blockAst,
            globalObject: harness.context.globalObject,
            isEditing: false,
            onRegisterCardChrome: (mode) => {
                chromeMode = mode;
            },
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    assert.equal(chromeMode, "framed");
    const restingVideo = blockEl.querySelector("video.video-block-video");
    assert.equal(restingVideo !== null, true);
    assert.equal(restingVideo.loop, true);
    assert.equal(restingVideo.src, "stratomicon-plugin://localhost/vault/media/02-clip.mp4");

    // Click Open in block header routes via shell.openVaultFile.
    const openBtn = blockEl.querySelector(".image-block-action-btn");
    assert.equal(openBtn?.textContent, "Open");
    openBtn.click();
    assert.equal(harness.openedVaultFiles.some((item) => item.relativePath === "media/02-clip.mp4"), true);

    // Edit mode updates fields while keeping unknown NOM-EXT-001 x_custom intact.
    blockEl.updateNomContext({
        block: blockAst,
        globalObject: harness.context.globalObject,
        isEditing: true,
        onInputBlock() {},
        onRegisterCardChrome: (mode) => {
            chromeMode = mode;
        },
        readOnly: false,
    });
    assert.equal(chromeMode, "default");
    const checkboxes = blockEl.querySelectorAll('input[type="checkbox"]');
    assert.equal(checkboxes.length, 2);
    checkboxes[1].checked = true;
    checkboxes[1].dispatchEvent({ type: "change" });
    assert.equal(
        blockAst.children.some((member) => member.name === "muted" && member.arguments[0].value === "true"),
        true
    );
    assert.equal(
        blockAst.children.some((member) => member.name === "x_custom" && member.arguments[0].value === "keep-me"),
        true
    );
    blockEl.disconnectedCallback();
});

test("video_viewport handles playback controls, shortcuts, rotation, and hides Open externally on system grants", (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    const controller = createVideoViewportController({
        container,
        documentObject: doc,
        file: {
            displayPath: "/tmp/external-clip.webm",
            fileName: "external-clip.webm",
            fileUrl: "stratomicon-plugin://localhost/system-file/token123",
            grantToken: "token123",
            mimeType: "video/webm",
            relativePath: "/tmp/external-clip.webm",
            sizeBytes: 4096,
            sourceKind: "system",
        },
        globalObject: { Blob, URL, document: doc },
    });
    t.after(() => controller.dispose());

    const openExternalBtn = container.querySelector('[data-action="open-external"]');
    assert.equal(openExternalBtn?.hidden, true, "system grant video must hide Open externally");

    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "m",
        preventDefault() {},
        target: controller.elements.shell,
        type: "keydown",
    });
    assert.equal(controller.getState().muted, true);

    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "l",
        preventDefault() {},
        target: controller.elements.shell,
        type: "keydown",
    });
    assert.equal(controller.getState().loop, true);

    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "r",
        preventDefault() {},
        target: controller.elements.shell,
        type: "keydown",
    });
    assert.equal(controller.getState().rotationDegrees, 90);
});

test("video_source_loader enforces URL scheme allowlist, >32 MiB fallback fast-fail, and per-document connected visibility restoration", async (t) => {
    const docA = createMockDocument();
    const docB = createMockDocument();
    const videoA = docA.createElement("video");
    const videoB = docB.createElement("video");
    docA.body.appendChild(videoA);
    docB.body.appendChild(videoB);

    const errors = [];
    let base64ReadCount = 0;
    const loaderA = createManagedVideoLoader({
        globalObject: { Blob, URL, document: docA },
        onError: (msg) => errors.push(msg),
        transport: {
            async readVaultFileBase64() {
                base64ReadCount += 1;
                return { bytesBase64: "", mimeType: "video/mp4" };
            },
            resolveVaultFileUrl(path) {
                if (path === "bad/xss.mp4") {
                    return "javascript:alert(1)";
                }
                if (path === "bad/proto.mp4") {
                    return "//evil.example/video.mp4";
                }
                if (path === "bad/auth.mp4") {
                    return "https://user:pass@example.com/video.mp4";
                }
                if (path === "large/no-direct.mp4") {
                    return null;
                }
                return `stratomicon-plugin://localhost/vault/${path}`;
            },
        },
        videoElement: videoA,
    });
    const loaderB = createManagedVideoLoader({
        globalObject: { Blob, URL, document: docB },
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: videoB,
    });
    t.after(() => {
        loaderA.dispose();
        loaderB.dispose();
    });

    // Unsafe direct URLs fail closed immediately without assigning video.src.
    for (const unsafeSource of [
        { fileUrl: "javascript:alert(1)", kind: "system" },
        { kind: "vault", relativePath: "bad/xss.mp4", sizeBytes: 1024 },
        { kind: "vault", relativePath: "bad/proto.mp4", sizeBytes: 1024 },
        { kind: "vault", relativePath: "bad/auth.mp4", sizeBytes: 1024 },
    ]) {
        const beforeCount = errors.length;
        loaderA.load(unsafeSource);
        assert.equal(videoA.src || "", "");
        assert.equal(errors.length, beforeCount + 1);
    }
    assert.equal(base64ReadCount, 0);

    // Oversized >32 MiB video without direct streaming URL fails fast without calling readVaultFileBase64.
    loaderA.load({ kind: "vault", relativePath: "large/no-direct.mp4", sizeBytes: 40 * 1024 * 1024 });
    assert.equal(base64ReadCount, 0);
    assert.equal(
        errors.some((message) => message.includes("32 MiB")),
        true
    );

    // Visibility restoration is strictly scoped to matching ownerDocument and connected elements.
    loaderA.load({ kind: "vault", relativePath: "media/a.mp4", sizeBytes: 1024 });
    loaderB.load({ kind: "vault", relativePath: "media/b.mp4", sizeBytes: 1024 });
    loaderA.trimMemory();
    loaderB.trimMemory();
    assert.equal(videoA.getAttribute("src"), null);
    assert.equal(videoB.getAttribute("src"), null);

    docA.visibilityState = "visible";
    docA.dispatchEvent({ type: "visibilitychange" });
    assert.equal(videoA.src, "stratomicon-plugin://localhost/vault/media/a.mp4");
    assert.equal(
        videoB.getAttribute("src"),
        null,
        "visibilitychange on docA must not restore loader owned by docB"
    );

    // Detached element never reloads on visibilitychange.
    videoB.remove();
    docB.visibilityState = "visible";
    docB.dispatchEvent({ type: "visibilitychange" });
    assert.equal(videoB.getAttribute("src"), null, "detached video must not reload on visibilitychange");
});

test("video_viewport gates autoplay to fresh visible loads and rejects traversal paths in insert-video-block", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    let visible = false;
    let playCount = 0;
    const controller = createVideoViewportController({
        canRestore: () => visible,
        container,
        documentObject: doc,
        file: {
            fileName: "demo.mp4",
            mimeType: "video/mp4",
            relativePath: "media/demo.mp4",
            sizeBytes: 4096,
        },
        globalObject: { Blob, URL, document: doc },
        preferences: { videoAutoplay: true },
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => controller.dispose());

    controller.elements.video.paused = true;
    controller.elements.video.play = () => {
        playCount += 1;
        controller.elements.video.paused = false;
        return Promise.resolve();
    };

    // While hidden, loadedmetadata must not start audio playback.
    controller.elements.video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(playCount, 0, "hidden video tile must not autoplay");

    // Trimming and restoring while visible must not unexpectedly restart playback.
    visible = true;
    controller.trimMemory();
    controller.restoreIfTrimmed();
    controller.elements.video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(playCount, 0, "restoreIfTrimmed must not trigger fresh autoplay");

    // Fresh visible load triggers explicit play once.
    controller.loadFile({
        fileName: "demo2.mp4",
        mimeType: "video/mp4",
        relativePath: "media/demo2.mp4",
        sizeBytes: 4096,
    });
    controller.elements.video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(playCount, 1, "fresh visible load with videoAutoplay must call play()");

    // insert-video-block rejects unsafe traversal paths from clipboard payloads.
    const registeredActions = new Map();
    const harness = createFakeImagesShellHarness([]);
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredActions.set(spec.id, spec);
            return () => registeredActions.delete(spec.id);
        },
    };
    const handle = await activateAppImages(harness.context);
    t.after(() => handle.dispose());
    const insertVideo = registeredActions.get("insert-video-block");
    let insertedCount = 0;
    const rejected = await insertVideo.run(
        {
            dataByType: {
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "../escape.mp4" }],
                },
            },
        },
        {
            insertBlocks() {
                insertedCount += 1;
                return true;
            },
        }
    );
    assert.equal(rejected.accepted, false);
    assert.equal(insertedCount, 0);
});
