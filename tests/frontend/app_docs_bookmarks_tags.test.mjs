// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    CORE_DESIGN_ENTITY_ID,
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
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
    expandFileTreeFolder(documentObject, "projects");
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

test("tags drawer clicks, single-tag toggles, non-tag edits, and vault-file switches preserve DOM nodes and scroll position", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({ includeRawTextFile: true });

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
                { kind: "bare", value: "work" },
                { kind: "bare", value: "work/rust/parser" },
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

    // Activate Tags drawer.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="tags"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const tagsList = documentObject.getElementById("tags-list");
    const tagsPane = documentObject.querySelector('.tile-drawer-view-pane[data-drawer-view-id="tags"]');
    const tagsScroll = tagsPane?.querySelector(".file-tree-scroll");
    assert.ok(tagsList && tagsScroll, "Tags drawer list and scroll container must exist");

    // Simulate a scrolled Tags drawer and real WebKitGTK behavior where replaceChildren clamps scrollTop to 0.
    tagsScroll.scrollTop = 240;
    let replaceChildrenCalls = 0;
    const originalReplaceChildren = tagsList.replaceChildren.bind(tagsList);
    tagsList.replaceChildren = (...nodes) => {
        replaceChildrenCalls += 1;
        tagsScroll.scrollTop = 0;
        return originalReplaceChildren(...nodes);
    };

    const workGroupBefore = tagsList.querySelector('[data-tag-group-key="work"]');
    const rustToggleBefore = tagsList.querySelector('[data-tag-key="work/rust"]');
    const coreButtonsBefore = tagsList.querySelectorAll(
        `button[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`
    );
    const welcomeButtonsBefore = tagsList.querySelectorAll(
        `button[data-entity-id="${WELCOME_ENTITY_ID}"]`
    );
    assert.equal(coreButtonsBefore.length, 2, "Core document must appear under both direct tags");
    assert.equal(welcomeButtonsBefore.length, 2, "Welcome document must appear under both direct tags");
    assert.equal(
        welcomeButtonsBefore.every((button) => button.classList.contains("tree-file-item-active")),
        true,
        "Initial active entity must be highlighted across all tag occurrences"
    );

    // 1. Clicking a document in Tags must take the O(1) active-row fast path without replaceChildren or scroll jump.
    coreButtonsBefore[1].dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(documentObject.getElementById("doc-id-badge")?.textContent, CORE_DESIGN_ENTITY_ID);
    assert.equal(
        replaceChildrenCalls,
        0,
        "Clicking a document in Tags must not tear down #tags-list via replaceChildren"
    );
    assert.equal(tagsScroll.scrollTop, 240, "Clicking a document in Tags must preserve scrollTop");
    assert.equal(
        tagsList.querySelector('[data-tag-group-key="work"]') === workGroupBefore,
        true,
        "Tag group DOM node identity must be preserved across document clicks"
    );
    assert.equal(
        coreButtonsBefore.every((button) => button.classList.contains("tree-file-item-active")),
        true,
        "Clicked document must be highlighted across every rendered tag occurrence"
    );
    assert.equal(
        welcomeButtonsBefore.every((button) => !button.classList.contains("tree-file-item-active")),
        true,
        "Previously active document must lose active highlight across every tag occurrence"
    );

    // 2. Toggling a single tag collapses/expands in place without replaceChildren or scroll jump.
    rustToggleBefore.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        replaceChildrenCalls,
        0,
        "Toggling a single tag must patch that tag node in place instead of rebuilding the whole tree"
    );
    assert.equal(tagsScroll.scrollTop, 240, "Single-tag collapse must preserve scrollTop");
    assert.equal(
        tagsList.querySelector('[data-tag-group-key="work/rust"]')?.getAttribute("aria-expanded"),
        "false"
    );
    assert.equal(
        tagsList.querySelector('[data-tag-key="work/rust"]') === rustToggleBefore,
        true,
        "Clicked tag toggle button identity must stay intact when collapsing"
    );

    rustToggleBefore.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(replaceChildrenCalls, 0, "Single-tag expand must patch in place");
    assert.equal(tagsScroll.scrollTop, 240, "Single-tag expand must preserve scrollTop");
    const coreButtonsAfterExpand = tagsList.querySelectorAll(
        `button[data-entity-id="${CORE_DESIGN_ENTITY_ID}"]`
    );
    assert.equal(coreButtonsAfterExpand.length, 2);
    assert.equal(
        coreButtonsAfterExpand.every((button) => button.classList.contains("tree-file-item-active")),
        true,
        "Re-expanded tag subtree must highlight the currently active entity"
    );

    // 3. Switching back to Tags tab after visiting Files must not rebuild unchanged Tags DOM or reset scroll.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="files"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="tags"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        replaceChildrenCalls,
        0,
        "Re-activating Tags tab with unchanged tree must not rebuild #tags-list"
    );
    assert.equal(tagsScroll.scrollTop, 240);

    // 4. Opening a non-.nom vault file must clear active selection in Tags in O(1) without jumping scroll.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="files"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();
    expandFileTreeFolder(documentObject, "scratch");
    const rawFileButton = documentObject
        .getElementById("document-list")
        ?.querySelector('[data-vault-file-path="scratch/notes.txt"]');
    assert.ok(rawFileButton, "Files drawer must list scratch/notes.txt");
    rawFileButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="tags"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();

    assert.equal(replaceChildrenCalls, 0, "Opening a non-.nom file must update Tags active highlight in O(1)");
    assert.equal(tagsScroll.scrollTop, 240);
    assert.equal(
        tagsList.querySelectorAll(".tree-file-item-active").length,
        0,
        "Opening a non-.nom file must clear stale active document highlights in Tags"
    );

    // 5. Filtering Tags and clicking a filtered document preserves DOM nodes and scrollTop in O(1).
    const tagsFilterInput = documentObject.getElementById("tags-filter-input");
    assert.ok(tagsFilterInput);
    tagsFilterInput.value = "work";
    tagsFilterInput.dispatchEvent({ type: "input" });
    await flushMicrotasks();

    const replaceCallsAfterFilter = replaceChildrenCalls;
    tagsScroll.scrollTop = 140;
    const filteredWelcomeButton = tagsList.querySelector(
        `button[data-entity-id="${WELCOME_ENTITY_ID}"]`
    );
    assert.ok(filteredWelcomeButton, "Filtered Tags tree must show matching Welcome document");
    filteredWelcomeButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(
        replaceChildrenCalls,
        replaceCallsAfterFilter,
        "Clicking a document while a Tags filter is active must reuse the cached filtered tree without replaceChildren"
    );
    assert.equal(tagsScroll.scrollTop, 140, "Filtered Tags document click must preserve scrollTop");
    assert.equal(
        tagsList.querySelector(`button[data-entity-id="${WELCOME_ENTITY_ID}"]`) ===
            filteredWelcomeButton,
        true
    );

    // 6. Body-only Raw save without tag edits skips Tags DOM rebuild; tag edit rebuilds while preserving scrollTop.
    tagsFilterInput.value = "";
    tagsFilterInput.dispatchEvent({ type: "input" });
    await flushMicrotasks();

    const modeToggleButton = documentObject.getElementById("mode-toggle-button");
    const modeRawButton = documentObject.getElementById("mode-raw-button");
    const rawEditor = documentObject.getElementById("raw-nom-editor");
    assert.ok(modeToggleButton && modeRawButton && rawEditor);
    modeToggleButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    modeRawButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const replaceCallsBeforeBodySave = replaceChildrenCalls;
    tagsScroll.scrollTop = 215;
    rawEditor.value = `${rawEditor.value}\n`;
    rawEditor.dispatchEvent({ type: "input" });
    documentObject.dispatchEvent({
        ctrlKey: true,
        key: "s",
        preventDefault() {},
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(
        replaceChildrenCalls,
        replaceCallsBeforeBodySave,
        "Saving an entity whose tags did not change must not rebuild #tags-list"
    );
    assert.equal(tagsScroll.scrollTop, 215, "Body-only save must keep Tags scrollTop untouched");

    // Now switch back to Edit mode and add a new tag via the inline tag editor: Tags tree updates AND restores scrollTop.
    modeRawButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const addTagChipButton = documentObject.querySelector(".tag-chip-add");
    assert.ok(addTagChipButton, "Edit mode must expose .tag-chip-add button");
    addTagChipButton.dispatchEvent({ stopPropagation() {}, type: "click" });
    await flushMicrotasks();
    const inlineTagInput = documentObject.querySelector(".inline-tag-input");
    const inlineTagForm = documentObject.querySelector(".inline-tag-form");
    assert.ok(inlineTagInput && inlineTagForm, "Inline tag form must mount");
    inlineTagInput.value = "newtag";
    inlineTagForm.dispatchEvent({ preventDefault() {}, type: "submit" });
    await flushMicrotasks();
    assert.ok(
        tagsList.querySelector('[data-tag-key="newtag"]'),
        "Saving a new tag must add #newtag to the Tags tree"
    );
    assert.equal(
        tagsScroll.scrollTop,
        215,
        "Rebuilding Tags after a tag edit must preserve scrollTop"
    );
});

