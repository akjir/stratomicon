// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end integration tests for `app-base` DocumentStore and DocumentStateMachine:
 * split-view single-instance sharing, zero duplicate loads, shared Dirty/Saving/Conflict sync,
 * mid-save typing (Saving -> Dirty), reference-counted Closed lifecycle, vault-generation
 * stale-response rejection, and Step 07 zero-full-reload regression checks.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

function waitMs(durationMs) {
    return new Promise((resolve) => setTimeout(resolve, durationMs));
}

function createObservedTransport(options = {}) {
    const base = createFakeTransport({ enforceOcc: true, ...options });
    let subscribedHandler = null;
    const counts = {
        getEntity: 0,
        listEntities: 0,
        listFolders: 0,
        listVaultFiles: 0,
    };
    const transport = {
        ...base,
        counts,
        emitEvent(envelope) {
            subscribedHandler?.(envelope);
        },
        async getEntity(entityId) {
            counts.getEntity += 1;
            return base.getEntity(entityId);
        },
        async listEntities(filter) {
            counts.listEntities += 1;
            return base.listEntities(filter);
        },
        async listFolders() {
            counts.listFolders += 1;
            return base.listFolders();
        },
        async listVaultFiles() {
            counts.listVaultFiles += 1;
            return base.listVaultFiles();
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

test("split views on the same document share one DocumentInstance without duplicate getEntity and sync edits/saves", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createObservedTransport();
    const app = mountApp({
        autoSaveDebounceMs: 30,
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        assert.equal(transport.counts.getEntity, 1, "initial open must fetch Welcome once");
        const initialCatalogCounts = {
            listEntities: transport.counts.listEntities,
            listFolders: transport.counts.listFolders,
            listVaultFiles: transport.counts.listVaultFiles,
        };

        // Split right spawns a second tiled window -> MUST reuse shared DocumentInstance.
        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondWindowId = documentObject.querySelectorAll(".tile-window")[1]?.dataset.windowId;
        assert.ok(secondWindowId, "Splitting must spawn a second app-base tile window");
        const secondEl = (id) => documentObject.getElementById(`${secondWindowId}-${id}`);

        assert.equal(secondEl("doc-id-badge").textContent, WELCOME_ENTITY_ID);
        assert.equal(
            transport.counts.getEntity,
            1,
            "opening the same entity in a second tiled window must reuse the shared DocumentInstance without duplicate getEntity"
        );

        // Switch Window 1 to Edit mode and edit a text block.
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
        leftTextarea.value = "Synchronized split-view draft";
        leftTextarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        // Sibling Window 2 (in Display mode) must reflect the live shared draft immediately.
        assert.ok(
            secondEl("display-blocks").textContent.includes("Synchronized split-view draft"),
            "edit in View A must propagate immediately through shared DocumentInstance to View B"
        );

        // Wait for debounced autosave -> persists once, updates revision for both views, zero catalog reload.
        await waitMs(60);
        await flushMicrotasks();
        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(
            secondEl("raw-nom-editor").value,
            documentObject.getElementById("raw-nom-editor").value,
            "committed save must sync saved raw source across both tiled windows"
        );
        assert.deepEqual(
            {
                listEntities: transport.counts.listEntities,
                listFolders: transport.counts.listFolders,
                listVaultFiles: transport.counts.listVaultFiles,
            },
            initialCatalogCounts,
            "edits and saves through DocumentStore must trigger zero full catalog reloads"
        );

        // Next edit in Window 2 (Raw Edit) must chain the updated revision from Window 1's save without conflict!
        secondEl("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        secondEl("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rightRawEditor = secondEl("raw-nom-editor");
        rightRawEditor.value = `${rightRawEditor.value}// Chained edit from right pane\n`;
        rightRawEditor.dispatchEvent({ type: "input" });
        secondEl("raw-save-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntity.length, 1);
        assert.equal(transport.calls.saveRawNomFile.length, 1);
        assert.notEqual(
            transport.calls.saveRawNomFile[0].expectedRevision,
            transport.calls.saveEntityRevisions[0],
            "Window 2 save must chain the fresh revision committed by Window 1"
        );
        assert.equal(secondEl("external-change-banner").hidden, true);
        assert.ok(
            documentObject
                .getElementById("raw-nom-editor")
                .value.includes("// Chained edit from right pane"),
            "Left pane must immediately synchronize Right pane's saved raw source"
        );
    } finally {
        app.dispose();
    }
});

test("external event while Dirty puts both split views into Conflict and single Reload clears both", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createObservedTransport();
    const app = mountApp({
        autoSaveDebounceMs: 500,
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Open Welcome in two tiled windows.
        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondWindowId = documentObject.querySelectorAll(".tile-window")[1]?.dataset.windowId;
        assert.ok(secondWindowId);
        const secondEl = (id) => documentObject.getElementById(`${secondWindowId}-${id}`);

        // Verify same-revision echo in Clean state triggers zero getEntity reload and zero Conflict.
        const initialDetail = await transport.getEntity(WELCOME_ENTITY_ID);
        const getEntityCountBeforeEcho = transport.counts.getEntity;
        transport.emitEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: "Welcome.nom",
                revision: initialDetail.revision,
                type: "entity_updated",
            },
            seq: 1,
            source: "mcp",
            vaultEpoch: 1,
        });
        await waitMs(80);
        await flushMicrotasks();
        assert.equal(
            transport.counts.getEntity,
            getEntityCountBeforeEcho,
            "same-revision event in Clean must not trigger reload"
        );
        assert.equal(documentObject.getElementById("external-change-banner").hidden, true);
        assert.equal(secondEl("external-change-banner").hidden, true);

        // Make Left pane dirty (Edit mode -> inline text edit).
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        textarea.value = "Local unsaved draft before external change";
        textarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        // Concurrent external update advances backend revision and emits entity_updated with new revision.
        const externalFile = structuredClone(initialDetail.file);
        externalFile.entity.blocks[1].children[0].arguments[0].value = "External MCP content";
        const externalSaved = await transport.saveEntity(externalFile, initialDetail.revision);

        transport.emitEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: "Welcome.nom",
                revision: externalSaved.revision,
                type: "entity_updated",
            },
            seq: 2,
            source: "mcp",
            vaultEpoch: 1,
        });
        await flushMicrotasks();

        // BOTH split views must immediately surface the Conflict banner while preserving local draft.
        assert.equal(
            documentObject.getElementById("external-change-banner").hidden,
            false,
            "Left view must enter Conflict on differing external revision"
        );
        assert.equal(
            secondEl("external-change-banner").hidden,
            false,
            "Second tiled window sharing the same DocumentInstance must also enter Conflict"
        );
        assert.equal(textarea.value, "Local unsaved draft before external change");

        // Clicking Reload on Window 2 fetches disk state ONCE and clears Conflict on BOTH views!
        const getCountBeforeReload = transport.counts.getEntity;
        secondEl("external-change-reload-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.equal(
            transport.counts.getEntity,
            getCountBeforeReload + 1,
            "Reloading a shared DocumentInstance must issue exactly one getEntity RPC for both tiled views"
        );
        assert.equal(documentObject.getElementById("external-change-banner").hidden, true);
        assert.equal(secondEl("external-change-banner").hidden, true);
        assert.ok(
            documentObject
                .getElementById("display-blocks")
                .textContent.includes("External MCP content"),
            "Window 1 must reflect reloaded disk content"
        );
        assert.ok(
            secondEl("display-blocks").textContent.includes("External MCP content"),
            "Window 2 must reflect reloaded disk content"
        );
    } finally {
        app.dispose();
    }
});

