// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window asynchronous `.nom` entity and vault-file loading with monotonic `loadSequence`
 * cancellation guards and scroll restoration for `app-base`.
 */

import {
    SLOW_DOCS_OP_WARN_MS,
    logDocsDiagnostic,
    measureDurationMs,
    nowPerformanceMs,
} from "./app_docs_runtime.js";
import {
    attachPaneToDocument,
    detachPaneFromDocument,
    syncPaneConflictBannerDom,
} from "./document_pane_sync.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile } from "./editor_model.js";
import { recordEntityRevision } from "./save_queue.js";
import { syncSearchActiveSelection } from "./search_inspector_controller.js";
import { expandAncestorFolders, formatErrorMessage } from "./workspace_helpers.js";
import {
    getActiveWindowView,
    openEntityInWorkspace,
    openVaultFileInWorkspace,
} from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").WorkspaceWindowView} WorkspaceWindowView
 */

/**
 * Applies `activeView.scrollTop` (or resets scroll to `0`) on `pane`'s scroll container when no
 * deep-linked block scroll overrides it.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {WorkspaceWindowView | null} activeView Active view state in `pane`.
 */
export function applyActiveViewScrollTop(pane, activeView) {
    const scrollElement = pane.viewport?.workspaceScroll;
    if (!scrollElement || activeView?.highlightedBlockId) {
        return;
    }
    const targetScrollTop =
        activeView !== null && Number.isFinite(activeView.scrollTop) && activeView.scrollTop > 0
            ? Math.round(activeView.scrollTop)
            : 0;
    scrollElement.scrollTop = targetScrollTop;
}

/**
 * Resets entity-specific editor state when clearing `paneId` to an empty window view.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function clearEmptyWindowWorkspaceState(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    pane.loadSequence += 1;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    detachPaneFromDocument(runtime, pane);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    runtime.autocomplete.close();
    pane.activeDetail = null;
    pane.activeInvalidNom = null;
    pane.activeLayer2Validation = null;
    pane.activeNomDiagnostic = null;
    pane.activeRulesetErrors = [];
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.highlightedBlockId = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.lastSavedRawSource = "";
    pane.editMode = false;
    pane.rawMode = false;
    controllers.reactive.hideExternalChangeBanner(pane.paneId);
    if (pane.viewport) {
        pane.viewport.deleteConfirmGroup.hidden = true;
        pane.viewport.workspaceActions.hidden = true;
        if (pane.viewport.docMorePopover) {
            pane.viewport.docMorePopover.hidden = true;
        }
        pane.viewport.docMoreButton?.setAttribute("aria-expanded", "false");
        pane.viewport.moveFileForm.hidden = true;
    }
    controllers.renderer.renderActiveWorkspace(pane.paneId);
    syncSearchActiveSelection(runtime, pane.paneId);
}

/**
 * Opens an invalid `.nom` file directly inside forced Raw mode in `paneId` with its error highlighted.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} paneId Target window ID.
 * @param {OpenedInvalidNomFile} opened Invalid `.nom` payload returned by `openVaultFile`.
 */
export function displayOpenedInvalidNom(
    runtime,
    controllers,
    paneId,
    opened,
    displayOptions = {}
) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { autocomplete, documentStore, state } = runtime;
    pane.loadSequence += 1;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    controllers.renderer.disposeActivePluginHost(pane.paneId);
    autocomplete.close();
    pane.rawTextEditor = null;
    pane.draftTitle = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    if (documentStore) {
        const { instance: doc } = documentStore.acquire(
            { kind: "invalid_nom", relativePath: opened.relativePath },
            pane.viewId
        );
        attachPaneToDocument(runtime, controllers, pane, doc);
        if (doc.status === DOCUMENT_STATES.LOADING) {
            doc.transition({
                detail: null,
                draftFile: null,
                entityId: null,
                invalidNom: opened,
                kind: "invalid_nom",
                lastSavedRawSource: opened.rawNom,
                loadSeq: doc.loadSeq,
                nomDiagnostic: opened.diagnostic,
                relativePath: opened.relativePath,
                renderViews: doc.refCount > 1,
                revision: opened.revision,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                vaultFile: null,
                vaultGeneration: state.vaultGeneration,
            });
        }
    } else {
        pane.activeDetail = null;
        pane.activeLayer2Validation = null;
        pane.activeRulesetErrors = [];
        pane.activeVaultFile = null;
        pane.draftFile = null;
        pane.activeInvalidNom = opened;
        pane.activeNomDiagnostic = opened.diagnostic;
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
    }
    const activeView = getActiveWindowView(state.workspace, pane.paneId);
    pane.editMode = Boolean(activeView?.editMode);
    pane.rawMode = true;
    syncPaneConflictBannerDom(pane);
    if (pane.viewport) {
        pane.viewport.deleteConfirmGroup.hidden = true;
        pane.viewport.workspaceActions.hidden = true;
        if (pane.viewport.docMorePopover) {
            pane.viewport.docMorePopover.hidden = true;
        }
        pane.viewport.docMoreButton?.setAttribute("aria-expanded", "false");
        pane.viewport.moveFileForm.hidden = true;
    }
    if (!displayOptions?.preserveFolderExpansion) {
        expandAncestorFolders(state.expandedFolders, opened.relativePath);
    }
    const hasSharedRawDraft =
        typeof pane.document?.state.draftRawNom === "string" &&
        pane.document.state.draftRawNom !== pane.lastSavedRawSource;
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        scrollToError: true,
        syncRawText: !hasSharedRawDraft,
    });
    if (hasSharedRawDraft && pane.viewport?.rawNomEditor) {
        pane.viewport.rawNomEditor.value = pane.document.state.draftRawNom;
        controllers.save.refreshRawMetrics(pane.paneId);
        controllers.save.syncRawEditorVisuals({ skipLineNumbers: true }, pane.paneId);
    }
    controllers.save.setNotice(
        `Opened invalid .nom file in Raw mode: ${opened.diagnostic.message}`,
        "error"
    );
    syncSearchActiveSelection(runtime, pane.paneId);
}

