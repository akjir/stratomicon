// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Bridges per-pane viewport runtimes (`left` / `right`) to shared `DocumentInstance` records
 * in `DocumentStore`, projecting document lifecycle state onto panes and broadcasting split-view
 * edits, saves, reloads, and conflict banners without duplicating document state.
 */

import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile, extractTitleFromRelativePath, nomFilesEqual } from "./editor_model.js";
import { getActiveWindowView } from "./workspace_model.js";

/**
 * @typedef {import("./document_state_machine.js").DocumentTransitionEvent} DocumentTransitionEvent
 * @typedef {import("./document_state_machine.js").DocumentTransitionResult} DocumentTransitionResult
 * @typedef {import("./document_store.js").DocumentInstance} DocumentInstance
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Binds `pane` to a shared `DocumentInstance`, subscribing `pane` to lifecycle updates and
 * releasing any previously retained document on `pane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {DocumentInstance} doc Shared document instance to retain.
 */
export function attachPaneToDocument(runtime, controllers, pane, doc) {
    if (pane.document === doc && pane.documentUnsubscribe !== null) {
        doc.retain(pane.viewId);
        pane.documentKey = doc.key;
        projectDocumentToPane(pane, doc);
        syncPaneConflictBannerDom(pane);
        return;
    }
    doc.retain(pane.viewId);
    if (pane.document !== null && pane.document !== doc) {
        detachPaneFromDocument(runtime, pane);
    } else if (pane.documentUnsubscribe !== null) {
        pane.documentUnsubscribe();
        pane.documentUnsubscribe = null;
    }
    pane.document = doc;
    pane.documentKey = doc.key;
    pane.documentUnsubscribe = doc.subscribe((instance, result, event) => {
        handleDocumentUpdateForPane(runtime, controllers, pane, instance, result, event);
    });
    projectDocumentToPane(pane, doc);
    syncPaneConflictBannerDom(pane);
}

/**
 * Unsubscribes `pane` from its currently retained `DocumentInstance` and decrements its refCount,
 * transitioning the document to `Closed` when `pane` was the final active view.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
export function detachPaneFromDocument(runtime, pane) {
    const previousDoc = pane.document;
    if (pane.documentUnsubscribe !== null) {
        pane.documentUnsubscribe();
        pane.documentUnsubscribe = null;
    }
    pane.document = null;
    pane.documentKey = null;
    if (previousDoc !== null) {
        if (runtime.documentStore) {
            runtime.documentStore.release(previousDoc, pane.viewId);
        } else {
            previousDoc.release(pane.viewId);
        }
    }
}

/**
 * Returns every visible pane currently attached to `doc`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {DocumentInstance} doc Target shared document instance.
 * @returns {Array<AppBasePaneRuntime>}
 */
export function getPanesForDocument(runtime, doc) {
    return runtime.getVisiblePanes().filter((pane) => pane.document === doc);
}

/**
 * Projects shared document fields from `doc.state` onto `pane`'s read-only view fields.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {DocumentInstance} doc Shared document instance.
 */
export function projectDocumentToPane(pane, doc) {
    const docState = doc.state;
    pane.documentKey = doc.key;
    pane.activeDetail = docState.detail;
    pane.activeInvalidNom = docState.invalidNom;
    pane.activeVaultFile = docState.vaultFile;
    pane.activeLayer2Validation = docState.layer2Validation;
    pane.activeNomDiagnostic = docState.nomDiagnostic;
    pane.activeRulesetErrors = docState.rulesetErrors;
    pane.draftFile = docState.draftFile;
    pane.lastSavedRawSource = docState.lastSavedRawSource;
    pane.externalChangeConflict = docState.conflict !== null ? { ...docState.conflict } : null;
}

