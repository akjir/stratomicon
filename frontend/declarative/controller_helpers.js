// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure and safe-DOM helpers supporting the declarative `.nom` view lifecycle controller:
 * toolbar construction, index-degraded banners, quick-filter indexing, template instantiation,
 * Base62 ID generation, and sort/error classification.
 */

import { STRATOMICON_UI } from "../stratomicon-ui/index.js";
import {
    extractViewHitFieldValue,
    isValidBase62EntityId,
    resolveColumnSortClause,
} from "./query.js";

const BARE_FIELD_VALUE_PATTERN = /^[A-Za-z0-9_.-]+$/;
const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BUILTIN_WEEKDAYS = Object.freeze([
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
]);
const DECLARATIVE_TEMPLATE_METADATA_FIELDS = new Set([
    "default_folder",
    "description",
    "target_entity",
    "template_spec",
    "title_pattern",
]);
const FALLBACK_ID_PRIME_STEP = 1_000_003;
const FALLBACK_ID_STATE = { counter: 0 };
const GENERATED_BLOCK_ID_LEN = 6;
const MAX_DATE_OFFSET_DAYS = 3650;
const MAX_DECLARATIVE_EXPANDED_BYTES = 65_530;
const MAX_DECLARATIVE_FOLDER_SCALARS = 256;
const MAX_DECLARATIVE_TAG_COUNT = 64;
const MAX_DECLARATIVE_TAG_SCALARS = 64;
const MILLISECONDS_PER_DAY = 86_400_000;
const WINDOWS_RESERVED_FOLDER_NAMES = new Set([
    "AUX",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "CON",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "NUL",
    "PRN",
]);

/**
 * Builds a `CreateEntityRequest` from a declarative `create_entity` action (template or directive).
 * @param {StratomiconTransport | Record<string, any>} transport Active backend transport.
 * @param {DeclarativeViewSpec} viewSpec Enclosing declarative view specification.
 * @param {DeclarativeViewActionSpec} action Allowlisted `create_entity` action spec.
 * @returns {Promise<CreateEntityRequest>}
 */
export async function buildCreateEntityPayload(transport, viewSpec, action) {
    const rawExplicitFolder = action.targetFolder ?? viewSpec.source?.pathPrefix ?? null;
    let targetFolder =
        typeof rawExplicitFolder === "string"
            ? rawExplicitFolder.trim().replace(/^\/+|\/+$/g, "")
            : "";
    const baseTitle = sanitizeDefaultEntityTitle(action.label || "Untitled");
    const uniqueSuffix = generateRandomBase62(GENERATED_BLOCK_ID_LEN);
    const title = `${baseTitle} ${uniqueSuffix}`;

    const templateDetail = await resolveActionTemplateDetail(transport, action.template ?? null);
    if (templateDetail !== null) {
        const now = new Date();
        if (targetFolder.length === 0) {
            const rawDefaultFolder = getTemplateDirectFieldString(
                templateDetail.file?.entity?.fields,
                "default_folder"
            );
            if (rawDefaultFolder.length > 0) {
                const expandedFolder = expandDeclarativePlaceholderString(rawDefaultFolder, {
                    folder: "",
                    now,
                    templateTitle: templateDetail.title || templateDetail.file.entity.id,
                    title,
                });
                targetFolder = sanitizeSafeRelativeFolder(expandedFolder);
            }
        }
        const relativePath =
            targetFolder.length > 0 ? `${targetFolder}/${title}.nom` : `${title}.nom`;
        return instantiateDeclarativeTemplate(
            templateDetail,
            viewSpec,
            action,
            title,
            relativePath,
            targetFolder,
            now
        );
    }

    const relativePath = targetFolder.length > 0 ? `${targetFolder}/${title}.nom` : `${title}.nom`;
    const directive = action.entityType ?? viewSpec.source?.entityType ?? "document";
    return {
        blocks: [],
        directive,
        fields: [],
        relativePath,
        title,
    };
}

/**
 * Builds the `index_degraded` (`503`) warning banner using `STRATOMICON_UI.components.createBanner`.
 * @param {Document} documentObject DOM document factory.
 * @param {() => void} onRetry Retry callback.
 * @returns {HTMLElement}
 */
