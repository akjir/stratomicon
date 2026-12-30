// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end frontend tests for the unified OCC + multi-device Sync Conflict Center UI:
 * - Tauri IPC & HTTP transport parity (`listSyncConflicts`, `getSyncConflict`, `resolveSyncConflict`,
 *   and `core:sync:conflicts_changed` event topic).
 * - OCC conflict flows: local vs. disk comparison, Adopt disk (`Conflict -> Loading -> Clean`),
 *   Save local on new base (`Conflict -> Dirty -> Saving -> Clean`), Manual merge (invalid rejection
 *   plus valid save), and immediate Split-View (View A <-> View B) synchronization.
 * - Multi-device Sync conflict flows: status/sidebar conflict indicator, overview modal, all 4
 *   resolution strategies (`keep_local`, `keep_remote`, `apply_manual_merge` via per-block choices
 *   and raw content, `keep_both`), validation error retention, live `core:sync:conflicts_changed`
 *   event refresh, and open `DocumentInstance` reconciliation across split views.
 * - Strict XSS prevention (0 injected `<script>`/`<img>` nodes) and keyboard/focus accessibility.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { TransportError } from "../../frontend/transport/errors.js";
import { createHttpTransport } from "../../frontend/transport/http.js";
import { createTauriTransport } from "../../frontend/transport/tauri.js";
import * as appSyncPluginModule from "../../plugins/core/app-sync/ui/app-sync.js";
import {
    WELCOME_ENTITY_ID,
    computeFakeRevision,
    createFakeTransport,
    mountApp as mountBaseApp,
} from "./helpers/app_base_harness.mjs";

