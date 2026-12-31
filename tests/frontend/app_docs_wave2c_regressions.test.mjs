// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wave 2C regression tests for `app-docs`:
 * 1. [SECURITY] Vault-generation, disposal, and rename-lock guards across awaits in file/window/clipboard actions
 * 2. [BUG] Live `beforeSnapshot` capture inside serialized `persistStructuredSnapshot` for queued saves
 * 3. [BUG] Post-IPC dirty re-check in `reloadActiveVaultFileFromDisk` preserving mid-reload edits as `Conflict`
 * 4. [BUG] `commitInlineTags` `Promise<boolean>` propagation across navigation and inline commit guards
 * 5. [PERF] Keyed block-slot inline transitions (`setInlineTarget` / `patchBlocks`) keeping sibling blocks alive
 * 6. [PERF] `WeakMap` per-block word-count caching and debounced header word-count updates
 * 7. [PERF] Structural AST equality (zero `JSON.stringify`) and single-pass `classifySingleEntityPatch`
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    pasteBlocksIntoPane,
    pasteIntoFolder,
} from "../../plugins/core/app-docs/ui/clipboard_actions.js";
import { renderDisplayWorkspace } from "../../plugins/core/app-docs/ui/display_view.js";
import {
    DOCUMENT_EVENTS,
    DOCUMENT_STATES,
} from "../../plugins/core/app-docs/ui/document_state_machine.js";
import { createDocumentStore } from "../../plugins/core/app-docs/ui/document_store.js";
import {
    blocksEqualShallowContent,
    classifySingleEntityPatch,
} from "../../plugins/core/app-docs/ui/entity_patch_diff.js";
import { reloadActiveVaultFileFromDisk } from "../../plugins/core/app-docs/ui/external_conflict_sync.js";
import {
    createPlainTextFileInFolder,
    deleteFolderByPath,
    deleteVaultFileByPath,
    moveFolderToFolder,
    moveVaultFileToPath,
    promptMoveFolder,
    renameVaultFolder,
} from "../../plugins/core/app-docs/ui/file_actions.js";
import {
    commitInlineTags,
    ensureInlineCommitted,
    startInlineEdit,
} from "../../plugins/core/app-docs/ui/inline_edit_session.js";
import {
    ensureActiveChangesSaved,
    saveStructuredEntity,
} from "../../plugins/core/app-docs/ui/save_structured.js";
import { createUndoHistoryController } from "../../plugins/core/app-docs/ui/undo_history_controller.js";
import { countDocumentWords } from "../../plugins/core/app-docs/ui/wiki_aids_model.js";
import { deleteEntityById } from "../../plugins/core/app-docs/ui/window_controller.js";
import { createWorkspaceRenderer } from "../../plugins/core/app-docs/ui/workspace_renderer.js";
import {
    WELCOME_ENTITY_ID,
    createFakeTransport,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
} from "./helpers/mock_dom.mjs";

function createDeferred() {
    /** @type {(value?: any) => void} */
    let resolve = () => {};
    /** @type {(reason?: any) => void} */
    let reject = () => {};
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, reject, resolve };
}

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function createVirtualClock() {
    let nowMs = 0;
    let nextId = 1;
    /** @type {Map<number, { callback: () => void, fireAt: number }>} */
    const timers = new Map();
    return {
        activeCount() {
            return timers.size;
        },
        advanceBy(deltaMs) {
            nowMs += deltaMs;
            while (true) {
                let earliestId = null;
                let earliestEntry = null;
                for (const [id, entry] of timers.entries()) {
                    if (entry.fireAt <= nowMs) {
                        if (earliestEntry === null || entry.fireAt < earliestEntry.fireAt) {
                            earliestId = id;
                            earliestEntry = entry;
                        }
                    }
                }
                if (earliestId === null || earliestEntry === null) {
                    break;
                }
                timers.delete(earliestId);
                earliestEntry.callback();
            }
        },
        clearTimeout(id) {
            timers.delete(id);
        },
        setTimeout(callback, delayMs = 0) {
            const id = nextId;
            nextId += 1;
            const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
            timers.set(id, { callback, fireAt: nowMs + safeDelay });
            return id;
        },
    };
}

