// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Frontend unit and integration tests for incremental catalog delta updates, explorer DOM stability
 * during block edits/autosaves, event idempotency, and controlled resync fallback on sequence gaps,
 * SSE reconnect, and index rebuild transitions.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { subscribeHttpCoreEvents } from "../../frontend/transport/http_sse.js";
import {
    applyEntityCreatedCatalogDelta,
    applyEntityDeletedCatalogDelta,
    applyEntityDetailCatalogDelta,
    applyEntityMovedCatalogDelta,
    applyEntityUpdatedCatalogDelta,
    applyFolderDeletedCatalogDelta,
    applyFolderRenamedCatalogDelta,
    applyInvalidNomCatalogDelta,
    syncCatalogIndexes,
} from "../../plugins/core/app-docs/ui/catalog_store.js";
import {
    WELCOME_ENTITY_ID,
    computeFakeRevision,
    createAppBasePluginDescriptor,
    createDefaultActiveSchema,
    expandFileTreeFolder,
    makeBlock,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    waitForCondition,
} from "./helpers/mock_dom.mjs";
import { createSafeTestTimers } from "./helpers/shell_harness.mjs";

const EXTRA_ENTITY_ID = "7nEwEnT001";
const MOVED_ENTITY_ID = "8mOvEnT002";

function createVirtualClock() {
    let nowMs = 0;
    let nextId = 1;
    /** @type {Map<number, { callback: () => void, dueMs: number }>} */
    const entries = new Map();
    return {
        advance(deltaMs) {
            nowMs += Math.max(0, Number(deltaMs) || 0);
            while (true) {
                let earliestId = null;
                let earliestDue = Number.POSITIVE_INFINITY;
                for (const [id, entry] of entries.entries()) {
                    if (entry.dueMs <= nowMs && entry.dueMs < earliestDue) {
                        earliestDue = entry.dueMs;
                        earliestId = id;
                    }
                }
                if (earliestId === null) {
                    break;
                }
                const entry = entries.get(earliestId);
                entries.delete(earliestId);
                entry?.callback();
            }
        },
        clearTimeout(id) {
            entries.delete(id);
        },
        setTimeout(callback, delayMs = 0) {
            const id = nextId;
            nextId += 1;
            const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
            entries.set(id, { callback, dueMs: nowMs + safeDelay });
            return /** @type {any} */ (id);
        },
    };
}

function createTestGlobal(documentObject, clock = null) {
    const timers = createSafeTestTimers();
    return {
        HTMLElement: MockElement,
        addEventListener() {},
        clearInterval: timers.clearInterval,
        clearTimeout: clock ? clock.clearTimeout : timers.clearTimeout,
        customElements: documentObject.customElements,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
        setInterval: timers.setInterval,
        setTimeout: clock ? clock.setTimeout : timers.setTimeout,
    };
}

