// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Serialized Raw `.nom` (valid and faulty) and plain raw-text file persistence with vault-generation
 * and active-target staleness guards for `app-base`.
 */

import {
    SLOW_DOCS_OP_WARN_MS,
    evictRemoteEntityBlocksCache,
    logDocsDiagnostic,
    measureDurationMs,
    nowPerformanceMs,
} from "./app_docs_runtime.js";
import {
    applyEntityDetailCatalogDelta,
    applyInvalidNomCatalogDelta,
    commitCatalogDeltaUi,
} from "./catalog_store.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile } from "./editor_model.js";
import { parseFallbackDiagnosticFromError } from "./raw_editor.js";
import { resolvePreservedCursorOffset } from "./raw_editor_editing.js";
import {
    syncSiblingPaneAfterEntitySave,
    syncSiblingPaneAfterInvalidNomSave,
    syncSiblingPaneAfterRawTextSave,
} from "./save_entity_lifecycle.js";
import {
    beginDocumentSave,
    clearAutoSaveTimer,
    clearRawValidationTimer,
    getActiveNomRelativePath,
    isPaneMounted,
    isRawDirty,
    recordEntityRevision,
    resolveCommittedEntityFile,
    runSerializedSave,
    setNotice,
    settleDocumentSaveError,
} from "./save_queue.js";
import {
    clearRawError,
    refreshRawMetrics,
    scheduleRawValidation,
    showRawError,
    syncRawEditorVisuals,
} from "./save_raw_visuals.js";
import { computeUtf8ByteLength, extractVaultFileName } from "./workspace_helpers.js";
import { getActiveWindowView } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Persists the open raw text vault file in `paneId` when dirty.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fromAutoSave?: boolean }} [saveOptions] Save invocation metadata.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function saveActiveRawTextFile(runtime, controllers, saveOptions = {}, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return false;
    }
    const { state, transport } = runtime;
    const fromAutoSave = Boolean(saveOptions.fromAutoSave);
    clearAutoSaveTimer(runtime, pane.paneId);
    if (
        pane.activeVaultFile === null ||
        pane.activeVaultFile.kind !== "raw_text" ||
        pane.rawTextEditor === null ||
        typeof transport.saveRawTextFile !== "function"
    ) {
        return false;
    }
    const targetPath = pane.activeVaultFile.relativePath;
    const capturedGeneration = state.vaultGeneration;
    return runSerializedSave(runtime, () =>
        persistRawTextFileSnapshot(
            runtime,
            controllers,
            pane,
            targetPath,
            fromAutoSave,
            capturedGeneration
        )
    );
}

/**
 * Persists the Raw `.nom` editor buffer in `paneId` through the backend (allowing faulty `.nom` saves).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fromAutoSave?: boolean }} [saveOptions] Save invocation metadata.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<boolean>}
 */
export async function saveRawEntity(runtime, controllers, saveOptions = {}, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return false;
    }
    const fromAutoSave = Boolean(saveOptions.fromAutoSave);
    clearAutoSaveTimer(runtime, pane.paneId);
    clearRawValidationTimer(runtime, pane.paneId);
    pane.unsavedRawDialogHandle?.close?.();
    pane.unsavedRawDialogHandle = null;
    const targetRelativePath = getActiveNomRelativePath(pane);
    if (targetRelativePath === null || !pane.viewport) {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    return runSerializedSave(runtime, () =>
        persistRawEntitySnapshot(
            runtime,
            controllers,
            pane,
            targetRelativePath,
            fromAutoSave,
            capturedGeneration
        )
    );
}

/**
 * Applies a persisted faulty `.nom` save outcome to `pane`, keeping Raw mode locked with the error highlighted.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {RawNomSaveInvalidResult} outcome Backend invalid-save outcome payload.
 * @param {string} submittedSource Raw `.nom` text submitted to the backend.
 * @param {boolean} fromAutoSave Whether invoked from debounced autosave or blur.
 * @returns {boolean}
 */
