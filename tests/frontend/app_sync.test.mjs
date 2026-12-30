// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for Stratomicon's mandatory Core `app-sync` (`0.1.0`) plugin:
 * Top Bar sync/conflict status pill, Settings -> Sync WebDAV form (write-only credentials,
 * connection test, manual sync), and Sync Conflict Center via `shell.showDialog`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import { activate as activateAppSync } from "../../plugins/core/app-sync/ui/app-sync.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

function createAppSyncHarness(overrides = {}) {
    const documentObject = createMockDocument();
    const listeners = new Map();
    const emittedEvents = [];
    const notifications = [];
    const dialogHandles = [];
    const openedSettingsTabs = [];
    let topBarRegistration = null;
    let settingsRegistration = null;
    let currentDialog = null;

    const state = {
        config: {
            allowInsecureLocalHttp: false,
            basePath: "/vault",
            configured: true,
            enabled: true,
            hasCredentials: true,
            syncIntervalSeconds: 300,
            syncMode: "manual",
            url: "https://dav.example.com/files",
            username: "alice",
        },
        conflictDetail: {
            allowedStrategies: ["keep_local", "keep_remote", "apply_manual_merge"],
            base: {
                byteSize: 40,
                exists: true,
                isBinary: false,
                path: "notes/plan.nom",
                revision: "sha256:base1234567890",
                text: "base text",
                truncated: false,
            },
            blockDiffs: [
                {
                    baseText: "text blk001 {\n    content \"Base\"\n}",
                    blockId: "blk001",
                    directive: "text",
                    localDeletedAt: null,
                    localModified: "2026-12-25T10:00:00Z",
                    localText: "text blk001 {\n    content \"Local\"\n}",
                    remoteDeletedAt: null,
                    remoteModified: "2026-12-25T10:01:00Z",
                    remoteText: "text blk001 {\n    content \"Remote\"\n}",
                    status: "modified_both",
                },
            ],
            currentLocalExists: true,
            currentLocalRevision: "sha256:local1234567890",
            isNom: true,
            local: {
                byteSize: 45,
                exists: true,
                isBinary: false,
                path: "notes/plan.nom",
                revision: "sha256:local1234567890",
                text: "local text",
                truncated: false,
            },
            localChangedSinceDetection: false,
            remote: {
                byteSize: 46,
                exists: true,
                isBinary: false,
                path: "notes/plan.nom",
                revision: "sha256:remote1234567890",
                text: "remote text",
                truncated: false,
            },
            report: {
                conflictId: "conf-1",
                detail: "Concurrent edits on blk001.",
                detectedAt: "2026-12-25T10:02:00Z",
                entityId: "Entity0001",
                kind: "block_content_conflict",
                localPath: null,
                localRevision: "sha256:local1234567890",
                relativePath: "notes/plan.nom",
                remotePath: null,
                remoteRevision: "sha256:remote1234567890",
            },
        },
        conflicts: [],
        resolvedRequests: [],
        savedConfigs: [],
        status: {
            baselineEntryCount: 12,
            configured: true,
            enabled: true,
            hasCredentials: true,
            lastError: null,
            lastSyncGeneration: 4,
            lastSyncedAt: "2026-12-25T10:00:00Z",
            syncInProgress: false,
            syncIntervalSeconds: 300,
            syncMode: "manual",
            unresolvedConflictCount: 0,
        },
        testRequests: [],
        triggerCalls: 0,
        vaultEpoch: 1,
        ...overrides,
    };

    const transport = {
        async configureWebdavSync(request) {
            state.savedConfigs.push(request);
            state.config = {
                ...state.config,
                allowInsecureLocalHttp: Boolean(request.allowInsecureLocalHttp),
                basePath: request.basePath ?? "",
                configured: request.url.length > 0,
                enabled: Boolean(request.enabled),
                hasCredentials: request.clearCredentials
                    ? false
                    : Boolean(request.password || state.config.hasCredentials),
                syncIntervalSeconds: request.syncIntervalSeconds ?? 300,
                syncMode: request.syncMode ?? "manual",
                url: request.url,
                username: request.username ?? "",
            };
            state.status.configured = state.config.configured;
            state.status.enabled = state.config.enabled;
            state.status.hasCredentials = state.config.hasCredentials;
            return { ...state.config };
        },
        async getSyncConflict(conflictId) {
            assert.equal(conflictId, state.conflictDetail.report.conflictId);
            return structuredClone(state.conflictDetail);
        },
        async getSyncStatus() {
            return { ...state.status, unresolvedConflictCount: state.conflicts.length };
        },
        async getWebdavSyncConfig() {
            return { ...state.config };
        },
        async listSyncConflicts() {
            return state.conflicts.map((entry) => ({ ...entry }));
        },
        async resolveSyncConflict(request) {
            state.resolvedRequests.push(request);
            state.conflicts = state.conflicts.filter((c) => c.conflictId !== request.conflictId);
            state.status.unresolvedConflictCount = state.conflicts.length;
            return {
                entityId: "Entity0001",
                relativePath: "notes/plan.nom",
                remainingConflictCount: state.conflicts.length,
                revision: "sha256:resolved9999",
                strategy: request.strategy,
            };
        },
        async testWebdavConnection(request) {
            state.testRequests.push(request);
            return {
                baseCollectionExists: true,
                basePath: request.basePath ?? "/vault",
                davHeader: "1, 2",
                endpointUrl: request.url ?? state.config.url,
                errorCode: null,
                httpStatus: 207,
                latencyMs: 18,
                message: "OK",
                ok: true,
            };
        },
        async triggerSync() {
            state.triggerCalls += 1;
            return {
                conflicts: [],
                deferredLocalOcc: [],
                deletedLocal: [],
                deletedRemote: [],
                merged: [],
                movedLocal: [],
                movedRemote: [],
                pulled: ["notes/a.nom"],
                pushed: ["notes/b.nom"],
                unchanged: [],
            };
        },
    };

    const shell = {
        closeSettings() {},
        emit(eventName, payload) {
            emittedEvents.push({ eventName, payload });
            const bucket = listeners.get(eventName);
            if (bucket) {
                for (const fn of [...bucket]) {
                    fn(payload);
                }
            }
        },
        getVaultEpoch: () => state.vaultEpoch,
        notify(message, tone) {
            notifications.push({ message, tone });
        },
        on(eventName, handler) {
            if (!listeners.has(eventName)) {
                listeners.set(eventName, new Set());
            }
            listeners.get(eventName).add(handler);
            return () => listeners.get(eventName).delete(handler);
        },
        openSettings(tabId) {
            openedSettingsTabs.push(tabId);
        },
        registerSettingsSection(spec) {
            settingsRegistration = spec;
            return () => {
                settingsRegistration = null;
            };
        },
        registerTopBarStatusItem(spec) {
            topBarRegistration = spec;
            return () => {
                topBarRegistration = null;
            };
        },
        showDialog(spec) {
            const bodyHost = documentObject.createElement("div");
            documentObject.body.appendChild(bodyHost);
            const onClose = typeof spec.body === "function" ? spec.body(bodyHost) : null;
            const handle = {
                bodyHost,
                close() {
                    if (typeof onClose === "function") {
                        onClose();
                    }
                    bodyHost.remove();
                    if (currentDialog === handle) {
                        currentDialog = null;
                    }
                },
                title: spec.title,
            };
            currentDialog = handle;
            dialogHandles.push(handle);
            return handle;
        },
    };

    return {
        documentObject,
        emittedEvents,
        getCurrentDialog: () => currentDialog,
        getSettingsRegistration: () => settingsRegistration,
        getTopBarRegistration: () => topBarRegistration,
        notifications,
        openedSettingsTabs,
        shell,
        state,
        transport,
    };
}

