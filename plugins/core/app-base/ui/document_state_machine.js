// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure, deterministic, DOM-free lifecycle state machine for an open document in `app-base`.
 * Enforces explicit state transitions (`Loading`, `Clean`, `Dirty`, `Saving`, `Conflict`, `Error`,
 * `Closed`), generation/sequence stale-response protection, mid-save edit preservation
 * (`Saving -> Dirty`), same-revision event filtering, and commit-point `indexStatus` semantics.
 */

const DEFAULT_CONFLICT_DELETED_MESSAGE =
    "This file was deleted outside the editor. Unsaved local edits are preserved.";
const DEFAULT_CONFLICT_MODIFIED_MESSAGE =
    "This file changed outside the editor. Unsaved local edits are preserved.";

/**
 * Canonical lifecycle states for one open document instance.
 */
export const DOCUMENT_STATES = Object.freeze({
    CLEAN: "Clean",
    CLOSED: "Closed",
    CONFLICT: "Conflict",
    DIRTY: "Dirty",
    ERROR: "Error",
    LOADING: "Loading",
    SAVING: "Saving",
});

/**
 * Canonical transition events accepted by [`createDocumentStateMachine`].
 */
export const DOCUMENT_EVENTS = Object.freeze({
    CLOSE: "CLOSE",
    CONFLICT_RESOLVED: "CONFLICT_RESOLVED",
    DISCARD_REQUESTED: "DISCARD_REQUESTED",
    EXTERNAL_CHANGE: "EXTERNAL_CHANGE",
    LOAD_FAILED: "LOAD_FAILED",
    LOAD_STARTED: "LOAD_STARTED",
    LOAD_SUCCEEDED: "LOAD_SUCCEEDED",
    LOCAL_EDIT: "LOCAL_EDIT",
    RELOAD_REQUESTED: "RELOAD_REQUESTED",
    SAVE_CONFLICT: "SAVE_CONFLICT",
    SAVE_FAILED: "SAVE_FAILED",
    SAVE_STARTED: "SAVE_STARTED",
    SAVE_SUCCEEDED: "SAVE_SUCCEEDED",
});

/**
 * Explicit allowlist of permitted state-to-state transitions for every document lifecycle state.
 * @type {Readonly<Record<DocumentLifecycleState, ReadonlyArray<DocumentLifecycleState>>>}
 */
export const ALLOWED_STATE_TRANSITIONS = Object.freeze({
    [DOCUMENT_STATES.CLEAN]: Object.freeze([
        DOCUMENT_STATES.DIRTY,
        DOCUMENT_STATES.LOADING,
        DOCUMENT_STATES.CLOSED,
    ]),
    [DOCUMENT_STATES.CLOSED]: Object.freeze([]),
    [DOCUMENT_STATES.CONFLICT]: Object.freeze([
        DOCUMENT_STATES.LOADING,
        DOCUMENT_STATES.DIRTY,
        DOCUMENT_STATES.CLOSED,
    ]),
    [DOCUMENT_STATES.DIRTY]: Object.freeze([
        DOCUMENT_STATES.SAVING,
        DOCUMENT_STATES.CONFLICT,
        DOCUMENT_STATES.LOADING,
        DOCUMENT_STATES.CLOSED,
    ]),
    [DOCUMENT_STATES.ERROR]: Object.freeze([
        DOCUMENT_STATES.SAVING,
        DOCUMENT_STATES.LOADING,
        DOCUMENT_STATES.DIRTY,
        DOCUMENT_STATES.CONFLICT,
        DOCUMENT_STATES.CLOSED,
    ]),
    [DOCUMENT_STATES.LOADING]: Object.freeze([
        DOCUMENT_STATES.CLEAN,
        DOCUMENT_STATES.ERROR,
        DOCUMENT_STATES.CLOSED,
    ]),
    [DOCUMENT_STATES.SAVING]: Object.freeze([
        DOCUMENT_STATES.CLEAN,
        DOCUMENT_STATES.DIRTY,
        DOCUMENT_STATES.CONFLICT,
        DOCUMENT_STATES.ERROR,
        DOCUMENT_STATES.CLOSED,
    ]),
});

