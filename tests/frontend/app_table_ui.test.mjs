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
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import {
    APP_TABLE_BLOCK_DIRECTIVE,
    APP_TABLE_QUERY_BLOCK_DIRECTIVE,
    QUERY_TABLE_TAG_NAME,
    TABLE_BLOCK_TAG_NAME,
    disposePluginRuntime,
    registerNomComponents,
    trimPluginMemory,
} from "../../plugins/core/app-table/ui/app-table.js";
import { mountQueryTableEditorView } from "../../plugins/core/app-table/ui/query_table_editor_view.js";
import { createStarterQueryTableSpec } from "../../plugins/core/app-table/ui/query_table_model.js";
import {
    createMockDocument,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSafeTestTimers } from "./helpers/shell_harness.mjs";

const APP_TABLE_CSS_URL = new URL("../../plugins/core/app-table/ui/app-table.css", import.meta.url);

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
            clipboard: overrides.clipboard ?? null,
            config: {},
            handler: { appliesTo: ["*"], directive: APP_TABLE_BLOCK_DIRECTIVE, priority: 100, tagName: "stratomicon-table-block" },
            log: overrides.log ?? {},
            nom: Object.freeze(nom),
            onEvent: overrides.onEvent ?? (() => () => {}),
            pluginId: "app-table",
            resolveAssetUrl: () => null,
            signal: abortController.signal,
            transport: overrides.transport ?? {},
            ui: overrides.ui ?? STRATOMICON_UI,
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
            reactiveRefreshDebounceMs: 5,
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
            reactiveRefreshDebounceMs: 5,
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
    assert.ok(
        element.querySelector(".query-table-filter-input") === filterInput,
        "quick filter must update results in place without recreating the input element"
    );
    assert.equal(element.querySelectorAll(".query-table-row").length, 0);
    filterInput.value = "alkara";
    filterInput.dispatchEvent({ type: "input" });
    assert.ok(element.querySelector(".query-table-filter-input") === filterInput);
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
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 15));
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

/**
 * Installs a browser-like `.block-card` edit shell that mimics `display_block_frame.js`
 * (`focusout` commit detection, `isRerenderingBlock` guard, and `Escape` cancel handling)
 * and dispatches detach-induced `focusout` whenever `replaceChildren` detaches `activeElement`.
 * @param {object} documentObject Mock document.
 * @returns {{
 *   bodySlot: object,
 *   card: object,
 *   getCancelCount: () => number,
 *   getCommitCount: () => number,
 *   installDetachFocusOutHook: (container: object) => void,
 *   setRerendering: (active: boolean) => void,
 *   triggerFocusOutCheck: (sourceElement: object | null) => void,
 * }}
 */
function createBlockCardFocusHarness(documentObject) {
    let commitCount = 0;
    let cancelCount = 0;
    let isRerendering = false;

    const card = documentObject.createElement("section");
    card.className = "block-card block-card-editing";
    const bodySlot = documentObject.createElement("div");
    bodySlot.className = "block-card-body-slot";
    card.appendChild(bodySlot);
    documentObject.body.appendChild(card);

    card.addEventListener("focusout", (event) => {
        if (isRerendering) {
            return;
        }
        const related = event.relatedTarget ?? null;
        if (related !== null && card.contains(related)) {
            return;
        }
        const active = documentObject.activeElement ?? null;
        if (active !== null && active !== event.target && card.contains(active)) {
            return;
        }
        commitCount += 1;
    });

    card.addEventListener("keydown", (event) => {
        if (!event.defaultPrevented && event.key === "Escape") {
            event.preventDefault();
            cancelCount += 1;
        }
    });

    const installDetachFocusOutHook = (container) => {
        const originalReplaceChildren = container.replaceChildren.bind(container);
        container.replaceChildren = (...nodes) => {
            const focused = documentObject.activeElement ?? null;
            const willDetachFocused =
                focused !== null && focused !== container && container.contains(focused);
            if (willDetachFocused) {
                documentObject.activeElement = documentObject.body;
                focused.dispatchEvent({ bubbles: true, relatedTarget: null, type: "focusout" });
            }
            return originalReplaceChildren(...nodes);
        };
    };

    const triggerFocusOutCheck = (sourceElement) => {
        const target = sourceElement ?? card;
        target.dispatchEvent({ bubbles: true, relatedTarget: null, type: "focusout" });
    };

    return {
        bodySlot,
        card,
        getCancelCount: () => cancelCount,
        getCommitCount: () => commitCount,
        installDetachFocusOutHook,
        setRerendering: (active) => {
            isRerendering = Boolean(active);
        },
        triggerFocusOutCheck,
    };
}

test("query_table_editor_view keeps focus inside .block-card with zero premature onCommitInline during setAvailableViews and structural mutations", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const harness = createBlockCardFocusHarness(documentObject);

    let latestSpec = createStarterQueryTableSpec();
    let rerenderCount = 0;
    const editorHost = documentObject.createElement("div");
    harness.bodySlot.appendChild(editorHost);

    /** @type {ReturnType<typeof mountQueryTableEditorView> | null} */
    let editorHandle = null;
    const nom = {
        globalObject,
        isEditing: true,
        onCommitInline: () => {},
        onRegisterFocusTarget: () => {},
        onRerender: (focusHint) => {
            rerenderCount += 1;
            harness.setRerendering(true);
            try {
                editorHandle?.rerender?.(focusHint ?? null);
            } finally {
                harness.setRerendering(false);
            }
        },
        readOnly: false,
        vaultEpoch: 1,
    };

    editorHandle = mountQueryTableEditorView(editorHost, {
        documentObject,
        initialSpec: latestSpec,
        nom,
        onSpecChange: (nextSpec) => {
            latestSpec = nextSpec;
        },
    });
    t.after(() => editorHandle?.dispose());

    const root = editorHost.querySelector(".query-table-editor-root");
    assert.ok(root !== null, "query editor root must mount");
    harness.installDetachFocusOutHook(root);

    const captionInput = editorHandle.getFocusTarget();
    assert.ok(captionInput !== null, "caption input must be initial focus target");
    captionInput.focus();
    assert.ok(documentObject.activeElement === captionInput, "caption input must be active");

    // Async setAvailableViews must patch only the declarative-view select slot without detaching captionInput.
    editorHandle.setAvailableViews([
        { id: "task-tracker:open-tasks", label: "Open tasks (Task tracker)" },
        { id: "task-tracker:blocked", label: "Blocked (Task tracker)" },
    ]);
    assert.ok(
        documentObject.activeElement === captionInput,
        "setAvailableViews must preserve the exact focused caption input node"
    );
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "focus must remain inside .block-card after setAvailableViews"
    );
    assert.equal(harness.getCommitCount(), 0, "setAvailableViews must not trigger premature commit");

    // Subsequent setAvailableViews updates options on the existing select in place without detaching.
    const initialViewSelect = root.querySelector('select[data-query-field="view-ref"]');
    assert.ok(initialViewSelect !== null, "declarative view select must exist after setAvailableViews");
    initialViewSelect.focus();
    editorHandle.setAvailableViews([
        { id: "task-tracker:open-tasks", label: "Open tasks (Task tracker)" },
    ]);
    assert.ok(
        root.querySelector('select[data-query-field="view-ref"]') === initialViewSelect,
        "setAvailableViews must patch the existing declarative-view select element in place"
    );
    assert.ok(
        documentObject.activeElement === initialViewSelect,
        "focused declarative-view select must stay focused across setAvailableViews"
    );
    assert.equal(harness.getCommitCount(), 0, "in-place setAvailableViews must not trigger commit");

    // Structural mutation: Target select -> blocks.
    const targetSelect = root.querySelector('select[data-query-field="target"]');
    assert.ok(targetSelect !== null, "target select must have data-query-field='target'");
    targetSelect.focus();
    targetSelect.value = "blocks";
    targetSelect.dispatchEvent({ type: "change" });
    harness.triggerFocusOutCheck(targetSelect);
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "Target change must keep focus inside .block-card"
    );
    assert.equal(harness.getCommitCount(), 0, "Target change must not commit prematurely");

    // Structural mutation: Declarative view select.
    const viewSelect = root.querySelector('select[data-query-field="view-ref"]');
    assert.ok(viewSelect !== null, "declarative view select must exist after Target change");
    viewSelect.focus();
    viewSelect.value = "task-tracker:open-tasks";
    viewSelect.dispatchEvent({ type: "change" });
    harness.triggerFocusOutCheck(viewSelect);
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "Declarative view change must keep focus inside .block-card"
    );
    assert.equal(harness.getCommitCount(), 0, "Declarative view change must not commit prematurely");

    // Structural mutation: This doc button.
    const selfBtn = root.querySelector('button[data-query-field="links-to-self"]');
    assert.ok(selfBtn !== null, "Links to 'This doc' button must exist");
    selfBtn.focus();
    selfBtn.click();
    harness.triggerFocusOutCheck(selfBtn);
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "This doc toggle must keep focus inside .block-card"
    );
    assert.equal(harness.getCommitCount(), 0, "This doc toggle must not commit prematurely");

    // Structural mutation: + Add filter -> Filter op -> Remove filter.
    const addFilterBtn = root.querySelector('button[data-query-action="add-filter"]');
    assert.ok(addFilterBtn !== null);
    addFilterBtn.focus();
    addFilterBtn.click();
    harness.triggerFocusOutCheck(addFilterBtn);
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "+ Add filter must restore focus inside .block-card"
    );
    assert.equal(harness.getCommitCount(), 0, "+ Add filter must not commit prematurely");

    const filterOpSelect = root.querySelector(".query-editor-filter-row select");
    assert.ok(filterOpSelect !== null);
    filterOpSelect.focus();
    filterOpSelect.value = "exists";
    filterOpSelect.dispatchEvent({ type: "change" });
    harness.triggerFocusOutCheck(filterOpSelect);
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "Filter op change must keep focus inside .block-card"
    );
    assert.equal(harness.getCommitCount(), 0, "Filter op change must not commit prematurely");

    const removeFilterBtn = root.querySelector(".query-editor-filter-row button");
    assert.ok(removeFilterBtn !== null);
    removeFilterBtn.focus();
    removeFilterBtn.click();
    harness.triggerFocusOutCheck(removeFilterBtn);
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "Remove filter must restore focus inside .block-card"
    );
    assert.equal(harness.getCommitCount(), 0, "Remove filter must not commit prematurely");

    // Structural mutations: + Add column / Remove column, + Add sort / Remove sort.
    const addColumnBtn = root.querySelector('button[data-query-action="add-column"]');
    assert.ok(addColumnBtn !== null);
    addColumnBtn.focus();
    addColumnBtn.click();
    harness.triggerFocusOutCheck(addColumnBtn);
    assert.ok(harness.card.contains(documentObject.activeElement));
    const removeColumnBtn = root.querySelector(".query-editor-column-row button");
    assert.ok(removeColumnBtn !== null);
    removeColumnBtn.focus();
    removeColumnBtn.click();
    harness.triggerFocusOutCheck(removeColumnBtn);
    assert.ok(harness.card.contains(documentObject.activeElement));

    const addSortBtn = root.querySelector('button[data-query-action="add-sort"]');
    assert.ok(addSortBtn !== null);
    addSortBtn.focus();
    addSortBtn.click();
    harness.triggerFocusOutCheck(addSortBtn);
    assert.ok(harness.card.contains(documentObject.activeElement));
    const removeSortBtn = root.querySelector(".query-editor-sort-row button");
    assert.ok(removeSortBtn !== null);
    removeSortBtn.focus();
    removeSortBtn.click();
    harness.triggerFocusOutCheck(removeSortBtn);
    assert.ok(harness.card.contains(documentObject.activeElement));

    assert.equal(harness.getCommitCount(), 0, "no structural mutation may cause premature onCommitInline");
    assert.ok(rerenderCount >= 1, "structural mutations must coordinate with nom.onRerender");
    assert.equal(latestSpec.linksTo, "self");

    // Also verify standalone mount (without nom.onRerender) blocks detach-induced focusout cleanly.
    const standaloneHarness = createBlockCardFocusHarness(documentObject);
    const standaloneHost = documentObject.createElement("div");
    standaloneHarness.bodySlot.appendChild(standaloneHost);
    const standaloneHandle = mountQueryTableEditorView(standaloneHost, {
        documentObject,
        initialSpec: createStarterQueryTableSpec(),
        nom: {
            globalObject,
            isEditing: true,
            onCommitInline: () => {},
            onRegisterFocusTarget: () => {},
            readOnly: false,
            vaultEpoch: 1,
        },
        onSpecChange: () => {},
    });
    t.after(() => standaloneHandle.dispose());
    const standaloneRoot = standaloneHost.querySelector(".query-table-editor-root");
    assert.ok(standaloneRoot !== null);
    standaloneHarness.installDetachFocusOutHook(standaloneRoot);
    const standaloneAddFilter = standaloneRoot.querySelector('button[data-query-action="add-filter"]');
    assert.ok(standaloneAddFilter !== null);
    standaloneAddFilter.focus();
    standaloneAddFilter.click();
    standaloneHarness.triggerFocusOutCheck(standaloneAddFilter);
    assert.ok(
        standaloneHarness.card.contains(documentObject.activeElement),
        "standalone query editor must keep focus inside .block-card without nom.onRerender"
    );
    assert.equal(standaloneHarness.getCommitCount(), 0);
});