test("app-sync registers Top Bar status pill and Settings -> Sync section with write-only credentials, test connection, and manual sync", async () => {
    const harness = createAppSyncHarness();
    const abortController = new AbortController();
    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });

    try {
        const topBarHost = harness.documentObject.createElement("div");
        const unmountTopBar = harness.getTopBarRegistration().mount(topBarHost);
        const pill = topBarHost.querySelector("#sync-conflicts-status-button");
        assert.ok(pill);
        assert.equal(pill.hidden, false);
        assert.equal(pill.textContent, "Sync");

        // Clicking ready Sync pill triggers a manual sync cycle.
        pill.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(harness.state.triggerCalls, 1);
        assert.ok(
            harness.notifications.some((n) => n.message.includes("1 pulled, 1 pushed")),
            "manual sync must notify cycle summary"
        );

        // Mount Settings -> Sync view.
        const settingsHost = harness.documentObject.createElement("div");
        const unmountSettings = harness.getSettingsRegistration().mount(settingsHost);
        await new Promise((resolve) => setTimeout(resolve, 10));

        const urlInput = settingsHost.querySelector('[data-sync-field="url"]');
        const passwordInput = settingsHost.querySelector('[data-sync-field="password"]');
        assert.equal(urlInput.value, "https://dav.example.com/files");
        assert.equal(passwordInput.value, "", "stored secret must never be prefilled into DOM");

        // Test connection with entered values.
        settingsHost.querySelector('[data-sync-action="test-connection"]').click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(harness.state.testRequests.length, 1);
        assert.ok(settingsHost.textContent.includes("HTTP 207"));

        // Save new password and clear it from DOM after save.
        passwordInput.value = "new-secret-token";
        settingsHost.querySelector('[data-sync-action="save-config"]').click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(harness.state.savedConfigs.length, 1);
        assert.equal(harness.state.savedConfigs[0].password, "new-secret-token");
        assert.equal(passwordInput.value, "", "password input must be cleared after save");

        unmountSettings();
        unmountTopBar();
    } finally {
        activated.dispose();
        abortController.abort();
    }
});

