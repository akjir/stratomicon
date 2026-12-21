// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Left/right panel views, file tree, quick switcher, create/folder/move drawers, and scrolling for `app-base`.
 */

import {
    cloneNomFile,
    computeHeadingNumbers,
    extractTitleFromRelativePath,
    validateEntityFilenameTitle,
} from "./editor_model.js";
import {
    cancelInlineFileRename,
    cancelInlineFolderRename,
    commitInlineFileRename,
    commitInlineFolderRename,
    moveFileToFolder,
    moveVaultFileToPath,
    renameVaultFolder,
    revealFileInExplorer,
    startInlineFileRename,
    startInlineFolderRename,
} from "./file_actions.js";
import { inlineToPlainText } from "./inline.js";
import {
    getBlockFieldString,
    instantiateTemplateRequest,
    scaffoldEntityRequest,
} from "./nom_ast_helpers.js";
import {
    formatBlockTypeLabel,
    renderBacklinks,
    renderBlockOutline,
    renderEntityList,
    renderOutgoingLinks,
    renderQuickSwitcherList,
    renderVaultFileTree,
} from "./views.js";
import { syncSearchDirectiveFilters } from "./workspace_dom.js";
import {
    filterQuickSwitcherEntities,
    focusAndPlaceCaret,
    formatErrorMessage,
    populateEntityCreateSelect,
} from "./workspace_helpers.js";
import {
    allocateUntitledEntityPath,
    buildVaultFileTree,
    collectAncestorFolders,
    collectFolderPaths,
    getActiveTab,
    openEntityInWorkspace,
    setActiveTabEditMode,
    setActiveTabRawMode,
} from "./workspace_model.js";

const MAX_CLIPBOARD_NOTICE_LABEL_LENGTH = 64;
const QUICK_SWITCHER_LIMIT = 14;

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBaseExplorerController} AppBaseExplorerController
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

/**
 * Creates the explorer, right-panel, quick-switcher, and drawer controller for `app-base`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime state and host handles.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseExplorerController}
 */
export function createExplorerController(runtime, controllers) {
    return {
        applySearchAndFilter: () => applySearchAndFilter(runtime, controllers),
        cancelInlineFileRename: () => cancelInlineFileRename(runtime, controllers),
        cancelInlineFolderRename: () => cancelInlineFolderRename(runtime, controllers),
        closeQuickSwitcher: () => closeQuickSwitcher(runtime),
        commitInlineFileRename: (relativePath, rawNextDisplayName, options = {}) =>
            commitInlineFileRename(runtime, controllers, relativePath, rawNextDisplayName, options),
        commitInlineFolderRename: (folderPath, rawNextFolderName, options = {}) =>
            commitInlineFolderRename(runtime, controllers, folderPath, rawNextFolderName, options),
        copyInterlinkToken: (token) => copyInterlinkToken(runtime, controllers, token),
        copyPlainText: (text, label = "text") => copyPlainText(runtime, controllers, text, label),
        createEmptyFileInFolder: (folderPath = "") =>
            createEmptyFileInFolder(runtime, controllers, folderPath),
        createFolderPath: (rawFolderPath) => createFolderPath(runtime, controllers, rawFolderPath),
        createFromTemplate: (templateDetail, paneId) =>
            createFromTemplate(runtime, controllers, templateDetail, paneId),
        handleCreateEntitySubmit: (event) =>
            handleCreateEntitySubmit(runtime, controllers, event),
        handleMoveEntitySubmit: (event, paneId) =>
            handleMoveEntitySubmit(runtime, controllers, event, paneId),
        moveFileToFolder: (sourceRelativePath, targetFolderPath) =>
            moveFileToFolder(runtime, controllers, sourceRelativePath, targetFolderPath),
        moveVaultFileToPath: (oldRelativePath, newRelativePath, options = {}) =>
            moveVaultFileToPath(runtime, controllers, oldRelativePath, newRelativePath, options),
        openCreateDrawer: (preset = "entity:document", folderPrefix = "") =>
            openCreateDrawer(runtime, preset, folderPrefix),
        openFolderDrawer: (folderPrefix = "") => openFolderDrawer(runtime, folderPrefix),
        openQuickSwitcher: () => openQuickSwitcher(runtime, controllers),
        rebuildLookupAndSelectors: () => rebuildLookupAndSelectors(runtime, controllers),
        renameVaultFolder: (oldFolderPath, newFolderName, options = {}) =>
            renameVaultFolder(runtime, controllers, oldFolderPath, newFolderName, options),
        renderFileTree: () => renderFileTree(runtime, controllers),
        revealFileInExplorer: (relativePath) =>
            revealFileInExplorer(runtime, controllers, relativePath),
        scrollToBlock: (blockId, paneId) => scrollToBlock(runtime, blockId, paneId),
        startInlineFileRename: (relativePath) =>
            startInlineFileRename(runtime, controllers, relativePath),
        startInlineFolderRename: (folderPath) =>
            startInlineFolderRename(runtime, controllers, folderPath),
        syncRightPanelViews: () => syncRightPanelViews(runtime, controllers),
        syncSearchFilters: () => syncSearchFilters(runtime, controllers),
        toggleCollapseAllFolders: () => toggleCollapseAllFolders(runtime, controllers),
        toggleFolderCollapsed: (folderPath) =>
            toggleFolderCollapsed(runtime, controllers, folderPath),
        updateQuickSwitcherList: () => updateQuickSwitcherList(runtime, controllers),
    };
}

