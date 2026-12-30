// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildRpcMethodTable } from "../../frontend/plugin-host/iframe_rpc_methods.js";
import {
    STRATOMICON_UI,
    STRATOMICON_UI_VERSION,
    createPluginTestHost,
    loadPluginDescriptorFromDir,
} from "../../sdk/plugin-test-host/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MOCK_EXTERNAL_DIR = path.join(REPO_ROOT, "plugins", "examples", "mock-external");
const TASK_TRACKER_DIR = path.join(REPO_ROOT, "plugins", "examples", "task-tracker");
const PLUGIN_API_CONTRACT_PATH = path.join(
    REPO_ROOT,
    "docs",
    "contracts",
    "plugin-api-contract.json"
);

test("plugin-api-contract.json matches live STRATOMICON_UI version and exported namespaces", () => {
    const contract = JSON.parse(fs.readFileSync(PLUGIN_API_CONTRACT_PATH, "utf8"));
    assert.equal(contract.pluginSpecVersion, "0.5.0", "pluginSpecVersion must be 0.5.0");
    assert.equal(contract.uiKitVersion, STRATOMICON_UI_VERSION, "uiKitVersion must match STRATOMICON_UI_VERSION");
    assert.equal(contract.bridgeProtocolVersion, "plugin-bridge/1", "bridgeProtocolVersion must match");

    for (const [namespace, expectedKeys] of Object.entries(contract.uiKit.namespaces)) {
        const liveNamespace = STRATOMICON_UI[namespace];
        assert.equal(typeof liveNamespace, "object", `STRATOMICON_UI.${namespace} must exist`);
        const liveKeys = Object.keys(liveNamespace).sort();
        assert.deepEqual(
            liveKeys,
            [...expectedKeys].sort(),
            `STRATOMICON_UI.${namespace} exports must match plugin-api-contract.json`
        );
    }

    const baseRpcOptions = {
        fileCallbacks: { onOpenExternally: () => {} },
        loadPluginModule: () => {},
        nomCallbacks: {
            onCancelEdit: () => {},
            onChange: () => {},
            onCommit: () => {},
            onStartEdit: () => {},
            reportHeight: () => {},
        },
        plugin: { id: "contract-probe", origin: "external", permissions: [] },
        scopedConfig: {},
        scopedFiles: {},
        scopedLog: {},
        scopedPreviews: {},
        scopedState: {},
        scopedSystemFs: {},
        scopedThumbnailRpc: {},
        scopedTransport: {},
        scopedWindowState: {},
        shellApi: {},
        surfaceCallbacks: { onReportHeight: () => {} },
        windowShellCallbacks: {
            close: () => {},
            focus: () => {},
            getMetrics: () => {},
            setDirty: () => {},
            setHeaderActions: () => {},
            setHeaderBadge: () => {},
            setIcon: () => {},
            setSubtitle: () => {},
            setTitle: () => {},
            startTransferDrag: () => {},
        },
    };
    const liveRpcMethods = new Set();
    for (const surface of ["window", "settings", "nom", "file"]) {
        const table = buildRpcMethodTable({ ...baseRpcOptions, surface }, new Set());
        for (const methodName of table.keys()) {
            liveRpcMethods.add(methodName);
        }
    }
    assert.deepEqual(
        [...liveRpcMethods].sort(),
        [...contract.bridgeRpcMethods].sort(),
        "live plugin-bridge/1 RPC method table across all surfaces must match plugin-api-contract.json"
    );
});

test("loadPluginDescriptorFromDir parses real mock-external and task-tracker manifests and rulesets directly from disk", () => {
    const mockBundle = loadPluginDescriptorFromDir(MOCK_EXTERNAL_DIR);
    assert.equal(mockBundle.descriptor.id, "mock-external");
    assert.equal(mockBundle.descriptor.origin, "external");
    assert.equal(mockBundle.descriptor.hasUi, true);
    assert.equal(mockBundle.descriptor.ui.entry, "ui/mock-external.js");
    assert.equal(mockBundle.descriptor.ui.styles, "ui/mock-external.css");
    assert.equal(mockBundle.descriptor.uiSlots.length, 2);
    assert.equal(mockBundle.descriptor.uiSlots[0].id, "mock-panel");
    assert.equal(mockBundle.descriptor.uiSlots[0].region, "window");
    assert.equal(mockBundle.descriptor.uiSlots[1].region, "settings");
    assert.equal(mockBundle.descriptor.permissions.includes("config:read"), true);
    assert.equal(mockBundle.descriptor.permissions.includes("config:write"), true);
    assert.equal(mockBundle.descriptor.packageSha256.length, 64);
    assert.equal(mockBundle.schema.blockRules.length, 1);
    assert.equal(mockBundle.schema.blockRules[0].directive, "mock-external::config");
    assert.equal(mockBundle.schema.blockRules[0].fields[0].name, "ping_count");

    const trackerBundle = loadPluginDescriptorFromDir(TASK_TRACKER_DIR);
    assert.equal(trackerBundle.descriptor.id, "task-tracker");
    assert.equal(trackerBundle.descriptor.hasUi, false);
    assert.equal(trackerBundle.descriptor.views.length, 3);
    assert.equal(trackerBundle.descriptor.rulesets.length, 1);
    assert.equal(trackerBundle.schema.entityRules.length >= 1, true);
});