/**
 * @typedef {"Clean" | "Closed" | "Conflict" | "Dirty" | "Error" | "Loading" | "Saving"} DocumentLifecycleState
 * @typedef {"invalid_nom" | "nom_entity" | "raw_text" | "vault_file"} DocumentResourceKind
 */

/**
 * @typedef {{
 *   currentRevision?: string | null,
 *   deleted: boolean,
 *   entityId: string | null,
 *   expectedRevision?: string | null,
 *   message: string,
 *   relativePath: string | null,
 *   revisionConflict: boolean,
 * }} DocumentConflictInfo
 */

/**
 * @typedef {{
 *   code: string | null,
 *   kind: "load" | "save",
 *   message: string,
 * }} DocumentErrorInfo
 */

/**
 * @typedef {{
 *   conflict: DocumentConflictInfo | null,
 *   detail: EntityDetail | null,
 *   dirtyWhileSaving: boolean,
 *   draftFile: NomFile | null,
 *   draftRawNom: string | null,
 *   draftRawText: string | null,
 *   entityId: string | null,
 *   error: DocumentErrorInfo | null,
 *   inFlightExpectedRevision: string | null,
 *   indexStatus: IndexHealthStatus | null,
 *   invalidNom: OpenedInvalidNomFile | null,
 *   key: string,
 *   kind: DocumentResourceKind,
 *   lastSavedRawSource: string,
 *   lastSavedRevision: string | null,
 *   layer2Validation: ValidationReport | null,
 *   loadSeq: number,
 *   nomDiagnostic: NomDiagnostic | null,
 *   observedExternalRevisionDuringSave: string | null,
 *   relativePath: string | null,
 *   revision: string | null,
 *   rulesetErrors: Array<CompileError>,
 *   saveSeq: number,
 *   status: DocumentLifecycleState,
 *   vaultFile: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null,
 *   vaultGeneration: number,
 * }} DocumentMachineState
 */

/**
 * @typedef {{
 *   baseRevision?: string | null,
 *   code?: string | null,
 *   currentRevision?: string | null,
 *   deleted?: boolean,
 *   detail?: EntityDetail | null,
 *   draftFile?: NomFile | null,
 *   draftRawNom?: string | null,
 *   draftRawText?: string | null,
 *   entityId?: string | null,
 *   expectedRevision?: string | null,
 *   hasPendingLocalEdits?: boolean,
 *   indexStatus?: IndexHealthStatus | null,
 *   invalidNom?: OpenedInvalidNomFile | null,
 *   kind?: DocumentResourceKind,
 *   lastSavedRawSource?: string,
 *   layer2Validation?: ValidationReport | null,
 *   loadSeq?: number,
 *   message?: string,
 *   nomDiagnostic?: NomDiagnostic | null,
 *   relativePath?: string | null,
 *   renderViews?: boolean,
 *   revision?: string | null,
 *   revisionConflict?: boolean,
 *   rulesetErrors?: Array<CompileError>,
 *   saveSeq?: number,
 *   source?: string | null,
 *   sourceViewId?: string | null,
 *   type: string,
 *   vaultFile?: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null,
 *   vaultGeneration?: number,
 * }} DocumentTransitionEvent
 */

/**
 * @typedef {{
 *   accepted: boolean,
 *   changed: boolean,
 *   deferredExternalRevision: string | null,
 *   eventType: string,
 *   fromState: DocumentLifecycleState,
 *   ignoredReason: string | null,
 *   loadSeq: number,
 *   saveSeq: number,
 *   toState: DocumentLifecycleState,
 * }} DocumentTransitionResult
 */

/**
 * @typedef {{
 *   canAutoSave: () => boolean,
 *   getState: () => Readonly<DocumentMachineState>,
 *   isDirty: () => boolean,
 *   transition: (event: DocumentTransitionEvent) => DocumentTransitionResult,
 *   updateMetadata: (patch: Partial<DocumentMachineState>) => boolean,
 * }} DocumentStateMachine
 */

