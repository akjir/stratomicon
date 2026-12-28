// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createLinkAutocomplete } from "../../plugins/core/app-docs/ui/autocomplete.js";
import {
    extractLinkTrigger,
    filterLinkCandidates,
} from "../../plugins/core/app-docs/ui/editor_model.js";
import {
    classifySingleEntityPatch,
    tryExecuteStructuredPatch,
} from "../../plugins/core/app-docs/ui/entity_patch_diff.js";
import { computeLineDiff } from "../../plugins/core/app-docs/ui/history_drawer_view.js";
import { formatRawNomText } from "../../plugins/core/app-docs/ui/raw_editor_editing.js";
import { APP_BASE_STATE_VERSION } from "../../plugins/core/app-docs/ui/workspace_session_state.js";
import * as appSyncPluginModule from "../../plugins/core/app-sync/ui/app-sync.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createAppBasePluginDescriptor,
    createFakeTransport,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
} from "./helpers/mock_dom.mjs";

const APP_SYNC_DESCRIPTOR = Object.freeze({
    capabilities: [],
    configModules: ["sync"],
    description: "Mandatory core WebDAV synchronization settings and conflict center.",
    enabled: true,
    id: "app-sync",
    name: "Sync",
    origin: "core",
    permissions: ["config:read", "config:write", "sync:manage"],
    required: true,
    riskLevel: "low",
    rulesets: [],
    status: "active",
    trustProfile: {
        approvalRequired: false,
        approved: true,
        hostCapabilities: [],
        permissions: ["config:read", "config:write", "sync:manage"],
        riskLevel: "low",
        wasmMode: "none",
    },
    ui: {
        entry: "ui/app-sync.js",
        styles: ["ui/app-sync.css"],
    },
    uiSlots: [
        { icon: "refresh", id: "sync-status", order: 10, region: "top_bar", title: "Sync status" },
        { id: "sync", order: 15, region: "settings", title: "Sync" },
    ],
    version: "0.1.0",
    windowMode: null,
});

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 25));
}

function createWindowFocusMockGlobal(doc) {
    return createMockGlobalObject({
        document: doc,
        innerHeight: 800,
        innerWidth: 1280,
    });
}

function findContextMenuItemByLabel(doc, label) {
    const items = doc.querySelectorAll(".context-menu-item");
    return (
        items.find((item) => {
            const labelEl = item.querySelector(".context-menu-item-label, .context-menu-label");
            const text = (labelEl?.textContent ?? item.textContent ?? "").trim();
            return text === label;
        }) ?? null
    );
}

function findDialogButtonByText(doc, label) {
    const buttons = doc.querySelectorAll(".shell-overlay-backdrop button, .confirm-modal-overlay button");
    return buttons.find((button) => button.textContent.trim() === label) ?? null;
}

