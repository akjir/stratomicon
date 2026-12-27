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
    createInitialCamera,
    createLayoutState,
    fitCameraToBounds,
    hitTestNode,
    screenToWorld,
    settleLayoutSynchronously,
    syncLayoutWithViewModel,
    worldToScreen,
    zoomCameraAtScreenPoint,
} from "../../plugins/core/app-graph/ui/graph_layout.js";
import {
    DEFAULT_GRAPH_PREFERENCES,
    ROOT_FOLDER_SENTINEL,
    buildGraphViewModel,
    clampLocalHops,
    createColorGroupRule,
    createDefaultWindowState,
    extractFolderPath,
    extractNodeTags,
    hasActiveGraphFilters,
    matchesFolderPrefix,
    matchesTagPrefix,
    normalizeGraphPreferences,
    normalizeTagString,
    normalizeWindowState,
    resetGraphFilters,
    serializeWindowState,
} from "../../plugins/core/app-graph/ui/graph_model.js";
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
    assert.equal(palette.slots.neutral, UI_THEME_PALETTES.dark["--text-muted"]);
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
        color_by: "folder",
        default_local_hops: 3,
        default_mode: "local",
        show_arrows: true,
        show_labels: false,
        show_orphans: false,
        show_stubs: true,
    });
    assert.deepEqual(preferences, {
        colorBy: "folder",
        defaultLocalHops: 3,
        defaultMode: "local",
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

    const initial = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES, {
        centerEntityId: "4aLpHa0001",
        mode: "local",
    });
    assert.equal(initial.mode, "local");
    assert.equal(initial.pinnedCenterEntityId, "4aLpHa0001");
    assert.equal(initial.followFocused, false);

    const groupRule = createColorGroupRule(
        { colorToken: "template", kind: "tag", value: "#project/alpha" },
        0
    );
    assert.ok(groupRule);
    initial.colorGroups.push(groupRule);
    initial.soloGroupId = groupRule.id;

    const restored = normalizeWindowState(serializeWindowState(initial), DEFAULT_GRAPH_PREFERENCES);
    assert.equal(restored.mode, "local");
    assert.equal(restored.colorGroups.length, 1);
    assert.equal(restored.colorGroups[0].value, "project/alpha");
    assert.equal(restored.soloGroupId, groupRule.id);
});

test("buildGraphViewModel filters by directive, hierarchical tag, folder, stubs, orphans, link type, and custom groups", () => {
    const rawGraph = makeSampleGraph();
    const baseState = createDefaultWindowState(DEFAULT_GRAPH_PREFERENCES);

    const fullView = buildGraphViewModel(rawGraph, baseState);
    assert.equal(fullView.nodes.length, 5);
    assert.equal(fullView.edges.length, 2);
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
});
