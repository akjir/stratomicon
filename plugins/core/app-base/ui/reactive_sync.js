// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault snapshot application, initial multi-window tab bootstrap, workspace session state restoration,
 * and assembly of the `app-base` reactive synchronization controller.
 */

import { registerCoreEventHandlers } from "./core_event_handlers.js";
import {
    clearReactiveRefreshTimer,
    hideExternalChangeBanner,
    reloadActiveEntityFromDisk,
    reloadActiveVaultFileFromDisk,
    scheduleReactiveSync,
    showExternalChangeBanner,
} from "./external_conflict_sync.js";
import { invalidateSearchCache, isSearchCacheCurrent } from "./search_inspector_controller.js";
import { createTabWorkspace, ensureWindowPane, getActiveTab } from "./workspace_model.js";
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
        openDefaultInitialTab: () => openDefaultInitialTab(runtime, controllers),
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
    const activeTab = getActiveTab(runtime.state.workspace, paneId);
    const scrollElement = pane?.viewport?.workspaceScroll;
    if (!scrollElement || activeTab === null || activeTab.highlightedBlockId !== null) {
        return;
    }
    if (Number.isFinite(activeTab.scrollTop) && activeTab.scrollTop > 0) {
        scrollElement.scrollTop = activeTab.scrollTop;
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
    controllers.conflict?.closeActiveDialog();
    controllers.save.clearAutoSaveTimer("all");
    controllers.save.clearRawValidationTimer("all");
    controllers.inline.clearPendingInlineBlur("all");
    for (const pane of runtime.getVisiblePanes()) {
        resetPaneRuntimeState(pane);
        pane.backlinksFilter = "";
        pane.outgoingFilter = "";
        pane.outlineFilter = "";
    }
    state.vaultGeneration += 1;
    const expectedGeneration = state.vaultGeneration;
    runtime.documentStore?.resetForVaultGeneration(expectedGeneration);
    state.catalogResyncQueued = false;
    state.lastIndexHealthStatus = snapshot.indexHealth?.status ?? "current";
    state.lastObservedEventSeq = 0;
    state.pendingDefaultOpen = false;
    state.isCommittingRename = false;
    state.allEntities = Array.isArray(snapshot.entities) ? snapshot.entities : [];
    state.vaultFiles = Array.isArray(snapshot.files) ? snapshot.files : [];
    state.vaultFolders = Array.isArray(snapshot.folders) ? snapshot.folders : [];
    state.stats = snapshot.stats ?? null;
    state.syncConflicts = [];
    controllers.conflict?.syncIndicators();
    state.collapsedFolders.clear();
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
    state.workspace = createTabWorkspace();
    for (const windowId of runtime.windows.keys()) {
        ensureWindowPane(state.workspace, windowId);
    }
    syncFilterInputsFromState(runtime);
    await controllers.save.refreshActiveSchema();
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return;
    }
    controllers.explorer.rebuildLookupAndSelectors();
    controllers.save.refreshStatsBar();
    void controllers.save.refreshEditorConfig();
    void controllers.conflict?.refreshSyncConflicts();

    if (typeof runtime.stateApi?.runRestore === "function") {
        await runtime.stateApi.runRestore();
        return;
    }
    await openDefaultInitialTab(runtime, controllers);
}

