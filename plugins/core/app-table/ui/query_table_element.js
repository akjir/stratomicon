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
    buildQueryBadge,
    buildQueryBanner,
    buildQueryEmptyState,
    buildQuerySearchInput,
    extractQueryErrorCode,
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
    /** @type {(() => void) | null} */
    #cancelRefreshTimer = null;
    /** @type {NomPluginContext | null} */
    #context = null;
    /** @type {string | null} */
    #currentCursor = null;
    /** @type {Array<string | null>} */
    #cursorHistory = [];
    /** @type {boolean} */
    #dirtyWhileEditing = false;
    /** @type {boolean} */
    #dirtyWhileHidden = false;
    /** @type {boolean} */
    #disposed = false;
    /** @type {string | null} */
    #editingBlockId = null;
    /** @type {ReturnType<typeof mountQueryTableEditorView> | null} */
    #editorHandle = null;
    /** @type {unknown} */
    #error = null;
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
    /** @type {ReturnType<typeof createQueryElementScope> | null} */
    #lifecycleScope = null;
    /** @type {boolean} */
    #loading = false;
    /** @type {NomBlock | null} */
    #mountedEditBlock = null;
    /** @type {number} */
    #pluginsCacheVersion = 0;
    /** @type {string} */
    #quickFilter = "";
    /** @type {number} */
    #requestGeneration = 0;
    /** @type {{ bodyHost: HTMLElement, countPill: HTMLElement, filterSearch: ReturnType<typeof buildQuerySearchInput>, footerHost: HTMLElement, noticeHost: HTMLElement, root: HTMLElement, titleEl: HTMLElement } | null} */
    #restingRefs = null;
    /** @type {ReturnType<typeof createQueryElementScope> | null} */
    #restingScope = null;
    /** @type {boolean} */
    #tileHidden = false;
    /** @type {(() => void) | null} */
    #tileVisibilityCleanup = null;
    /** @type {EventTarget | null} */
    #tileVisibilityTarget = null;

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
        this.#clearRefreshTimer();
        this.#disposeTileVisibility();
        this.#disposeRestingScope();
        this.#disposeEditor();
        this.#invalidatePluginCache();
        if (this.#lifecycleScope !== null) {
            const scope = this.#lifecycleScope;
            this.#lifecycleScope = null;
            scope.dispose();
        }
        this.#context = null;
        this.#dirtyWhileEditing = false;
        this.#dirtyWhileHidden = false;
        this.#latestBlock = null;
        this.#latestResult = null;
        this.#restingRefs = null;
        this.#tileHidden = false;
    }

    /**
     * Re-binds enclosing tile visibility observation when the custom element enters the DOM.
     */
    handleConnected() {
        if (!this.#disposed && this.#context !== null && this.#lifecycleScope !== null) {
            this.#bindTileVisibility();
        }
    }

    /**
     * Receives the initial frozen `NomPluginContext` from `shell.nomViews`.
     * @param {NomPluginContext} context Frozen plugin + `.nom` context.
     */
    setPluginContext(context) {
        this.#clearRefreshTimer();
        this.#disposeTileVisibility();
        this.#disposeRestingScope();
        if (this.#lifecycleScope !== null) {
            const previousScope = this.#lifecycleScope;
            this.#lifecycleScope = null;
            previousScope.dispose();
        }
        if (!context || context.signal?.aborted) {
            this.dispose();
            return;
        }
        this.#disposed = false;
        this.#context = context;
        this.#dirtyWhileHidden = false;
        this.#tileHidden = false;
        ACTIVE_QUERY_TABLE_CONTROLLERS.add(this);

        const scope = createQueryElementScope(
            context.ui,
            context.signal ?? null,
            context.nom?.globalObject ?? globalThis
        );
        this.#lifecycleScope = scope;
        scope.add(() => {
            if (this.#lifecycleScope === scope) {
                this.dispose();
            }
        });
        this.#bindTileVisibility();
        this.#subscribeReactiveEvents(context, scope);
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

    #bindTileVisibility() {
        const target = resolveTileVisibilityTarget(this.#host);
        if (target === this.#tileVisibilityTarget && this.#tileVisibilityCleanup !== null) {
            return;
        }
        this.#disposeTileVisibility();
        this.#tileVisibilityTarget = target;
        this.#tileHidden = isEnclosingTileHidden(this.#host);
        this.#tileVisibilityCleanup = observeQueryTileVisibility(
            this.#context?.ui,
            target,
            {
                onVisibilityChange: (visible) => {
                    this.#handleTileVisibilityChange(visible);
                },
                signal: this.#lifecycleScope?.signal ?? null,
            }
        );
    }

    #clearRefreshTimer() {
        if (this.#cancelRefreshTimer !== null) {
            const cancel = this.#cancelRefreshTimer;
            this.#cancelRefreshTimer = null;
            cancel();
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

    #disposeRestingScope() {
        if (this.#restingScope !== null) {
            const scope = this.#restingScope;
            this.#restingScope = null;
            scope.dispose();
        }
    }

    #disposeTileVisibility() {
        if (this.#tileVisibilityCleanup !== null) {
            const cleanup = this.#tileVisibilityCleanup;
            this.#tileVisibilityCleanup = null;
            cleanup();
        }
        this.#tileVisibilityTarget = null;
    }

    async #executeQuery() {
        const context = this.#context;
        const nom = context?.nom ?? null;
        const block = this.#latestBlock;
        if (this.#disposed || !context || !nom || !block || nom.isEditing) {
            return;
        }

        const spec = parseQueryTableBlock(block);
        const target = spec.target === "blocks" ? "blocks" : "entities";
        const hasViewRef = spec.viewRef.length > 0;

        const transport = context.transport;
        if (typeof transport?.queryVault !== "function") {
            this.#loading = false;
            this.#error = new Error("Vault query transport is unavailable.");
            emitTableLog(
                context.log,
                "error",
                "table.query_failed",
                { code: "transport_unavailable", hasViewRef, target },
                "Vault query transport is unavailable."
            );
            this.#renderRestingSurface();
            return;
        }

        this.#requestGeneration += 1;
        const generation = this.#requestGeneration;
        const capturedVaultEpoch = nom.vaultEpoch ?? null;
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
            if (hasViewRef && typeof transport.listPlugins === "function") {
                /** @type {Array<PluginDescriptor>} */
                let plugins;
                try {
                    plugins = await this.#loadPluginsCached(transport, capturedVaultEpoch);
                } catch (pluginError) {
                    if (isStale()) {
                        return;
                    }
                    emitTableLog(
                        context.log,
                        "warn",
                        "table.plugins_list_failed",
                        {
                            code: extractQueryErrorCode(pluginError),
                            hasViewRef: true,
                            target,
                        },
                        "Failed to list plugins for query table view reference."
                    );
                    this.#loading = false;
                    this.#error = pluginError;
                    this.#renderRestingSurface();
                    return;
                }
                if (isStale()) {
                    return;
                }
                baseViewSpec = resolveViewRefFromPlugins(plugins, spec.viewRef);
                if (baseViewSpec === null) {
                    extraWarnings.push(`Referenced declarative view "${spec.viewRef}" is not active.`);
                    emitTableLog(
                        context.log,
                        "warn",
                        "table.view_ref_missing",
                        {
                            code: "view_ref_missing",
                            hasViewRef: true,
                            target,
                        },
                        "Referenced declarative view is not active."
                    );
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
                    emitTableLog(
                        context.log,
                        "error",
                        "table.cursor_reset_failed",
                        {
                            code: extractQueryErrorCode(retryError),
                            hasViewRef,
                            target,
                        },
                        "Vault query failed after resetting invalid pagination cursor."
                    );
                    this.#loading = false;
                    this.#error = retryError;
                    this.#renderRestingSurface();
                    return;
                }
            }
            emitTableLog(
                context.log,
                isIndexDegradedError(error) ? "warn" : "error",
                "table.query_failed",
                {
                    code: extractQueryErrorCode(error),
                    hasViewRef,
                    target,
                },
                "Vault query execution failed."
            );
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
        if (this.#tileHidden) {
            this.#dirtyWhileHidden = true;
            return;
        }
        this.#scheduleReactiveRefresh();
    }

    /**
     * Tracks enclosing tile visibility changes, pausing debounced queries while hidden and
     * flushing once when restored if vault events arrived off-screen.
     * @param {boolean} visible True when the enclosing tile is visible.
     */
    #handleTileVisibilityChange(visible) {
        if (this.#disposed) {
            return;
        }
        const nextHidden = !visible;
        this.#tileHidden = nextHidden;
        if (nextHidden) {
            if (this.#cancelRefreshTimer !== null) {
                this.#clearRefreshTimer();
                this.#dirtyWhileHidden = true;
            }
            return;
        }
        if (this.#dirtyWhileHidden) {
            this.#dirtyWhileHidden = false;
            if (!this.#context?.nom?.isEditing) {
                void this.#executeQuery();
            }
        }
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
        } catch (error) {
            if (this.#disposed || this.#editorHandle !== editorHandle) {
                return;
            }
            const spec = this.#latestBlock ? parseQueryTableBlock(this.#latestBlock) : null;
            emitTableLog(
                this.#context?.log,
                "warn",
                "table.plugins_list_failed",
                {
                    code: extractQueryErrorCode(error),
                    hasViewRef: Boolean(spec && spec.viewRef.length > 0),
                    target: spec?.target === "blocks" ? "blocks" : "entities",
                },
                "Failed to list plugins for query table view picker."
            );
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
            this.#disposeRestingScope();
            this.#restingRefs = null;
            this.#host.replaceChildren();
            return;
        }
        const documentObject = this.#host.ownerDocument ?? globalThis.document;
        const block = nom.block;
        this.#latestBlock = block;

        if (nom.isEditing && !nom.readOnly) {
            if (this.#cancelRefreshTimer !== null) {
                this.#dirtyWhileEditing = true;
                this.#clearRefreshTimer();
            }
            this.#disposeRestingScope();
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
            if (this.#tileHidden) {
                this.#dirtyWhileHidden = true;
                this.#renderRestingSurface();
                return;
            }
            void this.#executeQuery();
            return;
        }
        if (this.#dirtyWhileEditing) {
            this.#dirtyWhileEditing = false;
            if (this.#tileHidden) {
                this.#dirtyWhileHidden = true;
                this.#renderRestingSurface();
                return;
            }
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
        const ui = this.#context.ui ?? null;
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
        refs.filterSearch.input.setAttribute("aria-label", `Filter ${title}`);
        if (refs.filterSearch.input.value !== this.#quickFilter) {
            refs.filterSearch.setValue(this.#quickFilter);
        }

        const noticeNodes = [];
        if (this.#latestWarnings.length > 0) {
            noticeNodes.push(
                buildQueryBanner(documentObject, ui, {
                    className: "query-table-notice query-table-notice-warn",
                    message: this.#latestWarnings.join(" "),
                    tone: "warn",
                })
            );
        }
        refs.noticeHost.replaceChildren(...noticeNodes);

        if (this.#error !== null) {
            const isDegraded = isIndexDegradedError(this.#error);
            const errorBox = buildQueryBanner(documentObject, ui, {
                className: isDegraded
                    ? "query-table-notice query-table-notice-warn"
                    : "query-table-notice query-table-notice-error",
                message: isDegraded
                    ? "The local SQLite index is rebuilding or degraded. Retry once indexing finishes."
                    : formatQueryError(this.#error),
                tone: isDegraded ? "warn" : "danger",
            });
            refs.bodyHost.replaceChildren(errorBox);
        } else if (this.#loading && this.#latestResult === null) {
            refs.bodyHost.replaceChildren(
                buildQueryEmptyState(documentObject, ui, {
                    className: "query-table-empty",
                    title: "Loading query results...",
                })
            );
        } else if (visibleItems.length === 0) {
            refs.bodyHost.replaceChildren(
                buildQueryEmptyState(documentObject, ui, {
                    className: "query-table-empty",
                    title: needle.length > 0 ? "No matching rows for filter." : "No matching items.",
                })
            );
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
                    renderQueryCell(documentObject, nom, td, hit, column, navTarget, ui);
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

        this.#disposeRestingScope();
        const restingScope = createQueryElementScope(
            this.#context?.ui,
            this.#lifecycleScope?.signal ?? null,
            this.#context?.nom?.globalObject ?? globalThis
        );
        this.#restingScope = restingScope;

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
        const countPill = buildQueryBadge(documentObject, this.#context?.ui, {
            className: "query-table-count-pill",
            label: "0",
            tabular: true,
            tone: "neutral",
        });
        titleGroup.append(titleEl, countPill);

        const actions = documentObject.createElement("div");
        actions.className = "query-table-actions";

        const filterSearch = buildQuerySearchInput(documentObject, this.#context?.ui, {
            ariaLabel: `Filter ${title}`,
            onInput: (nextValue) => {
                if (this.#quickFilter === nextValue) {
                    return;
                }
                this.#quickFilter = nextValue;
                this.#renderRestingSurface();
            },
            placeholder: "Filter...",
            signal: restingScope.signal,
            value: this.#quickFilter,
        });
        restingScope.add(() => filterSearch.dispose());
        restingScope.on(filterSearch.root, "click", (event) => event.stopPropagation());
        restingScope.on(filterSearch.root, "mousedown", (event) => event.stopPropagation());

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

        actions.append(filterSearch.root, copyBtn, refreshBtn);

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
            filterSearch,
            footerHost,
            noticeHost,
            root,
            titleEl,
        };
        return this.#restingRefs;
    }

    #scheduleReactiveRefresh() {
        if (this.#disposed || this.#context?.nom?.isEditing || this.#lifecycleScope === null) {
            return;
        }
        if (this.#tileHidden) {
            this.#dirtyWhileHidden = true;
            return;
        }
        this.#clearRefreshTimer();
        this.#cancelRefreshTimer = this.#lifecycleScope.timeout(() => {
            this.#cancelRefreshTimer = null;
            if (this.#disposed || this.#context?.nom?.isEditing) {
                return;
            }
            if (this.#tileHidden) {
                this.#dirtyWhileHidden = true;
                return;
            }
            void this.#executeQuery();
        }, resolveReactiveDebounceMs(this.#context));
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
     * @param {ReturnType<typeof createQueryElementScope>} scope
     */
    #subscribeReactiveEvents(context, scope) {
        if (typeof context?.onEvent !== "function") {
            return;
        }
        for (const topic of REACTIVE_TOPICS) {
            scope.add(
                context.onEvent(topic, (payload) => {
                    this.#handleReactiveEvent(topic, payload);
                })
            );
        }
        scope.add(
            context.onEvent("plugins:changed", () => {
                this.#invalidatePluginCache();
            })
        );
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
        connectedCallback() {
            HOST_CONTROLLERS.get(this)?.handleConnected();
        }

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
 * Creates a disposable scope delegating to `ui.dom.createDisposableScope` when available,
 * with a lightweight fallback for bare unit-test harnesses.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {AbortSignal | null | undefined} parentSignal Optional parent abort signal.
 * @param {StratomiconGlobalObject & Record<string, any>} globalObject Fallback timer host.
 */
function createQueryElementScope(ui, parentSignal, globalObject) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal ?? null);
    }
    const controller = new AbortController();
    /** @type {Set<() => void>} */
    const cleanups = new Set();
    /** @type {Set<ReturnType<typeof setTimeout>>} */
    const activeTimers = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    const setTimer =
        typeof globalObject?.setTimeout === "function"
            ? globalObject.setTimeout.bind(globalObject)
            : globalThis.setTimeout.bind(globalThis);
    const clearTimerHost =
        typeof globalObject?.clearTimeout === "function"
            ? globalObject.clearTimeout.bind(globalObject)
            : globalThis.clearTimeout.bind(globalThis);
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        for (const timerId of [...activeTimers]) {
            clearTimerHost(timerId);
        }
        activeTimers.clear();
        controller.abort();
        for (const cleanup of [...cleanups].reverse()) {
            try {
                cleanup();
            } catch {
                // Isolate individual cleanup errors during teardown.
            }
        }
        cleanups.clear();
    };
    if (disposed) {
        controller.abort();
    } else if (typeof parentSignal?.addEventListener === "function") {
        parentSignal.addEventListener("abort", dispose, { once: true });
        cleanups.add(() => parentSignal.removeEventListener("abort", dispose));
    }
    return {
        add(cleanup) {
            if (typeof cleanup !== "function") {
                return () => {};
            }
            if (disposed) {
                cleanup();
                return () => {};
            }
            cleanups.add(cleanup);
            return () => {
                if (cleanups.delete(cleanup)) {
                    cleanup();
                }
            };
        },
        dispose,
        on(target, eventType, listener) {
            if (disposed || typeof target?.addEventListener !== "function") {
                return () => {};
            }
            target.addEventListener(eventType, listener);
            return this.add(() => target.removeEventListener?.(eventType, listener));
        },
        signal: controller.signal,
        timeout(callback, delayMs) {
            if (disposed || typeof callback !== "function") {
                return () => {};
            }
            const timerId = setTimer(() => {
                activeTimers.delete(timerId);
                if (!disposed) {
                    callback();
                }
            }, delayMs);
            activeTimers.add(timerId);
            return () => {
                if (activeTimers.delete(timerId)) {
                    clearTimerHost(timerId);
                }
            };
        },
    };
}

