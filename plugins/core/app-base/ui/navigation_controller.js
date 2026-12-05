// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tab management, document and vault-file opening, external handoff, history navigation, and view mode switching.
 */

import { buildTabMenuItems } from "./context_menu_items.js";
import { cloneDocument } from "./editor_model.js";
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
    closeTab,
    collectAncestorFolders,
    getActiveTab,
    navigateTabHistory,
    openDocumentInWorkspace,
    openNewEmptyTab,
    openVaultFileInWorkspace,
    removeDocumentFromWorkspace,
    setActiveTabEditMode,
    setActiveTabRawMode,
} from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseNavigationController} AppBaseNavigationController
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the navigation, tab lifecycle, and vault-file routing controller for `app-base`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseNavigationController}
 */
export function createNavigationController(runtime, controllers) {
    return {
        deleteDocumentById: (targetId) => deleteDocumentById(runtime, controllers, targetId),
        handleCloseOtherTabs: (keepTabId) => handleCloseOtherTabs(runtime, controllers, keepTabId),
        handleCloseTab: (tabId) => handleCloseTab(runtime, controllers, tabId),
        handleNavigateHistory: (delta) => handleNavigateHistory(runtime, controllers, delta),
        handleNavigateLink: (targetId, blockId) =>
            handleNavigateLink(runtime, controllers, targetId, blockId),
        handleNewEmptyTab: () => handleNewEmptyTab(runtime, controllers),
        handleToggleAlwaysOpenExternally: (extension, enabled, checkboxElement) =>
            handleToggleAlwaysOpenExternally(
                runtime,
                controllers,
                extension,
                enabled,
                checkboxElement
            ),
        loadActiveTabFromBackend: (announceBlock = false) =>
            loadActiveTabFromBackend(runtime, controllers, announceBlock),
        loadVaultFileIntoActiveTab: (relativePath) =>
            loadVaultFileIntoActiveTab(runtime, controllers, relativePath),
        openDocumentById: (documentId, blockId, openOptions = {}) =>
            openDocumentById(runtime, controllers, documentId, blockId, openOptions),
        openExternalVaultFile: (relativePath) =>
            openExternalVaultFile(runtime, controllers, relativePath),
        openVaultFileByPath: (relativePath, openOptions = {}) =>
            openVaultFileByPath(runtime, controllers, relativePath, openOptions),
        pushTabsToShell: () => pushTabsToShell(runtime, controllers),
        refreshHistoryButtons: () => refreshHistoryButtons(runtime),
        setEditMode: (nextEditMode) => setEditMode(runtime, controllers, nextEditMode),
        setRawMode: (nextRawMode) => setRawMode(runtime, controllers, nextRawMode),
        toggleEditMode: () => setEditMode(runtime, controllers, !runtime.state.editMode),
        toggleRawMode: () => setRawMode(runtime, controllers, !runtime.state.rawMode),
    };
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
 * Resets document-specific editor state when switching onto an empty workspace tab.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function clearEmptyTabWorkspaceState(runtime, controllers) {
    const { autocomplete, elements, state } = runtime;
    controllers.save.clearAutoSaveTimer();
    controllers.save.clearRawValidationTimer();
    autocomplete.close();
    state.activeDetail = null;
    state.activeInvalidNom = null;
    state.activeNomDiagnostic = null;
    state.draftDocument = null;
    state.draftTitle = null;
    state.highlightedBlockId = null;
    state.inlineTarget = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;
    state.lastSavedRawSource = "";
    state.editMode = false;
    state.rawMode = false;
    controllers.reactive.hideExternalChangeBanner();
    if (elements.viewport) {
        elements.viewport.deleteConfirmGroup.hidden = true;
        elements.viewport.deleteDocButton.hidden = false;
        elements.viewport.moveFileForm.hidden = true;
    }
    controllers.renderer.renderActiveWorkspace();
}

/**
 * Deletes a `.nom` document by stable ID and updates open tabs and explorer state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Stable document ID to delete.
 * @returns {Promise<void>}
 */
async function deleteDocumentById(runtime, controllers, targetId) {
    const { elements, state, transport } = runtime;
    if (!targetId) {
        return;
    }
    controllers.save.clearAutoSaveTimer();
    await controllers.save.waitForInFlightSave();
    try {
        state.stats = await transport.deleteDocument(targetId);
        controllers.save.refreshStatsBar();
        if (state.activeDetail?.document?.id === targetId) {
            state.activeDetail = null;
            state.draftDocument = null;
            state.inlineTarget = null;
            state.inlineOriginDocument = null;
            state.inlineAutoSaved = false;
        }
        if (elements.viewport) {
            elements.viewport.deleteConfirmGroup.hidden = true;
            elements.viewport.deleteDocButton.hidden = false;
        }
        removeDocumentFromWorkspace(state.workspace, targetId);
        await controllers.save.refreshCatalogAndStats();
        await loadActiveTabFromBackend(runtime, controllers, false);
        controllers.save.setNotice(`Deleted ${targetId}.`, "info");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Opens an invalid `.nom` file directly inside forced Raw mode with its error highlighted and Raw locked.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {OpenedInvalidNomFile} opened Invalid `.nom` payload returned by `openVaultFile`.
 */
function displayOpenedInvalidNom(runtime, controllers, opened) {
    const { autocomplete, elements, state } = runtime;
    controllers.save.clearAutoSaveTimer();
    controllers.save.clearRawValidationTimer();
    controllers.renderer.disposeActivePluginHost();
    autocomplete.close();
    state.activeDetail = null;
    state.activeVaultFile = null;
    state.rawTextEditor = null;
    state.draftDocument = null;
    state.draftTitle = null;
    state.inlineTarget = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;
    state.highlightedBlockId = null;
    state.activeInvalidNom = opened;
    state.activeNomDiagnostic = opened.diagnostic;
    const activeTab = getActiveTab(state.workspace);
    state.editMode = Boolean(activeTab?.editMode);
    state.rawMode = true;
    controllers.reactive.hideExternalChangeBanner();
    if (elements.viewport) {
        elements.viewport.deleteConfirmGroup.hidden = true;
        elements.viewport.deleteDocButton.hidden = false;
        elements.viewport.moveFileForm.hidden = true;
    }
    for (const folderPath of collectAncestorFolders(opened.relativePath)) {
        state.collapsedFolders.delete(folderPath);
    }
    controllers.renderer.renderActiveWorkspace({
        scrollToError: true,
        syncRawText: true,
    });
    controllers.save.setNotice(
        `Opened invalid .nom file in Raw mode: ${opened.diagnostic.message}`,
        "error"
    );
}

/**
 * Activates a non-`.nom` vault file view in the viewport and clears any `.nom` document draft state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {OpenedVaultFile} opened Vault file descriptor.
 */
function displayOpenedVaultFile(runtime, controllers, opened) {
    const { autocomplete, state } = runtime;
    controllers.save.clearAutoSaveTimer();
    controllers.save.clearRawValidationTimer();
    autocomplete.close();
    state.activeDetail = null;
    state.activeInvalidNom = null;
    state.activeNomDiagnostic = null;
    state.draftDocument = null;
    state.draftTitle = null;
    state.inlineTarget = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;
    state.highlightedBlockId = null;
    state.activeVaultFile = opened;
    for (const folderPath of collectAncestorFolders(opened.relativePath)) {
        state.collapsedFolders.delete(folderPath);
    }
    controllers.renderer.renderActiveVaultFilePane();
}

/**
 * Switches the active workspace tab after flushing unsaved changes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} tabId Target tab identifier.
 * @returns {Promise<void>}
 */
async function handleActivateTab(runtime, controllers, tabId) {
    const { state } = runtime;
    if (tabId === state.workspace.activeTabId) {
        return;
    }
    if (!(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }
    if (activateTab(state.workspace, tabId)) {
        await loadActiveTabFromBackend(runtime, controllers, false);
    }
}

/**
 * Closes every tab except `keepTabId`, saving first when the active tab will change.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} keepTabId Tab identifier to preserve.
 * @returns {Promise<void>}
 */
async function handleCloseOtherTabs(runtime, controllers, keepTabId) {
    const { state } = runtime;
    const switchedActive = keepTabId !== state.workspace.activeTabId;
    if (switchedActive && !(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }
    if (!closeOtherTabs(state.workspace, keepTabId)) {
        return;
    }
    if (switchedActive) {
        await loadActiveTabFromBackend(runtime, controllers, false);
    } else {
        pushTabsToShell(runtime, controllers);
    }
}

/**
 * Closes a tab, flushing edits first when closing the active tab.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} tabId Tab identifier to close.
 * @returns {Promise<void>}
 */
async function handleCloseTab(runtime, controllers, tabId) {
    const { state } = runtime;
    const isClosingActive = tabId === state.workspace.activeTabId;
    if (isClosingActive && !(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }
    const closed = closeTab(state.workspace, tabId);
    if (closed.closedActive) {
        await loadActiveTabFromBackend(runtime, controllers, false);
    } else {
        pushTabsToShell(runtime, controllers);
    }
}

/**
 * Navigates back (`-1`) or forward (`1`) within the active tab's document history stack.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} delta History offset (`-1` or `1`).
 * @returns {Promise<void>}
 */
async function handleNavigateHistory(runtime, controllers, delta) {
    if (!(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }
    const targetDocumentId = navigateTabHistory(runtime.state.workspace, delta);
    if (targetDocumentId !== null) {
        await loadActiveTabFromBackend(runtime, controllers, false);
    }
}

/**
 * Follows an interlink to `targetId` (and optional `blockId`) or reports an unresolved link notice.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetId Target document ID.
 * @param {string | null} blockId Optional target block ID.
 */
function handleNavigateLink(runtime, controllers, targetId, blockId) {
    if (!runtime.state.documentLookup.has(targetId)) {
        controllers.save.setNotice(`Unresolved interlink target: ${targetId}.`, "error");
        return;
    }
    void openDocumentById(runtime, controllers, targetId, blockId);
}

/**
 * Opens a new empty tab after saving any active edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function handleNewEmptyTab(runtime, controllers) {
    if (!(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }
    const createdTab = openNewEmptyTab(runtime.state.workspace);
    if (createdTab === null) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    await loadActiveTabFromBackend(runtime, controllers, false);
}

/**
 * Updates the per-device always-open-externally preference for a binary file extension.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} extension File extension identifier.
 * @param {boolean} enabled Desired preference flag.
 * @param {HTMLInputElement | null | undefined} checkboxElement Optional checkbox to revert on failure.
 * @returns {Promise<void>}
 */
async function handleToggleAlwaysOpenExternally(
    runtime,
    controllers,
    extension,
    enabled,
    checkboxElement
) {
    const { shell, state } = runtime;
    if (typeof shell.fileViews.setAlwaysOpenExternally !== "function") {
        return;
    }
    try {
        await shell.fileViews.setAlwaysOpenExternally(extension, Boolean(enabled));
        if (
            state.activeVaultFile &&
            "extension" in state.activeVaultFile &&
            state.activeVaultFile.extension === extension
        ) {
            state.activeVaultFile = {
                ...state.activeVaultFile,
                alwaysOpenExternally: Boolean(enabled),
            };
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
 * Loads the active tab's `.nom` document or vault file from the backend and updates workspace views.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} announceBlock Whether to post a status notice when scrolling to a deep-linked block.
 * @returns {Promise<void>}
 */
async function loadActiveTabFromBackend(runtime, controllers, announceBlock = false) {
    const { autocomplete, elements, shell, state, transport } = runtime;
    const activeTab = getActiveTab(state.workspace);
    if (activeTab !== null && activeTab.vaultFilePath) {
        await loadVaultFileIntoActiveTab(runtime, controllers, activeTab.vaultFilePath);
        return;
    }
    controllers.renderer.disposeActivePluginHost();
    state.activeVaultFile = null;
    state.rawTextEditor = null;

    if (activeTab === null || activeTab.documentId === null) {
        clearEmptyTabWorkspaceState(runtime, controllers);
        return;
    }

    try {
        const detail = await transport.getDocument(activeTab.documentId);
        controllers.save.clearAutoSaveTimer();
        controllers.save.clearRawValidationTimer();
        autocomplete.close();
        state.activeDetail = detail;
        state.activeInvalidNom = null;
        state.activeNomDiagnostic = null;
        state.draftDocument = cloneDocument(detail.document);
        state.highlightedBlockId = activeTab.highlightedBlockId;
        state.editMode = Boolean(activeTab.editMode);
        state.rawMode = Boolean(activeTab.rawMode);
        state.inlineTarget = null;
        state.inlineOriginDocument = null;
        state.inlineAutoSaved = false;
        controllers.reactive.hideExternalChangeBanner();
        if (elements.viewport) {
            elements.viewport.deleteConfirmGroup.hidden = true;
            elements.viewport.deleteDocButton.hidden = false;
            elements.viewport.moveFileForm.hidden = true;
        }
        for (const folderPath of collectAncestorFolders(detail.relativePath)) {
            state.collapsedFolders.delete(folderPath);
        }
        controllers.renderer.renderActiveWorkspace({ syncRawText: true });
        if (shell.getActivePanelViewId("left") === "search") {
            await controllers.explorer.applySearchAndFilter();
        }
        if (activeTab.highlightedBlockId !== null) {
            controllers.explorer.scrollToBlock(activeTab.highlightedBlockId);
            if (announceBlock) {
                controllers.save.setNotice(
                    `Opened ${detail.document.id}#${activeTab.highlightedBlockId}.`,
                    "info"
                );
            }
        }
    } catch (error) {
        const fallbackPath =
            state.documentLookup.get(activeTab.documentId)?.relativePath ??
            (state.activeDetail?.document?.id === activeTab.documentId
                ? state.activeDetail.relativePath
                : null);
        if (fallbackPath !== null && typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(fallbackPath);
                if (opened.kind === "invalid_nom") {
                    activeTab.documentId = null;
                    activeTab.vaultFilePath = opened.relativePath;
                    activeTab.rawMode = true;
                    displayOpenedInvalidNom(runtime, controllers, opened);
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
 * Resolves and renders a non-`.nom` vault file inside the currently active tab.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @returns {Promise<void>}
 */
async function loadVaultFileIntoActiveTab(runtime, controllers, relativePath) {
    if (typeof runtime.transport.openVaultFile !== "function") {
        return;
    }
    try {
        const opened = await runtime.transport.openVaultFile(relativePath);
        if (opened.kind === "native_nom") {
            await openDocumentById(runtime, controllers, opened.detail.document.id, null);
            return;
        }
        if (opened.kind === "invalid_nom") {
            displayOpenedInvalidNom(runtime, controllers, opened);
            return;
        }
        if (opened.kind === "external_open") {
            const outcome = await launchExternalVaultFile(runtime, opened);
            displayOpenedVaultFile(runtime, controllers, buildExternalFallbackFile(opened));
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
        displayOpenedVaultFile(runtime, controllers, opened);
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Opens a `.nom` document by ID in the current or a new workspace tab.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} documentId Stable document ID.
 * @param {string | null} blockId Optional block ID to highlight and scroll into view.
 * @param {{ inNewTab?: boolean }} openOptions Tab opening options.
 * @returns {Promise<void>}
 */
async function openDocumentById(runtime, controllers, documentId, blockId, openOptions = {}) {
    const { shell, state } = runtime;
    const inNewTab = Boolean(openOptions.inNewTab);
    const isSwitchingDocument =
        inNewTab ||
        state.activeInvalidNom !== null ||
        state.activeVaultFile !== null ||
        (state.activeDetail !== null && state.activeDetail.document.id !== documentId);
    if (isSwitchingDocument && !(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }

    shell.activateViewport("nom-workspace");
    const result = openDocumentInWorkspace(state.workspace, documentId, {
        blockId,
        inNewTab,
    });
    if (!result.opened) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    await loadActiveTabFromBackend(runtime, controllers, blockId !== null);
}

/**
 * Opens a fallback binary file tab when external OS launch fails for an `external_open` file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {OpenedExternalOpenFile} opened Original `openVaultFile` response.
 * @param {unknown} error External launch failure.
 * @param {{ inNewTab?: boolean }} openOptions Tab opening options.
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
    if (!(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }
    runtime.shell.activateViewport("nom-workspace");
    const fallbackTab = openVaultFileInWorkspace(runtime.state.workspace, relativePath, {
        inNewTab: Boolean(openOptions.inNewTab),
    });
    if (!fallbackTab.opened) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    displayOpenedVaultFile(runtime, controllers, buildExternalFallbackFile(opened));
    controllers.save.setNotice(formatErrorMessage(error), "error");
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
 * @param {{ inNewTab?: boolean }} openOptions Tab opening options.
 * @returns {Promise<void>}
 */
async function openVaultFileByPath(runtime, controllers, relativePath, openOptions = {}) {
    const { shell, state, transport } = runtime;
    if (typeof transport.openVaultFile !== "function") {
        return;
    }
    try {
        const opened = await transport.openVaultFile(relativePath);
        if (opened.kind === "native_nom") {
            await openDocumentById(
                runtime,
                controllers,
                opened.detail.document.id,
                null,
                openOptions
            );
            return;
        }
        if (opened.kind === "invalid_nom") {
            if (!(await controllers.save.ensureActiveChangesSaved())) {
                return;
            }
            shell.activateViewport("nom-workspace");
            const result = openVaultFileInWorkspace(state.workspace, relativePath, {
                inNewTab: Boolean(openOptions.inNewTab),
            });
            if (!result.opened) {
                controllers.save.setNotice("Maximum number of open tabs reached.", "error");
                return;
            }
            displayOpenedInvalidNom(runtime, controllers, opened);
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
        if (!(await controllers.save.ensureActiveChangesSaved())) {
            return;
        }
        shell.activateViewport("nom-workspace");
        const result = openVaultFileInWorkspace(state.workspace, relativePath, {
            inNewTab: Boolean(openOptions.inNewTab),
        });
        if (!result.opened) {
            controllers.save.setNotice("Maximum number of open tabs reached.", "error");
            return;
        }
        displayOpenedVaultFile(runtime, controllers, opened);
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Pushes the active workspace tab list and callbacks to the App Shell titlebar tab strip.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function pushTabsToShell(runtime, controllers) {
    const { shell, state } = runtime;
    if (shell.getActiveViewportId() !== "nom-workspace") {
        return;
    }
    const tabDescriptors = state.workspace.tabs.map((tab) => {
        const summary = tab.documentId ? state.documentLookup.get(tab.documentId) ?? null : null;
        const vaultFileLabel = tab.vaultFilePath
            ? splitFileNameStemExtension(extractVaultFileName(tab.vaultFilePath)).displayName ||
              tab.vaultFilePath
            : null;
        const title = summary
            ? summary.titlePlain || summary.id
            : vaultFileLabel ?? tab.documentId ?? "New tab";
        return {
            id: tab.id,
            title,
            tooltip: summary ? summary.relativePath : tab.vaultFilePath ?? title,
        };
    });
    shell.setTabsState({
        activeTabId: state.workspace.activeTabId,
        onActivate: (tabId) => {
            void handleActivateTab(runtime, controllers, tabId);
        },
        onClose: (tabId) => {
            void handleCloseTab(runtime, controllers, tabId);
        },
        onContextMenu: (tabId, event) => {
            if (
                shell.getActiveViewportId() !== "nom-workspace" ||
                shell.isModalOpen?.() ||
                runtime.contextMenuActions === null
            ) {
                return;
            }
            runtime.autocomplete.close();
            const items = buildTabMenuItems(tabId, {
                actions: runtime.contextMenuActions,
                canRevealInExplorer: Boolean(
                    shell.getPlatformCapabilities?.()?.revealInExplorerSupported
                ),
                state,
            });
            shell.showContextMenu(event.clientX, event.clientY, items);
        },
        onNewTab: () => {
            void handleNewEmptyTab(runtime, controllers);
        },
        tabs: tabDescriptors,
    });
}

/**
 * Updates disabled states on the viewport back and forward history navigation buttons.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function refreshHistoryButtons(runtime) {
    const viewport = runtime.elements.viewport;
    if (!viewport) {
        return;
    }
    const activeTab = getActiveTab(runtime.state.workspace);
    viewport.historyBackButton.disabled = !canNavigateBack(activeTab);
    viewport.historyForwardButton.disabled = !canNavigateForward(activeTab);
}

/**
 * Switches the active `.nom` document between read-only Display (`false`) and Edit (`true`) modes.
 * Persists pending changes before leaving Edit mode while preserving the active Raw toggle state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} nextEditMode Target editing flag (`false` for Display, `true` for Edit).
 * @returns {Promise<void>}
 */
async function setEditMode(runtime, controllers, nextEditMode) {
    const { autocomplete, elements, state } = runtime;
    if (
        typeof nextEditMode !== "boolean" ||
        nextEditMode === state.editMode ||
        (state.activeDetail === null && state.activeInvalidNom === null)
    ) {
        return;
    }
    if (!nextEditMode) {
        controllers.save.clearAutoSaveTimer();
        controllers.save.clearRawValidationTimer();
        controllers.inline.clearPendingInlineBlur();
        autocomplete.close();
        if (!(await controllers.save.ensureActiveChangesSaved())) {
            return;
        }
        state.inlineTarget = null;
        state.draftTitle = null;
        state.inlineOriginDocument = null;
        state.inlineAutoSaved = false;
        state.highlightedBlockId = null;
        const activeTab = getActiveTab(state.workspace);
        if (activeTab !== null) {
            activeTab.highlightedBlockId = null;
        }
        if (elements.viewport) {
            elements.viewport.moveFileForm.hidden = true;
        }
    }
    state.editMode = nextEditMode;
    setActiveTabEditMode(state.workspace, nextEditMode);
    controllers.renderer.renderActiveWorkspace({
        syncRawText: state.rawMode && !nextEditMode,
    });
}

/**
 * Toggles the active `.nom` document between rendered view (`false`) and Raw `.nom` source (`true`).
 * Refuses to deactivate Raw mode while a `.nom` syntax or validation error exists.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} nextRawMode Target raw source flag.
 * @returns {Promise<void>}
 */
async function setRawMode(runtime, controllers, nextRawMode) {
    const { autocomplete, state } = runtime;
    if (
        typeof nextRawMode !== "boolean" ||
        nextRawMode === state.rawMode ||
        (state.activeDetail === null && state.activeInvalidNom === null)
    ) {
        return;
    }
    controllers.save.clearAutoSaveTimer();
    controllers.save.clearRawValidationTimer();
    controllers.inline.clearPendingInlineBlur();
    autocomplete.close();

    if (state.editMode && !(await controllers.save.ensureActiveChangesSaved())) {
        return;
    }
    if (
        !nextRawMode &&
        (isRawModeLocked(state, controllers.save.isRawDirty()) || state.activeDetail === null)
    ) {
        state.rawMode = true;
        controllers.renderer.renderActiveWorkspace({
            scrollToError: true,
            syncRawText: false,
        });
        controllers.save.setNotice("Fix .nom syntax errors before leaving Raw mode.", "error");
        return;
    }

    state.inlineTarget = null;
    state.draftTitle = null;
    state.inlineOriginDocument = null;
    state.inlineAutoSaved = false;
    state.rawMode = nextRawMode;
    setActiveTabRawMode(state.workspace, nextRawMode);
    controllers.renderer.renderActiveWorkspace({ syncRawText: nextRawMode });
}
