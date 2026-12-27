// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and component tests for `nom_ast_helpers.js` (`STRAT-DOC-008` template instantiation,
 * Base62 ID allocation, schema scaffolding), `schema_form_view.js` (ruleset-only external plugin
 * entities and `NOM-EXT-001` preservation), and `block_components.js` (all 8 core Web Components).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { registerCoreNomComponents } from "../../plugins/core/app-docs/ui/block_components.js";
import { validateNomStringControl } from "../../plugins/core/app-docs/ui/block_ui_helpers.js";
import { resolveContextMenuItems } from "../../plugins/core/app-docs/ui/context_menu_items.js";
import { mountDisplayBlockCard } from "../../plugins/core/app-docs/ui/display_block_frame.js";
import { validateDraftNomFile } from "../../plugins/core/app-docs/ui/editor_model.js";
import { startInlineEdit } from "../../plugins/core/app-docs/ui/inline_edit_session.js";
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

test("resting checklist supports rapid multi-item toggles and reverts checkbox state when onMutateBlock fails or rejects", async () => {
    const documentObject = createMockDocument();
    registerCoreNomComponents({
        HTMLElement: MockElement,
        customElements: documentObject.customElements,
    });

    const checklistBlock = makeBlock("checklist", "cHkR", [
        {
            arguments: [
                { kind: "bare", value: "false" },
                { kind: "quoted", value: "First item" },
            ],
            name: "item",
        },
        {
            arguments: [
                { kind: "bare", value: "false" },
                { kind: "quoted", value: "Second item" },
            ],
            name: "item",
        },
    ]);

    const mutations = [];
    const checkEl = documentObject.createElement("stratomicon-checklist-block");
    checkEl.setPluginContext({
        nom: {
            block: checklistBlock,
            isEditing: false,
            onMutateBlock(nextBlock) {
                mutations.push(nextBlock);
                return true;
            },
            readOnly: false,
        },
    });

    const checkboxes = checkEl.querySelectorAll('input[type="checkbox"]');
    assert.equal(checkboxes.length, 2);

    // Rapid toggles on both items before re-render must preserve BOTH toggles.
    checkboxes[0].dispatchEvent({ type: "change" });
    checkboxes[1].dispatchEvent({ type: "change" });
    assert.equal(mutations.length, 2);
    assert.equal(
        mutations[1].children[0].arguments[0].value,
        "true",
        "Second rapid toggle must preserve first item toggled state"
    );
    assert.equal(mutations[1].children[1].arguments[0].value, "true");

    // Rapid second toggle on item 0 must flip back to false instead of sticking on true.
    checkboxes[0].dispatchEvent({ type: "change" });
    assert.equal(mutations.length, 3);
    assert.equal(mutations[2].children[0].arguments[0].value, "false");
    assert.equal(checkboxes[0].checked, false);

    // Synchronous false return reverts checkbox.checked and row done class.
    checkEl.updateNomContext({
        block: checklistBlock,
        isEditing: false,
        onMutateBlock() {
            return false;
        },
        readOnly: false,
    });
    const syncRevertCheckbox = checkEl.querySelectorAll('input[type="checkbox"]')[0];
    syncRevertCheckbox.dispatchEvent({ type: "change" });
    assert.equal(
        syncRevertCheckbox.checked,
        false,
        "Checkbox must revert when onMutateBlock returns false"
    );

    // Rejected promise reverts checkbox.checked asynchronously.
    checkEl.updateNomContext({
        block: checklistBlock,
        isEditing: false,
        onMutateBlock() {
            return Promise.reject(new Error("disk write failed"));
        },
        readOnly: false,
    });
    const asyncRevertCheckbox = checkEl.querySelectorAll('input[type="checkbox"]')[0];
    asyncRevertCheckbox.dispatchEvent({ type: "change" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
        asyncRevertCheckbox.checked,
        false,
        "Checkbox must revert when onMutateBlock rejects"
    );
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