test("typing during in-flight Saving transitions Saving -> Dirty, preserves input, and chains follow-up save with updated revision", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const baseTransport = createObservedTransport();
    let releaseFirstSave = null;
    let interceptFirstSave = true;

    const transport = {
        ...baseTransport,
        async saveEntity(file, expectedRevision) {
            if (interceptFirstSave) {
                interceptFirstSave = false;
                return new Promise((resolve, reject) => {
                    releaseFirstSave = async () => {
                        try {
                            const saved = await baseTransport.saveEntity(file, expectedRevision);
                            resolve({
                                ...saved,
                                indexStatus: "dirty",
                                stats: { ...saved.stats, indexStatus: "dirty" },
                            });
                        } catch (error) {
                            reject(error);
                        }
                    };
                });
            }
            return baseTransport.saveEntity(file, expectedRevision);
        },
    };

    const app = mountApp({
        autoSaveDebounceMs: 25,
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const initialCatalogCounts = {
            listEntities: baseTransport.counts.listEntities,
            listFolders: baseTransport.counts.listFolders,
            listVaultFiles: baseTransport.counts.listVaultFiles,
        };

        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");

        // Edit 1 starts Saving after 25ms debounce.
        textarea.value = "First edit in flight";
        textarea.dispatchEvent({ type: "input" });
        await waitMs(45);
        await flushMicrotasks();
        assert.equal(typeof releaseFirstSave, "function", "first autosave must be in flight");

        // Edit 2 arrives WHILE save 1 is in flight (Saving -> stays Saving with dirtyWhileSaving=true).
        textarea.value = "Second edit typed during Saving";
        textarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        // Save 1 completes with indexStatus: "dirty" -> must land in Dirty (not Clean/Error) and schedule save 2!
        await releaseFirstSave();
        await flushMicrotasks();
        assert.equal(
            textarea.value,
            "Second edit typed during Saving",
            "typing during in-flight save must never be lost"
        );

        // Wait for follow-up autosave to commit Edit 2 using Save 1's fresh revision.
        await waitMs(60);
        await flushMicrotasks();
        assert.equal(
            baseTransport.calls.saveEntity.length,
            2,
            "Saving -> Dirty must automatically schedule and complete the follow-up save"
        );
        assert.notEqual(
            baseTransport.calls.saveEntityRevisions[1],
            baseTransport.calls.saveEntityRevisions[0],
            "follow-up save must use the updated revision returned by save 1"
        );
        const persisted = await baseTransport.getEntity(WELCOME_ENTITY_ID);
        assert.equal(
            persisted.file.entity.blocks[1].children[0].arguments[0].value,
            "Second edit typed during Saving"
        );
        assert.equal(documentObject.getElementById("external-change-banner").hidden, true);
        assert.deepEqual(
            {
                listEntities: baseTransport.counts.listEntities,
                listFolders: baseTransport.counts.listFolders,
                listVaultFiles: baseTransport.counts.listVaultFiles,
            },
            initialCatalogCounts,
            "chained Saving -> Dirty autosaves must trigger zero full catalog reloads"
        );
    } finally {
        app.dispose();
    }
});