test("app-sync owns Top Bar sync pill, Settings -> Sync form with masked password input, and Conflict Center event flow", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const transport = createFakeTransport({
        extraPlugins: [APP_SYNC_DESCRIPTOR],
    });
    const savedConfigs = [];
    const resolvedConflicts = [];
    let currentConflicts = [
        {
            conflictId: "conflict-1",
            detectedAt: "2026-12-25T10:00:00Z",
            detail: "Both devices edited Welcome to Stratomicon.nom.",
            entityId: WELCOME_ENTITY_ID,
            kind: "content",
            localPath: "Welcome to Stratomicon.nom",
            relativePath: "Welcome to Stratomicon.nom",
            remotePath: "Welcome to Stratomicon.nom",
        },
    ];
    let syncStatus = {
        baselineEntryCount: 3,
        configured: true,
        enabled: true,
        lastError: null,
        lastSyncedAt: "2026-12-25T09:55:00Z",
        syncInProgress: false,
        unresolvedConflictCount: 1,
    };
    let webdavConfig = {
        allowInsecureLocalHttp: false,
        basePath: "/stratomicon",
        configured: true,
        enabled: true,
        hasCredentials: true,
        syncIntervalSeconds: 300,
        syncMode: "manual",
        url: "https://cloud.example.com/remote.php/dav/files/example-user",
        username: "example-user",
    };

    transport.getSyncStatus = async () => ({ ...syncStatus });
    transport.getWebdavSyncConfig = async () => ({ ...webdavConfig });
    transport.configureWebdavSync = async (request) => {
        savedConfigs.push(request);
        webdavConfig = {
            ...webdavConfig,
            basePath: request.basePath,
            enabled: request.enabled,
            hasCredentials: request.clearCredentials ? false : Boolean(request.password || webdavConfig.hasCredentials),
            syncIntervalSeconds: request.syncIntervalSeconds,
            syncMode: request.syncMode,
            url: request.url,
            username: request.username,
        };
        return { ...webdavConfig };
    };
    transport.testWebdavConnection = async () => ({
        baseCollectionExists: true,
        httpStatus: 207,
        latencyMs: 12,
        message: "OK",
        ok: true,
    });
    transport.triggerSync = async () => ({
        conflicts: currentConflicts,
        downloadedCount: 0,
        uploadedCount: 1,
    });
    transport.listSyncConflicts = async () => currentConflicts.map((item) => ({ ...item }));
    transport.getSyncConflict = async (conflictId) => {
        const report = currentConflicts.find((item) => item.conflictId === conflictId);
        if (!report) {
            return null;
        }
        return {
            allowedStrategies: ["keep_local", "keep_remote", "apply_manual_merge"],
            base: { exists: true, isUtf8: true, revision: "sha256:base1", textPreview: "NOM 1.0.0\n" },
            blockDiffs: [],
            currentLocalExists: true,
            currentLocalRevision: "sha256:local1",
            isNom: true,
            local: { exists: true, isUtf8: true, revision: "sha256:local1", textPreview: "NOM 1.0.0\n# local" },
            localChangedSinceDetection: false,
            remote: { exists: true, isUtf8: true, revision: "sha256:remote1", textPreview: "NOM 1.0.0\n# remote" },
            report: { ...report },
        };
    };
    transport.resolveSyncConflict = async (request) => {
        resolvedConflicts.push(request);
        currentConflicts = currentConflicts.filter((item) => item.conflictId !== request.conflictId);
        syncStatus = { ...syncStatus, unresolvedConflictCount: currentConflicts.length };
        return { resolved: true };
    };

    const app = mountApp({
        documentObject: doc,
        globalObject,
        pluginModules: {
            "mock-plugin://app-sync/ui/app-sync.js": appSyncPluginModule,
        },
        transport,
    });
    try {
        await app.ready;
        await flushMicrotasks();

        const syncPill = doc.getElementById("sync-conflicts-status-button");
        assert.ok(syncPill, "app-sync must mount Top Bar #sync-conflicts-status-button");
        assert.equal(syncPill.hidden, false, "Top Bar pill must be visible when conflicts exist");
        assert.equal(syncPill.textContent, "1 conflict");
        assert.equal(syncPill.dataset.syncTone, "conflict");

        // Open Settings -> Sync and verify password masking + config persistence.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const syncNavBtn = doc.querySelector('.settings-nav-item[data-settings-tab="sync"]');
        assert.ok(syncNavBtn, "Settings sidebar must include Sync section owned by app-sync");
        syncNavBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const passwordInput = doc.querySelector('.sync-settings-root input[type="password"]');
        assert.ok(
            passwordInput,
            "Settings -> Sync must render WebDAV secret input with type=password"
        );
        assert.equal(passwordInput.value, "", "Write-only password field must remain empty on load");

        passwordInput.value = "app-secret-token";
        passwordInput.dispatchEvent({ type: "input" });
        const saveBtn = doc
            .querySelectorAll(".sync-settings-actions button")
            .find((button) => button.textContent.trim() === "Save configuration");
        assert.ok(saveBtn, "Settings -> Sync must render Save configuration button");
        saveBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(savedConfigs.length, 1, "Saving Settings -> Sync must call configureWebdavSync");
        assert.equal(savedConfigs[0].password, "app-secret-token");

        // Close Settings and click the Top Bar pill to open the multi-device Conflict Center.
        doc.getElementById("settings-close-button")?.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        syncPill.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.ok(
            doc.querySelector(".sync-conflict-dialog-root"),
            "Clicking conflict pill must open app-sync Conflict Center via shell.showDialog"
        );
        const inspectBtn = findDialogButtonByText(doc, "Inspect and resolve");
        assert.ok(inspectBtn, "Conflict Center overview must expose Inspect and resolve button");
        inspectBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const keepLocalBtn = findDialogButtonByText(doc, "Keep local version");
        assert.ok(keepLocalBtn, "Conflict Center detail view must expose Keep local version action");
        keepLocalBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(resolvedConflicts.length, 1, "Keep local must invoke resolveSyncConflict");
        assert.equal(resolvedConflicts[0].strategy, "keep_local");
        assert.equal(
            syncPill.dataset.syncTone,
            "ready",
            "Resolving last conflict must transition Top Bar pill to ready state"
        );
    } finally {
        app.dispose();
    }
});

