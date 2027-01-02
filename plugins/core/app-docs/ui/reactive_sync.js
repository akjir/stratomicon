// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault snapshot application, initial multi-window bootstrap, workspace session state restoration,
 * and assembly of the `app-base` reactive synchronization controller.
 */

import { clearRemoteEntityBlocksCache } from "./app_docs_runtime.js";
import { createEmptyBookmarksStore } from "./bookmarks_model.js";
import { clearCutDimmingState } from "./clipboard_actions.js";
import { registerCoreEventHandlers } from "./core_event_handlers.js";
import {
    clearReactiveRefreshTimer,
    hideExternalChangeBanner,
    refreshActiveEntityLinks,
    reloadActiveEntityFromDisk,
    reloadActiveVaultFileFromDisk,
    scheduleReactiveSync,
    showExternalChangeBanner,
} from "./external_conflict_sync.js";
import { invalidateSearchCache, isSearchCacheCurrent } from "./search_inspector_controller.js";
import { createWorkspaceState, ensureWindowPane, getActiveWindowView } from "./workspace_model.js";
import { resetPaneRuntimeState } from "./workspace_pane_state.js";
import {
    APP_BASE_STATE_VERSION,
    reconcileAppBaseWorkspaceState,
} from "./workspace_session_state.js";

const PREFERRED_STARTER_ENTITY_ID = "4wElC0mE1a";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseReactiveController} AppBaseReactiveController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the reactive synchronization and vault lifecycle controller for `app-base`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseReactiveController}
 */
export function createReactiveSyncController(runtime, controllers) {
    return {
        applyVaultSnapshot: (snapshot) => applyVaultSnapshot(runtime, controllers, snapshot),
        clearReactiveRefreshTimer: () => clearReactiveRefreshTimer(runtime),
        hideExternalChangeBanner: (paneId) =>
            hideExternalChangeBanner(runtime, controllers, paneId),
        openDefaultInitialView: () => openDefaultInitialView(runtime, controllers),
        refreshActiveEntityLinks: (paneId = null) =>
            refreshActiveEntityLinks(runtime, controllers, paneId),
        registerCoreEventHandlers: (disposers) =>
            registerCoreEventHandlers(runtime, controllers, disposers),
        reloadActiveEntityFromDisk: (reloadOptions = {}) =>
            reloadActiveEntityFromDisk(runtime, controllers, reloadOptions),
        reloadActiveVaultFileFromDisk: (reloadOptions = {}) =>
            reloadActiveVaultFileFromDisk(runtime, controllers, reloadOptions),
        restoreSavedWorkspaceState: (saved) =>
            restoreSavedWorkspaceState(runtime, controllers, saved),
        scheduleReactiveSync: (syncOptions = {}) =>
            scheduleReactiveSync(runtime, controllers, syncOptions),
        showExternalChangeBanner: (paneId, message, conflictInfo) => {
            showExternalChangeBanner(runtime, paneId, message, conflictInfo);
            controllers.conflict?.syncIndicators();
        },
    };
}

/**
 * Restores the saved scroll offset for `paneId` when no deep-linked block scroll overrides it.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} paneId Restored window ID.
 */
function applyRestoredPaneScrollTop(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const activeView = getActiveWindowView(runtime.state.workspace, paneId);
    const scrollElement = pane?.viewport?.workspaceScroll;
    if (!scrollElement || activeView === null || activeView.highlightedBlockId !== null) {
        return;
    }
    if (Number.isFinite(activeView.scrollTop) && activeView.scrollTop > 0) {
        scrollElement.scrollTop = activeView.scrollTop;
    }
}

/**
 * Applies an initial or newly opened vault snapshot, resets open windows, and opens or restores tabs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {VaultSnapshot | null | undefined} snapshot Vault snapshot emitted by the App Shell.
 * @returns {Promise<void>}
 */
