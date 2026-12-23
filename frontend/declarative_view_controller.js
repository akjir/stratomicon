// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stateful lifecycle controller mounting a validated `DeclarativeViewSpec` into a container
 * backed by Step 14 `transport.queryVault(...)`, Step 12 OCC mutations, and debounced CoreEvent updates.
 */

import {
    renderBoardLayout,
    renderListLayout,
    renderPaginationBar,
    renderTableLayout,
} from "./declarative_view_layouts.js";
import {
    compileDeclarativeViewQuery,
    extractViewHitFieldValue,
    isCoreEventRelevantToView,
    isValidBase62EntityId,
    resolveColumnSortClause,
} from "./declarative_view_query.js";
import { isIndexDegradedError } from "./declarative_view_renderers.js";
import { STRATOMICON_UI } from "./stratomicon-ui/index.js";

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DEFAULT_REFRESH_DEBOUNCE_MS = 150;
const GENERATED_BLOCK_ID_LEN = 6;
const REACTIVE_EVENT_TOPICS = [
    "core:entity:created",
    "core:entity:deleted",
    "core:entity:moved",
    "core:entity:updated",
    "core:index:health_changed",
    "core:index:rebuilt",
    "core:resync",
];

/**
 * @typedef {{
 *   documentObject?: Document,
 *   getVaultEpoch?: () => number,
 *   globalObject?: StratomiconGlobalObject,
 *   onEvent?: (eventName: string, handler: (payload: any) => void) => () => void,
 *   onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void,
 *   onOpenEntity?: (entityId: string, blockId: string | null) => void,
 *   refreshDebounceMs?: number,
 *   transport: StratomiconTransport | Record<string, any>,
 * }} MountDeclarativeViewOptions
 */

/**
 * Mounts one validated zero-code declarative `.nom` view into `container` and returns a handle
 * with `dispose()`, `refresh()`, and `getState()`.
 * @param {HTMLElement} container Target viewport or mount container.
 * @param {DeclarativeViewSpec} viewSpec Validated declarative view specification.
 * @param {MountDeclarativeViewOptions} options Host transport, event bus, and action callbacks.
 * @returns {{ dispose: () => void, getState: () => Record<string, unknown>, refresh: () => Promise<void> }}
 */
