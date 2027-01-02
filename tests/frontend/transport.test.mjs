// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { subscribeHttpCoreEvents } from "../../frontend/transport/http_sse.js";
import {
    TransportError,
    createHttpTransport,
    createTauriTransport,
    createTransport,
    detectTransportKind,
} from "../../frontend/transport/index.js";
import {
    normalizeEntityMutationResult,
    normalizeNomFile,
} from "../../frontend/transport/norm_nom.js";
import { normalizeIndexStats } from "../../frontend/transport/normalizers.js";
import { subscribeTauriCoreEvents } from "../../frontend/transport/tauri_events.js";
import {
    MAX_IDENTIFIER_BYTES,
    MAX_INLINE_SPANS,
    inlineToDisplayText,
    inlineToPlainText,
    isValidHttpUrl,
    isValidIdentifier,
    isValidInlineLocalPath,
    parseInline,
    resolveLinkDisplayText,
} from "../../plugins/core/app-docs/ui/inline.js";
import {
    WELCOME_ENTITY_ID,
    computeFakeRevision,
    createDefaultActiveSchema,
    makeBlock,
} from "./helpers/app_base_harness.mjs";

const CREATED_ENTITY_ID = "9cReAtEd01";
const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(TEST_DIRECTORY, "..", "..");

function createMockCoreState() {
    let vaultPath = null;
    const folders = new Set(["projects"]);
    const activeSchema = createDefaultActiveSchema();
    const entities = new Map([
        [
            WELCOME_ENTITY_ID,
            {
                backlinks: [],
                file: {
                    deleted: [],
                    entity: {
                        blocks: [
                            makeBlock("text", "tXt1", [
                                { arguments: [{ kind: "quoted", value: "Welcome to **Stratomicon**." }], name: "body" },
                            ]),
                        ],
                        directive: "document",
                        fields: [
                            { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                            { arguments: [{ kind: "quoted", value: "guide" }], name: "tags" },
                        ],
                        id: WELCOME_ENTITY_ID,
                        modified: "2026-12-06T00:00:00Z",
                    },
                    nomVersion: "1.0.0",
                },
                outgoingLinks: [],
                rawNom: `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`,
                relativePath: "Welcome.nom",
                revision: computeFakeRevision(
                    `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`
                ),
                rulesetErrors: [],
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

    function stemFromPath(relativePath) {
        const base = String(relativePath ?? "").split("/").pop() ?? "";
        return base.toLowerCase().endsWith(".nom") ? base.slice(0, -4) : base;
    }

    function buildStats() {
        let blockCount = 0;
        const entityCountsByDirective = {};
        for (const detail of entities.values()) {
            blockCount += detail.file.entity.blocks.length;
            const directive = detail.file.entity.directive;
            entityCountsByDirective[directive] = (entityCountsByDirective[directive] ?? 0) + 1;
        }
        return {
            blockCount,
            brokenLinkCount: 0,
            entityCount: entities.size,
            entityCountsByDirective,
            linkCount: 0,
        };
    }

    function buildSummaries() {
        return [...entities.values()].map((detail) => ({
            blockCount: detail.file.entity.blocks.length,
            directive: detail.file.entity.directive,
            fields: structuredClone(detail.file.entity.fields),
            id: detail.file.entity.id,
            modified: detail.file.entity.modified,
            relativePath: detail.relativePath,
            titlePlain: detail.title,
        }));
    }

    const rawTextFiles = new Map([["notes.txt", "Initial note"]]);
    const invalidNomFiles = new Map();
    const buildBrokenDiagnostic = () => ({
        code: "nom_unexpected_token",
        endColumn: 13,
        endLine: 2,
        endOffset: 24,
        message: "Unexpected token in .nom source (line 2)",
        startColumn: 1,
        startLine: 2,
        startOffset: 12,
    });
    const plugins = [
        {
            description: "Core PDF viewer",
            fileHandlers: [
                {
                    extensions: [".pdf"],
                    mimeTypes: ["application/pdf"],
                    mode: "view",
                    priority: 100,
                },
            ],
            active: true,
            enabled: true,
            id: "pdf",
            name: "PDF viewer",
            origin: "core",
            permissions: ["file:read", "sync:rules", "wasm:execute"],
            required: false,
            riskCategory: "opaque_wasm",
            riskLabel: "High (WASM)",
            riskLevel: "high",
            status: "active",
            sync: {
                memoryAuthority: "disk_first",
                onConflict: "keep_both",
                strategy: "binary_atomic",
                watchExternalChanges: "reload",
            },
            ui: {
                entry: "ui/pdf-viewer.js",
                styles: "ui/pdf-viewer.css",
                tagName: "stratomicon-pdf-viewer",
            },
            version: "0.1.0",
            wasmArtifactAvailable: true,
            wasmCommands: ["inspect_pdf"],
            wasmDeclared: true,
            wasmEnabled: true,
            wasmMode: "optional",
        },
        {
            active: false,
            description: "External WASM plugin",
            enabled: true,
            fileHandlers: [],
            id: "tiertask",
            name: "TierTask",
            origin: "external",
            permissions: ["wasm:execute"],
            required: false,
            riskCategory: "opaque_wasm",
            riskLabel: "High (WASM)",
            riskLevel: "high",
            status: "disabled_by_external_policy",
            sync: null,
            ui: null,
            version: "0.1.0",
            wasmArtifactAvailable: true,
            wasmCommands: ["reconcile"],
            wasmDeclared: true,
            wasmEnabled: false,
            wasmMode: "required",
        },
    ];
    let allowExternalPlugins = false;
    let globalWasmEnabled = true;
    const settingsBuckets = {
        device: {
            global: {
                core: { seed_starter_vault: true },
                global: { theme: "dark" },
                server: {
                    auto_start: false,
                    bind_address: "127.0.0.1:3847",
                    mcp_enabled: true,
                },
            },
            plugins: {},
        },
        vault_local: { global: {}, plugins: {} },
        vault_shared: { global: {}, plugins: {} },
    };
    let serverRunning = false;

    function mergeSettingsTiers() {
        const merged = { global: {}, plugins: {} };
        for (const bucketName of ["device", "vault_shared", "vault_local"]) {
            const tier = settingsBuckets[bucketName];
            for (const [domain, entries] of Object.entries(tier.global)) {
                merged.global[domain] = { ...(merged.global[domain] ?? {}), ...structuredClone(entries) };
            }
            for (const [pluginId, entries] of Object.entries(tier.plugins)) {
                merged.plugins[pluginId] = {
                    ...(merged.plugins[pluginId] ?? {}),
                    ...structuredClone(entries),
                };
            }
        }
        return merged;
    }

    function readScopeEntries(scope, view = "effective") {
        const source = view === "effective" ? mergeSettingsTiers() : settingsBuckets[view];
        if (!source) {
            return {};
        }
        const map = scope.kind === "plugin" ? source.plugins : source.global;
        return structuredClone(map[scope.name] ?? {});
    }

    function buildSettingsSnapshot() {
        return {
            device: structuredClone(settingsBuckets.device),
            devicePath: "/tmp/settings.json",
            effective: mergeSettingsTiers(),
            vaultLocal: structuredClone(settingsBuckets.vault_local),
            vaultLocalPath: "/tmp/vault-local/settings.json",
            vaultShared: structuredClone(settingsBuckets.vault_shared),
            vaultSharedPath: "/tmp/default-vault/.stratomicon/config.nom",
            vaultSharedWarning: null,
        };
    }

    function buildServerStatus() {
        const serverEntries = mergeSettingsTiers().global.server ?? {};
        const bindAddress = serverEntries.bind_address ?? "127.0.0.1:3847";
        return {
            autoStart: Boolean(serverEntries.auto_start),
            bindAddress,
            listenAddress: serverRunning ? bindAddress : null,
            mcpEnabled: Boolean(serverEntries.mcp_enabled),
            mcpUrl: serverRunning ? `http://${bindAddress}/mcp` : null,
            mode: "embedded",
            state: serverRunning ? "running" : "stopped",
        };
    }

    function mutateScopeEntries(scope, bucket, updater) {
        const tier = settingsBuckets[bucket];
        if (!tier) {
            return { error: { code: "config_invalid_value", message: "Invalid settings bucket." } };
        }
        const map = scope.kind === "plugin" ? tier.plugins : tier.global;
        const current = { ...(map[scope.name] ?? {}) };
        updater(current);
        map[scope.name] = current;
        return {
            ok: {
                bucket,
                bucketEntries: structuredClone(current),
                effectiveEntries: readScopeEntries(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            },
        };
    }

    return {
        getSettings() {
            return { ok: buildSettingsSnapshot() };
        },
        getServerStatus() {
            return { ok: buildServerStatus() };
        },
        pluginSettingsGet(request) {
            if (request?.pluginId !== "pdf") {
                return { error: { code: "plugin_permission_denied", message: "Permission denied." } };
            }
            const view = request.view ?? "effective";
            const entries = readScopeEntries(request.scope, view);
            if (typeof request.key === "string" && request.key.length > 0) {
                return { ok: { entries: {}, value: entries[request.key] ?? null, view } };
            }
            return { ok: { entries, value: null, view } };
        },
        pluginSettingsRemove(request) {
            if (request?.pluginId !== "pdf") {
                return { error: { code: "plugin_permission_denied", message: "Permission denied." } };
            }
            return mutateScopeEntries(request.scope, request.bucket, (current) => {
                delete current[request.key];
            });
        },
        pluginSettingsSet(request) {
            if (request?.pluginId !== "pdf") {
                return { error: { code: "plugin_permission_denied", message: "Permission denied." } };
            }
            if (request.scope.kind !== "plugin" || request.scope.name !== request.pluginId) {
                return {
                    error: {
                        code: "config_scope_forbidden",
                        message: "Plugins may only modify their own settings scope.",
                    },
                };
            }
            return mutateScopeEntries(request.scope, request.bucket, (current) => {
                current[request.key] = request.value;
            });
        },
        pluginSettingsSetBatch(request) {
            if (request?.pluginId !== "pdf") {
                return { error: { code: "plugin_permission_denied", message: "Permission denied." } };
            }
            return mutateScopeEntries(request.scope, request.bucket, (current) => {
                for (const entry of request.entries ?? []) {
                    if (entry.remove === true || entry.value === undefined || entry.value === null) {
                        delete current[entry.key];
                    } else {
                        current[entry.key] = entry.value;
                    }
                }
            });
        },
        settingsGet(request) {
            const view = request.view ?? "effective";
            const entries = readScopeEntries(request.scope, view);
            if (typeof request.key === "string" && request.key.length > 0) {
                return { ok: { entries: {}, value: entries[request.key] ?? null, view } };
            }
            return { ok: { entries, value: null, view } };
        },
        settingsRemove(request) {
            return mutateScopeEntries(request.scope, request.bucket, (current) => {
                delete current[request.key];
            });
        },
        settingsResetScope(request) {
            return mutateScopeEntries(request.scope, request.bucket, (current) => {
                for (const existingKey of Object.keys(current)) {
                    delete current[existingKey];
                }
            });
        },
        settingsSet(request) {
            return mutateScopeEntries(request.scope, request.bucket, (current) => {
                current[request.key] = request.value;
            });
        },
        settingsSetBatch(request) {
            return mutateScopeEntries(request.scope, request.bucket, (current) => {
                for (const entry of request.entries ?? []) {
                    if (entry.remove === true || entry.value === undefined || entry.value === null) {
                        delete current[entry.key];
                    } else {
                        current[entry.key] = entry.value;
                    }
                }
            });
        },
        startServer() {
            serverRunning = true;
            return { ok: buildServerStatus() };
        },
        stopServer() {
            serverRunning = false;
            return { ok: buildServerStatus() };
        },
        createEntity(request) {
            const relativePath =
                request.relativePath ?? `${(request.title || "Untitled").trim()}.nom`;
            const title = stemFromPath(relativePath);
            const directive = request.directive ?? "document";
            const created = {
                backlinks: [],
                file: {
                    deleted: [],
                    entity: {
                        blocks: structuredClone(request.blocks ?? []),
                        directive,
                        fields: structuredClone(request.fields ?? []),
                        id: CREATED_ENTITY_ID,
                        modified: "2026-12-06T00:00:00Z",
                    },
                    nomVersion: "1.0.0",
                },
                outgoingLinks: [],
                rawNom: `NOM 1.0.0\n\n${directive} ${CREATED_ENTITY_ID} {\n}\n`,
                relativePath,
                revision: computeFakeRevision(`NOM 1.0.0\n\n${directive} ${CREATED_ENTITY_ID} {\n}\n`),
                rulesetErrors: [],
                title,
                validation: {
                    diagnostics: [],
                    entityStatus: { kind: "matched", ruleId: "dOc1", rulesetId: "dOcRulE001" },
                    hasErrors: false,
                    isConformant: true,
                    truncated: false,
                },
            };
            entities.set(created.file.entity.id, created);
            return { ok: { ...created, stats: buildStats() } };
        },
        createFolder(relativePath) {
            if (typeof relativePath !== "string" || relativePath.trim().length === 0 || relativePath.includes("..")) {
                return {
                    error: {
                        code: "invalid_relative_folder_path",
                        message: "Folder path must be a safe relative vault path.",
                    },
                };
            }
            const normalized = relativePath.trim().replace(/^\/+|\/+$/g, "");
            if (folders.has(normalized)) {
                return {
                    error: {
                        code: "target_path_exists",
                        message: "Target file path already exists in the vault.",
                    },
                };
            }
            let prefix = "";
            for (const segment of normalized.split("/")) {
                prefix = prefix.length === 0 ? segment : `${prefix}/${segment}`;
                folders.add(prefix);
            }
            return { ok: [...folders].sort() };
        },
        deleteEntity(entityId) {
            if (!entities.has(entityId)) {
                return {
                    error: { code: "entity_not_found", message: "Entity was not found." },
                };
            }
            entities.delete(entityId);
            return { ok: buildStats() };
        },
        getActiveSchema() {
            return { ok: structuredClone(activeSchema) };
        },
        getEntity(entityId) {
            const detail = entities.get(entityId);
            if (!detail) {
                return {
                    error: { code: "entity_not_found", message: "Entity was not found." },
                };
            }
            return { ok: { ...detail, stats: buildStats() } };
        },
        getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                health: "ready",
                mode: "local_vault",
                vaultPath,
            };
        },
        getSyncRulesFor(relativePath) {
            if (relativePath.endsWith(".pdf")) {
                return {
                    ok: {
                        pluginId: "pdf",
                        rules: {
                            memoryAuthority: "disk_first",
                            onConflict: "keep_both",
                            strategy: "binary_atomic",
                            watchExternalChanges: "reload",
                        },
                    },
                };
            }
            return {
                ok: {
                    pluginId: null,
                    rules: {
                        memoryAuthority: "memory_first",
                        onConflict: "keep_both",
                        strategy: "text_line_merge",
                        watchExternalChanges: "prompt",
                    },
                },
            };
        },
        invokePluginCommand(pluginId, command, payload) {
            if (pluginId === "pdf" && command === "inspect_pdf") {
                return {
                    ok: {
                        byteLength: 64,
                        estimatedPageCount: 2,
                        hasEofMarker: true,
                        hasTrailer: true,
                        isValidPdf: true,
                        pdfVersion: "1.7",
                        source: payload?.relativePath ?? null,
                    },
                };
            }
            return {
                error: { code: "invalid_plugin_command", message: "Plugin command not found." },
            };
        },
        listEntities(filter) {
            const query = filter?.searchQuery?.trim().toLowerCase() ?? "";
            const all = buildSummaries();
            if (!query) {
                return { ok: all };
            }
            return {
                ok: all.filter((entry) => entry.titlePlain.toLowerCase().includes(query)),
            };
        },
        listFolders() {
            return { ok: [...folders].sort() };
        },
        listPlugins() {
            return { ok: plugins.map((entry) => ({ ...entry })) };
        },
        listVaultFiles() {
            return {
                ok: [
                    {
                        entityDirective: "document",
                        entityId: WELCOME_ENTITY_ID,
                        fileName: "Welcome.nom",
                        isNom: true,
                        relativePath: "Welcome.nom",
                        sizeBytes: 72,
                    },
                    {
                        entityDirective: null,
                        entityId: null,
                        fileName: "notes.txt",
                        isNom: false,
                        relativePath: "notes.txt",
                        sizeBytes: rawTextFiles.get("notes.txt").length,
                    },
                ],
            };
        },
        moveEntity(entityId, newRelativePath) {
            const detail = entities.get(entityId);
            if (!detail) {
                return {
                    error: { code: "entity_not_found", message: "Entity was not found." },
                };
            }
            if (newRelativePath.includes("..")) {
                return {
                    error: {
                        code: "invalid_relative_nom_path",
                        message: "Relative path must be a safe vault path ending in .nom.",
                    },
                };
            }
            detail.relativePath = newRelativePath;
            detail.title = stemFromPath(newRelativePath);
            return { ok: { ...detail, stats: buildStats() } };
        },
        openFileExternally(relativePath) {
            if (!relativePath || relativePath.includes("..")) {
                return {
                    error: {
                        code: "invalid_relative_vault_path",
                        message: "File path must be a safe relative vault path.",
                    },
                };
            }
            return { ok: null };
        },
        openVault(rawPath) {
            if (typeof rawPath === "string" && rawPath.includes("..")) {
                return {
                    error: {
                        code: "invalid_vault_path_segment",
                        message: "Vault path contains an invalid segment.",
                    },
                };
            }
            vaultPath =
                typeof rawPath === "string" && rawPath.trim().length > 0
                    ? rawPath.trim().replace(/\/+$/, "")
                    : "/tmp/default-vault";
            return {
                ok: {
                    entities: buildSummaries(),
                    files: [],
                    folders: [...folders].sort(),
                    stats: buildStats(),
                    vaultPath,
                },
            };
        },
        openVaultFile(relativePath) {
            if (invalidNomFiles.has(relativePath)) {
                const rawNom = invalidNomFiles.get(relativePath);
                return {
                    ok: {
                        diagnostic: buildBrokenDiagnostic(),
                        fileName: relativePath.split("/").pop(),
                        kind: "invalid_nom",
                        rawNom,
                        relativePath,
                        revision: computeFakeRevision(rawNom),
                        sizeBytes: rawNom.length,
                        title: stemFromPath(relativePath),
                    },
                };
            }
            if (relativePath === "notes.txt") {
                const content = rawTextFiles.get("notes.txt");
                return {
                    ok: {
                        content,
                        fileName: "notes.txt",
                        kind: "raw_text",
                        relativePath: "notes.txt",
                        revision: computeFakeRevision(content),
                        sizeBytes: content.length,
                        syncRules: {
                            pluginId: null,
                            rules: {
                                memoryAuthority: "disk_first",
                                onConflict: "keep_both",
                                strategy: "binary_atomic",
                                watchExternalChanges: "reload",
                            },
                        },
                    },
                };
            }
            if (relativePath === "docs/manual.pdf") {
                return {
                    ok: {
                        fileName: "manual.pdf",
                        handler: plugins[0].fileHandlers[0],
                        hasWasm: true,
                        kind: "plugin_handled",
                        pluginId: "pdf",
                        relativePath: "docs/manual.pdf",
                        sizeBytes: 64,
                        syncRules: { pluginId: "pdf", rules: plugins[0].sync },
                        uiEntry: "ui/pdf-viewer.js",
                        uiStyles: "ui/pdf-viewer.css",
                        uiTagName: "stratomicon-pdf-viewer",
                        wasmEnabled: globalWasmEnabled,
                    },
                };
            }
            return {
                ok: {
                    detectedType: "Binary file (.bin)",
                    fileName: "blob.bin",
                    kind: "binary_unsupported",
                    relativePath,
                    sizeBytes: 12,
                    syncRules: {
                        pluginId: null,
                        rules: {
                            memoryAuthority: "disk_first",
                            onConflict: "keep_both",
                            strategy: "binary_atomic",
                            watchExternalChanges: "reload",
                        },
                    },
                },
            };
        },
        readVaultFileBase64(relativePath) {
            return {
                ok: {
                    bytesBase64: "JVBERi0xLjc=",
                    fileName: relativePath.split("/").pop(),
                    mimeType: "application/pdf",
                    relativePath,
                    revision: computeFakeRevision("JVBERi0xLjc="),
                    sizeBytes: 8,
                },
            };
        },
        rebuildIndex() {
            return { ok: buildStats() };
        },
        saveEntity(file, _expectedRevision) {
            const existing = entities.get(file.entity.id);
            if (!existing) {
                return {
                    error: { code: "entity_not_found", message: "Entity was not found." },
                };
            }
            existing.file = file;
            existing.revision = computeFakeRevision(JSON.stringify(file));
            return { ok: { ...existing, stats: buildStats() } };
        },
        saveRawNom(entityId, rawSource, _expectedRevision) {
            const existing = entities.get(entityId);
            if (!existing) {
                return {
                    error: { code: "entity_not_found", message: "Entity was not found." },
                };
            }
            existing.rawNom = rawSource;
            existing.revision = computeFakeRevision(rawSource);
            return { ok: { ...existing, stats: buildStats() } };
        },
        saveRawNomFile(relativePath, rawSource, _expectedRevision) {
            if (rawSource.includes("BROKEN_SYNTAX")) {
                invalidNomFiles.set(relativePath, rawSource);
                return {
                    ok: {
                        diagnostic: buildBrokenDiagnostic(),
                        rawNom: rawSource,
                        relativePath,
                        revision: computeFakeRevision(rawSource),
                        stats: buildStats(),
                        status: "invalid",
                        title: stemFromPath(relativePath),
                    },
                };
            }
            invalidNomFiles.delete(relativePath);
            const existing =
                [...entities.values()].find((entry) => entry.relativePath === relativePath) ??
                entities.get(WELCOME_ENTITY_ID);
            existing.rawNom = rawSource;
            existing.revision = computeFakeRevision(rawSource);
            return {
                ok: {
                    detail: { ...existing, stats: buildStats() },
                    status: "valid",
                },
            };
        },
        validateRawNom(rawSource) {
            if (rawSource.includes("BROKEN_SYNTAX")) {
                return {
                    ok: {
                        diagnostic: buildBrokenDiagnostic(),
                        rulesetErrors: [],
                        valid: false,
                        validation: null,
                    },
                };
            }
            return {
                ok: {
                    diagnostic: null,
                    rulesetErrors: [],
                    valid: true,
                    validation: {
                        diagnostics: [],
                        entityStatus: { kind: "matched", ruleId: "dOc1", rulesetId: "dOcRulE001" },
                        hasErrors: false,
                        isConformant: true,
                        truncated: false,
                    },
                },
            };
        },
        saveRawTextFile(relativePath, content, _expectedRevision) {
            rawTextFiles.set(relativePath, content);
            return {
                ok: {
                    content,
                    fileName: relativePath.split("/").pop(),
                    relativePath,
                    revision: computeFakeRevision(content),
                    sizeBytes: content.length,
                    syncRules: {
                        pluginId: null,
                        rules: {
                            memoryAuthority: "disk_first",
                            onConflict: "keep_both",
                            strategy: "binary_atomic",
                            watchExternalChanges: "reload",
                        },
                    },
                },
            };
        },
        setAllowExternalPlugins(allowed) {
            allowExternalPlugins = Boolean(allowed);
            plugins[1].status = allowExternalPlugins
                ? "pending_wasm_approval"
                : "disabled_by_external_policy";
            plugins[1].active = false;
            return { ok: plugins.map((entry) => ({ ...entry })) };
        },
        setGlobalWasmEnabled(enabled) {
            globalWasmEnabled = Boolean(enabled);
            plugins[0].wasmEnabled = globalWasmEnabled && plugins[0].enabled;
            plugins[0].status = !plugins[0].enabled
                ? "disabled"
                : globalWasmEnabled
                  ? "active"
                  : "active_without_wasm";
            plugins[0].active = plugins[0].enabled;
            return { ok: plugins.map((entry) => ({ ...entry })) };
        },
        setPluginEnabled(pluginId, enabled) {
            const target = plugins.find((entry) => entry.id === pluginId);
            if (!target) {
                return { error: { code: "plugin_not_found", message: "Plugin was not found." } };
            }
            if (target.required && !enabled) {
                return {
                    error: {
                        code: "required_plugin_cannot_be_disabled",
                        message: "Required plugin cannot be disabled.",
                    },
                };
            }
            target.enabled = Boolean(enabled);
            target.active = target.enabled && (target.origin === "core" || allowExternalPlugins);
            target.wasmEnabled = target.active && globalWasmEnabled;
            target.status = !target.enabled
                ? "disabled"
                : target.wasmEnabled
                  ? "active"
                  : "active_without_wasm";
            return { ok: { ...target } };
        },
        setPluginWasmApproval(pluginId, approved) {
            const target = plugins.find((entry) => entry.id === pluginId);
            if (!target) {
                return { error: { code: "plugin_not_found", message: "Plugin was not found." } };
            }
            target.wasmEnabled = Boolean(approved) && globalWasmEnabled && allowExternalPlugins;
            target.active = target.wasmEnabled;
            target.status = !allowExternalPlugins
                ? "disabled_by_external_policy"
                : approved
                  ? "active"
                  : "pending_wasm_approval";
            return { ok: { ...target } };
        },
        setVaultPath(rawPath) {
            if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
                return {
                    error: { code: "empty_vault_path", message: "Vault path must not be empty." },
                };
            }
            if (rawPath.includes("..")) {
                return {
                    error: {
                        code: "invalid_vault_path_segment",
                        message: "Vault path contains an invalid segment.",
                    },
                };
            }
            vaultPath = rawPath.trim().replace(/\/+$/, "");
            return { ok: this.getRuntimeStatus() };
        },
    };
}

function readJsonBody(request) {
    return new Promise((resolve) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
            body += chunk;
        });
        request.on("end", () => {
            resolve(JSON.parse(body || "{}"));
        });
    });
}

