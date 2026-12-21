// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Dual-pane tab management, split/move orchestration, document and vault-file opening,
 * external handoff, history navigation, and view mode switching for `app-base`.
 */

import { buildTabMenuItems } from "./context_menu_items.js";
import { cloneNomFile } from "./editor_model.js";
import { isRawModeLocked } from "./raw_editor.js";
import {
    extractVaultFileName,
    formatErrorMessage,
    splitFileNameStemExtension,
} from "./workspace_helpers.js";
import {
    activateTab,
    canNavigateBack,
    canNavigateForward,
    closeOtherTabs,
    closeSplitPane,
    closeTab,
    collectAncestorFolders,
    findTabLocation,
    getActiveTab,
    getPaneTabs,
    moveTabBetweenPanes,
    navigateTabHistory,
    openEntityInWorkspace,
    openNewEmptyTab,
    openVaultFileInWorkspace,
    removeEntityFromWorkspace,
    setActiveTabEditMode,
    setActiveTabRawMode,
    splitPaneWithTab,
} from "./workspace_model.js";
import {
    resetPaneRuntimeState,
    syncPaneHeaderSplitButtons,
    transferPaneRuntimeState,
} from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseNavigationController} AppBaseNavigationController
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_model.js").WorkspaceTab} WorkspaceTab
 */

/**
 * Creates the navigation, tab lifecycle, vertical split, and vault-file routing controller for `app-base`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseNavigationController}
 */
export function createNavigationController(runtime, controllers) {
    return {
        deleteEntityById: (targetId) => deleteEntityById(runtime, controllers, targetId),
        handleActivateTab: (paneId, tabId) => handleActivateTab(runtime, controllers, paneId, tabId),
        handleCloseOtherTabs: (paneId, keepTabId) =>
            handleCloseOtherTabs(runtime, controllers, paneId, keepTabId),
        handleCloseSplitPane: (paneId) => handleCloseSplitPane(runtime, controllers, paneId),
        handleCloseTab: (paneId, tabId) => handleCloseTab(runtime, controllers, paneId, tabId),
        handleMoveTab: (moveRequest) => handleMoveTab(runtime, controllers, moveRequest),
        handleNavigateHistory: (delta, paneId) =>
            handleNavigateHistory(runtime, controllers, delta, paneId),
        handleNavigateLink: (targetId, blockId, paneId) =>
            handleNavigateLink(runtime, controllers, targetId, blockId, paneId),
        handleNewEmptyTab: (paneId) => handleNewEmptyTab(runtime, controllers, paneId),
        handleSplitPane: (sourcePaneId, sourceTabId = null) =>
            handleSplitPane(runtime, controllers, sourcePaneId, sourceTabId),
        handleToggleAlwaysOpenExternally: (extension, enabled, checkboxElement, paneId) =>
            handleToggleAlwaysOpenExternally(
                runtime,
                controllers,
                extension,
                enabled,
                checkboxElement,
                paneId
            ),
        loadActiveTabFromBackend: (paneId, announceBlock = false, loadOptions = {}) =>
            loadActiveTabFromBackend(runtime, controllers, paneId, announceBlock, loadOptions),
        loadVaultFileIntoActiveTab: (relativePath, paneId, loadOptions = {}) =>
            loadVaultFileIntoActiveTab(runtime, controllers, relativePath, paneId, loadOptions),
        openEntityById: (entityId, blockId, openOptions = {}) =>
            openEntityById(runtime, controllers, entityId, blockId, openOptions),
        openExternalVaultFile: (relativePath) =>
            openExternalVaultFile(runtime, controllers, relativePath),
        openVaultFileByPath: (relativePath, openOptions = {}) =>
            openVaultFileByPath(runtime, controllers, relativePath, openOptions),
        pushTabsToShell: () => pushTabsToShell(runtime, controllers),
        refreshHistoryButtons: (paneId) => refreshHistoryButtons(runtime, paneId),
        setEditMode: (nextEditMode, paneId) =>
            setEditMode(runtime, controllers, nextEditMode, paneId),
        setRawMode: (nextRawMode, paneId) => setRawMode(runtime, controllers, nextRawMode, paneId),
        toggleEditMode: (paneId) => {
            const pane = runtime.getPane(paneId);
            return setEditMode(runtime, controllers, !pane.editMode, pane.paneId);
        },
        toggleRawMode: (paneId) => {
            const pane = runtime.getPane(paneId);
            return setRawMode(runtime, controllers, !pane.rawMode, pane.paneId);
        },
    };
}

/**
 * Applies `activeTab.scrollTop` (or resets scroll to `0`) on `pane`'s scroll container when no
 * deep-linked block scroll overrides it.
 * @param {import("./workspace_model.js").AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {WorkspaceTab | null} activeTab Active tab state in `pane`.
 */
function applyActiveTabScrollTop(pane, activeTab) {
    const scrollElement = pane.viewport?.workspaceScroll;
    if (!scrollElement || activeTab?.highlightedBlockId) {
        return;
    }
    const targetScrollTop =
        activeTab !== null && Number.isFinite(activeTab.scrollTop) && activeTab.scrollTop > 0
            ? Math.round(activeTab.scrollTop)
            : 0;
    scrollElement.scrollTop = targetScrollTop;
}

