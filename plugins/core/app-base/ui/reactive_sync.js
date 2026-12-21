// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault lifecycle snapshots, per-pane external-change conflict banners, disk reloads, and reactive CoreEvent handlers.
 */

import { cloneNomFile, extractTitleFromRelativePath } from "./editor_model.js";
import {
    extractVaultFileName,
    formatErrorMessage,
    isPathInsideFolder,
    rewriteFolderPrefix,
} from "./workspace_helpers.js";
import {
    createTabWorkspace,
    getActiveTab,
    parentFolderPath,
    remapCollapsedFoldersForRename,
    removeEntityFromWorkspace,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
} from "./workspace_model.js";
import {
    resetPaneRuntimeState,
    syncPaneHeaderSplitButtons,
    transferPaneRuntimeState,
} from "./workspace_pane_state.js";
import {
    APP_BASE_STATE_VERSION,
    reconcileAppBaseWorkspaceState,
} from "./workspace_session_state.js";

const PREFERRED_STARTER_ENTITY_ID = "4wElC0mE1a";
const REACTIVE_REFRESH_DEBOUNCE_MS = 50;

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseReactiveController} AppBaseReactiveController
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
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
        hideExternalChangeBanner: (paneId) => hideExternalChangeBanner(runtime, paneId),
        openDefaultInitialTab: () => openDefaultInitialTab(runtime, controllers),
        registerCoreEventHandlers: (disposers) =>
            registerCoreEventHandlers(runtime, controllers, disposers),
        reloadActiveEntityFromDisk: (reloadOptions = {}) =>
            reloadActiveEntityFromDisk(runtime, controllers, reloadOptions),
        reloadActiveVaultFileFromDisk: (reloadOptions = {}) =>
            reloadActiveVaultFileFromDisk(runtime, controllers, reloadOptions),
        restoreSavedWorkspaceState: (saved) =>
            restoreSavedWorkspaceState(runtime, controllers, saved),
        showExternalChangeBanner: (paneId, message, conflictInfo) =>
            showExternalChangeBanner(runtime, paneId, message, conflictInfo),
    };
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
    state.renamingFilePath = null;
    state.renamingFolderPath = null;
    state.isCommittingRename = false;
    state.allEntities = Array.isArray(snapshot.entities) ? snapshot.entities : [];
    state.vaultFiles = Array.isArray(snapshot.files) ? snapshot.files : [];
    state.vaultFolders = Array.isArray(snapshot.folders) ? snapshot.folders : [];
    state.stats = snapshot.stats ?? null;
    state.collapsedFolders.clear();
    state.filterDirective = "all";
    state.searchQuery = "";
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
    state.searchQuery = "";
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

/**
 * Clears any scheduled debounced reactive sync timer and resets pending refresh flags.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function clearReactiveRefreshTimer(runtime) {
    const { state } = runtime;
    if (state.reactiveRefreshTimerId !== null) {
        clearTimeout(state.reactiveRefreshTimerId);
        state.reactiveRefreshTimerId = null;
    }
    state.pendingActiveEntityRefresh = false;
    state.pendingActiveFileRefresh = false;
    state.pendingActiveLinksRefresh = false;
}

/**
 * Runs one debounced reactive catalog, entity, link, and vault-file refresh cycle across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} shouldRefreshEntity Whether active `.nom` entities should reload.
 * @param {boolean} shouldRefreshFile Whether active non-`.nom` vault files should reload.
 * @param {boolean} shouldRefreshLinks Whether active backlinks/outgoing links should refresh.
 * @returns {Promise<void>}
 */
