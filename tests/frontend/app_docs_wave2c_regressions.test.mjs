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
import fs from "node:fs";
import test from "node:test";

import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    logDocsDiagnostic,
    measureDurationMs,
    nowPerformanceMs,
} from "../../plugins/core/app-docs/ui/app_docs_runtime.js";
import { createLinkAutocomplete } from "../../plugins/core/app-docs/ui/autocomplete.js";
import { createBlockDragController } from "../../plugins/core/app-docs/ui/block_drag.js";
import {
    pasteBlocksIntoPane,
    pasteIntoFolder,
} from "../../plugins/core/app-docs/ui/clipboard_actions.js";
import {
    registerCoreEventHandlers,
    resetWorkspaceForVaultClose,
} from "../../plugins/core/app-docs/ui/core_event_handlers.js";
import { renderDisplayWorkspace } from "../../plugins/core/app-docs/ui/display_view.js";
import {
    DOCUMENT_EVENTS,
    DOCUMENT_STATES,
} from "../../plugins/core/app-docs/ui/document_state_machine.js";
import { createDocumentStore } from "../../plugins/core/app-docs/ui/document_store.js";
import { buildEditorSettingsDom } from "../../plugins/core/app-docs/ui/editor_settings_view.js";
import { renderTemplateEntityView } from "../../plugins/core/app-docs/ui/entity_components.js";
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
import { createFileTreeDragController } from "../../plugins/core/app-docs/ui/file_tree_drag.js";
import {
    commitInlineTags,
    ensureInlineCommitted,
    startInlineEdit,
} from "../../plugins/core/app-docs/ui/inline_edit_session.js";
import { renderListBlockView } from "../../plugins/core/app-docs/ui/list_block_component.js";
import { loadActiveViewFromBackend } from "../../plugins/core/app-docs/ui/pane_loader.js";
import { renderHeadingBlockView } from "../../plugins/core/app-docs/ui/prose_block_components.js";
import { saveRawEntity } from "../../plugins/core/app-docs/ui/save_raw.js";
import { syncRawEditorVisuals } from "../../plugins/core/app-docs/ui/save_raw_visuals.js";
import {
    ensureActiveChangesSaved,
    saveStructuredEntity,
} from "../../plugins/core/app-docs/ui/save_structured.js";
import { appendEditableFieldArgs } from "../../plugins/core/app-docs/ui/schema_field_controls.js";
import {
    applySearchAndFilter,
    invalidateSearchCache,
    isSearchCacheCurrent,
} from "../../plugins/core/app-docs/ui/search_inspector_controller.js";
import { executeApplyTemplateToActiveEntity } from "../../plugins/core/app-docs/ui/template_apply_flow.js";
import {
    openApplyTemplateDialog,
    openSaveAsTemplateDialog,
} from "../../plugins/core/app-docs/ui/template_dialogs.js";
import { createUndoHistoryController } from "../../plugins/core/app-docs/ui/undo_history_controller.js";
import { countDocumentWords } from "../../plugins/core/app-docs/ui/wiki_aids_model.js";
import { deleteEntityById } from "../../plugins/core/app-docs/ui/window_controller.js";
import { bindAutoSizeResizeSync } from "../../plugins/core/app-docs/ui/workspace_bindings.js";
import { buildViewportDom } from "../../plugins/core/app-docs/ui/workspace_dom.js";
import { createWorkspacePaneRuntime } from "../../plugins/core/app-docs/ui/workspace_pane_state.js";
import { createWorkspaceRenderer } from "../../plugins/core/app-docs/ui/workspace_renderer.js";
import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocument,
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
        inline: { startInlineEdit: async () => {} },
        navigation: { setEditMode: async () => {}, syncWindowShellMeta: () => {} },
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
        navigation: { loadActiveViewFromBackend: async () => {}, syncWindowShellMeta: () => {} },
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

test("Wave 3A Task 1 [CRITICAL BUG]: searchCacheEpoch invalidates per-pane search cache after vault mutations and blocks stale in-flight cache writes", async () => {
    const documentObject = createMockDocument();
    const listNode = documentObject.createElement("div");
    const pane = /** @type {any} */ ({
        activeDetail: null,
        drawers: {
            search: {
                searchResultsList: listNode,
            },
        },
        filterDirective: "all",
        paneId: "win-1",
        searchHasMore: false,
        searchLoading: false,
        searchNextCursor: null,
        searchNextOffset: null,
        searchQuery: "alpha",
        searchRequestSeq: 0,
        searchResults: [],
        searchTagFilter: "",
        searchTotalCount: 0,
    });
    const state = /** @type {any} */ ({
        filterDirective: "all",
        searchCacheEpoch: 0,
        searchHasMore: false,
        searchLoading: false,
        searchNextCursor: null,
        searchNextOffset: null,
        searchQuery: "alpha",
        searchResults: [],
        searchTotalCount: 0,
        vaultGeneration: 1,
    });

    /** @type {Array<ReturnType<typeof createDeferred>>} */
    const deferredPages = [];
    const runtime = /** @type {any} */ ({
        disposed: false,
        getFocusedPane: () => pane,
        getVisiblePanes: () => [pane],
        state,
        transport: {
            listEntitiesPage: () => {
                const deferred = createDeferred();
                deferredPages.push(deferred);
                return deferred.promise;
            },
        },
        windows: new Map([["win-1", pane]]),
    });
    const controllers = /** @type {any} */ ({
        navigation: { openEntityById: async () => {} },
        save: { setNotice: () => {} },
    });

    // 1. Fresh search marks cache current for pane.
    const firstSearch = applySearchAndFilter(runtime, controllers, "win-1");
    assert.equal(deferredPages.length, 1);
    deferredPages[0].resolve({
        hasMore: false,
        items: [{ id: WELCOME_ENTITY_ID, relativePath: "docs/Welcome.nom", titlePlain: "Welcome" }],
        limit: 50,
        nextCursor: null,
        nextOffset: null,
        offset: 0,
        totalCount: 1,
    });
    await firstSearch;
    assert.equal(isSearchCacheCurrent(state, pane), true, "fresh per-pane search cache must be current");

    // 2. Vault mutation increments searchCacheEpoch -> invalidates per-pane cache cleanly.
    invalidateSearchCache(state);
    assert.equal(state.searchCacheEpoch, 1);
    assert.equal(
        isSearchCacheCurrent(state, pane),
        false,
        "invalidateSearchCache must invalidate per-pane cached search results via searchCacheEpoch"
    );

    // 3. In-flight search that started BEFORE a vault mutation resolves with pre-mutation cacheEpoch -> NOT current.
    const raceSearch = applySearchAndFilter(runtime, controllers, "win-1");
    invalidateSearchCache(state);
    assert.equal(state.searchCacheEpoch, 2);
    deferredPages[1].resolve({
        hasMore: false,
        items: [],
        limit: 50,
        nextCursor: null,
        nextOffset: null,
        offset: 0,
        totalCount: 0,
    });
    await raceSearch;
    assert.equal(
        isSearchCacheCurrent(state, pane),
        false,
        "search started before vault mutation must not poison per-pane cache as current"
    );
});