/**
 * Creates a deterministic lifecycle state machine for one open document instance.
 * All state mutations flow strictly through `transition(event)` against [`ALLOWED_STATE_TRANSITIONS`].
 * @param {{
 *   entityId?: string | null,
 *   initialState?: DocumentLifecycleState,
 *   key: string,
 *   kind?: DocumentResourceKind,
 *   onInvalidTransition?: (result: DocumentTransitionResult, event: DocumentTransitionEvent) => void,
 *   relativePath?: string | null,
 *   vaultGeneration: number,
 * }} options Initial document identity and vault generation.
 * @returns {DocumentStateMachine}
 */
export function createDocumentStateMachine(options) {
    const initialStatus = options.initialState ?? DOCUMENT_STATES.LOADING;
    const onInvalidTransition =
        typeof options.onInvalidTransition === "function" ? options.onInvalidTransition : null;

    /** @type {DocumentMachineState} */
    const state = {
        conflict: null,
        detail: null,
        dirtyWhileSaving: false,
        draftFile: null,
        draftRawNom: null,
        draftRawText: null,
        entityId: options.entityId ?? null,
        error: null,
        inFlightExpectedRevision: null,
        indexStatus: null,
        invalidNom: null,
        key: options.key,
        kind: options.kind ?? "nom_entity",
        lastSavedRawSource: "",
        lastSavedRevision: null,
        layer2Validation: null,
        loadSeq: initialStatus === DOCUMENT_STATES.LOADING ? 1 : 0,
        nomDiagnostic: null,
        observedExternalRevisionDuringSave: null,
        relativePath: options.relativePath ?? null,
        revision: null,
        rulesetErrors: [],
        saveSeq: 0,
        status: initialStatus,
        vaultFile: null,
        vaultGeneration: options.vaultGeneration,
    };

    const makeResult = (
        accepted,
        fromState,
        eventType,
        ignoredReason,
        deferredExternalRevision = null
    ) => ({
        accepted,
        changed: accepted && state.status !== fromState,
        deferredExternalRevision,
        eventType,
        fromState,
        ignoredReason,
        loadSeq: state.loadSeq,
        saveSeq: state.saveSeq,
        toState: state.status,
    });

    const rejectInvalidTransition = (fromState, event) => {
        const result = makeResult(false, fromState, event.type, "invalid_transition");
        if (onInvalidTransition !== null) {
            onInvalidTransition(result, event);
        }
        return result;
    };

    const commitStatus = (nextState) => {
        if (nextState === state.status) {
            return true;
        }
        if (!isTransitionAllowed(state.status, nextState)) {
            return false;
        }
        state.status = nextState;
        return true;
    };

    const context = { commitStatus, makeResult, rejectInvalidTransition, state };

    const transition = (event) => {
        const fromState = state.status;
        const eventType = typeof event?.type === "string" ? event.type : "";

        if (
            typeof event?.vaultGeneration === "number" &&
            event.vaultGeneration !== state.vaultGeneration
        ) {
            return makeResult(false, fromState, eventType, "stale_vault_generation");
        }
        if (fromState === DOCUMENT_STATES.CLOSED) {
            return makeResult(false, fromState, eventType, "document_closed");
        }
        if (eventType === DOCUMENT_EVENTS.CLOSE) {
            state.loadSeq += 1;
            state.saveSeq += 1;
            state.dirtyWhileSaving = false;
            state.inFlightExpectedRevision = null;
            state.observedExternalRevisionDuringSave = null;
            commitStatus(DOCUMENT_STATES.CLOSED);
            return makeResult(true, fromState, eventType, null);
        }

        switch (eventType) {
            case DOCUMENT_EVENTS.LOAD_STARTED:
            case DOCUMENT_EVENTS.RELOAD_REQUESTED:
            case DOCUMENT_EVENTS.DISCARD_REQUESTED:
                return handleReloadOrDiscard(context, event, fromState);
            case DOCUMENT_EVENTS.LOAD_SUCCEEDED:
                return handleLoadSucceeded(context, event, fromState);
            case DOCUMENT_EVENTS.LOAD_FAILED:
                return handleLoadFailed(context, event, fromState);
            case DOCUMENT_EVENTS.LOCAL_EDIT:
                return handleLocalEdit(context, event, fromState);
            case DOCUMENT_EVENTS.SAVE_STARTED:
                return handleSaveStarted(context, event, fromState);
            case DOCUMENT_EVENTS.SAVE_SUCCEEDED:
                return handleSaveSucceeded(context, event, fromState);
            case DOCUMENT_EVENTS.SAVE_CONFLICT:
                return handleSaveConflict(context, event, fromState);
            case DOCUMENT_EVENTS.SAVE_FAILED:
                return handleSaveFailed(context, event, fromState);
            case DOCUMENT_EVENTS.EXTERNAL_CHANGE:
                return handleExternalChangeEvent(context, event, fromState);
            case DOCUMENT_EVENTS.CONFLICT_RESOLVED:
                return handleConflictResolved(context, event, fromState);
            default:
                return rejectInvalidTransition(fromState, event);
        }
    };

    return {
        canAutoSave: () => state.status === DOCUMENT_STATES.DIRTY,
        getState: () => state,
        isDirty: () =>
            state.status === DOCUMENT_STATES.DIRTY ||
            state.status === DOCUMENT_STATES.CONFLICT ||
            (state.status === DOCUMENT_STATES.SAVING && state.dirtyWhileSaving) ||
            (state.status === DOCUMENT_STATES.ERROR && state.error?.kind === "save"),
        transition,
        updateMetadata(patch) {
            if (state.status === DOCUMENT_STATES.CLOSED || !patch || typeof patch !== "object") {
                return false;
            }
            applyMetadataPatch(state, patch);
            return true;
        },
    };
}

