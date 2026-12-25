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
