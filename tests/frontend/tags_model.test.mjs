// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { renderTagsTree } from "../../plugins/core/app-docs/ui/bookmarks_tags_views.js";
import {
    applyEntityCreatedCatalogDelta,
    applyEntityDeletedCatalogDelta,
    applyEntityMovedCatalogDelta,
    applyFolderDeletedCatalogDelta,
    applyFolderRenamedCatalogDelta,
    applyVaultFileChangedCatalogDelta,
    applyVaultFileMovedCatalogDelta,
    applyVaultFileTagsUpdatedCatalogDelta,
} from "../../plugins/core/app-docs/ui/catalog_store.js";
import { buildVaultFileTree } from "../../plugins/core/app-docs/ui/file_tree_model.js";
import {
    MAX_TAG_DEPTH,
    MAX_TAG_LENGTH,
    buildHierarchicalTagTree,
    collectTagTreeKeys,
    getCachedTagTree,
    normalizeTagString,
} from "../../plugins/core/app-docs/ui/tags_model.js";
import { filterQuickSwitcherItems } from "../../plugins/core/app-docs/ui/workspace_helpers.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

function makeEntity(id, titlePlain, tags, relativePath = `${titlePlain}.nom`) {
    return {
        directive: "document",
        fields:
            tags.length > 0
                ? [{ arguments: tags.map((value) => ({ kind: "bare", value })), name: "tags" }]
                : [],
        id,
        relativePath,
        titlePlain,
    };
}

test("normalizeTagString strips leading hashes, cleans slash segments, and enforces hygiene bounds", () => {
    assert.equal(MAX_TAG_DEPTH, 32);
    assert.equal(MAX_TAG_LENGTH, 256);
    assert.equal(normalizeTagString("#work/rust"), "work/rust");
    assert.equal(normalizeTagString("  ##Work // Backend / API/ "), "Work/Backend/API");
    assert.equal(normalizeTagString("work\\subtag"), "work/subtag");
    assert.equal(normalizeTagString(""), "");
    assert.equal(normalizeTagString("###"), "");
    assert.equal(normalizeTagString("bad\u0000tag"), "");
    assert.equal(normalizeTagString("bidi\u202Etag"), "");
    assert.equal(normalizeTagString("\uFEFFbom/tag"), "");
    assert.equal(normalizeTagString("bom/\uFEFFtag"), "");
    const maxDepthTag = Array.from({ length: 32 }, (_, index) => `s${index}`).join("/");
    assert.equal(normalizeTagString(maxDepthTag), maxDepthTag);
    const overDepthTag = Array.from({ length: 33 }, (_, index) => `s${index}`).join("/");
    assert.equal(normalizeTagString(overDepthTag), "");
    assert.equal(normalizeTagString("x".repeat(256)), "x".repeat(256));
    assert.equal(normalizeTagString("x".repeat(257)), "");
    assert.equal(normalizeTagString("ü".repeat(128)), "ü".repeat(128));
    assert.equal(normalizeTagString("ü".repeat(129)), "");
});

test("buildHierarchicalTagTree builds tag1/subtag hierarchy with deduplicated rolled-up counts and sort modes", () => {
    const entities = [
        makeEntity("e111111111", "Overview", ["work", "work/rust"]),
        makeEntity("e222222222", "Compiler", ["Work/Rust", "work/rust/async"]),
        makeEntity("e333333333", "Notes", ["personal"]),
        makeEntity("e444444444", "Journal", ["personal/daily"]),
        makeEntity("e555555555", "Recipes", ["personal/cooking"]),
    ];

    const byName = buildHierarchicalTagTree(entities, { sortBy: "name" });
    assert.equal(byName.totalTagCount, 6);
    assert.deepEqual(
        byName.children.map((node) => node.name),
        ["personal", "work"]
    );

    const workNode = byName.children[1];
    assert.equal(workNode.key, "work");
    // e111111111 has both "work" and "work/rust", so rolled-up count must be 2 (deduplicated), not 3!
    assert.equal(workNode.totalEntityCount, 2);
    assert.deepEqual(
        workNode.directEntities.map((entity) => entity.id),
        ["e111111111"]
    );
    assert.equal(workNode.children.length, 1);
    const rustNode = workNode.children[0];
    assert.equal(rustNode.key, "work/rust");
    assert.equal(rustNode.totalEntityCount, 2);
    assert.equal(rustNode.children[0].key, "work/rust/async");
    assert.equal(rustNode.children[0].totalEntityCount, 1);

    const byCount = buildHierarchicalTagTree(entities, { sortBy: "count" });
    assert.deepEqual(
        byCount.children.map((node) => `${node.name}:${node.totalEntityCount}`),
        ["personal:3", "work:2"]
    );

    assert.deepEqual(collectTagTreeKeys(byName), [
        "personal",
        "personal/cooking",
        "personal/daily",
        "work",
        "work/rust",
        "work/rust/async",
    ]);
});

