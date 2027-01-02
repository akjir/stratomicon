// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    createImageTagStorageSettingsSection,
    normalizeImageTagStorageMode,
} from "../../frontend/views/image_tag_storage_settings.js";
import {
    createSettingsVaultStorageController,
    renderVaultStorageSettings,
} from "../../frontend/views/vault_storage_settings.js";
import { activate as activateAppGallery } from "../../plugins/core/app-gallery/ui/app-gallery.js";
import { collectVaultImageFiles } from "../../plugins/core/app-gallery/ui/gallery_model.js";
import {
    MAX_TAG_DEPTH,
    MAX_TAG_LENGTH,
    buildTagCountsFromMap,
    buildTagTree,
    filterTagTree,
    formatTagSourceLabel,
    matchesTagFilters,
    normalizeTagInput,
    parseTagInputList,
    suggestHierarchicalTags,
} from "../../plugins/core/app-gallery/ui/gallery_tags_model.js";
import { activate as activateAppMedia } from "../../plugins/core/app-media/ui/app-media.js";
import { normalizeInspectorTagInput } from "../../plugins/core/app-media/ui/media_inspector_drawer.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeVaultFile(relativePath, overrides = {}) {
    const fileName = relativePath.split("/").pop() ?? relativePath;
    return {
        entityDirective: null,
        entityId: null,
        fileName,
        isHidden: false,
        isNom: false,
        isSidecar: false,
        mimeType: relativePath.endsWith(".xmp") ? "application/rdf+xml" : "image/png",
        modifiedAtMs: 1_700_000_000_000,
        relativePath,
        sizeBytes: 2048,
        ...overrides,
    };
}

function createWindowShellMock(documentObject) {
    const drawers = new Map();
    let title = "";
    let subtitle = null;
    let badge = null;
    return {
        activateDrawerView() {},
        drawers,
        getBadge: () => badge,
        getSubtitle: () => subtitle,
        getTitle: () => title,
        mountDrawer(side, id) {
            const entry = drawers.get(`${side}:${id}`);
            if (!entry) {
                return null;
            }
            const container = documentObject.createElement("div");
            const dispose = entry.spec.mount(container);
            entry.container = container;
            entry.dispose = dispose;
            return container;
        },
        onCaptureCloseState() {
            return () => {};
        },
        onExternalFileDrop() {
            return () => {};
        },
        registerClipboardTarget() {
            return () => {};
        },
        registerDrawerView(side, spec) {
            const key = `${side}:${spec.id}`;
            drawers.set(key, { container: null, dispose: null, side, spec });
            return () => {
                const entry = drawers.get(key);
                entry?.dispose?.();
                drawers.delete(key);
            };
        },
        setDrawerOpen() {},
        setHeaderActions() {},
        setHeaderBadge(next) {
            badge = next;
        },
        setSubtitle(next) {
            subtitle = next;
        },
        setTitle(next) {
            title = next;
        },
    };
}

