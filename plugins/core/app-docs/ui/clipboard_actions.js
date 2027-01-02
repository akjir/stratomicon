// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unified Shell Clipboard (`STRAT-PLUGIN-025`) integration for `app-docs`:
 * - Files & folders Cut/Copy/Paste (vault files, recursive folders, and OS file import)
 * - Building-block Cut/Copy/Paste (fresh Base62 IDs, schema validation, safe post-commit cut removal)
 * - Text input & Raw `.nom` editor Cut/Copy/Paste and dynamic `Paste as...` submenu projection
 * - Registrable `app-docs:*` contextual paste actions (`Paste interlink`, `Paste relative path`, etc.)
 * - Per-window `windowShell.registerClipboardTarget` and `.is-clipboard-cut` visual dimming
 */

import { logDocsDiagnostic } from "./app_docs_runtime.js";
import { cloneNomFile, insertClonedBlocksAt } from "./editor_model.js";
import {
    parseTreeSelectionKey,
    pruneDescendantTreeSelections,
    resolveSelectedTreeEntries,
} from "./file_tree_selection.js";
import {
    canDeleteOrCutBlock,
    canInsertAtGap,
    computeFixedBlockPolicy,
    isTemplateEntity,
    resolveDefaultInsertGap,
    stripFixedAttributeFromBlock,
} from "./fixed_blocks_model.js";
import { inlineToDisplayText } from "./inline.js";
import { formatListBlockDisplayText } from "./list_block_component.js";
import {
    cloneNomAst,
    findBlockRuleForEntityNode,
    getBlockDirectFields,
    getBlockFieldString,
} from "./nom_ast_helpers.js";
import {
    expandAncestorFolders,
    extractVaultFileName,
    formatErrorMessage,
    normalizeVaultRelativePath,
    parentFolderPath,
    splitFileNameStemExtension,
} from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * @typedef {{
 *   blockId: string | null,
 *   clipboardId: string | null,
 *   entityId: string | null,
 *   entries?: Array<{ isFolder: boolean, relativePath: string }>,
 *   isFolder: boolean,
 *   kind: "nom-block" | "vault-entry",
 *   pending: boolean,
 *   relativePath: string | null,
 *   vaultGeneration: number,
 * }} ActiveCutTarget
 */

/** @type {WeakMap<AppBaseRuntime, ActiveCutTarget>} */
const ACTIVE_CUT_BY_RUNTIME = new WeakMap();
const AUDIO_CLIPBOARD_EXTENSIONS = new Set([".aac", ".flac", ".m4a", ".mp3", ".ogg", ".opus", ".wav"]);
const BARE_ENUM_TOKEN_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** @type {WeakSet<HTMLElement>} */
const CONTAINERS_WITH_CUT_DIMMING = new WeakSet();
const IMAGE_CLIPBOARD_EXTENSIONS = new Set([
    ".avif",
    ".bmp",
    ".gif",
    ".ico",
    ".jpeg",
    ".jpg",
    ".png",
    ".svg",
    ".webp",
]);
const MAX_CLIPBOARD_SAME_PLUGIN_CUT_CHARS = 12_000;
const MAX_CLIPBOARD_SAME_PLUGIN_CUT_ENTRIES = 128;
const NON_MEDIA_EDITOR_PASTE_ACTION_IDS = new Set([
    "app-docs:paste-blocks",
    "app-docs:paste-interlink",
]);
const VIDEO_CLIPBOARD_EXTENSIONS = new Set([
    ".3gp",
    ".avi",
    ".m4v",
    ".mkv",
    ".mov",
    ".mp4",
    ".mpeg",
    ".mpg",
    ".ogv",
    ".rm",
    ".webm",
    ".wmv",
]);

/**
 * Clears tracked active cut dimming state and removes `.is-clipboard-cut` across owned containers.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function clearCutDimmingState(runtime) {
    ACTIVE_CUT_BY_RUNTIME.delete(runtime);
    for (const container of runtime.ownedContainers ?? []) {
        clearCutDimmingInContainer(container);
    }
}

/**
 * Copies or cuts one or more vault file/folder entries onto the unified Shell clipboard,
 * pruning nested descendants beneath selected folders and tracking multi-row cut dimming.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ReadonlyArray<{ entityId?: string | null, isFolder?: boolean, kind?: "file" | "folder", relativePath: string }>} rawEntries Target vault entries.
 * @param {"copy" | "cut"} effect Clipboard effect.
 * @returns {Promise<boolean>}
 */
export async function copyOrCutVaultEntries(runtime, controllers, rawEntries, effect) {
    const { shell, state } = runtime;
    if (!Array.isArray(rawEntries) || rawEntries.length === 0 || typeof shell.clipboard?.write !== "function") {
        return false;
    }
    const normalizedInput = [];
    for (const rawEntry of rawEntries) {
        if (!rawEntry || typeof rawEntry.relativePath !== "string") {
            continue;
        }
        const normalizedPath = normalizeVaultRelativePath(rawEntry.relativePath);
        if (normalizedPath.length === 0) {
            continue;
        }
        const isFolder = Boolean(rawEntry.isFolder) || rawEntry.kind === "folder";
        normalizedInput.push({
            entityId: typeof rawEntry.entityId === "string" ? rawEntry.entityId : null,
            kind: /** @type {"file" | "folder"} */ (isFolder ? "folder" : "file"),
            relativePath: normalizedPath,
        });
    }
    const effectiveEntries = pruneDescendantTreeSelections(normalizedInput);
    if (effectiveEntries.length === 0) {
        return false;
    }

    /** @type {Array<{ entityDirective: string | null, entityId: string | null, isDir: boolean, relativePath: string }>} */
    const vaultFileEntries = [];
    /** @type {Array<{ directive: string, entityId: string, relativePath: string, title: string }>} */
    const nomEntities = [];
    /** @type {Array<{ isFolder: boolean, relativePath: string }>} */
    const cutEntries = [];

    for (const entry of effectiveEntries) {
        const isFolder = entry.kind === "folder";
        const summary =
            !isFolder && typeof entry.entityId === "string" && entry.entityId.length > 0
                ? (state.entityLookup.get(entry.entityId) ?? null)
                : !isFolder
                  ? (state.entityPathLookup?.get(entry.relativePath) ?? null)
                  : null;
        vaultFileEntries.push({
            entityDirective: summary?.directive ?? null,
            entityId: summary?.id ?? entry.entityId ?? null,
            isDir: isFolder,
            relativePath: entry.relativePath,
        });
        cutEntries.push({
            isFolder,
            relativePath: entry.relativePath,
        });
        if (!isFolder && summary !== null) {
            nomEntities.push({
                directive: summary.directive ?? "document",
                entityId: summary.id,
                relativePath: entry.relativePath,
                title: summary.titlePlain || extractVaultFileName(entry.relativePath),
            });
        }
    }

    /** @type {Record<string, unknown>} */
    const dataByType = {
        "stratomicon/vault-files": {
            entries: vaultFileEntries,
        },
        "text/plain": effectiveEntries.map((entry) => entry.relativePath).join("\n"),
    };
    const types = ["stratomicon/vault-files", "text/plain"];
    if (nomEntities.length > 0) {
        dataByType["stratomicon/nom-entities"] = { entities: nomEntities };
        types.splice(1, 0, "stratomicon/nom-entities");
    }

    const first = effectiveEntries[0];
    const firstSummary =
        first.kind === "file" ? (state.entityPathLookup?.get(first.relativePath) ?? null) : null;
    const capturedGeneration = state.vaultGeneration;
    /** @type {ActiveCutTarget | null} */
    let pendingCut = null;
    if (effect === "cut") {
        pendingCut = {
            blockId: null,
            clipboardId: null,
            entityId: firstSummary?.id ?? first.entityId ?? null,
            entries: cutEntries,
            isFolder: first.kind === "folder",
            kind: "vault-entry",
            pending: true,
            relativePath: first.relativePath,
            vaultGeneration: capturedGeneration,
        };
        ACTIVE_CUT_BY_RUNTIME.set(runtime, pendingCut);
    }
    const boundedMetaCutEntries =
        effect === "cut" ? buildBoundedClipboardCutMetaEntries(cutEntries) : undefined;
    const written = await shell.clipboard.write({
        dataByType,
        effect,
        samePluginMeta: {
            entityId: firstSummary?.id ?? first.entityId ?? null,
            ...(boundedMetaCutEntries !== undefined ? { entries: boundedMetaCutEntries } : {}),
            isFolder: first.kind === "folder",
            kind: "vault-entry",
            relativePath: first.relativePath,
        },
        types,
    });
    const staleAfterWrite =
        runtime.disposed || state.vaultGeneration !== capturedGeneration;
    if (pendingCut !== null && ACTIVE_CUT_BY_RUNTIME.get(runtime) === pendingCut) {
        if (written === null || staleAfterWrite) {
            ACTIVE_CUT_BY_RUNTIME.delete(runtime);
            if (!runtime.disposed) {
                syncCutDimmingClasses(runtime, null);
            }
        } else {
            pendingCut.clipboardId = typeof written.id === "string" ? written.id : null;
            pendingCut.pending = false;
            syncCutDimmingClasses(runtime, written);
        }
    }
    if (written === null && !staleAfterWrite && effectiveEntries.length > 1) {
        logDocsDiagnostic(runtime, "warn", "docs.clipboard_write_rejected", null, {
            action: effect === "cut" ? "batch_cut" : "batch_copy",
            rowCount: effectiveEntries.length,
        });
        controllers.save.setNotice(
            "Selection is too large for clipboard. Move items directly or select fewer items.",
            "warn"
        );
        return false;
    }
    if (written !== null && !staleAfterWrite) {
        const label =
            effectiveEntries.length === 1
                ? extractVaultFileName(first.relativePath) || first.relativePath
                : `${effectiveEntries.length} items`;
        controllers.save.setNotice(
            effect === "cut" ? `Cut ${label}.` : `Copied ${label}.`,
            "info"
        );
        return true;
    }
    return false;
}