function applyInvalidRawSave(
    runtime,
    controllers,
    pane,
    outcome,
    submittedSource,
    fromAutoSave,
    doc = null,
    activeSaveSeq = 0,
    capturedGeneration = runtime.state.vaultGeneration,
    paneOwnsTarget = true
) {
    const { state } = runtime;
    /** @type {OpenedInvalidNomFile} */
    const invalidPayload = {
        diagnostic: outcome.diagnostic,
        fileName: extractVaultFileName(outcome.relativePath),
        kind: "invalid_nom",
        rawNom: outcome.rawNom,
        relativePath: outcome.relativePath,
        revision: outcome.revision,
        sizeBytes: computeUtf8ByteLength(outcome.rawNom),
        title: outcome.title,
    };
    if (paneOwnsTarget) {
        controllers.renderer.disposeActiveDisplayView(pane.paneId);
    }
    const previousEntityId = pane.activeDetail?.file?.entity?.id ?? null;
    if (previousEntityId !== null) {
        evictRemoteEntityBlocksCache(runtime, previousEntityId);
    }
    const textareaValue = paneOwnsTarget ? (pane.viewport?.rawNomEditor?.value ?? submittedSource) : submittedSource;
    const userTypedDuringSave =
        Boolean(doc?.dirtyWhileSaving) || (paneOwnsTarget && textareaValue !== submittedSource);
    if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
        runtime.documentStore?.rekey(doc, {
            entityId: null,
            kind: "invalid_nom",
            relativePath: outcome.relativePath,
        });
        doc.transition({
            detail: null,
            draftFile: null,
            draftRawNom: userTypedDuringSave
                ? paneOwnsTarget
                    ? textareaValue
                    : doc.state.draftRawNom
                : null,
            entityId: null,
            hasPendingLocalEdits: userTypedDuringSave,
            indexStatus: outcome.stats?.indexStatus ?? "current",
            invalidNom: invalidPayload,
            kind: "invalid_nom",
            lastSavedRawSource: submittedSource,
            layer2Validation: null,
            nomDiagnostic: outcome.diagnostic,
            relativePath: outcome.relativePath,
            revision: outcome.revision,
            rulesetErrors: [],
            saveSeq: activeSaveSeq,
            sourceViewId: paneOwnsTarget ? pane.viewId : null,
            type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
            vaultFile: null,
            vaultGeneration: capturedGeneration,
        });
    } else if (paneOwnsTarget) {
        pane.activeDetail = null;
        pane.activeLayer2Validation = null;
        pane.activeRulesetErrors = [];
        pane.draftFile = null;
        pane.activeInvalidNom = invalidPayload;
        pane.activeNomDiagnostic = outcome.diagnostic;
        pane.lastSavedRawSource = submittedSource;
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
    }
    if (paneOwnsTarget) {
        pane.draftTitle = null;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        pane.rawMode = true;
        const activeView = getActiveWindowView(state.workspace, pane.paneId);
        if (activeView !== null) {
            activeView.entityId = null;
            activeView.vaultFilePath = outcome.relativePath;
            activeView.highlightedBlockId = null;
        }
    }
    commitCatalogDeltaUi(
        runtime,
        controllers,
        applyInvalidNomCatalogDelta(state, outcome.relativePath, invalidPayload.sizeBytes)
    );
    if (paneOwnsTarget && getActiveNomRelativePath(pane) === outcome.relativePath) {
        controllers.renderer.renderActiveWorkspace(pane.paneId, {
            scrollToError: !fromAutoSave,
            syncRawText: false,
        });
        if (pane.viewport && pane.viewport.rawNomEditor.value !== submittedSource) {
            scheduleRawValidation(runtime, controllers, pane.paneId);
        }
        refreshRawMetrics(runtime, pane.paneId);
    }
    syncSiblingPaneAfterInvalidNomSave(runtime, controllers, pane, invalidPayload);
    setNotice(
        runtime,
        controllers,
        `Saved .nom file with errors: ${outcome.diagnostic.message}`,
        "error"
    );
    return true;
}

