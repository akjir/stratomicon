// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window tab lifecycle actions, history navigation, interlink routing, entity deletion cleanup,
 * real tile-window splitting, and internal document tab bar + Window Shell header sync for `app-base`.
 */

import { applyEntityDeletedCatalogDelta, commitCatalogDeltaUi } from "./catalog_store.js";
import { buildTabMenuItems } from "./context_menu_items.js";
import { detachPaneFromDocument } from "./document_pane_sync.js";
import { capturePaneScrollTop, loadActiveTabFromBackend, openEntityById } from "./pane_loader.js";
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

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 */

/**
 * Deletes a `.nom` entity by stable ID and updates open tabs across all mounted windows without
 * disturbing unrelated sibling `.txt`, binary, or invalid-`.nom` windows.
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
    const capturedGeneration = state.vaultGeneration;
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
        return;
    }
    try {
        const nextStats = await transport.deleteEntity(targetId);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        state.stats = nextStats;
        controllers.save.refreshStatsBar();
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
                pane.viewport.deleteDocButton.hidden = false;
            }
        }
        deletedDoc?.close();
        const removed = removeEntityFromWorkspace(state.workspace, targetId);
        commitCatalogDeltaUi(runtime, controllers, applyEntityDeletedCatalogDelta(state, targetId));
        const activeChangedSet = new Set([...removed.activeChangedPanes, ...clearedPaneIds]);
        const touchedSet = new Set(removed.touchedPanes);
        for (const pane of runtime.getVisiblePanes()) {
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            if (!runtime.windows.has(pane.paneId)) {
                continue;
            }
            if (activeChangedSet.has(pane.paneId)) {
                await loadActiveTabFromBackend(runtime, controllers, pane.paneId, false);
            } else if (touchedSet.has(pane.paneId)) {
                pushTabsToShell(runtime, controllers, pane.paneId);
            } else {
                refreshHistoryButtons(runtime, pane.paneId);
            }
        }
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        controllers.save.setNotice(`Deleted ${targetId}.`, "info");
        runtime.markSessionStateDirty();
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Switches the active workspace tab in `paneId` after flushing unsaved changes and focuses that window.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} paneId Target window ID.
 * @param {string} tabId Target tab identifier.
 * @returns {Promise<void>}
 */
export async function handleActivateTab(runtime, controllers, paneId, tabId) {
    const { shell, state } = runtime;
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const targetPaneId = pane.paneId;
    const workspacePane = state.workspace.panes[targetPaneId];
    if (!workspacePane) {
        return;
    }
    if (tabId === workspacePane.activeTabId) {
        shell.focusWindow(targetPaneId);
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    if (!(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(targetPaneId)
    ) {
        return;
    }
    capturePaneScrollTop(runtime, targetPaneId);
    if (activateTab(state.workspace, tabId, targetPaneId)) {
        shell.focusWindow(targetPaneId);
        await loadActiveTabFromBackend(runtime, controllers, targetPaneId, false);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            !runtime.windows.has(targetPaneId)
        ) {
            return;
        }
        runtime.markSessionStateDirty();
    }
}

/**
 * Closes every tab in `paneId` except `keepTabId`, saving first when that window's active tab changes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} paneId Target window ID.
 * @param {string} keepTabId Tab identifier to preserve.
 * @returns {Promise<void>}
 */
export async function handleCloseOtherTabs(runtime, controllers, paneId, keepTabId) {
    const { state } = runtime;
    const pane = runtime.getPane(paneId);
    if (pane === null || !state.workspace.panes[pane.paneId]) {
        return;
    }
    const targetPaneId = pane.paneId;
    const capturedGeneration = state.vaultGeneration;
    const switchedActive = keepTabId !== state.workspace.panes[targetPaneId].activeTabId;
    if (switchedActive && !(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(targetPaneId)
    ) {
        return;
    }
    if (!closeOtherTabs(state.workspace, keepTabId, targetPaneId)) {
        return;
    }
    if (switchedActive) {
        await loadActiveTabFromBackend(runtime, controllers, targetPaneId, false);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            !runtime.windows.has(targetPaneId)
        ) {
            return;
        }
    } else {
        pushTabsToShell(runtime, controllers, targetPaneId);
    }
    runtime.markSessionStateDirty();
}

/**
 * Closes a tab in `paneId`, flushing edits first when closing the active tab.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} paneId Owning window ID.
 * @param {string} tabId Tab identifier to close.
 * @returns {Promise<void>}
 */
export async function handleCloseTab(runtime, controllers, paneId, tabId) {
    const { state } = runtime;
    const location = findTabLocation(state.workspace, tabId);
    if (location === null) {
        return;
    }
    const resolvedPaneId =
        typeof paneId === "string" && Object.hasOwn(state.workspace.panes, paneId)
            ? paneId
            : location.paneId;
    if (!runtime.windows.has(resolvedPaneId)) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const isClosingActive = state.workspace.panes[resolvedPaneId]?.activeTabId === tabId;
    if (isClosingActive && !(await controllers.save.ensureActiveChangesSaved(resolvedPaneId))) {
        return;
    }
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(resolvedPaneId)
    ) {
        return;
    }
    const closed = closeTab(state.workspace, tabId, resolvedPaneId);
    if (closed.closedActive) {
        await loadActiveTabFromBackend(runtime, controllers, resolvedPaneId, false);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            !runtime.windows.has(resolvedPaneId)
        ) {
            return;
        }
    } else {
        pushTabsToShell(runtime, controllers, resolvedPaneId);
    }
    runtime.markSessionStateDirty();
}