/**
 * Returns true when transitioning directly from `fromState` to `toState` is allowed by the specification.
 * @param {DocumentLifecycleState} fromState Current document lifecycle state.
 * @param {DocumentLifecycleState} toState Proposed target lifecycle state.
 * @returns {boolean}
 */
export function isTransitionAllowed(fromState, toState) {
    const allowedTargets = ALLOWED_STATE_TRANSITIONS[fromState];
    return Array.isArray(allowedTargets) && allowedTargets.includes(toState);
}

function applyDraftFields(state, event) {
    if (Object.hasOwn(event, "draftFile")) {
        state.draftFile = event.draftFile ?? null;
    }
    if (Object.hasOwn(event, "draftRawNom")) {
        state.draftRawNom = event.draftRawNom ?? null;
    }
    if (Object.hasOwn(event, "draftRawText")) {
        state.draftRawText = event.draftRawText ?? null;
    }
}

function applyMetadataPatch(state, patch) {
    if (Object.hasOwn(patch, "key") && typeof patch.key === "string") {
        state.key = patch.key;
    }
    if (Object.hasOwn(patch, "kind") && typeof patch.kind === "string") {
        state.kind = patch.kind;
    }
    if (Object.hasOwn(patch, "entityId")) {
        state.entityId = patch.entityId ?? null;
    }
    if (Object.hasOwn(patch, "relativePath")) {
        state.relativePath = patch.relativePath ?? null;
    }
    if (Object.hasOwn(patch, "detail")) {
        state.detail = patch.detail ?? null;
    }
    if (Object.hasOwn(patch, "invalidNom")) {
        state.invalidNom = patch.invalidNom ?? null;
    }
    if (Object.hasOwn(patch, "vaultFile")) {
        state.vaultFile = patch.vaultFile ?? null;
    }
    if (Object.hasOwn(patch, "nomDiagnostic")) {
        state.nomDiagnostic = patch.nomDiagnostic ?? null;
    }
    if (Object.hasOwn(patch, "layer2Validation")) {
        state.layer2Validation = patch.layer2Validation ?? null;
    }
    if (Object.hasOwn(patch, "rulesetErrors") && Array.isArray(patch.rulesetErrors)) {
        state.rulesetErrors = patch.rulesetErrors;
    }
    if (Object.hasOwn(patch, "draftFile")) {
        state.draftFile = patch.draftFile ?? null;
    }
    if (Object.hasOwn(patch, "lastSavedRawSource")) {
        state.lastSavedRawSource = patch.lastSavedRawSource ?? "";
    }
}

