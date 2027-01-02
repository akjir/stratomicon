// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Sequential, epoch-guarded batch move, copy, prompt-move, and delete workflows for multi-selected
 * files and folders in the `app-docs` Left Files tree.
 */

import { logDocsDiagnostic } from "./app_docs_runtime.js";
import {
    copyFileToFolder,
    copyFolderToFolder,
    deleteFolderByPath,
    deleteVaultFileByPath,
    moveFileToFolder,
    moveFolderToFolder,
} from "./file_actions.js";
import {
    clearTreeSelection,
    pruneDescendantTreeSelections,
    resolveCommonParentFolder,
} from "./file_tree_selection.js";
import {
    isPathInsideFolder,
    normalizeVaultRelativePath,
    parentFolderPath,
} from "./workspace_helpers.js";

/**
 * @typedef {import("./file_tree_selection.js").TreeSelectionEntry} TreeSelectionEntry
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Copies one or more selected files and/or folders sequentially into `targetFolderPath` (`""` for vault root).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ReadonlyArray<TreeSelectionEntry>} entries Candidate source entries.
 * @param {string} targetFolderPath Destination folder path (`""` for vault root).
 * @returns {Promise<boolean>}
 */
export async function copyEntriesToFolder(runtime, controllers, entries, targetFolderPath) {
    const effectiveEntries = pruneDescendantTreeSelections(entries);
    if (effectiveEntries.length === 0 || runtime.disposed) {
        return false;
    }
    const normalizedTarget = normalizeVaultRelativePath(targetFolderPath);
    if (hasSelfOrDescendantFolderTarget(effectiveEntries, normalizedTarget)) {
        controllers.save.setNotice(
            "Cannot copy a folder into itself or one of its subfolders.",
            "error"
        );
        return false;
    }
    if (effectiveEntries.length === 1) {
        const single = effectiveEntries[0];
        return single.kind === "folder"
            ? copyFolderToFolder(runtime, controllers, single.relativePath, normalizedTarget)
            : copyFileToFolder(runtime, controllers, single.relativePath, normalizedTarget);
    }

    const expectedGeneration = runtime.state.vaultGeneration;
    let copiedCount = 0;
    let failedCount = 0;
    /** @type {string | null} */
    let firstError = null;
    const recordError = (message) => {
        if (firstError === null && typeof message === "string" && message.length > 0) {
            firstError = message;
        }
    };

    for (const entry of effectiveEntries) {
        if (runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration) {
            logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
                action: "batch_copy",
                folderPath: normalizedTarget,
            });
            return copiedCount > 0;
        }
        const ok =
            entry.kind === "folder"
                ? await copyFolderToFolder(
                      runtime,
                      controllers,
                      entry.relativePath,
                      normalizedTarget,
                      { onErrorMessage: recordError, suppressNotice: true }
                  )
                : await copyFileToFolder(
                      runtime,
                      controllers,
                      entry.relativePath,
                      normalizedTarget,
                      { onErrorMessage: recordError, suppressNotice: true }
                  );
        if (ok) {
            copiedCount += 1;
        } else {
            failedCount += 1;
        }
    }

    if (runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration) {
        return copiedCount > 0;
    }

    const destinationLabel = normalizedTarget.length > 0 ? normalizedTarget : "vault root";
    if (failedCount > 0) {
        logDocsDiagnostic(runtime, "warn", "docs.batch_copy_partial_failure", firstError, {
            action: "batch_copy",
            failedCount,
            folderPath: normalizedTarget,
            movedCount: copiedCount,
        });
        if (copiedCount > 0) {
            controllers.save.setNotice(
                `Copied ${copiedCount} of ${effectiveEntries.length} items; ${failedCount} failed${firstError ? `: ${firstError}` : "."}`,
                "warn"
            );
        } else {
            controllers.save.setNotice(
                firstError ?? "Could not copy selected items.",
                "error"
            );
        }
        return copiedCount > 0;
    }

    if (copiedCount > 0) {
        logDocsDiagnostic(runtime, "debug", "docs.batch_copy_completed", null, {
            action: "batch_copy",
            folderPath: normalizedTarget,
            movedCount: copiedCount,
        });
        controllers.save.setNotice(
            `Copied ${copiedCount} ${copiedCount === 1 ? "item" : "items"} to ${destinationLabel}.`,
            "success"
        );
    }
    return copiedCount > 0;
}

/**
 * Deletes multiple selected files and/or folders after a single confirmation prompt.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ReadonlyArray<TreeSelectionEntry>} entries Candidate entries to delete.
 * @param {string} [paneId] Originating window ID.
 * @returns {Promise<boolean>}
 */