/**
 * Activates a non-`.nom` vault file view in `paneId` and clears any `.nom` entity draft state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} paneId Target window ID.
 * @param {OpenedVaultFile} opened Vault file descriptor.
 */
export function displayOpenedVaultFile(
    runtime,
    controllers,
    paneId,
    opened,
    displayOptions = {}
) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { autocomplete, documentStore, state } = runtime;
    pane.loadSequence += 1;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    autocomplete.close();
    pane.draftTitle = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    const resourceKind = opened.kind === "raw_text" ? "raw_text" : "vault_file";
    if (documentStore) {
        const { instance: doc } = documentStore.acquire(
            { kind: resourceKind, relativePath: opened.relativePath },
            pane.viewId
        );
        attachPaneToDocument(runtime, controllers, pane, doc);
        if (doc.status === DOCUMENT_STATES.LOADING) {
            doc.transition({
                detail: null,
                draftFile: null,
                entityId: null,
                invalidNom: null,
                kind: resourceKind,
                lastSavedRawSource: "",
                loadSeq: doc.loadSeq,
                nomDiagnostic: null,
                relativePath: opened.relativePath,
                renderViews: doc.refCount > 1,
                revision:
                    "revision" in opened && typeof opened.revision === "string"
                        ? opened.revision
                        : null,
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                vaultFile: opened,
                vaultGeneration: state.vaultGeneration,
            });
        }
    } else {
        pane.activeDetail = null;
        pane.activeInvalidNom = null;
        pane.activeLayer2Validation = null;
        pane.activeNomDiagnostic = null;
        pane.activeRulesetErrors = [];
        pane.draftFile = null;
        pane.activeVaultFile = opened;
    }
    syncPaneConflictBannerDom(pane);
    if (!displayOptions?.preserveFolderExpansion) {
        expandAncestorFolders(state.expandedFolders, opened.relativePath);
    }
    controllers.renderer.renderActiveVaultFilePane(pane.paneId);
    if (
        pane.activeVaultFile?.kind === "raw_text" &&
        typeof pane.document?.state.draftRawText === "string" &&
        pane.rawTextEditor?.textarea
    ) {
        pane.rawTextEditor.textarea.value = pane.document.state.draftRawText;
    }
    applyActiveViewScrollTop(pane, getActiveWindowView(state.workspace, pane.paneId));
    syncSearchActiveSelection(runtime, pane.paneId);
}

/**
 * Loads the active `.nom` document or vault file for `paneId` from the backend with
 * monotonic `pane.loadSequence` cancellation so slower stale loads never overwrite newer navigation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {boolean} [announceBlock] Whether to post a notice when scrolling to a deep-linked block.
 * @param {{ fromRestore?: boolean, preserveFolderExpansion?: boolean }} [loadOptions] Optional restore-mode flags.
 * @returns {Promise<void>}
 */