function writeOutcome(response, outcome) {
    if (outcome.error) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify(outcome.error));
        return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(outcome.ok));
}

async function startLoopbackBackend() {
    const state = createMockCoreState();
    const server = http.createServer(async (request, response) => {
        if (request.method === "GET" && request.url === "/api/settings") {
            writeOutcome(response, state.getSettings());
            return;
        }
        if (request.method === "POST" && request.url === "/api/settings/get") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.settingsGet(payload));
            return;
        }
        if (request.method === "POST" && request.url === "/api/settings/set") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.settingsSet(payload));
            return;
        }
        if (request.method === "POST" && request.url === "/api/settings/set-batch") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.settingsSetBatch(payload));
            return;
        }
        if (request.method === "POST" && request.url === "/api/settings/remove") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.settingsRemove(payload));
            return;
        }
        if (request.method === "POST" && request.url === "/api/settings/reset-scope") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.settingsResetScope(payload));
            return;
        }
        if (request.method === "GET" && request.url === "/api/server/status") {
            writeOutcome(response, state.getServerStatus());
            return;
        }
        if (request.method === "POST" && request.url === "/api/server/start") {
            writeOutcome(response, state.startServer());
            return;
        }
        if (request.method === "POST" && request.url === "/api/server/stop") {
            writeOutcome(response, state.stopServer());
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/settings/get") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.pluginSettingsGet(payload));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/settings/set") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.pluginSettingsSet(payload));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/settings/set-batch") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.pluginSettingsSetBatch(payload));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/settings/remove") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.pluginSettingsRemove(payload));
            return;
        }
        if (request.method === "GET" && request.url === "/api/runtime/status") {
            writeOutcome(response, { ok: state.getRuntimeStatus() });
            return;
        }
        if (request.method === "POST" && request.url === "/api/runtime/vault-path") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.setVaultPath(payload.rawPath));
            return;
        }
        if (request.method === "POST" && request.url === "/api/vault/open") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.openVault(payload.rawPath));
            return;
        }
        if (request.method === "GET" && request.url === "/api/schema") {
            writeOutcome(response, state.getActiveSchema());
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/list") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.listEntities(payload.filter));
            return;
        }
        if (request.method === "GET" && request.url?.startsWith("/api/entities/")) {
            const entityId = decodeURIComponent(request.url.slice("/api/entities/".length));
            writeOutcome(response, state.getEntity(entityId));
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/create") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.createEntity(payload.request));
            return;
        }
        if (request.method === "POST" && request.url === "/api/folders/create") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.createFolder(payload.relativePath));
            return;
        }
        if (request.method === "GET" && request.url === "/api/folders") {
            writeOutcome(response, state.listFolders());
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/save") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.saveEntity(payload.file));
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/save-raw") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.saveRawNom(payload.entityId, payload.rawSource));
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/save-raw-file") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.saveRawNomFile(payload.relativePath, payload.rawSource));
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/validate-raw") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.validateRawNom(payload.rawSource, payload.relativePath));
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/move") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.moveEntity(payload.entityId, payload.newRelativePath));
            return;
        }
        if (request.method === "POST" && request.url === "/api/entities/delete") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.deleteEntity(payload.entityId));
            return;
        }
        if (request.method === "POST" && request.url === "/api/index/rebuild") {
            writeOutcome(response, state.rebuildIndex());
            return;
        }
        if (request.method === "GET" && request.url === "/api/plugins") {
            writeOutcome(response, state.listPlugins());
            return;
        }
        if (request.method === "GET" && request.url === "/api/files") {
            writeOutcome(response, state.listVaultFiles());
            return;
        }
        if (request.method === "POST" && request.url === "/api/files/open") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.openVaultFile(payload.relativePath));
            return;
        }
        if (request.method === "POST" && request.url === "/api/files/save-raw-text") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.saveRawTextFile(payload.relativePath, payload.content));
            return;
        }
        if (request.method === "POST" && request.url === "/api/files/open-externally") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.openFileExternally(payload.relativePath));
            return;
        }
        if (request.method === "POST" && request.url === "/api/files/read-base64") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.readVaultFileBase64(payload.relativePath));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/sync-rules") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.getSyncRulesFor(payload.relativePath));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/invoke") {
            const payload = await readJsonBody(request);
            writeOutcome(
                response,
                state.invokePluginCommand(payload.pluginId, payload.command, payload.payload)
            );
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/enabled") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.setPluginEnabled(payload.pluginId, payload.enabled));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/external-allowed") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.setAllowExternalPlugins(payload.allowed));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/wasm-approval") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.setPluginWasmApproval(payload.pluginId, payload.approved));
            return;
        }
        if (request.method === "POST" && request.url === "/api/plugins/wasm-enabled") {
            const payload = await readJsonBody(request);
            writeOutcome(response, state.setGlobalWasmEnabled(payload.enabled));
            return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "not_found", message: "Route not found." }));
    });

    await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        async close() {
            await new Promise((resolve) => {
                server.close(resolve);
                server.closeAllConnections?.();
            });
        },
    };
}

function createMockTauriGlobal() {
    const state = createMockCoreState();
    return {
        core: {
            async invoke(command, payload) {
                const handlers = {
                    create_entity: () => state.createEntity(payload?.request),
                    create_folder: () => state.createFolder(payload?.relativePath),
                    delete_entity: () => state.deleteEntity(payload?.entityId),
                    get_active_schema: () => state.getActiveSchema(),
                    get_entity: () => state.getEntity(payload?.entityId),
                    get_runtime_status: () => ({ ok: state.getRuntimeStatus() }),
                    get_server_status: () => state.getServerStatus(),
                    get_settings: () => state.getSettings(),
                    get_sync_rules_for: () => state.getSyncRulesFor(payload?.relativePath),
                    invoke_plugin_command: () =>
                        state.invokePluginCommand(
                            payload?.pluginId,
                            payload?.command,
                            payload?.payload
                        ),
                    list_entities: () => state.listEntities(payload?.filter),
                    list_folders: () => state.listFolders(),
                    list_plugins: () => state.listPlugins(),
                    list_vault_files: () => state.listVaultFiles(),
                    move_entity: () =>
                        state.moveEntity(payload?.entityId, payload?.newRelativePath),
                    open_file_externally: () => state.openFileExternally(payload?.relativePath),
                    open_vault: () => state.openVault(payload?.rawPath),
                    open_vault_file: () => state.openVaultFile(payload?.relativePath),
                    plugin_settings_get: () => state.pluginSettingsGet(payload?.request),
                    plugin_settings_remove: () => state.pluginSettingsRemove(payload?.request),
                    plugin_settings_set: () => state.pluginSettingsSet(payload?.request),
                    plugin_settings_set_batch: () => state.pluginSettingsSetBatch(payload?.request),
                    read_vault_file_base64: () => state.readVaultFileBase64(payload?.relativePath),
                    rebuild_index: () => state.rebuildIndex(),
                    save_entity: () => state.saveEntity(payload?.file),
                    save_raw_nom: () => state.saveRawNom(payload?.entityId, payload?.rawSource),
                    save_raw_nom_file: () =>
                        state.saveRawNomFile(payload?.relativePath, payload?.rawSource),
                    save_raw_text_file: () =>
                        state.saveRawTextFile(payload?.relativePath, payload?.content),
                    set_allow_external_plugins: () =>
                        state.setAllowExternalPlugins(payload?.allowed),
                    set_global_wasm_enabled: () => state.setGlobalWasmEnabled(payload?.enabled),
                    set_plugin_enabled: () =>
                        state.setPluginEnabled(payload?.pluginId, payload?.enabled),
                    set_plugin_wasm_approval: () =>
                        state.setPluginWasmApproval(payload?.pluginId, payload?.approved),
                    set_vault_path: () => state.setVaultPath(payload?.rawPath),
                    settings_get: () => state.settingsGet(payload?.request),
                    settings_remove: () => state.settingsRemove(payload?.request),
                    settings_reset_scope: () => state.settingsResetScope(payload?.request),
                    settings_set: () => state.settingsSet(payload?.request),
                    settings_set_batch: () => state.settingsSetBatch(payload?.request),
                    start_server: () => state.startServer(),
                    stop_server: () => state.stopServer(),
                    validate_raw_nom: () =>
                        state.validateRawNom(payload?.rawSource, payload?.relativePath),
                };
                const handler = handlers[command];
                if (!handler) {
                    throw { code: "unknown_command", message: "Unknown command." };
                }
                const outcome = handler();
                if (outcome.error) {
                    throw outcome.error;
                }
                return outcome.ok;
            },
        },
    };
}

