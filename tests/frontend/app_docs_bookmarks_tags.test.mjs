// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";

function makeGlobalStub() {
    return {
        addEventListener() {},
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
}

test("left drawer registers Files, Bookmarks, Tags, Search in order and moves Rebuild index to Settings and Collapse all to folder context menu", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: makeGlobalStub(),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;

    // 1. Left drawer tab order: Files -> Bookmarks -> Tags -> Search.
    const leftTabs = documentObject
        .querySelectorAll(".tile-drawer-left .tile-drawer-tab")
        .map((tab) => tab.getAttribute("data-drawer-view-id"));
    assert.deepEqual(leftTabs, ["files", "bookmarks", "tags", "search"]);

    // 2. Files, Bookmarks, and Tags toolbars omit expand/collapse-all buttons (handled via context menu).
    assert.equal(documentObject.getElementById("toggle-collapse-folders-button"), null);
    assert.equal(documentObject.getElementById("explorer-rebuild-index-button"), null);
    const filesToolbarButtons = documentObject
        .querySelector('.tile-drawer-view-pane[data-drawer-view-id="files"] .explorer-toolbar')
        .querySelectorAll("button");
    assert.equal(filesToolbarButtons.length, 4);

    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="bookmarks"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(documentObject.getElementById("bookmarks-toggle-collapse-button"), null);
    const bookmarksToolbarButtons = documentObject
        .querySelector('.tile-drawer-view-pane[data-drawer-view-id="bookmarks"] .explorer-toolbar')
        .querySelectorAll("button");
    assert.deepEqual(
        bookmarksToolbarButtons.map((button) => button.id),
        ["bookmarks-add-active-button", "bookmarks-new-group-button"]
    );

    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="tags"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(documentObject.getElementById("tags-toggle-collapse-button"), null);
    const tagsToolbarButtons = documentObject
        .querySelector('.tile-drawer-view-pane[data-drawer-view-id="tags"] .tags-drawer-toolbar')
        .querySelectorAll("button");
    assert.deepEqual(
        tagsToolbarButtons.map((button) => button.id),
        ["tags-sort-button"]
    );

    // 3. Settings Appearance tab exposes Rebuild SQLite index button and invokes transport.rebuildIndex.
    const rebuildBtn = documentObject.getElementById("settings-rebuild-index-button");
    assert.ok(rebuildBtn, "Settings modal must expose #settings-rebuild-index-button");
    assert.equal(rebuildBtn.disabled, false);
    rebuildBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(transport.calls.rebuildIndex.length, 1);

    // 4. Command Palette (Alt+Shift+P) exposes Rebuild SQLite index and app-docs bookmark/tag commands.
    documentObject.dispatchEvent({
        altKey: true,
        code: "KeyP",
        key: "P",
        preventDefault() {},
        shiftKey: true,
        type: "keydown",
    });
    await flushMicrotasks();
    const paletteText = documentObject.body
        .querySelectorAll(".tile-switcher-row")
        .map((row) => row.textContent)
        .join("\n");
    assert.ok(paletteText.includes("Rebuild SQLite index"));
    assert.ok(paletteText.includes("Bookmark active file"));
    assert.ok(paletteText.includes("Show Bookmarks panel"));
    assert.ok(paletteText.includes("Show Tags panel"));
});

