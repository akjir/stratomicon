// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Wire DTO normalizers for declarative generic vault query results (`queryVault`).
 */

import { TransportError, requireArray, requireRecord } from "./errors.js";
import { normalizeIndexStatus } from "./norm_nom.js";

const VALID_QUERY_TARGETS = new Set(["blocks", "entities"]);

/**
 * Validates a paginated deterministic query response returned by `queryVault`.
 * @param {unknown} payload Raw deserialized response.
 * @param {string} transportKind Origin transport identifier.
 * @returns {QueryResult}
 */
export function normalizeQueryResult(payload, transportKind) {
    const message = "Backend returned an invalid vault query result.";
    const record = requireRecord(payload, message, transportKind);
    const hasValidMeta =
        typeof record.hasMore === "boolean" &&
        Number.isFinite(record.limit) &&
        Number.isFinite(record.offset) &&
        Number.isFinite(record.totalCount) &&
        typeof record.target === "string" &&
        VALID_QUERY_TARGETS.has(record.target) &&
        (record.nextCursor === null ||
            record.nextCursor === undefined ||
            typeof record.nextCursor === "string") &&
        (record.nextOffset === null ||
            record.nextOffset === undefined ||
            Number.isFinite(record.nextOffset));
    if (!hasValidMeta) {
        throw new TransportError("invalid_response", message, transportKind);
    }

    const rawItems = requireArray(record.items, message, transportKind);
    const items = [];
    for (const rawItem of rawItems) {
        items.push(normalizeQueryResultItem(rawItem, transportKind));
    }

    return {
        hasMore: /** @type {boolean} */ (record.hasMore),
        indexStatus: normalizeIndexStatus(record.indexStatus, transportKind),
        items,
        limit: /** @type {number} */ (record.limit),
        nextCursor: /** @type {string | null} */ (record.nextCursor ?? null),
        nextOffset:
            record.nextOffset === null || record.nextOffset === undefined
                ? null
                : /** @type {number} */ (record.nextOffset),
        offset: /** @type {number} */ (record.offset),
        target: /** @type {QueryTarget} */ (record.target),
        totalCount: /** @type {number} */ (record.totalCount),
    };
}

/**
 * Validates one tagged entity or block hit inside `QueryResult.items`.
 * @param {unknown} payload Raw deserialized hit.
 * @param {string} transportKind Origin transport identifier.
 * @returns {QueryResultItem}
 */
function normalizeQueryResultItem(payload, transportKind) {
    const message = "Backend returned an invalid vault query hit.";
    const record = requireRecord(payload, message, transportKind);
    if (record.kind === "entity") {
        return normalizeEntityQueryHit(record, message, transportKind);
    }
    if (record.kind === "block") {
        return normalizeBlockQueryHit(record, message, transportKind);
    }
    throw new TransportError("invalid_response", message, transportKind);
}

/**
 * Validates one tagged Top-Level Block hit row.
 * @param {Record<string, unknown>} record Raw block hit record.
 * @param {string} message Error message on validation failure.
 * @param {string} transportKind Origin transport identifier.
 * @returns {BlockQueryHit}
 */
function normalizeBlockQueryHit(record, message, transportKind) {
    const valid =
        typeof record.blockId === "string" &&
        typeof record.blockPath === "string" &&
        typeof record.directive === "string" &&
        typeof record.entityDirective === "string" &&
        typeof record.entityId === "string" &&
        typeof record.entityTitlePlain === "string" &&
        typeof record.plainText === "string" &&
        typeof record.relativePath === "string" &&
        Number.isFinite(record.position) &&
        (record.modified === null ||
            record.modified === undefined ||
            typeof record.modified === "string");
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    return {
        blockId: /** @type {string} */ (record.blockId),
        blockPath: /** @type {string} */ (record.blockPath),
        directive: /** @type {string} */ (record.directive),
        entityDirective: /** @type {string} */ (record.entityDirective),
        entityId: /** @type {string} */ (record.entityId),
        entityTitlePlain: /** @type {string} */ (record.entityTitlePlain),
        fields: Array.isArray(record.fields) ? /** @type {Array<NomField>} */ (record.fields) : [],
        kind: "block",
        modified: typeof record.modified === "string" ? record.modified : null,
        plainText: /** @type {string} */ (record.plainText),
        position: /** @type {number} */ (record.position),
        relativePath: /** @type {string} */ (record.relativePath),
    };
}

