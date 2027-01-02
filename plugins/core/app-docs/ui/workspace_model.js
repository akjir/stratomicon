// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free multi-window document view state (one active document or vault file plus
 * back/forward history per `app-base` tiled window) and hierarchical vault file tree re-exports.
 */

import {
    allocateUntitledEntityPath,
    buildVaultFileTree,
    collectAncestorFolders,
    collectFolderPaths,
    hasAnyExpandedFolder,
    parentFolderPath,
    pruneExpandedFoldersForTree,
    remapExpandedFoldersForRename,
} from "./file_tree_model.js";
import { normalizeVaultRelativePath, rewriteFolderPrefix } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_types.js").AppBaseExplorerController} AppBaseExplorerController
 * @typedef {import("./workspace_types.js").AppBaseExternalConflict} AppBaseExternalConflict
 * @typedef {import("./workspace_types.js").AppBaseInlineController} AppBaseInlineController
 * @typedef {import("./workspace_types.js").AppBaseInlineTarget} AppBaseInlineTarget
 * @typedef {import("./workspace_types.js").AppBaseNavigationController} AppBaseNavigationController
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseReactiveController} AppBaseReactiveController
 * @typedef {import("./workspace_types.js").AppBaseRendererController} AppBaseRendererController
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseSaveController} AppBaseSaveController
 * @typedef {import("./workspace_types.js").AppBaseState} AppBaseState
 * @typedef {import("./workspace_types.js").VaultTreeFileEntry} VaultTreeFileEntry
 * @typedef {import("./workspace_types.js").VaultTreeFolder} VaultTreeFolder
 * @typedef {import("./workspace_types.js").VaultTreeRoot} VaultTreeRoot
 * @typedef {import("./workspace_types.js").VaultTreeVaultFile} VaultTreeVaultFile
 * @typedef {import("./workspace_types.js").WorkspaceWindowState} WorkspaceWindowState
 * @typedef {import("./workspace_types.js").WorkspaceWindowView} WorkspaceWindowView
 */

export {
    allocateUntitledEntityPath,
    buildVaultFileTree,
    collectAncestorFolders,
    collectFolderPaths,
    hasAnyExpandedFolder,
    parentFolderPath,
    pruneExpandedFoldersForTree,
    remapExpandedFoldersForRename,
};

/**
 * Returns true when `view` can step backward in its per-window document navigation history.
 * @param {WorkspaceWindowView | null} view Window view state.
 * @returns {boolean}
 */
export function canNavigateBack(view) {
    return view !== null && Number.isInteger(view.historyIndex) && view.historyIndex > 0;
}

/**
 * Returns true when `view` can step forward in its per-window document navigation history.
 * @param {WorkspaceWindowView | null} view Window view state.
 * @returns {boolean}
 */
export function canNavigateForward(view) {
    return (
        view !== null &&
        Number.isInteger(view.historyIndex) &&
        view.historyIndex >= 0 &&
        view.historyIndex < view.history.length - 1
    );
}

/**
 * Creates a fresh empty per-window document view record.
 * @returns {WorkspaceWindowView}
 */
export function createEmptyWindowView() {
    return {
        editMode: false,
        entityId: null,
        highlightedBlockId: null,
        history: [],
        historyIndex: -1,
        rawMode: false,
        scrollTop: 0,
        vaultFilePath: null,
    };
}

/**
 * Initializes multi-window `app-base` workspace state, optionally seeding `initialPaneId`.
 * @param {string | null} [initialPaneId] Optional initial window ID.
 * @returns {WorkspaceWindowState}
 */
export function createWorkspaceState(initialPaneId = null) {
    /** @type {WorkspaceWindowState} */
    const workspace = {
        focusedPaneId: null,
        panes: Object.create(null),
    };
    if (typeof initialPaneId === "string" && initialPaneId.length > 0) {
        ensureWindowPane(workspace, initialPaneId);
    }
    return workspace;
}

/**
 * Ensures `paneId` exists in `workspace.panes` with a valid `WorkspaceWindowView`.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} paneId Target window ID.
 * @returns {WorkspaceWindowView}
 */
