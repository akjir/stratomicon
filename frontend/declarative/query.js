// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure deterministic compiler (`DeclarativeViewSpec -> VaultQuery`), hit field extractor,
 * safe interlink parser, and reactive CoreEvent relevance matcher for zero-code `.nom` views.
 */

export const BUILTIN_VIEW_FIELDS = new Set([
    "directive",
    "entity_id",
    "incoming_link_count",
    "modified",
    "outgoing_link_count",
    "path",
    "plain_text",
    "title",
    "validation_status",
]);

export const DEFAULT_DECLARATIVE_VIEW_PAGE_SIZE = 50;
export const MAX_DECLARATIVE_VIEW_PAGE_SIZE = 200;

const BASE62_ENTITY_ID_LENGTH = 10;
const ENTITY_DIRECTIVE_EVENTS = new Set(["core:entity:created", "core:entity:updated"]);
const INDEX_REFRESH_EVENTS = new Set([
    "core:index:health_changed",
    "core:index:rebuilt",
    "core:resync",
]);
const SORTABLE_BUILTIN_FIELDS = new Map([
    ["incoming_link_count", "incoming_link_count"],
    ["modified", "modified"],
    ["path", "path"],
    ["title", "title"],
]);
const VIEW_TYPE_DEFAULT_ICONS = new Map([
    ["board", "columns"],
    ["list", "list"],
    ["table", "grid"],
]);

/**
 * Deterministically compiles a validated `DeclarativeViewSpec` plus optional runtime user
 * overrides (sort, extra filter, pagination) into a Step 14 `VaultQuery` DTO.
 * @param {DeclarativeViewSpec} viewSpec Validated declarative view specification.
 * @param {{ cursor?: string | null, extraFilter?: QueryFilter | null, limit?: number | null, offset?: number | null, sort?: Array<QuerySort> | null }} [overrides] Runtime user query overrides.
 * @returns {VaultQuery}
 */
export function compileDeclarativeViewQuery(viewSpec, overrides = {}) {
    const source = viewSpec?.source ?? { filters: [], sorts: [], target: "entities" };
    const target = source.target === "blocks" ? "blocks" : "entities";
    const filter = buildCombinedQueryFilter(source, overrides.extraFilter ?? null);
    const sort = resolveActiveSortClauses(source, overrides.sort ?? null);
    const selectFields = collectProjectedFields(viewSpec);
    const selectBlockFields = target === "entities" ? collectProjectedBlockFields(viewSpec) : [];
    const limit = resolveEffectivePageSize(viewSpec?.pageSize, overrides.limit ?? null);

    /** @type {QueryPagination} */
    const pagination = { limit };
    if (typeof overrides.cursor === "string" && overrides.cursor.trim().length > 0) {
        pagination.cursor = overrides.cursor.trim();
    } else if (Number.isInteger(overrides.offset) && /** @type {number} */ (overrides.offset) >= 0) {
        pagination.offset = /** @type {number} */ (overrides.offset);
    }

    /** @type {VaultQuery} */
    const query = {
        pagination,
        selectFields,
        sort,
        target,
    };
    if (selectBlockFields.length > 0) {
        query.selectBlockFields = selectBlockFields;
    }
    if (filter !== null) {
        query.filter = filter;
    }
    return query;
}

/**
 * Returns the default App Shell icon token for a declarative view layout type.
 * @param {string | null | undefined} viewType View layout type (`table`, `list`, or `board`).
 * @returns {string}
 */
export function defaultIconForViewType(viewType) {
    return VIEW_TYPE_DEFAULT_ICONS.get(String(viewType ?? "")) ?? "grid";
}

/**
 * Extracts normalized display and raw values for `fieldName` (optionally scoped to `blockDirective`
 * on `EntityQueryHit.blockFields`) from an `EntityQueryHit` or `BlockQueryHit`.
 * @param {QueryResultItem} hit Query result hit item.
 * @param {string} fieldName Built-in metadata key or custom `.nom` field name.
 * @param {string | null} [blockDirective] Optional Top-Level Block directive scope on entity hits.
 * @returns {{ firstValue: string | null, rawValues: Array<string>, text: string }}
 */