export async function loadActiveViewFromBackend(
    runtime,
    controllers,
    paneId,
    announceBlock = false,
    loadOptions = {}
) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const { state, transport } = runtime;
    const activeView = getActiveWindowView(state.workspace, pane.paneId);
    if (activeView !== null && activeView.vaultFilePath) {
        await loadVaultFileIntoActiveView(
            runtime,
            controllers,
            activeView.vaultFilePath,
            pane.paneId,
            loadOptions
        );
        return;
    }
    controllers.renderer.disposeActivePluginHost(pane.paneId);
    pane.activeVaultFile = null;
    pane.rawTextEditor = null;

    if (activeView === null || activeView.entityId === null) {
        clearEmptyWindowWorkspaceState(runtime, controllers, pane.paneId);
        applyActiveViewScrollTop(pane, activeView);
        return;
    }

    pane.loadSequence += 1;
    const requestSequence = pane.loadSequence;
    const capturedGeneration = state.vaultGeneration;
    const requestedEntityId = activeView.entityId;
    const documentStore = runtime.documentStore ?? null;

    if (documentStore === null) {
        return;
    }

    const preserveFolderExpansion = Boolean(
        loadOptions?.preserveFolderExpansion || loadOptions?.fromRestore
    );
    const knownPath = state.entityLookup.get(requestedEntityId)?.relativePath ?? null;
    const { created, instance: doc } = documentStore.acquire(
        {
            entityId: requestedEntityId,
            kind: "nom_entity",
            relativePath: knownPath,
        },
        pane.viewId
    );
    attachPaneToDocument(runtime, controllers, pane, doc);

    if (!created && doc.status !== DOCUMENT_STATES.LOADING && doc.state.detail !== null) {
        await finalizeLoadedEntityPane(
            runtime,
            controllers,
            pane,
            activeView,
            doc.state.detail,
            capturedGeneration,
            requestSequence,
            announceBlock,
            preserveFolderExpansion
        );
        return;
    }

    if (!created && doc.inFlightLoadPromise !== null) {
        try {
            await doc.inFlightLoadPromise;
        } catch {
            // Handled below via doc state check.
        }
        if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            return;
        }
        if (doc.state.detail !== null) {
            await finalizeLoadedEntityPane(
                runtime,
                controllers,
                pane,
                activeView,
                doc.state.detail,
                capturedGeneration,
                requestSequence,
                announceBlock,
                preserveFolderExpansion
            );
        }
        return;
    }

    if (doc.status !== DOCUMENT_STATES.LOADING) {
        doc.transition({
            type: DOCUMENT_EVENTS.RELOAD_REQUESTED,
            vaultGeneration: capturedGeneration,
        });
    }
    const docLoadSeq = doc.loadSeq;
    const loadStartMs = nowPerformanceMs(runtime);
    const loadPromise = transport.getEntity(requestedEntityId);
    doc.inFlightLoadPromise = loadPromise;
    doc.inFlightLoadSeq = docLoadSeq;
    try {
        const detail = await loadPromise;
        if (doc.inFlightLoadPromise === loadPromise) {
            doc.inFlightLoadPromise = null;
            doc.inFlightLoadSeq = 0;
        }
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        const durationMs = measureDurationMs(runtime, loadStartMs);
        logDocsDiagnostic(
            runtime,
            durationMs >= SLOW_DOCS_OP_WARN_MS ? "warn" : "trace",
            "docs.pane_load",
            null,
            {
                action: "load_entity",
                blockCount: Array.isArray(detail.file?.entity?.blocks)
                    ? detail.file.entity.blocks.length
                    : 0,
                duration_ms: durationMs,
                entityId: requestedEntityId,
                paneId: pane.paneId,
                status: "ok",
            }
        );
        recordEntityRevision(state, detail);
        doc.transition({
            detail,
            draftFile: cloneNomFile(detail.file),
            entityId: detail.file.entity.id,
            indexStatus: detail.indexStatus ?? detail.stats?.indexStatus ?? "current",
            invalidNom: null,
            kind: "nom_entity",
            lastSavedRawSource: detail.rawNom,
            layer2Validation: detail.validation ?? null,
            loadSeq: docLoadSeq,
            nomDiagnostic: null,
            relativePath: detail.relativePath,
            renderViews: false,
            revision: detail.revision,
            rulesetErrors: detail.rulesetErrors ?? [],
            sourceViewId: pane.viewId,
            type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
            vaultFile: null,
            vaultGeneration: capturedGeneration,
        });
        if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            return;
        }
        await finalizeLoadedEntityPane(
            runtime,
            controllers,
            pane,
            activeView,
            detail,
            capturedGeneration,
            requestSequence,
            announceBlock,
            preserveFolderExpansion
        );
    } catch (error) {
        if (doc.inFlightLoadPromise === loadPromise) {
            doc.inFlightLoadPromise = null;
            doc.inFlightLoadSeq = 0;
        }
        if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            doc.transition({
                code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                loadSeq: docLoadSeq,
                message: formatErrorMessage(error),
                type: DOCUMENT_EVENTS.LOAD_FAILED,
                vaultGeneration: capturedGeneration,
            });
            return;
        }
        const fallbackPath =
            state.entityLookup.get(requestedEntityId)?.relativePath ??
            (pane.activeDetail?.file.entity.id === requestedEntityId
                ? pane.activeDetail.relativePath
                : null);
        if (fallbackPath !== null && typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(fallbackPath);
                if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                    return;
                }
                const loadCurrent = isPaneLoadCurrent(
                    runtime,
                    pane,
                    capturedGeneration,
                    requestSequence
                );
                if (opened.kind === "invalid_nom") {
                    documentStore.rekey(doc, {
                        entityId: null,
                        kind: "invalid_nom",
                        relativePath: opened.relativePath,
                    });
                    if (loadCurrent) {
                        activeView.entityId = null;
                        activeView.vaultFilePath = opened.relativePath;
                        activeView.rawMode = true;
                        displayOpenedInvalidNom(runtime, controllers, pane.paneId, opened, {
                            preserveFolderExpansion,
                        });
                        return;
                    }
                    if (doc.status === DOCUMENT_STATES.LOADING && doc.loadSeq === docLoadSeq) {
                        doc.transition({
                            detail: null,
                            draftFile: null,
                            entityId: null,
                            invalidNom: opened,
                            kind: "invalid_nom",
                            lastSavedRawSource: opened.rawNom,
                            loadSeq: docLoadSeq,
                            nomDiagnostic: opened.diagnostic,
                            relativePath: opened.relativePath,
                            renderViews: true,
                            revision: opened.revision,
                            sourceViewId: null,
                            type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                            vaultFile: null,
                            vaultGeneration: capturedGeneration,
                        });
                    }
                    return;
                }
                if (!loadCurrent) {
                    if (doc.status === DOCUMENT_STATES.LOADING && doc.loadSeq === docLoadSeq) {
                        doc.transition({
                            code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                            loadSeq: docLoadSeq,
                            message: formatErrorMessage(error),
                            type: DOCUMENT_EVENTS.LOAD_FAILED,
                            vaultGeneration: capturedGeneration,
                        });
                    }
                    return;
                }
            } catch {
                // Fall through to report the original load failure.
            }
        }
        if (
            !runtime.disposed &&
            state.vaultGeneration === capturedGeneration &&
            doc.status === DOCUMENT_STATES.LOADING &&
            doc.loadSeq === docLoadSeq
        ) {
            doc.transition({
                code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                loadSeq: docLoadSeq,
                message: formatErrorMessage(error),
                type: DOCUMENT_EVENTS.LOAD_FAILED,
                vaultGeneration: capturedGeneration,
            });
        }
        if (isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            logDocsDiagnostic(runtime, "error", "docs.load_failed", error, {
                action: "load_entity",
                entityId: requestedEntityId,
                paneId: pane.paneId,
            });
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Resolves and renders a non-`.nom` vault file inside `paneId`, guarding against
 * superseded loads via monotonic `pane.loadSequence` and `state.vaultGeneration`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {{ fromRestore?: boolean, preserveFolderExpansion?: boolean }} [loadOptions] Optional restore-mode flags preventing automatic OS launches.
 * @returns {Promise<void>}
 */
export async function loadVaultFileIntoActiveView(
    runtime,
    controllers,
    relativePath,
    paneId,
    loadOptions = {}
) {
    const pane = runtime.getPane(paneId);
    if (pane === null || typeof runtime.transport.openVaultFile !== "function") {
        return;
    }
    const preserveFolderExpansion = Boolean(
        loadOptions?.preserveFolderExpansion || loadOptions?.fromRestore
    );
    const existingDoc = runtime.documentStore?.findByPath(relativePath) ?? null;
    if (
        existingDoc !== null &&
        existingDoc.status !== DOCUMENT_STATES.LOADING &&
        existingDoc.vaultGeneration === runtime.state.vaultGeneration
    ) {
        if (existingDoc.state.kind === "invalid_nom" && existingDoc.state.invalidNom !== null) {
            displayOpenedInvalidNom(
                runtime,
                controllers,
                pane.paneId,
                existingDoc.state.invalidNom,
                { preserveFolderExpansion }
            );
            return;
        }
        if (existingDoc.state.vaultFile !== null) {
            displayOpenedVaultFile(
                runtime,
                controllers,
                pane.paneId,
                existingDoc.state.vaultFile,
                { preserveFolderExpansion }
            );
            return;
        }
    }
    pane.loadSequence += 1;
    const requestSequence = pane.loadSequence;
    const capturedGeneration = runtime.state.vaultGeneration;
    const existingLoadingDoc =
        existingDoc !== null &&
        existingDoc.status === DOCUMENT_STATES.LOADING &&
        existingDoc.vaultGeneration === capturedGeneration
            ? existingDoc
            : null;
    const existingLoadSeq = existingLoadingDoc?.loadSeq ?? 0;

    const loadStartMs = nowPerformanceMs(runtime);
    try {
        const opened = await runtime.transport.openVaultFile(relativePath);
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }
        const durationMs = measureDurationMs(runtime, loadStartMs);
        logDocsDiagnostic(
            runtime,
            durationMs >= SLOW_DOCS_OP_WARN_MS ? "warn" : "trace",
            "docs.pane_load",
            null,
            {
                action: "load_vault_file",
                duration_ms: durationMs,
                kind: opened.kind,
                paneId: pane.paneId,
                status: "ok",
            }
        );
        const loadCurrent = isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence);
        if (opened.kind === "nom_entity") {
            if (
                existingLoadingDoc !== null &&
                existingLoadingDoc.status === DOCUMENT_STATES.LOADING &&
                existingLoadingDoc.loadSeq === existingLoadSeq
            ) {
                recordEntityRevision(runtime.state, opened.detail);
                const targetEntityId = opened.detail.file.entity.id;
                const collidingDoc = runtime.documentStore?.findByEntityId(targetEntityId) ?? null;
                if (collidingDoc === null || collidingDoc === existingLoadingDoc) {
                    runtime.documentStore?.rekey(existingLoadingDoc, {
                        entityId: targetEntityId,
                        kind: "nom_entity",
                        relativePath: opened.detail.relativePath,
                    });
                }
                existingLoadingDoc.transition({
                    detail: opened.detail,
                    draftFile: cloneNomFile(opened.detail.file),
                    entityId: targetEntityId,
                    indexStatus:
                        opened.detail.indexStatus ?? opened.detail.stats?.indexStatus ?? "current",
                    invalidNom: null,
                    kind: "nom_entity",
                    lastSavedRawSource: opened.detail.rawNom,
                    layer2Validation: opened.detail.validation ?? null,
                    loadSeq: existingLoadSeq,
                    nomDiagnostic: null,
                    relativePath: opened.detail.relativePath,
                    renderViews: true,
                    revision: opened.detail.revision,
                    rulesetErrors: opened.detail.rulesetErrors ?? [],
                    sourceViewId: loadCurrent ? pane.viewId : null,
                    type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                    vaultFile: null,
                    vaultGeneration: capturedGeneration,
                });
            }
            if (loadCurrent) {
                const activeView = getActiveWindowView(runtime.state.workspace, pane.paneId);
                if (activeView !== null && activeView.vaultFilePath === relativePath) {
                    activeView.entityId = opened.detail.file.entity.id;
                    activeView.vaultFilePath = null;
                }
                await openEntityById(runtime, controllers, opened.detail.file.entity.id, null, {
                    paneId: pane.paneId,
                    preserveFolderExpansion,
                });
            }
            return;
        }
        if (!loadCurrent) {
            if (
                existingLoadingDoc !== null &&
                existingLoadingDoc.status === DOCUMENT_STATES.LOADING &&
                existingLoadingDoc.loadSeq === existingLoadSeq
            ) {
                if (opened.kind === "invalid_nom") {
                    existingLoadingDoc.transition({
                        detail: null,
                        draftFile: null,
                        entityId: null,
                        invalidNom: opened,
                        kind: "invalid_nom",
                        lastSavedRawSource: opened.rawNom,
                        loadSeq: existingLoadSeq,
                        nomDiagnostic: opened.diagnostic,
                        relativePath: opened.relativePath,
                        renderViews: true,
                        revision: opened.revision,
                        sourceViewId: null,
                        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                        vaultFile: null,
                        vaultGeneration: capturedGeneration,
                    });
                } else if (opened.kind !== "external_open") {
                    existingLoadingDoc.transition({
                        detail: null,
                        draftFile: null,
                        entityId: null,
                        invalidNom: null,
                        kind: opened.kind === "raw_text" ? "raw_text" : "vault_file",
                        lastSavedRawSource: "",
                        loadSeq: existingLoadSeq,
                        nomDiagnostic: null,
                        relativePath: opened.relativePath,
                        renderViews: true,
                        revision:
                            "revision" in opened && typeof opened.revision === "string"
                                ? opened.revision
                                : null,
                        sourceViewId: null,
                        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                        vaultFile: opened,
                        vaultGeneration: capturedGeneration,
                    });
                } else {
                    existingLoadingDoc.transition({
                        code: null,
                        loadSeq: existingLoadSeq,
                        message: "Load superseded before completion.",
                        type: DOCUMENT_EVENTS.LOAD_FAILED,
                        vaultGeneration: capturedGeneration,
                    });
                }
            }
            return;
        }
        if (opened.kind === "invalid_nom") {
            displayOpenedInvalidNom(runtime, controllers, pane.paneId, opened, {
                preserveFolderExpansion,
            });
            return;
        }
        if (opened.kind === "external_open") {
            if (loadOptions?.fromRestore) {
                displayOpenedVaultFile(
                    runtime,
                    controllers,
                    pane.paneId,
                    buildExternalFallbackFile(opened),
                    { preserveFolderExpansion }
                );
                return;
            }
            const outcome = await launchExternalVaultFile(runtime, opened);
            if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
                if (
                    !runtime.disposed &&
                    runtime.state.vaultGeneration === capturedGeneration &&
                    existingLoadingDoc !== null &&
                    existingLoadingDoc.status === DOCUMENT_STATES.LOADING &&
                    existingLoadingDoc.loadSeq === existingLoadSeq
                ) {
                    existingLoadingDoc.transition({
                        code: null,
                        loadSeq: existingLoadSeq,
                        message: "Load superseded before completion.",
                        type: DOCUMENT_EVENTS.LOAD_FAILED,
                        vaultGeneration: capturedGeneration,
                    });
                }
                return;
            }
            displayOpenedVaultFile(
                runtime,
                controllers,
                pane.paneId,
                buildExternalFallbackFile(opened),
                { preserveFolderExpansion }
            );
            if (outcome.ok) {
                controllers.save.setNotice(
                    `Opened ${opened.fileName || opened.relativePath} externally.`,
                    "info"
                );
            } else {
                controllers.save.setNotice(formatErrorMessage(outcome.error), "error");
            }
            return;
        }
        displayOpenedVaultFile(runtime, controllers, pane.paneId, opened, {
            preserveFolderExpansion,
        });
    } catch (error) {
        if (!runtime.disposed && runtime.state.vaultGeneration === capturedGeneration) {
            const failedDoc =
                existingLoadingDoc ?? runtime.documentStore?.findByPath(relativePath) ?? null;
            if (failedDoc !== null && failedDoc.status === DOCUMENT_STATES.LOADING) {
                failedDoc.transition({
                    code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                    loadSeq: failedDoc === existingLoadingDoc ? existingLoadSeq : failedDoc.loadSeq,
                    message: formatErrorMessage(error),
                    type: DOCUMENT_EVENTS.LOAD_FAILED,
                    vaultGeneration: capturedGeneration,
                });
            }
            if (isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
                logDocsDiagnostic(runtime, "error", "docs.load_failed", error, {
                    action: "load_vault_file",
                    paneId: pane.paneId,
                    relativePath,
                });
                controllers.save.setNotice(formatErrorMessage(error), "error");
            }
        }
    }
}

