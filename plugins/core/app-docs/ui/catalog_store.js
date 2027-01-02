// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure incremental catalog state reducer and targeted UI synchronization helpers for `app-base`.
 *
 * Updates `allEntities`, `entityLookup`, `entityPathLookup`, `entityRevisions`, `vaultFiles`,
 * and `vaultFolders` deterministically from committed mutation results and `CoreEvent` deltas
 * without triggering full `listEntities`/`listFolders`/`listVaultFiles` reloads.
 */

import { extractTitleFromRelativePath } from "./editor_model.js";
import { buildVaultFileTree, pruneExpandedFoldersForTree } from "./file_tree_model.js";
import { invalidateSearchCache } from "./search_inspector_controller.js";
import { haveSameNormalizedTags } from "./tags_model.js";
import {
    collapseFolderSubtree,
    collectAncestorFolders,
    computeUtf8ByteLength,
    extractVaultFileName,
    isPathInsideFolder,
    normalizeVaultRelativePath,
    parentFolderPath,
    populateEntityCreateSelect,
    rewriteFolderPrefix,
} from "./workspace_helpers.js";
import {
    collectFolderCompanionSidecarMoves,
    collectFolderCompanionSidecarPaths,
    isXmpSidecarPath,
    refreshFolderSidecarFlags,
    rewriteMovedSidecarPath,
} from "./xmp_sidecar_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseState} AppBaseState
 */

/**
 * @typedef {{
 *   changed: boolean,
 *   changedEntityId?: string | null,
 *   deletedEntityIds?: Array<string>,
 *   deletedFilePaths?: Array<string>,
 *   needsResync?: boolean,
 *   structureChanged: boolean,
 *   tagsChanged?: boolean,
 *   templateAffected: boolean,
 * }} CatalogDeltaOutcome
 */

/**
 * @typedef {{
 *   entitiesLength: number,
 *   entitiesRef: Array<EntitySummary> | null,
 *   entityIndexById: Map<string, number>,
 *   folderSet: Set<string>,
 *   foldersLength: number,
 *   foldersRef: Array<string> | null,
 *   vaultFileIndexByEntityId: Map<string, number>,
 *   vaultFileIndexByPath: Map<string, number>,
 *   vaultFilesLength: number,
 *   vaultFilesRef: Array<VaultFileEntry> | null,
 * }} CatalogDerivedIndexes
 */

/** @type {WeakMap<AppBaseState, CatalogDerivedIndexes>} */
const CATALOG_DERIVED_CACHE = new WeakMap();

/**
 * Applies a committed `EntityDetail` mutation (create, structured save, or valid raw save) to
 * the local catalog. Pure content edits update metadata in place with `structureChanged: false`
 * so the file tree DOM is not rebuilt unnecessarily.
 * @param {AppBaseState} state Shared workspace state.
 * @param {EntityDetail | null | undefined} detail Committed entity detail returned by core.
 * @returns {CatalogDeltaOutcome}
 */
export function applyEntityDetailCatalogDelta(state, detail) {
    ensureCatalogMaps(state);
    const entityId = detail?.file?.entity?.id;
    const normalizedPath = normalizeVaultRelativePath(detail?.relativePath);
    if (typeof entityId !== "string" || entityId.length === 0 || normalizedPath.length === 0) {
        return createNoOpOutcome();
    }

    const existing = state.entityLookup.get(entityId) ?? null;
    const previousPath = existing ? normalizeVaultRelativePath(existing.relativePath) : null;
    const directive = detail.file.entity.directive || existing?.directive || "document";
    const titlePlain =
        typeof detail.title === "string" && detail.title.length > 0
            ? detail.title
            : extractTitleFromRelativePath(normalizedPath);
    const nextSummary = {
        blockCount: Array.isArray(detail.file.entity.blocks)
            ? detail.file.entity.blocks.length
            : (existing?.blockCount ?? 0),
        directive,
        fields: Array.isArray(detail.file.entity.fields)
            ? detail.file.entity.fields
            : (existing?.fields ?? []),
        id: entityId,
        modified:
            typeof detail.file.entity.modified === "string"
                ? detail.file.entity.modified
                : (existing?.modified ?? ""),
        relativePath: normalizedPath,
        titlePlain,
    };

    const hadInvalidMarker = removeInvalidNomPlaceholder(state, normalizedPath);
    const foldersChanged = ensureAncestorFoldersInCatalog(state, normalizedPath);
    const displacedByPath = state.entityPathLookup.get(normalizedPath) ?? null;
    let displacedAnotherEntity = false;
    if (displacedByPath !== null && displacedByPath.id !== entityId) {
        removeEntitySummaryRecord(state, displacedByPath.id);
        displacedAnotherEntity = true;
    }

    const structureChanged =
        existing === null ||
        previousPath !== normalizedPath ||
        existing.titlePlain !== titlePlain ||
        existing.directive !== directive ||
        hadInvalidMarker ||
        foldersChanged ||
        displacedAnotherEntity;
    const tagsChanged =
        existing === null ||
        previousPath !== normalizedPath ||
        existing.titlePlain !== titlePlain ||
        displacedAnotherEntity ||
        !haveSameNormalizedTags(existing.fields, nextSummary.fields);
    const templateAffected =
        existing?.directive === "template" ||
        directive === "template" ||
        displacedByPath?.directive === "template";

    upsertEntitySummaryRecord(state, nextSummary, previousPath);
    if (typeof detail.revision === "string" && detail.revision.length > 0) {
        state.entityRevisions.set(entityId, detail.revision);
    }
    const sizeBytes = typeof detail.rawNom === "string" ? computeUtf8ByteLength(detail.rawNom) : 0;
    upsertNomVaultFileEntry(state, {
        entityDirective: directive,
        entityId,
        fileName: extractVaultFileName(normalizedPath),
        isNom: true,
        relativePath: normalizedPath,
        sizeBytes,
    }, previousPath);
    const sidecarVisibilityChanged =
        existing === null || previousPath !== normalizedPath || hadInvalidMarker
            ? refreshFolderSidecarFlagsForPaths(state, [previousPath, normalizedPath])
            : false;

    return {
        changed: true,
        changedEntityId: entityId,
        structureChanged: structureChanged || sidecarVisibilityChanged,
        tagsChanged,
        templateAffected,
    };
}

/**
 * Applies a `core:entity:created` domain event delta to the local catalog idempotently.
 * @param {AppBaseState} state Shared workspace state.
 * @param {CoreEvent | null | undefined} event Core event payload.
 * @returns {CatalogDeltaOutcome}
 */
