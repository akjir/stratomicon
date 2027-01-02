// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * End-to-end tests for Stratomicon multi-window plugin primitives:
 * - Part A: per-slot `entry`/`styles` isolation across all 4 slot regions, `onOpenSystemFile`
 *   bridging (live + pre-mount queued + grant revocation), and manifest-driven
 *   `shell.mountWindowSlot(slotId, mountOrOptions)` replacing `shell.registerWindowType`.
 * - Part B: per-window state (`windowShell.registerStateProvider`) in Core and sandboxed External
 *   windows, coexistence with plugin-global `context.state`, close pruning vs vault-switch/flush
 *   preservation, broken-window restore isolation, settings surface isolation, host-pinned
 *   `windowId` enforcement, and orphan compaction.
 * - Part C: host-managed idempotent `shell.registerCommand` / `shell.registerAction` with
 *   `routing` (`"focused_window"` | `"spawn_or_focus"`) and validated `windowTypeId`, single
 *   quota accounting across windows, ref-counted teardown, and queued `"shell:command-run"`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { activateSandboxedExternalPlugin } from "../../frontend/plugin-host/iframe_host.js";
import { createShellHost } from "../../frontend/shell/host.js";
import { createWindowShell } from "../../frontend/tiling/window_shell.js";
import { normalizePluginDescriptor } from "../../frontend/transport/norm_config_plugins.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

const CORE_DOCS_PLUGIN = {
    active: true,
    approvedHostPermissions: ["system_fs:read", "os:launch"],
    blockHandlers: [],
    declarativeViews: [],
    description: "Core documents host.",
    enabled: true,
    entityHandlers: [],
    fileHandlers: [],
    id: "app-docs",
    name: "Documents",
    origin: "core",
    packageFormat: "directory",
    permissions: ["settings:read", "file:read", "system_fs:read", "os:launch"],
    required: true,
    riskCategory: "inspectable_script",
    riskLabel: "Low",
    riskLevel: "low",
    rulesetFiles: [],
    status: "active",
    sync: null,
    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
    uiSlots: [
        {
            capabilities: ["nom_entity_host", "vault_file_host"],
            default: true,
            icon: "file-text",
            id: "documents",
            order: 10,
            placement: "top",
            region: "window",
            title: "Documents",
            windowMode: "multi",
        },
    ],
    vaultSeeds: [],
    version: "0.10.0",
    wasmArtifactAvailable: false,
    wasmCommands: [],
    wasmDeclared: false,
    wasmEnabled: false,
};

function createCoreDocsModule(onActivate = null) {
    return {
        activate(context) {
            onActivate?.(context);
            const dispose = context.shell.mountWindowSlot("documents", ({ container }) => {
                const node = container.ownerDocument.createElement("div");
                node.textContent = "Core documents";
                container.replaceChildren(node);
                return () => {};
            });
            return { dispose };
        },
    };
}

// ---------------------------------------------------------------------------
// Part A: Per-slot entry/styles, manifest-driven mountWindowSlot, onOpenSystemFile
// ---------------------------------------------------------------------------

test("Part A: normalizePluginDescriptor normalizes optional uiSlots entry and styles fields", () => {
    const normalized = normalizePluginDescriptor(
        {
            active: true,
            enabled: true,
            id: "slot-norm",
            name: "Slot Normalizer",
            origin: "external",
            riskLevel: "medium",
            status: "active",
            uiSlots: [
                {
                    entry: "  ui/explorer.js  ",
                    id: "explorer",
                    placement: "top",
                    region: "window",
                    styles: " ui/explorer.css ",
                    title: "Explorer",
                    windowMode: "multi",
                },
                {
                    entry: "   ",
                    id: "settings",
                    region: "settings",
                    styles: "",
                    title: "Settings",
                },
                {
                    id: "status",
                    region: "top_bar",
                    title: "Status",
                },
            ],
        },
        "tauri"
    );

    assert.equal(normalized.uiSlots.length, 3);
    assert.equal(normalized.uiSlots[0].entry, "ui/explorer.js");
    assert.equal(normalized.uiSlots[0].styles, "ui/explorer.css");
    assert.equal(normalized.uiSlots[1].entry, null);
    assert.equal(normalized.uiSlots[1].styles, null);
    assert.equal(normalized.uiSlots[2].entry, null);
    assert.equal(normalized.uiSlots[2].styles, null);
});