test("optional Core image plugin renders safe <img> with zoom, fit, 100%, checkerboard toggle, and Blob URL disposal", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const createdUrls = [];
    const revokedUrls = [];
    const previousUrl = globalThis.URL;
    const previousDocument = globalThis.document;
    const previousHTMLElement = globalThis.HTMLElement;

    const fakeBlobUrlApi = {
        createObjectURL(blob) {
            const url = `blob:mock-${createdUrls.length + 1}`;
            createdUrls.push({ blob, url });
            return url;
        },
        revokeObjectURL(url) {
            revokedUrls.push(url);
        },
    };
    globalThis.URL = /** @type {any} */ (Object.assign(Object.create(previousUrl), fakeBlobUrlApi));
    globalThis.document = /** @type {any} */ (doc);
    globalThis.HTMLElement = /** @type {any} */ (MockElement);

    try {
        const { StratomiconImageViewer } = await import(
            "../../plugins/core/app-images/ui/app-images.js?mock-element=1"
        );
        const viewer = new StratomiconImageViewer();
        viewer.tagName = "STRATOMICON-IMAGE-VIEWER";
        viewer.ownerDocument = doc;
        doc.body.appendChild(viewer);

        const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
        let externalOpenedCount = 0;
        const abortController = new AbortController();

        viewer.setPluginContext({
            file: {
                fileName: "diagram.svg",
                relativePath: "assets/diagram.svg",
                sizeBytes: 2048,
            },
            pluginId: "app-images",
            signal: abortController.signal,
            transport: {
                openFileExternally: async () => {
                    externalOpenedCount += 1;
                    return null;
                },
                readVaultFileBase64: async () => ({
                    bytesBase64: pngBase64,
                    mimeType: "image/svg+xml",
                    relativePath: "assets/diagram.svg",
                    sizeBytes: 2048,
                }),
            },
        });
        await flushMicrotasks();

        const img = viewer.querySelector("img.image-viewer-img");
        assert.ok(img, "image viewer must render an <img> element even for .svg assets");
        assert.equal(viewer.querySelectorAll("svg").length, 0, "image viewer must never inject inline <svg> DOM");
        assert.equal(img.src, "blob:mock-1", "image src must use a safe Blob URL");
        assert.equal(createdUrls.length, 1);

        // Simulate image load with natural dimensions.
        img.naturalWidth = 640;
        img.naturalHeight = 480;
        img.dispatchEvent({ type: "load" });
        const meta = viewer.querySelector(".image-viewer-meta-bar");
        assert.ok(meta.textContent.includes("640 × 480"), "meta readout must include natural dimensions");

        // Zoom controls, 100%, fit, and backdrop cycle.
        viewer.querySelector('[data-action="actual"]').dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".image-viewer-zoom-readout").textContent, "100%");
        assert.equal(img.style.width, "640px");

        viewer.querySelector('[data-action="zoom-in"]').dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".image-viewer-zoom-readout").textContent, "125%");
        assert.equal(img.style.width, "800px");

        viewer.querySelector('[data-action="fit"]').dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".image-viewer-zoom-readout").textContent, "Fit");

        const backdropBtn = viewer.querySelector('[data-action="backdrop"]');
        backdropBtn.dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".image-viewer-stage").dataset.checkerboard, "true");
        assert.equal(backdropBtn.getAttribute("aria-pressed"), "true");

        viewer.querySelector('[data-action="open-external"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(externalOpenedCount, 1, "Open externally button must invoke transport.openFileExternally()");

        // Disposal via AbortSignal must revoke the Blob URL cleanly.
        abortController.abort();
        assert.deepEqual(revokedUrls, ["blob:mock-1"], "Aborting context signal must revoke allocated Blob URL");
    } finally {
        globalThis.URL = previousUrl;
        globalThis.document = previousDocument;
        globalThis.HTMLElement = previousHTMLElement;
    }
});

