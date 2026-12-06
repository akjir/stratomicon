// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Serialized persistence, per-pane autosave scheduling, dirty checks, cross-pane sync, and status reporting for `app-base`.
 */

import {
    buildRenamedRelativePath,
    cloneNomFile,
    extractTitleFromRelativePath,
    nomFilesEqual,
    parseTagsInput,
    validateDraftNomFile,
    validateEntityFilenameTitle,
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
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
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
        clearAutoSaveTimer: (paneId) => clearAutoSaveTimer(runtime, paneId),
        clearRawError: (paneId) => clearRawError(runtime, paneId),
        clearRawValidationTimer: (paneId) => clearRawValidationTimer(runtime, paneId),
        commitTitleRename: (paneId) => commitTitleRename(runtime, controllers, paneId),
        ensureActiveChangesSaved: (paneId) => ensureActiveChangesSaved(runtime, controllers, paneId),
        flushPendingAutoSave: (paneId) => flushPendingAutoSave(runtime, controllers, paneId),
        formatRawBuffer: (paneId) => formatRawBuffer(runtime, controllers, paneId),
        getActiveEntityTitle: (paneId) => getActiveEntityTitle(runtime, paneId),
        isRawDirty: (paneId) => isRawDirty(runtime, paneId),
        isStructuredDirty: (paneId) => isStructuredDirty(runtime, paneId),
        isTitleDirty: (paneId) => isTitleDirty(runtime, paneId),
        jumpToRawError: (paneId) => jumpToRawError(runtime, paneId),
        refreshActiveSchema: () => refreshActiveSchema(runtime, controllers),
        refreshCatalogAndStats: () => refreshCatalogAndStats(runtime, controllers),
        refreshEditorConfig: () => refreshEditorConfig(runtime),
        refreshRawMetrics: (paneId) => refreshRawMetrics(runtime, paneId),
        refreshStatsBar: () => refreshStatsBar(runtime),
        revertRawEntity: (paneId) => revertRawEntity(runtime, controllers, paneId),
        saveActiveRawTextFile: (saveOptions, paneId) =>
            saveActiveRawTextFile(runtime, controllers, saveOptions, paneId),
        saveRawEntity: (saveOptions, paneId) =>
            saveRawEntity(runtime, controllers, saveOptions, paneId),
        saveStructuredEntity: (filePayload, successMessage, undoFile = null, paneId) =>
            saveStructuredEntity(
                runtime,
                controllers,
                filePayload,
                successMessage,
                undoFile,
                paneId
            ),
        scheduleAutoSave: (paneId) => scheduleAutoSave(runtime, controllers, paneId),
        scheduleRawValidation: (paneId) => scheduleRawValidation(runtime, controllers, paneId),
        setNotice: (message, tone = "info", undoFile = null, paneId) =>
            setNotice(runtime, controllers, message, tone, undoFile, paneId),
        syncRawEditorVisuals: (options = {}, paneId) =>
            syncRawEditorVisuals(runtime, options, paneId),
        syncSiblingPaneAfterEntitySave: (sourcePane, savedDetail) =>
            syncSiblingPaneAfterEntitySave(runtime, controllers, sourcePane, savedDetail),
        waitForInFlightSave: () => waitForInFlightSave(runtime),
    };
}

/**
 * Applies normalized `section "editor"` options from `config.nom` and refreshes Raw editor visuals on all mounted panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {Record<string, unknown> | null | undefined} rawSection Raw `editor` config section.
 */
function applyEditorConfig(runtime, rawSection) {
    runtime.state.editorConfig = normalizeEditorConfig(rawSection);
    runtime.editorSettings?.sync();
    for (const pane of runtime.getMountedPanes()) {
        syncRawEditorVisuals(runtime, {}, pane.paneId);
    }
}

