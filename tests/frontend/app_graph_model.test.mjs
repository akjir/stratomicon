// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure unit tests for `app-graph` theme palette derivation, state codecs, multi-facet filtering,
 * custom directive/tag/folder/stub/orphan color and filter groups, and force-directed layout.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { UI_THEME_PALETTES } from "../../frontend/stratomicon-ui/theme_helpers.js";
import {
    buildGraphExportFileName,
    buildGraphSvgString,
} from "../../plugins/core/app-graph/ui/graph_export.js";
import { createGraphHistoryStack } from "../../plugins/core/app-graph/ui/graph_history.js";
import {
    MAX_CAMERA_ZOOM,
    MIN_CAMERA_ZOOM,
    computeNodeRadius,
    computeNodeScreenRadius,
    createInitialCamera,
    createLayoutState,
    fitCameraToBounds,
    hitTestNode,
    scatterLayoutNodes,
    screenToWorld,
    setLayoutNodePosition,
    settleLayoutSynchronously,
    syncLayoutWithViewModel,
    trimLayoutScratchBuffers,
    unpinAllLayoutNodes,
    updateLayoutPhysicsConfig,
    worldToScreen,
    zoomCameraAtScreenPoint,
} from "../../plugins/core/app-graph/ui/graph_layout.js";
import {
    DEFAULT_GRAPH_PREFERENCES,
    MAX_GROUP_PRESETS,
    MAX_PINNED_NODES_PER_WINDOW,
    ROOT_FOLDER_SENTINEL,
    applyGroupPresetToState,
    buildGraphViewModel,
    clampLocalHops,
    collectRequiredSelectFields,
    createColorGroupRule,
    createDefaultWindowState,
    createGroupPreset,
    extractFolderPath,
    extractNodeTags,
    hasActiveGraphFilters,
    matchesFolderPrefix,
    matchesTagPrefix,
    moveColorGroupRule,
    normalizeGraphPreferences,
    normalizeGraphPresetCatalog,
    normalizeTagString,
    normalizeWindowState,
    resetGraphFilters,
    serializeWindowState,
    updateColorGroupRule,
} from "../../plugins/core/app-graph/ui/graph_model.js";
import { findShortestGraphPath } from "../../plugins/core/app-graph/ui/graph_path.js";
import {
    GRAPH_DEFAULT_PRESET_SETTINGS_KEY,
    GRAPH_PRESETS_SETTINGS_KEY,
    deserializeGraphPresetsRecord,
    serializeGraphPresetsRecord,
} from "../../plugins/core/app-graph/ui/graph_presets.js";
import {
    matchesParsedGraphQuery,
    parseGraphSearchQuery,
} from "../../plugins/core/app-graph/ui/graph_query.js";
import { resolveEntityIdFromTransferData } from "../../plugins/core/app-graph/ui/graph_shell_interactions.js";
import {
    GRAPH_COLOR_SLOTS,
    isReducedMotionActive,
    normalizeGraphColorSlot,
    readGraphThemePalette,
    withResolvedAlpha,
} from "../../plugins/core/app-graph/ui/graph_theme.js";

function makeSampleGraph() {
    return {
        centerEntityId: null,
        edges: [
            {
                hasFieldRef: false,
                hasInline: true,
                sourceId: "4aLpHa0001",
                targetId: "4bEtA00002",
                weight: 2,
            },
            {
                hasFieldRef: true,
                hasInline: false,
                sourceId: "4aLpHa0001",
                targetId: "4sTuB00003",
                weight: 1,
            },
        ],
        indexStatus: "current",
        maxHops: null,
        nodes: [
            {
                blockCount: 4,
                directive: "document",
                fields: [
                    {
                        arguments: [
                            { kind: "quoted", value: "#Project/Alpha" },
                            { kind: "quoted", value: "architecture" },
                        ],
                        kind: "field",
                        name: "tags",
                    },
                ],
                hopDistance: null,
                id: "4aLpHa0001",
                incomingLinkCount: 0,
                outgoingLinkCount: 2,
                relativePath: "projects/alpha/overview.nom",
                titlePlain: "Alpha overview",
            },
            {
                blockCount: 2,
                directive: "note",
                fields: [
                    {
                        arguments: [{ kind: "quoted", value: "project/alpha/specs" }],
                        kind: "field",
                        name: "tags",
                    },
                ],
                hopDistance: null,
                id: "4bEtA00002",
                incomingLinkCount: 1,
                outgoingLinkCount: 0,
                relativePath: "projects/alpha/spec.nom",
                titlePlain: "Alpha spec",
            },
            {
                blockCount: 0,
                directive: "document",
                fields: [],
                hopDistance: null,
                id: "4sTuB00003",
                incomingLinkCount: 1,
                outgoingLinkCount: 0,
                relativePath: "Stub target.nom",
                titlePlain: "Stub target",
            },
            {
                blockCount: 3,
                directive: "reference",
                fields: [
                    {
                        arguments: [{ kind: "quoted", value: "archive" }],
                        kind: "field",
                        name: "tags",
                    },
                ],
                hopDistance: null,
                id: "4oRpH00004",
                incomingLinkCount: 0,
                outgoingLinkCount: 0,
                relativePath: "archive/island.nom",
                titlePlain: "Orphan island",
            },
            {
                blockCount: 0,
                directive: "document",
                fields: [],
                hopDistance: null,
                id: "4oRsT00005",
                incomingLinkCount: 0,
                outgoingLinkCount: 0,
                relativePath: "Empty orphan.nom",
                titlePlain: "",
            },
        ],
        totalEdgeCount: 2,
        totalEntityCount: 5,
        truncated: false,
        unresolvedLinkCount: 3,
    };
}

test("graph_theme derives all 9 semantic color slots from live STRAT-UI Tier 2 tokens without literals", () => {
    const fakeUiTheme = {
        readThemeSnapshot() {
            return {
                theme: "dark",
                tokens: {
                    accent: UI_THEME_PALETTES.dark["--accent"],
                    accentSoft: UI_THEME_PALETTES.dark["--accent-soft"],
                    bg: UI_THEME_PALETTES.dark["--bg"],
                    border: UI_THEME_PALETTES.dark["--border"],
                    borderSubtle: UI_THEME_PALETTES.dark["--border-subtle"],
                    danger: UI_THEME_PALETTES.dark["--danger"],
                    fontMono: UI_THEME_PALETTES.dark["--font-mono"],
                    fontSans: UI_THEME_PALETTES.dark["--font-sans"],
                    onAccent: UI_THEME_PALETTES.dark["--on-accent"],
                    success: UI_THEME_PALETTES.dark["--success"],
                    surface: UI_THEME_PALETTES.dark["--surface"],
                    surfaceAlt: UI_THEME_PALETTES.dark["--surface-alt"],
                    template: UI_THEME_PALETTES.dark["--template"],
                    text: UI_THEME_PALETTES.dark["--text"],
                    textMuted: UI_THEME_PALETTES.dark["--text-muted"],
                    warn: UI_THEME_PALETTES.dark["--warn"],
                    workspaceBg: UI_THEME_PALETTES.dark["--bg"],
                },
            };
        },
    };

    const palette = readGraphThemePalette(null, {}, fakeUiTheme);
    assert.equal(palette.theme, "dark");
    assert.equal(palette.slots.accent, UI_THEME_PALETTES.dark["--accent"]);
    assert.match(palette.slots.neutral, /^rgb\(\d+, \d+, \d+\)$/);
    assert.match(palette.nodeFill, /^rgb\(\d+, \d+, \d+\)$/);
    assert.match(palette.edgeColor, /^rgb\(\d+, \d+, \d+\)$/);
    assert.match(palette.edgeNormalColor, /^rgba\(\d+, \d+, \d+, [0-9.]+\)$/);
    assert.match(palette.edgeDimmedColor, /^rgba\(\d+, \d+, \d+, [0-9.]+\)$/);
    assert.match(palette.edgeIncidentColor, /^rgba\(\d+, \d+, \d+, [0-9.]+\)$/);
    assert.match(palette.slots.teal, /^rgb\(\d+, \d+, \d+\)$/);
    assert.match(palette.slots.rose, /^rgb\(\d+, \d+, \d+\)$/);
    assert.match(palette.slots.olive, /^rgb\(\d+, \d+, \d+\)$/);
    assert.equal(GRAPH_COLOR_SLOTS.length, 8);
    assert.equal(normalizeGraphColorSlot("teal"), "teal");
    assert.equal(normalizeGraphColorSlot("invalid-slot", "warn"), "warn");
    assert.equal(withResolvedAlpha("#5e9ff8", 0.5), "rgba(94, 159, 248, 0.500)");

    const reducedDocument = {
        documentElement: { getAttribute: (name) => (name === "data-motion" ? "reduce" : null) },
    };
    assert.equal(isReducedMotionActive(reducedDocument, {}), true);
    const noPrefDocument = {
        documentElement: {
            getAttribute: (name) => (name === "data-motion" ? "no-preference" : null),
        },
    };
    assert.equal(
        isReducedMotionActive(noPrefDocument, { matchMedia: () => ({ matches: true }) }),
        false
    );
});

