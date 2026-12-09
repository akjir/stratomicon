// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and component tests for `nom_ast_helpers.js` (`STRAT-DOC-008` template instantiation,
 * Base62 ID allocation, schema scaffolding), `schema_form_view.js` (ruleset-only external plugin
 * entities and `NOM-EXT-001` preservation), and `block_components.js` (all 7 core Web Components).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerCoreNomComponents } from "../../plugins/core/app-base/ui/block_components.js";
import {
    allocateBase62BlockId,
    getBlockFieldBool,
    getBlockFieldInt,
    getBlockFieldString,
    getDirectFieldString,
    getEntityTags,
    instantiateTemplateRequest,
    isValidBlockId,
    scaffoldBlockFromRule,
    scaffoldEntityRequest,
} from "../../plugins/core/app-base/ui/nom_ast_helpers.js";
import {
    renderGenericBlockView,
    renderGenericEntityView,
} from "../../plugins/core/app-base/ui/schema_form_view.js";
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
                appliesTo: { directives: ["acme_board"], kind: "explicit" },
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
                directive: "acme_board",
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
            directive: "acme_board",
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
            directive: "acme_board",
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

test("block_components registers all 8 STRAT-PLUGIN 0.3.0 core Web Components with NOM-EXT-001 and template instantiation", () => {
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
        "stratomicon-checklist-block",
        "stratomicon-callout-block",
        "stratomicon-code-block",
    ];
    for (const tagName of expectedTags) {
        assert.ok(
            documentObject.customElements.get(tagName),
            `Core component ${tagName} must be registered`
        );
    }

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

    // 5. <stratomicon-text-block>, <stratomicon-properties-block>, <stratomicon-checklist-block> mount cleanly.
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

    const checkEl = documentObject.createElement("stratomicon-checklist-block");
    let mutatedChecklist = null;
    checkEl.setPluginContext({
        nom: {
            block: makeBlock("checklist", "cHk1", [
                {
                    arguments: [
                        { kind: "bare", value: "false" },
                        { kind: "quoted", value: "Verify tests" },
                    ],
                    name: "item",
                },
            ]),
            isEditing: false,
            onMutateBlock(nextBlock) {
                mutatedChecklist = nextBlock;
            },
            readOnly: true,
        },
    });
    checkEl.querySelector('input[type="checkbox"]').dispatchEvent({ type: "change" });
    assert.ok(mutatedChecklist);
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
