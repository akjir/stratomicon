// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Serialized persistence, autosave scheduling, dirty checks, and status reporting for `app-base`.
 */

import {
    buildRenamedRelativePath,
    cloneDocument,
    documentsEqual,
    extractTitleFromRelativePath,
    parseTagsInput,
    validateDocumentFilenameTitle,
    validateDraftDocument,
} from "./editor_model.js";
import {
    isRawModeLocked,
    jumpToRawDiagnostic,
    parseFallbackDiagnosticFromError,
    scrollRawErrorIntoView,
    syncRawEditorTabSize,
    syncRawErrorHighlight,
    syncRawErrorOverlay,
    syncRawLineNumbers,
} from "./raw_editor.js";
import {
    formatRawNomText,
    normalizeEditorConfig,
    resolvePreservedCursorOffset,
} from "./raw_editor_editing.js";
import {
    computeCursorLineColumn,
    extractVaultFileName,
    formatByteCount,
    formatErrorMessage,
    updateModeButtons,
} from "./workspace_helpers.js";
import { collectAncestorFolders, getActiveTab } from "./workspace_model.js";

const RAW_VALIDATION_DEBOUNCE_MS = 80;
const TEXT_ENCODER = new TextEncoder();

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_model.js").AppBaseSaveController} AppBaseSaveController
 */

/**
 * Creates the save and autosave persistence controller for an active `app-base` workspace instance.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseSaveController}
 */
export function createSaveController(runtime, controllers) {
    return {
        applyEditorConfig: (rawSection) => applyEditorConfig(runtime, rawSection),
        clearAutoSaveTimer: () => clearAutoSaveTimer(runtime),
        clearRawError: () => clearRawError(runtime),
        clearRawValidationTimer: () => clearRawValidationTimer(runtime),
        commitTitleRename: () => commitTitleRename(runtime, controllers),
        ensureActiveChangesSaved: () => ensureActiveChangesSaved(runtime, controllers),
        flushPendingAutoSave: () => flushPendingAutoSave(runtime, controllers),
        formatRawBuffer: () => formatRawBuffer(runtime, controllers),
        getActiveDocumentTitle: () => getActiveDocumentTitle(runtime),
        isRawDirty: () => isRawDirty(runtime),
        isStructuredDirty: () => isStructuredDirty(runtime),
        isTitleDirty: () => isTitleDirty(runtime),
        jumpToRawError: () => jumpToRawError(runtime),
        refreshCatalogAndStats: () => refreshCatalogAndStats(runtime, controllers),
        refreshEditorConfig: () => refreshEditorConfig(runtime),
        refreshRawMetrics: () => refreshRawMetrics(runtime),
        refreshStatsBar: () => refreshStatsBar(runtime),
        revertRawDocument: () => revertRawDocument(runtime, controllers),
        saveActiveRawTextFile: (saveOptions) =>
            saveActiveRawTextFile(runtime, controllers, saveOptions),
        saveRawDocument: (saveOptions) => saveRawDocument(runtime, controllers, saveOptions),
        saveStructuredDocument: (documentPayload, successMessage, undoDocument = null) =>
            saveStructuredDocument(
                runtime,
                controllers,
                documentPayload,
                successMessage,
                undoDocument
            ),
        scheduleAutoSave: () => scheduleAutoSave(runtime, controllers),
        scheduleRawValidation: () => scheduleRawValidation(runtime, controllers),
        setNotice: (message, tone = "info", undoDocument = null) =>
            setNotice(runtime, controllers, message, tone, undoDocument),
        syncRawEditorVisuals: (options = {}) => syncRawEditorVisuals(runtime, options),
        waitForInFlightSave: () => waitForInFlightSave(runtime),
    };
}

/**
 * Applies normalized `section "editor"` options from `config.nom` and refreshes Raw editor visuals.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {Record<string, unknown> | null | undefined} rawSection Raw `editor` config section.
 */
function applyEditorConfig(runtime, rawSection) {
    runtime.state.editorConfig = normalizeEditorConfig(rawSection);
    runtime.editorSettings?.sync();
    syncRawEditorVisuals(runtime);
}