test("app-docs Explorer exposes full PluginFilesApi CRUD (plain text create, duplicate, non-.nom/invalid delete, folder delete/move, confirmed .nom delete)", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const transport = createFakeTransport({
        extraFolders: ["archive", "scratch"],
        includeRawTextFile: true,
        invalidNomFiles: [
            {
                rawNom: "BROKEN_SYNTAX",
                relativePath: "broken.nom",
            },
        ],
    });
    const app = mountApp({ documentObject: doc, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        firstWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // 1. Create plain text file inside folder via context menu + prompt dialog.
        const archiveFolder = firstWin.querySelector('.tree-folder-row[data-folder-path="archive"]');
        assert.ok(archiveFolder, "archive folder row must render in Explorer");
        archiveFolder.dispatchEvent({ clientX: 50, clientY: 60, type: "contextmenu" });
        await flushMicrotasks();
        findContextMenuItemByLabel(doc, "New plain text file").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const promptInput = doc.querySelector(".shell-overlay-backdrop input");
        assert.ok(promptInput, "New plain text file must open a shell prompt dialog");
        promptInput.value = "readme.md";
        promptInput.dispatchEvent({ type: "input" });
        findDialogButtonByText(doc, "Create").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.pluginCreateRawTextFile.length, 1);
        assert.equal(transport.calls.pluginCreateRawTextFile[0].relativePath, "archive/readme.md");

        // 2. Copy & Paste non-.nom file via unified clipboard context menu (no Duplicate item).
        const txtRow = firstWin.querySelector('.tree-file-item[data-vault-file-path="scratch/notes.txt"]');
        assert.ok(txtRow, "scratch/notes.txt row must render in Explorer");
        txtRow.dispatchEvent({ clientX: 50, clientY: 80, type: "contextmenu" });
        await flushMicrotasks();
        assert.equal(
            findContextMenuItemByLabel(doc, "Duplicate"),
            null,
            "Duplicate menu item must be replaced by Copy/Paste"
        );
        findContextMenuItemByLabel(doc, "Copy").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        txtRow.dispatchEvent({ clientX: 50, clientY: 80, type: "contextmenu" });
        await flushMicrotasks();
        findContextMenuItemByLabel(doc, "Paste").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.pluginCopyVaultFile.length, 1);
        assert.equal(transport.calls.pluginCopyVaultFile[0].sourceRelativePath, "scratch/notes.txt");
        assert.equal(transport.calls.pluginCopyVaultFile[0].targetRelativePath, "scratch/notes Copy.txt");

        // 3. Delete non-.nom file with confirmation.
        const txtRowAgain = firstWin.querySelector('.tree-file-item[data-vault-file-path="scratch/notes.txt"]');
        txtRowAgain.dispatchEvent({ clientX: 50, clientY: 80, type: "contextmenu" });
        await flushMicrotasks();
        findContextMenuItemByLabel(doc, "Delete").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        findDialogButtonByText(doc, "Delete").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            transport.calls.pluginDeleteVaultFile.some((call) => call.relativePath === "scratch/notes.txt"),
            "Confirmed non-.nom delete must invoke pluginDeleteVaultFile"
        );

        // 4. Delete invalid .nom file with confirmation.
        const invalidRow = firstWin.querySelector('.tree-file-item[data-vault-file-path="broken.nom"]');
        assert.ok(invalidRow, "invalid .nom file must render in Explorer");
        invalidRow.dispatchEvent({ clientX: 50, clientY: 90, type: "contextmenu" });
        await flushMicrotasks();
        findContextMenuItemByLabel(doc, "Delete").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        findDialogButtonByText(doc, "Delete").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            transport.calls.pluginDeleteVaultFile.some((call) => call.relativePath === "broken.nom"),
            "Confirmed invalid .nom delete must invoke pluginDeleteVaultFile"
        );

        // 5. Move folder via prompt dialog.
        const scratchFolder = firstWin.querySelector('.tree-folder-row[data-folder-path="scratch"]');
        assert.ok(scratchFolder, "scratch folder must render in Explorer");
        scratchFolder.dispatchEvent({ clientX: 50, clientY: 110, type: "contextmenu" });
        await flushMicrotasks();
        findContextMenuItemByLabel(doc, "Move folder...").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const movePrompt = doc.querySelector(".shell-overlay-backdrop input");
        movePrompt.value = "archive";
        movePrompt.dispatchEvent({ type: "input" });
        findDialogButtonByText(doc, "Move").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.pluginMoveFolder.length, 1);
        assert.equal(transport.calls.pluginMoveFolder[0].oldRelativePath, "scratch");
        assert.equal(transport.calls.pluginMoveFolder[0].newRelativePath, "archive/scratch");

        // 6. Delete non-empty folder (recursive after confirmation).
        const archiveAfterMove = firstWin.querySelector('.tree-folder-row[data-folder-path="archive"]');
        archiveAfterMove.dispatchEvent({ clientX: 50, clientY: 120, type: "contextmenu" });
        await flushMicrotasks();
        findContextMenuItemByLabel(doc, "Delete folder").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        findDialogButtonByText(doc, "Delete folder and contents").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.pluginDeleteFolder.length, 1);
        assert.equal(transport.calls.pluginDeleteFolder[0].relativePath, "archive");
        assert.equal(transport.calls.pluginDeleteFolder[0].recursive, true);
    } finally {
        app.dispose();
    }
});

