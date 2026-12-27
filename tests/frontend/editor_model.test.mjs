// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import * as editorModel from "../../plugins/core/app-docs/ui/editor_model.js";
import {
    MAX_HEADING_LEVEL,
    MAX_NUMBERED_HEADING_LEVEL,
    MIN_HEADING_LEVEL,
    applyInlineFormat,
    buildCreateStubLinkCandidate,
    buildRenamedRelativePath,
    cloneNomFile,
    computeHeadingNumbers,
    createBlockForEntity,
    duplicateBlock,
    extractLinkTrigger,
    extractTitleFromRelativePath,
    filterLinkCandidates,
    insertLinkSuggestion,
    moveBlock,
    nomFilesEqual,
    parseTagsInput,
    validateDraftNomFile,
    validateEntityFilenameTitle,
} from "../../plugins/core/app-docs/ui/editor_model.js";
import { parseInline } from "../../plugins/core/app-docs/ui/inline.js";
import {
    getBlockFieldBool,
    getBlockFieldInt,
    getBlockFieldString,
    getBlockFieldsByName,
    getEntityAliases,
    isValidBlockId,
    setEntityAliases,
} from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import { formatBlockTypeLabel } from "../../plugins/core/app-docs/ui/views.js";
import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createDefaultActiveSchema,
    makeBlock,
} from "./helpers/app_base_harness.mjs";

function makeHeadingBlock(id, level, text, numbered, continuous) {
    return makeBlock("heading", id, [
        { arguments: [{ kind: "bare", value: String(level) }], kind: "field", name: "level" },
        { arguments: [{ kind: "quoted", value: text }], kind: "field", name: "text" },
        { arguments: [{ kind: "bare", value: String(numbered) }], kind: "field", name: "numbered" },
        { arguments: [{ kind: "bare", value: String(continuous) }], kind: "field", name: "continuous" },
    ]);
}

test("applyInlineFormat wraps, unwraps, and inserts placeholder syntax for minimal inline formats", () => {
    const wrappedBold = applyInlineFormat("Hello world", 6, 11, "bold");
    assert.deepEqual(wrappedBold, {
        selectionEnd: 13,
        selectionStart: 8,
        text: "Hello **world**",
    });

    const unwrappedBold = applyInlineFormat("Hello **world**", 8, 13, "bold");
    assert.deepEqual(unwrappedBold, {
        selectionEnd: 11,
        selectionStart: 6,
        text: "Hello world",
    });

    const emptyItalic = applyInlineFormat("Hello ", 6, 6, "italic");
    assert.deepEqual(emptyItalic, {
        selectionEnd: 13,
        selectionStart: 7,
        text: "Hello *italic*",
    });

    const wrappedCode = applyInlineFormat("run cargo", 4, 9, "code");
    assert.deepEqual(wrappedCode, {
        selectionEnd: 10,
        selectionStart: 5,
        text: "run `cargo`",
    });

    const linkInsertion = applyInlineFormat("See ", 4, 4, "link");
    assert.deepEqual(linkInsertion, {
        selectionEnd: 6,
        selectionStart: 6,
        text: "See [[",
    });

    const wrappedStrike = applyInlineFormat("Hello world", 6, 11, "strikethrough");
    assert.deepEqual(wrappedStrike, {
        selectionEnd: 13,
        selectionStart: 8,
        text: "Hello ~~world~~",
    });

    const unwrappedStrike = applyInlineFormat("Hello ~~world~~", 8, 13, "strikethrough");
    assert.deepEqual(unwrappedStrike, {
        selectionEnd: 11,
        selectionStart: 6,
        text: "Hello world",
    });

    const emptyStrike = applyInlineFormat("Hello ", 6, 6, "strikethrough");
    assert.deepEqual(emptyStrike, {
        selectionEnd: 21,
        selectionStart: 8,
        text: "Hello ~~strikethrough~~",
    });

    const wrappedHighlight = applyInlineFormat("Hello world", 6, 11, "highlight");
    assert.deepEqual(wrappedHighlight, {
        selectionEnd: 13,
        selectionStart: 8,
        text: "Hello ==world==",
    });

    const unwrappedHighlight = applyInlineFormat("Hello ==world==", 8, 13, "highlight");
    assert.deepEqual(unwrappedHighlight, {
        selectionEnd: 11,
        selectionStart: 6,
        text: "Hello world",
    });

    const emptyHighlight = applyInlineFormat("Hello ", 6, 6, "highlight");
    assert.deepEqual(emptyHighlight, {
        selectionEnd: 17,
        selectionStart: 8,
        text: "Hello ==highlight==",
    });
});