export function buildIndexDegradedBanner(documentObject, onRetry) {
    const retryButton = STRATOMICON_UI.components.createButton(documentObject, {
        label: "Retry",
        onClick: onRetry,
        size: "xs",
        variant: "ghost",
    });
    const banner = STRATOMICON_UI.components.createBanner(documentObject, {
        actions: [retryButton],
        className: "dview-index-degraded-banner",
        message:
            "The local SQLite index is currently degraded or rebuilding. Retry once index repair finishes.",
        title: "Index degraded",
        tone: "warn",
    });
    banner.setAttribute("data-error-code", "index_degraded");
    return banner;
}

/**
 * Pre-indexes lowercase quick-filter search text per query hit when `lastResult` updates.
 * @param {QueryResult | null | undefined} result Latest query result snapshot.
 * @param {DeclarativeViewSpec} viewSpec View specification.
 * @returns {Array<{ item: QueryResultItem, searchText: string }>}
 */
export function buildQuickFilterIndex(result, viewSpec) {
    const items = Array.isArray(result?.items) ? result.items : [];
    const columns = Array.isArray(viewSpec.columns) ? viewSpec.columns : [];
    return items.map((item) => {
        const parts = [extractViewHitFieldValue(item, "title").text];
        for (const column of columns) {
            const blockDirective = column.blockDirective ?? null;
            if (blockDirective !== null || column.field !== "title") {
                parts.push(extractViewHitFieldValue(item, column.field, blockDirective).text);
            }
        }
        return {
            item,
            searchText: parts.join("\0").toLowerCase(),
        };
    });
}

/**
 * Builds the top declarative view toolbar with title, count badge, quick filter, create, and refresh actions.
 * @param {{ countBadge: HTMLElement, createActions: Array<DeclarativeViewActionSpec>, documentObject: Document, hasWindowShell?: boolean, initialFilterText?: string, onCreateAction: (action: DeclarativeViewActionSpec) => void, onFilterInput: (value: string) => void, onRefresh: () => void, viewSpec: DeclarativeViewSpec }} spec Toolbar builder inputs.
 * @returns {HTMLElement}
 */
export function buildViewToolbar(spec) {
    const {
        countBadge,
        createActions,
        documentObject,
        hasWindowShell = false,
        initialFilterText = "",
        onCreateAction,
        onFilterInput,
        onRefresh,
        viewSpec,
    } = spec;

    /** @type {Array<HTMLElement> | null} */
    let leftControls = null;
    if (!hasWindowShell) {
        const titleWrap = documentObject.createElement("div");
        titleWrap.className = "dview-title-group";
        const heading = documentObject.createElement("h2");
        heading.className = "dview-title";
        heading.textContent = viewSpec.title;
        titleWrap.append(heading, countBadge);

        if (typeof viewSpec.description === "string" && viewSpec.description.trim().length > 0) {
            const subtitle = documentObject.createElement("p");
            subtitle.className = "dview-description";
            subtitle.textContent = viewSpec.description;
            titleWrap.appendChild(subtitle);
        }
        leftControls = [titleWrap];
    }

    /** @type {UiInputOptions & { size?: "md" | "sm" }} */
    const filterInputOptions = {
        ariaLabel: `Filter ${viewSpec.title}`,
        className: "dview-filter-input",
        onInput: (value) => {
            onFilterInput(value ?? "");
        },
        placeholder: "Filter items...",
        size: "sm",
        type: "search",
        value: initialFilterText,
    };
    const filterInput = STRATOMICON_UI.components.createInput(documentObject, filterInputOptions);
    filterInput.dataset.nomPlainInput = "true";

    /** @type {Array<HTMLElement>} */
    const endControls = [filterInput];
    for (const action of createActions) {
        const createButton = STRATOMICON_UI.components.createButton(documentObject, {
            label: action.label,
            onClick: () => onCreateAction(action),
            size: "xs",
            variant: "primary",
        });
        createButton.setAttribute("data-action", "dview-create-entity");
        endControls.push(createButton);
    }

    const refreshButton = STRATOMICON_UI.components.createButton(documentObject, {
        label: "Refresh",
        onClick: onRefresh,
        size: "xs",
        variant: "ghost",
    });
    refreshButton.setAttribute("data-action", "dview-refresh");
    endControls.push(refreshButton);

    return STRATOMICON_UI.components.createToolbar(documentObject, {
        className: "dview-toolbar",
        left: leftControls,
        right: endControls,
    });
}

