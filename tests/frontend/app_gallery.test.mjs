// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Comprehensive unit and integration tests for Stratomicon's optional Core `app-gallery` (`0.1.0`):
 * - Pure model helpers (filtering, sorting, unique import paths, base64 codecs, `app-media::image`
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

import { createPluginSettingsWatcher } from "../../frontend/shared/plugin_config_watch.js";
import { createPluginMediaUrlPool } from "../../frontend/shared/plugin_media_urls.js";
import { createManagedThumbnailPool } from "../../frontend/shared/plugin_thumbnail_pool.js";
import { createPluginVaultWatcher } from "../../frontend/shared/plugin_vault_watch.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    APP_GALLERY_SETTINGS_SECTION_ID,
    APP_GALLERY_WINDOW_TYPE_ID,
    APP_MEDIA_IMAGE_BLOCK_DIRECTIVE,
    activate as activateAppGallery,
    disposePluginRuntime,
    trimPluginMemory,
} from "../../plugins/core/app-gallery/ui/app-gallery.js";
import {
    createManagedGalleryLoader,
    getActiveGalleryLoaderCount,
} from "../../plugins/core/app-gallery/ui/gallery_source_loader.js";
import { createGalleryWorkspaceController } from "../../plugins/core/app-gallery/ui/gallery_view.js";
import {
    handleExternalOsDrop,
    importViaNativePickerIfAvailable,
    pasteIntoGallery,
    runBatchMediaMutationAction,
} from "../../plugins/core/app-gallery/ui/gallery_actions.js";
import {
    EXTENSION_BY_VIDEO_MIME,
    VIDEO_EXTENSIONS,
    VIDEO_MIME_BY_EXTENSION,
    buildNomImageBlockSnippet,
    buildPastedImageFileName,
    buildUniqueImportTargetPath,
    decodeBase64ToBytes,
    encodeUint8ArrayToBase64,
    getMediaFormatBadge,
    getMediaKind,
    isVideoRelativePath,
    normalizeGalleryPreferences,
    normalizeImportFolder,
} from "../../plugins/core/app-gallery/ui/gallery_model.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