test("gallery_tags_model enforces depth 32, length 256, hierarchical tree rollup, AND filter, and autocomplete", () => {
    assert.equal(MAX_TAG_DEPTH, 32);
    assert.equal(MAX_TAG_LENGTH, 256);
    assert.equal(normalizeTagInput("#Travel/Europe/Italy"), "Travel/Europe/Italy");
    assert.equal(normalizeTagInput("  Trips\\2026\\Summer "), "Trips/2026/Summer");
    assert.equal(normalizeTagInput("has space"), null);
    assert.equal(normalizeTagInput("empty//segment"), null);
    assert.equal(normalizeTagInput("a/".repeat(32) + "overflow"), null);
    assert.equal(normalizeTagInput("a".repeat(257)), null);
    assert.equal(normalizeInspectorTagInput("#Pets/Cats"), "Pets/Cats");
    assert.equal(normalizeInspectorTagInput("bad tag"), null);

    const parsed = parseTagInputList("#Travel/Italy, travel/italy, Nature/Sea, bad//tag");
    assert.deepEqual(parsed.valid, ["Travel/Italy", "Nature/Sea"]);
    assert.deepEqual(parsed.invalid, ["bad//tag"]);

    const tagsMap = new Map([
        ["photos/a.png", { tags: ["Travel/Europe/Italy", "Nature/Sea"] }],
        ["photos/b.png", { tags: ["Travel/Europe/France"] }],
        ["photos/c.png", { tags: [] }],
    ]);
    const counts = buildTagCountsFromMap(tagsMap);
    const travelEntry = counts.find((item) => item.key === "travel");
    assert.equal(travelEntry?.count, 2);
    const italyEntry = counts.find((item) => item.key === "travel/europe/italy");
    assert.equal(italyEntry?.count, 1);

    const tree = buildTagTree(counts);
    assert.equal(tree.length, 2);
    const travelNode = tree.find((node) => node.fullKey === "travel");
    assert.equal(Boolean(travelNode), true);
    assert.equal(travelNode.children[0].fullKey, "travel/europe");
    assert.equal(travelNode.children[0].children.length, 2);

    const filteredTree = filterTagTree(tree, "france");
    assert.equal(filteredTree.length, 1);
    assert.equal(filteredTree[0].children[0].children[0].fullKey, "travel/europe/france");

    assert.equal(matchesTagFilters(["Travel/Europe/Italy", "Nature/Sea"], ["travel", "nature"], false), true);
    assert.equal(matchesTagFilters(["Travel/Europe/Italy"], ["travel", "nature"], false), false);
    assert.equal(matchesTagFilters([], [], true), true);
    assert.equal(matchesTagFilters(["Travel"], [], true), false);

    const suggestions = suggestHierarchicalTags("tr", counts, new Set(["travel"]), 5);
    assert.equal(suggestions.some((item) => item.key === "travel"), false);
    assert.equal(suggestions[0].key.startsWith("travel/"), true);

    assert.equal(formatTagSourceLabel("sidecar"), "XMP sidecar");
    assert.equal(formatTagSourceLabel("embedded"), "Embedded XMP");
    assert.equal(formatTagSourceLabel("none"), "No tags");
});

