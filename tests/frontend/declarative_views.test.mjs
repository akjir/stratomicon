// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Frontend unit and integration tests for zero-code declarative `.nom` views:
 * - Deterministic `ViewDefinition -> VaultQuery` compilation
 * - Safe-DOM rendering for `table`, `list`, and `board` with all 6 cell renderers
 * - Sorting, pagination, `open_entity`, `create_entity` (template), OCC `set_entity_field`, and `index_degraded`
 * - Strict XSS protection against `<script>`, inline attributes, and prototype keys
 * - Debounced reactive `CoreEvent` refreshes and unrelated-event filtering
 * - App Shell host integration for `DeclarativeOnly` plugins (zero external JS)
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountDeclarativeView } from "../../frontend/declarative_view_controller.js";
import {
    compileDeclarativeViewQuery,
    isCoreEventRelevantToView,
} from "../../frontend/declarative_view_query.js";
import { createShellDeclarativeViewsManager } from "../../frontend/shell_declarative_views.js";
import { createShellHost } from "../../frontend/shell_host.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
    waitMs,
} from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

function makeTableViewSpec(overrides = {}) {
    return {
        actions: [
            { kind: "open_entity", label: "Open task" },
            {
                entityType: "acme_task",
                kind: "create_entity",
                label: "New task",
                targetFolder: "tasks",
                template: "templates/Task Template.nom",
            },
            {
                field: "status",
                kind: "set_entity_field",
                label: "Mark done",
                value: { kind: "bare", value: "done" },
            },
        ],
        columns: [
            { field: "title", label: "Task", renderer: "text", sortable: true },
            { field: "status", label: "Status", renderer: "badge", sortable: true },
            { field: "due_date", label: "Due date", renderer: "date", sortable: true },
            { field: "project_ref", label: "Project", renderer: "link", sortable: false },
            { field: "urgent", label: "Urgent", renderer: "boolean", sortable: true },
            { field: "points", label: "Points", renderer: "number", sortable: true },
        ],
        description: "Active task table.",
        entityId: "7vIwTab001",
        groupBy: null,
        groupOrder: [],
        icon: "grid",
        id: "tasks-table",
        order: 20,
        pageSize: 2,
        source: {
            blockType: null,
            entityType: "acme_task",
            filters: [
                {
                    blockDirective: null,
                    caseSensitive: false,
                    field: "archived",
                    op: "eq",
                    value: false,
                    values: [],
                },
            ],
            pathPrefix: "tasks",
            sorts: [{ blockDirective: null, by: "field", direction: "asc", field: "due_date" }],
            target: "entities",
        },
        title: "Task table",
        viewSpec: "0.1.0",
        viewType: "table",
        ...overrides,
    };
}

function makeTaskHit(id, title, fieldsObj, revision = "sha256:aaa111") {
    const fields = Object.entries(fieldsObj).map(([name, value]) => ({
        arguments: [{ kind: "bare", value: String(value) }],
        name,
    }));
    return {
        blockCount: 1,
        directive: "acme_task",
        fields,
        hasMissingRequiredFields: false,
        hasValidationErrors: false,
        id,
        incomingLinkCount: 0,
        kind: "entity",
        modified: "2026-12-23T12:00:00Z",
        outgoingLinkCount: 1,
        relativePath: `tasks/${title}.nom`,
        revision,
        titlePlain: title,
        validationErrorCount: 0,
        validationStatus: "valid",
        validationWarningCount: 0,
    };
}

function collectAllElements(root) {
    const found = [];
    const visit = (node) => {
        if (!node) {
            return;
        }
        if (node.tagName) {
            found.push(node);
        }
        for (const child of node.childNodes ?? []) {
            visit(child);
        }
    };
    visit(root);
    return found;
}

test("compileDeclarativeViewQuery compiles filters, sorts, selectFields, and pagination deterministically", () => {
    const tableSpec = makeTableViewSpec();
    const compiled = compileDeclarativeViewQuery(tableSpec, { cursor: "offset:2" });
    assert.equal(compiled.target, "entities");
    assert.deepEqual(compiled.pagination, { cursor: "offset:2", limit: 2 });
    assert.deepEqual(compiled.selectFields, ["status", "due_date", "project_ref", "urgent", "points"]);
    assert.deepEqual(compiled.sort, [{ by: "field", direction: "asc", field: "due_date" }]);
    assert.deepEqual(compiled.filter, {
        filters: [
            { directive: "acme_task", kind: "entity_type" },
            { kind: "path_prefix", prefix: "tasks" },
            {
                caseSensitive: false,
                field: "archived",
                kind: "field",
                op: "eq",
                value: false,
            },
        ],
        kind: "and",
    });

    const boardSpec = makeTableViewSpec({
        columns: [{ field: "title", label: "Task", renderer: "text", sortable: true }],
        groupBy: "status",
        groupOrder: ["todo", "done"],
        viewType: "board",
    });
    const compiledBoard = compileDeclarativeViewQuery(boardSpec);
    assert.deepEqual(compiledBoard.selectFields, ["status"]);
});