export function mountDeclarativeView(container, viewSpec, options) {
    const documentObject = options.documentObject ?? container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const transport = options.transport;
    const refreshDebounceMs =
        Number.isFinite(options.refreshDebounceMs) && /** @type {number} */ (options.refreshDebounceMs) >= 0
            ? /** @type {number} */ (options.refreshDebounceMs)
            : DEFAULT_REFRESH_DEBOUNCE_MS;

    const initialSort = resolveInitialSortClause(viewSpec);
    const state = {
        activeSort: initialSort,
        conflictMessage: /** @type {string | null} */ (null),
        currentCursor: /** @type {string | null} */ (null),
        cursorHistory: /** @type {Array<string | null>} */ ([]),
        disposed: false,
        error: /** @type {unknown} */ (null),
        lastResult: /** @type {QueryResult | null} */ (null),
        loading: false,
        mutatingEntityIds: new Set(),
        quickFilterText: "",
        requestGeneration: 0,
    };

    /** @type {ReturnType<typeof setTimeout> | null} */
    let refreshTimer = null;
    /** @type {Array<() => void>} */
    const eventUnsubscribers = [];

    const root = documentObject.createElement("section");
    root.className = "dview-root";
    root.setAttribute("data-view-id", viewSpec.id);
    root.setAttribute("data-view-type", viewSpec.viewType);

    const headerHost = documentObject.createElement("div");
    headerHost.className = "dview-header-host";
    const noticeHost = documentObject.createElement("div");
    noticeHost.className = "dview-notice-host";
    const bodyHost = documentObject.createElement("div");
    bodyHost.className = "dview-body-host";
    const footerHost = documentObject.createElement("div");
    footerHost.className = "dview-footer-host";
    root.append(headerHost, noticeHost, bodyHost, footerHost);

    const countBadge = STRATOMICON_UI.components.createBadge(documentObject, {
        className: "dview-count-badge",
        label: "0",
        tone: "neutral",
    });

    const createActions = (Array.isArray(viewSpec.actions) ? viewSpec.actions : []).filter(
        (action) => action?.kind === "create_entity"
    );

    const isStaleSession = (generation, expectedVaultEpoch) =>
        state.disposed ||
        generation !== state.requestGeneration ||
        (typeof options.getVaultEpoch === "function" &&
            expectedVaultEpoch !== null &&
            options.getVaultEpoch() !== expectedVaultEpoch);

    const handleOpenEntity = (entityId, blockId = null) => {
        if (state.disposed || typeof entityId !== "string" || entityId.length === 0) {
            return;
        }
        options.onOpenEntity?.(entityId, blockId ?? null);
    };

    const handleCreateEntity = async (action) => {
        if (state.disposed || typeof transport?.createEntity !== "function") {
            return;
        }
        const vaultEpochBefore =
            typeof options.getVaultEpoch === "function" ? options.getVaultEpoch() : null;
        try {
            const request = await buildCreateEntityPayload(transport, viewSpec, action);
            if (
                state.disposed ||
                (vaultEpochBefore !== null &&
                    typeof options.getVaultEpoch === "function" &&
                    options.getVaultEpoch() !== vaultEpochBefore)
            ) {
                return;
            }
            const created = await transport.createEntity(request);
            if (state.disposed) {
                return;
            }
            const createdId = created?.file?.entity?.id ?? null;
            options.onNotify?.(`Created ${action.label}.`, "success");
            if (typeof createdId === "string" && createdId.length > 0) {
                handleOpenEntity(createdId, null);
            }
            void loadCurrentPage();
        } catch (error) {
            if (!state.disposed) {
                options.onNotify?.(formatErrorMessage(error, "Unable to create entity."), "error");
            }
        }
    };

    const handleFieldAction = async (hit, action) => {
        if (
            state.disposed ||
            hit.kind !== "entity" ||
            typeof action.field !== "string" ||
            !action.value ||
            typeof transport?.setEntityField !== "function"
        ) {
            return;
        }
        if (state.mutatingEntityIds.has(hit.id)) {
            return;
        }
        state.mutatingEntityIds.add(hit.id);
        state.conflictMessage = null;
        renderCurrentState();
        try {
            await transport.setEntityField({
                entityId: hit.id,
                expectedRevision: hit.revision,
                field: action.field,
                value: [{ kind: action.value.kind, value: action.value.value }],
            });
            if (state.disposed) {
                return;
            }
            options.onNotify?.(`Updated ${action.field}.`, "success");
            await loadCurrentPage();
        } catch (error) {
            if (state.disposed) {
                return;
            }
            if (isRevisionConflictError(error)) {
                state.conflictMessage =
                    "This entity changed before your update completed. The view was refreshed without overwriting.";
                options.onNotify?.("Revision conflict detected. View refreshed.", "warn");
                await loadCurrentPage();
            } else {
                options.onNotify?.(formatErrorMessage(error, "Unable to update field."), "error");
            }
        } finally {
            state.mutatingEntityIds.delete(hit.id);
            if (!state.disposed) {
                renderCurrentState();
            }
        }
    };

    const handleToggleSort = (column) => {
        const nextDirection =
            state.activeSort !== null &&
            isSameSortColumn(state.activeSort, column) &&
            state.activeSort.direction === "asc"
                ? "desc"
                : "asc";
        const nextClause = resolveColumnSortClause(column, nextDirection);
        if (nextClause === null) {
            return;
        }
        state.activeSort = nextClause;
        state.currentCursor = null;
        state.cursorHistory = [];
        void loadCurrentPage();
    };

    const handleNextPage = () => {
        const nextCursor = state.lastResult?.nextCursor ?? null;
        if (!state.lastResult?.hasMore || typeof nextCursor !== "string" || nextCursor.length === 0) {
            return;
        }
        state.cursorHistory.push(state.currentCursor);
        state.currentCursor = nextCursor;
        void loadCurrentPage();
    };

    const handlePreviousPage = () => {
        if (state.cursorHistory.length === 0) {
            return;
        }
        state.currentCursor = state.cursorHistory.pop() ?? null;
        void loadCurrentPage();
    };

    const loadCurrentPage = async () => {
        if (state.disposed || typeof transport?.queryVault !== "function") {
            return;
        }
        state.requestGeneration += 1;
        const generation = state.requestGeneration;
        const vaultEpochBefore =
            typeof options.getVaultEpoch === "function" ? options.getVaultEpoch() : null;

        state.loading = true;
        state.error = null;
        renderCurrentState();

        const query = compileDeclarativeViewQuery(viewSpec, {
            cursor: state.currentCursor,
            sort: state.activeSort ? [state.activeSort] : null,
        });

        try {
            const result = await transport.queryVault(query);
            if (isStaleSession(generation, vaultEpochBefore)) {
                return;
            }
            state.lastResult = result;
            state.loading = false;
            state.error = null;
            renderCurrentState();
        } catch (error) {
            if (isStaleSession(generation, vaultEpochBefore)) {
                return;
            }
            state.loading = false;
            state.error = error;
            renderCurrentState();
        }
    };

    const scheduleDebouncedRefresh = () => {
        if (state.disposed) {
            return;
        }
        if (refreshTimer !== null) {
            globalObject.clearTimeout(refreshTimer);
            refreshTimer = null;
        }
        refreshTimer = globalObject.setTimeout(() => {
            refreshTimer = null;
            if (!state.disposed) {
                void loadCurrentPage();
            }
        }, refreshDebounceMs);
    };

    const renderCurrentState = () => {
        if (state.disposed) {
            return;
        }
        const totalCount = state.lastResult?.totalCount ?? 0;
        countBadge.textContent = String(totalCount);

        renderNotices();
        renderBodyAndFooter();
    };

    const renderNotices = () => {
        const notices = [];
        if (state.error !== null && isIndexDegradedError(state.error)) {
            notices.push(buildIndexDegradedBanner(documentObject, () => void loadCurrentPage()));
        } else if (state.lastResult?.indexStatus === "degraded") {
            notices.push(buildIndexDegradedBanner(documentObject, () => void loadCurrentPage()));
        } else if (state.error !== null) {
            const retryButton = STRATOMICON_UI.components.createButton(documentObject, {
                label: "Retry",
                onClick: () => void loadCurrentPage(),
                size: "xs",
                variant: "ghost",
            });
            notices.push(
                STRATOMICON_UI.components.createBanner(documentObject, {
                    actions: [retryButton],
                    className: "dview-error-banner",
                    message: formatErrorMessage(state.error, "Unable to query vault items."),
                    title: "Unable to load view",
                    tone: "danger",
                })
            );
        }

        if (state.conflictMessage !== null) {
            const dismissButton = STRATOMICON_UI.components.createButton(documentObject, {
                label: "Dismiss",
                onClick: () => {
                    state.conflictMessage = null;
                    renderNotices();
                },
                size: "xs",
                variant: "ghost",
            });
            notices.push(
                STRATOMICON_UI.components.createBanner(documentObject, {
                    actions: [dismissButton],
                    className: "dview-conflict-banner",
                    message: state.conflictMessage,
                    title: "Revision conflict",
                    tone: "warn",
                })
            );
        }
        STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, noticeHost, notices);
    };

    const renderBodyAndFooter = () => {
        if (state.loading && state.lastResult === null) {
            const loadingBox = documentObject.createElement("div");
            loadingBox.className = "dview-loading";
            loadingBox.setAttribute("data-state", "loading");
            loadingBox.textContent = "Loading view...";
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, bodyHost, [loadingBox]);
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, footerHost, []);
            return;
        }

        if (state.error !== null && state.lastResult === null) {
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, bodyHost, []);
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, footerHost, []);
            return;
        }

        const result = state.lastResult;
        const allItems = Array.isArray(result?.items) ? result.items : [];
        const visibleItems = filterItemsByQuickText(allItems, viewSpec, state.quickFilterText);

        if (visibleItems.length === 0 && viewSpec.viewType !== "board") {
            const primaryCreate = createActions[0] ?? null;
            const emptyAction = primaryCreate
                ? STRATOMICON_UI.components.createButton(documentObject, {
                      label: primaryCreate.label,
                      onClick: () => void handleCreateEntity(primaryCreate),
                      size: "xs",
                      variant: "primary",
                  })
                : null;
            const emptyState = STRATOMICON_UI.components.createEmptyState(documentObject, {
                actions: emptyAction ? [emptyAction] : null,
                description:
                    state.quickFilterText.trim().length > 0
                        ? "No items on this page match your filter."
                        : "No indexed items match this declarative view.",
                title: "No items found",
            });
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, bodyHost, [emptyState]);
        } else {
            const layoutCallbacks = {
                activeSort: state.activeSort,
                mutatingEntityIds: state.mutatingEntityIds,
                onFieldAction: (hit, action) => void handleFieldAction(hit, action),
                onNextPage: handleNextPage,
                onOpenEntity: handleOpenEntity,
                onPreviousPage: handlePreviousPage,
                onToggleSort: handleToggleSort,
            };
            const layoutElement =
                viewSpec.viewType === "board"
                    ? renderBoardLayout(documentObject, viewSpec, visibleItems, layoutCallbacks)
                    : viewSpec.viewType === "list"
                      ? renderListLayout(documentObject, viewSpec, visibleItems, layoutCallbacks)
                      : renderTableLayout(documentObject, viewSpec, visibleItems, layoutCallbacks);
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, bodyHost, [layoutElement]);
        }

        if (result !== null) {
            const paginationBar = renderPaginationBar(
                documentObject,
                result,
                state.cursorHistory.length > 0,
                state.loading,
                {
                    activeSort: state.activeSort,
                    mutatingEntityIds: state.mutatingEntityIds,
                    onFieldAction: (hit, action) => void handleFieldAction(hit, action),
                    onNextPage: handleNextPage,
                    onOpenEntity: handleOpenEntity,
                    onPreviousPage: handlePreviousPage,
                    onToggleSort: handleToggleSort,
                }
            );
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, footerHost, [paginationBar]);
        } else {
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, footerHost, []);
        }
    };

    const toolbar = buildViewToolbar({
        countBadge,
        createActions,
        documentObject,
        onCreateAction: (action) => void handleCreateEntity(action),
        onFilterInput: (value) => {
            state.quickFilterText = value;
            renderBodyAndFooter();
        },
        onRefresh: () => void loadCurrentPage(),
        viewSpec,
    });
    headerHost.appendChild(toolbar);

    STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, container, [root]);

    if (typeof options.onEvent === "function") {
        for (const topic of REACTIVE_EVENT_TOPICS) {
            const unsubscribe = options.onEvent(topic, (envelope) => {
                if (isCoreEventRelevantToView(viewSpec, topic, envelope)) {
                    scheduleDebouncedRefresh();
                }
            });
            if (typeof unsubscribe === "function") {
                eventUnsubscribers.push(unsubscribe);
            }
        }
    }

    void loadCurrentPage();

    return {
        dispose() {
            if (state.disposed) {
                return;
            }
            state.disposed = true;
            if (refreshTimer !== null) {
                globalObject.clearTimeout(refreshTimer);
                refreshTimer = null;
            }
            while (eventUnsubscribers.length > 0) {
                const unsub = eventUnsubscribers.pop();
                try {
                    unsub?.();
                } catch {
                    // Continue cleaning up remaining listeners on teardown.
                }
            }
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, container, []);
        },
        getState() {
            return {
                activeSort: state.activeSort,
                conflictMessage: state.conflictMessage,
                currentCursor: state.currentCursor,
                disposed: state.disposed,
                loading: state.loading,
                quickFilterText: state.quickFilterText,
                totalCount: state.lastResult?.totalCount ?? 0,
            };
        },
        refresh: () => loadCurrentPage(),
    };
}

