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
import {
    createGraphCanvasController,
    selectVisibleLabels,
} from "../../plugins/core/app-graph/ui/graph_canvas.js";
import {
    createNodeRenderScratch,
    drawNodesAndLabels,
} from "../../plugins/core/app-graph/ui/graph_canvas_render.js";
import { createLayoutState, syncLayoutWithViewModel } from "../../plugins/core/app-graph/ui/graph_layout.js";
import { buildGraphViewModel, createDefaultWindowState } from "../../plugins/core/app-graph/ui/graph_model.js";
import { readGraphThemePalette } from "../../plugins/core/app-graph/ui/graph_theme.js";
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
            modified: "2026-12-29T12:00:00Z",
            outgoingLinkCount: 2,
            relativePath: "projects/alpha/hub.nom",
            titlePlain: "Alpha <script>hub</script>",
            validationErrorCount: 0,
            validationWarningCount: 0,
        },
        {
            blockCount: 0,
            directive: "document",
            fields: [],
            hopDistance: centerEntityId === "4sTuB00002" ? 0 : centerEntityId ? 1 : null,
            id: "4sTuB00002",
            incomingLinkCount: 1,
            modified: "2026-12-28T12:00:00Z",
            outgoingLinkCount: 0,
            relativePath: "Stub note.nom",
            titlePlain: "Stub note",
            validationErrorCount: 1,
            validationWarningCount: 0,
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
            modified: "2026-11-01T00:00:00Z",
            outgoingLinkCount: 0,
            relativePath: "archive/island.nom",
            titlePlain: "Orphan island",
            validationErrorCount: 0,
            validationWarningCount: 0,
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
        direction: centerEntityId ? "both" : null,
        edges,
        indexStatus: "current",
        maxHops,
        nodes,
        totalEdgeCount: edges.length,
        totalEntityCount: nodes.length,
        truncated: false,
        unresolvedLinkCount: 0,
        unresolvedLinks: [],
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
            quadraticCurveTo(...args) {
                calls.push(["quadraticCurveTo", ...args]);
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
                calls.push(["stroke", this.lineWidth, this.strokeStyle]);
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
        color_by: "custom",
        default_local_hops: 1,
        default_mode: "global",
        show_arrows: false,
        show_labels: true,
        show_orphans: true,
        show_stubs: true,
    };
    const vaultSharedStore = {
        ...(options.initialVaultShared ?? {}),
    };
    const settingsBatchCalls = [];
    const settingsSetCalls = [];
    const settingsRemoveCalls = [];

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
        createIcon(iconName, extraClass = "") {
            const span = documentObject.createElement("span");
            span.className = `mock-icon ${extraClass}`.trim();
            span.setAttribute("data-icon", iconName);
            return span;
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
        mountWindowSlot(slotId, mountOrOptions) {
            const spec =
                typeof mountOrOptions === "function"
                    ? { id: slotId, mount: mountOrOptions }
                    : { id: slotId, ...mountOrOptions };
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

    const logEntries = [];
    const context = {
        documentObject,
        globalObject,
        log: {
            error: async (event, fields, message) => {
                logEntries.push({ event, fields: fields ?? {}, level: "error", message: message ?? null });
                return { recorded: true };
            },
            info: async (event, fields, message) => {
                logEntries.push({ event, fields: fields ?? {}, level: "info", message: message ?? null });
                return { recorded: true };
            },
            warn: async (event, fields, message) => {
                logEntries.push({ event, fields: fields ?? {}, level: "warn", message: message ?? null });
                return { recorded: true };
            },
        },
        settings: {
            async get(key = null, readOptions = null) {
                const view = readOptions?.view ?? readOptions?.bucket ?? "effective";
                const source =
                    view === "vault_shared"
                        ? vaultOpen
                            ? vaultSharedStore
                            : {}
                        : view === "device"
                          ? configStore
                          : { ...configStore, ...(vaultOpen ? vaultSharedStore : {}) };
                if (typeof key === "string" && key.length > 0) {
                    return Object.hasOwn(source, key) ? structuredClone(source[key]) : undefined;
                }
                return structuredClone(source);
            },
            async getAll(readOptions = null) {
                return this.get(null, readOptions);
            },
            async remove(key, writeOptions = {}) {
                const bucket = writeOptions?.bucket ?? "device";
                settingsRemoveCalls.push({ bucket, key });
                const target = bucket === "vault_shared" ? vaultSharedStore : configStore;
                delete target[key];
                return {
                    bucket,
                    bucketEntries: structuredClone(target),
                    effectiveEntries: structuredClone({
                        ...configStore,
                        ...(vaultOpen ? vaultSharedStore : {}),
                    }),
                    scope: { kind: "plugin", name: "app-graph" },
                };
            },
            async set(key, value, writeOptions = {}) {
                const bucket = writeOptions?.bucket ?? "device";
                settingsSetCalls.push({ bucket, key, value: structuredClone(value) });
                const target = bucket === "vault_shared" ? vaultSharedStore : configStore;
                target[key] = structuredClone(value);
                return {
                    bucket,
                    bucketEntries: structuredClone(target),
                    effectiveEntries: structuredClone({
                        ...configStore,
                        ...(vaultOpen ? vaultSharedStore : {}),
                    }),
                    scope: { kind: "plugin", name: "app-graph" },
                };
            },
            async setBatch(entries, writeOptions = {}) {
                const bucket = writeOptions?.bucket ?? "device";
                settingsBatchCalls.push({
                    bucket,
                    entries: structuredClone(entries),
                });
                const target = bucket === "vault_shared" ? vaultSharedStore : configStore;
                for (const entry of entries ?? []) {
                    if (entry.remove === true || entry.value === undefined || entry.value === null) {
                        delete target[entry.key];
                    } else {
                        target[entry.key] = structuredClone(entry.value);
                    }
                }
                return {
                    bucket,
                    bucketEntries: structuredClone(target),
                    effectiveEntries: structuredClone({
                        ...configStore,
                        ...(vaultOpen ? vaultSharedStore : {}),
                    }),
                    scope: { kind: "plugin", name: "app-graph" },
                };
            },
        },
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
        const headerState = { actions: [], badge: null, subtitle: null, title: null };
        const openedDrawers = [];
        let captureCloseHandler = null;
        let clipboardTargetSpec = null;
        let dropTargetSpec = null;
        const abortController = new AbortController();

        const windowShell = {
            onCaptureCloseState(handler) {
                captureCloseHandler = handler;
                return () => {
                    captureCloseHandler = null;
                };
            },
            openDrawer(side, drawerId) {
                openedDrawers.push({ drawerId, side });
            },
            registerClipboardTarget(spec) {
                clipboardTargetSpec = spec;
                return () => {
                    clipboardTargetSpec = null;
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
            registerDropTarget(spec) {
                dropTargetSpec = spec;
                return () => {
                    dropTargetSpec = null;
                };
            },
            setHeaderActions(elements) {
                headerState.actions = Array.isArray(elements) ? [...elements] : [];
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
            getClipboardTarget: () => clipboardTargetSpec,
            getDropTarget: () => dropTargetSpec,
            headerState,
            openedDrawers,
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
        logEntries,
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
        settingsBatchCalls,
        settingsRemoveCalls,
        settingsSetCalls,
        spawnedWindows,
        vaultSharedStore,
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
    assert.equal(typeof windowType.mount, "function");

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
        maxNodes: 2000,
        selectFields: ["tags"],
    });
    assert.equal(mounted.headerState.title, "Graph");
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
    assert.ok(
        searchInputAfter === searchInputBefore,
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
        direction: "both",
        includeOrphans: true,
        maxHops: 2,
        maxNodes: 2000,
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

    // Degraded index surfaces warning banner with Rebuild index button via header Refresh action.
    harness.setGraphResponder(async () => {
        const error = new Error("Index degraded");
        error.code = "index_degraded";
        throw error;
    });
    const refreshButton = mounted.headerState.actions.find(
        (element) => element.getAttribute?.("aria-label") === "Reload graph from index"
    );
    assert.ok(refreshButton, "header actions must expose Refresh button");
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

test("Settings -> Graph persists device-local defaults and launches Graph window", async (t) => {
    const harness = createFakeGraphHarness();
    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const settingsSection = harness.getRegisteredSettingsSection();
    assert.ok(settingsSection);
    assert.equal(settingsSection.id, APP_GRAPH_SETTINGS_SECTION_ID);
    assert.equal(settingsSection.title, "Graph");

    const container = harness.documentObject.createElement("div");
    const unmount = settingsSection.mount(container);
    t.after(() => unmount());

    const scopeBadge = container.querySelector('[data-settings-scope-badge="device"]');
    assert.equal(scopeBadge !== null, true, "Settings -> Graph must render a device scope badge");
    assert.equal(scopeBadge.textContent, "This device");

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
        (element) => element.tagName === "BUTTON" && element.textContent === "Open Graph"
    )[0];
    assert.ok(openButton, "Settings -> Graph must render an Open Graph launcher button");
    openButton.dispatchEvent({ type: "click" });
    assert.equal(harness.spawnedWindows.length, 1);
    assert.equal(harness.spawnedWindows[0].typeId, APP_GRAPH_WINDOW_TYPE_ID);
});

test("selectVisibleLabels prevents overlapping labels while prioritizing focused and high-degree nodes", () => {
    const viewport = { height: 600, width: 800 };
    const candidates = [
        {
            alpha: 1,
            emphasis: false,
            height: 15,
            id: "low-degree",
            label: "Low degree node",
            priority: 10,
            radiusPx: 4,
            screenX: 200,
            screenY: 200,
            width: 96,
        },
        {
            alpha: 1,
            emphasis: true,
            height: 16,
            id: "focused",
            label: "Focused hub",
            priority: 1000,
            radiusPx: 8,
            screenX: 204,
            screenY: 198,
            width: 90,
        },
        {
            alpha: 0.9,
            emphasis: false,
            height: 15,
            id: "distant",
            label: "Distant node",
            priority: 20,
            radiusPx: 5,
            screenX: 520,
            screenY: 420,
            width: 84,
        },
    ];

    const selected = selectVisibleLabels(candidates, viewport);
    assert.deepEqual(
        selected.map((item) => item.id),
        ["focused", "distant"],
        "Higher-priority focused label must suppress colliding lower-priority label while keeping non-overlapping labels"
    );
});

test("app-graph cancels stale in-flight fetches on vault close, matches facet filters case-insensitively, and preserves paused physics", async (t) => {
    /** @type {Array<(value: any) => void>} */
    const resolvers = [];
    const harness = createFakeGraphHarness({
        graphResponder: () =>
            new Promise((resolve) => {
                resolvers.push(resolve);
            }),
    });
    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-race-1", {
        restoredState: {
            colorBy: "custom",
            folderFilter: "projects/alpha",
            tagFilter: "project/alpha",
        },
    });
    await flushMicrotasks();
    assert.equal(resolvers.length, 1);

    // Close vault before the first getLinkGraph response resolves; stale payload must be ignored.
    harness.setVaultOpen(false);
    harness.emit("core:vault:closed", {});
    resolvers[0](makeFixtureGraph());
    await flushMicrotasks();

    const emptyOverlay = findAllDescendants(
        mounted.container,
        (element) => element.className === "app-graph-empty-overlay"
    )[0];
    assert.equal(emptyOverlay.hidden, false);
    assert.ok(emptyOverlay.textContent.includes("No vault open"));

    // Reopen vault with case-variant tag/folder filters and verify no bogus "(0)" option appears.
    harness.setVaultOpen(true);
    harness.setGraphResponder(async () => makeFixtureGraph());
    harness.emit("core:vault:opened", {});
    await flushMicrotasks();

    const filtersRoot = mounted.drawers.left.get("filters").container;
    const tagSelect = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Filter by tag"
    )[0];
    assert.ok(tagSelect);
    const tagOptionTexts = Array.from(tagSelect.children ?? []).map((opt) => opt.textContent);
    assert.equal(
        tagOptionTexts.some((text) => text.endsWith("(0)")),
        false,
        "Case-insensitive tag filter match must not inject a duplicate (0) fallback option"
    );

    // Verify pausing physics stays paused across filter toggles.
    const pauseButton = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "BUTTON" && element.textContent === "Pause"
    )[0];
    assert.ok(pauseButton);
    pauseButton.dispatchEvent({ type: "click" });
    assert.equal(pauseButton.textContent, "Resume");

    const showOrphansToggle = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("role") === "switch"
    )[1];
    assert.ok(showOrphansToggle);
    showOrphansToggle.checked = false;
    showOrphansToggle.dispatchEvent({ type: "change" });
    assert.equal(
        pauseButton.textContent,
        "Resume",
        "Paused physics must remain paused when toggling filters"
    );
});

test("app-graph canvas handles hidden 0x0 tiles, tile-visibility, non-primary mouse buttons, pinch cleanup, tooltip caching, and Shift-drag pin sync", async (t) => {
    let resizeCallback = null;
    let stageRect = { height: 0, left: 0, top: 0, width: 0 };
    const rafCallbacks = [];
    const cancelledFrames = [];
    const harness = createFakeGraphHarness();
    harness.context.globalObject.ResizeObserver = class {
        constructor(callback) {
            resizeCallback = callback;
        }
        disconnect() {}
        observe() {}
    };
    harness.context.globalObject.requestAnimationFrame = (callback) => {
        rafCallbacks.push(callback);
        return rafCallbacks.length;
    };
    harness.context.globalObject.cancelAnimationFrame = (frameId) => {
        cancelledFrames.push(frameId);
    };
    const originalCreate = harness.documentObject.createElement.bind(harness.documentObject);
    harness.documentObject.createElement = (tagName) => {
        const element = originalCreate(tagName);
        if (String(tagName).toLowerCase() === "div") {
            element.getBoundingClientRect = () => stageRect;
        }
        return element;
    };

    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-interact-1");
    await flushMicrotasks();

    const canvas = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "CANVAS"
    )[0];
    const tooltip = findAllDescendants(
        mounted.container,
        (element) => element.className === "app-graph-tooltip"
    )[0];
    assert.ok(canvas && tooltip);

    // ResizeObserver firing while hidden (0x0) must not clobber canvas dimensions.
    const widthWhileHidden = canvas.width;
    resizeCallback?.();
    rafCallbacks.at(-1)?.(8);
    assert.equal(canvas.width, widthWhileHidden);

    // Becoming visible with real dimensions updates canvas cleanly via coalesced rAF.
    stageRect = { height: 420, left: 0, top: 0, width: 640 };
    const rafCountBeforeResize = rafCallbacks.length;
    resizeCallback?.();
    resizeCallback?.();
    assert.equal(
        rafCallbacks.length,
        rafCountBeforeResize + 1,
        "burst ResizeObserver callbacks must coalesce into a single requestAnimationFrame"
    );
    rafCallbacks.at(-1)?.(16);
    assert.equal(canvas.width, 640);
    assert.equal(canvas.height, 420);

    // Hiding tile via stratomicon:tile-visibility cancels active RAF cleanly.
    mounted.container.dispatchEvent({
        detail: { visible: false },
        type: "stratomicon:tile-visibility",
    });
    assert.ok(cancelledFrames.length >= 1, "Hiding tile must cancel scheduled animation frames");
    mounted.container.dispatchEvent({
        detail: { visible: true },
        type: "stratomicon:tile-visibility",
    });

    // Middle mouse button must not activate panning or dragging classes.
    canvas.dispatchEvent({
        button: 1,
        clientX: 10,
        clientY: 10,
        pointerId: 10,
        pointerType: "mouse",
        type: "pointerdown",
    });
    assert.equal(canvas.classList.contains("is-panning"), false);
    assert.equal(canvas.classList.contains("is-dragging"), false);

    // Two-finger touch pinch must clear drag/pan classes cleanly.
    canvas.dispatchEvent({
        button: 0,
        clientX: 10,
        clientY: 10,
        pointerId: 21,
        pointerType: "touch",
        type: "pointerdown",
    });
    assert.equal(canvas.classList.contains("is-panning"), true);
    canvas.dispatchEvent({
        button: 0,
        clientX: 80,
        clientY: 80,
        pointerId: 22,
        pointerType: "touch",
        type: "pointerdown",
    });
    assert.equal(canvas.classList.contains("is-panning"), false);
    assert.equal(canvas.classList.contains("is-dragging"), false);
    canvas.dispatchEvent({ pointerId: 21, pointerType: "touch", type: "pointerup" });
    canvas.dispatchEvent({ pointerId: 22, pointerType: "touch", type: "pointerup" });

    // Select a node via Inspector, then Shift-drag at center and verify tooltip caching + Inspector pin sync.
    const inspectorRoot = mounted.drawers.right.get("inspector").container;
    const hubButton = findAllDescendants(
        inspectorRoot,
        (element) => element.className === "app-graph-neighbor-btn"
    )[0];
    assert.ok(hubButton);
    hubButton.dispatchEvent({ type: "click" });

    // Centering places the selected node at viewport center (320, 210).
    canvas.dispatchEvent({
        clientX: 320,
        clientY: 210,
        pointerId: 30,
        pointerType: "mouse",
        type: "pointermove",
    });
    assert.equal(tooltip.hidden, false);
    const firstTitleNode = tooltip.children[0];
    canvas.dispatchEvent({
        clientX: 321,
        clientY: 211,
        pointerId: 30,
        pointerType: "mouse",
        type: "pointermove",
    });
    assert.ok(
        tooltip.children[0] === firstTitleNode,
        "Moving pointer over the same hovered node must reuse tooltip DOM without rebuilding children"
    );

    canvas.dispatchEvent({
        button: 0,
        clientX: 320,
        clientY: 210,
        pointerId: 31,
        pointerType: "mouse",
        shiftKey: true,
        type: "pointerdown",
    });
    canvas.dispatchEvent({
        clientX: 340,
        clientY: 225,
        pointerId: 31,
        pointerType: "mouse",
        shiftKey: true,
        type: "pointermove",
    });
    canvas.dispatchEvent({
        button: 0,
        clientX: 340,
        clientY: 225,
        pointerId: 31,
        pointerType: "mouse",
        shiftKey: true,
        type: "pointerup",
    });

    const unpinButton = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Unpin position"
    )[0];
    assert.ok(
        unpinButton,
        "Shift-dragging a node must immediately sync Inspector button state to Unpin position"
    );

    // Zero deltaY (horizontal scroll) must not zoom or preventDefault.
    let wheelPrevented = false;
    canvas.dispatchEvent({
        clientX: 320,
        clientY: 210,
        deltaMode: 0,
        deltaX: 40,
        deltaY: 0,
        preventDefault() {
            wheelPrevented = true;
        },
        type: "wheel",
    });
    assert.equal(wheelPrevented, false, "Pure horizontal wheel event (deltaY === 0) must not hijack zoom");

    // lostpointercapture clears active pan/drag classes cleanly.
    canvas.dispatchEvent({
        button: 0,
        clientX: 20,
        clientY: 20,
        pointerId: 40,
        pointerType: "mouse",
        type: "pointerdown",
    });
    assert.equal(canvas.classList.contains("is-panning"), true);
    canvas.dispatchEvent({ type: "lostpointercapture" });
    assert.equal(canvas.classList.contains("is-panning"), false);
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

test("app-graph hides tooltip on wheel zoom, preserves custom group builder input, avoids duplicate Truncated badge, draws curved bidirectional/weighted edges, and trims after 15s hidden", async (t) => {
    const scheduledTimers = new Map();
    let nextTimerId = 1;

    const bidirectionalGraph = {
        centerEntityId: null,
        edges: [
            {
                hasFieldRef: false,
                hasInline: true,
                sourceId: "4aLpHa0001",
                targetId: "4bEtA00002",
                weight: 6,
            },
            {
                hasFieldRef: true,
                hasInline: false,
                sourceId: "4bEtA00002",
                targetId: "4aLpHa0001",
                weight: 1,
            },
            {
                hasFieldRef: false,
                hasInline: true,
                sourceId: "4aLpHa0001",
                targetId: "4sTuB00003",
                weight: 1,
            },
        ],
        indexStatus: "current",
        maxHops: null,
        nodes: [
            {
                blockCount: 3,
                directive: "document",
                fields: [],
                hopDistance: null,
                id: "4aLpHa0001",
                incomingLinkCount: 1,
                outgoingLinkCount: 7,
                relativePath: "alpha.nom",
                titlePlain: "Alpha",
            },
            {
                blockCount: 2,
                directive: "document",
                fields: [],
                hopDistance: null,
                id: "4bEtA00002",
                incomingLinkCount: 6,
                outgoingLinkCount: 1,
                relativePath: "beta.nom",
                titlePlain: "Beta",
            },
            {
                blockCount: 0,
                directive: "document",
                fields: [],
                hopDistance: null,
                id: "4sTuB00003",
                incomingLinkCount: 1,
                outgoingLinkCount: 0,
                relativePath: "stub.nom",
                titlePlain: "Stub",
            },
        ],
        totalEdgeCount: 3,
        totalEntityCount: 500,
        truncated: true,
        unresolvedLinkCount: 0,
    };

    const harness = createFakeGraphHarness({
        graphResponder: async () => bidirectionalGraph,
    });
    harness.context.globalObject.setTimeout = (callback, delayMs) => {
        const id = nextTimerId;
        nextTimerId += 1;
        scheduledTimers.set(id, { callback, delayMs });
        return id;
    };
    harness.context.globalObject.clearTimeout = (id) => {
        scheduledTimers.delete(id);
    };

    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-v05-1");
    await flushMicrotasks();

    // 1. Truncated badge appears in window header only, not duplicated inside toolbar status.
    assert.equal(mounted.headerState.badge?.text, "Truncated");
    const statusBar = findAllDescendants(
        mounted.container,
        (element) => element.className === "app-graph-toolbar-status"
    )[0];
    assert.ok(statusBar);
    const duplicateStatusBadges = findAllDescendants(
        statusBar,
        (element) => String(element.className).includes("app-graph-badge")
    );
    assert.equal(
        duplicateStatusBadges.length,
        0,
        "Truncated badge must live only in the window header, not duplicated in the toolbar status"
    );

    // 2. Bidirectional edges emit quadraticCurveTo while unidirectional edges emit lineTo,
    // and weight-6 edges stroke with a wider lineWidth than weight-1 edges.
    const calls = harness.recording2d.calls;
    const curveCalls = calls.filter((entry) => entry[0] === "quadraticCurveTo");
    const lineCalls = calls.filter((entry) => entry[0] === "lineTo");
    assert.ok(
        curveCalls.length >= 2,
        `Mutual bidirectional edges must draw curved arcs (saw ${curveCalls.length} quadraticCurveTo calls)`
    );
    assert.ok(lineCalls.length >= 1, "Unidirectional edge must still draw straight lineTo segments");
    const strokeWidths = calls
        .filter((entry) => entry[0] === "stroke" && typeof entry[1] === "number")
        .map((entry) => entry[1]);
    const uniqueEdgeWidths = new Set(strokeWidths.filter((width) => width > 0 && width < 4));
    assert.ok(
        uniqueEdgeWidths.size >= 2,
        "Weighted edges (weight 6 vs weight 1) must draw in distinct stroke width tiers"
    );

    // 3. Wheel zoom must hide active hover tooltip immediately.
    const canvas = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "CANVAS"
    )[0];
    const tooltip = findAllDescendants(
        mounted.container,
        (element) => element.className === "app-graph-tooltip"
    )[0];
    const inspectorRoot = mounted.drawers.right.get("inspector").container;
    const hubButton = findAllDescendants(
        inspectorRoot,
        (element) => element.className === "app-graph-neighbor-btn"
    )[0];
    assert.ok(canvas && tooltip && hubButton);
    hubButton.dispatchEvent({ type: "click" });
    // Centering places the selected node at the default viewport center (320, 180).
    canvas.dispatchEvent({
        clientX: 320,
        clientY: 180,
        pointerId: 1,
        pointerType: "mouse",
        type: "pointermove",
    });
    assert.equal(tooltip.hidden, false, "Hovering centered node must show tooltip");
    canvas.dispatchEvent({
        clientX: 320,
        clientY: 180,
        deltaMode: 0,
        deltaY: -120,
        preventDefault() {},
        type: "wheel",
    });
    assert.equal(tooltip.hidden, true, "Wheel zoom must hide active hover tooltip immediately");

    // 4. Typing in Search must preserve Custom Group builder DOM and draft input value.
    const filtersRoot = mounted.drawers.left.get("filters").container;
    const builderInputBefore = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Group match value"
    )[0];
    const searchInput = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Filter graph nodes"
    )[0];
    assert.ok(builderInputBefore && searchInput);
    builderInputBefore.value = "project/alpha";
    searchInput.value = "Alpha";
    searchInput.dispatchEvent({ type: "input" });
    const builderInputAfter = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Group match value"
    )[0];
    assert.ok(
        builderInputAfter === builderInputBefore,
        "Search input update must preserve Custom Group builder input element identity"
    );
    assert.equal(
        builderInputAfter.value,
        "project/alpha",
        "Search input update must not wipe unsaved Custom Group builder text"
    );

    // Submitting an invalid tag rule must preserve the draft input so the user can edit it.
    const builderForm = findAllDescendants(
        filtersRoot,
        (element) => element.className === "app-graph-group-builder"
    )[0];
    const criterionSelect = findAllDescendants(
        builderForm,
        (element) => element.getAttribute?.("aria-label") === "Group criterion"
    )[0];
    assert.ok(builderForm && criterionSelect);
    criterionSelect.value = "tag";
    criterionSelect.dispatchEvent({ type: "change" });
    builderInputAfter.value = "###";
    builderForm.dispatchEvent({ preventDefault() {}, type: "submit" });
    assert.equal(
        builderInputAfter.value,
        "###",
        "Rejected custom group submission must preserve draft input instead of clearing it"
    );

    // Wheel zooming at an off-node cursor point must clear stale hover state on the canvas.
    canvas.dispatchEvent({
        clientX: 320,
        clientY: 180,
        pointerId: 1,
        pointerType: "mouse",
        type: "pointermove",
    });
    assert.equal(canvas.classList.contains("is-hovering-node"), true);
    canvas.dispatchEvent({
        clientX: 8,
        clientY: 8,
        deltaMode: 0,
        deltaY: 120,
        preventDefault() {},
        type: "wheel",
    });
    assert.equal(
        canvas.classList.contains("is-hovering-node"),
        false,
        "Wheel zoom at empty canvas coordinates must clear stale hover class"
    );

    // 5. Hiding tile schedules 15s grace memory trim via observeTileVisibility, cancels on early show, and restores cleanly.
    assert.equal(canvas.width, 640);
    assert.equal(canvas.height, 360);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => t.mock.timers.reset());

    mounted.container.dispatchEvent({
        detail: { visible: false },
        type: "stratomicon:tile-visibility",
    });
    t.mock.timers.tick(14_999);
    assert.equal(canvas.width, 640, "Tile must not trim canvas backing store before 15s grace expires");

    // Re-showing before 15s cancels the trim timer without blanking the canvas.
    mounted.container.dispatchEvent({
        detail: { visible: true },
        type: "stratomicon:tile-visibility",
    });
    t.mock.timers.tick(5_000);
    assert.equal(canvas.width, 640, "Re-showing tile before 15s must cancel pending trim timer");

    // Hiding again and letting the 15s timer fire trims canvas backing store to 0x0.
    mounted.container.dispatchEvent({
        detail: { visible: false },
        type: "stratomicon:tile-visibility",
    });
    t.mock.timers.tick(15_000);
    assert.equal(canvas.width, 0, "15s hidden-tile trim must release canvas backing width");
    assert.equal(canvas.height, 0, "15s hidden-tile trim must release canvas backing height");

    // Becoming visible restores canvas backing dimensions cleanly.
    mounted.container.dispatchEvent({
        detail: { visible: true },
        type: "stratomicon:tile-visibility",
    });
    t.mock.timers.reset();
    assert.equal(canvas.width, 640, "Restoring trimmed tile must reallocate canvas width");
    assert.equal(canvas.height, 360, "Restoring trimmed tile must reallocate canvas height");
});

