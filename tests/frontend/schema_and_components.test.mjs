// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and component tests for `nom_ast_helpers.js` (`STRAT-DOC-008` template instantiation,
 * Base62 ID allocation, schema scaffolding), `schema_form_view.js` (ruleset-only external plugin
 * entities and `NOM-EXT-001` preservation), and `block_components.js` (all 10 core Web Components).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { registerCoreNomComponents } from "../../plugins/core/app-docs/ui/block_components.js";
import { validateNomStringControl } from "../../plugins/core/app-docs/ui/block_ui_helpers.js";
import { resolveContextMenuItems } from "../../plugins/core/app-docs/ui/context_menu_items.js";
import { mountDisplayBlockCard } from "../../plugins/core/app-docs/ui/display_block_frame.js";
import { validateDraftNomFile } from "../../plugins/core/app-docs/ui/editor_model.js";
import { renderInlineFragment, resolveLinkDisplayText } from "../../plugins/core/app-docs/ui/inline.js";
import { startInlineEdit } from "../../plugins/core/app-docs/ui/inline_edit_session.js";
import { formatListBlockDisplayText } from "../../plugins/core/app-docs/ui/list_block_component.js";
import {
    allocateBase62BlockId,
    defaultArgTokenForSlot,
    formatNamespacedDirectiveLabel,
    getBlockField,
    getBlockFieldBool,
    getBlockFieldInt,
    getBlockFieldString,
    getDirectFieldString,
    getEntityTags,
    instantiateTemplateRequest,
    isValidBlockId,
    isValidDirectiveName,
    scaffoldBlockFromRule,
    scaffoldEntityRequest,
} from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import {
    renderGenericBlockView,
    renderGenericEntityView,
} from "../../plugins/core/app-docs/ui/schema_form_view.js";
import {
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createDefaultActiveSchema,
    makeBlock,
} from "./helpers/app_base_harness.mjs";
import { MockElement, createMockDocument } from "./helpers/mock_dom.mjs";