function makeDocFile(blocks, fields = [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }]) {
    return {
        deleted: [],
        entity: {
            blocks,
            directive: "document",
            fields,
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-30T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };
}

test("Task 1 [SECURITY]: file, window, and clipboard actions abort cleanly on vaultGeneration change or rename lock across awaits", async () => {
    const mutations = [];
    const consumedCuts = [];
    const loggedEvents = [];

    const makeHarness = (overrides = {}) => {
        const state = {
            allEntities: [{ id: WELCOME_ENTITY_ID, relativePath: "docs/Welcome.nom", titlePlain: "Welcome" }],
            collapsedFolders: new Set(),
            entityLookup: new Map([
                [WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, relativePath: "docs/Welcome.nom", titlePlain: "Welcome" }],
            ]),
            entityPathLookup: new Map([
                [
                    "docs/Welcome.nom",
                    { id: WELCOME_ENTITY_ID, relativePath: "docs/Welcome.nom", titlePlain: "Welcome" },
                ],
            ]),
            entityRevisions: new Map(),
            inFlightSavePromise: null,
            isCommittingRename: false,
            saveQueueTail: Promise.resolve(),
            vaultFiles: [{ relativePath: "docs/notes.txt" }],
            vaultFolders: ["docs"],
            vaultGeneration: 1,
            workspace: { focusedPaneId: "win-1", panes: {} },
        };
        const pane = {
            activeDetail: {
                file: makeDocFile([
                    makeBlock("text", "b100", [{ arguments: [{ kind: "quoted", value: "Hello" }], name: "body" }]),
                ]),
                rawNom: "",
                relativePath: "docs/Welcome.nom",
                revision: "rev-1",
                title: "Welcome",
            },
            activeInvalidNom: null,
            activeVaultFile: null,
            document: null,
            draftFile: null,
            editMode: true,
            inlineTarget: null,
            paneId: "win-1",
            rawMode: false,
            viewport: null,
        };
        const runtime = {
            disposed: false,
            documentStore: null,
            filesApi: {
                copyFolder: async () => {
                    mutations.push("copyFolder");
                    return { targetRelativePath: "docs Copy" };
                },
                copyVaultFile: async () => {
                    mutations.push("copyVaultFile");
                    return { isNom: false, relativePath: "docs/notes Copy.txt", sizeBytes: 1 };
                },
                createRawTextFile: async (path) => {
                    mutations.push(`createRawTextFile:${path}`);
                    return { relativePath: path, revision: "rev-2" };
                },
                deleteFolder: async (path) => {
                    mutations.push(`deleteFolder:${path}`);
                },
                deleteVaultFile: async (path) => {
                    mutations.push(`deleteVaultFile:${path}`);
                },
                moveFolder: async (oldPath, newPath) => {
                    mutations.push(`moveFolder:${oldPath}->${newPath}`);
                    return { folders: [], newRelativePath: newPath, oldRelativePath: oldPath };
                },
                moveVaultFile: async (oldPath, newPath) => {
                    mutations.push(`moveVaultFile:${oldPath}->${newPath}`);
                    return {
                        fileName: "renamed.txt",
                        isNom: false,
                        newRelativePath: newPath,
                        oldRelativePath: oldPath,
                        sizeBytes: 1,
                    };
                },
                renameFolder: async (oldPath, nextName) => {
                    mutations.push(`renameFolder:${oldPath}->${nextName}`);
                    return { folders: [], newRelativePath: nextName, oldRelativePath: oldPath };
                },
            },
            getPane: () => pane,
            getVisiblePanes: () => [pane],
            log: {
                debug: (event, fields) => loggedEvents.push({ event, fields, level: "debug" }),
                error: (event, fields) => loggedEvents.push({ event, fields, level: "error" }),
                info: (event, fields) => loggedEvents.push({ event, fields, level: "info" }),
                warn: (event, fields) => loggedEvents.push({ event, fields, level: "warn" }),
            },
            markSessionStateDirty: () => {},
            pluginId: "app-docs",
            shell: {
                clipboard: {
                    consumeCut: (id) => consumedCuts.push(id),
                    read: async () => null,
                },
                notify: () => {},
                showConfirm: async () => true,
                showPrompt: async () => "Scratch.md",
                ...overrides.shell,
            },
            state,
            transport: {
                deleteEntity: async (id) => {
                    mutations.push(`deleteEntity:${id}`);
                },
            },
            windows: new Map([["win-1", pane]]),
        };
        const controllers = {
            explorer: {
                copyFileToFolder: async (source) => {
                    mutations.push(`explorer.copyFile:${source}`);
                    return true;
                },
                copyFolderToFolder: async (source) => {
                    mutations.push(`explorer.copyFolder:${source}`);
                    return true;
                },
                moveFileToFolder: async (source) => {
                    mutations.push(`explorer.moveFile:${source}`);
                    return true;
                },
                moveFolderToFolder: async (source) => {
                    mutations.push(`explorer.moveFolder:${source}`);
                    return true;
                },
                renderFileTree: () => {},
            },
            inline: {
                commitInlineEdit: async () => true,
            },
            navigation: {
                openVaultFileByPath: async () => {},
                syncWindowShellMeta: () => {},
            },
            save: {
                clearAutoSaveTimer: () => {},
                clearRawValidationTimer: () => {},
                ensureActiveChangesSaved: async () => true,
                saveStructuredEntity: async () => {
                    mutations.push("saveStructuredEntity");
                    return true;
                },
                setNotice: () => {},
                waitForInFlightSave: async () => {},
                ...overrides.save,
            },
        };
        return { controllers, pane, runtime };
    };

    // 1a. deleteEntityById across showConfirm vault switch
    {
        const confirmDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: { showConfirm: () => confirmDeferred.promise },
        });
        const pending = deleteEntityById(runtime, controllers, WELCOME_ENTITY_ID, { confirm: true });
        runtime.state.vaultGeneration = 2;
        confirmDeferred.resolve(true);
        await pending;
        assert.equal(mutations.length, 0, "deleteEntityById must not delete after vault switch during showConfirm");
    }

    // 1b. createPlainTextFileInFolder across showPrompt vault switch
    {
        const promptDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: { showPrompt: () => promptDeferred.promise },
        });
        const pending = createPlainTextFileInFolder(runtime, controllers, "docs", "win-1");
        await flushMicrotasks();
        runtime.state.vaultGeneration = 2;
        promptDeferred.resolve("Late.md");
        const result = await pending;
        assert.equal(result, false);
        assert.equal(mutations.length, 0, "createPlainTextFileInFolder must not write after vault switch during showPrompt");
    }

    // 1c. deleteFolderByPath across showConfirm vault switch AND isCommittingRename race
    {
        const confirmDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: { showConfirm: () => confirmDeferred.promise },
        });
        const pending = deleteFolderByPath(runtime, controllers, "docs");
        runtime.state.vaultGeneration = 2;
        confirmDeferred.resolve(true);
        assert.equal(await pending, false);
        assert.equal(mutations.length, 0, "deleteFolderByPath must abort on vault switch during showConfirm");
    }
    {
        const confirmDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: { showConfirm: () => confirmDeferred.promise },
        });
        const pending = deleteFolderByPath(runtime, controllers, "docs");
        runtime.state.isCommittingRename = true;
        confirmDeferred.resolve(true);
        assert.equal(await pending, false);
        assert.equal(mutations.length, 0, "deleteFolderByPath must re-check isCommittingRename after showConfirm");
    }

    // 1d. deleteVaultFileByPath across showConfirm vault switch AND isCommittingRename race
    {
        const confirmDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: { showConfirm: () => confirmDeferred.promise },
        });
        const pending = deleteVaultFileByPath(runtime, controllers, "docs/notes.txt");
        runtime.state.vaultGeneration = 2;
        confirmDeferred.resolve(true);
        assert.equal(await pending, false);
        assert.equal(mutations.length, 0, "deleteVaultFileByPath must abort on vault switch during showConfirm");
    }
    {
        const confirmDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: { showConfirm: () => confirmDeferred.promise },
        });
        const pending = deleteVaultFileByPath(runtime, controllers, "docs/notes.txt");
        runtime.state.isCommittingRename = true;
        confirmDeferred.resolve(true);
        assert.equal(await pending, false);
        assert.equal(mutations.length, 0, "deleteVaultFileByPath must re-check isCommittingRename after showConfirm");
    }

    // 1e. moveVaultFileToPath, moveFolderToFolder, renameVaultFolder across ensureActiveChangesSaved
    for (const scenario of ["vaultSwitch", "renameLock"]) {
        const saveDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            save: { ensureActiveChangesSaved: () => saveDeferred.promise },
        });
        const p1 = moveVaultFileToPath(runtime, controllers, "docs/Welcome.nom", "archive/Welcome.nom");
        if (scenario === "vaultSwitch") {
            runtime.state.vaultGeneration = 2;
        } else {
            runtime.state.isCommittingRename = true;
        }
        saveDeferred.resolve(true);
        assert.equal(await p1, false, `moveVaultFileToPath must abort on ${scenario}`);
    }
    for (const scenario of ["vaultSwitch", "renameLock"]) {
        const saveDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            save: { ensureActiveChangesSaved: () => saveDeferred.promise },
        });
        const p2 = moveFolderToFolder(runtime, controllers, "docs", "archive");
        if (scenario === "vaultSwitch") {
            runtime.state.vaultGeneration = 2;
        } else {
            runtime.state.isCommittingRename = true;
        }
        saveDeferred.resolve(true);
        assert.equal(await p2, false, `moveFolderToFolder must abort on ${scenario}`);
    }
    for (const scenario of ["vaultSwitch", "renameLock"]) {
        const saveDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            save: { ensureActiveChangesSaved: () => saveDeferred.promise },
        });
        const p3 = renameVaultFolder(runtime, controllers, "docs", "docs-renamed");
        if (scenario === "vaultSwitch") {
            runtime.state.vaultGeneration = 2;
        } else {
            runtime.state.isCommittingRename = true;
        }
        saveDeferred.resolve(true);
        assert.equal(await p3, false, `renameVaultFolder must abort on ${scenario}`);
    }

    // 1f. promptMoveFolder across showPrompt vault switch
    {
        const promptDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: { showPrompt: () => promptDeferred.promise },
        });
        const pending = promptMoveFolder(runtime, controllers, "docs");
        runtime.state.vaultGeneration = 2;
        promptDeferred.resolve("archive");
        assert.equal(await pending, false);
        assert.equal(mutations.length, 0, "promptMoveFolder must abort on vault switch during showPrompt");
    }

    // 1g. pasteIntoFolder across clipboard.read() and mid-loop vault switch -> zero consumeCut
    {
        const readDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: {
                clipboard: {
                    consumeCut: (id) => consumedCuts.push(id),
                    read: () => readDeferred.promise,
                },
            },
        });
        const pending = pasteIntoFolder(runtime, controllers, "archive");
        runtime.state.vaultGeneration = 2;
        readDeferred.resolve({
            dataByType: {
                "stratomicon/vault-files": {
                    entries: [{ isDir: false, relativePath: "docs/notes.txt" }],
                },
            },
            effect: "cut",
            id: "cut-1",
            types: ["stratomicon/vault-files"],
        });
        const outcome = await pending;
        assert.equal(outcome.accepted, false);
        assert.equal(mutations.length, 0, "pasteIntoFolder must not mutate after vault switch during clipboard.read");
        assert.equal(consumedCuts.length, 0, "pasteIntoFolder must not consumeCut after vault switch");
    }
    {
        const firstMoveDeferred = createDeferred();
        const movedEntries = [];
        const { controllers, runtime } = makeHarness({
            shell: {
                clipboard: {
                    consumeCut: (id) => consumedCuts.push(id),
                    read: async () => ({
                        dataByType: {
                            "stratomicon/vault-files": {
                                entries: [
                                    { isDir: false, relativePath: "docs/a.txt" },
                                    { isDir: false, relativePath: "docs/b.txt" },
                                ],
                            },
                        },
                        effect: "cut",
                        id: "cut-mid-loop",
                        types: ["stratomicon/vault-files"],
                    }),
                },
            },
        });
        controllers.explorer.moveFileToFolder = async (source) => {
            movedEntries.push(source);
            if (source === "docs/a.txt") {
                return firstMoveDeferred.promise;
            }
            return true;
        };
        const pending = pasteIntoFolder(runtime, controllers, "archive");
        await flushMicrotasks();
        runtime.state.vaultGeneration = 2;
        firstMoveDeferred.resolve(true);
        const outcome = await pending;
        assert.equal(outcome.accepted, false);
        assert.deepEqual(movedEntries, ["docs/a.txt"], "Second entry must never move after mid-loop vault switch");
        assert.equal(consumedCuts.length, 0, "Mid-loop vault switch must not call consumeCut");
    }

    // 1h. pasteBlocksIntoPane across clipboard.read() vault switch -> zero insert & zero consumeCut
    {
        const readDeferred = createDeferred();
        const { controllers, runtime } = makeHarness({
            shell: {
                clipboard: {
                    consumeCut: (id) => consumedCuts.push(id),
                    read: () => readDeferred.promise,
                },
            },
        });
        const pending = pasteBlocksIntoPane(runtime, controllers, "win-1", null);
        runtime.state.vaultGeneration = 2;
        readDeferred.resolve({
            dataByType: {
                "stratomicon/nom-blocks": {
                    blocks: [makeBlock("text", "b999", [{ arguments: [{ kind: "quoted", value: "Cut" }], name: "body" }])],
                },
            },
            effect: "cut",
            id: "cut-block-1",
            types: ["stratomicon/nom-blocks"],
        });
        const outcome = await pending;
        assert.equal(outcome.accepted, false);
        assert.equal(mutations.length, 0);
        assert.equal(consumedCuts.length, 0);
    }

    assert.ok(loggedEvents.length > 0, "Stale vault-generation aborts should emit diagnostic logs");
});