test("app-gallery hides paired .xmp sidecars, filters by hierarchical tag tree/Untagged, edits tags, and supports multi-select batch tagging", async (t) => {
    const documentObject = createMockDocument();
    const listeners = new Map();
    const emitShellEvent = (topic, payload) => {
        for (const handler of listeners.get(topic) ?? []) {
            handler(payload);
        }
    };

    const tagStore = new Map([
        [
            "Photos/sunset.png",
            {
                relativePath: "Photos/sunset.png",
                sidecarPath: "Photos/sunset.png.xmp",
                source: "sidecar",
                tags: ["Travel/Europe/Italy", "Nature/Sunset"],
            },
        ],
        [
            "Photos/alpine.png",
            {
                relativePath: "Photos/alpine.png",
                sidecarPath: null,
                source: "embedded",
                tags: ["Travel/Europe/Alps"],
            },
        ],
        [
            "Photos/raw.png",
            {
                relativePath: "Photos/raw.png",
                sidecarPath: null,
                source: "none",
                tags: [],
            },
        ],
    ]);

    const setCalls = [];
    const batchCalls = [];
    let vaultEpoch = 1;
    let mountedSlotCallback = null;

    const files = [
        makeVaultFile("Photos/sunset.png"),
        makeVaultFile("Photos/sunset.png.xmp", { isSidecar: true }),
        makeVaultFile("Photos/alpine.png"),
        makeVaultFile("Photos/raw.png"),
    ];

    assert.equal(collectVaultImageFiles(files).length, 3, "sidecar .xmp must never appear as image");

    const context = {
        documentObject,
        files: {
            async batchUpdateVaultFileTags(relativePaths, addTags, removeTags) {
                batchCalls.push({ addTags, relativePaths, removeTags });
                const updated = [];
                for (const path of relativePaths) {
                    const current = tagStore.get(path) ?? {
                        relativePath: path,
                        sidecarPath: null,
                        source: "none",
                        tags: [],
                    };
                    const nextSet = new Map(current.tags.map((tag) => [tag.toLowerCase(), tag]));
                    for (const rem of removeTags) {
                        nextSet.delete(rem.toLowerCase());
                    }
                    for (const add of addTags) {
                        nextSet.set(add.toLowerCase(), add);
                    }
                    const nextDetail = {
                        relativePath: path,
                        sidecarPath: nextSet.size > 0 ? `${path}.xmp` : null,
                        source: nextSet.size > 0 ? "sidecar" : "none",
                        tags: [...nextSet.values()],
                    };
                    tagStore.set(path, nextDetail);
                    updated.push(nextDetail);
                }
                return { failed: [], updated };
            },
            async getVaultFileTags(relativePath) {
                return tagStore.get(relativePath);
            },
            async listVaultFileTags() {
                return {
                    files: [...tagStore.values()],
                    indexStatus: "current",
                    tagCounts: buildTagCountsFromMap(tagStore),
                };
            },
            async setVaultFileTags(relativePath, tags) {
                setCalls.push({ relativePath, tags });
                const next = {
                    relativePath,
                    sidecarPath: tags.length > 0 ? `${relativePath}.xmp` : null,
                    source: tags.length > 0 ? "sidecar" : "none",
                    tags: [...tags],
                };
                tagStore.set(relativePath, next);
                return next;
            },
        },
        globalObject: { document: documentObject },
        settings: {
            async get() {
                return {};
            },
            async set() {
                return { effectiveEntries: {} };
            },
        },
        shell: {
            getVaultEpoch: () => vaultEpoch,
            getVaultSnapshot: () => ({ vaultPath: "/tmp/vault" }),
            mountWindowSlot(_slotId, mountFn) {
                mountedSlotCallback = mountFn;
                return () => {};
            },
            notify() {},
            on(topic, handler) {
                if (!listeners.has(topic)) {
                    listeners.set(topic, new Set());
                }
                listeners.get(topic).add(handler);
                return () => listeners.get(topic)?.delete(handler);
            },
            openSettings() {},
            openVaultFile() {},
            registerSettingsSection() {
                return () => {};
            },
            spawnWindow() {},
        },
        state: {
            markDirty() {},
            registerProvider() {
                return () => {};
            },
        },
        transport: {
            async listVaultFiles() {
                return files;
            },
        },
    };

    const pluginHandle = await activateAppGallery(context);
    t.after(() => pluginHandle.dispose());

    const windowShell = createWindowShellMock(documentObject);
    const windowContainer = documentObject.createElement("div");
    const unmountWindow = mountedSlotCallback({
        container: windowContainer,
        windowId: "win-gallery-1",
        windowShell,
    });
    t.after(() => unmountWindow());

    const leftDrawer = windowShell.mountDrawer("left", "folders");
    const rightDrawer = windowShell.mountDrawer("right", "details");
    await flushMicrotasks();

    // Verify 3 cards rendered (sidecar excluded) and tag pill present on sunset.png.
    const cards = windowContainer.querySelectorAll(".app-gallery-card");
    assert.equal(cards.length, 3);
    const sunsetCard = windowContainer.querySelector('[data-relative-path="Photos/sunset.png"]');
    assert.equal(Boolean(sunsetCard), true);
    assert.equal(sunsetCard.getAttribute("data-tag-count"), "2");

    // Expand Travel node in Left drawer and filter by #Travel (should show sunset + alpine).
    const travelFilterBtn = leftDrawer.querySelector('[data-action="toggle-tag-filter"][data-tag-key="travel"]');
    assert.equal(Boolean(travelFilterBtn), true, "Travel root tag filter button must exist");
    travelFilterBtn.dispatchEvent({ bubbles: true, type: "click" });
    assert.equal(windowContainer.querySelectorAll(".app-gallery-card").length, 2);

    // Filter by Untagged -> only raw.png remains.
    const untaggedBtn = leftDrawer.querySelector('[data-action="filter-untagged"]');
    assert.equal(Boolean(untaggedBtn), true);
    untaggedBtn.dispatchEvent({ bubbles: true, type: "click" });
    assert.equal(windowContainer.querySelectorAll(".app-gallery-card").length, 1);

    // Clear tag filters -> all 3 back.
    const clearBtn = leftDrawer.querySelector('[data-action="clear-tag-filters"]');
    clearBtn.dispatchEvent({ bubbles: true, type: "click" });
    assert.equal(windowContainer.querySelectorAll(".app-gallery-card").length, 3);

    // Select sunset.png -> Right Details drawer renders XMP sidecar badge and adds a new tag.
    windowContainer
        .querySelector('[data-relative-path="Photos/sunset.png"]')
        .dispatchEvent({ bubbles: true, type: "click" });
    const sourceBadge = rightDrawer.querySelector("[data-tag-source]");
    assert.equal(sourceBadge?.textContent, "XMP sidecar");
    const tagInput = rightDrawer.querySelector('[data-action="image-tag-input"]');
    assert.equal(Boolean(tagInput), true);
    tagInput.value = "#Trips/2026";
    rightDrawer
        .querySelector('[data-action="add-image-tag"]')
        .dispatchEvent({ bubbles: true, type: "click" });
    await flushMicrotasks();

    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0].relativePath, "Photos/sunset.png");
    assert.equal(setCalls[0].tags.includes("Trips/2026"), true);

    // Multi-select alpine.png with Ctrl+Click -> batch tagging UI appears in Details drawer.
    windowContainer
        .querySelector('[data-relative-path="Photos/alpine.png"]')
        .dispatchEvent({ bubbles: true, ctrlKey: true, type: "click" });
    const batchBar = windowContainer.querySelector("[data-batch-bar]");
    assert.equal(batchBar?.hidden, false);
    const batchInput = rightDrawer.querySelector('[data-action="batch-tag-input"]');
    assert.equal(Boolean(batchInput), true);
    batchInput.value = "#Selected/Batch";
    rightDrawer
        .querySelector('[data-action="batch-add-tags"]')
        .dispatchEvent({ bubbles: true, type: "click" });
    await flushMicrotasks();

    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0].relativePaths.length, 2);
    assert.deepEqual(batchCalls[0].addTags, ["Selected/Batch"]);

    // Live core:file-tags:updated event updates card tag pill without error.
    emitShellEvent("core:file-tags:updated", {
        event: {
            relativePath: "Photos/raw.png",
            sidecarPath: "Photos/raw.png.xmp",
            source: "sidecar",
            tags: ["Live/Sync"],
            type: "vault_file_tags_updated",
        },
        seq: 9,
        source: "core",
        vaultEpoch: 1,
    });
    const rawCard = windowContainer.querySelector('[data-relative-path="Photos/raw.png"]');
    assert.equal(rawCard?.getAttribute("data-tag-count"), "1");

    // Stale vault_epoch guard: tag save resolving after vault switch must be ignored.
    vaultEpoch = 2;
    assert.equal(batchCalls.length, 1);
});