export function applyEntityCreatedCatalogDelta(state, event) {
    ensureCatalogMaps(state);
    const entityId = typeof event?.entityId === "string" ? event.entityId : "";
    const normalizedPath = normalizeVaultRelativePath(event?.relativePath);
    if (entityId.length === 0 || normalizedPath.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }

    const rawDirective =
        typeof event?.entityDirective === "string" && event.entityDirective.length > 0
            ? event.entityDirective
            : typeof event?.directive === "string" && event.directive.length > 0
              ? event.directive
              : "document";
    const titlePlain =
        typeof event?.title === "string" && event.title.length > 0
            ? event.title
            : extractTitleFromRelativePath(normalizedPath);
    const eventRevision = typeof event?.revision === "string" ? event.revision : null;
    const existing = state.entityLookup.get(entityId) ?? null;

    if (
        existing !== null &&
        normalizeVaultRelativePath(existing.relativePath) === normalizedPath &&
        existing.directive === rawDirective &&
        existing.titlePlain === titlePlain &&
        (eventRevision === null || state.entityRevisions.get(entityId) === eventRevision)
    ) {
        return createNoOpOutcome();
    }

    const previousPath = existing ? normalizeVaultRelativePath(existing.relativePath) : null;
    const hadInvalidMarker = removeInvalidNomPlaceholder(state, normalizedPath);
    const foldersChanged = ensureAncestorFoldersInCatalog(state, normalizedPath);
    const nextSummary = {
        blockCount:
            typeof event?.blockCount === "number" && Number.isFinite(event.blockCount)
                ? event.blockCount
                : (existing?.blockCount ?? 0),
        directive: rawDirective,
        fields: existing?.fields ?? [],
        id: entityId,
        modified:
            typeof event?.modified === "string" && event.modified.length > 0
                ? event.modified
                : (existing?.modified ?? ""),
        relativePath: normalizedPath,
        titlePlain,
    };

    const structureChanged =
        existing === null ||
        previousPath !== normalizedPath ||
        existing.titlePlain !== titlePlain ||
        existing.directive !== rawDirective ||
        hadInvalidMarker ||
        foldersChanged;
    const templateAffected = existing?.directive === "template" || rawDirective === "template";

    upsertEntitySummaryRecord(state, nextSummary, previousPath);
    if (eventRevision !== null && eventRevision.length > 0) {
        state.entityRevisions.set(entityId, eventRevision);
    }
    upsertNomVaultFileEntry(
        state,
        {
            entityDirective: rawDirective,
            entityId,
            fileName: extractVaultFileName(normalizedPath),
            isNom: true,
            relativePath: normalizedPath,
            sizeBytes: 0,
        },
        previousPath
    );
    const sidecarVisibilityChanged = refreshFolderSidecarFlagsForPaths(state, [
        previousPath,
        normalizedPath,
    ]);

    return {
        changed: true,
        changedEntityId: entityId,
        structureChanged: structureChanged || sidecarVisibilityChanged,
        tagsChanged: structureChanged,
        templateAffected,
    };
}

/**
 * Removes a deleted `.nom` entity from the local catalog idempotently.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string | null | undefined} entityId Deleted entity identifier.
 * @param {string | null | undefined} [relativePath] Optional previously occupied relative path.
 * @returns {CatalogDeltaOutcome}
 */
export function applyEntityDeletedCatalogDelta(state, entityId, relativePath = null) {
    ensureCatalogMaps(state);
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    const existingById =
        typeof entityId === "string" && entityId.length > 0
            ? (state.entityLookup.get(entityId) ?? null)
            : null;
    const existingByPath =
        existingById === null && normalizedPath.length > 0
            ? (state.entityPathLookup.get(normalizedPath) ?? null)
            : null;
    const target = existingById ?? existingByPath;
    const targetId = target?.id ?? (typeof entityId === "string" ? entityId : "");
    const targetPath =
        target !== null ? normalizeVaultRelativePath(target.relativePath) : normalizedPath;

    const companionSidecars =
        targetPath.length > 0
            ? collectFolderCompanionSidecarPaths(state.vaultFiles, state.allEntities, targetPath)
            : [];

    let removedEntity = false;
    let removedAny = false;
    if (targetId.length > 0 && removeEntitySummaryRecord(state, targetId)) {
        removedEntity = true;
        removedAny = true;
    }
    if (targetId.length > 0) {
        state.entityRevisions.delete(targetId);
    }
    if (removeVaultFileEntriesForEntityOrPath(state, targetId, targetPath)) {
        removedAny = true;
    }
    for (const sidecarPath of companionSidecars) {
        removeVaultFileEntriesForEntityOrPath(state, "", sidecarPath);
    }
    const sidecarVisibilityChanged = refreshFolderSidecarFlagsForPaths(state, [targetPath]);

    return {
        changed: removedAny || sidecarVisibilityChanged,
        structureChanged: removedAny || sidecarVisibilityChanged,
        tagsChanged: removedEntity,
        templateAffected: target?.directive === "template",
    };
}

/**
 * Applies a `.nom` entity move or rename delta (from local move/rename or `core:entity:moved`).
 * @param {AppBaseState} state Shared workspace state.
 * @param {{ detail?: EntityDetail | null, entityId?: string | null, newRelativePath?: string | null, oldRelativePath?: string | null, title?: string | null }} payload Move delta payload.
 * @returns {CatalogDeltaOutcome}
 */
export function applyEntityMovedCatalogDelta(state, payload) {
    ensureCatalogMaps(state);
    const detail = payload?.detail ?? null;
    const entityId =
        typeof payload?.entityId === "string" && payload.entityId.length > 0
            ? payload.entityId
            : (detail?.file?.entity?.id ?? "");
    const normalizedNewPath = normalizeVaultRelativePath(
        payload?.newRelativePath ?? detail?.relativePath
    );
    const normalizedOldPath = normalizeVaultRelativePath(payload?.oldRelativePath);
    if (entityId.length === 0 || normalizedNewPath.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }

    const existing = state.entityLookup.get(entityId) ?? null;
    const previousPath =
        existing !== null
            ? normalizeVaultRelativePath(existing.relativePath)
            : normalizedOldPath.length > 0
              ? normalizedOldPath
              : null;
    const nextTitle =
        typeof payload?.title === "string" && payload.title.length > 0
            ? payload.title
            : typeof detail?.title === "string" && detail.title.length > 0
              ? detail.title
              : extractTitleFromRelativePath(normalizedNewPath);

    if (
        existing !== null &&
        previousPath === normalizedNewPath &&
        existing.titlePlain === nextTitle &&
        detail === null
    ) {
        return createNoOpOutcome();
    }

    const directive =
        detail?.file?.entity?.directive || existing?.directive || "document";
    const nextSummary = {
        blockCount: Array.isArray(detail?.file?.entity?.blocks)
            ? detail.file.entity.blocks.length
            : (existing?.blockCount ?? 0),
        directive,
        fields: Array.isArray(detail?.file?.entity?.fields)
            ? detail.file.entity.fields
            : (existing?.fields ?? []),
        id: entityId,
        modified:
            typeof detail?.file?.entity?.modified === "string"
                ? detail.file.entity.modified
                : (existing?.modified ?? ""),
        relativePath: normalizedNewPath,
        titlePlain: nextTitle,
    };

    const companionMoves =
        previousPath !== null && previousPath !== normalizedNewPath
            ? collectFolderCompanionSidecarMoves(
                  state.vaultFiles,
                  state.allEntities,
                  previousPath,
                  normalizedNewPath
              )
            : [];

    removeInvalidNomPlaceholder(state, normalizedNewPath);
    ensureAncestorFoldersInCatalog(state, normalizedNewPath);
    upsertEntitySummaryRecord(state, nextSummary, previousPath);
    if (typeof detail?.revision === "string" && detail.revision.length > 0) {
        state.entityRevisions.set(entityId, detail.revision);
    }
    const sizeBytes =
        typeof detail?.rawNom === "string" ? computeUtf8ByteLength(detail.rawNom) : 0;
    upsertNomVaultFileEntry(
        state,
        {
            entityDirective: directive,
            entityId,
            fileName: extractVaultFileName(normalizedNewPath),
            isNom: true,
            relativePath: normalizedNewPath,
            sizeBytes,
        },
        previousPath
    );
    applyCompanionSidecarMovesInPlace(state, companionMoves);
    refreshFolderSidecarFlagsForPaths(state, [previousPath, normalizedNewPath]);

    return {
        changed: true,
        structureChanged: true,
        tagsChanged: true,
        templateAffected: existing?.directive === "template" || directive === "template",
    };
}

/**
 * Applies a `core:entity:updated` domain event delta idempotently without rebuilding the tree
 * when path, title, and directive are unchanged.
 * @param {AppBaseState} state Shared workspace state.
 * @param {CoreEvent | null | undefined} event Core event payload.
 * @returns {CatalogDeltaOutcome}
 */
