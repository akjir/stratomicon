// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell and CoreEvent topic subscriptions for entity/file/folder mutations, index rebuilds,
 * plugin/theme changes, and vault close cleanup in `app-base`.
 */

import {
    cancelRuntimeTimer,
    clearRemoteEntityBlocksCache,
    evictRemoteEntityBlocksCache,
} from "./app_docs_runtime.js";
import {
    applyEntityCreatedCatalogDelta,
    applyEntityDeletedCatalogDelta,
    applyEntityMovedCatalogDelta,
    applyEntityUpdatedCatalogDelta,
    applyFolderCreatedCatalogDelta,
    applyFolderDeletedCatalogDelta,
    applyFolderRenamedCatalogDelta,
    applyVaultFileChangedCatalogDelta,
    applyVaultFileMovedCatalogDelta,
    applyVaultFileTagsUpdatedCatalogDelta,
    commitCatalogDeltaUi,
} from "./catalog_store.js";
import { clearCutDimmingState } from "./clipboard_actions.js";
import {
    detachPaneFromDocument,
    getPanesForDocument,
    reconcileDocumentDirtyFromPanes,
} from "./document_pane_sync.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import { extractTitleFromRelativePath } from "./editor_model.js";
import {
    clearReactiveRefreshTimer,
    hideExternalChangeBanner,
    isPaneDirty,
    refreshActiveEntityLinks,
    reloadActiveEntityFromDisk,
    reloadActiveVaultFileFromDisk,
    scheduleReactiveSync,
    syncMovedActiveEntityTitle,
} from "./external_conflict_sync.js";
import { invalidateSearchCache } from "./search_inspector_controller.js";
import {
    extractVaultFileName,
    isPathInsideFolder,
    normalizeVaultRelativePath,
} from "./workspace_helpers.js";
import {
    createWorkspaceState,
    ensureWindowPane,
    parentFolderPath,
    remapCollapsedFoldersForRename,
    removeEntityFromWorkspace,
    removeVaultFileFromWorkspace,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
} from "./workspace_model.js";
import {
    isPaneRuntimeEmpty,
    resetPaneRuntimeState,
    rewritePanePathsForFolderRename,
} from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntimeExtended
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Subscribes to shell vault, plugin, index, and CoreEvent topics and appends disposers to `disposers`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket cleared on plugin teardown.
 */
export function registerCoreEventHandlers(runtime, controllers, disposers) {
    const { shell } = runtime;
    disposers.push(
        shell.on("vault:opened", (snapshot) => controllers.reactive.applyVaultSnapshot(snapshot)),
        shell.on("index:rebuilt", (payload) => handleIndexRebuiltEvent(runtime, controllers, payload)),
        shell.on("plugins:changed", () => handlePluginsChangedEvent(runtime, controllers)),
        shell.on("window:focused", (payload) => {
            const focusedWindowId = payload?.windowId;
            if (typeof focusedWindowId === "string" && runtime.windows.has(focusedWindowId)) {
                if (focusedWindowId === runtime.state.workspace.focusedPaneId) {
                    return;
                }
                runtime.state.workspace.focusedPaneId = focusedWindowId;
                runtime.autocomplete.close();
                controllers.hoverPreview?.close?.();
                runtime.markSessionStateDirty();
            }
        }),
        shell.on("theme:changed", (payload) => handleThemeChangedEvent(runtime, controllers, payload)),
        ...(typeof runtime.settingsApi?.watch === "function"
            ? [
                  runtime.settingsApi.watch(
                      () => {
                          if (!runtime.disposed) {
                              void controllers.save.refreshEditorConfig();
                          }
                      },
                      { global: "editor" }
                  ),
                  runtime.settingsApi.watch(
                      () => {
                          if (!runtime.disposed) {
                              void controllers.save.refreshHistoryConfig?.();
                          }
                      },
                      { global: "history" }
                  ),
                  runtime.settingsApi.watch(
                      () => {
                          if (!runtime.disposed) {
                              void controllers.bookmarksTags?.loadBookmarksFromConfig?.({
                                  ignoreWhileSaving: true,
                              });
                          }
                      },
                      { bucket: "vault_shared", keys: ["bookmarks", "bookmark_groups"] }
                  ),
              ]
            : [
                  shell.on("core:settings:changed", (envelope) => {
                      const payload =
                          envelope && typeof envelope === "object" && envelope.event
                              ? envelope.event
                              : envelope;
                      const scopeKind = payload?.scope?.kind ?? null;
                      const scopeName = payload?.scope?.name ?? null;
                      if (
                          scopeName === null ||
                          (scopeKind === "global" && scopeName === "editor")
                      ) {
                          void controllers.save.refreshEditorConfig();
                      }
                      if (
                          scopeName === null ||
                          (scopeKind === "global" && scopeName === "history")
                      ) {
                          void controllers.save.refreshHistoryConfig?.();
                      }
                      if (
                          scopeName === null ||
                          (scopeKind === "plugin" && scopeName === runtime.pluginId)
                      ) {
                          void controllers.bookmarksTags?.loadBookmarksFromConfig?.({
                              ignoreWhileSaving: true,
                          });
                      }
                  }),
              ]),
        shell.on("core:event", (envelope) => {
            observeCoreEventSequence(runtime, controllers, envelope);
        }),
        shell.on("core:vault:closing", () => {
            controllers.bookmarksTags?.dispose?.();
            controllers.conflict?.closeActiveDialog();
            controllers.hoverPreview?.close?.();
            controllers.hoverPreview?.clearCache?.();
            controllers.undo?.clearAll?.();
            clearRemoteEntityBlocksCache(runtime);
            controllers.save.clearAutoSaveTimer("all");
            controllers.save.clearRawValidationTimer("all");
            clearReactiveRefreshTimer(runtime);
        }),
        shell.on("core:vault:closed", () => {
            resetWorkspaceForVaultClose(runtime, controllers);
        }),
        shell.on("core:folder:created", (envelope) => {
            handleCoreFolderCreated(runtime, controllers, envelope);
        }),
        shell.on("core:folder:deleted", (envelope) => {
            handleCoreFolderDeleted(runtime, controllers, envelope);
        }),
        shell.on("core:folder:renamed", (envelope) => {
            handleCoreFolderRenamed(runtime, controllers, envelope);
        }),
        shell.on("core:entity:created", (envelope) => {
            handleCoreEntityCreated(runtime, controllers, envelope);
        }),
        shell.on("core:entity:updated", (envelope) => {
            handleCoreEntityUpdated(runtime, controllers, envelope);
        }),
        shell.on("core:entity:moved", (envelope) => {
            handleCoreEntityMoved(runtime, controllers, envelope);
        }),
        shell.on("core:entity:deleted", (envelope) => {
            handleCoreEntityDeleted(runtime, controllers, envelope);
        }),
        shell.on("core:file:changed", (envelope) => {
            handleCoreFileChanged(runtime, controllers, envelope);
        }),
        shell.on("core:file:moved", (envelope) => {
            handleCoreFileMoved(runtime, controllers, envelope);
        }),
        shell.on("core:file-tags:updated", (envelope) => {
            handleCoreFileTagsUpdated(runtime, controllers, envelope);
        }),
        shell.on("core:index:health_changed", (envelope) => {
            handleCoreIndexHealthChanged(runtime, controllers, envelope);
        }),
        shell.on("core:index:rebuilt", (envelope) => {
            handleCoreIndexRebuilt(runtime, controllers, envelope);
        }),
        shell.on("app-sync:conflict-resolved", (payload) => {
            void controllers.conflict?.handleSyncConflictResolved?.(payload);
        }),
        shell.on("app-sync:conflicts-updated", (payload) => {
            controllers.conflict?.setSyncConflictCount?.(payload?.count ?? 0);
        }),
        shell.on("core:resync", (envelope) => {
            handleCoreResyncEvent(runtime, controllers, envelope);
        })
    );
}