function makeExternalBoardSchema() {
    return {
        blockRules: [
            {
                anyField: {
                    description: "Arbitrary metadata key",
                    fixedArgs: [
                        {
                            defaultValue: null,
                            description: null,
                            enumValues: [],
                            floatRange: null,
                            intRange: null,
                            kind: "fixed",
                            lengthRange: null,
                            maxArgs: null,
                            minArgs: null,
                            optional: false,
                            position: 1,
                            primitiveType: "string",
                        },
                    ],
                    maxOccurrences: 16,
                    minOccurrences: 0,
                    restArg: null,
                    uniqueKeys: true,
                },
                appliesTo: { directives: ["acme::board"], kind: "explicit" },
                description: "Kanban lane block",
                directive: "lane",
                fields: [
                    {
                        description: "Lane title",
                        fixedArgs: [
                            {
                                defaultValue: { type: "string", value: "To do" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "name",
                        restArg: null,
                    },
                    {
                        description: "WIP limit",
                        fixedArgs: [
                            {
                                defaultValue: { type: "int", value: 3 },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: { max: 50, min: 1 },
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "int",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "wip_limit",
                        restArg: null,
                    },
                    {
                        description: "Lane priority",
                        fixedArgs: [
                            {
                                defaultValue: { type: "enum", value: "normal" },
                                description: null,
                                enumValues: ["low", "normal", "high"],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "enum",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "priority",
                        restArg: null,
                    },
                    {
                        description: "Archived flag",
                        fixedArgs: [
                            {
                                defaultValue: { type: "bool", value: false },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "bool",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "archived",
                        restArg: null,
                    },
                ],
                maxStmts: 64,
                namespace: "acme",
                origin: "external",
                ruleId: "lAnE01",
                rulesetId: "aCmErUlE01",
                subBlockRefs: ["card"],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
        ],
        entityRules: [
            {
                allowBlocks: [],
                anyField: null,
                blocksMode: "open",
                description: "External ruleset-only kanban board",
                directive: "acme::board",
                fields: [
                    {
                        description: "Board due date",
                        fixedArgs: [
                            {
                                defaultValue: { type: "date", value: "2026-12-31" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "date",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "due_date",
                        restArg: null,
                    },
                    {
                        description: "Owner reference",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "entity_id",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "owner",
                        restArg: null,
                    },
                ],
                maxBlocks: 64,
                maxStmts: 128,
                namespace: "acme",
                origin: "external",
                ruleId: "bOaRd1",
                rulesetId: "aCmErUlE01",
                unknownBlocks: "preserve",
                unknownFields: "preserve",
            },
        ],
        subBlockRules: [
            {
                anyField: null,
                description: "Card nested inside a lane",
                directive: "card",
                fields: [
                    {
                        description: "Card title",
                        fixedArgs: [
                            {
                                defaultValue: { type: "string", value: "Task card" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "summary",
                        restArg: null,
                    },
                ],
                isPluginPrivate: false,
                maxStmts: 16,
                namespace: "acme",
                origin: "external",
                parents: { directives: ["lane"], kind: "explicit" },
                ruleId: "cArD01",
                rulesetId: "aCmErUlE01",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
        ],
    };
}

test("nom_ast_helpers scaffolds entities from ActiveSchema, avoids tombstones, and instantiates templates per STRAT-DOC-008", () => {
    const schema = createDefaultActiveSchema();

    const docRequest = scaffoldEntityRequest(schema, "document", "Release Notes", "projects/Release Notes.nom");
    assert.equal(docRequest.directive, "document");
    assert.equal(docRequest.title, "Release Notes");
    assert.equal(docRequest.relativePath, "projects/Release Notes.nom");
    assert.equal(getDirectFieldString(docRequest.fields, "doc_spec", ""), "0.1.0");
    assert.deepEqual(docRequest.blocks, []);

    const templateRequest = scaffoldEntityRequest(schema, "template", "Meeting Template");
    assert.equal(templateRequest.directive, "template");
    assert.equal(getDirectFieldString(templateRequest.fields, "template_spec", ""), "0.1.0");

    // allocateBase62BlockId avoids live block IDs, nested IDs, deleted tombstones, and extra reserved IDs.
    const sampleFile = {
        deleted: [{ blockId: "dEl001", deletedAt: "2026-12-06T00:00:00Z" }],
        entity: {
            blocks: [
                {
                    children: [
                        {
                            children: [],
                            directive: "card",
                            id: "nEsT01",
                            kind: "sub_block",
                            modified: null,
                        },
                    ],
                    directive: "lane",
                    id: "lIvE01",
                    modified: null,
                },
            ],
            directive: "acme::board",
            fields: [],
            id: "1bOaRdId01",
        },
        nomVersion: "1.0.0",
    };
    const reserved = new Set(["rEs001"]);
    const freshId = allocateBase62BlockId(sampleFile, reserved);
    assert.equal(isValidBlockId(freshId), true);
    assert.equal(freshId !== "dEl001" && freshId !== "lIvE01" && freshId !== "nEsT01" && freshId !== "rEs001", true);

    // STRAT-DOC-008 client-side template instantiation allocates fresh block IDs, sets template provenance,
    // preserves starter tags, and strips template-only metadata (template_spec, target_entity, description).
    const templateDetail = {
        backlinks: [],
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("properties", "tPr1", [
                        { arguments: [{ kind: "quoted", value: "open" }], name: "status" },
                    ]),
                    makeBlock("text", "tTx1", [
                        { arguments: [{ kind: "quoted", value: "Starter paragraph" }], name: "body" },
                    ]),
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "Reusable template summary" }], name: "description" },
                    { arguments: [{ kind: "quoted", value: "task" }, { kind: "quoted", value: "sprint" }], name: "tags" },
                ],
                id: TASK_TEMPLATE_ENTITY_ID,
                modified: "2026-12-06T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: "",
        relativePath: "templates/Structured task.nom",
        rulesetErrors: [],
        stats: { blockCount: 2, brokenLinkCount: 0, entityCount: 1, entityCountsByDirective: { template: 1 }, linkCount: 0 },
        title: "Structured task",
        validation: { diagnostics: [], entityStatus: { kind: "matched", ruleId: "tPl1", rulesetId: "dOcRulE001" }, hasErrors: false, isConformant: true, truncated: false },
    };

    const instantiated = instantiateTemplateRequest(
        templateDetail,
        schema,
        "Sprint 12 Task",
        "tasks/Sprint 12 Task.nom"
    );
    assert.equal(instantiated.directive, "document");
    assert.equal(instantiated.title, "Sprint 12 Task");
    assert.equal(instantiated.relativePath, "tasks/Sprint 12 Task.nom");
    assert.equal(getDirectFieldString(instantiated.fields, "doc_spec", ""), "0.1.0");
    assert.equal(getDirectFieldString(instantiated.fields, "template", ""), TASK_TEMPLATE_ENTITY_ID);
    assert.deepEqual(getEntityTags(instantiated.fields), ["task", "sprint"]);
    assert.equal(getDirectFieldString(instantiated.fields, "template_spec", ""), "");
    assert.equal(getDirectFieldString(instantiated.fields, "target_entity", ""), "");
    assert.equal(getDirectFieldString(instantiated.fields, "description", ""), "");
    assert.equal(instantiated.blocks.length, 2);
    assert.notEqual(instantiated.blocks[0].id, "tPr1");
    assert.notEqual(instantiated.blocks[1].id, "tTx1");
    assert.notEqual(instantiated.blocks[0].id, instantiated.blocks[1].id);
    assert.equal(getBlockFieldString(instantiated.blocks[1], "body", ""), "Starter paragraph");
});

test("schema_form_view renders and edits external ruleset-only entities, typed fields, nested sub-blocks, diagnostics, and preserves NOM-EXT-001 extra fields", () => {
    const documentObject = createMockDocument();
    const externalSchema = makeExternalBoardSchema();
    const boardRule = externalSchema.entityRules[0];
    const laneRule = externalSchema.blockRules[0];
    const laneBlock = scaffoldBlockFromRule(laneRule, "lAn1", "lane");
    laneBlock.children.push(
        { arguments: [{ kind: "bare", value: "5" }], kind: "field", name: "wip_limit" },
        { arguments: [{ kind: "bare", value: "high" }], kind: "field", name: "priority" },
        { arguments: [{ kind: "bare", value: "false" }], kind: "field", name: "archived" },
        { arguments: [{ kind: "quoted", value: "keep-me" }], kind: "field", name: "unknown_future_prop" },
        {
            children: [
                { arguments: [{ kind: "quoted", value: "Implement feature" }], kind: "field", name: "summary" },
            ],
            directive: "card",
            id: "cRd1",
            kind: "sub_block",
            modified: null,
        }
    );

    const boardFile = {
        deleted: [],
        entity: {
            blocks: [laneBlock],
            directive: "acme::board",
            fields: [
                { arguments: [{ kind: "bare", value: "2026-12-31" }], name: "due_date" },
                { arguments: [{ kind: "bare", value: WELCOME_ENTITY_ID }], name: "owner" },
                { arguments: [{ kind: "quoted", value: "preserved-ext-value" }], name: "future_ext_field" },
            ],
            id: "2bOaRdEx01",
            modified: "2026-12-06T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    const mountedBlockSlots = [];
    const entityContainer = documentObject.createElement("div");
    renderGenericEntityView(entityContainer, {
        activeSchema: externalSchema,
        detail: null,
        diagnostics: [],
        entityLookup: new Map([
            [WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, titlePlain: "Welcome to Stratomicon" }],
        ]),
        entityRule: boardRule,
        file: boardFile,
        mountBlock(slot, block, index) {
            mountedBlockSlots.push({ block, index, slot });
            return Promise.resolve(null);
        },
        readOnly: true,
    });

    assert.equal(mountedBlockSlots.length, 1);
    assert.ok(entityContainer.textContent.includes("2026-12-31"));
    assert.ok(entityContainer.textContent.includes("Welcome to Stratomicon"));
    assert.ok(entityContainer.textContent.includes("preserved-ext-value"));

    // Render lane block in inline Edit mode with Layer 2 diagnostic and verify typed controls + extra-field preservation.
    let dirtyCount = 0;
    const blockContainer = documentObject.createElement("div");
    renderGenericBlockView(blockContainer, {
        activeSchema: externalSchema,
        block: laneBlock,
        blockRule: laneRule,
        diagnostics: [
            {
                code: "ruleset_int_range",
                message: "wip_limit exceeds recommended threshold.",
                nodeAddress: "2bOaRdEx01:lAn1",
                severity: "warning",
            },
        ],
        file: boardFile,
        isEditing: true,
        onDirtyChange() {
            dirtyCount += 1;
        },
        readOnly: false,
    });

    assert.ok(blockContainer.querySelector(".schema-diagnostic-warning"));
    assert.ok(blockContainer.textContent.includes("wip_limit exceeds recommended threshold."));
    const allInputs = blockContainer.querySelectorAll("input");
    assert.ok(allInputs.some((input) => input.value === "unknown_future_prop"));
    assert.ok(allInputs.some((input) => input.value === "Implement feature"));

    const selectControl = blockContainer.querySelector("select");
    assert.ok(selectControl, "Enum field must render <select> control");
    selectControl.value = "low";
    selectControl.dispatchEvent({ type: "change" });
    assert.equal(getBlockFieldString(laneBlock, "priority", ""), "low");

    const checkboxControl = blockContainer.querySelector('input[type="checkbox"]');
    assert.ok(checkboxControl, "Bool field must render checkbox control");
    checkboxControl.checked = true;
    checkboxControl.dispatchEvent({ type: "change" });
    assert.equal(getBlockFieldBool(laneBlock, "archived", false), true);
    assert.ok(dirtyCount >= 2);
    assert.equal(
        getBlockFieldString(laneBlock, "unknown_future_prop", ""),
        "keep-me",
        "Unrecognized extra fields must survive typed edits losslessly (NOM-EXT-001)"
    );
});

test("block_components registers all 10 STRAT-PLUGIN 0.4.0 core Web Components with NOM-EXT-001 and template instantiation", () => {
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    registerCoreNomComponents(globalObject);

    const expectedTags = [
        "stratomicon-document-view",
        "stratomicon-template-view",
        "stratomicon-text-block",
        "stratomicon-heading-block",
        "stratomicon-properties-block",
        "stratomicon-callout-block",
        "stratomicon-code-block",
        "stratomicon-list-block",
        "stratomicon-divider-block",
    ];
    for (const tagName of expectedTags) {
        assert.ok(
            documentObject.customElements.get(tagName),
            `Core component ${tagName} must be registered`
        );
    }
    assert.equal(
        documentObject.customElements.get("stratomicon-checklist-block"),
        undefined,
        "Removed legacy stratomicon-checklist-block must not be registered"
    );

    // 1. <stratomicon-document-view> renders provenance link, tags, and NOM-EXT-001 additional fields.
    const docEl = documentObject.createElement("stratomicon-document-view");
    let navigatedTarget = null;
    docEl.setPluginContext({
        nom: {
            entityLookup: new Map([
                [TASK_TEMPLATE_ENTITY_ID, { id: TASK_TEMPLATE_ENTITY_ID, titlePlain: "Structured task" }],
            ]),
            file: {
                deleted: [],
                entity: {
                    blocks: [],
                    directive: "document",
                    fields: [
                        { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                        { arguments: [{ kind: "bare", value: TASK_TEMPLATE_ENTITY_ID }], name: "template" },
                        { arguments: [{ kind: "quoted", value: "core" }], name: "tags" },
                        { arguments: [{ kind: "quoted", value: "custom-ext-meta" }], name: "external_meta" },
                    ],
                    id: WELCOME_ENTITY_ID,
                },
                nomVersion: "1.0.0",
            },
            onNavigateEntity(targetId) {
                navigatedTarget = targetId;
            },
            readOnly: true,
        },
    });
    assert.ok(docEl.textContent.includes("Structured task"));
    assert.ok(docEl.textContent.includes("#core"));
    assert.ok(docEl.textContent.includes("Additional fields"));
    assert.ok(docEl.textContent.includes("custom-ext-meta"));
    docEl.querySelector(".doc-provenance-line").querySelector(".nom-link").dispatchEvent({ type: "click" });
    assert.equal(navigatedTarget, TASK_TEMPLATE_ENTITY_ID);

    // 2. <stratomicon-template-view> exposes Target badge, description, and Create document from template trigger.
    const tplEl = documentObject.createElement("stratomicon-template-view");
    let createdFromTemplate = null;
    const tplDetail = {
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "Weekly review template" }], name: "description" },
                ],
                id: TASK_TEMPLATE_ENTITY_ID,
            },
            nomVersion: "1.0.0",
        },
        relativePath: "templates/Weekly review.nom",
        title: "Weekly review",
    };
    tplEl.setPluginContext({
        nom: {
            detail: tplDetail,
            file: tplDetail.file,
            onCreateFromTemplate(detail) {
                createdFromTemplate = detail;
            },
            readOnly: true,
        },
    });
    assert.ok(tplEl.textContent.includes("Target: document"));
    assert.ok(tplEl.textContent.includes("Weekly review template"));
    const instantiateBtn = tplEl
        .querySelectorAll("button")
        .find((button) => button.textContent.includes("Create"));
    assert.ok(instantiateBtn, "Template view must expose instantiation button");
    instantiateBtn.dispatchEvent({ type: "click" });
    assert.equal(createdFromTemplate, tplDetail);

    // 3. <stratomicon-heading-block> renders H1..H3 numbering and leaves H4 unnumbered.
    const headingEl = documentObject.createElement("stratomicon-heading-block");
    const h2Block = makeBlock("heading", "h2Id", [
        { arguments: [{ kind: "bare", value: "2" }], name: "level" },
        { arguments: [{ kind: "quoted", value: "Architecture" }], name: "text" },
        { arguments: [{ kind: "bare", value: "true" }], name: "numbered" },
    ]);
    headingEl.setPluginContext({
        nom: {
            block: h2Block,
            headingNumberLabel: "1.2",
            isEditing: false,
            readOnly: true,
        },
    });
    assert.equal(headingEl.querySelector("h2")?.querySelector(".heading-block-number")?.textContent, "1.2");

    // 4. <stratomicon-callout-block> updates tone while preserving unrecognized fields.
    const calloutEl = documentObject.createElement("stratomicon-callout-block");
    const calloutBlock = makeBlock("callout", "cAl1", [
        { arguments: [{ kind: "bare", value: "info" }], name: "tone" },
        { arguments: [{ kind: "quoted", value: "Note body" }], name: "body" },
        { arguments: [{ kind: "quoted", value: "preserve-me" }], name: "ext_extra" },
    ]);
    calloutEl.setPluginContext({
        nom: {
            block: calloutBlock,
            isEditing: true,
            onDirtyChange() {},
            readOnly: false,
        },
    });
    const toneSelect = calloutEl.querySelector("select");
    toneSelect.value = "warn";
    toneSelect.dispatchEvent({ type: "change" });
    assert.equal(getBlockFieldString(calloutBlock, "tone", ""), "warn");
    assert.equal(getBlockFieldString(calloutBlock, "ext_extra", ""), "preserve-me");

    // 5. <stratomicon-text-block>, <stratomicon-properties-block>, <stratomicon-list-block> mount cleanly.
    const textEl = documentObject.createElement("stratomicon-text-block");
    textEl.setPluginContext({
        nom: {
            block: makeBlock("text", "tXt1", [
                { arguments: [{ kind: "quoted", value: "Hello **world**" }], name: "body" },
            ]),
            isEditing: false,
            readOnly: true,
        },
    });
    assert.equal(textEl.querySelector("strong")?.textContent, "world");

    const propsEl = documentObject.createElement("stratomicon-properties-block");
    propsEl.setPluginContext({
        nom: {
            block: makeBlock("properties", "pRp1", [
                { arguments: [{ kind: "quoted", value: "active" }], name: "status" },
            ]),
            isEditing: false,
            readOnly: true,
        },
    });
    assert.ok(propsEl.textContent.includes("status") && propsEl.textContent.includes("active"));

    const listEl = documentObject.createElement("stratomicon-list-block");
    let mutatedList = null;
    listEl.setPluginContext({
        nom: {
            block: makeBlock("list", "lSt1", [
                {
                    arguments: [
                        { kind: "bare", value: "0" },
                        { kind: "bare", value: "unchecked" },
                        { kind: "quoted", value: "Verify tests" },
                    ],
                    name: "item",
                },
            ]),
            isEditing: false,
            onMutateBlock(nextBlock) {
                mutatedList = nextBlock;
            },
            readOnly: true,
        },
    });
    listEl.querySelector('input[type="checkbox"]').dispatchEvent({ type: "change" });
    assert.ok(mutatedList);
    assert.equal(mutatedList.children[0].arguments[1].value, "checked");
    assert.equal(getBlockFieldInt(h2Block, "level", 0), 2);
});

test("<stratomicon-code-block> renders optional language, verbatim XSS-safe body, copy button feedback, and inline editor", async () => {
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    registerCoreNomComponents(globalObject);

    // 1. Resting code block with language renders language label, verbatim code, and Copy button.
    const codeEl = documentObject.createElement("stratomicon-code-block");
    documentObject.body.appendChild(codeEl);
    const copiedEntries = [];
    let startEditHint = null;
    const rawSnippet = "const x = \"**bold** `inline` [[4wElC0mE1a]] <script>alert(1)</script>\";\nconsole.log(x);";
    const blockWithLang = makeBlock("code", "cOd1", [
        { arguments: [{ kind: "quoted", value: "C++" }], name: "language" },
        { arguments: [{ kind: "quoted", value: rawSnippet }], name: "body" },
        { arguments: [{ kind: "quoted", value: "keep-ext" }], name: "ext_extra" },
    ]);
    codeEl.setPluginContext({
        nom: {
            block: blockWithLang,
            createIcon(iconName) {
                const icon = documentObject.createElement("span");
                icon.setAttribute("data-icon", iconName);
                return icon;
            },
            isEditing: false,
            async onCopyText(text, label) {
                copiedEntries.push({ label, text });
                return true;
            },
            onStartEdit(hint) {
                startEditHint = hint;
            },
            readOnly: false,
        },
    });

    const languageBadge = codeEl.querySelector(".code-block-language");
    assert.equal(languageBadge?.textContent, "C++");
    const preNode = codeEl.querySelector(".code-block-pre");
    assert.equal(preNode?.tagName, "PRE");
    const codeNode = preNode?.querySelector(".code-block-content");
    assert.equal(codeNode?.tagName, "CODE");
    assert.equal(codeNode?.textContent, rawSnippet);
    assert.equal(codeEl.querySelector("strong"), null, "Code block must not parse bold inline syntax");
    assert.equal(codeEl.querySelector(".nom-link"), null, "Code block must not parse interlinks");
    assert.equal(codeEl.querySelector("script"), null, "Code block must render tags verbatim via textContent");

    const copyButton = codeEl.querySelector(".code-block-copy-btn");
    assert.ok(copyButton, "Code block must expose Copy button");
    assert.equal(copyButton.disabled, false);
    assert.equal(copyButton.querySelector('[data-icon="copy"]') !== null, true);

    // Clicking Copy stops propagation (does not trigger inline edit) and updates to Copied feedback.
    let cardClicked = false;
    codeEl.addEventListener("click", () => {
        cardClicked = true;
    });
    let mouseDownPrevented = false;
    copyButton.dispatchEvent({
        preventDefault() {
            mouseDownPrevented = true;
        },
        type: "mousedown",
    });
    assert.equal(mouseDownPrevented, true, "Copy button mousedown must prevent focus loss on other editors");
    copyButton.dispatchEvent({ type: "click" });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(copiedEntries, [{ label: "code", text: rawSnippet }]);
    assert.equal(cardClicked, false, "Copy button must not bubble click into block card edit trigger");
    assert.equal(startEditHint, null, "Copy button must not start inline edit");
    assert.ok(copyButton.textContent.includes("Copied"));
    assert.equal(copyButton.querySelector('[data-icon="check"]') !== null, true);

    // Drag-selecting text inside resting code block suppresses click-to-edit.
    documentObject.getSelection = () => ({ toString: () => "const x" });
    preNode.dispatchEvent({ type: "click" });
    assert.equal(startEditHint, null, "Non-empty selection must suppress resting code edit trigger");
    documentObject.getSelection = () => ({ toString: () => "" });

    // Clicking language label in Edit resting mode opens inline edit focused on language.
    languageBadge.dispatchEvent({ type: "click" });
    assert.deepEqual(startEditHint, { field: "language" });

    // 2. Resting code block without language omits .code-block-language and disables Copy when body is empty.
    codeEl.updateNomContext({
        block: makeBlock("code", "cOd2", [
            { arguments: [{ kind: "quoted", value: "" }], name: "body" },
        ]),
        isEditing: false,
        readOnly: true,
    });
    assert.equal(codeEl.querySelector(".code-block-language"), null);
    assert.equal(codeEl.querySelector(".code-block-copy-btn")?.disabled, true);
    assert.ok(codeEl.textContent.includes("Empty code block"));

    // 3. Edit mode updates language (omitting blank), updates body, omits inline formatting/autocomplete,
    // and preserves unrecognized NOM-EXT-001 fields.
    let registeredInlineField = false;
    let registeredFormatHandler = false;
    let committed = false;
    let canceled = false;
    codeEl.updateNomContext({
        block: blockWithLang,
        focusHint: { field: "language" },
        isEditing: true,
        onCancelInline() {
            canceled = true;
        },
        onCommitInline() {
            committed = true;
        },
        onDirtyChange() {},
        onRegisterFormatHandler() {
            registeredFormatHandler = true;
        },
        readOnly: false,
        registerInlineField() {
            registeredInlineField = true;
        },
    });
    assert.equal(registeredInlineField, false, "Code block must not register [[ autocomplete");
    assert.equal(registeredFormatHandler, false, "Code block must not register inline formatting toolbar");
    const langInput = codeEl.querySelector(".code-language-input");
    const bodyArea = codeEl.querySelector(".code-body-area");
    assert.ok(langInput && bodyArea);
    assert.equal(langInput.value, "C++");

    langInput.value = "   ";
    langInput.dispatchEvent({ type: "input" });
    assert.equal(
        blockWithLang.children.some((member) => member.kind === "field" && member.name === "language"),
        false,
        "Blank language input must omit optional language field"
    );

    langInput.value = "  rust  ";
    langInput.dispatchEvent({ type: "input" });
    assert.equal(getBlockFieldString(blockWithLang, "language", ""), "rust");

    // 64 multi-byte non-BMP Unicode scalars pass; 65 scalars or forbidden ANSI/BOM mark .input-invalid.
    langInput.value = "🚀".repeat(64);
    langInput.dispatchEvent({ type: "input" });
    assert.equal(langInput.classList.contains("input-invalid"), false);
    langInput.value = "🚀".repeat(65);
    langInput.dispatchEvent({ type: "input" });
    assert.equal(langInput.classList.contains("input-invalid"), true);
    assert.equal(langInput.getAttribute("aria-invalid"), "true");
    langInput.value = "rust";
    langInput.dispatchEvent({ type: "input" });
    assert.equal(langInput.classList.contains("input-invalid"), false);

    bodyArea.value = "ansi\u001b[31mred";
    bodyArea.dispatchEvent({ type: "input" });
    assert.equal(bodyArea.classList.contains("input-invalid"), true);

    bodyArea.value = "fn main() {}\n";
    bodyArea.dispatchEvent({ type: "input" });
    assert.equal(bodyArea.classList.contains("input-invalid"), false);
    assert.equal(getBlockFieldString(blockWithLang, "body", ""), "fn main() {}\n");
    assert.equal(getBlockFieldString(blockWithLang, "ext_extra", ""), "keep-ext");

    bodyArea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
    assert.equal(committed, true);
    bodyArea.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(canceled, true);

    // 4. Template instantiation (STRAT-DOC-008) clones code blocks losslessly with fresh IDs.
    const schema = createDefaultActiveSchema();
    const codeTemplateFile = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("code", "tpl-code", [
                    { arguments: [{ kind: "quoted", value: "bash" }], name: "language" },
                    { arguments: [{ kind: "quoted", value: "set -euo pipefail\necho hi" }], name: "body" },
                    { arguments: [{ kind: "quoted", value: "keep-tpl-ext" }], name: "ext_note" },
                ]),
            ],
            directive: "template",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
            ],
            id: TASK_TEMPLATE_ENTITY_ID,
        },
        nomVersion: "1.0.0",
    };
    const fromTemplate = instantiateTemplateRequest(
        { file: codeTemplateFile },
        schema,
        "Script guide"
    );
    assert.equal(fromTemplate.blocks.length, 1);
    assert.equal(fromTemplate.blocks[0].directive, "code");
    assert.ok(isValidBlockId(fromTemplate.blocks[0].id));
    assert.notEqual(fromTemplate.blocks[0].id, "tpl-code");
    assert.equal(getBlockFieldString(fromTemplate.blocks[0], "language", ""), "bash");
    assert.equal(getBlockFieldString(fromTemplate.blocks[0], "body", ""), "set -euo pipefail\necho hi");
    assert.equal(getBlockFieldString(fromTemplate.blocks[0], "ext_note", ""), "keep-tpl-ext");

    // Disconnecting clears pending feedback timers cleanly without throwing.
    codeEl.disconnectedCallback();
});

test("validateNomStringControl and validateDraftNomFile enforce exact 64 KiB serialized bytes, surrogates, and controls", () => {
    // Exact 65,536-byte serialized QuotedString boundary (2 surrounding quote bytes + 65,534 payload bytes).
    assert.equal(validateNomStringControl("a".repeat(65_534)).ok, true);
    assert.equal(validateNomStringControl("a".repeat(65_535)).ok, false);

    // Escape expansion (\, ", \n, \r, \t each take 2 serialized bytes).
    assert.equal(validateNomStringControl("\\".repeat(32_767)).ok, true);
    assert.equal(validateNomStringControl("\\".repeat(32_768)).ok, false);
    assert.equal(validateNomStringControl("tab\tcr\r\nquote\"slash\\").ok, true);

    // Multi-byte UTF-8 (2-byte, 3-byte, and 4-byte surrogate pairs) counted accurately without allocation.
    assert.equal(validateNomStringControl("é".repeat(32_767)).ok, true);
    assert.equal(validateNomStringControl("é".repeat(32_768)).ok, false);
    assert.equal(validateNomStringControl("🚀".repeat(16_383)).ok, true);
    assert.equal(validateNomStringControl("🚀".repeat(16_384)).ok, false);

    // Unpaired UTF-16 surrogates, C0/C1 controls, BOM, and BiDi overrides are rejected.
    for (const bad of ["\u0000", "\u001b[31m", "\u007f", "\u009b", "\u202e", "\u2066", "\ufeff", "\uD800", "\uDC00"]) {
        assert.equal(validateNomStringControl(bad).ok, false, `Expected scalar ${JSON.stringify(bad)} to fail`);
    }

    // Layer 1 draft validator rejects forbidden or oversized QuotedString arguments across fields.
    const invalidDraft = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("code", "cOdV", [
                    { arguments: [{ kind: "quoted", value: "bad\u001b[31m" }], name: "body" },
                ]),
            ],
            directive: "document",
            fields: [],
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-06T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };
    const draftResult = validateDraftNomFile(invalidDraft);
    assert.equal(draftResult.valid, false);
    assert.ok(
        draftResult.errors.some((entry) => entry.blockId === "cOdV" && entry.field === "body"),
        "validateDraftNomFile must flag forbidden NOM scalars in QuotedString fields"
    );
});

test("<stratomicon-code-block> guards async copy races, whitespace-only bodies, IME keys, and invalid autosave suppression", async () => {
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    registerCoreNomComponents(globalObject);

    const codeEl = documentObject.createElement("stratomicon-code-block");
    documentObject.body.appendChild(codeEl);

    // 1. Whitespace-only body keeps Copy enabled and Display <pre> exposes tabIndex=0 for horizontal scroll.
    let resolveDeferredCopy = null;
    const whitespaceBlock = makeBlock("code", "cOdW", [
        { arguments: [{ kind: "quoted", value: "   \t\n" }], name: "body" },
    ]);
    codeEl.setPluginContext({
        nom: {
            block: whitespaceBlock,
            isEditing: false,
            onCopyText() {
                return new Promise((resolve) => {
                    resolveDeferredCopy = resolve;
                });
            },
            readOnly: true,
        },
    });
    const displayPre = codeEl.querySelector(".code-block-pre");
    assert.equal(displayPre?.tabIndex, 0, "Display-mode code <pre> must be keyboard-focusable for scrolling");
    const firstCopyButton = codeEl.querySelector(".code-block-copy-btn");
    assert.equal(firstCopyButton?.disabled, false, "Whitespace-only code body must remain copyable");

    // Trigger async copy and disconnect BEFORE copy resolves -> stale callback must not mutate button.
    firstCopyButton.dispatchEvent({ type: "click" });
    codeEl.disconnectedCallback();
    resolveDeferredCopy(true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
        firstCopyButton.textContent.includes("Copied"),
        false,
        "Disconnected code block must not flip Copy button after async copy resolves"
    );

    // 2. Async copy resolving after updateNomContext() (new generation) must not mutate stale button.
    let resolveGenerationCopy = null;
    codeEl.setPluginContext({
        nom: {
            block: whitespaceBlock,
            isEditing: false,
            onCopyText() {
                return new Promise((resolve) => {
                    resolveGenerationCopy = resolve;
                });
            },
            readOnly: false,
        },
    });
    const staleButton = codeEl.querySelector(".code-block-copy-btn");
    staleButton.dispatchEvent({ type: "click" });
    codeEl.updateNomContext({
        block: makeBlock("code", "cOdW", [
            { arguments: [{ kind: "quoted", value: "updated();" }], name: "body" },
        ]),
        isEditing: false,
        onCopyText: async () => false,
        readOnly: false,
    });
    resolveGenerationCopy(true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(staleButton.textContent.includes("Copied"), false);

    // 3. Failed clipboard write keeps Copy label instead of showing Copied.
    const failingCopyButton = codeEl.querySelector(".code-block-copy-btn");
    failingCopyButton.dispatchEvent({ type: "click" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(failingCopyButton.textContent.includes("Copied"), false);

    // 4. Edit mode exposes visible error captions via aria-describedby, suppresses dirty autosave on invalid input,
    // disables mobile autocorrect/wrap, and ignores IME composing Escape / Ctrl+Enter keystrokes.
    let dirtyCalls = 0;
    let cancelCalls = 0;
    let commitCalls = 0;
    const editableBlock = makeBlock("code", "cOdE", [
        { arguments: [{ kind: "quoted", value: "ts" }], name: "language" },
        { arguments: [{ kind: "quoted", value: "const n = 1;" }], name: "body" },
    ]);
    codeEl.updateNomContext({
        block: editableBlock,
        isEditing: true,
        onCancelInline() {
            cancelCalls += 1;
        },
        onCommitInline() {
            commitCalls += 1;
        },
        onDirtyChange() {
            dirtyCalls += 1;
        },
        readOnly: false,
    });

    const langInput = codeEl.querySelector(".code-language-input");
    const bodyArea = codeEl.querySelector(".code-body-area");
    assert.equal(langInput.getAttribute("autocapitalize"), "off");
    assert.equal(langInput.getAttribute("autocorrect"), "off");
    assert.equal(langInput.getAttribute("autocomplete"), "off");
    assert.equal(bodyArea.getAttribute("wrap"), "off");
    assert.equal(bodyArea.getAttribute("autocapitalize"), "off");

    // Invalid language suppresses onDirtyChange and shows live error caption linked via aria-describedby.
    langInput.value = "🚀".repeat(65);
    langInput.dispatchEvent({ type: "input" });
    assert.equal(dirtyCalls, 0, "Invalid language input must not trigger background autosave");
    const langErrorId = langInput.getAttribute("aria-describedby");
    const langErrorNode = langErrorId ? documentObject.getElementById(langErrorId) : null;
    assert.ok(langErrorNode && langErrorNode.hidden === false && langErrorNode.textContent.includes("64"));

    // Fixing language clears caption and triggers onDirtyChange.
    langInput.value = "rust";
    langInput.dispatchEvent({ type: "input" });
    assert.equal(dirtyCalls, 1);
    assert.equal(langErrorNode.hidden, true);
    assert.equal(langInput.getAttribute("aria-describedby"), null);

    // Invalid body suppresses onDirtyChange and shows visible error caption.
    bodyArea.value = "bad\u001b[31m";
    bodyArea.dispatchEvent({ type: "input" });
    assert.equal(dirtyCalls, 1, "Invalid body input must not trigger background autosave");
    const bodyErrorId = bodyArea.getAttribute("aria-describedby");
    const bodyErrorNode = bodyErrorId ? documentObject.getElementById(bodyErrorId) : null;
    assert.ok(bodyErrorNode && bodyErrorNode.hidden === false && bodyErrorNode.textContent.length > 0);

    // IME composing Escape / Ctrl+Enter must be ignored.
    bodyArea.dispatchEvent({ isComposing: true, key: "Escape", type: "keydown" });
    bodyArea.dispatchEvent({ key: "Escape", keyCode: 229, type: "keydown" });
    bodyArea.dispatchEvent({ ctrlKey: true, isComposing: true, key: "Enter", type: "keydown" });
    langInput.dispatchEvent({ isComposing: true, key: "Enter", type: "keydown" });
    assert.equal(cancelCalls, 0);
    assert.equal(commitCalls, 0);

    codeEl.disconnectedCallback();
});

test("schema_form_view renders distinct unsupported notices for disabled plugins, uninstalled prefixed blocks, and unknown blocks while keeping schema-valid blocks clean", () => {
    const doc = createMockDocument();
    let settingsOpened = 0;

    // 1. Installed but disabled plugin block shows plugin display name, ID, status badge, action button, and lossless fields.
    const disabledHost = doc.createElement("div");
    renderGenericBlockView(disabledHost, {
        block: makeBlock("mermaid_diagram", "mRm1", [
            { arguments: [{ kind: "quoted", value: "flowchart TD\nA --> B" }], name: "body" },
        ]),
        blockRule: null,
        inactiveHandler: {
            handler: { appliesTo: ["*"], directive: "mermaid_diagram", priority: 100, tagName: "stratomicon-mermaid-block" },
            matchedWildcard: true,
            origin: "core",
            pluginId: "mermaid",
            pluginName: "Mermaid diagrams",
            status: "disabled",
        },
        isEditing: false,
        onOpenPluginSettings() {
            settingsOpened += 1;
        },
        readOnly: true,
    });
    const disabledNotice = disabledHost.querySelector(".schema-unsupported-notice");
    assert.ok(disabledNotice, "disabled plugin block must render unsupported notice");
    assert.equal(disabledNotice.getAttribute("data-unsupported-reason"), "disabled");
    assert.ok(disabledNotice.textContent.includes("Plugin disabled"));
    assert.ok(disabledNotice.textContent.includes("Mermaid diagrams"));
    assert.ok(disabledNotice.textContent.includes("mermaid"));
    assert.ok(disabledHost.textContent.includes("flowchart TD"));
    const settingsBtn = disabledNotice.querySelector(".schema-unsupported-action");
    assert.ok(settingsBtn);
    let bubbleStopped = false;
    settingsBtn.dispatchEvent({
        stopPropagation() {
            bubbleStopped = true;
        },
        type: "click",
    });
    assert.equal(bubbleStopped, true, "Open plugin settings button must stop click propagation");
    assert.equal(settingsOpened, 1);

    // 2. Uninstalled plugin with <plugin_id>::<noun> prefix identifies the plugin prefix.
    const prefixedHost = doc.createElement("div");
    renderGenericBlockView(prefixedHost, {
        block: makeBlock("acme::kanban", "kNb1", [
            { arguments: [{ kind: "quoted", value: "Sprint 1" }], name: "title" },
        ]),
        blockRule: null,
        inactiveHandler: null,
        isEditing: false,
        readOnly: true,
    });
    const prefixedNotice = prefixedHost.querySelector(".schema-unsupported-notice");
    assert.ok(prefixedNotice);
    assert.equal(prefixedNotice.getAttribute("data-unsupported-reason"), "missing_plugin");
    assert.ok(prefixedNotice.textContent.includes("Unsupported block"));
    assert.ok(prefixedNotice.textContent.includes('plugin prefix "acme"'));
    assert.ok(prefixedHost.textContent.includes("Sprint 1"));

    // 3. Uninstalled unprefixed block (including snake_case) shows generic unsupported notice without guessing a plugin prefix.
    const unknownHost = doc.createElement("div");
    renderGenericBlockView(unknownHost, {
        block: makeBlock("custom_chart", "cHr1", [
            { arguments: [{ kind: "quoted", value: "data" }], name: "source" },
        ]),
        blockRule: null,
        inactiveHandler: null,
        isEditing: false,
        readOnly: true,
    });
    const unknownNotice = unknownHost.querySelector(".schema-unsupported-notice");
    assert.ok(unknownNotice);
    assert.equal(unknownNotice.getAttribute("data-unsupported-reason"), "unsupported");
    assert.ok(unknownNotice.textContent.includes("Unsupported block"));
    assert.ok(unknownNotice.textContent.includes("custom_chart"));
    assert.equal(unknownNotice.textContent.includes("plugin prefix"), false);

    // 4. Active ruleset-only block (blockRule !== null) renders cleanly without unsupported warning.
    const validHost = doc.createElement("div");
    renderGenericBlockView(validHost, {
        block: makeBlock("acme::note", "nOt1", [
            { arguments: [{ kind: "quoted", value: "Schema-driven content" }], name: "summary" },
        ]),
        blockRule: {
            anyField: null,
            appliesTo: ["*"],
            description: "Acme note",
            directive: "acme::note",
            fields: [],
            id: "blk-acme-note",
            maxStmts: 16,
            namespace: "acme",
            subBlocksMode: "closed",
            unknownFields: "preserve",
        },
        inactiveHandler: null,
        isEditing: false,
        readOnly: true,
    });
    assert.equal(
        validHost.querySelector(".schema-unsupported-notice"),
        null,
        "Active ruleset-only block must not show an unsupported warning"
    );
});

test("context menu suppresses inline prose formatting actions for data-nom-plain-input controls", () => {
    const doc = createMockDocument();
    const textarea = doc.createElement("textarea");
    textarea.setAttribute("data-nom-plain-input", "true");
    textarea.value = "flowchart TD";
    const items = resolveContextMenuItems(textarea, {
        actions: {
            applyInlineFormat() {},
            copyText() {},
        },
        pane: { editMode: true },
        paneId: "left",
        selectedText: "flowchart",
        state: {},
    });
    const labels = items.map((item) => item.label);
    assert.equal(labels.includes("Bold"), false);
    assert.equal(labels.includes("Italic"), false);
    assert.equal(labels.includes("Insert interlink"), false);
    assert.equal(labels.includes("Copy"), true);
    assert.equal(labels.includes("Select all"), true);
});

test("resting list checkboxes support rapid multi-item toggles and revert state when onMutateBlock fails or rejects", async () => {
    const documentObject = createMockDocument();
    registerCoreNomComponents({
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    });

    const listBlock = makeBlock("list", "lStR", [
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "unchecked" },
                { kind: "quoted", value: "First task" },
            ],
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Nested ordered step" },
            ],
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "unchecked" },
                { kind: "quoted", value: "Second task" },
            ],
            name: "item",
        },
    ]);

    const mutations = [];
    const listEl = documentObject.createElement("stratomicon-list-block");
    listEl.setPluginContext({
        nom: {
            block: listBlock,
            isEditing: false,
            onMutateBlock(nextBlock) {
                mutations.push(nextBlock);
                return true;
            },
            readOnly: false,
        },
    });

    const checkboxes = listEl.querySelectorAll('input[type="checkbox"]');
    assert.equal(checkboxes.length, 2, "only unchecked/checked list rows must render checkboxes");

    // Rapid toggles on both task items before re-render must preserve BOTH toggles and untouched sibling kinds.
    checkboxes[0].dispatchEvent({ type: "change" });
    checkboxes[1].dispatchEvent({ type: "change" });
    assert.equal(mutations.length, 2);
    assert.equal(
        mutations[1].children[0].arguments[1].value,
        "checked",
        "Second rapid toggle must preserve first task toggled state"
    );
    assert.equal(mutations[1].children[1].arguments[1].value, "ordered");
    assert.equal(mutations[1].children[2].arguments[1].value, "checked");

    // Rapid second toggle on item 0 must flip back to unchecked instead of sticking on checked.
    checkboxes[0].dispatchEvent({ type: "change" });
    assert.equal(mutations.length, 3);
    assert.equal(mutations[2].children[0].arguments[1].value, "unchecked");
    assert.equal(checkboxes[0].checked, false);

    // Synchronous false return reverts checkbox.checked, dataset.listKind, and row done class.
    listEl.updateNomContext({
        block: listBlock,
        isEditing: false,
        onMutateBlock() {
            return false;
        },
        readOnly: false,
    });
    const syncRevertCheckbox = listEl.querySelectorAll('input[type="checkbox"]')[0];
    const syncRevertRow = listEl.querySelectorAll(".list-block-row")[0];
    syncRevertCheckbox.dispatchEvent({ type: "change" });
    assert.equal(
        syncRevertCheckbox.checked,
        false,
        "Checkbox must revert when onMutateBlock returns false"
    );
    assert.equal(syncRevertRow.classList.contains("list-block-row-done"), false);
    assert.equal(syncRevertRow.dataset.listKind, "unchecked");

    // Rejected promise reverts checkbox.checked and row done class asynchronously.
    listEl.updateNomContext({
        block: listBlock,
        isEditing: false,
        onMutateBlock() {
            return Promise.reject(new Error("disk write failed"));
        },
        readOnly: false,
    });
    const asyncRevertCheckbox = listEl.querySelectorAll('input[type="checkbox"]')[0];
    const asyncRevertRow = listEl.querySelectorAll(".list-block-row")[0];
    asyncRevertCheckbox.dispatchEvent({ type: "change" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
        asyncRevertCheckbox.checked,
        false,
        "Checkbox must revert when onMutateBlock rejects"
    );
    assert.equal(asyncRevertRow.classList.contains("list-block-row-done"), false);
    assert.equal(asyncRevertRow.dataset.listKind, "unchecked");
});

test("STRAT-DOC-005 heading editor omits canonical default numbered=false and continuous=true fields", () => {
    const documentObject = createMockDocument();
    registerCoreNomComponents({
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    });

    const headingBlock = makeBlock("heading", "hDgC", [
        { arguments: [{ kind: "bare", value: "2" }], name: "level" },
        { arguments: [{ kind: "quoted", value: "Section" }], name: "text" },
        { arguments: [{ kind: "bare", value: "true" }], name: "numbered" },
        { arguments: [{ kind: "bare", value: "false" }], name: "continuous" },
    ]);
    const headingEl = documentObject.createElement("stratomicon-heading-block");
    headingEl.setPluginContext({
        nom: {
            block: headingBlock,
            isEditing: true,
            onDirtyChange() {},
            readOnly: false,
        },
    });

    const [numberedBox, continuousBox] = headingEl.querySelectorAll('input[type="checkbox"]');
    // Checking continuous (true = canonical default) must remove continuous field.
    continuousBox.checked = true;
    continuousBox.dispatchEvent({ type: "change" });
    assert.equal(
        getBlockField(headingBlock, "continuous"),
        null,
        "continuous=true canonical default must be omitted from heading AST"
    );

    // Unchecking continuous (false = non-default) writes explicit continuous false.
    continuousBox.checked = false;
    continuousBox.dispatchEvent({ type: "change" });
    assert.equal(getBlockField(headingBlock, "continuous")?.arguments?.[0]?.value, "false");

    // Unchecking numbered (false = canonical default) must remove numbered field.
    numberedBox.checked = false;
    numberedBox.dispatchEvent({ type: "change" });
    assert.equal(
        getBlockField(headingBlock, "numbered"),
        null,
        "numbered=false canonical default must be omitted from heading AST"
    );
});

test("<stratomicon-code-block> preserves AST on invalid input and registers STRAT-UI-014 framed chrome", () => {
    const documentObject = createMockDocument();
    registerCoreNomComponents({
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    });

    const codeBlock = makeBlock("code", "cOdF", [
        { arguments: [{ kind: "quoted", value: "rust" }], name: "language" },
        { arguments: [{ kind: "quoted", value: "fn main() {}" }], name: "body" },
    ]);
    const registeredChromes = [];
    const codeEl = documentObject.createElement("stratomicon-code-block");
    codeEl.setPluginContext({
        nom: {
            block: codeBlock,
            isEditing: false,
            onRegisterCardChrome(chrome) {
                registeredChromes.push(chrome);
            },
            readOnly: false,
        },
    });
    assert.deepEqual(registeredChromes, ["framed"]);

    codeEl.updateNomContext({
        block: codeBlock,
        isEditing: true,
        onDirtyChange() {},
        onRegisterCardChrome(chrome) {
            registeredChromes.push(chrome);
        },
        readOnly: false,
    });
    assert.deepEqual(registeredChromes, ["framed", "default"]);

    const langInput = codeEl.querySelector(".code-language-input");
    const bodyArea = codeEl.querySelector(".code-body-area");
    langInput.value = "🚀".repeat(65);
    langInput.dispatchEvent({ type: "input" });
    assert.equal(
        getBlockFieldString(codeBlock, "language", ""),
        "rust",
        "Invalid language input must NOT mutate live block AST"
    );

    bodyArea.value = "bad\u001b[31m";
    bodyArea.dispatchEvent({ type: "input" });
    assert.equal(
        getBlockFieldString(codeBlock, "body", ""),
        "fn main() {}",
        "Invalid body input must NOT mutate live block AST"
    );
});

test("defaultArgTokenForSlot satisfies string lengthRange.min bounds and schema_form_view handles + Value dirty, deep sub-blocks, and IME guards", () => {
    assert.equal(
        defaultArgTokenForSlot({ defaultValue: null, lengthRange: null, primitiveType: "string" }).value,
        ""
    );
    const minOne = defaultArgTokenForSlot({
        defaultValue: null,
        lengthRange: { max: 64, min: 1 },
        primitiveType: "string",
    });
    assert.equal(minOne.kind, "quoted");
    assert.ok(minOne.value.length >= 1 && minOne.value.length <= 64);

    const minOneMaxTwo = defaultArgTokenForSlot({
        defaultValue: null,
        lengthRange: { max: 2, min: 1 },
        primitiveType: "string",
    });
    assert.ok(minOneMaxTwo.value.length >= 1 && minOneMaxTwo.value.length <= 2);

    const minTenMaxTwenty = defaultArgTokenForSlot({
        defaultValue: null,
        lengthRange: { max: 20, min: 10 },
        primitiveType: "string",
    });
    assert.ok(minTenMaxTwenty.value.length >= 10 && minTenMaxTwenty.value.length <= 20);

    // Schema with variadic arg rest AND recursive sub-blocks down to depth 9 (to test MAX_BLOCK_DEPTH = 8 cap).
    const documentObject = createMockDocument();
    const deepSchema = {
        blockRules: [
            {
                anyField: null,
                appliesTo: { kind: "wildcard" },
                description: "Container",
                directive: "container",
                fields: [
                    {
                        description: "Variadic labels",
                        fixedArgs: [],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "labels",
                        restArg: {
                            defaultValue: null,
                            description: null,
                            enumValues: [],
                            floatRange: null,
                            intRange: null,
                            kind: "rest",
                            lengthRange: { max: 32, min: 1 },
                            maxArgs: 8,
                            minArgs: 1,
                            optional: false,
                            position: null,
                            primitiveType: "string",
                        },
                    },
                ],
                maxStmts: 32,
                namespace: "acme",
                origin: "external",
                ruleId: "cNt001",
                rulesetId: "dEePrUlE01",
                subBlockRefs: [{ directive: "node", max: 8, min: 0 }],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
        ],
        entityRules: [],
        subBlockRules: [
            {
                anyField: null,
                description: "Recursive node",
                directive: "node",
                fields: [
                    {
                        description: "Title",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "title",
                        restArg: null,
                    },
                ],
                isPluginPrivate: false,
                maxStmts: 16,
                namespace: "acme",
                origin: "external",
                parents: { directives: ["container", "node"], kind: "explicit" },
                ruleId: "nOd001",
                rulesetId: "dEePrUlE01",
                subBlockRefs: [{ directive: "node", max: 8, min: 0 }],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
        ],
    };

    // Build nested sub-blocks from depth 2 down to depth 9.
    let deepest = {
        children: [{ arguments: [{ kind: "quoted", value: "depth-9-too-deep" }], kind: "field", name: "title" }],
        directive: "node",
        id: "nOd9",
        kind: "sub_block",
        modified: null,
    };
    for (let depth = 8; depth >= 2; depth -= 1) {
        deepest = {
            children: [
                { arguments: [{ kind: "quoted", value: `depth-${depth}` }], kind: "field", name: "title" },
                deepest,
            ],
            directive: "node",
            id: `nOd${depth}`,
            kind: "sub_block",
            modified: null,
        };
    }
    const containerBlock = {
        children: [
            { arguments: [{ kind: "quoted", value: "one" }], kind: "field", name: "labels" },
            deepest,
        ],
        directive: "container",
        id: "cNt1",
        modified: null,
    };

    let dirtyEvents = 0;
    let rerenderEvents = 0;
    let commitEvents = 0;
    let cancelEvents = 0;
    const host = documentObject.createElement("div");
    renderGenericBlockView(host, {
        activeSchema: deepSchema,
        block: containerBlock,
        blockRule: deepSchema.blockRules[0],
        diagnostics: [],
        file: { deleted: [], entity: { blocks: [containerBlock], directive: "document", fields: [], id: WELCOME_ENTITY_ID }, nomVersion: "1.0.0" },
        isEditing: true,
        onCancelInline() {
            cancelEvents += 1;
        },
        onCommitInline() {
            commitEvents += 1;
        },
        onDirtyChange() {
            dirtyEvents += 1;
        },
        onRerender() {
            rerenderEvents += 1;
        },
        readOnly: false,
    });

    // + Value must mark dirty BEFORE/WITH rerender.
    const addValueBtn = host.querySelectorAll("button").find((btn) => btn.textContent === "+ Value");
    assert.ok(addValueBtn, "Variadic rest field must render + Value button");
    addValueBtn.dispatchEvent({ type: "click" });
    assert.equal(dirtyEvents, 1, "Clicking + Value must invoke onDirtyChange");
    assert.equal(rerenderEvents, 1);

    // Depths 2..8 must render editable inputs; depth 9 must be omitted by MAX_BLOCK_DEPTH = 8.
    const inputs = host.querySelectorAll("input");
    assert.ok(inputs.some((input) => input.value === "depth-2"), "Depth 2 sub-block must render");
    assert.ok(inputs.some((input) => input.value === "depth-3"), "Depth 3 sub-block must render");
    assert.ok(inputs.some((input) => input.value === "depth-8"), "Depth 8 sub-block must render");
    assert.equal(
        inputs.some((input) => input.value === "depth-9-too-deep"),
        false,
        "Depth 9 sub-block must be bounded by MAX_BLOCK_DEPTH = 8"
    );

    // IME composition Enter/Escape must not trigger commit/cancel.
    const firstInput = inputs[0];
    firstInput.dispatchEvent({ isComposing: true, key: "Enter", type: "keydown" });
    firstInput.dispatchEvent({ key: "Enter", keyCode: 229, type: "keydown" });
    firstInput.dispatchEvent({ isComposing: true, key: "Escape", type: "keydown" });
    firstInput.dispatchEvent({ key: "Escape", keyCode: 229, type: "keydown" });
    assert.equal(commitEvents, 0);
    assert.equal(cancelEvents, 0);
});

test("interaction and accessibility guards suppress edit on text selection and support Enter/Space on role=link elements", () => {
    const documentObject = createMockDocument();
    registerCoreNomComponents({
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    });

    // 1. Callout heading click respects hasSelectedText.
    let calloutEdits = 0;
    const calloutEl = documentObject.createElement("stratomicon-callout-block");
    calloutEl.setPluginContext({
        nom: {
            block: makeBlock("callout", "cAlS", [
                { arguments: [{ kind: "bare", value: "info" }], name: "tone" },
                { arguments: [{ kind: "quoted", value: "Heading text" }], name: "heading" },
                { arguments: [{ kind: "quoted", value: "Body text" }], name: "body" },
            ]),
            isEditing: false,
            onStartEdit() {
                calloutEdits += 1;
            },
            readOnly: false,
        },
    });
    documentObject.getSelection = () => ({ isCollapsed: false, toString: () => "Heading" });
    calloutEl.querySelector(".callout-heading").dispatchEvent({ type: "click" });
    assert.equal(calloutEdits, 0, "Selecting text on callout heading must not open inline edit");

    // 2. Properties <dt> and <dd> clicks respect hasSelectedText.
    let propEdits = 0;
    const propsEl = documentObject.createElement("stratomicon-properties-block");
    propsEl.setPluginContext({
        nom: {
            block: makeBlock("properties", "pRpS", [
                { arguments: [{ kind: "quoted", value: "active" }], name: "status" },
            ]),
            isEditing: false,
            onStartEdit() {
                propEdits += 1;
            },
            readOnly: false,
        },
    });
    propsEl.querySelector("dt").dispatchEvent({ type: "click" });
    propsEl.querySelector("dd").dispatchEvent({ type: "click" });
    assert.equal(propEdits, 0, "Selecting text on properties dt/dd must not open inline edit");
    documentObject.getSelection = () => ({ isCollapsed: true, toString: () => "" });

    // 3. Template provenance role="link" activates on Enter and Space.
    const navigatedIds = [];
    const docEl = documentObject.createElement("stratomicon-document-view");
    docEl.setPluginContext({
        nom: {
            entityLookup: new Map([
                [TASK_TEMPLATE_ENTITY_ID, { id: TASK_TEMPLATE_ENTITY_ID, titlePlain: "Task tpl" }],
            ]),
            file: {
                deleted: [],
                entity: {
                    blocks: [],
                    directive: "document",
                    fields: [
                        { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                        { arguments: [{ kind: "bare", value: TASK_TEMPLATE_ENTITY_ID }], name: "template" },
                    ],
                    id: WELCOME_ENTITY_ID,
                },
                nomVersion: "1.0.0",
            },
            onNavigateEntity(targetId) {
                navigatedIds.push(targetId);
            },
            readOnly: true,
        },
    });
    const provLink = docEl.querySelector(".doc-provenance-line").querySelector(".nom-link");
    provLink.dispatchEvent({ key: "Enter", type: "keydown" });
    provLink.dispatchEvent({ key: " ", type: "keydown" });
    assert.deepEqual(
        navigatedIds,
        [TASK_TEMPLATE_ENTITY_ID, TASK_TEMPLATE_ENTITY_ID],
        "Template provenance link must activate on Enter and Space"
    );

    // 4. Schema address link chip activates on Enter and Space.
    const externalSchema = makeExternalBoardSchema();
    const chipNavs = [];
    const entityHost = documentObject.createElement("div");
    renderGenericEntityView(entityHost, {
        activeSchema: externalSchema,
        detail: null,
        diagnostics: [],
        entityLookup: new Map([[WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, titlePlain: "Welcome" }]]),
        entityRule: externalSchema.entityRules[0],
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "acme::board",
                fields: [{ arguments: [{ kind: "bare", value: WELCOME_ENTITY_ID }], name: "owner" }],
                id: "2bOaRdEx02",
            },
            nomVersion: "1.0.0",
        },
        mountBlock() {
            return Promise.resolve(null);
        },
        onNavigateEntity(targetId) {
            chipNavs.push(targetId);
        },
        readOnly: true,
    });
    const addressChip = entityHost.querySelector(".nom-link");
    assert.ok(addressChip);
    addressChip.dispatchEvent({ key: "Enter", type: "keydown" });
    addressChip.dispatchEvent({ key: " ", type: "keydown" });
    assert.deepEqual(
        chipNavs,
        [WELCOME_ENTITY_ID, WELCOME_ENTITY_ID],
        "Schema address link chip must activate on Enter and Space"
    );
});

test("app-base.css enforces STRAT-UI-005 tokens, STRAT-UI-007 LTR raw editor isolation, and STRAT-UI-009 popover shadow", () => {
    const cssText = readFileSync(
        new URL("../../plugins/core/app-docs/ui/app-docs.css", import.meta.url),
        "utf8"
    );

    assert.equal(
        cssText.includes("--shadow-md"),
        false,
        "app-base.css must not reference undefined --shadow-md"
    );
    const ghostMatch = cssText.match(/(?:^|\n)\.tree-drag-ghost\s*\{([^}]*)\}/);
    assert.ok(ghostMatch !== null && ghostMatch[1].includes("box-shadow: var(--shadow-popover);"));

    // Zero literal hex/rgb/rgba colors outside the permitted .quick-switcher-overlay modal scrim.
    const withoutScrim = cssText.replace(
        /\.quick-switcher-overlay\s*\{[^}]*\}/,
        ".quick-switcher-overlay { /* modal scrim permitted */ }"
    );
    assert.equal(
        /#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(/.test(withoutScrim),
        false,
        "app-base.css must contain zero literal colors outside permitted modal scrims"
    );

    const rawEditorMatch = cssText.match(/(?:^|\r?\n\r?\n)\.raw-nom-editor\s*\{([^}]*)\}/);
    assert.ok(rawEditorMatch !== null);
    assert.ok(rawEditorMatch[1].includes("direction: ltr;"));
    assert.ok(rawEditorMatch[1].includes("unicode-bidi: isolate;"));

    const rawHighlightsMatch = cssText.match(/(?:^|\n)\.raw-editor-highlights\s*\{([^}]*)\}/);
    assert.ok(rawHighlightsMatch !== null);
    assert.ok(rawHighlightsMatch[1].includes("direction: ltr;"));
    assert.ok(rawHighlightsMatch[1].includes("unicode-bidi: isolate;"));
});

