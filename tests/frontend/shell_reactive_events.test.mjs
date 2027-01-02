// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Integration tests for reactive CoreApi event propagation across app-base, app-log, and external plugins.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import {
    describeDiagnosticElement,
    logShellDiagnostic,
    logShellDiagnosticLazy,
    shouldEmitShellDiagnostic,
    syncShellLoggingPolicy,
} from "../../frontend/shell/diagnostics.js";
import { createInitialShellState, createShellEventBus } from "../../frontend/shell/dom.js";
import { createShellEventController } from "../../frontend/shell/events.js";
import { createShellFileRouter } from "../../frontend/shell/file_routing.js";
import { subscribeTransportStreams } from "../../frontend/shell/host_observers.js";
import { createShellLinkRouter } from "../../frontend/shell/link_routing.js";
import { createShellVaultLifecycle } from "../../frontend/shell/vault_lifecycle.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import {
    WELCOME_ENTITY_ID,
    createAppBasePluginDescriptor,
    createDefaultActiveSchema,
    makeBlock,
} from "./helpers/app_base_harness.mjs";
import {
    MockElement,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    waitForCondition,
} from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createSafeTestTimers } from "./helpers/shell_harness.mjs";

const API_ENTITY_ID = "9aPiEnTiTy";

test("reactive core events update app-base file tree, protect dirty drafts, unload external plugins on vault switch, and update app-log", async (testContext) => {
    const doc = createMockDocumentFromIndexHtml();
    const timers = createSafeTestTimers(testContext);
    const globalObject = {
        HTMLElement: MockElement,
        addEventListener() {},
        clearInterval: timers.clearInterval,
        clearTimeout: timers.clearTimeout,
        customElements: doc.customElements,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
        setInterval: timers.setInterval,
        setTimeout: timers.setTimeout,
    };
    const eventSubscribers = new Set();
    const emitCoreEvent = (envelope) => {
        for (const handler of [...eventSubscribers]) {
            handler(envelope);
        }
    };

    let activeVaultPath = "/vault-alpha";
    let vaultEpoch = 1;
    let eventSeq = 1;
    const entitiesById = new Map([
        [
            WELCOME_ENTITY_ID,
            {
                backlinks: [],
                file: {
                    deleted: [],
                    entity: {
                        blocks: [
                            makeBlock("text", "tXt1", [
                                { arguments: [{ kind: "quoted", value: "Initial body" }], name: "body" },
                            ]),
                        ],
                        directive: "document",
                        fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                        id: WELCOME_ENTITY_ID,
                        modified: "2026-12-06T00:00:00Z",
                    },
                    nomVersion: "1.0.0",
                },
                outgoingLinks: [],
                rawNom: `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    text tXt1 {\n        body "Initial body"\n    }\n}\n`,
                relativePath: "Welcome.nom",
                rulesetErrors: [],
                stats: {
                    blockCount: 1,
                    brokenLinkCount: 0,
                    entityCount: 1,
                    entityCountsByDirective: { document: 1 },
                    linkCount: 0,
                },
                title: "Welcome",
                validation: {
                    diagnostics: [],
                    entityStatus: { kind: "matched", ruleId: "dOc1", rulesetId: "dOcRulE001" },
                    hasErrors: false,
                    isConformant: true,
                    truncated: false,
                },
            },
        ],
    ]);
    let vaultFolders = [];
    const globalSettings = {
        app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
        global: { language: "en", theme: "dark" },
        logging: { enabled: false, include_plugins: true, level: "info" },
        server: {
            allow_remote_vault_switch: false,
            auto_start: false,
            bind_address: "127.0.0.1:3847",
            mcp_enabled: true,
        },
    };
    const buildSettingsSnapshot = () => ({
        device: { global: structuredClone(globalSettings), plugins: {} },
        devicePath: "/app/settings.nom",
        effective: { global: structuredClone(globalSettings), plugins: {} },
        vaultLocal: null,
        vaultLocalPath: null,
        vaultShared: null,
        vaultSharedPath: null,
        vaultSharedWarning: null,
    });
    let activePlugins = [
        createAppBasePluginDescriptor(),
        {
            description: "Log viewer.",
            fileHandlers: [],
            globalReadDomains: ["logging"],
            globalWriteDomains: ["logging"],
            id: "app-log",
            name: "Diagnostic logs",
            origin: "core",
            permissions: ["settings:read", "settings:write", "log:read", "log:manage"],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-log.js", styles: "ui/app-log.css" },
            uiSlots: [
                {
                    id: "log-viewer",
                    placement: "bottom",
                    region: "window",
                    title: "Diagnostic logs",
                    windowMode: "single",
                },
            ],
            version: "0.1.0",
        },
        {
            description: "Alpha vault plugin.",
            fileHandlers: [],
            id: "ext-alpha",
            name: "External Alpha",
            origin: "external",
            permissions: [],
            required: false,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/alpha.js", styles: "ui/alpha.css" },
            uiSlots: [{ id: "alpha-status", region: "top_bar", title: "Alpha" }],
            version: "1.0.0",
        },
    ];
    let logSnapshot = {
        activeFileName: "stratomicon_test.log",
        activeFilePath: "/tmp/stratomicon_test.log",
        enabled: false,
        errorCount: 0,
        headerSummary: "v0.1.0 · linux · vault",
        includePlugins: true,
        lines: [],
        metadata: {
            appVersion: "0.1.0",
            includePlugins: true,
            minimumLevel: "info",
            platform: "linux",
            sessionStartUtc: "2026-11-28T20:00:00Z",
            vaultId: "vault",
        },
        minimumLevel: "info",
        pluginSources: [],
        revision: 1,
        totalEntries: 0,
        warningCount: 0,
    };

    const lifecycleLog = [];
    const stemFromPath = (relativePath) => {
        const base = String(relativePath ?? "").split("/").pop() ?? "";
        return base.toLowerCase().endsWith(".nom") ? base.slice(0, -4) : base;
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
    const buildFiles = () =>
        [...entitiesById.values()].map((detail) => ({
            entityDirective: detail.file.entity.directive,
            entityId: detail.file.entity.id,
            fileName: detail.relativePath.split("/").pop(),
            isNom: true,
            relativePath: detail.relativePath,
            sizeBytes: detail.rawNom.length,
        }));

    const configWrites = [];
    const transport = {
        kind: "tauri",
        async getActiveSchema() {
            return createDefaultActiveSchema();
        },
        async getSettings() {
            return buildSettingsSnapshot();
        },
        async getEntity(entityId) {
            const detail = entitiesById.get(entityId);
            if (!detail) {
                throw new Error("Entity was not found.");
            }
            return structuredClone(detail);
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq,
                health: "ready",
                mode: "local_vault",
                vaultEpoch,
                vaultPath: activeVaultPath,
                vaultState: activeVaultPath ? "open" : "closed",
            };
        },
        async getServerStatus() {
            return {
                allowRemoteVaultSwitch: globalSettings.server.allow_remote_vault_switch,
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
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
            return buildSummaries();
        },
        async listFolders() {
            return [...vaultFolders];
        },
        async listPlugins() {
            return structuredClone(activePlugins);
        },
        async listVaultFiles() {
            return buildFiles();
        },
        async listVaults() {
            return {
                activeVaultId: activeVaultPath ? "vlt-alpha" : null,
                activeVaultPath,
                vaults: activeVaultPath
                    ? [{ id: "vlt-alpha", name: "VaultAlpha", parentPath: "/", path: activeVaultPath }]
                    : [],
            };
        },
        async openVault(rawPath) {
            activeVaultPath = rawPath ?? "/vault-alpha";
            return {
                entities: buildSummaries(),
                files: buildFiles(),
                folders: [...vaultFolders],
                stats: {
                    blockCount: entitiesById.size,
                    brokenLinkCount: 0,
                    entityCount: entitiesById.size,
                    entityCountsByDirective: { document: entitiesById.size },
                    linkCount: 0,
                },
                vaultPath: activeVaultPath,
            };
        },
        async pluginSettingsGet(request) {
            const scope = request?.scope;
            const key = request?.key ?? null;
            const view = request?.view ?? "effective";
            const entries =
                scope?.kind === "global"
                    ? structuredClone(globalSettings[scope.name] ?? {})
                    : {};
            if (key !== null) {
                return { entries: {}, value: Object.hasOwn(entries, key) ? entries[key] : null, view };
            }
            return { entries, value: null, view };
        },
        async pluginGetLogs() {
            return structuredClone(logSnapshot);
        },
        async pluginSettingsSet(request) {
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope ?? { kind: "plugin", name: request?.pluginId };
            const key = request?.key;
            const value = request?.value;
            configWrites.push({ bucket, key, scope, value });
            if (scope?.kind === "global" && globalSettings[scope.name]) {
                globalSettings[scope.name][key] = value;
                const entries = structuredClone(globalSettings[scope.name]);
                return { bucket, bucketEntries: entries, effectiveEntries: entries, scope };
            }
            return { bucket, bucketEntries: { [key]: value }, effectiveEntries: { [key]: value }, scope };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async settingsSet(request) {
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            const key = request?.key;
            const value = request?.value;
            configWrites.push({ bucket, key, scope, value });
            if (scope?.kind === "global" && globalSettings[scope.name]) {
                globalSettings[scope.name][key] = value;
            }
            const entries =
                scope?.kind === "global" ? structuredClone(globalSettings[scope.name] ?? {}) : {};
            return { bucket, bucketEntries: entries, effectiveEntries: entries, scope };
        },
        subscribeEvents(handler) {
            eventSubscribers.add(handler);
            return () => {
                eventSubscribers.delete(handler);
            };
        },
    };

    const harness = createSandboxTestHarness({
        baseGlobal: {
            HTMLElement: MockElement,
            clearInterval: timers.clearInterval,
            clearTimeout: timers.clearTimeout,
            customElements: doc.customElements,
            setInterval: timers.setInterval,
            setTimeout: timers.setTimeout,
        },
        testContext,
        modulesByPluginId: {
            "ext-alpha": {
                activate() {
                    lifecycleLog.push("activate:ext-alpha");
                    return {
                        dispose() {
                            lifecycleLog.push("dispose:ext-alpha");
                        },
                    };
                },
            },
            "ext-beta": {
                activate() {
                    lifecycleLog.push("activate:ext-beta");
                    return {
                        dispose() {
                            lifecycleLog.push("dispose:ext-beta");
                        },
                    };
                },
            },
        },
    });
    const appBaseModule = await import("../../plugins/core/app-docs/ui/app-docs.js");
    const appLogModule = await import("../../plugins/core/app-log/ui/app-log.js");
    const importPluginModule = async (url) => {
        if (url === "mock-plugin://app-docs/ui/app-docs.js") {
            return appBaseModule;
        }
        if (url === "mock-plugin://app-log/ui/app-log.js") {
            return appLogModule;
        }
        throw new Error(`Unexpected main-realm module URL ${url}`);
    };

    const app = mountApp({
        autoSaveDebounceMs: 5000,
        documentObject: doc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule,
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });

    try {
        await app.ready;
        await settleSandboxMessages(25);
        assert.deepEqual(lifecycleLog, ["activate:ext-alpha"]);

        // 1. External API creates a folder and an entity: app-base file tree updates automatically!
        vaultFolders = ["api-inbox"];
        entitiesById.set(API_ENTITY_ID, {
            backlinks: [],
            file: {
                deleted: [],
                entity: {
                    blocks: [
                        makeBlock("text", "aPi1", [
                            { arguments: [{ kind: "quoted", value: "Created via HTTP API" }], name: "body" },
                        ]),
                    ],
                    directive: "document",
                    fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                    id: API_ENTITY_ID,
                    modified: "2026-12-06T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            outgoingLinks: [],
            rawNom: `NOM 1.0.0\n\ndocument ${API_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`,
            relativePath: "api-inbox/API Created Note.nom",
            rulesetErrors: [],
            stats: {
                blockCount: 2,
                brokenLinkCount: 0,
                entityCount: 2,
                entityCountsByDirective: { document: 2 },
                linkCount: 0,
            },
            title: "API Created Note",
            validation: {
                diagnostics: [],
                entityStatus: { kind: "matched", ruleId: "dOc1", rulesetId: "dOcRulE001" },
                hasErrors: false,
                isConformant: true,
                truncated: false,
            },
        });
        eventSeq += 1;
        emitCoreEvent({
            event: { relativePath: "api-inbox", type: "folder_created" },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        eventSeq += 1;
        emitCoreEvent({
            event: {
                directive: "document",
                entityId: API_ENTITY_ID,
                relativePath: "api-inbox/API Created Note.nom",
                type: "entity_created",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await waitForCondition(() => {
            const text = doc.getElementById("document-list")?.textContent ?? "";
            return text.includes("api-inbox") && text.includes("API Created Note");
        }, { intervalMs: 5, timeoutMs: 400 });

        const fileTreeText = doc.getElementById("document-list")?.textContent ?? "";
        assert.ok(
            fileTreeText.includes("api-inbox") && fileTreeText.includes("API Created Note"),
            `app-base file tree must update reactively on API create, got: ${fileTreeText}`
        );

        // 1b. External API renames a folder: shell dispatches core:folder:renamed and updates file tree.
        vaultFolders = ["api-archive"];
        const createdApiEntity = entitiesById.get(API_ENTITY_ID);
        createdApiEntity.relativePath = "api-archive/API Created Note.nom";
        eventSeq += 1;
        emitCoreEvent({
            event: {
                newRelativePath: "api-archive",
                oldRelativePath: "api-inbox",
                type: "folder_renamed",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await waitForCondition(() => {
            const text = doc.getElementById("document-list")?.textContent ?? "";
            return text.includes("api-archive") && !text.includes("api-inbox");
        }, { intervalMs: 5, timeoutMs: 400 });

        const renamedTreeText = doc.getElementById("document-list")?.textContent ?? "";
        assert.ok(
            renamedTreeText.includes("api-archive") && !renamedTreeText.includes("api-inbox"),
            `app-base file tree must update reactively on folder_renamed, got: ${renamedTreeText}`
        );

        // 2. External update on a CLEAN open entity refreshes it seamlessly.
        const welcome = entitiesById.get(WELCOME_ENTITY_ID);
        welcome.file.entity.blocks[0].children[0].arguments[0].value = "Welcome Updated Externally";
        welcome.rawNom = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    text tXt1 {\n        body "Welcome Updated Externally"\n    }\n}\n`;
        eventSeq += 1;
        emitCoreEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: "Welcome.nom",
                type: "entity_updated",
            },
            seq: eventSeq,
            source: "sync",
            vaultEpoch,
        });
        await waitForCondition(
            () => (doc.getElementById("display-blocks")?.textContent ?? "").includes("Welcome Updated Externally"),
            { intervalMs: 5, timeoutMs: 400 }
        );
        assert.ok(
            (doc.getElementById("display-blocks")?.textContent ?? "").includes(
                "Welcome Updated Externally"
            ),
            "clean active entity must reload automatically on external update"
        );

        // 3. External update on a DIRTY open entity preserves local edits and reveals conflict banner.
        doc.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = doc.getElementById("raw-nom-editor");
        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    text tXt1 {\n        body "Unsaved Local Draft"\n    }\n}\n`;
        welcome.file.entity.blocks[0].children[0].arguments[0].value = "Remote Conflict Version";
        welcome.rawNom = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    text tXt1 {\n        body "Remote Conflict Version"\n    }\n}\n`;
        eventSeq += 1;
        emitCoreEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: "Welcome.nom",
                type: "entity_updated",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await waitForCondition(
            () => doc.getElementById("external-change-banner")?.hidden === false,
            { intervalMs: 5, timeoutMs: 400 }
        );

        assert.ok(
            rawEditor.value.includes("Unsaved Local Draft"),
            "dirty local draft must NOT be overwritten by external update"
        );
        const conflictBanner = doc.getElementById("external-change-banner");
        assert.equal(conflictBanner?.hidden, false, "external-change banner must appear for dirty conflicts");
        doc.getElementById("external-change-reload-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.ok(
            rawEditor.value.includes("Remote Conflict Version"),
            "clicking Reload from disk must load the external version"
        );
        assert.equal(conflictBanner?.hidden, true);

        // 3b. External move updates active path chip and Display title in place; external delete removes entity from tree.
        doc.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        welcome.relativePath = "archive/Welcome Moved.nom";
        welcome.title = "Welcome Moved";
        eventSeq += 1;
        emitCoreEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                newRelativePath: "archive/Welcome Moved.nom",
                oldRelativePath: "Welcome.nom",
                type: "entity_moved",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await waitForCondition(
            () => doc.getElementById("doc-path-button")?.textContent === "archive/Welcome Moved.nom",
            { intervalMs: 5, timeoutMs: 400 }
        );
        assert.equal(doc.getElementById("doc-path-button")?.textContent, "archive/Welcome Moved.nom");
        assert.equal(
            doc.getElementById("display-title-slot")?.querySelector("h1")?.textContent,
            "Welcome Moved",
            "external entity_moved must update active Display title from new filename stem"
        );

        // 3c. External rename of a linked entity updates [[<entityId>]] chip live inside active Display view.
        welcome.file.entity.blocks[0].children[0].arguments[0].value = `Reference [[${API_ENTITY_ID}]].`;
        eventSeq += 1;
        emitCoreEvent({
            event: {
                entityId: WELCOME_ENTITY_ID,
                relativePath: "archive/Welcome Moved.nom",
                type: "entity_updated",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await waitForCondition(
            () => doc.getElementById("display-blocks")?.querySelector(".nom-link")?.textContent === "API Created Note",
            { intervalMs: 5, timeoutMs: 400 }
        );
        assert.equal(
            doc.getElementById("display-blocks")?.querySelector(".nom-link")?.textContent,
            "API Created Note"
        );

        const apiEntity = entitiesById.get(API_ENTITY_ID);
        apiEntity.relativePath = "api-archive/API Renamed Live.nom";
        apiEntity.title = "API Renamed Live";
        eventSeq += 1;
        emitCoreEvent({
            event: {
                entityId: API_ENTITY_ID,
                newRelativePath: "api-archive/API Renamed Live.nom",
                oldRelativePath: "api-archive/API Created Note.nom",
                type: "entity_moved",
            },
            seq: eventSeq,
            source: "mcp",
            vaultEpoch,
        });
        await waitForCondition(
            () => doc.getElementById("display-blocks")?.querySelector(".nom-link")?.textContent === "API Renamed Live",
            { intervalMs: 5, timeoutMs: 400 }
        );
        assert.equal(
            doc.getElementById("display-blocks")?.querySelector(".nom-link")?.textContent,
            "API Renamed Live",
            "renaming a target entity externally must live-update rendered [[<entityId>]] chips in active entity"
        );

        entitiesById.delete(API_ENTITY_ID);
        eventSeq += 1;
        emitCoreEvent({
            event: {
                entityId: API_ENTITY_ID,
                relativePath: "api-archive/API Renamed Live.nom",
                type: "entity_deleted",
            },
            seq: eventSeq,
            source: "mcp",
            vaultEpoch,
        });
        await waitForCondition(
            () => !(doc.getElementById("document-list")?.textContent ?? "").includes("API Renamed Live"),
            { intervalMs: 5, timeoutMs: 400 }
        );
        assert.equal(
            (doc.getElementById("document-list")?.textContent ?? "").includes("API Renamed Live"),
            false,
            "external delete must remove entity from app-base file tree"
        );

        // 4. External settings_changed enables logging -> app-log mounts bottom ribbon launcher and updates on logs_updated.
        assert.equal(
            doc.querySelector('.tile-ribbon-btn[data-type-id="app-log:log-viewer"]'),
            null
        );
        globalSettings.logging.enabled = true;
        logSnapshot.enabled = true;
        eventSeq += 1;
        emitCoreEvent({
            event: {
                bucket: "device",
                keys: ["enabled"],
                scope: { kind: "global", name: "logging" },
                type: "settings_changed",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await flushMicrotasks();
        const ribbonLogButton = doc.querySelector(
            '.tile-ribbon-btn[data-type-id="app-log:log-viewer"]'
        );
        assert.notEqual(
            ribbonLogButton,
            null,
            "app-log must reactively mount bottom ribbon button when logging.enabled turns true externally"
        );
        ribbonLogButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        logSnapshot.revision = 2;
        logSnapshot.totalEntries = 1;
        logSnapshot.lines = [
            {
                isHeader: false,
                level: "info",
                sourceLabel: "CORE",
                text: "2026-11-28T20:01:00.000Z [INFO] [CORE] api.reactive_ping",
            },
        ];
        eventSeq += 1;
        emitCoreEvent({
            event: {
                errorCount: 0,
                revision: 2,
                totalEntries: 1,
                type: "logs_updated",
                warningCount: 0,
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await waitForCondition(
            () => (doc.getElementById("log-viewer-console")?.textContent ?? "").includes("api.reactive_ping"),
            { intervalMs: 5, timeoutMs: 400 }
        );
        assert.ok(
            (doc.getElementById("log-viewer-console")?.textContent ?? "").includes(
                "api.reactive_ping"
            ),
            "app-log console must refresh reactively on logs_updated without polling"
        );

        // 4b. Embedded server remote vault switch checkbox in Settings persists to config.nom.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-server").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const remoteSwitchRow = doc.getElementById("server-remote-vault-switch-row");
        const remoteSwitchCheckbox = doc.getElementById("server-remote-vault-switch-checkbox");
        assert.equal(remoteSwitchRow?.hidden, false);
        assert.equal(remoteSwitchCheckbox?.checked, false);
        remoteSwitchCheckbox.checked = true;
        remoteSwitchCheckbox.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.ok(
            configWrites.some(
                (entry) =>
                    entry.scope?.name === "server" &&
                    entry.key === "allow_remote_vault_switch" &&
                    entry.value === true
            ),
            "toggling remote vault switch checkbox must persist server.allow_remote_vault_switch"
        );
        doc.getElementById("settings-close-button").dispatchEvent({ type: "click" });

        // 5. Vault switch (vault_closed -> vault_opened) unloads ext-alpha and loads ext-beta!
        activeVaultPath = null;
        vaultEpoch += 1;
        eventSeq += 1;
        activePlugins = activePlugins.filter((plugin) => plugin.origin === "core");
        emitCoreEvent({
            event: { previousVaultPath: "/vault-alpha", type: "vault_closed" },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await settleSandboxMessages(25);
        assert.ok(
            doc.getElementById("topbar-status-slot").querySelector('[data-plugin-id="ext-alpha"]') === null,
            "vault_closed must tear down outgoing vault external UI plugin sandbox iframe"
        );

        activeVaultPath = "/vault-beta";
        vaultEpoch += 1;
        eventSeq += 1;
        activePlugins = [
            ...activePlugins,
            {
                description: "Beta vault plugin.",
                fileHandlers: [],
                id: "ext-beta",
                name: "External Beta",
                origin: "external",
                permissions: [],
                required: false,
                riskLevel: "medium",
                status: "active",
                ui: { entry: "ui/beta.js", styles: "ui/beta.css" },
                uiSlots: [{ id: "beta-status", region: "top_bar", title: "Beta" }],
                version: "1.0.0",
            },
        ];
        emitCoreEvent({
            event: {
                stats: {
                    blockCount: 1,
                    brokenLinkCount: 0,
                    entityCount: 1,
                    entityCountsByDirective: { document: 1 },
                    linkCount: 0,
                },
                vaultId: "vlt-beta",
                vaultPath: "/vault-beta",
                type: "vault_opened",
            },
            seq: eventSeq,
            source: "api",
            vaultEpoch,
        });
        await settleSandboxMessages(25);
        assert.ok(
            lifecycleLog.includes("activate:ext-beta"),
            "vault_opened must activate incoming vault external UI plugins"
        );
    } finally {
        app.dispose();
    }
});

test("vault_closed mid-hydration cannot resurrect closed vault, throwing event listeners stay isolated, and window IPC errors are caught", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        HTMLElement: MockElement,
        addEventListener() {},
        customElements: doc.customElements,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
    let coreEventHandler = null;
    let resolveDelayedEntities = null;
    let vaultOpenedCount = 0;
    const healthyListenerCalls = [];
    const loggedWarnings = [];
    let coreShell = null;

    const transport = {
        kind: "tauri",
        async closeWindow() {
            throw new Error("Window close IPC failed");
        },
        async getSettings() {
            const globalMap = {
                app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
                global: { theme: "dark" },
            };
            return {
                device: { global: structuredClone(globalMap), plugins: {} },
                devicePath: "/app/settings.nom",
                effective: { global: structuredClone(globalMap), plugins: {} },
                vaultLocal: null,
                vaultLocalPath: null,
                vaultShared: null,
                vaultSharedPath: null,
                vaultSharedWarning: null,
            };
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq: 1,
                health: "ready",
                mode: "local_vault",
                vaultEpoch: 1,
                vaultPath: "/vault-one",
                vaultState: "open",
            };
        },
        async getServerStatus() {
            return { autoStart: false, bindAddress: "127.0.0.1:3847", listenAddress: null, mcpEnabled: false, mcpUrl: null, mode: "embedded", state: "stopped" };
        },
        async getWindowState() {
            return { available: true, decorated: false, frameMode: "custom", maximized: false, platform: "linux" };
        },
        async listEntities() {
            if (resolveDelayedEntities === "arm") {
                return new Promise((resolve) => {
                    resolveDelayedEntities = () => resolve([]);
                });
            }
            return [];
        },
        async listFileHandlers() {
            return [];
        },
        async listFolders() {
            return [];
        },
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "listener-tester",
                    name: "Listener tester",
                    origin: "core",
                    permissions: [],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/tester.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "tester-vp",
                            placement: "top",
                            region: "window",
                            title: "Tester",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
        async listVaultFiles() {
            return [];
        },
        async listVaults() {
            return { activeVaultId: null, activeVaultPath: null, vaults: [] };
        },
        async logEvent(level, subsystem, event, fields) {
            loggedWarnings.push({ event, fields, level, subsystem });
            return { recorded: true };
        },
        async minimizeWindow() {
            throw new Error("Minimize IPC failed");
        },
        async openVault(rawPath) {
            return {
                entities: [],
                files: [],
                folders: [],
                stats: { blockCount: 0, brokenLinkCount: 0, entityCount: 0, entityCountsByDirective: {}, linkCount: 0 },
                vaultPath: rawPath ?? "/vault-one",
            };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async startWindowDragging() {
            throw new Error("Drag IPC failed");
        },
        subscribeEvents(handler) {
            coreEventHandler = handler;
            return () => {
                coreEventHandler = null;
            };
        },
        async toggleMaximizeWindow() {
            throw new Error("Maximize IPC failed");
        },
    };

    const app = mountApp({
        documentObject: doc,
        globalObject,
        importPluginModule: async () => ({
            activate(context) {
                coreShell = context.shell;
                context.shell.mountWindowSlot("tester-vp", () => {});
                context.shell.on("vault:opened", async () => {
                    throw new Error("Rogue async vault:opened listener");
                });
                context.shell.on("vault:opened", (snapshot) => {
                    vaultOpenedCount += 1;
                    healthyListenerCalls.push(snapshot?.vaultPath);
                });
                context.shell.on("custom:ping", () => {
                    throw new Error("Rogue sync listener");
                });
                context.shell.on("custom:ping", (payload) => {
                    healthyListenerCalls.push(payload);
                });
                return { dispose() {} };
            },
        }),
        transport,
    });

    const unhandledRejections = [];
    const onUnhandled = (reason) => {
        unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
        await app.ready;
        await flushMicrotasks();

        // Throwing async vault:opened listener did NOT block sibling listener or wedge vault open.
        assert.equal(vaultOpenedCount, 1);
        assert.deepEqual(healthyListenerCalls, ["/vault-one"]);

        // Throwing sync listener in emit() does NOT block sibling listeners.
        coreShell.emit("custom:ping", "hello");
        assert.deepEqual(healthyListenerCalls, ["/vault-one", "hello"]);
        assert.ok(
            loggedWarnings.some((entry) => entry.event === "shell.event_listener_failed"),
            "throwing listeners must be logged defensively"
        );

        // Trigger external vault_opened whose listEntities() hangs, then emit vault_closed before it resolves!
        resolveDelayedEntities = "arm";
        coreEventHandler({
            event: { previousVaultPath: "/vault-one", type: "vault_closed" },
            seq: 10,
            source: "api",
            vaultEpoch: 2,
        });
        await flushMicrotasks();
        coreEventHandler({
            event: { type: "vault_opened", vaultPath: "/vault-stale" },
            seq: 11,
            source: "api",
            vaultEpoch: 3,
        });
        await flushMicrotasks();
        assert.equal(typeof resolveDelayedEntities, "function", "hydration listEntities must be in flight");

        // Close vault while hydration is still in flight.
        coreEventHandler({
            event: { previousVaultPath: "/vault-stale", type: "vault_closed" },
            seq: 12,
            source: "api",
            vaultEpoch: 4,
        });
        resolveDelayedEntities();
        await flushMicrotasks();
        await flushMicrotasks();

        assert.equal(
            coreShell.getVaultSnapshot(),
            null,
            "stale hydration resolving after vault_closed must never resurrect the closed vault"
        );

        // Rejecting desktop window IPC calls must NOT cause unhandled rejections.
        doc.getElementById("window-minimize-button").dispatchEvent({ type: "click" });
        doc.getElementById("window-maximize-button").dispatchEvent({ type: "click" });
        doc.getElementById("window-close-button").dispatchEvent({ type: "click" });
        doc.getElementById("tile-topbar").dispatchEvent({ button: 0, type: "mousedown" });
        await flushMicrotasks();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(unhandledRejections, [], "window IPC errors must be caught cleanly");
    } finally {
        process.off("unhandledRejection", onUnhandled);
        app.dispose();
    }
});

test("shell_events queues in-flight resyncs, rehydrates same-path epoch jumps, and rejects stale plugin/config responses across vault switches", async () => {
    const emitted = [];
    const appliedThemes = [];
    const reconciledPluginBatches = [];
    let runtimeCallCount = 0;
    let resolveFirstRuntime = null;
    let activeRuntime = {
        eventSeq: 5,
        vaultEpoch: 1,
        vaultPath: "/vault-same",
        vaultState: "open",
    };

    const configResolvers = [];
    const pluginResolvers = [];
    const state = {
        activeVaultEpoch: 1,
        disposed: false,
        lastCoreEventSeq: 5,
        openingVaultPath: null,
        restoreWorkspaceState: true,
        theme: "dark",
        transport: {
            getSettings() {
                return new Promise((resolve) => {
                    configResolvers.push(resolve);
                });
            },
            getRuntimeStatus() {
                runtimeCallCount += 1;
                if (runtimeCallCount === 1) {
                    return new Promise((resolve) => {
                        resolveFirstRuntime = () => resolve({ ...activeRuntime });
                    });
                }
                return Promise.resolve({ ...activeRuntime });
            },
            listEntities: async () => [],
            listFolders: async () => [],
            listVaultFiles: async () => [],
        },
        vaultSnapshot: {
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/vault-same",
        },
        vaultTransitionGeneration: 1,
    };

    const controller = createShellEventController({
        emit: (topic, payload) => emitted.push({ payload, topic }),
        emitAsync: async (topic, payload) => {
            emitted.push({ payload, topic });
        },
        notify: () => {},
        pluginManager: {
            async reconcileUiPlugins(plugins) {
                reconciledPluginBatches.push(plugins);
            },
            unloadExternalUiPlugins: () => {},
        },
        refreshWindowState: async () => ({
            available: false,
            decorated: true,
            frameMode: "native",
            maximized: false,
            platform: "browser",
        }),
        setTheme: (theme) => {
            state.theme = theme;
            appliedThemes.push(theme);
        },
        setWindowHeaderMode: () => {},
        settingsController: {
            refreshFileHandlers: async () => [],
            refreshPluginsList() {
                return new Promise((resolve) => {
                    pluginResolvers.push(resolve);
                });
            },
            refreshServerStatus: async () => {},
            setExternalPluginsPath: () => {},
            setPluginPolicy: () => {},
            setRestoreWorkspaceState: () => {},
        },
        state,
        vaultController: {
            closeVaultManager: () => {},
            openVaultManager: () => {},
            refreshVaults: async () => ({ vaults: [] }),
            setLanguage: () => {},
            setVaultPath: () => {},
        },
    });

    // 1. Trigger sequence_gap (seq jumps from 5 -> 9), and while pass #1 is in flight, queue another resync_required with seq=0 and epoch=2 at SAME path!
    controller.handleCoreEvent({
        event: { type: "entity_updated" },
        seq: 9,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.equal(runtimeCallCount, 1);

    // Queue a second resync while pass #1 is still awaiting getRuntimeStatus().
    activeRuntime = {
        eventSeq: 9,
        vaultEpoch: 2,
        vaultPath: "/vault-same",
        vaultState: "open",
    };
    controller.handleCoreEvent({
        event: { reason: "lagged", type: "resync_required" },
        seq: 0,
        source: "core",
        vaultEpoch: 2,
    });

    // Finish pass #1 (saw epoch 1), then update runtime to epoch 2 so pass #2 sees same-path epoch jump!
    activeRuntime = {
        eventSeq: 9,
        vaultEpoch: 1,
        vaultPath: "/vault-same",
        vaultState: "open",
    };
    resolveFirstRuntime();
    await flushMicrotasks();
    configResolvers.shift()?.({
        device: { global: { global: { theme: "dark" } }, plugins: {} },
        effective: { global: { global: { theme: "dark" } }, plugins: {} },
    });
    await flushMicrotasks();
    activeRuntime = {
        eventSeq: 10,
        vaultEpoch: 2,
        vaultPath: "/vault-same",
        vaultState: "open",
    };
    pluginResolvers.shift()?.([]);
    await flushMicrotasks();
    assert.equal(
        runtimeCallCount,
        2,
        "resync_required queued during in-flight resync must trigger a follow-up resync pass"
    );
    // Pass #2 settings + plugins + hydration settings:
    configResolvers.shift()?.({
        device: { global: { global: { theme: "dark" } }, plugins: {} },
        effective: { global: { global: { theme: "dark" } }, plugins: {} },
    });
    await flushMicrotasks();
    pluginResolvers.shift()?.([]);
    await flushMicrotasks();
    configResolvers.shift()?.({
        device: { global: { global: { theme: "dark" } }, plugins: {} },
        effective: { global: { global: { theme: "dark" } }, plugins: {} },
    });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(state.activeVaultEpoch, 2);
    assert.ok(
        emitted.some((entry) => entry.topic === "vault:opened"),
        "same-path reopen with advanced vaultEpoch must trigger full re-hydration"
    );
    assert.ok(
        emitted.some(
            (entry) => entry.topic === "core:resync" && entry.payload?.catalogAlreadyHydrated === true
        ),
        "re-hydrated resync must mark catalogAlreadyHydrated: true"
    );

    // 2. Out-of-order settings_changed: older getSettings() resolving AFTER newer getSettings() must NOT overwrite newer theme.
    appliedThemes.length = 0;
    const cfg1 = controller.handleExternalConfigChanged({
        event: {
            bucket: "device",
            keys: ["theme"],
            scope: { kind: "global", name: "global" },
            type: "settings_changed",
        },
        seq: 11,
        source: "core",
        vaultEpoch: 2,
    });
    const cfg2 = controller.handleExternalConfigChanged({
        event: {
            bucket: "device",
            keys: ["theme"],
            scope: { kind: "global", name: "global" },
            type: "settings_changed",
        },
        seq: 12,
        source: "core",
        vaultEpoch: 2,
    });
    assert.equal(configResolvers.length, 2);
    const resolveCfg1 = configResolvers.shift();
    const resolveCfg2 = configResolvers.shift();
    // Newer settings resolve first ("light"), older resolve second ("dark").
    resolveCfg2({
        device: { global: { global: { theme: "light" } }, plugins: {} },
        effective: { global: { global: { theme: "light" } }, plugins: {} },
    });
    await cfg2;
    assert.equal(state.theme, "light");
    resolveCfg1({
        device: { global: { global: { theme: "dark" } }, plugins: {} },
        effective: { global: { global: { theme: "dark" } }, plugins: {} },
    });
    await cfg1;
    assert.equal(state.theme, "light", "stale settings_changed fetch must not overwrite newer settings");

    // 3. plugins_changed in Vault A resolving after vault switch (epoch/transition changed) must NOT leak Vault A plugins!
    reconciledPluginBatches.length = 0;
    const pluginsPromise = controller.handleExternalPluginsChanged({
        event: { type: "plugins_changed" },
        seq: 13,
        source: "core",
        vaultEpoch: 2,
    });
    state.vaultTransitionGeneration += 1;
    state.activeVaultEpoch = 3;
    pluginResolvers.shift()?.([{ id: "vault-a-ext", origin: "external" }]);
    await pluginsPromise;
    assert.deepEqual(
        reconciledPluginBatches,
        [],
        "stale plugins_changed from Vault A must never reconcile into Vault B or closed vault"
    );
});

test("handleVaultClosedEvent ignores stale vault_closed events and reconcileCoreResync unloads external plugins before reconcile on epoch change", async () => {
    const eventsOrder = [];
    let sessionClearedCount = 0;
    let vaultManagerOpenedCount = 0;
    let restoreStateUpdates = [];
    const emitted = [];

    const state = {
        activeVaultEpoch: 3,
        disposed: false,
        lastCoreEventSeq: 10,
        openingVaultPath: "/vault-b",
        restoreWorkspaceState: true,
        theme: "dark",
        transport: {
            getSettings: async () => ({
                device: { global: { global: { theme: "dark" } }, plugins: {} },
                effective: { global: { global: { theme: "dark" } }, plugins: {} },
            }),
            getRuntimeStatus: async () => ({
                eventSeq: 12,
                vaultEpoch: 4,
                vaultPath: "/vault-b",
                vaultState: "open",
            }),
            listEntities: async () => [],
            listFolders: async () => [],
            listVaultFiles: async () => [],
        },
        vaultSnapshot: {
            entities: [],
            files: [],
            folders: [],
            stats: null,
            vaultPath: "/vault-b",
        },
        vaultTransitionGeneration: 5,
    };

    const controller = createShellEventController({
        emit: (topic, payload) => emitted.push({ payload, topic }),
        emitAsync: async (topic, payload) => emitted.push({ payload, topic }),
        notify: () => {},
        pluginManager: {
            async reconcileUiPlugins(plugins) {
                eventsOrder.push(`reconcile:${plugins.length}`);
            },
            unloadExternalUiPlugins() {
                eventsOrder.push("unloadExternal");
            },
        },
        refreshWindowState: async () => ({
            available: false,
            decorated: true,
            frameMode: "native",
            maximized: false,
            platform: "browser",
        }),
        sessionStateController: {
            captureAndFlushAll: async () => true,
            clearVaultContext() {
                sessionClearedCount += 1;
            },
            isEnabled: () => true,
            prepareForOpenVault: async () => {},
            restoreAllPendingPlugins: async () => {},
            setEnabled: () => {},
        },
        setTheme: () => {},
        setWindowHeaderMode: () => {},
        settingsController: {
            refreshFileHandlers: async () => [],
            refreshPluginsList: async () => [{ id: "ext-same", origin: "external" }],
            refreshServerStatus: async () => {},
            setExternalPluginsPath: () => {},
            setPluginPolicy: () => {},
            setRestoreWorkspaceState(enabled, hasVault) {
                restoreStateUpdates.push({ enabled, hasVault });
            },
        },
        state,
        vaultController: {
            closeVaultManager: () => {},
            openVaultManager() {
                vaultManagerOpenedCount += 1;
            },
            refreshVaults: async () => ({ vaults: [] }),
            setLanguage: () => {},
            setVaultPath: () => {},
        },
    });

    // 1. Stale vault_closed for outgoing Vault A while Vault B is activating must NOT wipe Vault B!
    controller.handleCoreEvent({
        event: { previousVaultPath: "/vault-a", type: "vault_closed" },
        seq: 11,
        source: "core",
        vaultEpoch: 3,
    });
    assert.equal(state.vaultSnapshot?.vaultPath, "/vault-b", "stale vault_closed must not wipe state.vaultSnapshot");
    assert.equal(sessionClearedCount, 0, "stale vault_closed must not clear sessionStateController");
    assert.equal(restoreStateUpdates.length, 0, "stale vault_closed must not reset restoreWorkspaceState UI");
    assert.equal(vaultManagerOpenedCount, 0);
    assert.equal(state.vaultTransitionGeneration, 5, "stale vault_closed must not advance vaultTransitionGeneration");
    assert.equal(
        emitted.some((entry) => entry.topic === "core:vault:closed"),
        false,
        "stale vault_closed must not emit core:vault:closed"
    );

    // 2. Stale vault_closed with older vaultEpoch (< activeVaultEpoch) even with null previousVaultPath must be ignored!
    state.openingVaultPath = null;
    controller.handleCoreEvent({
        event: { previousVaultPath: "/vault-b", type: "vault_closed" },
        seq: 12,
        source: "core",
        vaultEpoch: 2,
    });
    assert.equal(state.vaultSnapshot?.vaultPath, "/vault-b", "vault_closed with older vaultEpoch must be ignored");
    assert.equal(sessionClearedCount, 0);

    // 3. vault_closed with missing previousVaultPath while incoming openingVaultPath is activating must not wipe!
    state.openingVaultPath = "/vault-b";
    controller.handleCoreEvent({
        event: { type: "vault_closed" },
        seq: 13,
        source: "core",
        vaultEpoch: 3,
    });
    assert.equal(state.vaultSnapshot?.vaultPath, "/vault-b");
    assert.equal(sessionClearedCount, 0);
    state.openingVaultPath = null;

    // 4. reconcileCoreResync when vaultEpoch advances (!sameOpenVault) must call unloadExternalUiPlugins BEFORE reconcileUiPlugins!
    eventsOrder.length = 0;
    await controller.handleCoreResync({
        event: { reason: "lagged", type: "resync_required" },
        seq: 0,
        source: "core",
        vaultEpoch: 4,
    });
    const unloadIndex = eventsOrder.indexOf("unloadExternal");
    const reconcileIndex = eventsOrder.indexOf("reconcile:1");
    assert.ok(unloadIndex >= 0, "resync on changed vaultEpoch must unload external UI plugins");
    assert.ok(
        reconcileIndex > unloadIndex,
        `unloadExternalUiPlugins must run BEFORE reconcileUiPlugins, got ${JSON.stringify(eventsOrder)}`
    );

    // 5. reconcileCoreResync when vault path and epoch are unchanged (sameOpenVault) must NOT unload external plugins!
    eventsOrder.length = 0;
    await controller.handleCoreResync({
        event: { reason: "lagged", type: "resync_required" },
        seq: 0,
        source: "core",
        vaultEpoch: 4,
    });
    assert.equal(
        eventsOrder.includes("unloadExternal"),
        false,
        "resync on unchanged open vault and epoch must preserve external UI plugins"
    );
});

test("regression: large vault (>200 entities) index rebuild and resync keep links past index 200 valid via getVaultSnapshot and listEntitiesPage fallback", async (testContext) => {
    const TOTAL_ENTITIES = 210;
    const TARGET_ID = "TDZVjlhtln";
    const SOURCE_ID = WELCOME_ENTITY_ID;

    const buildLargeVaultFixture = () => {
        const summaries = [];
        const files = [];
        const details = new Map();

        const sourceFile = {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "tXt1", [
                        {
                            arguments: [
                                {
                                    kind: "quoted",
                                    value: `See [[${TARGET_ID}:overview|Vorige Übersicht]] for details.`,
                                },
                            ],
                            name: "body",
                        },
                    ]),
                ],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.2.0" }], name: "doc_spec" }],
                id: SOURCE_ID,
                modified: "2026-12-28T00:00:00Z",
            },
            nomVersion: "1.0.0",
        };
        summaries.push({
            blockCount: 1,
            directive: "document",
            fields: [],
            id: SOURCE_ID,
            modified: "2026-12-28T00:00:00Z",
            relativePath: "000 Welcome.nom",
            titlePlain: "000 Welcome",
        });
        files.push({
            entityDirective: "document",
            entityId: SOURCE_ID,
            extension: "nom",
            fileName: "000 Welcome.nom",
            isNom: true,
            mimeType: "text/plain",
            relativePath: "000 Welcome.nom",
            sizeBytes: 120,
        });
        details.set(SOURCE_ID, {
            backlinks: [],
            file: sourceFile,
            indexStatus: "current",
            outgoingLinks: [
                {
                    kind: "inline",
                    label: "Vorige Übersicht",
                    resolvedPath: "ZZZ Vorige Uebersicht.nom",
                    resolvedTitle: "ZZZ Vorige Uebersicht",
                    sourceBlockId: "blk-link",
                    targetBlockId: "overview",
                    targetEntityId: TARGET_ID,
                },
            ],
            rawNom: "",
            relativePath: "000 Welcome.nom",
            revision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            rulesetErrors: [],
            stats: {
                blockCount: TOTAL_ENTITIES,
                brokenLinkCount: 0,
                entityCount: TOTAL_ENTITIES,
                entityCountsByDirective: { document: TOTAL_ENTITIES },
                indexStatus: "current",
                linkCount: 1,
            },
            title: "000 Welcome",
            validation: { diagnostics: [], ok: true },
        });

        for (let i = 1; i < TOTAL_ENTITIES - 1; i += 1) {
            const id = `4bAtCh${String(i).padStart(4, "0")}`;
            const title = `Note ${String(i).padStart(3, "0")}`;
            const relativePath = `notes/${title}.nom`;
            summaries.push({
                blockCount: 1,
                directive: "document",
                fields: [],
                id,
                modified: "2026-12-28T00:00:00Z",
                relativePath,
                titlePlain: title,
            });
            files.push({
                entityDirective: "document",
                entityId: id,
                extension: "nom",
                fileName: `${title}.nom`,
                isNom: true,
                mimeType: "text/plain",
                relativePath,
                sizeBytes: 96,
            });
        }

        summaries.push({
            blockCount: 1,
            directive: "document",
            fields: [],
            id: TARGET_ID,
            modified: "2026-12-28T00:00:00Z",
            relativePath: "ZZZ Vorige Uebersicht.nom",
            titlePlain: "ZZZ Vorige Uebersicht",
        });
        files.push({
            entityDirective: "document",
            entityId: TARGET_ID,
            extension: "nom",
            fileName: "ZZZ Vorige Uebersicht.nom",
            isNom: true,
            mimeType: "text/plain",
            relativePath: "ZZZ Vorige Uebersicht.nom",
            sizeBytes: 128,
        });
        details.set(TARGET_ID, {
            backlinks: [],
            file: {
                deleted: [],
                entity: {
                    blocks: [
                        makeBlock("text", "oVw1", [
                            {
                                arguments: [{ kind: "quoted", value: "Target overview block." }],
                                name: "body",
                            },
                        ]),
                    ],
                    directive: "document",
                    fields: [{ arguments: [{ kind: "bare", value: "0.2.0" }], name: "doc_spec" }],
                    id: TARGET_ID,
                    modified: "2026-12-28T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            indexStatus: "current",
            outgoingLinks: [],
            rawNom: "",
            relativePath: "ZZZ Vorige Uebersicht.nom",
            revision: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            rulesetErrors: [],
            stats: {
                blockCount: TOTAL_ENTITIES,
                brokenLinkCount: 0,
                entityCount: TOTAL_ENTITIES,
                entityCountsByDirective: { document: TOTAL_ENTITIES },
                indexStatus: "current",
                linkCount: 1,
            },
            title: "ZZZ Vorige Uebersicht",
            validation: { diagnostics: [], ok: true },
        });

        const snapshot = {
            entities: summaries,
            files,
            folders: ["notes"],
            indexHealth: {
                dirtyPaths: [],
                dirtyPrefixes: [],
                fullRebuildRequired: false,
                lastError: null,
                recoveryRequired: false,
                revision: 1,
                status: "current",
            },
            stats: {
                blockCount: TOTAL_ENTITIES,
                brokenLinkCount: 0,
                entityCount: TOTAL_ENTITIES,
                entityCountsByDirective: { document: TOTAL_ENTITIES },
                indexStatus: "current",
                linkCount: 1,
            },
            vaultPath: "/tmp/large-vault-210",
        };
        return { details, files, snapshot, summaries };
    };

    const runScenario = async (includeGetVaultSnapshot) => {
        const doc = createMockDocumentFromIndexHtml();
        const timers = createSafeTestTimers(testContext);
        const globalObject = {
            HTMLElement: MockElement,
            addEventListener() {},
            clearInterval: timers.clearInterval,
            clearTimeout: timers.clearTimeout,
            customElements: doc.customElements,
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
            setInterval: timers.setInterval,
            setTimeout: timers.setTimeout,
        };
        const fixture = buildLargeVaultFixture();
        const eventSubscribers = new Set();
        let capturedRebuildIndex = null;
        let getVaultSnapshotCalls = 0;
        let listEntitiesCalls = 0;
        let listEntitiesPageCalls = 0;

        const helperPlugin = {
            active: true,
            blockHandlers: [],
            description: "Captures shell.rebuildIndex.",
            enabled: true,
            entityHandlers: [],
            fileHandlers: [],
            id: "test-large-rebuild",
            name: "Test large rebuild",
            origin: "core",
            packageFormat: "directory",
            permissions: [],
            required: false,
            riskCategory: "inspectable_script",
            riskLabel: "Medium",
            riskLevel: "medium",
            rulesetFiles: [],
            status: "active",
            sync: null,
            ui: { entry: "ui/trigger.js", styles: null, tagName: null },
            uiSlots: [],
            vaultSeeds: [],
            version: "0.1.0",
            wasmArtifactAvailable: false,
            wasmCommands: [],
            wasmDeclared: false,
            wasmEnabled: false,
        };

        /** @type {Record<string, any>} */
        const transport = {
            kind: "http",
            async getActiveSchema() {
                return createDefaultActiveSchema();
            },
            async getSettings() {
                const globalMap = { app: { restore_workspace_state: false }, global: { theme: "dark" } };
                return {
                    device: { global: structuredClone(globalMap), plugins: {} },
                    devicePath: "/app/settings.nom",
                    effective: { global: structuredClone(globalMap), plugins: {} },
                    vaultLocal: null,
                    vaultLocalPath: null,
                    vaultShared: null,
                    vaultSharedPath: null,
                    vaultSharedWarning: null,
                };
            },
            async getEntity(entityId) {
                return structuredClone(fixture.details.get(entityId));
            },
            async getPlatformCapabilities() {
                return { platform: "linux", supportsExternalOpen: true, supportsNativeDialogs: false, supportsServerControl: false };
            },
            async getRuntimeStatus() {
                return {
                    eventSeq: 1,
                    vaultEpoch: 1,
                    vaultPath: fixture.snapshot.vaultPath,
                    vaultState: "open",
                };
            },
            async getServerStatus() {
                return { running: false, supported: false };
            },
            async getWindowState() {
                return { maximized: false };
            },
            async listEntities() {
                // Mirror Rust Core MAX_SEARCH_RESULTS = 200 cap strictly!
                listEntitiesCalls += 1;
                return structuredClone(fixture.summaries.slice(0, 200));
            },
            async listEntitiesPage(filter = {}) {
                listEntitiesPageCalls += 1;
                const limit = Math.min(200, Math.max(1, Number(filter.limit ?? 200)));
                const offset = filter.cursor
                    ? Number.parseInt(String(filter.cursor).replace(/^off:/, ""), 10)
                    : Number(filter.offset ?? 0);
                const items = fixture.summaries.slice(offset, offset + limit);
                const nextOffset = offset + items.length;
                const hasMore = nextOffset < fixture.summaries.length;
                return {
                    hasMore,
                    items: structuredClone(items),
                    limit,
                    nextCursor: hasMore ? `off:${nextOffset}` : null,
                    nextOffset: hasMore ? nextOffset : null,
                    offset,
                    totalCount: fixture.summaries.length,
                };
            },
            async listFileHandlers() {
                return [];
            },
            async listFolders() {
                return structuredClone(fixture.snapshot.folders);
            },
            async listPlugins() {
                return [createAppBasePluginDescriptor(), helperPlugin];
            },
            async listVaultFiles() {
                return structuredClone(fixture.files);
            },
            async listVaults() {
                return {
                    activeVaultId: "v1",
                    activeVaultPath: fixture.snapshot.vaultPath,
                    vaults: [
                        {
                            id: "v1",
                            name: "Large",
                            parentPath: "/tmp",
                            path: fixture.snapshot.vaultPath,
                        },
                    ],
                };
            },
            async openVault() {
                return structuredClone(fixture.snapshot);
            },
            async pluginSettingsGet() {
                return { entries: {}, value: null, view: "effective" };
            },
            async rebuildIndex() {
                return structuredClone(fixture.snapshot.stats);
            },
            resolvePluginAssetUrl(pluginId, assetPath) {
                return `mock-plugin://${pluginId}/${assetPath}`;
            },
            subscribeEvents(listener) {
                eventSubscribers.add(listener);
                return () => eventSubscribers.delete(listener);
            },
        };
        if (includeGetVaultSnapshot) {
            transport.getVaultSnapshot = async () => {
                getVaultSnapshotCalls += 1;
                return structuredClone(fixture.snapshot);
            };
        }

        const appBaseModule = await import("../../plugins/core/app-docs/ui/app-docs.js");
        const app = mountApp({
            documentObject: doc,
            globalObject,
            async importPluginModule(url) {
                if (url === "mock-plugin://app-docs/ui/app-docs.js") {
                    return appBaseModule;
                }
                if (url === "mock-plugin://test-large-rebuild/ui/trigger.js") {
                    return {
                        activate(context) {
                            capturedRebuildIndex = () => context.shell.rebuildIndex();
                            return { dispose() {} };
                        },
                    };
                }
                throw new Error(`Unexpected module URL ${url}`);
            },
            transport,
        });
        testContext.after(() => app.dispose());

        await app.ready;
        await flushMicrotasks();

        const findTargetLink = () => {
            const container = doc.getElementById("display-blocks") ?? doc.body;
            const links = container?.querySelectorAll(".nom-link") ?? [];
            return links.find((element) => element.dataset?.linkTargetId === TARGET_ID) ?? null;
        };

        const initialLink = findTargetLink();
        assert.ok(initialLink, "initial document render must display link to TDZVjlhtln");
        assert.equal(
            initialLink.className.includes("nom-link-broken"),
            false,
            "initial link to TDZVjlhtln must not be marked broken"
        );

        // 1. Manual shell rebuildIndex() -> emits index:rebuilt.
        await capturedRebuildIndex();
        await flushMicrotasks();
        const afterManualRebuildLink = findTargetLink();
        assert.ok(afterManualRebuildLink, "link must remain rendered after manual rebuildIndex");
        assert.equal(
            afterManualRebuildLink.className.includes("nom-link-broken"),
            false,
            `manual rebuildIndex must not truncate catalog at 200 (includeGetVaultSnapshot=${includeGetVaultSnapshot})`
        );

        // 2. Backend core:index:rebuilt event -> debounced fullCatalogResync.
        for (const subscriber of eventSubscribers) {
            subscriber({
                event: { stats: structuredClone(fixture.snapshot.stats), type: "index_rebuilt" },
                seq: 2,
                source: "core",
                vaultEpoch: 1,
            });
        }
        await new Promise((resolve) => setTimeout(resolve, 160));
        await flushMicrotasks();

        const afterCoreRebuildLink = findTargetLink();
        assert.ok(afterCoreRebuildLink, "link must remain rendered after core:index:rebuilt");
        assert.equal(
            afterCoreRebuildLink.className.includes("nom-link-broken"),
            false,
            `core:index:rebuilt must not truncate catalog at 200 (includeGetVaultSnapshot=${includeGetVaultSnapshot})`
        );

        assert.equal(
            listEntitiesCalls,
            0,
            "catalog resync must never fall back to 200-capped listEntities({}) when getVaultSnapshot or listEntitiesPage is available"
        );
        if (includeGetVaultSnapshot) {
            assert.ok(getVaultSnapshotCalls >= 2, "must use single-RPC getVaultSnapshot on rebuild");
            assert.equal(listEntitiesPageCalls, 0, "must not paginate when getVaultSnapshot exists");
        } else {
            assert.ok(
                listEntitiesPageCalls >= 2,
                "fallback without getVaultSnapshot must paginate across all pages (>200 entities)"
            );
        }
    };

    await runScenario(true);
    await runScenario(false);
});

test("regression: shell hydrateVaultSnapshot and triggerRebuildIndex preserve >200 entities via getVaultSnapshot and listEntitiesPage fallback", async () => {
    const TOTAL = 205;
    const entities = Array.from({ length: TOTAL }, (_, index) => ({
        blockCount: 1,
        directive: "document",
        fields: [],
        id: `4sHlHy${String(index).padStart(4, "0")}`,
        modified: "2026-12-28T00:00:00Z",
        relativePath: `Note ${String(index).padStart(3, "0")}.nom`,
        titlePlain: `Note ${String(index).padStart(3, "0")}`,
    }));

    const buildShellState = (transport) => ({
        activeVaultEpoch: 1,
        disposed: false,
        lastCoreEventSeq: 0,
        openingVaultPath: null,
        openingVaultToken: null,
        restoreWorkspaceState: false,
        theme: "dark",
        themePreference: "dark",
        transport,
        vaultSnapshot: null,
        vaultTransitionGeneration: 1,
    });

    const createCommonDeps = (emitted) => ({
        async emitAsync(topic, payload) {
            emitted.push({ payload, topic });
        },
        emit(topic, payload) {
            emitted.push({ payload, topic });
        },
        clearOpenVaultState() {},
        getConfigFetchGeneration: () => 1,
        getPluginsFetchGeneration: () => 1,
        nextConfigFetchGeneration: () => 1,
        nextPluginsFetchGeneration: () => 1,
        notify() {},
        pluginManager: {
            async reconcileUiPlugins() {},
            unloadExternalUiPlugins() {},
        },
        async refreshWindowState() {},
        sessionStateController: {
            async captureAndFlushAll() {
                return true;
            },
            async flush() {
                return true;
            },
            isEnabled: () => false,
            async prepareForOpenVault() {},
            async resetSavedState() {
                return true;
            },
            async restoreAllPendingPlugins() {},
            setEnabled() {},
        },
        settingsController: {
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            async refreshServerStatus() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
            setVaultExcludedPaths() {},
        },
        vaultController: {
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        },
    });

    // 1. External hydration with getVaultSnapshot.
    const emittedPrimary = [];
    const primaryState = buildShellState({
        async getSettings() {
            return {
                device: { global: {}, plugins: {} },
                effective: { global: {}, plugins: {} },
            };
        },
        async getVaultSnapshot() {
            return {
                entities,
                files: [],
                folders: [],
                indexHealth: { status: "current" },
                stats: { entityCount: TOTAL },
                vaultPath: "/vault-large",
            };
        },
        async listEntities() {
            throw new Error("must not call capped listEntities when getVaultSnapshot exists");
        },
    });
    const primaryController = createShellEventController({
        ...createCommonDeps(emittedPrimary),
        state: primaryState,
    });
    const primaryHydrated = await primaryController.hydrateOpenVaultSnapshot(
        "/vault-large",
        null
    );
    assert.equal(primaryHydrated.entities.length, TOTAL);
    assert.equal(primaryState.vaultSnapshot.entities.length, TOTAL);

    // 2. External hydration fallback with listEntitiesPage (no getVaultSnapshot).
    const emittedFallback = [];
    const fallbackState = buildShellState({
        async getSettings() {
            return {
                device: { global: {}, plugins: {} },
                effective: { global: {}, plugins: {} },
            };
        },
        async listEntities() {
            return entities.slice(0, 200);
        },
        async listEntitiesPage(filter = {}) {
            const offset = filter.cursor
                ? Number.parseInt(String(filter.cursor).replace(/^off:/, ""), 10)
                : 0;
            const items = entities.slice(offset, offset + 200);
            const nextOffset = offset + items.length;
            const hasMore = nextOffset < entities.length;
            return {
                hasMore,
                items,
                limit: 200,
                nextCursor: hasMore ? `off:${nextOffset}` : null,
                nextOffset: hasMore ? nextOffset : null,
                offset,
                totalCount: entities.length,
            };
        },
        async listFolders() {
            return [];
        },
        async listVaultFiles() {
            return [];
        },
    });
    const fallbackController = createShellEventController({
        ...createCommonDeps(emittedFallback),
        state: fallbackState,
    });
    const fallbackHydrated = await fallbackController.hydrateOpenVaultSnapshot(
        "/vault-large",
        null
    );
    assert.equal(fallbackHydrated.entities.length, TOTAL);
    assert.equal(fallbackState.vaultSnapshot.entities.length, TOTAL);

    // 3. triggerRebuildIndex refreshes state.vaultSnapshot via getVaultSnapshot and passes snapshot on index:rebuilt.
    const emittedRebuild = [];
    const rebuildState = buildShellState({
        async getVaultSnapshot() {
            return {
                entities,
                files: [],
                folders: [],
                indexHealth: { status: "current" },
                stats: { entityCount: TOTAL },
                vaultPath: "/vault-large",
            };
        },
        async rebuildIndex() {
            return { entityCount: TOTAL };
        },
    });
    rebuildState.vaultSnapshot = {
        entities: [],
        files: [],
        folders: [],
        stats: { entityCount: 0 },
        vaultPath: "/vault-large",
    };
    const lifecycle = createShellVaultLifecycle({
        async emitAsync(topic, payload) {
            emittedRebuild.push({ payload, topic });
        },
        getEventController: () => null,
        getPluginManager: () => null,
        getSessionStateController: () => null,
        getSettingsController: () => null,
        getVaultController: () => null,
        notify() {},
        state: rebuildState,
    });
    const rebuiltStats = await lifecycle.triggerRebuildIndex();
    assert.equal(rebuiltStats.entityCount, TOTAL);
    assert.equal(rebuildState.vaultSnapshot.entities.length, TOTAL);
    assert.equal(emittedRebuild.length, 1);
    assert.equal(emittedRebuild[0].topic, "index:rebuilt");
    assert.equal(emittedRebuild[0].payload.snapshot.entities.length, TOTAL);

    // 4. triggerRebuildIndex preserves existing vaultPath if snapshot returns an empty vaultPath.
    rebuildState.transport.getVaultSnapshot = async () => ({
        entities,
        files: [],
        folders: [],
        stats: { entityCount: TOTAL },
        vaultPath: "",
    });
    await lifecycle.triggerRebuildIndex();
    assert.equal(
        rebuildState.vaultSnapshot.vaultPath,
        "/vault-large",
        "triggerRebuildIndex must never clobber vaultPath with an empty string"
    );

    // 5. Non-advancing cursor in listEntitiesPage fallback breaks immediately without spinning.
    let stalledPageCalls = 0;
    const stalledState = buildShellState({
        async getSettings() {
            return {
                device: { global: {}, plugins: {} },
                effective: { global: {}, plugins: {} },
            };
        },
        async listEntitiesPage() {
            stalledPageCalls += 1;
            return {
                hasMore: true,
                items: entities.slice(0, 2),
                limit: 200,
                nextCursor: "off:2",
                nextOffset: 2,
                offset: 0,
                totalCount: 1000,
            };
        },
        async listFolders() {
            return [];
        },
        async listVaultFiles() {
            return [];
        },
    });
    const stalledController = createShellEventController({
        ...createCommonDeps([]),
        state: stalledState,
    });
    const stalledHydrated = await stalledController.hydrateOpenVaultSnapshot("/vault-stalled", null);
    assert.equal(
        stalledPageCalls,
        2,
        "non-advancing nextCursor must break on the first repeated cursor instead of looping 1250 times"
    );
    assert.equal(stalledHydrated.entities.length, 4);
});

test("regression: refreshCatalogAndStats reconciles broken link chips in place on visible panes when target appears past index 200", async () => {
    const { refreshCatalogAndStats } = await import(
        "../../plugins/core/app-docs/ui/save_entity_lifecycle.js"
    );
    const TARGET_ID = "TDZVjlhtln";
    const chip = {
        className: "nom-link nom-link-broken",
        dataset: { linkBlockId: "overview", linkCustomLabel: "1", linkTargetId: TARGET_ID },
        textContent: "Vorige Übersicht",
    };
    const pane = {
        activeDetail: { file: { entity: { id: WELCOME_ENTITY_ID } } },
        drawers: { search: null },
        paneId: "win-1",
        rawMode: false,
        viewport: {
            displayBlocks: {
                querySelectorAll(selector) {
                    return selector === ".nom-link" ? [chip] : [];
                },
            },
            displayHeader: null,
        },
    };
    const allEntities = Array.from({ length: 205 }, (_, index) => ({
        blockCount: 1,
        directive: "document",
        fields: [],
        id: index === 204 ? TARGET_ID : `4cHpSy${String(index).padStart(4, "0")}`,
        modified: "2026-12-28T00:00:00Z",
        relativePath: index === 204 ? "ZZZ Vorige Uebersicht.nom" : `Note ${index}.nom`,
        titlePlain: index === 204 ? "ZZZ Vorige Uebersicht" : `Note ${index}`,
    }));
    const state = {
        allEntities: [],
        entityLookup: new Map(),
        lastIndexHealthStatus: "degraded",
        vaultFiles: [],
        vaultFolders: [],
        vaultGeneration: 1,
    };
    const runtime = {
        disposed: false,
        getVisiblePanes: () => [pane],
        state,
        transport: {
            async getVaultSnapshot() {
                return {
                    entities: allEntities,
                    files: [],
                    folders: [],
                    indexHealth: { status: "current" },
                    stats: { entityCount: allEntities.length },
                    vaultPath: "/vault-large",
                };
            },
        },
    };
    const controllers = {
        explorer: {
            invalidateUnlinkedMentions() {},
            rebuildLookupAndSelectors() {
                state.entityLookup = new Map(state.allEntities.map((entry) => [entry.id, entry]));
            },
        },
        navigation: {
            syncWindowShellMeta() {},
        },
    };

    await refreshCatalogAndStats(runtime, controllers);

    assert.equal(state.allEntities.length, 205);
    assert.equal(state.lastIndexHealthStatus, "current");
    assert.equal(
        chip.className,
        "nom-link",
        "refreshCatalogAndStats must clear nom-link-broken in place on visible panes (including dirty or non-reloaded panes)"
    );
    assert.equal(
        chip.textContent,
        "Vorige Übersicht",
        "custom link label must remain preserved during in-place chip sync"
    );
});

test("reconcileExternalPluginsChanged and reconcileExternalVaultOpened refresh externalPluginErrors via state.transport.getRuntimeStatus", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(doc);
    state.activeVaultEpoch = 1;
    state.vaultSnapshot = /** @type {any} */ ({
        entities: [],
        files: [],
        folders: [],
        stats: null,
        vaultPath: "/tmp/vault-initial",
    });
    const { emit, emitAsync } = createShellEventBus(state, () => {});
    /** @type {Array<Array<unknown>>} */
    const recordedErrors = [];
    let currentRuntimeErrors = [{ candidateName: "broken-a", message: "Bad manifest" }];

    state.transport = /** @type {any} */ ({
        async getRuntimeStatus() {
            return {
                eventSeq: 10,
                externalPluginErrors: currentRuntimeErrors,
                vaultEpoch: state.activeVaultEpoch,
                vaultPath: state.vaultSnapshot?.vaultPath ?? null,
                vaultState: "open",
            };
        },
        async getVaultSnapshot() {
            return {
                entities: [],
                files: [],
                folders: [],
                stats: null,
                vaultPath: "/tmp/vault-switched",
            };
        },
        kind: "http",
    });

    const eventController = createShellEventController({
        emit,
        emitAsync,
        notify: () => {},
        pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
        refreshWindowState: async () => state.windowState,
        setTheme: () => {},
        setWindowHeaderMode: () => {},
        settingsController: /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            async refreshServerStatus() {},
            setExternalPluginErrors(errors) {
                recordedErrors.push(errors);
            },
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        }),
        state,
        vaultController: /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        }),
    });

    await eventController.handleExternalPluginsChanged({
        event: { type: "plugins_changed" },
        seq: 11,
        source: "core",
        vaultEpoch: 1,
    });
    await flushMicrotasks();
    assert.deepEqual(
        recordedErrors.at(-1),
        [{ candidateName: "broken-a", message: "Bad manifest" }],
        "reconcileExternalPluginsChanged must call state.transport.getRuntimeStatus and update externalPluginErrors"
    );

    currentRuntimeErrors = [{ candidateName: "broken-b", message: "Invalid zip" }];
    await eventController.handleExternalVaultOpened({
        event: { type: "vault_opened", vaultPath: "/tmp/vault-switched" },
        seq: 12,
        source: "core",
        vaultEpoch: 2,
    });
    await flushMicrotasks();
    assert.deepEqual(
        recordedErrors.at(-1),
        [{ candidateName: "broken-b", message: "Invalid zip" }],
        "reconcileExternalVaultOpened must call state.transport.getRuntimeStatus and update externalPluginErrors"
    );
});

test("sse_reconnected resets lastCoreEventSeq and SSE cursor on server restart so post-restart events are never dropped", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(doc);
    state.activeVaultEpoch = 4;
    state.lastCoreEventSeq = 80;
    state.vaultSnapshot = /** @type {any} */ ({
        entities: [],
        files: [],
        folders: [],
        stats: null,
        vaultPath: "/tmp/vault-a",
    });

    /** @type {Array<{ seq: number, vaultEpoch: number }>} */
    const sseResets = [];
    const unsubscribe = () => {};
    unsubscribe.resetSequence = (seq, vaultEpoch) => {
        sseResets.push({ seq, vaultEpoch });
    };
    state.coreEventUnsubscribe = /** @type {any} */ (unsubscribe);

    const { emit, emitAsync, on } = createShellEventBus(state, () => {});
    const deliveredEvents = [];
    on("core:entity:updated", (env) => deliveredEvents.push(env));

    state.transport = /** @type {any} */ ({
        async getRuntimeStatus() {
            // Restarted server starts back at eventSeq = 2, vaultEpoch = 1.
            return { eventSeq: 2, vaultEpoch: 1, vaultPath: "/tmp/vault-a", vaultState: "open" };
        },
        async getVaultSnapshot() {
            return { entities: [], files: [], folders: [], stats: null, vaultPath: "/tmp/vault-a" };
        },
        kind: "http",
        async logEvent() {
            return { recorded: true };
        },
    });

    const eventController = createShellEventController({
        emit,
        emitAsync,
        notify: () => {},
        pluginManager: { async reconcileUiPlugins() {}, unloadExternalUiPlugins() {} },
        refreshWindowState: async () => state.windowState,
        setTheme: () => {},
        setWindowHeaderMode: () => {},
        settingsController: /** @type {any} */ ({
            async refreshFileHandlers() {},
            async refreshPluginsList() {
                return [];
            },
            async refreshServerStatus() {},
            setExternalPluginErrors() {},
            setExternalPluginsPath() {},
            setPluginPolicy() {},
            setRestoreWorkspaceState() {},
        }),
        state,
        vaultController: /** @type {any} */ ({
            closeVaultManager() {},
            openVaultManager() {},
            async refreshVaults() {},
            setLanguage() {},
            setVaultPath() {},
        }),
    });

    await eventController.handleCoreResync({
        event: { reason: "sse_reconnected", type: "resync_required" },
        seq: 80,
        source: "core",
        vaultEpoch: 4,
    });

    assert.equal(state.lastCoreEventSeq, 2, "lastCoreEventSeq must reset to restarted server runtime.eventSeq");
    assert.equal(state.activeVaultEpoch, 1, "activeVaultEpoch must reset on server restart epoch reset");
    assert.deepEqual(sseResets, [{ seq: 2, vaultEpoch: 1 }], "SSE cursor must reset alongside lastCoreEventSeq");

    // Post-restart event with seq 3 (previously < 80) MUST now be delivered instead of dropped!
    eventController.handleCoreEvent({
        event: { entityId: "EntPost001", type: "entity_updated" },
        seq: 3,
        source: "core",
        vaultEpoch: 1,
    });
    assert.equal(deliveredEvents.length, 1, "post-restart event seq=3 must not be dropped");
    assert.equal(state.lastCoreEventSeq, 3);
});

test("host_observers buffers HTTP transport diagnostics while disconnected to avoid feedback loops and flushes on recovery", () => {
    const doc = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(doc);
    state.activeVaultEpoch = 3;
    state.lastCoreEventSeq = 12;

    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string, subsystem: string }>} */
    const logged = [];
    /** @type {any} */
    let capturedSubscribeOptions = null;

    const transport = /** @type {any} */ ({
        kind: "http",
        async logEvent(level, subsystem, event, fields) {
            logged.push({ event, fields, level, subsystem });
            return { recorded: true };
        },
        subscribeEvents(_handler, opts) {
            capturedSubscribeOptions = opts;
            return () => {};
        },
    });
    state.transport = transport;

    subscribeTransportStreams(
        {
            emit: () => {},
            eventController: { handleCoreEvent() {} },
            externalFileDrop: { handleEvent() {} },
            state,
            topBar: { setConnectionState() {} },
            vaultLifecycle: { flushAndCloseWindow: async () => {} },
            windowChrome: { syncWindowChrome() {} },
        },
        transport
    );

    assert.equal(capturedSubscribeOptions.initialVaultEpoch, 3, "must pass initialVaultEpoch to subscribeEvents");
    assert.equal(typeof capturedSubscribeOptions.onDiagnostic, "function");

    const countBeforeDisconnect = logged.length;
    capturedSubscribeOptions.onConnectionStateChange("reconnecting");
    capturedSubscribeOptions.onDiagnostic({
        eventName: "transport.sse.connection_failed",
        fields: { status: 503 },
        level: "warn",
        message: "Server restarting.",
    });
    assert.equal(
        logged.length,
        countBeforeDisconnect,
        "HTTP diagnostics must not invoke transport.logEvent while SSE is reconnecting"
    );

    // Once connected again, buffered diagnostics flush cleanly to transport.logEvent.
    capturedSubscribeOptions.onConnectionStateChange("connected");
    assert.equal(
        logged.some((entry) => entry.event === "transport.sse.connection_failed" && entry.subsystem === "transport"),
        true,
        "buffered transport diagnostic must flush upon SSE recovery"
    );
});