export async function deleteSelectedEntries(runtime, controllers, entries, paneId) {
    const effectiveEntries = pruneDescendantTreeSelections(entries);
    if (effectiveEntries.length === 0 || runtime.disposed) {
        return false;
    }
    if (effectiveEntries.length === 1) {
        const single = effectiveEntries[0];
        if (single.kind === "folder") {
            return deleteFolderByPath(runtime, controllers, single.relativePath);
        }
        return deleteVaultFileByPath(runtime, controllers, single.relativePath);
    }

    const expectedGeneration = runtime.state.vaultGeneration;
    const hasFolder = effectiveEntries.some((entry) => entry.kind === "folder");
    if (typeof runtime.shell.showConfirm === "function") {
        const confirmed = await runtime.shell.showConfirm({
            body: hasFolder
                ? `Permanently delete ${effectiveEntries.length} selected items (including folder contents) from the vault?`
                : `Permanently delete ${effectiveEntries.length} selected items from the vault?`,
            confirmDanger: true,
            confirmLabel: `Delete ${effectiveEntries.length} items`,
            title: "Delete selected items",
        });
        if (!confirmed) {
            return false;
        }
        if (runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration) {
            logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
                action: "batch_delete",
                paneId: paneId ?? "",
            });
            return false;
        }
    }

    let deletedCount = 0;
    let failedCount = 0;
    /** @type {string | null} */
    let firstError = null;
    const recordError = (message) => {
        if (firstError === null && typeof message === "string" && message.length > 0) {
            firstError = message;
        }
    };

    for (const entry of effectiveEntries) {
        if (runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration) {
            logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
                action: "batch_delete",
                paneId: paneId ?? "",
            });
            return deletedCount > 0;
        }
        let deleted = false;
        if (entry.kind === "folder") {
            deleted = await deleteFolderByPath(runtime, controllers, entry.relativePath, {
                confirm: false,
                onErrorMessage: recordError,
                suppressNotice: true,
            });
        } else {
            const indexedEntity =
                runtime.state.entityPathLookup?.get(
                    normalizeVaultRelativePath(entry.relativePath)
                ) ?? null;
            if (indexedEntity !== null) {
                deleted = Boolean(
                    await controllers.navigation.deleteEntityById(indexedEntity.id, {
                        confirm: false,
                        onErrorMessage: recordError,
                        suppressNotice: true,
                    })
                );
            } else {
                deleted = await deleteVaultFileByPath(runtime, controllers, entry.relativePath, {
                    confirm: false,
                    onErrorMessage: recordError,
                    suppressNotice: true,
                });
            }
        }
        if (deleted) {
            deletedCount += 1;
        } else {
            failedCount += 1;
        }
    }

    if (runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration) {
        return deletedCount > 0;
    }

    clearSelectionsAcrossPanes(runtime, controllers);

    if (failedCount > 0) {
        logDocsDiagnostic(runtime, "warn", "docs.batch_delete_partial_failure", firstError, {
            action: "batch_delete",
            failedCount,
            movedCount: deletedCount,
        });
        if (deletedCount > 0) {
            controllers.save.setNotice(
                `Deleted ${deletedCount} of ${effectiveEntries.length} items; ${failedCount} failed${firstError ? `: ${firstError}` : "."}`,
                "warn"
            );
        } else {
            controllers.save.setNotice(
                firstError ?? "Could not delete selected items.",
                "error"
            );
        }
        return deletedCount > 0;
    }

    if (deletedCount > 0) {
        logDocsDiagnostic(runtime, "debug", "docs.batch_delete_completed", null, {
            action: "batch_delete",
            movedCount: deletedCount,
        });
        controllers.save.setNotice(
            `Deleted ${deletedCount} ${deletedCount === 1 ? "item" : "items"}.`,
            "info"
        );
    }
    return deletedCount > 0;
}

/**
 * Moves one or more selected files and/or folders sequentially into `targetFolderPath` (`""` for vault root).
 * Prunes nested descendants under selected folders and skips entries already located in `targetFolderPath`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ReadonlyArray<TreeSelectionEntry>} entries Candidate source entries.
 * @param {string} targetFolderPath Destination folder path (`""` for vault root).
 * @returns {Promise<boolean>}
 */