test("renderDisplayWorkspace hoists entities array once and pre-groups per-block diagnostics via Map", async () => {
    const { renderDisplayWorkspace } = await import(
        "../../plugins/core/app-docs/ui/display_view.js"
    );
    const documentObject = createMockDocument();
    const blocksContainer = documentObject.createElement("div");
    const titleContainer = documentObject.createElement("div");
    const validationContainer = documentObject.createElement("div");
    const headerMetaContainer = documentObject.createElement("div");
    documentObject.body.append(titleContainer, headerMetaContainer, validationContainer, blocksContainer);

    const blocks = [
        makeBlock("text", "b1", [{ arguments: [{ kind: "quoted", value: "One" }], name: "body" }]),
        makeBlock("text", "b10", [{ arguments: [{ kind: "quoted", value: "Ten" }], name: "body" }]),
        makeBlock("text", "b2", [{ arguments: [{ kind: "quoted", value: "Two" }], name: "body" }]),
    ];
    const file = {
        deleted: [],
        entity: {
            blocks,
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-06T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };
    const detail = {
        backlinks: [],
        file,
        outgoingLinks: [],
        rawNom: "",
        relativePath: "Welcome.nom",
        revision: "sha256:rev1",
        rulesetErrors: [],
        stats: { blockCount: 3, brokenLinkCount: 0, entityCount: 2, linkCount: 0 },
        title: "Welcome",
        validation: {
            diagnostics: [
                { address: `${WELCOME_ENTITY_ID}:b1`, code: "D1", message: "exact b1", severity: "error" },
                { address: `${WELCOME_ENTITY_ID}:b1:sub1`, code: "D2", message: "nested b1", severity: "warning" },
                { address: `${WELCOME_ENTITY_ID}:b10`, code: "D3", message: "exact b10", severity: "error" },
            ],
            valid: false,
        },
    };

    const entityLookup = new Map([
        [WELCOME_ENTITY_ID, { directive: "document", fields: [], id: WELCOME_ENTITY_ID, relativePath: "Welcome.nom", titlePlain: "Welcome" }],
        ["sEc0nD0001", { directive: "document", fields: [], id: "sEc0nD0001", relativePath: "Second.nom", titlePlain: "Second" }],
    ]);
    let valuesCallCount = 0;
    const originalValues = entityLookup.values.bind(entityLookup);
    entityLookup.values = () => {
        valuesCallCount += 1;
        return originalValues();
    };

    /** @type {Array<{ blockId: string, diagnostics: Array<any>, entitiesRef: Array<any> }>} */
    const mountedBlocks = [];
    let entityEntitiesRef = null;
    const handle = renderDisplayWorkspace(
        { blocksContainer, headerMetaContainer, titleContainer, validationContainer },
        detail,
        file,
        {
            activeSchema: createDefaultActiveSchema(),
            editingTarget: null,
            highlightedBlockId: null,
            nomViews: {
                mountBlockView: async (slot, _entityDir, _blockDir, nomContext) => {
                    mountedBlocks.push({
                        blockId: nomContext.block.id,
                        diagnostics: nomContext.diagnostics,
                        entitiesRef: nomContext.entities,
                    });
                    slot.textContent = nomContext.block.id;
                    return { dispose() {} };
                },
                mountEntityView: async (slot, _entityDir, nomContext) => {
                    entityEntitiesRef = nomContext.entities;
                    for (let idx = 0; idx < nomContext.file.entity.blocks.length; idx += 1) {
                        const childSlot = documentObject.createElement("div");
                        slot.appendChild(childSlot);
                        await nomContext.mountBlock(childSlot, nomContext.file.entity.blocks[idx], idx);
                    }
                    return { dispose() {} };
                },
                resolveBlockHandler: () => ({ id: "core-text" }),
                resolveEntityHandler: () => ({ id: "core-doc" }),
            },
            readOnly: true,
        },
        entityLookup,
        {
            onApplyFormat() {},
            onCancelInline() {},
            onCommitInline() {},
            onCommitInlineTags() {},
            onCopyDeepLink() {},
            onCopyText: async () => true,
            onCreateFromTemplate() {},
            onDirtyChange() {},
            onDraftTitleChange() {},
            onInlineFocusOut() {},
            onInputFile() {},
            onMutateBlock: async () => true,
            onMutateFile() {},
            onNavigateLink() {},
            onQuickDuplicateBlock() {},
            onQuickMoveBlock() {},
            onQuickRemoveBlock() {},
            onQuickRemoveTag() {},
            onRerender() {},
            onStartBlockDrag() {},
            onStartInlineBlock() {},
            onStartInlineTags() {},
            onStartInlineTitle() {},
            registerInlineField() {},
        }
    );

    await handle.ready;
    assert.equal(
        valuesCallCount,
        1,
        "entityLookup.values() must be materialized ONCE per Display render, not once per block"
    );
    assert.equal(mountedBlocks.length, 3);
    assert.equal(mountedBlocks[0].entitiesRef, entityEntitiesRef);
    assert.equal(mountedBlocks[1].entitiesRef, entityEntitiesRef);
    assert.equal(mountedBlocks[2].entitiesRef, entityEntitiesRef);
    assert.deepEqual(
        mountedBlocks[0].diagnostics.map((d) => d.code),
        ["D1", "D2"],
        "b1 must receive exact and nested diagnostics without leaking b10"
    );
    assert.deepEqual(
        mountedBlocks[1].diagnostics.map((d) => d.code),
        ["D3"],
        "b10 must receive only its own diagnostics"
    );
    assert.deepEqual(mountedBlocks[2].diagnostics, []);
    handle.dispose();
});

test("disabled optional Core app-images::image blocks stay non-editable in visual Display mode while active namespaced directives label cleanly", async () => {
    // Active namespaced directive labels strip the plugin prefix cleanly unless colliding.
    assert.equal(
        formatNamespacedDirectiveLabel("app-images::image", "app-images", false),
        "Image"
    );
    assert.equal(
        formatNamespacedDirectiveLabel("app-images::image", "app-images", true),
        "Image (app-images)"
    );
    assert.equal(isValidDirectiveName("document"), true);
    assert.equal(isValidDirectiveName("app-images::image"), true);
    assert.equal(isValidDirectiveName("acme-ext::item_ref"), true);
    assert.equal(isValidDirectiveName("app-images:image"), false);
    assert.equal(isValidDirectiveName("app-images::"), false);
    assert.equal(isValidDirectiveName("::image"), false);
    assert.equal(isValidDirectiveName("a::b::c"), false);
    assert.equal(isValidDirectiveName("app-images::0bad"), false);
    assert.equal(isValidDirectiveName(`a::${"b".repeat(62)}`), false);

    const documentObject = createMockDocument();
    const slotContainer = documentObject.createElement("div");
    const activeSchema = createDefaultActiveSchema();
    const imageBlock = makeBlock("app-images::image", "iMg1", [
        { arguments: [{ kind: "quoted", value: "assets/hero.png" }], name: "src" },
    ]);
    const activeEntity = {
        blocks: [imageBlock],
        directive: "document",
        fields: [],
        id: WELCOME_ENTITY_ID,
        modified: "2026-12-27T00:00:00Z",
    };
    const activeFile = { deleted: [], entity: activeEntity, nomVersion: "1.0.0" };
    const detail = {
        file: activeFile,
        rawNom: "",
        relativePath: "notes/hero.nom",
        revision: "rev-1",
        validation: { diagnostics: [], valid: true },
    };

    let inlineEditRequests = 0;
    await mountDisplayBlockCard({
        activeEntity,
        activeFile,
        block: imageBlock,
        blockIndex: 0,
        callbacks: {
            onApplyFormat() {},
            onCancelInline() {},
            onCommitInline() {},
            onCommitInlineTags() {},
            onCopyDeepLink() {},
            onCopyText: async () => true,
            onCreateFromTemplate() {},
            onDirtyChange() {},
            onDraftTitleChange() {},
            onInlineFocusOut() {},
            onInputFile() {},
            onMutateBlock: async () => true,
            onMutateFile() {},
            onNavigateLink() {},
            onQuickDuplicateBlock() {},
            onQuickMoveBlock() {},
            onQuickRemoveBlock() {},
            onQuickRemoveTag() {},
            onRerender() {},
            onStartBlockDrag() {},
            onStartInlineBlock() {
                inlineEditRequests += 1;
            },
            onStartInlineTags() {},
            onStartInlineTitle() {},
            registerInlineField() {},
        },
        detail,
        documentObject,
        editingTarget: { blockId: "iMg1", kind: "block" },
        entityLookup: new Map(),
        getCurrentTheme: () => "dark",
        headingNumberMap: new Map(),
        isRenderStale: () => false,
        mountedHandles: [],
        readOnly: false,
        registerFocusTarget() {},
        slotContainer,
        viewState: {
            activeSchema,
            globalObject: {},
            highlightedBlockId: null,
            nomViews: {
                mountBlockView: async () => null,
                resolveBlockHandler: () => null,
                resolveInactiveBlockHandler: (_entityDir, blockDir) =>
                    blockDir === "app-images::image"
                        ? { pluginId: "app-images", pluginName: "Images", status: "disabled" }
                        : null,
            },
        },
    });

    const card = slotContainer.querySelector(".block-card");
    assert.ok(card);
    assert.equal(card.dataset.blockDirective, "app-images::image");
    assert.equal(
        card.classList.contains("block-card-app-images--image"),
        true,
        "namespaced block card CSS class must sanitize :: into CSS-safe --"
    );
    assert.equal(card.getAttribute("data-unsupported-block"), "true");
    assert.equal(
        card.classList.contains("block-card-editing"),
        false,
        "unsupported block must never mount visual inline edit frame even if targeted"
    );
    assert.ok(card.textContent.includes("Plugin disabled"));
    card.click();
    assert.equal(inlineEditRequests, 0, "clicking an unsupported block must not trigger inline edit");

    // Programmatic startInlineEdit also refuses unsupported blocks cleanly.
    const pane = {
        activeDetail: detail,
        draftFile: null,
        editMode: true,
        inlineBlurState: { pendingTask: null, pendingTimerId: null },
        inlineTarget: null,
        paneId: "win-1",
    };
    let renderCalls = 0;
    await startInlineEdit(
        {
            disposed: false,
            getPane: () => pane,
            shell: { nomViews: { resolveBlockHandler: () => null } },
            state: { activeSchema, inFlightSavePromise: null, vaultGeneration: 1 },
        },
        {
            renderer: {
                renderActiveWorkspace() {
                    renderCalls += 1;
                },
            },
            save: { clearAutoSaveTimer() {} },
        },
        { blockId: "iMg1", kind: "block" },
        "win-1"
    );
    assert.equal(pane.inlineTarget, null, "startInlineEdit must ignore unsupported blocks");
    assert.equal(renderCalls, 0);

    // Context menu omits "Edit block" on unsupported blocks while keeping structural actions.
    const menuItems = resolveContextMenuItems(card, {
        actions: {
            addBlock() {},
            copyInterlink() {},
            duplicateBlock() {},
            moveBlock() {},
            removeBlock() {},
            startInlineBlock() {},
        },
        pane: {
            activeDetail: detail,
            draftFile: null,
            editMode: true,
            paneId: "win-1",
            rawMode: false,
        },
        shell: {
            nomViews: { resolveBlockHandler: () => null },
        },
        state: {
            activeSchema,
        },
    });
    assert.equal(
        menuItems.some((item) => item.label === "Edit block"),
        false,
        "context menu must omit Edit block for disabled/unsupported plugin blocks"
    );
    assert.equal(
        menuItems.some((item) => item.label === "Remove block"),
        true,
        "context menu must keep structural Remove block action on unsupported blocks"
    );
});

test("<stratomicon-list-block> renders heterogeneous bullet/ordered/checkbox trees, applies Doc2Flow numbering, clamps skipped depths, edits rows, and preserves NOM-EXT-001", () => {
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    registerCoreNomComponents(globalObject);

    const listBlock = makeBlock("list", "lSt1", [
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "unchecked" },
                { kind: "quoted", value: "Top **bold** [[4wElC0mE1a]]" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Child <script>alert(1)</script>" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Second ordered child" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "4" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Skipped depth item" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "checked" },
                { kind: "quoted", value: "Completed root task" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [{ kind: "quoted", value: "keep-ext" }],
            kind: "field",
            name: "x_custom",
        },
    ]);

    const listEl = documentObject.createElement("stratomicon-list-block");
    let navigatedTarget = null;
    let startedFocusHint = null;
    listEl.setPluginContext({
        nom: {
            block: listBlock,
            entityLookup: new Map([[WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, titlePlain: "Welcome" }]]),
            globalObject,
            isEditing: false,
            onNavigateEntity(targetId) {
                navigatedTarget = targetId;
            },
            onStartEdit(hint) {
                startedFocusHint = hint;
            },
            readOnly: false,
        },
    });

    const rootList = listEl.querySelector("ul.list-block-list");
    assert.ok(rootList, "heterogeneous list must render semantic <ul class='list-block-list'>");
    assert.equal(listEl.querySelector("script"), null, "list items must never inject raw HTML");
    assert.ok(listEl.textContent.includes("Welcome"), "list item must resolve inline interlink title");
    assert.ok(listEl.querySelector("strong"), "list item must render inline bold formatting");

    const rows = listEl.querySelectorAll("li.list-block-row");
    assert.equal(rows.length, 5);
    assert.deepEqual(
        rows.map((row) => row.dataset.listDepth),
        ["0", "1", "1", "2", "0"],
        "skipped depth 4 after depth 1 must clamp to effective depth 2 in display"
    );
    assert.deepEqual(
        rows.map((row) => row.dataset.listKind),
        ["unchecked", "ordered", "ordered", "bullet", "checked"]
    );
    assert.equal(
        listBlock.children[3].arguments[0].value,
        "4",
        "clamping skipped depth for display must not mutate stored AST depth"
    );
    assert.equal(rows[1].querySelector(".list-block-marker")?.textContent, "a.");
    assert.equal(rows[2].querySelector(".list-block-marker")?.textContent, "b.");
    assert.equal(rows[3].querySelector(".list-block-marker")?.textContent, "\u25aa");
    assert.equal(rows[4].classList.contains("list-block-row-done"), true);
    assert.equal(rows[0].classList.contains("list-block-row-done"), false);

    const linkEl = listEl.querySelector(".nom-link");
    assert.ok(linkEl, "interlink inside list item must render clickable .nom-link");
    linkEl.dispatchEvent({ stopPropagation() {}, type: "click" });
    assert.equal(navigatedTarget, WELCOME_ENTITY_ID);

    const itemTexts = listEl.querySelectorAll(".list-block-item-text");
    assert.equal(itemTexts.length, 5);
    itemTexts[3].dispatchEvent({ stopPropagation() {}, type: "click" });
    assert.deepEqual(startedFocusHint, { entryIndex: 3, field: "text" });

    // Doc2Flow ordered sibling numbering: nested bullets/tasks preserve parent counter, while a
    // non-ordered sibling at the same depth resets the contiguous ordered counter.
    const numberingBlock = makeBlock("list", "lStNum", [
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Step 1" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Child note" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Step 2" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Sub A" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "2" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Sub i" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "3" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Sub 1" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Reset sibling" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Restart 1" },
            ],
            kind: "field",
            name: "item",
        },
    ]);
    listEl.updateNomContext({
        block: numberingBlock,
        entityLookup: new Map(),
        globalObject,
        isEditing: false,
        readOnly: true,
    });
    assert.deepEqual(
        listEl.querySelectorAll(".list-block-marker").map((node) => node.textContent),
        ["1.", "\u25e6", "2.", "a.", "i.", "1.", "\u2022", "1."],
        "ordered counters must survive child bullets, cycle depth % 3, and reset on same-depth non-ordered siblings"
    );

    // Inline editor: per-row kind switch, quick-add + Bullet/+ Numbered/+ Task buttons,
    // Tab/Shift+Tab subtree indentation, Shift+Enter kind inheritance, Backspace outdent/remove,
    // IME guard, formatting toolbar, and NOM-EXT-001 preservation.
    const editableBlock = makeBlock("list", "lSt2", [
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Parent" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "checked" },
                { kind: "quoted", value: "Child" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Grandchild" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [{ kind: "quoted", value: "preserve-me" }],
            kind: "field",
            name: "x_extra",
        },
    ]);
    let dirtyCount = 0;
    const rerenderHints = [];
    let formatHandler = null;
    let formattedTarget = null;
    let focusTarget = null;
    const mountEditor = (focusHint = null) => {
        listEl.setPluginContext({
            nom: {
                block: editableBlock,
                focusHint,
                globalObject,
                isEditing: true,
                onApplyFormat(input, kind) {
                    formattedTarget = { input, kind };
                },
                onDirtyChange() {
                    dirtyCount += 1;
                },
                onRegisterFocusTarget(target) {
                    focusTarget = target;
                },
                onRegisterFormatHandler(handler) {
                    formatHandler = handler;
                },
                onRerender(hint) {
                    rerenderHints.push(hint);
                },
                readOnly: false,
            },
        });
    };

    mountEditor({ entryIndex: 1, field: "text" });
    const kindSelects = listEl.querySelectorAll("select.list-item-kind-select");
    assert.equal(kindSelects.length, 3, "each editable list row must render a kind selector");
    assert.equal(kindSelects[0].value, "bullet");
    assert.equal(kindSelects[1].value, "task");
    assert.equal(kindSelects[2].value, "ordered");

    // Switching row 0 from bullet -> ordered updates AST arg 1 and requests kind focus.
    kindSelects[0].value = "ordered";
    kindSelects[0].dispatchEvent({ type: "change" });
    assert.equal(editableBlock.children[0].arguments[1].value, "ordered");
    assert.deepEqual(rerenderHints[0], { entryIndex: 0, field: "kind" });

    // Switching row 0 to task sets unchecked; inline checkbox toggles unchecked <-> checked.
    mountEditor({ entryIndex: 0, field: "kind" });
    assert.equal(
        focusTarget,
        listEl.querySelectorAll("select.list-item-kind-select")[0],
        "focusHint.field === 'kind' must retain focus on that row's kind selector"
    );
    const editorCheckboxes = listEl.querySelectorAll('.list-editor-row input[type="checkbox"]');
    assert.equal(editorCheckboxes.length, 1, "checked row 1 must expose inline checkbox");
    assert.equal(editorCheckboxes[0].checked, true);
    editorCheckboxes[0].checked = false;
    editorCheckboxes[0].dispatchEvent({ type: "change" });
    assert.equal(editableBlock.children[1].arguments[1].value, "unchecked");

    // Restore row 1 to checked to verify Shift+Enter spawns unchecked.
    editableBlock.children[1].arguments[1].value = "checked";
    mountEditor({ entryIndex: 1, field: "text" });
    const inputs = listEl.querySelectorAll("input.text-input");
    assert.equal(inputs.length, 3);
    assert.equal(focusTarget, inputs[1], "focusHint.entryIndex must focus target list item input");

    // IME composition Tab must be ignored.
    inputs[1].dispatchEvent({
        isComposing: true,
        key: "Tab",
        preventDefault() {},
        type: "keydown",
    });
    assert.equal(editableBlock.children[1].arguments[0].value, "0");

    // Tab indents item 1 and its subtree (item 2 moves 1 -> 2).
    let tabPrevented = false;
    inputs[1].dispatchEvent({
        isComposing: false,
        key: "Tab",
        preventDefault() {
            tabPrevented = true;
        },
        shiftKey: false,
        type: "keydown",
    });
    assert.equal(tabPrevented, true);
    assert.equal(editableBlock.children[1].arguments[0].value, "1");
    assert.equal(editableBlock.children[2].arguments[0].value, "2");

    // Re-mount and Shift+Tab outdents item 1 and its subtree back (1 -> 0, 2 -> 1).
    mountEditor({ entryIndex: 1, field: "text" });
    const inputsAfterIndent = listEl.querySelectorAll("input.text-input");
    inputsAfterIndent[1].dispatchEvent({
        isComposing: false,
        key: "Tab",
        preventDefault() {},
        shiftKey: true,
        type: "keydown",
    });
    assert.equal(editableBlock.children[1].arguments[0].value, "0");
    assert.equal(editableBlock.children[2].arguments[0].value, "1");

    // Shift+Enter on nested ordered item 2 (depth 1) inserts a sibling ordered item at depth 1.
    mountEditor({ entryIndex: 2, field: "text" });
    listEl.querySelectorAll("input.text-input")[2].dispatchEvent({
        isComposing: false,
        key: "Enter",
        preventDefault() {},
        shiftKey: true,
        type: "keydown",
    });
    assert.equal(editableBlock.children.filter((m) => m.name === "item").length, 4);
    assert.equal(editableBlock.children[3].arguments[0].value, "1");
    assert.equal(editableBlock.children[3].arguments[1].value, "ordered");
    assert.equal(editableBlock.children[3].arguments[2].value, "");

    // Backspace on empty nested item outdents it from depth 1 -> 0 instead of deleting immediately.
    mountEditor({ entryIndex: 3, field: "text" });
    const inputsForBackspace = listEl.querySelectorAll("input.text-input");
    inputsForBackspace[3].selectionStart = 0;
    inputsForBackspace[3].selectionEnd = 0;
    inputsForBackspace[3].dispatchEvent({
        isComposing: false,
        key: "Backspace",
        preventDefault() {},
        type: "keydown",
    });
    assert.equal(editableBlock.children[3].arguments[0].value, "0");

    // Backspace again at depth 0 removes the empty item.
    mountEditor({ entryIndex: 3, field: "text" });
    const inputsForDelete = listEl.querySelectorAll("input.text-input");
    inputsForDelete[3].selectionStart = 0;
    inputsForDelete[3].selectionEnd = 0;
    inputsForDelete[3].dispatchEvent({
        isComposing: false,
        key: "Backspace",
        preventDefault() {},
        type: "keydown",
    });
    assert.equal(editableBlock.children.filter((m) => m.name === "item").length, 3);

    // Quick-add buttons (+ Bullet, + Numbered, + Task) append typed items inheriting last item's depth.
    mountEditor({ entryIndex: 0, field: "text" });
    const addTaskButton = listEl.querySelector('button[data-list-add-kind="unchecked"]');
    assert.ok(addTaskButton, "list editor footer must render + Task quick-add button");
    assert.equal(addTaskButton.textContent, "+ Task");
    addTaskButton.dispatchEvent({ type: "click" });
    const addedItems = editableBlock.children.filter((m) => m.name === "item");
    assert.equal(addedItems.length, 4);
    assert.deepEqual(addedItems[3].arguments, [
        { kind: "bare", value: "1" },
        { kind: "bare", value: "unchecked" },
        { kind: "quoted", value: "" },
    ]);

    // Shift+Enter on checked row 1 spawns an unchecked task at the same depth 0.
    mountEditor({ entryIndex: 1, field: "text" });
    listEl.querySelectorAll("input.text-input")[1].dispatchEvent({
        isComposing: false,
        key: "Enter",
        preventDefault() {},
        shiftKey: true,
        type: "keydown",
    });
    assert.equal(editableBlock.children.filter((m) => m.name === "item").length, 5);
    assert.equal(editableBlock.children[2].arguments[0].value, "0");
    assert.equal(editableBlock.children[2].arguments[1].value, "unchecked");
    assert.equal(editableBlock.children[2].arguments[2].value, "");

    // Formatting toolbar applies to focused input and unknown fields survive losslessly.
    mountEditor({ entryIndex: 0, field: "text" });
    assert.equal(typeof formatHandler, "function");
    formatHandler("bold");
    assert.equal(formattedTarget?.kind, "bold");
    assert.equal(
        getBlockFieldString(editableBlock, "x_extra", ""),
        "preserve-me",
        "list editor must preserve unrecognized fields losslessly (NOM-EXT-001)"
    );
    assert.ok(dirtyCount > 0);
    assert.ok(rerenderHints.length > 0);

    const singleItemBlock = makeBlock("list", "lStEmpty", [
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Only item" },
            ],
            kind: "field",
            name: "item",
        },
    ]);
    let emptyFocusTarget = null;
    listEl.setPluginContext({
        nom: {
            block: singleItemBlock,
            globalObject,
            isEditing: true,
            onDirtyChange() {},
            onRegisterFocusTarget(target) {
                emptyFocusTarget = target;
            },
            onRerender() {},
            readOnly: false,
        },
    });
    listEl.querySelector('button[aria-label="Remove list item"]').dispatchEvent({ type: "click" });
    assert.equal(singleItemBlock.children.filter((m) => m.name === "item").length, 0);
    listEl.setPluginContext({
        nom: {
            block: singleItemBlock,
            globalObject,
            isEditing: true,
            onRegisterFocusTarget(target) {
                emptyFocusTarget = target;
            },
            readOnly: false,
        },
    });
    assert.equal(
        emptyFocusTarget?.textContent,
        "+ Bullet",
        "empty list editor must register + Bullet quick-add button as focus target"
    );

    // Indenting a parent whose descendant is already at max depth 6 must be blocked to avoid flattening.
    const maxDepthSubtreeBlock = makeBlock("list", "lStMax", [
        {
            arguments: [
                { kind: "bare", value: "5" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Sibling 5" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "5" },
                { kind: "bare", value: "unchecked" },
                { kind: "quoted", value: "Parent 5" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "6" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Child 6" },
            ],
            kind: "field",
            name: "item",
        },
    ]);
    listEl.setPluginContext({
        nom: {
            block: maxDepthSubtreeBlock,
            globalObject,
            isEditing: true,
            onDirtyChange() {},
            onRerender() {},
            readOnly: false,
        },
    });
    const indentButtons = listEl.querySelectorAll('button[aria-label="Indent list item"]');
    assert.equal(
        indentButtons[1].disabled,
        true,
        "Indent button must be disabled when any descendant in the subtree is already at depth 6"
    );
    let blockedTabPrevented = false;
    listEl.querySelectorAll("input.text-input")[1].dispatchEvent({
        isComposing: false,
        key: "Tab",
        preventDefault() {
            blockedTabPrevented = true;
        },
        shiftKey: false,
        type: "keydown",
    });
    assert.equal(blockedTabPrevented, false);
    assert.equal(maxDepthSubtreeBlock.children[1].arguments[0].value, "5");
    assert.equal(maxDepthSubtreeBlock.children[2].arguments[0].value, "6");

    // Removing a parent item with multiple nested grandchildren promotes the whole subtree uniformly.
    const removeParentBlock = makeBlock("list", "lStPromote", [
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Root A" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "unchecked" },
                { kind: "quoted", value: "Child 1" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "2" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Grandchild 1a" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "2" },
                { kind: "bare", value: "checked" },
                { kind: "quoted", value: "Grandchild 1b" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "Root B" },
            ],
            kind: "field",
            name: "item",
        },
    ]);
    listEl.setPluginContext({
        nom: {
            block: removeParentBlock,
            globalObject,
            isEditing: true,
            onDirtyChange() {},
            onRerender() {},
            readOnly: false,
        },
    });
    listEl.querySelectorAll('button[aria-label="Remove list item"]')[1].dispatchEvent({ type: "click" });
    const remainingDepths = removeParentBlock.children
        .filter((member) => member.name === "item")
        .map(
            (member) =>
                `${member.arguments[0].value}:${member.arguments[1].value}:${member.arguments[2].value}`
        );
    assert.deepEqual(
        remainingDepths,
        [
            "0:bullet:Root A",
            "1:ordered:Grandchild 1a",
            "1:checked:Grandchild 1b",
            "0:bullet:Root B",
        ],
        "removing a parent must promote both sibling grandchildren uniformly to depth 1 while preserving kinds"
    );

    // formatListBlockDisplayText formats mixed nested trees with Doc2Flow markers and checkbox states.
    const mixedCopyBlock = makeBlock("list", "lStCopy", [
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "unchecked" },
                { kind: "quoted", value: "**Unpack** hardware" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Plug port 1" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "1" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Plug port 2" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "4" },
                { kind: "bare", value: "ordered" },
                { kind: "quoted", value: "Deep clamped roman" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "checked" },
                { kind: "quoted", value: "Power-on test" },
            ],
            kind: "field",
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: "General note" },
            ],
            kind: "field",
            name: "item",
        },
    ]);
    assert.equal(
        formatListBlockDisplayText(mixedCopyBlock, new Map()),
        "- [ ] Unpack hardware\n  a. Plug port 1\n  b. Plug port 2\n    i. Deep clamped roman\n- [x] Power-on test\n- General note"
    );

    // Quick-add and Shift+Enter enforce the live 256-item cap even on repeated events before rerender.
    const cappedChildren = [];
    for (let index = 0; index < 255; index += 1) {
        cappedChildren.push({
            arguments: [
                { kind: "bare", value: "0" },
                { kind: "bare", value: "bullet" },
                { kind: "quoted", value: `Item ${index}` },
            ],
            kind: "field",
            name: "item",
        });
    }
    const cappedBlock = makeBlock("list", "lStCap", cappedChildren);
    listEl.setPluginContext({
        nom: {
            block: cappedBlock,
            globalObject,
            isEditing: true,
            onDirtyChange() {},
            onRerender() {},
            readOnly: false,
        },
    });
    const cappedAddButton = listEl.querySelector('button[data-list-add-kind="bullet"]');
    cappedAddButton.dispatchEvent({ type: "click" });
    cappedAddButton.dispatchEvent({ type: "click" });
    listEl.querySelectorAll("input.text-input")[0].dispatchEvent({
        isComposing: false,
        key: "Enter",
        preventDefault() {},
        shiftKey: true,
        type: "keydown",
    });
    assert.equal(
        cappedBlock.children.filter((member) => member.name === "item").length,
        256,
        "repeated quick-add and Shift+Enter calls before rerender must never exceed MAX_LIST_ITEMS (256)"
    );
});