test("app-graph v2 session persistence restores camera, paused physics, pinned nodes, unpin-all, group reorder/edit, datalist, and default cross-window presets", async (t) => {
    const harness = createFakeGraphHarness();
    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const provider = harness.getRegisteredStateProvider();
    assert.equal(provider.version, 3, "app-graph must register version: 3 state provider");

    // Legacy version: 2 payload must fail closed (return false) per pre-1.0 policy.
    const legacyResult = provider.restore({ data: { windows: {} }, version: 2 });
    assert.equal(legacyResult, false, "Mismatched state schema version must return false");

    const mounted = harness.mountWindow("graph-v06-1");
    await flushMicrotasks();

    const filtersRoot = mounted.drawers.left.get("filters").container;
    const inspectorRoot = mounted.drawers.right.get("inspector").container;
    const canvas = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "CANVAS"
    )[0];
    assert.ok(filtersRoot && inspectorRoot && canvas);

    // 1. Live <datalist> facet suggestions update when switching group criterion.
    const builderForm = findAllDescendants(
        filtersRoot,
        (element) => element.className === "app-graph-group-builder"
    )[0];
    const criterionSelect = findAllDescendants(
        builderForm,
        (element) => element.getAttribute?.("aria-label") === "Group criterion"
    )[0];
    const valueInput = findAllDescendants(
        builderForm,
        (element) => element.getAttribute?.("aria-label") === "Group match value"
    )[0];
    const listId = valueInput.getAttribute?.("list");
    assert.ok(listId, "Group match value input must bind to a <datalist> ID");
    const datalist = findAllDescendants(
        filtersRoot,
        (element) => element.tagName === "DATALIST" && element.id === listId
    )[0];
    assert.ok(datalist, "Left drawer must mount matching <datalist> element");
    assert.ok(
        datalist.children.some((opt) => opt.value === "document"),
        "Directive datalist must suggest indexed directives"
    );

    criterionSelect.value = "tag";
    criterionSelect.dispatchEvent({ type: "change" });
    assert.ok(
        datalist.children.some((opt) => opt.value === "project/alpha"),
        "Tag datalist must suggest indexed tags"
    );

    // 2. Add two custom groups, reorder precedence via Move up, and inline edit a rule.
    valueInput.value = "project/alpha";
    builderForm.dispatchEvent({ preventDefault() {}, type: "submit" });

    criterionSelect.value = "directive";
    criterionSelect.dispatchEvent({ type: "change" });
    valueInput.value = "document";
    builderForm.dispatchEvent({ preventDefault() {}, type: "submit" });

    const moveUpButtons = findAllDescendants(
        filtersRoot,
        (element) =>
            element.tagName === "BUTTON" &&
            String(element.getAttribute?.("aria-label") ?? "").startsWith("Move ") &&
            String(element.getAttribute?.("aria-label") ?? "").endsWith(" up")
    );
    assert.equal(moveUpButtons.length, 2);
    assert.equal(moveUpButtons[0].disabled, true, "First group Move up button must be disabled");
    assert.equal(moveUpButtons[1].disabled, false, "Second group Move up button must be enabled");
    moveUpButtons[1].dispatchEvent({ type: "click" });

    let closeSnapshot = mounted.captureCloseState();
    assert.equal(closeSnapshot.colorGroups[0].kind, "directive");
    assert.equal(closeSnapshot.colorGroups[1].kind, "tag");

    // Inline Edit on first group updates label and preserves rule ID.
    const originalFirstId = closeSnapshot.colorGroups[0].id;
    const editButton = findAllDescendants(
        filtersRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Edit"
    )[0];
    assert.ok(editButton, "Each custom group row must expose an Edit button");
    editButton.dispatchEvent({ type: "click" });

    const editForm = findAllDescendants(
        filtersRoot,
        (element) => element.className === "app-graph-group-edit-form"
    )[0];
    assert.ok(editForm, "Clicking Edit must mount inline group edit form");
    const editLabelInput = findAllDescendants(
        editForm,
        (element) => element.getAttribute?.("aria-label") === "Edit group label"
    )[0];
    assert.ok(editLabelInput);
    editLabelInput.value = "Core docs";

    // Filter re-renders while inline edit is open must preserve the active edit form and draft text.
    const searchInput = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Filter graph nodes"
    )[0];
    assert.ok(searchInput);
    searchInput.value = "Alpha";
    searchInput.dispatchEvent({ type: "input" });
    const editLabelInputAfter = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Edit group label"
    )[0];
    assert.ok(
        editLabelInputAfter === editLabelInput && editLabelInputAfter.value === "Core docs",
        "Re-renders must preserve active inline group edit form DOM and unsaved draft value"
    );
    searchInput.value = "";
    searchInput.dispatchEvent({ type: "input" });

    editForm.dispatchEvent({ preventDefault() {}, type: "submit" });

    closeSnapshot = mounted.captureCloseState();
    assert.equal(closeSnapshot.colorGroups[0].id, originalFirstId);
    assert.equal(closeSnapshot.colorGroups[0].label, "Core docs");

    // 3. Save preset, set as default, and verify newly spawned Graph window inherits it.
    const presetNameInput = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Preset name"
    )[0];
    const presetSaveForm = findAllDescendants(
        filtersRoot,
        (element) => element.className === "app-graph-preset-save-form"
    )[0];
    assert.ok(presetNameInput && presetSaveForm);
    presetNameInput.value = "Core focus";
    presetSaveForm.dispatchEvent({ preventDefault() {}, type: "submit" });

    const setDefaultButton = findAllDescendants(
        filtersRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Set default"
    )[0];
    assert.ok(setDefaultButton);
    setDefaultButton.dispatchEvent({ type: "click" });

    const spawnedWindow = harness.mountWindow("graph-v06-2");
    await flushMicrotasks();
    const spawnedState = spawnedWindow.captureCloseState();
    assert.equal(spawnedState.colorBy, "custom");
    assert.equal(spawnedState.colorGroups.length, 2);
    assert.equal(spawnedState.colorGroups[0].label, "Core docs");

    // Apply preset onto a window with an active search query preserves searchQuery while loading preset groups.
    const spawnedFilters = spawnedWindow.drawers.left.get("filters").container;
    const spawnedSearch = findAllDescendants(
        spawnedFilters,
        (element) => element.getAttribute?.("aria-label") === "Filter graph nodes"
    )[0];
    spawnedSearch.value = "Alpha";
    spawnedSearch.dispatchEvent({ type: "input" });
    const applyPresetBtn = findAllDescendants(
        spawnedFilters,
        (element) => element.tagName === "BUTTON" && element.textContent === "Apply"
    )[0];
    applyPresetBtn.dispatchEvent({ type: "click" });
    assert.equal(spawnedWindow.captureCloseState().searchQuery, "Alpha");

    // 4. Pin a node, pause physics, zoom camera, capture v2 state, and verify Unpin all.
    const unpinAllBefore = findAllDescendants(
        mounted.container,
        (element) => element.className.includes("app-graph-unpin-all-btn")
    )[0];
    assert.ok(unpinAllBefore && unpinAllBefore.hidden === true);

    const hubButton = findAllDescendants(
        inspectorRoot,
        (element) => element.className === "app-graph-neighbor-btn"
    )[0];
    assert.ok(hubButton);
    hubButton.dispatchEvent({ type: "click" });
    const pinButton = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Pin position"
    )[0];
    assert.ok(pinButton);
    pinButton.dispatchEvent({ type: "click" });

    assert.equal(unpinAllBefore.hidden, false, "Pinning a node must show Unpin all toolbar button");
    assert.ok(unpinAllBefore.textContent.includes("1"));

    const pauseButton = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "BUTTON" && element.textContent === "Pause"
    )[0];
    assert.ok(pauseButton);
    pauseButton.dispatchEvent({ type: "click" });

    const zoomInButton = findAllDescendants(
        mounted.container,
        (element) => element.getAttribute?.("aria-label") === "Zoom in"
    )[0];
    zoomInButton.dispatchEvent({ type: "click" });

    const capturedV2 = provider.capture();
    assert.equal(
        Object.hasOwn(capturedV2, "presets"),
        false,
        "workspace_state captureState() must no longer persist presets"
    );
    assert.equal(
        Object.hasOwn(capturedV2, "defaultPresetId"),
        false,
        "workspace_state captureState() must no longer persist defaultPresetId"
    );
    await flushMicrotasks();
    assert.equal(
        harness.vaultSharedStore.presets !== undefined &&
            Object.keys(harness.vaultSharedStore.presets).length === 1,
        true,
        "saving a preset must persist to vault_shared settings"
    );
    assert.equal(
        typeof harness.vaultSharedStore.default_preset_id === "string" &&
            harness.vaultSharedStore.default_preset_id.length > 0,
        true,
        "setting a default preset must persist default_preset_id in vault_shared settings"
    );
    const savedVaultSharedSnapshot = structuredClone(harness.vaultSharedStore);
    const savedWin1 = capturedV2.windows["graph-v06-1"];
    assert.equal(savedWin1.physicsPaused, true);
    assert.ok(savedWin1.camera && Number.isFinite(savedWin1.camera.zoom));
    assert.equal(Object.keys(savedWin1.pinnedPositions).length, 1);

    // Deleting the default preset removes presets and default_preset_id from vault_shared cleanly.
    const deletePresetBtn = findAllDescendants(
        filtersRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Delete"
    )[0];
    deletePresetBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(Object.hasOwn(harness.vaultSharedStore, "presets"), false);
    assert.equal(Object.hasOwn(harness.vaultSharedStore, "default_preset_id"), false);

    // Click Unpin all and verify pin state clears.
    unpinAllBefore.dispatchEvent({ type: "click" });
    assert.equal(unpinAllBefore.hidden, true, "Unpin all must clear pins and hide itself");
    assert.equal(Object.keys(mounted.captureCloseState().pinnedPositions).length, 0);

    // 5. Restore captured v3 payload and vault_shared presets into a fresh plugin session without spurious dirty marks.
    const harness2 = createFakeGraphHarness({
        initialVaultShared: savedVaultSharedSnapshot,
    });
    const pluginHandle2 = await activateAppGraph(harness2.context);
    t.after(() => {
        pluginHandle2.dispose();
        disposePluginRuntime();
    });
    const provider2 = harness2.getRegisteredStateProvider();
    const dirtyBeforeRestore = harness2.getStateDirtyCount();
    const restoreOutcome = provider2.restore({ data: capturedV2, version: 3 });
    assert.equal(restoreOutcome, true, "Valid version: 3 state restore must return true");

    const restoredWin = harness2.mountWindow("graph-v06-1");
    await flushMicrotasks();
    assert.equal(
        harness2.getStateDirtyCount(),
        dirtyBeforeRestore,
        "Mounting a restored paused window must not mark session state dirty"
    );
    const restoredSnapshot = restoredWin.captureCloseState();
    assert.equal(restoredSnapshot.physicsPaused, true);
    assert.equal(Object.keys(restoredSnapshot.pinnedPositions).length, 1);
    assert.deepEqual(restoredSnapshot.camera, savedWin1.camera);

    // A brand new window in harness2 must inherit the vault_shared default preset loaded on activation.
    const freshWinInSession2 = harness2.mountWindow("graph-v06-3");
    await flushMicrotasks();
    const freshWinState = freshWinInSession2.captureCloseState();
    assert.equal(freshWinState.colorGroups.length, 2);
    assert.equal(freshWinState.colorGroups[0].label, "Core docs");

    // Closing the vault clears in-memory presets without deleting vault_shared settings.
    harness2.emit("core:vault:closed", {});
    await flushMicrotasks();
    assert.equal(
        Object.keys(harness2.vaultSharedStore.presets ?? {}).length,
        1,
        "handleVaultClosed must preserve vault_shared presets on disk"
    );
    const afterCloseFilters = restoredWin.drawers.left.get("filters").container;
    assert.equal(
        afterCloseFilters.textContent.includes("Core focus"),
        false,
        "handleVaultClosed must clear in-memory presets from open drawers"
    );

    // Re-opening the vault reloads presets from vault_shared automatically.
    harness2.emit("core:vault:opened", {});
    await flushMicrotasks();
    assert.equal(
        afterCloseFilters.textContent.includes("Core focus"),
        true,
        "core:vault:opened must reload presets from vault_shared"
    );

    const resumeButton = findAllDescendants(
        restoredWin.container,
        (element) => element.tagName === "BUTTON" && element.textContent === "Resume"
    )[0];
    assert.ok(resumeButton, "Restored paused window must show Resume in toolbar");
});