function createCountingReactiveHarness(options = {}) {
    const doc = createMockDocumentFromIndexHtml();
    const clock = options.useVirtualClock ? createVirtualClock() : null;
    const globalObject = createTestGlobal(doc, clock);
    const eventSubscribers = new Set();
    const listCounts = {
        listEntities: 0,
        listFolders: 0,
        listVaultFiles: 0,
    };

    const stemFromPath = (relativePath) => {
        const base = String(relativePath ?? "").split("/").pop() ?? "";
        return base.toLowerCase().endsWith(".nom") ? base.slice(0, -4) : base;
    };
    const buildNomRaw = (file) => {
        const blocks = (file.entity.blocks ?? [])
            .map((block) => {
                const bodyField = block.children?.find((child) => child.name === "body");
                const value = bodyField?.arguments?.[0]?.value ?? "";
                return `    ${block.directive} ${block.id} {\n        body ${JSON.stringify(value)}\n    }`;
            })
            .join("\n");
        return `NOM 1.0.0\n\n${file.entity.directive} ${file.entity.id} {\n    doc_spec 0.1.0\n${blocks}\n}\n`;
    };

    let vaultEpoch = 1;
    let eventSeq = 1;
    let nextIdCounter = 1;
    let vaultFolders = ["notes"];
    const nonNomFiles = new Map([
        [
            "notes/readme.txt",
            {
                entityDirective: null,
                entityId: null,
                fileName: "readme.txt",
                isNom: false,
                relativePath: "notes/readme.txt",
                sizeBytes: 12,
            },
        ],
    ]);

    const makeEntityRecord = (entityId, relativePath, bodyText, directive = "document") => {
        const file = {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "tXt1", [
                        { arguments: [{ kind: "quoted", value: bodyText }], name: "body" },
                    ]),
                ],
                directive,
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: entityId,
                modified: "2026-12-23T00:00:00Z",
            },
            nomVersion: "1.0.0",
        };
        const rawNom = buildNomRaw(file);
        return {
            backlinks: [],
            file,
            outgoingLinks: [],
            rawNom,
            relativePath,
            revision: computeFakeRevision(rawNom),
            rulesetErrors: [],
            stats: {
                blockCount: 1,
                brokenLinkCount: 0,
                entityCount: 1,
                entityCountsByDirective: { [directive]: 1 },
                linkCount: 0,
            },
            title: stemFromPath(relativePath),
            validation: {
                diagnostics: [],
                entityStatus: { kind: "matched", ruleId: "dOc1", rulesetId: "dOcRulE001" },
                hasErrors: false,
                isConformant: true,
                truncated: false,
            },
        };
    };

    const entitiesById = new Map([
        [WELCOME_ENTITY_ID, makeEntityRecord(WELCOME_ENTITY_ID, "Welcome.nom", "Initial body")],
    ]);

    const computeStats = () => {
        const counts = {};
        let blockCount = 0;
        for (const detail of entitiesById.values()) {
            const directive = detail.file.entity.directive;
            counts[directive] = (counts[directive] ?? 0) + 1;
            blockCount += detail.file.entity.blocks.length;
        }
        return {
            blockCount,
            brokenLinkCount: 0,
            entityCount: entitiesById.size,
            entityCountsByDirective: counts,
            linkCount: 0,
        };
    };

    const buildSummaries = () =>
        [...entitiesById.values()].map((detail) => ({
            blockCount: detail.file.entity.blocks.length,
            directive: detail.file.entity.directive,
            fields: structuredClone(detail.file.entity.fields),
            id: detail.file.entity.id,
            modified: detail.file.entity.modified,
            relativePath: detail.relativePath,
            titlePlain: stemFromPath(detail.relativePath),
        }));

    const buildVaultFiles = () => [
        ...[...entitiesById.values()].map((detail) => ({
            entityDirective: detail.file.entity.directive,
            entityId: detail.file.entity.id,
            fileName: detail.relativePath.split("/").pop(),
            isNom: true,
            relativePath: detail.relativePath,
            sizeBytes: detail.rawNom.length,
        })),
        ...[...nonNomFiles.values()].map((entry) => structuredClone(entry)),
    ];

    const emitCoreEvent = (event, source = "api", explicitSeq = null) => {
        if (explicitSeq !== null) {
            eventSeq = explicitSeq;
        } else {
            eventSeq += 1;
        }
        const envelope = {
            event,
            seq: eventSeq,
            source,
            vaultEpoch,
        };
        for (const handler of [...eventSubscribers]) {
            handler(envelope);
        }
        return envelope;
    };

    const transport = {
        kind: "tauri",
        async createEntity(request) {
            const entityId = `7cReAt000${nextIdCounter}`;
            nextIdCounter += 1;
            const relativePath = request.relativePath ?? `${request.title}.nom`;
            const record = makeEntityRecord(
                entityId,
                relativePath,
                "New body",
                request.directive || "document"
            );
            record.stats = computeStats();
            entitiesById.set(entityId, record);
            record.stats = computeStats();
            emitCoreEvent(
                {
                    blockCount: record.file.entity.blocks.length,
                    entityDirective: record.file.entity.directive,
                    entityId,
                    modified: record.file.entity.modified,
                    relativePath,
                    revision: record.revision,
                    title: record.title,
                    type: "entity_created",
                },
                "ui"
            );
            return structuredClone(record);
        },
        async createFolder(relativePath) {
            const normalized = String(relativePath).trim().replace(/^\/+|\/+$/g, "");
            if (!vaultFolders.includes(normalized)) {
                vaultFolders = [...vaultFolders, normalized].sort();
            }
            emitCoreEvent({ relativePath: normalized, type: "folder_created" }, "ui");
            return [...vaultFolders];
        },
        async deleteEntity(entityId) {
            const existing = entitiesById.get(entityId);
            entitiesById.delete(entityId);
            const stats = computeStats();
            if (existing) {
                emitCoreEvent(
                    {
                        entityId,
                        relativePath: existing.relativePath,
                        type: "entity_deleted",
                    },
                    "ui"
                );
            }
            return stats;
        },
        async getActiveSchema() {
            return createDefaultActiveSchema();
        },
        async getSettings() {
            const global = {
                app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
                editor: { auto_format: true, auto_indent: true, tab_width: 4 },
                global: { language: "en", theme: "dark" },
                server: {
                    allow_remote_vault_switch: false,
                    auto_start: false,
                    bind_address: "127.0.0.1:3847",
                    mcp_enabled: true,
                },
            };
            return {
                device: { global: structuredClone(global), plugins: {} },
                devicePath: "/tmp/settings.json",
                effective: { global: structuredClone(global), plugins: {} },
                vaultLocal: { global: {}, plugins: {} },
                vaultLocalPath: "/tmp/vault-local/settings.json",
                vaultShared: { global: {}, plugins: {} },
                vaultSharedPath: "/vault-incremental/.stratomicon/config.nom",
                vaultSharedWarning: null,
            };
        },
        async getEntity(entityId) {
            const detail = entitiesById.get(entityId);
            if (!detail) {
                throw new Error(`Entity ${entityId} not found`);
            }
            return structuredClone({ ...detail, stats: computeStats() });
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq,
                health: "ready",
                indexHealth: {
                    dirtyPaths: [],
                    dirtyPrefixes: [],
                    fullRebuildRequired: false,
                    lastError: null,
                    recoveryRequired: false,
                    revision: 1,
                    status: "current",
                },
                mode: "local_vault",
                vaultEpoch,
                vaultPath: "/vault-incremental",
                vaultState: "open",
            };
        },
        async getServerStatus() {
            return {
                allowRemoteVaultSwitch: false,
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: false,
                mcpUrl: null,
                mode: "embedded",
                state: "stopped",
            };
        },
        async getWindowState() {
            return {
                available: true,
                decorated: false,
                frameMode: "custom",
                maximized: false,
                platform: "linux",
            };
        },
        async listEntities() {
            listCounts.listEntities += 1;
            return buildSummaries();
        },
        async listFileHandlers() {
            return [];
        },
        async listFolders() {
            listCounts.listFolders += 1;
            return [...vaultFolders];
        },
        async listPlugins() {
            return [createAppBasePluginDescriptor()];
        },
        async listVaultFiles() {
            listCounts.listVaultFiles += 1;
            return buildVaultFiles();
        },
        async listVaults() {
            return {
                activeVaultId: "vlt-inc",
                activeVaultPath: "/vault-incremental",
                vaults: [
                    {
                        id: "vlt-inc",
                        name: "IncrementalVault",
                        parentPath: "/",
                        path: "/vault-incremental",
                    },
                ],
            };
        },
        async moveEntity(entityId, newRelativePath) {
            const existing = entitiesById.get(entityId);
            if (!existing) {
                throw new Error("Entity not found");
            }
            const oldRelativePath = existing.relativePath;
            existing.relativePath = newRelativePath;
            existing.title = stemFromPath(newRelativePath);
            existing.stats = computeStats();
            emitCoreEvent(
                {
                    entityId,
                    newRelativePath,
                    oldRelativePath,
                    title: existing.title,
                    type: "entity_moved",
                },
                "ui"
            );
            return structuredClone(existing);
        },
        async openVault(rawPath) {
            // Count initial catalog hydration once via listEntities/listFolders/listVaultFiles.
            const [entities, folders, files] = await Promise.all([
                transport.listEntities({}),
                transport.listFolders(),
                transport.listVaultFiles(),
            ]);
            return {
                entities,
                files,
                folders,
                indexHealth: {
                    dirtyPaths: [],
                    dirtyPrefixes: [],
                    fullRebuildRequired: false,
                    lastError: null,
                    recoveryRequired: false,
                    revision: 1,
                    status: "current",
                },
                stats: computeStats(),
                vaultPath: rawPath ?? "/vault-incremental",
            };
        },
        async pluginSettingsGet(request) {
            const entries = { auto_format: true, auto_indent: true, tab_width: 4 };
            const view = request?.view ?? "effective";
            if (typeof request?.key === "string" && request.key.length > 0) {
                return { entries: {}, value: entries[request.key] ?? null, view };
            }
            return { entries, value: null, view };
        },
        async pluginMoveVaultFile(_pluginId, oldRelativePath, newRelativePath) {
            const matchingEntity = [...entitiesById.values()].find(
                (entry) => entry.relativePath === oldRelativePath
            );
            if (matchingEntity) {
                const moved = await transport.moveEntity(
                    matchingEntity.file.entity.id,
                    newRelativePath
                );
                return {
                    entity: moved,
                    entityId: moved.file.entity.id,
                    fileName: newRelativePath.split("/").pop(),
                    isNom: true,
                    newRelativePath,
                    oldRelativePath,
                    sizeBytes: moved.rawNom.length,
                };
            }
            const fileEntry = nonNomFiles.get(oldRelativePath);
            if (fileEntry) {
                nonNomFiles.delete(oldRelativePath);
                const updated = {
                    ...fileEntry,
                    fileName: newRelativePath.split("/").pop(),
                    relativePath: newRelativePath,
                };
                nonNomFiles.set(newRelativePath, updated);
            }
            emitCoreEvent({ newRelativePath, oldRelativePath, type: "vault_file_moved" }, "ui");
            return {
                entity: null,
                entityId: null,
                fileName: newRelativePath.split("/").pop(),
                isNom: false,
                newRelativePath,
                oldRelativePath,
                sizeBytes: 12,
            };
        },
        async pluginRenameFolder(_pluginId, oldRelativePath, newName) {
            const parent = oldRelativePath.includes("/")
                ? oldRelativePath.slice(0, oldRelativePath.lastIndexOf("/"))
                : "";
            const newRelativePath = parent.length > 0 ? `${parent}/${newName}` : newName;
            const prefix = `${oldRelativePath}/`;
            vaultFolders = vaultFolders
                .map((folder) => {
                    if (folder === oldRelativePath) {
                        return newRelativePath;
                    }
                    if (folder.startsWith(prefix)) {
                        return `${newRelativePath}/${folder.slice(prefix.length)}`;
                    }
                    return folder;
                })
                .sort();
            let movedEntityCount = 0;
            for (const detail of entitiesById.values()) {
                if (detail.relativePath.startsWith(prefix)) {
                    detail.relativePath = `${newRelativePath}/${detail.relativePath.slice(prefix.length)}`;
                    movedEntityCount += 1;
                }
            }
            for (const [key, entry] of [...nonNomFiles.entries()]) {
                if (key.startsWith(prefix)) {
                    nonNomFiles.delete(key);
                    const nextPath = `${newRelativePath}/${key.slice(prefix.length)}`;
                    nonNomFiles.set(nextPath, {
                        ...entry,
                        fileName: nextPath.split("/").pop(),
                        relativePath: nextPath,
                    });
                }
            }
            emitCoreEvent({ newRelativePath, oldRelativePath, type: "folder_renamed" }, "ui");
            return {
                folders: [...vaultFolders],
                movedEntityCount,
                newRelativePath,
                oldRelativePath,
            };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async saveEntity(filePayload) {
            const entityId = filePayload.entity.id;
            const existing = entitiesById.get(entityId);
            if (!existing) {
                throw new Error("Entity not found");
            }
            const nextFile = structuredClone(filePayload);
            nextFile.entity.modified = `2026-12-23T00:00:0${eventSeq}Z`;
            const rawNom = buildNomRaw(nextFile);
            const revision = computeFakeRevision(rawNom);
            existing.file = nextFile;
            existing.rawNom = rawNom;
            existing.revision = revision;
            existing.stats = computeStats();
            emitCoreEvent(
                {
                    blockCount: nextFile.entity.blocks.length,
                    entityDirective: nextFile.entity.directive,
                    entityId,
                    modified: nextFile.entity.modified,
                    relativePath: existing.relativePath,
                    revision,
                    title: existing.title,
                    type: "entity_updated",
                },
                "ui"
            );
            return structuredClone(existing);
        },
        subscribeEvents(handler) {
            eventSubscribers.add(handler);
            return () => eventSubscribers.delete(handler);
        },
    };

    return {
        clock,
        doc,
        emitCoreEvent,
        entitiesById,
        getEventSeq: () => eventSeq,
        globalObject,
        listCounts,
        makeEntityRecord,
        nonNomFiles,
        setVaultFolders: (next) => {
            vaultFolders = next;
        },
        transport,
    };
}

