// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane external-change conflict banners, non-destructive disk reload checks (re-verifying
 * dirty drafts after IPC round-trips), active link refresh, and debounced reactive sync for `app-base`.
 */

import {
    cancelRuntimeTimer,
    logDocsDiagnostic,
    scheduleRuntimeTimer,
} from "./app_docs_runtime.js";
import { applyEntityDetailCatalogDelta, commitCatalogDeltaUi } from "./catalog_store.js";
import { renderValidationBanner } from "./display_header_view.js";
import {
    detachPaneFromDocument,
    getPanesForDocument,
    reconcileDocumentDirtyFromPanes,
} from "./document_pane_sync.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { cloneNomFile, extractTitleFromRelativePath } from "./editor_model.js";
import { resolveLinkDisplayText } from "./inline.js";
import { recordEntityRevision } from "./save_queue.js";
import { formatErrorMessage } from "./workspace_helpers.js";
import {
    removeEntityFromWorkspace,
    removeVaultFileFromWorkspace,
} from "./workspace_model.js";
import { resetPaneRuntimeState } from "./workspace_pane_state.js";

const EXTERNAL_CHANGE_CONFLICT_MESSAGE =
    "This file changed outside the editor. Unsaved local edits are preserved.";
const MAX_HYDRATE_ENTITIES_PER_FLUSH = 16;
const REACTIVE_REFRESH_DEBOUNCE_MS = 50;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseExternalConflict} AppBaseExternalConflict
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Clears any scheduled debounced reactive sync timer and resets pending refresh flags.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function clearReactiveRefreshTimer(runtime) {
    const { state } = runtime;
    if (state.reactiveRefreshTimerId !== null) {
        cancelRuntimeTimer(runtime, state.reactiveRefreshTimerId);
        state.reactiveRefreshTimerId = null;
    }
    state.pendingActiveEntityRefresh = false;
    state.pendingActiveFileRefresh = false;
    state.pendingActiveLinksRefresh = false;
    state.pendingFullCatalogResync = false;
    state.pendingHydrateEntityIds?.clear();
}

/**
 * Hides the viewport external-change conflict banner and clears conflict metadata on `paneId` (or `"all"`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | "all"} [paneId] Target window ID or `"all"`.
 */
export function hideExternalChangeBanner(runtime, controllers, paneId) {
    if (paneId === "all") {
        for (const pane of runtime.getVisiblePanes()) {
            clearPaneExternalConflictBanner(runtime, controllers, pane);
        }
        controllers?.conflict?.syncIndicators();
        return;
    }
    const pane = runtime.getPane(paneId);
    if (pane !== null) {
        clearPaneExternalConflictBanner(runtime, controllers, pane);
    }
    controllers?.conflict?.syncIndicators();
}

/**
 * Returns true when `pane` currently holds unsaved `.nom`, raw `.nom`, or raw-text edits.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {boolean}
 */
export function isPaneDirty(controllers, pane) {
    if (pane.activeVaultFile?.kind === "raw_text") {
        return Boolean(pane.rawTextEditor?.isDirty());
    }
    if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
        return controllers.save.isPaneNomDirty(pane.paneId);
    }
    return false;
}

/**
 * Refreshes backlinks, outgoing links, and Layer 2 diagnostics for open entities across visible panes,
 * deferring backend `getEntity` and drawer updates on hidden tiles (`isTileHidden`) until restored.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [targetPaneId] Optional single pane ID to refresh (used when a hidden tile restores).
 * @returns {Promise<void>}
 */