test("graph_model preferences, window state codecs, tag/folder helpers, and stub/orphan classification", () => {
    assert.equal(clampLocalHops(0), 1);
    assert.equal(clampLocalHops(99), 5);
    assert.equal(clampLocalHops("3"), 3);

    const preferences = normalizeGraphPreferences({
        center_gravity_pct: 120,
        color_by: "folder",
        default_layout_mode: "radial",
        default_local_hops: 3,
        default_mode: "local",
        edge_opacity_pct: 80,
        label_zoom_pct: 45,
        link_distance: 96,
        max_nodes: 1500,
        node_scale_pct: 115,
        repulsion_pct: 140,
        show_arrows: true,
        show_labels: false,
        show_orphans: false,
        show_stubs: true,
    });
    assert.deepEqual(preferences, {
        centerGravityPct: 120,
        colorBy: "folder",
        defaultLayoutMode: "radial",
        defaultLocalHops: 3,
        defaultMode: "local",
        edgeOpacityPct: 80,
        labelZoomPct: 45,
        linkDistance: 96,
        maxNodes: 1500,
        nodeScalePct: 115,
        repulsionPct: 140,
        showArrows: true,
        showLabels: false,
        showOrphans: false,
        showStubs: true,
    });

    assert.equal(normalizeTagString("  ##Project / Alpha / "), "Project/Alpha");
    assert.equal(normalizeTagString("bad\u0000tag"), "");
    assert.equal(extractFolderPath("projects/alpha/doc.nom"), "projects/alpha");
    assert.equal(extractFolderPath("root-doc.nom"), "");
    assert.equal(matchesTagPrefix(["project/alpha/specs"], "project/alpha"), true);
    assert.equal(matchesTagPrefix(["project/alphabet"], "project/alpha"), false);
    assert.equal(matchesFolderPrefix("", ROOT_FOLDER_SENTINEL), true);
    assert.equal(matchesFolderPrefix("projects", ROOT_FOLDER_SENTINEL), false);
    assert.equal(matchesFolderPrefix("projects/alpha/sub", "projects/alpha"), true);
    assert.equal(matchesFolderPrefix("projects/alphabet", "projects/alpha"), false);

    const tags = extractNodeTags([
        {
            arguments: [
                { kind: "quoted", value: "#Work/Plan" },
                { kind: "quoted", value: "work/plan" },
                { kind: "quoted", value: "focus" },
            ],
            kind: "field",
            name: "tags",
        },
    ]);
    assert.deepEqual(tags, ["Work/Plan", "focus"]);

    assert.equal(DEFAULT_GRAPH_PREFERENCES.colorBy, "custom");

    const initial = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES, {
        centerEntityId: "4aLpHa0001",
        mode: "local",
    });
    assert.equal(initial.mode, "local");
    assert.equal(initial.colorBy, "custom");
    assert.equal(initial.pinnedCenterEntityId, "4aLpHa0001");
    assert.equal(initial.followFocused, false);

    const groupRule = createColorGroupRule(
        { colorToken: "template", kind: "tag", value: "#project/alpha" },
        0
    );
    const secondSameTickRule = createColorGroupRule(
        { colorToken: "warn", kind: "tag", value: "#project/beta" },
        0
    );
    assert.ok(groupRule && secondSameTickRule);
    assert.notEqual(
        groupRule.id,
        secondSameTickRule.id,
        "Auto-generated custom group IDs must stay unique even within the same millisecond"
    );
    initial.colorGroups.push(groupRule);
    initial.soloGroupId = groupRule.id;

    const restored = normalizeWindowState(serializeWindowState(initial), DEFAULT_GRAPH_PREFERENCES);
    assert.equal(restored.mode, "local");
    assert.equal(restored.colorGroups.length, 1);
    assert.equal(restored.colorGroups[0].value, "project/alpha");
    assert.equal(restored.soloGroupId, groupRule.id);

    // Duplicate IDs in persisted state must be deduplicated cleanly.
    const deduplicated = normalizeWindowState(
        {
            colorGroups: [
                { colorToken: "accent", id: "dup-id", kind: "stub" },
                { colorToken: "warn", id: "dup-id", kind: "orphan" },
            ],
        },
        DEFAULT_GRAPH_PREFERENCES
    );
    assert.equal(deduplicated.colorGroups.length, 2);
    assert.notEqual(deduplicated.colorGroups[0].id, deduplicated.colorGroups[1].id);
});

test("buildGraphViewModel filters by directive, hierarchical tag, folder, stubs, orphans, link type, and custom groups", () => {
    const rawGraph = makeSampleGraph();
    const baseState = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES);

    const fullView = buildGraphViewModel(rawGraph, baseState);
    assert.equal(fullView.nodes.length, 5);
    assert.equal(fullView.edges.length, 2);
    assert.equal(
        fullView.nodeById.get("4aLpHa0001")?.colorSlot,
        "neutral",
        "Default neutral/custom mode must render ungrouped nodes in neutral tone instead of blue accent"
    );
    assert.equal(fullView.facets.stubCount, 2);
    assert.equal(fullView.facets.orphanCount, 2);
    assert.equal(fullView.facets.orphanStubCount, 1);
    assert.equal(fullView.facets.connectedCount, 3);
    assert.equal(fullView.facets.unresolvedLinkCount, 3);
    assert.equal(fullView.connectedComponentCount, 3);
    assert.equal(fullView.nodeById.get("4oRsT00005")?.displayLabel, "Empty orphan");
    assert.equal(fullView.nodeById.get("4oRsT00005")?.isStub, true);
    assert.equal(fullView.nodeById.get("4oRsT00005")?.isOrphan, true);

    // Hide stubs and orphans.
    const connectedPopulated = buildGraphViewModel(rawGraph, {
        ...baseState,
        showOrphans: false,
        showStubs: false,
    });
    assert.deepEqual(
        connectedPopulated.nodes.map((node) => node.id),
        ["4aLpHa0001", "4bEtA00002"]
    );
    assert.equal(connectedPopulated.edges.length, 1);
    assert.equal(connectedPopulated.facets.stubCount, 2);
    assert.equal(connectedPopulated.facets.orphanCount, 2);

    // Filter hierarchical tag prefix `project/alpha` matches both `Project/Alpha` and `project/alpha/specs`.
    const tagFiltered = buildGraphViewModel(rawGraph, {
        ...baseState,
        tagFilter: "project/alpha",
    });
    assert.deepEqual(
        tagFiltered.nodes.map((node) => node.id),
        ["4aLpHa0001", "4bEtA00002"]
    );

    // Filter root folder sentinel `"/"` matches only root-level files.
    const rootFolderFiltered = buildGraphViewModel(rawGraph, {
        ...baseState,
        folderFilter: ROOT_FOLDER_SENTINEL,
    });
    assert.deepEqual(
        rootFolderFiltered.nodes.map((node) => node.id),
        ["4sTuB00003", "4oRsT00005"]
    );

    // Hide field_ref links while keeping inline links.
    const inlineOnly = buildGraphViewModel(rawGraph, {
        ...baseState,
        showFieldRefLinks: false,
    });
    assert.equal(inlineOnly.edges.length, 1);
    assert.equal(inlineOnly.edges[0].targetId, "4bEtA00002");

    // Ordered custom color & filter groups: first matching rule wins, hide/solo filters nodes.
    const stubRule = createColorGroupRule(
        { colorToken: "warn", id: "grp-stub", kind: "stub" },
        0
    );
    const projectRule = createColorGroupRule(
        { colorToken: "success", id: "grp-proj", kind: "folder", value: "projects/alpha" },
        1
    );
    assert.ok(stubRule && projectRule);

    const customColored = buildGraphViewModel(rawGraph, {
        ...baseState,
        colorBy: "custom",
        colorGroups: [stubRule, projectRule],
    });
    assert.equal(customColored.nodeById.get("4sTuB00003")?.colorSlot, "warn");
    assert.equal(customColored.nodeById.get("4aLpHa0001")?.colorSlot, "success");
    assert.equal(customColored.nodeById.get("4oRpH00004")?.colorSlot, "neutral");

    // Solo custom group isolates matching nodes only.
    const soloView = buildGraphViewModel(rawGraph, {
        ...baseState,
        colorBy: "custom",
        colorGroups: [stubRule, projectRule],
        soloGroupId: "grp-proj",
    });
    assert.deepEqual(
        soloView.nodes.map((node) => node.id),
        ["4aLpHa0001", "4bEtA00002"]
    );
    assert.equal(hasActiveGraphFilters({ ...baseState, soloGroupId: "grp-proj" }), true);
    const reset = resetGraphFilters({
        ...baseState,
        colorGroups: [{ ...stubRule, visible: false }, projectRule],
        directiveFilter: "note",
        soloGroupId: "grp-proj",
    });
    assert.equal(hasActiveGraphFilters(reset), false);
    assert.equal(reset.colorGroups[0].visible, true);
});