test("StratomiconTableBlock grip menus and paste drawer preserve focus inside .block-card, render outside .table-editor-scroll, and close on Escape without canceling block edit", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ innerHeight: 600, innerWidth: 800 });
    registerNomComponents(globalObject);
    const harness = createBlockCardFocusHarness(documentObject);

    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    const element = new TableCtor();
    element.ownerDocument = documentObject;
    harness.bodySlot.appendChild(element);
    t.after(() => disposePluginRuntime());

    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            isEditing: true,
        },
    });
    element.setPluginContext(bundle.context);

    const root = element.querySelector(".table-editor-root");
    const scrollWrap = element.querySelector(".table-editor-scroll");
    assert.ok(root !== null && scrollWrap !== null);
    harness.installDetachFocusOutHook(root);

    // Column grip menu opens outside .table-editor-scroll, focuses first enabled item, and Escape closes only the menu.
    const colGrip = element.querySelector('button[data-col-grip="0"]');
    assert.ok(colGrip !== null);
    colGrip.setBoundingRect({ bottom: 120, height: 18, left: 60, right: 82, top: 102, width: 22 });
    colGrip.click();

    const colMenu = element.querySelector('[data-table-menu="col-0"]');
    const liveScrollAfterColOpen = element.querySelector(".table-editor-scroll");
    assert.ok(colMenu !== null, "column grip menu must open");
    assert.ok(liveScrollAfterColOpen !== null);
    assert.equal(
        liveScrollAfterColOpen.contains(colMenu),
        false,
        "column grip menu must render outside .table-editor-scroll to prevent clipping"
    );
    assert.equal(colMenu.style.position, "fixed", "grip menu must be fixed-positioned");
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "opening column grip menu must keep focus inside .block-card"
    );
    assert.ok(
        colMenu.contains(documentObject.activeElement),
        "opening column grip menu must focus the first enabled menu item"
    );
    assert.equal(harness.getCommitCount(), 0, "opening column grip menu must not commit block");

    documentObject.activeElement.dispatchEvent({ bubbles: true, key: "Escape", type: "keydown" });
    assert.ok(
        element.querySelector('[data-table-menu="col-0"]') === null,
        "Escape must close open column grip menu"
    );
    assert.equal(harness.getCancelCount(), 0, "Escape closing grip menu must not cancel block edit");
    assert.ok(
        harness.card.contains(documentObject.activeElement),
        "Escape closing grip menu must keep focus inside .block-card"
    );

    // Row grip menu opens outside .table-editor-scroll, focuses first enabled item, and Escape closes only the menu.
    const rowGrip = element.querySelector('button[data-row-grip="0"]');
    assert.ok(rowGrip !== null);
    rowGrip.setBoundingRect({ bottom: 160, height: 18, left: 12, right: 34, top: 142, width: 22 });
    rowGrip.click();

    const rowMenu = element.querySelector('[data-table-menu="row-0"]');
    const liveScrollAfterRowOpen = element.querySelector(".table-editor-scroll");
    assert.ok(rowMenu !== null, "row grip menu must open");
    assert.ok(liveScrollAfterRowOpen !== null);
    assert.equal(
        liveScrollAfterRowOpen.contains(rowMenu),
        false,
        "row grip menu must render outside .table-editor-scroll"
    );
    assert.ok(
        rowMenu.contains(documentObject.activeElement),
        "opening row grip menu must focus first enabled item"
    );
    assert.equal(harness.getCommitCount(), 0, "opening row grip menu must not commit block");

    documentObject.activeElement.dispatchEvent({ bubbles: true, key: "Escape", type: "keydown" });
    assert.ok(element.querySelector('[data-table-menu="row-0"]') === null);
    assert.equal(harness.getCancelCount(), 0, "Escape closing row grip menu must not cancel block edit");
    assert.ok(harness.card.contains(documentObject.activeElement));

    // Paste Markdown drawer focuses textarea inside .block-card and Escape closes only the drawer.
    const pasteBtn = element.querySelector('button[data-table-action="toggle-paste"]');
    assert.ok(pasteBtn !== null);
    pasteBtn.click();

    const pasteTextarea = element.querySelector(".table-editor-paste-textarea");
    assert.ok(pasteTextarea !== null, "paste Markdown drawer must open");
    assert.ok(
        documentObject.activeElement === pasteTextarea,
        "opening paste drawer must synchronously focus paste textarea"
    );
    assert.ok(harness.card.contains(documentObject.activeElement));
    assert.equal(harness.getCommitCount(), 0, "opening paste drawer must not commit block");

    pasteTextarea.dispatchEvent({ bubbles: true, key: "Escape", type: "keydown" });
    assert.ok(
        element.querySelector(".table-editor-paste-textarea") === null,
        "Escape must close paste drawer"
    );
    assert.equal(harness.getCancelCount(), 0, "Escape closing paste drawer must not cancel block edit");
    assert.ok(harness.card.contains(documentObject.activeElement));

    // Pressing Escape when neither menu nor drawer is open bubbles to .block-card and cancels block edit.
    documentObject.activeElement.dispatchEvent({ bubbles: true, key: "Escape", type: "keydown" });
    assert.equal(harness.getCancelCount(), 1, "Escape with no open overlay must cancel block edit");
    assert.equal(harness.getCommitCount(), 0);
});

test("StratomiconTableBlock switchActiveCell fast path preserves non-active td DOM node identity across Tab and Arrow navigation", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);

    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    const element = new TableCtor();
    element.ownerDocument = documentObject;
    documentObject.body.appendChild(element);
    t.after(() => disposePluginRuntime());

    const tableBlock = {
        children: [
            {
                arguments: [
                    { kind: "quoted", value: "A" },
                    { kind: "quoted", value: "B" },
                    { kind: "quoted", value: "C" },
                ],
                kind: "field",
                name: "header",
            },
            {
                arguments: [
                    { kind: "bare", value: "left" },
                    { kind: "bare", value: "center" },
                    { kind: "bare", value: "right" },
                ],
                kind: "field",
                name: "align",
            },
            {
                arguments: [
                    { kind: "quoted", value: "r0c0" },
                    { kind: "quoted", value: "r0c1" },
                    { kind: "quoted", value: "r0c2" },
                ],
                kind: "field",
                name: "row",
            },
            {
                arguments: [
                    { kind: "quoted", value: "r1c0" },
                    { kind: "quoted", value: "r1c1" },
                    { kind: "quoted", value: "r1c2" },
                ],
                kind: "field",
                name: "row",
            },
        ],
        directive: APP_TABLE_BLOCK_DIRECTIVE,
        id: "tblNav",
        modified: "2026-12-27T00:00:00Z",
    };

    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: tableBlock,
            focusHint: { col: 0, row: 0, section: "body" },
            isEditing: true,
        },
    });
    element.setPluginContext(bundle.context);

    const initialTds = element.querySelectorAll("tbody td.table-editor-cell");
    assert.equal(initialTds.length, 6, "3x2 body grid must render 6 td cells");
    const untouchedCellRow1Col2 = initialTds[5];
    const untouchedCellRow1Col0 = initialTds[3];

    // Tab moves from (0,0) -> (0,1); toolbar alignment updates to center and untouched <td> references stay identical.
    let activeInput = element.querySelector("textarea[data-table-cell-input]");
    assert.ok(activeInput !== null);
    activeInput.dispatchEvent({ key: "Tab", type: "keydown" });

    const afterTabTds = element.querySelectorAll("tbody td.table-editor-cell");
    assert.ok(
        afterTabTds[5] === untouchedCellRow1Col2,
        "non-active td reference must stay identical across Tab navigation"
    );
    assert.ok(
        afterTabTds[3] === untouchedCellRow1Col0,
        "second non-active td reference must stay identical across Tab navigation"
    );
    assert.equal(
        element.querySelector('button[data-table-align="center"]')?.classList.contains("is-active"),
        true,
        "toolbar alignment indicator must update for column 1"
    );

    // ArrowRight at end of text moves (0,1) -> (0,2); alignment updates to right.
    activeInput = element.querySelector("textarea[data-table-cell-input]");
    assert.ok(activeInput !== null);
    activeInput.selectionStart = activeInput.value.length;
    activeInput.selectionEnd = activeInput.value.length;
    activeInput.dispatchEvent({ key: "ArrowRight", type: "keydown" });

    const afterArrowRightTds = element.querySelectorAll("tbody td.table-editor-cell");
    assert.ok(
        afterArrowRightTds[3] === untouchedCellRow1Col0,
        "non-active td reference must stay identical across ArrowRight navigation"
    );
    assert.equal(
        element.querySelector('button[data-table-align="right"]')?.classList.contains("is-active"),
        true,
        "toolbar alignment indicator must update for column 2"
    );

    // ArrowDown moves (0,2) -> (1,2) while keeping (1,0) identical.
    activeInput = element.querySelector("textarea[data-table-cell-input]");
    assert.ok(activeInput !== null);
    activeInput.dispatchEvent({ key: "ArrowDown", type: "keydown" });

    const afterArrowDownTds = element.querySelectorAll("tbody td.table-editor-cell");
    assert.ok(
        afterArrowDownTds[3] === untouchedCellRow1Col0,
        "non-active td reference must stay identical across ArrowDown navigation"
    );
    assert.equal(
        element.querySelector("textarea[data-table-cell-input]")?.value,
        "r1c2",
        "ArrowDown must activate cell (1,2)"
    );
});

