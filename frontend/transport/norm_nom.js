// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for Layer 1 `.nom` ASTs, indexed entities, active ruleset schemas,
 * Layer 2 validation reports, and raw `.nom` editing responses.
 */

import {
    TransportError,
    requireArray,
    requirePlainObject,
    requireRecord,
} from "./errors.js";

const BACKSLASH_PATTERN = /\\/g;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_NOM_HEADER_ATTRIBUTES = 16;
const VALID_CHANGE_GROUP_STATUSES = new Set([
    "active",
    "cancelled",
    "completed",
    "partially_failed",
]);
const VALID_HISTORY_ORIGINS = new Set([
    "external_reconciliation",
    "mcp",
    "plugin",
    "restore",
    "sync",
    "user",
]);
const VALID_INDEX_HEALTH_STATUSES = new Set(["current", "degraded", "dirty", "rebuilding"]);
const VALID_INDEX_REPAIR_ACTIONS = new Set(["full_rebuild", "none", "single_file_repair"]);

/**
 * Derives an entity display title from its relative `.nom` path filename stem.
 * @param {string} relativePath Normalized relative `.nom` path.
 * @returns {string}
 */
export function extractTitleFromRelativePath(relativePath) {
    if (typeof relativePath !== "string" || relativePath.length === 0) {
        return "";
    }
    const normalized = relativePath.replace(BACKSLASH_PATTERN, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const fileName = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    if (fileName.toLowerCase().endsWith(".nom")) {
        return fileName.slice(0, -4);
    }
    return fileName;
}

/**
 * Validates a read-only `STRAT-RULESET 0.5.0` active schema projection returned by `getActiveSchema`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ActiveSchema}
 */
export function normalizeActiveSchema(payload, transportKind) {
    const message = "Backend returned an invalid active schema payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidArrays =
        Array.isArray(record.blockRules) &&
        Array.isArray(record.entityRules) &&
        Array.isArray(record.rulesets) &&
        Array.isArray(record.subBlockRules);
    if (!hasValidArrays) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        blockRules: /** @type {Array<BlockRule>} */ (record.blockRules),
        entityRules: /** @type {Array<EntityRule>} */ (record.entityRules),
        rulesets: /** @type {Array<RulesetMeta>} */ (record.rulesets),
        subBlockRules: /** @type {Array<SubBlockRule>} */ (record.subBlockRules),
    };
}

/**
 * Validates a bounded change group summary DTO returned by change-group lifecycle commands.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ChangeGroupSummary}
 */
export function normalizeChangeGroupSummary(payload, transportKind) {
    const message = "Backend returned an invalid change group summary payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.changeGroupId === "string" &&
        record.changeGroupId.length > 0 &&
        typeof record.title === "string" &&
        typeof record.status === "string" &&
        VALID_CHANGE_GROUP_STATUSES.has(record.status) &&
        typeof record.dryRun === "boolean" &&
        Number.isFinite(record.succeededCount) &&
        Number.isFinite(record.previewedCount) &&
        Number.isFinite(record.failedCount) &&
        Array.isArray(record.affectedEntityIds) &&
        Array.isArray(record.entries);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        affectedEntityIds: /** @type {Array<string>} */ (record.affectedEntityIds),
        atomicMultiFile: Boolean(record.atomicMultiFile),
        cancelReason: typeof record.cancelReason === "string" ? record.cancelReason : null,
        changeGroupId: /** @type {string} */ (record.changeGroupId),
        createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
        description: typeof record.description === "string" ? record.description : null,
        dryRun: /** @type {boolean} */ (record.dryRun),
        entries: /** @type {Array<ChangeGroupEntry>} */ (record.entries),
        failedCount: /** @type {number} */ (record.failedCount),
        finishedAt: typeof record.finishedAt === "string" ? record.finishedAt : null,
        mutationSource: typeof record.mutationSource === "string" ? record.mutationSource : "",
        origin: typeof record.origin === "string" ? record.origin : "",
        plannedCount: Number.isFinite(record.plannedCount)
            ? /** @type {number} */ (record.plannedCount)
            : null,
        previewedCount: /** @type {number} */ (record.previewedCount),
        status: /** @type {ChangeGroupStatus} */ (record.status),
        succeededCount: /** @type {number} */ (record.succeededCount),
        title: /** @type {string} */ (record.title),
        vaultEpoch: Number.isFinite(record.vaultEpoch) ? /** @type {number} */ (record.vaultEpoch) : 0,
    };
}