export function extractViewHitFieldValue(hit, fieldName, blockDirective = null) {
    if (!hit || typeof hit !== "object" || typeof fieldName !== "string" || fieldName.length === 0) {
        return { firstValue: null, rawValues: [], text: "" };
    }
    const normalizedBlockDirective =
        typeof blockDirective === "string" && blockDirective.length > 0 ? blockDirective : null;
    if (normalizedBlockDirective !== null) {
        if (hit.kind !== "entity" || !Array.isArray(hit.blockFields)) {
            return { firstValue: null, rawValues: [], text: "" };
        }
        /** @type {Array<string>} */
        const rawValues = [];
        for (const group of hit.blockFields) {
            if (
                !group ||
                group.blockDirective !== normalizedBlockDirective ||
                !Array.isArray(group.fields)
            ) {
                continue;
            }
            collectMatchingFieldValues(group.fields, fieldName, rawValues);
        }
        if (rawValues.length === 0) {
            return { firstValue: null, rawValues: [], text: "" };
        }
        return {
            firstValue: rawValues[0],
            rawValues,
            text: rawValues.join(", "),
        };
    }
    const builtin = extractBuiltinHitField(hit, fieldName);
    if (builtin !== null) {
        return builtin;
    }
    const fields = Array.isArray(hit.fields) ? hit.fields : [];
    /** @type {Array<string>} */
    const rawValues = [];
    collectMatchingFieldValues(fields, fieldName, rawValues);
    if (rawValues.length === 0) {
        return { firstValue: null, rawValues: [], text: "" };
    }
    return {
        firstValue: rawValues[0],
        rawValues,
        text: rawValues.join(", "),
    };
}

/**
 * Returns the canonical entity ID and optional block ID for opening `hit` via `shell.openEntity`
 * in any active `nom_entity_host` window.
 * @param {QueryResultItem} hit Entity or block query hit.
 * @returns {{ blockId: string | null, entityId: string } | null}
 */
export function extractHitNavigationTarget(hit) {
    if (!hit || typeof hit !== "object") {
        return null;
    }
    if (hit.kind === "entity" && typeof hit.id === "string" && hit.id.length > 0) {
        return { blockId: null, entityId: hit.id };
    }
    if (hit.kind === "block" && typeof hit.entityId === "string" && hit.entityId.length > 0) {
        return {
            blockId: typeof hit.blockId === "string" && hit.blockId.length > 0 ? hit.blockId : null,
            entityId: hit.entityId,
        };
    }
    return null;
}

/**
 * Returns true when a CoreEvent on `topic` can affect the results displayed by `viewSpec`.
 * Unrelated entity directives, out-of-prefix paths, and non-entity events return false so views
 * avoid redundant queries.
 * @param {DeclarativeViewSpec} viewSpec Active declarative view specification.
 * @param {string} topic Shell event bus topic (for example `core:entity:updated`).
 * @param {CoreEventEnvelope | null | undefined} envelope Delivered core event envelope.
 * @returns {boolean}
 */