async function executeReactiveRefresh(
    runtime,
    controllers,
    shouldRefreshEntity,
    shouldRefreshFile,
    shouldRefreshLinks
) {
    try {
        await controllers.save.refreshCatalogAndStats();
        if (shouldRefreshEntity) {
            await reloadActiveEntityFromDisk(runtime, controllers, { force: false });
        } else if (shouldRefreshLinks) {
            await refreshActiveEntityLinks(runtime, controllers);
        }
        if (shouldRefreshFile) {
            await reloadActiveVaultFileFromDisk(runtime, controllers, { force: false });
        }
    } catch {
        // Preserve workspace state when background reactive refresh encounters transient failure.
    }
}

/**
 * Handles a `core:entity:deleted` envelope by clearing removed active entities across panes and updating tabs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityDeleted(runtime, controllers, envelope) {
    const { shell, state } = runtime;
    const entityId = envelope?.event?.entityId ?? null;
    if (entityId !== null) {
        for (const pane of runtime.getVisiblePanes()) {
            if (pane.activeDetail?.file.entity.id === entityId) {
                controllers.save.clearAutoSaveTimer(pane.paneId);
                controllers.renderer.disposeActiveDisplayView(pane.paneId);
                pane.activeDetail = null;
                pane.activeLayer2Validation = null;
                pane.activeRulesetErrors = [];
                pane.draftFile = null;
                pane.draftTitle = null;
                pane.inlineTarget = null;
                pane.inlineOriginFile = null;
                pane.inlineAutoSaved = false;
                hideExternalChangeBanner(runtime, pane.paneId);
            }
        }
        const removed = removeEntityFromWorkspace(state.workspace, entityId);
        if (removed.collapsedSplit) {
            if (removed.promotedRightToLeft) {
                const transferred = transferPaneRuntimeState(runtime.panes.right, runtime.panes.left);
                shell.setViewportSplit(false);
                if (transferred.preservedRawText !== null && runtime.panes.left.viewport?.rawNomEditor) {
                    runtime.panes.left.viewport.rawNomEditor.value = transferred.preservedRawText;
                }
                controllers.renderer.renderActiveWorkspace("left", {
                    syncRawText: transferred.preservedRawText === null,
                });
            } else {
                resetPaneRuntimeState(runtime.panes.right);
                shell.setViewportSplit(false);
                if (removed.touchedPanes.includes("left") || runtime.panes.left.activeDetail === null) {
                    void controllers.navigation.loadActiveTabFromBackend("left", false);
                }
            }
            syncPaneHeaderSplitButtons(runtime);
            controllers.navigation.pushTabsToShell();
        } else {
            for (const pane of runtime.getVisiblePanes()) {
                if (removed.touchedPanes.includes(pane.paneId) || pane.activeDetail === null) {
                    void controllers.navigation.loadActiveTabFromBackend(pane.paneId, false);
                }
            }
        }
    }
    scheduleReactiveSync(runtime, controllers);
}

/**
 * Handles a `core:entity:moved` envelope by updating active path/title chrome across panes and scheduling sync.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityMoved(runtime, controllers, envelope) {
    const entityId = envelope?.event?.entityId ?? null;
    const newRelativePath = envelope?.event?.newRelativePath ?? null;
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
 * Handles a `core:entity:updated` envelope and avoids redundant reloads for self-initiated UI saves.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityUpdated(runtime, controllers, envelope) {
    const entityId = envelope?.event?.entityId ?? null;
    const isActive =
        entityId !== null &&
        runtime.getVisiblePanes().some((pane) => pane.activeDetail?.file.entity.id === entityId);
    const isOwnUiSave = envelope?.source === "ui" && isActive;
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: isActive && !isOwnUiSave,
    });
}

/**
 * Handles a `core:file:changed` envelope for non-`.nom` vault files and invalid `.nom` files across panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFileChanged(runtime, controllers, envelope) {
    const relativePath = envelope?.event?.relativePath ?? null;
    const changeKind = envelope?.event?.changeKind ?? null;
    const isOwnUiSave = envelope?.source === "ui";
    let refreshDoc = false;
    let refreshFile = false;

    for (const pane of runtime.getVisiblePanes()) {
        const isActiveFile =
            relativePath !== null && pane.activeVaultFile?.relativePath === relativePath;
        const isActiveInvalidNom =
            relativePath !== null && pane.activeInvalidNom?.relativePath === relativePath;
        const isActiveNomDoc =
            relativePath !== null && pane.activeDetail?.relativePath === relativePath;

        if (isActiveFile && changeKind === "deleted") {
            controllers.save.clearAutoSaveTimer(pane.paneId);
            controllers.renderer.disposeActivePluginHost(pane.paneId);
            pane.activeVaultFile = null;
            pane.rawTextEditor = null;
            hideExternalChangeBanner(runtime, pane.paneId);
            controllers.renderer.renderActiveVaultFilePane(pane.paneId);
            continue;
        }
        if (isActiveInvalidNom && changeKind === "deleted") {
            controllers.save.clearAutoSaveTimer(pane.paneId);
            controllers.save.clearRawValidationTimer(pane.paneId);
            pane.activeInvalidNom = null;
            pane.activeNomDiagnostic = null;
            hideExternalChangeBanner(runtime, pane.paneId);
            controllers.renderer.renderActiveWorkspace(pane.paneId);
            continue;
        }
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
 * Handles a `core:file:moved` envelope for non-`.nom` vault files moved via UI, HTTP, or MCP.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFileMoved(runtime, controllers, envelope) {
    const { state } = runtime;
    const oldRelativePath = envelope?.event?.oldRelativePath ?? null;
    const newRelativePath = envelope?.event?.newRelativePath ?? null;
    let matchedFile = false;
    let matchedInvalidNom = false;

    if (typeof oldRelativePath === "string" && typeof newRelativePath === "string") {
        const tabsChanged = updateVaultFilePathInWorkspace(
            state.workspace,
            oldRelativePath,
            newRelativePath
        );
        if (state.renamingFilePath === oldRelativePath) {
            state.renamingFilePath = null;
        }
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
            } else if (pane.activeInvalidNom?.relativePath === oldRelativePath) {
                matchedInvalidNom = true;
                pane.activeInvalidNom = {
                    ...pane.activeInvalidNom,
                    fileName: extractVaultFileName(newRelativePath),
                    relativePath: newRelativePath,
                    title: extractTitleFromRelativePath(newRelativePath),
                };
                controllers.renderer.syncEntityChrome(pane.paneId, false);
            }
        }
        if (matchedFile || tabsChanged) {
            controllers.navigation.pushTabsToShell();
        }
    }

    const isOwnUiMove = envelope?.source === "ui" && (matchedFile || matchedInvalidNom);
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: matchedInvalidNom && !isOwnUiMove,
        refreshActiveFile: matchedFile && !isOwnUiMove,
    });
}

/**
 * Handles a `core:folder:renamed` envelope by rewriting nested tab, active resource, and collapsed folder paths.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFolderRenamed(runtime, controllers, envelope) {
    const { state } = runtime;
    const oldRelativePath = envelope?.event?.oldRelativePath ?? null;
    const newRelativePath = envelope?.event?.newRelativePath ?? null;
    if (typeof oldRelativePath !== "string" || typeof newRelativePath !== "string") {
        scheduleReactiveSync(runtime, controllers);
        return;
    }

    const isOwnUiRename = envelope?.source === "ui";
    remapCollapsedFoldersForRename(state.collapsedFolders, oldRelativePath, newRelativePath);
    const tabsChanged = updateFolderPrefixInWorkspace(
        state.workspace,
        oldRelativePath,
        newRelativePath
    );
    if (isPathInsideFolder(state.renamingFolderPath, oldRelativePath)) {
        state.renamingFolderPath = null;
    }
    if (isPathInsideFolder(state.renamingFilePath, oldRelativePath)) {
        state.renamingFilePath = null;
    }

    let activeFileInside = false;
    let activeDocInside = false;
    let activeInvalidNomInside = false;
    let hasOtherDoc = false;

    for (const pane of runtime.getVisiblePanes()) {
        if (rewriteActiveVaultFileForFolderRename(pane, oldRelativePath, newRelativePath)) {
            activeFileInside = true;
        }
        const docChanged = rewriteActiveDetailForFolderRename(
            pane,
            oldRelativePath,
            newRelativePath
        );
        if (docChanged) {
            activeDocInside = true;
        } else if (pane.activeDetail !== null) {
            hasOtherDoc = true;
        }
        if (rewriteActiveInvalidNomForFolderRename(pane, oldRelativePath, newRelativePath)) {
            activeInvalidNomInside = true;
        }
    }

    if (activeFileInside || activeInvalidNomInside || tabsChanged) {
        controllers.navigation.pushTabsToShell();
    }

    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: (activeDocInside || activeInvalidNomInside) && !isOwnUiRename,
        refreshActiveFile: activeFileInside && !isOwnUiRename,
        refreshActiveLinks: hasOtherDoc && !isOwnUiRename,
    });
}

/**
 * Rewrites `pane.activeInvalidNom.relativePath` and viewport path chrome when inside a renamed folder.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} oldRelativePath Previous normalized relative folder path.
 * @param {string} newRelativePath Updated normalized relative folder path.
 * @returns {boolean}
 */