/**
 * Snapshots the live scroll offset of `paneId`'s active tab before switching tabs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} paneId Source pane ID.
 */
function capturePaneScrollTop(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const activeTab = getActiveTab(runtime.state.workspace, paneId);
    const scrollTop = pane.viewport?.workspaceScroll?.scrollTop;
    if (activeTab !== null && Number.isFinite(scrollTop)) {
        activeTab.scrollTop = Math.max(0, Math.round(scrollTop));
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
 * Maps one pane's internal workspace tab records into Shell Titlebar tab descriptors.
 * @param {Array<WorkspaceTab>} tabs Ordered pane tabs.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {Array<ShellTabDescriptor>}
 */
function buildShellTabDescriptors(tabs, entityLookup) {
    return tabs.map((tab) => {
        const summary = tab.entityId ? entityLookup.get(tab.entityId) ?? null : null;
        const vaultFileLabel = tab.vaultFilePath
            ? splitFileNameStemExtension(extractVaultFileName(tab.vaultFilePath)).displayName ||
              tab.vaultFilePath
            : null;
        const title = summary
            ? summary.titlePlain || summary.id
            : vaultFileLabel ?? tab.entityId ?? "New tab";
        return {
            id: tab.id,
            title,
            tooltip: summary ? summary.relativePath : tab.vaultFilePath ?? title,
        };
    });
}

/**
 * Resets entity-specific editor state when switching onto an empty workspace tab in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function clearEmptyTabWorkspaceState(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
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
        pane.viewport.deleteDocButton.hidden = false;
        pane.viewport.moveFileForm.hidden = true;
    }
    controllers.renderer.renderActiveWorkspace(pane.paneId);
}

/**
 * Collapses the App Shell split after the tab model unsplit, optionally promoting right pane state into left.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} promotedRightToLeft Whether right pane tabs promoted into left pane.
 */
function collapseSplitInShell(runtime, controllers, promotedRightToLeft) {
    if (promotedRightToLeft) {
        const transferred = transferPaneRuntimeState(runtime.panes.right, runtime.panes.left);
        runtime.shell.setViewportSplit(false);
        renderPromotedLeftPane(runtime, controllers, transferred);
        return;
    }
    resetPaneRuntimeState(runtime.panes.right);
    runtime.shell.setViewportSplit(false);
    syncPaneHeaderSplitButtons(runtime);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    pushTabsToShell(runtime, controllers);
}

/**
 * Deletes a `.nom` entity by stable ID and updates open tabs across both panes and explorer state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Stable entity ID to delete.
 * @returns {Promise<void>}
 */
async function deleteEntityById(runtime, controllers, targetId) {
    const { state, transport } = runtime;
    if (!targetId) {
        return;
    }
    controllers.save.clearAutoSaveTimer("all");
    await controllers.save.waitForInFlightSave();
    try {
        state.stats = await transport.deleteEntity(targetId);
        controllers.save.refreshStatsBar();
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            if (pane.activeDetail?.file.entity.id === targetId) {
                controllers.renderer.disposeActiveDisplayView(pane.paneId);
                pane.activeDetail = null;
                pane.activeLayer2Validation = null;
                pane.activeRulesetErrors = [];
                pane.draftFile = null;
                pane.inlineTarget = null;
                pane.inlineOriginFile = null;
                pane.inlineAutoSaved = false;
            }
            if (pane.viewport) {
                pane.viewport.deleteConfirmGroup.hidden = true;
                pane.viewport.deleteDocButton.hidden = false;
            }
        }
        const removed = removeEntityFromWorkspace(state.workspace, targetId);
        await controllers.save.refreshCatalogAndStats();
        if (removed.collapsedSplit) {
            collapseSplitInShell(runtime, controllers, removed.promotedRightToLeft);
            if (
                !removed.promotedRightToLeft &&
                (removed.touchedPanes.includes("left") || runtime.panes.left.activeDetail === null)
            ) {
                await loadActiveTabFromBackend(runtime, controllers, "left", false);
            }
        } else {
            for (const pane of runtime.getVisiblePanes()) {
                if (removed.touchedPanes.includes(pane.paneId) || pane.activeDetail === null) {
                    await loadActiveTabFromBackend(runtime, controllers, pane.paneId, false);
                }
            }
        }
        controllers.save.setNotice(`Deleted ${targetId}.`, "info");
        runtime.markSessionStateDirty();
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Opens an invalid `.nom` file directly inside forced Raw mode in `paneId` with its error highlighted.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @param {OpenedInvalidNomFile} opened Invalid `.nom` payload returned by `openVaultFile`.
 */
function displayOpenedInvalidNom(runtime, controllers, paneId, opened) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    controllers.renderer.disposeActivePluginHost(pane.paneId);
    autocomplete.close();
    pane.activeDetail = null;
    pane.activeLayer2Validation = null;
    pane.activeRulesetErrors = [];
    pane.activeVaultFile = null;
    pane.rawTextEditor = null;
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.activeInvalidNom = opened;
    pane.activeNomDiagnostic = opened.diagnostic;
    const activeTab = getActiveTab(state.workspace, pane.paneId);
    pane.editMode = Boolean(activeTab?.editMode);
    pane.rawMode = true;
    controllers.reactive.hideExternalChangeBanner(pane.paneId);
    if (pane.viewport) {
        pane.viewport.deleteConfirmGroup.hidden = true;
        pane.viewport.deleteDocButton.hidden = false;
        pane.viewport.moveFileForm.hidden = true;
    }
    for (const folderPath of collectAncestorFolders(opened.relativePath)) {
        state.collapsedFolders.delete(folderPath);
    }
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        scrollToError: true,
        syncRawText: true,
    });
    controllers.save.setNotice(
        `Opened invalid .nom file in Raw mode: ${opened.diagnostic.message}`,
        "error"
    );
}