/**
 * Validates a compact block- or field-level entity mutation result returned by patch commands.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {EntityMutationResult}
 */
export function normalizeEntityMutationResult(payload, transportKind) {
    const message = "Backend returned an invalid entity mutation result payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.entityId === "string" &&
        typeof record.relativePath === "string" &&
        typeof record.operation === "string" &&
        typeof record.previousRevision === "string" &&
        typeof record.revision === "string" &&
        typeof record.dryRun === "boolean" &&
        Number.isFinite(record.blockCount);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        affectedBlock:
            record.affectedBlock !== null && record.affectedBlock !== undefined
                ? normalizeNomTopLevelBlock(record.affectedBlock, transportKind)
                : null,
        affectedBlockId: typeof record.affectedBlockId === "string" ? record.affectedBlockId : null,
        affectedField:
            record.affectedField !== null && record.affectedField !== undefined
                ? /** @type {NomField} */ (record.affectedField)
                : null,
        affectedFieldName:
            typeof record.affectedFieldName === "string" ? record.affectedFieldName : null,
        blockCount: /** @type {number} */ (record.blockCount),
        changeGroupId: typeof record.changeGroupId === "string" ? record.changeGroupId : null,
        dryRun: /** @type {boolean} */ (record.dryRun),
        entityId: /** @type {string} */ (record.entityId),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        modified: typeof record.modified === "string" ? record.modified : "",
        operation: /** @type {string} */ (record.operation),
        previousRevision: /** @type {string} */ (record.previousRevision),
        relativePath: /** @type {string} */ (record.relativePath),
        revision: /** @type {string} */ (record.revision),
        validation: normalizeValidationReport(record.validation, transportKind),
    };
}

/**
 * Validates one local version history metadata entry DTO.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {HistoryEntryMeta}
 */
export function normalizeHistoryEntryMeta(payload, transportKind) {
    const message = "Backend returned an invalid history entry metadata payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.entryId === "string" &&
        record.entryId.length > 0 &&
        typeof record.path === "string" &&
        typeof record.capturedAt === "string" &&
        typeof record.operation === "string" &&
        typeof record.origin === "string" &&
        VALID_HISTORY_ORIGINS.has(record.origin) &&
        typeof record.previousRevision === "string" &&
        Number.isFinite(record.byteSize);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        byteSize: /** @type {number} */ (record.byteSize),
        capturedAt: /** @type {string} */ (record.capturedAt),
        changeGroupId: typeof record.changeGroupId === "string" ? record.changeGroupId : null,
        entityId: typeof record.entityId === "string" ? record.entityId : null,
        entryId: /** @type {string} */ (record.entryId),
        operation: /** @type {string} */ (record.operation),
        origin: /** @type {HistoryOrigin} */ (record.origin),
        path: /** @type {string} */ (record.path),
        previousRevision: /** @type {string} */ (record.previousRevision),
        resultingRevision:
            typeof record.resultingRevision === "string" ? record.resultingRevision : null,
    };
}

/**
 * Validates a bounded local version history listing returned by `listDocumentHistory`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {DocumentHistoryList}
 */
export function normalizeDocumentHistoryList(payload, transportKind) {
    const message = "Backend returned an invalid document history list payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.enabled === "boolean" &&
        Array.isArray(record.entries) &&
        Number.isFinite(record.totalBytes) &&
        Number.isFinite(record.totalCount) &&
        typeof record.truncated === "boolean";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        enabled: /** @type {boolean} */ (record.enabled),
        entries: /** @type {Array<unknown>} */ (record.entries).map((entry) =>
            normalizeHistoryEntryMeta(entry, transportKind)
        ),
        totalBytes: /** @type {number} */ (record.totalBytes),
        totalCount: /** @type {number} */ (record.totalCount),
        truncated: /** @type {boolean} */ (record.truncated),
    };
}

/**
 * Validates a verified historical snapshot payload returned by `getHistorySnapshot`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {HistorySnapshot}
 */
export function normalizeHistorySnapshot(payload, transportKind) {
    const message = "Backend returned an invalid history snapshot payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.bytesBase64 === "string" &&
        typeof record.isUtf8 === "boolean" &&
        (record.content === null || typeof record.content === "string");
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        bytesBase64: /** @type {string} */ (record.bytesBase64),
        content: typeof record.content === "string" ? record.content : null,
        entry: normalizeHistoryEntryMeta(record.entry, transportKind),
        isUtf8: /** @type {boolean} */ (record.isUtf8),
    };
}