/**
 * Queries the backend entity list using the active Search panel input and directive filter.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
async function applySearchAndFilter(runtime, controllers) {
    const searchElements = runtime.elements.search;
    if (!searchElements) {
        return;
    }
    try {
        const searchQuery = searchElements.searchInput.value.trim();
        const filter = {
            directive:
                runtime.state.filterDirective === "all" ? null : runtime.state.filterDirective,
            searchQuery: searchQuery.length > 0 ? searchQuery : null,
        };
        const filtered = await runtime.transport.listEntities(filter);
        const focusedPane = runtime.getFocusedPane();
        renderEntityList(
            searchElements.searchResultsList,
            filtered,
            focusedPane.activeDetail?.file.entity.id ?? null,
            (entityId, openInNewTab) => {
                void controllers.navigation.openEntityById(entityId, null, {
                    inNewTab: openInNewTab,
                });
            }
        );
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Closes the Quick Switcher overlay.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function closeQuickSwitcher(runtime) {
    runtime.state.quickSwitcherOpen = false;
    runtime.elements.quickSwitcher.quickSwitcherOverlay.hidden = true;
}

/**
 * Copies a `[[...]]` interlink token to the system clipboard or falls back to displaying it in the status bar.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} token Interlink token text.
 * @returns {Promise<void>}
 */
async function copyInterlinkToken(runtime, controllers, token) {
    if (runtime.disposed || typeof token !== "string" || token.length === 0) {
        return;
    }
    const copied = await writeTextToClipboard(runtime, token);
    if (runtime.disposed) {
        return;
    }
    if (copied) {
        controllers.save.setNotice(`Copied ${token}.`, "success");
        return;
    }
    controllers.save.setNotice(`Interlink token: ${token}`);
}

/**
 * Copies plain text to the system clipboard and posts a concise status notice.
 * Returns `true` when the clipboard write succeeded.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} text Plain text payload to copy.
 * @param {string} [label] Concise noun phrase describing copied content.
 * @returns {Promise<boolean>}
 */
async function copyPlainText(runtime, controllers, text, label = "text") {
    if (runtime.disposed) {
        return false;
    }
    const normalized = typeof text === "string" ? text : "";
    if (normalized.length === 0) {
        return false;
    }
    const safeLabel = normalizeClipboardNoticeLabel(label);
    const copied = await writeTextToClipboard(runtime, normalized);
    if (runtime.disposed) {
        return copied;
    }
    if (copied) {
        controllers.save.setNotice(`Copied ${safeLabel}.`, "success");
        return true;
    }
    controllers.save.setNotice("Clipboard access is unavailable.", "error");
    return false;
}

/**
 * Creates an untitled empty `.nom` file inside `folderPath` and focuses its inline title editor in the focused pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Relative folder prefix or empty string for vault root.
 * @returns {Promise<void>}
 */