test("bookmark dialog saves hierarchical groups to vault_shared config via setBatch, reloads across vault switch, isolates vaults, and updates bookmarks drawer and header button", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const baseTransport = createFakeTransport();
    const knownVaults = [
        { id: "vault-a", name: "Demo vault", parentPath: "/tmp", path: "/tmp/demo-vault" },
        { id: "vault-b", name: "Second vault", parentPath: "/tmp", path: "/tmp/second-vault" },
    ];
    let currentVaultPath = "/tmp/demo-vault";
    const transport = {
        ...baseTransport,
        async getRuntimeStatus() {
            const status = await baseTransport.getRuntimeStatus();
            return { ...status, vaultPath: currentVaultPath };
        },
        async listVaults() {
            const active =
                knownVaults.find((entry) => entry.path === currentVaultPath) ?? knownVaults[0];
            return {
                activeVaultId: active.id,
                activeVaultPath: active.path,
                vaults: knownVaults.map((entry) => ({ ...entry })),
            };
        },
        async openVault(rawPath) {
            currentVaultPath =
                typeof rawPath === "string" && rawPath.length > 0 ? rawPath : "/tmp/demo-vault";
            return baseTransport.openVault(currentVaultPath);
        },
    };
    const app = mountApp({
        documentObject,
        globalObject: makeGlobalStub(),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;

    // Header bookmark button starts unpressed for active welcome entity.
    const headerBookmarkBtn = documentObject.getElementById("bookmark-toggle-button");
    assert.ok(headerBookmarkBtn);
    assert.equal(headerBookmarkBtn.hidden, false);
    assert.equal(headerBookmarkBtn.getAttribute("aria-pressed"), "false");

    // Open Add to bookmarks dialog and save into nested group "Work/Q4".
    headerBookmarkBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const groupInput = documentObject.querySelector("[data-bookmark-group-input]");
    const labelInput = documentObject.querySelector("[data-bookmark-label-input]");
    const form = documentObject.querySelector(".bookmark-dialog-form");
    assert.ok(groupInput && labelInput && form, "Bookmark dialog form must mount");
    groupInput.value = "Work/Q4";
    labelInput.value = "Start here";
    form.dispatchEvent({ preventDefault() {}, type: "submit" });
    await flushMicrotasks();

    assert.equal(headerBookmarkBtn.getAttribute("aria-pressed"), "true");
    const lastBatchCall = transport.calls.pluginSettingsSetBatch.at(-1);
    assert.ok(lastBatchCall, "Saving bookmarks must persist atomically via pluginSettingsSetBatch");
    assert.equal(lastBatchCall.bucket, "vault_shared");
    assert.deepEqual(lastBatchCall.scope, {
        kind: "plugin",
        name: "app-docs",
    });
    const bookmarksEntry = lastBatchCall.entries.find((entry) => entry.key === "bookmarks");
    const groupsEntry = lastBatchCall.entries.find((entry) => entry.key === "bookmark_groups");
    assert.ok(bookmarksEntry && bookmarksEntry.value, "Batch must write bookmarks record");
    assert.deepEqual(bookmarksEntry.value[`e_${WELCOME_ENTITY_ID}`], {
        group: "Work/Q4",
        kind: "entity",
        label: "Start here",
        target: WELCOME_ENTITY_ID,
    });
    assert.ok(groupsEntry && groupsEntry.value, "Batch must write bookmark_groups record");
    assert.deepEqual(Object.values(groupsEntry.value).sort(), ["Work", "Work/Q4"]);

    // Switch to Second vault -> bookmarks are isolated (empty), then switch back -> vault_shared bookmarks reload.
    documentObject.getElementById("ribbon-vault-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const secondVaultBtn = [
        ...documentObject.getElementById("vault-switcher-popover").querySelectorAll("button"),
    ].find((btn) => btn.textContent.includes("Second vault"));
    assert.ok(secondVaultBtn, "Second vault must appear in vault switcher");
    secondVaultBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(
        documentObject.getElementById("bookmark-toggle-button").getAttribute("aria-pressed"),
        "false",
        "Second vault must not inherit First vault bookmarks"
    );

    documentObject.getElementById("ribbon-vault-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const firstVaultBtn = [
        ...documentObject.getElementById("vault-switcher-popover").querySelectorAll("button"),
    ].find((btn) => btn.textContent.includes("Demo vault"));
    assert.ok(firstVaultBtn, "Demo vault must appear in vault switcher");
    firstVaultBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(
        documentObject.getElementById("bookmark-toggle-button").getAttribute("aria-pressed"),
        "true",
        "Switching back to Demo vault must reload vault_shared bookmarks"
    );

    // Switch to Bookmarks drawer and confirm Work -> Q4 -> Start here renders.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="bookmarks"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const bookmarksList = documentObject.getElementById("bookmarks-list");
    assert.ok(bookmarksList);
    const groupButtons = bookmarksList.querySelectorAll("[data-bookmark-group-path]");
    assert.deepEqual(
        groupButtons.map((btn) => btn.getAttribute("data-bookmark-group-path")),
        ["Work", "Work/Q4"]
    );

    // Bookmarks empty-space context menu collapses and re-expands all bookmark groups without a toolbar button.
    bookmarksList.dispatchEvent({ clientX: 24, clientY: 24, type: "contextmenu" });
    const collapseBookmarksItem = documentObject.body
        .querySelector(".context-menu")
        .querySelectorAll(".context-menu-item")
        .find((item) => item.textContent === "Collapse all groups");
    assert.ok(collapseBookmarksItem, "Bookmarks context menu must expose Collapse all groups");
    collapseBookmarksItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        bookmarksList.querySelector('[data-bookmark-group-wrapper="Work"]')?.getAttribute("aria-expanded"),
        "false"
    );
    bookmarksList.dispatchEvent({ clientX: 24, clientY: 24, type: "contextmenu" });
    const expandBookmarksItem = documentObject.body
        .querySelector(".context-menu")
        .querySelectorAll(".context-menu-item")
        .find((item) => item.textContent === "Expand all groups");
    assert.ok(expandBookmarksItem, "Bookmarks context menu must expose Expand all groups when collapsed");
    expandBookmarksItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        bookmarksList.querySelector('[data-bookmark-group-wrapper="Work"]')?.getAttribute("aria-expanded"),
        "true"
    );
    const itemButton = bookmarksList.querySelector("[data-bookmark-target]");
    assert.ok(itemButton);
    assert.equal(itemButton.getAttribute("data-bookmark-kind"), "entity");
    assert.equal(itemButton.getAttribute("data-bookmark-target"), WELCOME_ENTITY_ID);
    assert.ok(itemButton.textContent.includes("Start here"));

    // Open another document, then click the bookmark item to navigate back.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="files"]')
        .dispatchEvent({ type: "click" });
    const coreDocItem = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.textContent.includes("Core architecture"));
    coreDocItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(documentObject.getElementById("doc-id-badge").textContent, CORE_DESIGN_ENTITY_ID);

    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="bookmarks"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject
        .getElementById("bookmarks-list")
        .querySelector(`[data-bookmark-target="${WELCOME_ENTITY_ID}"]`)
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(documentObject.getElementById("doc-id-badge").textContent, WELCOME_ENTITY_ID);

    // Edit dialog can remove the bookmark; explicit empty group remains until deleted, then vault_shared options are removed.
    documentObject.getElementById("bookmark-toggle-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const removeBtn = documentObject.querySelector("[data-bookmark-remove-button]");
    assert.ok(removeBtn);
    removeBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        documentObject.getElementById("bookmark-toggle-button").getAttribute("aria-pressed"),
        "false"
    );
    assert.equal(
        documentObject.getElementById("bookmarks-list").querySelectorAll("[data-bookmark-target]").length,
        0
    );

    // Deleting the remaining empty top-level "Work" group removes both vault_shared keys cleanly via setBatch.
    const workGroupRow = documentObject
        .getElementById("bookmarks-list")
        .querySelector('[data-bookmark-group-path="Work"]');
    assert.ok(workGroupRow);
    workGroupRow.dispatchEvent({ clientX: 40, clientY: 60, type: "contextmenu" });
    const deleteGroupItem = documentObject.body
        .querySelector(".context-menu")
        .querySelectorAll(".context-menu-item")
        .find((item) => item.textContent === "Delete group...");
    assert.ok(deleteGroupItem);
    deleteGroupItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    // Confirm deletion of the empty group in the shell confirm dialog.
    const confirmDeleteBtn = documentObject.body
        .querySelectorAll(".shell-dialog-actions button, .modal-actions button, button")
        .find((btn) => btn.textContent === "Delete group");
    assert.ok(confirmDeleteBtn);
    confirmDeleteBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const clearBatchCall = transport.calls.pluginSettingsSetBatch.at(-1);
    assert.ok(clearBatchCall, "Clearing all bookmarks and groups must persist via pluginSettingsSetBatch");
    assert.equal(clearBatchCall.bucket, "vault_shared");
    assert.deepEqual(clearBatchCall.scope, {
        kind: "plugin",
        name: "app-docs",
    });
    assert.deepEqual(clearBatchCall.entries, [
        { key: "bookmarks", remove: true },
        { key: "bookmark_groups", remove: true },
    ]);

    // Folder right-click menu exposes Add folder to bookmarks and Collapse all folders.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="files"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const projectsFolderRow = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-folder-row")
        .find((button) => button.dataset.folderPath === "projects");
    assert.ok(projectsFolderRow);
    projectsFolderRow.dispatchEvent({ clientX: 50, clientY: 100, type: "contextmenu" });
    const folderMenuItems = documentObject.body
        .querySelector(".context-menu")
        .querySelectorAll(".context-menu-item");
    const folderLabels = folderMenuItems.map((item) => item.textContent);
    assert.ok(folderLabels.includes("Add folder to bookmarks..."));
    assert.ok(folderLabels.includes("Collapse all folders"));

    // Bookmark the folder via context menu dialog, then click it in Bookmarks to reveal in Files.
    folderMenuItems
        .find((item) => item.textContent === "Add folder to bookmarks...")
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject
        .querySelector(".bookmark-dialog-form")
        .dispatchEvent({ preventDefault() {}, type: "submit" });
    await flushMicrotasks();

    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="bookmarks"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const folderBookmarkBtn = documentObject
        .getElementById("bookmarks-list")
        .querySelector('[data-bookmark-kind="folder"][data-bookmark-target="projects"]');
    assert.ok(folderBookmarkBtn, "Folder bookmark must render in Bookmarks drawer");
    folderBookmarkBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        documentObject.querySelector('.tile-drawer-view-pane[data-drawer-view-id="files"]')?.hidden,
        false,
        "Clicking a folder bookmark must switch back to Files drawer"
    );
});

