// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    MAX_CONFIG_CHUNK_UTF8_BYTES,
    buildBookmarkTree,
    canSerializeBookmarksStore,
    collectBookmarkGroupPaths,
    collectBookmarkTreeGroupPaths,
    createBookmarkGroup,
    createEmptyBookmarksStore,
    deleteBookmarkGroup,
    deserializeBookmarksConfigValue,
    findBookmarkItem,
    normalizeBookmarkGroupPath,
    removeBookmarkItem,
    renameBookmarkGroup,
    rewriteBookmarksForFileMove,
    rewriteBookmarksForFolderRename,
    serializeBookmarksConfigValue,
    upsertBookmarkItem,
} from "../../plugins/core/app-docs/ui/bookmarks_model.js";

test("normalizeBookmarkGroupPath enforces path safety, slash normalization, and depth bounds", () => {
    assert.equal(normalizeBookmarkGroupPath("  Work / Q4 // Planning  "), "Work/Q4/Planning");
    assert.equal(normalizeBookmarkGroupPath("Work\\Subgroup"), "Work/Subgroup");
    assert.equal(normalizeBookmarkGroupPath(""), "");
    assert.equal(normalizeBookmarkGroupPath("///"), "");
    assert.equal(normalizeBookmarkGroupPath("../secret"), "");
    assert.equal(normalizeBookmarkGroupPath("Work/./Q4"), "");
    assert.equal(normalizeBookmarkGroupPath("__proto__/pollute"), "");
    assert.equal(normalizeBookmarkGroupPath("Work/constructor"), "");
    assert.equal(normalizeBookmarkGroupPath("Work/Bad\u0000Name"), "");
    assert.equal(normalizeBookmarkGroupPath("a/b/c/d/e/f"), "a/b/c/d/e/f");
    assert.equal(normalizeBookmarkGroupPath("a/b/c/d/e/f/g"), "");
});

test("bookmark group CRUD creates ancestors, renames subtrees, and deletes with keep_items vs delete_items", () => {
    let store = createEmptyBookmarksStore();

    const created = createBookmarkGroup(store, "Work/Q4/Release");
    assert.equal(created.changed, true);
    assert.equal(created.groupPath, "Work/Q4/Release");
    assert.deepEqual(created.store.groups, ["Work", "Work/Q4", "Work/Q4/Release"]);
    store = created.store;

    const upserted = upsertBookmarkItem(store, {
        group: "Work/Q4/Release",
        kind: "entity",
        label: "Launch plan",
        target: "4wElC0mE1a",
    });
    assert.equal(upserted.changed, true);
    store = upserted.store;

    // Cannot rename a group into its own descendant.
    const invalidRename = renameBookmarkGroup(store, "Work/Q4", "Work/Q4/Nested");
    assert.equal(invalidRename.changed, false);

    // Valid rename moves group, subgroups, and contained items cleanly.
    const renamed = renameBookmarkGroup(store, "Work/Q4", "Archive/2026");
    assert.equal(renamed.changed, true);
    assert.equal(renamed.groupPath, "Archive/2026");
    assert.equal(findBookmarkItem(renamed.store, "entity", "4wElC0mE1a")?.group, "Archive/2026/Release");
    assert.ok(renamed.store.groups.includes("Archive"));
    assert.ok(renamed.store.groups.includes("Archive/2026"));
    assert.ok(renamed.store.groups.includes("Archive/2026/Release"));

    // keep_items lifts items into parent group ("Archive"), preserving untouched sibling group ("Work").
    const deletedKeep = deleteBookmarkGroup(renamed.store, "Archive/2026", "keep_items");
    assert.equal(deletedKeep.changed, true);
    assert.equal(findBookmarkItem(deletedKeep.store, "entity", "4wElC0mE1a")?.group, "Archive");
    assert.deepEqual(deletedKeep.store.groups, ["Archive", "Work"]);

    // delete_items removes group and all contained bookmarks.
    const deletedAll = deleteBookmarkGroup(renamed.store, "Archive/2026", "delete_items");
    assert.equal(deletedAll.changed, true);
    assert.equal(findBookmarkItem(deletedAll.store, "entity", "4wElC0mE1a"), null);
});