/**
 * Opens a `.nom` entity by ID in the target window or spawns a new tiled window when requested or none is open.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} entityId Stable entity ID.
 * @param {string | null} blockId Optional block ID to highlight and scroll into view.
 * @param {{ announceBlock?: boolean, inNewWindow?: boolean, paneId?: string, placement?: "auto" | "bottom" | "right", preserveFolderExpansion?: boolean }} [openOptions] Window opening options.
 * @returns {Promise<void>}
 */
export async function openEntityById(runtime, controllers, entityId, blockId, openOptions = {}) {
    const { shell, state } = runtime;
    const explicitPaneId =
        typeof openOptions.paneId === "string" && openOptions.paneId.length > 0
            ? openOptions.paneId
            : null;
    if (Boolean(openOptions.inNewWindow)) {
        controllers.navigation.openEntityInNewWindow(
            entityId,
            openOptions.placement ?? "auto",
            explicitPaneId ?? undefined,
            blockId ?? null,
            openOptions.announceBlock ?? blockId !== null
        );
        return;
    }

    const targetPane = runtime.getPane(explicitPaneId);
    if (targetPane === null) {
        if (explicitPaneId !== null) {
            return;
        }
        shell.spawnWindow("app-docs:documents", {
            launchParams: {
                announceBlock: openOptions.announceBlock ?? blockId !== null,
                editMode: false,
                entityId,
                highlightedBlockId: blockId ?? null,
                rawMode: false,
                vaultFilePath: null,
            },
        });
        return;
    }

    const targetPaneId = targetPane.paneId;
    const capturedGeneration = state.vaultGeneration;
    const isSwitchingEntity =
        targetPane.activeInvalidNom !== null ||
        targetPane.activeVaultFile !== null ||
        (targetPane.activeDetail !== null && targetPane.activeDetail.file.entity.id !== entityId);
    if (isSwitchingEntity && !(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(targetPaneId)
    ) {
        return;
    }

    shell.focusWindow(targetPaneId);
    const result = openEntityInWorkspace(state.workspace, entityId, {
        blockId,
        paneId: targetPaneId,
    });
    if (!result.opened || result.paneId === null) {
        return;
    }
    await loadActiveViewFromBackend(
        runtime,
        controllers,
        result.paneId,
        openOptions.announceBlock ?? blockId !== null,
        { preserveFolderExpansion: Boolean(openOptions.preserveFolderExpansion) }
    );
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(result.paneId)
    ) {
        return;
    }
    runtime.markSessionStateDirty();
}

