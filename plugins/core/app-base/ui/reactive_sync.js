// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault lifecycle snapshots, external-change conflict banners, disk reloads, and reactive CoreEvent handlers.
 */

import { cloneDocument, extractTitleFromRelativePath } from "./editor_model.js";
import {
    extractVaultFileName,
    formatErrorMessage,
    isPathInsideFolder,
    rewriteFolderPrefix,
} from "./workspace_helpers.js";
import {
    createTabWorkspace,
    parentFolderPath,
    remapCollapsedFoldersForRename,
    removeDocumentFromWorkspace,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
} from "./workspace_model.js";

const REACTIVE_REFRESH_DEBOUNCE_MS = 50;

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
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
        hideExternalChangeBanner: () => hideExternalChangeBanner(runtime),
        registerCoreEventHandlers: (disposers) =>
            registerCoreEventHandlers(runtime, controllers, disposers),
        reloadActiveDocumentFromDisk: (reloadOptions = {}) =>
            reloadActiveDocumentFromDisk(runtime, controllers, reloadOptions),
        reloadActiveVaultFileFromDisk: (reloadOptions = {}) =>
            reloadActiveVaultFileFromDisk(runtime, controllers, reloadOptions),
    };
}

/**
 * Applies an initial or newly opened vault snapshot and opens the preferred initial document.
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
    controllers.save.clearRawValidationTimer();
    hideExternalChangeBanner(runtime);
    runtime.fileDragController?.cancel();
    state.vaultGeneration += 1;
    state.activeInvalidNom = null;
    state.activeNomDiagnostic = null;
    state.renamingFilePath = null;
    state.renamingFolderPath = null;
    state.isCommittingRename = false;
    state.allDocuments = Array.isArray(snapshot.documents) ? snapshot.documents : [];
    state.vaultFiles = Array.isArray(snapshot.files) ? snapshot.files : [];
    state.vaultFolders = Array.isArray(snapshot.folders) ? snapshot.folders : [];
    state.stats = snapshot.stats ?? null;
    state.collapsedFolders.clear();
    state.workspace = createTabWorkspace();
    controllers.explorer.rebuildLookupAndSelectors();
    controllers.save.refreshStatsBar();
    void controllers.save.refreshEditorConfig();

    const preferred =
        state.allDocuments.find((entry) => entry.id === "doc-welcome") ??
        state.allDocuments[0] ??
        null;
    const firstInvalidNom =
        preferred === null
            ? state.vaultFiles.find((entry) => entry?.isNom && !entry.documentId) ?? null
            : null;
    if (preferred !== null) {
        state.activeDetail = null;
        state.draftDocument = null;
        await controllers.navigation.openDocumentById(preferred.id, null);
    } else if (firstInvalidNom !== null) {
        state.activeDetail = null;
        state.draftDocument = null;
        await controllers.navigation.openVaultFileByPath(firstInvalidNom.relativePath);
    } else {
        await controllers.navigation.loadActiveTabFromBackend(false);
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
    state.pendingActiveDocRefresh = false;
    state.pendingActiveFileRefresh = false;
    state.pendingActiveLinksRefresh = false;
}

/**
 * Runs one debounced reactive catalog, document, link, and vault-file refresh cycle.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} shouldRefreshDocument Whether the active `.nom` document should reload.
 * @param {boolean} shouldRefreshFile Whether the active non-`.nom` vault file should reload.
 * @param {boolean} shouldRefreshLinks Whether active backlinks/outgoing links should refresh.
 * @returns {Promise<void>}
 */
async function executeReactiveRefresh(
    runtime,
    controllers,
    shouldRefreshDocument,
    shouldRefreshFile,
    shouldRefreshLinks
) {
    try {
        await controllers.save.refreshCatalogAndStats();
        if (shouldRefreshDocument) {
            await reloadActiveDocumentFromDisk(runtime, controllers, { force: false });
        } else if (shouldRefreshLinks) {
            await refreshActiveDocumentLinks(runtime, controllers);
        }
        if (shouldRefreshFile) {
            await reloadActiveVaultFileFromDisk(runtime, controllers, { force: false });
        }
    } catch {
        // Preserve workspace state when background reactive refresh encounters transient failure.
    }
}