test("graph_layout solves small exact and large Barnes-Hut graphs cleanly, preserves pins, and maps camera coordinates", () => {
    const rawGraph = makeSampleGraph();
    rawGraph.centerEntityId = "4aLpHa0001";
    rawGraph.nodes[0].hopDistance = 0;
    rawGraph.nodes[1].hopDistance = 1;
    rawGraph.nodes[2].hopDistance = 1;

    const viewModel = buildGraphViewModel(rawGraph, createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES));
    const localLayout = createLayoutState("local");
    syncLayoutWithViewModel(localLayout, viewModel.nodes, viewModel.edges, "local", {
        preservePositions: false,
    });

    const centerIndex = localLayout.nodeIndexById.get("4aLpHa0001");
    assert.ok(centerIndex !== undefined);
    assert.equal(localLayout.nodes[centerIndex].x, 0);
    assert.equal(localLayout.nodes[centerIndex].y, 0);

    const ticks = settleLayoutSynchronously(localLayout, 180);
    assert.ok(ticks > 0 && ticks <= 180);
    for (const node of localLayout.nodes) {
        assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
    }

    // Pin one node and ensure subsequent sync preserves coordinates and pinned status.
    localLayout.nodes[centerIndex].x = 42;
    localLayout.nodes[centerIndex].y = -18;
    localLayout.nodes[centerIndex].pinned = true;
    syncLayoutWithViewModel(localLayout, viewModel.nodes, viewModel.edges, "local", {
        preservePositions: true,
    });
    const preservedCenter = localLayout.nodes[localLayout.nodeIndexById.get("4aLpHa0001")];
    assert.equal(preservedCenter.x, 42);
    assert.equal(preservedCenter.y, -18);
    assert.equal(preservedCenter.pinned, true);

    // Camera transforms, cursor-anchored zoom, fit, and hit-testing.
    const viewport = { height: 600, width: 800 };
    const camera = fitCameraToBounds(localLayout, viewport);
    const screenPoint = worldToScreen(camera, viewport, preservedCenter.x, preservedCenter.y);
    const roundTrip = screenToWorld(camera, viewport, screenPoint.x, screenPoint.y);
    assert.ok(Math.abs(roundTrip.x - preservedCenter.x) < 1e-6);
    assert.ok(Math.abs(roundTrip.y - preservedCenter.y) < 1e-6);

    const hit = hitTestNode(localLayout, camera, viewport, screenPoint.x, screenPoint.y);
    assert.equal(hit?.id, "4aLpHa0001");

    const zoomCamera = createInitialCamera();
    const anchorBefore = screenToWorld(zoomCamera, viewport, 250, 180);
    zoomCameraAtScreenPoint(zoomCamera, viewport, 250, 180, 1.5);
    const anchorAfter = screenToWorld(zoomCamera, viewport, 250, 180);
    assert.ok(Math.abs(anchorBefore.x - anchorAfter.x) < 1e-6);
    assert.ok(Math.abs(anchorBefore.y - anchorAfter.y) < 1e-6);

    // Large graph (> 160 nodes) exercises Barnes-Hut quadtree repulsion without NaN/divergence.
    const largeNodes = Array.from({ length: 185 }, (_, index) => ({
        blockCount: index % 5 === 0 ? 0 : 2,
        directive: index % 2 === 0 ? "document" : "note",
        fields: [],
        hopDistance: null,
        id: `4nOdE${String(index).padStart(5, "0")}`,
        incomingLinkCount: index > 0 ? 1 : 0,
        outgoingLinkCount: index < 184 ? 1 : 0,
        relativePath: `bulk/node-${index}.nom`,
        titlePlain: `Node ${index}`,
    }));
    const largeEdges = Array.from({ length: 184 }, (_, index) => ({
        hasFieldRef: false,
        hasInline: true,
        sourceId: largeNodes[index].id,
        targetId: largeNodes[index + 1].id,
        weight: 1,
    }));
    const largeViewModel = buildGraphViewModel(
        {
            centerEntityId: null,
            edges: largeEdges,
            indexStatus: "current",
            maxHops: null,
            nodes: largeNodes,
            totalEdgeCount: largeEdges.length,
            totalEntityCount: largeNodes.length,
            truncated: false,
            unresolvedLinkCount: 0,
        },
        createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES)
    );
    const largeLayout = createLayoutState("global");
    syncLayoutWithViewModel(largeLayout, largeViewModel.nodes, largeViewModel.edges, "global", {
        preservePositions: false,
    });
    settleLayoutSynchronously(largeLayout, 40);
    for (const node of largeLayout.nodes) {
        assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
    }
    trimLayoutScratchBuffers(largeLayout);
});