test("app-graph 0.7.0-0.10.0 physics drawer, dynamic field refetch, local direction, path finder, history, clipboard/drop, shortcuts, context menu, and export", async (t) => {
    const blobCreates = [];
    const blobRevokes = [];
    const scheduledTimers = new Map();
    let nextTimerId = 1;
    const flushScheduledTimers = () => {
        const snapshot = [...scheduledTimers.entries()];
        scheduledTimers.clear();
        for (const [, callback] of snapshot) {
            callback();
        }
    };
    const harness = createFakeGraphHarness({
        graphResponder: async (request) => {
            const base = makeFixtureGraph(request.centerEntityId ?? null, request.maxHops ?? null);
            base.direction = request.centerEntityId ? request.direction ?? "both" : null;
            base.nodes[0].fields.push({
                arguments: [{ kind: "bare", value: "active" }],
                kind: "field",
                name: "status",
            });
            base.unresolvedLinkCount = 1;
            base.unresolvedLinks = [
                {
                    count: 1,
                    hasFieldRef: false,
                    hasInline: true,
                    sourceId: "4aLpHa0001",
                    targetEntityId: "9mIsSiNg01",
                },
            ];
            if (request.includeOrphans === false && !request.centerEntityId) {
                base.nodes = base.nodes.filter((node) => node.id !== "4oRpH00003");
            }
            return base;
        },
        initialActiveEntity: {
            entityId: "4aLpHa0001",
            relativePath: "projects/alpha/hub.nom",
            title: "Alpha <script>hub</script>",
            windowId: "docs-1",
        },
    });
    harness.context.globalObject.Blob = Blob;
    harness.context.globalObject.setTimeout = (callback) => {
        const id = nextTimerId;
        nextTimerId += 1;
        scheduledTimers.set(id, callback);
        return id;
    };
    harness.context.globalObject.clearTimeout = (id) => {
        scheduledTimers.delete(id);
    };
    harness.context.globalObject.URL = {
        createObjectURL(blob) {
            blobCreates.push(blob.type);
            return `blob:mock-${blobCreates.length}`;
        },
        revokeObjectURL(url) {
            blobRevokes.push(url);
        },
    };

    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-v10-1");
    await flushMicrotasks();

    // 1. Header actions mount cleanly (Back, Forward, Refresh, Export — no duplicate Fit).
    assert.equal(mounted.headerState.actions.length, 4);
    const [backBtn, forwardBtn, , exportBtn] = mounted.headerState.actions;
    assert.equal(backBtn.disabled, true);
    assert.equal(forwardBtn.disabled, true);

    // 2. Left Physics drawer controls layout mode, sliders, and maxNodes refetch.
    const physicsRoot = mounted.drawers.left.get("physics")?.container;
    assert.ok(physicsRoot, "Physics and layout Left drawer must be mounted");
    const layoutSelect = findAllDescendants(
        physicsRoot,
        (element) => element.getAttribute?.("aria-label") === "Graph layout mode"
    )[0];
    assert.ok(layoutSelect);
    layoutSelect.value = "hierarchical";
    layoutSelect.dispatchEvent({ type: "change" });
    assert.equal(mounted.captureCloseState().layoutMode, "hierarchical");

    const maxNodesSlider = findAllDescendants(
        physicsRoot,
        (element) => element.getAttribute?.("aria-label") === "Max nodes"
    )[0];
    assert.ok(maxNodesSlider);
    maxNodesSlider.value = "1200";
    maxNodesSlider.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(
        harness.graphRequests.at(-1).maxNodes,
        1200,
        "Changing maxNodes slider must refetch from backend with updated maxNodes"
    );

    // 3. Global Show orphans toggle refetches with includeOrphans: false.
    const filtersRoot = mounted.drawers.left.get("filters").container;
    const orphanToggle = findAllDescendants(
        filtersRoot,
        (element) =>
            element.getAttribute?.("role") === "switch" &&
            element.getAttribute?.("data-graph-toggle") === "showOrphans"
    )[0];
    assert.ok(orphanToggle);
    orphanToggle.checked = false;
    orphanToggle.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(
        harness.graphRequests.at(-1).includeOrphans,
        false,
        "Toggling Show orphans off in Global mode must pass includeOrphans: false to backend"
    );
    orphanToggle.checked = true;
    orphanToggle.dispatchEvent({ type: "change" });
    await flushMicrotasks();

    // 4. Structured field query debounces rapid typing and dynamically updates selectFields.
    const searchInput = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Filter graph nodes"
    )[0];
    const highlightBtn = findAllDescendants(
        filtersRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Highlight"
    )[0];
    assert.ok(searchInput && highlightBtn);
    highlightBtn.dispatchEvent({ type: "click" });
    const requestsBeforeFieldTyping = harness.graphRequests.length;
    searchInput.value = "field:st";
    searchInput.dispatchEvent({ type: "input" });
    searchInput.value = "field:status=active";
    searchInput.dispatchEvent({ type: "input" });
    assert.equal(
        harness.graphRequests.length,
        requestsBeforeFieldTyping,
        "Rapid field: search keystrokes must be debounced rather than firing per keystroke"
    );
    flushScheduledTimers();
    await flushMicrotasks();
    assert.equal(
        harness.graphRequests.length,
        requestsBeforeFieldTyping + 1,
        "Debounced field: search must coalesce into a single backend refetch"
    );
    assert.deepEqual(
        harness.graphRequests.at(-1).selectFields,
        ["tags", "status"],
        "field:status query must dynamically request status in selectFields"
    );
    const nextMatchBtn = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Next search match"
    )[0];
    assert.ok(nextMatchBtn && nextMatchBtn.disabled === false);
    nextMatchBtn.dispatchEvent({ type: "click" });
    assert.equal(mounted.captureCloseState().selectedNodeId, "4aLpHa0001");
    searchInput.value = "";
    searchInput.dispatchEvent({ type: "input" });
    flushScheduledTimers();
    await flushMicrotasks();

    // 5. Right Inspector shows unresolved links and computes shortest path.
    const inspectorRoot = mounted.drawers.right.get("inspector").container;
    assert.ok(
        inspectorRoot.textContent.includes("9mIsSiNg01"),
        "Inspector must display unresolved target IDs"
    );
    const setStartBtn = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Set path start"
    )[0];
    assert.ok(setStartBtn);
    setStartBtn.dispatchEvent({ type: "click" });

    // Clipboard copy on selected node (4aLpHa0001) and paste to jump to Stub note (4sTuB00002).
    const clipboardTarget = mounted.getClipboardTarget();
    assert.ok(clipboardTarget, "Graph window must register clipboard target");
    const copyPayload = clipboardTarget.onCopy();
    assert.equal(copyPayload.dataByType["text/plain"], "[[4aLpHa0001]]");
    assert.equal(copyPayload.dataByType["stratomicon/nom-entity"].entityId, "4aLpHa0001");

    const pasteResult = clipboardTarget.onPaste({
        dataByType: { "text/plain": "[[4sTuB00002]]" },
        text: "[[4sTuB00002]]",
    });
    assert.equal(pasteResult.accepted, true);
    assert.equal(mounted.captureCloseState().selectedNodeId, "4sTuB00002");

    // Find path to 4sTuB00002 from 4aLpHa0001.
    const findPathBtn = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Find path to here"
    )[0];
    assert.ok(findPathBtn);
    findPathBtn.dispatchEvent({ type: "click" });
    assert.ok(
        inspectorRoot.textContent.includes("Shortest undirected path (1 hop):"),
        "Inspector must display computed shortest path hops"
    );

    // 6. History Back/Forward navigates between 4sTuB00002 and 4aLpHa0001.
    assert.equal(backBtn.disabled, false);
    backBtn.dispatchEvent({ type: "click" });
    assert.equal(mounted.captureCloseState().selectedNodeId, "4aLpHa0001");
    assert.equal(forwardBtn.disabled, false);
    forwardBtn.dispatchEvent({ type: "click" });
    assert.equal(mounted.captureCloseState().selectedNodeId, "4sTuB00002");

    // 7. Drag-and-drop target accepts .nom entity payload and focuses it.
    const dropTarget = mounted.getDropTarget();
    assert.ok(dropTarget, "Graph window must register drop target");
    const dragOverResult = dropTarget.onDragOver({ types: ["stratomicon/nom-entity"] });
    assert.equal(dragOverResult.accepted, true);
    const dropResult = dropTarget.onDrop({
        payload: { entityId: "4oRpH00003" },
        types: ["stratomicon/nom-entity"],
    });
    assert.equal(dropResult.accepted, true);
    assert.equal(mounted.captureCloseState().selectedNodeId, "4oRpH00003");

    // 8. Local mode direction selector refetches with incoming/outgoing direction.
    const localBtn = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "BUTTON" && element.textContent === "Local"
    )[0];
    localBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const dirSelect = findAllDescendants(
        mounted.container,
        (element) => element.getAttribute?.("aria-label") === "Local link direction"
    )[0];
    assert.ok(dirSelect);
    dirSelect.value = "outgoing";
    dirSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(harness.graphRequests.at(-1).direction, "outgoing");

    // 9. Keyboard shortcuts (/, L, [, ], Alt+Left) and empty-canvas context menu + SVG export.
    const stage = findAllDescendants(
        mounted.container,
        (element) => element.className.includes("app-graph-stage")
    )[0];
    assert.ok(stage);
    stage.dispatchEvent({ key: "l", preventDefault() {}, type: "keydown" });
    assert.equal(mounted.captureCloseState().showLabels, false);
    stage.dispatchEvent({ key: "/", preventDefault() {}, type: "keydown" });
    assert.ok(
        mounted.openedDrawers.some((entry) => entry.side === "left" && entry.drawerId === "filters"),
        "/ shortcut must open Left filters drawer and focus search"
    );

    const canvas = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "CANVAS"
    )[0];
    const menusBefore = harness.contextMenus.length;
    canvas.dispatchEvent({
        clientX: 4,
        clientY: 4,
        preventDefault() {},
        type: "contextmenu",
    });
    assert.equal(
        harness.contextMenus.length,
        menusBefore + 1,
        "Right-clicking empty canvas must open canvas context menu"
    );
    const exportSvgItem = harness.contextMenus.at(-1).items.find(
        (item) => item.label === "Export as SVG"
    );
    assert.ok(exportSvgItem);
    exportSvgItem.onSelect();
    await flushMicrotasks();
    assert.equal(blobCreates.includes("image/svg+xml;charset=utf-8"), true);
    assert.equal(blobRevokes.length, 0, "Blob URL revocation must be deferred after anchor.click()");
    flushScheduledTimers();
    assert.equal(
        blobRevokes.length,
        blobCreates.length,
        "Deferred Blob URL revocation timer must revoke created Blob URLs"
    );

    // Export header action opens export format menu.
    const menusBeforeHeaderExport = harness.contextMenus.length;
    exportBtn.dispatchEvent({ type: "click" });
    assert.equal(harness.contextMenus.length, menusBeforeHeaderExport + 1);

    // Settings -> Graph persists integer physics defaults.
    const settingsContainer = harness.documentObject.createElement("div");
    const unmountSettings = harness.getRegisteredSettingsSection().mount(settingsContainer);
    const maxNodesSetting = findAllDescendants(
        settingsContainer,
        (element) => element.id === "settings-graph-max-nodes"
    )[0];
    assert.ok(maxNodesSetting);
    maxNodesSetting.value = "3500";
    maxNodesSetting.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(harness.configStore.max_nodes, 3500);
    unmountSettings();

    // Disposing window clears header actions, clipboard target, and drop target cleanly.
    mounted.disposeWindow();
    assert.equal(mounted.headerState.actions.length, 0);
    assert.equal(mounted.getClipboardTarget(), null);
    assert.equal(mounted.getDropTarget(), null);
});