/**
 * Opens the default initial tab for the active vault (starter note, first entity, first invalid
 * `.nom`, or an empty tab) in the primary mounted `app-base` window.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function openDefaultInitialTab(runtime, controllers) {
    const { state } = runtime;
    for (const pane of runtime.getVisiblePanes()) {
        resetPaneRuntimeState(pane);
        pane.backlinksFilter = "";
        pane.outgoingFilter = "";
        pane.outlineFilter = "";
    }
    state.collapsedFolders.clear();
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
    state.workspace = createTabWorkspace();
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
        });
    } else if (firstInvalidNom !== null) {
        await controllers.navigation.openVaultFileByPath(firstInvalidNom.relativePath, {
            paneId: primaryPane.paneId,
        });
    } else {
        await controllers.navigation.loadActiveTabFromBackend(primaryPane.paneId, false);
    }
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return;
    }

    for (const pane of runtime.getVisiblePanes()) {
        if (pane !== primaryPane) {
            await controllers.navigation.loadActiveTabFromBackend(pane.paneId, false);
            if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
                return;
            }
        }
    }
}

/**
 * Reconciles and restores a persisted multi-window `app-base` workspace session snapshot (`version: 2`).
 * Returns `false` when the saved payload is incompatible or no tabs survive disk reconciliation.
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
        resetPaneRuntimeState(pane);
    }
    state.collapsedFolders = new Set(reconciled.collapsedFolders);
    state.filterDirective = reconciled.explorer.filterDirective;
    state.searchQuery = reconciled.explorer.searchQuery;
    state.searchHasMore = false;
    state.searchLoading = false;
    state.searchNextCursor = null;
    state.searchNextOffset = null;
    state.searchResults = [];
    state.searchTotalCount = 0;
    invalidateSearchCache(state);
    state.workspace = createTabWorkspace();
    state.workspace.nextTabNumber = Math.max(1, reconciled.nextTabNumber);

    const remainingSavedEntries = new Map(Object.entries(reconciled.windows));
    /** @type {Array<{ paneId: string }>} */
    const restoredPanes = [];

    // First pass: exact windowId match with hydrated Tile Shell windows.
    for (const pane of mountedPanes) {
        const exact = remainingSavedEntries.get(pane.paneId);
        if (exact) {
            remainingSavedEntries.delete(pane.paneId);
            state.workspace.panes[pane.paneId] = {
                activeTabId: exact.activeTabId,
                tabs: exact.tabs,
            };
            pane.backlinksFilter = exact.rightPanelFilters.backlinks;
            pane.outgoingFilter = exact.rightPanelFilters.outgoing;
            pane.outlineFilter = exact.rightPanelFilters.outline;
            restoredPanes.push({ paneId: pane.paneId });
        }
    }

    // Second pass: assign remaining saved window tab sets to any unmatched mounted windows.
    const fallbackQueue = [...remainingSavedEntries.values()];
    for (const pane of mountedPanes) {
        if (Object.hasOwn(state.workspace.panes, pane.paneId)) {
            continue;
        }
        const fallback = fallbackQueue.shift() ?? null;
        if (fallback !== null) {
            state.workspace.panes[pane.paneId] = {
                activeTabId: fallback.activeTabId,
                tabs: fallback.tabs,
            };
            pane.backlinksFilter = fallback.rightPanelFilters.backlinks;
            pane.outgoingFilter = fallback.rightPanelFilters.outgoing;
            pane.outlineFilter = fallback.rightPanelFilters.outline;
            restoredPanes.push({ paneId: pane.paneId });
        } else {
            ensureWindowPane(state.workspace, pane.paneId);
            pane.backlinksFilter = "";
            pane.outgoingFilter = "";
            pane.outlineFilter = "";
        }
    }

    const shellFocused = runtime.shell.getFocusedWindowId?.() ?? null;
    state.workspace.focusedPaneId =
        shellFocused !== null && Object.hasOwn(state.workspace.panes, shellFocused)
            ? shellFocused
            : mountedPanes[0].paneId;

    syncFilterInputsFromState(runtime);
    controllers.explorer.syncSearchFilters();
    controllers.navigation.pushTabsToShell();

    for (const pane of mountedPanes) {
        await controllers.navigation.loadActiveTabFromBackend(pane.paneId, false, {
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

    state.collapsedFolders = new Set(reconciled.collapsedFolders);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    controllers.navigation.pushTabsToShell();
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
        if (pane.drawers.search?.searchInput) {
            pane.drawers.search.searchInput.value = state.searchQuery;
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
    }
}