test("extractLinkTrigger and insertLinkSuggestion handle canonical NOM-ADDR-001 entity and colon block links", () => {
    assert.equal(extractLinkTrigger("Plain text", 10), null);
    assert.equal(extractLinkTrigger(`Done [[${WELCOME_ENTITY_ID}]] next`, 24), null);
    assert.equal(extractLinkTrigger("Multiline [[core\nnext", 21), null);
    assert.equal(extractLinkTrigger(`Alias [[${WELCOME_ENTITY_ID}|label`, 26), null);

    const entityTrigger = extractLinkTrigger("Link to [[core", 14);
    assert.deepEqual(entityTrigger, {
        blockQuery: null,
        entityQuery: "core",
        isBlockLookup: false,
        query: "core",
        triggerStart: 8,
    });

    const blockTrigger = extractLinkTrigger(`Jump [[${WELCOME_ENTITY_ID}:pR`, 20);
    assert.deepEqual(blockTrigger, {
        blockQuery: "pR",
        entityQuery: WELCOME_ENTITY_ID,
        isBlockLookup: true,
        query: `${WELCOME_ENTITY_ID}:pR`,
        triggerStart: 5,
    });

    const insertedEntity = insertLinkSuggestion("Link to [[core", 8, 14, CORE_DESIGN_ENTITY_ID, null);
    assert.deepEqual(insertedEntity, {
        cursorOffset: 22,
        text: `Link to [[${CORE_DESIGN_ENTITY_ID}]]`,
    });

    const insertedBlock = insertLinkSuggestion(
        `Jump [[${WELCOME_ENTITY_ID}:pR]] tail`,
        5,
        20,
        WELCOME_ENTITY_ID,
        "pRp1"
    );
    assert.deepEqual(insertedBlock, {
        cursorOffset: 24,
        text: `Jump [[${WELCOME_ENTITY_ID}:pRp1]] tail`,
    });
});

test("filterLinkCandidates ranks entity matches and resolves active entity block deep links", () => {
    const entities = [
        {
            blockCount: 3,
            directive: "document",
            fields: [],
            id: WELCOME_ENTITY_ID,
            relativePath: "Welcome to Stratomicon.nom",
            titlePlain: "Welcome to Stratomicon",
            updatedAt: "2026-12-06T00:00:00Z",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: CORE_DESIGN_ENTITY_ID,
            relativePath: "projects/Core architecture.nom",
            titlePlain: "Core architecture",
            updatedAt: "2026-12-06T00:00:00Z",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "6tAsKcOrE1",
            relativePath: "tasks/Core parser.nom",
            titlePlain: "Build parser",
            updatedAt: "2026-12-06T00:00:00Z",
        },
    ];
    const activeBlocks = [
        makeBlock("properties", "pRp1", []),
        makeBlock("checklist", "cHk1", []),
    ];

    const entityMatches = filterLinkCandidates(
        entities,
        activeBlocks,
        WELCOME_ENTITY_ID,
        {
            blockQuery: null,
            entityQuery: "core",
            isBlockLookup: false,
            query: "core",
            triggerStart: 0,
        },
        5
    );
    assert.equal(entityMatches.length, 2);
    assert.equal(entityMatches[0].entityId, CORE_DESIGN_ENTITY_ID);
    assert.equal(entityMatches[0].blockId, null);

    const blockMatches = filterLinkCandidates(
        entities,
        activeBlocks,
        WELCOME_ENTITY_ID,
        {
            blockQuery: "ch",
            entityQuery: WELCOME_ENTITY_ID,
            isBlockLookup: true,
            query: `${WELCOME_ENTITY_ID}:ch`,
            triggerStart: 0,
        },
        5
    );
    assert.equal(blockMatches.length, 1);
    assert.equal(blockMatches[0].entityId, WELCOME_ENTITY_ID);
    assert.equal(blockMatches[0].blockId, "cHk1");
    assert.equal(blockMatches[0].label, ":cHk1");
});