test("<stratomicon-divider-block> renders resting <hr>, opens edit frame in Edit mode with focus target, and preserves NOM-EXT-001", () => {
    const documentObject = createMockDocument();
    const globalObject = {
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    };
    registerCoreNomComponents(globalObject);

    const dividerBlock = makeBlock("divider", "dIv1", [
        { arguments: [{ kind: "quoted", value: "keep-divider-ext" }], kind: "field", name: "x_meta" },
    ]);
    const dividerEl = documentObject.createElement("stratomicon-divider-block");
    let startEditCalls = 0;
    dividerEl.setPluginContext({
        nom: {
            block: dividerBlock,
            globalObject,
            isEditing: false,
            onStartEdit() {
                startEditCalls += 1;
            },
            readOnly: true,
        },
    });
    assert.ok(dividerEl.querySelector("hr.divider-block-rule"), "divider must render semantic <hr>");
    dividerEl.querySelector(".divider-block-surface")?.dispatchEvent({
        stopPropagation() {},
        type: "click",
    });
    assert.equal(startEditCalls, 0, "divider must not trigger edit in Display mode");

    // Resting Edit mode triggers edit on click and Enter.
    dividerEl.updateNomContext({
        block: dividerBlock,
        globalObject,
        isEditing: false,
        onStartEdit() {
            startEditCalls += 1;
        },
        readOnly: false,
    });
    const surface = dividerEl.querySelector(".divider-block-surface");
    assert.ok(surface, "resting divider must render .divider-block-surface");
    surface.dispatchEvent({ stopPropagation() {}, type: "click" });
    assert.equal(startEditCalls, 1, "clicking resting divider in Edit mode must open edit frame");

    // Expanded edit mode registers a focus target and keeps <hr> preview + unknown fields intact.
    let registeredFocus = null;
    let commitCalls = 0;
    let cancelCalls = 0;
    dividerEl.updateNomContext({
        block: dividerBlock,
        globalObject,
        isEditing: true,
        onCancelInline() {
            cancelCalls += 1;
        },
        onCommitInline() {
            commitCalls += 1;
        },
        onRegisterFocusTarget(target) {
            registeredFocus = target;
        },
        readOnly: false,
    });
    assert.ok(dividerEl.querySelector("hr.divider-block-rule"), "edit view must show <hr> preview");
    assert.ok(registeredFocus, "divider edit view must register a focus target for keyboard/blur close");
    registeredFocus.dispatchEvent({ key: "Enter", preventDefault() {}, type: "keydown" });
    registeredFocus.dispatchEvent({ key: "Escape", preventDefault() {}, type: "keydown" });
    assert.equal(commitCalls, 1);
    assert.equal(cancelCalls, 1);
    assert.equal(
        getBlockFieldString(dividerBlock, "x_meta", ""),
        "keep-divider-ext",
        "divider must preserve unrecognized fields losslessly (NOM-EXT-001)"
    );
});