export function ensureWindowPane(workspace, paneId) {
    let view = Object.hasOwn(workspace.panes, paneId) ? workspace.panes[paneId] : null;
    if (view === null) {
        view = createEmptyWindowView();
        workspace.panes[paneId] = view;
    }
    if (
        workspace.focusedPaneId === null ||
        !Object.hasOwn(workspace.panes, workspace.focusedPaneId)
    ) {
        workspace.focusedPaneId = paneId;
    }
    return view;
}

/**
 * Returns the active document view in `paneId` (defaulting to `workspace.focusedPaneId`), or `null`.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string | null} [paneId] Optional target window ID.
 * @returns {WorkspaceWindowView | null}
 */
export function getActiveWindowView(workspace, paneId = null) {
    const resolvedPaneId = resolveReadablePaneId(workspace, paneId);
    if (resolvedPaneId === null) {
        return null;
    }
    return workspace.panes[resolvedPaneId] ?? null;
}

/**
 * Steps backward (`-1`) or forward (`1`) through `paneId`'s document navigation history.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {number} delta History offset (`-1` or `1`).
 * @param {string | null} [paneId] Optional target window ID.
 * @returns {string | null}
 */
export function navigateWindowHistory(workspace, delta, paneId = null) {
    const view = getActiveWindowView(workspace, paneId);
    if (view === null || !Number.isInteger(delta) || delta === 0) {
        return null;
    }
    const nextIndex = view.historyIndex + delta;
    if (nextIndex < 0 || nextIndex >= view.history.length) {
        return null;
    }
    view.historyIndex = nextIndex;
    view.entityId = view.history[nextIndex];
    view.vaultFilePath = null;
    view.highlightedBlockId = null;
    view.scrollTop = 0;
    return view.entityId;
}

/**
 * Opens a `.nom` entity inside the target window, pushing onto its per-window history stack.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} entityId Stable entity identifier.
 * @param {{ blockId?: string | null, paneId?: string | null }} [options] Target window and block options.
 * @returns {{ opened: boolean, paneId: string | null, view: WorkspaceWindowView | null }}
 */
export function openEntityInWorkspace(workspace, entityId, options = {}) {
    const blockId = options.blockId ?? null;
    const targetPaneId = resolveWritablePaneId(workspace, options.paneId ?? null);
    if (targetPaneId === null) {
        return { opened: false, paneId: null, view: null };
    }

    const view = ensureWindowPane(workspace, targetPaneId);
    workspace.focusedPaneId = targetPaneId;

    if (view.entityId === entityId && view.vaultFilePath === null) {
        view.highlightedBlockId = blockId;
        return { opened: true, paneId: targetPaneId, view };
    }

    const truncatedHistory =
        view.historyIndex >= 0 ? view.history.slice(0, view.historyIndex + 1) : [];
    truncatedHistory.push(entityId);

    view.entityId = entityId;
    view.vaultFilePath = null;
    view.highlightedBlockId = blockId;
    view.history = truncatedHistory;
    view.historyIndex = truncatedHistory.length - 1;
    view.scrollTop = 0;
    return { opened: true, paneId: targetPaneId, view };
}

/**
 * Opens a non-`.nom` or invalid-`.nom` vault file inside the target window.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} relativePath Normalized relative vault file path.
 * @param {{ paneId?: string | null }} [options] Target window options.
 * @returns {{ opened: boolean, paneId: string | null, view: WorkspaceWindowView | null }}
 */
export function openVaultFileInWorkspace(workspace, relativePath, options = {}) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    const targetPaneId = resolveWritablePaneId(workspace, options.paneId ?? null);
    if (normalizedPath.length === 0 || targetPaneId === null) {
        return { opened: false, paneId: targetPaneId, view: null };
    }

    const view = ensureWindowPane(workspace, targetPaneId);
    workspace.focusedPaneId = targetPaneId;
    if (view.vaultFilePath !== normalizedPath || view.entityId !== null) {
        view.scrollTop = 0;
    }
    view.entityId = null;
    view.highlightedBlockId = null;
    view.vaultFilePath = normalizedPath;
    return { opened: true, paneId: targetPaneId, view };
}

