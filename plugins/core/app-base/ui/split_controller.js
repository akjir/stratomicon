// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vertical split creation, cross-pane tab movement, split collapse, and right-to-left pane
 * promotion (preserving conflict banner text/controls and raw-text autosave timers) for `app-base`.
 */

import { attachPaneToDocument } from "./document_pane_sync.js";
import { clearEmptyTabWorkspaceState, loadActiveTabFromBackend } from "./pane_loader.js";
import {
    closeSplitPane,
    findTabLocation,
    moveTabBetweenPanes,
    splitPaneWithTab,
} from "./workspace_model.js";
import {
    resetPaneRuntimeState,
    syncPaneHeaderSplitButtons,
    transferPaneRuntimeState,
} from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseTransferredPaneState} AppBaseTransferredPaneState
 */

/**
 * Collapses the App Shell split after the tab model unsplit, optionally promoting right pane state into left.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} promotedRightToLeft Whether right pane tabs promoted into left pane.
 */
export function collapseSplitInShell(runtime, controllers, promotedRightToLeft) {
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
    controllers.navigation.pushTabsToShell();
}

/**
 * Closes an entire split pane (`"left"` or `"right"`) after checking dirty state, promoting right -> left if needed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Pane slot to close.
 * @returns {Promise<void>}
 */
export async function handleCloseSplitPane(runtime, controllers, paneId) {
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
 * Handles within-pane tab reordering and cross-pane tab moves (including opening or collapsing vertical splits).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ShellTabMoveRequest} moveRequest Tab move descriptor from the Shell or context menu.
 * @returns {Promise<void>}
 */
export async function handleMoveTab(runtime, controllers, moveRequest) {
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
            controllers.navigation.pushTabsToShell();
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
            controllers.navigation.refreshHistoryButtons("left");
            controllers.navigation.pushTabsToShell();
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
 * Splits the workspace vertically by duplicating `sourceTabId` (or the active tab of `sourcePaneId`) into the opposite pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [sourcePaneId] Pane owning the tab to duplicate.
 * @param {string | null} [sourceTabId] Optional explicit tab ID to duplicate.
 * @returns {Promise<void>}
 */
export async function handleSplitPane(runtime, controllers, sourcePaneId, sourceTabId = null) {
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
 * Renders the primary left pane immediately after right-to-left split promotion, restoring
 * transferred raw buffers, rescheduling dirty raw-text autosave, and syncing conflict banners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBaseTransferredPaneState} transferred Transferred unsaved buffers and conflict metadata.
 */
export function renderPromotedLeftPane(runtime, controllers, transferred) {
    const leftPane = runtime.panes.left;
    if (leftPane.document !== null) {
        attachPaneToDocument(runtime, controllers, leftPane, leftPane.document);
    }
    if (leftPane.activeVaultFile !== null) {
        controllers.renderer.renderActiveVaultFilePane("left");
        if (
            transferred.preservedRawTextFileContent !== null &&
            leftPane.rawTextEditor?.textarea
        ) {
            leftPane.rawTextEditor.textarea.value = transferred.preservedRawTextFileContent;
        }
        if (
            (transferred.preservedRawTextDirty || leftPane.rawTextEditor?.isDirty()) &&
            (leftPane.document === null || leftPane.document.canAutoSave())
        ) {
            controllers.save.scheduleAutoSave("left");
        }
    } else if (leftPane.activeDetail !== null || leftPane.activeInvalidNom !== null) {
        if (transferred.preservedRawText !== null && leftPane.viewport?.rawNomEditor) {
            leftPane.viewport.rawNomEditor.value = transferred.preservedRawText;
        }
        controllers.renderer.renderActiveWorkspace("left", {
            syncRawText: transferred.preservedRawText === null,
        });
    } else {
        clearEmptyTabWorkspaceState(runtime, controllers, "left");
    }

    if (leftPane.externalChangeConflict !== null) {
        const bannerMessage =
            transferred.preservedExternalChangeMessage ??
            leftPane.externalChangeConflict.message ??
            "This file changed outside the editor. Unsaved local edits are preserved.";
        controllers.reactive.showExternalChangeBanner(
            "left",
            bannerMessage,
            leftPane.externalChangeConflict
        );
    }

    syncPaneHeaderSplitButtons(runtime);
    controllers.explorer.syncRightPanelViews();
    controllers.explorer.renderFileTree();
    controllers.navigation.pushTabsToShell();
}
