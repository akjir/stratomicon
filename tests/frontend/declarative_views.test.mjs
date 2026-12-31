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

import { mountDeclarativeView } from "../../frontend/declarative/controller.js";
import { mutateEntityFieldWithFallback } from "../../frontend/declarative/controller_helpers.js";
import {
    compileDeclarativeViewQuery,
    isCoreEventRelevantToView,
} from "../../frontend/declarative/query.js";
import { createShellDeclarativeViewsManager } from "../../frontend/shell/declarative_views.js";
import { createShellHost } from "../../frontend/shell/host.js";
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
                entityType: "acme::task",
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
            entityType: "acme::task",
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
        directive: "acme::task",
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
            { directive: "acme::task", kind: "entity_type" },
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
                            { arguments: [{ kind: "bare", value: "acme::task" }], name: "target_entity" },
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
    assert.equal(createdRequests[0].directive, "acme::task");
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
            event: { entityDirective: "acme::task", relativePath: "tasks/One.nom", type: "entity_updated" },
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
        event: { entityDirective: "acme::task", relativePath: "archive/Old.nom", type: "entity_updated" },
    });
    await waitMs(80);
    assert.equal(queryCalls, 1);

    // Multiple rapid relevant updates coalesce into a single debounced refresh.
    emit("core:entity:updated", {
        event: { entityDirective: "acme::task", relativePath: "tasks/A.nom", type: "entity_updated" },
    });
    emit("core:entity:updated", {
        event: { entityDirective: "acme::task", relativePath: "tasks/B.nom", type: "entity_updated" },
    });
    await waitMs(80);
    assert.equal(queryCalls, 2);

    // Dispose cancels listeners and timers cleanly.
    handle.dispose();
    emit("core:entity:updated", {
        event: { entityDirective: "acme::task", relativePath: "tasks/C.nom", type: "entity_updated" },
    });
    await waitMs(80);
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
            { entityType: "acme::task", kind: "create_entity", label: "New task", targetFolder: "/tasks/" },
            { field: "status", kind: "set_entity_field", label: "Mark done", value: { kind: "bare", value: "done" } },
        ],
    });
    const handle = mountDeclarativeView(container, spec, {
        documentObject,
        filterDebounceMs: 0,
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
                        fields: [{ arguments: [{ kind: "bare", value: "acme::task" }], name: "target_entity" }],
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
                    entityType: "acme::task",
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

test("board view supports pointerDrag card moves via patchEntityField and saveEntity OCC fallback, rejecting same-column and uncategorized drops", async () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const boardSpec = makeTableViewSpec({
        columns: [
            { field: "title", label: "Task", renderer: "text", sortable: true },
            { field: "priority", label: "Priority", renderer: "badge", sortable: true },
        ],
        groupBy: "status",
        groupOrder: ["todo", "in_progress", "done"],
        id: "tasks-kanban",
        viewType: "board",
    });

    // 1. patchEntityField path with drop target highlight + refresh + cleanup.
    let taskStatus = "todo";
    const patchCalls = [];
    let queryCount = 0;
    const patchTransport = {
        async patchEntityField(request) {
            patchCalls.push(request);
            taskStatus = request.value[0].value;
            return { affectedField: request.field, revision: "sha256:rev2" };
        },
        async queryVault() {
            queryCount += 1;
            return {
                hasMore: false,
                indexStatus: "current",
                items: [
                    makeTaskHit("TaskDrag01", "Ship Kanban", { priority: "high", status: taskStatus }, "sha256:rev1"),
                    makeTaskHit("TaskDrag02", "Backlog item", { priority: "low" }, "sha256:rev1"),
                ],
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 2,
            };
        },
    };

    const handle = mountDeclarativeView(container, boardSpec, {
        documentObject,
        globalObject,
        transport: patchTransport,
    });
    await flushMicrotasks();

    const columns = container.querySelectorAll(".dview-board-column");
    assert.equal(columns.length, 4);
    columns[0].setBoundingRect({ bottom: 400, height: 400, left: 0, right: 250, top: 0, width: 250 });
    columns[1].setBoundingRect({ bottom: 400, height: 400, left: 260, right: 510, top: 0, width: 250 });
    columns[2].setBoundingRect({ bottom: 400, height: 400, left: 520, right: 770, top: 0, width: 250 });
    columns[3].setBoundingRect({ bottom: 400, height: 400, left: 780, right: 1030, top: 0, width: 250 });

    const card = columns[0].querySelector(".dview-board-card");
    assert.ok(card);
    assert.equal(card.getAttribute("data-entity-id"), "TaskDrag01");
    assert.equal(card.getAttribute("data-group-key"), "todo");

    // Drag over same column (todo) and __uncategorized__ must NOT highlight or mutate.
    card.dispatchEvent({ button: 0, clientX: 50, clientY: 50, pointerId: 1, type: "pointerdown" });
    documentObject.dispatchEvent({ clientX: 80, clientY: 50, pointerId: 1, type: "pointermove" });
    assert.equal(columns[0].classList.contains("dview-board-column-drop-target"), false);
    documentObject.dispatchEvent({ clientX: 850, clientY: 50, pointerId: 1, type: "pointermove" });
    assert.equal(columns[3].classList.contains("dview-board-column-drop-target"), false);

    // Drag over "done" column highlights .dview-board-column-drop-target and drops via patchEntityField.
    documentObject.dispatchEvent({ clientX: 600, clientY: 100, pointerId: 1, type: "pointermove" });
    assert.equal(columns[2].classList.contains("dview-board-column-drop-target"), true);
    documentObject.dispatchEvent({ clientX: 600, clientY: 100, pointerId: 1, type: "pointerup" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(columns[2].classList.contains("dview-board-column-drop-target"), false);
    assert.equal(patchCalls.length, 1);
    assert.deepEqual(patchCalls[0], {
        entityId: "TaskDrag01",
        expectedRevision: "sha256:rev1",
        field: "status",
        value: [{ kind: "bare", value: "done" }],
    });
    assert.equal(queryCount, 2, "successful board drop refreshes queryVault");
    const updatedDoneColumn = container.querySelector('.dview-board-column[data-group-value="done"]');
    assert.ok(updatedDoneColumn.querySelector('[data-entity-id="TaskDrag01"]'));
    handle.dispose();
    assert.equal(documentObject.listenerCount(), 0, "dispose cleans up board drag controller listeners");

    // 2. Fallback saveEntity path + OCC revision_conflict error banner handling.
    const saveCalls = [];
    let failConflict = false;
    const saveFallbackTransport = {
        async getEntity(entityId) {
            return {
                file: {
                    entity: {
                        blocks: [],
                        directive: "acme::task",
                        fields: [
                            { arguments: [{ kind: "bare", value: "todo" }], name: "status" },
                            { arguments: [{ kind: "bare", value: "high" }], name: "priority" },
                        ],
                        id: entityId,
                    },
                    relativePath: "tasks/Fallback.nom",
                },
                revision: "sha256:file-rev1",
            };
        },
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [makeTaskHit("TaskSave01", "Fallback task", { priority: "high", status: "todo" }, "sha256:file-rev1")],
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
        async saveEntity(file, expectedRevision) {
            saveCalls.push({ expectedRevision, file });
            if (failConflict) {
                const err = new Error("Conflict");
                err.code = "revision_conflict";
                err.status = 409;
                throw err;
            }
            return { file, revision: "sha256:file-rev2" };
        },
    };

    const fallbackHandle = mountDeclarativeView(container, boardSpec, {
        documentObject,
        globalObject,
        transport: saveFallbackTransport,
    });
    await flushMicrotasks();

    const fallbackCols = container.querySelectorAll(".dview-board-column");
    fallbackCols[0].setBoundingRect({ bottom: 400, height: 400, left: 0, right: 250, top: 0, width: 250 });
    fallbackCols[1].setBoundingRect({ bottom: 400, height: 400, left: 260, right: 510, top: 0, width: 250 });
    const fallbackCard = fallbackCols[0].querySelector(".dview-board-card");
    fallbackCard.dispatchEvent({ button: 0, clientX: 20, clientY: 20, pointerId: 2, type: "pointerdown" });
    documentObject.dispatchEvent({ clientX: 320, clientY: 100, pointerId: 2, type: "pointermove" });
    documentObject.dispatchEvent({ clientX: 320, clientY: 100, pointerId: 2, type: "pointerup" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0].expectedRevision, "sha256:file-rev1");
    assert.deepEqual(
        saveCalls[0].file.entity.fields.find((f) => f.name === "status"),
        { arguments: [{ kind: "bare", value: "in_progress" }], name: "status" }
    );

    // OCC 409 conflict on board drop renders revision conflict banner.
    failConflict = true;
    const colsAfter = container.querySelectorAll(".dview-board-column");
    colsAfter[0].setBoundingRect({ bottom: 400, height: 400, left: 0, right: 250, top: 0, width: 250 });
    colsAfter[1].setBoundingRect({ bottom: 400, height: 400, left: 260, right: 510, top: 0, width: 250 });
    const cardAfter = colsAfter[0].querySelector(".dview-board-card");
    cardAfter.dispatchEvent({ button: 0, clientX: 20, clientY: 20, pointerId: 3, type: "pointerdown" });
    documentObject.dispatchEvent({ clientX: 320, clientY: 100, pointerId: 3, type: "pointermove" });
    documentObject.dispatchEvent({ clientX: 320, clientY: 100, pointerId: 3, type: "pointerup" });
    await flushMicrotasks();
    await flushMicrotasks();
    assert.ok(container.querySelector(".dview-conflict-banner"), "OCC conflict on board drop shows conflict banner");
    fallbackHandle.dispose();
});

test("table and list views support roving-tabindex Arrow/Home/End keyboard row navigation and Enter activation, plus persisted initialState and onStateChange hooks", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    const opened = [];
    const queries = [];
    const stateChanges = [];

    const hits = [
        makeTaskHit("TaskNav001", "Alpha task", { status: "todo" }),
        makeTaskHit("TaskNav002", "Beta task", { status: "in_progress" }),
        makeTaskHit("TaskNav003", "Gamma task", { status: "done" }),
    ];
    const transport = {
        async queryVault(query) {
            queries.push(query);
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

    // 1. Table view with initialState & onStateChange.
    const tableHandle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        initialState: {
            filterQuery: "beta",
            sort: { by: "title", direction: "desc" },
        },
        onOpenEntity: (entityId) => opened.push(entityId),
        onStateChange: (nextState) => stateChanges.push(nextState),
        transport,
    });
    await flushMicrotasks();

    assert.deepEqual(queries[0].sort, [{ by: "title", direction: "desc" }], "initialState.sort applied on initial query");
    const filterInput = container.querySelector(".dview-filter-input");
    assert.equal(filterInput.value, "beta", "initialState.filterQuery populates filter input");
    assert.equal(container.querySelectorAll(".dview-table-row").length, 1, "initialState.filterQuery filters rendered rows");

    // Clearing filter emits onStateChange and reveals all 3 rows.
    filterInput.value = "";
    filterInput.dispatchEvent({ type: "input" });
    assert.deepEqual(stateChanges.at(-1), {
        filterQuery: "",
        sort: { by: "title", direction: "desc" },
    });

    // Toggling sort emits onStateChange with updated sort clause.
    container.querySelector('[data-sort-field="status"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.deepEqual(stateChanges.at(-1), {
        filterQuery: "",
        sort: { by: "field", direction: "asc", field: "status" },
    });

    // Table keyboard row navigation: roving tabIndex, ArrowDown/ArrowUp/End/Home, Enter.
    const tableRows = container.querySelectorAll(".dview-table-row");
    assert.equal(tableRows.length, 3);
    assert.equal(tableRows[0].tabIndex, 0);
    assert.equal(tableRows[1].tabIndex, -1);
    assert.equal(tableRows[2].tabIndex, -1);

    tableRows[0].focus();
    tableRows[0].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(documentObject.activeElement, tableRows[1]);
    assert.equal(tableRows[0].tabIndex, -1);
    assert.equal(tableRows[1].tabIndex, 0);

    tableRows[1].dispatchEvent({ key: "End", type: "keydown" });
    assert.equal(documentObject.activeElement, tableRows[2]);
    assert.equal(tableRows[2].tabIndex, 0);

    tableRows[2].dispatchEvent({ key: "Home", type: "keydown" });
    assert.equal(documentObject.activeElement, tableRows[0]);
    assert.equal(tableRows[0].tabIndex, 0);

    tableRows[0].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    tableRows[1].dispatchEvent({ key: "ArrowUp", type: "keydown" });
    assert.equal(documentObject.activeElement, tableRows[0]);

    tableRows[0].dispatchEvent({ key: "Enter", type: "keydown" });
    assert.deepEqual(opened, ["TaskNav001"]);
    tableHandle.dispose();

    // 2. List view keyboard row navigation: roving tabIndex + ArrowDown/End/Home + Enter.
    const listHandle = mountDeclarativeView(
        container,
        makeTableViewSpec({ id: "tasks-list-nav", viewType: "list" }),
        {
            documentObject,
            onOpenEntity: (entityId) => opened.push(entityId),
            transport,
        }
    );
    await flushMicrotasks();

    const listRows = container.querySelectorAll(".dview-list-row");
    assert.equal(listRows.length, 3);
    assert.equal(listRows[0].tabIndex, 0);
    assert.equal(listRows[1].tabIndex, -1);

    listRows[0].focus();
    listRows[0].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(documentObject.activeElement, listRows[1]);
    assert.equal(listRows[1].tabIndex, 0);
    assert.equal(listRows[0].tabIndex, -1);

    listRows[1].dispatchEvent({ key: "Enter", type: "keydown" });
    assert.deepEqual(opened, ["TaskNav001", "TaskNav002"]);

    listRows[1].dispatchEvent({ key: "End", type: "keydown" });
    assert.equal(documentObject.activeElement, listRows[2]);
    listRows[2].dispatchEvent({ key: "Home", type: "keydown" });
    assert.equal(documentObject.activeElement, listRows[0]);
    listHandle.dispose();
});

test("declarative board guards OCC fallback without wiping blocks, disables drag for builtin groupBy, re-enables buttons on false mutation, and caches board columns during drag", async () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject({ document: documentObject });
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const sampleHit = makeTaskHit("TaskOcc001", "Preserve blocks", { status: "todo" }, "sha256:rev1");

    // Finding 6a: mutateEntityFieldWithFallback requires BOTH getEntity and saveEntity; never synthesizes blocks: [].
    let saveCallsWithoutGet = 0;
    const saveOnlyTransport = {
        async saveEntity() {
            saveCallsWithoutGet += 1;
        },
    };
    const mutatedWithoutGet = await mutateEntityFieldWithFallback(
        saveOnlyTransport,
        sampleHit,
        "status",
        "done",
        () => false
    );
    assert.equal(mutatedWithoutGet, false, "fallback must return false when getEntity is absent");
    assert.equal(saveCallsWithoutGet, 0, "fallback must never call saveEntity without getEntity");

    // Finding 6b: returns false if getEntity returns null or missing file.
    let saveCallsOnNullDetail = 0;
    const nullDetailTransport = {
        async getEntity() {
            return null;
        },
        async saveEntity() {
            saveCallsOnNullDetail += 1;
        },
    };
    const mutatedOnNull = await mutateEntityFieldWithFallback(
        nullDetailTransport,
        sampleHit,
        "status",
        "done",
        () => false
    );
    assert.equal(mutatedOnNull, false, "fallback must return false when detail?.file is missing");
    assert.equal(saveCallsOnNullDetail, 0, "fallback must never overwrite disk with empty blocks");

    // Finding 6c: throws revision_conflict (409) when detail.revision !== hit.revision without calling saveEntity.
    let saveCallsOnStaleDetail = 0;
    const staleDetailTransport = {
        async getEntity() {
            return {
                file: {
                    entity: {
                        blocks: [{ children: [], directive: "text", id: "blk001" }],
                        directive: "acme::task",
                        fields: [{ arguments: [{ kind: "bare", value: "todo" }], name: "status" }],
                        id: sampleHit.id,
                    },
                    relativePath: sampleHit.relativePath,
                },
                revision: "sha256:rev-newer",
            };
        },
        async saveEntity() {
            saveCallsOnStaleDetail += 1;
        },
    };
    await assert.rejects(
        () =>
            mutateEntityFieldWithFallback(
                staleDetailTransport,
                sampleHit,
                "status",
                "done",
                () => false
            ),
        (error) => error?.code === "revision_conflict" && error?.status === 409,
        "concurrent revision mismatch between hit and getEntity detail must throw 409 revision_conflict"
    );
    assert.equal(saveCallsOnStaleDetail, 0, "revision mismatch must not invoke saveEntity");

    // Finding 6d: passes hit.revision ?? detail.revision to saveEntity and preserves existing blocks.
    const savedCalls = [];
    const matchingTransport = {
        async getEntity() {
            return {
                file: {
                    entity: {
                        blocks: [{ children: [], directive: "text", id: "keep01" }],
                        directive: "acme::task",
                        fields: [{ arguments: [{ kind: "bare", value: "todo" }], name: "status" }],
                        id: sampleHit.id,
                    },
                    relativePath: sampleHit.relativePath,
                },
                revision: "sha256:rev1",
            };
        },
        async saveEntity(file, expectedRevision) {
            savedCalls.push({ expectedRevision, file });
        },
    };
    assert.equal(
        await mutateEntityFieldWithFallback(matchingTransport, sampleHit, "status", "done", () => false),
        true
    );
    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].expectedRevision, "sha256:rev1");
    assert.equal(savedCalls[0].file.entity.blocks[0].id, "keep01");

    // Finding 6e: board canDragBoardCards must be false when transport has saveEntity without getEntity.
    const boardSpec = makeTableViewSpec({
        groupBy: "status",
        groupOrder: ["todo", "done"],
        id: "tasks-board-guards",
        viewType: "board",
    });
    const saveOnlyBoardHandle = mountDeclarativeView(container, boardSpec, {
        documentObject,
        globalObject,
        transport: {
            async queryVault() {
                return {
                    hasMore: false,
                    indexStatus: "current",
                    items: [sampleHit],
                    limit: 50,
                    nextCursor: null,
                    nextOffset: null,
                    offset: 0,
                    target: "entities",
                    totalCount: 1,
                };
            },
            async saveEntity() {
                saveCallsWithoutGet += 1;
            },
        },
    });
    await flushMicrotasks();
    assert.equal(
        container.querySelector(".dview-board-card")?.getAttribute("data-draggable-card"),
        null,
        "board cards must not be draggable when saveEntity is present without getEntity"
    );
    saveOnlyBoardHandle.dispose();

    // Finding 7: board with built-in read-only groupBy (directive, validation_status) must disable dragging.
    for (const builtinField of ["directive", "validation_status"]) {
        const builtinHandle = mountDeclarativeView(
            container,
            makeTableViewSpec({
                groupBy: builtinField,
                groupOrder: ["acme::task", "valid"],
                id: `board-${builtinField}`,
                viewType: "board",
            }),
            {
                documentObject,
                globalObject,
                transport: {
                    async patchEntityField() {
                        throw new Error("must not mutate built-in field");
                    },
                    async queryVault() {
                        return {
                            hasMore: false,
                            indexStatus: "current",
                            items: [sampleHit],
                            limit: 50,
                            nextCursor: null,
                            nextOffset: null,
                            offset: 0,
                            target: "entities",
                            totalCount: 1,
                        };
                    },
                },
            }
        );
        await flushMicrotasks();
        assert.equal(
            container.querySelector(".dview-board-card")?.getAttribute("data-draggable-card"),
            null,
            `board grouped by built-in field '${builtinField}' must not mark cards draggable`
        );
        builtinHandle.dispose();
    }

    // Finding 8 & 9: false mutation on live view re-enables action buttons; pointermove does not re-query board columns.
    const liveFalseTransport = {
        async getEntity() {
            return null;
        },
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [sampleHit],
                limit: 50,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
        async saveEntity() {},
    };
    const liveBoardHandle = mountDeclarativeView(container, boardSpec, {
        documentObject,
        globalObject,
        transport: liveFalseTransport,
    });
    await flushMicrotasks();

    const boardEl = container.querySelector(".dview-board");
    const columns = container.querySelectorAll(".dview-board-column");
    columns[0].setBoundingRect({ bottom: 400, height: 400, left: 0, right: 250, top: 0, width: 250 });
    columns[1].setBoundingRect({ bottom: 400, height: 400, left: 260, right: 510, top: 0, width: 250 });

    let columnQueryCount = 0;
    const origBoardQueryAll = boardEl.querySelectorAll.bind(boardEl);
    boardEl.querySelectorAll = (selector) => {
        if (String(selector).includes("dview-board-column")) {
            columnQueryCount += 1;
        }
        return origBoardQueryAll(selector);
    };

    const card = columns[0].querySelector(".dview-board-card");
    card.dispatchEvent({ button: 0, clientX: 20, clientY: 20, pointerId: 9, type: "pointerdown" });
    documentObject.dispatchEvent({ clientX: 300, clientY: 100, pointerId: 9, type: "pointermove" });
    documentObject.dispatchEvent({ clientX: 320, clientY: 120, pointerId: 9, type: "pointermove" });
    documentObject.dispatchEvent({ clientX: 340, clientY: 140, pointerId: 9, type: "pointermove" });
    assert.equal(
        columnQueryCount,
        0,
        "resolveDropTarget must use cached boardColumns instead of calling querySelectorAll on pointermove"
    );

    // Drop triggers mutateEntityFieldWithFallback -> returns false (getEntity returned null).
    // Action button on the card must NOT remain stuck disabled!
    documentObject.dispatchEvent({ clientX: 340, clientY: 140, pointerId: 9, type: "pointerup" });
    await flushMicrotasks();
    await flushMicrotasks();
    const actionBtnAfterFalseMutation = container.querySelector('[data-action="dview-set-field"]');
    assert.ok(actionBtnAfterFalseMutation);
    assert.equal(
        actionBtnAfterFalseMutation.disabled,
        false,
        "action buttons must re-enable after a mutation returns false on a live view"
    );
    liveBoardHandle.dispose();
});