/**
 * Navigates back (`-1`) or forward (`1`) within `paneId`'s active tab document history stack.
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
    const targetEntityId = navigateTabHistory(runtime.state.workspace, delta, targetPaneId);
    if (targetEntityId !== null) {
        await loadActiveTabFromBackend(runtime, controllers, targetPaneId, false);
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
 * Follows an interlink to `targetId` (and optional `blockId`) inside `paneId` or reports an unresolved notice.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Target document ID.
 * @param {string | null} blockId Optional target block ID.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function handleNavigateLink(runtime, controllers, targetId, blockId, paneId) {
    if (!runtime.state.entityLookup.has(targetId)) {
        controllers.save.setNotice(`Unresolved interlink target: ${targetId}.`, "error");
        return;
    }
    void openEntityById(runtime, controllers, targetId, blockId, { paneId });
}

/**
 * Opens a new empty tab in `paneId` (defaulting to focused window) after saving any active edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleNewEmptyTab(runtime, controllers, paneId) {
    const { shell, state } = runtime;
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    const targetPaneId = pane.paneId;
    const capturedGeneration = state.vaultGeneration;
    if (!(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(targetPaneId)
    ) {
        return;
    }
    const createdTab = openNewEmptyTab(state.workspace, targetPaneId);
    if (createdTab === null) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    shell.focusWindow(targetPaneId);
    await loadActiveTabFromBackend(runtime, controllers, targetPaneId, false);
    if (
        runtime.disposed ||
        state.vaultGeneration !== capturedGeneration ||
        !runtime.windows.has(targetPaneId)
    ) {
        return;
    }
    runtime.markSessionStateDirty();
}

/**
 * Spawns a real tiled `app-base:nom-workspace` window next to `sourcePaneId` seeded with a duplicate
 * of `sourceTabId` (or the active tab of `sourcePaneId`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [sourcePaneId] Source window ID.
 * @param {string | null} [sourceTabId] Optional tab ID to duplicate into the spawned window.
 * @param {"bottom" | "right"} [placement] Tile split direction relative to `sourcePaneId`.
 * @returns {Promise<void>}
 */