/**
 * Copies or cuts one vault file or folder entry onto the unified Shell clipboard.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ entityId?: string | null, isFolder: boolean, relativePath: string }} entry Target vault entry.
 * @param {"copy" | "cut"} effect Clipboard effect.
 * @returns {Promise<boolean>}
 */
export async function copyOrCutVaultEntry(runtime, controllers, entry, effect) {
    if (!entry || typeof entry.relativePath !== "string") {
        return false;
    }
    return copyOrCutVaultEntries(runtime, controllers, [entry], effect);
}

/**
 * Copies or cuts one building block onto the unified Shell clipboard (`stratomicon/nom-blocks` + `text/plain`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {number} blockIndex Zero-based block index.
 * @param {"copy" | "cut"} effect Clipboard effect.
 * @param {string} [paneId] Target window ID.
 * @returns {Promise<boolean>}
 */
export async function copyOrCutBlock(runtime, controllers, blockIndex, effect, paneId) {
    const { shell, state } = runtime;
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || typeof shell.clipboard?.write !== "function") {
        return false;
    }
    if (effect === "cut" && !pane.editMode) {
        return false;
    }
    const entity = pane.draftFile?.entity ?? pane.activeDetail.file.entity;
    const blocks = entity?.blocks;
    if (!Array.isArray(blocks) || blockIndex < 0 || blockIndex >= blocks.length) {
        return false;
    }
    if (effect === "cut" && !canDeleteOrCutBlock(entity, blockIndex)) {
        controllers.save.setNotice(
            "Fixed blocks cannot be cut in visual Edit mode. Use Copy or switch to Raw .nom mode.",
            "info"
        );
        return false;
    }
    const sourceBlock = blocks[blockIndex];
    const clonedBlock = cloneNomAst(sourceBlock);
    const plainText = formatBlockPlainText(sourceBlock, state.entityLookup);
    const dataByType = {
        "stratomicon/nom-blocks": {
            blocks: [clonedBlock],
            sourceEntityDirective: entity.directive,
            sourceEntityId: entity.id,
        },
    };
    const types = ["stratomicon/nom-blocks"];
    if (plainText.length > 0) {
        dataByType["text/plain"] = plainText;
        types.push("text/plain");
    }
    const capturedGeneration = state.vaultGeneration;
    /** @type {ActiveCutTarget | null} */
    let pendingCut = null;
    if (effect === "cut") {
        pendingCut = {
            blockId: sourceBlock.id,
            clipboardId: null,
            entityId: entity.id,
            isFolder: false,
            kind: "nom-block",
            pending: true,
            relativePath: null,
            vaultGeneration: capturedGeneration,
        };
        ACTIVE_CUT_BY_RUNTIME.set(runtime, pendingCut);
    }
    const written = await shell.clipboard.write({
        dataByType,
        effect,
        samePluginMeta: {
            blockId: sourceBlock.id,
            entityId: entity.id,
            kind: "nom-block",
        },
        types,
    });
    const staleAfterWrite =
        runtime.disposed || state.vaultGeneration !== capturedGeneration;
    if (pendingCut !== null && ACTIVE_CUT_BY_RUNTIME.get(runtime) === pendingCut) {
        if (written === null || staleAfterWrite) {
            ACTIVE_CUT_BY_RUNTIME.delete(runtime);
            if (!runtime.disposed) {
                syncCutDimmingClasses(runtime, null);
            }
        } else {
            pendingCut.clipboardId = typeof written.id === "string" ? written.id : null;
            pendingCut.pending = false;
            syncCutDimmingClasses(runtime, written);
        }
    }
    if (written !== null && !staleAfterWrite) {
        controllers.save.setNotice(
            effect === "cut" ? "Cut block." : "Copied block.",
            "info"
        );
        return true;
    }
    return false;
}

/**
 * Pastes vault files/folders (copying or moving on cut) or external OS files into `targetFolderPath`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} targetFolderPath Destination folder (`""` for vault root).
 * @param {ClipboardPayload | null} [explicitPayload] Optional pre-read clipboard payload.
 * @returns {Promise<{ accepted: boolean, consumeCut: boolean, effect: "copy" | "cut" | "none" }>}
 */
