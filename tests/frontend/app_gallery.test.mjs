// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Comprehensive unit and integration tests for Stratomicon's optional Core `app-gallery` (`0.1.0`):
 * - Pure model helpers (filtering, sorting, unique import paths, base64 codecs, `app-images::image`
 *   `.nom` snippet builder, filename sanitization, and gallery preference normalization)
 * - Single-window `app-gallery:gallery` registration (`windowMode: "single"`, Ribbon `placement: "top"`,
 *   `icon: "gallery"`) with zero internal lightbox
 * - Authoritative image opening via `shell.openVaultFile(path, { newWindow, siblings })`
 * - Left `Folders & filters` and Right `Details` drawers, IME-preserving debounced search, CRUD
 * - Browser picker (live `FileList`), HTML5 drop, clipboard paste, and Tauri OS external drop
 *   (Windows verbatim/UNC case-insensitive matching)
 * - Lazy `IntersectionObserver` thumbnails, `CoreEventEnvelope` filtering, `Settings -> Gallery`,
 *   `context.state`, `trimPluginMemory`, and `disposePluginRuntime`
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    APP_GALLERY_SETTINGS_SECTION_ID,
    APP_GALLERY_WINDOW_TYPE_ID,
    APP_IMAGES_BLOCK_DIRECTIVE,
    activate as activateAppGallery,
    disposePluginRuntime,
    trimPluginMemory,
} from "../../plugins/core/app-gallery/ui/app-gallery.js";
import { createManagedGalleryLoader } from "../../plugins/core/app-gallery/ui/gallery_source_loader.js";
import { createGalleryWorkspaceController } from "../../plugins/core/app-gallery/ui/gallery_view.js";
import { handleExternalOsDrop } from "../../plugins/core/app-gallery/ui/gallery_actions.js";
import {
    buildNomImageBlockSnippet,
    buildPastedImageFileName,
    buildUniqueImportTargetPath,
    decodeBase64ToBytes,
    encodeUint8ArrayToBase64,
    normalizeGalleryPreferences,
    normalizeImportFolder,
} from "../../plugins/core/app-gallery/ui/gallery_model.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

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

