// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window navigation history, interlink routing, entity deletion cleanup, tiled window
 * spawning/splitting, and Window Shell title, subtitle, icon, and dirty synchronization for `app-docs`.
 */

import { evictRemoteEntityBlocksCache, logDocsDiagnostic } from "./app_docs_runtime.js";
import { applyEntityDeletedCatalogDelta, commitCatalogDeltaUi } from "./catalog_store.js";
import { detachPaneFromDocument } from "./document_pane_sync.js";
import {
    loadActiveViewFromBackend,
    openEntityById,
    openVaultFileByPath,
} from "./pane_loader.js";
import {
    extractVaultFileName,
    formatErrorMessage,
    splitFileNameStemExtension,
} from "./workspace_helpers.js";
import {
    canNavigateBack,
    canNavigateForward,
    getActiveWindowView,
    navigateWindowHistory,
    removeEntityFromWorkspace,
} from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").WorkspaceWindowView} WorkspaceWindowView
 */

/**
 * Deletes a `.nom` entity by stable ID and clears any mounted window viewing it without
 * disturbing unrelated sibling `.nom`, `.txt`, binary, or invalid-`.nom` windows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Stable entity ID to delete.
 * @param {{ confirm?: boolean, onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] Optional confirmation and toast overrides.
 * @returns {Promise<boolean>}
 */
export async function deleteEntityById(runtime, controllers, targetId, options = {}) {
    const { shell, state, transport } = runtime;
    if (!targetId) {
        return false;
    }
    const capturedGeneration = state.vaultGeneration;
    if (options.confirm && typeof shell.showConfirm === "function") {
        const summary = state.entityLookup.get(targetId) ?? null;
        const label = summary?.titlePlain || targetId;
        const confirmed = await shell.showConfirm({
            body: `Permanently delete "${label}" from the vault?`,
            confirmDanger: true,
            confirmLabel: "Delete",
            title: "Delete document",
        });
        if (!confirmed) {
            return false;
        }
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
                action: "delete_entity",
                entityId: targetId,
            });
            return false;
        }
    }
    const preDeleteDoc = runtime.documentStore?.findByEntityId(targetId) ?? null;
    for (const pane of runtime.getVisiblePanes()) {
        if (
            pane.activeDetail?.file.entity.id === targetId ||
            (preDeleteDoc !== null && pane.document === preDeleteDoc)
        ) {
            controllers.save.clearAutoSaveTimer(pane.paneId);
            controllers.save.clearRawValidationTimer(pane.paneId);
        }
    }
    await controllers.save.waitForInFlightSave();
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        return false;
    }
    try {
        await transport.deleteEntity(targetId);
        evictRemoteEntityBlocksCache(runtime, targetId);
        controllers.hoverPreview?.invalidateEntity?.(targetId, { closeIfShowing: true });
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        const deletedDoc = runtime.documentStore?.findByEntityId(targetId) ?? null;
        /** @type {Set<string>} */
        const clearedPaneIds = new Set();
        for (const pane of runtime.getVisiblePanes()) {
            const isViewingDeleted =
                pane.activeDetail?.file.entity.id === targetId ||
                (deletedDoc !== null && pane.document === deletedDoc);
            if (!isViewingDeleted) {
                continue;
            }
            clearedPaneIds.add(pane.paneId);
            controllers.save.clearAutoSaveTimer(pane.paneId);
            controllers.save.clearRawValidationTimer(pane.paneId);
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
            if (pane.viewport) {
                pane.viewport.deleteConfirmGroup.hidden = true;
                pane.viewport.workspaceActions.hidden = true;
                if (pane.viewport.docMorePopover) {
                    pane.viewport.docMorePopover.hidden = true;
                }
                pane.viewport.docMoreButton?.setAttribute("aria-expanded", "false");
            }
        }
        deletedDoc?.close();
        const removed = removeEntityFromWorkspace(state.workspace, targetId);
        commitCatalogDeltaUi(runtime, controllers, applyEntityDeletedCatalogDelta(state, targetId), {
            skipShellMetaSync: true,
        });
        const activeChangedSet = new Set([...removed.activeChangedPanes, ...clearedPaneIds]);
        for (const pane of runtime.getVisiblePanes()) {
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return false;
            }
            if (!runtime.windows.has(pane.paneId)) {
                continue;
            }
            if (activeChangedSet.has(pane.paneId)) {
                await loadActiveViewFromBackend(runtime, controllers, pane.paneId, false);
            } else {
                refreshHistoryButtons(runtime, pane.paneId);
            }
        }
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return false;
        }
        if (!options.suppressNotice) {
            controllers.save.setNotice(`Deleted ${targetId}.`, "info");
        }
        runtime.markSessionStateDirty();
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            const errorMessage = formatErrorMessage(error);
            options.onErrorMessage?.(errorMessage);
            if (!options.suppressNotice) {
                controllers.save.setNotice(errorMessage, "error");
            }
        }
        return false;
    }
}

