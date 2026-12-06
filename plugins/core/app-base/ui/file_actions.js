// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault file and folder move, sidepanel inline rename (with hidden file extensions),
 * and desktop explorer reveal actions for `app-base` across single and split panes.
 */

import { cloneDocument, extractTitleFromRelativePath } from "./editor_model.js";
import {
    buildMovedVaultFilePath,
    buildRenamedVaultFilePath,
    extractVaultFileName,
    focusAndSelectText,
    formatErrorMessage,
    isPathInsideFolder,
    rewriteFolderPrefix,
    splitFileNameStemExtension,
    validateVaultFileNameStem,
    validateVaultFolderName,
} from "./workspace_helpers.js";
import {
    collectAncestorFolders,
    parentFolderPath,
    remapCollapsedFoldersForRename,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
} from "./workspace_model.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_model.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_model.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_model.js").AppBaseState} AppBaseState
 */

/**
 * Exits inline sidepanel file renaming cleanly without mutating disk state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function cancelInlineFileRename(runtime, controllers) {
    if (runtime.state.renamingFilePath === null) {
        return;
    }
    runtime.state.renamingFilePath = null;
    controllers.explorer.renderFileTree();
}

/**
 * Exits inline sidepanel folder renaming cleanly without mutating disk state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function cancelInlineFolderRename(runtime, controllers) {
    if (runtime.state.renamingFolderPath === null) {
        return;
    }
    runtime.state.renamingFolderPath = null;
    controllers.explorer.renderFileTree();
}

/**
 * Validates and commits an inline sidepanel file rename while preserving hidden file extensions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Original vault-relative file path.
 * @param {string} rawNextDisplayName User-entered extension-free file name stem.
 * @param {{ fromBlur?: boolean }} [options] Commit trigger metadata.
 * @returns {Promise<boolean>}
 */
export async function commitInlineFileRename(
    runtime,
    controllers,
    relativePath,
    rawNextDisplayName,
    options = {}
) {
    const { state } = runtime;
    const fromBlur = Boolean(options.fromBlur);
    if (state.renamingFilePath !== relativePath || state.isCommittingRename) {
        return false;
    }
    if (fromBlur && runtime.shell.isContextMenuOpen?.()) {
        return false;
    }

    const currentStem = splitFileNameStemExtension(extractVaultFileName(relativePath)).displayName;
    const trimmed = String(rawNextDisplayName ?? "").trim();
    if (trimmed.length === 0 || trimmed === currentStem) {
        cancelInlineFileRename(runtime, controllers);
        return false;
    }

    const validation = validateVaultFileNameStem(trimmed);
    if (!validation.valid) {
        controllers.save.setNotice(validation.message, "error");
        if (fromBlur) {
            cancelInlineFileRename(runtime, controllers);
        }
        return false;
    }

    const nextRelativePath = buildRenamedVaultFilePath(relativePath, validation.trimmed);
    if (nextRelativePath === null || nextRelativePath === relativePath) {
        cancelInlineFileRename(runtime, controllers);
        return false;
    }
    return moveVaultFileToPath(runtime, controllers, relativePath, nextRelativePath, {
        actionVerb: "Renamed",
        keepRenameOnError: !fromBlur,
    });
}

/**
 * Validates and commits an inline sidepanel folder rename inside its current parent directory.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Original normalized relative folder path.
 * @param {string} rawNextFolderName User-entered folder name segment.
 * @param {{ fromBlur?: boolean }} [options] Commit trigger metadata.
 * @returns {Promise<boolean>}
 */