test("Task 2 [BUG]: queued structured saves (S0 -> S1 -> S2 and S0 -> S1 -> S0) compute live beforeSnapshot inside runSerializedSave for accurate patches and two-step Undo/Redo", async () => {
    const baseTransport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });
    const initialDetail = await baseTransport.getEntity(WELCOME_ENTITY_ID);
    const s0 = structuredClone(initialDetail.file);
    s0.entity.blocks = [
        makeBlock("text", "b100", [{ arguments: [{ kind: "quoted", value: "Alpha 0" }], name: "body" }]),
        makeBlock("text", "b200", [{ arguments: [{ kind: "quoted", value: "Beta 0" }], name: "body" }]),
    ];
    const seededDetail = await baseTransport.saveEntity(s0, initialDetail.revision);
    baseTransport.calls.saveEntity.length = 0;
    baseTransport.calls.updateBlock.length = 0;

    let releaseFirstPatch = null;
    let patchCallIndex = 0;
    const transport = {
        ...baseTransport,
        async updateBlock(request) {
            patchCallIndex += 1;
            if (patchCallIndex === 1) {
                await new Promise((resolve) => {
                    releaseFirstPatch = resolve;
                });
            }
            return baseTransport.updateBlock(request);
        },
    };

    const documentStore = createDocumentStore({ getVaultGeneration: () => 1 });
    const { instance: doc } = documentStore.acquire(
        { entityId: WELCOME_ENTITY_ID, kind: "nom_entity", relativePath: seededDetail.relativePath },
        "win:win-1"
    );
    doc.transition({
        detail: seededDetail,
        draftFile: structuredClone(seededDetail.file),
        entityId: WELCOME_ENTITY_ID,
        kind: "nom_entity",
        lastSavedRawSource: seededDetail.rawNom,
        loadSeq: doc.loadSeq,
        relativePath: seededDetail.relativePath,
        revision: seededDetail.revision,
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
        vaultGeneration: 1,
    });

    const pane = {
        activeDetail: seededDetail,
        activeInvalidNom: null,
        activeLayer2Validation: null,
        activeRulesetErrors: [],
        autoSaveTimerId: null,
        document: doc,
        draftFile: structuredClone(seededDetail.file),
        draftTitle: null,
        editMode: true,
        externalChangeConflict: null,
        inlineAutoSaved: false,
        inlineOriginFile: null,
        inlineTarget: null,
        paneId: "win-1",
        rawMode: false,
        viewId: "win:win-1",
        viewport: null,
    };
    doc.subscribe((instance) => {
        pane.activeDetail = instance.state.detail;
        pane.draftFile = instance.state.draftFile;
    });

    const runtime = {
        disposed: false,
        documentStore,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        shell: { notify: () => {} },
        state: {
            allEntities: [],
            entityLookup: new Map(),
            entityPathLookup: new Map(),
            entityRevisions: new Map([[WELCOME_ENTITY_ID, seededDetail.revision]]),
            inFlightSavePromise: null,
            saveQueueTail: Promise.resolve(),
            vaultGeneration: 1,
        },
        transport,
        windows: new Map([["win-1", pane]]),
    };
    /** @type {any} */
    const controllers = {
        bookmarksTags: null,
        explorer: {
            rebuildLookupAndSelectors: () => {},
            refreshHistoryDrawer: async () => {},
            renderFileTree: () => {},
            syncRightPanelViews: () => {},
        },
        navigation: { syncWindowShellMeta: () => {} },
        reactive: { hideExternalChangeBanner: () => {} },
        renderer: { renderActiveWorkspace: () => {} },
        save: null,
        undo: null,
    };
    controllers.save = {
        saveStructuredEntity: (filePayload, msg, undoFile, paneId, saveOptions) =>
            saveStructuredEntity(runtime, controllers, filePayload, msg, undoFile, paneId, saveOptions),
        waitForInFlightSave: async () => {
            if (runtime.state.inFlightSavePromise) {
                await runtime.state.inFlightSavePromise;
            }
        },
    };
    controllers.undo = createUndoHistoryController(runtime, controllers);

    // Queue S0 -> S1 (edits b100) and immediately queue S1 -> S2 (edits b200) while Save 1 is in flight!
    const s1 = structuredClone(seededDetail.file);
    s1.entity.blocks[0].children[0].arguments[0].value = "Alpha 1";
    const s2 = structuredClone(s1);
    s2.entity.blocks[1].children[0].arguments[0].value = "Beta 2";

    const save1 = saveStructuredEntity(runtime, controllers, s1, "Edit block 1.", null, "win-1");
    await flushMicrotasks();
    const save2 = saveStructuredEntity(runtime, controllers, s2, "Edit block 2.", null, "win-1");
    releaseFirstPatch();
    assert.equal(await save1, true);
    assert.equal(await save2, true);

    assert.equal(
        baseTransport.calls.updateBlock.length,
        2,
        "Queued S0->S1->S2 must dispatch two granular updateBlock patches (not fall back to saveEntity)"
    );
    assert.equal(baseTransport.calls.saveEntity.length, 0);

    // Two-step Undo/Redo parity: S2 -> S1 -> S0 -> S1 -> S2
    assert.equal(await controllers.undo.undo("win-1"), true);
    assert.equal(pane.activeDetail.file.entity.blocks[0].children[0].arguments[0].value, "Alpha 1");
    assert.equal(pane.activeDetail.file.entity.blocks[1].children[0].arguments[0].value, "Beta 0");

    assert.equal(await controllers.undo.undo("win-1"), true);
    assert.equal(pane.activeDetail.file.entity.blocks[0].children[0].arguments[0].value, "Alpha 0");
    assert.equal(pane.activeDetail.file.entity.blocks[1].children[0].arguments[0].value, "Beta 0");

    assert.equal(await controllers.undo.redo("win-1"), true);
    assert.equal(pane.activeDetail.file.entity.blocks[0].children[0].arguments[0].value, "Alpha 1");
    assert.equal(await controllers.undo.redo("win-1"), true);
    assert.equal(pane.activeDetail.file.entity.blocks[1].children[0].arguments[0].value, "Beta 2");

    // Now test S0 -> S1 -> S0 queued back-to-back!
    baseTransport.calls.saveEntity.length = 0;
    baseTransport.calls.updateBlock.length = 0;
    controllers.undo.clearAll();
    const revertBase = structuredClone(pane.activeDetail.file);
    const stepA = structuredClone(revertBase);
    stepA.entity.blocks[0].children[0].arguments[0].value = "Transient";
    const stepBack = structuredClone(revertBase);

    patchCallIndex = 0;
    const rev1 = saveStructuredEntity(runtime, controllers, stepA, "Edit transient.", null, "win-1");
    await flushMicrotasks();
    const rev2 = saveStructuredEntity(runtime, controllers, stepBack, "Revert transient.", null, "win-1");
    releaseFirstPatch();
    assert.equal(await rev1, true);
    assert.equal(await rev2, true);
    assert.equal(
        baseTransport.calls.updateBlock.length,
        2,
        "Queued S0->S1->S0 must diff live S1->S0 into granular updateBlock"
    );
    assert.equal(baseTransport.calls.saveEntity.length, 0);
    assert.equal(await controllers.undo.undo("win-1"), true, "Undo after S0->S1->S0 must step back to S1");
    assert.equal(pane.activeDetail.file.entity.blocks[0].children[0].arguments[0].value, "Transient");
    assert.equal(await controllers.undo.undo("win-1"), true, "Second undo must step back to S0");
    assert.equal(pane.activeDetail.file.entity.blocks[0].children[0].arguments[0].value, "Alpha 1");
});