test("buildHierarchicalTagTree filters by tag path or entity title while preserving ancestor chains", () => {
    const entities = [
        makeEntity("e111111111", "Async IO", ["work/rust/async"]),
        makeEntity("e222222222", "Garden Plan", ["personal/home"]),
    ];

    const bySubtag = buildHierarchicalTagTree(entities, { filterQuery: "rust" });
    assert.equal(bySubtag.children.length, 1);
    assert.equal(bySubtag.children[0].key, "work");
    assert.equal(bySubtag.children[0].children[0].key, "work/rust");
    assert.equal(bySubtag.children[0].children[0].children[0].key, "work/rust/async");

    const byEntityTitle = buildHierarchicalTagTree(entities, { filterQuery: "garden" });
    assert.equal(byEntityTitle.children.length, 1);
    assert.equal(byEntityTitle.children[0].key, "personal");
    assert.equal(byEntityTitle.children[0].totalEntityCount, 1);
    assert.equal(byEntityTitle.children[0].children[0].directEntities[0].id, "e222222222");
});

test("getCachedTagTree reuses built TagTreeRoot until tagsVersion, sortBy, or allEntities changes", () => {
    const state = {
        allEntities: [
            makeEntity("e111111111", "Alpha", ["work", "work/rust"]),
            makeEntity("e222222222", "Beta", ["personal"]),
        ],
        tagSortBy: "name",
        tagsVersion: 1,
    };

    const first = getCachedTagTree(state, "name");
    const second = getCachedTagTree(state, "name");
    assert.equal(first === second, true, "Repeated reads with unchanged version must reuse exact tree");

    const byCount = getCachedTagTree(state, "count");
    assert.equal(byCount === first, false, "Changing sortBy must build a sorted tree");
    assert.equal(getCachedTagTree(state, "count") === byCount, true);

    state.tagsVersion = 2;
    const afterVersionBump = getCachedTagTree(state, "count");
    assert.equal(
        afterVersionBump === byCount,
        false,
        "Bumping tagsVersion must invalidate cached tree"
    );

    state.allEntities = [makeEntity("e333333333", "Gamma", ["notes"])];
    const afterArrayReplace = getCachedTagTree(state, "count");
    assert.equal(
        afterArrayReplace === afterVersionBump,
        false,
        "Replacing state.allEntities directly must invalidate cached tree even without version bump"
    );
    assert.equal(afterArrayReplace.totalTagCount, 1);
});