export function applyEntityUpdatedCatalogDelta(state, event) {
    ensureCatalogMaps(state);
    const entityId = typeof event?.entityId === "string" ? event.entityId : "";
    const normalizedPath = normalizeVaultRelativePath(event?.relativePath);
    if (entityId.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }

    const existing = state.entityLookup.get(entityId) ?? null;
    const eventRevision = typeof event?.revision === "string" ? event.revision : null;
    const effectivePath =
        normalizedPath.length > 0
            ? normalizedPath
            : existing !== null
              ? normalizeVaultRelativePath(existing.relativePath)
              : "";
    if (effectivePath.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }

    const directive =
        typeof event?.entityDirective === "string" && event.entityDirective.length > 0
            ? event.entityDirective
            : (existing?.directive ?? "document");
    const titlePlain =
        typeof event?.title === "string" && event.title.length > 0
            ? event.title
            : extractTitleFromRelativePath(effectivePath);
    const nextBlockCount =
        typeof event?.blockCount === "number" && Number.isFinite(event.blockCount)
            ? event.blockCount
            : (existing?.blockCount ?? 0);
    const nextModified =
        typeof event?.modified === "string" && event.modified.length > 0
            ? event.modified
            : (existing?.modified ?? "");

    if (
        existing !== null &&
        normalizeVaultRelativePath(existing.relativePath) === effectivePath &&
        existing.titlePlain === titlePlain &&
        existing.directive === directive &&
        existing.blockCount === nextBlockCount &&
        existing.modified === nextModified &&
        (eventRevision === null || state.entityRevisions.get(entityId) === eventRevision)
    ) {
        return createNoOpOutcome();
    }

    const previousPath = existing ? normalizeVaultRelativePath(existing.relativePath) : null;
    const hadInvalidMarker = removeInvalidNomPlaceholder(state, effectivePath);
    const foldersChanged = ensureAncestorFoldersInCatalog(state, effectivePath);
    const nextSummary = {
        blockCount: nextBlockCount,
        directive,
        fields: existing?.fields ?? [],
        id: entityId,
        modified: nextModified,
        relativePath: effectivePath,
        titlePlain,
    };

    const structureChanged =
        existing === null ||
        previousPath !== effectivePath ||
        existing.titlePlain !== titlePlain ||
        existing.directive !== directive ||
        hadInvalidMarker ||
        foldersChanged;
    const templateAffected = existing?.directive === "template" || directive === "template";

    upsertEntitySummaryRecord(state, nextSummary, previousPath);
    if (eventRevision !== null && eventRevision.length > 0) {
        state.entityRevisions.set(entityId, eventRevision);
    }
    if (structureChanged) {
        upsertNomVaultFileEntry(
            state,
            {
                entityDirective: directive,
                entityId,
                fileName: extractVaultFileName(effectivePath),
                isNom: true,
                relativePath: effectivePath,
                sizeBytes: 0,
            },
            previousPath
        );
    }
    const sidecarVisibilityChanged =
        existing === null || previousPath !== effectivePath || hadInvalidMarker
            ? refreshFolderSidecarFlagsForPaths(state, [previousPath, effectivePath])
            : false;

    return {
        changed: true,
        changedEntityId: entityId,
        structureChanged: structureChanged || sidecarVisibilityChanged,
        tagsChanged: structureChanged,
        templateAffected,
    };
}

/**
 * Applies a `core:folder:created` delta by inserting the folder and its ancestors into `vaultFolders`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string | null | undefined} relativePath Created folder relative path.
 * @returns {CatalogDeltaOutcome}
 */
export function applyFolderCreatedCatalogDelta(state, relativePath) {
    ensureCatalogMaps(state);
    const normalized = normalizeVaultRelativePath(relativePath);
    if (normalized.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }
    const added = insertFolderChainIntoCatalog(state, normalized);
    return {
        changed: added,
        structureChanged: added,
        tagsChanged: false,
        templateAffected: false,
    };
}

/**
 * Applies a `core:folder:deleted` subtree delta across folders, entities, and vault files.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string | null | undefined} relativePath Deleted folder relative path.
 * @returns {CatalogDeltaOutcome}
 */
export function applyFolderDeletedCatalogDelta(state, relativePath) {
    ensureCatalogMaps(state);
    const normalized = normalizeVaultRelativePath(relativePath);
    if (normalized.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }

    const beforeFolderCount = state.vaultFolders.length;
    state.vaultFolders = state.vaultFolders.filter(
        (folderPath) => !isPathInsideFolder(folderPath, normalized)
    );
    let changed = state.vaultFolders.length !== beforeFolderCount;
    if (changed) {
        syncFolderCache(state);
    }
    let templateAffected = false;

    /** @type {Array<string>} */
    const deletedEntityIds = [];
    const remainingEntities = [];
    for (const summary of state.allEntities) {
        const entryPath = normalizeVaultRelativePath(summary.relativePath);
        if (isPathInsideFolder(entryPath, normalized)) {
            deletedEntityIds.push(summary.id);
            state.entityLookup.delete(summary.id);
            state.entityPathLookup.delete(entryPath);
            state.entityRevisions.delete(summary.id);
            if (summary.directive === "template") {
                templateAffected = true;
            }
            changed = true;
        } else {
            remainingEntities.push(summary);
        }
    }
    if (deletedEntityIds.length > 0) {
        state.allEntities = remainingEntities;
        rebuildEntityIndexMap(acquireCatalogDerivedCache(state), state.allEntities);
    }

    /** @type {Array<string>} */
    const deletedFilePaths = [];
    const remainingFiles = [];
    for (const fileEntry of state.vaultFiles) {
        const entryPath = normalizeVaultRelativePath(fileEntry?.relativePath);
        if (isPathInsideFolder(entryPath, normalized)) {
            deletedFilePaths.push(entryPath);
            changed = true;
        } else {
            remainingFiles.push(fileEntry);
        }
    }
    if (deletedFilePaths.length > 0) {
        state.vaultFiles = remainingFiles;
        rebuildVaultFileIndexMaps(acquireCatalogDerivedCache(state), state.vaultFiles);
    }

    let removedTaggedFiles = false;
    if (Array.isArray(state.vaultFileTags) && state.vaultFileTags.length > 0) {
        const remainingTagSummaries = state.vaultFileTags.filter(
            (entry) => !isPathInsideFolder(normalizeVaultRelativePath(entry?.relativePath), normalized)
        );
        if (remainingTagSummaries.length !== state.vaultFileTags.length) {
            state.vaultFileTags = remainingTagSummaries;
            removedTaggedFiles = true;
            changed = true;
        }
    }

    collapseFolderSubtree(state.expandedFolders, normalized);

    return {
        changed,
        deletedEntityIds,
        deletedFilePaths,
        structureChanged: changed,
        tagsChanged: deletedEntityIds.length > 0 || removedTaggedFiles,
        templateAffected,
    };
}

/**
 * Applies a folder rename or move subtree delta across `vaultFolders`, `allEntities`,
 * `entityLookup`, `entityPathLookup`, and `vaultFiles`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string | null | undefined} oldRelativePath Previous folder path.
 * @param {string | null | undefined} newRelativePath Updated folder path.
 * @param {Array<string> | null} [explicitFolders] Optional authoritative folder list returned by `renameFolder`.
 * @returns {CatalogDeltaOutcome}
 */
