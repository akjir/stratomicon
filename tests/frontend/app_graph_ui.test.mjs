// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * UI, lifecycle, active-entity sync, drawer interaction, Canvas 2D encoding, XSS, settings,
 * and shell active-entity tracking integration tests for the optional Core `app-graph` plugin.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createShellHostActions } from "../../frontend/shell/host_actions.js";
import { createStratomiconUiApi } from "../../frontend/stratomicon-ui/index.js";
import {
    APP_GRAPH_SETTINGS_SECTION_ID,
    APP_GRAPH_WINDOW_TYPE_ID,
    activate as activateAppGraph,
    disposePluginRuntime,
    trimPluginMemory,
} from "../../plugins/core/app-graph/ui/app-graph.js";
import { createMockDocument, flushMicrotasks } from "./helpers/mock_dom.mjs";

function makeFixtureGraph(centerEntityId = null, maxHops = null) {
    const allNodes = [
        {
            blockCount: 3,
            directive: "document",
            fields: [
                {
                    arguments: [{ kind: "quoted", value: "project/alpha" }],
                    kind: "field",
                    name: "tags",
                },
            ],
            hopDistance: centerEntityId === "4aLpHa0001" ? 0 : centerEntityId ? 1 : null,
            id: "4aLpHa0001",
            incomingLinkCount: 0,
            outgoingLinkCount: 2,
            relativePath: "projects/alpha/hub.nom",
            titlePlain: "Alpha <script>hub</script>",
        },
        {
            blockCount: 0,
            directive: "document",
            fields: [],
            hopDistance: centerEntityId === "4sTuB00002" ? 0 : centerEntityId ? 1 : null,
            id: "4sTuB00002",
            incomingLinkCount: 1,
            outgoingLinkCount: 0,
            relativePath: "Stub note.nom",
            titlePlain: "Stub note",
        },
        {
            blockCount: 2,
            directive: "note",
            fields: [
                {
                    arguments: [{ kind: "quoted", value: "archive" }],
                    kind: "field",
                    name: "tags",
                },
            ],
            hopDistance: centerEntityId === "4oRpH00003" ? 0 : null,
            id: "4oRpH00003",
            incomingLinkCount: 0,
            outgoingLinkCount: 0,
            relativePath: "archive/island.nom",
            titlePlain: "Orphan island",
        },
    ];
    const nodes =
        centerEntityId === "4aLpHa0001"
            ? allNodes.filter((node) => node.id !== "4oRpH00003")
            : centerEntityId === "4oRpH00003"
              ? allNodes.filter((node) => node.id === "4oRpH00003")
              : allNodes;
    const nodeIds = new Set(nodes.map((node) => node.id));
    const allEdges = [
        {
            hasFieldRef: true,
            hasInline: false,
            sourceId: "4aLpHa0001",
            targetId: "4sTuB00002",
            weight: 1,
        },
    ];
    const edges = allEdges.filter(
        (edge) => nodeIds.has(edge.sourceId) && nodeIds.has(edge.targetId)
    );
    return {
        centerEntityId,
        edges,
        indexStatus: "current",
        maxHops,
        nodes,
        totalEdgeCount: edges.length,
        totalEntityCount: nodes.length,
        truncated: false,
        unresolvedLinkCount: 0,
    };
}

function createRecordingCanvas2dContext() {
    const calls = [];
    return {
        calls,
        context2d: {
            arc(...args) {
                calls.push(["arc", ...args]);
            },
            beginPath() {
                calls.push(["beginPath"]);
            },
            clearRect(...args) {
                calls.push(["clearRect", ...args]);
            },
            closePath() {
                calls.push(["closePath"]);
            },
            fill() {
                calls.push(["fill"]);
            },
            fillRect(...args) {
                calls.push(["fillRect", ...args]);
            },
            fillStyle: "",
            fillText(...args) {
                calls.push(["fillText", ...args]);
            },
            font: "",
            globalAlpha: 1,
            lineTo(...args) {
                calls.push(["lineTo", ...args]);
            },
            lineWidth: 1,
            measureText(text) {
                return { width: String(text).length * 6 };
            },
            moveTo(...args) {
                calls.push(["moveTo", ...args]);
            },
            restore() {
                calls.push(["restore"]);
            },
            save() {
                calls.push(["save"]);
            },
            setLineDash(segments) {
                calls.push(["setLineDash", [...segments]]);
            },
            setTransform(...args) {
                calls.push(["setTransform", ...args]);
            },
            stroke() {
                calls.push(["stroke"]);
            },
            strokeStyle: "",
            textAlign: "left",
            textBaseline: "alphabetic",
        },
    };
}