test("renderTagsTree paginates large tag groups, preserves scroll on rebuild, and supports arrow-key navigation", () => {
    const documentObject = createMockDocument();
    const scrollContainer = documentObject.createElement("div");
    scrollContainer.className = "file-tree-scroll";
    const container = documentObject.createElement("div");
    container.className = "file-tree tags-tree";
    scrollContainer.appendChild(container);
    documentObject.body.appendChild(scrollContainer);

    const entities = [];
    for (let index = 1; index <= 12; index += 1) {
        const padded = String(index).padStart(2, "0");
        entities.push(makeEntity(`e0000000${padded}`, `Doc ${padded}`, ["bulk"]));
    }
    entities.push(makeEntity("e000000012", "Doc 12", ["bulk", "small"]));
    const dedupedEntities = [
        ...entities.slice(0, 11),
        makeEntity("e000000012", "Doc 12", ["bulk", "small"]),
    ];

    const tree = buildHierarchicalTagTree(dedupedEntities, { sortBy: "name" });
    const collapsedTags = new Set();
    const toggledKeys = [];
    let replaceChildrenCalls = 0;
    const originalReplaceChildren = container.replaceChildren.bind(container);
    container.replaceChildren = (...nodes) => {
        replaceChildrenCalls += 1;
        scrollContainer.scrollTop = 0;
        return originalReplaceChildren(...nodes);
    };

    const callbacks = {
        onFilterTagInSearch() {},
        onSelectEntity() {},
        onToggleTag(tagKey) {
            toggledKeys.push(tagKey);
            if (collapsedTags.has(tagKey)) {
                collapsedTags.delete(tagKey);
            } else {
                collapsedTags.add(tagKey);
            }
        },
    };

    renderTagsTree(
        container,
        tree,
        {
            activeEntityId: "e000000001",
            collapsedTags,
            filterQuery: "",
            maxVisibleEntitiesPerTag: 5,
            scrollContainer,
        },
        callbacks
    );

    assert.equal(replaceChildrenCalls, 1, "Initial render populates DOM once");
    const bulkGroup = container.querySelector('[data-tag-group-key="bulk"]');
    assert.ok(bulkGroup);
    assert.equal(
        bulkGroup.querySelectorAll("button[data-entity-id]").length,
        5,
        "Large tag group must render only the first page of direct entities"
    );
    const showMoreButton = bulkGroup.querySelector('button[data-show-more-tag="bulk"]');
    assert.ok(showMoreButton, "Large tag group must render a Show more pagination button");
    assert.equal(showMoreButton.textContent, "Show 5 more (7 remaining)");

    // Clicking Doc 12 visible under #small must NOT expand truncated #bulk above it (O(1), no scroll jump).
    scrollContainer.scrollTop = 310;
    renderTagsTree(
        container,
        tree,
        {
            activeEntityId: "e000000012",
            collapsedTags,
            filterQuery: "",
            maxVisibleEntitiesPerTag: 5,
            scrollContainer,
        },
        callbacks
    );
    assert.equal(
        replaceChildrenCalls,
        1,
        "Selecting an entity hidden inside an upper truncated tag must not force a rebuild"
    );
    assert.equal(scrollContainer.scrollTop, 310);
    assert.equal(
        container
            .querySelector('[data-tag-group-key="small"] button[data-entity-id="e000000012"]')
            ?.classList.contains("tree-file-item-active"),
        true
    );

    // Clicking "Show 5 more" expands #bulk from 5 to 10 items while preserving scrollTop.
    showMoreButton.dispatchEvent({ type: "click" });
    assert.equal(
        container.querySelectorAll('[data-tag-group-key="bulk"] button[data-entity-id]').length,
        10
    );
    assert.equal(
        scrollContainer.scrollTop,
        310,
        "Expanding a tag page window must preserve scrollTop"
    );

    // Genuine full rebuild with unchanged filterQuery must preserve scrollTop; filter change resets to 0.
    const nextTree = buildHierarchicalTagTree(dedupedEntities, { sortBy: "count" });
    renderTagsTree(
        container,
        nextTree,
        {
            activeEntityId: "e000000012",
            collapsedTags,
            filterQuery: "",
            maxVisibleEntitiesPerTag: 5,
            scrollContainer,
        },
        callbacks
    );
    assert.equal(
        scrollContainer.scrollTop,
        310,
        "Full rebuild with unchanged filter must restore scrollTop"
    );

    const filteredTree = buildHierarchicalTagTree(dedupedEntities, {
        filterQuery: "small",
        sortBy: "count",
    });
    renderTagsTree(
        container,
        filteredTree,
        {
            activeEntityId: "e000000012",
            collapsedTags,
            filterQuery: "small",
            maxVisibleEntitiesPerTag: 5,
            scrollContainer,
        },
        callbacks
    );
    assert.equal(scrollContainer.scrollTop, 0, "Changing filter query resets scrollTop to top");

    // WAI-ARIA arrow-key navigation moves focus down across visible tree buttons.
    const visibleButtons = container.querySelectorAll("button[data-tag-key], button[data-entity-id]");
    assert.equal(visibleButtons.length >= 2, true);
    let focusedNext = false;
    visibleButtons[1].focus = () => {
        focusedNext = true;
    };
    visibleButtons[0].dispatchEvent({
        key: "ArrowDown",
        preventDefault() {},
        type: "keydown",
    });
    assert.equal(focusedNext, true, "ArrowDown on a tag row must focus the next visible tree item");
});