async function applyVaultSnapshot(runtime, controllers, snapshot) {
    if (!snapshot) {
        return;
    }
    const { state } = runtime;
    clearReactiveRefreshTimer(runtime);
    controllers.bookmarksTags?.dispose?.();
    controllers.conflict?.closeActiveDialog();
    controllers.hoverPreview?.close?.();
    controllers.hoverPreview?.clearCache?.();
    controllers.save.clearAutoSaveTimer("all");
    controllers.save.clearRawValidationTimer("all");
    controllers.inline.clearPendingInlineBlur("all");
    for (const pane of runtime.getVisiblePanes()) {
        resetPaneRuntimeState(pane, runtime);
        pane.backlinksFilter = "";
        pane.bookmarksFilter = "";
        pane.outgoingFilter = "";
        pane.outlineFilter = "";
        pane.outlineHeadingsOnly = false;
        pane.searchTagFilter = "";
        pane.tagsFilter = "";
    }
    clearCutDimmingState(runtime);
    clearRemoteEntityBlocksCache(runtime);
    state.vaultGeneration += 1;
    controllers.undo?.clearAll();
    const expectedGeneration = state.vaultGeneration;
    runtime.documentStore?.resetForVaultGeneration(expectedGeneration);
    state.catalogResyncQueued = false;
    state.indexRebuildSyncInFlight = null;
    state.lastHandledRebuildSeq = 0;
    state.lastIndexHealthStatus = snapshot.indexHealth?.status ?? "current";
    state.lastObservedEventSeq = 0;
    state.pendingDefaultOpen = false;
    state.isCommittingRename = false;
    state.allEntities = Array.isArray(snapshot.entities) ? snapshot.entities : [];
    state.vaultFileTags = [];
    state.vaultFiles = Array.isArray(snapshot.files) ? snapshot.files : [];
    state.vaultFolders = Array.isArray(snapshot.folders) ? snapshot.folders : [];
    state.syncConflictCount = 0;
    controllers.conflict?.syncIndicators();
    state.collapsedBookmarkGroups.clear();
    state.collapsedTagKeys.clear();
    state.expandedFolders.clear();
    state.bookmarks = createEmptyBookmarksStore();
    state.entityRevisions.clear();
    state.filterDirective = "all";
    state.searchHasMore = false;
    state.searchLoading = false;
    state.searchNextCursor = null;
    state.searchNextOffset = null;
    state.searchQuery = "";
    state.searchRequestSeq += 1;
    state.searchResults = [];
    state.searchTotalCount = 0;
    invalidateSearchCache(state);
    state.workspace = createWorkspaceState();
    for (const windowId of runtime.windows.keys()) {
        ensureWindowPane(state.workspace, windowId);
    }
    syncFilterInputsFromState(runtime);
    await controllers.save.refreshActiveSchema();
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return;
    }
    controllers.explorer.rebuildLookupAndSelectors();
    void controllers.save.refreshEditorConfig();
    void controllers.save.refreshHistoryConfig?.();
    void controllers.bookmarksTags?.loadVaultFileTags?.();
    await controllers.bookmarksTags?.loadBookmarksFromConfig?.();
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return;
    }

    if (typeof runtime.stateApi?.runRestore === "function") {
        await runtime.stateApi.runRestore();
        return;
    }
    await openDefaultInitialView(runtime, controllers);
}