test("table view renders all 6 cell renderers, handles sorting, pagination, link chip, and row open", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const queriesReceived = [];
    const openedTargets = [];

    const page1Hits = [
        makeTaskHit("Task000001", "Draft RFC", {
            due_date: "2026-12-24T09:00:00Z",
            points: 5,
            project_ref: "[[Proj000001:blk1|Platform]]",
            status: "in_progress",
            urgent: "true",
        }),
        makeTaskHit("Task000002", "Write docs", {
            due_date: "2026-12-25",
            points: 2,
            project_ref: "Proj000002",
            status: "todo",
            urgent: "false",
        }),
    ];
    const page2Hits = [
        makeTaskHit("Task000003", "Ship release", {
            due_date: "2026-12-26",
            points: 8,
            project_ref: "",
            status: "done",
            urgent: "false",
        }),
    ];

    const transport = {
        async queryVault(query) {
            queriesReceived.push(query);
            if (query.pagination?.cursor === "offset:2") {
                return {
                    hasMore: false,
                    indexStatus: "current",
                    items: page2Hits,
                    limit: 2,
                    nextCursor: null,
                    nextOffset: null,
                    offset: 2,
                    target: "entities",
                    totalCount: 3,
                };
            }
            return {
                hasMore: true,
                indexStatus: "current",
                items: page1Hits,
                limit: 2,
                nextCursor: "offset:2",
                nextOffset: 2,
                offset: 0,
                target: "entities",
                totalCount: 3,
            };
        },
    };

    const handle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        onOpenEntity: (entityId, blockId) => openedTargets.push({ blockId, entityId }),
        transport,
    });
    await flushMicrotasks();

    const rows = container.querySelectorAll(".dview-table-row");
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /Draft RFC/);
    assert.match(rows[0].textContent, /in_progress/);
    assert.match(rows[0].textContent, /2026-12-24/);
    assert.match(rows[0].textContent, /Platform/);
    assert.match(rows[0].textContent, /Yes/);
    assert.match(rows[0].textContent, /5/);
    assert.match(rows[1].textContent, /No/);

    // Click interlink chip: opens target entity + blockId without firing outer row click.
    const linkChip = rows[0].querySelector(".dview-link-chip");
    assert.ok(linkChip);
    linkChip.dispatchEvent({ type: "click" });
    assert.deepEqual(openedTargets, [{ blockId: "blk1", entityId: "Proj000001" }]);

    // Click row itself: opens task entity.
    rows[1].dispatchEvent({ type: "click" });
    assert.deepEqual(openedTargets[1], { blockId: null, entityId: "Task000002" });

    // Click sortable header ("due_date" is currently asc -> toggles to desc).
    const dueSortButton = container.querySelector('[data-sort-field="due_date"]');
    assert.ok(dueSortButton);
    dueSortButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.deepEqual(queriesReceived[1].sort, [{ by: "field", direction: "desc", field: "due_date" }]);

    // Click Next pagination button -> sends cursor "offset:2" and loads page 2.
    const nextButton = container.querySelector('[data-action="dview-next-page"]');
    assert.ok(nextButton);
    nextButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(queriesReceived[2].pagination.cursor, "offset:2");
    assert.equal(container.querySelectorAll(".dview-table-row").length, 1);
    assert.match(container.textContent, /Ship release/);

    handle.dispose();
});

test("list and board views render metadata, explicit group order, fallback Uncategorized column, and click-to-open", async () => {
    const documentObject = createMockDocument();
    const listContainer = documentObject.createElement("div");
    const boardContainer = documentObject.createElement("div");
    const opened = [];

    const hits = [
        makeTaskHit("Task000010", "Plan sprint", { priority: "high", status: "todo" }),
        makeTaskHit("Task000011", "Fix query bug", { priority: "urgent", status: "in_progress" }),
        makeTaskHit("Task000012", "Triage inbox", { priority: "low" }),
    ];
    const transport = {
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: hits,
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: hits.length,
            };
        },
    };

    const listHandle = mountDeclarativeView(
        listContainer,
        makeTableViewSpec({
            columns: [
                { field: "title", label: "Task", renderer: "text", sortable: true },
                { field: "status", label: "Status", renderer: "badge", sortable: true },
            ],
            id: "tasks-list",
            viewType: "list",
        }),
        {
            documentObject,
            onOpenEntity: (entityId) => opened.push(entityId),
            transport,
        }
    );
    await flushMicrotasks();

    const listRows = listContainer.querySelectorAll(".dview-list-row");
    assert.equal(listRows.length, 3);
    listRows[0].dispatchEvent({ type: "click" });
    assert.deepEqual(opened, ["Task000010"]);
    listHandle.dispose();

    const boardHandle = mountDeclarativeView(
        boardContainer,
        makeTableViewSpec({
            columns: [
                { field: "title", label: "Task", renderer: "text", sortable: true },
                { field: "priority", label: "Priority", renderer: "badge", sortable: true },
            ],
            groupBy: "status",
            groupOrder: ["todo", "in_progress", "done"],
            id: "tasks-board",
            viewType: "board",
        }),
        {
            documentObject,
            onOpenEntity: (entityId) => opened.push(entityId),
            transport,
        }
    );
    await flushMicrotasks();

    const columns = boardContainer.querySelectorAll(".dview-board-column");
    assert.equal(columns.length, 4);
    assert.equal(columns[0].getAttribute("data-group-value"), "todo");
    assert.equal(columns[1].getAttribute("data-group-value"), "in_progress");
    assert.equal(columns[2].getAttribute("data-group-value"), "done");
    assert.equal(columns[3].getAttribute("data-group-value"), "__uncategorized__");
    assert.match(columns[3].textContent, /Uncategorized/);
    assert.match(columns[3].textContent, /Triage inbox/);

    const firstCard = columns[0].querySelector(".dview-board-card");
    assert.ok(firstCard);
    firstCard.dispatchEvent({ type: "click" });
    assert.deepEqual(opened, ["Task000010", "Task000010"]);
    boardHandle.dispose();
});

