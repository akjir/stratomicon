// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Comprehensive unit and integration tests for Stratomicon's optional Core `app-media` plugin:
 * - Pure model helpers (formats, binary byte sizing, aspect ratio, zoom steps, strict base64, paths)
 * - Embedded `<stratomicon-media-viewer>` `file_handler` fallback (safe `<img>`/`<video>`, zoom/pan/
 *   rotate/flip/4 backdrops/pixelated/shortcuts/sibling nav, `Open in window`, `transport.openFileExternally`,
 *   `bytesBase64` Blob fallback, and `trimPluginMemory` + `visibilitychange` restoration)
 * - Multi-window `app-media:viewer` Tile Window (`windowMode: "multi"`, `placement: "none"`,
 *   `ribbonVisible: false`, no `findWindowForVaultFile` dedup, `onOpenVaultFile`, sibling nav,
 *   reactive move/change/delete, per-window `context.state`, and viewer-only `Settings -> Media`)
 * - `.nom` `app-media::image` (`<stratomicon-image-block>`) and `app-media::video`
 *   (`<stratomicon-video-block>`) `block_handler` components (Canonical Framed Block Card, resting
 *   `Open` via `shell.openVaultFile`, existing-vault pickers without inline import, missing-file
 *   error, `NOM-LEX-001` guards, and lossless `NOM-EXT-001` unknown-field preservation)
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createPluginLogApi } from "../../frontend/plugin-host/helpers.js";
import { VaultFilesClipboardData } from "../../frontend/shared/clipboard_model.js";
import { createPluginSettingsWatcher } from "../../frontend/shared/plugin_config_watch.js";
import { createPluginMediaUrlPool } from "../../frontend/shared/plugin_media_urls.js";
import { createPluginVaultWatcher } from "../../frontend/shared/plugin_vault_watch.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    APP_MEDIA_AUDIO_BLOCK_DIRECTIVE,
    APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
    APP_MEDIA_SETTINGS_SECTION_ID,
    APP_MEDIA_VIDEO_BLOCK_DIRECTIVE,
    APP_MEDIA_VIEWER_WINDOW_TYPE_ID,
    AUDIO_EXTENSIONS,
    MEDIA_EXTENSIONS,
    StratomiconMediaViewer,
    VIDEO_EXTENSIONS,
    activate as activateAppMedia,
    disposePluginRuntime,
    formatByteSize,
    registerNomComponents,
    trimPluginMemory,
} from "../../plugins/core/app-media/ui/app-media.js";
import { createManagedAudioLoader } from "../../plugins/core/app-media/ui/audio_source_loader.js";
import { createAudioViewportController } from "../../plugins/core/app-media/ui/audio_viewport.js";
import { createManagedImageLoader } from "../../plugins/core/app-media/ui/image_source_loader.js";
import { createImageViewportController } from "../../plugins/core/app-media/ui/image_viewport.js";
import {
    formatContainerDisplayLabel,
    formatStreamLoadErrorMessage,
} from "../../plugins/core/app-media/ui/media_error_messages.js";
import { renderMediaInspectorDrawer } from "../../plugins/core/app-media/ui/media_inspector_drawer.js";
import { createMediaMetaBarController } from "../../plugins/core/app-media/ui/media_meta_bar.js";
import {
    MAX_COMPANION_SUBTITLE_TRACKS,
    MAX_MEDIA_CANVAS_DIMENSION,
    MAX_MEDIA_CANVAS_PIXELS,
    canUseAnonymousCrossOriginForVideoUrl,
    clampCanvasExportDimensions,
    isSafeLocalMediaUrl,
    isSafeRasterArtworkMime,
    isWithinBase64ByteCap,
    resolveSafeMediaBlobMime,
} from "../../plugins/core/app-media/ui/media_security.js";
import {
    buildCompanionSubtitleTracks,
    buildMediaBlockSnippet,
    buildTransformCss,
    collectVaultAudioFiles,
    collectVaultMediaFiles,
    collectVaultVideoFiles,
    decodeBase64ToBytes,
    formatAspectRatio,
    formatBitrate,
    formatDimensionsSummary,
    formatDuration,
    formatTimecode,
    formatVideoDimensionsSummary,
    getMediaKind,
    isSafeVaultAudioPath,
    isSafeVaultImagePath,
    isSafeVaultMediaPath,
    isSafeVaultVideoPath,
    isValidNomStringScalar,
    mimeTypeForMediaPath,
    normalizeMediaPreferences,
    shouldStoreResumePosition,
    stepPlaybackRate,
    stepZoomPercent,
} from "../../plugins/core/app-media/ui/media_model.js";
import { createMediaViewerWorkspaceController } from "../../plugins/core/app-media/ui/media_viewer_workspace.js";
import {
    MAX_SRT_CUES,
    MAX_SUBTITLE_FILE_BYTES,
    convertSrtToWebVtt,
    decodeSubtitleBytes,
} from "../../plugins/core/app-media/ui/srt_converter.js";
import { createManagedVideoLoader } from "../../plugins/core/app-media/ui/video_source_loader.js";
import { createVideoViewportController } from "../../plugins/core/app-media/ui/video_viewport.js";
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
    const viewer = Object.create(StratomiconMediaViewer.prototype);
    const hostEl = doc.createElement("div");
    viewer.ownerDocument = doc;
    viewer.replaceChildren = (...nodes) => hostEl.replaceChildren(...nodes);
    viewer.querySelector = (selector) => hostEl.querySelector(selector);
    viewer.querySelectorAll = (selector) => hostEl.querySelectorAll(selector);
    return { hostEl, viewer };
}

function createFakeMediaShellHarness(initialFiles) {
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
    const settingsWrites = [];
    const spawnedWindows = [];
    const externalOpens = [];
    const settingsWatchers = new Set();
    let registeredWindowType = null;
    let registeredSettingsSection = null;
    let registeredStateProvider = null;
    let stateDirtyCount = 0;
    let vaultEpoch = 1;
    let vaultOpen = true;

    const shell = {
        closeSettings() {},
        getVaultEpoch() {
            return vaultEpoch;
        },
        getVaultSnapshot() {
            return vaultOpen
                ? { fileCount: vaultFiles.length, vaultName: "Demo", vaultPath: "/vault" }
                : null;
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
                scope: { kind: "plugin", name: "app-media" },
            };
        },
        async set(key, value, options = {}) {
            const bucket = options?.bucket ?? "device";
            settingsWrites.push({ bucket, key, value });
            configStore[key] = value;
            return {
                bucket,
                bucketEntries: { ...configStore },
                effectiveEntries: { ...configStore },
                scope: { kind: "plugin", name: "app-media" },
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
                scope: { kind: "plugin", name: "app-media" },
            };
        },
        watch(callback) {
            settingsWatchers.add(callback);
            return () => settingsWatchers.delete(callback);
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
        pluginId: "app-media",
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
        emitSettingsWatch(entries = { ...configStore }) {
            for (const watcher of settingsWatchers) {
                watcher({ ...entries });
            }
        },
        emitShellEvent,
        externalOpens,
        getRegisteredSettings: () => registeredSettingsSection,
        getRegisteredStateProvider: () => registeredStateProvider,
        getRegisteredWindowType: () => registeredWindowType,
        getStateDirtyCount: () => stateDirtyCount,
        notifications,
        openedVaultFiles,
        setVaultEpoch(nextEpoch) {
            vaultEpoch = nextEpoch;
        },
        setVaultOpen(nextOpen) {
            vaultOpen = Boolean(nextOpen);
        },
        settingsWrites,
        spawnedWindows,
        vaultFiles,
    };
}

test("media_model pure helpers handle binary sizes, aspect ratios, zoom steps, strict base64, and viewer preferences", () => {
    assert.equal(APP_MEDIA_IMAGE_BLOCK_DIRECTIVE, "app-media::image");
    assert.equal(APP_MEDIA_VIEWER_WINDOW_TYPE_ID, "app-media:viewer");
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
        normalizeMediaPreferences({
            default_backdrop: "checkerboard",
            default_fit_mode: "width",
            gallery_grid_size: "large",
            import_folder: "assets/images",
            pixelated_rendering: true,
        }),
        {
            audioAutoAdvance: false,
            audioAutoplay: false,
            audioLoop: false,
            audioMuted: false,
            audioResumePosition: true,
            audioShowEmbeddedArtwork: false,
            audioShowMetadata: true,
            defaultBackdrop: "checkerboard",
            defaultFitMode: "width",
            imageShowMetadata: true,
            pixelatedRendering: true,
            videoAutoAdvance: false,
            videoAutoplay: false,
            videoExitFullscreenOnEnd: true,
            videoLoop: false,
            videoMuted: false,
            videoPauseOnBackground: false,
            videoResumePosition: true,
            videoShowMetadata: true,
        }
    );

    assert.equal(isSafeVaultImagePath("../escape.png"), false);
    assert.equal(isSafeVaultImagePath("assets/hero.png"), true);
    assert.equal(isValidNomStringScalar("bad\u0007bell"), false);
    assert.equal(isValidNomStringScalar("bad\u202ebidi"), false);
    assert.equal(isValidNomStringScalar("bad\ud800lone"), false);
    assert.equal(isValidNomStringScalar("Safe caption"), true);
});

test("stratomicon-media-viewer supports safe <img>, zoom, rotate, flip, 4 backdrops, pixelated, shortcuts, sibling nav, and transport.openFileExternally", async () => {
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
        pluginId: "app-media",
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

    const img = hostEl.querySelector("img.media-viewer-img");
    const stageEl = hostEl.querySelector(".media-viewer-stage");
    assert.ok(img, "must render strictly via <img> tag");
    assert.equal(stageEl.querySelector("svg") === null, true, "must never inject raw SVG markup into viewer stage");
    assert.equal(img.src, "stratomicon-plugin://localhost/vault/media/a.svg");

    img.naturalWidth = 800;
    img.naturalHeight = 600;
    img.dispatchEvent({ type: "load" });
    const metaBar = hostEl.querySelector(".media-viewer-meta-bar");
    assert.ok(metaBar.textContent.includes("800 × 600 · 4:3"));
    assert.ok(metaBar.textContent.includes("2.0 KiB"));

    const shellEl = hostEl.querySelector(".media-viewer-shell");
    hostEl.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(img.style.transform, "rotate(90deg)");
    shellEl.dispatchEvent({ key: "h", preventDefault() {}, type: "keydown" });
    assert.equal(img.style.transform, "rotate(90deg) scale(-1, 1)");
    hostEl.querySelector('[data-action="reset"]').click();
    assert.equal(img.style.transform, "");

    const stage = hostEl.querySelector(".media-viewer-stage");
    shellEl.dispatchEvent({ key: "b", preventDefault() {}, type: "keydown" });
    assert.equal(stage.dataset.backdrop, "checkerboard");
    assert.equal(stage.dataset.checkerboard, "true");
    shellEl.dispatchEvent({ key: "b", preventDefault() {}, type: "keydown" });
    assert.equal(stage.dataset.backdrop, "dark");
    shellEl.dispatchEvent({ key: "b", preventDefault() {}, type: "keydown" });
    assert.equal(stage.dataset.backdrop, "light");

    shellEl.dispatchEvent({ key: "p", preventDefault() {}, type: "keydown" });
    assert.equal(img.classList.contains("media-viewer-img-pixelated"), true);

    hostEl.querySelector('[data-action="next"]').click();
    await flushMicrotasks();
    assert.equal(img.src, "stratomicon-plugin://localhost/vault/media/b.webp");

    hostEl.querySelector('[data-action="more"]').click();
    const externalItem = doc.body.querySelector('[data-action="open-external"]');
    assert.equal(externalItem !== null, true);
    externalItem.click();
    await flushMicrotasks();
    assert.deepEqual(externalOpens, ["media/b.webp"]);

    abortController.abort();
    assert.equal(hostEl.children.length, 0);
    disposePluginRuntime();
});

test("stratomicon-media-viewer falls back to bytesBase64 Blob URL, trims memory, and restores on visibilitychange", async () => {
    const doc = createMockDocument();
    doc.visibilityState = "hidden";
    const { hostEl, viewer } = mountMockViewer(doc);
    doc.body.appendChild(hostEl);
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
            pluginId: "app-media",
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

        const img = hostEl.querySelector("img.media-viewer-img");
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

test("app-media registers multi-window Media viewer with no Ribbon icon, viewer-only Settings, sibling nav, and reactive file tracking", async () => {
    const harness = createFakeMediaShellHarness([
        makeImageEntry("assets/alpha.png", 8192, 2000),
        makeImageEntry("assets/beta.webp", 2048, 3000),
        makeImageEntry("diagrams/flow.svg", 1024, 4000),
    ]);
    const handle = await activateAppMedia(harness.context);

    try {
        const windowSpec = harness.getRegisteredWindowType();
        assert.equal(windowSpec.id, APP_MEDIA_VIEWER_WINDOW_TYPE_ID);
        assert.equal(windowSpec.ribbonVisible, false);
        assert.equal(typeof windowSpec.mount, "function");
        assert.equal(
            windowSpec.findWindowForVaultFile,
            undefined,
            "app-media:viewer must not register findWindowForVaultFile so every image open spawns a new window"
        );

        // Settings -> Media exposes only viewer preferences (no gallery grid size or import folder).
        const settingsSpec = harness.getRegisteredSettings();
        assert.equal(settingsSpec.id, APP_MEDIA_SETTINGS_SECTION_ID);
        const settingsContainer = harness.doc.createElement("div");
        const unmountSettings = settingsSpec.mount(settingsContainer);
        assert.ok(settingsContainer.querySelector("#settings-media-default-fit"));
        assert.ok(settingsContainer.querySelector("#settings-media-default-backdrop"));
        assert.ok(settingsContainer.querySelector("#settings-media-pixelated"));
        assert.equal(settingsContainer.querySelector("#settings-media-gallery-grid-size") === null, true);
        assert.equal(settingsContainer.querySelector("#settings-media-import-folder") === null, true);
        const backdropSelect = settingsContainer.querySelector("#settings-media-default-backdrop");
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
        assert.equal(windowContainer.querySelector('[data-action="back-to-gallery"]') === null, true);
        const img = windowContainer.querySelector("img.media-viewer-img");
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

        // Embedded <stratomicon-media-viewer> routes "Open in window" through authoritative shell.openVaultFile.
        const { hostEl: embeddedHost, viewer: embeddedViewer } = mountMockViewer(harness.doc);
        embeddedViewer.setPluginContext({
            file: { fileName: "alpha.png", relativePath: "assets/alpha.png", sizeBytes: 8192 },
            handler: { extensions: [".png"], mode: "view" },
            hasWasm: false,
            pluginId: "app-media",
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

test("stratomicon-image-block renders app-media::image card, routes Open via shell.openVaultFile, picks existing vault images without inline import, and preserves NOM-EXT-001", async () => {
    const harness = createFakeMediaShellHarness([
        makeImageEntry("assets/arch.png", 4096),
        makeImageEntry("assets/logo.webp", 2048),
    ]);
    const handle = await activateAppMedia(harness.context);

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
            directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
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
            pluginId: "app-media",
            settings: harness.context.settings,
            signal: new AbortController().signal,
            transport: harness.context.transport,
        });
        assert.equal(chromes.at(-1), "framed");
        const restingImg = element.querySelector("img.media-block-img");
        assert.equal(restingImg.src, "stratomicon-plugin://localhost/vault/assets/arch.png");
        assert.equal(element.querySelector(".media-block-caption").textContent, "Architecture");

        const openBtn = element.querySelector(".media-block-action-btn");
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
        directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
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
        pluginId: "app-media",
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
    assert.equal(element.querySelector(".media-block-error-inline").hidden, false);

    srcInput.value = "../secret.png";
    srcInput.dispatchEvent({ type: "input" });
    await new Promise((resolve) => setTimeout(resolve, 260));
    const previewImg = element.querySelector("img.media-block-img");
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
    const harness = createFakeMediaShellHarness([makeImageEntry("assets/hero.png", 1024)]);
    const handle = await activateAppMedia(harness.context);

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
        preferences: normalizeMediaPreferences({
            default_backdrop: "theme",
            default_fit_mode: "fit",
            pixelated_rendering: false,
        }),
        siblings: [makeImageEntry("assets/sprite.png", 512)],
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });

    const stage = container.querySelector(".media-viewer-stage");
    const canvas = container.querySelector(".media-viewer-canvas");
    const img = container.querySelector("img.media-viewer-img");
    const shellEl = container.querySelector(".media-viewer-shell");
    assert.ok(canvas && canvas.contains(img), "viewport must wrap <img> inside .media-viewer-canvas");

    controller.applyPreferences(
        normalizeMediaPreferences({
            default_backdrop: "dark",
            default_fit_mode: "actual",
            pixelated_rendering: true,
        })
    );
    assert.equal(stage.dataset.backdrop, "dark");
    assert.equal(img.classList.contains("media-viewer-img-pixelated"), true);

    container.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(img.style.transform, "rotate(90deg)");
    container.querySelector('[data-action="reset"]').click();
    assert.equal(img.style.transform, "");
    assert.equal(stage.dataset.backdrop, "dark");
    assert.equal(img.classList.contains("media-viewer-img-pixelated"), true);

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

test("app-media:viewer renders host-granted out-of-vault system images via <img> without listVaultFiles rejection and revokes grants on teardown", async (t) => {
    const harness = createFakeMediaShellHarness([makeImageEntry("assets/vault-only.png", 1024)]);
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
    const activation = await activateAppMedia(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const windowType = harness.getRegisteredWindowType();
    assert.equal(
        typeof windowType?.onOpenSystemFile,
        "function",
        "app-media:viewer must register onOpenSystemFile"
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

    const img = paneContainer.querySelector("img.media-viewer-img");
    const stage = paneContainer.querySelector(".media-viewer-stage");
    assert.ok(img, "system image must render through <img> even when absent from listVaultFiles()");
    assert.equal(
        stage.querySelector("svg") === null,
        true,
        "SVG system files must never inject raw <svg> DOM markup into stage"
    );
    assert.equal(
        img.src,
        `stratomicon-plugin://localhost/system-file/${svgToken}`,
        "system image must load via bounded stratomicon-plugin:// grant URL first"
    );

    paneContainer.querySelector('[data-action="more"]').click();
    const openExternalButton = harness.doc.body.querySelector('[data-action="open-external"]');
    assert.equal(
        openExternalButton === null || openExternalButton.hidden === true,
        true,
        "Open externally action must be absent or hidden for read-only host-granted system images"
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

    // Resting app-media::image block delegates to context.thumbnails with size="xl" and preserveAnimation=true.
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
                directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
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

    // Hidden Media viewer tile trims after grace delay and restores on visibility return.
    const harness = createFakeMediaShellHarness([makeImageEntry("photos/big.jpg", 2_000_000, 1000)]);
    const workspace = createMediaViewerWorkspaceController({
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

    const mountedImg = paneContainer.querySelector("img.media-viewer-img");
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
        directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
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

    const imgBefore = host.querySelector("img.media-block-img");
    assert.ok(imgBefore, "initial resting image block must render <img>");
    assert.equal(resolveUrlCalls, 1);

    // Toggling readOnly on the same resting image block must preserve the <img> node and skip reload.
    host.updateNomContext({ ...baseNom, readOnly: false });
    assert.equal(
        host.querySelector("img.media-block-img") === imgBefore,
        true,
        "Display -> Edit on resting image block must keep the exact <img> DOM node"
    );
    assert.equal(resolveUrlCalls, 1, "resting readOnly toggle must not re-fetch the image URL");

    host.updateNomContext({ ...baseNom, readOnly: true });
    assert.equal(host.querySelector("img.media-block-img") === imgBefore, true);
    assert.equal(resolveUrlCalls, 1);

    // An empty image block with no src must still update its placeholder text when readOnly toggles.
    const emptyBlock = { children: [], directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE, id: "imgBlk0002" };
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

test("app-media registers insert-image-block clipboard action for vault and OS images on nom-editor", async () => {
    const registeredActions = [];
    const harness = createFakeMediaShellHarness([makeImageEntry("assets/banner.png", 4096, 1000)]);
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredActions.push(spec);
            return () => {};
        },
    };
    const handle = await activateAppMedia(harness.context);
    try {
        assert.equal(registeredActions.length, 3);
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
        assert.equal(insertedBlocks[0].directive, APP_MEDIA_IMAGE_BLOCK_DIRECTIVE);
        assert.equal(insertedBlocks[0].fields.src, "assets/banner.png");
        assert.equal(insertedBlocks[0].fields.caption, "banner");
    } finally {
        handle.dispose();
    }
});

test("app-media:viewer navigates out-of-vault system folder siblings via Prev/Next buttons and arrow keys, stops at boundaries, and revokes superseded grants", async (t) => {
    const harness = createFakeMediaShellHarness([
        makeImageEntry("assets/vault-a.png", 1024, 1000),
        makeImageEntry("assets/vault-b.png", 2048, 2000),
    ]);
    const activation = await activateAppMedia(harness.context);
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
    const readout = navGroup?.querySelector(".media-viewer-meta");
    const img = paneContainer.querySelector("img.media-viewer-img");
    const shellEl = paneContainer.querySelector(".media-viewer-shell");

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

test("app-media revokes rejected/aborted system grants, busts cache on sync/index/resync, gates hidden visibility restore, and observes stage resize for rotated fit", async (t) => {
    const harness = createFakeMediaShellHarness([makeImageEntry("assets/sync.png", 4096, 1000)]);
    const activation = await activateAppMedia(harness.context);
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

    const img = paneContainer.querySelector("img.media-viewer-img");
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
    const workspace = createMediaViewerWorkspaceController({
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

    const hiddenImg = hiddenContainer.querySelector("img.media-viewer-img");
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
        preferences: normalizeMediaPreferences({
            default_backdrop: "theme",
            default_fit_mode: "fit",
            pixelated_rendering: false,
        }),
        transport: harness.context.transport,
    });
    const stage = resizeHost.querySelector(".media-viewer-stage");
    const canvas = resizeHost.querySelector(".media-viewer-canvas");
    const resizeImg = resizeHost.querySelector("img.media-viewer-img");
    assert.ok(observedTarget === stage, "ResizeObserver must observe dom.stage");

    stage.clientWidth = 400;
    stage.clientHeight = 400;
    resizeImg.naturalWidth = 1000;
    resizeImg.naturalHeight = 500;
    resizeImg.dispatchEvent({ type: "load" });
    resizeHost.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(canvas.style.width, "200px");
    assert.equal(canvas.style.height, "400px");

    stage.clientWidth = 200;
    stage.clientHeight = 200;
    resizeCallback();
    assert.equal(canvas.style.width, "100px", "ResizeObserver must recompute rotated fit width");
    assert.equal(canvas.style.height, "200px", "ResizeObserver must recompute rotated fit height");

    viewport.dispose();
    assert.equal(disconnected, true, "dispose must disconnect stage ResizeObserver");
});

test("app-media dogfoods observeTileVisibility, createDisposableScope, config.watch, shell.watchVault, and files.createMediaUrlPool", async (t) => {
    const harness = createFakeMediaShellHarness([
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
            plugin: { id: "app-media", origin: "core", permissions: ["settings:read"] },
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

    const activation = await activateAppMedia(harness.context);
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
            scope: { kind: "plugin", name: "app-media" },
            type: "settings_changed",
        },
        seq: 1,
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(
        paneContainer.querySelector(".media-viewer-stage")?.dataset?.backdrop,
        "dark",
        "settings.watch must propagate backdrop preference to open viewer"
    );
    assert.equal(
        settingsContainer.querySelector("#settings-media-default-backdrop")?.value,
        "dark",
        "settings.watch must sync open Settings -> Media control"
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

    const img = paneContainer.querySelector("img.media-viewer-img");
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
    const workspace = createMediaViewerWorkspaceController({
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

    const hiddenImg = hiddenContainer.querySelector("img.media-viewer-img");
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
    assert.equal(APP_MEDIA_VIDEO_BLOCK_DIRECTIVE, "app-media::video");
    assert.equal(VIDEO_EXTENSIONS.has(".mp4"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".webm"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".mov"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".m4v"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".ogv"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".mkv"), true);
    assert.equal(VIDEO_EXTENSIONS.has(".wmv"), true);
    assert.equal(MEDIA_EXTENSIONS.has(".mp4"), true);
    assert.equal(MEDIA_EXTENSIONS.has(".wmv"), true);
    assert.equal(MEDIA_EXTENSIONS.has(".png"), true);

    assert.equal(getMediaKind("clips/demo.MP4"), "video");
    assert.equal(getMediaKind("clips/legacy.WMV"), "video");
    assert.equal(getMediaKind("assets/photo.png"), "image");
    assert.equal(getMediaKind("unknown-grant", "video/webm"), "video");
    assert.equal(getMediaKind("unknown-grant", "video/x-ms-wmv"), "video");
    assert.equal(mimeTypeForMediaPath("clips/demo.mp4"), "video/mp4");
    assert.equal(mimeTypeForMediaPath("clips/demo.mkv"), "video/x-matroska");
    assert.equal(mimeTypeForMediaPath("clips/legacy.wmv"), "video/x-ms-wmv");

    assert.equal(isSafeVaultVideoPath("clips/demo.mp4"), true);
    assert.equal(isSafeVaultVideoPath("clips/legacy.wmv"), true);
    assert.equal(isSafeVaultVideoPath("assets/photo.png"), false);
    assert.equal(isSafeVaultVideoPath("../escape.mp4"), false);
    assert.equal(isSafeVaultMediaPath("clips/demo.webm"), true);
    assert.equal(isSafeVaultMediaPath("assets/photo.jpg"), true);

    assert.equal(formatDuration(0), "");
    assert.equal(formatDuration(42), "0:42");
    assert.equal(formatDuration(125), "2:05");
    assert.equal(formatDuration(3665), "1:01:05");
    assert.equal(formatVideoDimensionsSummary(1920, 1080, 95), "1920 × 1080 · 16:9 · 1:35");

    const normalizedPrefs = normalizeMediaPreferences({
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

test("app-media viewer switches seamlessly between images and videos, pauses on hide, edits Settings -> Media video prefs, and renders app-media::video block", async (t) => {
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
    const harness = createFakeMediaShellHarness(mediaEntries);
    const registeredClipboardActions = new Map();
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredClipboardActions.set(spec.id, spec);
            return () => registeredClipboardActions.delete(spec.id);
        },
    };
    const pluginHandle = await activateAppMedia(harness.context);
    t.after(() => pluginHandle.dispose());

    // 1. Settings -> Media exposes video autoplay/loop/muted/resume/auto-advance switches.
    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());
    const loopToggle = settingsContainer.querySelector("#settings-media-video-loop");
    assert.equal(loopToggle !== null, true);
    loopToggle.click();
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

    // By default video keeps playing when switching workspaces; enabling video_pause_on_background pauses it.
    let pausedOnHide = false;
    videoEl.paused = false;
    videoEl.pause = () => {
        pausedOnHide = true;
        videoEl.paused = true;
    };
    paneContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(
        pausedOnHide,
        false,
        "hidden tile must keep video playing by default unless videoPauseOnBackground is enabled"
    );

    const pauseBgToggle = settingsContainer.querySelector("#settings-media-video-pause-background");
    assert.equal(pauseBgToggle !== null, true);
    pauseBgToggle.click();
    await flushMicrotasks();
    assert.equal(harness.configStore.video_pause_on_background, true);
    paneContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(
        pausedOnHide,
        true,
        "hidden tile must pause video when videoPauseOnBackground preference is enabled"
    );

    // Navigating Prev switches seamlessly from video viewport to image viewport.
    const prevBtn = paneContainer.querySelector('[data-action="prev"]');
    assert.equal(prevBtn !== null && !prevBtn.disabled, true);
    prevBtn.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "01-photo.png");
    assert.equal(paneContainer.querySelector("img.media-viewer-img") !== null, true);
    assert.equal(paneContainer.querySelector("video.video-viewer-video") === null, true);

    // Navigating Next switches back to video viewport.
    const nextBtn = paneContainer.querySelector('[data-action="next"]');
    assert.equal(nextBtn !== null && !nextBtn.disabled, true);
    nextBtn.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "02-clip.mp4");
    assert.equal(paneContainer.querySelector("video.video-viewer-video") !== null, true);

    // 3. insert-video-block clipboard action inserts canonical app-media::video blocks.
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
    assert.equal(insertedBlocks?.[0]?.directive, "app-media::video");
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
        directive: "app-media::video",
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
    // Resting video block renders a lazy click-to-load poster facade (zero eager <video> mount).
    assert.equal(blockEl.querySelector("video.video-block-video") === null, true);
    const playFacadeBtn = blockEl.querySelector('[data-action="play-video-block"]');
    assert.equal(playFacadeBtn !== null, true);
    playFacadeBtn.click();
    const restingVideo = blockEl.querySelector("video.video-block-video");
    assert.equal(restingVideo !== null, true);
    assert.equal(restingVideo.loop, true);
    assert.equal(restingVideo.src, "stratomicon-plugin://localhost/vault/media/02-clip.mp4");

    // Click Open in block header routes via shell.openVaultFile.
    const openBtn = blockEl.querySelector(".media-block-action-btn");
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
    const switches = blockEl.querySelectorAll('button[role="switch"].skit-toggle');
    assert.equal(switches.length, 2);
    switches[1].checked = true;
    switches[1].dispatchEvent({ type: "change" });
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

    container.querySelector('[data-action="more"]').click();
    const openExternalBtn = doc.body.querySelector('[data-action="open-external"]');
    assert.equal(
        openExternalBtn === null || openExternalBtn.hidden === true,
        true,
        "system grant video must hide Open externally"
    );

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
        key: "L",
        preventDefault() {},
        shiftKey: true,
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
    const harness = createFakeMediaShellHarness([]);
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredActions.set(spec.id, spec);
            return () => registeredActions.delete(spec.id);
        },
    };
    const handle = await activateAppMedia(harness.context);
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

test("video_viewport custom upright HUD, rotation clipping fix, zoom/flip, A-B loop, frame step, timestamp copy, and canvas snapshot work cleanly", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const copiedTexts = [];
    const savedFiles = [];
    const loggedEvents = [];
    let taintedSnapshot = false;

    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
        const el = origCreateElement(tag);
        if (tag === "canvas") {
            el.getContext = () => ({ drawImage() {} });
            el.toBlob = (cb) => {
                if (taintedSnapshot) {
                    throw new Error("SecurityError: tainted canvas");
                }
                cb({
                    async arrayBuffer() {
                        return PNG_HEADER_BYTES.buffer;
                    },
                });
            };
        }
        return el;
    };

    const controller = createVideoViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "demo.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/demo.mp4",
            sizeBytes: 1_000_000,
        },
        files: {
            async createBinaryVaultFile(targetPath, base64) {
                savedFiles.push({ base64, targetPath });
                return { relativePath: targetPath };
            },
        },
        globalObject: { Blob, URL, document: doc },
        log: {
            warn(event, fields) {
                loggedEvents.push({ event, fields });
            },
        },
        shell: {
            async copyText(text) {
                copiedTexts.push(text);
                return true;
            },
            notify() {},
        },
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    const video = controller.elements.video;
    const hud = controller.elements.hud ?? container.querySelector(".video-viewer-hud");
    assert.equal(hud !== null, true, "custom upright bottom HUD must render");
    assert.equal(
        video.parentNode?.contains?.(hud) ?? false,
        false,
        "HUD must sit outside the CSS-transformed video wrapper so it stays upright on rotation"
    );

    video.duration = 120;
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    video.currentTime = 30;
    video.paused = true;
    video.dispatchEvent({ type: "loadedmetadata" });

    // Rotation 90deg disables .video-viewer-video-fit to prevent clipping.
    assert.equal(video.classList.contains("video-viewer-video-fit"), true);
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "r",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(controller.getState().rotationDegrees, 90);
    assert.equal(video.classList.contains("video-viewer-video-fit"), false);

    // Flip H + Flip V + speed ] + volume ArrowUp/Down work even when <video> holds focus.
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "h",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "v",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(controller.getState().flipHorizontal, true);
    assert.equal(controller.getState().flipVertical, true);
    assert.equal(video.style.transform, "rotate(90deg) scale(-1, -1)");

    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "]",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(controller.getState().playbackRate, 1.25);
    assert.equal(video.defaultPlaybackRate, 1.25);

    // Frame step . / , when paused.
    video.currentTime = 10;
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: ".",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(video.currentTime > 10, true);

    // A-B loop marks start & end and clamps timeupdate into [A, B].
    video.currentTime = 12;
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "a",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    video.currentTime = 20;
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "b",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(controller.getState().loopA, 12);
    assert.equal(controller.getState().loopB, 20);
    video.currentTime = 21;
    video.dispatchEvent({ type: "timeupdate" });
    assert.equal(video.currentTime, 12);

    // Copy timestamp T and PNG snapshot S (including tainted-canvas diagnostic log).
    video.currentTime = 65;
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "t",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(copiedTexts.includes("1:05"), true);

    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "s",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(savedFiles.length, 1);
    assert.equal(savedFiles[0].targetPath, "clips/demo-frame-01m05s.png");

    taintedSnapshot = true;
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "s",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(loggedEvents.some((item) => item.event === "media.snapshot_failed"), true);
    assert.equal(formatTimecode(3665), "1:01:05");
    assert.equal(formatBitrate(1_000_000, 8), "1.0 Mbps");
    assert.equal(stepPlaybackRate(1, 1), 1.25);
    assert.equal(shouldStoreResumePosition(2, 60), false);
    assert.equal(shouldStoreResumePosition(15, 60), true);
    assert.equal(shouldStoreResumePosition(58, 60), false);
});

test("video_source_loader skips futile Blob fallback when canPlayType is empty, enforces pre-pool 32 MiB cap, and saves 0s on unload", async (t) => {
    const doc = createMockDocument();
    const video = doc.createElement("video");
    doc.body.appendChild(video);
    video.canPlayType = () => "";

    let base64Calls = 0;
    let poolCalls = 0;
    const errors = [];
    const logs = [];
    const loader = createManagedVideoLoader({
        files: {
            createMediaUrlPool() {
                return {
                    async acquire() {
                        poolCalls += 1;
                        return { isBlob: false, release() {}, url: "stratomicon-plugin://localhost/vault/a.mkv" };
                    },
                    async acquireBlobFallback() {
                        poolCalls += 1;
                        return { isBlob: true, release() {}, url: "blob:never" };
                    },
                    dispose() {},
                    trimMemory() {},
                };
            },
        },
        globalObject: { Blob, URL, document: doc },
        log: {
            warn(event, fields) {
                logs.push({ event, fields });
            },
        },
        onError: (msg) => errors.push(msg),
        transport: {
            async readVaultFileBase64() {
                base64Calls += 1;
                return { bytesBase64: PNG_HEADER_BASE64, mimeType: "video/x-matroska" };
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: video,
    });
    t.after(() => loader.dispose());

    // Direct URL + MEDIA_ERR_SRC_NOT_SUPPORTED + canPlayType === "" skips futile Base64 fallback.
    loader.load("clips/unsupported.mkv", { sizeBytes: 1024 });
    video.error = { code: 4 };
    video.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(base64Calls, 0, "must skip Base64 fallback when browser cannot play MIME");
    assert.equal(errors.length, 1);
    assert.equal(
        errors[0].toLowerCase().includes(".mkv") || errors[0].includes("video/x-matroska"),
        true
    );
    assert.equal(logs.some((item) => item.event === "media.video_playback_error"), true);

    // Unload after seeking back to 0 records 0s unconditionally (never jumps back to stale timestamp).
    loader.load("clips/ok.mp4", { initialSeekSeconds: 42, sizeBytes: 1024 });
    video.duration = 120;
    video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(video.currentTime, 42);
    video.currentTime = 0;
    loader.unload();
    loader.restoreIfTrimmed();
    video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(video.currentTime, 0);

    // Pre-pool >32 MiB cap blocks acquireBlobFallback before calling pool.
    poolCalls = 0;
    video.canPlayType = () => "maybe";
    const bigLoader = createManagedVideoLoader({
        files: {
            createMediaUrlPool() {
                return {
                    async acquire() {
                        poolCalls += 1;
                        return null;
                    },
                    async acquireBlobFallback() {
                        poolCalls += 1;
                        return null;
                    },
                    dispose() {},
                    trimMemory() {},
                };
            },
        },
        globalObject: { Blob, URL, document: doc },
        log: {
            warn(event, fields) {
                logs.push({ event, fields });
            },
        },
        onError: (msg) => errors.push(msg),
        transport: { resolveVaultFileUrl: () => null },
        videoElement: video,
    });
    t.after(() => bigLoader.dispose());
    bigLoader.load("clips/huge.mp4", { sizeBytes: 40 * 1024 * 1024 });
    await flushMicrotasks();
    assert.equal(poolCalls, 0, ">32 MiB video must fail fast before calling media pool fallback");
    assert.equal(logs.some((item) => item.event === "media.video_fallback_limit"), true);
});

test("media_viewer_workspace discovers companion .vtt subtitles, resumes playback position, auto-advances, rewrites tagDetail on move, and preserves Inspector input focus", async (t) => {
    const mediaEntries = [
        makeImageEntry("clips/01-still.png", 2048, 1000),
        {
            createdAtMs: 2000,
            entityDirective: null,
            entityId: null,
            fileName: "02-talk.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 2000,
            relativePath: "clips/02-talk.mp4",
            sizeBytes: 120_000,
        },
        {
            createdAtMs: 2001,
            entityDirective: null,
            entityId: null,
            fileName: "02-talk.en.vtt",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "text/vtt",
            modifiedAtMs: 2001,
            relativePath: "clips/02-talk.en.vtt",
            sizeBytes: 512,
        },
    ];
    const tracks = buildCompanionSubtitleTracks(mediaEntries, "clips/02-talk.mp4");
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].srclang, "en");

    const harness = createFakeMediaShellHarness(mediaEntries);
    harness.configStore.video_auto_advance = true;
    harness.configStore.video_resume_position = true;
    const pluginHandle = await activateAppMedia(harness.context);
    t.after(() => pluginHandle.dispose());

    const paneContainer = harness.doc.createElement("div");
    harness.doc.body.appendChild(paneContainer);
    const winShell = harness.createWindowShell();
    const unmount = harness.getRegisteredWindowType().mount({
        container: paneContainer,
        launchParams: { relativePath: "clips/02-talk.mp4" },
        restoredState: null,
        windowId: "win-vtt-resume",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    // Sibling navigation excludes .vtt files (only 2 media siblings).
    const counterText = paneContainer.querySelector(".media-viewer-meta")?.textContent ?? "";
    assert.equal(counterText, "2 / 2");
    assert.equal(paneContainer.querySelectorAll("track").length, 1);

    // Persistent Inspector drawer preserves exact tag input DOM identity across metadata updates.
    const inspectorHost = harness.doc.createElement("div");
    renderMediaInspectorDrawer({
        container: inspectorHost,
        documentObject: harness.doc,
        durationSeconds: 45,
        fileName: "02-talk.mp4",
        isSystemFile: false,
        mimeType: "video/mp4",
        modifiedAtMs: 1_700_000_000_000,
        naturalHeight: 1080,
        naturalWidth: 1920,
        onChangeTags() {},
        pathLabel: "clips/02-talk.mp4",
        sizeBytes: 1_000_000,
        tagDetail: { relativePath: "clips/02-talk.mp4", sidecarPath: null, source: "sidecar", tags: ["Talk"] },
        ui: STRATOMICON_UI,
    });
    const tagInputBefore = inspectorHost.querySelector('[data-action="inspector-tag-input"]');
    assert.equal(tagInputBefore !== null, true);
    tagInputBefore.value = "DraftTag";
    renderMediaInspectorDrawer({
        container: inspectorHost,
        documentObject: harness.doc,
        durationSeconds: 90,
        fileName: "02-talk.mp4",
        isSystemFile: false,
        mimeType: "video/mp4",
        modifiedAtMs: 1_700_000_000_000,
        naturalHeight: 1080,
        naturalWidth: 1920,
        onChangeTags() {},
        pathLabel: "clips/02-talk.mp4",
        sizeBytes: 1_000_000,
        tagDetail: { relativePath: "clips/02-talk.mp4", sidecarPath: null, source: "sidecar", tags: ["Talk", "New"] },
        ui: STRATOMICON_UI,
    });
    const tagInputAfter = inspectorHost.querySelector('[data-action="inspector-tag-input"]');
    assert.equal(tagInputBefore === tagInputAfter, true, "Inspector must preserve live tag input node");
    assert.equal(tagInputAfter.value, "DraftTag");

    // Auto-advance moves cleanly to sibling on ended when loop is false.
    const videoEl = paneContainer.querySelector("video.video-viewer-video");
    videoEl.duration = 60;
    videoEl.currentTime = 22;
    videoEl.dispatchEvent({ type: "pause" });
    // Navigate to still image and back -> restores saved 22s position!
    paneContainer.querySelector('[data-action="prev"]').click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "01-still.png");
    paneContainer.querySelector('[data-action="next"]').click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "02-talk.mp4");
});

test("video blocks coordinate single active playback, honor start/end + trimMemory(), and image_source_loader guards detached visibilitychange", async (t) => {
    const doc = createMockDocument();
    const otherDoc = createMockDocument();
    const detachedImg = doc.createElement("img");
    const otherDocImg = otherDoc.createElement("img");
    otherDoc.body.appendChild(otherDocImg);

    let loadCountDetached = 0;
    const detachedLoader = createManagedImageLoader({
        globalObject: { Blob, URL, document: doc },
        imageElement: detachedImg,
        transport: {
            resolveVaultFileUrl(path) {
                loadCountDetached += 1;
                return `stratomicon-plugin://localhost/vault/${path}`;
            },
        },
    });
    t.after(() => detachedLoader.dispose());
    detachedLoader.load("a.png");
    assert.equal(loadCountDetached, 1);
    detachedLoader.trimMemory();
    doc.visibilityState = "visible";
    doc.dispatchEvent({ type: "visibilitychange" });
    assert.equal(loadCountDetached, 1, "detached image must not restore on visibilitychange");

    // Single-active-video coordination across two <stratomicon-video-block> elements + trimMemory().
    const harness = createFakeMediaShellHarness([]);
    const registeredActions = new Map();
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredActions.set(spec.id, spec);
            return () => registeredActions.delete(spec.id);
        },
    };
    const handle = await activateAppMedia(harness.context);
    t.after(() => handle.dispose());
    assert.equal(registeredActions.get("insert-video-block")?.icon, "video");
    const insertImg = registeredActions.get("insert-image-block");
    let imgInserted = 0;
    const badImgRes = await insertImg.run(
        {
            dataByType: {
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "../bad.png" }],
                },
            },
        },
        {
            insertBlocks() {
                imgInserted += 1;
                return true;
            },
        }
    );
    assert.equal(badImgRes.accepted, false);
    assert.equal(imgInserted, 0);

    const VideoBlockCtor = harness.context.globalObject.customElements.get("stratomicon-video-block");
    const blockA = new VideoBlockCtor();
    const blockB = new VideoBlockCtor();
    blockA.ownerDocument = harness.doc;
    blockB.ownerDocument = harness.doc;
    const makeBlockAst = (src) => ({
        children: [
            { arguments: [{ kind: "quoted", value: src }], kind: "field", name: "src" },
            { arguments: [{ kind: "bare", value: "5" }], kind: "field", name: "start" },
            { arguments: [{ kind: "bare", value: "15" }], kind: "field", name: "end" },
        ],
        directive: "app-media::video",
        id: "vidCoord01",
        kind: "block",
    });
    blockA.setPluginContext({
        nom: { block: makeBlockAst("clips/a.mp4"), globalObject: harness.context.globalObject, isEditing: false, readOnly: false },
        transport: harness.context.transport,
    });
    blockB.setPluginContext({
        nom: { block: makeBlockAst("clips/b.mp4"), globalObject: harness.context.globalObject, isEditing: false, readOnly: false },
        transport: harness.context.transport,
    });
    t.after(() => {
        blockA.disconnectedCallback();
        blockB.disconnectedCallback();
    });

    blockA.querySelector('[data-action="play-video-block"]').click();
    blockB.querySelector('[data-action="play-video-block"]').click();
    const videoA = blockA.querySelector("video.video-block-video");
    const videoB = blockB.querySelector("video.video-block-video");
    let pausedA = false;
    videoA.pause = () => {
        pausedA = true;
        videoA.paused = true;
    };
    videoB.dispatchEvent({ type: "play" });
    assert.equal(pausedA, true, "playing video block B must pause active video block A");

    // End clamp pauses video at configured end timestamp.
    videoB.currentTime = 16;
    let pausedBAtEnd = false;
    videoB.pause = () => {
        pausedBAtEnd = true;
    };
    videoB.dispatchEvent({ type: "timeupdate" });
    assert.equal(pausedBAtEnd, true, "video block must pause cleanly when reaching end field");

    blockA.trimMemory();
    assert.equal(videoA.getAttribute("src"), null);
});

test("video_viewport clears subtitles across loadFile, preserves them on reload/restoreIfTrimmed, and aborts stale snapshots silently", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const savedFiles = [];
    const loggedEvents = [];
    const notifications = [];
    let currentEpoch = 1;
    let pendingToBlobCallback = null;

    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
        const element = origCreateElement(tag);
        if (tag === "canvas") {
            element.getContext = () => ({ drawImage() {} });
            element.toBlob = (callback) => {
                pendingToBlobCallback = callback;
            };
        }
        return element;
    };

    const controller = createVideoViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "talk.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/talk.mp4",
            sizeBytes: 100_000,
        },
        files: {
            async createBinaryVaultFile(targetPath, base64) {
                savedFiles.push({ base64, targetPath });
                return { relativePath: targetPath };
            },
        },
        globalObject: { Blob, URL, document: doc },
        log: {
            warn(event, fields) {
                loggedEvents.push({ event, fields });
            },
        },
        shell: {
            getVaultEpoch: () => currentEpoch,
            notify(message, tone) {
                notifications.push({ message, tone });
            },
        },
        subtitleTracks: [
            { label: "English", relativePath: "clips/talk.en.vtt", srclang: "en" },
        ],
        transport: {
            resolveVaultFileUrl: (relativePath) => `stratomicon-plugin://localhost/vault/${relativePath}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    const video = controller.elements.video;
    assert.equal(video.querySelectorAll("track").length, 1, "initial subtitle track must mount");

    // Enable captions, trim memory, then restoreIfTrimmed -> track re-mounts cleanly.
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "c",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(controller.getState().captionsEnabled, true);
    controller.trimMemory();
    assert.equal(video.querySelectorAll("track").length, 0, "trimMemory must unmount <track> elements");
    controller.restoreIfTrimmed();
    assert.equal(video.querySelectorAll("track").length, 1, "restoreIfTrimmed must re-mount vault subtitle tracks");
    assert.equal(controller.getState().captionsEnabled, true);

    // Explicit reload() preserves subtitle tracks and captions state.
    controller.reload(99);
    assert.equal(video.querySelectorAll("track").length, 1, "reload() must preserve subtitle tracks");
    assert.equal(controller.getState().captionsEnabled, true);

    // Navigating via loadFile() to a video without subtitles clears previous tracks and disables captions.
    controller.loadFile({
        fileName: "silent.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/silent.mp4",
        sizeBytes: 50_000,
    });
    assert.equal(video.querySelectorAll("track").length, 0, "loadFile() without subtitles must clear prior tracks");
    assert.equal(controller.getState().captionsEnabled, false);

    // Snapshot interrupted by navigating to another file aborts silently with zero log or save.
    video.videoWidth = 640;
    video.videoHeight = 360;
    video.currentTime = 12;
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "s",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(typeof pendingToBlobCallback, "function");
    controller.loadFile({
        fileName: "other.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/other.mp4",
        sizeBytes: 50_000,
    });
    pendingToBlobCallback({
        async arrayBuffer() {
            return PNG_HEADER_BYTES.buffer;
        },
    });
    pendingToBlobCallback = null;
    await flushMicrotasks();
    assert.equal(savedFiles.length, 0, "stale file-switch snapshot must not write to vault");
    assert.equal(loggedEvents.length, 0, "stale file-switch snapshot must not log media.snapshot_failed");
    assert.equal(notifications.length, 0);

    // Snapshot interrupted by vaultEpoch change aborts silently with zero log or save.
    video.videoWidth = 640;
    video.videoHeight = 360;
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "s",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(typeof pendingToBlobCallback, "function");
    currentEpoch = 2;
    pendingToBlobCallback({
        async arrayBuffer() {
            return PNG_HEADER_BYTES.buffer;
        },
    });
    pendingToBlobCallback = null;
    await flushMicrotasks();
    assert.equal(savedFiles.length, 0, "stale vault-epoch snapshot must not write to vault");
    assert.equal(loggedEvents.length, 0, "stale vault-epoch snapshot must not log media.snapshot_failed");

    // Snapshot interrupted by dispose() aborts silently with zero spurious media.snapshot_failed log.
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "s",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(typeof pendingToBlobCallback, "function");
    controller.dispose();
    pendingToBlobCallback(null);
    pendingToBlobCallback = null;
    await flushMicrotasks();
    assert.equal(loggedEvents.length, 0, "disposed snapshot must never emit media.snapshot_failed");
});

test("video_block_element restores trimmed video and poster loaders when tile visibility cycles hide -> trim -> show", async (t) => {
    const harness = createFakeMediaShellHarness([]);
    const handle = await activateAppMedia(harness.context);
    t.after(() => handle.dispose());

    const VideoBlockCtor = harness.context.globalObject.customElements.get("stratomicon-video-block");
    const makeBlockAst = (src, poster = "") => ({
        children: [
            { arguments: [{ kind: "quoted", value: src }], kind: "field", name: "src" },
            ...(poster
                ? [{ arguments: [{ kind: "quoted", value: poster }], kind: "field", name: "poster" }]
                : []),
        ],
        directive: "app-media::video",
        id: "vidRestore01",
        kind: "block",
    });

    const resolvedUrls = [];
    const trackingTransport = {
        ...harness.context.transport,
        resolveVaultFileUrl(relativePath) {
            resolvedUrls.push(relativePath);
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
    };

    // 1. Resting poster facade without thumbnails.bindImage restores posterLoader on hide -> trim -> show.
    const posterBlock = new VideoBlockCtor();
    posterBlock.ownerDocument = harness.doc;
    harness.doc.body.appendChild(posterBlock);
    posterBlock.setPluginContext({
        nom: {
            block: makeBlockAst("clips/demo.mp4", "assets/poster.png"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: trackingTransport,
    });
    t.after(() => posterBlock.disconnectedCallback());

    const posterImg = posterBlock.querySelector("img.video-block-poster-img");
    assert.equal(posterImg !== null, true);
    assert.equal(
        String(posterImg.src ?? "").includes("assets/poster.png"),
        true,
        "initial poster image src must load"
    );
    assert.deepEqual(resolvedUrls, ["assets/poster.png"]);
    let posterRemoveSrcCount = 0;
    const origPosterRemoveAttr = posterImg.removeAttribute.bind(posterImg);
    posterImg.removeAttribute = (name) => {
        if (name === "src") {
            posterRemoveSrcCount += 1;
        }
        return origPosterRemoveAttr(name);
    };
    posterBlock.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(posterRemoveSrcCount, 1, "hide/trim must clear poster src");
    posterBlock.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.deepEqual(
        resolvedUrls,
        ["assets/poster.png", "assets/poster.png"],
        "show after hide/trim must restore posterLoader"
    );

    // 2. Active mounted <video> player restores video loader on hide -> trim -> show.
    posterBlock.querySelector('[data-action="play-video-block"]').click();
    const activeVideo = posterBlock.querySelector("video.video-block-video");
    assert.equal(activeVideo !== null, true);
    assert.equal(
        String(activeVideo.src ?? "").includes("clips/demo.mp4"),
        true,
        "playing block must load video src"
    );
    assert.deepEqual(resolvedUrls, ["assets/poster.png", "assets/poster.png", "clips/demo.mp4"]);
    let videoRemoveSrcCount = 0;
    const origVideoRemoveAttr = activeVideo.removeAttribute.bind(activeVideo);
    activeVideo.removeAttribute = (name) => {
        if (name === "src") {
            videoRemoveSrcCount += 1;
        }
        return origVideoRemoveAttr(name);
    };
    posterBlock.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(videoRemoveSrcCount, 1, "hide/trim must clear active video src");
    posterBlock.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.deepEqual(
        resolvedUrls,
        ["assets/poster.png", "assets/poster.png", "clips/demo.mp4", "clips/demo.mp4"],
        "show after hide/trim must restore active video loader"
    );
});

test("image_viewport copyCurrentImage guards sourceKey/vaultEpoch across awaits and zeroes canvas in finally", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    /** @type {Array<any>} */
    const createdCanvases = [];
    /** @type {((blob: any) => void) | null} */
    let pendingToBlob = null;
    /** @type {(() => void) | null} */
    let pendingClipboardResolve = null;
    let shouldThrowInDraw = false;
    let nativeClipboardWrites = 0;
    let shellClipboardWrites = 0;
    const notifications = [];
    const loggedWarnings = [];
    let currentEpoch = 1;

    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
        const element = origCreateElement(tag);
        if (tag === "canvas") {
            createdCanvases.push(element);
            element.getContext = () => ({
                drawImage() {
                    if (shouldThrowInDraw) {
                        throw Object.assign(new Error("tainted canvas"), { name: "SecurityError" });
                    }
                },
            });
            element.toBlob = (callback) => {
                pendingToBlob = callback;
            };
        }
        return element;
    };

    class FakeClipboardItem {
        constructor(items) {
            this.items = items;
        }
    }

    const globalStub = /** @type {any} */ ({
        Blob,
        ClipboardItem: FakeClipboardItem,
        URL,
        document: doc,
        navigator: {
            clipboard: {
                write() {
                    nativeClipboardWrites += 1;
                    return new Promise((resolve) => {
                        pendingClipboardResolve = resolve;
                    });
                },
            },
        },
    });

    const controller = createImageViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "first.png",
            mimeType: "image/png",
            relativePath: "photos/first.png",
            sizeBytes: 2048,
        },
        globalObject: globalStub,
        log: /** @type {any} */ ({
            warn(event, fields) {
                loggedWarnings.push({ event, fields });
            },
        }),
        shell: /** @type {any} */ ({
            clipboard: {
                async write() {
                    shellClipboardWrites += 1;
                },
            },
            getVaultEpoch: () => currentEpoch,
            notify(message, tone) {
                notifications.push({ message, tone });
            },
        }),
        transport: /** @type {any} */ ({
            resolveVaultFileUrl: (relativePath) =>
                `stratomicon-plugin://localhost/vault/${relativePath}`,
        }),
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    const imgEl = controller.elements.image;
    imgEl.naturalWidth = 1600;
    imgEl.naturalHeight = 900;

    // 1. Navigating to another image while canvas.toBlob is pending aborts cleanly and zeroes canvas.
    controller.elements.copyImageButton.dispatchEvent({ type: "click" });
    assert.equal(typeof pendingToBlob, "function");
    const firstCanvas = createdCanvases.at(-1);
    assert.equal(firstCanvas.width, 1600);
    assert.equal(firstCanvas.height, 900);

    controller.loadFile({
        fileName: "second.png",
        mimeType: "image/png",
        relativePath: "photos/second.png",
        sizeBytes: 1024,
    });
    pendingToBlob(new Blob([PNG_HEADER_BYTES], { type: "image/png" }));
    pendingToBlob = null;
    await flushMicrotasks();

    assert.equal(firstCanvas.width, 0, "canvas width must be zeroed in finally after stale toBlob");
    assert.equal(firstCanvas.height, 0, "canvas height must be zeroed in finally after stale toBlob");
    assert.equal(nativeClipboardWrites, 0, "stale file-switch copy must not write PNG to clipboard");
    assert.equal(shellClipboardWrites, 0, "stale file-switch copy must not fall back to shell clipboard");
    assert.equal(notifications.length, 0, "stale file-switch copy must not notify");

    // 2. Vault epoch change during canvas.toBlob aborts cleanly and zeroes canvas.
    imgEl.naturalWidth = 1200;
    imgEl.naturalHeight = 800;
    controller.elements.copyImageButton.dispatchEvent({ type: "click" });
    assert.equal(typeof pendingToBlob, "function");
    const secondCanvas = createdCanvases.at(-1);
    currentEpoch = 2;
    pendingToBlob(new Blob([PNG_HEADER_BYTES], { type: "image/png" }));
    pendingToBlob = null;
    await flushMicrotasks();

    assert.equal(secondCanvas.width, 0, "canvas width must be zeroed after epoch mismatch");
    assert.equal(secondCanvas.height, 0, "canvas height must be zeroed after epoch mismatch");
    assert.equal(nativeClipboardWrites, 0, "stale vault-epoch copy must not write to clipboard");
    assert.equal(shellClipboardWrites, 0);
    assert.equal(notifications.length, 0);

    // 3. drawImage error still zeroes canvas in finally before falling back to shell clipboard.
    shouldThrowInDraw = true;
    controller.elements.copyImageButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const errorCanvas = createdCanvases.at(-1);
    assert.equal(errorCanvas.width, 0, "canvas width must be zeroed in finally on drawImage failure");
    assert.equal(errorCanvas.height, 0, "canvas height must be zeroed in finally on drawImage failure");
    assert.equal(shellClipboardWrites, 1, "active image must fall back to shell clipboard on PNG error");
    assert.equal(loggedWarnings.length, 1);
    shouldThrowInDraw = false;
    notifications.length = 0;

    // 4. Disposing while navigator.clipboard.write is pending zeroes canvas promptly and suppresses notify.
    controller.elements.copyImageButton.dispatchEvent({ type: "click" });
    assert.equal(typeof pendingToBlob, "function");
    const fourthCanvas = createdCanvases.at(-1);
    pendingToBlob(new Blob([PNG_HEADER_BYTES], { type: "image/png" }));
    pendingToBlob = null;
    await flushMicrotasks();
    assert.equal(fourthCanvas.width, 0, "canvas width must be zeroed promptly after toBlob");
    assert.equal(fourthCanvas.height, 0, "canvas height must be zeroed promptly after toBlob");
    assert.equal(nativeClipboardWrites, 1);
    assert.equal(typeof pendingClipboardResolve, "function");

    controller.dispose();
    pendingClipboardResolve();
    pendingClipboardResolve = null;
    await flushMicrotasks();
    assert.equal(notifications.length, 0, "disposed copy must not emit completion toast");
});

test("video_block_element disposes active player on error and gates autoplay behind single-shot user-click flag across trim/restore", async (t) => {
    const harness = createFakeMediaShellHarness([]);
    const handle = await activateAppMedia(harness.context);
    t.after(() => handle.dispose());

    const VideoBlockCtor = harness.context.globalObject.customElements.get("stratomicon-video-block");
    const makeBlockAst = (id, src) => ({
        children: [{ arguments: [{ kind: "quoted", value: src }], kind: "field", name: "src" }],
        directive: "app-media::video",
        id,
        kind: "block",
    });

    // 1. onError disposes active video element, loader, and play-coordination subscription cleanly.
    const erroredBlock = new VideoBlockCtor();
    const siblingBlock = new VideoBlockCtor();
    erroredBlock.ownerDocument = harness.doc;
    siblingBlock.ownerDocument = harness.doc;
    harness.doc.body.appendChild(erroredBlock);
    harness.doc.body.appendChild(siblingBlock);

    erroredBlock.setPluginContext({
        nom: {
            block: makeBlockAst("vidErr0001", "clips/corrupt.mp4"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    siblingBlock.setPluginContext({
        nom: {
            block: makeBlockAst("vidSib0002", "clips/good.mp4"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    t.after(() => {
        erroredBlock.disconnectedCallback();
        siblingBlock.disconnectedCallback();
    });

    erroredBlock.querySelector('[data-action="play-video-block"]').click();
    const erroredVideo = erroredBlock.querySelector("video.video-block-video");
    assert.equal(erroredVideo !== null, true);
    let erroredPauseCallsAfterError = 0;
    erroredVideo.error = { code: 3 };
    erroredVideo.dispatchEvent({ type: "error" });

    assert.equal(
        erroredBlock.querySelector(".media-block-missing") !== null,
        true,
        "video block must render missing/error notice on playback error"
    );
    assert.equal(
        erroredVideo.getAttribute("src"),
        null,
        "onError must dispose active video loader and clear src"
    );
    erroredVideo.pause = () => {
        erroredPauseCallsAfterError += 1;
    };
    siblingBlock.querySelector('[data-action="play-video-block"]').click();
    const siblingVideo = siblingBlock.querySelector("video.video-block-video");
    siblingVideo.dispatchEvent({ type: "play" });
    assert.equal(
        erroredPauseCallsAfterError,
        0,
        "onError must detach play-coordination listener so disposed video never receives pause callbacks"
    );

    // 2. User click triggers single-shot play on load; trimMemory + restore must NOT auto-play paused video.
    const autoplayBlock = new VideoBlockCtor();
    autoplayBlock.ownerDocument = harness.doc;
    harness.doc.body.appendChild(autoplayBlock);
    autoplayBlock.setPluginContext({
        nom: {
            block: makeBlockAst("vidAuto003", "clips/demo.mp4"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    t.after(() => autoplayBlock.disconnectedCallback());

    autoplayBlock.querySelector('[data-action="play-video-block"]').click();
    const autoVideo = autoplayBlock.querySelector("video.video-block-video");
    assert.equal(autoVideo !== null, true);
    let playCallCount = 0;
    autoVideo.play = () => {
        playCallCount += 1;
        return Promise.resolve();
    };
    autoVideo.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(playCallCount, 1, "initial user-clicked load must call video.play() once");

    // Simulate user pausing, tile hidden/trimmed, then restored -> loadedmetadata must NOT call play().
    autoVideo.paused = true;
    autoplayBlock.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    autoplayBlock.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    autoVideo.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(
        playCallCount,
        1,
        "restoring a trimmed/paused video block must not auto-play on loadedmetadata"
    );

    // 3. trimMemory before initial loadedmetadata clears shouldAutoPlayOnLoad so restore stays paused.
    const earlyTrimBlock = new VideoBlockCtor();
    earlyTrimBlock.ownerDocument = harness.doc;
    harness.doc.body.appendChild(earlyTrimBlock);
    earlyTrimBlock.setPluginContext({
        nom: {
            block: makeBlockAst("vidTrim004", "clips/early.mp4"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    t.after(() => earlyTrimBlock.disconnectedCallback());

    earlyTrimBlock.querySelector('[data-action="play-video-block"]').click();
    const earlyVideo = earlyTrimBlock.querySelector("video.video-block-video");
    let earlyPlayCalls = 0;
    earlyVideo.play = () => {
        earlyPlayCalls += 1;
        return Promise.resolve();
    };
    earlyTrimBlock.trimMemory();
    earlyTrimBlock.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    earlyTrimBlock.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    earlyVideo.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(
        earlyPlayCalls,
        0,
        "trimMemory before loadedmetadata must clear shouldAutoPlayOnLoad so restore does not auto-play"
    );
});

test("audio model helpers, clipboard allAudio hint, and device-local audio preferences normalize cleanly", () => {
    assert.equal(APP_MEDIA_AUDIO_BLOCK_DIRECTIVE, "app-media::audio");
    for (const ext of [".mp3", ".wav", ".ogg", ".opus", ".flac", ".m4a", ".aac"]) {
        assert.equal(AUDIO_EXTENSIONS.has(ext), true, `expected AUDIO_EXTENSIONS to contain ${ext}`);
        assert.equal(MEDIA_EXTENSIONS.has(ext), true, `expected MEDIA_EXTENSIONS to contain ${ext}`);
    }
    assert.equal(getMediaKind("audio/song.MP3"), "audio");
    assert.equal(getMediaKind("audio/lossless.flac"), "audio");
    assert.equal(getMediaKind("unknown-grant", "audio/opus"), "audio");
    assert.equal(mimeTypeForMediaPath("audio/song.mp3"), "audio/mpeg");
    assert.equal(mimeTypeForMediaPath("audio/podcast.m4a"), "audio/mp4");
    assert.equal(mimeTypeForMediaPath("audio/voice.opus"), "audio/opus");

    assert.equal(isSafeVaultAudioPath("audio/song.mp3"), true);
    assert.equal(isSafeVaultAudioPath("clips/demo.mp4"), false);
    assert.equal(isSafeVaultAudioPath("../escape.mp3"), false);
    assert.equal(isSafeVaultMediaPath("audio/voice.opus"), true);

    const snippet = buildMediaBlockSnippet("audio/song.mp3", "My song", "aUd10BlK01");
    assert.equal(snippet.startsWith("app-media::audio aUd10BlK01 "), true);
    assert.equal(snippet.includes('src "audio/song.mp3"'), true);
    assert.equal(snippet.includes('caption "My song"'), true);

    const normalizedPrefs = normalizeMediaPreferences({
        audio_auto_advance: true,
        audio_autoplay: true,
        audio_loop: true,
        audio_muted: true,
        audio_resume_position: false,
        audio_show_embedded_artwork: true,
    });
    assert.equal(normalizedPrefs.audioAutoAdvance, true);
    assert.equal(normalizedPrefs.audioAutoplay, true);
    assert.equal(normalizedPrefs.audioLoop, true);
    assert.equal(normalizedPrefs.audioMuted, true);
    assert.equal(normalizedPrefs.audioResumePosition, false);
    assert.equal(normalizedPrefs.audioShowEmbeddedArtwork, true);

    const defaults = normalizeMediaPreferences({});
    assert.equal(defaults.audioAutoAdvance, false);
    assert.equal(defaults.audioAutoplay, false);
    assert.equal(defaults.audioLoop, false);
    assert.equal(defaults.audioMuted, false);
    assert.equal(defaults.audioResumePosition, true);
    assert.equal(defaults.audioShowEmbeddedArtwork, false);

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
            fileName: "03-track.mp3",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "audio/mpeg",
            modifiedAtMs: 3000,
            relativePath: "media/03-track.mp3",
            sizeBytes: 16_384,
        },
    ];
    assert.deepEqual(
        collectVaultMediaFiles(mixedFiles).map((entry) => entry.relativePath),
        ["media/01-photo.png", "media/02-clip.mp4", "media/03-track.mp3"]
    );
    assert.deepEqual(
        collectVaultAudioFiles(mixedFiles).map((entry) => entry.relativePath),
        ["media/03-track.mp3"]
    );

    const audioClip = VaultFilesClipboardData.fromRaw([
        { isDir: false, mimeType: "audio/mpeg", name: "track.mp3", relativePath: "media/03-track.mp3" },
    ]);
    assert.equal(audioClip?.toHints().allAudio, true);
    assert.equal(audioClip?.toHints().allVideos, false);
    assert.equal(audioClip?.toHints().allImages, false);
});

test("audio_source_loader streams direct URLs, skips Blob fallback on decode errors or >32 MiB files, and restores timestamp after trim", async (t) => {
    const doc = createMockDocument();
    const audioEl = doc.createElement("audio");
    let pauseCount = 0;
    let loadCount = 0;
    audioEl.pause = () => {
        pauseCount += 1;
        audioEl.paused = true;
    };
    audioEl.load = () => {
        loadCount += 1;
    };
    audioEl.currentTime = 0;
    audioEl.duration = 215;

    let base64Reads = 0;
    let loadedMetrics = null;
    const errors = [];
    const loggedWarnings = [];
    const loader = createManagedAudioLoader({
        audioElement: audioEl,
        globalObject: { Blob, URL, atob: globalThis.atob, document: doc },
        log: {
            warn(eventName, fields) {
                loggedWarnings.push({ eventName, fields });
            },
        },
        onError: (msg) => errors.push(msg),
        onLoaded: (metrics) => {
            loadedMetrics = metrics;
        },
        transport: {
            async readVaultFileBase64() {
                base64Reads += 1;
                return { bytesBase64: PNG_HEADER_BASE64, mimeType: "audio/mpeg" };
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => loader.dispose());

    loader.load({ kind: "vault", relativePath: "audio/podcast.mp3", sizeBytes: 40 * 1024 * 1024 });
    assert.equal(audioEl.src, "stratomicon-plugin://localhost/vault/audio/podcast.mp3");
    assert.equal(loadCount, 1);

    audioEl.dispatchEvent({ type: "loadedmetadata" });
    assert.deepEqual(loadedMetrics, {
        durationSeconds: 215,
        naturalHeight: 0,
        naturalWidth: 0,
    });

    // Trim saves currentTime, pauses, clears src, and calls load() to release decoder buffers.
    audioEl.currentTime = 84.5;
    loader.trimMemory();
    assert.equal(pauseCount, 1);
    assert.equal(audioEl.getAttribute("src"), null);

    // Restoring reloads direct URL and seeks back to saved timestamp on loadedmetadata.
    loader.restoreIfTrimmed();
    assert.equal(audioEl.src, "stratomicon-plugin://localhost/vault/audio/podcast.mp3");
    audioEl.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(audioEl.currentTime, 84.5);

    // Oversized (> 32 MiB) audio codec error must NOT read Base64 fallback.
    audioEl.error = { code: 4 };
    audioEl.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(base64Reads, 0, "oversized audio error must not trigger Base64 fallback");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].includes("Open externally"), true);
    assert.equal(
        loggedWarnings.some((entry) => entry.eventName === "media.audio_playback_error"),
        true
    );
});

test("audio_viewport provides persistent HUD, scrub drag, A-B loop, speed/volume controls, keyboard shortcuts, and auto-advance", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const copiedTexts = [];
    const navigatedPaths = [];
    const resumeUpdates = [];
    const notifications = [];

    const siblings = [
        {
            fileName: "01-intro.mp3",
            mimeType: "audio/mpeg",
            relativePath: "audio/01-intro.mp3",
            sizeBytes: 1_920_000,
        },
        {
            fileName: "02-main.flac",
            mimeType: "audio/flac",
            relativePath: "audio/02-main.flac",
            sizeBytes: 6_400_000,
        },
    ];

    const controller = createAudioViewportController({
        container,
        documentObject: doc,
        file: siblings[0],
        globalObject: { Blob, URL, atob: globalThis.atob, document: doc },
        onNavigateSibling: (nextPath) => navigatedPaths.push(nextPath),
        onPlaybackPositionUpdate: (path, time, dur) => resumeUpdates.push({ dur, path, time }),
        preferences: {
            audioAutoAdvance: true,
            audioAutoplay: false,
            audioLoop: false,
            audioMuted: false,
            audioResumePosition: true,
        },
        shell: {
            async copyText(text) {
                copiedTexts.push(text);
                return true;
            },
            notify(message, tone) {
                notifications.push({ message, tone });
            },
        },
        siblings,
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    const audioEl = controller.elements.audio;
    assert.equal(audioEl !== null, true);
    assert.equal(audioEl.controls, false, "audio viewport must use custom HUD, not native controls");
    audioEl.duration = 120;
    audioEl.currentTime = 0;
    audioEl.paused = true;
    audioEl.play = () => {
        audioEl.paused = false;
        audioEl.dispatchEvent({ type: "play" });
        return Promise.resolve();
    };
    audioEl.pause = () => {
        audioEl.paused = true;
        audioEl.dispatchEvent({ type: "pause" });
    };
    audioEl.dispatchEvent({ type: "loadedmetadata" });

    // Metadata bar displays duration, bitrate, format badge, size, and path.
    assert.equal(controller.elements.metaBar.textContent.includes("2:00"), true);
    assert.equal(controller.elements.metaBar.textContent.includes("128 kbps"), true);
    assert.equal(controller.elements.metaBar.textContent.includes("MP3"), true);

    // Space toggles play, K toggles pause.
    controller.elements.shell.dispatchEvent({ key: " ", preventDefault() {}, target: controller.elements.shell, type: "keydown" });
    assert.equal(controller.getState().playing, true);
    controller.elements.shell.dispatchEvent({ key: "k", preventDefault() {}, target: controller.elements.shell, type: "keydown" });
    assert.equal(controller.getState().playing, false);

    // Skip forward (+10s) and backward (-10s) buttons + J/L shortcuts.
    controller.elements.skipForwardButton.click();
    assert.equal(audioEl.currentTime, 10);
    controller.elements.shell.dispatchEvent({ key: "l", preventDefault() {}, target: controller.elements.shell, type: "keydown" });
    assert.equal(audioEl.currentTime, 20);
    controller.elements.skipBackButton.click();
    assert.equal(audioEl.currentTime, 10);

    // Scrub bar pointer drag seeks to 50% (60s).
    controller.elements.scrubBar.getBoundingClientRect = () => ({ left: 100, width: 200 });
    controller.elements.scrubBar.dispatchEvent({ button: 0, clientX: 200, pointerId: 1, type: "pointerdown" });
    controller.elements.scrubBar.dispatchEvent({ pointerId: 1, type: "pointerup" });
    assert.equal(audioEl.currentTime, 60);

    // A-B loop sets A at 60s, B at 80s, and wraps back to 60s when passing 80s.
    controller.elements.shell.dispatchEvent({ key: "a", preventDefault() {}, target: controller.elements.shell, type: "keydown" });
    audioEl.currentTime = 80;
    controller.elements.shell.dispatchEvent({ key: "b", preventDefault() {}, target: controller.elements.shell, type: "keydown" });
    assert.equal(controller.getState().loopA, 60);
    assert.equal(controller.getState().loopB, 80);
    audioEl.currentTime = 81;
    audioEl.dispatchEvent({ type: "timeupdate" });
    assert.equal(audioEl.currentTime, 60, "A-B loop must seek back to A when passing B");

    // Shift+A clears A-B loop; ] increases playback rate; T copies current timestamp.
    controller.elements.shell.dispatchEvent({ key: "A", preventDefault() {}, shiftKey: true, target: controller.elements.shell, type: "keydown" });
    assert.equal(controller.getState().loopA, null);
    assert.equal(controller.getState().loopB, null);
    controller.elements.shell.dispatchEvent({ key: "]", preventDefault() {}, target: controller.elements.shell, type: "keydown" });
    assert.equal(controller.getState().playbackRate, 1.25);
    controller.elements.shell.dispatchEvent({ key: "t", preventDefault() {}, target: controller.elements.shell, type: "keydown" });
    await flushMicrotasks();
    assert.equal(copiedTexts.at(-1), "1:00");

    // Ended triggers auto-advance to next sibling when non-looping.
    audioEl.dispatchEvent({ type: "ended" });
    assert.deepEqual(navigatedPaths, ["audio/02-main.flac"]);
    assert.equal(resumeUpdates.at(-1)?.time, 0);
});

test("app-media viewer switches seamlessly across image, video, and audio, edits Settings -> Media audio prefs, renders audio Inspector, and coordinates audio/video blocks", async (t) => {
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
        {
            createdAtMs: 3000,
            entityDirective: null,
            entityId: null,
            fileName: "03-song.mp3",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "audio/mpeg",
            modifiedAtMs: 3000,
            relativePath: "media/03-song.mp3",
            sizeBytes: 3_200_000,
        },
    ];
    const harness = createFakeMediaShellHarness(mediaEntries);
    const registeredClipboardActions = new Map();
    harness.context.shell.clipboard = {
        registerAction(spec) {
            registeredClipboardActions.set(spec.id, spec);
            return () => registeredClipboardActions.delete(spec.id);
        },
    };
    const pluginHandle = await activateAppMedia(harness.context);
    t.after(() => pluginHandle.dispose());

    // 1. Settings -> Media exposes audio autoplay/loop/muted/resume/auto-advance switches.
    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());
    const audioLoopToggle = settingsContainer.querySelector("#settings-media-audio-loop");
    assert.equal(audioLoopToggle !== null, true);
    audioLoopToggle.click();
    await flushMicrotasks();
    assert.equal(harness.configStore.audio_loop, true);

    // 2. Opening an audio file mounts audio viewport, pauses on hide, and switches to video/image siblings.
    const paneContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmountPane = harness.getRegisteredWindowType().mount({
        container: paneContainer,
        launchParams: { relativePath: "media/03-song.mp3" },
        restoredState: null,
        windowId: "win-media-audio-1",
        windowShell: winShell.api,
    });
    t.after(() => unmountPane());
    await flushMicrotasks();

    assert.equal(winShell.meta.title, "03-song.mp3");
    assert.equal(winShell.meta.badge, "MP3");
    const audioEl = paneContainer.querySelector("audio.audio-viewer-audio");
    assert.equal(audioEl !== null, true, "audio file must mount <audio> viewport");
    assert.equal(audioEl.loop, true, "audio viewport must inherit audio_loop setting");

    let pausedOnHide = false;
    audioEl.paused = false;
    audioEl.pause = () => {
        pausedOnHide = true;
        audioEl.paused = true;
    };
    paneContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    assert.equal(
        pausedOnHide,
        false,
        "hidden tile must keep audio playing across workspace switches"
    );

    // Inspector renders audio duration/bitrate without Dimensions and copies app-media::audio block.
    const inspectorContainer = harness.doc.createElement("div");
    renderMediaInspectorDrawer({
        container: inspectorContainer,
        documentObject: harness.doc,
        durationSeconds: 200,
        fileName: "03-song.mp3",
        isSystemFile: false,
        mimeType: "audio/mpeg",
        naturalHeight: 0,
        naturalWidth: 0,
        pathLabel: "media/03-song.mp3",
        sizeBytes: 3_200_000,
        tagDetail: {
            relativePath: "media/03-song.mp3",
            sidecarPath: "media/03-song.mp3.xmp",
            source: "sidecar",
            tags: ["Audio/Favorites"],
        },
        ui: STRATOMICON_UI,
    });
    assert.equal(inspectorContainer.textContent.includes("3:20"), true);
    assert.equal(inspectorContainer.textContent.includes("128 kbps"), true);
    assert.equal(inspectorContainer.textContent.includes("Dimensions"), false);
    assert.equal(inspectorContainer.textContent.includes("#Audio/Favorites"), true);

    // Navigating Prev switches seamlessly from audio to video viewport.
    const prevBtn = paneContainer.querySelector('[data-action="prev"]');
    assert.equal(prevBtn !== null && !prevBtn.disabled, true);
    prevBtn.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "02-clip.mp4");
    assert.equal(paneContainer.querySelector("video.video-viewer-video") !== null, true);
    assert.equal(paneContainer.querySelector("audio.audio-viewer-audio") === null, true);

    // Navigating Next switches back to audio viewport.
    const nextBtn = paneContainer.querySelector('[data-action="next"]');
    assert.equal(nextBtn !== null && !nextBtn.disabled, true);
    nextBtn.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.title, "03-song.mp3");
    assert.equal(paneContainer.querySelector("audio.audio-viewer-audio") !== null, true);

    // 3. insert-audio-block clipboard action inserts canonical app-media::audio blocks.
    const insertAudioAction = registeredClipboardActions.get("insert-audio-block");
    assert.equal(Boolean(insertAudioAction), true);
    assert.deepEqual(insertAudioAction.whenHints, { allAudio: true });
    let insertedBlocks = null;
    const pasteResult = await insertAudioAction.run(
        {
            dataByType: {
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "media/03-song.mp3" }],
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
    assert.equal(insertedBlocks?.[0]?.directive, "app-media::audio");
    assert.equal(insertedBlocks?.[0]?.fields?.src, "media/03-song.mp3");

    // 4. <stratomicon-audio-block> click-to-load facade, start/end clamp, cross-block video pause, NOM-EXT-001.
    const AudioBlockCtor = harness.context.globalObject.customElements.get("stratomicon-audio-block");
    const VideoBlockCtor = harness.context.globalObject.customElements.get("stratomicon-video-block");
    assert.equal(typeof AudioBlockCtor, "function");

    const audioBlockEl = new AudioBlockCtor();
    const videoBlockEl = new VideoBlockCtor();
    audioBlockEl.ownerDocument = harness.doc;
    videoBlockEl.ownerDocument = harness.doc;
    harness.doc.body.appendChild(audioBlockEl);
    harness.doc.body.appendChild(videoBlockEl);

    const audioAst = {
        children: [
            { arguments: [{ kind: "quoted", value: "media/03-song.mp3" }], kind: "field", name: "src" },
            { arguments: [{ kind: "bare", value: "10" }], kind: "field", name: "start" },
            { arguments: [{ kind: "bare", value: "25" }], kind: "field", name: "end" },
            { arguments: [{ kind: "bare", value: "true" }], kind: "field", name: "loop" },
            { arguments: [{ kind: "quoted", value: "keep-audio-meta" }], kind: "field", name: "x_custom" },
        ],
        directive: "app-media::audio",
        id: "audBlk0001",
        kind: "block",
    };
    let chromeMode = null;
    audioBlockEl.setPluginContext({
        nom: {
            block: audioAst,
            globalObject: harness.context.globalObject,
            isEditing: false,
            onRegisterCardChrome: (mode) => {
                chromeMode = mode;
            },
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    videoBlockEl.setPluginContext({
        nom: {
            block: {
                children: [{ arguments: [{ kind: "quoted", value: "media/02-clip.mp4" }], kind: "field", name: "src" }],
                directive: "app-media::video",
                id: "vidBlk0009",
                kind: "block",
            },
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    t.after(() => {
        audioBlockEl.disconnectedCallback();
        videoBlockEl.disconnectedCallback();
    });

    assert.equal(chromeMode, "framed");
    assert.equal(audioBlockEl.querySelector("audio.audio-block-audio") === null, true, "resting audio block must not eagerly mount <audio>");
    const playAudioBtn = audioBlockEl.querySelector('[data-action="play-audio-block"]');
    assert.equal(playAudioBtn !== null, true);

    // Start video block first, then click audio block Play -> video block must pause automatically.
    videoBlockEl.querySelector('[data-action="play-video-block"]').click();
    const activeVideo = videoBlockEl.querySelector("video.video-block-video");
    let videoPausedByAudio = false;
    activeVideo.pause = () => {
        videoPausedByAudio = true;
    };

    playAudioBtn.click();
    assert.equal(videoPausedByAudio, true, "starting audio block must pause active video block in same document");
    const mountedAudio = audioBlockEl.querySelector("audio.audio-block-audio");
    assert.equal(mountedAudio !== null, true);
    assert.equal(mountedAudio.loop, true);
    assert.equal(mountedAudio.src, "stratomicon-plugin://localhost/vault/media/03-song.mp3");

    // Start seek and looping end clamp.
    mountedAudio.duration = 120;
    mountedAudio.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(mountedAudio.currentTime, 10, "audio block must seek to start offset");
    mountedAudio.currentTime = 26;
    mountedAudio.dispatchEvent({ type: "timeupdate" });
    assert.equal(mountedAudio.currentTime, 10, "looping audio block must wrap back to start at end offset");

    // Open button routes via shell.openVaultFile.
    const openBtn = audioBlockEl.querySelector(".media-block-action-btn");
    assert.equal(openBtn?.textContent, "Open");
    openBtn.click();
    assert.equal(harness.openedVaultFiles.some((item) => item.relativePath === "media/03-song.mp3"), true);

    // Edit mode updates fields while keeping unknown NOM-EXT-001 x_custom intact.
    audioBlockEl.updateNomContext({
        block: audioAst,
        globalObject: harness.context.globalObject,
        isEditing: true,
        onInputBlock() {},
        onRegisterCardChrome: (mode) => {
            chromeMode = mode;
        },
        readOnly: false,
    });
    assert.equal(chromeMode, "default");
    const switches = audioBlockEl.querySelectorAll('button[role="switch"].skit-toggle');
    assert.equal(switches.length, 2);
    switches[1].checked = true;
    switches[1].dispatchEvent({ type: "change" });
    assert.equal(
        audioAst.children.some((member) => member.name === "muted" && member.arguments[0].value === "true"),
        true
    );
    assert.equal(
        audioAst.children.some((member) => member.name === "x_custom" && member.arguments[0].value === "keep-audio-meta"),
        true
    );
});

test("audio_block_element disposes active player on error, enforces single-shot autoplay across trim/restore, and embedded media viewer routes audio siblings", async (t) => {
    const harness = createFakeMediaShellHarness([
        makeImageEntry("media/01-photo.png", 1024, 1000),
        {
            createdAtMs: 2000,
            entityDirective: null,
            entityId: null,
            fileName: "02-track.opus",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "audio/opus",
            modifiedAtMs: 2000,
            relativePath: "media/02-track.opus",
            sizeBytes: 32_768,
        },
    ]);
    const handle = await activateAppMedia(harness.context);
    t.after(() => handle.dispose());

    const AudioBlockCtor = harness.context.globalObject.customElements.get("stratomicon-audio-block");
    const makeBlockAst = (id, src) => ({
        children: [{ arguments: [{ kind: "quoted", value: src }], kind: "field", name: "src" }],
        directive: "app-media::audio",
        id,
        kind: "block",
    });

    // 1. onError disposes active audio element, loader, and play-coordination subscription cleanly.
    const erroredBlock = new AudioBlockCtor();
    const siblingBlock = new AudioBlockCtor();
    erroredBlock.ownerDocument = harness.doc;
    siblingBlock.ownerDocument = harness.doc;
    harness.doc.body.appendChild(erroredBlock);
    harness.doc.body.appendChild(siblingBlock);

    erroredBlock.setPluginContext({
        nom: {
            block: makeBlockAst("audErr0001", "audio/corrupt.mp3"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    siblingBlock.setPluginContext({
        nom: {
            block: makeBlockAst("audSib0002", "audio/good.mp3"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    t.after(() => {
        erroredBlock.disconnectedCallback();
        siblingBlock.disconnectedCallback();
    });

    erroredBlock.querySelector('[data-action="play-audio-block"]').click();
    const erroredAudio = erroredBlock.querySelector("audio.audio-block-audio");
    assert.equal(erroredAudio !== null, true);
    let erroredPauseCallsAfterError = 0;
    erroredAudio.error = { code: 3 };
    erroredAudio.dispatchEvent({ type: "error" });

    assert.equal(
        erroredBlock.querySelector(".media-block-missing") !== null,
        true,
        "audio block must render missing/error notice on playback error"
    );
    assert.equal(
        erroredAudio.getAttribute("src"),
        null,
        "onError must dispose active audio loader and clear src"
    );
    erroredAudio.pause = () => {
        erroredPauseCallsAfterError += 1;
    };
    siblingBlock.querySelector('[data-action="play-audio-block"]').click();
    const siblingAudio = siblingBlock.querySelector("audio.audio-block-audio");
    siblingAudio.dispatchEvent({ type: "play" });
    assert.equal(
        erroredPauseCallsAfterError,
        0,
        "onError must detach play-coordination listener so disposed audio never receives pause callbacks"
    );

    // 2. trimMemory before initial loadedmetadata clears shouldAutoPlayOnLoad so restore stays paused.
    const earlyTrimBlock = new AudioBlockCtor();
    earlyTrimBlock.ownerDocument = harness.doc;
    harness.doc.body.appendChild(earlyTrimBlock);
    earlyTrimBlock.setPluginContext({
        nom: {
            block: makeBlockAst("audTrim003", "audio/early.flac"),
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    t.after(() => earlyTrimBlock.disconnectedCallback());

    earlyTrimBlock.querySelector('[data-action="play-audio-block"]').click();
    const earlyAudio = earlyTrimBlock.querySelector("audio.audio-block-audio");
    let earlyPlayCalls = 0;
    earlyAudio.play = () => {
        earlyPlayCalls += 1;
        return Promise.resolve();
    };
    earlyTrimBlock.trimMemory();
    earlyTrimBlock.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    earlyTrimBlock.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    earlyAudio.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(
        earlyPlayCalls,
        0,
        "trimMemory before loadedmetadata must clear shouldAutoPlayOnLoad so restore does not auto-play"
    );

    // 3. Embedded <stratomicon-media-viewer> mounts audio player and switches cleanly to image sibling.
    const { hostEl, viewer } = mountMockViewer(harness.doc);
    viewer.setPluginContext({
        file: {
            fileName: "02-track.opus",
            mimeType: "audio/opus",
            relativePath: "media/02-track.opus",
            sizeBytes: 32_768,
        },
        settings: harness.context.settings,
        transport: harness.context.transport,
        ui: STRATOMICON_UI,
    });
    t.after(() => viewer.disconnectedCallback());
    await flushMicrotasks();

    assert.equal(hostEl.querySelector("audio.audio-viewer-audio") !== null, true);
    const prevBtn = hostEl.querySelector('[data-action="prev"]');
    assert.equal(prevBtn !== null && !prevBtn.disabled, true);
    prevBtn.click();
    await flushMicrotasks();
    assert.equal(hostEl.querySelector("img.media-viewer-img") !== null, true);
    assert.equal(hostEl.querySelector("audio.audio-viewer-audio") === null, true);
});

test("audio_viewport natural end clears resume position without resurrection on subsequent loadFile or dispose", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const resumeUpdates = [];
    const controller = createAudioViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "01-track.mp3",
            mimeType: "audio/mpeg",
            relativePath: "audio/01-track.mp3",
            sizeBytes: 2_000_000,
        },
        globalObject: { Blob, URL, atob: globalThis.atob, document: doc },
        onPlaybackPositionUpdate: (path, time, dur) => resumeUpdates.push({ dur, path, time }),
        preferences: { audioAutoAdvance: false, audioLoop: false, audioResumePosition: true },
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    const audioEl = controller.elements.audio;
    audioEl.duration = 100;
    audioEl.currentTime = 50;
    audioEl.dispatchEvent({ type: "loadedmetadata" });
    audioEl.dispatchEvent({ type: "ended" });

    assert.equal(resumeUpdates.length, 1);
    assert.deepEqual(resumeUpdates[0], { dur: 100, path: "audio/01-track.mp3", time: 0 });

    // Loading a new file or disposing after natural end must NOT re-report stale currentTime=50.
    controller.loadFile({
        fileName: "02-next.mp3",
        mimeType: "audio/mpeg",
        relativePath: "audio/02-next.mp3",
        sizeBytes: 2_000_000,
    });
    controller.dispose();
    assert.equal(
        resumeUpdates.length,
        1,
        "loadFile and dispose after natural track end must not resurrect stale resume timestamps"
    );
});

test("video_source_loader resolves async Linux loopback media URLs safely and emits rich redacted diagnostics on playback errors", async (t) => {
    const doc = createMockDocument();
    const video = doc.createElement("video");
    doc.body.appendChild(video);
    video.canPlayType = (mime) => (mime === "video/x-matroska" ? "maybe" : "");
    video.networkState = 3;
    video.readyState = 0;

    const errors = [];
    const logs = [];
    let pendingResolve = null;
    const pendingPromise = new Promise((resolve) => {
        pendingResolve = resolve;
    });

    const loader = createManagedVideoLoader({
        globalObject: { Blob, URL, document: doc },
        log: {
            warn(event, fields, message) {
                logs.push({ event, fields, message });
            },
        },
        onError: (msg) => errors.push(msg),
        transport: {
            resolveVaultFileUrl: (relPath) => `stratomicon-plugin://localhost/vault/${relPath}`,
            resolveVaultMediaUrl: (relPath) =>
                relPath === "clips/delayed.mkv"
                    ? pendingPromise
                    : `http://127.0.0.1:45678/media/${"S".repeat(44)}/vault/${relPath}`,
        },
        videoElement: video,
    });
    t.after(() => loader.dispose());

    // 1. Stale async media URL resolution is ignored when a newer source starts first.
    loader.load("clips/delayed.mkv", { sizeBytes: 59_698_543 });
    loader.load("clips/current.mkv", { cacheBustToken: "7", sizeBytes: 59_698_543 });
    assert.equal(
        video.src,
        `http://127.0.0.1:45678/media/${"S".repeat(44)}/vault/clips/current.mkv?v=7`
    );
    pendingResolve?.(`http://127.0.0.1:45678/media/${"S".repeat(44)}/vault/clips/delayed.mkv`);
    await flushMicrotasks();
    assert.equal(
        video.src,
        `http://127.0.0.1:45678/media/${"S".repeat(44)}/vault/clips/current.mkv?v=7`,
        "stale async media URL must not overwrite newer video src"
    );

    // 2. Async system resolveMediaUrl sets loopback URL and falls back to fileUrl if null.
    const systemGrantToken = "G".repeat(44);
    const loopbackSystemUrl = `http://127.0.0.1:45678/media/${"S".repeat(44)}/system-file/${systemGrantToken}`;
    loader.load({
        displayPath: "/home/stefan/Videos/RolfKleintierZoo.mkv",
        fileName: "RolfKleintierZoo.mkv",
        fileUrl: `stratomicon-plugin://localhost/system-file/${systemGrantToken}`,
        kind: "system",
        mimeType: "video/x-matroska",
        resolveMediaUrl: () => Promise.resolve(loopbackSystemUrl),
        sizeBytes: 59_698_543,
    });
    await flushMicrotasks();
    assert.equal(video.src, loopbackSystemUrl);

    // 3. Playback error on >32 MiB video emits enriched fields + message and redacts URLs/paths
    // while keeping MIME tokens readable.
    video.error = {
        code: 4,
        message: `FormatError (video/x-matroska) loading ${loopbackSystemUrl} from /data/private/RolfKleintierZoo.mkv`,
    };
    video.dispatchEvent({ type: "error" });
    await flushMicrotasks();

    const fallbackLog = logs.find((entry) => entry.event === "media.video_fallback_limit");
    assert.equal(fallbackLog !== undefined, true, "must log media.video_fallback_limit");
    assert.equal(fallbackLog.fields.code, 4);
    assert.equal(fallbackLog.fields.codeName, "MEDIA_ERR_SRC_NOT_SUPPORTED");
    assert.equal(fallbackLog.fields.canPlayType, "maybe");
    assert.equal(fallbackLog.fields.limitBytes, 32 * 1024 * 1024);
    assert.equal(fallbackLog.fields.reason, "direct_stream_fallback_limit");
    assert.equal(fallbackLog.fields.sourceKind, "system");
    assert.equal(fallbackLog.fields.urlScheme, "http:");
    assert.equal(typeof fallbackLog.message === "string" && fallbackLog.message.length > 0, true);

    const errorLog = logs.find((entry) => entry.event === "media.video_playback_error");
    assert.equal(errorLog !== undefined, true, "must log media.video_playback_error");
    assert.equal(errorLog.fields.code, 4);
    assert.equal(errorLog.fields.codeName, "MEDIA_ERR_SRC_NOT_SUPPORTED");
    assert.equal(errorLog.fields.canPlayType, "maybe");
    assert.equal(errorLog.fields.fallbackAttempted, false);
    assert.equal(errorLog.fields.fallbackBlockedReason, "size_limit");
    assert.equal(errorLog.fields.networkState, 3);
    assert.equal(errorLog.fields.readyState, 0);
    assert.equal(errorLog.fields.sizeBytes, 59_698_543);
    assert.equal(errorLog.fields.urlScheme, "http:");
    assert.equal(errorLog.fields.usedDirectUrl, true);
    assert.equal(typeof errorLog.message === "string" && errorLog.message.includes("size_limit"), true);
    assert.equal(
        String(errorLog.fields.errorMessage ?? "").includes("video/x-matroska"),
        true,
        "native error message must keep MIME essence readable"
    );
    assert.equal(
        String(errorLog.fields.errorMessage ?? "").includes(systemGrantToken),
        false,
        "native error message must redact grant tokens and URLs"
    );
    assert.equal(
        String(errorLog.fields.errorMessage ?? "").includes("RolfKleintierZoo.mkv"),
        false,
        "native error message must redact arbitrary absolute OS paths"
    );
    assert.equal(
        String(errorLog.fields.errorMessage ?? "").includes("[redacted-url]"),
        true
    );
    assert.equal(
        String(errorLog.fields.errorMessage ?? "").includes("[redacted-path]"),
        true
    );
    assert.equal(errors.length, 1);

    // 4. Null resolveMediaUrl falls back cleanly to custom-protocol fileUrl.
    loader.load({
        displayPath: "/home/stefan/Videos/fallback.mkv",
        fileName: "fallback.mkv",
        fileUrl: `stratomicon-plugin://localhost/system-file/${systemGrantToken}`,
        kind: "system",
        mimeType: "video/x-matroska",
        resolveMediaUrl: () => Promise.resolve(null),
        sizeBytes: 1024,
    });
    await flushMicrotasks();
    assert.equal(video.src, `stratomicon-plugin://localhost/system-file/${systemGrantToken}`);
});

test("image_viewport Fit scales small and large images to fill stage across all 4 rotations and resizes, with desktop wheel zoom", async (t) => {
    const doc = createMockDocument();
    let resizeCallback = null;
    class FakeResizeObserver {
        constructor(callback) {
            resizeCallback = callback;
        }
        disconnect() {}
        observe() {}
    }

    const host = doc.createElement("div");
    const viewport = createImageViewportController({
        container: host,
        documentObject: doc,
        file: makeImageEntry("assets/small.png", 1024),
        globalObject: { ResizeObserver: FakeResizeObserver, document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({
            default_backdrop: "theme",
            default_fit_mode: "fit",
            pixelated_rendering: false,
        }),
        transport: {
            readVaultFileBase64: async () => ({
                bytesBase64: PNG_HEADER_BASE64,
                mimeType: "image/png",
                relativePath: "assets/small.png",
                sizeBytes: 1024,
            }),
            resolveVaultFileUrl: (path) => `http://127.0.0.1:4312/files/${path}`,
        },
    });
    t.after(() => viewport.dispose());

    const stage = host.querySelector(".media-viewer-stage");
    const canvas = host.querySelector(".media-viewer-canvas");
    const image = host.querySelector("img.media-viewer-img");
    const zoomReadout = host.querySelector(".media-viewer-zoom-readout");

    // 1. Small image (400x300) scales UP cleanly to fill 1200x900 stage.
    stage.clientWidth = 1200;
    stage.clientHeight = 900;
    image.naturalWidth = 400;
    image.naturalHeight = 300;
    image.dispatchEvent({ type: "load" });
    assert.equal(canvas.style.width, "1200px", "Fit must upscale small image width to fill stage");
    assert.equal(canvas.style.height, "900px", "Fit must upscale small image height to fill stage");
    assert.equal(image.style.width, "1200px");
    assert.equal(image.style.height, "900px");
    assert.equal(zoomReadout.title, "Fit to window (300%)");

    // 2. Live ResizeObserver refits unrotated (0 deg) stage cleanly without overflow.
    stage.clientWidth = 1000;
    stage.clientHeight = 900;
    resizeCallback?.();
    assert.equal(canvas.style.width, "1000px", "ResizeObserver must refit unrotated 0-degree image");
    assert.equal(canvas.style.height, "750px");

    // 3. Large image (4000x3000) scales DOWN cleanly and fills exact rotated 90-degree space.
    image.naturalWidth = 4000;
    image.naturalHeight = 3000;
    stage.clientWidth = 800;
    stage.clientHeight = 600;
    resizeCallback?.();
    assert.equal(canvas.style.width, "800px");
    assert.equal(canvas.style.height, "600px");

    host.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(canvas.style.width, "450px", "Rotated 90-degree Fit must fill exact stage height");
    assert.equal(canvas.style.height, "600px");

    // 4. 180-degree rotation also refits on resize.
    host.querySelector('[data-action="rotate-cw"]').click();
    stage.clientWidth = 600;
    stage.clientHeight = 400;
    resizeCallback?.();
    assert.equal(canvas.style.width, "533px", "180-degree Fit must refit on resize without 1px overflow");
    assert.equal(canvas.style.height, "400px");

    // 5. Dedicated workspace image viewer zooms on plain mouse wheel without Ctrl/Meta.
    let wheelPrevented = false;
    stage.dispatchEvent({
        clientX: 300,
        clientY: 200,
        ctrlKey: false,
        deltaY: -120,
        metaKey: false,
        preventDefault() {
            wheelPrevented = true;
        },
        type: "wheel",
    });
    assert.equal(wheelPrevented, true, "Workspace image viewer must zoom on plain mouse wheel");
    assert.equal(stage.getAttribute("data-zoomed"), "true");

    // 6. Double-click from zoomed returns to Fit, and double-click from upscaled Fit toggles to 100%.
    image.naturalWidth = 400;
    image.naturalHeight = 300;
    stage.clientWidth = 1200;
    stage.clientHeight = 900;
    image.dispatchEvent({ clientX: 600, clientY: 450, type: "dblclick" });
    assert.equal(stage.getAttribute("data-fit-mode"), "fit");
    image.dispatchEvent({ clientX: 600, clientY: 450, type: "dblclick" });
    assert.equal(zoomReadout.textContent, "100%", "Double-click on upscaled Fit toggles to 100%");

    // 7. Embedded lazy image viewer does NOT hijack plain wheel (requires Ctrl/Meta+Wheel).
    const embeddedHost = doc.createElement("div");
    const embeddedViewport = createImageViewportController({
        container: embeddedHost,
        documentObject: doc,
        file: makeImageEntry("assets/small.png", 1024),
        globalObject: { document: doc },
        loaderScope: "lazy",
        preferences: normalizeMediaPreferences({}),
        transport: {
            readVaultFileBase64: async () => ({
                bytesBase64: PNG_HEADER_BASE64,
                mimeType: "image/png",
                relativePath: "assets/small.png",
                sizeBytes: 1024,
            }),
            resolveVaultFileUrl: (path) => `http://127.0.0.1:4312/files/${path}`,
        },
    });
    t.after(() => embeddedViewport.dispose());
    const embeddedStage = embeddedHost.querySelector(".media-viewer-stage");
    let embeddedPlainPrevented = false;
    embeddedStage.dispatchEvent({
        ctrlKey: false,
        deltaY: -120,
        metaKey: false,
        preventDefault() {
            embeddedPlainPrevented = true;
        },
        type: "wheel",
    });
    assert.equal(
        embeddedPlainPrevented,
        false,
        "Embedded lazy image viewer must not hijack plain mouse wheel"
    );
    let embeddedCtrlPrevented = false;
    embeddedStage.dispatchEvent({
        ctrlKey: true,
        deltaY: -120,
        metaKey: false,
        preventDefault() {
            embeddedCtrlPrevented = true;
        },
        type: "wheel",
    });
    assert.equal(
        embeddedCtrlPrevented,
        true,
        "Embedded lazy image viewer must zoom on Ctrl+Wheel"
    );
});

test("app-media image, video, and audio viewports activate hover-reveal overlay UI across WindowShell presentation modes", async (t) => {
    const doc = createMockDocument();
    const makeMockWindowShell = () => {
        let mode = "normal";
        /** @type {Array<string>} */
        const history = [];
        let lastSubscribeOptions = null;
        /** @type {Set<(detail: { mode: string, previousMode: string }) => void>} */
        const listeners = new Set();
        const emit = (previousMode) => {
            for (const listener of listeners) {
                listener({ mode, previousMode });
            }
        };
        return {
            exitPresentationMode() {
                const previousMode = mode;
                mode = history.pop() ?? "normal";
                emit(previousMode);
                return mode;
            },
            getLastSubscribeOptions: () => lastSubscribeOptions,
            getPresentationMode: () => mode,
            onPresentationModeChange(callback, subscribeOptions = null) {
                lastSubscribeOptions = subscribeOptions;
                listeners.add(callback);
                return () => listeners.delete(callback);
            },
            setPresentationMode(nextMode) {
                const previousMode = mode;
                if (nextMode === "normal") {
                    history.length = 0;
                } else if (nextMode !== mode) {
                    history.push(mode);
                }
                mode = nextMode;
                emit(previousMode);
                return mode;
            },
        };
    };

    const transport = {
        readVaultFileBase64: async () => ({
            bytesBase64: PNG_HEADER_BASE64,
            mimeType: "image/png",
            relativePath: "assets/photo.png",
            sizeBytes: 1024,
        }),
        resolveVaultFileUrl: (path) => `http://127.0.0.1:4312/files/${path}`,
    };

    // 1. Image viewport switches into overlay UI on pane-full / app-fullscreen / os-fullscreen.
    const imageShell = makeMockWindowShell();
    const imageHost = doc.createElement("div");
    const imageViewport = createImageViewportController({
        container: imageHost,
        documentObject: doc,
        file: makeImageEntry("assets/photo.png", 1024),
        globalObject: { document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        transport,
        windowShell: imageShell,
    });
    t.after(() => imageViewport.dispose());

    const imageRoot = imageHost.querySelector(".media-viewer-shell");
    const imagePaneFullBtn = imageHost.querySelector('[data-action="pane-full"]');
    const imageFullscreenBtn = imageHost.querySelector('[data-action="fullscreen"]');
    assert.equal(imagePaneFullBtn.hidden, false, "WindowShell-backed viewer must show pane-full button");
    assert.equal(imageRoot.getAttribute("data-overlay-ui"), "false");

    imagePaneFullBtn.click();
    await flushMicrotasks();
    assert.equal(imageShell.getPresentationMode(), "pane-full");
    assert.equal(imageShell.getLastSubscribeOptions()?.suppressShellExitControl, true);
    assert.equal(imageRoot.getAttribute("data-overlay-ui"), "true");
    assert.equal(imageRoot.getAttribute("data-presentation-mode"), "pane-full");
    assert.equal(imageRoot.getAttribute("data-overlay-visible"), "true");

    imageFullscreenBtn.click();
    await flushMicrotasks();
    assert.equal(imageShell.getPresentationMode(), "os-fullscreen");
    assert.equal(imageRoot.getAttribute("data-overlay-ui"), "true");

    // Clicking fullscreen again exits to previous mode (`pane-full`), keeping overlay active.
    imageFullscreenBtn.click();
    await flushMicrotasks();
    assert.equal(imageShell.getPresentationMode(), "pane-full");
    assert.equal(imageRoot.getAttribute("data-overlay-ui"), "true");

    imageShell.setPresentationMode("normal");
    assert.equal(imageRoot.getAttribute("data-overlay-ui"), "false");
    assert.equal(imageRoot.getAttribute("data-presentation-mode"), "normal");

    // 2. Video viewport switches into overlay UI on WindowShell presentation modes.
    const videoShell = makeMockWindowShell();
    const videoHost = doc.createElement("div");
    const videoViewport = createVideoViewportController({
        container: videoHost,
        documentObject: doc,
        file: {
            fileName: "demo.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/demo.mp4",
            sizeBytes: 4096,
        },
        globalObject: { document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        transport,
        windowShell: videoShell,
    });
    t.after(() => videoViewport.dispose());

    const videoRoot = videoHost.querySelector(".media-viewer-shell");
    const videoPaneFullBtn = videoHost.querySelector('[data-action="pane-full"]');
    assert.equal(videoPaneFullBtn.hidden, false);
    videoPaneFullBtn.click();
    await flushMicrotasks();
    assert.equal(videoShell.getPresentationMode(), "pane-full");
    assert.equal(videoRoot.getAttribute("data-overlay-ui"), "true");
    videoShell.setPresentationMode("app-fullscreen");
    assert.equal(videoRoot.getAttribute("data-overlay-ui"), "true");
    assert.equal(videoRoot.getAttribute("data-presentation-mode"), "app-fullscreen");
    videoShell.setPresentationMode("normal");
    assert.equal(videoRoot.getAttribute("data-overlay-ui"), "false");

    // 3. Audio viewport also supports WindowShell pane-full and fullscreen overlay UI.
    const audioShell = makeMockWindowShell();
    const audioHost = doc.createElement("div");
    const audioViewport = createAudioViewportController({
        container: audioHost,
        documentObject: doc,
        file: {
            fileName: "track.mp3",
            mimeType: "audio/mpeg",
            relativePath: "audio/track.mp3",
            sizeBytes: 4096,
        },
        globalObject: { document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        transport,
        windowShell: audioShell,
    });
    t.after(() => audioViewport.dispose());

    const audioRoot = audioHost.querySelector(".media-viewer-shell");
    const audioPaneFullBtn = audioHost.querySelector('[data-action="pane-full"]');
    const audioFullscreenBtn = audioHost.querySelector('[data-action="fullscreen"]');
    assert.equal(audioPaneFullBtn.hidden, false);
    assert.equal(audioFullscreenBtn.hidden, false);
    audioFullscreenBtn.click();
    await flushMicrotasks();
    assert.equal(audioShell.getPresentationMode(), "os-fullscreen");
    assert.equal(audioRoot.getAttribute("data-overlay-ui"), "true");
    assert.equal(audioRoot.getAttribute("data-presentation-mode"), "os-fullscreen");
    audioShell.setPresentationMode("normal");
    assert.equal(audioRoot.getAttribute("data-overlay-ui"), "false");
});

test("createMediaMetaBarController handles inline subtle copy, truncated hover overlay, hysteresis, XSS safety, and epoch guards", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ callback: () => void, cancelled: boolean, delay: number, id: number }>} */
    const scheduledTimers = [];
    let nextTimerId = 1;
    const fakeGlobal = {
        clearTimeout(id) {
            for (const entry of scheduledTimers) {
                if (entry.id === id) {
                    entry.cancelled = true;
                }
            }
        },
        document: doc,
        innerHeight: 720,
        innerWidth: 1024,
        setTimeout(callback, delay = 0) {
            const id = nextTimerId++;
            scheduledTimers.push({ callback, cancelled: false, delay, id });
            return id;
        },
    };
    const runDueTimers = (maxDelay = Number.POSITIVE_INFINITY) => {
        const snapshot = [...scheduledTimers];
        for (const entry of snapshot) {
            if (!entry.cancelled && entry.delay <= maxDelay) {
                entry.cancelled = true;
                entry.callback();
            }
        }
    };

    /** @type {Array<string>} */
    const copiedTexts = [];
    /** @type {Array<{ level: string, message: string }>} */
    const notices = [];
    /** @type {Array<{ event: string, fields: Record<string, any>, message?: string }>} */
    const warnLogs = [];
    let vaultEpoch = 1;
    let copyShouldThrow = false;
    let pendingCopyResolve = null;

    const metaBar = doc.createElement("div");
    metaBar.className = "media-viewer-meta-bar media-viewer-meta";
    doc.body.appendChild(metaBar);

    const controller = createMediaMetaBarController({
        closeDelayMs: 180,
        copiedResetMs: 1400,
        documentObject: doc,
        globalObject: fakeGlobal,
        log: {
            warn(event, fields, message) {
                warnLogs.push({ event, fields: fields ?? {}, message });
            },
        },
        metaBar,
        openDelayMs: 120,
        shell: {
            async copyText(text) {
                if (copyShouldThrow) {
                    throw new Error("Clipboard unavailable for /home/stefan/secret/clip.mp4");
                }
                if (pendingCopyResolve !== null) {
                    const resolver = pendingCopyResolve;
                    pendingCopyResolve = null;
                    return await new Promise((resolve) => {
                        resolver(() => {
                            copiedTexts.push(text);
                            resolve(true);
                        });
                    });
                }
                copiedTexts.push(text);
                return true;
            },
            getVaultEpoch: () => vaultEpoch,
            notify(message, level = "info") {
                notices.push({ level, message });
            },
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    // 1. Untruncated path shows inline subtle copy button directly in the bar and does not open hover overlay.
    controller.update({
        displayPath: "assets/hero.png",
        prefixParts: ["1920 × 1080", "16:9", "PNG", "2.0 KiB"],
        sourceKey: "vault:assets/hero.png",
        sourceKind: "vault",
        visible: true,
    });
    const pathGroup = metaBar.querySelector(".media-meta-bar-path-group");
    const pathNode = metaBar.querySelector(".media-meta-bar-path");
    const inlineCopyBtn = metaBar.querySelector(".media-meta-copy-btn");
    assert.equal(pathGroup !== null, true);
    assert.equal(pathNode !== null, true);
    assert.equal(inlineCopyBtn !== null, true);
    assert.equal(
        metaBar.textContent,
        "1920 × 1080 · 16:9 · PNG · 2.0 KiB · assets/hero.png",
        "Structured metadata bar must preserve exact textContent parity"
    );
    assert.equal(metaBar.getAttribute("data-path-truncated"), "false");
    assert.equal(inlineCopyBtn.hidden, false);
    assert.equal(inlineCopyBtn.getAttribute("data-action"), "copy-path");

    pathNode.dispatchEvent({ type: "pointerenter" });
    runDueTimers(200);
    assert.equal(
        doc.querySelector(".media-meta-path-overlay") === null,
        true,
        "Untruncated path hover must not open redundant overlay"
    );

    inlineCopyBtn.click();
    await flushMicrotasks();
    assert.equal(copiedTexts.length, 1);
    assert.equal(copiedTexts[0], "assets/hero.png");
    assert.equal(inlineCopyBtn.getAttribute("data-copied"), "true");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].message, "Copied media path.");
    runDueTimers(1400);
    assert.equal(inlineCopyBtn.getAttribute("data-copied"), "false");

    // 2. Truncated path hides inline button, opens hover overlay with bridge grace, and copies full path safely.
    const longPath = "/home/stefan/Documents/<img src=x onerror=1>/very-long-video-file.mp4";
    inlineCopyBtn.offsetWidth = 20;
    pathGroup.clientWidth = 180;
    pathNode.clientWidth = 156;
    pathNode.scrollWidth = 350;
    controller.update({
        displayPath: longPath,
        prefixParts: ["1920 × 1080", "16:9", "3:21", "MP4", "33.70 MiB"],
        sourceKey: "system:grant-1",
        sourceKind: "system",
        visible: true,
    });
    assert.equal(metaBar.getAttribute("data-path-truncated"), "true");
    assert.equal(inlineCopyBtn.hidden, true);

    pathNode.dispatchEvent({ type: "pointerenter" });
    assert.equal(
        doc.querySelector(".media-meta-path-overlay") === null,
        true,
        "Pointer hover must respect short open delay before mounting overlay"
    );
    runDueTimers(120);
    const overlay = doc.querySelector(".media-meta-path-overlay");
    assert.equal(overlay !== null, true, "Hovering truncated path must open path overlay");
    assert.equal(controller.isOverlayOpen(), true);
    const overlayText = overlay.querySelector(".media-meta-path-overlay-text");
    const overlayCopyBtn = overlay.querySelector(".media-meta-copy-btn");
    assert.equal(overlayText?.textContent, longPath);
    assert.equal(
        overlay.querySelectorAll("img").length,
        0,
        "Overlay path text must never parse HTML markup"
    );
    assert.equal(overlayCopyBtn !== null, true);

    // Moving pointer off path into overlay within close grace keeps overlay open.
    pathNode.dispatchEvent({ relatedTarget: null, type: "pointerleave" });
    overlay.dispatchEvent({ type: "pointerenter" });
    runDueTimers(200);
    assert.equal(controller.isOverlayOpen(), true);

    overlayCopyBtn.click();
    await flushMicrotasks();
    assert.equal(copiedTexts.length, 2);
    assert.equal(copiedTexts[1], longPath);
    assert.equal(notices[1].message, "Copied file path.");
    assert.equal(overlayCopyBtn.getAttribute("data-copied"), "true");

    // Leaving overlay closes it after close delay.
    overlay.dispatchEvent({ relatedTarget: null, type: "pointerleave" });
    assert.equal(controller.isOverlayOpen(), true);
    runDueTimers(180);
    assert.equal(controller.isOverlayOpen(), false);
    assert.equal(doc.querySelector(".media-meta-path-overlay") === null, true);
    runDueTimers(1400);
    assert.equal(inlineCopyBtn.getAttribute("data-copied"), "false");

    // 3. Keyboard focus opens immediately and Escape closes cleanly without re-opening on focus restore.
    pathNode.dispatchEvent({ type: "focus" });
    assert.equal(controller.isOverlayOpen(), true);
    const focusedOverlayBtn = doc.querySelector(".media-meta-path-overlay .media-meta-copy-btn");
    doc.activeElement = focusedOverlayBtn;
    let escapePrevented = false;
    let escapeImmediateStopped = false;
    doc.dispatchEvent({
        key: "Escape",
        preventDefault() {
            escapePrevented = true;
        },
        stopImmediatePropagation() {
            escapeImmediateStopped = true;
        },
        stopPropagation() {},
        type: "keydown",
    });
    assert.equal(escapePrevented, true);
    assert.equal(escapeImmediateStopped, true);
    assert.equal(controller.isOverlayOpen(), false);
    assert.equal(doc.activeElement === pathNode, true);

    // 4. Hysteresis prevents flip-flop in the button-reserve transition band (350 <= 360 < 350 + 24).
    pathGroup.clientWidth = 360;
    pathNode.clientWidth = 350;
    pathNode.scrollWidth = 350;
    controller.measure();
    assert.equal(
        metaBar.getAttribute("data-path-truncated"),
        "true",
        "Must stay in overlay mode when path + button reserve exceeds available width"
    );
    assert.equal(inlineCopyBtn.hidden, true);

    // Widening past path + button reserve (350 + 24 <= 390) restores inline button and closes overlay.
    pathNode.dispatchEvent({ type: "click" });
    assert.equal(controller.isOverlayOpen(), true);
    pathGroup.clientWidth = 390;
    pathNode.clientWidth = 350;
    pathNode.scrollWidth = 350;
    controller.measure();
    assert.equal(metaBar.getAttribute("data-path-truncated"), "false");
    assert.equal(inlineCopyBtn.hidden, false);
    assert.equal(controller.isOverlayOpen(), false);

    // 5. Fullscreen top-layer mounting mounts overlay inside fullscreenElement when active.
    const fsRoot = doc.createElement("div");
    doc.body.appendChild(fsRoot);
    fsRoot.appendChild(metaBar);
    doc.fullscreenElement = fsRoot;
    pathGroup.clientWidth = 140;
    pathNode.clientWidth = 140;
    pathNode.scrollWidth = 350;
    controller.measure();
    pathNode.dispatchEvent({ type: "click" });
    const fsOverlay = fsRoot.querySelector(".media-meta-path-overlay");
    assert.equal(
        fsOverlay !== null,
        true,
        "Path overlay must mount inside active fullscreenElement so top-layer renders it"
    );
    doc.fullscreenElement = null;
    controller.closeOverlay();

    // 6. Clipboard error logs redacted warning (no raw path) and shows warn toast.
    copyShouldThrow = true;
    pathGroup.clientWidth = 420;
    pathNode.clientWidth = 350;
    pathNode.scrollWidth = 350;
    controller.measure();
    inlineCopyBtn.click();
    await flushMicrotasks();
    copyShouldThrow = false;
    assert.equal(warnLogs.length, 1);
    assert.equal(warnLogs[0].event, "media.meta_path_copy_failed");
    assert.equal(
        JSON.stringify(warnLogs[0].fields).includes("/home/stefan"),
        false,
        "Diagnostic log must never include raw OS paths"
    );
    assert.equal(notices[notices.length - 1].level, "warn");

    // 7. Stale async copy after vault_epoch change suppresses stale notification and checkmark.
    let releaseStaleCopy = null;
    pendingCopyResolve = (releaseFn) => {
        releaseStaleCopy = releaseFn;
    };
    const noticeCountBeforeStale = notices.length;
    inlineCopyBtn.click();
    vaultEpoch += 1;
    releaseStaleCopy?.();
    await flushMicrotasks();
    assert.equal(
        notices.length,
        noticeCountBeforeStale,
        "Stale async copy across vault_epoch must not emit notification"
    );
    assert.equal(inlineCopyBtn.getAttribute("data-copied"), "false");

    // 8. Hiding bar closes overlay cleanly.
    pathGroup.clientWidth = 120;
    pathNode.clientWidth = 120;
    pathNode.scrollWidth = 350;
    controller.measure();
    pathNode.dispatchEvent({ type: "click" });
    assert.equal(controller.isOverlayOpen(), true);
    controller.update({
        displayPath: longPath,
        prefixParts: ["MP4"],
        sourceKey: "system:grant-1",
        sourceKind: "system",
        visible: false,
    });
    assert.equal(controller.isOverlayOpen(), false);
    assert.equal(metaBar.hidden, true);
});

test("app-media image, video, and audio viewports integrate metadata bar path copy overlay and keep presentation overlay visible", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<string>} */
    const copiedTexts = [];
    const shell = {
        async copyText(text) {
            copiedTexts.push(text);
            return true;
        },
        getVaultEpoch: () => 1,
        notify() {},
    };
    const transport = {
        readVaultFileBase64: async () => ({
            bytesBase64: PNG_HEADER_BASE64,
            mimeType: "image/png",
            relativePath: "assets/photo.png",
            sizeBytes: 1024,
        }),
        resolveVaultFileUrl: (path) => `http://127.0.0.1:4312/files/${path}`,
    };

    const makeMockWindowShell = () => {
        let mode = "pane-full";
        return {
            exitPresentationMode: () => "normal",
            getPresentationMode: () => mode,
            onPresentationModeChange: () => () => {},
            setPresentationMode(nextMode) {
                mode = nextMode;
                return mode;
            },
        };
    };

    // 1. Video viewport: truncated system path opens overlay on tap/focus, copies full path, and keeps presentation overlay visible.
    const videoHost = doc.createElement("div");
    doc.body.appendChild(videoHost);
    const videoViewport = createVideoViewportController({
        container: videoHost,
        documentObject: doc,
        file: {
            displayPath: "/home/stefan/Documents/movies/sample-clip.mp4",
            fileName: "sample-clip.mp4",
            fileUrl: "stratomicon-plugin://localhost/system-file/token-video",
            grantToken: "token-video",
            mimeType: "video/mp4",
            sizeBytes: 35_337_011,
            sourceKind: "system",
        },
        globalObject: { document: doc, innerHeight: 800, innerWidth: 1000 },
        hudAutoHideMs: 0,
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        shell,
        transport,
        ui: STRATOMICON_UI,
        windowShell: makeMockWindowShell(),
    });
    t.after(() => videoViewport.dispose());

    const videoMetaBar = videoHost.querySelector(".media-viewer-meta-bar");
    const videoPathGroup = videoMetaBar.querySelector(".media-meta-bar-path-group");
    const videoPathEl = videoMetaBar.querySelector(".media-meta-bar-path");
    const videoInlineBtn = videoMetaBar.querySelector(".media-meta-copy-btn");
    assert.equal(videoPathEl !== null, true);
    assert.equal(videoInlineBtn !== null, true);

    videoPathGroup.clientWidth = 120;
    videoPathEl.clientWidth = 120;
    videoPathEl.scrollWidth = 420;
    videoHost.querySelector('[data-action="info"]').click(); // hide
    videoHost.querySelector('[data-action="info"]').click(); // re-show triggers measure
    assert.equal(videoMetaBar.getAttribute("data-path-truncated"), "true");
    assert.equal(videoInlineBtn.hidden, true);

    videoPathEl.dispatchEvent({ type: "click" });
    const videoOverlay = doc.querySelector(".media-meta-path-overlay");
    assert.equal(videoOverlay !== null, true);
    assert.equal(
        videoHost.querySelector(".media-viewer-shell").getAttribute("data-overlay-visible"),
        "true"
    );
    videoOverlay.querySelector(".media-meta-copy-btn").click();
    await flushMicrotasks();
    assert.equal(copiedTexts[copiedTexts.length - 1], "/home/stefan/Documents/movies/sample-clip.mp4");

    // Toggling metadata bar off closes the path overlay.
    videoHost.querySelector('[data-action="info"]').click();
    assert.equal(doc.querySelector(".media-meta-path-overlay") === null, true);

    // 2. Image viewport: untruncated vault path copies inline directly from metadata bar.
    const imageHost = doc.createElement("div");
    doc.body.appendChild(imageHost);
    const imageViewport = createImageViewportController({
        container: imageHost,
        documentObject: doc,
        file: makeImageEntry("assets/photo.png", 1024),
        globalObject: { document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        shell,
        transport,
        ui: STRATOMICON_UI,
    });
    t.after(() => imageViewport.dispose());
    const imageInlineBtn = imageHost.querySelector(".media-viewer-meta-bar .media-meta-copy-btn");
    assert.equal(imageInlineBtn !== null, true);
    assert.equal(imageInlineBtn.hidden, false);
    imageInlineBtn.click();
    await flushMicrotasks();
    assert.equal(copiedTexts[copiedTexts.length - 1], "assets/photo.png");

    // 3. Audio viewport: untruncated vault path copies inline directly from metadata bar.
    const audioHost = doc.createElement("div");
    doc.body.appendChild(audioHost);
    const audioViewport = createAudioViewportController({
        container: audioHost,
        documentObject: doc,
        file: {
            fileName: "track.mp3",
            mimeType: "audio/mpeg",
            relativePath: "audio/track.mp3",
            sizeBytes: 4096,
        },
        globalObject: { document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        shell,
        transport,
        ui: STRATOMICON_UI,
    });
    t.after(() => audioViewport.dispose());
    const audioInlineBtn = audioHost.querySelector(".media-viewer-meta-bar .media-meta-copy-btn");
    assert.equal(audioInlineBtn !== null, true);
    assert.equal(audioInlineBtn.hidden, false);
    audioInlineBtn.click();
    await flushMicrotasks();
    assert.equal(copiedTexts[copiedTexts.length - 1], "audio/track.mp3");
});

test("app-media timed loaders emit privacy-safe DEBUG codec telemetry, enrich playback errors, and surface probe/container warnings", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string, message: string | null }>} */
    const logs = [];
    const log = {
        debug(event, fields, message = null) {
            logs.push({ event, fields, level: "debug", message });
        },
        error(event, fields, message = null) {
            logs.push({ event, fields, level: "error", message });
        },
        info(event, fields, message = null) {
            logs.push({ event, fields, level: "info", message });
        },
        warn(event, fields, message = null) {
            logs.push({ event, fields, level: "warn", message });
        },
    };

    const mp4Report = {
        audioTracks: [
            {
                bitDepth: null,
                bitrateKbps: 192,
                channels: 2,
                codecId: "mp4a",
                codecName: "AAC",
                codecRfc6381: "mp4a.40.2",
                language: "eng",
                sampleRateHz: 48000,
            },
        ],
        bitrateKbps: 2400,
        container: "mp4",
        containerBrand: "isom",
        declaredMime: "video/mp4",
        detectedMime: "video/mp4",
        durationMs: 125_000,
        extension: ".mp4",
        extensionMismatch: false,
        image: null,
        issues: [],
        moovPlacement: "faststart",
        sizeBytes: 38_000_000,
        subtitleTrackCount: 1,
        videoTracks: [
            {
                codecId: "avc1",
                codecName: "H.264",
                codecRfc6381: "avc1.64001f",
                fpsX100: 2997,
                height: 1080,
                width: 1920,
            },
        ],
    };

    const videoEl = doc.createElement("video");
    videoEl.canPlayType = (mime) => (mime.includes("ac-3") ? "" : "probably");
    /** @type {Array<any>} */
    const probeUpdates = [];
    const videoLoader = createManagedVideoLoader({
        files: {
            async probeVaultMedia() {
                return mp4Report;
            },
        },
        globalObject: { document: doc },
        log,
        onProbeReport: (state) => probeUpdates.push(state),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: videoEl,
    });
    t.after(() => videoLoader.dispose());

    videoLoader.load({ kind: "vault", relativePath: "private/secret-family-video.mp4" });
    videoEl.videoWidth = 1920;
    videoEl.videoHeight = 1080;
    videoEl.duration = 125;
    videoEl.dispatchEvent({ type: "loadedmetadata" });
    await flushMicrotasks();

    const debugVideoLogs = logs.filter((entry) => entry.event === "media.video_playback_info");
    assert.equal(debugVideoLogs.length, 1);
    assert.equal(debugVideoLogs[0].level, "debug");
    assert.equal(debugVideoLogs[0].fields.container, "mp4");
    assert.equal(debugVideoLogs[0].fields.containerBrand, "isom");
    assert.equal(debugVideoLogs[0].fields.moovPlacement, "faststart");
    assert.equal(debugVideoLogs[0].fields.videoCodec, "H.264");
    assert.equal(debugVideoLogs[0].fields.videoCodecRfc6381, "avc1.64001f");
    assert.equal(debugVideoLogs[0].fields.audioCodec, "AAC");
    assert.equal(debugVideoLogs[0].fields.audioChannels, 2);
    assert.equal(debugVideoLogs[0].fields.audioSampleRateHz, 48000);
    assert.equal(debugVideoLogs[0].fields.subtitleTrackCount, 1);
    assert.equal(debugVideoLogs[0].fields.resolution, "1920x1080");
    assert.equal(debugVideoLogs[0].fields.fps, "29.97");
    assert.equal(debugVideoLogs[0].fields.audioCodecCanPlay, "probably");
    const serializedVideoLog = JSON.stringify(debugVideoLogs[0]);
    assert.equal(serializedVideoLog.includes("secret-family-video"), false);
    assert.equal(serializedVideoLog.includes("vault-file"), false);
    assert.equal(probeUpdates.length >= 1, true);
    assert.equal(probeUpdates[probeUpdates.length - 1].report.container, "mp4");

    // Audio loader emits FLAC DEBUG telemetry with bit depth and sample rate.
    const flacReport = {
        audioTracks: [
            {
                bitDepth: 24,
                bitrateKbps: 1411,
                channels: 2,
                codecId: "fLaC",
                codecName: "FLAC",
                codecRfc6381: "flac",
                language: null,
                sampleRateHz: 96000,
            },
        ],
        bitrateKbps: 1411,
        container: "flac",
        containerBrand: null,
        declaredMime: "audio/flac",
        detectedMime: "audio/flac",
        durationMs: 240_000,
        extension: ".flac",
        extensionMismatch: false,
        image: null,
        issues: [],
        moovPlacement: null,
        sizeBytes: 42_000_000,
        subtitleTrackCount: 0,
        videoTracks: [],
    };
    const audioEl = doc.createElement("audio");
    audioEl.canPlayType = () => "probably";
    const audioLoader = createManagedAudioLoader({
        audioElement: audioEl,
        files: {
            async probeVaultMedia() {
                return flacReport;
            },
        },
        globalObject: { document: doc },
        log,
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `http://127.0.0.1:4312/api/files/raw/${path}`,
        },
    });
    t.after(() => audioLoader.dispose());

    audioLoader.load({ kind: "vault", relativePath: "music/private-master.flac" });
    audioEl.duration = 240;
    audioEl.dispatchEvent({ type: "loadedmetadata" });
    await flushMicrotasks();

    const debugAudioLogs = logs.filter((entry) => entry.event === "media.audio_playback_info");
    assert.equal(debugAudioLogs.length, 1);
    assert.equal(debugAudioLogs[0].fields.container, "flac");
    assert.equal(debugAudioLogs[0].fields.audioCodec, "FLAC");
    assert.equal(debugAudioLogs[0].fields.audioBitDepth, 24);
    assert.equal(debugAudioLogs[0].fields.audioSampleRateHz, 96000);
    assert.equal(JSON.stringify(debugAudioLogs[0]).includes("private-master"), false);

    // Failed playback when error arrives BEFORE async probe resolves still enriches diagnostics and logs DEBUG info.
    logs.length = 0;
    let resolveDelayedProbe = null;
    const delayedVideoEl = doc.createElement("video");
    delayedVideoEl.canPlayType = () => "";
    const delayedErrors = [];
    const delayedLoader = createManagedVideoLoader({
        files: {
            probeVaultMedia() {
                return new Promise((resolve) => {
                    resolveDelayedProbe = resolve;
                });
            },
        },
        globalObject: { document: doc },
        log,
        onError: (msg) => delayedErrors.push(msg),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: delayedVideoEl,
    });
    t.after(() => delayedLoader.dispose());

    delayedLoader.load({ kind: "vault", relativePath: "clips/bad-hevc.mp4" });
    delayedVideoEl.error = { code: 4, message: "Format not supported" };
    delayedVideoEl.dispatchEvent({ type: "error" });
    assert.equal(delayedErrors.length, 1);
    assert.equal(logs.filter((entry) => entry.event === "media.video_playback_error").length, 1);
    assert.equal(logs.filter((entry) => entry.event === "media.video_playback_error")[0].level, "error");

    resolveDelayedProbe({
        ...mp4Report,
        extensionMismatch: true,
        issues: ["container_extension_mismatch", "missing_moov"],
    });
    await flushMicrotasks();

    assert.equal(logs.filter((entry) => entry.event === "media.video_container_issue").length, 1);
    assert.equal(
        logs.filter((entry) => entry.event === "media.video_playback_info").length,
        1,
        "DEBUG playback info must still emit when playback fails before probe completes"
    );

    // Probe error logs WARN media.video_probe_failed without leaking paths.
    logs.length = 0;
    const probeErrUpdates = [];
    const failingProbeEl = doc.createElement("video");
    const failingProbeLoader = createManagedVideoLoader({
        files: {
            async probeVaultMedia() {
                const err = new Error("ENOENT /home/stefan/vault/secret.mp4");
                err.code = "io_error";
                throw err;
            },
        },
        globalObject: { document: doc },
        log,
        onProbeReport: (state) => probeErrUpdates.push(state),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: failingProbeEl,
    });
    t.after(() => failingProbeLoader.dispose());

    failingProbeLoader.load({ kind: "vault", relativePath: "clips/secret.mp4" });
    await flushMicrotasks();
    const probeFailLogs = logs.filter((entry) => entry.event === "media.video_probe_failed");
    assert.equal(probeFailLogs.length, 1);
    assert.equal(probeFailLogs[0].level, "warn");
    assert.equal(probeFailLogs[0].fields.code, "io_error");
    assert.equal(JSON.stringify(probeFailLogs[0]).includes("/home/stefan"), false);
    assert.equal(probeErrUpdates[probeErrUpdates.length - 1].errorCode, "io_error");

    // Unsafe URL scheme logs WARN media.video_url_blocked without leaking raw URL.
    logs.length = 0;
    const blockedEl = doc.createElement("video");
    const blockedLoader = createManagedVideoLoader({
        globalObject: { document: doc },
        log,
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: () => "javascript:alert(1)",
        },
        videoElement: blockedEl,
    });
    t.after(() => blockedLoader.dispose());
    blockedLoader.load({ kind: "vault", relativePath: "clips/unsafe.mp4" });
    const blockedLogs = logs.filter((entry) => entry.event === "media.video_url_blocked");
    assert.equal(blockedLogs.length, 1);
    assert.equal(blockedLogs[0].level, "warn");
    assert.equal(JSON.stringify(blockedLogs[0]).includes("alert(1)"), false);
});

test("app-media detects unsupported audio codecs, missing WebKit audio tracks, and silent unmuted audio decode stalls", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string, message: string | null }>} */
    const logs = [];
    const log = {
        debug(event, fields, message = null) {
            logs.push({ event, fields, level: "debug", message });
        },
        error(event, fields, message = null) {
            logs.push({ event, fields, level: "error", message });
        },
        warn(event, fields, message = null) {
            logs.push({ event, fields, level: "warn", message });
        },
    };

    const mkvAc3Report = {
        audioTracks: [
            {
                bitDepth: null,
                bitrateKbps: 640,
                channels: 6,
                codecId: "A_AC3",
                codecName: "AC-3",
                codecRfc6381: "ac-3",
                language: "eng",
                sampleRateHz: 48000,
            },
        ],
        bitrateKbps: 4200,
        container: "matroska",
        containerBrand: null,
        declaredMime: "video/x-matroska",
        detectedMime: "video/x-matroska",
        durationMs: 90_000,
        extension: ".mkv",
        extensionMismatch: false,
        image: null,
        issues: [],
        moovPlacement: null,
        sizeBytes: 47_000_000,
        subtitleTrackCount: 2,
        videoTracks: [
            {
                codecId: "V_MPEG4/ISO/AVC",
                codecName: "H.264",
                codecRfc6381: "avc1.64001f",
                fpsX100: 2400,
                height: 1080,
                width: 1920,
            },
        ],
    };

    // 1. Unsupported AC-3 audio + WebKit audioTracks.length === 0 + silent unmuted decode stall + stalled event.
    const videoEl = doc.createElement("video");
    videoEl.canPlayType = (mime) => (mime.includes("ac-3") ? "" : "probably");
    videoEl.audioTracks = { length: 0 };
    videoEl.paused = false;
    videoEl.ended = false;
    videoEl.muted = false;
    videoEl.volume = 1;
    videoEl.webkitAudioDecodedByteCount = 0;
    videoEl.readyState = 2;
    videoEl.networkState = 2;
    videoEl.currentTime = 0.2;

    /** @type {Array<any>} */
    const probeStates = [];
    const loader = createManagedVideoLoader({
        files: {
            async probeVaultMedia() {
                return mkvAc3Report;
            },
        },
        globalObject: {
            document: doc,
            navigator: {
                mediaCapabilities: {
                    async decodingInfo(config) {
                        return { supported: !config.audio };
                    },
                },
            },
        },
        log,
        onProbeReport: (state) => probeStates.push(state),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: videoEl,
    });
    t.after(() => loader.dispose());

    loader.load({ kind: "vault", relativePath: "movies/surround-ac3.mkv" });
    await flushMicrotasks();

    const unsupportedLogs = logs.filter((entry) => entry.event === "media.video_audio_codec_unsupported");
    assert.equal(unsupportedLogs.length, 1);
    assert.equal(unsupportedLogs[0].level, "warn");
    assert.equal(unsupportedLogs[0].fields.audioCodec, "AC-3");
    assert.equal(unsupportedLogs[0].fields.audioDecodingSupported, false);

    const trackUnavailableLogs = logs.filter(
        (entry) => entry.event === "media.video_audio_track_unavailable"
    );
    assert.equal(trackUnavailableLogs.length, 1);
    assert.equal(trackUnavailableLogs[0].fields.audioTrackRuntimeCount, 0);

    // Advance unmuted playback >= 1.5s with webkitAudioDecodedByteCount === 0.
    videoEl.currentTime = 0.2;
    videoEl.dispatchEvent({ type: "timeupdate" });
    videoEl.currentTime = 1.9;
    videoEl.dispatchEvent({ type: "timeupdate" });
    const stallDecodeLogs = logs.filter((entry) => entry.event === "media.video_audio_decode_stalled");
    assert.equal(stallDecodeLogs.length, 1);
    assert.equal(stallDecodeLogs[0].level, "warn");
    assert.equal(stallDecodeLogs[0].fields.audioCodec, "AC-3");
    assert.equal(stallDecodeLogs[0].fields.webkitAudioDecodedByteCount, 0);

    // Stalled network event emits DEBUG media.video_stalled once.
    videoEl.dispatchEvent({ type: "stalled" });
    videoEl.dispatchEvent({ type: "stalled" });
    assert.equal(logs.filter((entry) => entry.event === "media.video_stalled").length, 1);

    const latestDiagnostics = probeStates[probeStates.length - 1].diagnostics.map((d) => d.code);
    assert.equal(latestDiagnostics.includes("audio_codec_unsupported"), true);
    assert.equal(latestDiagnostics.includes("audio_track_unavailable"), true);
    assert.equal(latestDiagnostics.includes("audio_decode_stalled"), true);

    // 2. Suppression guard: muted video OR silent (0-audio-track) video must NOT emit audio_decode_stalled.
    logs.length = 0;
    const mutedEl = doc.createElement("video");
    mutedEl.canPlayType = () => "probably";
    mutedEl.paused = false;
    mutedEl.muted = true;
    mutedEl.volume = 1;
    mutedEl.webkitAudioDecodedByteCount = 0;
    const mutedLoader = createManagedVideoLoader({
        files: {
            async probeVaultMedia() {
                return { ...mkvAc3Report, audioTracks: [] };
            },
        },
        globalObject: { document: doc },
        log,
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: mutedEl,
    });
    t.after(() => mutedLoader.dispose());

    mutedLoader.load({ kind: "vault", relativePath: "movies/silent.mp4" });
    await flushMicrotasks();
    mutedEl.currentTime = 0.1;
    mutedEl.dispatchEvent({ type: "timeupdate" });
    mutedEl.currentTime = 3.0;
    mutedEl.dispatchEvent({ type: "timeupdate" });
    assert.equal(logs.filter((entry) => entry.event === "media.video_audio_decode_stalled").length, 0);
});

test("app-media viewports log play() rejections with redacted URLs and subtitle track errors", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string, message: string | null }>} */
    const logs = [];
    const log = {
        debug(event, fields, message = null) {
            logs.push({ event, fields, level: "debug", message });
        },
        error(event, fields, message = null) {
            logs.push({ event, fields, level: "error", message });
        },
        warn(event, fields, message = null) {
            logs.push({ event, fields, level: "warn", message });
        },
    };
    const transport = {
        resolveVaultFileUrl: (path) => `http://127.0.0.1:4312/api/files/raw/${path}`,
    };

    const videoHost = doc.createElement("div");
    doc.body.appendChild(videoHost);
    const videoViewport = createVideoViewportController({
        container: videoHost,
        documentObject: doc,
        file: {
            fileName: "clip.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/clip.mp4",
            sizeBytes: 2048,
        },
        globalObject: { document: doc },
        hudAutoHideMs: 0,
        loaderScope: "workspace",
        log,
        preferences: normalizeMediaPreferences({}),
        subtitleTracks: [
            {
                fileName: "clip.en.vtt",
                label: "English",
                relativePath: "clips/clip.en.vtt",
                srclang: "en",
            },
        ],
        transport,
        ui: STRATOMICON_UI,
    });
    t.after(() => videoViewport.dispose());

    const videoEl = videoHost.querySelector("video");
    assert.equal(videoEl !== null, true);

    // NotSupportedError -> ERROR with URL redacted.
    videoEl.paused = true;
    videoEl.play = () => {
        const err = new Error("Failed to play http://127.0.0.1:4312/api/files/raw/clips/clip.mp4");
        err.name = "NotSupportedError";
        return Promise.reject(err);
    };
    videoHost.querySelector('[data-action="play-pause"]').click();
    await flushMicrotasks();

    const notSupportedLogs = logs.filter(
        (entry) => entry.event === "media.video_play_rejected" && entry.level === "error"
    );
    assert.equal(notSupportedLogs.length, 1);
    assert.equal(notSupportedLogs[0].fields.errorName, "NotSupportedError");
    assert.equal(String(notSupportedLogs[0].fields.errorMessage).includes("[redacted-url]"), true);
    assert.equal(JSON.stringify(notSupportedLogs[0]).includes("clips/clip.mp4"), false);

    // AbortError -> DEBUG.
    videoEl.play = () => {
        const err = new Error("Aborted by new load");
        err.name = "AbortError";
        return Promise.reject(err);
    };
    videoHost.querySelector('[data-action="play-pause"]').click();
    await flushMicrotasks();
    const abortLogs = logs.filter(
        (entry) => entry.event === "media.video_play_rejected" && entry.level === "debug"
    );
    assert.equal(abortLogs.length, 1);
    assert.equal(abortLogs[0].fields.errorName, "AbortError");

    // Companion .vtt <track> error emits WARN media.video_subtitle_load_failed without leaking path/URL.
    const trackEl = videoEl.querySelector("track");
    assert.equal(trackEl !== null, true);
    trackEl.dispatchEvent({ type: "error" });
    const subtitleLogs = logs.filter((entry) => entry.event === "media.video_subtitle_load_failed");
    assert.equal(subtitleLogs.length, 1);
    assert.equal(subtitleLogs[0].level, "warn");
    assert.equal(subtitleLogs[0].fields.srclang, "en");
    assert.equal(subtitleLogs[0].fields.extension, ".vtt");
    assert.equal(JSON.stringify(subtitleLogs[0]).includes("clip.en.vtt"), false);

    // Audio viewport NotSupportedError -> ERROR media.audio_play_rejected.
    const audioHost = doc.createElement("div");
    doc.body.appendChild(audioHost);
    const audioViewport = createAudioViewportController({
        container: audioHost,
        documentObject: doc,
        file: {
            fileName: "podcast.ogg",
            mimeType: "audio/ogg",
            relativePath: "audio/podcast.ogg",
            sizeBytes: 2048,
        },
        globalObject: { document: doc },
        loaderScope: "workspace",
        log,
        preferences: normalizeMediaPreferences({}),
        transport,
        ui: STRATOMICON_UI,
    });
    t.after(() => audioViewport.dispose());

    const audioEl = audioHost.querySelector("audio");
    audioEl.paused = true;
    audioEl.play = () => {
        const err = new Error("Audio codec unsupported");
        err.name = "NotSupportedError";
        return Promise.reject(err);
    };
    audioHost.querySelector('[data-action="play-pause"]').click();
    await flushMicrotasks();
    const audioRejectLogs = logs.filter((entry) => entry.event === "media.audio_play_rejected");
    assert.equal(audioRejectLogs.length, 1);
    assert.equal(audioRejectLogs[0].level, "error");
    assert.equal(audioRejectLogs[0].fields.errorName, "NotSupportedError");
});

test("app-media image loader emits DEBUG header info, enriches errors, supports system probeMedia, and honors skipProbe", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string, message: string | null }>} */
    const logs = [];
    const log = {
        debug(event, fields, message = null) {
            logs.push({ event, fields, level: "debug", message });
        },
        error(event, fields, message = null) {
            logs.push({ event, fields, level: "error", message });
        },
        warn(event, fields, message = null) {
            logs.push({ event, fields, level: "warn", message });
        },
    };

    const pngReport = {
        audioTracks: [],
        bitrateKbps: null,
        container: "png",
        containerBrand: null,
        declaredMime: "image/png",
        detectedMime: "image/png",
        durationMs: null,
        extension: ".png",
        extensionMismatch: false,
        image: {
            animated: false,
            bitDepth: 8,
            colorSpace: "RGBA",
            compression: "deflate",
            format: "png",
            frameCountHint: null,
            hasAlpha: true,
            height: 800,
            width: 1200,
        },
        issues: [],
        moovPlacement: null,
        sizeBytes: 94_208,
        subtitleTrackCount: 0,
        videoTracks: [],
    };

    // 1. Vault image DEBUG telemetry.
    const imgEl = doc.createElement("img");
    const imgProbeStates = [];
    const imgLoader = createManagedImageLoader({
        files: {
            async probeVaultMedia() {
                return pngReport;
            },
        },
        globalObject: { document: doc },
        imageElement: imgEl,
        log,
        onProbeReport: (state) => imgProbeStates.push(state),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => imgLoader.dispose());

    imgLoader.load({ kind: "vault", relativePath: "photos/private-diagram.png" });
    imgEl.naturalWidth = 1200;
    imgEl.naturalHeight = 800;
    imgEl.dispatchEvent({ type: "load" });
    await flushMicrotasks();

    const imageInfoLogs = logs.filter((entry) => entry.event === "media.image_load_info");
    assert.equal(imageInfoLogs.length, 1);
    assert.equal(imageInfoLogs[0].level, "debug");
    assert.equal(imageInfoLogs[0].fields.imageFormat, "png");
    assert.equal(imageInfoLogs[0].fields.colorSpace, "RGBA");
    assert.equal(imageInfoLogs[0].fields.bitDepth, 8);
    assert.equal(imageInfoLogs[0].fields.hasAlpha, true);
    assert.equal(imageInfoLogs[0].fields.resolution, "1200x800");
    assert.equal(JSON.stringify(imageInfoLogs[0]).includes("private-diagram"), false);
    assert.equal(imgProbeStates[imgProbeStates.length - 1].report.image.colorSpace, "RGBA");

    // 2. System file probeMedia + container mismatch + enriched image_load_error.
    logs.length = 0;
    let systemProbeCalls = 0;
    const sysImgEl = doc.createElement("img");
    const sysImgErrors = [];
    const sysImgLoader = createManagedImageLoader({
        globalObject: { document: doc },
        imageElement: sysImgEl,
        log,
        onError: (msg) => sysImgErrors.push(msg),
        scope: "workspace",
    });
    t.after(() => sysImgLoader.dispose());

    sysImgLoader.load({
        displayPath: "/home/stefan/Pictures/renamed.jpg",
        fileName: "renamed.jpg",
        fileUrl: "stratomicon-plugin://localhost/system-file/grant-abc",
        kind: "system",
        mimeType: "image/jpeg",
        async probeMedia() {
            systemProbeCalls += 1;
            return {
                ...pngReport,
                container: "webp",
                declaredMime: "image/jpeg",
                detectedMime: "image/webp",
                extension: ".jpg",
                extensionMismatch: true,
                image: {
                    animated: true,
                    bitDepth: 8,
                    colorSpace: "RGBA",
                    compression: "VP8X",
                    format: "webp",
                    frameCountHint: 12,
                    hasAlpha: true,
                    height: 600,
                    width: 800,
                },
                issues: ["container_extension_mismatch"],
            };
        },
        readBase64: async () => null,
    });
    await flushMicrotasks();
    assert.equal(systemProbeCalls, 1);
    assert.equal(logs.filter((entry) => entry.event === "media.image_container_issue").length, 1);

    sysImgEl.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(sysImgErrors.length, 1);
    const imgErrLogs = logs.filter((entry) => entry.event === "media.image_load_error");
    assert.equal(imgErrLogs.length, 1);
    assert.equal(imgErrLogs[0].level, "error");
    assert.equal(imgErrLogs[0].fields.container, "webp");
    assert.equal(imgErrLogs[0].fields.extensionMismatch, true);
    assert.equal(JSON.stringify(imgErrLogs[0]).includes("grant-abc"), false);
    assert.equal(JSON.stringify(imgErrLogs[0]).includes("/home/stefan"), false);

    // 3. skipProbe: true performs zero probe calls (used by resting .nom block facades).
    let skippedProbeCalls = 0;
    const lazyImgEl = doc.createElement("img");
    const lazyLoader = createManagedImageLoader({
        files: {
            async probeVaultMedia() {
                skippedProbeCalls += 1;
                return pngReport;
            },
        },
        globalObject: { document: doc },
        imageElement: lazyImgEl,
        log,
        scope: "lazy",
        skipProbe: true,
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => lazyLoader.dispose());
    lazyLoader.load({ kind: "vault", relativePath: "photos/poster.png" });
    await flushMicrotasks();
    assert.equal(skippedProbeCalls, 0);
});

test("app-media Inspector drawer displays probed container, codec, image detail, and diagnostic rows without resetting live tag input", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");

    // 1. Timed media with unsupported AC-3 audio and 2 embedded subtitle tracks; DOM metrics 0 -> falls back to probe report.
    renderMediaInspectorDrawer({
        container,
        documentObject: doc,
        durationSeconds: 0,
        fileName: "movie.mkv",
        isSystemFile: false,
        mimeType: "video/x-matroska",
        naturalHeight: 0,
        naturalWidth: 0,
        onChangeTags: () => {},
        pathLabel: "videos/movie.mkv",
        probeState: null,
        sizeBytes: 47_000_000,
        tagDetail: { sidecarPath: null, source: "none", tags: ["Cinema"] },
        ui: STRATOMICON_UI,
    });

    const tagInputBefore = container.querySelector('[data-action="inspector-tag-input"]');
    assert.equal(tagInputBefore !== null, true);
    tagInputBefore.value = "unsaved-tag";

    renderMediaInspectorDrawer({
        container,
        documentObject: doc,
        durationSeconds: 0,
        fileName: "movie.mkv",
        isSystemFile: false,
        mimeType: "video/x-matroska",
        naturalHeight: 0,
        naturalWidth: 0,
        onChangeTags: () => {},
        pathLabel: "videos/movie.mkv",
        probeState: {
            capabilities: {
                audioCodecCanPlay: "unsupported",
                audioDecodingSupported: false,
                containerCanPlay: "maybe",
                videoCodecCanPlay: "probably",
                videoDecodingSupported: true,
            },
            diagnostics: [
                {
                    code: "audio_codec_unsupported",
                    message: "Audio codec AC-3 (ac-3) · 6ch · 48 kHz is unsupported by this WebView engine.",
                    severity: "warn",
                },
            ],
            errorCode: null,
            report: {
                audioTracks: [
                    {
                        bitDepth: null,
                        bitrateKbps: 640,
                        channels: 6,
                        codecId: "A_AC3",
                        codecName: "AC-3",
                        codecRfc6381: "ac-3",
                        language: "eng",
                        sampleRateHz: 48000,
                    },
                ],
                bitrateKbps: 4200,
                container: "matroska",
                containerBrand: null,
                declaredMime: "video/x-matroska",
                detectedMime: "video/x-matroska",
                durationMs: 90_000,
                extension: ".mkv",
                extensionMismatch: false,
                image: null,
                issues: [],
                moovPlacement: null,
                sizeBytes: 47_000_000,
                subtitleTrackCount: 2,
                videoTracks: [
                    {
                        codecId: "V_MPEG4/ISO/AVC",
                        codecName: "H.264",
                        codecRfc6381: "avc1.64001f",
                        fpsX100: 2400,
                        height: 1080,
                        width: 1920,
                    },
                ],
            },
        },
        sizeBytes: 47_000_000,
        tagDetail: { sidecarPath: null, source: "none", tags: ["Cinema"] },
        ui: STRATOMICON_UI,
    });

    const tagInputAfter = container.querySelector('[data-action="inspector-tag-input"]');
    assert.equal(
        tagInputBefore === tagInputAfter,
        true,
        "Incremental probe update must preserve live tag input DOM identity"
    );
    assert.equal(tagInputAfter.value, "unsaved-tag");

    const inspectorText = container.textContent;
    assert.equal(inspectorText.includes("Matroska (MKV)"), true);
    assert.equal(inspectorText.includes("H.264 (avc1.64001f) · 1920x1080 · 24 fps"), true);
    assert.equal(inspectorText.includes("AC-3 (ac-3) · 6ch · 48 kHz · 640 kbps · playback issue"), true);
    assert.equal(inspectorText.includes("2 embedded tracks"), true);
    assert.equal(inspectorText.includes("1920 × 1080"), true);
    assert.equal(inspectorText.includes("1:30"), true);
    assert.equal(inspectorText.includes("unsupported by this WebView engine"), true);

    // 2. Animated WebP image renders Image details and Animated: Yes.
    const imageContainer = doc.createElement("div");
    renderMediaInspectorDrawer({
        container: imageContainer,
        documentObject: doc,
        fileName: "anim.webp",
        isSystemFile: true,
        mimeType: "image/webp",
        pathLabel: "/home/stefan/anim.webp",
        probeState: {
            capabilities: null,
            diagnostics: [],
            errorCode: null,
            report: {
                audioTracks: [],
                bitrateKbps: null,
                container: "webp",
                containerBrand: null,
                declaredMime: "image/webp",
                detectedMime: "image/webp",
                durationMs: null,
                extension: ".webp",
                extensionMismatch: false,
                image: {
                    animated: true,
                    bitDepth: 8,
                    colorSpace: "RGBA",
                    compression: "VP8X",
                    format: "webp",
                    frameCountHint: 12,
                    hasAlpha: true,
                    height: 600,
                    width: 800,
                },
                issues: [],
                moovPlacement: null,
                sizeBytes: 128_000,
                subtitleTrackCount: 0,
                videoTracks: [],
            },
        },
        sizeBytes: 128_000,
        tagDetail: null,
        ui: STRATOMICON_UI,
    });
    const imageInspectorText = imageContainer.textContent;
    assert.equal(imageInspectorText.includes("WebP"), true);
    assert.equal(imageInspectorText.includes("RGBA · 8-bit · VP8X · Alpha · Animated (12 frames)"), true);
    assert.equal(imageInspectorText.includes("Animated"), true);
    assert.equal(imageInspectorText.includes("800 × 600"), true);

    // 3. Prototype-chain keys in container/issues render safely as plain strings without invoking Object.prototype methods.
    const protoContainer = doc.createElement("div");
    renderMediaInspectorDrawer({
        container: protoContainer,
        documentObject: doc,
        fileName: "weird.bin",
        isSystemFile: true,
        mimeType: "application/octet-stream",
        pathLabel: "/home/stefan/weird.bin",
        probeState: {
            capabilities: null,
            diagnostics: [],
            errorCode: null,
            report: {
                audioTracks: [],
                bitrateKbps: null,
                container: "constructor",
                containerBrand: null,
                declaredMime: "application/octet-stream",
                detectedMime: null,
                durationMs: null,
                extension: ".bin",
                extensionMismatch: false,
                image: null,
                issues: ["toString"],
                moovPlacement: null,
                sizeBytes: 64,
                subtitleTrackCount: 0,
                videoTracks: [],
            },
        },
        sizeBytes: 64,
        tagDetail: null,
        ui: STRATOMICON_UI,
    });
    const protoText = protoContainer.textContent;
    assert.equal(protoText.includes("CONSTRUCTOR"), true);
    assert.equal(protoText.includes("toString"), true);
    assert.equal(protoText.includes("function "), false);
});

test("app-media resting image and video .nom blocks remain strictly lazy with zero eager header probes until play", async (t) => {
    const doc = createMockDocument();
    const customRegistry = new Map();
    const globalObject = {
        customElements: {
            define(name, ctor) {
                customRegistry.set(name, ctor);
            },
            get(name) {
                return customRegistry.get(name);
            },
        },
        document: doc,
        HTMLElement: MockElement,
    };
    registerNomComponents(globalObject);

    let probeCalls = 0;
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string }>} */
    const logs = [];
    const log = {
        debug(event, fields) {
            logs.push({ event, fields, level: "debug" });
        },
        error(event, fields) {
            logs.push({ event, fields, level: "error" });
        },
        warn(event, fields) {
            logs.push({ event, fields, level: "warn" });
        },
    };
    const transport = {
        async probeVaultMedia() {
            probeCalls += 1;
            return {
                audioTracks: [],
                bitrateKbps: 1200,
                container: "mp4",
                containerBrand: "isom",
                declaredMime: "video/mp4",
                detectedMime: "video/mp4",
                durationMs: 10_000,
                extension: ".mp4",
                extensionMismatch: false,
                image: null,
                issues: [],
                moovPlacement: "faststart",
                sizeBytes: 1_500_000,
                subtitleTrackCount: 0,
                videoTracks: [],
            };
        },
        resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
    };

    const ImageBlockCtor = customRegistry.get("stratomicon-image-block");
    const VideoBlockCtor = customRegistry.get("stratomicon-video-block");
    const imageBlock = new ImageBlockCtor();
    const videoBlock = new VideoBlockCtor();
    imageBlock.ownerDocument = doc;
    videoBlock.ownerDocument = doc;
    t.after(() => {
        imageBlock.disconnectedCallback();
        videoBlock.disconnectedCallback();
    });

    imageBlock.setPluginContext({
        log,
        nom: {
            block: {
                children: [{ arguments: [{ kind: "quoted", value: "photos/hero.png" }], kind: "field", name: "src" }],
                directive: "app-media::image",
                id: "lazyImg001",
                kind: "block",
            },
            globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport,
    });
    videoBlock.setPluginContext({
        log,
        nom: {
            block: {
                children: [
                    { arguments: [{ kind: "quoted", value: "clips/demo.mp4" }], kind: "field", name: "src" },
                    { arguments: [{ kind: "quoted", value: "photos/poster.png" }], kind: "field", name: "poster" },
                ],
                directive: "app-media::video",
                id: "lazyVid001",
                kind: "block",
            },
            globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport,
    });
    await flushMicrotasks();
    assert.equal(probeCalls, 0, "Resting image and video poster facades must never probe media headers eagerly");

    // Clicking play on the video block activates the player and triggers header probe once.
    videoBlock.querySelector('[data-action="play-video-block"]').click();
    await flushMicrotasks();
    assert.equal(probeCalls, 1, "Playing a video block must probe media headers once");
});

test("media_model normalizes vault_shared image/video/audio metadata bar visibility preferences safely", () => {
    const defaults = normalizeMediaPreferences({});
    assert.equal(defaults.imageShowMetadata, true);
    assert.equal(defaults.videoShowMetadata, true);
    assert.equal(defaults.audioShowMetadata, true);

    const snakeParsed = normalizeMediaPreferences({
        audio_show_metadata: false,
        image_show_metadata: false,
        video_show_metadata: false,
    });
    assert.equal(snakeParsed.imageShowMetadata, false);
    assert.equal(snakeParsed.videoShowMetadata, false);
    assert.equal(snakeParsed.audioShowMetadata, false);

    const camelParsed = normalizeMediaPreferences({
        audioShowMetadata: false,
        imageShowMetadata: true,
        videoShowMetadata: false,
    });
    assert.equal(camelParsed.imageShowMetadata, true);
    assert.equal(camelParsed.videoShowMetadata, false);
    assert.equal(camelParsed.audioShowMetadata, false);

    // Invalid types and inherited prototype keys fall back strictly to boolean true.
    const invalidParsed = normalizeMediaPreferences({
        audio_show_metadata: 0,
        image_show_metadata: "false",
        video_show_metadata: null,
    });
    assert.equal(invalidParsed.imageShowMetadata, true);
    assert.equal(invalidParsed.videoShowMetadata, true);
    assert.equal(invalidParsed.audioShowMetadata, true);

    const protoHolder = Object.create({
        audio_show_metadata: false,
        image_show_metadata: false,
        video_show_metadata: false,
    });
    const protoGuarded = normalizeMediaPreferences(protoHolder);
    assert.equal(protoGuarded.imageShowMetadata, true);
    assert.equal(protoGuarded.videoShowMetadata, true);
    assert.equal(protoGuarded.audioShowMetadata, true);
});

test("image, video, and audio viewports honor initialShowMeta, fire onShowMetaChange only on user toggles, and isolate programmatic setShowMeta and applyPreferences", (t) => {
    const doc = createMockDocument();
    const transport = {
        kind: "tauri",
        resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
    };

    const cases = [
        {
            create: createImageViewportController,
            file: makeImageEntry("assets/alpha.png", 1024),
            kind: "image",
        },
        {
            create: createVideoViewportController,
            file: {
                fileName: "clip.mp4",
                mimeType: "video/mp4",
                relativePath: "videos/clip.mp4",
                sizeBytes: 4096,
            },
            kind: "video",
        },
        {
            create: createAudioViewportController,
            file: {
                fileName: "track.mp3",
                mimeType: "audio/mpeg",
                relativePath: "audio/track.mp3",
                sizeBytes: 4096,
            },
            kind: "audio",
        },
    ];

    for (const entry of cases) {
        const host = doc.createElement("div");
        doc.body.appendChild(host);
        /** @type {Array<boolean>} */
        const userChanges = [];
        const controller = entry.create({
            container: host,
            documentObject: doc,
            file: entry.file,
            globalObject: { document: doc },
            hudAutoHideMs: 0,
            initialShowMeta: false,
            loaderScope: "workspace",
            onShowMetaChange: (next) => userChanges.push(next),
            preferences: normalizeMediaPreferences({}),
            transport,
            ui: STRATOMICON_UI,
        });
        t.after(() => controller.dispose());

        const metaBar = host.querySelector(".media-viewer-meta-bar");
        const infoButton = host.querySelector('[data-action="info"]');
        assert.equal(metaBar.hidden, true, `${entry.kind}: initialShowMeta=false must hide metadata bar`);
        assert.equal(infoButton.getAttribute("aria-pressed"), "false");
        assert.equal(controller.getState().showMeta, false);
        assert.equal(userChanges.length, 0);

        // Programmatic setShowMeta updates DOM without notifying onShowMetaChange.
        controller.setShowMeta(true);
        assert.equal(metaBar.hidden, false, `${entry.kind}: setShowMeta(true) must reveal metadata bar`);
        assert.equal(infoButton.getAttribute("aria-pressed"), "true");
        assert.equal(userChanges.length, 0, `${entry.kind}: programmatic setShowMeta must not fire onShowMetaChange`);

        // applyPreferences must not clobber live open window showMeta.
        controller.applyPreferences({
            audioShowMetadata: false,
            imageShowMetadata: false,
            videoShowMetadata: false,
        });
        assert.equal(controller.getState().showMeta, true, `${entry.kind}: applyPreferences must preserve live showMeta`);
        assert.equal(metaBar.hidden, false);

        // Explicit button click flips showMeta and notifies onShowMetaChange.
        infoButton.click();
        assert.equal(controller.getState().showMeta, false);
        assert.equal(metaBar.hidden, true);
        assert.deepEqual(userChanges, [false]);

        // Explicit keyboard shortcut "i" flips back to true and notifies onShowMetaChange.
        const shellEl = host.querySelector(".media-viewer-shell");
        shellEl.dispatchEvent({ key: "i", preventDefault() {}, target: shellEl, type: "keydown" });
        assert.equal(controller.getState().showMeta, true);
        assert.equal(metaBar.hidden, false);
        assert.deepEqual(userChanges, [false, true]);
    }
});

test("app-media persists metadata bar toggles separately for image, video, and audio in vault_shared with panel-toggle semantics", async (t) => {
    const videoEntry = {
        createdAtMs: 2000,
        entityDirective: null,
        entityId: null,
        fileName: "clip.mp4",
        isHidden: false,
        isNom: false,
        mimeType: "video/mp4",
        modifiedAtMs: 2000,
        relativePath: "media/clip.mp4",
        sizeBytes: 8192,
    };
    const audioEntry = {
        createdAtMs: 3000,
        entityDirective: null,
        entityId: null,
        fileName: "song.mp3",
        isHidden: false,
        isNom: false,
        mimeType: "audio/mpeg",
        modifiedAtMs: 3000,
        relativePath: "media/song.mp3",
        sizeBytes: 4096,
    };
    const harness = createFakeMediaShellHarness([
        makeImageEntry("media/alpha.png", 2048, 1000),
        makeImageEntry("media/beta.png", 2048, 1500),
        videoEntry,
        audioEntry,
    ]);
    const handle = await activateAppMedia(harness.context);
    t.after(() => handle.dispose());

    const windowSpec = harness.getRegisteredWindowType();
    const mountPane = (windowId, relativePath, extra = {}) => {
        const container = harness.doc.createElement("div");
        const winShell = harness.createWindowShell();
        const unmount = windowSpec.mount({
            container,
            launchParams:
                relativePath !== null
                    ? {
                          opened: { fileName: relativePath.split("/").pop(), sizeBytes: 2048 },
                          relativePath,
                          siblings: extra.siblings ?? null,
                      }
                    : null,
            restoredState: extra.restoredState ?? null,
            windowId,
            windowShell: winShell.api,
        });
        return { container, unmount, winShell };
    };

    // 1. Open two concurrent image windows (default metadata bar visible in both).
    const imgWin1 = mountPane("win-img-1", "media/alpha.png");
    const imgWin2 = mountPane("win-img-2", "media/beta.png");
    await flushMicrotasks();
    assert.equal(imgWin1.container.querySelector(".media-viewer-meta-bar").hidden, false);
    assert.equal(imgWin2.container.querySelector(".media-viewer-meta-bar").hidden, false);

    // 2. Toggle metadata OFF in imgWin1 -> persists image_show_metadata=false in vault_shared,
    //    leaves already-open imgWin2 untouched, and emits zero toast spam.
    const notifyCountBefore = harness.notifications.length;
    imgWin1.container.querySelector('[data-action="info"]').click();
    await flushMicrotasks();
    assert.equal(imgWin1.container.querySelector(".media-viewer-meta-bar").hidden, true);
    assert.equal(
        imgWin2.container.querySelector(".media-viewer-meta-bar").hidden,
        false,
        "toggling one image window must not flip already-open sibling image windows"
    );
    assert.equal(harness.notifications.length, notifyCountBefore, "HUD metadata toggle must stay silent");
    assert.deepEqual(harness.settingsWrites.at(-1), {
        bucket: "vault_shared",
        key: "image_show_metadata",
        value: false,
    });

    // Settings watch echo must not clobber already-open imgWin2 either.
    harness.emitSettingsWatch();
    await flushMicrotasks();
    assert.equal(imgWin2.container.querySelector(".media-viewer-meta-bar").hidden, false);

    // 3. New image window inherits image_show_metadata=false; new video and audio stay independent (true).
    const imgWin3 = mountPane("win-img-3", "media/alpha.png");
    const vidWin1 = mountPane("win-vid-1", "media/clip.mp4");
    const audWin1 = mountPane("win-aud-1", "media/song.mp3");
    await flushMicrotasks();
    assert.equal(imgWin3.container.querySelector(".media-viewer-meta-bar").hidden, true);
    assert.equal(vidWin1.container.querySelector(".media-viewer-meta-bar").hidden, false);
    assert.equal(audWin1.container.querySelector(".media-viewer-meta-bar").hidden, false);

    // 4. Toggle audio OFF via keyboard "i" -> persists audio_show_metadata=false in vault_shared; video stays true.
    const audShell = audWin1.container.querySelector(".media-viewer-shell");
    audShell.dispatchEvent({ key: "i", preventDefault() {}, target: audShell, type: "keydown" });
    await flushMicrotasks();
    assert.equal(audWin1.container.querySelector(".media-viewer-meta-bar").hidden, true);
    assert.deepEqual(harness.settingsWrites.at(-1), {
        bucket: "vault_shared",
        key: "audio_show_metadata",
        value: false,
    });

    // 5. Same-kind navigation in imgWin2 keeps its local visible state; cross-kind navigation inherits target kind.
    windowSpec.onOpenVaultFile({
        newWindow: false,
        relativePath: "media/alpha.png",
        windowId: "win-img-2",
    });
    assert.equal(
        imgWin2.container.querySelector(".media-viewer-meta-bar").hidden,
        false,
        "same-kind navigation must preserve that window's current metadata bar state"
    );
    windowSpec.onOpenVaultFile({
        newWindow: false,
        relativePath: "media/song.mp3",
        windowId: "win-img-2",
    });
    assert.equal(
        imgWin2.container.querySelector(".media-viewer-meta-bar").hidden,
        true,
        "cross-kind switch into audio must inherit audio_show_metadata=false"
    );
    windowSpec.onOpenVaultFile({
        newWindow: false,
        relativePath: "media/clip.mp4",
        windowId: "win-img-2",
    });
    assert.equal(
        imgWin2.container.querySelector(".media-viewer-meta-bar").hidden,
        false,
        "cross-kind switch into video must inherit video_show_metadata=true"
    );

    // 6. Toggle video OFF -> persists video_show_metadata=false in vault_shared, leaves vidWin1 open.
    imgWin2.container.querySelector('[data-action="info"]').click();
    await flushMicrotasks();
    assert.deepEqual(harness.settingsWrites.at(-1), {
        bucket: "vault_shared",
        key: "video_show_metadata",
        value: false,
    });
    assert.equal(vidWin1.container.querySelector(".media-viewer-meta-bar").hidden, false);

    // 7. Undo-close (onCaptureCloseState -> restoredState) restores per-window showMeta without writing vault_shared.
    const capturedClose = vidWin1.winShell.captureClose();
    assert.equal(capturedClose.showMeta, true);
    vidWin1.unmount();
    const writeCountBeforeUndo = harness.settingsWrites.length;
    const vidUndo = mountPane("win-vid-1", null, { restoredState: capturedClose });
    await flushMicrotasks();
    assert.equal(
        vidUndo.container.querySelector(".media-viewer-meta-bar").hidden,
        false,
        "undo-close must restore the closed window's own showMeta=true"
    );
    assert.equal(
        harness.settingsWrites.length,
        writeCountBeforeUndo,
        "undo-close restore must not overwrite vault_shared"
    );

    // 8. Per-window session restore (capture -> applySavedState) restores differing showMeta without mutating vault_shared.
    const savedSlice = harness.getRegisteredStateProvider().capture();
    assert.equal(savedSlice.windows["win-vid-1"].showMeta, true);
    assert.equal(savedSlice.windows["win-img-1"].showMeta, false);

    imgWin1.unmount();
    imgWin2.unmount();
    imgWin3.unmount();
    audWin1.unmount();
    vidUndo.unmount();

    // Closing ALL media windows still preserves vault_shared toggle defaults for subsequent opens.
    const freshImg = mountPane("win-fresh-img", "media/alpha.png");
    const freshVid = mountPane("win-fresh-vid", "media/clip.mp4");
    const freshAud = mountPane("win-fresh-aud", "media/song.mp3");
    await flushMicrotasks();
    assert.equal(freshImg.container.querySelector(".media-viewer-meta-bar").hidden, true);
    assert.equal(freshVid.container.querySelector(".media-viewer-meta-bar").hidden, true);
    assert.equal(freshAud.container.querySelector(".media-viewer-meta-bar").hidden, true);
    freshImg.unmount();
    freshVid.unmount();
    freshAud.unmount();

    // Simulate startup restore where windows mount empty first and applySavedState hydrates per-window showMeta.
    const restoredEmptyVid = mountPane("win-vid-1", null);
    const restoredEmptyImg = mountPane("win-img-1", null);
    const writeCountBeforeSessionRestore = harness.settingsWrites.length;
    harness.getRegisteredStateProvider().restore({ data: savedSlice, version: 1 });
    await flushMicrotasks();
    assert.equal(restoredEmptyVid.container.querySelector(".media-viewer-meta-bar").hidden, false);
    assert.equal(restoredEmptyImg.container.querySelector(".media-viewer-meta-bar").hidden, true);
    assert.equal(harness.settingsWrites.length, writeCountBeforeSessionRestore);
    restoredEmptyVid.unmount();
    restoredEmptyImg.unmount();

    // 9. Settings -> Media exposes the three vault_shared toggles with "Synced with vault" badges and stays synced.
    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    const imgToggleBtn = settingsContainer.querySelector("#settings-media-image-show-metadata");
    const vidToggleBtn = settingsContainer.querySelector("#settings-media-video-show-metadata");
    const audToggleBtn = settingsContainer.querySelector("#settings-media-audio-show-metadata");
    assert.equal(imgToggleBtn !== null, true);
    assert.equal(vidToggleBtn !== null, true);
    assert.equal(audToggleBtn !== null, true);
    assert.equal(imgToggleBtn.getAttribute("aria-checked"), "false");
    assert.equal(vidToggleBtn.getAttribute("aria-checked"), "false");
    assert.equal(audToggleBtn.getAttribute("aria-checked"), "false");
    assert.equal(
        settingsContainer.querySelectorAll('[data-settings-scope-badge="vault_shared"]').length,
        3
    );

    // Clicking Settings toggle writes vault_shared and updates future opens.
    imgToggleBtn.click();
    await flushMicrotasks();
    assert.equal(imgToggleBtn.getAttribute("aria-checked"), "true");
    assert.deepEqual(harness.settingsWrites.at(-1), {
        bucket: "vault_shared",
        key: "image_show_metadata",
        value: true,
    });
    const postSettingsImg = mountPane("win-post-settings", "media/alpha.png");
    await flushMicrotasks();
    assert.equal(postSettingsImg.container.querySelector(".media-viewer-meta-bar").hidden, false);
    postSettingsImg.unmount();
    unmountSettings();

    // 10. Embedded <stratomicon-media-viewer> inherits active vault_shared setting and persists toggles to vault_shared.
    const { hostEl: embeddedHost, viewer: embeddedViewer } = mountMockViewer(harness.doc);
    embeddedViewer.setPluginContext({
        file: { fileName: "clip.mp4", mimeType: "video/mp4", relativePath: "media/clip.mp4", sizeBytes: 8192 },
        handler: { extensions: [".mp4"], mode: "view" },
        hasWasm: false,
        pluginId: "app-media",
        settings: harness.context.settings,
        syncRules: null,
        transport: harness.context.transport,
        wasmEnabled: false,
    });
    await flushMicrotasks();
    assert.equal(
        embeddedHost.querySelector(".media-viewer-meta-bar").hidden,
        true,
        "embedded media viewer must inherit video_show_metadata=false"
    );
    embeddedHost.querySelector('[data-action="info"]').click();
    await flushMicrotasks();
    assert.equal(embeddedHost.querySelector(".media-viewer-meta-bar").hidden, false);
    assert.deepEqual(harness.settingsWrites.at(-1), {
        bucket: "vault_shared",
        key: "video_show_metadata",
        value: true,
    });
    embeddedViewer.disconnectedCallback();

    // 11. Vault switch reloads vault_shared defaults; closed vault keeps HUD toggles in-memory without writing device.
    harness.setVaultOpen(false);
    harness.setVaultEpoch(2);
    delete harness.configStore.image_show_metadata;
    delete harness.configStore.video_show_metadata;
    delete harness.configStore.audio_show_metadata;
    harness.emitShellEvent("core:vault:closed", { event: { type: "vault_closed" }, seq: 10, vaultEpoch: 2 });
    await flushMicrotasks();
    const sysPane = mountPane("win-sys-closed", null);
    windowSpec.onOpenSystemFile({
        systemFile: {
            displayPath: "/tmp/local.png",
            fileName: "local.png",
            fileUrl: "stratomicon-plugin://localhost/system-file/tok-1",
            grantToken: "tok-1",
            mimeType: "image/png",
            revoke() {},
            sizeBytes: 512,
        },
        windowId: "win-sys-closed",
    });
    await flushMicrotasks();
    assert.equal(sysPane.container.querySelector(".media-viewer-meta-bar").hidden, false);
    const writesBeforeClosedToggle = harness.settingsWrites.length;
    sysPane.container.querySelector('[data-action="info"]').click();
    await flushMicrotasks();
    assert.equal(sysPane.container.querySelector(".media-viewer-meta-bar").hidden, true);
    assert.equal(
        harness.settingsWrites.length,
        writesBeforeClosedToggle,
        "closed-vault HUD metadata toggle must stay in-memory without polluting device settings"
    );
    const capturedSys = harness.getRegisteredStateProvider().capture().windows["win-sys-closed"];
    assert.equal(capturedSys.relativePath, null);
    assert.equal(capturedSys.showMeta, null);
    sysPane.unmount();

    // Reopening a second vault loads its own vault_shared metadata toggles.
    harness.setVaultOpen(true);
    harness.setVaultEpoch(3);
    harness.configStore.audio_show_metadata = false;
    harness.configStore.image_show_metadata = true;
    harness.emitShellEvent("core:vault:opened", { event: { type: "vault_opened" }, seq: 11, vaultEpoch: 3 });
    await flushMicrotasks();
    const vault2Img = mountPane("win-v2-img", "media/alpha.png");
    const vault2Aud = mountPane("win-v2-aud", "media/song.mp3");
    await flushMicrotasks();
    assert.equal(vault2Img.container.querySelector(".media-viewer-meta-bar").hidden, false);
    assert.equal(vault2Aud.container.querySelector(".media-viewer-meta-bar").hidden, true);
    vault2Img.unmount();
    vault2Aud.unmount();
});

test("app-media preserves concurrent metadata toggle writes against stale settings.watch echoes and vault-epoch changes", async (t) => {
    const harness = createFakeMediaShellHarness([
        makeImageEntry("media/alpha.png", 2048, 1000),
        {
            createdAtMs: 2000,
            entityDirective: null,
            entityId: null,
            fileName: "clip.mp4",
            isHidden: false,
            isNom: false,
            mimeType: "video/mp4",
            modifiedAtMs: 2000,
            relativePath: "media/clip.mp4",
            sizeBytes: 8192,
        },
        {
            createdAtMs: 3000,
            entityDirective: null,
            entityId: null,
            fileName: "song.mp3",
            isHidden: false,
            isNom: false,
            mimeType: "audio/mpeg",
            modifiedAtMs: 3000,
            relativePath: "media/song.mp3",
            sizeBytes: 4096,
        },
    ]);

    /** @type {Array<{ key: string, resolve: (snapshot: any) => void, value: boolean }>} */
    const deferredSaves = [];
    harness.context.settings.set = (key, value, options = {}) => {
        harness.settingsWrites.push({ bucket: options?.bucket ?? "device", key, value });
        return new Promise((resolve) => {
            deferredSaves.push({ key, resolve, value });
        });
    };

    const handle = await activateAppMedia(harness.context);
    t.after(() => handle.dispose());
    const windowSpec = harness.getRegisteredWindowType();
    const imgContainer = harness.doc.createElement("div");
    const vidContainer = harness.doc.createElement("div");
    const unmountImg = windowSpec.mount({
        container: imgContainer,
        launchParams: { relativePath: "media/alpha.png" },
        restoredState: null,
        windowId: "win-race-img",
        windowShell: harness.createWindowShell().api,
    });
    const unmountVid = windowSpec.mount({
        container: vidContainer,
        launchParams: { relativePath: "media/clip.mp4" },
        restoredState: null,
        windowId: "win-race-vid",
        windowShell: harness.createWindowShell().api,
    });
    await flushMicrotasks();

    // Toggle both image and video before either async save resolves.
    imgContainer.querySelector('[data-action="info"]').click();
    vidContainer.querySelector('[data-action="info"]').click();
    assert.equal(deferredSaves.length, 2);

    // Immediate new windows already see the optimistic toggle state synchronously.
    const immediateImg = harness.doc.createElement("div");
    const unmountImmediate = windowSpec.mount({
        container: immediateImg,
        launchParams: { relativePath: "media/alpha.png" },
        restoredState: null,
        windowId: "win-race-img-2",
        windowShell: harness.createWindowShell().api,
    });
    assert.equal(
        immediateImg.querySelector(".media-viewer-meta-bar").hidden,
        true,
        "optimistic toggle state must apply synchronously to windows opened before IPC resolves"
    );
    unmountImmediate();

    // Stale settings.watch echo carrying old true values must not clobber in-flight false writes.
    harness.emitSettingsWatch({
        image_show_metadata: true,
        video_show_metadata: true,
    });
    await flushMicrotasks();

    // Resolve first save (image) with stale video=true snapshot -> in-flight video=false must survive!
    harness.configStore.image_show_metadata = false;
    deferredSaves[0].resolve({
        bucket: "vault_shared",
        bucketEntries: { image_show_metadata: false },
        effectiveEntries: { ...harness.configStore, image_show_metadata: false, video_show_metadata: true },
        scope: { kind: "plugin", name: "app-media" },
    });
    await flushMicrotasks();

    const midVidContainer = harness.doc.createElement("div");
    const unmountMidVid = windowSpec.mount({
        container: midVidContainer,
        launchParams: { relativePath: "media/clip.mp4" },
        restoredState: null,
        windowId: "win-race-vid-2",
        windowShell: harness.createWindowShell().api,
    });
    assert.equal(
        midVidContainer.querySelector(".media-viewer-meta-bar").hidden,
        true,
        "in-flight video_show_metadata=false must not be clobbered by earlier image save snapshot"
    );
    unmountMidVid();

    // Resolve second save (video).
    harness.configStore.video_show_metadata = false;
    deferredSaves[1].resolve({
        bucket: "vault_shared",
        bucketEntries: { image_show_metadata: false, video_show_metadata: false },
        effectiveEntries: { ...harness.configStore },
        scope: { kind: "plugin", name: "app-media" },
    });
    await flushMicrotasks();

    // Failed silent HUD write rolls back optimistic preferences, logs redacted semantic code (not numeric DOMException.code), and stays toast-free.
    /** @type {Array<{ fields: Record<string, unknown>, message: string, topic: string }>} */
    const warnLogs = [];
    harness.context.log.warn = (topic, fields, message) => {
        warnLogs.push({ fields, message, topic });
    };
    harness.context.settings.set = async () => {
        const domLikeError = Object.assign(new Error("Read-only vault_shared settings"), {
            code: 18,
            name: "SecurityError",
        });
        throw domLikeError;
    };
    const notificationsBeforeFailure = harness.notifications.length;
    imgContainer.querySelector('[data-action="info"]').click();
    await flushMicrotasks();
    assert.equal(harness.notifications.length, notificationsBeforeFailure);
    assert.equal(warnLogs.length, 1);
    assert.equal(warnLogs[0].topic, "media.preference_save_failed");
    assert.equal(warnLogs[0].fields.key, "image_show_metadata");
    assert.equal(
        warnLogs[0].fields.code,
        "SecurityError",
        "numeric DOMException.code must not shadow error.name in diagnostics"
    );
    assert.equal(warnLogs[0].message, "Failed to save media preference.");

    // Subsequent new image window sees rolled-back persisted false rather than failed optimistic true.
    const postFailImg = harness.doc.createElement("div");
    const unmountPostFail = windowSpec.mount({
        container: postFailImg,
        launchParams: { relativePath: "media/alpha.png" },
        restoredState: null,
        windowId: "win-post-fail-img",
        windowShell: harness.createWindowShell().api,
    });
    assert.equal(postFailImg.querySelector(".media-viewer-meta-bar").hidden, true);
    unmountPostFail();

    // Background refresh overlapping an in-flight toggle must NOT be dropped by saveGeneration.
    let resolveVaultRefresh = null;
    let resolvePendingOverlapSave = null;
    harness.context.settings.get = () =>
        new Promise((resolve) => {
            resolveVaultRefresh = resolve;
        });
    harness.context.settings.set = () =>
        new Promise((resolve) => {
            resolvePendingOverlapSave = resolve;
        });
    harness.setVaultEpoch(2);
    harness.emitShellEvent("core:vault:opened", { event: { type: "vault_opened" }, seq: 30, vaultEpoch: 2 });
    imgContainer.querySelector('[data-action="info"]').click(); // flips local image toggle while refresh is in flight
    assert.equal(typeof resolveVaultRefresh, "function");
    resolveVaultRefresh({
        audio_show_metadata: false,
        image_show_metadata: true,
        video_show_metadata: false,
    });
    await flushMicrotasks();
    const postOverlapAud = harness.doc.createElement("div");
    const unmountPostOverlapAud = windowSpec.mount({
        container: postOverlapAud,
        launchParams: { relativePath: "media/song.mp3" },
        restoredState: null,
        windowId: "win-post-overlap-aud",
        windowShell: harness.createWindowShell().api,
    });
    assert.equal(
        postOverlapAud.querySelector(".media-viewer-meta-bar").hidden,
        true,
        "in-flight toggle save must not drop overlapping background vault refresh"
    );
    unmountPostOverlapAud();
    resolvePendingOverlapSave?.({
        bucket: "vault_shared",
        bucketEntries: { image_show_metadata: false },
        effectiveEntries: { audio_show_metadata: false, image_show_metadata: false, video_show_metadata: false },
        scope: { kind: "plugin", name: "app-media" },
    });
    await flushMicrotasks();

    unmountImg();
    unmountVid();
});

test("video and audio players share unified HUD controls, bottom fullscreen placement, and context-specific More menus", async (t) => {
    const doc = createMockDocument();
    const makeMockWindowShell = () => {
        let mode = "normal";
        /** @type {Set<(detail: { mode: string, previousMode: string }) => void>} */
        const listeners = new Set();
        return {
            exitPresentationMode() {
                const previousMode = mode;
                mode = "normal";
                for (const listener of listeners) {
                    listener({ mode, previousMode });
                }
                return mode;
            },
            getPresentationMode: () => mode,
            onPresentationModeChange(callback) {
                listeners.add(callback);
                return () => listeners.delete(callback);
            },
            setPresentationMode(nextMode) {
                const previousMode = mode;
                mode = nextMode;
                for (const listener of listeners) {
                    listener({ mode, previousMode });
                }
                return mode;
            },
        };
    };

    const transport = {
        resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
    };

    // 1. Video player bottom HUD includes -10s / +10s seek buttons and fullscreen (F), and top bar omits fullscreen.
    const videoHost = doc.createElement("div");
    doc.body.appendChild(videoHost);
    const videoWinShell = makeMockWindowShell();
    const videoCtrl = createVideoViewportController({
        container: videoHost,
        documentObject: doc,
        file: {
            fileName: "clip.mp4",
            mimeType: "video/mp4",
            relativePath: "media/clip.mp4",
            sizeBytes: 4096,
        },
        globalObject: { document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        transport,
        ui: STRATOMICON_UI,
        windowShell: videoWinShell,
    });
    t.after(() => videoCtrl.dispose());

    videoCtrl.elements.video.duration = 120;
    videoCtrl.elements.video.currentTime = 30;
    videoCtrl.elements.video.dispatchEvent({ type: "loadedmetadata" });

    assert.equal(
        videoCtrl.elements.toolbar.querySelector('[data-action="fullscreen"]') === null,
        true,
        "video top toolbar must not contain fullscreen button"
    );
    assert.equal(
        videoCtrl.elements.hud.querySelector('[data-action="fullscreen"]') !== null,
        true,
        "video bottom HUD must contain fullscreen button"
    );
    assert.equal(
        videoCtrl.elements.hud.querySelector('[data-action="skip-back"]') !== null,
        true,
        "video bottom HUD must contain -10s skip-back button"
    );
    assert.equal(
        videoCtrl.elements.hud.querySelector('[data-action="skip-forward"]') !== null,
        true,
        "video bottom HUD must contain +10s skip-forward button"
    );

    videoCtrl.elements.skipForwardButton.click();
    assert.equal(videoCtrl.elements.video.currentTime, 40);
    videoCtrl.elements.skipBackButton.click();
    assert.equal(videoCtrl.elements.video.currentTime, 30);

    videoCtrl.elements.shell.dispatchEvent({
        key: "f",
        preventDefault() {},
        target: videoCtrl.elements.shell,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(videoWinShell.getPresentationMode(), "os-fullscreen");

    // 2. Audio player matches Video structure: stage frame + floating bottom HUD with -10s/+10s/fullscreen, zero top-bar fullscreen.
    const audioHost = doc.createElement("div");
    doc.body.appendChild(audioHost);
    const audioWinShell = makeMockWindowShell();
    const audioCtrl = createAudioViewportController({
        container: audioHost,
        documentObject: doc,
        file: {
            fileName: "song.mp3",
            mimeType: "audio/mpeg",
            relativePath: "media/song.mp3",
            sizeBytes: 4096,
        },
        globalObject: { document: doc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        transport,
        ui: STRATOMICON_UI,
        windowShell: audioWinShell,
    });
    t.after(() => audioCtrl.dispose());

    assert.equal(
        audioCtrl.elements.toolbar.querySelector('[data-action="fullscreen"]') === null,
        true,
        "audio top toolbar must omit fullscreen button"
    );
    assert.equal(
        audioCtrl.elements.hud.querySelector('[data-action="fullscreen"]') !== null,
        true,
        "audio bottom HUD must contain fullscreen button"
    );
    assert.equal(
        audioCtrl.elements.stageFrame !== null &&
            audioCtrl.elements.stageFrame.contains(audioCtrl.elements.stage) &&
            audioCtrl.elements.stageFrame.contains(audioCtrl.elements.hud),
        true,
        "audio viewport must use stageFrame wrapping stage and floating bottom HUD like video"
    );
    assert.equal(
        audioCtrl.elements.playPauseButton.classList.contains("audio-hud-play-btn"),
        false,
        "audio play/pause button must match video HUD styling"
    );

    // Clicking audio bottom HUD fullscreen enters fullscreen; pressing F exits.
    audioCtrl.elements.fullscreenButton.click();
    await flushMicrotasks();
    assert.equal(audioWinShell.getPresentationMode(), "os-fullscreen");
    audioCtrl.elements.shell.dispatchEvent({
        key: "f",
        preventDefault() {},
        target: audioCtrl.elements.shell,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(audioWinShell.getPresentationMode(), "normal");

    // 3. Audio More menu exposes only audio-relevant actions (no video-only transforms or redundant skip items).
    audioCtrl.openMoreMenu();
    const audioMenuActions = [...doc.body.querySelectorAll(".media-overflow-item")].map((el) =>
        el.getAttribute("data-action")
    );
    assert.equal(audioMenuActions.includes("copy-timestamp"), true);
    assert.equal(audioMenuActions.includes("reset"), true);
    assert.equal(audioMenuActions.includes("mode-os-fullscreen"), true);
    assert.equal(audioMenuActions.includes("open-external"), true);
    assert.equal(audioMenuActions.includes("reveal"), true);
    assert.equal(audioMenuActions.includes("seek-back-10"), false);
    assert.equal(audioMenuActions.includes("seek-forward-10"), false);
    assert.equal(audioMenuActions.includes("rotate-cw"), false);
    assert.equal(audioMenuActions.includes("snapshot"), false);
});

test("audio_viewport embedded artwork option defaults to false, loads cover on toggle, revokes Blob URLs, and falls back to info", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    // Minimal valid ID3v2.3 MP3 header containing an APIC Front Cover with a valid 16-byte PNG signature.
    const pngPayload = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const mimeBytes = new TextEncoder().encode("image/png\0");
    const apicBody = new Uint8Array(1 + mimeBytes.length + 1 + 1 + pngPayload.length);
    apicBody[0] = 0x00; // ISO-8859-1
    apicBody.set(mimeBytes, 1);
    apicBody[1 + mimeBytes.length] = 0x03; // Front Cover
    apicBody[1 + mimeBytes.length + 1] = 0x00; // empty description
    apicBody.set(pngPayload, 1 + mimeBytes.length + 2);
    const frameHeader = new Uint8Array(10);
    frameHeader.set(new TextEncoder().encode("APIC"), 0);
    frameHeader[4] = (apicBody.length >>> 24) & 0xff;
    frameHeader[5] = (apicBody.length >>> 16) & 0xff;
    frameHeader[6] = (apicBody.length >>> 8) & 0xff;
    frameHeader[7] = apicBody.length & 0xff;
    const tagSize = frameHeader.length + apicBody.length;
    const mp3WithArt = new Uint8Array(10 + tagSize);
    mp3WithArt.set(new TextEncoder().encode("ID3"), 0);
    mp3WithArt[3] = 3;
    mp3WithArt[4] = 0;
    mp3WithArt[5] = 0;
    mp3WithArt[6] = (tagSize >>> 21) & 0x7f;
    mp3WithArt[7] = (tagSize >>> 14) & 0x7f;
    mp3WithArt[8] = (tagSize >>> 7) & 0x7f;
    mp3WithArt[9] = tagSize & 0x7f;
    mp3WithArt.set(frameHeader, 10);
    mp3WithArt.set(apicBody, 20);

    let rangeReads = 0;
    let blobSeq = 0;
    /** @type {Array<string>} */
    const createdBlobUrls = [];
    /** @type {Array<string>} */
    const revokedBlobUrls = [];
    const mockUrlBridge = {
        createObjectURL() {
            blobSeq += 1;
            const url = `blob:mock-art-${blobSeq}`;
            createdBlobUrls.push(url);
            return url;
        },
        revokeObjectURL(url) {
            revokedBlobUrls.push(url);
        },
    };
    const loggedWarnings = [];

    assert.equal(
        normalizeMediaPreferences({}).audioShowEmbeddedArtwork,
        false,
        "audioShowEmbeddedArtwork must default to false"
    );
    assert.equal(
        normalizeMediaPreferences({ audio_show_embedded_artwork: true }).audioShowEmbeddedArtwork,
        true
    );

    const controller = createAudioViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "cover-song.mp3",
            mimeType: "audio/mpeg",
            relativePath: "audio/cover-song.mp3",
            sizeBytes: mp3WithArt.length,
        },
        globalObject: { Blob, URL: mockUrlBridge, document: doc },
        log: {
            warn(event, fields, message) {
                loggedWarnings.push({ event, fields, message });
            },
        },
        preferences: normalizeMediaPreferences({}),
        transport: {
            async readVaultFileRange(_path, start, end) {
                rangeReads += 1;
                return {
                    bytes: mp3WithArt.slice(start, Math.min(mp3WithArt.length, end + 1)),
                    totalBytes: mp3WithArt.length,
                };
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());
    await flushMicrotasks();

    // Default false: zero artwork reads, info view shown, artwork image hidden.
    assert.equal(rangeReads, 0, "must not read artwork bytes while option is disabled");
    assert.equal(controller.elements.stage.getAttribute("data-has-artwork"), "false");
    assert.equal(controller.elements.infoSurface.hidden, false);
    assert.equal(controller.elements.artworkImage.hidden, true);

    // Live enable preference -> extracts artwork, hides info surface, displays artwork Blob URL.
    controller.applyPreferences({ audio_show_embedded_artwork: true });
    await flushMicrotasks();
    assert.equal(rangeReads > 0, true);
    assert.equal(createdBlobUrls.length, 1);
    assert.equal(controller.elements.stage.getAttribute("data-has-artwork"), "true");
    assert.equal(controller.elements.infoSurface.hidden, true);
    assert.equal(controller.elements.artworkImage.hidden, false);
    assert.equal(controller.elements.artworkImage.src, createdBlobUrls[0]);

    // Image decode failure revokes Blob URL, logs diagnostic, and falls back cleanly to info surface.
    controller.elements.artworkImage.dispatchEvent({ type: "error" });
    assert.equal(controller.elements.stage.getAttribute("data-has-artwork"), "false");
    assert.equal(controller.elements.infoSurface.hidden, false);
    assert.equal(controller.elements.artworkImage.hidden, true);
    assert.equal(revokedBlobUrls.includes(createdBlobUrls[0]), true);
    assert.equal(
        loggedWarnings.some((entry) => entry.event === "media.audio_artwork_decode_failed"),
        true
    );

    // Re-load with option enabled, then trimMemory revokes Blob URL, and restoreIfTrimmed reloads artwork.
    controller.reload(2);
    await flushMicrotasks();
    assert.equal(createdBlobUrls.length, 2);
    assert.equal(controller.elements.stage.getAttribute("data-has-artwork"), "true");

    controller.trimMemory();
    assert.equal(revokedBlobUrls.includes(createdBlobUrls[1]), true);
    assert.equal(controller.elements.stage.getAttribute("data-has-artwork"), "false");

    controller.restoreIfTrimmed();
    await flushMicrotasks();
    assert.equal(createdBlobUrls.length, 3);
    assert.equal(controller.elements.stage.getAttribute("data-has-artwork"), "true");

    // Live disable preference revokes active Blob URL and returns to info view.
    controller.applyPreferences({ audio_show_embedded_artwork: false });
    assert.equal(revokedBlobUrls.includes(createdBlobUrls[2]), true);
    assert.equal(controller.elements.stage.getAttribute("data-has-artwork"), "false");
    assert.equal(controller.elements.infoSurface.hidden, false);
    assert.equal(controller.elements.artworkImage.hidden, true);

    // Settings -> Media renders the audio embedded artwork toggle persisting audio_show_embedded_artwork.
    const harness = createFakeMediaShellHarness([]);
    const pluginHandle = await activateAppMedia(harness.context);
    t.after(() => pluginHandle.dispose());
    const settingsHost = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsHost);
    t.after(() => unmountSettings());
    const artworkToggle = settingsHost.querySelector("#settings-media-audio-artwork");
    assert.equal(artworkToggle !== null, true);
    assert.equal(artworkToggle.getAttribute("aria-checked"), "false");
    artworkToggle.click();
    await flushMicrotasks();
    assert.equal(harness.configStore.audio_show_embedded_artwork, true);
});

test("app-media emits precise codec, container, and delayed-probe error diagnostics across logs, image/stream loaders, and viewport banners", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string, message: string | null }>} */
    const logs = [];
    const log = {
        debug(event, fields, message = null) {
            logs.push({ event, fields, level: "debug", message });
        },
        error(event, fields, message = null) {
            logs.push({ event, fields, level: "error", message });
        },
        info(event, fields, message = null) {
            logs.push({ event, fields, level: "info", message });
        },
        warn(event, fields, message = null) {
            logs.push({ event, fields, level: "warn", message });
        },
    };

    const mp4VorbisReport = {
        audioTracks: [
            {
                bitDepth: null,
                bitrateKbps: 122,
                channels: 2,
                codecId: "mp4a.DD",
                codecName: "Vorbis",
                codecRfc6381: "vorbis",
                sampleRateHz: 44100,
            },
        ],
        bitrateKbps: 2058,
        container: "mp4",
        containerBrand: "isom",
        declaredMime: "video/mp4",
        detectedMime: "video/mp4",
        durationMs: 208_023,
        extension: ".mp4",
        extensionMismatch: false,
        image: null,
        issues: [],
        moovPlacement: "eof",
        sizeBytes: 53_506_798,
        subtitleTrackCount: 0,
        videoTracks: [
            {
                codecId: "avc1.640028",
                codecName: "H.264",
                codecRfc6381: "avc1.640028",
                fpsX100: 2500,
                height: 1080,
                width: 1920,
            },
        ],
    };

    // 1. Video viewport displays a non-blocking warn status banner when H.264 plays while Vorbis audio is unsupported,
    // and emits detailed structured fields + precise diagnostic message.
    const viewportHost = doc.createElement("div");
    const viewportGlobal = {
        document: doc,
        navigator: {
            mediaCapabilities: {
                async decodingInfo(config) {
                    return { supported: !config.audio };
                },
            },
        },
    };
    const controller = createVideoViewportController({
        container: viewportHost,
        documentObject: doc,
        file: {
            displayPath: "/home/stefan/Videos/private-clip.mp4",
            fileName: "private-clip.mp4",
            fileUrl: "stratomicon-plugin://localhost/system-file/token-xyz",
            mimeType: "video/mp4",
            probeMedia: async () => mp4VorbisReport,
            sizeBytes: mp4VorbisReport.sizeBytes,
            sourceKind: "system",
        },
        globalObject: viewportGlobal,
        log,
        preferences: normalizeMediaPreferences({}),
        transport: {},
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());
    controller.elements.video.canPlayType = (mime) => (mime.includes("vorbis") ? "" : "probably");
    controller.reload(1);
    await flushMicrotasks();

    const audioWarnLogs = logs.filter((entry) => entry.event === "media.video_audio_codec_unsupported");
    assert.equal(audioWarnLogs.length >= 1, true, "must emit media.video_audio_codec_unsupported");
    const latestAudioWarn = audioWarnLogs[audioWarnLogs.length - 1];
    assert.equal(latestAudioWarn.fields.reason, "can_play_and_decoding_unsupported");
    assert.equal(latestAudioWarn.fields.probedMime, 'audio/mp4; codecs="vorbis"');
    assert.equal(latestAudioWarn.fields.audioBitrateKbps, 122);
    assert.equal(latestAudioWarn.fields.containerBrand, "isom");
    assert.equal(latestAudioWarn.fields.detectedMime, "video/mp4");
    assert.equal(latestAudioWarn.fields.videoCodec, "H.264");
    const audioWarnMessage = String(latestAudioWarn.message ?? "");
    assert.equal(audioWarnMessage.includes("Vorbis (vorbis, tag mp4a.DD)"), true);
    assert.equal(audioWarnMessage.includes("2ch"), true);
    assert.equal(audioWarnMessage.includes("in MP4"), true);
    assert.equal(audioWarnMessage.includes("canPlayType=unsupported"), true);
    assert.equal(audioWarnMessage.includes("decodingInfo=false"), true);
    assert.equal(audioWarnMessage.includes('audio/mp4; codecs="vorbis"'), true);

    // Status banner must show warn tone and survive loadedmetadata for silent-audio playback.
    const statusBanner = viewportHost.querySelector(".media-viewer-status");
    assert.equal(statusBanner !== null, true);
    assert.equal(statusBanner.hidden, false, "unsupported audio warning banner must be visible");
    assert.equal(statusBanner.getAttribute("data-tone"), "warn");
    assert.equal(statusBanner.getAttribute("role"), "status");
    assert.equal(statusBanner.textContent.includes("Vorbis (vorbis, tag mp4a.DD)"), true);

    controller.elements.video.videoWidth = 1920;
    controller.elements.video.videoHeight = 1080;
    controller.elements.video.duration = 208;
    controller.elements.video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(statusBanner.hidden, false, "loadedmetadata must preserve active codec warning");
    assert.equal(statusBanner.getAttribute("data-tone"), "warn");

    // Fatal NotSupportedError play() rejection overrides warn banner with error tone and container/codec context.
    controller.elements.video.paused = true;
    controller.elements.video.play = () =>
        Promise.reject(Object.assign(new Error("The media resource is not suitable"), { name: "NotSupportedError" }));
    controller.play();
    await flushMicrotasks();
    assert.equal(statusBanner.hidden, false);
    assert.equal(statusBanner.getAttribute("data-tone"), "error");
    assert.equal(statusBanner.getAttribute("role"), "alert");
    assert.equal(statusBanner.textContent.includes("NotSupportedError"), true);
    assert.equal(statusBanner.textContent.includes("Vorbis (vorbis, tag mp4a.DD)"), true);

    // 2. Delayed probe refines fatal playback UI error with unsupported video codec & container issues,
    // emits media.video_codec_unsupported, and keeps media.video_playback_error count at 1.
    logs.length = 0;
    /** @type {Array<string>} */
    const delayedUiErrors = [];
    let resolveHevcProbe = null;
    const hevcVideoEl = doc.createElement("video");
    hevcVideoEl.canPlayType = (mime) => (mime.includes("hvc1") ? "" : "probably");
    const hevcLoader = createManagedVideoLoader({
        files: {
            probeVaultMedia() {
                return new Promise((resolve) => {
                    resolveHevcProbe = resolve;
                });
            },
        },
        globalObject: {
            document: doc,
            navigator: {
                mediaCapabilities: {
                    async decodingInfo(config) {
                        return { supported: !config.video };
                    },
                },
            },
        },
        log,
        onError: (message) => delayedUiErrors.push(message),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: hevcVideoEl,
    });
    t.after(() => hevcLoader.dispose());

    hevcLoader.load({ kind: "vault", relativePath: "clips/4k-hevc.mp4", sizeBytes: 64_000_000 });
    hevcVideoEl.error = { code: 4, message: "Format not supported" };
    hevcVideoEl.dispatchEvent({ type: "error" });
    assert.equal(delayedUiErrors.length, 1);
    assert.equal(
        delayedUiErrors[0].includes("32 MiB fallback limit"),
        true,
        "initial error must note size-limited fallback"
    );
    assert.equal(logs.filter((entry) => entry.event === "media.video_playback_error").length, 1);

    resolveHevcProbe({
        audioTracks: [
            {
                bitDepth: null,
                bitrateKbps: 192,
                channels: 2,
                codecId: "mp4a.40.2",
                codecName: "AAC-LC",
                codecRfc6381: "mp4a.40.2",
                sampleRateHz: 48000,
            },
        ],
        bitrateKbps: 8500,
        container: "mp4",
        containerBrand: "isom",
        declaredMime: "video/mp4",
        detectedMime: "video/mp4",
        durationMs: 60_000,
        extension: ".mp4",
        extensionMismatch: false,
        image: null,
        issues: ["missing_moov"],
        moovPlacement: null,
        sizeBytes: 64_000_000,
        subtitleTrackCount: 0,
        videoTracks: [
            {
                codecId: "hvc1.1.6.L120.B0",
                codecName: "HEVC",
                codecRfc6381: "hvc1.1.6.L120.B0",
                fpsX100: 2400,
                height: 2160,
                width: 3840,
            },
        ],
    });
    await flushMicrotasks();

    assert.equal(delayedUiErrors.length, 2, "delayed probe must refine visible UI error message");
    const refinedVideoError = delayedUiErrors[1];
    assert.equal(refinedVideoError.includes("HEVC (hvc1.1.6.L120.B0)"), true);
    assert.equal(refinedVideoError.includes("missing MP4 moov metadata atom"), true);
    assert.equal(refinedVideoError.includes("Use Open externally"), true);
    assert.equal(logs.filter((entry) => entry.event === "media.video_playback_error").length, 1);

    const videoCodecWarnLogs = logs.filter((entry) => entry.event === "media.video_codec_unsupported");
    assert.equal(videoCodecWarnLogs.length, 1, "must emit media.video_codec_unsupported");
    assert.equal(videoCodecWarnLogs[0].fields.videoCodec, "HEVC");
    assert.equal(videoCodecWarnLogs[0].fields.reason, "can_play_and_decoding_unsupported");
    assert.equal(
        videoCodecWarnLogs[0].fields.probedMime,
        'video/mp4; codecs="hvc1.1.6.L120.B0"'
    );

    const containerIssueLogs = logs.filter((entry) => entry.event === "media.video_container_issue");
    assert.equal(containerIssueLogs.length, 1);
    assert.equal(
        String(containerIssueLogs[0].message ?? "").includes("Missing MP4 moov metadata atom"),
        true
    );

    // 3. When probe resolves BEFORE error, playback error log message itself includes container & codec details.
    logs.length = 0;
    const preProbedErrors = [];
    const preProbedVideoEl = doc.createElement("video");
    preProbedVideoEl.canPlayType = (mime) => (mime.includes("hvc1") ? "" : "probably");
    const preProbedLoader = createManagedVideoLoader({
        files: {
            async probeVaultMedia() {
                return {
                    ...mp4VorbisReport,
                    videoTracks: [
                        {
                            codecId: "hvc1.1.6.L120.B0",
                            codecName: "HEVC",
                            codecRfc6381: "hvc1.1.6.L120.B0",
                            fpsX100: 2400,
                            height: 2160,
                            width: 3840,
                        },
                    ],
                };
            },
        },
        globalObject: viewportGlobal,
        log,
        onError: (message) => preProbedErrors.push(message),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: preProbedVideoEl,
    });
    t.after(() => preProbedLoader.dispose());

    preProbedLoader.load({
        kind: "vault",
        relativePath: "clips/hevc-vorbis.mp4",
        sizeBytes: mp4VorbisReport.sizeBytes,
    });
    await flushMicrotasks();
    preProbedVideoEl.error = { code: 4, message: "Codec unsupported" };
    preProbedVideoEl.dispatchEvent({ type: "error" });

    const preProbedErrLog = logs.find((entry) => entry.event === "media.video_playback_error");
    assert.equal(preProbedErrLog !== undefined, true);
    const preProbedErrMsg = String(preProbedErrLog.message ?? "");
    assert.equal(
        preProbedErrMsg.includes("HEVC (hvc1.1.6.L120.B0) · 3840x2160 · 24 fps [unsupported]"),
        true
    );
    assert.equal(
        preProbedErrMsg.includes("Vorbis (vorbis, tag mp4a.DD) · 2ch · 44.1 kHz · 122 kbps [unsupported]"),
        true
    );
    assert.equal(preProbedErrLog.fields.videoCodecId, "hvc1.1.6.L120.B0");
    assert.equal(preProbedErrLog.fields.audioCodecId, "mp4a.DD");
    assert.equal(preProbedErrLog.fields.audioChannels, 2);

    // 4. Image loader surfaces probed extension mismatch / format details in UI error and log message
    // without leaking paths or tokens.
    logs.length = 0;
    /** @type {Array<string>} */
    const imageErrors = [];
    const imgEl = doc.createElement("img");
    const imgLoader = createManagedImageLoader({
        globalObject: { document: doc },
        imageElement: imgEl,
        log,
        onError: (message) => imageErrors.push(message),
        scope: "workspace",
    });
    t.after(() => imgLoader.dispose());

    imgLoader.load({
        displayPath: "/home/stefan/Photos/secret-holiday.jpg",
        fileName: "secret-holiday.jpg",
        fileUrl: "stratomicon-plugin://localhost/system-file/secret-token-999",
        kind: "system",
        mimeType: "image/jpeg",
        probeMedia: async () => ({
            audioTracks: [],
            bitrateKbps: null,
            container: "heif",
            containerBrand: "heic",
            declaredMime: "image/jpeg",
            detectedMime: "image/heic",
            durationMs: null,
            extension: ".jpg",
            extensionMismatch: true,
            image: {
                animated: false,
                bitDepth: 10,
                colorSpace: "YCbCr",
                compression: "HEVC",
                format: "heif",
                frameCountHint: null,
                hasAlpha: false,
                height: 3024,
                width: 4032,
            },
            issues: ["container_extension_mismatch"],
            moovPlacement: null,
            sizeBytes: 3_200_000,
            subtitleTrackCount: 0,
            videoTracks: [],
        }),
        readBase64: async () => null,
    });
    await flushMicrotasks();
    imgEl.dispatchEvent({ type: "error" });
    await flushMicrotasks();

    assert.equal(imageErrors.length >= 1, true);
    const lastImageUiError = imageErrors[imageErrors.length - 1];
    assert.equal(lastImageUiError.includes(".jpg"), true);
    assert.equal(lastImageUiError.includes("HEIF"), true);
    assert.equal(lastImageUiError.includes("HEVC"), true);
    assert.equal(lastImageUiError.includes("secret-holiday"), false);

    const imgErrLog = logs.find((entry) => entry.event === "media.image_load_error");
    assert.equal(imgErrLog !== undefined, true);
    assert.equal(String(imgErrLog.message ?? "").includes("HEIF"), true);
    assert.equal(String(imgErrLog.message ?? "").includes("extension mismatch"), true);
    assert.equal(JSON.stringify(imgErrLog).includes("secret-token-999"), false);
    assert.equal(JSON.stringify(imgErrLog).includes("secret-holiday"), false);
});

test("media_security enforces local URL allowlist, pre-decode Base64 caps, MIME magic-byte verification, safe video CORS, and canvas bounds", () => {
    const allowedUrls = [
        "/api/files/raw/media/photo.png",
        "blob:local-preview-1",
        "stratomicon-plugin://localhost/vault/media/photo.png",
        "stratomicon-plugin://localhost/system-file/token-abc",
        "http://stratomicon-plugin.localhost/vault/media/photo.png",
        "https://stratomicon-plugin.localhost/system-file/token-abc",
        "http://127.0.0.1:45678/media/tok/vault/clip.mp4",
        "http://[::1]:4173/api/files/raw/clip.mp4",
        "http://localhost:4173/api/files/raw/track.mp3",
    ];
    for (const url of allowedUrls) {
        assert.equal(isSafeLocalMediaUrl(url), true, `must allow local URL: ${url}`);
    }

    const rejectedUrls = [
        "",
        "javascript:alert(1)",
        "data:image/png;base64,iVBORw0KGgo=",
        "file:///etc/passwd",
        "https://evil.example/image.png",
        "http://evil.example/video.mp4",
        "https://127.0.0.1:4173/api/files/raw/clip.mp4",
        "//evil.example/photo.png",
        "/api/files\\evil.png",
        "http://127.0.0.1/clip\n.mp4",
        "http://user:pass@127.0.0.1/clip.mp4",
        "stratomicon-plugin://localhost/sandbox",
        "stratomicon-plugin://evil.example/vault/a.png",
        "stratomicon-plugin://system-file/token-1",
        "stratomicon://vault/a.png",
    ];
    for (const url of rejectedUrls) {
        assert.equal(isSafeLocalMediaUrl(url), false, `must reject unsafe URL: ${url}`);
    }

    // Video CORS enables anonymous for same-origin and stratomicon-plugin://, never raw Linux loopback http://127.0.0.1.
    assert.equal(canUseAnonymousCrossOriginForVideoUrl("/api/files/raw/clip.mp4"), true);
    assert.equal(canUseAnonymousCrossOriginForVideoUrl("blob:video-1"), true);
    assert.equal(canUseAnonymousCrossOriginForVideoUrl("stratomicon-plugin://localhost/vault/clip.mp4"), true);
    assert.equal(canUseAnonymousCrossOriginForVideoUrl("http://stratomicon-plugin.localhost/vault/clip.mp4"), true);
    assert.equal(canUseAnonymousCrossOriginForVideoUrl("http://127.0.0.1:45678/media/tok/vault/clip.mp4"), false);
    assert.equal(canUseAnonymousCrossOriginForVideoUrl("http://localhost:4173/api/files/raw/clip.mp4"), false);

    // Pre-decode Base64 byte cap.
    assert.equal(isWithinBase64ByteCap("A".repeat(16), 12), true);
    assert.equal(isWithinBase64ByteCap("A".repeat(25), 12), false);

    // MIME allowlist + magic-byte verification blocks disguised HTML/SVG payloads.
    const htmlBytes = new TextEncoder().encode("<!doctype html><html><script>alert(1)</script></html>");
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    assert.equal(resolveSafeMediaBlobMime("image", "text/html", "evil.html", htmlBytes), "application/octet-stream");
    assert.equal(resolveSafeMediaBlobMime("image", "application/xhtml+xml", "evil.xhtml", htmlBytes), "application/octet-stream");
    assert.equal(resolveSafeMediaBlobMime("image", "image/svg+xml", "disguised.svg", htmlBytes), "application/octet-stream");
    assert.equal(resolveSafeMediaBlobMime("image", "image/svg+xml", "not-svg.png", svgBytes), "application/octet-stream");
    assert.equal(resolveSafeMediaBlobMime("image", "image/svg+xml", "icon.svg", svgBytes), "image/svg+xml");
    assert.equal(resolveSafeMediaBlobMime("image", "text/html", "spoofed.png", PNG_HEADER_BYTES), "image/png");
    assert.equal(resolveSafeMediaBlobMime("video", "text/html", "clip.mp4"), "video/mp4");
    assert.equal(resolveSafeMediaBlobMime("video", "text/html", "clip.wmv"), "video/x-ms-wmv");
    assert.equal(resolveSafeMediaBlobMime("video", "video/x-ms-wmv", "clip.wmv"), "video/x-ms-wmv");
    assert.equal(resolveSafeMediaBlobMime("video", "video/x-ms-asf", "clip.wmv"), "video/x-ms-asf");
    assert.equal(resolveSafeMediaBlobMime("audio", "image/svg+xml", "track.mp3"), "audio/mpeg");
    assert.equal(isSafeRasterArtworkMime("image/png"), true);
    assert.equal(isSafeRasterArtworkMime("image/svg+xml"), false);
    assert.equal(isSafeRasterArtworkMime("text/html"), false);

    // Canvas export dimension and pixel caps.
    assert.equal(clampCanvasExportDimensions(0, 100), null);
    assert.equal(clampCanvasExportDimensions(Number.NaN, 100), null);
    const normal = clampCanvasExportDimensions(1920, 1080);
    assert.deepEqual(normal, { clamped: false, height: 1080, width: 1920 });
    const huge = clampCanvasExportDimensions(16000, 12000);
    assert.ok(huge !== null);
    assert.equal(huge.clamped, true);
    assert.equal(huge.width <= MAX_MEDIA_CANVAS_DIMENSION, true);
    assert.equal(huge.height <= MAX_MEDIA_CANVAS_DIMENSION, true);
    assert.equal(huge.width * huge.height <= MAX_MEDIA_CANVAS_PIXELS, true);
});

test("app-media enforces image/video URL & Base64 cap security, subtitle caps, canvas clamping, rAF ResizeObserver, grant revocation, and trace logs", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const recordedLogs = [];
    const logSpy = {
        debug(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "debug" });
        },
        error(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "error" });
        },
        info(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "info" });
        },
        trace(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "trace" });
        },
        warn(event, fields) {
            recordedLogs.push({ event, fields: fields ?? {}, level: "warn" });
        },
    };

    // 1. Image loader blocks unsafe URLs, enforces pre-decode Base64 cap before atob, and emits media.image.load trace.
    let atobCalls = 0;
    const imgEl = doc.createElement("img");
    const imgErrors = [];
    let currentImageUrl = "https://evil.example/leak.png";
    const oversizedBase64 = "A".repeat(45_000_000);
    const imgLoader = createManagedImageLoader({
        globalObject: /** @type {any} */ ({
            Blob,
            URL: { createObjectURL: () => "blob:should-not-create", revokeObjectURL() {} },
            atob(input) {
                atobCalls += 1;
                return globalThis.atob(input);
            },
            document: doc,
            performance: { now: () => 100 },
        }),
        imageElement: imgEl,
        log: /** @type {any} */ (logSpy),
        onError: (msg) => imgErrors.push(msg),
        skipProbe: true,
        transport: {
            async readVaultFileBase64() {
                return { bytesBase64: oversizedBase64, mimeType: "image/png" };
            },
            resolveVaultFileUrl: () => currentImageUrl,
        },
    });
    t.after(() => imgLoader.dispose());

    imgLoader.load("private/secret.png");
    assert.equal(imgEl.src || "", "", "unsafe remote image URL must be blocked");
    assert.equal(
        recordedLogs.some((entry) => entry.event === "media.image_url_blocked"),
        true
    );

    currentImageUrl = null;
    imgLoader.load("private/huge-omitted-size.png");
    await flushMicrotasks();
    assert.equal(atobCalls, 0, "oversized image Base64 must be rejected BEFORE calling atob");
    assert.equal(
        recordedLogs.some((entry) => entry.event === "media.image_fallback_limit"),
        true
    );

    currentImageUrl = "stratomicon-plugin://localhost/vault/private/secret.png";
    imgLoader.load("private/secret.png");
    imgEl.naturalWidth = 640;
    imgEl.naturalHeight = 480;
    imgEl.dispatchEvent({ type: "load" });
    const imageTrace = recordedLogs.find((entry) => entry.event === "media.image.load" && entry.level === "trace");
    assert.equal(imageTrace !== undefined, true, "must emit media.image.load trace");
    assert.equal(typeof imageTrace.fields.duration_ms, "number");
    assert.equal(JSON.stringify(imageTrace).includes("secret.png"), false, "trace must omit paths");

    // 2. Video loader rejects remote https://, omits crossOrigin on Linux loopback http://127.0.0.1,
    //    sets anonymous on stratomicon-plugin://, enforces pre-decode Base64 cap when sizeBytes=0, and emits media.video.load trace.
    const videoEl = doc.createElement("video");
    let videoAtobCalls = 0;
    let videoDirectUrl = "https://evil.example/video.mp4";
    const videoLoader = createManagedVideoLoader({
        globalObject: /** @type {any} */ ({
            Blob,
            URL: { createObjectURL: () => "blob:v-1", revokeObjectURL() {} },
            atob(input) {
                videoAtobCalls += 1;
                return globalThis.atob(input);
            },
            document: doc,
            performance: { now: () => 250 },
        }),
        log: /** @type {any} */ (logSpy),
        transport: {
            async readVaultFileBase64() {
                return { bytesBase64: oversizedBase64, mimeType: "video/mp4" };
            },
            resolveVaultFileUrl: () => videoDirectUrl,
        },
        videoElement: videoEl,
    });
    t.after(() => videoLoader.dispose());

    videoLoader.load({ kind: "vault", relativePath: "clips/bad.mp4", sizeBytes: 0 });
    assert.equal(videoEl.src || "", "", "remote https:// video URL must be rejected");

    videoDirectUrl = null;
    videoLoader.load({ kind: "vault", relativePath: "clips/huge-zero-size.mp4", sizeBytes: 0 });
    await flushMicrotasks();
    assert.equal(videoAtobCalls, 0, "oversized video Base64 with sizeBytes=0 must fail BEFORE atob");

    videoDirectUrl = "http://127.0.0.1:45678/media/session-tok/vault/clips/demo.mp4";
    videoLoader.load({ kind: "vault", relativePath: "clips/demo.mp4", sizeBytes: 2048 });
    assert.equal(
        videoEl.crossOrigin === null || videoEl.crossOrigin === undefined,
        true,
        "Linux loopback video stream must NOT set crossOrigin='anonymous'"
    );

    videoDirectUrl = "stratomicon-plugin://localhost/vault/clips/demo.mp4";
    videoLoader.load({ kind: "vault", relativePath: "clips/demo.mp4", sizeBytes: 2048 });
    assert.equal(videoEl.crossOrigin, "anonymous", "stratomicon-plugin:// video should enable anonymous CORS");
    videoEl.videoWidth = 1280;
    videoEl.videoHeight = 720;
    videoEl.duration = 42;
    videoEl.dispatchEvent({ type: "loadedmetadata" });
    const videoTrace = recordedLogs.find((entry) => entry.event === "media.video.load" && entry.level === "trace");
    assert.equal(videoTrace !== undefined, true, "must emit media.video.load trace");
    assert.equal(typeof videoTrace.fields.duration_ms, "number");
    assert.equal(JSON.stringify(videoTrace).includes("demo.mp4"), false);

    // 3. Video viewport caps companion tracks at 16, blocks unsafe track URLs, clamps oversized canvas snapshots,
    //    coalesces ResizeObserver via rAF, cancels on trimMemory/dispose, and emits media.video.snapshot trace.
    const rafQueue = new Map();
    let rafSeq = 0;
    const cancelledRafIds = [];
    let resizeTrigger = null;
    class TrackingResizeObserver {
        constructor(callback) {
            resizeTrigger = callback;
        }
        disconnect() {}
        observe() {}
    }

    const capturedCanvasSizes = [];
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const el = origCreateElement(tagName);
        if (String(tagName).toLowerCase() === "canvas") {
            el.getContext = () => ({
                drawImage() {
                    capturedCanvasSizes.push({ height: el.height, width: el.width });
                },
            });
            el.toBlob = (cb) =>
                cb({
                    async arrayBuffer() {
                        return PNG_HEADER_BYTES.buffer;
                    },
                });
        }
        return el;
    };

    const videoHost = doc.createElement("div");
    const twentyTracks = Array.from({ length: 20 }, (_, idx) => ({
        isDefault: idx === 0,
        label: `Track ${idx}`,
        relativePath: idx === 1 ? "clips/evil.vtt" : `clips/sub-${idx}.vtt`,
        srclang: "en",
    }));
    const videoViewport = createVideoViewportController({
        container: videoHost,
        documentObject: doc,
        file: { fileName: "ultra.mp4", relativePath: "clips/ultra.mp4", sizeBytes: 4096 },
        files: /** @type {any} */ ({
            async createBinaryVaultFile(relativePath) {
                return { relativePath };
            },
        }),
        globalObject: /** @type {any} */ ({
            Blob,
            ResizeObserver: TrackingResizeObserver,
            URL,
            btoa: globalThis.btoa,
            cancelAnimationFrame(id) {
                cancelledRafIds.push(id);
                rafQueue.delete(id);
            },
            document: doc,
            performance: { now: () => 500 },
            requestAnimationFrame(fn) {
                const id = ++rafSeq;
                rafQueue.set(id, fn);
                return id;
            },
        }),
        log: /** @type {any} */ (logSpy),
        shell: /** @type {any} */ ({ getVaultEpoch: () => 1, notify() {} }),
        subtitleTracks: twentyTracks,
        transport: {
            resolveVaultFileUrl(path) {
                if (path === "clips/evil.vtt") {
                    return "https://evil.example/sub.vtt";
                }
                return `stratomicon-plugin://localhost/vault/${path}`;
            },
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => videoViewport.dispose());

    const mountedTracks = videoViewport.elements.video.querySelectorAll("track");
    assert.equal(
        mountedTracks.length,
        MAX_COMPANION_SUBTITLE_TRACKS - 1,
        "subtitle tracks must cap at 16 and exclude unsafe URLs"
    );
    assert.equal(
        recordedLogs.some((entry) => entry.event === "media.video_subtitle_url_blocked"),
        true
    );

    // Oversized video frame snapshot is clamped to canvas pixel/dimension caps and logs media.video.snapshot trace.
    videoViewport.elements.video.videoWidth = 16000;
    videoViewport.elements.video.videoHeight = 12000;
    videoViewport.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "s",
        preventDefault() {},
        target: videoViewport.elements.shell,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(capturedCanvasSizes.length, 1);
    assert.equal(capturedCanvasSizes[0].width <= MAX_MEDIA_CANVAS_DIMENSION, true);
    assert.equal(capturedCanvasSizes[0].height <= MAX_MEDIA_CANVAS_DIMENSION, true);
    assert.equal(
        capturedCanvasSizes[0].width * capturedCanvasSizes[0].height <= MAX_MEDIA_CANVAS_PIXELS,
        true
    );
    const snapshotTrace = recordedLogs.find(
        (entry) => entry.event === "media.video.snapshot" && entry.level === "trace"
    );
    assert.equal(snapshotTrace !== undefined, true, "must emit media.video.snapshot trace");
    assert.equal(snapshotTrace.fields.clamped, true);
    assert.equal(typeof snapshotTrace.fields.duration_ms, "number");

    // Multiple ResizeObserver notifications coalesce to 1 rAF and cancel cleanly on trimMemory().
    const rafBeforeVideoResize = rafQueue.size;
    resizeTrigger?.();
    resizeTrigger?.();
    resizeTrigger?.();
    assert.equal(
        rafQueue.size - rafBeforeVideoResize,
        1,
        "rapid ResizeObserver bursts must coalesce into 1 rAF"
    );
    videoViewport.trimMemory();
    assert.equal(
        rafQueue.size,
        rafBeforeVideoResize,
        "trimMemory() must cancel pending ResizeObserver rAF"
    );
    assert.equal(cancelledRafIds.length >= 1, true);

    // 4. Image viewport clamps oversized copyCurrentImage canvas and cancels rAF ResizeObserver on trimMemory/dispose.
    const imageHost = doc.createElement("div");
    let imageResizeTrigger = null;
    class ImageResizeObserver {
        constructor(callback) {
            imageResizeTrigger = callback;
        }
        disconnect() {}
        observe() {}
    }
    const imageRafQueue = new Map();
    const imageCancelledRaf = [];
    let imageRafSeq = 0;
    const imageViewport = createImageViewportController({
        container: imageHost,
        documentObject: doc,
        file: { fileName: "huge.png", relativePath: "photos/huge.png", sizeBytes: 1024 },
        globalObject: /** @type {any} */ ({
            Blob,
            ResizeObserver: ImageResizeObserver,
            URL,
            btoa: globalThis.btoa,
            cancelAnimationFrame(id) {
                imageCancelledRaf.push(id);
                imageRafQueue.delete(id);
            },
            document: doc,
            requestAnimationFrame(fn) {
                const id = ++imageRafSeq;
                imageRafQueue.set(id, fn);
                return id;
            },
        }),
        shell: /** @type {any} */ ({
            clipboard: { async writeImage() { return true; } },
            getVaultEpoch: () => 1,
            notify() {},
        }),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => imageViewport.dispose());

    imageViewport.elements.image.naturalWidth = 14000;
    imageViewport.elements.image.naturalHeight = 14000;
    imageViewport.elements.image.dispatchEvent({ type: "load" });
    imageViewport.elements.copyImageButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const lastImageCanvas = capturedCanvasSizes[capturedCanvasSizes.length - 1];
    assert.equal(lastImageCanvas.width <= MAX_MEDIA_CANVAS_DIMENSION, true);
    assert.equal(lastImageCanvas.width * lastImageCanvas.height <= MAX_MEDIA_CANVAS_PIXELS, true);

    const rafBeforeImageResize = imageRafQueue.size;
    imageResizeTrigger?.();
    imageResizeTrigger?.();
    assert.equal(
        imageRafQueue.size - rafBeforeImageResize,
        1,
        "image ResizeObserver must coalesce via rAF"
    );
    imageViewport.trimMemory();
    assert.equal(
        imageRafQueue.size,
        rafBeforeImageResize,
        "image trimMemory must cancel pending ResizeObserver rAF"
    );
    assert.equal(imageCancelledRaf.length >= 1, true);

    // 5. media_viewer_workspace revokes invalid systemFile descriptors (missing displayPath) and cleans up overwritten windowId panes.
    const revokedBadGrants = [];
    const revokedFirstPaneGrants = [];
    const workspace = createMediaViewerWorkspaceController({
        context: /** @type {any} */ ({
            files: null,
            log: logSpy,
            shell: { getVaultEpoch: () => 1, notify() {} },
            signal: new AbortController().signal,
            transport: {
                async listVaultFiles() {
                    return [];
                },
                resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
            },
            ui: STRATOMICON_UI,
        }),
        documentObject: doc,
        getPreferences: () => normalizeMediaPreferences({}),
        globalObject: /** @type {any} */ ({ Blob, URL, document: doc }),
        onStateChanged() {},
    });
    t.after(() => workspace.dispose());

    const makeWinShell = () => ({
        setHeaderBadge() {},
        setSubtitle() {},
        setTitle() {},
    });

    // Invalid launch systemFile (missing displayPath) must still have its live revoke() invoked.
    workspace.mount({
        container: doc.createElement("div"),
        launchParams: {
            systemFile: {
                displayPath: "",
                grantToken: "bad-grant-launch",
                async revoke() {
                    revokedBadGrants.push("launch");
                },
            },
        },
        restoredState: null,
        windowId: "win-bad-grant",
        windowShell: makeWinShell(),
    });
    await flushMicrotasks();
    assert.deepEqual(revokedBadGrants, ["launch"], "invalid launch systemFile must be revoked");

    // Invalid openSystemFile payload must also revoke raw systemFile.
    workspace.openSystemFile({
        systemFile: {
            displayPath: "",
            grantToken: "bad-grant-open",
            async revoke() {
                revokedBadGrants.push("open");
            },
        },
        windowId: "win-bad-grant",
    });
    await flushMicrotasks();
    assert.deepEqual(revokedBadGrants, ["launch", "open"], "invalid openSystemFile must be revoked");

    // Mounting duplicate windowId must dispose existing pane (revoking its grant cleanly) before overwriting.
    workspace.mount({
        container: doc.createElement("div"),
        launchParams: {
            systemFile: {
                displayPath: "/tmp/first.png",
                fileName: "first.png",
                fileUrl: "stratomicon-plugin://localhost/system-file/grant-first",
                grantToken: "grant-first",
                mimeType: "image/png",
                async revoke() {
                    revokedFirstPaneGrants.push("grant-first");
                },
                sizeBytes: 100,
            },
        },
        restoredState: null,
        windowId: "win-dup",
        windowShell: makeWinShell(),
    });
    workspace.mount({
        container: doc.createElement("div"),
        launchParams: { relativePath: "photos/second.png" },
        restoredState: null,
        windowId: "win-dup",
        windowShell: makeWinShell(),
    });
    await flushMicrotasks();
    assert.deepEqual(
        revokedFirstPaneGrants,
        ["grant-first"],
        "overwriting an existing windowId must clean up the prior pane and revoke its grant"
    );
});

test("video_viewport gates data-video-ready across initial load, rAF reveal, sibling switch, reload, trim/restore, emptied, lazy resize, audio-only, error, and disposal", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let nextRafId = 1;
    /** @type {Map<number, () => void>} */
    const pendingRafs = new Map();
    /** @type {Array<number>} */
    const cancelledRafIds = [];
    const globalStub = {
        Blob,
        URL,
        cancelAnimationFrame(id) {
            cancelledRafIds.push(id);
            pendingRafs.delete(id);
        },
        document: doc,
        requestAnimationFrame(callback) {
            const id = nextRafId;
            nextRafId += 1;
            pendingRafs.set(id, callback);
            return id;
        },
    };
    const flushAllRafs = () => {
        const queued = [...pendingRafs.entries()];
        pendingRafs.clear();
        for (const [, callback] of queued) {
            callback();
        }
    };

    const controller = createVideoViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "portrait.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/portrait.mp4",
            sizeBytes: 512_000,
        },
        globalObject: /** @type {any} */ (globalStub),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());

    const video = controller.elements.video;
    // Flushing initial layout/meta-bar rAFs before metadata arrives must never reveal <video>.
    flushAllRafs();
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "video must start unready before loadedmetadata to prevent pre-layout 2:1 flash"
    );
    assert.equal(pendingRafs.size, 0, "no reveal rAF may be queued before metadata arrives");

    // 1. Initial loadedmetadata schedules rAF reveal instead of flashing before layout commit.
    video.duration = 12;
    video.videoWidth = 1080;
    video.videoHeight = 1920;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "video must wait one animation frame after loadedmetadata when rAF is available"
    );
    assert.equal(pendingRafs.size >= 1, true, "loadedmetadata must schedule a reveal rAF");
    flushAllRafs();
    assert.equal(
        video.getAttribute("data-video-ready"),
        "true",
        "video must reveal after scheduled rAF commits"
    );

    // 2. Sibling switch hides immediately and cancels superseded pending reveal rAFs.
    controller.loadFile({
        fileName: "clip-4k.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/clip-4k.mp4",
        sizeBytes: 2_000_000,
    });
    flushAllRafs();
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "loadFile must immediately hide video until next metadata arrives"
    );
    video.duration = 20;
    video.videoWidth = 3840;
    video.videoHeight = 2160;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    const pendingBeforeSwitch = [...pendingRafs.entries()];
    assert.equal(pendingBeforeSwitch.length >= 1, true);

    controller.loadFile({
        fileName: "clip-1080p.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/clip-1080p.mp4",
        sizeBytes: 1_000_000,
    });
    assert.equal(
        pendingBeforeSwitch.some(([id]) => cancelledRafIds.includes(id)),
        true,
        "switching files must cancel any pending reveal rAF from the prior source"
    );
    for (const [, callback] of pendingBeforeSwitch) {
        callback();
    }
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "stale rAF callback must never reveal a superseded source"
    );

    video.duration = 10;
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "true");

    // 3. reload() hides and re-reveals cleanly.
    controller.reload(42);
    assert.equal(video.getAttribute("data-video-ready"), "false");
    video.duration = 10;
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "true");

    // 4. trimMemory() hides and restoreIfTrimmed() re-reveals after metadata + rAF.
    controller.trimMemory();
    assert.equal(video.getAttribute("data-video-ready"), "false");
    controller.restoreIfTrimmed();
    assert.equal(video.getAttribute("data-video-ready"), "false");
    video.duration = 10;
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "true");

    // 5. Out-of-order emptied on an already-loaded video does not hide; empty-state emptied does.
    video.dispatchEvent({ type: "emptied" });
    assert.equal(
        video.getAttribute("data-video-ready"),
        "true",
        "emptied while readyState > 0 and dimensions > 0 must not falsely hide a loaded video"
    );
    video.readyState = 0;
    video.videoWidth = 0;
    video.videoHeight = 0;
    video.dispatchEvent({ type: "emptied" });
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "emptied with zero readyState/dimensions (e.g. external memory trim) must hide video"
    );

    // 6. Pre-loadedmetadata resize must not reveal prematurely; non-finite dimensions are ignored;
    //    audio-only / zero-dimension loadedmetadata stays hidden until lazy video resize reports dimensions.
    controller.loadFile({
        fileName: "delayed-dims.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/delayed-dims.mp4",
        sizeBytes: 256_000,
    });
    flushAllRafs();
    video.videoWidth = 1280;
    video.videoHeight = 720;
    video.dispatchEvent({ type: "resize" });
    flushAllRafs();
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "resize firing before loadedmetadata must not reveal video prematurely"
    );

    video.duration = 15;
    video.videoWidth = 0;
    video.videoHeight = 0;
    video.readyState = 1;
    video.dispatchEvent({ type: "loadedmetadata" });
    flushAllRafs();
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "zero-dimension video tracks must keep <video> hidden while custom HUD remains usable"
    );
    assert.equal(controller.elements.hud.hidden, false);

    video.videoWidth = Number.NaN;
    video.videoHeight = Number.POSITIVE_INFINITY;
    video.dispatchEvent({ type: "resize" });
    flushAllRafs();
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "non-finite resize dimensions must be ignored"
    );

    video.videoWidth = 1280;
    video.videoHeight = 720;
    video.readyState = 4;
    video.dispatchEvent({ type: "resize" });
    assert.equal(controller.getState().naturalWidth, 1280);
    assert.equal(controller.getState().naturalHeight, 720);
    flushAllRafs();
    assert.equal(
        video.getAttribute("data-video-ready"),
        "true",
        "lazy video resize event with positive dimensions must reveal video after rAF"
    );

    // 7. Playback decode error (code 3) cancels pending rAF synchronously and hides <video>;
    //    late resize after error cannot reveal; async fallback error (code 4) also keeps <video> hidden.
    controller.loadFile({
        fileName: "broken.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/broken.mp4",
        sizeBytes: 128_000,
    });
    flushAllRafs();
    video.duration = 4;
    video.videoWidth = 640;
    video.videoHeight = 480;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    const errorRaceRafIds = [...pendingRafs.keys()];
    assert.equal(errorRaceRafIds.length >= 1, true);
    video.error = { code: 3, message: "Decode error" };
    video.dispatchEvent({ type: "error" });
    assert.equal(
        errorRaceRafIds.some((id) => cancelledRafIds.includes(id)),
        true
    );
    video.dispatchEvent({ type: "resize" });
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "false");

    controller.loadFile({
        fileName: "broken-fallback.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/broken-fallback.mp4",
        sizeBytes: 128_000,
    });
    flushAllRafs();
    video.error = { code: 4, message: "Format error" };
    video.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "false");

    // 8. dispose() cancels any pending reveal rAF cleanly.
    controller.loadFile({
        fileName: "dispose-race.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/dispose-race.mp4",
        sizeBytes: 128_000,
    });
    flushAllRafs();
    video.error = null;
    video.duration = 4;
    video.videoWidth = 640;
    video.videoHeight = 480;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    const disposeRaceRafIds = [...pendingRafs.keys()];
    assert.equal(disposeRaceRafIds.length >= 1, true);
    controller.dispose();
    assert.equal(
        disposeRaceRafIds.some((id) => cancelledRafIds.includes(id)),
        true
    );
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "false");

    // 9. Minimal DOM environments without requestAnimationFrame reveal synchronously on loadedmetadata.
    const syncContainer = doc.createElement("div");
    doc.body.appendChild(syncContainer);
    const syncController = createVideoViewportController({
        container: syncContainer,
        documentObject: doc,
        file: {
            fileName: "sync.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/sync.mp4",
            sizeBytes: 100_000,
        },
        globalObject: /** @type {any} */ ({ Blob, URL, document: doc }),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => syncController.dispose());
    const syncVideo = syncController.elements.video;
    assert.equal(syncVideo.getAttribute("data-video-ready"), "false");
    syncVideo.duration = 5;
    syncVideo.videoWidth = 1920;
    syncVideo.videoHeight = 1080;
    syncVideo.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(syncVideo.getAttribute("data-video-ready"), "true");
});

test("video_block_element gates data-video-ready until loadedmetadata + rAF, preserves audio-only controls, and cancels rAF on trim/dispose", async (t) => {
    const harness = createFakeMediaShellHarness([]);
    const handle = await activateAppMedia(harness.context);
    t.after(() => handle.dispose());
    const VideoBlockCtor = harness.context.globalObject.customElements.get("stratomicon-video-block");
    assert.equal(typeof VideoBlockCtor, "function");

    let nextRafId = 1;
    /** @type {Map<number, () => void>} */
    const pendingRafs = new Map();
    /** @type {Array<number>} */
    const cancelledRafIds = [];
    const blockGlobal = {
        ...harness.context.globalObject,
        cancelAnimationFrame(id) {
            cancelledRafIds.push(id);
            pendingRafs.delete(id);
        },
        requestAnimationFrame(callback) {
            const id = nextRafId;
            nextRafId += 1;
            pendingRafs.set(id, callback);
            return id;
        },
    };
    const flushAllRafs = () => {
        const queued = [...pendingRafs.entries()];
        pendingRafs.clear();
        for (const [, callback] of queued) {
            callback();
        }
    };

    const makeVideoBlockAst = (srcPath) => ({
        children: [
            { arguments: [{ kind: "quoted", value: srcPath }], kind: "field", name: "src" },
        ],
        directive: "app-media::video",
        id: "vidBlock10",
        kind: "block",
    });

    const blockEl = new VideoBlockCtor();
    blockEl.ownerDocument = harness.doc;
    harness.doc.body.appendChild(blockEl);
    blockEl.setPluginContext({
        nom: {
            block: makeVideoBlockAst("clips/portrait.mp4"),
            globalObject: blockGlobal,
            isEditing: false,
            readOnly: false,
        },
        transport: {
            ...harness.context.transport,
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => blockEl.disconnectedCallback());

    blockEl.querySelector('[data-action="play-video-block"]').click();
    const video = blockEl.querySelector("video.video-block-video");
    assert.equal(video !== null, true);
    assert.equal(
        video.getAttribute("data-video-ready"),
        "false",
        "inline video block must start hidden before loadedmetadata"
    );

    // loadedmetadata reveals after 1 rAF.
    video.duration = 8;
    video.videoWidth = 1080;
    video.videoHeight = 1920;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(video.getAttribute("data-video-ready"), "false");
    assert.equal(pendingRafs.size, 1);
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "true");

    // trimMemory hides and restores cleanly on tile visibility restore.
    blockEl.trimMemory();
    assert.equal(video.getAttribute("data-video-ready"), "false");
    blockEl.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(video.getAttribute("data-video-ready"), "false");
    video.duration = 8;
    video.videoWidth = 1080;
    video.videoHeight = 1920;
    video.readyState = 4;
    video.dispatchEvent({ type: "loadedmetadata" });
    flushAllRafs();
    assert.equal(video.getAttribute("data-video-ready"), "true");

    // Audio-only inline video (0x0) still reveals after loadedmetadata + rAF so native controls stay visible.
    const audioOnlyBlock = new VideoBlockCtor();
    audioOnlyBlock.ownerDocument = harness.doc;
    harness.doc.body.appendChild(audioOnlyBlock);
    audioOnlyBlock.setPluginContext({
        nom: {
            block: makeVideoBlockAst("clips/audio-only.mp4"),
            globalObject: blockGlobal,
            isEditing: false,
            readOnly: false,
        },
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => audioOnlyBlock.disconnectedCallback());
    audioOnlyBlock.querySelector('[data-action="play-video-block"]').click();
    const audioOnlyVideo = audioOnlyBlock.querySelector("video.video-block-video");
    assert.equal(audioOnlyVideo.getAttribute("data-video-ready"), "false");
    audioOnlyVideo.duration = 6;
    audioOnlyVideo.videoWidth = 0;
    audioOnlyVideo.videoHeight = 0;
    audioOnlyVideo.readyState = 2;
    audioOnlyVideo.dispatchEvent({ type: "loadedmetadata" });
    flushAllRafs();
    assert.equal(
        audioOnlyVideo.getAttribute("data-video-ready"),
        "true",
        "audio-only inline video block must reveal after loadedmetadata so native controls remain accessible"
    );

    // Disconnecting while reveal rAF is pending cancels the rAF cleanly.
    audioOnlyBlock.trimMemory();
    audioOnlyBlock.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    audioOnlyVideo.dispatchEvent({ type: "loadedmetadata" });
    const pendingId = [...pendingRafs.keys()][0];
    assert.equal(typeof pendingId, "number");
    audioOnlyBlock.disconnectedCallback();
    assert.equal(cancelledRafIds.includes(pendingId), true);
});

test("app-media and plugin_media_urls resolve WMV/ASF MIME types, labels, DRM, and unsupported WebView container diagnostics", async (t) => {
    assert.equal(formatContainerDisplayLabel("asf"), "ASF (WMV)");

    const unsupportedWmvMessage = formatStreamLoadErrorMessage({
        errorCode: 4,
        extension: ".wmv",
        mediaKind: "video",
        mimeType: "video/x-ms-wmv",
        probeState: {
            capabilities: {
                audioCodecCanPlay: "unavailable",
                audioDecodingSupported: null,
                containerCanPlay: "unsupported",
                videoCodecCanPlay: "unavailable",
                videoDecodingSupported: null,
            },
            diagnostics: [],
            errorCode: null,
            report: {
                audioTracks: [
                    {
                        bitDepth: 16,
                        bitrateKbps: 128,
                        channels: 2,
                        codecId: "wma2_0x0161",
                        codecName: "WMA v2",
                        codecRfc6381: null,
                        sampleRateHz: 44_100,
                    },
                ],
                bitrateKbps: 1000,
                container: "asf",
                containerBrand: null,
                declaredMime: "video/x-ms-wmv",
                detectedMime: "video/x-ms-wmv",
                durationMs: 12_000,
                extension: ".wmv",
                extensionMismatch: false,
                image: null,
                issues: [],
                mediaKind: "video",
                moovPlacement: null,
                sizeBytes: 1_500_000,
                subtitleTrackCount: 0,
                videoTracks: [
                    {
                        codecId: "WMV3",
                        codecName: "WMV3 (VC-1 Simple/Main)",
                        codecRfc6381: null,
                        fpsX100: 3000,
                        height: 1080,
                        width: 1920,
                    },
                ],
            },
        },
        sourceKind: "vault",
    });
    assert.equal(
        unsupportedWmvMessage.includes("ASF (WMV) container is not supported by this WebView engine"),
        true,
        `expected ASF unsupported container cause, got: ${unsupportedWmvMessage}`
    );
    assert.equal(
        unsupportedWmvMessage.includes("WMV3 (VC-1 Simple/Main)"),
        true,
        `expected probed video codec detail, got: ${unsupportedWmvMessage}`
    );
    assert.equal(
        unsupportedWmvMessage.includes("Open externally"),
        true,
        `expected Open externally hint, got: ${unsupportedWmvMessage}`
    );

    const drmWmvMessage = formatStreamLoadErrorMessage({
        errorCode: 4,
        extension: ".wmv",
        mediaKind: "video",
        mimeType: "video/x-ms-wmv",
        probeState: {
            capabilities: null,
            diagnostics: [],
            errorCode: null,
            report: {
                audioTracks: [],
                bitrateKbps: null,
                container: "asf",
                containerBrand: null,
                declaredMime: "video/x-ms-wmv",
                detectedMime: "video/x-ms-wmv",
                durationMs: null,
                extension: ".wmv",
                extensionMismatch: false,
                image: null,
                issues: ["drm_encrypted_stream"],
                mediaKind: "video",
                moovPlacement: null,
                sizeBytes: 2048,
                subtitleTrackCount: 0,
                videoTracks: [],
            },
        },
        sourceKind: "vault",
    });
    assert.equal(
        drmWmvMessage.includes("DRM-encrypted"),
        true,
        `expected DRM diagnostic cause, got: ${drmWmvMessage}`
    );

    const pool = createPluginMediaUrlPool({
        resolveVaultFileUrl: (relativePath) => `stratomicon-plugin://localhost/vault/${relativePath}`,
    });
    t.after(() => pool.dispose());
    const handle = await pool.acquire({ kind: "vault", relativePath: "clips/legacy.wmv" });
    assert.equal(handle?.mimeType, "video/x-ms-wmv");
    handle?.release();
});

test("video_subtitles and media_model enforce single exact-stem .srt matching, encodings, sanitization, and bounds", () => {
    const makeVaultFile = (relativePath, extra = {}) => ({
        createdAtMs: 1000,
        entityDirective: null,
        entityId: null,
        fileName: relativePath.split("/").pop() ?? relativePath,
        isHidden: false,
        isNom: false,
        isSidecar: false,
        mimeType: "application/octet-stream",
        modifiedAtMs: 1000,
        relativePath,
        sizeBytes: 128,
        ...extra,
    });

    // 1. Exact stem .srt matches once; language-suffixed, hidden, and other-folder .srt are ignored.
    const srtOnlyFiles = [
        makeVaultFile("clips/Episode 01.mp4", { mimeType: "video/mp4" }),
        makeVaultFile("clips/Episode 01.en.srt"),
        makeVaultFile("clips/Episode 01.de.srt"),
        makeVaultFile("clips/other.srt"),
        makeVaultFile("other/Episode 01.srt"),
        makeVaultFile("clips/Episode 01.SRT", { modifiedAtMs: 1100 }),
        makeVaultFile("clips/episode 01.srt", { modifiedAtMs: 1200 }),
        makeVaultFile("clips/Episode 01.srt", { modifiedAtMs: 1300 }),
        makeVaultFile("clips/.Episode 01.srt", { isHidden: true }),
    ];
    const srtTracks = buildCompanionSubtitleTracks(srtOnlyFiles, "clips/Episode 01.mp4");
    assert.equal(srtTracks.length, 1, "at most one exact-stem .srt track must be matched");
    assert.equal(srtTracks[0].relativePath, "clips/Episode 01.srt");
    assert.equal(srtTracks[0].format, "srt");
    assert.equal(srtTracks[0].label, "Default");
    assert.equal(srtTracks[0].isDefault, true);
    assert.equal(collectVaultMediaFiles(srtOnlyFiles).length, 1, ".srt files must not appear as media siblings");

    // 2. Only language-suffixed .srt -> zero tracks.
    const langOnlySrt = [
        makeVaultFile("clips/solo.mp4", { mimeType: "video/mp4" }),
        makeVaultFile("clips/solo.de.srt"),
    ];
    assert.equal(buildCompanionSubtitleTracks(langOnlySrt, "clips/solo.mp4").length, 0);

    // 3. Coexistence with exact-stem .vtt distinguishes labels while preserving both tracks.
    const mixedFiles = [
        makeVaultFile("clips/demo.mp4", { mimeType: "video/mp4" }),
        makeVaultFile("clips/demo.vtt"),
        makeVaultFile("clips/demo.srt"),
        makeVaultFile("clips/demo.en.vtt"),
    ];
    const mixedTracks = buildCompanionSubtitleTracks(mixedFiles, "clips/demo.mp4");
    assert.equal(mixedTracks.length, 3);
    assert.equal(mixedTracks[0].label, "Default (VTT)");
    assert.equal(mixedTracks[0].format, "vtt");
    assert.equal(mixedTracks[1].label, "Default (SRT)");
    assert.equal(mixedTracks[1].format, "srt");
    assert.equal(mixedTracks[2].label, "EN");

    // 4. UTF-8 BOM, UTF-16LE BOM, UTF-16BE BOM, Windows-1252 umlauts, binary NUL, and >2 MiB bounds.
    const utf8BomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from("1\r\n00:00:01,5 --> 00:00:02,50\r\nGrüße\r\n")]);
    const decodedUtf8 = decodeSubtitleBytes(utf8BomBytes);
    assert.equal(decodedUtf8.errorCode, null);
    assert.equal(decodedUtf8.text?.includes("Grüße"), true);

    const utf16LeBytes = new Uint8Array([0xff, 0xfe, ...Buffer.from("Hallo", "utf16le")]);
    assert.equal(decodeSubtitleBytes(utf16LeBytes).text, "Hallo");

    const utf16BeBytes = new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]);
    assert.equal(decodeSubtitleBytes(utf16BeBytes).text, "Hi");

    // Windows-1252: ä (0xE4), ö (0xF6), ü (0xFC), ß (0xDF), € (0x80).
    const win1252Bytes = new Uint8Array([0xe4, 0xf6, 0xfc, 0xdf, 0x20, 0x80]);
    const decodedWin1252 = decodeSubtitleBytes(win1252Bytes);
    assert.equal(decodedWin1252.errorCode, null);
    assert.equal(decodedWin1252.text, "äöüß €");

    const binaryNulBytes = new Uint8Array([0x31, 0x00, 0x0a, 0x41]);
    assert.equal(decodeSubtitleBytes(binaryNulBytes).errorCode, "binary_nul");

    const oversizedBytes = new Uint8Array(MAX_SUBTITLE_FILE_BYTES + 1);
    assert.equal(decodeSubtitleBytes(oversizedBytes).errorCode, "too_large");

    // 5. SRT -> WebVTT conversion, coordinate stripping, inverted timestamp rejection, and XSS/tag sanitization.
    const rawSrt = [
        "\uFEFF1",
        "0:00:01,5 --> 00:00:03,250 X1:100 X2:400 Y1:50 Y2:80",
        "{\\an8}<font color=\"#ffff00\"><i>Hallo</i> & <b>Welt</b></font>",
        "Arrow --> safe &amp; <script>alert(1)</script> x < 5",
        "",
        "2",
        "00:00:05,000 --> 00:00:04,000",
        "Inverted cue must be skipped",
        "",
        "00:00:06.10 --> 00:00:08.000",
        "Indexless <u>cue</u>",
    ].join("\r\n");
    const converted = convertSrtToWebVtt(rawSrt);
    assert.equal(converted.cueCount, 2);
    assert.equal(converted.truncated, false);
    assert.equal(converted.vttText.startsWith("WEBVTT\n\n"), true);
    assert.equal(converted.vttText.includes("00:00:01.500 --> 00:00:03.250\n"), true);
    assert.equal(converted.vttText.includes("X1:100"), false);
    assert.equal(converted.vttText.includes("{\\an8}"), false);
    assert.equal(converted.vttText.includes("<font"), false);
    assert.equal(converted.vttText.includes("<i>Hallo</i> &amp; <b>Welt</b>"), true);
    assert.equal(converted.vttText.includes("Arrow --&gt; safe &amp; &lt;script&gt;alert(1)&lt;/script&gt; x &lt; 5"), true);
    assert.equal(converted.vttText.includes("Inverted cue"), false);
    assert.equal(converted.vttText.includes("00:00:06.100 --> 00:00:08.000\nIndexless <u>cue</u>"), true);

    // 6. Cue cap bounds adversarial inputs.
    const hugeLines = [];
    for (let index = 0; index < MAX_SRT_CUES + 5; index += 1) {
        hugeLines.push(`${index + 1}\n00:00:01,000 --> 00:00:02,000\nLine ${index}\n`);
    }
    const capped = convertSrtToWebVtt(hugeLines.join("\n"));
    assert.equal(capped.cueCount, MAX_SRT_CUES);
    assert.equal(capped.truncated, true);

    // 7. Oversized raw string input rejected fast before line splitting.
    const oversizedText = "A".repeat(MAX_SUBTITLE_FILE_BYTES + 1);
    assert.equal(convertSrtToWebVtt(oversizedText).cueCount, 0);
});

test("video_viewport loads vault and system .srt tracks via Blob WebVTT URLs with revocation, trim/restore, reload, live updates, and redacted errors", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const createdBlobs = [];
    const revokedUrls = [];
    let blobSequence = 0;
    const mockUrlBridge = {
        createObjectURL(blob) {
            blobSequence += 1;
            const url = `blob:tauri://localhost/srt-${blobSequence}`;
            createdBlobs.push({ blob, url });
            return url;
        },
        revokeObjectURL(url) {
            revokedUrls.push(url);
        },
    };
    const loggedEvents = [];
    let rangeReadCalls = 0;
    const sampleSrtV1 = "1\n00:00:01,000 --> 00:00:03,000\nErste Zeile\n";
    const sampleSrtV2 = "1\n00:00:01,000 --> 00:00:03,000\nGeänderte Zeile\n";
    let activeSrtText = sampleSrtV1;

    const controller = createVideoViewportController({
        container,
        documentObject: doc,
        file: {
            fileName: "talk.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/talk.mp4",
            sizeBytes: 100_000,
        },
        globalObject: { Blob, URL: mockUrlBridge, document: doc },
        log: {
            warn(event, fields, message) {
                loggedEvents.push({ event, fields, message });
            },
        },
        subtitleTracks: [
            {
                format: "srt",
                isDefault: true,
                label: "Default",
                modifiedAtMs: 1000,
                relativePath: "clips/talk.srt",
                sizeBytes: sampleSrtV1.length,
                srclang: "",
            },
        ],
        transport: {
            async readVaultFileRange(relativePath) {
                rangeReadCalls += 1;
                if (relativePath === "clips/talk.srt") {
                    const bytes = new Uint8Array(Buffer.from(activeSrtText, "utf8"));
                    return { bytes, totalBytes: bytes.byteLength };
                }
                return null;
            },
            resolveVaultFileUrl: (relativePath) => `http://127.0.0.1:41234/vault/${relativePath}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => controller.dispose());
    await flushMicrotasks();

    const video = controller.elements.video;
    assert.equal(video.querySelectorAll("track").length, 1, "converted .srt track must mount");
    assert.equal(video.querySelector("track")?.getAttribute("src"), "blob:tauri://localhost/srt-1");
    assert.equal(controller.elements.captionsButton.hidden, false);
    assert.equal(controller.elements.captionsButton.disabled, false);
    assert.equal(
        video.getAttribute("crossorigin"),
        null,
        "Linux loopback video stream must not force crossOrigin when mounting same-origin blob: .srt track"
    );
    const firstVttText = await createdBlobs[0].blob.text();
    assert.equal(firstVttText.includes("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nErste Zeile"), true);

    // Toggle captions on with `C`.
    controller.elements.shell.dispatchEvent({
        defaultPrevented: false,
        key: "c",
        preventDefault() {},
        target: video,
        type: "keydown",
    });
    assert.equal(controller.getState().captionsEnabled, true);
    assert.equal(video.querySelector("track")?.getAttribute("data-active"), "true");

    // Unchanged setSubtitleTracks signature must NOT re-read or revoke active .srt blob.
    const callsBeforeUnchanged = rangeReadCalls;
    controller.setSubtitleTracks([
        {
            format: "srt",
            isDefault: true,
            label: "Default",
            modifiedAtMs: 1000,
            relativePath: "clips/talk.srt",
            sizeBytes: sampleSrtV1.length,
            srclang: "",
        },
    ]);
    await flushMicrotasks();
    assert.equal(rangeReadCalls, callsBeforeUnchanged, "unchanged .srt metadata must skip redundant reloads");
    assert.equal(revokedUrls.length, 0);

    // Updated .srt metadata reloads cleanly, revoking prior blob and preserving captionsEnabled.
    activeSrtText = sampleSrtV2;
    controller.setSubtitleTracks([
        {
            format: "srt",
            isDefault: true,
            label: "Default",
            modifiedAtMs: 2000,
            relativePath: "clips/talk.srt",
            sizeBytes: sampleSrtV2.length,
            srclang: "",
        },
    ]);
    await flushMicrotasks();
    assert.equal(revokedUrls.includes("blob:tauri://localhost/srt-1"), true);
    assert.equal(video.querySelector("track")?.getAttribute("src"), "blob:tauri://localhost/srt-2");
    assert.equal(controller.getState().captionsEnabled, true);
    assert.equal((await createdBlobs[1].blob.text()).includes("Geänderte Zeile"), true);

    // trimMemory revokes blob and unmounts track; restoreIfTrimmed re-mounts and keeps captionsEnabled.
    controller.trimMemory();
    assert.equal(video.querySelectorAll("track").length, 0);
    assert.equal(revokedUrls.includes("blob:tauri://localhost/srt-2"), true);
    controller.restoreIfTrimmed();
    await flushMicrotasks();
    assert.equal(video.querySelectorAll("track").length, 1);
    assert.equal(video.querySelector("track")?.getAttribute("src"), "blob:tauri://localhost/srt-3");
    assert.equal(controller.getState().captionsEnabled, true);

    // Explicit reload() revokes old blob, reloads .srt asynchronously, and preserves captionsEnabled.
    controller.reload(42);
    await flushMicrotasks();
    assert.equal(revokedUrls.includes("blob:tauri://localhost/srt-3"), true);
    assert.equal(video.querySelectorAll("track").length, 1);
    assert.equal(video.querySelector("track")?.getAttribute("src"), "blob:tauri://localhost/srt-4");
    assert.equal(controller.getState().captionsEnabled, true);
    assert.equal(video.querySelector("track")?.getAttribute("data-active"), "true");

    // Out-of-vault system video loads companion .srt via host-brokered readCompanionSubtitle and revokes on switch.
    const systemSrtBase64 = Buffer.from("1\n00:00:02,000 --> 00:00:04,000\nSystem Subtitle\n").toString("base64");
    controller.loadFile({
        displayPath: "/home/stefan/Videos/desk.mp4",
        fileName: "desk.mp4",
        fileUrl: "stratomicon-plugin://localhost/system-file/" + "A".repeat(44),
        grantToken: "A".repeat(44),
        mimeType: "video/mp4",
        readCompanionSubtitle: async () => ({
            bytesBase64: systemSrtBase64,
            fileName: "desk.srt",
            mimeType: "application/x-subrip; charset=utf-8",
            sizeBytes: 49,
        }),
        sizeBytes: 250_000,
        sourceKind: "system",
    });
    await flushMicrotasks();
    assert.equal(revokedUrls.includes("blob:tauri://localhost/srt-4"), true);
    assert.equal(video.querySelectorAll("track").length, 1, "system video companion .srt must mount");
    assert.equal((await createdBlobs[4].blob.text()).includes("System Subtitle"), true);

    // Stale async .srt read interrupted by loadFile must not mount and must not leak blobs.
    let resolveDelayedSubtitle = null;
    controller.loadFile({
        displayPath: "/home/stefan/Videos/slow.mp4",
        fileName: "slow.mp4",
        fileUrl: "stratomicon-plugin://localhost/system-file/" + "B".repeat(44),
        grantToken: "B".repeat(44),
        mimeType: "video/mp4",
        readCompanionSubtitle: () =>
            new Promise((resolve) => {
                resolveDelayedSubtitle = resolve;
            }),
        sizeBytes: 250_000,
        sourceKind: "system",
    });
    controller.loadFile({
        fileName: "plain.mp4",
        mimeType: "video/mp4",
        relativePath: "clips/plain.mp4",
        sizeBytes: 100_000,
    });
    resolveDelayedSubtitle?.({
        bytesBase64: systemSrtBase64,
        fileName: "slow.srt",
        mimeType: "application/x-subrip; charset=utf-8",
        sizeBytes: 49,
    });
    await flushMicrotasks();
    assert.equal(video.querySelectorAll("track").length, 0, "stale delayed .srt must never mount");

    // Oversized .srt logs redacted warning without leaking filename or cue content.
    controller.setSubtitleTracks([
        {
            format: "srt",
            isDefault: true,
            label: "Default",
            modifiedAtMs: 3000,
            relativePath: "clips/secret-movie.srt",
            sizeBytes: MAX_SUBTITLE_FILE_BYTES + 10,
            srclang: "",
        },
    ]);
    await flushMicrotasks();
    const oversizedLogs = loggedEvents.filter((entry) => entry.event === "media.video_subtitle_too_large");
    assert.equal(oversizedLogs.length, 1);
    assert.equal(JSON.stringify(oversizedLogs[0]).includes("secret-movie"), false);
});

test("media_viewer_workspace and embedded stratomicon-media-viewer reload live vault .srt changes and navigate video siblings with .srt", async (t) => {
    let activeSrtBody = "1\n00:00:00,500 --> 00:00:01,500\nVersion One\n";
    const secondSrtBody = "1\n00:00:00,500 --> 00:00:01,500\nSecond Clip\n";
    const entries = [
        {
            createdAtMs: 1000,
            entityDirective: null,
            entityId: null,
            fileName: "01-intro.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 1000,
            relativePath: "clips/01-intro.mp4",
            sizeBytes: 90_000,
        },
        {
            createdAtMs: 1000,
            entityDirective: null,
            entityId: null,
            fileName: "01-intro.srt",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "application/x-subrip; charset=utf-8",
            modifiedAtMs: 1000,
            relativePath: "clips/01-intro.srt",
            sizeBytes: 46,
        },
        {
            createdAtMs: 1001,
            entityDirective: null,
            entityId: null,
            fileName: "02-next.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 1001,
            relativePath: "clips/02-next.mp4",
            sizeBytes: 95_000,
        },
        {
            createdAtMs: 1001,
            entityDirective: null,
            entityId: null,
            fileName: "02-next.srt",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "application/x-subrip; charset=utf-8",
            modifiedAtMs: 1001,
            relativePath: "clips/02-next.srt",
            sizeBytes: 46,
        },
    ];

    const createdBlobs = [];
    const revokedUrls = [];
    let blobIndex = 0;
    const mockUrl = {
        createObjectURL(blob) {
            blobIndex += 1;
            const url = `blob:tauri://localhost/ws-srt-${blobIndex}`;
            createdBlobs.push({ blob, url });
            return url;
        },
        revokeObjectURL(url) {
            revokedUrls.push(url);
        },
    };

    const harness = createFakeMediaShellHarness(entries);
    harness.context.globalObject.URL = mockUrl;
    harness.context.transport.readVaultFileBase64 = async (relativePath) => {
        if (relativePath === "clips/01-intro.srt") {
            return {
                bytesBase64: Buffer.from(activeSrtBody, "utf8").toString("base64"),
                fileName: "01-intro.srt",
                mimeType: "application/x-subrip; charset=utf-8",
                sizeBytes: activeSrtBody.length,
            };
        }
        if (relativePath === "clips/02-next.srt") {
            return {
                bytesBase64: Buffer.from(secondSrtBody, "utf8").toString("base64"),
                fileName: "02-next.srt",
                mimeType: "application/x-subrip; charset=utf-8",
                sizeBytes: secondSrtBody.length,
            };
        }
        return { bytesBase64: "", fileName: "", mimeType: "application/octet-stream", sizeBytes: 0 };
    };

    const workspaceController = createMediaViewerWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        eventRefreshDebounceMs: 0,
        getPreferences: () => normalizeMediaPreferences({}),
        globalObject: harness.context.globalObject,
        onStateChanged() {},
    });
    t.after(() => workspaceController.dispose());

    const paneContainer = harness.doc.createElement("div");
    harness.doc.body.appendChild(paneContainer);
    const winShell = harness.createWindowShell();
    const unmount = workspaceController.mount({
        container: paneContainer,
        launchParams: { relativePath: "clips/01-intro.mp4" },
        restoredState: null,
        windowId: "win-srt-live",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(paneContainer.querySelectorAll("track").length, 1);
    assert.equal((await createdBlobs[0].blob.text()).includes("Version One"), true);

    // Same-size, same-mtime live edit of .srt reloads cleanly via core:file:changed.
    activeSrtBody = "1\n00:00:00,500 --> 00:00:01,500\nVersion Two\n";
    workspaceController.handleVaultFileEvent({
        relativePath: "clips/01-intro.srt",
        type: "vault_file_changed",
    });
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(revokedUrls.includes("blob:tauri://localhost/ws-srt-1"), true);
    assert.equal(paneContainer.querySelector("track")?.getAttribute("src"), "blob:tauri://localhost/ws-srt-2");
    assert.equal((await createdBlobs[1].blob.text()).includes("Version Two"), true);

    // Embedded <stratomicon-media-viewer> loads .srt and preserves .srt discovery across sibling video nav.
    const embedDoc = createMockDocument();
    embedDoc.defaultView = { Blob, URL: mockUrl, document: embedDoc };
    const { viewer: embedViewer } = mountMockViewer(embedDoc);
    t.after(() => embedViewer.disconnectedCallback());
    embedViewer.setPluginContext({
        file: entries[0],
        transport: harness.context.transport,
        ui: STRATOMICON_UI,
    });
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(embedViewer.querySelectorAll("track").length, 1);
    assert.equal((await createdBlobs[2].blob.text()).includes("Version Two"), true);

    embedViewer.querySelector('[data-action="next"]')?.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(embedViewer.querySelectorAll("track").length, 1);
    assert.equal((await createdBlobs[3].blob.text()).includes("Second Clip"), true);
});

test("app-media supports .mpg, .mpeg, .avi, .mov, .3gp, and .rm across model, security, diagnostics, and URL pool", async (t) => {
    const cases = [
        [".mpg", "video/mpeg", "mpeg", "MPEG"],
        [".mpeg", "video/mpeg", "mpeg", "MPEG"],
        [".avi", "video/x-msvideo", "avi", "AVI"],
        [".mov", "video/quicktime", "mov", "QuickTime (MOV)"],
        [".3gp", "video/3gpp", "3gp", "3GP"],
        [".rm", "application/vnd.rn-realmedia", "realmedia", "RealMedia (RM)"],
    ];
    for (const [ext, mime, container, label] of cases) {
        assert.equal(VIDEO_EXTENSIONS.has(ext), true, `VIDEO_EXTENSIONS missing ${ext}`);
        assert.equal(isSafeVaultVideoPath(`clips/sample${ext}`), true);
        assert.equal(isSafeVaultMediaPath(`clips/sample${ext}`), true);
        assert.equal(mimeTypeForMediaPath(`clips/sample${ext}`), mime);
        assert.equal(getMediaKind(`clips/sample${ext}`, mime), "video");
        assert.equal(resolveSafeMediaBlobMime("video", mime, `clips/sample${ext}`), mime);
        assert.equal(formatContainerDisplayLabel(container), label);
    }
    assert.equal(getMediaKind("clips/untyped", "application/vnd.rn-realmedia"), "video");
    assert.equal(resolveSafeMediaBlobMime("video", "video/vnd.avi", "clips/sample.avi"), "video/vnd.avi");
    assert.equal(
        resolveSafeMediaBlobMime("video", "video/vnd.rn-realvideo", "clips/sample.rm"),
        "video/vnd.rn-realvideo"
    );

    const unsupportedRmMessage = formatStreamLoadErrorMessage({
        errorCode: 4,
        extension: ".rm",
        mediaKind: "video",
        mimeType: "application/vnd.rn-realmedia",
        probeState: {
            capabilities: {
                audioCodecCanPlay: "none",
                audioDecodingSupported: null,
                audioProbedMime: "",
                containerCanPlay: "unsupported",
                videoCodecCanPlay: "unavailable",
                videoDecodingSupported: null,
                videoProbedMime: "",
            },
            diagnostics: [],
            errorCode: null,
            report: {
                audioTracks: [],
                bitrateKbps: 800,
                container: "realmedia",
                containerBrand: null,
                declaredMime: "application/vnd.rn-realmedia",
                detectedMime: "application/vnd.rn-realmedia",
                durationMs: 45_000,
                extension: ".rm",
                extensionMismatch: false,
                image: null,
                issues: [],
                mediaKind: "video",
                moovPlacement: null,
                sizeBytes: 4_500_000,
                subtitleTrackCount: 0,
                videoTracks: [
                    {
                        codecId: "RV40",
                        codecName: "RealVideo 4",
                        codecRfc6381: null,
                        fpsX100: 2400,
                        height: 360,
                        width: 640,
                    },
                ],
            },
        },
        sourceKind: "vault",
    });
    assert.equal(
        unsupportedRmMessage.includes("RealMedia (RM) container is not supported by this WebView engine"),
        true,
        `expected RealMedia unsupported container cause, got: ${unsupportedRmMessage}`
    );
    assert.equal(
        unsupportedRmMessage.includes("RealVideo 4"),
        true,
        `expected RealVideo 4 codec detail, got: ${unsupportedRmMessage}`
    );

    const pool = createPluginMediaUrlPool({
        resolveVaultFileUrl: (relativePath) => `stratomicon-plugin://localhost/vault/${relativePath}`,
    });
    t.after(() => pool.dispose());
    for (const [ext, mime] of [
        [".mpg", "video/mpeg"],
        [".mpeg", "video/mpeg"],
        [".avi", "video/x-msvideo"],
        [".3gp", "video/3gpp"],
        [".rm", "application/vnd.rn-realmedia"],
    ]) {
        const mediaHandle = await pool.acquire({ kind: "vault", relativePath: `clips/demo${ext}` });
        assert.equal(mediaHandle?.mimeType, mime);
        mediaHandle?.release();
    }
});

test("image, video, and audio viewers place Delete file at bottom of More menu with confirmation, logging, and playback pause", async (t) => {
    const cases = [
        {
            create: createImageViewportController,
            extension: ".png",
            file: makeImageEntry("media/photo.png", 2048),
            kind: "image",
        },
        {
            create: createVideoViewportController,
            extension: ".mp4",
            file: {
                fileName: "clip.mp4",
                mimeType: "video/mp4",
                relativePath: "media/clip.mp4",
                sizeBytes: 8192,
            },
            kind: "video",
        },
        {
            create: createAudioViewportController,
            extension: ".mp3",
            file: {
                fileName: "track.mp3",
                mimeType: "audio/mpeg",
                relativePath: "media/track.mp3",
                sizeBytes: 4096,
            },
            kind: "audio",
        },
    ];

    for (const entry of cases) {
        const doc = createMockDocument();
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const confirmCalls = [];
        const deletedPaths = [];
        const notified = [];
        const onDeletedCalls = [];
        const resumeReports = [];
        const infoLogs = [];
        let confirmResponse = false;

        const controller = entry.create({
            container,
            documentObject: doc,
            file: entry.file,
            files: {
                async deleteVaultFile(relativePath) {
                    deletedPaths.push(relativePath);
                    return { entityCount: 0, fileCount: 0, indexStatus: "ready" };
                },
            },
            globalObject: { Blob, URL, document: doc },
            loaderScope: "workspace",
            log: {
                info(event, fields) {
                    infoLogs.push({ event, fields });
                },
                warn() {},
            },
            onFileDeleted(relativePath) {
                onDeletedCalls.push(relativePath);
            },
            onPlaybackPositionUpdate(relativePath, currentTime) {
                resumeReports.push({ currentTime, relativePath });
            },
            shell: {
                getVaultEpoch: () => 3,
                notify(message, tone) {
                    notified.push({ message, tone });
                },
                async showConfirm(spec) {
                    confirmCalls.push(spec);
                    return confirmResponse;
                },
            },
            transport: {
                resolveVaultFileUrl: (relativePath) =>
                    `stratomicon-plugin://localhost/vault/${relativePath}`,
            },
            ui: STRATOMICON_UI,
        });
        t.after(() => controller.dispose());

        // Start playback on video/audio to verify deletion pauses playback and does not re-record resume position on dispose.
        if (entry.kind === "video" || entry.kind === "audio") {
            const mediaEl =
                entry.kind === "video" ? controller.elements.video : controller.elements.audio;
            let pauseCalls = 0;
            mediaEl.paused = false;
            mediaEl.duration = 120;
            mediaEl.currentTime = 42;
            mediaEl.pause = () => {
                pauseCalls += 1;
                mediaEl.paused = true;
            };
            mediaEl.dispatchEvent({ type: "loadedmetadata" });
            mediaEl.dispatchEvent({ type: "play" });
            resumeReports.length = 0;

            controller.openMoreMenu();
            const menuItems = [...doc.body.querySelectorAll(".media-overflow-item")];
            const lastItem = menuItems[menuItems.length - 1] ?? null;
            assert.equal(
                lastItem?.getAttribute("data-action"),
                "delete-file",
                `${entry.kind}: Delete file must be the last item in the More menu`
            );
            assert.equal(
                lastItem?.classList.contains("is-danger"),
                true,
                `${entry.kind}: Delete file menu item must carry danger styling`
            );
            assert.equal(
                lastItem?.textContent?.trim(),
                "Delete file",
                `${entry.kind}: Delete file menu item must use Sentence case label`
            );
            const menuEl = lastItem?.parentNode ?? null;
            const prevSibling = menuEl?.children?.[menuEl.children.length - 2] ?? null;
            assert.equal(
                prevSibling?.getAttribute?.("role"),
                "separator",
                `${entry.kind}: Delete file must be separated from neutral actions by a divider`
            );

            // 1. Cancelled confirmation must neither delete nor pause playback.
            confirmResponse = false;
            lastItem.click();
            await flushMicrotasks();
            assert.equal(confirmCalls.length, 1);
            assert.equal(confirmCalls[0].title, "Delete file");
            assert.equal(confirmCalls[0].confirmDanger, true);
            assert.equal(confirmCalls[0].confirmLabel, "Delete");
            assert.equal(confirmCalls[0].body.includes(entry.file.relativePath), true);
            assert.deepEqual(deletedPaths, []);
            assert.equal(pauseCalls, 0);
            assert.deepEqual(onDeletedCalls, []);

            // 2. Confirmed deletion pauses playback, deletes file, logs redacted info, notifies, and suppresses resume report on dispose.
            confirmResponse = true;
            controller.openMoreMenu();
            doc.body.querySelector('[data-action="delete-file"]').click();
            await flushMicrotasks();
            assert.equal(pauseCalls >= 1, true, `${entry.kind}: must pause playback before deletion`);
            assert.deepEqual(deletedPaths, [entry.file.relativePath]);
            assert.deepEqual(onDeletedCalls, [entry.file.relativePath]);
            assert.equal(
                notified.some(
                    (note) => note.tone === "info" && note.message.includes(entry.file.fileName)
                ),
                true
            );
            assert.deepEqual(infoLogs, [
                {
                    event: "media.file_deleted",
                    fields: { extension: entry.extension, mediaKind: entry.kind },
                },
            ]);
            resumeReports.length = 0;
            controller.dispose();
            assert.deepEqual(
                resumeReports,
                [],
                `${entry.kind}: dispose after delete must not re-report resume position for deleted file`
            );
        } else {
            controller.openMoreMenu();
            const menuItems = [...doc.body.querySelectorAll(".media-overflow-item")];
            const lastItem = menuItems[menuItems.length - 1] ?? null;
            assert.equal(
                lastItem?.getAttribute("data-action"),
                "delete-file",
                "image: Delete file must be the last item in the More menu"
            );
            assert.equal(lastItem?.classList.contains("is-danger"), true);
            assert.equal(lastItem?.textContent?.trim(), "Delete file");
            const menuEl = lastItem?.parentNode ?? null;
            const prevSibling = menuEl?.children?.[menuEl.children.length - 2] ?? null;
            assert.equal(prevSibling?.getAttribute?.("role"), "separator");

            confirmResponse = false;
            lastItem.click();
            await flushMicrotasks();
            assert.equal(confirmCalls.length, 1);
            assert.equal(confirmCalls[0].confirmDanger, true);
            assert.deepEqual(deletedPaths, []);
            assert.deepEqual(onDeletedCalls, []);

            confirmResponse = true;
            controller.openMoreMenu();
            doc.body.querySelector('[data-action="delete-file"]').click();
            await flushMicrotasks();
            assert.deepEqual(deletedPaths, ["media/photo.png"]);
            assert.deepEqual(onDeletedCalls, ["media/photo.png"]);
            assert.equal(
                notified.some((note) => note.tone === "info" && note.message.includes("photo.png")),
                true
            );
            assert.deepEqual(infoLogs, [
                {
                    event: "media.file_deleted",
                    fields: { extension: ".png", mediaKind: "image" },
                },
            ]);
        }
    }
});

test("viewer Delete file hides on system grants, fails closed without confirm, reports errors, and guards stale epoch/file/disposal", async (t) => {
    // 1. Out-of-vault system grants hide Delete file in image, video, and audio viewers.
    for (const [kind, create, file] of [
        [
            "image",
            createImageViewportController,
            {
                displayPath: "/tmp/ext.png",
                fileName: "ext.png",
                fileUrl: "stratomicon-plugin://localhost/system-file/tok-img",
                grantToken: "tok-img",
                mimeType: "image/png",
                relativePath: "/tmp/ext.png",
                sizeBytes: 128,
                sourceKind: "system",
            },
        ],
        [
            "video",
            createVideoViewportController,
            {
                displayPath: "/tmp/ext.mp4",
                fileName: "ext.mp4",
                fileUrl: "stratomicon-plugin://localhost/system-file/tok-vid",
                grantToken: "tok-vid",
                mimeType: "video/mp4",
                relativePath: "/tmp/ext.mp4",
                sizeBytes: 256,
                sourceKind: "system",
            },
        ],
        [
            "audio",
            createAudioViewportController,
            {
                displayPath: "/tmp/ext.mp3",
                fileName: "ext.mp3",
                fileUrl: "stratomicon-plugin://localhost/system-file/tok-aud",
                grantToken: "tok-aud",
                mimeType: "audio/mpeg",
                relativePath: "/tmp/ext.mp3",
                sizeBytes: 256,
                sourceKind: "system",
            },
        ],
    ]) {
        const doc = createMockDocument();
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const controller = create({
            container,
            documentObject: doc,
            file,
            files: {
                async deleteVaultFile() {
                    throw new Error("must not be called on system file");
                },
            },
            globalObject: { Blob, URL, document: doc },
            shell: { showConfirm: async () => true },
            ui: STRATOMICON_UI,
        });
        t.after(() => controller.dispose());
        controller.openMoreMenu();
        const deleteItem = doc.body.querySelector('[data-action="delete-file"]');
        assert.equal(
            deleteItem === null || deleteItem.hidden === true,
            true,
            `${kind}: system grant must hide Delete file`
        );
    }

    // 2. Fail closed when neither overlayService.confirm nor shell.showConfirm is available.
    {
        const doc = createMockDocument();
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const deletedPaths = [];
        const controller = createImageViewportController({
            container,
            documentObject: doc,
            file: makeImageEntry("media/no-confirm.png"),
            files: {
                async deleteVaultFile(path) {
                    deletedPaths.push(path);
                },
            },
            globalObject: { Blob, URL, document: doc },
            shell: {},
            ui: null,
        });
        t.after(() => controller.dispose());
        controller.openMoreMenu();
        doc.body.querySelector('[data-action="delete-file"]').click();
        await flushMicrotasks();
        assert.deepEqual(deletedPaths, [], "must never delete without confirmation dialog");
        assert.equal(controller.elements.statusBanner.hidden, false);
    }

    // 3. Stale source switch and vault epoch change across confirm await abort deletion safely.
    {
        const doc = createMockDocument();
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const deletedPaths = [];
        let vaultEpoch = 1;
        /** @type {((value: boolean) => void) | null} */
        let resolveConfirm = null;
        const controller = createVideoViewportController({
            container,
            documentObject: doc,
            file: {
                fileName: "first.mp4",
                mimeType: "video/mp4",
                relativePath: "media/first.mp4",
                sizeBytes: 1024,
            },
            files: {
                async deleteVaultFile(path) {
                    deletedPaths.push(path);
                },
            },
            globalObject: { Blob, URL, document: doc },
            shell: {
                getVaultEpoch: () => vaultEpoch,
                showConfirm: () =>
                    new Promise((resolve) => {
                        resolveConfirm = resolve;
                    }),
            },
            ui: STRATOMICON_UI,
        });
        t.after(() => controller.dispose());

        // Switching file while confirm is pending aborts deletion.
        controller.openMoreMenu();
        doc.body.querySelector('[data-action="delete-file"]').click();
        controller.loadFile({
            fileName: "second.mp4",
            mimeType: "video/mp4",
            relativePath: "media/second.mp4",
            sizeBytes: 2048,
        });
        resolveConfirm?.(true);
        await flushMicrotasks();
        assert.deepEqual(deletedPaths, [], "stale confirm after file switch must not delete");

        // Changing vault epoch while confirm is pending aborts deletion.
        controller.openMoreMenu();
        doc.body.querySelector('[data-action="delete-file"]').click();
        vaultEpoch = 2;
        resolveConfirm?.(true);
        await flushMicrotasks();
        assert.deepEqual(deletedPaths, [], "stale confirm after vault epoch change must not delete");
    }

    // 4. Delete failure logs redacted warning and notifies error without calling onFileDeleted.
    {
        const doc = createMockDocument();
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const notifications = [];
        const warnLogs = [];
        const onDeletedCalls = [];
        const controller = createAudioViewportController({
            container,
            documentObject: doc,
            file: {
                fileName: "locked.mp3",
                mimeType: "audio/mpeg",
                relativePath: "media/locked.mp3",
                sizeBytes: 1024,
            },
            files: {
                async deleteVaultFile() {
                    const err = new Error("Permission denied");
                    err.code = "permission_denied";
                    throw err;
                },
            },
            globalObject: { Blob, URL, document: doc },
            log: {
                info() {},
                warn(event, fields) {
                    warnLogs.push({ event, fields });
                },
            },
            onFileDeleted(path) {
                onDeletedCalls.push(path);
            },
            shell: {
                getVaultEpoch: () => 1,
                notify(message, tone) {
                    notifications.push({ message, tone });
                },
                showConfirm: async () => true,
            },
            transport: {
                resolveVaultFileUrl: (relativePath) =>
                    `stratomicon-plugin://localhost/vault/${relativePath}`,
            },
            ui: STRATOMICON_UI,
        });
        t.after(() => controller.dispose());

        controller.openMoreMenu();
        doc.body.querySelector('[data-action="delete-file"]').click();
        await flushMicrotasks();
        assert.deepEqual(onDeletedCalls, []);
        assert.equal(
            notifications.some((note) => note.tone === "error" && note.message === "Permission denied"),
            true
        );
        assert.deepEqual(
            warnLogs.filter((entry) => entry.event === "media.file_delete_failed"),
            [
                {
                    event: "media.file_delete_failed",
                    fields: { code: "permission_denied", extension: ".mp3", mediaKind: "audio" },
                },
            ]
        );
    }
});

test("media_viewer_workspace and embedded stratomicon-media-viewer advance siblings or clear cleanly after Delete file", async (t) => {
    // 1. Multi-window workspace advances across media kinds (image -> video -> audio -> empty) and exits overlay mode on empty.
    const doc = createMockDocument();
    const vaultFiles = [
        makeImageEntry("media/01-photo.png", 1024),
        {
            fileName: "02-clip.mp4",
            mimeType: "video/mp4",
            relativePath: "media/02-clip.mp4",
            sizeBytes: 4096,
        },
        {
            fileName: "03-song.mp3",
            mimeType: "audio/mpeg",
            relativePath: "media/03-song.mp3",
            sizeBytes: 2048,
        },
    ];
    const deletedPaths = [];
    const notifications = [];
    let currentPresentationMode = "pane-full";
    let headerTitle = "";
    let headerSubtitle = null;
    let stateChangeCount = 0;

    const workspace = createMediaViewerWorkspaceController({
        context: {
            files: {
                async deleteVaultFile(relativePath) {
                    deletedPaths.push(relativePath);
                    const index = vaultFiles.findIndex((entry) => entry.relativePath === relativePath);
                    if (index >= 0) {
                        vaultFiles.splice(index, 1);
                    }
                    return { entityCount: 0, fileCount: vaultFiles.length, indexStatus: "ready" };
                },
            },
            log: { info() {}, warn() {} },
            shell: {
                getVaultEpoch: () => 1,
                notify(message, tone) {
                    notifications.push({ message, tone });
                },
                showConfirm: async () => true,
            },
            transport: {
                listVaultFiles: async () => [...vaultFiles],
                resolveVaultFileUrl: (relativePath) =>
                    `stratomicon-plugin://localhost/vault/${relativePath}`,
            },
            ui: STRATOMICON_UI,
        },
        documentObject: doc,
        eventRefreshDebounceMs: 0,
        getPreferences: () => normalizeMediaPreferences({}),
        globalObject: { Blob, URL, document: doc },
        onStateChanged: () => {
            stateChangeCount += 1;
        },
    });
    t.after(() => workspace.dispose());

    const paneContainer = doc.createElement("div");
    doc.body.appendChild(paneContainer);
    const unmount = workspace.mount({
        container: paneContainer,
        launchParams: { relativePath: "media/01-photo.png" },
        windowId: "win-delete-test",
        windowShell: {
            getPresentationMode: () => currentPresentationMode,
            onPresentationModeChange: () => () => {},
            setDirty() {},
            setHeaderBadge() {},
            setPresentationMode: async (mode) => {
                currentPresentationMode = mode;
                return mode;
            },
            setSubtitle(value) {
                headerSubtitle = value;
            },
            setTitle(value) {
                headerTitle = value;
            },
        },
    });
    t.after(() => unmount());
    await flushMicrotasks();

    // Delete 01-photo.png (image) -> advances to 02-clip.mp4 (video).
    paneContainer.querySelector('[data-action="more"]').click();
    doc.body.querySelector('[data-action="delete-file"]').click();
    await flushMicrotasks();
    assert.deepEqual(deletedPaths, ["media/01-photo.png"]);
    assert.equal(headerTitle, "02-clip.mp4");
    assert.equal(headerSubtitle, "media/02-clip.mp4");
    assert.equal(paneContainer.querySelector("video.video-viewer-video") !== null, true);

    // Delete 02-clip.mp4 (video) -> advances to 03-song.mp3 (audio).
    paneContainer.querySelector('[data-action="more"]').click();
    doc.body.querySelector('[data-action="delete-file"]').click();
    await flushMicrotasks();
    assert.deepEqual(deletedPaths, ["media/01-photo.png", "media/02-clip.mp4"]);
    assert.equal(headerTitle, "03-song.mp3");
    assert.equal(headerSubtitle, "media/03-song.mp3");
    assert.equal(paneContainer.querySelector("audio.audio-viewer-audio") !== null, true);

    // Delete 03-song.mp3 (last media file) -> clears to empty state and exits pane-full mode.
    paneContainer.querySelector('[data-action="more"]').click();
    doc.body.querySelector('[data-action="delete-file"]').click();
    await flushMicrotasks();
    assert.deepEqual(deletedPaths, ["media/01-photo.png", "media/02-clip.mp4", "media/03-song.mp3"]);
    assert.equal(headerTitle, "Media viewer");
    assert.equal(headerSubtitle, null);
    assert.equal(currentPresentationMode, "normal");
    assert.equal(paneContainer.querySelector(".app-media-viewer-empty") !== null, true);
    assert.equal(stateChangeCount >= 3, true);
    assert.equal(notifications.filter((note) => note.tone === "info").length, 3);

    // 2. Embedded <stratomicon-media-viewer> advances to next sibling on delete and renders clean empty notice when none remain.
    const embeddedDoc = createMockDocument();
    const { hostEl, viewer } = mountMockViewer(embeddedDoc);
    embeddedDoc.body.appendChild(hostEl);
    const embeddedFiles = [makeImageEntry("solo/a.png", 512), makeImageEntry("solo/b.png", 512)];
    const embeddedDeleted = [];
    viewer.setPluginContext({
        file: embeddedFiles[0],
        files: {
            async deleteVaultFile(relativePath) {
                embeddedDeleted.push(relativePath);
                const idx = embeddedFiles.findIndex((item) => item.relativePath === relativePath);
                if (idx >= 0) {
                    embeddedFiles.splice(idx, 1);
                }
            },
        },
        handler: { extensions: [".png"], mode: "view" },
        hasWasm: false,
        pluginId: "app-media",
        signal: new AbortController().signal,
        transport: {
            listVaultFiles: async () => [...embeddedFiles],
            resolveVaultFileUrl: (relativePath) =>
                `stratomicon-plugin://localhost/vault/${relativePath}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => viewer.disconnectedCallback());
    await flushMicrotasks();

    // Uses local STRAT-UI confirm modal fallback (no shell handle) -> confirm Delete advances to solo/b.png.
    hostEl.querySelector('[data-action="more"]').click();
    embeddedDoc.body.querySelector('[data-action="delete-file"]').click();
    await flushMicrotasks();
    const firstConfirmButton = embeddedDoc.body.querySelector(".skit-modal-backdrop .skit-btn-danger-solid, .skit-modal-backdrop .skit-btn-danger");
    assert.equal(firstConfirmButton !== null, true, "embedded viewer must render local confirm dialog");
    firstConfirmButton.click();
    await flushMicrotasks();
    assert.deepEqual(embeddedDeleted, ["solo/a.png"]);
    assert.equal(
        hostEl.querySelector("img.media-viewer-img")?.src,
        "stratomicon-plugin://localhost/vault/solo/b.png"
    );

    // Deleting the final embedded image renders a clean empty notice.
    hostEl.querySelector('[data-action="more"]').click();
    embeddedDoc.body.querySelector('[data-action="delete-file"]').click();
    await flushMicrotasks();
    const secondConfirmButton = embeddedDoc.body.querySelector(".skit-modal-backdrop .skit-btn-danger-solid, .skit-modal-backdrop .skit-btn-danger");
    assert.equal(secondConfirmButton !== null, true);
    secondConfirmButton.click();
    await flushMicrotasks();
    assert.deepEqual(embeddedDeleted, ["solo/a.png", "solo/b.png"]);
    assert.equal(hostEl.querySelector(".app-media-viewer-empty") !== null, true);
});

test("video_exit_fullscreen_on_end preference normalizes safely and exits fullscreen across video_viewport, Settings -> Media, and video_block_element", async (t) => {
    // 1. Preference normalization: default true, snake/camel false, invalid & prototype fallback to true.
    assert.equal(normalizeMediaPreferences({}).videoExitFullscreenOnEnd, true);
    assert.equal(
        normalizeMediaPreferences({ video_exit_fullscreen_on_end: false }).videoExitFullscreenOnEnd,
        false
    );
    assert.equal(
        normalizeMediaPreferences({ videoExitFullscreenOnEnd: false }).videoExitFullscreenOnEnd,
        false
    );
    assert.equal(
        normalizeMediaPreferences({ video_exit_fullscreen_on_end: "false" }).videoExitFullscreenOnEnd,
        true
    );
    const protoPref = Object.create({ video_exit_fullscreen_on_end: false });
    assert.equal(normalizeMediaPreferences(protoPref).videoExitFullscreenOnEnd, true);

    const makeMockPresentationWindowShell = () => {
        /** @type {Array<WindowPresentationMode>} */
        const history = [];
        /** @type {WindowPresentationMode} */
        let mode = "normal";
        /** @type {Set<(detail: { mode: WindowPresentationMode, previousMode: WindowPresentationMode }) => void>} */
        const listeners = new Set();
        const emit = (previousMode) => {
            for (const listener of listeners) {
                listener({ mode, previousMode });
            }
        };
        return {
            exitPresentationMode() {
                const previousMode = mode;
                mode = history.pop() ?? "normal";
                emit(previousMode);
                return mode;
            },
            getPresentationMode: () => mode,
            onPresentationModeChange(callback) {
                listeners.add(callback);
                return () => listeners.delete(callback);
            },
            setPresentationMode(nextMode) {
                const previousMode = mode;
                if (nextMode === "normal") {
                    history.length = 0;
                } else if (nextMode !== mode) {
                    history.push(mode);
                }
                mode = nextMode;
                emit(previousMode);
                return mode;
            },
        };
    };

    const doc = createMockDocument();
    const transport = {
        resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
    };
    const siblings = [
        {
            fileName: "01-first.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/01-first.mp4",
            sizeBytes: 4096,
        },
        {
            fileName: "02-last.mp4",
            mimeType: "video/mp4",
            relativePath: "clips/02-last.mp4",
            sizeBytes: 4096,
        },
    ];
    const navigatedPaths = [];
    const windowShell = makeMockPresentationWindowShell();
    const host = doc.createElement("div");
    doc.body.appendChild(host);

    const viewport = createVideoViewportController({
        container: host,
        documentObject: doc,
        file: siblings[0],
        globalObject: { document: doc },
        loaderScope: "workspace",
        onNavigateSibling: (nextPath) => {
            navigatedPaths.push(nextPath);
            const matched = siblings.find((entry) => entry.relativePath === nextPath);
            if (matched) {
                viewport.loadFile(matched);
            }
        },
        preferences: normalizeMediaPreferences({}),
        siblings,
        transport,
        windowShell,
    });
    t.after(() => viewport.dispose());

    const videoEl = viewport.elements.video;
    videoEl.duration = 12;
    videoEl.videoWidth = 1280;
    videoEl.videoHeight = 720;
    videoEl.dispatchEvent({ type: "loadedmetadata" });

    // 2. os-fullscreen -> ended without loop -> exits to normal.
    await viewport.setPresentationMode("os-fullscreen");
    assert.equal(windowShell.getPresentationMode(), "os-fullscreen");
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(windowShell.getPresentationMode(), "normal");

    // 3. app-fullscreen -> ended without loop -> exits to normal.
    await viewport.setPresentationMode("app-fullscreen");
    assert.equal(windowShell.getPresentationMode(), "app-fullscreen");
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(windowShell.getPresentationMode(), "normal");

    // 4. Stacked pane-full -> app-fullscreen -> os-fullscreen unwinds past app-fullscreen to pane-full.
    await viewport.setPresentationMode("pane-full");
    await viewport.setPresentationMode("app-fullscreen");
    await viewport.setPresentationMode("os-fullscreen");
    assert.equal(windowShell.getPresentationMode(), "os-fullscreen");
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(windowShell.getPresentationMode(), "pane-full");

    // 5. pane-full is not fullscreen and stays pane-full on ended.
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(windowShell.getPresentationMode(), "pane-full");
    await viewport.setPresentationMode("normal");

    // 6. Regular loop keeps fullscreen active on ended.
    await viewport.setPresentationMode("os-fullscreen");
    viewport.elements.loopButton.click();
    assert.equal(viewport.getState().loop, true);
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(windowShell.getPresentationMode(), "os-fullscreen");
    viewport.elements.loopButton.click();
    assert.equal(viewport.getState().loop, false);

    // 7. Active A-B loop keeps fullscreen active on ended.
    videoEl.currentTime = 2;
    viewport.elements.abLoopButton.click();
    videoEl.currentTime = 10;
    viewport.elements.abLoopButton.click();
    assert.equal(viewport.getState().loopA, 2);
    assert.equal(viewport.getState().loopB, 10);
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(windowShell.getPresentationMode(), "os-fullscreen");
    viewport.elements.abLoopButton.click();
    assert.equal(viewport.getState().loopA, null);

    // 8. videoExitFullscreenOnEnd = false keeps fullscreen active on ended.
    viewport.applyPreferences({ video_exit_fullscreen_on_end: false });
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(windowShell.getPresentationMode(), "os-fullscreen");

    // 9. videoAutoAdvance keeps fullscreen when advancing to a next sibling, and exits on the last sibling.
    viewport.applyPreferences({
        video_auto_advance: true,
        video_exit_fullscreen_on_end: true,
    });
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.deepEqual(navigatedPaths, ["clips/02-last.mp4"]);
    assert.equal(
        windowShell.getPresentationMode(),
        "os-fullscreen",
        "auto-advancing to a next sibling must keep fullscreen active"
    );
    videoEl.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(
        windowShell.getPresentationMode(),
        "normal",
        "ending on the final sibling with no next sibling must exit fullscreen"
    );

    // 10. Standalone DOM fullscreen fallback (no windowShell) calls document.exitFullscreen() on ended.
    const standaloneDoc = createMockDocument();
    let domExitCalls = 0;
    /** @type {any} */ (standaloneDoc).fullscreenElement = null;
    /** @type {any} */ (standaloneDoc).exitFullscreen = async () => {
        domExitCalls += 1;
        /** @type {any} */ (standaloneDoc).fullscreenElement = null;
        standaloneDoc.dispatchEvent({ type: "fullscreenchange" });
    };
    const standaloneHost = standaloneDoc.createElement("div");
    standaloneDoc.body.appendChild(standaloneHost);
    const standaloneViewport = createVideoViewportController({
        container: standaloneHost,
        documentObject: standaloneDoc,
        file: siblings[0],
        globalObject: { document: standaloneDoc },
        loaderScope: "lazy",
        preferences: normalizeMediaPreferences({}),
        transport,
    });
    t.after(() => standaloneViewport.dispose());
    /** @type {any} */ (standaloneViewport.elements.shell).requestFullscreen = async () => {
        /** @type {any} */ (standaloneDoc).fullscreenElement = standaloneViewport.elements.shell;
        standaloneDoc.dispatchEvent({ type: "fullscreenchange" });
    };
    await standaloneViewport.setPresentationMode("os-fullscreen");
    assert.equal(standaloneViewport.getPresentationMode(), "os-fullscreen");
    standaloneViewport.elements.video.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(domExitCalls, 1);
    assert.equal(standaloneViewport.getPresentationMode(), "normal");

    // 11. Settings -> Media toggle persists video_exit_fullscreen_on_end and updates live video windows & blocks.
    const harness = createFakeMediaShellHarness([
        {
            createdAtMs: 2000,
            entityDirective: null,
            entityId: null,
            fileName: "01-first.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 2000,
            relativePath: "clips/01-first.mp4",
            sizeBytes: 4096,
        },
    ]);
    const pluginHandle = await activateAppMedia(harness.context);
    t.after(() => pluginHandle.dispose());

    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());
    const exitFsToggle = settingsContainer.querySelector("#settings-media-video-exit-fullscreen");
    assert.equal(exitFsToggle !== null, true, "Settings -> Media must expose video exit fullscreen switch");
    assert.equal(exitFsToggle.getAttribute("aria-checked"), "true");

    const livePaneContainer = harness.doc.createElement("div");
    harness.doc.body.appendChild(livePaneContainer);
    const liveWinShell = harness.createWindowShell();
    const livePresShell = makeMockPresentationWindowShell();
    liveWinShell.api.exitPresentationMode = livePresShell.exitPresentationMode;
    liveWinShell.api.getPresentationMode = livePresShell.getPresentationMode;
    liveWinShell.api.onPresentationModeChange = livePresShell.onPresentationModeChange;
    liveWinShell.api.setPresentationMode = livePresShell.setPresentationMode;

    const unmountLivePane = harness.getRegisteredWindowType().mount({
        container: livePaneContainer,
        launchParams: { relativePath: "clips/01-first.mp4" },
        restoredState: null,
        windowId: "win-live-exit-fs",
        windowShell: liveWinShell.api,
    });
    t.after(() => unmountLivePane());
    await flushMicrotasks();

    const liveVideo = livePaneContainer.querySelector("video.video-viewer-video");
    assert.equal(liveVideo !== null, true);

    // Disable preference via Settings -> Media toggle: live open video stays in fullscreen on ended.
    exitFsToggle.click();
    await flushMicrotasks();
    assert.equal(harness.configStore.video_exit_fullscreen_on_end, false);
    assert.equal(exitFsToggle.getAttribute("aria-checked"), "false");
    livePresShell.setPresentationMode("os-fullscreen");
    liveVideo.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(livePresShell.getPresentationMode(), "os-fullscreen");

    // Re-enable preference via Settings -> Media toggle: live open video exits fullscreen on ended.
    exitFsToggle.click();
    await flushMicrotasks();
    assert.equal(harness.configStore.video_exit_fullscreen_on_end, true);
    assert.equal(exitFsToggle.getAttribute("aria-checked"), "true");
    liveVideo.dispatchEvent({ type: "ended" });
    await flushMicrotasks();
    assert.equal(livePresShell.getPresentationMode(), "normal");

    // 12. Inline <stratomicon-video-block> exits fullscreen only when <video> owns fullscreen, !loop, and option enabled.
    const VideoBlockCtor = harness.context.globalObject.customElements.get("stratomicon-video-block");
    assert.equal(typeof VideoBlockCtor, "function");
    let blockExitCalls = 0;
    /** @type {any} */ (harness.doc).fullscreenElement = null;
    /** @type {any} */ (harness.doc).exitFullscreen = async () => {
        blockExitCalls += 1;
        /** @type {any} */ (harness.doc).fullscreenElement = null;
    };

    const mountVideoBlock = (extraFields = []) => {
        const blockEl = new VideoBlockCtor();
        blockEl.ownerDocument = harness.doc;
        harness.doc.body.appendChild(blockEl);
        blockEl.setPluginContext({
            nom: {
                block: {
                    children: [
                        {
                            arguments: [{ kind: "quoted", value: "clips/01-first.mp4" }],
                            kind: "field",
                            name: "src",
                        },
                        ...extraFields,
                    ],
                    directive: "app-media::video",
                    id: "vidBlkFs01",
                    kind: "block",
                },
                globalObject: harness.context.globalObject,
                isEditing: false,
                readOnly: false,
            },
            transport: harness.context.transport,
        });
        t.after(() => blockEl.disconnectedCallback());
        blockEl.querySelector('[data-action="play-video-block"]').click();
        return blockEl.querySelector("video.video-block-video");
    };

    const nonLoopBlockVideo = mountVideoBlock();
    assert.equal(nonLoopBlockVideo !== null, true);
    /** @type {any} */ (harness.doc).fullscreenElement = nonLoopBlockVideo;
    nonLoopBlockVideo.dispatchEvent({ type: "ended" });
    assert.equal(blockExitCalls, 1);
    assert.equal(/** @type {any} */ (harness.doc).fullscreenElement === null, true);

    // Unrelated ancestor fullscreen element must never be exited by an inline video block.
    const unrelatedHost = harness.doc.createElement("div");
    /** @type {any} */ (harness.doc).fullscreenElement = unrelatedHost;
    nonLoopBlockVideo.dispatchEvent({ type: "ended" });
    assert.equal(blockExitCalls, 1);
    assert.equal(/** @type {any} */ (harness.doc).fullscreenElement === unrelatedHost, true);
    /** @type {any} */ (harness.doc).fullscreenElement = null;

    // Looping video block must NOT exit fullscreen on ended.
    const loopBlockVideo = mountVideoBlock([
        { arguments: [{ kind: "bare", value: "true" }], kind: "field", name: "loop" },
    ]);
    /** @type {any} */ (harness.doc).fullscreenElement = loopBlockVideo;
    loopBlockVideo.dispatchEvent({ type: "ended" });
    assert.equal(blockExitCalls, 1);
    assert.equal(/** @type {any} */ (harness.doc).fullscreenElement === loopBlockVideo, true);
    /** @type {any} */ (harness.doc).fullscreenElement = null;

    // Clipped video block (`end 8`) exits fullscreen when active playback reaches end, not when paused.
    const clippedBlockVideo = mountVideoBlock([
        { arguments: [{ kind: "bare", value: "8" }], kind: "field", name: "end" },
    ]);
    clippedBlockVideo.pause = () => {
        clippedBlockVideo.paused = true;
    };
    clippedBlockVideo.paused = true;
    clippedBlockVideo.currentTime = 8.1;
    /** @type {any} */ (harness.doc).fullscreenElement = clippedBlockVideo;
    clippedBlockVideo.dispatchEvent({ type: "timeupdate" });
    assert.equal(blockExitCalls, 1, "manual seek past end while already paused must not exit fullscreen");
    clippedBlockVideo.paused = false;
    clippedBlockVideo.currentTime = 8.1;
    clippedBlockVideo.dispatchEvent({ type: "timeupdate" });
    assert.equal(clippedBlockVideo.paused, true);
    assert.equal(blockExitCalls, 2, "active playback reaching end offset must exit fullscreen");

    // Turning off video_exit_fullscreen_on_end prevents inline video block fullscreen exit too.
    exitFsToggle.click();
    await flushMicrotasks();
    assert.equal(harness.configStore.video_exit_fullscreen_on_end, false);
    /** @type {any} */ (harness.doc).fullscreenElement = nonLoopBlockVideo;
    nonLoopBlockVideo.dispatchEvent({ type: "ended" });
    assert.equal(blockExitCalls, 2);
    assert.equal(/** @type {any} */ (harness.doc).fullscreenElement === nonLoopBlockVideo, true);
    /** @type {any} */ (harness.doc).fullscreenElement = null;

    // 13. Audit regressions: WebKit fullscreen fallback, disposed video block guard, and concurrent setMode cancellation.
    exitFsToggle.click();
    await flushMicrotasks();
    assert.equal(harness.configStore.video_exit_fullscreen_on_end, true);

    let webkitVideoExitCalls = 0;
    /** @type {any} */ (nonLoopBlockVideo).webkitDisplayingFullscreen = true;
    /** @type {any} */ (nonLoopBlockVideo).webkitExitFullscreen = () => {
        webkitVideoExitCalls += 1;
        /** @type {any} */ (nonLoopBlockVideo).webkitDisplayingFullscreen = false;
    };
    nonLoopBlockVideo.dispatchEvent({ type: "ended" });
    assert.equal(webkitVideoExitCalls, 1, "WebKit video fullscreen fallback must exit on ended");

    // Detached/disposed block ignores late ended events and never calls exitFullscreen.
    const disposableBlockEl = new VideoBlockCtor();
    disposableBlockEl.ownerDocument = harness.doc;
    harness.doc.body.appendChild(disposableBlockEl);
    disposableBlockEl.setPluginContext({
        nom: {
            block: {
                children: [
                    {
                        arguments: [{ kind: "quoted", value: "clips/01-first.mp4" }],
                        kind: "field",
                        name: "src",
                    },
                ],
                directive: "app-media::video",
                id: "vidBlkFs02",
                kind: "block",
            },
            globalObject: harness.context.globalObject,
            isEditing: false,
            readOnly: false,
        },
        transport: harness.context.transport,
    });
    disposableBlockEl.querySelector('[data-action="play-video-block"]').click();
    const staleBlockVideo = disposableBlockEl.querySelector("video.video-block-video");
    assert.equal(staleBlockVideo !== null, true);
    disposableBlockEl.disconnectedCallback();
    /** @type {any} */ (harness.doc).fullscreenElement = staleBlockVideo;
    staleBlockVideo.dispatchEvent({ type: "ended" });
    assert.equal(blockExitCalls, 2, "disposed video block must not exit fullscreen on late ended");
    /** @type {any} */ (harness.doc).fullscreenElement = null;

    // Newer setMode() mid-await cancels an in-flight exitFullscreen() unwind loop.
    let resolveDeferredExit = null;
    let deferredExitCalls = 0;
    let asyncMode = "os-fullscreen";
    const asyncShell = {
        exitPresentationMode() {
            deferredExitCalls += 1;
            if (deferredExitCalls === 1) {
                return new Promise((resolve) => {
                    resolveDeferredExit = () => {
                        asyncMode = "app-fullscreen";
                        resolve(asyncMode);
                    };
                });
            }
            asyncMode = "normal";
            return Promise.resolve(asyncMode);
        },
        getPresentationMode: () => asyncMode,
        onPresentationModeChange: () => () => {},
        setPresentationMode(nextMode) {
            asyncMode = nextMode;
            return Promise.resolve(asyncMode);
        },
    };
    const raceDoc = createMockDocument();
    const raceHost = raceDoc.createElement("div");
    raceDoc.body.appendChild(raceHost);
    const raceViewport = createVideoViewportController({
        container: raceHost,
        documentObject: raceDoc,
        file: siblings[0],
        globalObject: { document: raceDoc },
        loaderScope: "workspace",
        preferences: normalizeMediaPreferences({}),
        transport,
        windowShell: asyncShell,
    });
    t.after(() => raceViewport.dispose());
    raceViewport.elements.video.dispatchEvent({ type: "ended" });
    assert.equal(deferredExitCalls, 1);
    await raceViewport.setPresentationMode("app-fullscreen");
    resolveDeferredExit?.();
    await flushMicrotasks();
    assert.equal(
        deferredExitCalls,
        1,
        "stale exitFullscreen loop must stop after concurrent setMode supersedes it"
    );
    assert.equal(raceViewport.getPresentationMode(), "app-fullscreen");
});

test("app-media status banner supports copy and dismiss across video, audio, and image viewports without clearing Inspector diagnostics", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string, message: string | null }>} */
    const logs = [];
    const log = {
        debug: (event, fields, message = null) => logs.push({ event, fields, level: "debug", message }),
        error: (event, fields, message = null) => logs.push({ event, fields, level: "error", message }),
        info: (event, fields, message = null) => logs.push({ event, fields, level: "info", message }),
        warn: (event, fields, message = null) => logs.push({ event, fields, level: "warn", message }),
    };

    const mp4VorbisReport = {
        audioTracks: [
            {
                bitDepth: null,
                bitrateKbps: 122,
                channels: 2,
                codecId: "mp4a.DD",
                codecName: "Vorbis",
                codecRfc6381: "vorbis",
                sampleRateHz: 44100,
            },
        ],
        bitrateKbps: 1450,
        container: "mp4",
        containerBrand: "isom",
        declaredMime: "video/mp4",
        detectedMime: "video/mp4",
        durationMs: 208_000,
        extension: ".mp4",
        extensionMismatch: false,
        image: null,
        issues: [],
        mediaKind: "video",
        moovPlacement: "faststart",
        sizeBytes: 37_500_000,
        subtitleTrackCount: 0,
        videoTracks: [
            {
                codecId: "avc1.640028",
                codecName: "H.264",
                codecRfc6381: "avc1.640028",
                fpsX100: 2500,
                height: 1080,
                width: 1920,
            },
        ],
    };

    // 1. Video viewport: copy button copies exact warning text, dismiss hides banner without losing Inspector probe state.
    /** @type {Array<string>} */
    const copiedTexts = [];
    /** @type {Array<{ message: string, tone: string }>} */
    const notifications = [];
    let latestVideoProbeEvent = null;
    const videoHost = doc.createElement("div");
    doc.body.appendChild(videoHost);
    let copyShouldFail = false;
    let copyUseNumericDomException = false;
    const videoShell = {
        async copyText(text) {
            if (copyShouldFail) {
                const err = copyUseNumericDomException
                    ? Object.assign(new Error("Security error"), { code: 18, name: "SecurityError" })
                    : Object.assign(new Error("Clipboard denied"), { name: "NotAllowedError" });
                throw err;
            }
            copiedTexts.push(text);
            return true;
        },
        getVaultEpoch: () => 1,
        notify: (message, tone = "info") => notifications.push({ message, tone }),
    };
    const videoViewport = createVideoViewportController({
        container: videoHost,
        documentObject: doc,
        file: {
            displayPath: "/home/stefan/Videos/secret-vorbis.mp4",
            fileName: "secret-vorbis.mp4",
            fileUrl: "stratomicon-plugin://localhost/system-file/token-copy-01",
            mimeType: "video/mp4",
            probeMedia: async () => mp4VorbisReport,
            sizeBytes: mp4VorbisReport.sizeBytes,
            sourceKind: "system",
        },
        globalObject: {
            document: doc,
            navigator: {
                mediaCapabilities: {
                    async decodingInfo(config) {
                        return { supported: !config.audio };
                    },
                },
            },
        },
        log,
        onProbeReport: (event) => {
            latestVideoProbeEvent = event;
        },
        preferences: normalizeMediaPreferences({}),
        shell: videoShell,
        transport: {},
        ui: STRATOMICON_UI,
    });
    t.after(() => videoViewport.dispose());
    videoViewport.elements.video.canPlayType = (mime) => (mime.includes("vorbis") ? "" : "probably");
    videoViewport.reload(1);
    await flushMicrotasks();

    const videoBanner = videoHost.querySelector(".media-viewer-status");
    assert.equal(videoBanner !== null, true);
    assert.equal(videoBanner.hidden, false);
    const copyBtn = videoBanner.querySelector('[data-action="copy-status"]');
    const dismissBtn = videoBanner.querySelector('[data-action="dismiss-status"]');
    assert.equal(copyBtn !== null, true, "video status banner must render a copy button");
    assert.equal(dismissBtn !== null, true, "video status banner must render a dismiss button");
    assert.equal(copyBtn.getAttribute("aria-label"), "Copy message");
    assert.equal(dismissBtn.getAttribute("aria-label"), "Dismiss message");

    copyBtn.click();
    await flushMicrotasks();
    assert.equal(copiedTexts.length, 1);
    assert.equal(
        copiedTexts[0].includes("Audio codec Vorbis (vorbis, tag mp4a.DD)"),
        true,
        "copy button must copy the exact diagnostic warning text"
    );
    assert.equal(copyBtn.getAttribute("data-copied"), "true");
    assert.equal(
        notifications.some((item) => item.tone === "info"),
        true,
        "successful copy must notify via shell.notify"
    );

    // Clipboard failure logs redacted media.status_copy_failed warning without leaking message or path,
    // and ignores legacy numeric DOMException.code in favor of error.name.
    copyShouldFail = true;
    copyUseNumericDomException = true;
    copyBtn.click();
    await flushMicrotasks();
    const copyFailLogs = logs.filter((entry) => entry.event === "media.status_copy_failed");
    assert.equal(copyFailLogs.length, 1, "clipboard rejection must log media.status_copy_failed");
    assert.equal(copyFailLogs[0].level, "warn");
    assert.equal(copyFailLogs[0].fields.code, "SecurityError");
    assert.equal(JSON.stringify(copyFailLogs[0]).includes("secret-vorbis.mp4"), false);
    copyShouldFail = false;
    copyUseNumericDomException = false;

    // Dismiss hides banner, restores keyboard focus to parent shell when focused, survives loadedmetadata,
    // and preserves probeState.diagnostics for Inspector.
    dismissBtn.focus();
    dismissBtn.click();
    assert.equal(videoBanner.hidden, true, "dismiss button must hide active warning banner");
    assert.equal(
        doc.activeElement === videoHost.querySelector(".media-viewer-shell"),
        true,
        "dismissing focused banner button must restore focus to parent viewer shell"
    );
    videoViewport.elements.video.videoWidth = 1920;
    videoViewport.elements.video.videoHeight = 1080;
    videoViewport.elements.video.duration = 208;
    videoViewport.elements.video.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(videoBanner.hidden, true, "loadedmetadata must not resurrect dismissed identical warning");
    assert.equal(
        latestVideoProbeEvent?.state?.diagnostics?.some((d) => d.code === "audio_codec_unsupported"),
        true,
        "dismissing banner must keep probe diagnostics intact for Inspector"
    );

    // Subsequent fatal error overrides dismissed warning and re-opens banner with error tone.
    videoViewport.elements.video.paused = true;
    videoViewport.elements.video.play = () =>
        Promise.reject(Object.assign(new Error("The media resource is not suitable"), { name: "NotSupportedError" }));
    videoViewport.play();
    await flushMicrotasks();
    assert.equal(videoBanner.hidden, false, "fatal error must re-open dismissed warning banner");
    assert.equal(videoBanner.getAttribute("data-tone"), "error");

    // Reloading resets dismiss state so warning re-appears cleanly.
    videoViewport.reload(2);
    await flushMicrotasks();
    assert.equal(videoBanner.hidden, false, "reloading file must clear dismissed banner state");
    assert.equal(videoBanner.getAttribute("data-tone"), "warn");

    // 2. Audio viewport: copy falls back to navigator.clipboard.writeText and dismiss hides banner.
    /** @type {Array<string>} */
    const navigatorCopied = [];
    const audioHost = doc.createElement("div");
    doc.body.appendChild(audioHost);
    const audioViewport = createAudioViewportController({
        container: audioHost,
        documentObject: doc,
        file: {
            displayPath: "audio/non-pcm.wav",
            fileName: "non-pcm.wav",
            relativePath: "audio/non-pcm.wav",
            sizeBytes: 120_000,
            sourceKind: "vault",
        },
        files: {
            async probeVaultMedia() {
                return {
                    audioTracks: [
                        {
                            bitDepth: 16,
                            bitrateKbps: 128,
                            channels: 2,
                            codecId: "wma2_0x0161",
                            codecName: "WMA v2",
                            codecRfc6381: null,
                            sampleRateHz: 44100,
                        },
                    ],
                    bitrateKbps: 128,
                    container: "wav",
                    containerBrand: null,
                    declaredMime: "audio/wav",
                    detectedMime: "audio/wav",
                    durationMs: 12_000,
                    extension: ".wav",
                    extensionMismatch: false,
                    image: null,
                    issues: ["unsupported_wav_format_tag"],
                    mediaKind: "audio",
                    moovPlacement: null,
                    sizeBytes: 120_000,
                    subtitleTrackCount: 0,
                    videoTracks: [],
                };
            },
        },
        globalObject: {
            document: doc,
            navigator: {
                clipboard: {
                    async writeText(text) {
                        navigatorCopied.push(text);
                    },
                },
            },
        },
        log,
        preferences: normalizeMediaPreferences({}),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => audioViewport.dispose());
    await flushMicrotasks();

    const audioBanner = audioHost.querySelector(".media-viewer-status");
    assert.equal(audioBanner !== null, true);
    assert.equal(audioBanner.hidden, false);
    const audioCopyBtn = audioBanner.querySelector('[data-action="copy-status"]');
    const audioDismissBtn = audioBanner.querySelector('[data-action="dismiss-status"]');
    assert.equal(audioCopyBtn !== null, true);
    assert.equal(audioDismissBtn !== null, true);
    audioCopyBtn.click();
    await flushMicrotasks();
    assert.equal(navigatorCopied.length, 1);
    assert.equal(navigatorCopied[0].includes("WMA v2"), true);
    audioDismissBtn.click();
    assert.equal(audioBanner.hidden, true);

    // 3. Image viewport: fatal image error banner also exposes copy and dismiss controls.
    /** @type {Array<string>} */
    const imageCopied = [];
    const imageHost = doc.createElement("div");
    doc.body.appendChild(imageHost);
    const imageViewport = createImageViewportController({
        container: imageHost,
        documentObject: doc,
        file: {
            displayPath: "images/corrupt.png",
            fileName: "corrupt.png",
            relativePath: "images/corrupt.png",
            sizeBytes: 128,
            sourceKind: "vault",
        },
        globalObject: { document: doc },
        log,
        preferences: normalizeMediaPreferences({}),
        shell: {
            async copyText(text) {
                imageCopied.push(text);
                return true;
            },
            getVaultEpoch: () => 1,
            notify: () => {},
        },
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => imageViewport.dispose());
    imageViewport.elements.image.dispatchEvent({ type: "error" });
    await flushMicrotasks();

    const imageBanner = imageHost.querySelector(".media-viewer-status");
    assert.equal(imageBanner !== null, true);
    assert.equal(imageBanner.hidden, false);
    assert.equal(imageBanner.getAttribute("data-tone"), "error");
    const imageCopyBtn = imageBanner.querySelector('[data-action="copy-status"]');
    const imageDismissBtn = imageBanner.querySelector('[data-action="dismiss-status"]');
    assert.equal(imageCopyBtn !== null, true);
    assert.equal(imageDismissBtn !== null, true);
    imageCopyBtn.click();
    await flushMicrotasks();
    assert.equal(imageCopied.length, 1);
    assert.equal(imageCopied[0].includes("Could not load"), true);
    imageDismissBtn.click();
    assert.equal(imageBanner.hidden, true);
});

test("app-media extended playback diagnostics detect silent/black no-error media failures and log every warning via context.log", async (t) => {
    const doc = createMockDocument();
    /** @type {Array<{ event: string, fields: Record<string, any>, level: string, message: string | null, pluginId: string }>} */
    const recordedPluginLogs = [];
    const scopedTransportForLog = {
        async pluginLogEvent(pluginId, level, event, fields, message) {
            recordedPluginLogs.push({ event, fields, level, message, pluginId });
            return { recorded: true };
        },
    };
    const pluginLog = createPluginLogApi(scopedTransportForLog, "app-media");

    // 1. Unsupported container (AVI with XVID/PCM where codecRfc6381 is null) without native <video> error
    //    must log media.video_container_unsupported, surface warning in banner, and flag Inspector Container row.
    const aviReport = {
        audioTracks: [
            {
                bitDepth: 16,
                bitrateKbps: 1411,
                channels: 2,
                codecId: "pcm_0x0001",
                codecName: "PCM",
                codecRfc6381: null,
                sampleRateHz: 44100,
            },
        ],
        bitrateKbps: 2200,
        container: "avi",
        containerBrand: null,
        declaredMime: "video/x-msvideo",
        detectedMime: "video/x-msvideo",
        durationMs: 45_000,
        extension: ".avi",
        extensionMismatch: false,
        image: null,
        issues: [],
        mediaKind: "video",
        moovPlacement: null,
        sizeBytes: 12_300_000,
        subtitleTrackCount: 0,
        videoTracks: [
            {
                codecId: "XVID",
                codecName: "MPEG-4",
                codecRfc6381: null,
                fpsX100: 2500,
                height: 480,
                width: 640,
            },
        ],
    };
    let latestAviProbeState = null;
    const aviHost = doc.createElement("div");
    doc.body.appendChild(aviHost);
    const aviViewport = createVideoViewportController({
        container: aviHost,
        documentObject: doc,
        file: {
            displayPath: "/home/stefan/Videos/legacy-xvid.avi",
            fileName: "legacy-xvid.avi",
            fileUrl: "stratomicon-plugin://localhost/system-file/token-avi-01",
            mimeType: "video/x-msvideo",
            probeMedia: async () => aviReport,
            sizeBytes: aviReport.sizeBytes,
            sourceKind: "system",
        },
        globalObject: { document: doc },
        log: pluginLog,
        onProbeReport: (event) => {
            latestAviProbeState = event.state;
        },
        preferences: normalizeMediaPreferences({}),
        transport: {},
        ui: STRATOMICON_UI,
    });
    t.after(() => aviViewport.dispose());
    aviViewport.elements.video.canPlayType = () => "";
    aviViewport.reload(1);
    await flushMicrotasks();

    const containerWarnLogs = recordedPluginLogs.filter(
        (entry) => entry.event === "media.video_container_unsupported"
    );
    assert.equal(containerWarnLogs.length >= 1, true, "must log media.video_container_unsupported");
    const aviWarnLog = containerWarnLogs[containerWarnLogs.length - 1];
    assert.equal(aviWarnLog.pluginId, "app-media");
    assert.equal(aviWarnLog.level, "warn");
    assert.equal(aviWarnLog.fields.container, "avi");
    assert.equal(aviWarnLog.fields.containerCanPlay, "unsupported");
    assert.equal(JSON.stringify(aviWarnLog).includes("legacy-xvid.avi"), false);
    assert.equal(JSON.stringify(aviWarnLog).includes("token-avi-01"), false);

    const aviBanner = aviHost.querySelector(".media-viewer-status");
    assert.equal(aviBanner.hidden, false, "unsupported AVI container must show warning banner");
    assert.equal(aviBanner.getAttribute("data-tone"), "warn");
    assert.equal(aviBanner.textContent.includes("AVI container"), true);
    assert.equal(aviBanner.textContent.includes("MPEG-4"), true);

    const inspectorHost = doc.createElement("div");
    renderMediaInspectorDrawer({
        container: inspectorHost,
        documentObject: doc,
        fileName: "legacy-xvid.avi",
        isSystemFile: true,
        mimeType: "video/x-msvideo",
        pathLabel: "/home/stefan/Videos/legacy-xvid.avi",
        probeState: latestAviProbeState,
        sizeBytes: aviReport.sizeBytes,
        tagDetail: null,
        ui: STRATOMICON_UI,
    });
    assert.equal(
        inspectorHost.textContent.includes("AVI · unsupported"),
        true,
        "Inspector container row must flag unsupported container"
    );

    // 2. Playback-breaking container issue (drm_encrypted_stream) surfaces in banner and logs warn;
    //    pure container_extension_mismatch logs warn without flashing a blocking warning banner.
    recordedPluginLogs.length = 0;
    const drmHost = doc.createElement("div");
    doc.body.appendChild(drmHost);
    const drmViewport = createVideoViewportController({
        container: drmHost,
        documentObject: doc,
        file: {
            displayPath: "movies/protected.wmv",
            fileName: "protected.wmv",
            relativePath: "movies/protected.wmv",
            sizeBytes: 5_000_000,
            sourceKind: "vault",
        },
        files: {
            async probeVaultMedia() {
                return {
                    ...aviReport,
                    audioTracks: [],
                    container: "asf",
                    declaredMime: "video/x-ms-wmv",
                    detectedMime: "video/x-ms-wmv",
                    extension: ".wmv",
                    issues: ["drm_encrypted_stream"],
                    videoTracks: [],
                };
            },
        },
        globalObject: { document: doc },
        log: pluginLog,
        preferences: normalizeMediaPreferences({}),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => drmViewport.dispose());
    drmViewport.elements.video.canPlayType = () => "maybe";
    drmViewport.reload(1);
    await flushMicrotasks();

    const drmLogs = recordedPluginLogs.filter((entry) => entry.event === "media.video_container_issue");
    assert.equal(drmLogs.length >= 1, true, "must log media.video_container_issue");
    assert.equal(drmLogs[drmLogs.length - 1].level, "warn");
    const drmBanner = drmHost.querySelector(".media-viewer-status");
    assert.equal(drmBanner.hidden, false, "DRM container issue must display warning banner");
    assert.equal(drmBanner.textContent.includes("DRM-encrypted"), true);

    const mismatchHost = doc.createElement("div");
    doc.body.appendChild(mismatchHost);
    const mismatchViewport = createVideoViewportController({
        container: mismatchHost,
        documentObject: doc,
        file: {
            displayPath: "movies/renamed.mp4",
            fileName: "renamed.mp4",
            relativePath: "movies/renamed.mp4",
            sizeBytes: 2_000_000,
            sourceKind: "vault",
        },
        files: {
            async probeVaultMedia() {
                return {
                    audioTracks: [],
                    bitrateKbps: 1000,
                    container: "webm",
                    containerBrand: "webm",
                    declaredMime: "video/mp4",
                    detectedMime: "video/webm",
                    durationMs: 10_000,
                    extension: ".mp4",
                    extensionMismatch: true,
                    image: null,
                    issues: ["container_extension_mismatch"],
                    mediaKind: "video",
                    moovPlacement: null,
                    sizeBytes: 2_000_000,
                    subtitleTrackCount: 0,
                    videoTracks: [
                        {
                            codecId: "V_VP9",
                            codecName: "VP9",
                            codecRfc6381: "vp09",
                            fpsX100: 3000,
                            height: 720,
                            width: 1280,
                        },
                    ],
                };
            },
        },
        globalObject: { document: doc },
        log: pluginLog,
        preferences: normalizeMediaPreferences({}),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => mismatchViewport.dispose());
    mismatchViewport.elements.video.canPlayType = () => "probably";
    mismatchViewport.reload(1);
    await flushMicrotasks();
    assert.equal(
        mismatchHost.querySelector(".media-viewer-status").hidden,
        true,
        "pure extension mismatch must not flash false-positive banner when playable"
    );

    // 3. Combined video + audio unsupported codecs surface BOTH causes in banner and log both warnings.
    recordedPluginLogs.length = 0;
    const bothHost = doc.createElement("div");
    doc.body.appendChild(bothHost);
    const bothViewport = createVideoViewportController({
        container: bothHost,
        documentObject: doc,
        file: {
            displayPath: "movies/hevc-vorbis.mp4",
            fileName: "hevc-vorbis.mp4",
            relativePath: "movies/hevc-vorbis.mp4",
            sizeBytes: 9_000_000,
            sourceKind: "vault",
        },
        files: {
            async probeVaultMedia() {
                return {
                    audioTracks: [
                        {
                            bitDepth: null,
                            bitrateKbps: 122,
                            channels: 2,
                            codecId: "mp4a.DD",
                            codecName: "Vorbis",
                            codecRfc6381: "vorbis",
                            sampleRateHz: 44100,
                        },
                    ],
                    bitrateKbps: 4200,
                    container: "mp4",
                    containerBrand: "isom",
                    declaredMime: "video/mp4",
                    detectedMime: "video/mp4",
                    durationMs: 30_000,
                    extension: ".mp4",
                    extensionMismatch: false,
                    image: null,
                    issues: [],
                    mediaKind: "video",
                    moovPlacement: "faststart",
                    sizeBytes: 9_000_000,
                    subtitleTrackCount: 0,
                    videoTracks: [
                        {
                            codecId: "hvc1.1.6.L120.B0",
                            codecName: "HEVC",
                            codecRfc6381: "hvc1.1.6.L120.B0",
                            fpsX100: 2400,
                            height: 2160,
                            width: 3840,
                        },
                    ],
                };
            },
        },
        globalObject: {
            document: doc,
            navigator: {
                mediaCapabilities: {
                    async decodingInfo() {
                        return { supported: false };
                    },
                },
            },
        },
        log: pluginLog,
        preferences: normalizeMediaPreferences({}),
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        ui: STRATOMICON_UI,
    });
    t.after(() => bothViewport.dispose());
    bothViewport.elements.video.canPlayType = (mime) =>
        mime.includes("hvc1") || mime.includes("vorbis") ? "" : "probably";
    bothViewport.reload(1);
    await flushMicrotasks();

    const bothBanner = bothHost.querySelector(".media-viewer-status");
    assert.equal(bothBanner.hidden, false);
    assert.equal(bothBanner.textContent.includes("Video codec HEVC"), true);
    assert.equal(bothBanner.textContent.includes("Audio codec Vorbis"), true);
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_codec_unsupported"),
        true
    );
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_audio_codec_unsupported"),
        true
    );

    // 4. Runtime zero video dimensions (loadeddata with 0x0) emits media.video_track_unavailable and
    //    auto-clears when lazy resize reports real dimensions; zero decoded frames emits media.video_decode_stalled.
    recordedPluginLogs.length = 0;
    const runtimeVideoEl = doc.createElement("video");
    runtimeVideoEl.canPlayType = () => "maybe";
    runtimeVideoEl.videoWidth = 0;
    runtimeVideoEl.videoHeight = 0;
    runtimeVideoEl.readyState = 2;
    runtimeVideoEl.networkState = 2;
    runtimeVideoEl.paused = false;
    runtimeVideoEl.ended = false;
    runtimeVideoEl.currentTime = 0.1;
    runtimeVideoEl.getVideoPlaybackQuality = () => ({ droppedVideoFrames: 0, totalVideoFrames: 0 });
    /** @type {Array<any>} */
    const runtimeProbeStates = [];
    const runtimeLoader = createManagedVideoLoader({
        files: {
            async probeVaultMedia() {
                return {
                    audioTracks: [],
                    bitrateKbps: 1500,
                    container: "matroska",
                    containerBrand: "matroska",
                    declaredMime: "video/x-matroska",
                    detectedMime: "video/x-matroska",
                    durationMs: 25_000,
                    extension: ".mkv",
                    extensionMismatch: false,
                    image: null,
                    issues: [],
                    mediaKind: "video",
                    moovPlacement: null,
                    sizeBytes: 4_500_000,
                    subtitleTrackCount: 0,
                    videoTracks: [
                        {
                            codecId: "V_MPEG2",
                            codecName: "MPEG-2",
                            codecRfc6381: null,
                            fpsX100: 2500,
                            height: 576,
                            width: 720,
                        },
                    ],
                };
            },
        },
        globalObject: { document: doc },
        log: pluginLog,
        onProbeReport: (state) => runtimeProbeStates.push(state),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: runtimeVideoEl,
    });
    t.after(() => runtimeLoader.dispose());

    runtimeLoader.load({ kind: "vault", relativePath: "movies/mpeg2.mkv" });
    await flushMicrotasks();
    runtimeVideoEl.dispatchEvent({ type: "loadeddata" });

    const videoTrackLogs = recordedPluginLogs.filter(
        (entry) => entry.event === "media.video_track_unavailable"
    );
    assert.equal(videoTrackLogs.length, 1, "0x0 loadeddata must log media.video_track_unavailable");
    assert.equal(videoTrackLogs[0].level, "warn");
    assert.equal(videoTrackLogs[0].fields.reason, "zero_video_dimensions");
    assert.equal(
        runtimeProbeStates[runtimeProbeStates.length - 1].diagnostics.some(
            (item) => item.code === "video_track_unavailable"
        ),
        true
    );

    // Lazy resize delivering real dimensions must clear video_track_unavailable automatically.
    runtimeVideoEl.videoWidth = 720;
    runtimeVideoEl.videoHeight = 576;
    runtimeVideoEl.dispatchEvent({ type: "resize" });
    assert.equal(
        runtimeProbeStates[runtimeProbeStates.length - 1].diagnostics.some(
            (item) => item.code === "video_track_unavailable"
        ),
        false,
        "positive resize dimensions must clear video_track_unavailable"
    );

    // Active playback advancing >= 1.5s with totalVideoFrames === 0 logs media.video_decode_stalled.
    runtimeVideoEl.currentTime = 0.2;
    runtimeVideoEl.dispatchEvent({ type: "timeupdate" });
    runtimeVideoEl.currentTime = 2.0;
    runtimeVideoEl.dispatchEvent({ type: "timeupdate" });
    const videoDecodeLogs = recordedPluginLogs.filter(
        (entry) => entry.event === "media.video_decode_stalled"
    );
    assert.equal(videoDecodeLogs.length, 1, "0 decoded frames must log media.video_decode_stalled");
    assert.equal(videoDecodeLogs[0].level, "warn");
    assert.equal(videoDecodeLogs[0].fields.totalVideoFrames, "0");

    // 5. Audio runtime check works even when probe bridge is absent (report === null).
    recordedPluginLogs.length = 0;
    const noProbeAudioEl = doc.createElement("audio");
    noProbeAudioEl.audioTracks = { length: 0 };
    noProbeAudioEl.readyState = 1;
    /** @type {Array<any>} */
    const noProbeAudioStates = [];
    const noProbeAudioLoader = createManagedAudioLoader({
        audioElement: noProbeAudioEl,
        globalObject: { document: doc },
        log: pluginLog,
        onProbeReport: (state) => noProbeAudioStates.push(state),
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => noProbeAudioLoader.dispose());
    noProbeAudioLoader.load({ kind: "vault", relativePath: "audio/unknown.opus" });
    noProbeAudioEl.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.audio_audio_track_unavailable"),
        true,
        "audio player with 0 runtime tracks must warn even without probe report"
    );
    assert.equal(
        noProbeAudioStates[noProbeAudioStates.length - 1].diagnostics.some(
            (item) => item.code === "audio_track_unavailable"
        ),
        true
    );

    // 6. Silent NETWORK_NO_SOURCE (no native error), load_stalled (auto-clearing on late loadedmetadata),
    //    and playback_stalled (frozen currentTime while playing) all warn and log; unload() does not false-trigger.
    recordedPluginLogs.length = 0;
    const noSourceVideoEl = doc.createElement("video");
    noSourceVideoEl.readyState = 0;
    noSourceVideoEl.networkState = 3;
    const noSourceLoader = createManagedVideoLoader({
        globalObject: { document: doc },
        log: pluginLog,
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: noSourceVideoEl,
    });
    t.after(() => noSourceLoader.dispose());
    noSourceLoader.load({ kind: "vault", relativePath: "movies/silent-fail.rm" });
    noSourceVideoEl.dispatchEvent({ type: "suspend" });
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_no_playable_source"),
        true,
        "NETWORK_NO_SOURCE at HAVE_NOTHING must log media.video_no_playable_source"
    );
    assert.equal(
        noSourceLoader.getProbeState().diagnostics.some((d) => d.code === "no_playable_source"),
        true
    );

    // Unload firing emptied at NETWORK_NO_SOURCE must NOT trigger no_playable_source.
    recordedPluginLogs.length = 0;
    const unloadVideoEl = doc.createElement("video");
    unloadVideoEl.readyState = 0;
    unloadVideoEl.networkState = 3;
    const unloadLoader = createManagedVideoLoader({
        globalObject: { document: doc },
        log: pluginLog,
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: unloadVideoEl,
    });
    t.after(() => unloadLoader.dispose());
    unloadLoader.load({ kind: "vault", relativePath: "movies/normal.mp4" });
    unloadLoader.unload();
    unloadVideoEl.dispatchEvent({ type: "emptied" });
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_no_playable_source"),
        false,
        "unloaded video firing emptied must never emit no_playable_source"
    );

    // Bounded load_stalled and playback_stalled timers fire and auto-clear on recovery.
    recordedPluginLogs.length = 0;
    const stallVideoEl = doc.createElement("video");
    stallVideoEl.readyState = 0;
    stallVideoEl.networkState = 2;
    stallVideoEl.paused = true;
    stallVideoEl.ended = false;
    stallVideoEl.currentTime = 0;
    const stallLoader = createManagedVideoLoader({
        globalObject: { document: doc },
        loadStallTimeoutMs: 20,
        log: pluginLog,
        playbackStallTimeoutMs: 20,
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: stallVideoEl,
    });
    t.after(() => stallLoader.dispose());
    stallLoader.load({ kind: "vault", relativePath: "movies/stalled-load.mkv" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_load_stalled"),
        true,
        "stuck HAVE_NOTHING load must emit media.video_load_stalled"
    );
    assert.equal(
        stallLoader.getProbeState().diagnostics.some((d) => d.code === "load_stalled"),
        true
    );

    // Late loadedmetadata clears load_stalled automatically.
    stallVideoEl.readyState = 1;
    stallVideoEl.videoWidth = 1280;
    stallVideoEl.videoHeight = 720;
    stallVideoEl.duration = 12;
    stallVideoEl.dispatchEvent({ type: "loadedmetadata" });
    assert.equal(
        stallLoader.getProbeState().diagnostics.some((d) => d.code === "load_stalled"),
        false,
        "late loadedmetadata must clear load_stalled warning"
    );

    // Frozen playback timer emits media.video_playback_stalled and clears on timeupdate progress.
    stallVideoEl.paused = false;
    stallVideoEl.dispatchEvent({ type: "play" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_playback_stalled"),
        true,
        "frozen active playback must emit media.video_playback_stalled"
    );
    assert.equal(
        stallLoader.getProbeState().diagnostics.some((d) => d.code === "playback_stalled"),
        true
    );
    stallVideoEl.currentTime = 0.5;
    stallVideoEl.dispatchEvent({ type: "timeupdate" });
    assert.equal(
        stallLoader.getProbeState().diagnostics.some((d) => d.code === "playback_stalled"),
        false,
        "advancing playback time must clear playback_stalled warning"
    );

    // 7. Playback-breaking container_issue suppresses redundant load_stalled timeout warnings.
    recordedPluginLogs.length = 0;
    const drmStallEl = doc.createElement("video");
    drmStallEl.canPlayType = () => "maybe";
    drmStallEl.readyState = 0;
    drmStallEl.networkState = 2;
    const drmStallLoader = createManagedVideoLoader({
        files: {
            async probeVaultMedia() {
                return {
                    ...aviReport,
                    audioTracks: [],
                    container: "asf",
                    declaredMime: "video/x-ms-wmv",
                    detectedMime: "video/x-ms-wmv",
                    extension: ".wmv",
                    issues: ["drm_encrypted_stream"],
                    videoTracks: [],
                };
            },
        },
        globalObject: { document: doc },
        loadStallTimeoutMs: 20,
        log: pluginLog,
        scope: "workspace",
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
        videoElement: drmStallEl,
    });
    t.after(() => drmStallLoader.dispose());
    drmStallLoader.load({ kind: "vault", relativePath: "movies/protected-stall.wmv" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_container_issue"),
        true,
        "DRM issue must emit media.video_container_issue"
    );
    assert.equal(
        recordedPluginLogs.some((entry) => entry.event === "media.video_load_stalled"),
        false,
        "playback-breaking container_issue must suppress redundant load_stalled warning"
    );
});

test("stratomicon-image-block renders bounded resting SVG previews directly and shows neutral unsupported placeholder without alert banner", async (t) => {
    const doc = createMockDocument();
    const globalObject = {
        Blob,
        HTMLElement: MockElement,
        URL,
        customElements: doc.customElements,
        document: doc,
    };
    registerNomComponents(globalObject);
    t.after(() => disposePluginRuntime());

    const transport = {
        resolveVaultFileUrl(relativePath) {
            return `stratomicon-plugin://localhost/vault/${relativePath}`;
        },
    };

    // 1. Bounded resting .svg loads direct sandboxed URL and bypasses context.thumbnails.bindImage.
    let thumbBindCalls = 0;
    const svgHost = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(svgHost);
    svgHost.setPluginContext({
        nom: {
            block: {
                children: [
                    {
                        arguments: [{ kind: "quoted", value: "diagrams/architecture.svg" }],
                        kind: "field",
                        name: "src",
                    },
                ],
                directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
                id: "imgSvg0001",
            },
            globalObject,
            isEditing: false,
            onRegisterCardChrome() {},
            readOnly: true,
            vaultEpoch: 1,
        },
        previews: {
            async inspect() {
                return { mimeType: "image/svg+xml", sizeBytes: 2048 };
            },
        },
        signal: new AbortController().signal,
        thumbnails: {
            bindImage() {
                thumbBindCalls += 1;
                return { dispose() {}, trimMemory() {} };
            },
        },
        transport,
    });
    await flushMicrotasks();
    assert.equal(thumbBindCalls, 0, "resting .svg block must not invoke OS thumbnailer");
    const svgImg = svgHost.querySelector("img.media-block-img");
    assert.equal(svgImg !== null, true);
    assert.equal(
        svgImg.src,
        "stratomicon-plugin://localhost/vault/diagrams/architecture.svg"
    );
    assert.equal(svgHost.querySelector(".media-block-missing") === null, true);

    // 2. Oversized resting .svg (> 4 MiB) shows neutral .media-block-unsupported placeholder (no role=alert).
    const bigSvgHost = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(bigSvgHost);
    bigSvgHost.setPluginContext({
        nom: {
            block: {
                children: [
                    {
                        arguments: [{ kind: "quoted", value: "diagrams/massive.svg" }],
                        kind: "field",
                        name: "src",
                    },
                ],
                directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
                id: "imgSvg0002",
            },
            globalObject,
            isEditing: false,
            onRegisterCardChrome() {},
            readOnly: true,
            vaultEpoch: 1,
        },
        previews: {
            async inspect() {
                return { mimeType: "image/svg+xml", sizeBytes: 5 * 1024 * 1024 };
            },
        },
        signal: new AbortController().signal,
        thumbnails: {
            bindImage() {
                thumbBindCalls += 1;
                return { dispose() {}, trimMemory() {} };
            },
        },
        transport,
    });
    await flushMicrotasks();
    const bigUnsupported = bigSvgHost.querySelector(".media-block-unsupported");
    assert.equal(bigUnsupported !== null, true, "oversized .svg must render neutral unsupported notice");
    assert.equal(bigUnsupported.getAttribute("role"), null);
    assert.equal(bigSvgHost.querySelector(".media-block-missing") === null, true);
    assert.equal(bigSvgHost.querySelector("img.media-block-img") === null, true);

    // 3. Unsupported non-SVG thumbnail renders neutral .media-block-unsupported placeholder.
    const unsupportedHost = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(unsupportedHost);
    unsupportedHost.setPluginContext({
        nom: {
            block: {
                children: [
                    {
                        arguments: [{ kind: "quoted", value: "assets/raw.avif" }],
                        kind: "field",
                        name: "src",
                    },
                ],
                directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
                id: "imgAvf0003",
            },
            globalObject,
            isEditing: false,
            onRegisterCardChrome() {},
            readOnly: true,
            vaultEpoch: 1,
        },
        signal: new AbortController().signal,
        thumbnails: {
            bindImage(_img, opts) {
                opts.onUnsupported?.({ animated: false, mimeType: "image/avif" });
                return { dispose() {}, trimMemory() {} };
            },
        },
        transport,
    });
    const avifUnsupported = unsupportedHost.querySelector(".media-block-unsupported");
    assert.equal(avifUnsupported !== null, true, "unsupported thumbnail must render neutral notice");
    assert.equal(avifUnsupported.getAttribute("role"), null);
    assert.equal(unsupportedHost.querySelector(".media-block-missing") === null, true);

    // 4. Real operational error still renders .media-block-missing with role=alert.
    const brokenHost = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(brokenHost);
    brokenHost.setPluginContext({
        nom: {
            block: {
                children: [
                    {
                        arguments: [{ kind: "quoted", value: "assets/broken.png" }],
                        kind: "field",
                        name: "src",
                    },
                ],
                directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
                id: "imgErr0004",
            },
            globalObject,
            isEditing: false,
            onRegisterCardChrome() {},
            readOnly: true,
            vaultEpoch: 1,
        },
        signal: new AbortController().signal,
        thumbnails: {
            bindImage(_img, opts) {
                opts.onError?.({ code: "thumbnail_os_backend_failed", message: "OS backend failed." });
                return { dispose() {}, trimMemory() {} };
            },
        },
        transport,
    });
    const missingAlert = brokenHost.querySelector(".media-block-missing");
    assert.equal(missingAlert !== null, true);
    assert.equal(missingAlert.getAttribute("role"), "alert");

    // 5. Disposing host while previews.inspect is pending does not attach a leaked loader afterward.
    let resolveDeferredInspect = null;
    let urlCallsAfterDispose = 0;
    const disposedHost = doc.createElement("stratomicon-image-block");
    doc.body.appendChild(disposedHost);
    disposedHost.setPluginContext({
        nom: {
            block: {
                children: [
                    {
                        arguments: [{ kind: "quoted", value: "diagrams/late.svg" }],
                        kind: "field",
                        name: "src",
                    },
                ],
                directive: APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
                id: "imgSvg0005",
            },
            globalObject,
            isEditing: false,
            onRegisterCardChrome() {},
            readOnly: true,
            vaultEpoch: 1,
        },
        previews: {
            inspect() {
                return new Promise((resolve) => {
                    resolveDeferredInspect = resolve;
                });
            },
        },
        signal: new AbortController().signal,
        transport: {
            resolveVaultFileUrl(relativePath) {
                urlCallsAfterDispose += 1;
                return `stratomicon-plugin://localhost/vault/${relativePath}`;
            },
        },
    });
    disposedHost.disconnectedCallback();
    resolveDeferredInspect?.({ mimeType: "image/svg+xml", sizeBytes: 128 });
    await flushMicrotasks();
    assert.equal(urlCallsAfterDispose, 0, "disposed SVG block must not load after late inspect");
});