test("graph_layout prevents blob collapse at 1200 nodes, separates coincident nodes, preserves dragged node, and aligns zoom hit-testing", () => {
    assert.ok(MAX_CAMERA_ZOOM >= 8.0, "Graph camera must support deep inspection zoom");
    assert.ok(MIN_CAMERA_ZOOM <= 0.1, "Graph camera must support wide overview zoom");

    // Screen radius grows sublinearly with zoom so zooming in opens clear spacing between nodes.
    const hubRadius = computeNodeRadius({ degree: 40, isCenter: false });
    const leafRadius = computeNodeRadius({ degree: 1, isCenter: false });
    assert.ok(hubRadius > leafRadius * 1.8, "Hubs must visually stand out over degree-1 leaves");
    assert.ok(
        computeNodeScreenRadius(leafRadius, 0.25) < 3.0,
        "Zoomed-out leaf circles must stay compact instead of forming overlapping blobs"
    );
    assert.ok(
        computeNodeScreenRadius(hubRadius, 0.25) > computeNodeScreenRadius(leafRadius, 0.25),
        "Hub size hierarchy must remain visible when zoomed out"
    );

    // Hit-testing at high zoom must respect the clamped screen radius rather than hitting empty air.
    const singleLayout = createLayoutState("global");
    singleLayout.nodes.push({
        degree: 64,
        hopDistance: null,
        id: "4hUb000001",
        isCenter: false,
        isOrphan: false,
        pinned: false,
        radius: computeNodeRadius({ degree: 64, isCenter: false }),
        velocityX: 0,
        velocityY: 0,
        x: 0,
        y: 0,
    });
    singleLayout.nodeIndexById.set("4hUb000001", 0);
    const highZoomCamera = { x: 0, y: 0, zoom: 7.0 };
    const viewport = { height: 600, width: 800 };
    const drawnScreenRadius = computeNodeScreenRadius(singleLayout.nodes[0].radius, highZoomCamera.zoom);
    const farOutsideMiss = hitTestNode(
        singleLayout,
        highZoomCamera,
        viewport,
        viewport.width * 0.5 + drawnScreenRadius + 14,
        viewport.height * 0.5
    );
    assert.equal(
        farOutsideMiss === null,
        true,
        "hitTestNode at high zoom must not hit empty air well outside the clamped visual circle"
    );

    // Coincident nodes in Barnes-Hut (> 160 nodes) must separate cleanly without skipping node 0.
    const coincidentNodes = Array.from({ length: 180 }, (_, index) => ({
        blockCount: 1,
        directive: "document",
        fields: [],
        hopDistance: null,
        id: `4cOiN${String(index).padStart(5, "0")}`,
        incomingLinkCount: 0,
        outgoingLinkCount: 0,
        relativePath: `c/${index}.nom`,
        titlePlain: `C${index}`,
    }));
    const coincidentView = buildGraphViewModel(
        {
            centerEntityId: null,
            edges: [],
            indexStatus: "current",
            maxHops: null,
            nodes: coincidentNodes,
            totalEdgeCount: 0,
            totalEntityCount: coincidentNodes.length,
            truncated: false,
            unresolvedLinkCount: 0,
        },
        createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES)
    );
    const coincidentLayout = createLayoutState("global");
    syncLayoutWithViewModel(coincidentLayout, coincidentView.nodes, coincidentView.edges, "global", {
        preservePositions: false,
    });
    // Force first 5 nodes to exact identical coordinates.
    for (let index = 0; index < 5; index += 1) {
        coincidentLayout.nodes[index].x = 10;
        coincidentLayout.nodes[index].y = 10;
    }
    settleLayoutSynchronously(coincidentLayout, 25);
    let coincidentPairs = 0;
    for (let first = 0; first < 5; first += 1) {
        for (let second = first + 1; second < 5; second += 1) {
            const distance = Math.hypot(
                coincidentLayout.nodes[first].x - coincidentLayout.nodes[second].x,
                coincidentLayout.nodes[first].y - coincidentLayout.nodes[second].y
            );
            if (distance < 1) {
                coincidentPairs += 1;
            }
        }
    }
    assert.equal(coincidentPairs, 0, "Coincident nodes in Barnes-Hut must repel and separate cleanly");

    // Dragged node must remain fixed during synchronous settle (reduced-motion drag regression).
    const draggedNode = coincidentLayout.nodes[0];
    draggedNode.x = 123.45;
    draggedNode.y = -67.89;
    coincidentLayout.alpha = 0.5;
    coincidentLayout.settled = false;
    settleLayoutSynchronously(coincidentLayout, 40, draggedNode.id);
    assert.equal(draggedNode.x, 123.45);
    assert.equal(draggedNode.y, -67.89);

    // Topology changes while paused must still mark layout reheated so mode switches warm up
    // and clicking Resume settles newly revealed nodes.
    coincidentLayout.paused = true;
    coincidentLayout.settled = true;
    coincidentLayout.alpha = 0;
    syncLayoutWithViewModel(
        coincidentLayout,
        coincidentView.nodes.slice(0, 10),
        [],
        "global",
        { preservePositions: false }
    );
    assert.equal(coincidentLayout.settled, false);
    assert.ok(coincidentLayout.alpha > 0.5);
    assert.equal(coincidentLayout.paused, true);

    // 1,200-node clustered graph (20 hubs with 55 leaves each + cross-cluster bridges + 80 orphans)
    // must spread cleanly with low pairwise circle overlap instead of collapsing into a dense blob.
    const clusterCount = 20;
    const leavesPerCluster = 55;
    const orphanCount = 80;
    const nodes = [];
    const edges = [];
    for (let cluster = 0; cluster < clusterCount; cluster += 1) {
        const hubId = `4hUb${String(cluster).padStart(6, "0")}`;
        nodes.push({
            blockCount: 4,
            directive: "document",
            fields: [],
            hopDistance: null,
            id: hubId,
            incomingLinkCount: leavesPerCluster,
            outgoingLinkCount: 2,
            relativePath: `hubs/hub-${cluster}.nom`,
            titlePlain: `Hub ${cluster}`,
        });
        for (let leaf = 0; leaf < leavesPerCluster; leaf += 1) {
            const leafId = `4lEf${String(cluster * leavesPerCluster + leaf).padStart(6, "0")}`;
            nodes.push({
                blockCount: 2,
                directive: "document",
                fields: [],
                hopDistance: null,
                id: leafId,
                incomingLinkCount: 0,
                outgoingLinkCount: 1,
                relativePath: `notes/c${cluster}-${leaf}.nom`,
                titlePlain: `Leaf ${cluster}-${leaf}`,
            });
            edges.push({
                hasFieldRef: false,
                hasInline: true,
                sourceId: leafId,
                targetId: hubId,
                weight: 1,
            });
        }
    }
    for (let cluster = 0; cluster < clusterCount; cluster += 1) {
        edges.push({
            hasFieldRef: false,
            hasInline: true,
            sourceId: `4hUb${String(cluster).padStart(6, "0")}`,
            targetId: `4hUb${String((cluster + 1) % clusterCount).padStart(6, "0")}`,
            weight: 1,
        });
    }
    for (let orphan = 0; orphan < orphanCount; orphan += 1) {
        nodes.push({
            blockCount: 1,
            directive: "document",
            fields: [],
            hopDistance: null,
            id: `4oRp${String(orphan).padStart(6, "0")}`,
            incomingLinkCount: 0,
            outgoingLinkCount: 0,
            relativePath: `orphans/o-${orphan}.nom`,
            titlePlain: `Orphan ${orphan}`,
        });
    }

    const largeView = buildGraphViewModel(
        {
            centerEntityId: null,
            edges,
            indexStatus: "current",
            maxHops: null,
            nodes,
            totalEdgeCount: edges.length,
            totalEntityCount: nodes.length,
            truncated: false,
            unresolvedLinkCount: 0,
        },
        createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES)
    );
    const largeClusterLayout = createLayoutState("global");
    syncLayoutWithViewModel(largeClusterLayout, largeView.nodes, largeView.edges, "global", {
        preservePositions: false,
    });
    settleLayoutSynchronously(largeClusterLayout, 80);

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const node of largeClusterLayout.nodes) {
        assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
        minX = Math.min(minX, node.x);
        maxX = Math.max(maxX, node.x);
        minY = Math.min(minY, node.y);
        maxY = Math.max(maxY, node.y);
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    assert.ok(
        spanX > 900 && spanY > 900,
        `1200-node clustered graph must spread openly across world space (got ${Math.round(spanX)}x${Math.round(spanY)})`
    );

    // Sample hub separation: neighboring hubs must not collapse onto each other.
    let hubOverlaps = 0;
    for (let first = 0; first < clusterCount; first += 1) {
        const firstHub = largeClusterLayout.nodes[largeClusterLayout.nodeIndexById.get(`4hUb${String(first).padStart(6, "0")}`)];
        for (let second = first + 1; second < clusterCount; second += 1) {
            const secondHub = largeClusterLayout.nodes[largeClusterLayout.nodeIndexById.get(`4hUb${String(second).padStart(6, "0")}`)];
            const distance = Math.hypot(firstHub.x - secondHub.x, firstHub.y - secondHub.y);
            if (distance < firstHub.radius + secondHub.radius + 16) {
                hubOverlaps += 1;
            }
        }
    }
    assert.equal(hubOverlaps, 0, "Cluster hubs must remain clearly separated instead of collapsing into a blob");
});

test("buildGraphViewModel updates visible degree, orphan status, and hubs when link-type filters hide edges", () => {
    const rawGraph = makeSampleGraph();
    const baseState = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES);

    // Default (both link types enabled): Stub has 1 incoming field_ref link -> not orphan.
    const allLinks = buildGraphViewModel(rawGraph, baseState);
    assert.equal(allLinks.nodeById.get("4sTuB00003")?.degree, 1);
    assert.equal(allLinks.nodeById.get("4sTuB00003")?.isOrphan, false);
    assert.equal(allLinks.nodeById.get("4aLpHa0001")?.outgoingLinkCount, 2);

    // Disable field_ref links: Stub loses its only link -> visible degree 0, isOrphan true.
    const inlineOnly = buildGraphViewModel(rawGraph, {
        ...baseState,
        showFieldRefLinks: false,
    });
    assert.equal(inlineOnly.edges.length, 1);
    assert.equal(inlineOnly.nodeById.get("4sTuB00003")?.incomingLinkCount, 0);
    assert.equal(inlineOnly.nodeById.get("4sTuB00003")?.degree, 0);
    assert.equal(inlineOnly.nodeById.get("4sTuB00003")?.isOrphan, true);
    assert.equal(inlineOnly.nodeById.get("4aLpHa0001")?.outgoingLinkCount, 2);
    assert.equal(inlineOnly.topHubs.some((hub) => hub.id === "4sTuB00003"), false);

    // Disabling field_ref links AND hiding orphans hides Stub because it has 0 visible links.
    const inlineNoOrphans = buildGraphViewModel(rawGraph, {
        ...baseState,
        showFieldRefLinks: false,
        showOrphans: false,
    });
    assert.deepEqual(
        inlineNoOrphans.nodes.map((node) => node.id),
        ["4aLpHa0001", "4bEtA00002"]
    );

    // Disable inline links: Beta loses its only link; Alpha <-> Stub keeps the single field_ref link.
    const fieldRefOnly = buildGraphViewModel(rawGraph, {
        ...baseState,
        showInlineLinks: false,
    });
    assert.equal(fieldRefOnly.edges.length, 1);
    assert.equal(fieldRefOnly.nodeById.get("4bEtA00002")?.degree, 0);
    assert.equal(fieldRefOnly.nodeById.get("4bEtA00002")?.isOrphan, true);
    assert.equal(fieldRefOnly.nodeById.get("4aLpHa0001")?.outgoingLinkCount, 1);
    assert.equal(fieldRefOnly.nodeById.get("4sTuB00003")?.incomingLinkCount, 1);
    assert.equal(fieldRefOnly.nodeById.get("4sTuB00003")?.isOrphan, false);
});