export async function refreshActiveEntityLinks(runtime, controllers, targetPaneId = null) {
    const { state, transport } = runtime;
    if (state.inFlightSavePromise !== null) {
        return;
    }
    const explicitPane =
        typeof targetPaneId === "string" && targetPaneId.length > 0
            ? runtime.getPane(targetPaneId)
            : null;
    const candidatePanes = explicitPane !== null ? [explicitPane] : runtime.getVisiblePanes();
    const capturedGeneration = state.vaultGeneration;
    const processedDocs = new Set();
    for (const pane of candidatePanes) {
        if (pane.activeDetail === null) {
            continue;
        }
        const doc = pane.document ?? null;
        if (doc !== null) {
            if (processedDocs.has(doc)) {
                continue;
            }
            processedDocs.add(doc);
            const docPanes = getPanesForDocument(runtime, doc);
            if (docPanes.length > 0 && docPanes.every((candidate) => Boolean(candidate.isTileHidden))) {
                for (const hiddenPane of docPanes) {
                    hiddenPane.pendingHiddenLinksRefresh = true;
                }
                continue;
            }
        } else if (pane.isTileHidden) {
            pane.pendingHiddenLinksRefresh = true;
            continue;
        }
        const activeId = pane.activeDetail.file.entity.id;
        try {
            const refreshed = await transport.getEntity(activeId);
            if (
                runtime.disposed ||
                state.vaultGeneration !== capturedGeneration ||
                pane.activeDetail?.file.entity.id !== activeId
            ) {
                continue;
            }
            const updatedDetail = {
                ...pane.activeDetail,
                backlinks: refreshed.backlinks,
                outgoingLinks: refreshed.outgoingLinks,
                rulesetErrors: refreshed.rulesetErrors,
                stats: refreshed.stats,
                validation: refreshed.validation,
            };
            if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
                doc.updateMetadata({
                    detail: updatedDetail,
                    layer2Validation: refreshed.validation ?? null,
                    rulesetErrors: refreshed.rulesetErrors ?? [],
                });
                for (const targetPane of getPanesForDocument(runtime, doc)) {
                    targetPane.activeDetail = updatedDetail;
                    targetPane.activeLayer2Validation = refreshed.validation ?? null;
                    targetPane.activeRulesetErrors = refreshed.rulesetErrors ?? [];
                }
            } else {
                pane.activeDetail = updatedDetail;
                pane.activeLayer2Validation = refreshed.validation ?? null;
                pane.activeRulesetErrors = refreshed.rulesetErrors ?? [];
            }
            const targetPanes = doc !== null ? getPanesForDocument(runtime, doc) : [pane];
            for (const targetPane of targetPanes) {
                targetPane.pendingHiddenLinksRefresh = false;
                if (targetPane.isTileHidden) {
                    targetPane.pendingHiddenRightPanelRefresh = true;
                    continue;
                }
                targetPane.pendingHiddenRightPanelRefresh = false;
                if (!targetPane.rawMode && targetPane.viewport?.displayValidationBanner) {
                    renderValidationBanner(
                        runtime.documentObject,
                        targetPane.viewport.displayValidationBanner,
                        updatedDetail
                    );
                }
                if (!targetPane.rawMode) {
                    syncRenderedLinkChipsInPane(targetPane, state.entityLookup);
                }
                controllers.explorer.syncRightPanelViews(targetPane.paneId);
            }
        } catch (error) {
            logDocsDiagnostic(runtime, "warn", "docs.external_reload_failed", error, {
                action: "refresh_links",
                entityId: activeId,
                paneId: pane.paneId,
            });
        }
    }
}

/**
 * Reloads active `.nom` entities from disk across target or all visible panes, preserving dirty local edits behind banners.
 * Deduplicates by shared `DocumentInstance` so split views trigger at most one backend read.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean, paneId?: string }} [reloadOptions] Reload behavior flags.
 * @returns {Promise<void>}
 */
export async function reloadActiveEntityFromDisk(runtime, controllers, reloadOptions = {}) {
    const force = Boolean(reloadOptions.force);
    if (!force && runtime.state.inFlightSavePromise !== null) {
        return;
    }
    const explicitPane =
        typeof reloadOptions.paneId === "string" ? runtime.getPane(reloadOptions.paneId) : null;
    const targetPanes = explicitPane !== null ? [explicitPane] : runtime.getVisiblePanes();
    const seenDocs = new Set();
    for (const pane of targetPanes) {
        if (pane.document !== null) {
            if (seenDocs.has(pane.document)) {
                continue;
            }
            seenDocs.add(pane.document);
        }
        await reloadSinglePaneEntityFromDisk(runtime, controllers, pane, force);
    }
}

/**
 * Reloads active non-`.nom` vault files from disk across target or visible panes, preserving unsaved raw-text edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean, paneId?: string }} [reloadOptions] Reload behavior flags.
 * @returns {Promise<void>}
 */