export async function commitInlineFolderRename(
    runtime,
    controllers,
    folderPath,
    rawNextFolderName,
    options = {}
) {
    const { state } = runtime;
    const fromBlur = Boolean(options.fromBlur);
    if (state.renamingFolderPath !== folderPath || state.isCommittingRename) {
        return false;
    }
    if (fromBlur && runtime.shell.isContextMenuOpen?.()) {
        return false;
    }

    const currentName = extractVaultFileName(folderPath);
    const trimmed = String(rawNextFolderName ?? "").trim();
    if (trimmed === currentName || (trimmed.length === 0 && fromBlur)) {
        cancelInlineFolderRename(runtime, controllers);
        return false;
    }

    const validation = validateVaultFolderName(trimmed);
    if (!validation.valid) {
        controllers.save.setNotice(validation.message, "error");
        if (fromBlur) {
            cancelInlineFolderRename(runtime, controllers);
        }
        return false;
    }

    return renameVaultFolder(runtime, controllers, folderPath, validation.trimmed, {
        keepRenameOnError: !fromBlur,
    });
}

/**
 * Moves `sourceRelativePath` into `targetFolderPath` (empty string for vault root) via CoreApi.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} sourceRelativePath Current normalized relative file path.
 * @param {string} targetFolderPath Destination relative folder path (empty string for vault root).
 * @returns {Promise<boolean>}
 */
export async function moveFileToFolder(runtime, controllers, sourceRelativePath, targetFolderPath) {
    const nextRelativePath = buildMovedVaultFilePath(sourceRelativePath, targetFolderPath);
    if (nextRelativePath === null || nextRelativePath === sourceRelativePath) {
        return false;
    }
    return moveVaultFileToPath(runtime, controllers, sourceRelativePath, nextRelativePath, {
        actionVerb: "Moved",
        keepRenameOnError: false,
    });
}

/**
 * Moves or renames any `.nom` or non-`.nom` vault file safely through permissioned CoreApi transport.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} oldRelativePath Source normalized relative file path.
 * @param {string} newRelativePath Destination normalized relative file path.
 * @param {{ actionVerb?: string, keepRenameOnError?: boolean }} [options] UI feedback options.
 * @returns {Promise<boolean>}
 */
export async function moveVaultFileToPath(
    runtime,
    controllers,
    oldRelativePath,
    newRelativePath,
    options = {}
) {
    const { state } = runtime;
    if (
        !oldRelativePath ||
        !newRelativePath ||
        oldRelativePath === newRelativePath ||
        state.isCommittingRename
    ) {
        return false;
    }

    for (const pane of runtime.getVisiblePanes()) {
        const isMovingPaneResource =
            pane.activeDetail?.relativePath === oldRelativePath ||
            pane.activeInvalidNom?.relativePath === oldRelativePath ||
            pane.activeVaultFile?.relativePath === oldRelativePath;
        if (
            isMovingPaneResource &&
            !(await controllers.save.ensureActiveChangesSaved(pane.paneId))
        ) {
            return false;
        }
    }

    const expectedGeneration = state.vaultGeneration;
    state.isCommittingRename = true;
    try {
        const moved = await invokePluginMoveVaultFile(runtime, oldRelativePath, newRelativePath);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        state.renamingFilePath = null;
        uncollapseAncestorFolders(state, moved.newRelativePath);
        syncWorkspaceAfterVaultFileMove(runtime, moved);

        await controllers.save.refreshCatalogAndStats();
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        controllers.save.refreshStatsBar();
        rerenderVisiblePanesAfterMove(runtime, controllers);
        const verb = options.actionVerb || "Moved";
        controllers.save.setNotice(`${verb} file to ${moved.newRelativePath}.`, "success");
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
            if (!options.keepRenameOnError && state.renamingFilePath !== null) {
                state.renamingFilePath = null;
                controllers.explorer.renderFileTree();
            }
        }
        return false;
    } finally {
        state.isCommittingRename = false;
    }
}

/**
 * Renames a folder in place through permissioned CoreApi transport and synchronizes workspace paths.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} oldFolderPath Current normalized relative folder path.
 * @param {string} newFolderName Validated target single folder name segment.
 * @param {{ keepRenameOnError?: boolean }} [options] UI feedback options.
 * @returns {Promise<boolean>}
 */