test("block helpers scaffold from ActiveSchema, avoid tombstones, duplicate, move, and compare NomFiles", () => {
    const schema = createDefaultActiveSchema();
    const baseFile = {
        deleted: [{ blockId: "dEl001", deletedAt: "2026-12-06T00:00:00Z" }],
        entity: {
            blocks: [
                makeBlock("properties", "pRp1", [
                    { arguments: [{ kind: "quoted", value: "open" }], kind: "field", name: "status" },
                ]),
                makeBlock("text", "tXt1", [
                    { arguments: [{ kind: "quoted", value: "Hello" }], kind: "field", name: "body" },
                ]),
            ],
            created: "2026-12-06T00:00:00Z",
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                { arguments: [{ kind: "quoted", value: "core" }], name: "tags" },
            ],
            id: WELCOME_ENTITY_ID,
        },
        nomVersion: "1.0.0",
    };

    const createdHeading = createBlockForEntity(schema, "document", "heading", baseFile);
    assert.equal(createdHeading.directive, "heading");
    assert.equal(isValidBlockId(createdHeading.id), true);
    assert.notEqual(createdHeading.id, "pRp1");
    assert.notEqual(createdHeading.id, "tXt1");
    assert.notEqual(createdHeading.id, "dEl001");
    assert.equal(getBlockFieldInt(createdHeading, "level", 0), 2);
    assert.equal(getBlockFieldString(createdHeading, "text", "missing"), "");

    const duplicated = duplicateBlock(baseFile, 0);
    assert.ok(duplicated !== null);
    assert.equal(duplicated.insertedIndex, 1);
    assert.equal(isValidBlockId(duplicated.insertedBlockId), true);
    assert.notEqual(duplicated.insertedBlockId, "pRp1");
    assert.equal(duplicated.blocks.length, 3);
    assert.deepEqual(duplicated.blocks[1].children, duplicated.blocks[0].children);
    duplicated.blocks[1].children[0].arguments[0].value = "changed";
    assert.equal(baseFile.entity.blocks[0].children[0].arguments[0].value, "open");

    const moved = moveBlock(baseFile.entity.blocks, 1, -1);
    assert.ok(moved !== null);
    assert.equal(moved.movedIndex, 0);
    assert.equal(moved.blocks[0].id, "tXt1");
    moved.blocks[1].children[0].arguments[0].value = "mutated";
    assert.equal(
        baseFile.entity.blocks[0].children[0].arguments[0].value,
        "open",
        "moveBlock must not mutate source array"
    );

    const fourBlocks = [
        makeBlock("properties", "pRp1", []),
        makeBlock("text", "tXt1", []),
        makeBlock("checklist", "cHk1", []),
        makeBlock("callout", "cAl1", []),
    ];
    const movedDownTwo = moveBlock(fourBlocks, 0, 2);
    assert.ok(movedDownTwo !== null);
    assert.equal(movedDownTwo.movedIndex, 2);
    assert.deepEqual(
        movedDownTwo.blocks.map((block) => block.id),
        ["tXt1", "cHk1", "pRp1", "cAl1"]
    );
    const movedUpTwo = moveBlock(fourBlocks, 3, -2);
    assert.ok(movedUpTwo !== null);
    assert.equal(movedUpTwo.movedIndex, 1);
    assert.deepEqual(
        movedUpTwo.blocks.map((block) => block.id),
        ["pRp1", "cAl1", "tXt1", "cHk1"]
    );

    assert.equal(moveBlock(baseFile.entity.blocks, 0, -1), null);
    assert.equal(moveBlock(baseFile.entity.blocks, 1, 1), null);
    assert.equal(moveBlock(baseFile.entity.blocks, -1, 1), null);
    assert.equal(moveBlock(baseFile.entity.blocks, 0, 0), null);
    assert.equal(moveBlock(baseFile.entity.blocks, 0, Number.NaN), null);
    assert.equal(moveBlock([], 0, 1), null);
    assert.equal(moveBlock(/** @type {any} */ (null), 0, 1), null);

    const cloned = cloneNomFile(baseFile);
    assert.equal(nomFilesEqual(baseFile, cloned), true);
    cloned.entity.fields[1].arguments.push({ kind: "quoted", value: "changed" });
    assert.equal(nomFilesEqual(baseFile, cloned), false);
});

test("parseTagsInput normalizes commas, leading hashes, whitespace, and duplicates", () => {
    assert.deepEqual(parseTagsInput(" #guide, core, #guide ,  task "), [
        "guide",
        "core",
        "task",
    ]);
    assert.deepEqual(parseTagsInput("   , , "), []);
});

test("validateDraftNomFile enforces Layer 1 identifiers, duplicate sibling IDs, and non-empty field arguments", () => {
    const schema = createDefaultActiveSchema();
    const validFile = {
        deleted: [],
        entity: {
            blocks: [
                createBlockForEntity(schema, "document", "properties", null),
                createBlockForEntity(schema, "document", "text", null),
                createBlockForEntity(schema, "document", "heading", null),
                createBlockForEntity(schema, "document", "checklist", null),
                createBlockForEntity(schema, "document", "callout", null),
                createBlockForEntity(schema, "document", "code", null),
                createBlockForEntity(schema, "document", "list", null),
                createBlockForEntity(schema, "document", "divider", null),
            ],
            created: "2026-12-06T00:00:00Z",
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: WELCOME_ENTITY_ID,
        },
        nomVersion: "1.0.0",
    };
    assert.deepEqual(validateDraftNomFile(validFile), {
        errors: [],
        valid: true,
    });

    const invalidFile = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("properties", "pRp1", [
                    { arguments: [{ kind: "quoted", value: "open" }], kind: "field", name: "Bad Key" },
                ]),
                makeBlock("text", "dUp1", [
                    { arguments: [], kind: "field", name: "body" },
                ]),
                makeBlock("9invalid_block", "dUp1", [
                    { arguments: [{ kind: "quoted", value: "ok" }], kind: "field", name: "body" },
                ]),
                makeBlock("callout", "-bad", []),
            ],
            created: "2026-12-06T00:00:00Z",
            directive: "Bad Entity",
            fields: [],
            id: WELCOME_ENTITY_ID,
        },
        nomVersion: "1.0.0",
    };
    const result = validateDraftNomFile(invalidFile);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((issue) => issue.field === "directive" && issue.blockId === null));
    assert.ok(result.errors.some((issue) => issue.blockId === "pRp1" && issue.field === "Bad Key"));
    assert.ok(result.errors.some((issue) => issue.blockId === "dUp1" && issue.field === "body"));
    assert.ok(result.errors.some((issue) => issue.blockId === "dUp1" && issue.field === "id"));
    assert.ok(result.errors.some((issue) => issue.blockId === "dUp1" && issue.field === "directive"));
    assert.ok(result.errors.some((issue) => issue.blockId === "-bad" && issue.field === "id"));
});

