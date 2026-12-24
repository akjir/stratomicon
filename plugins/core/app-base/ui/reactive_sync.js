// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault snapshot application, initial tab bootstrap, workspace session state restoration, and
 * assembly of the `app-base` reactive synchronization controller.
 */

import { registerCoreEventHandlers } from "./core_event_handlers.js";
import {
    clearReactiveRefreshTimer,
    hideExternalChangeBanner,
    reloadActiveEntityFromDisk,
    reloadActiveVaultFileFromDisk,
    showExternalChangeBanner,
} from "./external_conflict_sync.js";
import { createTabWorkspace, getActiveTab } from "./workspace_model.js";
import { resetPaneRuntimeState, syncPaneHeaderSplitButtons } from "./workspace_pane_state.js";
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
        showExternalChangeBanner: (paneId, message, conflictInfo) => {
            showExternalChangeBanner(runtime, paneId, message, conflictInfo);
            controllers.conflict?.syncIndicators();
        },
    };
}

/**
 * Restores the saved scroll offset for `paneId` when no deep-linked block scroll overrides it.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} paneId Restored pane ID.
 */
function applyRestoredPaneScrollTop(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const activeTab = getActiveTab(runtime.state.workspace, paneId);
    const scrollElement = pane.viewport?.workspaceScroll;
    if (!scrollElement || activeTab === null || activeTab.highlightedBlockId !== null) {
        return;
    }
    if (Number.isFinite(activeTab.scrollTop) && activeTab.scrollTop > 0) {
        scrollElement.scrollTop = activeTab.scrollTop;
    }
}

/**
 * Applies an initial or newly opened vault snapshot, resets any vertical split, and opens the initial entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {VaultSnapshot | null | undefined} snapshot Vault snapshot emitted by the App Shell.
 * @returns {Promise<void>}
 */
async function applyVaultSnapshot(runtime, controllers, snapshot) {
    if (!snapshot) {
        return;
    }
    const { shell, state } = runtime;
    clearReactiveRefreshTimer(runtime);
    controllers.conflict?.closeActiveDialog();
    controllers.save.clearAutoSaveTimer("all");
    controllers.save.clearRawValidationTimer("all");
    controllers.inline.clearPendingInlineBlur("all");
    runtime.fileDragController?.cancel();
    resetPaneRuntimeState(runtime.panes.right);
    resetPaneRuntimeState(runtime.panes.left);
    if (shell.isViewportSplit?.()) {
        shell.setViewportSplit(false);
    }
    state.vaultGeneration += 1;
    const expectedGeneration = state.vaultGeneration;
    runtime.documentStore?.resetForVaultGeneration(expectedGeneration);
    state.catalogResyncQueued = false;
    state.lastIndexHealthStatus = snapshot.indexHealth?.status ?? "current";
    state.lastObservedEventSeq = 0;
    state.renamingFilePath = null;
    state.renamingFolderPath = null;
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
    state.backlinksFilter = "";
    state.outgoingFilter = "";
    state.outlineFilter = "";
    state.splitRatio = 0.5;
    state.workspace = createTabWorkspace();
    syncFilterInputsFromState(runtime);
    syncPaneHeaderSplitButtons(runtime);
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
 * `.nom`, or an empty tab) after clearing any split state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function openDefaultInitialTab(runtime, controllers) {
    const { shell, state } = runtime;
    resetPaneRuntimeState(runtime.panes.right);
    resetPaneRuntimeState(runtime.panes.left);
    if (shell.isViewportSplit?.()) {
        shell.setViewportSplit(false);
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
    state.backlinksFilter = "";
    state.outgoingFilter = "";
    state.outlineFilter = "";
    state.splitRatio = 0.5;
    state.workspace = createTabWorkspace();
    syncFilterInputsFromState(runtime);
    syncPaneHeaderSplitButtons(runtime);
    controllers.explorer.syncSearchFilters();
    controllers.explorer.renderFileTree();

    const preferred =
        state.allEntities.find((entry) => entry.id === PREFERRED_STARTER_ENTITY_ID) ??
        state.allEntities[0] ??
        null;
    const firstInvalidNom =
        preferred === null
            ? (state.vaultFiles.find((entry) => entry?.isNom && !entry.entityId) ?? null)
            : null;
    if (preferred !== null) {
        await controllers.navigation.openEntityById(preferred.id, null, { paneId: "left" });
    } else if (firstInvalidNom !== null) {
        await controllers.navigation.openVaultFileByPath(firstInvalidNom.relativePath, {
            paneId: "left",
        });
    } else {
        await controllers.navigation.loadActiveTabFromBackend("left", false);
    }
}

/**
 * Reconciles and restores a persisted `app-base` workspace session snapshot.
 * Returns `false` when the saved payload is incompatible or no tabs survive disk reconciliation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ data: unknown, version: number }} saved Persisted state envelope entry.
 * @returns {Promise<boolean>}
 */
async function restoreSavedWorkspaceState(runtime, controllers, saved) {
    const { shell, state } = runtime;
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

    const expectedGeneration = state.vaultGeneration;
    resetPaneRuntimeState(runtime.panes.right);
    resetPaneRuntimeState(runtime.panes.left);
    state.workspace = reconciled.workspace;
    state.collapsedFolders = new Set(reconciled.collapsedFolders);
    state.filterDirective = reconciled.explorer.filterDirective;
    state.searchQuery = reconciled.explorer.searchQuery;
    state.backlinksFilter = reconciled.rightPanelFilters.backlinks;
    state.outgoingFilter = reconciled.rightPanelFilters.outgoing;
    state.outlineFilter = reconciled.rightPanelFilters.outline;
    state.splitRatio = reconciled.splitRatio;
    syncFilterInputsFromState(runtime);

    if (state.workspace.split) {
        if (shell.getActiveViewportId() === "nom-workspace") {
            shell.setViewportSplit(true, {
                focusPane: state.workspace.focusedPaneId,
                ratio: state.splitRatio,
            });
        }
    } else if (shell.isViewportSplit?.()) {
        shell.setViewportSplit(false);
    }

    syncPaneHeaderSplitButtons(runtime);
    controllers.explorer.syncSearchFilters();
    controllers.navigation.pushTabsToShell();

    await controllers.navigation.loadActiveTabFromBackend("left", false, { fromRestore: true });
    if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
        return true;
    }
    applyRestoredPaneScrollTop(runtime, "left");

    if (state.workspace.split) {
        await controllers.navigation.loadActiveTabFromBackend("right", false, { fromRestore: true });
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return true;
        }
        applyRestoredPaneScrollTop(runtime, "right");
    }

    state.collapsedFolders = new Set(reconciled.collapsedFolders);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    controllers.navigation.pushTabsToShell();
    return true;
}

/**
 * Synchronizes mounted Search and Right-panel filter input DOM elements from `runtime.state`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function syncFilterInputsFromState(runtime) {
    const { elements, state } = runtime;
    if (elements.search?.searchInput) {
        elements.search.searchInput.value = state.searchQuery;
    }
    if (elements.backlinks?.filterInput) {
        elements.backlinks.filterInput.value = state.backlinksFilter;
    }
    if (elements.outgoing?.filterInput) {
        elements.outgoing.filterInput.value = state.outgoingFilter;
    }
    if (elements.outline?.filterInput) {
        elements.outline.filterInput.value = state.outlineFilter;
    }
}