/**
 * Validates a local version history purge summary returned by `purgeDocumentHistory` or `purgeVaultHistory`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {PurgeHistoryResult}
 */
export function normalizePurgeHistoryResult(payload, transportKind) {
    const message = "Backend returned an invalid history purge result payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        Number.isFinite(record.deletedBlobs) &&
        Number.isFinite(record.deletedEntries) &&
        Number.isFinite(record.reclaimedBytes);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        deletedBlobs: /** @type {number} */ (record.deletedBlobs),
        deletedEntries: /** @type {number} */ (record.deletedEntries),
        reclaimedBytes: /** @type {number} */ (record.reclaimedBytes),
    };
}

/**
 * Validates a local version restore result returned by `restoreDocumentVersion`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RestoreDocumentVersionResult}
 */
export function normalizeRestoreDocumentVersionResult(payload, transportKind) {
    const message = "Backend returned an invalid history restore result payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.relativePath === "string" &&
        typeof record.restoredFromEntryId === "string" &&
        typeof record.revision === "string";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        backupEntryId: typeof record.backupEntryId === "string" ? record.backupEntryId : null,
        entityId: typeof record.entityId === "string" ? record.entityId : null,
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        previousRevision:
            typeof record.previousRevision === "string" ? record.previousRevision : null,
        relativePath: /** @type {string} */ (record.relativePath),
        restoredFromEntryId: /** @type {string} */ (record.restoredFromEntryId),
        revision: /** @type {string} */ (record.revision),
    };
}

/**
 * Validates a resolved `.nom` entity detail payload returned by any backend transport.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {EntityDetail}
 */
export function normalizeEntityDetail(payload, transportKind) {
    const message = "Backend returned an invalid entity payload.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidFields =
        typeof record.rawNom === "string" &&
        typeof record.relativePath === "string" &&
        typeof record.revision === "string" &&
        record.revision.length > 0 &&
        Array.isArray(record.backlinks) &&
        Array.isArray(record.outgoingLinks);
    if (!hasValidFields) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    const title =
        typeof record.title === "string" && record.title.length > 0
            ? record.title
            : extractTitleFromRelativePath(/** @type {string} */ (record.relativePath));

    const stats = normalizeIndexStats(record.stats, transportKind);
    return {
        backlinks: /** @type {Array<BacklinkEntry>} */ (record.backlinks),
        file: normalizeNomFile(record.file, transportKind),
        indexStatus: normalizeIndexStatus(record.indexStatus ?? stats.indexStatus, transportKind),
        outgoingLinks: /** @type {Array<OutgoingLinkEntry>} */ (record.outgoingLinks),
        rawNom: /** @type {string} */ (record.rawNom),
        relativePath: /** @type {string} */ (record.relativePath),
        revision: /** @type {string} */ (record.revision),
        rulesetErrors: normalizeCompileErrorList(record.rulesetErrors ?? [], transportKind),
        stats,
        title,
        validation: normalizeValidationReport(record.validation, transportKind),
    };
}

/**
 * Validates an array of indexed `.nom` entity summary rows.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<EntitySummary>}
 */
export function normalizeEntityList(payload, transportKind) {
    const entries = requireArray(payload, "Backend returned an invalid entity list.", transportKind);
    const summaries = [];
    for (const entry of entries) {
        summaries.push(normalizeEntitySummary(entry, transportKind));
    }
    return summaries;
}

/**
 * Validates a paginated indexed `.nom` entity response returned by `listEntitiesPage`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {EntityPage}
 */
export function normalizeEntityPage(payload, transportKind) {
    const message = "Backend returned an invalid paginated entity response.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidMeta =
        typeof record.hasMore === "boolean" &&
        Number.isFinite(record.limit) &&
        Number.isFinite(record.offset) &&
        Number.isFinite(record.totalCount) &&
        (record.nextCursor === null ||
            record.nextCursor === undefined ||
            typeof record.nextCursor === "string") &&
        (record.nextOffset === null ||
            record.nextOffset === undefined ||
            Number.isFinite(record.nextOffset));
    if (!hasValidMeta) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        hasMore: /** @type {boolean} */ (record.hasMore),
        items: normalizeEntityList(record.items, transportKind),
        limit: /** @type {number} */ (record.limit),
        nextCursor: /** @type {string | null} */ (record.nextCursor ?? null),
        nextOffset:
            record.nextOffset === null || record.nextOffset === undefined
                ? null
                : /** @type {number} */ (record.nextOffset),
        offset: /** @type {number} */ (record.offset),
        totalCount: /** @type {number} */ (record.totalCount),
    };
}