export function isCoreEventRelevantToView(viewSpec, topic, envelope) {
    if (INDEX_REFRESH_EVENTS.has(topic)) {
        return true;
    }
    const event = envelope?.event ?? null;
    const source = viewSpec?.source ?? null;
    const requiredDirective =
        typeof source?.entityType === "string" && source.entityType.length > 0
            ? source.entityType
            : null;
    const requiredPrefix =
        typeof source?.pathPrefix === "string" && source.pathPrefix.length > 0
            ? source.pathPrefix
            : null;

    if (ENTITY_DIRECTIVE_EVENTS.has(topic)) {
        const eventDirective =
            typeof event?.entityDirective === "string" && event.entityDirective.length > 0
                ? event.entityDirective
                : null;
        if (requiredDirective !== null && eventDirective !== null && eventDirective !== requiredDirective) {
            return false;
        }
        const relativePath = typeof event?.relativePath === "string" ? event.relativePath : null;
        if (requiredPrefix !== null && relativePath !== null && !matchesPathPrefix(relativePath, requiredPrefix)) {
            return false;
        }
        return true;
    }

    if (topic === "core:entity:deleted") {
        const relativePath = typeof event?.relativePath === "string" ? event.relativePath : null;
        if (requiredPrefix !== null && relativePath !== null && !matchesPathPrefix(relativePath, requiredPrefix)) {
            return false;
        }
        return true;
    }

    if (topic === "core:entity:moved") {
        if (requiredPrefix === null) {
            return true;
        }
        const oldPath = typeof event?.oldRelativePath === "string" ? event.oldRelativePath : null;
        const newPath = typeof event?.newRelativePath === "string" ? event.newRelativePath : null;
        if (oldPath === null && newPath === null) {
            return true;
        }
        return (
            (oldPath !== null && matchesPathPrefix(oldPath, requiredPrefix)) ||
            (newPath !== null && matchesPathPrefix(newPath, requiredPrefix))
        );
    }

    return false;
}

/**
 * Returns true when `candidate` is a valid 10-character Base62 `NOM Base 1.0.0` Entity ID.
 * @param {string} candidate Candidate entity identifier.
 * @returns {boolean}
 */
export function isValidBase62EntityId(candidate) {
    if (typeof candidate !== "string" || candidate.length !== BASE62_ENTITY_ID_LENGTH) {
        return false;
    }
    for (let index = 0; index < candidate.length; index += 1) {
        const code = candidate.charCodeAt(index);
        const isDigit = code >= 48 && code <= 57;
        const isUpper = code >= 65 && code <= 90;
        const isLower = code >= 97 && code <= 122;
        if (!isDigit && !isUpper && !isLower) {
            return false;
        }
    }
    return true;
}

/**
 * Linear-time `O(N)` parser splitting a field value into plain-text segments and clickable
 * `[[<entity_id>[:<block_id>]*[|<label>]]]` interlink tokens (or a bare 10-char Base62 ID).
 * @param {string} rawValue Raw field string.
 * @returns {Array<{ kind: "text", text: string } | { blockId: string | null, entityId: string, kind: "link", label: string }>}
 */
export function parseInterlinkTokens(rawValue) {
    if (typeof rawValue !== "string" || rawValue.length === 0) {
        return [];
    }
    const trimmed = rawValue.trim();
    if (isValidBase62EntityId(trimmed)) {
        return [{ blockId: null, entityId: trimmed, kind: "link", label: trimmed }];
    }

    /** @type {Array<{ kind: "text", text: string } | { blockId: string | null, entityId: string, kind: "link", label: string }>} */
    const segments = [];
    let cursor = 0;
    while (cursor < rawValue.length) {
        const openIndex = rawValue.indexOf("[[", cursor);
        if (openIndex === -1) {
            segments.push({ kind: "text", text: rawValue.slice(cursor) });
            break;
        }
        const closeIndex = rawValue.indexOf("]]", openIndex + 2);
        if (closeIndex === -1) {
            segments.push({ kind: "text", text: rawValue.slice(cursor) });
            break;
        }
        if (openIndex > cursor) {
            segments.push({ kind: "text", text: rawValue.slice(cursor, openIndex) });
        }
        const inner = rawValue.slice(openIndex + 2, closeIndex);
        const parsed = parseSingleInterlinkBody(inner);
        if (parsed !== null) {
            segments.push(parsed);
        } else {
            segments.push({ kind: "text", text: rawValue.slice(openIndex, closeIndex + 2) });
        }
        cursor = closeIndex + 2;
    }
    return segments;
}