test("tags drawer renders hierarchical tag1/subtag tree and filters Search via entityFieldPrefix on click and Display-mode tag chip click", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();

    // Seed hierarchical tags onto starter entities before mounting.
    const welcome = await transport.getEntity(WELCOME_ENTITY_ID);
    welcome.file.entity.fields = [
        { arguments: [{ kind: "bare", value: "0.2.0" }], name: "doc_spec" },
        {
            arguments: [
                { kind: "bare", value: "work" },
                { kind: "bare", value: "work/rust" },
            ],
            name: "tags",
        },
    ];
    await transport.saveEntity(welcome.file, welcome.revision);

    const coreDoc = await transport.getEntity(CORE_DESIGN_ENTITY_ID);
    coreDoc.file.entity.fields = [
        { arguments: [{ kind: "bare", value: "0.2.0" }], name: "doc_spec" },
        {
            arguments: [
                { kind: "bare", value: "work/rust/parser" },
                { kind: "bare", value: "worker" },
            ],
            name: "tags",
        },
    ];
    await transport.saveEntity(coreDoc.file, coreDoc.revision);

    const app = mountApp({
        documentObject,
        globalObject: makeGlobalStub(),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;

    // 1. Open Tags drawer and verify hierarchical tag nodes and deduplicated rolled-up count.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="tags"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const tagsList = documentObject.getElementById("tags-list");
    assert.ok(tagsList);
    const workRow = tagsList.querySelector('[data-tag-key="work"]');
    const rustRow = tagsList.querySelector('[data-tag-key="work/rust"]');
    const parserRow = tagsList.querySelector('[data-tag-key="work/rust/parser"]');
    assert.ok(workRow && rustRow && parserRow, "Hierarchical tag nodes must render");
    assert.equal(workRow.querySelector(".tree-count-badge")?.textContent, "2");
    assert.equal(rustRow.querySelector(".tree-count-badge")?.textContent, "2");
    assert.equal(parserRow.querySelector(".tree-count-badge")?.textContent, "1");

    // 1b. Tags row and empty-space context menus handle Collapse all tags / Expand all tags.
    workRow.dispatchEvent({ clientX: 30, clientY: 40, type: "contextmenu" });
    const collapseTagsItem = documentObject.body
        .querySelector(".context-menu")
        .querySelectorAll(".context-menu-item")
        .find((item) => item.textContent === "Collapse all tags");
    assert.ok(collapseTagsItem, "Tag context menu must expose Collapse all tags");
    collapseTagsItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        tagsList.querySelector('[data-tag-group-key="work"]')?.getAttribute("aria-expanded"),
        "false"
    );

    tagsList.dispatchEvent({ clientX: 20, clientY: 20, type: "contextmenu" });
    const expandTagsEmptyItem = documentObject.body
        .querySelector(".context-menu")
        .querySelectorAll(".context-menu-item")
        .find((item) => item.textContent === "Expand all tags");
    assert.ok(expandTagsEmptyItem, "Tags empty-space context menu must expose Expand all tags");
    expandTagsEmptyItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        tagsList.querySelector('[data-tag-group-key="work"]')?.getAttribute("aria-expanded"),
        "true"
    );

    // 2. Clicking the search trigger on #work filters Search by hierarchical prefix (matching both work and work/rust/*, not worker).
    const workSearchBtn = tagsList.querySelector('[data-tag-search-path="work"]');
    assert.ok(workSearchBtn);
    workSearchBtn.dispatchEvent({ stopPropagation() {}, type: "click" });
    await flushMicrotasks();

    const searchTagInput = documentObject.getElementById("search-tag-input");
    assert.ok(searchTagInput);
    assert.equal(searchTagInput.value, "work");
    const searchItems = documentObject
        .getElementById("search-results-list")
        .querySelectorAll(".doc-item")
        .map((button) => button.getAttribute("data-entity-id"));
    assert.equal(searchItems.includes(WELCOME_ENTITY_ID), true);
    assert.equal(searchItems.includes(CORE_DESIGN_ENTITY_ID), true);

    // 3. Clicking a Display-mode #work/rust tag chip navigates directly to Search filtered by work/rust.
    const clickableChip = documentObject
        .querySelectorAll(".tag-chip-clickable")
        .find((button) => button.textContent === "#work/rust");
    assert.ok(clickableChip, "Display mode must render clickable #tag chips");
    clickableChip.dispatchEvent({ stopPropagation() {}, type: "click" });
    await flushMicrotasks();
    assert.equal(documentObject.getElementById("search-tag-input").value, "work/rust");
});