test("Wave 3A Task 2 [CRITICAL BUG]: saveRawEntity snapshots beforeRawFile pre-await and guards cross-entity undo stack corruption when pane switches mid-save", async () => {
    const fileAInitial = makeDocFile([
        makeBlock("text", "b100", [{ arguments: [{ kind: "quoted", value: "Entity A before" }], name: "body" }]),
    ]);
    const fileAAfter = makeDocFile([
        makeBlock("text", "b100", [{ arguments: [{ kind: "quoted", value: "Entity A after" }], name: "body" }]),
    ]);
    const fileB = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("text", "b200", [{ arguments: [{ kind: "quoted", value: "Entity B text" }], name: "body" }]),
            ],
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: CORE_DESIGN_ENTITY_ID,
            modified: "2027-01-01T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    const saveDeferred = createDeferred();
    /** @type {Array<{ afterFile: any, beforeFile: any, entityId: string, label: string }>} */
    const recordedMutations = [];
    const traceEvents = [];

    const docObject = createMockDocument();
    const viewportHost = docObject.createElement("div");
    const viewport = buildViewportDom(
        docObject,
        viewportHost,
        () => /** @type {any} */ (docObject.createElement("span")),
        "win-1"
    );
    viewport.rawNomEditor.value = "document A after";
    const pane = /** @type {any} */ ({
        activeDetail: {
            file: fileAInitial,
            rawNom: "document A before",
            relativePath: "docs/A.nom",
            revision: "rev-a-1",
            title: "A",
        },
        activeInvalidNom: null,
        activeLayer2Validation: null,
        activeNomDiagnostic: null,
        activeRulesetErrors: [],
        autoSaveTimerId: null,
        document: null,
        draftFile: structuredClone(fileAInitial),
        draftTitle: null,
        editMode: true,
        inlineAutoSaved: false,
        inlineOriginFile: null,
        inlineTarget: null,
        lastSavedRawSource: "document A before",
        paneId: "win-1",
        rawLineNumbersCache: { lineCount: 1, visualRowCounts: null },
        rawMode: true,
        rawValidationTimerId: null,
        unsavedRawDialogHandle: null,
        viewId: "win:win-1",
        viewport,
    });
    const runtime = /** @type {any} */ ({
        disposed: false,
        documentObject: docObject,
        documentStore: null,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        log: {
            debug: () => {},
            error: () => {},
            info: () => {},
            trace: (event, fields) => traceEvents.push({ event, fields }),
            warn: () => {},
        },
        shell: { notify: () => {} },
        state: {
            allEntities: [],
            editorConfig: { autoFormat: false, tabWidth: 4, wordWrap: false },
            entityLookup: new Map(),
            entityPathLookup: new Map(),
            entityRevisions: new Map([[WELCOME_ENTITY_ID, "rev-a-1"]]),
            inFlightSavePromise: null,
            remoteEntityBlocksCache: new Map(),
            saveQueueTail: Promise.resolve(),
            searchCacheEpoch: 0,
            vaultGeneration: 1,
            workspace: { focusedPaneId: "win-1", panes: {} },
        },
        transport: {
            saveRawNomFile: () => saveDeferred.promise,
        },
        windows: new Map([["win-1", pane]]),
    });
    const controllers = /** @type {any} */ ({
        explorer: {
            rebuildLookupAndSelectors: () => {},
            refreshHistoryDrawer: async () => {},
            renderFileTree: () => {},
            syncRightPanelViews: () => {},
        },
        inline: { startInlineEdit: async () => {} },
        navigation: { setEditMode: async () => {}, syncWindowShellMeta: () => {} },
        reactive: { hideExternalChangeBanner: () => {} },
        renderer: { renderActiveWorkspace: () => {} },
        save: { setNotice: () => {} },
        undo: {
            recordMutation: (entry) => recordedMutations.push(entry),
        },
    });

    // Trigger raw save for Entity A, then switch pane to Entity B BEFORE saveRawNomFile resolves!
    const pendingSave = saveRawEntity(runtime, controllers, { fromAutoSave: false }, "win-1");
    await flushMicrotasks();

    pane.activeDetail = {
        file: fileB,
        rawNom: "document B",
        relativePath: "docs/B.nom",
        revision: "rev-b-1",
        title: "B",
    };
    pane.draftFile = structuredClone(fileB);

    saveDeferred.resolve({
        detail: {
            file: fileAAfter,
            rawNom: "document A after",
            relativePath: "docs/A.nom",
            revision: "rev-a-2",
            title: "A",
        },
        status: "valid",
    });
    assert.equal(await pendingSave, true);

    assert.equal(recordedMutations.length, 1);
    assert.equal(recordedMutations[0].entityId, WELCOME_ENTITY_ID);
    assert.equal(
        recordedMutations[0].beforeFile.entity.id,
        WELCOME_ENTITY_ID,
        "beforeRawFile must come from Entity A pre-await snapshot, never Entity B"
    );
    assert.equal(
        recordedMutations[0].beforeFile.entity.blocks[0].children[0].arguments[0].value,
        "Entity A before"
    );
    assert.equal(
        traceEvents.some((entry) => entry.event === "docs.save_raw" && typeof entry.fields.duration_ms === "number"),
        true,
        "saveRawEntity must emit docs.save_raw trace span with duration_ms"
    );

    // Also verify cross-entity ID rewrite skips undo recording instead of corrupting Entity B's stack.
    recordedMutations.length = 0;
    const rewriteDeferred = createDeferred();
    runtime.transport.saveRawNomFile = () => rewriteDeferred.promise;
    pane.activeDetail = {
        file: fileAInitial,
        rawNom: "document A before",
        relativePath: "docs/A.nom",
        revision: "rev-a-2",
        title: "A",
    };
    pane.viewport.rawNomEditor.value = "document B rewritten";
    const rewriteSave = saveRawEntity(runtime, controllers, { fromAutoSave: false }, "win-1");
    await flushMicrotasks();
    rewriteDeferred.resolve({
        detail: {
            file: fileB,
            rawNom: "document B rewritten",
            relativePath: "docs/A.nom",
            revision: "rev-a-3",
            title: "A",
        },
        status: "valid",
    });
    assert.equal(await rewriteSave, true);
    assert.equal(
        recordedMutations.length,
        0,
        "mismatched beforeRawFile.entity.id vs saved.file.entity.id must skip undo recording"
    );
});