test("Part A: per-slot entry and styles activate plugins without top-level ui.entry and isolate settings from window bundles", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const fetchedAssets = [];
    const mountedBundles = [];
    let coreShell = null;

    const splitBundlePlugin = {
        active: true,
        approvedHostPermissions: [],
        blockHandlers: [],
        declarativeViews: [],
        description: "Multi-entry external plugin.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "ext-split",
        name: "External Split",
        origin: "external",
        packageFormat: "directory",
        permissions: ["settings:read"],
        required: false,
        riskCategory: "isolated_ui_context",
        riskLabel: "Medium (Sandboxed UI)",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: null,
        uiSlots: [
            {
                default: false,
                entry: "ui/explorer.js",
                icon: "folder",
                id: "explorer",
                order: 25,
                placement: "top",
                region: "window",
                styles: "ui/explorer.css",
                title: "Explorer",
                windowMode: "multi",
            },
            {
                entry: "ui/settings.js",
                id: "settings",
                order: 30,
                region: "settings",
                styles: "ui/settings.css",
                title: "External Split",
            },
            {
                entry: "ui/status.js",
                id: "status",
                order: 20,
                region: "top_bar",
                styles: "ui/status.css",
                title: "Split Status",
            },
            {
                entry: "ui/ribbon-action.js",
                icon: "plug",
                id: "quick-action",
                order: 40,
                region: "ribbon_action",
                styles: "ui/ribbon-action.css",
                title: "Quick Action",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-split": {
                activate(context) {
                    context.shell.registerSettingsSection({
                        id: "settings",
                        mount(container) {
                            mountedBundles.push("settings-bundle");
                            container.textContent = "Settings loaded";
                        },
                        title: "External Split",
                    });
                    context.shell.mountWindowSlot("explorer", ({ container }) => {
                        mountedBundles.push("explorer-bundle");
                        container.textContent = "Explorer loaded";
                        return () => {};
                    });
                    context.shell.registerTopBarStatusItem({
                        id: "status",
                        mount(container) {
                            mountedBundles.push("status-bundle");
                            container.textContent = "Status loaded";
                        },
                    });
                    context.shell.registerRibbonAction({
                        id: "quick-action",
                        onClick() {
                            mountedBundles.push("ribbon-action-clicked");
                        },
                        title: "Quick Action",
                    });
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const trackingFetchAssetText = async (url, signal) => {
        fetchedAssets.push(String(url));
        if (String(url).endsWith(".css")) {
            return `/* ${url} */`;
        }
        return harness.fetchPluginAssetText(url, signal);
    };

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [structuredClone(CORE_DOCS_PLUGIN), structuredClone(splitBundlePlugin)];
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: trackingFetchAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => {
            if (url.includes("app-docs")) {
                return createCoreDocsModule((ctx) => {
                    coreShell = ctx.shell;
                });
            }
            throw new Error(`External plugin must not load via host import(): ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    t.after(async () => {
        app.dispose();
        await settleSandboxMessages(20);
    });

    await app.ready;
    await settleSandboxMessages(25);

    // Top bar status slot activates immediately with its dedicated entry/styles; explorer.js is NOT loaded yet.
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/status.js")),
        true,
        "top_bar slot must load its own ui/status.js"
    );
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/status.css")),
        true,
        "top_bar slot must load its own ui/status.css"
    );
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/explorer.js")),
        false,
        "explorer.js must NOT be loaded before an explorer window opens"
    );

    // Open Settings -> External Split tab: MUST load ONLY settings.js + settings.css, NEVER explorer.js!
    doc.getElementById("ribbon-settings-button").click();
    const settingsTab = [...doc.querySelectorAll(".settings-nav-item")].find(
        (btn) => btn.textContent.trim() === "External Split"
    );
    assert.equal(settingsTab !== undefined, true, "External Split settings tab must exist");
    settingsTab.click();
    await settleSandboxMessages(25);

    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/settings.js")),
        true,
        "settings iframe must load ui/settings.js"
    );
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/settings.css")),
        true,
        "settings iframe must load ui/settings.css"
    );
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/explorer.js")),
        false,
        "opening Settings tab must NEVER load ui/explorer.js"
    );
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/explorer.css")),
        false,
        "opening Settings tab must NEVER load ui/explorer.css"
    );
    doc.getElementById("settings-close-button").click();

    // Click dedicated ribbon_action button -> mounts dedicated ribbon_action bundle and fires onClick.
    const ribbonActionBtn = doc.querySelector(
        '[data-plugin-id="ext-split"][data-ribbon-action-id="quick-action"]'
    );
    assert.equal(ribbonActionBtn !== null, true, "ribbon_action button must be rendered");
    ribbonActionBtn.click();
    await settleSandboxMessages(25);
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/ribbon-action.js")),
        true,
        "ribbon_action slot must load its own ui/ribbon-action.js"
    );
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/ribbon-action.css")),
        true,
        "ribbon_action slot must load its own ui/ribbon-action.css"
    );
    assert.equal(
        mountedBundles.includes("ribbon-action-clicked"),
        true,
        "ribbon_action click must execute in dedicated slot bundle"
    );

    // Spawn explorer window -> NOW loads ui/explorer.js + ui/explorer.css.
    const explorerWinId = coreShell.spawnWindow("ext-split:explorer");
    assert.equal(typeof explorerWinId, "string");
    await settleSandboxMessages(25);
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/explorer.js")),
        true,
        "window slot must load ui/explorer.js when opened"
    );
    assert.equal(
        fetchedAssets.some((url) => url.endsWith("/ext-split/ui/explorer.css")),
        true,
        "window slot must load ui/explorer.css when opened"
    );
    assert.equal(mountedBundles.includes("explorer-bundle"), true);
});

test("Part A: shell.mountWindowSlot inherits manifest metadata, removes shell.registerWindowType, and rejects undeclared slots", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    let capturedCoreShell = null;
    let capturedExternalShell = null;
    let undeclaredError = "";
    let invalidOptionsError = "";
    const corePluginDescriptor = {
        active: true,
        blockHandlers: [],
        declarativeViews: [],
        description: "Core manifest-driven window plugin.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "core-meta",
        name: "Core Meta",
        origin: "core",
        packageFormat: "directory",
        permissions: ["file:read"],
        required: true,
        riskCategory: "inspectable_script",
        riskLabel: "Low",
        riskLevel: "low",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: { entry: "ui/core-meta.js", styles: null, tagName: null },
        uiSlots: [
            {
                capabilities: ["nom_entity_host"],
                default: true,
                icon: "book",
                id: "primary",
                minHeight: 240,
                minWidth: 360,
                order: 12,
                placement: "top",
                region: "window",
                title: "Manifest Primary",
                windowMode: "multi",
            },
            {
                default: false,
                icon: "sliders",
                id: "inspector",
                minHeight: 200,
                minWidth: 300,
                order: 42,
                placement: "none",
                region: "window",
                title: "Hidden Inspector",
                windowMode: "single",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
    const extPluginDescriptor = {
        active: true,
        approvedHostPermissions: [],
        blockHandlers: [],
        declarativeViews: [],
        description: "External window plugin.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "ext-meta",
        name: "External Meta",
        origin: "external",
        packageFormat: "directory",
        permissions: [],
        required: false,
        riskCategory: "isolated_ui_context",
        riskLabel: "Medium (Sandboxed UI)",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: { entry: "ui/ext-meta.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "plug",
                id: "panel",
                order: 55,
                placement: "top",
                region: "window",
                title: "Ext Panel",
                windowMode: "multi",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-meta": {
                activate(context) {
                    capturedExternalShell = context.shell;
                    context.shell.mountWindowSlot("panel", ({ container }) => {
                        container.textContent = "External panel body";
                        return () => {};
                    });
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [structuredClone(corePluginDescriptor), structuredClone(extPluginDescriptor)];
        },
    });

    const host = createShellHost({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async () => ({
            activate(context) {
                capturedCoreShell = context.shell;
                try {
                    context.shell.mountWindowSlot("undeclared-slot", () => {});
                } catch (error) {
                    undeclaredError = error instanceof Error ? error.message : String(error);
                }
                try {
                    context.shell.mountWindowSlot("primary", /** @type {any} */ ({}));
                } catch (error) {
                    invalidOptionsError = error instanceof Error ? error.message : String(error);
                }
                const d1 = context.shell.mountWindowSlot("primary", ({ container }) => {
                    container.textContent = "Primary mounted";
                });
                const d2 = context.shell.mountWindowSlot("core-meta:inspector", {
                    mobileLabel: "Inspect",
                    mount({ container }) {
                        container.textContent = "Inspector mounted";
                    },
                });
                return {
                    dispose() {
                        d2();
                        d1();
                    },
                };
            },
        }),
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
    });
    t.after(async () => {
        host.dispose();
        await settleSandboxMessages(20);
    });

    await host.bootstrap(transport);
    await settleSandboxMessages(25);

    assert.equal("registerWindowType" in capturedCoreShell, false, "Core shell must not expose registerWindowType");
    assert.equal(typeof capturedCoreShell.mountWindowSlot, "function");
    assert.equal(undeclaredError.includes("not declared in plugin.nom"), true);
    assert.equal(invalidOptionsError.includes("mount function"), true);

    const primaryType = host.workspaceStore.getWindowType("core-meta:primary");
    assert.equal(primaryType?.title, "Manifest Primary");
    assert.equal(primaryType?.icon, "book");
    assert.equal(primaryType?.windowMode, "multi");
    assert.equal(primaryType?.placement, "top");
    assert.equal(primaryType?.minWidthPx, 360);
    assert.equal(primaryType?.minHeightPx, 240);
    assert.equal(primaryType?.order, 12);
    assert.equal(primaryType?.default, true);
    assert.equal(primaryType?.ribbonVisible, true);
    assert.deepEqual(primaryType?.capabilities, ["nom_entity_host"]);

    const inspectorType = host.workspaceStore.getWindowType("core-meta:inspector");
    assert.equal(inspectorType?.title, "Hidden Inspector");
    assert.equal(inspectorType?.windowMode, "single");
    assert.equal(inspectorType?.placement, "none");
    assert.equal(inspectorType?.ribbonVisible, false, "placement 'none' must default ribbonVisible to false");
    assert.equal(inspectorType?.mobileLabel, "Inspect");

    // Spawn external window to inspect sandbox context.shell surface.
    const extWinId = capturedCoreShell.spawnWindow("ext-meta:panel");
    assert.equal(typeof extWinId, "string");
    await settleSandboxMessages(25);
    assert.equal(capturedExternalShell !== null, true);
    assert.equal(
        "registerWindowType" in capturedExternalShell,
        false,
        "External sandbox shell must not expose registerWindowType"
    );
    assert.equal(typeof capturedExternalShell.mountWindowSlot, "function");
});

test("Part A: onOpenSystemFile queues pre-mount delivery to external sandbox viewer and revokes host grant on window close", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const receivedSystemFiles = [];
    const revokedTokens = [];
    let coreShell = null;
    const grantToken1 = "sys-grant-token-1";
    const grantToken2 = "sys-grant-token-2";
    let grantSeq = 0;

    const extViewerPlugin = {
        active: true,
        approvedHostPermissions: [],
        blockHandlers: [],
        declarativeViews: [],
        description: "External system file viewer.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [
            {
                extensions: [".webp"],
                mimeTypes: ["image/webp"],
                mode: "view",
                priority: 100,
                windowSlot: "viewer",
            },
        ],
        id: "ext-viewer",
        name: "External Viewer",
        origin: "external",
        packageFormat: "directory",
        permissions: [],
        required: false,
        riskCategory: "isolated_ui_context",
        riskLabel: "Medium (Sandboxed UI)",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: { entry: "ui/viewer.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "image",
                id: "viewer",
                order: 30,
                placement: "none",
                region: "window",
                title: "External Viewer",
                windowMode: "multi",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-viewer": {
                activate(context) {
                    context.shell.mountWindowSlot("viewer", {
                        mount({ container, launchParams }) {
                            container.textContent = launchParams?.systemFile?.fileName ?? "empty";
                            return () => {};
                        },
                        onOpenSystemFile(payload) {
                            receivedSystemFiles.push({
                                displayPath: payload?.systemFile?.displayPath ?? null,
                                fileName: payload?.systemFile?.fileName ?? null,
                                fileUrl: payload?.systemFile?.fileUrl ?? null,
                                hasFunctionRevoke: typeof payload?.systemFile?.revoke === "function",
                                mimeType: payload?.systemFile?.mimeType ?? null,
                                windowId: payload?.windowId ?? null,
                            });
                        },
                    });
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [structuredClone(CORE_DOCS_PLUGIN), structuredClone(extViewerPlugin)];
        },
        async pluginResolveSystemFileOpen(_pluginId, absolutePath) {
            grantSeq += 1;
            const grantToken = grantSeq === 1 ? grantToken1 : grantToken2;
            return {
                displayPath: absolutePath,
                fileName: absolutePath.split("/").pop(),
                grantToken,
                kind: "plugin_handled",
                mimeType: "image/webp",
                pluginId: "ext-viewer",
                sizeBytes: 1024,
                windowSlot: "viewer",
            };
        },
        resolveSystemFileUrl(token) {
            return `stratomicon-plugin://localhost/system-file/${token}`;
        },
        async revokeSystemFileGrant(token) {
            revokedTokens.push(token);
            return true;
        },
    });

    const app = mountApp({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async () =>
            createCoreDocsModule((ctx) => {
                coreShell = ctx.shell;
            }),
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    t.after(async () => {
        app.dispose();
        await settleSandboxMessages(20);
    });

    await app.ready;
    await settleSandboxMessages(20);

    // Open system file -> spawns new ext-viewer iframe and queues shell:open-system-file pre-mount!
    const opened = await coreShell.openSystemFile("/home/stefan/Pictures/first.webp");
    assert.equal(opened, true);
    await waitForSandboxCondition(() => receivedSystemFiles.length === 1);

    assert.equal(receivedSystemFiles[0].fileName, "first.webp");
    assert.equal(receivedSystemFiles[0].displayPath, "/home/stefan/Pictures/first.webp");
    assert.equal(receivedSystemFiles[0].mimeType, "image/webp");
    assert.equal(
        receivedSystemFiles[0].fileUrl,
        `stratomicon-plugin://localhost/system-file/${grantToken1}`
    );
    assert.equal(
        receivedSystemFiles[0].hasFunctionRevoke,
        false,
        "non-cloneable host functions must be stripped before sandbox postMessage"
    );
    assert.deepEqual(revokedTokens, [], "grant must remain active while viewer window is open");

    // Closing the viewer window revokes the single-file host grant cleanly.
    const viewerWindowId = receivedSystemFiles[0].windowId;
    assert.equal(typeof viewerWindowId, "string");
    await coreShell.closeWindow(viewerWindowId);
    await settleSandboxMessages(20);
    await flushMicrotasks();
    assert.deepEqual(revokedTokens, [grantToken1]);
});

test("Part A: onOpenSystemFile revokes grants immediately for missing windows, on sequential replacement, and unconditionally on disposeAll", async (t) => {
    const doc = createMockDocument();
    const revokedGrantIds = [];
    const extPlugin = {
        active: true,
        approvedHostPermissions: [],
        enabled: true,
        id: "ext-sys-grants",
        name: "System Grants",
        origin: "external",
        permissions: [],
        status: "active",
        ui: { entry: "ui/viewer.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "image",
                id: "viewer",
                order: 30,
                placement: "none",
                region: "window",
                title: "Viewer",
                windowMode: "multi",
            },
        ],
    };
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-sys-grants": {
                activate(context) {
                    context.shell.mountWindowSlot("viewer", {
                        mount() {
                            return () => {};
                        },
                        onOpenSystemFile() {},
                    });
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });
    let registeredSlotCallbacks = null;
    const disposers = new Set();
    const abortController = new AbortController();
    const activation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "mock-sys-grants",
            getWindowShell: () => ({ setExternalDrawerMirror() {} }),
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([[extPlugin.id, extPlugin]]),
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, p) => `mock-plugin://${id}/${p}`,
                },
                vaultSnapshot: { vaultPath: "/vault" },
            },
            workspaceStore: {
                getWindow: () => null,
                updateWindowDrawerState: () => {},
            },
        },
        extPlugin,
        () => ({
            isModalOpen: () => false,
            mountWindowSlot(_slotId, callbacks) {
                registeredSlotCallbacks = callbacks;
                return () => {};
            },
        }),
        disposers,
        abortController,
        () => true
    );
    t.after(() => activation.dispose());

    const makeGrant = (id) => ({
        displayPath: `/tmp/${id}.webp`,
        fileName: `${id}.webp`,
        fileUrl: `stratomicon-plugin://localhost/system-file/${id}`,
        mimeType: "image/webp",
        revoke: async () => {
            revokedGrantIds.push(id);
        },
    });

    // 1. onOpenSystemFile targeting an unknown/closed windowId revokes immediately!
    registeredSlotCallbacks.onOpenSystemFile({
        newWindow: false,
        systemFile: makeGrant("missing-win-grant"),
        windowId: "non-existent-window",
    });
    await flushMicrotasks();
    assert.deepEqual(
        revokedGrantIds,
        ["missing-win-grant"],
        "onOpenSystemFile for missing windowId must revoke grant immediately"
    );

    // 2. Mount window with grant-1, then deliver same grant-1 via initial onOpenSystemFile (stays active!),
    //    then replace with grant-2 via sequential onOpenSystemFile -> grant-1 must revoke immediately!
    const grant1 = makeGrant("grant-1");
    const grant2 = makeGrant("grant-2");
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    registeredSlotCallbacks.mount({
        container,
        launchParams: { systemFile: grant1 },
        windowId: "win-live-1",
        windowShell: {
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 500, sizeClass: "wide", width: 700 }),
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            setDirty() {},
            setHeaderActions() {},
            setHeaderBadge() {},
            setIcon() {},
            setSubtitle() {},
            setTitle() {},
        },
        workspaceId: 1,
    });
    await settleSandboxMessages(15);

    registeredSlotCallbacks.onOpenSystemFile({
        newWindow: false,
        systemFile: grant1,
        windowId: "win-live-1",
    });
    await flushMicrotasks();
    assert.deepEqual(
        revokedGrantIds,
        ["missing-win-grant"],
        "re-delivering the identical initial launch grant must not prematurely revoke it"
    );

    registeredSlotCallbacks.onOpenSystemFile({
        newWindow: false,
        systemFile: grant2,
        windowId: "win-live-1",
    });
    await flushMicrotasks();
    assert.deepEqual(
        revokedGrantIds,
        ["missing-win-grant", "grant-1"],
        "sequential onOpenSystemFile on the same window must revoke the replaced grant"
    );

    // 3. Unconditional disposeAll() revokes remaining active grant-2 even without calling window unmount.
    activation.dispose();
    await flushMicrotasks();
    assert.deepEqual(
        revokedGrantIds,
        ["missing-win-grant", "grant-1", "grant-2"],
        "disposeAll() must unconditionally revoke all tracked system-file grants"
    );
});