/**
 * Applies a persisted valid `.nom` save outcome to `pane`, updating formatted source while preserving cursor position.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {EntityDetail} saved Saved canonical entity detail.
 * @param {string} submittedSource Raw `.nom` text submitted to the backend.
 * @param {boolean} fromAutoSave Whether invoked from auto-save path.
 * @param {import("./document_store.js").DocumentInstance | null} [doc] Shared document instance.
 * @param {number} [activeSaveSeq] Save sequence captured at `SAVE_STARTED`.
 * @param {number} [capturedGeneration] Vault generation captured before queuing.
 * @returns {boolean}
 */
function applyValidRawSave(
    runtime,
    controllers,
    pane,
    saved,
    submittedSource,
    fromAutoSave,
    doc = null,
    activeSaveSeq = 0,
    capturedGeneration = runtime.state.vaultGeneration,
    paneOwnsTarget = true,
    beforeRawFile = null
) {
    const { state } = runtime;
    const textarea = paneOwnsTarget ? (pane.viewport?.rawNomEditor ?? null) : null;
    const previousCaret = Number.isFinite(textarea?.selectionStart) ? textarea.selectionStart : 0;
    const previousScrollTop = Number.isFinite(textarea?.scrollTop) ? textarea.scrollTop : 0;
    const previousScrollLeft = Number.isFinite(textarea?.scrollLeft) ? textarea.scrollLeft : 0;
    const userTypedDuringSave =
        Boolean(doc?.dirtyWhileSaving) ||
        (textarea !== null &&
            textarea.value !== submittedSource &&
            textarea.value !== saved.rawNom);

    recordEntityRevision(state, saved);
    if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
        runtime.documentStore?.rekey(doc, {
            entityId: saved.file.entity.id,
            kind: "nom_entity",
            relativePath: saved.relativePath,
        });
        doc.transition({
            detail: saved,
            draftFile: cloneNomFile(saved.file),
            draftRawNom: userTypedDuringSave
                ? textarea !== null
                    ? textarea.value
                    : doc.state.draftRawNom
                : null,
            entityId: saved.file.entity.id,
            hasPendingLocalEdits: userTypedDuringSave,
            indexStatus: saved.indexStatus ?? saved.stats?.indexStatus ?? "current",
            invalidNom: null,
            kind: "nom_entity",
            lastSavedRawSource: saved.rawNom,
            layer2Validation: saved.validation ?? null,
            nomDiagnostic: null,
            relativePath: saved.relativePath,
            revision: saved.revision,
            rulesetErrors: saved.rulesetErrors ?? [],
            saveSeq: activeSaveSeq,
            sourceViewId: paneOwnsTarget ? pane.viewId : null,
            type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
            vaultFile: null,
            vaultGeneration: capturedGeneration,
        });
    } else if (paneOwnsTarget) {
        pane.activeDetail = saved;
        pane.activeInvalidNom = null;
        pane.activeNomDiagnostic = null;
        pane.activeLayer2Validation = saved.validation ?? null;
        pane.activeRulesetErrors = saved.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(saved.file);
        pane.lastSavedRawSource = saved.rawNom;
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
    }
    if (paneOwnsTarget) {
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        const activeView = getActiveWindowView(state.workspace, pane.paneId);
        if (activeView !== null && activeView.vaultFilePath === saved.relativePath) {
            activeView.entityId = saved.file.entity.id;
            activeView.vaultFilePath = null;
            if (activeView.history[activeView.historyIndex] !== saved.file.entity.id) {
                const truncated =
                    activeView.historyIndex >= 0
                        ? activeView.history.slice(0, activeView.historyIndex + 1)
                        : [];
                truncated.push(saved.file.entity.id);
                activeView.history = truncated;
                activeView.historyIndex = truncated.length - 1;
            }
        }
        clearRawError(runtime, pane.paneId);
    }
    commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, saved));

    if (paneOwnsTarget && getActiveNomRelativePath(pane) === saved.relativePath) {
        if (userTypedDuringSave) {
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: false });
            scheduleRawValidation(runtime, controllers, pane.paneId);
        } else {
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
            if (textarea !== null && pane.rawMode) {
                const preservedOffset = resolvePreservedCursorOffset(
                    submittedSource,
                    previousCaret,
                    saved.rawNom
                );
                if (typeof textarea.setSelectionRange === "function") {
                    textarea.setSelectionRange(preservedOffset, preservedOffset);
                }
                textarea.scrollTop = previousScrollTop;
                textarea.scrollLeft = previousScrollLeft;
                refreshRawMetrics(runtime, pane.paneId);
            }
        }
    }

    syncSiblingPaneAfterEntitySave(runtime, controllers, pane, saved);
    if (beforeRawFile !== null && beforeRawFile.entity?.id === saved.file.entity.id) {
        controllers.undo?.recordMutation({
            afterFile: saved.file,
            beforeFile: beforeRawFile,
            entityId: saved.file.entity.id,
            label: "raw .nom edit",
        });
    }
    void controllers.explorer.refreshHistoryDrawer?.(pane.paneId);
    const wasFormatted = saved.rawNom !== submittedSource;
    setNotice(
        runtime,
        controllers,
        wasFormatted ? "Formatted and saved .nom file." : "Saved .nom file.",
        "success"
    );
    void fromAutoSave;
    return true;
}