/**
 * Navigates back (`-1`) or forward (`1`) within `paneId`'s document history stack.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} delta History offset (`-1` or `1`).
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleNavigateHistory(runtime, controllers, delta, paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const targetPaneId = pane.paneId;
    const capturedGeneration = runtime.state.vaultGeneration;
    if (!(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    if (
        runtime.disposed ||
        runtime.state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(targetPaneId)
    ) {
        return;
    }
    const targetEntityId = navigateWindowHistory(runtime.state.workspace, delta, targetPaneId);
    if (targetEntityId !== null) {
        await loadActiveViewFromBackend(runtime, controllers, targetPaneId, false);
        if (
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration ||
            !runtime.windows.has(targetPaneId)
        ) {
            return;
        }
        runtime.markSessionStateDirty();
    }
}

/**
 * Follows an interlink to `targetId` (and optional `blockId`) inside `paneId` or a new tiled window.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Target document ID.
 * @param {string | null} blockId Optional target block ID.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @param {boolean} [inNewWindow] Whether to open the linked entity in a newly spawned tiled window.
 */
export function handleNavigateLink(
    runtime,
    controllers,
    targetId,
    blockId,
    paneId,
    inNewWindow = false
) {
    controllers.hoverPreview?.close?.();
    if (!runtime.state.entityLookup.has(targetId)) {
        controllers.save.setNotice(`Unresolved interlink target: ${targetId}.`, "error");
        return;
    }
    void openEntityById(runtime, controllers, targetId, blockId, {
        inNewWindow: Boolean(inNewWindow),
        paneId,
    });
}

/**
 * Spawns a fresh empty tiled `app-docs:documents` window alongside `sourcePaneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [sourcePaneId] Reference window ID.
 */
export function handleNewEmptyWindow(runtime, controllers, sourcePaneId = null) {
    const sourcePane = runtime.getPane(sourcePaneId);
    const spawnedId = runtime.shell.spawnWindow("app-docs:documents", {
        placement: "auto",
        targetWindowId: sourcePane?.paneId,
    });
    if (spawnedId === null) {
        controllers.save.setNotice("Could not open new window.", "error");
        return;
    }
    runtime.markSessionStateDirty();
}

/**
 * Spawns a tiled `app-docs:documents` window next to `sourcePaneId` seeded with a duplicate
 * of `sourcePaneId`'s active document or vault file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [sourcePaneId] Source window ID.
 * @param {"bottom" | "right"} [placement] Tile split direction relative to `sourcePaneId`.
 */
export function handleSplitPane(runtime, controllers, sourcePaneId = null, placement = "right") {
    const { shell, state } = runtime;
    const sourcePane = runtime.getPane(sourcePaneId);
    if (sourcePane === null) {
        return;
    }
    const sourceView = getActiveWindowView(state.workspace, sourcePane.paneId);
    const launchParams =
        sourceView !== null
            ? {
                  editMode: Boolean(sourceView.editMode),
                  entityId: sourceView.entityId,
                  highlightedBlockId: sourceView.highlightedBlockId,
                  rawMode: Boolean(sourceView.rawMode),
                  vaultFilePath: sourceView.vaultFilePath,
              }
            : null;
    const spawnedId = shell.spawnWindow("app-docs:documents", {
        launchParams,
        placement,
        targetWindowId: sourcePane.paneId,
    });
    if (spawnedId === null) {
        controllers.save.setNotice("Could not open split window.", "error");
        return;
    }
    runtime.markSessionStateDirty();
}

/**
 * Spawns a new tiled `app-docs:documents` window seeded with `entityId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} entityId Stable entity identifier.
 * @param {"auto" | "bottom" | "right"} [placement] Tile placement strategy.
 * @param {string} [sourcePaneId] Reference window ID.
 * @param {string | null} [blockId] Optional deep-linked block ID to highlight.
 * @param {boolean} [announceBlock] Whether to announce deep-linked block navigation.
 */