// ---------------------------------------------------------------------------
// Part B: Per-window state (`windowShell.registerStateProvider`)
// ---------------------------------------------------------------------------

test("Part B: sandbox windowShell.registerStateProvider isolates per-window state, prunes closed windows, preserves vault switch, blocks settings/forged windowId, and compacts orphans", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    let coreShell = null;
    const windowControllers = new Map();
    let settingsContext = null;
    const settingsStateEvents = [];

    const statefulExtPlugin = {
        active: true,
        approvedHostPermissions: [],
        blockHandlers: [],
        declarativeViews: [],
        description: "Multi-window stateful plugin.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "ext-stateful",
        name: "Stateful Explorer",
        origin: "external",
        packageFormat: "directory",
        permissions: ["settings:read"],
        required: false,
        riskCategory: "isolated_ui_context",
        riskLabel: "Medium (Sandboxed UI)",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: { entry: "ui/stateful.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "folder",
                id: "pane",
                order: 20,
                placement: "top",
                region: "window",
                title: "Explorer Pane",
                windowMode: "multi",
            },
            {
                id: "settings",
                order: 30,
                region: "settings",
                title: "Stateful Settings",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };

    const makeHarness = () => {
        const inner = createSandboxTestHarness({
            modulesByPluginId: {
                "ext-stateful": {
                    activate(context) {
                        context.shell.registerSettingsSection({
                            id: "settings",
                            mount(container) {
                                settingsContext = context;
                                container.textContent = "Stateful settings";
                            },
                            title: "Stateful Settings",
                        });
                        context.shell.mountWindowSlot("pane", ({ container, windowId, windowShell }) => {
                            let localState = { path: "/root", view: "list" };
                            let resetCount = 0;
                            let restoreHistory = [];
                            let failNextRestore = false;
                            const providerHandle = windowShell.registerStateProvider({
                                capture: () => ({ ...localState }),
                                resetToDefault() {
                                    resetCount += 1;
                                    localState = { path: "/root", view: "list" };
                                },
                                restore(entry) {
                                    restoreHistory.push(structuredClone(entry));
                                    if (failNextRestore || entry?.data?.corrupt === true) {
                                        failNextRestore = false;
                                        return false;
                                    }
                                    localState = {
                                        path: String(entry?.data?.path ?? "/root"),
                                        view: String(entry?.data?.view ?? "list"),
                                    };
                                    return true;
                                },
                                version: 1,
                            });
                            container.textContent = localState.path;
                            windowControllers.set(windowId, {
                                bridge: context.bridge,
                                getResetCount: () => resetCount,
                                getRestoreHistory: () => restoreHistory,
                                getState: () => ({ ...localState }),
                                markDirty: () => providerHandle.markDirty(),
                                setFailNextRestore: (v) => {
                                    failNextRestore = v;
                                },
                                setState(next) {
                                    localState = { ...localState, ...next };
                                    providerHandle.markDirty();
                                },
                            });
                            return () => {
                                providerHandle.dispose();
                                windowControllers.delete(windowId);
                            };
                        });
                        return { dispose() {} };
                    },
                },
            },
            testContext: t,
        });
        return {
            ...inner,
            onSandboxIframeMounted(info) {
                if (info?.initPayload && typeof info.initPayload === "object") {
                    info.initPayload.stateSaveDebounceMs = 5;
                }
                inner.onSandboxIframeMounted(info);
            },
        };
    };

    const transport1 = createSkeletonTransport({
        async listPlugins() {
            return [structuredClone(CORE_DOCS_PLUGIN), structuredClone(statefulExtPlugin)];
        },
    });
    transport1.workspaceStateByVault.set("/tmp/demo-vault", {
        plugins: {
            "ext-stateful": {
                data: {
                    __stratomiconPluginState: {
                        data: { themeHint: "compact" },
                        version: 1,
                    },
                    __stratomiconWindowStates: {
                        "orphan-dead-win": {
                            data: { folder: "/stale/orphan" },
                            version: 1,
                        },
                    },
                },
                updatedUtc: "2026-12-25T00:00:00Z",
                version: 1,
            },
        },
        shell: null,
    });
    const persistedByVault = transport1.workspaceStateByVault;
    const vaultKey = "/tmp/demo-vault";

    const harness1 = makeHarness();
    const host1 = createShellHost({
        documentObject: doc,
        fetchPluginAssetText: harness1.fetchPluginAssetText,
        globalObject: harness1.globalObject,
        importPluginModule: async () =>
            createCoreDocsModule((ctx) => {
                coreShell = ctx.shell;
            }),
        onSandboxIframeMounted: harness1.onSandboxIframeMounted,
        sessionStateDebounceMs: 10,
    });

    let win1Id = null;
    let win2Id = null;
    try {
        await host1.bootstrap(transport1);
        await settleSandboxMessages(25);

        // Spawn 2 explorer windows AND open settings iframe.
        win1Id = coreShell.spawnWindow("ext-stateful:pane");
        win2Id = coreShell.spawnWindow("ext-stateful:pane");
        assert.equal(typeof win1Id, "string");
        assert.equal(typeof win2Id, "string");
        assert.notEqual(win1Id, win2Id);
        await waitForSandboxCondition(
            () => windowControllers.has(win1Id) && windowControllers.has(win2Id)
        );

        // Open Settings tab to mount settings iframe.
        doc.getElementById("ribbon-settings-button").click();
        const settingsTab = [...doc.querySelectorAll(".settings-nav-item")].find(
            (btn) => btn.textContent.trim() === "Stateful Settings"
        );
        assert.equal(settingsTab !== undefined, true);
        settingsTab.click();
        await waitForSandboxCondition(() => settingsContext !== null);

        // Settings iframe must NOT expose windowShell.registerStateProvider and forging windowShell.state.save must reject!
        assert.equal(
            typeof settingsContext.windowShell?.registerStateProvider,
            "undefined",
            "settings surface must not expose windowShell.registerStateProvider"
        );
        await assert.rejects(
            () =>
                settingsContext.bridge.request("windowShell.state.save", {
                    data: { path: "/hacked-from-settings" },
                    version: 1,
                    windowId: win1Id,
                }),
            (err) => err?.code === "invalid_surface",
            "settings iframe forging windowShell.state.save must fail with invalid_surface"
        );
        // Track whether settings iframe receives session-state:flush or reset.
        settingsContext.bridge.on("session-state:flush", () => {
            settingsStateEvents.push("session-state:flush");
        });
        settingsContext.bridge.on("session-state:reset", () => {
            settingsStateEvents.push("session-state:reset");
        });
        doc.getElementById("settings-close-button").click();

        // Mutate Window 1 and Window 2 independently.
        windowControllers.get(win1Id).setState({ path: "/home/alpha", view: "grid" });
        windowControllers.get(win2Id).setState({ path: "/home/beta", view: "columns" });
        await waitForSandboxCondition(() => {
            const windows =
                persistedByVault.get(vaultKey)?.plugins?.["ext-stateful"]?.data
                    ?.__stratomiconWindowStates;
            return (
                windows?.[win1Id]?.data?.path === "/home/alpha" &&
                windows?.[win2Id]?.data?.path === "/home/beta"
            );
        });
        await settleSandboxMessages(10);

        // Window 1 forging windowId: win2Id in RPC params MUST write ONLY to host-pinned win1Id!
        await windowControllers.get(win1Id).bridge.request("windowShell.state.save", {
            data: { path: "/home/alpha-pinned", view: "grid" },
            immediate: true,
            version: 1,
            windowId: win2Id,
        });
        await settleSandboxMessages(25);

        const savedEnvelope1 = persistedByVault.get(vaultKey).plugins["ext-stateful"]?.data;
        assert.equal(
            savedEnvelope1?.__stratomiconPluginState?.data?.themeHint,
            "compact",
            "coexisting plugin-global state must remain intact"
        );
        assert.equal(
            savedEnvelope1?.__stratomiconWindowStates?.[win1Id]?.data?.path,
            "/home/alpha-pinned",
            "forged windowId param must be ignored and written to host-pinned win1Id"
        );
        assert.equal(
            savedEnvelope1?.__stratomiconWindowStates?.[win2Id]?.data?.path,
            "/home/beta",
            "win2Id state must remain untouched by win1Id forge attempt"
        );
        assert.equal(
            "orphan-dead-win" in (savedEnvelope1?.__stratomiconWindowStates ?? {}),
            false,
            "orphaned dead windowId keys not in workspaceStore must be compacted on persist"
        );

        // Real vault switch -> captures & flushes ALL open windows (preserving unsaved state) WITHOUT pruning or flushing settings iframe!
        // Mutate win2 without waiting for debounce so flush must actively capture it during vault switch.
        windowControllers.get(win2Id).setState({ path: "/home/beta-unsaved-before-switch", view: "columns" });
        await coreShell.openVault("/tmp/vault-two");
        await settleSandboxMessages(35);
        assert.deepEqual(
            settingsStateEvents,
            [],
            "settings iframe must never receive session-state:flush or session-state:reset"
        );
        const savedBeforeSwitch = persistedByVault.get(vaultKey).plugins["ext-stateful"]?.data;
        assert.equal(
            savedBeforeSwitch?.__stratomiconWindowStates?.[win1Id]?.data?.path,
            "/home/alpha-pinned",
            "vault switch must preserve open Window 1 without pruning"
        );
        assert.equal(
            savedBeforeSwitch?.__stratomiconWindowStates?.[win2Id]?.data?.path,
            "/home/beta-unsaved-before-switch",
            "vault switch captureAndFlushAll must flush Window 2's latest state before switching"
        );

        // Switch back to original vault -> both open windows restore independently!
        await coreShell.openVault(vaultKey);
        await waitForSandboxCondition(
            () => windowControllers.has(win1Id) && windowControllers.has(win2Id)
        );
        await settleSandboxMessages(35);
        assert.equal(windowControllers.get(win1Id).getState().path, "/home/alpha-pinned");
        assert.equal(windowControllers.get(win2Id).getState().path, "/home/beta-unsaved-before-switch");

        // Update win2 back to /home/beta for subsequent assertions.
        windowControllers.get(win2Id).setState({ path: "/home/beta", view: "columns" });
        await waitForSandboxCondition(
            () =>
                persistedByVault.get(vaultKey)?.plugins?.["ext-stateful"]?.data
                    ?.__stratomiconWindowStates?.[win2Id]?.data?.path === "/home/beta"
        );
        await settleSandboxMessages(10);

        // Close Window 1 via user closeWindow -> prunes ONLY Window 1 (even against late unmount flush!), keeps Window 2!
        await coreShell.closeWindow(win1Id);
        await waitForSandboxCondition(
            () =>
                !(
                    win1Id in
                    (persistedByVault.get(vaultKey)?.plugins?.["ext-stateful"]?.data
                        ?.__stratomiconWindowStates ?? {})
                )
        );
        await settleSandboxMessages(15);
        const savedAfterClose = persistedByVault.get(vaultKey).plugins["ext-stateful"]?.data;
        assert.equal(
            win1Id in (savedAfterClose?.__stratomiconWindowStates ?? {}),
            false,
            "user closing Window 1 must prune Window 1 state without resurrection by unmount flush"
        );
        assert.equal(
            savedAfterClose?.__stratomiconWindowStates?.[win2Id]?.data?.path,
            "/home/beta",
            "closing Window 1 must keep Window 2 state intact"
        );

        // Spawn Window 3 and save state, then shut down host1 cleanly (preserving Window 2 + Window 3).
        const win3Id = coreShell.spawnWindow("ext-stateful:pane");
        await waitForSandboxCondition(() => windowControllers.has(win3Id));
        windowControllers.get(win3Id).setState({ path: "/home/gamma", view: "details" });
        await waitForSandboxCondition(
            () =>
                persistedByVault.get(vaultKey)?.plugins?.["ext-stateful"]?.data
                    ?.__stratomiconWindowStates?.[win3Id]?.data?.path === "/home/gamma"
        );
        await settleSandboxMessages(10);

        // Corrupt Window 3's persisted entry in store to verify per-window broken-restore isolation on session 2!
        persistedByVault.get(vaultKey).plugins["ext-stateful"].data.__stratomiconWindowStates[
            win3Id
        ] = { data: { corrupt: true }, version: 1 };

        host1.dispose();
        await settleSandboxMessages(25);

        // Session 2: remount fresh host against same persisted vault state -> Window 2 restores cleanly, Window 3 resets & clears ONLY itself!
        windowControllers.clear();
        const doc2 = createMockDocumentFromIndexHtml();
        const harness2 = makeHarness();
        const host2 = createShellHost({
            documentObject: doc2,
            fetchPluginAssetText: harness2.fetchPluginAssetText,
            globalObject: harness2.globalObject,
            importPluginModule: async () => createCoreDocsModule(),
            onSandboxIframeMounted: harness2.onSandboxIframeMounted,
            sessionStateDebounceMs: 10,
        });
        try {
            await host2.bootstrap(transport1);
            await waitForSandboxCondition(
                () => windowControllers.has(win2Id) && windowControllers.has(win3Id)
            );
            await settleSandboxMessages(35);

            assert.equal(windowControllers.get(win2Id).getState().path, "/home/beta");
            assert.equal(windowControllers.get(win2Id).getState().view, "columns");
            assert.equal(windowControllers.get(win2Id).getResetCount(), 0);

            assert.equal(
                windowControllers.get(win3Id).getResetCount(),
                1,
                "broken Window 3 restore must invoke resetToDefault()"
            );
            assert.equal(windowControllers.get(win3Id).getState().path, "/root");

            await waitForSandboxCondition(
                () =>
                    !(
                        win3Id in
                        (persistedByVault.get(vaultKey)?.plugins?.["ext-stateful"]?.data
                            ?.__stratomiconWindowStates ?? {})
                    )
            );
            const afterPartialReset =
                persistedByVault.get(vaultKey).plugins["ext-stateful"]?.data;
            assert.equal(
                afterPartialReset?.__stratomiconWindowStates?.[win2Id]?.data?.path,
                "/home/beta",
                "clearing broken Window 3 must preserve healthy Window 2 state"
            );
            assert.equal(
                win3Id in (afterPartialReset?.__stratomiconWindowStates ?? {}),
                false,
                "broken Window 3 state must be cleared"
            );
        } finally {
            host2.dispose();
            await settleSandboxMessages(20);
        }
    } finally {
        host1.dispose();
        await settleSandboxMessages(20);
    }
});