export async function pasteIntoFolder(
    runtime,
    controllers,
    targetFolderPath,
    explicitPayload = null
) {
    const { filesApi, shell, state } = runtime;
    const none = { accepted: false, consumeCut: false, effect: /** @type {"none"} */ ("none") };
    if (runtime.disposed) {
        return none;
    }
    const capturedGeneration = state.vaultGeneration;
    const payload =
        explicitPayload ??
        (typeof shell.clipboard?.read === "function" ? await shell.clipboard.read() : null);
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
            action: "paste_into_folder",
            folderPath: normalizeVaultRelativePath(targetFolderPath),
        });
        return none;
    }
    if (!payload || typeof payload !== "object") {
        return none;
    }
    const normalizedFolder = normalizeVaultRelativePath(targetFolderPath);

    const vaultEntries = payload.dataByType?.["stratomicon/vault-files"]?.entries ?? null;
    if (Array.isArray(vaultEntries) && vaultEntries.length > 0) {
        const isCut = payload.effect === "cut";
        const normalizedEntries = pruneDescendantTreeSelections(
            vaultEntries
                .filter((entry) => entry && typeof entry.relativePath === "string")
                .map((entry) => ({
                    entityId: typeof entry.entityId === "string" ? entry.entityId : null,
                    kind: /** @type {"file" | "folder"} */ (entry.isDir ? "folder" : "file"),
                    relativePath: normalizeVaultRelativePath(entry.relativePath),
                }))
                .filter((entry) => entry.relativePath.length > 0)
        );
        if (normalizedEntries.length === 0) {
            return none;
        }
        let succeeded = false;
        if (
            normalizedEntries.length > 1 &&
            typeof controllers.explorer.moveEntriesToFolder === "function" &&
            typeof controllers.explorer.copyEntriesToFolder === "function"
        ) {
            succeeded = isCut
                ? await controllers.explorer.moveEntriesToFolder(normalizedEntries, normalizedFolder)
                : await controllers.explorer.copyEntriesToFolder(normalizedEntries, normalizedFolder);
        } else {
            let changedCount = 0;
            for (const entry of normalizedEntries) {
                if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                    logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
                        action: "paste_into_folder",
                        folderPath: normalizedFolder,
                    });
                    return none;
                }
                const ok =
                    entry.kind === "folder"
                        ? isCut
                            ? await controllers.explorer.moveFolderToFolder?.(
                                  entry.relativePath,
                                  normalizedFolder
                              )
                            : await controllers.explorer.copyFolderToFolder?.(
                                  entry.relativePath,
                                  normalizedFolder
                              )
                        : isCut
                          ? await controllers.explorer.moveFileToFolder(
                                entry.relativePath,
                                normalizedFolder
                            )
                          : await controllers.explorer.copyFileToFolder(
                                entry.relativePath,
                                normalizedFolder
                            );
                if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                    logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
                        action: "paste_into_folder",
                        folderPath: normalizedFolder,
                    });
                    return none;
                }
                if (ok) {
                    changedCount += 1;
                }
            }
            succeeded = changedCount > 0;
        }
        if (succeeded) {
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return none;
            }
            if (explicitPayload === null && isCut && typeof shell.clipboard?.consumeCut === "function") {
                shell.clipboard.consumeCut(payload.id);
            }
            return {
                accepted: true,
                consumeCut: isCut,
                effect: isCut ? "cut" : "copy",
            };
        }
        return none;
    }

    const systemEntries = payload.dataByType?.["stratomicon/system-fs-entries"]?.entries ?? null;
    if (Array.isArray(systemEntries) && systemEntries.length > 0 && typeof filesApi?.importVaultFile === "function") {
        const imported = await importOsFilesIntoFolder(
            runtime,
            controllers,
            systemEntries.filter((entry) => entry && !entry.isDir && typeof entry.path === "string").map((entry) => entry.path),
            normalizedFolder
        );
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return none;
        }
        if (imported.length > 0) {
            expandAncestorFolders(state.expandedFolders, imported[0]);
            return { accepted: true, consumeCut: false, effect: "copy" };
        }
    }
    return none;
}

/**
 * Imports one or more host OS file paths into `targetFolderPath` via Core `filesApi.importVaultFile`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ReadonlyArray<string>} hostPaths Host filesystem paths.
 * @param {string} [targetFolderPath] Destination folder (`""` for vault root).
 * @param {{ silentNotice?: boolean }} [options] Optional notification options.
 * @returns {Promise<Array<string>>}
 */
export async function importOsFilesIntoFolder(
    runtime,
    controllers,
    hostPaths,
    targetFolderPath = "",
    options = {}
) {
    const { filesApi, state } = runtime;
    if (runtime.disposed || typeof filesApi?.importVaultFile !== "function") {
        return [];
    }
    const normalizedFolder = normalizeVaultRelativePath(targetFolderPath);
    const existingLower = new Set();
    for (const file of state.vaultFiles ?? []) {
        existingLower.add(normalizeVaultRelativePath(file?.relativePath).toLowerCase());
    }
    for (const entity of state.allEntities ?? []) {
        existingLower.add(normalizeVaultRelativePath(entity?.relativePath).toLowerCase());
    }
    const expectedGeneration = state.vaultGeneration;
    /** @type {Array<string>} */
    const importedPaths = [];
    for (const rawPath of hostPaths) {
        if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
            break;
        }
        const normalizedHost = String(rawPath ?? "").replace(/\\/g, "/");
        const baseName = normalizedHost.split("/").pop() ?? "";
        if (baseName.length === 0) {
            continue;
        }
        const targetPath = allocateUniquePathInFolder(existingLower, normalizedFolder, baseName);
        try {
            const created = await filesApi.importVaultFile(rawPath, targetPath);
            if (runtime.disposed || state.vaultGeneration !== expectedGeneration) {
                break;
            }
            const createdPath = normalizeVaultRelativePath(created?.relativePath ?? targetPath);
            existingLower.add(createdPath.toLowerCase());
            importedPaths.push(createdPath);
        } catch (error) {
            if (!runtime.disposed && state.vaultGeneration === expectedGeneration) {
                controllers.save.setNotice(formatErrorMessage(error), "error");
            }
        }
    }
    if (importedPaths.length > 0 && !runtime.disposed && state.vaultGeneration === expectedGeneration) {
        await controllers.save.refreshCatalogAndStats?.();
        if (
            !options?.silentNotice &&
            !runtime.disposed &&
            state.vaultGeneration === expectedGeneration
        ) {
            controllers.save.setNotice(
                importedPaths.length === 1
                    ? `Imported ${importedPaths[0]}.`
                    : `Imported ${importedPaths.length} files.`,
                "success"
            );
        }
    }
    return importedPaths;
}

/**
 * Validates and inserts cloned building blocks into `paneId` at `insertIndex`, persisting via `saveStructuredEntity`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | undefined} paneId Target window ID.
 * @param {ReadonlyArray<Record<string, any>>} rawBlocks Candidate blocks (`NomBlock` or `{ directive, fields }`).
 * @param {number | null} [insertIndex] Zero-based insertion index (defaults to end).
 * @returns {Promise<boolean>}
 */
export async function insertBlocksIntoPane(runtime, controllers, paneId, rawBlocks, insertIndex = null) {
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null || !pane.editMode) {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    if (pane.inlineTarget !== null) {
        const committed = await controllers.inline.commitInlineEdit(pane.paneId);
        if (!committed) {
            return false;
        }
    }
    if (
        runtime.disposed ||
        runtime.state.vaultGeneration !== capturedGeneration ||
        pane.activeDetail?.file?.entity?.id !== expectedEntityId
    ) {
        return false;
    }
    const activeEntity = pane.activeDetail.file.entity;
    const allowedBlocks = [];
    for (const candidate of rawBlocks ?? []) {
        if (!candidate || typeof candidate !== "object" || typeof candidate.directive !== "string") {
            continue;
        }
        const blockRule = findBlockRuleForEntityNode(
            runtime.state.activeSchema,
            activeEntity,
            candidate.directive
        );
        if (blockRule === null) {
            continue;
        }
        if (Array.isArray(candidate.children) && !candidate.fields) {
            allowedBlocks.push(candidate);
        } else {
            const children = Array.isArray(candidate.children) ? [...candidate.children] : [];
            if (candidate.fields && typeof candidate.fields === "object") {
                for (const [fieldName, rawValue] of Object.entries(candidate.fields)) {
                    if (rawValue === null || rawValue === undefined) {
                        continue;
                    }
                    const argToken = encodeBlockFieldArgument(blockRule, fieldName, rawValue);
                    if (argToken === null) {
                        continue;
                    }
                    children.push({
                        arguments: [argToken],
                        kind: "field",
                        name: fieldName,
                    });
                }
            }
            allowedBlocks.push({
                children,
                directive: candidate.directive,
                id: "",
                modified: null,
            });
        }
    }
    if (allowedBlocks.length === 0) {
        controllers.save.setNotice("Block type is not allowed in this document.", "warn");
        return false;
    }
    const effectiveIndex =
        typeof insertIndex === "number" && Number.isFinite(insertIndex)
            ? Math.trunc(insertIndex)
            : resolveDefaultInsertGap(activeEntity);
    if (effectiveIndex === null || !canInsertAtGap(activeEntity, effectiveIndex)) {
        const policy = computeFixedBlockPolicy(activeEntity);
        controllers.save.setNotice(
            policy.entityFixedAll
                ? "Document structure is locked (fixed=all). Switch to Raw .nom mode to change layout."
                : "Cannot paste blocks inside a fixed zone.",
            "info"
        );
        return false;
    }
    const blocksToInsert = isTemplateEntity(activeEntity)
        ? allowedBlocks
        : allowedBlocks.map((candidate) => {
              const copy = cloneNomAst(candidate);
              stripFixedAttributeFromBlock(copy);
              return copy;
          });
    const inserted = insertClonedBlocksAt(pane.activeDetail.file, blocksToInsert, effectiveIndex);
    if (inserted === null) {
        return false;
    }
    const nextFile = cloneNomFile(pane.activeDetail.file);
    nextFile.entity.blocks = inserted.blocks;
    pane.highlightedBlockId = null;
    const notice =
        inserted.insertedBlockIds.length === 1
            ? `Pasted block as :${inserted.insertedBlockIds[0]}.`
            : `Pasted ${inserted.insertedBlockIds.length} blocks.`;
    const saved = await controllers.save.saveStructuredEntity(nextFile, notice, null, pane.paneId);
    return Boolean(saved);
}

