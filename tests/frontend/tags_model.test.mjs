// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    buildHierarchicalTagTree,
    collectTagTreeKeys,
    normalizeTagString,
} from "../../plugins/core/app-docs/ui/tags_model.js";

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
    assert.equal(normalizeTagString("#work/rust"), "work/rust");
    assert.equal(normalizeTagString("  ##Work // Backend / API/ "), "Work/Backend/API");
    assert.equal(normalizeTagString("work\\subtag"), "work/subtag");
    assert.equal(normalizeTagString(""), "");
    assert.equal(normalizeTagString("###"), "");
    assert.equal(normalizeTagString("bad\u0000tag"), "");
    assert.equal(normalizeTagString("a/b/c/d/e/f/g/h/i"), "");
    assert.equal(normalizeTagString("x".repeat(65)), "");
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