test("app-table.css defines explicit :focus-visible accent outlines for interactive table and query controls", () => {
    const cssText = readFileSync(APP_TABLE_CSS_URL, "utf8");
    const requiredSelectors = [
        ".table-grip-menu-item:focus-visible",
        ".query-table-sort-btn:focus-visible",
        ".query-table-entity-link:focus-visible",
        ".table-add-col-rail:focus-visible",
        ".table-add-row-rail:focus-visible",
    ];
    for (const selector of requiredSelectors) {
        assert.ok(
            cssText.includes(selector),
            `app-table.css must define explicit ${selector} rule`
        );
    }
    assert.match(
        cssText,
        /\.table-grip-menu-item:focus-visible[\s\S]*?outline:\s*2px solid var\(--accent\);/,
        ".table-grip-menu-item:focus-visible must apply accent outline"
    );
    assert.match(
        cssText,
        /\.query-table-sort-btn:focus-visible[\s\S]*?outline:\s*2px solid var\(--accent\);/,
        ".query-table-sort-btn:focus-visible must apply accent outline"
    );
    assert.match(
        cssText,
        /\.query-table-entity-link:focus-visible[\s\S]*?outline:\s*2px solid var\(--accent\);/,
        ".query-table-entity-link:focus-visible must apply accent outline"
    );
    assert.match(
        cssText,
        /\.table-add-col-rail:focus-visible[\s\S]*?outline:\s*2px solid var\(--accent\);/,
        ".table-add-*-rail:focus-visible must apply accent outline"
    );
});

test("StratomiconQueryTableBlock caches listPlugins per vaultEpoch, refreshes dirty edits on exit, skips mismatched directives, and falls back to page 1 on cursor error", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    const safeTimers = createSafeTestTimers(t);
    globalObject.setTimeout = safeTimers.setTimeout;
    globalObject.clearTimeout = safeTimers.clearTimeout;

    const QueryCtor = globalObject.customElements.get(QUERY_TABLE_TAG_NAME);
    const element = new QueryCtor();
    element.ownerDocument = documentObject;
    t.after(() => disposePluginRuntime());

    let listPluginsCalls = 0;
    /** @type {Array<VaultQuery>} */
    const executedQueries = [];
    /** @type {Map<string, Set<Function>>} */
    const eventHandlers = new Map();
    let failCursorOnce = false;

    const queryBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "task-tracker:open-tasks" }], kind: "field", name: "view_ref" },
            { arguments: [{ kind: "bare", value: "entities" }], kind: "field", name: "target" },
            { arguments: [{ kind: "bare", value: "document" }], kind: "field", name: "entity_type" },
        ],
        directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
        id: "qryPerf",
        modified: "2026-12-27T00:00:00Z",
    };

    const transport = {
        async listPlugins() {
            listPluginsCalls += 1;
            return [
                {
                    active: true,
                    declarativeViews: [
                        {
                            actions: [],
                            columns: [
                                { field: "title", label: "Title", renderer: "text", sortable: true },
                            ],
                            description: "",
                            entityId: "7vIwTsk001",
                            groupBy: null,
                            groupOrder: [],
                            icon: "grid",
                            id: "open-tasks",
                            order: 10,
                            pageSize: 2,
                            source: {
                                blockType: null,
                                entityType: "document",
                                filters: [],
                                pathPrefix: "",
                                sorts: [],
                                target: "entities",
                            },
                            title: "Open tasks",
                            viewSpec: "0.1.0",
                            viewType: "table",
                        },
                    ],
                    id: "task-tracker",
                    name: "Task tracker",
                },
            ];
        },
        async queryVault(query) {
            executedQueries.push(query);
            if (failCursorOnce && query.pagination?.cursor === "offset:2") {
                failCursorOnce = false;
                const cursorError = new Error("Query pagination cursor offset is out of range.");
                /** @type {any} */ (cursorError).code = "invalid_query";
                /** @type {any} */ (cursorError).status = 400;
                throw cursorError;
            }
            const isSecondPage = query.pagination?.cursor === "offset:2";
            return {
                hasMore: !isSecondPage,
                indexStatus: "current",
                items: [
                    {
                        blockCount: 1,
                        blockFields: [],
                        directive: "document",
                        fields: [],
                        hasMissingRequiredFields: false,
                        hasValidationErrors: false,
                        id: isSecondPage ? "4dOcPg0002" : "4dOcPg0001",
                        incomingLinkCount: 0,
                        kind: "entity",
                        modified: "2026-12-27T00:00:00Z",
                        outgoingLinkCount: 0,
                        relativePath: isSecondPage ? "Page2.nom" : "Page1.nom",
                        revision: "sha256:aa",
                        titlePlain: isSecondPage ? "Page 2 Item" : "Page 1 Item",
                        validationErrorCount: 0,
                        validationStatus: "matched",
                        validationWarningCount: 0,
                    },
                ],
                limit: 2,
                nextCursor: isSecondPage ? null : "offset:2",
                nextOffset: isSecondPage ? null : 2,
                offset: isSecondPage ? 2 : 0,
                target: "entities",
                totalCount: 3,
            };
        },
    };

    const emitBusEvent = (topic, payload) => {
        for (const listener of eventHandlers.get(topic) ?? []) {
            listener(payload);
        }
    };

    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: queryBlock,
            isEditing: false,
            reactiveRefreshDebounceMs: 5,
            vaultEpoch: 1,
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

    assert.equal(listPluginsCalls, 1, "initial view_ref query fetches plugins once");
    assert.equal(executedQueries.length, 1);

    // Manual refresh within the same vaultEpoch reuses cached listPlugins() result.
    const refreshBtn = element.querySelector('button[data-query-action="refresh"]');
    assert.ok(refreshBtn !== null);
    refreshBtn.click();
    await flushMicrotasks();
    assert.equal(executedQueries.length, 2);
    assert.equal(listPluginsCalls, 1, "cached listPlugins must avoid redundant fetches in same vaultEpoch");

    // Emitting plugins:changed invalidates the plugin cache for subsequent refreshes.
    emitBusEvent("plugins:changed", {});
    refreshBtn.click();
    await flushMicrotasks();
    assert.equal(listPluginsCalls, 2, "plugins:changed must invalidate listPlugins cache");

    // Advancing vaultEpoch must also fetch plugins fresh for the new epoch.
    element.updateNomContext({ ...bundle.context.nom, vaultEpoch: 2 });
    await flushMicrotasks();
    assert.equal(listPluginsCalls, 3, "vaultEpoch change must invalidate listPlugins cache");

    // Mismatched directive on core:entity:updated must be ignored when static entityType is set and no link filters exist.
    const countBeforeIgnored = executedQueries.length;
    emitBusEvent("core:entity:updated", { event: { entityDirective: "task" } });
    emitBusEvent("core:entity:updated", { directive: "note" });
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 15));
    await flushMicrotasks();
    assert.equal(
        executedQueries.length,
        countBeforeIgnored,
        "core:entity:updated with mismatched directive must not trigger queryVault"
    );

    // Payload without directive MUST still trigger refresh so updates are never missed.
    emitBusEvent("core:entity:updated", {});
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 15));
    await flushMicrotasks();
    assert.equal(
        executedQueries.length,
        countBeforeIgnored + 1,
        "core:entity:updated without directive must still refresh"
    );

    // Reactive event arriving while editing marks dirty and refreshes upon exiting Edit mode / Cancel.
    element.updateNomContext({ ...bundle.context.nom, isEditing: true });
    const countWhileEditing = executedQueries.length;
    emitBusEvent("core:entity:updated", { event: { entityDirective: "document" } });
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 15));
    await flushMicrotasks();
    assert.equal(executedQueries.length, countWhileEditing, "must not query while editing");

    element.updateNomContext({ ...bundle.context.nom, isEditing: false });
    await flushMicrotasks();
    assert.equal(
        executedQueries.length,
        countWhileEditing + 1,
        "exiting Edit mode after reactive event must trigger refresh"
    );

    // Navigate to page 2 (cursor = "offset:2"), then fail reactive refresh with cursor error -> retries page 1 cleanly.
    const nextBtn = element.querySelector('button[data-query-action="next-page"]');
    assert.ok(nextBtn !== null);
    nextBtn.click();
    await flushMicrotasks();
    assert.equal(
        executedQueries[executedQueries.length - 1].pagination?.cursor,
        "offset:2",
        "next page must send continuation cursor"
    );

    failCursorOnce = true;
    emitBusEvent("core:entity:updated", { event: { entityDirective: "document" } });
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 15));
    await flushMicrotasks();

    assert.equal(
        executedQueries[executedQueries.length - 1].pagination?.cursor,
        undefined,
        "cursor-invalid error must clear cursor and retry page 1"
    );
    assert.ok(
        element.querySelector(".query-table-notice-error") === null,
        "successful page 1 retry must clear error state"
    );
    assert.equal(
        element.querySelector(".query-table-entity-link")?.textContent,
        "Page 1 Item",
        "page 1 retry must render page 1 results"
    );
});