export async function moveEntriesToFolder(runtime, controllers, entries, targetFolderPath) {
    const effectiveEntries = pruneDescendantTreeSelections(entries);
    if (effectiveEntries.length === 0 || runtime.disposed) {
        return false;
    }
    const normalizedTarget = normalizeVaultRelativePath(targetFolderPath);
    if (hasSelfOrDescendantFolderTarget(effectiveEntries, normalizedTarget)) {
        controllers.save.setNotice(
            "Cannot move a folder into itself or one of its subfolders.",
            "error"
        );
        return false;
    }

    const movableEntries = effectiveEntries.filter(
        (entry) => parentFolderPath(entry.relativePath) !== normalizedTarget
    );
    if (movableEntries.length === 0) {
        return false;
    }

    if (effectiveEntries.length === 1) {
        const single = movableEntries[0];
        const moved =
            single.kind === "folder"
                ? await moveFolderToFolder(runtime, controllers, single.relativePath, normalizedTarget)
                : await moveFileToFolder(runtime, controllers, single.relativePath, normalizedTarget);
        if (moved && !runtime.disposed) {
            clearSelectionsAcrossPanes(runtime, controllers);
        }
        return moved;
    }

    const expectedGeneration = runtime.state.vaultGeneration;
    let movedCount = 0;
    let failedCount = 0;
    /** @type {string | null} */
    let firstError = null;
    const recordError = (message) => {
        if (firstError === null && typeof message === "string" && message.length > 0) {
            firstError = message;
        }
    };

    for (const entry of movableEntries) {
        if (runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration) {
            logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
                action: "batch_move",
                folderPath: normalizedTarget,
            });
            return movedCount > 0;
        }
        const ok =
            entry.kind === "folder"
                ? await moveFolderToFolder(
                      runtime,
                      controllers,
                      entry.relativePath,
                      normalizedTarget,
                      { onErrorMessage: recordError, suppressNotice: true }
                  )
                : await moveFileToFolder(
                      runtime,
                      controllers,
                      entry.relativePath,
                      normalizedTarget,
                      { onErrorMessage: recordError, suppressNotice: true }
                  );
        if (ok) {
            movedCount += 1;
        } else {
            failedCount += 1;
        }
    }

    if (runtime.disposed || runtime.state.vaultGeneration !== expectedGeneration) {
        return movedCount > 0;
    }

    if (movedCount > 0) {
        clearSelectionsAcrossPanes(runtime, controllers);
    }

    const destinationLabel = normalizedTarget.length > 0 ? normalizedTarget : "vault root";
    if (failedCount > 0) {
        logDocsDiagnostic(runtime, "warn", "docs.batch_move_partial_failure", firstError, {
            action: "batch_move",
            failedCount,
            folderPath: normalizedTarget,
            movedCount,
        });
        if (movedCount > 0) {
            controllers.save.setNotice(
                `Moved ${movedCount} of ${movableEntries.length} items; ${failedCount} failed${firstError ? `: ${firstError}` : "."}`,
                "warn"
            );
        } else {
            controllers.save.setNotice(
                firstError ?? "Could not move selected items.",
                "error"
            );
        }
        return movedCount > 0;
    }

    if (movedCount > 0) {
        logDocsDiagnostic(runtime, "debug", "docs.batch_move_completed", null, {
            action: "batch_move",
            folderPath: normalizedTarget,
            movedCount,
        });
        controllers.save.setNotice(
            `Moved ${movedCount} ${movedCount === 1 ? "item" : "items"} to ${destinationLabel}.`,
            "success"
        );
    }
    return movedCount > 0;
}

/**
 * Prompts for a destination folder path (empty string for vault root) and moves all effective
 * selected entries there.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ReadonlyArray<TreeSelectionEntry>} entries Candidate selected entries.
 * @param {string} [paneId] Originating window ID.
 * @returns {Promise<boolean>}
 */
export async function promptMoveSelectedEntries(runtime, controllers, entries, paneId) {
    const effectiveEntries = pruneDescendantTreeSelections(entries);
    if (
        effectiveEntries.length === 0 ||
        runtime.disposed ||
        typeof runtime.shell.showPrompt !== "function"
    ) {
        return false;
    }
    const expectedGeneration = runtime.state.vaultGeneration;
    const count = effectiveEntries.length;
    const destination = await runtime.shell.showPrompt({
        confirmLabel: "Move",
        defaultValue: resolveCommonParentFolder(effectiveEntries),
        label: "Destination folder (leave empty for vault root)",
        placeholder: "projects/archive",
        title: `Move ${count} ${count === 1 ? "item" : "items"}`,
    });
    if (
        runtime.disposed ||
        runtime.state.vaultGeneration !== expectedGeneration ||
        runtime.state.isCommittingRename
    ) {
        logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
            action: "batch_move",
            paneId: paneId ?? "",
        });
        return false;
    }
    if (destination === null || destination === undefined) {
        return false;
    }
    return moveEntriesToFolder(runtime, controllers, effectiveEntries, destination);
}

/**
 * Clears file tree selections across mounted panes after a batch mutation and re-syncs tree UI.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
function clearSelectionsAcrossPanes(runtime, controllers) {
    const selectionApi = runtime.ui?.selection ?? null;
    for (const pane of runtime.getMountedPanes()) {
        if (pane.fileTreeSelection && pane.fileTreeSelection.selectedIds.size > 0) {
            clearTreeSelection(pane.fileTreeSelection, selectionApi);
        }
    }
    controllers.explorer.renderFileTree();
}

/**
 * Returns true when `targetFolderPath` equals or lies inside any folder entry in `entries`.
 * @param {ReadonlyArray<TreeSelectionEntry>} entries Pruned source entries.
 * @param {string} targetFolderPath Normalized target folder path (`""` for vault root).
 * @returns {boolean}
 */
function hasSelfOrDescendantFolderTarget(entries, targetFolderPath) {
    if (targetFolderPath.length === 0) {
        return false;
    }
    for (const entry of entries) {
        if (entry.kind === "folder" && isPathInsideFolder(targetFolderPath, entry.relativePath)) {
            return true;
        }
    }
    return false;
}