test("app-docs History drawer lists snapshots, previews diff modal via shell.showDialog, restores with OCC, and Editor settings persist history.* options", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const transport = createFakeTransport({ enforceOcc: true });
    const app = mountApp({ documentObject: doc, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        // Save one structured change on Welcome so a history snapshot exists.
        const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        firstWin.querySelector("#mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textSurface = firstWin.querySelector('.block-card-text .inline-editable-surface');
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = firstWin.querySelector(".block-text-area");
        textarea.value = "Updated body for snapshot history.";
        textarea.dispatchEvent({ type: "input" });
        textarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        await flushMicrotasks();

        // Open Right drawer -> History tab.
        firstWin.querySelector(".tile-window-right-toggle").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const historyTab = firstWin.querySelector('.tile-drawer-tab[data-drawer-view-id="history"]');
        assert.ok(historyTab, "Right drawer must register Version history tab");
        historyTab.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const historyPane = firstWin.querySelector('.tile-drawer-view-pane[data-drawer-view-id="history"]');
        const historyItems = historyPane.querySelectorAll(".history-entry-item");
        assert.ok(historyItems.length >= 1, "History drawer must display captured snapshots");

        // Clicking a snapshot opens diff preview dialog and exposes Restore.
        historyItems[0].dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.getHistorySnapshot.length, 1);
        assert.ok(
            doc.querySelector(".history-preview-code .history-diff-line"),
            "Snapshot preview must render bounded line diff inside shell.showDialog"
        );
        const restoreBtn = findDialogButtonByText(doc, "Restore this version");
        assert.ok(restoreBtn, "Snapshot dialog must expose Restore this version button");
        restoreBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.restoreDocumentVersion.length,
            1,
            "Restoring snapshot must invoke restoreDocumentVersion with expectedRevision"
        );
        assert.ok(
            String(transport.calls.restoreDocumentVersion[0].expectedRevision ?? "").startsWith("sha256:"),
            "restoreDocumentVersion must forward OCC expectedRevision"
        );

        // Verify pure diff helper handles context, removals, and additions.
        const diffLines = computeLineDiff("a\nb\nc", "a\nx\nc");
        assert.deepEqual(
            diffLines.map((line) => [line.kind, line.text]),
            [
                ["context", "a"],
                ["removed", "b"],
                ["added", "x"],
                ["context", "c"],
            ]
        );

        // Verify Editor settings persist history.* config options.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.querySelector('.settings-nav-item[data-settings-tab="editor"]').dispatchEvent({
            type: "click",
        });
        await flushMicrotasks();
        const maxEntriesInput = doc.getElementById("settings-history-max-entries");
        assert.ok(maxEntriesInput, "Editor settings must expose history max entries input");
        maxEntriesInput.value = "75";
        maxEntriesInput.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            transport.calls.pluginSetConfigOption.some(
                (call) =>
                    call.scope?.name === "history" &&
                    call.key === "max_entries_per_document" &&
                    call.value === 75
            ),
            "Updating history retention must persist via pluginSetConfigOption on history module"
        );
    } finally {
        app.dispose();
    }
});