function rewriteActiveInvalidNomForFolderRename(pane, oldRelativePath, newRelativePath) {
    if (pane.activeInvalidNom === null) {
        return false;
    }
    const rewrittenPath = rewriteFolderPrefix(
        pane.activeInvalidNom.relativePath,
        oldRelativePath,
        newRelativePath
    );
    if (rewrittenPath === null) {
        return false;
    }
    pane.activeInvalidNom = {
        ...pane.activeInvalidNom,
        relativePath: rewrittenPath,
    };
    if (pane.viewport) {
        pane.viewport.docPathButton.textContent = rewrittenPath;
    }
    return true;
}

/**
 * Rewrites `pane.activeDetail.relativePath` and viewport path chrome when inside a renamed folder.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} oldRelativePath Previous normalized relative folder path.
 * @param {string} newRelativePath Updated normalized relative folder path.
 * @returns {boolean}
 */
function rewriteActiveDetailForFolderRename(pane, oldRelativePath, newRelativePath) {
    if (pane.activeDetail === null) {
        return false;
    }
    const rewrittenDoc = rewriteFolderPrefix(
        pane.activeDetail.relativePath,
        oldRelativePath,
        newRelativePath
    );
    if (rewrittenDoc === null) {
        return false;
    }
    pane.activeDetail = {
        ...pane.activeDetail,
        relativePath: rewrittenDoc,
    };
    if (pane.viewport) {
        pane.viewport.docPathButton.textContent = rewrittenDoc;
        pane.viewport.movePathInput.value = rewrittenDoc;
    }
    return true;
}

