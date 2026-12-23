// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Serialized Raw `.nom` (valid and faulty) and plain raw-text file persistence with vault-generation
 * and active-target staleness guards for `app-base`.
 */

import { cloneNomFile } from "./editor_model.js";
import { parseFallbackDiagnosticFromError } from "./raw_editor.js";
import { resolvePreservedCursorOffset } from "./raw_editor_editing.js";
import {
    refreshCatalogAndStatsBestEffort,
    syncSiblingPaneAfterEntitySave,
    syncSiblingPaneAfterInvalidNomSave,
    syncSiblingPaneAfterRawTextSave,
} from "./save_entity_lifecycle.js";
import {
    clearAutoSaveTimer,
    clearRawValidationTimer,
    getActiveNomRelativePath,
    isRawDirty,
    isRevisionConflictError,
    recordEntityRevision,
    refreshStatsBar,
    reportRevisionConflict,
    runSerializedSave,
    setNotice,
} from "./save_queue.js";
import {
    clearRawError,
    refreshRawMetrics,
    scheduleRawValidation,
    showRawError,
    syncRawEditorVisuals,
} from "./save_raw_visuals.js";
import { extractVaultFileName, formatErrorMessage } from "./workspace_helpers.js";
import { getActiveTab } from "./workspace_model.js";

