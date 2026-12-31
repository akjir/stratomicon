// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createContextMenu } from "../../frontend/shared/context_menu.js";
import {
    MAX_COMMANDS_PER_EXTERNAL_PLUGIN,
    STANDARD_ACTION_CONTEXTS,
    createShellActionRegistry,
    filterActionContextForExternalPlugin,
    sanitizePublicActionContext,
} from "../../frontend/shell/action_registry.js";
import { createShellCommandRegistry } from "../../frontend/shell/command_registry.js";
import {
    normalizeContextMenuTrigger,
    resolveContextMenuItemsWithRegistry,
} from "../../frontend/shell/context_menu_resolver.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import { registerAppDocsContextActions } from "../../plugins/core/app-docs/ui/context_menu_actions.js";
import { resolveContextMenuDescriptor, resolveContextMenuItems } from "../../plugins/core/app-docs/ui/context_menu_items.js";
import { activate as activateAppGraph } from "../../plugins/core/app-graph/ui/app-graph.js";
import { createMockDocument, createMockGlobalObject, waitForCondition } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

test("action registry isolates global commands from context actions and enforces validation and caps", () => {
    const errors = [];
    const registry = createShellActionRegistry({
        onCommandError: (actionId, error) => errors.push({ actionId, message: String(error) }),
    });

    assert.equal(STANDARD_ACTION_CONTEXTS.includes("global"), true);
    assert.equal(STANDARD_ACTION_CONTEXTS.includes("nom-entity"), true);
    assert.equal(STANDARD_ACTION_CONTEXTS.includes("nom-block"), true);
    assert.equal(STANDARD_ACTION_CONTEXTS.includes("workspace-pill"), true);

    assert.throws(
        () => registry.registerAction(null, { id: "bad", run() {}, title: "Bad" }),
        /non-empty plugin ID/i
    );
    assert.throws(
        () => registry.registerAction("ext-a", { contexts: ["other-plugin:secret"], id: "spoof", run() {}, title: "Spoof" }),
        /context/i
    );
    assert.throws(
        () => registry.registerAction("ext-a", { id: "__proto__", run() {}, title: "Proto" }),
        /invalid/i
    );

    const disposeBuiltIn = registry.registerAction(
        null,
        {
            category: "Layout",
            icon: "balance",
            id: "shell:balance-test",
            run() {},
            shortLabel: "Balance",
            title: "Balance splits",
        },
        { isBuiltIn: true }
    );
    const disposeContextOnly = registry.registerAction(
        "app-docs",
        {
            category: "Documents",
            contexts: ["nom-entity"],
            danger: true,
            icon: "trash",
            id: "app-docs:entity-delete",
            menuGroup: "danger",
            menuOrder: 10,
            run() {},
            shortLabel: "Delete",
            title: "Delete document",
        },
        { isCore: true }
    );

    // Global Command Palette only sees "global" actions.
    const paletteIds = registry.getCommands().map((entry) => entry.id);
    assert.deepEqual(paletteIds, ["shell:balance-test"]);

    // Full action catalog sees both global and contextual actions with filter support.
    const allIds = registry.listAllActions().map((entry) => entry.id);
    assert.deepEqual(allIds, ["app-docs:entity-delete", "shell:balance-test"]);
    const entityOnly = registry.listAllActions({ context: "nom-entity" });
    assert.equal(entityOnly.length, 1);
    assert.equal(entityOnly[0].id, "app-docs:entity-delete");
    assert.equal(entityOnly[0].shortLabel, "Delete");
    assert.equal(entityOnly[0].danger, true);

    // External plugins share the 32-action cap across registerCommand and registerAction and auto-prefix.
    for (let index = 0; index < MAX_COMMANDS_PER_EXTERNAL_PLUGIN; index += 1) {
        if (index % 2 === 0) {
            registry.registerCommand("acme-ext", {
                id: `cmd-${index}`,
                run() {},
                title: `Command ${index}`,
            });
        } else {
            registry.registerAction("acme-ext", {
                contexts: ["nom-entity", "acme-ext:custom"],
                id: `act-${index}`,
                run() {},
                title: `Action ${index}`,
            });
        }
    }
    assert.throws(
        () =>
            registry.registerAction("acme-ext", {
                contexts: ["nom-entity"],
                id: "overflow",
                run() {},
                title: "Overflow",
            }),
        /maximum/i
    );
    assert.equal(registry.unregisterPluginCommands("acme-ext"), MAX_COMMANDS_PER_EXTERNAL_PLUGIN);

    // Backward-compatible alias works identically.
    const compatRegistry = createShellCommandRegistry();
    compatRegistry.registerCommand("ext-b", { id: "ping", run() {}, title: "Ping" });
    assert.equal(compatRegistry.getCommands().some((cmd) => cmd.id === "ext-b:ping"), true);

    disposeContextOnly();
    disposeBuiltIn();
    assert.equal(errors.length, 0);
});