test("table and list keyboard row navigation ignores inner link-chip data-entity-id buttons", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    const opened = [];

    const hits = [
        makeTaskHit("TaskRow001", "First row", {
            project_ref: "[[Proj000001|Alpha]]",
            status: "todo",
        }),
        makeTaskHit("TaskRow002", "Second row", {
            project_ref: "[[Proj000002|Beta]]",
            status: "in_progress",
        }),
        makeTaskHit("TaskRow003", "Third row", {
            project_ref: "[[Proj000003|Gamma]]",
            status: "done",
        }),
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

    // Table view with link chips inside rows.
    const tableHandle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        onOpenEntity: (entityId) => opened.push(entityId),
        transport,
    });
    await flushMicrotasks();

    const tableRows = container.querySelectorAll(".dview-table-row");
    const firstLinkChip = tableRows[0].querySelector(".dview-link-chip");
    const lastLinkChip = tableRows[2].querySelector(".dview-link-chip");
    assert.ok(firstLinkChip && lastLinkChip);
    assert.equal(firstLinkChip.getAttribute("data-entity-id"), "Proj000001");
    firstLinkChip.tabIndex = 0;
    lastLinkChip.tabIndex = 0;

    tableRows[0].focus();
    tableRows[0].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(
        documentObject.activeElement,
        tableRows[1],
        "ArrowDown must move to the next table row, not an inner link chip"
    );
    assert.notEqual(
        firstLinkChip.tabIndex,
        -1,
        "roving tabIndex must never overwrite inner link-chip tabIndex to -1"
    );

    tableRows[1].dispatchEvent({ key: "End", type: "keydown" });
    assert.equal(
        documentObject.activeElement,
        tableRows[2],
        "End must focus the last table row, not its inner link chip"
    );

    // Focusing an inner link chip and pressing ArrowDown must advance from its owning row to the next row.
    firstLinkChip.focus();
    firstLinkChip.dispatchEvent({ type: "focusin" });
    assert.equal(tableRows[0].tabIndex, 0);
    assert.equal(tableRows[1].tabIndex, -1);
    assert.notEqual(firstLinkChip.tabIndex, -1);
    firstLinkChip.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(documentObject.activeElement, tableRows[1]);
    tableHandle.dispose();

    // List view with link chips inside rows.
    const listHandle = mountDeclarativeView(
        container,
        makeTableViewSpec({
            columns: [
                { field: "title", label: "Task", renderer: "text", sortable: true },
                { field: "project_ref", label: "Project", renderer: "link", sortable: false },
            ],
            id: "tasks-list-link-nav",
            viewType: "list",
        }),
        {
            documentObject,
            onOpenEntity: (entityId) => opened.push(entityId),
            transport,
        }
    );
    await flushMicrotasks();

    const listRows = container.querySelectorAll(".dview-list-row");
    const listFirstChip = listRows[0].querySelector(".dview-link-chip");
    assert.ok(listFirstChip);
    listFirstChip.tabIndex = 0;
    listRows[0].focus();
    listRows[0].dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(
        documentObject.activeElement,
        listRows[1],
        "ArrowDown in list view must jump to next list row instead of inner link chip"
    );
    assert.notEqual(listFirstChip.tabIndex, -1);
    listRows[1].dispatchEvent({ key: "End", type: "keydown" });
    assert.equal(
        documentObject.activeElement,
        listRows[2],
        "End in list view must focus the last list row instead of inner link chip"
    );
    listHandle.dispose();
});