function createFakeGraphHarness(options = {}) {
    const documentObject = createMockDocument();
    const recording2d = createRecordingCanvas2dContext();
    const originalCreateElement = documentObject.createElement.bind(documentObject);
    documentObject.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "canvas") {
            element.getContext = (kind) => (kind === "2d" ? recording2d.context2d : null);
            element.getBoundingClientRect = () => ({ height: 420, left: 0, top: 0, width: 640 });
        }
        return element;
    };

    const globalObject = {
        devicePixelRatio: 1,
        document: documentObject,
        getComputedStyle: () => ({
            getPropertyValue(name) {
                const map = {
                    "--accent": "#5e9ff8",
                    "--bg": "#0f1318",
                    "--border": "#2a3442",
                    "--danger": "#f27474",
                    "--font-mono": "monospace",
                    "--font-sans": "sans-serif",
                    "--success": "#46be8a",
                    "--surface": "#161b22",
                    "--template": "#ae89fa",
                    "--text": "#e8edf4",
                    "--text-muted": "#93a1b5",
                    "--warn": "#e3aa4f",
                    "--workspace-bg": "#0f1318",
                };
                return map[name] ?? "";
            },
        }),
    };

    const eventHandlers = new Map();
    const graphRequests = [];
    const openedEntities = [];
    const spawnedWindows = [];
    const copiedTexts = [];
    const notifications = [];
    const contextMenus = [];
    const commands = new Map();
    const configStore = {
        color_by: "directive",
        default_local_hops: 1,
        default_mode: "global",
        show_arrows: false,
        show_labels: true,
        show_orphans: true,
        show_stubs: true,
    };

    let activeEntity = options.initialActiveEntity ?? null;
    let vaultOpen = true;
    let vaultEpoch = 1;
    let rebuildCount = 0;
    let stateDirtyCount = 0;
    let registeredWindowType = null;
    let registeredSettingsSection = null;
    let registeredStateProvider = null;
    let graphResponder =
        options.graphResponder ??
        (async (request) => makeFixtureGraph(request.centerEntityId ?? null, request.maxHops ?? null));

    const emit = (topic, payload) => {
        for (const handler of [...(eventHandlers.get(topic) ?? [])]) {
            handler(payload);
        }
    };

    const shell = {
        closeSettings() {},
        async copyText(text) {
            copiedTexts.push(text);
            return true;
        },
        getActiveEntity() {
            return activeEntity;
        },
        getVaultEpoch() {
            return vaultEpoch;
        },
        getVaultSnapshot() {
            return vaultOpen ? { vaultName: "Demo", vaultPath: "/vault" } : null;
        },
        notify(message, tone = "info") {
            notifications.push({ message, tone });
        },
        on(topic, handler) {
            if (!eventHandlers.has(topic)) {
                eventHandlers.set(topic, new Set());
            }
            eventHandlers.get(topic).add(handler);
            return () => eventHandlers.get(topic)?.delete(handler);
        },
        openEntity(entityId, blockId = null, openOptions = {}) {
            openedEntities.push({ blockId, entityId, openOptions });
            return true;
        },
        async rebuildIndex() {
            rebuildCount += 1;
            return { entityCount: 3 };
        },
        registerCommand(spec) {
            commands.set(spec.id, spec);
            return () => commands.delete(spec.id);
        },
        registerSettingsSection(spec) {
            registeredSettingsSection = spec;
            return () => {
                registeredSettingsSection = null;
            };
        },
        registerWindowType(spec) {
            registeredWindowType = spec;
            return () => {
                registeredWindowType = null;
            };
        },
        showContextMenu(clientX, clientY, items) {
            contextMenus.push({ clientX, clientY, items });
        },
        spawnWindow(typeId, spawnOptions = {}) {
            spawnedWindows.push({ spawnOptions, typeId });
            return `win-${spawnedWindows.length}`;
        },
    };

    const context = {
        config: {
            async get() {
                return { ...configStore };
            },
            async setOption(key, value) {
                configStore[key] = value;
                return { ...configStore };
            },
        },
        documentObject,
        globalObject,
        log: { warn: async () => ({ recorded: true }) },
        shell,
        signal: new AbortController().signal,
        state: {
            markDirty() {
                stateDirtyCount += 1;
            },
            registerProvider(provider) {
                registeredStateProvider = provider;
                return () => {
                    registeredStateProvider = null;
                };
            },
        },
        transport: {
            async getLinkGraph(request = {}) {
                graphRequests.push(request);
                return graphResponder(request);
            },
        },
        ui: createStratomiconUiApi(),
    };

    const mountWindow = (windowId = "graph-win-1", mountOptions = {}) => {
        assert.ok(registeredWindowType, "app-graph must register app-graph:graph window type");
        const container = documentObject.createElement("div");
        const drawers = { left: new Map(), right: new Map() };
        const headerState = { badge: null, subtitle: null, title: null };
        let captureCloseHandler = null;
        const abortController = new AbortController();

        const windowShell = {
            onCaptureCloseState(handler) {
                captureCloseHandler = handler;
                return () => {
                    captureCloseHandler = null;
                };
            },
            registerDrawerView(side, spec) {
                const drawerContainer = documentObject.createElement("div");
                const unmount = spec.mount(drawerContainer);
                drawers[side].set(spec.id, { container: drawerContainer, spec, unmount });
                return () => {
                    if (typeof unmount === "function") {
                        unmount();
                    }
                    drawers[side].delete(spec.id);
                };
            },
            setHeaderBadge(text, tone = null) {
                headerState.badge = text ? { text, tone } : null;
            },
            setSubtitle(subtitle) {
                headerState.subtitle = subtitle;
            },
            setTitle(title) {
                headerState.title = title;
            },
        };

        const disposeWindow = registeredWindowType.mount({
            container,
            launchParams: mountOptions.launchParams ?? null,
            restoredState: mountOptions.restoredState ?? null,
            signal: abortController.signal,
            windowId,
            windowShell,
            workspaceId: 1,
        });

        return {
            captureCloseState: () => captureCloseHandler?.(),
            container,
            disposeWindow,
            drawers,
            headerState,
        };
    };

    return {
        commands,
        configStore,
        context,
        contextMenus,
        copiedTexts,
        documentObject,
        emit,
        getRebuildCount: () => rebuildCount,
        getRegisteredSettingsSection: () => registeredSettingsSection,
        getRegisteredStateProvider: () => registeredStateProvider,
        getRegisteredWindowType: () => registeredWindowType,
        getStateDirtyCount: () => stateDirtyCount,
        graphRequests,
        mountWindow,
        notifications,
        openedEntities,
        recording2d,
        setActiveEntity(nextEntity) {
            activeEntity = nextEntity;
            emit("shell:active-entity-changed", nextEntity);
        },
        setGraphResponder(fn) {
            graphResponder = fn;
        },
        setVaultOpen(open) {
            vaultOpen = open;
        },
        spawnedWindows,
    };
}