test("transport parity: Tauri IPC and HTTP adapters behave identically across all vault commands", async () => {
    const backend = await startLoopbackBackend();
    try {
        const tauri = createTauriTransport(createMockTauriGlobal());
        const httpAdapter = createHttpTransport({ baseUrl: backend.baseUrl, timeoutMs: 2000 });

        assert.deepEqual(await tauri.getRuntimeStatus(), await httpAdapter.getRuntimeStatus());
        assert.deepEqual(
            await tauri.openVault("/home/stefan/vault/", true),
            await httpAdapter.openVault("/home/stefan/vault/", true)
        );
        assert.deepEqual(await tauri.getActiveSchema(), await httpAdapter.getActiveSchema());
        assert.deepEqual(
            await tauri.listEntities({ searchQuery: "welcome" }),
            await httpAdapter.listEntities({ searchQuery: "welcome" })
        );
        assert.deepEqual(
            await tauri.getEntity(WELCOME_ENTITY_ID),
            await httpAdapter.getEntity(WELCOME_ENTITY_ID)
        );

        const createRequest = {
            blocks: [],
            directive: "document",
            fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
            relativePath: null,
            title: "Parity note",
        };
        const createdTauri = await tauri.createEntity(createRequest);
        const createdHttp = await httpAdapter.createEntity(createRequest);
        assert.deepEqual(createdTauri, createdHttp);
        assert.deepEqual(
            await tauri.createFolder("inbox/daily"),
            await httpAdapter.createFolder("inbox/daily")
        );
        assert.deepEqual(await tauri.listFolders(), await httpAdapter.listFolders());
        await assert.rejects(
            () => tauri.createFolder("../escape"),
            (error) =>
                error instanceof TransportError &&
                error.code === "invalid_relative_folder_path" &&
                error.transportKind === "tauri"
        );
        await assert.rejects(
            () => httpAdapter.createFolder("../escape"),
            (error) =>
                error instanceof TransportError &&
                error.code === "invalid_relative_folder_path" &&
                error.transportKind === "http"
        );

        const editedFile = {
            deleted: [],
            entity: {
                blocks: [
                    makeBlock("text", "tXt1", [
                        { arguments: [{ kind: "quoted", value: "Edited" }], name: "body" },
                    ]),
                ],
                directive: "document",
                fields: [
                    { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                    { arguments: [{ kind: "quoted", value: "demo" }], name: "tags" },
                ],
                id: CREATED_ENTITY_ID,
                modified: "2026-12-06T00:00:00Z",
            },
            nomVersion: "1.0.0",
        };
        const savedTauri = await tauri.saveEntity(editedFile, createdTauri.revision);
        const savedHttp = await httpAdapter.saveEntity(editedFile, createdHttp.revision);
        assert.deepEqual(savedTauri, savedHttp);
        const movedTauri = await tauri.moveEntity(
            CREATED_ENTITY_ID,
            "archive/Parity Renamed.nom",
            savedTauri.revision
        );
        const movedHttp = await httpAdapter.moveEntity(
            CREATED_ENTITY_ID,
            "archive/Parity Renamed.nom",
            savedHttp.revision
        );
        assert.deepEqual(movedTauri, movedHttp);
        assert.equal(movedTauri.title, "Parity Renamed");
        assert.deepEqual(
            await tauri.saveRawNom(
                CREATED_ENTITY_ID,
                `NOM 1.0.0\n\ndocument ${CREATED_ENTITY_ID} {}\n`,
                movedTauri.revision
            ),
            await httpAdapter.saveRawNom(
                CREATED_ENTITY_ID,
                `NOM 1.0.0\n\ndocument ${CREATED_ENTITY_ID} {}\n`,
                movedHttp.revision
            )
        );
        const welcomeDetail = await tauri.getEntity(WELCOME_ENTITY_ID);
        const brokenSource = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\nBROKEN_SYNTAX\n}\n`;
        assert.deepEqual(
            await tauri.validateRawNom(brokenSource, "Welcome.nom"),
            await httpAdapter.validateRawNom(brokenSource, "Welcome.nom")
        );
        const savedInvalidTauri = await tauri.saveRawNomFile(
            "Welcome.nom",
            brokenSource,
            welcomeDetail.revision
        );
        const savedInvalidHttp = await httpAdapter.saveRawNomFile(
            "Welcome.nom",
            brokenSource,
            welcomeDetail.revision
        );
        assert.deepEqual(savedInvalidTauri, savedInvalidHttp);
        assert.equal(savedInvalidTauri.status, "invalid");
        assert.equal(savedInvalidTauri.diagnostic.startLine, 2);
        const reopenedInvalidTauri = await tauri.openVaultFile("Welcome.nom");
        const reopenedInvalidHttp = await httpAdapter.openVaultFile("Welcome.nom");
        assert.deepEqual(reopenedInvalidTauri, reopenedInvalidHttp);
        assert.equal(reopenedInvalidTauri.kind, "invalid_nom");
        const validSource = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`;
        const savedValidTauri = await tauri.saveRawNomFile(
            "Welcome.nom",
            validSource,
            savedInvalidTauri.revision
        );
        const savedValidHttp = await httpAdapter.saveRawNomFile(
            "Welcome.nom",
            validSource,
            savedInvalidHttp.revision
        );
        assert.deepEqual(savedValidTauri, savedValidHttp);
        assert.equal(savedValidTauri.status, "valid");
        assert.deepEqual(
            await tauri.validateRawNom(validSource, "Welcome.nom"),
            await httpAdapter.validateRawNom(validSource, "Welcome.nom")
        );
        assert.deepEqual(await tauri.rebuildIndex(), await httpAdapter.rebuildIndex());
        assert.deepEqual(
            await tauri.deleteEntity(CREATED_ENTITY_ID),
            await httpAdapter.deleteEntity(CREATED_ENTITY_ID)
        );

        // Plugin, file classification, raw text, binary, sync rules, and transport.call parity
        assert.deepEqual(await tauri.listVaultFiles(), await httpAdapter.listVaultFiles());
        assert.deepEqual(await tauri.listPlugins(), await httpAdapter.listPlugins());
        const openedNotesTauri = await tauri.openVaultFile("notes.txt");
        const openedNotesHttp = await httpAdapter.openVaultFile("notes.txt");
        assert.deepEqual(openedNotesTauri, openedNotesHttp);
        assert.deepEqual(
            await tauri.saveRawTextFile("notes.txt", "Updated parity text", openedNotesTauri.revision),
            await httpAdapter.saveRawTextFile("notes.txt", "Updated parity text", openedNotesHttp.revision)
        );
        assert.deepEqual(
            await tauri.openVaultFile("docs/manual.pdf"),
            await httpAdapter.openVaultFile("docs/manual.pdf")
        );
        assert.deepEqual(
            await tauri.openVaultFile("blob.bin"),
            await httpAdapter.openVaultFile("blob.bin")
        );
        assert.deepEqual(
            await tauri.call("invoke_plugin_command", {
                command: "inspect_pdf",
                payload: { relativePath: "docs/manual.pdf" },
                pluginId: "pdf",
            }),
            await httpAdapter.call("invoke_plugin_command", {
                command: "inspect_pdf",
                payload: { relativePath: "docs/manual.pdf" },
                pluginId: "pdf",
            })
        );
        assert.deepEqual(
            await tauri.getSyncRulesFor("docs/manual.pdf"),
            await httpAdapter.getSyncRulesFor("docs/manual.pdf")
        );
        assert.deepEqual(
            await tauri.call("open_file_externally", { relativePath: "blob.bin" }),
            await httpAdapter.call("open_file_externally", { relativePath: "blob.bin" })
        );
        assert.deepEqual(
            await tauri.setAllowExternalPlugins(true),
            await httpAdapter.setAllowExternalPlugins(true)
        );
        assert.deepEqual(
            await tauri.setPluginEnabled("pdf", false),
            await httpAdapter.setPluginEnabled("pdf", false)
        );
        assert.deepEqual(
            await tauri.setPluginEnabled("pdf", true),
            await httpAdapter.setPluginEnabled("pdf", true)
        );
        assert.deepEqual(
            await tauri.setPluginWasmApproval("tiertask", true),
            await httpAdapter.setPluginWasmApproval("tiertask", true)
        );
        assert.deepEqual(
            await tauri.setGlobalWasmEnabled(false),
            await httpAdapter.setGlobalWasmEnabled(false)
        );
        await assert.rejects(
            () => tauri.call("set_allow_external_plugins", { allowed: true }),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
        await assert.rejects(
            () => httpAdapter.call("set_plugin_enabled", { enabled: false, pluginId: "pdf" }),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );

        // Unified Settings Store, plugin-mediated settings, and embedded server lifecycle parity
        assert.deepEqual(await tauri.getSettings(), await httpAdapter.getSettings());
        assert.deepEqual(
            await tauri.settingsSet({
                bucket: "device",
                key: "auto_start",
                scope: { kind: "global", name: "server" },
                value: true,
            }),
            await httpAdapter.settingsSet({
                bucket: "device",
                key: "auto_start",
                scope: { kind: "global", name: "server" },
                value: true,
            })
        );
        assert.deepEqual(
            await tauri.settingsGet({
                key: "auto_start",
                scope: { kind: "global", name: "server" },
            }),
            await httpAdapter.settingsGet({
                key: "auto_start",
                scope: { kind: "global", name: "server" },
            })
        );
        assert.deepEqual(
            await tauri.settingsSetBatch({
                bucket: "device",
                entries: [
                    { key: "version", value: 1 },
                    { key: "profiles", value: {} },
                ],
                scope: { kind: "global", name: "context-menus" },
            }),
            await httpAdapter.settingsSetBatch({
                bucket: "device",
                entries: [
                    { key: "version", value: 1 },
                    { key: "profiles", value: {} },
                ],
                scope: { kind: "global", name: "context-menus" },
            })
        );
        assert.deepEqual(
            await tauri.settingsResetScope({
                bucket: "device",
                scope: { kind: "global", name: "context-menus" },
            }),
            await httpAdapter.settingsResetScope({
                bucket: "device",
                scope: { kind: "global", name: "context-menus" },
            })
        );
        assert.deepEqual(
            await tauri.call("plugin_settings_get", {
                key: "auto_start",
                pluginId: "pdf",
                scope: { kind: "global", name: "server" },
            }),
            await httpAdapter.call("plugin_settings_get", {
                key: "auto_start",
                pluginId: "pdf",
                scope: { kind: "global", name: "server" },
            })
        );
        assert.deepEqual(
            await tauri.call("plugin_settings_set", {
                bucket: "device",
                key: "default_zoom",
                pluginId: "pdf",
                scope: { kind: "plugin", name: "pdf" },
                value: 120,
            }),
            await httpAdapter.call("plugin_settings_set", {
                bucket: "device",
                key: "default_zoom",
                pluginId: "pdf",
                scope: { kind: "plugin", name: "pdf" },
                value: 120,
            })
        );
        assert.deepEqual(
            await tauri.call("plugin_settings_set_batch", {
                bucket: "device",
                entries: [{ key: "fit_mode", value: "page" }],
                pluginId: "pdf",
                scope: { kind: "plugin", name: "pdf" },
            }),
            await httpAdapter.call("plugin_settings_set_batch", {
                bucket: "device",
                entries: [{ key: "fit_mode", value: "page" }],
                pluginId: "pdf",
                scope: { kind: "plugin", name: "pdf" },
            })
        );
        assert.deepEqual(
            await tauri.call("plugin_settings_remove", {
                bucket: "device",
                key: "fit_mode",
                pluginId: "pdf",
                scope: { kind: "plugin", name: "pdf" },
            }),
            await httpAdapter.call("plugin_settings_remove", {
                bucket: "device",
                key: "fit_mode",
                pluginId: "pdf",
                scope: { kind: "plugin", name: "pdf" },
            })
        );
        assert.deepEqual(await tauri.getServerStatus(), await httpAdapter.getServerStatus());
        assert.deepEqual(await tauri.startServer(), await httpAdapter.startServer());
        assert.deepEqual(await tauri.stopServer(), await httpAdapter.stopServer());
        await assert.rejects(
            () => tauri.call("start_server", {}),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );

        await assert.rejects(
            () => tauri.moveEntity(WELCOME_ENTITY_ID, "../escape.nom"),
            (error) =>
                error instanceof TransportError &&
                error.code === "invalid_relative_nom_path" &&
                error.transportKind === "tauri"
        );
        await assert.rejects(
            () => httpAdapter.moveEntity(WELCOME_ENTITY_ID, "../escape.nom"),
            (error) =>
                error instanceof TransportError &&
                error.code === "invalid_relative_nom_path" &&
                error.transportKind === "http"
        );
    } finally {
        await backend.close();
    }
});

test("transport selection and security validation reject unsafe URLs and invalid timeouts", () => {
    const tauriGlobal = createMockTauriGlobal();
    assert.equal(detectTransportKind({ __TAURI__: tauriGlobal }), "tauri");
    assert.equal(detectTransportKind({}), "none");

    assert.equal(createTransport({ globalObject: { __TAURI__: tauriGlobal } }).kind, "tauri");
    assert.equal(createTransport({ baseUrl: "http://127.0.0.1:4173", globalObject: {} }).kind, "http");

    assert.throws(
        () => createTransport({ globalObject: {} }),
        (error) => error instanceof TransportError && error.code === "transport_unavailable"
    );

    const invalidUrls = [
        "",
        "ftp://127.0.0.1:21",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "http://user:pass@127.0.0.1:8080",
        "https://token@localhost:8443",
        "not a url",
    ];
    for (const invalidUrl of invalidUrls) {
        assert.throws(
            () => createHttpTransport({ baseUrl: invalidUrl }),
            (error) => error instanceof TransportError && error.code === "invalid_base_url",
            `expected rejection for URL: ${invalidUrl}`
        );
    }

    const invalidTimeouts = [0, -100, Number.NaN, Number.POSITIVE_INFINITY];
    for (const timeoutMs of invalidTimeouts) {
        assert.throws(
            () => createHttpTransport({ baseUrl: "http://127.0.0.1:8080", timeoutMs }),
            (error) => error instanceof TransportError && error.code === "invalid_timeout",
            `expected rejection for timeout: ${String(timeoutMs)}`
        );
    }
});

test("inline parser handles minimal formatting, nested links, external URLs/paths, and adversarial delimiters in O(N)", () => {
    assert.equal(isValidIdentifier("doc-welcome_01"), true);
    assert.equal(isValidIdentifier("a".repeat(MAX_IDENTIFIER_BYTES)), true);
    assert.equal(isValidIdentifier("a".repeat(MAX_IDENTIFIER_BYTES + 1)), false);
    assert.equal(isValidIdentifier("Invalid"), false);

    const sample =
        "Use **bold**, *italic*, `code`, [[1eNtItYa01]], [[2eNtItYb02:bLk1]], [[3eNtItYc03|Custom]], and [[4eNtItYd04:bLk2|Deep]].";
    const spans = parseInline(sample);
    assert.deepEqual(spans, [
        { text: "Use ", type: "text" },
        { children: [{ text: "bold", type: "text" }], type: "bold" },
        { text: ", ", type: "text" },
        { children: [{ text: "italic", type: "text" }], type: "italic" },
        { text: ", ", type: "text" },
        { text: "code", type: "code" },
        { text: ", ", type: "text" },
        { blockId: null, label: null, targetId: "1eNtItYa01", type: "link" },
        { text: ", ", type: "text" },
        { blockId: "bLk1", label: null, targetId: "2eNtItYb02", type: "link" },
        { text: ", ", type: "text" },
        { blockId: null, label: "Custom", targetId: "3eNtItYc03", type: "link" },
        { text: ", and ", type: "text" },
        { blockId: "bLk2", label: "Deep", targetId: "4eNtItYd04", type: "link" },
        { text: ".", type: "text" },
    ]);

    // Nested interlinks and external links inside bold and italic; code stays strictly verbatim.
    const nested =
        "See **[[1eNtItYa01:b1|Docs]] and [Site](https://example.com/a)** plus *visit https://example.org/b and [Home](~/notes)* and `[[1eNtItYa01]] https://ignored.example`.";
    assert.deepEqual(parseInline(nested), [
        { text: "See ", type: "text" },
        {
            children: [
                { blockId: "b1", label: "Docs", targetId: "1eNtItYa01", type: "link" },
                { text: " and ", type: "text" },
                { kind: "url", label: "Site", target: "https://example.com/a", type: "external_link" },
            ],
            type: "bold",
        },
        { text: " plus ", type: "text" },
        {
            children: [
                { text: "visit ", type: "text" },
                { kind: "url", label: null, target: "https://example.org/b", type: "external_link" },
                { text: " and ", type: "text" },
                { kind: "local_path", label: "Home", target: "~/notes", type: "external_link" },
            ],
            type: "italic",
        },
        { text: " and ", type: "text" },
        { text: "[[1eNtItYa01]] https://ignored.example", type: "code" },
        { text: ".", type: "text" },
    ]);
    assert.equal(
        inlineToPlainText(nested),
        "See Docs and Site plus visit https://example.org/b and Home and [[1eNtItYa01]] https://ignored.example."
    );
    assert.equal(
        inlineToDisplayText("**[[1eNtItYa01:b1|Custom]]** and *[[1eNtItYa01:b1]]*", new Map([
            ["1eNtItYa01", { id: "1eNtItYa01", titlePlain: "Guide" }],
        ])),
        "Custom and Guide :b1"
    );
    assert.equal(
        resolveLinkDisplayText({ blockId: "b1", label: "Custom", targetId: "1eNtItYa01" }, null),
        "Custom"
    );

    // Unclosed `**` consumes literal `**` (matching Rust `consume_bold`) rather than turning into italic.
    assert.deepEqual(parseInline("**open and *italic*"), [
        { text: "**open and ", type: "text" },
        { children: [{ text: "italic", type: "text" }], type: "italic" },
    ]);

    // Balanced URL parens, trailing bare punctuation trimming, UTF-8 boundary, and file:/// + local paths.
    assert.deepEqual(
        parseInline("(https://en.wikipedia.org/wiki/Rust_(programming_language)). 🚀https://example.com/utf8"),
        [
            { text: "(", type: "text" },
            {
                kind: "url",
                label: null,
                target: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
                type: "external_link",
            },
            { text: "). 🚀", type: "text" },
            { kind: "url", label: null, target: "https://example.com/utf8", type: "external_link" },
        ]
    );
    assert.deepEqual(
        parseInline("Open file:///home/user/My%20Docs, [Win](C:\\Users\\Docs), not /bare/prose."),
        [
            { text: "Open ", type: "text" },
            { kind: "local_path", label: null, target: "file:///home/user/My%20Docs", type: "external_link" },
            { text: ", ", type: "text" },
            { kind: "local_path", label: "Win", target: "C:\\Users\\Docs", type: "external_link" },
            { text: ", not /bare/prose.", type: "text" },
        ]
    );

    // Unsafe schemes, userinfo, UNC, traversal, and BiDi stay plain text and fail validators.
    for (const unsafeUrl of [
        "javascript:alert(1)",
        "data:text/html,hi",
        "https://user:pass@example.com",
        "https://example.com/\u202Eevil",
    ]) {
        assert.equal(isValidHttpUrl(unsafeUrl), false, `must reject URL ${unsafeUrl}`);
    }
    for (const unsafePath of [
        "//server/share",
        "\\\\server\\share",
        "file://evil.example/share",
        "file:///home/%2e%2e/etc",
        "/home/../etc/passwd",
        "~//etc/passwd",
        "~\\\\server\\share",
        "~/C:/Windows",
        "/home/\u202Ebidi",
        "relative/path",
    ]) {
        assert.equal(isValidInlineLocalPath(unsafePath), false, `must reject local path ${unsafePath}`);
    }
    assert.deepEqual(
        parseInline("[XSS](javascript:alert(1)) [UNC](//srv/share) [Dot](/a/../b) [HomeEsc](~//etc/passwd)"),
        [
            {
                text: "[XSS](javascript:alert(1)) [UNC](//srv/share) [Dot](/a/../b) [HomeEsc](~//etc/passwd)",
                type: "text",
            },
        ]
    );

    // Total span budget (outer + nested children) never exceeds MAX_INLINE_SPANS.
    const countTotalSpans = (list) =>
        list.reduce(
            (sum, span) => sum + 1 + (Array.isArray(span.children) ? countTotalSpans(span.children) : 0),
            0
        );
    const bounded = parseInline("**[[1eNtItYa01]]** ".repeat(MAX_INLINE_SPANS));
    assert.ok(countTotalSpans(bounded) <= MAX_INLINE_SPANS);

    const adversarial = `${"*".repeat(20_000)}${"`".repeat(20_000)}${"[[".repeat(20_000)}`;
    assert.deepEqual(parseInline(adversarial), [{ text: adversarial, type: "text" }]);
});

test("inline parser handles strikethrough and highlight with nested links, flanking guards, and O(N) bounds", () => {
    const sample =
        "Drop ~~old [[1eNtItYa01|Legacy]] and [Ref](https://example.com/old)~~ and keep ==key [[2eNtItYb02:b1]] and https://example.org/key== plus `~~verbatim~~ ==verbatim==`.";
    assert.deepEqual(parseInline(sample), [
        { text: "Drop ", type: "text" },
        {
            children: [
                { text: "old ", type: "text" },
                { blockId: null, label: "Legacy", targetId: "1eNtItYa01", type: "link" },
                { text: " and ", type: "text" },
                { kind: "url", label: "Ref", target: "https://example.com/old", type: "external_link" },
            ],
            type: "strikethrough",
        },
        { text: " and keep ", type: "text" },
        {
            children: [
                { text: "key ", type: "text" },
                { blockId: "b1", label: null, targetId: "2eNtItYb02", type: "link" },
                { text: " and ", type: "text" },
                { kind: "url", label: null, target: "https://example.org/key", type: "external_link" },
            ],
            type: "highlight",
        },
        { text: " plus ", type: "text" },
        { text: "~~verbatim~~ ==verbatim==", type: "code" },
        { text: ".", type: "text" },
    ]);
    assert.equal(
        inlineToPlainText(sample),
        "Drop old Legacy and Ref and keep key 2eNtItYb02 and https://example.org/key plus ~~verbatim~~ ==verbatim==."
    );
    assert.equal(
        inlineToDisplayText(
            "~~[[1eNtItYa01|Old]]~~ ==[[2eNtItYb02:b1]]==",
            new Map([["2eNtItYb02", { id: "2eNtItYb02", titlePlain: "Spec" }]])
        ),
        "Old Spec :b1"
    );

    // No cross-nesting across formatting delimiters.
    assert.deepEqual(parseInline("~~**raw** ==raw==~~ ==**raw** ~~raw~~=="), [
        { children: [{ text: "**raw** ==raw==", type: "text" }], type: "strikethrough" },
        { text: " ", type: "text" },
        { children: [{ text: "**raw** ~~raw~~", type: "text" }], type: "highlight" },
    ]);

    // Flanking, equality, tilde, and empty delimiter guards stay strictly literal.
    for (const literalInput of [
        "~50 meters~",
        "~/Notes",
        "unclosed ~~text",
        "~~~~",
        "~~~",
        "a = b",
        "a == b",
        "a == 1 and b == 2",
        "a === 1 && b === 2",
        "a===b===c",
        "====",
        "== spaced ==",
        "== leading space==",
        "==trailing space ==",
        "==\nmultiline\n==",
        "===foo==",
        "==foo===",
        "==foo=====",
        "approx~",
        "x=",
        "http:",
        "http:/",
    ]) {
        assert.deepEqual(
            parseInline(literalInput),
            [{ text: literalInput, type: "text" }],
            `non-formatting input must stay literal text: ${literalInput}`
        );
    }
    assert.deepEqual(parseInline("~~a~~"), [
        { children: [{ text: "a", type: "text" }], type: "strikethrough" },
    ]);
    assert.deepEqual(parseInline("==a=="), [
        { children: [{ text: "a", type: "text" }], type: "highlight" },
    ]);

    // Mixed literal equality alongside highlights and UTF-16 surrogate emoji boundaries.
    assert.deepEqual(
        parseInline("a == 1 and ==real mark== and ==start a == 1 end== and ä==🚀==ü ~~🚀~~"),
        [
            { text: "a == 1 and ", type: "text" },
            { children: [{ text: "real mark", type: "text" }], type: "highlight" },
            { text: " and ", type: "text" },
            { children: [{ text: "start a == 1 end", type: "text" }], type: "highlight" },
            { text: " and ä", type: "text" },
            { children: [{ text: "🚀", type: "text" }], type: "highlight" },
            { text: "ü ", type: "text" },
            { children: [{ text: "🚀", type: "text" }], type: "strikethrough" },
        ]
    );

    const countTotalSpans = (list) =>
        list.reduce(
            (sum, span) => sum + 1 + (Array.isArray(span.children) ? countTotalSpans(span.children) : 0),
            0
        );
    assert.ok(countTotalSpans(parseInline("~~[[1eNtItYa01]]~~ ".repeat(MAX_INLINE_SPANS))) <= MAX_INLINE_SPANS);
    assert.ok(countTotalSpans(parseInline("==[[1eNtItYa01]]== ".repeat(MAX_INLINE_SPANS))) <= MAX_INLINE_SPANS);

    const adversarial = `${"~".repeat(20_000)}${"=".repeat(20_000)}${"==x ".repeat(10_000)}`;
    assert.deepEqual(parseInline(adversarial), [{ text: adversarial, type: "text" }]);
});

test("frontend hygiene: all shell and core plugin JS modules forbid innerHTML, console logs, and direct Tauri leaks", () => {
    const frontendDirectory = path.join(REPOSITORY_ROOT, "frontend");
    const appBaseDirectory = path.join(REPOSITORY_ROOT, "plugins", "core", "app-docs", "ui");
    /** @param {string} directory @param {string} [prefix] @returns {Array<string>} */
    const collectJsFilesRecursive = (directory, prefix = "") => {
        /** @type {Array<string>} */
        const collected = [];
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                collected.push(...collectJsFilesRecursive(path.join(directory, entry.name), relativePath));
            } else if (entry.isFile() && entry.name.endsWith(".js")) {
                collected.push(relativePath);
            }
        }
        return collected.sort();
    };
    const frontendJavascriptFiles = collectJsFilesRecursive(frontendDirectory);
    const appBaseFiles = fs
        .readdirSync(appBaseDirectory)
        .filter((fileName) => fileName.endsWith(".js"))
        .sort();

    assert.ok(frontendJavascriptFiles.includes("app.js"));
    assert.ok(frontendJavascriptFiles.includes("transport/index.js"));
    assert.ok(frontendJavascriptFiles.includes("transport/clipboard.js"));
    assert.ok(frontendJavascriptFiles.includes("shell/host.js"));
    assert.ok(frontendJavascriptFiles.includes("shared/icons.js"));
    assert.ok(frontendJavascriptFiles.includes("shared/context_menu.js"));
    assert.ok(frontendJavascriptFiles.includes("tiling/bsp_tree.js"));
    assert.ok(frontendJavascriptFiles.includes("tiling/layout_solver.js"));
    assert.ok(frontendJavascriptFiles.includes("tiling/stage.js"));
    assert.ok(frontendJavascriptFiles.includes("tiling/window_shell.js"));
    assert.ok(frontendJavascriptFiles.includes("tiling/drag_controller.js"));
    assert.ok(frontendJavascriptFiles.includes("declarative/controller.js"));
    assert.ok(frontendJavascriptFiles.includes("plugin-host/file_views.js"));
    assert.ok(frontendJavascriptFiles.includes("views/settings.js"));
    assert.ok(frontendJavascriptFiles.includes("views/plugins.js"));
    assert.ok(frontendJavascriptFiles.includes("views/vault.js"));
    assert.ok(frontendJavascriptFiles.includes("stratomicon-ui/index.js"));
    assert.ok(frontendJavascriptFiles.includes("stratomicon-ui/components.js"));
    assert.ok(frontendJavascriptFiles.includes("stratomicon-ui/theme_helpers.js"));

    assert.ok(appBaseFiles.includes("app-docs.js"));
    assert.ok(appBaseFiles.includes("block_drag.js"));
    assert.ok(appBaseFiles.includes("inline.js"));
    assert.ok(appBaseFiles.includes("views.js"));
    assert.ok(appBaseFiles.includes("workspace_model.js"));

    const appMediaDirectory = path.join(REPOSITORY_ROOT, "plugins", "core", "app-media", "ui");
    const appMediaFiles = fs
        .readdirSync(appMediaDirectory)
        .filter((fileName) => fileName.endsWith(".js"));
    const appGalleryDirectory = path.join(REPOSITORY_ROOT, "plugins", "core", "app-gallery", "ui");
    const appGalleryFiles = fs
        .readdirSync(appGalleryDirectory)
        .filter((fileName) => fileName.endsWith(".js"));
    const appGraphDirectory = path.join(REPOSITORY_ROOT, "plugins", "core", "app-graph", "ui");
    const appGraphFiles = fs
        .readdirSync(appGraphDirectory)
        .filter((fileName) => fileName.endsWith(".js"));
    const appPdfDirectory = path.join(REPOSITORY_ROOT, "plugins", "core", "app-pdf", "ui");
    const appPdfFiles = fs
        .readdirSync(appPdfDirectory)
        .filter((fileName) => fileName.endsWith(".js"));
    const appTableDirectory = path.join(REPOSITORY_ROOT, "plugins", "core", "app-table", "ui");
    const appTableFiles = fs
        .readdirSync(appTableDirectory)
        .filter((fileName) => fileName.endsWith(".js"));

    const allCheckedScripts = [
        ...frontendJavascriptFiles.map((relativePath) => ({
            allowTauri:
                relativePath === "transport/index.js" || relativePath === "transport/tauri.js",
            label: `frontend/${relativePath}`,
            path: path.join(frontendDirectory, relativePath),
        })),
        ...appBaseFiles.map((fileName) => ({
            allowTauri: false,
            label: `plugins/core/app-docs/ui/${fileName}`,
            path: path.join(appBaseDirectory, fileName),
        })),
        ...appMediaFiles.map((fileName) => ({
            allowTauri: false,
            label: `plugins/core/app-media/ui/${fileName}`,
            path: path.join(appMediaDirectory, fileName),
        })),
        ...appGalleryFiles.map((fileName) => ({
            allowTauri: false,
            label: `plugins/core/app-gallery/ui/${fileName}`,
            path: path.join(appGalleryDirectory, fileName),
        })),
        ...appGraphFiles.map((fileName) => ({
            allowTauri: false,
            label: `plugins/core/app-graph/ui/${fileName}`,
            path: path.join(appGraphDirectory, fileName),
        })),
        {
            allowTauri: false,
            label: "plugins/core/app-log/ui/app-log.js",
            path: path.join(REPOSITORY_ROOT, "plugins", "core", "app-log", "ui", "app-log.js"),
        },
        ...appPdfFiles.map((fileName) => ({
            allowTauri: false,
            label: `plugins/core/app-pdf/ui/${fileName}`,
            path: path.join(appPdfDirectory, fileName),
        })),
        ...appTableFiles.map((fileName) => ({
            allowTauri: false,
            label: `plugins/core/app-table/ui/${fileName}`,
            path: path.join(appTableDirectory, fileName),
        })),
        {
            allowTauri: false,
            label: "plugins/examples/mock-external/ui/mock-external.js",
            path: path.join(
                REPOSITORY_ROOT,
                "plugins",
                "examples",
                "mock-external",
                "ui",
                "mock-external.js"
            ),
        },
    ];

    const forbiddenPatterns = [
        /\binnerHTML\b/,
        /\bouterHTML\b/,
        /\binsertAdjacentHTML\b/,
        /\bconsole\.log\b/,
        /\bconsole\.info\b/,
        /\bpropagatedDocumentCount\b/,
    ];

    for (const script of allCheckedScripts) {
        const source = fs.readFileSync(script.path, "utf8");
        for (const pattern of forbiddenPatterns) {
            assert.equal(
                pattern.test(source),
                false,
                `${script.label} must not match ${pattern}`
            );
        }
        if (!script.allowTauri) {
            assert.equal(
                source.includes("__TAURI__"),
                false,
                `${script.label} must call transport.js instead of reading __TAURI__ directly`
            );
        }
    }
});

test("HTTP transport invokes browser-strict fetch without illegal receiver binding", async () => {
    const strictFetch = function strictFetch(url, init) {
        if (this !== undefined && this !== globalThis) {
            throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
        }
        assert.equal(url, "http://127.0.0.1:3847/api/runtime/status");
        assert.equal(init.method, "GET");
        return Promise.resolve({
            ok: true,
            async json() {
                return {
                    applicationName: "Stratomicon",
                    coreVersion: "0.1.0",
                    health: "ok",
                    mode: "http",
                    vaultPath: "/vault",
                };
            },
        });
    };

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: strictFetch,
    });
    const status = await httpAdapter.getRuntimeStatus();
    assert.equal(status.health, "ok");
});

test("window controls route through Tauri IPC on desktop, degrade safely in HTTP browser mode, and stay blocked from plugin .call()", async () => {
    const invoked = [];
    const tauriGlobal = {
        core: {
            async invoke(command, args) {
                invoked.push({ args, command });
                if (command === "window_get_state") {
                    return {
                        available: true,
                        decorated: false,
                        frameMode: "custom",
                        maximized: false,
                        platform: "linux",
                    };
                }
                if (command === "window_toggle_maximize") {
                    return {
                        available: true,
                        decorated: false,
                        frameMode: "custom",
                        maximized: true,
                        platform: "linux",
                    };
                }
                if (command === "list_plugins") {
                    return [
                        {
                            id: "app-base",
                            name: "Workspace",
                            origin: "core",
                            required: true,
                            riskLevel: "medium",
                            status: "active",
                            uiSlots: [
                                {
                                    id: "nom-workspace",
                                    region: "viewport",
                                    tabs: true,
                                    title: "Workspace",
                                },
                            ],
                        },
                    ];
                }
                return null;
            },
        },
    };

    const tauri = createTauriTransport(tauriGlobal);
    const initialWindow = await tauri.getWindowState();
    assert.deepEqual(initialWindow, {
        available: true,
        decorated: false,
        frameMode: "custom",
        fullscreen: false,
        maximized: false,
        platform: "linux",
    });
    const maximizedWindow = await tauri.toggleMaximizeWindow();
    assert.equal(maximizedWindow.maximized, true);
    await tauri.minimizeWindow();
    await tauri.startWindowDragging();
    await tauri.closeWindow();
    assert.deepEqual(
        invoked.map((entry) => entry.command),
        [
            "window_get_state",
            "window_toggle_maximize",
            "window_minimize",
            "window_start_dragging",
            "window_close",
        ]
    );

    const plugins = await tauri.listPlugins();
    assert.equal(plugins[0].required, true);
    assert.equal(plugins[0].uiSlots.length, 1);

    await assert.rejects(
        () => tauri.call("window_close", {}),
        (error) => error instanceof TransportError && error.code === "unknown_command"
    );

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async () => {
            throw new Error("HTTP window controls must not perform network calls");
        },
    });
    const browserWindow = await httpAdapter.getWindowState();
    assert.deepEqual(browserWindow, {
        available: false,
        decorated: true,
        frameMode: "native",
        fullscreen: false,
        maximized: false,
        platform: "browser",
    });
    assert.deepEqual(await httpAdapter.toggleMaximizeWindow(), browserWindow);
    assert.deepEqual(await httpAdapter.setWindowFullscreen(true), browserWindow);
    assert.equal(await httpAdapter.minimizeWindow(), null);
    assert.equal(await httpAdapter.startWindowDragging(), null);
    assert.equal(await httpAdapter.closeWindow(), null);
});

test("logging transport parity: Tauri IPC and HTTP adapters match across core and plugin log routes and enforce call() boundaries", async () => {
    const sampleSnapshot = {
        activeFileName: "stratomicon_2026-11-28_linux_vault.log",
        activeFilePath: "/tmp/logs/stratomicon_2026-11-28_linux_vault.log",
        enabled: true,
        errorCount: 1,
        headerSummary: "v0.1.0 · linux · vault · level=info",
        includePlugins: true,
        lines: [
            {
                isHeader: true,
                level: null,
                sourceLabel: null,
                text: "@meta app_version=0.1.0 platform=linux",
            },
            {
                isHeader: false,
                level: "error",
                sourceLabel: "PLUGIN:ext-demo",
                text: "2026-11-28T20:00:00.000Z [ERROR] [PLUGIN:ext-demo] sync.fail",
            },
        ],
        metadata: {
            appVersion: "0.1.0",
            includePlugins: true,
            minimumLevel: "info",
            platform: "linux",
            sessionStartUtc: "2026-11-28T20:00:00.000Z",
            vaultId: "vault",
        },
        minimumLevel: "info",
        pluginSources: ["ext-demo"],
        revision: 4,
        totalEntries: 1,
        warningCount: 0,
    };

    const tauriInvocations = [];
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriInvocations.push({ args, command });
                switch (command) {
                    case "get_logs":
                    case "clear_logs":
                    case "plugin_get_logs":
                    case "plugin_clear_logs":
                        return structuredClone(sampleSnapshot);
                    case "log_event":
                    case "plugin_log_event":
                        return { recorded: true };
                    default:
                        throw { code: "unknown", message: "Unknown command." };
                }
            },
        },
    });

    const httpRequests = [];
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init) => {
            const routePath = new URL(url).pathname;
            const parsedBody = init.body ? JSON.parse(init.body) : null;
            httpRequests.push({ body: parsedBody, method: init.method, routePath });
            const isRecordRoute =
                routePath === "/api/logs/event" || routePath === "/api/plugins/logs/emit";
            return {
                ok: true,
                async json() {
                    return isRecordRoute ? { recorded: true } : structuredClone(sampleSnapshot);
                },
            };
        },
    });

    const runParity = async (adapter) => ({
        cleared: await adapter.clearLogs(),
        coreEvent: await adapter.logEvent("info", "ui", "shell.ready", { mode: "test" }, "Ready"),
        logs: await adapter.getLogs(),
        pluginCleared: await adapter.call("plugin_clear_logs", { pluginId: "app-log" }),
        pluginEmitted: await adapter.call("plugin_log_event", {
            event: "ext.ping",
            fields: { step: "1" },
            level: "warn",
            message: "Ping",
            pluginId: "ext-demo",
        }),
        pluginRead: await adapter.call("plugin_get_logs", { pluginId: "app-log" }),
    });

    const tauriResult = await runParity(tauriAdapter);
    const httpResult = await runParity(httpAdapter);
    assert.deepEqual(tauriResult, httpResult);
    assert.deepEqual(
        tauriInvocations.map((entry) => entry.command),
        [
            "clear_logs",
            "log_event",
            "get_logs",
            "plugin_clear_logs",
            "plugin_log_event",
            "plugin_get_logs",
        ]
    );
    assert.deepEqual(
        httpRequests.map((entry) => `${entry.method} ${entry.routePath}`),
        [
            "POST /api/logs/clear",
            "POST /api/logs/event",
            "GET /api/logs",
            "POST /api/plugins/logs/clear",
            "POST /api/plugins/logs/emit",
            "POST /api/plugins/logs/get",
        ]
    );

    // Host-only log endpoints must remain blocked from generic plugin transport.call().
    for (const adapter of [tauriAdapter, httpAdapter]) {
        for (const hostOnlyCommand of ["get_logs", "clear_logs", "log_event"]) {
            await assert.rejects(
                () => adapter.call(hostOnlyCommand, {}),
                (error) => error instanceof TransportError && error.code === "unknown_command",
                `${adapter.kind} transport.call must reject host-only command ${hostOnlyCommand}`
            );
        }
    }
});

