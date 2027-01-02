// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { resolveBlockDropTarget } from "../../plugins/core/app-docs/ui/block_drag.js";
import { buildInlineBlockPickerCard } from "../../plugins/core/app-docs/ui/block_insert_picker.js";
import {
    buildBlockMenuItems,
    buildWorkspaceMenuItems,
} from "../../plugins/core/app-docs/ui/context_menu_editor.js";
import { classifySingleEntityPatch } from "../../plugins/core/app-docs/ui/entity_patch_diff.js";
import {
    canDeleteOrCutBlock,
    canInsertAtGap,
    canMoveBlockByDelta,
    canMoveBlockToIndex,
    canSetBlockFixedMode,
    computeFixedBlockPolicy,
    getBlockActionCapabilities,
    getBlockFixedMode,
    getEntityFixedMode,
    resolveDefaultInsertGap,
    setBlockFixedMode,
    setEntityFixedAll,
    stripFixedAttributeFromBlock,
} from "../../plugins/core/app-docs/ui/fixed_blocks_model.js";
import {
    applyTemplateToEntityFile,
    buildTemplateFromEntity,
    instantiateTemplateWithMeta,
} from "../../plugins/core/app-docs/ui/template_engine.js";
import {
    createDefaultActiveSchema,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
} from "./helpers/mock_dom.mjs";

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function createWindowFocusMockGlobal(doc) {
    return createMockGlobalObject({
        document: doc,
        innerHeight: 800,
        innerWidth: 1280,
    });
}

function makeBlock(id, directive = "text", attributes = undefined, body = "Body") {
    const block = {
        children:
            directive === "text"
                ? [{ arguments: [{ kind: "quoted", value: body }], kind: "field", name: "body" }]
                : [],
        directive,
        id,
        modified: "2026-12-30T00:00:00Z",
    };
    if (attributes !== undefined) {
        block.attributes = attributes;
    }
    return block;
}

function makeEntity(directive, blocks, attributes = undefined, fields = []) {
    const entity = {
        blocks,
        directive,
        fields,
        id: "8dOcTeSt01",
        modified: "2026-12-30T00:00:00Z",
    };
    if (attributes !== undefined) {
        entity.attributes = attributes;
    }
    return entity;
}