/**
 * Validates an observable SQLite index consistency snapshot returned by `getIndexHealth`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {IndexHealthSnapshot}
 */
export function normalizeIndexHealthSnapshot(payload, transportKind) {
    const message = "Backend returned an invalid index health snapshot.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        Array.isArray(record.dirtyPaths) &&
        record.dirtyPaths.every((entry) => typeof entry === "string") &&
        Array.isArray(record.dirtyPrefixes) &&
        record.dirtyPrefixes.every((entry) => typeof entry === "string") &&
        typeof record.fullRebuildRequired === "boolean" &&
        (record.lastError === null ||
            record.lastError === undefined ||
            typeof record.lastError === "string") &&
        typeof record.recoveryRequired === "boolean" &&
        Number.isFinite(record.revision) &&
        /** @type {number} */ (record.revision) >= 0 &&
        typeof record.status === "string" &&
        VALID_INDEX_HEALTH_STATUSES.has(record.status);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        dirtyPaths: /** @type {Array<string>} */ (record.dirtyPaths),
        dirtyPrefixes: /** @type {Array<string>} */ (record.dirtyPrefixes),
        fullRebuildRequired: /** @type {boolean} */ (record.fullRebuildRequired),
        lastError: /** @type {string | null} */ (record.lastError ?? null),
        recoveryRequired: /** @type {boolean} */ (record.recoveryRequired),
        revision: /** @type {number} */ (record.revision),
        status: /** @type {IndexHealthStatus} */ (record.status),
    };
}

/**
 * Validates a SQLite index repair report returned by `repairIndex`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {IndexRepairReport}
 */
export function normalizeIndexRepairReport(payload, transportKind) {
    const message = "Backend returned an invalid index repair report.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.action === "string" &&
        VALID_INDEX_REPAIR_ACTIONS.has(record.action) &&
        Array.isArray(record.repairedPaths) &&
        record.repairedPaths.every((entry) => typeof entry === "string");
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        action: /** @type {IndexRepairAction} */ (record.action),
        health: normalizeIndexHealthSnapshot(record.health, transportKind),
        repairedPaths: /** @type {Array<string>} */ (record.repairedPaths),
        stats: normalizeIndexStats(record.stats, transportKind),
    };
}

/**
 * Normalizes an optional SQLite index health status token, defaulting omitted fields to `"current"`.
 * @param {unknown} value Candidate status token.
 * @param {string} transportKind Origin transport identifier.
 * @returns {IndexHealthStatus}
 */
export function normalizeIndexStatus(value, transportKind) {
    if (value === undefined || value === null) {
        return "current";
    }
    if (typeof value === "string" && VALID_INDEX_HEALTH_STATUSES.has(value)) {
        return /** @type {IndexHealthStatus} */ (value);
    }
    throw new TransportError(
        "invalid_response",
        "Backend returned an unrecognized index health status.",
        transportKind
    );
}

/**
 * Validates an aggregate SQLite index statistics payload.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {IndexStats}
 */
export function normalizeIndexStats(payload, transportKind) {
    const message = "Backend returned invalid index statistics.";
    const record = requireRecord(payload, message, transportKind);
    const validNumbers =
        Number.isFinite(record.blockCount) &&
        Number.isFinite(record.brokenLinkCount) &&
        Number.isFinite(record.entityCount) &&
        Number.isFinite(record.linkCount);
    if (!validNumbers) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    return {
        blockCount: /** @type {number} */ (record.blockCount),
        brokenLinkCount: /** @type {number} */ (record.brokenLinkCount),
        entityCount: /** @type {number} */ (record.entityCount),
        entityCountsByDirective: normalizeEntityCountsMap(
            record.entityCountsByDirective,
            transportKind
        ),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        linkCount: /** @type {number} */ (record.linkCount),
    };
}

/**
 * Validates an entity-blind vault or local `N`-hop link graph payload returned by `getLinkGraph`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {LinkGraph}
 */