test("syncLayoutWithViewModel annotates bidirectional edges and spatial hitTestNode matches brute-force across zooms", () => {
    const rawGraph = {
        centerEntityId: null,
        edges: [
            {
                hasFieldRef: false,
                hasInline: true,
                sourceId: "4aLpHa0001",
                targetId: "4bEtA00002",
                weight: 3,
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
                targetId: "4cHaRl0003",
                weight: 2,
            },
        ],
        indexStatus: "current",
        maxHops: null,
        nodes: Array.from({ length: 220 }, (_, index) => {
            const id =
                index === 0
                    ? "4aLpHa0001"
                    : index === 1
                      ? "4bEtA00002"
                      : index === 2
                        ? "4cHaRl0003"
                        : `4nOd${String(index).padStart(6, "0")}`;
            return {
                blockCount: 2,
                directive: "document",
                fields: [],
                hopDistance: null,
                id,
                incomingLinkCount: index < 3 ? 1 : 0,
                outgoingLinkCount: index === 0 ? 2 : index === 1 ? 1 : 0,
                relativePath: `notes/n-${index}.nom`,
                titlePlain: `Note ${index}`,
            };
        }),
        totalEdgeCount: 3,
        totalEntityCount: 220,
        truncated: false,
        unresolvedLinkCount: 0,
    };

    const viewModel = buildGraphViewModel(rawGraph, createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES));
    const layout = createLayoutState("global");
    syncLayoutWithViewModel(layout, viewModel.nodes, viewModel.edges, "global", {
        preservePositions: false,
    });
    settleLayoutSynchronously(layout, 40);

    // layout.edges must preserve integer indices, link flags, and bidirectional detection.
    assert.equal(layout.edges.length, 3);
    const alphaIdx = layout.nodeIndexById.get("4aLpHa0001");
    const betaIdx = layout.nodeIndexById.get("4bEtA00002");
    const charlieIdx = layout.nodeIndexById.get("4cHaRl0003");
    const alphaToBeta = layout.edges.find(
        (edge) => edge.sourceIndex === alphaIdx && edge.targetIndex === betaIdx
    );
    const betaToAlpha = layout.edges.find(
        (edge) => edge.sourceIndex === betaIdx && edge.targetIndex === alphaIdx
    );
    const alphaToCharlie = layout.edges.find(
        (edge) => edge.sourceIndex === alphaIdx && edge.targetIndex === charlieIdx
    );
    assert.equal(alphaToBeta?.isBidirectional, true);
    assert.equal(alphaToBeta?.hasInline, true);
    assert.equal(alphaToBeta?.hasFieldRef, false);
    assert.equal(betaToAlpha?.isBidirectional, true);
    assert.equal(betaToAlpha?.hasFieldRef, true);
    assert.equal(alphaToCharlie?.isBidirectional, false);

    // Spatial hitTestNode must match direct node screen projection across zoom levels and after dragging.
    const viewport = { height: 600, width: 900 };
    for (const zoom of [0.12, 0.65, 1.0, 2.5]) {
        const camera = { x: 0, y: 0, zoom };
        for (const sampleIndex of [0, 1, 2, 75, 150, 219]) {
            const target = layout.nodes[sampleIndex];
            const projected = worldToScreen(camera, viewport, target.x, target.y);
            const hit = hitTestNode(layout, camera, viewport, projected.x, projected.y, target.id);
            assert.equal(
                hit?.id,
                target.id,
                `Spatial hitTestNode must find node ${target.id} at zoom ${zoom}`
            );
        }
    }

    // Mutating a node's coordinates via setLayoutNodePosition (drag) must invalidate the spatial hit grid.
    const movedNode = layout.nodes[10];
    setLayoutNodePosition(layout, 10, 4200, -3100);
    const dragCamera = { x: 4200, y: -3100, zoom: 1.2 };
    const movedHit = hitTestNode(layout, dragCamera, viewport, viewport.width * 0.5, viewport.height * 0.5);
    assert.equal(movedHit?.id, movedNode.id, "hitTestNode must reflect dragged node coordinates");

    // Non-finite pointer coordinates must fail closed with null.
    assert.equal(
        hitTestNode(layout, dragCamera, viewport, Number.NaN, 100) === null,
        true,
        "hitTestNode must return null for NaN screenX"
    );
    assert.equal(
        hitTestNode(layout, dragCamera, viewport, 100, Number.POSITIVE_INFINITY) === null,
        true,
        "hitTestNode must return null for non-finite screenY"
    );
});

test("window state codecs persist camera, physicsPaused, and bounded prototype-safe pinnedPositions", () => {
    const rawPins = Object.create(null);
    rawPins["4aLpHa0001"] = { x: 123.456, y: -45.678 };
    rawPins["4bEtA00002"] = { x: Number.NaN, y: 10 };
    rawPins["__proto__"] = { x: 1, y: 2 };
    rawPins["constructor"] = { x: 3, y: 4 };
    rawPins["prototype"] = { x: 5, y: 6 };
    for (let index = 0; index < MAX_PINNED_NODES_PER_WINDOW + 30; index += 1) {
        rawPins[`4pIn${String(index).padStart(6, "0")}`] = { x: index, y: -index };
    }

    const restored = normalizeWindowState(
        {
            camera: { x: 42.5, y: -18.25, zoom: 99 },
            physicsPaused: true,
            pinnedPositions: rawPins,
        },
        DEFAULT_GRAPH_PREFERENCES
    );
    assert.equal(restored.physicsPaused, true);
    assert.deepEqual(restored.camera, { x: 42.5, y: -18.25, zoom: MAX_CAMERA_ZOOM });
    assert.equal(Object.hasOwn(restored.pinnedPositions, "__proto__"), false);
    assert.equal(Object.hasOwn(restored.pinnedPositions, "constructor"), false);
    assert.equal(Object.hasOwn(restored.pinnedPositions, "prototype"), false);
    assert.equal(Object.hasOwn(restored.pinnedPositions, "4bEtA00002"), false);
    assert.equal(Object.keys(restored.pinnedPositions).length, MAX_PINNED_NODES_PER_WINDOW);
    assert.deepEqual(restored.pinnedPositions["4aLpHa0001"], { x: 123.5, y: -45.7 });

    // Non-finite camera fails closed to null.
    const badCamera = normalizeWindowState(
        { camera: { x: Number.POSITIVE_INFINITY, y: 0, zoom: 1 } },
        DEFAULT_GRAPH_PREFERENCES
    );
    assert.equal(badCamera.camera, null);

    // Roundtrip serialization preserves camera, physicsPaused, and pinnedPositions cleanly.
    const serialized = serializeWindowState(restored);
    const roundTripped = normalizeWindowState(serialized, DEFAULT_GRAPH_PREFERENCES);
    assert.equal(roundTripped.physicsPaused, true);
    assert.deepEqual(roundTripped.camera, restored.camera);
    assert.deepEqual(roundTripped.pinnedPositions["4aLpHa0001"], { x: 123.5, y: -45.7 });

    // syncLayoutWithViewModel restores saved pinned coordinates and unpinAllLayoutNodes clears them.
    const rawGraph = makeSampleGraph();
    const viewModel = buildGraphViewModel(rawGraph, createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES));
    const layout = createLayoutState("global");
    syncLayoutWithViewModel(layout, viewModel.nodes, viewModel.edges, "global", {
        pinnedPositions: { "4aLpHa0001": { x: 312.5, y: -204.2 } },
        preservePositions: false,
    });
    const alphaNode = layout.nodes[layout.nodeIndexById.get("4aLpHa0001")];
    assert.equal(alphaNode.pinned, true);
    assert.equal(alphaNode.x, 312.5);
    assert.equal(alphaNode.y, -204.2);

    const clearedCount = unpinAllLayoutNodes(layout);
    assert.equal(clearedCount, 1);
    assert.equal(alphaNode.pinned, false);
    assert.equal(unpinAllLayoutNodes(layout), 0);
});