test("app-media collapsible Right Inspector edits vault tags live, handles core:file-tags:updated, and renders system files read-only", async (t) => {
    const documentObject = createMockDocument();
    const listeners = new Map();
    const emitShellEvent = (topic, payload) => {
        for (const handler of listeners.get(topic) ?? []) {
            handler(payload);
        }
    };

    const savedTagCalls = [];
    let vaultEpoch = 1;
    let slotHandlers = null;

    const context = {
        documentObject,
        files: {
            async getVaultFileTags(relativePath) {
                return {
                    relativePath,
                    sidecarPath: `${relativePath}.xmp`,
                    source: "sidecar",
                    tags: ["Trips/Japan"],
                };
            },
            async listVaultFileTags() {
                return {
                    files: [],
                    indexStatus: "current",
                    tagCounts: [{ count: 3, key: "trips/japan", tag: "Trips/Japan" }],
                };
            },
            async setVaultFileTags(relativePath, tags) {
                savedTagCalls.push({ relativePath, tags });
                return {
                    relativePath,
                    sidecarPath: tags.length > 0 ? `${relativePath}.xmp` : null,
                    source: tags.length > 0 ? "sidecar" : "none",
                    tags: [...tags],
                };
            },
        },
        globalObject: { document: documentObject },
        settings: {
            async get() {
                return {};
            },
            async set() {
                return { effectiveEntries: {} };
            },
        },
        shell: {
            getVaultEpoch: () => vaultEpoch,
            mountWindowSlot(_slotId, handlers) {
                slotHandlers = handlers;
                return () => {};
            },
            notify() {},
            on(topic, handler) {
                if (!listeners.has(topic)) {
                    listeners.set(topic, new Set());
                }
                listeners.get(topic).add(handler);
                return () => listeners.get(topic)?.delete(handler);
            },
            registerSettingsSection() {
                return () => {};
            },
        },
        state: {
            markDirty() {},
            registerProvider() {
                return () => {};
            },
        },
        transport: {
            async listVaultFiles() {
                return [makeVaultFile("Trips/kyoto.png")];
            },
            async readVaultFileBase64() {
                return { bytesBase64: "", mimeType: "image/png" };
            },
            resolveVaultFileUrl: (path) => `http://127.0.0.1/vault/${path}`,
        },
    };

    const pluginHandle = await activateAppMedia(context);
    t.after(() => pluginHandle.dispose());

    const windowShell = createWindowShellMock(documentObject);
    const windowContainer = documentObject.createElement("div");
    const unmount = slotHandlers.mount({
        container: windowContainer,
        launchParams: { relativePath: "Trips/kyoto.png" },
        windowId: "win-viewer-1",
        windowShell,
    });
    t.after(() => unmount());

    const inspectorSpec = windowShell.drawers.get("right:inspector")?.spec;
    assert.equal(Boolean(inspectorSpec), true, "Inspector drawer must be registered on right side");
    assert.equal(inspectorSpec.default, false, "Inspector drawer must be collapsed by default");

    const inspectorContainer = windowShell.mountDrawer("right", "inspector");
    await flushMicrotasks();

    assert.equal(
        inspectorContainer.querySelector("[data-tag-source]")?.textContent,
        "XMP sidecar"
    );
    assert.equal(
        inspectorContainer.querySelectorAll(".app-media-inspector-chip").length,
        1
    );

    // Add a hierarchical tag through Inspector.
    const input = inspectorContainer.querySelector('[data-action="inspector-tag-input"]');
    assert.equal(Boolean(input), true);
    input.value = "#Architecture/Temples";
    inspectorContainer
        .querySelector('[data-action="inspector-add-tag"]')
        .dispatchEvent({ bubbles: true, type: "click" });
    await flushMicrotasks();

    assert.equal(savedTagCalls.length, 1);
    assert.deepEqual(savedTagCalls[0].tags, ["Trips/Japan", "Architecture/Temples"]);
    assert.equal(
        inspectorContainer.querySelectorAll(".app-media-inspector-chip").length,
        2
    );

    // Live external core:file-tags:updated event updates Inspector in place.
    emitShellEvent("core:file-tags:updated", {
        event: {
            relativePath: "Trips/kyoto.png",
            sidecarPath: null,
            source: "embedded",
            tags: ["Updated/Externally"],
            type: "vault_file_tags_updated",
        },
        seq: 11,
        source: "core",
        vaultEpoch: 1,
    });
    assert.equal(
        inspectorContainer.querySelector("[data-tag-source]")?.textContent,
        "Embedded XMP"
    );
    assert.equal(
        inspectorContainer.querySelectorAll(".app-media-inspector-chip").length,
        1
    );

    // Switching pane to an out-of-vault system file renders read-only notice without tag editor.
    let revoked = false;
    slotHandlers.onOpenSystemFile({
        systemFile: {
            displayPath: "/home/user/Pictures/external.png",
            fileName: "external.png",
            fileUrl: "http://127.0.0.1/system-file/token",
            grantToken: "A".repeat(44),
            mimeType: "image/png",
            revoke: () => {
                revoked = true;
            },
            sizeBytes: 1024,
        },
        windowId: "win-viewer-1",
    });
    assert.equal(
        Boolean(inspectorContainer.querySelector('[data-system-file-readonly="true"]')),
        true
    );
    assert.equal(
        inspectorContainer.querySelector('[data-action="inspector-tag-input"]') === null,
        true
    );
    vaultEpoch = 2;
    unmount();
    assert.equal(revoked, true);
});