/**
 * Filters currently loaded items using pre-indexed lowercase search text.
 * @param {Array<QueryResultItem>} allItems Full current-page item list.
 * @param {Array<{ item: QueryResultItem, searchText: string }>} indexedItems Pre-indexed search entries.
 * @param {string} queryText User quick-filter text.
 * @returns {Array<QueryResultItem>}
 */
export function filterIndexedItems(allItems, indexedItems, queryText) {
    const needle = String(queryText ?? "").trim().toLowerCase();
    if (needle.length === 0) {
        return allItems;
    }
    /** @type {Array<QueryResultItem>} */
    const matched = [];
    for (const entry of indexedItems) {
        if (entry.searchText.includes(needle)) {
            matched.push(entry.item);
        }
    }
    return matched;
}

/**
 * Extracts a safe Sentence-case error string from any thrown value.
 * @param {unknown} error Caught error object.
 * @param {string} fallback Default message.
 * @returns {string}
 */
export function formatErrorMessage(error, fallback) {
    if (error instanceof Error && error.message.trim().length > 0) {
        return error.message.trim();
    }
    if (error && typeof error === "object" && typeof /** @type {any} */ (error).message === "string") {
        const message = /** @type {any} */ (error).message.trim();
        if (message.length > 0) {
            return message;
        }
    }
    return fallback;
}

/**
 * Returns true when `target` is an interactive control nested inside `container`.
 * @param {EventTarget | null} target Event target node.
 * @param {HTMLElement} container Outer card or row element.
 * @returns {boolean}
 */
export function isInnerInteractiveNode(target, container) {
    let current = /** @type {Node | null} */ (target);
    while (current && current !== container) {
        const tag = /** @type {HTMLElement} */ (current).tagName;
        if (
            tag === "A" ||
            tag === "BUTTON" ||
            tag === "INPUT" ||
            tag === "SELECT" ||
            tag === "TEXTAREA"
        ) {
            return true;
        }
        current = current.parentNode;
    }
    return false;
}

/**
 * Returns true when `error` is an OCC `revision_conflict` (`409`) failure.
 * @param {unknown} error Caught error value.
 * @returns {boolean}
 */
export function isRevisionConflictError(error) {
    if (!error || typeof error !== "object") {
        return false;
    }
    const record = /** @type {Record<string, unknown>} */ (error);
    return record.code === "revision_conflict" || record.status === 409;
}

/**
 * Returns true when `sortClause` targets the same field/key as `column`.
 * @param {QuerySort} sortClause Active sort clause.
 * @param {DeclarativeViewColumnSpec} column Candidate column.
 * @returns {boolean}
 */
export function isSameSortColumn(sortClause, column) {
    const candidate = resolveColumnSortClause(column, sortClause.direction ?? "asc");
    if (candidate === null) {
        return false;
    }
    return (
        sortClause.by === candidate.by &&
        (candidate.by !== "field" ||
            (sortClause.field === candidate.field &&
                (sortClause.blockDirective ?? null) === (candidate.blockDirective ?? null)))
    );
}

/**
 * Persists a single custom entity field mutation using `patchEntityField`, `setEntityField`,
 * or an OCC `getEntity` + `saveEntity` fallback.
 * @param {StratomiconTransport | Record<string, any>} transport Active backend transport.
 * @param {EntityQueryHit} hit Target entity query hit.
 * @param {string} fieldName Target `.nom` field name.
 * @param {string} rawValue New field string value.
 * @param {() => boolean} isAborted Returns true when view disposed or vault epoch changed.
 * @returns {Promise<boolean>}
 */