test("extractTitleFromRelativePath, validateEntityFilenameTitle, and buildRenamedRelativePath enforce cross-platform filename-as-title rules", () => {
    assert.equal(extractTitleFromRelativePath("Welcome to Stratomicon.nom"), "Welcome to Stratomicon");
    assert.equal(extractTitleFromRelativePath("projects/Meeting (Q4).nom"), "Meeting (Q4)");
    assert.equal(extractTitleFromRelativePath("projects\\Nested\\Note.NOM"), "Note");
    assert.equal(extractTitleFromRelativePath(""), "");

    for (const validName of [
        "Welcome to Stratomicon",
        "  Meeting (Q4)  ",
        "Übersicht 2026 - v1.2",
        "Untitled 1",
        "ü".repeat(100),
    ]) {
        const result = validateEntityFilenameTitle(validName);
        assert.equal(result.valid, true, `must accept valid filename title: ${validName}`);
        assert.equal(result.trimmed, validName.trim());
        assert.equal(result.message, null);
    }

    for (const invalidName of [
        "",
        "   ",
        ".hidden",
        "..",
        "a/b",
        "a\\b",
        "note:1",
        "bad*name",
        "what?",
        'quote"name',
        "less<than",
        "greater>than",
        "pipe|name",
        "ctrl\nchar",
        "del\x7fchar",
        "c1\u0085char",
        "null\0byte",
        "bidi\u202Eoverride",
        "bidi\u2066isolate",
        "trailing.",
        "CON",
        "nul",
        "COM1",
        "lpt9.backup",
        "a".repeat(201),
        "ü".repeat(101),
    ]) {
        const result = validateEntityFilenameTitle(invalidName);
        assert.equal(
            result.valid,
            false,
            `must reject invalid filename title: ${JSON.stringify(invalidName)}`
        );
        assert.equal(typeof result.message, "string");
        assert.ok(result.message.length > 0);
    }

    assert.equal(
        buildRenamedRelativePath("projects/Old.nom", "New Name"),
        "projects/New Name.nom"
    );
    assert.equal(
        buildRenamedRelativePath("archive/2026/Old.nom", "  Trimmed Name  "),
        "archive/2026/Trimmed Name.nom"
    );
    assert.equal(buildRenamedRelativePath("Old.nom", "New Name"), "New Name.nom");
});

test("editor_model exposes no removed legacy block-drag or query helpers", () => {
    assert.equal("computeBlockDropPlacement" in editorModel, false);
    assert.equal("reorderBlock" in editorModel, false);
    assert.equal("MAX_QUERY_LIMIT" in editorModel, false);
    assert.equal("MIN_QUERY_LIMIT" in editorModel, false);
});

test("heading defaults, constants, and computeHeadingNumbers enforce H1 to H3 numbering with continuous resets and H4 to H6 unnumbered invariant", () => {
    assert.equal(MIN_HEADING_LEVEL, 1);
    assert.equal(MAX_HEADING_LEVEL, 6);
    assert.equal(MAX_NUMBERED_HEADING_LEVEL, 3);

    const schema = createDefaultActiveSchema();
    const defaultHeading = createBlockForEntity(schema, "document", "heading", null);
    assert.equal(defaultHeading.directive, "heading");
    assert.equal(getBlockFieldInt(defaultHeading, "level", 0), 2);
    assert.equal(getBlockFieldString(defaultHeading, "text", "missing"), "");
    assert.equal(getBlockFieldBool(defaultHeading, "numbered", false), false);
    assert.equal(getBlockFieldBool(defaultHeading, "continuous", true), true);

    assert.deepEqual([...computeHeadingNumbers(null)], []);
    assert.deepEqual([...computeHeadingNumbers([])], []);

    const blocks = [
        makeBlock("text", "tXt1", [
            { arguments: [{ kind: "quoted", value: "Lead text" }], kind: "field", name: "body" },
        ]),
        makeHeadingBlock("h1Aa", 1, "First", true, true),
        makeHeadingBlock("h2Aa", 2, "Sub A", true, true),
        makeHeadingBlock("h3Aa", 3, "Subsub A", true, true),
        makeHeadingBlock("h3Bb", 3, "Subsub B", true, true),
        makeHeadingBlock("h4Nn", 4, "H4 never numbered", true, true),
        makeHeadingBlock("h5Nn", 5, "H5 never numbered", true, true),
        makeHeadingBlock("h6Nn", 6, "H6 never numbered", true, true),
        makeHeadingBlock("h2Un", 2, "Unnumbered H2", false, true),
        makeHeadingBlock("h2Bb", 2, "Sub B", true, true),
        makeHeadingBlock("h2Rs", 2, "Sub reset", true, false),
        makeHeadingBlock("h3Cc", 3, "Subsub C", true, true),
        makeHeadingBlock("h3Rs", 3, "Subsub reset", true, false),
        makeHeadingBlock("h1Bb", 1, "Second", true, true),
        makeHeadingBlock("h1Rs", 1, "Restarted", true, false),
        makeHeadingBlock("h2Rr", 2, "Under restart", true, true),
        makeHeadingBlock("h0In", 0, "Invalid", true, true),
    ];

    const numbers = computeHeadingNumbers(blocks);
    assert.equal(numbers.has("tXt1"), false);
    assert.equal(numbers.get("h1Aa"), "1.");
    assert.equal(numbers.get("h2Aa"), "1.1");
    assert.equal(numbers.get("h3Aa"), "1.1.1");
    assert.equal(numbers.get("h3Bb"), "1.1.2");
    assert.equal(numbers.get("h4Nn"), null, "H4 must never receive a number");
    assert.equal(numbers.get("h5Nn"), null, "H5 must never receive a number");
    assert.equal(numbers.get("h6Nn"), null, "H6 must never receive a number");
    assert.equal(numbers.get("h2Un"), null, "unnumbered heading must not receive a number");
    assert.equal(numbers.get("h2Bb"), "1.2", "H4..H6 and unnumbered headings must not alter counters");
    assert.equal(numbers.get("h2Rs"), "1.1", "continuous=false on H2 resets c2 to 1 and c3 to 0");
    assert.equal(numbers.get("h3Cc"), "1.1.1");
    assert.equal(numbers.get("h3Rs"), "1.1.1", "continuous=false on H3 resets c3 to 1");
    assert.equal(numbers.get("h1Bb"), "2.");
    assert.equal(numbers.get("h1Rs"), "1.", "continuous=false on H1 resets c1 to 1");
    assert.equal(numbers.get("h2Rr"), "1.1");
    assert.equal(numbers.get("h0In"), null);

    const orphanSubHeadings = computeHeadingNumbers([
        makeHeadingBlock("oH2a", 2, "No H1 yet", true, true),
        makeHeadingBlock("oH3a", 3, "Under 0.1", true, true),
    ]);
    assert.equal(orphanSubHeadings.get("oH2a"), "0.1");
    assert.equal(orphanSubHeadings.get("oH3a"), "0.1.1");
});

