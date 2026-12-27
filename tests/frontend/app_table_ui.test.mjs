// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * DOM, interaction, XSS, lifecycle, and reactive query tests for `app-table` Web Components:
 * - `<stratomicon-table-block>` resting Framed Block Card, header-less rendering, inline links,
 *   Live-Preview active-cell editor, keyboard navigation, `+` rails, grip menus, Markdown paste
 * - `<stratomicon-query-table-block>` live `queryVault` with `selectBlockFields` and `links_to self`,
 *   clickable navigation, column sort, quick filter, pagination, `index_degraded`, debounced
 *   `onEvent` refresh, visual query builder, and leak-free disposal
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    APP_TABLE_BLOCK_DIRECTIVE,
    APP_TABLE_QUERY_BLOCK_DIRECTIVE,
    QUERY_TABLE_TAG_NAME,
    TABLE_BLOCK_TAG_NAME,
    disposePluginRuntime,
    registerNomComponents,
} from "../../plugins/core/app-table/ui/app-table.js";
import {
    createMockDocument,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSafeTestTimers } from "./helpers/shell_harness.mjs";

function makeMockRenderInline(documentObject, onNavigateEntity) {
    return (input) => {
        const fragment = documentObject.createDocumentFragment();
        const match = /\[\[([0-9A-Za-z]{10})\|([^\]]+)\]\]/.exec(input);
        if (match) {
            const before = input.slice(0, match.index);
            if (before) {
                fragment.appendChild(documentObject.createTextNode(before));
            }
            const btn = documentObject.createElement("button");
            btn.type = "button";
            btn.className = "inline-link-chip";
            btn.textContent = match[2];
            btn.addEventListener("click", (event) => {
                event.stopPropagation();
                onNavigateEntity?.(match[1], null);
            });
            fragment.appendChild(btn);
            const after = input.slice(match.index + match[0].length);
            if (after) {
                fragment.appendChild(documentObject.createTextNode(after));
            }
            return fragment;
        }
        fragment.appendChild(documentObject.createTextNode(input));
        return fragment;
    };
}

function makeTableBlockContext(documentObject, globalObject, overrides = {}) {
    const chromes = [];
    const commitModes = [];
    const inputs = [];
    const copied = [];
    const startedEdits = [];
    const navigated = [];
    const registeredFields = [];
    let formatHandler = null;
    const abortController = new AbortController();

    const nom = {
        block: {
            children: [],
            directive: APP_TABLE_BLOCK_DIRECTIVE,
            id: "tbl001",
            modified: null,
        },
        file: {
            entity: { blocks: [], directive: "document", fields: [], id: "4dOcAlK001" },
            nomVersion: "1.0.0",
        },
        focusHint: null,
        globalObject,
        hasSelectedText: () => false,
        inlineToDisplayText: (raw) => String(raw ?? ""),
        isEditing: false,
        onApplyFormat: () => {},
        onCommitInline: () => {},
        onCopyText: async (text) => {
            copied.push(text);
            return true;
        },
        onInputBlock: (updatedBlock) => {
            inputs.push(updatedBlock);
        },
        onNavigateEntity: (entityId, blockPath) => {
            navigated.push({ blockPath: blockPath ?? null, entityId });
        },
        onRegisterCardChrome: (chrome) => {
            chromes.push(chrome);
        },
        onRegisterCommitMode: (mode) => {
            commitModes.push(mode);
        },
        onRegisterFocusTarget: () => {},
        onRegisterFormatHandler: (handler) => {
            formatHandler = handler;
        },
        onStartEdit: (focusHint) => {
            startedEdits.push(focusHint ?? null);
        },
        readOnly: false,
        registerInlineField: (el, onChange) => {
            registeredFields.push({ el, onChange });
        },
        renderInline: makeMockRenderInline(documentObject, (id, blk) =>
            navigated.push({ blockPath: blk, entityId: id })
        ),
        vaultEpoch: 1,
        ...overrides.nom,
    };

    return {
        abortController,
        chromes,
        commitModes,
        context: Object.freeze({
            config: {},
            handler: { appliesTo: ["*"], directive: APP_TABLE_BLOCK_DIRECTIVE, priority: 100, tagName: "stratomicon-table-block" },
            log: {},
            nom: Object.freeze(nom),
            onEvent: overrides.onEvent ?? (() => () => {}),
            pluginId: "app-table",
            resolveAssetUrl: () => null,
            signal: abortController.signal,
            transport: overrides.transport ?? {},
            ui: {},
        }),
        copied,
        getFormatHandler: () => formatHandler,
        inputs,
        navigated,
        registeredFields,
        startedEdits,
    };
}

