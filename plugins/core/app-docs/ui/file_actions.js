// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Vault file and folder move, sidepanel inline rename (with hidden file extensions),
 * and desktop explorer reveal actions for `app-base` across single and split panes.
 */

import { logDocsDiagnostic } from "./app_docs_runtime.js";
import {
    applyEntityDetailCatalogDelta,
    applyEntityMovedCatalogDelta,
    applyFolderDeletedCatalogDelta,
    applyFolderRenamedCatalogDelta,
    applyInvalidNomCatalogDelta,
    applyVaultFileChangedCatalogDelta,
    applyVaultFileMovedCatalogDelta,
    commitCatalogDeltaUi,
} from "./catalog_store.js";
import { detachPaneFromDocument } from "./document_pane_sync.js";
import { cloneNomFile, extractTitleFromRelativePath } from "./editor_model.js";
import {
    buildMovedVaultFilePath,
    buildRenamedVaultFilePath,
    expandAncestorFolders,
    extractVaultFileName,
    focusAndSelectText,
    formatErrorMessage,
    isPathInsideFolder,
    normalizeVaultRelativePath,
    parentFolderPath,
    splitFileNameStemExtension,
    validateVaultFileNameStem,
    validateVaultFolderName,
} from "./workspace_helpers.js";
import {
    remapExpandedFoldersForRename,
    removeEntityFromWorkspace,
    removeVaultFileFromWorkspace,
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
 * Prompts for a filename and creates a new plain-text non-`.nom` vault file inside `folderPath`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [folderPath] Parent folder path (`""` for vault root).
 * @param {string} [paneId] Target window ID.
 * @returns {Promise<boolean>}
 */
export async function createPlainTextFileInFolder(runtime, controllers, folderPath = "", paneId) {
    const { shell, state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    const targetPane = runtime.getPane(paneId);
    if (targetPane === null || !(await controllers.save.ensureActiveChangesSaved(targetPane.paneId))) {
        return false;
    }
    if (isVaultActionStale(runtime, expectedGeneration)) {
        logStaleVaultActionAborted(runtime, "create_raw_text_file", { paneId: targetPane.paneId });
        return false;
    }
    const rawName =
        typeof shell.showPrompt === "function"
            ? await shell.showPrompt({
                  confirmLabel: "Create",
                  defaultValue: "Note.md",
                  label: "File name (for example Note.md or scratch.txt)",
                  placeholder: "Note.md",
                  title: "New plain text file",
              })
            : "Note.md";
    if (isVaultActionStale(runtime, expectedGeneration)) {
        logStaleVaultActionAborted(runtime, "create_raw_text_file", { paneId: targetPane.paneId });
        return false;
    }
    if (rawName === null || rawName === undefined) {
        return false;
    }
    const trimmed = String(rawName).trim();
    const validation = validateVaultFileNameStem(trimmed);
    if (!validation.valid) {
        controllers.save.setNotice(validation.message, "error");
        return false;
    }
    if (trimmed.toLowerCase().endsWith(".nom")) {
        controllers.save.setNotice(
            "Use New empty file to create .nom documents.",
            "error"
        );
        return false;
    }
    const normalizedFolder = normalizeVaultRelativePath(folderPath);
    const relativePath =
        normalizedFolder.length > 0 ? `${normalizedFolder}/${trimmed}` : trimmed;
    try {
        const created = await invokePluginCreateRawTextFile(runtime, relativePath, "");
        if (isVaultActionStale(runtime, expectedGeneration)) {
            return false;
        }
        expandAncestorFolders(state.expandedFolders, created.relativePath);
        commitCatalogDeltaUi(
            runtime,
            controllers,
            applyVaultFileChangedCatalogDelta(state, {
                changeKind: "created",
                relativePath: created.relativePath,
                revision: created.revision,
                type: "vault_file_changed",
            })
        );
        await controllers.navigation.openVaultFileByPath(created.relativePath, {
            paneId: targetPane.paneId,
        });
        if (isVaultActionStale(runtime, expectedGeneration)) {
            return false;
        }
        controllers.save.setNotice(`Created file ${created.relativePath}.`, "success");
        return true;
    } catch (error) {
        if (!isVaultActionStale(runtime, expectedGeneration)) {
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "create_raw_text_file",
                relativePath,
            });
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
        return false;
    }
}

/**
 * Deletes a vault folder (prompting for confirmation, and warning when recursive) via `PluginFilesApi`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Normalized relative folder path.
 * @param {{ confirm?: boolean, onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] Optional dialog and toast overrides.
 * @returns {Promise<boolean>}
 */
export async function deleteFolderByPath(runtime, controllers, folderPath, options = {}) {
    const { shell, state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    const normalized = normalizeVaultRelativePath(folderPath);
    if (normalized.length === 0 || state.isCommittingRename) {
        return false;
    }
    const shouldConfirm = options?.confirm !== false;
    const hasDescendants = folderHasDescendants(state, normalized);
    if (shouldConfirm && typeof shell.showConfirm === "function") {
        const confirmed = await shell.showConfirm({
            body: hasDescendants
                ? `Permanently delete "${normalized}" and all files and subfolders inside it?`
                : `Permanently delete empty folder "${normalized}"?`,
            confirmDanger: true,
            confirmLabel: hasDescendants ? "Delete folder and contents" : "Delete folder",
            title: "Delete folder",
        });
        if (!confirmed) {
            return false;
        }
        if (isVaultActionStale(runtime, expectedGeneration) || state.isCommittingRename) {
            logStaleVaultActionAborted(runtime, "delete_folder", { folderPath: normalized });
            return false;
        }
    }
    state.isCommittingRename = true;
    try {
        await invokePluginDeleteFolder(runtime, normalized, hasDescendants);
        if (isVaultActionStale(runtime, expectedGeneration)) {
            return false;
        }
        clearPaneRenamePath(runtime, "folder", normalized);
        const delta = applyFolderDeletedCatalogDelta(state, normalized);
        /** @type {Set<string>} */
        const affectedPaneIds = new Set();
        for (const deletedId of delta.deletedEntityIds ?? []) {
            const removed = removeEntityFromWorkspace(state.workspace, deletedId);
            for (const changedPaneId of removed.activeChangedPanes) {
                affectedPaneIds.add(changedPaneId);
            }
            runtime.documentStore?.findByEntityId(deletedId)?.close();
        }
        for (const deletedPath of delta.deletedFilePaths ?? []) {
            const removed = removeVaultFileFromWorkspace(state.workspace, deletedPath);
            for (const changedPaneId of removed.touchedPanes) {
                affectedPaneIds.add(changedPaneId);
            }
            runtime.documentStore?.findByPath(deletedPath)?.close();
        }
        for (const pane of runtime.getVisiblePanes()) {
            const viewingInside =
                isPathInsideFolder(pane.activeDetail?.relativePath, normalized) ||
                isPathInsideFolder(pane.activeInvalidNom?.relativePath, normalized) ||
                isPathInsideFolder(pane.activeVaultFile?.relativePath, normalized);
            if (!viewingInside) {
                continue;
            }
            affectedPaneIds.add(pane.paneId);
            clearPaneActiveResource(runtime, controllers, pane);
        }
        commitCatalogDeltaUi(runtime, controllers, delta);
        for (const affectedPaneId of affectedPaneIds) {
            if (isVaultActionStale(runtime, expectedGeneration)) {
                return false;
            }
            if (runtime.windows.has(affectedPaneId)) {
                await controllers.navigation.loadActiveViewFromBackend(affectedPaneId, false);
            }
        }
        if (isVaultActionStale(runtime, expectedGeneration)) {
            return false;
        }
        if (!options?.suppressNotice) {
            controllers.save.setNotice(`Deleted folder ${normalized}.`, "info");
        }
        runtime.markSessionStateDirty();
        return true;
    } catch (error) {
        if (!isVaultActionStale(runtime, expectedGeneration)) {
            const errorMessage = formatErrorMessage(error);
            options?.onErrorMessage?.(errorMessage);
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "delete_folder",
                folderPath: normalized,
            });
            if (!options?.suppressNotice) {
                controllers.save.setNotice(errorMessage, "error");
            }
        }
        return false;
    } finally {
        state.isCommittingRename = false;
    }
}