/**
 * Persists the current inline display-mode draft in `pane` without leaving active inline editing.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
async function autoSaveInlineDraft(runtime, controllers, pane) {
    if (
        pane.activeDetail === null ||
        pane.draftFile === null ||
        !pane.editMode ||
        pane.rawMode ||
        pane.inlineTarget === null ||
        pane.inlineTarget.kind === "title"
    ) {
        return false;
    }
    if (!isStructuredDirty(runtime, pane.paneId)) {
        return true;
    }
    const validation = validateDraftNomFile(pane.draftFile);
    if (!validation.valid) {
        return false;
    }
    const targetEntityId = pane.activeDetail.file.entity.id;
    const originInlineTarget = pane.inlineTarget;
    const payloadSnapshot = cloneNomFile(pane.draftFile);

    return runSerializedSave(runtime, () =>
        persistInlineAutoSave(
            runtime,
            controllers,
            pane,
            targetEntityId,
            originInlineTarget,
            payloadSnapshot
        )
    );
}

/**
 * Clears any pending debounced autosave timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
function clearAutoSaveTimer(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            if (pane.autoSaveTimerId !== null) {
                clearTimeout(pane.autoSaveTimerId);
                pane.autoSaveTimerId = null;
            }
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane.autoSaveTimerId !== null) {
        clearTimeout(pane.autoSaveTimerId);
        pane.autoSaveTimerId = null;
    }
}

/**
 * Hides and clears the Raw `.nom` syntax error banner and error highlight on `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function clearRawError(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    pane.activeNomDiagnostic = null;
    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    syncRawErrorOverlay(viewport, null);
    syncRawEditorVisuals(runtime, {}, pane.paneId);
}

/**
 * Cancels any pending debounced Raw `.nom` live-validation timer on `paneId` (or `"all"` panes).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
function clearRawValidationTimer(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            if (pane.rawValidationTimerId !== null) {
                clearTimeout(pane.rawValidationTimerId);
                pane.rawValidationTimerId = null;
            }
            pane.rawValidationSeq += 1;
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane.rawValidationTimerId !== null) {
        clearTimeout(pane.rawValidationTimerId);
        pane.rawValidationTimerId = null;
    }
    pane.rawValidationSeq += 1;
}

/**
 * Renames the active `.nom` document file in `paneId` from the inline title editor while preserving its stable ID.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
async function commitTitleRename(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane.activeDetail === null) {
        return false;
    }
    const rawTitle =
        typeof pane.draftTitle === "string"
            ? pane.draftTitle
            : getActiveEntityTitle(runtime, pane.paneId);
    const validation = validateEntityFilenameTitle(rawTitle);
    if (!validation.valid) {
        setNotice(runtime, controllers, validation.message, "error");
        return false;
    }
    const nextRelativePath = buildRenamedRelativePath(
        pane.activeDetail.relativePath,
        validation.trimmed
    );
    if (nextRelativePath === pane.activeDetail.relativePath) {
        pane.inlineTarget = null;
        pane.draftTitle = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        return true;
    }
    const targetEntityId = pane.activeDetail.file.entity.id;
    return runSerializedSave(runtime, () =>
        persistTitleRename(runtime, controllers, pane, targetEntityId, nextRelativePath)
    );
}

/**
 * Flushes any active unsaved edits in `paneId` before switching documents, tabs, or view modes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
async function ensureActiveChangesSaved(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    clearAutoSaveTimer(runtime, pane.paneId);
    if (runtime.state.inFlightSavePromise !== null) {
        await waitForInFlightSave(runtime);
    }
    if (pane.activeVaultFile !== null) {
        if (pane.activeVaultFile.kind === "raw_text" && pane.rawTextEditor?.isDirty()) {
            return saveActiveRawTextFile(
                runtime,
                controllers,
                { fromAutoSave: false },
                pane.paneId
            );
        }
        return true;
    }
    if (
        (pane.activeDetail === null && pane.activeInvalidNom === null) ||
        !pane.editMode
    ) {
        return true;
    }
    if (pane.rawMode) {
        return ensureRawChangesSaved(runtime, controllers, pane);
    }
    if (pane.activeDetail === null) {
        return true;
    }
    if (pane.inlineTarget?.kind === "title") {
        if (!isTitleDirty(runtime, pane.paneId)) {
            pane.inlineTarget = null;
            pane.draftTitle = null;
            return true;
        }
        return controllers.inline.commitInlineEdit(pane.paneId);
    }
    if (pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        await controllers.inline.commitInlineTags(rawTags, true, pane.paneId);
        return true;
    }
    if (!isStructuredDirty(runtime, pane.paneId)) {
        return true;
    }
    const saved = await controllers.inline.commitInlineEdit(pane.paneId);
    if (!saved) {
        setNotice(runtime, controllers, "Fix validation errors before switching files.", "error");
    }
    return saved;
}

/**
 * Guards leaving a dirty Raw Edit buffer in `pane` without auto-saving so changes only persist via Save.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<boolean>}
 */
async function ensureRawChangesSaved(runtime, controllers, pane) {
    if (!isRawDirty(runtime, pane.paneId)) {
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
 * Formats and indents the Raw `.nom` editor buffer in `paneId` using the configured tab width.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
function formatRawBuffer(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane.viewport;
    if (
        !viewport ||
        !pane.editMode ||
        !pane.rawMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null)
    ) {
        return false;
    }
    const textarea = viewport.rawNomEditor;
    const currentText = textarea.value ?? "";
    const tabWidth = runtime.state.editorConfig.tabWidth;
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
    refreshRawMetrics(runtime, pane.paneId);
    syncRawEditorVisuals(runtime, {}, pane.paneId);
    scheduleRawValidation(runtime, controllers, pane.paneId);
    setNotice(
        runtime,
        controllers,
        `Formatted raw .nom source (${tabWidth}-space indent). Press Save to persist.`,
        "info"
    );
    return true;
}

/**
 * Immediately runs any scheduled autosave appropriate for `paneId` (or `"all"` visible panes).
 * Skips Raw `.nom` Edit mode, which persists strictly through explicit Save actions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 * @returns {Promise<void>}
 */
async function flushPendingAutoSave(runtime, controllers, paneId) {
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            await flushPaneAutoSave(runtime, controllers, pane);
        }
        return;
    }
    await flushPaneAutoSave(runtime, controllers, runtime.getPane(paneId));
}