/**
 * Routes a clicked vault file through native `.nom`, authoritative `shell.openVaultFile` routing,
 * external OS launch, or tiled workspace windows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ fromShellRouter?: boolean, inNewWindow?: boolean, opened?: (OpenedVaultFile & { alwaysOpenExternally?: boolean }) | null, paneId?: string, placement?: "auto" | "bottom" | "right", preserveFolderExpansion?: boolean }} [openOptions] Window opening options.
 * @returns {Promise<void>}
 */
export async function openVaultFileByPath(runtime, controllers, relativePath, openOptions = {}) {
    const { shell, state, transport } = runtime;
    const preloaded = openOptions.opened ?? null;
    const inNewWindow = Boolean(openOptions.inNewWindow);
    const placement = openOptions.placement ?? "auto";
    const explicitPaneId =
        typeof openOptions.paneId === "string" && openOptions.paneId.length > 0
            ? openOptions.paneId
            : null;
    const targetPane = runtime.getPane(explicitPaneId);
    if (!inNewWindow && targetPane === null && explicitPaneId !== null) {
        return;
    }
    const isNomPath =
        typeof relativePath === "string" && relativePath.trim().toLowerCase().endsWith(".nom");
    if (
        preloaded === null &&
        !openOptions.fromShellRouter &&
        !isNomPath &&
        typeof shell.openVaultFile === "function"
    ) {
        if (!inNewWindow && targetPane !== null) {
            shell.focusWindow?.(targetPane.paneId);
        }
        await shell.openVaultFile(relativePath, {
            newWindow: inNewWindow,
            placement,
            targetWindowId: targetPane?.paneId,
        });
        return;
    }
    if (preloaded === null && typeof transport.openVaultFile !== "function") {
        return;
    }
    const capturedGeneration = state.vaultGeneration;

    try {
        const opened = preloaded ?? (await transport.openVaultFile(relativePath));
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (opened.kind === "nom_entity") {
            await openEntityById(
                runtime,
                controllers,
                opened.detail.file.entity.id,
                null,
                openOptions
            );
            return;
        }
        if (opened.kind === "external_open") {
            const outcome = await launchExternalVaultFile(runtime, opened);
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            if (outcome.ok) {
                controllers.save.setNotice(
                    `Opened ${opened.fileName || opened.relativePath} externally.`,
                    "info"
                );
                return;
            }
            await openExternalFallbackView(
                runtime,
                controllers,
                relativePath,
                opened,
                outcome.error,
                openOptions
            );
            return;
        }
        if (
            opened.kind === "plugin_handled" &&
            typeof opened.handler?.windowSlot === "string" &&
            opened.handler.windowSlot.length > 0 &&
            shell.openFileHandlerWindow?.(opened, {
                newWindow: inNewWindow,
                placement,
                targetWindowId: targetPane?.paneId,
            }) === true
        ) {
            return;
        }
        if (inNewWindow || targetPane === null) {
            spawnWindowForVaultFile(runtime, controllers, relativePath, opened, {
                placement,
                targetWindowId: targetPane?.paneId,
            });
            return;
        }
        const targetPaneId = targetPane.paneId;
        if (!runtime.windows.has(targetPaneId)) {
            return;
        }
        if (!(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
            return;
        }
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            !runtime.windows.has(targetPaneId)
        ) {
            return;
        }
        shell.focusWindow(targetPaneId);
        const result = openVaultFileInWorkspace(state.workspace, relativePath, {
            paneId: targetPaneId,
        });
        if (!result.opened || result.paneId === null) {
            return;
        }
        if (opened.kind === "invalid_nom") {
            displayOpenedInvalidNom(runtime, controllers, result.paneId, opened, {
                preserveFolderExpansion: Boolean(openOptions.preserveFolderExpansion),
            });
        } else {
            displayOpenedVaultFile(runtime, controllers, result.paneId, opened, {
                preserveFolderExpansion: Boolean(openOptions.preserveFolderExpansion),
            });
        }
        runtime.markSessionStateDirty();
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            logDocsDiagnostic(runtime, "error", "docs.load_failed", error, {
                action: "open_vault_file",
                paneId: targetPane?.paneId,
                relativePath,
            });
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Converts an `external_open` vault file descriptor into an inspectable binary fallback record.
 * @param {OpenedExternalOpenFile} opened Vault file descriptor returned by `openVaultFile`.
 * @returns {OpenedBinaryUnsupportedFile & { alwaysOpenExternally: boolean }}
 */
function buildExternalFallbackFile(opened) {
    return {
        alwaysOpenExternally: true,
        detectedType: opened.detectedType || "Binary data",
        extension: opened.extension ?? null,
        fileName: opened.fileName || opened.relativePath,
        folderPath: opened.folderPath ?? "",
        isKnownExtension: Boolean(opened.extension),
        kind: "binary_unsupported",
        relativePath: opened.relativePath,
        sizeBytes: opened.sizeBytes,
        syncRules: opened.syncRules ?? null,
    };
}

/**
 * Finalizes window rendering, search refresh, scroll restoration, and shared draft projection once a
 * `.nom` entity's `DocumentInstance` is hydrated.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {WorkspaceWindowView} activeView Active view state in `pane`.
 * @param {EntityDetail} detail Hydrated entity detail.
 * @param {number} capturedGeneration Vault generation captured when the load began.
 * @param {number} requestSequence Monotonic load sequence captured when the load began.
 * @param {boolean} announceBlock Whether to announce a deep-linked block scroll.
 * @returns {Promise<void>}
 */
async function finalizeLoadedEntityPane(
    runtime,
    controllers,
    pane,
    activeView,
    detail,
    capturedGeneration,
    requestSequence,
    announceBlock,
    preserveFolderExpansion = false
) {
    const { autocomplete, state } = runtime;
    controllers.save.clearRawValidationTimer(pane.paneId);
    autocomplete.close();
    pane.highlightedBlockId = activeView.highlightedBlockId;
    pane.editMode = Boolean(activeView.editMode);
    pane.rawMode = Boolean(activeView.rawMode);
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    syncPaneConflictBannerDom(pane);
    if (pane.viewport) {
        pane.viewport.deleteConfirmGroup.hidden = true;
        pane.viewport.workspaceActions.hidden = true;
        if (pane.viewport.docMorePopover) {
            pane.viewport.docMorePopover.hidden = true;
        }
        pane.viewport.docMoreButton?.setAttribute("aria-expanded", "false");
        pane.viewport.moveFileForm.hidden = true;
    }
    if (!preserveFolderExpansion) {
        expandAncestorFolders(state.expandedFolders, detail.relativePath);
    }
    const sharedRawDraft = pane.document?.state.draftRawNom ?? null;
    const hasSharedRawDraft =
        typeof sharedRawDraft === "string" && sharedRawDraft !== pane.lastSavedRawSource;
    controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: !hasSharedRawDraft });
    if (hasSharedRawDraft && pane.viewport?.rawNomEditor) {
        pane.viewport.rawNomEditor.value = sharedRawDraft;
        controllers.save.refreshRawMetrics(pane.paneId);
        controllers.save.syncRawEditorVisuals({ skipLineNumbers: true }, pane.paneId);
    }
    syncSearchActiveSelection(runtime, pane.paneId);
    const pendingRender = pane.displayRenderPromise;
    if (!pane.rawMode && pendingRender && typeof pendingRender.then === "function") {
        try {
            await pendingRender;
        } catch {
            // Display mount errors are handled inside display_view; still verify load currency below.
        }
        if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            return;
        }
    }
    if (activeView.highlightedBlockId !== null) {
        controllers.explorer.scrollToBlock(activeView.highlightedBlockId, pane.paneId);
        if (announceBlock) {
            controllers.save.setNotice(
                `Opened ${detail.file.entity.id}:${activeView.highlightedBlockId}.`,
                "info"
            );
        }
    } else {
        applyActiveViewScrollTop(pane, activeView);
    }
}