/**
 * Checks whether any pane retaining `doc` currently has uncommitted local edits in its DOM or draft
 * buffers and, if `doc` is still `Clean`, transitions `doc` via `LOCAL_EDIT` (`Clean -> Dirty`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {DocumentInstance} doc Shared document instance.
 * @param {{ checkLivePanesOnly?: boolean }} [options] When `checkLivePanesOnly` is true, returns false if no retaining pane currently has live edits.
 * @returns {boolean} True when any retaining pane holds unsaved edits.
 */
export function reconcileDocumentDirtyFromPanes(runtime, controllers, doc, options = {}) {
    const retainingPanes = getPanesForDocument(runtime, doc);
    for (const pane of retainingPanes) {
        if (pane.activeVaultFile?.kind === "raw_text" && pane.rawTextEditor?.isDirty()) {
            const rawText = pane.rawTextEditor.getContent();
            if (doc.status === DOCUMENT_STATES.CLEAN || doc.status === DOCUMENT_STATES.ERROR) {
                doc.transition({
                    draftRawText: rawText,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.LOCAL_EDIT,
                    vaultGeneration: runtime.state.vaultGeneration,
                });
            }
            return true;
        }
        if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
            const isDirty = isSinglePaneLocallyDirty(runtime, controllers, pane);
            if (isDirty) {
                if (doc.status === DOCUMENT_STATES.CLEAN || doc.status === DOCUMENT_STATES.ERROR) {
                    const editPayload = {
                        sourceViewId: pane.viewId,
                        type: DOCUMENT_EVENTS.LOCAL_EDIT,
                        vaultGeneration: runtime.state.vaultGeneration,
                    };
                    if (pane.rawMode && pane.viewport?.rawNomEditor) {
                        editPayload.draftRawNom = pane.viewport.rawNomEditor.value;
                    } else if (pane.draftFile !== null) {
                        editPayload.draftFile = pane.draftFile;
                    }
                    doc.transition(editPayload);
                }
                return true;
            }
        }
    }
    return options.checkLivePanesOnly ? false : doc.isDirty();
}

/**
 * Synchronizes `pane.viewport.externalChangeBanner` DOM visibility and text from `pane.externalChangeConflict`.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
export function syncPaneConflictBannerDom(pane) {
    const viewport = pane.viewport;
    if (!viewport?.externalChangeBanner) {
        return;
    }
    const conflict = pane.externalChangeConflict;
    if (conflict === null) {
        viewport.externalChangeBanner.hidden = true;
        return;
    }
    viewport.externalChangeMessage.textContent =
        conflict.message ??
        (conflict.deleted
            ? "This file was deleted outside the editor. Unsaved local edits are preserved."
            : "This file changed outside the editor. Unsaved local edits are preserved.");
    viewport.externalChangeReloadButton.hidden = Boolean(conflict.deleted);
    viewport.externalChangeBanner.hidden = false;
    if (viewport.stubTemplateBar) {
        viewport.stubTemplateBar.hidden = true;
    }
}

/**
 * Synchronizes a subscribed `pane` whenever its shared `DocumentInstance` transitions or updates metadata.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Subscribed viewport pane runtime.
 * @param {DocumentInstance} doc Shared document instance.
 * @param {DocumentTransitionResult} result Completed transition outcome.
 * @param {DocumentTransitionEvent} event Dispatched event.
 */
