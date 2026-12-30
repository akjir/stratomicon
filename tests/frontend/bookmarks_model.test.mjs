// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    BOOKMARK_GROUPS_CONFIG_KEY,
    BOOKMARKS_CONFIG_KEY,
    MAX_BOOKMARK_GROUPS,
    MAX_BOOKMARK_ITEMS,
    MAX_BOOKMARKS_SERIALIZED_BYTES,
    buildBookmarkTree,
    canSerializeBookmarksStore,
    collectBookmarkGroupPaths,
    collectBookmarkTreeGroupPaths,
    createBookmarkGroup,
    createEmptyBookmarksStore,
    deleteBookmarkGroup,
    deserializeBookmarksSettingsRecords,
    findBookmarkItem,
    fnv1a64Hex,
    normalizeBookmarkGroupPath,
    removeBookmarkItem,
    renameBookmarkGroup,
    rewriteBookmarksForFileMove,
    rewriteBookmarksForFolderRename,
    serializeBookmarksSettingsRecords,
    upsertBookmarkItem,
} from "../../plugins/core/app-docs/ui/bookmarks_model.js";

const RECORD_ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
const FORBIDDEN_SECRET_SUBSTRINGS = [
    "api_key",
    "apikey",
    "authorization",
    "bearer",
    "credential",
    "passwd",
    "password",
    "private_key",
    "secret",
    "token",
];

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

test("vault_shared bookmarks Record codec produces deterministic safe IDs, zero null fields, and bijective round-trips", () => {
    assert.equal(BOOKMARKS_CONFIG_KEY, "bookmarks");
    assert.equal(BOOKMARK_GROUPS_CONFIG_KEY, "bookmark_groups");
    assert.equal(MAX_BOOKMARK_ITEMS, 128);
    assert.equal(MAX_BOOKMARK_GROUPS, 128);
    assert.equal(MAX_BOOKMARKS_SERIALIZED_BYTES, 48_000);

    // Deterministic FNV-1a 64-bit vectors across ASCII and multi-byte UTF-8.
    assert.equal(fnv1a64Hex(""), "cbf29ce484222325");
    assert.equal(fnv1a64Hex("a"), "af63dc4c8601ec8c");
    assert.equal(fnv1a64Hex("foobar"), "85944171f73967e8");
    const utf8Hash = fnv1a64Hex("Übung/日本語");
    assert.equal(/^[0-9a-f]{16}$/.test(utf8Hash), true);
    assert.equal(fnv1a64Hex("Übung/日本語"), utf8Hash);

    // Empty store emits null for both records.
    assert.deepEqual(serializeBookmarksSettingsRecords(createEmptyBookmarksStore()), {
        bookmarkGroups: null,
        bookmarks: null,
    });

    // Store with entity, file, folder, secret-substring entity ID, optional label/group, and empty group.
    let store = createEmptyBookmarksStore();
    store = createBookmarkGroup(store, "Archive/Empty").store;
    store = upsertBookmarkItem(store, {
        group: "Work/Q4",
        kind: "entity",
        label: "Übersicht",
        target: "4wElC0mE1a",
    }).store;
    store = upsertBookmarkItem(store, {
        group: "",
        kind: "entity",
        label: null,
        target: "12ToKeN345",
    }).store;
    store = upsertBookmarkItem(store, {
        group: "Work",
        kind: "file",
        label: "Spec-日本語",
        target: "docs/spec.md",
    }).store;
    store = upsertBookmarkItem(store, {
        group: "",
        kind: "folder",
        label: null,
        target: "projects/sub",
    }).store;

    const encoded = serializeBookmarksSettingsRecords(store);
    assert.ok(encoded.bookmarks !== null);
    assert.ok(encoded.bookmarkGroups !== null);

    // Verify exact deterministic ID formats: e_, f_, d_, g_.
    const expectedFileKey = `f_${fnv1a64Hex("docs/spec.md")}`;
    const expectedFolderKey = `d_${fnv1a64Hex("projects/sub")}`;
    const expectedGroupKey = `g_${fnv1a64Hex("Work/Q4")}`;
    const expectedEmptyGroupKey = `g_${fnv1a64Hex("Archive/Empty")}`;

    assert.deepEqual(encoded.bookmarks["e_4wElC0mE1a"], {
        group: "Work/Q4",
        kind: "entity",
        label: "Übersicht",
        target: "4wElC0mE1a",
    });
    assert.deepEqual(encoded.bookmarks[expectedFileKey], {
        group: "Work",
        kind: "file",
        label: "Spec-日本語",
        target: "docs/spec.md",
    });
    assert.deepEqual(encoded.bookmarks[expectedFolderKey], {
        kind: "folder",
        target: "projects/sub",
    });
    assert.equal(encoded.bookmarkGroups[expectedGroupKey], "Work/Q4");
    assert.equal(encoded.bookmarkGroups[expectedEmptyGroupKey], "Archive/Empty");

    // Every emitted key matches /^[0-9A-Za-z_-]{1,64}$/, avoids forbidden secret substrings,
    // and every bookmark record omits null/undefined fields completely.
    const allKeys = [
        ...Object.keys(encoded.bookmarks),
        ...Object.keys(encoded.bookmarkGroups),
    ];
    for (const key of allKeys) {
        assert.equal(RECORD_ID_PATTERN.test(key), true, `invalid record key: ${key}`);
        const lowered = key.toLowerCase();
        for (const forbidden of FORBIDDEN_SECRET_SUBSTRINGS) {
            assert.equal(
                lowered.includes(forbidden),
                false,
                `record key ${key} must not contain forbidden substring ${forbidden}`
            );
        }
    }
    for (const record of Object.values(encoded.bookmarks)) {
        for (const [fieldKey, fieldValue] of Object.entries(record)) {
            assert.equal(
                typeof fieldValue,
                "string",
                `bookmark record field ${fieldKey} must be a non-null string`
            );
            assert.equal(fieldValue.length > 0, true);
        }
    }
    // Root folder bookmark omits optional `group` and `label` keys entirely.
    assert.equal(Object.hasOwn(encoded.bookmarks[expectedFolderKey], "group"), false);
    assert.equal(Object.hasOwn(encoded.bookmarks[expectedFolderKey], "label"), false);

    // Bijective decode restores the exact store (including the secret-substring entity ID).
    const decoded = deserializeBookmarksSettingsRecords(encoded.bookmarks, encoded.bookmarkGroups);
    assert.deepEqual(decoded, store);
    assert.equal(canSerializeBookmarksStore(store), true);
});