test("app-table Web Components adopt context.ui.dom.createDisposableScope for reactive subscriptions and timer cleanup", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    t.after(() => disposePluginRuntime());

    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    const QueryCtor = globalObject.customElements.get(QUERY_TABLE_TAG_NAME);
    const tableEl = new TableCtor();
    const queryEl = new QueryCtor();
    tableEl.ownerDocument = documentObject;
    queryEl.ownerDocument = documentObject;

    // 1. Table block uses STRATOMICON_UI.dom.createDisposableScope and cleans up on signal abort.
    const tableBundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: {
                children: [
                    { arguments: [{ kind: "quoted", value: "Col" }], kind: "field", name: "header" },
                    { arguments: [{ kind: "quoted", value: "Val" }], kind: "field", name: "row" },
                ],
                directive: APP_TABLE_BLOCK_DIRECTIVE,
                id: "tbl-scope-1",
                modified: "2026-12-30T00:00:00Z",
            },
        },
    });
    tableEl.setPluginContext(Object.freeze({ ...tableBundle.context, ui: STRATOMICON_UI }));
    const td = tableEl.querySelector("td.table-block-td");
    assert.ok(td !== null);
    tableBundle.abortController.abort();
    td.click();
    assert.equal(
        tableBundle.startedEdits.length,
        0,
        "aborted table block resting scope must detach cell click listeners"
    );

    // 2. Query table block uses STRATOMICON_UI.dom.createDisposableScope for onEvent subscriptions.
    /** @type {Map<string, Set<Function>>} */
    const listeners = new Map();
    const queryBundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: {
                children: [
                    { arguments: [{ kind: "bare", value: "entities" }], kind: "field", name: "target" },
                ],
                directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
                id: "qtbl-scope-1",
                modified: "2026-12-30T00:00:00Z",
            },
        },
        onEvent(topic, fn) {
            if (!listeners.has(topic)) {
                listeners.set(topic, new Set());
            }
            listeners.get(topic).add(fn);
            return () => listeners.get(topic)?.delete(fn);
        },
        transport: {
            queryVault: async () => ({ hasMore: false, items: [], nextCursor: null, offset: 0, totalCount: 0 }),
        },
    });
    queryEl.setPluginContext(Object.freeze({ ...queryBundle.context, ui: STRATOMICON_UI }));
    await flushMicrotasks();
    assert.equal(listeners.get("core:entity:updated")?.size, 1);
    queryBundle.abortController.abort();
    assert.equal(
        listeners.get("core:entity:updated")?.size ?? 0,
        0,
        "aborted query table lifecycle scope must unsubscribe reactive CoreEvents"
    );
});

test("StratomiconQueryTableBlock defers reactive queries while hidden via ui.dom.observeTileVisibility and flushes once on restore", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    const safeTimers = createSafeTestTimers(t);
    t.after(() => disposePluginRuntime());

    const tileWindow = documentObject.createElement("div");
    tileWindow.className = "tile-window";
    const tileSurface = documentObject.createElement("div");
    tileSurface.className = "tile-window-surface";
    tileWindow.appendChild(tileSurface);
    documentObject.body.appendChild(tileWindow);

    const QueryCtor = globalObject.customElements.get(QUERY_TABLE_TAG_NAME);
    const element = new QueryCtor();
    element.ownerDocument = documentObject;
    tileSurface.appendChild(element);

    let observeCalls = 0;
    let observedTargetIsSurface = false;
    const spiedUi = Object.freeze({
        ...STRATOMICON_UI,
        dom: Object.freeze({
            ...STRATOMICON_UI.dom,
            observeTileVisibility(target, options) {
                observeCalls += 1;
                observedTargetIsSurface = target === tileSurface;
                return STRATOMICON_UI.dom.observeTileVisibility(target, options);
            },
        }),
    });

    let queryCalls = 0;
    /** @type {Map<string, Set<Function>>} */
    const eventHandlers = new Map();
    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: {
                children: [
                    { arguments: [{ kind: "bare", value: "entities" }], kind: "field", name: "target" },
                ],
                directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
                id: "qryHide",
                modified: "2026-12-30T00:00:00Z",
            },
            reactiveRefreshDebounceMs: 5,
        },
        onEvent(topic, fn) {
            if (!eventHandlers.has(topic)) {
                eventHandlers.set(topic, new Set());
            }
            eventHandlers.get(topic).add(fn);
            return () => eventHandlers.get(topic)?.delete(fn);
        },
        transport: {
            async queryVault() {
                queryCalls += 1;
                return { hasMore: false, items: [], nextCursor: null, offset: 0, totalCount: 0 };
            },
        },
        ui: spiedUi,
    });

    element.setPluginContext(bundle.context);
    await flushMicrotasks();
    assert.equal(observeCalls, 1, "must observe enclosing tile visibility via ui.dom.observeTileVisibility");
    assert.equal(observedTargetIsSurface, true, "must observe enclosing .tile-window-surface");
    assert.equal(queryCalls, 1, "initial visible mount executes query once");

    // Hide tile -> vault events must mark dirty without firing queryVault.
    tileSurface.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    for (const topic of ["core:entity:created", "core:entity:updated", "core:index:rebuilt"]) {
        for (const fn of eventHandlers.get(topic) ?? []) {
            fn({});
        }
    }
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 20));
    await flushMicrotasks();
    assert.equal(queryCalls, 1, "must perform 0 queries while enclosing tile is hidden");

    // Restore tile -> flushes dirty state with exactly 1 query.
    tileSurface.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.equal(queryCalls, 2, "restoring dirty hidden tile must trigger exactly 1 refresh");

    // Hiding and restoring without new events must fire 0 extra queries.
    tileSurface.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    tileSurface.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.equal(queryCalls, 2, "restoring clean hidden tile must not issue redundant query");
});

test("StratomiconQueryTableBlock renders stratomicon-ui components and emits sanitized structured logs on failures", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    t.after(() => disposePluginRuntime());

    const QueryCtor = globalObject.customElements.get(QUERY_TABLE_TAG_NAME);
    const element = new QueryCtor();
    element.ownerDocument = documentObject;

    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const logEntries = [];
    const logSpy = {
        error(event, fields) {
            logEntries.push({ event, fields: fields ?? {}, level: "error" });
            return Promise.resolve({ recorded: true });
        },
        warn(event, fields) {
            logEntries.push({ event, fields: fields ?? {}, level: "warn" });
            return Promise.resolve({ recorded: true });
        },
    };

    let mode = "ok_empty";
    let failPlugins = false;
    const transport = {
        async listPlugins() {
            if (failPlugins) {
                const err = new Error("Plugin registry offline");
                /** @type {any} */ (err).code = "plugins_offline";
                throw err;
            }
            return [];
        },
        async queryVault(query) {
            if (mode === "query_fail") {
                const err = new Error("Query syntax error");
                /** @type {any} */ (err).code = "invalid_query";
                throw err;
            }
            if (mode === "cursor_fail_both") {
                if (query.pagination?.cursor) {
                    const cursorErr = new Error("Expired cursor");
                    /** @type {any} */ (cursorErr).code = "invalid_cursor";
                    throw cursorErr;
                }
                const retryErr = new Error("Index crashed on retry");
                /** @type {any} */ (retryErr).code = "index_unavailable";
                throw retryErr;
            }
            if (mode === "page_one_with_more") {
                return {
                    hasMore: true,
                    items: [
                        {
                            blockCount: 1,
                            blockFields: [],
                            directive: "document",
                            fields: [
                                { arguments: [{ kind: "bare", value: "active" }], name: "status" },
                                { arguments: [{ kind: "bare", value: "true" }], name: "done" },
                            ],
                            id: "4dOcLg0001",
                            kind: "entity",
                            relativePath: "Alpha.nom",
                            titlePlain: "Alpha",
                        },
                    ],
                    limit: 1,
                    nextCursor: "offset:1",
                    offset: 0,
                    target: "entities",
                    totalCount: 2,
                };
            }
            return { hasMore: false, items: [], nextCursor: null, offset: 0, totalCount: 0 };
        },
    };

    const viewRefBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "missing-plugin:board" }], kind: "field", name: "view_ref" },
            { arguments: [{ kind: "bare", value: "entities" }], kind: "field", name: "target" },
            {
                arguments: [
                    { kind: "bare", value: "status" },
                    { kind: "quoted", value: "Status" },
                    { kind: "bare", value: "left" },
                    { kind: "bare", value: "badge" },
                ],
                kind: "field",
                name: "column",
            },
            {
                arguments: [
                    { kind: "bare", value: "done" },
                    { kind: "quoted", value: "Done" },
                    { kind: "bare", value: "left" },
                    { kind: "bare", value: "boolean" },
                ],
                kind: "field",
                name: "column",
            },
        ],
        directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
        id: "qryLog",
        modified: "2026-12-30T00:00:00Z",
    };

    const bundle = makeTableBlockContext(documentObject, globalObject, {
        log: logSpy,
        nom: { block: viewRefBlock, isEditing: false, vaultEpoch: 1 },
        transport,
    });

    // 1. Missing view_ref + empty result renders createSearchInput(sm), createBadge, createBanner, createEmptyState(compact).
    element.setPluginContext(bundle.context);
    await flushMicrotasks();

    assert.equal(
        element.querySelector(".skit-search-input.skit-search-input-sm") !== null,
        true,
        "quick filter must adopt createSearchInput({ size: 'sm' })"
    );
    assert.equal(
        element.querySelector(".skit-badge.query-table-count-pill") !== null,
        true,
        "count pill must adopt createBadge"
    );
    assert.equal(
        element.querySelector(".skit-banner.query-table-notice-warn") !== null,
        true,
        "missing view_ref warning must adopt createBanner"
    );
    assert.equal(
        element.querySelector(".skit-empty-state.skit-empty-state-compact") !== null,
        true,
        "empty query result must adopt createEmptyState({ compact: true })"
    );
    assert.deepEqual(
        logEntries.find((entry) => entry.event === "table.view_ref_missing"),
        {
            event: "table.view_ref_missing",
            fields: { code: "view_ref_missing", hasViewRef: true, target: "entities" },
            level: "warn",
        }
    );

    // 2. Populated row renders cell badges via createBadge.
    mode = "page_one_with_more";
    element.querySelector('button[data-query-action="refresh"]')?.click();
    await flushMicrotasks();
    assert.ok(
        element.querySelectorAll(".skit-badge.query-table-badge").length >= 2,
        "badge and boolean cells must render via createBadge"
    );

    // 3. Cursor reset retry failure emits table.cursor_reset_failed.
    mode = "cursor_fail_both";
    element.querySelector('button[data-query-action="next-page"]')?.click();
    await flushMicrotasks();
    assert.deepEqual(
        logEntries.find((entry) => entry.event === "table.cursor_reset_failed"),
        {
            event: "table.cursor_reset_failed",
            fields: { code: "index_unavailable", hasViewRef: true, target: "entities" },
            level: "error",
        }
    );
    assert.equal(
        element.querySelector(".skit-banner.query-table-notice-error") !== null,
        true,
        "error state must render via createBanner"
    );

    // 4. Direct queryVault error emits table.query_failed.
    mode = "query_fail";
    element.querySelector('button[data-query-action="refresh"]')?.click();
    await flushMicrotasks();
    assert.deepEqual(
        logEntries.find((entry) => entry.event === "table.query_failed"),
        {
            event: "table.query_failed",
            fields: { code: "invalid_query", hasViewRef: true, target: "entities" },
            level: "error",
        }
    );

    // 5. listPlugins failure (on new vaultEpoch so cache misses) emits table.plugins_list_failed.
    failPlugins = true;
    element.updateNomContext({ ...bundle.context.nom, vaultEpoch: 2 });
    await flushMicrotasks();
    assert.deepEqual(
        logEntries.find((entry) => entry.event === "table.plugins_list_failed"),
        {
            event: "table.plugins_list_failed",
            fields: { code: "plugins_offline", hasViewRef: true, target: "entities" },
            level: "warn",
        }
    );
});