test("Part B: Core WindowShellApi exposes 19 methods including registerStateProvider with save, restore, and close pruning", async (t) => {
    const doc = createMockDocument();
    const record = {
        drawerState: {
            activeBottomViewId: null,
            activeLeftViewId: null,
            activeRightViewId: null,
            bottomHeightPx: 180,
            bottomOpen: false,
            leftOpen: false,
            leftWidthPx: 228,
            rightOpen: false,
            rightWidthPx: 236,
        },
        icon: "folder",
        pluginId: "core-state",
        title: "Core State",
        typeId: "core-state:main",
        windowId: "win-core-1",
        workspaceId: 1,
    };
    const registeredProviders = [];
    const shell = createWindowShell({
        callbacks: {
            onClose() {},
            onDrawerStateChange() {},
            onFocus() {},
            onOpenActionMenu() {},
            onRegisterStateProvider(windowId, pluginId, provider) {
                registeredProviders.push({ pluginId, provider, windowId });
                return () => {
                    registeredProviders.push({ disposed: true, windowId });
                };
            },
            onStartDrawerResize() {},
            onStartWindowDrag() {},
            onToggleMaximize() {},
        },
        documentObject: doc,
        record,
        typeSpec: { icon: "folder", title: "Core State", typeId: "core-state:main" },
    });
    t.after(() => shell.dispose());

    assert.equal(
        Object.keys(shell.windowShellApi).length,
        23,
        "WindowShellApi must expose 23 contract methods"
    );
    assert.equal(typeof shell.windowShellApi.registerStateProvider, "function");
    assert.equal(typeof shell.windowShellApi.getPresentationMode, "function");
    assert.equal(typeof shell.windowShellApi.setPresentationMode, "function");
    assert.equal(typeof shell.windowShellApi.exitPresentationMode, "function");
    assert.equal(typeof shell.windowShellApi.onPresentationModeChange, "function");

    const handle = shell.windowShellApi.registerStateProvider({
        capture: () => ({ tab: "files" }),
        restore: () => true,
        version: 1,
    });
    assert.equal(typeof handle, "function");
    assert.equal(typeof handle.dispose, "function");
    assert.equal(typeof handle.markDirty, "function");
    assert.equal(registeredProviders.length, 1);
    assert.equal(registeredProviders[0].windowId, "win-core-1");
    assert.equal(registeredProviders[0].pluginId, "core-state");

    shell.dispose();
    assert.equal(registeredProviders.at(-1)?.disposed, true, "window dispose must unregister state provider");

    // End-to-end Core plugin host test for two windows saving, restoring, and pruning independently.
    const hostDoc = createMockDocumentFromIndexHtml();
    const coreControllers = new Map();
    let coreApi = null;
    const corePluginDesc = {
        ...CORE_DOCS_PLUGIN,
        id: "core-multi",
        name: "Core Multi",
        ui: { entry: "ui/core-multi.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: true,
                icon: "folder",
                id: "pane",
                order: 10,
                placement: "top",
                region: "window",
                title: "Core Multi",
                windowMode: "multi",
            },
        ],
    };
    const coreModule = {
        activate(context) {
            coreApi = context.shell;
            const dispose = context.shell.mountWindowSlot("pane", ({ windowId, windowShell }) => {
                let cursor = 0;
                const stateHandle = windowShell.registerStateProvider({
                    capture: () => ({ cursor }),
                    resetToDefault() {
                        cursor = 0;
                    },
                    restore(entry) {
                        cursor = Number(entry?.data?.cursor ?? 0);
                        return true;
                    },
                    version: 1,
                });
                coreControllers.set(windowId, {
                    getCursor: () => cursor,
                    setCursor(next) {
                        cursor = next;
                        stateHandle.markDirty();
                    },
                });
                return () => {
                    stateHandle.dispose();
                    coreControllers.delete(windowId);
                };
            });
            return { dispose };
        },
    };
    const transport = createSkeletonTransport({
        async listPlugins() {
            return [structuredClone(corePluginDesc)];
        },
    });
    const getPersisted = () =>
        transport.workspaceStateByVault.get("/tmp/demo-vault") ?? { plugins: {}, shell: null };

    const hostA = createShellHost({
        documentObject: hostDoc,
        globalObject: createMockGlobalObject({ innerHeight: 860, innerWidth: 1344 }),
        importPluginModule: async () => coreModule,
        sessionStateDebounceMs: 0,
    });
    await hostA.bootstrap(transport);
    await flushMicrotasks();

    const w1 = hostA.workspaceStore.getWorkspaceWindows(1)[0].windowId;
    const w2 = coreApi.spawnWindow("core-multi:pane");
    coreControllers.get(w1).setCursor(42);
    coreControllers.get(w2).setCursor(99);
    await waitForSandboxCondition(
        () =>
            getPersisted().plugins["core-multi"]?.data?.__stratomiconWindowStates?.[w1]?.data
                ?.cursor === 42 &&
            getPersisted().plugins["core-multi"]?.data?.__stratomiconWindowStates?.[w2]?.data
                ?.cursor === 99
    );
    await flushMicrotasks();

    // Closing w1 prunes ONLY w1; w2 remains persisted for reload.
    await coreApi.closeWindow(w1);
    await waitForSandboxCondition(
        () => !(w1 in (getPersisted().plugins["core-multi"]?.data?.__stratomiconWindowStates ?? {}))
    );
    await flushMicrotasks();
    assert.equal(
        w1 in (getPersisted().plugins["core-multi"]?.data?.__stratomiconWindowStates ?? {}),
        false
    );
    assert.equal(
        getPersisted().plugins["core-multi"]?.data?.__stratomiconWindowStates?.[w2]?.data?.cursor,
        99
    );
    hostA.dispose();

    // Reload into fresh host -> w2 restores cursor 99!
    coreControllers.clear();
    const hostB = createShellHost({
        documentObject: createMockDocumentFromIndexHtml(),
        globalObject: createMockGlobalObject({ innerHeight: 860, innerWidth: 1344 }),
        importPluginModule: async () => coreModule,
        sessionStateDebounceMs: 0,
    });
    t.after(() => hostB.dispose());
    await hostB.bootstrap(transport);
    await flushMicrotasks();
    assert.equal(coreControllers.get(w2)?.getCursor(), 99);
});