test("buildBookmarkTree resolves entity IDs across renames, flags missing targets, and computes rolled-up counts", () => {
    let store = createEmptyBookmarksStore();
    store = upsertBookmarkItem(store, {
        group: "Work/Specs",
        kind: "entity",
        target: "4wElC0mE1a",
    }).store;
    store = upsertBookmarkItem(store, {
        group: "Work",
        kind: "file",
        target: "notes/readme.md",
    }).store;
    store = upsertBookmarkItem(store, {
        group: "",
        kind: "folder",
        target: "projects",
    }).store;
    store = upsertBookmarkItem(store, {
        group: "Work",
        kind: "entity",
        target: "9mIsSiNg01",
    }).store;

    const catalog = {
        entityLookup: new Map([
            [
                "4wElC0mE1a",
                {
                    directive: "document",
                    fields: [],
                    id: "4wElC0mE1a",
                    relativePath: "renamed/New Title.nom",
                    titlePlain: "New Title",
                },
            ],
        ]),
        vaultFiles: [{ relativePath: "notes/readme.md" }],
        vaultFolders: ["projects", "notes"],
    };

    const tree = buildBookmarkTree(store, catalog);
    assert.equal(tree.totalItemCount, 4);
    assert.equal(tree.items.length, 1);
    assert.equal(tree.items[0].kind, "folder");
    assert.equal(tree.items[0].missing, false);
    assert.equal(tree.items[0].badgeText, "FOLDER");

    const workGroup = tree.groups.find((group) => group.path === "Work");
    assert.ok(workGroup);
    assert.equal(workGroup.totalItemCount, 3);
    const specsGroup = workGroup.groups.find((group) => group.path === "Work/Specs");
    assert.ok(specsGroup);
    assert.equal(specsGroup.items[0].displayTitle, "New Title");
    assert.equal(specsGroup.items[0].relativePath, "renamed/New Title.nom");
    assert.equal(specsGroup.items[0].missing, false);

    const missingItem = workGroup.items.find((item) => item.target === "9mIsSiNg01");
    assert.ok(missingItem);
    assert.equal(missingItem.missing, true);
    assert.equal(missingItem.badgeText, "Missing");

    assert.deepEqual(collectBookmarkGroupPaths(store), ["Work", "Work/Specs"]);
    assert.deepEqual(collectBookmarkTreeGroupPaths(tree), ["Work", "Work/Specs"]);

    // Live filter narrows tree while keeping matching ancestor group.
    const filtered = buildBookmarkTree(store, catalog, "new title");
    assert.equal(filtered.totalItemCount, 1);
    assert.equal(filtered.groups[0].path, "Work");
    assert.equal(filtered.groups[0].groups[0].path, "Work/Specs");
});

test("file move and folder rename rewrite non-.nom and folder bookmarks without mutating entity IDs", () => {
    let store = createEmptyBookmarksStore();
    store = upsertBookmarkItem(store, { kind: "entity", target: "4wElC0mE1a" }).store;
    store = upsertBookmarkItem(store, { kind: "file", target: "docs/spec.md" }).store;
    store = upsertBookmarkItem(store, { kind: "folder", target: "docs/sub" }).store;

    const movedFile = rewriteBookmarksForFileMove(store, "docs/spec.md", "docs/spec-v2.md");
    assert.equal(movedFile.changed, true);
    assert.ok(findBookmarkItem(movedFile.store, "file", "docs/spec-v2.md"));
    assert.equal(findBookmarkItem(movedFile.store, "file", "docs/spec.md"), null);

    const renamedFolder = rewriteBookmarksForFolderRename(movedFile.store, "docs", "archive/docs");
    assert.equal(renamedFolder.changed, true);
    assert.ok(findBookmarkItem(renamedFolder.store, "file", "archive/docs/spec-v2.md"));
    assert.ok(findBookmarkItem(renamedFolder.store, "folder", "archive/docs/sub"));
    assert.ok(findBookmarkItem(renamedFolder.store, "entity", "4wElC0mE1a"));

    const removed = removeBookmarkItem(renamedFolder.store, "entity", "4wElC0mE1a");
    assert.equal(removed.changed, true);
    assert.equal(findBookmarkItem(removed.store, "entity", "4wElC0mE1a"), null);
});