function applySnapshotFields(state, event, preserveLocalDrafts) {
    if (Object.hasOwn(event, "kind") && typeof event.kind === "string") {
        state.kind = event.kind;
    }
    if (Object.hasOwn(event, "entityId")) {
        state.entityId = event.entityId ?? null;
    } else if (event.detail?.file?.entity?.id) {
        state.entityId = event.detail.file.entity.id;
    }
    if (Object.hasOwn(event, "relativePath")) {
        state.relativePath = event.relativePath ?? null;
    } else if (event.detail?.relativePath) {
        state.relativePath = event.detail.relativePath;
    } else if (event.invalidNom?.relativePath) {
        state.relativePath = event.invalidNom.relativePath;
    } else if (event.vaultFile?.relativePath) {
        state.relativePath = event.vaultFile.relativePath;
    }

    if (Object.hasOwn(event, "detail")) {
        state.detail = event.detail ?? null;
    }
    if (Object.hasOwn(event, "invalidNom")) {
        state.invalidNom = event.invalidNom ?? null;
    }
    if (Object.hasOwn(event, "vaultFile")) {
        state.vaultFile = event.vaultFile ?? null;
    }
    if (Object.hasOwn(event, "nomDiagnostic")) {
        state.nomDiagnostic = event.nomDiagnostic ?? null;
    } else if (event.invalidNom) {
        state.nomDiagnostic = event.invalidNom.diagnostic ?? null;
    } else if (event.detail) {
        state.nomDiagnostic = null;
    }
    if (Object.hasOwn(event, "layer2Validation")) {
        state.layer2Validation = event.layer2Validation ?? null;
    } else if (event.detail) {
        state.layer2Validation = event.detail.validation ?? null;
    } else if (event.invalidNom || event.vaultFile) {
        state.layer2Validation = null;
    }
    if (Object.hasOwn(event, "rulesetErrors") && Array.isArray(event.rulesetErrors)) {
        state.rulesetErrors = event.rulesetErrors;
    } else if (event.detail) {
        state.rulesetErrors = event.detail.rulesetErrors ?? [];
    } else if (event.invalidNom || event.vaultFile) {
        state.rulesetErrors = [];
    }

    const resolvedRevision = resolveEventRevision(event);
    if (resolvedRevision !== null) {
        state.revision = resolvedRevision;
    }
    if (Object.hasOwn(event, "indexStatus")) {
        state.indexStatus = event.indexStatus ?? null;
    } else if (event.detail?.indexStatus) {
        state.indexStatus = event.detail.indexStatus;
    } else if (event.detail?.stats?.indexStatus) {
        state.indexStatus = event.detail.stats.indexStatus;
    }
    if (typeof event.lastSavedRawSource === "string") {
        state.lastSavedRawSource = event.lastSavedRawSource;
    } else if (typeof event.detail?.rawNom === "string") {
        state.lastSavedRawSource = event.detail.rawNom;
    } else if (typeof event.invalidNom?.rawNom === "string") {
        state.lastSavedRawSource = event.invalidNom.rawNom;
    }

    if (!preserveLocalDrafts) {
        if (Object.hasOwn(event, "draftFile")) {
            state.draftFile = event.draftFile ?? null;
        }
        state.draftRawNom = null;
        state.draftRawText = null;
    }
}

function defaultConflictMessage(deleted) {
    return deleted ? DEFAULT_CONFLICT_DELETED_MESSAGE : DEFAULT_CONFLICT_MODIFIED_MESSAGE;
}