function handleDocumentUpdateForPane(runtime, controllers, pane, doc, result, event) {
    if (runtime.disposed || pane.document !== doc) {
        return;
    }
    const isOriginView = event.sourceViewId === pane.viewId;
    const prevEditedBlock =
        event.type === DOCUMENT_EVENTS.SAVE_SUCCEEDED &&
        !isOriginView &&
        pane.inlineTarget?.kind === "block" &&
        typeof pane.inlineTarget.blockId === "string"
            ? (pane.draftFile?.entity?.blocks?.find(
                  (block) => block.id === pane.inlineTarget?.blockId
              ) ?? null)
            : null;
    projectDocumentToPane(pane, doc);
    syncPaneConflictBannerDom(pane);
    if (
        result.fromState === DOCUMENT_STATES.CONFLICT ||
        result.toState === DOCUMENT_STATES.CONFLICT ||
        event.type === DOCUMENT_EVENTS.CONFLICT_RESOLVED
    ) {
        controllers.conflict?.syncIndicators();
    }

    if (result.toState === DOCUMENT_STATES.CLOSED) {
        return;
    }

    if (
        event.type === DOCUMENT_EVENTS.LOCAL_EDIT ||
        event.type === DOCUMENT_EVENTS.CONFLICT_RESOLVED
    ) {
        if (!isOriginView) {
            syncSiblingViewOnLocalEdit(controllers, pane, doc, event);
        }
        return;
    }

    if (event.type === DOCUMENT_EVENTS.SAVE_SUCCEEDED) {
        if (!isOriginView) {
            syncSiblingViewOnSaveSucceeded(runtime, controllers, pane, doc, result, prevEditedBlock);
        }
        if (
            typeof result.deferredExternalRevision === "string" &&
            result.deferredExternalRevision.length > 0 &&
            doc.status === DOCUMENT_STATES.CLEAN
        ) {
            triggerDeferredExternalReload(
                runtime,
                controllers,
                doc,
                result.deferredExternalRevision
            );
        }
        return;
    }

    if (event.type === DOCUMENT_EVENTS.LOAD_SUCCEEDED) {
        if (!isOriginView && event.renderViews !== false) {
            syncViewOnLoadSucceeded(runtime, controllers, pane, doc);
        }
        if (
            typeof result.deferredExternalRevision === "string" &&
            result.deferredExternalRevision.length > 0 &&
            doc.status === DOCUMENT_STATES.CLEAN
        ) {
            triggerDeferredExternalReload(
                runtime,
                controllers,
                doc,
                result.deferredExternalRevision
            );
        }
        return;
    }

    if (event.type === "METADATA_UPDATED" && !isOriginView) {
        syncSiblingViewOnMetadataUpdated(controllers, pane, doc);
    }
}

/**
 * Checks whether a single pane holds uncommitted local edits in its live editor controls.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {boolean}
 */
function isSinglePaneLocallyDirty(runtime, controllers, pane) {
    if (!pane.editMode) {
        return false;
    }
    if (pane.rawMode) {
        return (
            pane.viewport !== null &&
            pane.viewport.rawNomEditor.value !== pane.lastSavedRawSource
        );
    }
    if (
        pane.activeDetail !== null &&
        pane.draftFile !== null &&
        !nomFilesEqual(pane.draftFile, pane.activeDetail.file)
    ) {
        return true;
    }
    if (
        pane.activeDetail !== null &&
        pane.inlineTarget?.kind === "title" &&
        typeof pane.draftTitle === "string"
    ) {
        const savedTitle =
            typeof pane.activeDetail.title === "string" && pane.activeDetail.title.length > 0
                ? pane.activeDetail.title
                : extractTitleFromRelativePath(pane.activeDetail.relativePath);
        if (pane.draftTitle.trim() !== savedTitle) {
            return true;
        }
    }
    if (pane.activeDetail !== null && pane.inlineTarget?.kind === "aliases") {
        const rawAlias =
            pane.viewport?.displayPane?.querySelector?.(".inline-alias-input")?.value ?? "";
        if (typeof rawAlias === "string" && rawAlias.trim().length > 0) {
            return true;
        }
    }
    if (pane.activeDetail !== null && pane.inlineTarget?.kind === "tags") {
        const rawTags =
            pane.viewport?.displayPane?.querySelector?.(".inline-tag-input")?.value ?? "";
        if (typeof rawTags === "string" && rawTags.trim().length > 0) {
            return true;
        }
    }
    void runtime;
    void controllers;
    return false;
}

/**
 * Re-renders a sibling pane's workspace while preserving its Display scroll offset across async block renders.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Sibling viewport pane runtime.
 * @param {{ focusInlineTarget?: boolean, scrollToError?: boolean, syncRawText?: boolean }} [renderOptions] Render options.
 */