test("StratomiconTableBlock syncExternalModel reconciles non-active cells, caption visibility, and unfocused inputs while preserving active focus and guarding caption focus swaps", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    const harness = createBlockCardFocusHarness(documentObject);

    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    const element = new TableCtor();
    element.ownerDocument = documentObject;
    harness.bodySlot.appendChild(element);
    t.after(() => disposePluginRuntime());

    const makeBlock = (header, rows, options = {}) => {
        const children = [];
        if (options.caption) {
            children.push({
                arguments: [{ kind: "quoted", value: options.caption }],
                kind: "field",
                name: "caption",
            });
        }
        if (header !== null) {
            children.push({
                arguments: header.map((value) => ({ kind: "quoted", value })),
                kind: "field",
                name: "header",
            });
        }
        if (Array.isArray(options.align)) {
            children.push({
                arguments: options.align.map((value) => ({ kind: "bare", value })),
                kind: "field",
                name: "align",
            });
        }
        for (const row of rows) {
            children.push({
                arguments: row.map((value) => ({ kind: "quoted", value })),
                kind: "field",
                name: "row",
            });
        }
        return {
            children,
            directive: APP_TABLE_BLOCK_DIRECTIVE,
            id: "tblSync",
            modified: "2026-12-30T00:00:00Z",
        };
    };

    const initialBlock = makeBlock(
        ["Name", "Score"],
        [
            ["Alpha", "10"],
            ["Beta", "20"],
        ]
    );
    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: initialBlock,
            focusHint: { col: 0, row: 0, section: "body" },
            isEditing: true,
        },
    });
    element.setPluginContext(bundle.context);

    const initialTextarea = element.querySelector("textarea[data-table-cell-input]");
    assert.ok(initialTextarea !== null, "active textarea must mount for body (0,0)");
    assert.equal(documentObject.activeElement === initialTextarea, true);
    initialTextarea.selectionStart = 2;
    initialTextarea.selectionEnd = 4;

    // External update while (0,0) textarea is focused: updates non-active cells, alignment, and caption without losing caret/focus.
    const externalBlock = makeBlock(
        ["Name", "Points"],
        [
            ["Alpha", "99"],
            ["Gamma", "20"],
        ],
        { align: ["left", "right"], caption: "External caption" }
    );
    element.updateNomContext({ ...bundle.context.nom, block: externalBlock });

    assert.equal(
        element.querySelector("textarea[data-table-cell-input]") === initialTextarea,
        true,
        "syncExternalModel must keep active textarea DOM node identity"
    );
    assert.equal(
        documentObject.activeElement === initialTextarea,
        true,
        "syncExternalModel must preserve active textarea focus"
    );
    assert.equal(initialTextarea.selectionStart, 2, "syncExternalModel must preserve caret start");
    assert.equal(initialTextarea.selectionEnd, 4, "syncExternalModel must preserve caret end");
    assert.equal(
        element.querySelector('th[data-cell-section="header"][data-cell-col="1"]')?.textContent,
        "Points",
        "syncExternalModel must reconcile changed non-active header cell preview"
    );
    assert.equal(
        element.querySelector('td[data-cell-row="0"][data-cell-col="1"]')?.textContent,
        "99",
        "syncExternalModel must reconcile changed non-active body cell preview"
    );
    assert.equal(
        element.querySelector('td[data-cell-row="1"][data-cell-col="0"]')?.textContent,
        "Gamma",
        "syncExternalModel must reconcile changed second-row body cell preview"
    );
    const alignedCell = element.querySelector('td[data-cell-row="0"][data-cell-col="1"]');
    assert.equal(alignedCell?.getAttribute("data-align"), "right");
    assert.equal(alignedCell?.classList.contains("skit-tabular"), true);

    const captionInput = element.querySelector(".table-editor-caption-input");
    assert.ok(captionInput !== null, "syncExternalModel must reveal caption input when external caption is added");
    assert.equal(captionInput.value, "External caption");
    assert.equal(
        element.querySelector('button[data-table-action="toggle-caption"]')?.getAttribute("aria-pressed"),
        "true"
    );
    assert.equal(harness.getCommitCount(), 0, "syncExternalModel must not trigger premature commit");

    // Caption focus DOM swap must be wrapped in runWithFocusGuard so detach-induced focusout cannot commit the block.
    const activeCellNode = element.querySelector('td[data-cell-row="0"][data-cell-col="0"]');
    assert.ok(activeCellNode !== null);
    const originalCellReplaceChildren = activeCellNode.replaceChildren.bind(activeCellNode);
    activeCellNode.replaceChildren = (...nodes) => {
        const previousActive = documentObject.activeElement;
        documentObject.activeElement = documentObject.body;
        initialTextarea.dispatchEvent({ bubbles: true, relatedTarget: null, type: "focusout" });
        documentObject.activeElement = previousActive;
        return originalCellReplaceChildren(...nodes);
    };
    captionInput.focus();
    assert.equal(
        harness.getCommitCount(),
        0,
        "caption focus DOM swap must guard detach-triggered focusout inside runWithFocusGuard"
    );

    // Return focus to cell (0,0), then blur (unfocused split-view pane) and apply external updates.
    activeCellNode.click();
    const refocusedTextarea = element.querySelector("textarea[data-table-cell-input]");
    assert.ok(refocusedTextarea !== null);
    refocusedTextarea.blur();
    assert.equal(documentObject.activeElement === null, true);

    const splitPaneBlock = makeBlock(
        ["Name", "Points"],
        [
            ["Alpha External", "99"],
            ["Gamma", "20"],
        ],
        { align: ["left", "right"], caption: "Split caption" }
    );
    element.updateNomContext({ ...bundle.context.nom, block: splitPaneBlock });
    assert.equal(
        refocusedTextarea.value,
        "Alpha External",
        "syncExternalModel must reconcile unfocused active cell textarea value"
    );
    assert.equal(
        captionInput.value,
        "Split caption",
        "syncExternalModel must reconcile unfocused caption input value"
    );
    assert.equal(
        documentObject.activeElement === null,
        true,
        "syncExternalModel must not steal focus when editor is unfocused"
    );

    // Clearing caption externally while unfocused hides the caption row cleanly.
    const noCaptionBlock = makeBlock(
        ["Name", "Points"],
        [
            ["Alpha External", "99"],
            ["Gamma", "20"],
        ],
        { align: ["left", "right"], caption: "" }
    );
    element.updateNomContext({ ...bundle.context.nom, block: noCaptionBlock });
    assert.equal(
        element.querySelector(".table-editor-caption-input") === null,
        true,
        "syncExternalModel must hide unfocused caption input when external caption is cleared"
    );
    assert.equal(
        element.querySelector('button[data-table-action="toggle-caption"]')?.getAttribute("aria-pressed"),
        "false"
    );

    // Structural row addition via syncExternalModel while unfocused renders new row without stealing focus.
    const expandedBlock = makeBlock(
        ["Name", "Points"],
        [
            ["Alpha External", "99"],
            ["Gamma", "20"],
            ["Delta", "30"],
        ],
        { align: ["left", "right"] }
    );
    element.updateNomContext({ ...bundle.context.nom, block: expandedBlock });
    assert.equal(element.querySelectorAll("tbody tr.table-editor-body-row").length, 3);
    assert.equal(
        element.querySelector('td[data-cell-row="2"][data-cell-col="0"]')?.textContent,
        "Delta"
    );
    assert.equal(
        documentObject.activeElement === null,
        true,
        "structural syncExternalModel must not steal focus when editor is unfocused"
    );
});