export function applyFolderRenamedCatalogDelta(
    state,
    oldRelativePath,
    newRelativePath,
    explicitFolders = null
) {
    ensureCatalogMaps(state);
    const normalizedOld = normalizeVaultRelativePath(oldRelativePath);
    const normalizedNew = normalizeVaultRelativePath(newRelativePath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }
    if (normalizedOld === normalizedNew && explicitFolders === null) {
        return createNoOpOutcome();
    }

    let changed = false;
    let templateAffected = false;
    if (Array.isArray(explicitFolders)) {
        state.vaultFolders = normalizeFolderArray(explicitFolders);
        syncFolderCache(state);
        changed = true;
    } else {
        const nextFolderSet = new Set();
        for (const folderPath of state.vaultFolders) {
            const rewritten = rewriteFolderPrefix(folderPath, normalizedOld, normalizedNew);
            if (rewritten !== null) {
                nextFolderSet.add(rewritten);
                changed = true;
            } else {
                nextFolderSet.add(folderPath);
            }
        }
        nextFolderSet.add(normalizedNew);
        for (const ancestor of collectAncestorFolders(`${normalizedNew}/placeholder.nom`)) {
            nextFolderSet.add(ancestor);
        }
        const nextFolders = [...nextFolderSet].sort();
        if (
            nextFolders.length !== state.vaultFolders.length ||
            nextFolders.some((entry, index) => entry !== state.vaultFolders[index])
        ) {
            state.vaultFolders = nextFolders;
            syncFolderCache(state, nextFolderSet);
            changed = true;
        }
    }

    let entitiesRenamed = false;
    for (let index = 0; index < state.allEntities.length; index += 1) {
        const summary = state.allEntities[index];
        const currentPath = normalizeVaultRelativePath(summary.relativePath);
        const rewritten = rewriteFolderPrefix(currentPath, normalizedOld, normalizedNew);
        if (rewritten === null) {
            continue;
        }
        const updatedSummary = {
            ...summary,
            relativePath: rewritten,
        };
        state.allEntities[index] = updatedSummary;
        state.entityLookup.set(updatedSummary.id, updatedSummary);
        if (state.entityPathLookup.get(currentPath)?.id === updatedSummary.id) {
            state.entityPathLookup.delete(currentPath);
        }
        state.entityPathLookup.set(rewritten, updatedSummary);
        if (updatedSummary.directive === "template") {
            templateAffected = true;
        }
        entitiesRenamed = true;
        changed = true;
    }

    let vaultFilesRenamed = false;
    for (let index = 0; index < state.vaultFiles.length; index += 1) {
        const entry = state.vaultFiles[index];
        const currentPath = normalizeVaultRelativePath(entry?.relativePath);
        const rewritten = rewriteFolderPrefix(currentPath, normalizedOld, normalizedNew);
        if (rewritten === null) {
            continue;
        }
        state.vaultFiles[index] = {
            ...entry,
            fileName: extractVaultFileName(rewritten),
            relativePath: rewritten,
        };
        vaultFilesRenamed = true;
        changed = true;
    }
    if (vaultFilesRenamed) {
        rebuildVaultFileIndexMaps(acquireCatalogDerivedCache(state), state.vaultFiles);
    }

    let taggedFilesRenamed = false;
    if (Array.isArray(state.vaultFileTags) && state.vaultFileTags.length > 0) {
        for (let index = 0; index < state.vaultFileTags.length; index += 1) {
            const entry = state.vaultFileTags[index];
            const currentPath = normalizeVaultRelativePath(entry?.relativePath);
            const rewritten = rewriteFolderPrefix(currentPath, normalizedOld, normalizedNew);
            if (rewritten === null) {
                continue;
            }
            const currentSidecar =
                typeof entry?.sidecarPath === "string" && entry.sidecarPath.length > 0
                    ? normalizeVaultRelativePath(entry.sidecarPath)
                    : null;
            const rewrittenSidecar =
                currentSidecar !== null
                    ? (rewriteFolderPrefix(currentSidecar, normalizedOld, normalizedNew) ??
                      entry.sidecarPath)
                    : entry.sidecarPath;
            state.vaultFileTags[index] = {
                ...entry,
                relativePath: rewritten,
                sidecarPath: rewrittenSidecar,
            };
            taggedFilesRenamed = true;
            changed = true;
        }
    }

    return {
        changed,
        structureChanged: changed,
        tagsChanged: entitiesRenamed || taggedFilesRenamed,
        templateAffected,
    };
}

/**
 * Transitions a `.nom` path in the catalog to an unindexed invalid-`.nom` file entry (`ERR` badge).
 * @param {AppBaseState} state Shared workspace state.
 * @param {string | null | undefined} relativePath Vault-relative `.nom` file path.
 * @param {number} [sizeBytes] Optional byte size of the saved invalid `.nom` content.
 * @returns {CatalogDeltaOutcome}
 */
export function applyInvalidNomCatalogDelta(state, relativePath, sizeBytes = 0) {
    ensureCatalogMaps(state);
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    if (normalizedPath.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }

    let removedEntity = false;
    let templateAffected = false;
    const existingEntity = state.entityPathLookup.get(normalizedPath) ?? null;
    if (existingEntity !== null) {
        removeEntitySummaryRecord(state, existingEntity.id);
        state.entityRevisions.delete(existingEntity.id);
        templateAffected = existingEntity.directive === "template";
        removedEntity = true;
    }

    const foldersChanged = ensureAncestorFoldersInCatalog(state, normalizedPath);
    const existingFileIndex = findVaultFileIndexByPath(state, normalizedPath);
    const nextEntry = {
        entityDirective: null,
        entityId: null,
        fileName: extractVaultFileName(normalizedPath),
        isNom: true,
        relativePath: normalizedPath,
        sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
    };
    let fileChanged = false;
    const cache = acquireCatalogDerivedCache(state);
    if (existingFileIndex === -1) {
        const nextIndex = state.vaultFiles.length;
        state.vaultFiles.push(nextEntry);
        cache.vaultFileIndexByPath.set(normalizedPath, nextIndex);
        cache.vaultFilesLength = state.vaultFiles.length;
        fileChanged = true;
    } else {
        const previous = state.vaultFiles[existingFileIndex];
        fileChanged = !previous.isNom || previous.entityId !== null;
        if (typeof previous.entityId === "string" && previous.entityId.length > 0) {
            cache.vaultFileIndexByEntityId.delete(previous.entityId);
        }
        state.vaultFiles[existingFileIndex] = { ...previous, ...nextEntry };
        cache.vaultFileIndexByPath.set(normalizedPath, existingFileIndex);
    }

    const sidecarVisibilityChanged = refreshFolderSidecarFlagsForPaths(state, [normalizedPath]);
    const structureChanged = removedEntity || foldersChanged || fileChanged || sidecarVisibilityChanged;
    return {
        changed: structureChanged,
        structureChanged,
        tagsChanged: removedEntity,
        templateAffected,
    };
}

/**
 * Applies a `core:file:changed` domain event delta for non-`.nom` and invalid `.nom` vault files.
 * @param {AppBaseState} state Shared workspace state.
 * @param {CoreEvent | null | undefined} event Core event payload.
 * @returns {CatalogDeltaOutcome}
 */
