// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { TransportError } from "../../frontend/transport_errors.js";
import { createWorkspacePaneRuntime } from "../../plugins/core/app-base/ui/workspace_pane_state.js";
import { createSaveController } from "../../plugins/core/app-base/ui/save_controller.js";
import { buildViewportDom } from "../../plugins/core/app-base/ui/workspace_dom.js";
import { createTabWorkspace } from "../../plugins/core/app-base/ui/workspace_model.js";
import {
    WELCOME_ENTITY_ID,
    computeFakeRevision,
    createFakeTransport,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

function createTestRuntime(transport, initialDetail) {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    const viewport = buildViewportDom(
        documentObject,
        container,
        () => documentObject.createElement("span"),
        "left"
    );
    const leftPane = createWorkspacePaneRuntime("left");
    leftPane.activeDetail = initialDetail;
    leftPane.draftFile = JSON.parse(JSON.stringify(initialDetail.file));
    leftPane.editMode = true;
    leftPane.lastSavedRawSource = initialDetail.rawNom;
    leftPane.viewport = viewport;
    const rawNomEditor = viewport.rawNomEditor;
    rawNomEditor.value = initialDetail.rawNom;
    rawNomEditor.scrollLeft = 0;
    rawNomEditor.scrollTop = 0;
    rawNomEditor.selectionStart = 0;
    rawNomEditor.selectionEnd = 0;
    rawNomEditor.setSelectionRange = () => {};

    const rightPane = createWorkspacePaneRuntime("right");
    const statusHistory = [];
    const banners = [];
    const runtime = {
        autoSaveDebounceMs: 10,
        disposed: false,
        documentObject,
        elements: { statsNode: null },
        getFocusedPane: () => leftPane,
        getMountedPanes: () => [leftPane],
        getPane: (paneId) => (paneId === "right" ? rightPane : leftPane),
        getVisiblePanes: () => [leftPane],
        panes: { left: leftPane, right: rightPane },
        shell: {
            getActivePanelViewId: () => "files",
            setStatus(message, tone) {
                statusHistory.push({ message, tone });
            },
        },
        state: {
            allEntities: [],
            collapsedFolders: new Set(),
            editorConfig: { autoFormat: true, autoIndent: true, tabWidth: 4 },
            entityRevisions: new Map([[initialDetail.file.entity.id, initialDetail.revision]]),
            inFlightSavePromise: null,
            saveQueueTail: Promise.resolve(),
            stats: initialDetail.stats,
            vaultFiles: [],
            vaultFolders: [],
            vaultGeneration: 1,
            workspace: createTabWorkspace(),
        },
        transport,
    };

    const controllers = {
        explorer: { rebuildLookupAndSelectors() {}, syncRightPanelViews() {} },
        inline: null,
        navigation: { pushTabsToShell() {} },
        reactive: {
            hideExternalChangeBanner(paneId) {
                const target = runtime.getPane(paneId);
                target.externalChangeConflict = null;
                if (target.viewport?.externalChangeBanner) {
                    target.viewport.externalChangeBanner.hidden = true;
                }
            },
            showExternalChangeBanner(paneId, message, conflictInfo) {
                const target = runtime.getPane(paneId);
                target.externalChangeConflict = { ...conflictInfo, message };
                banners.push({ conflictInfo, message, paneId });
                if (target.viewport?.externalChangeBanner) {
                    target.viewport.externalChangeMessage.textContent = message;
                    target.viewport.externalChangeReloadButton.hidden = Boolean(conflictInfo?.deleted);
                    target.viewport.externalChangeBanner.hidden = false;
                }
            },
        },
        renderer: {
            disposeActiveDisplayView() {},
            renderActiveWorkspace() {},
            syncEntityChrome() {},
        },
        save: null,
    };
    controllers.save = createSaveController(runtime, controllers);
    return { banners, controllers, leftPane, rawNomEditor, runtime, statusHistory };
}

test("app-base structured saves forward expectedRevision and chain fresh revisions consecutively", async () => {
    const transport = createFakeTransport({ enforceOcc: true });
    const initialDetail = await transport.getEntity(WELCOME_ENTITY_ID);
    const rev1 = initialDetail.revision;
    const { controllers, leftPane, runtime } = createTestRuntime(transport, initialDetail);

    const editOne = JSON.parse(JSON.stringify(initialDetail.file));
    editOne.entity.blocks[1].children[0].arguments[0].value = "First structured edit";
    const okOne = await controllers.save.saveStructuredEntity(editOne, "Saved 1", null, "left");
    assert.equal(okOne, true, "first save with current revision must succeed");
    assert.equal(transport.calls.saveEntityRevisions[0], rev1);
    const rev2 = leftPane.activeDetail.revision;
    assert.notEqual(rev2, rev1, "stored pane revision must advance after save 1");
    assert.equal(runtime.state.entityRevisions.get(WELCOME_ENTITY_ID), rev2);

    const editTwo = JSON.parse(JSON.stringify(leftPane.activeDetail.file));
    editTwo.entity.blocks[1].children[0].arguments[0].value = "Second structured edit";
    const okTwo = await controllers.save.saveStructuredEntity(editTwo, "Saved 2", null, "left");
    assert.equal(okTwo, true, "second consecutive save must chain rev2 without conflict");
    assert.equal(transport.calls.saveEntityRevisions[1], rev2);
    const rev3 = leftPane.activeDetail.revision;
    assert.notEqual(rev3, rev2, "stored pane revision must advance after save 2");
});

test("app-base surfaces revision_conflict on stale structured save without overwriting or retrying", async () => {
    const transport = createFakeTransport({ enforceOcc: true });
    const initialDetail = await transport.getEntity(WELCOME_ENTITY_ID);
    const rev1 = initialDetail.revision;
    const { banners, controllers, leftPane, statusHistory } = createTestRuntime(
        transport,
        initialDetail
    );

    // Concurrent external/MCP save advances the backend revision to rev2.
    const concurrentFile = JSON.parse(JSON.stringify(initialDetail.file));
    concurrentFile.entity.blocks[1].children[0].arguments[0].value = "Concurrent MCP update";
    const concurrentSaved = await transport.saveEntity(concurrentFile, rev1);
    const rev2 = concurrentSaved.revision;
    assert.notEqual(rev2, rev1);
    const saveCallsBefore = transport.calls.saveEntity.length;

    // Editor attempts to save local edits using its stale rev1.
    const localDraft = JSON.parse(JSON.stringify(initialDetail.file));
    localDraft.entity.blocks[1].children[0].arguments[0].value = "Unsaved local editor draft";
    leftPane.draftFile = localDraft;

    const ok = await controllers.save.saveStructuredEntity(localDraft, "Saved", null, "left");
    assert.equal(ok, false, "stale structured save must fail cleanly");
    assert.equal(
        transport.calls.saveEntity.length,
        saveCallsBefore + 1,
        "editor must never silently auto-retry on revision_conflict"
    );
    assert.equal(banners.length, 1, "external-change conflict banner must be displayed");
    assert.equal(banners[0].conflictInfo.deleted, false);
    assert.equal(leftPane.viewport.externalChangeBanner.hidden, false);
    assert.equal(leftPane.viewport.externalChangeReloadButton.hidden, false);
    assert.equal(
        leftPane.draftFile.entity.blocks[1].children[0].arguments[0].value,
        "Unsaved local editor draft",
        "unsaved local draft must remain preserved after conflict"
    );
    assert.equal(
        statusHistory.at(-1)?.tone,
        "error",
        "revision conflict must post an error status notice"
    );

    const backendCurrent = await transport.getEntity(WELCOME_ENTITY_ID);
    assert.equal(backendCurrent.revision, rev2, "backend document must remain untouched");
    assert.equal(
        backendCurrent.file.entity.blocks[1].children[0].arguments[0].value,
        "Concurrent MCP update"
    );
});

test("app-base raw .nom and raw-text editors chain revisions and report deleted/modified conflicts cleanly", async () => {
    const transport = createFakeTransport({ enforceOcc: true, includeRawTextFile: true });
    const initialDetail = await transport.getEntity(WELCOME_ENTITY_ID);
    const rev1 = initialDetail.revision;
    const { banners, controllers, leftPane, rawNomEditor } = createTestRuntime(
        transport,
        initialDetail
    );

    // 1. Raw `.nom` save invalid -> valid chains returned revisions cleanly.
    leftPane.rawMode = true;
    const brokenSource = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\nBROKEN_SYNTAX\n}\n`;
    rawNomEditor.value = brokenSource;
    const savedInvalid = await controllers.save.saveRawEntity({}, "left");
    assert.equal(savedInvalid, true, "faulty raw .nom save with rev1 must succeed");
    assert.equal(transport.calls.saveRawNomFile[0].expectedRevision, rev1);
    const invalidRev = leftPane.activeInvalidNom.revision;
    assert.equal(invalidRev, computeFakeRevision(brokenSource));

    const repairedSource = initialDetail.rawNom.replace("Welcome to **Stratomicon**.", "Repaired raw body.");
    rawNomEditor.value = repairedSource;
    const savedRepaired = await controllers.save.saveRawEntity({}, "left");
    assert.equal(savedRepaired, true, "repaired raw .nom save must chain invalidRev");
    assert.equal(transport.calls.saveRawNomFile[1].expectedRevision, invalidRev);
    const repairedRev = leftPane.activeDetail.revision;
    assert.notEqual(repairedRev, invalidRev);

    // 2. Raw text consecutive saves + external-delete conflict (currentRevision === null).
    const openedText = await transport.openVaultFile("scratch/notes.txt");
    leftPane.activeDetail = null;
    leftPane.activeInvalidNom = null;
    leftPane.activeVaultFile = openedText;
    let currentEditorText = "First text edit";
    let editorDirty = true;
    leftPane.rawTextEditor = {
        getContent: () => currentEditorText,
        isDirty: () => editorDirty,
        markSaved(savedContent) {
            currentEditorText = savedContent;
            editorDirty = false;
        },
        textarea: null,
    };

    const okText1 = await controllers.save.saveActiveRawTextFile({}, "left");
    assert.equal(okText1, true, "first raw text save must succeed");
    assert.equal(transport.calls.saveRawTextFile[0].expectedRevision, openedText.revision);
    const textRev2 = leftPane.activeVaultFile.revision;
    assert.notEqual(textRev2, openedText.revision);

    currentEditorText = "Second text edit";
    editorDirty = true;
    const okText2 = await controllers.save.saveActiveRawTextFile({}, "left");
    assert.equal(okText2, true, "second raw text save must chain textRev2");
    assert.equal(transport.calls.saveRawTextFile[1].expectedRevision, textRev2);
    const textRev3 = leftPane.activeVaultFile.revision;
    assert.notEqual(textRev3, textRev2);

    // Simulate external deletion by having saveRawTextFile reject with currentRevision: null.
    transport.saveRawTextFile = async () => {
        throw new TransportError(
            "revision_conflict",
            "File was deleted outside the editor.",
            "tauri",
            { currentRevision: null, expectedRevision: textRev3 }
        );
    };
    currentEditorText = "Local edits on externally deleted file";
    editorDirty = true;
    const okDeleted = await controllers.save.saveActiveRawTextFile({}, "left");
    assert.equal(okDeleted, false, "deleted-file conflict must fail cleanly");
    assert.equal(editorDirty, true, "dirty raw-text buffer must remain preserved");
    assert.equal(banners.at(-1)?.conflictInfo.deleted, true);
    assert.equal(
        leftPane.viewport.externalChangeReloadButton.hidden,
        true,
        "deleted-file conflict banner must hide Reload button"
    );
});

test("mounted app-base shell passes and chains expectedRevision on real inline block saves", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({ enforceOcc: true });
    const globalObject = {
        addEventListener() {},
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
    const app = mountApp({ documentObject, globalObject, transport });
    try {
        await app.ready;
        await flushMicrotasks();

        const modeToggleButton = documentObject.getElementById("mode-toggle-button");
        assert.ok(modeToggleButton, "mode-toggle-button must exist");
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const textSurface = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body");
        assert.ok(textSurface, "text block body must exist");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textarea = documentObject.getElementById("display-blocks").querySelector("textarea");
        assert.ok(textarea, "clicking text block must open inline textarea");
        textarea.value = "First mounted inline edit";
        textarea.dispatchEvent({ type: "input" });
        textarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntityRevisions.length, 1);
        assert.ok(
            transport.calls.saveEntityRevisions[0].startsWith("sha256:"),
            "submitted expectedRevision must use canonical sha256:<hex> format"
        );

        // Perform a second inline edit and verify the shell chained the new revision cleanly.
        const secondTextSurface = documentObject
            .getElementById("display-blocks")
            .querySelector(".block-text-body");
        assert.ok(secondTextSurface, "re-rendered text block body must exist");
        secondTextSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const secondTextarea = documentObject
            .getElementById("display-blocks")
            .querySelector("textarea");
        assert.ok(secondTextarea, "second inline textarea must open");
        secondTextarea.value = "Second mounted inline edit";
        secondTextarea.dispatchEvent({ type: "input" });
        secondTextarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveEntityRevisions.length, 2);
        assert.notEqual(
            transport.calls.saveEntityRevisions[1],
            transport.calls.saveEntityRevisions[0],
            "second mounted inline save must forward the updated revision returned by save 1"
        );
    } finally {
        app.dispose();
    }
});