test("logShellDiagnostic redacts secrets, enforces rate limits/re-entrancy/backoff, and Shell routers + lifecycle log degradation paths safely", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(doc);
    state.activeVaultEpoch = 1;
    state.vaultSnapshot = /** @type {any} */ ({
        entities: [],
        files: [],
        folders: [],
        stats: null,
        vaultPath: "/tmp/vault-diag",
    });

    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string, message: string | null, subsystem: string }>} */
    const logged = [];
    let failLogs = false;
    state.transport = /** @type {any} */ ({
        kind: "http",
        async listLinkHandlers() {
            throw new Error("Handler store unavailable");
        },
        async logEvent(level, subsystem, event, fields, message) {
            if (failLogs) {
                throw new Error("Log endpoint unreachable");
            }
            logged.push({ event, fields, level, message, subsystem });
            return { recorded: true };
        },
        async openExternalUrl() {
            throw new Error("Browser failed for https://alice:secretpass@example.com/path?token=xyz");
        },
        async openVault() {
            throw new Error("Vault open denied");
        },
        async openVaultFile() {
            throw new Error("File read failed");
        },
    });

    // 1. Secret redaction (keys + URL userinfo + Bearer token).
    const ok = logShellDiagnostic(
        state,
        "warn",
        "sync",
        "sync.test_redaction",
        {
            authorization: "Bearer topsecret123",
            detail: "Failed https://user:pw@sync.example.com with Bearer abc.def",
            password: "my-password",
            safeCount: 4,
        },
        "Auth Bearer secret-token failed at https://u:p@host/dav"
    );
    assert.equal(ok, true);
    const redactedEntry = logged.at(-1);
    assert.equal(redactedEntry?.fields.authorization, "[redacted]");
    assert.equal(redactedEntry?.fields.password, "[redacted]");
    assert.equal(redactedEntry?.fields.safeCount, 4);
    assert.equal(String(redactedEntry?.fields.detail).includes("pw@"), false);
    assert.equal(String(redactedEntry?.fields.detail).includes("abc.def"), false);
    assert.equal(String(redactedEntry?.message).includes("secret-token"), false);
    assert.equal(String(redactedEntry?.message).includes("u:p@"), false);

    // 2. file_routing, link_routing, and vault_lifecycle emit secret-free diagnostics on failure.
    const workspaceStore = createWorkspaceStore();
    const fileRouter = createShellFileRouter({
        emit: () => {},
        notify: () => {},
        openEntity: () => false,
        spawnWindowByType: () => null,
        state,
        workspaceStore,
    });
    await fileRouter.openVaultFile("private/secret-folder/invoice.pdf");
    const fileDiag = logged.find((entry) => entry.event === "shell.file_routing.open_vault_file_failed");
    assert.ok(fileDiag !== undefined, "openVaultFile failure must log shell.file_routing.open_vault_file_failed");
    assert.equal(fileDiag.fields.extension, ".pdf");
    assert.equal(JSON.stringify(fileDiag.fields).includes("secret-folder"), false, "must not leak private paths");

    const linkRouter = createShellLinkRouter({
        emit: () => {},
        notify: () => {},
        spawnWindowByType: () => null,
        state,
        workspaceStore,
    });
    await linkRouter.openExternalLink("url", "https://example.com/private?api_key=12345");
    assert.equal(
        logged.some((entry) => entry.event === "shell.link_routing.list_handlers_failed"),
        true
    );
    const linkDiag = logged.find((entry) => entry.event === "shell.link_routing.external_launch_failed");
    assert.ok(linkDiag !== undefined);
    assert.equal(String(linkDiag.fields.error).includes("secretpass"), false, "URL userinfo must be redacted");
    assert.equal(JSON.stringify(linkDiag.fields).includes("api_key=12345"), false, "raw URL query must not be logged");

    const lifecycle = createShellVaultLifecycle({
        emitAsync: async () => {},
        getEventController: () => null,
        getPluginManager: () => null,
        getSessionStateController: () => null,
        getSettingsController: () => null,
        getVaultController: () => null,
        notify: () => {},
        state,
    });
    await lifecycle.openVaultPath("/tmp/nonexistent-vault");
    assert.equal(
        logged.some((entry) => entry.event === "shell.vault.open_failed" && entry.level === "error"),
        true,
        "failed openVaultPath must emit shell.vault.open_failed"
    );

    // 3. Rate-limit cap suppresses burst beyond 12 diagnostics/second on a fresh host state.
    const burstState = createInitialShellState(doc);
    let burstCount = 0;
    burstState.transport = /** @type {any} */ ({
        async logEvent() {
            burstCount += 1;
            return { recorded: true };
        },
    });
    for (let index = 0; index < 20; index += 1) {
        logShellDiagnostic(burstState, "warn", "ui", "shell.burst_test", { index }, null);
    }
    assert.equal(burstCount, 12, "logShellDiagnostic must enforce per-second rate limit");

    // 4. Consecutive logEvent failures trigger backoff so broken logging cannot loop.
    const backoffState = createInitialShellState(doc);
    let failingAttempts = 0;
    backoffState.transport = /** @type {any} */ ({
        logEvent() {
            failingAttempts += 1;
            return Promise.reject(new Error("log down"));
        },
    });
    for (let index = 0; index < 3; index += 1) {
        logShellDiagnostic(backoffState, "warn", "ui", "shell.fail_test", { index }, null);
    }
    await flushMicrotasks();
    const dispatchedDuringBackoff = logShellDiagnostic(
        backoffState,
        "warn",
        "ui",
        "shell.fail_test",
        { index: 4 },
        null
    );
    assert.equal(dispatchedDuringBackoff, false, "logShellDiagnostic must suppress calls during failure backoff");
    assert.equal(failingAttempts, 3);
});