test("StratomiconTableBlock updates alignment in place, delegates table cell listeners, and patches inserted/deleted rows incrementally", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ innerHeight: 600, innerWidth: 800 });
    registerNomComponents(globalObject);
    const harness = createBlockCardFocusHarness(documentObject);

    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    const element = new TableCtor();
    element.ownerDocument = documentObject;
    harness.bodySlot.appendChild(element);
    t.after(() => disposePluginRuntime());

    const tableBlock = {
        children: [
            {
                arguments: [
                    { kind: "quoted", value: "Col A" },
                    { kind: "quoted", value: "Col B" },
                    { kind: "quoted", value: "Col C" },
                ],
                kind: "field",
                name: "header",
            },
            {
                arguments: [
                    { kind: "quoted", value: "r0c0" },
                    { kind: "quoted", value: "r0c1" },
                    { kind: "quoted", value: "r0c2" },
                ],
                kind: "field",
                name: "row",
            },
            {
                arguments: [
                    { kind: "quoted", value: "r1c0" },
                    { kind: "quoted", value: "r1c1" },
                    { kind: "quoted", value: "r1c2" },
                ],
                kind: "field",
                name: "row",
            },
            {
                arguments: [
                    { kind: "quoted", value: "r2c0" },
                    { kind: "quoted", value: "r2c1" },
                    { kind: "quoted", value: "r2c2" },
                ],
                kind: "field",
                name: "row",
            },
        ],
        directive: APP_TABLE_BLOCK_DIRECTIVE,
        id: "tblPerf",
        modified: "2026-12-30T00:00:00Z",
    };

    const bundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: tableBlock,
            focusHint: { col: 1, row: 0, section: "body" },
            isEditing: true,
        },
    });
    element.setPluginContext(bundle.context);

    const root = element.querySelector(".table-editor-root");
    assert.ok(root !== null);
    harness.installDetachFocusOutHook(root);

    // 1. Delegated table listeners: individual cells must hold 0 per-cell click/mousedown closures.
    const allCells = element.querySelectorAll("th.table-editor-cell, td.table-editor-cell");
    assert.equal(allCells.length, 12, "3x(1+3) grid must have 12 cells");
    for (const cell of allCells) {
        assert.equal(
            cell.listenerCount(),
            0,
            "table cells must rely on delegated table listeners with 0 per-cell listeners"
        );
    }

    // Delegated mousedown prevents default on non-active cell and preserves default on active cell.
    const nonActiveCell = element.querySelector('td[data-cell-row="1"][data-cell-col="2"]');
    const activeCellEl = element.querySelector('td[data-cell-row="0"][data-cell-col="1"]');
    assert.ok(nonActiveCell !== null && activeCellEl !== null);
    const nonActiveDown = nonActiveCell.dispatchEvent({ cancelable: true, type: "mousedown" });
    assert.equal(nonActiveDown.defaultPrevented, true, "delegated mousedown on non-active cell must preventDefault");
    const activeDown = activeCellEl.dispatchEvent({ cancelable: true, type: "mousedown" });
    assert.equal(activeDown.defaultPrevented, false, "delegated mousedown on active cell must allow caret placement");

    // 2. Column alignment updates in place without tearing down table, toolbar, or active textarea.
    const initialTable = element.querySelector("table.table-editor-table");
    const initialToolbar = element.querySelector(".table-editor-toolbar");
    const initialTextarea = element.querySelector("textarea[data-table-cell-input]");
    const headerCol1 = element.querySelector('th[data-cell-section="header"][data-cell-col="1"]');
    const row2Col1 = element.querySelector('td[data-cell-row="2"][data-cell-col="1"]');
    assert.ok(
        initialTable !== null &&
            initialToolbar !== null &&
            initialTextarea !== null &&
            headerCol1 !== null &&
            row2Col1 !== null
    );

    const alignRightBtn = element.querySelector('button[data-table-align="right"]');
    assert.ok(alignRightBtn !== null);
    alignRightBtn.click();

    assert.equal(
        element.querySelector("table.table-editor-table") === initialTable,
        true,
        "toolbar alignment change must not tear down table DOM"
    );
    assert.equal(
        element.querySelector(".table-editor-toolbar") === initialToolbar,
        true,
        "toolbar alignment change must not tear down toolbar DOM"
    );
    assert.equal(
        element.querySelector("textarea[data-table-cell-input]") === initialTextarea,
        true,
        "toolbar alignment change must preserve active textarea DOM node"
    );
    assert.equal(headerCol1.getAttribute("data-align"), "right");
    assert.equal(headerCol1.classList.contains("skit-tabular"), true);
    assert.equal(row2Col1.getAttribute("data-align"), "right");
    assert.equal(row2Col1.classList.contains("skit-tabular"), true);
    assert.equal(initialTextarea.getAttribute("data-align"), "right");
    assert.equal(alignRightBtn.classList.contains("is-active"), true);

    // Column grip menu alignment also updates in place without teardown and restores focus.
    const col2Grip = element.querySelector('button[data-col-grip="2"]');
    assert.ok(col2Grip !== null);
    col2Grip.click();
    const col2Menu = element.querySelector('[data-table-menu="col-2"]');
    assert.ok(col2Menu !== null);
    const alignCenterItem = Array.from(col2Menu.querySelectorAll(".table-grip-menu-item")).find(
        (btn) => btn.textContent === "Align center"
    );
    assert.ok(alignCenterItem !== undefined);
    alignCenterItem.click();
    assert.equal(
        element.querySelector("table.table-editor-table") === initialTable,
        true,
        "column grip menu alignment must update in place without table teardown"
    );
    assert.equal(
        element.querySelector('td[data-cell-row="1"][data-cell-col="2"]')?.getAttribute("data-align"),
        "center"
    );
    assert.equal(
        harness.card.contains(documentObject.activeElement),
        true,
        "column grip menu alignment must keep focus inside .block-card"
    );

    // 3. Incremental row append via + Add row preserves untouched row DOM nodes.
    const initialBodyRows = element.querySelectorAll("tbody tr.table-editor-body-row");
    const row0El = initialBodyRows[0];
    const row1El = initialBodyRows[1];
    const row2El = initialBodyRows[2];
    const addRowBtn = element.querySelector('button[data-table-action="add-row"]');
    assert.ok(addRowBtn !== null);
    addRowBtn.click();

    const afterAppendRows = element.querySelectorAll("tbody tr.table-editor-body-row");
    assert.equal(afterAppendRows.length, 4);
    assert.equal(
        element.querySelector("table.table-editor-table") === initialTable,
        true,
        "appending a row must not tear down table DOM"
    );
    assert.equal(afterAppendRows[0] === row0El, true, "row 0 tr must stay identical after append");
    assert.equal(afterAppendRows[1] === row1El, true, "row 1 tr must stay identical after append");
    assert.equal(afterAppendRows[2] === row2El, true, "row 2 tr must stay identical after append");
    assert.equal(
        afterAppendRows[3].contains(documentObject.activeElement),
        true,
        "appended row cell must receive active focus"
    );

    // 4. Incremental middle row insert via row grip menu ("Insert row above" on row 1) reindexes shifted rows.
    const row1Grip = element.querySelector('button[data-row-grip="1"]');
    assert.ok(row1Grip !== null);
    row1Grip.click();
    const row1Menu = element.querySelector('[data-table-menu="row-1"]');
    assert.ok(row1Menu !== null);
    const insertAboveItem = Array.from(row1Menu.querySelectorAll(".table-grip-menu-item")).find(
        (btn) => btn.textContent === "Insert row above"
    );
    assert.ok(insertAboveItem !== undefined);
    insertAboveItem.click();

    const afterInsertRows = element.querySelectorAll("tbody tr.table-editor-body-row");
    assert.equal(afterInsertRows.length, 5);
    assert.equal(
        element.querySelector("table.table-editor-table") === initialTable,
        true,
        "middle row insert must not tear down table DOM"
    );
    assert.equal(afterInsertRows[0] === row0El, true, "row 0 tr must stay identical after middle insert");
    assert.equal(afterInsertRows[2] === row1El, true, "shifted row 1 tr must stay identical at index 2");
    assert.equal(afterInsertRows[3] === row2El, true, "shifted row 2 tr must stay identical at index 3");
    assert.equal(
        afterInsertRows[2].querySelector("td.table-editor-cell")?.getAttribute("data-cell-row"),
        "2",
        "shifted row cells must reindex data-cell-row"
    );
    assert.equal(
        afterInsertRows[2].querySelector(".table-grip-btn")?.getAttribute("data-row-grip"),
        "2",
        "shifted row grip button must reindex data-row-grip"
    );

    // Clicking a cell in shifted row 2 activates row 2 (r1c1) via delegated listener.
    const shiftedCell = afterInsertRows[2].querySelector('td[data-cell-col="1"]');
    assert.ok(shiftedCell !== null);
    shiftedCell.click();
    assert.equal(
        element.querySelector("textarea[data-table-cell-input]")?.value,
        "r1c1",
        "delegated click on reindexed row must activate exact shifted cell value"
    );

    // 5. Incremental row delete via row grip menu removes only the target row and reindexes trailing rows.
    const insertedRowGrip = element.querySelector('button[data-row-grip="1"]');
    assert.ok(insertedRowGrip !== null);
    insertedRowGrip.click();
    const deleteMenu = element.querySelector('[data-table-menu="row-1"]');
    assert.ok(deleteMenu !== null);
    const deleteRowItem = Array.from(deleteMenu.querySelectorAll(".table-grip-menu-item")).find(
        (btn) => btn.textContent === "Delete row"
    );
    assert.ok(deleteRowItem !== undefined);
    deleteRowItem.click();

    const afterDeleteRows = element.querySelectorAll("tbody tr.table-editor-body-row");
    assert.equal(afterDeleteRows.length, 4);
    assert.equal(
        element.querySelector("table.table-editor-table") === initialTable,
        true,
        "deleting a row must not tear down table DOM"
    );
    assert.equal(afterDeleteRows[0] === row0El, true, "row 0 tr must stay identical after delete");
    assert.equal(afterDeleteRows[1] === row1El, true, "row 1 tr must stay identical after delete");
    assert.equal(afterDeleteRows[2] === row2El, true, "row 2 tr must stay identical after delete");
    assert.equal(
        afterDeleteRows[1].querySelector("td.table-editor-cell")?.getAttribute("data-cell-row"),
        "1",
        "surviving row cells must reindex data-cell-row after delete"
    );
    assert.equal(
        harness.card.contains(documentObject.activeElement),
        true,
        "deleting row must keep focus inside .block-card"
    );

    // 6. Tab at last cell appends a new row incrementally without tearing down the table.
    const lastCellBeforeTab = element.querySelector('td[data-cell-row="3"][data-cell-col="2"]');
    assert.ok(lastCellBeforeTab !== null);
    lastCellBeforeTab.click();
    const lastCellTextarea = element.querySelector("textarea[data-table-cell-input]");
    assert.ok(lastCellTextarea !== null);
    lastCellTextarea.dispatchEvent({ key: "Tab", type: "keydown" });
    const afterTabAppendRows = element.querySelectorAll("tbody tr.table-editor-body-row");
    assert.equal(afterTabAppendRows.length, 5);
    assert.equal(
        element.querySelector("table.table-editor-table") === initialTable,
        true,
        "Tab row append must patch incrementally without tearing down table DOM"
    );
    assert.equal(afterTabAppendRows[0] === row0El, true);
    assert.equal(afterTabAppendRows[4].contains(documentObject.activeElement), true);
    assert.equal(harness.getCommitCount(), 0, "incremental row operations must not commit prematurely");
});