/**
 * Validates one tagged entity hit row.
 * @param {Record<string, unknown>} record Raw entity hit record.
 * @param {string} message Error message on validation failure.
 * @param {string} transportKind Origin transport identifier.
 * @returns {EntityQueryHit}
 */
function normalizeEntityQueryHit(record, message, transportKind) {
    const valid =
        typeof record.id === "string" &&
        typeof record.directive === "string" &&
        typeof record.relativePath === "string" &&
        typeof record.titlePlain === "string" &&
        typeof record.revision === "string" &&
        typeof record.validationStatus === "string" &&
        typeof record.hasValidationErrors === "boolean" &&
        typeof record.hasMissingRequiredFields === "boolean" &&
        Number.isFinite(record.blockCount) &&
        Number.isFinite(record.incomingLinkCount) &&
        Number.isFinite(record.outgoingLinkCount) &&
        Number.isFinite(record.validationErrorCount) &&
        Number.isFinite(record.validationWarningCount);
    if (!valid) {
        throw new TransportError("invalid_response", message, transportKind);
    }
    const blockFields = normalizeProjectedBlockFields(record.blockFields, message, transportKind);
    return {
        blockCount: /** @type {number} */ (record.blockCount),
        blockFields,
        directive: /** @type {string} */ (record.directive),
        fields: Array.isArray(record.fields) ? /** @type {Array<NomField>} */ (record.fields) : [],
        hasMissingRequiredFields: /** @type {boolean} */ (record.hasMissingRequiredFields),
        hasValidationErrors: /** @type {boolean} */ (record.hasValidationErrors),
        id: /** @type {string} */ (record.id),
        incomingLinkCount: /** @type {number} */ (record.incomingLinkCount),
        kind: "entity",
        modified: typeof record.modified === "string" ? record.modified : "",
        outgoingLinkCount: /** @type {number} */ (record.outgoingLinkCount),
        relativePath: /** @type {string} */ (record.relativePath),
        revision: /** @type {string} */ (record.revision),
        titlePlain: /** @type {string} */ (record.titlePlain),
        validationErrorCount: /** @type {number} */ (record.validationErrorCount),
        validationStatus: /** @type {string} */ (record.validationStatus),
        validationWarningCount: /** @type {number} */ (record.validationWarningCount),
    };
}

/**
 * Validates optional projected Top-Level Block field groups hydrated onto an `EntityQueryHit`.
 * @param {unknown} rawGroups Raw `blockFields` array or undefined/null.
 * @param {string} message Error message on validation failure.
 * @param {string} transportKind Origin transport identifier.
 * @returns {Array<ProjectedBlockFields>}
 */
function normalizeProjectedBlockFields(rawGroups, message, transportKind) {
    if (rawGroups === undefined || rawGroups === null) {
        return [];
    }
    const list = requireArray(rawGroups, message, transportKind);
    /** @type {Array<ProjectedBlockFields>} */
    const normalized = [];
    for (const rawGroup of list) {
        const group = requireRecord(rawGroup, message, transportKind);
        if (
            typeof group.blockDirective !== "string" ||
            typeof group.blockId !== "string" ||
            !Array.isArray(group.fields)
        ) {
            throw new TransportError("invalid_response", message, transportKind);
        }
        normalized.push({
            blockDirective: group.blockDirective,
            blockId: group.blockId,
            fields: /** @type {Array<NomField>} */ (group.fields),
        });
    }
    return normalized;
}
