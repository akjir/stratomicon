// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and UI integration tests for applying templates to empty / forward-link stub documents
 * (`STRAT-DOC-008`, `ADR-0003`):
 * - Entire `code` block exemption from placeholder expansion and `{{prompt:...}}` scanning
 * - Optional placeholder expansion toggle, destination-aware `{{folder}}`, and `firstEditableBlockId`
 * - Collision detection across both `allEntities` and `vaultFiles` + 1024-byte path limit
 * - Display-mode `.stub-template-bar` one-click quick picks and always-move `default_folder` flow
 * - Preserving Base62 ID and incoming backlinks across forward-link stub creation, hydration, and move
 * - Prompt-bearing quick chips, modal controls, visibility guards, double-click lock, and reactivity
 */

import assert from "node:assert/strict";
import test from "node:test";

import { resolveContextMenuItems } from "../../plugins/core/app-docs/ui/context_menu_items.js";
import {
    getBlockFieldString,
    getDirectFieldString,
    getEntityTags,
} from "../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import {
    applyTemplateToEntityFile,
    extractTemplatePrompts,
} from "../../plugins/core/app-docs/ui/template_engine.js";
import {
    findExistingVaultPathCollision,
    resolveTemplateMovePlan,
} from "../../plugins/core/app-docs/ui/template_picker_shared.js";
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

const FIXED_LOCAL_DATE = new Date(2026, 11, 27, 10, 15, 0);
const PLANET_TEMPLATE_ID = "9tPlPnEt01";
const PERSON_TEMPLATE_ID = "9tPlPrSn02";
const PERSON_PLAIN_TEMPLATE_ID = "9tPlPrSn03";
const BATTLE_TEMPLATE_ID = "9tPlBtTl04";
const EXTERNAL_TEMPLATE_ID = "9tPlExTr05";
const SUBFOLDER_STUB_ID = "4sUbStUb01";
const EXISTING_PLANET_ID = "4eXsPlNt01";

function buildStubVaultFixtures(extraEntities = [], extraFolders = []) {
    const welcome = {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "welTxt", [
                        {
                            arguments: [
                                {
                                    kind: "quoted",
                                    value: `Campaign notes linking [[${SUBFOLDER_STUB_ID}]].`,
                                },
                            ],
                            name: "body",
                        },
                    ]),
                ],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: WELCOME_ENTITY_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "Welcome.nom",
        title: "Welcome",
    };

    const planetTemplate = {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("divider", "tplDiv", []),
                    makeBlock("properties", "tplPrp", [
                        { arguments: [{ kind: "quoted", value: "Planet" }], name: "type" },
                        { arguments: [{ kind: "quoted", value: "{{title}}" }], name: "name" },
                        { arguments: [{ kind: "quoted", value: "{{date}}" }], name: "created" },
                        { arguments: [{ kind: "quoted", value: "{{folder}}" }], name: "folder" },
                    ]),
                    makeBlock("heading", "tplHdg", [
                        { arguments: [{ kind: "bare", value: "2" }], name: "level" },
                        { arguments: [{ kind: "quoted", value: "{{title}} overview" }], name: "text" },
                    ]),
                    makeBlock("code", "tplCod", [
                        { arguments: [{ kind: "quoted", value: "{{title}}-lang" }], name: "language" },
                        {
                            arguments: [
                                {
                                    kind: "quoted",
                                    value: "SELECT '{{title}}' '{{date}}' '{{prompt:Secret}}';",
                                },
                            ],
                            name: "body",
                        },
                    ]),
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "Planet dossier" }], name: "description" },
                    { arguments: [{ kind: "quoted", value: "planets" }], name: "default_folder" },
                    {
                        arguments: [
                            { kind: "quoted", value: "world" },
                            { kind: "quoted", value: "{{folder}}" },
                        ],
                        name: "tags",
                    },
                ],
                id: PLANET_TEMPLATE_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "templates/Planet.nom",
        title: "Planet",
    };

    const personTemplate = {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("properties", "prsPrp", [
                        {
                            arguments: [{ kind: "quoted", value: "{{prompt:Role|Commander}}" }],
                            name: "role",
                        },
                        { arguments: [{ kind: "quoted", value: "{{folder}}" }], name: "folder" },
                    ]),
                    makeBlock("text", "prsTxt", [
                        {
                            arguments: [
                                {
                                    kind: "quoted",
                                    value: "Profile for {{title}} ({{prompt:Role|Commander}}).",
                                },
                            ],
                            name: "body",
                        },
                    ]),
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "Character profile" }], name: "description" },
                    { arguments: [{ kind: "quoted", value: "people" }], name: "default_folder" },
                    { arguments: [{ kind: "quoted", value: "person" }], name: "tags" },
                ],
                id: PERSON_TEMPLATE_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "templates/Person.nom",
        title: "Person",
    };

    const battleTemplate = {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("heading", "btlHdg", [
                        { arguments: [{ kind: "bare", value: "2" }], name: "level" },
                        { arguments: [{ kind: "quoted", value: "Battle of {{title}}" }], name: "text" },
                    ]),
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "Engagement record" }], name: "description" },
                    {
                        arguments: [{ kind: "quoted", value: "{{date}} {{prompt:Campaign|Alpha}}" }],
                        name: "title_pattern",
                    },
                ],
                id: BATTLE_TEMPLATE_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "templates/Battle.nom",
        title: "Battle",
    };

    const externalTemplate = {
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "ext::task" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "External plugin entity" }], name: "description" },
                ],
                id: EXTERNAL_TEMPLATE_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "templates/ExternalTask.nom",
        title: "ExternalTask",
    };

    const subfolderStub = {
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: SUBFOLDER_STUB_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "campaign/General Voss.nom",
        title: "General Voss",
    };

    return createFakeTransport({
        extraEntities: [
            welcome,
            planetTemplate,
            personTemplate,
            battleTemplate,
            externalTemplate,
            subfolderStub,
            ...extraEntities,
        ],
        extraFolders: ["campaign", "drafts", "planets", ...extraFolders],
    });
}