test("validateDraftNomFile rejects invalid NOM Base 1.0.0 bare argument tokens", () => {
    const invalidBareValues = [
        "",
        "has space",
        "tab\there",
        "new\nline",
        'quote"inside',
        "open{brace",
        "close}brace",
        "hash#comment",
        "ctrl\u001bchar",
        "bidi\u202eoverride",
        "nonasciié",
        "a".repeat(65_537),
    ];
    for (const badBare of invalidBareValues) {
        const draft = {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("callout", "cAlB", [
                        { arguments: [{ kind: "bare", value: badBare }], name: "tone" },
                        { arguments: [{ kind: "quoted", value: "ok" }], name: "body" },
                    ]),
                ],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: WELCOME_ENTITY_ID,
            },
            nomVersion: "1.0.0",
        };
        const result = validateDraftNomFile(draft);
        assert.equal(
            result.valid,
            false,
            `validateDraftNomFile must reject invalid bare token ${JSON.stringify(badBare)}`
        );
        assert.ok(
            result.errors.some((issue) => issue.blockId === "cAlB" && issue.field === "tone"),
            `Expected error on tone field for bare token ${JSON.stringify(badBare)}`
        );
    }

    // Valid bare words (SemVer, ISO timestamp, negative/float numbers, URL-like ASCII without forbidden chars) pass.
    const validDraft = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("custom", "cUs1", [
                    {
                        arguments: [
                            { kind: "bare", value: "0.1.0" },
                            { kind: "bare", value: "2026-12-21T21:00:00Z" },
                            { kind: "bare", value: "-42.5" },
                            { kind: "bare", value: "a'b;c:d" },
                        ],
                        name: "meta",
                    },
                ]),
            ],
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: WELCOME_ENTITY_ID,
        },
        nomVersion: "1.0.0",
    };
    assert.deepEqual(validateDraftNomFile(validDraft), { errors: [], valid: true });
});

test("nomFilesEqual and cloneNomFile use structural comparison and structuredClone without JSON.stringify", () => {
    const left = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("text", "tXt1", [
                    { arguments: [{ kind: "quoted", value: "Hello" }], kind: "field", name: "body" },
                ]),
            ],
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            id: WELCOME_ENTITY_ID,
            optionalUnused: undefined,
        },
        nomVersion: "1.0.0",
    };
    const reorderedRight = {
        nomVersion: "1.0.0",
        entity: {
            id: WELCOME_ENTITY_ID,
            fields: [{ name: "doc_spec", arguments: [{ value: "0.1.0", kind: "bare" }] }],
            directive: "document",
            blocks: [
                {
                    modified: null,
                    id: "tXt1",
                    directive: "text",
                    children: [
                        { name: "body", kind: "field", arguments: [{ value: "Hello", kind: "quoted" }] },
                    ],
                },
            ],
        },
        deleted: [],
    };
    const differentRight = {
        ...reorderedRight,
        entity: {
            ...reorderedRight.entity,
            blocks: [
                makeBlock("text", "tXt1", [
                    { arguments: [{ kind: "quoted", value: "Changed" }], kind: "field", name: "body" },
                ]),
            ],
        },
    };

    const originalStringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = (...args) => {
        stringifyCalls += 1;
        return originalStringify(...args);
    };
    try {
        assert.equal(
            nomFilesEqual(left, reorderedRight),
            true,
            "structural AST equality must ignore object key insertion order and undefined properties"
        );
        assert.equal(nomFilesEqual(left, differentRight), false);
        assert.equal(
            nomFilesEqual({ a: undefined }, { a: null }),
            false,
            "undefined property must not equal explicit null"
        );
        const cloned = cloneNomFile(left);
        assert.equal(nomFilesEqual(left, cloned), true);
        cloned.entity.blocks[0].children[0].arguments[0].value = "Mutated";
        assert.equal(left.entity.blocks[0].children[0].arguments[0].value, "Hello");
    } finally {
        JSON.stringify = originalStringify;
    }
    assert.equal(
        stringifyCalls,
        0,
        "nomFilesEqual and cloneNomFile must not invoke JSON.stringify"
    );
});