function createAppSyncPluginDescriptor() {
    return {
        active: true,
        blockHandlers: [],
        description: "Mandatory core WebDAV synchronization and multi-device conflict resolution plugin.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        globalReadDomains: ["global", "sync"],
        globalWriteDomains: ["sync"],
        id: "app-sync",
        name: "Sync",
        origin: "core",
        packageFormat: "directory",
        permissions: ["settings:read", "settings:write", "sync:manage"],
        required: true,
        riskCategory: "inspectable_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: {
            entry: "ui/app-sync.js",
            styles: "ui/app-sync.css",
            tagName: null,
        },
        uiSlots: [
            { id: "sync", order: 30, region: "settings", title: "Sync" },
            { id: "sync-status", order: 10, region: "top_bar", title: "Sync status" },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
}

function mountApp(options = {}) {
    return mountBaseApp({
        ...options,
        pluginModules: {
            "mock-plugin://app-sync/ui/app-sync.js": appSyncPluginModule,
            ...(options.pluginModules ?? {}),
        },
    });
}
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

function findDescendant(root, predicate) {
    if (!root) {
        return null;
    }
    if (predicate(root)) {
        return root;
    }
    for (const child of root.children ?? []) {
        const match = findDescendant(child, predicate);
        if (match !== null) {
            return match;
        }
    }
    return null;
}

function findAllDescendants(root, predicate, out = []) {
    if (!root) {
        return out;
    }
    if (predicate(root)) {
        out.push(root);
    }
    for (const child of root.children ?? []) {
        findAllDescendants(child, predicate, out);
    }
    return out;
}

function collectAllText(root) {
    if (!root) {
        return "";
    }
    return String(root.textContent ?? "");
}

function createSyncConflictHarnessTransport(options = {}) {
    const base = createFakeTransport({
        enforceOcc: true,
        ...options,
        extraPlugins: [createAppSyncPluginDescriptor(), ...(options.extraPlugins ?? [])],
    });
    let subscribedHandler = null;
    /** @type {Map<string, SyncConflictDetail>} */
    const conflictDetails = new Map();
    const resolveCalls = [];

    for (const detail of options.initialConflictDetails ?? []) {
        conflictDetails.set(detail.report.conflictId, JSON.parse(JSON.stringify(detail)));
    }

    const transport = {
        ...base,
        conflictDetails,
        resolveCalls,
        emitEvent(envelope) {
            subscribedHandler?.(envelope);
        },
        async getSyncConflict(conflictId) {
            const detail = conflictDetails.get(conflictId);
            if (!detail) {
                throw new TransportError(
                    "sync_conflict_not_found",
                    `Sync conflict '${conflictId}' was not found.`,
                    "mock"
                );
            }
            return JSON.parse(JSON.stringify(detail));
        },
        async listSyncConflicts() {
            return [...conflictDetails.values()].map((detail) =>
                JSON.parse(JSON.stringify(detail.report))
            );
        },
        async resolveSyncConflict(request) {
            resolveCalls.push(JSON.parse(JSON.stringify(request)));
            if (typeof options.onResolveSyncConflict === "function") {
                return options.onResolveSyncConflict(request, {
                    base,
                    conflictDetails,
                    transport,
                });
            }
            const detail = conflictDetails.get(request.conflictId);
            if (!detail) {
                throw new TransportError(
                    "sync_conflict_not_found",
                    `Sync conflict '${request.conflictId}' was not found.`,
                    "mock"
                );
            }
            if (
                request.strategy === "apply_manual_merge" &&
                typeof request.mergedContent === "string" &&
                !request.mergedContent.trimStart().startsWith("NOM ")
            ) {
                throw new TransportError(
                    "sync_conflict_invalid_input",
                    "Manual merge content failed NOM Base 1.0.0 validation.",
                    "mock"
                );
            }
            if (
                request.expectedRevision !== undefined &&
                request.expectedRevision !== null &&
                request.expectedRevision !== detail.currentLocalRevision
            ) {
                throw new TransportError(
                    "revision_conflict",
                    "File changed on disk before conflict resolution.",
                    "mock",
                    {
                        currentRevision: detail.currentLocalRevision,
                        expectedRevision: request.expectedRevision,
                        relativePath: detail.report.relativePath,
                    }
                );
            }
            conflictDetails.delete(request.conflictId);
            const nextRevision = computeFakeRevision(
                `${request.conflictId}:${request.strategy}:${JSON.stringify(request.blockResolutions ?? {})}:${request.mergedContent ?? ""}`
            );
            return {
                conflictCopyPath:
                    request.strategy === "keep_both"
                        ? detail.report.relativePath.replace(/\.nom$/, " (conflict 2026-06-12).nom")
                        : null,
                conflictId: request.conflictId,
                entityId: detail.report.entityId,
                indexStatus: "current",
                relativePath:
                    request.strategy === "keep_remote" && detail.report.remotePath
                        ? detail.report.remotePath
                        : detail.report.relativePath,
                remainingConflictCount: conflictDetails.size,
                revision:
                    request.strategy === "keep_remote" && !detail.remote.exists
                        ? null
                        : nextRevision,
                strategy: request.strategy,
            };
        },
        subscribeEvents(handler) {
            subscribedHandler = handler;
            return () => {
                subscribedHandler = null;
            };
        },
    };
    return transport;
}

function makeSampleSyncDetail(overrides = {}) {
    const conflictId = overrides.conflictId ?? "sc_block001";
    const kind = overrides.kind ?? "block_content_conflict";
    const relativePath = overrides.relativePath ?? "Welcome.nom";
    const entityId = overrides.entityId ?? WELCOME_ENTITY_ID;
    const localRevision = overrides.localRevision ?? computeFakeRevision("local-doc");
    const remoteRevision = overrides.remoteRevision ?? computeFakeRevision("remote-doc");
    const baseRevision = overrides.baseRevision ?? computeFakeRevision("base-doc");
    return {
        allowedStrategies: overrides.allowedStrategies ?? [
            "keep_local",
            "keep_remote",
            "apply_manual_merge",
            "keep_both",
        ],
        base: {
            byteSize: 64,
            exists: true,
            isBinary: false,
            path: relativePath,
            revision: baseRevision,
            text: overrides.baseText ?? "NOM 1.0.0\n\ndocument 4wElC0mE1a {\n    text b001 {\n        body \"Base line\"\n    }\n}\n",
            truncated: false,
        },
        blockDiffs: overrides.blockDiffs ?? [
            {
                baseText: "text b001 {\n    body \"Base line\"\n}",
                blockId: "b001",
                directive: "text",
                localDeletedAt: null,
                localModified: "2026-06-12T08:02:00Z",
                localText: "text b001 {\n    body \"Local device version\"\n}",
                remoteDeletedAt: null,
                remoteModified: "2026-06-12T08:01:00Z",
                remoteText: "text b001 {\n    body \"Remote device version\"\n}",
                status: "modified_both",
            },
        ],
        currentLocalExists: overrides.currentLocalExists ?? true,
        currentLocalRevision: overrides.currentLocalRevision ?? localRevision,
        isBinary: overrides.isBinary ?? false,
        isNom: overrides.isNom ?? true,
        local: {
            byteSize: 80,
            exists: overrides.currentLocalExists ?? true,
            isBinary: false,
            path: overrides.localPath ?? relativePath,
            revision: localRevision,
            text:
                overrides.localText ??
                "NOM 1.0.0\n\ndocument 4wElC0mE1a {\n    text b001 {\n        body \"Local device version\"\n    }\n}\n",
            truncated: false,
        },
        localChangedSinceDetection: overrides.localChangedSinceDetection ?? false,
        remote: {
            byteSize: 82,
            exists: overrides.remoteExists ?? true,
            isBinary: false,
            path: overrides.remotePath ?? relativePath,
            revision: remoteRevision,
            text:
                overrides.remoteText ??
                "NOM 1.0.0\n\ndocument 4wElC0mE1a {\n    text b001 {\n        body \"Remote device version\"\n    }\n}\n",
            truncated: false,
        },
        report: {
            baseExcerpt: null,
            baseRevision,
            blockIds: overrides.blockIds ?? ["b001"],
            conflictCopyPath: null,
            conflictId,
            detail:
                overrides.detail ??
                "Block b001 was modified concurrently on both local and remote devices.",
            detectedAt: overrides.detectedAt ?? "2026-06-12T08:05:00Z",
            entityId,
            handlerId: overrides.handlerId ?? "nom-sync",
            kind,
            localExcerpt: null,
            localPath: overrides.localPath ?? null,
            localRevision,
            relativePath,
            remoteEtag: "etag-2",
            remoteExcerpt: null,
            remotePath: overrides.remotePath ?? null,
            remoteRevision,
        },
    };
}

test("transport parity: Tauri IPC and HTTP adapters normalize sync conflict commands", async () => {

    const detailFixture = makeSampleSyncDetail();
    const resolveFixture = {
        conflictCopyPath: null,
        conflictId: "sc_block001",
        entityId: WELCOME_ENTITY_ID,
        indexStatus: "current",
        relativePath: "Welcome.nom",
        remainingConflictCount: 0,
        revision: computeFakeRevision("resolved"),
        strategy: "keep_remote",
    };

    const tauriCalls = [];
    const tauriTransport = createTauriTransport({
        core: {
            async invoke(command, payload) {
                tauriCalls.push({ command, payload });
                if (command === "list_sync_conflicts") {
                    return [detailFixture.report];
                }
                if (command === "get_sync_conflict") {
                    return detailFixture;
                }
                if (command === "resolve_sync_conflict") {
                    return resolveFixture;
                }
                throw new Error(`Unexpected command ${command}`);
            },
        },
    });

    const httpCalls = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init) => {
            httpCalls.push({
                body: init?.body ? JSON.parse(String(init.body)) : null,
                method: init?.method ?? "GET",
                url: String(url),
            });
            const path = new URL(String(url)).pathname;
            const jsonResponse = (payload) => ({
                headers: new Headers({ "content-type": "application/json" }),
                async json() {
                    return payload;
                },
                ok: true,
                status: 200,
            });
            if (path === "/api/sync/conflicts") {
                return jsonResponse([detailFixture.report]);
            }
            if (path === "/api/sync/conflicts/get") {
                return jsonResponse(detailFixture);
            }
            if (path === "/api/sync/conflicts/resolve") {
                return jsonResponse(resolveFixture);
            }
            throw new Error(`Unexpected URL ${path}`);
        },
    });

    const request = {
        blockResolutions: { b001: "remote" },
        conflictId: "sc_block001",
        expectedRevision: detailFixture.currentLocalRevision,
        strategy: "apply_manual_merge",
    };

    assert.deepEqual(
        await tauriTransport.listSyncConflicts(),
        await httpTransport.listSyncConflicts()
    );
    assert.deepEqual(
        await tauriTransport.getSyncConflict("sc_block001"),
        await httpTransport.getSyncConflict("sc_block001")
    );
    assert.deepEqual(
        await tauriTransport.resolveSyncConflict(request),
        await httpTransport.resolveSyncConflict(request)
    );

    assert.equal(tauriCalls[0].command, "list_sync_conflicts");
    assert.equal(tauriCalls[1].command, "get_sync_conflict");
    assert.equal(tauriCalls[2].command, "resolve_sync_conflict");
    assert.equal(httpCalls[0].method, "GET");
    assert.equal(httpCalls[1].method, "POST");
    assert.equal(httpCalls[2].method, "POST");
});