/**
 * Pastes `stratomicon/nom-blocks` from the unified Shell clipboard into `paneId` at `insertIndex`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | undefined} paneId Target window ID.
 * @param {number | null} [insertIndex] Zero-based insertion index.
 * @param {ClipboardPayload | null} [explicitPayload] Optional pre-read clipboard payload.
 * @returns {Promise<{ accepted: boolean, consumeCut: boolean, effect: "copy" | "cut" | "none" }>}
 */
export async function pasteBlocksIntoPane(
    runtime,
    controllers,
    paneId,
    insertIndex = null,
    explicitPayload = null
) {
    const { shell, state } = runtime;
    const none = { accepted: false, consumeCut: false, effect: /** @type {"none"} */ ("none") };
    if (runtime.disposed) {
        return none;
    }
    const capturedGeneration = state.vaultGeneration;
    const payload =
        explicitPayload ??
        (typeof shell.clipboard?.read === "function" ? await shell.clipboard.read() : null);
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        logDocsDiagnostic(runtime, "warn", "docs.stale_vault_action_aborted", null, {
            action: "paste_blocks",
            paneId: paneId ?? "",
        });
        return none;
    }
    if (!payload || typeof payload !== "object") {
        return none;
    }
    const blockPayload = payload.dataByType?.["stratomicon/nom-blocks"];
    if (!Array.isArray(blockPayload?.blocks) || blockPayload.blocks.length === 0) {
        return none;
    }
    const inserted = await insertBlocksIntoPane(
        runtime,
        controllers,
        paneId,
        blockPayload.blocks,
        insertIndex
    );
    if (!inserted || runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        return none;
    }
    const isCut = payload.effect === "cut";
    if (explicitPayload === null && isCut && typeof shell.clipboard?.consumeCut === "function") {
        shell.clipboard.consumeCut(payload.id);
    }
    return {
        accepted: true,
        consumeCut: isCut,
        effect: isCut ? "cut" : "copy",
    };
}

/**
 * Inserts `text` at the current selection/caret in `<input>` or `<textarea>` and dispatches `"input"`.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target editable field.
 * @param {string} text Text to insert.
 * @returns {boolean}
 */
export function insertTextIntoInput(inputElement, text) {
    if (!inputElement || typeof inputElement.value !== "string" || typeof text !== "string") {
        return false;
    }
    const current = inputElement.value;
    const rawStart = Number.isInteger(inputElement.selectionStart)
        ? /** @type {number} */ (inputElement.selectionStart)
        : current.length;
    const rawEnd = Number.isInteger(inputElement.selectionEnd)
        ? /** @type {number} */ (inputElement.selectionEnd)
        : rawStart;
    const start = Math.max(0, Math.min(current.length, rawStart));
    const end = Math.max(start, Math.min(current.length, rawEnd));
    inputElement.value = `${current.slice(0, start)}${text}${current.slice(end)}`;
    const nextCursor = start + text.length;
    if (typeof inputElement.focus === "function") {
        inputElement.focus();
    }
    if (typeof inputElement.setSelectionRange === "function") {
        inputElement.setSelectionRange(nextCursor, nextCursor);
    }
    if (typeof inputElement.dispatchEvent === "function") {
        const EventCtor = inputElement.ownerDocument?.defaultView?.Event ?? globalThis.Event;
        const event =
            typeof EventCtor === "function"
                ? new EventCtor("input", { bubbles: true })
                : /** @type {Event} */ (/** @type {unknown} */ ({ bubbles: true, type: "input" }));
        inputElement.dispatchEvent(event);
    }
    return true;
}

/**
 * Cuts selected text from `inputElement` to the unified Shell clipboard and removes it from the input.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target editable field.
 * @returns {Promise<boolean>}
 */
