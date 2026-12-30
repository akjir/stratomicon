// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure AST codec, `VaultQuery` compiler (with `selectBlockFields` and `$self` link resolution),
 * `DeclarativeView` embedding merger, and result extractor for `app-table::query` blocks.
 */

import {
    MAX_CAPTION_SCALARS,
    normalizeAlignment,
    sanitizeTableText,
} from "./table_model.js";
import { serializeMarkdownTable } from "./table_markdown.js";

export const DEFAULT_QUERY_TABLE_LIMIT = 50;
export const MAX_QUERY_TABLE_COLUMNS = 32;
export const MAX_QUERY_TABLE_FILTERS = 16;
export const MAX_QUERY_TABLE_LIMIT = 200;
export const MAX_QUERY_TABLE_SORTS = 4;
export const QUERY_FILTER_OPERATORS = Object.freeze([
    "eq",
    "neq",
    "gt",
    "gte",
    "lt",
    "lte",
    "contains",
    "in",
    "exists",
    "missing",
]);
export const QUERY_RENDERERS = Object.freeze([
    "inline",
    "text",
    "badge",
    "date",
    "link",
    "boolean",
    "number",
]);

const BASE62_ENTITY_ID_PATTERN = /^[0-9A-Za-z]{10}$/;
const BARE_WORD_PATTERN = /^[A-Za-z0-9_.:/-]+$/;
const BUILTIN_QUERY_FIELDS = new Set([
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
const DIRECTIVE_IDENT_PATTERN = /^[a-z][a-z0-9_-]*(::[a-z][a-z0-9_-]*)?$/;
const KNOWN_QUERY_FIELD_NAMES = new Set([
    "block_type",
    "caption",
    "column",
    "entity_type",
    "limit",
    "linked_from",
    "links_to",
    "path_prefix",
    "sort",
    "target",
    "view_ref",
    "where",
]);
const QUERY_FILTER_OP_SET = new Set(QUERY_FILTER_OPERATORS);
const QUERY_RENDERER_SET = new Set(QUERY_RENDERERS);
const SORTABLE_BUILTIN_MAP = new Map([
    ["incoming_link_count", "incoming_link_count"],
    ["modified", "modified"],
    ["path", "path"],
    ["position", "position"],
    ["title", "title"],
]);

/**
 * @typedef {import("./table_model.js").TableAlignment} TableAlignment
 * @typedef {"badge" | "boolean" | "date" | "inline" | "link" | "number" | "text"} QueryColumnRenderer
 * @typedef {{
 *   align: TableAlignment,
 *   blockDirective: string | null,
 *   field: string,
 *   fieldRef: string,
 *   label: string,
 *   renderer: QueryColumnRenderer,
 *   sortable: boolean,
 * }} QueryTableColumn
 * @typedef {{
 *   blockDirective: string | null,
 *   field: string,
 *   fieldRef: string,
 *   op: FieldFilterOp,
 *   valueKinds?: Array<"bare" | "quoted">,
 *   values: Array<string>,
 * }} QueryTableFilter
 * @typedef {{
 *   blockDirective: string | null,
 *   direction: "asc" | "desc",
 *   field: string,
 *   fieldRef: string,
 * }} QueryTableSort
 * @typedef {{
 *   blockType: string,
 *   caption: string,
 *   columns: Array<QueryTableColumn>,
 *   entityType: string,
 *   filters: Array<QueryTableFilter>,
 *   limit: number,
 *   linkedFrom: string,
 *   linksTo: string,
 *   pathPrefix: string,
 *   sorts: Array<QueryTableSort>,
 *   target: "blocks" | "entities",
 *   unknownMembers: Array<NomBlockMember>,
 *   viewRef: string,
 * }} QueryTableSpec
 */

/**
 * Compiles a `QueryTableSpec` (optionally layered over a resolved `DeclarativeViewSpec`) plus
 * runtime sort/pagination overrides into a validated Step 14 `VaultQuery`.
 * @param {QueryTableSpec} spec Parsed query table block spec.
 * @param {{
 *   activeSort?: QuerySort | null,
 *   baseViewSpec?: DeclarativeViewSpec | null,
 *   cursor?: string | null,
 *   selfEntityId?: string | null,
 * }} [options] Runtime resolution context.
 * @returns {{ columns: Array<QueryTableColumn>, query: VaultQuery, title: string, warnings: Array<string> }}
 */
export function compileQueryTableSpec(spec, options = {}) {
    const baseView = options.baseViewSpec ?? null;
    const warnings = [];
    const target =
        spec.target === "blocks"
            ? "blocks"
            : baseView?.source?.target === "blocks" && !spec.entityType
              ? "blocks"
              : "entities";

    const columns = resolveEffectiveColumns(spec, baseView);
    const title =
        spec.caption.trim() ||
        (typeof baseView?.title === "string" ? baseView.title.trim() : "") ||
        "Query table";

    /** @type {Array<QueryFilter>} */
    const filterClauses = [];
    const entityType = spec.entityType.trim() || (baseView?.source?.entityType ?? "");
    const blockType = spec.blockType.trim() || (baseView?.source?.blockType ?? "");
    const pathPrefix = normalizeFolderPrefix(spec.pathPrefix || (baseView?.source?.pathPrefix ?? ""));

    if (entityType.length > 0 && DIRECTIVE_IDENT_PATTERN.test(entityType)) {
        filterClauses.push({ directive: entityType, kind: "entity_type" });
    }
    if (blockType.length > 0 && DIRECTIVE_IDENT_PATTERN.test(blockType)) {
        filterClauses.push({ directive: blockType, kind: "block_type" });
    }
    if (pathPrefix.length > 0) {
        filterClauses.push({ kind: "path_prefix", prefix: pathPrefix });
    }

    const resolvedLinksTo = resolveEntityLinkTarget(spec.linksTo, options.selfEntityId ?? null);
    if (spec.linksTo.trim().length > 0) {
        if (resolvedLinksTo !== null) {
            filterClauses.push({ kind: "links_to", targetEntityId: resolvedLinksTo });
        } else {
            warnings.push(`Invalid links_to target "${spec.linksTo.trim()}".`);
        }
    }

    const resolvedLinkedFrom = resolveEntityLinkTarget(
        spec.linkedFrom,
        options.selfEntityId ?? null
    );
    if (spec.linkedFrom.trim().length > 0) {
        if (resolvedLinkedFrom !== null) {
            filterClauses.push({ kind: "linked_from", sourceEntityId: resolvedLinkedFrom });
        } else {
            warnings.push(`Invalid linked_from target "${spec.linkedFrom.trim()}".`);
        }
    }

    if (Array.isArray(baseView?.source?.filters)) {
        for (const baseFilter of baseView.source.filters) {
            const compiledBase = compileDeclarativeBaseFilter(baseFilter, target);
            if (compiledBase !== null) {
                filterClauses.push(compiledBase);
            }
        }
    }

    for (const whereFilter of spec.filters) {
        const compiled = compileWhereFilter(whereFilter, target, warnings);
        if (compiled !== null) {
            filterClauses.push(compiled);
        }
    }

    const selectFields = collectDirectProjectedFields(columns);
    const selectBlockFields =
        target === "entities" ? collectBlockProjectedFields(columns) : [];

    const sort = resolveEffectiveSort(spec, baseView, target, options.activeSort ?? null);
    const limit = clampQueryLimit(spec.limit || baseView?.pageSize || DEFAULT_QUERY_TABLE_LIMIT);

    /** @type {QueryPagination} */
    const pagination = { limit };
    if (typeof options.cursor === "string" && options.cursor.trim().length > 0) {
        pagination.cursor = options.cursor.trim();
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
    if (filterClauses.length === 1) {
        query.filter = filterClauses[0];
    } else if (filterClauses.length > 1) {
        query.filter = { filters: filterClauses, kind: "and" };
    }

    return { columns, query, title, warnings };
}

/**
 * Creates a clean starter query table spec for newly inserted `app-table::query` blocks.
 * @returns {QueryTableSpec}
 */
export function createStarterQueryTableSpec() {
    return {
        blockType: "",
        caption: "",
        columns: [
            makeQueryColumn("title", "Title", "left", "link"),
            makeQueryColumn("modified", "Modified", "right", "date"),
        ],
        entityType: "document",
        filters: [],
        limit: DEFAULT_QUERY_TABLE_LIMIT,
        linkedFrom: "",
        linksTo: "",
        pathPrefix: "",
        sorts: [{ blockDirective: null, direction: "asc", field: "title", fieldRef: "title" }],
        target: "entities",
        unknownMembers: [],
        viewRef: "",
    };
}

/**
 * Extracts raw argument strings and joined display text for `column` from a query hit,
 * supporting built-in hit metadata, direct entity/block fields, and `EntityQueryHit.blockFields`.
 * @param {QueryResultItem} hit Query result hit.
 * @param {QueryTableColumn} column Target column definition.
 * @returns {{ firstValue: string | null, rawValues: Array<string>, text: string }}
 */
export function extractQueryCellValue(hit, column) {
    if (!hit || !column) {
        return { firstValue: null, rawValues: [], text: "" };
    }
    if (column.blockDirective !== null) {
        if (hit.kind !== "entity" || !Array.isArray(hit.blockFields)) {
            return { firstValue: null, rawValues: [], text: "" };
        }
        /** @type {Array<string>} */
        const values = [];
        for (const group of hit.blockFields) {
            if (group?.blockDirective !== column.blockDirective || !Array.isArray(group.fields)) {
                continue;
            }
            collectFieldArguments(group.fields, column.field, values);
        }
        return formatExtractedValues(values);
    }

    const builtin = extractBuiltinField(hit, column.field);
    if (builtin !== null) {
        return builtin;
    }

    /** @type {Array<string>} */
    const values = [];
    collectFieldArguments(Array.isArray(hit.fields) ? hit.fields : [], column.field, values);
    return formatExtractedValues(values);
}

/**
 * Resolves a navigation target `(entityId, blockId)` from any `EntityQueryHit` or `BlockQueryHit`.
 * @param {QueryResultItem} hit Query hit item.
 * @returns {{ blockId: string | null, entityId: string } | null}
 */
export function extractQueryHitTarget(hit) {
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
 * Parses a field reference token such as `title`, `status`, `properties.typ`, or `acme::meta.rank`
 * into `{ blockDirective, field, fieldRef }`.
 * @param {unknown} rawRef Candidate field reference string.
 * @returns {{ blockDirective: string | null, field: string, fieldRef: string }}
 */
export function parseFieldReference(rawRef) {
    const trimmed = typeof rawRef === "string" ? rawRef.trim() : "";
    const dotIndex = trimmed.indexOf(".");
    if (dotIndex > 0 && dotIndex < trimmed.length - 1) {
        const blockDirective = trimmed.slice(0, dotIndex).trim();
        const field = trimmed.slice(dotIndex + 1).trim();
        if (DIRECTIVE_IDENT_PATTERN.test(blockDirective) && DIRECTIVE_IDENT_PATTERN.test(field)) {
            return {
                blockDirective,
                field,
                fieldRef: `${blockDirective}.${field}`,
            };
        }
    }
    return {
        blockDirective: null,
        field: trimmed,
        fieldRef: trimmed,
    };
}

/**
 * Decodes an `app-table::query` `NomBlock` AST into a `QueryTableSpec`, preserving unknown members.
 * @param {NomBlock | null | undefined} block Source block AST.
 * @param {{ expandFreshDefault?: boolean }} [options] Decode options.
 * @returns {QueryTableSpec}
 */
export function parseQueryTableBlock(block, options = {}) {
    const children = Array.isArray(block?.children) ? block.children : [];
    const isFreshEmpty =
        Boolean(options.expandFreshDefault) &&
        (block?.modified === null || block?.modified === undefined) &&
        children.length === 0;
    if (isFreshEmpty) {
        return createStarterQueryTableSpec();
    }

    /** @type {QueryTableSpec} */
    const spec = {
        blockType: "",
        caption: "",
        columns: [],
        entityType: "",
        filters: [],
        limit: DEFAULT_QUERY_TABLE_LIMIT,
        linkedFrom: "",
        linksTo: "",
        pathPrefix: "",
        sorts: [],
        target: "entities",
        unknownMembers: [],
        viewRef: "",
    };

    for (const member of children) {
        if (!member || member.kind !== "field") {
            if (member) {
                spec.unknownMembers.push(cloneMember(member));
            }
            continue;
        }
        const args = Array.isArray(member.arguments) ? member.arguments : [];
        const firstValue = typeof args[0]?.value === "string" ? args[0].value.trim() : "";

        switch (member.name) {
            case "caption":
                spec.caption = typeof args[0]?.value === "string" ? args[0].value : "";
                break;
            case "view_ref":
                spec.viewRef = firstValue;
                break;
            case "target":
                spec.target = firstValue === "blocks" ? "blocks" : "entities";
                break;
            case "entity_type":
                spec.entityType = firstValue;
                break;
            case "block_type":
                spec.blockType = firstValue;
                break;
            case "path_prefix":
                spec.pathPrefix = firstValue;
                break;
            case "links_to":
                spec.linksTo = firstValue;
                break;
            case "linked_from":
                spec.linkedFrom = firstValue;
                break;
            case "limit": {
                const parsedLimit = Number.parseInt(firstValue, 10);
                spec.limit = clampQueryLimit(parsedLimit);
                break;
            }
            case "where": {
                if (spec.filters.length >= MAX_QUERY_TABLE_FILTERS || args.length < 2) {
                    break;
                }
                const parsedRef = parseFieldReference(firstValue);
                const rawOp = typeof args[1]?.value === "string" ? args[1].value.trim().toLowerCase() : "eq";
                const op = QUERY_FILTER_OP_SET.has(/** @type {FieldFilterOp} */ (rawOp))
                    ? /** @type {FieldFilterOp} */ (rawOp)
                    : "eq";
                const valueArgs = args.slice(2);
                const values = valueArgs.map((arg) =>
                    typeof arg?.value === "string" ? arg.value : ""
                );
                const valueKinds = valueArgs.map((arg) =>
                    arg?.kind === "quoted" ? "quoted" : "bare"
                );
                spec.filters.push({
                    blockDirective: parsedRef.blockDirective,
                    field: parsedRef.field,
                    fieldRef: parsedRef.fieldRef,
                    op,
                    valueKinds,
                    values,
                });
                break;
            }
            case "column": {
                if (spec.columns.length >= MAX_QUERY_TABLE_COLUMNS || args.length < 2) {
                    break;
                }
                const label = typeof args[1]?.value === "string" ? args[1].value : firstValue;
                const align = normalizeAlignment(args[2]?.value);
                const rawRenderer =
                    typeof args[3]?.value === "string" ? args[3].value.trim().toLowerCase() : "";
                const defaultRenderer = firstValue === "title" ? "link" : "inline";
                const renderer = QUERY_RENDERER_SET.has(/** @type {QueryColumnRenderer} */ (rawRenderer))
                    ? /** @type {QueryColumnRenderer} */ (rawRenderer)
                    : defaultRenderer;
                spec.columns.push(makeQueryColumn(firstValue, label, align, renderer));
                break;
            }
            case "sort": {
                if (spec.sorts.length >= MAX_QUERY_TABLE_SORTS || firstValue.length === 0) {
                    break;
                }
                const parsedRef = parseFieldReference(firstValue);
                const direction =
                    typeof args[1]?.value === "string" && args[1].value.trim().toLowerCase() === "desc"
                        ? "desc"
                        : "asc";
                spec.sorts.push({
                    blockDirective: parsedRef.blockDirective,
                    direction,
                    field: parsedRef.field,
                    fieldRef: parsedRef.fieldRef,
                });
                break;
            }
            default:
                if (!KNOWN_QUERY_FIELD_NAMES.has(member.name)) {
                    spec.unknownMembers.push(cloneMember(member));
                }
                break;
        }
    }

    return spec;
}

/**
 * Resolves a sortable column into a Step 14 `QuerySort` clause or `null` when unsupported.
 * @param {QueryTableColumn} column Target column spec.
 * @param {"asc" | "desc"} direction Sort direction.
 * @param {"blocks" | "entities"} target Active query target.
 * @returns {QuerySort | null}
 */
export function resolveQueryColumnSort(column, direction, target) {
    if (!column || !column.sortable || column.field.length === 0) {
        return null;
    }
    const normalizedDir = direction === "desc" ? "desc" : "asc";
    if (column.blockDirective === null && BUILTIN_QUERY_FIELDS.has(column.field)) {
        const mappedBy = SORTABLE_BUILTIN_MAP.get(column.field) ?? null;
        return mappedBy !== null
            ? { by: /** @type {QuerySortBy} */ (mappedBy), direction: normalizedDir }
            : null;
    }
    if (!DIRECTIVE_IDENT_PATTERN.test(column.field)) {
        return null;
    }
    /** @type {QuerySort} */
    const clause = {
        by: "field",
        direction: normalizedDir,
        field: column.field,
    };
    if (column.blockDirective !== null && target === "entities") {
        clause.blockDirective = column.blockDirective;
    }
    return clause;
}

/**
 * Finds an active `DeclarativeViewSpec` matching `viewRef` (`"<plugin_id>:<view_id>"`) across plugins.
 * @param {Array<PluginDescriptor> | null | undefined} plugins Active plugin descriptors.
 * @param {string} viewRef Reference formatted as `"<plugin_id>:<view_id>"`.
 * @returns {DeclarativeViewSpec | null}
 */
export function resolveViewRefFromPlugins(plugins, viewRef) {
    const trimmed = typeof viewRef === "string" ? viewRef.trim() : "";
    const colonIndex = trimmed.indexOf(":");
    if (colonIndex <= 0 || colonIndex >= trimmed.length - 1 || !Array.isArray(plugins)) {
        return null;
    }
    const pluginId = trimmed.slice(0, colonIndex).trim();
    const viewId = trimmed.slice(colonIndex + 1).trim();
    for (const plugin of plugins) {
        if (!plugin?.active || plugin.id !== pluginId || !Array.isArray(plugin.declarativeViews)) {
            continue;
        }
        const found = plugin.declarativeViews.find((view) => view?.id === viewId) ?? null;
        if (found !== null) {
            return found;
        }
    }
    return null;
}

/**
 * Serializes live query table results into a clean GFM Markdown pipe table.
 * @param {Array<QueryTableColumn>} columns Rendered table columns.
 * @param {Array<QueryResultItem>} items Visible query result items.
 * @param {(rawCell: string) => string} [toDisplayText] Optional inline display-text resolver.
 * @returns {string}
 */
export function serializeQueryResultsToMarkdown(columns, items, toDisplayText = null) {
    if (!Array.isArray(columns) || columns.length === 0) {
        return "";
    }
    const rows = (Array.isArray(items) ? items : []).map((hit) =>
        columns.map((column) => {
            const extracted = extractQueryCellValue(hit, column);
            if (typeof toDisplayText === "function" && extracted.text.length > 0) {
                return toDisplayText(extracted.text);
            }
            return extracted.text;
        })
    );
    return serializeMarkdownTable({
        align: columns.map((column) => column.align),
        caption: "",
        hasHeader: true,
        header: columns.map((column) => column.label),
        rows,
        unknownMembers: [],
    });
}

/**
 * Serializes `QueryTableSpec` back into a valid `app-table::query` `NomBlock`, preserving unknown members.
 * @param {NomBlock} originalBlock Original block AST node.
 * @param {QueryTableSpec} spec Updated query table spec.
 * @returns {NomBlock}
 */
export function serializeQueryTableBlock(originalBlock, spec) {
    /** @type {Array<NomBlockMember>} */
    const nextChildren = [];
    const safeCaption = sanitizeTableText(spec.caption, MAX_CAPTION_SCALARS).trim();
    if (safeCaption.length > 0) {
        nextChildren.push({
            arguments: [{ kind: "quoted", value: safeCaption }],
            kind: "field",
            name: "caption",
        });
    }

    const safeViewRef = sanitizeTableText(spec.viewRef, 128).trim();
    if (safeViewRef.length > 0) {
        nextChildren.push({
            arguments: [{ kind: "quoted", value: safeViewRef }],
            kind: "field",
            name: "view_ref",
        });
    }

    if (spec.target === "blocks" || safeViewRef.length === 0) {
        nextChildren.push({
            arguments: [{ kind: "bare", value: spec.target === "blocks" ? "blocks" : "entities" }],
            kind: "field",
            name: "target",
        });
    }

    const entityType = spec.entityType.trim();
    if (entityType.length > 0 && DIRECTIVE_IDENT_PATTERN.test(entityType)) {
        nextChildren.push({
            arguments: [{ kind: "bare", value: entityType }],
            kind: "field",
            name: "entity_type",
        });
    }

    const blockType = spec.blockType.trim();
    if (blockType.length > 0 && DIRECTIVE_IDENT_PATTERN.test(blockType)) {
        nextChildren.push({
            arguments: [{ kind: "bare", value: blockType }],
            kind: "field",
            name: "block_type",
        });
    }

    const pathPrefix = normalizeFolderPrefix(spec.pathPrefix);
    if (pathPrefix.length > 0) {
        nextChildren.push({
            arguments: [{ kind: "quoted", value: sanitizeTableText(pathPrefix, 256) }],
            kind: "field",
            name: "path_prefix",
        });
    }

    const linksTo = spec.linksTo.trim();
    if (linksTo.length > 0) {
        nextChildren.push({
            arguments: [toScalarToken(linksTo)],
            kind: "field",
            name: "links_to",
        });
    }

    const linkedFrom = spec.linkedFrom.trim();
    if (linkedFrom.length > 0) {
        nextChildren.push({
            arguments: [toScalarToken(linkedFrom)],
            kind: "field",
            name: "linked_from",
        });
    }

    for (const filter of spec.filters.slice(0, MAX_QUERY_TABLE_FILTERS)) {
        const ref = filter.fieldRef.trim();
        if (ref.length === 0) {
            continue;
        }
        /** @type {Array<NomArgToken>} */
        const args = [toScalarToken(ref), { kind: "bare", value: filter.op }];
        if (filter.op !== "exists" && filter.op !== "missing") {
            const limit = filter.op === "in" ? Math.min(16, filter.values.length) : Math.min(1, filter.values.length);
            for (let valueIndex = 0; valueIndex < limit; valueIndex += 1) {
                const cleaned = sanitizeTableText(filter.values[valueIndex], 1024);
                const valueKind = filter.valueKinds?.[valueIndex] === "quoted" ? "quoted" : "bare";
                if (filter.op === "in" && cleaned.length === 0) {
                    continue;
                }
                args.push(
                    valueKind === "quoted"
                        ? { kind: "quoted", value: cleaned }
                        : toFilterValueToken(cleaned)
                );
            }
        }
        nextChildren.push({ arguments: args, kind: "field", name: "where" });
    }

    for (const column of spec.columns.slice(0, MAX_QUERY_TABLE_COLUMNS)) {
        const ref = column.fieldRef.trim();
        const label = sanitizeTableText(column.label || ref, 128).trim();
        if (ref.length === 0 || label.length === 0) {
            continue;
        }
        /** @type {Array<NomArgToken>} */
        const args = [
            toScalarToken(ref),
            { kind: "quoted", value: label },
            { kind: "bare", value: normalizeAlignment(column.align) },
            { kind: "bare", value: column.renderer },
        ];
        nextChildren.push({ arguments: args, kind: "field", name: "column" });
    }

    for (const sortClause of spec.sorts.slice(0, MAX_QUERY_TABLE_SORTS)) {
        const ref = sortClause.fieldRef.trim();
        if (ref.length === 0) {
            continue;
        }
        nextChildren.push({
            arguments: [
                toScalarToken(ref),
                { kind: "bare", value: sortClause.direction === "desc" ? "desc" : "asc" },
            ],
            kind: "field",
            name: "sort",
        });
    }

    const clampedLimit = clampQueryLimit(spec.limit);
    if (clampedLimit !== DEFAULT_QUERY_TABLE_LIMIT) {
        nextChildren.push({
            arguments: [{ kind: "bare", value: String(clampedLimit) }],
            kind: "field",
            name: "limit",
        });
    }

    for (const preserved of spec.unknownMembers) {
        nextChildren.push(cloneMember(preserved));
    }

    return {
        ...originalBlock,
        children: nextChildren,
    };
}

/**
 * Clamps page size into `[1, MAX_QUERY_TABLE_LIMIT]`.
 * @param {number} candidate Candidate page size.
 * @returns {number}
 */
function clampQueryLimit(candidate) {
    if (!Number.isFinite(candidate) || candidate < 1) {
        return DEFAULT_QUERY_TABLE_LIMIT;
    }
    return Math.min(MAX_QUERY_TABLE_LIMIT, Math.trunc(candidate));
}

/**
 * Deep-clones an unknown `NomBlockMember`.
 * @param {NomBlockMember} member Source member.
 * @returns {NomBlockMember}
 */
function cloneMember(member) {
    if (member.kind === "field") {
        return {
            arguments: Array.isArray(member.arguments)
                ? member.arguments.map((arg) => ({ kind: arg.kind, value: arg.value }))
                : [],
            kind: "field",
            name: member.name,
        };
    }
    return {
        ...member,
        children: Array.isArray(member.children) ? member.children.map(cloneMember) : [],
        kind: "sub_block",
    };
}

/**
 * Parses a raw filter string value into a typed `QueryValue` scalar (`bool`, `int`, `float`, or `string`).
 * @param {string} raw Raw operand string.
 * @returns {QueryValue}
 */
function coerceFilterScalar(raw) {
    const trimmed = raw.trim();
    if (trimmed === "true") {
        return true;
    }
    if (trimmed === "false") {
        return false;
    }
    if (/^-?(0|[1-9]\d*)$/.test(trimmed)) {
        const parsedInt = Number(trimmed);
        if (Number.isSafeInteger(parsedInt)) {
            return parsedInt;
        }
    }
    if (/^-?(0|[1-9]\d*)\.\d+$/.test(trimmed)) {
        const parsedFloat = Number(trimmed);
        if (Number.isFinite(parsedFloat)) {
            return parsedFloat;
        }
    }
    return raw;
}

/**
 * Collects deduplicated Top-Level Block field projections from `columns`.
 * @param {Array<QueryTableColumn>} columns Effective table columns.
 * @returns {Array<BlockFieldProjection>}
 */
function collectBlockProjectedFields(columns) {
    /** @type {Map<string, Array<string>>} */
    const grouped = new Map();
    for (const column of columns) {
        if (column.blockDirective === null || !DIRECTIVE_IDENT_PATTERN.test(column.field)) {
            continue;
        }
        let fieldList = grouped.get(column.blockDirective);
        if (!fieldList) {
            fieldList = [];
            grouped.set(column.blockDirective, fieldList);
        }
        if (!fieldList.includes(column.field)) {
            fieldList.push(column.field);
        }
    }
    return [...grouped.keys()]
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        .map((blockDirective) => ({
            blockDirective,
            fields: grouped.get(blockDirective) ?? [],
        }));
}

/**
 * Collects deduplicated direct entity or block field names from `columns`.
 * @param {Array<QueryTableColumn>} columns Effective table columns.
 * @returns {Array<string>}
 */
function collectDirectProjectedFields(columns) {
    /** @type {Array<string>} */
    const projected = [];
    const seen = new Set();
    for (const column of columns) {
        if (
            column.blockDirective !== null ||
            BUILTIN_QUERY_FIELDS.has(column.field) ||
            !DIRECTIVE_IDENT_PATTERN.test(column.field) ||
            seen.has(column.field)
        ) {
            continue;
        }
        seen.add(column.field);
        projected.push(column.field);
    }
    return projected;
}

/**
 * Appends string argument values matching `fieldName` into `output`.
 * @param {Array<NomField>} fields Source field list.
 * @param {string} fieldName Target field name.
 * @param {Array<string>} output Output values.
 */
function collectFieldArguments(fields, fieldName, output) {
    for (const field of fields) {
        if (!field || field.name !== fieldName || !Array.isArray(field.arguments)) {
            continue;
        }
        for (const arg of field.arguments) {
            if (arg && typeof arg.value === "string") {
                output.push(arg.value);
            }
        }
    }
}

/**
 * Converts one `DeclarativeViewFilterSpec` into a Step 14 `QueryFilter`.
 * @param {DeclarativeViewFilterSpec} baseFilter Base declarative filter.
 * @param {"blocks" | "entities"} target Active target.
 * @returns {QueryFilter | null}
 */
function compileDeclarativeBaseFilter(baseFilter, target) {
    if (!baseFilter || typeof baseFilter.field !== "string" || !DIRECTIVE_IDENT_PATTERN.test(baseFilter.field)) {
        return null;
    }
    /** @type {QueryFilter} */
    const mapped = {
        caseSensitive: Boolean(baseFilter.caseSensitive),
        field: baseFilter.field,
        kind: "field",
        op: /** @type {FieldFilterOp} */ (baseFilter.op),
    };
    if (
        target === "entities" &&
        typeof baseFilter.blockDirective === "string" &&
        DIRECTIVE_IDENT_PATTERN.test(baseFilter.blockDirective)
    ) {
        mapped.blockDirective = baseFilter.blockDirective;
    }
    if (baseFilter.op === "in" && Array.isArray(baseFilter.values) && baseFilter.values.length > 0) {
        mapped.values = [...baseFilter.values];
    } else if (baseFilter.value !== null && baseFilter.value !== undefined) {
        mapped.value = baseFilter.value;
    }
    return mapped;
}

/**
 * Compiles `in`-list entries honoring quoted provenance and coercing unquoted items only when
 * every item shares a single scalar type category (`boolean`, `number`, or `string`).
 * @param {Array<{ kind: "bare" | "quoted", value: string }>} entries Normalized `in` entries.
 * @returns {Array<QueryValue>}
 */
function compileInFilterValues(entries) {
    if (entries.some((entry) => entry.kind === "quoted")) {
        return entries.map((entry) => entry.value);
    }
    const coerced = entries.map((entry) => coerceFilterScalar(entry.value));
    const firstCategory = getQueryValueCategory(coerced[0]);
    const isHomogeneous = coerced.every(
        (candidate) => getQueryValueCategory(candidate) === firstCategory
    );
    return isHomogeneous ? coerced : entries.map((entry) => entry.value);
}

/**
 * Converts one `where` clause into a Step 14 `QueryFilter::Field` (recording warnings on invalid specs).
 * @param {QueryTableFilter} filter Clause to compile.
 * @param {"blocks" | "entities"} target Active query target.
 * @param {Array<string>} warnings Non-fatal diagnostic warnings array.
 * @returns {QueryFilter | null}
 */
function compileWhereFilter(filter, target, warnings) {
    const parsed = parseFieldReference(filter.fieldRef);
    if (!DIRECTIVE_IDENT_PATTERN.test(parsed.field)) {
        warnings.push(`Ignored invalid filter field "${filter.fieldRef}".`);
        return null;
    }
    if (parsed.blockDirective !== null && target !== "entities") {
        warnings.push(`Block-scoped filter "${filter.fieldRef}" requires target "entities".`);
        return null;
    }
    /** @type {QueryFilter} */
    const mapped = {
        field: parsed.field,
        kind: "field",
        op: filter.op,
    };
    if (parsed.blockDirective !== null) {
        mapped.blockDirective = parsed.blockDirective;
    }
    if (filter.op === "exists" || filter.op === "missing") {
        return mapped;
    }
    if (filter.op === "in") {
        /** @type {Array<{ kind: "bare" | "quoted", value: string }>} */
        const entries = [];
        for (let index = 0; index < filter.values.length; index += 1) {
            const rawItem = filter.values[index];
            const kind = filter.valueKinds?.[index] === "quoted" ? "quoted" : "bare";
            const normalizedItem = kind === "quoted" ? rawItem : rawItem.trim();
            if (normalizedItem.trim().length === 0) {
                continue;
            }
            entries.push({ kind, value: normalizedItem });
        }
        if (entries.length === 0) {
            warnings.push(`Filter "${filter.fieldRef} in" requires at least one value.`);
            return null;
        }
        mapped.values = compileInFilterValues(entries);
        return mapped;
    }
    const rawScalar = filter.values[0] ?? "";
    if (filter.op === "contains") {
        if (rawScalar.length === 0) {
            warnings.push(`Filter "${filter.fieldRef} contains" requires a non-empty string.`);
            return null;
        }
        mapped.value = rawScalar;
        return mapped;
    }
    const scalarKind = filter.valueKinds?.[0] === "quoted" ? "quoted" : "bare";
    mapped.value = scalarKind === "quoted" ? rawScalar : coerceFilterScalar(rawScalar);
    return mapped;
}

/**
 * Extracts a built-in metadata field directly from a hit.
 * @param {QueryResultItem} hit Query hit item.
 * @param {string} fieldName Candidate built-in key.
 * @returns {{ firstValue: string | null, rawValues: Array<string>, text: string } | null}
 */
function extractBuiltinField(hit, fieldName) {
    if (!BUILTIN_QUERY_FIELDS.has(fieldName)) {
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
    return { firstValue: text, rawValues: [text], text };
}

/**
 * Normalizes collected raw scalar values into the standard extraction result object.
 * @param {Array<string>} values Collected argument strings.
 * @returns {{ firstValue: string | null, rawValues: Array<string>, text: string }}
 */
function formatExtractedValues(values) {
    if (values.length === 0) {
        return { firstValue: null, rawValues: [], text: "" };
    }
    return {
        firstValue: values[0],
        rawValues: values,
        text: values.join(", "),
    };
}

/**
 * Classifies one compiled `QueryValue` scalar into its `stratomicon-core` homogeneity category.
 * @param {QueryValue} value Candidate scalar value.
 * @returns {"boolean" | "number" | "string"}
 */
function getQueryValueCategory(value) {
    if (typeof value === "boolean") {
        return "boolean";
    }
    if (typeof value === "number") {
        return "number";
    }
    return "string";
}

/**
 * Constructs one normalized `QueryTableColumn`.
 * @param {string} fieldRef Field reference (`title` or `properties.typ`).
 * @param {string} label Display column header label.
 * @param {TableAlignment} align Column horizontal alignment.
 * @param {QueryColumnRenderer} renderer Cell renderer.
 * @returns {QueryTableColumn}
 */
function makeQueryColumn(fieldRef, label, align, renderer) {
    const parsed = parseFieldReference(fieldRef);
    const sortable =
        parsed.blockDirective !== null ||
        !BUILTIN_QUERY_FIELDS.has(parsed.field) ||
        SORTABLE_BUILTIN_MAP.has(parsed.field);
    return {
        align: normalizeAlignment(align),
        blockDirective: parsed.blockDirective,
        field: parsed.field,
        fieldRef: parsed.fieldRef,
        label,
        renderer,
        sortable,
    };
}

/**
 * Strips leading/trailing slashes from a vault folder prefix.
 * @param {string} rawPrefix Raw folder prefix string.
 * @returns {string}
 */
function normalizeFolderPrefix(rawPrefix) {
    return String(rawPrefix ?? "")
        .trim()
        .replace(/^\/+|\/+$/g, "");
}

/**
 * Resolves effective display columns preferring explicit block columns, then `view_ref` columns,
 * then clean fallback (`Title`, `Modified`).
 * @param {QueryTableSpec} spec Block query spec.
 * @param {DeclarativeViewSpec | null} baseView Optional referenced declarative view.
 * @returns {Array<QueryTableColumn>}
 */
function resolveEffectiveColumns(spec, baseView) {
    if (spec.columns.length > 0) {
        return spec.columns;
    }
    if (Array.isArray(baseView?.columns) && baseView.columns.length > 0) {
        return baseView.columns.map((column) => {
            const fieldRef = column.blockDirective
                ? `${column.blockDirective}.${column.field}`
                : column.field;
            const align = column.renderer === "number" || column.renderer === "date" ? "right" : "left";
            const renderer =
                column.field === "title" && column.renderer === "text"
                    ? "link"
                    : /** @type {QueryColumnRenderer} */ (column.renderer || "inline");
            return {
                ...makeQueryColumn(fieldRef, column.label, align, renderer),
                sortable: column.sortable !== false,
            };
        });
    }
    return [
        makeQueryColumn("title", "Title", "left", "link"),
        makeQueryColumn("modified", "Modified", "right", "date"),
    ];
}

/**
 * Resolves effective sort clauses preferring interactive override, then block `sort`, then `view_ref` sort.
 * @param {QueryTableSpec} spec Block query spec.
 * @param {DeclarativeViewSpec | null} baseView Optional referenced view.
 * @param {"blocks" | "entities"} target Active target.
 * @param {QuerySort | null} activeSort Interactive user header sort override.
 * @returns {Array<QuerySort>}
 */
function resolveEffectiveSort(spec, baseView, target, activeSort) {
    if (activeSort !== null) {
        return [{ ...activeSort }];
    }
    if (spec.sorts.length > 0) {
        /** @type {Array<QuerySort>} */
        const compiled = [];
        for (const sortItem of spec.sorts) {
            const columnLike = makeQueryColumn(sortItem.fieldRef, sortItem.fieldRef, "left", "text");
            const clause = resolveQueryColumnSort(columnLike, sortItem.direction, target);
            if (clause !== null) {
                compiled.push(clause);
            }
        }
        return compiled;
    }
    if (Array.isArray(baseView?.source?.sorts) && baseView.source.sorts.length > 0) {
        return baseView.source.sorts.map((sortSpec) => {
            /** @type {QuerySort} */
            const mapped = {
                by: /** @type {QuerySortBy} */ (sortSpec.by),
                direction: sortSpec.direction === "desc" ? "desc" : "asc",
            };
            if (typeof sortSpec.field === "string" && sortSpec.field.length > 0) {
                mapped.field = sortSpec.field;
            }
            if (
                target === "entities" &&
                typeof sortSpec.blockDirective === "string" &&
                sortSpec.blockDirective.length > 0
            ) {
                mapped.blockDirective = sortSpec.blockDirective;
            }
            return mapped;
        });
    }
    return [];
}

/**
 * Resolves `"self"` / `"$self"` to `selfEntityId` or validates a 10-character Base62 entity ID.
 * @param {string} rawTarget Raw `links_to` / `linked_from` argument.
 * @param {string | null} selfEntityId Enclosing entity ID.
 * @returns {string | null}
 */
function resolveEntityLinkTarget(rawTarget, selfEntityId) {
    const trimmed = String(rawTarget ?? "").trim();
    if (trimmed.length === 0) {
        return null;
    }
    const lower = trimmed.toLowerCase();
    if (lower === "self" || lower === "$self") {
        return typeof selfEntityId === "string" && BASE62_ENTITY_ID_PATTERN.test(selfEntityId)
            ? selfEntityId
            : null;
    }
    return BASE62_ENTITY_ID_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Encodes a filter value string as a `bare` literal when boolean/numeric or `quoted` otherwise.
 * @param {string} raw Raw filter value text.
 * @returns {NomArgToken}
 */
function toFilterValueToken(raw) {
    const trimmed = raw.trim();
    if (
        trimmed === "true" ||
        trimmed === "false" ||
        /^-?(0|[1-9]\d*)(\.\d+)?$/.test(trimmed)
    ) {
        return { kind: "bare", value: trimmed };
    }
    return { kind: "quoted", value: raw };
}

/**
 * Encodes an identifier/field reference as `bare` when safe ASCII bare-word or `quoted` otherwise.
 * @param {string} raw Token string.
 * @returns {NomArgToken}
 */
function toScalarToken(raw) {
    return BARE_WORD_PATTERN.test(raw)
        ? { kind: "bare", value: raw }
        : { kind: "quoted", value: raw };
}
