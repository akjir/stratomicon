// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stateful lifecycle controller mounting a validated `DeclarativeViewSpec` into a container
 * backed by Step 14 `transport.queryVault(...)`, Step 12 OCC mutations, and debounced CoreEvent updates.
 */

import { STRATOMICON_UI } from "../stratomicon-ui/index.js";
import {
    buildCreateEntityPayload,
    buildIndexDegradedBanner,
    buildQuickFilterIndex,
    buildViewToolbar,
    filterIndexedItems,
    formatErrorMessage,
    isInnerInteractiveNode,
    isRevisionConflictError,
    isSameSortColumn,
    mutateEntityFieldWithFallback,
    resolveInitialSortClause,
    sanitizePersistedSortClause,
} from "./controller_helpers.js";
import {
    renderBoardLayout,
    renderListLayout,
    renderPaginationBar,
    renderTableLayout,
} from "./layouts.js";
import {
    BUILTIN_VIEW_FIELDS,
    compileDeclarativeViewQuery,
    extractViewHitFieldValue,
    isCoreEventRelevantToView,
    resolveColumnSortClause,
} from "./query.js";
import { isIndexDegradedError } from "./renderers.js";

const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f-\u009f]+/g;
const DEFAULT_FILTER_DEBOUNCE_MS = 100;
const DEFAULT_REFRESH_DEBOUNCE_MS = 150;
const DIAGNOSTIC_BACKOFF_MS = 2_000;
const FALLBACK_BOARD_GROUP_KEY = "__uncategorized__";
const FORBIDDEN_DIAGNOSTIC_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CONSECUTIVE_DIAGNOSTIC_FAILURES = 3;
const MAX_DIAGNOSTICS_PER_SECOND = 8;
const REDACTED_DIAGNOSTIC_KEY_PATTERN =
    /(?:pass(?:word|phrase)?|secret|token|auth(?:orization)?|credential|cookie|api[_-]?key|private[_-]?key)/i;
const REACTIVE_EVENT_TOPICS = [
    "core:entity:created",
    "core:entity:deleted",
    "core:entity:moved",
    "core:entity:updated",
    "core:index:health_changed",
    "core:index:rebuilt",
    "core:resync",
];
const URL_USERINFO_PATTERN = /\b(https?:\/\/)([^/\s@]+)@/gi;
const VAULT_OPENED_EVENT_TOPICS = ["vault:opened", "core:vault:opened"];