test("applyTemplateToEntityFile skips entire code blocks, honors expandPlaceholders=false, targetRelativePath, and firstEditableBlockId", () => {
    const schema = createDefaultActiveSchema();
    const targetDetail = {
        backlinks: [],
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: "4sTuB00001",
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: "",
        relativePath: "Alkara Prime.nom",
        revision: "sha256:stub-1",
        rulesetErrors: [],
        title: "Alkara Prime",
    };
    const templateDetail = {
        backlinks: [],
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("divider", "div001", []),
                    makeBlock("disabled-plugin::card", "ext001", [
                        { arguments: [{ kind: "quoted", value: "{{title}}" }], name: "label" },
                    ]),
                    makeBlock("code", "cod001", [
                        {
                            arguments: [{ kind: "quoted", value: "{{prompt:Lang|sql}}-{{title}}" }],
                            name: "language",
                        },
                        {
                            arguments: [
                                {
                                    kind: "quoted",
                                    value: "SELECT '{{title}}', '{{date}}', '{{prompt:Query}}';",
                                },
                            ],
                            name: "body",
                        },
                    ]),
                    makeBlock("properties", "prp001", [
                        { arguments: [{ kind: "quoted", value: "{{title}}" }], name: "name" },
                        { arguments: [{ kind: "quoted", value: "{{date}}" }], name: "created" },
                        { arguments: [{ kind: "quoted", value: "{{folder}}" }], name: "folder" },
                    ]),
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "planets" }], name: "default_folder" },
                    { arguments: [{ kind: "quoted", value: "{{folder}}" }], name: "tags" },
                ],
                id: PLANET_TEMPLATE_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: "",
        relativePath: "templates/Planet.nom",
        revision: "sha256:tpl-1",
        rulesetErrors: [],
        title: "Planet",
    };

    // Entire code block (both language and body) must be skipped by prompt scanner.
    const prompts = extractTemplatePrompts(templateDetail);
    assert.deepEqual(
        prompts,
        [],
        "Prompts inside code block language and body must be ignored completely"
    );

    const templateWithTitlePrompt = {
        ...templateDetail,
        file: {
            ...templateDetail.file,
            entity: {
                ...templateDetail.file.entity,
                fields: [
                    ...templateDetail.file.entity.fields,
                    {
                        arguments: [{ kind: "quoted", value: "{{date}} {{prompt:Topic|Weekly}}" }],
                        name: "title_pattern",
                    },
                ],
            },
        },
    };
    assert.equal(
        extractTemplatePrompts(templateWithTitlePrompt).length,
        1,
        "Default prompt extraction includes title_pattern prompts for New from template"
    );
    assert.deepEqual(
        extractTemplatePrompts(templateWithTitlePrompt, { includeTitlePattern: false }),
        [],
        "Apply-to-existing prompt extraction excludes title_pattern-only prompts"
    );

    // Expanding with relocated targetRelativePath expands {{folder}} to destination folder,
    // skips entire code block, and selects first editable block (skipping divider & disabled block).
    const expanded = applyTemplateToEntityFile(targetDetail, templateDetail, schema, {
        expandPlaceholders: true,
        now: FIXED_LOCAL_DATE,
        targetRelativePath: "planets/Alkara Prime.nom",
    });
    assert.equal(expanded.addedBlockCount, 4);
    assert.equal(
        getBlockFieldString(expanded.file.entity.blocks[2], "language", ""),
        "{{prompt:Lang|sql}}-{{title}}",
        "code.language must remain verbatim during template expansion"
    );
    assert.equal(
        getBlockFieldString(expanded.file.entity.blocks[2], "body", ""),
        "SELECT '{{title}}', '{{date}}', '{{prompt:Query}}';",
        "code.body must remain verbatim during template expansion"
    );
    assert.equal(getBlockFieldString(expanded.file.entity.blocks[3], "name", ""), "Alkara Prime");
    assert.equal(getBlockFieldString(expanded.file.entity.blocks[3], "created", ""), "2026-12-27");
    assert.equal(getBlockFieldString(expanded.file.entity.blocks[3], "folder", ""), "planets");
    assert.deepEqual(getEntityTags(expanded.file.entity.fields), ["planets"]);
    assert.equal(
        expanded.firstEditableBlockId,
        expanded.file.entity.blocks[2].id,
        "firstEditableBlockId must skip leading divider and unrecognized/disabled blocks"
    );

    // expandPlaceholders: false keeps placeholders literal across blocks and tags.
    const literal = applyTemplateToEntityFile(targetDetail, templateDetail, schema, {
        expandPlaceholders: false,
        now: FIXED_LOCAL_DATE,
        targetRelativePath: "planets/Alkara Prime.nom",
    });
    assert.equal(getBlockFieldString(literal.file.entity.blocks[3], "name", ""), "{{title}}");
    assert.equal(getBlockFieldString(literal.file.entity.blocks[3], "created", ""), "{{date}}");
    assert.equal(getBlockFieldString(literal.file.entity.blocks[3], "folder", ""), "{{folder}}");
    assert.deepEqual(getEntityTags(literal.file.entity.fields), ["{{folder}}"]);
    assert.equal(
        getDirectFieldString(literal.file.entity.fields, "template", ""),
        PLANET_TEMPLATE_ID
    );
});