export async function mutateEntityFieldWithFallback(transport, hit, fieldName, rawValue, isAborted) {
    const tokenKind = BARE_FIELD_VALUE_PATTERN.test(rawValue) ? "bare" : "quoted";
    const fieldPayload = {
        entityId: hit.id,
        expectedRevision: hit.revision,
        field: fieldName,
        value: [{ kind: tokenKind, value: rawValue }],
    };
    const transportRecord = /** @type {Record<string, any>} */ (transport);
    if (typeof transportRecord?.patchEntityField === "function") {
        await transportRecord.patchEntityField(fieldPayload);
        return true;
    }
    if (typeof transportRecord?.setEntityField === "function") {
        await transportRecord.setEntityField(fieldPayload);
        return true;
    }
    if (
        typeof transportRecord?.getEntity !== "function" ||
        typeof transportRecord?.saveEntity !== "function"
    ) {
        return false;
    }
    const detail = await transportRecord.getEntity(hit.id);
    if (isAborted() || !detail?.file) {
        return false;
    }
    if (hit.revision && detail.revision && detail.revision !== hit.revision) {
        const conflictError = /** @type {Error & { code?: string, status?: number }} */ (
            new Error("Revision conflict detected while updating field.")
        );
        conflictError.code = "revision_conflict";
        conflictError.status = 409;
        throw conflictError;
    }
    const sourceFile = detail.file;
    const nextFields = replaceOrAppendEntityField(
        sourceFile.entity?.fields,
        fieldName,
        tokenKind,
        rawValue
    );
    const updatedFile = {
        ...sourceFile,
        entity: {
            ...sourceFile.entity,
            fields: nextFields,
        },
    };
    await transportRecord.saveEntity(updatedFile, hit.revision ?? detail.revision);
    return true;
}

/**
 * Resolves the initial active `QuerySort` from `viewSpec.source.sorts[0]`.
 * @param {DeclarativeViewSpec} viewSpec Declarative view specification.
 * @returns {QuerySort | null}
 */
export function resolveInitialSortClause(viewSpec) {
    const first = Array.isArray(viewSpec?.source?.sorts) ? viewSpec.source.sorts[0] ?? null : null;
    if (!first) {
        return null;
    }
    /** @type {QuerySort} */
    const clause = {
        by: /** @type {QuerySortBy} */ (first.by),
        direction: first.direction === "desc" ? "desc" : "asc",
    };
    if (typeof first.field === "string" && first.field.length > 0) {
        clause.field = first.field;
    }
    if (typeof first.blockDirective === "string" && first.blockDirective.length > 0) {
        clause.blockDirective = first.blockDirective;
    }
    return clause;
}

/**
 * Clones and validates an optional externally provided `QuerySort` state object.
 * @param {unknown} rawSort Candidate sort descriptor.
 * @returns {QuerySort | null}
 */
export function sanitizePersistedSortClause(rawSort) {
    if (!rawSort || typeof rawSort !== "object") {
        return null;
    }
    const candidate = /** @type {Record<string, unknown>} */ (rawSort);
    if (typeof candidate.by !== "string" || candidate.by.trim().length === 0) {
        return null;
    }
    /** @type {QuerySort} */
    const normalized = {
        by: /** @type {QuerySortBy} */ (candidate.by.trim()),
        direction: candidate.direction === "desc" ? "desc" : "asc",
    };
    if (typeof candidate.field === "string" && candidate.field.length > 0) {
        normalized.field = candidate.field;
    }
    if (typeof candidate.blockDirective === "string" && candidate.blockDirective.length > 0) {
        normalized.blockDirective = candidate.blockDirective;
    }
    return normalized;
}

/**
 * Allocates a unique Base62 block ID not yet present in `usedIds`.
 * @param {Set<string>} usedIds Already allocated IDs within the entity.
 * @returns {string}
 */
function allocateUniqueBlockId(usedIds) {
    let freshId = generateRandomBase62(GENERATED_BLOCK_ID_LEN);
    while (usedIds.has(freshId)) {
        freshId = generateRandomBase62(GENERATED_BLOCK_ID_LEN);
    }
    usedIds.add(freshId);
    return freshId;
}

/**
 * Deep-clones a `.nom` block while assigning unique fresh Base62 IDs across top-level and nested
 * sub-blocks, clearing stale timestamps, and expanding `STRAT-DOC-008` placeholders on non-code
 * `QuotedString` arguments.
 * @param {NomBlock} block Source template block.
 * @param {Set<string>} usedIds Shared set of already allocated block IDs.
 * @param {{ folder: string, now: Date, templateTitle: string, title: string }} placeholderContext Expansion context.
 * @returns {NomBlock}
 */
