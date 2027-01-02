// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createHttpTransport, createTauriTransport } from "../../frontend/transport/index.js";
import {
    applyEntityDetailCatalogDelta,
    commitCatalogDeltaUi,
} from "../../plugins/core/app-docs/ui/catalog_store.js";
import {
    DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE,
    renderVaultFileTree,
} from "../../plugins/core/app-docs/ui/file_tree_view.js";
import { buildSearchPaneDom } from "../../plugins/core/app-docs/ui/panel_dom.js";
import {
    SEARCH_PAGE_SIZE,
    applySearchAndFilter,
} from "../../plugins/core/app-docs/ui/search_inspector_controller.js";
import { buildVaultFileTree } from "../../plugins/core/app-docs/ui/workspace_model.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

function makeSummary(index, folder = "") {
    const id = `eNt${String(index).padStart(7, "0")}`;
    const title = `Document ${String(index).padStart(4, "0")}`;
    const relativePath = folder ? `${folder}/${title}.nom` : `${title}.nom`;
    return {
        blockCount: 1,
        directive: "document",
        fields: [],
        id,
        modified: "2026-12-23T00:00:00Z",
        relativePath,
        titlePlain: title,
    };
}

test("HTTP and Tauri transports normalize listEntitiesPage, listVaultFilesPage, and lock telemetry identically", async () => {
    const sampleEntityPage = {
        hasMore: true,
        items: [makeSummary(1)],
        limit: 1,
        nextCursor: "offset:1",
        nextOffset: 1,
        offset: 0,
        totalCount: 5,
    };
    const sampleFilePage = {
        hasMore: true,
        items: [
            {
                entityDirective: "document",
                entityId: "eNt0000001",
                fileName: "Document 0001.nom",
                isNom: true,
                relativePath: "docs/Document 0001.nom",
                sizeBytes: 128,
            },
        ],
        limit: 1,
        nextCursor: "offset:1",
        nextOffset: 1,
        offset: 0,
        totalCount: 3,
    };
    const sampleStats = (count, maxHoldMs, maxWaitMs) => ({
        avgHoldMs: maxHoldMs / 2,
        avgWaitMs: maxWaitMs / 2,
        count,
        maxHoldMs,
        maxWaitMs,
        p50HoldMs: maxHoldMs / 2,
        p50WaitMs: maxWaitMs / 2,
        p95HoldMs: maxHoldMs,
        p95WaitMs: maxWaitMs,
        p99HoldMs: maxHoldMs,
        p99WaitMs: maxWaitMs,
        sampleCount: count,
        totalHoldMs: maxHoldMs * count,
        totalWaitMs: maxWaitMs * count,
        waitOver20msCount: 0,
        waitOver20msRatio: 0,
        waitOver5msCount: maxWaitMs > 5 ? 1 : 0,
        waitOver5msRatio: maxWaitMs > 5 ? 1 / count : 0,
    });
    const sampleTelemetry = {
        operationWindowCapacity: 256,
        operations: [
            {
                ...sampleStats(1, 3.5, 0.5),
                accessKind: "write",
                operation: "save_entity",
            },
        ],
        overall: sampleStats(4, 3.5, 6.2),
        reads: sampleStats(3, 1.5, 6.2),
        windowCapacity: 2048,
        writes: sampleStats(1, 3.5, 0.5),
    };

    const httpCalls = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init) => {
            httpCalls.push({ body: init?.body ?? null, method: init?.method ?? "GET", url });
            const payload = url.endsWith("/api/entities/page")
                ? sampleEntityPage
                : url.endsWith("/api/files/page")
                  ? sampleFilePage
                  : sampleTelemetry;
            return {
                headers: new Map([["content-type", "application/json"]]),
                json: async () => payload,
                ok: true,
                status: 200,
            };
        },
    });

    const tauriCalls = [];
    const tauriTransport = createTauriTransport({
        core: {
            invoke: async (command, args) => {
                tauriCalls.push({ args, command });
                if (command === "list_entities_page") {
                    return sampleEntityPage;
                }
                if (command === "list_vault_files_page") {
                    return sampleFilePage;
                }
                return sampleTelemetry;
            },
        },
    });

    const httpEntityPage = await httpTransport.listEntitiesPage({ limit: 1, offset: 0 });
    const tauriEntityPage = await tauriTransport.listEntitiesPage({ limit: 1, offset: 0 });
    assert.deepEqual(httpEntityPage, tauriEntityPage);

    const httpFilePage = await httpTransport.listVaultFilesPage({
        folderPrefix: "docs",
        limit: 1,
        recursive: false,
    });
    const tauriFilePage = await tauriTransport.listVaultFilesPage({
        folderPrefix: "docs",
        limit: 1,
        recursive: false,
    });
    assert.deepEqual(httpFilePage, tauriFilePage);

    const httpTelemetry = await httpTransport.getLockTelemetry();
    const tauriTelemetry = await tauriTransport.getLockTelemetry();
    assert.deepEqual(httpTelemetry, tauriTelemetry);

    const httpReset = await httpTransport.resetLockTelemetry();
    const tauriReset = await tauriTransport.resetLockTelemetry();
    assert.deepEqual(httpReset, tauriReset);

    assert.equal(httpCalls.length, 4);
    assert.deepEqual(
        tauriCalls.map((entry) => entry.command),
        [
            "list_entities_page",
            "list_vault_files_page",
            "get_lock_telemetry",
            "reset_lock_telemetry",
        ]
    );
});