test("app-graph clears activePath on null/vault-close/reset, defers hidden vault refreshes and warmup, focuses stage on pointerdown, cleans touch on lostpointercapture, and preserves colorByFieldInput focus", async (t) => {
    const scheduledTimers = new Map();
    let nextTimerId = 1;
    const flushTimers = (delayFilter = null) => {
        const entries = [...scheduledTimers.entries()];
        for (const [id, entry] of entries) {
            if (delayFilter === null || entry.delayMs === delayFilter) {
                scheduledTimers.delete(id);
                entry.callback();
            }
        }
    };

    const harness = createFakeGraphHarness();
    harness.context.globalObject.setTimeout = (callback, delayMs = 0) => {
        const id = nextTimerId;
        nextTimerId += 1;
        scheduledTimers.set(id, { callback, delayMs });
        return id;
    };
    harness.context.globalObject.clearTimeout = (id) => {
        scheduledTimers.delete(id);
    };

    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-wave3c-1");
    await flushMicrotasks();

    // 1. colorByFieldHost lives outside dynamicHost and preserves focused colorByFieldInput across re-renders.
    const filtersRoot = mounted.drawers.left.get("filters").container;
    const dynamicHost = findAllDescendants(
        filtersRoot,
        (element) => element.className === "app-graph-drawer-dynamic"
    )[0];
    const colorBySelect = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Color nodes by"
    )[0];
    assert.ok(dynamicHost !== undefined && colorBySelect !== undefined);
    colorBySelect.value = "field";
    colorBySelect.dispatchEvent({ type: "change" });

    const colorFieldInputBefore = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Entity field name for coloring"
    )[0];
    assert.ok(colorFieldInputBefore !== undefined);
    assert.equal(
        findAllDescendants(dynamicHost, (element) => element === colorFieldInputBefore).length,
        0,
        "colorByFieldHost must remain outside dynamicHost"
    );
    harness.documentObject.activeElement = colorFieldInputBefore;
    colorFieldInputBefore.value = "prio";

    // Trigger background drawer re-render via search input change while colorByFieldInput is focused.
    const searchInput = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Filter graph nodes"
    )[0];
    searchInput.value = "Alpha";
    searchInput.dispatchEvent({ type: "input" });
    const colorFieldInputAfter = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Entity field name for coloring"
    )[0];
    assert.ok(
        colorFieldInputAfter === colorFieldInputBefore,
        "colorByFieldInput DOM element must not be detached on drawer re-render"
    );
    assert.equal(
        colorFieldInputAfter.value,
        "prio",
        "active typing inside colorByFieldInput must not be overwritten by drawer re-render"
    );
    harness.documentObject.activeElement = null;
    searchInput.value = "";
    searchInput.dispatchEvent({ type: "input" });

    // 2. pointerdown focuses stage container with { preventScroll: true } and lostpointercapture cleans activeTouchPoints.
    const stage = findAllDescendants(
        mounted.container,
        (element) => element.className.includes("app-graph-stage")
    )[0];
    const canvas = findAllDescendants(
        mounted.container,
        (element) => element.tagName === "CANVAS"
    )[0];
    assert.ok(stage !== undefined && canvas !== undefined);
    const focusCalls = [];
    stage.focus = (opts) => {
        focusCalls.push(opts ?? null);
    };
    canvas.dispatchEvent({
        button: 0,
        clientX: 120,
        clientY: 120,
        pointerId: 11,
        pointerType: "mouse",
        type: "pointerdown",
    });
    canvas.dispatchEvent({
        button: 0,
        clientX: 120,
        clientY: 120,
        pointerId: 11,
        pointerType: "mouse",
        type: "pointerup",
    });
    assert.deepEqual(
        focusCalls,
        [{ preventScroll: true }],
        "pointerdown on canvas must focus stage container with preventScroll: true"
    );

    // Touch pinch followed by lostpointercapture must clean up pointerId so next single touch does not pinch-zoom.
    canvas.dispatchEvent({
        button: 0,
        clientX: 100,
        clientY: 100,
        pointerId: 21,
        pointerType: "touch",
        type: "pointerdown",
    });
    canvas.dispatchEvent({
        button: 0,
        clientX: 200,
        clientY: 100,
        pointerId: 22,
        pointerType: "touch",
        type: "pointerdown",
    });
    canvas.dispatchEvent({ pointerId: 21, pointerType: "touch", type: "lostpointercapture" });
    canvas.dispatchEvent({ pointerId: 22, pointerType: "touch", type: "lostpointercapture" });
    const zoomBeforeSingleTouch = mounted.captureCloseState().camera?.zoom;
    canvas.dispatchEvent({
        button: 0,
        clientX: 140,
        clientY: 140,
        pointerId: 23,
        pointerType: "touch",
        type: "pointerdown",
    });
    canvas.dispatchEvent({
        button: 0,
        clientX: 180,
        clientY: 140,
        pointerId: 23,
        pointerType: "touch",
        type: "pointermove",
    });
    canvas.dispatchEvent({
        button: 0,
        clientX: 180,
        clientY: 140,
        pointerId: 23,
        pointerType: "touch",
        type: "pointerup",
    });
    assert.equal(
        mounted.captureCloseState().camera?.zoom,
        zoomBeforeSingleTouch,
        "lostpointercapture must remove stale touch points so subsequent single-finger pan does not pinch-zoom"
    );

    // 3. Vault events while hidden mark dirtyWhileHidden and defer getLinkGraph until tile becomes visible.
    const requestsBeforeHidden = harness.graphRequests.length;
    mounted.container.dispatchEvent({
        detail: { visible: false },
        type: "stratomicon:tile-visibility",
    });
    harness.emit("core:entity:updated", { seq: 5, vaultEpoch: 1 });
    flushTimers(140);
    await flushMicrotasks();
    assert.equal(
        harness.graphRequests.length,
        requestsBeforeHidden,
        "vault events while graph tile is hidden must defer getLinkGraph RPC"
    );

    mounted.container.dispatchEvent({
        detail: { visible: true },
        type: "stratomicon:tile-visibility",
    });
    await flushMicrotasks();
    assert.equal(
        harness.graphRequests.length,
        requestsBeforeHidden + 1,
        "restoring visible tile must flush deferred dirtyWhileHidden getLinkGraph RPC"
    );

    // 4. Direct graph_canvas tests: update({ activePath: null }) clears path, and hidden update skips settleLayoutSynchronously leaving layout.scratch === null.
    const canvasStage = harness.documentObject.createElement("div");
    const canvasCtrl = createGraphCanvasController({
        container: canvasStage,
        documentObject: harness.documentObject,
        getPalette: () =>
            readGraphThemePalette(harness.documentObject, harness.context.globalObject, "dark"),
        globalObject: harness.context.globalObject,
        onNodeContextMenu() {},
        onOpenNode() {},
        onSelectNode() {},
    });
    t.after(() => canvasCtrl.dispose());

    const viewModel = buildGraphViewModel(makeFixtureGraph(), createDefaultWindowState());
    const samplePath = {
        edgeKeys: new Set(["4aLpHa0001->4sTuB00002"]),
        hops: 1,
        mode: "undirected",
        nodeIds: ["4aLpHa0001", "4sTuB00002"],
        nodeSet: new Set(["4aLpHa0001", "4sTuB00002"]),
    };
    canvasCtrl.update(viewModel, {
        activePath: samplePath,
        autoFit: true,
        mode: "global",
        preservePositions: false,
        showArrows: false,
        showLabels: true,
    });
    assert.equal(canvasCtrl.getExportSnapshot().activePath?.hops, 1);

    canvasCtrl.update(viewModel, {
        activePath: null,
        autoFit: false,
        mode: "global",
        preservePositions: true,
        showArrows: false,
        showLabels: true,
    });
    assert.equal(
        canvasCtrl.getExportSnapshot().activePath,
        null,
        "update({ activePath: null }) must clear activePath instead of keeping stale path"
    );

    canvasCtrl.setVisible(false);
    canvasCtrl.trimMemory({ releaseBackingStore: true });
    assert.equal(canvasCtrl.getLayoutState().scratch, null);

    canvasCtrl.update(viewModel, {
        activePath: null,
        autoFit: true,
        mode: "global",
        preservePositions: false,
        showArrows: false,
        showLabels: true,
    });
    assert.equal(
        canvasCtrl.getLayoutState().scratch,
        null,
        "hidden canvas update must skip settleLayoutSynchronously and keep layout.scratch trimmed"
    );

    // 5. handleVaultClosed and resetState clear activePath cleanly.
    const inspectorRoot = mounted.drawers.right.get("inspector").container;
    const alphaHub = findAllDescendants(
        inspectorRoot,
        (element) => element.className === "app-graph-neighbor-btn" && element.textContent.includes("Alpha")
    )[0];
    alphaHub?.dispatchEvent({ type: "click" });
    const setStartBtn = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Set path start"
    )[0];
    setStartBtn?.dispatchEvent({ type: "click" });
    const stubHub = findAllDescendants(
        inspectorRoot,
        (element) => element.className === "app-graph-neighbor-btn" && element.textContent.includes("Stub")
    )[0];
    stubHub?.dispatchEvent({ type: "click" });
    const findPathBtn = findAllDescendants(
        inspectorRoot,
        (element) => element.tagName === "BUTTON" && element.textContent === "Find path to here"
    )[0];
    findPathBtn?.dispatchEvent({ type: "click" });
    assert.ok(inspectorRoot.textContent.includes("Shortest undirected path"));

    harness.emit("core:vault:closed", {});
    assert.equal(
        inspectorRoot.textContent.includes("Shortest undirected path"),
        false,
        "vault close must clear activePath"
    );

    harness.getRegisteredStateProvider().resetToDefault();
    await flushMicrotasks();
    assert.equal(
        inspectorRoot.textContent.includes("Shortest undirected path"),
        false,
        "resetState must clear activePath"
    );
});