function renderSiblingDisplayPreservingScroll(controllers, pane, renderOptions = {}) {
    const scrollElement = pane.viewport?.workspaceScroll ?? null;
    const savedScrollTop =
        scrollElement !== null && Number.isFinite(scrollElement.scrollTop)
            ? scrollElement.scrollTop
            : null;
    controllers.renderer?.renderActiveWorkspace(pane.paneId, renderOptions);
    if (savedScrollTop === null || pane.rawMode) {
        return;
    }
    scrollElement.scrollTop = savedScrollTop;
    const expectedRenderSeq = pane.displayRenderSeq;
    const renderPromise = pane.displayRenderPromise;
    if (renderPromise !== null && typeof renderPromise.then === "function") {
        void renderPromise.then(() => {
            if (
                pane.displayRenderSeq === expectedRenderSeq &&
                pane.viewport?.workspaceScroll === scrollElement
            ) {
                scrollElement.scrollTop = savedScrollTop;
            }
        });
    }
}

/**
 * Synchronizes a sibling pane's window-shell dirty indicator (via shell meta sync when wired, or directly).
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Sibling viewport pane runtime.
 * @param {boolean} isDirty Whether the shared document currently holds unsaved changes.
 */
function syncSiblingDirtyIndicator(controllers, pane, isDirty) {
    if (typeof controllers.navigation?.syncWindowShellMeta === "function") {
        controllers.navigation.syncWindowShellMeta(pane.paneId);
    } else {
        pane.windowShell?.setDirty?.(isDirty);
    }
}

/**
 * Mirrors a local edit made in another split view onto `pane` without disturbing `pane`'s own mode.
 * Skips full sibling Display rebuilds when only `draftRawNom` changed, since Raw typing does not
 * alter the rendered structured AST until explicit Save.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Sibling viewport pane runtime.
 * @param {DocumentInstance} doc Shared document instance.
 * @param {DocumentTransitionEvent} event Dispatched edit event.
 */
function syncSiblingViewOnLocalEdit(controllers, pane, doc, event) {
    const docState = doc.state;
    if (pane.rawMode && typeof docState.draftRawNom === "string" && pane.viewport?.rawNomEditor) {
        const textarea = pane.viewport.rawNomEditor;
        if (textarea.value !== docState.draftRawNom) {
            updateTextareaPreservingSelection(textarea, docState.draftRawNom);
            controllers.save?.refreshRawMetrics(pane.paneId);
            controllers.save?.syncRawEditorVisuals({ skipLineNumbers: true }, pane.paneId);
        }
        syncSiblingDirtyIndicator(controllers, pane, doc.isDirty());
        return;
    }
    if (
        pane.activeVaultFile?.kind === "raw_text" &&
        typeof docState.draftRawText === "string" &&
        pane.rawTextEditor?.textarea
    ) {
        const textarea = pane.rawTextEditor.textarea;
        if (textarea.value !== docState.draftRawText) {
            updateTextareaPreservingSelection(textarea, docState.draftRawText);
        }
        syncSiblingDirtyIndicator(controllers, pane, doc.isDirty());
        return;
    }
    const isRawNomOnlyEdit =
        event.type === DOCUMENT_EVENTS.LOCAL_EDIT &&
        Object.hasOwn(event, "draftRawNom") &&
        !Object.hasOwn(event, "draftFile");
    if (!pane.rawMode && pane.activeDetail !== null && pane.inlineTarget === null && !isRawNomOnlyEdit) {
        renderSiblingDisplayPreservingScroll(controllers, pane);
        return;
    }
    syncSiblingDirtyIndicator(controllers, pane, doc.isDirty());
}

/**
 * Mirrors metadata-only updates (such as file moves/renames) onto a sibling pane.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Sibling viewport pane runtime.
 * @param {DocumentInstance} doc Shared document instance.
 */