/**
 * Clears all workspace documents, files, window views, timers, and overlays when the active vault closes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function resetWorkspaceForVaultClose(runtime, controllers) {
    const { autocomplete, state } = runtime;
    controllers.bookmarksTags?.resetForVaultClose?.();
    controllers.conflict?.closeActiveDialog();
    controllers.hoverPreview?.close?.();
    controllers.hoverPreview?.clearCache?.();
    controllers.undo?.clearAll?.();
    controllers.save.clearAutoSaveTimer("all");
    controllers.save.clearRawValidationTimer("all");
    controllers.inline.clearPendingInlineBlur("all");
    clearReactiveRefreshTimer(runtime);
    if (state.searchTimerId !== null) {
        cancelRuntimeTimer(runtime, state.searchTimerId);
        state.searchTimerId = null;
    }
    for (const pane of runtime.getVisiblePanes()) {
        resetPaneRuntimeState(pane, runtime);
        pane.backlinksFilter = "";
        pane.outgoingFilter = "";
        pane.outlineFilter = "";
        pane.outlineHeadingsOnly = false;
        pane.searchTagFilter = "";
        if (pane.drawers.search?.searchInput) {
            pane.drawers.search.searchInput.value = "";
        }
        if (pane.drawers.search?.tagFilterInput) {
            pane.drawers.search.tagFilterInput.value = "";
        }
        if (pane.drawers.search?.searchResultsList) {
            pane.drawers.search.searchResultsList.replaceChildren();
        }
        if (pane.drawers.backlinks?.filterInput) {
            pane.drawers.backlinks.filterInput.value = "";
        }
        if (pane.drawers.outgoing?.filterInput) {
            pane.drawers.outgoing.filterInput.value = "";
        }
        if (pane.drawers.outline?.filterInput) {
            pane.drawers.outline.filterInput.value = "";
        }
        if (pane.drawers.outline?.toggleButton) {
            pane.drawers.outline.toggleButton.setAttribute("aria-pressed", "false");
        }
    }
    autocomplete.close();
    controllers.explorer.closeQuickSwitcher();
    clearCutDimmingState(runtime);
    state.vaultGeneration += 1;
    runtime.documentStore?.resetForVaultGeneration(state.vaultGeneration);
    state.catalogResyncQueued = false;
    state.catalogRevision = (state.catalogRevision ?? 0) + 1;
    state.indexRebuildSyncInFlight = null;
    state.lastHandledRebuildSeq = 0;
    state.lastIndexHealthStatus = null;
    state.lastObservedEventSeq = 0;
    state.pendingDefaultOpen = false;
    state.isCommittingRename = false;
    state.activeSchema = null;
    state.allEntities = [];
    state.vaultFileTags = [];
    state.vaultFiles = [];
    state.vaultFolders = [];
    state.syncConflictCount = 0;
    runtime.remoteEntityBlocksCache?.clear();
    runtime.preloadedVaultFilesByPath?.clear();
    state.filterDirective = "all";
    state.searchHasMore = false;
    state.searchLoading = false;
    state.searchNextCursor = null;
    state.searchNextOffset = null;
    state.searchQuery = "";
    state.searchRequestSeq = (state.searchRequestSeq ?? 0) + 1;
    state.searchResults = [];
    state.searchTotalCount = 0;
    state.unlinkedMentionsCatalogSeq = (state.unlinkedMentionsCatalogSeq ?? 0) + 1;
    invalidateSearchCache(state);
    controllers.conflict?.syncIndicators();
    state.collapsedFolders.clear();
    state.entityPathLookup?.clear();
    state.entityRevisions.clear();
    state.workspace = createWorkspaceState();
    for (const windowId of runtime.windows.keys()) {
        ensureWindowPane(state.workspace, windowId);
    }
    controllers.explorer.rebuildLookupAndSelectors();
    controllers.explorer.syncSearchFilters();
    controllers.save.applyEditorConfig(null);
    for (const pane of runtime.getVisiblePanes()) {
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
    }
    controllers.explorer.syncRightPanelViews();
}

/**
 * Reloads any mounted windows whose active views changed from a deletion while refreshing affected history controls.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ activeChangedPanes?: Array<string>, touchedPanes: Array<string> }} removed Workspace removal outcome.
 */
