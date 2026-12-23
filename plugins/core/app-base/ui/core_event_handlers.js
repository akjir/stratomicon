// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell and CoreEvent topic subscriptions for entity/file/folder mutations, index rebuilds,
 * plugin/theme changes, and vault close cleanup in `app-base`.
 */

import { extractTitleFromRelativePath } from "./editor_model.js";
import {
    clearReactiveRefreshTimer,
    hideExternalChangeBanner,
    isPaneDirty,
    scheduleReactiveSync,
    syncMovedActiveEntityTitle,
} from "./external_conflict_sync.js";
import {
    extractVaultFileName,
    isPathInsideFolder,
    normalizeVaultRelativePath,
} from "./workspace_helpers.js";
import {
    createTabWorkspace,
    parentFolderPath,
    remapCollapsedFoldersForRename,
    removeEntityFromWorkspace,
    removeVaultFileFromWorkspace,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
} from "./workspace_model.js";
import {
    isPaneRuntimeEmpty,
    resetPaneRuntimeState,
    rewritePanePathsForFolderRename,
    syncPaneHeaderSplitButtons,
} from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Subscribes to shell vault, plugin, index, and CoreEvent topics and appends disposers to `disposers`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket cleared on plugin teardown.
 */
export function registerCoreEventHandlers(runtime, controllers, disposers) {
    const { shell } = runtime;
    disposers.push(
        shell.on("vault:opened", (snapshot) => controllers.reactive.applyVaultSnapshot(snapshot)),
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
 * Clears all workspace documents, files, tabs, splits, timers, and overlays when the active vault closes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function resetWorkspaceForVaultClose(runtime, controllers) {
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
    state.entityRevisions.clear();
    state.workspace = createTabWorkspace();
    syncPaneHeaderSplitButtons(runtime);
    controllers.explorer.rebuildLookupAndSelectors();
    controllers.save.refreshStatsBar();
    controllers.save.applyEditorConfig(null);
    controllers.renderer.renderActiveWorkspace("left", { syncRawText: true });
}

/**
 * Applies tab-removal split collapse or pane reload without touching unrelated populated panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ collapsedSplit: boolean, promotedRightToLeft: boolean, touchedPanes: Array<ViewportPaneId> }} removed Workspace removal outcome.
 */
function applyRemovedTabsToPanes(runtime, controllers, removed) {
    if (removed.collapsedSplit) {
        controllers.navigation.collapseSplitInShell(removed.promotedRightToLeft);
        if (
            !removed.promotedRightToLeft &&
            (removed.touchedPanes.includes("left") || isPaneRuntimeEmpty(runtime.panes.left))
        ) {
            void controllers.navigation.loadActiveTabFromBackend("left", false);
        }
        return;
    }
    let reloadedAny = false;
    for (const pane of runtime.getVisiblePanes()) {
        if (removed.touchedPanes.includes(pane.paneId) || isPaneRuntimeEmpty(pane)) {
            void controllers.navigation.loadActiveTabFromBackend(pane.paneId, false);
            reloadedAny = true;
        }
    }
    if (!reloadedAny) {
        controllers.navigation.pushTabsToShell();
    }
}

/**
 * Handles a `core:entity:deleted` envelope by clearing removed active entities across panes and updating tabs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreEntityDeleted(runtime, controllers, envelope) {
    const { state } = runtime;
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
        state.entityRevisions.delete(entityId);
        const removed = removeEntityFromWorkspace(state.workspace, entityId);
        applyRemovedTabsToPanes(runtime, controllers, removed);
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
    const eventRevision =
        typeof envelope?.event?.revision === "string" ? envelope.event.revision : null;
    const matchingPanes =
        entityId !== null
            ? runtime
                  .getVisiblePanes()
                  .filter((pane) => pane.activeDetail?.file.entity.id === entityId)
            : [];
    const isActive = matchingPanes.length > 0;
    const matchesLoadedRevision =
        eventRevision !== null &&
        isActive &&
        matchingPanes.every((pane) => pane.activeDetail?.revision === eventRevision);
    const isOwnUiSave = (envelope?.source === "ui" && isActive) || matchesLoadedRevision;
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
    if (changeKind === "deleted" && typeof relativePath === "string") {
        handleCoreFileDeleted(runtime, controllers, relativePath);
        return;
    }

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
 * Handles external deletion of a non-`.nom` or invalid-`.nom` vault file by closing all matching
 * tabs across both panes, clearing matching active pane state, and pushing updated tabs to the shell.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Deleted vault-relative file path.
 */
function handleCoreFileDeleted(runtime, controllers, relativePath) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    if (normalizedPath.length > 0) {
        for (const pane of runtime.getVisiblePanes()) {
            const matchesVaultFile =
                normalizeVaultRelativePath(pane.activeVaultFile?.relativePath) === normalizedPath;
            const matchesInvalidNom =
                normalizeVaultRelativePath(pane.activeInvalidNom?.relativePath) === normalizedPath;
            if (matchesVaultFile) {
                controllers.save.clearAutoSaveTimer(pane.paneId);
                controllers.renderer.disposeActivePluginHost(pane.paneId);
                pane.activeVaultFile = null;
                pane.rawTextEditor = null;
                hideExternalChangeBanner(runtime, pane.paneId);
            }
            if (matchesInvalidNom) {
                controllers.save.clearAutoSaveTimer(pane.paneId);
                controllers.save.clearRawValidationTimer(pane.paneId);
                pane.activeInvalidNom = null;
                pane.activeNomDiagnostic = null;
                hideExternalChangeBanner(runtime, pane.paneId);
            }
        }
        const removed = removeVaultFileFromWorkspace(runtime.state.workspace, normalizedPath);
        if (removed.removedAny || removed.touchedPanes.length > 0) {
            applyRemovedTabsToPanes(runtime, controllers, removed);
            runtime.markSessionStateDirty();
        }
    }
    scheduleReactiveSync(runtime, controllers);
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
        const rewritten = rewritePanePathsForFolderRename(pane, oldRelativePath, newRelativePath);
        if (rewritten.fileChanged) {
            activeFileInside = true;
        }
        if (rewritten.docChanged) {
            activeDocInside = true;
        } else if (pane.activeDetail !== null) {
            hasOtherDoc = true;
        }
        if (rewritten.invalidNomChanged) {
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
 * Handles a shell `index:rebuilt` event by refreshing stats and catalog while preserving dirty panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ stats: IndexStats }} payload Index rebuild payload.
 * @returns {Promise<void>}
 */
async function handleIndexRebuiltEvent(runtime, controllers, payload) {
    const capturedGeneration = runtime.state.vaultGeneration;
    runtime.state.stats = payload.stats;
    controllers.save.refreshStatsBar();
    await controllers.save.refreshCatalogAndStats();
    if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
        return;
    }
    for (const pane of runtime.getVisiblePanes()) {
        if (isPaneDirty(controllers, pane)) {
            continue;
        }
        if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
            await controllers.navigation.loadActiveTabFromBackend(pane.paneId, false);
            if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                return;
            }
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
    const capturedGeneration = runtime.state.vaultGeneration;
    await controllers.save.refreshActiveSchema();
    if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
        return;
    }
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