async function createEmptyFileInFolder(runtime, controllers, folderPath = "") {
    const { elements, state, transport } = runtime;
    const targetPane = runtime.getFocusedPane();
    if (!(await controllers.save.ensureActiveChangesSaved(targetPane.paneId))) {
        return;
    }
    const relativePath = allocateUntitledEntityPath(state.allEntities, folderPath);
    const title = extractTitleFromRelativePath(relativePath);
    const request = scaffoldEntityRequest(state.activeSchema, "document", title, relativePath);
    try {
        const created = await transport.createEntity(request);
        if (elements.files) {
            elements.files.createDocDrawer.hidden = true;
            elements.files.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
            elements.files.createFolderDrawer.hidden = true;
            elements.files.explorerNewFolderButton.setAttribute("aria-expanded", "false");
        }
        await mountNewlyCreatedEntity(runtime, controllers, targetPane, created, {
            focusTitle: true,
        });
        controllers.save.setNotice(`Created empty file ${created.relativePath}.`, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Instantiates a new entity from `templateDetail` per `STRAT-DOC-008` in `app-base` and opens it in Edit mode.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {EntityDetail} templateDetail Loaded template entity detail.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function createFromTemplate(runtime, controllers, templateDetail, paneId) {
    const { state, transport } = runtime;
    const targetPane = runtime.getPane(paneId);
    if (!(await controllers.save.ensureActiveChangesSaved(targetPane.paneId))) {
        return;
    }
    const relativePath = allocateUntitledEntityPath(state.allEntities, "");
    const title = extractTitleFromRelativePath(relativePath);
    const request = instantiateTemplateRequest(
        templateDetail,
        state.activeSchema,
        title,
        relativePath
    );
    try {
        const created = await transport.createEntity(request);
        await mountNewlyCreatedEntity(runtime, controllers, targetPane, created, {
            focusTitle: true,
        });
        controllers.save.setNotice(
            `Created ${created.relativePath} from template ${templateDetail.title || templateDetail.file.entity.id}.`,
            "success"
        );
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Creates a new folder path in the vault, expands its ancestors, and rebuilds the explorer tree.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} rawFolderPath User-entered folder name or relative path.
 * @returns {Promise<void>}
 */
async function createFolderPath(runtime, controllers, rawFolderPath) {
    const { elements, state, transport } = runtime;
    const trimmed = String(rawFolderPath ?? "").trim();
    if (trimmed.length === 0) {
        controllers.save.setNotice("Enter a folder name or relative path first.", "error");
        return;
    }
    try {
        state.vaultFolders = await transport.createFolder(trimmed);
        if (elements.files) {
            elements.files.createFolderInput.value = "";
            elements.files.createFolderDrawer.hidden = true;
            elements.files.explorerNewFolderButton.setAttribute("aria-expanded", "false");
        }
        uncollapseAncestorFolders(state, `${trimmed}/placeholder.nom`);
        rebuildLookupAndSelectors(runtime, controllers);
        controllers.save.setNotice(`Created folder ${trimmed}.`, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Handles submission of the left-panel Create Entity / Template drawer form in the focused pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {SubmitEvent} event Form submit event.
 * @returns {Promise<void>}
 */
async function handleCreateEntitySubmit(runtime, controllers, event) {
    const { elements, state, transport } = runtime;
    event.preventDefault();
    const targetPane = runtime.getFocusedPane();
    if (!elements.files || !(await controllers.save.ensureActiveChangesSaved(targetPane.paneId))) {
        return;
    }
    const resolved = resolveCreateEntityInputs(runtime, controllers);
    if (resolved === null) {
        return;
    }
    try {
        /** @type {CreateEntityRequest} */
        let request;
        if (resolved.selection.startsWith("template:")) {
            const templateId = resolved.selection.slice("template:".length);
            const templateDetail = await transport.getEntity(templateId);
            request = instantiateTemplateRequest(
                templateDetail,
                state.activeSchema,
                resolved.title,
                resolved.relativePath
            );
        } else {
            const directive = resolved.selection.startsWith("entity:")
                ? resolved.selection.slice("entity:".length)
                : "document";
            request = scaffoldEntityRequest(
                state.activeSchema,
                directive,
                resolved.title,
                resolved.relativePath
            );
        }
        const created = await transport.createEntity(request);
        elements.files.createTitleInput.value = "";
        elements.files.createPathInput.value = "";
        elements.files.createDocDrawer.hidden = true;
        elements.files.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
        await mountNewlyCreatedEntity(runtime, controllers, targetPane, created, {
            focusTitle: false,
        });
        controllers.save.setNotice(`Created ${created.relativePath}.`, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Handles submission of `paneId`'s viewport Move / Rename path form while preserving the stable entity ID.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {SubmitEvent} event Form submit event.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @returns {Promise<void>}
 */
async function handleMoveEntitySubmit(runtime, controllers, event, paneId) {
    const pane = runtime.getPane(paneId);
    const { state, transport } = runtime;
    event.preventDefault();
    if (
        pane.activeDetail === null ||
        !pane.viewport ||
        !(await controllers.save.ensureActiveChangesSaved(pane.paneId))
    ) {
        return;
    }
    try {
        const moved = await transport.moveEntity(
            pane.activeDetail.file.entity.id,
            pane.viewport.movePathInput.value.trim()
        );
        pane.activeDetail = moved;
        pane.draftFile = cloneNomFile(moved.file);
        pane.draftTitle = null;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        state.stats = moved.stats;
        pane.viewport.moveFileForm.hidden = true;
        uncollapseAncestorFolders(state, moved.relativePath);
        await controllers.save.refreshCatalogAndStats();
        controllers.save.refreshStatsBar();
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        controllers.save.syncSiblingPaneAfterEntitySave(pane, moved);
        controllers.save.setNotice(
            `Moved file to ${moved.relativePath}. Stable ID ${moved.file.entity.id} and all interlinks preserved.`,
            "success"
        );
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Activates and renders a newly created `.nom` entity in `targetPane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {import("./workspace_model.js").AppBasePaneRuntime} targetPane Destination viewport pane.
 * @param {EntityDetail} created Created entity detail returned by core.
 * @param {{ focusTitle: boolean }} options Focus preference after creation.
 * @returns {Promise<void>}
 */
async function mountNewlyCreatedEntity(runtime, controllers, targetPane, created, options) {
    const { shell, state } = runtime;
    shell.activateViewport("nom-workspace");
    openEntityInWorkspace(state.workspace, created.file.entity.id, {
        blockId: null,
        paneId: targetPane.paneId,
    });
    setActiveTabEditMode(state.workspace, true, targetPane.paneId);
    setActiveTabRawMode(state.workspace, false, targetPane.paneId);

    targetPane.activeDetail = created;
    targetPane.activeInvalidNom = null;
    targetPane.activeNomDiagnostic = null;
    targetPane.activeLayer2Validation = created.validation ?? null;
    targetPane.activeRulesetErrors = created.rulesetErrors ?? [];
    targetPane.activeVaultFile = null;
    targetPane.rawTextEditor = null;
    controllers.renderer.disposeActivePluginHost(targetPane.paneId);
    controllers.save.clearRawValidationTimer(targetPane.paneId);
    targetPane.draftFile = cloneNomFile(created.file);
    targetPane.draftTitle = options.focusTitle
        ? created.title || extractTitleFromRelativePath(created.relativePath)
        : null;
    targetPane.inlineOriginFile = cloneNomFile(created.file);
    targetPane.inlineAutoSaved = false;
    state.stats = created.stats;
    targetPane.editMode = true;
    targetPane.rawMode = false;
    const firstBlock = created.file.entity.blocks[0] ?? null;
    targetPane.inlineTarget = options.focusTitle
        ? { kind: "title" }
        : firstBlock
          ? { blockId: firstBlock.id, focusHint: null, kind: "block" }
          : null;
    uncollapseAncestorFolders(state, created.relativePath);
    await controllers.save.refreshCatalogAndStats();
    controllers.save.refreshStatsBar();
    controllers.renderer.renderActiveWorkspace(targetPane.paneId, {
        focusInlineTarget: true,
        syncRawText: true,
    });
    runtime.markSessionStateDirty();
}

/**
 * Sanitizes a clipboard notice noun phrase by stripping ASCII/C1 control characters and bounding length.
 * @param {unknown} rawLabel Caller-supplied label noun phrase.
 * @returns {string}
 */
function normalizeClipboardNoticeLabel(rawLabel) {
    if (typeof rawLabel !== "string") {
        return "text";
    }
    const scanLimit = Math.min(rawLabel.length, 256);
    let cleaned = "";
    for (let index = 0; index < scanLimit; index += 1) {
        const code = rawLabel.charCodeAt(index);
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
            continue;
        }
        cleaned += rawLabel[index];
        if (cleaned.length >= MAX_CLIPBOARD_NOTICE_LABEL_LENGTH) {
            break;
        }
    }
    const trimmed = cleaned.trim();
    return trimmed.length > 0 ? trimmed : "text";
}

/**
 * Opens the left-panel Create Entity drawer with optional entity/template preset and folder prefix.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} preset Optional preset (`"entity:<directive>"` or `"template:<id>"`).
 * @param {string} folderPrefix Optional relative folder prefix.
 */
function openCreateDrawer(runtime, preset = "entity:document", folderPrefix = "") {
    runtime.shell.activatePanelView("left", "files");
    const filesElements = runtime.elements.files;
    if (!filesElements) {
        return;
    }
    filesElements.createFolderDrawer.hidden = true;
    filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "false");
    filesElements.createDocDrawer.hidden = false;
    filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "true");
    if (preset) {
        filesElements.createTemplateSelect.value = preset;
    }
    filesElements.createPathInput.value = folderPrefix ? `${folderPrefix}/` : "";
    focusAndPlaceCaret(filesElements.createTitleInput);
}

/**
 * Opens the left-panel Create Folder drawer with an optional parent folder prefix.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} folderPrefix Optional parent folder prefix.
 */
function openFolderDrawer(runtime, folderPrefix = "") {
    runtime.shell.activatePanelView("left", "files");
    const filesElements = runtime.elements.files;
    if (!filesElements) {
        return;
    }
    filesElements.createDocDrawer.hidden = true;
    filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
    filesElements.createFolderDrawer.hidden = false;
    filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "true");
    filesElements.createFolderInput.value = folderPrefix ? `${folderPrefix}/` : "";
    focusAndPlaceCaret(filesElements.createFolderInput);
}

/**
 * Opens and focuses the Quick Switcher modal overlay.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function openQuickSwitcher(runtime, controllers) {
    const { autocomplete, elements, state } = runtime;
    autocomplete.close();
    state.quickSwitcherOpen = true;
    state.quickSwitcherIndex = 0;
    elements.quickSwitcher.quickSwitcherInput.value = "";
    elements.quickSwitcher.quickSwitcherOverlay.hidden = false;
    updateQuickSwitcherList(runtime, controllers);
    focusAndPlaceCaret(elements.quickSwitcher.quickSwitcherInput);
}

/**
 * Rebuilds the `entityLookup` map, nested file tree model, create-entity dropdown, search filters, and explorer view.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function rebuildLookupAndSelectors(runtime, controllers) {
    const { documentObject, elements, state } = runtime;
    const lookup = new Map();
    for (const summary of state.allEntities) {
        lookup.set(summary.id, summary);
    }
    state.entityLookup = lookup;
    state.fileTree = buildVaultFileTree(
        state.allEntities,
        state.vaultFolders,
        state.vaultFiles
    );
    if (elements.files) {
        populateEntityCreateSelect(
            documentObject,
            elements.files.createTemplateSelect,
            state.activeSchema,
            state.allEntities
        );
    }
    syncSearchFilters(runtime, controllers);
    renderFileTree(runtime, controllers);
}

/**
 * Renders the left-panel hierarchical vault file tree reflecting the focused pane's active file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function renderFileTree(runtime, controllers) {
    const filesElements = runtime.elements.files;
    if (!filesElements) {
        return;
    }
    const { state } = runtime;
    const focusedPane = runtime.getFocusedPane();
    renderVaultFileTree(
        filesElements.documentList,
        state.fileTree,
        {
            activeEntityId: focusedPane.activeDetail?.file.entity.id ?? null,
            activeInvalidNomPath: focusedPane.activeInvalidNom?.relativePath ?? null,
            activeVaultFilePath: focusedPane.activeVaultFile?.relativePath ?? null,
            collapsedFolders: state.collapsedFolders,
            renamingFilePath: state.renamingFilePath,
            renamingFolderPath: state.renamingFolderPath,
        },
        {
            onCancelFolderRename: () => {
                cancelInlineFolderRename(runtime, controllers);
            },
            onCancelRename: () => {
                cancelInlineFileRename(runtime, controllers);
            },
            onCommitFolderRename: (folderPath, nextFolderName, options) => {
                void commitInlineFolderRename(
                    runtime,
                    controllers,
                    folderPath,
                    nextFolderName,
                    options
                );
            },
            onCommitRename: (relativePath, nextDisplayName, options) => {
                void commitInlineFileRename(
                    runtime,
                    controllers,
                    relativePath,
                    nextDisplayName,
                    options
                );
            },
            onSelectEntity: (entityId, openInNewTab) => {
                void controllers.navigation.openEntityById(entityId, null, {
                    inNewTab: openInNewTab,
                });
            },
            onSelectVaultFile: (relativePath, openInNewTab) => {
                void controllers.navigation.openVaultFileByPath(relativePath, {
                    inNewTab: openInNewTab,
                });
            },
            onStartFileDrag: (event, itemElement, fileDescriptor) => {
                if (
                    state.renamingFilePath !== null ||
                    state.renamingFolderPath !== null ||
                    state.isCommittingRename
                ) {
                    return;
                }
                runtime.fileDragController?.beginDrag(event, {
                    displayName: fileDescriptor.displayName,
                    itemElement,
                    onDropToFolder: (sourceRelativePath, targetFolderPath) => {
                        void moveFileToFolder(
                            runtime,
                            controllers,
                            sourceRelativePath,
                            targetFolderPath
                        );
                    },
                    relativePath: fileDescriptor.relativePath,
                });
            },
            onStartFolderRename: (folderPath) => {
                startInlineFolderRename(runtime, controllers, folderPath);
            },
            onStartRename: (relativePath) => {
                startInlineFileRename(runtime, controllers, relativePath);
            },
            onToggleFolder: (folderPath) => {
                toggleFolderCollapsed(runtime, controllers, folderPath);
            },
            shouldSuppressClick: () => Boolean(runtime.fileDragController?.shouldSuppressClick()),
        }
    );
    updateCollapseFoldersButton(runtime);
}

/**
 * Validates and resolves payload fields from the Create Entity drawer inputs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {{ relativePath: string | null, selection: string, title: string } | null}
 */
function resolveCreateEntityInputs(runtime, controllers) {
    const filesElements = runtime.elements.files;
    const rawTitle = filesElements.createTitleInput.value.trim();
    const rawRelativePath = filesElements.createPathInput.value.trim();
    const hasFullExplicitPath = rawRelativePath.length > 0 && !rawRelativePath.endsWith("/");
    let resolvedRelativePath = hasFullExplicitPath ? rawRelativePath : null;
    let resolvedTitle = rawTitle;

    if (!hasFullExplicitPath) {
        const titleCheck = validateEntityFilenameTitle(rawTitle);
        if (!titleCheck.valid) {
            controllers.save.setNotice(titleCheck.message, "error");
            return null;
        }
        resolvedTitle = titleCheck.trimmed;
        if (rawRelativePath.endsWith("/")) {
            resolvedRelativePath = `${rawRelativePath}${titleCheck.trimmed}.nom`;
        }
    }

    const selection = filesElements.createTemplateSelect.value || "entity:document";
    return {
        relativePath: resolvedRelativePath,
        selection,
        title: resolvedTitle,
    };
}

/**
 * Smoothly scrolls a rendered building block card into view inside `paneId`'s display workspace.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} blockId Target block ID.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
function scrollToBlock(runtime, blockId, paneId) {
    const viewport = runtime.getPane(paneId).viewport;
    if (!blockId || !viewport) {
        return;
    }
    const selector = `[data-block-id="${blockId}"]`;
    const targetCard = viewport.displayBlocks.querySelector?.(selector) ?? null;
    if (targetCard && typeof targetCard.scrollIntoView === "function") {
        targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
    }
}

/**
 * Updates the right-panel incoming Backlinks list and count badge from the focused pane's entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {EntityDetail | null} detail Focused pane entity detail record.
 */
function syncBacklinksView(runtime, controllers, detail) {
    const backlinksElements = runtime.elements.backlinks;
    if (!backlinksElements) {
        return;
    }
    const allBacklinks = detail?.backlinks ?? [];
    const needle = runtime.state.backlinksFilter.trim().toLowerCase();
    const filtered =
        needle.length === 0
            ? allBacklinks
            : allBacklinks.filter(
                  (entry) =>
                      String(entry.sourceTitlePlain || entry.sourceEntityId)
                          .toLowerCase()
                          .includes(needle) ||
                      String(entry.sourceRelativePath ?? "").toLowerCase().includes(needle)
              );
    backlinksElements.countNode.textContent = String(allBacklinks.length);
    if (detail === null) {
        backlinksElements.listNode.replaceChildren();
        return;
    }
    renderBacklinks(backlinksElements.listNode, filtered, (targetId, blockId) => {
        controllers.navigation.handleNavigateLink(targetId, blockId);
    });
}

/**
 * Updates the right-panel Outgoing Interlinks list and count badge from the focused pane's entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {EntityDetail | null} detail Focused pane entity detail record.
 */
function syncOutgoingLinksView(runtime, controllers, detail) {
    const outgoingElements = runtime.elements.outgoing;
    if (!outgoingElements) {
        return;
    }
    const allOutgoing = detail?.outgoingLinks ?? [];
    const needle = runtime.state.outgoingFilter.trim().toLowerCase();
    const filtered =
        needle.length === 0
            ? allOutgoing
            : allOutgoing.filter(
                  (entry) =>
                      String(entry.targetTitlePlain || entry.targetEntityId)
                          .toLowerCase()
                          .includes(needle) ||
                      String(entry.sourceField ?? "").toLowerCase().includes(needle)
              );
    outgoingElements.countNode.textContent = String(allOutgoing.length);
    if (detail === null) {
        outgoingElements.listNode.replaceChildren();
        return;
    }
    renderOutgoingLinks(outgoingElements.listNode, filtered, (targetId, blockId) => {
        controllers.navigation.handleNavigateLink(targetId, blockId);
    });
}

/**
 * Updates the right-panel Blocks Outline list and count badge from the focused pane's entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {import("./workspace_model.js").AppBasePaneRuntime} focusedPane Currently focused viewport pane.
 */
function syncOutlineView(runtime, controllers, focusedPane) {
    const outlineElements = runtime.elements.outline;
    if (!outlineElements) {
        return;
    }
    const detail = focusedPane.activeDetail;
    const allBlocks =
        detail === null
            ? []
            : focusedPane.draftFile?.entity.blocks ?? detail.file.entity.blocks;
    const headingNumbers = computeHeadingNumbers(allBlocks);
    const needle = runtime.state.outlineFilter.trim().toLowerCase();
    const filtered =
        needle.length === 0
            ? allBlocks
            : allBlocks.filter((block) => {
                  const headingPlain =
                      block.directive === "heading"
                          ? inlineToPlainText(getBlockFieldString(block, "text", "")).toLowerCase()
                          : "";
                  const headingNumber = (headingNumbers.get(block.id) ?? "").toLowerCase();
                  return (
                      String(block.id ?? "").toLowerCase().includes(needle) ||
                      String(block.directive ?? "").toLowerCase().includes(needle) ||
                      formatBlockTypeLabel(block).toLowerCase().includes(needle) ||
                      headingPlain.includes(needle) ||
                      headingNumber.includes(needle)
                  );
              });
    outlineElements.countNode.textContent = String(allBlocks.length);
    if (detail === null) {
        outlineElements.listNode.replaceChildren();
        return;
    }
    renderBlockOutline(
        outlineElements.listNode,
        filtered,
        focusedPane.highlightedBlockId,
        (blockId) => {
            toggleOutlineBlockHighlight(runtime, controllers, blockId);
        },
        headingNumbers
    );
}

/**
 * Synchronizes all mounted right-panel views (Backlinks, Outgoing links, Blocks outline) to the focused pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function syncRightPanelViews(runtime, controllers) {
    const focusedPane = runtime.getFocusedPane();
    syncBacklinksView(runtime, controllers, focusedPane.activeDetail);
    syncOutgoingLinksView(runtime, controllers, focusedPane.activeDetail);
    syncOutlineView(runtime, controllers, focusedPane);
}

/**
 * Synchronizes the dynamic Search directive filter bar from `state.activeSchema`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function syncSearchFilters(runtime, controllers) {
    const searchElements = runtime.elements.search;
    if (!searchElements?.filterRow) {
        return;
    }
    const { documentObject, state } = runtime;
    const validDirectives = new Set(
        (state.activeSchema?.entityRules ?? []).map((rule) => rule.directive)
    );
    if (state.filterDirective !== "all" && !validDirectives.has(state.filterDirective)) {
        state.filterDirective = "all";
    }
    syncSearchDirectiveFilters(
        documentObject,
        searchElements.filterRow,
        state.activeSchema,
        state.filterDirective,
        (directive) => {
            state.filterDirective = directive;
            syncSearchFilters(runtime, controllers);
            void applySearchAndFilter(runtime, controllers);
            runtime.markSessionStateDirty();
        }
    );
}

/**
 * Collapses all folders when any are expanded, or expands all folders when all are collapsed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function toggleCollapseAllFolders(runtime, controllers) {
    const { state } = runtime;
    const allFolderPaths = collectFolderPaths(state.fileTree);
    const allCollapsed =
        allFolderPaths.length > 0 &&
        allFolderPaths.every((folderPath) => state.collapsedFolders.has(folderPath));
    state.collapsedFolders.clear();
    if (!allCollapsed) {
        for (const folderPath of allFolderPaths) {
            state.collapsedFolders.add(folderPath);
        }
    }
    renderFileTree(runtime, controllers);
    runtime.markSessionStateDirty();
}

/**
 * Toggles the collapsed state of a single folder in the file tree and re-renders.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Relative folder path.
 */
function toggleFolderCollapsed(runtime, controllers, folderPath) {
    if (runtime.state.collapsedFolders.has(folderPath)) {
        runtime.state.collapsedFolders.delete(folderPath);
    } else {
        runtime.state.collapsedFolders.add(folderPath);
    }
    updateCollapseFoldersButton(runtime);
    renderFileTree(runtime, controllers);
    runtime.markSessionStateDirty();
}

/**
 * Toggles the focused pane viewport and outline highlight for `blockId`, scrolling into view on select.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} blockId Target building block ID.
 */
function toggleOutlineBlockHighlight(runtime, controllers, blockId) {
    const focusedPane = runtime.getFocusedPane();
    const nextBlockId = focusedPane.highlightedBlockId === blockId ? null : blockId;
    focusedPane.highlightedBlockId = nextBlockId;
    const activeTab = getActiveTab(runtime.state.workspace, focusedPane.paneId);
    if (activeTab !== null) {
        activeTab.highlightedBlockId = nextBlockId;
    }
    controllers.renderer.renderActiveWorkspace(focusedPane.paneId);
    if (nextBlockId !== null) {
        scrollToBlock(runtime, nextBlockId, focusedPane.paneId);
    }
    runtime.markSessionStateDirty();
}

/**
 * Expands every ancestor folder of `relativePath` in the explorer tree.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} relativePath Vault-relative file path.
 */
function uncollapseAncestorFolders(state, relativePath) {
    for (const folderPath of collectAncestorFolders(relativePath)) {
        state.collapsedFolders.delete(folderPath);
    }
}

/**
 * Synchronizes the label, tooltip, and `data-collapsed` attribute of the collapse-all-folders button.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
function updateCollapseFoldersButton(runtime) {
    const filesElements = runtime.elements.files;
    if (!filesElements) {
        return;
    }
    const allFolderPaths = collectFolderPaths(runtime.state.fileTree);
    const allCollapsed =
        allFolderPaths.length > 0 &&
        allFolderPaths.every((folderPath) => runtime.state.collapsedFolders.has(folderPath));
    filesElements.toggleCollapseFoldersButton.dataset.collapsed = String(allCollapsed);
    const label = allCollapsed ? "Expand all folders" : "Collapse all folders";
    filesElements.toggleCollapseFoldersButton.title = label;
    filesElements.toggleCollapseFoldersButton.setAttribute("aria-label", label);
}

/**
 * Refreshes the filtered Quick Switcher candidate list and active selection highlight.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function updateQuickSwitcherList(runtime, controllers) {
    const { elements, state } = runtime;
    const query = elements.quickSwitcher.quickSwitcherInput.value ?? "";
    state.quickSwitcherCandidates = filterQuickSwitcherEntities(
        state.allEntities,
        query,
        QUICK_SWITCHER_LIMIT
    );
    state.quickSwitcherIndex = Math.min(
        state.quickSwitcherIndex,
        Math.max(0, state.quickSwitcherCandidates.length - 1)
    );
    renderQuickSwitcherList(
        elements.quickSwitcher.quickSwitcherList,
        state.quickSwitcherCandidates,
        state.quickSwitcherIndex,
        (entityId, openInNewTab) => {
            closeQuickSwitcher(runtime);
            void controllers.navigation.openEntityById(entityId, null, {
                inNewTab: openInNewTab,
            });
        }
    );
}

/**
 * Writes text to the system clipboard via `shell.copyText` (falling back to Web Clipboard in standalone tests).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} text Verbatim text payload.
 * @returns {Promise<boolean>}
 */
async function writeTextToClipboard(runtime, text) {
    if (typeof runtime.shell?.copyText === "function") {
        try {
            return Boolean(await runtime.shell.copyText(text));
        } catch {
            return false;
        }
    }
    const writeText = runtime.globalObject?.navigator?.clipboard?.writeText;
    if (typeof writeText === "function") {
        try {
            await writeText.call(runtime.globalObject.navigator.clipboard, text);
            return true;
        } catch {
            // Fall through and report unavailable clipboard.
        }
    }
    return false;
}