/**
 * Rewrites `pane.activeVaultFile` path and parent folder when inside a renamed folder.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} oldRelativePath Previous normalized relative folder path.
 * @param {string} newRelativePath Updated normalized relative folder path.
 * @returns {boolean}
 */
function rewriteActiveVaultFileForFolderRename(pane, oldRelativePath, newRelativePath) {
    if (pane.activeVaultFile === null) {
        return false;
    }
    const rewrittenFile = rewriteFolderPrefix(
        pane.activeVaultFile.relativePath,
        oldRelativePath,
        newRelativePath
    );
    if (rewrittenFile === null) {
        return false;
    }
    const nextActiveFile = {
        ...pane.activeVaultFile,
        relativePath: rewrittenFile,
    };
    if ("folderPath" in nextActiveFile) {
        nextActiveFile.folderPath = parentFolderPath(rewrittenFile);
    }
    pane.activeVaultFile = nextActiveFile;
    return true;
}

/**
 * Handles a `core:index:rebuilt` envelope by updating stats and scheduling reactive refresh.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreIndexRebuilt(runtime, controllers, envelope) {
    if (envelope?.event?.stats) {
        runtime.state.stats = envelope.event.stats;
        controllers.save.refreshStatsBar();
    }
    const hasOpenNom = runtime
        .getVisiblePanes()
        .some((pane) => pane.activeDetail !== null || pane.activeInvalidNom !== null);
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveEntity: hasOpenNom,
    });
}

/**
 * Handles a shell `index:rebuilt` event by refreshing stats, catalog, and active entities across panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ stats: IndexStats }} payload Index rebuild payload.
 * @returns {Promise<void>}
 */