/**
 * Flushes scheduled autosave work for one viewport pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {Promise<void>}
 */
async function flushPaneAutoSave(runtime, controllers, pane) {
    clearAutoSaveTimer(runtime, pane.paneId);
    if (pane.activeVaultFile?.kind === "raw_text") {
        if (pane.rawTextEditor?.isDirty()) {
            await saveActiveRawTextFile(
                runtime,
                controllers,
                { fromAutoSave: true },
                pane.paneId
            );
        }
        return;
    }
    if (
        (pane.activeDetail === null && pane.activeInvalidNom === null) ||
        !pane.editMode ||
        pane.rawMode ||
        pane.activeDetail === null ||
        pane.inlineTarget === null ||
        pane.inlineTarget.kind === "title"
    ) {
        return;
    }
    if (pane.inlineTarget.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        if (parseTagsInput(rawTags).length > 0) {
            await controllers.inline.commitInlineTags(rawTags, true, pane.paneId);
        }
        return;
    }
    await autoSaveInlineDraft(runtime, controllers, pane);
}

/**
 * Returns the resolved filename-stem title for the active `.nom` entity in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {string}
 */
function getActiveEntityTitle(runtime, paneId) {
    const detail = runtime.getPane(paneId).activeDetail;
    if (detail === null) {
        return "";
    }
    if (typeof detail.title === "string" && detail.title.length > 0) {
        return detail.title;
    }
    return extractTitleFromRelativePath(detail.relativePath);
}

/**
 * Returns the relative vault path of the active valid or invalid `.nom` file in `pane`.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {string | null}
 */
function getActiveNomRelativePath(pane) {
    return pane.activeDetail?.relativePath ?? pane.activeInvalidNom?.relativePath ?? null;
}

/**
 * Returns true when `pane` holds any unsaved `.nom` edits (Raw, structured draft, or title).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {boolean}
 */
function isPaneNomDirty(runtime, pane) {
    if (!pane.editMode) {
        return false;
    }
    if (pane.rawMode) {
        return isRawDirty(runtime, pane.paneId);
    }
    return isStructuredDirty(runtime, pane.paneId) || isTitleDirty(runtime, pane.paneId);
}

/**
 * Returns true when the Raw `.nom` editor in `paneId` contains text differing from the last saved source.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
function isRawDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        (pane.activeDetail !== null || pane.activeInvalidNom !== null) &&
        pane.viewport !== null &&
        pane.viewport.rawNomEditor.value !== pane.lastSavedRawSource
    );
}

/**
 * Returns true when the structured draft in `paneId` differs from its persisted document snapshot.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
function isStructuredDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        pane.activeDetail !== null &&
        pane.draftFile !== null &&
        !nomFilesEqual(pane.draftFile, pane.activeDetail.file)
    );
}

/**
 * Returns true when the inline entity title input in `paneId` differs from the active entity title.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
function isTitleDirty(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    return (
        pane.activeDetail !== null &&
        pane.inlineTarget?.kind === "title" &&
        typeof pane.draftTitle === "string" &&
        pane.draftTitle.trim() !== getActiveEntityTitle(runtime, pane.paneId)
    );
}

/**
 * Runs the serialized backend save for an inline display-mode autosave snapshot in `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} targetEntityId Entity ID captured before queuing.
 * @param {AppBaseInlineTarget} originInlineTarget Inline edit target captured before queuing.
 * @param {NomFile} payloadSnapshot Cloned `NomFile` payload to persist.
 * @returns {Promise<boolean>}
 */