/**
 * Activates a non-`.nom` vault file view in `paneId` and clears any `.nom` entity draft state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @param {OpenedVaultFile} opened Vault file descriptor.
 */
function displayOpenedVaultFile(runtime, controllers, paneId, opened) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    autocomplete.close();
    pane.activeDetail = null;
    pane.activeInvalidNom = null;
    pane.activeLayer2Validation = null;
    pane.activeNomDiagnostic = null;
    pane.activeRulesetErrors = [];
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.activeVaultFile = opened;
    for (const folderPath of collectAncestorFolders(opened.relativePath)) {
        state.collapsedFolders.delete(folderPath);
    }
    controllers.renderer.renderActiveVaultFilePane(pane.paneId);
    applyActiveTabScrollTop(pane, getActiveTab(state.workspace, pane.paneId));
}

/**
 * Switches the active workspace tab in `paneId` after flushing unsaved changes and focuses that pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @param {string} tabId Target tab identifier.
 * @returns {Promise<void>}
 */
async function handleActivateTab(runtime, controllers, paneId, tabId) {
    const { shell, state } = runtime;
    const resolvedPaneId = paneId === "right" ? "right" : "left";
    const workspacePane = state.workspace.panes[resolvedPaneId];
    if (tabId === workspacePane.activeTabId) {
        if (state.workspace.split) {
            shell.setFocusedViewportPane(resolvedPaneId);
        }
        return;
    }
    if (!(await controllers.save.ensureActiveChangesSaved(resolvedPaneId))) {
        return;
    }
    capturePaneScrollTop(runtime, resolvedPaneId);
    if (activateTab(state.workspace, tabId, resolvedPaneId)) {
        if (state.workspace.split) {
            shell.setFocusedViewportPane(resolvedPaneId);
        }
        await loadActiveTabFromBackend(runtime, controllers, resolvedPaneId, false);
        runtime.markSessionStateDirty();
    }
}

/**
 * Closes every tab in `paneId` except `keepTabId`, saving first when that pane's active tab changes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @param {string} keepTabId Tab identifier to preserve.
 * @returns {Promise<void>}
 */
async function handleCloseOtherTabs(runtime, controllers, paneId, keepTabId) {
    const { state } = runtime;
    const resolvedPaneId = paneId === "right" ? "right" : "left";
    const switchedActive = keepTabId !== state.workspace.panes[resolvedPaneId].activeTabId;
    if (switchedActive && !(await controllers.save.ensureActiveChangesSaved(resolvedPaneId))) {
        return;
    }
    if (!closeOtherTabs(state.workspace, keepTabId, resolvedPaneId)) {
        return;
    }
    if (switchedActive) {
        await loadActiveTabFromBackend(runtime, controllers, resolvedPaneId, false);
    } else {
        pushTabsToShell(runtime, controllers);
    }
    runtime.markSessionStateDirty();
}

/**
 * Closes an entire split pane (`"left"` or `"right"`) after checking dirty state, promoting right -> left if needed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Pane slot to close.
 * @returns {Promise<void>}
 */
async function handleCloseSplitPane(runtime, controllers, paneId) {
    const { state } = runtime;
    if (!state.workspace.split) {
        return;
    }
    const resolvedPaneId = paneId === "right" ? "right" : "left";
    if (!(await controllers.save.ensureActiveChangesSaved(resolvedPaneId))) {
        return;
    }
    const closed = closeSplitPane(state.workspace, resolvedPaneId);
    if (!closed.closed) {
        return;
    }
    collapseSplitInShell(runtime, controllers, closed.promotedRightToLeft);
    runtime.markSessionStateDirty();
}

/**
 * Closes a tab in `paneId`, flushing edits first when closing the active tab and collapsing empty split panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Owning pane ID.
 * @param {string} tabId Tab identifier to close.
 * @returns {Promise<void>}
 */
async function handleCloseTab(runtime, controllers, paneId, tabId) {
    const { state } = runtime;
    const location = findTabLocation(state.workspace, tabId);
    if (location === null) {
        return;
    }
    const resolvedPaneId = paneId === "left" || paneId === "right" ? paneId : location.paneId;
    const isClosingActive = state.workspace.panes[resolvedPaneId].activeTabId === tabId;
    if (isClosingActive && !(await controllers.save.ensureActiveChangesSaved(resolvedPaneId))) {
        return;
    }
    const closed = closeTab(state.workspace, tabId, resolvedPaneId);
    if (closed.collapsedSplit) {
        collapseSplitInShell(runtime, controllers, closed.promotedRightToLeft);
        runtime.markSessionStateDirty();
        return;
    }
    if (closed.closedActive) {
        await loadActiveTabFromBackend(runtime, controllers, resolvedPaneId, false);
    } else {
        pushTabsToShell(runtime, controllers);
    }
    runtime.markSessionStateDirty();
}