test("OCC conflict flow resolves via Adopt disk, Save local on new base, and Manual merge with split-view parity", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createSyncConflictHarnessTransport();
    const app = mountApp({
        autoSaveDebounceMs: 60000,
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Open tiled split window so Window A and Window B share the Welcome DocumentInstance.
        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondWindowId = documentObject.querySelectorAll(".tile-window")[1]?.dataset.windowId;
        assert.ok(secondWindowId, "Splitting must spawn a second app-base tile window");
        const secondEl = (id) => documentObject.getElementById(`${secondWindowId}-${id}`);
        assert.equal(secondEl("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        // Switch Left pane to Edit mode and make a dirty local edit.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const leftTextSurface = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body");
        leftTextSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const leftTextarea = documentObject
            .getElementById("display-blocks")
            .querySelector("textarea");
        leftTextarea.value = "Local unsaved draft before external MCP edit";
        leftTextarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        // Simulate external disk modification (e.g. MCP update) changing revision on disk.
        const liveOnDisk = await transport.getEntity(WELCOME_ENTITY_ID);
        const diskEditedFile = JSON.parse(JSON.stringify(liveOnDisk.file));
        diskEditedFile.entity.blocks[1].children[0].arguments[0].value = "External disk edit v2";
        const savedDiskV2 = await transport.saveEntity(diskEditedFile, liveOnDisk.revision);

        transport.emitEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: savedDiskV2.relativePath,
                revision: savedDiskV2.revision,
                type: "entity_updated",
            },
            seq: 1,
            source: "mcp",
        });
        await flushMicrotasks();

        // Both split panes enter Conflict and sidebar indicator reflects 1 local OCC conflict.
        assert.equal(documentObject.getElementById("external-change-banner").hidden, false);
        assert.equal(secondEl("external-change-banner").hidden, false);
        assert.equal(documentObject.getElementById("sidebar-sync-conflicts-banner").hidden, false);
        assert.equal(
            documentObject.getElementById("sidebar-sync-conflicts-banner").textContent,
            "1 conflict"
        );

        // 1. Open unified OCC resolution dialog and choose "Adopt disk version" (Conflict -> Loading -> Clean).
        documentObject
            .getElementById("external-change-review-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const occDialog = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictView === "occ-detail"
        );
        assert.ok(occDialog, "OCC comparison dialog must open");
        const dialogText = collectAllText(occDialog);
        assert.ok(dialogText.includes("Local unsaved draft before external MCP edit"));
        assert.ok(dialogText.includes("External disk edit v2"));

        const adoptDiskBtn = findDescendant(
            occDialog,
            (node) => node.dataset?.conflictAction === "occ-adopt-disk"
        );
        assert.ok(adoptDiskBtn);
        adoptDiskBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Both panes transition cleanly to Clean with the disk version and hide conflict indicators.
        assert.equal(documentObject.getElementById("external-change-banner").hidden, true);
        assert.equal(secondEl("external-change-banner").hidden, true);
        assert.equal(documentObject.getElementById("sidebar-sync-conflicts-banner").hidden, true);
        assert.ok(
            documentObject
                .getElementById("display-blocks")
                .textContent.includes("External disk edit v2")
        );
        assert.ok(
            secondEl("display-blocks").textContent.includes("External disk edit v2")
        );

        // 2. Trigger second OCC conflict and resolve via "Save local on new base" (Conflict -> Dirty -> Clean).
        documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondTextarea = documentObject
            .getElementById("display-blocks")
            .querySelector("textarea");
        secondTextarea.value = "Authoritative local edit over v3";
        secondTextarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        const liveV2 = await transport.getEntity(WELCOME_ENTITY_ID);
        const diskFileV3 = JSON.parse(JSON.stringify(liveV2.file));
        diskFileV3.entity.blocks[1].children[0].arguments[0].value = "External disk edit v3";
        const savedDiskV3 = await transport.saveEntity(diskFileV3, liveV2.revision);
        transport.emitEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: savedDiskV3.relativePath,
                revision: savedDiskV3.revision,
                type: "entity_updated",
            },
            seq: 2,
            source: "mcp",
        });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("external-change-banner").hidden, false);

        documentObject
            .getElementById("external-change-review-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const keepLocalBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "occ-keep-local"
        );
        assert.ok(keepLocalBtn);
        keepLocalBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(documentObject.getElementById("external-change-banner").hidden, true);
        assert.equal(secondEl("external-change-banner").hidden, true);
        const afterKeepLocal = await transport.getEntity(WELCOME_ENTITY_ID);
        assert.equal(
            afterKeepLocal.file.entity.blocks[1].children[0].arguments[0].value,
            "Authoritative local edit over v3"
        );
        assert.ok(
            secondEl("display-blocks").textContent.includes("Authoritative local edit over v3"),
            "sibling tiled window must reflect kept local resolution immediately"
        );

        // 3. Trigger third OCC conflict and resolve via Manual merge (rejecting invalid NOM first).
        documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const thirdTextarea = documentObject
            .getElementById("display-blocks")
            .querySelector("textarea");
        thirdTextarea.value = "Local draft before manual merge";
        thirdTextarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        const liveV3 = await transport.getEntity(WELCOME_ENTITY_ID);
        const diskFileV4 = JSON.parse(JSON.stringify(liveV3.file));
        diskFileV4.entity.blocks[1].children[0].arguments[0].value = "External disk edit v4";
        const savedDiskV4 = await transport.saveEntity(diskFileV4, liveV3.revision);
        transport.emitEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: savedDiskV4.relativePath,
                revision: savedDiskV4.revision,
                type: "entity_updated",
            },
            seq: 3,
            source: "mcp",
        });
        await flushMicrotasks();

        documentObject
            .getElementById("external-change-review-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const toggleMergeBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "occ-toggle-merge"
        );
        toggleMergeBtn.dispatchEvent({ type: "click" });
        const mergeInput = findDescendant(
            documentObject.body,
            (node) => node.className?.includes("conflict-manual-merge-input")
        );
        const submitMergeBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "submit-manual-merge"
        );

        // Invalid syntax keeps dialog open and displays inline alert.
        mergeInput.value = "BROKEN NOM {{{";
        submitMergeBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const errorAlert = findDescendant(
            documentObject.body,
            (node) => node.className?.includes("conflict-inline-error")
        );
        assert.equal(errorAlert.getAttribute("role"), "alert");
        assert.equal(errorAlert.hidden, false);
        assert.equal(documentObject.getElementById("external-change-banner").hidden, false);

        // Valid manual merge saves cleanly and syncs both split panes.
        mergeInput.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    text b001 {\n        body "Manually merged OCC content"\n    }\n}\n`;
        submitMergeBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(documentObject.getElementById("external-change-banner").hidden, true);
        assert.equal(secondEl("external-change-banner").hidden, true);
        assert.ok(
            documentObject
                .getElementById("raw-nom-editor")
                .value.includes("Manually merged OCC content")
        );
        assert.ok(
            secondEl("raw-nom-editor").value.includes("Manually merged OCC content")
        );
    } finally {
        app.dispose();
    }
});

test("multi-device Sync Conflict Center lists conflicts, resolves all strategies, and reconciles open split views", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();

    const blockConflict = makeSampleSyncDetail({
        conflictId: "sc_block01",
        entityId: WELCOME_ENTITY_ID,
        kind: "block_content_conflict",
        relativePath: "Welcome.nom",
    });
    const deletionConflict = makeSampleSyncDetail({
        conflictId: "sc_del02",
        detail: "Edited locally, deleted remotely.",
        entityId: null,
        kind: "deletion_conflict",
        relativePath: "Notes/DeletedBlock.nom",
    });
    const pathConflict = makeSampleSyncDetail({
        conflictId: "sc_path03",
        entityId: null,
        kind: "path_conflict",
        localPath: "Notes/LocalTitle.nom",
        relativePath: "Notes/LocalTitle.nom",
        remotePath: "Notes/RemoteTitle.nom",
    });
    const rollbackConflict = makeSampleSyncDetail({
        allowedStrategies: ["keep_local", "keep_remote"],
        blockDiffs: [],
        conflictId: "sc_roll04",
        entityId: null,
        kind: "sync_generation_rollback",
        relativePath: "Notes/Backup.nom",
    });

    const transport = createSyncConflictHarnessTransport({
        initialConflictDetails: [
            blockConflict,
            deletionConflict,
            pathConflict,
            rollbackConflict,
        ],
        async onResolveSyncConflict(request, { base, conflictDetails }) {
            const detail = conflictDetails.get(request.conflictId);
            if (!detail) {
                throw new TransportError("sync_conflict_not_found", "Not found", "mock");
            }
            if (
                request.strategy === "apply_manual_merge" &&
                typeof request.mergedContent === "string" &&
                request.mergedContent.includes("INVALID")
            ) {
                throw new TransportError(
                    "sync_conflict_invalid_input",
                    "Invalid NOM syntax in merged content.",
                    "mock"
                );
            }
            // When resolving Welcome.nom, update the in-memory entity so open split views reload it!
            let nextRevision = computeFakeRevision(`${request.conflictId}:${request.strategy}`);
            if (request.conflictId === "sc_block01") {
                const live = await base.getEntity(WELCOME_ENTITY_ID);
                const updatedFile = JSON.parse(JSON.stringify(live.file));
                updatedFile.entity.blocks[1].children[0].arguments[0].value =
                    request.blockResolutions?.b001 === "remote"
                        ? "Resolved remote block b001"
                        : "Resolved local block b001";
                const persisted = await base.saveEntity(updatedFile, live.revision);
                nextRevision = persisted.revision;
            }
            conflictDetails.delete(request.conflictId);
            return {
                conflictCopyPath:
                    request.strategy === "keep_both"
                        ? "Notes/LocalTitle (conflict 2026-06-12).nom"
                        : null,
                conflictId: request.conflictId,
                entityId: detail.report.entityId,
                indexStatus: "current",
                relativePath: detail.report.relativePath,
                remainingConflictCount: conflictDetails.size,
                revision: nextRevision,
                strategy: request.strategy,
            };
        },
    });

    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Split Welcome across two tiled windows.
        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondSyncWindowId =
            documentObject.querySelectorAll(".tile-window")[1]?.dataset.windowId;
        assert.ok(secondSyncWindowId);

        // Both status bar pill and Files sidebar banner display "4 conflicts".
        const statusBtn = documentObject.getElementById("sync-conflicts-status-button");
        const sidebarBtn = documentObject.getElementById("sidebar-sync-conflicts-banner");
        assert.equal(statusBtn.hidden, false);
        assert.equal(statusBtn.textContent, "4 conflicts");
        assert.equal(sidebarBtn.hidden, false);
        assert.equal(sidebarBtn.textContent, "4 conflicts");

        // Open Conflict Center overview via sidebar indicator.
        sidebarBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const overview = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictView === "overview"
        );
        assert.ok(overview);
        const overviewText = collectAllText(overview);
        assert.ok(overviewText.includes("Block content conflict"));
        assert.ok(overviewText.includes("Deletion conflict"));
        assert.ok(overviewText.includes("Path conflict"));
        assert.ok(overviewText.includes("Backup rollback"));

        // 1. Inspect Welcome.nom block_content_conflict -> choose Remote on b001 -> Apply block choices.
        const inspectBlockBtn = findDescendant(
            overview,
            (node) => node.dataset?.conflictInspect === "sc_block01"
        );
        inspectBlockBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const remoteChoiceBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.blockId === "b001" && node.dataset?.blockChoice === "remote"
        );
        assert.ok(remoteChoiceBtn);
        remoteChoiceBtn.dispatchEvent({ type: "click" });
        assert.equal(remoteChoiceBtn.getAttribute("aria-pressed"), "true");

        const applyBlocksBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "sync-apply-block-choices"
        );
        applyBlocksBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.resolveCalls[0].strategy, "apply_manual_merge");
        assert.deepEqual(transport.resolveCalls[0].blockResolutions, { b001: "remote" });

        // Open Welcome DocumentInstance in BOTH split views must immediately show resolved text!
        assert.ok(
            documentObject
                .getElementById("display-blocks")
                .textContent.includes("Resolved remote block b001")
        );
        assert.ok(
            documentObject
                .getElementById(`${secondSyncWindowId}-display-blocks`)
                .textContent.includes("Resolved remote block b001")
        );
        assert.equal(statusBtn.textContent, "3 conflicts");

        // 2. Inspect deletion_conflict -> test invalid manual merge keeps dialog open -> then KeepLocal.
        const inspectDelBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictInspect === "sc_del02"
        );
        inspectDelBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const toggleManualBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "sync-apply_manual_merge"
        );
        toggleManualBtn.dispatchEvent({ type: "click" });
        const manualTextarea = findDescendant(
            documentObject.body,
            (node) =>
                node.className?.includes("sync-conflict-manual-input") ||
                node.className?.includes("conflict-manual-merge-input")
        );
        const submitManualBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "submit-manual-merge"
        );
        manualTextarea.value = "INVALID NOM";
        submitManualBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const alertBox = findDescendant(
            documentObject.body,
            (node) =>
                node.className?.includes("sync-conflict-inline-error") ||
                node.className?.includes("conflict-inline-error")
        );
        assert.equal(alertBox.getAttribute("role"), "alert");
        assert.equal(alertBox.hidden, false);
        assert.ok(alertBox.textContent.includes("Invalid NOM syntax"));

        const keepLocalBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "sync-keep_local"
        );
        keepLocalBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(statusBtn.textContent, "2 conflicts");

        // 3. Resolve path_conflict via KeepBoth and rollback_conflict via KeepRemote.
        const inspectPathBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictInspect === "sc_path03"
        );
        inspectPathBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "sync-keep_both"
        ).dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(statusBtn.textContent, "1 conflict");

        const inspectRollbackBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictInspect === "sc_roll04"
        );
        inspectRollbackBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rollbackText = collectAllText(
            findDescendant(
                documentObject.body,
                (node) => node.dataset?.conflictView === "sync-detail"
            )
        );
        assert.ok(rollbackText.includes("remote backup is older than the local state"));

        findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "sync-keep_remote"
        ).dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // All conflicts cleared -> indicators hide and modal closes!
        assert.equal(statusBtn.hidden, true);
        assert.equal(sidebarBtn.hidden, true);
        assert.equal(
            findDescendant(
                documentObject.body,
                (node) => node.dataset?.conflictView === "sync-detail"
            ),
            null
        );

        // Live `sync_conflicts_changed` CoreEvent refreshes indicator when a new conflict arrives.
        transport.conflictDetails.set(
            "sc_live05",
            makeSampleSyncDetail({ conflictId: "sc_live05", relativePath: "Live.nom" })
        );
        transport.emitEvent({
            event: {
                affectedPaths: ["Live.nom"],
                type: "sync_conflicts_changed",
                unresolvedCount: 1,
            },
            seq: 10,
            source: "sync",
        });
        await flushMicrotasks();
        assert.equal(statusBtn.hidden, false);
        assert.equal(statusBtn.textContent, "1 conflict");
    } finally {
        app.dispose();
    }
});

test("conflict dialogs render adversarial HTML/script payloads strictly as text (0 XSS) and support Escape/focus accessibility", async () => {
    const xssPayload = "<script>window.__xss=1</script><img src=x onerror=alert(1)>";
    const xssDetail = makeSampleSyncDetail({
        baseText: `Base ${xssPayload}`,
        blockDiffs: [
            {
                baseText: `base ${xssPayload}`,
                blockId: "xss1",
                directive: "text",
                localDeletedAt: null,
                localModified: "2026-06-12T08:02:00Z",
                localText: `local ${xssPayload}`,
                remoteDeletedAt: null,
                remoteModified: "2026-06-12T08:01:00Z",
                remoteText: `remote ${xssPayload}`,
                status: "modified_both",
            },
        ],
        conflictId: "sc_xss01",
        detail: `Detail ${xssPayload}`,
        localText: `Local ${xssPayload}`,
        relativePath: `Notes/${xssPayload}.nom`,
        remoteText: `Remote ${xssPayload}`,
    });

    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createSyncConflictHarnessTransport({
        initialConflictDetails: [xssDetail],
    });
    const app = mountApp({
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const statusBtn = documentObject.getElementById("sync-conflicts-status-button");
        statusBtn.focus();
        assert.equal(documentObject.activeElement, statusBtn);

        // Open Conflict Center overview.
        statusBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const dialogBackdrop = findDescendant(
            documentObject.body,
            (node) => node.className === "shell-overlay-backdrop"
        );
        assert.ok(dialogBackdrop, "dialog backdrop must be mounted");
        assert.equal(dialogBackdrop.getAttribute("role"), "dialog");
        assert.equal(dialogBackdrop.getAttribute("aria-modal"), "true");

        // Initial focus moves to an interactive control inside the dialog.
        const inspectBtn = findDescendant(
            dialogBackdrop,
            (node) => node.dataset?.conflictInspect === "sc_xss01"
        );
        assert.equal(documentObject.activeElement, inspectBtn);

        // Inspect detail view containing XSS payloads in every field.
        inspectBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const detailBackdrop = findDescendant(
            documentObject.body,
            (node) => node.className === "shell-overlay-backdrop"
        );
        assert.ok(detailBackdrop);
        const forbiddenElements = findAllDescendants(detailBackdrop, (node) =>
            ["SCRIPT", "IMG", "IFRAME", "OBJECT", "EMBED"].includes(
                String(node.tagName ?? "").toUpperCase()
            )
        );
        assert.equal(
            forbiddenElements.length,
            0,
            "zero executable HTML elements may be injected from conflict payloads"
        );
        assert.ok(
            collectAllText(detailBackdrop).includes(xssPayload),
            "raw XSS payload must appear safely escaped as literal textContent"
        );

        // Pressing Escape dismisses the modal cleanly and restores focus to the trigger button.
        documentObject.dispatchEvent({
            key: "Escape",
            preventDefault() {},
            stopImmediatePropagation() {},
            stopPropagation() {},
            type: "keydown",
        });
        await flushMicrotasks();

        assert.equal(
            findDescendant(
                documentObject.body,
                (node) => node.className === "shell-overlay-backdrop"
            ),
            null,
            "Escape key must close the active conflict dialog"
        );
        assert.equal(
            documentObject.activeElement,
            statusBtn,
            "closing the conflict dialog must restore keyboard focus to the trigger button"
        );
    } finally {
        app.dispose();
    }
});

test("transport parity: Tauri IPC and HTTP adapters normalize WebDAV sync commands and react to sync_conflicts_detected", async () => {
    const sampleStatus = {
        baselineEntryCount: 14,
        configured: true,
        credentialStorage: {
            backend: "os_keyring",
            fallbackActive: false,
            fallbackReason: null,
            persistent: true,
        },
        enabled: true,
        hasCredentials: true,
        lastError: null,
        lastSyncGeneration: 5,
        lastSyncedAt: "2026-12-24T08:00:00Z",
        syncInProgress: false,
        syncIntervalSeconds: 300,
        syncMode: "interval",
        unresolvedConflictCount: 1,
    };
    const sampleConfig = {
        allowInsecureLocalHttp: false,
        basePath: "vault-main",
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
        syncMode: "interval",
        url: "https://dav.example.com/dav",
        username: "alice",
    };
    const sampleProbe = {
        baseCollectionExists: true,
        basePath: "vault-main",
        davHeader: "1, 2",
        endpointUrl: "https://dav.example.com/dav",
        errorCode: null,
        httpStatus: 207,
        latencyMs: 18,
        message: "WebDAV connection succeeded and vault base folder is accessible.",
        ok: true,
    };
    const sampleCycle = {
        conflicts: [],
        deferredLocalOcc: [],
        deletedLocal: [],
        deletedRemote: [],
        merged: ["Notes/Plan.nom"],
        movedLocal: [],
        movedRemote: [],
        pulled: ["Notes/Inbox.nom"],
        pushed: ["Notes/New.nom"],
        unchanged: ["Welcome.nom"],
    };

    const tauriCalls = [];
    const tauriTransport = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriCalls.push({ args, command });
                switch (command) {
                    case "get_sync_status":
                        return sampleStatus;
                    case "get_webdav_sync_config":
                    case "configure_webdav_sync":
                        return sampleConfig;
                    case "test_webdav_connection":
                        return sampleProbe;
                    case "trigger_sync":
                        return sampleCycle;
                    default:
                        throw new Error(`Unexpected Tauri command: ${command}`);
                }
            },
        },
    });

    const httpCalls = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init) {
            httpCalls.push({
                body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
                method: init?.method,
                url,
            });
            let body = null;
            if (url.endsWith("/api/sync/status")) {
                body = sampleStatus;
            } else if (
                url.endsWith("/api/sync/webdav/config") ||
                url.endsWith("/api/sync/webdav/config/set")
            ) {
                body = sampleConfig;
            } else if (url.endsWith("/api/sync/webdav/test")) {
                body = sampleProbe;
            } else if (url.endsWith("/api/sync/trigger")) {
                body = sampleCycle;
            }
            return {
                async json() {
                    return body;
                },
                ok: true,
                status: 200,
            };
        },
    });

    const configRequest = {
        allowInsecureLocalHttp: false,
        basePath: "vault-main",
        enabled: true,
        password: "secret-only-in-request",
        syncIntervalSeconds: 300,
        syncMode: "interval",
        url: "https://dav.example.com/dav",
        username: "alice",
    };

    for (const adapter of [tauriTransport, httpTransport]) {
        assert.deepEqual(await adapter.getSyncStatus(), sampleStatus);
        assert.deepEqual(await adapter.getWebdavSyncConfig(), sampleConfig);
        assert.deepEqual(await adapter.configureWebdavSync(configRequest), sampleConfig);
        assert.deepEqual(await adapter.testWebdavConnection({}), sampleProbe);
        assert.deepEqual(await adapter.triggerSync(), sampleCycle);
    }

    assert.deepEqual(
        tauriCalls.map((entry) => entry.command),
        [
            "get_sync_status",
            "get_webdav_sync_config",
            "configure_webdav_sync",
            "test_webdav_connection",
            "trigger_sync",
        ]
    );
    assert.deepEqual(
        httpCalls.map((entry) => `${entry.method} ${new URL(entry.url).pathname}`),
        [
            "GET /api/sync/status",
            "GET /api/sync/webdav/config",
            "POST /api/sync/webdav/config/set",
            "POST /api/sync/webdav/test",
            "POST /api/sync/trigger",
        ]
    );

    // Live `sync_conflicts_detected` and `sync_completed` events refresh Step 19's Conflict Center badge.
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const harnessTransport = createSyncConflictHarnessTransport({ initialConflictDetails: [] });
    const app = mountApp({
        documentObject,
        globalObject,
        transport: harnessTransport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        const statusBtn = documentObject.getElementById("sync-conflicts-status-button");
        assert.equal(statusBtn.hidden, true);

        harnessTransport.conflictDetails.set(
            "sc_dav01",
            makeSampleSyncDetail({ conflictId: "sc_dav01", relativePath: "Synced.nom" })
        );
        harnessTransport.emitEvent({
            event: {
                conflictIds: ["sc_dav01"],
                type: "sync_conflicts_detected",
                unresolvedCount: 1,
            },
            seq: 20,
            source: "sync",
            vaultEpoch: 1,
        });
        await flushMicrotasks();
        assert.equal(statusBtn.hidden, false);
        assert.equal(statusBtn.textContent, "1 conflict");
    } finally {
        app.dispose();
    }
});

test("reconcileOpenDocumentsAfterSyncResolution transitions open document to Error on reload failure instead of wedging in Loading", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const detail = makeSampleSyncDetail({
        conflictId: "sc_fail_reload",
        entityId: WELCOME_ENTITY_ID,
        relativePath: "Welcome.nom",
    });
    const harnessTransport = createSyncConflictHarnessTransport({
        initialConflictDetails: [detail],
    });
    let failReloads = false;
    const originalGetEntity = harnessTransport.getEntity.bind(harnessTransport);
    const originalOpenVaultFile = harnessTransport.openVaultFile.bind(harnessTransport);
    harnessTransport.getEntity = async (entityId) => {
        if (failReloads) {
            throw new Error("Transient read failure during sync reconcile");
        }
        return originalGetEntity(entityId);
    };
    harnessTransport.openVaultFile = async (relativePath) => {
        if (failReloads) {
            throw new Error("Transient file open failure during sync reconcile");
        }
        return originalOpenVaultFile(relativePath);
    };
    const app = mountApp({
        documentObject,
        globalObject,
        transport: harnessTransport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Open sync conflict dialog and resolve while reload fails transiently.
        documentObject
            .getElementById("sync-conflicts-status-button")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const reviewBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictInspect === "sc_fail_reload"
        );
        assert.ok(reviewBtn);
        reviewBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        failReloads = true;
        const keepRemoteBtn = findDescendant(
            documentObject.body,
            (node) => node.dataset?.conflictAction === "sync-keep_remote"
        );
        assert.ok(keepRemoteBtn);
        keepRemoteBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await flushMicrotasks();
        failReloads = false;

        // If the document remained wedged in Loading, editing + saving in Raw mode would fail
        // because Loading rejects LOCAL_EDIT and SAVE_STARTED. Editing and saving MUST succeed!
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        rawEditor.value = rawEditor.value.replace('"guide"', '"edited_after_fail"');
        rawEditor.dispatchEvent({ type: "input" });
        documentObject.getElementById("raw-save-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const saved = await originalGetEntity(WELCOME_ENTITY_ID);
        assert.ok(
            saved.rawNom.includes("edited_after_fail"),
            "open document must settle to Error (not wedge in Loading) when sync resolution reload fails"
        );
    } finally {
        app.dispose();
    }
});