/**
 * Permanently deletes a non-`.nom` or invalid-`.nom` vault file with confirmation via `PluginFilesApi`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ confirm?: boolean, onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] Optional dialog and toast overrides.
 * @returns {Promise<boolean>}
 */
export async function deleteVaultFileByPath(runtime, controllers, relativePath, options = {}) {
    const { shell, state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    const normalized = normalizeVaultRelativePath(relativePath);
    if (normalized.length === 0 || state.isCommittingRename) {
        return false;
    }
    const shouldConfirm = options?.confirm !== false;
    const indexedEntity = state.entityPathLookup?.get(normalized) ?? null;
    if (indexedEntity !== null) {
        return Boolean(
            await controllers.navigation.deleteEntityById(indexedEntity.id, {
                confirm: shouldConfirm,
                onErrorMessage: options?.onErrorMessage,
                suppressNotice: Boolean(options?.suppressNotice),
            })
        );
    }
    if (shouldConfirm && typeof shell.showConfirm === "function") {
        const confirmed = await shell.showConfirm({
            body: `Permanently delete "${extractVaultFileName(normalized)}" from the vault?`,
            confirmDanger: true,
            confirmLabel: "Delete",
            title: "Delete file",
        });
        if (!confirmed) {
            return false;
        }
        if (isVaultActionStale(runtime, expectedGeneration) || state.isCommittingRename) {
            logStaleVaultActionAborted(runtime, "delete_vault_file", { relativePath: normalized });
            return false;
        }
    }
    let expectedRevision = null;
    for (const pane of runtime.getVisiblePanes()) {
        if (
            pane.activeVaultFile?.relativePath === normalized &&
            pane.activeVaultFile.kind === "raw_text" &&
            pane.activeVaultFile.revision
        ) {
            expectedRevision = pane.activeVaultFile.revision;
            break;
        }
        if (pane.activeInvalidNom?.relativePath === normalized && pane.activeInvalidNom.revision) {
            expectedRevision = pane.activeInvalidNom.revision;
            break;
        }
    }
    state.isCommittingRename = true;
    try {
        await invokePluginDeleteVaultFile(runtime, normalized, expectedRevision);
        if (isVaultActionStale(runtime, expectedGeneration)) {
            return false;
        }
        clearPaneRenamePath(runtime, "file", normalized);
        /** @type {Set<string>} */
        const affectedPaneIds = new Set();
        const removed = removeVaultFileFromWorkspace(state.workspace, normalized);
        for (const touched of removed.touchedPanes) {
            affectedPaneIds.add(touched);
        }
        runtime.documentStore?.findByPath(normalized)?.close();
        for (const pane of runtime.getVisiblePanes()) {
            const matches =
                pane.activeVaultFile?.relativePath === normalized ||
                pane.activeInvalidNom?.relativePath === normalized;
            if (!matches) {
                continue;
            }
            affectedPaneIds.add(pane.paneId);
            clearPaneActiveResource(runtime, controllers, pane);
        }
        commitCatalogDeltaUi(
            runtime,
            controllers,
            applyVaultFileChangedCatalogDelta(state, {
                changeKind: "deleted",
                relativePath: normalized,
                type: "vault_file_changed",
            })
        );
        for (const affectedPaneId of affectedPaneIds) {
            if (isVaultActionStale(runtime, expectedGeneration)) {
                return false;
            }
            if (runtime.windows.has(affectedPaneId)) {
                await controllers.navigation.loadActiveViewFromBackend(affectedPaneId, false);
            }
        }
        if (isVaultActionStale(runtime, expectedGeneration)) {
            return false;
        }
        if (!options?.suppressNotice) {
            controllers.save.setNotice(`Deleted ${normalized}.`, "info");
        }
        runtime.markSessionStateDirty();
        return true;
    } catch (error) {
        if (!isVaultActionStale(runtime, expectedGeneration)) {
            const errorMessage = formatErrorMessage(error);
            options?.onErrorMessage?.(errorMessage);
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "delete_vault_file",
                relativePath: normalized,
            });
            if (!options?.suppressNotice) {
                controllers.save.setNotice(errorMessage, "error");
            }
        }
        return false;
    } finally {
        state.isCommittingRename = false;
    }
}