test("custom group reorder, inline update, and bounded group presets preserve invariants", () => {
    const rawGraph = makeSampleGraph();
    const folderRule = createColorGroupRule(
        { colorToken: "success", id: "grp-folder", kind: "folder", value: "projects/alpha" },
        0
    );
    const directiveRule = createColorGroupRule(
        { colorToken: "warn", id: "grp-doc", kind: "directive", value: "document" },
        1
    );
    assert.ok(folderRule && directiveRule);

    // Folder rule first -> Alpha gets success.
    const baseState = {
        ...createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES),
        colorBy: "custom",
        colorGroups: [folderRule, directiveRule],
        searchQuery: "alpha",
    };
    assert.equal(
        buildGraphViewModel(rawGraph, baseState).nodeById.get("4aLpHa0001")?.colorSlot,
        "success"
    );

    // Move directive rule up -> directive wins first-match precedence for Alpha.
    const reordered = moveColorGroupRule(baseState.colorGroups, "grp-doc", -1);
    assert.deepEqual(
        reordered.map((rule) => rule.id),
        ["grp-doc", "grp-folder"]
    );
    assert.equal(
        buildGraphViewModel(rawGraph, { ...baseState, colorGroups: reordered }).nodeById.get(
            "4aLpHa0001"
        )?.colorSlot,
        "warn"
    );

    // Inline update preserves rule id and visible flag while validating fields.
    const hiddenFolder = [{ ...folderRule, visible: false }, directiveRule];
    const updated = updateColorGroupRule(hiddenFolder, "grp-folder", {
        colorToken: "teal",
        kind: "tag",
        label: "Alpha tag",
        value: "#project/alpha",
    });
    assert.ok(updated);
    assert.equal(updated[0].id, "grp-folder");
    assert.equal(updated[0].visible, false);
    assert.equal(updated[0].kind, "tag");
    assert.equal(updated[0].value, "project/alpha");
    assert.equal(updated[0].label, "Alpha tag");
    assert.equal(updated[0].colorToken, "teal");
    assert.equal(
        updateColorGroupRule(hiddenFolder, "grp-folder", { kind: "tag", value: "###" }),
        null,
        "Invalid edit patch must be rejected without mutating existing rules"
    );

    // Group presets normalize, cap at MAX_GROUP_PRESETS, and apply without wiping search/facet filters.
    const preset = createGroupPreset({
        colorBy: "custom",
        colorGroups: reordered,
        name: "  Project Focus \u0007 ",
    });
    assert.ok(preset);
    assert.equal(preset.name, "Project Focus");

    const catalog = normalizeGraphPresetCatalog(
        Array.from({ length: MAX_GROUP_PRESETS + 5 }, (_, index) => ({
            colorBy: "custom",
            colorGroups: reordered,
            id: `preset-${index}`,
            name: `Preset ${index}`,
        }))
    );
    assert.equal(catalog.length, MAX_GROUP_PRESETS);

    const applied = applyGroupPresetToState(
        {
            ...baseState,
            colorBy: "directive",
            colorGroups: [],
            soloGroupId: "stale-id",
        },
        preset
    );
    assert.equal(applied.colorBy, "custom");
    assert.equal(applied.colorGroups.length, 2);
    assert.equal(applied.soloGroupId, null);
    assert.equal(applied.searchQuery, "alpha", "Applying a preset must preserve active search filter");
});

test("0.7.0 physics parameters and radial/hierarchical/clustered layouts preserve determinism and pins", () => {
    const rawGraph = makeSampleGraph();
    const state = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES);
    const vm = buildGraphViewModel(rawGraph, state);

    assert.ok(
        computeNodeRadius({ degree: 4, isCenter: false }, 150) >
            computeNodeRadius({ degree: 4, isCenter: false }, 80),
        "computeNodeRadius must scale with nodeScalePct"
    );

    const layout = createLayoutState("global");
    syncLayoutWithViewModel(layout, vm.nodes, vm.edges, "global", {
        physicsConfig: {
            centerGravityPct: 120,
            layoutMode: "radial",
            linkDistance: 90,
            nodeScalePct: 110,
            repulsionPct: 130,
        },
        pinnedPositions: { "4aLpHa0001": { x: 42, y: -17 } },
        preservePositions: false,
    });
    assert.equal(layout.settled, true, "Radial layout must settle deterministically without RAF");
    const pinnedNode = layout.nodes[layout.nodeIndexById.get("4aLpHa0001")];
    assert.equal(pinnedNode.x, 42);
    assert.equal(pinnedNode.y, -17);
    assert.equal(pinnedNode.pinned, true);

    // Switching to hierarchical places connected nodes in layered Y tiers and preserves pins.
    const result = updateLayoutPhysicsConfig(layout, { layoutMode: "hierarchical" });
    assert.equal(result.relayoutApplied, true);
    assert.equal(layout.settled, true);
    assert.equal(layout.nodes[layout.nodeIndexById.get("4aLpHa0001")].x, 42);
    const uniqueY = new Set(layout.nodes.map((node) => Math.round(node.y)));
    assert.ok(uniqueY.size >= 2, "Hierarchical layout must place nodes across distinct Y layers");

    // Switching to clustered reheats simulation and settles cleanly with finite coordinates.
    updateLayoutPhysicsConfig(layout, { layoutMode: "clustered", repulsionPct: 150 });
    assert.equal(layout.settled, false);
    const ticks = settleLayoutSynchronously(layout, 120);
    assert.ok(ticks > 0);
    assert.ok(
        layout.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)),
        "Clustered layout coordinates must stay finite"
    );

    scatterLayoutNodes(layout, vm.nodes, "global");
    assert.equal(layout.settled, false, "scatterLayoutNodes must reheat force/clustered layouts");
    assert.equal(
        layout.nodes[layout.nodeIndexById.get("4aLpHa0001")].x,
        42,
        "scatterLayoutNodes must preserve pinned node coordinates"
    );
});