function findAllDescendants(root, predicate, collected = []) {
    for (const child of root.children ?? []) {
        if (predicate(child)) {
            collected.push(child);
        }
        findAllDescendants(child, predicate, collected);
    }
    return collected;
}

test("app-graph activates multi-window slot, commands, global graph rendering, stub/orphan canvas encoding, and drawers", async (t) => {
    const harness = createFakeGraphHarness();
    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const windowType = harness.getRegisteredWindowType();
    assert.ok(windowType);
    assert.equal(windowType.id, APP_GRAPH_WINDOW_TYPE_ID);
    assert.equal(windowType.windowMode, "multi");
    assert.equal(windowType.placement, "top");
    assert.equal(windowType.icon, "graph");
    assert.equal(windowType.order, 25);

    assert.ok(harness.commands.has("app-graph:open-global"));
    assert.ok(harness.commands.has("app-graph:open-local"));
    harness.commands.get("app-graph:open-local").run();
    assert.equal(harness.spawnedWindows.length, 1);
    assert.deepEqual(harness.spawnedWindows[0].spawnOptions.launchParams, {
        followFocused: true,
        mode: "local",
    });

    const mounted = harness.mountWindow("graph-win-1");
    await flushMicrotasks();

    assert.equal(harness.graphRequests.length, 1);
    assert.deepEqual(harness.graphRequests[0], {
        includeOrphans: true,
        selectFields: ["tags"],
    });
    assert.equal(mounted.headerState.title, "Link graph");
    assert.equal(mounted.headerState.subtitle, "Global");

    // Verify Canvas 2D rendered dashed strokes for stubs and field_ref edges.
    const dashCalls = harness.recording2d.calls.filter(([name]) => name === "setLineDash");
    assert.ok(
        dashCalls.some(([, segments]) => segments[0] === 4 && segments[1] === 3),
        "block_count == 0 stub nodes must render with dashed outline"
    );
    assert.ok(
        dashCalls.some(([, segments]) => segments[0] === 5 && segments[1] === 4),
        "field_ref-only edges must render with dashed line style"
    );

    // Verify XSS payload in title is stored strictly via textContent with no <script> node created.
    const inspectorRoot = mounted.drawers.right.get("inspector").container;
    const hubButtons = findAllDescendants(
        inspectorRoot,
        (element) => element.className === "app-graph-neighbor-btn"
    );
    assert.ok(hubButtons.length >= 1);
    assert.ok(
        hubButtons.some((button) => button.textContent.includes("Alpha <script>hub</script>")),
        "Inspector must render raw title safely via textContent"
    );
    assert.equal(
        findAllDescendants(inspectorRoot, (element) => element.tagName === "SCRIPT").length,
        0
    );

    // Click the stub hub in Inspector to select it and verify Stub badge & actions.
    const stubHubButton = hubButtons.find((button) => button.textContent.includes("Stub note"));
    assert.ok(stubHubButton);
    stubHubButton.dispatchEvent({ type: "click" });
    assert.ok(
        inspectorRoot.textContent.includes("Stub · 0 blocks"),
        "Inspector must display explicit Stub · 0 blocks badge for block_count == 0 nodes"
    );

    const openDocButton = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Open document"
    )[0];
    assert.ok(openDocButton);
    openDocButton.dispatchEvent({ type: "click" });
    assert.equal(harness.openedEntities.length, 1);
    assert.equal(harness.openedEntities[0].entityId, "4sTuB00002");

    const copyButton = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Copy interlink"
    )[0];
    copyButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.deepEqual(harness.copiedTexts, ["[[4sTuB00002]]"]);

    // Verify typing into the Left drawer search input preserves the exact mounted <input> element.
    const filtersRoot = mounted.drawers.left.get("filters").container;
    const searchInputBefore = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Filter graph nodes"
    )[0];
    assert.ok(searchInputBefore);
    searchInputBefore.value = "Stub";
    searchInputBefore.dispatchEvent({ type: "input" });
    const searchInputAfter = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Filter graph nodes"
    )[0];
    assert.equal(
        searchInputAfter,
        searchInputBefore,
        "Typing into Left drawer search input must preserve DOM element identity without losing focus"
    );
    searchInputBefore.value = "";
    searchInputBefore.dispatchEvent({ type: "input" });

    // Add a custom color/filter group in Left drawer and verify state capture/close roundtrip.
    const builderForm = findAllDescendants(
        filtersRoot,
        (element) => element.className === "app-graph-group-builder"
    )[0];
    const criterionSelect = findAllDescendants(
        builderForm,
        (element) => element.getAttribute?.("aria-label") === "Group criterion"
    )[0];
    criterionSelect.value = "orphan";
    criterionSelect.dispatchEvent({ type: "change" });
    builderForm.dispatchEvent({ preventDefault() {}, type: "submit" });

    const capturedClose = mounted.captureCloseState();
    assert.equal(capturedClose.colorBy, "custom");
    assert.equal(capturedClose.colorGroups.length, 1);
    assert.equal(capturedClose.colorGroups[0].kind, "orphan");

    const capturedSession = harness.getRegisteredStateProvider().capture();
    assert.ok(capturedSession.windows["graph-win-1"]);
    trimPluginMemory();
});