/**
 * Handles a `core:document:deleted` envelope by clearing removed active documents and updating tabs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreDocumentDeleted(runtime, controllers, envelope) {
    const { state } = runtime;
    const documentId = envelope?.event?.documentId ?? null;
    if (documentId !== null) {
        if (state.activeDetail?.document?.id === documentId) {
            controllers.save.clearAutoSaveTimer();
            state.activeDetail = null;
            state.draftDocument = null;
            state.draftTitle = null;
            state.inlineTarget = null;
            state.inlineOriginDocument = null;
            state.inlineAutoSaved = false;
            hideExternalChangeBanner(runtime);
        }
        removeDocumentFromWorkspace(state.workspace, documentId);
        void controllers.navigation.loadActiveTabFromBackend(false);
    }
    scheduleReactiveSync(runtime, controllers);
}

/**
 * Handles a `core:document:moved` envelope by updating active path/title chrome and scheduling sync.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreDocumentMoved(runtime, controllers, envelope) {
    const { state } = runtime;
    const documentId = envelope?.event?.documentId ?? null;
    const newRelativePath = envelope?.event?.newRelativePath ?? null;
    const isActive = documentId !== null && state.activeDetail?.document?.id === documentId;
    const isOwnUiMove = envelope?.source === "ui" && isActive;
    if (isActive && typeof newRelativePath === "string") {
        syncMovedActiveDocumentTitle(runtime, controllers, newRelativePath);
    }
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveDoc: isActive && !isOwnUiMove,
        refreshActiveLinks: !isActive && state.activeDetail !== null,
    });
}

/**
 * Handles a `core:document:updated` envelope and avoids redundant reloads for self-initiated UI saves.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreDocumentUpdated(runtime, controllers, envelope) {
    const { state } = runtime;
    const documentId = envelope?.event?.documentId ?? null;
    const isActive = documentId !== null && state.activeDetail?.document?.id === documentId;
    const isOwnUiSave = envelope?.source === "ui" && isActive;
    scheduleReactiveSync(runtime, controllers, { refreshActiveDoc: isActive && !isOwnUiSave });
}

/**
 * Handles a `core:file:changed` envelope for non-`.nom` vault files.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CoreEventEnvelope | null | undefined} envelope Core event envelope.
 */