export function applyVaultFileChangedCatalogDelta(state, event) {
    ensureCatalogMaps(state);
    const normalizedPath = normalizeVaultRelativePath(event?.relativePath);
    const changeKind = typeof event?.changeKind === "string" ? event.changeKind : "";
    if (normalizedPath.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }

    if (changeKind === "deleted") {
        const existingIndex = findVaultFileIndexByPath(state, normalizedPath);
        const existingEntry = existingIndex !== -1 ? state.vaultFiles[existingIndex] : null;
        const wasHiddenSidecar = Boolean(existingEntry?.isSidecar);
        const companionSidecars = !isXmpSidecarPath(normalizedPath)
            ? collectFolderCompanionSidecarPaths(
                  state.vaultFiles,
                  state.allEntities,
                  normalizedPath
              )
            : [];

        let removedAny = false;
        let removedEntity = false;
        let templateAffected = false;
        const existingEntity = state.entityPathLookup.get(normalizedPath) ?? null;
        if (existingEntity !== null) {
            removeEntitySummaryRecord(state, existingEntity.id);
            state.entityRevisions.delete(existingEntity.id);
            templateAffected = existingEntity.directive === "template";
            removedEntity = true;
            removedAny = true;
        }
        if (removeVaultFileEntriesForEntityOrPath(state, "", normalizedPath)) {
            removedAny = true;
        }
        for (const sidecarPath of companionSidecars) {
            removeVaultFileEntriesForEntityOrPath(state, "", sidecarPath);
        }
        let removedTaggedFile = false;
        if (Array.isArray(state.vaultFileTags) && state.vaultFileTags.length > 0) {
            const nextTagEntries = state.vaultFileTags.filter(
                (entry) => normalizeVaultRelativePath(entry?.relativePath) !== normalizedPath
            );
            if (nextTagEntries.length !== state.vaultFileTags.length) {
                state.vaultFileTags = nextTagEntries;
                removedTaggedFile = true;
                removedAny = true;
            }
        }
        const sidecarVisibilityChanged = refreshFolderSidecarFlagsForPaths(state, [normalizedPath]);
        const visibleRemoval = removedAny && (!wasHiddenSidecar || removedEntity);
        return {
            changed: removedAny || sidecarVisibilityChanged,
            structureChanged: visibleRemoval || sidecarVisibilityChanged,
            tagsChanged: removedEntity || removedTaggedFile,
            templateAffected,
        };
    }

    if (normalizedPath.toLowerCase().endsWith(".nom")) {
        return applyInvalidNomCatalogDelta(state, normalizedPath, 0);
    }

    const foldersChanged = ensureAncestorFoldersInCatalog(state, normalizedPath);
    const existingIndex = findVaultFileIndexByPath(state, normalizedPath);
    if (existingIndex !== -1) {
        const sidecarVisibilityChanged = refreshFolderSidecarFlagsForPaths(state, [normalizedPath]);
        return {
            changed: foldersChanged || sidecarVisibilityChanged,
            structureChanged: foldersChanged || sidecarVisibilityChanged,
            tagsChanged: false,
            templateAffected: false,
        };
    }

    const nextIndex = state.vaultFiles.length;
    state.vaultFiles.push({
        entityDirective: null,
        entityId: null,
        fileName: extractVaultFileName(normalizedPath),
        isNom: false,
        isSidecar: Boolean(event?.isSidecar),
        relativePath: normalizedPath,
        sizeBytes: 0,
    });
    const cache = acquireCatalogDerivedCache(state);
    cache.vaultFileIndexByPath.set(normalizedPath, nextIndex);
    cache.vaultFilesLength = state.vaultFiles.length;
    const folderPath = parentFolderPath(normalizedPath);
    refreshFolderSidecarFlags(state.vaultFiles, state.allEntities, folderPath);
    const createdEntry = state.vaultFiles[nextIndex];
    const isHiddenSidecar = Boolean(createdEntry?.isSidecar);
    const structureChanged = isHiddenSidecar ? foldersChanged : true;
    return {
        changed: true,
        structureChanged,
        tagsChanged: false,
        templateAffected: false,
    };
}

/**
 * Applies a non-`.nom` or invalid `.nom` vault file move/rename delta to `state.vaultFiles`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string | null | undefined} oldRelativePath Source vault-relative path.
 * @param {string | null | undefined} newRelativePath Destination vault-relative path.
 * @param {{ fileName?: string, isNom?: boolean, sizeBytes?: number } | null} [metadata] Optional file metadata.
 * @returns {CatalogDeltaOutcome}
 */
export function applyVaultFileMovedCatalogDelta(
    state,
    oldRelativePath,
    newRelativePath,
    metadata = null
) {
    ensureCatalogMaps(state);
    const normalizedOld = normalizeVaultRelativePath(oldRelativePath);
    const normalizedNew = normalizeVaultRelativePath(newRelativePath);
    if (normalizedOld.length === 0 || normalizedNew.length === 0) {
        return { ...createNoOpOutcome(), needsResync: true };
    }
    if (normalizedOld === normalizedNew) {
        return createNoOpOutcome();
    }

    const oldIndex = findVaultFileIndexByPath(state, normalizedOld);
    const targetIndex = findVaultFileIndexByPath(state, normalizedNew);
    if (
        oldIndex === -1 &&
        targetIndex !== -1 &&
        isXmpSidecarPath(normalizedOld) &&
        isXmpSidecarPath(normalizedNew)
    ) {
        const sidecarVisibilityChanged = refreshFolderSidecarFlagsForPaths(state, [
            normalizedOld,
            normalizedNew,
        ]);
        return {
            changed: sidecarVisibilityChanged,
            structureChanged: sidecarVisibilityChanged,
            tagsChanged: false,
            templateAffected: false,
        };
    }

    const companionMoves = !isXmpSidecarPath(normalizedOld)
        ? collectFolderCompanionSidecarMoves(
              state.vaultFiles,
              state.allEntities,
              normalizedOld,
              normalizedNew
          )
        : [];
    const foldersChanged = ensureAncestorFoldersInCatalog(state, normalizedNew);
    const baseEntry = oldIndex !== -1 ? state.vaultFiles[oldIndex] : null;
    const wasHiddenSidecar = Boolean(baseEntry?.isSidecar);
    const isNom =
        typeof metadata?.isNom === "boolean"
            ? metadata.isNom
            : (baseEntry?.isNom ?? normalizedNew.toLowerCase().endsWith(".nom"));
    const nextEntry = {
        ...(baseEntry ?? {}),
        entityDirective: baseEntry?.entityDirective ?? null,
        entityId: baseEntry?.entityId ?? null,
        fileName: metadata?.fileName || extractVaultFileName(normalizedNew),
        isNom,
        relativePath: normalizedNew,
        sizeBytes:
            typeof metadata?.sizeBytes === "number" && Number.isFinite(metadata.sizeBytes)
                ? metadata.sizeBytes
                : (baseEntry?.sizeBytes ?? 0),
    };

    const cache = acquireCatalogDerivedCache(state);
    if (oldIndex !== -1 && targetIndex === -1) {
        state.vaultFiles[oldIndex] = nextEntry;
        cache.vaultFileIndexByPath.delete(normalizedOld);
        cache.vaultFileIndexByPath.set(normalizedNew, oldIndex);
        if (typeof nextEntry.entityId === "string" && nextEntry.entityId.length > 0) {
            cache.vaultFileIndexByEntityId.set(nextEntry.entityId, oldIndex);
        }
    } else {
        if (oldIndex !== -1) {
            state.vaultFiles.splice(oldIndex, 1);
            rebuildVaultFileIndexMaps(cache, state.vaultFiles);
        }
        const refreshedTargetIndex = findVaultFileIndexByPath(state, normalizedNew);
        if (refreshedTargetIndex !== -1) {
            state.vaultFiles[refreshedTargetIndex] = nextEntry;
            cache.vaultFileIndexByPath.set(normalizedNew, refreshedTargetIndex);
            if (typeof nextEntry.entityId === "string" && nextEntry.entityId.length > 0) {
                cache.vaultFileIndexByEntityId.set(nextEntry.entityId, refreshedTargetIndex);
            }
        } else {
            const nextIndex = state.vaultFiles.length;
            state.vaultFiles.push(nextEntry);
            cache.vaultFileIndexByPath.set(normalizedNew, nextIndex);
            if (typeof nextEntry.entityId === "string" && nextEntry.entityId.length > 0) {
                cache.vaultFileIndexByEntityId.set(nextEntry.entityId, nextIndex);
            }
            cache.vaultFilesLength = state.vaultFiles.length;
        }
    }

    applyCompanionSidecarMovesInPlace(state, companionMoves);
    const sidecarVisibilityChanged = refreshFolderSidecarFlagsForPaths(state, [
        normalizedOld,
        normalizedNew,
    ]);
    const movedEntryIndex = findVaultFileIndexByPath(state, normalizedNew);
    const isNowHiddenSidecar =
        movedEntryIndex !== -1 && Boolean(state.vaultFiles[movedEntryIndex]?.isSidecar);

    let taggedFileMoved = false;
    if (Array.isArray(state.vaultFileTags) && state.vaultFileTags.length > 0) {
        for (let index = 0; index < state.vaultFileTags.length; index += 1) {
            const entry = state.vaultFileTags[index];
            if (normalizeVaultRelativePath(entry?.relativePath) === normalizedOld) {
                state.vaultFileTags[index] = {
                    ...entry,
                    relativePath: normalizedNew,
                    sidecarPath: rewriteMovedSidecarPath(
                        entry.sidecarPath,
                        normalizedOld,
                        normalizedNew,
                        companionMoves
                    ),
                };
                taggedFileMoved = true;
            }
        }
    }

    const structureChanged =
        !(wasHiddenSidecar && isNowHiddenSidecar) || foldersChanged || sidecarVisibilityChanged;
    return {
        changed: true,
        structureChanged,
        tagsChanged: taggedFileMoved,
        templateAffected: false,
    };
}