test("vault management transport parity: Tauri IPC and HTTP adapters match across vault registry commands", async () => {
    const sampleVault = {
        id: "vlt-a1b2c3d4e5f6",
        name: "Enki",
        parentPath: "/home/stefan/Drive/Collections",
        path: "/home/stefan/Drive/Collections/Enki",
    };
    const sampleRegistry = {
        activeVaultId: sampleVault.id,
        activeVaultPath: sampleVault.path,
        vaults: [sampleVault],
    };
    const sampleSnapshot = {
        entities: [],
        files: [],
        folders: [],
        stats: {
            blockCount: 0,
            brokenLinkCount: 0,
            entityCount: 0,
            entityCountsByDirective: {},
            linkCount: 0,
        },
        vaultPath: sampleVault.path,
    };
    const sampleMutation = {
        activeVaultChanged: true,
        registry: sampleRegistry,
        snapshot: sampleSnapshot,
        vault: sampleVault,
    };

    const tauriCommands = [];
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriCommands.push({ args, command });
                switch (command) {
                    case "list_vaults":
                    case "remove_vault_from_list":
                        return structuredClone(sampleRegistry);
                    case "create_vault":
                    case "rename_vault":
                    case "move_vault":
                        return structuredClone(sampleMutation);
                    case "reveal_vault_in_explorer":
                        return null;
                    case "pick_folder":
                        return "/home/stefan/Drive/Collections";
                    default:
                        throw { code: "unknown", message: "Unknown command." };
                }
            },
        },
    });

    const httpRequests = [];
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init) => {
            const routePath = new URL(url).pathname;
            httpRequests.push({ method: init.method, routePath });
            let responseBody = null;
            if (routePath === "/api/vaults" || routePath === "/api/vaults/remove") {
                responseBody = structuredClone(sampleRegistry);
            } else if (
                routePath === "/api/vaults/create" ||
                routePath === "/api/vaults/rename" ||
                routePath === "/api/vaults/move"
            ) {
                responseBody = structuredClone(sampleMutation);
            }
            return {
                ok: true,
                async json() {
                    return responseBody;
                },
            };
        },
    });

    const runParity = async (adapter) => ({
        created: await adapter.createVault("/home/stefan/Drive/Collections", "Enki", false),
        listed: await adapter.listVaults(),
        moved: await adapter.moveVault(sampleVault.id, "/home/stefan/Archive"),
        removed: await adapter.removeVaultFromList(sampleVault.id),
        renamed: await adapter.renameVault(sampleVault.id, "EnkiPrime"),
        revealed: await adapter.revealVaultInExplorer(sampleVault.id),
    });

    assert.deepEqual(await runParity(tauriAdapter), await runParity(httpAdapter));
    assert.equal(await tauriAdapter.pickFolder("/home/stefan"), "/home/stefan/Drive/Collections");
    assert.equal(await httpAdapter.pickFolder("/home/stefan"), null);
    assert.deepEqual(
        tauriCommands.map((entry) => entry.command),
        [
            "create_vault",
            "list_vaults",
            "move_vault",
            "remove_vault_from_list",
            "rename_vault",
            "reveal_vault_in_explorer",
            "pick_folder",
        ]
    );
    assert.deepEqual(
        httpRequests.map((entry) => `${entry.method} ${entry.routePath}`),
        [
            "POST /api/vaults/create",
            "GET /api/vaults",
            "POST /api/vaults/move",
            "POST /api/vaults/remove",
            "POST /api/vaults/rename",
            "POST /api/vaults/reveal",
        ]
    );

    for (const adapter of [tauriAdapter, httpAdapter]) {
        for (const hostOnly of ["create_vault", "list_vaults", "rename_vault", "move_vault", "remove_vault_from_list"]) {
            await assert.rejects(
                () => adapter.call(hostOnly, {}),
                (error) => error instanceof TransportError && error.code === "unknown_command"
            );
        }
    }
});

test("reactive core event stream and closeVault parity across Tauri IPC and HTTP SSE", async () => {
    const sampleEnvelope = {
        event: {
            directive: "document",
            entityId: "8lIvEnTiTy",
            relativePath: "notes/live.nom",
            type: "entity_created",
        },
        seq: 7,
        source: "api",
        vaultEpoch: 2,
    };
    const closedStatus = {
        applicationName: "Stratomicon",
        coreVersion: "0.1.0",
        eventSeq: 8,
        health: "ready",
        mode: "local_vault",
        vaultEpoch: 3,
        vaultPath: null,
        vaultState: "closed",
    };

    const tauriListeners = new Map();
    let tauriUnlistened = false;
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command) {
                if (command === "close_vault") {
                    return structuredClone(closedStatus);
                }
                if (command === "get_server_status") {
                    return {
                        allowRemoteVaultSwitch: true,
                        autoStart: false,
                        bindAddress: "127.0.0.1:3847",
                        listenAddress: "127.0.0.1:3847",
                        mcpEnabled: true,
                        mcpUrl: "http://127.0.0.1:3847/mcp",
                        mode: "embedded",
                        state: "running",
                    };
                }
                throw { code: "unknown", message: "Unknown command." };
            },
        },
        event: {
            async listen(channel, callback) {
                tauriListeners.set(channel, callback);
                return () => {
                    tauriUnlistened = true;
                    tauriListeners.delete(channel);
                };
            },
        },
    });

    const tauriEvents = [];
    const unsubscribeTauri = tauriAdapter.subscribeEvents((envelope) => {
        tauriEvents.push(envelope);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const emitTauri = tauriListeners.get("stratomicon://core-event");
    assert.equal(typeof emitTauri, "function", "Tauri transport must listen on stratomicon://core-event");
    emitTauri({ payload: structuredClone(sampleEnvelope) });
    unsubscribeTauri();
    assert.equal(tauriUnlistened, true, "unsubscribe must clean up Tauri event listener");

    // HTTP SSE streaming + closeVault + reconnect tracking
    const seenSseUrls = [];
    const encoder = new TextEncoder();
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init) => {
            const parsed = new URL(url);
            if (parsed.pathname === "/api/vault/close") {
                return {
                    ok: true,
                    async json() {
                        return structuredClone(closedStatus);
                    },
                };
            }
            if (parsed.pathname === "/api/server/status") {
                return {
                    ok: true,
                    async json() {
                        return {
                            allowRemoteVaultSwitch: true,
                            autoStart: false,
                            bindAddress: "127.0.0.1:3847",
                            listenAddress: "127.0.0.1:3847",
                            mcpEnabled: true,
                            mcpUrl: "http://127.0.0.1:3847/mcp",
                            mode: "embedded",
                            state: "running",
                        };
                    },
                };
            }
            if (parsed.pathname === "/api/events") {
                seenSseUrls.push(parsed.pathname + parsed.search);
                const sseChunk = `id: 7\nevent: entity_created\ndata: ${JSON.stringify(sampleEnvelope)}\n\n`;
                let sent = false;
                return {
                    body: {
                        getReader() {
                            return {
                                async cancel() {},
                                async read() {
                                    if (!sent) {
                                        sent = true;
                                        return { done: false, value: encoder.encode(sseChunk) };
                                    }
                                    return new Promise((resolve) => {
                                        if (init.signal?.aborted) {
                                            resolve({ done: true, value: undefined });
                                            return;
                                        }
                                        init.signal?.addEventListener(
                                            "abort",
                                            () => resolve({ done: true, value: undefined }),
                                            { once: true }
                                        );
                                    });
                                },
                            };
                        },
                    },
                    ok: true,
                };
            }
            throw new Error(`Unexpected URL ${url}`);
        },
    });

    const httpEvents = [];
    const unsubscribeHttp = httpAdapter.subscribeEvents(
        (envelope) => {
            httpEvents.push(envelope);
        },
        { retryDelayMs: 5, since: 6 }
    );
    await new Promise((resolve) => setTimeout(resolve, 65));
    unsubscribeHttp();

    assert.deepEqual(tauriEvents, [sampleEnvelope]);
    assert.deepEqual(httpEvents, [sampleEnvelope]);
    assert.equal(seenSseUrls[0], "/api/events?since=6");
    assert.deepEqual(await tauriAdapter.closeVault(), await httpAdapter.closeVault());
    assert.deepEqual(await tauriAdapter.getServerStatus(), await httpAdapter.getServerStatus());
    assert.equal((await httpAdapter.getServerStatus()).allowRemoteVaultSwitch, true);

    for (const adapter of [tauriAdapter, httpAdapter]) {
        await assert.rejects(
            () => adapter.call("close_vault", {}),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }
});

test("OS file/folder pickers, saveFile, platform capabilities, and openFileExternally: Tauri IPC normalization, HTTP no-op parity, and call() boundary enforcement", async () => {
    const tauriInvocations = [];
    const sampleCapabilities = {
        externalOpenSupported: true,
        fileChooserSupported: true,
        folderPickerSupported: true,
        iosArchitectedUntested: true,
        platform: "linux",
        revealInExplorerSupported: true,
        vaultWatcherSupported: true,
    };
    let returnInvalidCapabilities = false;
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriInvocations.push({ args, command });
                switch (command) {
                    case "get_platform_capabilities":
                        return returnInvalidCapabilities
                            ? { platform: "" }
                            : structuredClone(sampleCapabilities);
                    case "pick_file":
                        if (args?.options?.title === "Cancel file") {
                            return null;
                        }
                        if (args?.options?.title === "Android SAF") {
                            return "content://com.android.externalstorage.documents/document/primary%3Anotes.nom";
                        }
                        if (args?.options?.title === "Fail picker") {
                            throw {
                                code: "file_picker_unavailable",
                                message: "Native file chooser is unavailable on this system.",
                            };
                        }
                        return "/home/stefan/vault/Welcome.nom";
                    case "pick_files":
                        if (args?.options?.title === "Cancel files") {
                            return [];
                        }
                        if (args?.options?.title === "Null files") {
                            return null;
                        }
                        if (args?.options?.title === "Bad payload") {
                            return "not-an-array";
                        }
                        return ["/home/stefan/vault/One.nom", "", "   ", "/home/stefan/vault/Two.pdf"];
                    case "pick_folder":
                        if (args?.title === "Cancel folder") {
                            return null;
                        }
                        return "/home/stefan/vault";
                    case "save_file":
                        if (args?.options?.title === "Cancel save") {
                            return null;
                        }
                        return "/home/stefan/vault/Export.nom";
                    case "open_file_externally":
                        return null;
                    default:
                        throw { code: "unknown", message: "Unknown command." };
                }
            },
        },
    });

    const capabilities = await tauriAdapter.getPlatformCapabilities();
    assert.deepEqual(capabilities, sampleCapabilities);
    returnInvalidCapabilities = true;
    await assert.rejects(
        () => tauriAdapter.getPlatformCapabilities(),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );
    returnInvalidCapabilities = false;

    const pickedDefault = await tauriAdapter.pickFile();
    assert.equal(pickedDefault, "/home/stefan/vault/Welcome.nom");
    assert.deepEqual(tauriInvocations[2], {
        args: {
            options: {
                defaultFileName: null,
                filters: [],
                initialPath: null,
                title: null,
            },
        },
        command: "pick_file",
    });

    const pickedFiltered = await tauriAdapter.pickFile({
        defaultFileName: "  Report.nom  ",
        filters: [
            { extensions: [" .nom ", "txt", "", 42], name: "  Nom notes  " },
            { extensions: ["pdf"], name: "   " },
            { extensions: [], name: "Empty" },
        ],
        initialPath: "  /home/stefan/vault  ",
        title: "  Import note  ",
    });
    assert.equal(pickedFiltered, "/home/stefan/vault/Welcome.nom");
    assert.deepEqual(tauriInvocations[3], {
        args: {
            options: {
                defaultFileName: "Report.nom",
                filters: [{ extensions: [".nom", "txt"], name: "Nom notes" }],
                initialPath: "/home/stefan/vault",
                title: "Import note",
            },
        },
        command: "pick_file",
    });

    assert.equal(await tauriAdapter.pickFile({ title: "Cancel file" }), null);
    assert.equal(
        await tauriAdapter.pickFile({ title: "Android SAF" }),
        "content://com.android.externalstorage.documents/document/primary%3Anotes.nom"
    );
    await assert.rejects(
        () => tauriAdapter.pickFile({ title: "Fail picker" }),
        (error) => error instanceof TransportError && error.code === "file_picker_unavailable"
    );

    const pickedMultiple = await tauriAdapter.pickFiles({
        filters: [{ extensions: ["nom", "pdf"], name: "Documents" }],
        initialPath: "/home/stefan/vault",
        title: "Import files",
    });
    assert.deepEqual(pickedMultiple, ["/home/stefan/vault/One.nom", "/home/stefan/vault/Two.pdf"]);
    assert.deepEqual(await tauriAdapter.pickFiles({ title: "Cancel files" }), []);
    assert.deepEqual(await tauriAdapter.pickFiles({ title: "Null files" }), []);
    await assert.rejects(
        () => tauriAdapter.pickFiles({ title: "Bad payload" }),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );

    const pickedFolder = await tauriAdapter.pickFolder("  /home/stefan  ", "  Select vault folder  ");
    assert.equal(pickedFolder, "/home/stefan/vault");
    assert.deepEqual(tauriInvocations[tauriInvocations.length - 1], {
        args: {
            initialPath: "/home/stefan",
            title: "Select vault folder",
        },
        command: "pick_folder",
    });
    assert.equal(await tauriAdapter.pickFolder(null, "Cancel folder"), null);

    const savedPath = await tauriAdapter.saveFile({
        defaultFileName: "  Export.nom  ",
        filters: [{ extensions: ["nom"], name: "Stratomicon notes" }],
        initialPath: "/home/stefan/vault",
        title: "Export note",
    });
    assert.equal(savedPath, "/home/stefan/vault/Export.nom");
    assert.deepEqual(tauriInvocations[tauriInvocations.length - 1], {
        args: {
            options: {
                defaultFileName: "Export.nom",
                filters: [{ extensions: ["nom"], name: "Stratomicon notes" }],
                initialPath: "/home/stefan/vault",
                title: "Export note",
            },
        },
        command: "save_file",
    });
    assert.equal(await tauriAdapter.saveFile({ title: "Cancel save" }), null);

    // HTTP adapter must safely return browser fallback capabilities and null / [] without network calls.
    let httpFetchCount = 0;
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url) => {
            httpFetchCount += 1;
            const routePath = new URL(url).pathname;
            if (routePath === "/api/files/open-externally") {
                return {
                    ok: true,
                    async json() {
                        return null;
                    },
                };
            }
            throw new Error(`Unexpected HTTP call: ${routePath}`);
        },
    });

    assert.deepEqual(await httpAdapter.getPlatformCapabilities(), {
        externalOpenSupported: false,
        fileChooserSupported: false,
        folderPickerSupported: false,
        iosArchitectedUntested: true,
        platform: "browser",
        revealInExplorerSupported: false,
        vaultWatcherSupported: false,
    });
    assert.equal(await httpAdapter.pickFile({ title: "Choose file" }), null);
    assert.deepEqual(await httpAdapter.pickFiles({ title: "Choose files" }), []);
    assert.equal(await httpAdapter.pickFolder("/home/stefan", "Select folder"), null);
    assert.equal(await httpAdapter.saveFile({ defaultFileName: "out.nom" }), null);
    assert.equal(httpFetchCount, 0, "HTTP pickers and capabilities must not issue network requests");

    // open_file_externally remains allowed through transport.call() on both transports.
    assert.equal(
        await tauriAdapter.call("open_file_externally", { relativePath: "docs/paper.pdf" }),
        null
    );
    assert.equal(
        await httpAdapter.call("open_file_externally", { relativePath: "docs/paper.pdf" }),
        null
    );
    assert.equal(httpFetchCount, 1);

    // Native OS picker, capability, and explorer commands must stay blocked from untrusted transport.call().
    for (const adapter of [tauriAdapter, httpAdapter]) {
        for (const blockedCommand of [
            "get_platform_capabilities",
            "list_file_handlers",
            "move_vault_file",
            "pick_file",
            "pick_files",
            "pick_folder",
            "reveal_file_in_explorer",
            "reveal_vault_in_explorer",
            "save_file",
            "set_file_handler",
        ]) {
            await assert.rejects(
                () => adapter.call(blockedCommand, {}),
                (error) => error instanceof TransportError && error.code === "unknown_command",
                `${adapter.kind} transport.call must reject blocked command ${blockedCommand}`
            );
        }
    }
});

test("transport adapters maintain exact parity for file handling preferences and external_open payloads", async () => {
    const sampleHandlers = [
        {
            availablePlugins: [
                {
                    handlerId: "plugin:pdf",
                    origin: "core",
                    pluginId: "pdf",
                    pluginName: "PDF Viewer",
                },
            ],
            configuredHandler: null,
            defaultPluginId: "pdf",
            effectiveHandler: "plugin:pdf",
            extension: ".pdf",
            isBinary: true,
        },
    ];
    const updatedHandlers = [
        {
            ...sampleHandlers[0],
            configuredHandler: "external",
            effectiveHandler: "external",
        },
    ];
    const binaryPayload = {
        detectedType: "Binary file (.bin)",
        extension: ".bin",
        fileName: "archive.bin",
        folderPath: "notes/daily",
        isKnownExtension: true,
        kind: "binary_unsupported",
        relativePath: "notes/daily/archive.bin",
        sizeBytes: 512,
        syncRules: { pluginId: null, rules: { strategy: "binary_atomic" } },
    };
    const externalOpenPayload = {
        detectedType: "PDF document (application/pdf)",
        extension: ".pdf",
        fileName: "spec.pdf",
        folderPath: "notes/daily",
        kind: "external_open",
        relativePath: "notes/daily/spec.pdf",
        sizeBytes: 1024,
        syncRules: { pluginId: "pdf", rules: { strategy: "binary_atomic" } },
    };

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                if (command === "list_file_handlers") {
                    return sampleHandlers;
                }
                if (command === "set_file_handler") {
                    assert.deepEqual(args, { extension: ".pdf", handler: "external" });
                    return updatedHandlers;
                }
                if (command === "open_vault_file") {
                    return args.relativePath.endsWith(".pdf") ? externalOpenPayload : binaryPayload;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init = {}) => {
            const routePath = new URL(url).pathname;
            const parsedBody = init.body ? JSON.parse(init.body) : null;
            if (routePath === "/api/file-handlers" && init.method === "GET") {
                return { ok: true, async json() { return sampleHandlers; } };
            }
            if (routePath === "/api/file-handlers/set" && init.method === "POST") {
                assert.deepEqual(parsedBody, { extension: ".pdf", handler: "external" });
                return { ok: true, async json() { return updatedHandlers; } };
            }
            if (routePath === "/api/files/open" && init.method === "POST") {
                const payload = parsedBody.relativePath.endsWith(".pdf")
                    ? externalOpenPayload
                    : binaryPayload;
                return { ok: true, async json() { return payload; } };
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${routePath}`);
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        assert.deepEqual(await adapter.listFileHandlers(), sampleHandlers);
        assert.deepEqual(await adapter.setFileHandler(".pdf", "external"), updatedHandlers);
        const openedBinary = await adapter.openVaultFile("notes/daily/archive.bin");
        assert.equal(openedBinary.kind, "binary_unsupported");
        assert.equal(openedBinary.folderPath, "notes/daily");
        assert.equal(openedBinary.extension, ".bin");
        assert.equal(openedBinary.isKnownExtension, true);

        const openedExternal = await adapter.openVaultFile("notes/daily/spec.pdf");
        assert.equal(openedExternal.kind, "external_open");
        assert.equal(openedExternal.folderPath, "notes/daily");
        assert.equal(openedExternal.extension, ".pdf");
        assert.equal(openedExternal.fileName, "spec.pdf");
    }
});

test("transport adapters normalize externalPluginsPath on runtime status across Tauri IPC and HTTP", async () => {
    const openPayload = {
        applicationName: "Stratomicon",
        coreVersion: "0.1.0",
        eventSeq: 4,
        externalPluginErrors: [
            {
                candidateName: "stratomicon-files-0.19.0.nomp",
                errorCode: "unsupported_plugin_spec",
                pluginId: "stratomicon-files",
                reason: "External plugin package 'stratomicon-files-0.19.0.nomp' (stratomicon-files 0.19.0) failed to load: Plugin manifest must declare supported plugin_spec 0.5.0. (found '0.4.0', line 4)",
                version: "0.19.0",
            },
        ],
        externalPluginsPath: "/vault/demo/.stratomicon/plugins",
        health: "ready",
        mode: "local_vault",
        vaultEpoch: 2,
        vaultPath: "/vault/demo",
        vaultState: "open",
    };
    const closedPayload = {
        applicationName: "Stratomicon",
        coreVersion: "0.1.0",
        eventSeq: 5,
        externalPluginsPath: null,
        health: "ready",
        mode: "local_vault",
        vaultEpoch: 3,
        vaultPath: null,
        vaultState: "closed",
    };

    let tauriClosed = false;
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command) {
                if (command === "get_runtime_status") {
                    return tauriClosed ? closedPayload : openPayload;
                }
                if (command === "close_vault") {
                    tauriClosed = true;
                    return closedPayload;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    let httpClosed = false;
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init = {}) => {
            const routePath = new URL(url).pathname;
            if (routePath === "/api/runtime/status" && init.method === "GET") {
                return { ok: true, async json() { return httpClosed ? closedPayload : openPayload; } };
            }
            if (routePath === "/api/vault/close" && init.method === "POST") {
                httpClosed = true;
                return { ok: true, async json() { return closedPayload; } };
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${routePath}`);
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        const openStatus = await adapter.getRuntimeStatus();
        assert.equal(openStatus.externalPluginsPath, "/vault/demo/.stratomicon/plugins");
        assert.deepEqual(openStatus.externalPluginErrors, openPayload.externalPluginErrors);
        const closedStatus = await adapter.closeVault();
        assert.equal(closedStatus.externalPluginsPath, null);
        assert.deepEqual(closedStatus.externalPluginErrors, []);
    }

    const malformedAdapter = createTauriTransport({
        core: {
            async invoke() {
                return {
                    ...openPayload,
                    externalPluginErrors: [{ candidateName: 123 }],
                };
            },
        },
    });
    await assert.rejects(
        () => malformedAdapter.getRuntimeStatus(),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );
});