test("fixed_blocks_model computes exact gap, move, delete, and lock zones across edge cases", () => {
    // 1. Pinned top prefix + free middle + pinned bottom suffix
    const doc = makeEntity("document", [
        makeBlock("b0", "properties", { fixed: "top" }),
        makeBlock("b1", "heading", { fixed: "top" }),
        makeBlock("b2", "text"),
        makeBlock("b3", "text"),
        makeBlock("b4", "callout", { fixed: "bottom" }),
    ]);
    const policy = computeFixedBlockPolicy(doc);
    assert.equal(policy.enforced, true);
    assert.equal(policy.entityFixedAll, false);
    assert.equal(policy.minAllowedGap, 2);
    assert.equal(policy.maxAllowedGap, 4);
    assert.equal(policy.hasAllowedGap, true);
    assert.equal(policy.defaultAppendGap, 4);
    assert.equal(resolveDefaultInsertGap(doc), 4);

    assert.equal(canInsertAtGap(doc, 0), false);
    assert.equal(canInsertAtGap(doc, 1), false);
    assert.equal(canInsertAtGap(doc, 2), true);
    assert.equal(canInsertAtGap(doc, 3), true);
    assert.equal(canInsertAtGap(doc, 4), true);
    assert.equal(canInsertAtGap(doc, 5), false);

    assert.equal(canDeleteOrCutBlock(doc, 0), false);
    assert.equal(canDeleteOrCutBlock(doc, 1), false);
    assert.equal(canDeleteOrCutBlock(doc, 2), true);
    assert.equal(canDeleteOrCutBlock(doc, 4), false);

    assert.equal(canMoveBlockByDelta(doc, 0, 1), false);
    assert.equal(canMoveBlockByDelta(doc, 2, -1), false);
    assert.equal(canMoveBlockByDelta(doc, 2, 1), true);
    assert.equal(canMoveBlockByDelta(doc, 3, -1), true);
    assert.equal(canMoveBlockByDelta(doc, 3, 1), false);
    assert.equal(canMoveBlockToIndex(doc, 2, 4), false);

    // 2. Empty middle zone between fixed=top and fixed=bottom keeps exact gap 1 open
    const emptyMiddle = makeEntity("document", [
        makeBlock("top1", "properties", { fixed: "top" }),
        makeBlock("bot1", "callout", { fixed: "bottom" }),
    ]);
    const middlePolicy = computeFixedBlockPolicy(emptyMiddle);
    assert.equal(middlePolicy.minAllowedGap, 1);
    assert.equal(middlePolicy.maxAllowedGap, 1);
    assert.equal(middlePolicy.hasAllowedGap, true);
    assert.equal(middlePolicy.defaultAppendGap, 1);
    assert.equal(getBlockActionCapabilities(emptyMiddle, 0).canInsertAbove, false);
    assert.equal(getBlockActionCapabilities(emptyMiddle, 0).canInsertBelow, true);
    assert.equal(getBlockActionCapabilities(emptyMiddle, 1).canInsertAbove, true);
    assert.equal(getBlockActionCapabilities(emptyMiddle, 1).canInsertBelow, false);

    // 3. Single free block sandwiched between top and bottom cannot drag or move
    const sandwich = makeEntity("document", [
        makeBlock("top1", "properties", { fixed: "top" }),
        makeBlock("mid1", "text"),
        makeBlock("bot1", "callout", { fixed: "bottom" }),
    ]);
    const midCaps = getBlockActionCapabilities(sandwich, 1);
    assert.equal(midCaps.canDrag, false);
    assert.equal(midCaps.canMoveUp, false);
    assert.equal(midCaps.canMoveDown, false);
    assert.equal(midCaps.canDelete, true);
    assert.equal(midCaps.canInsertAbove, true);
    assert.equal(midCaps.canInsertBelow, true);

    // 4. fixed=lock blocks cannot move/delete/cut but allow insertions & free blocks crossing them
    const withLock = makeEntity("document", [
        makeBlock("top1", "properties", { fixed: "top" }),
        makeBlock("free1", "text"),
        makeBlock("lock1", "divider", { fixed: "lock" }),
        makeBlock("free2", "text"),
        makeBlock("bot1", "callout", { fixed: "bottom" }),
    ]);
    const lockCaps = getBlockActionCapabilities(withLock, 2);
    assert.equal(lockCaps.fixedMode, "lock");
    assert.equal(lockCaps.canDelete, false);
    assert.equal(lockCaps.canCut, false);
    assert.equal(lockCaps.canDrag, false);
    assert.equal(lockCaps.canInsertAbove, true);
    assert.equal(lockCaps.canInsertBelow, true);
    assert.equal(canMoveBlockByDelta(withLock, 1, 1), true);
    assert.equal(canMoveBlockByDelta(withLock, 3, -1), true);

    // 5. Entity fixed=all locks all gaps, moves, deletes, cuts, and pinning
    const lockedDoc = makeEntity("document", [makeBlock("b0", "text")], { fixed: "all" });
    const lockedPolicy = computeFixedBlockPolicy(lockedDoc);
    assert.equal(lockedPolicy.entityFixedAll, true);
    assert.equal(lockedPolicy.hasAllowedGap, false);
    assert.equal(lockedPolicy.defaultAppendGap, null);
    assert.equal(canInsertAtGap(lockedDoc, 0), false);
    assert.equal(canInsertAtGap(lockedDoc, 1), false);
    assert.equal(canDeleteOrCutBlock(lockedDoc, 0), false);
    assert.equal(canSetBlockFixedMode(lockedDoc, 0, "top"), false);

    // 6. Contradictory Raw .nom (bottom before top) fails closed without crashing
    const contradictory = makeEntity("document", [
        makeBlock("b0", "text", { fixed: "bottom" }),
        makeBlock("b1", "text", { fixed: "top" }),
    ]);
    const contraPolicy = computeFixedBlockPolicy(contradictory);
    assert.equal(contraPolicy.minAllowedGap, 2);
    assert.equal(contraPolicy.maxAllowedGap, 0);
    assert.equal(contraPolicy.hasAllowedGap, false);
    assert.equal(contraPolicy.defaultAppendGap, null);
    assert.equal(canInsertAtGap(contradictory, 0), false);
    assert.equal(canInsertAtGap(contradictory, 1), false);
    assert.equal(canInsertAtGap(contradictory, 2), false);

    // 7. Unrecognized fixed values and plugin attributes are ignored without error and preserved
    const unknownFixed = makeEntity(
        "document",
        [makeBlock("b0", "text", { "acme::pin": "1", fixed: "future_mode" })],
        { "acme::scope": "team", fixed: "custom" }
    );
    assert.equal(getEntityFixedMode(unknownFixed), null);
    assert.equal(getBlockFixedMode(unknownFixed.blocks[0]), null);
    assert.equal(canDeleteOrCutBlock(unknownFixed, 0), true);
    stripFixedAttributeFromBlock(unknownFixed.blocks[0]);
    assert.deepEqual(unknownFixed.blocks[0].attributes, { "acme::pin": "1" });
});