function applyRemovedViewsToPanes(runtime, controllers, removed) {
    const activeChangedSet = new Set(
        Array.isArray(removed.activeChangedPanes)
            ? removed.activeChangedPanes
            : removed.touchedPanes
    );
    const touchedSet = new Set(removed.touchedPanes);
    let reloadedAny = false;
    for (const pane of runtime.getVisiblePanes()) {
        if (activeChangedSet.has(pane.paneId) || isPaneRuntimeEmpty(pane)) {
            void controllers.navigation.loadActiveViewFromBackend(pane.paneId, false);
            reloadedAny = true;
        } else if (touchedSet.has(pane.paneId)) {
            controllers.navigation.refreshHistoryButtons(pane.paneId);
            controllers.navigation.syncWindowShellMeta(pane.paneId);
        }
    }
    if (!reloadedAny && touchedSet.size === 0) {
        controllers.navigation.syncWindowShellMeta();
    }
}

/**
 * Clears active pane editor state matching a deleted entity ID across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} entityId Deleted entity ID.
 * @returns {boolean} True when at least one visible pane held the deleted entity.
 */
function clearDeletedEntityFromPanes(runtime, controllers, entityId) {
    const existingDoc = runtime.documentStore?.findByEntityId(entityId) ?? null;
    let clearedAny = false;
    for (const pane of runtime.getVisiblePanes()) {
        if (
            pane.activeDetail?.file.entity.id === entityId ||
            (existingDoc !== null && pane.document === existingDoc)
        ) {
            clearedAny = true;
            controllers.save.clearAutoSaveTimer(pane.paneId);
            controllers.renderer.disposeActiveDisplayView(pane.paneId);
            detachPaneFromDocument(runtime, pane);
            pane.activeDetail = null;
            pane.activeLayer2Validation = null;
            pane.activeRulesetErrors = [];
            pane.draftFile = null;
            pane.draftTitle = null;
            pane.inlineTarget = null;
            pane.inlineOriginFile = null;
            pane.inlineAutoSaved = false;
            hideExternalChangeBanner(runtime, controllers, pane.paneId);
        }
    }
    if (existingDoc !== null && existingDoc.status !== DOCUMENT_STATES.CLOSED) {
        existingDoc.close();
    }
    return clearedAny;
}

/**
 * Clears active pane file and invalid-`.nom` state matching a deleted relative path across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} normalizedPath Deleted normalized relative file path.
 * @returns {boolean} True when at least one visible pane held the deleted file.
 */
function clearDeletedVaultFileFromPanes(runtime, controllers, normalizedPath) {
    const existingDoc = runtime.documentStore?.findByPath(normalizedPath) ?? null;
    let clearedAny = false;
    for (const pane of runtime.getVisiblePanes()) {
        const matchesVaultFile =
            normalizeVaultRelativePath(pane.activeVaultFile?.relativePath) === normalizedPath;
        const matchesInvalidNom =
            normalizeVaultRelativePath(pane.activeInvalidNom?.relativePath) === normalizedPath;
        if (matchesVaultFile) {
            clearedAny = true;
            controllers.save.clearAutoSaveTimer(pane.paneId);
            controllers.renderer.disposeActivePluginHost(pane.paneId);
            detachPaneFromDocument(runtime, pane);
            pane.activeVaultFile = null;
            pane.rawTextEditor = null;
            hideExternalChangeBanner(runtime, controllers, pane.paneId);
        }
        if (matchesInvalidNom) {
            clearedAny = true;
            controllers.save.clearAutoSaveTimer(pane.paneId);
            controllers.save.clearRawValidationTimer(pane.paneId);
            detachPaneFromDocument(runtime, pane);
            pane.activeInvalidNom = null;
            pane.activeNomDiagnostic = null;
            hideExternalChangeBanner(runtime, controllers, pane.paneId);
        }
    }
    if (existingDoc !== null && existingDoc.status !== DOCUMENT_STATES.CLOSED) {
        existingDoc.close();
    }
    return clearedAny;
}

