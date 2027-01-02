// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Custom Web Component `<stratomicon-table-block>` rendering `app-table::table` blocks as
 * Canonical Framed Block Cards in resting view and launching the Live-Preview table editor
 * (`table_editor_view.js`) in inline Edit mode.
 */

import { appendRenderedCellText, mountTableEditorView } from "./table_editor_view.js";
import { serializeMarkdownTable } from "./table_markdown.js";
import {
    getColumnCount,
    parseTableBlock,
    serializeTableBlock,
} from "./table_model.js";

export const TABLE_BLOCK_TAG_NAME = "stratomicon-table-block";

/** @type {Set<TableBlockController>} */
const ACTIVE_TABLE_CONTROLLERS = new Set();

/** @type {WeakMap<HTMLElement, TableBlockController>} */
const HOST_CONTROLLERS = new WeakMap();

/**
 * Lifecycle controller attached to each `<stratomicon-table-block>` host element.
 */
class TableBlockController {
    /** @type {HTMLElement} */
    #host;
    /** @type {NomPluginContext | null} */
    #context = null;
    /** @type {string | null} */
    #editingBlockId = null;
    /** @type {ReturnType<typeof mountTableEditorView> | null} */
    #editorHandle = null;
    /** @type {boolean} */
    #expandedFreshBlock = false;
    /** @type {NomBlock | null} */
    #latestBlock = null;
    /** @type {ReturnType<typeof createElementScope> | null} */
    #lifecycleScope = null;
    /** @type {NomBlock | null} */
    #mountedEditBlock = null;
    /** @type {ReturnType<typeof createElementScope> | null} */
    #restingScope = null;

    /**
     * @param {HTMLElement} host Custom element host node.
     */
    constructor(host) {
        this.#host = host;
    }

    /**
     * Cleans up mounted editor state and lifecycle signal handlers.
     */
    dispose() {
        ACTIVE_TABLE_CONTROLLERS.delete(this);
        this.#disposeEditor();
        this.#disposeRestingScope();
        if (this.#lifecycleScope !== null) {
            const scope = this.#lifecycleScope;
            this.#lifecycleScope = null;
            scope.dispose();
        }
        this.#context = null;
        this.#latestBlock = null;
    }

    /**
     * Receives the initial frozen `NomPluginContext` from `shell.nomViews`.
     * @param {NomPluginContext} context Frozen plugin + `.nom` context.
     */
    setPluginContext(context) {
        if (this.#lifecycleScope !== null) {
            const previousScope = this.#lifecycleScope;
            this.#lifecycleScope = null;
            previousScope.dispose();
        }
        if (!context || context.signal?.aborted) {
            this.dispose();
            return;
        }
        this.#context = context;
        ACTIVE_TABLE_CONTROLLERS.add(this);
        const scope = createElementScope(context.ui, context.signal ?? null);
        this.#lifecycleScope = scope;
        scope.add(() => {
            if (this.#lifecycleScope === scope) {
                this.dispose();
            }
        });
        this.#renderFromContext(context.nom ?? null);
    }