/**
 * Returns true when an asynchronous load still matches the live runtime, mounted window, vault generation, and window sequence.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {number} capturedGeneration Vault generation captured when the load began.
 * @param {number} requestSequence Monotonic load sequence captured when the load began.
 * @returns {boolean}
 */
function isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence) {
    return (
        !runtime.disposed &&
        runtime.windows.get(pane.paneId) === pane &&
        runtime.state.vaultGeneration === capturedGeneration &&
        pane.loadSequence === requestSequence
    );
}

/**
 * Invokes OS external handoff for a vault file and returns a structured result without throwing.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {OpenedVaultFile} opened Vault file descriptor.
 * @returns {Promise<{ error: unknown, ok: boolean }>}
 */
async function launchExternalVaultFile(runtime, opened) {
    if (typeof runtime.transport.openFileExternally !== "function") {
        return {
            error: new Error("Opening files externally is unavailable in this environment."),
            ok: false,
        };
    }
    try {
        await runtime.transport.openFileExternally(opened.relativePath);
        return { error: null, ok: true };
    } catch (error) {
        logDocsDiagnostic(runtime, "warn", "docs.load_failed", error, {
            action: "external_open",
            relativePath: opened.relativePath,
        });
        return { error, ok: false };
    }
}

/**
 * Opens a fallback binary file view when external OS launch fails for an `external_open` file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {OpenedExternalOpenFile} opened Original `openVaultFile` response.
 * @param {unknown} error External launch failure.
 * @param {{ inNewWindow?: boolean, paneId?: string, placement?: "auto" | "bottom" | "right" }} openOptions Window opening options.
 * @returns {Promise<void>}
 */