test("Wave 3A Task 3 [HIGH MEM]: undo controller deduplicates adjacent AST snapshots, trims memory, and clears on delete/vault-close", async () => {
    const fileA0 = makeDocFile([
        makeBlock("text", "b1", [{ arguments: [{ kind: "quoted", value: "v0" }], name: "body" }]),
    ]);
    const fileA1 = makeDocFile([
        makeBlock("text", "b1", [{ arguments: [{ kind: "quoted", value: "v1" }], name: "body" }]),
    ]);
    const fileA2 = makeDocFile([
        makeBlock("text", "b1", [{ arguments: [{ kind: "quoted", value: "v2" }], name: "body" }]),
    ]);
    const fileB0 = {
        ...structuredClone(fileA0),
        entity: { ...structuredClone(fileA0.entity), id: CORE_DESIGN_ENTITY_ID },
    };
    const fileB1 = {
        ...structuredClone(fileA1),
        entity: { ...structuredClone(fileA1.entity), id: CORE_DESIGN_ENTITY_ID },
    };

    /** @type {any} */
    let activeFile = structuredClone(fileA2);
    const pane = /** @type {any} */ (createWorkspacePaneRuntime("win-1"));
    pane.activeDetail = { file: activeFile, relativePath: "docs/A.nom", revision: "r1", title: "A" };
    pane.draftFile = structuredClone(activeFile);
    pane.editMode = true;
    const runtime = /** @type {any} */ ({
        disposed: false,
        getPane: () => pane,
        state: { inFlightSavePromise: null, vaultGeneration: 1 },
        transport: {},
    });
    const controllers = /** @type {any} */ ({
        inline: {},
        save: {
            saveStructuredEntity: async (nextFile) => {
                activeFile = structuredClone(nextFile);
                pane.activeDetail = { ...pane.activeDetail, file: activeFile };
                pane.draftFile = structuredClone(activeFile);
                return true;
            },
        },
    });
    const undo = createUndoHistoryController(runtime, controllers);

    // Record 15 sequential edits on Entity A and 2 edits on Entity B.
    let prev = fileA0;
    for (let step = 1; step <= 15; step += 1) {
        const next = makeDocFile([
            makeBlock("text", "b1", [{ arguments: [{ kind: "quoted", value: `v${step}` }], name: "body" }]),
        ]);
        undo.recordMutation({ afterFile: next, beforeFile: prev, entityId: WELCOME_ENTITY_ID, label: `step ${step}` });
        prev = next;
    }
    activeFile = structuredClone(prev);
    pane.activeDetail = { ...pane.activeDetail, file: activeFile };
    undo.recordMutation({ afterFile: fileB1, beforeFile: fileB0, entityId: CORE_DESIGN_ENTITY_ID, label: "edit B" });

    assert.equal(undo.canUndo("win-1"), true);
    // Perform 1 undo so redoStack is populated before trimMemory.
    assert.equal(await undo.undo("win-1"), true);
    assert.equal(undo.canRedo("win-1"), true);
    assert.equal(pane.activeDetail.file.entity.blocks[0].children[0].arguments[0].value, "v14");

    // trimMemory keeping only Entity A evicts Entity B, drops redoStack, and caps Entity A depth to 10.
    undo.trimMemory(new Set([WELCOME_ENTITY_ID]));
    assert.equal(undo.canRedo("win-1"), false, "trimMemory must drop redo stack");

    let undoSteps = 0;
    while (undo.canUndo("win-1")) {
        assert.equal(await undo.undo("win-1"), true);
        undoSteps += 1;
    }
    assert.equal(undoSteps, 10, "trimMemory must cap retained undo stack per visible entity to 10");

    // Switch pane to Entity B -> must have been evicted by trimMemory.
    pane.activeDetail = { file: fileB1, relativePath: "docs/B.nom", revision: "r2", title: "B" };
    assert.equal(undo.canUndo("win-1"), false, "trimMemory must evict non-visible entities");

    // Re-seed Entity B and verify core:entity:deleted clears Entity B, core:vault:closing clears all.
    undo.recordMutation({ afterFile: fileB1, beforeFile: fileB0, entityId: CORE_DESIGN_ENTITY_ID, label: "edit B" });
    assert.equal(undo.canUndo("win-1"), true);

    /** @type {Map<string, (payload?: any) => void>} */
    const shellListeners = new Map();
    const clearCalls = [];
    const clearAllCalls = [];
    const eventRuntime = /** @type {any} */ ({
        autocomplete: { close: () => {} },
        disposed: false,
        documentStore: null,
        getFocusedPane: () => pane,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        globalObject: createMockGlobalObject(),
        markSessionStateDirty: () => {},
        pluginId: "app-docs",
        shell: {
            on: (topic, handler) => {
                shellListeners.set(topic, handler);
                return () => shellListeners.delete(topic);
            },
        },
        state: {
            allEntities: [{ id: CORE_DESIGN_ENTITY_ID, relativePath: "docs/B.nom", titlePlain: "B" }],
            catalogRevision: 0,
            collapsedFolders: new Set(),
            entityLookup: new Map([[CORE_DESIGN_ENTITY_ID, { id: CORE_DESIGN_ENTITY_ID, relativePath: "docs/B.nom", titlePlain: "B" }]]),
            entityPathLookup: new Map([["docs/B.nom", { id: CORE_DESIGN_ENTITY_ID, relativePath: "docs/B.nom", titlePlain: "B" }]]),
            entityRevisions: new Map(),
            remoteEntityBlocksCache: new Map(),
            searchCacheEpoch: 0,
            searchTimerId: null,
            vaultFiles: [],
            vaultFolders: [],
            vaultGeneration: 1,
            workspace: { focusedPaneId: "win-1", panes: {} },
        },
        windows: new Map([["win-1", pane]]),
    });
    const eventControllers = /** @type {any} */ ({
        bookmarksTags: { clearAll: () => {}, dispose: () => {}, renderBookmarks: () => {}, renderTags: () => {}, resetForVaultClose: () => {} },
        conflict: { closeActiveDialog: () => {}, syncIndicators: () => {} },
        explorer: {
            closeQuickSwitcher: () => {},
            rebuildLookupAndSelectors: () => {},
            renderFileTree: () => {},
            syncRightPanelViews: () => {},
            syncSearchFilters: () => {},
        },
        hoverPreview: { clearCache: () => {}, close: () => {}, invalidateEntity: () => {} },
        inline: { clearPendingInlineBlur: () => {} },
        navigation: { loadActiveViewFromBackend: async () => {}, syncWindowShellMeta: () => {} },
        reactive: { applyVaultSnapshot: () => {}, hideExternalChangeBanner: () => {} },
        renderer: {
            disposeActiveDisplayView: () => {},
            disposeActivePluginHost: () => {},
            renderActiveWorkspace: () => {},
        },
        save: {
            applyEditorConfig: () => {},
            clearAutoSaveTimer: () => {},
            clearRawValidationTimer: () => {},
            refreshEditorConfig: async () => {},
            refreshHistoryConfig: async () => {},
            setNotice: () => {},
        },
        undo: {
            clearAll: () => {
                clearAllCalls.push(true);
                undo.clearAll();
            },
            clearEntity: (id) => {
                clearCalls.push(id);
                undo.clearEntity(id);
            },
        },
    });
    const eventDisposers = [];
    registerCoreEventHandlers(eventRuntime, eventControllers, eventDisposers);

    shellListeners.get("core:entity:deleted")?.({ event: { entityId: CORE_DESIGN_ENTITY_ID } });
    assert.deepEqual(clearCalls, [CORE_DESIGN_ENTITY_ID], "core:entity:deleted must clear deleted entity undo stack");
    assert.equal(undo.canUndo("win-1"), false);

    undo.recordMutation({ afterFile: fileA1, beforeFile: fileA0, entityId: WELCOME_ENTITY_ID, label: "edit A" });
    shellListeners.get("core:vault:closing")?.({});
    assert.equal(clearAllCalls.length >= 1, true, "core:vault:closing must clear all undo stacks");

    resetWorkspaceForVaultClose(eventRuntime, eventControllers);
    assert.equal(clearAllCalls.length >= 2, true, "resetWorkspaceForVaultClose must clear all undo stacks");
    for (const dispose of eventDisposers) {
        dispose();
    }
});