function cloneBlockWithFreshId(block, usedIds, placeholderContext) {
    const freshId = allocateUniqueBlockId(usedIds);
    const isCodeBlock = block.directive === "code";
    return {
        children: (block.children ?? []).map((member) => {
            if (member.kind === "field") {
                const skipExpand = isCodeBlock && member.name === "body";
                return {
                    arguments: (member.arguments ?? []).map((argument) => ({
                        kind: argument.kind,
                        value:
                            !skipExpand &&
                            argument.kind === "quoted" &&
                            typeof argument.value === "string"
                                ? expandDeclarativePlaceholderString(
                                      argument.value,
                                      placeholderContext
                                  )
                                : argument.value,
                    })),
                    kind: "field",
                    name: member.name,
                };
            }
            return {
                ...cloneBlockWithFreshId(member, usedIds, placeholderContext),
                kind: "sub_block",
            };
        }),
        directive: block.directive,
        id: freshId,
        modified: null,
    };
}

/**
 * Generates a Base62 identifier using Web Crypto when available with a monotonic non-spinning fallback.
 * @param {number} length Character count.
 * @returns {string}
 */
function generateRandomBase62(length) {
    const cryptoApi = globalThis.crypto;
    let output = "";
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint8Array(length);
        cryptoApi.getRandomValues(bytes);
        for (let index = 0; index < length; index += 1) {
            output += BASE62_ALPHABET[bytes[index] % BASE62_ALPHABET.length];
        }
        return output;
    }
    FALLBACK_ID_STATE.counter += 1;
    let value = Math.abs(Date.now() + FALLBACK_ID_STATE.counter * FALLBACK_ID_PRIME_STEP);
    for (let index = 0; index < length; index += 1) {
        const charIndex = (value + index * 17) % BASE62_ALPHABET.length;
        output += BASE62_ALPHABET[charIndex];
        value = Math.floor(value / BASE62_ALPHABET.length);
        if (value === 0) {
            value = FALLBACK_ID_STATE.counter + index + 1;
        }
    }
    return output;
}

/**
 * Clones a loaded template entity into a `CreateEntityRequest` with fresh block IDs, stripped
 * template-only metadata, `doc_spec` scaffolding for `document`, and `STRAT-DOC-008` placeholder expansion.
 * @param {EntityDetail} templateDetail Loaded template entity detail.
 * @param {DeclarativeViewSpec} viewSpec Enclosing view specification.
 * @param {DeclarativeViewActionSpec} action Create action spec.
 * @param {string} title New entity filename-stem title.
 * @param {string} relativePath Target vault-relative `.nom` path.
 * @param {string} folder Target vault-relative parent folder.
 * @param {Date} now Instantiation clock timestamp.
 * @returns {CreateEntityRequest}
 */
