// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for STRAT-DOC entity aliases across Quick Switcher, `[[` autocomplete
 * (Insertion I1: Enter canonical, Shift+Enter labeled), inline header editing, Search drawer
 * highlighting, template exclusion, and non-UI CoreEvent catalog hydration.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createLinkAutocomplete } from "../../plugins/core/app-docs/ui/autocomplete.js";
import {
    clearReactiveRefreshTimer,
    scheduleReactiveSync,
} from "../../plugins/core/app-docs/ui/external_conflict_sync.js";
import { getEntityAliases } from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import { renderEntityList, renderQuickSwitcherList } from "../../plugins/core/app-docs/ui/views.js";
import {
    filterQuickSwitcherEntities,
    filterQuickSwitcherItems,
} from "../../plugins/core/app-docs/ui/workspace_helpers.js";
import {
    CORE_DESIGN_ENTITY_ID,
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    computeFakeRevision,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    waitMs,
} from "./helpers/mock_dom.mjs";

test("Quick Switcher ranks entity aliases, returns matchedAlias, and renders alias hints XSS-safely", () => {
    const entities = [
        {
            blockCount: 1,
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                {
                    arguments: [
                        { kind: "quoted", value: "Rat von Alkara" },
                        { kind: "quoted", value: "Alkara Council" },
                    ],
                    name: "aliases",
                },
            ],
            id: "1aLkArA001",
            modified: "2026-12-27T00:00:00Z",
            relativePath: "factions/Alkara Verteidigungsrat.nom",
            titlePlain: "Alkara Verteidigungsrat",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                {
                    arguments: [
                        { kind: "quoted", value: "Space Marines" },
                        { kind: "quoted", value: "<img src=x onerror=alert(1)>" },
                    ],
                    name: "aliases",
                },
            ],
            id: "2aStArT002",
            modified: "2026-12-27T00:00:00Z",
            relativePath: "factions/Adeptus Astartes.nom",
            titlePlain: "Adeptus Astartes",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "3sPcStA003",
            modified: "2026-12-27T00:00:00Z",
            relativePath: "notes/Deep Space Marines Guide.nom",
            titlePlain: "Deep Space Marines Guide",
        },
    ];

    const ratMatches = filterQuickSwitcherItems(entities, [], "Rat von Alkara", 10);
    assert.equal(ratMatches.length, 1);
    assert.equal(ratMatches[0].entityId, "1aLkArA001");
    assert.equal(ratMatches[0].displayName, "Alkara Verteidigungsrat");
    assert.equal(ratMatches[0].matchedAlias, "Rat von Alkara");

    // Exact alias match outranks substring title match.
    const marineMatches = filterQuickSwitcherItems(entities, [], "Space Marines", 10);
    assert.equal(marineMatches.length, 2);
    assert.equal(marineMatches[0].entityId, "2aStArT002");
    assert.equal(marineMatches[0].matchedAlias, "Space Marines");
    assert.equal(marineMatches[1].entityId, "3sPcStA003");
    assert.equal(marineMatches[1].matchedAlias, null);

    // Legacy helper `filterQuickSwitcherEntities` also matches aliases.
    const legacyMatches = filterQuickSwitcherEntities(entities, "Alkara Council", 10);
    assert.equal(legacyMatches.length, 1);
    assert.equal(legacyMatches[0].id, "1aLkArA001");

    // Hostile HTML alias renders safely as plain text without injecting elements.
    const xssMatches = filterQuickSwitcherItems(entities, [], "onerror=alert", 10);
    assert.equal(xssMatches.length, 1);
    const documentObject = createMockDocument();
    const listContainer = documentObject.createElement("div");
    renderQuickSwitcherList(listContainer, xssMatches, 0, () => {});
    assert.equal(listContainer.querySelectorAll("img").length, 0, "alias must never inject HTML");
    const aliasNode = listContainer.querySelector(".quick-switcher-alias");
    assert.ok(aliasNode, "Quick Switcher must render .quick-switcher-alias when matchedAlias exists");
    assert.ok(aliasNode.textContent.includes("<img src=x onerror=alert(1)>"));
});