test("StratomiconTableBlock renders Framed resting card, optional header-less mode, clickable inline links, and XSS-safe cells", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);

    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    assert.ok(TableCtor, "registerNomComponents must define stratomicon-table-block");
    const element = new TableCtor();
    element.ownerDocument = documentObject;
    t.after(() => disposePluginRuntime());

    const xssPayload = '<script>alert("xss")</script>';
    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: {
                children: [
                    { arguments: [{ kind: "quoted", value: "Infobox" }], kind: "field", name: "caption" },
                    { arguments: [{ kind: "bare", value: "left" }, { kind: "bare", value: "right" }], kind: "field", name: "align" },
                    {
                        arguments: [
                            { kind: "quoted", value: "Sector" },
                            { kind: "quoted", value: "[[4sEkAlK001|Alkara]]" },
                        ],
                        kind: "field",
                        name: "row",
                    },
                    {
                        arguments: [
                            { kind: "quoted", value: "Danger" },
                            { kind: "quoted", value: xssPayload },
                        ],
                        kind: "field",
                        name: "row",
                    },
                ],
                directive: APP_TABLE_BLOCK_DIRECTIVE,
                id: "tblInf",
                modified: "2026-12-27T00:00:00Z",
            },
            isEditing: false,
        },
    });

    element.setPluginContext(bundle.context);
    assert.equal(bundle.chromes[0], "framed");
    assert.equal(element.querySelector("thead"), null, "header-less table omits <thead>");
    assert.equal(element.querySelectorAll("tbody tr").length, 2);
    assert.equal(element.querySelectorAll("script").length, 0, "script payloads never execute as HTML");

    const rightCell = element.querySelector('td[data-align="right"]');
    assert.ok(rightCell);
    assert.ok(rightCell.classList.contains("skit-tabular"));

    // Clicking an inline link chip navigates without entering edit mode.
    const linkChip = element.querySelector(".inline-link-chip");
    assert.ok(linkChip);
    linkChip.click();
    assert.deepEqual(bundle.navigated, [{ blockPath: null, entityId: "4sEkAlK001" }]);
    assert.equal(bundle.startedEdits.length, 0);

    // Clicking a plain cell starts edit targeting exact (section, row, col).
    const firstTd = element.querySelector("tbody td");
    firstTd.click();
    assert.deepEqual(bundle.startedEdits, [{ col: 0, row: 0, section: "body" }]);

    // Copy Markdown button copies GFM table without starting edit.
    const copyBtn = element.querySelector('button[data-table-action="copy-markdown"]');
    assert.ok(copyBtn);
    copyBtn.click();
    assert.equal(bundle.copied.length, 1);
    assert.ok(bundle.copied[0].includes("[[4sEkAlK001|Alkara]]"));
});