test("5 consecutive block edits and autosaves trigger zero full catalog reloads and preserve explorer DOM nodes", async () => {
    const harness = createCountingReactiveHarness({ useVirtualClock: true });
    const app = mountApp({
        autoSaveDebounceMs: 6,
        documentObject: harness.doc,
        globalObject: harness.globalObject,
        transport: harness.transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        assert.deepEqual(
            harness.listCounts,
            { listEntities: 1, listFolders: 1, listVaultFiles: 1 },
            "initial vault open must fetch catalog exactly once"
        );

        // Capture the existing explorer row DOM node before edits.
        const initialWelcomeRow = harness.doc
            .getElementById("document-list")
            ?.querySelector(`[data-entity-id="${WELCOME_ENTITY_ID}"]`);
        assert.notEqual(initialWelcomeRow, null, "Welcome row must be rendered in file tree");

        // Switch to Edit mode and open inline block editor for block tXt1.
        harness.doc.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const textSurface = harness.doc
            .getElementById("display-blocks")
            ?.querySelector(".block-text-body");
        assert.notEqual(textSurface, null, "text block body must exist");
        textSurface.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Perform 5 consecutive text block edits with debounced autosaves (and resulting UI CoreEvents).
        for (let iteration = 1; iteration <= 5; iteration += 1) {
            const textarea = harness.doc
                .getElementById("display-blocks")
                ?.querySelector("textarea");
            assert.notEqual(textarea, null, `inline textarea must remain mounted at edit ${iteration}`);
            textarea.value = `Updated block body pass ${iteration}`;
            textarea.dispatchEvent({ type: "input" });
            harness.clock.advance(10);
            await flushMicrotasks();
            await flushMicrotasks();
            assert.equal(
                harness.entitiesById.get(WELCOME_ENTITY_ID)?.file.entity.blocks[0].children[0]
                    .arguments[0].value,
                `Updated block body pass ${iteration}`
            );
        }

        // Wait past reactive debounce window as well to ensure own entity_updated events caused no reload.
        harness.clock.advance(100);
        await flushMicrotasks();

        assert.deepEqual(
            harness.listCounts,
            { listEntities: 1, listFolders: 1, listVaultFiles: 1 },
            "5 consecutive block edits/autosaves must trigger 0 additional listEntities/listFolders/listVaultFiles calls"
        );
        assert.equal(
            harness.entitiesById.get(WELCOME_ENTITY_ID)?.file.entity.blocks[0].children[0]
                .arguments[0].value,
            "Updated block body pass 5",
            "all 5 autosaves must persist to backend"
        );

        const postEditWelcomeRow = harness.doc
            .getElementById("document-list")
            ?.querySelector(`[data-entity-id="${WELCOME_ENTITY_ID}"]`);
        assert.strictEqual(
            postEditWelcomeRow,
            initialWelcomeRow,
            "pure text block edits without title or path change must not rebuild explorer tree DOM"
        );
    } finally {
        app.dispose();
    }
});

test("incremental Create, Rename, Move, Folder Rename/Delete, and Delete update catalog and explorer with zero full reloads", async () => {
    const harness = createCountingReactiveHarness({ useVirtualClock: true });
    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: harness.doc,
        globalObject: harness.globalObject,
        transport: harness.transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        assert.deepEqual(harness.listCounts, { listEntities: 1, listFolders: 1, listVaultFiles: 1 });

        // 1. External entity_created inserts single entry & target folder incrementally.
        const createdRecord = harness.makeEntityRecord(
            EXTRA_ENTITY_ID,
            "projects/Alpha Spec.nom",
            "Spec body"
        );
        harness.entitiesById.set(EXTRA_ENTITY_ID, createdRecord);
        harness.emitCoreEvent(
            {
                blockCount: 1,
                entityDirective: "document",
                entityId: EXTRA_ENTITY_ID,
                modified: createdRecord.file.entity.modified,
                relativePath: "projects/Alpha Spec.nom",
                revision: createdRecord.revision,
                title: "Alpha Spec",
                type: "entity_created",
            },
            "mcp"
        );
        await flushMicrotasks();

        const treeEl = harness.doc.getElementById("document-list");
        expandFileTreeFolder(treeEl, "projects");
        assert.ok(
            treeEl.textContent.includes("projects") && treeEl.textContent.includes("Alpha Spec"),
            "external entity_created must appear in explorer tree immediately"
        );

        // 2. External entity_moved renames title and updates source/target folders and tab title.
        harness.emitCoreEvent(
            {
                entityId: WELCOME_ENTITY_ID,
                newRelativePath: "notes/Welcome Renamed.nom",
                oldRelativePath: "Welcome.nom",
                title: "Welcome Renamed",
                type: "entity_moved",
            },
            "api"
        );
        harness.entitiesById.get(WELCOME_ENTITY_ID).relativePath = "notes/Welcome Renamed.nom";
        harness.entitiesById.get(WELCOME_ENTITY_ID).title = "Welcome Renamed";
        harness.clock.advance(100);
        await flushMicrotasks();

        expandFileTreeFolder(treeEl, "notes");
        assert.ok(
            treeEl.textContent.includes("Welcome Renamed"),
            "renamed document must update explorer node label"
        );
        assert.equal(
            harness.doc.querySelector(".tile-window-title")?.textContent.includes("Welcome Renamed"),
            true,
            "open window header title must update on incremental rename"
        );

        // 3. External entity_moved moves EXTRA_ENTITY_ID from projects/ to archive/.
        createdRecord.relativePath = "archive/Beta Spec.nom";
        createdRecord.title = "Beta Spec";
        harness.emitCoreEvent(
            {
                entityId: EXTRA_ENTITY_ID,
                newRelativePath: "archive/Beta Spec.nom",
                oldRelativePath: "projects/Alpha Spec.nom",
                title: "Beta Spec",
                type: "entity_moved",
            },
            "mcp"
        );
        harness.clock.advance(100);
        await flushMicrotasks();
        expandFileTreeFolder(treeEl, "archive");
        assert.ok(
            treeEl.textContent.includes("archive") &&
                treeEl.textContent.includes("Beta Spec") &&
                !treeEl.textContent.includes("Alpha Spec"),
            "moved document must appear under destination folder with updated label"
        );

        // 4. Folder rename rewrites subtree paths cleanly.
        harness.emitCoreEvent(
            {
                newRelativePath: "completed",
                oldRelativePath: "archive",
                type: "folder_renamed",
            },
            "api"
        );
        await flushMicrotasks();
        assert.ok(
            treeEl.textContent.includes("completed") &&
                !treeEl.textContent.includes("archive") &&
                treeEl.querySelector(`[data-entity-id="${EXTRA_ENTITY_ID}"]`)?.getAttribute(
                    "data-relative-path"
                ) === "completed/Beta Spec.nom",
            "folder_renamed must rewrite descendant entity paths incrementally"
        );

        // 5. External entity_deleted removes entry from explorer without full reload.
        harness.entitiesById.delete(EXTRA_ENTITY_ID);
        harness.emitCoreEvent(
            {
                entityId: EXTRA_ENTITY_ID,
                relativePath: "completed/Beta Spec.nom",
                type: "entity_deleted",
            },
            "mcp"
        );
        await flushMicrotasks();
        assert.equal(
            treeEl.querySelector(`[data-entity-id="${EXTRA_ENTITY_ID}"]`),
            null,
            "deleted entity must be removed from explorer tree"
        );

        // 6. External folder_deleted removes folder from explorer without full reload.
        harness.emitCoreEvent({ relativePath: "completed", type: "folder_deleted" }, "mcp");
        await flushMicrotasks();
        assert.equal(
            treeEl.querySelector('[data-folder-path="completed"]'),
            null,
            "deleted folder must be removed from explorer tree"
        );

        harness.clock.advance(100);
        await flushMicrotasks();

        assert.deepEqual(
            harness.listCounts,
            { listEntities: 1, listFolders: 1, listVaultFiles: 1 },
            "Create, Rename, Move, Folder Rename/Delete, and Delete must trigger 0 full reloads"
        );
    } finally {
        app.dispose();
    }
});