/**
 * Handles within-pane tab reordering and cross-pane tab moves (including opening or collapsing vertical splits).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ShellTabMoveRequest} moveRequest Tab move descriptor from the Shell or context menu.
 * @returns {Promise<void>}
 */
async function handleMoveTab(runtime, controllers, moveRequest) {
    const { shell, state } = runtime;
    const { tabId, targetIndex, targetPaneId } = moveRequest ?? {};
    if (typeof tabId !== "string" || (targetPaneId !== "left" && targetPaneId !== "right")) {
        return;
    }
    const location = findTabLocation(state.workspace, tabId);
    if (location === null) {
        return;
    }
    const actualSourcePaneId = location.paneId;

    if (actualSourcePaneId === targetPaneId) {
        const reordered = moveTabBetweenPanes(state.workspace, tabId, targetPaneId, targetIndex);
        if (reordered.moved) {
            pushTabsToShell(runtime, controllers);
            runtime.markSessionStateDirty();
        }
        return;
    }

    if (!state.workspace.split && targetPaneId === "right") {
        if (state.workspace.panes.left.tabs.length <= 1) {
            controllers.save.setNotice("Open at least two tabs to move one to the right pane.", "info");
            return;
        }
        if (
            state.workspace.panes.left.activeTabId === tabId &&
            !(await controllers.save.ensureActiveChangesSaved("left"))
        ) {
            return;
        }
        const moved = moveTabBetweenPanes(state.workspace, tabId, "right", targetIndex);
        if (!moved.moved) {
            return;
        }
        shell.setViewportSplit(true, { focusPane: "right" });
        syncPaneHeaderSplitButtons(runtime);
        if (moved.sourceActiveChanged) {
            await loadActiveTabFromBackend(runtime, controllers, "left", false);
        }
        await loadActiveTabFromBackend(runtime, controllers, "right", false);
        runtime.markSessionStateDirty();
        return;
    }

    if (
        state.workspace.panes[actualSourcePaneId].activeTabId === tabId &&
        !(await controllers.save.ensureActiveChangesSaved(actualSourcePaneId))
    ) {
        return;
    }
    if (!(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }

    const moved = moveTabBetweenPanes(state.workspace, tabId, targetPaneId, targetIndex);
    if (!moved.moved) {
        return;
    }

    if (moved.collapsed) {
        resetPaneRuntimeState(runtime.panes.right);
        shell.setViewportSplit(false);
        syncPaneHeaderSplitButtons(runtime);
        if (moved.promotedRightToLeft) {
            controllers.explorer.syncRightPanelViews();
            controllers.explorer.renderFileTree();
            refreshHistoryButtons(runtime, "left");
            pushTabsToShell(runtime, controllers);
        } else {
            await loadActiveTabFromBackend(runtime, controllers, "left", false);
        }
        runtime.markSessionStateDirty();
        return;
    }

    shell.setFocusedViewportPane(targetPaneId);
    if (moved.sourceActiveChanged) {
        await loadActiveTabFromBackend(runtime, controllers, actualSourcePaneId, false);
    }
    await loadActiveTabFromBackend(runtime, controllers, targetPaneId, false);
    runtime.markSessionStateDirty();
}

/**
 * Navigates back (`-1`) or forward (`1`) within `paneId`'s active tab document history stack.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} delta History offset (`-1` or `1`).
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleNavigateHistory(runtime, controllers, delta, paneId) {
    const pane = runtime.getPane(paneId);
    if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
        return;
    }
    const targetEntityId = navigateTabHistory(runtime.state.workspace, delta, pane.paneId);
    if (targetEntityId !== null) {
        await loadActiveTabFromBackend(runtime, controllers, pane.paneId, false);
        runtime.markSessionStateDirty();
    }
}

/**
 * Follows an interlink to `targetId` (and optional `blockId`) inside `paneId` or reports an unresolved notice.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Target document ID.
 * @param {string | null} blockId Optional target block ID.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function handleNavigateLink(runtime, controllers, targetId, blockId, paneId) {
    if (!runtime.state.entityLookup.has(targetId)) {
        controllers.save.setNotice(`Unresolved interlink target: ${targetId}.`, "error");
        return;
    }
    void openEntityById(runtime, controllers, targetId, blockId, { paneId });
}

/**
 * Opens a new empty tab in `paneId` (defaulting to focused pane) after saving any active edits in that pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleNewEmptyTab(runtime, controllers, paneId) {
    const { shell, state } = runtime;
    const targetPaneId =
        paneId === "left" || paneId === "right" ? paneId : state.workspace.focusedPaneId;
    if (
        (targetPaneId === "left" || state.workspace.split) &&
        !(await controllers.save.ensureActiveChangesSaved(targetPaneId))
    ) {
        return;
    }
    const wasSplit = state.workspace.split;
    const createdTab = openNewEmptyTab(state.workspace, targetPaneId);
    if (createdTab === null) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    if (!wasSplit && state.workspace.split) {
        shell.setViewportSplit(true, { focusPane: targetPaneId });
    } else if (state.workspace.split) {
        shell.setFocusedViewportPane(targetPaneId);
    }
    syncPaneHeaderSplitButtons(runtime);
    await loadActiveTabFromBackend(runtime, controllers, targetPaneId, false);
    runtime.markSessionStateDirty();
}

/**
 * Splits the workspace vertically by duplicating `sourceTabId` (or the active tab of `sourcePaneId`) into the opposite pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [sourcePaneId] Pane owning the tab to duplicate.
 * @param {string | null} [sourceTabId] Optional explicit tab ID to duplicate.
 * @returns {Promise<void>}
 */
async function handleSplitPane(runtime, controllers, sourcePaneId, sourceTabId = null) {
    const { shell, state } = runtime;
    const resolvedSourcePaneId =
        sourcePaneId === "left" || sourcePaneId === "right"
            ? sourcePaneId
            : state.workspace.focusedPaneId;
    if (state.workspace.split) {
        const targetPaneId = resolvedSourcePaneId === "left" ? "right" : "left";
        if (!(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
            return;
        }
    }
    const splitResult = splitPaneWithTab(state.workspace, resolvedSourcePaneId, sourceTabId);
    if (!splitResult.opened) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    shell.activateViewport("nom-workspace");
    if (splitResult.splitChanged) {
        shell.setViewportSplit(true, { focusPane: splitResult.paneId });
    } else {
        shell.setFocusedViewportPane(splitResult.paneId);
    }
    syncPaneHeaderSplitButtons(runtime);
    await loadActiveTabFromBackend(runtime, controllers, splitResult.paneId, false);
    runtime.markSessionStateDirty();
}

/**
 * Updates the per-device always-open-externally preference for a binary file extension.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} extension File extension identifier.
 * @param {boolean} enabled Desired preference flag.
 * @param {HTMLInputElement | null | undefined} checkboxElement Optional checkbox to revert on failure.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleToggleAlwaysOpenExternally(
    runtime,
    controllers,
    extension,
    enabled,
    checkboxElement,
    paneId
) {
    const { shell } = runtime;
    if (typeof shell.fileViews.setAlwaysOpenExternally !== "function") {
        return;
    }
    try {
        await shell.fileViews.setAlwaysOpenExternally(extension, Boolean(enabled));
        for (const pane of runtime.getVisiblePanes()) {
            if (
                pane.activeVaultFile &&
                "extension" in pane.activeVaultFile &&
                pane.activeVaultFile.extension === extension
            ) {
                pane.activeVaultFile = {
                    ...pane.activeVaultFile,
                    alwaysOpenExternally: Boolean(enabled),
                };
            }
        }
        controllers.save.setNotice(
            enabled
                ? `Always open ${extension} files externally.`
                : `Cleared external-open preference for ${extension} files.`,
            "info"
        );
    } catch (error) {
        if (checkboxElement) {
            checkboxElement.checked = !enabled;
        }
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
    void paneId;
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
        return { error, ok: false };
    }
}

/**
 * Loads the active tab's `.nom` document or vault file for `paneId` from the backend and updates workspace views.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @param {boolean} [announceBlock] Whether to post a status notice when scrolling to a deep-linked block.
 * @param {{ fromRestore?: boolean }} [loadOptions] Optional restore-mode flags.
 * @returns {Promise<void>}
 */
async function loadActiveTabFromBackend(
    runtime,
    controllers,
    paneId,
    announceBlock = false,
    loadOptions = {}
) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, shell, state, transport } = runtime;
    const activeTab = getActiveTab(state.workspace, pane.paneId);
    if (activeTab !== null && activeTab.vaultFilePath) {
        await loadVaultFileIntoActiveTab(
            runtime,
            controllers,
            activeTab.vaultFilePath,
            pane.paneId,
            loadOptions
        );
        return;
    }
    controllers.renderer.disposeActivePluginHost(pane.paneId);
    pane.activeVaultFile = null;
    pane.rawTextEditor = null;

    if (activeTab === null || activeTab.entityId === null) {
        clearEmptyTabWorkspaceState(runtime, controllers, pane.paneId);
        applyActiveTabScrollTop(pane, activeTab);
        return;
    }

    try {
        const detail = await transport.getEntity(activeTab.entityId);
        controllers.save.clearAutoSaveTimer(pane.paneId);
        controllers.save.clearRawValidationTimer(pane.paneId);
        autocomplete.close();
        pane.activeDetail = detail;
        pane.activeInvalidNom = null;
        pane.activeNomDiagnostic = null;
        pane.activeLayer2Validation = detail.validation ?? null;
        pane.activeRulesetErrors = detail.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(detail.file);
        pane.highlightedBlockId = activeTab.highlightedBlockId;
        pane.editMode = Boolean(activeTab.editMode);
        pane.rawMode = Boolean(activeTab.rawMode);
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
        if (pane.viewport) {
            pane.viewport.deleteConfirmGroup.hidden = true;
            pane.viewport.deleteDocButton.hidden = false;
            pane.viewport.moveFileForm.hidden = true;
        }
        for (const folderPath of collectAncestorFolders(detail.relativePath)) {
            state.collapsedFolders.delete(folderPath);
        }
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        if (shell.getActivePanelViewId("left") === "search") {
            await controllers.explorer.applySearchAndFilter();
        }
        if (activeTab.highlightedBlockId !== null) {
            controllers.explorer.scrollToBlock(activeTab.highlightedBlockId, pane.paneId);
            if (announceBlock) {
                controllers.save.setNotice(
                    `Opened ${detail.file.entity.id}:${activeTab.highlightedBlockId}.`,
                    "info"
                );
            }
        } else {
            applyActiveTabScrollTop(pane, activeTab);
        }
    } catch (error) {
        const fallbackPath =
            state.entityLookup.get(activeTab.entityId)?.relativePath ??
            (pane.activeDetail?.file.entity.id === activeTab.entityId
                ? pane.activeDetail.relativePath
                : null);
        if (fallbackPath !== null && typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(fallbackPath);
                if (opened.kind === "invalid_nom") {
                    activeTab.entityId = null;
                    activeTab.vaultFilePath = opened.relativePath;
                    activeTab.rawMode = true;
                    displayOpenedInvalidNom(runtime, controllers, pane.paneId, opened);
                    return;
                }
            } catch {
                // Fall through to report the original load failure.
            }
        }
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Resolves and renders a non-`.nom` vault file inside `paneId`'s active tab.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @param {{ fromRestore?: boolean }} [loadOptions] Optional restore-mode flags preventing automatic OS launches.
 * @returns {Promise<void>}
 */
async function loadVaultFileIntoActiveTab(
    runtime,
    controllers,
    relativePath,
    paneId,
    loadOptions = {}
) {
    const pane = runtime.getPane(paneId);
    if (typeof runtime.transport.openVaultFile !== "function") {
        return;
    }
    try {
        const opened = await runtime.transport.openVaultFile(relativePath);
        if (opened.kind === "nom_entity") {
            await openEntityById(runtime, controllers, opened.detail.file.entity.id, null, {
                paneId: pane.paneId,
            });
            return;
        }
        if (opened.kind === "invalid_nom") {
            displayOpenedInvalidNom(runtime, controllers, pane.paneId, opened);
            return;
        }
        if (opened.kind === "external_open") {
            if (loadOptions?.fromRestore) {
                displayOpenedVaultFile(
                    runtime,
                    controllers,
                    pane.paneId,
                    buildExternalFallbackFile(opened)
                );
                return;
            }
            const outcome = await launchExternalVaultFile(runtime, opened);
            displayOpenedVaultFile(
                runtime,
                controllers,
                pane.paneId,
                buildExternalFallbackFile(opened)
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
        displayOpenedVaultFile(runtime, controllers, pane.paneId, opened);
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Opens a `.nom` entity by ID in the target pane's current or new tab, opening a split when targeting `"right"`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} entityId Stable entity ID.
 * @param {string | null} blockId Optional block ID to highlight and scroll into view.
 * @param {{ announceBlock?: boolean, inNewTab?: boolean, paneId?: ViewportPaneId }} [openOptions] Tab opening options.
 * @returns {Promise<void>}
 */
async function openEntityById(runtime, controllers, entityId, blockId, openOptions = {}) {
    const { shell, state } = runtime;
    const inNewTab = Boolean(openOptions.inNewTab);
    const targetPaneId =
        openOptions.paneId === "left" || openOptions.paneId === "right"
            ? openOptions.paneId
            : state.workspace.focusedPaneId;
    const willOpenRightSplit = targetPaneId === "right" && !state.workspace.split;

    if (!willOpenRightSplit) {
        const targetPane = runtime.getPane(targetPaneId);
        const isSwitchingEntity =
            inNewTab ||
            targetPane.activeInvalidNom !== null ||
            targetPane.activeVaultFile !== null ||
            (targetPane.activeDetail !== null &&
                targetPane.activeDetail.file.entity.id !== entityId);
        if (isSwitchingEntity && !(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
            return;
        }
    }

    shell.activateViewport("nom-workspace");
    const result = openEntityInWorkspace(state.workspace, entityId, {
        blockId,
        inNewTab,
        paneId: targetPaneId,
    });
    if (!result.opened) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    if (result.splitChanged) {
        shell.setViewportSplit(true, { focusPane: result.paneId });
    } else if (state.workspace.split) {
        shell.setFocusedViewportPane(result.paneId);
    }
    syncPaneHeaderSplitButtons(runtime);
    await loadActiveTabFromBackend(
        runtime,
        controllers,
        result.paneId,
        openOptions.announceBlock ?? blockId !== null
    );
    runtime.markSessionStateDirty();
}

/**
 * Opens a fallback binary file tab when external OS launch fails for an `external_open` file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {OpenedExternalOpenFile} opened Original `openVaultFile` response.
 * @param {unknown} error External launch failure.
 * @param {{ inNewTab?: boolean, paneId?: ViewportPaneId }} openOptions Tab opening options.
 * @returns {Promise<void>}
 */
async function openExternalFallbackTab(
    runtime,
    controllers,
    relativePath,
    opened,
    error,
    openOptions
) {
    const { shell, state } = runtime;
    const targetPaneId =
        openOptions.paneId === "left" || openOptions.paneId === "right"
            ? openOptions.paneId
            : state.workspace.focusedPaneId;
    const willOpenRightSplit = targetPaneId === "right" && !state.workspace.split;
    if (!willOpenRightSplit && !(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    shell.activateViewport("nom-workspace");
    const fallbackTab = openVaultFileInWorkspace(state.workspace, relativePath, {
        inNewTab: Boolean(openOptions.inNewTab),
        paneId: targetPaneId,
    });
    if (!fallbackTab.opened) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    if (fallbackTab.splitChanged) {
        shell.setViewportSplit(true, { focusPane: fallbackTab.paneId });
    } else if (state.workspace.split) {
        shell.setFocusedViewportPane(fallbackTab.paneId);
    }
    syncPaneHeaderSplitButtons(runtime);
    displayOpenedVaultFile(
        runtime,
        controllers,
        fallbackTab.paneId,
        buildExternalFallbackFile(opened)
    );
    controllers.save.setNotice(formatErrorMessage(error), "error");
    runtime.markSessionStateDirty();
}

/**
 * Opens a vault file in the host operating system's default external application.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @returns {Promise<void>}
 */
async function openExternalVaultFile(runtime, controllers, relativePath) {
    if (typeof runtime.transport.openFileExternally !== "function") {
        controllers.save.setNotice(
            "Opening files externally is unavailable in this environment.",
            "error"
        );
        return;
    }
    try {
        await runtime.transport.openFileExternally(relativePath);
        controllers.save.setNotice(`Opened ${relativePath} externally.`, "info");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Routes a clicked vault file through native `.nom`, external OS launch, or workspace file panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ inNewTab?: boolean, paneId?: ViewportPaneId }} [openOptions] Tab opening options.
 * @returns {Promise<void>}
 */
async function openVaultFileByPath(runtime, controllers, relativePath, openOptions = {}) {
    const { shell, state, transport } = runtime;
    if (typeof transport.openVaultFile !== "function") {
        return;
    }
    const targetPaneId =
        openOptions.paneId === "left" || openOptions.paneId === "right"
            ? openOptions.paneId
            : state.workspace.focusedPaneId;
    const willOpenRightSplit = targetPaneId === "right" && !state.workspace.split;

    try {
        const opened = await transport.openVaultFile(relativePath);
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
        if (opened.kind === "invalid_nom") {
            if (
                !willOpenRightSplit &&
                !(await controllers.save.ensureActiveChangesSaved(targetPaneId))
            ) {
                return;
            }
            shell.activateViewport("nom-workspace");
            const result = openVaultFileInWorkspace(state.workspace, relativePath, {
                inNewTab: Boolean(openOptions.inNewTab),
                paneId: targetPaneId,
            });
            if (!result.opened) {
                controllers.save.setNotice("Maximum number of open tabs reached.", "error");
                return;
            }
            if (result.splitChanged) {
                shell.setViewportSplit(true, { focusPane: result.paneId });
            } else if (state.workspace.split) {
                shell.setFocusedViewportPane(result.paneId);
            }
            syncPaneHeaderSplitButtons(runtime);
            displayOpenedInvalidNom(runtime, controllers, result.paneId, opened);
            runtime.markSessionStateDirty();
            return;
        }
        if (opened.kind === "external_open") {
            const outcome = await launchExternalVaultFile(runtime, opened);
            if (outcome.ok) {
                controllers.save.setNotice(
                    `Opened ${opened.fileName || opened.relativePath} externally.`,
                    "info"
                );
                return;
            }
            await openExternalFallbackTab(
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
            !willOpenRightSplit &&
            !(await controllers.save.ensureActiveChangesSaved(targetPaneId))
        ) {
            return;
        }
        shell.activateViewport("nom-workspace");
        const result = openVaultFileInWorkspace(state.workspace, relativePath, {
            inNewTab: Boolean(openOptions.inNewTab),
            paneId: targetPaneId,
        });
        if (!result.opened) {
            controllers.save.setNotice("Maximum number of open tabs reached.", "error");
            return;
        }
        if (result.splitChanged) {
            shell.setViewportSplit(true, { focusPane: result.paneId });
        } else if (state.workspace.split) {
            shell.setFocusedViewportPane(result.paneId);
        }
        syncPaneHeaderSplitButtons(runtime);
        displayOpenedVaultFile(runtime, controllers, result.paneId, opened);
        runtime.markSessionStateDirty();
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Pushes the pane-aware workspace tab lists and callbacks to the App Shell titlebar tab strips.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function pushTabsToShell(runtime, controllers) {
    const { shell, state } = runtime;
    if (shell.getActiveViewportId() !== "nom-workspace") {
        return;
    }
    const leftTabs = buildShellTabDescriptors(
        getPaneTabs(state.workspace, "left"),
        state.entityLookup
    );
    const rightTabs = state.workspace.split
        ? buildShellTabDescriptors(getPaneTabs(state.workspace, "right"), state.entityLookup)
        : [];
    shell.setTabsState({
        onActivate: (paneId, tabId) => {
            void handleActivateTab(runtime, controllers, paneId, tabId);
        },
        onClose: (paneId, tabId) => {
            void handleCloseTab(runtime, controllers, paneId, tabId);
        },
        onContextMenu: (paneId, tabId, event) => {
            if (
                shell.getActiveViewportId() !== "nom-workspace" ||
                shell.isModalOpen?.() ||
                runtime.contextMenuActions === null
            ) {
                return;
            }
            runtime.autocomplete.close();
            const items = buildTabMenuItems(paneId, tabId, {
                actions: runtime.contextMenuActions,
                canRevealInExplorer: Boolean(
                    shell.getPlatformCapabilities?.()?.revealInExplorerSupported
                ),
                state,
            });
            shell.showContextMenu(event.clientX, event.clientY, items);
        },
        onMoveTab: (moveRequest) => {
            void handleMoveTab(runtime, controllers, moveRequest);
        },
        onNewTab: (paneId) => {
            void handleNewEmptyTab(runtime, controllers, paneId);
        },
        panes: {
            left: {
                activeTabId: state.workspace.panes.left.activeTabId,
                tabs: leftTabs,
            },
            right: state.workspace.split
                ? {
                      activeTabId: state.workspace.panes.right.activeTabId,
                      tabs: rightTabs,
                  }
                : null,
        },
    });
}

/**
 * Updates disabled states on `paneId`'s viewport back and forward history navigation buttons.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function refreshHistoryButtons(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane.viewport;
    if (!viewport) {
        return;
    }
    const activeTab = getActiveTab(runtime.state.workspace, pane.paneId);
    viewport.historyBackButton.disabled = !canNavigateBack(activeTab);
    viewport.historyForwardButton.disabled = !canNavigateForward(activeTab);
}

/**
 * Renders the primary left pane immediately after right-to-left split promotion, preserving transferred raw buffers.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ preservedRawText: string | null, preservedRawTextFileContent: string | null }} transferred Transferred unsaved buffer text.
 */
function renderPromotedLeftPane(runtime, controllers, transferred) {
    const leftPane = runtime.panes.left;
    if (leftPane.activeVaultFile !== null) {
        controllers.renderer.renderActiveVaultFilePane("left");
        if (
            transferred.preservedRawTextFileContent !== null &&
            leftPane.rawTextEditor?.textarea
        ) {
            leftPane.rawTextEditor.textarea.value = transferred.preservedRawTextFileContent;
        }
    } else if (leftPane.activeDetail !== null || leftPane.activeInvalidNom !== null) {
        if (transferred.preservedRawText !== null && leftPane.viewport?.rawNomEditor) {
            leftPane.viewport.rawNomEditor.value = transferred.preservedRawText;
        }
        controllers.renderer.renderActiveWorkspace("left", {
            syncRawText: transferred.preservedRawText === null,
        });
        if (leftPane.externalChangeConflict !== null && leftPane.viewport?.externalChangeBanner) {
            leftPane.viewport.externalChangeBanner.hidden = false;
        }
    } else {
        clearEmptyTabWorkspaceState(runtime, controllers, "left");
    }
    syncPaneHeaderSplitButtons(runtime);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    pushTabsToShell(runtime, controllers);
}

/**
 * Switches the active `.nom` document in `paneId` between read-only Display (`false`) and Edit (`true`) modes.
 * Persists pending changes before leaving Edit mode while preserving the active Raw toggle state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} nextEditMode Target editing flag (`false` for Display, `true` for Edit).
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function setEditMode(runtime, controllers, nextEditMode, paneId) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    if (
        typeof nextEditMode !== "boolean" ||
        nextEditMode === pane.editMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null)
    ) {
        return;
    }
    if (!nextEditMode) {
        controllers.save.clearAutoSaveTimer(pane.paneId);
        controllers.save.clearRawValidationTimer(pane.paneId);
        controllers.inline.clearPendingInlineBlur(pane.paneId);
        autocomplete.close();
        if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
            return;
        }
        pane.inlineTarget = null;
        pane.draftTitle = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        pane.highlightedBlockId = null;
        const activeTab = getActiveTab(state.workspace, pane.paneId);
        if (activeTab !== null) {
            activeTab.highlightedBlockId = null;
        }
        if (pane.viewport) {
            pane.viewport.moveFileForm.hidden = true;
        }
    }
    pane.editMode = nextEditMode;
    setActiveTabEditMode(state.workspace, nextEditMode, pane.paneId);
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        syncRawText: pane.rawMode && !nextEditMode,
    });
    runtime.markSessionStateDirty();
}

/**
 * Toggles the active `.nom` document in `paneId` between rendered view (`false`) and Raw `.nom` source (`true`).
 * Refuses to deactivate Raw mode while a `.nom` syntax or validation error exists.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} nextRawMode Target raw source flag.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function setRawMode(runtime, controllers, nextRawMode, paneId) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    if (
        typeof nextRawMode !== "boolean" ||
        nextRawMode === pane.rawMode ||
        (pane.activeDetail === null && pane.activeInvalidNom === null)
    ) {
        return;
    }
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.inline.clearPendingInlineBlur(pane.paneId);
    autocomplete.close();

    if (pane.editMode && !(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
        return;
    }
    if (
        !nextRawMode &&
        (isRawModeLocked(pane, controllers.save.isRawDirty(pane.paneId)) ||
            pane.activeDetail === null)
    ) {
        pane.rawMode = true;
        controllers.renderer.renderActiveWorkspace(pane.paneId, {
            scrollToError: true,
            syncRawText: false,
        });
        controllers.save.setNotice("Fix .nom syntax errors before leaving Raw mode.", "error");
        return;
    }

    pane.inlineTarget = null;
    pane.draftTitle = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.rawMode = nextRawMode;
    setActiveTabRawMode(state.workspace, nextRawMode, pane.paneId);
    controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: nextRawMode });
    runtime.markSessionStateDirty();
}