/**
 * Applies a `core:file-tags:updated` event delta to `state.vaultFileTags` without rebuilding the file tree.
 * @param {AppBaseState} state Shared workspace state.
 * @param {{ relativePath?: string | null, sidecarPath?: string | null, source?: FileTagSource | string | null, tags?: Array<string> } | null | undefined} event Tag update payload.
 * @returns {CatalogDeltaOutcome}
 */
export function applyVaultFileTagsUpdatedCatalogDelta(state, event) {
    ensureCatalogMaps(state);
    const normalizedPath = normalizeVaultRelativePath(event?.relativePath);
    if (normalizedPath.length === 0) {
        return createNoOpOutcome();
    }
    const nextTags = Array.isArray(event?.tags)
        ? event.tags.filter((tag) => typeof tag === "string" && tag.length > 0)
        : [];
    /** @type {FileTagSource} */
    const nextSource =
        event?.source === "sidecar" || event?.source === "embedded" ? event.source : "none";
    const nextSidecarPath =
        typeof event?.sidecarPath === "string" && event.sidecarPath.length > 0
            ? event.sidecarPath
            : null;
    const existingList = Array.isArray(state.vaultFileTags) ? state.vaultFileTags : [];
    const existingIndex = existingList.findIndex(
        (entry) => normalizeVaultRelativePath(entry?.relativePath) === normalizedPath
    );

    if (nextTags.length === 0) {
        if (existingIndex === -1) {
            return createNoOpOutcome();
        }
        state.vaultFileTags = existingList.filter((_, index) => index !== existingIndex);
        return {
            changed: true,
            structureChanged: false,
            tagsChanged: true,
            templateAffected: false,
        };
    }

    /** @type {VaultFileTagSummary} */
    const nextEntry = {
        relativePath: normalizedPath,
        sidecarPath: nextSidecarPath,
        source: nextSource,
        tags: nextTags,
    };
    if (existingIndex === -1) {
        state.vaultFileTags = [...existingList, nextEntry];
    } else {
        const nextList = [...existingList];
        nextList[existingIndex] = nextEntry;
        state.vaultFileTags = nextList;
    }
    return {
        changed: true,
        structureChanged: false,
        tagsChanged: true,
        templateAffected: false,
    };
}

/**
 * Applies the minimal UI updates required after a catalog delta, skipping file-tree and tag-tree
 * rebuilds when `delta.structureChanged` / `delta.tagsChanged` are false (for example on regular
 * text block edits/autosaves).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {CatalogDeltaOutcome} delta Delta outcome returned by an `apply*CatalogDelta` function.
 * @param {{ skipShellMetaSync?: boolean, skipUnlinkedMentionsRefresh?: boolean } | null} [options] Optional commit behavior overrides.
 */
export function commitCatalogDeltaUi(runtime, controllers, delta, options = null) {
    const { documentObject, state } = runtime;
    if (!delta || !delta.changed) {
        return;
    }
    state.catalogRevision = (state.catalogRevision ?? 0) + 1;
    invalidateSearchCache(state);
    controllers.explorer?.invalidateUnlinkedMentions?.(delta.changedEntityId ?? null, {
        skipRefresh: Boolean(options?.skipUnlinkedMentionsRefresh),
    });
    if (delta.structureChanged) {
        state.bookmarksCatalogVersion = (state.bookmarksCatalogVersion ?? 0) + 1;
        state.fileTree = buildVaultFileTree(
            state.allEntities,
            state.vaultFolders,
            state.vaultFiles
        );
        pruneExpandedFoldersForTree(state.expandedFolders, state.fileTree);
        controllers.explorer?.renderFileTree?.();
        controllers.bookmarksTags?.renderBookmarksDrawers?.();
        if (!options?.skipShellMetaSync) {
            controllers.navigation?.syncWindowShellMeta?.();
        }
    }
    if (delta.templateAffected && typeof runtime.getVisiblePanes === "function") {
        for (const pane of runtime.getVisiblePanes()) {
            if (delta.structureChanged && pane.drawers?.files?.createTemplateSelect) {
                populateEntityCreateSelect(
                    documentObject,
                    pane.drawers.files.createTemplateSelect,
                    state.activeSchema,
                    state.allEntities
                );
            }
            controllers.renderer?.syncStubTemplateBar?.(pane.paneId);
        }
    }
    if (delta.tagsChanged !== false) {
        state.tagsVersion = (state.tagsVersion ?? 0) + 1;
        controllers.bookmarksTags?.renderTagsDrawers?.();
    }
    if (state.quickSwitcherOpen) {
        controllers.explorer?.updateQuickSwitcherList?.();
    }
}

/**
 * Rebuilds `entityLookup`, `entityPathLookup`, and derived `O(1)` catalog index caches from `state`.
 * @param {AppBaseState} state Shared workspace state.
 */
export function syncCatalogIndexes(state) {
    const idLookup = new Map();
    const pathLookup = new Map();
    const entities = Array.isArray(state.allEntities) ? state.allEntities : [];
    for (const summary of entities) {
        if (!summary || typeof summary.id !== "string") {
            continue;
        }
        idLookup.set(summary.id, summary);
        const normalizedPath = normalizeVaultRelativePath(summary.relativePath);
        if (normalizedPath.length > 0) {
            pathLookup.set(normalizedPath, summary);
        }
    }
    state.entityLookup = idLookup;
    state.entityPathLookup = pathLookup;
    state.catalogRevision = (state.catalogRevision ?? 0) + 1;

    const cache = acquireCatalogDerivedCache(state);
    rebuildEntityIndexMap(cache, entities);
    rebuildVaultFileIndexMaps(cache, Array.isArray(state.vaultFiles) ? state.vaultFiles : []);
    syncFolderCache(state);
}

/**
 * Returns or creates the `WeakMap`-backed derived index cache for `state`.
 * @param {AppBaseState} state Shared workspace state.
 * @returns {CatalogDerivedIndexes}
 */
function acquireCatalogDerivedCache(state) {
    let cache = CATALOG_DERIVED_CACHE.get(state);
    if (!cache) {
        cache = {
            entitiesLength: -1,
            entitiesRef: null,
            entityIndexById: new Map(),
            folderSet: new Set(),
            foldersLength: -1,
            foldersRef: null,
            vaultFileIndexByEntityId: new Map(),
            vaultFileIndexByPath: new Map(),
            vaultFilesLength: -1,
            vaultFilesRef: null,
        };
        CATALOG_DERIVED_CACHE.set(state, cache);
    }
    return cache;
}

/**
 * Returns an inert delta outcome indicating no catalog state changed.
 * @returns {CatalogDeltaOutcome}
 */
function createNoOpOutcome() {
    return {
        changed: false,
        structureChanged: false,
        tagsChanged: false,
        templateAffected: false,
    };
}

/**
 * Ensures every ancestor folder of `relativePath` exists in `state.vaultFolders`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} relativePath Normalized vault-relative file path.
 * @returns {boolean}
 */
function ensureAncestorFoldersInCatalog(state, relativePath) {
    const ancestors = collectAncestorFolders(relativePath);
    if (ancestors.length === 0) {
        return false;
    }
    const existing = getCatalogFolderSet(state);
    let added = false;
    for (const ancestor of ancestors) {
        if (!existing.has(ancestor)) {
            existing.add(ancestor);
            added = true;
        }
    }
    if (added) {
        state.vaultFolders = [...existing].sort();
        syncFolderCache(state, existing);
    }
    return added;
}