export function normalizeLinkGraph(payload, transportKind) {
    const message = "Backend returned an invalid link graph payload.";
    const record = requireRecord(payload, message, transportKind);
    const rawNodes = Array.isArray(record.nodes) ? record.nodes : null;
    const rawEdges = Array.isArray(record.edges) ? record.edges : null;
    const rawUnresolvedLinks = Array.isArray(record.unresolvedLinks)
        ? record.unresolvedLinks
        : null;
    const validDirection =
        record.direction === null ||
        record.direction === undefined ||
        record.direction === "both" ||
        record.direction === "incoming" ||
        record.direction === "outgoing";
    const hasValidMeta =
        (record.centerEntityId === null ||
            record.centerEntityId === undefined ||
            typeof record.centerEntityId === "string") &&
        validDirection &&
        (record.maxHops === null ||
            record.maxHops === undefined ||
            Number.isFinite(record.maxHops)) &&
        Number.isFinite(record.totalEntityCount) &&
        Number.isFinite(record.totalEdgeCount) &&
        Number.isFinite(record.unresolvedLinkCount) &&
        typeof record.truncated === "boolean" &&
        rawNodes !== null &&
        rawEdges !== null &&
        rawUnresolvedLinks !== null;
    if (!hasValidMeta || rawNodes === null || rawEdges === null || rawUnresolvedLinks === null) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    /** @type {Array<LinkGraphNode>} */
    const nodes = [];
    for (const rawNode of rawNodes) {
        const node = requireRecord(rawNode, message, transportKind);
        const validNode =
            typeof node.id === "string" &&
            node.id.length > 0 &&
            typeof node.relativePath === "string" &&
            typeof node.directive === "string" &&
            typeof node.titlePlain === "string" &&
            typeof node.modified === "string" &&
            Number.isFinite(node.blockCount) &&
            Number.isFinite(node.incomingLinkCount) &&
            Number.isFinite(node.outgoingLinkCount) &&
            Number.isFinite(node.validationErrorCount) &&
            Number.isFinite(node.validationWarningCount) &&
            (node.hopDistance === null ||
                node.hopDistance === undefined ||
                Number.isFinite(node.hopDistance)) &&
            Array.isArray(node.fields);
        if (!validNode) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        nodes.push({
            blockCount: Math.max(0, Math.trunc(/** @type {number} */ (node.blockCount))),
            directive: /** @type {string} */ (node.directive),
            fields: /** @type {Array<NomField>} */ (node.fields),
            hopDistance:
                node.hopDistance === null || node.hopDistance === undefined
                    ? null
                    : Math.max(0, Math.trunc(/** @type {number} */ (node.hopDistance))),
            id: /** @type {string} */ (node.id),
            incomingLinkCount: Math.max(
                0,
                Math.trunc(/** @type {number} */ (node.incomingLinkCount))
            ),
            modified: /** @type {string} */ (node.modified),
            outgoingLinkCount: Math.max(
                0,
                Math.trunc(/** @type {number} */ (node.outgoingLinkCount))
            ),
            relativePath: /** @type {string} */ (node.relativePath),
            titlePlain: /** @type {string} */ (node.titlePlain),
            validationErrorCount: Math.max(
                0,
                Math.trunc(/** @type {number} */ (node.validationErrorCount))
            ),
            validationWarningCount: Math.max(
                0,
                Math.trunc(/** @type {number} */ (node.validationWarningCount))
            ),
        });
    }

    /** @type {Array<LinkGraphEdge>} */
    const edges = [];
    for (const rawEdge of rawEdges) {
        const edge = requireRecord(rawEdge, message, transportKind);
        const validEdge =
            typeof edge.sourceId === "string" &&
            edge.sourceId.length > 0 &&
            typeof edge.targetId === "string" &&
            edge.targetId.length > 0 &&
            Number.isFinite(edge.weight) &&
            typeof edge.hasInline === "boolean" &&
            typeof edge.hasFieldRef === "boolean";
        if (!validEdge) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        edges.push({
            hasFieldRef: /** @type {boolean} */ (edge.hasFieldRef),
            hasInline: /** @type {boolean} */ (edge.hasInline),
            sourceId: /** @type {string} */ (edge.sourceId),
            targetId: /** @type {string} */ (edge.targetId),
            weight: Math.max(1, Math.trunc(/** @type {number} */ (edge.weight))),
        });
    }

    /** @type {Array<LinkGraphUnresolvedLink>} */
    const unresolvedLinks = [];
    for (const rawUnresolved of rawUnresolvedLinks) {
        const entry = requireRecord(rawUnresolved, message, transportKind);
        const validEntry =
            typeof entry.sourceId === "string" &&
            entry.sourceId.length > 0 &&
            typeof entry.targetEntityId === "string" &&
            entry.targetEntityId.length > 0 &&
            Number.isFinite(entry.count) &&
            typeof entry.hasInline === "boolean" &&
            typeof entry.hasFieldRef === "boolean";
        if (!validEntry) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        unresolvedLinks.push({
            count: Math.max(1, Math.trunc(/** @type {number} */ (entry.count))),
            hasFieldRef: /** @type {boolean} */ (entry.hasFieldRef),
            hasInline: /** @type {boolean} */ (entry.hasInline),
            sourceId: /** @type {string} */ (entry.sourceId),
            targetEntityId: /** @type {string} */ (entry.targetEntityId),
        });
    }

    return {
        centerEntityId:
            typeof record.centerEntityId === "string" ? record.centerEntityId : null,
        direction:
            record.direction === "both" ||
            record.direction === "incoming" ||
            record.direction === "outgoing"
                ? record.direction
                : null,
        edges,
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        maxHops:
            record.maxHops === null || record.maxHops === undefined
                ? null
                : Math.max(1, Math.trunc(/** @type {number} */ (record.maxHops))),
        nodes,
        totalEdgeCount: Math.max(0, Math.trunc(/** @type {number} */ (record.totalEdgeCount))),
        totalEntityCount: Math.max(0, Math.trunc(/** @type {number} */ (record.totalEntityCount))),
        truncated: /** @type {boolean} */ (record.truncated),
        unresolvedLinkCount: Math.max(
            0,
            Math.trunc(/** @type {number} */ (record.unresolvedLinkCount))
        ),
        unresolvedLinks,
    };
}