/**
 * Purges a deleted entity ID from all open windows and history stacks, clearing any window
 * actively viewing `entityId` to empty state while reporting active vs history-only changes.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} entityId Deleted entity ID.
 * @returns {{ activeChangedPanes: Array<string>, activeEntityChanged: boolean, activeView: WorkspaceWindowView | null, touchedPanes: Array<string> }}
 */
export function removeEntityFromWorkspace(workspace, entityId) {
    const previousActiveEntityId = getActiveWindowView(workspace)?.entityId ?? null;
    /** @type {Array<string>} */
    const activeChangedPanes = [];
    /** @type {Array<string>} */
    const touchedPanes = [];

    for (const [paneId, view] of Object.entries(workspace.panes)) {
        const hadHistoryEntry = view.history.includes(entityId);
        if (view.entityId === entityId) {
            workspace.panes[paneId] = createEmptyWindowView();
            activeChangedPanes.push(paneId);
            touchedPanes.push(paneId);
            continue;
        }
        if (hadHistoryEntry) {
            scrubHistoryForDeletedEntity(view, entityId);
            touchedPanes.push(paneId);
        }
    }

    const activeView = getActiveWindowView(workspace);
    return {
        activeChangedPanes,
        activeEntityChanged: (activeView?.entityId ?? null) !== previousActiveEntityId,
        activeView,
        touchedPanes,
    };
}

/**
 * Clears any open window actively displaying a deleted non-`.nom` or invalid-`.nom` vault file.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} relativePath Deleted vault-relative file path.
 * @returns {{ activeView: WorkspaceWindowView | null, removedAny: boolean, touchedPanes: Array<string> }}
 */
export function removeVaultFileFromWorkspace(workspace, relativePath) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    if (normalizedPath.length === 0) {
        return {
            activeView: getActiveWindowView(workspace),
            removedAny: false,
            touchedPanes: [],
        };
    }

    /** @type {Array<string>} */
    const touchedPanes = [];
    for (const [paneId, view] of Object.entries(workspace.panes)) {
        if (normalizeVaultRelativePath(view.vaultFilePath) === normalizedPath) {
            workspace.panes[paneId] = createEmptyWindowView();
            touchedPanes.push(paneId);
        }
    }

    return {
        activeView: getActiveWindowView(workspace),
        removedAny: touchedPanes.length > 0,
        touchedPanes,
    };
}

/**
 * Removes `paneId` from `workspace.panes` when its Tile Window closes and updates `focusedPaneId`.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} paneId Closed window ID.
 */
export function removeWindowPane(workspace, paneId) {
    if (Object.hasOwn(workspace.panes, paneId)) {
        delete workspace.panes[paneId];
    }
    if (workspace.focusedPaneId === paneId) {
        const remainingIds = Object.keys(workspace.panes);
        workspace.focusedPaneId = remainingIds.length > 0 ? remainingIds[0] : null;
    }
}

/**
 * Updates `paneId`'s persisted editing mode (`false` for Display, `true` for Edit).
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {boolean} editMode Target editing flag.
 * @param {string | null} [paneId] Optional target window ID.
 */
export function setActiveViewEditMode(workspace, editMode, paneId = null) {
    if (typeof editMode !== "boolean") {
        return;
    }
    const view = getActiveWindowView(workspace, paneId);
    if (view !== null) {
        view.editMode = editMode;
    }
}

/**
 * Updates `paneId`'s persisted raw source mode (`false` for rendered view, `true` for Raw `.nom`).
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {boolean} rawMode Target raw source flag.
 * @param {string | null} [paneId] Optional target window ID.
 */
export function setActiveViewRawMode(workspace, rawMode, paneId = null) {
    if (typeof rawMode !== "boolean") {
        return;
    }
    const view = getActiveWindowView(workspace, paneId);
    if (view !== null) {
        view.rawMode = rawMode;
    }
}