test("transport adapters maintain exact parity for moveVaultFile, pluginMoveVaultFile, and revealFileInExplorer", async () => {
    const movedNonNom = {
        entity: null,
        entityId: null,
        fileName: "renamed.pdf",
        indexStatus: "current",
        isNom: false,
        newRelativePath: "archive/renamed.pdf",
        oldRelativePath: "notes/report.pdf",
        sizeBytes: 2048,
    };
    const movedNom = {
        entity: {
            backlinks: [],
            file: {
                deleted: [],
                entity: {
                    blocks: [],
                    directive: "document",
                    fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                    id: WELCOME_ENTITY_ID,
                    modified: "2026-12-06T00:00:00Z",
                },
                nomVersion: "1.0.0",
            },
            outgoingLinks: [],
            rawNom: `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`,
            relativePath: "archive/Welcome Renamed.nom",
            revision: computeFakeRevision(
                `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n}\n`
            ),
            rulesetErrors: [],
            stats: {
                blockCount: 0,
                brokenLinkCount: 0,
                entityCount: 1,
                entityCountsByDirective: { document: 1 },
                linkCount: 0,
            },
            title: "Welcome Renamed",
            validation: {
                diagnostics: [],
                entityStatus: { kind: "matched", ruleId: "dOc1", rulesetId: "dOcRulE001" },
                hasErrors: false,
                isConformant: true,
                truncated: false,
            },
        },
        entityId: WELCOME_ENTITY_ID,
        fileName: "Welcome Renamed.nom",
        isNom: true,
        newRelativePath: "archive/Welcome Renamed.nom",
        oldRelativePath: "Welcome.nom",
        sizeBytes: 128,
    };

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                if (command === "move_vault_file") {
                    assert.deepEqual(args, {
                        expectedRevision: null,
                        newRelativePath: "archive/renamed.pdf",
                        oldRelativePath: "notes/report.pdf",
                    });
                    return movedNonNom;
                }
                if (command === "plugin_move_vault_file") {
                    assert.deepEqual(args, {
                        expectedRevision: null,
                        newRelativePath: "archive/Welcome Renamed.nom",
                        oldRelativePath: "Welcome.nom",
                        pluginId: "app-base",
                    });
                    return movedNom;
                }
                if (command === "reveal_file_in_explorer") {
                    assert.deepEqual(args, { relativePath: "archive/renamed.pdf" });
                    return null;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init = {}) => {
            const routePath = new URL(url).pathname;
            const parsedBody = init.body ? JSON.parse(init.body) : null;
            if (routePath === "/api/files/move" && init.method === "POST") {
                assert.deepEqual(parsedBody, {
                    expectedRevision: null,
                    newRelativePath: "archive/renamed.pdf",
                    oldRelativePath: "notes/report.pdf",
                });
                return { ok: true, async json() { return movedNonNom; } };
            }
            if (routePath === "/api/plugins/files/move" && init.method === "POST") {
                assert.deepEqual(parsedBody, {
                    expectedRevision: null,
                    newRelativePath: "archive/Welcome Renamed.nom",
                    oldRelativePath: "Welcome.nom",
                    pluginId: "app-base",
                });
                return { ok: true, async json() { return movedNom; } };
            }
            if (routePath === "/api/files/reveal" && init.method === "POST") {
                assert.deepEqual(parsedBody, { relativePath: "archive/renamed.pdf" });
                return { ok: true, async json() { return null; } };
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${routePath}`);
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        const directMoved = await adapter.moveVaultFile("notes/report.pdf", "archive/renamed.pdf");
        assert.deepEqual(directMoved, movedNonNom);

        const pluginMoved = await adapter.pluginMoveVaultFile(
            "app-base",
            "Welcome.nom",
            "archive/Welcome Renamed.nom"
        );
        assert.equal(pluginMoved.isNom, true);
        assert.equal(pluginMoved.entityId, WELCOME_ENTITY_ID);
        assert.equal(pluginMoved.entity?.title, "Welcome Renamed");

        const calledMoved = await adapter.call("plugin_move_vault_file", {
            newRelativePath: "archive/Welcome Renamed.nom",
            oldRelativePath: "Welcome.nom",
            pluginId: "app-base",
        });
        assert.equal(calledMoved.newRelativePath, "archive/Welcome Renamed.nom");

        assert.equal(await adapter.revealFileInExplorer("archive/renamed.pdf"), null);
    }
});

test("transport adapters maintain exact parity for renameFolder, pluginRenameFolder, error codes, and payload guards", async () => {
    const renamedPayload = {
        folders: ["initiatives", "initiatives/q4", "templates"],
        indexStatus: "current",
        movedEntityCount: 2,
        newRelativePath: "initiatives",
        oldRelativePath: "projects",
    };

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                if (command === "rename_folder") {
                    if (args.newName === "templates") {
                        throw {
                            code: "folder_already_exists",
                            message: "A folder with that name already exists in this location.",
                        };
                    }
                    if (args.newName === "README") {
                        throw {
                            code: "target_path_is_file",
                            message: "A file with that name already exists in this location.",
                        };
                    }
                    if (args.newName === "__malformed__") {
                        return { folders: "not-an-array", movedEntityCount: -1 };
                    }
                    assert.deepEqual(args, {
                        newName: "initiatives",
                        oldRelativePath: "projects",
                    });
                    return renamedPayload;
                }
                if (command === "plugin_rename_folder") {
                    assert.deepEqual(args, {
                        newName: "initiatives",
                        oldRelativePath: "projects",
                        pluginId: "app-base",
                    });
                    return renamedPayload;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init = {}) => {
            const routePath = new URL(url).pathname;
            const parsedBody = init.body ? JSON.parse(init.body) : null;
            if (routePath === "/api/folders/rename" && init.method === "POST") {
                if (parsedBody.newName === "templates") {
                    return {
                        ok: false,
                        status: 409,
                        async json() {
                            return {
                                code: "folder_already_exists",
                                message: "A folder with that name already exists in this location.",
                            };
                        },
                    };
                }
                if (parsedBody.newName === "README") {
                    return {
                        ok: false,
                        status: 409,
                        async json() {
                            return {
                                code: "target_path_is_file",
                                message: "A file with that name already exists in this location.",
                            };
                        },
                    };
                }
                if (parsedBody.newName === "__malformed__") {
                    return {
                        ok: true,
                        async json() {
                            return { folders: "not-an-array", movedEntityCount: -1 };
                        },
                    };
                }
                assert.deepEqual(parsedBody, {
                    newName: "initiatives",
                    oldRelativePath: "projects",
                });
                return { ok: true, async json() { return renamedPayload; } };
            }
            if (routePath === "/api/plugins/folders/rename" && init.method === "POST") {
                assert.deepEqual(parsedBody, {
                    newName: "initiatives",
                    oldRelativePath: "projects",
                    pluginId: "app-base",
                });
                return { ok: true, async json() { return renamedPayload; } };
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${routePath}`);
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        const directRenamed = await adapter.renameFolder("projects", "initiatives");
        assert.deepEqual(directRenamed, renamedPayload);

        const pluginRenamed = await adapter.pluginRenameFolder("app-base", "projects", "initiatives");
        assert.deepEqual(pluginRenamed, renamedPayload);

        const calledRenamed = await adapter.call("plugin_rename_folder", {
            newName: "initiatives",
            oldRelativePath: "projects",
            pluginId: "app-base",
        });
        assert.deepEqual(calledRenamed, renamedPayload);

        await assert.rejects(
            () =>
                adapter.call("rename_folder", {
                    newName: "initiatives",
                    oldRelativePath: "projects",
                }),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
        await assert.rejects(
            () => adapter.renameFolder("projects", "templates"),
            (error) =>
                error instanceof TransportError && error.code === "folder_already_exists"
        );
        await assert.rejects(
            () => adapter.renameFolder("projects", "README"),
            (error) =>
                error instanceof TransportError && error.code === "target_path_is_file"
        );
        await assert.rejects(
            () => adapter.renameFolder("projects", "__malformed__"),
            (error) => error instanceof TransportError && error.code === "invalid_response"
        );
    }
});

test("Tauri transport resolves stratomicon-plugin origin for Android, Windows, HTTPS tauri.localhost, and Linux", () => {
    const tauriStub = {
        core: {
            async invoke() {
                return null;
            },
        },
    };

    const androidTransport = createTauriTransport(tauriStub, {
        location: { hostname: "tauri.localhost", protocol: "http:" },
        navigator: {
            userAgent:
                "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
        },
    });
    assert.equal(
        androidTransport.resolvePluginAssetUrl("app-docs", "ui/app-docs.js"),
        "http://stratomicon-plugin.localhost/plugins/app-docs/ui/app-docs.js"
    );
    assert.equal(
        androidTransport.resolveSandboxFrameUrl(),
        "http://stratomicon-plugin.localhost/sandbox"
    );
    assert.equal(
        androidTransport.resolveVaultFileUrl("docs/manual.pdf"),
        "http://stratomicon-plugin.localhost/vault/docs/manual.pdf"
    );

    const androidUaOnlyTransport = createTauriTransport(tauriStub, {
        navigator: {
            userAgent: "Mozilla/5.0 (Linux; Android 14; Generic) AppleWebKit/537.36",
        },
    });
    assert.equal(
        androidUaOnlyTransport.resolvePluginAssetUrl("app-log", "ui/app-log.js"),
        "http://stratomicon-plugin.localhost/plugins/app-log/ui/app-log.js"
    );
    assert.equal(
        androidUaOnlyTransport.resolveSandboxFrameUrl(),
        "http://stratomicon-plugin.localhost/sandbox"
    );

    const httpsTauriTransport = createTauriTransport(tauriStub, {
        location: { hostname: "tauri.localhost", protocol: "https:" },
        navigator: {
            userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
        },
    });
    assert.equal(
        httpsTauriTransport.resolvePluginAssetUrl("pdf", "ui/pdf-viewer.js"),
        "https://stratomicon-plugin.localhost/plugins/pdf/ui/pdf-viewer.js"
    );
    assert.equal(
        httpsTauriTransport.resolveSandboxFrameUrl(),
        "https://stratomicon-plugin.localhost/sandbox"
    );

    const windowsTransport = createTauriTransport(tauriStub, {
        navigator: {
            userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
    });
    assert.equal(
        windowsTransport.resolvePluginAssetUrl("app-docs", "ui/app-docs.js"),
        "http://stratomicon-plugin.localhost/plugins/app-docs/ui/app-docs.js"
    );
    assert.equal(
        windowsTransport.resolveSandboxFrameUrl(),
        "http://stratomicon-plugin.localhost/sandbox"
    );

    const linuxTransport = createTauriTransport(tauriStub, {
        location: { hostname: "localhost", protocol: "tauri:" },
        navigator: {
            userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15",
        },
    });
    assert.equal(
        linuxTransport.resolvePluginAssetUrl("app-docs", "ui/app-docs.js"),
        "stratomicon-plugin://localhost/plugins/app-docs/ui/app-docs.js"
    );
    assert.equal(
        linuxTransport.resolveSandboxFrameUrl(),
        "stratomicon-plugin://localhost/sandbox"
    );

    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl() {
            return new Response("{}", { status: 200 });
        },
    });
    assert.equal(
        httpTransport.resolveSandboxFrameUrl,
        undefined,
        "HTTP transport must omit resolveSandboxFrameUrl so browser mode uses blob fallback"
    );
});

test("Transport adapters enforce parity for plugin-scoped file, sync-rules, config-remove, and WASM admin blocklist", async () => {
    const syncPayload = {
        pluginId: "pdf",
        rules: {
            memoryAuthority: "disk_first",
            onConflict: "keep_both",
            strategy: "binary_atomic",
            watchExternalChanges: "reload",
        },
    };
    const expectedRevision = computeFakeRevision("Initial");
    const filePayload = {
        bytesBase64: "JVBERi0xLjc=",
        fileName: "manual.pdf",
        mimeType: "application/pdf",
        relativePath: "docs/manual.pdf",
        revision: computeFakeRevision("JVBERi0xLjc="),
        sizeBytes: 8,
    };
    const savedPayload = {
        content: "Updated",
        fileName: "notes.txt",
        kind: "raw_text",
        relativePath: "notes.txt",
        revision: computeFakeRevision("Updated"),
        sizeBytes: 7,
    };

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                if (command === "plugin_get_sync_rules_for") {
                    assert.deepEqual(args, { pluginId: "pdf", relativePath: "docs/manual.pdf" });
                    return syncPayload;
                }
                if (command === "plugin_read_vault_file_base64") {
                    assert.deepEqual(args, { pluginId: "pdf", relativePath: "docs/manual.pdf" });
                    return filePayload;
                }
                if (command === "plugin_save_raw_text_file") {
                    assert.deepEqual(args, {
                        content: "Updated",
                        expectedRevision,
                        pluginId: "app-base",
                        relativePath: "notes.txt",
                    });
                    return savedPayload;
                }
                if (command === "plugin_settings_remove") {
                    assert.deepEqual(args, {
                        request: {
                            bucket: "device",
                            key: "show_line_numbers",
                            pluginId: "app-docs",
                            scope: { kind: "global", name: "editor" },
                        },
                    });
                    return {
                        bucket: "device",
                        bucketEntries: {},
                        effectiveEntries: {},
                        scope: { kind: "global", name: "editor" },
                    };
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            const parsedUrl = new URL(url);
            const parsedBody = init.body ? JSON.parse(init.body) : null;
            if (parsedUrl.pathname === "/api/plugins/sync-rules" && init.method === "POST") {
                assert.deepEqual(parsedBody, {
                    pluginId: "pdf",
                    relativePath: "docs/manual.pdf",
                });
                return { ok: true, async json() { return syncPayload; } };
            }
            if (parsedUrl.pathname === "/api/plugins/files/read-base64" && init.method === "POST") {
                assert.deepEqual(parsedBody, {
                    pluginId: "pdf",
                    relativePath: "docs/manual.pdf",
                });
                return { ok: true, async json() { return filePayload; } };
            }
            if (parsedUrl.pathname === "/api/plugins/files/save-raw-text" && init.method === "POST") {
                assert.deepEqual(parsedBody, {
                    content: "Updated",
                    expectedRevision,
                    pluginId: "app-base",
                    relativePath: "notes.txt",
                });
                return { ok: true, async json() { return savedPayload; } };
            }
            if (parsedUrl.pathname === "/api/plugins/settings/remove" && init.method === "POST") {
                assert.deepEqual(parsedBody, {
                    bucket: "device",
                    key: "show_line_numbers",
                    pluginId: "app-docs",
                    scope: { kind: "global", name: "editor" },
                });
                return {
                    ok: true,
                    async json() {
                        return {
                            bucket: "device",
                            bucketEntries: {},
                            effectiveEntries: {},
                            scope: { kind: "global", name: "editor" },
                        };
                    },
                };
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${parsedUrl.pathname}`);
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        assert.deepEqual(
            await adapter.pluginGetSyncRulesFor("pdf", "docs/manual.pdf"),
            syncPayload
        );
        assert.deepEqual(
            await adapter.call("plugin_get_sync_rules_for", {
                pluginId: "pdf",
                relativePath: "docs/manual.pdf",
            }),
            syncPayload
        );
        assert.deepEqual(
            await adapter.pluginReadVaultFileBase64("pdf", "docs/manual.pdf"),
            filePayload
        );
        assert.deepEqual(
            await adapter.call("plugin_read_vault_file_base64", {
                pluginId: "pdf",
                relativePath: "docs/manual.pdf",
            }),
            filePayload
        );
        assert.deepEqual(
            await adapter.pluginSaveRawTextFile("app-base", "notes.txt", "Updated", expectedRevision),
            savedPayload
        );
        assert.deepEqual(
            await adapter.call("plugin_save_raw_text_file", {
                content: "Updated",
                expectedRevision,
                pluginId: "app-base",
                relativePath: "notes.txt",
            }),
            savedPayload
        );
        const removedSnapshot = await adapter.pluginSettingsRemove({
            bucket: "device",
            key: "show_line_numbers",
            pluginId: "app-docs",
            scope: { kind: "global", name: "editor" },
        });
        assert.deepEqual(
            {
                bucket: removedSnapshot.bucket,
                bucketEntries: { ...removedSnapshot.bucketEntries },
                effectiveEntries: { ...removedSnapshot.effectiveEntries },
                scope: removedSnapshot.scope,
            },
            {
                bucket: "device",
                bucketEntries: {},
                effectiveEntries: {},
                scope: { kind: "global", name: "editor" },
            }
        );

        await assert.rejects(
            () => adapter.call("set_global_wasm_enabled", { enabled: true }),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
        await assert.rejects(
            () => adapter.call("set_plugin_wasm_approval", { approved: true, pluginId: "tiertask" }),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }
});

test("Transport adapters enforce parity for trimMemory and keep it blocked from plugin call()", async () => {
    const trimReport = {
        clearedWasmModules: 3,
        trimmedIndex: true,
    };

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command) {
                if (command === "trim_memory") {
                    return trimReport;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            const parsedUrl = new URL(url);
            if (parsedUrl.pathname === "/api/runtime/trim-memory" && init.method === "POST") {
                return {
                    ok: true,
                    async json() {
                        return trimReport;
                    },
                };
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${parsedUrl.pathname}`);
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        assert.deepEqual(await adapter.trimMemory(), trimReport);
        await assert.rejects(
            () => adapter.call("trim_memory", {}),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }

    const malformedTauri = createTauriTransport({
        core: {
            async invoke() {
                return { clearedWasmModules: -1, trimmedIndex: true };
            },
        },
    });
    await assert.rejects(
        () => malformedTauri.trimMemory(),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );
});

test("Transport adapters enforce parity for writeClipboardText and keep it blocked from plugin call()", async () => {
    const writtenPayloads = [];
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, payload) {
                if (command === "write_clipboard_text") {
                    writtenPayloads.push(payload);
                    return null;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            throw new Error(`Unexpected HTTP call: ${init.method} ${url}`);
        },
    });

    assert.equal(await tauriAdapter.writeClipboardText("fn main() {}\n"), true);
    assert.deepEqual(writtenPayloads, [{ text: "fn main() {}\n" }]);
    assert.equal(await httpAdapter.writeClipboardText("fn main() {}\n"), false);

    for (const adapter of [tauriAdapter, httpAdapter]) {
        await assert.rejects(
            () => adapter.writeClipboardText(/** @type {any} */ (42)),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_text"
        );
        await assert.rejects(
            () => adapter.writeClipboardText("bad\0nul"),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_text"
        );
        await assert.rejects(
            () => adapter.writeClipboardText("bad\uD800surrogate"),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_text"
        );
        await assert.rejects(
            () => adapter.writeClipboardText("x".repeat(1_048_577)),
            (error) => error instanceof TransportError && error.code === "clipboard_text_too_large"
        );
        await assert.rejects(
            () => adapter.call("write_clipboard_text", { text: "blocked" }),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }
    assert.equal(writtenPayloads.length, 1, "Invalid clipboard payloads must fail before Tauri IPC");
});

test("Transport adapters enforce parity for writeClipboardFiles and keep it blocked from plugin call()", async () => {
    const writtenPayloads = [];
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, payload) {
                if (command === "write_clipboard_files") {
                    writtenPayloads.push(payload);
                    return null;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            throw new Error(`Unexpected HTTP call: ${init.method} ${url}`);
        },
    });

    const samplePaths = ["/home/alice/docs/report.pdf", "C:\\Users\\alice\\photo.png"];
    assert.equal(await tauriAdapter.writeClipboardFiles(samplePaths), true);
    assert.deepEqual(writtenPayloads, [{ paths: samplePaths }]);
    assert.equal(await httpAdapter.writeClipboardFiles(samplePaths), false);

    for (const adapter of [tauriAdapter, httpAdapter]) {
        await assert.rejects(
            () => adapter.writeClipboardFiles(/** @type {any} */ ("/home/alice/a.txt")),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_files"
        );
        await assert.rejects(
            () => adapter.writeClipboardFiles([]),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_files"
        );
        await assert.rejects(
            () => adapter.writeClipboardFiles(["relative/file.txt"]),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_files"
        );
        await assert.rejects(
            () => adapter.writeClipboardFiles(["/tmp/bad\0nul.txt"]),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_files"
        );
        await assert.rejects(
            () => adapter.writeClipboardFiles(["/tmp/../secret.txt"]),
            (error) => error instanceof TransportError && error.code === "invalid_clipboard_files"
        );
        await assert.rejects(
            () => adapter.call("write_clipboard_files", { paths: samplePaths }),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }
    assert.equal(writtenPayloads.length, 1, "Invalid clipboard file lists must fail before Tauri IPC");
});