test("StratomiconQueryTableBlock shares listPlugins cache across blocks, filters all entity events by resolved viewRef entityType, and patches tbody only on quick-filter", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    const safeTimers = createSafeTestTimers(t);
    globalObject.setTimeout = safeTimers.setTimeout;
    globalObject.clearTimeout = safeTimers.clearTimeout;
    t.after(() => disposePluginRuntime());

    const QueryCtor = globalObject.customElements.get(QUERY_TABLE_TAG_NAME);

    let transportAListCalls = 0;
    let transportBListCalls = 0;
    /** @type {Array<VaultQuery>} */
    const executedQueries = [];
    /** @type {Map<string, Set<Function>>} */
    const eventHandlers = new Map();

    const taskPluginsResponse = [
        {
            active: true,
            declarativeViews: [
                {
                    actions: [],
                    columns: [{ field: "title", label: "Task", renderer: "text", sortable: true }],
                    description: "",
                    entityId: "7vIwTsk002",
                    groupBy: null,
                    groupOrder: [],
                    icon: "grid",
                    id: "open-tasks",
                    order: 10,
                    pageSize: 50,
                    source: {
                        blockType: null,
                        entityType: "task",
                        filters: [],
                        pathPrefix: "",
                        sorts: [],
                        target: "entities",
                    },
                    title: "Open tasks",
                    viewSpec: "0.1.0",
                    viewType: "table",
                },
            ],
            id: "task-tracker",
            name: "Task tracker",
        },
    ];

    const makeItemsResponse = () => ({
        hasMore: false,
        indexStatus: "current",
        items: [
            {
                blockCount: 1,
                blockFields: [],
                directive: "task",
                fields: [],
                id: "4tSk000001",
                incomingLinkCount: 0,
                kind: "entity",
                modified: "2026-12-30T00:00:00Z",
                outgoingLinkCount: 0,
                relativePath: "Tasks/Alkara.nom",
                revision: "sha256:aa",
                titlePlain: "Alkara Survey",
                validationErrorCount: 0,
                validationStatus: "matched",
                validationWarningCount: 0,
            },
            {
                blockCount: 1,
                blockFields: [],
                directive: "task",
                fields: [],
                id: "4tSk000002",
                incomingLinkCount: 0,
                kind: "entity",
                modified: "2026-12-30T00:00:00Z",
                outgoingLinkCount: 0,
                relativePath: "Tasks/Boreal.nom",
                revision: "sha256:bb",
                titlePlain: "Boreal Outpost",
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
        totalCount: 2,
    });

    const transportA = {
        async listPlugins() {
            transportAListCalls += 1;
            return taskPluginsResponse;
        },
        async queryVault(query) {
            executedQueries.push(query);
            return makeItemsResponse();
        },
    };
    const transportB = {
        async listPlugins() {
            transportBListCalls += 1;
            return taskPluginsResponse;
        },
        async queryVault(query) {
            executedQueries.push(query);
            return makeItemsResponse();
        },
    };

    const onEvent = (topic, handler) => {
        if (!eventHandlers.has(topic)) {
            eventHandlers.set(topic, new Set());
        }
        eventHandlers.get(topic).add(handler);
        return () => eventHandlers.get(topic)?.delete(handler);
    };
    const emitEvent = (topic, payload) => {
        for (const handler of eventHandlers.get(topic) ?? []) {
            handler(payload);
        }
    };

    // Note: block intentionally omits entity_type so effective entityType ("task") comes from view_ref!
    const makeViewRefBlock = (id) => ({
        children: [
            { arguments: [{ kind: "quoted", value: "task-tracker:open-tasks" }], kind: "field", name: "view_ref" },
        ],
        directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
        id,
        modified: "2026-12-30T00:00:00Z",
    });

    const blocks = [0, 1, 2].map((index) => {
        const el = new QueryCtor();
        el.ownerDocument = documentObject;
        const bundle = makeTableBlockContext(documentObject, globalObject, {
            nom: {
                block: makeViewRefBlock(`qryShared${index}`),
                isEditing: false,
                reactiveRefreshDebounceMs: 5,
                vaultEpoch: 1,
            },
            onEvent,
            transport: transportA,
        });
        return { bundle, el };
    });

    // 1. Mounting 3 view_ref blocks concurrently must share 1 listPlugins() call.
    for (const entry of blocks) {
        entry.el.setPluginContext(entry.bundle.context);
    }
    await flushMicrotasks();
    assert.equal(transportAListCalls, 1, "3 concurrent view_ref blocks must share 1 listPlugins() call");
    assert.equal(executedQueries.length, 3, "all 3 blocks must execute their queryVault calls");

    // 2. Reactive entity events (created/updated/deleted/moved) with unrelated directive are ignored via view_ref entityType.
    const queryCountBeforeUnrelated = executedQueries.length;
    for (const topic of [
        "core:entity:created",
        "core:entity:updated",
        "core:entity:deleted",
        "core:entity:moved",
    ]) {
        emitEvent(topic, { event: { entityDirective: "document" } });
    }
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 20));
    await flushMicrotasks();
    assert.equal(
        executedQueries.length,
        queryCountBeforeUnrelated,
        "unrelated entityDirective on created/updated/deleted/moved must be ignored via resolved view_ref entityType"
    );

    // Matching entityDirective ("task") triggers refresh on all 3 blocks.
    emitEvent("core:entity:deleted", { event: { entityDirective: "task" } });
    await new Promise((resolve) => safeTimers.setTimeout(resolve, 20));
    await flushMicrotasks();
    assert.equal(
        executedQueries.length,
        queryCountBeforeUnrelated + 3,
        "matching entityDirective on core:entity:deleted must refresh blocks"
    );

    // 3. Quick-filter keystrokes patch ONLY tbody rows while preserving thead and sort button DOM nodes.
    const primaryEl = blocks[0].el;
    const initialThead = primaryEl.querySelector("thead");
    const initialSortBtn = primaryEl.querySelector('button[data-query-sort="title"]');
    const initialTbody = primaryEl.querySelector("tbody");
    const filterInput = primaryEl.querySelector(".query-table-filter-input");
    assert.ok(
        initialThead !== null &&
            initialSortBtn !== null &&
            initialTbody !== null &&
            filterInput !== null
    );

    filterInput.value = "alkara";
    filterInput.dispatchEvent({ type: "input" });
    assert.equal(primaryEl.querySelectorAll(".query-table-row").length, 1);
    assert.equal(
        primaryEl.querySelector("thead") === initialThead,
        true,
        "quick-filter must preserve exact thead DOM node"
    );
    assert.equal(
        primaryEl.querySelector('button[data-query-sort="title"]') === initialSortBtn,
        true,
        "quick-filter must preserve exact sort button DOM node and listeners"
    );
    assert.equal(
        primaryEl.querySelector("tbody") === initialTbody,
        true,
        "quick-filter must patch tbody rows in place"
    );

    // Empty filter state and recovery also preserve thead DOM identity and sort listeners.
    filterInput.value = "no-such-task";
    filterInput.dispatchEvent({ type: "input" });
    assert.equal(primaryEl.querySelectorAll(".query-table-row").length, 0);
    filterInput.value = "boreal";
    filterInput.dispatchEvent({ type: "input" });
    assert.equal(primaryEl.querySelectorAll(".query-table-row").length, 1);
    assert.equal(
        primaryEl.querySelector("thead") === initialThead,
        true,
        "recovering from empty quick-filter must preserve exact thead DOM node"
    );

    const queryCountBeforeSort = executedQueries.length;
    initialSortBtn.click();
    await flushMicrotasks();
    assert.equal(
        executedQueries.length,
        queryCountBeforeSort + 1,
        "preserved sort button listener must remain functional after quick-filter"
    );

    // 4. plugins:changed, transport switch, and vaultEpoch each invalidate shared plugin cache cleanly.
    emitEvent("plugins:changed", {});
    blocks[0].el.querySelector('button[data-query-action="refresh"]')?.click();
    blocks[1].el.querySelector('button[data-query-action="refresh"]')?.click();
    await flushMicrotasks();
    assert.equal(
        transportAListCalls,
        2,
        "concurrent refreshes after plugins:changed must share 1 fresh listPlugins() call"
    );

    const switchedBundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: makeViewRefBlock("qrySwitched"),
            isEditing: false,
            reactiveRefreshDebounceMs: 5,
            vaultEpoch: 1,
        },
        onEvent,
        transport: transportB,
    });
    blocks[2].el.setPluginContext(switchedBundle.context);
    await flushMicrotasks();
    assert.equal(
        transportBListCalls,
        1,
        "switching transport must fetch plugins from the new transport instead of reusing old transport cache"
    );

    blocks[0].el.updateNomContext({ ...blocks[0].bundle.context.nom, vaultEpoch: 2 });
    blocks[1].el.updateNomContext({ ...blocks[1].bundle.context.nom, vaultEpoch: 2 });
    await flushMicrotasks();
    assert.equal(
        transportAListCalls,
        3,
        "concurrent vaultEpoch transitions must share 1 fresh listPlugins() call"
    );

    // 5. Plugin runtime reload (disposePluginRuntime) invalidates the shared module-level cache.
    disposePluginRuntime();
    const reloadedEl = new QueryCtor();
    reloadedEl.ownerDocument = documentObject;
    const reloadedBundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: makeViewRefBlock("qryReloaded"),
            isEditing: false,
            reactiveRefreshDebounceMs: 5,
            vaultEpoch: 2,
        },
        onEvent,
        transport: transportA,
    });
    reloadedEl.setPluginContext(reloadedBundle.context);
    await flushMicrotasks();
    assert.equal(
        transportAListCalls,
        4,
        "disposePluginRuntime must invalidate shared listPlugins cache for reloaded components"
    );
});