/**
 * Handles a `core:entity:created` envelope incrementally without triggering a full catalog reload.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityCreated(runtime, controllers, envelope) {
    const delta = applyEntityCreatedCatalogDelta(runtime.state, envelope?.event);
    if (delta.needsResync) {
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }
    commitCatalogDeltaUi(runtime, controllers, delta);
    const createdEntityId =
        typeof envelope?.event?.entityId === "string" && envelope.event.entityId.length > 0
            ? envelope.event.entityId
            : null;
    if (delta.changed && envelope?.source !== "ui" && createdEntityId !== null) {
        scheduleReactiveSync(runtime, controllers, { hydrateEntityId: createdEntityId });
    }
}

/**
 * Handles a `core:entity:deleted` envelope by clearing removed active entities across panes and updating window state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityDeleted(runtime, controllers, envelope) {
    const { state } = runtime;
    const entityId = envelope?.event?.entityId ?? null;
    const relativePath = envelope?.event?.relativePath ?? null;
    if (entityId !== null) {
        evictRemoteEntityBlocksCache(runtime, entityId);
        controllers.hoverPreview?.invalidateEntity?.(entityId, { closeIfShowing: true });
        controllers.undo?.clearEntity?.(entityId);
    }
    const clearedAny =
        entityId !== null ? clearDeletedEntityFromPanes(runtime, controllers, entityId) : false;
    const delta = applyEntityDeletedCatalogDelta(state, entityId, relativePath);
    commitCatalogDeltaUi(runtime, controllers, delta);
    if (entityId !== null) {
        const removed = removeEntityFromWorkspace(state.workspace, entityId);
        if (
            clearedAny ||
            removed.activeChangedPanes.length > 0 ||
            removed.touchedPanes.length > 0
        ) {
            applyRemovedViewsToPanes(runtime, controllers, removed);
        }
    }
}

/**
 * Handles a `core:entity:moved` envelope by applying the incremental path/title delta and updating panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityMoved(runtime, controllers, envelope) {
    const entityId = envelope?.event?.entityId ?? null;
    const oldRelativePath = envelope?.event?.oldRelativePath ?? null;
    const newRelativePath = envelope?.event?.newRelativePath ?? null;
    if (typeof oldRelativePath === "string" && oldRelativePath.length > 0) {
        controllers.hoverPreview?.invalidateMediaFile?.(oldRelativePath, { closeIfShowing: true });
    }
    if (entityId !== null) {
        evictRemoteEntityBlocksCache(runtime, entityId);
        controllers.hoverPreview?.invalidateEntity?.(entityId);
    }
    const delta = applyEntityMovedCatalogDelta(runtime.state, {
        entityId,
        newRelativePath,
        oldRelativePath,
        title: typeof envelope?.event?.title === "string" ? envelope.event.title : null,
    });
    if (delta.needsResync) {
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }
    commitCatalogDeltaUi(runtime, controllers, delta);

    const movedDoc = entityId !== null ? (runtime.documentStore?.findByEntityId(entityId) ?? null) : null;
    if (movedDoc !== null && typeof newRelativePath === "string") {
        runtime.documentStore?.rekey(movedDoc, {
            entityId,
            kind: "nom_entity",
            relativePath: newRelativePath,
        });
    }

    let matchedAny = false;
    let hasOtherActiveEntity = false;
    for (const pane of runtime.getVisiblePanes()) {
        const isActive = entityId !== null && pane.activeDetail?.file.entity.id === entityId;
        if (isActive) {
            matchedAny = true;
            if (typeof newRelativePath === "string") {
                syncMovedActiveEntityTitle(controllers, pane, newRelativePath);
            }
        } else if (pane.activeDetail !== null) {
            hasOtherActiveEntity = true;
        }
    }

    const isOwnUiMove = envelope?.source === "ui" && matchedAny;
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: matchedAny && !isOwnUiMove,
        refreshActiveLinks: hasOtherActiveEntity,
    });
}

/**
 * Handles a `core:entity:updated` envelope incrementally and avoids redundant reloads for self-initiated saves.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityUpdated(runtime, controllers, envelope) {
    const { state } = runtime;
    const entityId = envelope?.event?.entityId ?? null;
    if (entityId !== null) {
        evictRemoteEntityBlocksCache(runtime, entityId);
        controllers.hoverPreview?.invalidateEntity?.(entityId);
    }
    const eventRevision =
        typeof envelope?.event?.revision === "string" ? envelope.event.revision : null;
    const previousKnownRevision =
        entityId !== null ? (state.entityRevisions.get(entityId) ?? null) : null;

    const eventRelativePath =
        typeof envelope?.event?.relativePath === "string" ? envelope.event.relativePath : null;
    const openDoc =
        runtime.documentStore?.findByEntityId(entityId) ??
        runtime.documentStore?.findByPath(eventRelativePath) ??
        null;

    const delta = applyEntityUpdatedCatalogDelta(state, envelope?.event);
    if (delta.needsResync) {
        if (
            openDoc !== null &&
            openDoc.status !== DOCUMENT_STATES.CLOSED &&
            envelope?.source !== "ui"
        ) {
            reconcileDocumentDirtyFromPanes(runtime, controllers, openDoc);
            const transition = openDoc.transition({
                deleted: false,
                entityId,
                relativePath: eventRelativePath ?? openDoc.state.relativePath,
                revision: eventRevision,
                source: envelope?.source ?? null,
                type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
                vaultGeneration: state.vaultGeneration,
            });
            scheduleReactiveSync(runtime, controllers, {
                fullCatalogResync: true,
                refreshActiveEntity: transition.toState === DOCUMENT_STATES.LOADING,
            });
            return;
        }
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }
    commitCatalogDeltaUi(runtime, controllers, delta);
    if (!delta.changed && entityId !== null && envelope?.source !== "ui") {
        controllers.explorer?.invalidateUnlinkedMentions?.(entityId);
    }

    if (openDoc !== null && openDoc.status !== DOCUMENT_STATES.CLOSED) {
        reconcileDocumentDirtyFromPanes(runtime, controllers, openDoc);
        if (
            envelope?.source === "ui" &&
            (openDoc.status === DOCUMENT_STATES.SAVING || eventRevision === null)
        ) {
            return;
        }
        if (
            eventRevision !== null &&
            previousKnownRevision === eventRevision &&
            openDoc.revision === eventRevision
        ) {
            return;
        }
        const transition = openDoc.transition({
            deleted: false,
            entityId,
            relativePath: envelope?.event?.relativePath ?? openDoc.state.relativePath,
            revision: eventRevision,
            source: envelope?.source ?? null,
            type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
            vaultGeneration: state.vaultGeneration,
        });
        if (
            transition.ignoredReason === "same_revision" ||
            transition.ignoredReason === "deferred_while_saving" ||
            transition.toState === DOCUMENT_STATES.CONFLICT
        ) {
            return;
        }
        if (transition.toState === DOCUMENT_STATES.LOADING) {
            scheduleReactiveSync(runtime, controllers, {
                refreshActiveEntity: true,
            });
        }
        return;
    }

    const matchingPanes =
        entityId !== null
            ? runtime
                  .getVisiblePanes()
                  .filter((pane) => pane.activeDetail?.file.entity.id === entityId)
            : [];
    const isActive = matchingPanes.length > 0;
    const matchesLoadedRevision =
        eventRevision !== null &&
        isActive &&
        matchingPanes.every((pane) => pane.activeDetail?.revision === eventRevision);
    const isOwnUiSave =
        (envelope?.source === "ui" && isActive) ||
        matchesLoadedRevision ||
        (eventRevision !== null && previousKnownRevision === eventRevision && isActive);
    const shouldReloadActive = isActive && !isOwnUiSave;
    const shouldHydrateCatalogFields =
        delta.changed &&
        envelope?.source !== "ui" &&
        typeof entityId === "string" &&
        entityId.length > 0 &&
        !shouldReloadActive;
    scheduleReactiveSync(runtime, controllers, {
        hydrateEntityId: shouldHydrateCatalogFields ? entityId : null,
        refreshActiveEntity: shouldReloadActive,
    });
}

/**
 * Handles a `core:file:changed` envelope for non-`.nom` vault files and invalid `.nom` files incrementally.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFileChanged(runtime, controllers, envelope) {
    const relativePath = envelope?.event?.relativePath ?? null;
    const changeKind = envelope?.event?.changeKind ?? null;
    if (typeof relativePath === "string" && relativePath.length > 0) {
        controllers.hoverPreview?.invalidateMediaFile?.(relativePath, {
            closeIfShowing: changeKind === "deleted",
        });
    }
    const delta = applyVaultFileChangedCatalogDelta(runtime.state, envelope?.event);
    if (delta.needsResync) {
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }
    commitCatalogDeltaUi(runtime, controllers, delta);

    if (changeKind === "deleted" && typeof relativePath === "string") {
        handleCoreFileDeleted(runtime, controllers, relativePath);
        return;
    }

    const isOwnUiSave = envelope?.source === "ui";
    const openDoc =
        relativePath !== null ? (runtime.documentStore?.findByPath(relativePath) ?? null) : null;
    if (openDoc !== null && openDoc.status !== DOCUMENT_STATES.CLOSED) {
        if (isOwnUiSave) {
            return;
        }
        reconcileDocumentDirtyFromPanes(runtime, controllers, openDoc);
        const eventRevision =
            typeof envelope?.event?.revision === "string" ? envelope.event.revision : null;
        const transition = openDoc.transition({
            deleted: false,
            entityId: openDoc.state.entityId,
            relativePath,
            revision: eventRevision,
            source: envelope?.source ?? null,
            type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
            vaultGeneration: runtime.state.vaultGeneration,
        });
        if (
            transition.ignoredReason === "same_revision" ||
            transition.ignoredReason === "deferred_while_saving" ||
            transition.toState === DOCUMENT_STATES.CONFLICT
        ) {
            return;
        }
        if (transition.toState === DOCUMENT_STATES.LOADING) {
            const isNomKind =
                openDoc.state.kind === "nom_entity" || openDoc.state.kind === "invalid_nom";
            scheduleReactiveSync(runtime, controllers, {
                refreshActiveEntity: isNomKind,
                refreshActiveFile: !isNomKind,
            });
        }
        return;
    }

    let refreshDoc = false;
    let refreshFile = false;

    for (const pane of runtime.getVisiblePanes()) {
        const isActiveFile =
            relativePath !== null && pane.activeVaultFile?.relativePath === relativePath;
        const isActiveInvalidNom =
            relativePath !== null && pane.activeInvalidNom?.relativePath === relativePath;
        const isActiveNomDoc =
            relativePath !== null && pane.activeDetail?.relativePath === relativePath;

        if ((isActiveInvalidNom || isActiveNomDoc) && !isOwnUiSave) {
            refreshDoc = true;
        }
        if (isActiveFile && !isOwnUiSave) {
            refreshFile = true;
        }
    }

    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: refreshDoc,
        refreshActiveFile: refreshFile,
    });
}

/**
 * Handles external deletion of a non-`.nom` or invalid-`.nom` vault file by clearing matching
 * window views and active pane state across mounted windows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Deleted vault-relative file path.
 */