test("app-graph adopts context.settings.watch for preferences and vault_shared presets and cleans up on dispose", async (t) => {
    const harness = createFakeGraphHarness();
    const watchers = [];
    harness.context.settings.watch = (callback, watchOptions = null) => {
        const record = { callback, disposed: false, options: watchOptions };
        watchers.push(record);
        return () => {
            record.disposed = true;
        };
    };

    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    assert.equal(watchers.length, 2, "app-graph must register device preferences and vault_shared presets watchers");
    const prefsWatcher = watchers.find((entry) => !entry.options?.bucket);
    const presetsWatcher = watchers.find((entry) => entry.options?.bucket === "vault_shared");
    assert.equal(prefsWatcher !== undefined && presetsWatcher !== undefined, true);
    assert.deepEqual(presetsWatcher.options.keys, ["presets", "default_preset_id"]);

    const settingsHost = harness.documentObject.createElement("div");
    const unmountSettings = harness.getRegisteredSettingsSection().mount(settingsHost);
    const hopsSelect = findAllDescendants(
        settingsHost,
        (element) => element.id === "settings-graph-default-hops"
    )[0];
    assert.equal(hopsSelect !== undefined, true);
    assert.equal(hopsSelect.value, "1");

    harness.configStore.default_local_hops = 3;
    harness.configStore.default_mode = "local";
    prefsWatcher.callback({ default_local_hops: 3, default_mode: "local" });
    await flushMicrotasks();
    assert.equal(hopsSelect.value, "3", "settings.watch delivery must update Settings -> Graph controls");

    // Remote vault_shared preset update refreshes open Filters drawers reactively.
    const mounted = harness.mountWindow("graph-watch-1");
    await flushMicrotasks();
    harness.vaultSharedStore.presets = {
        synced_p1: {
            color_by: "custom",
            groups: {
                r_stub: { color: "warn", kind: "stub", order: 0, value: "", visible: true },
            },
            name: "Synced preset",
            order: 0,
        },
    };
    harness.vaultSharedStore.default_preset_id = "synced_p1";
    presetsWatcher.callback(harness.vaultSharedStore);
    await flushMicrotasks();
    const filtersRoot = mounted.drawers.left.get("filters").container;
    assert.equal(
        filtersRoot.textContent.includes("Synced preset"),
        true,
        "vault_shared presets watcher must update open Filters drawers"
    );

    unmountSettings();
    pluginHandle.dispose();
    assert.equal(prefsWatcher.disposed, true, "dispose must unsubscribe preferences settings.watch handle");
    assert.equal(presetsWatcher.disposed, true, "dispose must unsubscribe vault_shared presets watch handle");
});