/**
 * Sets `workspace.focusedPaneId` when `paneId` exists in `workspace.panes`.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} paneId Target window ID.
 * @returns {boolean}
 */
export function setFocusedPane(workspace, paneId) {
    if (typeof paneId !== "string" || !Object.hasOwn(workspace.panes, paneId)) {
        return false;
    }
    workspace.focusedPaneId = paneId;
    return true;
}

/**
 * Rewrites `vaultFilePath` across all open windows nested under `oldFolderPath`.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @returns {boolean}
 */
export function updateFolderPrefixInWorkspace(workspace, oldFolderPath, newFolderPath) {
    const normalizedOld = normalizeVaultRelativePath(oldFolderPath);
    const normalizedNew = normalizeVaultRelativePath(newFolderPath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    let updated = false;
    for (const view of Object.values(workspace.panes)) {
        if (typeof view.vaultFilePath !== "string" || view.vaultFilePath.length === 0) {
            continue;
        }
        const rewritten = rewriteFolderPrefix(view.vaultFilePath, normalizedOld, normalizedNew);
        if (rewritten !== null) {
            view.vaultFilePath = rewritten;
            updated = true;
        }
    }
    return updated;
}

/**
 * Rewrites `vaultFilePath` across all open windows matching `oldRelativePath`.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string} oldRelativePath Previous normalized relative path.
 * @param {string} newRelativePath Updated normalized relative path.
 * @returns {boolean}
 */
export function updateVaultFilePathInWorkspace(workspace, oldRelativePath, newRelativePath) {
    const normalizedOld = normalizeVaultRelativePath(oldRelativePath);
    const normalizedNew = normalizeVaultRelativePath(newRelativePath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0 || normalizedOld === normalizedNew) {
        return false;
    }
    let updated = false;
    for (const view of Object.values(workspace.panes)) {
        if (view.vaultFilePath === normalizedOld) {
            view.vaultFilePath = normalizedNew;
            updated = true;
        }
    }
    return updated;
}

/**
 * Resolves a readable window ID from an explicit candidate, `focusedPaneId`, or first registered window.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string | null} paneId Candidate window ID.
 * @returns {string | null}
 */
function resolveReadablePaneId(workspace, paneId) {
    if (typeof paneId === "string" && Object.hasOwn(workspace.panes, paneId)) {
        return paneId;
    }
    if (
        typeof workspace.focusedPaneId === "string" &&
        Object.hasOwn(workspace.panes, workspace.focusedPaneId)
    ) {
        return workspace.focusedPaneId;
    }
    const keys = Object.keys(workspace.panes);
    return keys.length > 0 ? keys[0] : null;
}

/**
 * Resolves a writable window ID, preserving an explicit non-empty `paneId` even if not yet initialized.
 * @param {WorkspaceWindowState} workspace Multi-window workspace state.
 * @param {string | null} paneId Candidate window ID.
 * @returns {string | null}
 */
function resolveWritablePaneId(workspace, paneId) {
    if (typeof paneId === "string" && paneId.length > 0) {
        return paneId;
    }
    return resolveReadablePaneId(workspace, null);
}

/**
 * Removes all occurrences of `deletedEntityId` from one window's history while keeping `historyIndex` valid.
 * @param {WorkspaceWindowView} view Target window view state.
 * @param {string} deletedEntityId Deleted entity identifier.
 */
function scrubHistoryForDeletedEntity(view, deletedEntityId) {
    const nextHistory = [];
    let nextIndex = -1;

    for (let index = 0; index < view.history.length; index += 1) {
        const entry = view.history[index];
        if (entry === deletedEntityId) {
            continue;
        }
        if (nextHistory.length > 0 && nextHistory[nextHistory.length - 1] === entry) {
            if (index <= view.historyIndex) {
                nextIndex = nextHistory.length - 1;
            }
            continue;
        }
        nextHistory.push(entry);
        if (index <= view.historyIndex) {
            nextIndex = nextHistory.length - 1;
        }
    }

    view.history = nextHistory;
    view.historyIndex = nextHistory.length === 0 ? -1 : Math.max(0, nextIndex);
}