test("app-sync conflict pill and app-sync:open-conflicts open Conflict Center via shell.showDialog and emit app-sync:conflict-resolved", async () => {
    const harness = createAppSyncHarness({
        conflicts: [
            {
                conflictId: "conf-1",
                detail: "Concurrent edits on blk001.",
                detectedAt: "2026-12-25T10:02:00Z",
                entityId: "Entity0001",
                kind: "block_content_conflict",
                localPath: null,
                localRevision: "sha256:local1234567890",
                relativePath: "notes/plan.nom",
                remotePath: null,
                remoteRevision: "sha256:remote1234567890",
            },
        ],
    });
    const abortController = new AbortController();
    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });

    try {
        const topBarHost = harness.documentObject.createElement("div");
        const unmountTopBar = harness.getTopBarRegistration().mount(topBarHost);
        const pill = topBarHost.querySelector("#sync-conflicts-status-button");
        assert.equal(pill.hidden, false);
        assert.equal(pill.textContent, "1 conflict");
        assert.equal(pill.dataset.syncTone, "conflict");

        // Clicking conflict pill opens Sync Conflict overview dialog.
        pill.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        const overviewDialog = harness.getCurrentDialog();
        assert.ok(overviewDialog);
        assert.equal(overviewDialog.title, "Sync conflict resolution");

        // Inspect conflict -> opens detail dialog -> resolve using per-block choice.
        const inspectBtn = overviewDialog.bodyHost.querySelector('[data-conflict-inspect="conf-1"]');
        assert.ok(inspectBtn);
        inspectBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 10));

        const detailDialog = harness.getCurrentDialog();
        assert.ok(detailDialog);
        assert.ok(detailDialog.title.includes("notes/plan.nom"));

        const remoteChoiceBtn = detailDialog.bodyHost.querySelector(
            '[data-block-choice="remote"][data-block-id="blk001"]'
        );
        assert.ok(remoteChoiceBtn);
        remoteChoiceBtn.click();

        const applyBlocksBtn = detailDialog.bodyHost.querySelector(
            '[data-conflict-action="sync-apply-block-choices"]'
        );
        assert.ok(applyBlocksBtn);
        applyBlocksBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 15));

        assert.equal(harness.state.resolvedRequests.length, 1);
        assert.deepEqual(harness.state.resolvedRequests[0].blockResolutions, { blk001: "remote" });
        assert.equal(harness.state.resolvedRequests[0].strategy, "apply_manual_merge");
        const resolvedEvent = harness.emittedEvents.find(
            (e) => e.eventName === "app-sync:conflict-resolved"
        );
        assert.ok(resolvedEvent, "app-sync must emit app-sync:conflict-resolved for document hosts");
        assert.equal(resolvedEvent.payload.entityId, "Entity0001");
        assert.equal(pill.textContent, "Sync", "pill must clear conflict badge once resolved");

        unmountTopBar();
    } finally {
        activated.dispose();
        abortController.abort();
    }
});

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, reject, resolve };
}