export async function reloadActiveVaultFileFromDisk(runtime, controllers, reloadOptions = {}) {
    const force = Boolean(reloadOptions.force);
    const explicitPane =
        typeof reloadOptions.paneId === "string" ? runtime.getPane(reloadOptions.paneId) : null;
    const targetPanes = explicitPane !== null ? [explicitPane] : runtime.getVisiblePanes();
    const seenDocs = new Set();
    for (const pane of targetPanes) {
        if (pane.activeVaultFile === null) {
            continue;
        }
        const doc = pane.document ?? null;
        if (doc !== null) {
            if (seenDocs.has(doc)) {
                continue;
            }
            seenDocs.add(doc);
        }
        const anyDirty =
            doc !== null
                ? reconcileDocumentDirtyFromPanes(runtime, controllers, doc)
                : Boolean(
                      pane.activeVaultFile.kind === "raw_text" && pane.rawTextEditor?.isDirty()
                  );
        if (pane.activeVaultFile.kind === "raw_text" && anyDirty && !force) {
            if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
                doc.transition({
                    deleted: false,
                    entityId: null,
                    message: EXTERNAL_CHANGE_CONFLICT_MESSAGE,
                    relativePath: pane.activeVaultFile.relativePath,
                    type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
                    vaultGeneration: runtime.state.vaultGeneration,
                });
            } else {
                showExternalChangeBanner(
                    runtime,
                    pane.paneId,
                    EXTERNAL_CHANGE_CONFLICT_MESSAGE,
                    {
                        deleted: false,
                        entityId: null,
                        relativePath: pane.activeVaultFile.relativePath,
                    }
                );
            }
            continue;
        }
        const reloadPath = pane.activeVaultFile.relativePath;
        if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
            const getDocStatus = () => doc.status;
            const priorVaultFile = doc.state?.vaultFile ?? pane.activeVaultFile;
            const priorRevision =
                doc.revision ??
                (priorVaultFile && "revision" in priorVaultFile && typeof priorVaultFile.revision === "string"
                    ? priorVaultFile.revision
                    : null);
            const priorKind =
                doc.state?.kind ??
                (pane.activeVaultFile.kind === "raw_text" ? "raw_text" : "vault_file");
            const capturedGeneration = runtime.state.vaultGeneration;
            if (getDocStatus() !== DOCUMENT_STATES.LOADING) {
                const requested = doc.transition({
                    type: DOCUMENT_EVENTS.RELOAD_REQUESTED,
                    vaultGeneration: capturedGeneration,
                });
                if (requested && !requested.accepted) {
                    continue;
                }
            }
            const reloadSeq = doc.loadSeq;
            if (typeof runtime.transport.openVaultFile === "function") {
                try {
                    const opened = await runtime.transport.openVaultFile(reloadPath);
                    if (
                        runtime.disposed ||
                        runtime.state.vaultGeneration !== capturedGeneration ||
                        getDocStatus() === DOCUMENT_STATES.CLOSED ||
                        doc.loadSeq !== reloadSeq
                    ) {
                        continue;
                    }
                    const incomingRevision =
                        "revision" in opened && typeof opened.revision === "string"
                            ? opened.revision
                            : null;
                    if (!force && reconcileDocumentDirtyFromPanes(runtime, controllers, doc)) {
                        preserveDirtyVaultFileAsReloadConflict(
                            runtime,
                            pane,
                            doc,
                            priorVaultFile,
                            priorRevision,
                            priorKind,
                            reloadSeq,
                            reloadPath,
                            capturedGeneration,
                            incomingRevision
                        );
                        continue;
                    }
                    doc.transition({
                        detail: null,
                        draftFile: null,
                        entityId: null,
                        invalidNom: null,
                        kind: opened.kind === "raw_text" ? "raw_text" : "vault_file",
                        lastSavedRawSource: "",
                        loadSeq: reloadSeq,
                        nomDiagnostic: null,
                        relativePath: opened.relativePath,
                        renderViews: true,
                        revision: incomingRevision,
                        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                        vaultFile: opened,
                        vaultGeneration: capturedGeneration,
                    });
                } catch (error) {
                    const errorCode = /** @type {{ code?: string }} */ (error)?.code ?? null;
                    if (errorCode === "path_excluded") {
                        clearExcludedVaultFilePanes(runtime, controllers, reloadPath, doc);
                        controllers.save.setNotice("Closed excluded file.", "info");
                        continue;
                    }
                    logDocsDiagnostic(runtime, "error", "docs.external_reload_failed", error, {
                        action: "reload_vault_file",
                        paneId: pane.paneId,
                        relativePath: reloadPath,
                    });
                    doc.transition({
                        code: errorCode,
                        loadSeq: reloadSeq,
                        message: formatErrorMessage(error),
                        type: DOCUMENT_EVENTS.LOAD_FAILED,
                        vaultGeneration: capturedGeneration,
                    });
                    controllers.save.setNotice(formatErrorMessage(error), "error");
                }
            }
            continue;
        }
        hideExternalChangeBanner(runtime, controllers, pane.paneId);
        await controllers.navigation.loadVaultFileIntoActiveView(reloadPath, pane.paneId);
    }
}

/**
 * Coalesces reactive refresh requests over a short debounce window before querying the backend.
 * Full catalog resyncs (`getVaultSnapshot` with paginated fallback) execute ONLY when
 * `syncOptions.fullCatalogResync` is explicitly requested (resync, sequence gap, index rebuild).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ fullCatalogResync?: boolean, hydrateEntityId?: string | null, refreshActiveEntity?: boolean, refreshActiveFile?: boolean, refreshActiveLinks?: boolean }} [syncOptions] Coalesced refresh flags.
 */