test("create_entity instantiates template and opens entity; set_entity_field enforces OCC and surfaces revision_conflict", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const createdRequests = [];
    const fieldMutations = [];
    const opened = [];

    let conflictOnce = false;
    const transport = {
        async createEntity(request) {
            createdRequests.push(request);
            return {
                file: {
                    entity: {
                        blocks: request.blocks,
                        directive: request.directive,
                        fields: request.fields,
                        id: "NewTsk0001",
                    },
                },
            };
        },
        async getEntity(entityId) {
            assert.equal(entityId, "Tmpl000001");
            return {
                file: {
                    entity: {
                        blocks: [
                            {
                                children: [
                                    {
                                        arguments: [{ kind: "quoted", value: "Checklist item" }],
                                        kind: "field",
                                        name: "body",
                                    },
                                ],
                                directive: "text",
                                id: "orig01",
                                modified: "2026-12-20T00:00:00Z",
                            },
                        ],
                        directive: "template",
                        fields: [
                            { arguments: [{ kind: "bare", value: "acme_task" }], name: "target_entity" },
                            { arguments: [{ kind: "bare", value: "todo" }], name: "status" },
                        ],
                        id: "Tmpl000001",
                    },
                },
            };
        },
        async listEntities() {
            return [{ id: "Tmpl000001", relativePath: "templates/Task Template.nom" }];
        },
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [makeTaskHit("Task000050", "Review PR", { status: "todo" }, "sha256:rev1")],
                limit: 2,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
        async setEntityField(request) {
            fieldMutations.push(request);
            if (conflictOnce) {
                const err = new Error("Revision mismatch.");
                err.code = "revision_conflict";
                err.status = 409;
                throw err;
            }
            return { affectedField: request.field, revision: "sha256:rev2" };
        },
    };

    const handle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        onOpenEntity: (entityId) => opened.push(entityId),
        transport,
    });
    await flushMicrotasks();

    // Trigger create_entity from template.
    const createButton = container.querySelector('[data-action="dview-create-entity"]');
    assert.ok(createButton);
    createButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(createdRequests.length, 1);
    assert.equal(createdRequests[0].directive, "acme_task");
    assert.match(createdRequests[0].relativePath, /^tasks\//);
    assert.equal(createdRequests[0].blocks.length, 1);
    assert.notEqual(createdRequests[0].blocks[0].id, "orig01");
    assert.deepEqual(opened, ["NewTsk0001"]);

    // Trigger OCC set_entity_field success.
    const doneButton = container.querySelector('[data-action="dview-set-field"]');
    assert.ok(doneButton);
    doneButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(fieldMutations.length, 1);
    assert.equal(fieldMutations[0].expectedRevision, "sha256:rev1");
    assert.deepEqual(fieldMutations[0].value, [{ kind: "bare", value: "done" }]);

    // Trigger OCC revision_conflict -> renders conflict banner instead of silently overwriting.
    conflictOnce = true;
    const retryDoneButton = container.querySelector('[data-action="dview-set-field"]');
    retryDoneButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();
    const conflictBanner = container.querySelector(".dview-conflict-banner");
    assert.ok(conflictBanner);
    assert.match(conflictBanner.textContent, /Revision conflict/);

    handle.dispose();
});

test("renders index_degraded 503 banner cleanly without crashing", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");

    const transport = {
        async queryVault() {
            const error = new Error("SQLite index is degraded.");
            error.code = "index_degraded";
            error.status = 503;
            throw error;
        },
    };

    const handle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        transport,
    });
    await flushMicrotasks();

    const banner = container.querySelector('[data-error-code="index_degraded"]');
    assert.ok(banner);
    assert.match(banner.textContent, /Index degraded/);
    assert.match(banner.textContent, /SQLite index/);
    handle.dispose();
});