/**
 * Copies `sourceRelativePath` into `targetFolderPath` (`""` for vault root) via `PluginFilesApi.copyVaultFile`,
 * allocating a collision-free suffix when an entry with the same name already exists in the destination folder.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} sourceRelativePath Normalized source vault-relative file path.
 * @param {string} targetFolderPath Destination folder path (`""` for vault root).
 * @param {{ onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] Optional toast override.
 * @returns {Promise<boolean>}
 */
export async function copyFileToFolder(
    runtime,
    controllers,
    sourceRelativePath,
    targetFolderPath,
    options = {}
) {
    const { state, transport } = runtime;
    const normalizedSource = normalizeVaultRelativePath(sourceRelativePath);
    const normalizedFolder = normalizeVaultRelativePath(targetFolderPath);
    if (normalizedSource.length === 0 || state.isCommittingRename) {
        return false;
    }
    const targetRelativePath = allocateCopyVaultFilePathInFolder(
        state,
        normalizedSource,
        normalizedFolder
    );
    if (targetRelativePath === null) {
        return false;
    }
    const expectedGeneration = state.vaultGeneration;
    state.isCommittingRename = true;
    try {
        const copied = await invokePluginCopyVaultFile(runtime, normalizedSource, targetRelativePath);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        expandAncestorFolders(state.expandedFolders, copied.relativePath);
        if (copied.isNom && copied.entityId && typeof transport.getEntity === "function") {
            const detail = await transport.getEntity(copied.entityId);
            if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
                commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, detail));
            }
        } else if (copied.isNom) {
            commitCatalogDeltaUi(
                runtime,
                controllers,
                applyInvalidNomCatalogDelta(state, copied.relativePath, copied.sizeBytes)
            );
        } else {
            commitCatalogDeltaUi(
                runtime,
                controllers,
                applyVaultFileChangedCatalogDelta(state, {
                    changeKind: "created",
                    relativePath: copied.relativePath,
                    type: "vault_file_changed",
                })
            );
        }
        if (!options?.suppressNotice) {
            controllers.save.setNotice(`Copied file to ${copied.relativePath}.`, "success");
        }
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            const errorMessage = formatErrorMessage(error);
            options?.onErrorMessage?.(errorMessage);
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "copy_file",
                newRelativePath: targetRelativePath,
                oldRelativePath: normalizedSource,
            });
            if (!options?.suppressNotice) {
                controllers.save.setNotice(errorMessage, "error");
            }
        }
        return false;
    } finally {
        state.isCommittingRename = false;
    }
}