/**
 * @typedef {{
 *   documentObject?: Document,
 *   filterDebounceMs?: number,
 *   getVaultEpoch?: () => number,
 *   globalObject?: StratomiconGlobalObject,
 *   initialState?: { filterQuery?: string, sort?: QuerySort | null } | null,
 *   isTraceEnabled?: () => boolean,
 *   onDiagnostic?: (level: "trace" | "debug" | "info" | "warn" | "error", eventName: string, fields: Record<string, unknown>, message: string | null) => void,
 *   onEvent?: (eventName: string, handler: (payload: any) => void) => () => void,
 *   onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void,
 *   onOpenEntity?: (entityId: string, blockId: string | null, openOptions?: { newWindow?: boolean }) => void,
 *   onStateChange?: (state: { filterQuery: string, sort: QuerySort | null }) => void,
 *   refreshDebounceMs?: number,
 *   restoredState?: unknown,
 *   transport: StratomiconTransport | Record<string, any>,
 *   windowShell?: Readonly<WindowShellApi> | null,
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
    const filterDebounceMs =
        Number.isFinite(options.filterDebounceMs) &&
        /** @type {number} */ (options.filterDebounceMs) >= 0
            ? /** @type {number} */ (options.filterDebounceMs)
            : DEFAULT_FILTER_DEBOUNCE_MS;
    const refreshDebounceMs =
        Number.isFinite(options.refreshDebounceMs) && /** @type {number} */ (options.refreshDebounceMs) >= 0
            ? /** @type {number} */ (options.refreshDebounceMs)
            : DEFAULT_REFRESH_DEBOUNCE_MS;

    const initialSort = resolveInitialSortClause(viewSpec);
    const initialStateRecord =
        options.initialState && typeof options.initialState === "object"
            ? /** @type {{ filterQuery?: string, sort?: QuerySort | null }} */ (options.initialState)
            : null;
    const restoredRecord =
        options.restoredState && typeof options.restoredState === "object"
            ? /** @type {Record<string, any>} */ (options.restoredState)
            : null;
    const resolvedSort =
        initialStateRecord && "sort" in initialStateRecord
            ? sanitizePersistedSortClause(initialStateRecord.sort)
            : sanitizePersistedSortClause(restoredRecord?.activeSort) ?? initialSort;
    const resolvedFilter =
        typeof initialStateRecord?.filterQuery === "string"
            ? initialStateRecord.filterQuery
            : typeof restoredRecord?.quickFilterText === "string"
              ? restoredRecord.quickFilterText
              : "";
    const state = {
        activeSort: resolvedSort,
        conflictMessage: /** @type {string | null} */ (null),
        currentCursor: /** @type {string | null} */ (null),
        cursorHistory: /** @type {Array<string | null>} */ ([]),
        disposed: false,
        error: /** @type {unknown} */ (null),
        lastResult: /** @type {QueryResult | null} */ (null),
        loading: false,
        mutatingEntityIds: /** @type {Set<string>} */ (new Set()),
        quickFilterText: resolvedFilter,
        requestGeneration: 0,
    };

    const transportRecord = /** @type {Record<string, any>} */ (transport);
    const boardGroupField =
        viewSpec.viewType === "board" && typeof viewSpec.groupBy === "string"
            ? viewSpec.groupBy.trim()
            : "";
    const canDragBoardCards =
        boardGroupField.length > 0 &&
        !BUILTIN_VIEW_FIELDS.has(boardGroupField) &&
        (typeof transportRecord?.patchEntityField === "function" ||
            typeof transportRecord?.setEntityField === "function" ||
            (typeof transportRecord?.getEntity === "function" &&
                typeof transportRecord?.saveEntity === "function"));

    /** @type {(() => void) | null} */
    let disposeBoardDrag = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let filterTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let refreshTimer = null;
    let diagnosticWindowSecond = 0;
    let diagnosticWindowCount = 0;
    let diagnosticConsecutiveFailures = 0;
    let diagnosticBackoffUntilMs = 0;
    let diagnosticReentrant = false;
    /** @type {number | null} */
    let lastHandledVaultOpenEpoch = null;
    /** @type {Array<() => void>} */
    const eventUnsubscribers = [];
    /** @type {Array<{ item: QueryResultItem, searchText: string }>} */
    let quickFilterIndex = [];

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

    const readVaultEpoch = () =>
        typeof options.getVaultEpoch === "function" ? options.getVaultEpoch() : null;

    const isVaultEpochChanged = (expectedVaultEpoch) =>
        expectedVaultEpoch !== null &&
        typeof options.getVaultEpoch === "function" &&
        options.getVaultEpoch() !== expectedVaultEpoch;

    const isStaleSession = (generation, expectedVaultEpoch) =>
        state.disposed ||
        generation !== state.requestGeneration ||
        isVaultEpochChanged(expectedVaultEpoch);

    const cancelFilterTimer = () => {
        if (filterTimer !== null) {
            if (typeof globalObject.clearTimeout === "function") {
                globalObject.clearTimeout(filterTimer);
            } else {
                globalThis.clearTimeout(filterTimer);
            }
            filterTimer = null;
        }
    };

    const cancelRefreshTimer = () => {
        if (refreshTimer !== null) {
            if (typeof globalObject.clearTimeout === "function") {
                globalObject.clearTimeout(refreshTimer);
            } else {
                globalThis.clearTimeout(refreshTimer);
            }
            refreshTimer = null;
        }
    };

    /**
     * Emits a rate-limited, secret-free diagnostic record for view query, perf trace, OCC, or
     * creation errors, routing through the host `onDiagnostic` (`logShellDiagnostic`) callback when
     * mounted inside the App Shell.
     * @param {"trace" | "debug" | "info" | "warn" | "error"} level Diagnostic severity.
     * @param {string} eventName Machine-readable event name.
     * @param {Record<string, unknown>} fields Structured primitive metadata.
     * @param {string | null} [message] Optional concise message.
     */
    const emitViewDiagnostic = (level, eventName, fields, message = null) => {
        if (state.disposed || diagnosticReentrant) {
            return;
        }
        if (typeof options.onDiagnostic === "function") {
            diagnosticReentrant = true;
            try {
                options.onDiagnostic(level, eventName, fields, message);
            } catch {
                // Isolate host diagnostic callback failures.
            } finally {
                diagnosticReentrant = false;
            }
            return;
        }
        if (
            (level === "trace" || level === "debug") &&
            !(typeof options.isTraceEnabled === "function" && options.isTraceEnabled())
        ) {
            return;
        }
        if (typeof transport?.logEvent !== "function") {
            return;
        }
        const nowMs = Date.now();
        if (diagnosticBackoffUntilMs > nowMs) {
            return;
        }
        const nowSecond = Math.floor(nowMs / 1000);
        if (nowSecond !== diagnosticWindowSecond) {
            diagnosticWindowSecond = nowSecond;
            diagnosticWindowCount = 0;
        }
        if (diagnosticWindowCount >= MAX_DIAGNOSTICS_PER_SECOND) {
            return;
        }
        diagnosticWindowCount += 1;
        diagnosticReentrant = true;
        const safeFields = sanitizeViewDiagnosticFields(fields);
        const safeMessage =
            typeof message === "string" ? sanitizeViewDiagnosticText(message, 320) || null : null;
        try {
            void Promise.resolve(
                transport.logEvent(level, "ui", eventName, safeFields, safeMessage)
            ).then(
                () => {
                    diagnosticConsecutiveFailures = 0;
                    diagnosticBackoffUntilMs = 0;
                },
                () => {
                    diagnosticConsecutiveFailures += 1;
                    if (diagnosticConsecutiveFailures >= MAX_CONSECUTIVE_DIAGNOSTIC_FAILURES) {
                        diagnosticBackoffUntilMs = Date.now() + DIAGNOSTIC_BACKOFF_MS;
                    }
                }
            );
        } catch {
            diagnosticConsecutiveFailures += 1;
            if (diagnosticConsecutiveFailures >= MAX_CONSECUTIVE_DIAGNOSTIC_FAILURES) {
                diagnosticBackoffUntilMs = Date.now() + DIAGNOSTIC_BACKOFF_MS;
            }
        } finally {
            diagnosticReentrant = false;
        }
    };

    const cleanupBoardDrag = () => {
        if (disposeBoardDrag !== null) {
            disposeBoardDrag();
            disposeBoardDrag = null;
        }
    };

    const emitStateChange = () => {
        if (state.disposed || typeof options.onStateChange !== "function") {
            return;
        }
        options.onStateChange({
            filterQuery: state.quickFilterText,
            sort: state.activeSort ? { ...state.activeSort } : null,
        });
    };

    /**
     * @param {string} entityId
     * @param {string | null} [blockId]
     * @param {{ newWindow?: boolean }} [openOptions]
     */
    const handleOpenEntity = (entityId, blockId = null, openOptions = {}) => {
        if (state.disposed || typeof entityId !== "string" || entityId.length === 0) {
            return;
        }
        options.onOpenEntity?.(entityId, blockId ?? null, openOptions);
    };

    const handleCreateEntity = async (action) => {
        if (state.disposed || typeof transport?.createEntity !== "function") {
            return;
        }
        const vaultEpochBefore = readVaultEpoch();
        try {
            const request = await buildCreateEntityPayload(transport, viewSpec, action);
            if (state.disposed || isVaultEpochChanged(vaultEpochBefore)) {
                return;
            }
            const created = await transport.createEntity(request);
            if (state.disposed || isVaultEpochChanged(vaultEpochBefore)) {
                return;
            }
            const createdId = created?.file?.entity?.id ?? null;
            options.onNotify?.(`Created ${action.label}.`, "success");
            if (typeof createdId === "string" && createdId.length > 0) {
                handleOpenEntity(createdId, null);
            }
            void loadCurrentPage();
        } catch (error) {
            if (!state.disposed && !isVaultEpochChanged(vaultEpochBefore)) {
                emitViewDiagnostic(
                    "error",
                    "declarative_view.create_entity_failed",
                    {
                        actionLabel: String(action?.label ?? "").slice(0, 64),
                        code: extractErrorCode(error),
                        error: formatErrorMessage(error, "Unable to create entity."),
                        viewId: viewSpec.id,
                    },
                    null
                );
                options.onNotify?.(formatErrorMessage(error, "Unable to create entity."), "error");
            }
        }
    };

    const syncEntityMutatingDomState = (entityId, isMutating) => {
        const entityElements = bodyHost.querySelectorAll?.("[data-entity-id]") ?? [];
        for (const element of entityElements) {
            if (element.getAttribute("data-entity-id") !== entityId) {
                continue;
            }
            if (isMutating) {
                element.setAttribute("data-mutating", "true");
            } else {
                element.removeAttribute("data-mutating");
            }
            const actionButtons =
                element.querySelectorAll?.('[data-action="dview-set-field"]') ?? [];
            for (const rawButton of actionButtons) {
                const button = /** @type {HTMLButtonElement} */ (rawButton);
                if (isMutating) {
                    if (!button.disabled) {
                        button.disabled = true;
                        button.setAttribute("data-mutating-disabled", "true");
                    }
                } else if (button.getAttribute("data-mutating-disabled") === "true") {
                    button.disabled = false;
                    button.removeAttribute("data-mutating-disabled");
                }
            }
        }
    };

    const executeOccFieldMutation = async (entityId, fieldName, performMutation) => {
        if (state.disposed || state.mutatingEntityIds.has(entityId)) {
            return;
        }
        const vaultEpochBefore = readVaultEpoch();
        state.mutatingEntityIds.add(entityId);
        if (state.conflictMessage !== null) {
            state.conflictMessage = null;
            renderNotices();
        }
        syncEntityMutatingDomState(entityId, true);
        let needsMutatingReset = true;
        try {
            const mutated = await performMutation(() => state.disposed || isVaultEpochChanged(vaultEpochBefore));
            state.mutatingEntityIds.delete(entityId);
            if (state.disposed || isVaultEpochChanged(vaultEpochBefore)) {
                needsMutatingReset = false;
                return;
            }
            if (!mutated) {
                return;
            }
            options.onNotify?.(`Updated ${fieldName}.`, "success");
            needsMutatingReset = false;
            await loadCurrentPage();
        } catch (error) {
            state.mutatingEntityIds.delete(entityId);
            if (state.disposed || isVaultEpochChanged(vaultEpochBefore)) {
                needsMutatingReset = false;
                return;
            }
            if (isRevisionConflictError(error)) {
                emitViewDiagnostic(
                    "warn",
                    "declarative_view.occ_conflict",
                    {
                        entityId,
                        field: fieldName,
                        viewId: viewSpec.id,
                    },
                    null
                );
                state.conflictMessage =
                    "This entity changed before your update completed. The view was refreshed without overwriting.";
                options.onNotify?.("Revision conflict detected. View refreshed.", "warn");
                needsMutatingReset = false;
                await loadCurrentPage();
            } else {
                emitViewDiagnostic(
                    "error",
                    "declarative_view.mutation_failed",
                    {
                        code: extractErrorCode(error),
                        entityId,
                        error: formatErrorMessage(error, "Unable to update field."),
                        field: fieldName,
                        viewId: viewSpec.id,
                    },
                    null
                );
                options.onNotify?.(formatErrorMessage(error, "Unable to update field."), "error");
            }
        } finally {
            const wasMutating = state.mutatingEntityIds.delete(entityId);
            if (
                (wasMutating || needsMutatingReset) &&
                !state.disposed &&
                !isVaultEpochChanged(vaultEpochBefore)
            ) {
                syncEntityMutatingDomState(entityId, false);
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
        await executeOccFieldMutation(hit.id, action.field, async () => {
            await transport.setEntityField({
                entityId: hit.id,
                expectedRevision: hit.revision,
                field: action.field,
                value: [{ kind: action.value.kind, value: action.value.value }],
            });
            return true;
        });
    };

    const handleMoveCardToGroup = async (hit, targetGroupValue) => {
        if (
            state.disposed ||
            !canDragBoardCards ||
            hit?.kind !== "entity" ||
            typeof targetGroupValue !== "string" ||
            targetGroupValue.length === 0 ||
            targetGroupValue === FALLBACK_BOARD_GROUP_KEY
        ) {
            return;
        }
        const currentValue = extractViewHitFieldValue(hit, boardGroupField).firstValue?.trim() ?? "";
        if (currentValue === targetGroupValue) {
            return;
        }
        await executeOccFieldMutation(hit.id, boardGroupField, (isAborted) =>
            mutateEntityFieldWithFallback(transport, hit, boardGroupField, targetGroupValue, isAborted)
        );
    };

    const attachBoardDragController = (boardElement, visibleItems) => {
        if (!canDragBoardCards) {
            return;
        }
        const boardColumns = /** @type {Array<HTMLElement>} */ ([
            ...boardElement.querySelectorAll(".dview-board-column[data-group-value]"),
        ]);
        /** @type {Map<string, QueryResultItem>} */
        const itemsByEntityId = new Map();
        for (const item of visibleItems) {
            if (item.kind === "entity" && typeof item.id === "string" && item.id.length > 0) {
                itemsByEntityId.set(item.id, item);
            }
        }
        /** @type {HTMLElement | null} */
        let highlightedColumn = null;
        /** @type {Array<{ column: HTMLElement, groupValue: string, rect: UiBoundingRect }> | null} */
        let cachedColumnRects = null;
        let capturedScrollLeft = 0;
        let capturedScrollTop = 0;

        const captureBoardColumnRects = () => {
            /** @type {Array<{ column: HTMLElement, groupValue: string, rect: UiBoundingRect }>} */
            const measured = [];
            for (const column of boardColumns) {
                const rect = STRATOMICON_UI.dom.readBoundingRect(column);
                if (rect === null || rect.width <= 0 || rect.height <= 0) {
                    continue;
                }
                measured.push({
                    column,
                    groupValue: column.getAttribute("data-group-value") ?? "",
                    rect,
                });
            }
            capturedScrollLeft = Number(boardElement.scrollLeft) || 0;
            capturedScrollTop = Number(boardElement.scrollTop) || 0;
            cachedColumnRects = measured;
        };

        const setHighlightedColumn = (nextColumn) => {
            if (highlightedColumn === nextColumn) {
                return;
            }
            highlightedColumn?.classList?.remove("dview-board-column-drop-target");
            highlightedColumn = nextColumn;
            highlightedColumn?.classList?.add("dview-board-column-drop-target");
        };

        const dragController = STRATOMICON_UI.pointerDrag.createPointerDragController({
            documentObject,
            globalObject,
            onDragStateChange: (active) => {
                if (active) {
                    if (cachedColumnRects === null) {
                        captureBoardColumnRects();
                    }
                } else {
                    cachedColumnRects = null;
                    setHighlightedColumn(null);
                }
            },
            onDrop: (payload) => {
                cachedColumnRects = null;
                setHighlightedColumn(null);
                const entityId = payload.items?.[0] ?? "";
                const targetGroupValue = payload.target?.groupValue ?? "";
                const draggedItem = itemsByEntityId.get(entityId) ?? null;
                if (draggedItem !== null && typeof targetGroupValue === "string") {
                    void handleMoveCardToGroup(draggedItem, targetGroupValue);
                }
            },
            resolveDropTarget: (clientX, clientY, dragSnapshot) => {
                if (cachedColumnRects === null) {
                    captureBoardColumnRects();
                }
                const currentScrollLeft = Number(boardElement.scrollLeft) || 0;
                const currentScrollTop = Number(boardElement.scrollTop) || 0;
                const adjustedX = clientX + (currentScrollLeft - capturedScrollLeft);
                const adjustedY = clientY + (currentScrollTop - capturedScrollTop);
                for (const entry of cachedColumnRects ?? []) {
                    const { column, groupValue: targetGroupValue, rect } = entry;
                    if (
                        adjustedX < rect.left ||
                        adjustedX > rect.right ||
                        adjustedY < rect.top ||
                        adjustedY > rect.bottom
                    ) {
                        continue;
                    }
                    if (
                        !targetGroupValue ||
                        targetGroupValue === FALLBACK_BOARD_GROUP_KEY ||
                        targetGroupValue === dragSnapshot.sourceZone
                    ) {
                        setHighlightedColumn(null);
                        return null;
                    }
                    setHighlightedColumn(column);
                    return {
                        element: column,
                        label: targetGroupValue,
                        scrollContainer: boardElement,
                        target: { groupValue: targetGroupValue },
                    };
                }
                setHighlightedColumn(null);
                return null;
            },
        });

        const handlePointerDown = (event) => {
            if (event.button !== 0 || state.disposed) {
                return;
            }
            const rawTarget = /** @type {HTMLElement | null} */ (event.target ?? null);
            const card = /** @type {HTMLElement | null} */ (
                rawTarget?.closest?.(".dview-board-card[data-entity-id]") ?? null
            );
            if (!card || isInnerInteractiveNode(rawTarget, card)) {
                return;
            }
            const entityId = card.getAttribute("data-entity-id") ?? "";
            const sourceGroupKey = card.getAttribute("data-group-key") ?? "";
            if (!entityId || !itemsByEntityId.has(entityId) || state.mutatingEntityIds.has(entityId)) {
                return;
            }
            const titleText =
                card.querySelector(".dview-board-card-title")?.textContent?.trim() || entityId;
            captureBoardColumnRects();
            dragController.beginDrag(event, {
                items: [entityId],
                label: titleText,
                sourceElement: card,
                sourceZone: sourceGroupKey,
            });
        };

        boardElement.addEventListener("pointerdown", handlePointerDown);
        disposeBoardDrag = () => {
            boardElement.removeEventListener("pointerdown", handlePointerDown);
            cachedColumnRects = null;
            setHighlightedColumn(null);
            dragController.dispose();
        };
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
        emitStateChange();
        void loadCurrentPage();
    };

    const handleNextPage = () => {
        if (state.loading) {
            return;
        }
        const nextCursor = state.lastResult?.nextCursor ?? null;
        if (!state.lastResult?.hasMore || typeof nextCursor !== "string" || nextCursor.length === 0) {
            return;
        }
        void loadCurrentPage({
            nextCursor,
            nextCursorHistory: [...state.cursorHistory, state.currentCursor],
        });
    };

    const handlePreviousPage = () => {
        if (state.loading || state.cursorHistory.length === 0) {
            return;
        }
        const targetCursor = state.cursorHistory[state.cursorHistory.length - 1] ?? null;
        void loadCurrentPage({
            nextCursor: targetCursor,
            nextCursorHistory: state.cursorHistory.slice(0, -1),
        });
    };

    /**
     * @param {{ nextCursor: string | null, nextCursorHistory: Array<string | null> } | null} [pageTransition]
     */
    const loadCurrentPage = async (pageTransition = null) => {
        if (state.disposed || typeof transport?.queryVault !== "function") {
            return;
        }
        state.requestGeneration += 1;
        const generation = state.requestGeneration;
        const vaultEpochBefore = readVaultEpoch();
        const requestCursor = pageTransition !== null ? pageTransition.nextCursor : state.currentCursor;

        state.loading = true;
        state.error = null;
        if (state.lastResult !== null) {
            renderNotices();
            renderFooter();
        } else {
            renderCurrentState();
        }

        const query = compileDeclarativeViewQuery(viewSpec, {
            cursor: requestCursor,
            sort: state.activeSort ? [state.activeSort] : null,
        });
        const traceActive =
            typeof options.isTraceEnabled === "function" && options.isTraceEnabled();
        const queryStartMs = traceActive ? readMonotonicNowMs() : 0;

        try {
            const result = await transport.queryVault(query);
            if (isStaleSession(generation, vaultEpochBefore)) {
                return;
            }
            if (pageTransition !== null) {
                state.currentCursor = pageTransition.nextCursor;
                state.cursorHistory = pageTransition.nextCursorHistory;
            }
            state.lastResult = result;
            quickFilterIndex = buildQuickFilterIndex(result, viewSpec);
            state.loading = false;
            state.error = null;
            if (traceActive) {
                const durationMs =
                    Math.max(0, Math.round((readMonotonicNowMs() - queryStartMs) * 100) / 100);
                emitViewDiagnostic(
                    "trace",
                    "ui.perf.declarative_query",
                    {
                        duration_ms: durationMs,
                        item_count: Array.isArray(result?.items) ? result.items.length : 0,
                        ok: true,
                        total_count: Number.isFinite(result?.totalCount) ? result.totalCount : 0,
                        view_id: viewSpec.id,
                        view_type: viewSpec.viewType,
                    },
                    null
                );
            }
            renderCurrentState();
        } catch (error) {
            if (isStaleSession(generation, vaultEpochBefore)) {
                return;
            }
            if (traceActive) {
                const durationMs =
                    Math.max(0, Math.round((readMonotonicNowMs() - queryStartMs) * 100) / 100);
                emitViewDiagnostic(
                    "trace",
                    "ui.perf.declarative_query",
                    {
                        code: extractErrorCode(error),
                        duration_ms: durationMs,
                        ok: false,
                        view_id: viewSpec.id,
                        view_type: viewSpec.viewType,
                    },
                    null
                );
            }
            emitViewDiagnostic(
                "error",
                "declarative_view.query_failed",
                {
                    code: extractErrorCode(error),
                    error: formatErrorMessage(error, "Unable to query vault items."),
                    viewId: viewSpec.id,
                    viewType: viewSpec.viewType,
                },
                null
            );
            state.loading = false;
            state.error = error;
            renderCurrentState();
        }
    };

    const scheduleFilteredBodyRender = () => {
        if (state.disposed) {
            return;
        }
        cancelFilterTimer();
        if (filterDebounceMs === 0) {
            renderBody();
            return;
        }
        const onTimer = () => {
            filterTimer = null;
            if (!state.disposed) {
                renderBody();
            }
        };
        filterTimer =
            typeof globalObject.setTimeout === "function"
                ? globalObject.setTimeout(onTimer, filterDebounceMs)
                : globalThis.setTimeout(onTimer, filterDebounceMs);
    };

    const scheduleDebouncedRefresh = () => {
        if (state.disposed) {
            return;
        }
        cancelRefreshTimer();
        const onTimer = () => {
            refreshTimer = null;
            if (!state.disposed) {
                void loadCurrentPage();
            }
        };
        refreshTimer =
            typeof globalObject.setTimeout === "function"
                ? globalObject.setTimeout(onTimer, refreshDebounceMs)
                : globalThis.setTimeout(onTimer, refreshDebounceMs);
    };

    const resetVaultViewState = () => {
        cancelFilterTimer();
        cancelRefreshTimer();
        cleanupBoardDrag();
        state.requestGeneration += 1;
        state.conflictMessage = null;
        state.currentCursor = null;
        state.cursorHistory = [];
        state.error = null;
        state.lastResult = null;
        state.loading = false;
        state.mutatingEntityIds.clear();
        quickFilterIndex = [];
    };

    const buildLayoutCallbacks = () => ({
        activeSort: state.activeSort,
        mutatingEntityIds: state.mutatingEntityIds,
        onFieldAction: (hit, action) => void handleFieldAction(hit, action),
        onMoveCardToGroup: canDragBoardCards
            ? (hit, targetGroupValue) => void handleMoveCardToGroup(hit, targetGroupValue)
            : undefined,
        onNextPage: handleNextPage,
        onOpenEntity: handleOpenEntity,
        onPreviousPage: handlePreviousPage,
        onToggleSort: handleToggleSort,
    });

    const renderCurrentState = () => {
        if (state.disposed) {
            return;
        }
        const totalCount = state.lastResult?.totalCount ?? 0;
        countBadge.textContent = String(totalCount);
        options.windowShell?.setHeaderBadge?.(String(totalCount), "info");

        renderNotices();
        renderBody();
        renderFooter();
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

    const renderBody = () => {
        if (state.disposed) {
            return;
        }
        cancelFilterTimer();
        cleanupBoardDrag();
        if (state.loading && state.lastResult === null) {
            const loadingBox = documentObject.createElement("div");
            loadingBox.className = "dview-loading";
            loadingBox.setAttribute("data-state", "loading");
            loadingBox.textContent = "Loading view...";
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, bodyHost, [loadingBox]);
            return;
        }

        if (state.lastResult === null) {
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, bodyHost, []);
            return;
        }

        const allItems = Array.isArray(state.lastResult.items) ? state.lastResult.items : [];
        const visibleItems = filterIndexedItems(allItems, quickFilterIndex, state.quickFilterText);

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
            return;
        }

        const layoutCallbacks = buildLayoutCallbacks();
        const layoutElement =
            viewSpec.viewType === "board"
                ? renderBoardLayout(documentObject, viewSpec, visibleItems, layoutCallbacks)
                : viewSpec.viewType === "list"
                  ? renderListLayout(documentObject, viewSpec, visibleItems, layoutCallbacks)
                  : renderTableLayout(documentObject, viewSpec, visibleItems, layoutCallbacks);
        STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, bodyHost, [layoutElement]);
        if (viewSpec.viewType === "board") {
            attachBoardDragController(layoutElement, visibleItems);
        }
    };

    const renderFooter = () => {
        if (state.disposed) {
            return;
        }
        if (state.lastResult === null) {
            STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, footerHost, []);
            return;
        }
        const paginationBar = renderPaginationBar(
            documentObject,
            state.lastResult,
            state.cursorHistory.length > 0,
            state.loading,
            buildLayoutCallbacks()
        );
        STRATOMICON_UI.dom.replaceChildrenSafe(documentObject, footerHost, [paginationBar]);
    };

    const toolbar = buildViewToolbar({
        countBadge,
        createActions,
        documentObject,
        hasWindowShell: Boolean(options.windowShell),
        initialFilterText: state.quickFilterText,
        onCreateAction: (action) => void handleCreateEntity(action),
        onFilterInput: (value) => {
            state.quickFilterText = value;
            emitStateChange();
            scheduleFilteredBodyRender();
        },
        onRefresh: () => void loadCurrentPage(),
        viewSpec,
    });
    headerHost.appendChild(toolbar);
    if (options.windowShell) {
        if (typeof viewSpec.description === "string" && viewSpec.description.trim().length > 0) {
            options.windowShell.setSubtitle?.(viewSpec.description.trim());
        }
        const unregisterCapture = options.windowShell.onCaptureCloseState?.(() => ({
            activeSort: state.activeSort ? { ...state.activeSort } : null,
            quickFilterText: state.quickFilterText,
        }));
        if (typeof unregisterCapture === "function") {
            eventUnsubscribers.push(unregisterCapture);
        }
    }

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
        for (const topic of VAULT_OPENED_EVENT_TOPICS) {
            const unsubscribe = options.onEvent(topic, (payload) => {
                if (state.disposed) {
                    return;
                }
                const eventEpoch =
                    Number.isFinite(payload?.vaultEpoch)
                        ? payload.vaultEpoch
                        : readVaultEpoch();
                if (
                    eventEpoch !== null &&
                    lastHandledVaultOpenEpoch !== null &&
                    lastHandledVaultOpenEpoch === eventEpoch
                ) {
                    return;
                }
                lastHandledVaultOpenEpoch = eventEpoch;
                resetVaultViewState();
                void loadCurrentPage();
            });
            if (typeof unsubscribe === "function") {
                eventUnsubscribers.push(unsubscribe);
            }
        }
        const unsubscribeClosed = options.onEvent("core:vault:closed", () => {
            if (state.disposed) {
                return;
            }
            lastHandledVaultOpenEpoch = null;
            resetVaultViewState();
            renderCurrentState();
        });
        if (typeof unsubscribeClosed === "function") {
            eventUnsubscribers.push(unsubscribeClosed);
        }
    }

    void loadCurrentPage();

    return {
        dispose() {
            if (state.disposed) {
                return;
            }
            state.disposed = true;
            cancelFilterTimer();
            cancelRefreshTimer();
            cleanupBoardDrag();
            while (eventUnsubscribers.length > 0) {
                const unsubscribe = eventUnsubscribers.pop();
                try {
                    unsubscribe?.();
                } catch {
                    // Continue cleaning up remaining listeners on teardown.
                }
            }
            if (root.parentNode === container) {
                container.removeChild(root);
            }
        },
        getState() {
            return {
                activeSort: state.activeSort ? { ...state.activeSort } : null,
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
 * Extracts a bounded machine-readable error code from a transport or domain error when present.
 * @param {unknown} error Caught error object.
 * @returns {string}
 */
function extractErrorCode(error) {
    if (error && typeof error === "object" && typeof /** @type {any} */ (error).code === "string") {
        return /** @type {any} */ (error).code.trim().slice(0, 64);
    }
    return "unknown";
}

function readMonotonicNowMs() {
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}

function sanitizeViewDiagnosticFields(rawFields) {
    /** @type {Record<string, boolean | number | string>} */
    const sanitized = {};
    if (!rawFields || typeof rawFields !== "object" || Array.isArray(rawFields)) {
        return sanitized;
    }
    let count = 0;
    for (const [key, value] of Object.entries(rawFields)) {
        if (count >= 16) {
            break;
        }
        if (key.length === 0 || key.length > 64 || FORBIDDEN_DIAGNOSTIC_KEYS.has(key)) {
            continue;
        }
        if (REDACTED_DIAGNOSTIC_KEY_PATTERN.test(key)) {
            sanitized[key] = "[redacted]";
            count += 1;
            continue;
        }
        if (typeof value === "boolean") {
            sanitized[key] = value;
            count += 1;
        } else if (typeof value === "number" && Number.isFinite(value)) {
            sanitized[key] = value;
            count += 1;
        } else if (typeof value === "string") {
            sanitized[key] = sanitizeViewDiagnosticText(value, 200);
            count += 1;
        }
    }
    return sanitized;
}

function sanitizeViewDiagnosticText(rawText, maxChars) {
    if (typeof rawText !== "string" || rawText.length === 0) {
        return "";
    }
    return rawText
        .replace(URL_USERINFO_PATTERN, "$1[redacted]@")
        .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
        .replace(CONTROL_CHARS_PATTERN, " ")
        .trim()
        .slice(0, maxChars);
}