test("findExistingVaultPathCollision and resolveTemplateMovePlan detect entity/vaultFile collisions and path limits", () => {
    const state = {
        allEntities: [
            { id: "4sTuB00001", relativePath: "Alkara Prime.nom" },
            { id: EXISTING_PLANET_ID, relativePath: "planets/Existing World.nom" },
        ],
        entityLookup: new Map([
            ["4sTuB00001", { id: "4sTuB00001", relativePath: "Alkara Prime.nom" }],
            [EXISTING_PLANET_ID, { id: EXISTING_PLANET_ID, relativePath: "planets/Existing World.nom" }],
        ]),
        entityPathLookup: new Map([
            ["Alkara Prime.nom", { id: "4sTuB00001", relativePath: "Alkara Prime.nom" }],
            [
                "planets/Existing World.nom",
                { id: EXISTING_PLANET_ID, relativePath: "planets/Existing World.nom" },
            ],
        ]),
        vaultFiles: [
            { entityId: "4sTuB00001", isNom: true, relativePath: "Alkara Prime.nom" },
            { entityId: null, isNom: true, relativePath: "planets/Broken Stub.nom" },
        ],
    };

    assert.equal(
        findExistingVaultPathCollision(state, "Alkara Prime.nom", {
            excludeEntityId: "4sTuB00001",
        }),
        null,
        "Self entity must be excluded from path collision checks"
    );
    assert.equal(
        findExistingVaultPathCollision(state, "PLANETS/existing world.nom", {
            excludeEntityId: "4sTuB00001",
        })?.relativePath,
        "planets/Existing World.nom",
        "Entity collision must match case-insensitively"
    );
    assert.equal(
        findExistingVaultPathCollision(state, "planets/broken stub.nom", {
            excludeEntityId: "4sTuB00001",
        })?.relativePath,
        "planets/Broken Stub.nom",
        "Invalid .nom or non-.nom vault file collision must be detected"
    );

    const makeStub = (relativePath) => ({
        file: { entity: { directive: "document", fields: [], id: "4sTuB00001" } },
        relativePath,
        title: relativePath.split("/").pop().replace(/\.nom$/i, ""),
    });
    const makeTpl = (defaultFolder) => ({
        file: {
            entity: {
                directive: "template",
                fields: [
                    { arguments: [{ kind: "quoted", value: defaultFolder }], name: "default_folder" },
                ],
                id: PLANET_TEMPLATE_ID,
            },
        },
        relativePath: "templates/Planet.nom",
        title: "Planet",
    });

    const normalPlan = resolveTemplateMovePlan(makeStub("Alkara Prime.nom"), makeTpl("planets"), state);
    assert.equal(normalPlan.needsMove, true);
    assert.equal(normalPlan.destinationFolder, "planets");
    assert.equal(normalPlan.destinationPath, "planets/Alkara Prime.nom");
    assert.equal(normalPlan.collisionPath, null);
    assert.equal(normalPlan.pathTooLong, false);

    const alreadyThere = resolveTemplateMovePlan(
        makeStub("planets/Alkara Prime.nom"),
        makeTpl("planets"),
        state
    );
    assert.equal(alreadyThere.needsMove, false, "Stub already in default_folder must not move");

    const entityCollision = resolveTemplateMovePlan(
        makeStub("Existing World.nom"),
        makeTpl("planets"),
        state
    );
    assert.equal(entityCollision.needsMove, true);
    assert.equal(entityCollision.collisionPath, "planets/Existing World.nom");

    const fileCollision = resolveTemplateMovePlan(
        makeStub("Broken Stub.nom"),
        makeTpl("planets"),
        state
    );
    assert.equal(fileCollision.needsMove, true);
    assert.equal(fileCollision.collisionPath, "planets/Broken Stub.nom");

    const unexpandedFolder = resolveTemplateMovePlan(
        makeStub("Alkara Prime.nom"),
        makeTpl("journal/{{year}}"),
        state,
        { expandPlaceholders: false }
    );
    assert.equal(
        unexpandedFolder.needsMove,
        false,
        "Unexpanded placeholder folder must not trigger move when expandPlaceholders is false"
    );

    const tooLongStub = makeStub(`${"a".repeat(900)}.nom`);
    const longFolder = `${"f".repeat(120)}/${"g".repeat(120)}`;
    const tooLongPlan = resolveTemplateMovePlan(tooLongStub, makeTpl(longFolder), state);
    assert.equal(tooLongPlan.pathTooLong, true, "Destination exceeding 1024 UTF-8 bytes must be flagged");
});

