// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Exhaustive unit tests for the explicit `app-base` DocumentStateMachine and DocumentStore:
 * all 7 states, transition guards, stale-response rejection, Saving -> Dirty edits,
 * same-revision echo filtering, commit-point indexStatus handling, and split-view refcounting.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    ALLOWED_STATE_TRANSITIONS,
    DOCUMENT_EVENTS,
    DOCUMENT_STATES,
    createDocumentStateMachine,
    isTransitionAllowed,
} from "../../plugins/core/app-base/ui/document_state_machine.js";
import {
    buildEntityDocumentKey,
    buildFileDocumentKey,
    createDocumentStore,
} from "../../plugins/core/app-base/ui/document_store.js";

function createFakeDetail(entityId, revision, bodyText = "Initial body") {
    return {
        backlinks: [],
        file: {
            deleted: [],
            entity: {
                blocks: [
                    {
                        children: [
                            {
                                arguments: [{ kind: "quoted", value: bodyText }],
                                kind: "field",
                                name: "body",
                            },
                        ],
                        directive: "text",
                        id: "tXt01",
                        modified: "2026-01-01T00:00:00Z",
                    },
                ],
                directive: "document",
                fields: [],
                id: entityId,
                modified: "2026-01-01T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        indexStatus: "current",
        outgoingLinks: [],
        rawNom: `NOM 1.0.0\n\ndocument ${entityId} {\n    text tXt01 {\n        body "${bodyText}"\n    }\n}\n`,
        relativePath: "Notes/Welcome.nom",
        revision,
        rulesetErrors: [],
        stats: { blockCount: 1, brokenLinkCount: 0, entityCount: 1, linkCount: 0 },
        title: "Welcome",
        validation: { diagnostics: [], hasErrors: false, isConformant: true, truncated: false },
    };
}

test("DocumentStateMachine exposes all 7 canonical states and exact allowed transition table", () => {
    assert.deepEqual(Object.values(DOCUMENT_STATES).sort(), [
        "Clean",
        "Closed",
        "Conflict",
        "Dirty",
        "Error",
        "Loading",
        "Saving",
    ]);

    assert.equal(isTransitionAllowed("Loading", "Clean"), true);
    assert.equal(isTransitionAllowed("Loading", "Error"), true);
    assert.equal(isTransitionAllowed("Loading", "Closed"), true);
    assert.equal(isTransitionAllowed("Loading", "Dirty"), false);
    assert.equal(isTransitionAllowed("Loading", "Saving"), false);

    assert.equal(isTransitionAllowed("Clean", "Dirty"), true);
    assert.equal(isTransitionAllowed("Clean", "Loading"), true);
    assert.equal(isTransitionAllowed("Clean", "Closed"), true);
    assert.equal(isTransitionAllowed("Clean", "Saving"), false);
    assert.equal(isTransitionAllowed("Clean", "Conflict"), false);

    assert.equal(isTransitionAllowed("Dirty", "Saving"), true);
    assert.equal(isTransitionAllowed("Dirty", "Conflict"), true);
    assert.equal(isTransitionAllowed("Dirty", "Loading"), true);
    assert.equal(isTransitionAllowed("Dirty", "Closed"), true);
    assert.equal(isTransitionAllowed("Dirty", "Clean"), false);

    assert.equal(isTransitionAllowed("Saving", "Clean"), true);
    assert.equal(isTransitionAllowed("Saving", "Dirty"), true);
    assert.equal(isTransitionAllowed("Saving", "Conflict"), true);
    assert.equal(isTransitionAllowed("Saving", "Error"), true);
    assert.equal(isTransitionAllowed("Saving", "Closed"), true);
    assert.equal(isTransitionAllowed("Saving", "Loading"), false);

    assert.equal(isTransitionAllowed("Conflict", "Loading"), true);
    assert.equal(isTransitionAllowed("Conflict", "Dirty"), true);
    assert.equal(isTransitionAllowed("Conflict", "Closed"), true);
    assert.equal(isTransitionAllowed("Conflict", "Saving"), false);
    assert.equal(isTransitionAllowed("Conflict", "Clean"), false);

    assert.equal(isTransitionAllowed("Error", "Saving"), true);
    assert.equal(isTransitionAllowed("Error", "Loading"), true);
    assert.equal(isTransitionAllowed("Error", "Dirty"), true);
    assert.equal(isTransitionAllowed("Error", "Closed"), true);
    assert.equal(isTransitionAllowed("Error", "Clean"), false);

    assert.deepEqual(ALLOWED_STATE_TRANSITIONS.Closed, []);
    assert.equal(isTransitionAllowed("Closed", "Loading"), false);
    assert.equal(isTransitionAllowed("Closed", "Clean"), false);
});

test("DocumentStateMachine drives Loading -> Clean -> Dirty -> Saving -> Clean and Saving -> Dirty on mid-save typing", () => {
    const machine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: buildEntityDocumentKey("4wElC0mE1a"),
        kind: "nom_entity",
        relativePath: "Notes/Welcome.nom",
        vaultGeneration: 1,
    });

    assert.equal(machine.getState().status, DOCUMENT_STATES.LOADING);
    const initialLoadSeq = machine.getState().loadSeq;
    assert.equal(initialLoadSeq, 1);

    const detailV1 = createFakeDetail("4wElC0mE1a", "sha256:rev1", "V1");
    const loaded = machine.transition({
        detail: detailV1,
        draftFile: structuredClone(detailV1.file),
        lastSavedRawSource: detailV1.rawNom,
        loadSeq: initialLoadSeq,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
        vaultGeneration: 1,
    });
    assert.equal(loaded.accepted, true);
    assert.equal(loaded.fromState, "Loading");
    assert.equal(loaded.toState, "Clean");
    assert.equal(machine.getState().revision, "sha256:rev1");

    // Local edit transitions Clean -> Dirty.
    const draftV2 = structuredClone(detailV1.file);
    draftV2.entity.blocks[0].children[0].arguments[0].value = "V2";
    const edited = machine.transition({
        draftFile: draftV2,
        type: DOCUMENT_EVENTS.LOCAL_EDIT,
    });
    assert.equal(edited.accepted, true);
    assert.equal(edited.toState, "Dirty");
    assert.equal(machine.isDirty(), true);

    // Save starts: Dirty -> Saving.
    const saveStart = machine.transition({
        expectedRevision: machine.getState().revision,
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    assert.equal(saveStart.accepted, true);
    assert.equal(saveStart.toState, "Saving");
    const saveSeq1 = machine.getState().saveSeq;
    assert.equal(saveSeq1, 1);

    // User keeps typing while save 1 is in flight -> stays Saving with dirtyWhileSaving = true.
    const draftV3 = structuredClone(draftV2);
    draftV3.entity.blocks[0].children[0].arguments[0].value = "V3 typed mid-save";
    const midSaveEdit = machine.transition({
        draftFile: draftV3,
        type: DOCUMENT_EVENTS.LOCAL_EDIT,
    });
    assert.equal(midSaveEdit.accepted, true);
    assert.equal(midSaveEdit.toState, "Saving");
    assert.equal(machine.getState().dirtyWhileSaving, true);
    assert.equal(
        machine.getState().draftFile.entity.blocks[0].children[0].arguments[0].value,
        "V3 typed mid-save"
    );

    // Save 1 succeeds with rev2 -> MUST transition Saving -> Dirty, adopt rev2, and keep V3 draft!
    const detailV2 = createFakeDetail("4wElC0mE1a", "sha256:rev2", "V2");
    const saveDone1 = machine.transition({
        detail: detailV2,
        indexStatus: "current",
        lastSavedRawSource: detailV2.rawNom,
        revision: "sha256:rev2",
        saveSeq: saveSeq1,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
        vaultGeneration: 1,
    });
    assert.equal(saveDone1.accepted, true);
    assert.equal(saveDone1.fromState, "Saving");
    assert.equal(saveDone1.toState, "Dirty", "typing during Saving must land in Dirty, not Clean");
    assert.equal(machine.getState().revision, "sha256:rev2", "must adopt new revision rev2");
    assert.equal(machine.getState().dirtyWhileSaving, false);
    assert.equal(
        machine.getState().draftFile.entity.blocks[0].children[0].arguments[0].value,
        "V3 typed mid-save",
        "draft typed during save 1 must never be overwritten by save 1 response"
    );

    // Follow-up save uses rev2 and lands in Clean when no further typing arrives.
    const saveStart2 = machine.transition({
        expectedRevision: machine.getState().revision,
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    assert.equal(saveStart2.accepted, true);
    assert.equal(machine.getState().inFlightExpectedRevision, "sha256:rev2");
    const saveSeq2 = machine.getState().saveSeq;

    const detailV3 = createFakeDetail("4wElC0mE1a", "sha256:rev3", "V3 typed mid-save");
    const saveDone2 = machine.transition({
        detail: detailV3,
        indexStatus: "current",
        lastSavedRawSource: detailV3.rawNom,
        revision: "sha256:rev3",
        saveSeq: saveSeq2,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
        vaultGeneration: 1,
    });
    assert.equal(saveDone2.accepted, true);
    assert.equal(saveDone2.toState, "Clean");
    assert.equal(machine.getState().revision, "sha256:rev3");
    assert.equal(machine.isDirty(), false);
});

test("DocumentStateMachine rejects invalid transitions cleanly without corrupting state and invokes logger", () => {
    const invalidLog = [];
    const machine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: buildEntityDocumentKey("4wElC0mE1a"),
        kind: "nom_entity",
        onInvalidTransition(result, event) {
            invalidLog.push({ eventType: event.type, result });
        },
        vaultGeneration: 2,
    });

    // Cannot start saving or apply local edits while still Loading.
    const badSave = machine.transition({ type: DOCUMENT_EVENTS.SAVE_STARTED });
    assert.equal(badSave.accepted, false);
    assert.equal(badSave.ignoredReason, "invalid_transition");
    assert.equal(machine.getState().status, "Loading");

    const badEdit = machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    assert.equal(badEdit.accepted, false);
    assert.equal(badEdit.ignoredReason, "invalid_transition");
    assert.equal(machine.getState().status, "Loading");

    // Load succeeds -> Clean.
    machine.transition({
        loadSeq: machine.getState().loadSeq,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    assert.equal(machine.getState().status, "Clean");

    // Cannot start saving from Clean or resolve conflict from Clean.
    const badCleanSave = machine.transition({ type: DOCUMENT_EVENTS.SAVE_STARTED });
    assert.equal(badCleanSave.accepted, false);
    assert.equal(badCleanSave.ignoredReason, "invalid_transition");
    assert.equal(machine.getState().status, "Clean");

    const badResolve = machine.transition({ type: DOCUMENT_EVENTS.CONFLICT_RESOLVED });
    assert.equal(badResolve.accepted, false);
    assert.equal(badResolve.ignoredReason, "invalid_transition");
    assert.equal(machine.getState().status, "Clean");
    assert.equal(invalidLog.length, 4, "all 4 illegal transitions must be reported cleanly");
});

test("DocumentStateMachine ignores stale loadSeq, stale saveSeq, stale vaultGeneration, and post-Closed events", () => {
    const machine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: buildEntityDocumentKey("4wElC0mE1a"),
        kind: "nom_entity",
        vaultGeneration: 5,
    });

    // Wrong vaultGeneration rejected deterministically.
    const wrongGen = machine.transition({
        loadSeq: 1,
        revision: "sha256:old",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
        vaultGeneration: 4,
    });
    assert.equal(wrongGen.accepted, false);
    assert.equal(wrongGen.ignoredReason, "stale_vault_generation");
    assert.equal(machine.getState().status, "Loading");

    // Stale loadSeq rejected deterministically.
    const staleLoad = machine.transition({
        loadSeq: 99,
        revision: "sha256:old",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
        vaultGeneration: 5,
    });
    assert.equal(staleLoad.accepted, false);
    assert.equal(staleLoad.ignoredReason, "stale_load_seq");
    assert.equal(machine.getState().status, "Loading");

    // Valid load succeeds.
    machine.transition({
        loadSeq: 1,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
        vaultGeneration: 5,
    });
    machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    machine.transition({ expectedRevision: "sha256:rev1", type: DOCUMENT_EVENTS.SAVE_STARTED });
    assert.equal(machine.getState().saveSeq, 1);

    // Stale saveSeq rejected without leaving Saving.
    const staleSave = machine.transition({
        revision: "sha256:rev-stale",
        saveSeq: 0,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
        vaultGeneration: 5,
    });
    assert.equal(staleSave.accepted, false);
    assert.equal(staleSave.ignoredReason, "stale_save_seq");
    assert.equal(machine.getState().status, "Saving");

    // Closing while Saving transitions to Closed; late SAVE_SUCCEEDED is ignored.
    const closed = machine.transition({ type: DOCUMENT_EVENTS.CLOSE });
    assert.equal(closed.accepted, true);
    assert.equal(closed.toState, "Closed");

    const lateSave = machine.transition({
        revision: "sha256:rev2",
        saveSeq: 1,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
        vaultGeneration: 5,
    });
    assert.equal(lateSave.accepted, false);
    assert.equal(lateSave.ignoredReason, "document_closed");
    assert.equal(machine.getState().status, "Closed");
    assert.equal(machine.getState().revision, "sha256:rev1");
});

test("DocumentStateMachine filters same-revision own save echo vs differing external revision in Clean and Dirty", () => {
    const machine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: buildEntityDocumentKey("4wElC0mE1a"),
        kind: "nom_entity",
        vaultGeneration: 1,
    });
    machine.transition({
        loadSeq: 1,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    machine.transition({ expectedRevision: "sha256:rev1", type: DOCUMENT_EVENTS.SAVE_STARTED });
    machine.transition({
        revision: "sha256:rev2",
        saveSeq: 1,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
    });
    assert.equal(machine.getState().status, "Clean");

    // Own save echo with identical revision rev2 in Clean -> ignored (stays Clean).
    const echoClean = machine.transition({
        revision: "sha256:rev2",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(echoClean.accepted, true);
    assert.equal(echoClean.changed, false);
    assert.equal(echoClean.ignoredReason, "same_revision");
    assert.equal(machine.getState().status, "Clean");

    // External change with differing revision rev3 in Clean -> Loading.
    const extClean = machine.transition({
        revision: "sha256:rev3",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(extClean.accepted, true);
    assert.equal(extClean.toState, "Loading");
    assert.equal(machine.getState().loadSeq, 2);

    // Reload rev3 -> Clean -> Dirty.
    machine.transition({
        loadSeq: 2,
        revision: "sha256:rev3",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    assert.equal(machine.getState().status, "Dirty");

    // Same revision rev3 in Dirty -> ignored (stays Dirty, no false Conflict).
    const echoDirty = machine.transition({
        revision: "sha256:rev3",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(echoDirty.accepted, true);
    assert.equal(echoDirty.changed, false);
    assert.equal(echoDirty.ignoredReason, "same_revision");
    assert.equal(machine.getState().status, "Dirty");

    // External change with differing revision rev4 in Dirty -> Conflict.
    const extDirty = machine.transition({
        revision: "sha256:rev4",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(extDirty.accepted, true);
    assert.equal(extDirty.toState, "Conflict");
    assert.equal(machine.getState().conflict.expectedRevision, "sha256:rev3");
    assert.equal(machine.getState().conflict.currentRevision, "sha256:rev4");
});

test("DocumentStateMachine handles Conflict resolution, Error retries, and commit-point dirty/degraded indexStatus", () => {
    const machine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: buildEntityDocumentKey("4wElC0mE1a"),
        kind: "nom_entity",
        vaultGeneration: 1,
    });

    // Initial load failure -> Error -> retry load -> Clean.
    const loadFail = machine.transition({
        loadSeq: 1,
        message: "Temporary read failure",
        type: DOCUMENT_EVENTS.LOAD_FAILED,
    });
    assert.equal(loadFail.toState, "Error");
    assert.equal(machine.getState().error.kind, "load");

    const retryLoad = machine.transition({ type: DOCUMENT_EVENTS.RELOAD_REQUESTED });
    assert.equal(retryLoad.toState, "Loading");
    assert.equal(machine.getState().loadSeq, 2);

    machine.transition({
        loadSeq: 2,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });

    // Save error -> Error -> retry save -> Saving -> commit under indexStatus: "dirty" & "degraded".
    machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    machine.transition({ expectedRevision: "sha256:rev1", type: DOCUMENT_EVENTS.SAVE_STARTED });
    const saveFail = machine.transition({
        code: "io_error",
        message: "Disk busy",
        saveSeq: 1,
        type: DOCUMENT_EVENTS.SAVE_FAILED,
    });
    assert.equal(saveFail.toState, "Error");
    assert.equal(machine.getState().error.kind, "save");

    // Retry save directly from Error -> Saving.
    const retrySave = machine.transition({
        expectedRevision: "sha256:rev1",
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    assert.equal(retrySave.toState, "Saving");
    assert.equal(machine.getState().saveSeq, 2);

    // Commit-point compatibility: indexStatus: "dirty" commits cleanly (Saving -> Clean), never Error.
    const dirtyIndexCommit = machine.transition({
        indexStatus: "dirty",
        revision: "sha256:rev2",
        saveSeq: 2,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
    });
    assert.equal(dirtyIndexCommit.toState, "Clean");
    assert.equal(machine.getState().indexStatus, "dirty");
    assert.equal(machine.getState().revision, "sha256:rev2");
    assert.equal(machine.getState().error, null);

    // Commit under indexStatus: "degraded" with mid-save typing -> Saving -> Dirty (never Error).
    machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    machine.transition({ expectedRevision: "sha256:rev2", type: DOCUMENT_EVENTS.SAVE_STARTED });
    machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    const degradedCommit = machine.transition({
        indexStatus: "degraded",
        revision: "sha256:rev3",
        saveSeq: 3,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
    });
    assert.equal(degradedCommit.toState, "Dirty");
    assert.equal(machine.getState().indexStatus, "degraded");
    assert.equal(machine.getState().revision, "sha256:rev3");

    // OCC revision_conflict -> Conflict -> CONFLICT_RESOLVED (adopt rev4) -> Dirty.
    machine.transition({ expectedRevision: "sha256:rev3", type: DOCUMENT_EVENTS.SAVE_STARTED });
    const occConflict = machine.transition({
        currentRevision: "sha256:rev4",
        expectedRevision: "sha256:rev3",
        saveSeq: 4,
        type: DOCUMENT_EVENTS.SAVE_CONFLICT,
    });
    assert.equal(occConflict.toState, "Conflict");
    assert.equal(machine.getState().conflict.revisionConflict, true);
    assert.equal(machine.getState().conflict.expectedRevision, "sha256:rev3");
    assert.equal(machine.getState().conflict.currentRevision, "sha256:rev4");

    // Resolve locally by adopting new base revision rev4 -> Dirty.
    const resolved = machine.transition({
        baseRevision: "sha256:rev4",
        type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
    });
    assert.equal(resolved.toState, "Dirty");
    assert.equal(machine.getState().revision, "sha256:rev4");
    assert.equal(machine.getState().conflict, null);

    // Trigger another conflict and discard -> Conflict -> Loading.
    machine.transition({ revision: "sha256:rev5", type: DOCUMENT_EVENTS.EXTERNAL_CHANGE });
    assert.equal(machine.getState().status, "Conflict");
    const discard = machine.transition({ type: DOCUMENT_EVENTS.DISCARD_REQUESTED });
    assert.equal(discard.toState, "Loading");
    assert.equal(machine.getState().conflict, null);

    // Reload -> Clean -> Dirty -> Saving -> Save Error -> Local Edit transitions Error -> Dirty.
    machine.transition({
        loadSeq: discard.loadSeq,
        revision: "sha256:rev5",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    const startBeforeError = machine.transition({
        expectedRevision: "sha256:rev5",
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    // Own UI event arriving while Saving is deferred cleanly without triggering false Conflict.
    const racingOwnEvent = machine.transition({
        revision: "sha256:rev6",
        source: "ui",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(racingOwnEvent.accepted, true);
    assert.equal(racingOwnEvent.ignoredReason, "deferred_while_saving");
    assert.equal(machine.getState().status, "Saving");

    machine.transition({
        message: "Temporary I/O error",
        saveSeq: startBeforeError.saveSeq,
        type: DOCUMENT_EVENTS.SAVE_FAILED,
    });
    assert.equal(machine.getState().status, "Error");
    const editFromError = machine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    assert.equal(editFromError.accepted, true);
    assert.equal(editFromError.toState, "Dirty");
    assert.equal(machine.getState().error, null);
});

test("DocumentStore shares one DocumentInstance across multiple views and closes only when last view releases", async () => {
    let currentGeneration = 1;
    const store = createDocumentStore({
        getVaultGeneration: () => currentGeneration,
    });

    const first = store.acquire(
        { entityId: "4wElC0mE1a", kind: "nom_entity", relativePath: "Notes/Welcome.nom" },
        "view-a"
    );
    const second = store.acquire(
        { entityId: "4wElC0mE1a", kind: "nom_entity", relativePath: "Notes/Welcome.nom" },
        "view-b"
    );

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(first.instance, second.instance, "both views must share the exact same DocumentInstance");
    assert.equal(first.instance.refCount, 2);
    assert.equal(store.size, 1);
    assert.equal(store.findByPath("Notes/Welcome.nom"), first.instance);

    const viewAEvents = [];
    const viewBEvents = [];
    const unsubA = first.instance.subscribe((instance, result) => {
        viewAEvents.push(`${result.fromState}->${result.toState}:${instance.revision}`);
    });
    const unsubB = second.instance.subscribe((instance, result) => {
        viewBEvents.push(`${result.fromState}->${result.toState}:${instance.revision}`);
    });

    first.instance.transition({
        loadSeq: first.instance.loadSeq,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    first.instance.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    assert.deepEqual(viewAEvents, ["Loading->Clean:sha256:rev1", "Clean->Dirty:sha256:rev1"]);
    assert.deepEqual(viewBEvents, ["Loading->Clean:sha256:rev1", "Clean->Dirty:sha256:rev1"]);

    // Schedule an autosave timer on the shared instance.
    let autoSaveFired = 0;
    first.instance.scheduleAutoSave(40, () => {
        autoSaveFired += 1;
    });
    assert.notEqual(first.instance.autoSaveTimerId, null);

    // Releasing view-a leaves view-b active and keeps instance + timer alive.
    unsubA();
    const releaseA = store.release(first.instance, "view-a");
    assert.equal(releaseA.closed, false);
    assert.equal(releaseA.refCount, 1);
    assert.equal(second.instance.status, "Dirty");
    assert.equal(store.size, 1);

    // Releasing view-b (the last view) closes instance, clears autosave timer, and evicts from store.
    unsubB();
    const releaseB = store.release(second.instance, "view-b");
    assert.equal(releaseB.closed, true);
    assert.equal(releaseB.refCount, 0);
    assert.equal(second.instance.status, "Closed");
    assert.equal(second.instance.autoSaveTimerId, null);
    assert.equal(store.size, 0);
    assert.equal(store.findByEntityId("4wElC0mE1a"), null);
    assert.equal(store.findByPath("Notes/Welcome.nom"), null);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(autoSaveFired, 0, "autosave timer must not fire after DocumentInstance closes");

    // Rekeying & vault generation reset cleanly closes remaining documents.
    const broken = store.acquire(
        { kind: "invalid_nom", relativePath: "broken.nom" },
        "view-c"
    );
    assert.equal(broken.instance.key, buildFileDocumentKey("broken.nom"));
    store.rekey(broken.instance, {
        entityId: "rEpAiR0001",
        kind: "nom_entity",
        relativePath: "broken.nom",
    });
    assert.equal(broken.instance.key, buildEntityDocumentKey("rEpAiR0001"));
    assert.equal(store.findByEntityId("rEpAiR0001"), broken.instance);
    assert.equal(store.findByPath("broken.nom"), broken.instance);

    currentGeneration = 2;
    store.resetForVaultGeneration(2);
    assert.equal(broken.instance.status, "Closed");
    assert.equal(store.size, 0);
});

test("DocumentStateMachine handles EXTERNAL_CHANGE and DISCARD_REQUESTED in Error and consumes observedExternalRevisionDuringSave", () => {
    // 1. EXTERNAL_CHANGE in Error (save error -> Conflict; load error -> Loading) and DISCARD_REQUESTED in Error.
    const saveErrMachine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: "entity:4wElC0mE1a",
        kind: "nom_entity",
        relativePath: "Welcome.nom",
        vaultGeneration: 1,
    });
    saveErrMachine.transition({
        loadSeq: 1,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    saveErrMachine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    const started = saveErrMachine.transition({
        expectedRevision: "sha256:rev1",
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    saveErrMachine.transition({
        message: "Disk full",
        saveSeq: started.saveSeq,
        type: DOCUMENT_EVENTS.SAVE_FAILED,
    });
    assert.equal(saveErrMachine.getState().status, "Error");
    assert.equal(saveErrMachine.isDirty(), true);

    const extInSaveErr = saveErrMachine.transition({
        entityId: "4wElC0mE1a",
        relativePath: "Welcome.nom",
        revision: "sha256:rev2",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(extInSaveErr.accepted, true, "EXTERNAL_CHANGE must be accepted in Error");
    assert.equal(
        extInSaveErr.toState,
        "Conflict",
        "EXTERNAL_CHANGE in save Error must transition to Conflict preserving local edits"
    );
    assert.equal(saveErrMachine.getState().conflict?.currentRevision, "sha256:rev2");

    // DISCARD_REQUESTED from save Error transitions Error -> Loading -> Clean.
    const discardMachine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: "entity:4wElC0mE1a",
        kind: "nom_entity",
        relativePath: "Welcome.nom",
        vaultGeneration: 1,
    });
    discardMachine.transition({
        loadSeq: 1,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    discardMachine.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    const started2 = discardMachine.transition({
        expectedRevision: "sha256:rev1",
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    discardMachine.transition({
        message: "Write denied",
        saveSeq: started2.saveSeq,
        type: DOCUMENT_EVENTS.SAVE_FAILED,
    });
    const discarded = discardMachine.transition({ type: DOCUMENT_EVENTS.DISCARD_REQUESTED });
    assert.equal(discarded.accepted, true, "DISCARD_REQUESTED must be accepted from Error");
    assert.equal(discarded.toState, "Loading");
    discardMachine.transition({
        loadSeq: discarded.loadSeq,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    assert.equal(discardMachine.getState().status, "Clean");
    assert.equal(discardMachine.isDirty(), false);

    // Load error + EXTERNAL_CHANGE transitions Error -> Loading.
    const loadErrMachine = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: "entity:4wElC0mE1a",
        kind: "nom_entity",
        relativePath: "Welcome.nom",
        vaultGeneration: 1,
    });
    loadErrMachine.transition({
        loadSeq: 1,
        message: "Temporarily unreadable",
        type: DOCUMENT_EVENTS.LOAD_FAILED,
    });
    assert.equal(loadErrMachine.getState().status, "Error");
    const extInLoadErr = loadErrMachine.transition({
        entityId: "4wElC0mE1a",
        revision: "sha256:rev2",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(extInLoadErr.accepted, true);
    assert.equal(extInLoadErr.toState, "Loading");

    // 2. observedExternalRevisionDuringSave consumed on SAVE_SUCCEEDED (clean -> deferredExternalRevision; stillDirty -> Conflict).
    const deferredClean = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: "entity:4wElC0mE1a",
        kind: "nom_entity",
        relativePath: "Welcome.nom",
        vaultGeneration: 1,
    });
    deferredClean.transition({
        loadSeq: 1,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    deferredClean.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    const save3 = deferredClean.transition({
        expectedRevision: "sha256:rev1",
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    deferredClean.transition({
        revision: "sha256:rev-ext-3",
        source: "mcp",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    assert.equal(deferredClean.getState().observedExternalRevisionDuringSave, "sha256:rev-ext-3");
    const save3Done = deferredClean.transition({
        revision: "sha256:rev2",
        saveSeq: save3.saveSeq,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
    });
    assert.equal(save3Done.toState, "Clean");
    assert.equal(
        save3Done.deferredExternalRevision,
        "sha256:rev-ext-3",
        "SAVE_SUCCEEDED must expose deferredExternalRevision when an external revision arrived during save"
    );
    assert.equal(deferredClean.getState().observedExternalRevisionDuringSave, null);

    // When mid-save edits ALSO arrived, SAVE_SUCCEEDED must transition directly to Conflict.
    const deferredDirty = createDocumentStateMachine({
        entityId: "4wElC0mE1a",
        key: "entity:4wElC0mE1a",
        kind: "nom_entity",
        relativePath: "Welcome.nom",
        vaultGeneration: 1,
    });
    deferredDirty.transition({
        loadSeq: 1,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    deferredDirty.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    const save4 = deferredDirty.transition({
        expectedRevision: "sha256:rev1",
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    deferredDirty.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    deferredDirty.transition({
        revision: "sha256:rev-ext-4",
        source: "mcp",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
    });
    const save4Done = deferredDirty.transition({
        revision: "sha256:rev2",
        saveSeq: save4.saveSeq,
        type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
    });
    assert.equal(
        save4Done.toState,
        "Conflict",
        "SAVE_SUCCEEDED with mid-save local edits and observed external revision must enter Conflict"
    );
    assert.equal(deferredDirty.getState().conflict?.currentRevision, "sha256:rev-ext-4");

    // 3. DocumentStore clears autosave timer when transitioning to Saving or Clean.
    const store = createDocumentStore({ getVaultGeneration: () => 1 });
    const { instance } = store.acquire(
        { entityId: "4wElC0mE1a", kind: "nom_entity", relativePath: "Welcome.nom" },
        "view-a"
    );
    instance.transition({
        loadSeq: instance.loadSeq,
        revision: "sha256:rev1",
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
    });
    instance.transition({ type: DOCUMENT_EVENTS.LOCAL_EDIT });
    instance.scheduleAutoSave(50, () => {});
    assert.notEqual(instance.autoSaveTimerId, null);
    instance.transition({
        expectedRevision: "sha256:rev1",
        type: DOCUMENT_EVENTS.SAVE_STARTED,
    });
    assert.equal(
        instance.autoSaveTimerId,
        null,
        "transitioning to Saving must clear DocumentInstance autosave timer"
    );
    store.closeAll();
});