/**
 * Maps a sortable column specification to a Step 14 `QuerySort` clause, or `null` when unsupported.
 * @param {DeclarativeViewColumnSpec} column Column definition.
 * @param {"asc" | "desc"} direction Sort direction.
 * @returns {QuerySort | null}
 */
export function resolveColumnSortClause(column, direction) {
    if (!column || column.sortable === false || typeof column.field !== "string" || column.field.length === 0) {
        return null;
    }
    const normalizedDir = direction === "desc" ? "desc" : "asc";
    const blockDirective =
        typeof column.blockDirective === "string" && column.blockDirective.length > 0
            ? column.blockDirective
            : null;
    if (blockDirective === null && BUILTIN_VIEW_FIELDS.has(column.field)) {
        const mappedBy = SORTABLE_BUILTIN_FIELDS.get(column.field) ?? null;
        if (mappedBy === null) {
            return null;
        }
        return { by: /** @type {QuerySortBy} */ (mappedBy), direction: normalizedDir };
    }
    /** @type {QuerySort} */
    const clause = {
        by: "field",
        direction: normalizedDir,
        field: column.field,
    };
    if (blockDirective !== null) {
        clause.blockDirective = blockDirective;
    }
    return clause;
}

/**
 * Combines source entity/block/path/field filters and optional runtime filter via logical `AND`.
 * @param {DeclarativeViewSourceSpec} source View query source spec.
 * @param {QueryFilter | null} extraFilter Optional runtime user filter.
 * @returns {QueryFilter | null}
 */
function buildCombinedQueryFilter(source, extraFilter) {
    /** @type {Array<QueryFilter>} */
    const clauses = [];
    if (typeof source.entityType === "string" && source.entityType.length > 0) {
        clauses.push({ directive: source.entityType, kind: "entity_type" });
    }
    if (typeof source.blockType === "string" && source.blockType.length > 0) {
        clauses.push({ directive: source.blockType, kind: "block_type" });
    }
    if (typeof source.pathPrefix === "string" && source.pathPrefix.length > 0) {
        clauses.push({ kind: "path_prefix", prefix: source.pathPrefix });
    }
    const sourceFilters = Array.isArray(source.filters) ? source.filters : [];
    for (const filterSpec of sourceFilters) {
        clauses.push(buildFieldQueryFilter(filterSpec));
    }
    if (extraFilter !== null) {
        clauses.push(extraFilter);
    }
    if (clauses.length === 0) {
        return null;
    }
    if (clauses.length === 1) {
        return clauses[0];
    }
    return { filters: clauses, kind: "and" };
}

/**
 * Converts one declarative filter spec into a Step 14 `QueryFilter` (`kind: "field"`).
 * @param {DeclarativeViewFilterSpec} filterSpec Declarative filter spec.
 * @returns {QueryFilter}
 */
function buildFieldQueryFilter(filterSpec) {
    /** @type {QueryFilter} */
    const mapped = {
        caseSensitive: Boolean(filterSpec.caseSensitive),
        field: filterSpec.field,
        kind: "field",
        op: /** @type {FieldFilterOp} */ (filterSpec.op),
    };
    if (typeof filterSpec.blockDirective === "string" && filterSpec.blockDirective.length > 0) {
        mapped.blockDirective = filterSpec.blockDirective;
    }
    if (filterSpec.op === "in" && Array.isArray(filterSpec.values)) {
        mapped.values = [...filterSpec.values];
    } else if (filterSpec.value !== null && filterSpec.value !== undefined) {
        mapped.value = filterSpec.value;
    }
    return mapped;
}

/**
 * Appends string argument values of every field matching `fieldName` into `target`.
 * @param {Array<NomField>} fields Source field list.
 * @param {string} fieldName Target field directive name.
 * @param {Array<string>} target Output scalar values array.
 */
function collectMatchingFieldValues(fields, fieldName, target) {
    for (const field of fields) {
        if (!field || field.name !== fieldName || !Array.isArray(field.arguments)) {
            continue;
        }
        for (const arg of field.arguments) {
            if (arg && typeof arg.value === "string") {
                target.push(arg.value);
            }
        }
    }
}