test("bookmarks controller falls back cleanly to vault_shared get/set/remove when minimal settingsApi lacks setBatch and getAll", async () => {
    const { createBookmarksTagsController } = await import(
        "../../plugins/core/app-docs/ui/bookmarks_tags_controller.js"
    );
    /** @type {Record<string, unknown>} */
    const stored = {};
    /** @type {Array<{ action: string, bucket?: string, key: string, view?: string }>} */
    const ops = [];
    const runtime = {
        disposed: false,
        getPane: () => null,
        getVisiblePanes: () => [],
        settingsApi: {
            async get(key, options) {
                ops.push({ action: "get", key, view: options?.view });
                return Object.hasOwn(stored, key) ? stored[key] : undefined;
            },
            async remove(key, options) {
                ops.push({ action: "remove", bucket: options?.bucket, key });
                delete stored[key];
            },
            async set(key, value, options) {
                ops.push({ action: "set", bucket: options?.bucket, key });
                stored[key] = value;
            },
        },
        shell: {},
        state: {
            allEntities: [],
            bookmarks: { groups: [], items: [] },
            collapsedBookmarkGroups: new Set(),
            collapsedTagKeys: new Set(),
            entityLookup: new Map(),
            tagSortBy: "name",
            vaultFiles: [],
            vaultFolders: [],
            vaultGeneration: 1,
        },
    };
    const controller = createBookmarksTagsController(runtime, { save: { setNotice() {} } });

    assert.equal(controller.createGroupFromInput("Team/Specs"), true);
    await flushMicrotasks();

    assert.equal(
        ops.some((op) => op.action === "remove" && op.key === "bookmarks" && op.bucket === "vault_shared"),
        true
    );
    assert.equal(
        ops.some(
            (op) => op.action === "set" && op.key === "bookmark_groups" && op.bucket === "vault_shared"
        ),
        true
    );

    runtime.state.bookmarks = { groups: [], items: [] };
    await controller.loadBookmarksFromConfig();
    assert.deepEqual(runtime.state.bookmarks.groups, ["Team", "Team/Specs"]);
    assert.equal(
        ops.some((op) => op.action === "get" && op.key === "bookmarks" && op.view === "vault_shared"),
        true
    );
    assert.equal(
        ops.some(
            (op) => op.action === "get" && op.key === "bookmark_groups" && op.view === "vault_shared"
        ),
        true
    );
});
