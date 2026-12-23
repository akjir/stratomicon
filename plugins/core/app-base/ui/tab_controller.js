// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Dual-pane tab lifecycle actions, history navigation, interlink routing, entity deletion cleanup,
 * and App Shell Titlebar tab synchronization for `app-base`.
 */

import { applyEntityDeletedCatalogDelta, commitCatalogDeltaUi } from "./catalog_store.js";
import { buildTabMenuItems } from "./context_menu_items.js";
import { detachPaneFromDocument } from "./document_pane_sync.js";
import { capturePaneScrollTop, loadActiveTabFromBackend, openEntityById } from "./pane_loader.js";
import { collapseSplitInShell } from "./split_controller.js";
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
    closeTab,
    findTabLocation,
    getActiveTab,
    getPaneTabs,
    navigateTabHistory,
    openNewEmptyTab,
    removeEntityFromWorkspace,
} from "./workspace_model.js";
import { isPaneRuntimeEmpty, syncPaneHeaderSplitButtons } from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 */

/**
 * Deletes a `.nom` entity by stable ID and updates open tabs across both panes without disturbing
 * unrelated sibling `.txt`, binary, or invalid-`.nom` panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Stable entity ID to delete.
 * @returns {Promise<void>}
 */
export async function deleteEntityById(runtime, controllers, targetId) {
    const { state, transport } = runtime;
    if (!targetId) {
        return;
    }
    controllers.save.clearAutoSaveTimer("all");
    await controllers.save.waitForInFlightSave();
    try {
        state.stats = await transport.deleteEntity(targetId);
        controllers.save.refreshStatsBar();
        const deletedDoc = runtime.documentStore?.findByEntityId(targetId) ?? null;
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            if (pane.activeDetail?.file.entity.id === targetId || pane.document === deletedDoc) {
                controllers.renderer.disposeActiveDisplayView(pane.paneId);
                detachPaneFromDocument(runtime, pane);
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
        deletedDoc?.close();
        const removed = removeEntityFromWorkspace(state.workspace, targetId);
        commitCatalogDeltaUi(runtime, controllers, applyEntityDeletedCatalogDelta(state, targetId));
        if (removed.collapsedSplit) {
            collapseSplitInShell(runtime, controllers, removed.promotedRightToLeft);
            if (
                !removed.promotedRightToLeft &&
                (removed.touchedPanes.includes("left") || isPaneRuntimeEmpty(runtime.panes.left))
            ) {
                await loadActiveTabFromBackend(runtime, controllers, "left", false);
            }
        } else {
            for (const pane of runtime.getVisiblePanes()) {
                if (removed.touchedPanes.includes(pane.paneId) || isPaneRuntimeEmpty(pane)) {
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
 * Switches the active workspace tab in `paneId` after flushing unsaved changes and focuses that pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @param {string} tabId Target tab identifier.
 * @returns {Promise<void>}
 */
export async function handleActivateTab(runtime, controllers, paneId, tabId) {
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
export async function handleCloseOtherTabs(runtime, controllers, paneId, keepTabId) {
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
 * Closes a tab in `paneId`, flushing edits first when closing the active tab and collapsing empty split panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Owning pane ID.
 * @param {string} tabId Tab identifier to close.
 * @returns {Promise<void>}
 */
export async function handleCloseTab(runtime, controllers, paneId, tabId) {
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
 * Navigates back (`-1`) or forward (`1`) within `paneId`'s active tab document history stack.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} delta History offset (`-1` or `1`).
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
export async function handleNavigateHistory(runtime, controllers, delta, paneId) {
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
export function handleNavigateLink(runtime, controllers, targetId, blockId, paneId) {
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
export async function handleNewEmptyTab(runtime, controllers, paneId) {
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
 * Pushes the pane-aware workspace tab lists and callbacks to the App Shell titlebar tab strips.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function pushTabsToShell(runtime, controllers) {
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
            void controllers.navigation.handleMoveTab(moveRequest);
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
export function refreshHistoryButtons(runtime, paneId) {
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
 * Maps one pane's internal workspace tab records into Shell Titlebar tab descriptors.
 * @param {Array<WorkspaceTab>} tabs Ordered pane tabs.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {Array<ShellTabDescriptor>}
 */
function buildShellTabDescriptors(tabs, entityLookup) {
    return tabs.map((tab) => {
        const summary = tab.entityId ? (entityLookup.get(tab.entityId) ?? null) : null;
        const vaultFileLabel = tab.vaultFilePath
            ? splitFileNameStemExtension(extractVaultFileName(tab.vaultFilePath)).displayName ||
              tab.vaultFilePath
            : null;
        const title = summary
            ? summary.titlePlain || summary.id
            : (vaultFileLabel ?? tab.entityId ?? "New tab");
        return {
            id: tab.id,
            title,
            tooltip: summary ? summary.relativePath : (tab.vaultFilePath ?? title),
        };
    });
}