async function handleIndexRebuiltEvent(runtime, controllers, payload) {
    runtime.state.stats = payload.stats;
    controllers.save.refreshStatsBar();
    await controllers.save.refreshCatalogAndStats();
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
            await controllers.navigation.loadActiveTabFromBackend(pane.paneId, false);
        }
    }
}

/**
 * Handles a shell `plugins:changed` event by refreshing `ActiveSchema`, re-rendering active `.nom` entity
 * Web Components, and re-evaluating plugin or binary vault file panes across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function handlePluginsChangedEvent(runtime, controllers) {
    await controllers.save.refreshActiveSchema();
    for (const pane of runtime.getVisiblePanes()) {
        const activeVaultFile = pane.activeVaultFile;
        if (
            activeVaultFile?.kind === "plugin_handled" ||
            activeVaultFile?.kind === "binary_unsupported"
        ) {
            await controllers.navigation.loadVaultFileIntoActiveTab(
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
 * Hides the viewport external-change conflict banner and clears conflict metadata on `paneId` (or `"all"`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
function hideExternalChangeBanner(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            pane.externalChangeConflict = null;
            if (pane.viewport?.externalChangeBanner) {
                pane.viewport.externalChangeBanner.hidden = true;
            }
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    pane.externalChangeConflict = null;
    if (!pane.viewport?.externalChangeBanner) {
        return;
    }
    pane.viewport.externalChangeBanner.hidden = true;
}

/**
 * Refreshes backlinks, outgoing links, Layer 2 diagnostics, and stats for open entities across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function refreshActiveEntityLinks(runtime, controllers) {
    const { state, transport } = runtime;
    if (state.inFlightSavePromise !== null) {
        return;
    }
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.activeDetail === null) {
            continue;
        }
        const activeId = pane.activeDetail.file.entity.id;
        try {
            const refreshed = await transport.getEntity(activeId);
            if (pane.activeDetail?.file.entity.id !== activeId) {
                continue;
            }
            pane.activeDetail = {
                ...pane.activeDetail,
                backlinks: refreshed.backlinks,
                outgoingLinks: refreshed.outgoingLinks,
                rulesetErrors: refreshed.rulesetErrors,
                stats: refreshed.stats,
                validation: refreshed.validation,
            };
            pane.activeLayer2Validation = refreshed.validation ?? null;
            pane.activeRulesetErrors = refreshed.rulesetErrors ?? [];
            state.stats = refreshed.stats;
            controllers.save.refreshStatsBar();
            if (!pane.rawMode && pane.inlineTarget === null) {
                controllers.renderer.renderActiveWorkspace(pane.paneId);
            } else {
                controllers.explorer.syncRightPanelViews();
            }
        } catch {
            // Preserve active view state if background reference refresh fails transiently.
        }
    }
}

/**
 * Subscribes to shell vault, plugin, index, and CoreEvent topics and appends disposers to `disposers`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket cleared on plugin teardown.
 */