/**
 * Runs the serialized backend save for a Raw `.nom` source buffer in `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} targetRelativePath Vault-relative `.nom` file path.
 * @param {boolean} fromAutoSave Whether invoked from autosave rather than explicit switch/save.
 * @param {number} capturedGeneration Vault lifecycle generation captured before queuing.
 * @returns {Promise<boolean>}
 */
async function persistRawEntitySnapshot(
    runtime,
    controllers,
    pane,
    targetRelativePath,
    fromAutoSave,
    capturedGeneration
) {
    const { state, transport } = runtime;
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        getActiveNomRelativePath(pane) !== targetRelativePath ||
        !pane.viewport
    ) {
        return false;
    }
    const submittedSource = pane.viewport.rawNomEditor.value;
    if (!isRawDirty(runtime, pane.paneId)) {
        if (pane.activeInvalidNom === null && pane.activeNomDiagnostic === null) {
            clearRawError(runtime, pane.paneId);
        }
        return true;
    }

    const useSaveRawNomFile = typeof transport.saveRawNomFile === "function";
    const targetEntityId = pane.activeDetail?.file.entity.id ?? null;
    if (!useSaveRawNomFile && targetEntityId === null) {
        return false;
    }

    const doc = pane.document ?? runtime.documentStore?.findByPath(targetRelativePath) ?? null;
    const liveCommittedRawFile =
        targetEntityId !== null
            ? (resolveCommittedEntityFile(runtime, pane, targetEntityId, doc) ??
              (pane.activeDetail?.file?.entity?.id === targetEntityId
                  ? pane.activeDetail.file
                  : null))
            : null;
    const beforeRawFile =
        liveCommittedRawFile !== null ? cloneNomFile(liveCommittedRawFile) : null;
    const expectedRevision =
        doc?.revision ?? pane.activeDetail?.revision ?? pane.activeInvalidNom?.revision ?? "";
    const attempt = beginDocumentSave(doc, {
        allowConflictResolve: true,
        draftFields: { draftRawNom: submittedSource },
        expectedRevision,
        sourceViewId: pane.viewId,
        vaultGeneration: capturedGeneration,
    });
    if (!attempt.accepted) {
        return false;
    }
    const activeSaveSeq = attempt.saveSeq;
    const saveStartMs = nowPerformanceMs(runtime);
    const submittedByteLength = computeUtf8ByteLength(submittedSource);
    if (useSaveRawNomFile) {
        try {
            const outcome = await transport.saveRawNomFile(
                targetRelativePath,
                submittedSource,
                expectedRevision
            );
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return false;
            }
            const durationMs = measureDurationMs(runtime, saveStartMs);
            const resolvedEntityId =
                outcome.status === "invalid"
                    ? (targetEntityId ?? "")
                    : (outcome.detail?.file?.entity?.id ?? targetEntityId ?? "");
            logDocsDiagnostic(
                runtime,
                durationMs >= SLOW_DOCS_OP_WARN_MS ? "warn" : "trace",
                "docs.save_raw",
                null,
                {
                    action: "save_raw_file",
                    duration_ms: durationMs,
                    entityId: resolvedEntityId,
                    paneId: pane.paneId,
                    sizeBytes: submittedByteLength,
                    status: outcome.status === "invalid" ? "invalid" : "ok",
                }
            );
            const paneOwnsTarget =
                isPaneMounted(runtime, pane) &&
                getActiveNomRelativePath(pane) === targetRelativePath;
            if (outcome.status === "invalid") {
                return applyInvalidRawSave(
                    runtime,
                    controllers,
                    pane,
                    outcome,
                    submittedSource,
                    fromAutoSave,
                    doc,
                    activeSaveSeq,
                    capturedGeneration,
                    paneOwnsTarget
                );
            }
            return applyValidRawSave(
                runtime,
                controllers,
                pane,
                outcome.detail,
                submittedSource,
                fromAutoSave,
                doc,
                activeSaveSeq,
                capturedGeneration,
                paneOwnsTarget,
                beforeRawFile
            );
        } catch (error) {
            const paneOwnsTarget =
                isPaneMounted(runtime, pane) &&
                getActiveNomRelativePath(pane) === targetRelativePath;
            const settled = settleDocumentSaveError(runtime, controllers, {
                activeSaveSeq,
                capturedGeneration,
                doc,
                entityId: targetEntityId,
                error,
                expectedRevision,
                pane,
                relativePath: targetRelativePath,
            });
            if (settled.message.length > 0) {
                if (paneOwnsTarget) {
                    showRawError(pane, settled.message);
                }
                if (!settled.isConflict) {
                    setNotice(runtime, controllers, settled.message, "error");
                }
            }
            return false;
        }
    }

    try {
        const saved = await transport.saveRawNom(targetEntityId, submittedSource, expectedRevision);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        const durationMs = measureDurationMs(runtime, saveStartMs);
        logDocsDiagnostic(
            runtime,
            durationMs >= SLOW_DOCS_OP_WARN_MS ? "warn" : "trace",
            "docs.save_raw",
            null,
            {
                action: "save_raw_nom",
                duration_ms: durationMs,
                entityId: saved?.file?.entity?.id ?? targetEntityId ?? "",
                paneId: pane.paneId,
                sizeBytes: submittedByteLength,
                status: "ok",
            }
        );
        const paneOwnsTarget =
            isPaneMounted(runtime, pane) &&
            pane.activeDetail?.file.entity.id === targetEntityId;
        return applyValidRawSave(
            runtime,
            controllers,
            pane,
            saved,
            submittedSource,
            fromAutoSave,
            doc,
            activeSaveSeq,
            capturedGeneration,
            paneOwnsTarget,
            beforeRawFile
        );
    } catch (error) {
        const paneOwnsTarget =
            isPaneMounted(runtime, pane) &&
            pane.activeDetail?.file.entity.id === targetEntityId;
        const fallbackDiagnostic = parseFallbackDiagnosticFromError(error, submittedSource);
        const settled = settleDocumentSaveError(runtime, controllers, {
            activeSaveSeq,
            capturedGeneration,
            doc,
            entityId: targetEntityId,
            error,
            expectedRevision,
            messageOverride: fallbackDiagnostic.message,
            pane,
            relativePath: targetRelativePath,
        });
        if (settled.message.length > 0) {
            if (settled.isConflict) {
                if (paneOwnsTarget) {
                    showRawError(pane, settled.message);
                }
            } else {
                if (paneOwnsTarget) {
                    pane.activeNomDiagnostic = fallbackDiagnostic;
                    pane.rawMode = true;
                    syncRawEditorVisuals(runtime, { scrollToError: true }, pane.paneId);
                }
                setNotice(runtime, controllers, fallbackDiagnostic.message, "error");
            }
        }
        return false;
    }
}