test("filterLinkCandidates returns exact top-8 entity and block rankings using hoisted Intl.Collator", () => {
    const collator = new Intl.Collator();
    const entities = Array.from({ length: 400 }, (_, index) => {
        const padded = String(index).padStart(3, "0");
        const isExactPrefix = index % 50 === 0;
        const isMidMatch = index % 7 === 0;
        const titlePlain = isExactPrefix
            ? `Alpha ${String(400 - index).padStart(3, "0")}`
            : isMidMatch
              ? `Note about alpha ${padded}`
              : `Unrelated ${padded}`;
        return {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: `1eNt${padded}Abc`,
            relativePath: index % 11 === 0 ? `alpha/folder-${padded}.nom` : `misc/file-${padded}.nom`,
            titlePlain,
        };
    });
    const blocks = Array.from({ length: 60 }, (_, index) =>
        makeBlock(index % 4 === 0 ? "callout" : "text", `bLk${String(60 - index).padStart(3, "0")}`, [])
    );

    const originalLocaleCompare = String.prototype.localeCompare;
    let localeCompareCalls = 0;
    String.prototype.localeCompare = function (...args) {
        localeCompareCalls += 1;
        return originalLocaleCompare.apply(this, args);
    };

    let entityResults;
    let blockResults;
    try {
        entityResults = filterLinkCandidates(
            entities,
            blocks,
            WELCOME_ENTITY_ID,
            { blockQuery: null, entityQuery: "alpha", isBlockLookup: false },
            8
        );
        blockResults = filterLinkCandidates(
            entities,
            blocks,
            WELCOME_ENTITY_ID,
            { blockQuery: "blk", entityQuery: WELCOME_ENTITY_ID, isBlockLookup: true },
            8
        );
    } finally {
        String.prototype.localeCompare = originalLocaleCompare;
    }

    assert.equal(
        localeCompareCalls,
        0,
        "filterLinkCandidates must use a hoisted Intl.Collator instead of per-comparison localeCompare"
    );
    assert.equal(entityResults.length, 8);
    // All 8 exact title-prefix entries (index 0, 50, ..., 350 -> Alpha 400 .. Alpha 050) must win in collator order.
    const expectedTitles = [50, 100, 150, 200, 250, 300, 350, 400]
        .map((n) => `Alpha ${String(n).padStart(3, "0")}`)
        .sort((left, right) => collator.compare(left, right));
    assert.deepEqual(
        entityResults.map((entry) => entry.label),
        expectedTitles
    );

    assert.equal(blockResults.length, 8);
    assert.deepEqual(
        blockResults.map((entry) => entry.blockId),
        ["bLk001", "bLk002", "bLk003", "bLk004", "bLk005", "bLk006", "bLk007", "bLk008"]
    );
});

test("createBlockForEntity scaffolds list (style + starter item) and empty divider with accurate outline labels", () => {
    const schema = createDefaultActiveSchema();
    const listBlock = createBlockForEntity(schema, "document", "list", null);
    assert.equal(listBlock.directive, "list");
    assert.equal(getBlockFieldString(listBlock, "style", ""), "unordered");
    const listItems = getBlockFieldsByName(listBlock, "item");
    assert.equal(listItems.length, 1, "new list block must scaffold one starter item row");
    assert.deepEqual(listItems[0].arguments, [
        { kind: "bare", value: "0" },
        { kind: "quoted", value: "" },
    ]);
    assert.equal(formatBlockTypeLabel(listBlock), "List (unordered)");

    listBlock.children[0].arguments[0].value = "ordered";
    assert.equal(formatBlockTypeLabel(listBlock), "List (ordered)");

    const dividerBlock = createBlockForEntity(schema, "document", "divider", null);
    assert.equal(dividerBlock.directive, "divider");
    assert.deepEqual(dividerBlock.children, [], "new divider block must scaffold zero child fields");
    assert.equal(formatBlockTypeLabel(dividerBlock), "Divider");
});