test("action registry resolves multi-context stacks, whenContext predicates, sorting, and ownerData isolation", () => {
    const receivedByOwner = [];
    const receivedByPeerCore = [];
    const receivedByExternal = [];
    const errors = [];

    const registry = createShellActionRegistry({
        getPluginPermissions: (pluginId) =>
            pluginId === "ext-reader" ? ["file:read"] : [],
        onCommandError: (actionId) => errors.push(actionId),
    });

    registry.registerAction(
        "app-graph",
        {
            contexts: ["graph-node"],
            icon: "graph",
            id: "app-graph:node-pin",
            isChecked: (ctx) => Boolean(ctx?.data?.pinned),
            menuGroup: "edit",
            menuOrder: 10,
            resolveLabel: (ctx) => (ctx?.data?.pinned ? "Unpin position" : "Pin position"),
            run: (ctx) => {
                receivedByOwner.push({
                    entityId: ctx?.data?.entityId ?? null,
                    hasOwnerPane: Boolean(ctx?.ownerData?.paneToken === "secret-pane"),
                });
            },
            title: "Pin position",
        },
        { isCore: true }
    );

    registry.registerAction(
        "app-docs",
        {
            contexts: ["nom-entity"],
            icon: "file-text",
            id: "app-docs:peer-inspect",
            menuGroup: "navigation",
            menuOrder: 20,
            run: (ctx) => {
                receivedByPeerCore.push({
                    entityId: ctx?.data?.entityId ?? null,
                    hasOwnerData: ctx?.ownerData !== undefined,
                });
            },
            title: "Inspect in Documents",
        },
        { isCore: true }
    );

    registry.registerAction("ext-reader", {
        contexts: ["nom-entity"],
        id: "open-summary",
        menuGroup: "plugin",
        run: (ctx) => {
            receivedByExternal.push({
                entityId: ctx?.data?.entityId ?? null,
                hasOwnerData: ctx?.ownerData !== undefined,
                plugin: "ext-reader",
                windowId: ctx?.data?.windowId ?? null,
            });
        },
        title: "External summary",
        whenContext: { directive: "document" },
    });

    registry.registerAction("ext-no-read", {
        contexts: ["nom-entity"],
        id: "blind-action",
        menuGroup: "plugin",
        run: (ctx) => {
            receivedByExternal.push({
                entityId: ctx?.data?.entityId ?? null,
                hasOwnerData: ctx?.ownerData !== undefined,
                plugin: "ext-no-read",
                windowId: ctx?.data?.windowId ?? null,
            });
        },
        title: "No-read action",
    });

    registry.registerAction(
        "app-graph",
        {
            contexts: ["graph-node"],
            id: "app-graph:broken-when",
            run() {},
            title: "Broken predicate",
            when() {
                throw new Error("predicate failure");
            },
        },
        { isCore: true }
    );

    const contexts = [
        {
            data: { entityId: "Doc1234567", pinned: true, windowId: "win-graph-1" },
            kind: "graph-node",
            ownerData: { paneToken: "secret-pane" },
            ownerPluginId: "app-graph",
        },
        {
            data: {
                directive: "document",
                entityId: "Doc1234567",
                relativePath: "notes/demo.nom",
                windowId: "win-graph-1",
            },
            kind: "nom-entity",
            ownerData: { paneToken: "secret-pane" },
            ownerPluginId: "app-graph",
        },
    ];

    const resolved = registry.resolveContextActions(contexts);
    const resolvedIds = resolved.map((entry) => entry.actionId);
    assert.deepEqual(resolvedIds, [
        "app-graph:node-pin",
        "app-docs:peer-inspect",
        "ext-reader:open-summary",
        "ext-no-read:blind-action",
    ]);
    assert.equal(resolved[0].label, "Unpin position");
    assert.equal(resolved[0].checked, true);

    for (const entry of resolved) {
        entry.run();
    }

    assert.deepEqual(receivedByOwner, [{ entityId: "Doc1234567", hasOwnerPane: true }]);
    assert.deepEqual(receivedByPeerCore, [{ entityId: "Doc1234567", hasOwnerData: false }]);
    assert.deepEqual(receivedByExternal, [
        {
            entityId: "Doc1234567",
            hasOwnerData: false,
            plugin: "ext-reader",
            windowId: null,
        },
        {
            entityId: null,
            hasOwnerData: false,
            plugin: "ext-no-read",
            windowId: null,
        },
    ]);
    assert.equal(errors.length, 0);
});