/**
 * Validates a structured `.nom` syntax or validation diagnostic payload.
 * @param {unknown} payload Raw deserialized diagnostic.
 * @param {string} transportKind Origin transport identifier.
 * @returns {NomDiagnostic}
 */
export function normalizeNomDiagnostic(payload, transportKind) {
    const message = "Backend returned an invalid .nom diagnostic payload.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.code === "string" &&
        record.code.length > 0 &&
        typeof record.message === "string" &&
        record.message.length > 0 &&
        Number.isFinite(record.startLine) &&
        /** @type {number} */ (record.startLine) >= 1 &&
        Number.isFinite(record.startColumn) &&
        /** @type {number} */ (record.startColumn) >= 1 &&
        Number.isFinite(record.endLine) &&
        /** @type {number} */ (record.endLine) >= 1 &&
        Number.isFinite(record.endColumn) &&
        /** @type {number} */ (record.endColumn) >= 1 &&
        Number.isFinite(record.startOffset) &&
        /** @type {number} */ (record.startOffset) >= 0 &&
        Number.isFinite(record.endOffset) &&
        /** @type {number} */ (record.endOffset) >= 0;
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        code: /** @type {string} */ (record.code),
        endColumn: /** @type {number} */ (record.endColumn),
        endLine: /** @type {number} */ (record.endLine),
        endOffset: /** @type {number} */ (record.endOffset),
        message: /** @type {string} */ (record.message),
        startColumn: /** @type {number} */ (record.startColumn),
        startLine: /** @type {number} */ (record.startLine),
        startOffset: /** @type {number} */ (record.startOffset),
    };
}

/**
 * Validates a Layer 1 `NOM Base 1.0.0` file AST payload.
 * @param {unknown} payload Raw deserialized AST.
 * @param {string} transportKind Origin transport identifier.
 * @returns {NomFile}
 */
export function normalizeNomFile(payload, transportKind) {
    const message = "Backend returned an invalid .nom file AST.";
    const record = requireRecord(payload, message, transportKind);
    const entity =
        typeof record.entity === "object" && record.entity !== null
            ? /** @type {Record<string, unknown>} */ (record.entity)
            : null;
    const valid =
        typeof record.nomVersion === "string" &&
        record.nomVersion.length > 0 &&
        entity !== null &&
        typeof entity.id === "string" &&
        typeof entity.directive === "string" &&
        Array.isArray(entity.fields) &&
        Array.isArray(entity.blocks);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const entityAttributes = normalizeNomHeaderAttributes(entity.attributes, transportKind);
    /** @type {NomEntity} */
    const normalizedEntity = {
        blocks: normalizeNomTopLevelBlocks(
            /** @type {Array<unknown>} */ (entity.blocks),
            transportKind
        ),
        directive: /** @type {string} */ (entity.directive),
        fields: /** @type {Array<NomField>} */ (entity.fields),
        id: /** @type {string} */ (entity.id),
        modified: typeof entity.modified === "string" ? entity.modified : null,
    };
    if (entityAttributes !== null) {
        normalizedEntity.attributes = entityAttributes;
    }
    return {
        deleted: Array.isArray(record.deleted)
            ? /** @type {Array<DeletedBlockRecord>} */ (record.deleted)
            : [],
        entity: normalizedEntity,
        nomVersion: /** @type {string} */ (record.nomVersion),
    };
}