function handleConflictResolved(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState !== DOCUMENT_STATES.CONFLICT) {
        return rejectInvalidTransition(fromState, event);
    }
    const adoptedRevision =
        typeof event.baseRevision === "string" && event.baseRevision.length > 0
            ? event.baseRevision
            : typeof event.revision === "string" && event.revision.length > 0
              ? event.revision
              : null;
    if (adoptedRevision !== null) {
        state.revision = adoptedRevision;
    }
    applyDraftFields(state, event);
    state.conflict = null;
    state.error = null;
    commitStatus(DOCUMENT_STATES.DIRTY);
    return makeResult(true, fromState, event.type, null);
}

function handleExternalChangeEvent(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    const incomingRevision =
        typeof event.revision === "string" && event.revision.length > 0 ? event.revision : null;
    if (isSameKnownRevision(state, incomingRevision)) {
        return makeResult(true, fromState, event.type, "same_revision");
    }
    if (fromState === DOCUMENT_STATES.CLEAN) {
        state.loadSeq += 1;
        state.conflict = null;
        state.error = null;
        state.dirtyWhileSaving = false;
        commitStatus(DOCUMENT_STATES.LOADING);
        return makeResult(true, fromState, event.type, null);
    }
    if (fromState === DOCUMENT_STATES.DIRTY) {
        const deleted = Boolean(event.deleted);
        state.conflict = {
            currentRevision: deleted ? null : incomingRevision,
            deleted,
            entityId: event.entityId ?? state.entityId,
            expectedRevision: state.revision,
            message: event.message ?? defaultConflictMessage(deleted),
            relativePath: event.relativePath ?? state.relativePath,
            revisionConflict: Boolean(event.revisionConflict),
        };
        commitStatus(DOCUMENT_STATES.CONFLICT);
        return makeResult(true, fromState, event.type, null);
    }
    if (fromState === DOCUMENT_STATES.SAVING) {
        if (event.source !== "ui" && incomingRevision !== null) {
            state.observedExternalRevisionDuringSave = incomingRevision;
        }
        return makeResult(true, fromState, event.type, "deferred_while_saving");
    }
    if (fromState === DOCUMENT_STATES.CONFLICT) {
        const deleted = Boolean(event.deleted ?? state.conflict?.deleted);
        state.conflict = {
            currentRevision: deleted ? null : (incomingRevision ?? state.conflict?.currentRevision),
            deleted,
            entityId: event.entityId ?? state.conflict?.entityId ?? state.entityId,
            expectedRevision: state.conflict?.expectedRevision ?? state.revision,
            message: event.message ?? state.conflict?.message ?? defaultConflictMessage(deleted),
            relativePath: event.relativePath ?? state.conflict?.relativePath ?? state.relativePath,
            revisionConflict: Boolean(
                event.revisionConflict ?? state.conflict?.revisionConflict
            ),
        };
        return makeResult(true, fromState, event.type, null);
    }
    if (fromState === DOCUMENT_STATES.ERROR) {
        if (state.error?.kind === "save") {
            const deleted = Boolean(event.deleted);
            state.error = null;
            state.conflict = {
                currentRevision: deleted ? null : incomingRevision,
                deleted,
                entityId: event.entityId ?? state.entityId,
                expectedRevision: state.revision,
                message: event.message ?? defaultConflictMessage(deleted),
                relativePath: event.relativePath ?? state.relativePath,
                revisionConflict: Boolean(event.revisionConflict),
            };
            commitStatus(DOCUMENT_STATES.CONFLICT);
            return makeResult(true, fromState, event.type, null);
        }
        state.loadSeq += 1;
        state.conflict = null;
        state.error = null;
        state.dirtyWhileSaving = false;
        commitStatus(DOCUMENT_STATES.LOADING);
        return makeResult(true, fromState, event.type, null);
    }
    return rejectInvalidTransition(fromState, event);
}