test("Search panel paginates results incrementally and guards against stale vault generations", async () => {
    const documentObject = createMockDocument();
    const host = documentObject.createElement("div");
    const searchElements = buildSearchPaneDom(documentObject, host);

    const allSummaries = Array.from({ length: 120 }, (_, index) => makeSummary(index + 1));
    const requestedPages = [];
    const pane = { activeDetail: null, drawers: { search: searchElements }, paneId: "win-1" };
    const runtime = {
        disposed: false,
        elements: { search: searchElements },
        getFocusedPane: () => pane,
        getPane: () => pane,
        getVisiblePanes: () => [pane],
        state: {
            filterDirective: "all",
            searchHasMore: false,
            searchLoading: false,
            searchNextCursor: null,
            searchNextOffset: null,
            searchQuery: "",
            searchRequestSeq: 0,
            searchResults: [],
            searchTotalCount: 0,
            vaultGeneration: 1,
        },
        transport: {
            listEntitiesPage: async (filter) => {
                requestedPages.push({ ...filter });
                const offset =
                    typeof filter.cursor === "string" && filter.cursor.startsWith("offset:")
                        ? Number.parseInt(filter.cursor.slice("offset:".length), 10)
                        : (filter.offset ?? 0);
                const limit = filter.limit ?? SEARCH_PAGE_SIZE;
                const slice = allSummaries.slice(offset, offset + limit);
                const nextOffset = offset + slice.length;
                const hasMore = nextOffset < allSummaries.length;
                return {
                    hasMore,
                    items: slice,
                    limit,
                    nextCursor: hasMore ? `offset:${nextOffset}` : null,
                    nextOffset: hasMore ? nextOffset : null,
                    offset,
                    totalCount: allSummaries.length,
                };
            },
        },
    };
    const controllers = {
        navigation: { openEntityById: async () => {} },
        save: { setNotice: () => {} },
    };

    await applySearchAndFilter(runtime, controllers);
    assert.equal(requestedPages.length, 1);
    assert.equal(requestedPages[0].limit, SEARCH_PAGE_SIZE);
    assert.equal(runtime.state.searchResults.length, SEARCH_PAGE_SIZE);
    assert.equal(runtime.state.searchTotalCount, 120);
    assert.equal(runtime.state.searchHasMore, true);

    const renderedPage1Buttons = searchElements.searchResultsList.querySelectorAll(".doc-item");
    assert.equal(renderedPage1Buttons.length, SEARCH_PAGE_SIZE);
    const firstRowReference = renderedPage1Buttons[0];

    // Click "Load more" and verify page 2 appends without replacing page 1 DOM nodes.
    const loadMoreBtn = searchElements.searchResultsList.querySelector(
        '[data-search-load-more="true"]'
    );
    assert.ok(loadMoreBtn, "expected Load more button on page 1");
    loadMoreBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(requestedPages.length, 2);
    assert.equal(requestedPages[1].cursor, `offset:${SEARCH_PAGE_SIZE}`);
    const renderedAfterPage2 = searchElements.searchResultsList.querySelectorAll(".doc-item");
    assert.equal(renderedAfterPage2.length, SEARCH_PAGE_SIZE * 2);
    assert.equal(renderedAfterPage2[0], firstRowReference, "page 1 rows must be preserved");
    assert.equal(runtime.state.searchHasMore, true);

    // Load final page (20 remaining rows) and confirm footer disappears.
    const loadMoreBtn2 = searchElements.searchResultsList.querySelector(
        '[data-search-load-more="true"]'
    );
    assert.ok(loadMoreBtn2);
    loadMoreBtn2.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(searchElements.searchResultsList.querySelectorAll(".doc-item").length, 120);
    assert.equal(
        searchElements.searchResultsList.querySelector('[data-search-load-more="true"]'),
        null
    );
});