test("filterActionContextForExternalPlugin strips protected fields, DOM nodes, and foreign window IDs", () => {
    const rawData = JSON.parse(
        JSON.stringify({
            directive: "document",
            entityId: "AbCdEf1234",
            folderPath: "notes",
            relativePath: "notes/secret.nom",
            selectedText: "private selection",
            windowId: "win-docs-1",
        })
    );
    Object.defineProperty(rawData, "__proto__", {
        configurable: true,
        enumerable: true,
        value: { polluted: true },
        writable: true,
    });
    rawData.nestedFn = () => "no";

    const publicCtx = sanitizePublicActionContext({
        data: rawData,
        kind: "nom-entity",
        ownerData: { secret: true },
        ownerPluginId: "app-docs",
    });

    assert.equal(publicCtx.data.nestedFn, undefined);
    assert.equal(Object.hasOwn(publicCtx.data, "__proto__"), false);
    assert.equal("ownerData" in publicCtx, false);

    // Mutated non-plain prototype data object is safely ignored.
    const mutatedProtoCtx = sanitizePublicActionContext({
        data: Object.assign(Object.create({ polluted: true }), { entityId: "ShouldSkip1" }),
        kind: "nom-entity",
    });
    assert.equal(mutatedProtoCtx.data.entityId, undefined);

    const noReadFiltered = filterActionContextForExternalPlugin(publicCtx, "ext-a", []);
    assert.equal(noReadFiltered.kind, "nom-entity");
    assert.equal(noReadFiltered.data.entityId, undefined);
    assert.equal(noReadFiltered.data.relativePath, undefined);
    assert.equal(noReadFiltered.data.folderPath, undefined);
    assert.equal(noReadFiltered.data.directive, undefined);
    assert.equal(noReadFiltered.data.selectedText, undefined);
    assert.equal(noReadFiltered.data.windowId, undefined);

    const withReadFiltered = filterActionContextForExternalPlugin(publicCtx, "ext-a", ["file:read"]);
    assert.equal(withReadFiltered.data.entityId, "AbCdEf1234");
    assert.equal(withReadFiltered.data.relativePath, "notes/secret.nom");
    assert.equal(withReadFiltered.data.selectedText, undefined);
    assert.equal(withReadFiltered.data.windowId, undefined);
});

test("context menu resolver merges cross-plugin actions, deduplicates actionIds, and context_menu sets data-action-id", () => {
    const registry = createShellActionRegistry();
    const executed = [];

    registry.registerAction(
        "app-docs",
        {
            contexts: ["nom-entity"],
            id: "app-docs:entity-open",
            menuGroup: "open",
            run: () => executed.push("registry-open"),
            title: "Open",
        },
        { isCore: true }
    );
    registry.registerAction(
        "app-graph",
        {
            contexts: ["nom-entity"],
            icon: "graph",
            id: "app-graph:open-entity-local-graph",
            menuGroup: "navigation",
            run: (ctx) => executed.push(`graph:${ctx?.data?.entityId ?? ""}`),
            shortLabel: "Local graph",
            title: "Open local graph",
        },
        { isCore: true }
    );

    const trigger = normalizeContextMenuTrigger({
        altKey: false,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        type: "contextmenu",
    });
    assert.equal(trigger.ctrlKey, true);
    assert.equal(trigger.source, "contextmenu");

    const merged = resolveContextMenuItemsWithRegistry(
        registry,
        {
            data: { entityId: "Ent9999999" },
            kind: "nom-entity",
            ownerPluginId: "app-docs",
        },
        {
            items: [
                {
                    actionId: "app-docs:entity-open",
                    label: "Open",
                    onSelect: () => executed.push("local-open"),
                },
            ],
            ownerPluginId: "app-docs",
        }
    );

    assert.equal(merged.length, 3);
    assert.equal(merged[0].actionId, "app-docs:entity-open");
    assert.equal(merged[1].type, "separator");
    assert.equal(merged[2].actionId, "app-graph:open-entity-local-graph");
    assert.equal(merged[2].shortLabel, "Local graph");

    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const menu = createContextMenu({ documentObject, globalObject });
    menu.open(40, 50, merged, "app-docs");

    const buttons = documentObject.body.querySelectorAll("button.context-menu-item");
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].dataset.actionId, "app-docs:entity-open");
    assert.equal(buttons[1].dataset.actionId, "app-graph:open-entity-local-graph");

    buttons[1].click();
    assert.deepEqual(executed, ["graph:Ent9999999"]);
    menu.dispose();
});