test("0.8.0 structured query syntax, Highlight vs Filter mode, dynamic selectFields, and field/recency/validation grouping", () => {
    const nowMs = Date.parse("2026-12-30T00:00:00Z");
    const richGraph = {
        centerEntityId: null,
        direction: null,
        edges: [
            { hasFieldRef: false, hasInline: true, sourceId: "4qUeRy0001", targetId: "4qUeRy0002", weight: 1 },
        ],
        indexStatus: "current",
        maxHops: null,
        nodes: [
            {
                blockCount: 2,
                directive: "document",
                fields: [
                    { arguments: [{ kind: "quoted", value: "project/core" }], kind: "field", name: "tags" },
                    { arguments: [{ kind: "bare", value: "open" }], kind: "field", name: "status" },
                    { arguments: [{ kind: "bare", value: "high" }], kind: "field", name: "priority" },
                ],
                hopDistance: null,
                id: "4qUeRy0001",
                incomingLinkCount: 0,
                modified: "2026-12-29T18:00:00Z",
                outgoingLinkCount: 1,
                relativePath: "work/task-a.nom",
                titlePlain: "Task Alpha",
                validationErrorCount: 0,
                validationWarningCount: 1,
            },
            {
                blockCount: 0,
                directive: "note",
                fields: [
                    { arguments: [{ kind: "quoted", value: "archive/2025" }], kind: "field", name: "tags" },
                    { arguments: [{ kind: "bare", value: "done" }], kind: "field", name: "status" },
                ],
                hopDistance: null,
                id: "4qUeRy0002",
                incomingLinkCount: 1,
                modified: "2026-12-20T10:00:00Z",
                outgoingLinkCount: 0,
                relativePath: "archive/task-b.nom",
                titlePlain: "Task Beta",
                validationErrorCount: 2,
                validationWarningCount: 0,
            },
            {
                blockCount: 1,
                directive: "document",
                fields: [],
                hopDistance: null,
                id: "4qUeRy0003",
                incomingLinkCount: 0,
                modified: "2025-01-01T00:00:00Z",
                outgoingLinkCount: 0,
                relativePath: "misc/orphan.nom",
                titlePlain: "Old Orphan",
                validationErrorCount: 0,
                validationWarningCount: 0,
            },
        ],
        totalEdgeCount: 1,
        totalEntityCount: 3,
        truncated: false,
        unresolvedLinkCount: 1,
        unresolvedLinks: [
            {
                count: 2,
                hasFieldRef: false,
                hasInline: true,
                sourceId: "4qUeRy0001",
                targetEntityId: "9mIsSiNg01",
            },
        ],
    };

    const parsed = parseGraphSearchQuery('tag:project field:status="open" -is:invalid degree:>=1');
    assert.equal(parsed.isEmpty, false);
    assert.deepEqual(parsed.referencedFields, ["status"]);

    const baseState = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES);
    const filterState = {
        ...baseState,
        searchMode: "filter",
        searchQuery: "field:status=open -path:archive",
    };
    const filteredVm = buildGraphViewModel(richGraph, filterState, { nowMs });
    assert.deepEqual(
        filteredVm.nodes.map((node) => node.id),
        ["4qUeRy0001"]
    );
    assert.deepEqual(filteredVm.searchMatchedIds, ["4qUeRy0001"]);
    assert.equal(filteredVm.unresolvedLinks.length, 1);
    assert.equal(filteredVm.unresolvedLinks[0].sourceLabel, "Task Alpha");

    // Highlight mode keeps all nodes visible while tracking exact match set.
    const highlightVm = buildGraphViewModel(
        richGraph,
        { ...baseState, searchMode: "highlight", searchQuery: "is:invalid" },
        { nowMs }
    );
    assert.equal(highlightVm.nodes.length, 3);
    assert.deepEqual(highlightVm.searchMatchedIds, ["4qUeRy0002"]);
    assert.equal(highlightVm.nodeById.get("4qUeRy0002").isSearchMatch, true);
    assert.equal(highlightVm.nodeById.get("4qUeRy0001").isSearchMatch, false);

    // Dynamic selectFields merges search, colorByField, and field custom groups.
    const fieldGroup = createColorGroupRule({ colorToken: "teal", kind: "field", value: "owner=alice" }, 0);
    assert.ok(fieldGroup);
    assert.equal(fieldGroup.value, "owner=alice");
    const selectFields = collectRequiredSelectFields({
        colorBy: "field",
        colorByField: "priority",
        colorGroups: [fieldGroup],
        searchQuery: "field:status=open field:INVALID!BAD",
    });
    assert.deepEqual(selectFields, ["tags", "owner", "priority", "status"]);

    // Color by field, recency, and validation assign semantic slots.
    const fieldVm = buildGraphViewModel(
        richGraph,
        { ...baseState, colorBy: "field", colorByField: "status" },
        { nowMs }
    );
    assert.equal(fieldVm.nodeById.get("4qUeRy0001").groupLabel, "status: open");
    assert.equal(fieldVm.nodeById.get("4qUeRy0003").colorSlot, "neutral");

    const recencyVm = buildGraphViewModel(richGraph, { ...baseState, colorBy: "recency" }, { nowMs });
    assert.equal(recencyVm.nodeById.get("4qUeRy0001").recencyBucket, "day");
    assert.equal(recencyVm.nodeById.get("4qUeRy0001").colorSlot, "success");
    assert.equal(recencyVm.nodeById.get("4qUeRy0002").recencyBucket, "month");
    assert.equal(recencyVm.nodeById.get("4qUeRy0003").recencyBucket, "older");

    const valVm = buildGraphViewModel(richGraph, { ...baseState, colorBy: "validation" }, { nowMs });
    assert.equal(valVm.nodeById.get("4qUeRy0002").colorSlot, "danger");
    assert.equal(valVm.nodeById.get("4qUeRy0001").colorSlot, "warn");
    assert.equal(valVm.nodeById.get("4qUeRy0003").colorSlot, "success");

    // is:pinned predicate respects windowState.pinnedPositions.
    const pinnedQuery = parseGraphSearchQuery("is:pinned");
    assert.equal(
        matchesParsedGraphQuery(valVm.nodeById.get("4qUeRy0001"), pinnedQuery, {
            pinnedIds: new Set(["4qUeRy0001"]),
        }),
        true
    );
});

test("0.9.0 shortest-path BFS and bounded Back/Forward navigation history", () => {
    const edges = [
        { hasFieldRef: false, hasInline: true, sourceId: "A", targetId: "B", weight: 1 },
        { hasFieldRef: false, hasInline: true, sourceId: "B", targetId: "C", weight: 1 },
        { hasFieldRef: false, hasInline: true, sourceId: "D", targetId: "C", weight: 1 },
    ];
    const visibleNodeIds = new Set(["A", "B", "C", "D"]);

    const directedFound = findShortestGraphPath({
        edges,
        mode: "directed",
        sourceId: "A",
        targetId: "C",
        visibleNodeIds,
    });
    assert.ok(directedFound);
    assert.deepEqual(directedFound.nodeIds, ["A", "B", "C"]);
    assert.equal(directedFound.hops, 2);

    const directedMissing = findShortestGraphPath({
        edges,
        mode: "directed",
        sourceId: "A",
        targetId: "D",
        visibleNodeIds,
    });
    assert.equal(directedMissing, null);

    const undirectedFound = findShortestGraphPath({
        edges,
        mode: "undirected",
        sourceId: "A",
        targetId: "D",
        visibleNodeIds,
    });
    assert.ok(undirectedFound);
    assert.deepEqual(undirectedFound.nodeIds, ["A", "B", "C", "D"]);
    assert.equal(undirectedFound.hops, 3);

    const history = createGraphHistoryStack(3);
    assert.equal(history.canBack(), false);
    assert.equal(history.push({ centerEntityId: null, mode: "global", selectedNodeId: "A" }), true);
    assert.equal(history.push({ centerEntityId: null, mode: "global", selectedNodeId: "A" }), false);
    assert.equal(history.push({ centerEntityId: "B", mode: "local", selectedNodeId: "B" }), true);
    assert.equal(history.push({ centerEntityId: "C", mode: "local", selectedNodeId: "C" }), true);
    assert.equal(history.push({ centerEntityId: "D", mode: "local", selectedNodeId: "D" }), true);
    assert.equal(history.canBack(), true);
    assert.equal(history.goBack().selectedNodeId, "C");
    assert.equal(history.goBack().selectedNodeId, "B");
    assert.equal(history.goBack(), null, "Capacity cap of 3 must evict oldest entry A");
    assert.equal(history.canForward(), true);
    assert.equal(history.goForward().selectedNodeId, "C");
    history.push({ centerEntityId: "E", mode: "local", selectedNodeId: "E" });
    assert.equal(history.canForward(), false, "Pushing after Back must clear forward branch");
});

test("0.10.0 SVG export escapes XML safely and transfer resolver validates Base62 IDs", () => {
    const rawGraph = makeSampleGraph();
    rawGraph.nodes[0].titlePlain = 'Alpha <script>alert("x")</script> & Co';
    const state = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES);
    const vm = buildGraphViewModel(rawGraph, state);
    const layout = createLayoutState("global");
    syncLayoutWithViewModel(layout, vm.nodes, vm.edges, "global", { preservePositions: false });
    settleLayoutSynchronously(layout, 20);
    const palette = readGraphThemePalette(null, null, {
        readThemeSnapshot: () => ({ theme: "dark", tokens: UI_THEME_PALETTES.dark }),
    });

    const svg = buildGraphSvgString({
        camera: createInitialCamera(),
        includeBackground: true,
        layout,
        palette,
        showArrows: true,
        showLabels: true,
        viewModel: vm,
        viewport: { height: 360, width: 640 },
    });
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(!svg.includes("<script>"), "SVG export must escape raw angle brackets");
    assert.ok(svg.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co"));
    assert.ok(svg.includes("<polygon"), "SVG export must render orphan diamonds and arrows");
    assert.match(buildGraphExportFileName("svg"), /^stratomicon-graph-\d{8}-\d{6}\.svg$/);

    // Crafted non-allowlisted SVG paint values (e.g. url(...) or script-injection strings) degrade safely.
    const unsafePalette = {
        ...palette,
        background: 'url(#evil)" onload="alert(1)',
    };
    const sanitizedSvg = buildGraphSvgString({
        camera: createInitialCamera(),
        includeBackground: true,
        layout,
        palette: unsafePalette,
        showArrows: false,
        showLabels: false,
        viewModel: vm,
        viewport: { height: 360, width: 640 },
    });
    assert.ok(!sanitizedSvg.includes("url(#evil)"));
    assert.ok(sanitizedSvg.includes('fill="currentColor"'));

    const resolverContext = {
        shell: {
            getVaultSnapshot: () => ({
                entities: [{ id: "4sNaPsHt01", relativePath: "notes/from-snapshot.nom" }],
            }),
        },
        viewModel: vm,
    };
    assert.equal(
        resolveEntityIdFromTransferData({ "text/plain": "See [[4aLpHa0001|Hub]]" }, resolverContext),
        "4aLpHa0001"
    );
    assert.equal(
        resolveEntityIdFromTransferData(
            { entries: [{ isDir: false, relativePath: "notes/from-snapshot.nom" }] },
            resolverContext
        ),
        "4sNaPsHt01"
    );
    assert.equal(
        resolveEntityIdFromTransferData(
            { entries: [{ isDir: false, relativePath: "images/photo.png" }] },
            resolverContext
        ),
        null,
        "Non-.nom files must be rejected by graph drop/clipboard resolver"
    );
    assert.equal(
        resolveEntityIdFromTransferData({ entityId: "../evil" }, resolverContext),
        null,
        "Invalid Base62 IDs must be rejected"
    );
});