test("explicit block link labels omit :blockId suffix, NOM-LEX-003 property keys validate cleanly, and external links render with click/context-menu actions", () => {
    const documentObject = createMockDocument();
    registerCoreNomComponents({
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    });
    const entityLookup = new Map([
        [WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, titlePlain: "Welcome Guide" }],
    ]);

    // 1. Explicit label omits :blockId while unlabeled block link keeps :blockId; tooltip always preserves :blockId.
    const openedExternal = [];
    const navigated = [];
    const fragment = renderInlineFragment(
        documentObject,
        `**[[${WELCOME_ENTITY_ID}:b1|Custom Label]]** [[${WELCOME_ENTITY_ID}:b2]] *[Docs](https://example.com/spec)* [Folder](/home/user/docs)`,
        entityLookup,
        (targetId, blockId) => navigated.push({ blockId, targetId }),
        {
            onOpenExternalLink(kind, target, options) {
                openedExternal.push({ kind, label: options?.label ?? null, target });
                return true;
            },
        }
    );
    const host = documentObject.createElement("div");
    host.appendChild(fragment);

    const strongNode = host.querySelector("strong");
    assert.ok(strongNode, "bold span must render as <strong>");
    const customChip = strongNode.querySelector(".nom-link");
    assert.ok(customChip, "nested [[...]] inside bold must render as .nom-link inside <strong>");
    assert.equal(customChip.textContent, "Custom Label", "explicit label must NOT append :b1");
    assert.equal(customChip.title, `${WELCOME_ENTITY_ID}:b1`, "tooltip must keep canonical entityId:blockId");

    const allInternalChips = host.querySelectorAll(".nom-link");
    assert.equal(allInternalChips.length, 2, "external links must NOT carry .nom-link class");
    assert.equal(allInternalChips[1].textContent, "Welcome Guide :b2");
    assert.equal(
        resolveLinkDisplayText({ blockId: "b1", label: "Custom Label", targetId: WELCOME_ENTITY_ID }, entityLookup),
        "Custom Label"
    );

    const emNode = host.querySelector("em");
    assert.ok(emNode, "italic span must render as <em>");
    const urlLink = emNode.querySelector("a.nom-external-link");
    assert.ok(urlLink, "URL inside italic must render as <a class='nom-external-link'> inside <em>");
    assert.equal(urlLink.getAttribute("href"), "https://example.com/spec");
    assert.equal(urlLink.getAttribute("rel"), "noopener noreferrer");
    assert.equal(urlLink.textContent, "Docs");
    assert.equal(urlLink.dataset.externalLinkKind, "url");
    assert.equal(urlLink.dataset.externalLinkTarget, "https://example.com/spec");

    const localLink = host.querySelector(".nom-local-path-link");
    assert.ok(localLink, "local path link must render as span.nom-local-path-link");
    assert.equal(localLink.tagName, "SPAN");
    assert.equal(localLink.getAttribute("role"), "link");
    assert.equal(localLink.textContent, "Folder");

    // Click and keyboard activation invoke onOpenExternalLink, while active text selection suppresses click.
    urlLink.dispatchEvent({ preventDefault() {}, stopPropagation() {}, type: "click" });
    localLink.dispatchEvent({ stopPropagation() {}, type: "click" });
    localLink.dispatchEvent({ key: "Enter", preventDefault() {}, stopPropagation() {}, type: "keydown" });
    documentObject.getSelection = () => ({ isCollapsed: false, toString: () => "Docs" });
    urlLink.dispatchEvent({ preventDefault() {}, stopPropagation() {}, type: "click" });
    documentObject.getSelection = () => ({ isCollapsed: true, toString: () => "" });
    assert.deepEqual(openedExternal, [
        { kind: "url", label: "Docs", target: "https://example.com/spec" },
        { kind: "local_path", label: "Folder", target: "/home/user/docs" },
        { kind: "local_path", label: "Folder", target: "/home/user/docs" },
    ]);
    assert.equal(navigated.length, 0);

    // 2. Display-mode context menu on URL and local-path links.
    const textBlock = makeBlock("text", "tXtE", [
        { arguments: [{ kind: "quoted", value: "[Docs](https://example.com/spec) [Folder](/home/user/docs)" }], name: "body" },
    ]);
    const card = documentObject.createElement("section");
    card.className = "block-card";
    card.dataset.blockId = "tXtE";
    card.appendChild(urlLink);
    card.appendChild(localLink);
    const contextOpened = [];
    const contextCopied = [];
    const baseContext = {
        actions: {
            copyText(text, label) {
                contextCopied.push({ label, text });
            },
            navigateLink() {},
            openExternalLink(kind, target, label) {
                contextOpened.push({ kind, label, target });
            },
            setEditMode() {},
            setRawMode() {},
        },
        pane: {
            activeDetail: {
                file: { deleted: [], entity: { blocks: [textBlock], directive: "document", fields: [], id: WELCOME_ENTITY_ID }, nomVersion: "1.0.0" },
            },
            draftFile: null,
            editMode: false,
            paneId: "win-1",
            rawMode: false,
        },
        paneId: "win-1",
        state: { entityLookup },
    };
    const urlMenu = resolveContextMenuItems(urlLink, baseContext);
    assert.ok(urlMenu.some((item) => item.label === "Open link"));
    assert.ok(urlMenu.some((item) => item.label === "Copy URL"));
    assert.ok(urlMenu.some((item) => item.label === "Copy link text"));
    urlMenu.find((item) => item.label === "Open link").onSelect();
    urlMenu.find((item) => item.label === "Copy URL").onSelect();

    const localMenu = resolveContextMenuItems(localLink, baseContext);
    assert.ok(localMenu.some((item) => item.label === "Reveal in file manager"));
    assert.ok(localMenu.some((item) => item.label === "Copy path"));
    assert.ok(localMenu.some((item) => item.label === "Copy link text"));
    localMenu.find((item) => item.label === "Reveal in file manager").onSelect();
    localMenu.find((item) => item.label === "Copy path").onSelect();
    assert.deepEqual(contextOpened, [
        { kind: "url", label: "Docs", target: "https://example.com/spec" },
        { kind: "local_path", label: "Folder", target: "/home/user/docs" },
    ]);
    assert.deepEqual(contextCopied, [
        { label: "URL", text: "https://example.com/spec" },
        { label: "path", text: "/home/user/docs" },
    ]);

    // 3. NOM-LEX-003 property key parity in isValidDirectiveName, properties editor, and draft validation.
    for (const validKey of ["Status", "_private", "Due_Date", "Display-Name", "Acme::Field_1", "_ns::_key"]) {
        assert.equal(isValidDirectiveName(validKey), true, `NOM-LEX-003 must accept ${validKey}`);
    }
    for (const invalidKey of ["", "7z", "-leading", "Bad Key", "a:b", "a::b::c"]) {
        assert.equal(isValidDirectiveName(invalidKey), false, `NOM-LEX-003 must reject ${invalidKey}`);
    }
    const propsBlock = makeBlock("properties", "pRpN", [
        { arguments: [{ kind: "quoted", value: "Ready" }], name: "Status" },
        { arguments: [{ kind: "quoted", value: "Hidden" }], name: "_private" },
    ]);
    const propsEl = documentObject.createElement("stratomicon-properties-block");
    propsEl.setPluginContext({
        nom: { block: propsBlock, isEditing: true, onDirtyChange() {}, readOnly: false },
    });
    const keyInputs = propsEl.querySelectorAll(".prop-key-input");
    assert.equal(keyInputs.length, 2);
    assert.equal(keyInputs[0].classList.contains("input-invalid"), false, "Status key must not be marked invalid");
    assert.equal(keyInputs[1].classList.contains("input-invalid"), false, "_private key must not be marked invalid");
    const draftCheck = validateDraftNomFile({
        deleted: [],
        entity: { blocks: [propsBlock], directive: "document", fields: [], id: WELCOME_ENTITY_ID },
        nomVersion: "1.0.0",
    });
    assert.equal(draftCheck.valid, true, "draft validation must accept NOM-LEX-003 property keys");
});

