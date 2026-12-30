// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Custom Web Component `<stratomicon-query-table-block>` rendering embedded live `app-table::query`
 * tables (backed by `transport.queryVault` with `selectBlockFields`, `$self` links, and optional
 * `DeclarativeView` embedding) as Canonical Framed Block Cards with reactive CoreEvent updates.
 */

import { mountQueryTableEditorView } from "./query_table_editor_view.js";
import {
    compileQueryTableSpec,
    extractQueryHitTarget,
    parseQueryTableBlock,
    resolveQueryColumnSort,
    resolveViewRefFromPlugins,
    serializeQueryResultsToMarkdown,
    serializeQueryTableBlock,
} from "./query_table_model.js";
import {
    buildQueryActionButton,
    formatQueryError,
    isIndexDegradedError,
    isInvalidCursorError,
    isSameSortClause,
    matchesQuickFilter,
    renderQueryCell,
} from "./query_table_render.js";

export const QUERY_TABLE_TAG_NAME = "stratomicon-query-table-block";

const REACTIVE_REFRESH_DEBOUNCE_MS = 180;
const REACTIVE_TOPICS = Object.freeze([
    "core:entity:created",
    "core:entity:deleted",
    "core:entity:moved",
    "core:entity:updated",
    "core:index:rebuilt",
    "core:resync",
]);

/** @type {Set<QueryTableBlockController>} */
const ACTIVE_QUERY_TABLE_CONTROLLERS = new Set();

/** @type {WeakMap<HTMLElement, QueryTableBlockController>} */
const HOST_CONTROLLERS = new WeakMap();

/**
 * Lifecycle controller attached to each `<stratomicon-query-table-block>` host element.
 */
class QueryTableBlockController {
    /** @type {HTMLElement} */
    #host;
    /** @type {QuerySort | null} */
    #activeSort = null;
    /** @type {Array<PluginDescriptor> | null} */
    #cachedPlugins = null;
    /** @type {number | null} */
    #cachedPluginsEpoch = null;
    /** @type {NomPluginContext | null} */
    #context = null;
    /** @type {string | null} */
    #currentCursor = null;
    /** @type {Array<string | null>} */
    #cursorHistory = [];
    /** @type {boolean} */
    #dirtyWhileEditing = false;
    /** @type {boolean} */
    #disposed = false;
    /** @type {string | null} */
    #editingBlockId = null;
    /** @type {ReturnType<typeof mountQueryTableEditorView> | null} */
    #editorHandle = null;
    /** @type {unknown} */
    #error = null;
    /** @type {Array<() => void>} */
    #eventDisposers = [];
    /** @type {boolean} */
    #expandedFreshBlock = false;
    /** @type {number | null} */
    #inFlightPluginsEpoch = null;
    /** @type {Promise<Array<PluginDescriptor>> | null} */
    #inFlightPluginsPromise = null;
    /** @type {number} */
    #inFlightPluginsVersion = 0;
    /** @type {number} */
    #lastRerenderSeq = 0;
    /** @type {string} */
    #lastSpecSignature = "";
    /** @type {NomBlock | null} */
    #latestBlock = null;
    /** @type {Array<import("./query_table_model.js").QueryTableColumn>} */
    #latestColumns = [];
    /** @type {QueryResult | null} */
    #latestResult = null;
    /** @type {string} */
    #latestTitle = "Query table";
    /** @type {Array<string>} */
    #latestWarnings = [];
    /** @type {boolean} */
    #loading = false;
    /** @type {NomBlock | null} */
    #mountedEditBlock = null;
    /** @type {number} */
    #pluginsCacheVersion = 0;
    /** @type {string} */
    #quickFilter = "";
    /** @type {ReturnType<typeof setTimeout> | null} */
    #refreshTimer = null;
    /** @type {number} */
    #requestGeneration = 0;
    /** @type {{ bodyHost: HTMLElement, countPill: HTMLElement, filterInput: HTMLInputElement, footerHost: HTMLElement, noticeHost: HTMLElement, root: HTMLElement, titleEl: HTMLElement } | null} */
    #restingRefs = null;
    /** @type {(() => void) | null} */
    #signalAbortCleanup = null;

    /**
     * @param {HTMLElement} host Custom element host node.
     */
    constructor(host) {
        this.#host = host;
    }