test("Transport adapters enforce parity for workspace state endpoints and block host-only routes from call()", async () => {
    const sampleSnapshot = {
        enabled: true,
        plugins: {
            "app-base": {
                data: { split: false },
                updatedUtc: "2026-12-21T10:00:00Z",
                version: 1,
            },
        },
        shell: {
            data: { activeViewportId: "nom-workspace" },
            updatedUtc: "2026-12-21T10:00:00Z",
            version: 1,
        },
        vaultEpoch: 3,
        vaultId: "8pQr2mK4nV",
    };
    const pluginEntry = sampleSnapshot.plugins["app-base"];

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, payload) {
                switch (command) {
                    case "get_workspace_state":
                        return sampleSnapshot;
                    case "save_shell_workspace_state":
                        assert.equal(payload.version, 1);
                        return { saved: true };
                    case "save_workspace_state_batch":
                        assert.equal(payload.update.expectedVaultEpoch, 3);
                        return { saved: true };
                    case "clear_workspace_state":
                        return { saved: true };
                    case "plugin_get_workspace_state":
                        assert.equal(payload.pluginId, "app-base");
                        return pluginEntry;
                    case "plugin_save_workspace_state":
                        assert.equal(payload.pluginId, "app-base");
                        assert.equal(payload.version, 1);
                        return { saved: true };
                    case "plugin_clear_workspace_state":
                        assert.equal(payload.pluginId, "app-base");
                        return { saved: true };
                    default:
                        throw new Error(`Unexpected Tauri command: ${command}`);
                }
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            const parsedUrl = new URL(url);
            const okJson = (value) => ({
                ok: true,
                async json() {
                    return value;
                },
            });
            if (parsedUrl.pathname === "/api/workspace-state" && init.method === "GET") {
                return okJson(sampleSnapshot);
            }
            if (parsedUrl.pathname === "/api/workspace-state/shell" && init.method === "POST") {
                return okJson({ saved: true });
            }
            if (parsedUrl.pathname === "/api/workspace-state/batch" && init.method === "POST") {
                return okJson({ saved: true });
            }
            if (parsedUrl.pathname === "/api/workspace-state/clear" && init.method === "POST") {
                return okJson({ saved: true });
            }
            if (
                parsedUrl.pathname === "/api/plugins/workspace-state/get" &&
                init.method === "POST"
            ) {
                return okJson(pluginEntry);
            }
            if (
                parsedUrl.pathname === "/api/plugins/workspace-state/save" &&
                init.method === "POST"
            ) {
                return okJson({ saved: true });
            }
            if (
                parsedUrl.pathname === "/api/plugins/workspace-state/clear" &&
                init.method === "POST"
            ) {
                return okJson({ saved: true });
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${parsedUrl.pathname}`);
        },
    });

    const tauriSnapshot = await tauriAdapter.getWorkspaceState();
    const httpSnapshot = await httpAdapter.getWorkspaceState();
    assert.deepEqual(tauriSnapshot, httpSnapshot);
    assert.equal(Object.getPrototypeOf(tauriSnapshot.plugins), null);
    assert.deepEqual({ ...tauriSnapshot.plugins }, sampleSnapshot.plugins);
    assert.deepEqual(tauriSnapshot.shell, sampleSnapshot.shell);

    for (const adapter of [tauriAdapter, httpAdapter]) {
        assert.deepEqual(
            await adapter.saveShellWorkspaceState(1, { activeViewportId: "nom-workspace" }, 3),
            { saved: true }
        );
        assert.deepEqual(
            await adapter.saveWorkspaceStateBatch({
                expectedVaultEpoch: 3,
                plugins: { "app-base": { data: { split: false }, version: 1 } },
                shell: { data: { activeViewportId: "nom-workspace" }, version: 1 },
            }),
            { saved: true }
        );
        assert.deepEqual(await adapter.clearWorkspaceState(), { saved: true });
        assert.deepEqual(await adapter.pluginGetWorkspaceState("app-base"), pluginEntry);
        assert.deepEqual(
            await adapter.pluginSaveWorkspaceState("app-base", 1, { split: false }, 3),
            { saved: true }
        );
        assert.deepEqual(await adapter.pluginClearWorkspaceState("app-base", 3), { saved: true });
        assert.deepEqual(
            await adapter.call("plugin_get_workspace_state", { pluginId: "app-base" }),
            pluginEntry
        );
        for (const hostOnly of [
            "get_workspace_state",
            "save_shell_workspace_state",
            "save_workspace_state_batch",
            "clear_workspace_state",
        ]) {
            await assert.rejects(
                () => adapter.call(hostOnly, {}),
                (error) => error instanceof TransportError && error.code === "unknown_command"
            );
        }
    }

    // Window close requested subscription parity + HTTP keepalive forwarding within size bounds.
    const registeredChannels = new Map();
    const closeTauri = createTauriTransport({
        core: { async invoke() { return null; } },
        event: {
            async listen(channel, callback) {
                registeredChannels.set(channel, callback);
                return () => registeredChannels.delete(channel);
            },
        },
    });
    let closeRequestedCount = 0;
    const unsubscribeClose = closeTauri.subscribeWindowCloseRequested(() => {
        closeRequestedCount += 1;
    });
    await Promise.resolve();
    assert.ok(
        registeredChannels.has("stratomicon://window-close-requested"),
        "Tauri adapter must subscribe to stratomicon://window-close-requested"
    );
    registeredChannels.get("stratomicon://window-close-requested")({});
    assert.equal(closeRequestedCount, 1);
    unsubscribeClose();
    assert.equal(registeredChannels.has("stratomicon://window-close-requested"), false);

    const observedWindowStates = [];
    const unsubscribeWindowState = closeTauri.subscribeWindowStateChanged((windowState) => {
        observedWindowStates.push(windowState);
    });
    await Promise.resolve();
    assert.ok(
        registeredChannels.has("stratomicon://window-state-changed"),
        "Tauri adapter must subscribe to stratomicon://window-state-changed"
    );
    registeredChannels.get("stratomicon://window-state-changed")({
        payload: {
            available: true,
            decorated: false,
            frameMode: "custom",
            maximized: true,
            platform: "windows",
        },
    });
    assert.deepEqual(observedWindowStates, [
        {
            available: true,
            decorated: false,
            frameMode: "custom",
            fullscreen: false,
            maximized: true,
            platform: "windows",
        },
    ]);
    unsubscribeWindowState();
    assert.equal(registeredChannels.has("stratomicon://window-state-changed"), false);

    const observedKeepalive = [];
    const keepaliveHttp = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(_url, init = {}) {
            observedKeepalive.push(Boolean(init.keepalive));
            return { ok: true, async json() { return { saved: true }; } };
        },
    });
    const httpCloseUnsub = keepaliveHttp.subscribeWindowCloseRequested(() => {});
    assert.equal(typeof httpCloseUnsub, "function");
    httpCloseUnsub();
    const httpWindowStateUnsub = keepaliveHttp.subscribeWindowStateChanged(() => {});
    assert.equal(typeof httpWindowStateUnsub, "function");
    httpWindowStateUnsub();
    await keepaliveHttp.saveWorkspaceStateBatch(
        { expectedVaultEpoch: 1, shell: { data: { small: true }, version: 1 } },
        { keepalive: true }
    );
    await keepaliveHttp.saveWorkspaceStateBatch(
        {
            expectedVaultEpoch: 1,
            shell: { data: { large: "x".repeat(65_000) }, version: 1 },
        },
        { keepalive: true }
    );
    assert.deepEqual(
        observedKeepalive,
        [true, false],
        "HTTP transport must pass keepalive for unload payloads <= 60 KiB and omit it for oversized payloads"
    );
});

test("resolvePluginAssetUrl rejects traversal and invalid plugin IDs on both Tauri and HTTP transports", () => {
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke() {
                return null;
            },
        },
    });
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async () => {
            throw new Error("Unexpected network request");
        },
    });

    const invalidPluginIds = [
        "",
        "..",
        "../vault",
        "../../etc",
        "app/base",
        "App-Base",
        "1plugin",
        "bad_id",
        "a".repeat(33),
        null,
        undefined,
    ];

    for (const adapter of [tauriAdapter, httpAdapter]) {
        for (const badPluginId of invalidPluginIds) {
            assert.throws(
                () => adapter.resolvePluginAssetUrl(/** @type {any} */ (badPluginId), "ui/app.js"),
                (error) =>
                    error instanceof TransportError &&
                    error.code === "invalid_request" &&
                    error.transportKind === adapter.kind,
                `${adapter.kind} must reject invalid pluginId: ${String(badPluginId)}`
            );
        }

        // Valid boundary plugin IDs (1 char and 32 chars) still resolve cleanly; bad asset paths return null.
        assert.ok(adapter.resolvePluginAssetUrl("a", "ui/entry.js")?.endsWith("/ui/entry.js"));
        assert.ok(
            adapter.resolvePluginAssetUrl("a".repeat(32), "ui/entry.js")?.endsWith("/ui/entry.js")
        );
        assert.equal(adapter.resolvePluginAssetUrl("app-base", "../escape.nom"), null);
    }
});

test("normalizeIndexStats uses null-prototype map and strips prototype-pollution directive keys", () => {
    const poisonedCounts = JSON.parse(
        '{"__proto__":1,"constructor":2,"prototype":3,"document":4,"task":2}'
    );
    const normalized = normalizeIndexStats(
        {
            blockCount: 10,
            brokenLinkCount: 0,
            entityCount: 6,
            entityCountsByDirective: poisonedCounts,
            linkCount: 3,
        },
        "http"
    );

    assert.equal(
        Object.getPrototypeOf(normalized.entityCountsByDirective),
        null,
        "entityCountsByDirective must have null prototype"
    );
    assert.equal(Object.hasOwn(normalized.entityCountsByDirective, "__proto__"), false);
    assert.equal(Object.hasOwn(normalized.entityCountsByDirective, "constructor"), false);
    assert.equal(Object.hasOwn(normalized.entityCountsByDirective, "prototype"), false);
    assert.equal(normalized.entityCountsByDirective.document, 4);
    assert.equal(normalized.entityCountsByDirective.task, 2);

    const emptyNormalized = normalizeIndexStats(
        {
            blockCount: 0,
            brokenLinkCount: 0,
            entityCount: 0,
            entityCountsByDirective: null,
            linkCount: 0,
        },
        "tauri"
    );
    assert.equal(Object.getPrototypeOf(emptyNormalized.entityCountsByDirective), null);
    assert.deepEqual(Object.keys(emptyNormalized.entityCountsByDirective), []);
});

test("HTTP SSE handles chunk-split CRLF frame delimiters and closes cleanly on buffer overflow", async () => {
    const encoder = new TextEncoder();
    const firstEnvelope = {
        event: { entityId: "1eNtItYa01", type: "entity_updated" },
        seq: 11,
        source: "api",
        vaultEpoch: 1,
    };
    const secondEnvelope = {
        event: { entityId: "2eNtItYb02", type: "entity_updated" },
        seq: 12,
        source: "api",
        vaultEpoch: 1,
    };

    // Part A: Split CRLFCRLF right between \r and \n across chunks.
    const splitChunks = [
        `data: ${JSON.stringify(firstEnvelope)}\r\n\r`,
        `\ndata: ${JSON.stringify(secondEnvelope)}\r`,
        "\n\r\n",
    ];
    let splitChunkIndex = 0;
    const splitHttp = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (_url, init) => ({
            body: {
                getReader() {
                    return {
                        async cancel() {},
                        async read() {
                            if (splitChunkIndex < splitChunks.length) {
                                const text = splitChunks[splitChunkIndex];
                                splitChunkIndex += 1;
                                return { done: false, value: encoder.encode(text) };
                            }
                            return new Promise((resolve) => {
                                if (init.signal?.aborted) {
                                    resolve({ done: true, value: undefined });
                                    return;
                                }
                                init.signal?.addEventListener(
                                    "abort",
                                    () => resolve({ done: true, value: undefined }),
                                    { once: true }
                                );
                            });
                        },
                    };
                },
            },
            ok: true,
        }),
    });

    const receivedSplit = [];
    const unsubscribeSplit = splitHttp.subscribeEvents(
        (envelope) => {
            receivedSplit.push(envelope);
        },
        { retryDelayMs: 500 }
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    unsubscribeSplit();
    assert.deepEqual(
        receivedSplit,
        [firstEnvelope, secondEnvelope],
        "SSE parser must assemble frames whose CRLF delimiters split across chunks"
    );

    // Part B: Unbounded frame exceeding 1 MiB must cancel reader and abort without unbounded growth.
    let overflowReaderCancelled = false;
    let overflowSignalAborted = false;
    let overflowChunkCount = 0;
    const oversizedChunk = new Uint8Array(600_000).fill(0x61);
    const overflowHttp = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (_url, init) => {
            init.signal?.addEventListener(
                "abort",
                () => {
                    overflowSignalAborted = true;
                },
                { once: true }
            );
            return {
                body: {
                    getReader() {
                        return {
                            async cancel() {
                                overflowReaderCancelled = true;
                            },
                            async read() {
                                if (overflowChunkCount < 3) {
                                    overflowChunkCount += 1;
                                    return { done: false, value: oversizedChunk };
                                }
                                return { done: true, value: undefined };
                            },
                        };
                    },
                },
                ok: true,
            };
        },
    });

    const overflowEvents = [];
    const unsubscribeOverflow = overflowHttp.subscribeEvents(
        (envelope) => {
            overflowEvents.push(envelope);
        },
        { retryDelayMs: 1000 }
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    unsubscribeOverflow();
    assert.equal(overflowEvents.length, 0);
    assert.equal(
        overflowReaderCancelled,
        true,
        "SSE reader must be cancelled immediately when pending buffer exceeds MAX_SSE_BUFFER_BYTES"
    );
    assert.equal(
        overflowSignalAborted,
        true,
        "SSE fetch AbortController must abort when pending buffer exceeds MAX_SSE_BUFFER_BYTES"
    );
});

test("Tauri event subscriptions release acquired unlisteners on synchronous listen throw and isolate handler errors", async () => {
    // Part A: Sync unlisteners acquired before a later synchronous listen() throw are released immediately.
    const activeSyncChannels = new Set();
    const syncThrowingTauri = createTauriTransport({
        core: { async invoke() { return null; } },
        event: {
            listen(channel) {
                if (channel === "tauri://drag-drop") {
                    throw new Error("Simulated synchronous Tauri listen failure");
                }
                activeSyncChannels.add(channel);
                return () => {
                    activeSyncChannels.delete(channel);
                };
            },
        },
    });

    const disposeSync = syncThrowingTauri.subscribeExternalFileDrop(() => {});
    assert.equal(typeof disposeSync, "function");
    assert.equal(
        activeSyncChannels.size,
        0,
        "already-acquired sync unlisteners must be called immediately when a later listen() throws"
    );
    disposeSync();

    // Part B: Async unlisteners whose promises settle after a later synchronous listen() throw are also released.
    const activeAsyncChannels = new Set();
    const asyncThrowingTauri = createTauriTransport({
        core: { async invoke() { return null; } },
        event: {
            listen(channel) {
                if (channel === "tauri://drag-drop") {
                    throw new Error("Simulated synchronous Tauri listen failure");
                }
                activeAsyncChannels.add(channel);
                return Promise.resolve(() => {
                    activeAsyncChannels.delete(channel);
                });
            },
        },
    });

    const disposeAsync = asyncThrowingTauri.subscribeExternalFileDrop(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
        activeAsyncChannels.size,
        0,
        "already-started async unlisteners must be released on settlement when a later listen() throws"
    );
    disposeAsync();

    // Part C: User handler exceptions are isolated for both external file drop and window close listeners.
    const registered = new Map();
    const healthyTauri = createTauriTransport({
        core: { async invoke() { return null; } },
        event: {
            async listen(channel, callback) {
                registered.set(channel, callback);
                return () => {
                    registered.delete(channel);
                };
            },
        },
    });

    let dropCalls = 0;
    const unsubDrop = healthyTauri.subscribeExternalFileDrop(() => {
        dropCalls += 1;
        if (dropCalls === 1) {
            throw new Error("Drop handler failure");
        }
    });
    let closeCalls = 0;
    const unsubClose = healthyTauri.subscribeWindowCloseRequested(() => {
        closeCalls += 1;
        if (closeCalls === 1) {
            throw new Error("Close handler failure");
        }
    });
    await Promise.resolve();

    assert.doesNotThrow(() => {
        registered.get("tauri://drag-drop")({ payload: { paths: ["/tmp/a.txt"], position: { x: 1, y: 2 } } });
        registered.get("tauri://drag-drop")({ payload: { paths: ["/tmp/b.txt"], position: { x: 3, y: 4 } } });
    });
    assert.equal(dropCalls, 2);

    assert.doesNotThrow(() => {
        registered.get("stratomicon://window-close-requested")({});
        registered.get("stratomicon://window-close-requested")({});
    });
    assert.equal(closeCalls, 2);

    unsubDrop();
    unsubClose();
    assert.equal(registered.size, 0);
});

test("HTTP transport provides subscribeExternalFileDrop no-op parity and blocks it from plugin call()", async () => {
    let fetchCount = 0;
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async () => {
            fetchCount += 1;
            throw new Error("Unexpected HTTP fetch");
        },
    });
    const tauriAdapter = createTauriTransport({
        core: { async invoke() { return null; } },
    });

    assert.equal(typeof httpAdapter.subscribeExternalFileDrop, "function");
    const unsubscribe = httpAdapter.subscribeExternalFileDrop(() => {});
    assert.equal(typeof unsubscribe, "function");
    unsubscribe();
    assert.equal(fetchCount, 0);

    for (const adapter of [tauriAdapter, httpAdapter]) {
        await assert.rejects(
            () => adapter.call("subscribe_external_file_drop", {}),
            (error) => error instanceof TransportError && error.code === "unknown_command"
        );
    }
});

test("transport parity: Tauri IPC and HTTP adapters forward expectedRevision and preserve revision_conflict details", async () => {
    const rev1 = computeFakeRevision("rev1");
    const rev2 = computeFakeRevision("rev2");
    const tauriRecorded = [];
    const httpRecorded = [];

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriRecorded.push({ args, command });
                if (command === "save_entity") {
                    throw {
                        code: "revision_conflict",
                        currentRevision: rev2,
                        expectedRevision: args.expectedRevision,
                        message: "Entity changed on disk since it was last read.",
                    };
                }
                if (command === "save_raw_text_file") {
                    throw {
                        code: "revision_conflict",
                        currentRevision: null,
                        expectedRevision: args.expectedRevision,
                        message: "File was deleted outside the editor.",
                    };
                }
                throw new Error(`Unexpected command: ${command}`);
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            const routePath = new URL(url).pathname;
            const parsedBody = init.body ? JSON.parse(init.body) : null;
            httpRecorded.push({ body: parsedBody, routePath });
            if (routePath === "/api/entities/save") {
                return {
                    ok: false,
                    status: 409,
                    async json() {
                        return {
                            code: "revision_conflict",
                            currentRevision: rev2,
                            expectedRevision: parsedBody.expectedRevision,
                            message: "Entity changed on disk since it was last read.",
                        };
                    },
                };
            }
            if (routePath === "/api/files/save-raw-text") {
                return {
                    ok: false,
                    status: 409,
                    async json() {
                        return {
                            code: "revision_conflict",
                            currentRevision: null,
                            expectedRevision: parsedBody.expectedRevision,
                            message: "File was deleted outside the editor.",
                        };
                    },
                };
            }
            throw new Error(`Unexpected route: ${routePath}`);
        },
    });

    const dummyFile = {
        deleted: [],
        entity: {
            blocks: [],
            directive: "document",
            fields: [],
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-06T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    for (const adapter of [tauriAdapter, httpAdapter]) {
        await assert.rejects(
            () => adapter.saveEntity(dummyFile, rev1),
            (error) =>
                error instanceof TransportError &&
                error.code === "revision_conflict" &&
                error.expectedRevision === rev1 &&
                error.currentRevision === rev2
        );
        await assert.rejects(
            () => adapter.saveRawTextFile("notes.txt", "stale", rev1),
            (error) =>
                error instanceof TransportError &&
                error.code === "revision_conflict" &&
                error.expectedRevision === rev1 &&
                error.currentRevision === null
        );
    }

    assert.equal(tauriRecorded[0].args.expectedRevision, rev1);
    assert.equal(httpRecorded[0].body.expectedRevision, rev1);
    assert.equal(tauriRecorded[1].args.expectedRevision, rev1);
    assert.equal(httpRecorded[1].body.expectedRevision, rev1);
});

test("transport adapters maintain exact parity for getIndexHealth, repairIndex, and index_health_changed events", async () => {
    const dirtyHealth = {
        dirtyPaths: ["notes/Alpha.nom"],
        dirtyPrefixes: [],
        fullRebuildRequired: false,
        lastError: "SQLite index write failed: constraint failed",
        recoveryRequired: true,
        revision: 3,
        status: "dirty",
    };
    const repairedReport = {
        action: "single_file_repair",
        health: {
            dirtyPaths: [],
            dirtyPrefixes: [],
            fullRebuildRequired: false,
            lastError: null,
            recoveryRequired: false,
            revision: 4,
            status: "current",
        },
        repairedPaths: ["notes/Alpha.nom"],
        stats: {
            blockCount: 2,
            brokenLinkCount: 0,
            entityCount: 1,
            entityCountsByDirective: Object.assign(Object.create(null), { document: 1 }),
            indexStatus: "current",
            linkCount: 0,
        },
    };
    const healthEnvelope = {
        event: {
            health: dirtyHealth,
            type: "index_health_changed",
        },
        seq: 19,
        source: "core",
        vaultEpoch: 2,
    };

    let tauriEventHandler = null;
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                if (command === "get_index_health") {
                    assert.equal(args, undefined);
                    return dirtyHealth;
                }
                if (command === "repair_index") {
                    assert.deepEqual(args, { forceRebuild: false });
                    return repairedReport;
                }
                if (command === "replay_core_events") {
                    return { events: [healthEnvelope], gapDetected: false, latestSeq: 19, vaultEpoch: 2 };
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
        event: {
            async listen(name, handler) {
                assert.equal(name, "stratomicon://core-event");
                tauriEventHandler = handler;
                return () => {};
            },
        },
    });

    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            const routePath = new URL(url).pathname;
            const parsedBody = init.body ? JSON.parse(init.body) : null;
            if (routePath === "/api/index/health" && (!init.method || init.method === "GET")) {
                return { ok: true, async json() { return dirtyHealth; } };
            }
            if (routePath === "/api/index/repair" && init.method === "POST") {
                assert.deepEqual(parsedBody, { forceRebuild: false });
                return { ok: true, async json() { return repairedReport; } };
            }
            throw new Error(`Unexpected HTTP call: ${init.method} ${routePath}`);
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        const health = await adapter.getIndexHealth();
        assert.deepEqual(health, dirtyHealth);

        const report = await adapter.repairIndex(false);
        assert.deepEqual(report, repairedReport);
    }

    const received = [];
    const unlisten = await tauriAdapter.subscribeEvents((envelope) => {
        received.push(envelope);
    });
    assert.equal(typeof tauriEventHandler, "function");
    tauriEventHandler({ payload: healthEnvelope });
    assert.deepEqual(received, [healthEnvelope]);
    unlisten();
});

test("plugin trust profile fields preserve Tauri IPC and HTTP parity and derive honest fallbacks for partial fixtures", async () => {
    const wirePlugins = [
        {
            active: true,
            codeAuditability: "declarative_data",
            enabled: true,
            executionModel: "declarative_only",
            id: "ext-decl",
            isolationLevel: "data_model_only",
            name: "Declarative",
            origin: "external",
            required: false,
            riskCategory: "declarative_only",
            riskLabel: "Low",
            riskLevel: "low",
            status: "active",
            trustRequirement: "minimal_data_only",
            ui: null,
            uiSlots: [],
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: true,
            codeAuditability: "inspectable_script",
            enabled: true,
            executionModel: "isolated_iframe_context",
            id: "ext-ui",
            isolationLevel: "iframe_sandbox",
            name: "External UI",
            origin: "external",
            required: false,
            riskCategory: "isolated_ui_context",
            riskLabel: "Medium (Sandboxed UI)",
            riskLevel: "medium",
            status: "active",
            trustRequirement: "explicit_user_trust",
            ui: { entry: "ui/app.js", styles: null, tagName: null },
            uiSlots: [],
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            id: "legacy-ext-ui-wasm",
            name: "Legacy partial fixture",
            origin: "external",
            riskLevel: "high",
            status: "pending_wasm_approval",
            ui: { entry: "ui/entry.js", styles: null, tagName: null },
            wasmDeclared: true,
            wasmMode: "optional",
        },
    ];

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command) {
                if (command === "list_plugins") {
                    return wirePlugins;
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url) {
            if (new URL(url).pathname === "/api/plugins") {
                return { ok: true, async json() { return wirePlugins; } };
            }
            throw new Error(`Unexpected HTTP URL: ${url}`);
        },
    });

    const tauriPlugins = await tauriAdapter.listPlugins();
    const httpPlugins = await httpAdapter.listPlugins();
    assert.deepEqual(tauriPlugins, httpPlugins);

    assert.equal(tauriPlugins[0].executionModel, "declarative_only");
    assert.equal(tauriPlugins[0].isolationLevel, "data_model_only");
    assert.equal(tauriPlugins[0].codeAuditability, "declarative_data");
    assert.equal(tauriPlugins[0].trustRequirement, "minimal_data_only");

    assert.equal(tauriPlugins[1].executionModel, "isolated_iframe_context");
    assert.equal(tauriPlugins[1].isolationLevel, "iframe_sandbox");
    assert.equal(tauriPlugins[1].codeAuditability, "inspectable_script");
    assert.equal(tauriPlugins[1].trustRequirement, "explicit_user_trust");

    assert.equal(tauriPlugins[2].executionModel, "isolated_iframe_context");
    assert.equal(tauriPlugins[2].isolationLevel, "iframe_sandbox");
    assert.equal(tauriPlugins[2].codeAuditability, "mixed_script_and_opaque_wasm");
    assert.equal(tauriPlugins[2].trustRequirement, "explicit_user_trust");
});

test("transport parity: createBinaryVaultFile, pluginCreateBinaryVaultFile, and Tauri-only pluginImportVaultFile", async () => {
    const sampleEntry = {
        createdAtMs: 1_700_000_000_000,
        entityDirective: null,
        entityId: null,
        fileName: "logo.webp",
        isHidden: false,
        isNom: false,
        mimeType: "image/webp",
        modifiedAtMs: 1_700_000_000_000,
        relativePath: "assets/images/logo.webp",
        sizeBytes: 4,
    };
    const tauriCalls = [];
    const httpCalls = [];

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriCalls.push({ args, command });
                return sampleEntry;
            },
        },
    });
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init) {
            httpCalls.push({
                body: init?.body ? JSON.parse(String(init.body)) : null,
                method: init?.method ?? "GET",
                pathname: new URL(String(url)).pathname,
            });
            return { ok: true, async json() { return sampleEntry; } };
        },
    });

    const tauriCreated = await tauriAdapter.createBinaryVaultFile("assets/images/logo.webp", "UklGRg==");
    const httpCreated = await httpAdapter.createBinaryVaultFile("assets/images/logo.webp", "UklGRg==");
    assert.deepEqual(tauriCreated, httpCreated);

    const tauriPluginCreated = await tauriAdapter.pluginCreateBinaryVaultFile(
        "app-media",
        "assets/images/logo.webp",
        "UklGRg=="
    );
    const httpPluginCreated = await httpAdapter.pluginCreateBinaryVaultFile(
        "app-media",
        "assets/images/logo.webp",
        "UklGRg=="
    );
    assert.deepEqual(tauriPluginCreated, httpPluginCreated);

    const tauriCallCreated = await tauriAdapter.call("plugin_create_binary_vault_file", {
        bytesBase64: "UklGRg==",
        pluginId: "app-media",
        relativePath: "assets/images/logo.webp",
    });
    assert.equal(tauriCallCreated.relativePath, "assets/images/logo.webp");

    const tauriImported = await tauriAdapter.pluginImportVaultFile(
        "app-media",
        "/tmp/photo.webp",
        "assets/images/logo.webp"
    );
    assert.equal(tauriImported.mimeType, "image/webp");
    assert.equal(tauriCalls.at(-1).command, "plugin_import_vault_file");

    await assert.rejects(
        () => httpAdapter.pluginImportVaultFile("app-media", "/tmp/photo.webp", "assets/images/logo.webp"),
        (error) => error instanceof TransportError && error.code === "external_open_unsupported"
    );
    await assert.rejects(
        () => tauriAdapter.call("plugin_import_vault_file", {
            pluginId: "app-media",
            sourcePath: "/tmp/photo.webp",
            targetRelativePath: "assets/images/logo.webp",
        }),
        (error) => error instanceof TransportError && error.code === "unknown_command"
    );
    assert.equal(httpCalls[0].pathname, "/api/files/create-binary");
    assert.equal(httpCalls[1].pathname, "/api/plugins/files/create-binary");

    // HTTP non-JSON error status codes (413, 408, 400) and AbortError timeouts must preserve
    // specific structured TransportError codes instead of collapsing into `http_error`.
    for (const [status, expectedCode] of [
        [413, "payload_too_large"],
        [408, "request_timeout"],
        [400, "invalid_request"],
    ]) {
        const statusAdapter = createHttpTransport({
            baseUrl: "http://127.0.0.1:3847",
            async fetchImpl() {
                return {
                    ok: false,
                    status,
                    statusText: "Error",
                    async json() {
                        throw new SyntaxError("non-JSON response body");
                    },
                };
            },
        });
        await assert.rejects(
            () => statusAdapter.createBinaryVaultFile("assets/fail.png", "UklGRg=="),
            (error) => error instanceof TransportError && error.code === expectedCode
        );
    }

    const abortAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        timeoutMs: 1000,
        async fetchImpl() {
            const abortError = new Error("The operation was aborted.");
            abortError.name = "AbortError";
            throw abortError;
        },
    });
    await assert.rejects(
        () => abortAdapter.createBinaryVaultFile("assets/timeout.png", "UklGRg=="),
        (error) => error instanceof TransportError && error.code === "request_timeout"
    );

    // Explicit caller `timeoutMs` must still cap binary upload requests when abort fires.
    let explicitTimedOut = false;
    const shortTimeoutAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        timeoutMs: 25,
        fetchImpl(_url, init) {
            return new Promise((_resolve, reject) => {
                init.signal.addEventListener("abort", () => {
                    explicitTimedOut = true;
                    const err = new Error("Aborted");
                    err.name = "AbortError";
                    reject(err);
                });
            });
        },
    });
    await assert.rejects(
        () => shortTimeoutAdapter.createBinaryVaultFile("assets/slow.png", "UklGRg=="),
        (error) => error instanceof TransportError && error.code === "request_timeout"
    );
    assert.equal(explicitTimedOut, true);
});

test("app-log 0.10.0 transport parity: deltas, batches, retained files, lock telemetry read-split, reveal-dir, and typed log fields", async () => {
    const emptyStats = {
        avgHoldMs: 0.2,
        avgWaitMs: 0.1,
        count: 2,
        maxHoldMs: 0.4,
        maxWaitMs: 0.2,
        p50HoldMs: 0.2,
        p50WaitMs: 0.1,
        p95HoldMs: 0.4,
        p95WaitMs: 0.2,
        p99HoldMs: 0.4,
        p99WaitMs: 0.2,
        sampleCount: 2,
        totalHoldMs: 0.4,
        totalWaitMs: 0.2,
        waitOver20msCount: 0,
        waitOver20msRatio: 0,
        waitOver5msCount: 0,
        waitOver5msRatio: 0,
    };
    const sampleDelta = {
        activeFileName: "stratomicon_2026-12-26_linux_demo.log",
        activeFilePath: "/tmp/logs/stratomicon_2026-12-26_linux_demo.log",
        bufferBytes: 512,
        crashCount: 1,
        droppedRateLimitedCount: 3,
        enabled: true,
        errorCount: 2,
        fromSeq: 10,
        headerSummary: "v0.1.0 · linux · demo · level=info",
        includePlugins: true,
        latestSeq: 12,
        lines: [
            {
                event: "demo.batch",
                fields: { count: "7" },
                isHeader: false,
                level: "warn",
                message: "hello",
                seq: 11,
                sourceLabel: "PLUGIN:demo",
                text: "2026-12-26T00:00:00.000Z [WARN ] [PLUGIN:demo] demo.batch count=7 message=\"hello\"",
                timestampUtc: "2026-12-26T00:00:00.000Z",
            },
        ],
        maxFileBytes: 2097152,
        maxLines: 5000,
        metadata: {
            appVersion: "0.1.0",
            includePlugins: true,
            minimumLevel: "info",
            platform: "linux",
            sessionStartUtc: "2026-12-26T00:00:00.000Z",
            vaultId: "demo",
        },
        minimumLevel: "info",
        pluginSources: ["demo"],
        prunedCount: 0,
        rateLimitedPlugins: { demo: 3 },
        reset: false,
        revision: 12,
        totalEntries: 2,
        warningCount: 1,
    };
    const sampleFiles = [
        {
            dateUtc: "2026-12-26",
            fileName: "stratomicon_2026-12-26_linux_demo.log",
            isActive: true,
            platform: "linux",
            sizeBytes: 512,
            vaultSlug: "demo",
        },
    ];
    const sampleFileContent = {
        crashCount: 0,
        errorCount: 1,
        fileName: "stratomicon_2026-12-26_linux_demo.log",
        lines: sampleDelta.lines,
        pluginSources: ["demo"],
        sizeBytes: 512,
        totalEntries: 1,
        truncated: false,
        warningCount: 1,
    };
    const sampleTelemetry = {
        operationWindowCapacity: 256,
        operations: [{ ...emptyStats, accessKind: "parallel_read", operation: "list_entities" }],
        overall: emptyStats,
        parallelReads: { ...emptyStats, count: 9 },
        reads: emptyStats,
        windowCapacity: 2048,
        writerLockedReads: { ...emptyStats, count: 1 },
        writes: emptyStats,
    };

    const tauriCalls = [];
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriCalls.push({ args, command });
                if (command === "plugin_get_logs_since") return sampleDelta;
                if (command === "plugin_list_log_files") return sampleFiles;
                if (command === "plugin_read_log_file") return sampleFileContent;
                if (command === "plugin_log_batch") return { droppedCount: 0, recordedCount: 1 };
                if (command === "plugin_get_lock_telemetry" || command === "plugin_reset_lock_telemetry") {
                    return sampleTelemetry;
                }
                if (command === "plugin_reveal_logs_directory") return null;
                if (command === "plugin_log_event") return { recorded: true };
                throw new Error(`unexpected tauri command ${command}`);
            },
        },
    });

    const httpCalls = [];
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init) {
            const parsed = new URL(String(url));
            const body = init?.body ? JSON.parse(String(init.body)) : null;
            httpCalls.push({ body, method: init?.method, pathname: parsed.pathname });
            let payload = null;
            if (parsed.pathname === "/api/plugins/logs/since") payload = sampleDelta;
            else if (parsed.pathname === "/api/plugins/logs/files") payload = sampleFiles;
            else if (parsed.pathname === "/api/plugins/logs/read-file") payload = sampleFileContent;
            else if (parsed.pathname === "/api/plugins/logs/batch") payload = { droppedCount: 0, recordedCount: 1 };
            else if (
                parsed.pathname === "/api/plugins/diagnostics/lock-telemetry" ||
                parsed.pathname === "/api/plugins/diagnostics/lock-telemetry/reset"
            ) {
                payload = sampleTelemetry;
            } else if (parsed.pathname === "/api/plugins/logs/reveal-dir") payload = null;
            else if (parsed.pathname === "/api/plugins/logs/emit") payload = { recorded: true };
            return {
                ok: true,
                status: 200,
                async json() {
                    return payload;
                },
            };
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        const delta = await adapter.pluginGetLogsSince("app-log", 10);
        assert.equal(delta.fromSeq, 10);
        assert.equal(delta.reset, false);
        assert.equal(delta.crashCount, 1);
        assert.equal(delta.rateLimitedPlugins.demo, 3);
        assert.equal(delta.lines[0].seq, 11);

        const files = await adapter.pluginListLogFiles("app-log");
        assert.equal(files.length, 1);
        assert.equal(files[0].isActive, true);

        const content = await adapter.pluginReadLogFile("app-log", files[0].fileName);
        assert.equal(content.fileName, files[0].fileName);
        assert.equal(content.truncated, false);

        const batchOutcome = await adapter.pluginLogBatch("app-docs", [
            {
                event: "docs.test",
                fields: { count: 7, nested: { a: 1 }, ok: true, tags: ["x", "y"] },
                level: "info",
                message: "ok",
            },
        ]);
        assert.deepEqual(batchOutcome, { droppedCount: 0, recordedCount: 1 });

        const telemetry = await adapter.pluginGetLockTelemetry("app-log");
        assert.equal(telemetry.parallelReads.count, 9);
        assert.equal(telemetry.writerLockedReads.count, 1);

        const resetTelemetry = await adapter.pluginResetLockTelemetry("app-log");
        assert.equal(resetTelemetry.parallelReads.count, 9);

        assert.equal(await adapter.pluginRevealLogsDirectory("app-log"), null);

        const emitOutcome = await adapter.pluginLogEvent(
            "app-docs",
            "info",
            "docs.emit",
            JSON.parse('{"count":5,"flag":false,"__proto__":{"polluted":true}}'),
            "ok"
        );
        assert.equal(emitOutcome.recorded, true);
    }

    const tauriBatchArgs = tauriCalls.find((entry) => entry.command === "plugin_log_batch")?.args;
    assert.deepEqual(tauriBatchArgs.entries[0].fields, {
        count: "7",
        nested: "{object keys=1}",
        ok: "true",
        tags: "[array len=2]",
    });
    const httpEmitCall = httpCalls.find((entry) => entry.pathname === "/api/plugins/logs/emit");
    assert.deepEqual(httpEmitCall.body.fields, { count: "5", flag: "false" });
});

test("regression: HTTP request timeout during response body JSON read throws request_timeout", async () => {
    const adapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        timeoutMs: 25,
        async fetchImpl(_url, init) {
            return {
                ok: true,
                status: 200,
                json() {
                    return new Promise((_resolve, reject) => {
                        init.signal.addEventListener(
                            "abort",
                            () => {
                                const abortError = new Error("Body read aborted");
                                abortError.name = "AbortError";
                                reject(abortError);
                            },
                            { once: true }
                        );
                    });
                },
            };
        },
    });

    await assert.rejects(
        () => adapter.getRuntimeStatus(),
        (error) => error instanceof TransportError && error.code === "request_timeout",
        "stalled response.json() aborted by timeout must reject with request_timeout instead of resolving null"
    );
});

test("regression: HTTP SSE stops mid-chunk dispatch on dispose() and cancels unreadable or post-dispose response bodies", async () => {
    const encoder = new TextEncoder();
    const received = [];
    let midChunkDispose = null;

    const midChunkAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl() {
            let sent = false;
            return {
                body: {
                    getReader() {
                        return {
                            async cancel() {},
                            async read() {
                                if (sent) {
                                    return { done: true, value: undefined };
                                }
                                sent = true;
                                const payload =
                                    'data: {"seq":1,"vaultEpoch":1,"source":"core","event":{"type":"logs_updated"}}\n\n' +
                                    'data: {"seq":2,"vaultEpoch":1,"source":"core","event":{"type":"logs_updated"}}\n\n';
                                return { done: false, value: encoder.encode(payload) };
                            },
                        };
                    },
                },
                ok: true,
                status: 200,
            };
        },
    });

    midChunkDispose = midChunkAdapter.subscribeEvents((envelope) => {
        received.push(envelope.seq);
        midChunkDispose?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
        received,
        [1],
        "disposing inside handler(envelope1) must stop dispatching later SSE frames in the same chunk"
    );

    // Non-OK response body must be cancelled before returning.
    let nonOkBodyCancelled = 0;
    const nonOkAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl() {
            return {
                body: {
                    async cancel() {
                        nonOkBodyCancelled += 1;
                    },
                    getReader() {
                        throw new Error("should not read non-OK body");
                    },
                },
                ok: false,
                status: 503,
            };
        },
    });
    const disposeNonOk = nonOkAdapter.subscribeEvents(() => {}, { retryDelayMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    disposeNonOk();
    assert.equal(nonOkBodyCancelled, 1, "non-OK SSE response.body must be cancelled");

    // Post-fetch disposed response body must be cancelled before returning.
    let postDisposeBodyCancelled = 0;
    let resolveDelayedFetch = null;
    const delayedAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl() {
            return new Promise((resolve) => {
                resolveDelayedFetch = resolve;
            });
        },
    });
    const disposeDelayed = delayedAdapter.subscribeEvents(() => {}, { retryDelayMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    disposeDelayed();
    resolveDelayedFetch?.({
        body: {
            async cancel() {
                postDisposeBodyCancelled += 1;
            },
            getReader() {
                throw new Error("should not read body after dispose");
            },
        },
        ok: true,
        status: 200,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(postDisposeBodyCancelled, 1, "post-fetch disposed SSE response.body must be cancelled");
});

test("transport parity: Tauri IPC and HTTP adapters normalize plugin requires, missingDependencies, disabled_by_dependency, and handler.windowSlot", async () => {
    const rawPlugins = [
        {
            active: false,
            activeWasmEnabled: false,
            approvedHostPermissions: [],
            blockHandlers: [],
            description: "Gallery plugin",
            enabled: true,
            entityHandlers: [],
            fileHandlers: [],
            globalReadDomains: [],
            globalWriteDomains: [],
            hasWasm: false,
            id: "app-gallery",
            missingDependencies: ["app-media"],
            name: "Gallery",
            origin: "core",
            permissions: ["file:read", "file:write"],
            required: false,
            requires: ["app-media"],
            riskLevel: "low",
            status: "disabled_by_dependency",
            ui: { entry: "ui/app-gallery.js", styles: "ui/app-gallery.css", tagName: null },
            uiSlots: [],
            version: "0.1.0",
            wasmApproved: false,
            wasmHash: null,
            wasmMode: "none",
        },
    ];
    const rawOpened = {
        fileName: "hero.jpg",
        handler: {
            extensions: [".jpg"],
            mimeTypes: ["image/jpeg"],
            mode: "view",
            priority: 100,
            windowSlot: "viewer",
        },
        hasWasm: false,
        kind: "plugin_handled",
        pluginId: "app-media",
        relativePath: "assets/hero.jpg",
        sizeBytes: 4096,
        syncRules: {
            pluginId: "app-media",
            rules: {
                memoryAuthority: "disk_first",
                onConflict: "keep_both",
                strategy: "binary_atomic",
                watchExternalChanges: "reload",
            },
        },
        uiEntry: "ui/app-media.js",
        uiStyles: "ui/app-media.css",
        uiTagName: "stratomicon-media-viewer",
        wasmEnabled: false,
    };

    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command) {
                if (command === "list_plugins") {
                    return structuredClone(rawPlugins);
                }
                if (command === "open_vault_file") {
                    return structuredClone(rawOpened);
                }
                return null;
            },
        },
    });
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url) {
            const payload = String(url).includes("/api/plugins") ? rawPlugins : rawOpened;
            return {
                async json() {
                    return structuredClone(payload);
                },
                ok: true,
                status: 200,
            };
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        const plugins = await adapter.listPlugins();
        assert.equal(plugins.length, 1);
        assert.equal(plugins[0].status, "disabled_by_dependency");
        assert.equal(plugins[0].active, false);
        assert.deepEqual(plugins[0].requires, ["app-media"]);
        assert.deepEqual(plugins[0].missingDependencies, ["app-media"]);

        const opened = await adapter.openVaultFile("assets/hero.jpg");
        assert.equal(opened.kind, "plugin_handled");
        assert.equal(opened.handler.windowSlot, "viewer");
    }
});

test("transport parity: link handlers list/set, plugin linkHandlers, and safe external URL/local-path open", async () => {
    const rawLinkHandlers = [
        {
            availablePlugins: [
                {
                    handlerId: "plugin:web-viewer",
                    origin: "external",
                    pluginId: "web-viewer",
                    pluginName: "Web viewer",
                    windowSlot: "browser",
                },
            ],
            configuredHandler: "plugin:web-viewer",
            defaultPluginId: "web-viewer",
            effectiveHandler: "plugin:web-viewer",
            target: "url",
        },
        {
            availablePlugins: [],
            configuredHandler: null,
            defaultPluginId: null,
            effectiveHandler: "external",
            target: "local_path",
        },
    ];
    const rawPlugins = [
        {
            active: true,
            enabled: true,
            id: "web-viewer",
            linkHandlers: [{ priority: 120, targets: ["url"], windowSlot: "browser" }],
            name: "Web viewer",
            origin: "external",
            required: false,
            riskLevel: "medium",
            status: "active",
            uiSlots: [],
            wasmMode: "none",
        },
    ];
    /** @type {Array<{ args: unknown, command: string }>} */
    const tauriInvocations = [];
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriInvocations.push({ args, command });
                if (command === "list_link_handlers" || command === "set_link_handler") {
                    return structuredClone(rawLinkHandlers);
                }
                if (command === "list_plugins") {
                    return structuredClone(rawPlugins);
                }
                if (
                    command === "open_external_url" ||
                    command === "open_local_path_in_file_manager"
                ) {
                    return null;
                }
                return null;
            },
        },
    });
    const httpCalls = [];
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init) {
            httpCalls.push({ body: init?.body ?? null, method: init?.method ?? "GET", url: String(url) });
            const textUrl = String(url);
            const payload =
                textUrl.includes("/api/link-handlers/set") || textUrl.includes("/api/link-handlers")
                    ? rawLinkHandlers
                    : rawPlugins;
            return {
                async json() {
                    return structuredClone(payload);
                },
                ok: true,
                status: 200,
            };
        },
    });

    for (const adapter of [tauriAdapter, httpAdapter]) {
        const listed = await adapter.listLinkHandlers();
        assert.equal(listed.length, 2);
        assert.equal(listed[0].target, "url");
        assert.equal(listed[0].effectiveHandler, "plugin:web-viewer");
        assert.equal(listed[1].target, "local_path");
        assert.equal(listed[1].effectiveHandler, "external");

        const updated = await adapter.setLinkHandler("url", "plugin:web-viewer");
        assert.equal(updated.length, 2);
        assert.equal(updated[0].target, "url");
        assert.equal(updated[0].configuredHandler, "plugin:web-viewer");

        const plugins = await adapter.listPlugins();
        assert.deepEqual(plugins[0].linkHandlers, [
            { priority: 120, targets: ["url"], windowSlot: "browser" },
        ]);

        // Unsafe URLs and traversal local paths must fail client-side validation before transport dispatch.
        await assert.rejects(() => adapter.openExternalUrl("javascript:alert(1)"), TransportError);
        await assert.rejects(() => adapter.openExternalUrl("https://user@example.com"), TransportError);
        await assert.rejects(() => adapter.openLocalPathInFileManager("/home/../etc"), TransportError);
        await assert.rejects(() => adapter.openLocalPathInFileManager("//server/share"), TransportError);
        await assert.rejects(() => adapter.openLocalPathInFileManager("~//etc/passwd"), TransportError);
        await assert.rejects(() => adapter.openLocalPathInFileManager("~\\\\\\server\\share"), TransportError);
        await assert.rejects(() => adapter.openLocalPathInFileManager("~/C:/Windows"), TransportError);
        assert.equal(isValidInlineLocalPath("~//etc/passwd"), false);
        assert.equal(isValidInlineLocalPath("~\\\\\\server\\share"), false);
        assert.equal(isValidInlineLocalPath("~/C:/Windows"), false);
        assert.equal(isValidInlineLocalPath("/\\server\\share"), false);
        assert.equal(isValidInlineLocalPath("/\\\\server\\share"), false);
        assert.equal(isValidInlineLocalPath("file:///%5C%5Cserver%5Cshare"), false);
        assert.equal(isValidInlineLocalPath("file:///\\server\\share"), false);
        assert.equal(isValidInlineLocalPath("file:///C:"), false);
        assert.equal(isValidInlineLocalPath("file:///C:/Users/Alice"), true);
        assert.equal(isValidInlineLocalPath("~/"), true);

        // Host-only link-handler mutations must remain blocked from generic plugin call().
        await assert.rejects(() => adapter.call("set_link_handler", {}), TransportError);
        await assert.rejects(() => adapter.call("open_external_url", { url: "https://example.com" }), TransportError);
        await assert.rejects(
            () => adapter.call("open_local_path_in_file_manager", { path: "/tmp" }),
            TransportError
        );
    }

    await tauriAdapter.openExternalUrl("https://example.com/docs");
    await tauriAdapter.openLocalPathInFileManager("/home/user/docs");
    assert.ok(
        tauriInvocations.some(
            (entry) =>
                entry.command === "open_external_url" &&
                entry.args?.url === "https://example.com/docs"
        )
    );
    assert.ok(
        tauriInvocations.some(
            (entry) =>
                entry.command === "open_local_path_in_file_manager" &&
                entry.args?.path === "/home/user/docs"
        )
    );
    assert.ok(httpCalls.some((call) => call.url.endsWith("/api/link-handlers") && call.method === "GET"));
    assert.ok(httpCalls.some((call) => call.url.endsWith("/api/link-handlers/set") && call.method === "POST"));
    await assert.rejects(
        () => httpAdapter.openLocalPathInFileManager("/home/user/docs"),
        (error) => error instanceof TransportError && error.code === "external_open_unsupported"
    );
});

test("getLinkGraph normalizes global and local snapshots identically across HTTP and Tauri transports and rejects malformed payloads", async () => {
    const samplePayload = {
        centerEntityId: "4aLpHa0001",
        direction: "outgoing",
        edges: [
            {
                hasFieldRef: false,
                hasInline: true,
                sourceId: "4aLpHa0001",
                targetId: "4sTuB00002",
                weight: 2,
            },
        ],
        indexStatus: "current",
        maxHops: 2,
        nodes: [
            {
                blockCount: 3,
                directive: "document",
                fields: [],
                hopDistance: 0,
                id: "4aLpHa0001",
                incomingLinkCount: 0,
                modified: "2026-12-28T10:00:00Z",
                outgoingLinkCount: 1,
                relativePath: "alpha.nom",
                titlePlain: "Alpha",
                validationErrorCount: 0,
                validationWarningCount: 1,
            },
            {
                blockCount: 0,
                directive: "document",
                fields: [],
                hopDistance: 1,
                id: "4sTuB00002",
                incomingLinkCount: 1,
                modified: "2026-12-27T08:30:00Z",
                outgoingLinkCount: 0,
                relativePath: "stub.nom",
                titlePlain: "Stub",
                validationErrorCount: 2,
                validationWarningCount: 0,
            },
        ],
        totalEdgeCount: 1,
        totalEntityCount: 2,
        truncated: false,
        unresolvedLinkCount: 1,
        unresolvedLinks: [
            {
                count: 1,
                hasFieldRef: false,
                hasInline: true,
                sourceId: "4aLpHa0001",
                targetEntityId: "9mIsSiNg01",
            },
        ],
    };

    const tauriCalls = [];
    const tauriAdapter = createTauriTransport({
        core: {
            invoke: async (command, args) => {
                tauriCalls.push({ args, command });
                if (args?.request?.centerEntityId === "bad-payload") {
                    return { invalid: true };
                }
                return samplePayload;
            },
        },
    });

    const httpCalls = [];
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:41234",
        fetchImpl: async (url, init) => {
            httpCalls.push({ body: init?.body ? JSON.parse(String(init.body)) : null, method: init?.method, url });
            const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
            const body =
                parsedBody?.request?.centerEntityId === "bad-payload"
                    ? { invalid: true }
                    : samplePayload;
            return {
                headers: new Headers({ "content-type": "application/json" }),
                async json() {
                    return structuredClone(body);
                },
                ok: true,
                status: 200,
                text: async () => JSON.stringify(body),
            };
        },
    });

    const request = {
        centerEntityId: "4aLpHa0001",
        direction: "outgoing",
        includeOrphans: true,
        maxHops: 2,
        selectFields: ["tags"],
    };
    const [tauriGraph, httpGraph] = await Promise.all([
        tauriAdapter.getLinkGraph(request),
        httpAdapter.getLinkGraph(request),
    ]);
    assert.deepEqual(tauriGraph, httpGraph);
    assert.equal(tauriGraph.direction, "outgoing");
    assert.equal(tauriGraph.nodes[0].modified, "2026-12-28T10:00:00Z");
    assert.equal(tauriGraph.nodes[1].blockCount, 0);
    assert.equal(tauriGraph.nodes[1].validationErrorCount, 2);
    assert.equal(tauriGraph.unresolvedLinkCount, 1);
    assert.equal(tauriGraph.unresolvedLinks.length, 1);
    assert.equal(tauriGraph.unresolvedLinks[0].targetEntityId, "9mIsSiNg01");
    assert.equal(tauriCalls[0].command, "get_link_graph");
    assert.equal(httpCalls[0].method, "POST");
    assert.ok(httpCalls[0].url.endsWith("/api/entities/graph"));

    await assert.rejects(
        () => tauriAdapter.getLinkGraph({ centerEntityId: "bad-payload" }),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );
    await assert.rejects(
        () => httpAdapter.getLinkGraph({ centerEntityId: "bad-payload" }),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );
});

test("getVaultSnapshot maintains Tauri IPC, HTTP, and plugin call() parity", async () => {
    const sampleSnapshot = {
        entities: [
            {
                blockCount: 1,
                directive: "document",
                fields: [],
                id: "TDZVjlhtln",
                modified: "2026-12-28T00:00:00Z",
                relativePath: "Zeta Overview.nom",
                titlePlain: "Zeta Overview",
            },
        ],
        files: [
            {
                entityDirective: "document",
                entityId: "TDZVjlhtln",
                extension: "nom",
                fileName: "Zeta Overview.nom",
                isNom: true,
                mimeType: "text/plain",
                relativePath: "Zeta Overview.nom",
                sizeBytes: 128,
            },
        ],
        folders: [],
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
            blockCount: 1,
            brokenLinkCount: 0,
            entityCount: 1,
            entityCountsByDirective: { document: 1 },
            indexStatus: "current",
            linkCount: 0,
        },
        vaultPath: "/tmp/large-vault",
    };

    const tauriCommands = [];
    const tauriAdapter = createTauriTransport({
        core: {
            async invoke(command) {
                tauriCommands.push(command);
                return structuredClone(sampleSnapshot);
            },
        },
    });
    const httpCalls = [];
    const httpAdapter = createHttpTransport({
        baseUrl: "http://127.0.0.1:41234",
        async fetchImpl(url, init) {
            httpCalls.push({ method: init?.method, url: String(url) });
            return {
                headers: new Headers({ "content-type": "application/json" }),
                async json() {
                    return structuredClone(sampleSnapshot);
                },
                ok: true,
                status: 200,
                text: async () => JSON.stringify(sampleSnapshot),
            };
        },
    });

    const [tauriSnap, httpSnap, tauriCallSnap, httpCallSnap] = await Promise.all([
        tauriAdapter.getVaultSnapshot(),
        httpAdapter.getVaultSnapshot(),
        tauriAdapter.call("get_vault_snapshot", {}),
        httpAdapter.call("get_vault_snapshot", {}),
    ]);
    assert.deepEqual(tauriSnap, httpSnap);
    assert.deepEqual(tauriCallSnap, tauriSnap);
    assert.deepEqual(httpCallSnap, httpSnap);
    assert.equal(tauriSnap.entities.length, 1);
    assert.equal(tauriSnap.entities[0].id, "TDZVjlhtln");
    assert.deepEqual(tauriCommands, ["get_vault_snapshot", "get_vault_snapshot"]);
    assert.equal(httpCalls[0].method, "GET");
    assert.ok(httpCalls[0].url.endsWith("/api/vault/snapshot"));
});

test("normalizeNomFile and normalizeEntityMutationResult sanitize header attributes and omit empty maps", () => {
    const rawWithAttrs = {
        deleted: [],
        entity: {
            attributes: JSON.parse('{"__proto__":"polluted","fixed":"all"}'),
            blocks: [
                {
                    attributes: JSON.parse('{"constructor":"bad","fixed":"top"}'),
                    children: [],
                    directive: "properties",
                    id: "p1",
                    modified: "2026-12-06T12:00:00Z",
                },
                {
                    attributes: {},
                    children: [],
                    directive: "text",
                    id: "t1",
                    modified: "2026-12-06T12:00:00Z",
                },
                {
                    attributes: null,
                    children: [],
                    directive: "text",
                    id: "t2",
                    modified: "2026-12-06T12:00:00Z",
                },
            ],
            directive: "document",
            fields: [],
            id: "8jKaCdOkD2",
            modified: "2026-12-06T12:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    const normalized = normalizeNomFile(rawWithAttrs, "http");
    assert.deepEqual(normalized.entity.attributes, { fixed: "all" });
    assert.equal(Object.hasOwn(normalized.entity.attributes, "__proto__"), false);
    assert.deepEqual(normalized.entity.blocks[0].attributes, { fixed: "top" });
    assert.equal(Object.hasOwn(normalized.entity.blocks[0].attributes, "constructor"), false);
    assert.equal("attributes" in normalized.entity.blocks[1], false);
    assert.equal("attributes" in normalized.entity.blocks[2], false);

    assert.throws(
        () =>
            normalizeNomFile(
                {
                    ...rawWithAttrs,
                    entity: {
                        ...rawWithAttrs.entity,
                        attributes: { fixed: 42 },
                    },
                },
                "http"
            ),
        TransportError
    );

    const tooManyAttrs = {};
    for (let index = 0; index <= 16; index += 1) {
        tooManyAttrs[`k${index}`] = "1";
    }
    assert.throws(
        () =>
            normalizeNomFile(
                {
                    ...rawWithAttrs,
                    entity: {
                        ...rawWithAttrs.entity,
                        attributes: tooManyAttrs,
                    },
                },
                "http"
            ),
        TransportError
    );

    const mutation = normalizeEntityMutationResult(
        {
            affectedBlock: {
                attributes: JSON.parse('{"prototype":"bad","fixed":"bottom"}'),
                children: [],
                directive: "text",
                id: "b1",
                modified: "2026-12-06T12:00:00Z",
            },
            affectedBlockId: "b1",
            affectedField: null,
            affectedFieldName: null,
            blockCount: 1,
            changeGroupId: null,
            dryRun: false,
            entityId: "8jKaCdOkD2",
            indexStatus: "current",
            modified: "2026-12-06T12:00:00Z",
            operation: "update_block",
            previousRevision: "sha256:aaa",
            relativePath: "Note.nom",
            revision: "sha256:bbb",
            validation: {
                diagnostics: [],
                entityStatus: { kind: "matched", rulesetId: "r1" },
                hasErrors: false,
                isConformant: true,
                truncated: false,
            },
        },
        "http"
    );
    assert.deepEqual(mutation.affectedBlock?.attributes, { fixed: "bottom" });
});

test("subscribeHttpCoreEvents supports initialVaultEpoch, resetSequence, and emits diagnostics for failures, malformed frames, buffer overflow, and transitions", async (t) => {
    const encoder = new TextEncoder();
    /** @type {Array<string>} */
    const requestedUrls = [];
    /** @type {Array<CoreEventEnvelope>} */
    const receivedEnvelopes = [];
    /** @type {Array<{ eventName: string, fields: Record<string, unknown>, level: string }>} */
    const diagnostics = [];

    let attempt = 0;
    const makeChunkStream = (chunks) =>
        new ReadableStream({
            start(controller) {
                for (const chunk of chunks) {
                    controller.enqueue(chunk);
                }
                controller.close();
            },
        });

    /** @type {(() => void) | null} */
    let releaseSecondStream = null;
    const fetchImpl = async (url) => {
        requestedUrls.push(String(url));
        attempt += 1;
        if (attempt === 1) {
            // Initial connect: sends malformed frame, then closes to trigger reconnect.
            return {
                body: makeChunkStream([encoder.encode("data: {bad-json\n\n")]),
                ok: true,
                status: 200,
            };
        }
        if (attempt === 2) {
            // Non-OK status error.
            return { body: null, ok: false, status: 503 };
        }
        if (attempt === 3) {
            // Overflow > 1 MiB without frame delimiter.
            return {
                body: makeChunkStream([new Uint8Array(1_048_577)]),
                ok: true,
                status: 200,
            };
        }
        // Reconnected stream staying open until released.
        return {
            body: new ReadableStream({
                start(controller) {
                    releaseSecondStream = () => {
                        try {
                            controller.close();
                        } catch {
                            // Ignore already closed stream.
                        }
                    };
                },
            }),
            ok: true,
            status: 200,
        };
    };

    const dispose = subscribeHttpCoreEvents({
        baseUrl: "http://127.0.0.1:3847",
        fetchFunction: /** @type {any} */ (fetchImpl),
        handler: (envelope) => receivedEnvelopes.push(envelope),
        options: {
            initialVaultEpoch: 7,
            onDiagnostic: (diag) => diagnostics.push(diag),
            retryDelayMs: 5,
            since: 42,
        },
    });
    t.after(() => {
        releaseSecondStream?.();
        dispose();
    });

    // Wait until attempt 4 connects cleanly.
    const deadline = Date.now() + 2000;
    while (attempt < 4 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(attempt >= 4, true, "SSE subscriber must reconnect through error and overflow attempts");

    const reconnectEnvelope = receivedEnvelopes.find(
        (env) => env.event?.type === "resync_required" && env.event?.reason === "sse_reconnected"
    );
    assert.ok(reconnectEnvelope !== undefined, "reconnected stream must emit synthetic sse_reconnected");
    assert.equal(
        reconnectEnvelope.vaultEpoch,
        7,
        "sse_reconnected must carry initialVaultEpoch even when no prior event arrived"
    );
    assert.equal(
        requestedUrls[0].endsWith("/api/events?since=42"),
        true,
        "initial connect must send configured since sequence"
    );

    // Verify resetSequence updates lastSeq so next reconnect requests the reset cursor (e.g., after server restart).
    dispose.resetSequence(3, 1);
    releaseSecondStream?.();
    const prevAttempt = attempt;
    const resetDeadline = Date.now() + 2000;
    while (attempt <= prevAttempt && Date.now() < resetDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
        requestedUrls.at(-1)?.endsWith("/api/events?since=3"),
        true,
        "reconnect after resetSequence(3, 1) must send ?since=3"
    );

    dispose();
    const eventNames = diagnostics.map((entry) => entry.eventName);
    assert.equal(eventNames.includes("transport.sse.malformed_frame"), true);
    assert.equal(eventNames.includes("transport.sse.connection_failed"), true);
    assert.equal(eventNames.includes("transport.sse.buffer_overflow"), true);
    assert.equal(eventNames.includes("transport.sse.reconnecting"), true);
    assert.equal(eventNames.includes("transport.sse.recovered"), true);
    assert.equal(eventNames.includes("transport.sse.disconnected"), true);
});

test("subscribeTauriCoreEvents emits diagnostics on payload normalization throws, listener throws, and listen failures", async () => {
    /** @type {Array<{ eventName: string, fields: Record<string, unknown>, level: string }>} */
    const diagnostics = [];
    /** @type {((event: unknown) => void) | null} */
    let capturedListener = null;

    // 1. Payload normalization failure and listener exception.
    const disposeOk = subscribeTauriCoreEvents(
        {
            event: {
                listen(_channel, cb) {
                    capturedListener = cb;
                    return () => {};
                },
            },
        },
        () => {
            throw new Error("Subscriber crashed");
        },
        { onDiagnostic: (diag) => diagnostics.push(diag) }
    );
    assert.ok(capturedListener !== null);

    // Invalid payload triggers normalizeCoreEventEnvelope throw -> transport.tauri.payload_invalid.
    capturedListener({ payload: { invalid: true } });
    // Valid payload triggers subscriber throw -> transport.tauri.listener_error.
    capturedListener({
        payload: {
            event: { type: "logs_updated" },
            seq: 1,
            source: "core",
            vaultEpoch: 1,
        },
    });
    disposeOk();

    // 2. Async event.listen rejection -> transport.tauri.listen_failed.
    subscribeTauriCoreEvents(
        {
            event: {
                listen() {
                    return Promise.reject(new Error("IPC channel denied"));
                },
            },
        },
        () => {},
        { onDiagnostic: (diag) => diagnostics.push(diag) }
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 3. Sync event.listen throw -> transport.tauri.listen_failed.
    subscribeTauriCoreEvents(
        {
            event: {
                listen() {
                    throw new Error("Sync listen throw");
                },
            },
        },
        () => {},
        { onDiagnostic: (diag) => diagnostics.push(diag) }
    );

    const names = diagnostics.map((entry) => entry.eventName);
    assert.equal(names.includes("transport.tauri.payload_invalid"), true);
    assert.equal(names.includes("transport.tauri.listener_error"), true);
    assert.equal(
        names.filter((name) => name === "transport.tauri.listen_failed").length,
        2,
        "both sync throw and async rejection from event.listen must emit transport.tauri.listen_failed"
    );
});

test("subscribeHttpCoreEvents backs off exponentially on immediate-EOF 200 OK and tracks bufferedBytes incrementally across chunks", async (t) => {
    const encoder = new TextEncoder();
    /** @type {Array<number>} */
    const attemptTimestamps = [];
    let fetchCalls = 0;
    const received = [];

    const unsubscribe = subscribeHttpCoreEvents({
        baseUrl: "http://127.0.0.1:4123",
        fetchFunction: async () => {
            fetchCalls += 1;
            attemptTimestamps.push(Date.now());
            if (fetchCalls <= 3) {
                // Immediate-EOF 200 OK must NOT reset retryAttempt = 0.
                return /** @type {any} */ ({
                    body: {
                        getReader() {
                            return {
                                async cancel() {},
                                async read() {
                                    return { done: true, value: undefined };
                                },
                            };
                        },
                    },
                    ok: true,
                    status: 200,
                });
            }
            // Attempt 4 delivers a multi-chunk CRLF-split SSE frame exercising incremental bufferedBytes.
            const chunks = [
                encoder.encode('data: {"seq":10,"vaultEpoch":1,"source":"core","event":{"type":"entity_updated","entityId":"e1"'),
                encoder.encode(',"relativePath":"notes/'),
                encoder.encode("é".repeat(128)),
                encoder.encode('.nom"}}\r'),
                encoder.encode("\n\r\n"),
            ];
            let chunkIndex = 0;
            return /** @type {any} */ ({
                body: {
                    getReader() {
                        return {
                            async cancel() {},
                            async read() {
                                if (chunkIndex < chunks.length) {
                                    return { done: false, value: chunks[chunkIndex++] };
                                }
                                return { done: true, value: undefined };
                            },
                        };
                    },
                },
                ok: true,
                status: 200,
            });
        },
        handler: (envelope) => {
            if (envelope.event?.type === "entity_updated") {
                received.push(envelope);
            }
        },
        options: { retryDelayMs: 25 },
    });
    t.after(() => unsubscribe());

    const deadline = Date.now() + 2000;
    while (received.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    unsubscribe();

    assert.equal(received.length, 1, "multi-chunk CRLF SSE frame must parse and deliver cleanly");
    assert.equal(received[0].seq, 10);
    assert.equal(attemptTimestamps.length >= 4, true);
    const delay1 = attemptTimestamps[1] - attemptTimestamps[0];
    const delay3 = attemptTimestamps[3] - attemptTimestamps[2];
    assert.equal(
        delay3 > delay1,
        true,
        `immediate-EOF 200 OK must back off exponentially (delay1=${delay1}ms, delay3=${delay3}ms)`
    );
});

test("Tauri transport lazily caches Linux loopback media stream origin and skips IPC on Windows and Android", async () => {
    const validSession = "M".repeat(44);
    const grantToken = "T".repeat(44);
    const validOrigin = `http://127.0.0.1:41234/media/${validSession}`;
    let linuxInvokeCount = 0;

    const linuxTransport = createTauriTransport(
        {
            core: {
                async invoke(command) {
                    if (command === "get_media_stream_origin") {
                        linuxInvokeCount += 1;
                        return validOrigin;
                    }
                    return null;
                },
            },
        },
        {
            location: { hostname: "localhost", protocol: "tauri:" },
            navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15" },
        }
    );

    const [firstVaultUrl, firstSystemUrl] = await Promise.all([
        linuxTransport.resolveVaultMediaUrl("videos/clip.mkv"),
        linuxTransport.resolveSystemMediaUrl(grantToken),
    ]);
    assert.equal(linuxInvokeCount, 1, "concurrent first media resolutions must share one IPC call");
    assert.equal(firstVaultUrl, `${validOrigin}/vault/videos/clip.mkv`);
    assert.equal(firstSystemUrl, `${validOrigin}/system-file/${grantToken}`);

    // Subsequent calls resolve synchronously from the cached origin without extra IPC.
    const cachedVaultUrl = linuxTransport.resolveVaultMediaUrl("videos/second.mp4");
    const cachedSystemUrl = linuxTransport.resolveSystemMediaUrl(grantToken);
    assert.equal(typeof cachedVaultUrl, "string");
    assert.equal(typeof cachedSystemUrl, "string");
    assert.equal(cachedVaultUrl, `${validOrigin}/vault/videos/second.mp4`);
    assert.equal(cachedSystemUrl, `${validOrigin}/system-file/${grantToken}`);
    assert.equal(linuxInvokeCount, 1);

    // Malformed origin from backend is rejected and falls back cleanly to stratomicon-plugin://.
    const badOriginTransport = createTauriTransport(
        {
            core: {
                async invoke(command) {
                    if (command === "get_media_stream_origin") {
                        return "http://evil.example:41234/media/notvalid";
                    }
                    return null;
                },
            },
        },
        {
            location: { hostname: "localhost", protocol: "tauri:" },
            navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15" },
        }
    );
    assert.equal(await badOriginTransport.getMediaStreamOrigin(), null);
    assert.equal(
        badOriginTransport.resolveSystemMediaUrl(grantToken),
        `stratomicon-plugin://localhost/system-file/${grantToken}`
    );

    // Windows and Android never invoke get_media_stream_origin and resolve synchronously.
    let windowsInvokeCount = 0;
    const windowsTransport = createTauriTransport(
        {
            core: {
                async invoke(command) {
                    if (command === "get_media_stream_origin") {
                        windowsInvokeCount += 1;
                    }
                    return null;
                },
            },
        },
        {
            location: { hostname: "tauri.localhost", protocol: "http:" },
            navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
        }
    );
    assert.equal(await windowsTransport.getMediaStreamOrigin(), null);
    assert.equal(
        windowsTransport.resolveVaultMediaUrl("videos/clip.mp4"),
        "http://stratomicon-plugin.localhost/vault/videos/clip.mp4"
    );
    assert.equal(
        windowsTransport.resolveSystemMediaUrl(grantToken),
        `http://stratomicon-plugin.localhost/system-file/${grantToken}`
    );
    assert.equal(windowsInvokeCount, 0);

    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl() {
            return new Response("{}", { status: 200 });
        },
    });
    assert.equal(
        httpTransport.resolveVaultMediaUrl("videos/clip.mkv"),
        "http://127.0.0.1:3847/api/files/raw/videos/clip.mkv"
    );
});