test("app-graph local mode syncs to shell:active-entity-changed, honors pin toggle, and handles index_degraded", async (t) => {
    const harness = createFakeGraphHarness({
        initialActiveEntity: {
            entityId: "4aLpHa0001",
            relativePath: "projects/alpha/hub.nom",
            title: "Alpha <script>hub</script>",
            windowId: "docs-1",
        },
    });
    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-local-1", {
        launchParams: { followFocused: true, localHops: 2, mode: "local" },
    });
    await flushMicrotasks();

    assert.equal(harness.graphRequests.length, 1);
    assert.deepEqual(harness.graphRequests[0], {
        centerEntityId: "4aLpHa0001",
        includeOrphans: true,
        maxHops: 2,
        selectFields: ["tags"],
    });
    assert.equal(mounted.headerState.title, "Local graph");
    assert.equal(mounted.headerState.badge?.text, "Following");

    // Changing focused document updates following local graph automatically.
    harness.setActiveEntity({
        entityId: "4oRpH00003",
        relativePath: "archive/island.nom",
        title: "Orphan island",
        windowId: "docs-1",
    });
    await flushMicrotasks();

    assert.equal(harness.graphRequests.length, 2);
    assert.equal(harness.graphRequests[1].centerEntityId, "4oRpH00003");
    assert.equal(mounted.headerState.subtitle, "Orphan island · 2 hops");

    // Pinning center stops automatic follow on subsequent active-entity changes.
    const followButton = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "BUTTON" && element.textContent === "Following focused"
    )[0];
    assert.ok(followButton);
    followButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(mounted.headerState.badge?.text, "Pinned");

    const requestsBeforeSwitch = harness.graphRequests.length;
    harness.setActiveEntity({
        entityId: "4aLpHa0001",
        relativePath: "projects/alpha/hub.nom",
        title: "Alpha",
        windowId: "docs-1",
    });
    await flushMicrotasks();
    assert.equal(
        harness.graphRequests.length,
        requestsBeforeSwitch,
        "Pinned local graph must ignore subsequent shell:active-entity-changed events"
    );

    // Unpinning back to Following focused and clearing activeEntity must show No focused document
    // instead of resurrecting the stale previously pinned center ID.
    followButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    harness.setActiveEntity(null);
    await flushMicrotasks();
    const emptyOverlay = findAllDescendants(
        mounted.container,
        (element) => element.className === "app-graph-empty-overlay"
    )[0];
    assert.equal(emptyOverlay.hidden, false);
    assert.ok(emptyOverlay.textContent.includes("No focused document"));

    // Restore active entity before testing degraded index refresh.
    harness.setActiveEntity({
        entityId: "4aLpHa0001",
        relativePath: "projects/alpha/hub.nom",
        title: "Alpha",
        windowId: "docs-1",
    });
    await flushMicrotasks();

    // Degraded index surfaces warning banner with Rebuild index button.
    harness.setGraphResponder(async () => {
        const error = new Error("Index degraded");
        error.code = "index_degraded";
        throw error;
    });
    const refreshButton = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "BUTTON" && element.textContent === "Refresh"
    )[0];
    refreshButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const banner = findAllDescendants(
        mounted.container,
        (element) => element.className === "app-graph-banner"
    )[0];
    assert.equal(banner.hidden, false);
    const rebuildButton = findAllDescendants(
        banner,
        (element) => element.tagName === "BUTTON" && element.textContent === "Rebuild index"
    )[0];
    assert.ok(rebuildButton);
    harness.setGraphResponder(async (request) =>
        makeFixtureGraph(request.centerEntityId ?? null, request.maxHops ?? null)
    );
    rebuildButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(harness.getRebuildCount(), 1);
    assert.equal(banner.hidden, true);
});