export function scheduleReactiveSync(runtime, controllers, syncOptions = {}) {
    if (runtime.disposed) {
        return;
    }
    const { state } = runtime;
    const requestedFullResync = Boolean(syncOptions.fullCatalogResync);
    const requestedEntity = Boolean(syncOptions.refreshActiveEntity);
    const requestedFile = Boolean(syncOptions.refreshActiveFile);
    const requestedLinks = Boolean(syncOptions.refreshActiveLinks);
    const hydrateEntityId =
        typeof syncOptions.hydrateEntityId === "string" && syncOptions.hydrateEntityId.length > 0
            ? syncOptions.hydrateEntityId
            : null;
    if (
        !requestedFullResync &&
        !requestedEntity &&
        !requestedFile &&
        !requestedLinks &&
        hydrateEntityId === null
    ) {
        return;
    }
    state.pendingFullCatalogResync = state.pendingFullCatalogResync || requestedFullResync;
    state.pendingActiveEntityRefresh = state.pendingActiveEntityRefresh || requestedEntity;
    state.pendingActiveFileRefresh = state.pendingActiveFileRefresh || requestedFile;
    state.pendingActiveLinksRefresh = state.pendingActiveLinksRefresh || requestedLinks;
    if (state.pendingFullCatalogResync) {
        state.pendingHydrateEntityIds?.clear();
    } else if (hydrateEntityId !== null) {
        if (!(state.pendingHydrateEntityIds instanceof Set)) {
            state.pendingHydrateEntityIds = new Set();
        }
        if (
            !state.pendingHydrateEntityIds.has(hydrateEntityId) &&
            state.pendingHydrateEntityIds.size >= MAX_HYDRATE_ENTITIES_PER_FLUSH
        ) {
            state.pendingFullCatalogResync = true;
            state.pendingHydrateEntityIds.clear();
        } else {
            state.pendingHydrateEntityIds.add(hydrateEntityId);
        }
    }
    if (state.reactiveRefreshTimerId !== null) {
        cancelRuntimeTimer(runtime, state.reactiveRefreshTimerId);
    }
    state.reactiveRefreshTimerId = scheduleRuntimeTimer(
        runtime,
        () => {
            state.reactiveRefreshTimerId = null;
            if (runtime.disposed) {
                return;
            }
            const shouldFullCatalogResync = state.pendingFullCatalogResync;
            const shouldRefreshEntity = state.pendingActiveEntityRefresh;
            const shouldRefreshFile = state.pendingActiveFileRefresh;
            const shouldRefreshLinks = state.pendingActiveLinksRefresh;
            const hydrateEntityIds =
                state.pendingHydrateEntityIds instanceof Set &&
                state.pendingHydrateEntityIds.size > 0
                    ? [...state.pendingHydrateEntityIds]
                    : [];
            state.pendingFullCatalogResync = false;
            state.pendingActiveEntityRefresh = false;
            state.pendingActiveFileRefresh = false;
            state.pendingActiveLinksRefresh = false;
            state.pendingHydrateEntityIds?.clear();
            const refreshPromise = executeReactiveRefresh(
                runtime,
                controllers,
                shouldFullCatalogResync,
                shouldRefreshEntity,
                shouldRefreshFile,
                shouldRefreshLinks,
                hydrateEntityIds
            );
            if (shouldFullCatalogResync) {
                state.indexRebuildSyncInFlight = refreshPromise;
                void refreshPromise.finally(() => {
                    if (state.indexRebuildSyncInFlight === refreshPromise) {
                        state.indexRebuildSyncInFlight = null;
                    }
                });
            }
            void refreshPromise;
        },
        REACTIVE_REFRESH_DEBOUNCE_MS
    );
}

/**
 * Displays the external-change conflict banner in `paneId` and records its message and metadata.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} paneId Target window ID.
 * @param {string} message Banner explanation text.
 * @param {AppBaseExternalConflict} conflictInfo Metadata describing the conflicted resource.
 */
export function showExternalChangeBanner(runtime, paneId, message, conflictInfo) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    pane.externalChangeConflict = {
        ...conflictInfo,
        message,
    };
    const viewport = pane.viewport;
    if (!viewport?.externalChangeBanner) {
        return;
    }
    viewport.externalChangeMessage.textContent = message;
    viewport.externalChangeReloadButton.hidden = Boolean(conflictInfo?.deleted);
    viewport.externalChangeBanner.hidden = false;
    if (viewport.stubTemplateBar) {
        viewport.stubTemplateBar.hidden = true;
    }
}

/**
 * Updates active entity path and displayed filename-stem title on `pane` immediately upon a move event.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} newRelativePath Updated vault-relative path.
 */
export function syncMovedActiveEntityTitle(controllers, pane, newRelativePath) {
    const nextTitle = extractTitleFromRelativePath(newRelativePath);
    pane.activeDetail = {
        ...pane.activeDetail,
        relativePath: newRelativePath,
        title: nextTitle,
    };
    pane.document?.updateMetadata({
        detail: pane.activeDetail,
        relativePath: newRelativePath,
    });
    if (pane.viewport) {
        pane.viewport.docPathButton.textContent = newRelativePath;
        pane.viewport.movePathInput.value = newRelativePath;
    }
    if (!pane.rawMode && pane.inlineTarget === null) {
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        return;
    }
    if (!pane.rawMode && pane.inlineTarget?.kind !== "title") {
        const titleHeading = pane.viewport?.displayTitleSlot?.querySelector?.("h1");
        if (titleHeading) {
            titleHeading.textContent = nextTitle;
        }
    }
}

/**
 * Reconciles rendered `.nom-link` chip broken state and non-custom display text in `pane` against
 * `entityLookup` in place without disturbing active editor focus or unsaved draft edits.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {Map<string, EntitySummary>} entityLookup Live indexed entity lookup map.
 */
export function syncRenderedLinkChipsInPane(pane, entityLookup) {
    if (!(entityLookup instanceof Map)) {
        return;
    }
    const containers = [pane.viewport?.displayBlocks, pane.viewport?.displayHeader];
    for (const container of containers) {
        if (!container || typeof container.querySelectorAll !== "function") {
            continue;
        }
        const chips = container.querySelectorAll(".nom-link");
        for (const chip of chips) {
            const targetId = chip.dataset?.linkTargetId ?? null;
            if (!targetId) {
                continue;
            }
            const resolved = entityLookup.get(targetId) ?? null;
            chip.className = resolved !== null ? "nom-link" : "nom-link nom-link-broken";
            if (chip.dataset?.linkCustomLabel === "1") {
                continue;
            }
            const blockId = chip.dataset?.linkBlockId ?? null;
            chip.textContent = resolveLinkDisplayText(
                { blockId, label: null, targetId },
                entityLookup
            );
        }
    }
}