test("Wave 3A Task 4 [HIGH PERF]: same-pane window:focused early-return, catalogRevision entity snapshot cache, rAF ResizeObserver/drag coalescing, passive autocomplete scroll, and paint-only CSS transitions", async () => {
    // 4a. Same-pane window:focused early-returns without closing autocomplete/hoverPreview or marking session dirty.
    /** @type {Map<string, (payload?: any) => void>} */
    const shellListeners = new Map();
    let autocompleteCloseCount = 0;
    let hoverCloseCount = 0;
    let sessionDirtyCount = 0;
    const focusRuntime = /** @type {any} */ ({
        autocomplete: { close: () => (autocompleteCloseCount += 1) },
        disposed: false,
        markSessionStateDirty: () => (sessionDirtyCount += 1),
        pluginId: "app-docs",
        shell: {
            on: (topic, handler) => {
                shellListeners.set(topic, handler);
                return () => shellListeners.delete(topic);
            },
        },
        state: { workspace: { focusedPaneId: "win-1" } },
        windows: new Map([
            ["win-1", { paneId: "win-1" }],
            ["win-2", { paneId: "win-2" }],
        ]),
    });
    const focusDisposers = [];
    registerCoreEventHandlers(
        focusRuntime,
        /** @type {any} */ ({
            hoverPreview: { close: () => (hoverCloseCount += 1) },
            reactive: { applyVaultSnapshot: () => {} },
            save: { refreshEditorConfig: async () => {}, refreshHistoryConfig: async () => {} },
        }),
        focusDisposers
    );
    shellListeners.get("window:focused")?.({ windowId: "win-1" });
    assert.equal(autocompleteCloseCount, 0, "same-pane refocus must not close autocomplete");
    assert.equal(hoverCloseCount, 0, "same-pane refocus must not close hover preview");
    assert.equal(sessionDirtyCount, 0, "same-pane refocus must not mark session state dirty");

    shellListeners.get("window:focused")?.({ windowId: "win-2" });
    assert.equal(autocompleteCloseCount, 1);
    assert.equal(hoverCloseCount, 1);
    assert.equal(sessionDirtyCount, 1);
    for (const dispose of focusDisposers) {
        dispose();
    }

    // 4b. renderDisplayWorkspace reuses cached entities array for unchanged catalogRevision and avoids double-cloning on mount.
    const documentObject = createMockDocument();
    const entityLookup = new Map([
        [WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, relativePath: "docs/Welcome.nom", titlePlain: "Welcome" }],
    ]);
    const detail = {
        file: makeDocFile([
            makeBlock("text", "b1", [{ arguments: [{ kind: "quoted", value: "Hello" }], name: "body" }]),
        ]),
        rawNom: "",
        relativePath: "docs/Welcome.nom",
        revision: "rev-1",
        title: "Welcome",
    };
    /** @type {Array<Array<any>>} */
    const seenEntityArrays = [];
    const nomViews = /** @type {any} */ ({
        mountBlockView: async (_container, _directive, nomContext) => {
            seenEntityArrays.push(nomContext.entities);
            return { dispose() {}, trimMemory() {}, update() {} };
        },
        resolveBlockHandler: () => ({ tagName: "stratomicon-text-block" }),
        resolveEntityHandler: () => null,
    });
    const mountOpts = () => ({
        blocksContainer: documentObject.createElement("div"),
        headerMetaContainer: documentObject.createElement("div"),
        titleContainer: documentObject.createElement("div"),
    });
    const view1 = renderDisplayWorkspace(
        mountOpts(),
        /** @type {any} */ (detail),
        structuredClone(detail.file),
        { catalogRevision: 5, editingTarget: null, highlightedBlockId: null, nomViews, readOnly: true },
        /** @type {any} */ (entityLookup),
        /** @type {any} */ ({})
    );
    await view1.ready;
    const view2 = renderDisplayWorkspace(
        mountOpts(),
        /** @type {any} */ (detail),
        structuredClone(detail.file),
        { catalogRevision: 5, editingTarget: null, highlightedBlockId: null, nomViews, readOnly: true },
        /** @type {any} */ (entityLookup),
        /** @type {any} */ ({})
    );
    await view2.ready;
    assert.equal(seenEntityArrays.length, 2);
    assert.equal(
        seenEntityArrays[0] === seenEntityArrays[1],
        true,
        "entities snapshot must be reused when catalogRevision is unchanged"
    );
    view1.dispose();
    view2.dispose();

    // 4c. bindAutoSizeResizeSync and syncRawWrapResizeObserver coalesce ResizeObserver callbacks via rAF and cancel on dispose.
    /** @type {Array<{ callback: () => void, id: number }>} */
    const rafQueue = [];
    let nextRafId = 1;
    let cancelRafCount = 0;
    /** @type {Array<(entries?: any) => void>} */
    const resizeCallbacks = [];
    class FakeResizeObserver {
        constructor(callback) {
            resizeCallbacks.push(callback);
        }
        disconnect() {}
        observe() {}
    }
    const rafGlobal = /** @type {any} */ ({
        ResizeObserver: FakeResizeObserver,
        cancelAnimationFrame(id) {
            const index = rafQueue.findIndex((item) => item.id === id);
            if (index >= 0) {
                rafQueue.splice(index, 1);
                cancelRafCount += 1;
            }
        },
        requestAnimationFrame(callback) {
            const id = nextRafId;
            nextRafId += 1;
            rafQueue.push({ callback, id });
            return id;
        },
    });
    const workspaceScroll = documentObject.createElement("div");
    const resizeDisposers = [];
    bindAutoSizeResizeSync(
        /** @type {any} */ ({ globalObject: rafGlobal }),
        /** @type {any} */ ({
            disposers: resizeDisposers,
            viewport: { displayBlocks: documentObject.createElement("div"), workspaceScroll },
        })
    );
    assert.equal(resizeCallbacks.length, 1);
    resizeCallbacks[0]([{ contentRect: { width: 500 } }]);
    resizeCallbacks[0]([{ contentRect: { width: 510 } }]);
    assert.equal(rafQueue.length, 1, "bindAutoSizeResizeSync must coalesce bursts into one rAF");
    resizeDisposers[0]();
    assert.equal(cancelRafCount, 1, "bindAutoSizeResizeSync dispose must cancel pending rAF");

    const rawTextarea = documentObject.createElement("textarea");
    rawTextarea.clientWidth = 400;
    rawTextarea.value = "line 1";
    const rawPane = /** @type {any} */ ({
        activeDetail: null,
        activeInvalidNom: null,
        activeLayer2Validation: null,
        activeNomDiagnostic: null,
        activeRulesetErrors: [],
        editMode: true,
        lastSavedRawSource: "line 1",
        paneId: "win-1",
        rawLineNumbersCache: { visualRowCounts: null },
        rawMode: true,
        rawWrapResizeObserver: null,
        viewport: {
            modeRawButton: documentObject.createElement("button"),
            modeToggleButton: documentObject.createElement("button"),
            rawErrorBanner: documentObject.createElement("div"),
            rawErrorHighlight: documentObject.createElement("div"),
            rawErrorJumpButton: documentObject.createElement("button"),
            rawErrorMessage: documentObject.createElement("span"),
            rawLineNumbersList: documentObject.createElement("div"),
            rawNomEditor: rawTextarea,
            rawNomShell: documentObject.createElement("div"),
        },
    });
    syncRawEditorVisuals(
        /** @type {any} */ ({
            disposed: false,
            documentObject,
            getPane: () => rawPane,
            globalObject: rafGlobal,
            state: { editorConfig: { autoFormat: false, tabWidth: 4, wordWrap: true } },
        }),
        { skipLineNumbers: true },
        "win-1"
    );
    assert.equal(resizeCallbacks.length, 2);
    resizeCallbacks[1]();
    resizeCallbacks[1]();
    assert.equal(rafQueue.length, 1, "syncRawWrapResizeObserver must coalesce bursts into one rAF");
    rawPane.rawWrapResizeObserver.disconnect();
    assert.equal(cancelRafCount, 2, "syncRawWrapResizeObserver disconnect must cancel pending rAF");

    // 4d. autocomplete.js binds capture+passive scroll ONLY while open and unbinds on close.
    /** @type {Array<{ event: string, options: any }>} */
    const addedDocListeners = [];
    /** @type {Array<{ event: string, options: any }>} */
    const removedDocListeners = [];
    const acDoc = createMockDocument();
    const origAdd = acDoc.addEventListener.bind(acDoc);
    const origRemove = acDoc.removeEventListener.bind(acDoc);
    acDoc.addEventListener = (event, handler, options) => {
        addedDocListeners.push({ event, options });
        return origAdd(event, handler, options);
    };
    acDoc.removeEventListener = (event, handler, options) => {
        removedDocListeners.push({ event, options });
        return origRemove(event, handler, options);
    };
    const autocomplete = createLinkAutocomplete({
        documentObject: acDoc,
        getContext: () => ({
            activeBlocks: [],
            activeEntityId: WELCOME_ENTITY_ID,
            entities: [{ id: CORE_DESIGN_ENTITY_ID, relativePath: "docs/Core.nom", titlePlain: "Core Design" }],
        }),
        globalObject: /** @type {any} */ (createMockGlobalObject()),
    });
    assert.equal(
        addedDocListeners.some((entry) => entry.event === "scroll"),
        false,
        "autocomplete must not attach scroll listener while closed"
    );
    const acInput = acDoc.createElement("textarea");
    acDoc.body.appendChild(acInput);
    autocomplete.registerField(acInput, () => {});
    acInput.value = "[[Cor";
    acInput.selectionStart = 5;
    acInput.selectionEnd = 5;
    acInput.dispatchEvent({ target: acInput, type: "input" });
    assert.equal(autocomplete.isOpen(), true);
    const scrollAdd = addedDocListeners.find((entry) => entry.event === "scroll");
    assert.equal(scrollAdd !== undefined, true);
    assert.equal(scrollAdd?.options?.capture, true);
    assert.equal(scrollAdd?.options?.passive, true);
    autocomplete.close();
    assert.equal(
        removedDocListeners.some((entry) => entry.event === "scroll" && entry.options === true),
        true,
        "autocomplete.close() must unbind scroll capture listener"
    );
    autocomplete.dispose();

    // 4e. block_drag.js and file_tree_drag.js coalesce pointermove via rAF and flush synchronously on pointerup.
    const dragDoc = createMockDocument();
    const dragGlobal = /** @type {any} */ ({
        ...createMockGlobalObject(),
        cancelAnimationFrame: rafGlobal.cancelAnimationFrame,
        requestAnimationFrame: rafGlobal.requestAnimationFrame,
    });
    const blocksHost = dragDoc.createElement("div");
    const card0 = dragDoc.createElement("div");
    card0.className = "block-card";
    card0.dataset.blockId = "b0";
    card0.getBoundingClientRect = () => ({ bottom: 50, height: 50, left: 0, right: 200, top: 0, width: 200 });
    const card1 = dragDoc.createElement("div");
    card1.className = "block-card";
    card1.dataset.blockId = "b1";
    card1.getBoundingClientRect = () => ({ bottom: 100, height: 50, left: 0, right: 200, top: 50, width: 200 });
    blocksHost.append(card0, card1);
    dragDoc.body.appendChild(blocksHost);
    /** @type {Array<{ from: number, to: number }>} */
    const blockMoves = [];
    const blockDrag = createBlockDragController({
        documentObject: dragDoc,
        globalObject: dragGlobal,
    });
    blockDrag.beginDrag(
        /** @type {any} */ ({ button: 0, clientX: 20, clientY: 10, pointerId: 1 }),
        {
            blockIndex: 0,
            cardElement: card0,
            containerElement: blocksHost,
            onReorder: (from, to) => blockMoves.push({ from, to }),
        }
    );
    dragDoc.dispatchEvent({ clientX: 20, clientY: 40, pointerId: 1, type: "pointermove" });
    dragDoc.dispatchEvent({ clientX: 20, clientY: 90, pointerId: 1, type: "pointermove" });
    assert.equal(rafQueue.length, 1, "block_drag must coalesce pointermove updates via rAF");
    dragDoc.dispatchEvent({ clientX: 20, clientY: 90, pointerId: 1, type: "pointerup" });
    assert.equal(rafQueue.length, 0, "block_drag pointerup must flush and cancel pending rAF");
    assert.deepEqual(blockMoves, [{ from: 0, to: 1 }]);
    blockDrag.dispose();

    const treeContainer = dragDoc.createElement("div");
    treeContainer.getBoundingClientRect = () => ({ bottom: 200, height: 200, left: 0, right: 200, top: 0, width: 200 });
    const folderGroup = dragDoc.createElement("div");
    folderGroup.className = "tree-folder-group";
    folderGroup.setAttribute("data-folder-group-path", "archive");
    folderGroup.getBoundingClientRect = () => ({ bottom: 120, height: 40, left: 0, right: 200, top: 80, width: 200 });
    const folderRow = dragDoc.createElement("div");
    folderRow.className = "tree-folder-row";
    folderRow.setAttribute("data-folder-path", "archive");
    folderRow.getBoundingClientRect = () => ({ bottom: 120, height: 40, left: 0, right: 200, top: 80, width: 200 });
    folderGroup.appendChild(folderRow);
    const fileItem = dragDoc.createElement("div");
    treeContainer.append(folderGroup, fileItem);
    dragDoc.body.appendChild(treeContainer);
    /** @type {Array<{ source: string, target: string }>} */
    const droppedFiles = [];
    const fileDrag = createFileTreeDragController({
        documentObject: dragDoc,
        globalObject: dragGlobal,
        treeContainer,
    });
    fileDrag.beginDrag(
        /** @type {any} */ ({ button: 0, clientX: 20, clientY: 10, pointerId: 2 }),
        {
            displayName: "Welcome",
            itemElement: fileItem,
            onDropToFolder: (source, target) => droppedFiles.push({ source, target }),
            relativePath: "docs/Welcome.nom",
        }
    );
    dragDoc.dispatchEvent({ clientX: 20, clientY: 40, pointerId: 2, type: "pointermove" });
    dragDoc.dispatchEvent({ clientX: 20, clientY: 100, pointerId: 2, type: "pointermove" });
    assert.equal(rafQueue.length, 1, "file_tree_drag must coalesce pointermove updates via rAF");
    dragDoc.dispatchEvent({ clientX: 20, clientY: 100, pointerId: 2, type: "pointerup" });
    assert.equal(rafQueue.length, 0, "file_tree_drag pointerup must flush and cancel pending rAF");
    assert.deepEqual(droppedFiles, [{ source: "docs/Welcome.nom", target: "archive" }]);
    fileDrag.dispose();

    // 4f. app-docs.css replaces layout transitions on chip remove buttons and adds safe containment.
    const cssSource = fs.readFileSync("plugins/core/app-docs/ui/app-docs.css", "utf8");
    assert.equal(/\.tag-chip-remove[\s\S]*?transition:\s*[^;]*\bwidth\b/.test(cssSource), false);
    assert.equal(/\.tag-chip-remove[\s\S]*?transition:\s*[^;]*\bmargin-left\b/.test(cssSource), false);
    assert.equal(cssSource.includes("contain: layout paint;"), true);
});