test("fixed_blocks_model enforces template exemption, document one-way lock, and 16-attribute cap", () => {
    const template = makeEntity(
        "template",
        [
            makeBlock("t0", "properties", { fixed: "top" }),
            makeBlock("t1", "text", { fixed: "bottom" }),
        ],
        { fixed: "all" }
    );
    const tplPolicy = computeFixedBlockPolicy(template);
    assert.equal(tplPolicy.enforced, false);
    assert.equal(tplPolicy.entityFixedAll, true);
    assert.equal(tplPolicy.hasAnyFixedBlock, true);
    assert.equal(tplPolicy.hasAllowedGap, true);
    assert.equal(canInsertAtGap(template, 0), true);
    assert.equal(canInsertAtGap(template, 2), true);
    assert.equal(canDeleteOrCutBlock(template, 0), true);
    assert.equal(canMoveBlockToIndex(template, 0, 1), true);
    assert.equal(canSetBlockFixedMode(template, 0, null), true);
    assert.equal(canSetBlockFixedMode(template, 0, "lock"), true);

    const doc = makeEntity("document", [
        makeBlock("d0", "properties", { fixed: "top" }),
        makeBlock("d1", "text"),
    ]);
    assert.equal(canSetBlockFixedMode(doc, 0, null), false);
    assert.equal(canSetBlockFixedMode(doc, 0, "lock"), false);
    assert.equal(canSetBlockFixedMode(doc, 1, null), false);
    assert.equal(canSetBlockFixedMode(doc, 1, "lock"), true);
    assert.equal(canSetBlockFixedMode(doc, 1, "bottom"), true);

    // 16-attribute ceiling guard + prototype-key safety
    const fullAttrs = {};
    for (let index = 0; index < 16; index += 1) {
        fullAttrs[`k${index}`] = "1";
    }
    const cappedBlock = makeBlock("c0", "text", fullAttrs);
    assert.equal(setBlockFixedMode(cappedBlock, "top"), false);
    const cappedEntity = makeEntity("template", [], fullAttrs);
    assert.equal(setEntityFixedAll(cappedEntity, true), false);

    const editableBlock = makeBlock("e0", "text", JSON.parse('{"__proto__":"bad","acme::k":"v"}'));
    assert.equal(setBlockFixedMode(editableBlock, "lock"), true);
    assert.deepEqual(editableBlock.attributes, { "acme::k": "v", fixed: "lock" });
    assert.equal(setBlockFixedMode(editableBlock, null), true);
    assert.deepEqual(editableBlock.attributes, { "acme::k": "v" });
});

test("resolveBlockDropTarget clamps drop indicators strictly inside allowed fixed-block gaps", () => {
    const metrics = [
        { height: 40, top: 0 }, // b0 fixed=top
        { height: 40, top: 50 }, // b1 free
        { height: 40, top: 100 }, // b2 free
        { height: 40, top: 150 }, // b3 fixed=bottom
    ];
    const range = { max: 3, min: 1 };

    // Dragging b1 above b0 clamps to slot 1 (= sourceIndex) -> no drop indicator above fixed=top
    const upBlocked = resolveBlockDropTarget(metrics, 1, 5, range);
    assert.equal(upBlocked.changed, false);

    // Dragging b1 far below b3 clamps to slot 3 -> places cleanly after b2 (above fixed=bottom)
    const downClamped = resolveBlockDropTarget(metrics, 1, 260, range);
    assert.equal(downClamped.changed, true);
    assert.equal(downClamped.destinationIndex, 2);
    assert.equal(downClamped.indicatorEdge, "after");
    assert.equal(downClamped.indicatorIndex, 2);

    // Inverted range (contradictory Raw .nom) never allows dropping
    const emptyRange = resolveBlockDropTarget(metrics, 1, 130, { max: 0, min: 2 });
    assert.equal(emptyRange.changed, false);
});

test("classifySingleEntityPatch diffs entity and block header attributes accurately", () => {
    const baseFile = {
        deleted: [],
        entity: makeEntity("document", [makeBlock("b1", "text", undefined, "Hello")]),
        nomVersion: "1.0.0",
    };

    // Entity header attribute change falls back to full save_entity (returns null)
    const lockedEntityFile = structuredClone(baseFile);
    lockedEntityFile.entity.attributes = { fixed: "all" };
    assert.equal(classifySingleEntityPatch(baseFile, lockedEntityFile), null);

    // Block header attribute change classifies as update_block with changes.attributes
    const pinnedBlockFile = structuredClone(baseFile);
    pinnedBlockFile.entity.blocks[0].attributes = { fixed: "top" };
    const patch = classifySingleEntityPatch(baseFile, pinnedBlockFile);
    assert.equal(patch?.kind, "update_block");
    assert.equal(patch?.blockId, "b1");
    assert.deepEqual(patch?.changes?.attributes, { fixed: "top" });

    // Clearing block attributes emits empty attributes replacement object
    const clearedPatch = classifySingleEntityPatch(pinnedBlockFile, baseFile);
    assert.equal(clearedPatch?.kind, "update_block");
    assert.deepEqual(clearedPatch?.changes?.attributes, {});

    // Appending a block with attributes preserves them on append_block
    const appendedFile = structuredClone(baseFile);
    appendedFile.entity.blocks.push(makeBlock("b2", "text", { fixed: "bottom" }, "Footer"));
    const appendPatch = classifySingleEntityPatch(baseFile, appendedFile);
    assert.equal(appendPatch?.kind, "append_block");
    assert.deepEqual(appendPatch?.block?.attributes, { fixed: "bottom" });
});