test("forward-link stub opens in Display mode with one-click stub template bar, moves to default_folder, preserves ID/backlinks, and undoes via Ctrl+Z", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = buildStubVaultFixtures();
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // 1. Open Welcome.nom, switch to Edit mode, create forward-link stub [[Alkara Prime via autocomplete.
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const textSurface = documentObject
        .getElementById("display-blocks")
        .querySelector(".block-text-body");
    assert.ok(textSurface, "Welcome text block surface must render");
    textSurface.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const bodyTextarea = documentObject
        .getElementById("display-blocks")
        .querySelector("textarea");
    assert.ok(bodyTextarea, "Inline text editor must open");
    bodyTextarea.value = `${bodyTextarea.value} Explore [[Alkara Prime`;
    bodyTextarea.setSelectionRange(bodyTextarea.value.length, bodyTextarea.value.length);
    bodyTextarea.dispatchEvent({ type: "input" });
    await flushMicrotasks();

    const popover = documentObject.body.querySelector(".link-autocomplete");
    const createStubOption = popover?.querySelector('[data-candidate-kind="create"]') ?? null;
    assert.ok(createStubOption, 'Autocomplete must offer Create "Alkara Prime" stub action');
    assert.ok(
        String(createStubOption.textContent ?? "").includes('Create "Alkara Prime"'),
        'Stub option must display Create "Alkara Prime"'
    );
    bodyTextarea.dispatchEvent({
        key: "Enter",
        preventDefault() {},
        stopPropagation() {},
        type: "keydown",
    });
    await flushMicrotasks();
    await flushMicrotasks();

    const linkMatch = bodyTextarea.value.match(/Explore \[\[([0-9A-Za-z]{10})\]\]/);
    assert.ok(linkMatch, "Forward-link stub creation must insert canonical Base62 [[<id>]] link");
    const stubEntityId = linkMatch[1];

    // Commit inline edit and switch back to Display mode.
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    // 2. Click the [[<stubEntityId>]] link in Display mode.
    const forwardLink = documentObject
        .getElementById("display-blocks")
        .querySelector(`[data-link-target-id="${stubEntityId}"]`);
    assert.ok(forwardLink, "Rendered Display view must include clickable forward link to stub");
    forwardLink.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(documentObject.getElementById("doc-id-badge").textContent, stubEntityId);
    assert.equal(
        documentObject.getElementById("display-pane").dataset.mode,
        "display",
        "Following forward link opens stub in Display mode"
    );

    // 3. Verify .stub-template-bar is visible in Display mode with compatible quick picks only.
    const stubBar = documentObject.getElementById("stub-template-bar");
    const applyDialogBtn = documentObject.getElementById("empty-doc-apply-template-button");
    assert.ok(stubBar, "Viewport must render #stub-template-bar");
    assert.equal(stubBar.hidden, false, "Stub template bar must be visible in Display mode");
    assert.equal(applyDialogBtn.hidden, false, "Apply template button must be visible on stub");

    const pickButtons = stubBar.querySelectorAll(".stub-template-pick-btn");
    const pickIds = pickButtons.map((button) => button.dataset.templateId);
    assert.ok(pickIds.includes(PLANET_TEMPLATE_ID), "Compatible Planet template chip must appear");
    assert.ok(pickIds.includes(PERSON_TEMPLATE_ID), "Compatible Person template chip must appear");
    assert.ok(pickIds.includes(BATTLE_TEMPLATE_ID), "Compatible Battle template chip must appear");
    assert.ok(
        !pickIds.includes(EXTERNAL_TEMPLATE_ID),
        "Incompatible ext::task template must be excluded from document stub bar"
    );
    const planetChip = pickButtons.find((button) => button.dataset.templateId === PLANET_TEMPLATE_ID);
    assert.ok(
        String(planetChip.textContent ?? "").includes("planets/"),
        "Template chip with default_folder must show destination folder hint"
    );

    // Workspace context menu in Display mode on empty stub must expose "Apply template...".
    documentObject.dispatchEvent({
        clientX: 40,
        clientY: 40,
        target: documentObject.getElementById("display-pane"),
        type: "contextmenu",
    });
    const displayContextApply = documentObject
        .querySelectorAll(".context-menu-item")
        .find((button) => String(button.textContent ?? "").includes("Apply template"));
    assert.ok(displayContextApply, "Display-mode workspace context menu on stub must include Apply template...");

    // 4. Click Planet quick chip (1 click) -> populates blocks, expands placeholders, skips code block,
    //    moves to planets/Alkara Prime.nom, preserves ID & backlinks, switches to Edit mode, skips divider focus.
    planetChip.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    const hydratedDetail = await transport.getEntity(stubEntityId);
    assert.equal(hydratedDetail.file.entity.id, stubEntityId, "Base62 ID must be preserved");
    assert.equal(
        hydratedDetail.relativePath,
        "planets/Alkara Prime.nom",
        "One-click apply must move stub into template default_folder"
    );
    assert.ok(
        hydratedDetail.backlinks.some((link) => link.sourceEntityId === WELCOME_ENTITY_ID),
        "Incoming backlink from Welcome.nom must remain intact after hydration and move"
    );
    assert.equal(hydratedDetail.file.entity.blocks.length, 4);
    assert.equal(getDirectFieldString(hydratedDetail.file.entity.fields, "template", ""), PLANET_TEMPLATE_ID);
    assert.deepEqual(getEntityTags(hydratedDetail.file.entity.fields), ["world", "planets"]);
    assert.equal(getBlockFieldString(hydratedDetail.file.entity.blocks[1], "name", ""), "Alkara Prime");
    assert.equal(getBlockFieldString(hydratedDetail.file.entity.blocks[1], "folder", ""), "planets");
    assert.match(
        getBlockFieldString(hydratedDetail.file.entity.blocks[1], "created", ""),
        /^\d{4}-\d{2}-\d{2}$/
    );
    assert.equal(
        getBlockFieldString(hydratedDetail.file.entity.blocks[3], "language", ""),
        "{{title}}-lang",
        "code.language must remain verbatim"
    );
    assert.equal(
        getBlockFieldString(hydratedDetail.file.entity.blocks[3], "body", ""),
        "SELECT '{{title}}' '{{date}}' '{{prompt:Secret}}';",
        "code.body must remain verbatim"
    );
    assert.equal(
        documentObject.getElementById("display-pane").dataset.mode,
        "edit",
        "Applying template must switch stub into Edit mode"
    );
    const editingCard = documentObject
        .getElementById("display-blocks")
        .querySelector(".block-card-editing, .inline-editing-block");
    assert.equal(
        editingCard?.dataset.blockId,
        hydratedDetail.file.entity.blocks[1].id,
        "Initial focus must skip leading divider and open on first editable properties block"
    );
    assert.equal(stubBar.hidden, true, "Stub bar must hide after applying template");
    assert.equal(applyDialogBtn.hidden, true, "Apply template button must hide after applying template");

    // 5. Ctrl+Z undoes applied template blocks in a single step cleanly after move.
    documentObject.activeElement = documentObject.body;
    documentObject.dispatchEvent({ ctrlKey: true, key: "z", shiftKey: false, type: "keydown" });
    await flushMicrotasks();
    await flushMicrotasks();

    const undoneDetail = await transport.getEntity(stubEntityId);
    assert.equal(undoneDetail.file.entity.blocks.length, 0, "Ctrl+Z must undo applied blocks");
    assert.equal(stubBar.hidden, false, "Undoing back to zero blocks restores stub template bar");
});

