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
        scopedFiles: {},
        scopedLog: {},
        scopedPreviews: {},
        scopedSettings: {},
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
    assert.equal(mockBundle.descriptor.permissions.includes("settings:read"), true);
    assert.equal(mockBundle.descriptor.permissions.includes("settings:write"), true);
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

test("createPluginTestHost boots mock-external from disk, mounts Tile Window & Settings, and persists settings cleanly", async (t) => {
    const host = await createPluginTestHost({
        initialSettings: {
            "mock-external": { ping_count: 2 },
        },
        pluginDir: MOCK_EXTERNAL_DIR,
        testContext: t,
    });

    assert.equal(host.descriptor.id, "mock-external");
    assert.equal(host.getPluginSettings().ping_count, 2);

    const mountedWin = await host.mountWindow("mock-panel");
    assert.equal(typeof mountedWin.windowId, "string");
    assert.equal(mountedWin.windowId.length > 0, true);
    assert.equal(Boolean(mountedWin.container), true, "sandboxed window body must be mounted");

    const counterBefore = mountedWin.container.querySelector("[data-mock-external-counter]");
    assert.equal(Boolean(counterBefore), true, "mock-external counter element must render");
    assert.equal(
        counterBefore.textContent,
        "Recorded test pings: 2",
        "mounted window must read initial plugin settings over plugin-bridge/1"
    );

    const pingButton = mountedWin.container.querySelector('[data-action="mock-external-ping"]');
    assert.equal(Boolean(pingButton), true, "ping button must exist");
    pingButton.dispatchEvent({ bubbles: true, type: "click" });
    await host.settle();

    assert.equal(host.getPluginSettings().ping_count, 3, "clicking ping must persist updated ping_count");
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

test("createPluginTestHost.mountNomBlock renders defineNomElement block, captures chrome/input/commit, updates nomContext, and unmounts cleanly", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratomicon-sdk-nom-block-"));
    t.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
    fs.mkdirSync(path.join(tempDir, "ui"), { recursive: true });
    fs.mkdirSync(path.join(tempDir, "rulesets"), { recursive: true });

    fs.writeFileSync(
        path.join(tempDir, "plugin.nom"),
        [
            "NOM 1.0.0",
            "",
            "plugin 8nOmBlK001 2026-12-30T00:00:00Z {",
            "    plugin_spec 0.5.0",
            "    id card-kit",
            '    name "Card kit"',
            "    version 0.1.0",
            "    origin external",
            "",
            "    ui ui-main 2026-12-30T00:00:00Z {",
            '        entry "ui/card-kit.js"',
            "    }",
            "",
            "    ruleset_file rs-card 2026-12-30T00:00:00Z {",
            '        path "rulesets/card.nom"',
            "    }",
            "",
            "    block_handler bh-card 2026-12-30T00:00:00Z {",
            "        directive card-kit::card",
            "        applies_to *",
            "        tag_name card-kit-block",
            "        priority 100",
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    fs.writeFileSync(
        path.join(tempDir, "rulesets", "card.nom"),
        [
            "NOM 1.0.0",
            "",
            "ruleset 8nOmBlKRs1 2026-12-30T00:00:00Z {",
            "    ruleset_spec 0.5.0",
            "    version 0.1.0",
            "    namespace card-kit",
            '    description "Card block ruleset."',
            "",
            "    block_rule br-card 2026-12-30T00:00:00Z {",
            "        directive card-kit::card",
            "        applies_to *",
            "        unknown_fields reject",
            "        field title {",
            "            name title",
            "            cardinality 0 1",
            "            arg 1 {",
            "                type string",
            '                default "Untitled"',
            "            }",
            "        }",
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    fs.writeFileSync(
        path.join(tempDir, "ui", "card-kit.js"),
        [
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "// Copyright (C) 2026 Stefan Stark",
            "",
            "function readTitleField(block) {",
            "    const children = Array.isArray(block?.children) ? block.children : [];",
            '    const field = children.find((member) => member?.kind === "field" && member?.name === "title");',
            '    return String(field?.arguments?.[0]?.value ?? "Untitled");',
            "}",
            "",
            "export function registerNomComponents(globalObject, ui) {",
            '    ui.dom.defineNomElement("card-kit-block", {',
            '        chrome: "framed",',
            "        mount(host, context, scope) {",
            "            let currentContext = context;",
            '            currentContext.nom.onRegisterCommitMode("enter");',
            '            const label = host.ownerDocument.createElement("p");',
            '            label.setAttribute("data-card-title", "");',
            '            const modeBadge = host.ownerDocument.createElement("span");',
            '            modeBadge.setAttribute("data-card-mode", "");',
            '            const editButton = host.ownerDocument.createElement("button");',
            '            editButton.setAttribute("data-card-edit", "");',
            '            editButton.textContent = "Edit";',
            '            const commitButton = host.ownerDocument.createElement("button");',
            '            commitButton.setAttribute("data-card-commit", "");',
            '            commitButton.textContent = "Commit";',
            "",
            "            const render = () => {",
            "                label.textContent = readTitleField(currentContext.nom?.block);",
            '                modeBadge.textContent = currentContext.nom?.isEditing ? "editing" : "view";',
            "            };",
            '            scope.on(editButton, "click", () => {',
            "                const nextBlock = ui.dom.patchNomBlockFields(currentContext.nom.block, {",
            '                    title: "Draft headline",',
            "                });",
            "                currentContext.nom.onInputBlock(nextBlock);",
            "            });",
            '            scope.on(commitButton, "click", () => {',
            "                currentContext.nom.onCommitInline();",
            "            });",
            "            render();",
            "            host.replaceChildren(label, modeBadge, editButton, commitButton);",
            "            return {",
            "                update(nextContext) {",
            "                    currentContext = nextContext;",
            "                    render();",
            "                    return true;",
            "                },",
            "            };",
            "        },",
            "    }, globalObject);",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    const host = await createPluginTestHost({
        pluginDir: tempDir,
        testContext: t,
    });

    assert.equal(host.descriptor.blockHandlers.length, 1);
    assert.equal(host.descriptor.blockHandlers[0].directive, "card-kit::card");
    assert.equal(host.descriptor.blockHandlers[0].tagName, "card-kit-block");

    const initialBlock = {
        children: [
            {
                arguments: [{ kind: "quoted", value: "Initial card" }],
                kind: "field",
                name: "title",
            },
        ],
        directive: "card-kit::card",
        id: "card-01",
    };

    const mountedBlock = await host.mountNomBlock("card-kit::card", initialBlock, {
        entityDirective: "doc",
        entityId: "1aBcDeFg01",
        isInlineEditing: false,
        readOnly: false,
        relativePath: "notes/card-demo.nom",
    });

    assert.equal(Boolean(mountedBlock.container), true, "nom_block sandbox body must mount");
    assert.equal(Boolean(mountedBlock.frame), true, "nom_block frame reference must exist");
    assert.equal(mountedBlock.getRegisteredChrome(), "framed", "chrome registration must be captured");
    assert.equal(
        mountedBlock.getRegisteredCommitMode(),
        "enter",
        "commit mode registration must be captured"
    );

    const titleNode = mountedBlock.container.querySelector("[data-card-title]");
    const modeNode = mountedBlock.container.querySelector("[data-card-mode]");
    assert.equal(Boolean(titleNode), true, "block title element must render");
    assert.equal(titleNode.textContent, "Initial card");
    assert.equal(modeNode.textContent, "view");

    await mountedBlock.updateNomContext({
        block: {
            ...initialBlock,
            children: [
                {
                    arguments: [{ kind: "quoted", value: "Updated card" }],
                    kind: "field",
                    name: "title",
                },
            ],
        },
        isInlineEditing: true,
    });
    assert.equal(titleNode.textContent, "Updated card", "updateNomContext must refresh rendered block");
    assert.equal(modeNode.textContent, "editing", "updateNomContext must update editing state");

    const editButton = mountedBlock.container.querySelector("[data-card-edit]");
    assert.equal(Boolean(editButton), true, "edit button must exist");
    editButton.dispatchEvent({ bubbles: true, type: "click" });
    await host.settle();

    const inputs = mountedBlock.getInputBlocks();
    assert.equal(inputs.length, 1, "onInputBlock must be captured");
    assert.equal(inputs[0].children[0].arguments[0].value, "Draft headline");

    const commitButton = mountedBlock.container.querySelector("[data-card-commit]");
    commitButton.dispatchEvent({ bubbles: true, type: "click" });
    await host.settle();

    const commits = mountedBlock.getCommittedBlocks();
    assert.equal(commits.length, 1, "onCommitInline must record committed draft block");
    assert.equal(commits[0].children[0].arguments[0].value, "Draft headline");

    await mountedBlock.unmount();
    await host.dispose();
});

test("createPluginTestHost.mountNomEntity mounts entity_handler, updates nomContext, and captures entity edits", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratomicon-sdk-nom-entity-"));
    t.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
    fs.mkdirSync(path.join(tempDir, "ui"), { recursive: true });

    fs.writeFileSync(
        path.join(tempDir, "plugin.nom"),
        [
            "NOM 1.0.0",
            "",
            "plugin 8nOmEnT001 2026-12-30T00:00:00Z {",
            "    plugin_spec 0.5.0",
            "    id board-kit",
            '    name "Board kit"',
            "    version 0.1.0",
            "    origin external",
            "",
            "    ui ui-main 2026-12-30T00:00:00Z {",
            '        entry "ui/board-kit.js"',
            "    }",
            "",
            "    entity_handler eh-board 2026-12-30T00:00:00Z {",
            "        directive board-kit::board",
            "        tag_name board-kit-entity",
            "        priority 100",
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    fs.writeFileSync(
        path.join(tempDir, "ui", "board-kit.js"),
        [
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "// Copyright (C) 2026 Stefan Stark",
            "",
            "export function registerNomComponents(globalObject, ui) {",
            '    ui.dom.defineNomElement("board-kit-entity", {',
            "        mount(host, context, scope) {",
            "            let currentContext = context;",
            '            const heading = host.ownerDocument.createElement("h2");',
            '            heading.setAttribute("data-board-heading", "");',
            '            const inputButton = host.ownerDocument.createElement("button");',
            '            inputButton.setAttribute("data-board-input", "");',
            '            const saveButton = host.ownerDocument.createElement("button");',
            '            saveButton.setAttribute("data-board-save", "");',
            "            const render = () => {",
            '                heading.textContent = String(currentContext.nom?.detail?.title ?? "Untitled board");',
            "            };",
            '            scope.on(inputButton, "click", () => {',
            "                const nextFile = {",
            "                    ...(currentContext.nom?.file ?? {}),",
            "                    entity: {",
            "                        ...(currentContext.nom?.file?.entity ?? {}),",
            '                        status: "draft",',
            "                    },",
            "                };",
            "                currentContext.nom.onInputFile(nextFile);",
            "            });",
            '            scope.on(saveButton, "click", () => {',
            "                const nextFile = {",
            "                    ...(currentContext.nom?.file ?? {}),",
            "                    entity: {",
            "                        ...(currentContext.nom?.file?.entity ?? {}),",
            '                        status: "published",',
            "                    },",
            "                };",
            "                currentContext.nom.onMutateFile(nextFile);",
            "            });",
            "            render();",
            "            host.replaceChildren(heading, inputButton, saveButton);",
            "            return {",
            "                update(nextContext) {",
            "                    currentContext = nextContext;",
            "                    render();",
            "                    return true;",
            "                },",
            "            };",
            "        },",
            "    }, globalObject);",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    const host = await createPluginTestHost({
        pluginDir: tempDir,
        testContext: t,
    });

    assert.equal(host.descriptor.entityHandlers.length, 1);
    assert.equal(host.descriptor.entityHandlers[0].directive, "board-kit::board");
    assert.equal(host.descriptor.entityHandlers[0].tagName, "board-kit-entity");

    const mountedEntity = await host.mountNomEntity(
        "board-kit::board",
        {
            blocks: [],
            directive: "board-kit::board",
            fields: [],
            id: "2bOaRdEn01",
        },
        {
            relativePath: "boards/roadmap.nom",
            title: "Q1 roadmap",
        }
    );

    assert.equal(Boolean(mountedEntity.container), true, "nom_entity sandbox body must mount");
    const headingNode = mountedEntity.container.querySelector("[data-board-heading]");
    assert.equal(Boolean(headingNode), true, "entity heading must render");
    assert.equal(headingNode.textContent, "Q1 roadmap");

    await mountedEntity.updateNomContext({ title: "Q2 roadmap" });
    assert.equal(headingNode.textContent, "Q2 roadmap", "updateNomContext must update entity title");

    mountedEntity.container
        .querySelector("[data-board-input]")
        .dispatchEvent({ bubbles: true, type: "click" });
    await host.settle();
    assert.equal(mountedEntity.getInputEntities().length, 1, "onInputFile must be captured");
    assert.equal(mountedEntity.getInputEntities()[0].entity.status, "draft");

    mountedEntity.container
        .querySelector("[data-board-save]")
        .dispatchEvent({ bubbles: true, type: "click" });
    await host.settle();
    assert.equal(mountedEntity.getCommittedEntities().length, 1, "onMutateFile must be captured");
    assert.equal(mountedEntity.getCommittedEntities()[0].entity.status, "published");

    await mountedEntity.unmount();
    await host.dispose();
});

test("createPluginTestHost.mountFileHandler mounts both inline file_handler elements and window_slot file handlers", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratomicon-sdk-file-handler-"));
    t.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
    fs.mkdirSync(path.join(tempDir, "ui"), { recursive: true });

    fs.writeFileSync(
        path.join(tempDir, "plugin.nom"),
        [
            "NOM 1.0.0",
            "",
            "plugin 8fIlEhNd01 2026-12-30T00:00:00Z {",
            "    plugin_spec 0.5.0",
            "    id media-viewer",
            '    name "Media viewer"',
            "    version 0.1.0",
            "    origin external",
            "    permissions file:read",
            "",
            "    ui ui-main 2026-12-30T00:00:00Z {",
            '        entry "ui/media-viewer.js"',
            "        tag_name media-viewer-inline",
            "    }",
            "",
            "    ui_slot slot-viewer 2026-12-30T00:00:00Z {",
            "        id viewer",
            "        region window",
            '        title "Media viewer"',
            "        icon file",
            "        window_mode multi",
            "        placement none",
            "        order 40",
            "    }",
            "",
            "    file_handler fh-inline 2026-12-30T00:00:00Z {",
            '        extensions ".csv"',
            '        mime_types "text/csv"',
            "        mode view",
            "        priority 100",
            "    }",
            "",
            "    file_handler fh-window 2026-12-30T00:00:00Z {",
            '        extensions ".svg"',
            '        mime_types "image/svg+xml"',
            "        mode view",
            "        priority 100",
            "        window_slot viewer",
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    fs.writeFileSync(
        path.join(tempDir, "ui", "media-viewer.js"),
        [
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "// Copyright (C) 2026 Stefan Stark",
            "",
            "export function registerNomComponents(globalObject, ui) {",
            '    ui.dom.defineNomElement("media-viewer-inline", {',
            "        mount(host, context) {",
            '            const info = host.ownerDocument.createElement("div");',
            '            info.setAttribute("data-inline-file", "");',
            '            info.textContent = `${context.file?.relativePath ?? ""}|${context.file?.mimeType ?? ""}|${context.file?.sizeBytes ?? 0}`;',
            "            host.replaceChildren(info);",
            "        },",
            "    }, globalObject);",
            "}",
            "",
            "export function activate(context) {",
            "    let statusElement = null;",
            '    const disposeSlot = context.shell.mountWindowSlot("viewer", {',
            "        mount({ container, windowShell }) {",
            '            statusElement = context.documentObject.createElement("div");',
            '            statusElement.setAttribute("data-window-file", "");',
            '            statusElement.textContent = String(windowShell.launchParams?.relativePath ?? "");',
            "            container.replaceChildren(statusElement);",
            "            return () => {",
            "                statusElement = null;",
            "                container.replaceChildren();",
            "            };",
            "        },",
            "        onOpenVaultFile(payload) {",
            "            if (statusElement) {",
            '                statusElement.textContent = `opened:${String(payload?.relativePath ?? "")}`;',
            "            }",
            "        },",
            "    });",
            "    return { dispose: disposeSlot };",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    const host = await createPluginTestHost({
        pluginDir: tempDir,
        testContext: t,
    });

    const inlineMount = await host.mountFileHandler("data/metrics.csv", {
        mimeType: "text/csv",
        sizeBytes: 512,
    });
    assert.equal(inlineMount.windowId, null, "inline file_handler mount must have null windowId");
    assert.equal(Boolean(inlineMount.frame), true, "inline file_handler must mount sandbox iframe");
    const inlineInfo = inlineMount.container.querySelector("[data-inline-file]");
    assert.equal(Boolean(inlineInfo), true, "inline file_handler custom element must render");
    assert.equal(inlineInfo.textContent, "data/metrics.csv|text/csv|512");
    await inlineMount.unmount();

    const windowMount = await host.mountFileHandler("assets/diagram.svg", {
        mimeType: "image/svg+xml",
        sizeBytes: 1024,
    });
    assert.equal(typeof windowMount.windowId, "string", "window_slot file_handler must return windowId");
    assert.equal(windowMount.windowId.length > 0, true);
    const windowInfo = windowMount.container.querySelector("[data-window-file]");
    assert.equal(Boolean(windowInfo), true, "window_slot viewer must render");
    assert.equal(
        windowInfo.textContent,
        "opened:assets/diagram.svg",
        "window_slot file_handler must receive shell:open-vault-file payload"
    );
    await windowMount.close();
    await host.dispose();
});

test("createPluginTestHost.openSettings renders native Host Settings auto_form with zero settings JS and persists edits", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratomicon-sdk-auto-form-"));
    t.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
    fs.mkdirSync(path.join(tempDir, "rulesets"), { recursive: true });

    fs.writeFileSync(
        path.join(tempDir, "plugin.nom"),
        [
            "NOM 1.0.0",
            "",
            "plugin 8aUtOfRm01 2026-12-30T00:00:00Z {",
            "    plugin_spec 0.5.0",
            "    id auto-prefs",
            '    name "Auto prefs"',
            "    version 0.1.0",
            "    origin external",
            "    permissions settings:read settings:write",
            "",
            "    ruleset_file rs-config 2026-12-30T00:00:00Z {",
            '        path "rulesets/config.nom"',
            "    }",
            "",
            "    config_section cfg-default 2026-12-30T00:00:00Z {",
            "        section config",
            "        storage_bucket vault_shared",
            "        auto_form true",
            '        settings_title "Auto prefs"',
            '        description "Schema-driven plugin preferences without custom JS."',
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    fs.writeFileSync(
        path.join(tempDir, "rulesets", "config.nom"),
        [
            "NOM 1.0.0",
            "",
            "ruleset 8aUtOfRs01 2026-12-30T00:00:00Z {",
            "    ruleset_spec 0.5.0",
            "    version 0.1.0",
            "    namespace auto-prefs",
            '    description "Auto-form config ruleset."',
            "",
            "    block_rule br-config 2026-12-30T00:00:00Z {",
            "        directive auto-prefs::config",
            "        applies_to config",
            "        unknown_fields reject",
            "        field enabled_flag {",
            "            name enabled_flag",
            "            cardinality 0 1",
            '            description "Enable automatic processing."',
            "            arg 1 {",
            "                type bool",
            "                default false",
            "            }",
            "        }",
            "        field max_items {",
            "            name max_items",
            "            cardinality 0 1",
            '            description "Maximum items to display."',
            "            arg 1 {",
            "                type int",
            "                range 1 500",
            "                default 25",
            "            }",
            "        }",
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    const host = await createPluginTestHost({
        initialSettings: {
            "auto-prefs": { enabled_flag: false, max_items: 25 },
        },
        pluginDir: tempDir,
        testContext: t,
    });

    assert.equal(host.descriptor.hasUi, false, "auto_form plugin needs zero JS UI");
    assert.equal(host.descriptor.uiSlots.length, 0, "auto_form plugin needs zero settings ui_slot");

    const settings = await host.openSettings();
    assert.equal(settings.frame, null, "native Host Settings auto_form must not spawn an iframe");
    assert.equal(Boolean(settings.container), true, "native Host Settings pane must exist");

    const formRoot = settings.container.querySelector(".skit-config-form");
    assert.equal(Boolean(formRoot), true, "createConfigForm root must render natively");

    const toggleControl = settings.container.querySelector('[data-config-control="enabled_flag"]');
    const intControl = settings.container.querySelector('[data-config-control="max_items"]');
    assert.equal(Boolean(toggleControl), true, "bool toggle control must render");
    assert.equal(Boolean(intControl), true, "int input control must render");
    assert.equal(intControl.value, "25", "initial config value must hydrate into form control");

    toggleControl.dispatchEvent({ bubbles: true, type: "click" });
    intControl.value = "80";
    intControl.dispatchEvent({ bubbles: true, type: "change" });
    await host.settle();

    const updated = host.getPluginSettings();
    assert.equal(updated.enabled_flag, true, "toggling auto_form bool control must persist");
    assert.equal(updated.max_items, 80, "editing auto_form int control must persist");

    await settings.close();
    await host.dispose();
});

test("createPluginTestHost exposes frozen context.cache over plugin-bridge/1 for cache:read/cache:write plugins", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratomicon-sdk-cache-"));
    t.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
    fs.mkdirSync(path.join(tempDir, "ui"), { recursive: true });

    fs.writeFileSync(
        path.join(tempDir, "plugin.nom"),
        [
            "NOM 1.0.0",
            "",
            "plugin 8cAcHeT001 2026-12-31T00:00:00Z {",
            "    plugin_spec 0.5.0",
            "    id cache-demo",
            '    name "Cache demo"',
            "    version 0.1.0",
            "    origin external",
            "    permissions cache:read cache:write",
            "",
            "    ui ui-main 2026-12-31T00:00:00Z {",
            '        entry "ui/cache-demo.js"',
            "    }",
            "",
            "    ui_slot slot-main 2026-12-31T00:00:00Z {",
            "        id cache-panel",
            "        region window",
            '        title "Cache demo"',
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );
    fs.writeFileSync(
        path.join(tempDir, "ui", "cache-demo.js"),
        [
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "// Copyright (C) 2026 Stefan Stark",
            "",
            "export function activate(context) {",
            '    const disposeSlot = context.shell.mountWindowSlot("cache-panel", ({ container }) => {',
            '        const out = context.documentObject.createElement("div");',
            '        out.setAttribute("data-cache-status", "pending");',
            "        container.replaceChildren(out);",
            "        void (async () => {",
            '            await context.cache.put("k:demo", "aGVsbG8=", { contentType: "text/plain", scope: "persistent" });',
            '            const loaded = await context.cache.get("k:demo", { scope: "persistent" });',
            "            const stats = await context.cache.stats();",
            '            out.setAttribute("data-cache-status", `${loaded?.dataBase64 ?? ""}:${stats.persistentEntries}`);',
            "        })();",
            "        return () => {",
            "            container.replaceChildren();",
            "        };",
            "    });",
            "    return { dispose: disposeSlot };",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    const host = await createPluginTestHost({
        pluginDir: tempDir,
        testContext: t,
    });
    const mounted = await host.mountWindow("cache-panel");
    await host.settle();
    const statusEl = mounted.container.querySelector("[data-cache-status]");
    assert.equal(statusEl !== null, true, "cache-demo output node must render");
    assert.equal(
        statusEl.getAttribute("data-cache-status"),
        "aGVsbG8=:1",
        "sandboxed plugin must round-trip persistent entries through context.cache"
    );

    await mounted.close();
    await host.dispose();
});

test("createPluginTestHost cache transport enforces permissions, active state, vault epoch, scope, strict base64, limits, LRU eviction, and host stats/clear", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratomicon-sdk-cache-hardened-"));
    t.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
    fs.mkdirSync(path.join(tempDir, "ui"), { recursive: true });

    fs.writeFileSync(
        path.join(tempDir, "plugin.nom"),
        [
            "NOM 1.0.0",
            "",
            "plugin 8cAcHeH001 2026-12-31T00:00:00Z {",
            "    plugin_spec 0.5.0",
            "    id cache-hardened",
            '    name "Cache hardened"',
            "    version 0.1.0",
            "    origin external",
            "    permissions cache:read cache:write",
            "",
            "    ui ui-main 2026-12-31T00:00:00Z {",
            '        entry "ui/cache-hardened.js"',
            "    }",
            "",
            "    ui_slot slot-main 2026-12-31T00:00:00Z {",
            "        id cache-panel",
            "        region window",
            '        title "Cache hardened"',
            "    }",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );
    fs.writeFileSync(
        path.join(tempDir, "ui", "cache-hardened.js"),
        [
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "// Copyright (C) 2026 Stefan Stark",
            "",
            "export function activate(context) {",
            '    const disposeSlot = context.shell.mountWindowSlot("cache-panel", ({ container }) => {',
            '        const out = context.documentObject.createElement("div");',
            '        out.setAttribute("data-big-cache", "pending");',
            "        container.replaceChildren(out);",
            "        void (async () => {",
            "            const payload = new Uint8Array(1_572_864);",
            "            payload[0] = 7;",
            "            payload[payload.length - 1] = 9;",
            '            const meta = await context.cache.put("big:blob", payload, { contentType: "application/octet-stream", scope: "persistent" });',
            '            out.setAttribute("data-big-cache", String(meta.sizeBytes));',
            "        })();",
            "        return () => container.replaceChildren();",
            "    });",
            "    return { dispose: disposeSlot };",
            "}",
            "",
        ].join("\n"),
        "utf8"
    );

    const host = await createPluginTestHost({
        pluginDir: tempDir,
        testContext: t,
    });

    // 1. Sandboxed 1.5 MiB Uint8Array round-trip over real iframe bridge.
    const mounted = await host.mountWindow("cache-panel");
    await host.settle();
    const bigNode = mounted.container.querySelector("[data-big-cache]");
    assert.equal(bigNode !== null, true);
    assert.equal(bigNode.getAttribute("data-big-cache"), "1572864");
    await mounted.close();

    // 2. Host getCacheStats + clearCache parity.
    const hostStatsBefore = await host.transport.getCacheStats();
    assert.equal(hostStatsBefore.persistentEntries, 1);
    assert.equal(hostStatsBefore.persistentBytes, 1_572_864);
    assert.equal(hostStatsBefore.pluginPartitions.length, 1);
    assert.equal(hostStatsBefore.pluginPartitions[0].pluginId, "cache-hardened");

    const hostCleared = await host.transport.clearCache("persistent", false);
    assert.equal(hostCleared.removedEntries, 1);
    assert.equal(hostCleared.removedBytes, 1_572_864);

    // 3. Stale vault epoch, invalid scope, strict Base64, and 2 MiB entry limit.
    await assert.rejects(
        () => host.transport.pluginCachePut("cache-hardened", "persistent", "k1", "YQ==", null, 999),
        (error) => error?.code === "stale_vault_epoch"
    );
    await assert.rejects(
        () => host.transport.pluginCachePut("cache-hardened", "synced", "k1", "YQ=="),
        (error) => error?.code === "cache_invalid_input"
    );
    await assert.rejects(
        () => host.transport.pluginCacheClear("cache-hardened", "invalid-scope"),
        (error) => error?.code === "cache_invalid_input"
    );
    for (const badBase64 of ["not!base64!!", "abc", "AA=A", "====", "YR=="]) {
        await assert.rejects(
            () => host.transport.pluginCachePut("cache-hardened", "persistent", "k-bad", badBase64),
            (error) => error?.code === "invalid_binary_content"
        );
    }
    const overTwoMiBBase64 = Buffer.alloc(2 * 1024 * 1024 + 1, 1).toString("base64");
    await assert.rejects(
        () => host.transport.pluginCachePut("cache-hardened", "persistent", "k-big", overTwoMiBBase64),
        (error) => error?.code === "cache_entry_too_large"
    );

    // 4. 1,024-entry namespace LRU eviction evicts oldest entry on the 1,025th put.
    for (let index = 0; index < 1_025; index += 1) {
        await host.transport.pluginCachePut("cache-hardened", "temp", `lru:${index}`, "YQ==");
    }
    const tempStats = await host.transport.pluginCacheStats("cache-hardened");
    assert.equal(tempStats.tempEntries, 1_024, "namespace must cap at 1,024 entries via LRU");
    const oldest = await host.transport.pluginCacheGet("cache-hardened", "temp", "lru:0");
    assert.equal(oldest.entry, null, "oldest LRU entry must be evicted");
    const newest = await host.transport.pluginCacheGet("cache-hardened", "temp", "lru:1024");
    assert.equal(newest.entry !== null, true, "newest LRU entry must be retained");

    // 5. Disabling descriptor blocks direct host.transport cache calls.
    host.descriptor.active = false;
    await assert.rejects(
        () => host.transport.pluginCacheGet("cache-hardened", "temp", "lru:1024"),
        (error) => error?.code === "plugin_disabled"
    );
    host.descriptor.active = true;
    await host.dispose();

    // 6. Quota overflow (cache_quota_exceeded) and missing permission (plugin_permission_denied).
    const quotaHost = await createPluginTestHost({
        cacheQuotaBytes: 64,
        pluginDir: tempDir,
        testContext: t,
    });
    const overQuotaBase64 = Buffer.alloc(128, 2).toString("base64");
    await assert.rejects(
        () => quotaHost.transport.pluginCachePut("cache-hardened", "persistent", "q1", overQuotaBase64),
        (error) => error?.code === "cache_quota_exceeded"
    );
    await quotaHost.dispose();

    const noPermHost = await createPluginTestHost({
        pluginDir: MOCK_EXTERNAL_DIR,
        testContext: t,
    });
    await assert.rejects(
        () => noPermHost.transport.pluginCachePut("mock-external", "persistent", "k1", "YQ=="),
        (error) => error?.code === "plugin_permission_denied"
    );
    await assert.rejects(
        () => noPermHost.transport.pluginCacheGet("mock-external", "persistent", "k1"),
        (error) => error?.code === "plugin_permission_denied"
    );
    await noPermHost.dispose();
});