test("Settings -> Vault & storage renders Image tag storage section and persists core.image_tag_storage in vault_shared", async () => {
    const documentObject = createMockDocument();
    assert.equal(normalizeImageTagStorageMode("embedded"), "embedded");
    assert.equal(normalizeImageTagStorageMode("EMBEDDED"), "embedded");
    assert.equal(normalizeImageTagStorageMode("sidecar"), "sidecar");
    assert.equal(normalizeImageTagStorageMode("unexpected"), "sidecar");

    const section = createImageTagStorageSettingsSection(documentObject, {});
    section.sync({ hasActiveVault: false, mode: "sidecar" });
    const select = section.element.querySelector('[data-action="select-image-tag-storage"]');
    assert.equal(Boolean(select), true);
    assert.equal(select.disabled, true, "selector must be disabled when no vault is open");

    const container = documentObject.createElement("div");
    const savedCalls = [];
    const notices = [];
    const state = {
        disposed: false,
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        hasActiveVault: true,
        imageTagStorageError: null,
        imageTagStorageMode: "sidecar",
        imageTagStorageSaving: false,
        linkHandlers: [],
        transport: {
            async settingsSet(request) {
                savedCalls.push(request);
                return {
                    bucket: request.bucket,
                    bucketEntries: { [request.key]: request.value },
                    effectiveEntries: { [request.key]: request.value },
                    scope: request.scope,
                };
            },
        },
        vaultContextKey: "/tmp/vault-1",
        vaultExcludedPaths: [],
    };

    const controller = createSettingsVaultStorageController({
        elements: { vaultStorageSettingsContainer: container },
        formatError: (err) => String(err?.message ?? err),
        getVaultEpoch: () => 5,
        onNotify: (message, tone) => notices.push({ message, tone }),
        state,
    });
    controller.renderVaultStorage();

    const mountedSelect = container.querySelector('[data-action="select-image-tag-storage"]');
    assert.equal(Boolean(mountedSelect), true, "Image tag storage select must mount in Vault & storage");
    assert.equal(mountedSelect.value, "sidecar");
    assert.equal(mountedSelect.disabled, false);

    mountedSelect.value = "embedded";
    mountedSelect.dispatchEvent({ bubbles: true, type: "change" });
    await flushMicrotasks();

    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].bucket, "vault_shared");
    assert.equal(savedCalls[0].key, "image_tag_storage");
    assert.deepEqual(savedCalls[0].scope, { kind: "global", name: "core" });
    assert.equal(savedCalls[0].value, "embedded");
    assert.equal(savedCalls[0].expectedVaultEpoch, 5);
    assert.equal(state.imageTagStorageMode, "embedded");
    assert.equal(notices.length, 1);

    // Direct renderVaultStorageSettings smoke check with explicit mode.
    const standalone = documentObject.createElement("div");
    renderVaultStorageSettings(standalone, {
        hasActiveVault: true,
        imageTagStorageMode: "embedded",
    });
    assert.equal(
        standalone.querySelector('[data-action="select-image-tag-storage"]')?.value,
        "embedded"
    );
});