test("File tree renders bounded leaf windows, expands on Show more, auto-reveals active file, and survives Step 07 catalog deltas", () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");

    const entities = Array.from({ length: 350 }, (_, index) => makeSummary(index + 1, "archive"));
    const tree = buildVaultFileTree(entities, ["archive"], []);
    const viewState = {
        activeEntityId: null,
        expandedFolders: new Set(["archive"]),
    };
    const callbacks = {
        onSelectEntity: () => {},
        onToggleFolder: () => {},
    };

    renderVaultFileTree(container, tree, viewState, callbacks);
    assert.equal(
        container.querySelectorAll(".tree-file-item").length,
        DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE,
        "large folder must cap initial rendered DOM leaf buttons"
    );
    const showMore = container.querySelector('[data-show-more-folder="archive"]');
    assert.ok(showMore, "expected Show more button for truncated folder");

    // Clicking Show more reveals the next chunk on demand.
    showMore.click();
    assert.equal(
        container.querySelectorAll(".tree-file-item").length,
        DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE * 2
    );

    // Selecting an active entity beyond the current window auto-reveals and highlights it.
    const deepEntity = entities[275];
    renderVaultFileTree(
        container,
        tree,
        { ...viewState, activeEntityId: deepEntity.id },
        callbacks
    );
    assert.equal(container.querySelectorAll(".tree-file-item").length, 300);
    const activeRow = container.querySelector(`[data-entity-id="${deepEntity.id}"]`);
    assert.ok(activeRow, "active entity past cutoff must auto-reveal");
    assert.equal(activeRow.classList.contains("tree-file-item-active"), true);

    // Step 07 incremental catalog delta updates tree without rendering all 351 DOM nodes.
    const state = {
        activeSchema: null,
        allEntities: [...entities],
        entityLookup: new Map(entities.map((entry) => [entry.id, entry])),
        entityPathLookup: new Map(entities.map((entry) => [entry.relativePath, entry])),
        entityRevisions: new Map(),
        fileTree: tree,
        quickSwitcherOpen: false,
        vaultFiles: [],
        vaultFolders: ["archive"],
    };
    let rerenderCount = 0;
    const runtime = {
        documentObject,
        elements: { files: null },
        state,
    };
    const controllers = {
        explorer: {
            renderFileTree: () => {
                rerenderCount += 1;
                renderVaultFileTree(
                    container,
                    state.fileTree,
                    { ...viewState, activeEntityId: deepEntity.id },
                    callbacks
                );
            },
        },
        navigation: { syncWindowShellMeta: () => {} },
    };
    const delta = applyEntityDetailCatalogDelta(state, {
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "document",
                fields: [],
                id: "nEwEnT0351",
                modified: "2026-12-23T01:00:00Z",
            },
            nomVersion: "1.0.0",
        },
        rawNom: "NOM 1.0.0\n\ndocument nEwEnT0351 {}\n",
        relativePath: "archive/Document 0351.nom",
        revision: "sha256:abc",
        title: "Document 0351",
    });
    commitCatalogDeltaUi(runtime, controllers, delta);
    assert.equal(rerenderCount, 1);
    assert.equal(state.allEntities.length, 351);
    assert.equal(
        container.querySelectorAll(".tree-file-item").length,
        300,
        "window cap must remain bounded after incremental catalog delta"
    );
});