test("template_engine propagates fixed attributes on instantiate, save-as-template, and apply-to-existing", () => {
    const schema = createDefaultActiveSchema();
    const templateDetail = {
        file: {
            deleted: [],
            entity: makeEntity(
                "template",
                [
                    makeBlock("tpl-top", "properties", { "acme::k": "1", fixed: "top" }),
                    makeBlock("tpl-lock", "divider", { fixed: "lock" }),
                    makeBlock("tpl-bot", "text", { fixed: "bottom" }, "Footer {{title}}"),
                ],
                { "acme::tpl": "v1", fixed: "all" },
                [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                    { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                ]
            ),
            nomVersion: "1.0.0",
        },
        relativePath: "templates/Locked.nom",
        title: "Locked",
    };

    // 1. Instantiate copies entity.attributes and block.attributes
    const { request } = instantiateTemplateWithMeta(templateDetail, schema, "Spec Doc");
    assert.deepEqual(request.attributes, { "acme::tpl": "v1", fixed: "all" });
    assert.deepEqual(request.blocks?.[0]?.attributes, { "acme::k": "1", fixed: "top" });
    assert.deepEqual(request.blocks?.[1]?.attributes, { fixed: "lock" });
    assert.deepEqual(request.blocks?.[2]?.attributes, { fixed: "bottom" });

    // 2. Save as template preserves entity.attributes and block.attributes
    const savedTemplate = buildTemplateFromEntity(
        {
            file: {
                deleted: [],
                entity: makeEntity("document", request.blocks ?? [], request.attributes),
                nomVersion: "1.0.0",
            },
            relativePath: "Spec Doc.nom",
            title: "Spec Doc",
        },
        schema,
        { relativePath: "templates/Clone.nom", title: "Clone" }
    );
    assert.deepEqual(savedTemplate.attributes, { "acme::tpl": "v1", fixed: "all" });
    assert.deepEqual(savedTemplate.blocks?.[0]?.attributes, { "acme::k": "1", fixed: "top" });

    // 3. Apply template to empty stub adopts entity fixed=all and block fixed attributes verbatim
    const emptyDocDetail = {
        file: {
            deleted: [],
            entity: makeEntity("document", [], { "acme::keep": "yes" }, [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
            ]),
            nomVersion: "1.0.0",
        },
        relativePath: "Stub.nom",
        title: "Stub",
    };
    const hydrated = applyTemplateToEntityFile(emptyDocDetail, templateDetail, schema, {
        mode: "append",
    });
    assert.deepEqual(hydrated.file.entity.attributes, {
        "acme::keep": "yes",
        "acme::tpl": "v1",
        fixed: "all",
    });
    assert.equal(hydrated.file.entity.blocks[0].attributes?.fixed, "top");
    assert.equal(hydrated.file.entity.blocks[2].attributes?.fixed, "bottom");

    // 4. Apply template to fixed=all target throws
    const lockedTarget = {
        file: {
            deleted: [],
            entity: makeEntity("document", [makeBlock("x1", "text")], { fixed: "all" }),
            nomVersion: "1.0.0",
        },
        relativePath: "LockedDoc.nom",
        title: "LockedDoc",
    };
    assert.throws(() => applyTemplateToEntityFile(lockedTarget, templateDetail, schema));

    // 5. Apply template to non-empty target with [top, free, bottom]
    const zonedTarget = {
        file: {
            deleted: [],
            entity: makeEntity("document", [
                makeBlock("zTop", "properties", { fixed: "top" }),
                makeBlock("zMid", "text", undefined, "Existing"),
                makeBlock("zBot", "callout", { fixed: "bottom" }),
            ]),
            nomVersion: "1.0.0",
        },
        relativePath: "Zoned.nom",
        title: "Zoned",
    };
    assert.throws(() =>
        applyTemplateToEntityFile(zonedTarget, templateDetail, schema, { mode: "replace" })
    );

    const appended = applyTemplateToEntityFile(zonedTarget, templateDetail, schema, {
        mode: "append",
    });
    // Inserted at maxAllowedGap = 2 (before zBot), without copying fixed=all or top/bottom traps
    assert.equal(appended.file.entity.blocks[0].id, "zTop");
    assert.equal(appended.file.entity.blocks[1].id, "zMid");
    assert.equal(appended.file.entity.blocks[appended.file.entity.blocks.length - 1].id, "zBot");
    assert.equal(appended.file.entity.attributes?.fixed, undefined);
    assert.equal(appended.file.entity.attributes?.["acme::tpl"], "v1");
    assert.equal(appended.file.entity.blocks[2].attributes?.fixed, undefined);
    assert.equal(appended.file.entity.blocks[2].attributes?.["acme::k"], "1");
    assert.equal(appended.file.entity.blocks[3].attributes?.fixed, "lock");
    assert.equal(appended.file.entity.blocks[4].attributes?.fixed, undefined);

    const prepended = applyTemplateToEntityFile(zonedTarget, templateDetail, schema, {
        mode: "prepend",
    });
    // Inserted at minAllowedGap = 1 (directly after zTop)
    assert.equal(prepended.file.entity.blocks[0].id, "zTop");
    assert.equal(prepended.file.entity.blocks[4].id, "zMid");
    assert.equal(prepended.file.entity.blocks[5].id, "zBot");
});

test("context menus and inline block picker enforce fixed-block visibility and one-way lock rules", () => {
    const schema = createDefaultActiveSchema();
    const dummyActions = {
        addBlock: () => {},
        applyInlineFormat: () => false,
        applyTemplate: () => {},
        copyBlock: () => {},
        copyInterlink: () => {},
        copyText: () => {},
        createEmptyFile: () => {},
        cutBlock: () => {},
        deleteEntity: () => {},
        formatRawSource: () => {},
        jumpToRawError: () => {},
        moveBlock: () => {},
        navigateLink: () => {},
        newWindow: () => {},
        openBlockInsertPicker: () => {},
        openCreateDrawer: () => {},
        openEditorSettings: () => {},
        openEntity: () => {},
        openEntityInNewWindow: () => {},
        openFolderDrawer: () => {},
        openQuickSwitcher: () => {},
        openVaultFile: () => {},
        openVaultFileInNewWindow: () => {},
        pasteBlock: () => {},
        rebuildIndex: () => {},
        removeBlock: () => {},
        revealInExplorer: () => {},
        revertRawEntity: () => {},
        saveRawEntity: () => {},
        setBlockFixedMode: () => {},
        setEditMode: () => {},
        setRawMode: () => {},
        startInlineBlock: () => {},
        startInlineFileRename: () => {},
        startInlineFolderRename: () => {},
        toggleCollapseAllFolders: () => {},
        toggleColorTheme: () => {},
        toggleFolder: () => {},
    };

    const docEntity = makeEntity("document", [
        makeBlock("bTop", "properties", { fixed: "top" }),
        makeBlock("bFree", "text"),
        makeBlock("bBot", "callout", { fixed: "bottom" }),
    ]);
    const pane = {
        activeDetail: { file: { deleted: [], entity: docEntity, nomVersion: "1.0.0" } },
        activeInvalidNom: null,
        draftFile: null,
        editMode: true,
        rawMode: false,
    };

    const topMenu = buildBlockMenuItems("bTop", {
        actions: dummyActions,
        clipboardInfo: { hasContent: true, types: ["stratomicon/nom-blocks"] },
        pane,
        paneId: "win-1",
        state: { activeSchema: schema },
    });
    const byId = (items, id) => items.find((item) => item.actionId === id) ?? null;
    assert.equal(byId(topMenu, "app-docs:block-cut")?.disabled, true);
    assert.equal(byId(topMenu, "app-docs:block-remove")?.disabled, true);
    assert.equal(byId(topMenu, "app-docs:block-move-up")?.disabled, true);
    assert.equal(byId(topMenu, "app-docs:block-move-down")?.disabled, true);
    assert.equal(byId(topMenu, "app-docs:block-insert-above")?.disabled, true);
    assert.equal(byId(topMenu, "app-docs:block-insert-below")?.disabled, false);
    assert.equal(byId(topMenu, "app-docs:block-paste-above")?.disabled, true);
    assert.equal(byId(topMenu, "app-docs:block-paste-below")?.disabled, false);
    assert.equal(byId(topMenu, "app-docs:block-fix"), null);
    assert.equal(byId(topMenu, "app-docs:block-fixed-position"), null);

    // Unfixed document block gets one-way "Fix block" submenu (no unlock option)
    const freeMenu = buildBlockMenuItems("bFree", {
        actions: dummyActions,
        pane,
        paneId: "win-1",
        state: { activeSchema: schema },
    });
    const fixSubmenu = byId(freeMenu, "app-docs:block-fix");
    assert.equal(fixSubmenu !== null, true);
    assert.deepEqual(
        fixSubmenu.children.map((item) => item.actionId),
        ["app-docs:block-fixed-top", "app-docs:block-fixed-bottom", "app-docs:block-fixed-lock"]
    );

    // Template block gets full "Fixed position" submenu including "Free"
    const tplPane = {
        ...pane,
        activeDetail: {
            file: {
                deleted: [],
                entity: makeEntity("template", [makeBlock("t0", "properties", { fixed: "top" })]),
                nomVersion: "1.0.0",
            },
        },
    };
    const tplMenu = buildBlockMenuItems("t0", {
        actions: dummyActions,
        pane: tplPane,
        paneId: "win-1",
        state: { activeSchema: schema },
    });
    const tplFixedSubmenu = byId(tplMenu, "app-docs:block-fixed-position");
    assert.equal(tplFixedSubmenu !== null, true);
    assert.deepEqual(
        tplFixedSubmenu.children.map((item) => item.actionId),
        [
            "app-docs:block-fixed-none",
            "app-docs:block-fixed-top",
            "app-docs:block-fixed-bottom",
            "app-docs:block-fixed-lock",
        ]
    );
    assert.equal(tplFixedSubmenu.children[1].checked, true);

    // Workspace menu on fixed=all document hides Add block, Paste block, and Apply template
    const lockedPane = {
        ...pane,
        activeDetail: {
            file: {
                deleted: [],
                entity: makeEntity("document", [makeBlock("l0", "text")], { fixed: "all" }),
                nomVersion: "1.0.0",
            },
        },
    };
    const wsMenu = buildWorkspaceMenuItems({
        actions: dummyActions,
        clipboardInfo: { hasContent: true, types: ["stratomicon/nom-blocks"] },
        pane: lockedPane,
        paneId: "win-1",
        state: { activeSchema: schema },
    });
    assert.equal(byId(wsMenu, "app-docs:block-add-below"), null);
    assert.equal(byId(wsMenu, "app-docs:block-paste-below"), null);
    assert.equal(byId(wsMenu, "app-docs:apply-template"), null);

    // Inline block picker disables disallowed side and defaults to allowed side
    const mockDoc = createMockDocument();
    const picker = buildInlineBlockPickerCard(mockDoc, {
        allowAbove: false,
        allowBelow: true,
        blockRules: schema.blockRules,
        insertPosition: "above",
        onCancel: () => {},
        onChangePosition: () => {},
        onSelectBlock: () => {},
    });
    assert.equal(picker.card.dataset.insertPosition, "below");
    const aboveBtn = picker.card.querySelector('[data-insert-position-choice="above"]');
    const belowBtn = picker.card.querySelector('[data-insert-position-choice="below"]');
    assert.equal(Boolean(aboveBtn?.disabled), true);
    assert.equal(Boolean(belowBtn?.disabled), false);
});

test("mounted app-docs enforces fixed=top/bottom/all in documents, strips fixed on paste, and allows full editing on templates", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(documentObject);
    const baseTransport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });
    const transport = {
        ...baseTransport,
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
    const findMenuItemByLabel = (expectedLabel) => {
        for (const item of documentObject.querySelectorAll(".context-menu-item")) {
            const labelNode = item.querySelector(".context-menu-label, .context-menu-item-label");
            const text = (labelNode?.textContent ?? item.textContent ?? "").trim();
            if (text === expectedLabel) {
                return item;
            }
        }
        return null;
    };

    // Seed a zoned document ([top, free, bottom]), a locked document (fixed=all), and a template
    const zoned = await transport.createEntity({
        blocks: [
            makeBlock("zTop01", "properties", { "acme::pin": "1", fixed: "top" }),
            makeBlock("zMid01", "text", undefined, "Middle text"),
            makeBlock("zBot01", "text", { fixed: "bottom" }, "Footer text"),
        ],
        directive: "document",
        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
        relativePath: "Zoned Note.nom",
        title: "Zoned Note",
    });
    const locked = await transport.createEntity({
        attributes: { fixed: "all" },
        blocks: [makeBlock("lBlk01", "text", undefined, "Editable locked prose")],
        directive: "document",
        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
        relativePath: "Locked Form.nom",
        title: "Locked Form",
    });
    const tpl = await transport.createEntity({
        blocks: [
            makeBlock("tTop01", "properties", { fixed: "top" }),
            makeBlock("tTxt01", "text", undefined, "Starter"),
        ],
        directive: "template",
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
            { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
        ],
        relativePath: "templates/Zoned Template.nom",
        title: "Zoned Template",
    });

    const app = mountApp({ documentObject, globalObject, transport });
    t.after(() => {
        app.dispose();
    });
    await app.ready;
    await flushMicrotasks();

    const firstWin = documentObject.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    assert.equal(Boolean(firstWin), true);

    const openEntityByTree = async (entityId) => {
        expandFileTreeFolder(firstWin, "templates");
        const treeBtn = firstWin.querySelector(`[data-entity-id="${entityId}"]`);
        assert.equal(Boolean(treeBtn), true, `Expected Files tree row for ${entityId}`);
        treeBtn.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await flushMicrotasks();
    };

    // 1. Open Zoned Note in Edit mode
    await openEntityByTree(zoned.file.entity.id);
    const editToggle = firstWin.querySelector("#mode-toggle-button");
    assert.equal(Boolean(editToggle), true);
    editToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const addBar = firstWin.querySelector("#display-add-block-bar");
    const lockedNote = firstWin.querySelector("#display-structure-locked-note");
    assert.equal(Boolean(addBar?.hidden), false);
    assert.equal(Boolean(lockedNote?.hidden), true);

    // Fixed top and bottom blocks must omit drag handles in Edit mode
    const topCard = firstWin.querySelector('[data-block-id="zTop01"]');
    const botCard = firstWin.querySelector('[data-block-id="zBot01"]');
    assert.equal(topCard?.dataset.blockFixed, "top");
    assert.equal(topCard?.classList.contains("block-card-fixed"), true);
    assert.equal(topCard?.querySelector(".block-drag-gutter") === null, true);
    assert.equal(botCard?.querySelector(".block-drag-gutter") === null, true);

    // Bottom Add block ("Text") inserts before fixed=bottom (index 2), NOT after it
    const addTextBtn = firstWin.querySelector('[data-display-add-block="text"]');
    assert.equal(Boolean(addTextBtn), true);
    addTextBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const doneBtn = firstWin.querySelector(".inline-editor-footer .btn-primary");
    doneBtn?.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const afterAdd = await transport.getEntity(zoned.file.entity.id);
    assert.equal(afterAdd.file.entity.blocks.length, 4);
    assert.equal(afterAdd.file.entity.blocks[0].id, "zTop01");
    assert.equal(afterAdd.file.entity.blocks[1].id, "zMid01");
    assert.equal(afterAdd.file.entity.blocks[3].id, "zBot01");

    // Copy fixed=top block via context menu, then right-click fixed=bottom block and Paste block above:
    // pasted copy lands before fixed=bottom and strips fixed while keeping acme::pin=1
    firstWin
        .querySelector('[data-block-id="zTop01"]')
        ?.dispatchEvent({ clientX: 80, clientY: 80, type: "contextmenu" });
    await flushMicrotasks();
    const copyBlockItem = findMenuItemByLabel("Copy block");
    assert.equal(Boolean(copyBlockItem), true);
    copyBlockItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    firstWin
        .querySelector('[data-block-id="zBot01"]')
        ?.dispatchEvent({ clientX: 80, clientY: 160, type: "contextmenu" });
    await flushMicrotasks();
    const pasteBelowItem = findMenuItemByLabel("Paste block below");
    const pasteAboveItem = findMenuItemByLabel("Paste block above");
    assert.equal(Boolean(pasteBelowItem?.disabled), true);
    assert.equal(Boolean(pasteAboveItem) && !pasteAboveItem.disabled, true);
    pasteAboveItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();
    const afterPaste = await transport.getEntity(zoned.file.entity.id);
    assert.equal(afterPaste.file.entity.blocks.length, 5);
    assert.equal(afterPaste.file.entity.blocks[4].id, "zBot01");
    assert.equal(afterPaste.file.entity.blocks[3].directive, "properties");
    assert.equal(afterPaste.file.entity.blocks[3].attributes?.fixed, undefined);
    assert.equal(afterPaste.file.entity.blocks[3].attributes?.["acme::pin"], "1");

    // Switching back to Display mode removes .block-card-fixed edit styling
    editToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const topCardReadOnly = firstWin.querySelector('[data-block-id="zTop01"]');
    assert.equal(topCardReadOnly?.classList.contains("block-card-fixed"), false);

    // 2. Open Locked Form (fixed=all) in Display mode first, then toggle to Edit mode in place:
    // Display mode must hide the Structure locked pill; Edit mode must reveal it via provenanceSlot
    await openEntityByTree(locked.file.entity.id);
    assert.equal(
        firstWin.querySelector('[data-entity-fixed-badge="all"]') === null,
        true,
        "Display mode must not show edit-only Structure locked badge"
    );
    editToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        firstWin.querySelector('[data-entity-fixed-badge="all"]') !== null,
        true,
        "In-place Display -> Edit toggle must reveal Structure locked badge"
    );
    assert.equal(Boolean(addBar?.hidden), true);
    assert.equal(Boolean(lockedNote?.hidden), false);
    assert.equal(String(lockedNote?.textContent ?? "").includes("fixed=all"), true);
    const lockedCard = firstWin.querySelector('[data-block-id="lBlk01"]');
    assert.equal(lockedCard?.querySelector(".block-drag-gutter") === null, true);
    assert.equal(lockedCard?.querySelector(".block-insert-gutter") === null, true);

    // Clicking locked block opens inline editor with disabled Remove/Cut/Up/Down while still editing prose
    lockedCard?.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const headerTools = Array.from(firstWin.querySelectorAll(".block-editor-tools button"));
    const removeBtn = headerTools.find((btn) => btn.textContent === "Remove");
    const cutBtn = headerTools.find((btn) => btn.textContent === "Cut");
    const copyBtn = headerTools.find((btn) => btn.textContent === "Copy");
    assert.equal(Boolean(removeBtn?.disabled), true);
    assert.equal(Boolean(cutBtn?.disabled), true);
    assert.equal(Boolean(copyBtn?.disabled), false);

    const lockedTextarea = firstWin.querySelector(".block-text-area");
    assert.equal(Boolean(lockedTextarea), true);
    lockedTextarea.value = "Updated locked prose";
    lockedTextarea.dispatchEvent({ type: "input" });
    lockedTextarea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
    await flushMicrotasks();
    const updatedLocked = await transport.getEntity(locked.file.entity.id);
    assert.equal(updatedLocked.file.entity.blocks[0].children[0].arguments[0].value, "Updated locked prose");
    assert.equal(updatedLocked.file.entity.attributes?.fixed, "all");

    // Toggling back to Display mode hides Structure locked badge in place
    editToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        firstWin.querySelector('[data-entity-fixed-badge="all"]') === null,
        true,
        "In-place Edit -> Display toggle must hide Structure locked badge"
    );

    // 3. Open Template in Edit mode: toggle fixed=all checkbox and change block fixed selector
    await openEntityByTree(tpl.file.entity.id);
    editToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const tplCheckbox = firstWin.querySelector(".template-fixed-all-checkbox");
    assert.equal(Boolean(tplCheckbox), true);
    assert.equal(Boolean(tplCheckbox.checked), false);
    tplCheckbox.checked = true;
    tplCheckbox.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    const updatedTpl = await transport.getEntity(tpl.file.entity.id);
    assert.equal(updatedTpl.file.entity.attributes?.fixed, "all");

    // Template blocks still have drag handles and full fixed position <select>
    const tplTopCard = firstWin.querySelector('[data-block-id="tTop01"]');
    assert.equal(tplTopCard?.querySelector(".block-drag-gutter") !== null, true);
    tplTopCard?.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const fixedSelect = firstWin.querySelector(".block-fixed-select");
    assert.equal(Boolean(fixedSelect), true);
    assert.equal(fixedSelect.value, "top");
    fixedSelect.value = "lock";
    fixedSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    const afterSelectTpl = await transport.getEntity(tpl.file.entity.id);
    assert.equal(afterSelectTpl.file.entity.blocks[0].attributes?.fixed, "lock");
});