test("app-sync settings resets clearStoredCredentials on password input, filters core:settings:changed, protects dirty/focused inputs, and guards configGeneration races", async () => {
    const harness = createAppSyncHarness();
    let getConfigCalls = 0;
    let getStatusCalls = 0;
    /** @type {Array<{ resolve: (value: any) => void }>} */
    const deferredConfigs = [];
    let deferNextConfig = false;

    const origGetConfig = harness.transport.getWebdavSyncConfig.bind(harness.transport);
    harness.transport.getWebdavSyncConfig = async () => {
        getConfigCalls += 1;
        if (deferNextConfig) {
            deferNextConfig = false;
            return await new Promise((resolve) => deferredConfigs.push({ resolve }));
        }
        return origGetConfig();
    };
    const origGetStatus = harness.transport.getSyncStatus.bind(harness.transport);
    harness.transport.getSyncStatus = async () => {
        getStatusCalls += 1;
        return origGetStatus();
    };

    const abortController = new AbortController();
    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });

    try {
        const settingsHost = harness.documentObject.createElement("div");
        const unmountSettings = harness.getSettingsRegistration().mount(settingsHost);
        await new Promise((resolve) => setTimeout(resolve, 10));

        const urlInput = settingsHost.querySelector('[data-sync-field="url"]');
        const passwordInput = settingsHost.querySelector('[data-sync-field="password"]');
        const clearBtn = settingsHost.querySelector('[data-sync-action="clear-credentials"]');
        const saveBtn = settingsHost.querySelector('[data-sync-action="save-config"]');
        assert.ok(urlInput !== null && passwordInput !== null && clearBtn !== null && saveBtn !== null);

        // 1. Click Clear stored credentials, then type a new password -> must send password and NOT clearCredentials.
        clearBtn.click();
        assert.ok(settingsHost.textContent.includes("will be removed"));
        passwordInput.value = "replacement-secret";
        passwordInput.dispatchEvent({ type: "input" });
        assert.equal(
            settingsHost.textContent.includes("will be removed"),
            false,
            "typing a new password must update credentialsStatus away from removal warning"
        );
        saveBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(harness.state.savedConfigs.length, 1);
        assert.equal(harness.state.savedConfigs[0].password, "replacement-secret");
        assert.equal(
            harness.state.savedConfigs[0].clearCredentials,
            undefined,
            "entering a new password after clicking Clear must not send clearCredentials"
        );

        // 2. Unrelated core:settings:changed scope must NOT trigger status/config refresh.
        const statusCallsBefore = getStatusCalls;
        const configCallsBefore = getConfigCalls;
        harness.shell.emit("core:settings:changed", {
            event: {
                bucket: "device",
                keys: ["theme"],
                scope: { kind: "global", name: "global" },
                type: "settings_changed",
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(getStatusCalls, statusCallsBefore);
        assert.equal(getConfigCalls, configCallsBefore);

        // 3. Background sync config refresh skips overwriting dirty or focused form inputs.
        urlInput.value = "https://draft.example.com/dav";
        urlInput.dispatchEvent({ type: "input" });
        harness.shell.emit("core:settings:changed", {
            event: {
                bucket: "vault_local",
                keys: ["webdav_url"],
                scope: { kind: "global", name: "sync" },
                type: "settings_changed",
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(getConfigCalls, configCallsBefore + 1);
        assert.equal(
            urlInput.value,
            "https://draft.example.com/dav",
            "background refresh must not overwrite dirty form input"
        );

        // Save resets dirty; focusing urlInput still protects it from background refresh.
        saveBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        harness.state.config.url = "https://remote-changed.example.com/dav";
        harness.documentObject.activeElement = urlInput;
        harness.shell.emit("core:settings:changed", {
            event: {
                bucket: "device",
                keys: [],
                scope: { kind: "global", name: "global" },
                type: "settings_changed",
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(
            urlInput.value,
            "https://draft.example.com/dav",
            "background refresh must not overwrite currently focused form input"
        );
        harness.documentObject.activeElement = null;

        // 4. Shared configGeneration drops stale refresh() resolving after handleSaveConfig().
        deferNextConfig = true;
        harness.shell.emit("core:settings:changed", {
            event: {
                bucket: "vault_local",
                keys: ["webdav_url"],
                scope: { kind: "global", name: "sync" },
                type: "settings_changed",
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(deferredConfigs.length, 1);

        urlInput.value = "https://saved-newest.example.com/dav";
        urlInput.dispatchEvent({ type: "input" });
        saveBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(urlInput.value, "https://saved-newest.example.com/dav");

        // Now resolve the stale in-flight refresh with an old URL -> must be ignored!
        deferredConfigs.shift().resolve({
            ...harness.state.config,
            url: "https://stale-old.example.com/dav",
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(
            urlInput.value,
            "https://saved-newest.example.com/dav",
            "stale refresh() resolving after save must not overwrite newly saved config"
        );

        unmountSettings();
    } finally {
        activated.dispose();
        abortController.abort();
    }
});

test("app-sync monotonic dialogGeneration, conflictsGeneration, and statusGeneration prevent stale IPC dialog reopens, conflict hijacks, resurrections, and syncInProgress clobbering", async () => {
    const conflictA = {
        conflictId: "conf-a",
        detail: "Conflict A",
        detectedAt: "2026-12-25T10:02:00Z",
        entityId: "EntityA001",
        kind: "block_content_conflict",
        localPath: null,
        localRevision: "sha256:localA",
        relativePath: "notes/a.nom",
        remotePath: null,
        remoteRevision: "sha256:remoteA",
    };
    const conflictB = {
        conflictId: "conf-b",
        detail: "Conflict B",
        detectedAt: "2026-12-25T10:03:00Z",
        entityId: "EntityB002",
        kind: "block_content_conflict",
        localPath: null,
        localRevision: "sha256:localB",
        relativePath: "notes/b.nom",
        remotePath: null,
        remoteRevision: "sha256:remoteB",
    };
    const harness = createAppSyncHarness({
        conflicts: [conflictA, conflictB],
    });

    const deferredListCalls = [];
    const deferredStatusCalls = [];
    const deferredDetailCalls = new Map();
    let deferList = false;
    let deferStatus = false;

    const origList = harness.transport.listSyncConflicts.bind(harness.transport);
    harness.transport.listSyncConflicts = async () => {
        if (deferList) {
            const d = createDeferred();
            deferredListCalls.push(d);
            return d.promise;
        }
        return origList();
    };
    const origStatus = harness.transport.getSyncStatus.bind(harness.transport);
    harness.transport.getSyncStatus = async () => {
        if (deferStatus) {
            const d = createDeferred();
            deferredStatusCalls.push(d);
            return d.promise;
        }
        return origStatus();
    };
    harness.transport.getSyncConflict = async (conflictId) => {
        if (deferredDetailCalls.has(conflictId)) {
            return deferredDetailCalls.get(conflictId).promise;
        }
        const report = conflictId === "conf-b" ? conflictB : conflictA;
        return {
            ...structuredClone(harness.state.conflictDetail),
            report,
        };
    };

    const abortController = new AbortController();
    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });

    try {
        const topBarHost = harness.documentObject.createElement("div");
        const unmountTopBar = harness.getTopBarRegistration().mount(topBarHost);
        const pill = topBarHost.querySelector("#sync-conflicts-status-button");
        assert.ok(pill !== null);

        // 1. Stale getSyncConflict for conf-a resolving after conf-b opened must not hijack conf-b's dialog.
        const slowA = createDeferred();
        deferredDetailCalls.set("conf-a", slowA);
        harness.shell.emit("app-sync:open-conflicts", { conflictId: "conf-a" });
        harness.shell.emit("app-sync:open-conflicts", { conflictId: "conf-b" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(harness.getCurrentDialog()?.title.includes("notes/b.nom"));

        slowA.resolve({ ...structuredClone(harness.state.conflictDetail), report: conflictA });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(
            harness.getCurrentDialog()?.title.includes("notes/b.nom"),
            "stale getSyncConflict reply must not hijack another conflict dialog"
        );
        deferredDetailCalls.delete("conf-a");

        // 2. Closing dialog (or vault change) while openConflictOverview is awaiting listSyncConflicts must not reopen dialog.
        harness.getCurrentDialog()?.close();
        assert.equal(harness.getCurrentDialog(), null);
        deferList = true;
        harness.shell.emit("app-sync:open-conflicts", {});
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(deferredListCalls.length, 1);
        harness.shell.emit("core:vault:closed", {});
        deferList = false;
        deferredListCalls.shift().resolve([conflictA, conflictB]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(
            harness.getCurrentDialog(),
            null,
            "stale openConflictOverview resolving after vault close must not reopen closed dialog"
        );

        // 3. Stale listSyncConflicts resolving after resolveSyncConflict must not resurrect resolved conflict.
        harness.state.conflicts = [conflictA];
        harness.shell.emit("core:sync:conflicts_changed", {});
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(pill.textContent, "1 conflict");

        harness.shell.emit("app-sync:open-conflicts", { conflictId: "conf-a" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        const detailDialog = harness.getCurrentDialog();
        assert.ok(detailDialog !== null);

        deferList = true;
        harness.shell.emit("core:sync:conflicts_changed", {});
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(deferredListCalls.length, 1);
        const staleListBeforeResolve = deferredListCalls.shift();
        deferList = false;

        detailDialog.bodyHost
            .querySelector('[data-block-choice="remote"][data-block-id="blk001"]')
            .click();
        detailDialog.bodyHost
            .querySelector('[data-conflict-action="sync-apply-block-choices"]')
            .click();
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(pill.textContent, "Sync");

        staleListBeforeResolve.resolve([conflictA]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(
            pill.textContent,
            "Sync",
            "stale listSyncConflicts resolving after resolution must not resurrect resolved conflict"
        );

        // 4. Stale getSyncStatus (syncInProgress: false) resolving after core:sync:started must not clobber syncInProgress: true.
        deferStatus = true;
        harness.shell.emit("core:settings:changed", {
            event: {
                bucket: "vault_local",
                keys: ["webdav_sync_mode"],
                scope: { kind: "global", name: "sync" },
                type: "settings_changed",
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(deferredStatusCalls.length, 1);
        const staleStatus = deferredStatusCalls.shift();
        deferStatus = false;

        harness.shell.emit("core:sync:started", {});
        assert.equal(pill.dataset.syncTone, "syncing");
        assert.equal(pill.textContent, "Syncing...");

        staleStatus.resolve({ ...harness.state.status, syncInProgress: false });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(
            pill.dataset.syncTone,
            "syncing",
            "stale getSyncStatus resolving after core:sync:started must not clobber syncInProgress: true"
        );

        unmountTopBar();
    } finally {
        activated.dispose();
        abortController.abort();
    }
});

test("app-sync save completes and clears busy even when core:settings:changed triggers mid-save", async () => {
    const abortController = new AbortController();
    /** @type {((value: any) => void) | null} */
    let resolveSave = null;
    const harness = createAppSyncHarness();
    harness.transport.configureWebdavSync = async (request) => {
        harness.shell.emit("core:settings:changed", {
            event: {
                bucket: "vault_local",
                keys: ["webdav_url"],
                scope: { kind: "global", name: "sync" },
                type: "settings_changed",
            },
        });
        return new Promise((resolve) => {
            resolveSave = resolve;
        }).then(() => ({
            ...harness.state.config,
            url: request.url,
        }));
    };
    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });
    try {
        const container = harness.documentObject.createElement("div");
        const unmount = harness.getSettingsRegistration().mount(container, {});
        await new Promise((resolve) => setTimeout(resolve, 15));

        const urlInput = container.querySelector('[data-sync-field="url"]');
        const saveButton = container.querySelector('[data-sync-action="save-config"]');
        assert.ok(urlInput !== null && saveButton !== null);
        urlInput.value = "https://updated.example.com/dav";
        urlInput.dispatchEvent({ type: "input" });
        saveButton.click();

        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(saveButton.disabled, true, "save button should be busy while save is in flight");
        assert.ok(typeof resolveSave === "function");
        resolveSave(null);
        await new Promise((resolve) => setTimeout(resolve, 20));

        assert.equal(
            saveButton.disabled,
            false,
            "save button must re-enable after save completes even when core:settings:changed fired mid-save"
        );
        assert.equal(
            urlInput.value,
            "https://updated.example.com/dav",
            "saved URL must be applied cleanly after mid-save config event"
        );
        assert.ok(
            harness.notifications.some((entry) => entry.message.includes("Saved WebDAV sync settings")),
            "success toast must fire after save completes"
        );
        unmount();
    } finally {
        activated.dispose();
        abortController.abort();
    }
});

test("app-sync settings renders OS keyring status and explicit session fallback warning banner", async () => {
    const abortController = new AbortController();
    const harness = createAppSyncHarness({
        config: {
            allowInsecureLocalHttp: false,
            basePath: "/vault",
            configured: true,
            credentialStorage: {
                backend: "os_keyring",
                fallbackActive: false,
                fallbackReason: null,
                persistent: true,
            },
            enabled: true,
            hasCredentials: true,
            syncIntervalSeconds: 300,
            syncMode: "manual",
            url: "https://dav.example.com/files",
            username: "alice",
        },
    });
    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });
    try {
        const container = harness.documentObject.createElement("div");
        const unmount = harness.getSettingsRegistration().mount(container, {});
        await new Promise((resolve) => setTimeout(resolve, 15));

        const statusNode = container.querySelector('[data-sync-role="credentials-status"]');
        const warningHost = container.querySelector('[data-sync-role="credential-warning-host"]');
        assert.ok(statusNode !== null && warningHost !== null);
        assert.ok(
            statusNode.textContent.includes("OS keyring"),
            "healthy OS keyring mode must display OS keyring storage status"
        );
        assert.equal(
            warningHost.querySelector('[data-sync-banner="credential-fallback"]') === null,
            true,
            "healthy OS keyring mode must not display fallback warning banner"
        );

        // Simulate degraded emergency fallback returned on save.
        harness.transport.configureWebdavSync = async (request) => ({
            ...harness.state.config,
            credentialStorage: {
                backend: "session_memory",
                fallbackActive: true,
                fallbackReason:
                    "OS keyring is unavailable or locked (Secret Service unavailable). Credentials are kept in memory for this session only.",
                persistent: false,
            },
            hasCredentials: true,
            url: request.url,
        });
        const passwordInput = container.querySelector('[data-sync-field="password"]');
        const saveButton = container.querySelector('[data-sync-action="save-config"]');
        assert.ok(passwordInput !== null && saveButton !== null);
        passwordInput.value = "FallbackSecret!42";
        passwordInput.dispatchEvent({ type: "input" });
        saveButton.click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const fallbackBanner = warningHost.querySelector('[data-sync-banner="credential-fallback"]');
        assert.ok(
            fallbackBanner !== null,
            "degraded session fallback must render an explicit warning banner"
        );
        assert.ok(
            fallbackBanner.textContent.includes("Secret Service unavailable"),
            "fallback warning banner must include sanitized fallbackReason"
        );
        assert.ok(
            statusNode.textContent.includes("session memory only"),
            "credentials status text must explicitly reflect session-only RAM fallback"
        );
        assert.equal(
            passwordInput.value,
            "",
            "password input must always clear after save"
        );
        unmount();
    } finally {
        activated.dispose();
        abortController.abort();
    }
});

test("app-sync settings view renders parallel cloud folder sync warning banner", async () => {
    const abortController = new AbortController();
    const harness = createAppSyncHarness();
    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });
    let unmount = null;
    try {
        const container = harness.documentObject.createElement("div");
        unmount = harness.getSettingsRegistration().mount(container, {});
        await new Promise((resolve) => setTimeout(resolve, 10));

        const warningBanner = container.querySelector('[data-sync-warning="parallel-cloud-sync"]');
        assert.ok(warningBanner !== null, "parallel cloud sync warning banner must render");
        const warningText = warningBanner.textContent ?? "";
        assert.ok(
            warningText.includes("OneDrive") && warningText.includes("WebDAV"),
            "warning banner must explicitly warn against running OneDrive and WebDAV simultaneously"
        );
    } finally {
        unmount?.();
        activated.dispose();
        abortController.abort();
    }
});

test("app-sync hydrates, validates, saves tombstone_retention_days in vault_shared global:sync, reacts to watch, and renders scope badges", async () => {
    const abortController = new AbortController();
    const harness = createAppSyncHarness();
    const syncGlobalStore = {
        tombstone_retention_days: 45,
    };
    const settingsGetCalls = [];
    const settingsSetCalls = [];
    const settingsWatchers = [];

    const settings = {
        async get(key, readOptions = null) {
            settingsGetCalls.push({ key, readOptions });
            if (readOptions?.global === "sync" && key === "tombstone_retention_days") {
                return syncGlobalStore.tombstone_retention_days;
            }
            return undefined;
        },
        async set(key, value, writeOptions = null) {
            settingsSetCalls.push({ key, value, writeOptions });
            if (writeOptions?.global === "sync" && key === "tombstone_retention_days") {
                syncGlobalStore.tombstone_retention_days = value;
            }
            return {
                bucket: writeOptions?.bucket ?? "vault_shared",
                bucketEntries: { ...syncGlobalStore },
                effectiveEntries: { ...syncGlobalStore },
                scope: { kind: "global", name: "sync" },
            };
        },
        watch(callback, watchOptions = null) {
            const record = { callback, disposed: false, options: watchOptions };
            settingsWatchers.push(record);
            return () => {
                record.disposed = true;
            };
        },
    };

    const activated = await activateAppSync({
        documentObject: harness.documentObject,
        settings,
        shell: harness.shell,
        signal: abortController.signal,
        transport: harness.transport,
        ui: STRATOMICON_UI,
    });
    let unmount = null;
    try {
        const retentionWatcher = settingsWatchers.find(
            (entry) =>
                entry.options?.global === "sync" &&
                Array.isArray(entry.options?.keys) &&
                entry.options.keys.includes("tombstone_retention_days")
        );
        assert.equal(
            retentionWatcher !== undefined,
            true,
            "app-sync must watch global:sync tombstone_retention_days"
        );

        const container = harness.documentObject.createElement("div");
        unmount = harness.getSettingsRegistration().mount(container, {});
        await new Promise((resolve) => setTimeout(resolve, 15));

        // Scope badges on Vault sync policy (vault_shared) and WebDAV server (vault_local).
        const vaultSharedBadge = container.querySelector('[data-settings-scope-badge="vault_shared"]');
        const vaultLocalBadge = container.querySelector('[data-settings-scope-badge="vault_local"]');
        assert.equal(vaultSharedBadge !== null, true, "Vault sync policy must display vault_shared scope badge");
        assert.equal(vaultSharedBadge.textContent, "Synced with vault");
        assert.equal(vaultLocalBadge !== null, true, "WebDAV server must display vault_local scope badge");
        assert.equal(vaultLocalBadge.textContent, "This vault (local)");
        assert.equal(container.textContent.includes("Vault sync policy"), true);
        assert.equal(
            container.textContent.includes(
                "Days deleted block tombstones are retained across synced devices (1 to 3650)."
            ),
            true
        );

        const retentionInput = container.querySelector('[data-sync-field="tombstoneRetentionDays"]');
        const saveRetentionButton = container.querySelector(
            '[data-sync-action="save-tombstone-retention"]'
        );
        assert.equal(retentionInput !== null && saveRetentionButton !== null, true);
        assert.equal(retentionInput.min, "1");
        assert.equal(retentionInput.max, "3650");
        assert.equal(retentionInput.dataset.nomPlainInput, "true");
        assert.equal(saveRetentionButton.textContent, "Save retention");

        // Hydrated from global:sync on refresh().
        assert.equal(retentionInput.value, "45");
        assert.equal(
            settingsGetCalls.some(
                (call) =>
                    call.key === "tombstone_retention_days" && call.readOptions?.global === "sync"
            ),
            true
        );

        // Invalid values (0, 3651, decimal, non-numeric) are rejected without calling settings.set.
        for (const badValue of ["0", "-5", "3651", "12.5", "abc", ""]) {
            retentionInput.value = badValue;
            saveRetentionButton.click();
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(settingsSetCalls.length, 0, "invalid retention values must not persist");

        // Valid integer persists to bucket: vault_shared, global: sync.
        retentionInput.value = "120";
        retentionInput.dispatchEvent({ type: "input" });
        saveRetentionButton.click();
        await new Promise((resolve) => setTimeout(resolve, 15));

        assert.equal(settingsSetCalls.length, 1);
        assert.deepEqual(settingsSetCalls[0], {
            key: "tombstone_retention_days",
            value: 120,
            writeOptions: { bucket: "vault_shared", global: "sync" },
        });
        assert.equal(retentionInput.value, "120");
        assert.equal(
            harness.notifications.some((entry) => entry.tone === "success"),
            true,
            "saving tombstone retention must notify success"
        );

        // Reactive background update hydrates when input is clean and unfocused.
        syncGlobalStore.tombstone_retention_days = 90;
        retentionWatcher.callback({ tombstone_retention_days: 90 });
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(retentionInput.value, "90", "watcher must refresh idle retention input");

        // Background refresh preserves focused or dirty input edits.
        harness.documentObject.activeElement = retentionInput;
        retentionInput.value = "180";
        syncGlobalStore.tombstone_retention_days = 60;
        retentionWatcher.callback({ tombstone_retention_days: 60 });
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(
            retentionInput.value,
            "180",
            "background refresh must not overwrite focused retention input"
        );
        harness.documentObject.activeElement = null;

        retentionInput.value = "200";
        retentionInput.dispatchEvent({ type: "input" });
        syncGlobalStore.tombstone_retention_days = 15;
        retentionWatcher.callback({ tombstone_retention_days: 15 });
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(
            retentionInput.value,
            "200",
            "background refresh must not overwrite dirty retention input"
        );
    } finally {
        unmount?.();
        activated.dispose();
        abortController.abort();
    }
    assert.equal(
        settingsWatchers.every((entry) => entry.disposed),
        true,
        "dispose must unsubscribe all app-sync settings watchers"
    );
});