test("renderTagsTree keeps active highlight consistent across simultaneous tag expand and activeEntityId change", () => {
    const documentObject = createMockDocument();
    const scrollContainer = documentObject.createElement("div");
    scrollContainer.className = "file-tree-scroll";
    const container = documentObject.createElement("div");
    container.className = "file-tree tags-tree";
    scrollContainer.appendChild(container);
    documentObject.body.appendChild(scrollContainer);

    const entities = [
        makeEntity("e111111111", "Alpha", ["alpha", "beta"]),
        makeEntity("e222222222", "Beta", ["alpha"]),
    ];
    const tree = buildHierarchicalTagTree(entities, { sortBy: "name" });
    const collapsedTags = new Set(["alpha"]);
    const callbacks = {
        onFilterTagInSearch() {},
        onSelectEntity() {},
        onToggleTag() {},
    };

    renderTagsTree(
        container,
        tree,
        { activeEntityId: "e111111111", collapsedTags, filterQuery: "", scrollContainer },
        callbacks
    );
    assert.equal(
        container.querySelectorAll("button.tree-file-item-active").length,
        1,
        "Only visible #beta occurrence of e111111111 is initially active"
    );

    // Simultaneously expand #alpha and switch activeEntityId to e222222222.
    collapsedTags.delete("alpha");
    renderTagsTree(
        container,
        tree,
        { activeEntityId: "e222222222", collapsedTags, filterQuery: "", scrollContainer },
        callbacks
    );
    const activeIds = container
        .querySelectorAll("button.tree-file-item-active")
        .map((button) => button.getAttribute("data-entity-id"));
    assert.deepEqual(
        activeIds,
        ["e222222222"],
        "Simultaneous tag expand and activeEntityId switch must leave only the new entity highlighted"
    );
});

test("buildHierarchicalTagTree and renderTagsTree unify documents and tagged vault images with open callbacks", () => {
    const entities = [makeEntity("e111111111", "Trip Plan", ["travel/europe"])];
    const taggedFiles = [
        {
            relativePath: "Photos/alps.png",
            sidecarPath: "Photos/alps.png.xmp",
            source: "sidecar",
            tags: ["travel", "travel/europe/alps"],
        },
        {
            relativePath: "Photos/rome.jpg",
            sidecarPath: null,
            source: "embedded",
            tags: ["travel/europe"],
        },
    ];

    const tree = buildHierarchicalTagTree(entities, { sortBy: "name", taggedFiles });
    assert.equal(tree.totalTagCount, 3);
    assert.equal(tree.children[0].key, "travel");
    assert.equal(
        tree.children[0].totalEntityCount,
        3,
        "Rolled-up count must deduplicate alps.png across parent and leaf tags"
    );
    const europeNode = tree.children[0].children[0];
    assert.equal(europeNode.key, "travel/europe");
    assert.equal(europeNode.totalEntityCount, 3);
    assert.deepEqual(
        europeNode.directEntities.map((entity) => entity.id),
        ["e111111111"]
    );
    assert.deepEqual(
        europeNode.directFiles.map((file) => `${file.displayName}:${file.extension}`),
        ["rome:JPG"]
    );

    const filteredByImageName = buildHierarchicalTagTree(entities, {
        filterQuery: "alps",
        taggedFiles,
    });
    assert.equal(filteredByImageName.children.length, 1);
    assert.equal(filteredByImageName.children[0].totalEntityCount, 1);
    assert.deepEqual(
        filteredByImageName.children[0].children[0].children[0].directFiles.map(
            (file) => file.relativePath
        ),
        ["Photos/alps.png"]
    );

    const cacheState = {
        allEntities: entities,
        tagSortBy: "name",
        tagsVersion: 1,
        vaultFileTags: taggedFiles,
    };
    const cachedFirst = getCachedTagTree(cacheState, "name");
    cacheState.vaultFileTags = [taggedFiles[0]];
    const cachedSecond = getCachedTagTree(cacheState, "name");
    assert.equal(
        cachedFirst === cachedSecond,
        false,
        "Replacing state.vaultFileTags must invalidate cached tag tree"
    );

    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    const openedFiles = [];
    renderTagsTree(
        container,
        tree,
        {
            activeEntityId: null,
            activeVaultFilePath: "Photos/rome.jpg",
            collapsedTags: new Set(),
            filterQuery: "",
        },
        {
            onFilterTagInSearch() {},
            onSelectEntity() {},
            onSelectVaultFile(relativePath, openInNewWindow) {
                openedFiles.push({ openInNewWindow, relativePath });
            },
            onToggleTag() {},
        }
    );

    const romeButton = container.querySelector('button[data-tag-file-path="Photos/rome.jpg"]');
    assert.ok(romeButton !== null, "Tagged vault image row must render in Tags tree");
    assert.equal(
        romeButton.classList.contains("tree-file-item-active"),
        true,
        "Active vault image row must receive tree-file-item-active"
    );
    assert.equal(romeButton.querySelector(".tree-ext-badge")?.textContent, "JPG");

    romeButton.dispatchEvent({ ctrlKey: false, metaKey: false, type: "click" });
    romeButton.dispatchEvent({ button: 1, preventDefault() {}, type: "auxclick" });
    assert.deepEqual(openedFiles, [
        { openInNewWindow: false, relativePath: "Photos/rome.jpg" },
        { openInNewWindow: true, relativePath: "Photos/rome.jpg" },
    ]);
});