test("app-table fixes query edit sync/stale nom closure, supports trimMemory/trimPluginMemory, delegates resting/query clicks, contains layout/paint, catches grip clipboard errors, and emits table.query.execute trace", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    registerNomComponents(globalObject);
    t.after(() => disposePluginRuntime());

    // 1. app-table.css enforces contain: layout paint on .table-block-resting and .query-table-resting.
    const cssText = readFileSync(APP_TABLE_CSS_URL, "utf8");
    assert.equal(
        /\.table-block-resting,\s*\.query-table-resting\s*\{[\s\S]*?contain:\s*layout paint;/.test(
            cssText
        ),
        true,
        "app-table.css must set contain: layout paint on resting table/query blocks"
    );

    // 2. Resting <stratomicon-table-block> delegates clicks via <table> (0 per-cell listeners) and preserves header/body cell editing.
    const TableCtor = globalObject.customElements.get(TABLE_BLOCK_TAG_NAME);
    const tableEl = new TableCtor();
    tableEl.ownerDocument = documentObject;
    const startEditHints = [];
    const restingBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "A" }, { kind: "quoted", value: "B" }], kind: "field", name: "header" },
            { arguments: [{ kind: "quoted", value: "r0c0" }, { kind: "quoted", value: "r0c1" }], kind: "field", name: "row" },
            { arguments: [{ kind: "quoted", value: "r1c0" }, { kind: "quoted", value: "r1c1" }], kind: "field", name: "row" },
        ],
        directive: APP_TABLE_BLOCK_DIRECTIVE,
        id: "tblDelRest1",
        modified: "2026-12-30T00:00:00Z",
    };
    const tableBundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: restingBlock,
            isEditing: false,
            onStartEdit: (hint) => startEditHints.push(hint),
            readOnly: false,
        },
    });
    tableEl.setPluginContext(tableBundle.context);

    const headerCells = tableEl.querySelectorAll("th.table-block-th");
    const bodyCells = tableEl.querySelectorAll("td.table-block-td");
    assert.equal(headerCells.length, 2);
    assert.equal(bodyCells.length, 4);
    for (const cell of [...headerCells, ...bodyCells]) {
        assert.equal(
            (cell.listeners.get("click:bubble")?.size ?? 0),
            0,
            "resting table cells must not register individual click listeners"
        );
    }
    headerCells[1].click();
    bodyCells[3].click();
    assert.deepEqual(startEditHints, [
        { col: 1, row: 0, section: "header" },
        { col: 1, row: 1, section: "body" },
    ]);

    // 3. table_grip_menus catches rejected clipboard.write() / clipboard.read(), logs sanitized table.clipboard_failed, and surfaces Sentence-case notice.
    const gripWarnings = [];
    const editTableEl = new TableCtor();
    editTableEl.ownerDocument = documentObject;
    const rejectingClipboard = {
        getInfo: () => ({ hasContent: true, types: ["plugin:app-table/column", "plugin:app-table/row"] }),
        async read() {
            throw Object.assign(new Error("Clipboard read denied on /secret/path"), {
                code: "clipboard_denied",
            });
        },
        async write() {
            throw Object.assign(new Error("Clipboard write denied on /secret/path"), {
                code: "clipboard_write_denied",
            });
        },
    };
    const gripBundle = makeTableBlockContext(documentObject, globalObject, {
        clipboard: rejectingClipboard,
        log: /** @type {any} */ ({
            warn(event, fields, message) {
                gripWarnings.push({ event, fields, message });
            },
        }),
        nom: {
            block: restingBlock,
            isEditing: true,
            readOnly: false,
        },
    });
    editTableEl.setPluginContext(gripBundle.context);

    // Column copy rejection + paste rejection.
    editTableEl.querySelector('button[data-col-grip="0"]')?.click();
    const colMenu = editTableEl.querySelector('[data-table-menu="col-0"]');
    assert.equal(colMenu !== null, true);
    Array.from(colMenu.querySelectorAll(".table-grip-menu-item"))
        .find((btn) => btn.textContent === "Copy column")
        ?.click();
    await flushMicrotasks();

    const noticeEl = editTableEl.querySelector(".table-editor-notice");
    assert.equal(noticeEl !== null && noticeEl.hidden === false, true);
    assert.equal(noticeEl.textContent, "Could not copy column to clipboard.");

    editTableEl.querySelector('button[data-col-grip="0"]')?.click();
    const colMenu2 = editTableEl.querySelector('[data-table-menu="col-0"]');
    Array.from(colMenu2.querySelectorAll(".table-grip-menu-item"))
        .find((btn) => btn.textContent === "Paste column right")
        ?.click();
    await flushMicrotasks();
    assert.equal(noticeEl.textContent, "Could not paste column from clipboard.");

    // Row copy rejection + paste rejection.
    editTableEl.querySelector('button[data-row-grip="0"]')?.click();
    const rowMenu = editTableEl.querySelector('[data-table-menu="row-0"]');
    assert.equal(rowMenu !== null, true);
    Array.from(rowMenu.querySelectorAll(".table-grip-menu-item"))
        .find((btn) => btn.textContent === "Copy row")
        ?.click();
    await flushMicrotasks();
    assert.equal(noticeEl.textContent, "Could not copy row to clipboard.");

    editTableEl.querySelector('button[data-row-grip="0"]')?.click();
    const rowMenu2 = editTableEl.querySelector('[data-table-menu="row-0"]');
    Array.from(rowMenu2.querySelectorAll(".table-grip-menu-item"))
        .find((btn) => btn.textContent === "Paste row below")
        ?.click();
    await flushMicrotasks();
    assert.equal(noticeEl.textContent, "Could not paste row from clipboard.");

    assert.equal(gripWarnings.length, 4);
    assert.deepEqual(
        gripWarnings.map((entry) => entry.fields.action),
        ["copy_column", "paste_column", "copy_row", "paste_row"]
    );
    assert.equal(JSON.stringify(gripWarnings).includes("/secret/path"), false);

    // 4. <stratomicon-query-table-block>:
    //    - fresh edit seeding & onSpecChange keep #mountedEditBlock synced and invoke latest nom.onInputBlock (no stale closure)
    //    - delegated tbody entity-link clicks (0 per-row click listeners)
    //    - trimMemory() & trimPluginMemory() clear cached hits and resting rows while hidden and restore on visible
    //    - emits table.query.execute trace log with duration_ms
    const QueryCtor = globalObject.customElements.get(QUERY_TABLE_TAG_NAME);
    const tileSurface = documentObject.createElement("div");
    tileSurface.className = "tile-window-surface";
    const queryEl = new QueryCtor();
    queryEl.ownerDocument = documentObject;
    tileSurface.appendChild(queryEl);
    documentObject.body.appendChild(tileSurface);

    const firstInputs = [];
    const secondInputs = [];
    const emptyFreshBlock = {
        children: [],
        directive: APP_TABLE_QUERY_BLOCK_DIRECTIVE,
        id: "qryFresh01",
        modified: null,
    };
    const editQueryBundle = makeTableBlockContext(documentObject, globalObject, {
        nom: {
            block: emptyFreshBlock,
            isEditing: true,
            onInputBlock: (nextBlock) => firstInputs.push(nextBlock),
            readOnly: false,
        },
    });
    queryEl.setPluginContext(editQueryBundle.context);
    assert.equal(firstInputs.length, 1, "fresh empty query block must seed default spec once");

    // Simulate app-docs echoing seededBlock back with a refreshed onInputBlock callback.
    const titleInputBefore = queryEl.querySelector("input.query-editor-input");
    assert.equal(titleInputBefore !== null, true);
    queryEl.updateNomContext({
        ...editQueryBundle.context.nom,
        block: firstInputs[0],
        onInputBlock: (nextBlock) => secondInputs.push(nextBlock),
    });
    assert.equal(
        queryEl.querySelector("input.query-editor-input") === titleInputBefore,
        true,
        "echoed seededBlock must match #mountedEditBlock without tearing down editor input"
    );
    titleInputBefore.value = "Updated Tasks";
    titleInputBefore.dispatchEvent({ type: "input" });
    assert.equal(firstInputs.length, 1, "stale nom.onInputBlock closure must not be called");
    assert.equal(secondInputs.length, 1, "latest context.nom.onInputBlock must be invoked on spec change");

    // Switch to resting mode, verify delegated tbody link clicks, trace log, and trimPluginMemory() while hidden.
    const navigated = [];
    const queryTraces = [];
    let queryExecCount = 0;
    const restingQueryBlock = secondInputs[0];
    const restBundle = makeTableBlockContext(documentObject, globalObject, {
        log: /** @type {any} */ ({
            trace(event, fields) {
                queryTraces.push({ event, fields: fields ?? {} });
            },
        }),
        nom: {
            block: restingQueryBlock,
            isEditing: false,
            onNavigateEntity: (entityId, blockId) => navigated.push({ blockId, entityId }),
            readOnly: false,
            vaultEpoch: 1,
        },
        transport: {
            async queryVault() {
                queryExecCount += 1;
                return {
                    hasMore: false,
                    indexStatus: "current",
                    items: [
                        {
                            blockCount: 1,
                            blockFields: [],
                            directive: "task",
                            fields: [],
                            id: "9eNt000001",
                            incomingLinkCount: 0,
                            kind: "entity",
                            modified: "2026-12-30T00:00:00Z",
                            outgoingLinkCount: 0,
                            relativePath: "Tasks/One.nom",
                            revision: "sha256:11",
                            titlePlain: "Alpha Task",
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
        },
    });
    queryEl.setPluginContext(restBundle.context);
    await flushMicrotasks();

    assert.equal(queryExecCount, 1);
    const linkBtn = queryEl.querySelector(".query-table-entity-link");
    assert.equal(linkBtn !== null, true);
    assert.equal(
        (linkBtn.listeners.get("click:bubble")?.size ?? 0),
        0,
        "query entity-link buttons must rely on delegated tbody click listener"
    );
    linkBtn.click();
    assert.deepEqual(navigated, [{ blockId: null, entityId: "9eNt000001" }]);

    const queryTrace = queryTraces.find((entry) => entry.event === "table.query.execute");
    assert.equal(queryTrace !== undefined, true, "must emit table.query.execute trace");
    assert.equal(typeof queryTrace.fields.duration_ms, "number");
    assert.equal(queryTrace.fields.resultCount, 1);
    assert.equal(JSON.stringify(queryTrace).includes("Tasks/One.nom"), false);

    // Hide tile and call trimPluginMemory(): clears resting rows while hidden, then reloads on restore.
    tileSurface.dispatchEvent({ detail: { visible: false }, type: "stratomicon:tile-visibility" });
    trimPluginMemory();
    assert.equal(
        queryEl.querySelectorAll(".query-table-row").length,
        0,
        "trimPluginMemory must clear resting rows while tile is hidden"
    );
    tileSurface.dispatchEvent({ detail: { visible: true }, type: "stratomicon:tile-visibility" });
    await flushMicrotasks();
    assert.equal(queryExecCount, 2, "restoring a trimmed hidden query table must re-execute query");
    assert.equal(queryEl.querySelectorAll(".query-table-row").length, 1);
});