export async function renameVaultFolder(
    runtime,
    controllers,
    oldFolderPath,
    newFolderName,
    options = {}
) {
    const { state } = runtime;
    if (!oldFolderPath || !newFolderName || state.isCommittingRename) {
        return false;
    }

    for (const pane of runtime.getVisiblePanes()) {
        const isRenamingPaneResource =
            isPathInsideFolder(pane.activeDetail?.relativePath, oldFolderPath) ||
            isPathInsideFolder(pane.activeInvalidNom?.relativePath, oldFolderPath) ||
            isPathInsideFolder(pane.activeVaultFile?.relativePath, oldFolderPath);
        if (
            isRenamingPaneResource &&
            !(await controllers.save.ensureActiveChangesSaved(pane.paneId))
        ) {
            return false;
        }
    }

    const expectedGeneration = state.vaultGeneration;
    state.isCommittingRename = true;
    try {
        const renamed = await invokePluginRenameFolder(runtime, oldFolderPath, newFolderName);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        state.renamingFolderPath = null;
        remapCollapsedFoldersForRename(
            state.collapsedFolders,
            renamed.oldRelativePath,
            renamed.newRelativePath
        );
        uncollapseAncestorFolders(state, renamed.newRelativePath);
        syncWorkspaceAfterFolderRename(runtime, renamed.oldRelativePath, renamed.newRelativePath);
        state.vaultFolders = renamed.folders;

        await controllers.save.refreshCatalogAndStats();
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        await refreshActiveDocumentsAfterFolderRename(runtime, controllers, expectedGeneration);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        controllers.save.refreshStatsBar();
        rerenderVisiblePanesAfterMove(runtime, controllers);
        controllers.save.setNotice(`Renamed folder to ${renamed.newRelativePath}.`, "success");
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
            if (!options.keepRenameOnError && state.renamingFolderPath !== null) {
                state.renamingFolderPath = null;
                controllers.explorer.renderFileTree();
            }
        }
        return false;
    } finally {
        state.isCommittingRename = false;
    }
}

/**
 * Reveals a verified vault file inside the desktop operating system file explorer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @returns {Promise<void>}
 */