export async function handleSplitPane(
    runtime,
    controllers,
    sourcePaneId = null,
    sourceTabId = null,
    placement = "right"
) {
    const { shell, state } = runtime;
    const sourcePane = runtime.getPane(sourcePaneId);
    if (sourcePane === null) {
        return;
    }
    const paneTabs = getPaneTabs(state.workspace, sourcePane.paneId);
    const sourceTab =
        (sourceTabId ? paneTabs.find((tab) => tab.id === sourceTabId) : null) ??
        getActiveTab(state.workspace, sourcePane.paneId);
    runtime.pendingWindowSeed =
        sourceTab !== null
            ? {
                  editMode: Boolean(sourceTab.editMode),
                  entityId: sourceTab.entityId,
                  highlightedBlockId: sourceTab.highlightedBlockId,
                  rawMode: Boolean(sourceTab.rawMode),
                  vaultFilePath: sourceTab.vaultFilePath,
              }
            : null;
    const spawnedId = shell.spawnWindow("app-base:nom-workspace", {
        placement,
        targetWindowId: sourcePane.paneId,
    });
    if (spawnedId === null) {
        runtime.pendingWindowSeed = null;
        controllers.save.setNotice("Could not open split window.", "error");
        return;
    }
    runtime.markSessionStateDirty();
}

/**
 * Spawns a new tiled `app-base:nom-workspace` window alongside `sourcePaneId` seeded with `entityId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} entityId Stable entity identifier.
 * @param {"bottom" | "right"} [placement] Split direction.
 * @param {string} [sourcePaneId] Reference window ID.
 */
export function openEntityToSide(runtime, entityId, placement = "right", sourcePaneId) {
    const sourcePane = runtime.getPane(sourcePaneId);
    runtime.pendingWindowSeed = {
        editMode: false,
        entityId,
        highlightedBlockId: null,
        rawMode: false,
        vaultFilePath: null,
    };
    const spawnedId = runtime.shell.spawnWindow("app-base:nom-workspace", {
        placement,
        targetWindowId: sourcePane?.paneId,
    });
    if (spawnedId === null) {
        runtime.pendingWindowSeed = null;
    }
}

/**
 * Spawns a new tiled `app-base:nom-workspace` window alongside `sourcePaneId` seeded with `relativePath`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} relativePath Vault-relative file path.
 * @param {"bottom" | "right"} [placement] Split direction.
 * @param {string} [sourcePaneId] Reference window ID.
 */
export function openVaultFileToSide(runtime, relativePath, placement = "right", sourcePaneId) {
    const sourcePane = runtime.getPane(sourcePaneId);
    runtime.pendingWindowSeed = {
        editMode: false,
        entityId: null,
        highlightedBlockId: null,
        rawMode: false,
        vaultFilePath: relativePath,
    };
    const spawnedId = runtime.shell.spawnWindow("app-base:nom-workspace", {
        placement,
        targetWindowId: sourcePane?.paneId,
    });
    if (spawnedId === null) {
        runtime.pendingWindowSeed = null;
    }
}

/**
 * Renders each mounted window's internal document tab strip and synchronizes its Window Shell title and dirty indicator.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Optional single window ID to update (defaults to all mounted windows).
 */
export function pushTabsToShell(runtime, controllers, paneId = null) {
    const targetPanes =
        paneId === null || paneId === undefined
            ? runtime.getMountedPanes()
            : typeof paneId === "string" && paneId.length > 0 && runtime.windows.has(paneId)
              ? [runtime.windows.get(paneId)]
              : [];
    for (const pane of targetPanes) {
        if (pane) {
            renderWindowTabStrip(runtime, controllers, pane);
        }
    }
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
    const activeTab = getActiveTab(runtime.state.workspace, pane.paneId);
    viewport.historyBackButton.disabled = !canNavigateBack(activeTab);
    viewport.historyForwardButton.disabled = !canNavigateForward(activeTab);
}