function syncSiblingViewOnMetadataUpdated(controllers, pane, doc) {
    if (doc.state.detail !== null && pane.viewport) {
        pane.viewport.docPathButton.textContent = doc.state.detail.relativePath;
        pane.viewport.movePathInput.value = doc.state.detail.relativePath;
        if (!pane.rawMode && pane.inlineTarget === null) {
            renderSiblingDisplayPreservingScroll(controllers, pane);
        } else {
            controllers.renderer?.syncEntityChrome(pane.paneId, false);
        }
    } else if (doc.state.invalidNom !== null && pane.viewport) {
        pane.viewport.docPathButton.textContent = doc.state.invalidNom.relativePath;
        controllers.renderer?.syncEntityChrome(pane.paneId, false);
    } else if (doc.state.vaultFile !== null) {
        if (
            pane.activeVaultFile?.kind === "raw_text" &&
            pane.rawTextEditor?.isDirty() &&
            pane.viewport
        ) {
            pane.viewport.viewHeaderEmptyTitle.textContent = doc.state.vaultFile.relativePath;
            controllers.navigation?.syncWindowShellMeta?.(pane.paneId);
        } else {
            controllers.renderer?.renderActiveVaultFilePane(pane.paneId);
        }
    }
}

/**
 * Synchronizes a sibling split pane after the shared document committed a save.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Sibling viewport pane runtime.
 * @param {DocumentInstance} doc Shared document instance.
 * @param {DocumentTransitionResult} result Transition outcome (`Clean` or `Dirty`).
 */
function syncSiblingViewOnSaveSucceeded(
    runtime,
    controllers,
    pane,
    doc,
    result,
    prevEditedBlock = null
) {
    const docState = doc.state;
    const isClean = result.toState === DOCUMENT_STATES.CLEAN;

    if (docState.kind === "raw_text" && docState.vaultFile?.kind === "raw_text") {
        if (pane.rawTextEditor !== null) {
            if (isClean) {
                pane.rawTextEditor.markSaved(
                    docState.vaultFile.content,
                    docState.vaultFile.sizeBytes
                );
                if (pane.rawTextEditor.textarea) {
                    pane.rawTextEditor.textarea.value = docState.vaultFile.content;
                }
            }
            syncSiblingDirtyIndicator(controllers, pane, !isClean);
        } else {
            controllers.renderer?.renderActiveVaultFilePane(pane.paneId);
        }
        return;
    }

    const activeView = getActiveWindowView(runtime.state.workspace, pane.paneId);
    if (docState.kind === "invalid_nom" && docState.invalidNom !== null) {
        controllers.renderer?.disposeActiveDisplayView(pane.paneId);
        pane.inlineTarget = null;
        pane.draftTitle = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        pane.rawMode = true;
        if (activeView !== null) {
            activeView.entityId = null;
            activeView.vaultFilePath = docState.invalidNom.relativePath;
            activeView.highlightedBlockId = null;
        }
        controllers.renderer?.renderActiveWorkspace(pane.paneId, { syncRawText: isClean });
        return;
    }

    if (docState.kind === "nom_entity" && docState.detail !== null) {
        const siblingTarget = pane.inlineTarget;
        const siblingEditingSurvives =
            siblingTarget !== null &&
            (siblingTarget.kind === "insert_block"
                ? typeof siblingTarget.anchorBlockId === "string" &&
                  docState.detail.file.entity.blocks.some(
                      (block) => block.id === siblingTarget.anchorBlockId
                  )
                : siblingTarget.kind !== "block" ||
                  docState.detail.file.entity.blocks.some(
                      (block) => block.id === siblingTarget.blockId
                  ));
        if (isClean && !siblingEditingSurvives) {
            pane.inlineTarget = null;
            pane.draftTitle = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
            if (pane.draftFile === null) {
                pane.draftFile = cloneNomFile(docState.detail.file);
            }
        }
        if (activeView !== null && activeView.vaultFilePath === docState.detail.relativePath) {
            activeView.entityId = docState.detail.file.entity.id;
            activeView.vaultFilePath = null;
        }
        if (siblingEditingSurvives) {
            if (prevEditedBlock !== null && pane.draftFile?.entity?.blocks) {
                const targetIndex = pane.draftFile.entity.blocks.findIndex(
                    (block) => block.id === prevEditedBlock.id
                );
                if (targetIndex >= 0) {
                    pane.draftFile.entity.blocks[targetIndex] = prevEditedBlock;
                }
            }
            controllers.renderer?.syncEntityChrome(pane.paneId, isClean && !pane.rawMode);
            syncSiblingDirtyIndicator(controllers, pane, !isClean);
            return;
        }
        renderSiblingDisplayPreservingScroll(controllers, pane, { syncRawText: isClean });
    }
}