    /**
     * Handles incremental `.nom` context updates without tearing down an active cell edit session.
     * @param {NomHandlerViewContext} nextNomContext Updated block AST and edit flags.
     */
    updateNomContext(nextNomContext) {
        if (this.#context === null) {
            return;
        }
        this.#context = Object.freeze({
            ...this.#context,
            nom: Object.freeze({ ...nextNomContext }),
        });
        this.#renderFromContext(this.#context.nom);
    }

    #disposeEditor() {
        if (this.#editorHandle !== null) {
            this.#editorHandle.dispose();
            this.#editorHandle = null;
        }
        this.#editingBlockId = null;
        this.#expandedFreshBlock = false;
        this.#mountedEditBlock = null;
    }

    #disposeRestingScope() {
        if (this.#restingScope !== null) {
            const scope = this.#restingScope;
            this.#restingScope = null;
            scope.dispose();
        }
    }

    /**
     * @param {Readonly<NomHandlerViewContext> | null} nom
     */
    #renderFromContext(nom) {
        if (!nom || !nom.block) {
            this.#disposeEditor();
            this.#disposeRestingScope();
            this.#host.replaceChildren();
            return;
        }
        const documentObject = this.#host.ownerDocument ?? globalThis.document;
        const block = nom.block;
        this.#latestBlock = block;

        if (nom.isEditing && !nom.readOnly) {
            this.#disposeRestingScope();
            nom.onRegisterCardChrome?.("default");
            nom.onRegisterCommitMode?.("ctrl-enter");

            if (this.#editorHandle !== null && this.#editingBlockId === block.id) {
                if (block !== this.#mountedEditBlock) {
                    this.#mountedEditBlock = block;
                    this.#latestBlock = block;
                    this.#editorHandle.syncExternalModel(parseTableBlock(block), nom);
                }
                return;
            }

            this.#disposeEditor();
            const isFreshEmpty =
                (block.modified === null || block.modified === undefined) &&
                (!Array.isArray(block.children) || block.children.length === 0);
            const initialModel = parseTableBlock(block, { expandFreshDefault: true });
            this.#editingBlockId = block.id;
            this.#mountedEditBlock = block;

            if (isFreshEmpty && !this.#expandedFreshBlock) {
                this.#expandedFreshBlock = true;
                const seededBlock = serializeTableBlock(block, initialModel);
                this.#latestBlock = seededBlock;
                this.#mountedEditBlock = seededBlock;
                nom.onInputBlock?.(seededBlock);
            }

            this.#editorHandle = mountTableEditorView(this.#host, {
                clipboard: this.#context?.clipboard ?? null,
                documentObject,
                initialFocusHint: nom.focusHint ?? null,
                initialModel,
                log: this.#context?.log ?? null,
                nom,
                onModelChange: (nextModel) => {
                    const baseBlock = this.#latestBlock ?? block;
                    const serialized = serializeTableBlock(baseBlock, nextModel);
                    this.#latestBlock = serialized;
                    this.#mountedEditBlock = serialized;
                    (this.#context?.nom ?? nom).onInputBlock?.(serialized);
                },
            });
            return;
        }

        this.#disposeEditor();
        nom.onRegisterCardChrome?.("framed");
        this.#renderRestingCard(documentObject, nom, block);
    }

    /**
     * @param {Document} documentObject
     * @param {Readonly<NomHandlerViewContext>} nom
     * @param {NomBlock} block
     */
    #renderRestingCard(documentObject, nom, block) {
        this.#disposeRestingScope();
        const restingScope = createElementScope(
            this.#context?.ui,
            this.#lifecycleScope?.signal ?? null
        );
        this.#restingScope = restingScope;
        const model = parseTableBlock(block);
        const colCount = getColumnCount(model);
        const container = documentObject.createElement("div");
        container.className = "table-block-resting";
        container.setAttribute("data-table-has-header", String(model.hasHeader));

        const topChrome = documentObject.createElement("div");
        topChrome.className =
            model.caption.trim().length > 0
                ? "table-block-header table-block-header-with-caption"
                : "table-block-header table-block-header-overlay";

        if (model.caption.trim().length > 0) {
            const captionEl = documentObject.createElement("div");
            captionEl.className = "table-block-caption";
            appendRenderedCellText(documentObject, nom, captionEl, model.caption.trim());
            topChrome.appendChild(captionEl);
        }

        const copyButton = documentObject.createElement("button");
        copyButton.type = "button";
        copyButton.className = "btn btn-xs btn-ghost table-copy-btn";
        copyButton.title = "Copy as Markdown table";
        copyButton.setAttribute("aria-label", "Copy as Markdown table");
        copyButton.setAttribute("data-table-action", "copy-markdown");
        if (typeof nom.createIcon === "function") {
            copyButton.appendChild(nom.createIcon("copy", "table-btn-icon"));
        }
        const copyLabel = documentObject.createElement("span");
        copyLabel.textContent = "Copy";
        copyButton.appendChild(copyLabel);
        restingScope.on(copyButton, "click", (event) => {
            event.stopPropagation();
            const markdown = serializeMarkdownTable(model);
            void nom.onCopyText?.(markdown, "Markdown table");
        });
        topChrome.appendChild(copyButton);
        container.appendChild(topChrome);

        const scrollWrap = documentObject.createElement("div");
        scrollWrap.className = "table-block-scroll";

        const table = documentObject.createElement("table");
        table.className = "table-block-table";

        if (model.hasHeader) {
            const thead = documentObject.createElement("thead");
            const tr = documentObject.createElement("tr");
            for (let col = 0; col < colCount; col += 1) {
                const alignment = model.align[col] ?? "left";
                const th = documentObject.createElement("th");
                th.scope = "col";
                th.className = alignment === "right" ? "table-block-th skit-tabular" : "table-block-th";
                th.setAttribute("data-align", alignment);
                th.setAttribute("data-cell-section", "header");
                th.setAttribute("data-cell-row", "0");
                th.setAttribute("data-cell-col", String(col));
                const cellText = model.header[col] ?? "";
                if (cellText.length > 0) {
                    appendRenderedCellText(documentObject, nom, th, cellText);
                } else {
                    th.textContent = "\u00A0";
                }
                tr.appendChild(th);
            }
            thead.appendChild(tr);
            table.appendChild(thead);
        }

        const tbody = documentObject.createElement("tbody");
        for (let rowIndex = 0; rowIndex < model.rows.length; rowIndex += 1) {
            const tr = documentObject.createElement("tr");
            const row = model.rows[rowIndex];
            for (let col = 0; col < colCount; col += 1) {
                const alignment = model.align[col] ?? "left";
                const td = documentObject.createElement("td");
                td.className = alignment === "right" ? "table-block-td skit-tabular" : "table-block-td";
                td.setAttribute("data-align", alignment);
                td.setAttribute("data-cell-section", "body");
                td.setAttribute("data-cell-row", String(rowIndex));
                td.setAttribute("data-cell-col", String(col));
                const cellText = row[col] ?? "";
                if (cellText.length > 0) {
                    appendRenderedCellText(documentObject, nom, td, cellText);
                } else {
                    td.textContent = "\u00A0";
                }
                tr.appendChild(td);
            }
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        if (!nom.readOnly) {
            restingScope.on(table, "click", (event) => {
                if (isInteractiveTarget(event.target, container)) {
                    return;
                }
                if (typeof nom.hasSelectedText === "function" && nom.hasSelectedText()) {
                    return;
                }
                const cell = findRestingTableCell(event.target, table);
                if (cell === null) {
                    return;
                }
                event.stopPropagation();
                nom.onStartEdit?.(cell);
            });
        }
        scrollWrap.appendChild(table);
        container.appendChild(scrollWrap);
        this.#host.replaceChildren(container);
    }
}