/**
 * Builds a `CreateEntityRequest` from a declarative `create_entity` action (template or directive).
 * @param {StratomiconTransport | Record<string, any>} transport Active backend transport.
 * @param {DeclarativeViewSpec} viewSpec Enclosing declarative view specification.
 * @param {DeclarativeViewActionSpec} action Allowlisted `create_entity` action spec.
 * @returns {Promise<CreateEntityRequest>}
 */
async function buildCreateEntityPayload(transport, viewSpec, action) {
    const targetFolder = action.targetFolder ?? viewSpec.source?.pathPrefix ?? null;
    const baseTitle = sanitizeDefaultEntityTitle(action.label || "Untitled");
    const uniqueSuffix = generateRandomBase62(GENERATED_BLOCK_ID_LEN);
    const title = `${baseTitle} ${uniqueSuffix}`;
    const relativePath = targetFolder ? `${targetFolder}/${title}.nom` : `${title}.nom`;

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
function buildIndexDegradedBanner(documentObject, onRetry) {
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
 * Builds the top declarative view toolbar with title, count badge, quick filter, create, and refresh actions.
 * @param {{ countBadge: HTMLElement, createActions: Array<DeclarativeViewActionSpec>, documentObject: Document, onCreateAction: (action: DeclarativeViewActionSpec) => void, onFilterInput: (value: string) => void, onRefresh: () => void, viewSpec: DeclarativeViewSpec }} spec Toolbar builder inputs.
 * @returns {HTMLElement}
 */
function buildViewToolbar(spec) {
    const {
        countBadge,
        createActions,
        documentObject,
        onCreateAction,
        onFilterInput,
        onRefresh,
        viewSpec,
    } = spec;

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

    const filterInput = STRATOMICON_UI.components.createInput(documentObject, {
        ariaLabel: `Filter ${viewSpec.title}`,
        className: "dview-filter-input",
        onInput: (value) => {
            onFilterInput(value ?? "");
        },
        placeholder: "Filter items...",
        type: "search",
    });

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
        left: [titleWrap],
        right: endControls,
    });
}