test("Tauri and HTTP transports normalize media probe reports across vault, plugin, and grant APIs", async () => {
    const sampleReport = {
        audioTracks: [
            {
                bitDepth: null,
                bitrateKbps: 384,
                channels: 6,
                codecId: "ac-3",
                codecName: "AC-3",
                codecRfc6381: "ac-3",
                sampleRateHz: 48000,
            },
        ],
        bitrateKbps: 5200,
        container: "mp4",
        containerBrand: "isom",
        declaredMime: "video/mp4",
        detectedMime: "video/mp4",
        durationMs: 12000,
        extension: ".mp4",
        extensionMismatch: false,
        image: null,
        issues: [],
        mediaKind: "video",
        moovPlacement: "eof",
        sizeBytes: 7800000,
        subtitleTrackCount: 1,
        videoTracks: [
            {
                codecId: "avc1",
                codecName: "H.264",
                codecRfc6381: "avc1.640028",
                fpsX100: 2997,
                height: 1080,
                width: 1920,
            },
        ],
    };

    /** @type {Array<{ args: unknown, command: string }>} */
    const tauriInvocations = [];
    const tauriTransport = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriInvocations.push({ args, command });
                return sampleReport;
            },
        },
    });
    const hostProbe = await tauriTransport.probeVaultMedia("videos/movie.mp4");
    assert.equal(hostProbe.container, "mp4");
    assert.equal(hostProbe.mediaKind, "video");
    assert.equal(hostProbe.moovPlacement, "eof");
    assert.equal(hostProbe.audioTracks[0].codecName, "AC-3");
    assert.equal(hostProbe.audioTracks[0].channels, 6);
    assert.equal(hostProbe.videoTracks[0].fpsX100, 2997);

    const pluginProbe = await tauriTransport.pluginProbeVaultMedia("app-media", "videos/movie.mp4");
    assert.equal(pluginProbe.container, "mp4");

    const grantProbe = await tauriTransport.probeSystemFileGrantMedia("G".repeat(44));
    assert.equal(grantProbe.container, "mp4");

    const callProbe = await tauriTransport.call("probe_vault_media", {
        relativePath: "videos/movie.mp4",
    });
    assert.equal(/** @type {MediaProbeReport} */ (callProbe).container, "mp4");

    assert.equal(tauriInvocations[0].command, "probe_vault_media");
    assert.equal(tauriInvocations[1].command, "plugin_probe_vault_media");
    assert.equal(tauriInvocations[2].command, "probe_system_file_grant_media");
    assert.equal(tauriInvocations[3].command, "probe_vault_media");

    const subtitleCalls = [];
    const subtitleTauri = createTauriTransport({
        core: {
            async invoke(command, args) {
                subtitleCalls.push({ args, command });
                if (args?.token === "S".repeat(44)) {
                    return {
                        bytesBase64: "MQowMDowMDowMSwwMDAgLS0+IDAwOjAwOjAyLDAwMApIZWxsbwo=",
                        fileName: "clip.srt",
                        mimeType: "application/x-subrip; charset=utf-8",
                        sizeBytes: 38,
                    };
                }
                return null;
            },
        },
        event: { listen: async () => () => {} },
    });
    const presentSubtitle = await subtitleTauri.readSystemFileGrantCompanionSubtitle("S".repeat(44));
    assert.equal(presentSubtitle?.fileName, "clip.srt");
    assert.equal(presentSubtitle?.mimeType, "application/x-subrip; charset=utf-8");
    const absentSubtitle = await subtitleTauri.readSystemFileGrantCompanionSubtitle("N".repeat(44));
    assert.equal(absentSubtitle, null);
    assert.equal(subtitleCalls[0].command, "read_system_file_grant_companion_subtitle");

    /** @type {Array<string>} */
    const httpPaths = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url) {
            httpPaths.push(String(url));
            return new Response(JSON.stringify(sampleReport), {
                headers: { "content-type": "application/json" },
                status: 200,
            });
        },
    });
    const httpHost = await httpTransport.probeVaultMedia("videos/movie.mp4");
    assert.equal(httpHost.container, "mp4");
    const httpPlugin = await httpTransport.pluginProbeVaultMedia("app-media", "videos/movie.mp4");
    assert.equal(httpPlugin.audioTracks[0].codecRfc6381, "ac-3");
    assert.equal(httpPaths[0], "http://127.0.0.1:3847/api/files/probe-media");
    assert.equal(httpPaths[1], "http://127.0.0.1:3847/api/plugins/files/probe-media");
});