test("strict XSS protection renders script tags and inline handlers strictly as plain text", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const maliciousScript = '<script>window.__xss=1</script>';
    const maliciousImg = '<img src=x onerror="alert(1)">';
    const maliciousAttr = '" onmouseover="alert(2)';

    const transport = {
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [
                    makeTaskHit("TaskXss001", maliciousScript, {
                        due_date: maliciousAttr,
                        points: maliciousImg,
                        project_ref: `[[Proj000001|${maliciousScript}]]`,
                        status: maliciousImg,
                        urgent: maliciousScript,
                    }),
                ],
                limit: 2,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
    };

    const handle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        transport,
    });
    await flushMicrotasks();

    const allElements = collectAllElements(container);
    const forbiddenTags = allElements.filter((el) => {
        const tag = String(el.tagName).toLowerCase();
        return tag === "script" || tag === "img" || tag === "iframe";
    });
    assert.equal(forbiddenTags.length, 0);
    for (const element of allElements) {
        for (const attrName of element.attributes?.keys?.() ?? []) {
            assert.ok(!attrName.toLowerCase().startsWith("on"), `unexpected inline handler ${attrName}`);
        }
    }
    assert.ok(container.textContent.includes(maliciousScript));
    assert.ok(container.textContent.includes(maliciousImg));
    handle.dispose();
});

test("EventBus triggers one debounced refresh for matching entity updates and ignores unrelated events", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const listeners = new Map();
    let queryCalls = 0;

    const onEvent = (topic, handler) => {
        if (!listeners.has(topic)) {
            listeners.set(topic, new Set());
        }
        listeners.get(topic).add(handler);
        return () => listeners.get(topic)?.delete(handler);
    };
    const emit = (topic, envelope) => {
        for (const handler of listeners.get(topic) ?? []) {
            handler(envelope);
        }
    };

    const viewSpec = makeTableViewSpec();
    assert.equal(
        isCoreEventRelevantToView(viewSpec, "core:entity:updated", {
            event: { entityDirective: "other_entity", relativePath: "other/Note.nom", type: "entity_updated" },
        }),
        false
    );
    assert.equal(
        isCoreEventRelevantToView(viewSpec, "core:entity:updated", {
            event: { entityDirective: "acme_task", relativePath: "tasks/One.nom", type: "entity_updated" },
        }),
        true
    );

    const transport = {
        async queryVault() {
            queryCalls += 1;
            return {
                hasMore: false,
                indexStatus: "current",
                items: [],
                limit: 2,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 0,
            };
        },
    };

    const handle = mountDeclarativeView(container, viewSpec, {
        documentObject,
        onEvent,
        refreshDebounceMs: 25,
        transport,
    });
    await flushMicrotasks();
    assert.equal(queryCalls, 1);

    // Unrelated entity directive and unrelated folder prefix -> zero refreshes.
    emit("core:entity:updated", {
        event: { entityDirective: "document", relativePath: "tasks/Doc.nom", type: "entity_updated" },
    });
    emit("core:entity:updated", {
        event: { entityDirective: "acme_task", relativePath: "archive/Old.nom", type: "entity_updated" },
    });
    await waitMs(45);
    assert.equal(queryCalls, 1);

    // Multiple rapid relevant updates coalesce into a single debounced refresh.
    emit("core:entity:updated", {
        event: { entityDirective: "acme_task", relativePath: "tasks/A.nom", type: "entity_updated" },
    });
    emit("core:entity:updated", {
        event: { entityDirective: "acme_task", relativePath: "tasks/B.nom", type: "entity_updated" },
    });
    await waitMs(45);
    assert.equal(queryCalls, 2);

    // Dispose cancels listeners and timers cleanly.
    handle.dispose();
    emit("core:entity:updated", {
        event: { entityDirective: "acme_task", relativePath: "tasks/C.nom", type: "entity_updated" },
    });
    await waitMs(45);
    assert.equal(queryCalls, 2);
});