test("buildVaultFileTree hides paired XMP sidecars and catalog deltas maintain vaultFileTags", () => {
    const tree = buildVaultFileTree(
        [],
        ["Photos"],
        [
            {
                entityDirective: null,
                entityId: null,
                fileName: "sunset.png",
                isNom: false,
                isSidecar: false,
                relativePath: "Photos/sunset.png",
                sizeBytes: 1200,
            },
            {
                entityDirective: null,
                entityId: null,
                fileName: "sunset.png.xmp",
                isNom: false,
                isSidecar: true,
                relativePath: "Photos/sunset.png.xmp",
                sizeBytes: 420,
            },
            {
                entityDirective: null,
                entityId: null,
                fileName: "standalone.xmp",
                isNom: false,
                isSidecar: false,
                relativePath: "Photos/standalone.xmp",
                sizeBytes: 310,
            },
        ]
    );
    const photosFolder = tree.folders.find((folder) => folder.path === "Photos");
    assert.ok(photosFolder !== undefined);
    assert.deepEqual(
        photosFolder.files.map((entry) => entry.relativePath),
        ["Photos/standalone.xmp", "Photos/sunset.png"],
        "Paired XMP sidecars (isSidecar: true) must be hidden while standalone .xmp files remain visible"
    );

    const state = {
        allEntities: [],
        entityLookup: new Map(),
        entityPathLookup: new Map(),
        entityRevisions: new Map(),
        expandedFolders: new Set(),
        vaultFileTags: [],
        vaultFiles: [
            {
                entityDirective: null,
                entityId: null,
                fileName: "sunset.png",
                isNom: false,
                isSidecar: false,
                relativePath: "Photos/sunset.png",
                sizeBytes: 1200,
            },
        ],
        vaultFolders: ["Photos"],
    };

    const tagDelta = applyVaultFileTagsUpdatedCatalogDelta(state, {
        relativePath: "Photos/sunset.png",
        source: "sidecar",
        tags: ["nature/sunset"],
    });
    assert.equal(tagDelta.changed, true);
    assert.equal(tagDelta.structureChanged, false);
    assert.equal(tagDelta.tagsChanged, true);
    assert.equal(state.vaultFileTags.length, 1);

    const moveDelta = applyVaultFileMovedCatalogDelta(
        state,
        "Photos/sunset.png",
        "Photos/golden.png"
    );
    assert.equal(moveDelta.tagsChanged, true);
    assert.equal(state.vaultFileTags[0].relativePath, "Photos/golden.png");

    const renameFolderDelta = applyFolderRenamedCatalogDelta(state, "Photos", "Media");
    assert.equal(renameFolderDelta.tagsChanged, true);
    assert.equal(state.vaultFileTags[0].relativePath, "Media/golden.png");

    const deleteFileDelta = applyVaultFileChangedCatalogDelta(state, {
        changeKind: "deleted",
        relativePath: "Media/golden.png",
    });
    assert.equal(deleteFileDelta.tagsChanged, true);
    assert.equal(state.vaultFileTags.length, 0);

    applyVaultFileTagsUpdatedCatalogDelta(state, {
        relativePath: "Media/other.png",
        source: "embedded",
        tags: ["nature"],
    });
    const deleteFolderDelta = applyFolderDeletedCatalogDelta(state, "Media");
    assert.equal(deleteFolderDelta.tagsChanged, true);
    assert.equal(state.vaultFileTags.length, 0);
});