/**
 * Opens the default initial document (starter note, first entity, first invalid `.nom`, or
 * empty window) in the primary mounted `app-base` window.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function openDefaultInitialView(runtime, controllers) {
    const { state } = runtime;
    for (const pane of runtime.getVisiblePanes()) {
        resetPaneRuntimeState(pane, runtime);
        pane.backlinksFilter = "";
        pane.outgoingFilter = "";
        pane.outlineFilter = "";
        pane.outlineHeadingsOnly = false;
    }
    state.expandedFolders.clear();
    state.filterDirective = "all";
    state.searchHasMore = false;
    state.searchLoading = false;
    state.searchNextCursor = null;
    state.searchNextOffset = null;
    state.searchQuery = "";
    state.searchRequestSeq += 1;
    state.searchResults = [];
    state.searchTotalCount = 0;
    invalidateSearchCache(state);
    state.workspace = createWorkspaceState();
    for (const windowId of runtime.windows.keys()) {
        ensureWindowPane(state.workspace, windowId);
    }
    syncFilterInputsFromState(runtime);
    controllers.explorer.syncSearchFilters();
    controllers.explorer.renderFileTree();

    const primaryPane = runtime.getFocusedPane();
    if (primaryPane === null) {
        state.pendingDefaultOpen = true;
        return;
    }
    state.pendingDefaultOpen = false;
    if (primaryPane.windowShell?.getMetrics?.()?.sizeClass !== "compact") {
        primaryPane.windowShell?.setDrawerOpen("left", true);
    }

    const expectedGeneration = state.vaultGeneration;
    const preferred =
        state.allEntities.find((entry) => entry.id === PREFERRED_STARTER_ENTITY_ID) ??
        state.allEntities[0] ??
        null;
    const firstInvalidNom =
        preferred === null
            ? (state.vaultFiles.find((entry) => entry?.isNom && !entry.entityId) ?? null)
            : null;
    if (preferred !== null) {
        await controllers.navigation.openEntityById(preferred.id, null, {
            paneId: primaryPane.paneId,
            preserveFolderExpansion: true,
        });
    } else if (firstInvalidNom !== null) {
        await controllers.navigation.openVaultFileByPath(firstInvalidNom.relativePath, {
            paneId: primaryPane.paneId,
            preserveFolderExpansion: true,
        });
    } else {
        await controllers.navigation.loadActiveViewFromBackend(primaryPane.paneId, false, {
            preserveFolderExpansion: true,
        });
    }
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return;
    }

    for (const pane of runtime.getVisiblePanes()) {
        if (pane !== primaryPane) {
            await controllers.navigation.loadActiveViewFromBackend(pane.paneId, false, {
                preserveFolderExpansion: true,
            });
            if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
                return;
            }
        }
    }
}

/**
 * Reconciles and restores a persisted multi-window `app-base` workspace session snapshot (`version: 3`).
 * Returns `false` when the saved payload is incompatible or no window views survive disk reconciliation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ data: unknown, version: number }} saved Persisted state envelope entry.
 * @returns {Promise<boolean>}
 */