function registerCoreEventHandlers(runtime, controllers, disposers) {
    const { shell } = runtime;
    disposers.push(
        shell.on("vault:opened", (snapshot) => applyVaultSnapshot(runtime, controllers, snapshot)),
        shell.on("index:rebuilt", (payload) =>
            handleIndexRebuiltEvent(runtime, controllers, payload)
        ),
        shell.on("plugins:changed", () => handlePluginsChangedEvent(runtime, controllers)),
        shell.on("theme:changed", (payload) => handleThemeChangedEvent(runtime, controllers, payload)),
        shell.on("viewport:split-ratio-changed", (payload) => {
            if (payload?.viewportId === "nom-workspace" && Number.isFinite(payload?.ratio)) {
                runtime.state.splitRatio = payload.ratio;
                runtime.markSessionStateDirty();
            }
        }),
        shell.on("config:changed", (payload) => {
            const editorSection = payload?.modules?.editor;
            if (editorSection && typeof editorSection === "object") {
                controllers.save.applyEditorConfig(editorSection);
            }
        }),
        shell.on("core:config:changed", (envelope) => {
            const scopeName = envelope?.event?.scope?.name ?? null;
            if (scopeName === null || scopeName === "editor") {
                void controllers.save.refreshEditorConfig();
            }
        }),
        shell.on("core:vault:closing", () => {
            controllers.save.clearAutoSaveTimer("all");
            controllers.save.clearRawValidationTimer("all");
            clearReactiveRefreshTimer(runtime);
        }),
        shell.on("core:vault:closed", () => {
            resetWorkspaceForVaultClose(runtime, controllers);
        }),
        shell.on("core:folder:created", () => {
            scheduleReactiveSync(runtime, controllers);
        }),
        shell.on("core:folder:renamed", (envelope) => {
            handleCoreFolderRenamed(runtime, controllers, envelope);
        }),
        shell.on("core:entity:created", () => {
            scheduleReactiveSync(runtime, controllers);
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
        shell.on("core:index:rebuilt", (envelope) => {
            handleCoreIndexRebuilt(runtime, controllers, envelope);
        }),
        shell.on("core:resync", () => {
            void controllers.save.refreshEditorConfig();
            void controllers.save.refreshActiveSchema();
            const visiblePanes = runtime.getVisiblePanes();
            scheduleReactiveSync(runtime, controllers, {
                refreshActiveEntity: visiblePanes.some(
                    (pane) => pane.activeDetail !== null || pane.activeInvalidNom !== null
                ),
                refreshActiveFile: visiblePanes.some((pane) => pane.activeVaultFile !== null),
            });
        })
    );
}

/**
 * Reloads active `.nom` entities from disk across target or all visible panes, preserving dirty local edits behind banners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean, paneId?: ViewportPaneId }} [reloadOptions] Reload behavior flags.
 * @returns {Promise<void>}
 */
async function reloadActiveEntityFromDisk(runtime, controllers, reloadOptions = {}) {
    const force = Boolean(reloadOptions.force);
    if (!force && runtime.state.inFlightSavePromise !== null) {
        return;
    }
    const targetPanes =
        reloadOptions.paneId === "left" || reloadOptions.paneId === "right"
            ? [runtime.getPane(reloadOptions.paneId)]
            : runtime.getVisiblePanes();
    for (const pane of targetPanes) {
        await reloadSinglePaneEntityFromDisk(runtime, controllers, pane, force);
    }
}

/**
 * Reloads one pane's active `.nom` entity from disk or displays its conflict banner when dirty.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {boolean} force Whether to overwrite dirty local buffers.
 * @returns {Promise<void>}
 */
async function reloadSinglePaneEntityFromDisk(runtime, controllers, pane, force) {
    const { autocomplete, state, transport } = runtime;
    if (pane.activeInvalidNom !== null) {
        const invalidPath = pane.activeInvalidNom.relativePath;
        const isDirty = pane.editMode && controllers.save.isRawDirty(pane.paneId);
        if (isDirty && !force) {
            showExternalChangeBanner(
                runtime,
                pane.paneId,
                "This file changed outside the editor. Unsaved local edits are preserved.",
                {
                    deleted: false,
                    entityId: null,
                    relativePath: invalidPath,
                }
            );
            return;
        }
        hideExternalChangeBanner(runtime, pane.paneId);
        await controllers.navigation.loadVaultFileIntoActiveTab(invalidPath, pane.paneId);
        return;
    }
    if (pane.activeDetail === null) {
        return;
    }
    const activeId = pane.activeDetail.file.entity.id;
    const activeRelativePath = pane.activeDetail.relativePath;
    const isDirty = !pane.editMode
        ? false
        : pane.rawMode
          ? controllers.save.isRawDirty(pane.paneId)
          : controllers.save.isStructuredDirty(pane.paneId) ||
            controllers.save.isTitleDirty(pane.paneId);
    if (isDirty && !force) {
        showExternalChangeBanner(
            runtime,
            pane.paneId,
            "This file changed outside the editor. Unsaved local edits are preserved.",
            {
                deleted: false,
                entityId: activeId,
                relativePath: activeRelativePath,
            }
        );
        return;
    }
    try {
        const refreshed = await transport.getEntity(activeId);
        if (pane.activeDetail?.file.entity.id !== activeId) {
            return;
        }
        controllers.save.clearAutoSaveTimer(pane.paneId);
        controllers.save.clearRawValidationTimer(pane.paneId);
        autocomplete.close();
        pane.activeDetail = refreshed;
        pane.activeInvalidNom = null;
        pane.activeNomDiagnostic = null;
        pane.activeLayer2Validation = refreshed.validation ?? null;
        pane.activeRulesetErrors = refreshed.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(refreshed.file);
        pane.draftTitle = null;
        state.stats = refreshed.stats;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        hideExternalChangeBanner(runtime, pane.paneId);
        controllers.save.refreshStatsBar();
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
    } catch (error) {
        if (typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(activeRelativePath);
                if (opened.kind === "invalid_nom") {
                    hideExternalChangeBanner(runtime, pane.paneId);
                    await controllers.navigation.loadVaultFileIntoActiveTab(
                        activeRelativePath,
                        pane.paneId
                    );
                    return;
                }
            } catch {
                // Fall through to report the reload failure.
            }
        }
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Reloads active non-`.nom` vault files from disk across target or visible panes, preserving unsaved raw-text edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean, paneId?: ViewportPaneId }} [reloadOptions] Reload behavior flags.
 * @returns {Promise<void>}
 */
async function reloadActiveVaultFileFromDisk(runtime, controllers, reloadOptions = {}) {
    const force = Boolean(reloadOptions.force);
    const targetPanes =
        reloadOptions.paneId === "left" || reloadOptions.paneId === "right"
            ? [runtime.getPane(reloadOptions.paneId)]
            : runtime.getVisiblePanes();
    for (const pane of targetPanes) {
        if (pane.activeVaultFile === null) {
            continue;
        }
        if (
            pane.activeVaultFile.kind === "raw_text" &&
            pane.rawTextEditor?.isDirty() &&
            !force
        ) {
            showExternalChangeBanner(
                runtime,
                pane.paneId,
                "This file changed outside the editor. Unsaved local edits are preserved.",
                {
                    deleted: false,
                    entityId: null,
                    relativePath: pane.activeVaultFile.relativePath,
                }
            );
            continue;
        }
        hideExternalChangeBanner(runtime, pane.paneId);
        await controllers.navigation.loadVaultFileIntoActiveTab(
            pane.activeVaultFile.relativePath,
            pane.paneId
        );
    }
}

/**
 * Clears all workspace documents, files, tabs, splits, timers, and overlays when the active vault closes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function resetWorkspaceForVaultClose(runtime, controllers) {
    const { autocomplete, shell, state } = runtime;
    controllers.save.clearAutoSaveTimer("all");
    controllers.save.clearRawValidationTimer("all");
    controllers.inline.clearPendingInlineBlur("all");
    clearReactiveRefreshTimer(runtime);
    runtime.fileDragController?.cancel();
    autocomplete.close();
    controllers.explorer.closeQuickSwitcher();
    resetPaneRuntimeState(runtime.panes.right);
    resetPaneRuntimeState(runtime.panes.left);
    if (shell.isViewportSplit?.()) {
        shell.setViewportSplit(false);
    }
    state.vaultGeneration += 1;
    state.renamingFilePath = null;
    state.renamingFolderPath = null;
    state.isCommittingRename = false;
    state.activeSchema = null;
    state.allEntities = [];
    state.vaultFiles = [];
    state.vaultFolders = [];
    state.stats = null;
    state.collapsedFolders.clear();
    state.workspace = createTabWorkspace();
    syncPaneHeaderSplitButtons(runtime);
    controllers.explorer.rebuildLookupAndSelectors();
    controllers.save.refreshStatsBar();
    controllers.save.applyEditorConfig(null);
    controllers.renderer.renderActiveWorkspace("left", { syncRawText: true });
}

/**
 * Coalesces reactive refresh requests over a short debounce window before querying the backend.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ refreshActiveEntity?: boolean, refreshActiveFile?: boolean, refreshActiveLinks?: boolean }} syncOptions Coalesced refresh flags.
 */
function scheduleReactiveSync(runtime, controllers, syncOptions = {}) {
    const { state } = runtime;
    state.pendingActiveEntityRefresh =
        state.pendingActiveEntityRefresh || Boolean(syncOptions.refreshActiveEntity);
    state.pendingActiveFileRefresh =
        state.pendingActiveFileRefresh || Boolean(syncOptions.refreshActiveFile);
    state.pendingActiveLinksRefresh =
        state.pendingActiveLinksRefresh || Boolean(syncOptions.refreshActiveLinks);
    if (state.reactiveRefreshTimerId !== null) {
        clearTimeout(state.reactiveRefreshTimerId);
    }
    state.reactiveRefreshTimerId = setTimeout(() => {
        state.reactiveRefreshTimerId = null;
        const shouldRefreshEntity = state.pendingActiveEntityRefresh;
        const shouldRefreshFile = state.pendingActiveFileRefresh;
        const shouldRefreshLinks = state.pendingActiveLinksRefresh;
        state.pendingActiveEntityRefresh = false;
        state.pendingActiveFileRefresh = false;
        state.pendingActiveLinksRefresh = false;
        void executeReactiveRefresh(
            runtime,
            controllers,
            shouldRefreshEntity,
            shouldRefreshFile,
            shouldRefreshLinks
        );
    }, REACTIVE_REFRESH_DEBOUNCE_MS);
}

/**
 * Displays the external-change conflict banner in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} paneId Target viewport pane ID.
 * @param {string} message Banner explanation text.
 * @param {{ deleted?: boolean, entityId?: string | null, message?: string, relativePath?: string }} conflictInfo Metadata describing the conflicted resource.
 */
function showExternalChangeBanner(runtime, paneId, message, conflictInfo) {
    const pane = runtime.getPane(paneId);
    pane.externalChangeConflict = conflictInfo;
    const viewport = pane.viewport;
    if (!viewport?.externalChangeBanner) {
        return;
    }
    viewport.externalChangeMessage.textContent = message;
    viewport.externalChangeReloadButton.hidden = Boolean(conflictInfo?.deleted);
    viewport.externalChangeBanner.hidden = false;
}

/**
 * Updates active entity path and displayed filename-stem title on `pane` immediately upon a move event.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} newRelativePath Updated vault-relative path.
 */
function syncMovedActiveEntityTitle(controllers, pane, newRelativePath) {
    const nextTitle = extractTitleFromRelativePath(newRelativePath);
    pane.activeDetail = {
        ...pane.activeDetail,
        relativePath: newRelativePath,
        title: nextTitle,
    };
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