test("logShellDiagnosticLazy gates debug/trace with zero RPCs, isolates 64/s trace rate limit, and traces WindowShell focus/DOM focus oscillations cleanly", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const state = createInitialShellState(doc);
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string, message: string | null, tag: string }>} */
    const emitted = [];
    state.transport = /** @type {any} */ ({
        async logEvent(level, tag, event, fields, message) {
            emitted.push({ event, fields, level, message, tag });
            return { recorded: true };
        },
    });

    // 1. Before logging is enabled, debug and trace never invoke buildFields or transport.logEvent.
    let builderCalls = 0;
    assert.equal(shouldEmitShellDiagnostic(state, "trace"), false);
    assert.equal(shouldEmitShellDiagnostic(state, "debug"), false);
    assert.equal(
        logShellDiagnosticLazy(state, "trace", "ui", "shell.window.focus_changed", () => {
            builderCalls += 1;
            return { window_id: "win-1" };
        }),
        false
    );
    assert.equal(
        logShellDiagnosticLazy(state, "debug", "ui", "shell.debug.skip", () => {
            builderCalls += 1;
            return { step: 1 };
        }),
        false
    );
    assert.equal(builderCalls, 0);
    assert.equal(emitted.length, 0);

    // 2. Syncing disabled policy suppresses even info+ with zero RPCs; Info enables Info+ only.
    syncShellLoggingPolicy(state, { enabled: false, level: "trace" });
    assert.equal(state.loggingLevel, "info", "disabling logging policy must reset loggingLevel to info");
    assert.equal(logShellDiagnostic(state, "info", "ui", "shell.disabled.info", {}), false);
    assert.equal(emitted.length, 0);

    syncShellLoggingPolicy(state, { enabled: true, level: "info" });
    assert.equal(logShellDiagnostic(state, "info", "ui", "shell.info.ok", {}), true);
    assert.equal(logShellDiagnostic(state, "debug", "ui", "shell.debug.blocked", {}), false);
    assert.equal(logShellDiagnostic(state, "trace", "ui", "shell.trace.blocked", {}), false);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].event, "shell.info.ok");

    // 3. Debug level allows debug + info+ while still blocking trace with zero builder calls.
    syncShellLoggingPolicy(state, { enabled: true, level: "debug" });
    assert.equal(logShellDiagnostic(state, "debug", "ui", "shell.debug.ok", {}), true);
    assert.equal(
        logShellDiagnosticLazy(state, "trace", "ui", "shell.trace.blocked", () => {
            builderCalls += 1;
            return {};
        }),
        false
    );
    assert.equal(builderCalls, 0);

    // 4. Trace level uses an isolated 64/s bucket with one coalesced rate-limit warning without starving warn/error.
    const traceBurstState = createInitialShellState(doc);
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string }>} */
    const burstEvents = [];
    traceBurstState.transport = /** @type {any} */ ({
        async logEvent(level, _tag, event, fields) {
            burstEvents.push({ event, fields, level });
            return { recorded: true };
        },
    });
    syncShellLoggingPolicy(traceBurstState, { enabled: true, level: "trace" });
    for (let index = 0; index < 80; index += 1) {
        logShellDiagnostic(traceBurstState, "trace", "ui", "shell.trace.burst", { index }, null);
    }
    const traceCount = burstEvents.filter((entry) => entry.event === "shell.trace.burst").length;
    const rateLimitWarnings = burstEvents.filter(
        (entry) => entry.event === "shell.trace.rate_limited" && entry.level === "warn"
    );
    assert.equal(traceCount, 64, "trace diagnostics must allow up to 64/s");
    assert.equal(
        rateLimitWarnings.length,
        1,
        "exceeding trace rate limit must emit one coalesced warning per window"
    );
    assert.equal(
        logShellDiagnostic(traceBurstState, "error", "ui", "shell.error.unstarved", {}),
        true,
        "trace bursts must not starve normal warn/error diagnostics"
    );

    // 5. Mounted Tile App Shell logs WindowShell focus transitions + DOM focus/blur + oscillation streak only at trace.
    const shellDoc = createMockDocumentFromIndexHtml();
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string, tag: string }>} */
    const shellLogs = [];
    const settingsState = {
        app: { window_frame: "custom", window_header_mode: "pinned", window_hover_focus: true },
        global: { theme: "dark" },
        logging: { enabled: false, include_plugins: true, level: "info" },
    };
    const transport = {
        kind: "tauri",
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultPath: "/tmp/private-vault-secret",
                vaultState: "open",
            };
        },
        async getServerStatus() {
            return {
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "unavailable",
                state: "stopped",
            };
        },
        async getSettings() {
            return {
                device: { global: structuredClone(settingsState), plugins: {} },
                devicePath: "/tmp/settings.json",
                effective: { global: structuredClone(settingsState), plugins: {} },
                vaultLocal: { global: {}, plugins: {} },
                vaultLocalPath: null,
                vaultShared: { global: {}, plugins: {} },
                vaultSharedPath: null,
                vaultSharedWarning: null,
            };
        },
        async getVaultSnapshot() {
            return {
                entities: [],
                files: [],
                folders: [],
                stats: { blockCount: 0, brokenLinkCount: 0, documentCount: 0, linkCount: 0, templateCount: 0 },
                vaultPath: "/tmp/private-vault-secret",
            };
        },
        async getWindowState() {
            return { available: false, decorated: true, frameMode: "native", fullscreen: false, maximized: false, platform: "linux" };
        },
        async listFileHandlers() {
            return [];
        },
        async listLinkHandlers() {
            return [];
        },
        async listPlugins() {
            return [
                {
                    id: "app-docs",
                    name: "Documents",
                    origin: "core",
                    permissions: [],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            icon: "file-text",
                            id: "docs",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Private Secret Document Title",
                            windowMode: "multi",
                        },
                    ],
                },
                {
                    id: "app-media",
                    name: "Media",
                    origin: "core",
                    permissions: [],
                    required: false,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-media.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            icon: "video",
                            id: "viewer",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "Private Video Clip.mp4",
                            windowMode: "multi",
                        },
                    ],
                },
            ];
        },
        async listVaults() {
            return { activeVaultId: null, vaults: [] };
        },
        async logEvent(level, tag, event, fields) {
            shellLogs.push({ event, fields, level, tag });
            return { recorded: Boolean(settingsState.logging.enabled) };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    /** @type {any} */
    let shellBus = null;
    const pluginModules = new Map([
        [
            "mock-plugin://app-docs/ui/app-docs.js",
            {
                activate(context) {
                    shellBus = context.shell;
                    const dispose = context.shell.mountWindowSlot("app-docs:docs", ({ container }) => {
                        const input = container.ownerDocument.createElement("button");
                        input.className = "doc-editor-btn";
                        container.replaceChildren(input);
                    });
                    return { dispose };
                },
            },
        ],
        [
            "mock-plugin://app-media/ui/app-media.js",
            {
                activate(context) {
                    const dispose = context.shell.mountWindowSlot("app-media:viewer", ({ container }) => {
                        const video = container.ownerDocument.createElement("video");
                        video.className = "video-viewport-el";
                        container.replaceChildren(video);
                    });
                    return { dispose };
                },
            },
        ],
    ]);

    const app = mountApp({
        documentObject: shellDoc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const docsWindowId = shellBus.spawnWindow("app-docs:docs");
    const mediaWindowId = shellBus.spawnWindow("app-media:viewer");
    assert.equal(typeof docsWindowId, "string");
    assert.equal(typeof mediaWindowId, "string");
    assert.equal(
        shellLogs.filter((entry) => entry.level === "trace").length,
        0,
        "window spawning and focus must emit zero trace logs while logging is disabled"
    );

    // Enable trace capture via logging:changed (matching app-log live settings sync).
    settingsState.logging.enabled = true;
    settingsState.logging.level = "trace";
    shellBus.emit("logging:changed", { enabled: true, includePlugins: true, level: "trace" });

    const docsTile = shellDoc.querySelector(`.tile-window[data-window-id="${docsWindowId}"]`);
    const mediaTile = shellDoc.querySelector(`.tile-window[data-window-id="${mediaWindowId}"]`);
    assert.equal(docsTile !== null, true, "docs WindowShell tile must mount");
    assert.equal(mediaTile !== null, true, "media WindowShell tile must mount");
    const docsBtn = docsTile.querySelector(".doc-editor-btn");
    const mediaVideo = mediaTile.querySelector(".video-viewport-el");
    assert.equal(docsBtn !== null, true, "docs slot button must mount");
    assert.equal(mediaVideo !== null, true, "media slot video element must mount");

    // Trigger rapid ping-pong between docs window and video viewer window.
    docsTile.dispatchEvent({ altKey: false, button: 0, target: docsBtn, type: "pointerdown" });
    mediaTile.dispatchEvent({ altKey: false, button: 0, target: mediaVideo, type: "pointerdown" });
    docsTile.dispatchEvent({ altKey: false, button: 0, target: docsBtn, type: "pointerdown" });
    mediaTile.dispatchEvent({ altKey: false, button: 0, target: mediaVideo, type: "pointerdown" });

    const focusChanges = shellLogs.filter((entry) => entry.event === "shell.window.focus_changed");
    assert.equal(focusChanges.length >= 4, true, "each WindowShell focus switch must emit trace focus_changed");
    assert.equal(focusChanges[0].level, "trace");
    assert.equal(focusChanges[0].fields.window_id, docsWindowId);
    assert.equal(focusChanges[0].fields.plugin_id, "app-docs");
    assert.equal(focusChanges[0].fields.trigger, "pointerdown");
    assert.equal(focusChanges[0].fields.target_tag, "button");
    assert.equal(focusChanges[0].fields.target_class, "doc-editor-btn");
    assert.equal(focusChanges[0].fields.focused_marked, true);

    const mediaFocusEvent = focusChanges[1];
    assert.equal(mediaFocusEvent.fields.window_id, mediaWindowId);
    assert.equal(mediaFocusEvent.fields.previous_window_id, docsWindowId);
    assert.equal(mediaFocusEvent.fields.plugin_id, "app-media");
    assert.equal(mediaFocusEvent.fields.previous_plugin_id, "app-docs");
    assert.equal(mediaFocusEvent.fields.target_tag, "video");
    assert.equal(mediaFocusEvent.fields.target_class, "video-viewport-el");

    const pingPongEvent = focusChanges.at(-1);
    assert.equal(
        Number(pingPongEvent?.fields.oscillation_streak ?? 0) >= 1,
        true,
        "rapid A <-> B focus switching must record oscillation_streak >= 1"
    );
    assert.equal(
        shellLogs.some((entry) => entry.event === "shell.window.dom_focus"),
        true,
        "focusTile / blur_active must emit shell.window.dom_focus trace entries"
    );
    for (const entry of shellLogs) {
        const serialized = JSON.stringify(entry);
        assert.equal(serialized.includes("Private Secret Document Title"), false, "must not leak window title");
        assert.equal(serialized.includes("Private Video Clip"), false, "must not leak media filename");
        assert.equal(serialized.includes("private-vault-secret"), false, "must not leak vault path");
    }

    // Disabling logging immediately stops trace emissions.
    const countBeforeDisable = shellLogs.length;
    settingsState.logging.enabled = false;
    settingsState.logging.level = "info";
    shellBus.emit("logging:changed", { enabled: false, includePlugins: true, level: "info" });
    docsTile.dispatchEvent({ altKey: false, button: 0, target: docsBtn, type: "pointerdown" });
    mediaTile.dispatchEvent({ altKey: false, button: 0, target: mediaVideo, type: "pointerdown" });
    assert.equal(
        shellLogs.length,
        countBeforeDisable,
        "disabling logging must immediately stop all WindowShell focus trace emissions"
    );

    // SVG elements expose SVGAnimatedString on className and oversized class attributes are bounded.
    const svgIconInfo = describeDiagnosticElement({
        className: { animVal: "media-play-icon", baseVal: "media-play-icon icon-sm" },
        tagName: "SVG",
    });
    assert.deepEqual(svgIconInfo, {
        className: "media-play-icon",
        tag: "svg",
        windowId: null,
    });
    const oversizedClassInfo = describeDiagnosticElement({
        className: `${"x".repeat(600)} valid-after-bound`,
        tagName: "BUTTON",
    });
    assert.deepEqual(oversizedClassInfo, {
        className: "",
        tag: "button",
        windowId: null,
    });
});

test("rapid titlebar title change within 100 ms emits error shell.topbar.rapid_title_change with sanitized caller frames and zero title or path leaks", async (t) => {
    const { captureDiagnosticCallerFrames, formatDiagnosticElement } = await import(
        "../../frontend/shell/diagnostics.js"
    );

    // 1. Caller frame sanitizer strips OS paths, URLs, credentials, query strings, and non-JS paths.
    const syntheticStack = [
        "Error",
        "    at captureDiagnosticCallerFrames (file:///home/alice/private-vault/frontend/shell/diagnostics.js:120:15)",
        "    at onRapidTitleChange (tauri://localhost/shell/host.js?token=secret123:345:11)",
        "    at syncActiveWindowFocus@http://user:pass@127.0.0.1:4200/tiling/top_bar.js?v=1:356:9",
        "    at C:\\Users\\alice\\Documents\\stratomicon\\frontend\\shell\\host_observers.js:664:22",
        "    at /var/private/secret-vault/MyDiary.nom:1:1",
        "    at onFocusWindow (tauri://localhost/shell/host.js:475:17)",
        "    at workspace_store.js:504:5",
    ].join("\n");
    const sanitizedFrames = captureDiagnosticCallerFrames(
        ["diagnostics.js", "host.js", "top_bar.js"],
        syntheticStack
    );
    assert.equal(
        sanitizedFrames,
        "host_observers.js:664 <- host.js:475 <- workspace_store.js:504"
    );
    assert.equal(sanitizedFrames.includes("alice"), false);
    assert.equal(sanitizedFrames.includes("secret123"), false);
    assert.equal(sanitizedFrames.includes("user:pass"), false);
    assert.equal(sanitizedFrames.includes("MyDiary"), false);
    assert.equal(sanitizedFrames.includes("/"), false);
    assert.equal(sanitizedFrames.includes("\\"), false);

    assert.equal(
        formatDiagnosticElement({
            className: "video-viewport-el active",
            closest: () => ({ dataset: { windowId: "win-2" } }),
            tagName: "VIDEO",
        }),
        "video.video-viewport-el@win-2"
    );

    // 2. End-to-end mountApp emits [ERROR] [UI] shell.topbar.rapid_title_change at default info level.
    const shellDoc = createMockDocumentFromIndexHtml();
    /** @type {Array<{ event: string, fields: Record<string, unknown>, level: string, message: string | null, tag: string }>} */
    const shellLogs = [];
    const settingsState = {
        app: { window_frame: "custom", window_header_mode: "pinned", window_hover_focus: true },
        global: { theme: "dark" },
        logging: { enabled: true, include_plugins: true, level: "info" },
    };
    const transport = {
        kind: "tauri",
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.98.0",
                health: "ready",
                mode: "local_vault",
                vaultPath: "/home/alice/private-vault-secret",
                vaultState: "open",
            };
        },
        async getServerStatus() {
            return {
                autoStart: false,
                bindAddress: "127.0.0.1:3847",
                listenAddress: null,
                mcpEnabled: true,
                mcpUrl: null,
                mode: "unavailable",
                state: "stopped",
            };
        },
        async getSettings() {
            return {
                device: { global: structuredClone(settingsState), plugins: {} },
                devicePath: "/tmp/settings.json",
                effective: { global: structuredClone(settingsState), plugins: {} },
                vaultLocal: { global: {}, plugins: {} },
                vaultLocalPath: null,
                vaultShared: { global: {}, plugins: {} },
                vaultSharedPath: null,
                vaultSharedWarning: null,
            };
        },
        async getVaultSnapshot() {
            return {
                entities: [],
                files: [],
                folders: [],
                stats: { blockCount: 0, brokenLinkCount: 0, documentCount: 0, linkCount: 0, templateCount: 0 },
                vaultPath: "/home/alice/private-vault-secret",
            };
        },
        async getWindowState() {
            return {
                available: false,
                decorated: true,
                frameMode: "native",
                fullscreen: false,
                maximized: false,
                platform: "linux",
            };
        },
        async listFileHandlers() {
            return [];
        },
        async listLinkHandlers() {
            return [];
        },
        async listPlugins() {
            return [
                {
                    id: "app-docs",
                    name: "Documents",
                    origin: "core",
                    permissions: [],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            icon: "file-text",
                            id: "docs",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Private Secret Document Title",
                            windowMode: "multi",
                        },
                    ],
                },
                {
                    id: "app-media",
                    name: "Media viewer",
                    origin: "core",
                    permissions: [],
                    required: false,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-media.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            icon: "video",
                            id: "viewer",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "Private Video Clip.mp4",
                            windowMode: "multi",
                        },
                    ],
                },
            ];
        },
        async listVaults() {
            return { activeVaultId: null, vaults: [] };
        },
        async logEvent(level, tag, event, fields, message) {
            shellLogs.push({ event, fields, level, message: message ?? null, tag });
            return { recorded: Boolean(settingsState.logging.enabled) };
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
    };
    /** @type {any} */
    let shellBus = null;
    /** @type {any} */
    let mediaWindowShell = null;
    const pluginModules = new Map([
        [
            "mock-plugin://app-docs/ui/app-docs.js",
            {
                activate(context) {
                    shellBus = context.shell;
                    const dispose = context.shell.mountWindowSlot("app-docs:docs", ({ container }) => {
                        const button = container.ownerDocument.createElement("button");
                        button.className = "doc-editor-btn";
                        container.replaceChildren(button);
                    });
                    return { dispose };
                },
            },
        ],
        [
            "mock-plugin://app-media/ui/app-media.js",
            {
                activate(context) {
                    const dispose = context.shell.mountWindowSlot(
                        "app-media:viewer",
                        ({ container, windowShell }) => {
                            mediaWindowShell = windowShell;
                            const video = container.ownerDocument.createElement("video");
                            video.className = "video-viewport-el";
                            container.replaceChildren(video);
                        }
                    );
                    return { dispose };
                },
            },
        ],
    ]);

    const app = mountApp({
        documentObject: shellDoc,
        globalObject: {
            addEventListener() {},
            innerHeight: 860,
            innerWidth: 1344,
            removeEventListener() {},
        },
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });
    t.after(() => app.dispose());
    await app.ready;
    await flushMicrotasks();

    const docsWindowId = shellBus.spawnWindow("app-docs:docs");
    const mediaWindowId = shellBus.spawnWindow("app-media:viewer");
    assert.equal(typeof docsWindowId, "string");
    assert.equal(typeof mediaWindowId, "string");

    const docsTile = shellDoc.querySelector(`.tile-window[data-window-id="${docsWindowId}"]`);
    const mediaTile = shellDoc.querySelector(`.tile-window[data-window-id="${mediaWindowId}"]`);
    assert.equal(docsTile !== null && mediaTile !== null, true);

    shellLogs.length = 0;

    // Rapid focus ping-pong between docs and media within < 100 ms at default info capture level.
    docsTile.dispatchEvent({ altKey: false, button: 0, target: docsTile, type: "pointerdown" });
    mediaTile.dispatchEvent({ altKey: false, button: 0, target: mediaTile, type: "pointerdown" });

    const rapidFocusErrors = shellLogs.filter(
        (entry) => entry.level === "error" && entry.event === "shell.topbar.rapid_title_change"
    );
    assert.equal(
        rapidFocusErrors.length >= 1,
        true,
        "rapid Top Bar title switch within 100 ms must emit error shell.topbar.rapid_title_change at info level"
    );
    const focusError = rapidFocusErrors.at(-1);
    assert.equal(focusError?.tag, "ui");
    assert.equal(focusError?.fields.threshold_ms, 100);
    assert.equal(Number(focusError?.fields.delta_ms) <= 100, true);
    assert.equal(focusError?.fields.window_id, mediaWindowId);
    assert.equal(focusError?.fields.previous_window_id, docsWindowId);
    assert.equal(focusError?.fields.plugin_id, "app-media");
    assert.equal(focusError?.fields.previous_plugin_id, "app-docs");
    assert.equal(focusError?.fields.trigger, "pointerdown");
    assert.equal(focusError?.fields.previous_trigger, "pointerdown");
    assert.equal(focusError?.fields.store_reason, "focus");
    assert.equal(focusError?.fields.render_path, "focus_fast_path");
    assert.equal(focusError?.fields.change_kind, "window_bounceback");
    assert.equal(focusError?.fields.is_title_bounceback, true);
    assert.equal(Object.keys(focusError?.fields ?? {}).length <= 16, true);
    assert.equal(
        typeof focusError?.fields.caller_frames === "string" &&
            focusError.fields.caller_frames.includes(".js:"),
        true,
        "error diagnostic must include sanitized basename.js:line caller_frames"
    );

    // Rapid same-window setTitle mutation on the focused window also emits rapid_title_change.
    shellLogs.length = 0;
    mediaWindowShell.setTitle("Another Private Clip 02.mp4");
    const sameWindowErrors = shellLogs.filter(
        (entry) => entry.level === "error" && entry.event === "shell.topbar.rapid_title_change"
    );
    assert.equal(
        sameWindowErrors.length >= 1,
        true,
        "rapid same-window setTitle update within 100 ms must emit shell.topbar.rapid_title_change"
    );
    assert.equal(sameWindowErrors[0].fields.change_kind, "same_window_title_update");
    assert.equal(sameWindowErrors[0].fields.store_reason, "window-meta");
    assert.equal(sameWindowErrors[0].fields.trigger, "window-meta");

    // Verify zero title, filename, or vault path leakage across all emitted error logs.
    for (const entry of [...rapidFocusErrors, ...sameWindowErrors]) {
        const serialized = JSON.stringify(entry);
        assert.equal(serialized.includes("Private Secret Document Title"), false);
        assert.equal(serialized.includes("Private Video Clip"), false);
        assert.equal(serialized.includes("Another Private Clip"), false);
        assert.equal(serialized.includes("private-vault-secret"), false);
        assert.equal(serialized.includes("/home/alice"), false);
    }

    // Disabling logging immediately silences shell.topbar.rapid_title_change.
    settingsState.logging.enabled = false;
    shellBus.emit("logging:changed", { enabled: false, includePlugins: true, level: "info" });
    shellLogs.length = 0;
    docsTile.dispatchEvent({ altKey: false, button: 0, target: docsTile, type: "pointerdown" });
    mediaTile.dispatchEvent({ altKey: false, button: 0, target: mediaTile, type: "pointerdown" });
    assert.equal(
        shellLogs.length,
        0,
        "disabling logging must immediately stop shell.topbar.rapid_title_change emissions"
    );

    // Rapid hover-pointermove rapid_title_change includes compact pointer_info within 16 fields.
    settingsState.logging.enabled = true;
    shellBus.emit("logging:changed", { enabled: true, includePlugins: true, level: "info" });
    shellDoc.hasFocus = () => true;
    shellDoc.elementFromPoint = () => docsTile;
    shellLogs.length = 0;
    docsTile.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 120,
        clientY: 160,
        isPrimary: true,
        isTrusted: true,
        movementX: 0,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        screenX: 120,
        screenY: 196,
        type: "pointermove",
    });
    await new Promise((resolve) => setTimeout(resolve, 45));
    shellDoc.elementFromPoint = () => mediaTile;
    mediaTile.dispatchEvent({
        bubbles: true,
        buttons: 0,
        clientX: 900,
        clientY: 160,
        isPrimary: true,
        isTrusted: true,
        movementX: 0,
        movementY: 0,
        pointerId: 1,
        pointerType: "mouse",
        screenX: 900,
        screenY: 196,
        type: "pointermove",
    });
    await new Promise((resolve) => setTimeout(resolve, 45));
    const hoverRapidError = shellLogs.find(
        (entry) =>
            entry.level === "error" &&
            entry.event === "shell.topbar.rapid_title_change" &&
            entry.fields.trigger === "hover-pointermove"
    );
    assert.ok(hoverRapidError, "rapid hover-pointermove must emit rapid_title_change error");
    assert.equal(Object.keys(hoverRapidError.fields).length <= 16, true);
    assert.equal(
        typeof hoverRapidError.fields.pointer_info === "string" &&
            hoverRapidError.fields.pointer_info.includes("x=120,160") &&
            hoverRapidError.fields.pointer_info.includes("mv=0,0") &&
            hoverRapidError.fields.pointer_info.includes(`efp=${docsWindowId}`),
        true,
        `hover rapid_title_change must include pointer_info telemetry (got ${String(hoverRapidError.fields.pointer_info)})`
    );
    const hoverDampedWarn = shellLogs.find(
        (entry) =>
            entry.level === "warn" &&
            entry.event === "shell.window.focus_oscillation_damped" &&
            entry.fields.trigger === "hover-pointermove"
    );
    assert.ok(hoverDampedWarn, "rapid hover bounceback must emit focus_oscillation_damped warn");
    assert.equal(
        typeof hoverDampedWarn.fields.pointer_info === "string" &&
            hoverDampedWarn.fields.pointer_info.includes("x=900,160") &&
            hoverDampedWarn.fields.pointer_info.includes("prev=120,160") &&
            hoverDampedWarn.fields.pointer_info.includes("mv=0,0") &&
            hoverDampedWarn.fields.pointer_info.includes(`efp=${mediaWindowId}`),
        true,
        `hover focus_oscillation_damped must include pointer_info telemetry (got ${String(hoverDampedWarn.fields.pointer_info)})`
    );
});