test("StratomiconTableBlock edit mode expands fresh Obsidian 2x(1+1) starter, adds cols/rows, navigates via Tab/Enter, respects defaultPrevented, and toggles header", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    const element = new TableCtor();
    element.ownerDocument = documentObject;
    t.after(() => disposePluginRuntime());

    let commitCount = 0;
    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            isEditing: true,
            onCommitInline: () => {
                commitCount += 1;
            },
        },
    });

    element.setPluginContext(bundle.context);
    assert.equal(bundle.chromes[0], "default");
    assert.equal(bundle.commitModes[0], "ctrl-enter");
    assert.equal(bundle.inputs.length, 1, "fresh empty scaffold expands to 2x(1+1) immediately");
    assert.ok(bundle.getFormatHandler(), "registers inline formatting handler");
    assert.equal(bundle.registeredFields.length, 1, "mounts exactly one active textarea");

    // Add a column via `+` right-edge rail.
    const addColBtn = element.querySelector('button[data-table-action="add-column"]');
    assert.ok(addColBtn);
    addColBtn.click();
    assert.equal(element.querySelectorAll(".table-editor-header-row th.table-editor-cell").length, 3);

    // Add a row via `+ Add row` bottom rail.
    const addRowBtn = element.querySelector('button[data-table-action="add-row"]');
    assert.ok(addRowBtn);
    addRowBtn.click();
    assert.equal(element.querySelectorAll(".table-editor-body-row").length, 2);

    // Align active column right via toolbar button.
    const alignRightBtn = element.querySelector('button[data-table-align="right"]');
    assert.ok(alignRightBtn);
    alignRightBtn.click();
    const activeInput = element.querySelector("textarea[data-table-cell-input]");
    assert.ok(activeInput);
    assert.equal(activeInput.getAttribute("data-align"), "right");

    // Pre-prevented ArrowDown (for example when [[ autocomplete handled it) must NOT move cells.
    const preventedEvent = { defaultPrevented: true, key: "ArrowDown", preventDefault() {}, type: "keydown" };
    activeInput.dispatchEvent(preventedEvent);
    assert.equal(element.querySelector("textarea[data-table-cell-input]"), activeInput);

    // Ctrl+Enter commits inline edit.
    activeInput.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
    assert.equal(commitCount, 1);

    // Open last-column grip menu -> aligns inward with aria-expanded and closes on outside click.
    const lastColGrip = element.querySelector('button[data-col-grip="2"]');
    assert.ok(lastColGrip);
    lastColGrip.click();
    const colMenu = element.querySelector('[data-table-menu="col-2"]');
    assert.ok(colMenu && colMenu.classList.contains("table-grip-menu-align-right"));
    assert.equal(element.querySelector('button[data-col-grip="2"]').getAttribute("aria-expanded"), "true");
    element.querySelector(".table-editor-root").click();
    assert.equal(element.querySelector('[data-table-menu="col-2"]'), null);

    // Toggle header row OFF converts table cleanly to header-less.
    const headerToggle = element.querySelector('button[data-table-action="toggle-header"]');
    assert.ok(headerToggle);
    headerToggle.click();
    assert.equal(element.querySelector(".table-editor-header-row"), null);
});