test("sandboxed external plugin registerAction receives permission-filtered context over plugin-bridge/1", async (t) => {
    const hostDoc = createMockDocument();
    const hostContainer = hostDoc.createElement("div");
    hostDoc.body.appendChild(hostContainer);

    const receivedContexts = [];
    const registry = createShellActionRegistry({
        getPluginPermissions: (pluginId) =>
            pluginId === "ext-actions" ? ["file:read"] : [],
    });

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-actions": {
                activate(context) {
                    const dispose = context.shell.registerAction({
                        category: "External",
                        contexts: ["nom-entity"],
                        danger: false,
                        icon: "graph",
                        id: "inspect-entity",
                        menuGroup: "plugin",
                        run(actionContext) {
                            receivedContexts.push(actionContext);
                        },
                        shortLabel: "Inspect",
                        title: "Inspect external entity",
                        whenContext: { directive: "document" },
                    });
                    return { dispose };
                },
            },
        },
        testContext: t,
    });

    const pluginDescriptor = {
        active: true,
        approvedHostPermissions: [],
        enabled: true,
        id: "ext-actions",
        name: "External actions",
        origin: "external",
        permissions: ["file:read"],
        required: false,
        riskLevel: "low",
        status: "active",
        ui: { entry: "ui/index.js", styles: null, tagName: null },
        uiSlots: [{ id: "main", region: "window", title: "Main", windowMode: "multi" }],
        version: "0.1.0",
        wasmMode: "none",
    };

    const shellApi = createShellApiForPlugin(
        {
            clipboardController: null,
            closeWindowById: async () => false,
            commandRegistry: registry,
            contextMenu: {
                close() {},
                closeForOwner() {},
                containsNode: () => false,
                dispose() {},
                isOpen: () => false,
                open() {},
            },
            copyText: async () => false,
            documentObject: hostDoc,
            emit() {},
            focusWindowById: () => false,
            getActiveEntity: () => null,
            getFocusedPluginId: () => "ext-actions",
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            isPluginSettingsTabActive: () => false,
            notify() {},
            on: () => () => {},
            openEntity: () => false,
            openExternalLink: async () => false,
            openFileHandlerWindow: () => false,
            openSystemFile: async () => false,
            openVaultFile: async () => false,
            openVaultPath: async () => null,
            overlayController: null,
            setTheme() {},
            setWindowActiveEntity: () => false,
            settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {} },
            spawnWindowByType: () => null,
            state: {
                activeEntity: null,
                activeVaultEpoch: 1,
                disposed: false,
                platformCapabilities: null,
                pluginDescriptors: new Map([["ext-actions", pluginDescriptor]]),
                theme: "dark",
                transport: null,
                vaultSnapshot: null,
            },
            toggleTheme() {},
            triggerRebuildIndex: async () => null,
            vaultController: { openQuickSwitcher() {} },
            workspaceStore: {
                getActiveWorkspace: () => ({ focusedWindowId: null }),
                getAllWindows: () => [],
                getWindow: () => null,
                getWindowType: () => null,
            },
        },
        pluginDescriptor
    );

    const mount = mountSandboxedPluginIframe(hostContainer, {
        documentObject: hostDoc,
        entrySource: "export function activate() {}",
        fetchAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: pluginDescriptor,
        scopedLog: {
            batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
            debug: async () => ({ recorded: true }),
            error: async () => ({ recorded: true }),
            event: async () => ({ recorded: true }),
            info: async () => ({ recorded: true }),
            warn: async () => ({ recorded: true }),
        },
        scopedSettings: {
            get: async () => ({}),
            remove: async () => ({}),
            set: async () => ({}),
            setBatch: async () => ({}),
        },
        scopedTransport: { call: async () => null },
        shellApi,
        slotId: "main",
        surface: "window",
        vaultEpoch: 1,
    });
    t.after(() => mount.dispose());
    await mount.ready;

    await waitForCondition(
        () => registry.listAllActions({ context: "nom-entity" }).length === 1,
        "external registerAction must register in host ActionRegistry"
    );

    const registered = registry.listAllActions({ context: "nom-entity" })[0];
    assert.equal(registered.id, "ext-actions:inspect-entity");
    assert.equal(registered.shortLabel, "Inspect");

    const executed = registry.executeAction("ext-actions:inspect-entity", {
        data: {
            directive: "document",
            entityId: "ExtDoc0001",
            relativePath: "docs/ext.nom",
            selectedText: "host-private",
            windowId: "win-app-docs-1",
        },
        kind: "nom-entity",
        ownerData: { privateHandle: "never-leak" },
        ownerPluginId: "app-docs",
    });
    assert.equal(executed, true);

    await waitForCondition(
        () => receivedContexts.length === 1,
        "sandbox command handler must receive sanitized context"
    );
    assert.equal(receivedContexts[0].kind, "nom-entity");
    assert.equal(receivedContexts[0].data.entityId, "ExtDoc0001");
    assert.equal(receivedContexts[0].data.relativePath, "docs/ext.nom");
    assert.equal(receivedContexts[0].data.selectedText, undefined);
    assert.equal(receivedContexts[0].data.windowId, undefined);
    assert.equal("ownerData" in receivedContexts[0], false);

    mount.dispose();
    await settleSandboxMessages();
    assert.equal(registry.listAllActions({ context: "nom-entity" }).length, 0);
});