test("Pass 2 regression: declarative row keyboard handler uses effectiveTarget for Enter inner-interactive and editable checks", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    const opened = [];

    const hits = [
        makeTaskHit("TaskEff001", "Alpha effective", {
            project_ref: "[[Proj000001|Alpha]]",
            status: "todo",
        }),
        makeTaskHit("TaskEff002", "Beta effective", {
            project_ref: "[[Proj000002|Beta]]",
            status: "in_progress",
        }),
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

    const tableHandle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        onOpenEntity: (entityId) => opened.push(entityId),
        transport,
    });
    await flushMicrotasks();

    const tableWrap = container.querySelector(".dview-table-wrap");
    const tableRows = container.querySelectorAll(".dview-table-row");
    const firstLinkChip = tableRows[0].querySelector(".dview-link-chip");
    assert.ok(tableWrap && firstLinkChip);

    // When keydown targets tableWrap (outside rows) while activeElement is an inner link chip button,
    // Enter must NOT hijack the inner interactive button to open the outer row entity.
    firstLinkChip.focus();
    const enterOnWrapWithChipActive = tableWrap.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(
        enterOnWrapWithChipActive.defaultPrevented,
        false,
        "Enter on container with active inner button must not trigger outer row open"
    );
    assert.deepEqual(opened, []);

    // When keydown targets tableWrap while activeElement is an editable control inside a row,
    // ArrowDown and Enter must be ignored.
    const inlineInput = documentObject.createElement("input");
    tableRows[0].appendChild(inlineInput);
    inlineInput.focus();
    const arrowWithInputActive = tableWrap.dispatchEvent({ key: "ArrowDown", type: "keydown" });
    assert.equal(
        arrowWithInputActive.defaultPrevented,
        false,
        "ArrowDown must not hijack navigation when activeElement is an input inside a row"
    );
    assert.equal(documentObject.activeElement, inlineInput);
    const enterWithInputActive = tableWrap.dispatchEvent({ key: "Enter", type: "keydown" });
    assert.equal(enterWithInputActive.defaultPrevented, false);
    assert.deepEqual(opened, []);
    tableHandle.dispose();
});