const TEXT_ENCODER = new TextEncoder();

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
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
export async function saveActiveRawTextFile(runtime, controllers, saveOptions = {}, paneId) {
    const pane = runtime.getPane(paneId);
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
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
export async function saveRawEntity(runtime, controllers, saveOptions = {}, paneId) {
    const pane = runtime.getPane(paneId);
    const fromAutoSave = Boolean(saveOptions.fromAutoSave);
    clearAutoSaveTimer(runtime, pane.paneId);
    clearRawValidationTimer(runtime, pane.paneId);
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
 * @param {number} capturedGeneration Vault lifecycle generation captured before persistence.
 * @returns {Promise<boolean>}
 */
async function applyInvalidRawSave(
    runtime,
    controllers,
    pane,
    outcome,
    submittedSource,
    fromAutoSave,
    capturedGeneration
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
        sizeBytes: TEXT_ENCODER.encode(outcome.rawNom).length,
        title: outcome.title,
    };
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    pane.activeDetail = null;
    pane.activeLayer2Validation = null;
    pane.activeRulesetErrors = [];
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.activeInvalidNom = invalidPayload;
    pane.activeNomDiagnostic = outcome.diagnostic;
    state.stats = outcome.stats;
    pane.lastSavedRawSource = submittedSource;
    pane.rawMode = true;
    const activeTab = getActiveTab(state.workspace, pane.paneId);
    if (activeTab !== null) {
        activeTab.entityId = null;
        activeTab.vaultFilePath = outcome.relativePath;
        activeTab.highlightedBlockId = null;
    }
    controllers.reactive.hideExternalChangeBanner(pane.paneId);
    await refreshCatalogAndStatsBestEffort(runtime, controllers);
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        return false;
    }
    refreshStatsBar(runtime);
    if (getActiveNomRelativePath(pane) === outcome.relativePath) {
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
 * @param {number} capturedGeneration Vault lifecycle generation captured before persistence.
 * @returns {Promise<boolean>}
 */
async function applyValidRawSave(
    runtime,
    controllers,
    pane,
    saved,
    submittedSource,
    fromAutoSave,
    capturedGeneration
) {
    const { state } = runtime;
    const textarea = pane.viewport?.rawNomEditor ?? null;
    const previousCaret = Number.isFinite(textarea?.selectionStart) ? textarea.selectionStart : 0;
    const previousScrollTop = Number.isFinite(textarea?.scrollTop) ? textarea.scrollTop : 0;
    const previousScrollLeft = Number.isFinite(textarea?.scrollLeft) ? textarea.scrollLeft : 0;

    pane.activeDetail = saved;
    recordEntityRevision(state, saved);
    pane.activeInvalidNom = null;
    pane.activeNomDiagnostic = null;
    pane.activeLayer2Validation = saved.validation ?? null;
    pane.activeRulesetErrors = saved.rulesetErrors ?? [];
    pane.draftFile = cloneNomFile(saved.file);
    state.stats = saved.stats;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.lastSavedRawSource = saved.rawNom;
    const activeTab = getActiveTab(state.workspace, pane.paneId);
    if (activeTab !== null && activeTab.vaultFilePath === saved.relativePath) {
        activeTab.entityId = saved.file.entity.id;
        activeTab.vaultFilePath = null;
        if (activeTab.history[activeTab.historyIndex] !== saved.file.entity.id) {
            const truncated =
                activeTab.historyIndex >= 0
                    ? activeTab.history.slice(0, activeTab.historyIndex + 1)
                    : [];
            truncated.push(saved.file.entity.id);
            activeTab.history = truncated;
            activeTab.historyIndex = truncated.length - 1;
        }
    }
    clearRawError(runtime, pane.paneId);
    controllers.reactive.hideExternalChangeBanner(pane.paneId);
    await refreshCatalogAndStatsBestEffort(runtime, controllers);
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        return false;
    }
    refreshStatsBar(runtime);

    if (getActiveNomRelativePath(pane) === saved.relativePath) {
        const userTypedDuringSave =
            textarea !== null &&
            textarea.value !== submittedSource &&
            textarea.value !== saved.rawNom;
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

    const expectedRevision =
        pane.activeDetail?.revision ?? pane.activeInvalidNom?.revision ?? "";
    if (typeof transport.saveRawNomFile === "function") {
        try {
            const outcome = await transport.saveRawNomFile(
                targetRelativePath,
                submittedSource,
                expectedRevision
            );
            if (
                runtime.disposed ||
                state.vaultGeneration !== capturedGeneration ||
                getActiveNomRelativePath(pane) !== targetRelativePath
            ) {
                return false;
            }
            if (outcome.status === "invalid") {
                return applyInvalidRawSave(
                    runtime,
                    controllers,
                    pane,
                    outcome,
                    submittedSource,
                    fromAutoSave,
                    capturedGeneration
                );
            }
            return applyValidRawSave(
                runtime,
                controllers,
                pane,
                outcome.detail,
                submittedSource,
                fromAutoSave,
                capturedGeneration
            );
        } catch (error) {
            if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
                if (isRevisionConflictError(error)) {
                    const message = reportRevisionConflict(runtime, controllers, pane, error, {
                        entityId: pane.activeDetail?.file.entity.id ?? null,
                        relativePath: targetRelativePath,
                    });
                    showRawError(pane, message);
                } else {
                    const message = formatErrorMessage(error);
                    showRawError(pane, message);
                    setNotice(runtime, controllers, message, "error");
                }
            }
            return false;
        }
    }

    const targetEntityId = pane.activeDetail?.file.entity.id ?? null;
    if (targetEntityId === null) {
        return false;
    }
    try {
        const saved = await transport.saveRawNom(targetEntityId, submittedSource, expectedRevision);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            pane.activeDetail?.file.entity.id !== targetEntityId
        ) {
            return false;
        }
        return applyValidRawSave(
            runtime,
            controllers,
            pane,
            saved,
            submittedSource,
            fromAutoSave,
            capturedGeneration
        );
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            if (isRevisionConflictError(error)) {
                const message = reportRevisionConflict(runtime, controllers, pane, error, {
                    entityId: targetEntityId,
                    relativePath: targetRelativePath,
                });
                showRawError(pane, message);
            } else {
                const fallbackDiagnostic = parseFallbackDiagnosticFromError(error, submittedSource);
                pane.activeNomDiagnostic = fallbackDiagnostic;
                pane.rawMode = true;
                syncRawEditorVisuals(runtime, { scrollToError: true }, pane.paneId);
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
    const submittedContent = pane.rawTextEditor.getContent();
    const expectedRevision = pane.activeVaultFile.revision ?? "";
    try {
        const saved = await transport.saveRawTextFile(
            targetPath,
            submittedContent,
            expectedRevision
        );
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            pane.activeVaultFile?.kind !== "raw_text" ||
            pane.activeVaultFile.relativePath !== targetPath ||
            pane.rawTextEditor === null
        ) {
            return false;
        }
        pane.activeVaultFile = {
            ...pane.activeVaultFile,
            content: saved.content,
            revision: saved.revision,
            sizeBytes: saved.sizeBytes,
        };
        pane.rawTextEditor.markSaved(submittedContent, saved.sizeBytes);
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
        syncSiblingPaneAfterRawTextSave(runtime, controllers, pane, saved);
        if (fromAutoSave && pane.rawTextEditor.getContent() !== submittedContent) {
            controllers.save.scheduleAutoSave(pane.paneId);
        }
        setNotice(runtime, controllers, `Saved raw text file ${saved.relativePath}.`, "success");
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            if (isRevisionConflictError(error)) {
                reportRevisionConflict(runtime, controllers, pane, error, {
                    entityId: null,
                    relativePath: targetPath,
                });
            } else {
                setNotice(runtime, controllers, formatErrorMessage(error), "error");
            }
        }
        return false;
    }
}