test("App Shell mounts DeclarativeOnly plugin views without importing JS and cleans up on disable", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    let importCalls = 0;

    const declarativePlugin = {
        active: true,
        blockHandlers: [],
        codeAuditability: "declarative_data",
        configSections: [],
        declarativeViewDiagnostics: [],
        declarativeViews: [makeTableViewSpec({ id: "tasks-table", title: "Task table" })],
        description: "Pure declarative tasks.",
        enabled: true,
        entityHandlers: [],
        executionModel: "declarative_only",
        fileHandlers: [],
        hostPermissionsDeclared: false,
        id: "acme-tasks",
        isolationLevel: "data_model_only",
        name: "Acme tasks",
        origin: "external",
        packageFormat: "directory",
        packageSha256: "abc123",
        permissions: [],
        required: false,
        riskCategory: "declarative_only",
        riskLabel: "Low",
        riskLevel: "low",
        rulesets: [],
        status: "active",
        sync: null,
        trustRequirement: "minimal_data_only",
        ui: null,
        uiSlots: [],
        vaultSeeds: [],
        version: "1.0.0",
        views: [{ path: "views/task-table.nom" }],
        wasmApproved: false,
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
        wasmMode: "none",
    };

    let pluginEnabled = true;
    const eventSubscribers = [];
    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    ...declarativePlugin,
                    active: pluginEnabled,
                    enabled: pluginEnabled,
                    status: pluginEnabled ? "active" : "disabled",
                },
            ];
        },
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [makeTaskHit("TaskShell1", "Shell task", { status: "todo" })],
                limit: 2,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
        subscribeEvents(handler) {
            eventSubscribers.push(handler);
            return () => {};
        },
    });

    const host = createShellHost({
        documentObject,
        globalObject,
        importPluginModule: async () => {
            importCalls += 1;
            return {};
        },
    });
    await host.bootstrap(transport);
    await flushMicrotasks();

    // Zero dynamic JS plugin imports executed for DeclarativeOnly plugin.
    assert.equal(importCalls, 0);

    const ribbonButton = documentObject.querySelector(
        '[data-type-id="declarative-view:acme-tasks:tasks-table"]'
    );
    assert.ok(ribbonButton, "expected host-managed ribbon window launcher for declarative view");

    ribbonButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.match(host.elements.stage.textContent, /Task table/);
    assert.match(host.elements.stage.textContent, /Shell task/);

    // Disabling the plugin removes its ribbon launcher and unmounts the declarative window cleanly.
    pluginEnabled = false;
    for (const subscriber of eventSubscribers) {
        subscriber({
            event: { type: "plugins_changed" },
            seq: 2,
            source: "ui",
            vaultEpoch: 1,
        });
    }
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
        documentObject.querySelector(
            '[data-type-id="declarative-view:acme-tasks:tasks-table"]'
        ),
        null
    );

    host.dispose();
});

test("reconcileUiPlugins preserves open external declarative view windows across unrelated plugin updates", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();
    let otherEnabled = true;
    const eventSubscribers = [];

    const declarativePlugin = {
        active: true,
        blockHandlers: [],
        declarativeViews: [makeTableViewSpec({ id: "tasks-table", title: "Task table" })],
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "acme-tasks",
        name: "Acme tasks",
        origin: "external",
        packageSha256: "deadbeef1234",
        permissions: [],
        required: false,
        riskLevel: "low",
        status: "active",
        ui: null,
        uiSlots: [],
        version: "1.0.0",
        wasmMode: "none",
    };

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                declarativePlugin,
                {
                    active: otherEnabled,
                    blockHandlers: [],
                    declarativeViews: [],
                    enabled: otherEnabled,
                    entityHandlers: [],
                    fileHandlers: [],
                    id: "other-plugin",
                    name: "Other plugin",
                    origin: "core",
                    permissions: [],
                    required: false,
                    riskLevel: "low",
                    status: otherEnabled ? "active" : "disabled",
                    ui: null,
                    uiSlots: [],
                    version: "1.0.0",
                    wasmMode: "none",
                },
            ];
        },
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [makeTaskHit("TaskKeep01", "Preserved task", { status: "todo" })],
                limit: 2,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
        subscribeEvents(handler) {
            eventSubscribers.push(handler);
            return () => {};
        },
    });

    const host = createShellHost({ documentObject, globalObject });
    try {
        await host.bootstrap(transport);
        await flushMicrotasks();

        const ribbonButton = documentObject.querySelector(
            '[data-type-id="declarative-view:acme-tasks:tasks-table"]'
        );
        ribbonButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const openWindowBefore = documentObject.querySelector(
            '.tile-window[data-type-id="declarative-view:acme-tasks:tasks-table"]'
        );
        assert.ok(openWindowBefore, "declarative view window must open");

        otherEnabled = false;
        for (const subscriber of eventSubscribers) {
            subscriber({
                event: { type: "plugins_changed" },
                seq: 2,
                source: "ui",
                vaultEpoch: 1,
            });
        }
        await flushMicrotasks();
        await flushMicrotasks();

        const openWindowAfter = documentObject.querySelector(
            '.tile-window[data-type-id="declarative-view:acme-tasks:tasks-table"]'
        );
        assert.equal(
            openWindowAfter,
            openWindowBefore,
            "unrelated plugin reconcile must preserve open external declarative view window"
        );
    } finally {
        host.dispose();
    }
});