export async function cutFromTextInput(runtime, inputElement) {
    if (runtime.disposed || !inputElement || typeof inputElement.value !== "string") {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const start = Number.isInteger(inputElement.selectionStart) ? inputElement.selectionStart : 0;
    const end = Number.isInteger(inputElement.selectionEnd) ? inputElement.selectionEnd : start;
    if (end <= start) {
        return false;
    }
    const selectedText = inputElement.value.slice(start, end);
    const wrote =
        typeof runtime.shell.clipboard?.write === "function"
            ? (await runtime.shell.clipboard.write({
                  dataByType: { "text/plain": selectedText },
                  effect: "cut",
                  types: ["text/plain"],
              })) !== null
            : await runtime.shell.copyText(selectedText);
    if (!wrote || runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
        return false;
    }
    return insertTextIntoInput(inputElement, "");
}

/**
 * Pastes plain text (or smart interlink fallback for copied `.nom` files) into `inputElement`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target editable field.
 * @param {boolean} [isPlainUnformatted] True for plain/code/filename inputs (skip interlink syntax).
 * @returns {Promise<boolean>}
 */
export async function pasteIntoTextInput(runtime, inputElement, isPlainUnformatted = false) {
    if (runtime.disposed || typeof runtime.shell.clipboard?.read !== "function") {
        return false;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const payload = await runtime.shell.clipboard.read();
    if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration || !payload) {
        return false;
    }
    if (!isPlainUnformatted) {
        const nomEntities = payload.dataByType?.["stratomicon/nom-entities"]?.entities;
        if (Array.isArray(nomEntities) && nomEntities.length > 0) {
            const links = nomEntities
                .filter((entry) => typeof entry?.entityId === "string" && entry.entityId.length > 0)
                .map((entry) =>
                    typeof entry.title === "string" && entry.title.length > 0
                        ? `[[${entry.entityId}|${entry.title}]]`
                        : `[[${entry.entityId}]]`
                );
            if (links.length > 0) {
                return insertTextIntoInput(inputElement, links.join("\n"));
            }
        }
    }
    const text =
        typeof payload.dataByType?.["text/plain"] === "string"
            ? payload.dataByType["text/plain"]
            : typeof payload.text === "string"
              ? payload.text
              : null;
    if (text === null || text.length === 0) {
        return false;
    }
    return insertTextIntoInput(inputElement, text);
}

/**
 * Builds dynamic `Paste as...` submenu items from `shell.clipboard.resolvePasteMenuSync`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {Record<string, unknown>} surfaceContext Target surface descriptor and insertion callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildPasteAsSubmenuItems(runtime, surfaceContext) {
    const resolveSync = runtime.shell.clipboard?.resolvePasteMenuSync;
    if (typeof resolveSync !== "function") {
        return [];
    }
    const actions = resolveSync(surfaceContext);
    if (!Array.isArray(actions) || actions.length === 0) {
        return [];
    }
    return actions.map((action) => ({
        icon: action.icon ?? undefined,
        label: action.label,
        onSelect: () => {
            void action.run();
        },
    }));
}

/**
 * Registers all `app-docs:*` contextual clipboard paste actions and handles post-commit cut deletion
 * (`clipboard:consumed`) and `.is-clipboard-cut` visual dimming (`clipboard:changed`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Plugin disposer bucket.
 */
export function registerAppDocsClipboardActions(runtime, controllers, disposers) {
    const { shell } = runtime;
    if (typeof shell.clipboard?.registerAction === "function") {
        disposers.push(
            shell.clipboard.registerAction({
                accepts: ["stratomicon/nom-blocks"],
                icon: "layers",
                id: "paste-blocks",
                label: "Paste block",
                priority: 210,
                run: async (payload, surfaceContext) => {
                    const blocks = payload?.dataByType?.["stratomicon/nom-blocks"]?.blocks;
                    if (!Array.isArray(blocks) || blocks.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    if (typeof surfaceContext?.insertBlocks !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const ok = await surfaceContext.insertBlocks(blocks);
                    return {
                        accepted: Boolean(ok),
                        consumeCut: payload.effect === "cut",
                        effect: payload.effect === "cut" ? "cut" : "copy",
                    };
                },
                surfaces: ["nom-editor"],
            }),
            shell.clipboard.registerAction({
                accepts: ["stratomicon/nom-entities", "stratomicon/vault-files"],
                icon: "link",
                id: "paste-interlink",
                label: "Paste interlink",
                priority: 200,
                run: async (payload, surfaceContext) => {
                    const tokens = formatInterlinksFromPayload(runtime, payload);
                    if (tokens.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const joined = tokens.join("\n");
                    if (typeof surfaceContext?.insertText === "function") {
                        return {
                            accepted: Boolean(surfaceContext.insertText(joined)),
                            consumeCut: false,
                            effect: "copy",
                        };
                    }
                    if (typeof surfaceContext?.insertBlocks === "function") {
                        const ok = await surfaceContext.insertBlocks([
                            { children: [], directive: "text", fields: { body: joined } },
                        ]);
                        return { accepted: Boolean(ok), consumeCut: false, effect: "copy" };
                    }
                    return { accepted: false, consumeCut: false, effect: "none" };
                },
                surfaces: ["text-input", "nom-editor", "raw-editor"],
            }),
            shell.clipboard.registerAction({
                accepts: ["stratomicon/system-fs-entries"],
                icon: "external-link",
                id: "paste-local-path-link",
                label: "Paste local path link",
                priority: 180,
                run: (payload, surfaceContext) => {
                    if (typeof surfaceContext?.insertText !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const entries = payload?.dataByType?.["stratomicon/system-fs-entries"]?.entries;
                    if (!Array.isArray(entries) || entries.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const links = entries
                        .filter((entry) => typeof entry?.path === "string" && entry.path.length > 0)
                        .map((entry) => {
                            const name =
                                typeof entry.name === "string" && entry.name.length > 0
                                    ? entry.name
                                    : entry.path.replace(/\\/g, "/").split("/").pop() || entry.path;
                            return `[${name}](${entry.path})`;
                        });
                    return {
                        accepted: links.length > 0 && Boolean(surfaceContext.insertText(links.join("\n"))),
                        consumeCut: false,
                        effect: "copy",
                    };
                },
                surfaces: ["text-input", "raw-editor"],
            }),
            shell.clipboard.registerAction({
                accepts: ["stratomicon/vault-files"],
                icon: "file-text",
                id: "paste-relative-path",
                label: "Paste relative path",
                priority: 140,
                run: (payload, surfaceContext) => {
                    if (typeof surfaceContext?.insertText !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const entries = payload?.dataByType?.["stratomicon/vault-files"]?.entries;
                    if (!Array.isArray(entries) || entries.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const paths = entries
                        .map((entry) => entry?.relativePath)
                        .filter((path) => typeof path === "string" && path.length > 0);
                    return {
                        accepted: paths.length > 0 && Boolean(surfaceContext.insertText(paths.join("\n"))),
                        consumeCut: false,
                        effect: "copy",
                    };
                },
                surfaces: ["text-input", "raw-editor"],
            }),
            shell.clipboard.registerAction({
                accepts: ["stratomicon/system-fs-entries"],
                icon: "folder",
                id: "paste-full-path",
                label: "Paste full path",
                priority: 130,
                run: (payload, surfaceContext) => {
                    if (typeof surfaceContext?.insertText !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const entries = payload?.dataByType?.["stratomicon/system-fs-entries"]?.entries;
                    if (!Array.isArray(entries) || entries.length === 0) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const paths = entries
                        .map((entry) => entry?.path)
                        .filter((path) => typeof path === "string" && path.length > 0);
                    return {
                        accepted: paths.length > 0 && Boolean(surfaceContext.insertText(paths.join("\n"))),
                        consumeCut: false,
                        effect: "copy",
                    };
                },
                surfaces: ["text-input", "raw-editor"],
            }),
            shell.clipboard.registerAction({
                accepts: ["stratomicon/vault-files", "stratomicon/system-fs-entries"],
                icon: "file",
                id: "paste-file-name",
                label: "Paste file name",
                priority: 120,
                run: (payload, surfaceContext) => {
                    if (typeof surfaceContext?.insertText !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const vaultEntries = payload?.dataByType?.["stratomicon/vault-files"]?.entries;
                    const sysEntries = payload?.dataByType?.["stratomicon/system-fs-entries"]?.entries;
                    const names = Array.isArray(vaultEntries) && vaultEntries.length > 0
                        ? vaultEntries
                              .map((entry) => extractVaultFileName(entry?.relativePath ?? ""))
                              .filter((name) => name.length > 0)
                        : Array.isArray(sysEntries)
                          ? sysEntries
                                .map((entry) =>
                                    typeof entry?.name === "string" && entry.name.length > 0
                                        ? entry.name
                                        : String(entry?.path ?? "").replace(/\\/g, "/").split("/").pop() ?? ""
                                )
                                .filter((name) => name.length > 0)
                          : [];
                    return {
                        accepted: names.length > 0 && Boolean(surfaceContext.insertText(names.join("\n"))),
                        consumeCut: false,
                        effect: "copy",
                    };
                },
                surfaces: ["text-input", "raw-editor"],
            }),
            shell.clipboard.registerAction({
                accepts: ["text/plain", "stratomicon/nom-blocks"],
                icon: "align-left",
                id: "paste-plain-text",
                label: "Paste as plain text",
                priority: 100,
                run: (payload, surfaceContext) => {
                    if (typeof surfaceContext?.insertText !== "function") {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    const text =
                        typeof payload?.dataByType?.["text/plain"] === "string"
                            ? payload.dataByType["text/plain"]
                            : typeof payload?.text === "string"
                              ? payload.text
                              : "";
                    return {
                        accepted: text.length > 0 && Boolean(surfaceContext.insertText(text)),
                        consumeCut: false,
                        effect: "copy",
                    };
                },
                surfaces: ["text-input", "raw-editor"],
            })
        );
    }

    if (typeof shell.on === "function") {
        disposers.push(
            shell.on("clipboard:consumed", (event) => {
                void handleCutBlockConsumed(runtime, controllers, event);
            }),
            shell.on("clipboard:changed", (info) => {
                syncCutDimmingClasses(runtime, info);
            })
        );
    }
}

/**
 * Registers a per-window `windowShell.registerClipboardTarget` binding `shell:clipboard-*`
 * commands directly to the active document pane or Files drawer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Mounted `app-docs` window runtime.
 * @returns {() => void}
 */
export function registerAppDocsWindowClipboardTarget(runtime, controllers, pane) {
    if (typeof pane.windowShell?.registerClipboardTarget !== "function") {
        return () => {};
    }
    const isFocusedInFilesDrawer = () => {
        const filesContainer = pane.drawerContainers?.files ?? null;
        const activeElement = runtime.documentObject?.activeElement ?? null;
        if (!filesContainer || !activeElement) {
            return false;
        }
        const tag = String(/** @type {any} */ (activeElement).tagName ?? "").toUpperCase();
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
            return false;
        }
        return (
            filesContainer === activeElement ||
            (typeof filesContainer.contains === "function" &&
                filesContainer.contains(/** @type {Node} */ (activeElement)))
        );
    };

    const resolveFocusedFilesSelection = () => {
        if (!isFocusedInFilesDrawer()) {
            return [];
        }
        const selected = resolveSelectedTreeEntries(pane.fileTreeSelection, runtime.state);
        if (selected.length > 0) {
            return selected;
        }
        const activeElement = /** @type {HTMLElement | null} */ (
            runtime.documentObject?.activeElement ?? null
        );
        const key = activeElement?.getAttribute?.("data-tree-item-key") ?? null;
        const parsed = parseTreeSelectionKey(key);
        if (parsed === null) {
            return [];
        }
        const summary =
            parsed.kind === "file"
                ? (runtime.state.entityPathLookup?.get(parsed.relativePath) ?? null)
                : null;
        return [
            {
                displayName: summary?.titlePlain || parsed.relativePath,
                entityId: summary?.id ?? null,
                kind: parsed.kind,
                relativePath: parsed.relativePath,
            },
        ];
    };

    return pane.windowShell.registerClipboardTarget({
        accepts: [
            "stratomicon/nom-blocks",
            "stratomicon/vault-files",
            "stratomicon/system-fs-entries",
            "text/plain",
        ],
        onCopy: async () => {
            const entries = resolveFocusedFilesSelection();
            if (entries.length === 0) {
                return false;
            }
            return copyOrCutVaultEntries(runtime, controllers, entries, "copy");
        },
        onCut: async () => {
            const entries = resolveFocusedFilesSelection();
            if (entries.length === 0) {
                return false;
            }
            return copyOrCutVaultEntries(runtime, controllers, entries, "cut");
        },
        onPaste: async (payload) => {
            if (runtime.disposed) {
                return { accepted: false, consumeCut: false, effect: "none" };
            }
            if (payload.types.includes("stratomicon/nom-blocks") && pane.editMode && pane.activeDetail) {
                return pasteBlocksIntoPane(runtime, controllers, pane.paneId, null, payload);
            }
            if (
                payload.types.includes("stratomicon/vault-files") ||
                payload.types.includes("stratomicon/system-fs-entries")
            ) {
                let targetFolder = "";
                if (isFocusedInFilesDrawer()) {
                    const activeElement = /** @type {HTMLElement | null} */ (
                        runtime.documentObject?.activeElement ?? null
                    );
                    const focusedKey = activeElement?.getAttribute?.("data-tree-item-key") ?? null;
                    const parsedFocus = parseTreeSelectionKey(focusedKey);
                    if (parsedFocus !== null) {
                        targetFolder =
                            parsedFocus.kind === "folder"
                                ? parsedFocus.relativePath
                                : parentFolderPath(parsedFocus.relativePath);
                    }
                } else {
                    const activePath =
                        pane.activeDetail?.relativePath ?? pane.activeVaultFile?.relativePath ?? "";
                    targetFolder = activePath.length > 0 ? parentFolderPath(activePath) : "";
                }
                if (
                    !isFocusedInFilesDrawer() &&
                    pane.editMode &&
                    !pane.rawMode &&
                    pane.activeDetail !== null &&
                    isCopiedVaultMediaPayload(payload, runtime.shell.clipboard?.getInfo?.() ?? null)
                ) {
                    const capturedGeneration = runtime.state.vaultGeneration;
                    const dispatched = await tryDispatchMediaEditorPasteAction(
                        runtime,
                        controllers,
                        pane.paneId,
                        targetFolder
                    );
                    if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                        return { accepted: false, consumeCut: false, effect: "none" };
                    }
                    if (dispatched !== null && dispatched.accepted) {
                        return dispatched;
                    }
                }
                return pasteIntoFolder(runtime, controllers, targetFolder, payload);
            }
            return { accepted: false, consumeCut: false, effect: "none" };
        },
        onProbe: (info) =>
            Boolean(
                info?.hasContent &&
                    Array.isArray(info.types) &&
                    (info.types.includes("stratomicon/nom-blocks") ||
                        info.types.includes("stratomicon/vault-files") ||
                        info.types.includes("stratomicon/system-fs-entries"))
            ),
        priority: 100,
    });
}

/**
 * Re-applies active `.is-clipboard-cut` visual dimming classes inside `container` after a tree
 * or block-card re-render so cut indicators remain visible until paste consumes or overwrites them.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {HTMLElement | null | undefined} container Rendered DOM container.
 */
export function syncCutDimmingForContainer(runtime, container) {
    if (!container || typeof container.querySelectorAll !== "function") {
        return;
    }
    const info = runtime.shell?.clipboard?.getInfo?.() ?? null;
    const target = resolveActiveCutTarget(runtime, info);
    applyCutDimmingToContainer(runtime, container, target);
}

async function handleCutBlockConsumed(runtime, controllers, event) {
    if (runtime.disposed || event?.sourcePluginId !== "app-docs") {
        return;
    }
    const meta = event?.samePluginMeta;
    if (!meta || meta.kind !== "nom-block") {
        return;
    }
    const entityId = typeof meta.entityId === "string" ? meta.entityId : "";
    const blockId = typeof meta.blockId === "string" ? meta.blockId : "";
    if (entityId.length === 0 || blockId.length === 0) {
        return;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const matchingPanes = runtime
        .getVisiblePanes()
        .filter((candidate) => candidate.activeDetail?.file?.entity?.id === entityId);
    if (matchingPanes.length > 0) {
        if (
            matchingPanes.some(
                (candidate) =>
                    candidate.rawMode && Boolean(controllers.save?.isRawDirty?.(candidate.paneId))
            )
        ) {
            return;
        }
        const targetPane =
            matchingPanes.find((candidate) => !candidate.rawMode) ?? matchingPanes[0];
        if (!targetPane.rawMode) {
            if (
                targetPane.inlineTarget !== null &&
                typeof controllers.inline?.ensureInlineCommitted === "function"
            ) {
                const committed = await controllers.inline.ensureInlineCommitted(targetPane.paneId);
                if (!committed) {
                    return;
                }
            } else if (
                Boolean(controllers.save?.isStructuredDirty?.(targetPane.paneId)) &&
                typeof controllers.inline?.commitInlineEdit === "function"
            ) {
                const committed = await controllers.inline.commitInlineEdit(targetPane.paneId);
                if (!committed) {
                    return;
                }
            } else if (runtime.state.inFlightSavePromise !== null) {
                await controllers.save.waitForInFlightSave();
            }
            if (
                runtime.disposed ||
                runtime.state.vaultGeneration !== capturedGeneration ||
                targetPane.activeDetail?.file?.entity?.id !== entityId
            ) {
                return;
            }
            if (
                runtime
                    .getVisiblePanes()
                    .some(
                        (candidate) =>
                            candidate.activeDetail?.file?.entity?.id === entityId &&
                            candidate.rawMode &&
                            Boolean(controllers.save?.isRawDirty?.(candidate.paneId))
                    )
            ) {
                return;
            }
        }
        const liveFile = targetPane.activeDetail?.file ?? null;
        if (liveFile === null) {
            return;
        }
        const blocks = liveFile.entity.blocks ?? [];
        const idx = blocks.findIndex((block) => block.id === blockId);
        if (idx >= 0) {
            if (!canDeleteOrCutBlock(liveFile.entity, idx)) {
                return;
            }
            const nextFile = cloneNomFile(liveFile);
            nextFile.entity.blocks = nextFile.entity.blocks.filter((_, i) => i !== idx);
            if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                return;
            }
            await controllers.save.saveStructuredEntity(
                nextFile,
                "Moved cut block.",
                null,
                targetPane.paneId
            );
        }
        return;
    }
    // Source entity not currently open in any pane: fetch revision and re-check fixed policy before deleting via CoreApi.
    if (
        !runtime.disposed &&
        runtime.state.vaultGeneration === capturedGeneration &&
        typeof runtime.transport?.deleteBlock === "function" &&
        typeof runtime.transport?.getEntity === "function"
    ) {
        try {
            const sourceDetail = await runtime.transport.getEntity(entityId);
            if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                return;
            }
            const expectedRevision =
                typeof sourceDetail?.revision === "string" && sourceDetail.revision.length > 0
                    ? sourceDetail.revision
                    : null;
            const sourceEntity = sourceDetail?.file?.entity ?? null;
            const sourceIndex =
                sourceEntity?.blocks?.findIndex((block) => block.id === blockId) ?? -1;
            if (
                expectedRevision === null ||
                sourceEntity === null ||
                sourceIndex < 0 ||
                !canDeleteOrCutBlock(sourceEntity, sourceIndex)
            ) {
                return;
            }
            const deletedResult = await runtime.transport.deleteBlock({
                blockId,
                entityId,
                expectedRevision,
            });
            if (
                !runtime.disposed &&
                runtime.state.vaultGeneration === capturedGeneration &&
                typeof deletedResult?.revision === "string" &&
                deletedResult.revision.length > 0
            ) {
                runtime.state.entityRevisions?.set(entityId, deletedResult.revision);
            }
        } catch {
            // Ignore if block was already removed or entity deleted.
        }
    }
}

function syncCutDimmingClasses(runtime, info) {
    const resolvedInfo = info ?? runtime.shell?.clipboard?.getInfo?.() ?? null;
    const target = resolveActiveCutTarget(runtime, resolvedInfo);
    for (const container of runtime.ownedContainers ?? []) {
        applyCutDimmingToContainer(runtime, container, target);
    }
}

function resolveActiveCutTarget(runtime, info) {
    if (
        runtime.disposed ||
        !info?.hasContent ||
        info.effect !== "cut" ||
        info.sourcePluginId !== "app-docs"
    ) {
        ACTIVE_CUT_BY_RUNTIME.delete(runtime);
        return null;
    }
    const infoId = typeof info.id === "string" && info.id.length > 0 ? info.id : null;
    const tracked = ACTIVE_CUT_BY_RUNTIME.get(runtime) ?? null;
    if (tracked !== null) {
        if (tracked.vaultGeneration !== runtime.state.vaultGeneration) {
            ACTIVE_CUT_BY_RUNTIME.delete(runtime);
            return null;
        }
        if (tracked.pending && infoId !== null) {
            tracked.clipboardId = infoId;
            tracked.pending = false;
        }
        if (
            tracked.clipboardId === null ||
            infoId === null ||
            tracked.clipboardId === infoId
        ) {
            return tracked;
        }
        ACTIVE_CUT_BY_RUNTIME.delete(runtime);
    }
    const meta = /** @type {Record<string, any> | null} */ (info.samePluginMeta ?? null);
    if (!meta || typeof meta !== "object") {
        return null;
    }
    if (meta.kind === "nom-block" && typeof meta.blockId === "string" && meta.blockId.length > 0) {
        return {
            blockId: meta.blockId,
            clipboardId: infoId,
            entityId: typeof meta.entityId === "string" ? meta.entityId : null,
            isFolder: false,
            kind: "nom-block",
            pending: false,
            relativePath: null,
            vaultGeneration: runtime.state.vaultGeneration,
        };
    }
    if (meta.kind === "vault-entry") {
        /** @type {Array<{ isFolder: boolean, relativePath: string }>} */
        const parsedEntries = [];
        if (Array.isArray(meta.entries) && meta.entries.length > 0) {
            for (const entry of meta.entries) {
                if (!entry || typeof entry.relativePath !== "string") {
                    continue;
                }
                const normalized = normalizeVaultRelativePath(entry.relativePath);
                if (normalized.length > 0) {
                    parsedEntries.push({
                        isFolder: Boolean(entry.isFolder),
                        relativePath: normalized,
                    });
                }
            }
        } else if (typeof meta.relativePath === "string") {
            const normalized = normalizeVaultRelativePath(meta.relativePath);
            if (normalized.length > 0) {
                parsedEntries.push({
                    isFolder: Boolean(meta.isFolder),
                    relativePath: normalized,
                });
            }
        }
        if (parsedEntries.length > 0) {
            return {
                blockId: null,
                clipboardId: infoId,
                entityId: typeof meta.entityId === "string" ? meta.entityId : null,
                entries: parsedEntries,
                isFolder: parsedEntries[0].isFolder,
                kind: "vault-entry",
                pending: false,
                relativePath: parsedEntries[0].relativePath,
                vaultGeneration: runtime.state.vaultGeneration,
            };
        }
    }
    return null;
}

function clearCutDimmingInContainer(container) {
    if (
        !container ||
        !CONTAINERS_WITH_CUT_DIMMING.has(container) ||
        typeof container.querySelectorAll !== "function"
    ) {
        return;
    }
    CONTAINERS_WITH_CUT_DIMMING.delete(container);
    for (const element of container.querySelectorAll(".is-clipboard-cut")) {
        element.classList?.remove("is-clipboard-cut");
    }
}

function applyCutDimmingToContainer(runtime, container, target) {
    clearCutDimmingInContainer(container);
    if (
        !target ||
        target.vaultGeneration !== runtime.state.vaultGeneration ||
        typeof container?.querySelectorAll !== "function"
    ) {
        return;
    }
    if (target.kind === "vault-entry") {
        const entries =
            Array.isArray(target.entries) && target.entries.length > 0
                ? target.entries
                : target.relativePath
                  ? [{ isFolder: target.isFolder, relativePath: target.relativePath }]
                  : [];
        if (entries.length === 0) {
            return;
        }
        /** @type {Set<string>} */
        const cutFolderPaths = new Set();
        /** @type {Set<string>} */
        const cutFilePaths = new Set();
        for (const entry of entries) {
            const normalized = normalizeVaultRelativePath(entry.relativePath);
            if (normalized.length === 0) {
                continue;
            }
            if (entry.isFolder) {
                cutFolderPaths.add(normalized);
            } else {
                cutFilePaths.add(normalized);
            }
        }
        if (cutFolderPaths.size > 0) {
            for (const element of container.querySelectorAll("[data-folder-path]")) {
                const rawPath =
                    element.getAttribute?.("data-folder-path") ?? element.dataset?.folderPath ?? "";
                if (cutFolderPaths.has(normalizeVaultRelativePath(rawPath))) {
                    element.classList?.add("is-clipboard-cut");
                    CONTAINERS_WITH_CUT_DIMMING.add(container);
                }
            }
        }
        if (cutFilePaths.size > 0) {
            for (const element of container.querySelectorAll("[data-relative-path]")) {
                const rawPath =
                    element.getAttribute?.("data-relative-path") ??
                    element.dataset?.relativePath ??
                    "";
                if (cutFilePaths.has(normalizeVaultRelativePath(rawPath))) {
                    element.classList?.add("is-clipboard-cut");
                    CONTAINERS_WITH_CUT_DIMMING.add(container);
                }
            }
        }
        return;
    }
    if (target.kind === "nom-block" && target.blockId) {
        for (const element of container.querySelectorAll("[data-block-id]")) {
            const candidateBlockId =
                element.getAttribute?.("data-block-id") ?? element.dataset?.blockId ?? "";
            if (candidateBlockId !== target.blockId) {
                continue;
            }
            if (target.entityId) {
                const owningPane = runtime.resolvePaneForNode?.(element) ?? null;
                if (
                    owningPane !== null &&
                    owningPane.activeDetail !== null &&
                    owningPane.activeDetail.file.entity.id !== target.entityId
                ) {
                    continue;
                }
            }
            element.classList?.add("is-clipboard-cut");
            CONTAINERS_WITH_CUT_DIMMING.add(container);
        }
    }
}

function formatInterlinksFromPayload(runtime, payload) {
    const nomEntries = payload?.dataByType?.["stratomicon/nom-entities"]?.entities;
    if (Array.isArray(nomEntries) && nomEntries.length > 0) {
        return nomEntries
            .filter((entry) => typeof entry?.entityId === "string" && entry.entityId.length > 0)
            .map((entry) =>
                typeof entry.title === "string" && entry.title.length > 0
                    ? `[[${entry.entityId}|${entry.title}]]`
                    : `[[${entry.entityId}]]`
            );
    }
    const vaultEntries = payload?.dataByType?.["stratomicon/vault-files"]?.entries;
    if (Array.isArray(vaultEntries) && vaultEntries.length > 0) {
        const result = [];
        for (const entry of vaultEntries) {
            if (!entry || entry.isDir) {
                continue;
            }
            const rel = normalizeVaultRelativePath(entry.relativePath);
            const summary =
                (typeof entry.entityId === "string"
                    ? runtime.state.entityLookup?.get(entry.entityId)
                    : null) ??
                runtime.state.entityPathLookup?.get(rel) ??
                null;
            if (summary) {
                result.push(
                    summary.titlePlain
                        ? `[[${summary.id}|${summary.titlePlain}]]`
                        : `[[${summary.id}]]`
                );
            } else if (rel.length > 0) {
                result.push(rel);
            }
        }
        return result;
    }
    return [];
}

function formatBlockPlainText(block, entityLookup) {
    if (!block || typeof block !== "object") {
        return "";
    }
    if (block.directive === "code") {
        return getBlockFieldString(block, "body", "");
    }
    if (block.directive === "divider") {
        return "";
    }
    if (block.directive === "list") {
        return formatListBlockDisplayText(block, entityLookup);
    }
    if (block.directive === "text") {
        return inlineToDisplayText(getBlockFieldString(block, "body", ""), entityLookup);
    }
    if (block.directive === "heading") {
        return inlineToDisplayText(getBlockFieldString(block, "text", ""), entityLookup);
    }
    if (block.directive === "callout") {
        return [
            inlineToDisplayText(getBlockFieldString(block, "heading", ""), entityLookup),
            inlineToDisplayText(getBlockFieldString(block, "body", ""), entityLookup),
        ]
            .filter((part) => part.length > 0)
            .join("\n");
    }
    return getBlockDirectFields(block)
        .map((field) =>
            inlineToDisplayText(
                field.arguments.map((arg) => arg.value).join(" "),
                entityLookup
            )
        )
        .filter((part) => part.length > 0)
        .join("\n");
}

function buildBoundedClipboardCutMetaEntries(cutEntries) {
    /** @type {Array<{ isFolder: boolean, relativePath: string }>} */
    const bounded = [];
    let totalChars = 0;
    for (const entry of cutEntries) {
        if (bounded.length >= MAX_CLIPBOARD_SAME_PLUGIN_CUT_ENTRIES) {
            break;
        }
        if (totalChars + entry.relativePath.length > MAX_CLIPBOARD_SAME_PLUGIN_CUT_CHARS) {
            break;
        }
        totalChars += entry.relativePath.length;
        bounded.push(entry);
    }
    return bounded;
}

function allocateUniquePathInFolder(existingLower, folderPath, fileName) {
    const base = folderPath.length > 0 ? `${folderPath}/${fileName}` : fileName;
    if (!existingLower.has(base.toLowerCase())) {
        return base;
    }
    const { displayName, extensionSuffix } = splitFileNameStemExtension(fileName);
    for (let suffix = 2; suffix < 1000; suffix += 1) {
        const candidateName = `${displayName}-${suffix}${extensionSuffix}`;
        const candidatePath = folderPath.length > 0 ? `${folderPath}/${candidateName}` : candidateName;
        if (!existingLower.has(candidatePath.toLowerCase())) {
            return candidatePath;
        }
    }
    return `${base}-copy`;
}

/**
 * Encodes one pasted block field scalar into a valid `NOM Base 1.0.0` AST argument token.
 * Emits `{ kind: "bare" }` for booleans, finite numbers, and known schema enum values, and
 * skips non-finite numbers so pasted plugin blocks produce valid syntax (`loop true`, `start 15`).
 * @param {BlockRule | null | undefined} blockRule Compiled block rule for the pasted block.
 * @param {string} fieldName Direct field name.
 * @param {unknown} rawValue Candidate scalar value.
 * @returns {NomArgToken | null}
 */
function encodeBlockFieldArgument(blockRule, fieldName, rawValue) {
    if (typeof rawValue === "boolean") {
        return { kind: "bare", value: rawValue ? "true" : "false" };
    }
    if (typeof rawValue === "number") {
        if (!Number.isFinite(rawValue)) {
            return null;
        }
        return { kind: "bare", value: String(rawValue) };
    }
    const stringValue = String(rawValue);
    const fieldRule =
        blockRule?.fields?.find((candidate) => candidate?.name === fieldName) ??
        blockRule?.anyField ??
        null;
    const firstSlot = fieldRule?.fixedArgs?.[0] ?? null;
    if (firstSlot?.primitiveType === "enum") {
        const enumValues = Array.isArray(firstSlot.enumValues) ? firstSlot.enumValues : [];
        const matchesEnum =
            enumValues.length > 0
                ? enumValues.includes(stringValue)
                : BARE_ENUM_TOKEN_PATTERN.test(stringValue);
        if (matchesEnum) {
            return { kind: "bare", value: stringValue };
        }
    }
    return { kind: "quoted", value: stringValue };
}

/**
 * Returns true when `payload` represents copied (non-cut) vault media files (all images, all videos, or all audio).
 * @param {ClipboardPayload | null | undefined} payload Active clipboard payload.
 * @param {Readonly<ClipboardInfo> | null | undefined} info Active clipboard metadata summary.
 * @returns {boolean}
 */
function isCopiedVaultMediaPayload(payload, info) {
    if (!payload || payload.effect === "cut" || !payload.types?.includes("stratomicon/vault-files")) {
        return false;
    }
    if (
        info?.hints?.allAudio === true ||
        info?.hints?.allImages === true ||
        info?.hints?.allVideos === true ||
        payload.hints?.allAudio === true ||
        payload.hints?.allImages === true ||
        payload.hints?.allVideos === true
    ) {
        return true;
    }
    const entries = payload.dataByType?.["stratomicon/vault-files"]?.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
        return false;
    }
    let allAudio = true;
    let allImages = true;
    let allVideos = true;
    for (const entry of entries) {
        if (!entry || entry.isDir || typeof entry.relativePath !== "string") {
            return false;
        }
        const lower = entry.relativePath.toLowerCase();
        const dotIndex = lower.lastIndexOf(".");
        const extension = dotIndex >= 0 ? lower.slice(dotIndex) : "";
        if (!AUDIO_CLIPBOARD_EXTENSIONS.has(extension)) {
            allAudio = false;
        }
        if (!IMAGE_CLIPBOARD_EXTENSIONS.has(extension)) {
            allImages = false;
        }
        if (!VIDEO_CLIPBOARD_EXTENSIONS.has(extension)) {
            allVideos = false;
        }
    }
    return allAudio || allImages || allVideos;
}

/**
 * Dispatches copied vault media files through the highest-priority registered `"nom-editor"`
 * media block insertion action (for example `app-media:insert-image-block` or `insert-video-block`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} paneId Target window ID.
 * @param {string} targetFolder Fallback folder for OS imports.
 * @returns {Promise<Readonly<ClipboardPasteResult> | null>}
 */
async function tryDispatchMediaEditorPasteAction(runtime, controllers, paneId, targetFolder) {
    const clipboard = runtime.shell?.clipboard;
    if (!clipboard) {
        return null;
    }
    const capturedGeneration = runtime.state.vaultGeneration;
    const surfaceContext = {
        folderPath: targetFolder,
        importSystemFiles: (hostPaths) =>
            importOsFilesIntoFolder(runtime, controllers, hostPaths, targetFolder),
        insertBlocks: (blocks) =>
            insertBlocksIntoPane(runtime, controllers, paneId, blocks, null),
        surface: "nom-editor",
    };
    const rawActions =
        typeof clipboard.resolvePasteMenuSync === "function"
            ? clipboard.resolvePasteMenuSync(surfaceContext)
            : typeof clipboard.resolvePasteMenu === "function"
              ? await clipboard.resolvePasteMenu(surfaceContext)
              : [];
    if (
        runtime.disposed ||
        runtime.state.vaultGeneration !== capturedGeneration ||
        !Array.isArray(rawActions) ||
        rawActions.length === 0
    ) {
        return null;
    }
    const mediaActions = rawActions.filter(
        (action) =>
            action &&
            typeof action.run === "function" &&
            !NON_MEDIA_EDITOR_PASTE_ACTION_IDS.has(action.actionId)
    );
    for (const action of mediaActions) {
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return null;
        }
        const result = await action.run();
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return null;
        }
        if (result?.accepted) {
            return result;
        }
    }
    return null;
}