test("bookmarks settings codec handles empty, single-string, multi-chunk UTF-8 payloads, and malformed input safely", () => {
    assert.equal(serializeBookmarksConfigValue(createEmptyBookmarksStore()), null);

    let smallStore = createEmptyBookmarksStore();
    smallStore = upsertBookmarkItem(smallStore, {
        group: "Work/Q4",
        kind: "entity",
        label: "Übersicht",
        target: "4wElC0mE1a",
    }).store;
    const smallEncoded = serializeBookmarksConfigValue(smallStore);
    assert.equal(typeof smallEncoded, "string");
    assert.deepEqual(deserializeBookmarksConfigValue(smallEncoded), smallStore);

    // Build a large store exceeding MAX_CONFIG_CHUNK_UTF8_BYTES with multi-byte UTF-8 labels.
    let largeStore = createEmptyBookmarksStore();
    for (let index = 0; index < 80; index += 1) {
        const suffix = String(index).padStart(4, "0");
        largeStore = upsertBookmarkItem(largeStore, {
            group: `Übung/Gruppe${index % 5}`,
            kind: "file",
            label: `Prüfung-${suffix}-日本語`,
            target: `folder/file-${suffix}.md`,
        }).store;
    }
    const chunked = serializeBookmarksConfigValue(largeStore);
    assert.equal(Array.isArray(chunked), true);
    assert.ok(chunked.length >= 2);
    for (const chunk of chunked) {
        assert.ok(Buffer.byteLength(chunk, "utf8") <= MAX_CONFIG_CHUNK_UTF8_BYTES);
    }
    const decodedLarge = deserializeBookmarksConfigValue(chunked);
    assert.equal(decodedLarge.items.length, largeStore.items.length);
    assert.deepEqual(decodedLarge.groups, largeStore.groups);
    assert.equal(decodedLarge.items[79].label, "Prüfung-0079-日本語");

    // Malformed / unknown version inputs degrade safely to empty store.
    assert.deepEqual(deserializeBookmarksConfigValue("{not-json"), createEmptyBookmarksStore());
    assert.deepEqual(deserializeBookmarksConfigValue('{"v":99,"g":[],"i":[]}'), createEmptyBookmarksStore());
    assert.deepEqual(deserializeBookmarksConfigValue([123, null]), createEmptyBookmarksStore());
});

test("renameBookmarkGroup aborts atomically on descendant depth or length overflow and serializer rejects over-budget payloads without corrupting JSON", () => {
    let store = createEmptyBookmarksStore();
    store = createBookmarkGroup(store, "A/B/C/D").store;
    store = upsertBookmarkItem(store, {
        group: "A/B/C/D",
        kind: "entity",
        target: "4wElC0mE1a",
    }).store;

    // Moving 4-deep subtree "A" under 4-deep target "X/Y/Z/W" would yield 7-deep "X/Y/Z/W/B/C/D" (> MAX_GROUP_DEPTH = 6).
    const overflowRename = renameBookmarkGroup(store, "A", "X/Y/Z/W");
    assert.equal(overflowRename.changed, false);
    assert.ok(typeof overflowRename.error === "string" && overflowRename.error.length > 0);
    assert.deepEqual(overflowRename.store, store);

    // Build an oversized store that exceeds MAX_CONFIG_CHUNKS * MAX_CONFIG_CHUNK_UTF8_BYTES.
    let hugeStore = createEmptyBookmarksStore();
    const longTargetPrefix = "deep-folder/".repeat(25);
    const longLabel = "Ü".repeat(120);
    for (let index = 0; index < 500; index += 1) {
        const suffix = String(index).padStart(4, "0");
        hugeStore = upsertBookmarkItem(hugeStore, {
            group: `Grp${index % 20}/Sub${index % 10}`,
            kind: "file",
            label: longLabel,
            target: `${longTargetPrefix}document-${suffix}.md`,
        }).store;
    }
    assert.equal(canSerializeBookmarksStore(hugeStore), false);
    assert.throws(() => serializeBookmarksConfigValue(hugeStore), RangeError);
});