test("bookmarks drawer document clicks and single-group toggles preserve DOM nodes and scroll position", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        documentObject,
        globalObject: makeGlobalStub(),
        transport,
    });
    t.after(() => app.dispose());
    await app.ready;

    // Bookmark Welcome into Work/Q4 and Core architecture into Work/Q4.
    const headerBookmarkBtn = documentObject.getElementById("bookmark-toggle-button");
    assert.ok(headerBookmarkBtn);
    headerBookmarkBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject.querySelector("[data-bookmark-group-input]").value = "Work/Q4";
    documentObject.querySelector(".bookmark-dialog-form").dispatchEvent({
        preventDefault() {},
        type: "submit",
    });
    await flushMicrotasks();

    expandFileTreeFolder(documentObject, "projects");
    const coreDocItem = documentObject
        .getElementById("document-list")
        .querySelectorAll(".tree-file-item")
        .find((button) => button.textContent.includes("Core architecture"));
    assert.ok(coreDocItem);
    coreDocItem.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    headerBookmarkBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    documentObject.querySelector("[data-bookmark-group-input]").value = "Work/Q4";
    documentObject.querySelector(".bookmark-dialog-form").dispatchEvent({
        preventDefault() {},
        type: "submit",
    });
    await flushMicrotasks();

    // Open Bookmarks drawer and set scrollTop.
    documentObject
        .querySelector('.tile-drawer-tab[data-drawer-view-id="bookmarks"]')
        .dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const bookmarksList = documentObject.getElementById("bookmarks-list");
    const bookmarksPane = documentObject.querySelector(
        '.tile-drawer-view-pane[data-drawer-view-id="bookmarks"]'
    );
    const bookmarksScroll = bookmarksPane?.querySelector(".file-tree-scroll");
    assert.ok(bookmarksList && bookmarksScroll);

    bookmarksScroll.scrollTop = 180;
    let replaceChildrenCalls = 0;
    const originalReplaceChildren = bookmarksList.replaceChildren.bind(bookmarksList);
    bookmarksList.replaceChildren = (...nodes) => {
        replaceChildrenCalls += 1;
        bookmarksScroll.scrollTop = 0;
        return originalReplaceChildren(...nodes);
    };

    const welcomeBookmarkBtn = bookmarksList.querySelector(
        `[data-bookmark-kind="entity"][data-bookmark-target="${WELCOME_ENTITY_ID}"]`
    );
    const coreBookmarkBtn = bookmarksList.querySelector(
        `[data-bookmark-kind="entity"][data-bookmark-target="${CORE_DESIGN_ENTITY_ID}"]`
    );
    const groupToggleBtn = bookmarksList.querySelector('[data-bookmark-group-path="Work/Q4"]');
    assert.ok(welcomeBookmarkBtn && coreBookmarkBtn && groupToggleBtn);

    // Clicking Welcome bookmark must switch active highlight in O(1) without replaceChildren or scroll jump.
    welcomeBookmarkBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(documentObject.getElementById("doc-id-badge")?.textContent, WELCOME_ENTITY_ID);
    assert.equal(replaceChildrenCalls, 0);
    assert.equal(bookmarksScroll.scrollTop, 180);
    assert.equal(welcomeBookmarkBtn.classList.contains("tree-file-item-active"), true);
    assert.equal(coreBookmarkBtn.classList.contains("tree-file-item-active"), false);

    // Toggling single bookmark group patches in place and preserves scrollTop.
    groupToggleBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(replaceChildrenCalls, 0);
    assert.equal(bookmarksScroll.scrollTop, 180);
    assert.equal(
        bookmarksList
            .querySelector('[data-bookmark-group-wrapper="Work/Q4"]')
            ?.getAttribute("aria-expanded"),
        "false"
    );
});