test("Task 3 [BUG]: reloadActiveVaultFileFromDisk re-checks dirty state after openVaultFile IPC and transitions to Conflict without clobbering edits", async () => {
    const documentStore = createDocumentStore({ getVaultGeneration: () => 1 });
    const initialFile = {
        content: "Initial disk text",
        fileName: "notes.txt",
        kind: "raw_text",
        relativePath: "scratch/notes.txt",
        revision: "rev-disk-1",
        sizeBytes: 17,
    };
    const { instance: doc } = documentStore.acquire(
        { kind: "raw_text", relativePath: "scratch/notes.txt" },
        "win:win-1"
    );
    doc.transition({
        detail: null,
        draftFile: null,
        entityId: null,
        invalidNom: null,
        kind: "raw_text",
        lastSavedRawSource: "",
        loadSeq: doc.loadSeq,
        nomDiagnostic: null,
        relativePath: initialFile.relativePath,
        revision: initialFile.revision,
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
        vaultFile: initialFile,
        vaultGeneration: 1,
    });

    let currentEditorText = "Initial disk text";
    let editorDirty = false;
    const rawTextEditor = {
        getContent: () => currentEditorText,
        isDirty: () => editorDirty,
        markSaved: (saved) => {
            currentEditorText = saved;
            editorDirty = false;
        },
        textarea: { value: currentEditorText },
    };
    const pane = {
        activeDetail: null,
        activeInvalidNom: null,
        activeVaultFile: initialFile,
        document: doc,
        editMode: true,
        externalChangeConflict: null,
        paneId: "win-1",
        rawTextEditor,
        viewId: "win:win-1",
        viewport: {
            externalChangeBanner: { hidden: true },
            externalChangeMessage: { textContent: "" },
            externalChangeReloadButton: { hidden: false },
        },
    };
    let rerenderedCount = 0;
    doc.subscribe((instance, _result, event) => {
        pane.activeVaultFile = instance.state.vaultFile;
        pane.externalChangeConflict = instance.state.conflict ? { ...instance.state.conflict } : null;
        if (event.type === DOCUMENT_EVENTS.LOAD_SUCCEEDED && event.renderViews !== false) {
            rerenderedCount += 1;
            currentEditorText = instance.state.vaultFile.content;
            editorDirty = false;
        }
    });

    const openDeferred = createDeferred();
    const runtime = {
        disposed: false,
        documentStore,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        log: { debug: () => {}, error: () => {}, info: () => {}, warn: () => {} },
        state: { vaultGeneration: 1 },
        transport: {
            openVaultFile: () => openDeferred.promise,
        },
        windows: new Map([["win-1", pane]]),
    };
    const controllers = {
        conflict: { syncIndicators: () => {} },
        navigation: { loadVaultFileIntoActiveView: async () => {} },
        save: { setNotice: () => {} },
    };

    const reloadPromise = reloadActiveVaultFileFromDisk(runtime, controllers, {
        force: false,
        paneId: "win-1",
    });
    // User types while transport.openVaultFile is in flight!
    currentEditorText = "User typed during reload IPC";
    editorDirty = true;

    openDeferred.resolve({
        ...initialFile,
        content: "External disk change",
        revision: "rev-disk-2",
    });
    await reloadPromise;

    assert.equal(doc.status, DOCUMENT_STATES.CONFLICT, "Document must transition to Conflict instead of Clean");
    assert.equal(rawTextEditor.getContent(), "User typed during reload IPC", "Unsaved user edits must not be clobbered");
    assert.equal(rerenderedCount, 0, "Raw text view must not be overwritten on mid-IPC dirty conflict");
    assert.ok(pane.externalChangeConflict !== null, "Conflict metadata must be populated");
});