test("app-graph contributes Open local graph to app-docs nom-entity context menu and cleans up on disable", async () => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const registry = createShellActionRegistry();
    const openedMenus = [];
    const spawnedWindows = [];

    const contextMenu = {
        close() {},
        closeForOwner() {},
        containsNode: () => false,
        dispose() {},
        isOpen: () => false,
        open(clientX, clientY, items, ownerPluginId) {
            openedMenus.push({ clientX, clientY, items, ownerPluginId });
        },
    };

    const makePluginDescriptor = (id) => ({
        active: true,
        approvedHostPermissions: [],
        enabled: true,
        id,
        name: id,
        origin: "core",
        permissions: ["settings:read", "settings:write", "file:read"],
        required: id === "app-docs",
        riskLevel: "none",
        status: "active",
        uiSlots: [],
        version: "0.1.0",
        wasmMode: "none",
    });

    const appDocsDescriptor = makePluginDescriptor("app-docs");
    const appGraphDescriptor = {
        ...makePluginDescriptor("app-graph"),
        uiSlots: [
            {
                capabilities: [],
                default: false,
                icon: "graph",
                id: "graph",
                minHeight: 260,
                minWidth: 360,
                order: 25,
                placement: "top",
                region: "window",
                tagName: null,
                title: "Graph",
                windowMode: "multi",
            },
        ],
    };
    const registeredWindowTypes = new Map();
    const baseContext = {
        clipboardController: null,
        closeWindowById: async () => false,
        commandRegistry: registry,
        contextMenu,
        copyText: async () => true,
        documentObject,
        emit() {},
        focusWindowById: () => false,
        getActiveEntity: () => null,
        getFocusedPluginId: () => "app-docs",
        globalObject,
        isModalOpen: () => false,
        isPluginSettingsTabActive: () => false,
        notify() {},
        on: () => () => {},
        openEntity: () => true,
        openExternalLink: async () => true,
        openFileHandlerWindow: () => false,
        openSystemFile: async () => false,
        openVaultFile: async () => true,
        openVaultPath: async () => null,
        overlayController: null,
        setTheme() {},
        setWindowActiveEntity: () => false,
        settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {} },
        spawnWindowByType: (typeId, spawnOptions) => {
            spawnedWindows.push({ spawnOptions, typeId });
            return { windowId: `win-${spawnedWindows.length}` };
        },
        state: {
            activeEntity: null,
            activeVaultEpoch: 1,
            disposed: false,
            platformCapabilities: null,
            pluginDescriptors: new Map([
                ["app-docs", appDocsDescriptor],
                ["app-graph", appGraphDescriptor],
            ]),
            theme: "dark",
            transport: null,
            vaultSnapshot: null,
        },
        toggleTheme() {},
        triggerRebuildIndex: async () => null,
        vaultController: { openQuickSwitcher() {} },
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: "win-1" }),
            getAllWindows: () => [],
            getWindow: () => null,
            getWindowType: (typeId) => registeredWindowTypes.get(typeId) ?? null,
            registerWindowType: (spec) => {
                registeredWindowTypes.set(spec.typeId, spec);
                return () => registeredWindowTypes.delete(spec.typeId);
            },
            unregisterWindowType: (typeId) => {
                registeredWindowTypes.delete(typeId);
            },
        },
    };

    const appDocsShell = createShellApiForPlugin(baseContext, appDocsDescriptor);
    const appGraphDisposers = new Set();
    const appGraphShell = createShellApiForPlugin(baseContext, appGraphDescriptor, appGraphDisposers);

    const activatedGraph = await activateAppGraph({
        config: { get: async () => ({}), setOption: async () => {} },
        documentObject,
        globalObject,
        plugin: appGraphDescriptor,
        shell: appGraphShell,
        state: { load: async () => null, markDirty() {}, registerProvider: () => () => {}, save: async () => true },
        transport: { getLinkGraph: async () => ({ edges: [], nodes: [], truncated: false }) },
        ui: {},
    });

    const entityRow = documentObject.createElement("button");
    entityRow.dataset.entityId = "EntAlpha01";
    const mockContext = {
        actions: {
            bookmarkTarget() {},
            copyInterlink() {},
            copyVaultEntry() {},
            createEmptyFile() {},
            createPlainTextFile() {},
            cutVaultEntry() {},
            deleteEntity() {},
            openEntity() {},
            openEntityInNewWindow() {},
            openFolderDrawer() {},
            pasteIntoFolder() {},
            removeBookmark() {},
            revealInExplorer() {},
            saveAsTemplate() {},
            startInlineFileRename() {},
        },
        pane: { editMode: false, paneId: "pane-1", rawMode: false },
        paneId: "pane-1",
        state: {
            bookmarks: { groups: [], items: [] },
            entityLookup: new Map([
                [
                    "EntAlpha01",
                    {
                        directive: "document",
                        entityId: "EntAlpha01",
                        relativePath: "notes/alpha.nom",
                        titlePlain: "Alpha",
                    },
                ],
            ]),
        },
    };

    // Backward-compatible resolveContextMenuItems annotates canonical actionIds.
    const legacyItems = resolveContextMenuItems(entityRow, mockContext);
    assert.equal(legacyItems[0].actionId, "app-docs:entity-open");

    // Structured descriptor carries typed nom-entity context for openContextMenu.
    const descriptor = resolveContextMenuDescriptor(entityRow, mockContext);
    assert.equal(descriptor.context.kind, "nom-entity");
    assert.equal(descriptor.context.data.entityId, "EntAlpha01");

    appDocsShell.openContextMenu({
        clientX: 120,
        clientY: 220,
        context: descriptor.context,
        items: descriptor.items,
        trigger: { ctrlKey: false, shiftKey: false, source: "contextmenu" },
    });

    assert.equal(openedMenus.length, 1);
    const graphItem = openedMenus[0].items.find(
        (item) => item.actionId === "app-graph:open-entity-local-graph"
    );
    assert.equal(Boolean(graphItem), true, "app-graph must contribute Open local graph to nom-entity menus");
    graphItem.onSelect();
    assert.equal(spawnedWindows.length, 1);
    assert.equal(spawnedWindows[0].typeId, "app-graph:graph");
    assert.equal(spawnedWindows[0].spawnOptions.launchParams.centerEntityId, "EntAlpha01");
    assert.equal(spawnedWindows[0].spawnOptions.launchParams.mode, "local");

    // Disable app-graph -> cross-plugin action disappears cleanly.
    activatedGraph.dispose();
    for (const dispose of appGraphDisposers) {
        dispose();
    }
    registry.unregisterPluginCommands("app-graph");

    appDocsShell.openContextMenu({
        clientX: 120,
        clientY: 220,
        context: descriptor.context,
        items: descriptor.items,
    });
    assert.equal(openedMenus.length, 2);
    const afterDisableGraphItem = openedMenus[1].items.find(
        (item) => item.actionId === "app-graph:open-entity-local-graph"
    );
    assert.equal(afterDisableGraphItem, undefined);

    // Verify registerAppDocsContextActions registers reusable contextual actions in central registry.
    const docsActionDisposers = [];
    registerAppDocsContextActions(
        {
            getFocusedPane: () => ({ paneId: "pane-1" }),
            shell: appDocsShell,
            state: mockContext.state,
        },
        mockContext.actions,
        docsActionDisposers
    );
    const docsEntityActions = appDocsShell.listActions({ context: "nom-entity" });
    assert.equal(
        docsEntityActions.some((entry) => entry.id === "app-docs:entity-open"),
        true,
        "registerAppDocsContextActions must register app-docs:entity-open in ActionRegistry"
    );
    for (const dispose of docsActionDisposers) {
        dispose();
    }
});

