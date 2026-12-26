// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Comprehensive unit and integration tests for Stratomicon's mandatory Core `app-images` (`0.10.0`):
 * - Pure model helpers (formats, binary byte sizing, aspect ratio, zoom steps, unique import paths, base64)
 * - Standalone `<stratomicon-image-viewer>` `file_handler` (safe `<img>`, zoom/pan/rotate/flip/backdrop/
 *   pixelated/shortcuts/sibling nav, `transport.openFileExternally`, `bytesBase64` Blob fallback,
 *   and `trimPluginMemory` + `visibilitychange` restoration)
 * - Multi-window `app-images:images` workspace (gallery grid, density/sort, Folders & filters + Details
 *   drawers, lightbox, rename/move/duplicate/delete, clipboard paste, HTML5 drop, Tauri OS external drop,
 *   reactive events, per-window `context.state`, and `Settings -> Images`)
 * - `.nom` `<stratomicon-image-block>` `block_handler` (Canonical Framed Block Card, inline vault picker,
 *   paste/drop binary import, missing-file error, and lossless `NOM-EXT-001` unknown-field preservation)
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    APP_IMAGES_SETTINGS_SECTION_ID,
    APP_IMAGES_WINDOW_TYPE_ID,
    StratomiconImageViewer,
    activate as activateAppImages,
    disposePluginRuntime,
    formatByteSize,
    registerNomComponents,
    trimPluginMemory,
} from "../../plugins/core/app-images/ui/app-images.js";
import { handleExternalOsDrop } from "../../plugins/core/app-images/ui/image_gallery_actions.js";
import {
    buildNomImageBlockSnippet,
    buildPastedImageFileName,
    buildTransformCss,
    buildUniqueImportTargetPath,
    decodeBase64ToBytes,
    encodeUint8ArrayToBase64,
    formatAspectRatio,
    formatDimensionsSummary,
    isSafeVaultImagePath,
    isValidNomStringScalar,
    normalizeImagePreferences,
    normalizeImportFolder,
    stepZoomPercent,
} from "../../plugins/core/app-images/ui/image_model.js";
import { createManagedImageLoader } from "../../plugins/core/app-images/ui/image_source_loader.js";
import { createImageViewportController } from "../../plugins/core/app-images/ui/image_viewport.js";
import { createMockDocument, MockElement } from "./helpers/mock_dom.mjs";

const PNG_HEADER_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HEADER_BASE64 = encodeUint8ArrayToBase64(PNG_HEADER_BYTES);