test("controlled resync executes exactly once on sequence gap (seq 5 -> seq 8) and on index rebuilding -> current", async () => {
    const harness = createCountingReactiveHarness();
    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: harness.doc,
        globalObject: harness.globalObject,
        transport: harness.transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        assert.deepEqual(harness.listCounts, { listEntities: 1, listFolders: 1, listVaultFiles: 1 });

        // Advance sequentially to seq 5 with normal incremental events.
        for (let seq = 2; seq <= 5; seq += 1) {
            harness.emitCoreEvent(
                { relativePath: `dir-${seq}`, type: "folder_created" },
                "api",
                seq
            );
        }
        await flushMicrotasks();
        assert.deepEqual(
            harness.listCounts,
            { listEntities: 1, listFolders: 1, listVaultFiles: 1 },
            "sequential events 2..5 must not trigger any resync"
        );

        // Silently mutate backend during missed events 6 and 7, then deliver seq 8 (gap: 5 -> 8).
        const missedEntity = harness.makeEntityRecord(
            MOVED_ENTITY_ID,
            "recovered/Missed During Gap.nom",
            "Recovered body"
        );
        harness.entitiesById.set(MOVED_ENTITY_ID, missedEntity);
        harness.setVaultFolders(["notes", "recovered"]);

        harness.emitCoreEvent(
            {
                blockCount: 1,
                entityDirective: "document",
                entityId: WELCOME_ENTITY_ID,
                modified: "2026-12-23T00:05:00Z",
                relativePath: "Welcome.nom",
                revision: harness.entitiesById.get(WELCOME_ENTITY_ID).revision,
                title: "Welcome",
                type: "entity_updated",
            },
            "api",
            8
        );
        await waitForCondition(() => harness.listCounts.listVaultFiles >= 2, {
            intervalMs: 2,
            timeoutMs: 300,
        });
        await flushMicrotasks();

        assert.deepEqual(
            harness.listCounts,
            { listEntities: 2, listFolders: 2, listVaultFiles: 2 },
            "sequence gap 5 -> 8 must trigger exactly one controlled full resync"
        );
        expandFileTreeFolder(harness.doc, "recovered");
        assert.ok(
            harness.doc.getElementById("document-list").textContent.includes("Missed During Gap"),
            "resync must restore missed entities into the explorer tree"
        );

        // Transition index_health_changed: rebuilding (seq 9) -> current (seq 10) + index_rebuilt (seq 11) in one burst.
        const rebuiltEntity = harness.makeEntityRecord(
            EXTRA_ENTITY_ID,
            "rebuilt/Restored By Rebuild.nom",
            "Rebuilt body"
        );
        harness.entitiesById.set(EXTRA_ENTITY_ID, rebuiltEntity);
        harness.setVaultFolders(["notes", "recovered", "rebuilt"]);

        harness.emitCoreEvent(
            {
                health: {
                    dirtyPaths: [],
                    dirtyPrefixes: [],
                    fullRebuildRequired: false,
                    lastError: null,
                    recoveryRequired: true,
                    revision: 2,
                    status: "rebuilding",
                },
                type: "index_health_changed",
            },
            "core",
            9
        );
        harness.emitCoreEvent(
            {
                health: {
                    dirtyPaths: [],
                    dirtyPrefixes: [],
                    fullRebuildRequired: false,
                    lastError: null,
                    recoveryRequired: false,
                    revision: 3,
                    status: "current",
                },
                type: "index_health_changed",
            },
            "core",
            10
        );
        harness.emitCoreEvent(
            {
                stats: {
                    blockCount: 3,
                    brokenLinkCount: 0,
                    entityCount: 3,
                    entityCountsByDirective: { document: 3 },
                    linkCount: 0,
                },
                type: "index_rebuilt",
            },
            "core",
            11
        );
        await waitForCondition(() => harness.listCounts.listVaultFiles >= 3, {
            intervalMs: 2,
            timeoutMs: 300,
        });
        await flushMicrotasks();

        assert.deepEqual(
            harness.listCounts,
            { listEntities: 3, listFolders: 3, listVaultFiles: 3 },
            "rebuilding -> current transition coalesced with index_rebuilt must trigger exactly one resync"
        );
        expandFileTreeFolder(harness.doc, "rebuilt");
        assert.ok(
            harness.doc
                .getElementById("document-list")
                .textContent.includes("Restored By Rebuild"),
            "rebuild resync must restore rebuilt entities into the explorer tree"
        );
    } finally {
        app.dispose();
    }
});