test("app-graph preset persistence falls back to set/remove when setBatch is omitted and suppresses watcher clobber during in-flight write", async (t) => {
    const harness = createFakeGraphHarness();
    let resolvePendingSet = null;
    const presetWatchers = [];
    delete harness.context.settings.setBatch;
    harness.context.settings.watch = (callback, watchOptions = null) => {
        if (watchOptions?.bucket === "vault_shared") {
            presetWatchers.push(callback);
        }
        return () => {};
    };
    const origSet = harness.context.settings.set.bind(harness.context.settings);
    harness.context.settings.set = async (key, value, writeOptions = {}) => {
        if (key === "presets" && resolvePendingSet === null) {
            await new Promise((resolve) => {
                resolvePendingSet = resolve;
            });
        }
        return origSet(key, value, writeOptions);
    };

    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-fallback-1");
    await flushMicrotasks();
    const filtersRoot = mounted.drawers.left.get("filters").container;
    const presetNameInput = findAllDescendants(
        filtersRoot,
        (element) => element.getAttribute?.("aria-label") === "Preset name"
    )[0];
    const presetSaveForm = findAllDescendants(
        filtersRoot,
        (element) => element.className === "app-graph-preset-save-form"
    )[0];
    assert.equal(presetNameInput !== undefined && presetSaveForm !== undefined, true);

    presetNameInput.value = "Fallback Preset";
    presetSaveForm.dispatchEvent({ preventDefault() {}, type: "submit" });
    await flushMicrotasks();

    // While set() is in flight, watcher callback must not wipe local optimistic preset via stale empty vault_shared.
    for (const notify of presetWatchers) {
        notify({});
    }
    await flushMicrotasks();
    assert.equal(
        filtersRoot.textContent.includes("Fallback Preset"),
        true,
        "inFlightPresetWrites guard must prevent mid-write watcher from clobbering optimistic preset"
    );

    resolvePendingSet?.();
    await flushMicrotasks();
    assert.equal(
        harness.settingsSetCalls.some(
            (call) => call.bucket === "vault_shared" && call.key === "presets"
        ),
        true,
        "fallback persistence must call settings.set with bucket: vault_shared"
    );
    assert.equal(
        harness.settingsRemoveCalls.some(
            (call) => call.bucket === "vault_shared" && call.key === "default_preset_id"
        ),
        true,
        "fallback persistence must call settings.remove for unset default_preset_id"
    );
});