test("regression: app-graph node menu avoids duplicating app-docs entity actions while preserving external contributions", () => {
    const registry = createShellActionRegistry({
        getPluginPermissions: (pluginId) => (pluginId === "ext-notes" ? ["file:read"] : []),
    });
    const docsDisposers = [];
    const mockActions = {
        addBlock() {},
        applyInlineFormat() {},
        copyBlock() {},
        copyInterlink() {},
        copyText() {},
        createEmptyFile() {},
        cutBlock() {},
        deleteEntity() {},
        deleteFolder() {},
        deleteVaultFile() {},
        filterTagInSearch() {},
        formatRawSource() {},
        moveBlock() {},
        openEntity() {},
        openEntityInNewWindow() {},
        openFolderDrawer() {},
        openQuickSwitcher() {},
        openVaultFile() {},
        openVaultFileInNewWindow() {},
        removeBlock() {},
        saveAsTemplate() {},
        saveRawEntity() {},
        setEditMode() {},
        setRawMode() {},
        startInlineBlock() {},
        startInlineFileRename() {},
        startInlineFolderRename() {},
    };
    registerAppDocsContextActions(
        {
            getFocusedPane: () => ({ paneId: "pane-1" }),
            shell: {
                registerAction: (spec) =>
                    registry.registerAction("app-docs", spec, { isCore: true }),
            },
            state: { entityLookup: new Map() },
        },
        mockActions,
        docsDisposers
    );

    registry.registerAction("ext-notes", {
        contexts: ["nom-entity"],
        id: "summarize",
        menuGroup: "plugin",
        run() {},
        title: "Summarize entity",
    });

    const graphMerged = resolveContextMenuItemsWithRegistry(
        registry,
        [
            { data: { entityId: "DocGraph01", pinned: false }, kind: "graph-node" },
            { data: { entityId: "DocGraph01", relativePath: "notes/a.nom" }, kind: "nom-entity" },
        ],
        {
            items: [{ actionId: "app-graph:node-open", label: "Open document", onSelect() {} }],
            ownerPluginId: "app-graph",
        }
    );

    const mergedIds = graphMerged.map((item) => ("actionId" in item ? item.actionId : item.type));
    assert.equal(
        mergedIds.some((id) => typeof id === "string" && id.startsWith("app-docs:")),
        false,
        "app-graph node context menu must not duplicate app-docs entity actions"
    );
    assert.equal(
        mergedIds.includes("ext-notes:summarize"),
        true,
        "app-graph node context menu must still surface external nom-entity contributions"
    );

    for (const dispose of docsDisposers) {
        dispose();
    }
});