/**
 * Dismisses the conflict banner on `pane` and transitions its shared `DocumentInstance` out of
 * `Conflict` (`Conflict -> Dirty` via `CONFLICT_RESOLVED`, or `Clean` if no local edits exist).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers | null | undefined} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 */
function clearPaneExternalConflictBanner(runtime, controllers, pane) {
    const doc = pane.document ?? null;
    if (doc !== null && doc.status === DOCUMENT_STATES.CONFLICT) {
        const wasRawText = doc.state.kind === "raw_text";
        const isLocallyDirty =
            controllers
                ? reconcileDocumentDirtyFromPanes(runtime, controllers, doc)
                : doc.isDirty();
        if (isLocallyDirty) {
            doc.transition({
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.CONFLICT_RESOLVED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
            if (wasRawText && controllers?.save) {
                controllers.save.scheduleAutoSave(pane.paneId);
            }
        } else {
            const discarded = doc.transition({
                sourceViewId: pane.viewId,
                type: DOCUMENT_EVENTS.DISCARD_REQUESTED,
                vaultGeneration: runtime.state.vaultGeneration,
            });
            if (discarded.accepted) {
                doc.transition({
                    loadSeq: discarded.loadSeq,
                    renderViews: false,
                    revision: doc.revision,
                    sourceViewId: pane.viewId,
                    type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                    vaultGeneration: runtime.state.vaultGeneration,
                });
            }
        }
    }
    pane.externalChangeConflict = null;
    if (pane.viewport?.externalChangeBanner) {
        pane.viewport.externalChangeBanner.hidden = true;
    }
    controllers?.renderer?.syncStubTemplateBar?.(pane.paneId);
}

/**
 * Runs one debounced reactive catalog (only on resync), entity, link, and vault-file refresh cycle.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} shouldFullCatalogResync Whether a controlled full catalog resync is required.
 * @param {boolean} shouldRefreshEntity Whether active `.nom` entities should reload.
 * @param {boolean} shouldRefreshFile Whether active non-`.nom` vault files should reload.
 * @param {boolean} shouldRefreshLinks Whether active backlinks/outgoing links should refresh.
 * @returns {Promise<void>}
 */
async function executeReactiveRefresh(
    runtime,
    controllers,
    shouldFullCatalogResync,
    shouldRefreshEntity,
    shouldRefreshFile,
    shouldRefreshLinks,
    hydrateEntityIds = []
) {
    const capturedGeneration = runtime.state.vaultGeneration;
    try {
        if (shouldFullCatalogResync) {
            await controllers.save.refreshCatalogAndStats();
            if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                return;
            }
        }
        if (shouldRefreshEntity) {
            await reloadActiveEntityFromDisk(runtime, controllers, { force: false });
        } else if (shouldRefreshLinks) {
            await refreshActiveEntityLinks(runtime, controllers);
        }
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (shouldRefreshFile) {
            await reloadActiveVaultFileFromDisk(runtime, controllers, { force: false });
        }
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (!shouldFullCatalogResync && hydrateEntityIds.length > 0) {
            await hydrateCatalogEntityDetails(
                runtime,
                controllers,
                hydrateEntityIds,
                capturedGeneration
            );
        }
    } catch (error) {
        logDocsDiagnostic(runtime, "warn", "docs.external_reload_failed", error, {
            action: "reactive_refresh",
        });
    }
}

/**
 * Hydrates direct entity metadata fields (such as `aliases` and `tags`) in the local catalog for
 * a bounded batch of non-UI `CoreEvent` entity IDs via targeted `getEntity` lookups without
 * issuing full `listEntities` catalog reloads.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<string>} entityIds Bounded list of entity IDs to hydrate.
 * @param {number} capturedGeneration Vault lifecycle generation captured before awaiting.
 * @returns {Promise<void>}
 */
async function hydrateCatalogEntityDetails(runtime, controllers, entityIds, capturedGeneration) {
    const { state, transport } = runtime;
    if (typeof transport?.getEntity !== "function") {
        return;
    }
    for (const entityId of entityIds) {
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (!state.entityLookup?.has(entityId)) {
            continue;
        }
        try {
            const detail = await transport.getEntity(entityId);
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            if (detail?.file?.entity?.id === entityId && state.entityLookup?.has(entityId)) {
                commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, detail));
            }
        } catch (error) {
            logDocsDiagnostic(runtime, "warn", "docs.external_reload_failed", error, {
                action: "hydrate_catalog_entity",
                entityId,
            });
        }
    }
}

/**
 * Reloads one pane's active `.nom` entity from disk or displays its conflict banner when dirty.
 * Re-checks dirty status after `transport.getEntity` resolves so drafts typed during IPC are never lost.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {boolean} force Whether to overwrite dirty local buffers.
 * @returns {Promise<void>}
 */