export async function revealFileInExplorer(runtime, controllers, relativePath) {
    if (typeof runtime.transport.revealFileInExplorer !== "function") {
        controllers.save.setNotice(
            "Revealing files in the system explorer is unavailable in this environment.",
            "error"
        );
        return;
    }
    try {
        await runtime.transport.revealFileInExplorer(relativePath);
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Enters sidepanel inline rename mode for `relativePath`, showing only the extension-free stem.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path to rename.
 */
export function startInlineFileRename(runtime, controllers, relativePath) {
    if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
        return;
    }
    runtime.fileDragController?.cancel();
    runtime.shell.setPanelOpen("left", true);
    runtime.shell.activatePanelView("left", "files");
    uncollapseAncestorFolders(runtime.state, relativePath);
    runtime.state.renamingFolderPath = null;
    runtime.state.renamingFilePath = relativePath;
    controllers.explorer.renderFileTree();
    const renameInput =
        runtime.elements.files?.documentList?.querySelector?.(".tree-rename-input") ?? null;
    if (renameInput !== null) {
        focusAndSelectText(renameInput);
    }
}

/**
 * Enters sidepanel inline rename mode for `folderPath`, showing its current folder name segment.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Normalized relative folder path to rename.
 */
export function startInlineFolderRename(runtime, controllers, folderPath) {
    if (typeof folderPath !== "string" || folderPath.trim().length === 0) {
        return;
    }
    runtime.fileDragController?.cancel();
    runtime.shell.setPanelOpen("left", true);
    runtime.shell.activatePanelView("left", "files");
    uncollapseAncestorFolders(runtime.state, folderPath);
    runtime.state.renamingFilePath = null;
    runtime.state.renamingFolderPath = folderPath;
    controllers.explorer.renderFileTree();
    const renameInput =
        runtime.elements.files?.documentList?.querySelector?.(".tree-rename-input") ?? null;
    if (renameInput !== null) {
        focusAndSelectText(renameInput);
    }
}

/**
 * Invokes the core plugin-permissioned vault file move operation (`file:write`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} oldRelativePath Source normalized vault-relative file path.
 * @param {string} newRelativePath Destination normalized vault-relative file path.
 * @returns {Promise<MovedVaultFile>}
 */
function invokePluginMoveVaultFile(runtime, oldRelativePath, newRelativePath) {
    if (runtime.filesApi && typeof runtime.filesApi.moveVaultFile === "function") {
        return runtime.filesApi.moveVaultFile(oldRelativePath, newRelativePath);
    }
    if (typeof runtime.transport.pluginMoveVaultFile === "function") {
        return runtime.transport.pluginMoveVaultFile(
            runtime.pluginId,
            oldRelativePath,
            newRelativePath
        );
    }
    return Promise.reject(new Error("Moving vault files is unavailable in this environment."));
}

/**
 * Invokes the core plugin-permissioned vault folder rename operation (`file:write`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} oldFolderPath Current normalized relative folder path.
 * @param {string} newFolderName Validated target folder name segment.
 * @returns {Promise<RenamedFolder>}
 */
function invokePluginRenameFolder(runtime, oldFolderPath, newFolderName) {
    if (runtime.filesApi && typeof runtime.filesApi.renameFolder === "function") {
        return runtime.filesApi.renameFolder(oldFolderPath, newFolderName);
    }
    if (typeof runtime.transport.pluginRenameFolder === "function") {
        return runtime.transport.pluginRenameFolder(runtime.pluginId, oldFolderPath, newFolderName);
    }
    return Promise.reject(new Error("Renaming vault folders is unavailable in this environment."));
}

/**
 * Reloads clean active `.nom` document metadata across visible panes after a folder rename.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} expectedGeneration Vault lifecycle generation captured before the rename.
 * @returns {Promise<void>}
 */
async function refreshActiveDocumentsAfterFolderRename(runtime, controllers, expectedGeneration) {
    const { state, transport } = runtime;
    for (const pane of runtime.getVisiblePanes()) {
        if (
            pane.activeDetail === null ||
            controllers.save.isStructuredDirty(pane.paneId) ||
            controllers.save.isRawDirty(pane.paneId) ||
            controllers.save.isTitleDirty(pane.paneId)
        ) {
            continue;
        }
        const activeId = pane.activeDetail.document.id;
        try {
            const refreshed = await transport.getDocument(activeId);
            if (
                runtime.disposed ||
                state.vaultGeneration !== expectedGeneration ||
                pane.activeDetail?.document?.id !== activeId
            ) {
                continue;
            }
            pane.activeDetail = refreshed;
            pane.draftDocument = cloneDocument(refreshed.document);
            state.stats = refreshed.stats;
        } catch {
            // Preserve already-rewritten in-memory activeDetail when background detail reload fails.
        }
    }
}

/**
 * Re-renders all visible viewport panes after a vault file move or folder rename.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function rerenderVisiblePanesAfterMove(runtime, controllers) {
    let renderedAny = false;
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.activeVaultFile !== null) {
            controllers.renderer.renderActiveVaultFilePane(pane.paneId);
            renderedAny = true;
        } else if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
            renderedAny = true;
        }
    }
    if (!renderedAny) {
        controllers.navigation.pushTabsToShell();
    }
}

/**
 * Rewrites open non-`.nom` tabs and active pane resources inside a renamed folder across all visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 */
function syncWorkspaceAfterFolderRename(runtime, oldFolderPath, newFolderPath) {
    updateFolderPrefixInWorkspace(runtime.state.workspace, oldFolderPath, newFolderPath);
    for (const pane of runtime.getVisiblePanes()) {
        syncPaneAfterFolderRename(pane, oldFolderPath, newFolderPath);
    }
}

/**
 * Rewrites one pane's in-memory active resource paths when inside a renamed folder.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 */
function syncPaneAfterFolderRename(pane, oldFolderPath, newFolderPath) {
    if (pane.activeVaultFile !== null) {
        const rewrittenFilePath = rewriteFolderPrefix(
            pane.activeVaultFile.relativePath,
            oldFolderPath,
            newFolderPath
        );
        if (rewrittenFilePath !== null) {
            const nextActiveFile = {
                ...pane.activeVaultFile,
                relativePath: rewrittenFilePath,
            };
            if ("folderPath" in nextActiveFile) {
                nextActiveFile.folderPath = parentFolderPath(rewrittenFilePath);
            }
            pane.activeVaultFile = nextActiveFile;
        }
    }

    if (pane.activeInvalidNom !== null) {
        const rewrittenInvalidPath = rewriteFolderPrefix(
            pane.activeInvalidNom.relativePath,
            oldFolderPath,
            newFolderPath
        );
        if (rewrittenInvalidPath !== null) {
            pane.activeInvalidNom = {
                ...pane.activeInvalidNom,
                relativePath: rewrittenInvalidPath,
            };
            if (pane.viewport) {
                pane.viewport.docPathButton.textContent = rewrittenInvalidPath;
            }
        }
    }

    if (pane.activeDetail !== null) {
        const rewrittenDocPath = rewriteFolderPrefix(
            pane.activeDetail.relativePath,
            oldFolderPath,
            newFolderPath
        );
        if (rewrittenDocPath !== null) {
            pane.activeDetail = {
                ...pane.activeDetail,
                relativePath: rewrittenDocPath,
            };
            if (pane.viewport) {
                pane.viewport.docPathButton.textContent = rewrittenDocPath;
                pane.viewport.movePathInput.value = rewrittenDocPath;
                pane.viewport.moveFileForm.hidden = true;
            }
        }
    }
}

/**
 * Updates active document, active non-`.nom` file, and open tabs in memory across panes after a file move or rename.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {MovedVaultFile} moved Backend move outcome DTO.
 */
function syncWorkspaceAfterVaultFileMove(runtime, moved) {
    const { state } = runtime;
    if (moved.isNom && moved.document) {
        for (const pane of runtime.getVisiblePanes()) {
            if (pane.activeDetail?.document?.id === moved.documentId) {
                pane.activeDetail = moved.document;
                pane.draftDocument = cloneDocument(moved.document.document);
                pane.draftTitle = null;
                pane.inlineTarget = null;
                pane.inlineOriginDocument = null;
                pane.inlineAutoSaved = false;
                state.stats = moved.document.stats;
                if (pane.viewport) {
                    pane.viewport.moveFileForm.hidden = true;
                }
            }
        }
        return;
    }

    updateVaultFilePathInWorkspace(state.workspace, moved.oldRelativePath, moved.newRelativePath);
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.activeInvalidNom?.relativePath === moved.oldRelativePath) {
            pane.activeInvalidNom = {
                ...pane.activeInvalidNom,
                fileName: moved.fileName,
                relativePath: moved.newRelativePath,
                title: extractTitleFromRelativePath(moved.newRelativePath),
            };
        }
        if (pane.activeVaultFile?.relativePath === moved.oldRelativePath) {
            const nextActiveFile = {
                ...pane.activeVaultFile,
                fileName: moved.fileName,
                relativePath: moved.newRelativePath,
            };
            if ("folderPath" in nextActiveFile) {
                nextActiveFile.folderPath = parentFolderPath(moved.newRelativePath);
            }
            pane.activeVaultFile = nextActiveFile;
        }
    }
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