/**
 * Emits a structured `app-table` diagnostic log entry safely without throwing or unhandled rejections.
 * @param {Partial<PluginLogApi> | null | undefined} log Scoped plugin log API.
 * @param {"error" | "info" | "warn"} level Severity level.
 * @param {string} event Structured event name.
 * @param {Record<string, unknown>} fields Sanitized metadata fields.
 * @param {string} message Human-readable summary.
 */
function emitTableLog(log, level, event, fields, message) {
    const emitter = log?.[level];
    if (typeof emitter !== "function") {
        return;
    }
    try {
        void Promise.resolve(emitter.call(log, event, fields, message)).catch(() => {});
    } catch {
        // Never allow diagnostic logging failures to interrupt table rendering.
    }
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

/**
 * Returns true when `host` currently resides inside a hidden `.tile-window` container.
 * @param {HTMLElement} host Custom element host node.
 * @returns {boolean}
 */
function isEnclosingTileHidden(host) {
    const tileWindow =
        typeof host?.closest === "function" ? host.closest(".tile-window") : null;
    if (!tileWindow) {
        return false;
    }
    return Boolean(
        tileWindow.classList?.contains("is-hidden-tile") ||
            tileWindow.getAttribute?.("aria-hidden") === "true"
    );
}

/**
 * Observes `stratomicon:tile-visibility` using `ui.dom.observeTileVisibility` when available,
 * falling back to a direct scoped listener for minimal harnesses.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {EventTarget | null | undefined} target Enclosing `.tile-window-surface` or host node.
 * @param {{ onVisibilityChange: (visible: boolean) => void, signal?: AbortSignal | null }} options Observer bindings.
 * @returns {() => void}
 */
function observeQueryTileVisibility(ui, target, options) {
    if (!target || typeof target.addEventListener !== "function") {
        return () => {};
    }
    if (typeof ui?.dom?.observeTileVisibility === "function") {
        const handle = ui.dom.observeTileVisibility(target, {
            onVisibilityChange: options.onVisibilityChange,
            signal: options.signal ?? null,
        });
        return () => handle.dispose();
    }
    const listener = (event) => {
        const detail = /** @type {{ hidden?: unknown, visible?: unknown } | null} */ (
            /** @type {CustomEvent} */ (event)?.detail ?? null
        );
        const visible =
            detail !== null && typeof detail.visible === "boolean"
                ? detail.visible
                : detail !== null && typeof detail.hidden === "boolean"
                  ? !detail.hidden
                  : true;
        options.onVisibilityChange(visible);
    };
    target.addEventListener("stratomicon:tile-visibility", listener);
    return () => {
        target.removeEventListener?.("stratomicon:tile-visibility", listener);
    };
}

/**
 * Resolves the reactive refresh debounce delay, honoring an optional finite non-negative test
 * override on `context.nom.reactiveRefreshDebounceMs`.
 * @param {NomPluginContext | null | undefined} context Active plugin context.
 * @returns {number}
 */
function resolveReactiveDebounceMs(context) {
    const candidate = context?.nom?.reactiveRefreshDebounceMs;
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
        return candidate;
    }
    return REACTIVE_REFRESH_DEBOUNCE_MS;
}

/**
 * Resolves the enclosing `.tile-window-surface` that receives `stratomicon:tile-visibility` events,
 * falling back to `host` when mounted standalone.
 * @param {HTMLElement} host Custom element host node.
 * @returns {EventTarget}
 */
function resolveTileVisibilityTarget(host) {
    if (typeof host?.closest === "function") {
        const surface = host.closest(".tile-window-surface");
        if (surface) {
            return surface;
        }
    }
    return host;
}