/**
 * Disposes all live `<stratomicon-table-block>` instances during plugin unload.
 */
export function disposeAllTableBlockElements() {
    for (const controller of [...ACTIVE_TABLE_CONTROLLERS]) {
        controller.dispose();
    }
    ACTIVE_TABLE_CONTROLLERS.clear();
}

/**
 * Registers `<stratomicon-table-block>` idempotently in `globalObject.customElements`.
 * @param {StratomiconGlobalObject} [globalObject] Host window or test global object.
 */
export function registerTableBlockElement(globalObject = globalThis) {
    const registry = globalObject?.customElements;
    const rawBaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof rawBaseElement !== "function") {
        return;
    }
    if (typeof registry.get === "function" && registry.get(TABLE_BLOCK_TAG_NAME)) {
        return;
    }
    const BaseElement = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (rawBaseElement));

    class StratomiconTableBlock extends BaseElement {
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

    registry.define(TABLE_BLOCK_TAG_NAME, StratomiconTableBlock);
}

/**
 * Creates a disposable listener scope delegating to `ui.dom.createDisposableScope` when available,
 * with a lightweight fallback for bare unit-test harnesses.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional UI kit namespace.
 * @param {AbortSignal | null | undefined} parentSignal Optional parent abort signal.
 */
function createElementScope(ui, parentSignal) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal ?? null);
    }
    const controller = new AbortController();
    /** @type {Set<() => void>} */
    const cleanups = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        controller.abort();
        for (const cleanup of [...cleanups].reverse()) {
            cleanup();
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
    };
}

/**
 * Resolves the clicked resting table cell coordinates by walking up to `table`.
 * @param {EventTarget | null} target Click target node.
 * @param {HTMLTableElement} table Enclosing resting table element.
 * @returns {{ col: number, row: number, section: "body" | "header" } | null}
 */
function findRestingTableCell(target, table) {
    let current = /** @type {Node | null} */ (target);
    while (current && current !== table) {
        const element = /** @type {HTMLElement} */ (current);
        const section = element.getAttribute?.("data-cell-section");
        if (section === "header" || section === "body") {
            const row = Number.parseInt(element.getAttribute("data-cell-row") ?? "", 10);
            const col = Number.parseInt(element.getAttribute("data-cell-col") ?? "", 10);
            if (Number.isSafeInteger(row) && row >= 0 && Number.isSafeInteger(col) && col >= 0) {
                return { col, row, section };
            }
        }
        current = current.parentNode ?? null;
    }
    return null;
}

/**
 * @param {HTMLElement} host
 * @returns {TableBlockController}
 */
function getOrCreateController(host) {
    let controller = HOST_CONTROLLERS.get(host);
    if (!controller) {
        controller = new TableBlockController(host);
        HOST_CONTROLLERS.set(host, controller);
    }
    return controller;
}

/**
 * Returns true when `target` is an interactive link or button inside `boundary`.
 * @param {EventTarget | null} target Event target node.
 * @param {HTMLElement} boundary Outer resting container.
 * @returns {boolean}
 */
function isInteractiveTarget(target, boundary) {
    let current = /** @type {Node | null} */ (target);
    while (current && current !== boundary) {
        const tag = /** @type {HTMLElement} */ (current).tagName;
        if (tag === "A" || tag === "BUTTON" || tag === "INPUT" || tag === "TEXTAREA") {
            return true;
        }
        current = current.parentNode;
    }
    return false;
}