async function restoreSavedWorkspaceState(runtime, controllers, saved) {
    const { state } = runtime;
    if (!saved || saved.version !== APP_BASE_STATE_VERSION) {
        return false;
    }
    const validDirectives = new Set(
        (state.activeSchema?.entityRules ?? []).map((rule) => rule.directive)
    );
    const reconciled = reconcileAppBaseWorkspaceState(saved.data, {
        entityLookup: state.entityLookup,
        validDirectives: validDirectives.size > 0 ? validDirectives : undefined,
        vaultFiles: state.vaultFiles,
        vaultFolders: state.vaultFolders,
    });
    if (reconciled === null) {
        return false;
    }

    const mountedPanes = runtime.getVisiblePanes();
    if (mountedPanes.length === 0) {
        state.pendingDefaultOpen = true;
        return true;
    }

    const expectedGeneration = state.vaultGeneration;
    for (const pane of mountedPanes) {
        resetPaneRuntimeState(pane, runtime);
    }
    state.expandedFolders = new Set(reconciled.expandedFolders);
    state.filterDirective = reconciled.explorer.filterDirective;
    state.searchQuery = reconciled.explorer.searchQuery;
    state.searchHasMore = false;
    state.searchLoading = false;
    state.searchNextCursor = null;
    state.searchNextOffset = null;
    state.searchResults = [];
    state.searchTotalCount = 0;
    invalidateSearchCache(state);
    state.workspace = createWorkspaceState();

    const remainingSavedEntries = new Map(Object.entries(reconciled.windows));
    /** @type {Array<{ paneId: string }>} */
    const restoredPanes = [];

    // First pass: exact windowId match with hydrated Tile Shell windows.
    for (const pane of mountedPanes) {
        const exact = remainingSavedEntries.get(pane.paneId);
        if (exact) {
            remainingSavedEntries.delete(pane.paneId);
            state.workspace.panes[pane.paneId] = exact.view;
            pane.backlinksFilter = exact.rightPanelFilters.backlinks;
            pane.outgoingFilter = exact.rightPanelFilters.outgoing;
            pane.outlineFilter = exact.rightPanelFilters.outline;
            pane.outlineHeadingsOnly = Boolean(exact.rightPanelFilters.outlineHeadingsOnly);
            restoredPanes.push({ paneId: pane.paneId });
        }
    }

    // Second pass: assign remaining saved window views to any unmatched mounted windows.
    const fallbackQueue = [...remainingSavedEntries.values()];
    for (const pane of mountedPanes) {
        if (Object.hasOwn(state.workspace.panes, pane.paneId)) {
            continue;
        }
        const fallback = fallbackQueue.shift() ?? null;
        if (fallback !== null) {
            state.workspace.panes[pane.paneId] = fallback.view;
            pane.backlinksFilter = fallback.rightPanelFilters.backlinks;
            pane.outgoingFilter = fallback.rightPanelFilters.outgoing;
            pane.outlineFilter = fallback.rightPanelFilters.outline;
            pane.outlineHeadingsOnly = Boolean(fallback.rightPanelFilters.outlineHeadingsOnly);
            restoredPanes.push({ paneId: pane.paneId });
        } else {
            ensureWindowPane(state.workspace, pane.paneId);
            pane.backlinksFilter = "";
            pane.outgoingFilter = "";
            pane.outlineFilter = "";
            pane.outlineHeadingsOnly = false;
        }
    }

    const shellFocused = runtime.shell.getFocusedWindowId?.() ?? null;
    state.workspace.focusedPaneId =
        shellFocused !== null && Object.hasOwn(state.workspace.panes, shellFocused)
            ? shellFocused
            : mountedPanes[0].paneId;

    syncFilterInputsFromState(runtime);
    controllers.explorer.syncSearchFilters();
    controllers.navigation.syncWindowShellMeta();

    for (const pane of mountedPanes) {
        await controllers.navigation.loadActiveViewFromBackend(pane.paneId, false, {
            fromRestore: true,
        });
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return true;
        }
        if (!runtime.windows.has(pane.paneId)) {
            continue;
        }
        if (pane.displayRenderPromise !== null) {
            const expectedRenderSeq = pane.displayRenderSeq;
            try {
                await pane.displayRenderPromise;
            } catch {
                // Best-effort wait before restoring scroll position.
            }
            if (
                runtime.disposed ||
                state.vaultGeneration !== expectedGeneration ||
                !runtime.windows.has(pane.paneId) ||
                pane.displayRenderSeq !== expectedRenderSeq
            ) {
                continue;
            }
        }
        applyRestoredPaneScrollTop(runtime, pane.paneId);
    }

    state.expandedFolders = new Set(reconciled.expandedFolders);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    controllers.navigation.syncWindowShellMeta();
    if (
        runtime.getVisiblePanes().some((pane) => pane.drawers.search !== null) &&
        !isSearchCacheCurrent(state)
    ) {
        await controllers.explorer.applySearchAndFilter();
    }
    return restoredPanes.length > 0;
}

/**
 * Synchronizes mounted Search and Right-drawer filter input DOM elements across all windows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function syncFilterInputsFromState(runtime) {
    const { state } = runtime;
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.drawers.bookmarks?.filterInput) {
            pane.drawers.bookmarks.filterInput.value = pane.bookmarksFilter ?? "";
        }
        if (pane.drawers.tags?.filterInput) {
            pane.drawers.tags.filterInput.value = pane.tagsFilter ?? "";
        }
        if (pane.drawers.search?.searchInput) {
            pane.drawers.search.searchInput.value = state.searchQuery;
        }
        if (pane.drawers.search?.tagFilterInput) {
            pane.drawers.search.tagFilterInput.value = pane.searchTagFilter ?? "";
        }
        if (pane.drawers.backlinks?.filterInput) {
            pane.drawers.backlinks.filterInput.value = pane.backlinksFilter;
        }
        if (pane.drawers.outgoing?.filterInput) {
            pane.drawers.outgoing.filterInput.value = pane.outgoingFilter;
        }
        if (pane.drawers.outline?.filterInput) {
            pane.drawers.outline.filterInput.value = pane.outlineFilter;
        }
        if (pane.drawers.outline?.toggleButton) {
            const headingsOnly = Boolean(pane.outlineHeadingsOnly);
            pane.drawers.outline.toggleButton.setAttribute("aria-pressed", String(headingsOnly));
            pane.drawers.outline.toggleButton.dataset.active = String(headingsOnly);
        }
    }
}