test("Task 4 [BUG]: commitInlineTags returns Promise<boolean> and propagates failure through ensureActiveChangesSaved, ensureInlineCommitted, and startInlineEdit", async () => {
    const detail = {
        file: makeDocFile([
            makeBlock("text", "b100", [{ arguments: [{ kind: "quoted", value: "Body" }], name: "body" }]),
        ]),
        rawNom: "",
        relativePath: "Welcome.nom",
        revision: "rev-1",
        title: "Welcome",
    };
    let saveShouldSucceed = false;
    const pane = {
        activeDetail: detail,
        activeInvalidNom: null,
        activeVaultFile: null,
        autoSaveTimerId: null,
        document: null,
        draftFile: structuredClone(detail.file),
        draftTitle: null,
        editMode: true,
        inlineAutoSaved: false,
        inlineBlurState: { pendingTask: null, pendingTimerId: null },
        inlineOriginFile: null,
        inlineTarget: { kind: "tags" },
        isCommittingInline: false,
        paneId: "win-1",
        rawMode: false,
        viewport: {
            displayPane: {
                querySelector: (selector) =>
                    selector === ".inline-tag-input" ? { value: "urgent, review" } : null,
            },
        },
    };
    const runtime = {
        autocomplete: { close: () => {} },
        disposed: false,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        shell: { nomViews: null },
        state: {
            activeSchema: null,
            inFlightSavePromise: null,
            vaultGeneration: 1,
        },
    };
    let renderCalls = 0;
    const controllers = {
        inline: {
            commitInlineAliases: async () => true,
            commitInlineEdit: async () => true,
            commitInlineTags: (rawTags, fromBlur, paneId) =>
                commitInlineTags(runtime, controllers, rawTags, fromBlur, paneId),
        },
        renderer: {
            renderActiveWorkspace: () => {
                renderCalls += 1;
            },
        },
        save: {
            clearAutoSaveTimer: () => {},
            isStructuredDirty: () => false,
            isTitleDirty: () => false,
            saveStructuredEntity: async () => saveShouldSucceed,
            setNotice: () => {},
            waitForInFlightSave: async () => {},
        },
    };

    const directFail = await commitInlineTags(runtime, controllers, "urgent", true, "win-1");
    assert.equal(directFail, false, "commitInlineTags must return false when saveStructuredEntity fails");

    const navAllowed = await ensureActiveChangesSaved(runtime, controllers, "win-1");
    assert.equal(navAllowed, false, "ensureActiveChangesSaved must abort navigation when commitInlineTags fails");

    const committedOk = await ensureInlineCommitted(runtime, controllers, pane);
    assert.equal(committedOk, false, "ensureInlineCommitted must return false when commitInlineTags fails");

    await startInlineEdit(runtime, controllers, { blockId: "b100", kind: "block" }, "win-1");
    assert.equal(
        pane.inlineTarget?.kind,
        "tags",
        "startInlineEdit must abort switching inline target when commitPriorInlineTarget tag commit fails"
    );
    assert.equal(renderCalls, 0);

    saveShouldSucceed = true;
    const directSuccess = await commitInlineTags(runtime, controllers, "urgent", true, "win-1");
    assert.equal(directSuccess, true, "commitInlineTags must return true when save succeeds");
    const navAllowedAfterFix = await ensureActiveChangesSaved(runtime, controllers, "win-1");
    assert.equal(navAllowedAfterFix, true);
});

