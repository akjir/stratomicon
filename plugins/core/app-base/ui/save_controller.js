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
    computeCursorLineColumn,
    formatByteCount,
    formatErrorMessage,
} from "./workspace_helpers.js";
import { collectAncestorFolders } from "./workspace_model.js";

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
        clearAutoSaveTimer: () => clearAutoSaveTimer(runtime),
        clearRawError: () => clearRawError(runtime),
        commitTitleRename: () => commitTitleRename(runtime, controllers),
        ensureActiveChangesSaved: () => ensureActiveChangesSaved(runtime, controllers),
        flushPendingAutoSave: () => flushPendingAutoSave(runtime, controllers),
        getActiveDocumentTitle: () => getActiveDocumentTitle(runtime),
        isRawDirty: () => isRawDirty(runtime),
        isStructuredDirty: () => isStructuredDirty(runtime),
        isTitleDirty: () => isTitleDirty(runtime),
        refreshCatalogAndStats: () => refreshCatalogAndStats(runtime, controllers),
        refreshRawMetrics: () => refreshRawMetrics(runtime),
        refreshStatsBar: () => refreshStatsBar(runtime),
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
        setNotice: (message, tone = "info", undoDocument = null) =>
            setNotice(runtime, controllers, message, tone, undoDocument),
        waitForInFlightSave: () => waitForInFlightSave(runtime),
    };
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
 * Hides and clears the Raw `.nom` syntax error banner.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function clearRawError(runtime) {
    const viewport = runtime.elements.viewport;
    if (!viewport) {
        return;
    }
    viewport.rawErrorBanner.hidden = true;
    viewport.rawErrorBanner.textContent = "";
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
    if (state.activeDetail === null || !state.editMode) {
        return true;
    }
    if (state.rawMode) {
        return ensureRawChangesSaved(runtime, controllers);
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
 * Saves pending Raw `.nom` edits when leaving a raw document view.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<boolean>}
 */
async function ensureRawChangesSaved(runtime, controllers) {
    if (!isRawDirty(runtime)) {
        return true;
    }
    const saved = await saveRawDocument(runtime, controllers, { fromAutoSave: false });
    if (!saved) {
        setNotice(runtime, controllers, "Fix .nom syntax errors before switching documents.", "error");
    }
    return saved;
}

/**
 * Immediately runs any scheduled autosave appropriate for the currently active pane.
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
    if (state.activeDetail === null || !state.editMode) {
        return;
    }
    if (state.rawMode) {
        if (isRawDirty(runtime)) {
            await saveRawDocument(runtime, controllers, { fromAutoSave: true });
        }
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
 * Returns true when the Raw `.nom` editor contains text differing from the last saved source.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {boolean}
 */
function isRawDirty(runtime) {
    return (
        runtime.state.activeDetail !== null &&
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
 * Runs the serialized backend save for a Raw `.nom` source buffer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetDocumentId Active document ID.
 * @param {boolean} fromAutoSave Whether invoked from autosave rather than explicit switch/save.
 * @returns {Promise<boolean>}
 */
async function persistRawDocumentSnapshot(runtime, controllers, targetDocumentId, fromAutoSave) {
    const { elements, state, transport } = runtime;
    if (state.activeDetail?.document?.id !== targetDocumentId || !elements.viewport) {
        return false;
    }
    const submittedSource = elements.viewport.rawNomEditor.value;
    if (!isRawDirty(runtime)) {
        clearRawError(runtime);
        return true;
    }
    try {
        const saved = await transport.saveRawNom(targetDocumentId, submittedSource);
        if (state.activeDetail?.document?.id !== targetDocumentId) {
            return false;
        }
        state.activeDetail = saved;
        state.draftDocument = cloneDocument(saved.document);
        state.stats = saved.stats;
        state.inlineTarget = null;
        state.inlineOriginDocument = null;
        state.inlineAutoSaved = false;
        state.lastSavedRawSource = submittedSource;
        clearRawError(runtime);
        controllers.reactive.hideExternalChangeBanner();
        await refreshCatalogAndStats(runtime, controllers);
        refreshStatsBar(runtime);
        if (fromAutoSave && state.rawMode) {
            controllers.renderer.syncDocumentChrome(false);
            controllers.explorer.syncRightPanelViews();
            if (elements.viewport && elements.viewport.rawNomEditor.value !== submittedSource) {
                scheduleAutoSave(runtime, controllers);
            }
        } else {
            state.lastSavedRawSource = saved.rawNom;
            controllers.renderer.renderActiveWorkspace({ syncRawText: true });
        }
        setNotice(runtime, controllers, "Parsed and saved canonical .nom file.", "success");
        return true;
    } catch (error) {
        const message = formatErrorMessage(error);
        showRawError(runtime, message);
        setNotice(runtime, controllers, message, "error");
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
 * Updates the cursor line/column and UTF-8 byte count indicators in the Raw `.nom` footer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function refreshRawMetrics(runtime) {
    const viewport = runtime.elements.viewport;
    if (!viewport) {
        return;
    }
    const text = viewport.rawNomEditor.value ?? "";
    const cursorOffset = Number.isFinite(viewport.rawNomEditor.selectionStart)
        ? viewport.rawNomEditor.selectionStart
        : 0;
    const position = computeCursorLineColumn(text, cursorOffset);
    viewport.rawCursorPosition.textContent = `Line ${position.line}, Col ${position.column}`;
    viewport.rawByteCount.textContent = formatByteCount(text);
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
 * Persists the active Raw `.nom` editor buffer through the backend parser and serializer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fromAutoSave?: boolean }} saveOptions Save invocation metadata.
 * @returns {Promise<boolean>}
 */
async function saveRawDocument(runtime, controllers, saveOptions = {}) {
    const fromAutoSave = Boolean(saveOptions.fromAutoSave);
    clearAutoSaveTimer(runtime);
    if (runtime.state.activeDetail === null || !runtime.elements.viewport) {
        return false;
    }
    const targetDocumentId = runtime.state.activeDetail.document.id;
    return runSerializedSave(runtime, () =>
        persistRawDocumentSnapshot(runtime, controllers, targetDocumentId, fromAutoSave)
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
    viewport.rawErrorBanner.textContent = message;
    viewport.rawErrorBanner.hidden = false;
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