test("HTTP and Tauri transports read bounded byte ranges via Range headers and reject invalid inputs", async () => {
    const grantToken = "A".repeat(44);
    /** @type {Array<{ range: string | null, url: string }>} */
    const recordedRequests = [];

    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl(url, init = {}) {
            const headers = /** @type {Record<string, string>} */ (init.headers ?? {});
            recordedRequests.push({
                cache: init.cache ?? null,
                range: headers.Range ?? headers.range ?? null,
                url: String(url),
            });
            if (String(url).endsWith("/full.mp3")) {
                return new Response(new Uint8Array([10, 11, 12, 13, 14, 15]), {
                    headers: { "content-type": "audio/mpeg" },
                    status: 200,
                });
            }
            if (String(url).endsWith("/misaligned.mp3")) {
                return new Response(new Uint8Array([1, 2, 3, 4]), {
                    headers: { "content-range": "bytes 10-13/4096" },
                    status: 206,
                });
            }
            if (String(url).endsWith("/oversized.mp3")) {
                return new Response(new Uint8Array(64), {
                    headers: { "content-length": String(10 * 1024 * 1024) },
                    status: 200,
                });
            }
            if (String(url).endsWith("/missing.mp3")) {
                return new Response("", { status: 404 });
            }
            return new Response(new Uint8Array([1, 2, 3, 4]), {
                headers: { "content-range": "bytes 0-3/4096" },
                status: 206,
            });
        },
    });

    const partial = await httpTransport.readVaultFileRange("audio/song.mp3", 0, 3);
    assert.equal(partial !== null, true);
    assert.deepEqual([...partial.bytes], [1, 2, 3, 4]);
    assert.equal(partial.totalBytes, 4096);
    assert.equal(recordedRequests[0].url, "http://127.0.0.1:3847/api/files/raw/audio/song.mp3");
    assert.equal(recordedRequests[0].range, "bytes=0-3");
    assert.equal(recordedRequests[0].cache, "no-store");

    // Misaligned 206 Content-Range start offset is rejected cleanly.
    assert.equal(await httpTransport.readVaultFileRange("audio/misaligned.mp3", 0, 3), null);

    // 200 OK full-body fallback slices strictly to the requested range and preserves total length.
    const fullSliced = await httpTransport.readVaultFileRange("audio/full.mp3", 2, 4);
    assert.equal(fullSliced !== null, true);
    assert.deepEqual([...fullSliced.bytes], [12, 13, 14]);
    assert.equal(fullSliced.totalBytes, 6);

    // Declared oversized 200 OK responses and 404 responses return null safely.
    assert.equal(await httpTransport.readVaultFileRange("audio/oversized.mp3", 0, 15), null);
    assert.equal(await httpTransport.readVaultFileRange("audio/missing.mp3", 0, 15), null);

    // Invalid paths and malformed/oversized byte ranges reject cleanly without calling fetch.
    const requestCountBeforeInvalid = recordedRequests.length;
    assert.equal(await httpTransport.readVaultFileRange("../escape.mp3", 0, 15), null);
    assert.equal(await httpTransport.readVaultFileRange("audio/song.mp3", -1, 15), null);
    assert.equal(await httpTransport.readVaultFileRange("audio/song.mp3", 20, 10), null);
    assert.equal(await httpTransport.readVaultFileRange("audio/song.mp3", 0, 10 * 1024 * 1024), null);
    assert.equal(recordedRequests.length, requestCountBeforeInvalid);

    // Tauri transport reads vault and system-file grants via stratomicon-plugin:// Range fetch.
    /** @type {Array<{ range: string | null, url: string }>} */
    const tauriRequests = [];
    const tauriTransport = createTauriTransport(
        {
            core: {
                async invoke() {
                    return null;
                },
            },
        },
        {
            async fetch(url, init = {}) {
                const headers = /** @type {Record<string, string>} */ (init.headers ?? {});
                tauriRequests.push({ range: headers.Range ?? headers.range ?? null, url: String(url) });
                return new Response(new Uint8Array([0x49, 0x44, 0x33]), {
                    headers: { "content-range": "bytes 0-2/2048" },
                    status: 206,
                });
            },
            location: { hostname: "localhost", protocol: "tauri:" },
            navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
        }
    );

    const tauriVaultRange = await tauriTransport.readVaultFileRange("audio/track.mp3", 0, 2);
    assert.deepEqual([...tauriVaultRange.bytes], [0x49, 0x44, 0x33]);
    assert.equal(tauriVaultRange.totalBytes, 2048);
    assert.equal(tauriRequests[0].url, "stratomicon-plugin://localhost/vault/audio/track.mp3");
    assert.equal(tauriRequests[0].range, "bytes=0-2");

    const tauriSystemRange = await tauriTransport.readSystemFileRange(grantToken, 0, 2);
    assert.deepEqual([...tauriSystemRange.bytes], [0x49, 0x44, 0x33]);
    assert.equal(tauriSystemRange.totalBytes, 2048);
    assert.equal(tauriRequests[1].url, `stratomicon-plugin://localhost/system-file/${grantToken}`);
    assert.equal(await tauriTransport.readSystemFileRange("invalid-token", 0, 2), null);
});
