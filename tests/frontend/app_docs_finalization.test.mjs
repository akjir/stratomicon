// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createLinkAutocomplete } from "../../plugins/core/app-docs/ui/autocomplete.js";
import { registerCoreEventHandlers } from "../../plugins/core/app-docs/ui/core_event_handlers.js";
import {
    extractLinkTrigger,
    filterLinkCandidates,
    sanitizeRestoredFileAgainstTombstones,
} from "../../plugins/core/app-docs/ui/editor_model.js";
import {
    classifySingleEntityPatch,
    tryExecuteStructuredPatch,
} from "../../plugins/core/app-docs/ui/entity_patch_diff.js";
import { computeLineDiff } from "../../plugins/core/app-docs/ui/history_drawer_view.js";
import { openVaultFileByPath } from "../../plugins/core/app-docs/ui/pane_loader.js";
import { formatRawNomText } from "../../plugins/core/app-docs/ui/raw_editor_editing.js";
import { createUndoHistoryController } from "../../plugins/core/app-docs/ui/undo_history_controller.js";
import { APP_BASE_STATE_VERSION } from "../../plugins/core/app-docs/ui/workspace_session_state.js";
import * as appSyncPluginModule from "../../plugins/core/app-sync/ui/app-sync.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createAppBasePluginDescriptor,
    createFakeTransport,
    expandFileTreeFolder,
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
    description: "Mandatory core WebDAV synchronization settings and conflict center.",
    enabled: true,
    globalReadDomains: ["global", "sync"],
    globalWriteDomains: ["sync"],
    id: "app-sync",
    name: "Sync",
    origin: "core",
    permissions: ["settings:read", "settings:write", "sync:manage"],
    required: true,
    riskLevel: "low",
    rulesets: [],
    status: "active",
    trustProfile: {
        approvalRequired: false,
        approved: true,
        hostCapabilities: [],
        permissions: ["settings:read", "settings:write", "sync:manage"],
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
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function createVirtualClock() {
    let nowMs = 0;
    let nextId = 1;
    /** @type {Map<number, { callback: () => void, dueMs: number }>} */
    const entries = new Map();
    return {
        advance(deltaMs) {
            nowMs += Math.max(0, Number(deltaMs) || 0);
            while (true) {
                let earliestId = null;
                let earliestDue = Number.POSITIVE_INFINITY;
                for (const [id, entry] of entries.entries()) {
                    if (entry.dueMs <= nowMs && entry.dueMs < earliestDue) {
                        earliestDue = entry.dueMs;
                        earliestId = id;
                    }
                }
                if (earliestId === null) {
                    break;
                }
                const entry = entries.get(earliestId);
                entries.delete(earliestId);
                entry?.callback();
            }
        },
        clearTimeout(id) {
            entries.delete(id);
        },
        setTimeout(callback, delayMs = 0) {
            const id = nextId;
            nextId += 1;
            const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
            entries.set(id, { callback, dueMs: nowMs + safeDelay });
            return /** @type {any} */ (id);
        },
    };
}

function createWindowFocusMockGlobal(doc, clock = null) {
    return createMockGlobalObject({
        ...(clock ? { clearTimeout: clock.clearTimeout, setTimeout: clock.setTimeout } : {}),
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
        const { StratomiconMediaViewer } = await import(
            "../../plugins/core/app-media/ui/app-media.js?mock-element=1"
        );
        const viewer = new StratomiconMediaViewer();
        viewer.tagName = "STRATOMICON-MEDIA-VIEWER";
        viewer.ownerDocument = doc;
        doc.body.appendChild(viewer);

        const svgBase64 = Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"></svg>'
        ).toString("base64");
        let externalOpenedCount = 0;
        const abortController = new AbortController();

        viewer.setPluginContext({
            file: {
                fileName: "diagram.svg",
                relativePath: "assets/diagram.svg",
                sizeBytes: 2048,
            },
            pluginId: "app-media",
            signal: abortController.signal,
            transport: {
                openFileExternally: async () => {
                    externalOpenedCount += 1;
                    return null;
                },
                readVaultFileBase64: async () => ({
                    bytesBase64: svgBase64,
                    mimeType: "image/svg+xml",
                    relativePath: "assets/diagram.svg",
                    sizeBytes: 2048,
                }),
            },
        });
        await flushMicrotasks();

        const img = viewer.querySelector("img.media-viewer-img");
        const stage = viewer.querySelector(".media-viewer-stage");
        assert.ok(img, "media viewer must render an <img> element even for .svg assets");
        assert.ok(stage, "media viewer must render .media-viewer-stage");
        assert.equal(stage.querySelectorAll("svg").length, 0, "media viewer stage must never inject inline <svg> DOM");
        assert.equal(img.src, "blob:mock-1", "image src must use a safe Blob URL");
        assert.equal(createdUrls.length, 1);

        // Simulate image load with natural dimensions.
        img.naturalWidth = 640;
        img.naturalHeight = 480;
        img.dispatchEvent({ type: "load" });
        const meta = viewer.querySelector(".media-viewer-meta-bar");
        assert.ok(meta.textContent.includes("640 × 480"), "meta readout must include natural dimensions");

        // Zoom controls, 100%, fit, and backdrop cycle.
        viewer.querySelector('[data-action="actual"]').dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".media-viewer-zoom-readout").textContent, "100%");
        assert.equal(img.style.width, "640px");

        viewer.querySelector('[data-action="zoom-in"]').dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".media-viewer-zoom-readout").textContent, "125%");
        assert.equal(img.style.width, "800px");

        viewer.querySelector('[data-action="fit"]').dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".media-viewer-zoom-readout").textContent, "Fit");

        const openMoreMenuItem = (actionName) => {
            let item = viewer.querySelector(`[data-action="${actionName}"]`);
            if (!item) {
                viewer.querySelector('[data-action="more"]')?.dispatchEvent({ type: "click" });
                item = doc.querySelector(`[data-action="${actionName}"]`);
            }
            return item;
        };

        const backdropBtn = openMoreMenuItem("backdrop");
        assert.ok(backdropBtn, "media viewer must expose backdrop toggle control");
        backdropBtn.dispatchEvent({ type: "click" });
        assert.equal(viewer.querySelector(".media-viewer-stage").dataset.checkerboard, "true");

        const openExternalBtn = openMoreMenuItem("open-external");
        assert.ok(openExternalBtn, "media viewer must expose open-external action");
        openExternalBtn.dispatchEvent({ type: "click" });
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
        if (firstWin.querySelector(".tile-drawer-left")?.hidden) {
            firstWin.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
            await flushMicrotasks();
        }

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
        expandFileTreeFolder(firstWin, "scratch");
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
            transport.calls.pluginSettingsSet.some(
                (call) =>
                    call.scope?.kind === "global" &&
                    call.scope?.name === "history" &&
                    call.key === "max_entries_per_document" &&
                    call.value === 75
            ),
            "Updating history retention must persist via pluginSettingsSet on global:history scope"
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
    const clock = createVirtualClock();
    const globalObject = createWindowFocusMockGlobal(doc, clock);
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
        clock.advance(260);
        await flushMicrotasks();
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
                    expandedFolders: [],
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
    transport.getSettings = async () => ({
        device: {
            global: {
                app: { restore_workspace_state: true },
                editor: { auto_format: true, auto_indent: true, tab_width: 4 },
                history: {
                    enabled: true,
                    max_age_days: 30,
                    max_entries_per_document: 50,
                    max_total_bytes: 100 * 1024 * 1024,
                },
            },
            plugins: {},
        },
        devicePath: "/tmp/settings.json",
        effective: {
            global: {
                app: { restore_workspace_state: true },
                editor: { auto_format: true, auto_indent: true, tab_width: 4 },
                history: {
                    enabled: true,
                    max_age_days: 30,
                    max_entries_per_document: 50,
                    max_total_bytes: 100 * 1024 * 1024,
                },
            },
            plugins: {},
        },
        vaultLocal: { global: {}, plugins: {} },
        vaultLocalPath: "/tmp/vault-local/settings.json",
        vaultShared: { global: {}, plugins: {} },
        vaultSharedPath: "/tmp/demo-vault/.stratomicon/config.nom",
        vaultSharedWarning: null,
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

test("tombstone-enforcing Undo restores deleted blocks under fresh Base62 IDs across Toast Undo, Apply template (Replace) Ctrl+Z, and Redo/Undo", async (t) => {
    // 1. Direct helper check for sanitizeRestoredFileAgainstTombstones.
    const candidateSnapshot = {
        deleted: [{ blockId: "oldDel", deletedAt: "2026-12-20T00:00:00Z" }],
        entity: {
            blocks: [
                makeBlock("text", "keep01", [{ arguments: [{ kind: "quoted", value: "Keep" }], name: "body" }]),
                makeBlock("text", "delB01", [{ arguments: [{ kind: "quoted", value: "Restored" }], name: "body" }]),
            ],
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-29T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };
    const onDiskWithTombstone = {
        deleted: [{ blockId: "delB01", deletedAt: "2026-12-30T00:00:00Z" }],
        entity: {
            blocks: [
                makeBlock("text", "keep01", [{ arguments: [{ kind: "quoted", value: "Keep" }], name: "body" }]),
            ],
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-30T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };
    const sanitized = sanitizeRestoredFileAgainstTombstones(candidateSnapshot, onDiskWithTombstone);
    assert.equal(sanitized.deleted.some((rec) => rec.blockId === "delB01"), true);
    assert.equal(sanitized.deleted.some((rec) => rec.blockId === "oldDel"), true);
    assert.equal(sanitized.entity.blocks[0].id, "keep01");
    assert.notEqual(sanitized.entity.blocks[1].id, "delB01");
    assert.equal(sanitized.entity.blocks[1].id.length, 6);

    // 2. End-to-end mountApp test with strict Rust NOM-SYNC-008 tombstone enforcement!
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(doc);
    const baseTransport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });
    /** @type {Map<string, Map<string, string>>} */
    const tombstonesByEntity = new Map();
    const getEntityTombstones = (entityId) => {
        let map = tombstonesByEntity.get(entityId);
        if (!map) {
            map = new Map();
            tombstonesByEntity.set(entityId, map);
        }
        return map;
    };
    const attachTombstones = (detail) => {
        const map = getEntityTombstones(detail.file.entity.id);
        detail.file.deleted = Array.from(map.entries(), ([blockId, deletedAt]) => ({
            blockId,
            deletedAt,
        }));
        return detail;
    };
    const assertNoTombstoneCollision = (entityId, blocks) => {
        const active = getEntityTombstones(entityId);
        for (const block of blocks ?? []) {
            if (active.has(block.id)) {
                throw new Error(`NOM-SYNC-008 DuplicateIdentifier: reused active tombstone ${block.id}`);
            }
        }
    };
    const transport = {
        ...baseTransport,
        async appendBlock(request) {
            if (request.block?.id) {
                assertNoTombstoneCollision(request.entityId, [request.block]);
            }
            return baseTransport.appendBlock(request);
        },
        async deleteBlock(request) {
            const res = await baseTransport.deleteBlock(request);
            getEntityTombstones(request.entityId).set(request.blockId, "2026-12-30T01:00:00Z");
            return res;
        },
        async getEntity(entityId) {
            return attachTombstones(await baseTransport.getEntity(entityId));
        },
        async insertBlockAfter(request) {
            if (request.block?.id) {
                assertNoTombstoneCollision(request.entityId, [request.block]);
            }
            return baseTransport.insertBlockAfter(request);
        },
        async saveEntity(file, expectedRevision) {
            const entityId = file.entity.id;
            const prev = await baseTransport.getEntity(entityId);
            assertNoTombstoneCollision(entityId, file.entity.blocks);
            const active = getEntityTombstones(entityId);
            const nextIds = new Set(file.entity.blocks.map((b) => b.id));
            for (const prevBlock of prev.file.entity.blocks) {
                if (!nextIds.has(prevBlock.id)) {
                    active.set(prevBlock.id, "2026-12-30T01:05:00Z");
                }
            }
            const nextPayload = JSON.parse(JSON.stringify(file));
            nextPayload.deleted = Array.from(active.entries(), ([blockId, deletedAt]) => ({
                blockId,
                deletedAt,
            }));
            return attachTombstones(await baseTransport.saveEntity(nextPayload, expectedRevision));
        },
    };

    const app = mountApp({ documentObject: doc, globalObject, transport });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    firstWin.querySelector("#mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    // 2a. Remove block -> Toast Undo must succeed against NOM-SYNC-008 with fresh Base62 ID!
    const beforeRemove = await transport.getEntity(WELCOME_ENTITY_ID);
    const removedBlockId = beforeRemove.file.entity.blocks[0].id;
    firstWin.querySelector(`[data-block-id="${removedBlockId}"]`).dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const removeBtn = Array.from(firstWin.querySelectorAll(".block-editor-tools button")).find(
        (btn) => btn.textContent === "Remove"
    );
    assert.equal(Boolean(removeBtn), true);
    removeBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(
        getEntityTombstones(WELCOME_ENTITY_ID).has(removedBlockId),
        true,
        "Removing a block must record an active tombstone"
    );
    const toastUndoBtn = doc.querySelectorAll(".tile-toast-undo").at(-1);
    assert.equal(Boolean(toastUndoBtn), true, "Remove block must expose Toast Undo");
    toastUndoBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const afterToastUndo = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(
        afterToastUndo.file.entity.blocks.length,
        beforeRemove.file.entity.blocks.length,
        "Toast Undo must restore the deleted block even under NOM-SYNC-008 tombstone enforcement"
    );
    assert.notEqual(
        afterToastUndo.file.entity.blocks[0].id,
        removedBlockId,
        "Restored block must allocate a fresh Base62 ID disjoint from the active tombstone"
    );
    assert.equal(
        afterToastUndo.file.deleted.some((rec) => rec.blockId === removedBlockId),
        true,
        "Active tombstone must be retained after Toast Undo"
    );

    // 2b. Apply template (Replace) -> Ctrl+Z Undo -> Ctrl+Shift+Z Redo -> Ctrl+Z Undo!
    const beforeReplace = await transport.getEntity(WELCOME_ENTITY_ID);
    const replacedIds = beforeReplace.file.entity.blocks.map((b) => b.id);
    const workspaceScroll = firstWin.querySelector("#workspace-scroll");
    workspaceScroll.dispatchEvent({ clientX: 500, clientY: 300, type: "contextmenu" });
    await flushMicrotasks();
    const applyTplMenu = Array.from(doc.querySelectorAll(".context-menu-item")).find(
        (item) => (item.textContent ?? "").trim() === "Apply template..."
    );
    assert.equal(Boolean(applyTplMenu), true, "Workspace menu must expose Apply template...");
    applyTplMenu.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const replaceBtn = doc.querySelector('[data-apply-mode="replace"]');
    assert.equal(Boolean(replaceBtn), true, "Apply template dialog must expose Replace mode");
    replaceBtn.dispatchEvent({ type: "click" });
    const applyForm = doc.querySelector(".template-dialog-form");
    applyForm.dispatchEvent({ type: "submit" });
    await flushMicrotasks();
    await flushMicrotasks();

    const afterReplace = await transport.getEntity(WELCOME_ENTITY_ID);
    for (const oldId of replacedIds) {
        assert.equal(
            afterReplace.file.deleted.some((rec) => rec.blockId === oldId),
            true,
            `Apply template (Replace) must tombstone replaced block ${oldId}`
        );
    }

    // Ctrl+Z undoes Replace -> restores all replaced blocks with fresh IDs while keeping tombstones!
    doc.dispatchEvent({ ctrlKey: true, key: "z", type: "keydown" });
    await flushMicrotasks();
    await flushMicrotasks();
    const afterCtrlZ = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(
        afterCtrlZ.file.entity.blocks.length,
        beforeReplace.file.entity.blocks.length,
        "Ctrl+Z after Apply template (Replace) must restore replaced block count"
    );
    for (const restoredBlock of afterCtrlZ.file.entity.blocks) {
        assert.equal(
            replacedIds.includes(restoredBlock.id),
            false,
            "Restored blocks must receive fresh IDs avoiding active tombstones"
        );
    }

    // Ctrl+Shift+Z Redo -> re-applies template blocks under fresh IDs (no tombstone collision)!
    doc.dispatchEvent({ ctrlKey: true, key: "Z", shiftKey: true, type: "keydown" });
    await flushMicrotasks();
    await flushMicrotasks();
    const afterRedo = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(
        afterRedo.file.entity.blocks.length,
        afterReplace.file.entity.blocks.length,
        "Ctrl+Shift+Z Redo must succeed cleanly against NOM-SYNC-008 tombstones"
    );
});

test("createUndoHistoryController serializes concurrent undo() calls FIFO, flushes inline edits, and enforces a 20-entity LRU bound", async () => {
    const makeDocFile = (entityId, body) => ({
        deleted: [],
        entity: {
            blocks: [
                makeBlock("text", "b00001", [{ arguments: [{ kind: "quoted", value: body }], name: "body" }]),
            ],
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: entityId,
            modified: "2026-12-30T00:00:00Z",
        },
        nomVersion: "1.0.0",
    });

    const saveOrder = [];
    let activeEntityId = "e000000001";
    const filesByEntity = new Map([
        [activeEntityId, makeDocFile(activeEntityId, "v3")],
    ]);
    let inFlightSaves = 0;
    let maxConcurrentSaves = 0;
    let flushedInlineCount = 0;

    const pane = {
        get activeDetail() {
            return {
                file: filesByEntity.get(activeEntityId),
                revision: "rev-1",
            };
        },
        editMode: true,
        inlineTarget: { blockId: "b00001", focusHint: null, kind: "block" },
        paneId: "win-1",
        rawMode: false,
    };
    const runtime = /** @type {any} */ ({
        disposed: false,
        getPane: () => pane,
        state: { inFlightSavePromise: null, vaultGeneration: 1 },
        transport: {},
    });
    const controllers = /** @type {any} */ ({
        inline: {
            async ensureInlineCommitted() {
                flushedInlineCount += 1;
                pane.inlineTarget = null;
                return true;
            },
        },
        save: {
            isAliasesDirty: () => false,
            isStructuredDirty: () => false,
            isTagsDirty: () => false,
            isTitleDirty: () => false,
            async saveStructuredEntity(nextFile) {
                inFlightSaves += 1;
                maxConcurrentSaves = Math.max(maxConcurrentSaves, inFlightSaves);
                const nextBody = nextFile.entity.blocks[0].children[0].arguments[0].value;
                await new Promise((resolve) => setTimeout(resolve, 1));
                saveOrder.push(nextBody);
                filesByEntity.set(nextFile.entity.id, JSON.parse(JSON.stringify(nextFile)));
                inFlightSaves -= 1;
                return true;
            },
            async waitForInFlightSave() {},
        },
    });

    const undoController = createUndoHistoryController(runtime, controllers);
    undoController.recordMutation({
        afterFile: makeDocFile(activeEntityId, "v2"),
        beforeFile: makeDocFile(activeEntityId, "v1"),
        entityId: activeEntityId,
        label: "edit 1",
    });
    undoController.recordMutation({
        afterFile: makeDocFile(activeEntityId, "v3"),
        beforeFile: makeDocFile(activeEntityId, "v2"),
        entityId: activeEntityId,
        label: "edit 2",
    });

    // Fire two concurrent undo() calls -> must flush inline edit and execute strictly FIFO (v2 then v1)!
    const [firstOk, secondOk] = await Promise.all([
        undoController.undo("win-1"),
        undoController.undo("win-1"),
    ]);
    assert.equal(firstOk, true);
    assert.equal(secondOk, true);
    assert.equal(flushedInlineCount, 1, "Active inline edit must be flushed before stepping");
    assert.equal(maxConcurrentSaves, 1, "Concurrent undo() calls must serialize without overlapping saves");
    assert.deepEqual(saveOrder, ["v2", "v1"], "Concurrent undo() calls must restore strictly in FIFO order");

    // 20-entity LRU eviction: record 20 entities, refresh e000000001, then record entity 21 -> e000000002 is evicted!
    undoController.clearAll();
    for (let index = 1; index <= 20; index += 1) {
        const id = `e${String(index).padStart(9, "0")}`;
        filesByEntity.set(id, makeDocFile(id, "after"));
        undoController.recordMutation({
            afterFile: makeDocFile(id, "after"),
            beforeFile: makeDocFile(id, "before"),
            entityId: id,
            label: `edit ${index}`,
        });
    }
    // Touch e000000001 so e000000002 becomes least recently used.
    undoController.recordMutation({
        afterFile: makeDocFile("e000000001", "after-2"),
        beforeFile: makeDocFile("e000000001", "after"),
        entityId: "e000000001",
        label: "refresh 1",
    });
    const entity21 = "e000000021";
    filesByEntity.set(entity21, makeDocFile(entity21, "after"));
    undoController.recordMutation({
        afterFile: makeDocFile(entity21, "after"),
        beforeFile: makeDocFile(entity21, "before"),
        entityId: entity21,
        label: "edit 21",
    });

    activeEntityId = "e000000001";
    assert.equal(undoController.canUndo("win-1"), true, "Recently refreshed entity 1 must survive LRU eviction");
    activeEntityId = "e000000002";
    assert.equal(undoController.canUndo("win-1"), false, "Least-recently-used entity 2 must be evicted at >20 entities");
    activeEntityId = entity21;
    assert.equal(undoController.canUndo("win-1"), true, "Newest entity 21 must be retained");
});

test("core_event_handlers deduplicates core:index:rebuilt and index:rebuilt into one catalog reload and one clean-pane reload", async (t) => {
    const runOrderCheck = async (order) => {
        const clock = createVirtualClock();
        const listeners = new Map();
        let catalogReloadCount = 0;
        let getEntityCount = 0;
        const pane = {
            activeDetail: {
                file: {
                    deleted: [],
                    entity: {
                        blocks: [],
                        directive: "document",
                        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                        id: WELCOME_ENTITY_ID,
                        modified: "2026-12-30T00:00:00Z",
                    },
                    nomVersion: "1.0.0",
                },
                rawNom: "NOM 1.0.0\n",
                relativePath: "Welcome.nom",
                revision: "rev-1",
            },
            activeInvalidNom: null,
            activeVaultFile: null,
            document: null,
            draftFile: null,
            editMode: false,
            externalChangeConflict: null,
            paneId: "win-1",
            rawMode: false,
            viewport: null,
        };
        const runtime = /** @type {any} */ ({
            autocomplete: { close() {} },
            disposed: false,
            getPane: () => pane,
            getVisiblePanes: () => [pane],
            globalObject: clock,
            ownedContainers: new Set(),
            shell: {
                on(topic, handler) {
                    listeners.set(topic, handler);
                    return () => listeners.delete(topic);
                },
            },
            state: {
                allEntities: [],
                catalogResyncInFlight: null,
                catalogResyncQueued: false,
                entityLookup: new Map(),
                entityPathLookup: new Map(),
                entityRevisions: new Map(),
                inFlightSavePromise: null,
                indexRebuildSyncInFlight: null,
                lastHandledRebuildSeq: 0,
                lastObservedEventSeq: 0,
                pendingActiveEntityRefresh: false,
                pendingActiveFileRefresh: false,
                pendingActiveLinksRefresh: false,
                pendingFullCatalogResync: false,
                pendingHydrateEntityIds: new Set(),
                reactiveRefreshTimerId: null,
                vaultFiles: [],
                vaultFolders: [],
                vaultGeneration: 1,
            },
            transport: {
                async getEntity() {
                    getEntityCount += 1;
                    await flushMicrotasks();
                    return JSON.parse(JSON.stringify(pane.activeDetail));
                },
            },
        });
        const controllers = /** @type {any} */ ({
            explorer: {
                rebuildLookupAndSelectors() {},
                renderFileTree() {},
                syncRightPanelViews() {},
            },
            navigation: { syncWindowShellMeta() {} },
            reactive: { hideExternalChangeBanner() {} },
            renderer: { renderActiveWorkspace() {} },
            save: {
                clearAutoSaveTimer() {},
                clearRawValidationTimer() {},
                isPaneNomDirty: () => false,
                async refreshCatalogAndStats() {
                    catalogReloadCount += 1;
                    await flushMicrotasks();
                },
                setNotice() {},
            },
        });
        const disposers = [];
        registerCoreEventHandlers(runtime, controllers, disposers);
        t.after(() => {
            if (runtime.state.reactiveRefreshTimerId !== null) {
                clearTimeout(runtime.state.reactiveRefreshTimerId);
            }
            for (const dispose of disposers) {
                dispose();
            }
        });

        const coreHandler = listeners.get("core:index:rebuilt");
        const shellHandler = listeners.get("index:rebuilt");
        if (order === "core-first") {
            coreHandler({ event: { type: "index_rebuilt" }, seq: 7 });
            await shellHandler({ snapshot: null });
        } else {
            const shellPromise = shellHandler({ snapshot: null });
            coreHandler({ event: { type: "index_rebuilt" }, seq: 8 });
            await shellPromise;
        }
        clock.advance(100);
        await flushMicrotasks();

        assert.equal(
            catalogReloadCount,
            1,
            `Order ${order} must trigger at most 1 catalog reload`
        );
        assert.equal(
            getEntityCount,
            1,
            `Order ${order} must trigger at most 1 clean-pane reload`
        );
    };

    await runOrderCheck("core-first");
    await runOrderCheck("shell-first");
});

test("openVaultFileByPath delegates non-.nom files to authoritative shell.openVaultFile while keeping .nom and preloaded opened payloads intact", async () => {
    const shellOpenCalls = [];
    const focusedWindowIds = [];
    const transportOpenCalls = [];
    const openedEntities = [];
    const displayedVaultFiles = [];
    const pane = {
        activeDetail: null,
        activeInvalidNom: null,
        activeVaultFile: null,
        document: null,
        draftFile: null,
        editMode: false,
        paneId: "win-2",
        rawMode: false,
        viewId: "win:win-2",
        viewport: null,
    };
    const runtime = /** @type {any} */ ({
        autocomplete: { close() {} },
        disposed: false,
        getPane: (id) => (id === "win-2" || id === null || id === undefined ? pane : null),
        markSessionStateDirty() {},
        shell: {
            focusWindow(windowId) {
                focusedWindowIds.push(windowId);
            },
            async openVaultFile(relativePath, options) {
                shellOpenCalls.push({ options, relativePath });
                return true;
            },
        },
        state: {
            expandedFolders: new Set(),
            vaultGeneration: 1,
            workspace: {
                focusedPaneId: "win-2",
                panes: {
                    "win-2": {
                        editMode: false,
                        entityId: null,
                        highlightedBlockId: null,
                        history: [],
                        historyIndex: -1,
                        rawMode: false,
                        scrollTop: 0,
                        vaultFilePath: null,
                    },
                },
            },
        },
        transport: {
            async openVaultFile(relativePath) {
                transportOpenCalls.push(relativePath);
                return {
                    detail: {
                        file: {
                            deleted: [],
                            entity: {
                                blocks: [],
                                directive: "document",
                                fields: [],
                                id: WELCOME_ENTITY_ID,
                                modified: "2026-12-30T00:00:00Z",
                            },
                            nomVersion: "1.0.0",
                        },
                        relativePath,
                    },
                    kind: "nom_entity",
                    relativePath,
                };
            },
        },
        windows: new Map([["win-2", pane]]),
    });
    const controllers = /** @type {any} */ ({
        navigation: {
            openEntityInNewWindow() {},
        },
        reactive: { hideExternalChangeBanner() {} },
        renderer: {
            disposeActiveDisplayView() {},
            renderActiveVaultFilePane() {
                displayedVaultFiles.push(pane.activeVaultFile?.relativePath ?? null);
            },
        },
        save: {
            clearAutoSaveTimer() {},
            clearRawValidationTimer() {},
            ensureActiveChangesSaved: async () => true,
            setNotice() {},
        },
    });

    // 1. Non-.nom vault file with opened === null delegates to shell.openVaultFile!
    await openVaultFileByPath(runtime, controllers, "assets/photo.png", {
        inNewWindow: true,
        paneId: "win-2",
        placement: "right",
    });
    assert.deepEqual(shellOpenCalls, [
        {
            options: { newWindow: true, placement: "right", targetWindowId: "win-2" },
            relativePath: "assets/photo.png",
        },
    ]);
    assert.equal(transportOpenCalls.length, 0);

    // 2. Non-.nom vault file with preloaded opened !== null renders directly without re-entering shell.openVaultFile!
    await openVaultFileByPath(runtime, controllers, "notes/readme.txt", {
        opened: /** @type {any} */ ({
            content: "Hello",
            fileName: "readme.txt",
            folderPath: "notes",
            kind: "raw_text",
            relativePath: "notes/readme.txt",
            revision: "rev-txt-1",
            sizeBytes: 5,
        }),
        paneId: "win-2",
    });
    assert.equal(shellOpenCalls.length, 1, "Preloaded opened payload must not re-delegate to shell.openVaultFile");
    assert.deepEqual(displayedVaultFiles, ["notes/readme.txt"]);

    // 3. .nom file stays handled locally without delegating to shell.openVaultFile!
    runtime.transport.getEntity = async () => {
        openedEntities.push(WELCOME_ENTITY_ID);
        return {
            file: {
                deleted: [],
                entity: {
                    blocks: [],
                    directive: "document",
                    fields: [],
                    id: WELCOME_ENTITY_ID,
                    modified: "2026-12-30T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            rawNom: "NOM 1.0.0\n",
            relativePath: "Welcome.nom",
            revision: "rev-nom-1",
        };
    };
    await openVaultFileByPath(runtime, controllers, "Welcome.nom", { paneId: "win-2" });
    assert.equal(shellOpenCalls.length, 1, ".nom file opening must remain direct");
    assert.deepEqual(transportOpenCalls, ["Welcome.nom"]);
    assert.ok(focusedWindowIds.includes("win-2"));
});

test("app-docs.css enforces explicit :focus-visible accent rings, .is-clipboard-cut opacity, dead conflict pruning, and scoped reduced motion", () => {
    const css = readFileSync(
        new URL("../../plugins/core/app-docs/ui/app-docs.css", import.meta.url),
        "utf8"
    );
    assert.equal(
        /\.is-clipboard-cut\s*\{\s*opacity:\s*0\.5;\s*\}/.test(css),
        true,
        "app-docs.css must define .is-clipboard-cut { opacity: 0.5; }"
    );
    for (const selector of [
        ".block-reorder-handle:focus-visible",
        ".block-insert-handle:focus-visible",
        ".hover-preview-title-btn:focus-visible",
        ".tree-rename-input:focus-visible",
        ".quick-switcher-input:focus-visible",
    ]) {
        const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const blockPattern = new RegExp(`${escaped}\\s*\\{[^}]*outline:\\s*2px solid var\\(--accent\\);`);
        assert.equal(
            blockPattern.test(css),
            true,
            `app-docs.css must define explicit accent :focus-visible outline for ${selector}`
        );
    }
    for (const prunedSelector of [
        ".conflict-status-pill",
        ".conflict-overview-time",
        ".conflict-block-choice-group",
        ".conflict-choice-btn",
        ".conflict-base-details",
    ]) {
        assert.equal(
            css.includes(prunedSelector),
            false,
            `app-docs.css must prune dead sync conflict selector ${prunedSelector}`
        );
    }
    assert.equal(css.includes(".conflict-dialog-root"), true);
    assert.equal(css.includes(".conflict-inline-error"), true);

    const reducedMotionMatch = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/);
    assert.equal(Boolean(reducedMotionMatch), true, "app-docs.css must define reduced-motion media query");
    const reducedBody = reducedMotionMatch[1];
    const selectorLines = reducedBody
        .split("{")[0]
        .split(",")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    assert.equal(selectorLines.length > 0, true);
    for (const selectorLine of selectorLines) {
        assert.equal(
            selectorLine.startsWith('html:not([data-motion="no-preference"]) '),
            true,
            `Reduced-motion selector must scope with html:not([data-motion="no-preference"]): ${selectorLine}`
        );
    }
});