function instantiateDeclarativeTemplate(
    templateDetail,
    viewSpec,
    action,
    title,
    relativePath,
    folder,
    now
) {
    const templateEntity = templateDetail.file.entity;
    const templateTargetDirective = getTemplateDirectFieldString(
        templateEntity.fields,
        "target_entity"
    );
    const directive =
        action.entityType ??
        (templateTargetDirective.length > 0 ? templateTargetDirective : null) ??
        viewSpec.source?.entityType ??
        "document";
    const placeholderContext = {
        folder,
        now,
        templateTitle: templateDetail.title || templateEntity.id,
        title,
    };

    /** @type {Array<NomField>} */
    const fields = [];
    for (const field of templateEntity.fields ?? []) {
        if (!field || DECLARATIVE_TEMPLATE_METADATA_FIELDS.has(field.name)) {
            continue;
        }
        const expandedArgs = (field.arguments ?? []).map((argument) => ({
            kind: argument.kind,
            value:
                argument.kind === "quoted" && typeof argument.value === "string"
                    ? expandDeclarativePlaceholderString(argument.value, placeholderContext)
                    : argument.value,
        }));
        if (field.name === "tags") {
            const seenTags = new Set();
            /** @type {Array<{ kind: "quoted", value: string }>} */
            const cleanTags = [];
            for (const argument of expandedArgs) {
                if (cleanTags.length >= MAX_DECLARATIVE_TAG_COUNT) {
                    break;
                }
                const cleaned = stripDeclarativeControls(String(argument.value ?? ""), true).trim();
                if (
                    cleaned.length === 0 ||
                    Array.from(cleaned).length > MAX_DECLARATIVE_TAG_SCALARS ||
                    seenTags.has(cleaned)
                ) {
                    continue;
                }
                seenTags.add(cleaned);
                cleanTags.push({ kind: "quoted", value: cleaned });
            }
            if (cleanTags.length > 0) {
                fields.push({ arguments: cleanTags, name: "tags" });
            }
            continue;
        }
        fields.push({
            arguments: expandedArgs,
            name: field.name,
        });
    }
    if (directive === "document") {
        if (!fields.some((field) => field.name === "doc_spec")) {
            fields.unshift({
                arguments: [{ kind: "bare", value: "0.1.0" }],
                name: "doc_spec",
            });
        }
        if (!fields.some((field) => field.name === "template")) {
            fields.push({
                arguments: [{ kind: "bare", value: templateEntity.id }],
                name: "template",
            });
        }
    }

    const usedIds = new Set();
    const blocks = (templateEntity.blocks ?? []).map((block) =>
        cloneBlockWithFreshId(block, usedIds, placeholderContext)
    );

    return {
        blocks,
        directive,
        fields,
        relativePath,
        title,
    };
}

/**
 * Single-pass `O(N)` `STRAT-DOC-008` placeholder expander for declarative view template actions.
 * @param {string} source Raw template string.
 * @param {{ folder: string, now: Date, templateTitle: string, title: string }} context Expansion context.
 * @returns {string}
 */
function expandDeclarativePlaceholderString(source, context) {
    if (typeof source !== "string" || source.length === 0 || !source.includes("{{")) {
        return source;
    }
    let output = "";
    let cursor = 0;
    while (cursor < source.length) {
        const nextOpen = source.indexOf("{{", cursor);
        if (nextOpen === -1) {
            output += source.slice(cursor);
            break;
        }
        if (nextOpen > cursor && source[nextOpen - 1] === "\\") {
            const escapedClose = source.indexOf("}}", nextOpen + 2);
            const escapedNested = source.indexOf("{{", nextOpen + 2);
            if (escapedClose !== -1 && (escapedNested === -1 || escapedNested > escapedClose)) {
                output += source.slice(cursor, nextOpen - 1);
                output += source.slice(nextOpen, escapedClose + 2);
                cursor = escapedClose + 2;
                continue;
            }
        }
        output += source.slice(cursor, nextOpen);
        const closeIndex = source.indexOf("}}", nextOpen + 2);
        if (closeIndex === -1) {
            output += source.slice(nextOpen);
            break;
        }
        const nestedOpen = source.indexOf("{{", nextOpen + 2);
        if (nestedOpen !== -1 && nestedOpen < closeIndex) {
            output += source.slice(nextOpen, nestedOpen);
            cursor = nestedOpen;
            continue;
        }
        const expression = source.slice(nextOpen + 2, closeIndex);
        const replacement = resolveDeclarativePlaceholder(expression, context);
        output += replacement !== null ? replacement : source.slice(nextOpen, closeIndex + 2);
        cursor = closeIndex + 2;
    }
    const sanitized = stripDeclarativeControls(output, false);
    if (computeDeclarativeUtf8Bytes(sanitized) > MAX_DECLARATIVE_EXPANDED_BYTES) {
        throw new Error("Expanded template value exceeds the maximum NOM string size.");
    }
    return sanitized;
}

/**
 * Reads a direct string field value from a template entity's field list.
 * @param {Array<NomField> | null | undefined} fields Direct entity fields.
 * @param {string} fieldName Target field name.
 * @returns {string}
 */
function getTemplateDirectFieldString(fields, fieldName) {
    const found = (Array.isArray(fields) ? fields : []).find((field) => field?.name === fieldName);
    const value = found?.arguments?.[0]?.value;
    return typeof value === "string" ? value.trim() : "";
}

/**
 * Evaluates one inner `{{expression}}` for declarative template instantiation (returns `null` if unknown).
 * @param {string} expression Inner placeholder name.
 * @param {{ folder: string, now: Date, templateTitle: string, title: string }} context Expansion context.
 * @returns {string | null}
 */