test("StratomiconQueryTableBlock queries properties.* block fields, resolves self links, sorts, filters, refreshes on CoreEvent, and edits visually", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    const safeTimers = createSafeTestTimers(t);
    globalObject.setTimeout = safeTimers.setTimeout;
    globalObject.clearTimeout = safeTimers.clearTimeout;

    const QueryCtor = globalObject.customElements.get(QUERY_TABLE_TAG_NAME);
    assert.ok(QueryCtor, "registerNomComponents must define stratomicon-query-table-block");
    const element = new QueryCtor();
    element.ownerDocument = documentObject;
    t.after(() => disposePluginRuntime());

    /** @type {Array<VaultQuery>} */
    const executedQueries = [];
    /** @type {Map<string, Set<Function>>} */
    const eventHandlers = new Map();

    const queryBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "Sector worlds" }], kind: "field", name: "caption" },
            { arguments: [{ kind: "bare", value: "entities" }], kind: "field", name: "target" },
            { arguments: [{ kind: "bare", value: "document" }], kind: "field", name: "entity_type" },
            { arguments: [{ kind: "bare", value: "self" }], kind: "field", name: "links_to" },
            {
                arguments: [
                    { kind: "bare", value: "title" },
                    { kind: "quoted", value: "Planet" },
                    { kind: "bare", value: "left" },
                    { kind: "bare", value: "link" },
                ],
                kind: "field",
                name: "column",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.typ" },
                    { kind: "quoted", value: "Type" },
                    { kind: "bare", value: "center" },
                    { kind: "bare", value: "badge" },
                ],
                kind: "field",
                name: "column",
            },
            {
                arguments: [
                    { kind: "bare", value: "properties.population" },
                    { kind: "quoted", value: "Population" },
                    { kind: "bare", value: "right" },
                    { kind: "bare", value: "number" },
                ],
                kind: "field",
                name: "column",
            },
        ],
        directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
        id: "qrySec",
        modified: "2026-12-27T00:00:00Z",
    };

    const transport = {
        async listPlugins() {
            return [];
        },
        async queryVault(query) {
            executedQueries.push(query);
            return {
                hasMore: false,
                indexStatus: "current",
                items: [
                    {
                        blockCount: 2,
                        blockFields: [
                            {
                                blockDirective: "properties",
                                blockId: "prop01",
                                fields: [
                                    { arguments: [{ kind: "quoted", value: "Planet" }], name: "typ" },
                                    { arguments: [{ kind: "bare", value: "4200000" }], name: "population" },
                                ],
                            },
                        ],
                        directive: "document",
                        fields: [],
                        hasMissingRequiredFields: false,
                        hasValidationErrors: false,
                        id: "4pLnAlK001",
                        incomingLinkCount: 1,
                        kind: "entity",
                        modified: "2026-12-27T00:00:00Z",
                        outgoingLinkCount: 1,
                        relativePath: "Galaxie/Planeten/Alkara Prime.nom",
                        revision: "sha256:aa",
                        titlePlain: "Alkara Prime",
                        validationErrorCount: 0,
                        validationStatus: "matched",
                        validationWarningCount: 0,
                    },
                ],
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
    };

    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: queryBlock,
            file: {
                entity: { blocks: [queryBlock], directive: "document", fields: [], id: "4sEkAlK001" },
                nomVersion: "1.0.0",
            },
            isEditing: false,
        },
        onEvent: (topic, handler) => {
            if (!eventHandlers.has(topic)) {
                eventHandlers.set(topic, new Set());
            }
            eventHandlers.get(topic).add(handler);
            return () => eventHandlers.get(topic)?.delete(handler);
        },
        transport,
    });

    element.setPluginContext(bundle.context);
    await flushMicrotasks();

    assert.equal(bundle.chromes[0], "framed");
    assert.equal(executedQueries.length, 1);
    assert.deepEqual(executedQueries[0].selectBlockFields, [
        { blockDirective: "properties", fields: ["typ", "population"] },
    ]);

    const entityLink = element.querySelector(".query-table-entity-link");
    assert.ok(entityLink);
    assert.equal(entityLink.textContent, "Alkara Prime");
    entityLink.click();
    assert.deepEqual(bundle.navigated, [{ blockPath: null, entityId: "4pLnAlK001" }]);

    const popCell = element.querySelector('td[data-query-col="properties.population"]');
    assert.ok(popCell);
    assert.equal(popCell.textContent.trim(), "4200000");

    // Quick filter preserves the exact input DOM node (caret/IME safe) while filtering rows live.
    const filterInput = element.querySelector(".query-table-filter-input");
    assert.ok(filterInput);
    filterInput.value = "nomatch";
    filterInput.dispatchEvent({ type: "input" });
    assert.equal(
        element.querySelector(".query-table-filter-input"),
        filterInput,
        "quick filter must update results in place without recreating the input element"
    );
    assert.equal(element.querySelectorAll(".query-table-row").length, 0);
    filterInput.value = "alkara";
    filterInput.dispatchEvent({ type: "input" });
    assert.equal(element.querySelector(".query-table-filter-input"), filterInput);
    assert.equal(element.querySelectorAll(".query-table-row").length, 1);

    // Click column header sort button -> queries with blockDirective: "properties".
    const sortBtn = element.querySelector('button[data-query-sort="properties.population"]');
    assert.ok(sortBtn);
    sortBtn.click();
    await flushMicrotasks();
    assert.equal(executedQueries.length, 2);
    assert.deepEqual(executedQueries[1].sort, [
        { blockDirective: "properties", by: "field", direction: "asc", field: "population" },
    ]);

    // Triggering CoreEvent schedules one debounced refresh.
    for (const listener of eventHandlers.get("core:entity:updated") ?? []) {
        listener({});
    }
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 220));
    await flushMicrotasks();
    assert.equal(executedQueries.length, 3);

    // Switch into Edit mode -> visual query builder mounts and mutates AST via onInputBlock.
    element.updateNomContext({ ...bundle.context.nom, isEditing: true });
    const addFilterBtn = element.querySelector('button[data-query-action="add-filter"]');
    assert.ok(addFilterBtn);
    addFilterBtn.click();
    assert.ok(bundle.inputs.length >= 1);
    const latestBlock = bundle.inputs[bundle.inputs.length - 1];
    assert.ok(latestBlock.children.some((member) => member.kind === "field" && member.name === "where"));

    // Abort signal cleanly disposes all event listeners.
    bundle.abortController.abort();
    assert.equal(eventHandlers.get("core:entity:updated")?.size ?? 0, 0);
});