/**
 * Recursively copies a vault folder into `targetParentFolderPath` (`""` for vault root) via
 * `PluginFilesApi.copyFolder`, allocating a collision-free suffix when needed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} sourceFolderPath Normalized source vault-relative folder path.
 * @param {string} targetParentFolderPath Destination parent folder (`""` for vault root).
 * @param {{ onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] Optional toast override.
 * @returns {Promise<boolean>}
 */
export async function copyFolderToFolder(
    runtime,
    controllers,
    sourceFolderPath,
    targetParentFolderPath,
    options = {}
) {
    const { state } = runtime;
    const normalizedSource = normalizeVaultRelativePath(sourceFolderPath);
    const normalizedParent = normalizeVaultRelativePath(targetParentFolderPath);
    if (normalizedSource.length === 0 || state.isCommittingRename) {
        return false;
    }
    if (
        normalizedParent.length > 0 &&
        isPathInsideFolder(normalizedParent, normalizedSource)
    ) {
        const message = "Cannot copy a folder into itself or one of its subfolders.";
        options?.onErrorMessage?.(message);
        if (!options?.suppressNotice) {
            controllers.save.setNotice(message, "error");
        }
        return false;
    }
    const targetRelativePath = allocateCopyFolderPathInParent(
        state,
        normalizedSource,
        normalizedParent
    );
    const expectedGeneration = state.vaultGeneration;
    state.isCommittingRename = true;
    try {
        const copied = await invokePluginCopyFolder(runtime, normalizedSource, targetRelativePath);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        expandAncestorFolders(state.expandedFolders, copied.targetRelativePath);
        await controllers.save.refreshCatalogAndStats?.();
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration && !options?.suppressNotice) {
            controllers.save.setNotice(
                `Copied folder to ${copied.targetRelativePath}.`,
                "success"
            );
        }
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            const errorMessage = formatErrorMessage(error);
            options?.onErrorMessage?.(errorMessage);
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "copy_folder",
                newRelativePath: targetRelativePath,
                oldRelativePath: normalizedSource,
            });
            if (!options?.suppressNotice) {
                controllers.save.setNotice(errorMessage, "error");
            }
        }
        return false;
    } finally {
        state.isCommittingRename = false;
    }
}

/**
 * Moves a folder into `targetParentFolderPath` (`""` for vault root) via `PluginFilesApi.moveFolder`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} sourceFolderPath Current normalized relative folder path.
 * @param {string} targetParentFolderPath Destination parent folder (`""` for vault root).
 * @param {{ onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] Optional toast override.
 * @returns {Promise<boolean>}
 */