function resolveDeclarativePlaceholder(expression, context) {
    const now = context.now;
    const pad2 = (value) => String(value).padStart(2, "0");
    const pad4 = (value) => String(value).padStart(4, "0");
    const formatDate = (date) =>
        `${pad4(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

    if (expression === "cursor") {
        return "";
    }
    if (expression === "title") {
        return context.title;
    }
    if (expression === "date") {
        return formatDate(now);
    }
    if (expression === "time") {
        return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    }
    if (expression === "datetime") {
        return `${formatDate(now)} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    }
    if (expression === "utc") {
        return `${pad4(now.getUTCFullYear())}-${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}:${pad2(now.getUTCMinutes())}:${pad2(now.getUTCSeconds())}Z`;
    }
    if (expression === "year") {
        return pad4(now.getFullYear());
    }
    if (expression === "month") {
        return pad2(now.getMonth() + 1);
    }
    if (expression === "day") {
        return pad2(now.getDate());
    }
    if (expression === "weekday") {
        return BUILTIN_WEEKDAYS[now.getDay()];
    }
    if (expression === "week") {
        const utcDate = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
        const isoDay = utcDate.getUTCDay() || 7;
        utcDate.setUTCDate(utcDate.getUTCDate() + 4 - isoDay);
        const yearStart = new Date(Date.UTC(utcDate.getUTCFullYear(), 0, 1));
        const weekNum = Math.ceil(
            (Math.floor((utcDate.getTime() - yearStart.getTime()) / MILLISECONDS_PER_DAY) + 1) / 7
        );
        return `${pad4(utcDate.getUTCFullYear())}-W${pad2(weekNum)}`;
    }
    if (expression === "folder") {
        return context.folder;
    }
    if (expression === "template") {
        return context.templateTitle;
    }
    if (expression.startsWith("date") && expression.endsWith("d") && expression.length >= 7) {
        const sign = expression[4];
        const digits = expression.slice(5, -1);
        if ((sign === "+" || sign === "-") && isAsciiDigits(digits, 4)) {
            const days = Number.parseInt(digits, 10);
            if (Number.isSafeInteger(days) && days >= 1 && days <= MAX_DATE_OFFSET_DAYS) {
                const shifted = new Date(
                    now.getFullYear(),
                    now.getMonth(),
                    now.getDate() + (sign === "-" ? -days : days)
                );
                return formatDate(shifted);
            }
        }
    }
    if (expression.startsWith("prompt:")) {
        const rest = expression.slice("prompt:".length);
        const pipeIndex = rest.indexOf("|");
        const label = (pipeIndex === -1 ? rest : rest.slice(0, pipeIndex)).trim();
        if (label.length > 0 && Array.from(label).length <= 64) {
            return pipeIndex === -1 ? "" : rest.slice(pipeIndex + 1);
        }
    }
    return null;
}

/**
 * Validates and normalizes an expanded vault-relative folder path for declarative template creation.
 * @param {string} rawFolder Candidate folder string.
 * @returns {string}
 */
function sanitizeSafeRelativeFolder(rawFolder) {
    const trimmed = String(rawFolder ?? "")
        .trim()
        .replaceAll("\\", "/")
        .replace(/^\/+|\/+$/g, "");
    if (
        trimmed.length === 0 ||
        Array.from(trimmed).length > MAX_DECLARATIVE_FOLDER_SCALARS ||
        stripDeclarativeControls(trimmed, true) !== trimmed
    ) {
        return "";
    }
    const cleanSegments = [];
    for (const rawSegment of trimmed.split("/")) {
        const segment = rawSegment.trim();
        const dotIndex = segment.indexOf(".");
        const baseName = (dotIndex === -1 ? segment : segment.slice(0, dotIndex))
            .trimEnd()
            .toUpperCase();
        if (
            segment.length === 0 ||
            segment === "." ||
            segment === ".." ||
            segment.startsWith(".") ||
            segment.endsWith(".") ||
            WINDOWS_RESERVED_FOLDER_NAMES.has(baseName) ||
            /[<>:"/\\|?*]/.test(segment)
        ) {
            return "";
        }
        cleanSegments.push(segment);
    }
    return cleanSegments.join("/");
}

/**
 * Computes UTF-8 byte length of `text` without allocations.
 * @param {string} text Candidate string.
 * @returns {number}
 */
function computeDeclarativeUtf8Bytes(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const codePoint = text.codePointAt(index);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint <= 0x7f) {
            bytes += 1;
        } else if (codePoint <= 0x7ff) {
            bytes += 2;
        } else if (codePoint <= 0xffff) {
            bytes += 3;
        } else {
            bytes += 4;
            index += 1;
        }
    }
    return bytes;
}