test("buildCreateStubLinkCandidate resolves vault-root and explicit folder stubs while enforcing path safety and collision suppression", () => {
    const entities = [
        {
            blockCount: 2,
            directive: "document",
            fields: [],
            id: WELCOME_ENTITY_ID,
            relativePath: "Welcome to Stratomicon.nom",
            titlePlain: "Welcome to Stratomicon",
        },
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: CORE_DESIGN_ENTITY_ID,
            relativePath: "projects/Core architecture.nom",
            titlePlain: "Core architecture",
        },
    ];
    const vaultFiles = [
        {
            entityDirective: null,
            entityId: null,
            fileName: "Broken Note.nom",
            isNom: true,
            relativePath: "Broken Note.nom",
            sizeBytes: 12,
        },
        {
            entityDirective: null,
            entityId: null,
            fileName: "notes.txt",
            isNom: false,
            relativePath: "archive/notes.txt",
            sizeBytes: 8,
        },
    ];

    // Bare title always targets vault root.
    assert.deepEqual(buildCreateStubLinkCandidate("Design Notes", entities, vaultFiles), {
        blockId: null,
        entityId: null,
        kind: "create",
        label: 'Create "Design Notes"',
        relativePath: "Design Notes.nom",
        subtitle: "Create document · Design Notes.nom",
        title: "Design Notes",
    });

    // Leading slash also targets vault root; optional .nom suffix is stripped cleanly.
    assert.deepEqual(buildCreateStubLinkCandidate("  /Roadmap.nom  ", entities, vaultFiles), {
        blockId: null,
        entityId: null,
        kind: "create",
        label: 'Create "Roadmap"',
        relativePath: "Roadmap.nom",
        subtitle: "Create document · Roadmap.nom",
        title: "Roadmap",
    });

    // Explicit nested folder prefix creates inside that folder.
    assert.deepEqual(
        buildCreateStubLinkCandidate("projects/v2/Auth Flow.NOM", entities, vaultFiles),
        {
            blockId: null,
            entityId: null,
            kind: "create",
            label: 'Create "Auth Flow"',
            relativePath: "projects/v2/Auth Flow.nom",
            subtitle: "Create document · projects/v2/Auth Flow.nom",
            title: "Auth Flow",
        }
    );

    // Same title as a nested entity is allowed at vault root when vault-root path does not collide.
    assert.deepEqual(buildCreateStubLinkCandidate("Core architecture", entities, vaultFiles), {
        blockId: null,
        entityId: null,
        kind: "create",
        label: 'Create "Core architecture"',
        relativePath: "Core architecture.nom",
        subtitle: "Create document · Core architecture.nom",
        title: "Core architecture",
    });

    // Case-insensitive collisions with existing entities or unindexed .nom vault files are suppressed.
    assert.equal(buildCreateStubLinkCandidate("welcome to stratomicon", entities, vaultFiles), null);
    assert.equal(buildCreateStubLinkCandidate("PROJECTS/core architecture", entities, vaultFiles), null);
    assert.equal(buildCreateStubLinkCandidate("broken note", entities, vaultFiles), null);

    // Exact existing Base62 entity IDs are suppressed.
    assert.equal(buildCreateStubLinkCandidate(WELCOME_ENTITY_ID, entities, vaultFiles), null);

    // Invalid paths, traversal, reserved names, BiDi/control chars, and >1024-byte paths are rejected.
    const longFolder = "a".repeat(180);
    const overMaxPath = `${longFolder}/${longFolder}/${longFolder}/${longFolder}/${longFolder}/${longFolder}/Leaf`;
    for (const invalidQuery of [
        "",
        "   ",
        "/",
        "//Note",
        "projects/",
        "projects//Note",
        ".nom",
        "projects/.nom",
        ".hidden",
        ".hidden/Note",
        "../Escape",
        "projects/../Escape",
        "bad\\slash",
        "bad:colon",
        "what?",
        "CON",
        "projects/NUL",
        "CON/Note",
        "trailing.",
        "bidi\u202eoverride",
        "ctrl\u0007bell",
        overMaxPath,
    ]) {
        assert.equal(
            buildCreateStubLinkCandidate(invalidQuery, entities, vaultFiles),
            null,
            `must reject invalid create-stub query ${JSON.stringify(invalidQuery)}`
        );
    }
});

test("getEntityAliases and setEntityAliases normalize, deduplicate case-insensitively, preserve commas/colons, and omit when empty", () => {
    const entity = {
        blocks: [],
        directive: "document",
        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
        id: WELCOME_ENTITY_ID,
        modified: "2026-12-27T00:00:00Z",
    };

    assert.deepEqual(getEntityAliases(entity.fields), []);

    setEntityAliases(entity, [
        "  Rat von Alkara  ",
        "rat von alkara",
        "Alkara, Rat von",
        "English Original: Space Marines",
        "",
        "   ",
    ]);
    assert.deepEqual(getEntityAliases(entity.fields), [
        "Rat von Alkara",
        "Alkara, Rat von",
        "English Original: Space Marines",
    ]);
    const aliasesField = entity.fields.find((field) => field.name === "aliases");
    assert.ok(aliasesField, "aliases direct field must be written");
    assert.deepEqual(aliasesField.arguments, [
        { kind: "quoted", value: "Rat von Alkara" },
        { kind: "quoted", value: "Alkara, Rat von" },
        { kind: "quoted", value: "English Original: Space Marines" },
    ]);

    // Clearing all aliases omits the `aliases` statement while preserving sibling fields.
    setEntityAliases(entity, []);
    assert.equal(
        entity.fields.some((field) => field.name === "aliases"),
        false,
        "empty aliases list must remove the direct field completely"
    );
    assert.equal(entity.fields.length, 1, "sibling doc_spec field must stay intact");
});