test("regression: iframe RPC registerAction rejects invalid contexts without clobbering existing action and canonicalizes prefix", () => {
    const registry = createShellActionRegistry();
    const activeReleasers = new Set();
    const commandState = { activeCount: 0 };
    const plugin = {
        id: "ext-rpc",
        origin: "external",
        permissions: ["file:read"],
    };
    const table = buildRpcMethodTable(
        {
            plugin,
            scopedLog: {},
            scopedSettings: {},
            scopedTransport: {},
            sendEvent() {},
            sharedCommandState: commandState,
            shellApi: {
                registerAction: (spec) =>
                    registry.registerAction("ext-rpc", spec, {
                        isCore: false,
                        permissions: ["file:read"],
                    }),
                registerCommand: (spec) =>
                    registry.registerCommand("ext-rpc", spec, {
                        isCore: false,
                        permissions: ["file:read"],
                    }),
            },
        },
        activeReleasers
    );

    const registerHandler = table.get("shell.registerAction");
    const unregisterHandler = table.get("shell.unregisterAction");
    assert.equal(typeof registerHandler, "function");
    assert.equal(typeof unregisterHandler, "function");

    // 1. Register valid action under unprefixed ID.
    assert.equal(
        registerHandler({
            contexts: ["nom-entity", "ext-rpc:panel"],
            id: "quick-act",
            title: "Quick action",
        }),
        true
    );
    assert.equal(registry.listAllActions({ pluginId: "ext-rpc" }).length, 1);

    // 2. Attempting invalid replacement with foreign custom context throws invalid_params
    // without removing the valid existing registration.
    assert.throws(
        () =>
            registerHandler({
                contexts: ["other-plugin:spoof"],
                id: "quick-act",
                title: "Spoofed replacement",
            }),
        (error) => error?.code === "invalid_params"
    );
    assert.equal(registry.listAllActions({ pluginId: "ext-rpc" }).length, 1);

    // 3. Re-registering via prefixed ID replaces cleanly without double-counting cap.
    assert.equal(
        registerHandler({
            contexts: ["nom-entity"],
            id: "ext-rpc:quick-act",
            title: "Updated quick action",
        }),
        true
    );
    assert.equal(commandState.activeCount, 1);
    assert.equal(registry.listAllActions({ pluginId: "ext-rpc" })[0].title, "Updated quick action");

    // 4. Unregistering via unprefixed ID removes the canonical entry cleanly.
    assert.equal(unregisterHandler({ id: "quick-act" }), true);
    assert.equal(commandState.activeCount, 0);
    assert.equal(registry.listAllActions({ pluginId: "ext-rpc" }).length, 0);
});