test("subfolder stubs always move to default_folder, while destination collisions keep blocks in place without overwriting", async (t) => {
    const personPlainTemplate = {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "pplTxt", [
                        { arguments: [{ kind: "quoted", value: "Dossier for {{title}} in {{folder}}." }], name: "body" },
                    ]),
                ],
                directive: "template",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                    { arguments: [{ kind: "quoted", value: "people" }], name: "default_folder" },
                ],
                id: PERSON_PLAIN_TEMPLATE_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "templates/PersonQuick.nom",
        title: "PersonQuick",
    };
    const existingPlanet = {
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "exsTxt", [
                        { arguments: [{ kind: "quoted", value: "Original planet body." }], name: "body" },
                    ]),
                ],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: EXISTING_PLANET_ID,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "planets/Vela IV.nom",
        title: "Vela IV",
    };
    const collidingStubId = "4cOlStUb01";
    const collidingStub = {
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: collidingStubId,
                modified: "2026-12-27T00:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        relativePath: "drafts/vela iv.nom",
        title: "vela iv",
    };

    const documentObject = createMockDocumentFromIndexHtml();
    const transport = buildStubVaultFixtures([personPlainTemplate, existingPlanet, collidingStub]);
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // 1. Open subfolder stub campaign/General Voss.nom and click PersonQuick -> always moves to people/General Voss.nom.
    expandFileTreeFolder(documentObject, "campaign");
    const vossRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === SUBFOLDER_STUB_ID);
    assert.ok(vossRow, "Subfolder stub must appear in explorer");
    vossRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const personQuickChip = documentObject
        .getElementById("stub-template-bar")
        .querySelector(`[data-template-id="${PERSON_PLAIN_TEMPLATE_ID}"]`);
    assert.ok(personQuickChip, "PersonQuick chip must appear on subfolder stub");
    personQuickChip.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    const movedVoss = await transport.getEntity(SUBFOLDER_STUB_ID);
    assert.equal(
        movedVoss.relativePath,
        "people/General Voss.nom",
        "Subfolder stub must always move to template default_folder"
    );
    assert.equal(
        getBlockFieldString(movedVoss.file.entity.blocks[0], "body", ""),
        "Dossier for General Voss in people."
    );
    assert.ok(
        movedVoss.backlinks.some((link) => link.sourceEntityId === WELCOME_ENTITY_ID),
        "Incoming backlink must survive subfolder-to-default_folder move"
    );

    // 2. Open drafts/vela iv.nom (case-insensitive collision with planets/Vela IV.nom) and click Planet chip.
    expandFileTreeFolder(documentObject, "drafts");
    const moveCountBeforeCollision = transport.calls.moveEntity.length;
    const collidingRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === collidingStubId);
    assert.ok(collidingRow, "Colliding stub must appear in explorer");
    collidingRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const planetChip = documentObject
        .getElementById("stub-template-bar")
        .querySelector(`[data-template-id="${PLANET_TEMPLATE_ID}"]`);
    assert.ok(planetChip, "Planet chip must appear on colliding stub");
    planetChip.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(
        transport.calls.moveEntity.length,
        moveCountBeforeCollision,
        "Destination collision must not call moveEntity"
    );
    const savedInPlace = await transport.getEntity(collidingStubId);
    assert.equal(savedInPlace.relativePath, "drafts/vela iv.nom", "Colliding stub stays in place");
    assert.equal(savedInPlace.file.entity.blocks.length, 4, "Template blocks must still save in place");
    assert.equal(
        getBlockFieldString(savedInPlace.file.entity.blocks[1], "folder", ""),
        "drafts",
        "{{folder}} must reflect actual kept folder when move is blocked by collision"
    );
    const untouchedOriginal = await transport.getEntity(EXISTING_PLANET_ID);
    assert.equal(
        getBlockFieldString(untouchedOriginal.file.entity.blocks[0], "body", ""),
        "Original planet body.",
        "Existing colliding document must remain untouched"
    );
});