/**
 * Validates a tagged raw `.nom` save result returned by `saveRawNomFile`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RawNomSaveResult}
 */
export function normalizeRawNomSaveResult(payload, transportKind) {
    const message = "Backend returned an invalid raw .nom save payload.";
    const record = requireRecord(payload, message, transportKind);
    if (record.status === "valid") {
        return {
            detail: normalizeEntityDetail(record.detail, transportKind),
            status: "valid",
        };
    }
    if (record.status === "invalid") {
        if (
            typeof record.rawNom !== "string" ||
            typeof record.relativePath !== "string" ||
            typeof record.revision !== "string" ||
            record.revision.length === 0
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        const title =
            typeof record.title === "string" && record.title.length > 0
                ? record.title
                : extractTitleFromRelativePath(record.relativePath);
        return {
            diagnostic: normalizeNomDiagnostic(record.diagnostic, transportKind),
            rawNom: record.rawNom,
            relativePath: record.relativePath,
            revision: record.revision,
            stats: normalizeIndexStats(record.stats, transportKind),
            status: "invalid",
            title,
        };
    }
    throw new TransportError(
        "invalid_response",
        "Backend returned an unrecognized raw .nom save status.",
        transportKind
    );
}

/**
 * Validates a live raw `.nom` validation response returned by `validateRawNom`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {RawNomValidation}
 */
export function normalizeRawNomValidation(payload, transportKind) {
    const message = "Backend returned an invalid raw .nom validation payload.";
    const record = requireRecord(payload, message, transportKind);
    if (typeof record.valid !== "boolean") {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const diagnostic =
        record.diagnostic !== null && record.diagnostic !== undefined
            ? normalizeNomDiagnostic(record.diagnostic, transportKind)
            : null;
    if (!record.valid && diagnostic === null) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const validation =
        record.validation !== null && record.validation !== undefined
            ? normalizeValidationReport(record.validation, transportKind)
            : null;
    const rulesetErrors = normalizeCompileErrorList(record.rulesetErrors ?? [], transportKind);
    return {
        diagnostic,
        rulesetErrors,
        valid: record.valid,
        validation,
    };
}

/**
 * Validates a Layer 2 `STRAT-RULESET 0.5.0` validation report payload.
 * @param {unknown} payload Raw deserialized validation report.
 * @param {string} transportKind Origin transport identifier.
 * @returns {ValidationReport}
 */
export function normalizeValidationReport(payload, transportKind) {
    const message = "Backend returned an invalid Layer 2 validation report.";
    const record = requireRecord(payload, message, transportKind);
    const entityStatus =
        typeof record.entityStatus === "object" && record.entityStatus !== null
            ? /** @type {Record<string, unknown>} */ (record.entityStatus)
            : null;
    const valid =
        Array.isArray(record.diagnostics) &&
        entityStatus !== null &&
        typeof entityStatus.kind === "string" &&
        typeof record.hasErrors === "boolean" &&
        typeof record.isConformant === "boolean" &&
        typeof record.truncated === "boolean";
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        diagnostics: /** @type {Array<ValidationDiagnostic>} */ (record.diagnostics),
        entityStatus: /** @type {EntityValidationStatus} */ (record.entityStatus),
        hasErrors: /** @type {boolean} */ (record.hasErrors),
        isConformant: /** @type {boolean} */ (record.isConformant),
        truncated: /** @type {boolean} */ (record.truncated),
    };
}

/**
 * Validates an array of `STRAT-RULESET 0.5.0` authoring compile errors.
 * @param {unknown} payload Raw deserialized error list.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<CompileError>}
 */
function normalizeCompileErrorList(payload, transportKind) {
    return /** @type {Array<CompileError>} */ (
        requireArray(payload, "Backend returned an invalid ruleset compile error list.", transportKind)
    );
}

/**
 * Validates and copies optional `NOM Base 1.0.0` header `key=value` attributes into a clean
 * plain object while filtering prototype-pollution keys. Returns `null` when absent or empty.
 * @param {unknown} payload Raw header attributes map.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Record<string, string> | null}
 */
function normalizeNomHeaderAttributes(payload, transportKind) {
    if (payload === undefined || payload === null) {
        return null;
    }
    const message = "Backend returned invalid .nom header attributes.";
    const record = requirePlainObject(payload, message, transportKind);
    const entries = Object.entries(record);
    if (entries.length === 0) {
        return null;
    }
    if (entries.length > MAX_NOM_HEADER_ATTRIBUTES) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    /** @type {Record<string, string>} */
    const normalized = {};
    let count = 0;
    for (const [key, value] of entries) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            continue;
        }
        if (typeof value !== "string") {
            throw new TransportError("invalid_response", message, transportKind);
        }
        Object.defineProperty(normalized, key, {
            configurable: true,
            enumerable: true,
            value,
            writable: true,
        });
        count += 1;
    }
    return count > 0 ? normalized : null;
}