test("context menu focuses root menu on open, supports Home/End keyboard navigation, and restores focus on dismiss", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const triggerButton = documentObject.createElement("button");
    triggerButton.textContent = "Trigger";
    documentObject.body.appendChild(triggerButton);
    triggerButton.focus();
    assert.equal(documentObject.activeElement === triggerButton, true);

    const menu = createContextMenu({ documentObject, globalObject });
    t.after(() => menu.dispose());

    menu.open(60, 80, [
        { label: "First", onSelect() {} },
        { disabled: true, label: "Disabled", onSelect() {} },
        { label: "Middle", onSelect() {} },
        { label: "Last", onSelect() {} },
    ]);

    const rootMenu = documentObject.body.querySelector(".context-menu");
    assert.ok(rootMenu !== null);
    assert.equal(rootMenu.tabIndex, -1, "root menu must have tabIndex = -1");
    assert.equal(
        documentObject.activeElement === rootMenu,
        true,
        "open() must move focus to root context menu"
    );

    const buttons = [...rootMenu.querySelectorAll("button.context-menu-item")];
    assert.equal(buttons.length, 4);

    // End jumps straight to the last enabled item.
    const endEvent = documentObject.dispatchEvent({ key: "End", type: "keydown" });
    assert.equal(endEvent.defaultPrevented, true);
    assert.equal(documentObject.activeElement === buttons[3], true, "End must focus last enabled item");
    assert.equal(buttons[3].classList.contains("context-menu-item-active"), true);

    // Home jumps straight to the first enabled item.
    const homeEvent = documentObject.dispatchEvent({ key: "Home", type: "keydown" });
    assert.equal(homeEvent.defaultPrevented, true);
    assert.equal(documentObject.activeElement === buttons[0], true, "Home must focus first enabled item");
    assert.equal(buttons[0].classList.contains("context-menu-item-active"), true);

    // Escape dismisses and restores focus cleanly to the triggering control.
    documentObject.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(menu.isOpen(), false);
    assert.equal(
        documentObject.activeElement === triggerButton,
        true,
        "dismissing context menu must restore focus to previous element"
    );
});