function handleCoreFileDeleted(runtime, controllers, relativePath) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    if (normalizedPath.length === 0) {
        return;
    }
    controllers.bookmarksTags?.recordVaultFileTagsOverride?.(normalizedPath, null);
    clearDeletedVaultFileFromPanes(runtime, controllers, normalizedPath);
    const removed = removeVaultFileFromWorkspace(runtime.state.workspace, normalizedPath);
    if (removed.removedAny || removed.touchedPanes.length > 0) {
        applyRemovedViewsToPanes(runtime, controllers, removed);
        runtime.markSessionStateDirty();
    }
}

/**
 * Handles a `core:file:moved` envelope for non-`.nom` vault files moved via UI, HTTP, or MCP incrementally.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFileMoved(runtime, controllers, envelope) {
    const { state } = runtime;
    const oldRelativePath = envelope?.event?.oldRelativePath ?? null;
    const newRelativePath = envelope?.event?.newRelativePath ?? null;
    if (typeof oldRelativePath === "string" && oldRelativePath.length > 0) {
        controllers.hoverPreview?.invalidateMediaFile?.(oldRelativePath, { closeIfShowing: true });
    }
    const delta = applyVaultFileMovedCatalogDelta(state, oldRelativePath, newRelativePath);
    if (delta.needsResync) {
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }
    if (typeof oldRelativePath === "string") {
        for (const pane of runtime.getVisiblePanes()) {
            const extendedPane = /** @type {AppBasePaneRuntimeExtended} */ (pane);
            if (extendedPane.renamingFilePath === oldRelativePath) {
                extendedPane.renamingFilePath = null;
            }
        }
    }
    commitCatalogDeltaUi(runtime, controllers, delta);

    let matchedFile = false;
    let matchedInvalidNom = false;
    if (typeof oldRelativePath === "string" && typeof newRelativePath === "string") {
        const normalizedOld = normalizeVaultRelativePath(oldRelativePath);
        const normalizedNew = normalizeVaultRelativePath(newRelativePath);
        if (normalizedOld.length > 0 && normalizedNew.length > 0 && normalizedOld !== normalizedNew) {
            const movedEntry =
                (runtime.state.vaultFileTags ?? []).find(
                    (entry) => normalizeVaultRelativePath(entry?.relativePath) === normalizedNew
                ) ?? null;
            controllers.bookmarksTags?.recordVaultFileTagsOverride?.(normalizedOld, null);
            if (movedEntry !== null) {
                controllers.bookmarksTags?.recordVaultFileTagsOverride?.(normalizedNew, movedEntry);
            }
        }
        controllers.bookmarksTags?.handleFileMoved?.(oldRelativePath, newRelativePath);
        const viewsChanged = updateVaultFilePathInWorkspace(
            state.workspace,
            oldRelativePath,
            newRelativePath
        );
        for (const pane of runtime.getVisiblePanes()) {
            if (pane.activeVaultFile?.relativePath === oldRelativePath) {
                matchedFile = true;
                const nextActiveFile = {
                    ...pane.activeVaultFile,
                    fileName: extractVaultFileName(newRelativePath),
                    relativePath: newRelativePath,
                };
                if ("folderPath" in nextActiveFile) {
                    nextActiveFile.folderPath = parentFolderPath(newRelativePath);
                }
                pane.activeVaultFile = nextActiveFile;
                if (pane.document !== null) {
                    runtime.documentStore?.rekey(pane.document, {
                        entityId: null,
                        kind: pane.document.state.kind,
                        relativePath: newRelativePath,
                    });
                    pane.document.updateMetadata({
                        relativePath: newRelativePath,
                        vaultFile: nextActiveFile,
                    });
                }
            } else if (pane.activeInvalidNom?.relativePath === oldRelativePath) {
                matchedInvalidNom = true;
                pane.activeInvalidNom = {
                    ...pane.activeInvalidNom,
                    fileName: extractVaultFileName(newRelativePath),
                    relativePath: newRelativePath,
                    title: extractTitleFromRelativePath(newRelativePath),
                };
                if (pane.document !== null) {
                    runtime.documentStore?.rekey(pane.document, {
                        entityId: null,
                        kind: "invalid_nom",
                        relativePath: newRelativePath,
                    });
                    pane.document.updateMetadata({
                        invalidNom: pane.activeInvalidNom,
                        relativePath: newRelativePath,
                    });
                }
                controllers.renderer.syncEntityChrome(pane.paneId, false);
            }
        }
        if (matchedFile || viewsChanged) {
            controllers.navigation.syncWindowShellMeta();
        }
    }

    const isOwnUiMove = envelope?.source === "ui" && (matchedFile || matchedInvalidNom);
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: matchedInvalidNom && !isOwnUiMove,
        refreshActiveFile: matchedFile && !isOwnUiMove,
    });
}

