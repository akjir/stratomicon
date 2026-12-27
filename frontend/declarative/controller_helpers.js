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
const FALLBACK_ID_PRIME_STEP = 1_000_003;
const FALLBACK_ID_STATE = { counter: 0 };
const GENERATED_BLOCK_ID_LEN = 6;

/**
 * Builds a `CreateEntityRequest` from a declarative `create_entity` action (template or directive).
 * @param {StratomiconTransport | Record<string, any>} transport Active backend transport.
 * @param {DeclarativeViewSpec} viewSpec Enclosing declarative view specification.
 * @param {DeclarativeViewActionSpec} action Allowlisted `create_entity` action spec.
 * @returns {Promise<CreateEntityRequest>}
 */
export async function buildCreateEntityPayload(transport, viewSpec, action) {
    const rawTargetFolder = action.targetFolder ?? viewSpec.source?.pathPrefix ?? null;
    const targetFolder =
        typeof rawTargetFolder === "string"
            ? rawTargetFolder.trim().replace(/^\/+|\/+$/g, "")
            : "";
    const baseTitle = sanitizeDefaultEntityTitle(action.label || "Untitled");
    const uniqueSuffix = generateRandomBase62(GENERATED_BLOCK_ID_LEN);
    const title = `${baseTitle} ${uniqueSuffix}`;
    const relativePath = targetFolder.length > 0 ? `${targetFolder}/${title}.nom` : `${title}.nom`;

    const templateDetail = await resolveActionTemplateDetail(transport, action.template ?? null);
    if (templateDetail !== null) {
        return instantiateDeclarativeTemplate(templateDetail, viewSpec, action, title, relativePath);
    }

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

    const titleWrap = documentObject.createElement("div");
    titleWrap.className = "dview-title-group";
    if (!hasWindowShell) {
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
    }

    const filterInput = STRATOMICON_UI.components.createInput(documentObject, {
        ariaLabel: `Filter ${viewSpec.title}`,
        className: "dview-filter-input",
        onInput: (value) => {
            onFilterInput(value ?? "");
        },
        placeholder: "Filter items...",
        type: "search",
        value: initialFilterText,
    });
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
        left: hasWindowShell ? [] : [titleWrap],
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
 * sub-blocks and clearing stale timestamps.
 * @param {NomBlock} block Source template block.
 * @param {Set<string>} usedIds Shared set of already allocated block IDs.
 * @returns {NomBlock}
 */
function cloneBlockWithFreshId(block, usedIds) {
    const freshId = allocateUniqueBlockId(usedIds);
    return {
        children: (block.children ?? []).map((member) => {
            if (member.kind === "field") {
                return {
                    arguments: (member.arguments ?? []).map((argument) => ({
                        kind: argument.kind,
                        value: argument.value,
                    })),
                    kind: "field",
                    name: member.name,
                };
            }
            return {
                ...cloneBlockWithFreshId(member, usedIds),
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
 * Clones a loaded template entity into a `CreateEntityRequest` with fresh block IDs.
 * @param {EntityDetail} templateDetail Loaded template entity detail.
 * @param {DeclarativeViewSpec} viewSpec Enclosing view specification.
 * @param {DeclarativeViewActionSpec} action Create action spec.
 * @param {string} title New entity filename-stem title.
 * @param {string} relativePath Target vault-relative `.nom` path.
 * @returns {CreateEntityRequest}
 */
function instantiateDeclarativeTemplate(templateDetail, viewSpec, action, title, relativePath) {
    const templateEntity = templateDetail.file.entity;
    const templateTargetField = (templateEntity.fields ?? []).find(
        (field) => field?.name === "target_entity"
    );
    const templateTargetDirective = templateTargetField?.arguments?.[0]?.value ?? null;
    const directive =
        action.entityType ??
        (typeof templateTargetDirective === "string" && templateTargetDirective.length > 0
            ? templateTargetDirective
            : null) ??
        viewSpec.source?.entityType ??
        "document";

    /** @type {Array<NomField>} */
    const fields = [];
    for (const field of templateEntity.fields ?? []) {
        if (!field || field.name === "target_entity") {
            continue;
        }
        fields.push({
            arguments: (field.arguments ?? []).map((argument) => ({
                kind: argument.kind,
                value: argument.value,
            })),
            name: field.name,
        });
    }
    if (directive === "document" && !fields.some((field) => field.name === "template")) {
        fields.push({
            arguments: [{ kind: "bare", value: templateEntity.id }],
            name: "template",
        });
    }

    const usedIds = new Set();
    const blocks = (templateEntity.blocks ?? []).map((block) =>
        cloneBlockWithFreshId(block, usedIds)
    );

    return {
        blocks,
        directive,
        fields,
        relativePath,
        title,
    };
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