function handleCoreFileChanged(runtime, controllers, envelope) {
    const { state } = runtime;
    const relativePath = envelope?.event?.relativePath ?? null;
    const changeKind = envelope?.event?.changeKind ?? null;
    const isOwnUiSave = envelope?.source === "ui";
    const isActiveFile =
        relativePath !== null && state.activeVaultFile?.relativePath === relativePath;
    const isActiveInvalidNom =
        relativePath !== null && state.activeInvalidNom?.relativePath === relativePath;
    const isActiveNomDoc =
        relativePath !== null && state.activeDetail?.relativePath === relativePath;
    if (isActiveFile && changeKind === "deleted") {
        controllers.save.clearAutoSaveTimer();
        controllers.renderer.disposeActivePluginHost();
        state.activeVaultFile = null;
        state.rawTextEditor = null;
        hideExternalChangeBanner(runtime);
        controllers.renderer.renderActiveVaultFilePane();
        scheduleReactiveSync(runtime, controllers);
        return;
    }
    if (isActiveInvalidNom && changeKind === "deleted") {
        controllers.save.clearAutoSaveTimer();
        controllers.save.clearRawValidationTimer();
        state.activeInvalidNom = null;
        state.activeNomDiagnostic = null;
        hideExternalChangeBanner(runtime);
        controllers.renderer.renderActiveWorkspace();
        scheduleReactiveSync(runtime, controllers);
        return;
    }
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveDoc: (isActiveInvalidNom || isActiveNomDoc) && !isOwnUiSave,
        refreshActiveFile: isActiveFile && !isOwnUiSave,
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
    const isActiveFile =
        typeof oldRelativePath === "string" &&
        typeof newRelativePath === "string" &&
        state.activeVaultFile?.relativePath === oldRelativePath;
    const isActiveInvalidNom =
        typeof oldRelativePath === "string" &&
        typeof newRelativePath === "string" &&
        state.activeInvalidNom?.relativePath === oldRelativePath;
    const isOwnUiMove = envelope?.source === "ui" && (isActiveFile || isActiveInvalidNom);

    if (typeof oldRelativePath === "string" && typeof newRelativePath === "string") {
        const tabsChanged = updateVaultFilePathInWorkspace(
            state.workspace,
            oldRelativePath,
            newRelativePath
        );
        if (state.renamingFilePath === oldRelativePath) {
            state.renamingFilePath = null;
        }
        if (isActiveFile) {
            const nextActiveFile = {
                ...state.activeVaultFile,
                fileName: extractVaultFileName(newRelativePath),
                relativePath: newRelativePath,
            };
            if ("folderPath" in nextActiveFile) {
                nextActiveFile.folderPath = parentFolderPath(newRelativePath);
            }
            state.activeVaultFile = nextActiveFile;
            controllers.navigation.pushTabsToShell();
        } else if (isActiveInvalidNom) {
            state.activeInvalidNom = {
                ...state.activeInvalidNom,
                fileName: extractVaultFileName(newRelativePath),
                relativePath: newRelativePath,
                title: extractTitleFromRelativePath(newRelativePath),
            };
            controllers.renderer.syncDocumentChrome(false);
        } else if (tabsChanged) {
            controllers.navigation.pushTabsToShell();
        }
    }

    scheduleReactiveSync(runtime, controllers, {
        refreshActiveDoc: isActiveInvalidNom && !isOwnUiMove,
        refreshActiveFile: isActiveFile && !isOwnUiMove,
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

    const activeFileInside = rewriteActiveVaultFileForFolderRename(
        state,
        oldRelativePath,
        newRelativePath
    );
    const activeDocInside = rewriteActiveDetailForFolderRename(
        runtime,
        oldRelativePath,
        newRelativePath
    );
    const activeInvalidNomInside = rewriteActiveInvalidNomForFolderRename(
        runtime,
        oldRelativePath,
        newRelativePath
    );

    if (activeFileInside || activeInvalidNomInside || tabsChanged) {
        controllers.navigation.pushTabsToShell();
    }

    scheduleReactiveSync(runtime, controllers, {
        refreshActiveDoc: (activeDocInside || activeInvalidNomInside) && !isOwnUiRename,
        refreshActiveFile: activeFileInside && !isOwnUiRename,
        refreshActiveLinks: !activeDocInside && state.activeDetail !== null && !isOwnUiRename,
    });
}

/**
 * Rewrites `state.activeInvalidNom.relativePath` and viewport path chrome when inside a renamed folder.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} oldRelativePath Previous normalized relative folder path.
 * @param {string} newRelativePath Updated normalized relative folder path.
 * @returns {boolean}
 */
function rewriteActiveInvalidNomForFolderRename(runtime, oldRelativePath, newRelativePath) {
    const { elements, state } = runtime;
    if (state.activeInvalidNom === null) {
        return false;
    }
    const rewrittenPath = rewriteFolderPrefix(
        state.activeInvalidNom.relativePath,
        oldRelativePath,
        newRelativePath
    );
    if (rewrittenPath === null) {
        return false;
    }
    state.activeInvalidNom = {
        ...state.activeInvalidNom,
        relativePath: rewrittenPath,
    };
    if (elements.viewport) {
        elements.viewport.docPathButton.textContent = rewrittenPath;
    }
    return true;
}

/**
 * Rewrites `state.activeDetail.relativePath` and viewport path chrome when inside a renamed folder.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} oldRelativePath Previous normalized relative folder path.
 * @param {string} newRelativePath Updated normalized relative folder path.
 * @returns {boolean}
 */
function rewriteActiveDetailForFolderRename(runtime, oldRelativePath, newRelativePath) {
    const { elements, state } = runtime;
    if (state.activeDetail === null) {
        return false;
    }
    const rewrittenDoc = rewriteFolderPrefix(
        state.activeDetail.relativePath,
        oldRelativePath,
        newRelativePath
    );
    if (rewrittenDoc === null) {
        return false;
    }
    state.activeDetail = {
        ...state.activeDetail,
        relativePath: rewrittenDoc,
    };
    if (elements.viewport) {
        elements.viewport.docPathButton.textContent = rewrittenDoc;
        elements.viewport.movePathInput.value = rewrittenDoc;
    }
    return true;
}

/**
 * Rewrites `state.activeVaultFile` path and parent folder when inside a renamed folder.
 * @param {import("./workspace_model.js").AppBaseState} state Shared workspace state.
 * @param {string} oldRelativePath Previous normalized relative folder path.
 * @param {string} newRelativePath Updated normalized relative folder path.
 * @returns {boolean}
 */
function rewriteActiveVaultFileForFolderRename(state, oldRelativePath, newRelativePath) {
    if (state.activeVaultFile === null) {
        return false;
    }
    const rewrittenFile = rewriteFolderPrefix(
        state.activeVaultFile.relativePath,
        oldRelativePath,
        newRelativePath
    );
    if (rewrittenFile === null) {
        return false;
    }
    const nextActiveFile = {
        ...state.activeVaultFile,
        relativePath: rewrittenFile,
    };
    if ("folderPath" in nextActiveFile) {
        nextActiveFile.folderPath = parentFolderPath(rewrittenFile);
    }
    state.activeVaultFile = nextActiveFile;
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
    scheduleReactiveSync(runtime, controllers, {
        refreshActiveDoc:
            runtime.state.activeDetail !== null || runtime.state.activeInvalidNom !== null,
    });
}

/**
 * Handles a shell `index:rebuilt` event by refreshing stats, catalog, and the active document.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ stats: IndexStats }} payload Index rebuild payload.
 * @returns {Promise<void>}
 */
async function handleIndexRebuiltEvent(runtime, controllers, payload) {
    runtime.state.stats = payload.stats;
    controllers.save.refreshStatsBar();
    await controllers.save.refreshCatalogAndStats();
    if (runtime.state.activeDetail !== null || runtime.state.activeInvalidNom !== null) {
        await controllers.navigation.loadActiveTabFromBackend(false);
    }
}

/**
 * Handles a shell `plugins:changed` event by re-evaluating plugin or binary vault file panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void> | undefined}
 */
function handlePluginsChangedEvent(runtime, controllers) {
    const activeVaultFile = runtime.state.activeVaultFile;
    if (
        activeVaultFile?.kind === "plugin_handled" ||
        activeVaultFile?.kind === "binary_unsupported"
    ) {
        return controllers.navigation.loadVaultFileIntoActiveTab(activeVaultFile.relativePath);
    }
    return undefined;
}

/**
 * Hides the viewport external-change conflict banner and clears stored conflict metadata.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function hideExternalChangeBanner(runtime) {
    runtime.state.externalChangeConflict = null;
    if (!runtime.elements.viewport?.externalChangeBanner) {
        return;
    }
    runtime.elements.viewport.externalChangeBanner.hidden = true;
}

/**
 * Refreshes backlinks, outgoing links, query results, and stats for the active document in the background.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function refreshActiveDocumentLinks(runtime, controllers) {
    const { state, transport } = runtime;
    if (state.activeDetail === null || state.inFlightSavePromise !== null) {
        return;
    }
    const activeId = state.activeDetail.document.id;
    try {
        const refreshed = await transport.getDocument(activeId);
        if (state.activeDetail?.document?.id !== activeId) {
            return;
        }
        state.activeDetail = {
            ...state.activeDetail,
            backlinks: refreshed.backlinks,
            outgoingLinks: refreshed.outgoingLinks,
            queryResults: refreshed.queryResults,
            stats: refreshed.stats,
        };
        state.stats = refreshed.stats;
        controllers.save.refreshStatsBar();
        if (!state.rawMode && state.inlineTarget === null) {
            controllers.renderer.renderActiveWorkspace();
        } else {
            controllers.explorer.syncRightPanelViews();
        }
    } catch {
        // Preserve active view state if background reference refresh fails transiently.
    }
}

/**
 * Subscribes to shell vault, plugin, index, and CoreEvent topics and appends disposers to `disposers`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Disposer bucket cleared on plugin teardown.
 */
function registerCoreEventHandlers(runtime, controllers, disposers) {
    const { shell, state } = runtime;
    disposers.push(
        shell.on("vault:opened", (snapshot) => applyVaultSnapshot(runtime, controllers, snapshot)),
        shell.on("index:rebuilt", (payload) =>
            handleIndexRebuiltEvent(runtime, controllers, payload)
        ),
        shell.on("plugins:changed", () => handlePluginsChangedEvent(runtime, controllers)),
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
            controllers.save.clearAutoSaveTimer();
            controllers.save.clearRawValidationTimer();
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
        shell.on("core:document:created", () => {
            scheduleReactiveSync(runtime, controllers);
        }),
        shell.on("core:document:updated", (envelope) => {
            handleCoreDocumentUpdated(runtime, controllers, envelope);
        }),
        shell.on("core:document:moved", (envelope) => {
            handleCoreDocumentMoved(runtime, controllers, envelope);
        }),
        shell.on("core:document:deleted", (envelope) => {
            handleCoreDocumentDeleted(runtime, controllers, envelope);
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
            scheduleReactiveSync(runtime, controllers, {
                refreshActiveDoc: state.activeDetail !== null || state.activeInvalidNom !== null,
                refreshActiveFile: state.activeVaultFile !== null,
            });
        })
    );
}

/**
 * Reloads the active `.nom` document from disk, or surfaces a conflict banner when local edits are dirty.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean }} reloadOptions Reload behavior flags.
 * @returns {Promise<void>}
 */
async function reloadActiveDocumentFromDisk(runtime, controllers, reloadOptions = {}) {
    const { autocomplete, state, transport } = runtime;
    const force = Boolean(reloadOptions.force);
    if (!force && state.inFlightSavePromise !== null) {
        return;
    }
    if (state.activeInvalidNom !== null) {
        const invalidPath = state.activeInvalidNom.relativePath;
        const isDirty = state.editMode && controllers.save.isRawDirty();
        if (isDirty && !force) {
            showExternalChangeBanner(
                runtime,
                "This document changed outside the editor. Unsaved local edits are preserved.",
                {
                    deleted: false,
                    documentId: null,
                    relativePath: invalidPath,
                }
            );
            return;
        }
        hideExternalChangeBanner(runtime);
        await controllers.navigation.loadVaultFileIntoActiveTab(invalidPath);
        return;
    }
    if (state.activeDetail === null) {
        return;
    }
    const activeId = state.activeDetail.document.id;
    const activeRelativePath = state.activeDetail.relativePath;
    const isDirty = !state.editMode
        ? false
        : state.rawMode
          ? controllers.save.isRawDirty()
          : controllers.save.isStructuredDirty() || controllers.save.isTitleDirty();
    if (isDirty && !force) {
        showExternalChangeBanner(
            runtime,
            "This document changed outside the editor. Unsaved local edits are preserved.",
            {
                deleted: false,
                documentId: activeId,
                relativePath: activeRelativePath,
            }
        );
        return;
    }
    try {
        const refreshed = await transport.getDocument(activeId);
        if (state.activeDetail?.document?.id !== activeId) {
            return;
        }
        controllers.save.clearAutoSaveTimer();
        controllers.save.clearRawValidationTimer();
        autocomplete.close();
        state.activeDetail = refreshed;
        state.activeInvalidNom = null;
        state.activeNomDiagnostic = null;
        state.draftDocument = cloneDocument(refreshed.document);
        state.draftTitle = null;
        state.stats = refreshed.stats;
        state.inlineTarget = null;
        state.inlineOriginDocument = null;
        state.inlineAutoSaved = false;
        hideExternalChangeBanner(runtime);
        controllers.save.refreshStatsBar();
        controllers.renderer.renderActiveWorkspace({ syncRawText: true });
    } catch (error) {
        if (typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(activeRelativePath);
                if (opened.kind === "invalid_nom") {
                    hideExternalChangeBanner(runtime);
                    await controllers.navigation.loadVaultFileIntoActiveTab(activeRelativePath);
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
 * Reloads the active non-`.nom` vault file from disk, preserving unsaved raw-text edits behind a banner.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean }} reloadOptions Reload behavior flags.
 * @returns {Promise<void>}
 */
async function reloadActiveVaultFileFromDisk(runtime, controllers, reloadOptions = {}) {
    const { state } = runtime;
    const force = Boolean(reloadOptions.force);
    if (state.activeVaultFile === null) {
        return;
    }
    if (
        state.activeVaultFile.kind === "raw_text" &&
        state.rawTextEditor?.isDirty() &&
        !force
    ) {
        showExternalChangeBanner(
            runtime,
            "This file changed outside the editor. Unsaved local edits are preserved.",
            {
                deleted: false,
                documentId: null,
                relativePath: state.activeVaultFile.relativePath,
            }
        );
        return;
    }
    hideExternalChangeBanner(runtime);
    await controllers.navigation.loadVaultFileIntoActiveTab(state.activeVaultFile.relativePath);
}

/**
 * Clears all workspace documents, files, tabs, timers, and overlays when the active vault closes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function resetWorkspaceForVaultClose(runtime, controllers) {
    const { autocomplete, state } = runtime;
    controllers.save.clearAutoSaveTimer();
    controllers.save.clearRawValidationTimer();
    controllers.inline.clearPendingInlineBlur();
    clearReactiveRefreshTimer(runtime);
    runtime.fileDragController?.cancel();
    autocomplete.close();
    controllers.explorer.closeQuickSwitcher();
    controllers.renderer.disposeActivePluginHost();
    hideExternalChangeBanner(runtime);
    state.vaultGeneration += 1;
    state.renamingFilePath = null;
    state.renamingFolderPath = null;
    state.isCommittingRename = false;
    state.activeDetail = null;
    state.activeInvalidNom = null;
    state.activeNomDiagnostic = null;
    state.draftDocument = null;
    state.draftTitle = null;
    state.activeVaultFile = null;
    state.rawTextEditor = null;
    state.highlightedBlockId = null;
    state.inlineTarget = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;
    state.lastSavedRawSource = "";
    state.editMode = false;
    state.rawMode = false;
    state.allDocuments = [];
    state.vaultFiles = [];
    state.vaultFolders = [];
    state.stats = null;
    state.collapsedFolders.clear();
    state.workspace = createTabWorkspace();
    controllers.explorer.rebuildLookupAndSelectors();
    controllers.save.refreshStatsBar();
    controllers.save.applyEditorConfig(null);
    controllers.renderer.renderActiveWorkspace({ syncRawText: true });
}

/**
 * Coalesces reactive refresh requests over a short debounce window before querying the backend.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ refreshActiveDoc?: boolean, refreshActiveFile?: boolean, refreshActiveLinks?: boolean }} syncOptions Coalesced refresh flags.
 */
function scheduleReactiveSync(runtime, controllers, syncOptions = {}) {
    const { state } = runtime;
    state.pendingActiveDocRefresh =
        state.pendingActiveDocRefresh || Boolean(syncOptions.refreshActiveDoc);
    state.pendingActiveFileRefresh =
        state.pendingActiveFileRefresh || Boolean(syncOptions.refreshActiveFile);
    state.pendingActiveLinksRefresh =
        state.pendingActiveLinksRefresh || Boolean(syncOptions.refreshActiveLinks);
    if (state.reactiveRefreshTimerId !== null) {
        clearTimeout(state.reactiveRefreshTimerId);
    }
    state.reactiveRefreshTimerId = setTimeout(() => {
        state.reactiveRefreshTimerId = null;
        const shouldRefreshDocument = state.pendingActiveDocRefresh;
        const shouldRefreshFile = state.pendingActiveFileRefresh;
        const shouldRefreshLinks = state.pendingActiveLinksRefresh;
        state.pendingActiveDocRefresh = false;
        state.pendingActiveFileRefresh = false;
        state.pendingActiveLinksRefresh = false;
        void executeReactiveRefresh(
            runtime,
            controllers,
            shouldRefreshDocument,
            shouldRefreshFile,
            shouldRefreshLinks
        );
    }, REACTIVE_REFRESH_DEBOUNCE_MS);
}

/**
 * Displays the external-change conflict banner in the active viewport.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} message Banner explanation text.
 * @param {{ deleted?: boolean, documentId?: string, message?: string, relativePath?: string }} conflictInfo Metadata describing the conflicted resource.
 */
function showExternalChangeBanner(runtime, message, conflictInfo) {
    runtime.state.externalChangeConflict = conflictInfo;
    const viewport = runtime.elements.viewport;
    if (!viewport?.externalChangeBanner) {
        return;
    }
    viewport.externalChangeMessage.textContent = message;
    viewport.externalChangeReloadButton.hidden = Boolean(conflictInfo?.deleted);
    viewport.externalChangeBanner.hidden = false;
}

/**
 * Updates active document path and displayed filename-stem title immediately upon a move event.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} newRelativePath Updated vault-relative path.
 */
function syncMovedActiveDocumentTitle(runtime, controllers, newRelativePath) {
    const { elements, state } = runtime;
    const nextTitle = extractTitleFromRelativePath(newRelativePath);
    state.activeDetail = {
        ...state.activeDetail,
        relativePath: newRelativePath,
        title: nextTitle,
    };
    if (elements.viewport) {
        elements.viewport.docPathButton.textContent = newRelativePath;
        elements.viewport.movePathInput.value = newRelativePath;
    }
    if (!state.rawMode && state.inlineTarget === null) {
        controllers.renderer.renderActiveWorkspace();
        return;
    }
    if (!state.rawMode && state.inlineTarget?.kind !== "title") {
        const titleHeading = elements.viewport?.displayTitleSlot?.querySelector?.("h1");
        if (titleHeading) {
            titleHeading.textContent = nextTitle;
        }
    }
}