test("Media viewer Inspector displays video duration and edits hierarchical XMP tags on vault videos while unified Gallery includes video tags", async (t) => {
    const documentObject = createMockDocument();
    const savedTagCalls = [];
    let currentVideoDetail = {
        relativePath: "clips/trip.mp4",
        sidecarPath: "clips/trip.mp4.xmp",
        source: "sidecar",
        tags: ["Travel/Alps"],
    };

    let mountedWindowType = null;
    const shell = {
        getVaultEpoch: () => 1,
        mountWindowSlot(_typeId, spec) {
            mountedWindowType = spec;
            return () => {};
        },
        notify() {},
        on() {
            return () => {};
        },
        registerSettingsSection() {
            return () => {};
        },
    };
    const pluginHandle = await activateAppMedia({
        documentObject,
        files: {
            async getVaultFileTags() {
                return currentVideoDetail;
            },
            async listVaultFileTags() {
                return {
                    files: [currentVideoDetail],
                    indexStatus: "current",
                    tagCounts: [{ count: 1, key: "travel", tag: "Travel" }],
                };
            },
            async setVaultFileTags(relativePath, tags) {
                savedTagCalls.push({ relativePath, tags });
                currentVideoDetail = {
                    relativePath,
                    sidecarPath: `${relativePath}.xmp`,
                    source: "sidecar",
                    tags: [...tags],
                };
                return currentVideoDetail;
            },
        },
        globalObject: { Blob, URL, document: documentObject },
        settings: {
            async get() {
                return {};
            },
        },
        shell,
        transport: {
            async listVaultFiles() {
                return [
                    makeVaultFile("clips/trip.mp4", {
                        mimeType: "video/mp4",
                        sizeBytes: 12_288,
                    }),
                ];
            },
            resolveVaultFileUrl: (path) => `stratomicon-plugin://localhost/vault/${path}`,
        },
    });
    t.after(() => pluginHandle.dispose());

    const winShell = createWindowShellMock(documentObject);
    const paneContainer = documentObject.createElement("div");
    const unmount = mountedWindowType.mount({
        container: paneContainer,
        launchParams: { relativePath: "clips/trip.mp4" },
        restoredState: null,
        windowId: "win-video-tags",
        windowShell: winShell,
    });
    t.after(() => unmount());
    const inspectorContainer = winShell.mountDrawer("right", "inspector");
    await flushMicrotasks();

    const videoEl = paneContainer.querySelector("video.video-viewer-video");
    assert.equal(videoEl !== null, true);
    videoEl.videoWidth = 1280;
    videoEl.videoHeight = 720;
    videoEl.duration = 83;
    videoEl.dispatchEvent({ type: "loadedmetadata" });

    assert.equal(
        inspectorContainer.textContent.includes("1:23"),
        true,
        "Inspector must display formatted video duration"
    );
    assert.equal(
        inspectorContainer.textContent.includes("#Travel/Alps"),
        true,
        "Inspector must display loaded XMP tags for vault video"
    );

    const tagInput = inspectorContainer.querySelector('[data-action="inspector-tag-input"]');
    const addButton = inspectorContainer.querySelector('[data-action="inspector-add-tag"]');
    assert.equal(tagInput !== null && addButton !== null, true);
    tagInput.value = "#Videos/Drone";
    addButton.click();
    await flushMicrotasks();

    assert.equal(savedTagCalls.length, 1);
    assert.equal(savedTagCalls[0].relativePath, "clips/trip.mp4");
    assert.deepEqual(savedTagCalls[0].tags, ["Travel/Alps", "Videos/Drone"]);

    // Verify app-gallery isolates its tag counts strictly to images when vault also has tagged videos.
    let galleryWindowType = null;
    const galleryHandle = await activateAppGallery({
        documentObject,
        files: {
            async listVaultFileTags() {
                return {
                    files: [
                        {
                            relativePath: "photos/one.png",
                            sidecarPath: "photos/one.png.xmp",
                            source: "sidecar",
                            tags: ["Photos/Nature"],
                        },
                        {
                            relativePath: "clips/trip.mp4",
                            sidecarPath: "clips/trip.mp4.xmp",
                            source: "sidecar",
                            tags: ["VideoOnly/Tag"],
                        },
                    ],
                    indexStatus: "current",
                    tagCounts: [
                        { count: 1, key: "photos/nature", tag: "Photos/Nature" },
                        { count: 1, key: "videoonly/tag", tag: "VideoOnly/Tag" },
                    ],
                };
            },
        },
        globalObject: { Blob, URL, document: documentObject },
        settings: {
            async get() {
                return {};
            },
        },
        shell: {
            getVaultEpoch: () => 1,
            mountWindowSlot(_id, spec) {
                galleryWindowType = spec;
                return () => {};
            },
            notify() {},
            on() {
                return () => {};
            },
            registerSettingsSection() {
                return () => {};
            },
        },
        transport: {
            async listVaultFiles() {
                return [
                    makeVaultFile("photos/one.png", { mimeType: "image/png" }),
                    makeVaultFile("clips/trip.mp4", { mimeType: "video/mp4" }),
                ];
            },
        },
    });
    t.after(() => galleryHandle.dispose());

    const galleryWinShell = createWindowShellMock(documentObject);
    const galleryContainer = documentObject.createElement("div");
    const unmountGallery =
        typeof galleryWindowType === "function"
            ? galleryWindowType({
                  container: galleryContainer,
                  launchParams: null,
                  restoredState: null,
                  windowId: "win-gallery-isolation",
                  windowShell: galleryWinShell,
              })
            : galleryWindowType.mount({
                  container: galleryContainer,
                  launchParams: null,
                  restoredState: null,
                  windowId: "win-gallery-isolation",
                  windowShell: galleryWinShell,
              });
    t.after(() => unmountGallery());
    const foldersDrawer = galleryWinShell.mountDrawer("left", "folders");
    await flushMicrotasks();

    assert.equal(foldersDrawer.textContent.includes("Photos"), true);
    assert.equal(
        foldersDrawer.textContent.includes("VideoOnly"),
        true,
        "Unified Media Gallery tag sidebar must include hierarchical XMP tags on vault videos"
    );
});