function handleLoadFailed(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState !== DOCUMENT_STATES.LOADING) {
        return rejectInvalidTransition(fromState, event);
    }
    if (typeof event.loadSeq === "number" && event.loadSeq !== state.loadSeq) {
        return makeResult(false, fromState, event.type, "stale_load_seq");
    }
    state.error = {
        code: event.code ?? null,
        kind: "load",
        message: event.message ?? "Failed to load document.",
    };
    commitStatus(DOCUMENT_STATES.ERROR);
    return makeResult(true, fromState, event.type, null);
}

function handleLoadSucceeded(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState !== DOCUMENT_STATES.LOADING) {
        return rejectInvalidTransition(fromState, event);
    }
    if (typeof event.loadSeq === "number" && event.loadSeq !== state.loadSeq) {
        return makeResult(false, fromState, event.type, "stale_load_seq");
    }
    const observedExternal = state.observedExternalRevisionDuringSave;
    applySnapshotFields(state, event, false);
    state.conflict = null;
    state.error = null;
    state.dirtyWhileSaving = false;
    state.inFlightExpectedRevision = null;
    state.observedExternalRevisionDuringSave = null;
    commitStatus(DOCUMENT_STATES.CLEAN);
    const deferredExternalRevision =
        observedExternal !== null && !isSameKnownRevision(state, observedExternal)
            ? observedExternal
            : null;
    return makeResult(true, fromState, event.type, null, deferredExternalRevision);
}

function handleLocalEdit(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState === DOCUMENT_STATES.CLEAN || fromState === DOCUMENT_STATES.ERROR) {
        applyDraftFields(state, event);
        state.error = null;
        commitStatus(DOCUMENT_STATES.DIRTY);
        return makeResult(true, fromState, event.type, null);
    }
    if (fromState === DOCUMENT_STATES.DIRTY || fromState === DOCUMENT_STATES.CONFLICT) {
        applyDraftFields(state, event);
        return makeResult(true, fromState, event.type, null);
    }
    if (fromState === DOCUMENT_STATES.SAVING) {
        applyDraftFields(state, event);
        state.dirtyWhileSaving = true;
        return makeResult(true, fromState, event.type, null);
    }
    return rejectInvalidTransition(fromState, event);
}

function handleReloadOrDiscard(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (
        event.type === DOCUMENT_EVENTS.DISCARD_REQUESTED &&
        fromState !== DOCUMENT_STATES.DIRTY &&
        fromState !== DOCUMENT_STATES.CONFLICT &&
        fromState !== DOCUMENT_STATES.ERROR
    ) {
        return rejectInvalidTransition(fromState, event);
    }
    if (
        fromState !== DOCUMENT_STATES.CLEAN &&
        fromState !== DOCUMENT_STATES.DIRTY &&
        fromState !== DOCUMENT_STATES.CONFLICT &&
        fromState !== DOCUMENT_STATES.ERROR
    ) {
        return rejectInvalidTransition(fromState, event);
    }
    state.loadSeq += 1;
    state.conflict = null;
    state.error = null;
    state.dirtyWhileSaving = false;
    state.draftRawNom = null;
    state.draftRawText = null;
    commitStatus(DOCUMENT_STATES.LOADING);
    return makeResult(true, fromState, event.type, null);
}

function handleSaveConflict(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState !== DOCUMENT_STATES.SAVING) {
        return rejectInvalidTransition(fromState, event);
    }
    if (typeof event.saveSeq === "number" && event.saveSeq !== state.saveSeq) {
        return makeResult(false, fromState, event.type, "stale_save_seq");
    }
    const deleted =
        typeof event.deleted === "boolean" ? event.deleted : event.currentRevision === null;
    state.dirtyWhileSaving = false;
    state.inFlightExpectedRevision = null;
    state.observedExternalRevisionDuringSave = null;
    state.error = null;
    state.conflict = {
        currentRevision: event.currentRevision,
        deleted,
        entityId: event.entityId ?? state.entityId,
        expectedRevision: event.expectedRevision ?? state.revision,
        message: event.message ?? defaultConflictMessage(deleted),
        relativePath: event.relativePath ?? state.relativePath,
        revisionConflict: true,
    };
    commitStatus(DOCUMENT_STATES.CONFLICT);
    return makeResult(true, fromState, event.type, null);
}