/**
 * Renders the internal `.app-base-tab-list` and updates `pane.windowShell` title and dirty dot for one window.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function renderWindowTabStrip(runtime, controllers, pane) {
    const { documentObject, shell, state } = runtime;
    const viewport = pane.viewport;
    const paneId = pane.paneId;
    const workspacePane = state.workspace.panes[paneId];
    const tabs = workspacePane?.tabs ?? [];
    const activeTabId = workspacePane?.activeTabId ?? "";

    const descriptors = tabs.map((tab) => buildTabDescriptor(tab, state.entityLookup));
    const activeDescriptor =
        descriptors.find((entry) => entry.id === activeTabId) ?? descriptors[0] ?? null;

    if (pane.windowShell) {
        const nextTitle =
            activeDescriptor && activeDescriptor.title !== "New tab"
                ? activeDescriptor.title
                : "Workspace";
        if (pane.lastShellTitle !== nextTitle) {
            pane.lastShellTitle = nextTitle;
            pane.windowShell.setTitle(nextTitle);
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
    }

    if (!viewport?.tabList) {
        return;
    }

    const nextSignature = buildTabStripSignature(descriptors, activeTabId);
    if (
        pane.lastTabStripSignature === nextSignature &&
        viewport.tabList.childNodes.length === descriptors.length
    ) {
        return;
    }
    pane.lastTabStripSignature = nextSignature;

    const fragment = documentObject.createDocumentFragment();
    for (const descriptor of descriptors) {
        const isActive = descriptor.id === activeTabId;
        const tabEl = documentObject.createElement("div");
        tabEl.className = "app-base-tab";
        tabEl.setAttribute("role", "tab");
        tabEl.setAttribute("aria-selected", String(isActive));
        tabEl.dataset.tabId = descriptor.id;
        tabEl.dataset.paneId = paneId;
        tabEl.title = descriptor.tooltip;
        tabEl.tabIndex = isActive ? 0 : -1;

        const titleSpan = documentObject.createElement("span");
        titleSpan.className = "app-base-tab-title";
        titleSpan.textContent = descriptor.title;

        const closeBtn = documentObject.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "app-base-tab-close";
        closeBtn.setAttribute("aria-label", `Close ${descriptor.title}`);
        closeBtn.title = "Close tab (Ctrl+W)";
        closeBtn.appendChild(shell.createIcon("close", "ui-icon-xs"));

        tabEl.addEventListener("click", (event) => {
            if (event.target === closeBtn || closeBtn.contains(/** @type {Node} */ (event.target))) {
                return;
            }
            void handleActivateTab(runtime, controllers, paneId, descriptor.id);
        });
        tabEl.addEventListener("auxclick", (event) => {
            if (event.button === 1) {
                event.preventDefault();
                void handleCloseTab(runtime, controllers, paneId, descriptor.id);
            }
        });
        tabEl.addEventListener("contextmenu", (event) => {
            if (shell.isModalOpen?.() || runtime.contextMenuActions === null) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            runtime.autocomplete.close();
            const items = buildTabMenuItems(paneId, descriptor.id, {
                actions: runtime.contextMenuActions,
                canRevealInExplorer: Boolean(
                    shell.getPlatformCapabilities?.()?.revealInExplorerSupported
                ),
                state,
            });
            shell.showContextMenu(event.clientX, event.clientY, items);
        });
        closeBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            void handleCloseTab(runtime, controllers, paneId, descriptor.id);
        });

        tabEl.append(titleSpan, closeBtn);
        fragment.appendChild(tabEl);
    }
    viewport.tabList.replaceChildren(fragment);
}

/**
 * Formats one internal workspace tab record into title and tooltip metadata.
 * @param {WorkspaceTab} tab Workspace tab record.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @returns {{ id: string, title: string, tooltip: string }}
 */
function buildTabDescriptor(tab, entityLookup) {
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
}

/**
 * Builds a deterministic signature over tab descriptors and active selection for tab-strip memoization.
 * @param {Array<{ id: string, title: string, tooltip: string }>} descriptors Formatted tab descriptors.
 * @param {string} activeTabId Currently active tab ID.
 * @returns {string}
 */
function buildTabStripSignature(descriptors, activeTabId) {
    return JSON.stringify([
        activeTabId,
        ...descriptors.map((descriptor) => [descriptor.id, descriptor.title, descriptor.tooltip]),
    ]);
}