// ---------------------------------------------------------------------------
// Part C: Host-managed idempotent commands & actions (`routing`)
// ---------------------------------------------------------------------------

test("Part C: multi-window external registerCommand/registerAction is idempotent, routes focused_window & spawn_or_focus, counts quota once, and validates params", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    let coreShell = null;
    const runsByWindow = [];
    const perWindowShells = new Map();
    const registrationErrors = [];
    let pluginEnabled = true;

    const multiCmdPlugin = {
        active: true,
        approvedHostPermissions: [],
        blockHandlers: [],
        declarativeViews: [],
        description: "Multi-window command plugin.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "ext-cmd-multi",
        name: "Multi Cmd",
        origin: "external",
        packageFormat: "directory",
        permissions: [],
        required: false,
        riskCategory: "isolated_ui_context",
        riskLabel: "Medium (Sandboxed UI)",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: { entry: "ui/multi-cmd.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                icon: "folder",
                id: "primary",
                order: 20,
                placement: "top",
                region: "window",
                title: "Multi Primary",
                windowMode: "multi",
            },
            {
                default: false,
                icon: "search",
                id: "search",
                order: 25,
                placement: "top",
                region: "window",
                title: "Multi Search",
                windowMode: "multi",
            },
        ],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-cmd-multi": {
                activate(context) {
                    const mountPane = ({ container, windowId }) => {
                        perWindowShells.set(windowId, { bridge: context.bridge, shell: context.shell });
                        container.textContent = `Window ${windowId}`;
                        const d1 = context.shell.registerCommand({
                            id: "refresh",
                            routing: "focused_window",
                            run() {
                                runsByWindow.push({ cmd: "refresh", windowId });
                            },
                            title: "Refresh active pane",
                        });
                        const d2 = context.shell.registerCommand({
                            id: "open-search",
                            routing: "spawn_or_focus",
                            run() {
                                runsByWindow.push({ cmd: "open-search", windowId });
                            },
                            title: "Open search pane",
                            windowTypeId: "ext-cmd-multi:search",
                        });
                        const d3 = context.shell.registerAction({
                            contexts: ["vault-file"],
                            id: "inspect-item",
                            routing: "focused_window",
                            run(actionCtx) {
                                runsByWindow.push({
                                    cmd: "inspect-item",
                                    item: actionCtx?.data?.name ?? null,
                                    windowId,
                                });
                            },
                            title: "Inspect item",
                        });
                        return () => {
                            d3();
                            d2();
                            d1();
                            perWindowShells.delete(windowId);
                        };
                    };
                    const m1 = context.shell.mountWindowSlot("primary", mountPane);
                    const m2 = context.shell.mountWindowSlot("search", mountPane);
                    return {
                        dispose() {
                            m2();
                            m1();
                        },
                    };
                },
            },
        },
        testContext: t,
    });

    let emitCoreEvent = null;
    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                structuredClone(CORE_DOCS_PLUGIN),
                {
                    ...structuredClone(multiCmdPlugin),
                    active: pluginEnabled,
                    enabled: pluginEnabled,
                    status: pluginEnabled ? "active" : "disabled",
                },
            ];
        },
        subscribeEvents(handler) {
            emitCoreEvent = handler;
            return () => {
                emitCoreEvent = null;
            };
        },
    });

    const host = createShellHost({
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async () =>
            createCoreDocsModule((ctx) => {
                coreShell = ctx.shell;
            }),
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
    });
    t.after(async () => {
        host.dispose();
        await settleSandboxMessages(20);
    });

    await host.bootstrap(transport);
    await settleSandboxMessages(20);

    // 1. Open Window 1 and Window 2 of ext-cmd-multi:primary -> Window 2 registers the exact same commands idempotently!
    const win1Id = coreShell.spawnWindow("ext-cmd-multi:primary");
    await waitForSandboxCondition(() => perWindowShells.has(win1Id));
    const win2Id = coreShell.spawnWindow("ext-cmd-multi:primary");
    await waitForSandboxCondition(() => perWindowShells.has(win2Id));
    await settleSandboxMessages(25);

    // Verify validation rejects invalid routing and foreign/undeclared windowTypeId.
    await assert.rejects(
        () =>
            perWindowShells.get(win1Id).bridge.request("shell.registerCommand", {
                id: "bad-routing",
                routing: "broadcast_all",
                title: "Bad routing",
            }),
        (err) => err?.code === "invalid_params"
    );
    await assert.rejects(
        () =>
            perWindowShells.get(win1Id).bridge.request("shell.registerCommand", {
                id: "foreign-type",
                routing: "spawn_or_focus",
                title: "Foreign type",
                windowTypeId: "app-docs:documents",
            }),
        (err) => err?.code === "invalid_params"
    );
    await assert.rejects(
        () =>
            perWindowShells.get(win1Id).bridge.request("shell.registerCommand", {
                id: "undeclared-type",
                routing: "spawn_or_focus",
                title: "Undeclared type",
                windowTypeId: "ext-cmd-multi:nonexistent",
            }),
        (err) => err?.code === "invalid_params"
    );

    // 2. Single quota accounting: already have 3 commands ("refresh", "open-search", "inspect-item").
    //    Register 29 MORE unique commands from BOTH Window 1 and Window 2 (total 32 unique across 2 windows!) -> all succeed!
    //    33rd unique command rejects with quota_exceeded.
    const extraDisposers = [];
    for (let index = 0; index < 29; index += 1) {
        const id = `quota-cmd-${index}`;
        await perWindowShells.get(win1Id).bridge.request("shell.registerCommand", {
            id,
            routing: "focused_window",
            title: `Quota ${index}`,
        });
        await perWindowShells.get(win2Id).bridge.request("shell.registerCommand", {
            id,
            routing: "focused_window",
            title: `Quota ${index}`,
        });
        extraDisposers.push(id);
    }
    await assert.rejects(
        () =>
            perWindowShells.get(win1Id).bridge.request("shell.registerCommand", {
                id: "quota-overflow-33",
                routing: "focused_window",
                title: "Overflow",
            }),
        (err) => err?.code === "too_many_requests",
        "33rd unique command must hit MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32"
    );
    // Clean up extra quota test commands.
    for (const id of extraDisposers) {
        await perWindowShells.get(win1Id).bridge.request("shell.unregisterCommand", { id });
        await perWindowShells.get(win2Id).bridge.request("shell.unregisterCommand", { id });
    }

    // 3. focused_window routing: Window 2 is currently focused -> runs ONLY in Window 2!
    host.workspaceStore.focusWindow(win2Id);
    await settleSandboxMessages(10);
    doc.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
    const refreshRow = doc.querySelector('.tile-switcher-row[data-command-id="ext-cmd-multi:refresh"]');
    assert.equal(refreshRow !== null, true, "refresh command must be listed in Command Palette");
    refreshRow.click();
    await waitForSandboxCondition(() => runsByWindow.length === 1);
    assert.deepEqual(runsByWindow[0], { cmd: "refresh", windowId: win2Id });

    // Switch focus to Window 1 -> runs ONLY in Window 1!
    host.workspaceStore.focusWindow(win1Id);
    await settleSandboxMessages(10);
    doc.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
    doc.querySelector('.tile-switcher-row[data-command-id="ext-cmd-multi:refresh"]').click();
    await waitForSandboxCondition(() => runsByWindow.length === 2);
    assert.deepEqual(runsByWindow[1], { cmd: "refresh", windowId: win1Id });

    // Switch focus to Core Documents window -> falls back to most-recently-focused matching window (Window 1)!
    const docsWinId = host.workspaceStore
        .getAllWindows()
        .find((win) => win.typeId === "app-docs:documents").windowId;
    host.workspaceStore.focusWindow(docsWinId);
    await settleSandboxMessages(10);
    doc.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
    doc.querySelector('.tile-switcher-row[data-command-id="ext-cmd-multi:refresh"]').click();
    await waitForSandboxCondition(() => runsByWindow.length === 3);
    assert.deepEqual(runsByWindow[2], { cmd: "refresh", windowId: win1Id });

    // 4. Closing Window 1 keeps command active while Window 2 remains open!
    await coreShell.closeWindow(win1Id);
    await settleSandboxMessages(25);
    doc.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
    const refreshRowAfterWin1Close = doc.querySelector(
        '.tile-switcher-row[data-command-id="ext-cmd-multi:refresh"]'
    );
    assert.equal(
        refreshRowAfterWin1Close !== null,
        true,
        "closing Window 1 must keep shared command active while Window 2 holds it"
    );
    refreshRowAfterWin1Close.click();
    await waitForSandboxCondition(() => runsByWindow.length === 4);
    assert.deepEqual(runsByWindow[3], { cmd: "refresh", windowId: win2Id });

    // 5. Closing Window 2 removes focused_window command, while spawn_or_focus command SURVIVES at 0 open windows!
    await coreShell.closeWindow(win2Id);
    await settleSandboxMessages(25);
    doc.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
    assert.equal(
        doc.querySelector('.tile-switcher-row[data-command-id="ext-cmd-multi:refresh"]'),
        null,
        "focused_window command must unregister when last holder closes"
    );
    const openSearchRow = doc.querySelector(
        '.tile-switcher-row[data-command-id="ext-cmd-multi:open-search"]'
    );
    assert.equal(
        openSearchRow !== null,
        true,
        "spawn_or_focus command must survive across zero open windows"
    );

    // Executing spawn_or_focus at 0 open windows spawns ext-cmd-multi:search and delivers queued shell:command-run!
    openSearchRow.click();
    await waitForSandboxCondition(() => runsByWindow.length === 5);
    const spawnedSearchWin = host.workspaceStore
        .getAllWindows()
        .find((win) => win.typeId === "ext-cmd-multi:search");
    assert.equal(spawnedSearchWin !== undefined, true, "spawn_or_focus must spawn target windowTypeId");
    assert.deepEqual(runsByWindow[4], {
        cmd: "open-search",
        windowId: spawnedSearchWin.windowId,
    });

    // Executing spawn_or_focus while search window IS open focuses it without spawning a duplicate!
    host.workspaceStore.focusWindow(docsWinId);
    await settleSandboxMessages(10);
    await new Promise((resolve) => setTimeout(resolve, 110));
    doc.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
    doc.querySelector('.tile-switcher-row[data-command-id="ext-cmd-multi:open-search"]').click();
    await waitForSandboxCondition(() => runsByWindow.length === 6);
    const searchWindowsAfterFocus = host.workspaceStore
        .getAllWindows()
        .filter((win) => win.typeId === "ext-cmd-multi:search");
    assert.equal(searchWindowsAfterFocus.length, 1, "spawn_or_focus must reuse existing matching window");
    assert.equal(host.workspaceStore.getActiveWorkspace().focusedWindowId, spawnedSearchWin.windowId);
    assert.deepEqual(runsByWindow[5], {
        cmd: "open-search",
        windowId: spawnedSearchWin.windowId,
    });

    // 6. Full plugin unload removes even surviving spawn_or_focus commands!
    pluginEnabled = false;
    emitCoreEvent?.({
        event: { type: "plugins_changed" },
        seq: 10,
        source: "api",
        vaultEpoch: 1,
    });
    await settleSandboxMessages(25);
    await flushMicrotasks();
    doc.dispatchEvent({ altKey: true, key: "P", shiftKey: true, type: "keydown" });
    assert.equal(
        doc.querySelector('.tile-switcher-row[data-command-id="ext-cmd-multi:open-search"]'),
        null,
        "plugin unload must dispose surviving spawn_or_focus commands"
    );
    assert.deepEqual(registrationErrors, []);
});