/**
 * Handles a `core:file-tags:updated` envelope by updating `state.vaultFileTags` incrementally
 * and re-rendering mounted Tags drawers without touching the file tree.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFileTagsUpdated(runtime, controllers, envelope) {
    const event = envelope?.event ?? null;
    const relativePath = normalizeVaultRelativePath(event?.relativePath);
    if (relativePath.length > 0) {
        const nextTags = Array.isArray(event?.tags)
            ? event.tags.filter((tag) => typeof tag === "string" && tag.length > 0)
            : [];
        const nextSource =
            event?.source === "sidecar" || event?.source === "embedded" ? event.source : "none";
        const nextSidecarPath =
            typeof event?.sidecarPath === "string" && event.sidecarPath.length > 0
                ? event.sidecarPath
                : null;
        controllers.bookmarksTags?.recordVaultFileTagsOverride?.(
            relativePath,
            nextTags.length > 0
                ? {
                      relativePath,
                      sidecarPath: nextSidecarPath,
                      source: nextSource,
                      tags: nextTags,
                  }
                : null
        );
    }
    const delta = applyVaultFileTagsUpdatedCatalogDelta(runtime.state, event);
    commitCatalogDeltaUi(runtime, controllers, delta);
}

/**
 * Handles a `core:folder:created` envelope incrementally without triggering a full catalog reload.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFolderCreated(runtime, controllers, envelope) {
    const delta = applyFolderCreatedCatalogDelta(runtime.state, envelope?.event?.relativePath);
    if (delta.needsResync) {
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }
    commitCatalogDeltaUi(runtime, controllers, delta);
}

/**
 * Handles a `core:folder:deleted` envelope by pruning the deleted folder subtree from the catalog,
 * active panes, and window views without a full catalog reload.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFolderDeleted(runtime, controllers, envelope) {
    const { state } = runtime;
    const relativePath = envelope?.event?.relativePath ?? null;
    controllers.hoverPreview?.close?.();
    controllers.hoverPreview?.clearCache?.();
    const delta = applyFolderDeletedCatalogDelta(state, relativePath);
    if (delta.needsResync) {
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }
    if (typeof relativePath === "string") {
        for (const pane of runtime.getVisiblePanes()) {
            const extendedPane = /** @type {AppBasePaneRuntimeExtended} */ (pane);
            if (isPathInsideFolder(extendedPane.renamingFolderPath ?? null, relativePath)) {
                extendedPane.renamingFolderPath = null;
            }
            if (isPathInsideFolder(extendedPane.renamingFilePath ?? null, relativePath)) {
                extendedPane.renamingFilePath = null;
            }
        }
    }
    /** @type {Set<string>} */
    const activeChangedPanes = new Set();
    /** @type {Set<string>} */
    const touchedPanes = new Set();
    let clearedAnyPane = false;
    let removedAnyView = false;

    for (const deletedId of delta.deletedEntityIds ?? []) {
        controllers.undo?.clearEntity?.(deletedId);
        if (clearDeletedEntityFromPanes(runtime, controllers, deletedId)) {
            clearedAnyPane = true;
        }
        const removed = removeEntityFromWorkspace(state.workspace, deletedId);
        if (removed.activeChangedPanes.length > 0 || removed.touchedPanes.length > 0) {
            removedAnyView = true;
            for (const paneId of removed.touchedPanes) {
                touchedPanes.add(paneId);
            }
            for (const paneId of removed.activeChangedPanes) {
                activeChangedPanes.add(paneId);
            }
        }
    }
    for (const deletedPath of delta.deletedFilePaths ?? []) {
        const normalizedPath = normalizeVaultRelativePath(deletedPath);
        if (normalizedPath.length === 0) {
            continue;
        }
        if (clearDeletedVaultFileFromPanes(runtime, controllers, normalizedPath)) {
            clearedAnyPane = true;
        }
        const removed = removeVaultFileFromWorkspace(state.workspace, normalizedPath);
        if (removed.removedAny || removed.touchedPanes.length > 0) {
            removedAnyView = true;
            for (const paneId of removed.touchedPanes) {
                touchedPanes.add(paneId);
                activeChangedPanes.add(paneId);
            }
        }
    }

    if (clearedAnyPane || removedAnyView || touchedPanes.size > 0 || activeChangedPanes.size > 0) {
        applyRemovedViewsToPanes(runtime, controllers, {
            activeChangedPanes: [...activeChangedPanes],
            touchedPanes: [...touchedPanes],
        });
        runtime.markSessionStateDirty();
    }
    commitCatalogDeltaUi(runtime, controllers, delta, { skipShellMetaSync: true });
}