test("prompt-bearing quick chip opens pre-selected Apply modal with hidden insertion mode and Move/Expand checkboxes", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = buildStubVaultFixtures();
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Open empty stub campaign/General Voss.nom.
    expandFileTreeFolder(documentObject, "campaign");
    const vossRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === SUBFOLDER_STUB_ID);
    vossRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    // Click Person quick chip (has {{prompt:Role|Commander}}) -> must open modal pre-selected to Person.
    const personChip = documentObject
        .getElementById("stub-template-bar")
        .querySelector(`[data-template-id="${PERSON_TEMPLATE_ID}"]`);
    assert.ok(personChip, "Person chip must appear");
    personChip.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const applyForm = documentObject.querySelector(".template-dialog-form");
    assert.ok(applyForm, "Clicking prompt-bearing quick chip must open Apply template dialog");
    const activeOption = applyForm.querySelector(".template-picker-item-active");
    assert.equal(
        activeOption?.dataset.templateId,
        PERSON_TEMPLATE_ID,
        "Dialog must pre-select the clicked prompt-bearing template"
    );
    const modeSection = applyForm.querySelector(".template-dialog-mode-section");
    assert.equal(modeSection?.hidden, true, "Insertion mode section must hide on empty stub");

    const moveCheckbox = documentObject.getElementById("apply-template-move-checkbox");
    const expandCheckbox = documentObject.getElementById("apply-template-expand-checkbox");
    assert.ok(moveCheckbox, "Move to default folder checkbox must render");
    assert.equal(moveCheckbox.checked, true, "Move checkbox must default to checked");
    assert.ok(expandCheckbox, "Expand placeholders checkbox must render");
    assert.equal(expandCheckbox.checked, true, "Expand placeholders checkbox must default to checked");

    // Uncheck both Move and Expand placeholders, then submit -> stays in campaign/ with literal tokens.
    moveCheckbox.checked = false;
    moveCheckbox.dispatchEvent({ type: "change" });
    expandCheckbox.checked = false;
    expandCheckbox.dispatchEvent({ type: "change" });

    applyForm.dispatchEvent({ type: "submit" });
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    const detail = await transport.getEntity(SUBFOLDER_STUB_ID);
    assert.equal(detail.relativePath, "campaign/General Voss.nom", "Unchecking Move must keep original path");
    assert.equal(
        getBlockFieldString(detail.file.entity.blocks[0], "role", ""),
        "{{prompt:Role|Commander}}",
        "Unchecking Expand placeholders must preserve literal prompt token"
    );
    assert.equal(
        getBlockFieldString(detail.file.entity.blocks[1], "body", ""),
        "Profile for {{title}} ({{prompt:Role|Commander}}).",
        "Unchecking Expand placeholders must preserve literal {{title}} token"
    );

    // On a non-empty document, opening Apply template dialog shows insertion mode section.
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const welcomeRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === WELCOME_ENTITY_ID);
    welcomeRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    documentObject.dispatchEvent({
        clientX: 40,
        clientY: 40,
        target: documentObject.getElementById("display-pane"),
        type: "contextmenu",
    });
    const editContextApply = documentObject
        .querySelectorAll(".context-menu-item")
        .find((button) => String(button.textContent ?? "").includes("Apply template"));
    assert.ok(editContextApply, "Edit context menu must include Apply template...");
    editContextApply.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const nonEmptyForm = documentObject.querySelector(".template-dialog-form");
    const nonEmptyModeSection = nonEmptyForm?.querySelector(".template-dialog-mode-section");
    assert.equal(
        nonEmptyModeSection?.hidden,
        false,
        "Insertion mode section must be visible on non-empty documents"
    );
});