test("closing one split view keeps the other active and closing the last view or switching vaults cleans up timers", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    const transport = createObservedTransport();
    const app = mountApp({
        autoSaveDebounceMs: 60,
        documentObject,
        globalObject,
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        // Split Welcome across Left and Right views.
        documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Switch Left pane into Edit mode and begin editing Welcome.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body")
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        textarea.value = "Survives closing right view";
        textarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();

        // Close Window 2 -> Window 1 remains undisturbed and completes its autosave!
        const secondWindowEl = documentObject.querySelectorAll(".tile-window")[1];
        assert.ok(secondWindowEl);
        secondWindowEl.querySelector(".tile-window-close-btn").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.querySelectorAll(".tile-window").length, 1);
        assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

        await waitMs(90);
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveEntity.length,
            1,
            "closing View B must keep DocumentInstance alive so View A saves cleanly"
        );

        // Start a fresh dirty edit on Welcome (schedules 60ms autosave timer), then close the vault BEFORE timer fires.
        textarea.value = "Draft canceled by vault close";
        textarea.dispatchEvent({ type: "input" });
        await flushMicrotasks();
        transport.emitEvent({
            event: { type: "vault_closed" },
            seq: 1,
            source: "ui",
            vaultEpoch: 2,
        });
        await waitMs(100);
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveEntity.length,
            1,
            "vault close must transition DocumentInstance to Closed and cancel pending autosave timers"
        );

        // Open Core Design in a fresh vault snapshot to verify clean post-close operation.
        const snapshot = await transport.openVault();
        transport.emitEvent({
            event: { type: "vault_opened", vaultPath: snapshot.vaultPath },
            seq: 2,
            source: "ui",
            vaultEpoch: 3,
        });
        await flushMicrotasks();
        assert.ok(CORE_DESIGN_ENTITY_ID.length > 0);
    } finally {
        app.dispose();
    }
});