function createFakeGalleryShellHarness(initialFiles) {
    const doc = createMockDocument();
    const globalObject = {
        Blob,
        URL,
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        document: doc,
    };

    const vaultFiles = [...initialFiles];
    const configStore = {
        gallery_density: "medium",
        import_folder: "assets/images",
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

    let clipboardPayload = null;
    const shell = {
        clipboard: {
            consumeCut(expectedId) {
                if (
                    clipboardPayload &&
                    clipboardPayload.effect === "cut" &&
                    (!expectedId || clipboardPayload.id === expectedId)
                ) {
                    clipboardPayload = null;
                    return true;
                }
                return false;
            },
            getInfo() {
                if (!clipboardPayload) {
                    return { hasContent: false, types: [] };
                }
                return {
                    effect: clipboardPayload.effect,
                    hasContent: true,
                    id: clipboardPayload.id,
                    types: clipboardPayload.types,
                };
            },
            async read() {
                return clipboardPayload;
            },
            async write(spec) {
                clipboardPayload = {
                    dataByType: spec.dataByType ?? {},
                    effect: spec.effect ?? "copy",
                    id: "clip-test-1",
                    types: spec.types ?? [],
                };
                return this.getInfo();
            },
        },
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
        pluginId: "app-gallery",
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

test("gallery_model hardens filename sanitization, strict Base64, chunked encoding, and app-images::image .nom snippets", () => {
    for (let i = 0; i < 4; i += 1) {
        assert.equal(normalizeImportFolder("bad:folder"), "assets/images");
        assert.equal(normalizeImportFolder("media/screenshots"), "media/screenshots");
    }

    assert.equal(
        buildUniqueImportTargetPath(
            ["assets/images/photo.png", "assets/images/photo-2.png"],
            "assets/images",
            "../.hidden:photo.png"
        ),
        "assets/images/hidden-photo.png"
    );
    assert.equal(
        buildUniqueImportTargetPath(
            ["assets/images/photo.png", "assets/images/photo-2.png"],
            "assets/images",
            "photo.png"
        ),
        "assets/images/photo-3.png"
    );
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

    assert.equal(decodeBase64ToBytes("AAAA=AAA", {}), null);
    assert.equal(decodeBase64ToBytes("AA=A", {}), null);
    assert.equal(decodeBase64ToBytes("A", {}), null);

    const largeBytes = new Uint8Array(40_961);
    for (let i = 0; i < largeBytes.length; i += 1) {
        largeBytes[i] = (i * 31) & 0xff;
    }
    const largeEncoded = encodeUint8ArrayToBase64(largeBytes);
    assert.deepEqual(decodeBase64ToBytes(largeEncoded, {}), largeBytes);

    const pasted = buildPastedImageFileName("image/webp", new Date(Date.UTC(2026, 11, 25, 9, 5, 3)));
    assert.equal(pasted, "pasted-20261225-090503.webp");

    const snippet = buildNomImageBlockSnippet("assets/hero.png", "Hero");
    const secondSnippet = buildNomImageBlockSnippet("assets/hero.png", "Hero");
    assert.match(
        snippet,
        new RegExp(`^${APP_IMAGES_BLOCK_DIRECTIVE} [0-9A-Za-z]{10} \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z \\{`)
    );
    assert.notEqual(
        snippet.split(" ")[1],
        secondSnippet.split(" ")[1],
        "consecutive snippets must generate distinct Base62 block IDs"
    );
    assert.ok(snippet.includes('src "assets/hero.png"'));
    assert.ok(snippet.includes('alt "Hero"'));
    assert.equal(snippet.includes("align center"), false);
    assert.equal(snippet.includes("width auto"), false);

    assert.equal(
        normalizeGalleryPreferences({ import_folder: "../escape" }).importFolder,
        "assets/images"
    );
});

test("app-gallery registers single-window workspace, routes opens via shell.openVaultFile, and supports drawers, CRUD, paste/OS import, and Settings", async () => {
    const harness = createFakeGalleryShellHarness([
        makeImageEntry("assets/hero.png", 8192, 2000),
        makeImageEntry("diagrams/flow.svg", 1024, 3000),
    ]);
    const handle = await activateAppGallery(harness.context);

    try {
        const windowSpec = harness.getRegisteredWindowType();
        assert.equal(windowSpec.id, APP_GALLERY_WINDOW_TYPE_ID);
        assert.equal(windowSpec.windowMode, "single");
        assert.equal(windowSpec.placement, "top");
        assert.equal(windowSpec.icon, "gallery");

        const settingsSpec = harness.getRegisteredSettings();
        assert.equal(settingsSpec.id, APP_GALLERY_SETTINGS_SECTION_ID);

        const settingsContainer = harness.doc.createElement("div");
        const unmountSettings = settingsSpec.mount(settingsContainer);
        const densitySelect = settingsContainer.querySelector("#settings-gallery-density");
        densitySelect.value = "large";
        densitySelect.dispatchEvent({ type: "change" });
        const folderInput = settingsContainer.querySelector("#settings-gallery-import-folder");
        folderInput.value = "media/inbox";
        folderInput.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(harness.configStore.gallery_density, "large");
        assert.equal(harness.configStore.import_folder, "media/inbox");
        unmountSettings();

        const windowContainer = harness.doc.createElement("div");
        const winShell = harness.createWindowShell();
        const unmountWindow = windowSpec.mount({
            container: windowContainer,
            launchParams: null,
            restoredState: null,
            windowId: "win-gallery-1",
            windowShell: winShell.api,
        });
        await flushMicrotasks();

        assert.equal(windowContainer.querySelectorAll(".app-gallery-card").length, 2);
        assert.equal(winShell.drawers.get("folders").side, "left");
        assert.equal(winShell.drawers.get("details").side, "right");

        // Debounced search keeps the mounted search input intact.
        const foldersDrawer = winShell.drawers.get("folders").container;
        const searchInput = foldersDrawer.querySelector(".app-gallery-drawer-search");
        searchInput.value = "flow";
        searchInput.dispatchEvent({ type: "input" });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(windowContainer.querySelectorAll(".app-gallery-card").length, 1);
        assert.equal(foldersDrawer.querySelector(".app-gallery-drawer-search"), searchInput);
        searchInput.value = "";
        searchInput.dispatchEvent({ type: "input" });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(windowContainer.querySelectorAll(".app-gallery-card").length, 2);

        // Select first image and verify Details drawer actions (Open, Open in new window, Copy path, Copy .nom block, Cut/Copy/Paste; no Duplicate).
        windowContainer.querySelector('[data-relative-path="assets/hero.png"]').click();
        const detailsDrawer = winShell.drawers.get("details").container;
        assert.equal(detailsDrawer.querySelector('[data-action="duplicate-image"]'), null);
        detailsDrawer.querySelector('[data-action="open-image"]').click();
        detailsDrawer.querySelector('[data-action="open-image-new-window"]').click();
        assert.deepEqual(harness.openedVaultFiles[0], {
            options: { newWindow: false, siblings: ["diagrams/flow.svg", "assets/hero.png"] },
            relativePath: "assets/hero.png",
        });
        assert.deepEqual(harness.openedVaultFiles[1], {
            options: { newWindow: true, siblings: ["diagrams/flow.svg", "assets/hero.png"] },
            relativePath: "assets/hero.png",
        });

        detailsDrawer.querySelector('[data-action="copy-path"]').click();
        detailsDrawer.querySelector('[data-action="copy-nom-block"]').click();
        await flushMicrotasks();
        assert.equal(harness.copiedTexts[0], "assets/hero.png");
        assert.ok(harness.copiedTexts[1].startsWith("app-images::image "));
        assert.ok(harness.copiedTexts[1].includes('src "assets/hero.png"'));

        detailsDrawer.querySelector('[data-action="copy-image"]').click();
        await flushMicrotasks();
        detailsDrawer.querySelector('[data-action="paste-image"]').click();
        await flushMicrotasks();
        assert.ok(harness.vaultFiles.some((entry) => entry.relativePath === "assets/hero-2.png"));

        // Double-click opens via authoritative shell.openVaultFile with zero internal lightbox.
        windowContainer.querySelector('[data-relative-path="assets/hero.png"]').dispatchEvent({
            ctrlKey: false,
            metaKey: false,
            type: "dblclick",
        });
        assert.equal(windowContainer.querySelector(".image-viewer-shell"), null);
        assert.equal(harness.openedVaultFiles.at(-1).relativePath, "assets/hero.png");
        assert.equal(harness.openedVaultFiles.at(-1).options.newWindow, false);

        // Clipboard paste imports into configured media/inbox folder.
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
            harness.vaultFiles.some((entry) => entry.relativePath.startsWith("media/inbox/pasted-"))
        );

        // External Tauri OS drop imports via files.importVaultFile.
        winShell.deliverExternalDrop({ paths: ["/home/user/Pictures/sunset.webp"] });
        await flushMicrotasks();
        assert.equal(harness.importedExternalFiles.length, 1);
        assert.equal(
            harness.importedExternalFiles[0].targetRelativePath,
            "media/inbox/sunset.webp"
        );

        // Delete removes selected image after confirmation.
        windowContainer.querySelector('[data-relative-path="assets/hero.png"]').click();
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

test("app-gallery handles IntersectionObserver lazy thumbnails, CoreEventEnvelope filtering, invalid Settings revert, live FileList import, and trimPluginMemory", async () => {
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
        let currentValue = selectedFiles.length > 0 ? `C:\\fakepath\\${selectedFiles[0].name}` : "";
        Object.defineProperty(fileInput, "files", { configurable: true, get: () => liveFileList });
        Object.defineProperty(fileInput, "value", {
            configurable: true,
            get: () => currentValue,
            set: (nextValue) => {
                currentValue = String(nextValue ?? "");
                if (currentValue === "") {
                    backing.length = 0;
                }
            },
        });
        return liveFileList;
    };

    const harness = createFakeGalleryShellHarness([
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

    const handle = await activateAppGallery(harness.context);
    try {
        // Invalid import_folder in Settings -> Gallery reverts cleanly.
        const settingsContainer = harness.doc.createElement("div");
        const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
        const folderInput = settingsContainer.querySelector("#settings-gallery-import-folder");
        folderInput.value = "../escape";
        folderInput.dispatchEvent({ type: "change" });
        assert.equal(folderInput.value, "assets/images");
        assert.equal(harness.configStore.import_folder, "assets/images");
        assert.ok(harness.notifications.some((entry) => entry.tone === "warn"));
        unmountSettings();

        const windowContainer = harness.doc.createElement("div");
        const winShell = harness.createWindowShell();
        const unmountWindow = harness.getRegisteredWindowType().mount({
            container: windowContainer,
            launchParams: null,
            restoredState: null,
            windowId: "win-gallery-obs",
            windowShell: winShell.api,
        });
        await flushMicrotasks();

        assert.equal(observedTargets.length, 2);
        const firstImg = observedTargets[0].querySelector("img");
        assert.equal(firstImg.getAttribute("src"), null);
        observerCallback([{ isIntersecting: true, target: observedTargets[0] }]);
        assert.equal(firstImg.src, "stratomicon-plugin://localhost/vault/assets/one.png");

        // trimPluginMemory detaches active thumbnail src.
        trimPluginMemory();
        assert.equal(firstImg.getAttribute("src"), null);

        observerCallback([{ isIntersecting: false, target: observedTargets[0] }]);
        assert.equal(firstImg.getAttribute("src"), null);

        // Live FileList snapshot on Import button succeeds and preserves mounted file input.
        const fileInput = windowContainer.querySelector('input[type="file"]');
        const liveList = attachLiveFileList(fileInput, [
            {
                arrayBuffer: async () => PNG_HEADER_BYTES.buffer,
                name: "picked.png",
                size: PNG_HEADER_BYTES.length,
                type: "image/png",
            },
        ]);
        fileInput.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(liveList.length, 0);
        assert.ok(harness.vaultFiles.some((entry) => entry.relativePath === "assets/images/picked.png"));

        // CoreEventEnvelope with unrelated .nom file must NOT refresh vault images.
        const listCallsBefore = listCalls;
        harness.emitShellEvent("core:file:changed", {
            event: { relativePath: "notes/readme.nom", type: "vault_file_changed" },
            seq: 1,
            vaultEpoch: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(listCalls, listCallsBefore);

        harness.emitShellEvent("core:file:changed", {
            event: { relativePath: "assets/one.png", type: "vault_file_changed" },
            seq: 2,
            vaultEpoch: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(listCalls, listCallsBefore + 1);

        unmountWindow();
    } finally {
        handle.dispose();
        disposePluginRuntime();
    }
});

test("handleExternalOsDrop strips Windows verbatim/UNC prefixes and routes in-vault matches via onOpenVaultImage without duplicate imports", async () => {
    const createDropDeps = (vaultPath, vaultPaths) => {
        const importedCalls = [];
        const openedImages = [];
        const notifications = [];
        const pane = {
            activeFolder: null,
            selectedPath: null,
            windowId: "win-gallery-drop",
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
                galleryDensity: "medium",
                importFolder: "assets/images",
            }),
            isDisposed: () => false,
            isPaneOpen: () => true,
            onOpenVaultImage(_pane, relativePath, newWindow) {
                openedImages.push({ newWindow, relativePath });
            },
            onStateChanged() {},
            async refreshVaultImages() {},
            shell: {
                getVaultEpoch: () => 1,
                getVaultSnapshot: () => ({ vaultPath }),
                notify(message, tone) {
                    notifications.push({ message, tone });
                },
            },
            syncWindowView() {},
        };
        return { deps, importedCalls, notifications, openedImages, pane };
    };

    {
        const ctx = createDropDeps("C:\\Users\\Alice\\Vault", ["assets/Hero.png"]);
        await handleExternalOsDrop(ctx.deps, ctx.pane, {
            paths: ["\\\\?\\C:\\Users\\Alice\\Vault\\assets\\Hero.png"],
        });
        assert.equal(ctx.importedCalls.length, 0);
        assert.deepEqual(ctx.openedImages, [{ newWindow: false, relativePath: "assets/Hero.png" }]);
    }

    {
        const ctx = createDropDeps("\\\\?\\UNC\\fileserver\\share\\Vault\\", ["assets/Hero.png"]);
        await handleExternalOsDrop(ctx.deps, ctx.pane, {
            paths: ["\\\\fileserver\\SHARE\\vault\\ASSETS\\hero.png"],
        });
        assert.equal(ctx.importedCalls.length, 0);
        assert.deepEqual(ctx.openedImages, [{ newWindow: false, relativePath: "assets/Hero.png" }]);
    }

    {
        const ctx = createDropDeps("C:\\Users\\Alice\\Vault", ["assets/Hero.png"]);
        await handleExternalOsDrop(ctx.deps, ctx.pane, {
            paths: ["\\\\?\\C:\\Users\\Alice\\Pictures\\sunset.webp"],
        });
        assert.equal(ctx.importedCalls.length, 1);
        assert.equal(ctx.importedCalls[0].targetRelativePath, "assets/images/sunset.webp");
    }
});

test("gallery_source_loader downscales large raster thumbnails via offscreen canvas, caches/revokes Blob URLs, skips SVG/GIF, and falls back on canvas errors", async (t) => {
    const doc = createMockDocument();
    const createdImages = [];
    const drawCalls = [];
    let canvasCreateCount = 0;
    let throwOnDraw = false;
    let blobSeq = 0;
    const revokedUrls = [];

    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const element = origCreateElement(tagName);
        if (String(tagName).toLowerCase() === "img") {
            createdImages.push(element);
        } else if (String(tagName).toLowerCase() === "canvas") {
            canvasCreateCount += 1;
            element.width = 0;
            element.height = 0;
            element.getContext = () => ({
                drawImage(source, dx, dy, dw, dh) {
                    if (throwOnDraw) {
                        throw new Error("SecurityError: tainted canvas");
                    }
                    drawCalls.push({ dh, dw, dx, dy, src: source.src });
                },
            });
            element.toBlob = (callback, mimeType) => {
                callback(new Blob([new Uint8Array([1, 2, 3])], { type: mimeType }));
            };
        }
        return element;
    };

    const globalObject = {
        Blob,
        URL: {
            createObjectURL() {
                blobSeq += 1;
                return `blob:gallery-thumb-${blobSeq}`;
            },
            revokeObjectURL(url) {
                revokedUrls.push(url);
            },
        },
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

    // 1. Oversized 2736x3648 JPEG downscales to 384x512 Blob URL while reporting original dimensions.
    const targetImg = doc.createElement("img");
    let reportedMetrics = null;
    const loader = createManagedGalleryLoader({
        globalObject,
        imageElement: targetImg,
        onLoaded: (metrics) => {
            reportedMetrics = metrics;
        },
        transport,
    });
    loader.load("photos/camera.jpg");
    const probeImg = createdImages.at(-1);
    assert.notEqual(probeImg, targetImg, "raster load must probe offscreen before assigning src");
    assert.equal(probeImg.crossOrigin, "anonymous");
    probeImg.naturalWidth = 2736;
    probeImg.naturalHeight = 3648;
    probeImg.dispatchEvent({ type: "load" });

    assert.equal(drawCalls.length, 1);
    assert.equal(drawCalls[0].dw, 384);
    assert.equal(drawCalls[0].dh, 512);
    assert.equal(probeImg.getAttribute("src"), null, "full-res probe image must be cleared immediately");
    assert.equal(targetImg.src, "blob:gallery-thumb-1");

    // Display image load reports original unscaled dimensions.
    targetImg.naturalWidth = 384;
    targetImg.naturalHeight = 512;
    targetImg.dispatchEvent({ type: "load" });
    assert.deepEqual(reportedMetrics, { naturalHeight: 3648, naturalWidth: 2736 });

    // 2. Second loader for the same URL hits LRU cache without re-running canvas drawImage.
    const secondImg = doc.createElement("img");
    let secondMetrics = null;
    const secondLoader = createManagedGalleryLoader({
        globalObject,
        imageElement: secondImg,
        onLoaded: (metrics) => {
            secondMetrics = metrics;
        },
        transport,
    });
    secondLoader.load("photos/camera.jpg");
    assert.equal(drawCalls.length, 1, "cache hit must avoid re-encoding thumbnail");
    assert.equal(secondImg.src, "blob:gallery-thumb-1");
    secondImg.dispatchEvent({ type: "load" });
    assert.deepEqual(secondMetrics, { naturalHeight: 3648, naturalWidth: 2736 });

    // 3. SVG and GIF bypass canvas downscaling completely.
    const svgImg = doc.createElement("img");
    const svgLoader = createManagedGalleryLoader({ globalObject, imageElement: svgImg, transport });
    svgLoader.load("icons/logo.svg");
    assert.equal(svgImg.src, "stratomicon-plugin://localhost/vault/icons/logo.svg");

    const gifImg = doc.createElement("img");
    const gifLoader = createManagedGalleryLoader({ globalObject, imageElement: gifImg, transport });
    gifLoader.load("anim/loop.gif");
    assert.equal(gifImg.src, "stratomicon-plugin://localhost/vault/anim/loop.gif");

    // 4. Canvas SecurityError falls back cleanly to direct URL.
    throwOnDraw = true;
    const fallbackImg = doc.createElement("img");
    const fallbackLoader = createManagedGalleryLoader({
        globalObject,
        imageElement: fallbackImg,
        transport,
    });
    fallbackLoader.load("photos/tainted.png");
    const taintedProbe = createdImages.at(-1);
    taintedProbe.naturalWidth = 2000;
    taintedProbe.naturalHeight = 1000;
    taintedProbe.dispatchEvent({ type: "load" });
    assert.equal(fallbackImg.src, "stratomicon-plugin://localhost/vault/photos/tainted.png");
    throwOnDraw = false;

    // 5. Concurrent uncached loads reuse a single Blob URL and memoized canvas capability probes.
    const concurrentImgA = doc.createElement("img");
    const concurrentImgB = doc.createElement("img");
    const concurrentLoaderA = createManagedGalleryLoader({
        globalObject,
        imageElement: concurrentImgA,
        transport,
    });
    const concurrentLoaderB = createManagedGalleryLoader({
        globalObject,
        imageElement: concurrentImgB,
        transport,
    });
    const canvasCountBeforeConcurrent = canvasCreateCount;
    concurrentLoaderA.load("photos/concurrent.jpg");
    const probeA = createdImages.at(-1);
    concurrentLoaderB.load("photos/concurrent.jpg");
    const probeB = createdImages.at(-1);
    assert.equal(
        canvasCreateCount,
        canvasCountBeforeConcurrent,
        "cached canvas feature detection must not allocate probe canvases per image"
    );
    probeA.naturalWidth = 2000;
    probeA.naturalHeight = 1000;
    probeB.naturalWidth = 2000;
    probeB.naturalHeight = 1000;
    probeA.dispatchEvent({ type: "load" });
    probeB.dispatchEvent({ type: "load" });
    assert.equal(
        concurrentImgB.src,
        concurrentImgA.src,
        "concurrent completion for the same URL must reuse the first cached Blob URL"
    );

    // 6. trimPluginMemory releases references and revokes cached Blob URLs.
    trimPluginMemory();
    assert.deepEqual(revokedUrls, ["blob:gallery-thumb-1", "blob:gallery-thumb-2"]);
    assert.equal(targetImg.getAttribute("src"), null);
    assert.equal(secondImg.getAttribute("src"), null);

    loader.dispose();
    secondLoader.dispose();
    svgLoader.dispose();
    gifLoader.dispose();
    fallbackLoader.dispose();
    concurrentLoaderA.dispose();
    concurrentLoaderB.dispose();
});

test("gallery_view trims hidden workspace tiles after grace delay and restores thumbnails when visible again", async (t) => {
    const harness = createFakeGalleryShellHarness([makeImageEntry("assets/one.png", 1024, 1000)]);
    const controller = createGalleryWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({ galleryDensity: "medium", importFolder: "assets/images" }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => {
        controller.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmount = controller.mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-hide",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    const thumbImg = container.querySelector("img.app-gallery-card-img");
    assert.ok(thumbImg);
    assert.equal(thumbImg.src, "stratomicon-plugin://localhost/vault/assets/one.png");

    container.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
        thumbImg.getAttribute("src"),
        null,
        "hidden gallery tile must trim decoded thumbnail src after grace delay"
    );

    container.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    assert.equal(
        thumbImg.src,
        "stratomicon-plugin://localhost/vault/assets/one.png",
        "returning to gallery tile must restore thumbnail src immediately"
    );
});