test("app-graph deduplicates Fit/Refresh controls, adopts stratomicon-ui components, and emits structured loader/export logs", async (t) => {
    const harness = createFakeGraphHarness();
    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    const mounted = harness.mountWindow("graph-polish-1");
    await flushMicrotasks();

    // 1. UI minimalism: Header actions hold Back, Forward, Refresh, Export (no duplicate Fit);
    //    toolbar holds canvas controls Fit, +, -, Pause, Unpin all (no duplicate Refresh).
    const headerLabels = mounted.headerState.actions.map((btn) => btn.getAttribute("aria-label"));
    assert.deepEqual(headerLabels, [
        "Navigate back (Alt+Left)",
        "Navigate forward (Alt+Right)",
        "Reload graph from index",
        "Export graph as PNG or SVG",
    ]);
    const toolbarEl = findAllDescendants(
        mounted.container,
        (element) => element.classList?.contains("app-graph-toolbar")
    )[0];
    assert.ok(toolbarEl);
    const toolbarButtons = findAllDescendants(
        toolbarEl,
        (element) => element.tagName === "BUTTON"
    );
    assert.equal(
        toolbarButtons.some((btn) => btn.getAttribute?.("aria-label") === "Reload graph from index"),
        false,
        "toolbar must not duplicate the header Refresh button"
    );
    assert.equal(
        toolbarButtons.some((btn) => btn.getAttribute?.("aria-label") === "Fit graph to window (F)"),
        true,
        "toolbar must retain canvas Fit button"
    );

    // 2. Inspector drawer adopts createKeyValueList (.skit-kv-list.skit-kv-list-compact).
    const inspectorRoot = mounted.drawers.right.get("inspector").container;
    assert.equal(
        findAllDescendants(
            inspectorRoot,
            (element) =>
                element.tagName === "DL" &&
                element.classList?.contains("skit-kv-list") &&
                element.classList?.contains("skit-kv-list-compact")
        ).length > 0,
        true,
        "inspector summary must adopt createKeyValueList"
    );

    // 3. Settings -> Graph adopts createSection (3 sections), createBadge, createField, createSelect, createInput, createToggle.
    const settingsContainer = harness.documentObject.createElement("div");
    const unmountSettings = harness.getRegisteredSettingsSection().mount(settingsContainer);
    t.after(() => unmountSettings());

    const sectionTitles = findAllDescendants(
        settingsContainer,
        (element) => element.classList?.contains("skit-section-title")
    ).map((node) => node.textContent);
    assert.deepEqual(sectionTitles, ["Mode and layout", "Physics and canvas", "Visibility"]);
    const graphScopeBadge = settingsContainer.querySelector('[data-settings-scope-badge="device"]');
    assert.equal(
        graphScopeBadge !== null && graphScopeBadge.classList.contains("skit-badge"),
        true,
        "Settings -> Graph scope indicator must adopt createBadge"
    );
    assert.ok(
        findAllDescendants(settingsContainer, (el) => el.classList?.contains("skit-field")).length >= 11,
        "Settings -> Graph must wrap select and numeric inputs in createField"
    );
    assert.ok(
        findAllDescendants(settingsContainer, (el) => el.classList?.contains("skit-select")).length >= 4
    );
    assert.ok(
        findAllDescendants(settingsContainer, (el) => el.classList?.contains("skit-input")).length >= 7
    );
    const orphansSwitch = findAllDescendants(
        settingsContainer,
        (el) => el.id === "settings-graph-show-orphans"
    )[0];
    assert.ok(orphansSwitch);
    assert.equal(orphansSwitch.getAttribute("role"), "switch", "visibility preferences must adopt createToggle");
    orphansSwitch.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(harness.configStore.show_orphans, false, "clicking createToggle must persist preference");

    // 4. Empty overlay adopts createEmptyState and degraded banner adopts createBanner + logs graph.index_degraded & graph.truncated.
    harness.setGraphResponder(async (request) => {
        const graph = makeFixtureGraph(request.centerEntityId ?? null, request.maxHops ?? null);
        return { ...graph, indexStatus: "degraded", totalEntityCount: 5000, truncated: true };
    });
    const refreshHeaderBtn = mounted.headerState.actions[2];
    refreshHeaderBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const bannerEl = findAllDescendants(
        mounted.container,
        (element) => element.classList?.contains("app-graph-banner")
    )[0];
    assert.equal(bannerEl.hidden, false);
    assert.equal(
        findAllDescendants(bannerEl, (el) => el.classList?.contains("skit-banner-warn")).length,
        1,
        "degraded banner must adopt createBanner"
    );
    assert.equal(
        harness.logEntries.some(
            (entry) => entry.event === "graph.index_degraded" && entry.fields.indexStatus === "degraded"
        ),
        true,
        "degraded graph snapshot must emit graph.index_degraded"
    );
    assert.equal(
        harness.logEntries.some(
            (entry) =>
                entry.event === "graph.truncated" &&
                entry.fields.mode === "global" &&
                entry.fields.totalEntityCount === 5000
        ),
        true,
        "truncated graph snapshot must emit graph.truncated"
    );

    harness.setVaultOpen(false);
    refreshHeaderBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const emptyOverlayEl = findAllDescendants(
        mounted.container,
        (element) => element.classList?.contains("app-graph-empty-overlay")
    )[0];
    assert.equal(emptyOverlayEl.hidden, false);
    assert.equal(
        findAllDescendants(emptyOverlayEl, (el) => el.classList?.contains("skit-empty-state")).length,
        1,
        "empty graph overlay must adopt createEmptyState"
    );

    // 5. Failed PNG and SVG exports emit graph.export_failed via context.log.
    harness.setVaultOpen(true);
    harness.setGraphResponder(async (request) =>
        makeFixtureGraph(request.centerEntityId ?? null, request.maxHops ?? null)
    );
    refreshHeaderBtn.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const origBlob = harness.context.globalObject.Blob;
    const origUrl = harness.context.globalObject.URL;
    const origCopyText = harness.context.shell.copyText;
    harness.context.globalObject.Blob = undefined;
    harness.context.globalObject.URL = undefined;
    harness.context.shell.copyText = async () => false;

    const exportHeaderBtn = mounted.headerState.actions[3];
    exportHeaderBtn.dispatchEvent({ type: "click" });
    const exportMenu = harness.contextMenus.at(-1);
    const pngItem = exportMenu.items.find((item) => item.label === "Export as PNG");
    const svgItem = exportMenu.items.find((item) => item.label === "Export as SVG");
    assert.ok(pngItem && svgItem);
    pngItem.onSelect();
    svgItem.onSelect();
    await flushMicrotasks();

    harness.context.globalObject.Blob = origBlob;
    harness.context.globalObject.URL = origUrl;
    harness.context.shell.copyText = origCopyText;

    assert.equal(
        harness.logEntries.some(
            (entry) => entry.event === "graph.export_failed" && entry.fields.format === "png"
        ),
        true,
        "unavailable PNG export must emit graph.export_failed"
    );
    assert.equal(
        harness.logEntries.some(
            (entry) => entry.event === "graph.export_failed" && entry.fields.format === "svg"
        ),
        true,
        "unavailable SVG export must emit graph.export_failed"
    );
});