test("stub bar obeys visibility guards, double-click lock, and reactive template metadata updates", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = buildStubVaultFixtures();
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    const stubBar = documentObject.getElementById("stub-template-bar");

    // 1. Hidden on non-empty document (Welcome.nom).
    assert.equal(stubBar.hidden, true, "Stub bar must be hidden on non-empty document");

    // 2. Hidden on template entity.
    expandFileTreeFolder(documentObject, "templates");
    const templateRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === PLANET_TEMPLATE_ID);
    templateRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(stubBar.hidden, true, "Stub bar must be hidden when viewing a template");

    // 3. Open stub, verify hidden in Raw mode, visible again when exiting Raw mode.
    expandFileTreeFolder(documentObject, "campaign");
    const vossRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === SUBFOLDER_STUB_ID);
    vossRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(stubBar.hidden, false, "Stub bar visible on empty stub");

    documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(stubBar.hidden, true, "Stub bar must hide in Raw .nom mode");

    documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(stubBar.hidden, false, "Stub bar reappears when returning from Raw mode");

    // 4. Double-click guard: two synchronous clicks on Battle chip trigger only one saveEntity call.
    const savesBefore = transport.calls.saveEntity.length;
    const battleChip = stubBar.querySelector(`[data-template-id="${BATTLE_TEMPLATE_ID}"]`);
    assert.ok(battleChip, "Battle chip must exist");
    battleChip.dispatchEvent({ type: "click" });
    battleChip.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
        transport.calls.saveEntity.length,
        savesBefore + 1,
        "Double-clicking a quick template chip must trigger only one saveEntity call"
    );

    // 5. Vault with zero compatible templates hides stub bar even on an empty document.
    const incompatibleDoc = createMockDocumentFromIndexHtml();
    const incompatibleTransport = createFakeTransport({
        extraEntities: [
            {
                file: {
                    deleted: [],
                    entity: {
                        blocks: [],
                        directive: "document",
                        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                        id: WELCOME_ENTITY_ID,
                        modified: "2026-12-27T00:00:00Z",
                    },
                    nomVersion: "1.0.0",
                },
                relativePath: "Blank.nom",
                title: "Blank",
            },
            {
                file: {
                    deleted: [],
                    entity: {
                        blocks: [],
                        directive: "template",
                        fields: [
                            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                            { arguments: [{ kind: "bare", value: "ext::task" }], name: "target_entity" },
                        ],
                        id: TASK_TEMPLATE_ENTITY_ID,
                        modified: "2026-12-27T00:00:00Z",
                    },
                    nomVersion: "1.0.0",
                },
                relativePath: "templates/ExternalOnly.nom",
                title: "ExternalOnly",
            },
        ],
    });
    const incompatibleApp = mountApp({
        documentObject: incompatibleDoc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport: incompatibleTransport,
    });
    t.after(() => incompatibleApp.dispose());

    await incompatibleApp.ready;
    await flushMicrotasks();

    assert.equal(
        incompatibleDoc.getElementById("stub-template-bar").hidden,
        true,
        "Stub bar must stay hidden when no compatible templates exist"
    );

    // 6. Verify context_menu_items pure helper exposes Apply template on Display-mode stub only.
    const displayStubMenu = resolveContextMenuItems(documentObject.getElementById("display-pane"), {
        actions: {
            addBlock() {},
            applyInlineFormat() {
                return false;
            },
            applyTemplate() {},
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
        pane: {
            activeDetail: {
                file: {
                    entity: {
                        blocks: [],
                        directive: "document",
                        fields: [],
                        id: "4sTuB00001",
                    },
                },
            },
            activeInvalidNom: null,
            draftFile: null,
            editMode: false,
            rawMode: false,
        },
        paneId: "win-1",
        state: { activeSchema: createDefaultActiveSchema() },
    });
    assert.ok(
        displayStubMenu.some((item) => item.label === "Apply template..."),
        "resolveContextMenuItems must expose Apply template... in Display mode on empty stub"
    );
});

