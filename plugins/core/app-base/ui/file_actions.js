// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault file and folder move, sidepanel inline rename (with hidden file extensions),
 * and desktop explorer reveal actions for `app-base` across single and split panes.
 */

import {
    applyEntityMovedCatalogDelta,
    applyFolderRenamedCatalogDelta,
    applyVaultFileMovedCatalogDelta,
    commitCatalogDeltaUi,
} from "./catalog_store.js";
import { cloneNomFile, extractTitleFromRelativePath } from "./editor_model.js";
import {
    buildMovedVaultFilePath,
    buildRenamedVaultFilePath,
    extractVaultFileName,
    focusAndSelectText,
    formatErrorMessage,
    isPathInsideFolder,
    parentFolderPath,
    splitFileNameStemExtension,
    uncollapseAncestorFolders,
    validateVaultFileNameStem,
    validateVaultFolderName,
} from "./workspace_helpers.js";
import {
    remapCollapsedFoldersForRename,
    updateFolderPrefixInWorkspace,
    updateVaultFilePathInWorkspace,
} from "./workspace_model.js";
import { rewritePanePathsForFolderRename } from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Exits inline sidepanel file renaming cleanly without mutating disk state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Optional target window ID (clears all renaming panes when omitted).
 */
export function cancelInlineFileRename(runtime, controllers, paneId) {
    if (typeof paneId === "string" && paneId.length > 0) {
        const pane = /** @type {AppBasePaneRuntime | null} */ (runtime.getPane(paneId));
        if (pane === null || (pane.renamingFilePath ?? null) === null) {
            return;
        }
        pane.renamingFilePath = null;
        controllers.explorer.renderFileTree(pane.paneId);
        return;
    }
    for (const candidate of /** @type {Array<AppBasePaneRuntime>} */ (runtime.getVisiblePanes())) {
        if ((candidate.renamingFilePath ?? null) !== null) {
            candidate.renamingFilePath = null;
            controllers.explorer.renderFileTree(candidate.paneId);
        }
    }
}

/**
 * Exits inline sidepanel folder renaming cleanly without mutating disk state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Optional target window ID (clears all renaming panes when omitted).
 */
export function cancelInlineFolderRename(runtime, controllers, paneId) {
    if (typeof paneId === "string" && paneId.length > 0) {
        const pane = /** @type {AppBasePaneRuntime | null} */ (runtime.getPane(paneId));
        if (pane === null || (pane.renamingFolderPath ?? null) === null) {
            return;
        }
        pane.renamingFolderPath = null;
        controllers.explorer.renderFileTree(pane.paneId);
        return;
    }
    for (const candidate of /** @type {Array<AppBasePaneRuntime>} */ (runtime.getVisiblePanes())) {
        if ((candidate.renamingFolderPath ?? null) !== null) {
            candidate.renamingFolderPath = null;
            controllers.explorer.renderFileTree(candidate.paneId);
        }
    }
}

/**
 * Validates and commits an inline sidepanel file rename while preserving hidden file extensions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Original vault-relative file path.
 * @param {string} rawNextDisplayName User-entered extension-free file name stem.
 * @param {{ fromBlur?: boolean }} [options] Commit trigger metadata.
 * @param {string} [paneId] Optional owning window ID.
 * @returns {Promise<boolean>}
 */