async function persistInlineAutoSave(
    runtime,
    controllers,
    pane,
    targetEntityId,
    originInlineTarget,
    payloadSnapshot
) {
    const { state, transport } = runtime;
    if (
        pane.activeDetail?.file.entity.id !== targetEntityId ||
        !pane.editMode ||
        pane.rawMode ||
        pane.inlineTarget !== originInlineTarget
    ) {
        return false;
    }
    try {
        const saved = await transport.saveEntity(payloadSnapshot);
        if (pane.activeDetail?.file.entity.id !== targetEntityId) {
            return false;
        }
        pane.activeDetail = saved;
        pane.activeLayer2Validation = saved.validation ?? null;
        pane.activeRulesetErrors = saved.rulesetErrors ?? [];
        state.stats = saved.stats;
        pane.lastSavedRawSource = saved.rawNom;
        if (pane.viewport) {
            pane.viewport.rawNomEditor.value = saved.rawNom;
        }
        if (pane.inlineTarget === originInlineTarget) {
            pane.inlineAutoSaved = true;
        }
        await refreshCatalogAndStats(runtime, controllers);
        refreshStatsBar(runtime);
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, saved);
        controllers.explorer.syncRightPanelViews();
        if (pane.inlineTarget === originInlineTarget && isStructuredDirty(runtime, pane.paneId)) {
            scheduleAutoSave(runtime, controllers, pane.paneId);
        }
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Applies a persisted faulty `.nom` save outcome to `pane`, keeping Raw mode locked with the error highlighted.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {RawNomSaveInvalidResult} outcome Backend invalid-save outcome payload.
 * @param {string} submittedSource Raw `.nom` text submitted to the backend.
 * @param {boolean} fromAutoSave Whether invoked from debounced autosave or blur.
 * @returns {Promise<boolean>}
 */
async function applyInvalidRawSave(
    runtime,
    controllers,
    pane,
    outcome,
    submittedSource,
    fromAutoSave
) {
    const { state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    /** @type {OpenedInvalidNomFile} */
    const invalidPayload = {
        diagnostic: outcome.diagnostic,
        fileName: extractVaultFileName(outcome.relativePath),
        kind: "invalid_nom",
        rawNom: outcome.rawNom,
        relativePath: outcome.relativePath,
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
    await refreshCatalogAndStats(runtime, controllers);
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return false;
    }
    refreshStatsBar(runtime);
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        scrollToError: !fromAutoSave,
        syncRawText: false,
    });
    if (pane.viewport && pane.viewport.rawNomEditor.value !== submittedSource) {
        scheduleRawValidation(runtime, controllers, pane.paneId);
    }
    refreshRawMetrics(runtime, pane.paneId);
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
 * @returns {Promise<boolean>}
 */
async function applyValidRawSave(
    runtime,
    controllers,
    pane,
    saved,
    submittedSource,
    fromAutoSave
) {
    const { state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    const textarea = pane.viewport?.rawNomEditor ?? null;
    const previousCaret = Number.isFinite(textarea?.selectionStart) ? textarea.selectionStart : 0;
    const previousScrollTop = Number.isFinite(textarea?.scrollTop) ? textarea.scrollTop : 0;
    const previousScrollLeft = Number.isFinite(textarea?.scrollLeft) ? textarea.scrollLeft : 0;

    pane.activeDetail = saved;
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
    await refreshCatalogAndStats(runtime, controllers);
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return false;
    }
    refreshStatsBar(runtime);

    const userTypedDuringSave =
        textarea !== null && textarea.value !== submittedSource && textarea.value !== saved.rawNom;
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
 * @returns {Promise<boolean>}
 */
async function persistRawEntitySnapshot(
    runtime,
    controllers,
    pane,
    targetRelativePath,
    fromAutoSave
) {
    const { transport } = runtime;
    if (getActiveNomRelativePath(pane) !== targetRelativePath || !pane.viewport) {
        return false;
    }
    const submittedSource = pane.viewport.rawNomEditor.value;
    if (!isRawDirty(runtime, pane.paneId)) {
        if (pane.activeInvalidNom === null && pane.activeNomDiagnostic === null) {
            clearRawError(runtime, pane.paneId);
        }
        return true;
    }

    if (typeof transport.saveRawNomFile === "function") {
        try {
            const outcome = await transport.saveRawNomFile(targetRelativePath, submittedSource);
            if (runtime.disposed || getActiveNomRelativePath(pane) !== targetRelativePath) {
                return false;
            }
            if (outcome.status === "invalid") {
                return applyInvalidRawSave(
                    runtime,
                    controllers,
                    pane,
                    outcome,
                    submittedSource,
                    fromAutoSave
                );
            }
            return applyValidRawSave(
                runtime,
                controllers,
                pane,
                outcome.detail,
                submittedSource,
                fromAutoSave
            );
        } catch (error) {
            const message = formatErrorMessage(error);
            showRawError(runtime, pane, message);
            setNotice(runtime, controllers, message, "error");
            return false;
        }
    }

    const targetEntityId = pane.activeDetail?.file.entity.id ?? null;
    if (targetEntityId === null) {
        return false;
    }
    try {
        const saved = await transport.saveRawNom(targetEntityId, submittedSource);
        if (runtime.disposed || pane.activeDetail?.file.entity.id !== targetEntityId) {
            return false;
        }
        return applyValidRawSave(runtime, controllers, pane, saved, submittedSource, fromAutoSave);
    } catch (error) {
        const fallbackDiagnostic = parseFallbackDiagnosticFromError(error, submittedSource);
        pane.activeNomDiagnostic = fallbackDiagnostic;
        pane.rawMode = true;
        syncRawEditorVisuals(runtime, { scrollToError: true }, pane.paneId);
        setNotice(runtime, controllers, fallbackDiagnostic.message, "error");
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
 * @returns {Promise<boolean>}
 */
async function persistRawTextFileSnapshot(
    runtime,
    controllers,
    pane,
    targetPath,
    fromAutoSave
) {
    const { transport } = runtime;
    if (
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
    try {
        const saved = await transport.saveRawTextFile(targetPath, submittedContent);
        if (pane.activeVaultFile?.relativePath !== targetPath) {
            return false;
        }
        pane.activeVaultFile = {
            ...pane.activeVaultFile,
            content: saved.content,
            sizeBytes: saved.sizeBytes,
        };
        pane.rawTextEditor.markSaved(submittedContent, saved.sizeBytes);
        syncSiblingPaneAfterRawTextSave(runtime, controllers, pane, saved);
        if (fromAutoSave && pane.rawTextEditor.getContent() !== submittedContent) {
            scheduleAutoSave(runtime, controllers, pane.paneId);
        }
        setNotice(runtime, controllers, `Saved raw text file ${saved.relativePath}.`, "success");
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Runs the serialized backend save for a structured `.nom` entity mutation in `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {NomFile} payloadSnapshot Cloned `NomFile` payload.
 * @param {string} successMessage Notice shown on success.
 * @param {NomFile | null} undoFile Optional pre-mutation `NomFile` snapshot for undo.
 * @returns {Promise<boolean>}
 */
async function persistStructuredSnapshot(
    runtime,
    controllers,
    pane,
    payloadSnapshot,
    successMessage,
    undoFile
) {
    const { state, transport } = runtime;
    try {
        const saved = await transport.saveEntity(payloadSnapshot);
        pane.activeDetail = saved;
        pane.activeLayer2Validation = saved.validation ?? null;
        pane.activeRulesetErrors = saved.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(saved.file);
        pane.draftTitle = null;
        state.stats = saved.stats;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
        await refreshCatalogAndStats(runtime, controllers);
        refreshStatsBar(runtime);
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, saved);
        setNotice(runtime, controllers, successMessage, "success", undoFile, pane.paneId);
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Runs the serialized backend move for an inline filename-stem title rename in `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} targetEntityId Active entity ID.
 * @param {string} nextRelativePath Target vault-relative `.nom` path.
 * @returns {Promise<boolean>}
 */
async function persistTitleRename(runtime, controllers, pane, targetEntityId, nextRelativePath) {
    const { state, transport } = runtime;
    if (pane.activeDetail?.file.entity.id !== targetEntityId) {
        return false;
    }
    try {
        const moved = await transport.moveEntity(targetEntityId, nextRelativePath);
        if (pane.activeDetail?.file.entity.id !== targetEntityId) {
            return false;
        }
        pane.activeDetail = moved;
        pane.activeLayer2Validation = moved.validation ?? null;
        pane.activeRulesetErrors = moved.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(moved.file);
        pane.draftTitle = null;
        state.stats = moved.stats;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
        for (const folderPath of collectAncestorFolders(moved.relativePath)) {
            state.collapsedFolders.delete(folderPath);
        }
        await refreshCatalogAndStats(runtime, controllers);
        refreshStatsBar(runtime);
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        syncSiblingPaneAfterEntitySave(runtime, controllers, pane, moved);
        setNotice(
            runtime,
            controllers,
            `Renamed file to ${moved.relativePath}. Stable ID ${moved.file.entity.id} and all interlinks preserved.`,
            "success"
        );
        return true;
    } catch (error) {
        setNotice(runtime, controllers, formatErrorMessage(error), "error");
        return false;
    }
}

/**
 * Fetches the active compiled `STRAT-RULESET 0.5.0` schema projection from core and updates UI selectors.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function refreshActiveSchema(runtime, controllers) {
    const { state, transport } = runtime;
    if (typeof transport.getActiveSchema !== "function") {
        return;
    }
    try {
        const fetched = await transport.getActiveSchema();
        if (runtime.disposed) {
            return;
        }
        state.activeSchema = fetched;
        controllers.explorer.rebuildLookupAndSelectors();
    } catch {
        // Retain prior activeSchema on transient schema fetch error.
    }
}

/**
 * Reloads entity, folder, and file catalogs from the backend and refreshes explorer and tab chrome.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function refreshCatalogAndStats(runtime, controllers) {
    const { shell, state, transport } = runtime;
    state.allEntities = await transport.listEntities({});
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
 * Focuses the Raw `.nom` textarea in `paneId` and selects the current diagnostic range, if any.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
function jumpToRawError(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const jumped = jumpToRawDiagnostic(pane.viewport, pane.activeNomDiagnostic);
    if (jumped) {
        refreshRawMetrics(runtime, pane.paneId);
    }
    return jumped;
}

/**
 * Updates cursor line/column, selection count, byte count, and active line gutter highlight for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function refreshRawMetrics(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane.viewport;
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
        runtime.documentObject,
        viewport,
        text,
        pane.activeNomDiagnostic,
        pane.rawLineNumbersCache,
        position.line
    );
}

/**
 * Discards unsaved Raw `.nom` edits in `paneId`, restoring `lastSavedRawSource` and its saved diagnostic state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {boolean}
 */
function revertRawEntity(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane.viewport;
    if (
        !viewport ||
        !pane.editMode ||
        !pane.rawMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null) ||
        !isRawDirty(runtime, pane.paneId)
    ) {
        return false;
    }
    clearRawValidationTimer(runtime, pane.paneId);
    const textarea = viewport.rawNomEditor;
    const previousText = textarea.value ?? "";
    const previousCaret = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : 0;
    const restoredText = pane.lastSavedRawSource;
    const preservedOffset = resolvePreservedCursorOffset(previousText, previousCaret, restoredText);
    textarea.value = restoredText;
    if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(preservedOffset, preservedOffset);
    }
    pane.activeNomDiagnostic = pane.activeInvalidNom?.diagnostic ?? null;
    pane.activeLayer2Validation = pane.activeDetail?.validation ?? null;
    pane.activeRulesetErrors = pane.activeDetail?.rulesetErrors ?? [];
    refreshRawMetrics(runtime, pane.paneId);
    syncRawEditorVisuals(
        runtime,
        { scrollToError: pane.activeNomDiagnostic !== null },
        pane.paneId
    );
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
        `${stats.entityCount} entities · ${stats.blockCount} blocks · ` +
        `${stats.linkCount} links${brokenSuffix}`;
}

/**
 * Serializes persistence tasks so only one backend write executes at a time across both panes.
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
 * Persists the open raw text vault file in `paneId` when dirty.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fromAutoSave?: boolean }} [saveOptions] Save invocation metadata.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
async function saveActiveRawTextFile(runtime, controllers, saveOptions = {}, paneId) {
    const pane = runtime.getPane(paneId);
    const { transport } = runtime;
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
    return runSerializedSave(runtime, () =>
        persistRawTextFileSnapshot(runtime, controllers, pane, targetPath, fromAutoSave)
    );
}

/**
 * Runs one debounced live validation call against `stratomicon-core` for `pane` without touching disk.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {number} requestSeq Monotonic sequence token guarding against stale responses.
 * @returns {Promise<void>}
 */
async function runLiveRawValidation(runtime, pane, requestSeq) {
    const { state, transport } = runtime;
    const viewport = pane.viewport;
    if (
        runtime.disposed ||
        pane.rawValidationSeq !== requestSeq ||
        !pane.rawMode ||
        !viewport ||
        typeof transport.validateRawNom !== "function"
    ) {
        return;
    }
    const targetPath = getActiveNomRelativePath(pane);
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
            pane.rawValidationSeq !== requestSeq ||
            getActiveNomRelativePath(pane) !== targetPath ||
            !pane.viewport ||
            pane.viewport.rawNomEditor.value !== submittedText
        ) {
            return;
        }
        pane.activeNomDiagnostic = validation.valid ? null : validation.diagnostic;
        pane.activeLayer2Validation = validation.validation ?? null;
        pane.activeRulesetErrors = validation.rulesetErrors ?? [];
        if (pane.activeNomDiagnostic !== null) {
            pane.rawMode = true;
        }
        syncRawEditorVisuals(runtime, { scrollToError: false }, pane.paneId);
    } catch {
        // Ignore transient validation errors; saving performs authoritative persistence and diagnostics.
    }
}

/**
 * Persists the Raw `.nom` editor buffer in `paneId` through the backend (allowing faulty `.nom` saves).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fromAutoSave?: boolean }} [saveOptions] Save invocation metadata.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
async function saveRawEntity(runtime, controllers, saveOptions = {}, paneId) {
    const pane = runtime.getPane(paneId);
    const fromAutoSave = Boolean(saveOptions.fromAutoSave);
    clearAutoSaveTimer(runtime, pane.paneId);
    clearRawValidationTimer(runtime, pane.paneId);
    const targetRelativePath = getActiveNomRelativePath(pane);
    if (targetRelativePath === null || !pane.viewport) {
        return false;
    }
    return runSerializedSave(runtime, () =>
        persistRawEntitySnapshot(runtime, controllers, pane, targetRelativePath, fromAutoSave)
    );
}

/**
 * Validates and persists a structured `.nom` entity update in `paneId` with optional undo support.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {NomFile} filePayload Structured `.nom` file AST object.
 * @param {string} successMessage Notice displayed upon successful save.
 * @param {NomFile | null} [undoFile] Optional snapshot used for an Undo action.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<boolean>}
 */
async function saveStructuredEntity(
    runtime,
    controllers,
    filePayload,
    successMessage,
    undoFile = null,
    paneId
) {
    const pane = runtime.getPane(paneId);
    clearAutoSaveTimer(runtime, pane.paneId);
    const validation = validateDraftNomFile(filePayload);
    if (!validation.valid) {
        setNotice(runtime, controllers, validation.errors[0].message, "error");
        return false;
    }
    const payloadSnapshot = cloneNomFile(filePayload);
    return runSerializedSave(runtime, () =>
        persistStructuredSnapshot(
            runtime,
            controllers,
            pane,
            payloadSnapshot,
            successMessage,
            undoFile
        )
    );
}

/**
 * Schedules a debounced autosave flush after editing activity in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function scheduleAutoSave(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    clearAutoSaveTimer(runtime, pane.paneId);
    pane.autoSaveTimerId = setTimeout(() => {
        pane.autoSaveTimerId = null;
        void flushPaneAutoSave(runtime, controllers, pane);
    }, runtime.autoSaveDebounceMs);
}

/**
 * Schedules a fast debounced live validation check for the Raw `.nom` editor buffer in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function scheduleRawValidation(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    clearRawValidationTimer(runtime, pane.paneId);
    if (
        typeof runtime.transport.validateRawNom !== "function" ||
        !pane.viewport ||
        getActiveNomRelativePath(pane) === null
    ) {
        return;
    }
    const requestSeq = pane.rawValidationSeq;
    pane.rawValidationTimerId = setTimeout(() => {
        pane.rawValidationTimerId = null;
        void runLiveRawValidation(runtime, pane, requestSeq);
    }, RAW_VALIDATION_DEBOUNCE_MS);
    void controllers;
}

/**
 * Publishes a status bar notice with an optional undo callback for block removals.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} message User-facing status message.
 * @param {string} [tone] Notice tone (`info`, `success`, `error`).
 * @param {NomFile | null} [undoFile] Optional pre-mutation file AST snapshot.
 * @param {ViewportPaneId} [paneId] Optional pane ID for undo restoration.
 */
function setNotice(runtime, controllers, message, tone = "info", undoFile = null, paneId) {
    const undoCallback =
        undoFile !== null
            ? () => {
                  const restored = cloneNomFile(undoFile);
                  void saveStructuredEntity(
                      runtime,
                      controllers,
                      restored,
                      "Restored removed block.",
                      null,
                      paneId
                  );
              }
            : null;
    runtime.shell.setStatus(message, tone, undoCallback);
}

/**
 * Displays a syntax or validation error banner in `pane`'s Raw `.nom` view.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} message Error text to show.
 */
function showRawError(runtime, pane, message) {
    void runtime;
    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    syncRawErrorOverlay(viewport, null, message);
}

/**
 * Synchronizes line numbers, error highlights, zero-shift error overlay, toolbar state, and Raw lock state for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {{ scrollToError?: boolean }} [options] Optional scroll behavior.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function syncRawEditorVisuals(runtime, options = {}, paneId) {
    const pane = runtime.getPane(paneId);
    const { documentObject, state } = runtime;
    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    const text = viewport.rawNomEditor.value ?? "";
    const diagnostic = pane.activeNomDiagnostic;
    const dirty = isRawDirty(runtime, pane.paneId);
    const cursorOffset = Number.isFinite(viewport.rawNomEditor.selectionStart)
        ? viewport.rawNomEditor.selectionStart
        : 0;
    const activeLine = computeCursorLineColumn(text, cursorOffset).line;

    syncRawEditorTabSize(viewport, state.editorConfig.tabWidth);
    const layer2Notice = buildRawLayer2Notice(pane);
    syncRawErrorOverlay(viewport, diagnostic, null, layer2Notice);
    syncRawLineNumbers(
        documentObject,
        viewport,
        text,
        diagnostic,
        pane.rawLineNumbersCache,
        activeLine
    );
    syncRawErrorHighlight(documentObject, viewport, text, diagnostic);

    const rawLocked = isRawModeLocked(pane, dirty);
    updateModeButtons(viewport, pane.editMode, pane.rawMode, rawLocked);
    syncRawToolbarControls(viewport, pane, state.editorConfig, dirty, rawLocked);

    if (options.scrollToError && diagnostic !== null) {
        scrollRawErrorIntoView(viewport, diagnostic);
    }
}

/**
 * Formats a concise non-blocking Layer 2 validation or `ruleset` compile summary for Raw mode.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {string | null}
 */
function buildRawLayer2Notice(pane) {
    const firstRulesetError = pane.activeRulesetErrors?.[0] ?? null;
    if (firstRulesetError !== null) {
        return `Line ${firstRulesetError.line}: ${firstRulesetError.code} (${firstRulesetError.message})`;
    }
    const diagnostics = pane.activeLayer2Validation?.diagnostics ?? [];
    if (diagnostics.length === 0) {
        return null;
    }
    const first = diagnostics[0];
    const extraSuffix = diagnostics.length > 1 ? ` (+${diagnostics.length - 1} more)` : "";
    return `${first.code} (${first.address}): ${first.message}${extraSuffix}`;
}

/**
 * Updates Raw Edit Save/Format/Revert buttons, dirty pill, indent chip, and in-frame status hint.
 * @param {Record<string, any>} viewport Viewport DOM references.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {import("./raw_editor_editing.js").EditorConfig} editorConfig Normalized editor settings.
 * @param {boolean} dirty Whether the raw buffer differs from `lastSavedRawSource`.
 * @param {boolean} rawLocked Whether Raw mode is locked by an active error.
 */
function syncRawToolbarControls(viewport, pane, editorConfig, dirty, rawLocked) {
    const readOnly = !pane.editMode;
    const { autoFormat, tabWidth } = editorConfig;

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
 * Updates the sibling split pane when both panes show the same `.nom` entity saved in `sourcePane`.
 * Clean sibling panes refresh immediately; dirty sibling panes surface an external-change banner.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Pane that persisted the save.
 * @param {EntityDetail} savedDetail Saved canonical entity detail.
 */
function syncSiblingPaneAfterEntitySave(runtime, controllers, sourcePane, savedDetail) {
    if (!runtime.state.workspace.split) {
        return;
    }
    const siblingPaneId = sourcePane.paneId === "left" ? "right" : "left";
    const siblingPane = runtime.getPane(siblingPaneId);
    const sameEntity =
        siblingPane.activeDetail?.file.entity.id === savedDetail.file.entity.id ||
        siblingPane.activeDetail?.relativePath === savedDetail.relativePath ||
        siblingPane.activeInvalidNom?.relativePath === savedDetail.relativePath;
    if (!sameEntity) {
        return;
    }
    if (isPaneNomDirty(runtime, siblingPane)) {
        controllers.reactive.showExternalChangeBanner(
            siblingPaneId,
            "This file was updated in the other pane. Unsaved local edits are preserved.",
            {
                deleted: false,
                entityId: savedDetail.file.entity.id,
                relativePath: savedDetail.relativePath,
            }
        );
        return;
    }
    siblingPane.activeDetail = savedDetail;
    siblingPane.activeInvalidNom = null;
    siblingPane.activeNomDiagnostic = null;
    siblingPane.activeLayer2Validation = savedDetail.validation ?? null;
    siblingPane.activeRulesetErrors = savedDetail.rulesetErrors ?? [];
    siblingPane.draftFile = cloneNomFile(savedDetail.file);
    siblingPane.draftTitle = null;
    siblingPane.lastSavedRawSource = savedDetail.rawNom;
    siblingPane.inlineTarget = null;
    siblingPane.inlineOriginFile = null;
    siblingPane.inlineAutoSaved = false;
    const siblingTab = getActiveTab(runtime.state.workspace, siblingPaneId);
    if (siblingTab !== null && siblingTab.vaultFilePath === savedDetail.relativePath) {
        siblingTab.entityId = savedDetail.file.entity.id;
        siblingTab.vaultFilePath = null;
    }
    controllers.reactive.hideExternalChangeBanner(siblingPaneId);
    controllers.renderer.renderActiveWorkspace(siblingPaneId, { syncRawText: true });
}

/**
 * Updates the sibling split pane when `sourcePane` saved an invalid `.nom` file also open in the sibling.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Pane that persisted the invalid `.nom` save.
 * @param {OpenedInvalidNomFile} invalidPayload Saved invalid `.nom` descriptor.
 */
function syncSiblingPaneAfterInvalidNomSave(runtime, controllers, sourcePane, invalidPayload) {
    if (!runtime.state.workspace.split) {
        return;
    }
    const siblingPaneId = sourcePane.paneId === "left" ? "right" : "left";
    const siblingPane = runtime.getPane(siblingPaneId);
    const sameFile =
        siblingPane.activeDetail?.relativePath === invalidPayload.relativePath ||
        siblingPane.activeInvalidNom?.relativePath === invalidPayload.relativePath;
    if (!sameFile) {
        return;
    }
    if (isPaneNomDirty(runtime, siblingPane)) {
        controllers.reactive.showExternalChangeBanner(
            siblingPaneId,
            "This file was updated in the other pane. Unsaved local edits are preserved.",
            {
                deleted: false,
                entityId: null,
                relativePath: invalidPayload.relativePath,
            }
        );
        return;
    }
    controllers.renderer.disposeActiveDisplayView(siblingPaneId);
    siblingPane.activeDetail = null;
    siblingPane.activeLayer2Validation = null;
    siblingPane.activeRulesetErrors = [];
    siblingPane.draftFile = null;
    siblingPane.draftTitle = null;
    siblingPane.inlineTarget = null;
    siblingPane.inlineOriginFile = null;
    siblingPane.inlineAutoSaved = false;
    siblingPane.activeInvalidNom = invalidPayload;
    siblingPane.activeNomDiagnostic = invalidPayload.diagnostic;
    siblingPane.rawMode = true;
    const siblingTab = getActiveTab(runtime.state.workspace, siblingPaneId);
    if (siblingTab !== null) {
        siblingTab.entityId = null;
        siblingTab.vaultFilePath = invalidPayload.relativePath;
        siblingTab.highlightedBlockId = null;
    }
    controllers.reactive.hideExternalChangeBanner(siblingPaneId);
    controllers.renderer.renderActiveWorkspace(siblingPaneId, { syncRawText: true });
}

/**
 * Updates the sibling split pane when both panes show the same raw text vault file saved in `sourcePane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Pane that persisted the save.
 * @param {{ content: string, relativePath: string, sizeBytes: number }} saved Saved raw text file DTO.
 */
function syncSiblingPaneAfterRawTextSave(runtime, controllers, sourcePane, saved) {
    if (!runtime.state.workspace.split) {
        return;
    }
    const siblingPaneId = sourcePane.paneId === "left" ? "right" : "left";
    const siblingPane = runtime.getPane(siblingPaneId);
    if (
        siblingPane.activeVaultFile?.kind !== "raw_text" ||
        siblingPane.activeVaultFile.relativePath !== saved.relativePath
    ) {
        return;
    }
    if (siblingPane.rawTextEditor?.isDirty()) {
        controllers.reactive.showExternalChangeBanner(
            siblingPaneId,
            "This file was updated in the other pane. Unsaved local edits are preserved.",
            {
                deleted: false,
                entityId: null,
                relativePath: saved.relativePath,
            }
        );
        return;
    }
    siblingPane.activeVaultFile = {
        ...siblingPane.activeVaultFile,
        content: saved.content,
        sizeBytes: saved.sizeBytes,
    };
    controllers.reactive.hideExternalChangeBanner(siblingPaneId);
    controllers.renderer.renderActiveVaultFilePane(siblingPaneId);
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