/**
 * Ensures catalog lookup maps and arrays exist on `state` even for minimal unit test fixtures.
 * @param {AppBaseState} state Shared workspace state.
 */
function ensureCatalogMaps(state) {
    if (!(state.entityLookup instanceof Map)) {
        state.entityLookup = new Map();
    }
    if (!(state.entityPathLookup instanceof Map)) {
        state.entityPathLookup = new Map();
    }
    if (!(state.entityRevisions instanceof Map)) {
        state.entityRevisions = new Map();
    }
    if (!Array.isArray(state.allEntities)) {
        state.allEntities = [];
    }
    if (!Array.isArray(state.vaultFiles)) {
        state.vaultFiles = [];
    }
    if (!Array.isArray(state.vaultFileTags)) {
        state.vaultFileTags = [];
    }
    if (!Array.isArray(state.vaultFolders)) {
        state.vaultFolders = [];
    }
}

/**
 * Mirrors planned companion `.xmp` moves in `state.vaultFiles` and updates derived index caches.
 * @param {AppBaseState} state Shared workspace state.
 * @param {Array<{ nextPath: string, oldPath: string }>} companionMoves Companion moves to apply.
 */
function applyCompanionSidecarMovesInPlace(state, companionMoves) {
    if (companionMoves.length === 0) {
        return;
    }
    const cache = acquireCatalogDerivedCache(state);
    for (const move of companionMoves) {
        const oldIndex = findVaultFileIndexByPath(state, move.oldPath);
        if (oldIndex === -1 || findVaultFileIndexByPath(state, move.nextPath) !== -1) {
            continue;
        }
        const previous = state.vaultFiles[oldIndex];
        state.vaultFiles[oldIndex] = {
            ...previous,
            fileName: extractVaultFileName(move.nextPath),
            isSidecar: true,
            relativePath: move.nextPath,
        };
        cache.vaultFileIndexByPath.delete(move.oldPath);
        cache.vaultFileIndexByPath.set(move.nextPath, oldIndex);
    }
}

/**
 * Reconciles `.xmp` `isSidecar` flags for the unique parent folders of `relativePaths`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {Array<string | null | undefined>} relativePaths Affected vault-relative paths.
 * @returns {boolean}
 */
function refreshFolderSidecarFlagsForPaths(state, relativePaths) {
    /** @type {Set<string>} */
    const visitedFolders = new Set();
    let changed = false;
    for (const rawPath of relativePaths) {
        if (typeof rawPath !== "string" || rawPath.length === 0) {
            continue;
        }
        const normalized = normalizeVaultRelativePath(rawPath);
        if (normalized.length === 0) {
            continue;
        }
        const folder = parentFolderPath(normalized);
        if (visitedFolders.has(folder)) {
            continue;
        }
        visitedFolders.add(folder);
        if (refreshFolderSidecarFlags(state.vaultFiles, state.allEntities, folder)) {
            changed = true;
        }
    }
    return changed;
}

/**
 * Finds the array index of a `VaultFileEntry` matching `normalizedPath` in `state.vaultFiles` in `O(1)` time.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} normalizedPath Normalized vault-relative file path.
 * @returns {number}
 */
function findVaultFileIndexByPath(state, normalizedPath) {
    const cache = getVaultFileIndexes(state);
    const cachedIndex = cache.vaultFileIndexByPath.get(normalizedPath);
    if (
        cachedIndex !== undefined &&
        normalizeVaultRelativePath(state.vaultFiles[cachedIndex]?.relativePath) === normalizedPath
    ) {
        return cachedIndex;
    }
    if (cachedIndex !== undefined) {
        rebuildVaultFileIndexMaps(cache, state.vaultFiles);
        const refreshedIndex = cache.vaultFileIndexByPath.get(normalizedPath);
        if (
            refreshedIndex !== undefined &&
            normalizeVaultRelativePath(state.vaultFiles[refreshedIndex]?.relativePath) ===
                normalizedPath
        ) {
            return refreshedIndex;
        }
    }
    return -1;
}

/**
 * Returns the cached `Set<string>` mirroring `state.vaultFolders`, rebuilding if externally replaced.
 * @param {AppBaseState} state Shared workspace state.
 * @returns {Set<string>}
 */
function getCatalogFolderSet(state) {
    const cache = acquireCatalogDerivedCache(state);
    if (cache.foldersRef !== state.vaultFolders || cache.foldersLength !== state.vaultFolders.length) {
        syncFolderCache(state);
    }
    return cache.folderSet;
}

/**
 * Returns the cached `entityId -> array index` map mirroring `state.allEntities`.
 * @param {AppBaseState} state Shared workspace state.
 * @returns {CatalogDerivedIndexes}
 */
function getEntityIndexById(state) {
    const cache = acquireCatalogDerivedCache(state);
    if (cache.entitiesRef !== state.allEntities || cache.entitiesLength !== state.allEntities.length) {
        rebuildEntityIndexMap(cache, state.allEntities);
    }
    return cache;
}

/**
 * Returns the cached `vaultFiles` index maps mirroring `state.vaultFiles`.
 * @param {AppBaseState} state Shared workspace state.
 * @returns {CatalogDerivedIndexes}
 */
function getVaultFileIndexes(state) {
    const cache = acquireCatalogDerivedCache(state);
    if (
        cache.vaultFilesRef !== state.vaultFiles ||
        cache.vaultFilesLength !== state.vaultFiles.length
    ) {
        rebuildVaultFileIndexMaps(cache, state.vaultFiles);
    }
    return cache;
}

/**
 * Inserts `folderPath` and all of its ancestors into `state.vaultFolders` while maintaining sorted uniqueness.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} folderPath Normalized relative folder path.
 * @returns {boolean}
 */
function insertFolderChainIntoCatalog(state, folderPath) {
    const existing = getCatalogFolderSet(state);
    let added = false;
    const segments = folderPath.split("/");
    let current = "";
    for (const segment of segments) {
        current = current.length === 0 ? segment : `${current}/${segment}`;
        if (!existing.has(current)) {
            existing.add(current);
            added = true;
        }
    }
    if (added) {
        state.vaultFolders = [...existing].sort();
        syncFolderCache(state, existing);
    }
    return added;
}

/**
 * Normalizes and sorts an array of vault-relative folder paths.
 * @param {Array<string>} rawFolders Raw folder path list.
 * @returns {Array<string>}
 */
function normalizeFolderArray(rawFolders) {
    const unique = new Set();
    for (const rawPath of rawFolders) {
        const normalized = normalizeVaultRelativePath(rawPath);
        if (normalized.length > 0) {
            unique.add(normalized);
        }
    }
    return [...unique].sort();
}

/**
 * Rebuilds the `entityId -> index` cache from `entities`.
 * @param {CatalogDerivedIndexes} cache Target derived cache record.
 * @param {Array<EntitySummary>} entities Current entity summary list.
 */
function rebuildEntityIndexMap(cache, entities) {
    cache.entityIndexById.clear();
    for (let index = 0; index < entities.length; index += 1) {
        const entityId = entities[index]?.id;
        if (typeof entityId === "string" && entityId.length > 0) {
            cache.entityIndexById.set(entityId, index);
        }
    }
    cache.entitiesRef = entities;
    cache.entitiesLength = entities.length;
}

/**
 * Rebuilds the `vaultFiles` path and entityId index caches from `vaultFiles`.
 * @param {CatalogDerivedIndexes} cache Target derived cache record.
 * @param {Array<VaultFileEntry>} vaultFiles Current vault file entry list.
 */