test("Settings -> Link graph persists device-local defaults and launches Link graph window", async (t) => {
    const harness = createFakeGraphHarness();
    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const settingsSection = harness.getRegisteredSettingsSection();
    assert.ok(settingsSection);
    assert.equal(settingsSection.id, APP_GRAPH_SETTINGS_SECTION_ID);

    const container = harness.documentObject.createElement("div");
    const unmount = settingsSection.mount(container);
    t.after(() => unmount());

    const hopsSelect = findAllDescendants(
        container,
        (element) => element.id === "settings-graph-default-hops"
    )[0];
    hopsSelect.value = "3";
    hopsSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(harness.configStore.default_local_hops, 3);

    const openButton = findAllDescendants(
        container,
        (element) => element.tagName === "BUTTON" && element.textContent === "Open Link graph"
    )[0];
    openButton.dispatchEvent({ type: "click" });
    assert.equal(harness.spawnedWindows.length, 1);
    assert.equal(harness.spawnedWindows[0].typeId, APP_GRAPH_WINDOW_TYPE_ID);
});

test("Shell host active-entity tracking stays pinned when focus moves to non-entity windows and prunes closed entity windows", () => {
    const emittedEvents = [];
    const windows = new Map([
        ["docs-1", { pluginId: "app-docs", typeId: "app-docs:document", windowId: "docs-1" }],
        ["docs-2", { pluginId: "app-docs", typeId: "app-docs:document", windowId: "docs-2" }],
        ["graph-1", { pluginId: "app-graph", typeId: "app-graph:graph", windowId: "graph-1" }],
    ]);
    let focusedWindowId = "docs-1";

    const state = {
        activeEntity: null,
        windowActiveEntities: new Map(),
    };
    const workspaceStore = {
        getActiveWorkspace: () => ({ focusedWindowId }),
        getActiveWorkspaceId: () => 1,
        getAllWindows: () => [...windows.values()],
        getWindow: (windowId) => windows.get(windowId) ?? null,
        getWorkspaceWindows: () => [...windows.values()],
    };

    const actions = createShellHostActions({
        documentObject: createMockDocument(),
        elements: {},
        emit: (topic, payload) => emittedEvents.push({ payload, topic }),
        getPluginManager: () => null,
        getSettingsController: () => null,
        getStageController: () => null,
        getVaultController: () => null,
        globalObject: {},
        notify: () => {},
        openVaultPath: async () => null,
        renderStatusLine: () => {},
        state,
        workspaceStore,
    });

    assert.equal(
        actions.setWindowActiveEntity("docs-1", {
            entityId: "4aLpHa0001",
            relativePath: "alpha.nom",
            title: "Alpha",
        }),
        true
    );
    assert.equal(actions.getActiveEntity()?.entityId, "4aLpHa0001");
    assert.equal(emittedEvents.length, 1);

    // Moving focus to a graph window (which has no active entity) keeps docs-1 active for local graph sync.
    focusedWindowId = "graph-1";
    actions.syncActiveEntityForFocusedWindow("graph-1");
    assert.equal(actions.getActiveEntity()?.entityId, "4aLpHa0001");
    assert.equal(emittedEvents.length, 1);

    // Registering a second document window and focusing it switches activeEntity immediately.
    actions.setWindowActiveEntity("docs-2", {
        entityId: "4bEtA00002",
        relativePath: "beta.nom",
        title: "Beta",
    });
    assert.equal(actions.getActiveEntity()?.entityId, "4aLpHa0001");

    focusedWindowId = "docs-2";
    actions.syncActiveEntityForFocusedWindow("docs-2");
    assert.equal(actions.getActiveEntity()?.entityId, "4bEtA00002");
    assert.equal(emittedEvents.length, 2);

    // Closing docs-2 falls back cleanly to remaining open docs-1 entity window.
    windows.delete("docs-2");
    focusedWindowId = "graph-1";
    actions.pruneClosedWindowActiveEntities();
    assert.equal(actions.getActiveEntity()?.entityId, "4aLpHa0001");
});