test("declarative view registration validates non-empty unique view IDs, rolls back partial registrations, and isolates sibling plugins", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createMockGlobalObject();

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    blockHandlers: [],
                    declarativeViews: [
                        makeTableViewSpec({ id: "first-ok", title: "First valid view" }),
                        makeTableViewSpec({ id: "first-ok", title: "Duplicate view ID" }),
                    ],
                    enabled: true,
                    entityHandlers: [],
                    fileHandlers: [],
                    id: "broken-dup",
                    name: "Broken duplicate plugin",
                    origin: "external",
                    packageSha256: "aaa111222333",
                    permissions: [],
                    required: false,
                    riskLevel: "low",
                    status: "active",
                    ui: null,
                    uiSlots: [],
                    version: "1.0.0",
                    wasmMode: "none",
                },
                {
                    active: true,
                    blockHandlers: [],
                    declarativeViews: [
                        makeTableViewSpec({ id: "   ", title: "Blank view ID" }),
                    ],
                    enabled: true,
                    entityHandlers: [],
                    fileHandlers: [],
                    id: "broken-empty",
                    name: "Broken empty ID plugin",
                    origin: "external",
                    packageSha256: "bbb111222333",
                    permissions: [],
                    required: false,
                    riskLevel: "low",
                    status: "active",
                    ui: null,
                    uiSlots: [],
                    version: "1.0.0",
                    wasmMode: "none",
                },
                {
                    active: true,
                    blockHandlers: [],
                    declarativeViews: [
                        makeTableViewSpec({ id: "healthy-view", title: "Healthy tasks" }),
                    ],
                    enabled: true,
                    entityHandlers: [],
                    fileHandlers: [],
                    id: "healthy-ext",
                    name: "Healthy plugin",
                    origin: "external",
                    packageSha256: "ccc111222333",
                    permissions: [],
                    required: false,
                    riskLevel: "low",
                    status: "active",
                    ui: null,
                    uiSlots: [],
                    version: "1.0.0",
                    wasmMode: "none",
                },
            ];
        },
    });

    const host = createShellHost({ documentObject, globalObject });
    try {
        await host.bootstrap(transport);
        await flushMicrotasks();

        assert.equal(
            host.workspaceStore.getWindowType("declarative-view:broken-dup:first-ok"),
            null,
            "partial view registrations must roll back when a later view in the same plugin fails"
        );
        assert.equal(
            documentObject.querySelector('[data-type-id="declarative-view:broken-dup:first-ok"]'),
            null
        );
        assert.ok(
            host.workspaceStore.getWindowType("declarative-view:healthy-ext:healthy-view"),
            "sibling plugin declarative views must still register when another plugin fails"
        );
    } finally {
        host.dispose();
    }
});