function rebuildVaultFileIndexMaps(cache, vaultFiles) {
    cache.vaultFileIndexByPath.clear();
    cache.vaultFileIndexByEntityId.clear();
    for (let index = 0; index < vaultFiles.length; index += 1) {
        const entry = vaultFiles[index];
        const normalizedPath = normalizeVaultRelativePath(entry?.relativePath);
        if (normalizedPath.length > 0) {
            cache.vaultFileIndexByPath.set(normalizedPath, index);
        }
        if (typeof entry?.entityId === "string" && entry.entityId.length > 0) {
            cache.vaultFileIndexByEntityId.set(entry.entityId, index);
        }
    }
    cache.vaultFilesRef = vaultFiles;
    cache.vaultFilesLength = vaultFiles.length;
}

/**
 * Removes an entity summary from `allEntities`, `entityLookup`, and `entityPathLookup`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} entityId Target entity ID.
 * @returns {boolean}
 */
function removeEntitySummaryRecord(state, entityId) {
    const existing = state.entityLookup.get(entityId) ?? null;
    if (existing === null) {
        return false;
    }
    state.entityLookup.delete(entityId);
    const normalizedPath = normalizeVaultRelativePath(existing.relativePath);
    if (state.entityPathLookup.get(normalizedPath)?.id === entityId) {
        state.entityPathLookup.delete(normalizedPath);
    }
    const cache = getEntityIndexById(state);
    let index = cache.entityIndexById.get(entityId) ?? -1;
    if (index === -1 || state.allEntities[index]?.id !== entityId) {
        index = state.allEntities.findIndex((entry) => entry.id === entityId);
    }
    if (index !== -1) {
        state.allEntities.splice(index, 1);
        cache.entityIndexById.delete(entityId);
        for (let shiftIndex = index; shiftIndex < state.allEntities.length; shiftIndex += 1) {
            const shiftedId = state.allEntities[shiftIndex]?.id;
            if (typeof shiftedId === "string" && shiftedId.length > 0) {
                cache.entityIndexById.set(shiftedId, shiftIndex);
            }
        }
        cache.entitiesLength = state.allEntities.length;
    }
    return true;
}

/**
 * Removes an unindexed invalid-`.nom` placeholder from `state.vaultFiles` at `normalizedPath`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} normalizedPath Normalized `.nom` file path.
 * @returns {boolean}
 */
function removeInvalidNomPlaceholder(state, normalizedPath) {
    const index = findVaultFileIndexByPath(state, normalizedPath);
    if (index === -1) {
        return false;
    }
    const entry = state.vaultFiles[index];
    if (entry?.isNom && !entry.entityId) {
        state.vaultFiles.splice(index, 1);
        rebuildVaultFileIndexMaps(acquireCatalogDerivedCache(state), state.vaultFiles);
        return true;
    }
    return false;
}

/**
 * Removes matching `vaultFiles` entries by `entityId` or `normalizedPath`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {string} entityId Optional entity ID.
 * @param {string} normalizedPath Optional normalized relative path.
 * @returns {boolean}
 */
function removeVaultFileEntriesForEntityOrPath(state, entityId, normalizedPath) {
    const before = state.vaultFiles.length;
    state.vaultFiles = state.vaultFiles.filter((entry) => {
        if (!entry) {
            return false;
        }
        if (entityId.length > 0 && entry.entityId === entityId) {
            return false;
        }
        if (
            normalizedPath.length > 0 &&
            normalizeVaultRelativePath(entry.relativePath) === normalizedPath
        ) {
            return false;
        }
        return true;
    });
    const removed = state.vaultFiles.length !== before;
    if (removed) {
        rebuildVaultFileIndexMaps(acquireCatalogDerivedCache(state), state.vaultFiles);
    }
    return removed;
}

/**
 * Synchronizes the cached `folderSet` snapshot with `state.vaultFolders`.
 * @param {AppBaseState} state Shared workspace state.
 * @param {Set<string> | null} [precomputedSet] Optional ready set matching `state.vaultFolders`.
 */
function syncFolderCache(state, precomputedSet = null) {
    const cache = acquireCatalogDerivedCache(state);
    const folders = Array.isArray(state.vaultFolders) ? state.vaultFolders : [];
    cache.folderSet = precomputedSet ?? new Set(folders);
    cache.foldersRef = folders;
    cache.foldersLength = folders.length;
}

/**
 * Upserts an `EntitySummary` in `allEntities`, `entityLookup`, and `entityPathLookup` in `O(1)` time.
 * @param {AppBaseState} state Shared workspace state.
 * @param {EntitySummary} summary Updated entity summary.
 * @param {string | null} previousPath Prior normalized path if renamed or moved.
 */
function upsertEntitySummaryRecord(state, summary, previousPath) {
    if (previousPath !== null && previousPath !== summary.relativePath) {
        if (state.entityPathLookup.get(previousPath)?.id === summary.id) {
            state.entityPathLookup.delete(previousPath);
        }
    }
    const cache = getEntityIndexById(state);
    let existingIndex = cache.entityIndexById.get(summary.id) ?? -1;
    if (existingIndex !== -1 && state.allEntities[existingIndex]?.id !== summary.id) {
        rebuildEntityIndexMap(cache, state.allEntities);
        existingIndex = cache.entityIndexById.get(summary.id) ?? -1;
    }
    if (existingIndex !== -1) {
        state.allEntities[existingIndex] = summary;
    } else {
        const nextIndex = state.allEntities.length;
        state.allEntities.push(summary);
        cache.entityIndexById.set(summary.id, nextIndex);
        cache.entitiesLength = state.allEntities.length;
    }
    state.entityLookup.set(summary.id, summary);
    state.entityPathLookup.set(summary.relativePath, summary);
}

/**
 * Upserts a valid `.nom` entry in `state.vaultFiles`, replacing any prior path entry for the same entity in `O(1)` time.
 * @param {AppBaseState} state Shared workspace state.
 * @param {VaultFileEntry} nextEntry Updated `.nom` file entry.
 * @param {string | null} previousPath Prior relative path when moved.
 */
function upsertNomVaultFileEntry(state, nextEntry, previousPath) {
    const cache = getVaultFileIndexes(state);
    let existingIndex = -1;
    if (typeof nextEntry.entityId === "string" && nextEntry.entityId.length > 0) {
        const byEntity = cache.vaultFileIndexByEntityId.get(nextEntry.entityId);
        if (byEntity !== undefined && state.vaultFiles[byEntity]?.entityId === nextEntry.entityId) {
            existingIndex = byEntity;
        }
    }
    if (existingIndex === -1) {
        existingIndex = findVaultFileIndexByPath(state, nextEntry.relativePath);
    }
    if (existingIndex === -1 && previousPath !== null) {
        existingIndex = findVaultFileIndexByPath(state, previousPath);
    }
    if (existingIndex !== -1) {
        const previous = state.vaultFiles[existingIndex];
        const previousNormalizedPath = normalizeVaultRelativePath(previous?.relativePath);
        if (previousNormalizedPath.length > 0 && previousNormalizedPath !== nextEntry.relativePath) {
            if (cache.vaultFileIndexByPath.get(previousNormalizedPath) === existingIndex) {
                cache.vaultFileIndexByPath.delete(previousNormalizedPath);
            }
        }
        state.vaultFiles[existingIndex] = {
            ...previous,
            ...nextEntry,
            sizeBytes: nextEntry.sizeBytes > 0 ? nextEntry.sizeBytes : (previous?.sizeBytes ?? 0),
        };
        cache.vaultFileIndexByPath.set(nextEntry.relativePath, existingIndex);
        if (typeof nextEntry.entityId === "string" && nextEntry.entityId.length > 0) {
            cache.vaultFileIndexByEntityId.set(nextEntry.entityId, existingIndex);
        }
        return;
    }
    const nextIndex = state.vaultFiles.length;
    state.vaultFiles.push(nextEntry);
    cache.vaultFileIndexByPath.set(nextEntry.relativePath, nextIndex);
    if (typeof nextEntry.entityId === "string" && nextEntry.entityId.length > 0) {
        cache.vaultFileIndexByEntityId.set(nextEntry.entityId, nextIndex);
    }
    cache.vaultFilesLength = state.vaultFiles.length;
}