    /**
     * Deterministically disposes every timer, event listener, and child editor.
     */
    dispose() {
        this.#disposed = true;
        ACTIVE_QUERY_TABLE_CONTROLLERS.delete(this);
        this.#cancelRefreshTimer();
        this.#disposeEvents();
        this.#disposeEditor();
        this.#invalidatePluginCache();
        if (this.#signalAbortCleanup !== null) {
            this.#signalAbortCleanup();
            this.#signalAbortCleanup = null;
        }
        this.#context = null;
        this.#dirtyWhileEditing = false;
        this.#latestBlock = null;
        this.#latestResult = null;
        this.#restingRefs = null;
    }

    /**
     * Receives the initial frozen `NomPluginContext` from `shell.nomViews`.
     * @param {NomPluginContext} context Frozen plugin + `.nom` context.
     */
    setPluginContext(context) {
        if (this.#signalAbortCleanup !== null) {
            this.#signalAbortCleanup();
            this.#signalAbortCleanup = null;
        }
        this.#disposeEvents();
        if (!context || context.signal?.aborted) {
            this.dispose();
            return;
        }
        this.#disposed = false;
        this.#context = context;
        ACTIVE_QUERY_TABLE_CONTROLLERS.add(this);

        const signal = context.signal ?? null;
        if (signal && typeof signal.addEventListener === "function") {
            const onAbort = () => this.dispose();
            signal.addEventListener("abort", onAbort, { once: true });
            this.#signalAbortCleanup = () => signal.removeEventListener("abort", onAbort);
        }
        this.#subscribeReactiveEvents(context);
        this.#renderFromContext(context.nom ?? null);
    }