test("graph_presets vault_shared record codec preserves order, strips secret/token keys, rejects prototype keys, and enforces caps", () => {
    assert.equal(GRAPH_PRESETS_SETTINGS_KEY, "presets");
    assert.equal(GRAPH_DEFAULT_PRESET_SETTINGS_KEY, "default_preset_id");
    assert.equal(serializeGraphPresetsRecord([]), null);
    assert.deepEqual(deserializeGraphPresetsRecord(null), []);
    assert.deepEqual(deserializeGraphPresetsRecord([]), []);

    const ruleZ = createColorGroupRule(
        {
            colorToken: "teal",
            id: "z-high-priority",
            kind: "folder",
            label: "Primary Folder",
            value: "projects/alpha",
            visible: false,
        },
        0
    );
    const ruleA = createColorGroupRule(
        {
            colorToken: "warn",
            id: "a-second-priority",
            kind: "stub",
            value: "",
            visible: true,
        },
        1
    );
    assert.equal(ruleZ !== null && ruleA !== null, true);

    const presetSecondAlpha = createGroupPreset({
        colorBy: "custom",
        colorGroups: [ruleZ, ruleA],
        id: "z_first_preset",
        name: "First by order",
    });
    const presetFirstAlpha = createGroupPreset({
        colorBy: "field",
        colorByField: "status",
        colorGroups: [],
        id: "a_second_preset",
        name: "Second by order",
    });
    assert.equal(presetSecondAlpha !== null && presetFirstAlpha !== null, true);

    const serialized = serializeGraphPresetsRecord([presetSecondAlpha, presetFirstAlpha]);
    assert.equal(serialized !== null, true);

    // Check record structure, omitted optional fields, depth <= 4, no arrays/nulls, and zero secret substrings.
    const forbiddenSubstrings = [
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
    const safeKeyRegex = /^[0-9A-Za-z_-]{1,64}$/;
    const assertVaultSharedSafeRecord = (node, depth) => {
        assert.equal(depth <= 4, true, `vault_shared record depth must not exceed 4 (got ${depth})`);
        assert.equal(node !== null && typeof node === "object" && !Array.isArray(node), true);
        for (const [key, value] of Object.entries(node)) {
            assert.equal(safeKeyRegex.test(key), true, `invalid vault_shared key: ${key}`);
            const lower = key.toLowerCase();
            for (const forbidden of forbiddenSubstrings) {
                assert.equal(
                    lower.includes(forbidden),
                    false,
                    `vault_shared key "${key}" must not contain forbidden substring "${forbidden}"`
                );
            }
            assert.equal(value !== null && value !== undefined, true, `key "${key}" must not be null/undefined`);
            assert.equal(Array.isArray(value), false, `key "${key}" must not be an array`);
            if (typeof value === "object") {
                assertVaultSharedSafeRecord(value, depth + 1);
            }
        }
    };
    assertVaultSharedSafeRecord(serialized, 0);

    assert.equal(Object.hasOwn(serialized.z_first_preset, "color_by_field"), false);
    assert.equal(serialized.z_first_preset.order, 0);
    assert.equal(
        Object.hasOwn(serialized.z_first_preset.groups["r_z-high-priority"], "colorToken"),
        false
    );
    assert.equal(serialized.z_first_preset.groups["r_z-high-priority"].color, "teal");
    assert.equal(serialized.z_first_preset.groups["r_z-high-priority"].order, 0);
    assert.equal(serialized.z_first_preset.groups["r_z-high-priority"].visible, false);
    assert.equal(serialized.z_first_preset.groups["r_a-second-priority"].color, "warn");
    assert.equal(serialized.z_first_preset.groups["r_a-second-priority"].order, 1);
    assert.equal(Object.hasOwn(serialized.a_second_preset, "groups"), false);
    assert.equal(serialized.a_second_preset.color_by_field, "status");
    assert.equal(serialized.a_second_preset.order, 1);

    // Simulate alphabetical BTreeMap key iteration order by rebuilding object keys sorted alphabetically.
    const sortedLikeBTree = {};
    for (const presetKey of Object.keys(serialized).sort()) {
        const entry = { ...serialized[presetKey] };
        if (entry.groups) {
            const sortedGroups = {};
            for (const ruleKey of Object.keys(entry.groups).sort()) {
                sortedGroups[ruleKey] = { ...entry.groups[ruleKey] };
            }
            entry.groups = sortedGroups;
        }
        sortedLikeBTree[presetKey] = entry;
    }

    const roundTripped = deserializeGraphPresetsRecord(sortedLikeBTree);
    assert.equal(roundTripped.length, 2);
    assert.deepEqual(
        roundTripped.map((preset) => preset.id),
        ["z_first_preset", "a_second_preset"],
        "deserializeGraphPresetsRecord must sort presets by order then id"
    );
    assert.deepEqual(
        roundTripped[0].colorGroups.map((rule) => rule.id),
        ["z-high-priority", "a-second-priority"],
        "deserializeGraphPresetsRecord must preserve rule precedence order"
    );
    assert.equal(roundTripped[0].colorGroups[0].colorToken, "teal");
    assert.equal(roundTripped[0].colorGroups[0].visible, false);
    assert.equal(roundTripped[0].colorGroups[0].label, "Primary Folder");
    assert.equal(roundTripped[1].colorByField, "status");

    // Secret-bearing or punctuation-heavy preset/rule IDs must be sanitized away before emission.
    const secretNamedSerialized = serializeGraphPresetsRecord([
        {
            colorBy: "custom",
            colorByField: "",
            colorGroups: [
                {
                    colorToken: "accent",
                    id: "my-secret-token-rule!!",
                    kind: "orphan",
                    label: "Orphans",
                    value: "",
                    visible: true,
                },
            ],
            id: "preset-password-api_key",
            name: "Safe Name",
        },
    ]);
    assert.equal(secretNamedSerialized !== null, true);
    assertVaultSharedSafeRecord(secretNamedSerialized, 0);

    // Prototype pollution keys and malformed entries must be ignored cleanly.
    const poisoned = JSON.parse(
        JSON.stringify({
            constructor: { color_by: "custom", name: "BadCtor", order: 0 },
            good_one: {
                color_by: "custom",
                groups: {
                    __proto__: { color: "accent", kind: "stub", order: 0, value: "", visible: true },
                    constructor: { color: "accent", kind: "stub", order: 1, value: "", visible: true },
                    malformed_rule: { color: "accent", kind: "tag", order: 2, value: "###", visible: true },
                    prototype: { color: "accent", kind: "stub", order: 3, value: "", visible: true },
                    r_valid: { color: "success", kind: "stub", order: 4, value: "", visible: true },
                },
                name: "Clean Preset",
                order: 0,
            },
            malformed_preset: "not-an-object",
            missing_name: { color_by: "custom", order: 1 },
            prototype: { color_by: "custom", name: "BadProto", order: 0 },
        }).replace('"good_one"', '"__proto__":{"color_by":"custom","name":"BadProtoKey","order":0},"good_one"')
    );
    const sanitizedCatalog = deserializeGraphPresetsRecord(poisoned);
    assert.equal(sanitizedCatalog.length, 1);
    assert.equal(sanitizedCatalog[0].id, "good_one");
    assert.equal(sanitizedCatalog[0].colorGroups.length, 1);
    assert.equal(sanitizedCatalog[0].colorGroups[0].id, "valid");
    assert.equal(sanitizedCatalog[0].colorGroups[0].colorToken, "success");

    // Cardinality caps at MAX_GROUP_PRESETS and MAX_COLOR_GROUPS.
    const oversizedRecord = {};
    for (let index = 0; index < MAX_GROUP_PRESETS + 5; index += 1) {
        const groups = {};
        for (let ruleIndex = 0; ruleIndex < 30; ruleIndex += 1) {
            groups[`r_rule_${ruleIndex}`] = {
                color: "accent",
                kind: "tag",
                order: ruleIndex,
                value: `tag${ruleIndex}`,
                visible: true,
            };
        }
        oversizedRecord[`preset_${index}`] = {
            color_by: "custom",
            groups,
            name: `Preset ${index}`,
            order: index,
        };
    }
    const capped = deserializeGraphPresetsRecord(oversizedRecord);
    assert.equal(capped.length, MAX_GROUP_PRESETS);
    assert.equal(capped[0].colorGroups.length, 24);
});