test("declarative_view_controller guards post-await vaultEpoch, handles vault open/close events, preserves body on reload, and protects pagination/dispose/state", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const listeners = new Map();
    const notifications = [];
    const openedEntities = [];
    let currentVaultEpoch = 1;
    let queryCalls = 0;
    let failNextQuery = false;
    let resolveDeferredQuery = null;
    let resolveCreateEntity = null;
    let resolveSetField = null;

    const onEvent = (topic, handler) => {
        if (!listeners.has(topic)) {
            listeners.set(topic, new Set());
        }
        listeners.get(topic).add(handler);
        return () => listeners.get(topic)?.delete(handler);
    };
    const emit = (topic, payload) => {
        for (const handler of listeners.get(topic) ?? []) {
            handler(payload);
        }
    };

    const transport = {
        createEntity() {
            return new Promise((resolve) => {
                resolveCreateEntity = resolve;
            });
        },
        queryVault(query) {
            queryCalls += 1;
            if (failNextQuery) {
                failNextQuery = false;
                return Promise.reject(new Error("Temporary query failure"));
            }
            if (queryCalls === 2) {
                return new Promise((resolve) => {
                    resolveDeferredQuery = resolve;
                });
            }
            return Promise.resolve({
                hasMore: true,
                indexStatus: "current",
                items: [
                    makeTaskHit("TaskA00001", "Alpha item", { status: "todo" }, "sha256:r1"),
                    makeTaskHit("TaskB00002", "Beta item", { status: "done" }, "sha256:r2"),
                ],
                limit: 2,
                nextCursor: "offset:2",
                nextOffset: 2,
                offset: 0,
                target: "entities",
                totalCount: 4,
            });
        },
        setEntityField() {
            return new Promise((resolve) => {
                resolveSetField = resolve;
            });
        },
    };

    const spec = makeTableViewSpec({
        actions: [
            { entityType: "acme_task", kind: "create_entity", label: "New task", targetFolder: "/tasks/" },
            { field: "status", kind: "set_entity_field", label: "Mark done", value: { kind: "bare", value: "done" } },
        ],
    });
    const handle = mountDeclarativeView(container, spec, {
        documentObject,
        getVaultEpoch: () => currentVaultEpoch,
        onEvent,
        onNotify: (message, tone) => notifications.push({ message, tone }),
        onOpenEntity: (entityId) => openedEntities.push(entityId),
        transport,
    });
    await flushMicrotasks();

    // 1. getState().activeSort returns a clone (mutating cannot corrupt internal sort state).
    const stateSnapshot = handle.getState();
    stateSnapshot.activeSort.direction = "desc";
    assert.equal(handle.getState().activeSort.direction, "asc", "getState().activeSort must be cloned");

    // Pre-indexed quick-filter filters rows cleanly by title and projected fields and resets on clear.
    const filterInput = container.querySelector(".dview-filter-input");
    assert.ok(filterInput);
    filterInput.value = "beta";
    filterInput.dispatchEvent({ type: "input" });
    assert.equal(container.querySelectorAll(".dview-table-row").length, 1);
    assert.match(container.querySelector(".dview-table-row").textContent, /Beta item/);
    filterInput.value = "";
    filterInput.dispatchEvent({ type: "input" });
    assert.equal(container.querySelectorAll(".dview-table-row").length, 2);

    // 2. Background reload keeps bodyHost DOM intact while state.loading is true (preserving focus/scroll).
    const tableBeforeReload = container.querySelector(".dview-table-wrap");
    assert.ok(tableBeforeReload);
    const nextButton = container.querySelector('[data-action="dview-next-page"]');
    nextButton.dispatchEvent({ type: "click" });
    assert.equal(handle.getState().loading, true);
    assert.equal(
        container.querySelector(".dview-table-wrap"),
        tableBeforeReload,
        "loading with existing lastResult must update footer only without tearing down bodyHost"
    );
    // Overlapping click while loading must be ignored.
    const callsWhileLoading = queryCalls;
    nextButton.dispatchEvent({ type: "click" });
    assert.equal(queryCalls, callsWhileLoading, "pagination must ignore clicks while loading");
    // Cursor history must NOT commit before queryVault resolves.
    assert.equal(handle.getState().currentCursor, null, "currentCursor must not commit before queryVault resolves");

    resolveDeferredQuery({
        hasMore: false,
        indexStatus: "current",
        items: [makeTaskHit("TaskC00003", "Gamma item", { status: "todo" }, "sha256:r3")],
        limit: 2,
        nextCursor: null,
        nextOffset: null,
        offset: 2,
        target: "entities",
        totalCount: 3,
    });
    await flushMicrotasks();
    assert.equal(handle.getState().currentCursor, "offset:2", "currentCursor commits once queryVault resolves");

    // Failed Previous page must keep currentCursor intact (not pop history prematurely).
    failNextQuery = true;
    container.querySelector('[data-action="dview-prev-page"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        handle.getState().currentCursor,
        "offset:2",
        "failed pagination query must not corrupt currentCursor or cursorHistory"
    );

    // 3. vault:opened resets cursor/history/lastResult/conflictMessage and reloads; core:vault:closed clears state/view.
    const callsBeforeVaultOpen = queryCalls;
    emit("vault:opened", { vaultPath: "/tmp/vault-2" });
    await flushMicrotasks();
    assert.equal(handle.getState().currentCursor, null, "vault:opened must reset currentCursor");
    assert.equal(queryCalls, callsBeforeVaultOpen + 1, "vault:opened must trigger reload");

    // 4. Stale vaultEpoch after await in handleCreateEntity and handleFieldAction suppresses post-await effects.
    container.querySelector('[data-action="dview-create-entity"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(typeof resolveCreateEntity, "function");
    const notificationsBeforeStaleCreate = notifications.length;
    currentVaultEpoch = 2;
    resolveCreateEntity({ file: { entity: { id: "StaleId001" } } });
    await flushMicrotasks();
    assert.equal(notifications.length, notificationsBeforeStaleCreate, "stale createEntity must not notify");
    assert.deepEqual(openedEntities, [], "stale createEntity must not open entity");

    container.querySelector('[data-action="dview-set-field"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(typeof resolveSetField, "function");
    const notificationsBeforeStaleField = notifications.length;
    currentVaultEpoch = 3;
    resolveSetField({ revision: "sha256:r9" });
    await flushMicrotasks();
    assert.equal(notifications.length, notificationsBeforeStaleField, "stale setEntityField must not notify");

    // core:vault:closed clears state and view DOM.
    emit("core:vault:closed", { event: { type: "vault_closed" } });
    assert.equal(handle.getState().totalCount, 0);
    assert.equal(container.querySelector(".dview-table-wrap"), null, "core:vault:closed must clear rendered body");

    // 5. dispose() removes only root and preserves any foreign child already placed in container.
    const foreignNode = documentObject.createElement("div");
    foreignNode.textContent = "Foreign child";
    container.replaceChildren(foreignNode);
    handle.dispose();
    assert.equal(
        container.childNodes[0],
        foreignNode,
        "dispose() must only remove root when still attached to container"
    );
});

test("declarative template creation strips targetFolder slashes, avoids nested sub-block duplicate IDs, and avoids fallback spin-lock without crypto", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const createdRequests = [];
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");

    const transport = {
        async createEntity(request) {
            createdRequests.push(request);
            return { file: { entity: { id: "Created001" } } };
        },
        async getEntity() {
            return {
                file: {
                    entity: {
                        blocks: [
                            {
                                children: [
                                    { children: [], directive: "item", id: "sub1" },
                                    { children: [], directive: "item", id: "sub2" },
                                ],
                                directive: "checklist",
                                id: "blk1",
                            },
                            {
                                children: [{ children: [], directive: "item", id: "sub3" }],
                                directive: "checklist",
                                id: "blk2",
                            },
                        ],
                        directive: "template",
                        fields: [{ arguments: [{ kind: "bare", value: "acme_task" }], name: "target_entity" }],
                        id: "Tmpl000099",
                    },
                },
            };
        },
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [],
                limit: 10,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 0,
            };
        },
    };

    const handle = mountDeclarativeView(
        container,
        makeTableViewSpec({
            actions: [
                {
                    entityType: "acme_task",
                    kind: "create_entity",
                    label: "New task",
                    targetFolder: "///tasks/nested///",
                    template: "Tmpl000099",
                },
            ],
        }),
        { documentObject, transport }
    );
    await flushMicrotasks();

    // Disable globalThis.crypto and freeze Date.now() to prove deterministic monotonic fallback never spin-locks.
    const originalDateNow = Date.now;
    Date.now = () => 1700000000000;
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
    try {
        container.querySelector('[data-action="dview-create-entity"]').dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await flushMicrotasks();
    } finally {
        Date.now = originalDateNow;
        if (originalCrypto) {
            Object.defineProperty(globalThis, "crypto", originalCrypto);
        }
    }

    assert.equal(createdRequests.length, 1);
    assert.match(
        createdRequests[0].relativePath,
        /^tasks\/nested\/[^/]+\.nom$/,
        "targetFolder must strip leading and trailing slashes"
    );
    const allIds = [];
    const collectIds = (blocks) => {
        for (const block of blocks) {
            allIds.push(block.id);
            for (const child of block.children ?? []) {
                if (child.kind === "sub_block") {
                    collectIds([child]);
                }
            }
        }
    };
    collectIds(createdRequests[0].blocks);
    assert.equal(allIds.length, 5);
    assert.equal(new Set(allIds).size, 5, "all top-level and nested sub-block IDs must be strictly unique");
    handle.dispose();
});