/**
 * Persists the current inline display-mode draft without leaving active inline editing.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function autoSaveInlineDraft(runtime, controllers) {
    const { state } = runtime;
    if (
        state.activeDetail === null ||
        state.draftDocument === null ||
        !state.editMode ||
        state.rawMode ||
        state.inlineTarget === null ||
        state.inlineTarget.kind === "title"
    ) {
        return false;
    }
    if (!isStructuredDirty(runtime)) {
        return true;
    }
    const validation = validateDraftDocument(state.draftDocument);
    if (!validation.valid) {
        return false;
    }
    const targetDocumentId = state.activeDetail.document.id;
    const originInlineTarget = state.inlineTarget;
    const payloadSnapshot = cloneDocument(state.draftDocument);

    return runSerializedSave(runtime, () =>
        persistInlineAutoSave(
            runtime,
            controllers,
            targetDocumentId,
            originInlineTarget,
            payloadSnapshot
        )
    );
}

/**
 * Clears any pending debounced autosave timer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function clearAutoSaveTimer(runtime) {
    if (runtime.state.autoSaveTimerId !== null) {
        clearTimeout(runtime.state.autoSaveTimerId);
        runtime.state.autoSaveTimerId = null;
    }
}

/**
 * Hides and clears the Raw `.nom` syntax error banner and error highlight.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function clearRawError(runtime) {
    runtime.state.activeNomDiagnostic = null;
    const viewport = runtime.elements.viewport;
    if (!viewport) {
        return;
    }
    syncRawErrorOverlay(viewport, null);
    syncRawEditorVisuals(runtime);
}

/**
 * Cancels any pending debounced Raw `.nom` live-validation timer and invalidates in-flight checks.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function clearRawValidationTimer(runtime) {
    if (runtime.state.rawValidationTimerId !== null) {
        clearTimeout(runtime.state.rawValidationTimerId);
        runtime.state.rawValidationTimerId = null;
    }
    runtime.state.rawValidationSeq += 1;
}

/**
 * Renames the active `.nom` document file from the inline title editor while preserving its stable ID.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function commitTitleRename(runtime, controllers) {
    const { state } = runtime;
    if (state.activeDetail === null) {
        return false;
    }
    const rawTitle =
        typeof state.draftTitle === "string"
            ? state.draftTitle
            : getActiveDocumentTitle(runtime);
    const validation = validateDocumentFilenameTitle(rawTitle);
    if (!validation.valid) {
        setNotice(runtime, controllers, validation.message, "error");
        return false;
    }
    const nextRelativePath = buildRenamedRelativePath(
        state.activeDetail.relativePath,
        validation.trimmed
    );
    if (nextRelativePath === state.activeDetail.relativePath) {
        state.inlineTarget = null;
        state.draftTitle = null;
        state.inlineOriginDocument = null;
        state.inlineAutoSaved = false;
        controllers.renderer.renderActiveWorkspace();
        return true;
    }
    const targetDocumentId = state.activeDetail.document.id;
    return runSerializedSave(runtime, () =>
        persistTitleRename(runtime, controllers, targetDocumentId, nextRelativePath)
    );
}

/**
 * Flushes any active unsaved edits before switching documents, tabs, or view modes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function ensureActiveChangesSaved(runtime, controllers) {
    const { elements, state } = runtime;
    clearAutoSaveTimer(runtime);
    if (state.inFlightSavePromise !== null) {
        await waitForInFlightSave(runtime);
    }
    if (state.activeVaultFile !== null) {
        if (state.activeVaultFile.kind === "raw_text" && state.rawTextEditor?.isDirty()) {
            return saveActiveRawTextFile(runtime, controllers, { fromAutoSave: false });
        }
        return true;
    }
    if (
        (state.activeDetail === null && state.activeInvalidNom === null) ||
        !state.editMode
    ) {
        return true;
    }
    if (state.rawMode) {
        return ensureRawChangesSaved(runtime, controllers);
    }
    if (state.activeDetail === null) {
        return true;
    }
    if (state.inlineTarget?.kind === "title") {
        if (!isTitleDirty(runtime)) {
            state.inlineTarget = null;
            state.draftTitle = null;
            return true;
        }
        return controllers.inline.commitInlineEdit();
    }
    if (state.inlineTarget?.kind === "tags") {
        const rawTags =
            elements.viewport?.displayTagsSlot?.querySelector?.(".inline-tag-input")?.value ?? "";
        await controllers.inline.commitInlineTags(rawTags, true);
        return true;
    }
    if (!isStructuredDirty(runtime)) {
        return true;
    }
    const saved = await controllers.inline.commitInlineEdit();
    if (!saved) {
        setNotice(runtime, controllers, "Fix validation errors before switching documents.", "error");
    }
    return saved;
}

/**
 * Guards leaving a dirty Raw Edit buffer without auto-saving so changes only persist via Save.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function ensureRawChangesSaved(runtime, controllers) {
    if (!isRawDirty(runtime)) {
        return true;
    }
    setNotice(
        runtime,
        controllers,
        "Unsaved raw .nom changes. Press Save or Revert before leaving.",
        "error"
    );
    return false;
}

/**
 * Formats and indents the active Raw `.nom` editor buffer in place using the configured tab width.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {boolean}
 */
function formatRawBuffer(runtime, controllers) {
    const { elements, state } = runtime;
    const viewport = elements.viewport;
    if (
        !viewport ||
        !state.editMode ||
        !state.rawMode ||
        (state.activeDetail === null && state.activeInvalidNom === null)
    ) {
        return false;
    }
    const textarea = viewport.rawNomEditor;
    const currentText = textarea.value ?? "";
    const tabWidth = state.editorConfig.tabWidth;
    const formatted = formatRawNomText(currentText, tabWidth);
    if (formatted === currentText) {
        setNotice(runtime, controllers, "Raw .nom source is already formatted.", "info");
        return false;
    }
    const previousCaret = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const previousScrollTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    const previousScrollLeft = Number.isFinite(textarea.scrollLeft) ? textarea.scrollLeft : 0;
    const preservedOffset = resolvePreservedCursorOffset(currentText, previousCaret, formatted);
    textarea.value = formatted;
    if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(preservedOffset, preservedOffset);
    }
    textarea.scrollTop = previousScrollTop;
    textarea.scrollLeft = previousScrollLeft;
    refreshRawMetrics(runtime);
    syncRawEditorVisuals(runtime);
    scheduleRawValidation(runtime, controllers);
    setNotice(
        runtime,
        controllers,
        `Formatted raw .nom source (${tabWidth}-space indent). Press Save to persist.`,
        "info"
    );
    return true;
}