async function reloadSinglePaneEntityFromDisk(runtime, controllers, pane, force) {
    const { autocomplete, state, transport } = runtime;
    const doc = pane.document ?? null;
    if (pane.activeInvalidNom !== null) {
        const invalidPath = pane.activeInvalidNom.relativePath;
        const isDirty =
            doc !== null
                ? reconcileDocumentDirtyFromPanes(runtime, controllers, doc)
                : pane.editMode && controllers.save.isRawDirty(pane.paneId);
        if (isDirty && !force) {
            if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
                doc.transition({
                    deleted: false,
                    entityId: null,
                    message: EXTERNAL_CHANGE_CONFLICT_MESSAGE,
                    relativePath: invalidPath,
                    type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
                    vaultGeneration: state.vaultGeneration,
                });
            } else {
                showExternalChangeBanner(runtime, pane.paneId, EXTERNAL_CHANGE_CONFLICT_MESSAGE, {
                    deleted: false,
                    entityId: null,
                    relativePath: invalidPath,
                });
            }
            return;
        }
        if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
            if (doc.status !== DOCUMENT_STATES.LOADING) {
                doc.transition({
                    type: DOCUMENT_EVENTS.RELOAD_REQUESTED,
                    vaultGeneration: state.vaultGeneration,
                });
            }
        } else {
            hideExternalChangeBanner(runtime, controllers, pane.paneId);
        }
        await controllers.navigation.loadVaultFileIntoActiveView(invalidPath, pane.paneId);
        return;
    }
    if (pane.activeDetail === null) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const activeId = pane.activeDetail.file.entity.id;
    const activeRelativePath = pane.activeDetail.relativePath;
    const priorDetail = pane.activeDetail;
    const priorRevision = doc?.revision ?? priorDetail.revision;
    const isAnyDirtyBefore =
        doc !== null
            ? reconcileDocumentDirtyFromPanes(runtime, controllers, doc)
            : controllers.save.isPaneNomDirty(pane.paneId);
    if (!force && isAnyDirtyBefore) {
        if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
            doc.transition({
                deleted: false,
                entityId: activeId,
                message: EXTERNAL_CHANGE_CONFLICT_MESSAGE,
                relativePath: activeRelativePath,
                type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
                vaultGeneration: capturedGeneration,
            });
        } else {
            showExternalChangeBanner(runtime, pane.paneId, EXTERNAL_CHANGE_CONFLICT_MESSAGE, {
                deleted: false,
                entityId: activeId,
                relativePath: activeRelativePath,
            });
        }
        return;
    }

    let reloadSeq = 0;
    if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
        if (doc.status !== DOCUMENT_STATES.LOADING) {
            const requested = doc.transition({
                type: DOCUMENT_EVENTS.RELOAD_REQUESTED,
                vaultGeneration: capturedGeneration,
            });
            if (!requested.accepted) {
                return;
            }
        }
        reloadSeq = doc.loadSeq;
    }

    try {
        const refreshed = await transport.getEntity(activeId);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            (doc !== null && (doc.status === DOCUMENT_STATES.CLOSED || doc.loadSeq !== reloadSeq)) ||
            (doc === null && pane.activeDetail?.file.entity.id !== activeId)
        ) {
            return;
        }
        const becameDirtyDuringLoad =
            doc !== null
                ? getPanesForDocument(runtime, doc).some((candidate) =>
                      controllers.save.isPaneNomDirty(candidate.paneId)
                  )
                : controllers.save.isPaneNomDirty(pane.paneId);
        if (!force && becameDirtyDuringLoad) {
            preserveDirtyDraftAsReloadConflict(
                runtime,
                controllers,
                pane,
                doc,
                priorDetail,
                priorRevision,
                reloadSeq,
                activeId,
                activeRelativePath,
                capturedGeneration,
                refreshed.revision
            );
            return;
        }
        controllers.save.clearAutoSaveTimer(pane.paneId);
        controllers.save.clearRawValidationTimer(pane.paneId);
        autocomplete.close();
        recordEntityRevision(state, refreshed);
        commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, refreshed));
        if (doc !== null && doc.status === DOCUMENT_STATES.LOADING) {
            doc.transition({
                detail: refreshed,
                draftFile: cloneNomFile(refreshed.file),
                entityId: refreshed.file.entity.id,
                indexStatus: refreshed.indexStatus ?? refreshed.stats?.indexStatus ?? "current",
                invalidNom: null,
                kind: "nom_entity",
                lastSavedRawSource: refreshed.rawNom,
                layer2Validation: refreshed.validation ?? null,
                loadSeq: reloadSeq,
                nomDiagnostic: null,
                relativePath: refreshed.relativePath,
                renderViews: true,
                revision: refreshed.revision,
                rulesetErrors: refreshed.rulesetErrors ?? [],
                type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                vaultFile: null,
                vaultGeneration: capturedGeneration,
            });
            return;
        }
        pane.activeDetail = refreshed;
        pane.activeInvalidNom = null;
        pane.activeNomDiagnostic = null;
        pane.activeLayer2Validation = refreshed.validation ?? null;
        pane.activeRulesetErrors = refreshed.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(refreshed.file);
        pane.draftTitle = null;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        hideExternalChangeBanner(runtime, controllers, pane.paneId);
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
    } catch (error) {
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            (doc !== null && (doc.status === DOCUMENT_STATES.CLOSED || doc.loadSeq !== reloadSeq)) ||
            (doc === null && pane.activeDetail?.file.entity.id !== activeId)
        ) {
            return;
        }
        if (typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(activeRelativePath);
                if (
                    runtime.disposed ||
                    state.vaultGeneration !== capturedGeneration ||
                    (doc !== null &&
                        (doc.status === DOCUMENT_STATES.CLOSED || doc.loadSeq !== reloadSeq)) ||
                    (doc === null && pane.activeDetail?.file.entity.id !== activeId)
                ) {
                    return;
                }
                const becameDirty =
                    doc !== null
                        ? getPanesForDocument(runtime, doc).some((candidate) =>
                              controllers.save.isPaneNomDirty(candidate.paneId)
                          )
                        : controllers.save.isPaneNomDirty(pane.paneId);
                if (!force && becameDirty) {
                    preserveDirtyDraftAsReloadConflict(
                        runtime,
                        controllers,
                        pane,
                        doc,
                        priorDetail,
                        priorRevision,
                        reloadSeq,
                        activeId,
                        activeRelativePath,
                        capturedGeneration,
                        null
                    );
                    return;
                }
                if (opened.kind === "invalid_nom") {
                    if (doc !== null && doc.status === DOCUMENT_STATES.LOADING) {
                        runtime.documentStore?.rekey(doc, {
                            entityId: null,
                            kind: "invalid_nom",
                            relativePath: opened.relativePath,
                        });
                        doc.transition({
                            detail: null,
                            draftFile: null,
                            entityId: null,
                            invalidNom: opened,
                            kind: "invalid_nom",
                            lastSavedRawSource: opened.rawNom,
                            loadSeq: reloadSeq,
                            nomDiagnostic: opened.diagnostic,
                            relativePath: opened.relativePath,
                            renderViews: true,
                            revision: opened.revision,
                            type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
                            vaultFile: null,
                            vaultGeneration: capturedGeneration,
                        });
                        return;
                    }
                    hideExternalChangeBanner(runtime, controllers, pane.paneId);
                    await controllers.navigation.loadVaultFileIntoActiveView(
                        activeRelativePath,
                        pane.paneId
                    );
                    return;
                }
            } catch (fallbackError) {
                if (/** @type {{ code?: string }} */ (fallbackError)?.code === "path_excluded") {
                    clearExcludedEntityPanes(runtime, controllers, activeId, doc);
                    controllers.save.setNotice("Closed excluded file.", "info");
                    return;
                }
                // Fall through to report the reload failure.
            }
        }
        if (/** @type {{ code?: string }} */ (error)?.code === "path_excluded") {
            clearExcludedEntityPanes(runtime, controllers, activeId, doc);
            controllers.save.setNotice("Closed excluded file.", "info");
            return;
        }
        if (doc !== null && doc.status === DOCUMENT_STATES.LOADING) {
            doc.transition({
                code: /** @type {{ code?: string }} */ (error)?.code ?? null,
                loadSeq: reloadSeq,
                message: formatErrorMessage(error),
                type: DOCUMENT_EVENTS.LOAD_FAILED,
                vaultGeneration: capturedGeneration,
            });
        }
        logDocsDiagnostic(runtime, "error", "docs.external_reload_failed", error, {
            action: "reload_entity",
            entityId: activeId,
            paneId: pane.paneId,
            relativePath: activeRelativePath,
        });
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Clears visible panes and workspace references for an entity that became excluded by vault rules.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} entityId Excluded entity ID.
 * @param {import("./document_store.js").DocumentInstance | null} doc Shared document handle.
 */