/**
 * Handles a `core:folder:renamed` envelope by rewriting the affected subtree in the catalog,
 * window views, active panes, and collapsed folder paths without triggering a full catalog reload.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFolderRenamed(runtime, controllers, envelope) {
    const { state } = runtime;
    const oldRelativePath = envelope?.event?.oldRelativePath ?? null;
    const newRelativePath = envelope?.event?.newRelativePath ?? null;
    if (typeof oldRelativePath === "string" && oldRelativePath.length > 0) {
        controllers.hoverPreview?.invalidateMediaFile?.(oldRelativePath, { closeIfShowing: true });
    }
    controllers.hoverPreview?.clearCache?.();
    const delta = applyFolderRenamedCatalogDelta(state, oldRelativePath, newRelativePath);
    if (delta.needsResync) {
        scheduleReactiveSync(runtime, controllers, { fullCatalogResync: true });
        return;
    }

    const isOwnUiRename = envelope?.source === "ui";
    remapCollapsedFoldersForRename(state.collapsedFolders, oldRelativePath, newRelativePath);
    if (typeof oldRelativePath === "string" && typeof newRelativePath === "string") {
        controllers.bookmarksTags?.handleFolderRenamed?.(oldRelativePath, newRelativePath);
    }
    const viewsChanged = updateFolderPrefixInWorkspace(
        state.workspace,
        oldRelativePath,
        newRelativePath
    );
    let activeFileInside = false;
    let activeDocInside = false;
    let activeInvalidNomInside = false;
    let hasOtherDoc = false;
    /** @type {Set<import("./document_store.js").DocumentInstance>} */
    const rekeyedDocuments = new Set();

    for (const pane of runtime.getVisiblePanes()) {
        const extendedPane = /** @type {AppBasePaneRuntimeExtended} */ (pane);
        if (isPathInsideFolder(extendedPane.renamingFolderPath ?? null, oldRelativePath)) {
            extendedPane.renamingFolderPath = null;
        }
        if (isPathInsideFolder(extendedPane.renamingFilePath ?? null, oldRelativePath)) {
            extendedPane.renamingFilePath = null;
        }
        const rewritten = rewritePanePathsForFolderRename(pane, oldRelativePath, newRelativePath, {
            deferDocumentRekey: true,
        });
        if (
            (rewritten.docChanged || rewritten.fileChanged || rewritten.invalidNomChanged) &&
            pane.document !== null &&
            rewritten.rewrittenPath !== null &&
            !rekeyedDocuments.has(pane.document)
        ) {
            rekeyedDocuments.add(pane.document);
            if (runtime.documentStore) {
                runtime.documentStore.rekey(pane.document, {
                    entityId: pane.document.state.entityId,
                    kind: pane.document.state.kind,
                    relativePath: rewritten.rewrittenPath,
                });
            } else {
                pane.document.updateMetadata({ relativePath: rewritten.rewrittenPath });
            }
        }
        if (rewritten.fileChanged) {
            activeFileInside = true;
        }
        if (rewritten.docChanged) {
            activeDocInside = true;
        } else if (pane.activeDetail !== null) {
            hasOtherDoc = true;
        }
        if (rewritten.invalidNomChanged) {
            activeInvalidNomInside = true;
        }
    }

    commitCatalogDeltaUi(runtime, controllers, delta);
    if (activeFileInside || activeInvalidNomInside || viewsChanged) {
        controllers.navigation.syncWindowShellMeta();
    }

    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: (activeDocInside || activeInvalidNomInside) && !isOwnUiRename,
        refreshActiveFile: activeFileInside && !isOwnUiRename,
        refreshActiveLinks: hasOtherDoc && !isOwnUiRename,
    });
}

/**
 * Tracks `core:index:health_changed` transitions and triggers one controlled full catalog resync
 * when the disposable `SQLite` index finishes recovering (`rebuilding` or `degraded` -> `current`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreIndexHealthChanged(runtime, controllers, envelope) {
    const nextStatus = envelope?.event?.health?.status ?? null;
    if (typeof nextStatus !== "string") {
        return;
    }
    const previousStatus = runtime.state.lastIndexHealthStatus;
    runtime.state.lastIndexHealthStatus = /** @type {IndexHealthStatus} */ (nextStatus);
    if (
        (previousStatus === "rebuilding" || previousStatus === "degraded") &&
        nextStatus === "current"
    ) {
        const hasOpenNom = runtime
            .getVisiblePanes()
            .some((pane) => pane.activeDetail !== null || pane.activeInvalidNom !== null);
        scheduleReactiveSync(runtime, controllers, {
            fullCatalogResync: true,
            refreshActiveEntity: hasOpenNom,
        });
    }
}

/**
 * Handles a `core:index:rebuilt` envelope by scheduling a coalesced full catalog resync,
 * deduplicating duplicate event sequences and skipping redundant resyncs while an index rebuild
 * resync triggered by `index:rebuilt` is already running.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} [envelope] Optional Core event envelope.
 */
function handleCoreIndexRebuilt(runtime, controllers, envelope = null) {
    const { state } = runtime;
    const eventSeq =
        Number.isFinite(envelope?.seq) && envelope.seq > 0 ? /** @type {number} */ (envelope.seq) : null;
    if (eventSeq !== null && eventSeq === state.lastHandledRebuildSeq) {
        return;
    }
    if (eventSeq !== null) {
        state.lastHandledRebuildSeq = eventSeq;
    }
    if (state.indexRebuildSyncInFlight !== null && state.indexRebuildSyncInFlight !== undefined) {
        return;
    }
    controllers.hoverPreview?.clearCache?.();
    const visiblePanes = runtime.getVisiblePanes();
    scheduleReactiveSync(runtime, controllers, {
        fullCatalogResync: true,
        refreshActiveEntity: visiblePanes.some(
            (pane) => pane.activeDetail !== null || pane.activeInvalidNom !== null
        ),
        refreshActiveFile: visiblePanes.some((pane) => pane.activeVaultFile !== null),
    });
}

/**
 * Handles a `core:resync` envelope by refreshing editor config, schema, and scheduling a single
 * coalesced full catalog resync unless the shell already hydrated a newly switched vault snapshot.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core resync envelope.
 */
function handleCoreResyncEvent(runtime, controllers, envelope) {
    controllers.hoverPreview?.clearCache?.();
    if (Number.isFinite(envelope?.seq) && envelope.seq > runtime.state.lastObservedEventSeq) {
        runtime.state.lastObservedEventSeq = envelope.seq;
    }
    void controllers.save.refreshEditorConfig();
    void controllers.save.refreshActiveSchema();
    void controllers.bookmarksTags?.loadBookmarksFromConfig?.({ ignoreWhileSaving: true });
    void controllers.bookmarksTags?.loadVaultFileTags?.();
    controllers.conflict?.syncIndicators?.();
    if (envelope?.catalogAlreadyHydrated) {
        return;
    }
    const visiblePanes = runtime.getVisiblePanes();
    scheduleReactiveSync(runtime, controllers, {
        fullCatalogResync: true,
        refreshActiveEntity: visiblePanes.some(
            (pane) => pane.activeDetail !== null || pane.activeInvalidNom !== null
        ),
        refreshActiveFile: visiblePanes.some((pane) => pane.activeVaultFile !== null),
    });
}