/**
 * Immediately runs any scheduled autosave appropriate for the currently active pane.
 * Skips Raw `.nom` Edit mode, which persists strictly through explicit Save actions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function flushPendingAutoSave(runtime, controllers) {
    const { elements, state } = runtime;
    clearAutoSaveTimer(runtime);
    if (state.activeVaultFile?.kind === "raw_text") {
        if (state.rawTextEditor?.isDirty()) {
            await saveActiveRawTextFile(runtime, controllers, { fromAutoSave: true });
        }
        return;
    }
    if (
        (state.activeDetail === null && state.activeInvalidNom === null) ||
        !state.editMode ||
        state.rawMode
    ) {
        return;
    }
    if (state.activeDetail === null) {
        return;
    }
    if (state.inlineTarget === null) {
        return;
    }
    if (state.inlineTarget.kind === "title") {
        return;
    }
    if (state.inlineTarget.kind === "tags") {
        const rawTags =
            elements.viewport?.displayTagsSlot?.querySelector?.(".inline-tag-input")?.value ?? "";
        if (parseTagsInput(rawTags).length > 0) {
            await controllers.inline.commitInlineTags(rawTags, true);
        }
        return;
    }
    await autoSaveInlineDraft(runtime, controllers);
}

/**
 * Returns the resolved filename-stem title for the currently active `.nom` document.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {string}
 */
function getActiveDocumentTitle(runtime) {
    const detail = runtime.state.activeDetail;
    if (detail === null) {
        return "";
    }
    if (typeof detail.title === "string" && detail.title.length > 0) {
        return detail.title;
    }
    return extractTitleFromRelativePath(detail.relativePath);
}

/**
 * Returns the relative vault path of the currently active valid or invalid `.nom` file.
 * @param {import("./workspace_model.js").AppBaseState} state Shared workspace state.
 * @returns {string | null}
 */
function getActiveNomRelativePath(state) {
    return state.activeDetail?.relativePath ?? state.activeInvalidNom?.relativePath ?? null;
}

/**
 * Returns true when the Raw `.nom` editor contains text differing from the last saved source.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {boolean}
 */
function isRawDirty(runtime) {
    return (
        (runtime.state.activeDetail !== null || runtime.state.activeInvalidNom !== null) &&
        runtime.elements.viewport !== null &&
        runtime.elements.viewport.rawNomEditor.value !== runtime.state.lastSavedRawSource
    );
}

/**
 * Returns true when the active structured draft differs from the persisted document snapshot.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {boolean}
 */
function isStructuredDirty(runtime) {
    return (
        runtime.state.activeDetail !== null &&
        runtime.state.draftDocument !== null &&
        !documentsEqual(runtime.state.draftDocument, runtime.state.activeDetail.document)
    );
}

/**
 * Returns true when the inline document title input differs from the active document title.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {boolean}
 */
function isTitleDirty(runtime) {
    return (
        runtime.state.activeDetail !== null &&
        runtime.state.inlineTarget?.kind === "title" &&
        typeof runtime.state.draftTitle === "string" &&
        runtime.state.draftTitle.trim() !== getActiveDocumentTitle(runtime)
    );
}

/**
 * Runs the serialized backend save for an inline display-mode autosave snapshot.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetDocumentId Document ID captured before queuing.
 * @param {AppBaseInlineTarget} originInlineTarget Inline edit target captured before queuing.
 * @param {NomDocument} payloadSnapshot Cloned document payload to persist.
 * @returns {Promise<boolean>}
 */