test("SSE reconnect emits synthetic resync_required and coalesces into one controlled catalog resync", async () => {
    const encoder = new TextEncoder();
    const received = [];
    let fetchCalls = 0;

    const fakeFetch = async () => {
        fetchCalls += 1;
        let step = 0;
        return {
            body: {
                getReader() {
                    return {
                        async cancel() {},
                        async read() {
                            if (fetchCalls === 1 && step === 0) {
                                step += 1;
                                const envelope = {
                                    event: { relativePath: "inbox", type: "folder_created" },
                                    seq: 3,
                                    source: "api",
                                    vaultEpoch: 2,
                                };
                                return {
                                    done: false,
                                    value: encoder.encode(
                                        `id: 3\nevent: folder_created\ndata: ${JSON.stringify(envelope)}\n\n`
                                    ),
                                };
                            }
                            if (fetchCalls === 1) {
                                // Drop stream cleanly to trigger reconnect.
                                return { done: true, value: undefined };
                            }
                            // Second connection stays open until aborted.
                            return new Promise((resolve) => {
                                const timer = setTimeout(
                                    () => resolve({ done: true, value: undefined }),
                                    50
                                );
                                timer?.unref?.();
                            });
                        },
                    };
                },
            },
            ok: true,
        };
    };

    const unsubscribe = subscribeHttpCoreEvents({
        baseUrl: "http://127.0.0.1:3847",
        fetchFunction: /** @type {any} */ (fakeFetch),
        handler: (envelope) => {
            received.push(envelope);
        },
        options: { retryDelayMs: 2, since: 2 },
    });

    try {
        await waitForCondition(
            () =>
                fetchCalls >= 2 &&
                received.some(
                    (entry) =>
                        entry?.event?.type === "resync_required" &&
                        entry?.event?.reason === "sse_reconnected"
                ),
            { intervalMs: 2, timeoutMs: 300 }
        );
    } finally {
        unsubscribe();
    }

    assert.ok(fetchCalls >= 2, `expected SSE reconnect fetch call, got ${fetchCalls}`);
    assert.equal(received[0]?.event?.type, "folder_created");
    const reconnectEnvelope = received.find(
        (entry) =>
            entry?.event?.type === "resync_required" && entry?.event?.reason === "sse_reconnected"
    );
    assert.ok(
        reconnectEnvelope,
        "SSE reconnect must emit a synthetic resync_required (sse_reconnected) envelope"
    );
    assert.equal(reconnectEnvelope.seq, 3);
    assert.equal(reconnectEnvelope.vaultEpoch, 2);

    // Feed burst of reconnect + buffer-lagged resync_required into mounted shell and verify exactly 1 resync.
    const harness = createCountingReactiveHarness();
    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: harness.doc,
        globalObject: harness.globalObject,
        transport: harness.transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        assert.deepEqual(harness.listCounts, { listEntities: 1, listFolders: 1, listVaultFiles: 1 });

        harness.emitCoreEvent({ reason: "sse_reconnected", type: "resync_required" }, "core", 1);
        harness.emitCoreEvent({ reason: "event_buffer_lagged", type: "resync_required" }, "core", 1);
        await waitForCondition(() => harness.listCounts.listVaultFiles >= 2, {
            intervalMs: 2,
            timeoutMs: 300,
        });
        await flushMicrotasks();

        assert.deepEqual(
            harness.listCounts,
            { listEntities: 2, listFolders: 2, listVaultFiles: 2 },
            "coalesced SSE reconnect + buffer lag resync must run exactly once"
        );
    } finally {
        app.dispose();
    }
});