/**
 * Handles a shell `index:rebuilt` event by coalescing with any pending or in-flight
 * `core:index:rebuilt` resync so one rebuild performs at most one catalog reload and one
 * clean-pane reload while preserving dirty panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ snapshot?: VaultSnapshot | null } | null | undefined} [payload] Optional shell event payload.
 * @returns {Promise<void>}
 */
function handleIndexRebuiltEvent(runtime, controllers, payload) {
    const { state } = runtime;
    controllers.hoverPreview?.clearCache?.();
    if (state.indexRebuildSyncInFlight !== null && state.indexRebuildSyncInFlight !== undefined) {
        return state.indexRebuildSyncInFlight;
    }
    const hadPendingLinks = Boolean(state.pendingActiveLinksRefresh);
    clearReactiveRefreshTimer(runtime);
    const capturedGeneration = state.vaultGeneration;

    const runRebuildSync = async () => {
        await controllers.save.refreshCatalogAndStats(payload?.snapshot ?? null);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        const reloadedDocs = new Set();
        let reloadedAnyEntity = false;
        for (const pane of runtime.getVisiblePanes()) {
            const doc = pane.document ?? null;
            if (doc !== null) {
                if (reloadedDocs.has(doc)) {
                    continue;
                }
                if (getPanesForDocument(runtime, doc).some((candidate) => isPaneDirty(controllers, candidate))) {
                    continue;
                }
                reloadedDocs.add(doc);
            } else if (isPaneDirty(controllers, pane)) {
                continue;
            }
            if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
                reloadedAnyEntity = true;
                await reloadActiveEntityFromDisk(runtime, controllers, {
                    force: false,
                    paneId: pane.paneId,
                });
                if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                    return;
                }
            } else if (pane.activeVaultFile !== null) {
                await reloadActiveVaultFileFromDisk(runtime, controllers, {
                    force: false,
                    paneId: pane.paneId,
                });
                if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                    return;
                }
            }
        }
        if (hadPendingLinks && !reloadedAnyEntity && !runtime.disposed && state.vaultGeneration === capturedGeneration) {
            await refreshActiveEntityLinks(runtime, controllers);
        }
    };

    const syncPromise = runRebuildSync().finally(() => {
        if (state.indexRebuildSyncInFlight === syncPromise) {
            state.indexRebuildSyncInFlight = null;
        }
    });
    state.indexRebuildSyncInFlight = syncPromise;
    return syncPromise;
}

/**
 * Handles a shell `plugins:changed` event by refreshing `ActiveSchema`, re-rendering active `.nom` entity
 * Web Components, and re-evaluating plugin or binary vault file panes across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function handlePluginsChangedEvent(runtime, controllers) {
    controllers.hoverPreview?.close?.();
    const capturedGeneration = runtime.state.vaultGeneration;
    await controllers.save.refreshActiveSchema();
    if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
        return;
    }
    for (const pane of runtime.getVisiblePanes()) {
        const activeVaultFile = pane.activeVaultFile;
        if (
            activeVaultFile?.kind === "plugin_handled" ||
            activeVaultFile?.kind === "binary_unsupported"
        ) {
            if (pane.document !== null && pane.document.status !== DOCUMENT_STATES.LOADING) {
                pane.document.transition({
                    type: DOCUMENT_EVENTS.RELOAD_REQUESTED,
                    vaultGeneration: runtime.state.vaultGeneration,
                });
            }
            await controllers.navigation.loadVaultFileIntoActiveView(
                activeVaultFile.relativePath,
                pane.paneId
            );
            continue;
        }
        if (pane.activeDetail !== null && !pane.rawMode) {
            controllers.renderer.renderActiveWorkspace(pane.paneId);
        }
    }
}

/**
 * Handles a shell `theme:changed` event by propagating the updated color theme in place to
 * mounted `.nom` plugin handlers without tearing down active inline editors or losing focus.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ theme?: string } | null | undefined} [payload] Theme change payload.
 */
function handleThemeChangedEvent(runtime, controllers, payload) {
    const nextTheme =
        typeof payload?.theme === "string" && payload.theme.length > 0
            ? payload.theme
            : typeof runtime.shell.getTheme === "function"
              ? runtime.shell.getTheme()
              : "dark";
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.activeDetail !== null && !pane.rawMode) {
            controllers.renderer.updateActiveWorkspaceTheme(pane.paneId, nextTheme);
        }
    }
}

/**
 * Tracks monotonic event sequence numbers across all `core:event` envelopes and triggers one
 * controlled full catalog resync if a sequence gap (`receivedSeq > lastObservedEventSeq + 1`) occurs
 * without already being handled by the App Shell.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function observeCoreEventSequence(runtime, controllers, envelope) {
    const { state } = runtime;
    const eventType = envelope?.event?.type;
    if (
        typeof eventType !== "string" ||
        eventType === "resync_required" ||
        eventType === "vault_opened" ||
        eventType === "vault_closed" ||
        !Number.isFinite(envelope?.seq) ||
        envelope.seq <= 0
    ) {
        return;
    }
    if (envelope.sequenceGapHandled) {
        if (envelope.seq > state.lastObservedEventSeq) {
            state.lastObservedEventSeq = envelope.seq;
        }
        return;
    }
    if (state.lastObservedEventSeq > 0 && envelope.seq > state.lastObservedEventSeq + 1) {
        state.lastObservedEventSeq = envelope.seq;
        const visiblePanes = runtime.getVisiblePanes();
        scheduleReactiveSync(runtime, controllers, {
            fullCatalogResync: true,
            refreshActiveEntity: visiblePanes.some(
                (pane) => pane.activeDetail !== null || pane.activeInvalidNom !== null
            ),
            refreshActiveFile: visiblePanes.some((pane) => pane.activeVaultFile !== null),
        });
        return;
    }
    if (envelope.seq > state.lastObservedEventSeq) {
        state.lastObservedEventSeq = envelope.seq;
    }
}