/**
 * Filters currently loaded items client-side against quick-search text across title and projected fields.
 * @param {Array<QueryResultItem>} items Loaded query hits.
 * @param {DeclarativeViewSpec} viewSpec View specification.
 * @param {string} queryText User quick-filter text.
 * @returns {Array<QueryResultItem>}
 */
function filterItemsByQuickText(items, viewSpec, queryText) {
    const needle = String(queryText ?? "").trim().toLowerCase();
    if (needle.length === 0) {
        return items;
    }
    const columns = Array.isArray(viewSpec.columns) ? viewSpec.columns : [];
    return items.filter((item) => {
        const title = extractViewHitFieldValue(item, "title").text.toLowerCase();
        if (title.includes(needle)) {
            return true;
        }
        for (const column of columns) {
            const value = extractViewHitFieldValue(item, column.field).text.toLowerCase();
            if (value.includes(needle)) {
                return true;
            }
        }
        return false;
    });
}

/**
 * Extracts a safe Sentence-case error string from any thrown value.
 * @param {unknown} error Caught error object.
 * @param {string} fallback Default message.
 * @returns {string}
 */
function formatErrorMessage(error, fallback) {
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
 * Generates a Base62 identifier using Web Crypto when available with deterministic fallback.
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
    const seed = Date.now();
    for (let index = 0; index < length; index += 1) {
        output += BASE62_ALPHABET[(seed + index * 17) % BASE62_ALPHABET.length];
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
            arguments: (field.arguments ?? []).map((arg) => ({
                kind: arg.kind,
                value: arg.value,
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
    const blocks = (templateEntity.blocks ?? []).map((block) => {
        let freshId = generateRandomBase62(GENERATED_BLOCK_ID_LEN);
        while (usedIds.has(freshId)) {
            freshId = generateRandomBase62(GENERATED_BLOCK_ID_LEN);
        }
        usedIds.add(freshId);
        return cloneBlockWithFreshId(block, freshId);
    });

    return {
        blocks,
        directive,
        fields,
        relativePath,
        title,
    };
}

/**
 * Deep-clones a `.nom` block while replacing its top-level ID and clearing stale timestamps.
 * @param {NomBlock} block Source template block.
 * @param {string} freshId Newly allocated Base62 block ID.
 * @returns {NomBlock}
 */
function cloneBlockWithFreshId(block, freshId) {
    return {
        children: (block.children ?? []).map((member) => {
            if (member.kind === "field") {
                return {
                    arguments: (member.arguments ?? []).map((arg) => ({
                        kind: arg.kind,
                        value: arg.value,
                    })),
                    kind: "field",
                    name: member.name,
                };
            }
            return {
                ...cloneBlockWithFreshId(member, generateRandomBase62(GENERATED_BLOCK_ID_LEN)),
                kind: "sub_block",
            };
        }),
        directive: block.directive,
        id: freshId,
        modified: null,
    };
}

/**
 * Returns true when `error` is an OCC `revision_conflict` (`409`) failure.
 * @param {unknown} error Caught error value.
 * @returns {boolean}
 */
function isRevisionConflictError(error) {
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
function isSameSortColumn(sortClause, column) {
    const candidate = resolveColumnSortClause(column, sortClause.direction);
    if (candidate === null) {
        return false;
    }
    return (
        sortClause.by === candidate.by &&
        (candidate.by !== "field" || sortClause.field === candidate.field)
    );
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
 * Resolves the initial active `QuerySort` from `viewSpec.source.sorts[0]`.
 * @param {DeclarativeViewSpec} viewSpec Declarative view specification.
 * @returns {QuerySort | null}
 */
function resolveInitialSortClause(viewSpec) {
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
 * Strips leading `New ` prefix and unsafe filename characters when generating a default title.
 * @param {string} rawLabel Action button label.
 * @returns {string}
 */
function sanitizeDefaultEntityTitle(rawLabel) {
    const stripped = rawLabel.replace(/^new\s+/i, "").replace(/[<>:"/\\|?*\u0000-\u001F]/g, "").trim();
    return stripped.length > 0 ? stripped : "Item";
}