test("unchecking Lock document structure (fixed=all) on a template clears entity.attributes when fixed is the sole attribute", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = createWindowFocusMockGlobal(documentObject);
    const transport = createFakeTransport({ enableEntityPatches: true, enforceOcc: true });

    const lockedTpl = await transport.createEntity({
        attributes: { fixed: "all" },
        blocks: [makeBlock("uTxt01", "text", undefined, "Locked template body")],
        directive: "template",
        fields: [
            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
            { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
        ],
        relativePath: "templates/Sole Fixed Template.nom",
        title: "Sole Fixed Template",
    });

    const app = mountApp({ documentObject, globalObject, transport });
    t.after(() => {
        app.dispose();
    });
    await app.ready;
    await flushMicrotasks();

    const firstWin = documentObject.querySelector('.tile-window[data-type-id="app-docs:documents"]');
    assert.equal(Boolean(firstWin), true, "Expected mounted app-docs window");

    expandFileTreeFolder(firstWin, "templates");
    const treeBtn = firstWin.querySelector(`[data-entity-id="${lockedTpl.file.entity.id}"]`);
    assert.equal(Boolean(treeBtn), true, "Expected template row in Files tree");
    treeBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    const editToggle = firstWin.querySelector("#mode-toggle-button");
    assert.equal(Boolean(editToggle), true, "Expected Display/Edit mode toggle");
    editToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const tplCheckbox = firstWin.querySelector(".template-fixed-all-checkbox");
    assert.equal(Boolean(tplCheckbox), true, "Expected template fixed=all checkbox");
    assert.equal(Boolean(tplCheckbox.checked), true, "Template must initially show fixed=all checked");

    tplCheckbox.checked = false;
    tplCheckbox.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    await flushMicrotasks();

    const updatedTpl = await transport.getEntity(lockedTpl.file.entity.id);
    assert.equal(
        updatedTpl.file.entity.attributes,
        undefined,
        "Unchecking fixed=all when it is the sole entity attribute must clear entity.attributes"
    );
});