test("createLinkAutocomplete implements Insertion I1 (Enter/Tab canonical, Shift+Enter labeled with matched alias)", () => {
    const documentObject = createMockDocument();
    const textarea = documentObject.createElement("textarea");
    documentObject.body.appendChild(textarea);

    const entities = [
        {
            blockCount: 1,
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                { arguments: [{ kind: "quoted", value: "Space Marines" }], name: "aliases" },
            ],
            id: "2aStArT002",
            modified: "2026-12-27T00:00:00Z",
            relativePath: "factions/Adeptus Astartes.nom",
            titlePlain: "Adeptus Astartes",
        },
    ];

    let lastValue = "";
    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => ({
            activeBlocks: [],
            activeEntityId: WELCOME_ENTITY_ID,
            entities,
        }),
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
    });

    try {
        autocomplete.registerField(textarea, (nextValue) => {
            lastValue = nextValue;
        });

        // 1. Default Enter inserts canonical unlabeled link [[2aStArT002]].
        textarea.value = "See [[Space Mar";
        textarea.setSelectionRange(15, 15);
        textarea.dispatchEvent({ type: "input" });
        assert.equal(autocomplete.isOpen(), true);
        const metaText = documentObject.querySelector(".link-autocomplete-meta")?.textContent ?? "";
        assert.ok(
            metaText.includes("aka Space Marines"),
            `autocomplete popover must display matched alias: ${metaText}`
        );

        textarea.dispatchEvent({ key: "Enter", shiftKey: false, type: "keydown" });
        assert.equal(textarea.value, "See [[2aStArT002]]");
        assert.equal(lastValue, "See [[2aStArT002]]");

        // 2. Shift+Enter inserts labeled link [[2aStArT002|Space Marines]].
        textarea.value = "The [[Space Mar";
        textarea.setSelectionRange(15, 15);
        textarea.dispatchEvent({ type: "input" });
        assert.equal(autocomplete.isOpen(), true);

        textarea.dispatchEvent({ key: "Enter", shiftKey: true, type: "keydown" });
        assert.equal(textarea.value, "The [[2aStArT002|Space Marines]]");
        assert.equal(lastValue, "The [[2aStArT002|Space Marines]]");
    } finally {
        autocomplete.dispose();
    }
});

test("createLinkAutocomplete combines alias matches with onCreateStubEntity stub candidates cleanly", async () => {
    const documentObject = createMockDocument();
    const textarea = documentObject.createElement("textarea");
    documentObject.body.appendChild(textarea);

    const entities = [
        {
            blockCount: 1,
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                { arguments: [{ kind: "quoted", value: "Space Marines" }], name: "aliases" },
            ],
            id: "2aStArT002",
            modified: "2026-12-27T00:00:00Z",
            relativePath: "factions/Adeptus Astartes.nom",
            titlePlain: "Adeptus Astartes",
        },
    ];
    /** @type {Array<{ relativePath: string, title: string }>} */
    const stubRequests = [];
    let lastValue = "";
    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => ({
            activeBlocks: [],
            activeEntityId: WELCOME_ENTITY_ID,
            entities,
            vaultFiles: [],
        }),
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        onCreateStubEntity: async (target) => {
            stubRequests.push(target);
            return { entityId: "9sTuBeNt01" };
        },
    });

    try {
        autocomplete.registerField(textarea, (nextValue) => {
            lastValue = nextValue;
        });

        textarea.value = "Meet [[Space Marines";
        textarea.setSelectionRange(20, 20);
        textarea.dispatchEvent({ type: "input" });
        assert.equal(autocomplete.isOpen(), true);
        const options = documentObject.querySelectorAll(".link-autocomplete-item");
        assert.equal(options.length, 2, "Popover must list alias match first and Create stub candidate second");
        assert.equal(options[0].dataset.candidateKind, "entity");
        assert.equal(options[1].dataset.candidateKind, "create");

        // Navigating to the Create candidate and pressing Shift+Enter still creates the stub entity cleanly.
        textarea.dispatchEvent({ key: "ArrowDown", type: "keydown" });
        textarea.dispatchEvent({ key: "Enter", shiftKey: true, type: "keydown" });
        await flushMicrotasks();
        assert.deepEqual(stubRequests, [{ relativePath: "Space Marines.nom", title: "Space Marines" }]);
        assert.equal(textarea.value, "Meet [[9sTuBeNt01]]");
        assert.equal(lastValue, "Meet [[9sTuBeNt01]]");
    } finally {
        autocomplete.dispose();
    }
});

test("Search drawer entity list highlights matching aliases with <mark>", () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    const entities = [
        {
            blockCount: 1,
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                {
                    arguments: [
                        { kind: "quoted", value: "Rat von Alkara" },
                        { kind: "quoted", value: "Space Marines" },
                    ],
                    name: "aliases",
                },
            ],
            id: "1aLkArA001",
            modified: "2026-12-27T00:00:00Z",
            relativePath: "factions/Alkara Verteidigungsrat.nom",
            titlePlain: "Alkara Verteidigungsrat",
        },
    ];

    renderEntityList(container, entities, null, () => {}, { highlightQuery: "Alkara" });
    const aliasLine = container.querySelector(".doc-item-aliases");
    assert.ok(aliasLine, "Search result item must render .doc-item-aliases when aliases exist");
    const marks = aliasLine.querySelectorAll("mark.search-match-highlight");
    assert.equal(marks.length, 1, "Matched alias substring must be wrapped in <mark>");
    assert.equal(marks[0].textContent, "Alkara");
});