async function persistInlineAutoSave(
    runtime,
    controllers,
    targetDocumentId,
    originInlineTarget,
    payloadSnapshot
) {
    const { elements, state, transport } = runtime;
    if (
        state.activeDetail?.document?.id !== targetDocumentId ||
        !state.editMode ||
        state.rawMode ||
        state.inlineTarget !== originInlineTarget
    ) {
        return false;
    }
    try {
        const saved = await transport.saveDocument(payloadSnapshot);
        if (state.activeDetail?.document?.id !== targetDocumentId) {
            return false;
        }
        state.activeDetail = saved;
        state.stats = saved.stats;
        state.lastSavedRawSource = saved.rawNom;
        if (elements.viewport) {
            elements.viewport.rawNomEditor.value = saved.rawNom;
        }
        if (state.inlineTarget === originInlineTarget) {
            state.inlineAutoSaved = true;
        }
        await refreshCatalogAndStats(runtime, controllers);
        refreshStatsBar(runtime);
        controllers.explorer.syncRightPanelViews();
        if (state.inlineTarget === originInlineTarget && isStructuredDirty(runtime)) {
            scheduleAutoSave(runtime, controllers);
        }
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Applies a persisted faulty `.nom` save outcome, keeping Raw mode locked with the error highlighted.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {RawNomSaveInvalidResult} outcome Backend invalid-save outcome payload.
 * @param {string} submittedSource Raw `.nom` text submitted to the backend.
 * @param {boolean} fromAutoSave Whether invoked from debounced autosave or blur.
 * @returns {Promise<boolean>}
 */
async function applyInvalidRawSave(runtime, controllers, outcome, submittedSource, fromAutoSave) {
    const { elements, state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    state.activeDetail = null;
    state.draftDocument = null;
    state.draftTitle = null;
    state.inlineTarget = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;
    state.activeInvalidNom = {
        diagnostic: outcome.diagnostic,
        fileName: extractVaultFileName(outcome.relativePath),
        kind: "invalid_nom",
        rawNom: outcome.rawNom,
        relativePath: outcome.relativePath,
        sizeBytes: TEXT_ENCODER.encode(outcome.rawNom).length,
        title: outcome.title,
    };
    state.activeNomDiagnostic = outcome.diagnostic;
    state.stats = outcome.stats;
    state.lastSavedRawSource = submittedSource;
    state.rawMode = true;
    const activeTab = getActiveTab(state.workspace);
    if (activeTab !== null) {
        activeTab.documentId = null;
        activeTab.vaultFilePath = outcome.relativePath;
        activeTab.highlightedBlockId = null;
    }
    controllers.reactive.hideExternalChangeBanner();
    await refreshCatalogAndStats(runtime, controllers);
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return false;
    }
    refreshStatsBar(runtime);
    controllers.renderer.renderActiveWorkspace({
        scrollToError: !fromAutoSave,
        syncRawText: false,
    });
    if (elements.viewport && elements.viewport.rawNomEditor.value !== submittedSource) {
        scheduleRawValidation(runtime, controllers);
    }
    refreshRawMetrics(runtime);
    setNotice(
        runtime,
        controllers,
        `Saved .nom file with errors: ${outcome.diagnostic.message}`,
        "error"
    );
    return true;
}

/**
 * Applies a persisted valid `.nom` save outcome, updating formatted source while preserving cursor position.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {DocumentDetail} saved Saved canonical document detail.
 * @param {string} submittedSource Raw `.nom` text submitted to the backend.
 * @param {boolean} fromAutoSave Whether invoked from legacy auto-save path.
 * @returns {Promise<boolean>}
 */
async function applyValidRawSave(runtime, controllers, saved, submittedSource, fromAutoSave) {
    const { elements, state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    const textarea = elements.viewport?.rawNomEditor ?? null;
    const previousCaret = Number.isFinite(textarea?.selectionStart) ? textarea.selectionStart : 0;
    const previousScrollTop = Number.isFinite(textarea?.scrollTop) ? textarea.scrollTop : 0;
    const previousScrollLeft = Number.isFinite(textarea?.scrollLeft) ? textarea.scrollLeft : 0;

    state.activeDetail = saved;
    state.activeInvalidNom = null;
    state.activeNomDiagnostic = null;
    state.draftDocument = cloneDocument(saved.document);
    state.stats = saved.stats;
    state.inlineTarget = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;
    state.lastSavedRawSource = saved.rawNom;
    const activeTab = getActiveTab(state.workspace);
    if (activeTab !== null && activeTab.vaultFilePath === saved.relativePath) {
        activeTab.documentId = saved.document.id;
        activeTab.vaultFilePath = null;
        if (activeTab.history[activeTab.historyIndex] !== saved.document.id) {
            const truncated =
                activeTab.historyIndex >= 0
                    ? activeTab.history.slice(0, activeTab.historyIndex + 1)
                    : [];
            truncated.push(saved.document.id);
            activeTab.history = truncated;
            activeTab.historyIndex = truncated.length - 1;
        }
    }
    clearRawError(runtime);
    controllers.reactive.hideExternalChangeBanner();
    await refreshCatalogAndStats(runtime, controllers);
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return false;
    }
    refreshStatsBar(runtime);

    const userTypedDuringSave =
        textarea !== null && textarea.value !== submittedSource && textarea.value !== saved.rawNom;
    if (userTypedDuringSave) {
        controllers.renderer.renderActiveWorkspace({ syncRawText: false });
        scheduleRawValidation(runtime, controllers);
    } else {
        controllers.renderer.renderActiveWorkspace({ syncRawText: true });
        if (textarea !== null && state.rawMode) {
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
            refreshRawMetrics(runtime);
        }
    }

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
 * Runs the serialized backend save for a Raw `.nom` source buffer (allowing faulty `.nom` saves).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetRelativePath Vault-relative `.nom` file path.
 * @param {boolean} fromAutoSave Whether invoked from autosave rather than explicit switch/save.
 * @returns {Promise<boolean>}
 */
async function persistRawDocumentSnapshot(runtime, controllers, targetRelativePath, fromAutoSave) {
    const { elements, state, transport } = runtime;
    if (getActiveNomRelativePath(state) !== targetRelativePath || !elements.viewport) {
        return false;
    }
    const submittedSource = elements.viewport.rawNomEditor.value;
    if (!isRawDirty(runtime)) {
        if (state.activeInvalidNom === null && state.activeNomDiagnostic === null) {
            clearRawError(runtime);
        }
        return true;
    }

    if (typeof transport.saveRawNomFile === "function") {
        try {
            const outcome = await transport.saveRawNomFile(targetRelativePath, submittedSource);
            if (runtime.disposed || getActiveNomRelativePath(state) !== targetRelativePath) {
                return false;
            }
            if (outcome.status === "invalid") {
                return applyInvalidRawSave(
                    runtime,
                    controllers,
                    outcome,
                    submittedSource,
                    fromAutoSave
                );
            }
            return applyValidRawSave(
                runtime,
                controllers,
                outcome.detail,
                submittedSource,
                fromAutoSave
            );
        } catch (error) {
            const message = formatErrorMessage(error);
            showRawError(runtime, message);
            setNotice(runtime, controllers, message, "error");
            return false;
        }
    }

    const targetDocumentId = state.activeDetail?.document?.id ?? null;
    if (targetDocumentId === null) {
        return false;
    }
    try {
        const saved = await transport.saveRawNom(targetDocumentId, submittedSource);
        if (runtime.disposed || state.activeDetail?.document?.id !== targetDocumentId) {
            return false;
        }
        return applyValidRawSave(runtime, controllers, saved, submittedSource, fromAutoSave);
    } catch (error) {
        const fallbackDiagnostic = parseFallbackDiagnosticFromError(error, submittedSource);
        state.activeNomDiagnostic = fallbackDiagnostic;
        state.rawMode = true;
        syncRawEditorVisuals(runtime, { scrollToError: true });
        setNotice(runtime, controllers, fallbackDiagnostic.message, "error");
        return false;
    }
}

/**
 * Runs the serialized backend save for a raw text non-`.nom` vault file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetPath Vault-relative path of the active raw text file.
 * @param {boolean} fromAutoSave Whether invoked from debounced autosave.
 * @returns {Promise<boolean>}
 */
async function persistRawTextFileSnapshot(runtime, controllers, targetPath, fromAutoSave) {
    const { state, transport } = runtime;
    if (
        state.activeVaultFile === null ||
        state.activeVaultFile.kind !== "raw_text" ||
        state.activeVaultFile.relativePath !== targetPath ||
        state.rawTextEditor === null
    ) {
        return false;
    }
    if (!state.rawTextEditor.isDirty()) {
        return true;
    }
    const submittedContent = state.rawTextEditor.getContent();
    try {
        const saved = await transport.saveRawTextFile(targetPath, submittedContent);
        if (state.activeVaultFile?.relativePath !== targetPath) {
            return false;
        }
        state.activeVaultFile = {
            ...state.activeVaultFile,
            content: saved.content,
            sizeBytes: saved.sizeBytes,
        };
        state.rawTextEditor.markSaved(submittedContent, saved.sizeBytes);
        if (fromAutoSave && state.rawTextEditor.getContent() !== submittedContent) {
            scheduleAutoSave(runtime, controllers);
        }
        setNotice(runtime, controllers, `Saved raw text file ${saved.relativePath}.`, "success");
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Runs the serialized backend save for a structured `.nom` document mutation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomDocument} payloadSnapshot Cloned document payload.
 * @param {string} successMessage Notice shown on success.
 * @param {NomDocument | null} undoDocument Optional pre-mutation document snapshot for undo.
 * @returns {Promise<boolean>}
 */
async function persistStructuredSnapshot(
    runtime,
    controllers,
    payloadSnapshot,
    successMessage,
    undoDocument
) {
    const { state, transport } = runtime;
    try {
        const saved = await transport.saveDocument(payloadSnapshot);
        state.activeDetail = saved;
        state.draftDocument = cloneDocument(saved.document);
        state.draftTitle = null;
        state.stats = saved.stats;
        state.inlineTarget = null;
        state.inlineOriginDocument = null;
        state.inlineAutoSaved = false;
        controllers.reactive.hideExternalChangeBanner();
        await refreshCatalogAndStats(runtime, controllers);
        refreshStatsBar(runtime);
        controllers.renderer.renderActiveWorkspace({ syncRawText: true });
        setNotice(runtime, controllers, successMessage, "success", undoDocument);
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Runs the serialized backend move for an inline filename-stem title rename.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetDocumentId Active document ID.
 * @param {string} nextRelativePath Target vault-relative `.nom` path.
 * @returns {Promise<boolean>}
 */
async function persistTitleRename(runtime, controllers, targetDocumentId, nextRelativePath) {
    const { state, transport } = runtime;
    if (state.activeDetail?.document?.id !== targetDocumentId) {
        return false;
    }
    try {
        const moved = await transport.moveDocument(targetDocumentId, nextRelativePath);
        if (state.activeDetail?.document?.id !== targetDocumentId) {
            return false;
        }
        state.activeDetail = moved;
        state.draftDocument = cloneDocument(moved.document);
        state.draftTitle = null;
        state.stats = moved.stats;
        state.inlineTarget = null;
        state.inlineOriginDocument = null;
        state.inlineAutoSaved = false;
        controllers.reactive.hideExternalChangeBanner();
        for (const folderPath of collectAncestorFolders(moved.relativePath)) {
            state.collapsedFolders.delete(folderPath);
        }
        await refreshCatalogAndStats(runtime, controllers);
        refreshStatsBar(runtime);
        controllers.renderer.renderActiveWorkspace({ syncRawText: true });
        setNotice(
            runtime,
            controllers,
            `Renamed file to ${moved.relativePath}. Stable ID ${moved.document.id} and all interlinks preserved.`,
            "success"
        );
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Reloads document, folder, and file catalogs from the backend and refreshes explorer and tab chrome.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function refreshCatalogAndStats(runtime, controllers) {
    const { shell, state, transport } = runtime;
    state.allDocuments = await transport.listDocuments({});
    if (typeof transport.listFolders === "function") {
        state.vaultFolders = await transport.listFolders();
    }
    if (typeof transport.listVaultFiles === "function") {
        state.vaultFiles = await transport.listVaultFiles();
    }
    controllers.explorer.rebuildLookupAndSelectors();
    if (shell.getActivePanelViewId("left") === "search") {
        await controllers.explorer.applySearchAndFilter();
    }
    controllers.navigation.pushTabsToShell();
}

/**
 * Loads `section "editor"` from `config.nom` via plugin config API or transport and applies it.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {Promise<void>}
 */
async function refreshEditorConfig(runtime) {
    let section = null;
    let hasSource = false;
    try {
        if (typeof runtime.configApi?.get === "function") {
            hasSource = true;
            const fetched = await runtime.configApi.get({ kind: "module", name: "editor" });
            if (fetched && typeof fetched === "object") {
                section = /** @type {Record<string, unknown>} */ (fetched);
            }
        }
    } catch {
        return;
    }
    if (!hasSource || runtime.disposed) {
        return;
    }
    applyEditorConfig(runtime, section);
}

/**
 * Focuses the Raw `.nom` textarea and selects the current diagnostic range, if any.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {boolean}
 */
function jumpToRawError(runtime) {
    const jumped = jumpToRawDiagnostic(runtime.elements.viewport, runtime.state.activeNomDiagnostic);
    if (jumped) {
        refreshRawMetrics(runtime);
    }
    return jumped;
}

/**
 * Updates the cursor line/column, selection count, byte count, and active line gutter highlight.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function refreshRawMetrics(runtime) {
    const { documentObject, elements, state } = runtime;
    const viewport = elements.viewport;
    if (!viewport) {
        return;
    }
    const textarea = viewport.rawNomEditor;
    const text = textarea.value ?? "";
    const cursorOffset = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const selectionEnd = Number.isFinite(textarea.selectionEnd) ? textarea.selectionEnd : cursorOffset;
    const selectedLength = Math.max(0, selectionEnd - cursorOffset);
    const position = computeCursorLineColumn(text, cursorOffset);
    viewport.rawCursorPosition.textContent =
        selectedLength > 0
            ? `Line ${position.line}, Col ${position.column} (${selectedLength} sel)`
            : `Line ${position.line}, Col ${position.column}`;
    viewport.rawByteCount.textContent = formatByteCount(text);
    syncRawLineNumbers(
        documentObject,
        viewport,
        text,
        state.activeNomDiagnostic,
        state.rawLineNumbersCache,
        position.line
    );
}

/**
 * Discards unsaved Raw `.nom` edits, restoring `lastSavedRawSource` and its saved diagnostic state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {boolean}
 */
function revertRawDocument(runtime, controllers) {
    const { elements, state } = runtime;
    const viewport = elements.viewport;
    if (
        !viewport ||
        !state.editMode ||
        !state.rawMode ||
        (state.activeDetail === null && state.activeInvalidNom === null) ||
        !isRawDirty(runtime)
    ) {
        return false;
    }
    clearRawValidationTimer(runtime);
    const textarea = viewport.rawNomEditor;
    const previousText = textarea.value ?? "";
    const previousCaret = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const restoredText = state.lastSavedRawSource;
    const preservedOffset = resolvePreservedCursorOffset(previousText, previousCaret, restoredText);
    textarea.value = restoredText;
    if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(preservedOffset, preservedOffset);
    }
    state.activeNomDiagnostic = state.activeInvalidNom?.diagnostic ?? null;
    refreshRawMetrics(runtime);
    syncRawEditorVisuals(runtime, { scrollToError: state.activeNomDiagnostic !== null });
    setNotice(runtime, controllers, "Reverted unsaved raw .nom changes.", "info");
    return true;
}

/**
 * Updates the Status Bar vault summary text from the latest index statistics.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function refreshStatsBar(runtime) {
    const statsNode = runtime.elements.statsNode;
    if (!statsNode) {
        return;
    }
    const stats = runtime.state.stats;
    if (stats === null) {
        statsNode.textContent = "Index not loaded";
        return;
    }
    const brokenSuffix = stats.brokenLinkCount > 0 ? ` · ${stats.brokenLinkCount} broken` : "";
    statsNode.textContent =
        `${stats.documentCount} docs · ${stats.blockCount} blocks · ` +
        `${stats.linkCount} links${brokenSuffix}`;
}

/**
 * Serializes persistence tasks so only one backend write executes at a time.
 * @template T
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {() => Promise<T>} saveTask Asynchronous save work function.
 * @returns {Promise<T>}
 */
async function runSerializedSave(runtime, saveTask) {
    await waitForInFlightSave(runtime);
    const savePromise = Promise.resolve().then(saveTask);
    runtime.state.inFlightSavePromise = savePromise;
    try {
        return await savePromise;
    } finally {
        if (runtime.state.inFlightSavePromise === savePromise) {
            runtime.state.inFlightSavePromise = null;
        }
    }
}

/**
 * Persists the currently open raw text vault file when dirty.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fromAutoSave?: boolean }} saveOptions Save invocation metadata.
 * @returns {Promise<boolean>}
 */
async function saveActiveRawTextFile(runtime, controllers, saveOptions = {}) {
    const { state, transport } = runtime;
    const fromAutoSave = Boolean(saveOptions.fromAutoSave);
    clearAutoSaveTimer(runtime);
    if (
        state.activeVaultFile === null ||
        state.activeVaultFile.kind !== "raw_text" ||
        state.rawTextEditor === null ||
        typeof transport.saveRawTextFile !== "function"
    ) {
        return false;
    }
    const targetPath = state.activeVaultFile.relativePath;
    return runSerializedSave(runtime, () =>
        persistRawTextFileSnapshot(runtime, controllers, targetPath, fromAutoSave)
    );
}

/**
 * Runs one debounced live validation call against `stratomicon-core` without touching disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {number} requestSeq Monotonic sequence token guarding against stale responses.
 * @returns {Promise<void>}
 */
async function runLiveRawValidation(runtime, requestSeq) {
    const { elements, state, transport } = runtime;
    const viewport = elements.viewport;
    if (
        runtime.disposed ||
        state.rawValidationSeq !== requestSeq ||
        !state.rawMode ||
        !viewport ||
        typeof transport.validateRawNom !== "function"
    ) {
        return;
    }
    const targetPath = getActiveNomRelativePath(state);
    if (targetPath === null) {
        return;
    }
    const submittedText = viewport.rawNomEditor.value ?? "";
    const expectedGeneration = state.vaultGeneration;
    try {
        const validation = await transport.validateRawNom(submittedText, targetPath);
        if (
            runtime.disposed ||
            state.vaultGeneration !== expectedGeneration ||
            state.rawValidationSeq !== requestSeq ||
            getActiveNomRelativePath(state) !== targetPath ||
            !elements.viewport ||
            elements.viewport.rawNomEditor.value !== submittedText
        ) {
            return;
        }
        state.activeNomDiagnostic = validation.valid ? null : validation.diagnostic;
        if (state.activeNomDiagnostic !== null) {
            state.rawMode = true;
        }
        syncRawEditorVisuals(runtime, { scrollToError: false });
    } catch {
        // Ignore transient validation errors; saving performs authoritative persistence and diagnostics.
    }
}

/**
 * Persists the active Raw `.nom` editor buffer through the backend (allowing faulty `.nom` saves).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fromAutoSave?: boolean }} saveOptions Save invocation metadata.
 * @returns {Promise<boolean>}
 */
async function saveRawDocument(runtime, controllers, saveOptions = {}) {
    const fromAutoSave = Boolean(saveOptions.fromAutoSave);
    clearAutoSaveTimer(runtime);
    clearRawValidationTimer(runtime);
    const targetRelativePath = getActiveNomRelativePath(runtime.state);
    if (targetRelativePath === null || !runtime.elements.viewport) {
        return false;
    }
    return runSerializedSave(runtime, () =>
        persistRawDocumentSnapshot(runtime, controllers, targetRelativePath, fromAutoSave)
    );
}

/**
 * Validates and persists a structured `.nom` document update with optional undo support.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomDocument} documentPayload Structured `.nom` document object.
 * @param {string} successMessage Notice displayed upon successful save.
 * @param {NomDocument | null} undoDocument Optional snapshot used for an Undo action.
 * @returns {Promise<boolean>}
 */
async function saveStructuredDocument(
    runtime,
    controllers,
    documentPayload,
    successMessage,
    undoDocument = null
) {
    clearAutoSaveTimer(runtime);
    const validation = validateDraftDocument(documentPayload);
    if (!validation.valid) {
        setNotice(runtime, controllers, validation.errors[0].message, "error");
        return false;
    }
    const payloadSnapshot = cloneDocument(documentPayload);
    return runSerializedSave(runtime, () =>
        persistStructuredSnapshot(
            runtime,
            controllers,
            payloadSnapshot,
            successMessage,
            undoDocument
        )
    );
}

/**
 * Schedules a debounced autosave flush after editing activity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function scheduleAutoSave(runtime, controllers) {
    clearAutoSaveTimer(runtime);
    runtime.state.autoSaveTimerId = setTimeout(() => {
        runtime.state.autoSaveTimerId = null;
        void flushPendingAutoSave(runtime, controllers);
    }, runtime.autoSaveDebounceMs);
}

/**
 * Schedules a fast debounced live validation check for the active Raw `.nom` editor buffer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function scheduleRawValidation(runtime, controllers) {
    clearRawValidationTimer(runtime);
    if (
        typeof runtime.transport.validateRawNom !== "function" ||
        !runtime.elements.viewport ||
        getActiveNomRelativePath(runtime.state) === null
    ) {
        return;
    }
    const requestSeq = runtime.state.rawValidationSeq;
    runtime.state.rawValidationTimerId = setTimeout(() => {
        runtime.state.rawValidationTimerId = null;
        void runLiveRawValidation(runtime, requestSeq);
    }, RAW_VALIDATION_DEBOUNCE_MS);
    void controllers;
}

/**
 * Publishes a status bar notice with an optional undo callback for block removals.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} message User-facing status message.
 * @param {string} tone Notice tone (`info`, `success`, `error`).
 * @param {NomDocument | null} undoDocument Optional pre-mutation document snapshot.
 */
function setNotice(runtime, controllers, message, tone = "info", undoDocument = null) {
    const undoCallback =
        undoDocument !== null
            ? () => {
                  const restored = cloneDocument(undoDocument);
                  void saveStructuredDocument(
                      runtime,
                      controllers,
                      restored,
                      "Restored removed block."
                  );
              }
            : null;
    runtime.shell.setStatus(message, tone, undoCallback);
}

/**
 * Displays a syntax or validation error banner in the Raw `.nom` view.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} message Error text to show.
 */
function showRawError(runtime, message) {
    const viewport = runtime.elements.viewport;
    if (!viewport) {
        return;
    }
    syncRawErrorOverlay(viewport, null, message);
}

/**
 * Synchronizes line numbers, error highlights, zero-shift error overlay, toolbar state, and Raw lock state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {{ scrollToError?: boolean }} [options] Optional scroll behavior.
 */
function syncRawEditorVisuals(runtime, options = {}) {
    const { documentObject, elements, state } = runtime;
    const viewport = elements.viewport;
    if (!viewport) {
        return;
    }
    const text = viewport.rawNomEditor.value ?? "";
    const diagnostic = state.activeNomDiagnostic;
    const dirty = isRawDirty(runtime);
    const cursorOffset = Number.isFinite(viewport.rawNomEditor.selectionStart)
        ? viewport.rawNomEditor.selectionStart
        : 0;
    const activeLine = computeCursorLineColumn(text, cursorOffset).line;

    syncRawEditorTabSize(viewport, state.editorConfig.tabWidth);
    syncRawErrorOverlay(viewport, diagnostic);
    syncRawLineNumbers(
        documentObject,
        viewport,
        text,
        diagnostic,
        state.rawLineNumbersCache,
        activeLine
    );
    syncRawErrorHighlight(documentObject, viewport, text, diagnostic);

    const rawLocked = isRawModeLocked(state, dirty);
    updateModeButtons(viewport, state.editMode, state.rawMode, rawLocked);
    syncRawToolbarControls(viewport, state, dirty, rawLocked);

    if (options.scrollToError && diagnostic !== null) {
        scrollRawErrorIntoView(viewport, diagnostic);
    }
}

/**
 * Updates Raw Edit Save/Format/Revert buttons, dirty pill, indent chip, and in-frame status hint.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {import("./workspace_model.js").AppBaseState} state Shared workspace state.
 * @param {boolean} dirty Whether the raw buffer differs from `lastSavedRawSource`.
 * @param {boolean} rawLocked Whether Raw mode is locked by an active error.
 */
function syncRawToolbarControls(viewport, state, dirty, rawLocked) {
    const readOnly = !state.editMode;
    const { autoFormat, tabWidth } = state.editorConfig;

    if (viewport.rawEditActions) {
        viewport.rawEditActions.hidden = readOnly;
    }
    if (viewport.rawReadOnlyBadge) {
        viewport.rawReadOnlyBadge.hidden = !readOnly;
    }
    if (viewport.rawSaveButton) {
        viewport.rawSaveButton.disabled = readOnly || !dirty;
        viewport.rawSaveButton.className =
            !readOnly && dirty
                ? "btn btn-primary btn-xs raw-save-btn"
                : "btn btn-subtle btn-xs raw-save-btn";
    }
    if (viewport.rawFormatButton) {
        viewport.rawFormatButton.disabled = readOnly;
    }
    if (viewport.rawRevertButton) {
        viewport.rawRevertButton.disabled = readOnly || !dirty;
    }
    if (viewport.rawDirtyBadge) {
        viewport.rawDirtyBadge.textContent = dirty ? "Unsaved" : "Saved";
        viewport.rawDirtyBadge.classList?.toggle("raw-dirty-pill-unsaved", dirty);
    }
    if (viewport.rawIndentButton) {
        viewport.rawIndentButton.textContent =
            tabWidth === 1 ? "Spaces: 1" : `Spaces: ${tabWidth}`;
    }
    if (viewport.rawAutoFormatIndicator) {
        viewport.rawAutoFormatIndicator.hidden = readOnly;
        viewport.rawAutoFormatIndicator.textContent = autoFormat
            ? "Auto-format on"
            : "Auto-format off";
    }
    if (viewport.rawStatusDot) {
        viewport.rawStatusDot.classList?.toggle("raw-status-dot-readonly", readOnly);
        viewport.rawStatusDot.classList?.toggle("raw-status-dot-dirty", !readOnly && dirty);
    }
    if (viewport.rawNote) {
        if (rawLocked) {
            viewport.rawNote.textContent = readOnly
                ? "Invalid .nom syntax. Raw mode is locked until errors are fixed. Switch to Edit mode to repair."
                : "Invalid .nom syntax. Fix errors or press Save (Ctrl+S) to persist raw text.";
        } else if (readOnly) {
            viewport.rawNote.textContent =
                "Read-only .nom source. Switch to Edit mode to make changes.";
        } else if (dirty) {
            viewport.rawNote.textContent =
                "Unsaved raw .nom changes. Press Save (Ctrl+S) to persist.";
        } else {
            viewport.rawNote.textContent = autoFormat
                ? "Valid .nom source. Press Save (Ctrl+S) to format and write changes."
                : "Valid .nom source. Press Save (Ctrl+S) to write changes.";
        }
    }
}

/**
 * Waits until any currently active serialized save promise settles.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {Promise<void>}
 */
async function waitForInFlightSave(runtime) {
    while (runtime.state.inFlightSavePromise !== null) {
        try {
            await runtime.state.inFlightSavePromise;
        } catch {
            // Individual persistence calls report their own notices.
        }
    }
}