export function openEntityInNewWindow(
    runtime,
    controllers,
    entityId,
    placement = "auto",
    sourcePaneId,
    blockId = null,
    announceBlock = false
) {
    const sourcePane = runtime.getPane(sourcePaneId);
    const launchParams = {
        announceBlock: Boolean(announceBlock),
        editMode: false,
        entityId,
        highlightedBlockId: blockId ?? null,
        rawMode: false,
        vaultFilePath: null,
    };
    const spawnedId = runtime.shell.spawnWindow("app-docs:documents", {
        launchParams,
        placement,
        targetWindowId: sourcePane?.paneId,
    });
    if (spawnedId === null) {
        controllers.save.setNotice("Could not open new window.", "error");
        return;
    }
    runtime.markSessionStateDirty();
}

/**
 * Opens a vault file in a newly spawned tiled `app-docs:documents` window (or externally when configured).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {"auto" | "bottom" | "right"} [placement] Tile placement strategy.
 * @param {string} [sourcePaneId] Reference window ID.
 * @returns {Promise<void>}
 */
export function openVaultFileInNewWindow(
    runtime,
    controllers,
    relativePath,
    placement = "auto",
    sourcePaneId
) {
    return openVaultFileByPath(runtime, controllers, relativePath, {
        inNewWindow: true,
        paneId: sourcePaneId,
        placement,
    });
}

/**
 * Updates disabled states on `paneId`'s viewport back and forward history navigation buttons.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function refreshHistoryButtons(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane?.viewport;
    if (!pane || !viewport) {
        return;
    }
    const activeView = getActiveWindowView(runtime.state.workspace, pane.paneId);
    viewport.historyBackButton.disabled = !canNavigateBack(activeView);
    viewport.historyForwardButton.disabled = !canNavigateForward(activeView);
}

/**
 * Promotes window-level navigation and utility actions (`Back`, `Forward`, `Bookmark`, `Split right`,
 * and `More`) into `pane.windowShell.setHeaderActions` when supported, keeping the in-viewport
 * fallback bar intact for standalone harnesses without a `WindowShell`.
 * @param {AppBasePaneRuntime} pane Mounted window runtime.
 */
export function syncWindowShellHeaderActions(pane) {
    const viewport = pane?.viewport;
    if (!pane || !viewport) {
        return;
    }
    const supportsHeaderActions = typeof pane.windowShell?.setHeaderActions === "function";
    if (!supportsHeaderActions) {
        if (viewport.historyGroup) {
            viewport.historyGroup.hidden = false;
        }
        if (viewport.viewHeaderPaneActions) {
            viewport.viewHeaderPaneActions.hidden = false;
        }
        viewport.viewHeader?.classList?.remove("view-header-promoted");
        return;
    }
    if (!pane.headerActionsPromoted) {
        const promotedButtons = [
            viewport.historyBackButton,
            viewport.historyForwardButton,
            viewport.bookmarkToggleButton,
            viewport.splitViewportButton,
            viewport.docMoreButton,
        ].filter(Boolean);
        pane.windowShell.setHeaderActions(promotedButtons);
        pane.headerActionsPromoted = true;
    }
    if (viewport.historyGroup) {
        viewport.historyGroup.hidden = true;
    }
    if (viewport.viewHeaderPaneActions) {
        viewport.viewHeaderPaneActions.hidden = true;
    }
    viewport.viewHeader?.classList?.add("view-header-promoted");
}

/**
 * Synchronizes each mounted window's `WindowShell` title and dirty indicator with memoization.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Optional single window ID to update (defaults to all mounted windows).
 */
export function syncWindowShellMeta(runtime, controllers, paneId = null) {
    const targetPanes =
        paneId === null || paneId === undefined
            ? runtime.getMountedPanes()
            : typeof paneId === "string" && paneId.length > 0 && runtime.windows.has(paneId)
              ? [runtime.windows.get(paneId)]
              : [];
    for (const pane of targetPanes) {
        if (pane) {
            updateOneWindowShellMeta(runtime, controllers, pane);
        }
    }
}

/**
 * Resolves the Window Shell icon token for one `app-docs` window view.
 * @param {WorkspaceWindowView | null} view Window view state.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {string}
 */
function resolveWindowShellIcon(view, entityLookup) {
    if (view?.entityId) {
        const summary = entityLookup.get(view.entityId) ?? null;
        return summary?.directive === "template" ? "template" : "documents";
    }
    if (view?.vaultFilePath) {
        return view.vaultFilePath.toLowerCase().endsWith(".nom") ? "documents" : "file-text";
    }
    return "documents";
}