test("reactive template metadata updates refresh open stub bar folder hints", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = buildStubVaultFixtures();
    const app = mountApp({
        documentObject,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    await flushMicrotasks();

    // Open Planet template first, split right so the second window holds Planet template,
    // then switch the primary window to General Voss stub.
    expandFileTreeFolder(documentObject, "templates");
    expandFileTreeFolder(documentObject, "campaign");
    const templateRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === PLANET_TEMPLATE_ID);
    assert.ok(templateRow, "Planet template must appear in explorer");
    templateRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    documentObject.getElementById("split-viewport-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const splitPaneId = documentObject.querySelectorAll(".tile-window")[1]?.dataset.windowId;
    assert.ok(splitPaneId, "Split viewport must mount a second tile window");

    const vossRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.dataset.entityId === SUBFOLDER_STUB_ID);
    vossRow.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    documentObject.getElementById(`${splitPaneId}-mode-toggle-button`).dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const folderInput = documentObject
        .getElementById(`${splitPaneId}-display-blocks`)
        .querySelector(".template-default-folder-input");
    assert.ok(folderInput, "Template Edit view must render default_folder input");
    folderInput.value = "worlds/core";
    folderInput.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    await flushMicrotasks();

    const updatedPlanetChip = documentObject
        .getElementById("stub-template-bar")
        .querySelector(`[data-template-id="${PLANET_TEMPLATE_ID}"]`);
    assert.ok(
        String(updatedPlanetChip?.textContent ?? "").includes("worlds/core/"),
        "Editing template default_folder must reactively refresh folder hint on open stub bar"
    );
});