async function openExternalFallbackView(
    runtime,
    controllers,
    relativePath,
    opened,
    error,
    openOptions
) {
    const { shell, state } = runtime;
    const fallbackFile = buildExternalFallbackFile(opened);
    const targetPane = runtime.getPane(openOptions.paneId ?? null);
    if (Boolean(openOptions.inNewWindow)) {
        spawnWindowForVaultFile(runtime, controllers, relativePath, fallbackFile, {
            placement: openOptions.placement ?? "auto",
            targetWindowId: targetPane?.paneId,
        });
        controllers.save.setNotice(formatErrorMessage(error), "error");
        return;
    }
    if (targetPane === null) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
        return;
    }
    const targetPaneId = targetPane.paneId;
    const capturedGeneration = state.vaultGeneration;
    if (!(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(targetPaneId)
    ) {
        return;
    }
    shell.focusWindow(targetPaneId);
    const fallbackView = openVaultFileInWorkspace(state.workspace, relativePath, {
        paneId: targetPaneId,
    });
    if (!fallbackView.opened || fallbackView.paneId === null) {
        return;
    }
    displayOpenedVaultFile(runtime, controllers, fallbackView.paneId, fallbackFile);
    controllers.save.setNotice(formatErrorMessage(error), "error");
    runtime.markSessionStateDirty();
}

/**
 * Spawns a new tiled `app-docs:documents` window pre-seeded with an already-opened vault file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {(OpenedVaultFile & { alwaysOpenExternally?: boolean }) | OpenedInvalidNomFile} opened Preloaded file payload.
 * @param {{ placement?: "auto" | "bottom" | "right", targetWindowId?: string }} spawnOptions Spawn placement options.
 */
function spawnWindowForVaultFile(runtime, controllers, relativePath, opened, spawnOptions) {
    runtime.preloadedVaultFilesByPath?.set(relativePath, opened);
    const spawnedId = runtime.shell.spawnWindow("app-docs:documents", {
        launchParams: {
            editMode: false,
            entityId: null,
            highlightedBlockId: null,
            rawMode: opened.kind === "invalid_nom",
            vaultFilePath: relativePath,
        },
        placement: spawnOptions.placement ?? "auto",
        targetWindowId: spawnOptions.targetWindowId,
    });
    if (spawnedId === null) {
        runtime.preloadedVaultFilesByPath?.delete(relativePath);
        controllers.save.setNotice("Could not open new window.", "error");
        return;
    }
    runtime.markSessionStateDirty();
}