/**
 * Runs the serialized backend save for a raw text non-`.nom` vault file in `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} targetPath Vault-relative path of the active raw text file.
 * @param {boolean} fromAutoSave Whether invoked from debounced autosave.
 * @param {number} capturedGeneration Vault lifecycle generation captured before queuing.
 * @returns {Promise<boolean>}
 */
async function persistRawTextFileSnapshot(
    runtime,
    controllers,
    pane,
    targetPath,
    fromAutoSave,
    capturedGeneration
) {
    const { state, transport } = runtime;
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        pane.activeVaultFile === null ||
        pane.activeVaultFile.kind !== "raw_text" ||
        pane.activeVaultFile.relativePath !== targetPath ||
        pane.rawTextEditor === null
    ) {
        return false;
    }
    if (!pane.rawTextEditor.isDirty()) {
        return true;
    }
    const doc = pane.document ?? runtime.documentStore?.findByPath(targetPath) ?? null;
    if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
        return false;
    }
    const baseVaultFile = { ...pane.activeVaultFile };
    const submittedContent = pane.rawTextEditor.getContent();
    const expectedRevision = doc?.revision ?? pane.activeVaultFile.revision ?? "";
    const attempt = beginDocumentSave(doc, {
        allowConflictResolve: false,
        draftFields: { draftRawText: submittedContent },
        expectedRevision,
        sourceViewId: pane.viewId,
        vaultGeneration: capturedGeneration,
    });
    if (!attempt.accepted) {
        return false;
    }
    const activeSaveSeq = attempt.saveSeq;
    try {
        const saved = await transport.saveRawTextFile(
            targetPath,
            submittedContent,
            expectedRevision
        );
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        const paneOwnsTarget =
            isPaneMounted(runtime, pane) &&
            pane.activeVaultFile?.kind === "raw_text" &&
            pane.activeVaultFile.relativePath === targetPath &&
            pane.rawTextEditor !== null;
        const updatedVaultFile = {
            ...(paneOwnsTarget ? pane.activeVaultFile : baseVaultFile),
            content: saved.content,
            revision: saved.revision,
            sizeBytes: saved.sizeBytes,
        };
        const currentContent = paneOwnsTarget ? pane.rawTextEditor.getContent() : submittedContent;
        const userTypedDuringSave =
            Boolean(doc?.dirtyWhileSaving) || (paneOwnsTarget && currentContent !== submittedContent);
        if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
            doc.transition({
                draftRawText: userTypedDuringSave
                    ? paneOwnsTarget
                        ? currentContent
                        : doc.state.draftRawText
                    : null,
                hasPendingLocalEdits: userTypedDuringSave,
                indexStatus: "current",
                kind: "raw_text",
                relativePath: saved.relativePath,
                revision: saved.revision,
                saveSeq: activeSaveSeq,
                sourceViewId: paneOwnsTarget ? pane.viewId : null,
                type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
                vaultFile: updatedVaultFile,
                vaultGeneration: capturedGeneration,
            });
        } else if (paneOwnsTarget) {
            pane.activeVaultFile = updatedVaultFile;
            controllers.reactive.hideExternalChangeBanner(pane.paneId);
        }
        if (paneOwnsTarget) {
            pane.rawTextEditor.markSaved(submittedContent, saved.sizeBytes);
        }
        syncSiblingPaneAfterRawTextSave(runtime, controllers, pane, saved);
        if (paneOwnsTarget) {
            if (typeof controllers.navigation?.syncWindowShellMeta === "function") {
                controllers.navigation.syncWindowShellMeta(pane.paneId);
            } else {
                pane.windowShell?.setDirty?.(Boolean(pane.rawTextEditor?.isDirty()));
            }
            if (userTypedDuringSave || (fromAutoSave && currentContent !== submittedContent)) {
                controllers.save.scheduleAutoSave(pane.paneId);
            }
        }
        setNotice(runtime, controllers, `Saved raw text file ${saved.relativePath}.`, "success");
        return true;
    } catch (error) {
        const settled = settleDocumentSaveError(runtime, controllers, {
            activeSaveSeq,
            capturedGeneration,
            doc,
            entityId: null,
            error,
            expectedRevision,
            pane,
            relativePath: targetPath,
        });
        if (!settled.isConflict && settled.message.length > 0) {
            setNotice(runtime, controllers, settled.message, "error");
        }
        return false;
    }
}