test("duplicate and same-revision events are idempotent and never corrupt catalog or trigger reloads", async () => {
    const harness = createCountingReactiveHarness({ useVirtualClock: true });
    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: harness.doc,
        globalObject: harness.globalObject,
        transport: harness.transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const created = harness.makeEntityRecord(
            EXTRA_ENTITY_ID,
            "notes/Idempotent.nom",
            "Same body"
        );
        harness.entitiesById.set(EXTRA_ENTITY_ID, created);
        const createPayload = {
            blockCount: 1,
            entityDirective: "document",
            entityId: EXTRA_ENTITY_ID,
            modified: created.file.entity.modified,
            relativePath: "notes/Idempotent.nom",
            revision: created.revision,
            title: "Idempotent",
            type: "entity_created",
        };
        // First delivery (seq 2), exact duplicate (seq 2), and repeated delivery with same revision (seq 3).
        harness.emitCoreEvent(createPayload, "api", 2);
        harness.emitCoreEvent(createPayload, "api", 2);
        harness.emitCoreEvent(createPayload, "api", 3);

        // Repeated entity_updated with identical revision (seq 4 and seq 5).
        const updatePayload = {
            blockCount: 1,
            entityDirective: "document",
            entityId: EXTRA_ENTITY_ID,
            modified: created.file.entity.modified,
            relativePath: "notes/Idempotent.nom",
            revision: created.revision,
            title: "Idempotent",
            type: "entity_updated",
        };
        harness.emitCoreEvent(updatePayload, "api", 4);
        harness.emitCoreEvent(updatePayload, "api", 5);
        harness.clock.advance(100);
        await flushMicrotasks();

        expandFileTreeFolder(harness.doc, "notes");
        const matches = harness.doc
            .getElementById("document-list")
            .querySelectorAll(`[data-entity-id="${EXTRA_ENTITY_ID}"]`);
        assert.equal(matches.length, 1, "repeated events must not duplicate explorer rows");
        assert.deepEqual(
            harness.listCounts,
            { listEntities: 1, listFolders: 1, listVaultFiles: 1 },
            "idempotent duplicate events must trigger zero full catalog reloads"
        );
    } finally {
        app.dispose();
    }
});