function clearExcludedEntityPanes(runtime, controllers, entityId, doc) {
    const affectedPanes = [];
    for (const candidate of runtime.getVisiblePanes()) {
        if (
            candidate.activeDetail?.file.entity.id === entityId ||
            (doc !== null && candidate.document === doc)
        ) {
            affectedPanes.push(candidate);
            controllers.save.clearAutoSaveTimer(candidate.paneId);
            controllers.save.clearRawValidationTimer(candidate.paneId);
            controllers.renderer.disposeActiveDisplayView(candidate.paneId);
            detachPaneFromDocument(runtime, candidate);
            resetPaneRuntimeState(candidate, runtime);
            hideExternalChangeBanner(runtime, controllers, candidate.paneId);
        }
    }
    if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
        doc.close();
    }
    removeEntityFromWorkspace(runtime.state.workspace, entityId);
    for (const candidate of affectedPanes) {
        controllers.renderer.renderActiveWorkspace(candidate.paneId, { syncRawText: true });
        controllers.navigation.syncWindowShellMeta(candidate.paneId);
    }
    runtime.markSessionStateDirty();
}

/**
 * Clears visible panes and workspace references for a non-`.nom` file that became excluded.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Excluded vault-relative file path.
 * @param {import("./document_store.js").DocumentInstance | null} doc Shared document handle.
 */