test("renderInlineFragment renders strikethrough <del> and highlight <mark.nom-highlight> with nested links and literal guards", () => {
    const documentObject = createMockDocument();
    const entityLookup = new Map([
        [WELCOME_ENTITY_ID, { id: WELCOME_ENTITY_ID, titlePlain: "Welcome Guide" }],
    ]);
    const navigated = [];
    const openedExternal = [];

    const fragment = renderInlineFragment(
        documentObject,
        `~~old [[${WELCOME_ENTITY_ID}|Legacy]]~~ ==key [Spec](https://example.com/spec)== a == 1 and b == 2 \`~~code~~ ==code==\``,
        entityLookup,
        (targetId, blockId) => navigated.push({ blockId, targetId }),
        {
            onOpenExternalLink(kind, target, options) {
                openedExternal.push({ kind, label: options?.label ?? null, target });
                return true;
            },
        }
    );
    const host = documentObject.createElement("div");
    host.appendChild(fragment);

    const delNode = host.querySelector("del");
    assert.ok(delNode, "strikethrough span must render as <del>");
    const nestedInternalLink = delNode.querySelector(".nom-link");
    assert.ok(nestedInternalLink, "nested [[...]] inside strikethrough must render inside <del>");
    assert.equal(nestedInternalLink.textContent, "Legacy");
    nestedInternalLink.dispatchEvent({ stopPropagation() {}, type: "click" });
    assert.deepEqual(navigated, [{ blockId: null, targetId: WELCOME_ENTITY_ID }]);

    const markNode = host.querySelector("mark.nom-highlight");
    assert.ok(markNode, "highlight span must render as <mark class='nom-highlight'>");
    const nestedExternalLink = markNode.querySelector("a.nom-external-link");
    assert.ok(nestedExternalLink, "nested URL inside highlight must render inside <mark>");
    assert.equal(nestedExternalLink.textContent, "Spec");
    nestedExternalLink.dispatchEvent({ preventDefault() {}, stopPropagation() {}, type: "click" });
    assert.deepEqual(openedExternal, [
        { kind: "url", label: "Spec", target: "https://example.com/spec" },
    ]);

    assert.equal(host.querySelectorAll("mark.nom-highlight").length, 1, "a == 1 and b == 2 must not render <mark>");
    assert.equal(host.querySelector("code")?.textContent, "~~code~~ ==code==");
});