test("graph_canvas_render uses deterministic ASCII Base62 ID ordering, reuses frame scratch arrays, and caches measureText with theme/font invalidation", () => {
    // 1. Equal-priority colliding labels resolve by deterministic ASCII code-unit order ("0" < "A" < "Z" < "a"), not ICU localeCompare.
    const viewport = { height: 600, width: 800 };
    const collidingEqualPriority = [
        {
            alpha: 1,
            emphasis: false,
            height: 15,
            id: "aLower0001",
            label: "Lowercase a",
            priority: 10,
            radiusPx: 5,
            screenX: 200,
            screenY: 200,
            width: 80,
        },
        {
            alpha: 1,
            emphasis: false,
            height: 15,
            id: "ZUpper0001",
            label: "Uppercase Z",
            priority: 10,
            radiusPx: 5,
            screenX: 202,
            screenY: 200,
            width: 80,
        },
    ];
    const winningColliding = selectVisibleLabels(collidingEqualPriority, viewport);
    assert.deepEqual(
        winningColliding.map((item) => item.id),
        ["ZUpper0001"],
        "ASCII ordering must place uppercase Base62 ID 'ZUpper0001' before lowercase 'aLower0001'"
    );

    const nonCollidingEqualPriority = [
        { ...collidingEqualPriority[0], id: "aNode00001", screenX: 100, screenY: 100 },
        { ...collidingEqualPriority[0], id: "ZNode00002", screenX: 300, screenY: 100 },
        { ...collidingEqualPriority[0], id: "ANode00003", screenX: 500, screenY: 100 },
        { ...collidingEqualPriority[0], id: "0Node00004", screenX: 700, screenY: 100 },
    ];
    assert.deepEqual(
        selectVisibleLabels(nonCollidingEqualPriority, viewport).map((item) => item.id),
        ["0Node00004", "ANode00003", "ZNode00002", "aNode00001"],
        "selectVisibleLabels must preserve exact ASCII order across Base62 digit/uppercase/lowercase IDs"
    );

    // 2. drawNodesAndLabels reuses persistent scratch buffers and caches context2d.measureText widths across frames, clearing on theme/font change.
    const viewModel = buildGraphViewModel(makeFixtureGraph(), createDefaultWindowState());
    const layout = createLayoutState("global");
    syncLayoutWithViewModel(layout, viewModel.nodes, viewModel.edges, "global", {
        preservePositions: false,
    });
    for (let index = 0; index < layout.nodes.length; index += 1) {
        layout.nodes[index].x = (index - 1) * 180;
        layout.nodes[index].y = 0;
    }

    let measureTextCalls = 0;
    const mockContext = /** @type {any} */ ({
        arc() {},
        beginPath() {},
        closePath() {},
        fill() {},
        fillRect() {},
        fillStyle: "",
        fillText() {},
        font: "",
        globalAlpha: 1,
        lineTo() {},
        lineWidth: 1,
        measureText(text) {
            measureTextCalls += 1;
            return { width: String(text).length * 7 };
        },
        moveTo() {},
        restore() {},
        save() {},
        setLineDash() {},
        stroke() {},
        strokeStyle: "",
        textAlign: "center",
        textBaseline: "top",
    });

    const scratch = createNodeRenderScratch();
    const darkPalette = readGraphThemePalette(null, null, {
        readThemeSnapshot: () => ({
            theme: "dark",
            tokens: { fontSans: "Inter, sans-serif" },
        }),
    });
    const baseDrawParams = {
        activePath: null,
        camera: { x: 0, y: 0, zoom: 1.2 },
        focusNeighbors: null,
        focusNodeId: null,
        hoveredNodeId: viewModel.nodes[0].id,
        labelZoomPct: 62,
        layout,
        palette: darkPalette,
        scratch,
        searchHighlightActive: false,
        searchMatchSet: null,
        selectedNodeId: null,
        showLabels: true,
        topHubIds: new Set(),
        viewModel,
        viewport,
    };

    drawNodesAndLabels(mockContext, baseDrawParams);
    const firstFrameMeasureCalls = measureTextCalls;
    assert.equal(
        firstFrameMeasureCalls,
        viewModel.nodes.length,
        "first frame must measure each visible label exactly once (including emphasis pills)"
    );
    const dimmedArrayRef = scratch.dimmedNodes;
    const normalArrayRef = scratch.normalNodes;
    const labelCandidatesRef = scratch.labelCandidates;
    const firstProjectedSlotRef = scratch.projectedPool[0];
    const firstLabelSlotRef = scratch.labelPool[0];

    drawNodesAndLabels(mockContext, baseDrawParams);
    drawNodesAndLabels(mockContext, baseDrawParams);
    assert.equal(
        measureTextCalls,
        firstFrameMeasureCalls,
        "subsequent frames with unchanged theme/font must reuse cached measureText widths with zero new calls"
    );
    assert.equal(scratch.dimmedNodes === dimmedArrayRef, true);
    assert.equal(scratch.normalNodes === normalArrayRef, true);
    assert.equal(scratch.labelCandidates === labelCandidatesRef, true);
    assert.equal(scratch.projectedPool[0] === firstProjectedSlotRef, true);
    assert.equal(scratch.labelPool[0] === firstLabelSlotRef, true);

    // Changing font invalidates the measureText cache and re-measures once.
    const altFontPalette = readGraphThemePalette(null, null, {
        readThemeSnapshot: () => ({
            theme: "dark",
            tokens: { fontSans: "IBM Plex Sans, sans-serif" },
        }),
    });
    drawNodesAndLabels(mockContext, { ...baseDrawParams, palette: altFontPalette });
    const afterFontChangeCalls = measureTextCalls;
    assert.equal(
        afterFontChangeCalls,
        firstFrameMeasureCalls + viewModel.nodes.length,
        "changing palette font must clear measureText cache and re-measure visible labels"
    );
    drawNodesAndLabels(mockContext, { ...baseDrawParams, palette: altFontPalette });
    assert.equal(
        measureTextCalls,
        afterFontChangeCalls,
        "subsequent frame after font change must reuse newly cached measureText widths"
    );

    // Changing theme also invalidates the measureText cache.
    const lightPalette = readGraphThemePalette(null, null, {
        readThemeSnapshot: () => ({
            theme: "light",
            tokens: { fontSans: "IBM Plex Sans, sans-serif" },
        }),
    });
    drawNodesAndLabels(mockContext, { ...baseDrawParams, palette: lightPalette });
    assert.equal(
        measureTextCalls,
        afterFontChangeCalls + viewModel.nodes.length,
        "changing palette theme must clear measureText cache"
    );
});

test("app-graph adopts bubble switches everywhere, coalesces/cancels ResizeObserver rAF, cleans remounts and export revoke timers, trims hidden backing store, sanitizes warnings, and emits trace spans", async (t) => {
    let resizeCallback = null;
    const rafMap = new Map();
    let nextRafId = 1;
    const cancelledRafs = [];
    const traceEvents = [];
    const warnEvents = [];
    const blobCreates = [];
    const blobRevokes = [];
    const activeTimers = new Map();
    let nextTimerId = 1;
    let bodyAppendCount = 0;

    const harness = createFakeGraphHarness();
    harness.context.globalObject.ResizeObserver = class {
        constructor(callback) {
            resizeCallback = callback;
        }
        disconnect() {}
        observe() {}
    };
    harness.context.globalObject.requestAnimationFrame = (callback) => {
        const id = nextRafId;
        nextRafId += 1;
        rafMap.set(id, callback);
        return id;
    };
    harness.context.globalObject.cancelAnimationFrame = (id) => {
        cancelledRafs.push(id);
        rafMap.delete(id);
    };
    harness.context.globalObject.Blob = Blob;
    harness.context.globalObject.URL = {
        createObjectURL(blob) {
            blobCreates.push(blob.type);
            return `blob:graph-${blobCreates.length}`;
        },
        revokeObjectURL(url) {
            blobRevokes.push(url);
        },
    };
    harness.context.globalObject.setTimeout = (callback, delayMs) => {
        const id = nextTimerId;
        nextTimerId += 1;
        activeTimers.set(id, { callback, delayMs });
        return id;
    };
    harness.context.globalObject.clearTimeout = (id) => {
        activeTimers.delete(id);
    };
    harness.context.log = {
        debug: async () => ({ recorded: false }),
        error: async () => ({ recorded: false }),
        info: async () => ({ recorded: false }),
        trace: async (event, fields = {}) => {
            traceEvents.push({ event, fields });
            return { recorded: true };
        },
        warn: async (event, fields = {}, message = null) => {
            warnEvents.push({ event, fields, message });
            return { recorded: true };
        },
    };
    const origBodyAppend = harness.documentObject.body.appendChild.bind(harness.documentObject.body);
    harness.documentObject.body.appendChild = (node) => {
        if (node?.tagName === "A") {
            bodyAppendCount += 1;
        }
        return origBodyAppend(node);
    };

    const pluginHandle = await activateAppGraph(harness.context);
    t.after(() => {
        pluginHandle.dispose();
        disposePluginRuntime();
    });

    // 1. Settings fallback toggle (without context.ui) uses <button role="switch" class="skit-toggle">.
    const settingsContainer = harness.documentObject.createElement("div");
    const unmountSettings = harness.getRegisteredSettingsSection().mount(settingsContainer);
    t.after(() => unmountSettings());
    const orphansSettingsToggle = findAllDescendants(
        settingsContainer,
        (el) => el.id === "settings-graph-show-orphans"
    )[0];
    assert.ok(orphansSettingsToggle);
    assert.equal(orphansSettingsToggle.tagName, "BUTTON");
    assert.equal(orphansSettingsToggle.getAttribute("role"), "switch");
    assert.equal(orphansSettingsToggle.classList.contains("skit-toggle"), true);

    // 2. Preference save failure sanitizes raw error.message in warn log.
    const originalSettingsSet = harness.context.settings.set;
    harness.context.settings.set = async () => {
        const failure = new Error("Failed writing /Users/secret/graph.json");
        /** @type {any} */ (failure).code = "storage_denied";
        throw failure;
    };
    orphansSettingsToggle.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    harness.context.settings.set = originalSettingsSet;
    const prefWarn = warnEvents.find((entry) => entry.event === "graph.preference_save_failed");
    assert.ok(prefWarn !== undefined);
    assert.equal(prefWarn.fields.code, "storage_denied");
    assert.equal(JSON.stringify(prefWarn.fields).includes("/Users/secret"), false);

    // 3. Filters drawer renders all 6 visibility toggles as role="switch" bubble toggles (0 raw checkboxes).
    const firstMount = harness.mountWindow("graph-reused-id");
    await flushMicrotasks();
    const filtersRoot = firstMount.drawers.left.get("filters").container;
    const rawCheckboxes = findAllDescendants(
        filtersRoot,
        (el) => el.tagName === "INPUT" && el.type === "checkbox"
    );
    assert.equal(rawCheckboxes.length, 0, "graph_drawer_filters must not render raw checkbox inputs");
    const filterSwitches = findAllDescendants(
        filtersRoot,
        (el) => el.getAttribute?.("role") === "switch" && el.classList?.contains("skit-toggle")
    );
    assert.equal(filterSwitches.length, 6, "all 6 visibility controls must use bubble switches");

    // 4. graph.load and graph.layout_settle trace spans are emitted with duration_ms & node/edge counts.
    assert.equal(
        traceEvents.some(
            (entry) =>
                entry.event === "graph.load" &&
                typeof entry.fields.duration_ms === "number" &&
                typeof entry.fields.node_count === "number" &&
                typeof entry.fields.edge_count === "number"
        ),
        true,
        "graph data load must emit graph.load trace span"
    );
    assert.equal(
        traceEvents.some(
            (entry) =>
                entry.event === "graph.layout_settle" &&
                typeof entry.fields.duration_ms === "number" &&
                typeof entry.fields.node_count === "number"
        ),
        true,
        "graph layout settle must emit graph.layout_settle trace span"
    );

    // 5. Remounting same windowId disposes previous pane cleanly.
    const secondMount = harness.mountWindow("graph-reused-id");
    await flushMicrotasks();
    assert.equal(
        firstMount.headerState.actions.length,
        0,
        "remounting same windowId must dispose existing pane"
    );

    // 6. Export attaches anchor to document.body, emits graph.export trace span, and cleans up revoke timer on dispose.
    const exportBtn = secondMount.headerState.actions[3];
    exportBtn.dispatchEvent({ type: "click" });
    const exportMenu = harness.contextMenus.at(-1);
    const svgExportItem = exportMenu.items.find((item) => item?.label?.includes("SVG"));
    assert.ok(svgExportItem);
    svgExportItem.onSelect();
    await flushMicrotasks();
    assert.equal(bodyAppendCount >= 1, true, "export download must attach anchor to document.body");
    assert.equal(
        traceEvents.some(
            (entry) =>
                entry.event === "graph.export" &&
                entry.fields.format === "svg" &&
                typeof entry.fields.duration_ms === "number" &&
                typeof entry.fields.node_count === "number"
        ),
        true,
        "SVG export must emit graph.export trace span"
    );
    assert.equal(blobRevokes.length, 0, "blob revoke must be deferred while pane is alive");

    // 7. ResizeObserver rAF cancelled on trimMemory, and hidden pane trim releases backing store.
    resizeCallback?.();
    assert.equal(rafMap.size >= 1, true);
    const canvas = findAllDescendants(secondMount.container, (el) => el.tagName === "CANVAS")[0];
    canvas.width = 400;
    canvas.height = 300;
    secondMount.container.dispatchEvent({
        detail: { visible: false },
        type: "stratomicon:tile-visibility",
    });
    pluginHandle.trimMemory();
    assert.equal(canvas.width, 0, "trimMemory on hidden graph pane must release canvas backing store");
    assert.equal(cancelledRafs.length >= 1, true, "hiding/trimming must cancel pending rAF handles");

    // Disposing pane flushes pending export revoke timer cleanly.
    secondMount.disposeWindow();
    assert.equal(blobRevokes.length, 1, "pane disposal must cancel timer and revoke pending export blob URL");
});