test("Task 5 [PERF]: setInlineTarget / patchBlocks remounts only entering/exiting block cards while keeping sibling plugin Web Components alive and skipping side-drawer rebuilds", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject({ document: doc });
    const blocksContainer = doc.createElement("div");
    const headerMetaContainer = doc.createElement("div");
    const titleContainer = doc.createElement("div");
    const validationContainer = doc.createElement("div");

    const b1 = makeBlock("text", "b100", [{ arguments: [{ kind: "quoted", value: "First paragraph" }], name: "body" }]);
    const b2 = makeBlock("app-table::query", "b200", [
        { arguments: [{ kind: "quoted", value: "tasks" }], name: "source" },
    ]);
    const b3 = makeBlock("text", "b300", [{ arguments: [{ kind: "quoted", value: "Third paragraph" }], name: "body" }]);
    const file = makeDocFile([b1, b2, b3]);
    const detail = {
        file,
        rawNom: "",
        relativePath: "Dashboard.nom",
        revision: "rev-1",
        title: "Dashboard",
    };

    /** @type {Record<string, { disposeCount: number, mountCount: number, queryCount: number }>} */
    const blockMetrics = {
        b100: { disposeCount: 0, mountCount: 0, queryCount: 0 },
        b200: { disposeCount: 0, mountCount: 0, queryCount: 0 },
        b300: { disposeCount: 0, mountCount: 0, queryCount: 0 },
    };

    const nomViews = {
        async mountBlockView(container, _entityDirective, blockDirective, nomContext) {
            const blockId = nomContext.block.id;
            blockMetrics[blockId].mountCount += 1;
            if (blockDirective === "app-table::query") {
                blockMetrics[blockId].queryCount += 1;
            }
            const node = doc.createElement("div");
            node.className = nomContext.isEditing ? "mock-block-editor" : "mock-block-view";
            node.dataset.mountedBlockId = blockId;
            if (nomContext.isEditing) {
                const input = doc.createElement("textarea");
                input.value = nomContext.block.children?.[0]?.arguments?.[0]?.value ?? "";
                node.appendChild(input);
                nomContext.onRegisterFocusTarget?.(input);
            } else {
                node.textContent = nomContext.block.children?.[0]?.arguments?.[0]?.value ?? "";
            }
            container.replaceChildren(node);
            return {
                dispose() {
                    blockMetrics[blockId].disposeCount += 1;
                },
                element: node,
                pluginId: blockDirective.includes("::") ? "app-table" : "app-docs",
                update() {},
            };
        },
        async mountEntityView(container, _entityDirective, nomContext) {
            const host = doc.createElement("div");
            host.className = "mock-entity-host";
            const blocks = nomContext.file.entity.blocks;
            for (let index = 0; index < blocks.length; index += 1) {
                const slot = doc.createElement("div");
                slot.className = "block-mount-slot";
                host.appendChild(slot);
                void nomContext.mountBlock(slot, blocks[index], index);
            }
            container.replaceChildren(host);
            return {
                dispose() {},
                element: host,
                pluginId: "app-docs",
                update() {},
            };
        },
        resolveBlockHandler: () => ({ id: "mock" }),
        resolveEntityHandler: () => ({ id: "mock-entity" }),
    };

    const callbacks = {
        onApplyFormat: () => {},
        onCancelInline: () => {},
        onCommitInline: () => {},
        onCommitInlineAliases: () => {},
        onCommitInlineTags: () => {},
        onCopyDeepLink: () => {},
        onCopyText: async () => true,
        onCreateFromTemplate: () => {},
        onDirtyChange: () => {},
        onDraftTitleChange: () => {},
        onInlineFocusOut: () => {},
        onInputBlock: () => {},
        onInputFile: () => {},
        onMutateBlock: async () => true,
        onMutateFile: async () => true,
        onNavigateLink: () => {},
        onQuickMoveBlock: () => {},
        onQuickRemoveBlock: () => {},
        onQuickRemoveTag: () => {},
        onRerender: () => {},
        onStartBlockDrag: () => {},
        onStartInlineBlock: () => {},
        onStartInlineTags: () => {},
        onStartInlineTitle: () => {},
        registerInlineField: () => {},
    };

    const handle = renderDisplayWorkspace(
        { blocksContainer, headerMetaContainer, titleContainer, validationContainer },
        detail,
        structuredClone(file),
        {
            editingTarget: null,
            globalObject,
            highlightedBlockId: null,
            nomViews,
            readOnly: false,
            theme: "dark",
        },
        new Map(),
        callbacks
    );
    await handle.ready;

    assert.equal(typeof handle.setInlineTarget, "function", "DisplayWorkspaceHandle must expose setInlineTarget");
    assert.equal(typeof handle.patchBlocks, "function", "DisplayWorkspaceHandle must expose patchBlocks");

    const siblingNodeBefore = blocksContainer.querySelector('[data-mounted-block-id="b200"]');
    assert.ok(siblingNodeBefore !== null);
    assert.equal(blockMetrics.b200.mountCount, 1);
    assert.equal(blockMetrics.b200.disposeCount, 0);

    // Enter inline edit on b100 -> ONLY b100 remounts; sibling b200 and b300 stay alive!
    const enterB1 = handle.setInlineTarget(
        { blockId: "b100", focusHint: null, kind: "block" },
        { detail, draftFile: structuredClone(file), highlightedBlockId: null }
    );
    assert.equal(enterB1.handled, true, "setInlineTarget must handle same-entity block inline enter in place");
    await enterB1.ready;

    const siblingNodeAfterEnter = blocksContainer.querySelector('[data-mounted-block-id="b200"]');
    assert.ok(siblingNodeBefore === siblingNodeAfterEnter, "Sibling plugin DOM element must remain the exact same live node");
    assert.equal(blockMetrics.b200.mountCount, 1, "Sibling plugin block must not remount");
    assert.equal(blockMetrics.b200.disposeCount, 0, "Sibling plugin block must not dispose");
    assert.equal(blockMetrics.b200.queryCount, 1, "Sibling app-table::query must not re-run queryVault");
    assert.equal(blockMetrics.b300.mountCount, 1, "Sibling prose block must not remount");
    assert.equal(blockMetrics.b300.disposeCount, 0, "Sibling prose block must not dispose");
    assert.equal(blockMetrics.b100.mountCount, 2, "Entering block b100 must remount into edit mode");
    assert.equal(blockMetrics.b100.disposeCount, 1, "Entering block b100 must dispose its prior resting handle");

    // Save edited b100 and exit inline edit via patchBlocks -> ONLY b100 remounts!
    const updatedFile = structuredClone(file);
    updatedFile.entity.blocks[0].children[0].arguments[0].value = "First paragraph updated";
    const updatedDetail = { ...detail, file: updatedFile, revision: "rev-2" };
    const exitB1 = handle.patchBlocks({
        detail: updatedDetail,
        draftFile: structuredClone(updatedFile),
        editingTarget: null,
        highlightedBlockId: null,
    });
    assert.equal(exitB1.handled, true, "patchBlocks must handle single-block exit + update in place");
    await exitB1.ready;

    const siblingNodeAfterExit = blocksContainer.querySelector('[data-mounted-block-id="b200"]');
    assert.ok(siblingNodeBefore === siblingNodeAfterExit, "Sibling plugin DOM element must survive commit/exit");
    assert.equal(blockMetrics.b200.mountCount, 1);
    assert.equal(blockMetrics.b200.disposeCount, 0);
    assert.equal(blockMetrics.b300.mountCount, 1);
    assert.equal(blockMetrics.b300.disposeCount, 0);
    assert.equal(blockMetrics.b100.mountCount, 3);
    assert.equal(
        blocksContainer.querySelector('[data-mounted-block-id="b100"]')?.textContent,
        "First paragraph updated"
    );

    // Also verify workspace_renderer skips side-drawer rebuilds on inline transition!
    let drawerRebuilds = 0;
    const pane = {
        activeDetail: updatedDetail,
        activeDisplayView: handle,
        activeInvalidNom: null,
        activeLayer2Validation: null,
        activeRulesetErrors: [],
        blockDragController: { cancel: () => {} },
        displayRenderPromise: null,
        displayRenderSeq: 1,
        draftFile: structuredClone(updatedFile),
        draftTitle: null,
        editMode: true,
        highlightedBlockId: null,
        inlineTarget: { blockId: "b300", focusHint: null, kind: "block" },
        isPreservingDisplayScroll: false,
        paneId: "win-1",
        rawMode: false,
        renderedDisplayEntityId: WELCOME_ENTITY_ID,
        viewport: {
            addBlockBar: { hidden: false, replaceChildren: () => {} },
            displayBlocks: blocksContainer,
            displayPane: doc.createElement("div"),
            docWordCount: doc.createElement("span"),
            editModeButton: { classList: { toggle: () => {} }, setAttribute: () => {} },
            rawModeButton: { classList: { toggle: () => {} }, disabled: false, setAttribute: () => {} },
            rawNomEditor: {
                classList: { toggle: () => {} },
                readOnly: false,
                removeAttribute: () => {},
                setAttribute: () => {},
                value: "",
            },
            rawPane: doc.createElement("div"),
            workspaceScroll: { scrollTop: 42 },
        },
    };
    const rendererRuntime = {
        autocomplete: { close: () => {} },
        disposed: false,
        documentObject: doc,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        globalObject,
        shell: {
            clipboard: { getInfo: () => null },
            getTheme: () => "dark",
            nomViews,
        },
        state: {
            activeSchema: null,
            entityLookup: new Map(),
            workspace: { focusedPaneId: "win-1", panes: {} },
        },
        windows: new Map([["win-1", pane]]),
    };
    const rendererControllers = {
        bookmarksTags: {
            renderBookmarksDrawers: () => {
                drawerRebuilds += 1;
            },
            renderTagsDrawers: () => {
                drawerRebuilds += 1;
            },
            syncHeaderBookmarkButton: () => {},
        },
        explorer: {
            renderFileTree: () => {
                drawerRebuilds += 1;
            },
            syncRightPanelViews: () => {
                drawerRebuilds += 1;
            },
        },
        inline: { clearPendingInlineBlur: () => {} },
        navigation: { syncWindowShellMeta: () => {} },
        save: { isRawDirty: () => false },
    };
    const renderer = createWorkspaceRenderer(rendererRuntime, rendererControllers);
    renderer.renderActiveWorkspace("win-1", { focusInlineTarget: true, inlineTransitionOnly: true });
    await pane.displayRenderPromise;

    assert.equal(drawerRebuilds, 0, "Inline target transition must skip all side-drawer rebuilds");
    assert.equal(blockMetrics.b200.disposeCount, 0, "Sibling plugin block must stay alive through workspace_renderer");
    assert.equal(blockMetrics.b300.mountCount, 2, "Entering b300 must remount b300");
    handle.dispose();
});