function handleSaveFailed(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState !== DOCUMENT_STATES.SAVING) {
        return rejectInvalidTransition(fromState, event);
    }
    if (typeof event.saveSeq === "number" && event.saveSeq !== state.saveSeq) {
        return makeResult(false, fromState, event.type, "stale_save_seq");
    }
    state.inFlightExpectedRevision = null;
    state.observedExternalRevisionDuringSave = null;
    state.error = {
        code: event.code ?? null,
        kind: "save",
        message: event.message ?? "Failed to save document.",
    };
    commitStatus(DOCUMENT_STATES.ERROR);
    return makeResult(true, fromState, event.type, null);
}

function handleSaveStarted(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState !== DOCUMENT_STATES.DIRTY && fromState !== DOCUMENT_STATES.ERROR) {
        return rejectInvalidTransition(fromState, event);
    }
    state.saveSeq += 1;
    state.dirtyWhileSaving = false;
    state.error = null;
    state.inFlightExpectedRevision = event.expectedRevision ?? state.revision ?? "";
    state.observedExternalRevisionDuringSave = null;
    commitStatus(DOCUMENT_STATES.SAVING);
    return makeResult(true, fromState, event.type, null);
}

function handleSaveSucceeded(context, event, fromState) {
    const { commitStatus, makeResult, rejectInvalidTransition, state } = context;
    if (fromState !== DOCUMENT_STATES.SAVING) {
        return rejectInvalidTransition(fromState, event);
    }
    if (typeof event.saveSeq === "number" && event.saveSeq !== state.saveSeq) {
        return makeResult(false, fromState, event.type, "stale_save_seq");
    }
    const stillDirty = state.dirtyWhileSaving || Boolean(event.hasPendingLocalEdits);
    const observedExternal = state.observedExternalRevisionDuringSave;
    applySnapshotFields(state, event, stillDirty);
    if (typeof state.revision === "string" && state.revision.length > 0) {
        state.lastSavedRevision = state.revision;
    }
    state.dirtyWhileSaving = false;
    state.error = null;
    state.conflict = null;
    state.inFlightExpectedRevision = null;
    state.observedExternalRevisionDuringSave = null;
    const hasDivergentExternal =
        observedExternal !== null && !isSameKnownRevision(state, observedExternal);
    if (hasDivergentExternal && stillDirty) {
        state.conflict = {
            currentRevision: observedExternal,
            deleted: false,
            entityId: state.entityId,
            expectedRevision: state.revision,
            message: defaultConflictMessage(false),
            relativePath: state.relativePath,
            revisionConflict: false,
        };
        commitStatus(DOCUMENT_STATES.CONFLICT);
        return makeResult(true, fromState, event.type, null);
    }
    commitStatus(stillDirty ? DOCUMENT_STATES.DIRTY : DOCUMENT_STATES.CLEAN);
    return makeResult(
        true,
        fromState,
        event.type,
        null,
        hasDivergentExternal ? observedExternal : null
    );
}

function isSameKnownRevision(state, incomingRevision) {
    if (incomingRevision === null) {
        return false;
    }
    return incomingRevision === state.revision || incomingRevision === state.lastSavedRevision;
}

function resolveEventRevision(event) {
    if (typeof event.revision === "string" && event.revision.length > 0) {
        return event.revision;
    }
    if (typeof event.detail?.revision === "string" && event.detail.revision.length > 0) {
        return event.detail.revision;
    }
    if (typeof event.invalidNom?.revision === "string" && event.invalidNom.revision.length > 0) {
        return event.invalidNom.revision;
    }
    const vaultFileRevision = /** @type {{ revision?: unknown } | null | undefined} */ (
        event.vaultFile
    )?.revision;
    if (typeof vaultFileRevision === "string" && vaultFileRevision.length > 0) {
        return vaultFileRevision;
    }
    return null;
}