/**
 * Resolves the vault-relative Window Shell subtitle for one `app-docs` window view.
 * @param {WorkspaceWindowView | null} view Window view state.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {string}
 */
function resolveWindowShellSubtitle(view, entityLookup) {
    if (view?.entityId) {
        const summary = entityLookup.get(view.entityId) ?? null;
        return summary?.relativePath ?? "";
    }
    if (view?.vaultFilePath) {
        return view.vaultFilePath;
    }
    return "";
}

/**
 * Resolves the human-readable Window Shell header title for one `app-docs` window view.
 * @param {WorkspaceWindowView | null} view Window view state.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {string}
 */
function resolveWindowShellTitle(view, entityLookup) {
    if (view === null) {
        return "Documents";
    }
    if (view.entityId) {
        const summary = entityLookup.get(view.entityId) ?? null;
        return summary ? summary.titlePlain || summary.id : view.entityId;
    }
    if (view.vaultFilePath) {
        return (
            splitFileNameStemExtension(extractVaultFileName(view.vaultFilePath)).displayName ||
            view.vaultFilePath
        );
    }
    return "Documents";
}

/**
 * Synchronizes `pane.windowShell` title, subtitle, icon, and dirty dot when changed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function updateOneWindowShellMeta(runtime, controllers, pane) {
    syncWindowShellHeaderActions(pane);
    if (!pane.windowShell) {
        return;
    }
    const paneId = pane.paneId;
    const view = runtime.state.workspace.panes[paneId] ?? null;
    const nextTitle = resolveWindowShellTitle(view, runtime.state.entityLookup);
    if (pane.lastShellTitle !== nextTitle) {
        pane.lastShellTitle = nextTitle;
        pane.windowShell.setTitle(nextTitle);
    }
    const nextSubtitle = resolveWindowShellSubtitle(view, runtime.state.entityLookup);
    if (pane.lastShellSubtitle !== nextSubtitle) {
        pane.lastShellSubtitle = nextSubtitle;
        pane.windowShell.setSubtitle?.(nextSubtitle);
    }
    syncPathChipRedundancy(pane, nextSubtitle);
    const nextIcon = resolveWindowShellIcon(view, runtime.state.entityLookup);
    if (pane.lastShellIcon !== nextIcon) {
        pane.lastShellIcon = nextIcon;
        pane.windowShell.setIcon?.(nextIcon);
    }
    const isDirty = Boolean(
        pane.document?.isDirty?.() ||
            controllers.save?.isPaneNomDirty(paneId) ||
            (pane.activeVaultFile?.kind === "raw_text" && pane.rawTextEditor?.isDirty())
    );
    if (pane.lastShellDirty !== isDirty) {
        pane.lastShellDirty = isDirty;
        pane.windowShell.setDirty(isDirty);
    }
    const activeEntityId =
        typeof view?.entityId === "string" && view.entityId.length > 0 ? view.entityId : null;
    const nextActiveEntityKey =
        activeEntityId !== null ? `${activeEntityId}\0${nextSubtitle}\0${nextTitle}` : "";
    if (pane.lastReportedActiveEntityKey !== nextActiveEntityKey) {
        pane.lastReportedActiveEntityKey = nextActiveEntityKey;
        runtime.shell.setWindowActiveEntity?.(
            paneId,
            activeEntityId !== null
                ? {
                      entityId: activeEntityId,
                      relativePath: nextSubtitle.length > 0 ? nextSubtitle : null,
                      title: nextTitle.length > 0 ? nextTitle : null,
                  }
                : null
        );
    }
}

/**
 * Demotes the duplicate path chip beneath the Window Shell header whenever `WindowShell.setSubtitle`
 * already displays the exact same vault-relative path, while preserving `docPathButton.textContent`.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {string} subtitle Active Window Shell subtitle string.
 */
function syncPathChipRedundancy(pane, subtitle) {
    const pathButton = pane.viewport?.docPathButton ?? null;
    if (!pathButton) {
        return;
    }
    const hasSubtitleChannel = typeof pane.windowShell?.setSubtitle === "function";
    const activePath =
        pane.activeDetail?.relativePath ?? pane.activeInvalidNom?.relativePath ?? "";
    const redundant =
        hasSubtitleChannel &&
        subtitle.length > 0 &&
        activePath.length > 0 &&
        subtitle === activePath;
    pathButton.hidden = redundant;
    if (pathButton.dataset) {
        pathButton.dataset.demotedBySubtitle = redundant ? "true" : "false";
    }
}