function updateTextareaPreservingSelection(textarea, nextValue) {
    const prevStart = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : null;
    const prevEnd = Number.isFinite(textarea.selectionEnd) ? textarea.selectionEnd : prevStart;
    const prevScrollTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;
    const prevScrollLeft = Number.isFinite(textarea.scrollLeft) ? textarea.scrollLeft : 0;
    textarea.value = nextValue;
    if (prevStart !== null && typeof textarea.setSelectionRange === "function") {
        const clampedStart = Math.min(prevStart, nextValue.length);
        const clampedEnd = Math.min(prevEnd ?? clampedStart, nextValue.length);
        textarea.setSelectionRange(clampedStart, clampedEnd);
    }
    textarea.scrollTop = prevScrollTop;
    textarea.scrollLeft = prevScrollLeft;
}

/**
 * Synchronizes a non-origin pane after the shared document completed a load or reload.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Subscribed viewport pane runtime.
 * @param {DocumentInstance} doc Shared document instance.
 */
function syncViewOnLoadSucceeded(runtime, controllers, pane, doc) {
    const docState = doc.state;
    const activeView = getActiveWindowView(runtime.state.workspace, pane.paneId);
    pane.inlineTarget = null;
    pane.draftTitle = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;

    if (docState.kind === "nom_entity" && docState.detail !== null) {
        if (activeView !== null && activeView.vaultFilePath === docState.detail.relativePath) {
            activeView.entityId = docState.detail.file.entity.id;
            activeView.vaultFilePath = null;
        }
        renderSiblingDisplayPreservingScroll(controllers, pane, { syncRawText: true });
        return;
    }

    if (docState.kind === "invalid_nom" && docState.invalidNom !== null) {
        controllers.renderer?.disposeActiveDisplayView(pane.paneId);
        pane.rawMode = true;
        if (activeView !== null) {
            activeView.entityId = null;
            activeView.vaultFilePath = docState.invalidNom.relativePath;
            activeView.highlightedBlockId = null;
        }
        controllers.renderer?.renderActiveWorkspace(pane.paneId, {
            scrollToError: false,
            syncRawText: true,
        });
        return;
    }

    if (docState.vaultFile !== null) {
        controllers.renderer?.renderActiveVaultFilePane(pane.paneId);
    }
}

/**
 * Transitions a clean document to `Loading` and schedules a debounced reactive reload when an
 * external revision arrived while a save or load was in flight.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {DocumentInstance} doc Shared document instance.
 * @param {string} externalRevision Observed external revision token.
 */
function triggerDeferredExternalReload(runtime, controllers, doc, externalRevision) {
    const transitionResult = doc.transition({
        entityId: doc.state.entityId,
        relativePath: doc.state.relativePath,
        revision: externalRevision,
        source: "external",
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
        vaultGeneration: runtime.state.vaultGeneration,
    });
    if (!transitionResult.accepted || transitionResult.toState !== DOCUMENT_STATES.LOADING) {
        return;
    }
    const isNomKind = doc.state.kind === "nom_entity" || doc.state.kind === "invalid_nom";
    controllers.reactive?.scheduleReactiveSync?.({
        refreshActiveEntity: isNomKind,
        refreshActiveFile: !isNomKind,
    });
}