/**
 * Returns true when `text` consists of `1..=maxLength` ASCII digits.
 * @param {string} text Candidate digit string.
 * @param {number} maxLength Maximum allowed digit count.
 * @returns {boolean}
 */
function isAsciiDigits(text, maxLength) {
    if (text.length === 0 || text.length > maxLength) {
        return false;
    }
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code < 0x30 || code > 0x39) {
            return false;
        }
    }
    return true;
}

/**
 * Strips disallowed Layer-1 control, BOM, and BiDi override characters from declarative template output.
 * @param {string} text Candidate string.
 * @param {boolean} singleLine When true, strips `\t` and `\n` as well.
 * @returns {string}
 */
function stripDeclarativeControls(text, singleLine) {
    let output = "";
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        const isAllowedWhitespace = !singleLine && (code === 0x09 || code === 0x0a);
        const isBidi =
            code === 0x061c ||
            code === 0x200e ||
            code === 0x200f ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069);
        if (
            (!isAllowedWhitespace && code < 0x20) ||
            code === 0x7f ||
            (code >= 0x80 && code <= 0x9f) ||
            code === 0xfeff ||
            isBidi
        ) {
            continue;
        }
        output += text[index];
    }
    return output;
}

function replaceOrAppendEntityField(rawFields, fieldName, tokenKind, rawValue) {
    const nextArg = { kind: tokenKind, value: rawValue };
    /** @type {Array<NomField>} */
    const clonedFields = [];
    let replaced = false;
    for (const field of Array.isArray(rawFields) ? rawFields : []) {
        if (!field || typeof field.name !== "string") {
            continue;
        }
        if (field.name === fieldName) {
            if (!replaced) {
                clonedFields.push({ arguments: [nextArg], name: fieldName });
                replaced = true;
            }
            continue;
        }
        clonedFields.push({
            arguments: (field.arguments ?? []).map((arg) => ({ kind: arg.kind, value: arg.value })),
            name: field.name,
        });
    }
    if (!replaced) {
        clonedFields.push({ arguments: [nextArg], name: fieldName });
    }
    return clonedFields;
}

/**
 * Resolves a declared template reference (10-char Base62 ID or vault-relative `.nom` path).
 * @param {StratomiconTransport | Record<string, any>} transport Active transport adapter.
 * @param {string | null} templateRef Optional template ID or vault-relative path.
 * @returns {Promise<EntityDetail | null>}
 */
async function resolveActionTemplateDetail(transport, templateRef) {
    if (
        typeof templateRef !== "string" ||
        templateRef.trim().length === 0 ||
        typeof transport?.getEntity !== "function"
    ) {
        return null;
    }
    const trimmed = templateRef.trim();
    if (isValidBase62EntityId(trimmed)) {
        return transport.getEntity(trimmed);
    }
    if (typeof transport.listEntities === "function") {
        const candidates = await transport.listEntities({ directive: "template" });
        const matched = (Array.isArray(candidates) ? candidates : []).find(
            (entry) => entry?.relativePath === trimmed
        );
        if (matched && typeof matched.id === "string") {
            return transport.getEntity(matched.id);
        }
    }
    return null;
}

/**
 * Strips leading `New ` prefix and unsafe filename characters when generating a default title.
 * @param {string} rawLabel Action button label.
 * @returns {string}
 */
function sanitizeDefaultEntityTitle(rawLabel) {
    const stripped = rawLabel.replace(/^new\s+/i, "").replace(/[<>:"/\\|?*\u0000-\u001F]/g, "").trim();
    return stripped.length > 0 ? stripped : "Item";
}