test("Wave 3A Task 7 [UI CONSISTENCY]: app-docs boolean option toggles use STRAT-UI bubble switches while list task items remain checkboxes", async () => {
    const documentObject = createMockDocument();

    // 7a. editor_settings_view.js fallback (ui = null) renders button[role="switch"].skit-toggle.
    const settingsDom = buildEditorSettingsDom(documentObject, null);
    for (const control of [
        settingsDom.autoFormatCheckbox,
        settingsDom.autoIndentCheckbox,
        settingsDom.wordWrapCheckbox,
        settingsDom.historyEnabledCheckbox,
    ]) {
        assert.equal(control.tagName, "BUTTON");
        assert.equal(control.getAttribute("role"), "switch");
        assert.equal(control.classList.contains("skit-toggle"), true);
    }
    assert.equal(settingsDom.wordWrapCheckbox.checked, false);
    settingsDom.wordWrapCheckbox.dispatchEvent({ type: "click" });
    assert.equal(settingsDom.wordWrapCheckbox.checked, true);

    // 7b. prose_block_components.js heading editor renders bubble switches.
    const headingHost = documentObject.createElement("div");
    renderHeadingBlockView(
        headingHost,
        /** @type {any} */ ({
            nom: {
                block: makeBlock("heading", "h1", [
                    { arguments: [{ kind: "bare", value: "2" }], name: "level" },
                    { arguments: [{ kind: "quoted", value: "Intro" }], name: "text" },
                ]),
                isEditing: true,
                onInputBlock: () => {},
                readOnly: false,
            },
            ui: STRATOMICON_UI,
        })
    );
    assert.equal(headingHost.querySelectorAll('input[type="checkbox"]').length, 0);
    assert.equal(headingHost.querySelectorAll('button[role="switch"].skit-toggle').length, 2);

    // 7c. schema_field_controls.js bool arg renders bubble switch.
    const argsWrap = documentObject.createElement("div");
    const boolField = { arguments: [{ kind: "bare", value: "false" }], name: "archived" };
    appendEditableFieldArgs(
        documentObject,
        argsWrap,
        /** @type {any} */ (boolField),
        /** @type {any} */ ({ fixedArgs: [{ name: "value", primitiveType: "bool" }], name: "archived", restArg: null }),
        /** @type {any} */ ({ onInputFile: () => {}, ui: STRATOMICON_UI }),
        { firstControl: null, lastTextControl: null }
    );
    const boolSwitch = argsWrap.querySelector('button[role="switch"].skit-toggle');
    assert.equal(boolSwitch !== null, true);
    assert.equal(argsWrap.querySelectorAll('input[type="checkbox"]').length, 0);
    boolSwitch.dispatchEvent({ type: "click" });
    assert.equal(boolField.arguments[0].value, "true");

    // 7d. entity_components.js template lock control renders bubble switch with .checked compatibility.
    const tplHost = documentObject.createElement("div");
    const tplEntity = {
        blocks: [],
        directive: "template",
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
            { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
        ],
        id: "tPl0000001",
        modified: "2027-01-01T00:00:00Z",
    };
    renderTemplateEntityView(
        tplHost,
        /** @type {any} */ ({
            nom: {
                file: { deleted: [], entity: tplEntity, nomVersion: "1.0.0" },
                onMutateFile: () => true,
                readOnly: false,
            },
            ui: STRATOMICON_UI,
        })
    );
    const lockSwitch = tplHost.querySelector(".template-fixed-all-checkbox");
    assert.equal(lockSwitch !== null, true);
    assert.equal(lockSwitch.tagName, "BUTTON");
    assert.equal(lockSwitch.getAttribute("role"), "switch");
    assert.equal(lockSwitch.classList.contains("skit-toggle"), true);

    // 7e. template_dialogs.js apply & save dialogs render bubble switches for boolean options.
    /** @type {Array<HTMLElement>} */
    const dialogBodies = [];
    const dialogRuntime = /** @type {any} */ ({
        disposed: false,
        documentObject,
        getPane: () => ({
            activeDetail: {
                file: makeDocFile([
                    makeBlock("text", "b1", [{ arguments: [{ kind: "quoted", value: "Body" }], name: "body" }]),
                ]),
                relativePath: "docs/Welcome.nom",
                revision: "rev-1",
                title: "Welcome",
            },
            externalChangeConflict: null,
            isApplyingTemplate: false,
            paneId: "win-1",
            rawMode: false,
        }),
        shell: {
            showDialog: (opts) => {
                const body = documentObject.createElement("div");
                opts.body(body);
                dialogBodies.push(body);
                return { close() {} };
            },
        },
        state: {
            allEntities: [
                {
                    directive: "template",
                    id: "tPl0000001",
                    relativePath: "templates/Doc.nom",
                    targetEntity: "document",
                    titlePlain: "Doc Template",
                },
            ],
            vaultGeneration: 1,
        },
        templateDialogHandle: null,
        transport: {
            getEntity: async () => ({
                file: { deleted: [], entity: tplEntity, nomVersion: "1.0.0" },
                relativePath: "templates/Doc.nom",
                revision: "rev-tpl",
                title: "Doc Template",
            }),
        },
        ui: STRATOMICON_UI,
    });
    const dialogControllers = /** @type {any} */ ({
        save: { ensureActiveChangesSaved: async () => true, setNotice: () => {} },
    });
    await openApplyTemplateDialog(dialogRuntime, dialogControllers, "win-1", {
        initialTemplateDetail: /** @type {any} */ ({
            file: { deleted: [], entity: tplEntity, nomVersion: "1.0.0" },
            relativePath: "templates/Doc.nom",
            revision: "rev-tpl",
            title: "Doc Template",
        }),
        initialTemplateId: "tPl0000001",
    });
    await openSaveAsTemplateDialog(dialogRuntime, dialogControllers, "win-1");
    assert.equal(dialogBodies.length, 2);
    assert.equal(dialogBodies[0].querySelectorAll('input[type="checkbox"]').length, 0);
    assert.equal(dialogBodies[0].querySelectorAll('button[role="switch"].skit-toggle').length >= 2, true);
    assert.equal(dialogBodies[1].querySelectorAll('input[type="checkbox"]').length, 0);
    assert.equal(dialogBodies[1].querySelectorAll('button[role="switch"].skit-toggle').length >= 1, true);

    // 7f. list_block_component.js keeps genuine task checklist items as <input type="checkbox">.
    const listHost = documentObject.createElement("div");
    renderListBlockView(
        listHost,
        /** @type {any} */ ({
            nom: {
                block: makeBlock("list", "l1", [
                    {
                        arguments: [
                            { kind: "bare", value: "0" },
                            { kind: "bare", value: "unchecked" },
                            { kind: "quoted", value: "Buy milk" },
                        ],
                        name: "item",
                    },
                ]),
                isEditing: false,
                readOnly: false,
            },
            ui: STRATOMICON_UI,
        })
    );
    assert.equal(listHost.querySelectorAll('input[type="checkbox"]').length, 1);
});