test("deserializeBookmarksSettingsRecords strips prototype keys, deduplicates targets, expands ancestors, and ignores malformed input", () => {
    assert.deepEqual(deserializeBookmarksSettingsRecords(null, null), createEmptyBookmarksStore());
    assert.deepEqual(deserializeBookmarksSettingsRecords("legacy-string", ["bad"]), createEmptyBookmarksStore());
    assert.deepEqual(deserializeBookmarksSettingsRecords([123], 456), createEmptyBookmarksStore());

    // Prototype pollution payloads parsed via JSON.parse must be stripped cleanly.
    const hostileBookmarks = JSON.parse(
        '{"__proto__":{"kind":"entity","target":"4wElC0mE1a"},"constructor":{"kind":"entity","target":"7cOrEdEs1g"},"prototype":{"kind":"file","target":"a.md"},"e_4wElC0mE1a":{"kind":"entity","target":"4wElC0mE1a","group":"Alpha/Beta/Gamma"},"dup_key":{"kind":"entity","target":"4wElC0mE1a","group":"Other"},"bad_kind":{"kind":"symlink","target":"4wElC0mE1a"},"bad_path":{"kind":"file","target":"../etc/passwd"},"bad_entry":null}'
    );
    const hostileGroups = JSON.parse(
        '{"__proto__":"Evil","constructor":"Bad","prototype":"Nope","g_valid":"Zeta/Sub","g_bad":"../escape","g_num":42}'
    );

    const decoded = deserializeBookmarksSettingsRecords(hostileBookmarks, hostileGroups);
    assert.equal(decoded.items.length, 1);
    assert.deepEqual(decoded.items[0], {
        group: "Alpha/Beta/Gamma",
        kind: "entity",
        label: null,
        target: "4wElC0mE1a",
    });
    assert.deepEqual(decoded.groups, [
        "Alpha",
        "Alpha/Beta",
        "Alpha/Beta/Gamma",
        "Zeta",
        "Zeta/Sub",
    ]);

    // Caps enforced at MAX_BOOKMARK_ITEMS and MAX_BOOKMARK_GROUPS.
    const oversizedBookmarks = {};
    const oversizedGroups = {};
    for (let index = 0; index < 160; index += 1) {
        const suffix = String(index).padStart(3, "0");
        oversizedBookmarks[`f_${suffix}`] = {
            kind: "file",
            target: `docs/item-${suffix}.md`,
        };
        oversizedGroups[`g_${suffix}`] = `Group-${suffix}`;
    }
    const capped = deserializeBookmarksSettingsRecords(oversizedBookmarks, oversizedGroups);
    assert.equal(capped.items.length, MAX_BOOKMARK_ITEMS);
    assert.equal(capped.groups.length, MAX_BOOKMARK_GROUPS);
});

test("renameBookmarkGroup aborts atomically on descendant depth or length overflow and serializer rejects over-budget payloads", () => {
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

    // Build a store within MAX_BOOKMARK_ITEMS whose UTF-8 serialized JSON exceeds MAX_BOOKMARKS_SERIALIZED_BYTES (48_000).
    let hugeStore = createEmptyBookmarksStore();
    const longTargetPrefix = "deep-folder/".repeat(25);
    const longLabel = "Ü".repeat(120);
    for (let index = 0; index < MAX_BOOKMARK_ITEMS; index += 1) {
        const suffix = String(index).padStart(4, "0");
        hugeStore = upsertBookmarkItem(hugeStore, {
            group: `Grp${index % 10}/Sub${index % 5}`,
            kind: "file",
            label: longLabel,
            target: `${longTargetPrefix}document-${suffix}.md`,
        }).store;
    }
    assert.equal(hugeStore.items.length, MAX_BOOKMARK_ITEMS);
    assert.equal(canSerializeBookmarksStore(hugeStore), false);
    assert.throws(
        () => serializeBookmarksSettingsRecords(hugeStore),
        (error) =>
            error instanceof RangeError &&
            error.message ===
                "Bookmarks storage limit reached. Remove older bookmarks or shorten labels before saving."
    );
});