test("loadPluginDescriptorFromDir detects manifest drift (wrong plugin_spec or missing declared entry)", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratomicon-sdk-drift-"));
    try {
        fs.mkdirSync(path.join(tempDir, "ui"), { recursive: true });
        fs.writeFileSync(
            path.join(tempDir, "plugin.nom"),
            [
                "NOM 1.0.0",
                "",
                "plugin 7dRfT00001 2026-12-30T00:00:00Z {",
                "    plugin_spec 0.4.0",
                "    id drift-test",
                '    name "Drift test"',
                "    version 0.1.0",
                "    origin external",
                "}",
                "",
            ].join("\n"),
            "utf8"
        );
        assert.throws(
            () => loadPluginDescriptorFromDir(tempDir),
            /expected '0\.5\.0'/,
            "outdated plugin_spec 0.4.0 must fail immediately"
        );

        fs.writeFileSync(
            path.join(tempDir, "plugin.nom"),
            [
                "NOM 1.0.0",
                "",
                "plugin 7dRfT00001 2026-12-30T00:00:00Z {",
                "    plugin_spec 0.5.0",
                "    id drift-test",
                '    name "Drift test"',
                "    version 0.1.0",
                "    origin external",
                "    ui ui-main 2026-12-30T00:00:00Z {",
                '        entry "ui/missing.js"',
                "    }",
                "}",
                "",
            ].join("\n"),
            "utf8"
        );
        assert.throws(
            () => loadPluginDescriptorFromDir(tempDir),
            /does not exist: ui\/missing\.js/,
            "missing declared ui.entry file must fail immediately"
        );
    } finally {
        fs.rmSync(tempDir, { force: true, recursive: true });
    }
});

test("createPluginTestHost boots mock-external from disk, mounts Tile Window & Settings, and persists config cleanly", async (t) => {
    const host = await createPluginTestHost({
        initialConfig: {
            "mock-external": { ping_count: 2 },
        },
        pluginDir: MOCK_EXTERNAL_DIR,
        testContext: t,
    });

    assert.equal(host.descriptor.id, "mock-external");
    assert.equal(host.getPluginConfig().ping_count, 2);

    const mountedWin = await host.mountWindow("mock-panel");
    assert.equal(typeof mountedWin.windowId, "string");
    assert.equal(mountedWin.windowId.length > 0, true);
    assert.equal(Boolean(mountedWin.container), true, "sandboxed window body must be mounted");

    const counterBefore = mountedWin.container.querySelector("[data-mock-external-counter]");
    assert.equal(Boolean(counterBefore), true, "mock-external counter element must render");
    assert.equal(
        counterBefore.textContent,
        "Recorded test pings: 2",
        "mounted window must read initial plugin config over plugin-bridge/1"
    );

    const pingButton = mountedWin.container.querySelector('[data-action="mock-external-ping"]');
    assert.equal(Boolean(pingButton), true, "ping button must exist");
    pingButton.dispatchEvent({ bubbles: true, type: "click" });
    await host.settle();

    assert.equal(host.getPluginConfig().ping_count, 3, "clicking ping must persist updated ping_count");
    assert.equal(counterBefore.textContent, "Recorded test pings: 3");

    const settingsTab = await host.openSettings();
    assert.equal(Boolean(settingsTab.container), true, "settings iframe must mount");
    const settingsCounter = settingsTab.container.querySelector("[data-mock-external-counter]");
    assert.equal(Boolean(settingsCounter), true, "settings view must render counter");
    assert.equal(settingsCounter.textContent, "Recorded test pings: 3");

    await settingsTab.close();
    await mountedWin.close();
    await host.dispose();
});