    /**
     * Handles incremental `.nom` context updates from `app-docs`.
     * @param {NomHandlerViewContext} nextNomContext Updated block AST and edit flags.
     */
    updateNomContext(nextNomContext) {
        if (this.#context === null || this.#disposed) {
            return;
        }
        this.#context = Object.freeze({
            ...this.#context,
            nom: Object.freeze({ ...nextNomContext }),
        });
        this.#renderFromContext(this.#context.nom);
    }

    #cancelRefreshTimer() {
        if (this.#refreshTimer !== null) {
            const globalObject = this.#context?.nom?.globalObject ?? globalThis;
            if (typeof globalObject.clearTimeout === "function") {
                globalObject.clearTimeout(this.#refreshTimer);
            } else {
                globalThis.clearTimeout(this.#refreshTimer);
            }
            this.#refreshTimer = null;
        }
    }

    #disposeEditor() {
        if (this.#editorHandle !== null) {
            this.#editorHandle.dispose();
            this.#editorHandle = null;
        }
        this.#editingBlockId = null;
        this.#expandedFreshBlock = false;
        this.#lastRerenderSeq = 0;
        this.#mountedEditBlock = null;
    }

    #disposeEvents() {
        for (const unsubscribe of this.#eventDisposers) {
            try {
                unsubscribe();
            } catch {
                // Isolate individual event unsubscriber errors during teardown.
            }
        }
        this.#eventDisposers = [];
    }

    async #executeQuery() {
        const context = this.#context;
        const nom = context?.nom ?? null;
        const block = this.#latestBlock;
        if (this.#disposed || !context || !nom || !block || nom.isEditing) {
            return;
        }

        const transport = context.transport;
        if (typeof transport?.queryVault !== "function") {
            this.#loading = false;
            this.#error = new Error("Vault query transport is unavailable.");
            this.#renderRestingSurface();
            return;
        }

        this.#requestGeneration += 1;
        const generation = this.#requestGeneration;
        const capturedVaultEpoch = nom.vaultEpoch ?? null;
        const spec = parseQueryTableBlock(block);
        this.#loading = true;
        this.#error = null;
        this.#renderRestingSurface();

        const isStale = () =>
            this.#disposed ||
            generation !== this.#requestGeneration ||
            (this.#context?.nom?.vaultEpoch ?? null) !== capturedVaultEpoch ||
            Boolean(this.#context?.nom?.isEditing);

        /** @type {DeclarativeViewSpec | null} */
        let baseViewSpec = null;
        /** @type {Array<string>} */
        const extraWarnings = [];

        try {
            if (spec.viewRef.length > 0 && typeof transport.listPlugins === "function") {
                const plugins = await this.#loadPluginsCached(transport, capturedVaultEpoch);
                if (isStale()) {
                    return;
                }
                baseViewSpec = resolveViewRefFromPlugins(plugins, spec.viewRef);
                if (baseViewSpec === null) {
                    extraWarnings.push(`Referenced declarative view "${spec.viewRef}" is not active.`);
                }
            }

            const compiled = compileQueryTableSpec(spec, {
                activeSort: this.#activeSort,
                baseViewSpec,
                cursor: this.#currentCursor,
                selfEntityId: nom.file?.entity?.id ?? null,
            });
            this.#latestColumns = compiled.columns;
            this.#latestTitle = compiled.title;
            this.#latestWarnings = [...extraWarnings, ...compiled.warnings];

            const result = await transport.queryVault(compiled.query);
            if (isStale()) {
                return;
            }
            this.#latestResult = result;
            this.#loading = false;
            this.#error = null;
            this.#renderRestingSurface();
        } catch (error) {
            if (isStale()) {
                return;
            }
            if (this.#currentCursor !== null && isInvalidCursorError(error)) {
                this.#currentCursor = null;
                this.#cursorHistory = [];
                const retryCompiled = compileQueryTableSpec(spec, {
                    activeSort: this.#activeSort,
                    baseViewSpec,
                    cursor: null,
                    selfEntityId: nom.file?.entity?.id ?? null,
                });
                try {
                    const retryResult = await transport.queryVault(retryCompiled.query);
                    if (isStale()) {
                        return;
                    }
                    this.#latestColumns = retryCompiled.columns;
                    this.#latestTitle = retryCompiled.title;
                    this.#latestWarnings = [...extraWarnings, ...retryCompiled.warnings];
                    this.#latestResult = retryResult;
                    this.#loading = false;
                    this.#error = null;
                    this.#renderRestingSurface();
                    return;
                } catch (retryError) {
                    if (isStale()) {
                        return;
                    }
                    this.#loading = false;
                    this.#error = retryError;
                    this.#renderRestingSurface();
                    return;
                }
            }
            this.#loading = false;
            this.#error = error;
            this.#renderRestingSurface();
        }
    }

    /**
     * @param {string} topic
     * @param {unknown} payload
     */
    #handleReactiveEvent(topic, payload) {
        if (this.#disposed) {
            return;
        }
        if (topic === "core:entity:updated" && this.#shouldIgnoreEntityUpdated(payload)) {
            return;
        }
        if (this.#context?.nom?.isEditing) {
            this.#dirtyWhileEditing = true;
            return;
        }
        this.#scheduleReactiveRefresh();
    }

    async #hydrateAvailableViewsForEditor(editorHandle, capturedVaultEpoch) {
        const transport = this.#context?.transport ?? null;
        if (this.#disposed || typeof transport?.listPlugins !== "function") {
            return;
        }
        try {
            const plugins = await this.#loadPluginsCached(transport, capturedVaultEpoch);
            if (this.#disposed || this.#editorHandle !== editorHandle) {
                return;
            }
            /** @type {Array<{ id: string, label: string }>} */
            const views = [];
            for (const plugin of Array.isArray(plugins) ? plugins : []) {
                if (!plugin?.active || !Array.isArray(plugin.declarativeViews)) {
                    continue;
                }
                for (const view of plugin.declarativeViews) {
                    if (view?.id) {
                        views.push({
                            id: `${plugin.id}:${view.id}`,
                            label: `${view.title} (${plugin.name || plugin.id})`,
                        });
                    }
                }
            }
            if (views.length > 0) {
                editorHandle.setAvailableViews(views);
            }
        } catch {
            // Optional view picker discovery is non-fatal.
        }
    }

    #invalidatePluginCache() {
        this.#pluginsCacheVersion += 1;
        this.#cachedPlugins = null;
        this.#cachedPluginsEpoch = null;
        this.#inFlightPluginsEpoch = null;
        this.#inFlightPluginsPromise = null;
    }

    /**
     * Loads and caches `transport.listPlugins()` per `vaultEpoch` until invalidated by `plugins:changed`.
     * @param {Partial<StratomiconTransport>} transport Active transport.
     * @param {number | null} capturedVaultEpoch Vault epoch for the query.
     * @returns {Promise<Array<PluginDescriptor>>}
     */
    async #loadPluginsCached(transport, capturedVaultEpoch) {
        if (this.#cachedPlugins !== null && this.#cachedPluginsEpoch === capturedVaultEpoch) {
            return this.#cachedPlugins;
        }
        const requestVersion = this.#pluginsCacheVersion;
        if (
            this.#inFlightPluginsPromise !== null &&
            this.#inFlightPluginsEpoch === capturedVaultEpoch &&
            this.#inFlightPluginsVersion === requestVersion
        ) {
            return this.#inFlightPluginsPromise;
        }
        const promise = Promise.resolve(transport.listPlugins());
        this.#inFlightPluginsPromise = promise;
        this.#inFlightPluginsEpoch = capturedVaultEpoch;
        this.#inFlightPluginsVersion = requestVersion;
        try {
            const plugins = await promise;
            const normalized = Array.isArray(plugins) ? plugins : [];
            if (
                !this.#disposed &&
                this.#pluginsCacheVersion === requestVersion &&
                (this.#context?.nom?.vaultEpoch ?? null) === capturedVaultEpoch
            ) {
                this.#cachedPlugins = normalized;
                this.#cachedPluginsEpoch = capturedVaultEpoch;
            }
            return normalized;
        } finally {
            if (this.#inFlightPluginsPromise === promise) {
                this.#inFlightPluginsPromise = null;
                this.#inFlightPluginsEpoch = null;
            }
        }
    }

    /**
     * @param {Readonly<NomHandlerViewContext> | null} nom
     */
    #renderFromContext(nom) {
        if (!nom || !nom.block) {
            this.#disposeEditor();
            this.#restingRefs = null;
            this.#host.replaceChildren();
            return;
        }
        const documentObject = this.#host.ownerDocument ?? globalThis.document;
        const block = nom.block;
        this.#latestBlock = block;

        if (nom.isEditing && !nom.readOnly) {
            if (this.#refreshTimer !== null) {
                this.#dirtyWhileEditing = true;
                this.#cancelRefreshTimer();
            }
            this.#restingRefs = null;
            nom.onRegisterCardChrome?.("default");
            nom.onRegisterCommitMode?.("ctrl-enter");

            if (this.#editorHandle !== null && this.#editingBlockId === block.id) {
                const nextRerenderSeq = Number(nom.rerenderSeq) || 0;
                if (nextRerenderSeq !== this.#lastRerenderSeq) {
                    this.#lastRerenderSeq = nextRerenderSeq;
                    this.#editorHandle.rerender(nom.focusHint ?? null, nom);
                    return;
                }
                if (block !== this.#mountedEditBlock) {
                    this.#mountedEditBlock = block;
                    this.#latestBlock = block;
                    this.#editorHandle.syncExternalSpec(parseQueryTableBlock(block));
                }
                return;
            }

            this.#disposeEditor();
            const isFreshEmpty =
                (block.modified === null || block.modified === undefined) &&
                (!Array.isArray(block.children) || block.children.length === 0);
            const initialSpec = parseQueryTableBlock(block, { expandFreshDefault: true });
            this.#editingBlockId = block.id;
            this.#mountedEditBlock = block;
            this.#lastRerenderSeq = Number(nom.rerenderSeq) || 0;

            if (isFreshEmpty && !this.#expandedFreshBlock) {
                this.#expandedFreshBlock = true;
                const seededBlock = serializeQueryTableBlock(block, initialSpec);
                this.#latestBlock = seededBlock;
                nom.onInputBlock?.(seededBlock);
            }

            const editorHandle = mountQueryTableEditorView(this.#host, {
                documentObject,
                initialSpec,
                nom,
                onSpecChange: (nextSpec) => {
                    const baseBlock = this.#latestBlock ?? block;
                    const serialized = serializeQueryTableBlock(baseBlock, nextSpec);
                    this.#latestBlock = serialized;
                    nom.onInputBlock?.(serialized);
                },
            });
            this.#editorHandle = editorHandle;
            void this.#hydrateAvailableViewsForEditor(editorHandle, nom.vaultEpoch ?? null);
            return;
        }

        this.#disposeEditor();
        nom.onRegisterCardChrome?.("framed");

        const signature = `${block.id}::${nom.file?.entity?.id ?? ""}::${nom.vaultEpoch ?? 0}::${JSON.stringify(block.children ?? [])}`;
        if (signature !== this.#lastSpecSignature) {
            this.#lastSpecSignature = signature;
            this.#dirtyWhileEditing = false;
            this.#activeSort = null;
            this.#currentCursor = null;
            this.#cursorHistory = [];
            void this.#executeQuery();
            return;
        }
        if (this.#dirtyWhileEditing) {
            this.#dirtyWhileEditing = false;
            void this.#executeQuery();
            return;
        }
        this.#renderRestingSurface();
    }

    #renderRestingSurface() {
        if (this.#disposed || !this.#context?.nom || !this.#latestBlock) {
            return;
        }
        const nom = this.#context.nom;
        const documentObject = this.#host.ownerDocument ?? globalThis.document;
        const spec = parseQueryTableBlock(this.#latestBlock);
        const compiledPreview = compileQueryTableSpec(spec, {
            activeSort: this.#activeSort,
            selfEntityId: nom.file?.entity?.id ?? null,
        });
        const columns = this.#latestColumns.length > 0 ? this.#latestColumns : compiledPreview.columns;
        const title = this.#latestTitle || compiledPreview.title;
        const target = spec.target === "blocks" ? "blocks" : "entities";

        const allItems = Array.isArray(this.#latestResult?.items) ? this.#latestResult.items : [];
        const needle = this.#quickFilter.trim().toLowerCase();
        const visibleItems =
            needle.length === 0
                ? allItems
                : allItems.filter((hit) => matchesQuickFilter(hit, columns, needle, nom));

        const total = Number.isFinite(this.#latestResult?.totalCount)
            ? /** @type {number} */ (this.#latestResult?.totalCount)
            : visibleItems.length;

        const refs = this.#ensureRestingShell(documentObject, nom, title);
        refs.titleEl.textContent = title;
        refs.countPill.textContent =
            needle.length > 0 ? `${visibleItems.length} / ${total}` : String(total);
        refs.filterInput.setAttribute("aria-label", `Filter ${title}`);
        if (refs.filterInput.value !== this.#quickFilter) {
            refs.filterInput.value = this.#quickFilter;
        }

        const noticeNodes = [];
        if (this.#latestWarnings.length > 0) {
            const warnBar = documentObject.createElement("div");
            warnBar.className = "query-table-notice query-table-notice-warn";
            warnBar.textContent = this.#latestWarnings.join(" ");
            noticeNodes.push(warnBar);
        }
        refs.noticeHost.replaceChildren(...noticeNodes);

        if (this.#error !== null) {
            const isDegraded = isIndexDegradedError(this.#error);
            const errorBox = documentObject.createElement("div");
            errorBox.className = isDegraded
                ? "query-table-notice query-table-notice-warn"
                : "query-table-notice query-table-notice-error";
            errorBox.textContent = isDegraded
                ? "The local SQLite index is rebuilding or degraded. Retry once indexing finishes."
                : formatQueryError(this.#error);
            refs.bodyHost.replaceChildren(errorBox);
        } else if (this.#loading && this.#latestResult === null) {
            const loadingNote = documentObject.createElement("div");
            loadingNote.className = "query-table-empty";
            loadingNote.textContent = "Loading query results...";
            refs.bodyHost.replaceChildren(loadingNote);
        } else if (visibleItems.length === 0) {
            const emptyNote = documentObject.createElement("div");
            emptyNote.className = "query-table-empty";
            emptyNote.textContent =
                needle.length > 0 ? "No matching rows for filter." : "No matching items.";
            refs.bodyHost.replaceChildren(emptyNote);
        } else {
            const scrollWrap = documentObject.createElement("div");
            scrollWrap.className = "table-block-scroll";
            const table = documentObject.createElement("table");
            table.className = "table-block-table query-table-grid";

            const thead = documentObject.createElement("thead");
            const headerRow = documentObject.createElement("tr");
            for (const column of columns) {
                const th = documentObject.createElement("th");
                th.scope = "col";
                th.className =
                    column.align === "right" ? "table-block-th skit-tabular" : "table-block-th";
                th.setAttribute("data-align", column.align);
                th.setAttribute("data-query-col", column.fieldRef);

                const candidateSort = resolveQueryColumnSort(column, "asc", target);
                if (candidateSort === null) {
                    th.textContent = column.label;
                } else {
                    const isSorted = isSameSortClause(this.#activeSort, candidateSort);
                    th.setAttribute(
                        "aria-sort",
                        isSorted
                            ? this.#activeSort?.direction === "desc"
                                ? "descending"
                                : "ascending"
                            : "none"
                    );
                    const sortBtn = documentObject.createElement("button");
                    sortBtn.type = "button";
                    sortBtn.className = "query-table-sort-btn";
                    sortBtn.setAttribute("data-query-sort", column.fieldRef);
                    const labelSpan = documentObject.createElement("span");
                    labelSpan.textContent = column.label;
                    sortBtn.appendChild(labelSpan);
                    if (isSorted) {
                        const arrow = documentObject.createElement("span");
                        arrow.className = "query-table-sort-indicator";
                        arrow.setAttribute("aria-hidden", "true");
                        arrow.textContent = this.#activeSort?.direction === "desc" ? "\u25BC" : "\u25B2";
                        sortBtn.appendChild(arrow);
                    }
                    sortBtn.addEventListener("click", (event) => {
                        event.stopPropagation();
                        const nextDir =
                            isSorted && this.#activeSort?.direction === "asc" ? "desc" : "asc";
                        this.#activeSort = resolveQueryColumnSort(column, nextDir, target);
                        this.#currentCursor = null;
                        this.#cursorHistory = [];
                        void this.#executeQuery();
                    });
                    th.appendChild(sortBtn);
                }
                headerRow.appendChild(th);
            }
            thead.appendChild(headerRow);

            const tbody = documentObject.createElement("tbody");
            for (const hit of visibleItems) {
                const tr = documentObject.createElement("tr");
                tr.className = "query-table-row";
                const navTarget = extractQueryHitTarget(hit);
                if (navTarget !== null) {
                    tr.setAttribute("data-entity-id", navTarget.entityId);
                }
                for (const column of columns) {
                    const td = documentObject.createElement("td");
                    td.className =
                        column.align === "right" ? "table-block-td skit-tabular" : "table-block-td";
                    td.setAttribute("data-align", column.align);
                    td.setAttribute("data-query-col", column.fieldRef);
                    renderQueryCell(documentObject, nom, td, hit, column, navTarget);
                    tr.appendChild(td);
                }
                tbody.appendChild(tr);
            }
            table.append(thead, tbody);
            scrollWrap.appendChild(table);
            refs.bodyHost.replaceChildren(scrollWrap);
        }

        if (this.#latestResult && (this.#latestResult.hasMore || this.#cursorHistory.length > 0)) {
            const footer = documentObject.createElement("div");
            footer.className = "query-table-footer";
            const summary = documentObject.createElement("span");
            summary.className = "query-table-footer-summary skit-tabular";
            const offset = this.#latestResult.offset ?? 0;
            const start = allItems.length === 0 ? 0 : offset + 1;
            const end = offset + allItems.length;
            summary.textContent = `Showing ${start} to ${end} of ${this.#latestResult.totalCount}`;

            const pager = documentObject.createElement("div");
            pager.className = "query-table-pager";
            const prevBtn = buildQueryActionButton(documentObject, {
                action: "prev-page",
                disabled: this.#loading || this.#cursorHistory.length === 0,
                label: "Previous",
                onClick: () => {
                    this.#currentCursor = this.#cursorHistory.pop() ?? null;
                    void this.#executeQuery();
                },
            });
            const nextBtn = buildQueryActionButton(documentObject, {
                action: "next-page",
                disabled: this.#loading || !this.#latestResult?.hasMore || !this.#latestResult?.nextCursor,
                label: "Next",
                onClick: () => {
                    this.#cursorHistory.push(this.#currentCursor);
                    this.#currentCursor = this.#latestResult?.nextCursor ?? null;
                    void this.#executeQuery();
                },
            });
            pager.append(prevBtn, nextBtn);
            footer.append(summary, pager);
            refs.footerHost.replaceChildren(footer);
        } else {
            refs.footerHost.replaceChildren();
        }
    }

    /**
     * Mounts the resting frame header once so quick-filter input preserves DOM identity, caret, and IME.
     * @param {Document} documentObject DOM document factory.
     * @param {Readonly<NomHandlerViewContext>} nom Host context.
     * @param {string} title Query title.
     */
    #ensureRestingShell(documentObject, nom, title) {
        const readOnlyFlag = String(Boolean(nom.readOnly));
        if (
            this.#restingRefs !== null &&
            this.#restingRefs.root.parentNode === this.#host &&
            this.#restingRefs.root.getAttribute("data-query-readonly") === readOnlyFlag
        ) {
            return this.#restingRefs;
        }

        const root = documentObject.createElement("div");
        root.className = "query-table-resting";
        root.setAttribute("data-query-table", "true");
        root.setAttribute("data-query-readonly", readOnlyFlag);

        const header = documentObject.createElement("div");
        header.className = "query-table-header";

        const titleGroup = documentObject.createElement("div");
        titleGroup.className = "query-table-title-group";
        if (typeof nom.createIcon === "function") {
            titleGroup.appendChild(nom.createIcon("table", "query-table-title-icon"));
        }
        const titleEl = documentObject.createElement("span");
        titleEl.className = "query-table-title";
        titleEl.textContent = title;
        const countPill = documentObject.createElement("span");
        countPill.className = "query-table-count-pill skit-tabular";
        titleGroup.append(titleEl, countPill);

        const actions = documentObject.createElement("div");
        actions.className = "query-table-actions";

        const filterInput = documentObject.createElement("input");
        filterInput.type = "search";
        filterInput.className = "text-input query-table-filter-input";
        filterInput.dataset.nomPlainInput = "true";
        filterInput.placeholder = "Filter...";
        filterInput.setAttribute("aria-label", `Filter ${title}`);
        filterInput.value = this.#quickFilter;
        filterInput.addEventListener("click", (event) => event.stopPropagation());
        filterInput.addEventListener("mousedown", (event) => event.stopPropagation());
        filterInput.addEventListener("input", () => {
            this.#quickFilter = filterInput.value;
            this.#renderRestingSurface();
        });

        const copyBtn = buildQueryActionButton(documentObject, {
            action: "copy-markdown",
            icon: typeof nom.createIcon === "function" ? nom.createIcon("copy", "table-btn-icon") : null,
            label: "Copy",
            onClick: () => {
                const liveNom = this.#context?.nom;
                if (!liveNom || !this.#latestBlock) {
                    return;
                }
                const liveSpec = parseQueryTableBlock(this.#latestBlock);
                const liveColumns =
                    this.#latestColumns.length > 0
                        ? this.#latestColumns
                        : compileQueryTableSpec(liveSpec, {
                              activeSort: this.#activeSort,
                              selfEntityId: liveNom.file?.entity?.id ?? null,
                          }).columns;
                const liveItems = Array.isArray(this.#latestResult?.items)
                    ? this.#latestResult.items
                    : [];
                const liveNeedle = this.#quickFilter.trim().toLowerCase();
                const filteredItems =
                    liveNeedle.length === 0
                        ? liveItems
                        : liveItems.filter((hit) =>
                              matchesQuickFilter(hit, liveColumns, liveNeedle, liveNom)
                          );
                const toDisplay =
                    typeof liveNom.inlineToDisplayText === "function"
                        ? liveNom.inlineToDisplayText
                        : null;
                const md = serializeQueryResultsToMarkdown(liveColumns, filteredItems, toDisplay);
                void liveNom.onCopyText?.(md, "Markdown table");
            },
            title: "Copy results as Markdown table",
        });

        const refreshBtn = buildQueryActionButton(documentObject, {
            action: "refresh",
            label: "Refresh",
            onClick: () => {
                void this.#executeQuery();
            },
            title: "Refresh query results",
        });

        actions.append(filterInput, copyBtn, refreshBtn);

        if (!nom.readOnly) {
            const editBtn = buildQueryActionButton(documentObject, {
                action: "edit-query",
                label: "Edit",
                onClick: () => {
                    this.#context?.nom?.onStartEdit?.(null);
                },
                title: "Edit query definition",
            });
            actions.appendChild(editBtn);
        }

        header.append(titleGroup, actions);

        const noticeHost = documentObject.createElement("div");
        const bodyHost = documentObject.createElement("div");
        const footerHost = documentObject.createElement("div");
        root.append(header, noticeHost, bodyHost, footerHost);
        this.#host.replaceChildren(root);

        this.#restingRefs = {
            bodyHost,
            countPill,
            filterInput,
            footerHost,
            noticeHost,
            root,
            titleEl,
        };
        return this.#restingRefs;
    }

    #scheduleReactiveRefresh() {
        if (this.#disposed || this.#context?.nom?.isEditing) {
            return;
        }
        this.#cancelRefreshTimer();
        const globalObject = this.#context?.nom?.globalObject ?? globalThis;
        const setTimer =
            typeof globalObject.setTimeout === "function"
                ? globalObject.setTimeout.bind(globalObject)
                : globalThis.setTimeout.bind(globalThis);
        this.#refreshTimer = setTimer(() => {
            this.#refreshTimer = null;
            if (!this.#disposed && !this.#context?.nom?.isEditing) {
                void this.#executeQuery();
            }
        }, REACTIVE_REFRESH_DEBOUNCE_MS);
    }

    /**
     * Ignores `core:entity:updated` when a static `entityType` target is set, no link/backlink
     * filters are configured, and the event explicitly declares a different entity directive.
     * @param {unknown} payload Delivered event payload.
     * @returns {boolean}
     */
    #shouldIgnoreEntityUpdated(payload) {
        if (!this.#latestBlock) {
            return false;
        }
        const spec = parseQueryTableBlock(this.#latestBlock);
        const staticEntityType = spec.entityType.trim();
        if (staticEntityType.length === 0) {
            return false;
        }
        if (spec.linksTo.trim().length > 0 || spec.linkedFrom.trim().length > 0) {
            return false;
        }
        const eventDirective = extractEventDirective(payload);
        if (eventDirective === null) {
            return false;
        }
        return eventDirective !== staticEntityType;
    }

    /**
     * @param {NomPluginContext | null | undefined} context
     */
    #subscribeReactiveEvents(context) {
        if (typeof context?.onEvent !== "function") {
            return;
        }
        for (const topic of REACTIVE_TOPICS) {
            const unsubscribe = context.onEvent(topic, (payload) => {
                this.#handleReactiveEvent(topic, payload);
            });
            if (typeof unsubscribe === "function") {
                this.#eventDisposers.push(unsubscribe);
            }
        }
        const unsubscribePlugins = context.onEvent("plugins:changed", () => {
            this.#invalidatePluginCache();
        });
        if (typeof unsubscribePlugins === "function") {
            this.#eventDisposers.push(unsubscribePlugins);
        }
    }
}

/**
 * Disposes all mounted `<stratomicon-query-table-block>` instances during plugin unload.
 */
export function disposeAllQueryTableBlockElements() {
    for (const controller of [...ACTIVE_QUERY_TABLE_CONTROLLERS]) {
        controller.dispose();
    }
    ACTIVE_QUERY_TABLE_CONTROLLERS.clear();
}

/**
 * Registers `<stratomicon-query-table-block>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Host window or test global object.
 */
export function registerQueryTableBlockElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(QUERY_TABLE_TAG_NAME)) {
        return;
    }
    const BaseElement = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement));

    class StratomiconQueryTableBlock extends BaseElement {
        disconnectedCallback() {
            HOST_CONTROLLERS.get(this)?.dispose();
        }

        dispose() {
            HOST_CONTROLLERS.get(this)?.dispose();
        }

        /**
         * @param {NomPluginContext} context Frozen plugin + `.nom` context.
         */
        setPluginContext(context) {
            getOrCreateController(this).setPluginContext(context);
        }

        /**
         * @param {NomHandlerViewContext} nextNomContext Updated block AST and edit flags.
         */
        updateNomContext(nextNomContext) {
            HOST_CONTROLLERS.get(this)?.updateNomContext(nextNomContext);
        }
    }

    registry.define(QUERY_TABLE_TAG_NAME, StratomiconQueryTableBlock);
}

/**
 * Extracts an explicit entity directive string from a `core:entity:updated` envelope or payload.
 * Returns `null` when omitted so callers conservatively refresh.
 * @param {unknown} payload Event envelope or detail object.
 * @returns {string | null}
 */
function extractEventDirective(payload) {
    if (!payload || typeof payload !== "object") {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (payload);
    const nested =
        record.event && typeof record.event === "object"
            ? /** @type {Record<string, unknown>} */ (record.event)
            : null;
    const candidates = [
        nested?.entityDirective,
        nested?.directive,
        record.entityDirective,
        record.directive,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim().length > 0) {
            return candidate.trim();
        }
    }
    return null;
}

/**
 * @param {HTMLElement} host
 * @returns {QueryTableBlockController}
 */
function getOrCreateController(host) {
    let controller = HOST_CONTROLLERS.get(host);
    if (!controller) {
        controller = new QueryTableBlockController(host);
        HOST_CONTROLLERS.set(host, controller);
    }
    return controller;
}