test("catalog_store pure reducer handles invalid .nom transitions, template flags, folder subtrees, and resync fallbacks", () => {
    const state = /** @type {any} */ ({
        allEntities: [
            {
                blockCount: 1,
                directive: "template",
                fields: [],
                id: "1tMpL00001",
                modified: "2026-12-23T00:00:00Z",
                relativePath: "templates/Meeting.nom",
                titlePlain: "Meeting",
            },
        ],
        entityLookup: new Map(),
        entityPathLookup: new Map(),
        entityRevisions: new Map([["1tMpL00001", "sha256:rev1"]]),
        expandedFolders: new Set(["templates"]),
        vaultFiles: [
            {
                entityDirective: "template",
                entityId: "1tMpL00001",
                fileName: "Meeting.nom",
                isNom: true,
                relativePath: "templates/Meeting.nom",
                sizeBytes: 64,
            },
        ],
        vaultFolders: ["templates"],
    });
    syncCatalogIndexes(state);

    // Pure metadata update on existing entity -> changed: true, structureChanged: false.
    const metaDelta = applyEntityUpdatedCatalogDelta(state, {
        blockCount: 2,
        entityDirective: "template",
        entityId: "1tMpL00001",
        modified: "2026-12-23T00:01:00Z",
        relativePath: "templates/Meeting.nom",
        revision: "sha256:rev2",
        title: "Meeting",
        type: "entity_updated",
    });
    assert.equal(metaDelta.changed, true);
    assert.equal(metaDelta.structureChanged, false);
    assert.equal(state.entityLookup.get("1tMpL00001")?.blockCount, 2);
    assert.equal(state.entityRevisions.get("1tMpL00001"), "sha256:rev2");

    // Duplicate same-revision update -> changed: false (idempotent no-op).
    const dupDelta = applyEntityUpdatedCatalogDelta(state, {
        blockCount: 2,
        entityDirective: "template",
        entityId: "1tMpL00001",
        modified: "2026-12-23T00:01:00Z",
        relativePath: "templates/Meeting.nom",
        revision: "sha256:rev2",
        title: "Meeting",
        type: "entity_updated",
    });
    assert.equal(dupDelta.changed, false);

    // Transition valid entity into invalid .nom -> removed from allEntities, marked ERR in vaultFiles.
    const invalidDelta = applyInvalidNomCatalogDelta(state, "templates/Meeting.nom", 70);
    assert.equal(invalidDelta.structureChanged, true);
    assert.equal(invalidDelta.templateAffected, true);
    assert.equal(state.allEntities.length, 0);
    assert.equal(state.vaultFiles.length, 1);
    assert.equal(state.vaultFiles[0].entityId, null);
    assert.equal(state.vaultFiles[0].isNom, true);

    // Repair back to valid entity via EntityDetail -> restores entity and removes invalid marker.
    const repairedDelta = applyEntityDetailCatalogDelta(state, /** @type {any} */ ({
        file: {
            deleted: [],
            entity: {
                blocks: [],
                directive: "template",
                fields: [],
                id: "1tMpL00001",
                modified: "2026-12-23T00:02:00Z",
            },
            nomVersion: "1.0.0",
        },
        rawNom: "NOM 1.0.0\n",
        relativePath: "templates/Meeting.nom",
        revision: "sha256:rev3",
        title: "Meeting",
    }));
    assert.equal(repairedDelta.structureChanged, true);
    assert.equal(repairedDelta.templateAffected, true);
    assert.equal(state.allEntities.length, 1);
    assert.equal(state.vaultFiles[0].entityId, "1tMpL00001");

    // Folder rename and folder delete subtree consistency.
    const renameFolderDelta = applyFolderRenamedCatalogDelta(state, "templates", "blueprints");
    assert.equal(renameFolderDelta.structureChanged, true);
    assert.equal(state.entityLookup.get("1tMpL00001")?.relativePath, "blueprints/Meeting.nom");
    assert.equal(state.entityPathLookup.has("blueprints/Meeting.nom"), true);
    assert.equal(state.entityPathLookup.has("templates/Meeting.nom"), false);

    const deleteFolderDelta = applyFolderDeletedCatalogDelta(state, "blueprints");
    assert.equal(deleteFolderDelta.structureChanged, true);
    assert.deepEqual(deleteFolderDelta.deletedEntityIds, ["1tMpL00001"]);
    assert.equal(state.allEntities.length, 0);
    assert.equal(state.vaultFolders.length, 0);

    // Malformed payloads request controlled resync fallback instead of silently corrupting state.
    assert.equal(applyEntityCreatedCatalogDelta(state, { type: "entity_created" }).needsResync, true);
    assert.equal(applyEntityMovedCatalogDelta(state, {}).needsResync, true);
    assert.equal(applyEntityDeletedCatalogDelta(state, "missing-id").changed, false);

    // Derived folder Set and index maps remain coherent after external array replacement and incremental deltas.
    state.allEntities = [
        {
            blockCount: 1,
            directive: "document",
            fields: [],
            id: "4eXtErN001",
            modified: "2026-12-23T00:00:00Z",
            relativePath: "alpha/One.nom",
            titlePlain: "One",
        },
    ];
    state.vaultFiles = [
        {
            entityDirective: "document",
            entityId: "4eXtErN001",
            fileName: "One.nom",
            isNom: true,
            relativePath: "alpha/One.nom",
            sizeBytes: 42,
        },
    ];
    state.vaultFolders = ["alpha"];
    syncCatalogIndexes(state);

    const extCreate = applyEntityCreatedCatalogDelta(state, {
        blockCount: 1,
        entityDirective: "document",
        entityId: "4eXtErN002",
        modified: "2026-12-23T00:05:00Z",
        relativePath: "alpha/nested/Two.nom",
        revision: "sha256:two1",
        title: "Two",
        type: "entity_created",
    });
    assert.equal(extCreate.structureChanged, true);
    assert.deepEqual(state.vaultFolders, ["alpha", "alpha/nested"]);
    assert.equal(state.allEntities.length, 2);

    // External direct replacement of vaultFolders is picked up cleanly by the cached folder Set.
    state.vaultFolders = ["alpha"];
    const nestedUpdate = applyEntityUpdatedCatalogDelta(state, {
        blockCount: 3,
        entityDirective: "document",
        entityId: "4eXtErN002",
        modified: "2026-12-23T00:06:00Z",
        relativePath: "alpha/nested/Two.nom",
        revision: "sha256:two2",
        title: "Two",
        type: "entity_updated",
    });
    assert.equal(nestedUpdate.structureChanged, true);
    assert.deepEqual(state.vaultFolders, ["alpha", "alpha/nested"]);
    assert.equal(state.entityLookup.get("4eXtErN002")?.blockCount, 3);
});