test("Documents Quick Switcher and catalog_store hide universal companion XMP sidecars without flicker across moves, deletes, and out-of-order arrivals", () => {
    const entities = [makeEntity("doc1000001", "Plan", [], "Notes/Plan.nom")];
    const vaultFiles = [
        {
            entityDirective: null,
            entityId: null,
            fileName: "report.pdf",
            isNom: false,
            isSidecar: false,
            relativePath: "Docs/report.pdf",
            sizeBytes: 4096,
        },
        {
            entityDirective: null,
            entityId: null,
            fileName: "report.pdf.xmp",
            isNom: false,
            isSidecar: true,
            relativePath: "Docs/report.pdf.xmp",
            sizeBytes: 320,
        },
        {
            entityDirective: null,
            entityId: null,
            fileName: "standalone.xmp",
            isNom: false,
            isSidecar: false,
            relativePath: "Docs/standalone.xmp",
            sizeBytes: 200,
        },
    ];

    const quickItems = filterQuickSwitcherItems(entities, vaultFiles, "xmp", 20);
    assert.deepEqual(
        quickItems.map((item) => item.relativePath),
        ["Docs/standalone.xmp"],
        "Quick Switcher must exclude paired isSidecar entries while keeping standalone .xmp files"
    );

    const state = {
        allEntities: [...entities],
        entityLookup: new Map([["doc1000001", entities[0]]]),
        entityPathLookup: new Map([["Notes/Plan.nom", entities[0]]]),
        entityRevisions: new Map(),
        expandedFolders: new Set(),
        vaultFileTags: [
            {
                relativePath: "Clips/demo.mp4",
                sidecarPath: "Clips/demo.mp4.xmp",
                source: "sidecar",
                tags: ["Trips/2026"],
            },
        ],
        vaultFiles: [
            {
                entityDirective: null,
                entityId: null,
                fileName: "demo.mp4",
                isNom: false,
                isSidecar: false,
                relativePath: "Clips/demo.mp4",
                sizeBytes: 8192,
            },
            {
                entityDirective: null,
                entityId: null,
                fileName: "demo.mp4.xmp",
                isNom: false,
                isSidecar: true,
                relativePath: "Clips/demo.mp4.xmp",
                sizeBytes: 300,
            },
        ],
        vaultFolders: ["Clips", "Docs", "Notes"],
    };

    // 1. Out-of-order arrival: archive.xmp arrives before archive.zip -> becomes hidden as soon as archive.zip arrives.
    const xmpFirst = applyVaultFileChangedCatalogDelta(state, {
        changeKind: "created",
        relativePath: "Docs/archive.xmp",
    });
    assert.equal(xmpFirst.structureChanged, true);
    assert.equal(
        state.vaultFiles.find((entry) => entry.relativePath === "Docs/archive.xmp")?.isSidecar,
        false
    );
    const zipSecond = applyVaultFileChangedCatalogDelta(state, {
        changeKind: "created",
        relativePath: "Docs/archive.zip",
    });
    assert.equal(zipSecond.structureChanged, true);
    assert.equal(
        state.vaultFiles.find((entry) => entry.relativePath === "Docs/archive.xmp")?.isSidecar,
        true,
        "fallback <stem>.xmp must flip to isSidecar=true once its host file arrives"
    );

    // 2. Creating a paired .xmp sidecar for an existing file (or .nom entity) marks it hidden without rebuilding tree DOM.
    const nomSidecarCreated = applyVaultFileChangedCatalogDelta(state, {
        changeKind: "created",
        relativePath: "Notes/Plan.nom.xmp",
    });
    assert.equal(
        state.vaultFiles.find((entry) => entry.relativePath === "Notes/Plan.nom.xmp")?.isSidecar,
        true,
        "companion .xmp for an indexed .nom entity must be marked isSidecar=true"
    );
    assert.equal(
        nomSidecarCreated.structureChanged,
        false,
        "creating an already-paired hidden .xmp sidecar must not force a visible tree rebuild"
    );

    // 3. Moving demo.mp4 transparently mirrors demo.mp4.xmp to Archive/demo.mp4.xmp (zero flicker)
    //    and updates vaultFileTags.sidecarPath; subsequent backend sidecar move event is an idempotent no-op.
    const moveHost = applyVaultFileMovedCatalogDelta(state, "Clips/demo.mp4", "Archive/demo.mp4");
    assert.equal(moveHost.structureChanged, true);
    assert.equal(
        state.vaultFiles.some((entry) => entry.relativePath === "Clips/demo.mp4.xmp"),
        false,
        "old companion sidecar path must not linger in state.vaultFiles"
    );
    assert.equal(
        state.vaultFiles.find((entry) => entry.relativePath === "Archive/demo.mp4.xmp")?.isSidecar,
        true
    );
    assert.equal(state.vaultFileTags[0].sidecarPath, "Archive/demo.mp4.xmp");

    const moveSidecarEvent = applyVaultFileMovedCatalogDelta(
        state,
        "Clips/demo.mp4.xmp",
        "Archive/demo.mp4.xmp"
    );
    assert.equal(moveSidecarEvent.structureChanged, false);

    // 4. Folder rename rewrites vaultFileTags.sidecarPath too.
    applyFolderRenamedCatalogDelta(state, "Archive", "MediaArchive");
    assert.equal(state.vaultFileTags[0].sidecarPath, "MediaArchive/demo.mp4.xmp");

    // 5. Deleting a host file transparently removes its companion sidecar without 1-frame orphan visibility.
    const deleteHost = applyVaultFileChangedCatalogDelta(state, {
        changeKind: "deleted",
        relativePath: "MediaArchive/demo.mp4",
    });
    assert.equal(deleteHost.structureChanged, true);
    assert.equal(
        state.vaultFiles.some((entry) => entry.relativePath === "MediaArchive/demo.mp4.xmp"),
        false
    );
    const deleteSidecarEvent = applyVaultFileChangedCatalogDelta(state, {
        changeKind: "deleted",
        relativePath: "MediaArchive/demo.mp4.xmp",
    });
    assert.equal(deleteSidecarEvent.changed, false);

    // 6. Moving and deleting a .nom entity transparently mirrors its companion .xmp sidecar.
    applyEntityMovedCatalogDelta(state, {
        entityId: "doc1000001",
        newRelativePath: "Notes/PlanRenamed.nom",
        oldRelativePath: "Notes/Plan.nom",
        title: "PlanRenamed",
    });
    assert.equal(
        state.vaultFiles.some((entry) => entry.relativePath === "Notes/Plan.nom.xmp"),
        false
    );
    assert.equal(
        state.vaultFiles.find((entry) => entry.relativePath === "Notes/PlanRenamed.nom.xmp")
            ?.isSidecar,
        true
    );

    applyEntityDeletedCatalogDelta(state, "doc1000001", "Notes/PlanRenamed.nom");
    assert.equal(
        state.vaultFiles.some((entry) => entry.relativePath === "Notes/PlanRenamed.nom.xmp"),
        false
    );

    // 7. Adding a second sibling sharing the fallback stem makes Docs/archive.xmp ambiguous (visible again).
    const addCompetingEntity = applyEntityCreatedCatalogDelta(state, {
        entityDirective: "document",
        entityId: "doc2000002",
        relativePath: "Docs/archive.nom",
        title: "archive",
    });
    assert.equal(addCompetingEntity.structureChanged, true);
    assert.equal(
        state.vaultFiles.find((entry) => entry.relativePath === "Docs/archive.xmp")?.isSidecar,
        false,
        "ambiguous fallback <stem>.xmp must flip back to isSidecar=false when a sibling shares the stem"
    );
});