/**
 * Collects deduplicated Top-Level Block field projections required by block-scoped `viewSpec.columns`.
 * @param {DeclarativeViewSpec} viewSpec Validated declarative view spec.
 * @returns {Array<BlockFieldProjection>}
 */
function collectProjectedBlockFields(viewSpec) {
    /** @type {Map<string, Array<string>>} */
    const grouped = new Map();
    const columns = Array.isArray(viewSpec?.columns) ? viewSpec.columns : [];
    for (const column of columns) {
        const blockDirective =
            typeof column?.blockDirective === "string" && column.blockDirective.length > 0
                ? column.blockDirective
                : null;
        const fieldName = typeof column?.field === "string" ? column.field : "";
        if (blockDirective === null || fieldName.length === 0) {
            continue;
        }
        let fieldList = grouped.get(blockDirective);
        if (!fieldList) {
            fieldList = [];
            grouped.set(blockDirective, fieldList);
        }
        if (!fieldList.includes(fieldName)) {
            fieldList.push(fieldName);
        }
    }
    const sortedDirectives = [...grouped.keys()].sort((left, right) =>
        left < right ? -1 : left > right ? 1 : 0
    );
    return sortedDirectives.map((blockDirective) => ({
        blockDirective,
        fields: grouped.get(blockDirective) ?? [],
    }));
}

/**
 * Collects deduplicated custom `.nom` field names required by direct columns, `groupBy`, and
 * `set_entity_field` actions.
 * @param {DeclarativeViewSpec} viewSpec Validated declarative view spec.
 * @returns {Array<string>}
 */
function collectProjectedFields(viewSpec) {
    const seen = new Set();
    /** @type {Array<string>} */
    const projected = [];
    const addProjectedField = (rawField) => {
        const name = typeof rawField === "string" ? rawField : "";
        if (name.length > 0 && !BUILTIN_VIEW_FIELDS.has(name) && !seen.has(name)) {
            seen.add(name);
            projected.push(name);
        }
    };
    const columns = Array.isArray(viewSpec?.columns) ? viewSpec.columns : [];
    for (const column of columns) {
        if (typeof column?.blockDirective === "string" && column.blockDirective.length > 0) {
            continue;
        }
        addProjectedField(column?.field);
    }
    addProjectedField(viewSpec?.groupBy);
    const actions = Array.isArray(viewSpec?.actions) ? viewSpec.actions : [];
    for (const action of actions) {
        if (action?.kind === "set_entity_field") {
            addProjectedField(action.field);
        }
    }
    return projected;
}

/**
 * Resolves a built-in metadata field directly from `EntityQueryHit` or `BlockQueryHit`.
 * @param {QueryResultItem} hit Query hit item.
 * @param {string} fieldName Candidate built-in field key.
 * @returns {{ firstValue: string | null, rawValues: Array<string>, text: string } | null}
 */
function extractBuiltinHitField(hit, fieldName) {
    if (!BUILTIN_VIEW_FIELDS.has(fieldName)) {
        return null;
    }
    /** @type {string | number | null | undefined} */
    let value = null;
    if (fieldName === "title") {
        value = hit.kind === "block" ? hit.entityTitlePlain : hit.titlePlain;
    } else if (fieldName === "modified") {
        value = hit.modified;
    } else if (fieldName === "path") {
        value = hit.relativePath;
    } else if (fieldName === "directive") {
        value = hit.directive;
    } else if (fieldName === "entity_id") {
        value = hit.kind === "block" ? hit.entityId : hit.id;
    } else if (fieldName === "incoming_link_count" && hit.kind === "entity") {
        value = hit.incomingLinkCount;
    } else if (fieldName === "outgoing_link_count" && hit.kind === "entity") {
        value = hit.outgoingLinkCount;
    } else if (fieldName === "validation_status" && hit.kind === "entity") {
        value = hit.validationStatus;
    } else if (fieldName === "plain_text" && hit.kind === "block") {
        value = hit.plainText;
    }

    if (value === null || value === undefined) {
        return { firstValue: null, rawValues: [], text: "" };
    }
    const text = String(value);
    return {
        firstValue: text,
        rawValues: [text],
        text,
    };
}