export async function commitInlineFileRename(
    runtime,
    controllers,
    relativePath,
    rawNextDisplayName,
    options = {},
    paneId
) {
    const { state } = runtime;
    const fromBlur = Boolean(options.fromBlur);
    const targetPane = resolveRenamingPane(runtime, "file", relativePath, paneId);
    if (targetPane === null || state.isCommittingRename) {
        return false;
    }
    if (fromBlur && runtime.shell.isContextMenuOpen?.()) {
        return false;
    }

    const currentStem = splitFileNameStemExtension(extractVaultFileName(relativePath)).displayName;
    const trimmed = String(rawNextDisplayName ?? "").trim();
    if (trimmed.length === 0 || trimmed === currentStem) {
        cancelInlineFileRename(runtime, controllers, targetPane.paneId);
        return false;
    }

    const validation = validateVaultFileNameStem(trimmed);
    if (!validation.valid) {
        controllers.save.setNotice(validation.message, "error");
        if (fromBlur) {
            cancelInlineFileRename(runtime, controllers, targetPane.paneId);
        }
        return false;
    }

    const nextRelativePath = buildRenamedVaultFilePath(relativePath, validation.trimmed);
    if (nextRelativePath === null || nextRelativePath === relativePath) {
        cancelInlineFileRename(runtime, controllers, targetPane.paneId);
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
 * @param {string} [paneId] Optional owning window ID.
 * @returns {Promise<boolean>}
 */
export async function commitInlineFolderRename(
    runtime,
    controllers,
    folderPath,
    rawNextFolderName,
    options = {},
    paneId
) {
    const { state } = runtime;
    const fromBlur = Boolean(options.fromBlur);
    const targetPane = resolveRenamingPane(runtime, "folder", folderPath, paneId);
    if (targetPane === null || state.isCommittingRename) {
        return false;
    }
    if (fromBlur && runtime.shell.isContextMenuOpen?.()) {
        return false;
    }

    const currentName = extractVaultFileName(folderPath);
    const trimmed = String(rawNextFolderName ?? "").trim();
    if (trimmed === currentName || (trimmed.length === 0 && fromBlur)) {
        cancelInlineFolderRename(runtime, controllers, targetPane.paneId);
        return false;
    }

    const validation = validateVaultFolderName(trimmed);
    if (!validation.valid) {
        controllers.save.setNotice(validation.message, "error");
        if (fromBlur) {
            cancelInlineFolderRename(runtime, controllers, targetPane.paneId);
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
        clearPaneRenamePath(runtime, "file", oldRelativePath);
        uncollapseAncestorFolders(state.collapsedFolders, moved.newRelativePath);
        const affectedPaneIds = syncWorkspaceAfterVaultFileMove(runtime, moved);

        const moveDelta =
            moved.isNom && moved.entity
                ? applyEntityMovedCatalogDelta(state, {
                      detail: moved.entity,
                      entityId: moved.entityId,
                      newRelativePath: moved.newRelativePath,
                      oldRelativePath: moved.oldRelativePath,
                      title: moved.entity.title,
                  })
                : applyVaultFileMovedCatalogDelta(
                      state,
                      moved.oldRelativePath,
                      moved.newRelativePath,
                      {
                          fileName: moved.fileName,
                          isNom: moved.isNom,
                          sizeBytes: moved.sizeBytes,
                      }
                  );
        commitCatalogDeltaUi(runtime, controllers, moveDelta);
        controllers.save.refreshStatsBar();
        rerenderVisiblePanesAfterMove(runtime, controllers, affectedPaneIds);
        const verb = options.actionVerb || "Moved";
        controllers.save.setNotice(`${verb} file to ${moved.newRelativePath}.`, "success");
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
            if (!options.keepRenameOnError) {
                const clearedPanes = clearPaneRenamePath(runtime, "file", oldRelativePath);
                for (const clearedPaneId of clearedPanes) {
                    controllers.explorer.renderFileTree(clearedPaneId);
                }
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
        clearPaneRenamePath(runtime, "folder", oldFolderPath);
        remapCollapsedFoldersForRename(
            state.collapsedFolders,
            renamed.oldRelativePath,
            renamed.newRelativePath
        );
        uncollapseAncestorFolders(state.collapsedFolders, renamed.newRelativePath);
        const affectedPaneIds = syncWorkspaceAfterFolderRename(
            runtime,
            renamed.oldRelativePath,
            renamed.newRelativePath
        );
        commitCatalogDeltaUi(
            runtime,
            controllers,
            applyFolderRenamedCatalogDelta(
                state,
                renamed.oldRelativePath,
                renamed.newRelativePath,
                renamed.folders
            )
        );
        await refreshActiveEntitiesAfterFolderRename(
            runtime,
            controllers,
            expectedGeneration,
            affectedPaneIds
        );
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        controllers.save.refreshStatsBar();
        rerenderVisiblePanesAfterMove(runtime, controllers, affectedPaneIds);
        controllers.save.setNotice(`Renamed folder to ${renamed.newRelativePath}.`, "success");
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
            if (!options.keepRenameOnError) {
                const clearedPanes = clearPaneRenamePath(runtime, "folder", oldFolderPath);
                for (const clearedPaneId of clearedPanes) {
                    controllers.explorer.renderFileTree(clearedPaneId);
                }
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
 * Enters Left-drawer inline rename mode for `relativePath`, showing only the extension-free stem.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path to rename.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function startInlineFileRename(runtime, controllers, relativePath, paneId) {
    if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
        return;
    }
    const targetPane = /** @type {AppBasePaneRuntime | null} */ (runtime.getPane(paneId));
    if (targetPane === null) {
        return;
    }
    for (const candidate of runtime.getVisiblePanes()) {
        candidate.fileDragController?.cancel();
    }
    targetPane.windowShell?.setDrawerOpen("left", true);
    targetPane.windowShell?.activateDrawerView("left", "files");
    uncollapseAncestorFolders(runtime.state.collapsedFolders, relativePath);
    targetPane.renamingFolderPath = null;
    targetPane.renamingFilePath = relativePath;
    controllers.explorer.renderFileTree();
    const renameInput =
        targetPane.drawers.files?.documentList?.querySelector?.(".tree-rename-input") ?? null;
    if (renameInput !== null) {
        focusAndSelectText(renameInput);
    }
}

/**
 * Enters Left-drawer inline rename mode for `folderPath`, showing its current folder name segment.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Normalized relative folder path to rename.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function startInlineFolderRename(runtime, controllers, folderPath, paneId) {
    if (typeof folderPath !== "string" || folderPath.trim().length === 0) {
        return;
    }
    const targetPane = /** @type {AppBasePaneRuntime | null} */ (runtime.getPane(paneId));
    if (targetPane === null) {
        return;
    }
    for (const candidate of runtime.getVisiblePanes()) {
        candidate.fileDragController?.cancel();
    }
    targetPane.windowShell?.setDrawerOpen("left", true);
    targetPane.windowShell?.activateDrawerView("left", "files");
    uncollapseAncestorFolders(runtime.state.collapsedFolders, folderPath);
    targetPane.renamingFilePath = null;
    targetPane.renamingFolderPath = folderPath;
    controllers.explorer.renderFileTree();
    const renameInput =
        targetPane.drawers.files?.documentList?.querySelector?.(".tree-rename-input") ?? null;
    if (renameInput !== null) {
        focusAndSelectText(renameInput);
    }
}

/**
 * Clears matching per-pane inline rename state across visible panes and returns the cleared pane IDs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {"file" | "folder"} kind Rename target kind.
 * @param {string} targetPath Original file or folder path being moved or renamed.
 * @returns {Array<string>}
 */
function clearPaneRenamePath(runtime, kind, targetPath) {
    /** @type {Array<string>} */
    const clearedPaneIds = [];
    for (const pane of /** @type {Array<AppBasePaneRuntime>} */ (runtime.getVisiblePanes())) {
        if (kind === "file" && pane.renamingFilePath === targetPath) {
            pane.renamingFilePath = null;
            clearedPaneIds.push(pane.paneId);
        } else if (kind === "folder") {
            let cleared = false;
            if (isPathInsideFolder(pane.renamingFolderPath, targetPath)) {
                pane.renamingFolderPath = null;
                cleared = true;
            }
            if (isPathInsideFolder(pane.renamingFilePath, targetPath)) {
                pane.renamingFilePath = null;
                cleared = true;
            }
            if (cleared) {
                clearedPaneIds.push(pane.paneId);
            }
        }
    }
    return clearedPaneIds;
}

/**
 * Resolves the pane actively renaming `targetPath`, preferring an explicit `paneId` when supplied.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {"file" | "folder"} kind Rename target kind.
 * @param {string} targetPath Expected active rename path.
 * @param {string} [paneId] Optional explicit window ID.
 * @returns {AppBasePaneRuntime | null}
 */
function resolveRenamingPane(runtime, kind, targetPath, paneId) {
    const field = kind === "file" ? "renamingFilePath" : "renamingFolderPath";
    if (typeof paneId === "string" && paneId.length > 0) {
        const explicitPane = /** @type {AppBasePaneRuntime | null} */ (runtime.getPane(paneId));
        return explicitPane !== null && explicitPane[field] === targetPath ? explicitPane : null;
    }
    for (const candidate of /** @type {Array<AppBasePaneRuntime>} */ (runtime.getVisiblePanes())) {
        if (candidate[field] === targetPath) {
            return candidate;
        }
    }
    return null;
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
 * Reloads clean active `.nom` entity metadata for affected panes after a folder rename.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} expectedGeneration Vault lifecycle generation captured before the rename.
 * @param {Set<string>} affectedPaneIds Window IDs whose active resource resided inside the renamed folder.
 * @returns {Promise<void>}
 */
async function refreshActiveEntitiesAfterFolderRename(
    runtime,
    controllers,
    expectedGeneration,
    affectedPaneIds
) {
    const { state, transport } = runtime;
    for (const paneId of affectedPaneIds) {
        const pane = runtime.getPane(paneId);
        if (
            pane === null ||
            pane.activeDetail === null ||
            controllers.save.isPaneNomDirty(pane.paneId)
        ) {
            continue;
        }
        const activeId = pane.activeDetail.file.entity.id;
        try {
            const refreshed = await transport.getEntity(activeId);
            if (
                runtime.disposed ||
                state.vaultGeneration !== expectedGeneration ||
                !runtime.windows.has(pane.paneId) ||
                pane.activeDetail?.file.entity.id !== activeId
            ) {
                continue;
            }
            pane.activeDetail = refreshed;
            pane.draftFile = cloneNomFile(refreshed.file);
            state.stats = refreshed.stats;
        } catch {
            // Preserve already-rewritten in-memory activeDetail when background detail reload fails.
        }
    }
}

/**
 * Re-renders only visible viewport panes whose active file or folder moved or renamed so unrelated
 * windows keep unsaved Raw `.nom` and `.txt` buffers intact.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Set<string>} affectedPaneIds Exact window IDs whose active resource moved or renamed.
 */
function rerenderVisiblePanesAfterMove(runtime, controllers, affectedPaneIds) {
    for (const paneId of affectedPaneIds) {
        const pane = runtime.getPane(paneId);
        if (pane === null) {
            continue;
        }
        if (pane.activeVaultFile !== null) {
            controllers.renderer.renderActiveVaultFilePane(pane.paneId);
        } else if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
            controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        }
    }
    controllers.navigation.pushTabsToShell();
}

/**
 * Rewrites open non-`.nom` tabs and active pane resources inside a renamed folder across all visible panes,
 * returning the exact window IDs whose active resource was rewritten.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} oldFolderPath Previous normalized relative folder path.
 * @param {string} newFolderPath Updated normalized relative folder path.
 * @returns {Set<string>}
 */
function syncWorkspaceAfterFolderRename(runtime, oldFolderPath, newFolderPath) {
    /** @type {Set<string>} */
    const affectedPaneIds = new Set();
    /** @type {Set<import("./document_store.js").DocumentInstance>} */
    const rekeyedDocuments = new Set();
    updateFolderPrefixInWorkspace(runtime.state.workspace, oldFolderPath, newFolderPath);
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.document !== null && rekeyedDocuments.has(pane.document)) {
            affectedPaneIds.add(pane.paneId);
            if (pane.viewport?.moveFileForm) {
                pane.viewport.moveFileForm.hidden = true;
            }
            continue;
        }
        const rewritten = rewritePanePathsForFolderRename(pane, oldFolderPath, newFolderPath, {
            deferDocumentRekey: true,
            hideMoveForm: true,
        });
        if (rewritten.docChanged || rewritten.fileChanged || rewritten.invalidNomChanged) {
            affectedPaneIds.add(pane.paneId);
            if (pane.document !== null && rewritten.rewrittenPath !== null) {
                rekeyedDocuments.add(pane.document);
                if (runtime.documentStore) {
                    runtime.documentStore.rekey(pane.document, {
                        entityId: pane.document.state.entityId,
                        kind: pane.document.state.kind,
                        relativePath: rewritten.rewrittenPath,
                    });
                } else {
                    pane.document.updateMetadata({ relativePath: rewritten.rewrittenPath });
                }
            }
        }
    }
    return affectedPaneIds;
}

/**
 * Updates active document, active non-`.nom` file, and open tabs in memory across panes after a file move or rename,
 * returning the exact window IDs whose active resource moved or renamed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {MovedVaultFile} moved Backend move outcome DTO.
 * @returns {Set<string>}
 */
function syncWorkspaceAfterVaultFileMove(runtime, moved) {
    const { state } = runtime;
    /** @type {Set<string>} */
    const affectedPaneIds = new Set();
    if (moved.isNom && moved.entity) {
        const movedDoc = runtime.documentStore?.findByEntityId(moved.entityId) ?? null;
        if (movedDoc !== null) {
            runtime.documentStore?.rekey(movedDoc, {
                entityId: moved.entity.file.entity.id,
                kind: "nom_entity",
                relativePath: moved.entity.relativePath,
            });
            movedDoc.updateMetadata({
                detail: moved.entity,
                draftFile: cloneNomFile(moved.entity.file),
                lastSavedRawSource: moved.entity.rawNom,
                relativePath: moved.entity.relativePath,
            });
        }
        for (const pane of runtime.getVisiblePanes()) {
            if (pane.activeDetail?.file.entity.id === moved.entityId) {
                affectedPaneIds.add(pane.paneId);
                pane.activeDetail = moved.entity;
                pane.draftFile = cloneNomFile(moved.entity.file);
                pane.draftTitle = null;
                pane.inlineTarget = null;
                pane.inlineOriginFile = null;
                pane.inlineAutoSaved = false;
                state.stats = moved.entity.stats;
                if (pane.viewport) {
                    pane.viewport.moveFileForm.hidden = true;
                }
            }
        }
        return affectedPaneIds;
    }

    updateVaultFilePathInWorkspace(state.workspace, moved.oldRelativePath, moved.newRelativePath);
    const movedPathDoc = runtime.documentStore?.findByPath(moved.oldRelativePath) ?? null;
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.activeInvalidNom?.relativePath === moved.oldRelativePath) {
            affectedPaneIds.add(pane.paneId);
            pane.activeInvalidNom = {
                ...pane.activeInvalidNom,
                fileName: moved.fileName,
                relativePath: moved.newRelativePath,
                title: extractTitleFromRelativePath(moved.newRelativePath),
            };
            if (movedPathDoc !== null) {
                runtime.documentStore?.rekey(movedPathDoc, {
                    entityId: null,
                    kind: "invalid_nom",
                    relativePath: moved.newRelativePath,
                });
                movedPathDoc.updateMetadata({
                    invalidNom: pane.activeInvalidNom,
                    relativePath: moved.newRelativePath,
                });
            }
        }
        if (pane.activeVaultFile?.relativePath === moved.oldRelativePath) {
            affectedPaneIds.add(pane.paneId);
            const nextActiveFile = {
                ...pane.activeVaultFile,
                fileName: moved.fileName,
                relativePath: moved.newRelativePath,
            };
            if ("folderPath" in nextActiveFile) {
                nextActiveFile.folderPath = parentFolderPath(moved.newRelativePath);
            }
            pane.activeVaultFile = nextActiveFile;
            if (movedPathDoc !== null) {
                runtime.documentStore?.rekey(movedPathDoc, {
                    entityId: null,
                    kind: movedPathDoc.state.kind,
                    relativePath: moved.newRelativePath,
                });
                movedPathDoc.updateMetadata({
                    relativePath: moved.newRelativePath,
                    vaultFile: nextActiveFile,
                });
            }
        }
    }
    return affectedPaneIds;
}