test("shell_declarative_views includes plugin.name in signature and short-circuits JSON.stringify when packageSha256 and name are unchanged", () => {
    const documentObject = createMockDocument();
    const registered = new Map();
    const manager = createShellDeclarativeViewsManager({
        documentObject,
        globalObject: globalThis,
        notify() {},
        on: () => () => {},
        openEntity: () => true,
        state: { activeVaultEpoch: 1, disposed: false, transport: null },
        workspaceStore: {
            getWindowType: (typeId) => registered.get(typeId) ?? null,
            registerWindowType: (spec) => registered.set(spec.typeId, spec),
            unregisterWindowType: (typeId) => registered.delete(typeId),
        },
    });

    const viewSpec = makeTableViewSpec({ description: "", id: "sig-view", title: "Board" });
    const pluginV1 = {
        active: true,
        declarativeViews: [viewSpec],
        enabled: true,
        id: "sig-plugin",
        name: "Original name",
        origin: "external",
        packageSha256: "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
        status: "active",
    };

    assert.equal(manager.reconcile([pluginV1]), true);
    assert.match(
        registered.get("declarative-view:sig-plugin:sig-view").description,
        /Original name/
    );

    // Reconcile again with identical packageSha256 and name: must short-circuit JSON.stringify!
    let stringifyCalls = 0;
    const origStringify = JSON.stringify;
    JSON.stringify = (...args) => {
        stringifyCalls += 1;
        return origStringify(...args);
    };
    try {
        assert.equal(manager.reconcile([pluginV1]), false);
        assert.equal(
            stringifyCalls,
            0,
            "reconcile must short-circuit JSON.stringify when packageSha256 is non-null and unchanged with plugin.name"
        );
    } finally {
        JSON.stringify = origStringify;
    }

    // Changing plugin.name with same packageSha256 must re-register with updated description.
    assert.equal(manager.reconcile([{ ...pluginV1, name: "Renamed plugin" }]), true);
    assert.match(
        registered.get("declarative-view:sig-plugin:sig-view").description,
        /Renamed plugin/
    );

    manager.unloadAll();
});

test("compileDeclarativeViewQuery projects non-builtin set_entity_field action fields in selectFields", () => {
    const spec = makeTableViewSpec({
        actions: [
            { kind: "open_entity", label: "Open" },
            {
                field: "archived_state",
                kind: "set_entity_field",
                label: "Archive",
                value: { kind: "bare", value: "archived" },
            },
            {
                field: "status",
                kind: "set_entity_field",
                label: "Mark done",
                value: { kind: "bare", value: "done" },
            },
            {
                field: "title",
                kind: "set_entity_field",
                label: "Builtin ignored",
                value: { kind: "quoted", value: "x" },
            },
        ],
        columns: [
            { field: "title", label: "Task", renderer: "text", sortable: true },
            { field: "status", label: "Status", renderer: "badge", sortable: true },
        ],
        groupBy: "priority_tier",
    });

    const query = compileDeclarativeViewQuery(spec, { cursor: null, sort: null });
    assert.deepEqual(
        query.selectFields,
        ["status", "priority_tier", "archived_state"],
        "selectFields must include deduplicated custom set_entity_field target fields and exclude builtins"
    );
});