test("Wave 3A Task 8 [TRACE PERF]: logDocsDiagnostic preserves trace level + timing keys and emits redacted trace spans across structured save, pane load, and template apply", async () => {
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const recordedLogs = [];
    let fakeNowMs = 100;
    const perfGlobal = /** @type {any} */ ({
        performance: { now: () => fakeNowMs },
    });
    const diagRuntime = /** @type {any} */ ({
        globalObject: perfGlobal,
        log: {
            debug: (event, fields) => recordedLogs.push({ event, fields: fields ?? {}, level: "debug" }),
            error: (event, fields) => recordedLogs.push({ event, fields: fields ?? {}, level: "error" }),
            info: (event, fields) => recordedLogs.push({ event, fields: fields ?? {}, level: "info" }),
            trace: (event, fields) => recordedLogs.push({ event, fields: fields ?? {}, level: "trace" }),
            warn: (event, fields) => recordedLogs.push({ event, fields: fields ?? {}, level: "warn" }),
        },
    });

    const startMs = nowPerformanceMs(diagRuntime);
    fakeNowMs = 112.34;
    const elapsed = measureDurationMs(diagRuntime, startMs);
    assert.equal(elapsed, 12.3);

    logDocsDiagnostic(diagRuntime, "trace", "docs.perf_probe", null, {
        blockCount: 4,
        durationMs: elapsed,
        duration_ms: elapsed,
        entityCount: 10,
        rowCount: 3,
        secretPath: "/vault/private/secret.nom",
        sizeBytes: 512,
    });
    assert.equal(recordedLogs.length, 1);
    assert.equal(recordedLogs[0].level, "trace", "trace level must not be coerced to warn");
    assert.equal(recordedLogs[0].fields.duration_ms, 12.3);
    assert.equal(recordedLogs[0].fields.durationMs, 12.3);
    assert.equal(recordedLogs[0].fields.blockCount, 4);
    assert.equal(recordedLogs[0].fields.entityCount, 10);
    assert.equal(recordedLogs[0].fields.rowCount, 3);
    assert.equal(recordedLogs[0].fields.sizeBytes, 512);
    assert.equal(Object.hasOwn(recordedLogs[0].fields, "secretPath"), false, "non-allowlisted keys must be dropped");

    // Verify pane_loader, save_structured, and template_apply_flow emit trace spans.
    recordedLogs.length = 0;
    const transport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });
    const initialDetail = await transport.getEntity(WELCOME_ENTITY_ID);
    const flowDocStore = createDocumentStore({ getVaultGeneration: () => 1 });
    const pane = /** @type {any} */ ({
        activeDetail: initialDetail,
        activeInvalidNom: null,
        activeLayer2Validation: null,
        activeNomDiagnostic: null,
        activeRulesetErrors: [],
        activeVaultFile: null,
        autoSaveTimerId: null,
        document: null,
        documentUnsubscribe: null,
        draftFile: structuredClone(initialDetail.file),
        draftTitle: null,
        drawers: { backlinks: null, outline: null, outgoing: null, search: null },
        editMode: true,
        externalChangeConflict: null,
        highlightedBlockId: null,
        inlineAutoSaved: false,
        inlineOriginFile: null,
        inlineTarget: null,
        isApplyingTemplate: false,
        lastSavedRawSource: initialDetail.rawNom,
        loadSequence: 0,
        paneId: "win-1",
        rawMode: false,
        viewId: "win:win-1",
        viewport: null,
    });
    const flowRuntime = /** @type {any} */ ({
        autocomplete: { close: () => {} },
        disposed: false,
        documentStore: flowDocStore,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        globalObject: perfGlobal,
        log: diagRuntime.log,
        shell: { notify: () => {} },
        state: {
            allEntities: [],
            collapsedFolders: new Set(),
            entityLookup: new Map(),
            entityPathLookup: new Map(),
            entityRevisions: new Map([[WELCOME_ENTITY_ID, initialDetail.revision]]),
            inFlightSavePromise: null,
            remoteEntityBlocksCache: new Map(),
            saveQueueTail: Promise.resolve(),
            searchCacheEpoch: 0,
            vaultGeneration: 1,
            workspace: {
                focusedPaneId: "win-1",
                panes: {
                    "win-1": {
                        editMode: true,
                        entityId: WELCOME_ENTITY_ID,
                        highlightedBlockId: null,
                        history: [WELCOME_ENTITY_ID],
                        historyIndex: 0,
                        rawMode: false,
                        scrollTop: 0,
                        vaultFilePath: null,
                    },
                },
            },
        },
        transport,
        windows: new Map([["win-1", pane]]),
    });
    /** @type {any} */
    const flowControllers = {
        explorer: {
            rebuildLookupAndSelectors: () => {},
            refreshHistoryDrawer: async () => {},
            renderFileTree: () => {},
            syncRightPanelViews: () => {},
        },
        inline: { startInlineEdit: async () => {} },
        navigation: { setEditMode: async () => {}, syncWindowShellMeta: () => {} },
        reactive: { hideExternalChangeBanner: () => {} },
        renderer: {
            disposeActiveDisplayView: () => {},
            disposeActivePluginHost: () => {},
            renderActiveWorkspace: () => {},
        },
        save: {
            clearAutoSaveTimer: () => {},
            clearRawValidationTimer: () => {},
            ensureActiveChangesSaved: async () => true,
            saveStructuredEntity: (nextFile, msg, before, paneId, opts) =>
                saveStructuredEntity(flowRuntime, flowControllers, nextFile, msg, before, paneId, opts),
            setNotice: () => {},
        },
        undo: { recordMutation: () => {} },
    };

    await loadActiveViewFromBackend(flowRuntime, flowControllers, "win-1");
    const editedFile = structuredClone(pane.activeDetail.file);
    editedFile.entity.blocks.push(
        makeBlock("text", "b999", [{ arguments: [{ kind: "quoted", value: "Trace check" }], name: "body" }])
    );
    await saveStructuredEntity(flowRuntime, flowControllers, editedFile, "Add block.", null, "win-1");
    const templateDetail = {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "tb1", [{ arguments: [{ kind: "quoted", value: "Template text" }], name: "body" }]),
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                ],
                id: "tPlTrace01",
                modified: "2027-01-01T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "templates/Trace.nom",
        revision: "rev-tpl",
        title: "Trace Template",
    };
    await executeApplyTemplateToActiveEntity(
        flowRuntime,
        flowControllers,
        pane,
        /** @type {any} */ (templateDetail),
        { expandPlaceholders: true, mergeTags: false, mode: "append", moveToDefaultFolder: false }
    );

    assert.equal(
        recordedLogs.some((entry) => entry.level === "trace" && entry.event === "docs.pane_load" && typeof entry.fields.duration_ms === "number"),
        true,
        "loadActiveViewFromBackend must emit docs.pane_load trace span"
    );
    assert.equal(
        recordedLogs.some((entry) => entry.level === "trace" && entry.event === "docs.save_structured" && typeof entry.fields.duration_ms === "number"),
        true,
        "saveStructuredEntity must emit docs.save_structured trace span"
    );
    assert.equal(
        recordedLogs.some((entry) => entry.level === "trace" && entry.event === "docs.template_apply" && typeof entry.fields.duration_ms === "number"),
        true,
        "executeApplyTemplateToActiveEntity must emit docs.template_apply trace span"
    );
    assert.equal(
        JSON.stringify(recordedLogs).includes("docs/Welcome.nom"),
        false,
        "trace spans must never include vault file paths"
    );
});