test("entity_patch_diff routes all 7 single-item mutations to granular Core patch RPCs and app-docs Ctrl+Z / Ctrl+Shift+Z undo/redo uses ChangeGroups", async () => {
    const baseFile = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("text", "b100", [{ arguments: [{ kind: "quoted", value: "One" }], name: "body" }]),
                makeBlock("text", "b200", [{ arguments: [{ kind: "quoted", value: "Two" }], name: "body" }]),
            ],
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                { arguments: [{ kind: "quoted", value: "alpha" }], name: "tags" },
            ],
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-25T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };
    const clone = (value) => JSON.parse(JSON.stringify(value));

    const appended = clone(baseFile);
    appended.entity.blocks.push(
        makeBlock("text", "b300", [{ arguments: [{ kind: "quoted", value: "Three" }], name: "body" }])
    );
    assert.equal(classifySingleEntityPatch(baseFile, appended)?.kind, "append_block");

    const inserted = clone(baseFile);
    inserted.entity.blocks.splice(
        1,
        0,
        makeBlock("text", "b150", [{ arguments: [{ kind: "quoted", value: "Mid" }], name: "body" }])
    );
    const insertedPatch = classifySingleEntityPatch(baseFile, inserted);
    assert.equal(insertedPatch?.kind, "insert_block_after");
    assert.equal(insertedPatch?.afterBlockId, "b100");

    const updated = clone(baseFile);
    updated.entity.blocks[0].children[0].arguments[0].value = "One edited";
    assert.equal(classifySingleEntityPatch(baseFile, updated)?.kind, "update_block");

    const moved = clone(baseFile);
    moved.entity.blocks.reverse();
    assert.equal(classifySingleEntityPatch(baseFile, moved)?.kind, "move_block");

    const deleted = clone(baseFile);
    deleted.entity.blocks.pop();
    assert.equal(classifySingleEntityPatch(baseFile, deleted)?.kind, "delete_block");

    const fieldSet = clone(baseFile);
    fieldSet.entity.fields[1].arguments.push({ kind: "quoted", value: "beta" });
    assert.equal(classifySingleEntityPatch(baseFile, fieldSet)?.kind, "set_entity_field");

    const fieldRemoved = clone(baseFile);
    fieldRemoved.entity.fields = fieldRemoved.entity.fields.filter((field) => field.name !== "tags");
    assert.equal(classifySingleEntityPatch(baseFile, fieldRemoved)?.kind, "remove_entity_field");

    // End-to-end test inside mounted app-docs with enableEntityPatches=true + Ctrl+Z / Ctrl+Shift+Z.
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const transport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });
    const app = mountApp({ documentObject: doc, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        firstWin.querySelector("#mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Edit text block twice via inline editor -> triggers granular updateBlock RPCs.
        const editBody = async (nextText) => {
            firstWin.querySelector(".block-card-text .inline-editable-surface").dispatchEvent({ type: "click" });
            await flushMicrotasks();
            const textarea = firstWin.querySelector(".block-text-area");
            textarea.value = nextText;
            textarea.dispatchEvent({ type: "input" });
            textarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
            await flushMicrotasks();
        };

        await editBody("Step one edit.");
        await editBody("Step two edit.");
        assert.equal(
            transport.calls.updateBlock.length,
            2,
            "Single-block edits must use granular updateBlock patch RPC instead of full saveEntity"
        );
        assert.equal(transport.calls.saveEntity.length, 0);

        // Ctrl+Z undoes Step two -> Step one inside a Core ChangeGroup.
        doc.dispatchEvent({ ctrlKey: true, key: "z", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            firstWin.querySelector(".block-card-text .block-text-body").textContent,
            "Step one edit."
        );
        assert.ok(transport.calls.beginChangeGroup.length >= 1, "Undo must begin a Core ChangeGroup");
        assert.ok(transport.calls.finishChangeGroup.length >= 1, "Undo must finish the Core ChangeGroup");

        // Second Ctrl+Z restores initial body text.
        doc.dispatchEvent({ ctrlKey: true, key: "z", type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            firstWin.querySelector(".block-card-text .block-text-body").textContent,
            "Initial body text."
        );

        // Ctrl+Shift+Z redoes back to Step one.
        doc.dispatchEvent({ ctrlKey: true, key: "Z", shiftKey: true, type: "keydown" });
        await flushMicrotasks();
        assert.equal(
            firstWin.querySelector(".block-card-text .block-text-body").textContent,
            "Step one edit."
        );

        // Verify tryExecuteStructuredPatch directly against fake transport for setEntityField.
        const currentDetail = await transport.getEntity(WELCOME_ENTITY_ID);
        const withExtraTag = clone(currentDetail.file);
        const tagsField = withExtraTag.entity.fields.find((field) => field.name === "tags");
        tagsField.arguments.push({ kind: "quoted", value: "v2" });
        const patched = await tryExecuteStructuredPatch(
            transport,
            currentDetail.file,
            withExtraTag,
            currentDetail.revision
        );
        assert.ok(patched, "tryExecuteStructuredPatch must return refreshed EntityDetail");
        assert.equal(transport.calls.setEntityField.length, 1);
    } finally {
        app.dispose();
    }
});

test("Quick Switcher uses shell.showDialog across all vault files, Raw dirty switch prompts Save/Discard/Cancel, and Search/Outline/Autocomplete features work", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const transport = createFakeTransport({
        includeRawTextFile: true,
        invalidNomFiles: [{ rawNom: "BROKEN_SYNTAX", relativePath: "bad.nom" }],
    });
    const app = mountApp({ documentObject: doc, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        // 1. Quick Switcher via Ctrl+O opens inside shell.showDialog and includes .txt + invalid .nom.
        doc.dispatchEvent({ ctrlKey: true, key: "o", type: "keydown" });
        await flushMicrotasks();
        const switcherInput = doc.querySelector(".shell-overlay-backdrop .quick-switcher-input");
        assert.ok(switcherInput, "Ctrl+O must mount Quick Switcher inside shell.showDialog");
        switcherInput.value = "notes.txt";
        switcherInput.dispatchEvent({ type: "input" });
        await flushMicrotasks();
        const items = doc.querySelectorAll(".quick-switcher-item");
        assert.ok(
            items.some((item) => item.textContent.includes("notes.txt")),
            "Quick Switcher must include non-.nom vault files"
        );
        switcherInput.value = "bad.nom";
        switcherInput.dispatchEvent({ type: "input" });
        await flushMicrotasks();
        assert.ok(
            doc.querySelectorAll(".quick-switcher-item").some((item) => item.textContent.includes("bad.nom")),
            "Quick Switcher must include invalid .nom files"
        );
        // Close Quick Switcher via Escape.
        switcherInput.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();

        // 2. Dirty Raw .nom mode switch opens Save / Discard / Cancel modal.
        firstWin.querySelector("#mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        firstWin.querySelector("#mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = firstWin.querySelector(".raw-nom-editor");
        rawEditor.value = `${rawEditor.value}\n# unsaved comment`;
        rawEditor.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        firstWin.querySelector("#mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            doc.querySelector(".unsaved-raw-dialog"),
            "Leaving dirty Raw .nom buffer must open Save / Discard / Cancel dialog"
        );
        findDialogButtonByText(doc, "Discard").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            firstWin.querySelector("#mode-raw-button").getAttribute("aria-pressed"),
            "false",
            "Discarding dirty Raw buffer must switch back to structured mode"
        );

        // 3. WindowShell subtitle & icon reflect active document path and kind.
        const subtitleNode = firstWin.querySelector(".tile-window-subtitle");
        assert.equal(
            subtitleNode?.textContent,
            "Welcome to Stratomicon.nom",
            "WindowShell subtitle must reflect active document relativePath"
        );

        // 4. Search drawer highlights matching queries with <mark class="search-match-highlight"> and filters by tag.
        if (firstWin.querySelector(".tile-drawer-left")?.hidden) {
            firstWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
            await flushMicrotasks();
        }
        const searchTab = firstWin.querySelector('.tile-drawer-tab[data-drawer-view-id="search"]');
        searchTab.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const searchPane = firstWin.querySelector('.tile-drawer-view-pane[data-drawer-view-id="search"]');
        const searchInput = searchPane.querySelector(".search-drawer-input, #search-input");
        searchInput.value = "Welcome";
        searchInput.dispatchEvent({ type: "input" });
        await new Promise((resolve) => setTimeout(resolve, 260));
        assert.ok(
            searchPane.querySelector("mark.search-match-highlight"),
            "Search drawer must safely wrap query matches in <mark class=\"search-match-highlight\">"
        );

        // 5. Cross-entity block lookup autocomplete and disableFormatShortcuts in Raw mode.
        const trigger = extractLinkTrigger(`See [[${CORE_DESIGN_ENTITY_ID}:tXt`, 22);
        assert.equal(trigger?.isBlockLookup, true);
        assert.equal(trigger?.entityQuery, CORE_DESIGN_ENTITY_ID);
        assert.equal(trigger?.blockQuery, "tXt");
        const candidates = filterLinkCandidates(
            [
                { directive: "document", id: WELCOME_ENTITY_ID, relativePath: "Welcome.nom", titlePlain: "Welcome" },
                { directive: "document", id: CORE_DESIGN_ENTITY_ID, relativePath: "Core Design.nom", titlePlain: "Core Design" },
            ],
            [],
            WELCOME_ENTITY_ID,
            trigger,
            10,
            [makeBlock("text", "tXt9", [{ arguments: [{ kind: "quoted", value: "Remote block" }], name: "body" }])],
            "Core Design"
        );
        assert.equal(candidates.length, 1);
        assert.equal(candidates[0].entityId, CORE_DESIGN_ENTITY_ID);
        assert.equal(candidates[0].blockId, "tXt9");

        // Verify Raw mode autocomplete disables bold/italic format shortcuts while preserving [[ insertion.
        const rawField = doc.createElement("textarea");
        rawField.value = "hello";
        rawField.selectionStart = 0;
        rawField.selectionEnd = 5;
        const popover = doc.createElement("div");
        const ac = createLinkAutocomplete({
            documentObject: doc,
            getActiveBlocks: () => [],
            getActiveEntityId: () => WELCOME_ENTITY_ID,
            getEntities: () => [],
            popoverElement: popover,
        });
        ac.registerField(rawField, () => {}, { disableFormatShortcuts: true });
        doc.dispatchEvent({ ctrlKey: true, key: "b", target: rawField, type: "keydown" });
        assert.equal(
            rawField.value,
            "hello",
            "Ctrl+B must not inject **bold** markers when disableFormatShortcuts is true"
        );
        ac.dispose();

        // Sanity check formatRawNomText preserves valid formatting without throwing.
        assert.ok(formatRawNomText(`NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n}\n`, 4).includes("NOM 1.0.0"));
    } finally {
        app.dispose();
    }
});

test("legacy app-base session state transparently migrates into app-docs on vault restore", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const transport = createFakeTransport();
    const persistedSnapshot = {
        plugins: {
            "app-base": {
                data: {
                    collapsedFolders: [],
                    explorer: { filterDirective: "all", searchQuery: "" },
                    windows: {
                        "win-legacy-1": {
                            rightPanelFilters: { backlinks: "", outgoing: "", outline: "" },
                            view: {
                                editMode: true,
                                entityId: CORE_DESIGN_ENTITY_ID,
                                history: [CORE_DESIGN_ENTITY_ID],
                                historyIndex: 0,
                                kind: "entity",
                                rawMode: false,
                                scrollTop: 0,
                            },
                        },
                    },
                },
                updatedUtc: "2026-12-21T00:00:00Z",
                version: APP_BASE_STATE_VERSION,
            },
        },
        shell: {
            data: {
                activeWorkspaceId: 1,
                headerVisibility: "auto",
                nextWindowSequence: 2,
                version: 2,
                visibleWorkspaceCount: 5,
                windows: [
                    {
                        dirty: false,
                        drawerState: {
                            activeBottomViewId: null,
                            activeLeftViewId: "files",
                            activeRightViewId: "backlinks",
                            bottomHeightPx: 180,
                            bottomOpen: false,
                            leftOpen: false,
                            leftWidthPx: 228,
                            rightOpen: false,
                            rightWidthPx: 236,
                        },
                        icon: "workspace",
                        pluginId: "app-base",
                        title: "Workspace",
                        typeId: "app-base:nom-workspace",
                        windowId: "win-legacy-1",
                        workspaceId: 1,
                    },
                ],
                workspaces: [
                    {
                        focusedWindowId: "win-legacy-1",
                        id: 1,
                        label: null,
                        layoutMode: "tiled",
                        mruWindowIds: ["win-legacy-1"],
                        nodes: [{ id: "leaf:win-legacy-1", type: "leaf", windowId: "win-legacy-1" }],
                        rootNodeId: "leaf:win-legacy-1",
                    },
                ],
            },
            updatedUtc: "2026-12-21T00:00:00Z",
            version: 2,
        },
    };
    transport.getWorkspaceState = async () => JSON.parse(JSON.stringify(persistedSnapshot));
    transport.getConfig = async () => ({
        modules: {
            app: {
                restore_workspace_state: true,
            },
            editor: {
                auto_format: true,
                auto_indent: true,
                tab_width: 4,
            },
            history: {
                enabled: true,
                max_age_days: 30,
                max_entries_per_document: 50,
                max_total_bytes: 100 * 1024 * 1024,
            },
        },
        plugins: {},
    });
    const app = mountApp({ documentObject: doc, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        const migratedWindow = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
        assert.ok(
            migratedWindow,
            "Legacy app-base:nom-workspace layout entry must migrate to app-docs:documents"
        );
        assert.equal(
            migratedWindow.querySelector("#doc-id-badge")?.textContent,
            CORE_DESIGN_ENTITY_ID,
            "Legacy plugins[\"app-base\"] document state must restore into app-docs"
        );
        assert.equal(
            createAppBasePluginDescriptor().id,
            "app-docs",
            "Harness descriptor must represent renamed Core plugin app-docs"
        );
        assert.ok(TASK_TEMPLATE_ENTITY_ID.length === 10);
    } finally {
        app.dispose();
    }
});