test("folder_deleted event skips redundant window title updates when no open window is inside the deleted folder", async () => {
    const harness = createCountingReactiveHarness();
    const folderPaths = [];
    for (let index = 1; index <= 6; index += 1) {
        const id = `9bUlKdE00${index}`;
        const relativePath = `disposable/Note${index}.nom`;
        const record = harness.makeEntityRecord(id, relativePath, `Body ${index}`);
        harness.entitiesById.set(id, record);
        folderPaths.push(relativePath);
    }
    harness.nonNomFiles.set("disposable/extra.txt", {
        entityDirective: null,
        entityId: null,
        fileName: "extra.txt",
        isNom: false,
        relativePath: "disposable/extra.txt",
        sizeBytes: 12,
    });
    harness.setVaultFolders(["disposable", "notes"]);

    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: harness.doc,
        globalObject: harness.globalObject,
        transport: harness.transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const titleEl = harness.doc.querySelector(".tile-window-title");
        assert.ok(titleEl, "mounted window must render .tile-window-title");
        assert.equal(harness.doc.querySelector(".app-base-tabbar"), null, "app-base must not render internal tabbar");
        const initialTitle = titleEl.textContent;
        let titleWrites = 0;
        let currentTitle = initialTitle;
        Object.defineProperty(titleEl, "textContent", {
            configurable: true,
            get: () => currentTitle,
            set: (value) => {
                titleWrites += 1;
                currentTitle = String(value);
            },
        });

        // Delete folder `disposable` containing 6 entities and 1 non-.nom file, none open in any window.
        for (let index = 1; index <= 6; index += 1) {
            harness.entitiesById.delete(`9bUlKdE00${index}`);
        }
        harness.nonNomFiles.delete("disposable/extra.txt");
        harness.setVaultFolders(["notes"]);

        harness.emitCoreEvent({ relativePath: "disposable", type: "folder_deleted" }, "mcp");
        await flushMicrotasks();

        assert.equal(
            titleWrites,
            0,
            "deleting a folder with no open windows inside it must perform zero redundant window title rewrites"
        );
        assert.equal(
            harness.doc.getElementById("document-list")?.querySelector('[data-folder-path="disposable"]'),
            null,
            "deleted folder must still be removed from file tree"
        );
    } finally {
        app.dispose();
    }
});

test("applyEntityDetailCatalogDelta sets tagsChanged false for body-only edits and true when tags change", () => {
    const state = {
        allEntities: [
            {
                blockCount: 1,
                directive: "document",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.2.0" }], name: "doc_spec" },
                    {
                        arguments: [
                            { kind: "bare", value: "work" },
                            { kind: "bare", value: "work/rust" },
                        ],
                        name: "tags",
                    },
                ],
                id: WELCOME_ENTITY_ID,
                modified: "2026-12-23T00:00:00Z",
                relativePath: "Welcome.nom",
                titlePlain: "Welcome",
            },
        ],
        entityLookup: new Map(),
        entityPathLookup: new Map(),
        entityRevisions: new Map(),
        vaultFiles: [
            {
                entityDirective: "document",
                entityId: WELCOME_ENTITY_ID,
                fileName: "Welcome.nom",
                isNom: true,
                relativePath: "Welcome.nom",
                sizeBytes: 120,
            },
        ],
        vaultFolders: [],
    };
    syncCatalogIndexes(state);

    // Body-only save with identical tags (including equivalent normalization/order).
    const bodyOnlyDelta = applyEntityDetailCatalogDelta(state, {
        file: {
            entity: {
                blocks: [makeBlock("text", "b1", []), makeBlock("text", "b2", [])],
                directive: "document",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.2.0" }], name: "doc_spec" },
                    {
                        arguments: [
                            { kind: "bare", value: "#work/rust" },
                            { kind: "bare", value: "work" },
                        ],
                        name: "tags",
                    },
                ],
                id: WELCOME_ENTITY_ID,
                modified: "2026-12-23T00:01:00Z",
            },
        },
        rawNom: "NOM 1.0.0\n",
        relativePath: "Welcome.nom",
        revision: "sha256:bodyonly",
        title: "Welcome",
    });
    assert.equal(bodyOnlyDelta.changed, true);
    assert.equal(bodyOnlyDelta.structureChanged, false);
    assert.equal(bodyOnlyDelta.tagsChanged, false);

    // Save modifying the tags field must mark tagsChanged = true.
    const tagEditDelta = applyEntityDetailCatalogDelta(state, {
        file: {
            entity: {
                blocks: [makeBlock("text", "b1", []), makeBlock("text", "b2", [])],
                directive: "document",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.2.0" }], name: "doc_spec" },
                    {
                        arguments: [
                            { kind: "bare", value: "work" },
                            { kind: "bare", value: "work/rust" },
                            { kind: "bare", value: "urgent" },
                        ],
                        name: "tags",
                    },
                ],
                id: WELCOME_ENTITY_ID,
                modified: "2026-12-23T00:02:00Z",
            },
        },
        rawNom: "NOM 1.0.0\n",
        relativePath: "Welcome.nom",
        revision: "sha256:tagedit",
        title: "Welcome",
    });
    assert.equal(tagEditDelta.changed, true);
    assert.equal(tagEditDelta.structureChanged, false);
    assert.equal(tagEditDelta.tagsChanged, true);
});