test("Task 6 [PERF]: countDocumentWords caches per-block stats in WeakMap and header word count debounces rapid typing bursts cleanly", async (t) => {
    const blocks = [];
    for (let index = 0; index < 40; index += 1) {
        blocks.push(
            makeBlock("text", `b${String(index).padStart(3, "0")}`, [
                { arguments: [{ kind: "quoted", value: `Block ${index} has five words.` }], name: "body" },
            ])
        );
    }
    const file = makeDocFile(blocks);
    const initialStats = countDocumentWords(file, null);
    assert.equal(initialStats.wordCount, 200);

    // Mutate one block in place and verify accurate recomputation.
    blocks[5].children[0].arguments[0].value = "Just two";
    const afterInPlace = countDocumentWords(file, null);
    assert.equal(afterInPlace.wordCount, 197);

    // Replace one block reference and verify accurate recomputation.
    const nextFile = {
        ...file,
        entity: {
            ...file.entity,
            blocks: file.entity.blocks.map((block, index) =>
                index === 10
                    ? makeBlock("text", block.id, [
                          { arguments: [{ kind: "quoted", value: "One" }], name: "body" },
                      ])
                    : block
            ),
        },
    };
    const afterReplace = countDocumentWords(nextFile, null);
    assert.equal(afterReplace.wordCount, 193);

    // Dynamic interlink title rename in entityLookup invalidates only the block referencing it.
    const linkedBlock = makeBlock("text", "b900", [
        { arguments: [{ kind: "quoted", value: `See [[${WELCOME_ENTITY_ID}]] now` }], name: "body" },
    ]);
    const linkedFile = makeDocFile([linkedBlock]);
    const lookup = new Map([[WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, titlePlain: "One" }]]);
    assert.equal(countDocumentWords(linkedFile, lookup).wordCount, 3);
    lookup.set(WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, titlePlain: "Four Distinct Title Words" });
    assert.equal(countDocumentWords(linkedFile, lookup).wordCount, 6);

    // Debounced header word-count updates during rapid typing burst using virtual clock.
    const clock = createVirtualClock();
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        ...createMockGlobalObject({ document: doc }),
        clearTimeout: (id) => clock.clearTimeout(id),
        setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
    };
    const transport = createFakeTransport({});
    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: doc,
        globalObject,
        transport,
    });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const firstWin = doc.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    firstWin.querySelector("#mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    firstWin.querySelector(".block-card-text .inline-editable-surface").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const wordCountBadge = firstWin.querySelector("#doc-word-count");
    const textarea = firstWin.querySelector(".block-text-area");
    assert.ok(wordCountBadge !== null && textarea !== null);

    // Measure baseline non-text-block words (e.g. sibling heading block in Welcome doc).
    textarea.value = "";
    textarea.dispatchEvent({ type: "input" });
    clock.advanceBy(200);
    const baseOtherWords = Number.parseInt(wordCountBadge.dataset.wordCount ?? "0", 10);

    let textUpdates = 0;
    let currentLabel = wordCountBadge.textContent;
    Object.defineProperty(wordCountBadge, "textContent", {
        configurable: true,
        get() {
            return currentLabel;
        },
        set(nextValue) {
            currentLabel = String(nextValue);
            textUpdates += 1;
        },
    });

    // Rapid 10-keystroke burst spaced 20ms apart (< 150ms debounce window):
    // Keystroke 1 updates on leading edge; keystrokes 2..10 coalesce into ONE trailing update!
    for (let step = 1; step <= 10; step += 1) {
        textarea.value = Array.from({ length: step }, (_, i) => `word${i}`).join(" ");
        textarea.dispatchEvent({ type: "input" });
        if (step < 10) {
            clock.advanceBy(20);
        }
    }
    assert.equal(textUpdates, 1, "Rapid keystrokes within debounce window must not update DOM on every keystroke");
    assert.equal(wordCountBadge.textContent, `${baseOtherWords + 1} words`);

    clock.advanceBy(150);
    assert.equal(textUpdates, 2, "Trailing debounced update must fire once after 150ms quiet window");
    assert.equal(wordCountBadge.textContent, `${baseOtherWords + 10} words`);

    // Teardown clears all pending word-count timers cleanly.
    textarea.value = "one two three";
    textarea.dispatchEvent({ type: "input" });
    textarea.value = "one two three four";
    textarea.dispatchEvent({ type: "input" });
    app.dispose();
    assert.equal(clock.activeCount(), 0, "Disposing app must clear all pending word-count debounce timers");
});