function clearExcludedVaultFilePanes(runtime, controllers, relativePath, doc) {
    const affectedPanes = [];
    for (const candidate of runtime.getVisiblePanes()) {
        if (
            candidate.activeVaultFile?.relativePath === relativePath ||
            candidate.activeInvalidNom?.relativePath === relativePath ||
            (doc !== null && candidate.document === doc)
        ) {
            affectedPanes.push(candidate);
            controllers.save.clearAutoSaveTimer(candidate.paneId);
            controllers.save.clearRawValidationTimer(candidate.paneId);
            controllers.renderer.disposeActiveDisplayView(candidate.paneId);
            detachPaneFromDocument(runtime, candidate);
            resetPaneRuntimeState(candidate, runtime);
            hideExternalChangeBanner(runtime, controllers, candidate.paneId);
        }
    }
    if (doc !== null && doc.status !== DOCUMENT_STATES.CLOSED) {
        doc.close();
    }
    removeVaultFileFromWorkspace(runtime.state.workspace, relativePath);
    for (const candidate of affectedPanes) {
        controllers.renderer.renderActiveWorkspace(candidate.paneId, { syncRawText: true });
        controllers.navigation.syncWindowShellMeta(candidate.paneId);
    }
    runtime.markSessionStateDirty();
}

function preserveDirtyDraftAsReloadConflict(
    runtime,
    controllers,
    pane,
    doc,
    priorDetail,
    priorRevision,
    reloadSeq,
    activeId,
    activeRelativePath,
    capturedGeneration,
    incomingRevision
) {
    if (doc === null || doc.status !== DOCUMENT_STATES.LOADING) {
        showExternalChangeBanner(runtime, pane.paneId, EXTERNAL_CHANGE_CONFLICT_MESSAGE, {
            deleted: false,
            entityId: activeId,
            relativePath: activeRelativePath,
        });
        return;
    }
    const draftPane =
        getPanesForDocument(runtime, doc).find((candidate) =>
            controllers.save.isPaneNomDirty(candidate.paneId)
        ) ?? pane;
    const preservedDraftFile = draftPane.draftFile;
    const preservedRawNom =
        draftPane.rawMode && draftPane.viewport?.rawNomEditor
            ? draftPane.viewport.rawNomEditor.value
            : null;
    doc.transition({
        detail: priorDetail,
        draftFile: preservedDraftFile,
        lastSavedRawSource: priorDetail.rawNom,
        loadSeq: reloadSeq,
        renderViews: false,
        revision: priorRevision,
        sourceViewId: draftPane.viewId,
        type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
        vaultGeneration: capturedGeneration,
    });
    doc.transition({
        draftFile: preservedDraftFile,
        draftRawNom: preservedRawNom,
        sourceViewId: draftPane.viewId,
        type: DOCUMENT_EVENTS.LOCAL_EDIT,
        vaultGeneration: capturedGeneration,
    });
    doc.transition({
        deleted: false,
        entityId: activeId,
        message: EXTERNAL_CHANGE_CONFLICT_MESSAGE,
        relativePath: activeRelativePath,
        revision:
            incomingRevision && incomingRevision !== priorRevision ? incomingRevision : null,
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
        vaultGeneration: capturedGeneration,
    });
}

function preserveDirtyVaultFileAsReloadConflict(
    runtime,
    pane,
    doc,
    priorVaultFile,
    priorRevision,
    priorKind,
    reloadSeq,
    reloadPath,
    capturedGeneration,
    incomingRevision
) {
    const draftPane =
        getPanesForDocument(runtime, doc).find(
            (candidate) =>
                candidate.activeVaultFile?.kind === "raw_text" &&
                Boolean(candidate.rawTextEditor?.isDirty())
        ) ?? pane;
    const preservedRawText =
        draftPane.rawTextEditor?.getContent?.() ?? doc.state?.draftRawText ?? "";
    logDocsDiagnostic(runtime, "info", "docs.external_reload_conflict", null, {
        action: "reload_vault_file",
        paneId: draftPane.paneId,
        relativePath: reloadPath,
    });
    if (doc.status === DOCUMENT_STATES.LOADING) {
        doc.transition({
            detail: null,
            draftFile: null,
            entityId: null,
            invalidNom: null,
            kind: priorKind,
            lastSavedRawSource: "",
            loadSeq: reloadSeq,
            nomDiagnostic: null,
            relativePath: reloadPath,
            renderViews: false,
            revision: priorRevision,
            sourceViewId: draftPane.viewId,
            type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
            vaultFile: priorVaultFile,
            vaultGeneration: capturedGeneration,
        });
    }
    if (doc.status === DOCUMENT_STATES.CLEAN || doc.status === DOCUMENT_STATES.ERROR) {
        doc.transition({
            draftRawText: preservedRawText,
            sourceViewId: draftPane.viewId,
            type: DOCUMENT_EVENTS.LOCAL_EDIT,
            vaultGeneration: capturedGeneration,
        });
    }
    doc.transition({
        deleted: false,
        entityId: null,
        message: EXTERNAL_CHANGE_CONFLICT_MESSAGE,
        relativePath: reloadPath,
        revision:
            incomingRevision && incomingRevision !== priorRevision ? incomingRevision : null,
        type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
        vaultGeneration: capturedGeneration,
    });
}