test("app-docs inline aliases editor adds, validates, removes, persists, excludes templates, and hydrates non-UI CoreEvents", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const eventSubscribers = new Set();
    const baseTransport = createFakeTransport({ enableEntityPatches: true });
    const transport = {
        ...baseTransport,
        subscribeEvents(handler) {
            eventSubscribers.add(handler);
            return () => eventSubscribers.delete(handler);
        },
    };
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const headerMetaSlot = documentObject.getElementById("display-header-meta-slot");
        const displayBlocks = documentObject.getElementById("display-blocks");

        // 1. Display mode with zero aliases hides aliases row completely.
        assert.equal(
            headerMetaSlot.querySelector(".doc-aliases-line")?.hidden ?? true,
            true,
            "Display mode must hide aliases line when document has zero aliases"
        );

        // 2. Switch to Edit mode: + Add alias button appears in header meta slot.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const addAliasBtn = headerMetaSlot.querySelector(".alias-chip-add");
        assert.ok(addAliasBtn, "Edit mode must show + Add alias button on document entity");
        assert.equal(addAliasBtn.textContent, "+ Add alias");

        // Open inline alias editor and cancel with Escape (zero saves).
        const initialSetFieldCount = transport.calls.setEntityField.length;
        addAliasBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const cancelInput = headerMetaSlot.querySelector(".inline-alias-input");
        assert.ok(cancelInput, "Inline alias editor input must mount");
        cancelInput.value = "Discarded Alias";
        cancelInput.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        assert.equal(transport.calls.setEntityField.length, initialSetFieldCount);
        assert.equal(headerMetaSlot.querySelector(".inline-alias-input"), null);

        // Add alias containing comma and colon verbatim (must NOT split on comma!).
        headerMetaSlot.querySelector(".alias-chip-add").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const aliasInput = headerMetaSlot.querySelector(".inline-alias-input");
        aliasInput.value = "Alkara, Rat von";
        aliasInput.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();

        assert.equal(
            transport.calls.setEntityField.length,
            initialSetFieldCount + 1,
            "Adding an alias must patch via granular setEntityField"
        );
        assert.equal(transport.calls.setEntityField.at(-1).field, "aliases");
        assert.deepEqual(transport.calls.setEntityField.at(-1).value, [
            { kind: "quoted", value: "Alkara, Rat von" },
        ]);
        assert.ok(
            documentObject.getElementById("raw-nom-editor").value.includes('aliases "Alkara, Rat von"'),
            "Saved alias must appear in canonical .nom source"
        );
        assert.equal(
            displayBlocks.querySelector(".schema-extra-fields"),
            null,
            "aliases must not duplicate inside Additional fields section"
        );

        // Overlong alias (> 128 Unicode scalars) must be rejected without saving and stay open until canceled.
        headerMetaSlot.querySelector(".alias-chip-add").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const overlongInput = headerMetaSlot.querySelector(".inline-alias-input");
        overlongInput.value = "a".repeat(129);
        overlongInput.parentNode.dispatchEvent({ type: "submit" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.setEntityField.length,
            initialSetFieldCount + 1,
            "Overlong alias (> 128 scalars) must be rejected before saving"
        );
        overlongInput.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();
        assert.equal(headerMetaSlot.querySelector(".inline-alias-input"), null);

        // Quick Switcher immediately finds the document by its new alias.
        documentObject.dispatchEvent({ ctrlKey: true, key: "o", type: "keydown" });
        const switcherInput = documentObject.getElementById("quick-switcher-input");
        switcherInput.value = "Alkara, Rat von";
        switcherInput.dispatchEvent({ type: "input" });
        const qsItems = documentObject.querySelectorAll(".quick-switcher-item");
        assert.equal(qsItems.length, 1);
        assert.ok(qsItems[0].textContent.includes("Welcome to Stratomicon"));
        assert.ok(qsItems[0].textContent.includes("aka Alkara, Rat von"));
        documentObject.getElementById("quick-switcher-close").dispatchEvent({ type: "click" });

        // Display mode renders aliases read-only without remove buttons.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(headerMetaSlot.querySelector(".doc-aliases-line")?.hidden, false);
        assert.ok(headerMetaSlot.querySelector(".doc-aliases-line")?.textContent.includes("Alkara, Rat von"));
        assert.equal(headerMetaSlot.querySelector(".alias-chip-remove"), null);

        // Switch back to Edit mode and remove the alias -> removeEntityField removes `aliases`.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const removeAliasBtn = headerMetaSlot.querySelector(".alias-chip-remove");
        assert.ok(removeAliasBtn, "Edit mode must render remove button on alias chip");
        removeAliasBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(transport.calls.removeEntityField.length, 1);
        assert.equal(transport.calls.removeEntityField[0].field, "aliases");
        assert.deepEqual(getEntityAliases((await transport.getEntity(WELCOME_ENTITY_ID)).file.entity.fields), []);

        // 3. Non-UI CoreEvent (`source: "mcp"`) updates aliases on another entity and hydrates Quick Switcher immediately.
        const coreBefore = await transport.getEntity(CORE_DESIGN_ENTITY_ID);
        await transport.setEntityField({
            entityId: CORE_DESIGN_ENTITY_ID,
            expectedRevision: coreBefore.revision,
            field: "aliases",
            value: [{ kind: "quoted", value: "Space Marines" }],
        });
        const coreAfter = await transport.getEntity(CORE_DESIGN_ENTITY_ID);
        for (const handler of eventSubscribers) {
            handler({
                event: {
                    blockCount: coreAfter.file.entity.blocks.length,
                    entityDirective: "document",
                    entityId: CORE_DESIGN_ENTITY_ID,
                    modified: coreAfter.file.entity.modified,
                    relativePath: coreAfter.relativePath,
                    revision: coreAfter.revision || computeFakeRevision(coreAfter.rawNom),
                    title: coreAfter.title,
                    type: "entity_updated",
                },
                seq: 1,
                source: "mcp",
                vaultEpoch: 1,
            });
        }
        await waitMs(90);
        await flushMicrotasks();

        documentObject.dispatchEvent({ ctrlKey: true, key: "o", type: "keydown" });
        const mcpSwitcherInput = documentObject.getElementById("quick-switcher-input");
        mcpSwitcherInput.value = "Space Marines";
        mcpSwitcherInput.dispatchEvent({ type: "input" });
        const mcpItems = documentObject.querySelectorAll(".quick-switcher-item");
        assert.equal(
            mcpItems.length,
            1,
            "Quick Switcher must find MCP-updated alias after non-UI core:entity:updated hydration"
        );
        assert.ok(mcpItems[0].textContent.includes("Core architecture"));
        documentObject.getElementById("quick-switcher-close").dispatchEvent({ type: "click" });

        // 4. Template entity does NOT show + Add alias UI (documents only).
        expandFileTreeFolder(documentObject, "templates");
        const templateTreeBtn = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.entityId === TASK_TEMPLATE_ENTITY_ID);
        assert.ok(templateTreeBtn, "Template tree item must exist");
        templateTreeBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            headerMetaSlot.querySelector(".alias-chip-add"),
            null,
            "Template view must not render + Add alias button (documents only)"
        );
    } finally {
        app.dispose();
    }
});