test("Declarative view compiles and renders block-field columns (properties) with sort and quick filter", async (t) => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const viewSpec = makeTableViewSpec({
        actions: [{ kind: "open_entity", label: "Open planet" }],
        columns: [
            { field: "title", label: "Planet", renderer: "text", sortable: true },
            {
                blockDirective: "properties",
                field: "typ",
                label: "Type",
                renderer: "badge",
                sortable: true,
            },
            {
                blockDirective: "properties",
                field: "bevoelkerung",
                label: "Population",
                renderer: "number",
                sortable: true,
            },
        ],
        source: {
            blockType: null,
            entityType: "document",
            filters: [],
            pathPrefix: "Galaxie/Planeten",
            sorts: [
                {
                    blockDirective: "properties",
                    by: "field",
                    direction: "desc",
                    field: "bevoelkerung",
                },
            ],
            target: "entities",
        },
        title: "Planets",
    });

    const compiled = compileDeclarativeViewQuery(viewSpec);
    assert.deepEqual(compiled.selectFields, []);
    assert.deepEqual(compiled.selectBlockFields, [
        { blockDirective: "properties", fields: ["typ", "bevoelkerung"] },
    ]);

    /** @type {Array<VaultQuery>} */
    const receivedQueries = [];
    const transport = {
        async queryVault(query) {
            receivedQueries.push(query);
            return {
                hasMore: false,
                indexStatus: "current",
                items: [
                    {
                        ...makeTaskHit("4pLnAlK001", "Alkara Prime", {}),
                        blockFields: [
                            {
                                blockDirective: "properties",
                                blockId: "prop01",
                                fields: [
                                    {
                                        arguments: [{ kind: "quoted", value: "Planet" }],
                                        name: "typ",
                                    },
                                    {
                                        arguments: [{ kind: "bare", value: "4200000" }],
                                        name: "bevoelkerung",
                                    },
                                ],
                            },
                        ],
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

    const handle = mountDeclarativeView(container, viewSpec, {
        documentObject,
        transport,
    });
    t.after(() => handle.dispose());
    await flushMicrotasks();

    assert.equal(receivedQueries.length, 1);
    assert.deepEqual(receivedQueries[0].selectBlockFields, [
        { blockDirective: "properties", fields: ["typ", "bevoelkerung"] },
    ]);
    const typeCell = container.querySelector('td[data-field="properties.typ"]');
    const popCell = container.querySelector('td[data-field="properties.bevoelkerung"]');
    assert.ok(typeCell && popCell);
    assert.equal(typeCell.textContent.trim(), "Planet");
    assert.equal(popCell.textContent.trim(), "4200000");

    // Click Type header -> toggles sort with blockDirective: "properties"
    const typeSortBtn = container.querySelector('button[data-sort-field="properties.typ"]');
    assert.ok(typeSortBtn);
    typeSortBtn.click();
    await flushMicrotasks();
    assert.equal(receivedQueries.length, 2);
    assert.deepEqual(receivedQueries[1].sort, [
        { blockDirective: "properties", by: "field", direction: "asc", field: "typ" },
    ]);
});

test("declarative create_entity template instantiation strips template metadata, honors default_folder, expands placeholders, and preserves verbatim code.body", async (t) => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const createdRequests = [];
    const transport = {
        async createEntity(request) {
            createdRequests.push(request);
            return { file: { entity: { id: "CreatedDoc1" } } };
        },
        async getEntity() {
            return {
                file: {
                    entity: {
                        blocks: [
                            {
                                children: [
                                    {
                                        arguments: [
                                            {
                                                kind: "quoted",
                                                value: "Item {{title}} in {{folder}} on {{date}} ({{prompt:Team|Core}})",
                                            },
                                        ],
                                        kind: "field",
                                        name: "body",
                                    },
                                ],
                                directive: "text",
                                id: "origTx",
                            },
                            {
                                children: [
                                    {
                                        arguments: [{ kind: "quoted", value: "{{title}} verbatim" }],
                                        kind: "field",
                                        name: "body",
                                    },
                                ],
                                directive: "code",
                                id: "origCd",
                            },
                        ],
                        directive: "template",
                        fields: [
                            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                            { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                            { arguments: [{ kind: "quoted", value: "Summary" }], name: "description" },
                            { arguments: [{ kind: "quoted", value: "journal/{{year}}" }], name: "default_folder" },
                            { arguments: [{ kind: "quoted", value: "{{date}} Entry" }], name: "title_pattern" },
                            { arguments: [{ kind: "quoted", value: "daily" }], name: "tags" },
                        ],
                        id: "TmplDoc001",
                    },
                },
                title: "Daily",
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

    const viewSpec = makeTableViewSpec({
        actions: [
            {
                kind: "create_entity",
                label: "New Entry",
                template: "TmplDoc001",
            },
        ],
        source: {
            entityType: "document",
            filters: [],
            pathPrefix: null,
            sorts: [],
            target: "entities",
        },
    });
    const handle = mountDeclarativeView(container, viewSpec, { documentObject, transport });
    t.after(() => handle.dispose());
    await flushMicrotasks();

    container.querySelector('[data-action="dview-create-entity"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(createdRequests.length, 1);
    const req = createdRequests[0];
    assert.equal(req.directive, "document");
    assert.match(req.relativePath, /^journal\/\d{4}\/Entry [0-9A-Za-z]{6}\.nom$/);
    const fieldNames = req.fields.map((field) => field.name);
    assert.equal(fieldNames.includes("doc_spec"), true);
    assert.equal(fieldNames.includes("template"), true);
    assert.equal(fieldNames.includes("tags"), true);
    assert.equal(fieldNames.includes("template_spec"), false);
    assert.equal(fieldNames.includes("description"), false);
    assert.equal(fieldNames.includes("default_folder"), false);
    assert.equal(fieldNames.includes("title_pattern"), false);
    assert.match(req.blocks[0].children[0].arguments[0].value, /^Item Entry [0-9A-Za-z]{6} in journal\/\d{4} on \d{4}-\d{2}-\d{2} \(Core\)$/);
    assert.equal(req.blocks[1].children[0].arguments[0].value, "{{title}} verbatim");
});

test("declarative create_entity template rejects Windows reserved default_folder and deduplicates expanded tags", async (t) => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const createdRequests = [];
    const transport = {
        async createEntity(request) {
            createdRequests.push(request);
            return { file: { entity: { id: "CreatedDoc2" } } };
        },
        async getEntity() {
            return {
                file: {
                    entity: {
                        blocks: [],
                        directive: "template",
                        fields: [
                            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                            { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                            { arguments: [{ kind: "quoted", value: "CON/sub" }], name: "default_folder" },
                            {
                                arguments: [
                                    { kind: "quoted", value: "daily" },
                                    { kind: "quoted", value: "{{prompt:Tag|daily}}" },
                                    { kind: "quoted", value: "   " },
                                ],
                                name: "tags",
                            },
                        ],
                        id: "TmplDoc002",
                    },
                },
                title: "Reserved",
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

    const viewSpec = makeTableViewSpec({
        actions: [{ kind: "create_entity", label: "Safe Entry", template: "TmplDoc002" }],
        source: { entityType: "document", filters: [], pathPrefix: null, sorts: [], target: "entities" },
    });
    const handle = mountDeclarativeView(container, viewSpec, { documentObject, transport });
    t.after(() => handle.dispose());
    await flushMicrotasks();

    container.querySelector('[data-action="dview-create-entity"]').dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(createdRequests.length, 1);
    const req = createdRequests[0];
    assert.match(req.relativePath, /^Safe Entry [0-9A-Za-z]{6}\.nom$/, "Reserved default_folder must fall back to vault root");
    const tagsField = req.fields.find((field) => field.name === "tags");
    assert.deepEqual(
        tagsField?.arguments.map((arg) => arg.value),
        ["daily"],
        "Expanded declarative tags must be deduplicated and stripped of blanks"
    );
});

test("declarative view debounces quick-filter typing bursts into 1 body render, cancels on dispose, omits empty toolbar-left in windowShell, and passes size sm", async (t) => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    /** @type {Array<{ callback: Function, cleared: boolean, delay: number, id: number }>} */
    const scheduledTimers = [];
    let nextTimerId = 1;
    const fakeGlobal = {
        clearTimeout(id) {
            const entry = scheduledTimers.find((item) => item.id === id);
            if (entry) {
                entry.cleared = true;
            }
        },
        setTimeout(callback, delay) {
            const id = nextTimerId;
            nextTimerId += 1;
            scheduledTimers.push({ callback, cleared: false, delay, id });
            return id;
        },
    };

    const transport = {
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [
                    makeTaskHit("TaskA00001", "Alpha report", { status: "open" }, "sha256:r1"),
                    makeTaskHit("TaskB00002", "Beta roadmap", { status: "done" }, "sha256:r2"),
                ],
                limit: 25,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 2,
            };
        },
    };

    const stateChanges = [];
    const windowShellStub = {
        onCaptureCloseState: () => () => {},
        setHeaderBadge() {},
        setSubtitle() {},
    };
    const handle = mountDeclarativeView(container, makeTableViewSpec(), {
        documentObject,
        globalObject: /** @type {any} */ (fakeGlobal),
        onStateChange: (nextState) => stateChanges.push(nextState),
        transport,
        windowShell: /** @type {any} */ (windowShellStub),
    });
    t.after(() => handle.dispose());
    await flushMicrotasks();

    assert.equal(
        container.querySelector(".skit-toolbar-left") === null,
        true,
        "toolbar must not emit an empty .skit-toolbar-left node when hosted inside WindowShell"
    );
    const filterInput = container.querySelector(".dview-filter-input");
    assert.ok(filterInput !== null);
    assert.equal(
        filterInput.classList.contains("skit-input-sm"),
        true,
        "declarative toolbar quick-filter input must apply size: 'sm' (.skit-input-sm)"
    );

    const bodyHost = container.querySelector(".dview-body-host");
    assert.ok(bodyHost !== null);
    let bodyRenderCount = 0;
    const origReplaceChildren = bodyHost.replaceChildren.bind(bodyHost);
    bodyHost.replaceChildren = (...nodes) => {
        bodyRenderCount += 1;
        return origReplaceChildren(...nodes);
    };

    // Burst typing 4 characters must coalesce into ONE 100ms debounce timer and 0 immediate body renders.
    for (const partial of ["b", "be", "bet", "beta"]) {
        filterInput.value = partial;
        filterInput.dispatchEvent({ type: "input" });
    }
    assert.equal(bodyRenderCount, 0, "typing burst must debounce body renders");
    assert.equal(handle.getState().quickFilterText, "beta", "quickFilterText state updates immediately");
    assert.equal(stateChanges.at(-1)?.filterQuery, "beta", "onStateChange emits latest filter immediately");

    const activeTimers = scheduledTimers.filter((entry) => !entry.cleared);
    assert.equal(activeTimers.length, 1, "previous filter debounce timers must be cancelled");
    assert.equal(activeTimers[0].delay, 100, "default filter debounce delay must be 100ms");

    activeTimers[0].cleared = true;
    activeTimers[0].callback();
    assert.equal(bodyRenderCount, 1, "coalesced typing burst must trigger exactly 1 body render");
    assert.equal(container.querySelectorAll(".dview-table-row").length, 1);

    // Pending filter timer must be cancelled on dispose().
    filterInput.value = "alpha";
    filterInput.dispatchEvent({ type: "input" });
    const pendingBeforeDispose = scheduledTimers.filter((entry) => !entry.cleared);
    assert.equal(pendingBeforeDispose.length, 1);
    handle.dispose();
    assert.equal(pendingBeforeDispose[0].cleared, true, "dispose() must cancel pending filter debounce timer");
});

test("declarative view emits diagnostic events on failed query, OCC revision conflict, failed mutation, and failed entity creation", async (t) => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    /** @type {Array<{ eventName: string, fields: Record<string, unknown>, level: string }>} */
    const diagnostics = [];
    let queryAttempt = 0;
    let fieldActionMode = "conflict";

    const transport = {
        async createEntity() {
            const error = /** @type {Error & { code?: string }} */ (new Error("Disk full"));
            error.code = "io_error";
            throw error;
        },
        async queryVault() {
            queryAttempt += 1;
            if (queryAttempt === 1) {
                const error = /** @type {Error & { code?: string }} */ (new Error("Query timeout"));
                error.code = "query_timeout";
                throw error;
            }
            return {
                hasMore: false,
                indexStatus: "current",
                items: [makeTaskHit("TaskA00001", "Alpha task", { status: "open" }, "sha256:r1")],
                limit: 25,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
        async setEntityField() {
            if (fieldActionMode === "conflict") {
                const conflict = /** @type {Error & { code?: string, status?: number }} */ (
                    new Error("Revision mismatch")
                );
                conflict.code = "revision_conflict";
                conflict.status = 409;
                throw conflict;
            }
            const failure = /** @type {Error & { code?: string }} */ (new Error("Validation error"));
            failure.code = "validation_failed";
            throw failure;
        },
    };

    const viewSpec = makeTableViewSpec({
        actions: [
            { kind: "create_entity", label: "New task" },
            {
                field: "status",
                kind: "set_entity_field",
                label: "Mark done",
                value: { kind: "bare", value: "done" },
            },
        ],
    });

    const handle = mountDeclarativeView(container, viewSpec, {
        documentObject,
        filterDebounceMs: 0,
        onDiagnostic: (level, eventName, fields) => {
            diagnostics.push({ eventName, fields, level });
        },
        transport,
    });
    t.after(() => handle.dispose());
    await flushMicrotasks();

    assert.equal(
        diagnostics.some((entry) => entry.eventName === "declarative_view.query_failed" && entry.level === "error"),
        true,
        "failed queryVault must emit declarative_view.query_failed diagnostic"
    );

    await handle.refresh();
    await flushMicrotasks();

    const fieldButton = container.querySelector('[data-action="dview-set-field"]');
    assert.ok(fieldButton !== null);
    fieldButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
        diagnostics.some((entry) => entry.eventName === "declarative_view.occ_conflict" && entry.level === "warn"),
        true,
        "OCC conflict must emit declarative_view.occ_conflict warning"
    );

    fieldActionMode = "error";
    const fieldButtonAfterReload = container.querySelector('[data-action="dview-set-field"]');
    assert.ok(fieldButtonAfterReload !== null);
    fieldButtonAfterReload.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        diagnostics.some((entry) => entry.eventName === "declarative_view.mutation_failed" && entry.level === "error"),
        true,
        "failed field mutation must emit declarative_view.mutation_failed error"
    );

    const createButton = container.querySelector('[data-action="dview-create-entity"]');
    assert.ok(createButton !== null);
    createButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        diagnostics.some(
            (entry) => entry.eventName === "declarative_view.create_entity_failed" && entry.level === "error"
        ),
        true,
        "failed createEntity must emit declarative_view.create_entity_failed error"
    );
});

test("declarative board caches column rects on drag start and toggles data-mutating in-place without tearing down renderBody", async (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    let resolvePatch = null;
    const transport = {
        patchEntityField() {
            return new Promise((resolve) => {
                resolvePatch = resolve;
            });
        },
        async queryVault() {
            return {
                hasMore: false,
                indexStatus: "current",
                items: [makeTaskHit("TaskCard1", "Card One", { status: "todo" })],
                limit: 20,
                nextCursor: null,
                nextOffset: null,
                offset: 0,
                target: "entities",
                totalCount: 1,
            };
        },
    };

    const viewSpec = {
        actions: [
            {
                field: "status",
                kind: "set_entity_field",
                label: "Mark done",
                value: { kind: "text", value: "done" },
            },
        ],
        columns: [{ field: "title", label: "Title", renderer: "text" }],
        groupBy: "status",
        groupOrder: ["todo", "done"],
        id: "tasks-board",
        query: { target: "entities" },
        title: "Tasks Board",
        viewType: "board",
    };

    const handle = mountDeclarativeView(container, /** @type {any} */ (viewSpec), {
        documentObject,
        globalObject,
        transport,
    });
    t.after(() => handle.dispose());
    await flushMicrotasks();

    const columns = container.querySelectorAll(".dview-board-column[data-group-value]");
    assert.equal(columns.length, 2);
    let rectReads = 0;
    columns[0].getBoundingClientRect = () => {
        rectReads += 1;
        return /** @type {any} */ ({ bottom: 400, height: 400, left: 0, right: 200, top: 0, width: 200 });
    };
    columns[1].getBoundingClientRect = () => {
        rectReads += 1;
        return /** @type {any} */ ({ bottom: 400, height: 400, left: 220, right: 420, top: 0, width: 200 });
    };

    const cardBefore = container.querySelector('.dview-board-card[data-entity-id="TaskCard1"]');
    assert.ok(cardBefore !== null);

    // Drag across columns: rects captured once on drag start (2 reads), zero extra reads per pointermove.
    cardBefore.dispatchEvent({ bubbles: true, button: 0, clientX: 50, clientY: 50, pointerId: 1, type: "pointerdown" });
    const readsAfterStart = rectReads;
    assert.equal(readsAfterStart, 2);
    documentObject.dispatchEvent({ clientX: 250, clientY: 80, pointerId: 1, type: "pointermove" });
    documentObject.dispatchEvent({ clientX: 300, clientY: 120, pointerId: 1, type: "pointermove" });
    assert.equal(rectReads, readsAfterStart, "board drag must reuse cached column rects across pointermove");

    // Drop onto 'done' -> triggers patchEntityField; card DOM node must stay intact with data-mutating="true"!
    documentObject.dispatchEvent({ clientX: 300, clientY: 120, pointerId: 1, type: "pointerup" });
    await flushMicrotasks();
    const cardDuringRpc = container.querySelector('.dview-board-card[data-entity-id="TaskCard1"]');
    assert.equal(
        cardDuringRpc === cardBefore,
        true,
        "pre-RPC mutation must toggle data-mutating in place without tearing down renderBody"
    );
    assert.equal(cardDuringRpc?.getAttribute("data-mutating"), "true");

    resolvePatch?.({ affectedField: "status", revision: "sha256:r2" });
    await flushMicrotasks();
});