test("extractLinkTrigger, filterLinkCandidates, and insertLinkSuggestion support aliases, colons in alias queries, and Insertion I1 labels", () => {
    // Non-entity-ID colon query must remain an entity/alias lookup instead of a block lookup.
    const colonAliasTrigger = extractLinkTrigger("See [[English Original: Space", 29);
    assert.deepEqual(colonAliasTrigger, {
        blockQuery: null,
        entityQuery: "English Original: Space",
        isBlockLookup: false,
        query: "English Original: Space",
        triggerStart: 4,
    });

    // Valid 10-char Base62 entity ID + colon remains a block deep-link lookup.
    const validBlockTrigger = extractLinkTrigger(`See [[${WELCOME_ENTITY_ID}:b1`, 19);
    assert.deepEqual(validBlockTrigger, {
        blockQuery: "b1",
        entityQuery: WELCOME_ENTITY_ID,
        isBlockLookup: true,
        query: `${WELCOME_ENTITY_ID}:b1`,
        triggerStart: 4,
    });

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
                        { kind: "quoted", value: "English Original: Space Marines" },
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
            relativePath: "notes/Deep Space Marines Tactics.nom",
            titlePlain: "Deep Space Marines Tactics",
        },
        {
            blockCount: 1,
            directive: "lore::faction",
            fields: [
                {
                    arguments: [{ kind: "quoted", value: "Imperium Guard" }],
                    name: "aliases",
                },
            ],
            id: "4eXtFn0004",
            modified: "2026-12-27T00:00:00Z",
            relativePath: "factions/Astra Militarum.nom",
            titlePlain: "Astra Militarum",
        },
    ];

    // Exact alias match ("Space Marines") must outrank substring title match ("Deep Space Marines Tactics").
    const spaceMatches = filterLinkCandidates(
        entities,
        [],
        WELCOME_ENTITY_ID,
        { blockQuery: null, entityQuery: "Space Marines", isBlockLookup: false },
        8
    );
    assert.equal(spaceMatches.length, 2);
    assert.equal(spaceMatches[0].entityId, "2aStArT002");
    assert.equal(spaceMatches[0].label, "Adeptus Astartes");
    assert.equal(spaceMatches[0].matchedAlias, "Space Marines");
    assert.ok(
        spaceMatches[0].subtitle.includes("aka Space Marines"),
        `autocomplete subtitle must show matched alias: ${spaceMatches[0].subtitle}`
    );
    assert.equal(spaceMatches[1].entityId, "3sPcStA003");
    assert.equal(spaceMatches[1].matchedAlias, null);

    // Colon-containing alias query finds Adeptus Astartes cleanly.
    const colonMatches = filterLinkCandidates(
        entities,
        [],
        WELCOME_ENTITY_ID,
        colonAliasTrigger,
        8
    );
    assert.equal(colonMatches.length, 1);
    assert.equal(colonMatches[0].entityId, "2aStArT002");
    assert.equal(colonMatches[0].matchedAlias, "English Original: Space Marines");

    // External plugin entity declaring direct `aliases` field is also matched.
    const extMatches = filterLinkCandidates(
        entities,
        [],
        WELCOME_ENTITY_ID,
        { blockQuery: null, entityQuery: "Imperium", isBlockLookup: false },
        8
    );
    assert.equal(extMatches.length, 1);
    assert.equal(extMatches[0].entityId, "4eXtFn0004");
    assert.equal(extMatches[0].matchedAlias, "Imperium Guard");

    // Insertion I1: default omits label; explicit label emits `[[<id>|<label>]]` and sanitizes delimiters.
    assert.deepEqual(
        insertLinkSuggestion("The [[Space Marines", 4, 19, "2aStArT002", null),
        { cursorOffset: 18, text: "The [[2aStArT002]]" }
    );
    assert.deepEqual(
        insertLinkSuggestion("The [[Space Marines", 4, 19, "2aStArT002", null, "Space Marines"),
        { cursorOffset: 32, text: "The [[2aStArT002|Space Marines]]" }
    );
    const sanitizedInsert = insertLinkSuggestion(
        "The [[bad",
        4,
        9,
        "2aStArT002",
        null,
        "Bad[[Nested]|Label\nLine"
    );
    assert.deepEqual(sanitizedInsert, {
        cursorOffset: 38,
        text: "The [[2aStArT002|BadNestedLabel Line]]",
    });
    const parsedSpans = parseInline(sanitizedInsert.text);
    assert.deepEqual(
        parsedSpans.find((span) => span.type === "link"),
        {
            blockId: null,
            label: "BadNestedLabel Line",
            targetId: "2aStArT002",
            type: "link",
        }
    );
    assert.deepEqual(
        insertLinkSuggestion("The [[bad", 4, 9, "2aStArT002", null, "[|]\n"),
        { cursorOffset: 18, text: "The [[2aStArT002]]" }
    );
});

test("parseInline rejects mixed-separator UNC / bare Windows drive file URIs and stays linear on repeated [a]( inputs", async () => {
    const { isValidInlineLocalPath } = await import("../../plugins/core/app-docs/ui/inline.js");

    for (const unsafePath of [
        "/\\server\\share",
        "/\\\\server\\share",
        "file:///%5C%5Cserver%5Cshare",
        "file:///\\server\\share",
        "file:///C:",
    ]) {
        assert.equal(isValidInlineLocalPath(unsafePath), false, `must reject ${unsafePath}`);
        const parsed = parseInline(`[bad](${unsafePath})`);
        assert.equal(
            parsed.some((span) => span.type === "external_link" && span.label === "bad"),
            false,
            `markdown link with unsafe target ${unsafePath} must not parse as external_link`
        );
    }
    assert.equal(isValidInlineLocalPath("file:///C:/Users/Alice"), true);

    const adversarial = `${"[a](".repeat(15_000)})`;
    const startedAt = Date.now();
    const spans = parseInline(adversarial);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(spans.length, 1);
    assert.equal(spans[0].type, "text");
    assert.ok(elapsedMs < 1500, `adversarial [a]( scan must stay linear, took ${elapsedMs}ms`);
});