test("scheduleReactiveSync escalates >16 distinct hydrateEntityId bursts to one full catalog resync instead of dropping IDs", async () => {
    let fullResyncCount = 0;
    let getEntityCount = 0;
    const runtime = {
        disposed: false,
        state: {
            entityLookup: new Map(),
            pendingActiveEntityRefresh: false,
            pendingActiveFileRefresh: false,
            pendingActiveLinksRefresh: false,
            pendingFullCatalogResync: false,
            pendingHydrateEntityIds: new Set(),
            reactiveRefreshTimerId: null,
            vaultGeneration: 1,
        },
        transport: {
            async getEntity() {
                getEntityCount += 1;
                return null;
            },
        },
    };
    const controllers = {
        save: {
            async refreshCatalogAndStats() {
                fullResyncCount += 1;
            },
        },
    };

    try {
        for (let index = 1; index <= 17; index += 1) {
            const entityId = `1bUrSt00${String(index).padStart(2, "0")}`;
            runtime.state.entityLookup.set(entityId, { id: entityId });
            scheduleReactiveSync(runtime, controllers, { hydrateEntityId: entityId });
        }
        assert.equal(runtime.state.pendingFullCatalogResync, true);
        assert.equal(runtime.state.pendingHydrateEntityIds.size, 0);

        await waitMs(80);
        await flushMicrotasks();
        assert.equal(fullResyncCount, 1, "burst >16 entities must coalesce into one full catalog resync");
        assert.equal(getEntityCount, 0, "escalated burst must not issue redundant per-entity getEntity calls");
    } finally {
        clearReactiveRefreshTimer(runtime);
    }
});