const PNG_HEADER_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HEADER_BASE64 = encodeUint8ArrayToBase64(PNG_HEADER_BYTES);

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
    const deviceConfigStore = {
        gallery_grid_size: "medium",
        import_folder: "assets/images",
    };
    const vaultSharedConfigStore = {};
    const configStore = new Proxy(deviceConfigStore, {
        get(_target, prop) {
            if (Object.hasOwn(vaultSharedConfigStore, prop)) {
                return vaultSharedConfigStore[prop];
            }
            return deviceConfigStore[prop];
        },
        set(_target, prop, value) {
            deviceConfigStore[prop] = value;
            return true;
        },
    });
    const settingsSetCalls = [];
    const eventHandlers = new Map();
    const notifications = [];
    const copiedTexts = [];
    const openedContextMenus = [];
    const openedVaultFiles = [];
    const registeredActions = new Map();
    const spawnedWindows = [];
    const externalOpens = [];
    const revealedPaths = [];
    const importedExternalFiles = [];
    let modalOpen = false;
    let promptReply = null;
    let confirmReply = true;
    let registeredWindowType = null;
    let registeredSettingsSection = null;
    let registeredStateProvider = null;
    let stateDirtyCount = 0;
    let vaultEpoch = 1;
    let vaultOpen = true;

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
        getPlatformCapabilities() {
            return { revealInExplorerSupported: true };
        },
        getVaultEpoch() {
            return vaultEpoch;
        },
        getVaultSnapshot() {
            return vaultOpen
                ? { fileCount: vaultFiles.length, vaultName: "Demo", vaultPath: "/vault" }
                : null;
        },
        isModalOpen() {
            return modalOpen;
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
        openContextMenu(spec) {
            openedContextMenus.push(spec);
        },
        async openVaultFile(relativePath, options = {}) {
            openedVaultFiles.push({ options, relativePath });
            return true;
        },
        registerAction(spec) {
            registeredActions.set(spec.id, spec);
            return () => {
                if (registeredActions.get(spec.id) === spec) {
                    registeredActions.delete(spec.id);
                }
            };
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

    const getEffectiveSettingsEntries = () => ({
        ...deviceConfigStore,
        ...(vaultOpen ? vaultSharedConfigStore : {}),
    });

    const getBucketStore = (bucket) =>
        bucket === "vault_shared" ? vaultSharedConfigStore : deviceConfigStore;

    const settings = {
        async get(key = null, readOptions = null) {
            const view = readOptions?.view ?? readOptions?.bucket ?? "effective";
            const entries =
                view === "device"
                    ? { ...deviceConfigStore }
                    : view === "vault_shared"
                      ? { ...(vaultOpen ? vaultSharedConfigStore : {}) }
                      : getEffectiveSettingsEntries();
            if (typeof key === "string" && key.length > 0) {
                return entries[key] ?? null;
            }
            return entries;
        },
        async getAll(readOptions = null) {
            return this.get(null, readOptions);
        },
        async remove(key, options = {}) {
            const bucket = options?.bucket ?? "device";
            const targetStore = getBucketStore(bucket);
            delete targetStore[key];
            return {
                bucket,
                bucketEntries: { ...targetStore },
                effectiveEntries: getEffectiveSettingsEntries(),
                scope: { kind: "plugin", name: "app-gallery" },
            };
        },
        async set(key, value, options = {}) {
            const bucket = options?.bucket ?? "device";
            settingsSetCalls.push({ bucket, key, value });
            const targetStore = getBucketStore(bucket);
            targetStore[key] = value;
            return {
                bucket,
                bucketEntries: { ...targetStore },
                effectiveEntries: getEffectiveSettingsEntries(),
                scope: { kind: "plugin", name: "app-gallery" },
            };
        },
        async setBatch(entries, options = {}) {
            const bucket = options?.bucket ?? "device";
            const targetStore = getBucketStore(bucket);
            for (const entry of entries ?? []) {
                if (entry.remove === true || entry.value === undefined || entry.value === null) {
                    delete targetStore[entry.key];
                } else {
                    targetStore[entry.key] = entry.value;
                }
            }
            return {
                bucket,
                bucketEntries: { ...targetStore },
                effectiveEntries: getEffectiveSettingsEntries(),
                scope: { kind: "plugin", name: "app-gallery" },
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

    const thumbnails = {
        async request({ cacheBustToken, size = "md", target }) {
            const path = target?.relativePath ?? "";
            const base = `stratomicon-plugin://localhost/thumb/vault/${size}/${path}`;
            const url =
                cacheBustToken !== null && cacheBustToken !== undefined
                    ? `${base}?v=${encodeURIComponent(String(cacheBustToken))}`
                    : base;
            return {
                animated: path.toLowerCase().endsWith(".gif"),
                cacheHit: false,
                contentType: "image/png",
                etag: '"test-etag"',
                height: 256,
                providerId: "os:test:mock",
                release() {},
                sourceHeight: 480,
                sourceWidth: 640,
                status: "ready",
                url,
                width: 256,
            };
        },
    };

    const abortController = new AbortController();
    const context = {
        documentObject: doc,
        files,
        globalObject,
        log: { debug() {}, error() {}, info() {}, warn() {} },
        pluginId: "app-gallery",
        settings,
        shell,
        signal: abortController.signal,
        state,
        thumbnails,
        transport,
    };

    const emitShellEvent = (topic, payload) => {
        for (const handler of eventHandlers.get(topic) ?? []) {
            handler(payload);
        }
    };

    const createWindowShell = () => {
        const drawers = new Map();
        const drawerCalls = [];
        const externalDropHandlers = [];
        let captureClose = null;
        const meta = { badge: null, headerActions: [], subtitle: null, title: "" };
        return {
            api: {
                activateDrawerView(side, id) {
                    drawerCalls.push({ action: "activate", id, side });
                },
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
                setDrawerOpen(side, open) {
                    drawerCalls.push({ action: "open", open, side });
                },
                setHeaderActions(elements) {
                    meta.headerActions = Array.isArray(elements) ? [...elements] : [];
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
            drawerCalls,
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
        deviceConfigStore,
        doc,
        emitShellEvent,
        externalOpens,
        getRegisteredSettings: () => registeredSettingsSection,
        getRegisteredStateProvider: () => registeredStateProvider,
        getRegisteredWindowType: () => registeredWindowType,
        getStateDirtyCount: () => stateDirtyCount,
        importedExternalFiles,
        notifications,
        openedContextMenus,
        openedVaultFiles,
        registeredActions,
        revealedPaths,
        setConfirmReply(reply) {
            confirmReply = reply;
        },
        setModalOpen(open) {
            modalOpen = Boolean(open);
        },
        setPromptReply(reply) {
            promptReply = reply;
        },
        setVaultOpen(open) {
            vaultOpen = Boolean(open);
        },
        setVaultEpoch(epoch) {
            vaultEpoch = epoch;
        },
        settingsSetCalls,
        spawnedWindows,
        vaultFiles,
        vaultSharedConfigStore,
    };
}

test("gallery_model hardens filename sanitization, strict Base64, chunked encoding, and app-media::image .nom snippets", () => {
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
        new RegExp(`^${APP_MEDIA_IMAGE_BLOCK_DIRECTIVE} [0-9A-Za-z]{10} \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z \\{`)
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

    const defaultPrefs = normalizeGalleryPreferences(null);
    assert.equal(defaultPrefs.showCardInfo, true, "showCardInfo must default to true");
    assert.equal(defaultPrefs.showToolbar, true, "showToolbar must default to true");

    const snakePrefs = normalizeGalleryPreferences({
        show_card_info: false,
        show_toolbar: false,
    });
    assert.equal(snakePrefs.showCardInfo, false);
    assert.equal(snakePrefs.showToolbar, false);

    const camelPrefs = normalizeGalleryPreferences({
        showCardInfo: false,
        showToolbar: false,
    });
    assert.equal(camelPrefs.showCardInfo, false);
    assert.equal(camelPrefs.showToolbar, false);

    const malformedPrefs = normalizeGalleryPreferences({
        show_card_info: /** @type {any} */ ("false"),
        show_toolbar: /** @type {any} */ (0),
    });
    assert.equal(
        malformedPrefs.showCardInfo,
        true,
        "non-boolean show_card_info must fall back to true"
    );
    assert.equal(
        malformedPrefs.showToolbar,
        true,
        "non-boolean show_toolbar must fall back to true"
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
        assert.equal(typeof windowSpec.mount, "function");

        const settingsSpec = harness.getRegisteredSettings();
        assert.equal(settingsSpec.id, APP_GALLERY_SETTINGS_SECTION_ID);

        const settingsContainer = harness.doc.createElement("div");
        const unmountSettings = settingsSpec.mount(settingsContainer);
        const gridSizeSelect = settingsContainer.querySelector("#settings-gallery-grid-size");
        gridSizeSelect.value = "large";
        gridSizeSelect.dispatchEvent({ type: "change" });
        const folderInput = settingsContainer.querySelector("#settings-gallery-import-folder");
        folderInput.value = "media/inbox";
        folderInput.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(harness.configStore.gallery_grid_size, "large");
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
        assert.ok(harness.copiedTexts[1].startsWith("app-media::image "));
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
        assert.equal(windowContainer.querySelector(".media-viewer-shell") === null, true);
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
        await flushMicrotasks();
        assert.equal(firstImg.src, "stratomicon-plugin://localhost/thumb/vault/md/assets/one.png");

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
                galleryGridSize: "medium",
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

test("gallery_source_loader delegates to central context.thumbnails, propagates strict errors without fallback, and releases resources on trim", async (t) => {
    const doc = createMockDocument();
    const releasedUrls = [];
    const requests = [];
    const globalObject = {
        Blob,
        URL,
        document: doc,
    };
    const thumbnails = {
        async request(options) {
            requests.push(options);
            const path = options.target.relativePath;
            if (path.includes("broken")) {
                const error = new Error("OS thumbnailer failed.");
                error.code = "thumbnail_os_backend_failed";
                throw error;
            }
            const url = `stratomicon-plugin://localhost/thumb/vault/${options.size}/${path}`;
            return {
                animated: path.endsWith(".gif"),
                cacheHit: false,
                contentType: "image/png",
                etag: '"mock-etag"',
                height: 256,
                providerId: "os:linux:glycin",
                release() {
                    releasedUrls.push(url);
                },
                sourceHeight: 3648,
                sourceWidth: 2736,
                status: "ready",
                url,
                width: 192,
            };
        },
    };

    t.after(() => {
        disposePluginRuntime();
    });

    const targetImg = doc.createElement("img");
    let reportedMetrics = null;
    const loader = createManagedGalleryLoader({
        globalObject,
        imageElement: targetImg,
        onLoaded: (metrics) => {
            reportedMetrics = metrics;
        },
        size: "md",
        thumbnails,
    });
    loader.load("photos/camera.jpg");
    await flushMicrotasks();
    assert.equal(requests.length, 1);
    assert.equal(targetImg.src, "stratomicon-plugin://localhost/thumb/vault/md/photos/camera.jpg");
    assert.deepEqual(reportedMetrics, {
        animated: false,
        naturalHeight: 3648,
        naturalWidth: 2736,
    });

    // Operational failure must surface strict error code without falling back to raw file URL.
    const brokenImg = doc.createElement("img");
    let errorInfo = null;
    const brokenLoader = createManagedGalleryLoader({
        globalObject,
        imageElement: brokenImg,
        onError: (message, code) => {
            errorInfo = { code, message };
        },
        size: "md",
        thumbnails,
    });
    brokenLoader.load("photos/broken.png");
    await flushMicrotasks();
    assert.equal(brokenImg.getAttribute("src"), null);
    assert.equal(brokenImg.getAttribute("data-thumbnail-state"), "error");
    assert.deepEqual(errorInfo, {
        code: "thumbnail_os_backend_failed",
        message: "OS thumbnailer failed.",
    });

    // trimPluginMemory releases active thumbnail URLs and clears src.
    trimPluginMemory();
    assert.deepEqual(releasedUrls, [
        "stratomicon-plugin://localhost/thumb/vault/md/photos/camera.jpg",
    ]);
    assert.equal(targetImg.getAttribute("src"), null);

    loader.dispose();
    brokenLoader.dispose();
});

test("gallery_view trims hidden workspace tiles after grace delay and restores thumbnails when visible again", async (t) => {
    const harness = createFakeGalleryShellHarness([makeImageEntry("assets/one.png", 1024, 1000)]);
    const controller = createGalleryWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({ galleryGridSize: "medium", importFolder: "assets/images" }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => {
        controller.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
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
    assert.equal(thumbImg.src, "stratomicon-plugin://localhost/thumb/vault/md/assets/one.png");

    container.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
        thumbImg.getAttribute("src"),
        null,
        "hidden gallery tile must trim decoded thumbnail src after grace delay"
    );

    container.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.equal(
        thumbImg.src,
        "stratomicon-plugin://localhost/thumb/vault/md/assets/one.png",
        "returning to gallery tile must restore thumbnail src immediately"
    );
});

test("gallery_view separates .app-gallery-scroll from .app-gallery-grid, scopes IntersectionObserver to scroll viewport, upgrades grid-size buckets preserving scrollTop, and restores only intersecting cards", async (t) => {
    /** @type {Array<{ callback: (entries: Array<any>) => void, options: any, targets: Array<any> }>} */
    const observerInstances = [];
    class RecordingIntersectionObserver {
        constructor(callback, options) {
            this.record = { callback, options, targets: [] };
            observerInstances.push(this.record);
        }
        disconnect() {
            this.record.targets.length = 0;
        }
        observe(target) {
            this.record.targets.push(target);
        }
    }

    /** @type {Array<{ path: string, size: string }>} */
    const requestedThumbnails = [];
    const harness = createFakeGalleryShellHarness([
        makeImageEntry("assets/alpha.png", 1024, 1000),
        makeImageEntry("assets/beta.png", 2048, 2000),
    ]);
    harness.context.globalObject.IntersectionObserver = RecordingIntersectionObserver;
    const origRequest = harness.context.thumbnails.request;
    harness.context.thumbnails.request = async (reqOptions) => {
        requestedThumbnails.push({
            path: reqOptions.target?.relativePath ?? "",
            size: reqOptions.size ?? "",
        });
        return origRequest(reqOptions);
    };

    const controller = createGalleryWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({ galleryGridSize: "medium", importFolder: "assets/images" }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => {
        controller.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    const unmount = controller.mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-scroll-contract",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    const layout = container.querySelector(".app-gallery-layout");
    const scrollContainer = container.querySelector(".app-gallery-scroll");
    const grid = container.querySelector(".app-gallery-grid");
    assert.ok(layout !== null, "gallery must mount .app-gallery-layout inside .app-gallery-root");
    assert.ok(scrollContainer !== null, "gallery must mount a dedicated .app-gallery-scroll viewport");
    assert.ok(grid !== null, "gallery must mount .app-gallery-grid inside .app-gallery-scroll");
    assert.ok(
        grid.parentNode === scrollContainer,
        ".app-gallery-grid must be a direct child of .app-gallery-scroll"
    );

    const activeObserver = observerInstances.at(-1);
    assert.ok(activeObserver !== undefined, "gallery must create an IntersectionObserver");
    assert.ok(
        activeObserver.options?.root === scrollContainer,
        "IntersectionObserver root must bind to .app-gallery-scroll rather than .app-gallery-grid"
    );

    // First card enters viewport, second card enters then scrolls out before tile hide.
    const [firstCard, secondCard] = activeObserver.targets;
    activeObserver.callback([
        { isIntersecting: true, target: firstCard },
        { isIntersecting: true, target: secondCard },
    ]);
    await flushMicrotasks();
    assert.equal(requestedThumbnails.length, 2);
    assert.equal(requestedThumbnails[0].size, "md");

    activeObserver.callback([{ isIntersecting: false, target: secondCard }]);
    await flushMicrotasks();

    // Hide tile past grace delay, then show again: only currently intersecting firstCard restores.
    container.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    const firstImg = firstCard.querySelector("img.app-gallery-card-img");
    const secondImg = secondCard.querySelector("img.app-gallery-card-img");
    assert.equal(firstImg.getAttribute("src"), null);
    assert.equal(secondImg.getAttribute("src"), null);

    requestedThumbnails.length = 0;
    container.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.equal(
        firstImg.src,
        "stratomicon-plugin://localhost/thumb/vault/md/assets/alpha.png",
        "currently intersecting card must restore on tile visibility"
    );
    assert.equal(
        secondImg.getAttribute("src"),
        null,
        "scrolled-off card must remain unloaded on tile visibility"
    );
    assert.equal(requestedThumbnails.length, 1);

    // Applying preferences across same-bucket sizes (medium -> small) keeps toolbar select in sync.
    controller.applyPreferences({ galleryGridSize: "small", importFolder: "assets/images" });
    const syncedGridSizeSelect = container.querySelector('select[aria-label="Thumbnail size"]');
    assert.equal(
        syncedGridSizeSelect?.value,
        "small",
        "applyPreferences must sync toolbar grid-size select even within the same thumbnail bucket"
    );
    assert.equal(
        container.querySelector(".app-gallery-grid")?.getAttribute("data-grid-size"),
        "small"
    );

    // Switch grid size small -> large in a wide tile (card width > 256px) while select holds focus:
    // preserves scrollTop, focus, and upgrades bucket to "lg".
    scrollContainer.clientWidth = 900;
    scrollContainer.clientHeight = 600;
    scrollContainer.scrollTop = 180;
    const gridSizeSelect = container.querySelector('select[aria-label="Thumbnail size"]');
    assert.ok(gridSizeSelect !== null, "grid size select must exist");
    harness.doc.activeElement = gridSizeSelect;
    gridSizeSelect.value = "large";
    gridSizeSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();

    const updatedScroll = container.querySelector(".app-gallery-scroll");
    const updatedGrid = container.querySelector(".app-gallery-grid");
    const replacementGridSizeSelect = container.querySelector(
        'select[aria-label="Thumbnail size"]'
    );
    assert.ok(updatedScroll !== null && updatedGrid !== null);
    assert.equal(updatedGrid.getAttribute("data-grid-size"), "large");
    assert.equal(
        updatedScroll.scrollTop,
        180,
        "switching grid size across thumbnail bucket boundary must preserve scrollTop"
    );
    assert.ok(
        harness.doc.activeElement === replacementGridSizeSelect,
        "switching grid size across bucket boundary while focused must preserve keyboard focus on grid-size select"
    );
    const largeObserver = observerInstances.at(-1);
    assert.ok(largeObserver !== undefined);
    requestedThumbnails.length = 0;
    largeObserver.callback([{ isIntersecting: true, target: largeObserver.targets[0] }]);
    await flushMicrotasks();
    assert.equal(
        requestedThumbnails[0]?.size,
        "lg",
        "large grid size must request lg (512px) thumbnails"
    );

    // Switch grid size large -> small: updates data-grid-size and downgrades bucket back to "md".
    const updatedGridSizeSelect = container.querySelector('select[aria-label="Thumbnail size"]');
    updatedGridSizeSelect.value = "small";
    updatedGridSizeSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    const smallObserver = observerInstances.at(-1);
    requestedThumbnails.length = 0;
    smallObserver.callback([{ isIntersecting: true, target: smallObserver.targets[0] }]);
    await flushMicrotasks();
    assert.equal(
        container.querySelector(".app-gallery-grid")?.getAttribute("data-grid-size"),
        "small"
    );
    assert.equal(
        requestedThumbnails[0]?.size,
        "md",
        "small grid size must request md (256px) thumbnails"
    );
});

test("gallery_source_loader separates off-screen unload from trimMemory and gates visibilitychange restore on tile/card visibility", async (t) => {
    const observerInstances = [];
    class RecordingIntersectionObserver {
        constructor(callback, options) {
            this.record = { callback, options, targets: [] };
            observerInstances.push(this.record);
        }
        disconnect() {
            this.record.targets.length = 0;
        }
        observe(target) {
            this.record.targets.push(target);
        }
    }

    const requestedPaths = [];
    const harness = createFakeGalleryShellHarness([
        makeImageEntry("assets/a-visible.png", 1024, 1000),
        makeImageEntry("assets/z-scrolled-past.png", 1024, 2000),
    ]);
    harness.context.globalObject.IntersectionObserver = RecordingIntersectionObserver;
    const origRequest = harness.context.thumbnails.request;
    harness.context.thumbnails.request = async (reqOptions) => {
        requestedPaths.push(reqOptions.target?.relativePath ?? "");
        return origRequest(reqOptions);
    };

    const controller = createGalleryWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({ galleryGridSize: "medium", importFolder: "assets/images" }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 15,
        onStateChanged() {},
    });
    t.after(() => {
        controller.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    const unmount = controller.mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-vis-gate",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    const activeObserver = observerInstances.at(-1);
    const [cardA, cardB] = activeObserver.targets;
    activeObserver.callback([
        { isIntersecting: true, target: cardA },
        { isIntersecting: true, target: cardB },
    ]);
    await flushMicrotasks();
    assert.equal(requestedPaths.length, 2);

    // Scroll cardB off-screen -> leave() disposes its loader cleanly so it never leaks or restores.
    activeObserver.callback([{ isIntersecting: false, target: cardB }]);
    assert.equal(
        getActiveGalleryLoaderCount(),
        1,
        "leaving viewport must dispose the off-screen loader instead of retaining it in ACTIVE_GALLERY_LOADERS"
    );
    requestedPaths.length = 0;

    // App-level trimPluginMemory followed by visibilitychange while tile is visible restores ONLY intersecting cardA.
    harness.doc.visibilityState = "hidden";
    trimPluginMemory();
    harness.doc.visibilityState = "visible";
    harness.doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.deepEqual(
        requestedPaths,
        ["assets/a-visible.png"],
        "visibilitychange must restore only intersecting trimmed card, never off-screen evicted cards"
    );

    // Hide tile past grace delay, then trigger visibilitychange -> must NOT restore while hidden!
    requestedPaths.length = 0;
    container.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    harness.doc.visibilityState = "visible";
    harness.doc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.deepEqual(
        requestedPaths,
        [],
        "visibilitychange while gallery tile is hidden must not reload trimmed cards"
    );

    // Return tile to visible -> restores only intersecting cardA.
    container.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.deepEqual(requestedPaths, ["assets/a-visible.png"]);
});

test("pasteIntoGallery isolates per-entry move/copy errors, notifies error, and still refreshes on partial success", async () => {
    const notifications = [];
    let refreshCount = 0;
    let stateChangedCount = 0;
    let consumeCutCalls = 0;
    const pane = { activeFolder: "target", selectedPath: null, windowId: "win-gallery-paste" };
    const deps = {
        dimensionsByPath: new Map(),
        filesApi: {
            async copyVaultFile(sourcePath, targetPath) {
                if (sourcePath.includes("broken")) {
                    throw new Error("Copy denied");
                }
                return makeImageEntry(targetPath, 512);
            },
            async moveVaultFile(sourcePath, targetPath) {
                if (sourcePath.includes("locked")) {
                    throw new Error("File is locked");
                }
                return { newRelativePath: targetPath };
            },
        },
        getAllVaultPaths: () => new Set(["src/good.png", "src/broken.png", "src/locked.png"]),
        getPreferences: () => ({ galleryGridSize: "medium", importFolder: "assets/images" }),
        isDisposed: () => false,
        isPaneOpen: () => true,
        onOpenVaultImage() {},
        onStateChanged() {
            stateChangedCount += 1;
        },
        async refreshVaultImages() {
            refreshCount += 1;
        },
        shell: {
            clipboard: {
                consumeCut() {
                    consumeCutCalls += 1;
                },
            },
            getVaultEpoch: () => 1,
            notify(message, tone) {
                notifications.push({ message, tone });
            },
        },
        syncWindowView() {},
    };

    const copyOutcome = await pasteIntoGallery(deps, pane, {
        dataByType: {
            "stratomicon/vault-files": {
                entries: [
                    { isDir: false, relativePath: "src/good.png" },
                    { isDir: false, relativePath: "src/broken.png" },
                ],
            },
        },
        effect: "copy",
        id: "clip-copy",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(copyOutcome.accepted, true);
    assert.equal(refreshCount, 1, "partial copy success must still refresh vault images");
    assert.equal(stateChangedCount, 1, "partial copy success must still call onStateChanged");
    assert.ok(
        notifications.some((n) => n.tone === "error" && n.message.includes("Copy denied")),
        "failed copy entry must notify error"
    );

    const cutOutcome = await pasteIntoGallery(deps, pane, {
        dataByType: {
            "stratomicon/vault-files": {
                entries: [
                    { isDir: false, relativePath: "src/good.png" },
                    { isDir: false, relativePath: "src/locked.png" },
                ],
            },
        },
        effect: "cut",
        id: "clip-cut",
        types: ["stratomicon/vault-files"],
    });
    assert.equal(cutOutcome.accepted, true);
    assert.equal(cutOutcome.consumeCut, false, "partial cut failure must not consume clipboard cut");
    assert.equal(consumeCutCalls, 0);
    assert.equal(refreshCount, 2, "partial cut success must still refresh vault images");
    assert.equal(stateChangedCount, 2);
    assert.ok(
        notifications.some((n) => n.tone === "error" && n.message.includes("File is locked")),
        "failed move entry must notify error"
    );
});

test("app-gallery dogfoods observeTileVisibility, createDisposableScope, config.watch, shell.watchVault, and thumbnails.createPool", async (t) => {
    const harness = createFakeGalleryShellHarness([
        makeImageEntry("assets/pool-a.png", 2048, 1000),
        makeImageEntry("assets/pool-b.webp", 4096, 2000),
    ]);

    let scopeCreateCalls = 0;
    let visibilityObserveCalls = 0;
    let configWatchCalls = 0;
    let vaultWatchCalls = 0;
    let poolCreateCalls = 0;
    let listCalls = 0;
    const requestedPaths = [];
    const releasedUrls = [];

    const origListVaultFiles = harness.context.transport.listVaultFiles;
    harness.context.transport.listVaultFiles = async () => {
        listCalls += 1;
        return origListVaultFiles();
    };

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
            plugin: { id: "app-gallery", origin: "core", permissions: ["settings:read"] },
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
    harness.context.thumbnails = {
        async request(requestOptions) {
            const path = requestOptions.target?.relativePath ?? "";
            requestedPaths.push(path);
            const url = `stratomicon-plugin://localhost/thumb/vault/${requestOptions.size}/${path}`;
            return {
                animated: false,
                cacheHit: false,
                contentType: "image/png",
                etag: '"pool-etag"',
                height: 256,
                providerId: "os:test:pool",
                release() {
                    releasedUrls.push(url);
                },
                sourceHeight: 480,
                sourceWidth: 640,
                status: "ready",
                url,
                width: 256,
            };
        },
        createPool(poolOptions) {
            poolCreateCalls += 1;
            return createManagedThumbnailPool({
                globalObject: harness.context.globalObject,
                isContextDisposed: () => harness.context.signal.aborted,
                makeError: (code, message) => Object.assign(new Error(message), { code }),
                poolOptions,
                registerBinding() {},
                registerPool() {},
                requestThumbnail: (requestOptions) =>
                    harness.context.thumbnails.request(requestOptions),
                unregisterBinding() {},
                unregisterPool() {},
            });
        },
    };

    const activation = await activateAppGallery(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    assert.equal(configWatchCalls, 1, "activate must subscribe via context.settings.watch");
    assert.equal(vaultWatchCalls, 1, "activate must subscribe via context.shell.watchVault");
    assert.ok(scopeCreateCalls >= 1, "activate must create a disposable scope via context.ui.dom");

    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());

    const controller = createGalleryWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({ galleryGridSize: "medium", importFolder: "assets/images" }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => controller.dispose());

    const paneContainer = harness.doc.createElement("div");
    const unmountPane = controller.mount({
        container: paneContainer,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-dogfood",
        windowShell: harness.createWindowShell().api,
    });
    t.after(() => unmountPane());
    await flushMicrotasks();

    assert.equal(visibilityObserveCalls, 1, "gallery pane must register observeTileVisibility");
    assert.equal(poolCreateCalls, 1, "gallery pane must allocate one shared thumbnails pool");
    assert.equal(requestedPaths.length, 2, "pooled cards must fetch each thumbnail once");

    // External settings change propagates via context.settings.watch to Settings -> Gallery.
    harness.configStore.gallery_grid_size = "large";
    harness.emitShellEvent("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["gallery_grid_size"],
            scope: { kind: "plugin", name: "app-gallery" },
            type: "settings_changed",
        },
        seq: 1,
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(
        settingsContainer.querySelector("#settings-gallery-grid-size")?.value,
        "large",
        "settings.watch must sync open Settings -> Gallery control"
    );

    // watchVault filters out unrelated .nom edits and reacts to image changes.
    const listBeforeNom = listCalls;
    harness.emitShellEvent("core:file:changed", {
        event: { relativePath: "notes/readme.nom", type: "vault_file_changed" },
        seq: 2,
        vaultEpoch: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(listCalls, listBeforeNom, "watchVault must filter out non-image .nom events");

    // Hidden-tile trim via observeTileVisibility trims card bindings AND releases pooled URLs.
    const firstImg = paneContainer.querySelector("img.app-gallery-card-img");
    assert.ok(firstImg !== null);
    assert.equal(firstImg.src, "stratomicon-plugin://localhost/thumb/vault/md/assets/pool-a.png");

    paneContainer.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(firstImg.getAttribute("src"), null, "observeTileVisibility must trim hidden tile");
    assert.equal(releasedUrls.length, 2, "hidden-tile trim must release pooled thumbnail URLs");

    paneContainer.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.equal(
        firstImg.src,
        "stratomicon-plugin://localhost/thumb/vault/md/assets/pool-a.png",
        "observeTileVisibility must restore visible gallery cards"
    );
});

test("app-gallery writes import_folder to vault_shared when vault is open, device when vault is closed, keeps gallery_grid_size and display toggles device-local, and renders scope badges", async (t) => {
    const harness = createFakeGalleryShellHarness([makeImageEntry("assets/sample.png", 1024, 1000)]);
    const handle = await activateAppGallery(harness.context);
    t.after(() => {
        handle.dispose();
        disposePluginRuntime();
    });

    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());

    // Verify clean .settings-label text wrapped in .settings-label-row with sibling scope badges.
    const labelRows = settingsContainer.querySelectorAll(".settings-label-row");
    assert.equal(
        labelRows.length,
        5,
        "Gallery grid size, card info, toolbar, Default import folder, and Image tag storage must wrap labels in .settings-label-row"
    );

    const gridSizeLabel = labelRows[0].querySelector(".settings-label");
    const gridSizeBadge = labelRows[0].querySelector(".settings-scope-badge");
    assert.equal(gridSizeLabel?.textContent, "Gallery grid size");
    assert.equal(gridSizeBadge?.getAttribute("data-settings-scope-badge"), "device");
    assert.equal(gridSizeBadge?.textContent, "This device");

    const cardInfoLabel = labelRows[1].querySelector(".settings-label");
    const cardInfoBadge = labelRows[1].querySelector(".settings-scope-badge");
    assert.equal(cardInfoLabel?.textContent, "Show media info on cards");
    assert.equal(cardInfoBadge?.getAttribute("data-settings-scope-badge"), "device");
    assert.equal(cardInfoBadge?.textContent, "This device");

    const toolbarLabel = labelRows[2].querySelector(".settings-label");
    const toolbarBadge = labelRows[2].querySelector(".settings-scope-badge");
    assert.equal(toolbarLabel?.textContent, "Show gallery toolbar");
    assert.equal(toolbarBadge?.getAttribute("data-settings-scope-badge"), "device");
    assert.equal(toolbarBadge?.textContent, "This device");

    const importFolderLabel = labelRows[3].querySelector(".settings-label");
    const importFolderBadge = labelRows[3].querySelector(".settings-scope-badge");
    assert.equal(importFolderLabel?.textContent, "Default import folder");
    assert.equal(importFolderBadge?.getAttribute("data-settings-scope-badge"), "vault_shared");
    assert.equal(importFolderBadge?.textContent, "Synced with vault");

    // With an active vault open: gallery_grid_size -> device, import_folder -> vault_shared.
    const gridSizeSelect = settingsContainer.querySelector("#settings-gallery-grid-size");
    const folderInput = settingsContainer.querySelector("#settings-gallery-import-folder");
    assert.equal(gridSizeSelect !== null && folderInput !== null, true);

    gridSizeSelect.value = "large";
    gridSizeSelect.dispatchEvent({ type: "change" });
    folderInput.value = "media/shared";
    folderInput.dispatchEvent({ type: "change" });
    await flushMicrotasks();

    assert.deepEqual(harness.settingsSetCalls[0], {
        bucket: "device",
        key: "gallery_grid_size",
        value: "large",
    });
    assert.deepEqual(harness.settingsSetCalls[1], {
        bucket: "vault_shared",
        key: "import_folder",
        value: "media/shared",
    });
    assert.equal(harness.vaultSharedConfigStore.import_folder, "media/shared");
    assert.equal(harness.deviceConfigStore.gallery_grid_size, "large");

    // With no vault open: import_folder falls back to device bucket.
    harness.setVaultOpen(false);
    folderInput.value = "media/device-default";
    folderInput.dispatchEvent({ type: "change" });
    await flushMicrotasks();

    assert.deepEqual(harness.settingsSetCalls[2], {
        bucket: "device",
        key: "import_folder",
        value: "media/device-default",
    });
    assert.equal(harness.deviceConfigStore.import_folder, "media/device-default");
});

test("app-gallery toggles card info and toolbar in place without thumbnail reloads, persists preferences, and syncs Settings and workspace state", async (t) => {
    const requestedThumbnails = [];
    const createdIcons = [];
    const harness = createFakeGalleryShellHarness([
        makeImageEntry("assets/sunset.jpg", 12_288, 3000),
        makeImageEntry("assets/diagram.png", 4096, 2000),
    ]);
    harness.context.shell.createIcon = (name, extraClass = "") => {
        createdIcons.push(name);
        const iconNode = harness.doc.createElement("svg");
        iconNode.setAttribute("data-icon", name);
        iconNode.setAttribute("class", extraClass);
        return iconNode;
    };
    const origRequest = harness.context.thumbnails.request;
    harness.context.thumbnails.request = async (reqOptions) => {
        requestedThumbnails.push(reqOptions.target?.relativePath ?? "");
        return origRequest(reqOptions);
    };

    const activation = await activateAppGallery(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());

    const showCardInfoSwitch = settingsContainer.querySelector("#settings-gallery-show-card-info");
    const showToolbarSwitch = settingsContainer.querySelector("#settings-gallery-show-toolbar");
    assert.equal(showCardInfoSwitch !== null, true, "Settings -> Gallery must render show-card-info switch");
    assert.equal(showToolbarSwitch !== null, true, "Settings -> Gallery must render show-toolbar switch");
    assert.equal(showCardInfoSwitch.getAttribute("aria-checked"), "true");
    assert.equal(showToolbarSwitch.getAttribute("aria-checked"), "true");

    const windowContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmountWindow = harness.getRegisteredWindowType().mount({
        container: windowContainer,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-clean",
        windowShell: winShell.api,
    });
    t.after(() => unmountWindow());
    await flushMicrotasks();

    const root = windowContainer.querySelector(".app-gallery-root");
    const bar = windowContainer.querySelector(".app-gallery-bar");
    const scroll = windowContainer.querySelector(".app-gallery-scroll");
    const grid = windowContainer.querySelector(".app-gallery-grid");
    const firstCard = windowContainer.querySelector('[data-relative-path="assets/diagram.png"]');
    const cardInfoButton = windowContainer.querySelector('[data-action="toggle-card-info"]');
    const toolbarHeaderButton = winShell.meta.headerActions.find(
        (element) => element.getAttribute?.("data-action") === "toggle-gallery-toolbar"
    );

    assert.ok(root !== null && bar !== null && scroll !== null && grid !== null);
    assert.ok(firstCard !== null, "first gallery card must exist");
    assert.equal(
        firstCard.getAttribute("aria-label"),
        "diagram.png",
        "gallery cards must expose filename via aria-label for photo-only mode"
    );
    assert.ok(cardInfoButton !== null, "gallery toolbar must render toggle-card-info button");
    assert.ok(
        toolbarHeaderButton !== undefined,
        "windowShell header actions must expose toggle-gallery-toolbar button"
    );
    assert.equal(root.getAttribute("data-show-info"), "true");
    assert.equal(grid.getAttribute("data-show-info"), "true");
    assert.equal(root.getAttribute("data-show-toolbar"), "true");
    assert.equal(bar.hidden, false);
    assert.equal(cardInfoButton.getAttribute("aria-pressed"), "true");
    assert.equal(toolbarHeaderButton.getAttribute("aria-pressed"), "true");
    assert.equal(
        toolbarHeaderButton.querySelector("[data-icon]")?.getAttribute("data-icon"),
        "eye",
        "visible toolbar header button must render eye icon"
    );
    assert.equal(winShell.meta.badge, "2 images");

    // Toggling card info off updates attributes in place with zero DOM rebuild, thumbnail reload, or scroll jump.
    scroll.scrollTop = 140;
    const thumbnailsBeforeToggle = requestedThumbnails.length;
    const iconsBeforeCardInfoToggle = createdIcons.length;
    cardInfoButton.click();
    await flushMicrotasks();

    assert.equal(
        createdIcons.length,
        iconsBeforeCardInfoToggle,
        "toggling card info must not recreate the unchanged header toolbar icon SVG"
    );

    assert.equal(root.getAttribute("data-show-info"), "false");
    assert.equal(grid.getAttribute("data-show-info"), "false");
    assert.equal(cardInfoButton.getAttribute("aria-pressed"), "false");
    assert.ok(
        windowContainer.querySelector('[data-relative-path="assets/diagram.png"]') === firstCard,
        "toggling card info must keep existing card DOM nodes without rebuilding the grid"
    );
    assert.equal(scroll.scrollTop, 140, "toggling card info must preserve scrollTop");
    assert.equal(
        requestedThumbnails.length,
        thumbnailsBeforeToggle,
        "toggling card info must not re-request thumbnails"
    );
    assert.equal(harness.deviceConfigStore.show_card_info, false, "card info toggle must persist in device settings");
    assert.equal(showCardInfoSwitch.getAttribute("aria-checked"), "false", "Settings -> Gallery must sync with GUI toggle");
    assert.equal(
        harness.notifications.length,
        0,
        "quick GUI card-info toggle must persist silently without toast spam"
    );

    // Clicking a card in photo-only mode still selects it and populates the Details drawer.
    firstCard.click();
    const detailsDrawer = winShell.drawers.get("details").container;
    assert.equal(
        detailsDrawer.querySelector(".app-gallery-detail-title")?.textContent,
        "diagram.png",
        "Details drawer must still show selected image metadata when card info is hidden"
    );

    // Toggling gallery toolbar off from window header hides bar and header count badge without thumbnail reload.
    toolbarHeaderButton.click();
    await flushMicrotasks();

    assert.equal(root.getAttribute("data-show-toolbar"), "false");
    assert.equal(bar.hidden, true);
    assert.equal(toolbarHeaderButton.getAttribute("aria-pressed"), "false");
    assert.equal(
        toolbarHeaderButton.querySelector("[data-icon]")?.getAttribute("data-icon"),
        "eye-off",
        "hidden toolbar header button must render eye-off icon"
    );
    assert.equal(winShell.meta.badge, null, "hiding gallery toolbar must clear header image-count badge");
    assert.equal(scroll.scrollTop, 140, "toggling gallery toolbar must preserve scrollTop");
    assert.equal(
        requestedThumbnails.length,
        thumbnailsBeforeToggle,
        "toggling gallery toolbar must not re-request thumbnails"
    );
    assert.equal(harness.deviceConfigStore.show_toolbar, false, "toolbar toggle must persist in device settings");
    assert.equal(showToolbarSwitch.getAttribute("aria-checked"), "false", "Settings -> Gallery must sync toolbar switch");

    // Workspace state captures and restores both flags.
    const captured = harness.getRegisteredStateProvider().capture();
    assert.equal(captured.windows["win-gallery-clean"].showCardInfo, false);
    assert.equal(captured.windows["win-gallery-clean"].showToolbar, false);

    // Clicking switches in Settings -> Gallery updates the open Gallery window immediately.
    showCardInfoSwitch.click();
    showToolbarSwitch.click();
    await flushMicrotasks();

    assert.equal(harness.deviceConfigStore.show_card_info, true);
    assert.equal(harness.deviceConfigStore.show_toolbar, true);
    assert.equal(grid.getAttribute("data-show-info"), "true");
    assert.equal(bar.hidden, false);
    assert.equal(winShell.meta.badge, "2 images");

    // Restoring saved state reapplies photo-only flags; resetState returns to persisted preferences.
    harness.getRegisteredStateProvider().restore({
        data: {
            windows: {
                "win-gallery-clean": {
                    showCardInfo: false,
                    showToolbar: false,
                },
            },
        },
        version: 1,
    });
    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-show-info"),
        "false"
    );
    assert.equal(windowContainer.querySelector(".app-gallery-bar")?.hidden, true);
    assert.equal(winShell.meta.badge, null);

    harness.getRegisteredStateProvider().resetToDefault();
    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-show-info"),
        "true"
    );
    assert.equal(windowContainer.querySelector(".app-gallery-bar")?.hidden, false);

    // Unmounting clears WindowShell header actions cleanly.
    unmountWindow();
    assert.equal(
        winShell.meta.headerActions.length,
        0,
        "unmounting Gallery window must clear plugin header actions"
    );
    assert.ok(createdIcons.includes("eye") && createdIcons.includes("eye-off"));
});

test("app-gallery guards out-of-order and failing GUI toggle persistence cleanly", async (t) => {
    const harness = createFakeGalleryShellHarness([makeImageEntry("assets/one.png", 1024, 1000)]);
    /** @type {Array<{ bucket: string, key: string, reject: (err: Error) => void, resolve: (val: any) => void, value: any }>} */
    const pendingWrites = [];
    harness.context.settings.set = (key, value, options = {}) =>
        new Promise((resolve, reject) => {
            pendingWrites.push({ bucket: options?.bucket ?? "device", key, reject, resolve, value });
        });
    harness.context.settings.watch = (callback, options) =>
        createPluginSettingsWatcher({
            callback,
            getEntries: (_scope, view) => harness.context.settings.getAll({ view }),
            getVaultEpoch: () => harness.context.shell.getVaultEpoch(),
            lifecycleSignal: harness.context.signal,
            makeError: (_code, message) => new Error(message),
            onShellEvent: (topic, handler) => harness.context.shell.on(topic, handler),
            options,
            plugin: { id: "app-gallery", origin: "core", permissions: ["settings:read"] },
        });

    const activation = await activateAppGallery(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const windowContainer = harness.doc.createElement("div");
    const winShell = harness.createWindowShell();
    const unmountWindow = harness.getRegisteredWindowType().mount({
        container: windowContainer,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-race",
        windowShell: winShell.api,
    });
    t.after(() => unmountWindow());
    await flushMicrotasks();

    const cardInfoButton = windowContainer.querySelector('[data-action="toggle-card-info"]');
    assert.ok(cardInfoButton !== null);

    // Rapid double toggle: true -> false (write 0), false -> true (write 1).
    cardInfoButton.click();
    cardInfoButton.click();
    assert.equal(pendingWrites.length, 2);
    assert.equal(pendingWrites[0].value, false);
    assert.equal(pendingWrites[1].value, true);

    // Resolve newer write first, then stale older write: live grid must stay true.
    harness.deviceConfigStore.show_card_info = true;
    pendingWrites[1].resolve({
        bucket: "device",
        bucketEntries: { ...harness.deviceConfigStore, show_card_info: true },
        effectiveEntries: { ...harness.deviceConfigStore, show_card_info: true },
        scope: { kind: "plugin", name: "app-gallery" },
    });
    await flushMicrotasks();
    pendingWrites[0].resolve({
        bucket: "device",
        bucketEntries: { ...harness.deviceConfigStore, show_card_info: false },
        effectiveEntries: { ...harness.deviceConfigStore, show_card_info: false },
        scope: { kind: "plugin", name: "app-gallery" },
    });
    await flushMicrotasks();

    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-show-info"),
        "true",
        "stale out-of-order settings.set resolution must not overwrite newer toggle state"
    );

    // Failing settings write keeps live pane toggle responsive without crashing or unhandled rejection.
    cardInfoButton.click();
    assert.equal(pendingWrites.length, 3);
    pendingWrites[2].reject(new Error("Settings read-only"));
    await flushMicrotasks();

    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-show-info"),
        "false",
        "failed silent settings save must keep live pane toggle state responsive"
    );

    // Concurrent multi-key toggles resolving out of order must not clobber each other,
    // and settings.watch updates for unrelated keys must preserve in-flight toggle values.
    const toolbarButton = winShell.meta.headerActions.find(
        (element) => element.getAttribute?.("data-action") === "toggle-gallery-toolbar"
    );
    assert.ok(toolbarButton !== undefined);

    // Click card info (false -> true, write 3) and toolbar (true -> false, write 4) concurrently.
    cardInfoButton.click();
    toolbarButton.click();
    assert.equal(pendingWrites.length, 5);
    assert.equal(pendingWrites[3].key, "show_card_info");
    assert.equal(pendingWrites[3].value, true);
    assert.equal(pendingWrites[4].key, "show_toolbar");
    assert.equal(pendingWrites[4].value, false);

    // Toolbar write resolves FIRST with stale show_card_info=false from store -> must preserve in-flight show_card_info=true!
    const toolbarResolvedEntries = {
        ...harness.deviceConfigStore,
        show_card_info: false,
        show_toolbar: false,
    };
    pendingWrites[4].resolve({
        bucket: "device",
        bucketEntries: toolbarResolvedEntries,
        effectiveEntries: toolbarResolvedEntries,
        scope: { kind: "plugin", name: "app-gallery" },
    });
    await flushMicrotasks();
    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-show-info"),
        "true",
        "finishing toolbar save must not clobber concurrent in-flight show_card_info toggle"
    );
    assert.equal(windowContainer.querySelector(".app-gallery-bar")?.hidden, true);

    // Unrelated external settings change (gallery_grid_size=large) arrives while show_card_info save is still in flight.
    harness.deviceConfigStore.gallery_grid_size = "large";
    harness.deviceConfigStore.show_card_info = false;
    harness.deviceConfigStore.show_toolbar = false;
    harness.emitShellEvent("core:settings:changed", {
        event: {
            bucket: "device",
            keys: ["gallery_grid_size"],
            scope: { kind: "plugin", name: "app-gallery" },
            type: "settings_changed",
        },
        seq: 1,
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-grid-size"),
        "large",
        "external settings change for unrelated key must still apply while another key is saving"
    );
    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-show-info"),
        "true",
        "external settings change must preserve in-flight show_card_info value"
    );

    // Now finish show_card_info write.
    harness.deviceConfigStore.show_card_info = true;
    const cardInfoResolvedEntries = { ...harness.deviceConfigStore };
    pendingWrites[3].resolve({
        bucket: "device",
        bucketEntries: cardInfoResolvedEntries,
        effectiveEntries: cardInfoResolvedEntries,
        scope: { kind: "plugin", name: "app-gallery" },
    });
    await flushMicrotasks();
    assert.equal(
        windowContainer.querySelector(".app-gallery-grid")?.getAttribute("data-show-info"),
        "true"
    );

    // Empty vault still toggles toolbar cleanly without throwing when gridElement is null.
    harness.vaultFiles.length = 0;
    harness.emitShellEvent("core:vault:closed", {
        event: { type: "vault_closed" },
        seq: 2,
        vaultEpoch: 2,
    });
    await flushMicrotasks();
    toolbarButton.click();
    assert.equal(
        windowContainer.querySelector(".app-gallery-root")?.getAttribute("data-show-toolbar"),
        "true"
    );
    assert.equal(windowContainer.querySelector(".app-gallery-bar")?.hidden, false);
});

test("app-gallery virtualizes large libraries with createVirtualGrid, bounds active loaders on scroll, preserves toolbar and scrollTop on refresh, and selects DPR-aware buckets", async (t) => {
    const entries = Array.from({ length: 400 }, (_, index) =>
        makeImageEntry(`photos/img-${String(index).padStart(3, "0")}.jpg`, 4096 + index, 1000 + index)
    );
    const harness = createFakeGalleryShellHarness(entries);
    harness.context.ui = STRATOMICON_UI;
    harness.context.globalObject.devicePixelRatio = 1;

    /** @type {Array<{ path: string, size: string }>} */
    const requestedThumbnails = [];
    /** @type {Array<Record<string, unknown>>} */
    const poolConfigs = [];
    let releasedHandleCount = 0;

    harness.context.thumbnails = {
        async request(requestOptions) {
            const path = requestOptions.target?.relativePath ?? "";
            const size = requestOptions.size ?? "md";
            requestedThumbnails.push({ path, size });
            const url = `stratomicon-plugin://localhost/thumb/vault/${size}/${path}`;
            return {
                animated: false,
                cacheHit: false,
                contentType: "image/png",
                etag: `"etag-${size}-${path}"`,
                height: size === "lg" ? 512 : 256,
                providerId: "os:test:virt",
                release() {
                    releasedHandleCount += 1;
                },
                sourceHeight: 1200,
                sourceWidth: 1600,
                status: "ready",
                url,
                width: size === "lg" ? 512 : 256,
            };
        },
        createPool(poolOptions) {
            poolConfigs.push({ ...(poolOptions ?? {}) });
            return createManagedThumbnailPool({
                globalObject: harness.context.globalObject,
                isContextDisposed: () => harness.context.signal.aborted,
                makeError: (code, message) => Object.assign(new Error(message), { code }),
                poolOptions,
                registerBinding() {},
                registerPool() {},
                requestThumbnail: (requestOptions) =>
                    harness.context.thumbnails.request(requestOptions),
                unregisterBinding() {},
                unregisterPool() {},
            });
        },
    };

    const controller = createGalleryWorkspaceController({
        context: harness.context,
        documentObject: harness.doc,
        getPreferences: () => ({
            galleryGridSize: "medium",
            importFolder: "assets/images",
            showCardInfo: true,
            showToolbar: true,
        }),
        globalObject: harness.context.globalObject,
        hiddenTileTrimDelayMs: 20,
        onStateChanged() {},
    });
    t.after(() => {
        controller.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    const unmount = controller.mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-virtual",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    assert.equal(poolConfigs.length, 1, "gallery must create one shared thumbnail pool");
    assert.equal(
        poolConfigs[0].maxEntries <= 96,
        true,
        `thumbnailPool maxEntries must stay tightly bounded (<= 96), got ${String(poolConfigs[0].maxEntries)}`
    );

    const scrollContainer = container.querySelector(".app-gallery-scroll");
    const barBefore = container.querySelector(".app-gallery-bar");
    assert.equal(scrollContainer !== null, true, "virtualized scroll viewport must exist");
    assert.equal(barBefore !== null, true, "persistent toolbar must exist");

    // Simulate a 600x400 viewport and refresh layout.
    scrollContainer.clientWidth = 600;
    scrollContainer.clientHeight = 400;
    scrollContainer.dispatchEvent({ type: "scroll" });
    await flushMicrotasks();

    const initialCards = container.querySelectorAll(".app-gallery-card");
    assert.equal(
        initialCards.length > 0 && initialCards.length <= 36,
        true,
        `400-image virtualized gallery must mount only visible + overscan cards (<= 36), got ${initialCards.length}`
    );
    assert.equal(
        getActiveGalleryLoaderCount(),
        initialCards.length,
        "active gallery loaders must match mounted visible cards"
    );

    // Scroll far down across multiple pages: DOM cards and active loaders stay bounded.
    for (const targetScroll of [900, 2200, 4800]) {
        scrollContainer.scrollTop = targetScroll;
        scrollContainer.dispatchEvent({ type: "scroll" });
        await flushMicrotasks();
        const mountedCount = container.querySelectorAll(".app-gallery-card").length;
        assert.equal(
            mountedCount > 0 && mountedCount <= 36,
            true,
            `scrolled virtual gallery at ${targetScroll}px must stay <= 36 cards, got ${mountedCount}`
        );
        assert.equal(
            getActiveGalleryLoaderCount(),
            mountedCount,
            `active loaders at ${targetScroll}px must equal mounted cards (${mountedCount}), zero leak`
        );
    }
    assert.equal(
        container.querySelector('[data-relative-path="photos/img-000.jpg"]') === null,
        true,
        "scrolled-off top card must be removed from DOM"
    );

    // Single-file vault change refreshes items without rebuilding toolbar or resetting scrollTop.
    const savedScrollTop = scrollContainer.scrollTop;
    controller.handleVaultFileEvent({
        relativePath: "photos/img-000.jpg",
        type: "vault_file_changed",
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    await flushMicrotasks();
    assert.equal(
        container.querySelector(".app-gallery-bar") === barBefore,
        true,
        "vault refresh must keep the toolbar DOM node mounted in place"
    );
    assert.equal(
        scrollContainer.scrollTop,
        savedScrollTop,
        "vault refresh must preserve scrollTop instead of resetting to 0"
    );

    // DPR- and width-aware bucket selection: large grid in narrow 420px tile at 1x DPR -> md (256px).
    scrollContainer.clientWidth = 420;
    const gridSizeSelect = container.querySelector('select[aria-label="Thumbnail size"]');
    requestedThumbnails.length = 0;
    gridSizeSelect.value = "large";
    gridSizeSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(
        requestedThumbnails.every((item) => item.size === "md"),
        true,
        "large grid on 1x DPR narrow tile (card width <= 256px) must stay on md bucket"
    );

    // Wide container at 2x HiDPI (card width * 2 > 256px) upgrades large grid to lg (512px).
    harness.context.globalObject.devicePixelRatio = 2;
    scrollContainer.clientWidth = 600;
    requestedThumbnails.length = 0;
    // Trigger metrics change via grid size toggle medium -> large.
    gridSizeSelect.value = "medium";
    gridSizeSelect.dispatchEvent({ type: "change" });
    gridSizeSelect.value = "large";
    gridSizeSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(
        requestedThumbnails.some((item) => item.size === "lg"),
        true,
        "large grid with effective physical card width > 256px must request lg bucket"
    );

    // Resizing back to compact 1x viewport re-syncs responsive layout tier and downgrades to md.
    harness.context.globalObject.devicePixelRatio = 1;
    scrollContainer.clientWidth = 380;
    scrollContainer.clientHeight = 300;
    scrollContainer.dispatchEvent({ type: "scroll" });
    await flushMicrotasks();
    const downgradedImages = Array.from(container.querySelectorAll("img.app-gallery-card-img"));
    assert.equal(
        downgradedImages.length > 0 &&
            downgradedImages.every((img) => img.src.includes("/thumb/vault/md/")),
        true,
        "resizing tile into compact 1x viewport must re-sync breakpoint and downgrade bucket to md"
    );

    // Unmount disposes all mounted loaders cleanly.
    unmount();
    assert.equal(getActiveGalleryLoaderCount(), 0, "unmounting gallery must dispose all loaders");
    assert.equal(releasedHandleCount > 0, true, "pool must release evicted/disposed handles");
});

test("app-gallery skips background vault/tag fetches while closed and reclaims state on window unmount", async (t) => {
    const harness = createFakeGalleryShellHarness([
        makeImageEntry("assets/one.png", 1024, 1000),
        makeImageEntry("assets/two.png", 2048, 2000),
    ]);
    let listFilesCalls = 0;
    let listTagsCalls = 0;
    const origListVaultFiles = harness.context.transport.listVaultFiles;
    harness.context.transport.listVaultFiles = async () => {
        listFilesCalls += 1;
        return origListVaultFiles();
    };
    harness.context.files.listVaultFileTags = async () => {
        listTagsCalls += 1;
        return {
            files: [
                { relativePath: "assets/one.png", sidecarPath: null, source: "embedded", tags: ["work"] },
            ],
            tagCounts: [{ count: 1, tag: "work" }],
        };
    };

    const activation = await activateAppGallery(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    // While no Gallery window is open, vault_opened / file changes / sync must NOT run listVaultFiles or listVaultFileTags.
    harness.emitShellEvent("core:vault:opened", { event: { type: "vault_opened" }, seq: 1, vaultEpoch: 1 });
    harness.emitShellEvent("core:file:changed", {
        event: { relativePath: "assets/one.png", type: "vault_file_changed" },
        seq: 2,
        vaultEpoch: 1,
    });
    harness.emitShellEvent("core:sync:completed", { event: { type: "sync_completed" }, seq: 3, vaultEpoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 180));
    await flushMicrotasks();
    assert.equal(listFilesCalls, 0, "closed gallery must not call listVaultFiles on vault events");
    assert.equal(listTagsCalls, 0, "closed gallery must not call listVaultFileTags on vault events");

    // Opening Gallery window loads vault files and tags once.
    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    const unmount = harness.getRegisteredWindowType().mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-idle",
        windowShell: winShell.api,
    });
    await flushMicrotasks();
    assert.equal(listFilesCalls, 1, "opening gallery must fetch vault files once");
    assert.equal(listTagsCalls, 1, "opening gallery must fetch file tags once");

    // Closing Gallery window halts subsequent background refreshes.
    unmount();
    harness.emitShellEvent("core:file:changed", {
        event: { relativePath: "assets/two.png", type: "vault_file_changed" },
        seq: 4,
        vaultEpoch: 1,
    });
    harness.emitShellEvent("core:file-tags:updated", {
        event: { relativePath: "assets/two.png", source: "embedded", tags: ["travel"], type: "vault_file_tags_updated" },
        seq: 5,
        vaultEpoch: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    await flushMicrotasks();
    assert.equal(listFilesCalls, 1, "closing gallery must stop background listVaultFiles calls");
    assert.equal(listTagsCalls, 1, "closing gallery must stop background listVaultFileTags calls");

    // Reopening Gallery refreshes cleanly with cache-busting after edits occurred while closed.
    const requestedUrls = [];
    const origReq = harness.context.thumbnails.request;
    harness.context.thumbnails.request = async (reqOptions) => {
        const res = await origReq(reqOptions);
        requestedUrls.push(res.url);
        return res;
    };
    const reopenContainer = harness.doc.createElement("div");
    const unmountReopen = harness.getRegisteredWindowType().mount({
        container: reopenContainer,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-reopen",
        windowShell: harness.createWindowShell().api,
    });
    await flushMicrotasks();
    assert.equal(listFilesCalls, 2, "reopening gallery must refresh vault files");
    assert.equal(
        requestedUrls.some((url) => url.includes("?v=")),
        true,
        "edits arriving while gallery was closed must invalidate thumbnail cache tokens on reopen"
    );
    unmountReopen();
});

test("app-gallery unifies images and videos with segmented tabs, video poster fallback, multi-select clipboard/batch CRUD, keyboard nav, native streaming import, and persistent Details input", async (t) => {
    const entries = [
        makeImageEntry("assets/alpha.png", 2048, 3000),
        {
            createdAtMs: 2000,
            entityDirective: null,
            entityId: null,
            fileName: "beta.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 2000,
            relativePath: "clips/beta.mp4",
            sizeBytes: 120_000,
        },
        {
            createdAtMs: 1000,
            entityDirective: null,
            entityId: null,
            fileName: "gamma.webm",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/webm",
            modifiedAtMs: 1000,
            relativePath: "clips/gamma.webm",
            sizeBytes: 90_000,
        },
    ];
    const harness = createFakeGalleryShellHarness(entries);
    harness.context.ui = STRATOMICON_UI;
    const logs = [];
    harness.context.log = {
        warn(event, fields) {
            logs.push({ event, fields });
        },
    };
    const origThumbRequest = harness.context.thumbnails.request;
    harness.context.thumbnails.request = async (reqOptions) => {
        if (String(reqOptions?.target?.relativePath ?? "").endsWith(".mp4")) {
            const err = new Error("video thumbnailer unavailable");
            err.code = "thumbnail_unsupported";
            throw err;
        }
        return origThumbRequest(reqOptions);
    };
    let nativePickedCount = 0;
    harness.context.transport.pickFiles = async () => {
        nativePickedCount += 1;
        return ["/external/big-clip.mp4"];
    };
    const importedExternal = [];
    harness.context.files.importVaultFile = async (sourcePath, targetPath) => {
        importedExternal.push({ sourcePath, targetPath });
        entries.push({
            createdAtMs: 4000,
            entityDirective: null,
            entityId: null,
            fileName: targetPath.split("/").pop(),
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 4000,
            relativePath: targetPath,
            sizeBytes: 50_000_000,
        });
        return { relativePath: targetPath };
    };
    const deletedPaths = [];
    harness.context.files.deleteVaultFile = async (relativePath) => {
        deletedPaths.push(relativePath);
    };
    harness.context.shell.showConfirm = async () => true;

    const handle = await activateAppGallery(harness.context);
    t.after(() => {
        handle.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    let registeredClipboardTarget = null;
    winShell.api.registerClipboardTarget = (target) => {
        registeredClipboardTarget = target;
        return () => {};
    };
    const unmount = harness.getRegisteredWindowType().mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-unified",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    // All 3 items (1 image + 2 videos) render with smart mixed header badge.
    assert.equal(winShell.meta.badge, "3 items");
    const videoCard = container.querySelector('[data-relative-path="clips/beta.mp4"]');
    assert.equal(videoCard !== null, true);
    assert.equal(videoCard.getAttribute("data-media-kind"), "video");
    assert.equal(videoCard.querySelector("[data-video-badge]") !== null, true);
    assert.equal(
        videoCard.getAttribute("data-video-poster-fallback"),
        "true",
        "unsupported video thumbnail must show crisp monochrome poster fallback"
    );
    assert.equal(
        videoCard.getAttribute("data-thumbnail-error"),
        null,
        "video poster fallback must never paint a red thumbnail error box"
    );

    // Segmented media-type filter switches cleanly between Videos, Images, and All.
    const videosTab = container.querySelector('[data-tab-id="videos"]');
    assert.equal(videosTab !== null, true);
    videosTab.click();
    await flushMicrotasks();
    assert.equal(winShell.meta.badge, "2 videos");
    assert.equal(container.querySelectorAll(".app-gallery-card").length, 2);

    // Details drawer copies canonical app-media::video block and preserves tag input DOM node!
    const betaCard = container.querySelector('[data-relative-path="clips/beta.mp4"]');
    betaCard.click();
    const detailsDrawer = winShell.drawers.get("details").container;
    const tagInputBefore = detailsDrawer.querySelector('[data-action="image-tag-input"]');
    assert.equal(tagInputBefore !== null, true);
    tagInputBefore.value = "EditingInProgress";
    detailsDrawer.querySelector('[data-action="copy-nom-block"]').click();
    await flushMicrotasks();
    assert.equal(
        harness.copiedTexts.some((text) => text.includes("app-media::video")),
        true,
        "Copy .nom block on a video must generate app-media::video snippet"
    );
    // Re-trigger selection/clipboard update -> live tag input DOM element stays identical!
    const tagInputAfter = detailsDrawer.querySelector('[data-action="image-tag-input"]');
    assert.equal(tagInputBefore === tagInputAfter, true);
    assert.equal(tagInputAfter.value, "EditingInProgress");

    // Keyboard navigation: Ctrl+A selects all visible videos, clipboard serializes ALL selected!
    container.dispatchEvent({
        ctrlKey: true,
        key: "a",
        preventDefault() {},
        target: container,
        type: "keydown",
    });
    const copiedPayload = registeredClipboardTarget.onCopy();
    assert.equal(copiedPayload.dataByType["stratomicon/vault-files"].entries.length, 2);

    // Escape clears multi-select; ArrowRight moves selection cleanly.
    container.dispatchEvent({ key: "Escape", preventDefault() {}, target: container, type: "keydown" });
    container.dispatchEvent({ key: "ArrowRight", preventDefault() {}, target: container, type: "keydown" });
    assert.equal(
        container.querySelector('[data-relative-path="clips/gamma.webm"]')?.classList.contains("is-selected"),
        true
    );

    // Native streaming import button invokes transport.pickFiles -> files.importVaultFile (>32 MiB video).
    container.querySelector('[data-action="import-images"]').click();
    await flushMicrotasks();
    assert.equal(nativePickedCount, 1);
    assert.equal(importedExternal.length, 1);

    // Detached gallery image loader must never restore on visibilitychange.
    const detachedDoc = createMockDocument();
    const detachedImg = detachedDoc.createElement("img");
    let detachedRequests = 0;
    const detachedLoader = createManagedGalleryLoader({
        globalObject: { document: detachedDoc },
        imageElement: detachedImg,
        thumbnails: {
            async request() {
                detachedRequests += 1;
                return { animated: false, height: 64, release() {}, sourceHeight: 64, sourceWidth: 64, url: "blob:x", width: 64 };
            },
        },
    });
    t.after(() => detachedLoader.dispose());
    detachedLoader.load("assets/alpha.png");
    await flushMicrotasks();
    assert.equal(detachedRequests, 1);
    detachedLoader.trimMemory();
    detachedDoc.visibilityState = "visible";
    detachedDoc.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(detachedRequests, 1, "detached gallery card must not restore on visibilitychange");

    // Batch Delete via Delete key on multi-selected items deletes all selected entries.
    container.dispatchEvent({ ctrlKey: true, key: "a", preventDefault() {}, target: container, type: "keydown" });
    container.dispatchEvent({ key: "Delete", preventDefault() {}, target: container, type: "keydown" });
    await flushMicrotasks();
    assert.equal(deletedPaths.length >= 2, true);
});

test("gallery_actions enforces HTTP picker fallback, native picker epoch/disposal guards, paste selectedPaths sync, and all-failed batch notifications", async () => {
    // 1. HTTP transport never suppresses <input type="file"> fallback even if pickFiles is present.
    let httpPickerCalls = 0;
    const httpDeps = {
        dimensionsByPath: new Map(),
        filesApi: {
            async importVaultFile() {
                throw new Error("should not import in HTTP mode");
            },
        },
        getAllVaultPaths: () => new Set(),
        getPreferences: () => ({ importFolder: "assets/images" }),
        isDisposed: () => false,
        isPaneOpen: () => true,
        onOpenVaultImage() {},
        onStateChanged() {},
        async refreshVaultImages() {},
        shell: {
            getVaultEpoch: () => 1,
            notify() {},
        },
        syncWindowView() {},
        transport: {
            kind: "http",
            async pickFiles() {
                httpPickerCalls += 1;
                return ["/tmp/ignored.png"];
            },
        },
    };
    const httpHandled = await importViaNativePickerIfAvailable(httpDeps, {
        activeFolder: null,
        selectedPath: null,
        selectedPaths: new Set(),
        windowId: "w-http",
    });
    assert.equal(httpHandled, false, "HTTP transport must fall back to browser <input type='file'>");
    assert.equal(httpPickerCalls, 0);

    // 2. Native desktop picker aborts cleanly when vaultEpoch changes while the OS dialog is open.
    let currentEpoch = 1;
    let importedDuringStaleEpoch = 0;
    let resolvePicker = null;
    const epochDeps = {
        dimensionsByPath: new Map(),
        filesApi: {
            async importVaultFile() {
                importedDuringStaleEpoch += 1;
                return { relativePath: "assets/images/stale.mp4" };
            },
        },
        getAllVaultPaths: () => new Set(),
        getPreferences: () => ({ importFolder: "assets/images" }),
        isDisposed: () => false,
        isPaneOpen: () => true,
        onOpenVaultImage() {},
        onStateChanged() {},
        async refreshVaultImages() {},
        shell: {
            getVaultEpoch: () => currentEpoch,
            getVaultSnapshot: () => ({ vaultPath: "/vault" }),
            notify() {},
        },
        syncWindowView() {},
        transport: {
            kind: "tauri",
            pickFiles() {
                return new Promise((resolve) => {
                    resolvePicker = resolve;
                });
            },
        },
    };
    const pickerPromise = importViaNativePickerIfAvailable(epochDeps, {
        activeFolder: null,
        selectedPath: null,
        selectedPaths: new Set(),
        windowId: "w-epoch",
    });
    currentEpoch = 2;
    resolvePicker(["/external/clip.mp4"]);
    assert.equal(await pickerPromise, true);
    assert.equal(
        importedDuringStaleEpoch,
        0,
        "vault switch while native picker is open must abort before importing"
    );

    // 3. pasteIntoGallery synchronizes pane.selectedPaths alongside pane.selectedPath.
    const pastePane = {
        activeFolder: "assets/dest",
        selectedPath: "assets/old-a.png",
        selectedPaths: new Set(["assets/old-a.png", "assets/old-b.png"]),
        windowId: "w-paste",
    };
    const pasteNotifications = [];
    const pasteResult = await pasteIntoGallery(
        {
            dimensionsByPath: new Map(),
            filesApi: {
                async copyVaultFile(_source, targetPath) {
                    return { relativePath: targetPath };
                },
            },
            getAllVaultPaths: () => new Set(["assets/src/hero.png"]),
            getPreferences: () => ({ importFolder: "assets/images" }),
            isDisposed: () => false,
            isPaneOpen: () => true,
            onOpenVaultImage() {},
            onStateChanged() {},
            async refreshVaultImages() {},
            shell: {
                getVaultEpoch: () => 1,
                notify(message, tone) {
                    pasteNotifications.push({ message, tone });
                },
            },
            syncWindowView() {},
        },
        pastePane,
        {
            dataByType: {
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "assets/src/hero.png" }],
                },
            },
            effect: "copy",
            id: "clip-paste-sync",
            types: ["stratomicon/vault-files"],
        }
    );
    assert.equal(pasteResult.accepted, true);
    assert.equal(pastePane.selectedPath, "assets/dest/hero.png");
    assert.deepEqual([...pastePane.selectedPaths], ["assets/dest/hero.png"]);
    assert.equal(pasteNotifications.length, 1);

    // 4. runBatchMediaMutationAction surfaces clear error notifications when every item fails.
    const batchNotifications = [];
    const batchEntries = [
        makeImageEntry("assets/fail-1.png"),
        makeImageEntry("assets/fail-2.png"),
    ];
    const batchDeps = {
        dimensionsByPath: new Map(),
        filesApi: {
            async deleteVaultFile() {
                throw new Error("disk locked");
            },
            async moveVaultFile() {
                throw new Error("destination denied");
            },
        },
        getAllVaultPaths: () => new Set(["assets/fail-1.png", "assets/fail-2.png"]),
        getPreferences: () => ({ importFolder: "assets/images" }),
        isDisposed: () => false,
        isPaneOpen: () => true,
        onOpenVaultImage() {},
        onStateChanged() {},
        async refreshVaultImages() {},
        shell: {
            getVaultEpoch: () => 1,
            notify(message, tone) {
                batchNotifications.push({ message, tone });
            },
            showConfirm: async () => true,
            showPrompt: async () => "archive",
        },
        syncWindowView() {},
    };
    const batchPane = {
        activeFolder: null,
        selectedPath: "assets/fail-1.png",
        selectedPaths: new Set(["assets/fail-1.png", "assets/fail-2.png"]),
        windowId: "w-batch-fail",
    };
    await runBatchMediaMutationAction(batchDeps, batchPane, "move", batchEntries);
    await runBatchMediaMutationAction(batchDeps, batchPane, "delete", batchEntries);
    assert.equal(batchNotifications.length, 2);
    assert.equal(batchNotifications[0].tone, "error");
    assert.equal(batchNotifications[0].message.includes("move 2 items"), true);
    assert.equal(batchNotifications[1].tone, "error");
    assert.equal(batchNotifications[1].message.includes("delete 2 items"), true);
});

test("app-gallery right-click marks cards, preserves multi-selection, opens single/multi/surface context menus, and registers contextual actions", async (t) => {
    const entries = [
        makeImageEntry("assets/alpha.png", 2048, 3000),
        {
            createdAtMs: 2000,
            entityDirective: null,
            entityId: null,
            fileName: "beta.mp4",
            isHidden: false,
            isNom: false,
            isSidecar: false,
            mimeType: "video/mp4",
            modifiedAtMs: 2000,
            relativePath: "clips/beta.mp4",
            sizeBytes: 120_000,
        },
        makeImageEntry("assets/gamma.png", 4096, 1000),
    ];
    const harness = createFakeGalleryShellHarness(entries);
    harness.context.ui = STRATOMICON_UI;
    harness.context.files.setVaultFileTags = async (relativePath, tags) => ({
        relativePath,
        sidecarPath: null,
        source: "embedded",
        tags: [...tags],
    });
    harness.context.files.batchUpdateVaultFileTags = async (paths, addTags) => ({
        failed: [],
        updated: paths.map((relativePath) => ({
            relativePath,
            sidecarPath: null,
            source: "embedded",
            tags: [...addTags],
        })),
    });

    const activation = await activateAppGallery(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    assert.equal(
        harness.registeredActions.has("app-gallery:media-delete"),
        true,
        "activate() must register app-gallery contextual actions"
    );
    assert.equal(
        harness.registeredActions.has("app-gallery:batch-delete"),
        true,
        "activate() must register batch delete contextual action"
    );

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    const unmount = harness.getRegisteredWindowType().mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-context-menu",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    const findMenuItem = (items, label) =>
        items.find((entry) => entry && entry.type !== "separator" && entry.label === label) ?? null;

    // 1. Right-click on unselected image marks it and opens single-item context menu.
    const alphaCard = container.querySelector('[data-relative-path="assets/alpha.png"]');
    assert.equal(alphaCard !== null, true);
    let prevented = false;
    alphaCard.dispatchEvent({
        clientX: 120,
        clientY: 160,
        preventDefault() {
            prevented = true;
        },
        target: alphaCard,
        type: "contextmenu",
    });
    assert.equal(prevented, true, "contextmenu on card must prevent default browser menu");
    assert.equal(
        alphaCard.classList.contains("is-selected"),
        true,
        "right-clicking an unselected card must mark it selected"
    );
    const alphaBadge = alphaCard.querySelector('[data-action="toggle-select-card"]');
    assert.equal(alphaBadge?.getAttribute("aria-pressed"), "true");
    assert.equal(
        winShell.drawers.get("details").container.textContent.includes("alpha.png"),
        true,
        "right-clicking a card must sync the Details drawer to that item"
    );
    assert.equal(harness.openedContextMenus.length, 1);
    const singleMenu = harness.openedContextMenus[0];
    assert.equal(singleMenu.clientX, 120);
    assert.equal(singleMenu.clientY, 160);
    assert.equal(singleMenu.context?.kind, "app-gallery:media");
    assert.equal(singleMenu.items.length <= 16, true, "single menu must fit 16-item top-level budget");

    const openItem = findMenuItem(singleMenu.items, "Open");
    const copyAsSubmenu = findMenuItem(singleMenu.items, "Copy as");
    const systemSubmenu = findMenuItem(singleMenu.items, "System");
    const editTagsItem = findMenuItem(singleMenu.items, "Edit tags...");
    const deleteItem = findMenuItem(singleMenu.items, "Delete");
    const pasteItem = findMenuItem(singleMenu.items, "Paste");
    assert.equal(openItem !== null, true);
    assert.equal(Array.isArray(copyAsSubmenu?.children), true);
    assert.equal(Array.isArray(systemSubmenu?.children), true);
    assert.equal(editTagsItem !== null, true);
    assert.equal(deleteItem?.danger, true);
    assert.equal(pasteItem?.disabled, true);

    openItem.onSelect();
    assert.equal(harness.openedVaultFiles.length, 1);
    assert.equal(harness.openedVaultFiles[0].relativePath, "assets/alpha.png");

    findMenuItem(copyAsSubmenu.children, "Copy path").onSelect();
    findMenuItem(copyAsSubmenu.children, "Copy .nom image block").onSelect();
    await flushMicrotasks();
    assert.equal(harness.copiedTexts[0], "assets/alpha.png");
    assert.equal(harness.copiedTexts[1].includes("app-media::image"), true);

    editTagsItem.onSelect();
    assert.equal(
        winShell.drawerCalls.some((call) => call.action === "open" && call.side === "right" && call.open === true),
        true
    );

    // 2. Right-click on unselected video replaces selection and offers video block copy.
    const betaCard = container.querySelector('[data-relative-path="clips/beta.mp4"]');
    betaCard.dispatchEvent({
        clientX: 200,
        clientY: 220,
        preventDefault() {},
        target: betaCard,
        type: "contextmenu",
    });
    assert.equal(betaCard.classList.contains("is-selected"), true);
    assert.equal(alphaCard.classList.contains("is-selected"), false);
    const videoMenu = harness.openedContextMenus[1];
    const videoCopyAs = findMenuItem(videoMenu.items, "Copy as");
    const videoBlockItem = findMenuItem(videoCopyAs.children, "Copy .nom video block");
    assert.equal(videoBlockItem !== null, true);
    videoBlockItem.onSelect();
    await flushMicrotasks();
    assert.equal(harness.copiedTexts.some((text) => text.includes("app-media::video")), true);

    // 3. Multi-select (alpha + beta): right-click inside preserves multi-select and opens batch menu.
    alphaCard.dispatchEvent({
        ctrlKey: true,
        target: alphaCard,
        type: "click",
    });
    assert.equal(alphaCard.classList.contains("is-selected"), true);
    assert.equal(betaCard.classList.contains("is-selected"), true);
    betaCard.dispatchEvent({
        clientX: 240,
        clientY: 260,
        preventDefault() {},
        target: betaCard,
        type: "contextmenu",
    });
    assert.equal(alphaCard.classList.contains("is-selected"), true, "multi-selection must stay intact");
    assert.equal(betaCard.classList.contains("is-selected"), true, "right-clicked card stays selected");
    const multiMenu = harness.openedContextMenus[2];
    assert.equal(multiMenu.items.length <= 16, true, "multi menu must fit 16-item top-level budget");
    const copyPathsItem = findMenuItem(multiMenu.items, "Copy 2 paths");
    const batchDeleteMenuItem = findMenuItem(multiMenu.items, "Delete 2 items");
    assert.equal(copyPathsItem !== null, true);
    assert.equal(batchDeleteMenuItem?.danger, true);
    copyPathsItem.onSelect();
    await flushMicrotasks();
    assert.equal(harness.copiedTexts.at(-1), "assets/alpha.png\nclips/beta.mp4");

    // 4. Right-click on a card outside the multi-selection collapses selection to that card.
    const gammaCard = container.querySelector('[data-relative-path="assets/gamma.png"]');
    gammaCard.dispatchEvent({
        clientX: 300,
        clientY: 260,
        preventDefault() {},
        target: gammaCard,
        type: "contextmenu",
    });
    assert.equal(gammaCard.classList.contains("is-selected"), true);
    assert.equal(alphaCard.classList.contains("is-selected"), false);
    assert.equal(betaCard.classList.contains("is-selected"), false);
    assert.equal(findMenuItem(harness.openedContextMenus[3].items, "Delete") !== null, true);

    // 5. Right-click on empty gallery surface opens surface menu (Sort by, Thumbnail size, toggles).
    const scrollSurface = container.querySelector(".app-gallery-scroll");
    scrollSurface.dispatchEvent({
        clientX: 40,
        clientY: 45,
        preventDefault() {},
        target: scrollSurface,
        type: "contextmenu",
    });
    const surfaceMenu = harness.openedContextMenus[4];
    assert.equal(surfaceMenu.context?.kind, "app-gallery:surface");
    const sortSubmenu = findMenuItem(surfaceMenu.items, "Sort by");
    const sizeSubmenu = findMenuItem(surfaceMenu.items, "Thumbnail size");
    const cardInfoToggle = findMenuItem(surfaceMenu.items, "Show card info");
    assert.equal(Array.isArray(sortSubmenu?.children), true);
    assert.equal(Array.isArray(sizeSubmenu?.children), true);
    assert.equal(cardInfoToggle?.checked, true);
    findMenuItem(sizeSubmenu.children, "Large").onSelect();
    assert.equal(container.querySelector(".app-gallery-grid")?.getAttribute("data-grid-size"), "large");

    // 6. Editable targets and open modals ignore gallery contextmenu.
    const countBeforeGuard = harness.openedContextMenus.length;
    const inlineInput = harness.doc.createElement("input");
    container.appendChild(inlineInput);
    let editablePrevented = false;
    inlineInput.dispatchEvent({
        clientX: 10,
        clientY: 10,
        preventDefault() {
            editablePrevented = true;
        },
        target: inlineInput,
        type: "contextmenu",
    });
    assert.equal(editablePrevented, false);
    assert.equal(harness.openedContextMenus.length, countBeforeGuard);

    harness.setModalOpen(true);
    gammaCard.dispatchEvent({
        clientX: 10,
        clientY: 10,
        preventDefault() {},
        target: gammaCard,
        type: "contextmenu",
    });
    assert.equal(harness.openedContextMenus.length, countBeforeGuard);
    harness.setModalOpen(false);

    // 7. Every emitted actionId is registered, and stale vaultEpoch guards cancel delayed menu callbacks.
    const collectActionIds = (items) => {
        const ids = [];
        for (const item of items) {
            if (!item || item.type === "separator") {
                continue;
            }
            if (typeof item.actionId === "string") {
                ids.push(item.actionId);
            }
            if (Array.isArray(item.children)) {
                ids.push(...collectActionIds(item.children));
            }
        }
        return ids;
    };
    for (const openedMenu of harness.openedContextMenus) {
        for (const actionId of collectActionIds(openedMenu.items)) {
            assert.equal(
                harness.registeredActions.has(actionId),
                true,
                `emitted context menu actionId ${actionId} must be registered`
            );
        }
    }
    const opensBeforeEpochBump = harness.openedVaultFiles.length;
    harness.setVaultEpoch(99);
    openItem.onSelect();
    assert.equal(
        harness.openedVaultFiles.length,
        opensBeforeEpochBump,
        "stale context menu callbacks must no-op after vaultEpoch changes"
    );

    // 8. Dispose removes all registered contextual actions.
    activation.dispose();
    assert.equal(harness.registeredActions.size, 0);
});

test("app-gallery supports single and multi-select delete via toolbar, right-click, batch bar, and keyboard with single-flight guard, anchor cleanup, and redacted logging", async (t) => {
    const entries = [
        makeImageEntry("assets/one.png", 1024, 1000),
        makeImageEntry("assets/two.png", 2048, 2000),
        makeImageEntry("assets/three.png", 3072, 3000),
        makeImageEntry("assets/four.png", 4096, 4000),
    ];
    const harness = createFakeGalleryShellHarness(entries);
    harness.context.ui = STRATOMICON_UI;
    const logEvents = [];
    harness.context.log = {
        debug(event, fields) {
            logEvents.push({ event, fields, level: "debug" });
        },
        error(event, fields) {
            logEvents.push({ event, fields, level: "error" });
        },
        info(event, fields) {
            logEvents.push({ event, fields, level: "info" });
        },
        warn(event, fields) {
            logEvents.push({ event, fields, level: "warn" });
        },
    };

    const activation = await activateAppGallery(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    const unmount = harness.getRegisteredWindowType().mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-delete",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    const toolbarDeleteBtn = container.querySelector('[data-action="delete-selected"]');
    assert.equal(toolbarDeleteBtn !== null, true, "toolbar must expose contextual Delete button");
    assert.equal(toolbarDeleteBtn.disabled, true, "toolbar Delete must be disabled with no selection");

    // 1. Single selection enables toolbar Delete; cancel keeps item intact.
    const cardOne = container.querySelector('[data-relative-path="assets/one.png"]');
    cardOne.click();
    assert.equal(toolbarDeleteBtn.disabled, false);
    assert.equal(toolbarDeleteBtn.textContent, "Delete");
    harness.setConfirmReply(false);
    toolbarDeleteBtn.click();
    await flushMicrotasks();
    assert.equal(harness.vaultFiles.length, 4, "cancelled delete must keep file");

    // 2. Confirm single delete via toolbar removes item, disables button, and logs redacted info.
    harness.setConfirmReply(true);
    toolbarDeleteBtn.click();
    await flushMicrotasks();
    assert.equal(
        harness.vaultFiles.some((entry) => entry.relativePath === "assets/one.png"),
        false
    );
    assert.equal(toolbarDeleteBtn.disabled, true, "toolbar Delete must disable after deleting sole item");
    const deleteLog = logEvents.find((entry) => entry.event === "gallery.file_deleted");
    assert.equal(deleteLog !== undefined, true, "successful delete must emit diagnostic log");
    assert.equal(
        JSON.stringify(deleteLog.fields ?? {}).includes("one.png"),
        false,
        "diagnostic log must redact raw vault file names and paths"
    );

    // 3. Single-flight guard prevents duplicate confirm dialogs on rapid double-click.
    const cardTwo = container.querySelector('[data-relative-path="assets/two.png"]');
    cardTwo.click();
    let confirmCount = 0;
    /** @type {(value: boolean) => void} */
    let resolveConfirm = () => {};
    harness.setConfirmReply(() => {
        confirmCount += 1;
        return new Promise((resolve) => {
            resolveConfirm = resolve;
        });
    });
    toolbarDeleteBtn.click();
    toolbarDeleteBtn.click();
    assert.equal(confirmCount, 1, "in-flight delete must block re-entrant confirmation dialogs");
    resolveConfirm(false);
    await flushMicrotasks();

    // 4. Multi-select shows "Delete (2)" in toolbar and deletes both via right-click menu.
    const cardThree = container.querySelector('[data-relative-path="assets/three.png"]');
    cardThree.dispatchEvent({ ctrlKey: true, target: cardThree, type: "click" });
    assert.equal(toolbarDeleteBtn.disabled, false);
    assert.equal(toolbarDeleteBtn.textContent, "Delete (2)");

    harness.setConfirmReply(true);
    cardThree.dispatchEvent({
        clientX: 140,
        clientY: 180,
        preventDefault() {},
        target: cardThree,
        type: "contextmenu",
    });
    const batchMenu = harness.openedContextMenus.at(-1);
    const deleteTwoItem = batchMenu.items.find(
        (entry) => entry && entry.type !== "separator" && entry.label === "Delete 2 items"
    );
    assert.equal(deleteTwoItem !== null && deleteTwoItem !== undefined, true);
    deleteTwoItem.onSelect();
    await flushMicrotasks();
    assert.equal(harness.vaultFiles.length, 1);
    assert.equal(harness.vaultFiles[0].relativePath, "assets/four.png");
    assert.equal(toolbarDeleteBtn.disabled, true);

    // 5. Escape on single selection clears selection and disables toolbar Delete.
    const cardFour = container.querySelector('[data-relative-path="assets/four.png"]');
    cardFour.click();
    assert.equal(cardFour.classList.contains("is-selected"), true);
    assert.equal(toolbarDeleteBtn.disabled, false);
    container.dispatchEvent({
        key: "Escape",
        preventDefault() {},
        target: container,
        type: "keydown",
    });
    assert.equal(cardFour.classList.contains("is-selected"), false);
    assert.equal(toolbarDeleteBtn.disabled, true);
});

test("app-gallery opens file_handling settings, mounts createToggle directly, caps primary CTAs, cleans remounts, clears filteredCache on trim, sanitizes warn logs, and emits trace spans", async (t) => {
    const openedSettingsTargets = [];
    const traceEvents = [];
    const warnEvents = [];
    const harness = createFakeGalleryShellHarness([
        makeImageEntry("assets/one.png", 1024, 1000),
        makeImageEntry("assets/two.png", 2048, 2000),
    ]);
    harness.context.ui = STRATOMICON_UI;
    harness.context.shell.openSettings = (sectionId) => {
        openedSettingsTargets.push(sectionId);
    };
    harness.context.log = {
        debug: async () => ({ recorded: false }),
        error: async () => ({ recorded: false }),
        info: async () => ({ recorded: false }),
        trace: async (event, fields = {}) => {
            traceEvents.push({ event, fields });
            return { recorded: true };
        },
        warn: async (event, fields = {}, message = null) => {
            warnEvents.push({ event, fields, message });
            return { recorded: true };
        },
    };
    harness.context.files.batchUpdateVaultFileTags = async (paths, addTags) => ({
        failed: [],
        updated: paths.map((relativePath) => ({
            relativePath,
            sidecarPath: `${relativePath}.xmp`,
            source: "sidecar",
            tags: [...addTags],
        })),
    });

    const activation = await activateAppGallery(harness.context);
    t.after(() => {
        activation.dispose();
        disposePluginRuntime();
    });

    // 1. Settings -> Gallery "Open Vault & storage" targets "vault_storage"
    //    and mounts createToggle().root directly without hidden-label wrappers.
    const settingsContainer = harness.doc.createElement("div");
    const unmountSettings = harness.getRegisteredSettings().mount(settingsContainer);
    t.after(() => unmountSettings());
    const openFileHandlingBtn = settingsContainer.querySelector(
        '[data-action="open-file-handling-settings"]'
    );
    assert.equal(openFileHandlingBtn !== null, true);
    openFileHandlingBtn.dispatchEvent({ type: "click" });
    assert.deepEqual(openedSettingsTargets, ["vault_storage"]);

    const toggleRows = settingsContainer.querySelectorAll(".skit-toggle-row");
    assert.equal(toggleRows.length, 2, "both gallery toggles must mount createToggle().root directly");
    for (const toggleRow of toggleRows) {
        assert.equal(
            toggleRow.closest(".skit-field") === null,
            true,
            "toggle root must not be wrapped inside a hidden-label createField wrapper"
        );
    }

    // 2. Preference write failure logs sanitized error code, never raw error.message path/secret.
    const originalSet = harness.context.settings.set;
    harness.context.settings.set = async () => {
        const failure = new Error("Failed writing /home/alice/secret/settings.json");
        /** @type {any} */ (failure).code = "io_write_failed";
        throw failure;
    };
    const showCardInfoSwitch = settingsContainer.querySelector("#settings-gallery-show-card-info");
    showCardInfoSwitch.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    harness.context.settings.set = originalSet;
    const prefWarn = warnEvents.find((entry) => entry.event === "gallery.preference_save_failed");
    assert.equal(prefWarn !== undefined, true);
    assert.equal(prefWarn.fields.code, "io_write_failed");
    assert.equal(
        JSON.stringify(prefWarn.fields).includes("/home/alice/secret"),
        false,
        "preference save warning must never log raw error.message"
    );

    // 3. Max-1-primary-CTA enforcement + remount overwrite cleanup + trace spans + trimPluginMemory.
    const firstContainer = harness.doc.createElement("div");
    const firstWinShell = harness.createWindowShell();
    harness.getRegisteredWindowType().mount({
        container: firstContainer,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-reused",
        windowShell: firstWinShell.api,
    });
    await flushMicrotasks();
    assert.equal(
        traceEvents.some(
            (entry) =>
                entry.event === "gallery.refresh" &&
                typeof entry.fields.duration_ms === "number" &&
                entry.fields.item_count === 2
        ),
        true,
        "refreshVaultImages must emit gallery.refresh trace span with duration_ms and item_count"
    );

    // Remounting same windowId cleans up the previous pane cleanly.
    const secondContainer = harness.doc.createElement("div");
    const secondWinShell = harness.createWindowShell();
    const unmountSecond = harness.getRegisteredWindowType().mount({
        container: secondContainer,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-reused",
        windowShell: secondWinShell.api,
    });
    t.after(() => unmountSecond());
    await flushMicrotasks();
    assert.equal(
        firstWinShell.meta.headerActions.length,
        0,
        "remounting same windowId must dispose previous pane and clear its header actions"
    );

    // Select both cards -> batch bar opens, max 1 primary CTA across entire surface.
    const cardOne = secondContainer.querySelector('[data-relative-path="assets/one.png"]');
    const cardTwo = secondContainer.querySelector('[data-relative-path="assets/two.png"]');
    cardOne.click();
    cardTwo.dispatchEvent({ ctrlKey: true, target: cardTwo, type: "click" });
    const primaryButtons = secondContainer.querySelectorAll(".skit-btn-primary, .btn-primary");
    assert.equal(primaryButtons.length, 1, "gallery surface must have at most 1 primary CTA");

    // Batch tagging emits gallery.batch_tag trace span with duration_ms and item_count.
    const detailsDrawer = secondWinShell.drawers.get("details").container;
    const batchTagInput = detailsDrawer.querySelector('[data-action="batch-tag-input"]');
    const batchAddBtn = detailsDrawer.querySelector('[data-action="batch-add-tags"]');
    assert.equal(batchTagInput !== null && batchAddBtn !== null, true);
    batchTagInput.value = "architecture";
    batchAddBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        traceEvents.some(
            (entry) =>
                entry.event === "gallery.batch_tag" &&
                typeof entry.fields.duration_ms === "number" &&
                entry.fields.item_count === 2
        ),
        true,
        "batch tagging must emit gallery.batch_tag trace span with duration_ms and item_count"
    );

    // trimPluginMemory runs cleanly without throwing.
    trimPluginMemory();
});

test("app-gallery recognizes .wmv videos across extension, MIME, and reverse-MIME lookup tables", () => {
    assert.equal(VIDEO_EXTENSIONS.has(".wmv"), true);
    assert.equal(VIDEO_MIME_BY_EXTENSION[".wmv"], "video/x-ms-wmv");
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/x-ms-wmv"], ".wmv");
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/x-ms-asf"], ".wmv");
    assert.equal(isVideoRelativePath("clips/legacy.wmv"), true);
    assert.equal(isVideoRelativePath("clips/LEGACY.WMV"), true);
});

test("app-gallery recognizes .mpg, .mpeg, .avi, .mov, .3gp, and .rm videos and keeps MPG and MPEG badges split", () => {
    const cases = [
        [".mpg", "video/mpeg", "MPG"],
        [".mpeg", "video/mpeg", "MPEG"],
        [".avi", "video/x-msvideo", "AVI"],
        [".mov", "video/quicktime", "MOV"],
        [".3gp", "video/3gpp", "3GP"],
        [".rm", "application/vnd.rn-realmedia", "RM"],
    ];
    for (const [ext, mime, badge] of cases) {
        assert.equal(VIDEO_EXTENSIONS.has(ext), true, `expected ${ext} in VIDEO_EXTENSIONS`);
        assert.equal(VIDEO_MIME_BY_EXTENSION[ext], mime, `expected MIME for ${ext}`);
        assert.equal(isVideoRelativePath(`clips/sample${ext}`), true);
        assert.equal(isVideoRelativePath(`clips/SAMPLE${ext.toUpperCase()}`), true);
        assert.equal(getMediaFormatBadge(`clips/sample${ext}`), badge);
        assert.equal(getMediaKind(`clips/sample${ext}`, mime), "video");
    }
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/mpeg"], ".mpg");
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/x-msvideo"], ".avi");
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/vnd.avi"], ".avi");
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/3gpp"], ".3gp");
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/3gp"], ".3gp");
    assert.equal(EXTENSION_BY_VIDEO_MIME["application/vnd.rn-realmedia"], ".rm");
    assert.equal(EXTENSION_BY_VIDEO_MIME["video/vnd.rn-realvideo"], ".rm");
    assert.equal(getMediaKind("clips/unknown", "application/vnd.rn-realmedia"), "video");
});

test("app-gallery renders bounded direct sandboxed SVG previews, enforces magic-byte Blob fallback, and shows neutral placeholders for oversized SVG and unsupported formats", async (t) => {
    const validSvgText =
        '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"></svg>';
    const validSvgBase64 = encodeUint8ArrayToBase64(new TextEncoder().encode(validSvgText));
    const disguisedHtmlBase64 = encodeUint8ArrayToBase64(
        new TextEncoder().encode("<!doctype html><html><script>alert(1)</script></html>")
    );
    const entries = [
        makeImageEntry("diagrams/layer_architecture.svg", 1024, 3000),
        makeImageEntry("diagrams/UPPERCASE.SVG", 2048, 3100),
        makeImageEntry("diagrams/disguised.svg", 512, 3200),
        makeImageEntry("diagrams/oversized.svg", 5 * 1024 * 1024, 3300),
        makeImageEntry("assets/unsupported.avif", 4096, 3400),
        makeImageEntry("assets/broken.png", 4096, 3500),
    ];
    const harness = createFakeGalleryShellHarness(entries);
    harness.context.ui = STRATOMICON_UI;
    const warnLogs = [];
    harness.context.log = {
        warn(event, fields, message) {
            warnLogs.push({ event, fields, message });
        },
    };

    const createdBlobUrls = [];
    const revokedBlobUrls = [];
    let blobSeq = 0;
    harness.context.globalObject.URL = {
        createObjectURL(blob) {
            blobSeq += 1;
            const url = `blob:gallery-svg-${blobSeq}`;
            createdBlobUrls.push({ type: blob.type, url });
            return url;
        },
        revokeObjectURL(url) {
            revokedBlobUrls.push(url);
        },
    };
    harness.context.transport.readVaultFileBase64 = async (relativePath) => {
        if (relativePath === "diagrams/disguised.svg") {
            return {
                bytesBase64: disguisedHtmlBase64,
                mimeType: "image/svg+xml",
                relativePath,
                sizeBytes: 64,
            };
        }
        return {
            bytesBase64: validSvgBase64,
            mimeType: "image/svg+xml",
            relativePath,
            sizeBytes: validSvgText.length,
        };
    };
    harness.context.files.createMediaUrlPool = (poolOptions = {}) =>
        createPluginMediaUrlPool({
            globalObject: harness.context.globalObject,
            poolOptions,
            readVaultFileBase64: (relativePath) =>
                harness.context.transport.readVaultFileBase64(relativePath),
            resolveVaultFileUrl: (relativePath) =>
                harness.context.transport.resolveVaultFileUrl(relativePath),
        });

    const requestedThumbPaths = [];
    const origThumbRequest = harness.context.thumbnails.request;
    harness.context.thumbnails.request = async (reqOptions) => {
        const relPath = String(reqOptions?.target?.relativePath ?? "");
        requestedThumbPaths.push(relPath);
        if (relPath === "assets/unsupported.avif") {
            return {
                animated: false,
                mimeType: "image/avif",
                status: "unsupported",
            };
        }
        if (relPath === "assets/broken.png") {
            const error = new Error("OS thumbnailer failed.");
            error.code = "thumbnail_os_backend_failed";
            throw error;
        }
        return origThumbRequest(reqOptions);
    };

    const handle = await activateAppGallery(harness.context);
    t.after(() => {
        handle.dispose();
        disposePluginRuntime();
    });

    const container = harness.doc.createElement("div");
    harness.doc.body.appendChild(container);
    const winShell = harness.createWindowShell();
    const unmount = harness.getRegisteredWindowType().mount({
        container,
        launchParams: null,
        restoredState: null,
        windowId: "win-gallery-svg-preview",
        windowShell: winShell.api,
    });
    t.after(() => unmount());
    await flushMicrotasks();

    const scrollContainer = container.querySelector(".app-gallery-scroll");
    if (scrollContainer !== null) {
        scrollContainer.clientWidth = 800;
        scrollContainer.clientHeight = 800;
        scrollContainer.dispatchEvent({ type: "scroll" });
        await flushMicrotasks();
    }

    // 1. Bounded .svg (lowercase and uppercase) loads direct sandboxed URL without hitting context.thumbnails or painting red error.
    assert.equal(
        requestedThumbPaths.some((path) => path.toLowerCase().endsWith(".svg")),
        false,
        "SVG cards must not hit OS thumbnail service"
    );
    const svgCard = container.querySelector('[data-relative-path="diagrams/layer_architecture.svg"]');
    assert.equal(svgCard !== null, true);
    const svgImg = svgCard.querySelector("img.app-gallery-card-img");
    assert.equal(svgImg !== null, true);
    assert.equal(
        svgImg.src,
        "stratomicon-plugin://localhost/vault/diagrams/layer_architecture.svg"
    );
    assert.equal(svgImg.getAttribute("data-thumbnail-provider"), "direct:svg");
    assert.equal(svgImg.getAttribute("data-thumbnail-state"), "ready");
    assert.equal(svgCard.getAttribute("data-thumbnail-error"), null);
    assert.equal(svgCard.getAttribute("data-thumbnail-unsupported"), null);

    const upperSvgCard = container.querySelector('[data-relative-path="diagrams/UPPERCASE.SVG"]');
    assert.equal(upperSvgCard !== null, true);
    const upperSvgImg = upperSvgCard.querySelector("img.app-gallery-card-img");
    assert.equal(
        upperSvgImg?.src,
        "stratomicon-plugin://localhost/vault/diagrams/UPPERCASE.SVG"
    );
    assert.equal(upperSvgImg?.getAttribute("data-thumbnail-provider"), "direct:svg");

    // 2. Direct-URL error on a valid .svg falls back once to validated image/svg+xml Blob URL.
    svgImg.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(createdBlobUrls.length, 1);
    assert.equal(createdBlobUrls[0].type, "image/svg+xml");
    assert.equal(svgImg.src, createdBlobUrls[0].url);
    assert.equal(svgCard.getAttribute("data-thumbnail-error"), null);

    // 3. Direct-URL error on disguised HTML renamed .svg blocks image/svg+xml Blob creation and reports error.
    const disguisedCard = container.querySelector('[data-relative-path="diagrams/disguised.svg"]');
    const disguisedImg = disguisedCard?.querySelector("img.app-gallery-card-img");
    assert.equal(disguisedImg !== null && disguisedImg !== undefined, true);
    disguisedImg.dispatchEvent({ type: "error" });
    await flushMicrotasks();
    assert.equal(
        createdBlobUrls.length,
        1,
        "disguised HTML payload must never mint an image/svg+xml Blob URL"
    );
    assert.equal(
        disguisedCard.getAttribute("data-thumbnail-error") !== null,
        true,
        "invalid SVG payload must surface an explicit thumbnail error"
    );
    assert.equal(disguisedImg.getAttribute("src"), null);
    assert.equal(
        warnLogs.some(
            (entry) =>
                entry.event === "gallery.svg_preview_blocked" &&
                entry.fields?.reason === "invalid_svg_payload"
        ),
        true,
        "blocking disguised HTML-as-SVG payload must emit sanitized gallery.svg_preview_blocked warning"
    );

    // 4. Oversized .svg (> 4 MiB) skips direct SVG rendering and shows neutral monochrome placeholder (never red error).
    const oversizedCard = container.querySelector('[data-relative-path="diagrams/oversized.svg"]');
    assert.equal(oversizedCard !== null, true);
    const oversizedImg = oversizedCard.querySelector("img.app-gallery-card-img");
    const oversizedPoster = oversizedCard.querySelector("[data-unsupported-poster]");
    assert.equal(oversizedImg?.getAttribute("src"), null);
    assert.equal(oversizedImg?.hidden, true);
    assert.equal(oversizedPoster !== null && oversizedPoster.hidden === false, true);
    assert.equal(oversizedCard.getAttribute("data-thumbnail-unsupported"), "true");
    assert.equal(oversizedCard.getAttribute("data-thumbnail-error"), null);

    // 5. Unsupported non-video raster format shows neutral monochrome placeholder with format label (never red error).
    const avifCard = container.querySelector('[data-relative-path="assets/unsupported.avif"]');
    assert.equal(avifCard !== null, true);
    const avifImg = avifCard.querySelector("img.app-gallery-card-img");
    const avifPoster = avifCard.querySelector("[data-unsupported-poster]");
    assert.equal(avifImg?.hidden, true);
    assert.equal(avifPoster !== null && avifPoster.hidden === false, true);
    assert.equal(avifPoster.textContent.includes("AVIF"), true);
    assert.equal(avifCard.getAttribute("data-thumbnail-unsupported"), "true");
    assert.equal(avifCard.getAttribute("data-thumbnail-error"), null);

    // 6. Real operational thumbnail error still sets data-thumbnail-error and does not show unsupported placeholder.
    const brokenCard = container.querySelector('[data-relative-path="assets/broken.png"]');
    assert.equal(brokenCard !== null, true);
    assert.equal(brokenCard.getAttribute("data-thumbnail-error"), "thumbnail_os_backend_failed");
    assert.equal(brokenCard.getAttribute("data-thumbnail-unsupported"), null);

    // 7. trimPluginMemory clears SVG src and revokes owned Blob URLs cleanly.
    trimPluginMemory();
    assert.equal(svgImg.getAttribute("src"), null);
    assert.equal(revokedBlobUrls.includes(createdBlobUrls[0].url), true);

    // 8. Standalone loader blocks unsafe remote or javascript: direct URLs for .svg and logs sanitized warning.
    const unsafeImg = harness.doc.createElement("img");
    let blockedErrorCode = null;
    const unsafeLoader = createManagedGalleryLoader({
        globalObject: harness.context.globalObject,
        imageElement: unsafeImg,
        log: harness.context.log,
        onError: (_message, code) => {
            blockedErrorCode = code;
        },
        transport: {
            resolveVaultFileUrl: () => "https://evil.example/payload.svg",
        },
    });
    t.after(() => unsafeLoader.dispose());
    unsafeLoader.load("diagrams/evil.svg", { cacheBustToken: 7, sizeBytes: 128 });
    await flushMicrotasks();
    assert.equal(unsafeImg.getAttribute("src"), null);
    assert.equal(blockedErrorCode, "unsafe_media_url");
    assert.equal(
        warnLogs.some(
            (entry) =>
                entry.event === "gallery.svg_preview_blocked" &&
                entry.fields?.reason === "unsafe_media_url" &&
                !JSON.stringify(entry).includes("evil.example")
        ),
        true,
        "blocking unsafe SVG URL must log redacted gallery.svg_preview_blocked warning"
    );
});