/**
 * Validates optional header `attributes` on a Top-Level `NomBlock` DTO without adding empty maps.
 * @param {unknown} payload Raw block DTO.
 * @param {string} transportKind Origin transport identifier.
 * @returns {NomBlock}
 */
function normalizeNomTopLevelBlock(payload, transportKind) {
    const message = "Backend returned an invalid .nom block AST.";
    const record = requireRecord(payload, message, transportKind);
    if (record.attributes === undefined) {
        return /** @type {NomBlock} */ (payload);
    }
    const attributes = normalizeNomHeaderAttributes(record.attributes, transportKind);
    const clone = /** @type {NomBlock} */ (/** @type {unknown} */ ({ ...record }));
    if (attributes !== null) {
        clone.attributes = attributes;
    } else {
        delete clone.attributes;
    }
    return clone;
}

/**
 * Normalizes optional header `attributes` across Top-Level `NomBlock` entries.
 * @param {Array<unknown>} blocks Raw Top-Level Blocks array.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<NomBlock>}
 */
function normalizeNomTopLevelBlocks(blocks, transportKind) {
    let needsClone = false;
    for (const block of blocks) {
        if (block && typeof block === "object" && /** @type {Record<string, unknown>} */ (block).attributes !== undefined) {
            needsClone = true;
            break;
        }
    }
    if (!needsClone) {
        return /** @type {Array<NomBlock>} */ (blocks);
    }
    return blocks.map((block) => normalizeNomTopLevelBlock(block, transportKind));
}

/**
 * Validates and copies an `entityCountsByDirective` map into a null-prototype dictionary,
 * ignoring prototype-pollution keys.
 * @param {unknown} payload Raw directive-count object.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Record<string, number>}
 */
function normalizeEntityCountsMap(payload, transportKind) {
    /** @type {Record<string, number>} */
    const counts = Object.create(null);
    if (payload === undefined || payload === null) {
        return counts;
    }
    const message = "Backend returned invalid directive counts in index statistics.";
    const record = requirePlainObject(payload, message, transportKind);
    for (const [directive, count] of Object.entries(record)) {
        if (FORBIDDEN_OBJECT_KEYS.has(directive)) {
            continue;
        }
        if (!Number.isFinite(count) || /** @type {number} */ (count) < 0) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        counts[directive] = /** @type {number} */ (count);
    }
    return counts;
}

/**
 * Validates one indexed `.nom` entity summary row.
 * @param {unknown} payload Raw deserialized summary row.
 * @param {string} transportKind Origin transport identifier.
 * @returns {EntitySummary}
 */
function normalizeEntitySummary(payload, transportKind) {
    const message = "Backend returned an invalid entity summary.";
    const record = requireRecord(payload, message, transportKind);
    const valid =
        typeof record.id === "string" &&
        typeof record.directive === "string" &&
        typeof record.relativePath === "string" &&
        typeof record.titlePlain === "string" &&
        Number.isFinite(record.blockCount);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        blockCount: /** @type {number} */ (record.blockCount),
        directive: /** @type {string} */ (record.directive),
        fields: Array.isArray(record.fields) ? /** @type {Array<NomField>} */ (record.fields) : [],
        id: /** @type {string} */ (record.id),
        modified: typeof record.modified === "string" ? record.modified : "",
        relativePath: /** @type {string} */ (record.relativePath),
        titlePlain: /** @type {string} */ (record.titlePlain),
    };
}