export async function moveFolderToFolder(
    runtime,
    controllers,
    sourceFolderPath,
    targetParentFolderPath,
    options = {}
) {
    const { state } = runtime;
    const expectedGeneration = state.vaultGeneration;
    const normalizedSource = normalizeVaultRelativePath(sourceFolderPath);
    const normalizedParent = normalizeVaultRelativePath(targetParentFolderPath);
    if (normalizedSource.length === 0 || state.isCommittingRename) {
        return false;
    }
    if (normalizedParent === parentFolderPath(normalizedSource)) {
        return false;
    }
    if (
        normalizedParent.length > 0 &&
        isPathInsideFolder(normalizedParent, normalizedSource)
    ) {
        const message = "Cannot move a folder into itself or one of its subfolders.";
        options?.onErrorMessage?.(message);
        if (!options?.suppressNotice) {
            controllers.save.setNotice(message, "error");
        }
        return false;
    }
    const folderName = extractVaultFileName(normalizedSource);
    const nextFolderPath =
        normalizedParent.length > 0 ? `${normalizedParent}/${folderName}` : folderName;
    if (nextFolderPath === normalizedSource) {
        return false;
    }

    for (const pane of runtime.getVisiblePanes()) {
        if (isVaultActionStale(runtime, expectedGeneration)) {
            logStaleVaultActionAborted(runtime, "move_folder", { folderPath: normalizedSource });
            return false;
        }
        const isMovingPaneResource =
            isPathInsideFolder(pane.activeDetail?.relativePath, normalizedSource) ||
            isPathInsideFolder(pane.activeInvalidNom?.relativePath, normalizedSource) ||
            isPathInsideFolder(pane.activeVaultFile?.relativePath, normalizedSource);
        if (
            isMovingPaneResource &&
            !(await controllers.save.ensureActiveChangesSaved(pane.paneId))
        ) {
            return false;
        }
    }
    if (isVaultActionStale(runtime, expectedGeneration) || state.isCommittingRename) {
        logStaleVaultActionAborted(runtime, "move_folder", { folderPath: normalizedSource });
        return false;
    }

    state.isCommittingRename = true;
    try {
        const moved = await invokePluginMoveFolder(runtime, normalizedSource, nextFolderPath);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        clearPaneRenamePath(runtime, "folder", normalizedSource);
        remapExpandedFoldersForRename(
            state.expandedFolders,
            moved.oldRelativePath,
            moved.newRelativePath
        );
        expandAncestorFolders(state.expandedFolders, moved.newRelativePath);
        const affectedPaneIds = syncWorkspaceAfterFolderRename(
            runtime,
            moved.oldRelativePath,
            moved.newRelativePath
        );
        controllers.bookmarksTags?.handleFolderRenamed?.(
            moved.oldRelativePath,
            moved.newRelativePath
        );
        commitCatalogDeltaUi(
            runtime,
            controllers,
            applyFolderRenamedCatalogDelta(
                state,
                moved.oldRelativePath,
                moved.newRelativePath,
                moved.folders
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
        rerenderVisiblePanesAfterMove(runtime, controllers, affectedPaneIds);
        if (!options?.suppressNotice) {
            controllers.save.setNotice(`Moved folder to ${moved.newRelativePath}.`, "success");
        }
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            const errorMessage = formatErrorMessage(error);
            options?.onErrorMessage?.(errorMessage);
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "move_folder",
                newRelativePath: nextFolderPath,
                oldRelativePath: normalizedSource,
            });
            if (!options?.suppressNotice) {
                controllers.save.setNotice(errorMessage, "error");
            }
        }
        return false;
    } finally {
        state.isCommittingRename = false;
    }
}

/**
 * Prompts the user for a destination parent folder and moves `folderPath` there.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Normalized relative folder path.
 * @returns {Promise<boolean>}
 */
export async function promptMoveFolder(runtime, controllers, folderPath) {
    const expectedGeneration = runtime.state.vaultGeneration;
    const normalized = normalizeVaultRelativePath(folderPath);
    if (normalized.length === 0 || typeof runtime.shell.showPrompt !== "function") {
        return false;
    }
    const destination = await runtime.shell.showPrompt({
        confirmLabel: "Move",
        defaultValue: parentFolderPath(normalized),
        label: "Destination parent folder (leave empty for vault root)",
        placeholder: "projects/archive",
        title: `Move folder "${extractVaultFileName(normalized)}"`,
    });
    if (isVaultActionStale(runtime, expectedGeneration) || runtime.state.isCommittingRename) {
        logStaleVaultActionAborted(runtime, "move_folder", { folderPath: normalized });
        return false;
    }
    if (destination === null || destination === undefined) {
        return false;
    }
    return moveFolderToFolder(runtime, controllers, normalized, destination);
}

/**
 * Moves `sourceRelativePath` into `targetFolderPath` (empty string for vault root) via CoreApi.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} sourceRelativePath Current normalized relative file path.
 * @param {string} targetFolderPath Destination relative folder path (empty string for vault root).
 * @param {{ onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] Optional toast override.
 * @returns {Promise<boolean>}
 */