async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 15));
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
        gallery_density: "medium",
        import_folder: "assets/images",
        pixelated_rendering: false,
    };
    const eventHandlers = new Map();
    const notifications = [];
    const copiedTexts = [];
    const openedVaultFiles = [];
    const spawnedWindows = [];
    const externalOpens = [];
    const revealedPaths = [];
    const importedExternalFiles = [];
    let promptReply = null;
    let confirmReply = true;
    let registeredWindowType = null;
    let registeredSettingsSection = null;
    let registeredStateProvider = null;
    let stateDirtyCount = 0;
    let vaultEpoch = 1;

    const shell = {
        closeSettings() {},
        async copyText(text) {
            copiedTexts.push(text);
            return true;
        },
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
        openVaultFile(relativePath) {
            openedVaultFiles.push(relativePath);
        },
        registerSettingsSection(spec) {
            registeredSettingsSection = spec;
            return () => {
                registeredSettingsSection = null;
            };
        },
        registerWindowType(spec) {
            registeredWindowType = spec;
            return () => {
                registeredWindowType = null;
            };
        },
        async showConfirm(spec) {
            return typeof confirmReply === "function" ? confirmReply(spec) : confirmReply;
        },
        async showPrompt(spec) {
            return typeof promptReply === "function" ? promptReply(spec) : promptReply;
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
        async revealFileInExplorer(relativePath) {
            revealedPaths.push(relativePath);
            return null;
        },
    };

    const files = {
        async copyVaultFile(sourcePath, targetPath) {
            const created = makeImageEntry(targetPath, 4096);
            vaultFiles.push(created);
            return created;
        },
        async createBinaryVaultFile(relativePath, bytesBase64) {
            const bytes = decodeBase64ToBytes(bytesBase64);
            const created = makeImageEntry(relativePath, bytes?.length ?? 0);
            vaultFiles.push(created);
            return created;
        },
        async deleteVaultFile(relativePath) {
            const index = vaultFiles.findIndex((entry) => entry.relativePath === relativePath);
            if (index >= 0) {
                vaultFiles.splice(index, 1);
            }
            return { entityCount: 0 };
        },
        async importVaultFile(sourcePath, targetRelativePath) {
            importedExternalFiles.push({ sourcePath, targetRelativePath });
            const created = makeImageEntry(targetRelativePath, 1024);
            vaultFiles.push(created);
            return created;
        },
        async moveVaultFile(oldPath, newPath) {
            const target = vaultFiles.find((entry) => entry.relativePath === oldPath);
            const fileName = newPath.split("/").pop() ?? newPath;
            if (target) {
                target.relativePath = newPath;
                target.fileName = fileName;
            }
            return {
                entity: null,
                entityId: null,
                fileName,
                indexStatus: "clean",
                isNom: false,
                newRelativePath: newPath,
                oldRelativePath: oldPath,
                sizeBytes: target?.sizeBytes ?? 0,
            };
        },
    };

    const config = {
        async get() {
            return { ...configStore };
        },
        async setOption(key, value) {
            configStore[key] = value;
            return { ...configStore };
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
        config,
        documentObject: doc,
        files,
        globalObject,
        log: { debug() {}, error() {}, info() {}, warn() {} },
        pluginId: "app-images",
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
        const drawers = new Map();
        const externalDropHandlers = [];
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
                onExternalFileDrop(handler) {
                    externalDropHandlers.push(handler);
                    return () => {};
                },
                registerDrawerView(side, spec) {
                    assert.ok(
                        side === "left" || side === "right" || side === "bottom",
                        `registerDrawerView requires a valid side argument, got ${String(side)}`
                    );
                    const drawerContainer = doc.createElement("div");
                    const unmount = spec.mount(drawerContainer);
                    drawers.set(spec.id, { container: drawerContainer, side, spec, unmount });
                    return () => {
                        unmount?.();
                        drawers.delete(spec.id);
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
            deliverExternalDrop(dropEvent) {
                for (const handler of externalDropHandlers) {
                    handler(dropEvent);
                }
            },
            drawers,
            meta,
        };
    };

    return {
        abortController,
        bumpVaultEpoch() {
            vaultEpoch += 1;
            return vaultEpoch;
        },
        configStore,
        context,
        copiedTexts,
        createWindowShell,
        doc,
        emitShellEvent,
        externalOpens,
        getRegisteredSettings: () => registeredSettingsSection,
        getRegisteredStateProvider: () => registeredStateProvider,
        getRegisteredWindowType: () => registeredWindowType,
        getStateDirtyCount: () => stateDirtyCount,
        importedExternalFiles,
        notifications,
        openedVaultFiles,
        revealedPaths,
        setConfirmReply(reply) {
            confirmReply = reply;
        },
        setPromptReply(reply) {
            promptReply = reply;
        },
        spawnedWindows,
        vaultFiles,
    };
}

test("image_model pure helpers handle binary sizes, aspect ratios, zoom steps, base64, and unique import paths", () => {
    assert.equal(formatByteSize(512), "512 B");
    assert.equal(formatByteSize(2048), "2.0 KiB");
    assert.equal(formatByteSize(2 * 1024 * 1024), "2.00 MiB");
    assert.equal(formatAspectRatio(1920, 1080), "16:9");
    assert.equal(formatDimensionsSummary(1920, 1080), "1920 × 1080 · 16:9 · 2.1 MP");
    assert.equal(stepZoomPercent(100, 1), 125);
    assert.equal(stepZoomPercent(100, -1), 75);
    assert.equal(
        buildTransformCss({ flipHorizontal: true, flipVertical: false, rotationDegrees: 90 }),
        "rotate(90deg) scale(-1, 1)"
    );

    const encoded = encodeUint8ArrayToBase64(PNG_HEADER_BYTES);
    assert.deepEqual(decodeBase64ToBytes(encoded), PNG_HEADER_BYTES);

    const uniqueTarget = buildUniqueImportTargetPath(
        ["assets/images/photo.png", "assets/images/photo-2.png"],
        "assets/images",
        "../.hidden:photo.png"
    );
    assert.equal(uniqueTarget, "assets/images/hidden-photo.png");
    const dedupedTarget = buildUniqueImportTargetPath(
        ["assets/images/photo.png", "assets/images/photo-2.png"],
        "assets/images",
        "photo.png"
    );
    assert.equal(dedupedTarget, "assets/images/photo-3.png");

    const pasted = buildPastedImageFileName("image/webp", new Date(Date.UTC(2026, 11, 25, 9, 5, 3)));
    assert.equal(pasted, "pasted-20261225-090503.webp");
    assert.ok(buildNomImageBlockSnippet("assets/hero.png", "Hero").includes('src "assets/hero.png"'));
    assert.equal(normalizeImagePreferences({ import_folder: "../escape" }).importFolder, "assets/images");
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

    // Rotate, flip, backdrop cycle, pixelated toggle, zoom controls, and shortcuts.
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

    // Sibling Next button loads media/b.webp.
    hostEl.querySelector('[data-action="next"]').click();
    await flushMicrotasks();
    assert.equal(img.src, "stratomicon-plugin://localhost/vault/media/b.webp");

    // Open externally invokes transport.openFileExternally on the active sibling.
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

        // trimPluginMemory must revoke the Blob URL and detach img src.
        trimPluginMemory();
        assert.deepEqual(revokedUrls, ["blob:mock-image-1"]);
        assert.equal(img.getAttribute("src"), null);

        // Returning to visible restores the image automatically.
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

test("app-images multi-window workspace provides gallery, drawers, lightbox, CRUD, paste/OS drop import, state, and Settings", async () => {
    const harness = createFakeImagesShellHarness([
        makeImageEntry("assets/hero.png", 8192, 2000),
        makeImageEntry("diagrams/flow.svg", 1024, 3000),
    ]);
    const handle = await activateAppImages(harness.context);

    try {
        const windowSpec = harness.getRegisteredWindowType();
        assert.equal(windowSpec.id, APP_IMAGES_WINDOW_TYPE_ID);
        assert.equal(windowSpec.windowMode, "multi");

        const settingsSpec = harness.getRegisteredSettings();
        assert.equal(settingsSpec.id, APP_IMAGES_SETTINGS_SECTION_ID);

        // Mount Settings -> Images and update import folder + default backdrop.
        const settingsContainer = harness.doc.createElement("div");
        const unmountSettings = settingsSpec.mount(settingsContainer);
        const backdropSelect = settingsContainer.querySelector("#settings-images-default-backdrop");
        backdropSelect.value = "checkerboard";
        backdropSelect.dispatchEvent({ type: "change" });
        const folderInput = settingsContainer.querySelector("#settings-images-import-folder");
        folderInput.value = "media/inbox";
        folderInput.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(harness.configStore.default_backdrop, "checkerboard");
        assert.equal(harness.configStore.import_folder, "media/inbox");
        unmountSettings();

        // Mount Images multi-window pane.
        const windowContainer = harness.doc.createElement("div");
        const winShell = harness.createWindowShell();
        const unmountWindow = windowSpec.mount({
            container: windowContainer,
            launchParams: null,
            restoredState: null,
            windowId: "win-img-1",
            windowShell: winShell.api,
        });
        await flushMicrotasks();

        const cards = windowContainer.querySelectorAll(".app-images-card");
        assert.equal(cards.length, 2, "gallery grid must render both vault images");

        // Left drawer registers on "left", Right drawer on "right", and debounced search preserves <input>.
        assert.equal(winShell.drawers.get("folders").side, "left");
        assert.equal(winShell.drawers.get("details").side, "right");
        const foldersDrawer = winShell.drawers.get("folders").container;
        const searchInput = foldersDrawer.querySelector(".app-images-drawer-search");
        searchInput.value = "flow";
        searchInput.dispatchEvent({ type: "input" });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(windowContainer.querySelectorAll(".app-images-card").length, 1);
        assert.equal(
            foldersDrawer.querySelector(".app-images-drawer-search"),
            searchInput,
            "search input node must remain mounted across filter updates to preserve focus and IME"
        );
        searchInput.value = "";
        searchInput.dispatchEvent({ type: "input" });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(windowContainer.querySelectorAll(".app-images-card").length, 2);

        // Select first image and verify Details drawer actions (Copy path, Copy .nom block, Duplicate, Rename, Delete).
        windowContainer.querySelector('[data-relative-path="assets/hero.png"]').click();
        const detailsDrawer = winShell.drawers.get("details").container;
        detailsDrawer.querySelector('[data-action="copy-path"]').click();
        detailsDrawer.querySelector('[data-action="copy-nom-block"]').click();
        await flushMicrotasks();
        assert.equal(harness.copiedTexts[0], "assets/hero.png");
        assert.ok(harness.copiedTexts[1].includes('src "assets/hero.png"'));

        detailsDrawer.querySelector('[data-action="duplicate-image"]').click();
        await flushMicrotasks();
        assert.ok(harness.vaultFiles.some((entry) => entry.relativePath === "assets/hero-2.png"));

        // Clipboard paste image import saves into configured media/inbox folder.
        windowContainer.dispatchEvent({
            clipboardData: {
                items: [
                    {
                        getAsFile: () => ({
                            arrayBuffer: async () => PNG_HEADER_BYTES.buffer,
                            name: "",
                            type: "image/png",
                        }),
                        kind: "file",
                        type: "image/png",
                    },
                ],
            },
            preventDefault() {},
            target: windowContainer,
            type: "paste",
        });
        await flushMicrotasks();
        assert.ok(
            harness.vaultFiles.some((entry) => entry.relativePath.startsWith("media/inbox/pasted-")),
            "clipboard paste must create a binary image file in the configured import folder"
        );

        // External Tauri OS drop imports an external image via files.importVaultFile.
        winShell.deliverExternalDrop({ paths: ["/home/user/Pictures/sunset.webp"] });
        await flushMicrotasks();
        assert.equal(harness.importedExternalFiles.length, 1);
        assert.equal(
            harness.importedExternalFiles[0].targetRelativePath,
            "media/inbox/sunset.webp"
        );

        // Double-click enters Lightbox and captures per-window state.
        windowContainer.querySelector('[data-relative-path="assets/hero.png"]').dispatchEvent({
            type: "dblclick",
        });
        await flushMicrotasks();
        assert.ok(windowContainer.querySelector(".image-viewer-shell"), "must enter Lightbox");
        const captured = harness.getRegisteredStateProvider().capture();
        assert.equal(captured.windows["win-img-1"].mode, "lightbox");
        assert.equal(captured.windows["win-img-1"].selectedPath, "assets/hero.png");

        // Escape returns to Gallery.
        windowContainer
            .querySelector(".image-viewer-shell")
            .dispatchEvent({ key: "Escape", preventDefault() {}, type: "keydown" });
        assert.ok(windowContainer.querySelector(".app-images-grid"));

        // Delete with confirmation removes the selected image.
        harness.setConfirmReply(true);
        winShell.drawers.get("details").container.querySelector('[data-action="delete-image"]').click();
        await flushMicrotasks();
        assert.equal(
            harness.vaultFiles.some((entry) => entry.relativePath === "assets/hero.png"),
            false
        );

        unmountWindow();
    } finally {
        handle.dispose();
        disposePluginRuntime();
    }
});

test("stratomicon-image-block renders Canonical Framed Block Card, inline vault picker, paste import, and preserves NOM-EXT-001 fields", async () => {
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
    assert.ok(BlockCtor, "registerNomComponents must define stratomicon-image-block");

    const blockAst = {
        children: [
            { arguments: [{ kind: "quoted", value: "assets/arch.png" }], kind: "field", name: "src" },
            { arguments: [{ kind: "quoted", value: "Architecture" }], kind: "field", name: "caption" },
            { arguments: [{ kind: "quoted", value: "custom-meta" }], kind: "field", name: "x_custom" },
        ],
        directive: "image",
        id: "img001",
    };

    const chromes = [];
    const mutatedBlocks = [];
    const createdBinaries = [];
    const transport = {
        async createBinaryVaultFile(relativePath, bytesBase64) {
            createdBinaries.push({ bytesBase64, relativePath });
            return makeImageEntry(relativePath, 8);
        },
        async listVaultFiles() {
            return [makeImageEntry("assets/arch.png", 4096), makeImageEntry("assets/logo.webp", 2048)];
        },
        resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
    };

    const element = new BlockCtor();
    element.ownerDocument = doc;
    doc.body.appendChild(element);

    // Resting Display/Edit card requests framed chrome and renders safe <img> + caption.
    element.setPluginContext({
        config: { async get() { return {}; } },
        log: { debug() {}, error() {}, info() {}, warn() {} },
        nom: {
            block: blockAst,
            globalObject: mockGlobal,
            isEditing: false,
            onRegisterCardChrome: (chrome) => chromes.push(chrome),
            readOnly: false,
            theme: "dark",
        },
        pluginId: "app-images",
        signal: new AbortController().signal,
        transport,
    });
    assert.equal(chromes.at(-1), "framed");
    const restingImg = element.querySelector("img.image-block-img");
    assert.equal(restingImg.src, "stratomicon-plugin://localhost/vault/assets/arch.png");
    assert.equal(element.querySelector(".image-block-caption").textContent, "Architecture");

    // Inline Edit mode requests default chrome, lists vault images, picks logo.webp, and preserves x_custom!
    element.updateNomContext({
        block: blockAst,
        globalObject: mockGlobal,
        isEditing: true,
        onInputBlock: (updated) => mutatedBlocks.push(updated),
        onMutateBlock: (updated) => mutatedBlocks.push(updated),
        onRegisterCardChrome: (chrome) => chromes.push(chrome),
        readOnly: false,
        theme: "dark",
    });
    await flushMicrotasks();
    assert.equal(chromes.at(-1), "default");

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

    // Pasting an image inside the block editor imports it and updates `src`.
    element.querySelector(".image-block-editor").dispatchEvent({
        clipboardData: {
            items: [
                {
                    getAsFile: () => ({
                        arrayBuffer: async () => PNG_HEADER_BYTES.buffer,
                        name: "pasted.png",
                        type: "image/png",
                    }),
                    kind: "file",
                    type: "image/png",
                },
            ],
        },
        preventDefault() {},
        type: "paste",
    });
    await flushMicrotasks();
    assert.equal(createdBinaries.length, 1);
    assert.equal(
        blockAst.children.find((field) => field.name === "src").arguments[0].value,
        "assets/images/pasted.png"
    );

    element.disconnectedCallback();
    disposePluginRuntime();
});

test("image_model hardens regex state, filename sanitization, strict Base64, chunked encoding, and minimal .nom snippets", () => {
    // Non-global test regex must return identical results across repeated calls.
    for (let i = 0; i < 4; i += 1) {
        assert.equal(normalizeImportFolder("bad:folder"), "assets/images");
        assert.equal(normalizeImportFolder("media/screenshots"), "media/screenshots");
    }

    // Alternating leading/trailing dots/spaces and Windows reserved DOS device names.
    assert.equal(
        buildUniqueImportTargetPath([], "assets/images", ". . .secret.png"),
        "assets/images/secret.png"
    );
    assert.equal(
        buildUniqueImportTargetPath([], "assets/images", "CON .png"),
        "assets/images/image.png"
    );
    assert.equal(
        buildUniqueImportTargetPath([], "assets/images", "bypass.nom."),
        "assets/images/bypass.png"
    );

    // Strict Base64 rejects mid-string padding and invalid lengths; chunked encoder roundtrips 40 KiB.
    assert.equal(decodeBase64ToBytes("AAAA=AAA", {}), null);
    assert.equal(decodeBase64ToBytes("AA=A", {}), null);
    assert.equal(decodeBase64ToBytes("A", {}), null);

    const largeBytes = new Uint8Array(40_961);
    for (let i = 0; i < largeBytes.length; i += 1) {
        largeBytes[i] = (i * 31) & 0xff;
    }
    const largeEncoded = encodeUint8ArrayToBase64(largeBytes);
    assert.deepEqual(decodeBase64ToBytes(largeEncoded, {}), largeBytes);

    // Minimal canonical snippet omits default `align center` and `width auto`.
    const snippet = buildNomImageBlockSnippet("assets/hero.png", "Hero");
    assert.ok(snippet.includes('src "assets/hero.png"'));
    assert.ok(snippet.includes('alt "Hero"'));
    assert.equal(snippet.includes("align center"), false);
    assert.equal(snippet.includes("width auto"), false);

    assert.equal(formatDimensionsSummary(0.2, 0.2), "");
    assert.equal(isSafeVaultImagePath("../escape.png"), false);
    assert.equal(isSafeVaultImagePath("assets/hero.png"), true);
    assert.equal(isValidNomStringScalar("bad\u0007bell"), false);
    assert.equal(isValidNomStringScalar("bad\u202ebidi"), false);
    assert.equal(isValidNomStringScalar("bad\ud800lone"), false);
    assert.equal(isValidNomStringScalar("Safe caption"), true);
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
            onLoaded: (m) => loadedCalls.push(m),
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

        // Unloaded offscreen thumbnails must NOT reload when document becomes visible again.
        offscreenLoader.unload();
        assert.equal(offscreenImg.getAttribute("src"), null);

        // disposePluginRuntime while activate() is active disposes only lazy loaders, never workspace.
        disposePluginRuntime();
        assert.equal(lazyImg.getAttribute("src"), null);
        assert.equal(workspaceImg.src, "stratomicon-plugin://localhost/vault/assets/hero.png?v=42");

        // trimPluginMemory trims active workspace loader and suppresses stale load events.
        trimPluginMemory();
        assert.equal(workspaceImg.getAttribute("src"), null);
        workspaceImg.naturalWidth = 320;
        workspaceImg.naturalHeight = 200;
        workspaceImg.dispatchEvent({ type: "load" });
        assert.equal(loadedCalls.length, 0, "stale load event while trimmed must be ignored");

        // visibilitychange -> visible restores workspace loader with cacheBustToken, keeps offscreen unloaded.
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

    // applyPreferences updates unoverridden backdrop/pixelated live.
    controller.applyPreferences(
        normalizeImagePreferences({
            default_backdrop: "dark",
            default_fit_mode: "actual",
            pixelated_rendering: true,
        })
    );
    assert.equal(stage.dataset.backdrop, "dark");
    assert.equal(img.classList.contains("image-viewer-img-pixelated"), true);

    // Manual override followed by reset restores updated preference defaults.
    container.querySelector('[data-action="rotate-cw"]').click();
    assert.equal(img.style.transform, "rotate(90deg)");
    container.querySelector('[data-action="reset"]').click();
    assert.equal(img.style.transform, "");
    assert.equal(stage.dataset.backdrop, "dark");
    assert.equal(img.classList.contains("image-viewer-img-pixelated"), true);

    // defaultPrevented and isInteractionBlocked suppress keyboard shortcuts.
    shellEl.dispatchEvent({ defaultPrevented: true, key: "r", preventDefault() {}, type: "keydown" });
    assert.equal(img.style.transform, "");
    blocked = true;
    shellEl.dispatchEvent({ key: "r", preventDefault() {}, type: "keydown" });
    assert.equal(img.style.transform, "");

    // lostpointercapture cleanly ends drag-panning state.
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

test("app-images gallery handles IntersectionObserver lazy thumbnails, CoreEventEnvelope filtering, applySavedState on mounted panes, and invalid Settings revert", async () => {
    const observedTargets = [];
    let observerCallback = null;
    class FakeIntersectionObserver {
        constructor(callback) {
            observerCallback = callback;
        }
        disconnect() {
            observedTargets.length = 0;
        }
        observe(target) {
            observedTargets.push(target);
        }
    }

    const harness = createFakeImagesShellHarness([
        makeImageEntry("assets/one.png", 1024, 1000),
        makeImageEntry("assets/two.webp", 2048, 2000),
    ]);
    harness.context.globalObject.IntersectionObserver = FakeIntersectionObserver;
    let listCalls = 0;
    const origListVaultFiles = harness.context.transport.listVaultFiles;
    harness.context.transport.listVaultFiles = async () => {
        listCalls += 1;
        return origListVaultFiles();
    };

    const handle = await activateAppImages(harness.context);
    try {
        // Invalid import_folder in Settings reverts input to saved value and notifies user.
        const settingsContainer = harness.doc.createElement("div");
        const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
        const folderInput = settingsContainer.querySelector("#settings-images-import-folder");
        folderInput.value = "../escape";
        folderInput.dispatchEvent({ type: "change" });
        assert.equal(folderInput.value, "assets/images");
        assert.equal(harness.configStore.import_folder, "assets/images");
        assert.ok(harness.notifications.some((entry) => entry.tone === "warn"));
        unmountSettings();

        // Mount window and verify IntersectionObserver defers loading until intersecting.
        const windowContainer = harness.doc.createElement("div");
        const winShell = harness.createWindowShell();
        const unmountWindow = harness.getRegisteredWindowType().mount({
            container: windowContainer,
            launchParams: null,
            restoredState: null,
            windowId: "win-obs-1",
            windowShell: winShell.api,
        });
        await flushMicrotasks();

        assert.equal(observedTargets.length, 2);
        const firstImg = observedTargets[0].querySelector("img");
        assert.equal(firstImg.getAttribute("src"), null, "unintersected card must stay unloaded");
        observerCallback([{ isIntersecting: true, target: observedTargets[0] }]);
        assert.equal(firstImg.src, "stratomicon-plugin://localhost/vault/assets/one.png");
        observerCallback([{ isIntersecting: false, target: observedTargets[0] }]);
        assert.equal(firstImg.getAttribute("src"), null, "offscreen card must unload src");

        // Format chip toggles aria-pressed cleanly.
        const foldersDrawer = winShell.drawers.get("folders").container;
        const findWebpChip = () =>
            foldersDrawer
                .querySelectorAll(".app-images-format-chips button")
                .find((button) => button.textContent.startsWith("WEBP"));
        const webpChip = findWebpChip();
        assert.ok(webpChip, "expected WEBP format chip");
        assert.equal(webpChip.getAttribute("aria-pressed"), "false");
        webpChip.click();
        assert.equal(findWebpChip().getAttribute("aria-pressed"), "true");

        // CoreEventEnvelope with unrelated .nom file must NOT trigger vault list refresh.
        const listCallsBeforeEvents = listCalls;
        harness.emitShellEvent("core:file:changed", {
            event: { relativePath: "notes/readme.nom", type: "vault_file_changed" },
            seq: 1,
            vaultEpoch: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(listCalls, listCallsBeforeEvents);

        // CoreEventEnvelope with image file DOES trigger debounced refresh.
        harness.emitShellEvent("core:file:changed", {
            event: { relativePath: "assets/one.png", type: "vault_file_changed" },
            seq: 2,
            vaultEpoch: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(listCalls, listCallsBeforeEvents + 1);

        // applySavedState hydrates an already-mounted pane directly into Lightbox.
        harness.getRegisteredStateProvider().restore({
            data: {
                windows: {
                    "win-obs-1": {
                        mode: "lightbox",
                        selectedPath: "assets/two.webp",
                    },
                },
            },
        });
        assert.ok(windowContainer.querySelector(".image-viewer-shell"));

        unmountWindow();
    } finally {
        handle.dispose();
        disposePluginRuntime();
    }
});

test("stratomicon-image-block uses onDirtyChange without exiting edit mode, omits default enum fields, and guards invalid src/paste", async () => {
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
        directive: "image",
        id: "img002",
    };

    let dirtyCalls = 0;
    let commitCalls = 0;
    let mutateCalls = 0;
    const element = new BlockCtor();
    element.ownerDocument = doc;
    doc.body.appendChild(element);

    element.setPluginContext({
        config: { async get() { return {}; } },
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
        signal: new AbortController().signal,
        transport: {
            async listVaultFiles() {
                return [makeImageEntry("assets/arch.png", 4096)];
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    await flushMicrotasks();

    // Typing caption calls onDirtyChange (NOT onMutateBlock) and omits default align/width/backdrop.
    const inputs = element.querySelectorAll("input.text-input");
    const srcInput = inputs[0];
    const captionInput = inputs[2];
    captionInput.value = "Updated caption";
    captionInput.dispatchEvent({ type: "input" });
    assert.equal(dirtyCalls, 1);
    assert.equal(mutateCalls, 0, "inline edits must NOT call onMutateBlock");
    assert.equal(
        blockAst.children.some((f) => f.name === "align" || f.name === "width" || f.name === "backdrop"),
        false,
        "default align/width/backdrop fields must be omitted"
    );
    assert.equal(blockAst.children.find((f) => f.name === "x_ext").arguments[0].value, "keep-me");

    // Ctrl+Enter invokes onCommitInline.
    captionInput.dispatchEvent({ ctrlKey: true, key: "Enter", preventDefault() {}, type: "keydown" });
    assert.equal(commitCalls, 1);

    // NOM-LEX-001 forbidden control/BiDi scalar in src is rejected without mutating block AST.
    srcInput.value = "assets/bad\u202epath.png";
    srcInput.dispatchEvent({ type: "input" });
    assert.equal(
        blockAst.children.find((f) => f.name === "src").arguments[0].value,
        "assets/arch.png",
        "forbidden NOM-LEX-001 scalars in src must not mutate block AST"
    );
    assert.equal(element.querySelector(".image-block-error-inline").hidden, false);

    // Unsafe traversal path in src never loads into preview <img> and shows validation placeholder.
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

    // Pasting plain text + image into a text input lets native text paste win.
    let pastePrevented = false;
    captionInput.dispatchEvent({
        clipboardData: {
            getData: (type) => (type === "text/plain" ? "copied text" : ""),
            items: [{ getAsFile: () => ({ name: "x.png", type: "image/png" }), kind: "file", type: "image/png" }],
        },
        preventDefault() {
            pastePrevented = true;
        },
        type: "paste",
    });
    assert.equal(pastePrevented, false);

    element.disconnectedCallback();
    disposePluginRuntime();
});

test("app-images gallery Import button and image-block picker snapshot live FileList before value reset and survive background gallery refreshes", async () => {
    /**
     * Emulates real Chromium/WebKit `<input type="file">` where assigning `input.value = ""`
     * clears the owned `FileList` in place (`FileInputType::setValue("") -> m_fileList->clear()`).
     */
    const attachLiveFileList = (fileInput, selectedFiles) => {
        const backing = [...selectedFiles];
        const liveFileList = {
            get length() {
                return backing.length;
            },
            item(index) {
                return backing[index] ?? null;
            },
            [Symbol.iterator]() {
                return backing[Symbol.iterator]();
            },
        };
        const syncSlots = () => {
            for (let index = 0; index < selectedFiles.length; index += 1) {
                if (index < backing.length) {
                    liveFileList[index] = backing[index];
                } else {
                    delete liveFileList[index];
                }
            }
        };
        syncSlots();
        let currentValue = selectedFiles.length > 0 ? `C:\\fakepath\\${selectedFiles[0].name}` : "";
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            get: () => liveFileList,
        });
        Object.defineProperty(fileInput, "value", {
            configurable: true,
            get: () => currentValue,
            set: (nextValue) => {
                currentValue = String(nextValue ?? "");
                if (currentValue === "") {
                    backing.length = 0;
                    syncSlots();
                }
            },
        });
        return liveFileList;
    };

    const harness = createFakeImagesShellHarness([makeImageEntry("assets/existing.png", 1024, 1000)]);
    const handle = await activateAppImages(harness.context);

    try {
        const windowContainer = harness.doc.createElement("div");
        const winShell = harness.createWindowShell();
        const unmountWindow = harness.getRegisteredWindowType().mount({
            container: windowContainer,
            launchParams: null,
            restoredState: null,
            windowId: "win-import-1",
            windowShell: winShell.api,
        });
        await flushMicrotasks();

        const importButton = windowContainer.querySelector('[data-action="import-images"]');
        const fileInput = windowContainer.querySelector('input[type="file"]');
        assert.ok(importButton, "gallery must render Import button");
        assert.ok(fileInput, "gallery must render hidden file input");

        let fileInputClicks = 0;
        fileInput.addEventListener("click", () => {
            fileInputClicks += 1;
        });
        importButton.click();
        assert.equal(fileInputClicks, 1, "Import button must trigger file input click");

        const pickedLiveList = attachLiveFileList(fileInput, [
            {
                arrayBuffer: async () => PNG_HEADER_BYTES.buffer,
                name: "picked-shot.png",
                size: PNG_HEADER_BYTES.length,
                type: "image/png",
            },
            {
                arrayBuffer: async () => PNG_HEADER_BYTES.buffer,
                name: "diagram.webp",
                size: PNG_HEADER_BYTES.length,
                type: "image/webp",
            },
        ]);
        fileInput.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        assert.equal(
            pickedLiveList.length,
            0,
            "file input reset must clear the live FileList after snapshotting so re-selecting works"
        );
        assert.equal(fileInput.value, "", "file input value must reset after change");
        assert.ok(
            harness.vaultFiles.some((entry) => entry.relativePath === "assets/images/picked-shot.png"),
            "gallery Import must import first selected image from a live FileList"
        );
        assert.ok(
            harness.vaultFiles.some((entry) => entry.relativePath === "assets/images/diagram.webp"),
            "gallery Import must import all selected images from a live FileList"
        );
        assert.ok(
            harness.notifications.some(
                (entry) => entry.tone === "success" && entry.message.includes("Imported 2 images")
            ),
            "gallery Import must notify success after importing selected images"
        );

        // Background vault refresh while file dialog is open must preserve the mounted file input node.
        const inputBeforeRefresh = windowContainer.querySelector('input[type="file"]');
        harness.emitShellEvent("core:file:changed", {
            event: { relativePath: "assets/existing.png", type: "vault_file_changed" },
            seq: 10,
            vaultEpoch: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(
            windowContainer.querySelector('input[type="file"]'),
            inputBeforeRefresh,
            "gallery re-renders must preserve the same mounted file input element"
        );

        // Re-selecting the same filename imports with a collision-free suffix.
        attachLiveFileList(inputBeforeRefresh, [
            {
                arrayBuffer: async () => PNG_HEADER_BYTES.buffer,
                name: "picked-shot.png",
                size: PNG_HEADER_BYTES.length,
                type: "image/png",
            },
        ]);
        inputBeforeRefresh.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            harness.vaultFiles.some((entry) => entry.relativePath === "assets/images/picked-shot-2.png"),
            "re-importing the same filename must create a unique suffixed image"
        );

        // Verify <stratomicon-image-block> Import image picker also handles live FileList cleanly.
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
            children: [{ arguments: [{ kind: "quoted", value: "" }], kind: "field", name: "src" }],
            directive: "image",
            id: "img003",
        };
        const createdBlockImages = [];
        const blockElement = new BlockCtor();
        blockElement.ownerDocument = doc;
        doc.body.appendChild(blockElement);
        blockElement.setPluginContext({
            config: { async get() { return {}; } },
            log: { debug() {}, error() {}, info() {}, warn() {} },
            nom: {
                block: blockAst,
                globalObject: mockGlobal,
                isEditing: true,
                onInputBlock() {},
                onRegisterCardChrome() {},
                readOnly: false,
                theme: "dark",
            },
            pluginId: "app-images",
            signal: new AbortController().signal,
            transport: {
                async createBinaryVaultFile(relativePath, bytesBase64) {
                    createdBlockImages.push({ bytesBase64, relativePath });
                    return makeImageEntry(relativePath, PNG_HEADER_BYTES.length);
                },
                async listVaultFiles() {
                    return [];
                },
                resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
            },
        });
        await flushMicrotasks();

        const blockFileInput = blockElement.querySelector('input[type="file"]');
        assert.ok(blockFileInput, "image block editor must render file input");
        const blockLiveList = attachLiveFileList(blockFileInput, [
            {
                arrayBuffer: async () => PNG_HEADER_BYTES.buffer,
                name: "block-pick.png",
                size: PNG_HEADER_BYTES.length,
                type: "image/png",
            },
        ]);
        blockFileInput.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        assert.equal(blockLiveList.length, 0);
        assert.equal(createdBlockImages.length, 1);
        assert.equal(createdBlockImages[0].relativePath, "assets/images/block-pick.png");
        assert.equal(
            blockAst.children.find((field) => field.name === "src").arguments[0].value,
            "assets/images/block-pick.png"
        );

        blockElement.disconnectedCallback();
        unmountWindow();
    } finally {
        handle.dispose();
        disposePluginRuntime();
    }
});

test("handleExternalOsDrop strips Windows verbatim prefixes and matches vault images ASCII case-insensitively without duplicate imports", async () => {
    const createDropDeps = (vaultPath, vaultPaths) => {
        const importedCalls = [];
        const notifications = [];
        let syncCount = 0;
        let stateChangedCount = 0;
        const pane = {
            activeFolder: null,
            mode: "gallery",
            selectedPath: null,
            windowId: "win-img-drop",
        };
        const deps = {
            dimensionsByPath: new Map(),
            filesApi: {
                async importVaultFile(sourcePath, targetRelativePath) {
                    importedCalls.push({ sourcePath, targetRelativePath });
                    return { relativePath: targetRelativePath };
                },
            },
            getAllVaultPaths: () => new Set(vaultPaths),
            getPreferences: () => ({
                defaultBackdrop: "theme",
                defaultFitMode: "fit",
                galleryDensity: "medium",
                importFolder: "assets/images",
                pixelatedRendering: false,
            }),
            isDisposed: () => false,
            isPaneOpen: () => true,
            onStateChanged() {
                stateChangedCount += 1;
            },
            async refreshVaultImages() {},
            shell: {
                getVaultEpoch: () => 1,
                getVaultSnapshot: () => ({ vaultPath }),
                notify(message, tone) {
                    notifications.push({ message, tone });
                },
            },
            syncWindowView() {
                syncCount += 1;
            },
        };
        return {
            deps,
            getCounts: () => ({ stateChangedCount, syncCount }),
            importedCalls,
            notifications,
            pane,
        };
    };

    // 1. Windows verbatim prefix \\?\C:\... matches existing vault image without duplicate import.
    {
        const context = createDropDeps("C:\\Users\\Alice\\Vault", ["assets/Hero.png", "assets/Flow.webp"]);
        await handleExternalOsDrop(context.deps, context.pane, {
            paths: ["\\\\?\\C:\\Users\\Alice\\Vault\\assets\\Hero.png"],
        });
        assert.equal(context.importedCalls.length, 0, "verbatim in-vault drop must not re-import");
        assert.equal(context.pane.mode, "lightbox");
        assert.equal(context.pane.selectedPath, "assets/Hero.png");
    }

    // 2. Case-differing Windows drop under verbatim vaultPath resolves canonical vault casing.
    {
        const context = createDropDeps("\\\\?\\C:\\Users\\Alice\\Vault\\", ["assets/Hero.png"]);
        await handleExternalOsDrop(context.deps, context.pane, {
            paths: ["c:\\users\\alice\\vault\\ASSETS\\hero.PNG"],
        });
        assert.equal(context.importedCalls.length, 0, "case-differing Windows in-vault drop must not re-import");
        assert.equal(context.pane.mode, "lightbox");
        assert.equal(context.pane.selectedPath, "assets/Hero.png");
    }

    // 3. Forward-slash verbatim prefix //?/C:/... with case differences also resolves canonical path.
    {
        const context = createDropDeps("C:/Users/Alice/Vault", ["assets/Flow.webp"]);
        await handleExternalOsDrop(context.deps, context.pane, {
            paths: ["//?/C:/Users/Alice/Vault/ASSETS/FLOW.WEBP"],
        });
        assert.equal(context.importedCalls.length, 0);
        assert.equal(context.pane.mode, "lightbox");
        assert.equal(context.pane.selectedPath, "assets/Flow.webp");
    }

    // 4. Windows verbatim UNC prefix \\?\UNC\... and //?/UNC/... match \\server\share\Vault.
    {
        const context = createDropDeps("\\\\?\\UNC\\fileserver\\share\\Vault\\", ["assets/Hero.png"]);
        await handleExternalOsDrop(context.deps, context.pane, {
            paths: ["\\\\fileserver\\SHARE\\vault\\ASSETS\\hero.png"],
        });
        assert.equal(context.importedCalls.length, 0, "UNC in-vault drop must not re-import");
        assert.equal(context.pane.mode, "lightbox");
        assert.equal(context.pane.selectedPath, "assets/Hero.png");
    }
    {
        const context = createDropDeps("\\\\fileserver\\share\\Vault", ["assets/Hero.png"]);
        await handleExternalOsDrop(context.deps, context.pane, {
            paths: ["//?/UNC/fileserver/share/Vault/assets/Hero.png"],
        });
        assert.equal(context.importedCalls.length, 0);
        assert.equal(context.pane.mode, "lightbox");
        assert.equal(context.pane.selectedPath, "assets/Hero.png");
    }

    // 5. External Windows verbatim image outside vault still imports cleanly.
    {
        const context = createDropDeps("C:\\Users\\Alice\\Vault", ["assets/Hero.png"]);
        await handleExternalOsDrop(context.deps, context.pane, {
            paths: ["\\\\?\\C:\\Users\\Alice\\Pictures\\sunset.webp"],
        });
        assert.equal(context.importedCalls.length, 1);
        assert.equal(
            context.importedCalls[0].sourcePath,
            "\\\\?\\C:\\Users\\Alice\\Pictures\\sunset.webp"
        );
        assert.equal(context.importedCalls[0].targetRelativePath, "assets/images/sunset.webp");
    }

    // 6. POSIX vault root stays case-sensitive and does not falsely fold different casing.
    {
        const context = createDropDeps("/home/alice/Vault", ["assets/Hero.png"]);
        await handleExternalOsDrop(context.deps, context.pane, {
            paths: ["/home/alice/Vault/ASSETS/hero.png"],
        });
        assert.equal(context.importedCalls.length, 1, "POSIX paths must remain case-sensitive");
        assert.equal(context.importedCalls[0].targetRelativePath, "assets/images/hero.png");
    }
});