/**
 * Returns true when `relativePath` equals or resides inside folder `pathPrefix`.
 * @param {string} relativePath Normalized vault-relative file path.
 * @param {string} pathPrefix Normalized vault-relative folder prefix.
 * @returns {boolean}
 */
function matchesPathPrefix(relativePath, pathPrefix) {
    return relativePath === pathPrefix || relativePath.startsWith(`${pathPrefix}/`);
}

/**
 * Parses the inner body of `[[<entity_id>[:<block_id>]*[|<label>]]]` without backtracking regexes.
 * @param {string} inner Substring between `[[` and `]]`.
 * @returns {{ blockId: string | null, entityId: string, kind: "link", label: string } | null}
 */
function parseSingleInterlinkBody(inner) {
    if (inner.length === 0) {
        return null;
    }
    const pipeIndex = inner.indexOf("|");
    const address = (pipeIndex === -1 ? inner : inner.slice(0, pipeIndex)).trim();
    const explicitLabel = pipeIndex === -1 ? "" : inner.slice(pipeIndex + 1).trim();
    const parts = address.split(":");
    const entityId = parts[0] ?? "";
    if (!isValidBase62EntityId(entityId)) {
        return null;
    }
    const blockId = parts.length > 1 && parts[parts.length - 1].length > 0 ? parts[parts.length - 1] : null;
    return {
        blockId,
        entityId,
        kind: "link",
        label: explicitLabel.length > 0 ? explicitLabel : address,
    };
}

/**
 * Resolves active sort clauses preferring non-empty runtime user sort overrides over base sorts.
 * @param {DeclarativeViewSourceSpec} source View query source spec.
 * @param {Array<QuerySort> | null} overrideSort Runtime user sort override.
 * @returns {Array<QuerySort>}
 */
function resolveActiveSortClauses(source, overrideSort) {
    if (Array.isArray(overrideSort) && overrideSort.length > 0) {
        return overrideSort.map((clause) => ({ ...clause }));
    }
    const baseSorts = Array.isArray(source.sorts) ? source.sorts : [];
    return baseSorts.map((sortSpec) => {
        /** @type {QuerySort} */
        const mapped = {
            by: /** @type {QuerySortBy} */ (sortSpec.by),
            direction: sortSpec.direction === "desc" ? "desc" : "asc",
        };
        if (typeof sortSpec.field === "string" && sortSpec.field.length > 0) {
            mapped.field = sortSpec.field;
        }
        if (typeof sortSpec.blockDirective === "string" && sortSpec.blockDirective.length > 0) {
            mapped.blockDirective = sortSpec.blockDirective;
        }
        return mapped;
    });
}

/**
 * Clamps page size cleanly into `[1, MAX_DECLARATIVE_VIEW_PAGE_SIZE]`.
 * @param {number | undefined} specPageSize View default page size.
 * @param {number | null} overrideLimit Runtime limit override.
 * @returns {number}
 */
function resolveEffectivePageSize(specPageSize, overrideLimit) {
    const candidate =
        Number.isInteger(overrideLimit) && /** @type {number} */ (overrideLimit) > 0
            ? /** @type {number} */ (overrideLimit)
            : Number.isInteger(specPageSize) && /** @type {number} */ (specPageSize) > 0
              ? /** @type {number} */ (specPageSize)
              : DEFAULT_DECLARATIVE_VIEW_PAGE_SIZE;
    return Math.min(Math.max(candidate, 1), MAX_DECLARATIVE_VIEW_PAGE_SIZE);
}