test("Task 7 [PERF]: entity_patch_diff uses structural AST equality without JSON.stringify and single-pass move/update/insert/delete classification", () => {
    const subBlock = {
        children: [{ arguments: [{ kind: "quoted", value: "nested" }], kind: "field", name: "note" }],
        directive: "item",
        id: "sb01",
        kind: "sub_block",
        modified: null,
    };
    const b1 = makeBlock("text", "b100", [
        { arguments: [{ kind: "quoted", value: "One" }], name: "body" },
    ]);
    b1.children.push(subBlock);
    const b2 = makeBlock("text", "b200", [
        { arguments: [{ kind: "quoted", value: "Two" }], name: "body" },
    ]);
    const b3 = makeBlock("text", "b300", [
        { arguments: [{ kind: "quoted", value: "Three" }], name: "body" },
    ]);
    const b4 = makeBlock("text", "b400", [
        { arguments: [{ kind: "quoted", value: "Four" }], name: "body" },
    ]);
    const baseFile = makeDocFile([b1, b2, b3, b4], [
        { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
        { arguments: [{ kind: "quoted", value: "alpha" }], name: "tags" },
    ]);

    const originalStringify = JSON.stringify;
    JSON.stringify = () => {
        throw new Error("entity_patch_diff must not call JSON.stringify");
    };
    try {
        // Identical & reference-equal checks
        assert.equal(blocksEqualShallowContent(b1, b1), true);
        assert.equal(classifySingleEntityPatch(baseFile, baseFile), null);
        assert.equal(classifySingleEntityPatch(baseFile, structuredClone(baseFile)), null);

        // Single-block update (including nested sub-block difference detection)
        const updatedSub = structuredClone(baseFile);
        updatedSub.entity.blocks[0].children[1].children[0].arguments[0].value = "nested changed";
        const subPatch = classifySingleEntityPatch(baseFile, updatedSub);
        assert.equal(subPatch?.kind, "update_block");
        assert.equal(subPatch?.blockId, "b100");

        // Append & insert_block_after & delete_block
        const appended = structuredClone(baseFile);
        appended.entity.blocks.push(
            makeBlock("text", "b500", [{ arguments: [{ kind: "quoted", value: "Five" }], name: "body" }])
        );
        assert.equal(classifySingleEntityPatch(baseFile, appended)?.kind, "append_block");

        const inserted = structuredClone(baseFile);
        inserted.entity.blocks.splice(
            2,
            0,
            makeBlock("text", "b250", [{ arguments: [{ kind: "quoted", value: "Mid" }], name: "body" }])
        );
        const insertPatch = classifySingleEntityPatch(baseFile, inserted);
        assert.equal(insertPatch?.kind, "insert_block_after");
        assert.equal(insertPatch?.afterBlockId, "b200");

        const deleted = structuredClone(baseFile);
        deleted.entity.blocks.splice(1, 1);
        const deletePatch = classifySingleEntityPatch(baseFile, deleted);
        assert.equal(deletePatch?.kind, "delete_block");
        assert.equal(deletePatch?.blockId, "b200");

        // Single-block forward move (b100 from 0 -> 2: [b2, b3, b1, b4])
        const movedForward = structuredClone(baseFile);
        movedForward.entity.blocks = [
            movedForward.entity.blocks[1],
            movedForward.entity.blocks[2],
            movedForward.entity.blocks[0],
            movedForward.entity.blocks[3],
        ];
        const forwardPatch = classifySingleEntityPatch(baseFile, movedForward);
        assert.equal(forwardPatch?.kind, "move_block");
        assert.equal(forwardPatch?.blockId, "b100");
        assert.equal(forwardPatch?.targetPosition, 2);

        // Single-block backward move (b400 from 3 -> 1: [b1, b4, b2, b3])
        const movedBackward = structuredClone(baseFile);
        movedBackward.entity.blocks = [
            movedBackward.entity.blocks[0],
            movedBackward.entity.blocks[3],
            movedBackward.entity.blocks[1],
            movedBackward.entity.blocks[2],
        ];
        const backwardPatch = classifySingleEntityPatch(baseFile, movedBackward);
        assert.equal(backwardPatch?.kind, "move_block");
        assert.equal(backwardPatch?.blockId, "b400");
        assert.equal(backwardPatch?.targetPosition, 1);

        // Multi-block permutation (not achievable in 1 move: [b2, b1, b4, b3]) -> null
        const doubleSwap = structuredClone(baseFile);
        doubleSwap.entity.blocks = [
            doubleSwap.entity.blocks[1],
            doubleSwap.entity.blocks[0],
            doubleSwap.entity.blocks[3],
            doubleSwap.entity.blocks[2],
        ];
        assert.equal(classifySingleEntityPatch(baseFile, doubleSwap), null);

        // Field set & remove without JSON.stringify
        const fieldSet = structuredClone(baseFile);
        fieldSet.entity.fields[1].arguments.push({ kind: "quoted", value: "beta" });
        assert.equal(classifySingleEntityPatch(baseFile, fieldSet)?.kind, "set_entity_field");

        const fieldRemoved = structuredClone(baseFile);
        fieldRemoved.entity.fields = fieldRemoved.entity.fields.filter((f) => f.name !== "tags");
        assert.equal(classifySingleEntityPatch(baseFile, fieldRemoved)?.kind, "remove_entity_field");
    } finally {
        JSON.stringify = originalStringify;
    }
});
