// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for STRAT-DOC-008 template UX:
 * - Single-pass placeholder expansion (built-in date/time/ISO-week/offset/title/folder/template/cursor)
 * - Escaping (`\{{...}}`), unrecognized literal preservation, and verbatim `code.body` exemption
 * - Custom `{{prompt:Label|default}}` extraction, deduplication, and prototype-safe substitution
 * - Per-template `default_folder` and `title_pattern` validation and resolution
 * - Applying templates to existing entities (`append`/`prepend`/`replace`, tombstone safety, tags, provenance)
 * - Reverse authoring ("Save active document as template" with full vs structure-only modes)
 */

import assert from "node:assert/strict";
import test from "node:test";

import { resolveContextMenuItems } from "../../plugins/core/app-docs/ui/context_menu_items.js";
import {
    findBlockRuleForEntityNode,
    getBlockDirectFields,
    getBlockFieldString,
    getDirectFieldString,
    getEntityAliases,
    getEntityTags,
    instantiateTemplateRequest,
} from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import {
    applyTemplateToEntityFile,
    buildTemplateFromEntity,
    expandTemplateString,
    extractTemplatePrompts,
    instantiateTemplateWithMeta,
    resolveTemplateDefaults,
    validateTemplateDefaultFolder,
} from "../../plugins/core/app-docs/ui/template_engine.js";
import {
    TASK_TEMPLATE_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createDefaultActiveSchema,
    createFakeTransport,
    expandFileTreeFolder,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

const FIXED_LOCAL_DATE = new Date(2026, 11, 27, 9, 5, 30); // 2026-12-27 09:05:30 local (Sunday, ISO 2026-W52)

function makeTemplateDetail(overrides = {}) {
    const entityFields = overrides.fields ?? [
        { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
        { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
        { arguments: [{ kind: "quoted", value: "Structured meeting notes" }], name: "description" },
        { arguments: [{ kind: "quoted", value: "meeting" }], name: "tags" },
        { arguments: [{ kind: "quoted", value: "meetings/{{year}}/{{month}}" }], name: "default_folder" },
        { arguments: [{ kind: "quoted", value: "{{date}} {{prompt:Topic|Weekly Sync}}" }], name: "title_pattern" },
    ];
    const blocks = overrides.blocks ?? [
        makeBlock("properties", "tpl-props", [
            { arguments: [{ kind: "quoted", value: "{{date}}" }], name: "created" },
            { arguments: [{ kind: "quoted", value: "{{date+7d}}" }], name: "follow_up" },
            { arguments: [{ kind: "quoted", value: "{{prompt:Owner|Team}}" }], name: "owner" },
            { arguments: [{ kind: "quoted", value: "{{folder}}" }], name: "location" },
        ]),
        makeBlock("heading", "tpl-head", [
            { arguments: [{ kind: "bare", value: "2" }], name: "level" },
            { arguments: [{ kind: "quoted", value: "{{title}} ({{week}})" }], name: "text" },
        ]),
        makeBlock("text", "tpl-body", [
            {
                arguments: [
                    {
                        kind: "quoted",
                        value: "Notes for {{prompt:Topic|Weekly Sync}} on {{weekday}} {{time}} from {{template}}. Literal \\{{date}} and {{unknown_var}}.{{cursor}}",
                    },
                ],
                name: "body",
            },
        ]),
        makeBlock("code", "tpl-code", [
            { arguments: [{ kind: "quoted", value: "handlebars" }], name: "language" },
            {
                arguments: [{ kind: "quoted", value: "<h1>{{title}} - {{date}} - {{prompt:Owner}}</h1>" }],
                name: "body",
            },
        ]),
    ];
    return {
        backlinks: overrides.backlinks ?? [],
        file: {
            deleted: [],
            entity: {
                blocks,
                directive: "template",
                fields: entityFields,
                id: overrides.id ?? "9tPlMeEt01",
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: "",
        relativePath: overrides.relativePath ?? "templates/Meeting.nom",
        revision: "sha256:tpl-rev-1",
        rulesetErrors: [],
        title: overrides.title ?? "Meeting",
    };
}

function makeExistingDocumentDetail(overrides = {}) {
    return {
        backlinks: [],
        file: {
            deleted: overrides.deleted ?? [
                { blockId: "dEl001", deletedAt: "2026-12-26T00:00:00Z" },
            ],
            entity: {
                blocks: overrides.blocks ?? [
                    makeBlock("text", "exTxt1", [
                        { arguments: [{ kind: "quoted", value: "Existing paragraph." }], name: "body" },
                    ]),
                ],
                directive: overrides.directive ?? "document",
                fields: overrides.fields ?? [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                    { arguments: [{ kind: "quoted", value: "existing" }], name: "tags" },
                    { arguments: [{ kind: "quoted", value: "Old Alias" }], name: "aliases" },
                    { arguments: [{ kind: "bare", value: "keep_me" }], name: "custom_extra" },
                ],
                id: overrides.id ?? "4dOcExIs01",
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: "",
        relativePath: overrides.relativePath ?? "projects/Existing note.nom",
        revision: "sha256:doc-rev-1",
        rulesetErrors: [],
        title: overrides.title ?? "Existing note",
    };
}

test("expandTemplateString resolves built-in tokens, offsets, prompts, escapes, and preserves unknown tokens", () => {
    const utcExpected = [
        String(FIXED_LOCAL_DATE.getUTCFullYear()).padStart(4, "0"),
        "-",
        String(FIXED_LOCAL_DATE.getUTCMonth() + 1).padStart(2, "0"),
        "-",
        String(FIXED_LOCAL_DATE.getUTCDate()).padStart(2, "0"),
        "T",
        String(FIXED_LOCAL_DATE.getUTCHours()).padStart(2, "0"),
        ":",
        String(FIXED_LOCAL_DATE.getUTCMinutes()).padStart(2, "0"),
        ":",
        String(FIXED_LOCAL_DATE.getUTCSeconds()).padStart(2, "0"),
        "Z",
    ].join("");

    const result = expandTemplateString(
        "Title={{title}}|Date={{date}}|Time={{time}}|DT={{datetime}}|UTC={{utc}}|Y={{year}}|M={{month}}|D={{day}}|WD={{weekday}}|WK={{week}}|Plus={{date+5d}}|Minus={{date-2d}}|Folder={{folder}}|Tpl={{template}}|Prompt={{prompt:Owner|Fallback}}|Esc=\\{{date}}|Unknown={{nope}}|Nested={{foo {{date}}}}|Cursor={{cursor}}",
        {
            folder: "projects/q4",
            now: FIXED_LOCAL_DATE,
            promptValues: { Owner: "Alice" },
            templateTitle: "Meeting",
            title: "Architecture Review",
        }
    );

    assert.equal(result.hasCursor, true, "must detect {{cursor}} marker");
    assert.equal(
        result.value,
        `Title=Architecture Review|Date=2026-12-27|Time=09:05|DT=2026-12-27 09:05|UTC=${utcExpected}|Y=2026|M=12|D=27|WD=Sunday|WK=2026-W52|Plus=2027-01-01|Minus=2026-12-25|Folder=projects/q4|Tpl=Meeting|Prompt=Alice|Esc={{date}}|Unknown={{nope}}|Nested={{foo 2026-12-27}}|Cursor=`
    );

    // Prototype keys in promptValues must never leak Object.prototype properties.
    const protoSafe = expandTemplateString("{{prompt:constructor|safe}} {{prompt:__proto__|none}}", {
        now: FIXED_LOCAL_DATE,
        promptValues: {},
    });
    assert.equal(protoSafe.value, "safe none");

    // Out-of-range day offset remains literal verbatim text.
    const outOfRange = expandTemplateString("{{date+9999d}} {{date+0d}}", {
        now: FIXED_LOCAL_DATE,
    });
    assert.equal(outOfRange.value, "{{date+9999d}} {{date+0d}}");
});

test("extractTemplatePrompts collects unique prompt variables in declaration order and skips code.body", () => {
    const templateDetail = makeTemplateDetail({
        blocks: [
            makeBlock("text", "b1", [
                {
                    arguments: [
                        {
                            kind: "quoted",
                            value: "{{prompt:Owner}} meets {{prompt:Client|Acme}} about {{prompt:Topic}} and \\{{prompt:Escaped}}",
                        },
                    ],
                    name: "body",
                },
            ]),
            makeBlock("code", "b2", [
                { arguments: [{ kind: "quoted", value: "js" }], name: "language" },
                { arguments: [{ kind: "quoted", value: "const x = '{{prompt:IgnoredInCode}}';" }], name: "body" },
            ]),
        ],
    });

    const prompts = extractTemplatePrompts(templateDetail);
    assert.deepEqual(
        prompts,
        [
            { defaultValue: "Weekly Sync", label: "Topic" },
            { defaultValue: "", label: "Owner" },
            { defaultValue: "Acme", label: "Client" },
        ],
        "must extract unique prompts from title_pattern/tags/blocks in order and ignore escaped and code.body prompts"
    );
});

test("validateTemplateDefaultFolder and resolveTemplateDefaults enforce path safety and expand date/prompt placeholders", () => {
    assert.equal(validateTemplateDefaultFolder("").valid, true);
    assert.equal(validateTemplateDefaultFolder("journal/{{year}}/{{month}}").valid, true);
    assert.equal(validateTemplateDefaultFolder("projects/{{prompt:Client}}").valid, true);
    assert.equal(validateTemplateDefaultFolder("../escape").valid, false);
    assert.equal(validateTemplateDefaultFolder("foo/./bar").valid, false);
    assert.equal(validateTemplateDefaultFolder("bad:colon").valid, false);
    assert.equal(validateTemplateDefaultFolder("bad//double").valid, false);

    const templateDetail = makeTemplateDetail();
    const resolved = resolveTemplateDefaults(templateDetail, {
        now: FIXED_LOCAL_DATE,
        promptValues: { Topic: "Q4 Roadmap" },
    });
    assert.equal(resolved.defaultFolder, "meetings/2026/12");
    assert.equal(resolved.titlePattern, "2026-12-27 Q4 Roadmap");
    assert.equal(resolved.targetEntity, "document");
});

test("instantiateTemplateWithMeta expands placeholders, skips code.body, strips template metadata, and reports cursorBlockId", () => {
    const schema = createDefaultActiveSchema();
    const templateDetail = makeTemplateDetail({
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
            { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
            { arguments: [{ kind: "quoted", value: "Structured meeting notes" }], name: "description" },
            { arguments: [{ kind: "quoted", value: "meeting" }, { kind: "quoted", value: "y/{{year}}" }], name: "tags" },
            { arguments: [{ kind: "quoted", value: "meetings/{{year}}/{{month}}" }], name: "default_folder" },
            { arguments: [{ kind: "quoted", value: "{{date}} {{prompt:Topic|Weekly Sync}}" }], name: "title_pattern" },
        ],
    });

    const outcome = instantiateTemplateWithMeta(
        templateDetail,
        schema,
        "2026-12-27 Sprint Review",
        "meetings/2026/12/2026-12-27 Sprint Review.nom",
        {
            now: FIXED_LOCAL_DATE,
            promptValues: { Owner: "Stefan", Topic: "Sprint Review" },
        }
    );

    const request = outcome.request;
    assert.equal(request.directive, "document");
    assert.equal(getDirectFieldString(request.fields, "doc_spec", ""), "0.1.0");
    assert.equal(getDirectFieldString(request.fields, "template", ""), "9tPlMeEt01");
    assert.equal(getDirectFieldString(request.fields, "default_folder", ""), "");
    assert.equal(getDirectFieldString(request.fields, "title_pattern", ""), "");
    assert.equal(getDirectFieldString(request.fields, "template_spec", ""), "");
    assert.equal(getDirectFieldString(request.fields, "description", ""), "");
    assert.deepEqual(getEntityTags(request.fields), ["meeting", "y/2026"]);

    assert.equal(request.blocks.length, 4);
    assert.equal(getBlockFieldString(request.blocks[0], "created", ""), "2026-12-27");
    assert.equal(getBlockFieldString(request.blocks[0], "follow_up", ""), "2027-01-03");
    assert.equal(getBlockFieldString(request.blocks[0], "owner", ""), "Stefan");
    assert.equal(getBlockFieldString(request.blocks[0], "location", ""), "meetings/2026/12");
    assert.equal(getBlockFieldString(request.blocks[1], "text", ""), "2026-12-27 Sprint Review (2026-W52)");
    assert.equal(
        getBlockFieldString(request.blocks[2], "body", ""),
        "Notes for Sprint Review on Sunday 09:05 from Meeting. Literal {{date}} and {{unknown_var}}."
    );
    assert.equal(outcome.cursorBlockId, request.blocks[2].id, "must return block ID that contained {{cursor}}");

    // Verbatim code.body MUST NOT expand placeholders.
    assert.equal(
        getBlockFieldString(request.blocks[3], "body", ""),
        "<h1>{{title}} - {{date}} - {{prompt:Owner}}</h1>",
        "code.body must stay strictly verbatim"
    );

    // Backward-compatible wrapper returns the same request shape.
    const wrapperRequest = instantiateTemplateRequest(
        templateDetail,
        schema,
        "2026-12-27 Sprint Review",
        "meetings/2026/12/2026-12-27 Sprint Review.nom",
        { now: FIXED_LOCAL_DATE, promptValues: { Owner: "Stefan", Topic: "Sprint Review" } }
    );
    assert.equal(wrapperRequest.blocks.length, 4);
    assert.equal(getBlockFieldString(wrapperRequest.blocks[0], "owner", ""), "Stefan");
});

test("applyTemplateToEntityFile supports append, prepend, replace, tombstone safety, tag merge, and preserves aliases/provenance", () => {
    const schema = createDefaultActiveSchema();
    const templateDetail = makeTemplateDetail();
    const existingDetail = makeExistingDocumentDetail();

    // 1. Append mode (default) preserves existing blocks, aliases, unknown fields, and merges tags.
    const appended = applyTemplateToEntityFile(existingDetail, templateDetail, schema, {
        mergeTags: true,
        mode: "append",
        now: FIXED_LOCAL_DATE,
        promptValues: { Owner: "Bob", Topic: "Design" },
    });
    assert.equal(appended.file.entity.id, "4dOcExIs01");
    assert.equal(appended.file.entity.directive, "document");
    assert.deepEqual(getEntityAliases(appended.file.entity.fields), ["Old Alias"]);
    assert.equal(getDirectFieldString(appended.file.entity.fields, "custom_extra", ""), "keep_me");
    assert.equal(getDirectFieldString(appended.file.entity.fields, "template", ""), "9tPlMeEt01");
    assert.deepEqual(getEntityTags(appended.file.entity.fields), ["existing", "meeting"]);
    assert.equal(appended.file.entity.blocks.length, 5);
    assert.equal(appended.file.entity.blocks[0].id, "exTxt1");
    assert.equal(getBlockFieldString(appended.file.entity.blocks[1], "location", ""), "projects");
    assert.equal(getBlockFieldString(appended.file.entity.blocks[2], "text", ""), "Existing note (2026-W52)");
    assert.equal(appended.cursorBlockId, appended.file.entity.blocks[3].id);
    for (const block of appended.file.entity.blocks.slice(1)) {
        assert.notEqual(block.id, "exTxt1");
        assert.notEqual(block.id, "dEl001", "must never reuse active deleted tombstone ID");
    }

    // 2. Prepend mode places template blocks before existing blocks and does NOT overwrite existing template provenance.
    const withProvenance = makeExistingDocumentDetail({
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
            { arguments: [{ kind: "bare", value: "1oRiGtPl01" }], name: "template" },
        ],
    });
    const prepended = applyTemplateToEntityFile(withProvenance, templateDetail, schema, {
        mergeTags: false,
        mode: "prepend",
        now: FIXED_LOCAL_DATE,
    });
    assert.equal(prepended.file.entity.blocks.length, 5);
    assert.equal(prepended.file.entity.blocks[4].id, "exTxt1");
    assert.equal(getDirectFieldString(prepended.file.entity.fields, "template", ""), "1oRiGtPl01");
    assert.deepEqual(getEntityTags(prepended.file.entity.fields), []);

    // 3. Replace mode replaces blocks while keeping entity identity and tombstones intact.
    const replaced = applyTemplateToEntityFile(existingDetail, templateDetail, schema, {
        mode: "replace",
        now: FIXED_LOCAL_DATE,
    });
    assert.equal(replaced.file.entity.blocks.length, 4);
    assert.equal(replaced.file.entity.blocks.some((block) => block.id === "exTxt1"), false);
    assert.deepEqual(replaced.file.deleted, [{ blockId: "dEl001", deletedAt: "2026-12-26T00:00:00Z" }]);

    // 4. Rejects incompatible target_entity directives.
    const incompatibleTemplate = makeTemplateDetail({
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
            { arguments: [{ kind: "bare", value: "acme::task" }], name: "target_entity" },
        ],
    });
    assert.throws(
        () => applyTemplateToEntityFile(existingDetail, incompatibleTemplate, schema),
        /compatible|target/i
    );
});

test("buildTemplateFromEntity converts a document into a template with full or structure-only content", () => {
    const schema = createDefaultActiveSchema();
    const sourceDetail = makeExistingDocumentDetail({
        blocks: [
            makeBlock("properties", "p1", [
                { arguments: [{ kind: "quoted", value: "active" }], name: "status" },
                { arguments: [{ kind: "quoted", value: "Alice" }], name: "owner" },
            ]),
            makeBlock("heading", "h1", [
                { arguments: [{ kind: "bare", value: "2" }], name: "level" },
                { arguments: [{ kind: "quoted", value: "Summary" }], name: "text" },
            ]),
            makeBlock("text", "t1", [
                { arguments: [{ kind: "quoted", value: "Detailed notes." }], name: "body" },
            ]),
            makeBlock("list", "l1", [
                {
                    arguments: [
                        { kind: "bare", value: "0" },
                        { kind: "bare", value: "checked" },
                        { kind: "quoted", value: "Ship release" },
                    ],
                    name: "item",
                },
                {
                    arguments: [
                        { kind: "bare", value: "1" },
                        { kind: "bare", value: "bullet" },
                        { kind: "quoted", value: "Keep bullet kind" },
                    ],
                    name: "item",
                },
                {
                    arguments: [
                        { kind: "bare", value: "1" },
                        { kind: "bare", value: "ordered" },
                        { kind: "quoted", value: "Keep ordered step" },
                    ],
                    name: "item",
                },
            ]),
            makeBlock("callout", "k1", [
                { arguments: [{ kind: "bare", value: "info" }], name: "tone" },
                { arguments: [{ kind: "quoted", value: "Context" }], name: "heading" },
                { arguments: [{ kind: "quoted", value: "Keep note." }], name: "body" },
            ]),
            makeBlock("code", "d1", [
                { arguments: [{ kind: "quoted", value: "rust" }], name: "language" },
                { arguments: [{ kind: "quoted", value: "fn main() {}" }], name: "body" },
            ]),
        ],
    });

    const fullTemplate = buildTemplateFromEntity(sourceDetail, schema, {
        clearContent: false,
        defaultFolder: "projects",
        description: "Project note blueprint",
        relativePath: "templates/Project note.nom",
        title: "Project note",
        titlePattern: "{{date}} Project",
    });
    assert.equal(fullTemplate.directive, "template");
    assert.equal(getDirectFieldString(fullTemplate.fields, "template_spec", ""), "0.1.0");
    assert.equal(getDirectFieldString(fullTemplate.fields, "target_entity", ""), "document");
    assert.equal(getDirectFieldString(fullTemplate.fields, "default_folder", ""), "projects");
    assert.equal(getDirectFieldString(fullTemplate.fields, "title_pattern", ""), "{{date}} Project");
    assert.equal(getDirectFieldString(fullTemplate.fields, "description", ""), "Project note blueprint");
    assert.equal(getDirectFieldString(fullTemplate.fields, "doc_spec", ""), "");
    assert.deepEqual(getEntityAliases(fullTemplate.fields), []);
    assert.deepEqual(getEntityTags(fullTemplate.fields), ["existing"]);
    assert.equal(getBlockFieldString(fullTemplate.blocks[2], "body", ""), "Detailed notes.");

    const structureOnly = buildTemplateFromEntity(sourceDetail, schema, {
        clearContent: true,
        relativePath: "templates/Project skeleton.nom",
        title: "Project skeleton",
    });
    const propFields = getBlockDirectFields(structureOnly.blocks[0]);
    assert.deepEqual(
        propFields.map((field) => [field.name, field.arguments[0]?.value]),
        [
            ["status", ""],
            ["owner", ""],
        ]
    );
    assert.equal(getBlockFieldString(structureOnly.blocks[1], "text", ""), "Summary");
    assert.equal(getBlockFieldString(structureOnly.blocks[2], "body", ""), "");
    assert.deepEqual(
        structureOnly.blocks[3].children.map((item) => item.arguments.map((arg) => arg.value)),
        [
            ["0", "unchecked", "Ship release"],
            ["1", "bullet", "Keep bullet kind"],
            ["1", "ordered", "Keep ordered step"],
        ]
    );
    assert.equal(getBlockFieldString(structureOnly.blocks[4], "heading", ""), "Context");
    assert.equal(getBlockFieldString(structureOnly.blocks[4], "body", ""), "");
    assert.equal(getBlockFieldString(structureOnly.blocks[5], "language", ""), "rust");
    assert.equal(getBlockFieldString(structureOnly.blocks[5], "body", ""), "");
});

test("app-docs full template UX: authoring card, New from template modal + prompts + open-existing, Apply template + Ctrl+Z undo, Save as template, and sidebar auto-fill", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({ enableEntityPatches: true });

    // Enrich the harness template with default_folder, title_pattern, {{prompt:...}}, {{date}}, {{cursor}}, and verbatim code block.
    const existingTaskTemplate = await transport.getEntity(TASK_TEMPLATE_ENTITY_ID);
    existingTaskTemplate.file.entity.fields.push(
        { arguments: [{ kind: "quoted", value: "tasks" }], name: "default_folder" },
        { arguments: [{ kind: "quoted", value: "{{date}} {{prompt:Topic|Sprint}}" }], name: "title_pattern" }
    );
    existingTaskTemplate.file.entity.blocks = [
        makeBlock("properties", "tPr1", [
            { arguments: [{ kind: "quoted", value: "{{date}}" }], name: "created" },
            { arguments: [{ kind: "quoted", value: "{{prompt:Owner|Team}}" }], name: "owner" },
        ]),
        makeBlock("text", "tTx1", [
            { arguments: [{ kind: "quoted", value: "Work on {{title}} ({{prompt:Topic|Sprint}}).{{cursor}}" }], name: "body" },
        ]),
        makeBlock("code", "tCd1", [
            { arguments: [{ kind: "quoted", value: "mustache" }], name: "language" },
            { arguments: [{ kind: "quoted", value: "{{title}} stays verbatim" }], name: "body" },
        ]),
    ];
    await transport.saveEntity(existingTaskTemplate.file, existingTaskTemplate.revision);

    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // 1. Open template in Edit mode: verify default_folder, title_pattern, Used by count, and placeholder chip insertion.
    expandFileTreeFolder(documentObject, "templates");
    const templateTreeButton = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === TASK_TEMPLATE_ENTITY_ID);
    assert.ok(templateTreeButton, "Template must appear in file tree");
    templateTreeButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const displayBlocks = documentObject.getElementById("display-blocks");
    assert.ok(
        displayBlocks.querySelector(".template-usage-pill"),
        "Template view must render usage count pill"
    );
    assert.ok(
        displayBlocks.querySelector(".template-defaults-summary"),
        "Template Display mode must summarize default_folder and title_pattern"
    );

    // Switch template to Edit mode and check authoring controls + placeholder chips.
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const defaultFolderInput = displayBlocks.querySelector(".template-default-folder-input");
    const titlePatternInput = displayBlocks.querySelector(".template-title-pattern-input");
    assert.equal(defaultFolderInput?.value, "tasks");
    assert.equal(titlePatternInput?.value, "{{date}} {{prompt:Topic|Sprint}}");

    // Clicking a placeholder chip while an input is focused inserts at caret.
    titlePatternInput.focus();
    titlePatternInput.selectionStart = titlePatternInput.value.length;
    titlePatternInput.selectionEnd = titlePatternInput.value.length;
    const weekChip = displayBlocks.querySelector('[data-template-placeholder="{{week}}"]');
    assert.ok(weekChip, "Template Edit mode must expose placeholder insert chips");
    weekChip.dispatchEvent({ type: "click" });
    assert.ok(
        titlePatternInput.value.endsWith("{{week}}"),
        "Clicking placeholder chip must insert token into active input"
    );

    // Invalid default_folder displays inline validation error and is not persisted.
    defaultFolderInput.value = "../escape";
    defaultFolderInput.dispatchEvent({ type: "change" });
    const folderValidationNote = displayBlocks.querySelector(".template-meta-error");
    assert.equal(folderValidationNote?.hidden, false, "Invalid default_folder must show inline validation error");
    defaultFolderInput.value = "tasks";
    defaultFolderInput.dispatchEvent({ type: "change" });
    assert.equal(folderValidationNote?.hidden, true, "Valid default_folder must clear inline validation error");

    // 2. Sidebar Create drawer auto-fills default_folder and title_pattern on template selection.
    documentObject.getElementById("toggle-create-drawer-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const createSelect = documentObject.getElementById("create-template-select");
    const createPathInput = documentObject.getElementById("create-path-input");
    const createTitleInput = documentObject.getElementById("create-title-input");
    createSelect.value = `template:${TASK_TEMPLATE_ENTITY_ID}`;
    createSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(createPathInput.value, "tasks/", "Selecting template must auto-fill default_folder/");
    assert.match(createTitleInput.value, /^\d{4}-\d{2}-\d{2} Sprint$/, "Selecting template must auto-fill expanded title_pattern");

    // 3. Trigger New from template via Ctrl+Shift+N, fill {{prompt:...}} inputs, and create document.
    documentObject.dispatchEvent({ ctrlKey: true, key: "N", shiftKey: true, type: "keydown" });
    await flushMicrotasks();
    await flushMicrotasks();

    const promptInputs = documentObject.querySelectorAll(".template-prompt-input");
    assert.equal(promptInputs.length, 2, "New from template modal must render Topic and Owner prompt inputs");
    const topicPrompt = promptInputs.find((input) => input.dataset.promptLabel === "Topic");
    const ownerPrompt = promptInputs.find((input) => input.dataset.promptLabel === "Owner");
    topicPrompt.value = "Auth Audit";
    topicPrompt.dispatchEvent({ type: "input" });
    ownerPrompt.value = "Stefan";
    ownerPrompt.dispatchEvent({ type: "input" });

    const modalTitleInput = documentObject.getElementById("template-create-title-input");
    const modalFolderInput = documentObject.getElementById("template-create-folder-input");
    assert.equal(modalFolderInput.value, "tasks");
    assert.ok(modalTitleInput.value.endsWith("Auth Audit"), "Title pattern must live-update when prompt changes");

    const createModalForm = documentObject.querySelector(".template-dialog-form");
    createModalForm.dispatchEvent({ type: "submit" });
    await flushMicrotasks();
    await flushMicrotasks();

    const createdPath = `tasks/${modalTitleInput.value}.nom`;
    const allAfterCreate = await transport.listEntities({});
    const createdSummary = allAfterCreate.find((entry) => entry.relativePath === createdPath);
    assert.ok(createdSummary, "New from template modal must create the entity at default_folder/expandedTitle.nom");
    const createdDetail = await transport.getEntity(createdSummary.id);
    assert.equal(getBlockFieldString(createdDetail.file.entity.blocks[0], "owner", ""), "Stefan");
    assert.ok(
        getBlockFieldString(createdDetail.file.entity.blocks[1], "body", "").includes("Auth Audit"),
        "Expanded prompt and title placeholders must persist into created entity"
    );
    assert.equal(
        getBlockFieldString(createdDetail.file.entity.blocks[2], "body", ""),
        "{{title}} stays verbatim",
        "code.body must stay verbatim when created from template dialog"
    );

    // 4. Open New from template again with the exact same path -> collision banner offers Open existing.
    documentObject.dispatchEvent({ ctrlKey: true, key: "N", shiftKey: true, type: "keydown" });
    await flushMicrotasks();
    await flushMicrotasks();
    const secondTitleInput = documentObject.getElementById("template-create-title-input");
    secondTitleInput.value = createdDetail.title;
    secondTitleInput.dispatchEvent({ type: "input" });
    const collisionBanner = documentObject.querySelector(".template-dialog-collision");
    assert.equal(collisionBanner?.hidden, false, "Existing path must reveal Open existing banner");
    documentObject.getElementById("template-open-existing-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(documentObject.getElementById("doc-id-badge").textContent, createdSummary.id);

    // 5. Create an empty document, verify empty-doc "Apply template..." button appears, apply template, and undo via Ctrl+Z.
    documentObject.getElementById("explorer-new-empty-file-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const emptyEntityId = documentObject.getElementById("doc-id-badge").textContent;
    const emptyApplyButton = documentObject.getElementById("empty-doc-apply-template-button");
    assert.equal(emptyApplyButton.hidden, false, "Empty editable document must reveal Apply template button");

    emptyApplyButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const applyForm = documentObject.querySelector(".template-dialog-form");
    assert.ok(applyForm, "Apply template modal must open");
    applyForm.dispatchEvent({ type: "submit" });
    await flushMicrotasks();
    await flushMicrotasks();

    const appliedDetail = await transport.getEntity(emptyEntityId);
    assert.equal(appliedDetail.file.entity.blocks.length, 3, "Applied template must add 3 blocks to empty document");
    assert.equal(getDirectFieldString(appliedDetail.file.entity.fields, "template", ""), TASK_TEMPLATE_ENTITY_ID);
    assert.equal(emptyApplyButton.hidden, true, "Apply template button hides once document has blocks");

    // Undo the entire template application in a single Ctrl+Z step!
    documentObject.activeElement = documentObject.body;
    documentObject.dispatchEvent({ ctrlKey: true, key: "z", shiftKey: false, type: "keydown" });
    await flushMicrotasks();
    await flushMicrotasks();
    const undoneDetail = await transport.getEntity(emptyEntityId);
    assert.equal(undoneDetail.file.entity.blocks.length, 0, "Single Ctrl+Z must undo applied template blocks");

    // 6. Save an existing document as a new template via context menu action and modal submit.
    const welcomeRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
    assert.ok(welcomeRow, "Welcome document must exist in tree");
    welcomeRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    documentObject.dispatchEvent({
        clientX: 20,
        clientY: 20,
        target: welcomeRow,
        type: "contextmenu",
    });
    const saveAsTemplateMenuButton = documentObject
        .querySelectorAll(".context-menu-item")
        .find((button) => String(button.textContent ?? "").includes("Save as template"));
    assert.ok(saveAsTemplateMenuButton, "Live context menu must include Save as template...");
    saveAsTemplateMenuButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const saveNameInput = documentObject.getElementById("save-template-name-input");
    const saveClearCheckbox = documentObject.getElementById("save-template-clear-content");
    assert.ok(saveNameInput, "Save as template modal must render template name input");
    saveNameInput.value = "Welcome Starter";
    saveClearCheckbox.checked = true;
    const saveTemplateForm = documentObject.querySelector(".template-dialog-form");
    saveTemplateForm.dispatchEvent({ type: "submit" });
    await flushMicrotasks();
    await flushMicrotasks();

    const allAfterSaveTemplate = await transport.listEntities({});
    const savedTemplateSummary = allAfterSaveTemplate.find(
        (entry) => entry.directive === "template" && entry.relativePath === "templates/Welcome Starter.nom"
    );
    assert.ok(savedTemplateSummary, "Save as template modal must create templates/Welcome Starter.nom");
    const savedTemplateDetail = await transport.getEntity(savedTemplateSummary.id);
    assert.equal(
        getDirectFieldString(savedTemplateDetail.file.entity.fields, "target_entity", ""),
        "document"
    );
    const savedFirstTextBlock = savedTemplateDetail.file.entity.blocks.find(
        (block) => block.directive === "text"
    );
    if (savedFirstTextBlock) {
        assert.equal(
            getBlockFieldString(savedFirstTextBlock, "body", "non-empty"),
            "",
            "Structure-only Save as template must clear text block body"
        );
    }

    const fileMenuItems = resolveContextMenuItems(welcomeRow, {
        actions: {
            addBlock() {},
            applyInlineFormat() { return false; },
            copyInterlink() {},
            copyText() {},
            createEmptyFile() {},
            deleteEntity() {},
            formatRawSource() {},
            jumpToRawError() {},
            moveBlock() {},
            navigateLink() {},
            newWindow() {},
            openCreateDrawer() {},
            openEditorSettings() {},
            openEntity() {},
            openEntityInNewWindow() {},
            openFolderDrawer() {},
            openQuickSwitcher() {},
            openVaultFile() {},
            openVaultFileInNewWindow() {},
            rebuildIndex() {},
            removeBlock() {},
            revealInExplorer() {},
            revertRawEntity() {},
            saveAsTemplate() {},
            saveRawEntity() {},
            setEditMode() {},
            setRawMode() {},
            startInlineBlock() {},
            startInlineFileRename() {},
            startInlineFolderRename() {},
            toggleCollapseAllFolders() {},
            toggleColorTheme() {},
            toggleFolder() {},
        },
        pane: { activeDetail: null, editMode: false, rawMode: false },
        paneId: "win-1",
        state: {
            bookmarks: { groups: [], items: [] },
            expandedFolders: new Set(),
            entityLookup: new Map([
                [
                    WELCOME_ENTITY_ID,
                    { directive: "document", id: WELCOME_ENTITY_ID, relativePath: "Welcome to Stratomicon.nom", titlePlain: "Welcome to Stratomicon" },
                ],
                [
                    TASK_TEMPLATE_ENTITY_ID,
                    { directive: "template", id: TASK_TEMPLATE_ENTITY_ID, relativePath: "templates/Task Template.nom", titlePlain: "Task Template" },
                ],
            ]),
            fileTree: { files: [], folders: [] },
        },
    });
    assert.ok(
        fileMenuItems.some((item) => item.label === "Save as template..."),
        "Document context menu must expose Save as template..."
    );

    const tplMenuItems = resolveContextMenuItems(templateTreeButton, {
        actions: {
            addBlock() {},
            applyInlineFormat() { return false; },
            copyInterlink() {},
            copyText() {},
            createEmptyFile() {},
            createFromTemplateById() {},
            deleteEntity() {},
            formatRawSource() {},
            jumpToRawError() {},
            moveBlock() {},
            navigateLink() {},
            newWindow() {},
            openCreateDrawer() {},
            openEditorSettings() {},
            openEntity() {},
            openEntityInNewWindow() {},
            openFolderDrawer() {},
            openQuickSwitcher() {},
            openVaultFile() {},
            openVaultFileInNewWindow() {},
            rebuildIndex() {},
            removeBlock() {},
            revealInExplorer() {},
            revertRawEntity() {},
            saveRawEntity() {},
            setEditMode() {},
            setRawMode() {},
            startInlineBlock() {},
            startInlineFileRename() {},
            startInlineFolderRename() {},
            toggleCollapseAllFolders() {},
            toggleColorTheme() {},
            toggleFolder() {},
        },
        pane: { activeDetail: null, editMode: false, rawMode: false },
        paneId: "win-1",
        state: {
            bookmarks: { groups: [], items: [] },
            expandedFolders: new Set(),
            entityLookup: new Map([
                [
                    TASK_TEMPLATE_ENTITY_ID,
                    { directive: "template", id: TASK_TEMPLATE_ENTITY_ID, relativePath: "templates/Task Template.nom", titlePlain: "Task Template" },
                ],
            ]),
            fileTree: { files: [], folders: [] },
        },
    });
    assert.ok(
        tplMenuItems.some((item) => item.label === "Create from template..."),
        "Template tree context menu must expose Create from template..."
    );

    // 7. Regression: filtering New from template to 0 results and clearing re-enables Submit button.
    documentObject.dispatchEvent({ ctrlKey: true, key: "N", shiftKey: true, type: "keydown" });
    await flushMicrotasks();
    await flushMicrotasks();
    const pickerSearch = documentObject.querySelector(".template-dialog-search");
    const pickerSubmit = documentObject.getElementById("template-create-submit");
    assert.equal(pickerSubmit.disabled, false);
    pickerSearch.value = "zz-nonexistent-template-query";
    pickerSearch.dispatchEvent({ type: "input" });
    assert.equal(pickerSubmit.disabled, true, "Empty filter result must disable Submit button");
    pickerSearch.value = "";
    pickerSearch.dispatchEvent({ type: "input" });
    assert.equal(pickerSubmit.disabled, false, "Clearing filter back to selected template must re-enable Submit");
    documentObject.getElementById("template-create-cancel").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    // 8. Regression: sidebar Create drawer auto-fill hand-off keeps title_pattern live-updating with prompt edits.
    const createDrawerButton = documentObject.getElementById("toggle-create-drawer-button");
    if (documentObject.getElementById("create-doc-drawer")?.hidden) {
        createDrawerButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
    }
    const drawerSelect = documentObject.getElementById("create-template-select");
    drawerSelect.value = `template:${TASK_TEMPLATE_ENTITY_ID}`;
    drawerSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    documentObject.getElementById("create-doc-form").dispatchEvent({ type: "submit" });
    await flushMicrotasks();
    await flushMicrotasks();

    const handoffTopicInput = documentObject
        .querySelectorAll(".template-prompt-input")
        .find((input) => input.dataset.promptLabel === "Topic");
    const handoffTitleInput = documentObject.getElementById("template-create-title-input");
    assert.ok(handoffTopicInput && handoffTitleInput, "Create drawer must hand off prompt template to dialog");
    handoffTopicInput.value = "Handoff Live";
    handoffTopicInput.dispatchEvent({ type: "input" });
    assert.ok(
        handoffTitleInput.value.includes("Handoff Live"),
        "Auto-filled Create drawer hand-off must preserve live title_pattern prompt updates"
    );
    documentObject.getElementById("template-create-cancel").dispatchEvent({ type: "click" });
    await flushMicrotasks();
});

test("template engine audit regressions: segment trimming, nested sub-block fresh IDs, and chip blur commit", async (t) => {
    // 1. validateTemplateDefaultFolder trims spaces around every path segment.
    const trimmedFolder = validateTemplateDefaultFolder("  tasks / sub folder /  ");
    assert.equal(trimmedFolder.valid, true);
    assert.equal(trimmedFolder.normalized, "tasks/sub folder");

    // 2. Nested sub_block IDs receive fresh IDs disjoint from live blocks and tombstones across instantiate, apply, and buildTemplateFromEntity.
    const schema = createDefaultActiveSchema();
    const nestedTemplate = {
        file: {
            entity: {
                blocks: [
                    {
                        children: [
                            {
                                children: [
                                    {
                                        arguments: [{ kind: "quoted", value: "Nested {{title}}" }],
                                        kind: "field",
                                        name: "body",
                                    },
                                ],
                                directive: "item",
                                id: "subOld",
                                kind: "sub_block",
                                modified: "2026-01-01T00:00:00Z",
                            },
                        ],
                        directive: "text",
                        id: "topOld",
                        modified: "2026-01-01T00:00:00Z",
                    },
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                ],
                id: "9tPlSub001",
            },
            preamble: [],
        },
        relativePath: "templates/Nested.nom",
        title: "Nested",
    };

    const inst = instantiateTemplateWithMeta(nestedTemplate, schema, "Target", "Target.nom");
    assert.notEqual(inst.request.blocks[0].id, "topOld");
    assert.equal(inst.request.blocks[0].modified, null);
    const instSub = inst.request.blocks[0].children[0];
    assert.notEqual(instSub.id, "subOld", "Instantiated nested sub_block must receive fresh ID");
    assert.equal(instSub.modified, null, "Instantiated nested sub_block must clear modified timestamp");
    assert.notEqual(instSub.id, inst.request.blocks[0].id);

    const targetWithTombstone = {
        file: {
            entity: {
                blocks: [
                    {
                        children: [
                            {
                                children: [],
                                directive: "item",
                                id: "subOld",
                                kind: "sub_block",
                                modified: null,
                            },
                        ],
                        directive: "text",
                        id: "live01",
                        modified: null,
                    },
                ],
                deleted: [{ blockId: "tomb01", deletedAt: "2026-12-01T00:00:00Z" }],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: "2dOcSub001",
            },
            preamble: [],
        },
        relativePath: "Target.nom",
        title: "Target",
    };

    const applied = applyTemplateToEntityFile(targetWithTombstone, nestedTemplate, schema, {
        mode: "append",
    });
    const appendedSub = applied.file.entity.blocks[1].children[0];
    assert.notEqual(appendedSub.id, "subOld", "Applied nested sub_block must not collide with live sub_block");
    assert.notEqual(appendedSub.id, "tomb01", "Applied nested sub_block must avoid deleted tombstones");
    assert.equal(appendedSub.modified, null);

    const converted = buildTemplateFromEntity(targetWithTombstone, schema, {
        relativePath: "templates/FromDoc.nom",
        title: "FromDoc",
    });
    assert.notEqual(converted.blocks[0].id, "live01");
    assert.notEqual(
        converted.blocks[0].children[0].id,
        "subOld",
        "buildTemplateFromEntity must allocate fresh IDs for nested sub_blocks"
    );

    // 3. Programmatic placeholder chip click persists on blur even when native change event never fires.
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({ enableEntityPatches: true });
    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    expandFileTreeFolder(documentObject, "templates");
    const templateBtn = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === TASK_TEMPLATE_ENTITY_ID);
    templateBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const displayBlocks = documentObject.getElementById("display-blocks");
    const titlePatternInput = displayBlocks.querySelector(".template-title-pattern-input");
    titlePatternInput.focus();
    titlePatternInput.selectionStart = 0;
    titlePatternInput.selectionEnd = 0;
    displayBlocks.querySelector('[data-template-placeholder="{{date}}"]').dispatchEvent({ type: "click" });
    // Simulate real browser blur without native change event after programmatic .value update.
    titlePatternInput.dispatchEvent({ type: "blur" });
    await flushMicrotasks();
    await flushMicrotasks();

    const savedTemplateAfterBlur = await transport.getEntity(TASK_TEMPLATE_ENTITY_ID);
    assert.equal(
        getDirectFieldString(savedTemplateAfterBlur.file.entity.fields, "title_pattern", ""),
        "{{date}}",
        "Blur after placeholder chip click must persist updated title_pattern without native change event"
    );
});

test("templates targeting plugin entities support adding, inline-editing, context-menu editing, and pasting target-entity-only blocks", async (t) => {
    const baseSchema = createDefaultActiveSchema();
    const acmeBadgeRule = {
        anyField: null,
        appliesTo: { directives: ["acme::card"], kind: "explicit" },
        description: "Badge block exclusive to acme::card entities.",
        directive: "acme::badge",
        fields: [
            {
                description: "Badge status label.",
                fixedArgs: [
                    {
                        defaultValue: { type: "string", value: "ready" },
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
                name: "status",
                restArg: null,
            },
        ],
        maxStmts: 8,
        namespace: "acme",
        origin: "external",
        ruleId: "aCmE01",
        rulesetId: "aCmERulE01",
        subBlockRefs: [],
        subBlocksMode: "closed",
        unknownFields: "preserve",
        unknownSubBlocks: "preserve",
    };
    const customSchema = {
        ...baseSchema,
        blockRules: [...baseSchema.blockRules, acmeBadgeRule],
        entityRules: [
            ...baseSchema.entityRules,
            {
                allowBlocks: [],
                blocksMode: "open",
                description: "Custom Acme card entity.",
                directive: "acme::card",
                fields: [],
                namespace: "acme",
                origin: "external",
                ruleId: "aCmEC0",
                rulesetId: "aCmERulE01",
                unknownFields: "preserve",
            },
        ],
    };

    const cardTemplateEntity = {
        blocks: [],
        directive: "template",
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
            { arguments: [{ kind: "bare", value: "acme::card" }], name: "target_entity" },
        ],
        id: "7aCmETpL01",
        modified: "2026-12-30T00:00:00Z",
    };
    const docEntity = {
        blocks: [],
        directive: "document",
        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
        id: "7dOcEnT001",
        modified: "2026-12-30T00:00:00Z",
    };
    assert.equal(
        findBlockRuleForEntityNode(customSchema, cardTemplateEntity, "acme::badge")?.directive,
        "acme::badge",
        "findBlockRuleForEntityNode must resolve target_entity block rules on template entities"
    );
    assert.equal(
        findBlockRuleForEntityNode(customSchema, docEntity, "acme::badge"),
        null,
        "findBlockRuleForEntityNode must reject acme::card-only block on plain document entities"
    );

    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });
    const transport = {
        ...baseTransport,
        async getActiveSchema() {
            return structuredClone(customSchema);
        },
        async readClipboardFingerprint() {
            return { fingerprint: "empty", itemCount: 0, kind: "empty" };
        },
        async readClipboardSnapshot() {
            return { fingerprint: "empty", kind: "empty", paths: [], text: null };
        },
        async writeClipboardText() {
            return true;
        },
    };
    const createdTpl = await transport.createEntity({
        blocks: [],
        directive: "template",
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
            { arguments: [{ kind: "bare", value: "acme::card" }], name: "target_entity" },
        ],
        relativePath: "templates/Acme Card Template.nom",
        title: "Acme Card Template",
    });

    const app = mountApp({
        documentObject,
        globalObject: { addEventListener() {}, innerHeight: 860, innerWidth: 1344, removeEventListener() {} },
        transport,
    });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const firstWin = documentObject.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    expandFileTreeFolder(firstWin, "templates");
    const tplRow = firstWin.querySelector(`.tree-file-item[data-entity-id="${createdTpl.file.entity.id}"]`);
    assert.equal(Boolean(tplRow), true);
    tplRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    firstWin.querySelector("#mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    // 1. Add acme::badge block inside the template targeting acme::card.
    const addBadgeBtn = firstWin.querySelector('[data-display-add-block="acme::badge"]');
    assert.equal(Boolean(addBadgeBtn), true, "Add block bar must offer target_entity-only acme::badge");
    addBadgeBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    // 2. Inline-edit acme::badge field and commit via Done button.
    const badgeInput = firstWin.querySelector(".block-card-editing input, .block-card-editing textarea");
    assert.equal(Boolean(badgeInput), true, "acme::badge must open an inline schema form editor");
    badgeInput.value = "in_review";
    badgeInput.dispatchEvent({ type: "input" });
    firstWin.querySelector(".inline-editor-footer .btn-primary").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const afterAdd = await transport.getEntity(createdTpl.file.entity.id);
    assert.equal(afterAdd.file.entity.blocks.length, 1);
    assert.equal(afterAdd.file.entity.blocks[0].directive, "acme::badge");
    assert.equal(getBlockFieldString(afterAdd.file.entity.blocks[0], "status", ""), "in_review");

    // 3. Rendered resting card must NOT be marked unsupported and must expose Edit block, Copy block, and Paste block below!
    const badgeCard = firstWin.querySelector(`[data-block-id="${afterAdd.file.entity.blocks[0].id}"]`);
    assert.equal(Boolean(badgeCard), true);
    assert.equal(
        badgeCard.classList.contains("block-card-unsupported"),
        false,
        "target_entity-only plugin block inside matching template must not render as unsupported"
    );

    const findMenuItem = (label) =>
        Array.from(documentObject.querySelectorAll(".context-menu-item")).find(
            (item) => (item.querySelector(".context-menu-label, .context-menu-item-label")?.textContent ?? item.textContent ?? "").trim() === label
        ) ?? null;

    badgeCard.dispatchEvent({ clientX: 80, clientY: 90, type: "contextmenu" });
    await flushMicrotasks();
    assert.equal(Boolean(findMenuItem("Edit block")), true, "Context menu must expose Edit block");
    const copyItem = findMenuItem("Copy block");
    assert.equal(Boolean(copyItem), true);
    copyItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    // 4. Paste copied acme::badge block back into the template!
    badgeCard.dispatchEvent({ clientX: 80, clientY: 110, type: "contextmenu" });
    await flushMicrotasks();
    const pasteBelowItem = findMenuItem("Paste block below");
    assert.equal(Boolean(pasteBelowItem), true);
    pasteBelowItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const afterPaste = await transport.getEntity(createdTpl.file.entity.id);
    assert.equal(
        afterPaste.file.entity.blocks.length,
        2,
        "Pasting target_entity-only plugin block inside matching template must succeed"
    );
    assert.equal(afterPaste.file.entity.blocks[1].directive, "acme::badge");
    assert.equal(getBlockFieldString(afterPaste.file.entity.blocks[1], "status", ""), "in_review");
    assert.notEqual(afterPaste.file.entity.blocks[0].id, afterPaste.file.entity.blocks[1].id);
});