export async function moveFileToFolder(
    runtime,
    controllers,
    sourceRelativePath,
    targetFolderPath,
    options = {}
) {
    const nextRelativePath = buildMovedVaultFilePath(sourceRelativePath, targetFolderPath);
    if (nextRelativePath === null || nextRelativePath === sourceRelativePath) {
        return false;
    }
    return moveVaultFileToPath(runtime, controllers, sourceRelativePath, nextRelativePath, {
        actionVerb: "Moved",
        keepRenameOnError: false,
        onErrorMessage: options?.onErrorMessage,
        suppressNotice: Boolean(options?.suppressNotice),
    });
}

/**
 * Moves or renames any `.nom` or non-`.nom` vault file safely through permissioned CoreApi transport.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} oldRelativePath Source normalized relative file path.
 * @param {string} newRelativePath Destination normalized relative file path.
 * @param {{ actionVerb?: string, keepRenameOnError?: boolean, onErrorMessage?: (message: string) => void, suppressNotice?: boolean }} [options] UI feedback options.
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
    const expectedGeneration = state.vaultGeneration;
    if (
        !oldRelativePath ||
        !newRelativePath ||
        oldRelativePath === newRelativePath ||
        state.isCommittingRename
    ) {
        return false;
    }

    for (const pane of runtime.getVisiblePanes()) {
        if (isVaultActionStale(runtime, expectedGeneration)) {
            logStaleVaultActionAborted(runtime, "move_file", { oldRelativePath });
            return false;
        }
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
    if (isVaultActionStale(runtime, expectedGeneration) || state.isCommittingRename) {
        logStaleVaultActionAborted(runtime, "move_file", { oldRelativePath });
        return false;
    }

    state.isCommittingRename = true;
    try {
        const moved = await invokePluginMoveVaultFile(runtime, oldRelativePath, newRelativePath);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        clearPaneRenamePath(runtime, "file", oldRelativePath);
        expandAncestorFolders(state.expandedFolders, moved.newRelativePath);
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
        if (!moved.isNom || !moved.entity) {
            controllers.bookmarksTags?.handleFileMoved?.(
                moved.oldRelativePath,
                moved.newRelativePath
            );
        }
        commitCatalogDeltaUi(runtime, controllers, moveDelta);
        rerenderVisiblePanesAfterMove(runtime, controllers, affectedPaneIds);
        const verb = options.actionVerb || "Moved";
        if (!options.suppressNotice) {
            controllers.save.setNotice(`${verb} file to ${moved.newRelativePath}.`, "success");
        }
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            const errorMessage = formatErrorMessage(error);
            options.onErrorMessage?.(errorMessage);
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "move_file",
                newRelativePath,
                oldRelativePath,
            });
            if (!options.suppressNotice) {
                controllers.save.setNotice(errorMessage, "error");
            }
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
    const expectedGeneration = state.vaultGeneration;
    if (!oldFolderPath || !newFolderName || state.isCommittingRename) {
        return false;
    }

    for (const pane of runtime.getVisiblePanes()) {
        if (isVaultActionStale(runtime, expectedGeneration)) {
            logStaleVaultActionAborted(runtime, "rename_folder", { folderPath: oldFolderPath });
            return false;
        }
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
    if (isVaultActionStale(runtime, expectedGeneration) || state.isCommittingRename) {
        logStaleVaultActionAborted(runtime, "rename_folder", { folderPath: oldFolderPath });
        return false;
    }

    state.isCommittingRename = true;
    try {
        const renamed = await invokePluginRenameFolder(runtime, oldFolderPath, newFolderName);
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            return false;
        }
        clearPaneRenamePath(runtime, "folder", oldFolderPath);
        remapExpandedFoldersForRename(
            state.expandedFolders,
            renamed.oldRelativePath,
            renamed.newRelativePath
        );
        expandAncestorFolders(state.expandedFolders, renamed.newRelativePath);
        const affectedPaneIds = syncWorkspaceAfterFolderRename(
            runtime,
            renamed.oldRelativePath,
            renamed.newRelativePath
        );
        controllers.bookmarksTags?.handleFolderRenamed?.(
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
        rerenderVisiblePanesAfterMove(runtime, controllers, affectedPaneIds);
        controllers.save.setNotice(`Renamed folder to ${renamed.newRelativePath}.`, "success");
        return true;
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
            logDocsDiagnostic(runtime, "error", "docs.file_action_failed", error, {
                action: "rename_folder",
                folderPath: oldFolderPath,
            });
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
    const expectedGeneration = runtime.state.vaultGeneration;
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
        if (!isVaultActionStale(runtime, expectedGeneration)) {
            logDocsDiagnostic(runtime, "warn", "docs.file_action_failed", error, {
                action: "reveal_in_explorer",
                relativePath,
            });
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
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
    expandAncestorFolders(runtime.state.expandedFolders, relativePath);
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
    expandAncestorFolders(runtime.state.expandedFolders, folderPath);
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

function isVaultActionStale(runtime, expectedGeneration) {
    return Boolean(runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration);
}

function logStaleVaultActionAborted(runtime, action, meta = null) {
    logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
        ...(meta ?? {}),
        action,
    });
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

function allocateCopyVaultFilePathInFolder(state, sourceRelativePath, targetFolderPath) {
    const baseTarget = buildMovedVaultFilePath(sourceRelativePath, targetFolderPath);
    if (baseTarget === null) {
        return null;
    }
    const existingPaths = collectExistingVaultFilePathsLower(state);
    if (!existingPaths.has(baseTarget.toLowerCase())) {
        return baseTarget;
    }
    const { displayName, extensionSuffix } = splitFileNameStemExtension(
        extractVaultFileName(sourceRelativePath)
    );
    for (let suffixIndex = 1; suffixIndex < 1000; suffixIndex += 1) {
        const suffix = suffixIndex === 1 ? " Copy" : ` Copy ${suffixIndex}`;
        const candidateName = `${displayName}${suffix}${extensionSuffix}`;
        const candidatePath =
            targetFolderPath.length > 0 ? `${targetFolderPath}/${candidateName}` : candidateName;
        if (!existingPaths.has(candidatePath.toLowerCase())) {
            return candidatePath;
        }
    }
    return `${baseTarget}.copy`;
}

function addAncestorFolderPathsLower(targetSet, relativePath, includeSelf) {
    const normalized = normalizeVaultRelativePath(relativePath);
    if (normalized.length === 0) {
        return;
    }
    const segments = normalized.split("/");
    const limit = includeSelf ? segments.length : segments.length - 1;
    let current = "";
    for (let index = 0; index < limit; index += 1) {
        current = current.length > 0 ? `${current}/${segments[index]}` : segments[index];
        targetSet.add(current.toLowerCase());
    }
}

function allocateCopyFolderPathInParent(state, sourceFolderPath, targetParentFolderPath) {
    const existingFolders = new Set();
    for (const folder of state.vaultFolders ?? []) {
        addAncestorFolderPathsLower(existingFolders, folder, true);
    }
    for (const filePath of collectExistingVaultFilePathsLower(state)) {
        existingFolders.add(filePath);
        addAncestorFolderPathsLower(existingFolders, filePath, false);
    }
    const folderName = extractVaultFileName(sourceFolderPath);
    const baseTarget =
        targetParentFolderPath.length > 0 ? `${targetParentFolderPath}/${folderName}` : folderName;
    if (!existingFolders.has(baseTarget.toLowerCase())) {
        return baseTarget;
    }
    for (let suffixIndex = 1; suffixIndex < 1000; suffixIndex += 1) {
        const suffix = suffixIndex === 1 ? " Copy" : ` Copy ${suffixIndex}`;
        const candidateName = `${folderName}${suffix}`;
        const candidatePath =
            targetParentFolderPath.length > 0
                ? `${targetParentFolderPath}/${candidateName}`
                : candidateName;
        if (!existingFolders.has(candidatePath.toLowerCase())) {
            return candidatePath;
        }
    }
    return `${baseTarget}-copy`;
}

function invokePluginCopyFolder(runtime, sourceRelativePath, targetRelativePath) {
    if (typeof runtime.filesApi?.copyFolder === "function") {
        return runtime.filesApi.copyFolder(sourceRelativePath, targetRelativePath);
    }
    if (typeof runtime.transport?.pluginCopyFolder === "function") {
        return runtime.transport.pluginCopyFolder("app-docs", sourceRelativePath, targetRelativePath);
    }
    throw new Error("Folder copy is unavailable in this environment.");
}

function collectExistingVaultFilePathsLower(state) {
    const existingPaths = new Set();
    for (const file of state.vaultFiles ?? []) {
        existingPaths.add(normalizeVaultRelativePath(file?.relativePath).toLowerCase());
    }
    for (const entity of state.allEntities ?? []) {
        existingPaths.add(normalizeVaultRelativePath(entity?.relativePath).toLowerCase());
    }
    return existingPaths;
}

function clearPaneActiveResource(runtime, controllers, pane) {
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    controllers.renderer.disposeActivePluginHost(pane.paneId);
    detachPaneFromDocument(runtime, pane);
    pane.activeDetail = null;
    pane.activeInvalidNom = null;
    pane.activeVaultFile = null;
    pane.activeNomDiagnostic = null;
    pane.activeLayer2Validation = null;
    pane.activeRulesetErrors = [];
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.rawTextEditor = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
}

function folderHasDescendants(state, folderPath) {
    const prefix = `${folderPath}/`;
    if ((state.vaultFolders ?? []).some((entry) => normalizeVaultRelativePath(entry).startsWith(prefix))) {
        return true;
    }
    if ((state.allEntities ?? []).some((entry) => normalizeVaultRelativePath(entry?.relativePath).startsWith(prefix))) {
        return true;
    }
    return (state.vaultFiles ?? []).some((entry) =>
        normalizeVaultRelativePath(entry?.relativePath).startsWith(prefix)
    );
}

function invokePluginCopyVaultFile(runtime, sourceRelativePath, targetRelativePath) {
    if (runtime.filesApi && typeof runtime.filesApi.copyVaultFile === "function") {
        return runtime.filesApi.copyVaultFile(sourceRelativePath, targetRelativePath);
    }
    if (typeof runtime.transport.pluginCopyVaultFile === "function") {
        return runtime.transport.pluginCopyVaultFile(
            runtime.pluginId,
            sourceRelativePath,
            targetRelativePath
        );
    }
    return Promise.reject(new Error("Duplicating vault files is unavailable in this environment."));
}

function invokePluginCreateRawTextFile(runtime, relativePath, content) {
    if (runtime.filesApi && typeof runtime.filesApi.createRawTextFile === "function") {
        return runtime.filesApi.createRawTextFile(relativePath, content);
    }
    if (typeof runtime.transport.pluginCreateRawTextFile === "function") {
        return runtime.transport.pluginCreateRawTextFile(runtime.pluginId, relativePath, content);
    }
    if (typeof runtime.transport.createRawTextFile === "function") {
        return runtime.transport.createRawTextFile(relativePath, content);
    }
    return Promise.reject(new Error("Creating plain text files is unavailable in this environment."));
}

function invokePluginDeleteFolder(runtime, folderPath, recursive) {
    if (runtime.filesApi && typeof runtime.filesApi.deleteFolder === "function") {
        return runtime.filesApi.deleteFolder(folderPath, { recursive: Boolean(recursive) });
    }
    if (typeof runtime.transport.pluginDeleteFolder === "function") {
        return runtime.transport.pluginDeleteFolder(
            runtime.pluginId,
            folderPath,
            Boolean(recursive)
        );
    }
    return Promise.reject(new Error("Deleting vault folders is unavailable in this environment."));
}

function invokePluginDeleteVaultFile(runtime, relativePath, expectedRevision) {
    if (runtime.filesApi && typeof runtime.filesApi.deleteVaultFile === "function") {
        return runtime.filesApi.deleteVaultFile(relativePath, expectedRevision);
    }
    if (typeof runtime.transport.pluginDeleteVaultFile === "function") {
        return runtime.transport.pluginDeleteVaultFile(
            runtime.pluginId,
            relativePath,
            expectedRevision
        );
    }
    return Promise.reject(new Error("Deleting vault files is unavailable in this environment."));
}

function invokePluginMoveFolder(runtime, oldRelativePath, newRelativePath) {
    if (runtime.filesApi && typeof runtime.filesApi.moveFolder === "function") {
        return runtime.filesApi.moveFolder(oldRelativePath, newRelativePath);
    }
    if (typeof runtime.transport.pluginMoveFolder === "function") {
        return runtime.transport.pluginMoveFolder(
            runtime.pluginId,
            oldRelativePath,
            newRelativePath
        );
    }
    return Promise.reject(new Error("Moving vault folders is unavailable in this environment."));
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
        } catch (error) {
            logDocsDiagnostic(runtime, "warn", "docs.file_action_failed", error, {
                action: "refresh_after_folder_rename",
                entityId: activeId,
                paneId: pane.paneId,
            });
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
            controllers.renderer.renderActiveWorkspace(pane.paneId, {
                syncRawText: !controllers.save.isRawDirty(pane.paneId),
            });
        }
    }
    controllers.navigation.syncWindowShellMeta();
}

/**
 * Rewrites open non-`.nom` window views and active pane resources inside a renamed folder across all visible panes,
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
        const rewritten = rewritePanePathsForFolderRename(pane, oldFolderPath, newFolderPath, {
            deferDocumentRekey: true,
            hideMoveForm: true,
        });
        if (rewritten.docChanged || rewritten.fileChanged || rewritten.invalidNomChanged) {
            affectedPaneIds.add(pane.paneId);
            if (
                pane.document !== null &&
                rewritten.rewrittenPath !== null &&
                !rekeyedDocuments.has(pane.document)
            ) {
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
 * Updates active document, active non-`.nom` file, and window views in memory across panes after a file move or rename,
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
